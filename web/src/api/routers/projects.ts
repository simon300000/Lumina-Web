// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/projects.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Data-only resources used by portable projects.
 *
 * Differences: temporary directories are {@link TempDirectory}s in engine storage, and their files are registered
 * with the session one by one (the original registers the directory). A project template is written where the
 * browser template store keeps project templates (`projectTemplatePath`), the equivalent of `_path(template_id)`.
 */
import { SUPPORTED_SLICERS } from "../../config/printers";
import { loadTemplate } from "../../core/custom_3mf_templates";
import { projectTemplatePath } from "../../core/custom_3mf_template_store";
import { readProject } from "../../core/projects/container";
import { unpackLutSource } from "../../core/projects/dependencies";
import { ProjectError } from "../../core/projects/errors";
import { packMaterialSource } from "../../core/projects/materials";
import { isDict, projectJsonLoads, pyInSet, pyLen } from "../../core/projects/schema";
import { TempDirectory } from "../../core/projects/temp_directory";
import {
  BadZipFile, FileNotFoundError, KeyError, OSError, OverflowError, PyTypeError, ValueError,
} from "../../engine/errors";
import { HTTPException, HttpResponse } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { openFileWriter, readFile, readFileBytes } from "../../engine/storage";
import { initImageCodec, openImageAsync } from "../../lib/pillow_open";
import { pyJsonDumps } from "../../lib/python_json";
import { decodeUtf8 } from "../../lib/utf8";
import { COLORCHECKER_FULL_PURPOSE, resolveColorcheckerFullPath } from "../colorchecker_artifacts";
import { fileRegistry, sessionStore } from "../dependencies";
import {
  discardProjectResources, materialResourceError, readResource, stageProjectResources,
} from "../project_resources";
import { packWorkflowSession, plain, unpackWorkflowSession } from "../project_workflows";

export const router = new APIRouter("/api/projects");

const TEMPLATE_LIMIT = 4 * 1024 * 1024;
const REVISION_TTL = 8 * 60 * 60;

router.post("/material-source", {
  body: t.model("MaterialSourceRequest", { directory_names: t.list(t.str()) }),
}, async ({ body }) => {
  try {
    return new HttpResponse(await packMaterialSource(body.directory_names), { mediaType: "application/zip" });
  } catch (exc) {
    if (exc instanceof ValueError || exc instanceof PyTypeError || exc instanceof OverflowError || exc instanceof OSError) {
      throw materialResourceError(exc, "save");
    }
    throw exc;
  }
});

/** Draft and batch projects have no preview session to verify their inputs. */
router.post("/material-source/validate", {
  form: { project_materials: t.file(), directory_names: t.list(t.str()) },
}, async ({ form }) => {
  await discardProjectResources(await stageProjectResources(null, form.project_materials, form.directory_names));
  return new HttpResponse(null, { status: 204 });
});

router.get("/templates/{template_id}", {}, async ({ path }) => {
  try {
    // Responses carry plain numbers, as everywhere in the engine.
    return plain(await loadTemplate(path.template_id));
  } catch (exc) {
    if (exc instanceof ValueError || exc instanceof KeyError || exc instanceof OSError) {
      throw new HTTPException(404, "The project's custom 3MF template is unavailable");
    }
    throw exc;
  }
});

router.post("/templates", { form: { template: t.file() } }, async ({ form }) => {
  const data = new Uint8Array(await form.template.slice(0, TEMPLATE_LIMIT + 1).arrayBuffer());
  let payload: string;
  try {
    if (data.length > TEMPLATE_LIMIT) throw new ValueError("Template too large");
    // json.loads(bytes) skips a UTF-8 byte order mark.
    const bom = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf;
    const settings = projectJsonLoads(decodeUtf8(bom ? data.subarray(3) : data));
    const slicers = new Set<unknown>(SUPPORTED_SLICERS.map((item) => item.id));
    if (!isDict(settings) || !pyInSet(slicers, settings.get("_lumina_template_slicer") ?? null)) {
      throw new ValueError("Invalid template slicer");
    }
    payload = pyJsonDumps(new Map<string, unknown>([
      ["metadata", new Map([["slicer", settings.get("_lumina_template_slicer")]])],
      ["settings", settings],
    ]), { allowNan: false });
  } catch (exc) {
    if (exc instanceof ValueError || exc instanceof PyTypeError) {
      throw new HTTPException(422, "Invalid project 3MF template");
    }
    throw exc;
  }
  const id = crypto.randomUUID().replaceAll("-", "");
  const templateId = `project:${id}`;
  const target = projectTemplatePath(id);
  const writer = await openFileWriter(target);
  try {
    writer.write(new TextEncoder().encode(payload));
  } catch (exc) {
    await writer.abort();
    throw exc;
  }
  await writer.close();
  const sessionId = sessionStore.create();
  sessionStore.registerTempFile(sessionId, target);
  return { template_id: templateId, session_id: sessionId };
});

router.post("/revisions", { form: { project: t.file() } }, async ({ form }) => {
  const data = await readResource(form.project);
  let snapshot;
  try {
    snapshot = await readProject(data);
  } catch (exc) {
    if (exc instanceof ValueError || exc instanceof ProjectError) {
      throw new HTTPException(422, "Invalid project revision");
    }
    throw exc;
  }
  const fileId = await fileRegistry.registerBytes("", data, "revision.lum", {
    ttlSeconds: REVISION_TTL, isPublic: false, purpose: "project_revision",
  });
  return { file_id: fileId, project_id: snapshot.project_id, revision_id: snapshot.revision_id };
});

