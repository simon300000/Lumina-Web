// SPDX-License-Identifier: AGPL-3.0-only
// The 3MF summary and the 3MF rules of vector_branch.test.ts, shared by the vector 3MF tests.
import { ZipReader } from "../../src/lib/zip.ts";

const PROJECT_KEYS = ["layer_height", "initial_layer_print_height", "filament_colour", "filament_type", "nozzle_diameter",
  "printer_model", "printer_settings_id", "print_settings_id", "filament_settings_id", "wall_loops",
  "sparse_infill_density", "different_settings_to_system"];

const ATTRIBUTE = /([\w:.-]+)="([^"]*)"/g;
const unescapeXml = (text: string) => text.replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Attributes without namespace prefixes, as the generator records them. */
function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, name, value] of tag.matchAll(ATTRIBUTE)) out[name!.split(":").pop()!] = unescapeXml(value!);
  return out;
}

const noTimestamp = (value: string | null) => (value === null ? null : value.replace(/_\d{8}_\d{6}/g, "_<timestamp>"));

function meshSummary(body: string) {
  const vertices = [...body.matchAll(/<vertex\b([^>]*)\/?>/g)].map(([, a]) => {
    const v = attributes(a!);
    return [Number(v.x), Number(v.y), Number(v.z)];
  });
  const triangles = [...body.matchAll(/<triangle\b([^>]*)\/?>/g)].map(([, a]) => attributes(a!));
  let volume = 0;
  for (const t of triangles) {
    const [a, b, c] = [vertices[Number(t.v1)]!, vertices[Number(t.v2)]!, vertices[Number(t.v3)]!];
    volume += a[0]! * (b[1]! * c[2]! - b[2]! * c[1]!) - a[1]! * (b[0]! * c[2]! - b[2]! * c[0]!)
      + a[2]! * (b[0]! * c[1]! - b[1]! * c[0]!);
  }
  const bbox = vertices.length
    ? [0, 1].map((m) => [0, 1, 2].map((k) => (m ? Math.max : Math.min)(...vertices.map((v) => v[k]!))))
    : null;
  return {
    vertices: vertices.length, triangles: triangles.length, bbox, volume: volume / 6,
    painted_triangles: triangles.filter((t) => t.paint_color).length,
  };
}

/** The same summary as gen_vector_branch.py's summarise_3mf. */
export function summarise3mf(bytes: Uint8Array) {
  const zip = new ZipReader(bytes);
  const text = (name: string) => new TextDecoder().decode(zip.read(name));
  const names = [...zip.names].sort();
  const models: Record<string, { objects: any[]; build: Record<string, string>[] }> = {};
  for (const name of names.filter((n) => n.endsWith(".model"))) {
    const xml = text(name);
    const objects = [...xml.matchAll(/<object\b([^>]*?)(\/>|>([\s\S]*?)<\/object>)/g)].map(([, a, , body]) => {
      const attrs = attributes(a!);
      return {
        id: attrs.id ?? null, type: attrs.type ?? null, name: attrs.name ?? null,
        mesh: body && /<mesh\b/.test(body) ? meshSummary(body) : null,
        components: [...(body ?? "").matchAll(/<component\b([^>]*)\/?>/g)].map(([, c]) => attributes(c!)),
      };
    });
    models[name] = { objects, build: [...xml.matchAll(/<item\b([^>]*)\/?>/g)].map(([, a]) => attributes(a!)) };
  }
  let settings: unknown = null;
  if (names.includes("Metadata/model_settings.config")) {
    const xml = text("Metadata/model_settings.config");
    const metadata = (chunk: string) => [...chunk.matchAll(/<metadata\b([^>]*)\/?>/g)].map(([, m]) => {
      const v = attributes(m!);
      return [v.key ?? null, noTimestamp(v.value ?? null)];
    });
    settings = [...xml.matchAll(/<object\b([^>]*)>([\s\S]*?)<\/object>/g)].map(([, a, body]) => ({
      id: attributes(a!).id ?? null,
      metadata: metadata(body!.replace(/<part\b[\s\S]*?<\/part>/g, "")),
      parts: [...body!.matchAll(/<part\b([^>]*)>([\s\S]*?)<\/part>/g)].map(([, pa, pb]) => ({
        id: attributes(pa!).id ?? null, subtype: attributes(pa!).subtype ?? null, metadata: metadata(pb!),
      })),
    }));
  }
  let project: Record<string, unknown> | null = null;
  if (names.includes("Metadata/project_settings.config")) {
    const values = JSON.parse(text("Metadata/project_settings.config"));
    project = Object.fromEntries(PROJECT_KEYS.map((key) => [key, values[key] ?? null]));
  }
  return { entries: names, models, model_settings: settings, project_settings: project };
}

/** Differences between two summaries under the 3MF rules. */
export function threemfDifferences(actual: ReturnType<typeof summarise3mf>, wanted: any, legacy: boolean): string[] {
  const out: string[] = [];
  const same = (a: unknown, b: unknown, path: string) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      out.push(`${path}: ${JSON.stringify(a)?.slice(0, 400)}, expected ${JSON.stringify(b)?.slice(0, 400)}`);
    }
  };
  // Random for each file: not compared.
  const withoutUuid = (items: Record<string, string>[]) =>
    items.map((item) => Object.fromEntries(Object.entries(item).filter(([key]) => key !== "UUID")));
  same(actual.entries, wanted.entries, "entries");
  same(Object.keys(actual.models), Object.keys(wanted.models), "models");
  for (const [name, model] of Object.entries(wanted.models) as [string, any][]) {
    const got = actual.models[name];
    if (!got) continue;
    same(withoutUuid(got.build), withoutUuid(model.build), `${name} build`);
    same(got.objects.length, model.objects.length, `${name} object count`);
    model.objects.forEach((want: any, i: number) => {
      const have = got.objects[i];
      if (!have) return;
      const path = `${name} object ${want.id}`;
      same([have.id, have.type, have.name], [want.id, want.type, want.name], path);
      same(withoutUuid(have.components), withoutUuid(want.components), `${path} components`);
      if ((want.mesh === null) !== (have.mesh === null)) {
        out.push(`${path}: mesh ${have.mesh !== null}, expected ${want.mesh !== null}`);
        return;
      }
      if (want.mesh === null) return;
      if (!legacy) {
        same([have.mesh.vertices, have.mesh.triangles, have.mesh.painted_triangles],
          [want.mesh.vertices, want.mesh.triangles, want.mesh.painted_triangles], `${path} counts`);
      }
      const [bboxLimit, volumeRel] = legacy ? [1e-3, 1e-4] : [1e-4, 1e-6];
      const flat = have.mesh.bbox?.flat() ?? [];
      const bboxError = Math.max(...want.mesh.bbox.flat().map((v: number, k: number) => Math.abs(v - (flat[k] ?? Infinity))));
      if (!(bboxError <= bboxLimit)) out.push(`${path}: bbox differs by ${bboxError} mm`);
      const volumeError = Math.abs(have.mesh.volume - want.mesh.volume);
      if (!(volumeError <= 1e-6 || volumeError <= volumeRel * Math.abs(want.mesh.volume))) {
        out.push(`${path}: volume ${have.mesh.volume}, expected ${want.mesh.volume}`);
      }
    });
  }
  same(actual.model_settings, wanted.model_settings, "model_settings");
  same(actual.project_settings, wanted.project_settings, "project_settings");
  return out;
}

