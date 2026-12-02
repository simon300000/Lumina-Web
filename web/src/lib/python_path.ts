// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/** `pathlib.PurePosixPath(path).name`. */
export function pathName(path: string): string {
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  return parts.at(-1) ?? "";
}

/** `pathlib.PurePosixPath(path).stem` (Python 3.12). */
export function pathStem(path: string): string {
  const name = pathName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(0, dot) : name;
}

/** `os.path.splitext(os.path.basename(path))[0]`. */
export function basenameWithoutExtension(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  // Leading dots are part of the name.
  return dot > 0 && /[^.]/.test(name.slice(0, dot)) ? name.slice(0, dot) : name;
}
