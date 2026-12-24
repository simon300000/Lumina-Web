// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) utils/puzzle_plates.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Print-bed packing and native plate membership for separated puzzle pieces. */
import { PuzzleLayoutError, WipeTowerLayoutError } from "../core/errors.ts";
import type { Rect, WipeTowerPlacementResult } from "../core/wipe_tower_placement.ts";
import { formatFixed, pyGet, pyGetItem } from "../lib/py_builtins.ts";
import { pyJsonDumps, pyJsonLoads, toNumber } from "../lib/python_json.ts";
import { XmlElement, parseXml, xmlToString } from "../lib/xml_stream.ts";

export const PUZZLE_CLEARANCE_MM = 6.0;
export const MAX_NATIVE_PLATES = 36;

/** The XY bounds of one source piece, in its own coordinates. */
export interface PieceBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

type Transforms = readonly (readonly number[])[];
type JsonObject = Record<string, any>;

const max = (values: readonly number[]): number => values.reduce((best, value) => (value > best ? value : best));
const min = (values: readonly number[]): number => values.reduce((best, value) => (value < best ? value : best));

/** Try the assembly rows, compact shelves, then individual native plates. */
export function* puzzlePackings(
  pieces: readonly PieceBounds[], transforms: Transforms, bedWidth: number,
): Generator<[transforms: Transforms, split: boolean], void, undefined> {
  yield [transforms, false];
  const sizes = pieces.map((piece) => [piece.maxX - piece.minX, piece.maxY - piece.minY] as const);
  const shelf = transforms.map((transform) => [...transform]);
  let [x, y, rowHeight] = [0, 0, 0];
  for (const index of pieces.map((_, position) => position).sort((a, b) => sizes[b]![1] - sizes[a]![1])) {
    const [width, depth] = sizes[index]!;
    if (x && x + width > bedWidth) {
      y += rowHeight + PUZZLE_CLEARANCE_MM;
      x = rowHeight = 0;
    }
    shelf[index]!.splice(9, 2, x - pieces[index]!.minX, y - pieces[index]!.minY);
    x += width + PUZZLE_CLEARANCE_MM;
    rowHeight = Math.max(rowHeight, depth);
  }
  if (shelf.some((transform, index) => transform.some((value, axis) => value !== transforms[index]![axis]))) {
    yield [shelf, false];
  }
  if (1 < pieces.length && pieces.length <= MAX_NATIVE_PLATES) {
    // All plates share one validated envelope and native tower profile.
    const maxWidth = max(sizes.map(([width]) => width));
    const maxDepth = max(sizes.map(([, depth]) => depth));
    yield [transforms.map((transform, index) => {
      const separate = [...transform];
      separate[9] = (maxWidth - sizes[index]![0]) / 2 - pieces[index]!.minX;
      separate[10] = (maxDepth - sizes[index]![1]) / 2 - pieces[index]!.minY;
      return separate;
    }), true];
  }
}

export function puzzlePlateLimitError(pieceCount: number): PuzzleLayoutError {
  return new PuzzleLayoutError(
    `${pieceCount} 块拼图无法安全放入单盘，按每块一盘需要 ${pieceCount} 盘，上限为 ${MAX_NATIVE_PLATES} 盘。` +
      "请减少行列分格、分工程导出或使用大幅面分块。 / " +
      `The ${pieceCount} pieces do not fit on one plate. One plate per piece needs ${pieceCount} plates ` +
      `and the limit is ${MAX_NATIVE_PLATES}. Reduce the row or column count, split the project or use large-format tiling.`,
    "plate_limit_exceeded",
    { piece_count: pieceCount, required_plates: pieceCount, max_plates: MAX_NATIVE_PLATES },
  );
}

/** Finds the tower for one packing: the placement and the translation of the whole group. */
export type PuzzleTowerSolver = (transforms: Transforms) =>
  readonly [placement: WipeTowerPlacementResult | null, translation: readonly [number, number]];

/**
 * The first packing that fits the bed with its tower. `plateOrigins` is empty if all pieces share one plate.
 * Throws {@link PuzzleLayoutError} with the reason if no packing fits.
 */
