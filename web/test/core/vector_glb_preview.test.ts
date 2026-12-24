// SPDX-License-Identifier: AGPL-3.0-only
//
// The analytic SVG GLB preview (web/src/core/pipeline/vector_glb_preview.ts, quick path) against
// core/pipeline/vector_glb_preview.py. Rules fixed on 2026-12-02, before the reference was generated and before the
// implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_glb_preview/cases.json (tools/oracle/gen_vector_glb_preview.py). For each SVG, the
// original preview cache with the API defaults, then load_vector_quick_preview_source, build_vector_quick_preview_parts
// and export_vector_quick_preview_glb with the render inputs of async_glb. The Web runs generatePreviewCached and the
// same three steps on its own preview cache and parse/clip cache file.
//
// The GLB is display-only, so its bytes are not compared (main's plan for block D: structure and vertex counts).
//
// E (exact): the fallback reasons and their order; every part (source name, export name, role, RGBA, recolourable
// flag, height key, number of extrusions and footprints); in the GLB: asset, extensionsUsed, extensionsRequired,
// scenes and their extras, the nodes (name, mesh, children, extras), the meshes (name, number and order of
// primitives, mode, material, extras, the attribute names, and for every accessor its componentType, type and
// normalized flag), and the materials. For documents that svg-core draws, also the count of every accessor.
// N (floating point): Z ranges of extrusions and node transforms within 1e-9, absolute or relative; accessor min and
// max: integers (quantized positions) within 1, floats within 1e-6 relative or 1e-6 mm. For documents that the legacy
// parser draws, accessor counts are not compared and float min and max are within 1e-3 mm.
// Not compared: the bytes of the buffers, and times.
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { generatePreviewCached } from "../../src/core/converter.ts";
import { type NativeSvgModule, loadNativeModule } from "../../src/core/native_svg_adapter.ts";
import "../../src/core/pipeline/vector_branch.ts";
import {
  type VectorPreviewFallbackReason, buildVectorQuickPreviewParts, exportVectorQuickPreviewGlb,
  loadVectorQuickPreviewSource, vectorBackingRgba,
} from "../../src/core/pipeline/vector_glb_preview.ts";
import { openFileWriter } from "../../src/engine/storage.ts";
import { initEarcut } from "../../src/wasm/earcut.ts";
import { initGeos } from "../../src/wasm/geos.ts";
import { type OpenCV, loadOpenCV } from "../../src/wasm/opencv.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("vector_glb_preview/cases.json", fixtures), "utf8"));
const LEGACY = new Set(["legacy_shapes"]);
const BASE = { lut_path: "luts/rybw4.npy", target_width_mm: 60, color_mode: "4-Color (RYBW)", modeling_mode: "vector", quantize_colors: 48 };

let cv: OpenCV;
let native: NativeSvgModule;

beforeAll(async () => {
  [cv] = await Promise.all([loadOpenCV(), initGeos(), initEarcut()]);
  native = await loadNativeModule(1);
  for (const [from, to] of [["common/luts/", "luts"], ["common/svg/", "svg"], ["vector_extra_svg/", "svg"]]) {
    const dir = new URL(from, fixtures);
    for (const file of readdirSync(dir)) {
      const writer = await openFileWriter(`${to}/${file}`);
      writer.write(new Uint8Array(readFileSync(new URL(file, dir))));
      await writer.close();
    }
  }
});

/** The JSON chunk of a GLB. */
function glbJson(bytes: Uint8Array): any {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(view.getUint32(0, true)).toBe(0x46546c67);
  const length = view.getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + length)));
}

const orNull = (value: unknown) => (value === undefined ? null : value);

/** The summary of tools/oracle/gen_vector_glb_preview.py. */
function summarise(tree: any): any {
  const accessor = (index: number | undefined) => {
    if (index === undefined || index === null) return null;
    const a = tree.accessors[index];
    return Object.fromEntries(["count", "componentType", "type", "normalized", "min", "max"].map((key) => [key, orNull(a[key])]));
  };
  return {
    asset: orNull(tree.asset),
    extensionsUsed: orNull(tree.extensionsUsed),
    extensionsRequired: orNull(tree.extensionsRequired),
    scene: orNull(tree.scene),
    scenes: orNull(tree.scenes),
    nodes: (tree.nodes ?? []).map((node: any) => Object.fromEntries(
      ["name", "mesh", "matrix", "translation", "rotation", "scale", "children", "extras"].map((key) => [key, orNull(node[key])]))),
    meshes: (tree.meshes ?? []).map((mesh: any) => ({
      name: orNull(mesh.name),
      primitives: (mesh.primitives ?? []).map((p: any) => ({
        mode: orNull(p.mode),
        attributes: Object.fromEntries(Object.entries(p.attributes ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([name, index]) => [name, accessor(index as number)])),
        indices: accessor(p.indices),
        material: orNull(p.material),
        extras: orNull(p.extras),
      })),
      extras: orNull(mesh.extras),
    })),
    materials: orNull(tree.materials),
  };
}

