// SPDX-License-Identifier: AGPL-3.0-only
// The save flow with the site's own wiring (api/ports_wiring.ts through the app), without setFitComponent: saving a
// second verification run with fit samples into the same material refits the combined samples
// (_refit_combined_samples), which needs fitComponent and OpenCV's Lab conversion. Nothing in this file connects
// them; the refit must still run.
//
// This is a wiring check, not a comparison with upstream (material_runs.test.ts and material_runs_fit.test.ts
// compare the values): both saves must succeed, the second must aggregate 2 runs by "refit_combined_samples", and the
// saved parameters must be finite numbers.
import { beforeAll, expect, it, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { sessionStore } from "../src/api/dependencies";
import type { EngineRequest } from "../src/engine/http";
import { readUserFileBytes } from "../src/engine/user_files";

const THICKNESS = [...Array.from({ length: 17 }, (_, i) => i * 0.04), 25 * 0.04];

/** Fit samples of the Beer-Lambert model with a small, fixed deviation. */
function samples(E: number[], k: number[], white: number[], black: number[], offset: number) {
  const row = (c0: number[], t: number, i: number) =>
    [0, 1, 2].map((c) => E[c]! + (c0[c]! - E[c]!) * Math.exp(-k[c]! * t) + offset * ((i % 3) - 1));
  return {
    schema_version: "1.0",
    thickness_mm: THICKNESS,
    white_linear: THICKNESS.map((t, i) => row(white, t, i)),
    black_linear: THICKNESS.map((t, i) => row(black, t, i)),
  };
}

function result(offset: number) {
  const E = [0.6, 0.1, 0.12];
  const k = [3.0, 5.0, 4.0];
  const white = [0.86, 0.88, 0.9];
  const black = [0.02, 0.025, 0.03];
  return {
    gradient_card_stage_a_params: {
      meta: { material_name: "Wired", schema_version: "1.0" },
      parameters: {
        channels: [{ color_name: "Wired", E, k }],
        substrates: [{ substrate_id: "white", C0: white }, { substrate_id: "black", C0: black }],
      },
      validation: { overall: { mean_delta_e: 1.0 } },
    },
    gradient_card_fit_summary: {
      colors: ["Wired"], warnings: [],
      overall_validation: { mean_delta_e: 1.2, max_delta_e: 2.4, rmse_linear: 0.01, channel_rmse: [0.01, 0.02, 0.03] },
    },
    gradient_card_material_summary: {
      estimated_rgb: [200, 30, 40], layer_height_mm: 0.04, fit_samples: samples(E, k, white, black, offset),
    },
    gradient_card_source_summary: {
      image_source: "raw", white_detected_orientation: "up", black_detected_orientation: "down",
    },
  };
}

beforeAll(() => {
  // The public material catalog cannot be fetched in tests.
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
  for (const [id, offset] of [["wired-1", 0.002], ["wired-2", 0.003]] as const) {
    sessionStore.create(id);
    for (const [key, value] of Object.entries(result(offset))) sessionStore.put(id, key, value);
  }
});

function save(form: Record<string, string>): EngineRequest {
  return {
    method: "POST", path: "/api/extractor/save-gradient-card-material", query: new URLSearchParams(),
    headers: new Headers(), body: { kind: "form", entries: Object.entries(form) }, signal: new AbortController().signal,
  };
}

it("refits combined samples with the site's wiring", async () => {
  const first = await handleRequest(save({ session_id: "wired-1", material_name: "Wired" }));
  expect(first.status, String(first.body)).toBe(200);
  const directory = JSON.parse(String(first.body)).material_summary.directory_name as string;

  const second = await handleRequest(save({ session_id: "wired-2", material_name: "Wired", target_directory_name: directory }));
  expect(second.status, String(second.body)).toBe(200);
  const body = JSON.parse(String(second.body));
  expect(body.material_summary.verification_count).toBe(2);
  expect(body.material_summary.aggregation_method).toBe("refit_combined_samples");

  const params = JSON.parse(new TextDecoder().decode(
    await readUserFileBytes(`materials/${directory}/stage_A_parameters.json`))) as {
    parameters: { channels: { E: number[]; k: number[] }[] };
  };
  const { E, k } = params.parameters.channels[0]!;
  for (const value of [...E, ...k]) expect(Number.isFinite(value)).toBe(true);
});
