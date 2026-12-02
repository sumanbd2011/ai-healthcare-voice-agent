import { Router } from "express";

import { config } from "../config/index.js";
import { createDependencies, type AppDependencies } from "../dependencies.js";
import type { AppConfig } from "../interfaces/app-config.interface.js";
import { createAuthenticate } from "../middleware/auth.middleware.js";
import { diagnosticsRouter } from "../modules/diagnostics/diagnostics.routes.js";
import { createDoctorRouter } from "../modules/doctors/doctor.routes.js";
import { DoctorService } from "../modules/doctors/doctor.service.js";
import { createRealtimeDiagnosticsRouter } from "../modules/realtime/realtime.diagnostics.routes.js";
import { systemRouter } from "./system.routes.js";

/**
 * All versioned JSON API routes. Mounted under API_PREFIX (/api/v1) in app.ts.
 * (Webhooks are mounted separately in app.ts because they need the raw body.)
 */
export function createApiRouter(
  appConfig: AppConfig = config,
  deps: AppDependencies = createDependencies(appConfig),
): Router {
  const apiRouter = Router();

  apiRouter.use(systemRouter);
  apiRouter.use(
    "/doctors",
    createDoctorRouter(new DoctorService(deps.doctorRepository), createAuthenticate(deps.authProvider)),
  );

  // Error and async-processing demos. Never exposed in production.
  if (!appConfig.isProduction) {
    apiRouter.use("/diagnostics/realtime", createRealtimeDiagnosticsRouter(deps.connectionManager, appConfig));
    apiRouter.use("/diagnostics", diagnosticsRouter);
  }

  return apiRouter;
}
