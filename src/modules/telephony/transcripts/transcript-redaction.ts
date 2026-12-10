/**
 * Redaction of transcript text before it is stored or shown (TRANSCRIPT_REDACTION):
 *
 *   standard  payment card numbers (13–19 digits that pass the Luhn check) → "[card number]";
 *             US Social Security-shaped numbers (123-45-6789) → "[ID number]".
 *             A clinic never needs these, and keeping them adds PCI/identity-theft risk.
 *   strict    also every run of 4 or more digits (phone numbers, dates of birth, MRNs …) → "[number]".
 *   interim   (either mode, for live interim text) also any run of 8+ digits → "[number]": a card being
 *             read out arrives a few digits at a time, too short for the Luhn check, so a possible
 *             card prefix is hidden until the final decides.
 *
 * It works on DIGITS: Deepgram's smart_format writes spoken numbers as digits. Numbers spoken and
 * transcribed as words ("four one one one …") are not detected: a known limit, written in step 5.4's doc.
 * Pure function; the count lets the UI say "2 items hidden" without revealing anything.
 */
export const TRANSCRIPT_REDACTION_MODES = ["standard", "strict"] as const;
export type TranscriptRedactionMode = (typeof TRANSCRIPT_REDACTION_MODES)[number];

export interface RedactedText {
  text: string;
  redactions: number;
}

/** 13–19 digits, optionally separated by single spaces or hyphens (how cards are read out and formatted). */
const CARD_CANDIDATE = /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g;
const SSN = /(?<![\d-])\d{3}[- ]\d{2}[- ]\d{4}(?![\d-])/g;
/** 4+ digits, separators allowed between them (555-0123, 12/05/1980, 2026.12.08). */
const DIGIT_RUN = /\d(?:[ ./-]?\d){3,}/g;
/** 8+ digits with spaces or hyphens: what an unfinished card number looks like in an interim result. */
const POSSIBLE_CARD_PREFIX = /(?<![\d-])\d(?:[ -]?\d){7,}/g;

/** The Luhn checksum every payment card number satisfies (and most other long digit strings don't). */
export function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = digits.charCodeAt(index) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Between two digit groups inside one final: "4111 1111", "4111, 1111", "4111-1111", "4111. 1111". */
const GROUP_SEPARATOR = /^[ ,.-]{1,3}$/;
/** What may follow a final's last group / precede the next final's first group (STT adds punctuation). */
const EDGE = /^[\s,.]*$/;

/** Does this final end with a group of digits (a card being read may go on in the next final)? */
export function endsWithDigits(text: string): boolean {
  return /\d[\s,.]*$/.test(text);
}

/** Does this final start with a group of digits (possibly the rest of the previous final's number)? */
export function startsWithDigits(text: string): boolean {
  return /^[\s,.]*\d/.test(text);
}

/**
 * Card numbers read in groups over several CONSECUTIVE finals ("4111 1111" … "1111 1111"), each
 * too short to look like a card on its own. The digit groups of all the texts are joined where only
 * separators lie between them (across a final boundary: only trailing/leading punctuation); every
 * stretch of joined groups with 13–19 digits that passes the Luhn check becomes "[card number]" in
 * each final it touches. Run it on texts that `redactTranscript` has already handled; with one text
 * it also catches groups written with commas or periods ("4111, 1111, …").
 */
export function redactCardsAcross(texts: readonly string[]): RedactedText[] {
  interface Group {
    final: number;
    start: number;
    end: number;
    digits: string;
  }
  const groups: Group[] = [];
  texts.forEach((text, final) => {
    for (const match of text.matchAll(/\d+/g)) groups.push({ final, start: match.index, end: match.index + match[0].length, digits: match[0] });
  });
  const textOf = (group: Group) => texts[group.final] ?? "";
  const joined = (a: Group, b: Group): boolean =>
    a.final === b.final
      ? GROUP_SEPARATOR.test(textOf(a).slice(a.end, b.start))
      : b.final === a.final + 1 && EDGE.test(textOf(a).slice(a.end)) && EDGE.test(textOf(b).slice(0, b.start));

  const marked = new Set<number>();
  /** In groups[from..to) (all joined), mark the longest card-shaped stretch from each start, left to right. */
  const markCards = (from: number, to: number) => {
    let start = from;
    while (start < to) {
      let digits = "";
      let last = -1;
      for (let index = start; index < to; index += 1) {
        digits += groups[index]?.digits ?? "";
        if (digits.length > 19) break;
        if (digits.length >= 13 && passesLuhn(digits)) last = index;
      }
      if (last < 0) {
        start += 1;
        continue;
      }
      for (let index = start; index <= last; index += 1) marked.add(index);
      start = last + 1;
    }
  };
  let runStart = 0;
  for (let index = 1; index <= groups.length; index += 1) {
    const previous = groups[index - 1];
    const current = groups[index];
    if (previous !== undefined && current !== undefined && joined(previous, current)) continue;
    markCards(runStart, index);
    runStart = index;
  }

  return texts.map((text, final) => {
    // Marked groups of this final, merged when they are next to each other, replaced from the end.
    const spans: { start: number; end: number }[] = [];
    groups.forEach((group, index) => {
      if (group.final !== final || !marked.has(index)) return;
      const last = spans.at(-1);
      const previous = groups[index - 1];
      if (last !== undefined && previous !== undefined && marked.has(index - 1) && previous.final === final) last.end = group.end;
      else spans.push({ start: group.start, end: group.end });
    });
    let result = text;
    for (const span of [...spans].reverse()) result = `${result.slice(0, span.start)}[card number]${result.slice(span.end)}`;
    return { text: result, redactions: spans.length };
  });
}

export function redactTranscript(text: string, mode: TranscriptRedactionMode, { interim = false }: { interim?: boolean } = {}): RedactedText {
  let redactions = 0;
  let result = text.replace(CARD_CANDIDATE, (match) => {
    if (!passesLuhn(match.replace(/\D/g, ""))) return match;
    redactions += 1;
    return "[card number]";
  });
  result = result.replace(SSN, () => {
    redactions += 1;
    return "[ID number]";
  });
  if (interim) {
    result = result.replace(POSSIBLE_CARD_PREFIX, () => {
      redactions += 1;
      return "[number]";
    });
  }
  if (mode === "strict") {
    result = result.replace(DIGIT_RUN, () => {
      redactions += 1;
      return "[number]";
    });
  }
  return { text: result, redactions };
}
