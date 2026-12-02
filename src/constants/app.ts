export const API_VERSION = "v1";

export const API_PREFIX = `/api/${API_VERSION}` as const;

/** Supported runtime environments (const-array alternative to a TypeScript `enum`). */
export const ENVIRONMENTS = ["development", "test", "production"] as const;

export type Environment = (typeof ENVIRONMENTS)[number];

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

/** Request body size limit for JSON and URL-encoded payloads. */
export const REQUEST_BODY_LIMIT = "1mb";

/** How long graceful shutdown may take before the process is force-exited. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;
