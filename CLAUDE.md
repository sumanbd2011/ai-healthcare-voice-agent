# CLAUDE.md: voice-service

Backend for an **AI Healthcare Voice Agent**, a learning project built one step at a time
(one "day" per step). Code must stay production-quality while remaining easy to follow.

## Stack
- Windows 11, Node.js (v26), TypeScript `strict` (+ `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `lib: ESNext.Temporal`), ES Modules (`.js` import specifiers)
- Dates/time zones: the built-in **`Temporal`** API (Node 26; decision D7, no Luxon)
- Express 5, Zod 4, Helmet, CORS, swagger-ui-express, dotenv, `ws` (plain WebSocket, chosen because Twilio Media Streams is plain WebSocket)
- Tests: `node:test` + `node:assert/strict`, run through `tsx`
- SQL Server via **Kysely** (`MssqlDialect`: tedious driver + tarn pool), migrations with Kysely's `Migrator` (`kysely/migration`). Doctors, availability, appointments, patients, chat, realtime tickets and webhook idempotency use SQL Server (`SqlServer*`); rate limit and presence stay in memory (Redis later)
- **Not integrated yet** (do not add unless the step asks): OpenAI, Deepgram, ElevenLabs, Twilio

## Folder structure
| Path | Purpose |
|---|---|
| `src/server.ts` | Entry point: builds deps, seeds dev data (memory provider only), listens, attaches WebSocket server, starts `MaintenanceService`, graceful shutdown |
| `src/app.ts` | `createApp(config, deps)`: middleware order + routes, no `listen` |
| `src/dependencies.ts` | Composition root: creates every store/provider (`createDependencies(config, overrides)`) |
| `src/realtime-router.ts` | `createAppMessageRouter(config, deps, options)`: core + chat WebSocket handlers (passed to the realtime server by `server.ts`) |
| `src/config/` | Env loading + validation (`EnvReader`, `loadConfig`, production checks) |
| `src/constants/` | App constants, HTTP status codes, error codes |
| `src/interfaces/`, `src/types/` | Shared interfaces/types (`express.d.ts` adds `req.auth`, `req.validated`) |
| `src/middleware/` | Request context, logging, auth, rate limit, validation, 404/405/415, error handler |
| `src/routes/` | `/api/v1` router (system routes, `health.routes.ts` = `/health/live` + `/health/ready`, module routers) |
| `src/infrastructure/database/` | `createDatabase` (Kysely + pool), `pingDatabase`, `createDatabaseHealthCheck`, `database.types.ts` (Kysely table types, PascalCase columns), `describeDatabaseError` (classified, secret-free), `waitForDatabase` (startup retry/backoff), `runQuery` / `getUniqueViolation` / `DatabaseQueryError` (log-safe query errors), `query-helpers.ts` (`escapeLikePattern`, `isGuid`, ROWVERSION ↔ hex), `migrator.ts`, `migrate.cli.ts`, `seed.cli.ts`, `database-cli.ts`, `migrations/` (explicit ordered list in `index.ts`) |
| `src/controllers/` | System (root/health/info) controller |
| `src/services/` | Day 3 async services, auth providers, idempotency stores (memory + `idempotency.sqlserver.store.ts`), `maintenance.service.ts` (batched expired-row cleanup) |
| `src/repositories/` | Generic `InMemoryRepository`; `repository-errors.ts` (`RepositoryError` base: `DuplicateKeyError`, `VersionMismatchError`, `RangeOverlapError`, `InvalidStateError`) |
| `src/utils/` | API response helpers, `AppError`, logger + redaction, async/timing, pagination, common Zod schemas, `conditional-request.ts` (ETag / If-Match), `keyed-mutex.ts` (in-memory per-key lock) |
| `src/modules/doctors/` | Doctors REST resource (entity, schemas/DTOs, mapper, repository interface + in-memory, `doctor.sqlserver.repository.ts`, service, controller, routes, idempotent seed) |
| `src/modules/availability/` | Clinic time + doctor availability: `clinic-time.ts` (Temporal: expand weekly rules per local date, subtract ranges), repository interface + in-memory, `availability.sqlserver.repository.ts`, schemas, service (RBAC, private reasons), controller, routes (`/doctors/:id/availability`, `/availability/intervals`, `/time-off`, `/settings/clinic`) |
| `src/modules/appointments/` | Appointments: repository interface + in-memory (`KeyedMutex` per doctor), `appointment.sqlserver.repository.ts`, schemas, `appointment.mapper.ts` (`toAppointmentResponse`, shared with the dashboard), service (slot grid, Idempotency-Key, RBAC, `isTreatingDoctor`), controller, routes (`/appointments`, `/doctors/:id/slots`) |
| `src/modules/dashboard/` | `GET /me` + `GET /dashboard/summary` (schemas, read-only service over the doctor/patient/availability/appointment repositories, routes) |
| `src/modules/patients/` | Patients (PHI): entity, masking, schemas, mapper, repository interfaces + in-memory, `patient.sqlserver.repository.ts` (+ `PhiAccessLog`), service (RBAC, audited reveal), controller, routes |
| `src/modules/webhooks/` | Generic signed-webhook pipeline (providers, HMAC verifier, handlers, service) |
| `src/modules/realtime/` | WebSocket server at `/ws/v1/realtime`: upgrade checks, ConnectionManager, message router + handlers, channel authorization, one-time tickets (memory + `realtime-ticket.sqlserver.store.ts` + `POST /realtime/tickets`), heartbeat, backpressure, audio stream tracker |
| `src/modules/chat/` | Chat: rooms + messages (entity, schemas, mapper, repository interfaces + in-memory, `chat.sqlserver.repository.ts`, service, controller, routes), WebSocket handlers (`chat.realtime.ts`), `PresenceTracker` |
| `src/modules/telephony/` | Twilio: `twilio-signature.ts` (documented HMAC-SHA1 scheme, URL variants), `twilio-signature.verifier.ts`, `twilio.routes.ts` (`/api/v1/telephony/twilio/*`, form-urlencoded, before the body parsers), `twilio.schemas.ts`, `twiml.ts`; `simulator/` (`TwilioWebhookSimulator`, `simulate-call.cli.ts`): Twilio played locally, no account |
| `src/modules/dev-chat/` + `public/dev-chat/` | Dev-only browser chat client at `/dev/chat/` (static HTML/CSS/JS, no inline scripts) |
| `src/modules/docs/` | OpenAPI 3.1 generated from Zod + Swagger UI (dev only); `system.schemas.ts` (docs schemas for health/info, compile-time checked against `system.interface.ts`); `openapi.export.ts` + `openapi-export.cli.ts` → committed root `openapi.json` |
| `src/modules/diagnostics/` | Async/event-loop demo endpoints (dev only) |
| `src/examples/` | Runnable lessons (TypeScript fundamentals, async, realtime ws client) |
| `tests/` | `api/`, `services/`, `utils/` unit/API tests (no DB) + `integration/` (SQL Server, `VoiceAgentTest` only) + `contracts/` (shared repository contract suites, run by one memory runner in `services/` and one SQL runner in `integration/`) + `helpers/` (`fake-time.ts`, `ws-client.ts`, `realtime-server.ts`, `production-env.ts`, `integration.ts`, `capture-output.ts`); own `tests/tsconfig.json` (not emitted) |
| `docs/` | `ROADMAP.md`, `USER-ACTIONS.md`; one beginner-friendly guide per step: `week-XX-day-YY.md` (Week 1–2.0), `phase-XX/step-X.Y.md` (roadmap); `week-01-summary.md` |

## Conventions (follow these)
- **Responses**: `sendSuccess`, `sendPaginated`, `sendNoContent` (`utils/api-response.ts`).
  Success `{ success: true, message, data, timestamp }` (+ `pagination`); error `{ success: false, message, error: { code, details?, requestId?, stack? }, timestamp }`.
- **Errors**: throw `AppError` (static helpers: `badRequest`, `validation`, `unauthorized`, `forbidden`, `notFound`, `conflict` (optional code, e.g. `SLOT_UNAVAILABLE`), `preconditionFailed`, `preconditionRequired`, `methodNotAllowed`, `unsupportedMediaType`, `tooManyRequests`, `invalidSignature`, `internal`) with codes from `constants/error-codes.ts`.
  `createErrorHandler(appConfig)` normalizes everything; stack only for 5xx outside production; unknown errors get a generic message.
- **Config**: read env only in `src/config/` via `EnvReader`; all issues collected, then `ConfigValidationError`. Secrets never echoed or logged (`getLoggableConfig`).
- **Database config**: `DATA_PROVIDER` = `memory` (dev/test default; DB_* ignored) or `sqlserver` (production default and required). `config.database` is a discriminated union (`sqlServer` only when provider is sqlserver). `NODE_ENV=test` reads `TEST_DB_NAME` (must contain "test", differ from `DB_NAME`), never `DB_NAME`. `DB_HOST` is host/IP only (no `HOST\INSTANCE`). Production: `DB_ENCRYPT=true`, `DB_TRUST_SERVER_CERTIFICATE=false`. Production test fixtures spread `PRODUCTION_ENV` / `PRODUCTION_DB_ENV` (`tests/helpers/production-env.ts`).
- **Database access**: the single Kysely instance is `deps.database` (created in `createDependencies` only for sqlserver; lazy, connects on first query). Never concatenate input into SQL; never pass user input to `sql.raw`/`sql.lit`/`sql.id`. Never log or return raw driver/SQL error text (may contain data): use `describeDatabaseError(...).code/message`. `server.ts`: `waitForDatabase` before listen (transient errors retried 0.5/1/2/4 s, permanent ones fail fast, exit 1); shutdown order WebSockets → HTTP → `database.destroy()`.
- **Repositories**: one interface per resource, an in-memory and a SQL Server implementation, both proven by one contract suite (`tests/contracts/`); `createDependencies` picks by `DATA_PROVIDER`. Both throw `DuplicateKeyError { field }` (unique rules, case-insensitive like the `_CI_` collation) and `VersionMismatchError`; a missing record is `undefined`/`false`. SQL repositories: typed Kysely only, explicit row ↔ entity mapping, `OUTPUT inserted.*`, sort columns from an allow-list + `Id` tie-break, `escapeLikePattern` for search, 2627/2601 → `DuplicateKeyError` via `getUniqueViolation` (constraint name only), every other driver error → `DatabaseQueryError` (no SQL text, no `cause`). JS `Date` parameters are sent as DATETIME2 (`createDatabase` maps tedious `TYPES.DateTime`).
- **IDs**: SQL Server generates them (`NEWSEQUENTIALID()`); repositories return lowercase and look GUIDs up case-insensitively. `:id` params and WebSocket `roomId` use `z.guid()`, not strict `z.uuid()`. User/client identifier columns use `COLLATE Latin1_General_100_BIN2` (case-sensitive, like memory).
- **Optimistic concurrency**: entities carry `version` (ROWVERSION as 16 uppercase hex; in memory a counter in the same format). Single-resource responses set a strong `ETag`; PUT/PATCH/DELETE accept optional `If-Match` (`parseIfMatch`: `*`, lists, weak tags never match, malformed → 400). Stale → `412 PRECONDITION_FAILED` (checked before 409); missing → 404. The repository checks atomically (`WHERE Id = @id AND RowVersion IN (...)`). Creating a resource whose client has no version yet (the first weekly schedule) uses `If-None-Match: *` (only `*`; with If-Match → 400): `writePrecondition` → `WritePrecondition` (`exists`/`absent`/`versions`) checked by the repository under the same lock as the write. CORS allows `If-Match` + `If-None-Match` and exposes `ETag`.
- **Seeding**: `seedDoctors` is idempotent (skips existing emails). `server.ts` seeds only the memory provider; SQL Server uses `npm run db:seed` (refuses production and pending migrations).
- **Migrations**: TypeScript files in `src/infrastructure/database/migrations/` named `yyyy_mm_dd_nnn_description.ts`, each with `up` + `down`, registered in `migrations/index.ts`; plain T-SQL via the `sql` tag; named constraints (`PK_`/`UQ_`/`CK_`/`DF_`/`IX_`); never import app code; never edit one that has run. History table `dbo.SchemaMigrations`. Never run at app startup.
- **Health**: `GET /health` unchanged; `/health/live` never touches dependencies; `/health/ready` runs `deps.healthChecks` (2 s timeout each) → 200 or 503 `SERVICE_UNAVAILABLE` with `details.checks` (reason codes only outside production). Add new dependencies as `HealthCheck`s.
- **Logging**: `logger` from `utils/logger.ts` (structured, level-filtered, redacts sensitive keys, adds `requestId` automatically). Never log request bodies, query strings or PHI; log IDs.
- **Request ID**: `requestContext` middleware (first in the chain) sets `X-Request-Id` and stores it in `AsyncLocalStorage`.
- **Validation**: Zod schemas per route bundled as `{ params?, query?, body? }` → `validateRequest(schemas)`; read typed data with `getValidated(req, schemas)` (Express 5 `req.query` is read-only). All failures → `422 VALIDATION_ERROR` with `details.issues[]`. Bodies use `z.strictObject`.
- **Entity / DTO / mapper**: entities never leave the service layer; controllers return DTOs built by explicit field copying (`doctor.mapper.ts`). DTO types are `z.output<typeof schema>`.
- **Wiring**: stateful things live in `AppDependencies`; swap implementations there only. Tests call `createApp(loadConfig({...}), createDependencies(config, overrides))` on port 0.
- **Dev-only routes**: `/api/v1/docs`, `/api/v1/diagnostics` and `/dev/chat` are mounted only when `!isProduction`.
- **OpenAPI contract**: every `/api/v1` route (except dev-only docs/diagnostics) must be in `buildOpenApiDocument`; `tests/api/openapi-contract.test.ts` compares the Express route table with the document both ways, fails on a stale `openapi.json`, and enforces the list rules (`paginationQueryShape`, `sortOrder` asc|desc, `pagination` block). After changing a route or schema run `npm run openapi:export` and commit `openapi.json` (built from a fixed config, never `.env`).
- **Dashboard**: `/me` (any role: roles, clinic `timeZone`, linked `patientId`/`doctorId`). `/dashboard/summary?date` = one LOCAL clinic day (Temporal midnight → next midnight, 23/25 h on DST days; default today in the clinic): counts via `findPage(pageSize 1).totalRecords`, next ≤ 10 booked from max(now, midnight), doctors working = weekly hours that date minus time-off (sorted by last name). Staff/admin = clinic scope, doctor = own scope, patient 403; `no-store`.
- **Middleware order** (`app.ts`): requestContext → helmet → cors → requestLogger → docs + dev chat (dev) → rate limiter (skips `/health` and `/health/*`) → **webhooks (raw body, before `express.json`)** → body parsers → routes → 404 → error handler.
- **Auth providers** receive only headers (`AuthRequest`), so HTTP routes and WebSocket upgrades share them.
- **Auth**: `AUTH_MODE` = `mock` (dev default; `X-Dev-User-Id` / `X-Dev-User-Roles` headers) or `disabled` (prod default; always 401). Roles: patient, doctor, staff (receptionist), admin. "Any role" routes use `authorize(...ROLES)`. `authorize(...roles)` on routes; ownership rules in services.
  Production guards: config rejects `AUTH_MODE=mock`, non-https CORS origins and the dev webhook secret; `MockAuthProvider` throws in production.
- **Webhooks**: verify signature → parse/validate → idempotency claim (`provider:eventId`) → handler. Duplicate → 200 `duplicate`; in progress → 409; handler failure releases the key (500). No secret in production → provider not registered (404).
- **WebSocket** (`createRealtimeServer(config, deps, { router })`, noServer mode): path/shutdown/Origin (CORS list or same host; absent Origin allowed)/capacity/auth checked at upgrade → HTTP error, never accept-then-close.
  Auth = headers (AuthProvider) or `?ticket=` (one-time, user-bound, `REALTIME_TICKET_TTL_MS` default 30 s, consumed on use, hashed at rest, never logged; ticket + different header user → 401).
  JSON `{ type, id?, payload }`; add message types via `MessageRouter.on(schema, handler)` only. Errors use REST error codes; 5 violations → 1008; flood → 1008; >maxPayload → 1009; handler crash → 1011; slow client → droppable skipped / 1013; shutdown → 1001. Never log payloads or audio.
  Generic `subscribe` goes through a `ChannelAuthorizer`: `chat.`/`presence.` reserved; demo channels dev-only; default denies all.
- **Chat storage (SQL)**: `ChatRooms.LastSequence` is the per-room counter: `append` = one transaction (`UPDATE … SET LastSequence += 1 OUTPUT` + `INSERT`), so sequences are gap-free; `UQ_ChatMessages_ClientMessageId` makes retries idempotent; `UX_ChatRooms_DirectKey` (filtered unique, `smaller|larger` member IDs) allows one direct room per pair (`DuplicateKeyError("members")` → 409 with `roomId`); `addMembers` locks the room row (`UPDLOCK, HOLDLOCK`). Deleting a room cascades.
- **Patients / PHI**: `dateOfBirth`, `phone`, `email` are MASKED in every response (`patient.mapper.ts`, `maskedFields`); `POST /patients/:id/reveal {field}` writes `PhiAccessLog` (who/field/when/requestId, never the value, no FK, append-only) BEFORE returning the value (fail closed). All patient responses `Cache-Control: no-store`. RBAC: staff/admin all; patient own record only (`userId`; missing and not-yours → same 403); doctors read + reveal only patients with a booked appointment with them (`PatientService` gets `isTreatingDoctor` from `AppointmentService`), no list/lookup. MRN = `CONCAT('MRN-', FORMAT(NEXT VALUE FOR dbo.PatientMrnSequence, 'D6'))` column DEFAULT (never written by the app; memory: per-repo counter). Phone indexed, not unique (family lookup). `?search=` → MRN / E.164 phone exact, else name contains (`classifyPatientSearch`). Logger redacts PHI keys (`redact.ts`); log `patientId` only; PHI travels in query strings or bodies, never in paths.
- **Clinic time / availability**: `CLINIC_TIMEZONE` (IANA, canonicalized, default `Asia/Dhaka`; offsets refused). Weekly hours = LOCAL wall-clock rules (`DoctorWeeklyHours` `TIME(0)`, ISO day 1-7), expanded per local date with Temporal (`compatible`: nonexistent → forward, ambiguous → earlier); never add 24 h. Time-off = UTC half-open ranges (`DATETIME2(3)`), API inputs need an offset/Z. Responses give UTC + `local*` with offset. Writes (schedule PUT with If-Match, time-off add) lock the doctor row (`UPDLOCK, HOLDLOCK`) as a per-doctor mutex; overlap → `RangeOverlapError` → 409 `conflictingTimeOffId`. Writers: staff/admin/own doctor; reasons hidden from others. Computed views (`/intervals`) get no strong ETag. Availability rows cascade on doctor delete.
- **Appointments**: fixed slot grid (`slotsOf`: from each weekly interval's start, `slotMinutes` long; time-off/booked/past remove whole slots). Booking must start on a free future grid slot: off-grid/outside hours/past → 422; taken/time-off → 409 `SLOT_UNAVAILABLE`. No double booking: book/reschedule = transaction locking the doctor row (memory: `KeyedMutex`) + overlap check, backed by `UX_Appointments_DoctorId_StartsAt_Booked` (filtered unique `WHERE Status='booked'`; 2601 → `DuplicateKeyError("startsAt")` → 409). `POST /appointments` requires `Idempotency-Key` (400 if missing/invalid; unique per `CreatedBy`; SHA-256 of the normalized body: same → replay 201 + `Idempotent-Replayed: true`, different → 422 `IDEMPOTENCY_KEY_REUSED`). Reschedule = PATCH with REQUIRED If-Match (428 `PRECONDITION_REQUIRED`); cancel = idempotent POST `/cancel` (If-Match optional); cancelled/started → 409. RBAC: staff/admin all; patient own (book/reschedule/cancel); doctor own (read/cancel, never reschedule, even with a second role); not-yours = missing = 403. A slot conflict on POST first re-checks the Idempotency-Key (a retry racing its own first attempt → replay). `no-store`; never log `reason`. Appointments cascade on doctor/patient delete.
- **Expiring stores (tickets, idempotency keys)**: implement `ExpiringStore.deleteExpired(limit)`; one contract suite (`tests/contracts/expiring-stores.contract.ts`). SQL: ticket consume = one `DELETE … OUTPUT deleted.* WHERE TokenHash = @h AND ExpiresAt > @now` (only the SHA-256 is stored); idempotency `begin` = `INSERT` guarded by `PK_IdempotencyKeys` (2627 → read the winner; expired → delete + re-claim, max 3 attempts). Time comes from an injected `now()` passed as a parameter (not `SYSUTCDATETIME()`), so contract tests move a manual clock. `MaintenanceService` (server.ts) runs every 60 s: `DELETE TOP (500)` until a short batch, max 20 batches per store per run, `setTimeout` chaining (no overlap), `unref`, `stop()` before the pool closes; failures log a reason code only. `TOP (n)` is inlined by Kysely: validate with `topLimit()` outside `runQuery`.
- **Chat**: membership checked in `ChatService` on every join/send/history (non-member and missing room → same 403; admins may add members, not read). Per-room `sequence` assigned atomically; `(roomId, senderId, clientMessageId)` is the idempotency key (retry → original ack, `duplicate: true`). Resume: `chat.join { lastSequence }` replays ≤ 100, else `too_many` + REST `afterSequence`. Live `chat.message`/typing/presence are droppable. Typing throttled per user per room (2 s), never stored. Presence counts connections per user; updates go only to room-mates. Per-user `chat.send` limit uses `RateLimitStore` with the realtime limit. Never log message text.
- **Timing tests**: use `withFakeTime` (`tests/helpers/fake-time.ts`: mocked `setTimeout`/`Date`/`performance.now`) and assert exact timelines; real-time tests are only a few clearly named "(real timing smoke)" ones. `delay()` must stay on the global `setTimeout` (mock timers don't see `node:timers/promises`). Realtime tests prove "nothing else arrived" with a barrier message, not sleeps.
- **Twilio**: verify `X-Twilio-Signature` over `PUBLIC_BASE_URL` + `req.originalUrl` (never Host / X-Forwarded-*); raw form body parsed by us (`parseFormParams`); order 415 → 401 → 403 (AccountSid) → 422; answers are TwiML (`twiml.ts`, every value escaped). Dev without `TWILIO_*` = fictional placeholders (`DEV_TWILIO_*`, refused in production); production without them = disabled (404). **Phone numbers are PHI**: log/return only `maskPhone()` (`***1234`); Twilio's `From`/`To`/`Caller`/`Called`/`ForwardedFrom`/`CallerName` keys are redacted; never log audio. Fictional `555-01xx` numbers in tests and simulators.
- No enums or constructor parameter properties; use `as const` arrays/objects. Use `import type` for types.

## npm scripts
| Script | What it does |
|---|---|
| `npm run dev` | `tsx watch src/server.ts` (dev server, seeds 10 fictional doctors) |
| `npm run build` | `tsc` → `dist/` |
| `npm start` | `node dist/server.js` |
| `npm run typecheck` | `tsc --noEmit` for `src` and `tests` |
| `npm test` | `tsx --test "tests/{api,services,utils}/**/*.test.ts"` (full parallelism; no database; timing tests use fake time) |
| `npm run test:integration` | `tests/integration/**` against `TEST_DB_NAME`, one file at a time (shared DB); skips if `DB_HOST`/`DB_USER`/`DB_PASSWORD`/`TEST_DB_NAME` are missing |
| `npm run db:seed` | Inserts the fictional sample doctors into `DB_NAME` (idempotent; refuses production / pending migrations) |
| `npm run db:migrate` / `db:migrate:down` / `db:status` | Migrate to latest / roll back one / list, on `DB_NAME` (`:test` variants use `TEST_DB_NAME`; separate scripts because PowerShell can swallow `--`) |
| `npm run openapi:export` | Writes the committed `openapi.json` (repository root) from the Zod-generated document; a test fails if it is stale |
| `npm run simulate:call` | Plays Twilio against a running server: signed incoming-call webhook + status callbacks (`-- --target <url> --from <E.164>`); same `TWILIO_*`/`PUBLIC_BASE_URL` as the server |
| `npm run examples` | TypeScript fundamentals lessons |
| `npm run examples:async` | Async/event-loop lessons (`-- <name>` for one) |
| `npm run examples:ws` | Streams 50 simulated 20 ms audio frames to a running dev server (`-- <ws url>` to override) |

## Rules
- Analyze existing code before changing it; preserve existing behavior and tests.
- Minimal, focused changes; don't modify unrelated files; no unnecessary dependencies.
- No `any` in source code (strict TypeScript); comments only where the reason isn't obvious.
- `npm run typecheck`, `npm run build`, `npm test` and `npm run test:integration` must all pass before a step is done.
- Dev-only features must be unreachable in production (and tested as such).
- Never commit `.env` or secrets; never put secrets or PHI in logs or responses.
- Each step gets one doc in beginner-friendly English (Mermaid diagrams, examples). Up to Week 2 Day 1: `docs/week-XX-day-YY.md`; from the roadmap on: `docs/phase-XX/step-X.Y.md`.
- Windows: use ports other than 3000 for ad-hoc runs (the user's dev server often holds 3000); in PowerShell use `curl.exe`.
- Every external provider (telephony, STT, LLM, TTS, identity, cache) sits behind an interface with a simulated implementation; everything must run and be tested with no paid service.

## Execution Workflow (always follow)
The plan lives in `docs/ROADMAP.md`; blocked items and instructions for the user live in `docs/USER-ACTIONS.md`.
1. Read `docs/ROADMAP.md`, pick the first unchecked step, and state the plan briefly.
2. Analyze the existing code; preserve behavior and conventions; make minimal, focused changes; no unnecessary dependencies; no `any`.
3. Implement, then run every check: `typecheck`, `build`, `npm test`, `test:integration`, plus the UI gates for UI steps. Never weaken a test.
4. Write `docs/phase-XX/step-X.Y.md` with:
   - beginner-friendly English and Mermaid diagrams;
   - how to try it on Windows (PowerShell / `curl.exe` / browser);
   - 5 interview questions with answers;
   - a closing "বাংলা সারসংক্ষেপ" (Bangla summary).
5. Tick the step in ROADMAP.md, update the progress log here, and commit "Phase X.Y: <title>" in the affected repo. **Never push.**
6. Continue with the next step of the same phase.

**Stop conditions.** When one of these happens, write exact instructions to `docs/USER-ACTIONS.md` and tell the user:
- a [USER ACTION];
- a decision the user must make;
- a test that cannot pass without weakening it;
- the same error after 3 different fix attempts;
- a destructive or irreversible change.

**End of each phase:**
1. An independent review subagent; it also checks the screenshots in UI phases.
2. Fix the confirmed issues.
3. Write `docs/phase-XX/summary.md`, with a 10-question quiz.
4. Tag `phase-X-complete`.
5. **STOP** until the user says "continue".

Never put secrets in code, docs or commits: the user adds them to `.env`.

## UI/UX Standards (every UI step; dashboard repo)
- **Stack:**
  - React, TypeScript strict, Vite, Tailwind, shadcn/ui (Radix), lucide-react;
  - TanStack Query, React Router, react-hook-form + Zod;
  - openapi-typescript + openapi-fetch, generated from `../voice-service/openapi.json`;
  - ESLint.
  - Nothing else without asking.
- **Design:**
  - tokens only (no hard-coded hex or pixel values in components);
  - a calm neutral base (slate), one primary color (teal `#0F766E`, AA contrast), and semantic colors for success, warning, danger and info;
  - one font with a type scale and tabular numbers.
- **Look:**
  - soft borders, subtle shadows, one radius scale;
  - light theme first, dark theme through the same tokens;
  - 150–200 ms motion that respects `prefers-reduced-motion`.
- **States:** skeletons, empty states, inline errors, toasts, confirm dialogs for destructive actions.
- **Layout:**
  - a fixed shell: a 240 px sidebar that collapses to a 72 px rail, and a 64 px header; only the main area scrolls;
  - one page template: breadcrumb, title, description, primary action;
  - an 8 px grid and a max content width;
  - no layout shift.
- **Responsive:**
  - desktop ≥ 1280 px;
  - tablet 768–1279 px: sidebar rail;
  - mobile < 768 px: drawer navigation, tables become stacked cards;
  - never horizontal page scrolling.
- **Accessibility:** WCAG 2.1 AA; full keyboard navigation; visible focus rings; focus traps in dialogs; labelled controls.
- **PHI:**
  - masked by default, revealed per field through the audited API;
  - never stored in localStorage or sessionStorage, never logged to the console.
- **Session and time:** an idle-timeout warning; dates shown in the clinic timezone with the zone label.
- **Gates:**
  - lint, typecheck, Vitest and build;
  - Playwright E2E for the main flows;
  - axe with zero serious violations;
  - screenshots at 1440, 1024 and 390 px in `docs/phase-XX/screenshots/`.

## Decisions made
- **D1:** dashboard = sibling repo `D:\Projects\ai-healthcare-voice-agent\dashboard`; the backend exports `openapi.json`.
- **D2:** UI stack as above.
- **D3:** teal primary `#0F766E` with slate neutrals.
- **Phase 3 carried requirements:** R1 edit forms send `If-Match` + 412 reload message; R2 time-off form warns about bookings in the period before saving; R3 booking form reuses one `Idempotency-Key` per attempt (see ROADMAP.md).
- Open decisions D4–D14, with their defaults: see `docs/ROADMAP.md`.

## Known future work
- Rate limiting behind ngrok/cloud proxies: set `TRUST_PROXY_HOPS` correctly so `req.ip` is the real client.
- Twilio Media Streams: `/ws/v1/twilio/media` path, `X-Twilio-Signature` on the upgrade, `event`-based message adapter (connected/start/media/mark/stop).
- Twilio webhooks: `application/x-www-form-urlencoded` bodies; `X-Twilio-Signature` validation (HMAC-SHA1 over the exact **public URL** + sorted params, Auth Token) via a new `WebhookSignatureVerifier` + `TwilioWebhookProvider`.
- Replace in-memory stores (doctor + chat repositories → SQL Server; idempotency, rate limit, tickets, presence → Redis; WebSocket fan-out via Redis pub/sub) behind the existing interfaces. Full list: `docs/week-01-summary.md`.
- Production logins: separate migration login (DDL) from app login (`db_datareader`/`db_datawriter`); Entra ID / managed identity auth on Azure.
- Real JWT `AuthProvider` to replace the mock.

## Progress log
- **Week 1 Day 1**: Project setup: Express 5 + TypeScript ESM skeleton, server entry, env config.
- **Week 1 Day 2**: Clean architecture foundation: validated config, `AppError` + error middleware, standard API responses, health/info APIs, logger.
- **Week 1 Day 3**: Async lab: event loop, sequential vs parallel, concurrency limiter, timeouts/cancellation, voice pipeline simulation, dev diagnostics, 66 tests.
- **Week 1 Day 4**: REST + webhooks: Doctors CRUD with Zod/DTOs/pagination, RBAC with mock auth, rate limiting, request IDs, signed idempotent webhooks, OpenAPI docs; 135 tests passing.
- **Week 1 Day 5**: WebSocket foundation (`ws`): secure upgrade, typed protocol + router, heartbeat, backpressure, limits, close codes, simulated audio stream, example client; 167 tests passing.
- **Week 1 Day 6**: Deterministic timing tests (fake time, full parallelism, 10/10 runs); secure real-time chat: rooms/history REST, one-time WebSocket tickets, chat.join/leave/send/typing, idempotent sends, resume by sequence, presence, channel authorization, per-user rate limit, dev browser client `/dev/chat`; 214 tests passing. **Week 1 complete** (`docs/week-01-summary.md`).
- **Week 2 Day 1**: SQL Server data access foundation: Kysely + tedious pool, `DATA_PROVIDER`/`DB_*` config (test DB isolation, production rules), startup check with backoff and classified errors, `/health/live` + `/health/ready`, migrations CLI + first migration (`dbo.Doctors`), migrated VoiceAgentDev and VoiceAgentTest (up/down/up); 247 unit/API tests + 23 integration tests passing.
- **Roadmap**: `docs/ROADMAP.md` (Phases 2–8) + Execution Workflow + UI/UX Standards. Week 2 Day 1 = step 2.0.
- **Phase 2.1**: Contract-test harness + Doctors on SQL Server: `SqlServerDoctorRepository` (paging/search/sort in SQL, LIKE escaping, 2627/2601 → 409, log-safe query errors, DATETIME2 parameters), ETag/If-Match → 412 on PUT/PATCH/DELETE, GUID ids (`z.guid()`), idempotent `npm run db:seed`; 299 unit/API tests + 56 integration tests passing (`docs/phase-02/step-2.1.md`).
- **Phase 2.2**: Chat on SQL Server: migration `2026_12_03_002_create_chat` (ChatRooms/ChatRoomMembers/ChatMessages, BIN2 user-ID columns, filtered unique direct-room index, cascades), `SqlServerChatRoomRepository` + `SqlServerChatMessageRepository` (gap-free sequences in one transaction, idempotent retries, locked addMembers), shared `runQuery`, chat contract suite; migrations test now rolls back every migration; 314 unit/API tests + 75 integration tests passing (`docs/phase-02/step-2.2.md`).
- **Phase 2.3**: Realtime tickets + webhook idempotency on SQL Server: migration `2026_12_03_003_create_tickets_and_idempotency` (`RealtimeTickets` hash-only PK, `IdempotencyKeys` PK claim, ExpiresAt indexes), `SqlServerRealtimeTicketStore` (single-statement `DELETE … OUTPUT` consume), `SqlServerIdempotencyStore`, `ExpiringStore.deleteExpired`, `MaintenanceService` (batched cleanup, fake-time tests), two-instance integration test; 334 unit/API tests + 97 integration tests passing (`docs/phase-02/step-2.3.md`).
- **Phase 2.4**: Patients: `staff` role, migration `2026_12_03_004_create_patients` (`PatientMrnSequence` + MRN default, `Patients` with phone/name indexes and filtered unique `UserId`, FK-free `PhiAccessLog`), masked responses + audited fail-closed reveal + admin access log, caller lookup by phone, RBAC, PHI log redaction + log-capture test, contract suite on both providers; 359 unit/API tests + 110 integration tests passing (`docs/phase-02/step-2.4.md`).
- **Phase 2.5**: Clinic timezone + doctor availability: `CLINIC_TIMEZONE`, built-in Temporal (D7, no dependency), `clinic-time.ts` DST helpers, migration `2026_12_03_005_create_doctor_availability` (local `TIME` weekly hours, UTC time-off, cascades), memory + SQL repositories with a per-doctor lock, `RepositoryError` base + `RangeOverlapError`, schedule ETag/If-Match, intervals minus time-off, `GET /settings/clinic`, DST tests (Dhaka + New York); 401 unit/API tests + 127 integration tests passing (`docs/phase-02/step-2.5.md`).
- **Phase 2.6**: Appointments: migration `2026_12_03_006_create_appointments` (filtered unique booked-slot index, per-user idempotency key, cascades), memory (`KeyedMutex`) + SQL (doctor row lock) repositories, `GET /doctors/:id/slots`, idempotent `POST /appointments`, list/detail, reschedule (If-Match required → 428), idempotent cancel, doctors read their patients, `SLOT_UNAVAILABLE`/`IDEMPOTENCY_KEY_REUSED`/`PRECONDITION_REQUIRED`; 20 parallel bookings → 1 × 201 + 19 × 409 on both providers; 429 unit/API tests + 143 integration tests passing (`docs/phase-02/step-2.6.md`).
- **Phase 2.7**: Dashboard APIs + complete OpenAPI: `GET /me`, `GET /dashboard/summary` (clinic-local day, DST-aware, clinic/doctor scope), `listSchedules` (contract-tested), shared appointment mapper, health/info/live/ready documented (503), `npm run openapi:export` + committed `openapi.json`, route-table ⇔ OpenAPI test, stale-file test, uniform paging-rules test; 440 unit/API tests + 146 integration tests passing (`docs/phase-02/step-2.7.md`).
- **Phase 2.8**: Phase 2 close: independent review → fixed: same-key booking race answered as replay (SQL checks the key under the doctor lock first; service replays on slot conflict), atomic reschedule UPDATE (`Status` + `RowVersion`), reschedule only by staff/admin/the appointment's patient (multi-role safe), memory appointments imitate ON DELETE CASCADE (contract test), case-insensitive doctor self-edit, `topLimit` in chat, test helpers avoid fetch-blocked ports; 444 unit/API tests + 149 integration tests passing; `docs/phase-02/summary.md` (+ quiz); tag `phase-2-complete`. **Phase 2 complete.**
- **Phase 2 audit (Phase 3 start)**: every paginated SQL query ends its ORDER BY with a unique column (confirmed); added the missing tie-paging test for the PHI access log; 445 unit/API + 150 integration tests passing. Decisions D1–D3 confirmed (D3 = `#0F766E`), requirements R1–R3 recorded.
- **Phase 3.1** (dashboard repo): scaffold: Vite 8 + React 19 + TS 6.0 strict (typescript-eslint does not support TS 7 yet), Tailwind v4 + shadcn/ui (Radix, `radix-vega`, Inter), type-aware ESLint, Vitest + Testing Library, Playwright + axe gates and screenshots at 1440/1024/390, `npm run api:generate` (committed `src/api/openapi.d.ts` + staleness test), typed `createApiClient` (openapi-fetch), `npm run check`; own git repo (`dashboard/docs/phase-03/step-3.1.md`).
- **Phase 3.2** (dashboard repo): design system: tokens in `src/index.css` (slate + teal `#0F766E`, semantic + subtle status colors, dark theme, Inter + tabular numbers, radius/shadow scales, layout sizes, 150/200 ms motion + reduced motion), shadcn primitives made token-only, own DataTable / EmptyState / PageHeader / ConfirmDialog / MaskedField / Radix Toaster (no sonner), dev-only `/design` gallery (absent from prod build, E2E-proven); contrast + tokens-only tests, axe light/dark at 3 widths, keyboard E2E; found + fixed: focus not returned by trigger-less dialogs; 32 unit + 12 E2E tests passing (`dashboard/docs/phase-03/step-3.2.md`).
- **Phase 3.3** (dashboard repo): app shell (240 px sidebar → 72 px rail → mobile drawer, 64 px header with clinic zone + user menu, only main scrolls, skip link, focus to page on navigation), dev-only mock user picker (absent from prod build, E2E-proven; forged session sends no `X-Dev-*` headers), session `{userId, roles}` in sessionStorage only, safe `returnTo`, cache cleared on sign-in/out, 401 → sign-out, TanStack Query (retry network/5xx only) + typed `useApi()`/`unwrap`/`ApiError`, `useMe`, idle timeout (14 + 1 min), error boundary, 404, clinic-time formatter; Vite `/api` proxy; Playwright starts voice-service on port 3101 (memory, mock auth); CLS < 0.01 at 3 widths; found + fixed: drawer focus return, StrictMode-safe route focus, user-button accessible name (WCAG 2.5.3); 74 unit + 34 E2E tests passing (`dashboard/docs/phase-03/step-3.3.md`).
- **Phase 3.4** (dashboard repo): Overview page on `GET /dashboard/summary`: stat tiles (`dl`), upcoming DataTable with clinic-zone times + patient/doctor names (cached per-ID lookups; refused → "Not available"; no visit reasons), doctors working with hours, live-calls placeholder, `?date=` plain-date navigation, 60 s refresh, doctor scope, patient → my appointments; Playwright `seed` project (idempotent, fixed day 2030-01-07 via the real API); CLS < 0.01 + axe at 3 widths; 83 unit + 38 E2E tests passing (`dashboard/docs/phase-03/step-3.4.md`).
- **Phase 3.5** (dashboard repo): Doctors pages: list (debounced search, specialization filter, sort, paging, all in the URL), detail (admin-only fields, cascade-warning delete with If-Match), create/edit (admin PUT, doctor self-PATCH of phone + new-patient flag), R1 (form keeps the ETag it was filled from; 412 → "changed by someone else" + Reload; delete never blind), 409/422 → inline field errors + focus; reusable `zodResolver` (no extra package), `handleSaveError`, FormField/FormFrame/StaleRecordDialog/Pager/NoAccess; react-hook-form + zod added (D2); real-API E2E with a real 412; 100 unit + 44 E2E tests passing (`dashboard/docs/phase-03/step-3.5.md`).
- **Phase 3.6** (dashboard repo): Patients pages: list (staff/admin; name / MRN / phone search, sort, paging in the URL; masked cells with screen-reader descriptions), detail with per-field audited reveal (POST per click, never cached/retried, value only in component state, re-masks after 30 s; 403 = no access), create, edit with the PHI "Change" pattern (never reveals; PATCH only changed fields + If-Match; 412 → reload, R1), admin delete with cascade warning; found + fixed: font-swap layout shift (render after the self-hosted font, max 1.5 s, + metric-matched fallback face); real-API E2E checks the access log (one entry, no value) and that no PHI reaches web storage; 121 unit + 49 E2E tests passing (`dashboard/docs/phase-03/step-3.6.md`).
- **Phase 3.7** (dashboard repo): Availability editor at `/doctors/:id/schedule`: weekly hours (day rows, intervals, slot length; whole-week PUT with If-Match, page-owned ETag, 412 → reload, R1), time-off window in the URL (`?from=`) with delete, add-time-off dialog that converts clinic wall-clock time to UTC (DST "compatible", like the API) and lists overlapping booked appointments before saving (R2); found + fixed: a never-saved schedule carried Express's automatic WEAK ETag, sent back as If-Match → every first save was 412 (dashboard now uses the body `version`; backend follow-up for the phase review: Express auto-ETags on unversioned responses); 139 unit + 55 E2E tests passing (`dashboard/docs/phase-03/step-3.7.md`).
- **Phase 3.8** (dashboard repo): Appointments: `/appointments` day/week calendar on CSS grid (5-min rows, side-by-side lanes, clinic time; phones get a per-day agenda; week view shows no patient names to spare the rate limit), list view with status filter + paging, all in the URL; booking with patient search / own record, doctor, slot picker (free future slots, native radios) and R3 (one Idempotency-Key per attempt, tied to the exact body; form locked after success); detail (reason only there) + confirmed cancel; reschedule with a page-owned ETag (R1, 412 → reload); found + fixed: a fast double click could book twice (form now locked after success), tabs without panels (now `aria-pressed` buttons), label/name mismatch, sr-only radios unclickable for Playwright, date-dependent screenshots (fixed browser clock); E2E proves R3 with a real lost answer (same key twice, one appointment) and a real 412; 167 unit + 61 E2E tests passing (`dashboard/docs/phase-03/step-3.8.md`).
- **Phase 3.9** (dashboard repo): Staff chat page `/chat` + `/chat/:roomId` (room list + conversation, phones one at a time, presence, typing, Enter sends, load earlier, connection badge, new group/direct room; 409 opens the existing direct room); chat engine outside React: one-time ticket per attempt → WebSocket via the Vite `/ws` proxy (Host kept so the Origin check sees same-origin), backoff 1/2/4/8/15 s, resume each loaded room with its newest sequence, REST gap fill (dropped live events, `too_many`), outbox resent with the same `clientMessageId`, ack stores our own message; message text only in memory, rendered as text; no backend change (`/dev/chat` stays dev-only); found + fixed: `role="log"` on `<ol>` broke list semantics; 191 unit + 65 E2E tests passing, including two people on the real server and a cut socket that resumes without loss or duplicates (`dashboard/docs/phase-03/step-3.9.md`).
- **Phase 3.10** (dashboard repo): Settings page `/settings` (profile + roles from `/me`, clinic zone + clinic time with a device-zone note, light/dark for this tab via a shared `useTheme()`, idle rule from config, Sign out); independent review → fixed: rail link classes lost inside the tooltip Slot (function className stringified), a failed background refetch replaced half-filled forms, patient search text in the URL (now history state) + patient name as tab title, R2 save allowed after a failed bookings check, cascade deletes left stale appointment caches, shared query-key family, a dev-only bundle check that could never fail, screenshot polish; named loading placeholders get `role="status"` (axe) + a loading-states E2E; Playwright dev server `--bypass-lock`; 197 unit + 71 E2E tests passing; `dashboard/docs/phase-03/summary.md` (+ quiz); tag `phase-3-complete`. **Phase 3 complete.**
- **Phase 3 follow-up 1**: first-schedule race: `If-None-Match: *` on the first schedule save, checked atomically with the write (`WritePrecondition`, doctor row lock), CORS + OpenAPI; dashboard sends it when `version` is null and reuses the R1 reload flow; 453 unit/API + 152 integration tests passing (`docs/phase-03/follow-up-first-schedule-race.md`).
- **Phase 3 follow-up 2** (dashboard repo): route-based code splitting (`React.lazy` per page, `PageSkeleton` in the shell's `Suspense`, no layout shift); first-visit JS 867.63 kB → 591.75 kB (gzip 263.07 → 185.51 kB); 650 kB entry budget E2E; 198 unit + 74 E2E tests passing (`dashboard/docs/phase-03/follow-up-code-splitting.md`).
- **Phase 4.1**: Twilio webhook security (simulator-first): `TWILIO_ACCOUNT_SID`/`TWILIO_AUTH_TOKEN`/`PUBLIC_BASE_URL`/`TWILIO_MEDIA_MAX_STREAMS` config (dev placeholders, prod disabled without them), Twilio HMAC-SHA1 signature (documented vector reproduced, port + WebSocket variants, constant-time), `TwilioSignatureVerifier`, form-urlencoded router `/api/v1/telephony/twilio/{voice,status}` (415 → 401 → 403 → 422; public URL from `PUBLIC_BASE_URL`, never X-Forwarded-*), `maskPhone` + Twilio keys redacted in logs, `TwilioWebhookSimulator` + `npm run simulate:call`; 477 unit/API + 152 integration tests passing (`docs/phase-04/step-4.1.md`).
