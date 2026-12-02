// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Connects the narrow interfaces of the services code to the modules that implement them. `api/app.ts` calls
 * `wirePorts()` when it is loaded, so this runs in the engine Worker and in Node tests that use the app.
 *
 * Connected here: `heightmapLoadAndValidate` and `prepareBrowserPreview` (compute tasks) of `setSystemPorts`,
 * and the print photo decoder (`lib/pillow_open.ts`). Not connected, because their modules are not in main
 * yet (they still throw `NotImplementedError`): the other `SystemPorts` members (threemf, preview_resources),
 * `setFeedbackLutPathResolver` (lutcore `utils/lut_manager`), `setFeedbackTemplateLoader` (threemf
 * `core/custom_3mf_templates`) and `setResourceContributionDeps` (registry, lutcore).
 */
import type { Image } from "../lib/pillow_image";
import { workerPool } from "./dependencies";
import { type PrintPhoto, type PrintPhotoCodec, setPrintPhotoCodec } from "./print_photo_codec";
import { setSystemPorts } from "./system_ports";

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

export function wirePorts(): void {
  setSystemPorts({
    heightmapLoadAndValidate: (path) => workerPool.submit("system.validate_heightmap", { path }),
    prepareBrowserPreview: (path) => workerPool.submit("system.prepare_browser_preview", { path }),
  });
  setPrintPhotoCodec(pillowPrintPhotoCodec);
}
