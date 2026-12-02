// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/detection.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Images are uint8 BGR ImageArray. Points and quads are float32 (4, 2) arrays like upstream's np.float32 arrays;
// np.linalg.lstsq is lib/lstsq (same minimum-norm problem, not bit-identical).
import { ValueError } from "../../engine/errors";
import { lstsq } from "../../lib/lstsq";
import { matmul, mean, norm, sum } from "../../lib/np_reduce";
import { median, medianColumns } from "../../lib/np_stats";
import { pyRound, pyRoundInt } from "../../lib/py_builtins";
import type { ImageArray, NumberArray } from "../../lib/types";
import {
  CC_STAT_AREA, CHAIN_APPROX_SIMPLE, COLOR_BGR2GRAY, COLOR_BGR2HSV, COLOR_BGR2LAB, Cv2Error, INTER_AREA, INTER_LINEAR,
  MORPH_CLOSE, MORPH_RECT, type OpenCV, RETR_EXTERNAL, RETR_LIST,
} from "../../wasm/opencv";
import { sharedOpenCV } from "./image_io";
import { type Point, imageToUint8, orderQuad } from "./pipeline";
import type { ReferencePatch } from "./reference";

export type PatchOrientation = "normal" | "rotate_180" | "flip_horizontal" | "flip_vertical";
export const ORIENTATIONS: readonly PatchOrientation[] = ["normal", "rotate_180", "flip_horizontal", "flip_vertical"];
export const AUTO_SCORE_THRESHOLD = 0.19;
export const ASSIST_SCORE_THRESHOLD = 0.22;
export const MIN_MARGIN = 0.018;

export class ChartDetectionResult {
  constructor(
    readonly detected: boolean,
    readonly corners: Point[],
    readonly patch_orientation: PatchOrientation,
    readonly confidence: number,
    readonly score: number | null,
    readonly mode: "auto" | "assist",
    readonly reason: string,
    readonly candidate_count: number,
  ) {}

  toDict(): Record<string, unknown> {
    return {
      detected: this.detected,
      corners: this.corners,
      patchOrientation: this.patch_orientation,
      confidence: pyRound(this.confidence, 4),
      score: this.score === null ? null : pyRound(this.score, 6),
      mode: this.mode,
      reason: this.reason,
      candidateCount: Math.trunc(this.candidate_count),
    };
  }
}

interface ScoredCandidate { corners: Float32Array; orientation: PatchOrientation; score: number; direct_lab_score: number }

const f = Math.fround;
const clip = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);

/** detect_colorchecker_chart */
export async function detectColorcheckerChart(
  image: ImageArray<NumberArray>,
  referencePatches: readonly ReferencePatch[],
  { patchLayout = "4x6", assistPoint = null, maxDimension = 1200 }: {
    patchLayout?: string; assistPoint?: Point | null; maxDimension?: number;
  } = {},
): Promise<ChartDetectionResult> {
  const [rows, cols] = layoutSpec(patchLayout);
  const mode = assistPoint ? "assist" : "auto";
  if (referencePatches.length < rows * cols) return failure(mode, "参考色块数量不足，无法定位。", 0);

  const display = imageToUint8(image);
  if (display.channels !== 3 || display.data.length === 0) return failure(mode, "图片格式无效，无法定位。", 0);

  const cv = await sharedOpenCV();
  const [resized, scale] = resizeForDetection(cv, display, maxDimension);
  const referenceBgr = referenceBgrOf(referencePatches.slice(0, rows * cols));
  const referenceLab = bgrSamplesToLab(cv, referenceBgr);
  const mask = referenceColorMask(cv, resized, referenceLab);
  const candidates = candidateQuads(cv, resized, mask, rows, cols, assistPoint, scale);
  if (!candidates.length) return failure(mode, "未找到接近色卡形状的候选区域。", 0);

  const scored: ScoredCandidate[] = [];
  for (const candidate of candidates) {
    const score = scoreCandidate(cv, resized, candidate, referenceBgr, rows, cols);
    if (score !== null) scored.push(score);
  }
  if (!scored.length) return failure(mode, "候选区域无法完成有效采样。", candidates.length);

  scored.sort((a, b) => a.score - b.score);
  const best = scored[0]!;
  const secondScore = scored.length > 1 ? scored[1]!.score : best.score + MIN_MARGIN;
  const margin = secondScore - best.score;
  const threshold = mode === "assist" ? ASSIST_SCORE_THRESHOLD : AUTO_SCORE_THRESHOLD;
  const confidence = scoreToConfidence(best.score, threshold, margin);
  if (best.score > threshold) {
    return new ChartDetectionResult(false, [], best.orientation, confidence, best.score, mode,
      "最佳候选与参考色差过大，请辅助点击色块或手动指定四角。", candidates.length);
  }
  if (margin < MIN_MARGIN && confidence < 0.72 && best.score > threshold * 0.35) {
    return new ChartDetectionResult(false, [], best.orientation, confidence, best.score, mode,
      "候选区域置信度不足，请辅助点击色块或手动指定四角。", candidates.length);
  }
  const fscale = f(scale);
  const original = orderQuad(best.corners.map((v) => f(v / fscale)));
  const corners = [0, 1, 2, 3].map((i) => ({ x: pyRound(original[i * 2]!, 2), y: pyRound(original[i * 2 + 1]!, 2) }));
  return new ChartDetectionResult(true, corners, best.orientation, confidence, best.score, mode, "定位成功。", candidates.length);
}

