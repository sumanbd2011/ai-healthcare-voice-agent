import type { SqlServerConfig } from "../../interfaces/app-config.interface.js";
import { DuplicateKeyError, VersionMismatchError } from "../../repositories/repository-errors.js";

/** The connection problems people actually hit with a local or cloud SQL Server. */
export const DATABASE_FAILURE_CODES = [
  "LOGIN_FAILED",
  "DATABASE_NOT_FOUND",
  "CONNECTION_REFUSED",
  "HOST_NOT_FOUND",
  "TIMEOUT",
  "CERTIFICATE",
  "UNKNOWN",
] as const;

export type DatabaseFailureCode = (typeof DATABASE_FAILURE_CODES)[number];

export interface DatabaseFailure {
  readonly code: DatabaseFailureCode;
  /** Human-readable cause plus what to check. Never contains the password or raw driver text. */
  readonly message: string;
  /** Worth retrying? A refused or timed-out connection may recover; a wrong password will not. */
  readonly transient: boolean;
}

/** Only the non-secret parts of the settings, so a caller can never pass the password in by accident. */
export type DatabaseTarget = Pick<SqlServerConfig, "host" | "port" | "database" | "user">;

const TRANSIENT: Readonly<Record<DatabaseFailureCode, boolean>> = {
  LOGIN_FAILED: false, // retrying a wrong password can lock the login (password policy)
  DATABASE_NOT_FOUND: false,
  CONNECTION_REFUSED: true, // e.g. SQL Server is still starting
  HOST_NOT_FOUND: true, // DNS can recover
  TIMEOUT: true,
  CERTIFICATE: false,
  UNKNOWN: true,
};

const CERTIFICATE_ERROR_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

interface ErrorFacts {
  codes: Set<string>;
  messages: string[];
  names: Set<string>;
  sqlErrorNumber: number | undefined;
  loginErrorNumbers: Set<number>;
}

/** SQL Server error numbers sent during login. */
const SQL_LOGIN_ERRORS = { CANNOT_OPEN_DATABASE: 4060 } as const;

/**
 * Collects `code`, `name`, `message` and SQL error numbers from the error and everything
 * it wraps. tedious nests the real cause: ConnectionError → AggregateError → one
 * socket error per IP address it tried (e.g. ::1 and 127.0.0.1 for "localhost").
 */
function collectFacts(error: unknown): ErrorFacts {
  const facts: ErrorFacts = {
    codes: new Set(),
    messages: [],
    names: new Set(),
    sqlErrorNumber: undefined,
    loginErrorNumbers: new Set(),
  };
  const visit = (value: unknown, depth: number): void => {
    if (depth > 5 || typeof value !== "object" || value === null) return;
    if ("code" in value && typeof value.code === "string") facts.codes.add(value.code);
    if ("name" in value && typeof value.name === "string") facts.names.add(value.name);
    if ("message" in value && typeof value.message === "string") facts.messages.push(value.message);
    if ("number" in value && typeof value.number === "number") facts.sqlErrorNumber ??= value.number;
    // Login-phase error numbers collected by SqlServerConnection (database.ts).
    if ("sqlErrorNumbers" in value && Array.isArray(value.sqlErrorNumbers)) {
      for (const number of value.sqlErrorNumbers) if (typeof number === "number") facts.loginErrorNumbers.add(number);
    }
    if ("cause" in value) visit(value.cause, depth + 1);
    if ("errors" in value && Array.isArray(value.errors)) {
      for (const inner of value.errors) visit(inner, depth + 1);
    }
  };
  visit(error, 0);
  return facts;
}

function classify(facts: ErrorFacts): DatabaseFailureCode {
  const text = facts.messages.join(" | ");
  const has = (code: string): boolean => facts.codes.has(code);

  // Order matters: "Cannot open database" also arrives as a login error (ELOGIN).
  if (facts.loginErrorNumbers.has(SQL_LOGIN_ERRORS.CANNOT_OPEN_DATABASE) || /cannot open database/i.test(text)) {
    return "DATABASE_NOT_FOUND";
  }
  if (has("ELOGIN") || /login failed/i.test(text)) return "LOGIN_FAILED";
  if ([...facts.codes].some((code) => CERTIFICATE_ERROR_CODES.has(code)) || /certificate/i.test(text)) {
    return "CERTIFICATE";
  }
  if (has("ECONNREFUSED")) return "CONNECTION_REFUSED";
  if (has("ENOTFOUND") || has("EAI_AGAIN")) return "HOST_NOT_FOUND";
  if (has("ETIMEOUT") || has("ETIMEDOUT") || facts.names.has("TimeoutError")) return "TIMEOUT";
  return "UNKNOWN";
}

