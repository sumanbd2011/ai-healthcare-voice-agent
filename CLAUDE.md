# CLAUDE.md: voice-service

Backend for an **AI Healthcare Voice Agent**, a learning project built one step at a time
(one "day" per step). Code must stay production-quality while remaining easy to follow.

## Stack
- Windows 11, Node.js (v26), TypeScript `strict` (+ `noUncheckedIndexedAccess`, `verbatimModuleSyntax`), ES Modules (`.js` import specifiers)
- Express 5, Zod 4, Helmet, CORS, swagger-ui-express, dotenv, `ws` (plain WebSocket, chosen because Twilio Media Streams is plain WebSocket)
- Tests: `node:test` + `node:assert/strict`, run through `tsx`
- **Not integrated yet** (do not add unless the step asks): SQL Server, OpenAI, Deepgram, ElevenLabs, Twilio

## Folder structure
| Path | Purpose |
|---|---|
| `src/server.ts` | Entry point: builds deps, seeds dev data, listens, attaches WebSocket server, graceful shutdown |
| `src/app.ts` | `createApp(config, deps)`: middleware order + routes, no `listen` |
| `src/dependencies.ts` | Composition root: creates every store/provider (`createDependencies(config, overrides)`) |
| `src/config/` | Env loading + validation (`EnvReader`, `loadConfig`, production checks) |
| `src/constants/` | App constants, HTTP status codes, error codes |
| `src/interfaces/`, `src/types/` | Shared interfaces/types (`express.d.ts` adds `req.auth`, `req.validated`) |
| `src/middleware/` | Request context, logging, auth, rate limit, validation, 404/405/415, error handler |
| `src/routes/` | `/api/v1` router (system routes + module routers) |
| `src/controllers/` | System (root/health/info) controller |
| `src/services/` | Day 3 async services, auth providers, idempotency store |
| `src/repositories/` | Generic `InMemoryRepository` |
| `src/utils/` | API response helpers, `AppError`, logger + redaction, async/timing, pagination, common Zod schemas |
| `src/modules/doctors/` | Doctors REST resource (entity, schemas/DTOs, mapper, repository, service, controller, routes, seed) |
| `src/modules/webhooks/` | Generic signed-webhook pipeline (providers, HMAC verifier, handlers, service) |
| `src/modules/realtime/` | WebSocket server at `/ws/v1/realtime`: upgrade checks, ConnectionManager, message router + handlers, heartbeat, backpressure, audio stream tracker |
| `src/modules/docs/` | OpenAPI 3.1 generated from Zod + Swagger UI (dev only) |
| `src/modules/diagnostics/` | Async/event-loop demo endpoints (dev only) |
| `src/examples/` | Runnable lessons (TypeScript fundamentals, async, realtime ws client) |
| `tests/` | `api/`, `services/`, `utils/` tests + `helpers/`; own `tests/tsconfig.json` (not emitted) |
| `docs/` | One beginner-friendly guide per step: `week-XX-day-YY.md` |

## Conventions (follow these)
- **Responses**: `sendSuccess`, `sendPaginated`, `sendNoContent` (`utils/api-response.ts`).
  Success `{ success: true, message, data, timestamp }` (+ `pagination`); error `{ success: false, message, error: { code, details?, requestId?, stack? }, timestamp }`.
- **Errors**: throw `AppError` (static helpers: `badRequest`, `validation`, `unauthorized`, `forbidden`, `notFound`, `conflict`, `methodNotAllowed`, `unsupportedMediaType`, `tooManyRequests`, `invalidSignature`, `internal`) with codes from `constants/error-codes.ts`.
  `createErrorHandler(appConfig)` normalizes everything; stack only for 5xx outside production; unknown errors get a generic message.
- **Config**: read env only in `src/config/` via `EnvReader`; all issues collected, then `ConfigValidationError`. Secrets never echoed or logged (`getLoggableConfig`).
- **Logging**: `logger` from `utils/logger.ts` (structured, level-filtered, redacts sensitive keys, adds `requestId` automatically). Never log request bodies, query strings or PHI; log IDs.
- **Request ID**: `requestContext` middleware (first in the chain) sets `X-Request-Id` and stores it in `AsyncLocalStorage`.
- **Validation**: Zod schemas per route bundled as `{ params?, query?, body? }` → `validateRequest(schemas)`; read typed data with `getValidated(req, schemas)` (Express 5 `req.query` is read-only). All failures → `422 VALIDATION_ERROR` with `details.issues[]`. Bodies use `z.strictObject`.
- **Entity / DTO / mapper**: entities never leave the service layer; controllers return DTOs built by explicit field copying (`doctor.mapper.ts`). DTO types are `z.output<typeof schema>`.
- **Wiring**: stateful things live in `AppDependencies`; swap implementations there only. Tests call `createApp(loadConfig({...}), createDependencies(config, overrides))` on port 0.
- **Dev-only routes**: `/api/v1/docs` and `/api/v1/diagnostics` are mounted only when `!isProduction`.
- **Middleware order** (`app.ts`): requestContext → helmet → cors → requestLogger → docs (dev) → rate limiter (skips `/health`) → **webhooks (raw body, before `express.json`)** → body parsers → routes → 404 → error handler.
- **Auth providers** receive only headers (`AuthRequest`), so HTTP routes and WebSocket upgrades share them.
- **Auth**: `AUTH_MODE` = `mock` (dev default; `X-Dev-User-Id` / `X-Dev-User-Roles` headers) or `disabled` (prod default; always 401). Roles: patient, doctor, admin. `authorize(...roles)` on routes; ownership rules in services.
  Production guards: config rejects `AUTH_MODE=mock`, non-https CORS origins and the dev webhook secret; `MockAuthProvider` throws in production.