export function checkedPuzzleLayout(
  pieces: readonly PieceBounds[], transforms: Transforms, layout: Readonly<JsonObject>,
  printer: string, slicer: string, solve: PuzzleTowerSolver,
): { transforms: number[][]; placement: WipeTowerPlacementResult; plateOrigins: [x: number, y: number][] } {
  const area = (pyGetItem(layout, "printable_area") as unknown[][]).map((point) => point.map(toNumber));
  if (area.length < 3) {
    throw new WipeTowerLayoutError(
      `${printer} 缺少可打印床面。请选择有效机型。 / Select a printer with a printable bed.`,
    );
  }
  const [xs, ys] = [area.map(([x]) => x!), area.map(([, y]) => y!)];
  const [width, depth] = [max(xs) - min(xs), max(ys) - min(ys)];
  const hasNativePlates = slicer === "OrcaSlicer" || slicer === "BambuStudio";
  let fixedTower: Rect | null = null;
  for (const [candidate, split] of puzzlePackings(pieces, transforms, width)) {
    if (split && !hasNativePlates) break;
    const extentX = max(pieces.map((piece, index) => piece.maxX + candidate[index]![9]!)) -
      min(pieces.map((piece, index) => piece.minX + candidate[index]![9]!));
    const extentY = max(pieces.map((piece, index) => piece.maxY + candidate[index]![10]!)) -
      min(pieces.map((piece, index) => piece.minY + candidate[index]![10]!));
    if (extentX > width + 1e-6 || extentY > depth + 1e-6) continue;
    // The native solver validates both outer footprints against the actual
    // printable polygon, extruder-specific areas and bed exclusions.
    const [placement] = solve(candidate);
    if (placement === null) continue;
    if (placement.requiresManualAdjustment) {
      if (placement.reason === "no_safe_layout_with_fixed_tower") fixedTower = placement.towerOuterBounds;
      continue;
    }
    const [dx, dy] = placement.modelTranslation;
    const columns = Math.ceil(Math.sqrt(candidate.length));
    // Bambu and Orca PartPlateList use a 1/5 bed gap and negative Y rows.
    const plateOrigins = split ? candidate.map((_, index): [number, number] => [
      index % columns * width * 1.2, -Math.floor(index / columns) * depth * 1.2,
    ]) : [];
    return {
      transforms: candidate.map((transform, index) => {
        const [originX, originY] = plateOrigins[index] ?? [0, 0];
        const positioned = [...transform];
        positioned[9]! += dx + originX;
        positioned[10]! += dy + originY;
        return positioned;
      }),
      placement,
      plateOrigins,
    };
  }

  const maxWidth = max(pieces.map((piece) => piece.maxX - piece.minX));
  const maxDepth = max(pieces.map((piece) => piece.maxY - piece.minY));
  const mm = (value: number): string => formatFixed(value, 1);
  if (maxWidth > width || maxDepth > depth) {
    throw new PuzzleLayoutError(
      `拼块所需尺寸最大为 ${mm(maxWidth)} × ${mm(maxDepth)} mm，超出 ${printer} 的 ` +
        `${mm(width)} × ${mm(depth)} mm 可打印床面。请缩小尺寸、增加分格或使用大幅面分块。 / ` +
        `Piece dimensions reach ${mm(maxWidth)} × ${mm(maxDepth)} mm and exceed the ` +
        `${mm(width)} × ${mm(depth)} mm ${printer} bed. Reduce the size, add grid divisions or use large-format tiling.`,
      "piece_exceeds_bed", { piece_size_mm: [maxWidth, maxDepth], bed_size_mm: [width, depth] },
    );
  }
  if (fixedTower !== null) {
    const { left, bottom, right, top } = fixedTower;
    const bounds = `X ${mm(left)}–${mm(right)}, Y ${mm(bottom)}–${mm(top)} mm`;
    throw new PuzzleLayoutError(
      `固定擦料塔外沿（${bounds}）与 ${printer} 可打印区域或拼块间距冲突。请开启自动摆塔，或将塔移至床面内的空位。 / ` +
        `The fixed tower envelope (${bounds}) has no safe clearance on the ${mm(width)} × ${mm(depth)} mm bed. ` +
        "Enable automatic tower placement or move the tower to a clear position inside the printable bed.",
      "fixed_tower_clearance", { tower_bounds_mm: [left, bottom, right, top], bed_size_mm: [width, depth] },
    );
  }
  if (pieces.length > MAX_NATIVE_PLATES && hasNativePlates) throw puzzlePlateLimitError(pieces.length);
  throw new PuzzleLayoutError(
    `拼块所需包围尺寸 ${mm(maxWidth)} × ${mm(maxDepth)} mm，机型 ${printer} 热床 ${mm(width)} × ${mm(depth)} mm，` +
      "无法留足打印及擦料塔间距。请缩小尺寸、增加分格或使用大幅面分块。 / " +
      `Pieces require up to ${mm(maxWidth)} × ${mm(maxDepth)} mm on the ${mm(width)} × ${mm(depth)} mm ${printer} bed. ` +
      "Reduce the size, add grid divisions or use large-format tiling to leave clearance for printing and the tower.",
    "placement_clearance", { piece_size_mm: [maxWidth, maxDepth], bed_size_mm: [width, depth] },
  );
}

