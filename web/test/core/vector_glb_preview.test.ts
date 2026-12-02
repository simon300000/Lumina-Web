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
import { describe, it } from "vitest";

describe("analytic vector GLB preview", () => {
  it.todo("matches the reference of every case");
});
