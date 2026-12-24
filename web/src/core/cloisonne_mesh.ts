// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/cloisonne_mesh.py @ e31d78c8 (fit_keychain_loop is in keychain_fit.ts)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Assemble watertight print parts from a single cloisonné cell partition. Call `await initGeos()` and
 * `await initManifold()` first.
 */

import { ValueError } from "../engine/errors.ts";
import { linspace } from "../lib/np_math.ts";
import { rint } from "../lib/np_round.ts";
import { uniqueRows } from "../lib/np_sort.ts";
import type { ColorInput, Trimesh } from "../lib/trimesh.ts";
import type { Matrix4 } from "../lib/trimesh_ops.ts";
import {
  GEOSException, type Geometry, type Polygon, constrainedDelaunayTriangles, explainValidity, getParts, getPrecision,
  orientPolygons, setPrecision, unionAll,
} from "../wasm/geos.ts";
import { CrossSection, Manifold } from "../wasm/manifold.ts";
import type { CloisonneDesign, EnamelCell } from "./cloisonne.ts";
import { CloisonneSolidError } from "./errors.ts";
import { cloisonneWireMaterialName } from "./export_materials.ts";
import { ManifoldScope, meshFromSolid, solidError, solidFromMesh, withManifoldScope } from "./keychain_fit.ts";
import { type NdArray, buildLabeledSurfaceMesh } from "./layered_meshing.ts";
import { type BaseMesher, translateSurface } from "./mesh_generators.ts";
import { expandOutline, outlineWidths } from "./outline_geometry.ts";
import { toImage } from "./pipeline/pipeline_context.ts";
import { diagonalMatrix, surfaceToTrimesh, transformMesh } from "./pipeline/mesh_transforms.ts";
import { type LayerHeightContext, resolveCoatingHeightMm, resolveLayerHeightMm } from "./print_layers.ts";
import { type FrameContext, type RasterFrame, prepareRasterFrame, rasterFrameBands } from "./raster_frame.ts";
import { checkTaskCancelled } from "./task_cancellation.ts";
import { buildVectorLayeredVolume, printablePolygonParts } from "./vector_layer_geometry.ts";

/** `_section`: the polygons as a section. The caller deletes it. */
export function section(shape: Geometry): CrossSection {
  const rings = printablePolygonParts(shape).flatMap((polygon) => polygon.rings.map((ring) => ring.subarray(0, -2)));
  return new CrossSection(rings, "EvenOdd");
}

/** `_cap_triangles`: counterclockwise triangles as rows of x, y. */
function capTriangles(shape: Geometry): Float64Array {
  const triangles = getParts(constrainedDelaunayTriangles(shape)) as Polygon[];
  const out = new Float64Array(triangles.length * 6);
  triangles.forEach(({ rings }, index) => {
    const [ax, ay, bx, by, cx, cy] = rings[0]! as unknown as [number, number, number, number, number, number];
    const isClockwise = (bx - ax) * (cy - ay) < (by - ay) * (cx - ax);
    out.set(isClockwise ? [cx, cy, bx, by, ax, ay] : [ax, ay, bx, by, cx, cy], index * 6);
  });
  return out;
}

const NEAR = 0.00001;

/** Whether a point is less than `NEAR` from one of `points`. */
function nearPoints(points: readonly Float64Array[]): (x: number, y: number) => boolean {
  const cell = 0.001;
  const cells = new Map<number, number[]>();
  const key = (x: number, y: number): number => Math.floor(x / cell) * 2 ** 26 + Math.floor(y / cell);
  for (const ring of points) {
    for (let at = 0; at < ring.length; at += 2) {
      const members = cells.get(key(ring[at]!, ring[at + 1]!));
      if (members) members.push(ring[at]!, ring[at + 1]!);
      else cells.set(key(ring[at]!, ring[at + 1]!), [ring[at]!, ring[at + 1]!]);
    }
  }
  const isIn = (members: readonly number[] | undefined, x: number, y: number): boolean => {
    if (members === undefined) return false;
    for (let at = 0; at < members.length; at += 2) {
      const [dx, dy] = [members[at]! - x, members[at + 1]! - y];
      if (Math.sqrt(dx * dx + dy * dy) < NEAR) return true;
    }
    return false;
  };
  return (x, y) => {
    const keys = new Set([
      key(x - NEAR, y - NEAR), key(x + NEAR, y - NEAR), key(x - NEAR, y + NEAR), key(x + NEAR, y + NEAR),
    ]);
    for (const at of keys) if (isIn(cells.get(at), x, y)) return true;
    return false;
  };
}