function failure(mode: "auto" | "assist", reason: string, candidateCount: number): ChartDetectionResult {
  return new ChartDetectionResult(false, [], "normal", 0.0, null, mode, reason, candidateCount);
}

function layoutSpec(patchLayout: string): [number, number] {
  if (patchLayout === "3x8") return [3, 8];
  if (patchLayout === "4x6") return [4, 6];
  throw new ValueError("patchLayout must be 4x6 or 3x8.");
}

function resizeForDetection(cv: OpenCV, image: ImageArray, maxDimension: number): [ImageArray, number] {
  const { height, width } = image;
  const largest = Math.max(height, width);
  if (largest <= maxDimension) return [image, 1.0];
  const scale = maxDimension / largest;
  const resized = cv.resize(image, [Math.max(1, pyRoundInt(width * scale)), Math.max(1, pyRoundInt(height * scale))], INTER_AREA);
  return [resized, scale];
}

function referenceBgrOf(patches: readonly ReferencePatch[]): Float32Array {
  const colors: number[] = [];
  for (const patch of patches) {
    const srgb = patch.sRGB;
    if (!Array.isArray(srgb) || srgb.length < 3) throw new ValueError("参考色块缺少 sRGB。");
    colors.push(srgb[2]!, srgb[1]!, srgb[0]!);
  }
  return Float32Array.from(colors);
}

/** _bgr_samples_to_lab: (N, 3) float32 BGR to float32 OpenCV Lab (0..255). */
function bgrSamplesToLab(cv: OpenCV, samples: Float32Array): Float32Array {
  const u8 = Uint8Array.from(samples, (v) => (Number.isNaN(v) ? 0 : Math.trunc(clip(v, 0, 255))));
  const lab = cv.cvtColor({ data: u8, height: samples.length / 3, width: 1, channels: 3 }, COLOR_BGR2LAB);
  return Float32Array.from(lab.data);
}

