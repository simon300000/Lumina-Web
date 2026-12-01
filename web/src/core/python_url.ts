// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/** `urllib.parse` of CPython 3.12, for the URLs of public catalogs and packages. */
import { ValueError } from "../engine/errors";

export interface ParsedUrl {
  scheme: string;
  netloc: string;
  path: string;
  params: string;
  query: string;
  fragment: string;
  username: string | null;
  password: string | null;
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

function partition(text: string, separator: string): [before: string, found: boolean, after: string] {
  const at = text.indexOf(separator);
  return at < 0 ? [text, false, ""] : [text.slice(0, at), true, text.slice(at + separator.length)];
}

function checkBracketedHost(netloc: string): void {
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
    if (!/^v[a-fA-F0-9]+\..+$/.test(host)) throw new ValueError("IPvFuture address is invalid");
  } else if (/^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!$)|$)){4}$/.test(host)) {
    throw new ValueError("An IPv4 address cannot be in brackets");
  } else if (!URL.canParse(`http://[${partition(host, "%")[0]}]/`)) {
    throw new ValueError(`'${host}' does not appear to be an IPv4 or IPv6 address`);
  }
}

/** `urlparse(url, scheme)` */
export function urlparse(url: string, scheme = ""): ParsedUrl {
  // eslint-disable-next-line no-control-regex
  let rest = url.replace(/^[\0-\x20]+/, "").replace(/[\t\r\n]/g, "");
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(rest);
  if (match) {
    scheme = match[1].toLowerCase();
    rest = rest.slice(match[0].length);
  }
  let netloc = "";
  if (rest.startsWith("//")) {
    netloc = /^[^/?#]*/.exec(rest.slice(2))![0];
    rest = rest.slice(2 + netloc.length);
    if (netloc.includes("[") !== netloc.includes("]")) throw new ValueError("Invalid IPv6 URL");
    if (netloc.includes("[")) checkBracketedHost(netloc);
  }
  let [path, , fragment] = partition(rest, "#");
  let query: string;
  [path, , query] = partition(path, "?");
  // Characters such as U+2100 become more than one character, which can include a delimiter.
  const name = netloc.replace(/[@:#?]/g, "");
  const normalized = name.normalize("NFKC");
  if (name !== normalized && /[/?#@:]/.test(normalized)) {
    throw new ValueError(`netloc '${netloc}' contains invalid characters under NFKC normalization`);
  }
  let params = "";
  if (USES_PARAMS.has(scheme)) {
    const at = path.indexOf(";", path.lastIndexOf("/") + 1);
    if (at >= 0) {
      params = path.slice(at + 1);
      path = path.slice(0, at);
    }
  }
  const at = netloc.lastIndexOf("@");
  const [username, hasPassword, password] = partition(netloc.slice(0, Math.max(0, at)), ":");
  return {
    scheme, netloc, path, params, query, fragment,
    username: at < 0 ? null : username,
    password: hasPassword ? password : null,
  };
}

/** `urlunparse(…)` */
function urlunparse({ scheme, netloc, path, params, query, fragment }: Omit<ParsedUrl, "username" | "password">): string {
  let url = params ? `${path};${params}` : path;
  if (netloc) url = `//${netloc}${url && !url.startsWith("/") ? "/" : ""}${url}`;
  else if (url.startsWith("//") || (scheme && USES_NETLOC.has(scheme) && (!url || url.startsWith("/")))) url = `//${url}`;
  if (scheme) url = `${scheme}:${url}`;
  if (query) url += `?${query}`;
  if (fragment) url += `#${fragment}`;
  return url;
}

/** `urljoin(base, url)` */
export function urljoin(base: string, url: string): string {
  if (!base || !url) return base || url;
  const from = urlparse(base);
  const to = urlparse(url, from.scheme);
  if (to.scheme !== from.scheme || !USES_RELATIVE.has(to.scheme)) return url;
  if (USES_NETLOC.has(to.scheme)) {
    if (to.netloc) return urlunparse(to);
    to.netloc = from.netloc;
  }
  if (!to.path && !to.params) {
    return urlunparse({ ...to, path: from.path, params: from.params, query: to.query || from.query });
  }
  let segments = to.path.split("/");
  if (!to.path.startsWith("/")) {
    const parents = from.path.split("/");
    if (parents.at(-1) !== "") parents.pop();
    segments = [...parents, ...segments];
    segments = [segments[0], ...segments.slice(1, -1).filter(Boolean), ...segments.slice(1).slice(-1)];
  }
  const resolved: string[] = [];
  for (const segment of segments) {
    if (segment === "..") resolved.pop();
    else if (segment !== ".") resolved.push(segment);
  }
  if ([".", ".."].includes(segments.at(-1)!)) resolved.push("");
  return urlunparse({ ...to, path: resolved.join("/") || "/" });
}

/** `unquote(text)`: invalid UTF-8 becomes U+FFFD. */
export function unquote(text: string): string {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\0-\x7f]+/g, (ascii) => {
    if (!ascii.includes("%")) return ascii;
    const bytes: number[] = [];
    for (let at = 0; at < ascii.length; at++) {
      const hex = ascii[at] === "%" ? /^[0-9A-Fa-f]{2}/.exec(ascii.slice(at + 1, at + 3)) : null;
      bytes.push(hex ? parseInt(hex[0], 16) : ascii.charCodeAt(at));
      if (hex) at += 2;
    }
    return decoder.decode(new Uint8Array(bytes));
  });
}
