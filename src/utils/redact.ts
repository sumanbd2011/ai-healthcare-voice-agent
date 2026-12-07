const SENSITIVE_KEY_PATTERN =
  /pass(word)?|secret|token|tickets?$|api[-_]?key|authorization|cookie|credential|private[-_]?key|signature/i;

/**
 * Keys that hold patient data (PHI). Log IDs instead (patientId); these values are redacted
 * even if someone passes a whole record to the logger by mistake. The Twilio names (From, To,
 * Caller, Called, ForwardedFrom, CallerName) are caller phone numbers and caller-ID names: log
 * `maskPhone(...)` under another key (e.g. `fromMasked`) instead. `payload` / `audio` (a caller's
 * voice) and `digit(s)` (keys a caller pressed: dates of birth, numbers) are never logged either.
 */
const PHI_KEY_PATTERN =
  /^(first|last|full|middle|given|family)[-_]?name$|^date[-_]?of[-_]?birth$|^dob$|phone|e-?mail|^mrn$|address|^text$|^(from|to|caller|called|forwarded[-_]?from|caller[-_]?name)$|^(payload|audio|digits?)$/i;

export const REDACTED = "[REDACTED]";

const MAX_DEPTH = 8;

/**
 * Returns a copy of `record` with sensitive-looking keys (secrets and PHI) replaced by "[REDACTED]".
 * Applied to all log metadata as a safety net so secrets and patient data never reach the logs.
 */
export function redactSensitive(
  record: Readonly<Record<string, unknown>>,
  depth = 0,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    result[key] = SENSITIVE_KEY_PATTERN.test(key) || PHI_KEY_PATTERN.test(key) ? REDACTED : redactValue(entry, depth + 1);
  }
  return result;
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) return "[Truncated]";

  if (Array.isArray(value)) {
    return value.map((item: unknown) => redactValue(item, depth + 1));
  }

  // Error properties are non-enumerable, so copy the useful ones explicitly.
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }

  if (value !== null && typeof value === "object") {
    return redactSensitive(value as Record<string, unknown>, depth);
  }

  return value;
}
