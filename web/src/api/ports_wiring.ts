// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Connects the narrow interfaces of the services code to the modules that implement them. `api/app.ts` calls
 * `wirePorts()` when it is loaded, so this runs in the engine Worker and in Node tests that use the app.
 *
 * Connected here: every `SystemPorts` member except the three of `api/preview_resources` (its module is not in main
 * yet, so they still throw `NotImplementedError`): printers and slicers (threemf `config/printers`), the machine
 * registry (`api/machine_registry_source.ts` + threemf `core/machine_registry`), the 3MF templates (threemf
 * `core/custom_3mf_templates` with the store of `core/custom_3mf_template_store.ts`), the heightmap and preview
 * compute tasks; the print photo decoder (`lib/pillow_open.ts`); the feedback LUT path and template loader; and the
 * LUT functions of `setResourceContributionDeps` (lutcore `utils/lut_manager`, and the parser and display functions
 * through `core/resource_contribution_wiring.ts`), and its material, LUT-sync and public-catalog functions (registry,
 * through `core/resource_contribution_registry_wiring.ts`; `measuredGradientPreview` from lutcore `material_runs`); and the
 * contribution connection for registry's download records (`setResourceContribution`); and the material solver's
 * archive loading and verification runs for the material library (`setMaterialLutSynthesis`, `setMaterialRuns`, lutcore
 * `core/material_lut_synthesis` and `core/single_stage/material_runs`); and `pack_lut_source` of
 * `core/projects/dependencies` for the LUT router (`setProjectDependencies`).
 */
import { DEFAULT_SLICER_ID, SUPPORTED_SLICERS, listPrinterProfiles } from "../config/printers";
import {
  deleteTemplate, importTemplate, listTemplates, loadTemplate, setTemplateStore,
} from "../core/custom_3mf_templates";
import { type DeviceProfile, loadMachineRegistry, resolveInstalledBedModel, resolveMachineRegistryRoot } from "../core/machine_registry";
import { setResourceContributionDeps } from "../core/resource_contribution_deps";
import { registryContributionDeps } from "../core/resource_contribution_registry_wiring";
import { loadMaterialParams, validateStageASolverParameters } from "../core/material_lut_synthesis";
import { setMaterialLutSynthesis, setMaterialRuns, setResourceContribution } from "../core/single_stage/material_ports";
import { materialRuns } from "../core/single_stage/material_runs";
import { OSError } from "../engine/errors";
import type { Image } from "../lib/pillow_image";
import { loadFatcat } from "../wasm/fatcat";
import { workerPool } from "./dependencies";
import { setFeedbackLutPathResolver, setFeedbackTemplateLoader } from "./feedback_ports";
import { setProjectDependencies } from "./lut_ports";
import { wireLutRegistry } from "./lut_registry_wiring";
import { MachineRegistryFileError, ensureMachineRegistrySource, machineRegistryAssetExists } from "./machine_registry_source";
import { type PrintPhoto, type PrintPhotoCodec, setPrintPhotoCodec } from "./print_photo_codec";
import { connection } from "./services/resource_contribution";
import { colorCheckerPorts } from "../core/colorchecker_adapter";
import {
  registerPreviewForArtifact, registerPreviewResourceUpload, setColorCheckerPorts, validatePreviewContext,
} from "./preview_resources";
import { type SystemPorts, setSystemPorts } from "./system_ports";
import { BrowserTemplateStore } from "../core/custom_3mf_template_store";

type PillowOpen = typeof import("../lib/pillow_open");
type PillowCore = typeof import("../lib/pillow_core");

let pillow: { open: PillowOpen; core: PillowCore } | null = null;

function loaded(): { open: PillowOpen; core: PillowCore } {
  if (pillow === null) throw new Error("print photo codec: init() was not awaited");
  return pillow;
}

/** `Image.open(BytesIO(data))` with Pillow's plugin order for bytes, and its decompression bomb checks. */
export const pillowPrintPhotoCodec: PrintPhotoCodec = {
  async init() {
    if (pillow === null) {
      const [open, core] = await Promise.all([import("../lib/pillow_open"), import("../lib/pillow_core")]);
      pillow = { open, core };
    }
    await pillow.open.initImageCodec();
  },
  open(data): PrintPhoto {
    const image: Image = loaded().open.openImage(data);
    return {
      format: image.format,
      // getattr(img, "is_animated", False)
      isAnimated: image.isAnimated ?? false,
      width: image.width,
      height: image.height,
      load: () => image.load(),
    };
  },
  withBombWarningAsError: (fn) => loaded().core.withBombWarningAsError(fn),
};

