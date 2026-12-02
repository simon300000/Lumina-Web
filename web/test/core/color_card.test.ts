// SPDX-License-Identifier: AGPL-3.0-only
// core/color_card.py against upstream (tests/fixtures/color_card, gen_color_card.py).
//
// Rules, written before the port: the SVG text, the image (dtype, shape and every byte) and the errors with
// their texts are E. The SVG is written to the engine's storage instead of a temporary file, so only its
// text is compared, not its path.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generateColorCardSvg, renderColorCardImage } from "../../src/core/color_card.ts";
import { readFileBytes } from "../../src/engine/storage.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { digest } from "./rastermesh_support.ts";

type Json = any;

const root = new URL("../../../tests/fixtures/color_card/", import.meta.url);
const index: Json = JSON.parse(readFileSync(new URL("cases.json", root), "utf8"));
const arrays = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));

const outcome = async (run: () => Promise<unknown> | unknown): Promise<Json> => {
  try {
    return { result: await run() };
  } catch (error) {
    return { error: { type: (error as Error).name, message: (error as Error).message } };
  }
};

const parseScale = (text: string): number =>
  text === "inf" ? Infinity : text === "-inf" ? -Infinity : text === "nan" ? NaN : Number(text);

describe("color cards", () => {
  const svgs = index.cases.filter((entry: Json) => entry.kind === "svg")
    .map((entry: Json) => [`${entry.colors.slice(0, 2).join(" ")} (${entry.colors.length}) labels=${entry.show_labels}`, entry]);
  it.each(svgs as [string, Json][])("writes the SVG of %s", async (_, entry) => {
    const { result, error } = await outcome(() => generateColorCardSvg(entry.colors, { showLabels: entry.show_labels }));
    if (entry.error) {
      expect(error).toEqual(entry.error);
      return;
    }
    expect(new TextDecoder().decode(await readFileBytes(result))).toBe(entry.svg);
  });

  const images = index.cases.filter((entry: Json) => entry.kind === "image")
    .map((entry: Json) => [`${entry.colors.slice(0, 2).join(" ")} (${entry.colors.length}) scale=${entry.scale}`, entry]);
  it.each(images as [string, Json][])("renders the image of %s", async (_, entry) => {
    const { result: image, error } = await outcome(() => renderColorCardImage(entry.colors, { scale: parseScale(entry.scale) }));
    if (entry.error) {
      expect(error).toEqual(entry.error);
      return;
    }
    expect([image.height, image.width, image.channels]).toEqual(entry.shape);
    expect(image.data).toBeInstanceOf(Uint8Array);
    if (entry.array) expect(image.data).toEqual((arrays.get(entry.array) as Json).data);
    expect(digest(image.data, entry.shape, "uint8")).toBe(entry.sha256);
  });
});
