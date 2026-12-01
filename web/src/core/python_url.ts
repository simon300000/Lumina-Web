// SPDX-License-Identifier: AGPL-3.0-only

/** `urllib.parse.urlsplit` and `quote` (CPython 3.12). JavaScript's `URL` accepts and changes other values. */
import { ValueError, reprString } from "../engine/errors";

export interface SplitResult {
  scheme: string;
  netloc: string;
  path: string;
  query: string;
  fragment: string;
  username: string | null;
  password: string | null;
  hostname: string | null;
  /** Like Python, reading an invalid port throws `ValueError`. */
  readonly port: number | null;
}

/** `str.partition`. */
function partition(text: string, separator: string): [string, string, string] {
  const index = text.indexOf(separator);
  return index < 0 ? [text, "", ""] : [text.slice(0, index), separator, text.slice(index + separator.length)];
}

function isIpv4(text: string): boolean {
  return /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(text) && text.split(".").every((part) => Number(part) < 256);
}

function isIpv6(text: string): boolean {
  const [address, percent, scope] = partition(text, "%");
  if (percent !== "" && (scope === "" || scope.includes("%"))) return false;
  return /^[0-9a-fA-F:.]+$/.test(address) && URL.canParse(`http://[${address}]/`);
}

function checkBracketedHost(hostname: string): void {
  if (hostname.startsWith("v")) {
    if (!/^v[a-fA-F0-9]+\.[^\n]+$/.test(hostname)) throw new ValueError("IPvFuture address is invalid");
  } else if (isIpv4(hostname)) {
    throw new ValueError("An IPv4 address cannot be in brackets");
  } else if (!isIpv6(hostname)) {
    throw new ValueError(`${reprString(hostname)} does not appear to be an IPv4 or IPv6 address`);
  }
}

function checkBracketedNetloc(netloc: string): void {
  const [before, , bracketed] = partition(netloc.slice(netloc.lastIndexOf("@") + 1), "[");
  if (netloc.slice(netloc.lastIndexOf("@") + 1).includes("[")) {
    if (before) throw new ValueError("Invalid IPv6 URL");
    const [hostname, , port] = partition(bracketed, "]");
    if (port && !port.startsWith(":")) throw new ValueError("Invalid IPv6 URL");
    checkBracketedHost(hostname);
  } else {
    checkBracketedHost(partition(before, ":")[0]);
  }
}

function checkNetloc(netloc: string): void {
  const name = netloc.replace(/[@:#?]/g, "");
  const normalized = name.normalize("NFKC");
  if (name !== normalized && /[/?#@:]/.test(normalized)) {
    throw new ValueError(`netloc '${netloc}' contains invalid characters under NFKC normalization`);
  }
}

export function urlsplit(value: string): SplitResult {
  // eslint-disable-next-line no-control-regex
  let url = value.replace(/^[\0- ]+/, "").replace(/[\t\r\n]/g, "");
  let scheme = "";
  let netloc = "";
  const prefix = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
  if (prefix) {
    scheme = prefix[1]!.toLowerCase();
    url = url.slice(prefix[0].length);
  }
  if (url.startsWith("//")) {
    const end = url.slice(2).search(/[/?#]/);
    netloc = end < 0 ? url.slice(2) : url.slice(2, end + 2);
    url = end < 0 ? "" : url.slice(end + 2);
    if (netloc.includes("[") !== netloc.includes("]")) throw new ValueError("Invalid IPv6 URL");
    if (netloc.includes("[")) checkBracketedNetloc(netloc);
  }
  const [beforeFragment, , fragment] = partition(url, "#");
  const [path, , query] = partition(beforeFragment, "?");
  checkNetloc(netloc);

  const at = netloc.lastIndexOf("@");
  const [username, colon, password] = partition(netloc.slice(0, Math.max(at, 0)), ":");
  const hostInfo = netloc.slice(at + 1);
  const [, bracket, bracketed] = partition(hostInfo, "[");
  let [host, , port] = partition(bracket ? bracketed : hostInfo, bracket ? "]" : ":");
  if (bracket) port = partition(port, ":")[2];
  // A zone name after "%" keeps its case.
  const [address, percent, zone] = partition(host, "%");
  host = address.toLowerCase() + percent + zone;
  return {
    scheme, netloc, path, query, fragment,
    username: at < 0 ? null : username,
    password: at < 0 || !colon ? null : password,
    hostname: host || null,
    get port() {
      if (!port) return null;
      if (!/^[0-9]+$/.test(port)) throw new ValueError(`Port could not be cast to integer value as ${reprString(port)}`);
      if (Number(port) > 65535) throw new ValueError("Port out of range 0-65535");
      return Number(port);
    },
  };
}

/** `urllib.parse.quote(text, safe="")`. */
export function quote(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}
