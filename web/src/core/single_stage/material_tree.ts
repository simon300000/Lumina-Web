// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Files and directories in memory. They replace the `Path` objects of upstream's material library.
 *
 * `MaterialTree.load("materials")` reads the list of saved files. File contents are read when needed.
 * Changes stay in memory until `commit()` saves all of them in one IndexedDB transaction, so an error
 * at any earlier point changes nothing. Hold the library lock from `load()` to `commit()`.
 *
 * A new `MaterialTree` is empty and is also used for extracted archives. Paths are POSIX paths without a
 * leading slash, and "" is the top directory.
 */
import { FileExistsError, FileNotFoundError, NotADirectoryError, OSError, IsADirectoryError } from "../../engine/errors";
import { type UserFile, changeUserFiles, listUserFiles } from "../../engine/user_files";
import { compareCodePoints } from "./python_support";

type Bytes = Uint8Array<ArrayBuffer>;

/**
 * Upstream lists materials by the modification time of their directory. It changes when an entry is added
 * to the directory, not when a file is rewritten. The browser has no directories, so the creation time of
 * each file is kept with the file.
 */
type StoredFile = UserFile & { birthtime?: number };

class FileNode {
  constructor(
    readonly data: Blob | Bytes,
    readonly birthtime: number,
    readonly mtime: number,
  ) {}

  get size(): number {
    return this.data instanceof Blob ? this.data.size : this.data.length;
  }
}

class DirectoryNode {
  readonly children = new Map<string, DirectoryNode | FileNode>();
}