/** `_bevel_solid`: a wall whose upper edges are cut off by `bevel`. The caller deletes it. */
function bevelSolid(source: Geometry, height: number, bevel: number): Manifold {
  // One indexed shell. Welding two tangent extrusions can leave coincident internal walls, which show up as zero-area
  // rings in a slicer's section.
  const shape = orientPolygons(source);
  const crown = setPrecision(shape.buffer(-bevel, { quadSegs: 5 }), 0.0001);
  if (crown.isEmpty) return extruded(shape, height);
  const cheek = shape.difference(crown);
  const polygons = getParts(shape) as Polygon[];
  const isNearCrown = nearPoints(getParts(crown).flatMap((part) => (part as Polygon).rings));
  const base = capTriangles(shape);
  const top = capTriangles(crown);
  const band = capTriangles(cheek);
  const wallPoints = polygons.reduce((total, { rings }) =>
    total + rings.reduce((sum, ring) => sum + (ring.length / 2 - 1) * 6, 0), 0);
  const xyz = new Float64Array(((base.length + top.length + band.length) / 2 + wallPoints) * 3);
  let at = 0;
  const add = (x: number, y: number, z: number): void => {
    xyz[at++] = x;
    xyz[at++] = y;
    xyz[at++] = z;
  };
  for (let triangle = 0; triangle < base.length; triangle += 6) {
    for (const corner of [4, 2, 0]) add(base[triangle + corner]!, base[triangle + corner + 1]!, 0);
  }
  for (let i = 0; i < top.length; i += 2) add(top[i]!, top[i + 1]!, height);
  const shoulder = height - bevel;
  for (let i = 0; i < band.length; i += 2) {
    add(band[i]!, band[i + 1]!, isNearCrown(band[i]!, band[i + 1]!) ? height : shoulder);
  }
  for (const { rings } of polygons) {
    for (const ring of rings) {
      const last = ring.length - 2;
      for (let i = 0; i < last; i += 2) {
        add(ring[i]!, ring[i + 1]!, 0);
        add(ring[i + 2]!, ring[i + 3]!, 0);
        add(ring[i + 2]!, ring[i + 3]!, shoulder);
      }
      for (let i = 0; i < last; i += 2) {
        add(ring[i]!, ring[i + 1]!, 0);
        add(ring[i + 2]!, ring[i + 3]!, shoulder);
        add(ring[i]!, ring[i + 1]!, shoulder);
      }
    }
  }
  const { values, inverse } = uniqueRows(xyz, 3, { inverse: true });
  return Manifold.fromMesh64(values, Uint32Array.from(inverse));
}

/** `_section(shape).extrude(height)` */
const extruded = (shape: Geometry, height: number): Manifold =>
  withManifoldScope((scope) => scope.keep(section(shape)).extrude(height));

/** `_wire_solid`. The caller deletes it. */
export function wireSolid(shape: Geometry, height: number, bevel: number): Manifold {
  if (!shape.isValid) throw solidError(explainValidity(shape));
  try {
    if (bevel <= 0) return extruded(shape, height);
    const solid = bevelSolid(shape, height, bevel);
    if (solid.status() !== "NotManifold" || getPrecision(shape) <= 0) return solid;
    // A fixed-grid overlay can collapse a short crown edge on the shoulder alone. Overlay the same outlines in double
    // precision so cap and shoulder triangulations retain the same boundary vertices.
    solid.delete();
    return bevelSolid(setPrecision(shape, 0), height, bevel);
  } catch (error) {
    if (error instanceof GEOSException || error instanceof ValueError) throw solidError(error.message);
    throw error;
  }
}

