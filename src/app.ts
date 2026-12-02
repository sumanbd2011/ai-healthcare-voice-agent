import cors from "cors";
import express, { type Express } from "express";
import helmet from "helmet";

import { config } from "./config/index.js";
import { API_PREFIX, REQUEST_BODY_LIMIT } from "./constants/app.js";
import { getRoot } from "./controllers/system.controller.js";
import { errorHandler } from "./middleware/error-handler.middleware.js";
import { notFoundHandler } from "./middleware/not-found.middleware.js";
import { requestLogger } from "./middleware/request-logger.middleware.js";
import type { AppConfig } from "./interfaces/app-config.interface.js";
import { createApiRouter } from "./routes/index.js";

/**
 * Builds the Express application without starting a server,
 * so it can also be used by tests (which may pass a custom config).
 *
 * Middleware order matters: requests flow top to bottom.
 */
export function createApp(appConfig: AppConfig = config): Express {
  const app = express();

  // 1. Security and cross-cutting middleware
  app.use(helmet());
  app.use(
    cors({
      origin: [...appConfig.cors.origins],
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      allowedHeaders: ["Content-Type", "Authorization"],
    }),
  );
  app.use(requestLogger);

  // 2. Body parsing
  app.use(express.json({ limit: REQUEST_BODY_LIMIT }));
  app.use(express.urlencoded({ extended: true, limit: REQUEST_BODY_LIMIT }));

  // 3. Routes
  app.get("/", getRoot);
  app.use(API_PREFIX, createApiRouter(appConfig));

  // 4. Fallbacks: these must be registered last
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
