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
