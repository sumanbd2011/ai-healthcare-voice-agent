import type { DependencyStatus, HealthCheck, ReadinessStatus } from "../interfaces/system.interface.js";
import { isTimeoutError, withTimeout } from "../utils/async.js";
import { logger } from "../utils/logger.js";

/**
 * A readiness probe must answer quickly: Kubernetes / Azure give it a few seconds. A
 * database that needs longer than this to answer `SELECT 1` is not ready either.
 */
export const READINESS_CHECK_TIMEOUT_MS = 2_000;

export interface ReadinessOptions {
  timeoutMs?: number;
  /** Include failure codes in the response. False in production (no internals leak). */
  includeReasons: boolean;
}

/**
 * Runs every dependency check in parallel, each with its own timeout.
 * Ready only if ALL of them are up.
 */
export function createReadinessService(
  checks: readonly HealthCheck[],
  { timeoutMs = READINESS_CHECK_TIMEOUT_MS, includeReasons }: ReadinessOptions,
) {
  async function run(healthCheck: HealthCheck): Promise<DependencyStatus> {
    const startedAt = performance.now();
    const elapsed = (): number => Math.round(performance.now() - startedAt);
    try {
      // Promise.resolve().then(...) also turns a synchronous throw into a rejection.
      await withTimeout(Promise.resolve().then(() => healthCheck.check()), timeoutMs);
      return { status: "up", latencyMs: elapsed() };
    } catch (error) {
      const reason = isTimeoutError(error) ? "TIMEOUT" : (healthCheck.describeFailure?.(error) ?? "UNAVAILABLE");
      const latencyMs = elapsed();
      logger.warn("Readiness check failed", { check: healthCheck.name, reason, latencyMs });
      return { status: "down", latencyMs, ...(includeReasons ? { reason } : {}) };
    }
  }

  return {
    async check(): Promise<ReadinessStatus> {
      const results = await Promise.all(checks.map(async (healthCheck) => [healthCheck.name, await run(healthCheck)] as const));
      return {
        status: results.every(([, result]) => result.status === "up") ? "ready" : "not_ready",
        checks: Object.fromEntries(results),
      };
    },
  };
}

export type ReadinessService = ReturnType<typeof createReadinessService>;
