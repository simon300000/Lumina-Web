// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * `hostname` and `port` of `urllib.parse.urlsplit` (CPython 3.12) for a netloc, until `lib/python_url.ts`
 * provides `urlsplit`. Replace this file with that function when it lands.
 */
import { ValueError } from "../engine/errors";
import { type ParsedUrl, urlparse } from "./python_url";

export interface SplitResult extends ParsedUrl {
  hostname: string | null;
  /** Throws like `SplitResult.port`. */
  readonly port: number | null;
}

/** `urlsplit(url)`. The path keeps `;params`. */
export function urlsplit(url: string): SplitResult {
  const parsed = urlparse(url);
  const path = parsed.params ? `${parsed.path};${parsed.params}` : parsed.path;
  const hostinfo = parsed.netloc.slice(parsed.netloc.lastIndexOf("@") + 1);
  let host: string;
  let port: string;
  if (hostinfo.includes("[")) {
    const bracketed = hostinfo.slice(hostinfo.indexOf("[") + 1);
    const close = bracketed.indexOf("]");
    host = close < 0 ? bracketed : bracketed.slice(0, close);
    const rest = close < 0 ? "" : bracketed.slice(close + 1);
    const colon = rest.indexOf(":");
    port = colon < 0 ? "" : rest.slice(colon + 1);
  } else {
    const colon = hostinfo.indexOf(":");
    host = colon < 0 ? hostinfo : hostinfo.slice(0, colon);
    port = colon < 0 ? "" : hostinfo.slice(colon + 1);
  }
  return {
    ...parsed,
    path,
    hostname: host === "" ? null : host.toLowerCase(),
    get port(): number | null {
      if (port === "") return null;
      if (!/^[0-9]+$/.test(port)) throw new ValueError(`Port could not be cast to integer value as '${port}'`);
      const value = Number(port);
      if (value > 65535) throw new ValueError("Port out of range 0-65535");
      return value;
    },
  };
}