- **Webhooks**: verify signature → parse/validate → idempotency claim (`provider:eventId`) → handler. Duplicate → 200 `duplicate`; in progress → 409; handler failure releases the key (500). No secret in production → provider not registered (404).
- **WebSocket** (`createRealtimeServer(config, deps)`, noServer mode): path/shutdown/Origin (CORS list; absent Origin allowed)/capacity/auth checked at upgrade → HTTP error, never accept-then-close.
  JSON `{ type, id?, payload }`; add message types via `MessageRouter.on(schema, handler)` only. Errors use REST error codes; 5 violations → 1008; flood → 1008; >maxPayload → 1009; handler crash → 1011; slow client → droppable skipped / 1013; shutdown → 1001. Never log payloads or audio.
- No enums or constructor parameter properties; use `as const` arrays/objects. Use `import type` for types.

## npm scripts
| Script | What it does |
|---|---|
| `npm run dev` | `tsx watch src/server.ts` (dev server, seeds 10 fictional doctors) |
| `npm run build` | `tsc` → `dist/` |
| `npm start` | `node dist/server.js` |
| `npm run typecheck` | `tsc --noEmit` for `src` and `tests` |
| `npm test` | `tsx --test --test-concurrency=2 "tests/**/*.test.ts"` (limited parallelism keeps the Day 3 timer tests reliable) |
| `npm run examples` | TypeScript fundamentals lessons |
| `npm run examples:async` | Async/event-loop lessons (`-- <name>` for one) |
| `npm run examples:ws` | Streams 50 simulated 20 ms audio frames to a running dev server (`-- <ws url>` to override) |

## Rules
- Analyze existing code before changing it; preserve existing behavior and tests.
- Minimal, focused changes; don't modify unrelated files; no unnecessary dependencies.
- No `any` in source code (strict TypeScript); comments only where the reason isn't obvious.
- `npm run typecheck`, `npm run build` and `npm test` must all pass before a step is done.
- Dev-only features must be unreachable in production (and tested as such).
- Never commit `.env` or secrets; never put secrets or PHI in logs or responses.
- Each step gets one `docs/week-XX-day-YY.md` in beginner-friendly English (Mermaid diagrams, examples).
- Windows: use ports other than 3000 for ad-hoc runs (the user's dev server often holds 3000); in PowerShell use `curl.exe`.

## Known future work
- Rate limiting behind ngrok/cloud proxies: set `TRUST_PROXY_HOPS` correctly so `req.ip` is the real client.
- Twilio Media Streams: `/ws/v1/twilio/media` path, `X-Twilio-Signature` on the upgrade, `event`-based message adapter (connected/start/media/mark/stop).
- Twilio webhooks: `application/x-www-form-urlencoded` bodies; `X-Twilio-Signature` validation (HMAC-SHA1 over the exact **public URL** + sorted params, Auth Token) via a new `WebhookSignatureVerifier` + `TwilioWebhookProvider`.
- Replace in-memory stores (doctor repository, idempotency, rate limit; WebSocket broadcasts via Redis pub/sub) with SQL Server / Redis behind the existing interfaces.
- Real JWT `AuthProvider` to replace the mock.

## Progress log
- **Week 1 Day 1**: Project setup: Express 5 + TypeScript ESM skeleton, server entry, env config.
- **Week 1 Day 2**: Clean architecture foundation: validated config, `AppError` + error middleware, standard API responses, health/info APIs, logger.
- **Week 1 Day 3**: Async lab: event loop, sequential vs parallel, concurrency limiter, timeouts/cancellation, voice pipeline simulation, dev diagnostics, 66 tests.
- **Week 1 Day 4**: REST + webhooks: Doctors CRUD with Zod/DTOs/pagination, RBAC with mock auth, rate limiting, request IDs, signed idempotent webhooks, OpenAPI docs; 135 tests passing.
- **Week 1 Day 5**: WebSocket foundation (`ws`): secure upgrade, typed protocol + router, heartbeat, backpressure, limits, close codes, simulated audio stream, example client; 167 tests passing.
- **Next: Week 1 Day 6**: mini project.
