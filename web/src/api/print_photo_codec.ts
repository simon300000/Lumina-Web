// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The part of Pillow that checks print photos. The image library (`lib/pillow_open.ts`) must register it with
 * `setPrintPhotoCodec`. Browser decoders accept other files than Pillow, so they cannot take its place.
 */
import { NotImplementedError } from "../engine/errors";

export interface PrintPhoto {
  format: string | null;
  isAnimated: boolean;
  width: number;
  height: number;
  /** `image.load()` */
  load(): unknown;
}

/** Errors must be the classes in `engine/errors.ts`, such as `UnidentifiedImageError`. */
export interface PrintPhotoCodec {
  /** Load the decoder. It is called before each submission is checked. */
  init(): Promise<unknown>;
  /** `Image.open(BytesIO(data))` */
  open(data: Uint8Array<ArrayBuffer>): PrintPhoto;
  /** Run `fn` with `warnings.simplefilter("error", Image.DecompressionBombWarning)`. */
  withBombWarningAsError<T>(fn: () => T): T;
}

let codec: PrintPhotoCodec | null = null;

export function setPrintPhotoCodec(next: PrintPhotoCodec | null): void {
  codec = next;
}

export function getPrintPhotoCodec(): PrintPhotoCodec {
  if (codec === null) throw new NotImplementedError("The image library must register the print photo decoder");
  return codec;
}

export async function initPrintPhotoCodec(): Promise<void> {
  await codec?.init();
}
