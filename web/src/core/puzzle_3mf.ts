// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/puzzle_3mf.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Combine per-piece 3MF files into one 3MF. Each puzzle piece stays a separate object at its
 * own position. Callers provide the exported pieces, their offsets, their slots (read with
 * `readSourceMetadata`) and the overview image.
 */
import { ValueError } from "../engine/errors.ts";
import type { MetadataTarget } from "../utils/fatcat_metadata.ts";
import { type MaterialSlot, MergedSlicer3MFWriter } from "../utils/slicer_3mf_writer.ts";
import { type PreviewColors, type RGB, resolvePreviewColorForSlot } from "./export_materials.ts";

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
  storagePath?: string;
  /** `uuid.uuid4`, replaceable for reproducible tests. */
  uuid4?: () => string;
}

/** Write the puzzle and return its storage path. */
export async function assemblePuzzle3mf(options: AssemblePuzzle3mfOptions): Promise<string> {
  const { pieceSources, pieceSlots, slotIndexByName, materialTypes, nativeFilamentProfiles } = options;
  let { slotNames, previewColors } = options;
  if (pieceSources.length === 0) throw new ValueError("Puzzle 3MF assembly received no piece sources.");
  if (pieceSources.length !== pieceSlots.length) {
    throw new ValueError("Puzzle piece sources and material slots must have equal length.");
  }

  const coating = pieceSlots.flat().find((slot) => slot.slotName === "Coating");
  if (slotNames && slotNames.length > 0 && coating !== undefined) {
    slotNames = [...new Set([...slotNames, coating.slotName])];
    previewColors = new Map([
      ...(previewColors ?? []),
      [coating.slotName, resolvePreviewRgbForMaterialName(
        coating.slotName, coating.slotId, null, coating.previewColor,
      )],
    ]);
  }
  const selectedPieceSlots = selectPuzzlePaletteSlots({ pieceSlots, slotNames, previewColors, slotIndexByName });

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
    overviewPngBytes: options.overviewPngBytes,
    metadataTarget: options.metadataTarget,
    printerId: options.printerId,
    nozzleSize: options.nozzleSize,
    deviceProfileId: options.deviceProfileId,
    buildPlateId: options.buildPlateId,
    enableWipeTowerAutoPlacement: options.enableWipeTowerAutoPlacement ?? true,
    externalSpoolMaterial: options.externalSpoolMaterial ?? null,
    sourceMaterials: (slotNames ?? []).map((name, index) => ({
      name,
      colour: rgbToHex(resolvePreviewRgbForMaterialName(name, index, previewColors, "#C8C8C8")),
      material_type: materialTypes?.get(name) ?? null,
      ...(nativeFilamentProfiles?.has(name)
        ? { native_filament_profile_name: nativeFilamentProfiles.get(name) } : {}),
    })),
    storagePath: options.storagePath,
    uuid4: options.uuid4,
  });
}

/** Select each source's slots in the order of the final global puzzle palette. */
export function selectPuzzlePaletteSlots(options: {
  pieceSlots: readonly (readonly MaterialSlot[])[];
  slotNames: readonly string[] | null;
  previewColors: PreviewColors | null;
  slotIndexByName: ReadonlyMap<string, number> | null;
}): MaterialSlot[][] {
  const { pieceSlots, previewColors, slotIndexByName } = options;
  const palette = (options.slotNames ?? []).filter((name) => name !== "");
  if (palette.length === 0) {
    return pieceSlots.map((slots) => slots.map((slot) =>
      (slot.sourceSlotIndex != null ? slot : { ...slot, sourceSlotIndex: slot.slotId })));
  }

  const sourceIndexes = slotIndexByName && slotIndexByName.size > 0
    ? slotIndexByName : new Map(palette.map((name, index) => [name, index]));
  const opticalPaletteSize = palette.length - (palette.includes("Coating") ? 1 : 0);
  return pieceSlots.map((sourceSlots) => {
    const slotsByIndex = new Map(sourceSlots.map((slot) => [slot.slotId, slot]));
    const namedIndexes = new Set(
      sourceSlots.filter((slot) => palette.includes(slot.slotName)).map((slot) => slot.slotId),
    );
    const usedIndexes = new Set<number>();
    const selected: MaterialSlot[] = [];
    palette.forEach((name, outputIndex) => {
      const sourceIndex = sourceIndexes.get(name) ?? outputIndex;
      let sourceSlot = sourceSlots.find((slot) => slot.slotName === name);
      if (sourceSlot === undefined && name !== "Coating" && sourceSlots.length >= opticalPaletteSize) {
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
