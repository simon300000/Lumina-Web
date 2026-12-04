// SPDX-License-Identifier: AGPL-3.0-only
//
// The manifold3d fallback of meshFromAnalyticExtrusion (web/src/core/pipeline/vector_glb_preview.ts) against
// core/pipeline/vector_glb_preview.py _mesh_from_analytic_extrusion / _mesh_from_extrusion_v2 and
// s11_glb_preview._build_color_extruded_mesh_v2. Rules fixed on 2026-12-05, before the reference was generated and
// before the implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_glb_manifold_fallback/cases.json (tools/oracle/gen_vector_glb_manifold_fallback.py),
// with rasterio and manifold3d 3.5.5 (the Web uses the Manifold 3.5.5 WASM of web/src/wasm/manifold.ts).
//
// E: the error type and message, if any; is_watertight; the number of vertices and faces; the faces.
// N: vertices and bounds within 1e-6 mm (absolute); volume within 1e-9 relative.
// The reference must have v2_calls > 0 in every case except plain_square (otherwise it does not test the fallback).
import { describe, it } from "vitest";

describe("vector GLB manifold fallback", () => {
  it.todo("hole_touching_shell, holes_touching, mixed, small, plain_square");
});
