// SPDX-License-Identifier: AGPL-3.0-only
// Compares the export helpers with upstream Python (tools/oracle/gen_mesh_export.py) and ports
// cases from upstream/tests/test_backing_infill_contract_unit.py, test_coating_material_unit.py
// and test_export_plate_projects_unit.py.
//
// Tolerance, fixed before the first comparison: none. All numbers (including float32
// coordinates), strings, orders and error messages must be identical.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { PrinterConfig } from "../src/config/printer_config.ts";
import {
  getViewingSurfaceSolidZRanges,
  normalizeBackingInfillDensityPercent,
  resolveEffectiveBackingInfillDensityPercent,
} from "../src/core/backing_infill.ts";
import {
  type CoatingMaterialContext,
  configureCoatingMaterial,
  resolveCoatingMaterial,
  resolvePreviewColorForSlot,
} from "../src/core/export_materials.ts";
import {
  type OuterZipEntry,
  type PlateExportOptions,
  exportSeparateBackingProjects,
} from "../src/core/export_plates.ts";
import {
  copyMeshExportPartRanges,
  getMeshExportPartRanges,
  meshExportPartsAreConditional,
  setConcatenatedMeshExportPartRanges,
  setMeshExportPartRanges,
} from "../src/core/mesh_export_parts.ts";
import { prepareIndexedShellsForFloat32Export } from "../src/core/mesh_writer_domain.ts";
import { copyMeshArray } from "../src/core/vector_mesh_spill.ts";
import { loadNpz } from "../src/lib/npy.ts";
import { Scene, Trimesh } from "../src/lib/trimesh.ts";

const fixture = (name: string): Uint8Array =>
  readFileSync(new URL(`../../tests/fixtures/mesh_export/${name}`, import.meta.url));
const load = (name: string): any => JSON.parse(new TextDecoder().decode(fixture(name)));

function outcome(run: () => unknown): unknown {
  try {
    return { value: run() };
  } catch (error) {
    expect((error as Error).name).toBe("ValueError");
    return { error: (error as Error).message };
  }
}

describe("backing_infill", () => {
  const data = load("backing_infill.json");

  test("PrinterConfig", () => {
    expect({ ...PrinterConfig }).toEqual({
      LAYER_HEIGHT: 0.08,
      NOZZLE_WIDTH: 0.42,
      COLOR_LAYERS: 5,
      BACKING_MM: 1.2,
      MAX_BACKING_THICKNESS_MM: 10,
      BACKING_INFILL_DENSITY_MIN_PERCENT: 5,
      BACKING_INFILL_DENSITY_DEFAULT_PERCENT: 100,
      BACKING_INFILL_DENSITY_MAX_PERCENT: 100,
      VIEWING_SURFACE_SOLID_DEPTH_MM: 3,
      SHRINK_OFFSET: 0.02,
    });
  });

  test("density normalization", () => {
    for (const { input, expected } of data.normalize) {
      expect(outcome(() => normalizeBackingInfillDensityPercent(input)), JSON.stringify(input))
        .toEqual(expected);
    }
    for (const value of [NaN, Infinity]) {
      expect(() => normalizeBackingInfillDensityPercent(value)).toThrow(
        "Backing infill density must be an integer percentage.",
      );
    }
  });

  test("effective density", () => {
    for (const { density, base, face, depth, expected } of data.resolve) {
      expect(outcome(() => resolveEffectiveBackingInfillDensityPercent(density, {
        baseHeightMm: base, face, solidDepthMm: depth,
      })), `${density} ${base} ${face} ${depth}`).toEqual(expected);
    }
    expect(() => resolveEffectiveBackingInfillDensityPercent(20, { baseHeightMm: NaN, face: "up" }))
      .toThrow("Backing height must be a finite non-negative value.");
  });

  test("solid Z ranges", () => {
    for (const { base, color, face, depth, expected } of data.ranges) {
      expect(outcome(() => getViewingSurfaceSolidZRanges({
        baseHeightMm: base, colorHeightMm: color, face, solidDepthMm: depth,
      })), `${base} ${color} ${face} ${depth}`).toEqual(expected);
    }
    expect(getViewingSurfaceSolidZRanges({ baseHeightMm: NaN, colorHeightMm: 1, face: "?" })).toEqual([]);
  });

  test("the canonical solid depth is configurable", () => {
    const original = PrinterConfig.VIEWING_SURFACE_SOLID_DEPTH_MM;
    try {
      PrinterConfig.VIEWING_SURFACE_SOLID_DEPTH_MM = 4;
      expect(getViewingSurfaceSolidZRanges({ baseHeightMm: 10, colorHeightMm: 0.4, face: "down" }))
        .toEqual([[0, 4.4]]);
    } finally {
      PrinterConfig.VIEWING_SURFACE_SOLID_DEPTH_MM = original;
    }
  });
});

