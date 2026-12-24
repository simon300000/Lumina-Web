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
import { changeUserFiles, nextDirectoryTime, readUserDirectory } from "../../engine/user_files";
import { compareCodePoints } from "./python_support";

type Bytes = Uint8Array<ArrayBuffer>;

/** The list of a project's materials. `load()` reads it at once, because names are resolved without waiting. */
export const PROJECT_MATERIALS_INDEX = "project_materials_index.json";

class FileNode {
  constructor(
    readonly data: Blob | Bytes,
    readonly mtime: number,
  ) {}

  get size(): number {
    return this.data instanceof Blob ? this.data.size : this.data.length;
  }
}

class DirectoryNode {
  readonly children = new Map<string, DirectoryNode | FileNode>();
  /** Its modification time. It changes when an entry is added or removed, but not when a file is overwritten. */
  time = nextDirectoryTime();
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

/** The current time for a file. Each call returns a later time, so a changed file never keeps its time. */
function nextTime(): number {
  lastTime = Math.max(Date.now() / 1000, lastTime + 1e-6);
  return lastTime;
}

async function readBlob(blob: Blob, path: string): Promise<Bytes> {
  try {
    return new Uint8Array(await blob.arrayBuffer());
  } catch (error) {
    // A failed disk read is an `OSError` upstream.
    throw new OSError(`Cannot read ${path}`, { cause: error });
  }
}

export class MaterialTree {
  private readonly top = new DirectoryNode();
  /** The saved files, as they were when the tree was loaded or last committed. */
  private saved = new Map<string, FileNode>();
  private savedTimes = new Map<string, number>();

  static async load(directory: string): Promise<MaterialTree> {
    const tree = new MaterialTree();
    const { files, directoryTimes } = await readUserDirectory(directory);
    for (const file of files) {
      const data = baseName(file.path) === PROJECT_MATERIALS_INDEX ? await readBlob(file.blob, file.path) : file.blob;
      const node = new FileNode(data, file.mtime);
      tree.makeDirectories(parentPath(file.path)).children.set(baseName(file.path), node);
      tree.saved.set(file.path, node);
    }
    for (const [path, time] of directoryTimes) tree.setDirectoryTime(path, time);
    tree.savedTimes = tree.directoryTimes();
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
        node.time = child.time;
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
    return data instanceof Blob ? readBlob(data, path) : data;
  }

  /** The contents of a file that is already in memory: a new file, or `PROJECT_MATERIALS_INDEX`. */
  readLoaded(path: string): Bytes {
    const { data } = this.file(path);
    if (data instanceof Blob) throw new OSError(`${path} is not in memory`);
    return data;
  }

  write(path: string, data: string | Bytes, mtime = nextTime()): void {
    const parent = this.find(parentPath(path));
    if (parent === undefined) throw new FileNotFoundError(2, "No such file or directory", path);
    if (parent instanceof FileNode) throw new NotADirectoryError(20, "Not a directory", path);
    const current = parent.children.get(baseName(path));
    if (current instanceof DirectoryNode) throw new IsADirectoryError(21, "Is a directory", path);
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    parent.children.set(baseName(path), new FileNode(bytes, mtime));
    if (current === undefined) parent.time = nextDirectoryTime();
  }

  /** `shutil.rmtree` or `unlink`. */
  remove(path: string): void {
    if (path === "" || this.find(path) === undefined) {
      throw new FileNotFoundError(2, "No such file or directory", path);
    }
    const parent = this.directory(parentPath(path));
    parent.children.delete(baseName(path));
    parent.time = nextDirectoryTime();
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

  private directory(path: string): DirectoryNode {
    const node = this.find(path);
    if (node === undefined) throw new FileNotFoundError(2, "No such file or directory", path);
    if (node instanceof FileNode) throw new NotADirectoryError(20, "Not a directory", path);
    return node;
  }

  /** The `st_mtime` of a directory, in seconds. */
  directoryTime(path: string): number {
    return this.directory(path).time;
  }

  /** Like `shutil.copystat`. Later changes update the time again. */
  setDirectoryTime(path: string, time: number): void {
    this.directory(path).time = time;
  }

  /** The times of all directories with files. The library does not keep empty directories. */
  private directoryTimes(): Map<string, number> {
    const times = new Map<string, number>();
    for (const file of this.files("")) {
      for (let path = parentPath(file); path !== "" && !times.has(path); path = parentPath(path)) {
        times.set(path, this.directoryTime(path));
      }
    }
    return times;
  }

  /**
   * Save every change in one transaction. If it fails, the saved files and directory times stay as they were.
   * The directory times are those of the changes to this tree, in their order, and not the time of the commit.
   */
  async commit(): Promise<void> {
    const current = new Map(this.files("").map((path) => [path, this.file(path)]));
    const times = this.directoryTimes();
    const removed = [...this.saved.keys()].filter((path) => !current.has(path));
    const written = [...current].filter(([path, node]) => this.saved.get(path) !== node);
    const changedTimes = [...times].filter(([path, time]) => this.savedTimes.get(path) !== time);
    if (removed.length > 0 || written.length > 0 || changedTimes.length > 0) {
      await changeUserFiles(async (files) => {
        for (const path of removed) await files.remove(path);
        for (const [path, node] of written) await files.write(path, node.data, node.mtime);
        for (const [path, time] of changedTimes) await files.setDirectoryTime(path, time);
      });
    }
    this.saved = current;
    this.savedTimes = times;
  }
}

/** `shutil.copytree(source, destination)`. It keeps the times of files and directories, but no empty directories. */
export async function copyTree(
  sourceTree: MaterialTree,
  source: string,
  targetTree: MaterialTree,
  destination: string,
): Promise<void> {
  if (!sourceTree.exists(source)) throw new FileNotFoundError(2, "No such file or directory", source);
  if (!sourceTree.isDir(source)) throw new NotADirectoryError(20, "Not a directory", source);
  targetTree.mkdir(destination);
  const directories = new Set([source]);
  for (const file of sourceTree.files(source)) {
    const target = joinPath(destination, relativeTo(file, source)!);
    targetTree.mkdir(parentPath(target));
    targetTree.write(target, await sourceTree.read(file), sourceTree.mtime(file));
    for (let path = parentPath(file); !directories.has(path); path = parentPath(path)) directories.add(path);
  }
  for (const path of directories) {
    targetTree.setDirectoryTime(joinPath(destination, relativeTo(path, source)!), sourceTree.directoryTime(path));
  }
}