/** `ET.tostring(root, encoding="unicode", xml_declaration=True)`. */
export const xmlDocument = (root: XmlElement): string => `<?xml version='1.0' encoding='utf-8'?>\n${xmlToString(root)}`;

function copyElement(source: XmlElement): XmlElement {
  const copy = new XmlElement(source.tag, new Map(source.attrib));
  copy.text = source.text;
  copy.tail = source.tail;
  copy.children.push(...source.children.map(copyElement));
  return copy;
}

/**
 * Expand the FatCat single-plate records using the actual per-plate previews. Changes `result` and `resources`.
 */
export function separatePlateMetadata(
  result: JsonObject, plateResources: readonly ReadonlyMap<string, Uint8Array>[], resources: Map<string, Uint8Array>,
): void {
  const parts = result["parts"] as JsonObject[];
  for (const part of [...parts]) {
    const role = pyGet(part, "resource_role") as string | null;
    const path = part["path"] as string;
    if (part["role"] === "model_settings") {
      const root = parseXml(part["content"]);
      const position = root.children.findIndex((child) => child.tag === "plate");
      const first = root.children[position]!;
      const isInstance = (child: XmlElement): boolean => child.tag === "model_instance";
      const instances = first.children.filter(isInstance);
      const shared = first.children.filter((child) => !isInstance(child));
      first.children.splice(0, Infinity, ...shared);
      root.children.splice(position, 1, ...instances.map((instance, index) => {
        const plate = copyElement(first);
        plate.children.push(instance);
        for (const entry of plate.findAll("metadata")) {
          const key = entry.get("key") ?? "";
          if (key === "plater_id") entry.attrib.set("value", String(index + 1));
          else if (key.endsWith("_file")) {
            entry.attrib.set("value", (entry.get("value") ?? "").replaceAll("_1.", `_${index + 1}.`));
          }
        }
        return plate;
      }));
      part["content"] = xmlDocument(root);
    } else if (path.endsWith("filament_sequence.json")) {
      const sequence: unknown = pyGetItem(pyJsonLoads(part["content"]), "plate_1");
      part["content"] = pyJsonDumps(Object.fromEntries(
        plateResources.map((_, index) => [`plate_${index + 1}`, sequence]),
      ));
    } else if (path.includes("_1.") && role !== null && resources.has(role)) {
      plateResources.forEach((previews, index) => {
        const key = index === 0 ? role : `${role}_${index + 1}`;
        resources.set(key, pyGetItem(Object.fromEntries(previews), role));
        if (index > 0) parts.push({ ...part, path: path.replaceAll("_1.", `_${index + 1}.`), resource_role: key });
      });
    }
  }
}
