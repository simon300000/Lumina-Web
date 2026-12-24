// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/public_resources.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Source defaults use public snapshots. A browser has no environment variables, so every `os.environ.get`
 * of upstream is the unset case: `LUMINA_PUBLIC_CATALOG_URL`, `LUMINA_MATERIAL_REGISTRY_URL`,
 * `LUMINA_LUT_REGISTRY_URL` and the `*_TOKEN` variables never exist. The only addresses that can be selected are the
 * GitHub snapshot (default and `github`) and the user's mirror, and both are static catalogs, so
 * `registry_read_token` is always empty. The hosted-registry constants stay for `registry_transport`.
 */
import { effectivePreferences } from "./resource_sources";

export const PUBLIC_REGISTRY_URL = "https://materials.luminastudio.com.cn/api/material-registry/v1";
export const PUBLIC_REGISTRY_FALLBACK_URL = "https://dan5.shmx.top/api/material-registry/v1";
export const PUBLIC_CHANNELS = ["official", "community"] as const;
export const GITHUB_CATALOG_URL = "https://lumina-layer-studio.github.io/Lumina-materials/public/v1";
/** The earlier address. It still works as a mirror, but its contents are not updated. */
export const LEGACY_GITHUB_CATALOG_URL =
  "https://raw.githubusercontent.com/lumina-layer-studio/Lumina-materials/master/public/v1";

const rstripSlash = (value: string) => value.replace(/\/+$/, "");

/** Allow a static mirror, including the local acceptance fixture. Unset variable: the GitHub snapshot. */
export function publicCatalogUrl(): string {
  return rstripSlash(GITHUB_CATALOG_URL.trim());
}

/** Distribution can opt in to a mirror for the signed Workshop catalog. Not set in a browser. */
export function workshopMirrorUrl(): string {
  return "";
}

export async function isStaticCatalog(url: string): Promise<boolean> {
  const preferences = await effectivePreferences();
  return Boolean(url) && [
    publicCatalogUrl(), GITHUB_CATALOG_URL, LEGACY_GITHUB_CATALOG_URL, preferences.mirror_url,
  ].includes(rstripSlash(url));
}

export async function resourceProvider(family: string): Promise<"github" | "registry" | "disabled"> {
  const url = family === "LUT" ? await lutRegistryUrl() : await materialRegistryUrl();
  return (await isStaticCatalog(url)) ? "github" : url ? "registry" : "disabled";
}

/** An explicitly empty URL disables public resources. */
export function materialRegistryUrl(): Promise<string> {
  return selectedUrl("MATERIAL");
}

export function lutRegistryUrl(): Promise<string> {
  return selectedUrl("LUT");
}

export function defaultRegistryUrl(_family: string): string {
  return rstripSlash(publicCatalogUrl().trim());
}

async function selectedUrl(family: string): Promise<string> {
  const preferences = await effectivePreferences();
  if (preferences.mode === "github") return GITHUB_CATALOG_URL;
  if (preferences.mode === "mirror") return preferences.mirror_url;
  return defaultRegistryUrl(family);
}

/** Read credentials belong only to an explicitly configured source; a static catalog never has one. */
export function registryReadToken(_family: string, _source?: string): string {
  return "";
}