const close = (a: number, b: number, abs: number, rel: number) => a === b || Math.abs(a - b) <= abs || Math.abs(a - b) <= rel * Math.abs(b);
const json = (value: unknown) => JSON.stringify(value);

/** Differences from the reference by the rules above. */
function compareCase(got: any, wanted: any, legacy: boolean): string[] {
  const out: string[] = [];
  const exact = (path: string, a: unknown, b: unknown) => { if (json(a) !== json(b)) out.push(`${path}: ${json(a)}, expected ${json(b)}`); };
  const numbers = (path: string, a: unknown, b: unknown, test: (x: number, y: number) => boolean) => {
    if (a === null || b === null || !Array.isArray(a) || !Array.isArray(b)) return exact(path, a, b);
    if (a.length !== b.length || a.some((x, i) => !test(x, b[i]))) out.push(`${path}: ${json(a)}, expected ${json(b)}`);
  };
  const tight = (x: number, y: number) => close(x, y, 1e-9, 1e-9);
  exact("fallbacks", got.fallbacks, wanted.fallbacks);
  exact("render_inputs", got.render_inputs, wanted.render_inputs);
  exact("parts.length", got.parts?.length, wanted.parts?.length);
  (wanted.parts ?? []).forEach((w: any, i: number) => {
    const g = got.parts?.[i] ?? {};
    for (const key of ["source_name", "export_name", "role", "rgba", "is_recolorable", "height_key"]) exact(`parts[${i}].${key}`, g[key], w[key]);
    exact(`parts[${i}].extrusions.length`, g.extrusions?.length, w.extrusions.length);
    w.extrusions.forEach((e: number[], j: number) => {
      const h = g.extrusions?.[j] ?? [];
      exact(`parts[${i}].extrusions[${j}].footprints`, h[2], e[2]);
      numbers(`parts[${i}].extrusions[${j}].z`, h.slice(0, 2), e.slice(0, 2), tight);
    });
  });
  const [a, b] = [got.glb ?? null, wanted.glb ?? null];
  if (a === null || b === null) return exact("glb", a, b), out;
  for (const key of ["asset", "extensionsUsed", "extensionsRequired", "scene", "scenes", "materials"]) exact(`glb.${key}`, a[key], b[key]);
  exact("glb.nodes.length", a.nodes.length, b.nodes.length);
  b.nodes.forEach((w: any, i: number) => {
    const g = a.nodes[i] ?? {};
    for (const key of ["name", "mesh", "children", "extras"]) exact(`nodes[${i}].${key}`, g[key], w[key]);
    for (const key of ["matrix", "translation", "rotation", "scale"]) numbers(`nodes[${i}].${key}`, g[key], w[key], tight);
  });
  exact("glb.meshes.length", a.meshes.length, b.meshes.length);
  b.meshes.forEach((w: any, i: number) => {
    const g = a.meshes[i] ?? { primitives: [] };
    exact(`meshes[${i}].name`, g.name, w.name);
    exact(`meshes[${i}].extras`, g.extras, w.extras);
    exact(`meshes[${i}].primitives.length`, g.primitives.length, w.primitives.length);
    w.primitives.forEach((wp: any, j: number) => {
      const gp = g.primitives[j] ?? {};
      const path = `meshes[${i}].primitives[${j}]`;
      for (const key of ["mode", "material", "extras"]) exact(`${path}.${key}`, gp[key], wp[key]);
      exact(`${path}.attributes`, Object.keys(gp.attributes ?? {}), Object.keys(wp.attributes));
      const accessors: [string, any, any][] = [...Object.entries(wp.attributes).map(([name, acc]) =>
        [`${path}.attributes.${name}`, gp.attributes?.[name], acc] as [string, any, any]), [`${path}.indices`, gp.indices, wp.indices]];
      for (const [where, ga, wa] of accessors) {
        if (wa === null || ga === null || ga === undefined) { exact(where, ga, wa); continue; }
        for (const key of ["componentType", "type", "normalized"]) exact(`${where}.${key}`, ga[key], wa[key]);
        if (!legacy) exact(`${where}.count`, ga.count, wa.count);
        const isFloat = wa.componentType === 5126;
        const test = !isFloat ? (x: number, y: number) => Math.abs(x - y) <= 1
          : legacy ? (x: number, y: number) => Math.abs(x - y) <= 1e-3
            : (x: number, y: number) => close(x, y, 1e-6, 1e-6);
        numbers(`${where}.min`, ga.min, wa.min, test);
        numbers(`${where}.max`, ga.max, wa.max, test);
      }
    });
  });
  return out;
}

