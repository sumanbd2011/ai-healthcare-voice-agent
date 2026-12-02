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
}