describe("export_materials", () => {
  const data = load("export_materials.json");

  test("coating follows a uniform source material type", () => {
    for (const { names, types, expected } of data.coating) {
      const material = resolveCoatingMaterial(null, {
        slotNames: names,
        previewColors: new Map(),
        materialTypes: new Map<string, string | null>([
          ...names.map((name: string, index: number) => [name, types[index]] as const),
          ["unselected", "TPU"],
        ]),
      });
      expect([material.name, material.materialType, material.rgb], JSON.stringify([names, types]))
        .toEqual(expected);
    }
  });

  test("preview colours", () => {
    for (const { name, index, colors, authoritative, expected } of data.preview) {
      expect(outcome(() => resolvePreviewColorForSlot(name, index, new Map(colors), {
        paletteIndexIsAuthoritative: authoritative,
      })), JSON.stringify([name, index, colors, authoritative])).toEqual(expected);
    }
    expect(resolvePreviewColorForSlot("a", 0, new Map([["a", new Uint8Array([1, 2, 3, 4])]])))
      .toEqual([[1, 2, 3], "by name"]);
  });

  test("configuring the coating keeps source materials and the optical palette", () => {
    const ctx: CoatingMaterialContext = {
      enable_coating: true,
      slot_names: ["七色白", "七色蓝"],
      preview_colors: new Map([[0, [250, 250, 250, 255]], [1, [20, 40, 230, 255]]]),
      material_types: new Map([["七色白", "PETG"], ["七色蓝", "PETG"]]),
    };
    const material = configureCoatingMaterial(ctx);
    expect(ctx.resolved_coating_material).toBe(material);
    expect(ctx.slot_names).toEqual(["七色白", "七色蓝"]);
    expect([...ctx.material_types!]).toEqual([["七色白", "PETG"], ["七色蓝", "PETG"], ["Coating", "PETG"]]);
    expect([...ctx.preview_colors!]).toEqual([
      [0, [250, 250, 250, 255]], [1, [20, 40, 230, 255]], ["Coating", [200, 200, 200, 255]],
    ]);
  });

  test("a disabled coating does not add a material", () => {
    const ctx: CoatingMaterialContext = { enable_coating: false };
    expect(configureCoatingMaterial(ctx)).toBeNull();
    expect(ctx).toEqual({ enable_coating: false });
  });
});

const sizedMesh = ([vertexCount, faceCount]: [number, number]) => ({ vertexCount, faceCount });

function contract(mesh: { vertexCount: number; faceCount: number }) {
  return {
    ranges: getMeshExportPartRanges(mesh).map((part) =>
      [part.vertexStart, part.vertexStop, part.faceStart, part.faceStop]),
    conditional: meshExportPartsAreConditional(mesh),
  };
}

