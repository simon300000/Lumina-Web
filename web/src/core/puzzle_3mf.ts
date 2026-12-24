// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/puzzle_3mf.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Combine per-piece 3MF files into one 3MF. Each puzzle piece stays a separate object at its
 * own position. Callers provide the exported pieces, their offsets, their slots (read with
 * `readSourceMetadata`) and the overview image.
 */
import { BadZipFile, JSONDecodeError, OSError, ParseError, UnicodeDecodeError, ValueError } from "../engine/errors.ts";
import { readFile } from "../engine/storage";
import { pyBool, pyCasefold, pyGet, pyStr, pyStrip } from "../lib/py_builtins.ts";
import { compareCodePoints, pyJsonLoads } from "../lib/python_json.ts";
import { type XmlAttributes, type XmlHandler, XmlStreamParser } from "../lib/xml_stream.ts";
import { type ZipFile, openZipFile } from "../lib/zip_file.ts";
import type { MetadataTarget } from "../utils/fatcat_metadata.ts";
import { type MaterialSlot, MergedSlicer3MFWriter } from "../utils/slicer_3mf_writer.ts";
import { decodeUtf8 } from "../wasm/call.ts";
import {
  type PreviewColors, type RGB, cloisonneWireMaterialName, resolvePreviewColorForSlot,
} from "./export_materials.ts";

/** One exported piece. */
export interface PuzzlePiece3MFSource {
  /** Stable label such as `A1`. */
  label: string;
  /** Storage path or contents of the exported 3MF. */
  threemfPath: string | Blob;
  /** Offset of the piece in the whole puzzle, in mm. */
  offsetXMm: number;
  offsetYMm: number;
}

export interface AssemblePuzzle3mfOptions {
  pieceSources: readonly PuzzlePiece3MFSource[];
  /** Source material identities of each piece. */
  pieceSlots: readonly (readonly MaterialSlot[])[];
  /** Output name; the result is written to a new storage file. */
  outputPath: string;
  /** Ordered global puzzle palette. */
  slotNames: readonly string[] | null;
  previewColors: PreviewColors | null;
  /** Source array index of each palette name. */
  slotIndexByName: ReadonlyMap<string, number> | null;
  printerId: string;
  nozzleSize: string;
  deviceProfileId: string | null;
  buildPlateId: string | null;
  overviewPngBytes: Uint8Array | null;
  metadataTarget: MetadataTarget;
  /** Default: true. */
  enableWipeTowerAutoPlacement?: boolean;
  /** Known types for the full palette. */
  materialTypes?: ReadonlyMap<string, string | null> | null;
  /** Native presets that were already selected, for slots that sparse pieces do not have. */
  nativeFilamentProfiles?: ReadonlyMap<string, string> | null;
  externalSpoolMaterial?: string | null;
  /** Lay the pieces out with print clearance, see `PuzzleWriteOptions`. Default: false. */
  separatePrintPositions?: boolean;
  storagePath?: string;
  /** `uuid.uuid4`, replaceable for reproducible tests. */
  uuid4?: () => string;
  /** The day in the package metadata; the default is today. */
  metadataDate?: string | null;
}

const CORE = "{http://schemas.microsoft.com/3dmanufacturing/core/2015/02}";

/** Whether a slot name is empty, a placeholder `Slot N`, or Air. */
function isPlaceholderOrIgnoredSlotName(name: string): boolean {
  const cleaned = pyStrip(name);
  return cleaned === "" || /^Slot\s+\p{Nd}+$/u.test(cleaned) || ["air", "空气"].includes(pyCasefold(cleaned));
}

/** Keeps the names of the first `<basematerials>` that has a `<base>`. */
class BaseMaterialReader implements XmlHandler {
  names: string[] | null = null;
  private depth = 0;
  private readonly groups: { depth: number; names: string[] }[] = [];

  start(tag: string, attributes: XmlAttributes): void {
    const group = this.groups.at(-1);
    if (tag === `${CORE}base` && group !== undefined && group.depth === this.depth) {
      group.names.push(pyStrip(attributes.get("name") ?? ""));
    }
    this.depth += 1;
    if (tag === `${CORE}basematerials` && this.depth > 1) this.groups.push({ depth: this.depth, names: [] });
  }

  end(): void {
    if (this.groups.at(-1)?.depth === this.depth) {
      const { names } = this.groups.pop()!;
      if (names.length > 0) this.names ??= names;
    }
    this.depth -= 1;
  }
}

/** The base material names of the first model that has any. Reading stops there. */
async function readBaseMaterialNames(archive: ZipFile): Promise<string[]> {
  const members = archive.names.filter((name) => name.startsWith("3D/") && name.endsWith(".model"));
  for (const member of members.sort(compareCodePoints)) {
    const reader = new BaseMaterialReader();
    const parser = new XmlStreamParser(reader);
    try {
      for await (const chunk of archive.stream(member)) {
        parser.feed(chunk);
        if (reader.names !== null) return reader.names;
      }
      parser.close();
    } catch (error) {
      if (!(error instanceof ParseError || error instanceof OSError)) throw error;
    }
  }
  return [];
}

