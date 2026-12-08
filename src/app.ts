import cors from "cors";
import express, { type Express } from "express";
import helmet from "helmet";

import { config } from "./config/index.js";
import { API_PREFIX, DEV_CHAT_PATH, DOCS_PATH, REQUEST_BODY_LIMIT, TWILIO_WEBHOOK_PATH, WEBHOOK_PATH } from "./constants/app.js";
import { getRoot } from "./controllers/system.controller.js";
import { createDependencies, type AppDependencies } from "./dependencies.js";
import type { AppConfig } from "./interfaces/app-config.interface.js";
import { createErrorHandler } from "./middleware/error-handler.middleware.js";
import { notFoundHandler } from "./middleware/not-found.middleware.js";
import { createPublicHostGuard, createPublicHostPolicy } from "./middleware/public-host-guard.middleware.js";
import { createRateLimiter } from "./middleware/rate-limit.middleware.js";
import { REQUEST_ID_HEADER, requestContext } from "./middleware/request-context.middleware.js";
import { requestLogger } from "./middleware/request-logger.middleware.js";
import { createDevChatRouter } from "./modules/dev-chat/dev-chat.routes.js";
import { createDocsRouter } from "./modules/docs/docs.routes.js";
import { createCallService } from "./modules/telephony/call-service.factory.js";
import { createTwilioWebhookRouter } from "./modules/telephony/twilio.routes.js";
import { createWebhookRouter } from "./modules/webhooks/webhook.routes.js";
import { WebhookService } from "./modules/webhooks/webhook.service.js";
import { createApiRouter } from "./routes/index.js";
import { DEV_USER_ID_HEADER, DEV_USER_ROLES_HEADER } from "./services/auth/auth-providers.js";

/**
 * Builds the Express application without starting a server,
 * so it can also be used by tests (which may pass a custom config and dependencies).
 *
 * Middleware order matters: requests flow top to bottom.
 */
export function createApp(
  appConfig: AppConfig = config,
  deps: AppDependencies = createDependencies(appConfig),
): Express {
  const app = express();

  // Behind a load balancer, trust exactly N proxy hops so req.ip / req.protocol are
  // the client's real values. Never `true`: anyone could then spoof X-Forwarded-For
  // and dodge the rate limiter.
  if (appConfig.server.trustProxyHops > 0) {
    app.set("trust proxy", appConfig.server.trustProxyHops);
  }

  // 1. Request context first: everything after it (logs, errors) can see the request ID.
  app.use(requestContext);

  // 2. Security and cross-cutting middleware
  app.use(helmet());
  //    Development tunnel guard: through a public PUBLIC_BASE_URL host (ngrok) only Twilio's
  //    webhooks are reachable; everything else is an ordinary 404 (before CORS: no preflights).
  app.use(createPublicHostGuard(createPublicHostPolicy(appConfig)));
  app.use(
    cors({
      origin: [...appConfig.cors.origins],
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "If-Match",
        "If-None-Match",
        "Idempotency-Key",
        REQUEST_ID_HEADER,
        ...(appConfig.auth.mode === "mock" ? [DEV_USER_ID_HEADER, DEV_USER_ROLES_HEADER] : []),
      ],
      exposedHeaders: [REQUEST_ID_HEADER, "Location", "ETag", "Idempotent-Replayed", "Retry-After", "RateLimit-Limit", "RateLimit-Remaining", "RateLimit-Reset"],
    }),
  );
  app.use(requestLogger);

  // 3. Development-only API docs and chat test client (before the rate limiter: they load
  //    static assets). Neither route exists in production.
  if (!appConfig.isProduction) {
    app.use(DOCS_PATH, createDocsRouter(appConfig));
    app.use(DEV_CHAT_PATH, createDevChatRouter());
  }

  // 4. Rate limiting, before body parsing so rejected requests cost as little as possible.
  //    Health checks are exempt: load balancers poll them constantly.
  app.use(
    API_PREFIX,
    createRateLimiter({
      windowMs: appConfig.rateLimit.windowMs,
      maxRequests: appConfig.rateLimit.maxRequests,
      store: deps.rateLimitStore,
      skip: (req) => req.path === "/health" || req.path.startsWith("/health/"),
    }),
  );

  // 5. Webhooks BEFORE the JSON parser: signature checks need the untouched raw body.
  app.use(WEBHOOK_PATH, createWebhookRouter(new WebhookService(deps.webhookProviders, deps.webhookHandlers, deps.idempotencyStore)));

  //    Twilio webhooks likewise (form-urlencoded, signed): only when Twilio is configured, else 404.
  if (appConfig.telephony.twilio !== null) {
    app.use(TWILIO_WEBHOOK_PATH, createTwilioWebhookRouter(appConfig.telephony, appConfig.telephony.twilio, createCallService(appConfig, deps)));
  }

  // 6. Body parsing (size-limited) for everything else
  app.use(express.json({ limit: REQUEST_BODY_LIMIT }));
  app.use(express.urlencoded({ extended: true, limit: REQUEST_BODY_LIMIT }));

  // 7. Routes
  app.get("/", getRoot);
  app.use(API_PREFIX, createApiRouter(appConfig, deps));

  // 8. Fallbacks: these must be registered last
  app.use(notFoundHandler);
  app.use(createErrorHandler(appConfig));

  return app;
}