function explain(code: DatabaseFailureCode, target: DatabaseTarget | undefined, facts: ErrorFacts): string {
  const where = target ? ` at ${target.host}:${target.port}` : "";
  switch (code) {
    case "LOGIN_FAILED":
      return (
        `SQL Server rejected the login${target ? ` for user "${target.user}"` : ""}. ` +
        "Check DB_USER and DB_PASSWORD, that the server allows SQL Server authentication (mixed mode), " +
        "and that the login is enabled and not locked out."
      );
    case "DATABASE_NOT_FOUND":
      return (
        `The database${target ? ` "${target.database}"` : ""} does not exist or the login has no user in it. ` +
        "Create the database, or map the login to a database user."
      );
    case "CONNECTION_REFUSED":
      return (
        `Nothing accepted the connection${where}. Check that SQL Server is running, that TCP/IP is enabled ` +
        "(SQL Server Configuration Manager → Network Configuration → Protocols), and that the port is right " +
        "(named instances such as SQLEXPRESS use a dynamic port unless you set one)."
      );
    case "HOST_NOT_FOUND":
      return `The host${target ? ` "${target.host}"` : ""} could not be resolved. Check DB_HOST.`;
    case "TIMEOUT":
      return (
        `Timed out connecting${where}. Check DB_HOST/DB_PORT, firewall rules, and that TCP/IP is enabled; ` +
        "raise DB_CONNECT_TIMEOUT_MS only if the server is known to be slow."
      );
    case "CERTIFICATE":
      return (
        "The server's TLS certificate is not trusted. A local SQL Server uses a self-signed certificate: " +
        "set DB_TRUST_SERVER_CERTIFICATE=true for development only, or install a certificate from a trusted CA " +
        "(required in production)."
      );
    case "UNKNOWN": {
      // Raw driver messages can contain data values (PHI), so only codes are reported.
      const details = [
        ...[...facts.codes].map((errorCode) => `code ${errorCode}`),
        ...(facts.sqlErrorNumber === undefined ? [] : [`SQL error ${facts.sqlErrorNumber}`]),
      ];
      return `Unexpected database error${where}${details.length > 0 ? ` (${details.join(", ")})` : ""}.`;
    }
  }
}

/**
 * Turns any driver/pool error into a short, secret-free explanation. Raw messages are
 * never copied: they could contain data values, and in theory connection details.
 */
export function describeDatabaseError(error: unknown, target?: DatabaseTarget): DatabaseFailure {
  const facts = collectFacts(error);
  const code = classify(facts);
  return { code, message: explain(code, target, facts), transient: TRANSIENT[code] };
}

/** SQL Server error numbers for duplicate keys: 2627 = UNIQUE/PRIMARY KEY constraint, 2601 = unique index. */
const UNIQUE_VIOLATION_NUMBERS: ReadonlySet<number> = new Set([2627, 2601]);

// "Violation of UNIQUE KEY constraint 'UQ_Doctors_Email'. ..." / "... with unique index 'UX_Rooms_Pair'. ..."
const CONSTRAINT_NAME = /(?:constraint|unique index) '([A-Za-z0-9_]+)'/;

/**
 * For a duplicate-key error, returns the violated constraint or index name (e.g. "UQ_Doctors_Email");
 * otherwise `undefined`. Only the NAME is extracted: the rest of SQL Server's message contains
 * the duplicate value, which may be personal data.
 */
export function getUniqueViolation(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if (!("number" in error) || typeof error.number !== "number" || !UNIQUE_VIOLATION_NUMBERS.has(error.number)) {
    return undefined;
  }
  const message = "message" in error && typeof error.message === "string" ? error.message : "";
  return CONSTRAINT_NAME.exec(message)?.[1];
}

/**
 * Replaces an unexpected driver/SQL error inside a repository. The error handler logs a 5xx
 * error's message and stack, and SQL Server's own text may contain data values (for example
 * "Truncated value: '...'"), so this error carries only the classification and the SQL error
 * number, and deliberately no `cause`.
 */
export class DatabaseQueryError extends Error {
  override readonly name = "DatabaseQueryError";
  readonly code: DatabaseFailureCode;

  constructor(error: unknown) {
    const failure = describeDatabaseError(error);
    super(`Database query failed: ${failure.code}: ${failure.message}`);
    this.code = failure.code;
  }
}

/**
 * Runs a repository query and translates driver errors:
 *   duplicate key on a known constraint → DuplicateKeyError(field)   (uniqueFields: constraint name → entity field)
 *   any other driver error              → DatabaseQueryError          (log-safe, no SQL text)
 * Errors that are not driver errors (e.g. the repository's own VersionMismatchError) pass through.
 */
export async function runQuery<T>(query: () => Promise<T>, uniqueFields: Readonly<Record<string, string>> = {}): Promise<T> {
  try {
    return await query();
  } catch (error) {
    if (error instanceof DuplicateKeyError || error instanceof VersionMismatchError || error instanceof DatabaseQueryError) throw error;
    const constraint = getUniqueViolation(error);
    const field = constraint === undefined ? undefined : uniqueFields[constraint];
    if (field !== undefined) throw new DuplicateKeyError(field);
    throw new DatabaseQueryError(error);
  }
}

/** Thrown when the database cannot be reached at startup. Its message is already safe to log. */
export class DatabaseConnectionError extends Error {
  override readonly name = "DatabaseConnectionError";
  readonly failure: DatabaseFailure;
  readonly attempts: number;

  constructor(failure: DatabaseFailure, attempts: number) {
    super(`${failure.code}: ${failure.message} (after ${attempts} attempt${attempts === 1 ? "" : "s"})`);
    this.failure = failure;
    this.attempts = attempts;
  }
}
