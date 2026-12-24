// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/single_stage/measurement.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only the backings that a saved calibration refers to, and the check for local paths. The measurements of
// Workshop instruments (`Measurement`, `measurement_store.py`) are not ported. `checkImportedBackings` is the part
// of `measurement_store.import_backings` before the store: a package with invalid backings is rejected, but the
// backings are not saved separately, so there is no conflict with other saved versions. They stay in `material.json`.
// Errors have the types of pydantic (`ValueError`), but shorter messages.
import { ValueError } from "../../engine/errors";
import { type PyFloat, isPyNumber, pyFloat, toNumber } from "../../lib/python_json";
import { type Dict, get, hasKey, isDict } from "./python_support";

/** Characters of `\s` in Python. */
const SPACE = "\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const HTTP_URL = new RegExp(`https?://[^${SPACE}'"()\\[\\]]+`, "giu");
const LOCAL_PATH = new RegExp(
  `(?:^|[${SPACE}'"(\\[=:])(?:/[^${SPACE}'")\\]]|~/|file:|[A-Za-z]:[\\\\/]|\\\\\\\\[^${SPACE}'"()\\[\\]\\\\]+\\\\|\\.\\./|\\.\\.\\\\)`,
  "u",
);

export function containsLocalPath(text: string): boolean {
  const scrubbed = text.replace(HTTP_URL, " ");
  return ["/", "~/", "file:", "../", "..\\"].some((prefix) => scrubbed.startsWith(prefix)) ||
    // `PureWindowsPath(scrubbed).drive`
    /^(?:[\\/]{2}|.:)/su.test(scrubbed) ||
    LOCAL_PATH.test(scrubbed);
}

export const BACKING_SIDES = ["white", "black"] as const;
type Side = (typeof BACKING_SIDES)[number];

export interface BackingVersion {
  id: string;
  revision: string;
}
export type BackingRef = Record<Side, BackingVersion>;

function fields(value: unknown, label: string): Dict {
  if (!isDict(value)) throw new ValueError(`${label} must be an object`);
  return value;
}

/** `Text`: a string with a visible character. */
function text(value: Dict, key: string, label: string): string {
  const item: unknown = get(value, key);
  if (typeof item !== "string" || !/\P{White_Space}/u.test(item)) {
    throw new ValueError(`${label}.${key} must be a non-empty string`);
  }
  return item;
}

/** `Ratio`: a finite number that is not negative, as a float. */
function ratio(value: unknown, label: string): number | PyFloat {
  if (!isPyNumber(value) || !Number.isFinite(toNumber(value)) || toNumber(value) < 0) {
    throw new ValueError(`${label} must be a finite, non-negative number`);
  }
  return pyFloat(toNumber(value));
}

function readings(value: unknown, label: string): (number | PyFloat)[] {
  if (!Array.isArray(value) || value.length === 0) throw new ValueError(`${label} must be a non-empty list`);
  return value.map((item: unknown) => ratio(item, label));
}

/** `BackingRef.model_validate(value).model_dump()`. Unknown fields are removed. */
export function parseBackingRef(value: unknown): BackingRef {
  const ref = fields(value, "backing_ref");
  const version = (side: Side): BackingVersion => {
    const label = `backing_ref.${side}`;
    const item = fields(get(ref, side), label);
    return { id: text(item, "id", label), revision: text(item, "revision", label) };
  };
  return { white: version("white"), black: version("black") };
}

/** `BackingSnapshot.model_validate(value).public_fields()` */
export interface PublicBacking {
  id: string;
  revision: string;
  side: Side;
  thickness_mm: number | PyFloat;
  reflectance_ratio: (number | PyFloat)[];
  optics: Dict;
}

/** Check a measured backing, and return only its public fields: no device extensions and no local path. */
export function publicBackingFields(value: unknown): PublicBacking {
  const label = "backing_snapshot";
  const snapshot = fields(value, label);
  const side: unknown = get(snapshot, "side");
  if (side !== "white" && side !== "black") throw new ValueError(`${label}.side must be 'white' or 'black'`);
  const rawOptics = fields(get(snapshot, "optics"), `${label}.optics`);
  if (get(rawOptics, "unit") !== "reflectance_ratio") {
    throw new ValueError(`${label}.optics.unit must be 'reflectance_ratio'`);
  }
  const optics: Dict = {
    unit: "reflectance_ratio",
    channel_kind: text(rawOptics, "channel_kind", `${label}.optics`),
    geometry: text(rawOptics, "geometry", `${label}.optics`),
  };
  const centres: unknown = get(rawOptics, "centres_nm");
  if (centres !== null) optics.centres_nm = readings(centres, `${label}.optics.centres_nm`);
  for (const key of ["illuminant", "observer", "response_curve_ref"]) {
    if (get(rawOptics, key) !== null) optics[key] = text(rawOptics, key, `${label}.optics`);
  }
  const result: PublicBacking = {
    id: text(snapshot, "id", label),
    revision: text(snapshot, "revision", label),
    side,
    thickness_mm: ratio(get(snapshot, "thickness_mm"), `${label}.thickness_mm`),
    reflectance_ratio: readings(get(snapshot, "reflectance_ratio"), `${label}.reflectance_ratio`),
    optics,
  };
  const channels = (optics.centres_nm as unknown[] | undefined)?.length ?? result.reflectance_ratio.length;
  if (toNumber(result.thickness_mm) !== 3 || channels !== result.reflectance_ratio.length) {
    throw new ValueError("Expected a bare 3 mm backing with matching optical channels");
  }
  if (typeof optics.response_curve_ref === "string" && containsLocalPath(optics.response_curve_ref)) {
    delete optics.response_curve_ref;
  }
  return result;
}

const sameVersion = (a: BackingVersion, b: BackingVersion) => a.id === b.id && a.revision === b.revision;

/** Reject a material whose backings are invalid or do not belong together. */
export function checkImportedBackings(archive: Dict): void {
  if (!hasKey(archive, "backing_snapshot")) {
    if (get(archive, "backing_ref") !== null) parseBackingRef(archive.backing_ref);
    return;
  }
  const snapshots: unknown = archive.backing_snapshot;
  const ref = hasKey(archive, "backing_ref") ? parseBackingRef(archive.backing_ref) : null;
  const [white, black] = BACKING_SIDES.map((side) => {
    const backing = publicBackingFields(isDict(snapshots) ? get(snapshots, side) : null);
    if (backing.side !== side || (ref !== null && !sameVersion(ref[side], backing))) {
      throw new ValueError(`Invalid ${side} backing identity`);
    }
    return backing;
  });
  const centres = ({ optics }: PublicBacking) =>
    JSON.stringify((optics.centres_nm as unknown[] | undefined)?.map(toNumber) ?? null);
  if (
    white.reflectance_ratio.length !== black.reflectance_ratio.length ||
    white.optics.channel_kind !== black.optics.channel_kind ||
    white.optics.geometry !== black.optics.geometry ||
    centres(white) !== centres(black)
  ) {
    throw new ValueError("White and black backing optical channels and geometry must match");
  }
  if (sameVersion(white, black)) throw new ValueError("The white and black backing versions must be distinct");
}
