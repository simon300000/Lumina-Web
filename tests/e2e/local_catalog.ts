// SPDX-License-Identifier: AGPL-3.0-only
// Empty public catalogs on this machine. Listing the saved materials looks up the public material catalog, like
// upstream (`list_saved_stage_a_material_archives` → `_apply_official_registry_metadata`). Tests that save materials
// and open the app select this mirror, so that the page only reaches servers of this machine.
import { type Page, apiJson } from "./fixtures";
import { Mirror, publish } from "./registry_mirror";

interface Proxy {
  allowedPorts: Set<number>;
}

/** Start an empty mirror, let the page reach it, and select it as the resource source. Returns the cleanup. */
export async function useLocalCatalog(page: Page, localProxy: Proxy): Promise<() => Promise<void>> {
  const mirror = new Mirror();
  publish(mirror, [], []);
  await mirror.start();
  localProxy.allowedPorts.add(mirror.port);
  await apiJson(page, "PUT", "/api/resources/source", { mode: "mirror", mirror_url: mirror.url() });
  return async () => {
    localProxy.allowedPorts.delete(mirror.port);
    await mirror.stop();
  };
}