describe("mesh_export_parts", () => {
  const data = load("mesh_export_parts.json");

  test("ranges of one mesh", () => {
    for (const { size, ranges, conditional, expected } of data.single) {
      const mesh = sizedMesh(size);
      expect(outcome(() => {
        setMeshExportPartRanges(mesh, ranges, { onlyWhenCombinedUnsafe: conditional });
        const target = sizedMesh(size);
        copyMeshExportPartRanges(mesh, target);
        expect(contract(target)).toEqual(contract(mesh));
        return contract(mesh);
      }), JSON.stringify([size, ranges])).toEqual(expected);
      if (expected.error) expect(contract(mesh)).toEqual({ ranges: [], conditional: false });
    }
  });

  test("ranges of concatenated meshes", () => {
    for (const { total, sources, expected } of data.combined) {
      expect(outcome(() => {
        const meshes = sources.map((source: any) => {
          const mesh = sizedMesh(source.size);
          if (source.ranges) {
            setMeshExportPartRanges(mesh, source.ranges, { onlyWhenCombinedUnsafe: source.conditional });
          }
          return mesh;
        });
        const target = sizedMesh(total);
        setConcatenatedMeshExportPartRanges(target, meshes);
        return contract(target);
      }), JSON.stringify([total, sources])).toEqual(expected);
    }
  });

  test("a rejected contract removes the previous one, a malformed one does not", () => {
    const mesh = sizedMesh([8, 12]);
    setMeshExportPartRanges(mesh, [[0, 8, 0, 12]]);
    expect(() => setMeshExportPartRanges(mesh, [[0, 8, 0] as any])).toThrow("Invalid 3MF mesh part range");
    expect(contract(mesh).ranges).toEqual([[0, 8, 0, 12]]);
    expect(() => setMeshExportPartRanges(mesh, [[0, 7, 0, 12]])).toThrow("cover the complete mesh");
    expect(contract(mesh).ranges).toEqual([]);
  });
});

describe("export_plates", () => {
  const data = load("export_plates.json");
  /** The box of the generator: 1 mm wide, moved along X and Z by its index in the scene. */
  const boxMesh = (metadata: Record<string, unknown>, part: number): Trimesh => {
    const [dx, dz] = [0.25 * part, 0.7 + 0.3 * part];
    const vertices = Float64Array.from({ length: 24 }, (_, index) => {
      const corner = Math.floor(index / 3);
      return ((corner >> (index % 3)) & 1) - 0.5 + [dx, 0, dz][index % 3]!;
    });
    return new Trimesh(vertices, new Int32Array([0, 1, 2]), metadata);
  };
  const emptyMesh = (metadata: Record<string, unknown>): Trimesh =>
    new Trimesh(new Float64Array(9), new Int32Array([0, 1, 2]), metadata);

  test("splits the scene into two projects", async () => {
    for (const { parts, palette, expected } of data.cases) {
      const scene = new Scene();
      for (const [index, [name, metadata]] of parts.entries()) {
        const mesh = boxMesh(metadata, index);
        setMeshExportPartRanges(mesh, [[0, 8, 0, 1]]);
        scene.addGeometry(mesh, name);
      }
      const before = JSON.stringify([...scene.geometry]);
      const calls: unknown[] = [];
      let written: unknown[] = [];
      let actual: unknown;
      try {
        const target = await exportSeparateBackingProjects(scene, "/out/my.scene.3mf", {
          projectSlotNames: palette,
          baseHeightMm: 1.2,
          colorHeightMm: 0.8,
          exporter: async (options: PlateExportOptions) => {
            const meshes = [...options.scene.geometry.values()];
            calls.push({
              output_name: options.outputPath,
              slot_names: options.slotNames,
              project_slot_names: options.projectSlotNames,
              preserve_template_filament_slots: options.preserveTemplateFilamentSlots,
              base_height_mm: options.baseHeightMm,
              color_height_mm: options.colorHeightMm,
              metadata: meshes.map((mesh) => structuredClone(mesh.metadata)),
              bounds: [...options.scene.bounds!],
              part_ranges: meshes.map((mesh) => getMeshExportPartRanges(mesh).length),
            });
            for (const mesh of meshes) {
              mesh.metadata["changed"] = true;
              if (mesh.metadata["nested"]) (mesh.metadata["nested"] as any).list[1].x = 3;
            }
            return options.outputPath;
          },
          writeOuterZip: async (target, entries, compression) => {
            expect(target).toBe("/out/my.scene.zip");
            written = entries.map((entry) => [entry.name, compression === "deflate", entry.data]);
          },
        });
        actual = { value: { target: target.split("/").pop(), calls, entries: written } };
      } catch (error) {
        actual = { error: (error as Error).message };
      }
      expect(actual).toEqual(expected);
      expect(JSON.stringify([...scene.geometry])).toBe(before);
    }
  });

  const twoPartScene = (): Scene => {
    const scene = new Scene();
    scene.addGeometry(emptyMesh({}), "Color");
    scene.addGeometry(emptyMesh({ lumina_print_role: "backing" }), "Backing");
    return scene;
  };

  test("uses pathlib's suffix rules", async () => {
    for (const [path, expected] of data.suffixes) {
      expect(await exportSeparateBackingProjects(twoPartScene(), path, {
        projectSlotNames: [], baseHeightMm: 1, colorHeightMm: 1,
        exporter: async () => null,
        writeOuterZip: async () => {},
      })).toBe(expected);
    }
  });

  test("a second plate failure writes no download", async () => {
    const written: OuterZipEntry<string>[][] = [];
    await expect(exportSeparateBackingProjects(twoPartScene(), "scene.3mf", {
      projectSlotNames: ["White"], baseHeightMm: 1.2, colorHeightMm: 0.8,
      exporter: async ({ outputPath }) => {
        if (outputPath === "plate_2_backing.3mf") throw new Error("backing writer failed");
        return outputPath;
      },
      writeOuterZip: async (_target, entries) => {
        written.push(entries);
      },
    })).rejects.toThrow("backing writer failed");
    expect(written).toEqual([]);
  });
});