/** Read the authoritative base-material names and filament types of a piece. */
async function readPieceBaseMaterialsAndTypes(
  source: string | Blob,
): Promise<[names: readonly string[], types: ReadonlyMap<number, string>]> {
  const types = new Map<number, string>();
  try {
    const blob = typeof source === "string" ? await readFile(source) : source;
    if (blob === null) return [[], types];
    const archive = await openZipFile(blob);
    const names = await readBaseMaterialNames(archive);
    const settingsPath = "Metadata/project_settings.config";
    if (archive.has(settingsPath)) {
      try {
        const filamentTypes: unknown = pyGet(pyJsonLoads(decodeUtf8(await archive.read(settingsPath))), "filament_type");
        if (Array.isArray(filamentTypes)) {
          filamentTypes.forEach((value, index) => {
            const type = pyBool(value) ? pyStrip(pyStr(value)) : "";
            if (type) types.set(index, type);
          });
        }
      } catch (error) {
        if (!(error instanceof UnicodeDecodeError || error instanceof JSONDecodeError || error instanceof OSError)) {
          throw error;
        }
      }
    }
    return [names, types];
  } catch (error) {
    if (error instanceof BadZipFile || error instanceof OSError) return [[], new Map()];
    throw error;
  }
}

/**
 * Identify genuinely separate auxiliary slots using the source `<basematerials>`. A part name of an optical
 * slot is only an alias. Returns the auxiliary names, the pieces' slots with their authoritative names, and
 * the source material type of each auxiliary name.
 */
async function resolvePuzzleAuxiliarySlots(
  pieceSources: readonly PuzzlePiece3MFSource[], pieceSlots: readonly (readonly MaterialSlot[])[],
  opticalNames: readonly string[],
): Promise<[names: string[], pieceSlots: MaterialSlot[][], materialTypes: Map<string, string>]> {
  const auxiliary = new Set(["Coating", cloisonneWireMaterialName(opticalNames)]);
  const materialTypes = new Map<string, string>();
  const normalized: MaterialSlot[][] = [];
  for (const [index, slots] of pieceSlots.entries()) {
    const [baseNames, baseTypes] = await readPieceBaseMaterialsAndTypes(pieceSources[index]!.threemfPath);
    normalized.push(slots.map((slot) => {
      const ownName = pyStrip(slot.slotName);
      const sourceName = baseNames.length > 0 ? baseNames[slot.slotId] ?? "" : ownName;
      if (isPlaceholderOrIgnoredSlotName(sourceName)) return { ...slot, slotName: ownName };
      if (!opticalNames.includes(sourceName)) {
        auxiliary.add(sourceName);
        const type = baseTypes.get(slot.slotId);
        if (type !== undefined && !materialTypes.has(sourceName)) materialTypes.set(sourceName, type);
      }
      return { ...slot, slotName: sourceName };
    }));
  }
  return [[...auxiliary], normalized, materialTypes];
}

/** `{key.strip(): value}`. */
function stripKeys<T>(values: ReadonlyMap<string, T> | null | undefined): Map<string, T> {
  return new Map(Array.from(values ?? [], ([key, value]) => [pyStrip(key), value]));
}

const stripNames = (names: readonly string[] | null): string[] =>
  (names ?? []).map((name) => pyStrip(name)).filter((name) => name !== "");

/** Write the puzzle and return its storage path. */
export async function assemblePuzzle3mf(options: AssemblePuzzle3mfOptions): Promise<string> {
  const { pieceSources, pieceSlots } = options;
  if (pieceSources.length === 0) throw new ValueError("Puzzle 3MF assembly received no piece sources.");
  if (pieceSources.length !== pieceSlots.length) {
    throw new ValueError("Puzzle piece sources and material slots must have equal length.");
  }

  const slotNames = stripNames(options.slotNames);
  const previewColors = new Map(options.previewColors ?? []);
  const materialTypes = stripKeys(options.materialTypes);
  const nativeFilamentProfiles = stripKeys(options.nativeFilamentProfiles);
  const [auxiliaryNames, normalizedPieceSlots, auxiliaryTypes] =
    await resolvePuzzleAuxiliarySlots(pieceSources, pieceSlots, slotNames);
  if (slotNames.length > 0) {
    for (const name of auxiliaryNames) {
      const slot = normalizedPieceSlots.flat().find((candidate) => candidate.slotName === name);
      if (slot === undefined) continue;
      if (!slotNames.includes(name)) slotNames.push(name);
      previewColors.set(name, resolvePreviewRgbForMaterialName(name, slot.slotId, null, slot.previewColor));
      if (!materialTypes.get(name) && auxiliaryTypes.has(name)) materialTypes.set(name, auxiliaryTypes.get(name)!);
    }
  }
  const selectedPieceSlots = selectPuzzlePaletteSlots({
    pieceSlots: normalizedPieceSlots, slotNames, previewColors, slotIndexByName: options.slotIndexByName, auxiliaryNames,
  });

  // Item translations are the minimum corners of the bounds; puzzle offsets use build transforms.
  const items = pieceSources.map((piece, index) => ({
    sourceFilename: piece.label,
    source3mfPath: piece.threemfPath,
    slots: selectedPieceSlots[index]!,
    txMm: 0,
    tyMm: 0,
  }));
  return new MergedSlicer3MFWriter().writePuzzle(items, options.outputPath, {
    buildTransforms: pieceSources.map((piece) => [
      1, 0, 0, 0, 1, 0, 0, 0, 1, piece.offsetXMm, piece.offsetYMm, 0,
    ]),
    separatePrintPositions: options.separatePrintPositions,
    overviewPngBytes: options.overviewPngBytes,
    metadataTarget: options.metadataTarget,
    printerId: options.printerId,
    nozzleSize: options.nozzleSize,
    deviceProfileId: options.deviceProfileId,
    buildPlateId: options.buildPlateId,
    enableWipeTowerAutoPlacement: options.enableWipeTowerAutoPlacement ?? true,
    externalSpoolMaterial: options.externalSpoolMaterial ?? null,
    sourceMaterials: slotNames.map((name, index) => ({
      name,
      colour: rgbToHex(resolvePreviewRgbForMaterialName(name, index, previewColors, "#C8C8C8")),
      material_type: materialTypes.get(name) ?? null,
      ...(nativeFilamentProfiles.has(name)
        ? { native_filament_profile_name: nativeFilamentProfiles.get(name) } : {}),
    })),
    storagePath: options.storagePath,
    uuid4: options.uuid4,
    metadataDate: options.metadataDate,
  });
}

