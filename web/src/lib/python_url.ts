// SPDX-License-Identifier: AGPL-3.0-only AND PSF-2.0
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers
// Combines core/python_url.ts of the registry branch (4d5679de, blob bb217784: urlparse, urljoin and unquote)
// with core/python_url.ts of the services branch (2ee6c343, blob ce004505: urlsplit and quote).
// Ported from urllib.parse and ipaddress in CPython 3.12.16 (PSF-2.0, web/licenses/CPython-3.12.16-LICENSE.txt).

/**
 * The functions of `urllib.parse` and the IP address check of `ipaddress` that upstream uses, as in CPython
 * 3.12.16. Do not use JavaScript's `URL` instead: it changes addresses, and accepts some that Python rejects.
 */
import { UnicodeEncodeError, ValueError } from "../engine/errors.ts";
import { pyLower, pyRepr } from "./py_builtins.ts";

export interface SplitResult {
  scheme: string;
  netloc: string;
  path: string;
  query: string;
  fragment: string;
  username: string | null;
  password: string | null;
  hostname: string | null;
  /** As in Python, an invalid port is only an error when it is read. */
  readonly port: number | null;
}

/** The path has no `params`, which follow ";" in the last part of the path for some schemes. */
export interface ParseResult extends SplitResult {
  params: string;
}

const USES_RELATIVE = new Set([
  "", "ftp", "http", "gopher", "nntp", "imap", "wais", "file", "https", "shttp", "mms", "prospero", "rtsp",
  "rtsps", "rtspu", "sftp", "svn", "svn+ssh", "ws", "wss",
]);
const USES_NETLOC = new Set([
  "", "ftp", "http", "gopher", "nntp", "telnet", "imap", "wais", "file", "mms", "https", "shttp", "snews",
  "prospero", "rtsp", "rtsps", "rtspu", "rsync", "svn", "svn+ssh", "sftp", "nfs", "git", "git+ssh", "ws", "wss",
  "itms-services",
]);
const USES_PARAMS = new Set([
  "", "ftp", "hdl", "prospero", "http", "imap", "https", "shttp", "rtsp", "rtsps", "rtspu", "sip", "sips",
  "mms", "sftp", "tel",
]);

/** `str.partition()`. */
function partition(text: string, separator: string): [before: string, found: boolean, after: string] {
  const at = text.indexOf(separator);
  return at < 0 ? [text, false, ""] : [text.slice(0, at), true, text.slice(at + separator.length)];
}