/** `path_a / path_b`, where "" is the top directory. */
export function joinPath(...parts: string[]): string {
  return parts.filter((part) => part !== "").join("/");
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function parentPath(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/** `path.relative_to(directory)`, or null where Python raises `ValueError`. */
export function relativeTo(path: string, directory: string): string | null {
  if (path === directory) return "";
  if (directory === "") return path;
  return path.startsWith(`${directory}/`) ? path.slice(directory.length + 1) : null;
}

/** The order of `Path` objects in Python 3.12, which compares the parts and not the whole string. */
export function comparePaths(left: string, right: string): number {
  const a = left.split("/");
  const b = right.split("/");
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const order = compareCodePoints(a[index], b[index]);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

let lastTime = 0;

/** Seconds since the epoch. Each call returns a later time, so files written together keep their order. */
function nextTime(): number {
  lastTime = Math.max(Date.now() / 1000, lastTime + 1e-6);
  return lastTime;
}

export class MaterialTree {
  private readonly top = new DirectoryNode();
  /** The saved files, as they were when the tree was loaded or last committed. */
  private saved = new Map<string, FileNode>();

  static async load(directory: string): Promise<MaterialTree> {
    const tree = new MaterialTree();
    for (const file of (await listUserFiles(directory)) as StoredFile[]) {
      const node = new FileNode(file.blob, file.birthtime ?? file.mtime, file.mtime);
      tree.makeDirectories(parentPath(file.path)).children.set(baseName(file.path), node);
      tree.saved.set(file.path, node);
    }
    return tree;
  }

  private find(path: string): DirectoryNode | FileNode | undefined {
    let node: DirectoryNode | FileNode | undefined = this.top;
    if (path === "") return node;
    for (const name of path.split("/")) {
      if (!(node instanceof DirectoryNode)) return undefined;
      node = node.children.get(name);
    }
    return node;
  }

  /** `mkdir(parents=True, exist_ok=True)`. */
  private makeDirectories(path: string): DirectoryNode {
    let node = this.top;
    if (path === "") return node;
    const names = path.split("/");
    for (const [index, name] of names.entries()) {
      let child = node.children.get(name);
      if (child instanceof FileNode) {
        if (index === names.length - 1) throw new FileExistsError(17, "File exists", path);
        throw new NotADirectoryError(20, "Not a directory", path);
      }
      if (child === undefined) {
        child = new DirectoryNode();
        node.children.set(name, child);
      }
      node = child;
    }
    return node;
  }

  mkdir(path: string): void {
    this.makeDirectories(path);
  }

  exists(path: string): boolean {
    return this.find(path) !== undefined;
  }

  isFile(path: string): boolean {
    return this.find(path) instanceof FileNode;
  }

  isDir(path: string): boolean {
    return this.find(path) instanceof DirectoryNode;
  }

  private file(path: string): FileNode {
    const node = this.find(path);
    if (node === undefined) throw new FileNotFoundError(2, "No such file or directory", path);
    if (node instanceof DirectoryNode) throw new IsADirectoryError(21, "Is a directory", path);
    return node;
  }

  size(path: string): number {
    return this.file(path).size;
  }

  mtime(path: string): number {
    return this.file(path).mtime;
  }

  async read(path: string): Promise<Bytes> {
    const { data } = this.file(path);
    if (!(data instanceof Blob)) return data;
    try {
      return new Uint8Array(await data.arrayBuffer());
    } catch (error) {
      // A failed disk read is an `OSError` upstream.
      throw new OSError(`Cannot read ${path}`, { cause: error });
    }
  }

  write(path: string, data: string | Bytes): void {
    const parent = this.find(parentPath(path));
    if (parent === undefined) throw new FileNotFoundError(2, "No such file or directory", path);
    if (parent instanceof FileNode) throw new NotADirectoryError(20, "Not a directory", path);
    const current = parent.children.get(baseName(path));
    if (current instanceof DirectoryNode) throw new IsADirectoryError(21, "Is a directory", path);
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const time = nextTime();
    parent.children.set(baseName(path), new FileNode(bytes, current?.birthtime ?? time, time));
  }

  /** `shutil.rmtree` or `unlink`. */
  remove(path: string): void {
    if (path === "" || this.find(path) === undefined) {
      throw new FileNotFoundError(2, "No such file or directory", path);
    }
    (this.find(parentPath(path)) as DirectoryNode).children.delete(baseName(path));
  }

  /** Sorted names of the entries of a directory. The order of a real directory is not defined. */
  children(directory: string): string[] {
    const node = this.find(directory);
    return node instanceof DirectoryNode ? [...node.children.keys()].sort(compareCodePoints) : [];
  }

  /** Every file below a directory, in the order of `sorted(directory.rglob("*"))`. */
  files(directory: string): string[] {
    const found: string[] = [];
    const visit = (path: string, node: DirectoryNode) => {
      for (const [name, child] of node.children) {
        if (child instanceof DirectoryNode) visit(joinPath(path, name), child);
        else found.push(joinPath(path, name));
      }
    };
    const start = this.find(directory);
    if (start instanceof DirectoryNode) visit(directory, start);
    return found.sort(comparePaths);
  }

  /** The time when the last entry was added to a directory, like its `st_mtime` upstream. */
  directoryTime(directory: string): number {
    const created = (node: DirectoryNode | FileNode): number =>
      node instanceof FileNode ? node.birthtime : Math.min(...[...node.children.values()].map(created));
    const node = this.find(directory);
    if (!(node instanceof DirectoryNode)) return 0;
    const times = [...node.children.values()].map(created).filter(Number.isFinite);
    return times.length === 0 ? 0 : Math.max(...times);
  }

  /** Save every change in one transaction. If it fails, the saved files stay as they were. */
  async commit(): Promise<void> {
    const current = new Map(this.files("").map((path) => [path, this.file(path)]));
    const removed = [...this.saved.keys()].filter((path) => !current.has(path));
    const written = [...current].filter(([path, node]) => this.saved.get(path) !== node);
    if (removed.length > 0 || written.length > 0) {
      await changeUserFiles(async (files, tx) => {
        for (const path of removed) await files.remove(path);
        for (const [path, node] of written) {
          await files.write(path, node.data, node.mtime);
          const stored = (await files.get(path))!;
          await tx.put("user_files", { ...stored, birthtime: node.birthtime } satisfies StoredFile);
        }
      });
    }
    this.saved = current;
  }
}
