import { Router } from "express";

import { config } from "../config/index.js";
import type { AppConfig } from "../interfaces/app-config.interface.js";
import { diagnosticsRouter } from "../modules/diagnostics/diagnostics.routes.js";
import { systemRouter } from "./system.routes.js";

/** All versioned API routes. Mounted under API_PREFIX (/api/v1) in app.ts. */
export function createApiRouter(appConfig: AppConfig = config): Router {
  const apiRouter = Router();

  apiRouter.use(systemRouter);

  // Error and async-processing demos. Never exposed in production.
  if (!appConfig.isProduction) {
    apiRouter.use("/diagnostics", diagnosticsRouter);
  }

  return apiRouter;
}
