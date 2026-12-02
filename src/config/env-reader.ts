export type EnvSource = Readonly<Record<string, string | undefined>>;

export class ConfigValidationError extends Error {
  override readonly name = "ConfigValidationError";
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(
      `Invalid environment configuration:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`,
    );
    this.issues = issues;
  }
}

interface ListOptions {
  /** Used when the variable is missing. Omit to make the variable required. */
  defaultValue?: readonly string[];
  validateItem?: (item: string) => boolean;
  itemDescription?: string;
}

/**
 * Reads and validates environment variables.
 *
 * Every problem is recorded instead of thrown immediately, so a single startup
 * attempt reports all misconfigured variables at once. Messages only ever name
 * the variable — never its value — so secrets cannot leak into logs.
 */
export class EnvReader {
  private readonly source: EnvSource;
  private readonly issues: string[] = [];

  constructor(source: EnvSource) {
    this.source = source;
  }

  /** Empty or whitespace-only values are treated as "not set". */
  private raw(name: string): string | undefined {
    const value = this.source[name]?.trim();
    return value ? value : undefined;
  }

  string(name: string, defaultValue?: string): string {
    const value = this.raw(name) ?? defaultValue;
    if (value === undefined) {
      this.issues.push(`${name} is required`);
      return "";
    }
    return value;
  }

  port(name: string, defaultValue: number): number {
    const value = this.raw(name);
    if (value === undefined) return defaultValue;

    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      this.issues.push(`${name} must be an integer between 1 and 65535`);
      return defaultValue;
    }
    return port;
  }

  /** Generic over the allowed values, so the return type is the literal union (e.g. "debug" | "info"). */
  oneOf<const T extends string>(name: string, allowed: readonly T[], defaultValue: T): T {
    const value = this.raw(name);
    if (value === undefined) return defaultValue;

    const match = allowed.find((candidate) => candidate === value);
    if (match === undefined) {
      this.issues.push(`${name} must be one of: ${allowed.join(", ")}`);
      return defaultValue;
    }
    return match;
  }

  /** Comma-separated list, e.g. `CORS_ORIGIN=http://a.com,http://b.com`. */
  list(name: string, options: ListOptions = {}): string[] {
    const value = this.raw(name);
    if (value === undefined) {
      if (options.defaultValue === undefined) {
        this.issues.push(`${name} is required`);
        return [];
      }
      return [...options.defaultValue];
    }

    const items = value
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);

    const { validateItem, itemDescription = "a valid value" } = options;
    if (validateItem && !items.every(validateItem)) {
      this.issues.push(`${name} must be a comma-separated list where each entry is ${itemDescription}`);
    }
    return items;
  }

  /** Throws a single error listing every problem found so far. */
  assertValid(): void {
    if (this.issues.length > 0) {
      throw new ConfigValidationError(this.issues);
    }
  }
}
