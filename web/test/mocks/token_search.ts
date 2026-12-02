// SPDX-License-Identifier: AGPL-3.0-only
// Searches text for a secret, also in encoded forms. It does not use the code that hides the secret.

/**
 * The forms in which `text` contains `secret`: as it is, URL-encoded or in JSON (both keep letters and digits,
 * so `secret` may only have these), Base64 at any position, with or without other data, and hexadecimal.
 */
export function findSecret(text: string, secret: string): string[] {
  if (!/^[A-Za-z0-9]{16,}$/.test(secret)) throw new Error("Use a longer secret of letters and digits");
  const found: string[] = [];
  const all = (data: string) => data.toLowerCase().includes(secret.toLowerCase());
  if (all(text)) found.push("text");
  if (text.toLowerCase().includes(Buffer.from(secret).toString("hex"))) found.push("hex");
  for (const [run] of text.replaceAll("%2B", "+").replaceAll("%2F", "/").matchAll(/[A-Za-z0-9+/_-]{20,}/g)) {
    for (let start = 0; start < 4; start += 1) {
      if (all(Buffer.from(run.slice(start), "base64").toString("latin1"))) found.push("base64");
    }
  }
  return [...new Set(found)];
}

/** `token` in the forms that a server could repeat, with the names of the headers that contain it. */
export function encodedForms(token: string): string[] {
  const values = [token, `Bearer ${token}`, `Authorization: Bearer ${token}`, `X-CSRF-Token: ${token}`, `user:${token}`];
  return values.flatMap((value) => [
    value,
    encodeURIComponent(value),
    encodeURIComponent(value).replace(/%../g, (code) => code.toLowerCase()),
    new URLSearchParams({ value }).toString(),
    JSON.stringify(value),
    Buffer.from(value).toString("base64"),
    Buffer.from(value).toString("base64url"),
    encodeURIComponent(Buffer.from(value).toString("base64")),
  ]);
}
