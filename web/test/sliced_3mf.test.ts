// SPDX-License-Identifier: AGPL-3.0-only
// Checks that the comparison of saved projects finds lost, added and changed content. It uses the
// references of the slicing input and changes one thing at a time.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import {
  GCODE_PATH, MAIN_SETTINGS, type SavedProject, compareInputWithSliced, compareReopened, compareResults,
  compareSlicedProjects,
  normalizeResult, readSavedProject,
} from "./support/sliced_3mf.ts";

// A small committed export with two materials and a layer range.
const SOURCE = new URL("../../tests/fixtures/threemf/templates/BambuStudio.3mf", import.meta.url);
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("saved projects", () => {
  let bytes: Uint8Array<ArrayBuffer>;
  beforeAll(() => {
    bytes = new Uint8Array(readFileSync(SOURCE));
  });
  const open = async (change: (project: SavedProject) => void = () => {}): Promise<SavedProject> => {
    const project = await readSavedProject(new Blob([bytes]));
    project.files.set(GCODE_PATH, encode("G1 X1"));
    project.files.set(`${GCODE_PATH}.md5`, encode(createHash("md5").update("G1 X1").digest("hex").toUpperCase()));
    change(project);
    return project;
  };

  it("reads the model, materials and settings", async () => {
    const project = await open();
    expect(project.parts).toEqual([
      { name: "白色 White", extruder: "1" }, { name: "Cyan & <Blue>", extruder: "2" },
    ]);
    expect(project.meshes.map((mesh) => [mesh.vertices.length, mesh.triangles.length])).toEqual([[24, 36], [24, 36]]);
    expect(project.transforms.length).toBeGreaterThan(0);
    expect(project.ranges).toContain("layer_height");
    expect(project.project.filament_colour).toHaveLength(2);
  });

  it("accepts the same project", async () => {
    const [a, b] = [await open(), await open()];
    expect(compareInputWithSliced(a, b)).toEqual([]);
    expect(compareSlicedProjects(a, b)).toEqual([]);
    expect(compareReopened(a, b)).toEqual([]);
  });

  it("requires every main setting in the input", async () => {
    const project = await open();
    expect(MAIN_SETTINGS.filter((key) => !(key in project.project))).toEqual([]);
    const changed = await open((item) => delete item.project.nozzle_diameter);
    expect(compareInputWithSliced(changed, project)).toContain("the input has no nozzle_diameter");
  });

  const changes: [string, (project: SavedProject) => void][] = [
    ["colour", (p) => { p.project.filament_colour = ["#FFFFFF", "#000000"]; }],
    ["printer", (p) => { p.project.printer_model = "Bambu Lab P1S"; }],
    ["plate", (p) => { p.project.curr_bed_type = "Cool Plate"; }],
    ["material of a part", (p) => { p.parts[1]!.extruder = "1"; }],
    ["lost part", (p) => { p.parts.pop(); }],
    ["lost mesh", (p) => { p.meshes.pop(); }],
    ["lost triangles", (p) => { p.meshes[0]!.triangles.length -= 3; }],
  ];
  it.each(changes)("every comparison finds a different %s", async (_name, change) => {
    const [a, b] = [await open(), await open(change)];
    expect(compareInputWithSliced(a, b)).not.toEqual([]);
    expect(compareSlicedProjects(a, b)).not.toEqual([]);
    expect(compareReopened(a, b)).not.toEqual([]);
  });

  it.each<[string, (project: SavedProject) => void]>([
    ["moved vertex", (p) => { p.meshes[0]!.vertices[0]! += 1e-4; }],
    ["order of triangles", (p) => { p.meshes[0]!.triangles.reverse(); }],
    ["moved item", (p) => { p.transforms[0]![9]! += 1e-3; }],
    ["added setting", (p) => { p.project.user_note = "x"; }],
    ["lost setting", (p) => { delete p.project.travel_speed; }],
    ["1 instead of 1.0", (p) => { p.project.travel_speed = 1; }],
    ["added user preset", (p) => { p.files.set("Metadata/filament_settings_1.config", encode("{}")); }],
    ["lost model settings", (p) => { p.files.delete("Metadata/model_settings.config"); }],
  ])("the stricter comparisons find a %s", async (_name, change) => {
    const [a, b] = [await open(), await open(change)];
    expect(compareSlicedProjects(a, b)).not.toEqual([]);
    expect(compareReopened(a, b)).not.toEqual([]);
  });

  it("compares numbers by value only between the input and what Bambu Studio saved", async () => {
    const input = await open((p) => { p.project.flush_volumes_matrix = ["0", "280.0", "-1.50"]; });
    const same = await open((p) => { p.project.flush_volumes_matrix = ["0", "280", "-1.5"]; });
    expect(compareInputWithSliced(input, same)).toEqual([]);
    expect(compareSlicedProjects(input, same)).not.toEqual([]);
    expect(compareReopened(input, same)).not.toEqual([]);
    for (const value of [["0", "281", "-1.5"], ["0", "280", "-1.5", "0"], ["0", "280 ", "-1.5"], ["0", "0x118", "-1.5"]]) {
      const other = await open((p) => { p.project.flush_volumes_matrix = value; });
      expect(compareInputWithSliced(input, other), String(value)).not.toEqual([]);
    }
    const material = (value: string) => open((p) => { p.project.filament_type = [value, "PLA"]; });
    expect(compareInputWithSliced(await material("PLA"), await material("PLA "))).not.toEqual([]);
  });

  it("finds changed layer ranges", async () => {
    const [a, b] = [await open(), await open((p) => {
      p.ranges = p.ranges!.replace("1.2", "1.3");
      p.files.set("Metadata/layer_config_ranges.xml", encode(p.ranges));
    })];
    expect(compareSlicedProjects(a, b)).toContain("different content: Metadata/layer_config_ranges.xml");
    expect(compareReopened(a, b)).toContain("layer ranges");
    expect(compareInputWithSliced(a, await open((p) => { p.ranges = null; }))).toContain(
      "the layer ranges are missing");
  });

  it("only ignores dates, and checks the MD5 of the G-code", async () => {
    const withDate = (date: string) => open((p) => {
      const model = new TextDecoder().decode(p.files.get("3D/3dmodel.model"));
      p.files.set("3D/3dmodel.model", encode(model.replace(
        "<resources", `<metadata name="CreationDate">${date}</metadata><resources`)));
    });
    expect(compareSlicedProjects(await withDate("2026-12-01"), await withDate("2026-12-02"))).toEqual([]);
    expect(compareSlicedProjects(await withDate("2026-12-01"), await open())).not.toEqual([]);
    const wrong = await open((p) => p.files.set(GCODE_PATH, encode("G1 X2")));
    expect(compareSlicedProjects(await open(), wrong)[0]).toMatch(/^Metadata\/plate_1\.gcode\.md5/);
  });

  it("only ignores the random UUIDs of the parts in the model settings", async () => {
    const settings = (change: (text: string) => string) => open((p) => {
      const text = new TextDecoder().decode(p.files.get("Metadata/model_settings.config"));
      p.files.set("Metadata/model_settings.config", encode(change(text)));
    });
    const uuid = (value: string) => (text: string) =>
      text.replace('<part id="2" subtype="normal_part"', `<part id="2" subtype="normal_part" uuid="${value}"`);
    const [a, b] = [
      await settings(uuid("d19cede4-d6e1-4f93-8e42-6172b76a12c0")),
      await settings(uuid("4ea86792-c585-4560-9b98-240fcc8a1c7a")),
    ];
    expect(compareSlicedProjects(a, b)).toEqual([]);
    expect(compareSlicedProjects(a, await settings((text) => uuid("d19cede4-d6e1-4f93-8e42-6172b76a12c0")(text)
      .replace('subtype="normal_part"', 'subtype="modifier_part"')))).not.toEqual([]);
    expect(compareSlicedProjects(a, await settings((text) => text.replace("<plate>", "<plate> ")))).not.toEqual([]);
  });

  it("allows only a relationship file of the G-code to go when a project is saved again", async () => {
    const relationships = (...targets: string[]) => encode(`<Relationships>${targets.map((target, index) =>
      `<Relationship Target="${target}" Id="rel-${index}" Type="x"/>`).join("")}</Relationships>`);
    const path = "Metadata/_rels/model_settings.config.rels";
    const withFile = (data: Uint8Array) => open((p) => p.files.set(path, data));
    const reopened = await open();
    expect(compareReopened(await withFile(relationships("/Metadata/plate_1.gcode")), reopened)).toEqual([]);
    for (const targets of [["/Metadata/plate_1.gcode", "/Metadata/plate_1.png"], ["/Metadata/plate_1.png"], []]) {
      expect(compareReopened(await withFile(relationships(...targets)), reopened), String(targets))
        .toContain(`lost file: ${path}`);
    }
    expect(compareReopened(await open(), await open((p) => p.files.delete("3D/_rels/3dmodel.model.rels"))))
      .toContain("lost file: 3D/_rels/3dmodel.model.rels");
  });

  it("only ignores the run times and memory in result.json", () => {
    const result = (text: string): string => normalizeResult(text);
    const first = '{"return_code":0,"times":{"export_time":1},"peak_rss_mb":4.5,"sliced_plates":[{"id":1,"times":{"sliced_time":9},"filament_change_times":10}]}';
    expect(result(first)).toBe(result(first.replace("4.5", "9.5").replace(":9}", ":8}").replace(":1}", ":2}")));
    expect(result(first)).not.toBe(result(first.replace("filament_change_times\":10", "filament_change_times\":11")));
    expect(result(first)).not.toBe(result(first.replace('"return_code":0', '"return_code":0.0')));
  });

  it("allows a slightly different estimated time only for another order of the patches", async () => {
    const info = (prediction: number, weight = "1.5") => open((p) => p.files.set("Metadata/slice_info.config",
      encode(`<metadata key="prediction" value="${prediction}"/><metadata key="weight" value="${weight}"/>`)));
    const first = await info(6039);
    expect(compareSlicedProjects(first, await info(6040), true)).toEqual([]);
    expect(compareSlicedProjects(first, await info(6040))).toEqual(["different content: Metadata/slice_info.config"]);
    expect(compareSlicedProjects(first, await info(6100), true)).not.toEqual([]);
    expect(compareSlicedProjects(first, await info(6040, "1.6"), true)).not.toEqual([]);

    const result = (travel: number, wall = 206.4): string =>
      normalizeResult(`{"sliced_plates":[{"feature_type_times":{"Travel":${travel},"Outer wall":${wall}}}]}`);
    expect(compareResults(result(803.4), result(803.4))).toEqual([]);
    expect(compareResults(result(803.4), result(804.0), true)).toEqual([]);
    expect(compareResults(result(803.4), result(804.0))).toEqual(["/sliced_plates/0/feature_type_times/Travel: 803.4 and 804"]);
    expect(compareResults(result(803.4), result(806.0), true)).not.toEqual([]);
    expect(compareResults(result(803.4), result(803.4, 206.5), true)).not.toEqual([]);
  });
});
