import { Router } from "express";

import type { LivenessStatus } from "../interfaces/system.interface.js";
import type { ReadinessService } from "../services/readiness.service.js";
import { sendSuccess } from "../utils/api-response.js";
import { AppError } from "../utils/app-error.js";

/**
 * Probes for orchestrators (Kubernetes, Azure Container Apps / App Service), mounted at /health:
 *
 *   GET /health/live   "Is the process alive?"  Never touches a dependency: if it fails,
 *                      the platform RESTARTS the container, and a restart cannot fix a
 *                      database outage.
 *   GET /health/ready  "Can it take traffic now?"  Checks dependencies: if it fails, the
 *                      platform stops SENDING traffic here until it passes again.
 *
 * GET /health (system.routes.ts) stays exactly as before for existing clients.
 * Probes are exempt from rate limiting (app.ts).
 */
export function createHealthRouter(readiness: ReadinessService): Router {
  const router = Router();

  router.get("/live", (_req, res) => {
    const status: LivenessStatus = { status: "alive", uptimeSeconds: Math.floor(process.uptime()) };
    sendSuccess(res, status, { message: "Process is alive" });
  });

  router.get("/ready", async (_req, res) => {
    const report = await readiness.check();
    if (report.status !== "ready") {
      throw AppError.serviceUnavailable("Service is not ready", { checks: report.checks });
    }
    sendSuccess(res, report, { message: "Service is ready" });
  });

  return router;
}
