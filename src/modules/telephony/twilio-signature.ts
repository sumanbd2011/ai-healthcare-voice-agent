import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Twilio request validation (https://www.twilio.com/docs/usage/security#validating-requests):
 *
 *   1. take the full URL Twilio requested, query string included, exactly as Twilio sent it;
 *   2. for a form POST, sort the parameters by name (case-sensitive) and append name + value
 *      of each to the URL, with no separators;
 *   3. HMAC-SHA1 of that string with the account's Auth Token, Base64-encoded;
 *   4. compare with the X-Twilio-Signature header.
 *
 * Documented example (token 12345): https://example.com/myapp.php?foo=1&bar=2 +
 * CallSid…To… → "L/OH5YylLD5NRKLltdqwSvS0BnU=" (tests/services/twilio-signature.test.ts).
 */

/** Form parameters in the order received. A name may repeat. */
export type FormParams = readonly (readonly [name: string, value: string])[];

/** application/x-www-form-urlencoded → name/value pairs (percent-decoding, "+" = space). */
export function parseFormParams(body: Buffer | string): FormParams {
  return [...new URLSearchParams(typeof body === "string" ? body : body.toString("utf8"))];
}

/** The string Twilio signs. Repeated names: values de-duplicated and sorted (as twilio-node does). */
export function twilioSigningString(url: string, params: FormParams): string {
  const byName = new Map<string, Set<string>>();
  for (const [name, value] of params) {
    let values = byName.get(name);
    if (values === undefined) {
      values = new Set();
      byName.set(name, values);
    }
    values.add(value);
  }
  let data = url;
  // Default JS sort = UTF-16 code unit order: "Unix-style case-sensitive" for Twilio's ASCII names.
  for (const name of [...byName.keys()].sort()) {
    for (const value of [...(byName.get(name) ?? [])].sort()) data += name + value;
  }
  return data;
}

export function twilioSignature(authToken: string, url: string, params: FormParams = []): string {
  return createHmac("sha1", authToken).update(twilioSigningString(url, params), "utf8").digest("base64");
}

const DEFAULT_PORTS: Readonly<Record<string, string>> = { "https:": "443", "wss:": "443", "http:": "80", "ws:": "80" };

/** The URL with its port removed, and with the scheme's default port written out (twilio-node tries both). */
function portVariants(url: string): string[] {
  const match = /^([a-z]+:)\/\/([^/?#:]+)(?::(\d+))?(.*)$/i.exec(url);
  if (match === null) return [url];
  const [, scheme = "", host = "", port, rest = ""] = match;
  const withoutPort = `${scheme}//${host}${rest}`;
  const defaultPort = DEFAULT_PORTS[scheme.toLowerCase()];
  const withPort = port === undefined && defaultPort !== undefined ? `${scheme}//${host}:${defaultPort}${rest}` : url;
  return [...new Set([url, withoutPort, withPort])];
}

/**
 * Every URL spelling Twilio may have signed for one request:
 *  - HTTP webhooks: as received, without the port, with the default port (Twilio drops the port
 *    for HTTPS voice webhooks and keeps it for HTTP).
 *  - WebSocket handshakes (Media Streams): additionally with a trailing "/" (Twilio's docs advise
 *    trying it) and with the https:// spelling of the wss:// URL (the docs do not say which
 *    scheme is signed; the live test in step 4.5 logs which variant matched).
 */
export function signatureUrlCandidates(url: string, { websocket = false } = {}): string[] {
  const bases = [url];
  if (websocket) {
    const https = url.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:");
    bases.push(https);
    for (const base of [url, https]) {
      const path = base.split("?")[0] ?? base;
      if (!path.endsWith("/")) bases.push(base.includes("?") ? base.replace("?", "/?") : `${base}/`);
    }
  }
  return [...new Set(bases.flatMap(portVariants))];
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export type TwilioSignatureCheck = { valid: true; matchedUrl: string } | { valid: false; reason: "missing-signature" | "mismatch" };

/** Checks X-Twilio-Signature against every candidate spelling of `url` (constant-time per candidate). */
export function checkTwilioSignature(
  authToken: string,
  signature: string | undefined,
  url: string,
  params: FormParams,
  options: { websocket?: boolean } = {},
): TwilioSignatureCheck {
  if (signature === undefined || signature === "") return { valid: false, reason: "missing-signature" };
  for (const candidate of signatureUrlCandidates(url, options)) {
    if (safeEqual(twilioSignature(authToken, candidate, params), signature)) return { valid: true, matchedUrl: candidate };
  }
  return { valid: false, reason: "mismatch" };
}
