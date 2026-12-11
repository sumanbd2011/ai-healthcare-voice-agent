import { createApp } from "./app.js";
import { config, getLoggableConfig, getLoggableDatabaseConfig } from "./config/index.js";
import { API_PREFIX, DEV_CHAT_PATH, DOCS_PATH, REALTIME_PATH, SHUTDOWN_TIMEOUT_MS, TWILIO_MEDIA_PATH } from "./constants/app.js";
import { createDependencies } from "./dependencies.js";
import { pingDatabase } from "./infrastructure/database/database.js";
import { describeDatabaseError } from "./infrastructure/database/database-errors.js";
import { waitForDatabase } from "./infrastructure/database/database-startup.js";
import { createPublicHostPolicy } from "./middleware/public-host-guard.middleware.js";
import { seedDoctors } from "./modules/doctors/doctor.seed.js";
import { createAppMessageRouter } from "./realtime-router.js";
import { createCallService } from "./modules/telephony/call-service.factory.js";
import { MaintenanceService } from "./services/maintenance.service.js";
import { logger } from "./utils/logger.js";
import { createWebSocketEndpoints } from "./websocket-endpoints.js";

const { host, port } = config.server;
const deps = createDependencies(config);

// Fail fast: refuse to start without a reachable database rather than serve errors.
// Migrations are NOT run here; they are a separate, deliberate step (npm run db:migrate).
if (deps.database !== null && config.database.provider === "sqlserver") {
  const { database } = deps;
  const target = config.database.sqlServer;
  try {
    const attempts = await waitForDatabase({
      ping: () => pingDatabase(database),
      describe: (error) => describeDatabaseError(error, target),
      onRetry: ({ attempt, delayMs, failure }) =>
        logger.warn(`Database not reachable (attempt ${attempt}): ${failure.code}. Retrying in ${delayMs} ms`),
    });
    logger.info("Connected to SQL Server", { ...getLoggableDatabaseConfig(config.database), attempts });
  } catch (error) {
    // DatabaseConnectionError messages are already classified and secret-free.
    logger.error(error instanceof Error ? error.message : "Database connection failed");
    await database.destroy();
    process.exit(1);
  }
}

// Fictional sample data so the API is explorable locally. In memory it is lost on restart, so it
// is seeded at every start. A database keeps its data, so seeding it is a deliberate command.
if (config.isDevelopment && config.database.provider === "memory") {
  const seeded = await seedDoctors(deps.doctorRepository);
  logger.info(`Seeded ${seeded} sample doctors (in-memory, development only)`);
} else if (config.isDevelopment) {
  logger.info("Sample doctors are not seeded automatically with SQL Server: run `npm run db:seed` once.");
}

const app = createApp(config, deps);

const server = app.listen(port, host, (error?: Error) => {
  // Express 5 passes listen errors (e.g. EADDRINUSE) to this callback.
  if (error) {
    logger.error("Failed to start HTTP server", { error });
    process.exit(1);
  }

  logger.info(`${config.appName} started`, getLoggableConfig());
  logger.info(`API URL     : http://localhost:${port}${API_PREFIX}`);
  logger.info(`Health URL  : http://localhost:${port}${API_PREFIX}/health (probes: /health/live, /health/ready)`);
  logger.info(`WebSocket   : ws://localhost:${port}${REALTIME_PATH}`);
  if (config.telephony.twilio !== null) {
    logger.info(`Twilio      : POST ${API_PREFIX}/telephony/twilio/voice, Media Streams ${TWILIO_MEDIA_PATH} (public: ${config.telephony.publicBaseUrl})`);
  }
  if (createPublicHostPolicy(config).active) {
    logger.info(`Tunnel guard: requests through ${config.telephony.publicBaseUrl} reach ONLY the Twilio webhooks and Media Streams (everything else: 404)`);
  }
  if (!config.isProduction) {
    logger.info(`API docs    : http://localhost:${port}${DOCS_PATH}`);
    logger.info(`Dev chat    : http://localhost:${port}${DEV_CHAT_PATH}/`);
  }
  logger.info("Webhook providers enabled", { providers: [...deps.webhookProviders.keys()] });
  if (config.auth.mode === "mock") {
    logger.warn("MOCK AUTHENTICATION ENABLED: identity comes from X-Dev-User-* headers. Development only.");
  }
  const { llm, limits } = config.agent;
  if (llm.provider === "openai" && limits.maxCostUsd > 0 && llm.inputUsdPerMillion === 0 && llm.outputUsdPerMillion === 0) {
    logger.warn("AGENT_MAX_CALL_COST_USD cannot stop a call: LLM_INPUT_USD_PER_MILLION and LLM_OUTPUT_USD_PER_MILLION are 0. Set the model's prices.");
  }
});

