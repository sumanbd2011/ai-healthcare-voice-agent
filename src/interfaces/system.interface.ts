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