/** Select each source's slots in the order of the final global puzzle palette. */
export function selectPuzzlePaletteSlots(options: {
  pieceSlots: readonly (readonly MaterialSlot[])[];
  slotNames: readonly string[] | null;
  previewColors: PreviewColors | null;
  slotIndexByName: ReadonlyMap<string, number> | null;
  /** Names that are not part of the optical palette. Default: `Coating`. */
  auxiliaryNames?: readonly string[];
}): MaterialSlot[][] {
  const { pieceSlots, previewColors } = options;
  const palette = stripNames(options.slotNames);
  if (palette.length === 0) {
    return pieceSlots.map((slots) => slots.map((slot) =>
      (slot.sourceSlotIndex != null ? slot : { ...slot, sourceSlotIndex: slot.slotId })));
  }

  const sourceIndexes = options.slotIndexByName !== null
    ? stripKeys(options.slotIndexByName) : new Map(palette.map((name, index) => [name, index]));
  const auxiliary = new Set(stripNames(options.auxiliaryNames ?? ["Coating"]));
  const opticalPaletteSize = palette.filter((name) => !auxiliary.has(name)).length;
  return pieceSlots.map((sourceSlots) => {
    const slotsByIndex = new Map(sourceSlots.map((slot) => [slot.slotId, slot]));
    const namedIndexes = new Set(
      sourceSlots.filter((slot) => palette.includes(pyStrip(slot.slotName))).map((slot) => slot.slotId),
    );
    const usedIndexes = new Set<number>();
    const selected: MaterialSlot[] = [];
    palette.forEach((name, outputIndex) => {
      const sourceIndex = sourceIndexes.get(name) ?? outputIndex;
      let sourceSlot = sourceSlots.find((slot) => pyStrip(slot.slotName) === name);
      if (sourceSlot === undefined && !auxiliary.has(name) && sourceSlots.length >= opticalPaletteSize) {
        // Full piece palettes keep unused slots as "Slot N". ColorSystem.map indexes layer
        // codes, which can differ from the exported palette order. Never use a slot that
        // belongs to another name.
        for (const candidate of [outputIndex, sourceIndex]) {
          if (namedIndexes.has(candidate) || usedIndexes.has(candidate)) continue;
          sourceSlot = slotsByIndex.get(candidate);
          if (sourceSlot !== undefined) break;
        }
      }
      // A sparse piece contributes only its real source slots. The library adds missing ones.
      if (sourceSlot === undefined || usedIndexes.has(sourceSlot.slotId)) return;
      usedIndexes.add(sourceSlot.slotId);
      selected.push({
        ...sourceSlot,
        slotId: outputIndex,
        slotName: name,
        previewColor: rgbToHex(
          resolvePreviewRgbForMaterialName(name, outputIndex, previewColors, sourceSlot.previewColor),
        ),
        sourceSlotIndex: sourceSlot.slotId,
      });
    });
    return selected;
  });
}

/** The color of one global material name. */
function resolvePreviewRgbForMaterialName(
  materialName: string, materialIndex: number, previewColors: PreviewColors | null, fallbackHex: string,
): RGB {
  const [color, source] = resolvePreviewColorForSlot(materialName, materialIndex, previewColors ?? new Map(), {
    paletteIndexIsAuthoritative: true,
  });
  if (source !== "fallback" || !/^#[0-9A-Fa-f]{6}$/.test(fallbackHex)) return color;
  return [1, 3, 5].map((start) => parseInt(fallbackHex.slice(start, start + 2), 16)) as RGB;
}

const rgbToHex = (rgb: RGB): string =>
  `#${rgb.map((channel) => channel.toString(16).toUpperCase().padStart(2, "0")).join("")}`;
