import { AppError } from "./app-error.js";

interface IntegerRule {
  min: number;
  max: number;
  defaultValue: number;
}

/** Reads an optional integer query parameter, throwing a 422 AppError if it is invalid. */
export function parseIntegerQuery(value: unknown, name: string, { min, max, defaultValue }: IntegerRule): number {
  if (value === undefined || value === "") return defaultValue;

  const parsed = typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw AppError.validation(`Query parameter "${name}" must be an integer between ${min} and ${max}`, {
      parameter: name,
      min,
      max,
    });
  }
  return parsed;
}

/** Reads an optional query parameter restricted to `allowed` values. */
export function parseEnumQuery<const T extends string>(value: unknown, name: string, allowed: readonly T[]): T | undefined {
  if (value === undefined || value === "") return undefined;

  const match = allowed.find((candidate) => candidate === value);
  if (match === undefined) {
    throw AppError.validation(`Query parameter "${name}" must be one of: ${allowed.join(", ")}`, {
      parameter: name,
      allowed,
    });
  }
  return match;
}