const lutManager = async () => (await import("../utils/lut_manager")).LUTManager;
const lutWiring = async () => (await import("../core/resource_contribution_wiring")).lutContributionDeps;

/**
 * `_try_load_machine_registry`: null without `registry.json`; otherwise `load_machine_registry`. A registry file that
 * cannot be loaded is Python's `OSError` from `read_text`, which the system router turns into "no registry".
 */
async function siteMachineRegistry(): ReturnType<SystemPorts["loadMachineRegistry"]> {
  try {
    await ensureMachineRegistrySource();
  } catch (exc) {
    if (exc instanceof MachineRegistryFileError) throw new OSError(exc.message, { cause: exc });
    throw exc;
  }
  const source = resolveMachineRegistryRoot();
  if (source === null) return null;
  await loadFatcat();
  return loadMachineRegistry(source);
}

/** `core.custom_3mf_templates.load_template` (FatCat is not needed to read a template). */
export function loadSavedTemplate(templateId: string): Promise<unknown> {
  return loadTemplate(templateId);
}

/** `LUTManager.get_lut_path`. */
export async function lutPath(displayName: string): Promise<string | null> {
  return (await lutManager()).getLutPath(displayName);
}

export function wirePorts(): void {
  setTemplateStore(new BrowserTemplateStore());
  // core/projects/dependencies.ts for the LUT router's project-source route.
  setProjectDependencies({
    packLutSource: async (path) => (await import("../core/projects/dependencies")).packLutSource(path),
  });
  setSystemPorts({
    listPrinterProfiles,
    supportedSlicers: SUPPORTED_SLICERS,
    defaultSlicerId: DEFAULT_SLICER_ID,
    loadMachineRegistry: siteMachineRegistry,
    machineRegistryAssetExists,
    resolveInstalledBedModel: (profile) => resolveInstalledBedModel(profile as DeviceProfile),
    templates: {
      listTemplates: () => listTemplates(),
      async importTemplate(payload, name, { slicerHint }) {
        // FatCat reads the project settings; Python's FatCat is a native module that is always loaded.
        await loadFatcat();
        return importTemplate(payload, name, { slicerHint }) as ReturnType<
          SystemPorts["templates"]["importTemplate"]
        >;
      },
      deleteTemplate: (templateId) => deleteTemplate(templateId),
    },
    heightmapLoadAndValidate: (path) => workerPool.submit("system.validate_heightmap", { path }),
    prepareBrowserPreview: (path) => workerPool.submit("system.prepare_browser_preview", { path }),
    validatePreviewContext,
    registerPreviewResourceUpload,
    registerPreviewForArtifact,
  });
  setColorCheckerPorts(colorCheckerPorts);
  setPrintPhotoCodec(pillowPrintPhotoCodec);
  setFeedbackLutPathResolver(lutPath);
  setFeedbackTemplateLoader(loadSavedTemplate);
  setResourceContribution(connection);
  setMaterialLutSynthesis({
    loadMaterialParams: (directoryName, { tree, materialsDir }) => loadMaterialParams(directoryName, { tree, materialsDir }),
    validateStageASolverParameters,
  });
  setMaterialRuns(materialRuns);
  wireLutRegistry();
  setResourceContributionDeps({
    ...registryContributionDeps,
    measuredGradientPreview: (archive) => materialRuns.measuredGradientPreview(archive),
    getLutPath: lutPath,
    // `get_all_lut_files()` is a dict: its items in the same order.
    getAllLutFiles: async () => [...(await (await lutManager()).getAllLutFiles())],
    parseLut: async (name, path) => (await lutWiring()).parseLut(name, path),
    filamentDisplay: async (rawMetadata) => (await lutWiring()).filamentDisplay(rawMetadata),
    lutBoardPreview: async (rgb, colorMode, rawMetadata) =>
      (await lutWiring()).lutBoardPreview(rgb, colorMode, rawMetadata),
  });
}
