// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/single_stage/kit.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Only SingleStageSpec and SINGLE_STAGE_SPEC, which the gradient card extraction reads. The kit generator
// is not ported here.
import { PyFloat } from "../../lib/python_json";
import { pyNumber, pyAdd, pyMul } from "./py_numbers";

/**
 * `SingleStageSpec`. The dataclass does not check types, and a kit manifest can set any JSON value, so the
 * fields keep the values they were given (ints as number or bigint, floats as number or PyFloat). Code that
 * calculates with them uses Python's rules (`py_numbers.ts`).
 */
export interface SingleStageSpec {
  grid_cols: unknown;
  grid_rows: unknown;
  block_mm: unknown;
  gap_mm: unknown;
  margin_mm: unknown;
  pixel_mm: unknown;
  layer_height_mm: unknown;
  base_mm: unknown;
  max_step_layers: unknown;
  step_layers: unknown;
  shrink_xy_mm: unknown;
}

/** The field names in dataclass order (`dataclasses.fields`). */
export const SINGLE_STAGE_SPEC_FIELDS = [
  "grid_cols", "grid_rows", "block_mm", "gap_mm", "margin_mm", "pixel_mm", "layer_height_mm", "base_mm",
  "max_step_layers", "step_layers", "shrink_xy_mm",
] as const;

const float = (value: number) => new PyFloat(value);

/** A new spec with the defaults of the dataclass. `step_layers` is a tuple, written as an array. */
export function singleStageSpec(values: Partial<SingleStageSpec> = {}): SingleStageSpec {
  return {
    grid_cols: 6,
    grid_rows: 3,
    block_mm: float(10),
    gap_mm: float(1),
    margin_mm: float(1),
    pixel_mm: float(1),
    layer_height_mm: 0.04,
    base_mm: float(1),
    max_step_layers: 25,
    step_layers: Object.freeze([...Array.from({ length: 17 }, (_, i) => i), 25]),
    shrink_xy_mm: 0.02,
    ...values,
  };
}

export const SINGLE_STAGE_SPEC: Readonly<SingleStageSpec> = Object.freeze(singleStageSpec());

/** `spec.board_width_mm`: a Python number (see py_numbers.ts). */
export function boardWidthMm(spec: SingleStageSpec) {
  return boardSize(spec.grid_cols, spec);
}

/** `spec.board_height_mm` */
export function boardHeightMm(spec: SingleStageSpec) {
  return boardSize(spec.grid_rows, spec);
}

function boardSize(count: unknown, spec: SingleStageSpec) {
  // count * block_mm + (count - 1) * gap_mm + 2 * margin_mm
  const n = pyNumber(count);
  return pyAdd(pyAdd(pyMul(n, pyNumber(spec.block_mm)), pyMul(pyAdd(n, pyNumber(-1)), pyNumber(spec.gap_mm))),
    pyMul(pyNumber(2), pyNumber(spec.margin_mm)));
}

/** `dataclasses.asdict(spec)`: the values as they are; the tuple becomes a list in JSON. */
export function specAsDict(spec: SingleStageSpec): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of SINGLE_STAGE_SPEC_FIELDS) {
    const value = spec[name];
    out[name] = Array.isArray(value) ? [...value] : value;
  }
  return out;
}
