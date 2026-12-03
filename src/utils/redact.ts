const SENSITIVE_KEY_PATTERN =
  /pass(word)?|secret|token|tickets?$|api[-_]?key|authorization|cookie|credential|private[-_]?key|signature/i;

export const REDACTED = "[REDACTED]";

const MAX_DEPTH = 8;

/**
 * Returns a copy of `record` with sensitive-looking keys replaced by "[REDACTED]".
 * Applied to all log metadata as a safety net so secrets never reach the logs.
 */
export function redactSensitive(
  record: Readonly<Record<string, unknown>>,
  depth = 0,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    result[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED : redactValue(entry, depth + 1);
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