/** The Web side of tools/oracle/gen_vector_glb_preview.py:run_case. */
async function runCase(name: string, split = false): Promise<any> {
  const [, cache, status] = await generatePreviewCached({ ...BASE, image_path: `svg/${name}.svg` });
  const fallbacks: VectorPreviewFallbackReason[] = [];
  const result: any = { name, preview_status: status, fallbacks };
  const c = cache as Record<string, any> | null;
  if (c === null || !("vector_parse_clip_cache_blob" in c)) return { ...result, error: "no parse/clip cache blob" };
  const source = loadVectorQuickPreviewSource(c.vector_parse_clip_cache_blob, {
    expectedProvenance: c.vector_parse_clip_cache_provenance, native, onFallback: (reason) => fallbacks.push(reason),
  });
  if (source === null) return { ...result, source: null };
  let { matched_rgb } = c;
  if (split) {
    const { width } = matched_rgb;
    matched_rgb = { ...matched_rgb, data: matched_rgb.data.map((value: number, index: number) =>
      Math.floor(index / 3) % width < Math.floor(width / 2) ? [10, 20, 30][index % 3]! : value) };
  }
  const inputs = {
    matched_rgb, height_identity_rgb: c.height_identity_rgb, mask_solid: c.mask_solid,
    backing_rgba: vectorBackingRgba(c), backing_thickness_mm: c.spacer_thick ?? 1.6,
    max_color_groups: Math.max(128, Math.trunc(Number(c.glb_max_meshes) || 0)),
  };
  result.render_inputs = { backing_rgba: [...inputs.backing_rgba], backing_thickness_mm: inputs.backing_thickness_mm,
    max_color_groups: inputs.max_color_groups };
  const parts = buildVectorQuickPreviewParts(source, inputs, cv, (reason) => fallbacks.push(reason));
  if (!parts || parts.length === 0) return { ...result, parts: null };
  result.parts = parts.map((p) => ({
    source_name: p.source_name, export_name: p.export_name, role: p.role, rgba: [...p.rgba], is_recolorable: p.is_recolorable,
    height_key: p.height_key, extrusions: p.extrusions.map((e) => [e.z_min, e.z_max, e.footprints.length]),
  }));
  result.glb = summarise(glbJson(exportVectorQuickPreviewGlb(parts)));
  return result;
}

describe("analytic vector GLB preview", () => {
  it("has the expected references", () => {
    expect(reference.cases.map((c: { name: string }) => c.name)).toEqual(["basic_shapes", "occlusion", "holes", "legacy_shapes", "touching"]);
    expect(reference.inputs).toEqual({ lut: "tests/fixtures/common/luts/rybw4.npy", color_mode: "4-Color (RYBW)",
      target_width_mm: 60, quantize_colors: 48 });
  });

  it("the comparison notices a changed part, node transform or accessor count", async () => {
    const wanted = reference.cases[0];
    const got = await runCase(wanted.name);
    const changes: ((value: any) => void)[] = [
      (value) => { value.parts[0].height_key = "000000"; },
      (value) => { value.glb.nodes[0].translation[0] += 1e-6; },
      (value) => { value.glb.meshes[0].primitives[0].indices.count += 3; },
      (value) => { value.glb.meshes[0].primitives[0].attributes.POSITION.max[0] -= 2; },
    ];
    for (const change of changes) {
      const copy = structuredClone(got);
      change(copy);
      expect(compareCase(copy, wanted, false).length).toBeGreaterThan(0);
    }
  }, 120_000);

  for (const wanted of reference.cases) {
    it(`${LEGACY.has(wanted.name) ? "legacy parser: " : ""}${wanted.name}`, async () => {
      const got = await runCase(wanted.name);
      expect(got.error ?? null).toBe(wanted.error ?? null);
      expect(compareCase(got, wanted, LEGACY.has(wanted.name))).toEqual([]);
    }, 120_000);
  }

  // tests/fixtures/vector_glb_preview_split (tools/oracle/gen_vector_glb_preview_split.py): the left half of the matched
  // colours is one colour, so components with two colours are divided along the pixels (union, difference, coverage).
  const split = JSON.parse(readFileSync(new URL("vector_glb_preview_split/cases.json", fixtures), "utf8"));
  it("has the expected split references", () => {
    expect(split.cases.map((c: any) => [c.name, c.fallbacks.length, c.parts?.length ?? null])).toEqual([
      ["basic_shapes", 1, null], ["occlusion", 1, null], ["holes", 0, 4], ["touching", 0, 6]]);
  });
  for (const wanted of split.cases) {
    it(`split: ${wanted.name}`, async () => {
      expect(compareCase(await runCase(wanted.name, true), wanted, false)).toEqual([]);
    }, 120_000);
  }
});
