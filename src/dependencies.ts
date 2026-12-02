import type { AppConfig } from "./interfaces/app-config.interface.js";
import type { AuthProvider } from "./interfaces/auth.interface.js";
import type { IdempotencyStore } from "./interfaces/idempotency.interface.js";
import { InMemoryRateLimitStore, type RateLimitStore } from "./middleware/rate-limit.middleware.js";
import { InMemoryDoctorRepository, type DoctorRepository } from "./modules/doctors/doctor.repository.js";
import { ConnectionManager } from "./modules/realtime/connection-manager.js";
import { createDefaultWebhookHandlers, type WebhookHandlerRegistry } from "./modules/webhooks/webhook-handlers.js";
import { createWebhookProviders, type WebhookProviderRegistry } from "./modules/webhooks/webhook-providers.js";
import { createAuthProvider } from "./services/auth/auth-providers.js";
import { InMemoryIdempotencyStore } from "./services/idempotency.service.js";

/**
 * Everything with state or an external boundary, created in one place (composition root).
 * When SQL Server or Redis arrive, only this file changes: swap the in-memory
 * implementations for real ones behind the same interfaces. Tests pass overrides.
 */
export interface AppDependencies {
  readonly doctorRepository: DoctorRepository;
  readonly authProvider: AuthProvider;
  readonly rateLimitStore: RateLimitStore;
  readonly idempotencyStore: IdempotencyStore;
  readonly webhookProviders: WebhookProviderRegistry;
  readonly webhookHandlers: WebhookHandlerRegistry;
  /** Live WebSocket connections and channel subscriptions (this instance only). */
  readonly connectionManager: ConnectionManager;
}

export function createDependencies(appConfig: AppConfig, overrides: Partial<AppDependencies> = {}): AppDependencies {
  return {
    doctorRepository: overrides.doctorRepository ?? new InMemoryDoctorRepository(),
    authProvider: overrides.authProvider ?? createAuthProvider(appConfig),
    rateLimitStore: overrides.rateLimitStore ?? new InMemoryRateLimitStore(),
    idempotencyStore: overrides.idempotencyStore ?? new InMemoryIdempotencyStore(),
    webhookProviders: overrides.webhookProviders ?? createWebhookProviders(appConfig),
    webhookHandlers: overrides.webhookHandlers ?? createDefaultWebhookHandlers(),
    connectionManager: overrides.connectionManager ?? new ConnectionManager(),
  };
}
