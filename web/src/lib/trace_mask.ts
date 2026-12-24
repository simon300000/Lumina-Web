// SPDX-License-Identifier: AGPL-3.0-only
// Ported from lumina-kernels 0.1.1 (AGPL-3.0-only, https://github.com/MOVIBALE/lumina-kernels), trace_mask of
// src/pixel_geometry.cpp, which Lumina-Layers uses since e31d78c8. The order of polygons, rings and points and the start
// points are the same, because Manifold and GEOS results depend on them.

// Directions of an edge between pixel corners: right, down, left, up.
const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];

/**
 * `lumina_kernels.trace_mask(mask, flip_y)`: the pixel outlines of the 4-connected regions of the nonzero pixels, ordered
 * by the last pixel of each region. Every region is its shell and then its holes; every ring is closed (the first point
 * is repeated) and has flat x, y pairs. With `flipY`, y = height - row.
 */
export function traceMask(mask: ArrayLike<number>, width: number, height: number, flipY = false): Float64Array[][] {
  // The region of every pixel.
  const labels = new Int32Array(width * height).fill(-1);
  const parent: number[] = [];
  const root = (id: number): number => {
    while (parent[id] !== id) id = parent[id] = parent[parent[id]!]!;
    return id;
  };
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      if (!mask[i]) continue;
      const left = x > 0 && labels[i - 1]! >= 0 ? root(labels[i - 1]!) : -1;
      const up = y > 0 && labels[i - width]! >= 0 ? root(labels[i - width]!) : -1;
      if (left < 0 && up < 0) {
        labels[i] = parent.length;
        parent.push(parent.length);
      } else if (left < 0 || up < 0) {
        labels[i] = Math.max(left, up);
      } else {
        labels[i] = parent[Math.max(left, up)] = Math.min(left, up);
      }
    }
  }
  const lastPixel = new Map<number, number>();
  const edgeCount = new Uint32Array(parent.length + 1);
  const isSet = (x: number, y: number) => x >= 0 && x < width && y >= 0 && y < height && !!mask[y * width + x];
  const forEachEdge = (use: (label: number, x: number, y: number, direction: number) => void) => {
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i++) {
        const label = labels[i]!;
        if (label < 0) continue;
        if (!isSet(x - 1, y)) use(label, x, y, 1);
        if (!isSet(x, y + 1)) use(label, x, y + 1, 0);
        if (!isSet(x + 1, y)) use(label, x + 1, y + 1, 3);
        if (!isSet(x, y - 1)) use(label, x + 1, y, 2);
      }
    }
  };
  for (let i = 0; i < labels.length; i++) {
    if (labels[i]! < 0) continue;
    labels[i] = root(labels[i]!);
    lastPixel.set(labels[i]!, i);
  }

  // The edges of each region, in the order of the pixels.
  forEachEdge((label) => { edgeCount[label + 1]!++; });
  const edgeStart = edgeCount;
  for (let label = 1; label < edgeStart.length; label++) edgeStart[label]! += edgeStart[label - 1]!;
  const next = edgeStart.slice();
  const corners = new Uint32Array(edgeStart[parent.length] ?? 0);
  const directions = new Uint8Array(corners.length);
  const stride = width + 1;
  forEachEdge((label, x, y, direction) => {
    const at = next[label]!++;
    corners[at] = y * stride + x;
    directions[at] = direction;
  });

  // The edges of the current region that leave a corner and are not used yet: at most two, as direction + 1, the first
  // one in the low four bits.
  const unused = new Uint8Array(stride * (height + 1));
  const result: Float64Array[][] = [];
  for (const [label] of [...lastPixel].sort(([, a], [, b]) => a - b)) {
    const from = edgeStart[label]!;
    const to = edgeStart[label + 1]!;
    for (let at = from; at < to; at++) {
      const corner = corners[at]!;
      unused[corner]! |= (directions[at]! + 1) << (unused[corner] ? 4 : 0);
    }
    const shells: Float64Array[] = [];
    const holes: Float64Array[] = [];
    for (const start of corners.subarray(from, to).sort()) {
      while (unused[start]) {
        const first = (unused[start]! & 15) - 1;
        unused[start]! >>= 4;
        const startX = start % stride;
        const startY = Math.floor(start / stride);
        const points: number[] = [];
        let direction = first;
        let x = startX + DX[first]!;
        let y = startY + DY[first]!;
        while (x !== startX || y !== startY) {
          const corner = y * stride + x;
          const edges = unused[corner]!;
          const a = (edges & 15) - 1;
          const b = (edges >> 4) - 1;
          const chosen = [direction + 1, direction, direction + 3, direction + 2].map((turn) => turn & 3)
            .find((turn) => turn === a || turn === b);
          if (chosen === undefined) throw new Error("Open mask boundary ring");
          unused[corner] = chosen === a ? edges >> 4 : edges & 15;
          // Only corners where the direction changes are points of the ring.
          if (chosen !== direction) points.push(x, y);
          direction = chosen;
          x += DX[direction]!;
          y += DY[direction]!;
        }
        if (direction !== first) points.unshift(startX, startY);
        points.push(points[0]!, points[1]!);
        let area = 0;
        for (let i = 2; i < points.length; i += 2) area += points[i - 2]! * points[i + 1]! - points[i]! * points[i - 1]!;
        if (flipY) for (let i = 1; i < points.length; i += 2) points[i] = height - points[i]!;
        (area > 0 ? holes : shells).push(Float64Array.from(points));
      }
    }
    result.push([...shells, ...holes]);
  }
  return result;
}
