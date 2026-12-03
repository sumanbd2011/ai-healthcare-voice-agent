import type { Environment } from "../constants/app.js";

export type HealthState = "ok" | "degraded" | "down";

/** Payload of GET /api/v1/health */
export interface HealthStatus {
  name: string;
  environment: Environment;
  status: HealthState;
  uptimeSeconds: number;
  timestamp: string;
}

/** Payload of GET /api/v1/health/live */
export interface LivenessStatus {
  status: "alive";
  uptimeSeconds: number;
}

/**
 * One dependency the service needs before it can take traffic (database, later Redis...).
 * Registered in AppDependencies.healthChecks and run by GET /api/v1/health/ready.
 */
export interface HealthCheck {
  readonly name: string;
  /** Resolves when the dependency answers; rejects otherwise. The caller adds a timeout. */
  check(): Promise<void>;
  /** Short, secret-free failure code (e.g. "CONNECTION_REFUSED"). Shown only outside production. */
  describeFailure?(error: unknown): string;
}

export interface DependencyStatus {
  status: "up" | "down";
  latencyMs: number;
  /** Why it is down. Omitted in production. */
  reason?: string;
}

/** Payload of GET /api/v1/health/ready (and `error.details` of its 503). */
export interface ReadinessStatus {
  status: "ready" | "not_ready";
  checks: Record<string, DependencyStatus>;
}

export interface RuntimeInfo {
  name: "node";
  version: string;
}

/** Payload of GET /api/v1/info */
export interface AppInfo {
  name: string;
  apiVersion: string;
  runtime: RuntimeInfo;
  environment: Environment;
}
