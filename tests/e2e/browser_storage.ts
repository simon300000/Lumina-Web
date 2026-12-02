// SPDX-License-Identifier: AGPL-3.0-only
// Reads everything that the page and its Workers saved in the browser, for tests that search for a secret.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ZipReader } from "../../web/src/lib/zip";
import { E2E_DIST, type Page, expect } from "./fixtures";

/** A name and contents. Binary contents have one character for each byte. */
export type StoredItem = [name: string, contents: string];

const ZIP = Buffer.from("PK\x03\x04", "latin1");

/** A file and, for a ZIP file, its entries. ZIP files inside are unpacked as well. */
export function unpack(name: string, data: Buffer): StoredItem[] {
  const items: StoredItem[] = [[name, data.toString("latin1")]];
  if (!data.subarray(0, 4).equals(ZIP)) return items;
  const zip = new ZipReader(data);
  for (const entry of zip.entries) {
    items.push([`${name} entry`, entry.name], ...unpack(`${name}/${entry.name}`, Buffer.from(zip.read(entry))));
  }
  return items;
}

/**
 * All IndexedDB databases (keys and values), OPFS files, localStorage, sessionStorage, Cache Storage and cookies
 * of the browser context, and the page's address, history state and name. Cached app files are compared
 * with the files of the site instead of being returned. Not included: the HTTP cache and compression other than ZIP.
 */
export async function readBrowserStorage(page: Page): Promise<StoredItem[]> {
  const { texts, files, appFiles } = await page.evaluate(async () => {
    const texts: [string, string][] = [
      ["address", location.href], ["history state", JSON.stringify(history.state)], ["window name", window.name],
      ["document cookies", document.cookie],
    ];
    const files: [string, string][] = [];
    const appFiles: [string, string][] = [];
    for (const [name, storage] of [["localStorage", localStorage], ["sessionStorage", sessionStorage]] as const) {
      for (const [key, value] of Object.entries(storage)) texts.push([`${name} key`, key], [`${name}/${key}`, value as string]);
    }
    const addBytes = async (name: string, blob: Blob) => {
      const reader = new FileReader();
      await new Promise((resolve, reject) => {
        reader.onload = resolve;
        reader.onerror = () => reject(reader.error!);
        reader.readAsDataURL(blob);
      });
      const url = reader.result as string;
      files.push([name, url.slice(url.indexOf(",") + 1)]);
    };
    const addValue = async (name: string, value: unknown): Promise<void> => {
      if (value instanceof Blob) {
        texts.push([`${name} type`, `${value.type} ${value instanceof File ? value.name : ""}`]);
        await addBytes(name, value);
      } else if (value instanceof ArrayBuffer) await addBytes(name, new Blob([value]));
      else if (ArrayBuffer.isView(value)) await addBytes(name, new Blob([value as Uint8Array<ArrayBuffer>]));
      else if (value instanceof Map) await addValue(name, [...value]);
      else if (value instanceof Set) await addValue(name, [...value]);
      else if (value !== null && typeof value === "object" && !(value instanceof Date)) {
        for (const [key, item] of Object.entries(value)) {
          if (!Array.isArray(value)) texts.push([`${name} field`, key]);
          await addValue(name, item);
        }
      } else texts.push([name, String(value)]);
    };
    const result = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error!);
    });
    for (const { name } of await indexedDB.databases()) {
      const database = await result(indexedDB.open(name!));
      texts.push(["database", name!]);
      for (const store of database.objectStoreNames) {
        const objects = database.transaction(store).objectStore(store);
        const [keys, rows] = await Promise.all([result(objects.getAllKeys()), result(objects.getAll())]);
        texts.push(["store", `${name!}/${store}`]);
        for (const [index, row] of (rows as unknown[]).entries()) {
          await addValue(`${name!}/${store} key`, keys[index]);
          await addValue(`${name!}/${store}`, row);
        }
      }
      database.close();
    }
    const readDirectory = async (directory: FileSystemDirectoryHandle, path: string): Promise<void> => {
      for await (const [name, handle] of directory as unknown as AsyncIterable<[string, FileSystemHandle]>) {
        texts.push(["OPFS name", path + name]);
        if (handle.kind === "directory") await readDirectory(handle as FileSystemDirectoryHandle, `${path}${name}/`);
        else await addBytes(`OPFS/${path}${name}`, await (handle as FileSystemFileHandle).getFile());
      }
    };
    await readDirectory(await navigator.storage.getDirectory(), "");
    for (const name of await caches.keys()) {
      texts.push(["cache", name]);
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        const response = (await cache.match(request))!;
        texts.push([`cache ${name}`, [request.url, ...[...request.headers, ...response.headers].flat()].join("\n")]);
        const digest = await crypto.subtle.digest("SHA-256", await response.arrayBuffer());
        appFiles.push([new URL(request.url).pathname, Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0")).join("")]);
      }
    }
    return { texts, files, appFiles };
  });
  for (const [path, digest] of appFiles) {
    const file = readFileSync(join(E2E_DIST, path === "/" ? "index.html" : decodeURIComponent(path)));
    expect(digest, `cached ${path}`).toBe(createHash("sha256").update(file).digest("hex"));
  }
  // This also has cookies that scripts cannot read, and cookies of other sites.
  const cookies = await page.context().cookies();
  return [
    ...texts, ...files.flatMap(([name, base64]) => unpack(name, Buffer.from(base64, "base64"))),
    ["all cookies", JSON.stringify(cookies)], ["cached app files", appFiles.map(([path]) => path).join("\n")],
  ];
}