function isIpv4(text: string): boolean {
  const parts = text.split(".");
  return parts.length === 4 && parts.every((part) => /^(?:0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255);
}

/** `ipaddress.IPv6Address`. */
function isIpv6(text: string): boolean {
  const [address, hasScope, scope] = partition(text, "%");
  if (hasScope && (scope === "" || scope.includes("%"))) return false;
  const parts = address.split(":");
  if (parts.length < 3) return false;
  if (parts.at(-1)!.includes(".")) {
    if (!isIpv4(parts.pop()!)) return false;
    parts.push("0", "0");
  }
  if (parts.length > 9) return false;
  const empty = parts.flatMap((part, index) => (part === "" && index > 0 && index < parts.length - 1 ? [index] : []));
  if (empty.length > 1) return false;
  if (empty.length === 0) return parts.length === 8 && parts.every((part) => /^[0-9a-fA-F]{1,4}$/.test(part));
  let before = empty[0]!;
  let after = parts.length - before - 1;
  // An empty part at the start or end is only allowed as part of "::".
  if (parts[0] === "" && --before > 0) return false;
  if (parts.at(-1) === "" && --after > 0) return false;
  return before + after < 8 && parts.every((part) => part === "" || /^[0-9a-fA-F]{1,4}$/.test(part));
}

function checkBracketedNetloc(netloc: string): void {
  const hostAndPort = netloc.slice(netloc.lastIndexOf("@") + 1);
  const [before, open, bracketed] = partition(hostAndPort, "[");
  let host: string;
  if (open) {
    if (before) throw new ValueError("Invalid IPv6 URL");
    const [name, , port] = partition(bracketed, "]");
    if (port && !port.startsWith(":")) throw new ValueError("Invalid IPv6 URL");
    host = name;
  } else {
    [host] = partition(hostAndPort, ":");
  }
  if (host.startsWith("v")) {
    if (!/^v[a-fA-F0-9]+\.[^\n]+$/.test(host)) throw new ValueError("IPvFuture address is invalid");
  } else if (isIpv4(host)) {
    throw new ValueError("An IPv4 address cannot be in brackets");
  } else if (!isIpv6(host)) {
    throw new ValueError(`${pyRepr(host)} does not appear to be an IPv4 or IPv6 address`);
  }
}

/** Characters such as U+2100 become more than one character, which can include a delimiter. */
function checkNetloc(netloc: string): void {
  const name = netloc.replace(/[@:#?]/g, "");
  const normalized = name.normalize("NFKC");
  if (name !== normalized && /[/?#@:]/.test(normalized)) {
    throw new ValueError(`netloc '${netloc}' contains invalid characters under NFKC normalization`);
  }
}

/** The values that Python calculates from `netloc`. Do not copy them with `...`, which would read `port`. */
function withNetloc<T extends Parts>(parts: T): T & SplitResult {
  const { netloc } = parts;
  const at = netloc.lastIndexOf("@");
  const [username, hasPassword, password] = partition(netloc.slice(0, Math.max(at, 0)), ":");
  const hostInfo = netloc.slice(at + 1);
  const [, bracket, bracketed] = partition(hostInfo, "[");
  const [host, , rest] = partition(bracket ? bracketed : hostInfo, bracket ? "]" : ":");
  const port = bracket ? partition(rest, ":")[2] : rest;
  // A zone name after "%" keeps its case.
  const [address, percent, zone] = partition(host, "%");
  return {
    ...parts,
    username: at < 0 ? null : username,
    password: at >= 0 && hasPassword ? password : null,
    hostname: host === "" ? null : pyLower(address) + (percent ? "%" : "") + zone,
    get port() {
      if (port === "") return null;
      if (!/^[0-9]+$/.test(port)) throw new ValueError(`Port could not be cast to integer value as ${pyRepr(port)}`);
      if (Number(port) > 65535) throw new ValueError("Port out of range 0-65535");
      return Number(port);
    },
  };
}

type Parts = Pick<SplitResult, "scheme" | "netloc" | "path" | "query" | "fragment">;

function splitParts(value: string, defaultScheme: string): Parts {
  // eslint-disable-next-line no-control-regex
  let rest = value.replace(/^[\0-\x20]+/, "").replace(/[\t\r\n]/g, "");
  let scheme = defaultScheme;
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(rest);
  if (match) {
    scheme = match[1]!.toLowerCase();
    rest = rest.slice(match[0].length);
  }
  let netloc = "";
  if (rest.startsWith("//")) {
    netloc = /^[^/?#]*/.exec(rest.slice(2))![0];
    rest = rest.slice(2 + netloc.length);
    if (netloc.includes("[") !== netloc.includes("]")) throw new ValueError("Invalid IPv6 URL");
    if (netloc.includes("[")) checkBracketedNetloc(netloc);
  }
  const [beforeFragment, , fragment] = partition(rest, "#");
  const [path, , query] = partition(beforeFragment, "?");
  checkNetloc(netloc);
  return { scheme, netloc, path, query, fragment };
}

type PartsWithParams = Parts & { params: string };

function parseParts(value: string, defaultScheme = ""): PartsWithParams {
  const parts = splitParts(value, defaultScheme);
  const at = USES_PARAMS.has(parts.scheme) ? parts.path.indexOf(";", parts.path.lastIndexOf("/") + 1) : -1;
  return at < 0
    ? { ...parts, params: "" }
    : { ...parts, path: parts.path.slice(0, at), params: parts.path.slice(at + 1) };
}

/** `urllib.parse.urlsplit(url)`. */
export function urlsplit(url: string): SplitResult {
  return withNetloc(splitParts(url, ""));
}

/** `urllib.parse.urlparse(url)`. */
export function urlparse(url: string): ParseResult {
  return withNetloc(parseParts(url));
}

function unparse({ scheme, netloc, path, params, query, fragment }: PartsWithParams): string {
  let url = params ? `${path};${params}` : path;
  if (netloc) url = `//${netloc}${url && !url.startsWith("/") ? "/" : ""}${url}`;
  else if (url.startsWith("//") || (scheme && USES_NETLOC.has(scheme) && (!url || url.startsWith("/")))) url = `//${url}`;
  if (scheme) url = `${scheme}:${url}`;
  if (query) url += `?${query}`;
  if (fragment) url += `#${fragment}`;
  return url;
}

/** `urllib.parse.urljoin(base, url)`. */
export function urljoin(base: string, url: string): string {
  if (!base || !url) return base || url;
  const from = parseParts(base);
  const to = parseParts(url, from.scheme);
  if (to.scheme !== from.scheme || !USES_RELATIVE.has(to.scheme)) return url;
  if (USES_NETLOC.has(to.scheme)) {
    if (to.netloc) return unparse(to);
    to.netloc = from.netloc;
  }
  if (!to.path && !to.params) {
    return unparse({ ...to, path: from.path, params: from.params, query: to.query || from.query });
  }
  let segments = to.path.split("/");
  if (!to.path.startsWith("/")) {
    const parents = from.path.split("/");
    if (parents.at(-1) !== "") parents.pop();
    segments = [...parents, ...segments];
    segments = [segments[0]!, ...segments.slice(1, -1).filter(Boolean), ...segments.slice(1).slice(-1)];
  }
  const resolved: string[] = [];
  for (const segment of segments) {
    if (segment === "..") resolved.pop();
    else if (segment !== ".") resolved.push(segment);
  }
  if (segments.at(-1) === "." || segments.at(-1) === "..") resolved.push("");
  return unparse({ ...to, path: resolved.join("/") || "/" });
}

/** `urllib.parse.quote(text, safe)`. As in Python, "/" is kept unless `safe` is "". */
export function quote(text: string, safe: "" | "/" = "/"): string {
  const points = Array.from(text);
  const start = points.findIndex((char) => /^[\ud800-\udfff]$/.test(char));
  if (start >= 0) {
    let end = start + 1;
    while (end < points.length && /^[\ud800-\udfff]$/.test(points[end]!)) end += 1;
    throw new UnicodeEncodeError("utf-8", text, start, end, "surrogates not allowed");
  }
  const quoted = encodeURIComponent(text)
    .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return safe === "/" ? quoted.replaceAll("%2F", "/") : quoted;
}

/** `urllib.parse.unquote(text)`. Invalid UTF-8 becomes U+FFFD. */
export function unquote(text: string): string {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\0-\x7f]+/g, (ascii) => {
    if (!ascii.includes("%")) return ascii;
    const bytes: number[] = [];
    for (let at = 0; at < ascii.length; at += 1) {
      const hex = ascii[at] === "%" ? /^[0-9A-Fa-f]{2}/.exec(ascii.slice(at + 1, at + 3)) : null;
      bytes.push(hex ? Number.parseInt(hex[0], 16) : ascii.charCodeAt(at));
      if (hex) at += 2;
    }
    return decoder.decode(new Uint8Array(bytes));
  });
}
