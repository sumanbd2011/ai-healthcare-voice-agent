import { config } from "../config/index.js";
import { API_VERSION } from "../constants/app.js";
import type { AppConfig } from "../interfaces/app-config.interface.js";
import type { AppInfo, HealthStatus } from "../interfaces/system.interface.js";

/**
 * Business logic for system endpoints. It knows nothing about Express
 * (no req/res), so it can be reused and unit-tested on its own.
 * `appConfig` is a parameter so tests can pass a custom configuration.
 */
export function createSystemService(appConfig: AppConfig = config) {
  return {
    // Async because real health checks (database, external APIs) will need to await.
    async getHealth(): Promise<HealthStatus> {
      return {
        name: appConfig.appName,
        environment: appConfig.env,
        status: "ok",
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
      };
    },

    getInfo(): AppInfo {
      return {
        name: appConfig.appName,
        apiVersion: API_VERSION,
        runtime: { name: "node", version: process.version },
        environment: appConfig.env,
      };
    },
  };
}

/** Type derived from the factory's return value, so it can never drift out of sync. */
export type SystemService = ReturnType<typeof createSystemService>;

export const systemService: SystemService = createSystemService();
