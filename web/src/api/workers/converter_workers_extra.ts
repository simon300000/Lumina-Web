// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/workers/converter_workers.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// The puzzle path of converter_workers.py: `_submit_puzzle_worker` (a compute task) and
// `_batch_extract_slots_from_3mf` (called by the puzzle route in the engine, as in Python).
// `_normalize_puzzle_piece_target_width` and `worker_generate_model` are in converter_workers.ts
// (normalizePuzzlePieceTargetWidth, workerGenerateModel), which this task calls.
// Difference: api.worker_diagnostics.report_worker_stage publishes the stage of a worker process for crash
// reports. The Web has no such channel; the stage is logged at debug level instead.
import type { TaskContext } from "../../engine/tasks";
import { readFile } from "../../engine/storage";
import { FileNotFoundError } from "../../engine/errors";
import { pyBool } from "../../lib/py_builtins";
import { openZipFile } from "../../lib/zip_file";
import { type JsonObject, type MetadataTarget, type SourceMaterialTarget, readSourceMetadata } from "../../utils/fatcat_metadata";
import { initGeos } from "../../wasm/geos";
import { initImageCodec } from "../../lib/pillow_open";
import { loadFatcat } from "../../wasm/fatcat";
import { getLogger } from "../structured_logging";
import { type ModelWorkerResult, workerGenerateModel } from "./converter_workers";

const log = getLogger("api.workers.converter_workers");

/** `Path(path).stem` for a storage path or a file name. */
function pathStem(path: string): string {
  const name = path.split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/** Run a piece export (`_submit_puzzle_worker`): the puzzle route's task for one piece. */
export async function submitPuzzleWorker(
  payload: { image_path: string; lut_path: string; params: Record<string, unknown> },
  context?: TaskContext,
): Promise<ModelWorkerResult> {
  // The piece boundary needs GEOS and the piece image the codec of this Worker.
  await Promise.all([initImageCodec(), initGeos()]);
  const outputPath = payload.params.export_only_3mf_path;
  if (pyBool(outputPath) && typeof outputPath === "string") {
    const stem = pathStem(outputPath);
    const label = stem.startsWith("piece-") ? stem.slice("piece-".length) : stem;
    log.debug("Puzzle worker stage", { event: "worker_stage", worker_phase: "piece_input", worker_piece_label: label });
  }
  return workerGenerateModel(payload, context);
}

/** Read canonical source slots through Fat Cat (`_batch_extract_slots_from_3mf`). */
export async function batchExtractSlotsFrom3mf(
  threemfPath: string,
  target: MetadataTarget | SourceMaterialTarget | null = null,
): Promise<JsonObject[]> {
  await loadFatcat();
  const file = await readFile(threemfPath);
  if (file === null) throw new FileNotFoundError(2, "No such file or directory", threemfPath);
  return (await readSourceMetadata(await openZipFile(file), { target })).slots as JsonObject[];
}