router.get("/workflows/{kind}/{session_id}", {}, async ({ path }) => {
  const session = sessionStore.get(path.session_id);
  if (session === null) throw new HTTPException(404, "Workflow session has expired");
  try {
    return new HttpResponse(await packWorkflowSession(path.kind, session), { mediaType: "application/zip" });
  } catch (exc) {
    if (exc instanceof ValueError || exc instanceof OSError) {
      throw new HTTPException(422, "Could not capture this workflow checkpoint");
    }
    throw exc;
  }
});

/** The file name of a storage path below `root` (`Path(path).name`). */
function nameBelow(root: TempDirectory, path: string): string {
  const relative = root.relativeName(path) ?? path;
  return relative.slice(relative.lastIndexOf("/") + 1);
}

router.post("/workflows/{kind}", { form: { checkpoint: t.file() } }, async ({ path, form }) => {
  const root = TempDirectory.create("project_workflow");
  let sessionId: string | null = null;
  const downloadIds: string[] = [];
  try {
    let state: Record<string, unknown>;
    try {
      state = await unpackWorkflowSession(path.kind, await readResource(form.checkpoint), root);
    } catch (exc) {
      if (exc instanceof ValueError || exc instanceof KeyError || exc instanceof OSError || exc instanceof BadZipFile) {
        throw new HTTPException(422, "Invalid workflow checkpoint");
      }
      throw exc;
    }
    sessionId = sessionStore.create();
    for (const file of await root.paths()) sessionStore.registerTempFile(sessionId, file);
    for (const [key, value] of Object.entries(state)) sessionStore.put(sessionId, key, value);
    const urls: Record<string, string> = {};
    for (const key of ["lut_path", "single_stage_stage_json_path", "stage_a_params_path"]) {
      const file = state[key];
      if (typeof file === "string" && file) {
        // Downloads outlive the editable checkpoint and keep its saved bytes.
        const fileId = await fileRegistry.registerBytes(
          `project-workflow:${sessionId}`, await readFileBytes(file), nameBelow(root, file), { ttlSeconds: REVISION_TTL },
        );
        downloadIds.push(fileId);
        urls[key] = `/api/files/${fileId}`;
      }
    }
    return { session_id: sessionId, urls };
  } catch (exc) {
    for (const fileId of downloadIds) await fileRegistry.cleanupFile(fileId);
    if (sessionId) {
      await fileRegistry.cleanupSession(sessionId);
      await sessionStore.close(sessionId);
    }
    await root.remove();
    throw exc;
  }
});

router.post(
  "/lut-context",
  { form: { names: t.str(), files: t.list(t.file()) } },
  async ({ form }) => {
    const root = TempDirectory.create("project_luts");
    try {
      const labels = projectJsonLoads(form.names);
      if (
        !Array.isArray(labels) || labels.length !== form.files.length || labels.length > 64 ||
        labels.some((label) => typeof label !== "string" || !label || pyLen(label) > 512) ||
        new Set(labels).size !== labels.length
      ) {
        throw new ValueError("Invalid project LUT names");
      }
      const luts: Record<string, string> = {};
      let total = 0;
      for (const [index, label] of (labels as string[]).entries()) {
        const data = await readResource(form.files[index]!);
        total += data.length;
        if (total > 512 * 1024 * 1024) throw new ValueError("Project LUTs exceed their size limit");
        const lutPath = await unpackLutSource(data, root.subdirectory(String(index)));
        Object.defineProperty(luts, label, { value: lutPath, writable: true, enumerable: true, configurable: true });
      }
      const sessionId = sessionStore.create();
      for (const file of await root.paths()) sessionStore.registerTempFile(sessionId, file);
      sessionStore.put(sessionId, "project_luts", luts);
      return { session_id: sessionId };
    } catch (exc) {
      await root.remove();
      if (exc instanceof ValueError || exc instanceof KeyError || exc instanceof OSError || exc instanceof BadZipFile) {
        throw new HTTPException(422, "Invalid project LUT resources");
      }
      throw exc;
    }
  },
);

router.get("/colorchecker/{file_id}", {}, async ({ path }) => {
  const file = await resolveColorcheckerFullPath(fileRegistry, path.file_id);
  const data = await readFile(file);
  if (data === null) throw new FileNotFoundError(2, "No such file or directory", file);
  return new HttpResponse(new Uint8Array(await data.arrayBuffer()), { mediaType: "image/png" });
});

router.post("/colorchecker", { form: { image: t.file() } }, async ({ form }) => {
  const data = await readResource(form.image);
  try {
    await initImageCodec();
    const source = await openImageAsync(data);
    if (source.format !== "PNG" || source.width * source.height > 100_000_000) {
      throw new ValueError("Invalid calibrated image");
    }
    source.verify();
    const fileId = await fileRegistry.registerBytes("", data, "calibrated.png", {
      ttlSeconds: REVISION_TTL, isPublic: false, purpose: COLORCHECKER_FULL_PURPOSE,
    });
    return { file_id: fileId };
  } catch (exc) {
    if (exc instanceof ValueError || exc instanceof OSError) throw new HTTPException(422, "Invalid calibrated image");
    throw exc;
  }
});