describe("vector_mesh_spill", () => {
  test("copyMeshArray converts like NumPy", () => {
    for (const { dtype, offset, source, expected } of load("copy_mesh_array.json")) {
      const result = dtype === "float32"
        ? copyMeshArray(new Float64Array(source.flat()), Float32Array)
        : copyMeshArray(new Int32Array(source.flat()), Uint32Array, { offset });
      expect([...result]).toEqual(expected.flat());
    }
  });

  test("copyMeshArray returns matching arrays unchanged", () => {
    const vertices = new Float32Array(3);
    const faces = new Uint32Array([5, 6, 7]);
    expect(copyMeshArray(vertices, Float32Array)).toBe(vertices);
    expect(copyMeshArray(faces, Uint32Array)).toBe(faces);
    expect([...copyMeshArray(faces, Uint32Array, { offset: 5 })]).toEqual([0, 1, 2]);
    expect([...faces]).toEqual([5, 6, 7]);
  });
});

describe("mesh_writer_domain", () => {
  const arrays = loadNpz(fixture("writer_domain.npz"));
  const bytes = (array: ArrayBufferView): Uint8Array =>
    new Uint8Array(array.buffer, array.byteOffset, array.byteLength);

  test.each(load("writer_domain.json") as any[])("$name", ({ name, ranges, error, ...expected }) => {
    const vertices = arrays.get(`${name}.vertices`)!.data as Float64Array | Float32Array;
    const sourceFaces = arrays.get(`${name}.faces`)!.data;
    const faces = sourceFaces instanceof Uint32Array ? sourceFaces : Int32Array.from(sourceFaces as any, Number);
    const sourceCopy = vertices.slice();
    const run = () => prepareIndexedShellsForFloat32Export(
      new Trimesh(vertices, faces),
      ranges.map(([vertexStart, vertexStop, faceStart, faceStop]: number[]) =>
        ({ vertexStart, vertexStop, faceStart, faceStop })),
    );
    if (error) {
      expect(outcome(run)).toEqual({ error });
      return;
    }
    const result = run();
    expect(result.vertices).toBeInstanceOf(Float32Array);
    expect(result.faces).toBeInstanceOf(Uint32Array);
    expect(Buffer.compare(
      bytes(result.vertices),
      bytes(arrays.get(`${name}.expected`)!.data as Float32Array),
    )).toBe(0);
    expect(Buffer.compare(bytes(result.faces), bytes(Uint32Array.from(faces)))).toBe(0);
    expect(result.vertices === vertices).toBe(expected.same_vertices);
    expect(Buffer.compare(bytes(vertices), bytes(sourceCopy))).toBe(0);
  });
});