// Deletes expired tickets, idempotency keys and old transcript segments in small batches, and ends
// calls whose end was never reported (every minute, in the background).
const staleCalls = createCallService(config, deps);
const maintenance = new MaintenanceService([
  { name: "realtime-tickets", store: deps.realtimeTicketStore },
  { name: "idempotency-keys", store: deps.idempotencyStore },
  { name: "stale-calls", store: { deleteExpired: (limit) => staleCalls.endStaleCalls(limit) } },
  // Decision D11: transcript segments older than TRANSCRIPT_RETENTION_DAYS.
  { name: "transcript-retention", store: deps.transcriptRepository },
]);
maintenance.start();

// WebSockets share the HTTP server's port: they arrive as HTTP "upgrade" requests, routed by path
// to the realtime server (/ws/v1/realtime) or Twilio Media Streams (/ws/v1/twilio/media).
const websockets = createWebSocketEndpoints(config, deps, { router: createAppMessageRouter(config, deps) });
websockets.attach(server);

// The voice agent on calls (AGENT_ON_CALLS): load the model now, not when the first caller waits.
const warmUp = new AbortController();
void websockets.callAgents?.warmUp(warmUp.signal);

let isShuttingDown = false;

function shutdown(signal: string, exitCode = 0): void {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info(`${signal} received. Shutting down gracefully...`);
  warmUp.abort();
  const maintenanceStopped = maintenance.stop();

  // Don't let open keep-alive connections hold the process open forever.
  const forceExitTimer = setTimeout(() => {
    logger.error("Graceful shutdown timed out. Forcing exit.");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref();

  // WebSockets first (close code 1001), so clients learn the server is going away
  // instead of seeing a dropped connection; Media Streams record their call's end. Then stop
  // the HTTP server. The database pool goes last: in-flight requests (and a cleanup batch) may still need it.
  void websockets
    .close()
    .catch((error: unknown) => logger.error("Error while closing WebSocket server", { error }))
    .finally(() => {
      server.close((error) => {
        if (error) {
          logger.error("Error while closing HTTP server", { error });
          process.exit(1);
        }
        logger.info("HTTP server closed.");
        // The voice agents' last replies and handoffs, then the transcript segments of the calls
        // that just ended, are written before the pool closes.
        void maintenanceStopped
          .then(() => websockets.callAgents?.finishAll())
          .then(() => deps.transcriptService.settle())
          .then(closeDatabase)
          .finally(() => process.exit(exitCode));
      });
      server.closeIdleConnections();
    });
}

async function closeDatabase(): Promise<void> {
  if (deps.database === null) return;
  try {
    await deps.database.destroy();
    logger.info("Database connection pool closed.");
  } catch (error) {
    logger.error("Error while closing the database pool", { reason: describeDatabaseError(error).code });
  }
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// Last-resort safety nets: log, then exit, because the process may be in an unknown state.
process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled promise rejection", { reason });
  shutdown("unhandledRejection", 1);
});

process.on("uncaughtException", (error) => {
  logger.error("Uncaught exception", { error });
  shutdown("uncaughtException", 1);
});
