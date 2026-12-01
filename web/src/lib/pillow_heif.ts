// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from pillow_heif/as_plugin.py in pillow-heif 1.9.0 (BSD-3-Clause, https://github.com/bigcat88/pillow_heif).

import { EOFError, OSError, PySyntaxError, RuntimeError, ValueError } from '../engine/errors.ts';
import { type HeifFile, type HeifModule, isSupportedHeif, loadHeif, openHeif } from '../wasm/heif.ts';
import type { Raster } from './pillow_core.ts';
import { type ImagePlugin, initImageFile } from './pillow_file.ts';
import { Image } from './pillow_image.ts';
import { registerImagePlugin } from './pillow_open.ts';

let heif: HeifModule | undefined;

/** `HeifFile(...)` in `_open()`. Only these errors of this call become SyntaxError. */
function openFile(bytes: Uint8Array): HeifFile {
  try {
    return openHeif(heif!, bytes);
  } catch (error) {
    if (
      error instanceof OSError || error instanceof ValueError || error instanceof PySyntaxError ||
      error instanceof RuntimeError || error instanceof EOFError
    ) {
      throw new PySyntaxError(error.message, { cause: error });
    }
    throw error;
  }
}

/** HeifImageFile, with the primary image. Other frames are not used. */
class HeifImageFile extends Image {
  /** Released after loading. */
  private file: HeifFile | null;

  constructor(bytes: Uint8Array) {
    super('1', 0, 0);
    this.format = 'HEIF';
    this.file = openFile(bytes);
    const { width, height, mode, info } = this.file.images[this.file.primaryIndex];
    this.width = width;
    this.height = height;
    this.mode = mode;
    this.info = new Map(info);
    this.nFrames = this.file.images.length;
    this.isAnimated = this.nFrames > 1;
  }

  override load(): Raster {
    if (!this.file) return super.load();
    // The size can change during decoding. Errors are not converted, and loading again gives them again.
    const { width, height, data } = this.file.load();
    this.width = width;
    this.height = height;
    this.raster = { mode: this.mode, width, height, data };
    this.file = null;
    return this.raster;
  }
}

export const heifPlugin: ImagePlugin = {
  format: 'HEIF',
  accept: isSupportedHeif,
  open: (bytes) => initImageFile(() => new HeifImageFile(bytes)),
  // libheif is all that open() and load() need. A failed download is not kept, so the next call tries again.
  ready: () => heif !== undefined,
  async prepare() {
    heif = await loadHeif();
  },
};

/** register_heif_opener(), for modules where upstream calls it. It does not load libheif. */
export function registerHeifOpener(): void {
  registerImagePlugin(heifPlugin);
}