function referenceColorMask(cv: OpenCV, image: ImageArray, referenceLab: Float32Array): ImageArray {
  const lab = cv.cvtColor(image, COLOR_BGR2LAB).data;
  const hsv = cv.cvtColor(image, COLOR_BGR2HSV).data;
  const n = image.width * image.height;
  const refs: number[][] = [];
  for (let i = 0; i < referenceLab.length / 3; i++) refs.push([referenceLab[i * 3]!, referenceLab[i * 3 + 1]!, referenceLab[i * 3 + 2]!]);
  const chromatic = refs.map((r) => Math.max(Math.abs(f(r[1]! - 128.0)), Math.abs(f(r[2]! - 128.0))) > 12.0);
  const colorRefs = chromatic.some(Boolean) ? refs.filter((_, i) => chromatic[i]) : refs;
  const minDist = new Float32Array(n).fill(Infinity);
  const squares = new Float32Array(n * 3);
  for (const ref of colorRefs) {
    for (let i = 0; i < n * 3; i++) {
      const d = f(lab[i]! - ref[i % 3]!);
      squares[i] = d * d;
    }
    // np.sum(diff * diff, axis=2) in float32, in NumPy's order
    const sums = sum({ data: squares, shape: [n, 3] }, 1);
    for (let p = 0; p < n; p++) minDist[p] = Math.min(minDist[p]!, Math.sqrt(sums[p]!));
  }
  const out = new Uint8Array(n);
  for (let p = 0; p < n; p++) {
    const value = hsv[p * 3 + 2]!;
    const saturation = hsv[p * 3 + 1]!;
    const first = minDist[p]! <= 48.0 && value >= 18 ? 255 : 0;
    const second = saturation >= 28 && value >= 24 ? 255 : 0;
    out[p] = first | second;
  }
  const kernel = cv.getStructuringElement(MORPH_RECT, [7, 7]);
  const closed = cv.morphologyEx({ data: out, height: image.height, width: image.width, channels: 1 }, MORPH_CLOSE, kernel, 2);
  return cv.dilate(closed, kernel, 1);
}

function candidateQuads(
  cv: OpenCV, image: ImageArray, mask: ImageArray, rows: number, cols: number, assistPoint: Point | null, scale: number,
): Float32Array[] {
  const candidates: Float32Array[] = [];
  candidates.push(...gridCandidatesFromPatchComponents(cv, image, rows, cols));
  candidates.push(...contourCandidates(cv, mask, rows, cols));
  candidates.push(...edgeCandidates(cv, image, rows, cols));
  if (assistPoint) candidates.push(...assistCandidates(cv, image, mask, rows, cols, assistPoint, scale));
  return dedupeCandidates(candidates, image.width, image.height);
}

interface PatchComponent { center: Float32Array; width: number; height: number; area: number }

/** np.linalg.norm of a float32 vector difference (float32 result) */
const norm32 = (a: Float32Array, b: Float32Array) => norm(Float32Array.from(a, (v, i) => f(v - b[i]!)));

function gridCandidatesFromPatchComponents(cv: OpenCV, image: ImageArray, rows: number, cols: number): Float32Array[] {
  const components = patchComponentsFromEdges(cv, image);
  if (components.length < Math.max(8, rows * 2)) return [];
  const medianWidth = median(Float64Array.from(components, (c) => c.width));
  const medianHeight = median(Float64Array.from(components, (c) => c.height));
  const rowClusters = clusterComponentsByAxis(components, 1, Math.max(8.0, medianHeight * 0.65));
  const candidates: Float32Array[] = [];
  const imageArea = image.height * image.width;
  for (const rowGroup of clusterWindows(rowClusters, rows)) {
    const rowComponents = rowGroup.flat();
    if (rowComponents.length < Math.max(8, rows * 2)) continue;
    const localWidth = median(Float64Array.from(rowComponents, (c) => c.width));
    const colClusters = clusterComponentsByAxis(rowComponents, 0, Math.max(8.0, localWidth * 0.72));
    for (const colGroup of clusterWindows(colClusters, cols)) {
      const cellPoints: [number, number, Float32Array][] = [];
      rowGroup.forEach((rowCluster, rowIndex) => {
        colGroup.forEach((colCluster, colIndex) => {
          const cell = nearestComponentInCell(rowCluster, colCluster);
          if (cell !== null) cellPoints.push([rowIndex, colIndex, cell.center]);
        });
      });
      if (cellPoints.length < Math.max(10, Math.trunc(rows * cols * 0.45))) continue;
      const fitted = fitGridCandidate(cellPoints, rows, cols);
      if (fitted === null) continue;
      const [candidate, residual] = fitted;
      if (residual > Math.max(medianWidth, medianHeight) * 0.35) continue;
      if (quadShapeOk(cv, candidate, rows, cols, imageArea)) candidates.push(orderQuad(candidate));
    }
  }
  return candidates;
}

