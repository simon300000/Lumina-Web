// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Follows resvg-py 0.5.0 (MIT, https://github.com/baseplate-admin/resvg-py).

/**
 * resvg 0.48.1, the version in resvg-py 0.5.0. `native/wasm/resvg/build.sh` writes it to build/wasm/resvg/.
 * The module has no imports, so it cannot read files or system fonts. Every call uses a new instance, which
 * frees its memory and cannot be left damaged by a crash. Use it in compute Workers.
 */
import { MemoryError, ValueError } from "../engine/errors";
import { fetchSiteFile } from "../engine/site_files";
import type { ImageArray } from "../lib/types";

interface ResvgExports {
  memory: WebAssembly.Memory;
  rs_malloc(size: number): number;
  rs_free(pointer: number, size: number): void;
  rs_new(): number;
  rs_delete(job: number): void;
  rs_add_font(job: number, data: number, size: number): number;
  rs_render(
    job: number, svg: number, svgSize: number, path: number, pathSize: number, width: number, hasText: number,
    crispEdges: number,
  ): number;
  rs_width(job: number): number;
  rs_height(job: number): number;
  rs_output(job: number): number;
  rs_output_size(job: number): number;
  rs_out_of_memory(): number;
}

let compiled: Promise<WebAssembly.Module> | undefined;

async function compile(): Promise<WebAssembly.Module> {
  if (typeof location === "undefined") {
    // Tests in Node use the build output directly.
    const { getBuiltinModule } = (globalThis as unknown as {
      process: { getBuiltinModule(name: string): { readFileSync(url: URL): Uint8Array<ArrayBuffer> } };
    }).process;
    // A variable, so that Vite does not put a second copy into assets/.
    const path = "../../../build/wasm/resvg/resvg.wasm";
    const url = new URL(/* @vite-ignore */ path, import.meta.url);
    return WebAssembly.compile(getBuiltinModule("node:fs").readFileSync(url));
  }
  // The published URL has the version of the file. A file that cannot be loaded is a ResourceLoadError.
  const response = await fetchSiteFile("wasm/resvg/resvg.wasm");
  return WebAssembly.compile(await response.arrayBuffer());
}

/** Download and compile the module. A failed download is not kept, so the next call tries again. */
export function loadResvg(): Promise<WebAssembly.Module> {
  if (!compiled) {
    compiled = compile();
    compiled.catch(() => (compiled = undefined));
  }
  return compiled;
}

export interface SvgRender extends ImageArray {
  /**
   * The SVG has <text>. resvg-py then also uses the fonts of the system, which a website cannot read, so
   * the text may be missing or look different. Callers must not report such a result as identical.
   */
  hasText: boolean;
}

/**
 * The RGBA pixels of `resvg_py.svg_to_bytes(svg_path=path, width=width, dpi=96)`, for a file with this
 * content. `fonts` are font files, like `font_files`; only SVG files with text use them. `shapeRendering`
 * is `shape_rendering`: "crisp_edges" draws shapes without anti-aliasing (text keeps it). An attribute or
 * style in the SVG goes before it.
 */
export async function svgToRgba(
  svg: Uint8Array,
  width: number,
  { path = "", fonts = [], shapeRendering = "geometric_precision" }: {
    path?: string; fonts?: readonly Uint8Array[]; shapeRendering?: "geometric_precision" | "crisp_edges";
  } = {},
): Promise<SvgRender> {
  const { exports } = await WebAssembly.instantiate(await loadResvg());
  const resvg = exports as unknown as ResvgExports;
  const copyIn = (bytes: Uint8Array): number => {
    const pointer = resvg.rs_malloc(bytes.length) >>> 0;
    if (!pointer) throw new MemoryError("");
    new Uint8Array(resvg.memory.buffer).set(bytes, pointer);
    return pointer;
  };
  try {
    const job = resvg.rs_new();
    for (const font of fonts) {
      const pointer = copyIn(font);
      resvg.rs_add_font(job, pointer, font.length);
      resvg.rs_free(pointer, font.length);
    }
    const name = new TextEncoder().encode(path);
    const hasText = copyIn(new Uint8Array(4));
    const status = resvg.rs_render(
      job, copyIn(svg), svg.length, copyIn(name), name.length, width, hasText, Number(shapeRendering === "crisp_edges"),
    );
    const start = resvg.rs_output(job) >>> 0;
    const output = new Uint8Array(resvg.memory.buffer).slice(start, start + (resvg.rs_output_size(job) >>> 0));
    if (status) throw new ValueError(new TextDecoder().decode(output));
    return {
      data: output, width: resvg.rs_width(job), height: resvg.rs_height(job), channels: 4,
      hasText: new DataView(resvg.memory.buffer).getUint32(hasText, true) === 1,
    };
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError && resvg.rs_out_of_memory()) {
      throw new MemoryError("", { cause: error });
    }
    throw error;
  }
}