/** The pipeline context, as far as makePrintParts() reads it, with upstream's keys. */
export interface CloisonneMeshContext extends FrameContext, LayerHeightContext {
  cloisonne_design: CloisonneDesign;
  cloisonne_fill_mode?: string;
  cloisonne_wire_profile?: string;
  cloisonne_wire_source?: string | null;
  cloisonne_tiled_export?: boolean;
  cloisonne_wire_map_box?: unknown;
  /** The backing starts at layer 0. `wire_layers` is the height of the wire above the enamel. */
  backing_metadata: FrameContext["backing_metadata"] & {
    backing_z_range: readonly [number, number]; backing_color_id: number; wire_layers: number;
  };
  /** The recipes of the pixels. Only its number of layers is read. */
  material_matrix: { readonly shape: readonly number[] } | { readonly channels: number };
  slot_names: readonly string[];
  /** By slot index and by the name of a free colour. The new names are added. */
  preview_colors: Map<number | string, any>;
  free_color_set?: Iterable<string> | null;
  enable_coating?: boolean;
  coating_height_mm?: unknown;
  target_h: number;
  slicer?: string;
  // Results
  raster_frame?: RasterFrame;
  /** The frame of a design with a vector backing, or null if it has none. */
  cloisonne_outline_mesh?: Trimesh | null;
  cloisonne_vector_backing_mesh?: Trimesh;
  cloisonne_coating_mesh?: Trimesh;
}

/** `_backing_solid`: S06's actual cavity-carved slabs, including independent backing masks. */
function backingSolid(
  ctx: CloisonneMeshContext, mesher: BaseMesher, transform: Matrix4, backingId: number, topLayer: number,
): Manifold {
  const { data, dtype, shape: [layers, height, width] } = ctx.full_matrix as NdArray & { shape: readonly number[] };
  const edges = ctx.voxel_z_edges ? Array.from(ctx.voxel_z_edges, Number)
    : Array.from({ length: layers! + 1 }, (_, layer) => layer);
  const found = edges.findIndex((edge) => edge >= topLayer);
  const count = Math.min(layers!, found < 0 ? edges.length : found);
  const volume = {
    data: data.subarray(0, count * height! * width!), dtype, shape: [count, height!, width!],
  } as unknown as NdArray;
  const surface = mesher.generateMesh(volume, backingId, ctx.target_h, {
    zEdges: BigInt64Array.from(edges.slice(0, count + 1), (edge) => BigInt(Math.min(edge, topLayer))),
  });
  return surface === null ? Manifold.empty() : solidFromMesh(transformMesh(surfaceToTrimesh(surface), transform));
}

const ENAMEL_UNITS = 65536;

/**
 * `make_print_parts`: the enamel, backing and wire by material name, in upstream's order. `transform` goes from pixels
 * and layers to mm. Also sets the results of the context.
 */
export async function makePrintParts(
  ctx: CloisonneMeshContext, mesher: BaseMesher, transform: Matrix4,
): Promise<Map<string, Trimesh>> {
  const useVectorBacking = ctx.cloisonne_design.vectorBacking !== null && !ctx.frame_crop;
  if (![undefined, "printed", "empty"].includes(ctx.cloisonne_fill_mode)
    || ![undefined, "bevel", "flat"].includes(ctx.cloisonne_wire_profile)) {
    throw new ValueError("Unsupported cloisonné fill mode or wire profile");
  }
  if (!useVectorBacking && outlineWidths(ctx).some(Boolean)) {
    ctx.raster_frame = await prepareRasterFrame(ctx, mesher.boundaryMask);
  }
  return withManifoldScope((scope) => buildParts(ctx, mesher, transform, scope, useVectorBacking));
}

