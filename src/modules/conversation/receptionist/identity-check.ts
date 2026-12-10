/**
 * Comparing what a caller SAYS with what is stored. Speech-to-text gives lowercase words without
 * accents or punctuation ("ana maria rivera"), so both sides are reduced to plain lowercase words.
 */

const TITLES = new Set(["mr", "mrs", "ms", "miss", "mx", "dr", "doctor"]);

/** "  Ána-María O'Neil " → ["ana", "maria", "o", "neil"]. */
export function nameWords(value: string): string[] {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");
}

/**
 * Does the spoken full name match the stored first + last name? Given-name-first or family-name-first
 * (both are common), a leading title ignored. Every word must match: "Ana Rivera" does not match
 * "Ana Maria Rivera" (a partial name is not proof).
 */
export function nameMatches(spoken: string, firstName: string, lastName: string): boolean {
  const said = nameWords(spoken);
  if (said.length > 1 && TITLES.has(said[0] ?? "")) said.shift();
  const first = nameWords(firstName);
  const last = nameWords(lastName);
  const same = (words: readonly string[]) => words.length === said.length && words.every((word, index) => word === said[index]);
  return said.length > 0 && (same([...first, ...last]) || same([...last, ...first]));
}
