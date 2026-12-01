// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/registry_transport.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Bounded failover for public material and LUT registry reads.
 *
 * Not ported, because it cannot run in a browser: `fallback_base` (needs `LUMINA_*_REGISTRY_FALLBACK_URL`, or the
 * hosted registry URL, which no browser setting can select), `_public_client` (there is no shared client with
 * cookies, auth or `If-None-Match`; every request is anonymous), and `fetch_catalog` for a live Registry (ETag,
 * paging, backup origin, tokens). The static branch of `fetch_catalog` is `public_catalog.fetchStaticCatalog`.
 */
import { RuntimeError, TimeoutError, ValueError, registerError } from "../engine/errors";
import {
  ConnectError, ConnectTimeout, HTTPStatusError, ReadError, ReadTimeout, RemoteProtocolError,
} from "./http_client";
import { urljoin } from "./python_url";
import { urlsplit } from "./url_netloc";

/** The configured service does not expose the requested catalog endpoint. */
export class RegistryCatalogNotFoundError extends RuntimeError {}
registerError("RegistryCatalogNotFoundError", RegistryCatalogNotFoundError);

type Origin = [scheme: string, hostname: string | null, port: number | null];

function origin(url: string): Origin {
  const parsed = urlsplit(url);
  return [parsed.scheme, parsed.hostname, parsed.port || (parsed.scheme === "https" ? 443 : 80)];
}

export function validBase(url: string): boolean {
  try {
    const parsed = urlsplit(url);
    origin(url);
    return Boolean(
      ["https", "http"].includes(parsed.scheme) &&
        parsed.hostname &&
        !parsed.username &&
        !parsed.password &&
        !parsed.query &&
        !parsed.fragment &&
        !parsed.path.split("/").some((part) => part === "." || part === "..") &&
        ![...url].some((char) => ["%", "\\", "\r", "\n"].includes(char)),
    );
  } catch (error) {
    if (error instanceof ValueError) return false;
    throw error;
  }
}

const sameOrigin = (a: string, b: string) => {
  const [x, y] = [origin(a), origin(b)];
  return x[0] === y[0] && x[1] === y[1] && x[2] === y[2];
};

/** Map only safe same-source package paths. */
export function mapPackageUrl(url: unknown, source: string, target: string): string {
  if (typeof url !== "string" || !url) throw new ValueError("Registry package URL must be a nonempty string");
  const resolved = urljoin(source.replace(/\/+$/, "") + "/", url);
  const split = urlsplit(resolved);
  const prefix = urlsplit(source).path.replace(/\/+$/, "") + "/";
  if (!validBase(resolved) || !sameOrigin(resolved, source) || !split.path.startsWith(prefix)) {
    throw new ValueError("Registry package URL is outside the trusted package path");
  }
  const relative = split.path.slice(prefix.length);
  if (!relative.startsWith("packages/") && !relative.startsWith("luts/packages/")) {
    throw new ValueError("Registry package URL is outside the trusted package path");
  }
  return target.replace(/\/+$/, "") + "/" + relative;
}

/** Interrupted transfers and 408/429/5xx are worth a retry. */
export function retryable(error: unknown): boolean {
  let interrupted = false;
  let cause: unknown = error;
  while (cause !== null && cause !== undefined) {
    if (cause instanceof HTTPStatusError) {
      const status = cause.response.status_code;
      return status === 408 || status === 429 || (status >= 500 && status <= 599);
    }
    if (
      cause instanceof TimeoutError ||
      cause instanceof ConnectError ||
      cause instanceof ConnectTimeout ||
      cause instanceof ReadTimeout ||
      cause instanceof ReadError ||
      cause instanceof RemoteProtocolError
    ) {
      interrupted = true;
    }
    cause = (cause as { cause?: unknown }).cause;
  }
  return interrupted;
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/**
 * Recover a transient read with at most one same-origin retry. (The backup origin of the live registry does not
 * exist in a browser, so `fallback` is always null.)
 */
export async function readWithFallback<T>(options: {
  primary: string;
  fallback: string | null;
  action: (base: string) => Promise<T>;
  retryPrimary?: boolean;
}): Promise<T> {
  const read = async (): Promise<T> => {
    try {
      return await options.action(options.primary);
    } catch (error) {
      if (error instanceof TimeoutError) throw new ReadTimeout(error.message, { cause: error });
      throw error;
    }
  };
  try {
    return await read();
  } catch (error) {
    if (!retryable(error)) throw error;
    if (!options.retryPrimary) throw error;
    // A rate limit or explicit Retry-After belongs to the caller's next refresh. Keep the total at two requests.
    if (error instanceof HTTPStatusError && (error.response.status_code === 429 || error.response.headers.has("retry-after"))) {
      throw error;
    }
    await sleep(250);
    return read();
  }
}
