import type { AuthMode, Environment, LogLevel } from "../constants/app.js";

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  /** Number of reverse proxies in front of the app (0 = none). Affects req.ip and rate limiting. */
  readonly trustProxyHops: number;
}

export interface CorsConfig {
  readonly origins: readonly string[];
}

export interface AuthConfig {
  readonly mode: AuthMode;
}

export interface RateLimitConfig {
  readonly windowMs: number;
  readonly maxRequests: number;
}

export interface WebhookConfig {
  /** Shared secret for the generic HMAC webhook provider. `null` disables that provider. */
  readonly signingSecret: string | null;
}

export interface RealtimeConfig {
  /** Simultaneous WebSocket connections per server instance. Further upgrades get 503. */
  readonly maxConnections: number;
  /** Largest accepted WebSocket message; bigger ones close the connection with 1009. */
  readonly maxMessageBytes: number;
  /** Per-connection message rate limit: `maxMessages` per `windowMs`. */
  readonly rateLimit: { readonly maxMessages: number; readonly windowMs: number };
  /** Ping interval; a connection that misses one full interval is terminated. */
  readonly heartbeatIntervalMs: number;
  /** Backpressure threshold for unsent bytes queued on one socket. */
  readonly maxBufferedBytes: number;
  /** Lifetime of a one-time WebSocket ticket (POST /api/v1/realtime/tickets). */
  readonly ticketTtlMs: number;
}

/** Fully validated application configuration. Built once at startup and frozen. */
export interface AppConfig {
  readonly appName: string;
  readonly env: Environment;
  readonly isProduction: boolean;
  readonly isDevelopment: boolean;
  readonly logLevel: LogLevel;
  readonly server: ServerConfig;
  readonly cors: CorsConfig;
  readonly auth: AuthConfig;
  readonly rateLimit: RateLimitConfig;
  readonly webhooks: WebhookConfig;
  readonly realtime: RealtimeConfig;
}
