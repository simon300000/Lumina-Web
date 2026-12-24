// SPDX-License-Identifier: AGPL-3.0-only
//
// The manifold3d fallback of meshFromAnalyticExtrusion (web/src/core/pipeline/vector_glb_preview.ts) against
// core/pipeline/vector_glb_preview.py _mesh_from_analytic_extrusion / _mesh_from_extrusion_v2 and
// s11_glb_preview._build_color_extruded_mesh_v2. Rules fixed on 2026-12-05, before the reference was generated and
// before the implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_glb_manifold_fallback/cases.json (tools/oracle/gen_vector_glb_manifold_fallback.py),
// with lumina-kernels 0.1.1 and manifold3d 3.5.5 (the Web uses the Manifold 3.5.5 WASM of web/src/wasm/manifold.ts).
//
// E: the error type and message, if any; is_watertight; the number of vertices and faces; the faces.
// N: vertices and bounds within 1e-6 mm (absolute); volume within 1e-9 relative.
// The reference must have v2_calls > 0 in every case except plain_square (otherwise it does not test the fallback).
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { meshFromAnalyticExtrusion } from "../../src/core/pipeline/vector_glb_preview.ts";
import { checkWatertight } from "../../src/lib/trimesh_ops.ts";
import { initEarcut } from "../../src/wasm/earcut.ts";
import { fromWkt, initGeos } from "../../src/wasm/geos.ts";
import { initManifold } from "../../src/wasm/manifold.ts";

type Json = any;
const reference = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/vector_glb_manifold_fallback/cases.json", import.meta.url), "utf8"));

beforeAll(async () => {
  await Promise.all([initGeos(), initEarcut(), initManifold()]);
});

/** The signed volume of a closed triangle mesh (divergence theorem), as trimesh's mass properties compute it. */
function volume(vertices: ArrayLike<number>, faces: ArrayLike<number>): number {
  let total = 0;
  for (let f = 0; f < faces.length; f += 3) {
    const [a, b, c] = [faces[f]! * 3, faces[f + 1]! * 3, faces[f + 2]! * 3];
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = [vertices[a]!, vertices[a + 1]!, vertices[a + 2]!, vertices[b]!,
      vertices[b + 1]!, vertices[b + 2]!, vertices[c]!, vertices[c + 1]!, vertices[c + 2]!];
    total += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  return total / 6;
}

function bounds(vertices: ArrayLike<number>): number[] {
  const out = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < vertices.length; i += 1) {
    out[i % 3] = Math.min(out[i % 3]!, vertices[i]!);
    out[3 + (i % 3)] = Math.max(out[3 + (i % 3)]!, vertices[i]!);
  }
  return out;
}

describe("vector GLB manifold fallback", () => {
  it("has the expected references", () => {
    expect(reference.cases.map((c: Json) => c.name)).toEqual(
      ["hole_touching_shell", "holes_touching", "mixed", "small", "plain_square"]);
    for (const c of reference.cases) expect([c.name, c.v2_calls > 0]).toEqual([c.name, c.name !== "plain_square"]);
  });

  for (const wanted of reference.cases) {
    it(wanted.name, () => {
      let mesh: ReturnType<typeof meshFromAnalyticExtrusion> | null = null;
      let error: unknown = null;
      try {
        mesh = meshFromAnalyticExtrusion({ footprints: [fromWkt(wanted.wkt)], z_min: wanted.z_min, z_max: wanted.z_max });
      } catch (caught) {
        error = caught;
      }
      if (wanted.error) {
        expect([(error as Error)?.constructor.name, (error as Error)?.message]).toEqual(wanted.error);
        return;
      }
      if (error) throw error;
      const vertices = Array.from(mesh!.vertices as ArrayLike<number>);
      const faces = Array.from(mesh!.faces as ArrayLike<number>);
      const out: string[] = [];
      if (checkWatertight(mesh!).isWatertight !== wanted.is_watertight) out.push("is_watertight differs");
      if (vertices.length !== wanted.vertices.data.length) out.push(`${vertices.length / 3} vertices, expected ${wanted.vertices.shape[0]}`);
      if (faces.length !== wanted.faces.data.length) out.push(`${faces.length / 3} faces, expected ${wanted.faces.shape[0]}`);
      if (!out.length) {
        const far = vertices.findIndex((v, i) => !(Math.abs(v - wanted.vertices.data[i]) <= 1e-6));
        if (far >= 0) out.push(`vertex value ${far}: ${vertices[far]}, expected ${wanted.vertices.data[far]}`);
        if (JSON.stringify(faces) !== JSON.stringify(wanted.faces.data)) out.push("faces differ");
      }
      const got = bounds(vertices);
      const want = wanted.bounds.data as number[];
      if (got.some((v, i) => !(Math.abs(v - want[i]!) <= 1e-6))) out.push(`bounds ${got}, expected ${want}`);
      const v = volume(vertices, faces);
      if (!(Math.abs(v - wanted.volume) <= 1e-9 * Math.abs(wanted.volume))) out.push(`volume ${v}, expected ${wanted.volume}`);
      expect(out).toEqual([]);
    });
  }
});