function buildParts(
  ctx: CloisonneMeshContext, mesher: BaseMesher, transform: Matrix4, scope: ManifoldScope, useVectorBacking: boolean,
): Map<string, Trimesh> {
  const design = ctx.cloisonne_design;
  const { nozzle, pixelRecipes } = design;
  const isPrinted = (ctx.cloisonne_fill_mode ?? "printed") === "printed";
  const wireSource = ctx.cloisonne_wire_source ?? "palette";
  const layer = resolveLayerHeightMm(ctx);
  const meta = ctx.backing_metadata;
  const baseLayers = Math.trunc(meta.backing_z_range[1]) + 1;
  const baseZ = baseLayers * layer;
  const matrix = ctx.material_matrix;
  const depth = isPrinted ? ("shape" in matrix ? matrix.shape[2] ?? 1 : matrix.channels) * layer : 0;
  const protrusion = meta.wire_layers * layer;
  const slots = ctx.slot_names;
  const colors = ctx.preview_colors;
  // The solids of each part. The enamel is only built when its part is: with the optical recipes of a large image, all
  // materials together would not fit in the WebAssembly memory.
  const parts = new Map<string, (() => Manifold)[]>();
  const addPart = (name: string, build: () => Manifold): void => {
    const members = parts.get(name);
    if (members) members.push(build);
    else parts.set(name, [build]);
  };
  const raised = (solid: Manifold, z: number): Manifold => scope.keep(scope.keep(solid).translate([0, 0, z]));
  const coatHeight = ctx.enable_coating ? resolveCoatingHeightMm(ctx.coating_height_mm) : 0;
  const coat: Manifold[] = [];
  const fills = isPrinted ? design.fills : design.cells;

  const { runs, roofs } = enamelRuns(ctx, fills, { layer, baseZ, depth, isPrinted });
  if (coatHeight) {
    fills.forEach((cell, index) => {
      coat.push(raised(extruded(cell.footprint, coatHeight), roofs[index]!));
    });
  }
  const sections = new Map(pixelRecipes ? fills.map(({ footprint }) => [footprint, scope.keep(section(footprint))]) : []);
  const floorName = slots[meta.backing_color_id];
  for (const [name, intervals] of runs) {
    const build = (): Manifold => withManifoldScope((local) => {
      const slabs = [...intervals.values()].sort((a, b) => a.start - b.start || a.stop - b.stop)
        .map(({ start, stop, footprints }) => {
          const area = local.keep(pixelRecipes
            ? CrossSection.batchBoolean(footprints.map((footprint) => sections.get(footprint)!), "Add")
            : section(unionAll(footprints, 0.0001)));
          const slab = local.keep(area.extrude((stop - start) / ENAMEL_UNITS));
          return local.keep(slab.translate([0, 0, start / ENAMEL_UNITS]));
        });
      const pigment = local.keep(Manifold.batchBoolean(slabs, "Add"));
      return scope.keep(local.keep(pigment.scale([1, 1, layer])).translate([0, 0, baseZ]));
    });
    // Manifold orders the faces of a union by the age of its solids, and the enamel is older than the floor.
    const early = name === floorName ? build() : null;
    addPart(name, early === null ? build : () => early);
  }

  const widths = outlineWidths(ctx);
  const frame = useVectorBacking || !widths.some(Boolean) ? null : ctx.raster_frame!;
  if (frame !== null && coatHeight && frame.ring.data.includes(1)) {
    const { data, height, width } = frame.ring;
    const cap = buildLabeledSurfaceMesh({ data, shape: [1, height, width], dtype: "bool" }, {
      materialId: true, heightPx: height,
    })!;
    translateSurface(cap, [-frame.pad, -frame.pad, 0]);
    const mesh = transformMesh(surfaceToTrimesh(cap), diagonalMatrix([ctx.pixel_scale, ctx.pixel_scale, coatHeight]));
    coat.push(raised(solidFromMesh(mesh), frame.bands[frame.bands.length - 1]!.stop * layer));
  }
  const backingId = meta.backing_color_id;
  // A custom flat chamber still prints its chosen colour as an optical stack.
  const isOptical = pixelRecipes || (wireSource === "custom" && isPrinted);
  const hasOpticalFloor = isOptical && !ctx.separate_backing;
  let floor: Manifold | null = null;
  const addFloor = (solid: Manifold): void => addPart(slots[backingId]!, () => solid);
  if (useVectorBacking) {
    const backing = design.vectorBacking!;
    let base = scope.keep(section(backing));
    if (widths.some(Boolean)) {
      const { data, height, width } = toImage(ctx.mask_solid);
      const bands = rasterFrameBands(ctx, {
        data: Uint8Array.from(data as ArrayLike<number>, (value) => (value ? 1 : 0)), height, width,
      });
      const envelope = scope.keep(section(expandOutline(backing, ...widths, { joinStyle: "mitre", mitreLimit: 2 })));
      const ring = scope.keep(envelope.subtract(base));
      ctx.cloisonne_outline_mesh = null;
      if (bands.length > 0 && !ring.isEmpty()) {
        if (bands[0]!.owner === "backing") base = envelope;
        const { start, stop } = bands[bands.length - 1]!;
        ctx.cloisonne_outline_mesh = meshFromSolid(raised(ring.extrude((stop - start) * layer), start * layer));
        if (coatHeight) coat.push(raised(ring.extrude(coatHeight), stop * layer));
      }
    }
    floor = scope.keep(base.extrude(baseZ));
    if (ctx.separate_backing) ctx.cloisonne_vector_backing_mesh = meshFromSolid(floor);
    else if (!hasOpticalFloor) addFloor(floor);
  } else if (!ctx.separate_backing) {
    floor = scope.keep(backingSolid(ctx, mesher, transform, backingId, baseLayers));
    if (!hasOpticalFloor && !floor.isEmpty()) addFloor(floor);
  }

  // Arachne can drop a single nominal bead on the crown at tight turns. Reserve a land of 1.3 nozzles on a bevel;
  // narrower wires stay flat.
  let bevel = (ctx.cloisonne_wire_profile ?? "bevel") === "bevel"
    ? Math.max(0, Math.min(0.16, (design.width - 1.3 * nozzle) / 2, protrusion / 3)) : 0;
  const isStructural = wireSource === "structural";
  // Short branches on a photographic contour need crown clearance for the returning path as well as the incoming bead.
  if (isStructural) bevel = Math.min(bevel, Math.max(0, (design.width - 1.55 * nozzle) / 2));
  const wireHeight = depth + protrusion;
  let wire: Manifold | null = null;
  try {
    wire = scope.keep(wireSolid(design.wire, wireHeight, bevel));
  } catch (error) {
    if (!(error instanceof CloisonneSolidError && bevel && isStructural)) throw error;
  }
  if (wire === null || (bevel && isStructural && wire.status() !== "NoError")) {
    // A bevel can meet itself at a microscopic concave corner. Preserve the exact footprint and retry with a shallower
    // crown on this part.
    bevel /= 2;
    wire = scope.keep(wireSolid(design.wire, wireHeight, bevel));
  }
  const raisedWire = scope.keep(wire.translate([0, 0, baseZ]));
  const wireName = cloisonneWireMaterialName(slots);
  addPart(wireName, () => raisedWire);
  colors.set(wireName, [218, 165, 32, 255]);
  if (coatHeight) {
    coat.push(scope.keep(scope.keep(raisedWire.translate([0, 0, coatHeight])).subtract(raisedWire)));
    ctx.cloisonne_coating_mesh = meshFromSolid(scope.keep(Manifold.batchBoolean(coat, "Add")));
  }

  const meshes = new Map<string, Trimesh>();
  if (hasOpticalFloor && floor !== null && !floor.isEmpty()) {
    let name = "Backing";
    while (parts.has(name)) name += "_base";
    const mesh = meshFromSolid(scope.keep(floor.simplify(0.00005)));
    Object.assign(mesh.metadata, {
      name, bambu_material_name: slots[backingId], lumina_print_role: "backing",
    });
    mesh.visual.faceColors = colors.get(backingId) as ColorInput;
    meshes.set(name, mesh);
  }
  for (const [name, builders] of parts) {
    checkTaskCancelled();
    const isWire = name === wireName;
    let mesh: Trimesh;
    if (isWire && !bevel && wireSource !== "palette") {
      mesh = buildVectorLayeredVolume(
        [{ geometry: design.wire, height: wireHeight, z_offset: baseZ }], { scaleMmPerSvgUnit: 1 },
      )!;
    } else {
      // Remove sub-micron intersection slivers before native 3MF float coordinates can fold their facets or round two
      // vertices to one point.
      const pieces = builders.map((build) => build());
      mesh = withManifoldScope((local) => {
        const solid = local.keep(Manifold.batchBoolean(pieces, "Add"));
        return meshFromSolid(local.keep(solid.simplify(isWire ? 0.0002 : 0.00005)));
      });
      for (const piece of pieces) piece.delete();
    }
    const { metadata } = mesh;
    metadata.name = name;
    if (isOptical && runs.has(name)) {
      metadata.lumina_print_role = "optical_enamel";
      if (pixelRecipes && wireSource === "custom" && ctx.cloisonne_tiled_export) {
        metadata.optical_slice_closing_radius_mm = 0.0001;
      }
      if (isStructural && design.width >= 1.3 * nozzle) {
        metadata.optical_slice_resolution_mm = 0.0005;
        // A crown spanning a slice plane leaves distinct outlines that Bambu's default gap closing can fuse into
        // apparent unsupported islands.
        if ((ctx.slicer ?? "BambuStudio") === "BambuStudio" && bevel >= layer / 2 && !ctx.cloisonne_tiled_export
          && (ctx.cloisonne_wire_map_box ?? null) === null) {
          metadata.optical_slice_closing_radius_mm = 0.0001;
        }
      }
    } else if (isPrinted && runs.has(name)) {
      metadata.lumina_print_role = "flat_enamel";
    }
    if (isWire) {
      metadata.bambu_material_name = wireName;
      let role = "wire";
      if (!isPrinted && wireSource === "lineart") role = "empty_lineart_wire";
      else if (!isPrinted && wireSource === "custom") role = "custom_empty_wire";
      else if (isPrinted && wireSource === "custom" && !pixelRecipes) role = "custom_flat_wire";
      metadata.lumina_print_role = role;
    }
    mesh.visual.faceColors = (colors.has(name) ? colors.get(name) : colors.get(slots.indexOf(name))) as ColorInput;
    meshes.set(name, mesh);
  }
  return meshes;
}