function patchComponentsFromEdges(cv: OpenCV, image: ImageArray): PatchComponent[] {
  const gray = cv.GaussianBlur(cv.cvtColor(image, COLOR_BGR2GRAY), [5, 5], 0);
  const edges = cv.Canny(gray, 30, 100);
  const [contours] = cv.findContours(edges, RETR_LIST, CHAIN_APPROX_SIMPLE);
  const imageArea = image.height * image.width;
  const components: PatchComponent[] = [];
  for (const contour of contours) {
    const area = cv.contourArea(contour);
    if (area < imageArea * 0.00045 || area > imageArea * 0.035) continue;
    const [center, size] = cv.minAreaRect(contour);
    const [width, height] = size;
    const short = Math.max(Math.min(width, height), 1.0);
    const long = Math.max(width, height);
    if (short < 10.0 || long / short > 1.75) continue;
    components.push({ center: Float32Array.from(center), width: long, height: short, area });
  }
  components.sort((a, b) => b.area - a.area);
  const unique: PatchComponent[] = [];
  for (const component of components) {
    let duplicate = false;
    for (const kept of unique) {
      if (norm32(component.center, kept.center) <= Math.max(6.0, Math.min(component.width, kept.width) * 0.35)) {
        duplicate = true;
        break;
      }
    }
    if (!duplicate) unique.push(component);
  }
  return unique.slice(0, 160);
}

function clusterComponentsByAxis(components: readonly PatchComponent[], axis: number, tolerance: number): PatchComponent[][] {
  const ordered = [...components].sort((a, b) => a.center[axis]! - b.center[axis]!);
  const clusters: PatchComponent[][] = [];
  for (const component of ordered) {
    const value = component.center[axis]!;
    if (!clusters.length) {
      clusters.push([component]);
      continue;
    }
    const last = clusters[clusters.length - 1]!;
    if (Math.abs(value - median(Float64Array.from(last, (item) => item.center[axis]!))) <= tolerance) last.push(component);
    else clusters.push([component]);
  }
  return clusters.filter((cluster) => cluster.length);
}

function clusterWindows(clusters: PatchComponent[][], expectedCount: number): PatchComponent[][][] {
  if (clusters.length < expectedCount) return [];
  const windows: PatchComponent[][][] = [];
  for (let i = 0; i < clusters.length - expectedCount + 1; i++) windows.push(clusters.slice(i, i + expectedCount));
  return windows;
}

function nearestComponentInCell(rowCluster: PatchComponent[], colCluster: PatchComponent[]): PatchComponent | null {
  const rowSet = new Set(rowCluster);
  const matches = colCluster.filter((component) => rowSet.has(component));
  if (!matches.length) return null;
  // np.median of float32 scalars is float32
  const rowY = median(Float32Array.from(rowCluster, (c) => c.center[1]!));
  const colX = median(Float32Array.from(colCluster, (c) => c.center[0]!));
  const target = Float32Array.from([colX, rowY]);
  let best = matches[0]!;
  let bestDistance = norm32(best.center, target);
  for (const component of matches.slice(1)) {
    const distance = norm32(component.center, target);
    if (distance < bestDistance) {
      best = component;
      bestDistance = distance;
    }
  }
  return best;
}

function fitGridCandidate(cellPoints: [number, number, Float32Array][], rows: number, cols: number): [Float32Array, number] | null {
  const n = cellPoints.length;
  if (n < 3) return null;
  const design = new Float64Array(n * 3);
  const targets = new Float64Array(n * 2);
  cellPoints.forEach(([row, col, point], i) => {
    design.set([1.0, col, row], i * 3);
    targets.set([point[0]!, point[1]!], i * 2);
  });
  const coefficients = lstsq(design, n, 3, targets, 2);
  const origin = [coefficients[0]!, coefficients[1]!];
  const u = [coefficients[2]!, coefficients[3]!];
  const v = [coefficients[4]!, coefficients[5]!];
  if (norm(Float64Array.from(u)) < 8.0 || norm(Float64Array.from(v)) < 8.0) return null;
  const predicted = matmul(design, coefficients, 3);
  const distances = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const dx = predicted[i * 2]! - targets[i * 2]!;
    const dy = predicted[i * 2 + 1]! - targets[i * 2 + 1]!;
    distances[i] = Math.sqrt(dx * dx + dy * dy);
  }
  const residual = median(distances);
  const candidate = Float32Array.from([
    ...[0, 1].map((k) => origin[k]! - 0.5 * u[k]! - 0.5 * v[k]!),
    ...[0, 1].map((k) => origin[k]! + (cols - 0.5) * u[k]! - 0.5 * v[k]!),
    ...[0, 1].map((k) => origin[k]! + (cols - 0.5) * u[k]! + (rows - 0.5) * v[k]!),
    ...[0, 1].map((k) => origin[k]! - 0.5 * u[k]! + (rows - 0.5) * v[k]!),
  ]);
  return [candidate, residual];
}

