export const API_VERSION = "v1";

export const API_PREFIX = `/api/${API_VERSION}` as const;

/** Supported runtime environments (const-array alternative to a TypeScript `enum`). */
export const ENVIRONMENTS = ["development", "test", "production"] as const;

export type Environment = (typeof ENVIRONMENTS)[number];

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

/** Request body size limit for JSON and URL-encoded payloads. */
export const REQUEST_BODY_LIMIT = "1mb";

/** Webhook payloads are small (Twilio sends a few KB); a tighter limit reduces abuse. */
export const WEBHOOK_BODY_LIMIT = "256kb";

export const WEBHOOK_PATH = `${API_PREFIX}/webhooks` as const;

export const DOCS_PATH = `${API_PREFIX}/docs` as const;

/**
 * Authentication modes. "mock" is development-only; "disabled" rejects every protected
 * request. A real "jwt" mode will be added when the identity provider is chosen.
 */
export const AUTH_MODES = ["mock", "disabled"] as const;

export type AuthMode = (typeof AUTH_MODES)[number];

/**
 * Where data lives. "memory" = in-process stores (development and tests, lost on restart);
 * "sqlserver" = SQL Server via Kysely (required in production).
 */
export const DATA_PROVIDERS = ["memory", "sqlserver"] as const;

export type DataProvider = (typeof DATA_PROVIDERS)[number];

/** Never valid in production; config validation rejects it there. */
export const DEV_WEBHOOK_SIGNING_SECRET = "dev-only-insecure-webhook-secret-do-not-use-in-prod";

/** WebSocket endpoint (HTTP upgrade), versioned like the REST API. */
export const REALTIME_PATH = `/ws/${API_VERSION}/realtime` as const;

/** Telephony webhooks (Twilio sends form-urlencoded POSTs here). */
export const TELEPHONY_PATH = `${API_PREFIX}/telephony` as const;
export const TWILIO_WEBHOOK_PATH = `${TELEPHONY_PATH}/twilio` as const;

/** Twilio Media Streams WebSocket (<Connect><Stream url="wss://PUBLIC_HOST/ws/v1/twilio/media">). */
export const TWILIO_MEDIA_PATH = `/ws/${API_VERSION}/twilio/media` as const;

/**
 * Development placeholders for Twilio, so the simulators work with no account. Never valid in
 * production (config validation rejects them). The SID is fictional: "AC" + 32 zeros.
 */
/** Lifetime of a browser test call's Twilio access token: enough to place one call, short if it leaks. */
export const BROWSER_CALL_TOKEN_TTL_SECONDS = 600;
export const DEV_TWILIO_AUTH_TOKEN = "dev-only-twilio-auth-token-not-a-real-one";
export const DEV_TWILIO_ACCOUNT_SID = "AC00000000000000000000000000000000";

/** Development-only browser chat client (static files in public/dev-chat). */
export const DEV_CHAT_PATH = "/dev/chat";

/** How long graceful shutdown may take before the process is force-exited. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;