/** Footprints of one material that share an interval of Z, in 1/65536 layers above the backing. */
interface EnamelRun {
  start: number;
  stop: number;
  footprints: Geometry[];
}

/** The runs of equal material in the recipes, by material name, and the top of the enamel of each cell in mm. */
function enamelRuns(
  { slot_names: slots, preview_colors: colors, free_color_set: freeColors, cloisonne_design: design }: CloisonneMeshContext,
  fills: readonly EnamelCell[],
  { layer, baseZ, depth, isPrinted }: { layer: number; baseZ: number; depth: number; isPrinted: boolean },
): { runs: Map<string, Map<string, EnamelRun>>; roofs: number[] } {
  const runs = new Map<string, Map<string, EnamelRun>>();
  if (!isPrinted) return { runs, roofs: fills.map(() => baseZ) };
  const free = new Set([...freeColors ?? []].map((color) => String(color).toLowerCase()));
  // Neighbouring optical recipes can swap A/B at the same Z. Their solids would meet along a zero-area edge. Give each
  // directed transition a unique sub-layer height; every interface still belongs to exactly two materials.
  const offsets = new Map<string, number>();
  if (!design.pixelRecipes && fills.length > design.cells.length) {
    const transitions = new Map<string, [number, number]>();
    for (const { recipe } of fills) {
      for (let i = 1; i < recipe.length; i++) {
        const [a, b] = [recipe[i]!, recipe[i - 1]!];
        if (a !== b && a >= 0 && b >= 0) transitions.set(`${a},${b}`, [a, b]);
      }
    }
    const pairs = [...transitions].sort(([, x], [, y]) => x[0] - y[0] || x[1] - y[1]);
    const fractions = linspace(-1, 1, pairs.length);
    const reach = Math.min(0.003 / layer, 0.04);
    pairs.forEach(([key], index) => offsets.set(key, rint(fractions[index]! * reach * ENAMEL_UNITS)));
  }
  const add = (name: string, start: number, stop: number, footprint: Geometry): void => {
    let intervals = runs.get(name);
    if (intervals === undefined) runs.set(name, intervals = new Map());
    const key = `${start},${stop}`;
    const run = intervals.get(key);
    if (run) run.footprints.push(footprint);
    else intervals.set(key, { start, stop, footprints: [footprint] });
  };
  const roofs = fills.map(({ recipe, rgb, footprint }) => {
    const hex = rgb.map((value) => value.toString(16).padStart(2, "0")).join("");
    if (free.has(`#${hex}`)) {
      const name = `Free_${hex}`;
      colors.set(name, [...rgb, 255]);
      add(name, 0, recipe.length * ENAMEL_UNITS, footprint);
      return baseZ + depth;
    }
    let roof = baseZ;
    let start = 0;
    const stack = [...recipe].reverse();
    stack.forEach((material, index) => {
      const next = stack[index + 1];
      if (material === next) return;
      const offset = next === undefined ? 0 : offsets.get(`${material},${next}`) ?? 0;
      const stop = (index + 1) * ENAMEL_UNITS + offset;
      if (material >= 0) {
        add(slots[material]!, start, stop, footprint);
        roof = baseZ + (stop * layer) / ENAMEL_UNITS;
      }
      start = stop;
    });
    return roof;
  });
  return { runs, roofs };
}