/** contour points (int32 x, y pairs) to float32 */
const toFloat32 = (points: ArrayLike<number>) => Float32Array.from(points);

function contourCandidates(cv: OpenCV, mask: ImageArray, rows: number, cols: number): Float32Array[] {
  const [contours] = cv.findContours(mask, RETR_EXTERNAL, CHAIN_APPROX_SIMPLE);
  const imageArea = mask.height * mask.width;
  const candidates: Float32Array[] = [];
  for (const contour of contours) {
    const area = cv.contourArea(contour);
    if (area < imageArea * 0.002) continue;
    const box = cv.boxPoints(cv.minAreaRect(contour));
    if (quadShapeOk(cv, box, rows, cols, imageArea)) candidates.push(orderQuad(box));
    const approx = cv.approxPolyDP(contour, 0.035 * cv.arcLength(contour, true), true);
    if (approx.length === 8) {
      const quad = toFloat32(approx);
      if (quadShapeOk(cv, quad, rows, cols, imageArea)) candidates.push(orderQuad(quad));
    }
  }
  return candidates;
}

function edgeCandidates(cv: OpenCV, image: ImageArray, rows: number, cols: number): Float32Array[] {
  const gray = cv.GaussianBlur(cv.cvtColor(image, COLOR_BGR2GRAY), [5, 5], 0);
  const kernel = cv.getStructuringElement(MORPH_RECT, [5, 5]);
  const edges = cv.morphologyEx(cv.Canny(gray, 40, 120), MORPH_CLOSE, kernel, 2);
  const [contours] = cv.findContours(edges, RETR_EXTERNAL, CHAIN_APPROX_SIMPLE);
  const imageArea = image.height * image.width;
  const candidates: Float32Array[] = [];
  for (const contour of contours) {
    const area = cv.contourArea(contour);
    if (area < imageArea * 0.002) continue;
    const approx = cv.approxPolyDP(contour, 0.03 * cv.arcLength(contour, true), true);
    if (approx.length === 8) {
      const quad = toFloat32(approx);
      if (quadShapeOk(cv, quad, rows, cols, imageArea)) candidates.push(orderQuad(quad));
    }
    const box = cv.boxPoints(cv.minAreaRect(contour));
    if (quadShapeOk(cv, box, rows, cols, imageArea)) candidates.push(orderQuad(box));
  }
  return candidates;
}

