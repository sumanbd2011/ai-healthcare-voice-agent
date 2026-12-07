import { AppError } from "./app-error.js";

/**
 * Optimistic concurrency over HTTP (RFC 9110 §8.8.3 ETag, §13.1.1 If-Match):
 *
 *   GET /doctors/1            → 200, ETag: "00000000000007D1"
 *   PATCH /doctors/1          If-Match: "00000000000007D1"
 *     still that version      → 200, new ETag
 *     someone changed it      → 412 Precondition Failed (nothing written)
 *
 * The ETag is the record's version token, quoted. It is a STRONG validator, because
 * If-Match must use strong comparison: a weak tag (W/"...") never matches.
 */

/** The parsed If-Match header: `*` (any current version) or a list of acceptable versions. */
export type IfMatch = { readonly any: true } | { readonly any: false; readonly versions: readonly string[] };

export function toEtag(version: string): string {
  return `"${version}"`;
}

// One list element: optional W/ prefix, then a quoted opaque tag (etagc = %x21 / %x23-7E / obs-text).
const ENTITY_TAG = /(W\/)?"([\x21\x23-\x7E\x80-\xFF]*)"/y;

/**
 * Parses an If-Match header. Returns `undefined` when the header is absent (no precondition).
 * Weak tags are dropped (they can never match), so `{ any: false, versions: [] }` means
 * "a precondition that no version satisfies". Malformed syntax is a 400.
 */
export function parseIfMatch(header: string | undefined): IfMatch | undefined {
  if (header === undefined) return undefined;
  const value = header.trim();
  if (value === "*") return { any: true };

  const versions: string[] = [];
  let index = 0;
  let sawTag = false;
  while (index < value.length) {
    const char = value[index];
    if (char === "," || char === " " || char === "\t") {
      index += 1;
      continue;
    }
    ENTITY_TAG.lastIndex = index;
    const match = ENTITY_TAG.exec(value);
    if (match === null) throw malformed();
    sawTag = true;
    if (match[1] === undefined && match[2] !== undefined) versions.push(match[2]);
    index = ENTITY_TAG.lastIndex;
    // After a tag only whitespace, a comma or the end may follow.
    const next = value[index];
    if (next !== undefined && next !== "," && next !== " " && next !== "\t") throw malformed();
  }
  if (!sawTag) throw malformed();
  return { any: false, versions };
}

/** The versions a repository must check, or `undefined` for "no version condition" (absent or `*`). */
export function expectedVersions(ifMatch: IfMatch | undefined): readonly string[] | undefined {
  return ifMatch === undefined || ifMatch.any ? undefined : ifMatch.versions;
}

/**
 * Parses an If-None-Match header on a WRITE (RFC 9110 §13.1.2). Only `*` is supported:
 * "create it only if it does not exist yet". Returns `undefined` when the header is absent.
 * Entity-tag lists are meant for GET caching, not writes, so they are a 400 here.
 */
export function parseIfNoneMatch(header: string | undefined): "*" | undefined {
  if (header === undefined) return undefined;
  if (header.trim() === "*") return "*";
  throw AppError.badRequest('Unsupported If-None-Match header: on a write only "*" (create only if it does not exist yet) is accepted');
}

/**
 * A write precondition a repository checks ATOMICALLY (under the same lock as the write):
 *   exists    If-Match: *            only if the resource already exists
 *   absent    If-None-Match: *       only if it does not exist yet (safe first create)
 *   versions  If-Match: "v1", "v2"   only if its current version is one of these
 */
export type WritePrecondition =
  | { readonly kind: "exists" }
  | { readonly kind: "absent" }
  | { readonly kind: "versions"; readonly versions: readonly string[] };

/** Combines If-Match and If-None-Match into one precondition (`undefined` = none). Both at once is a 400. */
export function writePrecondition(ifMatch: IfMatch | undefined, ifNoneMatch: "*" | undefined): WritePrecondition | undefined {
  if (ifMatch !== undefined && ifNoneMatch !== undefined) {
    throw AppError.badRequest("Send either If-Match (update a version you have seen) or If-None-Match: * (create), not both");
  }
  if (ifNoneMatch !== undefined) return { kind: "absent" };
  if (ifMatch === undefined) return undefined;
  return ifMatch.any ? { kind: "exists" } : { kind: "versions", versions: ifMatch.versions };
}

/** Does a resource whose current version is `current` (`undefined` = it does not exist) satisfy `precondition`? */
export function satisfiesPrecondition(precondition: WritePrecondition | undefined, current: string | undefined): boolean {
  if (precondition === undefined) return true;
  switch (precondition.kind) {
    case "exists":
      return current !== undefined;
    case "absent":
      return current === undefined;
    case "versions":
      return current !== undefined && precondition.versions.some((version) => version.toUpperCase() === current.toUpperCase());
  }
}

function malformed(): AppError {
  return AppError.badRequest('Malformed If-Match header: use "*" or a list of quoted ETags, e.g. If-Match: "00000000000007D1"');
}
