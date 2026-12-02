import { Router } from "express";

import {
  getConcurrency,
  getEventLoop,
  getProcessing,
  getVoicePipeline,
  throwAsyncError,
  throwOperationalError,
  throwUnexpectedError,
} from "./diagnostics.controller.js";

/**
 * Development-only routes for verifying error handling and demonstrating async processing.
 * Mounted at /api/v1/diagnostics when NODE_ENV is not "production" (see routes/index.ts).
 */
export const diagnosticsRouter = Router();

diagnosticsRouter.get("/errors/operational", throwOperationalError);
diagnosticsRouter.get("/errors/unexpected", throwUnexpectedError);
diagnosticsRouter.get("/errors/async", throwAsyncError);

diagnosticsRouter.get("/event-loop", getEventLoop);
diagnosticsRouter.get("/processing", getProcessing);
diagnosticsRouter.get("/concurrency", getConcurrency);
diagnosticsRouter.get("/voice-pipeline", getVoicePipeline);