function assistCandidates(
  cv: OpenCV, image: ImageArray, mask: ImageArray, rows: number, cols: number, assistPoint: Point, scale: number,
): Float32Array[] {
  const point = Float32Array.from([(assistPoint.x ?? 0.0) * scale, (assistPoint.y ?? 0.0) * scale]);
  const { height, width } = image;
  const candidates: Float32Array[] = [];
  if (point[0]! >= 0 && point[0]! < width && point[1]! >= 0 && point[1]! < height) {
    const component = componentAtPoint(cv, mask, point);
    if (component !== null) candidates.push(...contourCandidates(cv, component, rows, cols));
  }
  const aspect = cols / rows;
  const minSide = Math.min(width, height);
  const baseWidths = [0.28, 0.38, 0.50, 0.64, 0.78].map((factor) => minSide * factor);
  const angles = [-35.0, -20.0, -10.0, 0.0, 10.0, 20.0, 35.0];
  const imageArea = width * height;
  for (const chartWidth of baseWidths) {
    const chartHeight = chartWidth / aspect;
    if (chartHeight < 24 || chartWidth < 36) continue;
    if (chartWidth > width * 1.05 || chartHeight > height * 1.05) continue;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const local = Float32Array.from([((col + 0.5) / cols - 0.5) * chartWidth, ((row + 0.5) / rows - 0.5) * chartHeight]);
        for (const angle of angles) {
          const rotation = rotationMatrix(angle);
          const turned = matmul(rotation, local, 2);
          const center = Float32Array.from([f(point[0]! - turned[0]!), f(point[1]! - turned[1]!)]);
          const box = rotatedBox(center, chartWidth, chartHeight, angle);
          if (quadShapeOk(cv, box, rows, cols, imageArea, true)) candidates.push(orderQuad(box));
        }
      }
    }
  }
  return candidates;
}

function componentAtPoint(cv: OpenCV, mask: ImageArray, point: Float32Array): ImageArray | null {
  const binary = { ...mask, data: Uint8Array.from(mask.data, (v) => (v > 0 ? 1 : 0)) };
  const [labelsCount, labels, stats, centroids] = cv.connectedComponentsWithStats(binary, 8);
  const px = pyRoundInt(point[0]!);
  const py = pyRoundInt(point[1]!);
  const select = (label: number): ImageArray => ({
    data: Uint8Array.from(labels.data, (v) => (v === label ? 255 : 0)), height: labels.height, width: labels.width, channels: 1,
  });
  if (py >= 0 && py < labels.height && px >= 0 && px < labels.width) {
    const label = labels.data[py * labels.width + px]!;
    if (label > 0) return select(label);
  }
  let bestLabel = 0;
  let bestDist = Infinity;
  for (let label = 1; label < labelsCount; label++) {
    if (stats.data[label * 5 + CC_STAT_AREA]! < 12) continue;
    const dx = centroids.data[label * 2]! - point[0]!;
    const dy = centroids.data[label * 2 + 1]! - point[1]!;
    const dist = Math.sqrt(dx * dx + dy * dy);
    if (dist < bestDist) {
      bestLabel = label;
      bestDist = dist;
    }
  }
  if (bestLabel && bestDist <= Math.max(mask.height, mask.width) * 0.04) return select(bestLabel);
  return null;
}

function rotationMatrix(angleDegrees: number): Float32Array {
  const angle = angleDegrees * (Math.PI / 180);
  return Float32Array.from([Math.cos(angle), -Math.sin(angle), Math.sin(angle), Math.cos(angle)]);
}

function rotatedBox(center: Float32Array, width: number, height: number, angleDegrees: number): Float32Array {
  const half = Float32Array.from([-width / 2.0, -height / 2.0, width / 2.0, -height / 2.0, width / 2.0, height / 2.0, -width / 2.0, height / 2.0]);
  const rotation = rotationMatrix(angleDegrees);
  const transposed = Float32Array.from([rotation[0]!, rotation[2]!, rotation[1]!, rotation[3]!]);
  const turned = matmul(half, transposed, 2);
  return Float32Array.from(turned, (v, i) => f(v + center[i % 2]!));
}

function quadShapeOk(cv: OpenCV, quad: Float32Array, rows: number, cols: number, imageArea: number, allowOutside = false): boolean {
  const ordered = orderQuad(quad);
  const area = Math.abs(cv.contourArea(ordered));
  if (area < imageArea * 0.0015 || area > imageArea * 0.92) return false;
  const pt = (i: number) => ordered.subarray(i * 2, i * 2 + 2);
  const widthTop = norm32(pt(1), pt(0));
  const widthBottom = norm32(pt(2), pt(3));
  const heightLeft = norm32(pt(3), pt(0));
  const heightRight = norm32(pt(2), pt(1));
  const width = Math.max((widthTop + widthBottom) / 2.0, 1.0);
  const height = Math.max((heightLeft + heightRight) / 2.0, 1.0);
  const ratio = width / height;
  const target = cols / rows;
  if (!(target * 0.48 <= ratio && ratio <= target * 1.85)) return false;
  if (allowOutside) return true;
  return ordered.every(Number.isFinite);
}

function dedupeCandidates(candidates: readonly Float32Array[], width: number, height: number): Float32Array[] {
  const unique: Float32Array[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const ordered = orderQuad(candidate);
    if (!ordered.every(Number.isFinite)) continue;
    const xs = [0, 2, 4, 6].map((i) => ordered[i]!);
    const ys = [1, 3, 5, 7].map((i) => ordered[i]!);
    if (xs.some((v) => v < -2) || ys.some((v) => v < -2)) continue;
    if (xs.some((v) => v > width + 2) || ys.some((v) => v > height + 2)) continue;
    const key = Array.from(ordered, (v) => pyRoundInt(f(v / 4.0))).join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(ordered);
  }
  return unique.slice(0, 240);
}

function scoreCandidate(
  cv: OpenCV, image: ImageArray, corners: Float32Array, referenceBgr: Float32Array, rows: number, cols: number,
): ScoredCandidate | null {
  const cell = 36;
  const width = cols * cell;
  const height = rows * cell;
  const target = Float32Array.from([0, 0, width - 1, 0, width - 1, height - 1, 0, height - 1]);
  let warped: ImageArray;
  try {
    const homography = cv.getPerspectiveTransform(orderQuad(corners), target);
    warped = cv.warpPerspective(image, homography, [width, height], INTER_LINEAR);
  } catch (error) {
    if (error instanceof Cv2Error) return null;
    throw error;
  }
  const samples = sampleGridBgr(warped, rows, cols, cell);
  if (samples === null) return null;
  const structure = gridStructureScore(cv, warped, rows, cols, cell);
  let bestOrientation: PatchOrientation = "normal";
  let bestScore = Infinity;
  let bestDirect = Infinity;
  for (const orientation of ORIENTATIONS) {
    const ordered = samplesInReferenceOrder(samples, rows, cols, orientation);
    const score = affineRgbScore(ordered, referenceBgr);
    const direct = directLabScore(cv, ordered, referenceBgr);
    const combined = score + structure + direct * 0.0002;
    if (combined < bestScore) {
      bestScore = combined;
      bestDirect = direct;
      bestOrientation = orientation;
    }
  }
  return { corners: orderQuad(corners), orientation: bestOrientation, score: bestScore, direct_lab_score: bestDirect };
}

function sampleGridBgr(warped: ImageArray, rows: number, cols: number, cell: number): Float32Array | null {
  const radius = Math.max(3, pyRoundInt(cell * 0.18));
  const samples: number[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const cx = pyRoundInt((col + 0.5) * cell);
      const cy = pyRoundInt((row + 0.5) * cell);
      const x0 = Math.max(0, cx - radius);
      const x1 = Math.min(warped.width, cx + radius + 1);
      const y0 = Math.max(0, cy - radius);
      const y1 = Math.min(warped.height, cy + radius + 1);
      if (x1 <= x0 || y1 <= y0) return null;
      const patch = crop(warped, x0, y0, x1, y1);
      samples.push(...medianColumns(Float64Array.from(patch), patch.length / 3, 3));
    }
  }
  return Float32Array.from(samples);
}

function crop(image: ImageArray<NumberArray>, x0: number, y0: number, x1: number, y1: number): number[] {
  const out: number[] = [];
  const c = image.channels;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) for (let k = 0; k < c; k++) out.push(image.data[(y * image.width + x) * c + k]!);
  return out;
}

function physicalIndex(row: number, col: number, rows: number, cols: number, orientation: PatchOrientation): number {
  if (orientation === "rotate_180") return (rows - 1 - row) * cols + (cols - 1 - col);
  if (orientation === "flip_horizontal") return row * cols + (cols - 1 - col);
  if (orientation === "flip_vertical") return (rows - 1 - row) * cols + col;
  return row * cols + col;
}

function samplesInReferenceOrder(samples: Float32Array, rows: number, cols: number, orientation: PatchOrientation): Float32Array {
  const out = new Float32Array(rows * cols * 3);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const p = physicalIndex(r, c, rows, cols, orientation);
      out.set(samples.subarray(p * 3, p * 3 + 3), (r * cols + c) * 3);
    }
  }
  return out;
}

function affineRgbScore(samplesBgr: Float32Array, referenceBgr: Float32Array): number {
  const n = samplesBgr.length / 3;
  const k255 = f(255.0);
  const toRgb = (bgr: Float32Array) => {
    const out = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) out[i * 3 + c] = clip(f(bgr[i * 3 + 2 - c]! / k255), 0, 1);
    return out;
  };
  const measured = toRgb(samplesBgr);
  const reference = toRgb(referenceBgr);
  const design = new Float64Array(n * 4);
  for (let i = 0; i < n; i++) design.set([measured[i * 3]!, measured[i * 3 + 1]!, measured[i * 3 + 2]!, 1.0], i * 4);
  const coefficients = lstsq(design, n, 4, reference, 3);
  const predicted = matmul(design, coefficients, 4);
  const squares = new Float64Array(n * 3);
  for (let i = 0; i < n * 3; i++) {
    const residual = clip(predicted[i]!, 0.0, 1.0) - reference[i]!;
    squares[i] = residual * residual;
  }
  return Math.sqrt(mean(squares));
}

function directLabScore(cv: OpenCV, samplesBgr: Float32Array, referenceBgr: Float32Array): number {
  const sampleLab = bgrSamplesToLab(cv, samplesBgr);
  const referenceLab = bgrSamplesToLab(cv, referenceBgr);
  const n = sampleLab.length / 3;
  const differences = Float32Array.from(sampleLab, (v, i) => f(v - referenceLab[i]!));
  const distances = norm({ data: differences, shape: [n, 3] }, 1);
  return median(distances);
}

function gridStructureScore(cv: OpenCV, warped: ImageArray, rows: number, cols: number, cell: number): number {
  const grayU8 = cv.cvtColor(warped, COLOR_BGR2GRAY);
  const gray = { ...grayU8, data: Float32Array.from(grayU8.data) };
  const patchValues: number[] = [];
  const lineValues: number[] = [];
  const patchRadius = Math.max(3, pyRoundInt(cell * 0.22));
  const lineRadius = Math.max(1, pyRoundInt(cell * 0.055));
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const cx = pyRoundInt((col + 0.5) * cell);
      const cy = pyRoundInt((row + 0.5) * cell);
      const patch = crop(gray, Math.max(0, cx - patchRadius), Math.max(0, cy - patchRadius),
        Math.min(gray.width, cx + patchRadius + 1), Math.min(gray.height, cy + patchRadius + 1));
      if (patch.length) patchValues.push(median(Float32Array.from(patch)));
    }
  }
  for (let col = 1; col < cols; col++) {
    const x = pyRoundInt(col * cell);
    const line = crop(gray, Math.max(0, x - lineRadius), 0, Math.min(gray.width, x + lineRadius + 1), gray.height);
    if (line.length) lineValues.push(median(Float32Array.from(line)));
  }
  for (let row = 1; row < rows; row++) {
    const y = pyRoundInt(row * cell);
    const line = crop(gray, 0, Math.max(0, y - lineRadius), gray.width, Math.min(gray.height, y + lineRadius + 1));
    if (line.length) lineValues.push(median(Float32Array.from(line)));
  }
  if (!patchValues.length || !lineValues.length) return 0.08;
  const contrast = median(Float64Array.from(patchValues)) - median(Float64Array.from(lineValues));
  return clip((18.0 - contrast) / 255.0, 0.0, 0.08);
}

function scoreToConfidence(score: number, threshold: number, margin: number): number {
  const quality = 1.0 - Math.min(Math.max(score / Math.max(threshold, 1e-6), 0.0), 1.6) / 1.6;
  const separation = Math.min(Math.max(margin / Math.max(MIN_MARGIN * 4.0, 1e-6), 0.0), 1.0);
  return clip(0.15 + 0.65 * quality + 0.2 * separation, 0.0, 0.99);
}
