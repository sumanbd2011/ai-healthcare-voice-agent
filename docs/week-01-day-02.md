# Week 1 · Day 2: TypeScript Foundation and Clean Backend Architecture

Today the voice-service went from "two endpoints in one file" to a layered,
typed backend that is ready for real features. No AI, voice, Twilio or SQL
Server code yet. This document explains **what** was built and **why**.

---

## 1. The big picture

```
src/
├── config/          Reads and validates environment variables (once, at startup)
├── constants/       Fixed values: HTTP status codes, error codes, API prefix
├── types/           Type aliases (API response shapes, Result type)
├── interfaces/      Object contracts (config, health/info payloads, repository)
├── utils/           Small reusable helpers (AppError, response builders, logger)
├── middleware/      Functions that run on every request (logging, 404, errors)
├── routes/          URL → controller mapping
├── controllers/     HTTP layer: read request, call service, send response
├── services/        Business logic: no Express, no req/res
├── repositories/    Data access (in-memory now, SQL Server later)
├── modules/         Self-contained feature folders (routes + controller together)
├── examples/        TypeScript learning examples (not used by the server)
├── app.ts           Builds the Express app (middleware + routes)
└── server.ts        Starts the HTTP server and handles shutdown
```

### Why split things up this way?

Each folder has **one job**. That gives you:

| Benefit | Example |
|---|---|
| **Easy to find code** | "Where is the health logic?" → `services/system.service.ts` |
| **Easy to test** | Services don't need Express, so you test them with plain function calls |
| **Easy to change** | Swapping the in-memory repository for SQL Server won't touch controllers |
| **Safe defaults** | Every error goes through one handler, so no endpoint can leak a stack trace by accident |

The rule of thumb: **dependencies point inward**.
Routes know controllers → controllers know services → services know repositories.
Never the other way around (a service never imports `express`).

### Layered folders vs `modules/`

- The top-level `routes/`, `controllers/`, `services/` hold **shared, system-wide**
  features (health and info).
- `modules/` holds **feature slices**: one folder per feature containing its own
  routes, controller and (later) service. Today it contains `diagnostics/`, a
  development-only module for testing error handling. Future features such as
  `modules/appointments/` or `modules/calls/` will follow the same pattern, so
  everything about one feature lives together.

---

## 2. What each new file does

### `config/`

| File | Purpose |
|---|---|
| `config/env-reader.ts` | `EnvReader` class: reads env vars, validates them, and collects **all** problems before throwing a single `ConfigValidationError`. Error messages name the variable but never print its value, so secrets can't leak. |
| `config/index.ts` | Loads `.env` with dotenv, builds the typed, frozen `config` object, and exports `getLoggableConfig()` (a safe-to-log subset). |

Validation rules:

| Variable | Default | Rule |
|---|---|---|
| `NODE_ENV` | `development` | must be `development`, `test` or `production` |
| `APP_NAME` | `AI Healthcare Voice Agent` | |
| `HOST` | `0.0.0.0` | |
| `PORT` | `3000` | integer 1–65535 |
| `LOG_LEVEL` | `debug` (dev) / `info` (prod) | `debug`, `info`, `warn` or `error` |
| `CORS_ORIGIN` | `http://localhost:5173` in dev; **required in production** | comma-separated origins like `https://app.example.com` |

Try a bad config to see the validation:

```bash
NODE_ENV=prod PORT=99999 node dist/server.js
# ConfigValidationError: Invalid environment configuration:
#   - NODE_ENV must be one of: development, test, production
#   - PORT must be an integer between 1 and 65535
```

The app refuses to start instead of running half-configured. That's called
**fail fast**.

### `constants/`

| File | Purpose |
|---|---|
| `constants/app.ts` | `API_VERSION`, `API_PREFIX` (`/api/v1`), allowed environments and log levels, body size limit, shutdown timeout |
| `constants/http-status.ts` | `HTTP_STATUS.NOT_FOUND` instead of the "magic number" `404`, plus the `isHttpStatusCode` type guard |
| `constants/error-codes.ts` | Machine-readable codes like `ROUTE_NOT_FOUND`. Clients branch on these, never on the message text |

### `types/` and `interfaces/`

| File | Purpose |
|---|---|
| `types/api-response.types.ts` | `ApiSuccessResponse<T>`, `ApiErrorResponse`, `ApiResponse<T>` |
| `types/result.types.ts` | `Result<T, E>` for "success or expected failure" without throwing |
| `interfaces/app-config.interface.ts` | Shape of the validated config |
| `interfaces/system.interface.ts` | `HealthStatus` and `AppInfo` payloads |
| `interfaces/repository.interface.ts` | Generic `Repository<T>` contract for data access |

### `utils/`

| File | Purpose |
|---|---|
| `utils/app-error.ts` | `AppError` class, with factory helpers like `AppError.notFound()` |
| `utils/api-response.ts` | `buildSuccessResponse`, `buildErrorResponse`, `sendSuccess` |
| `utils/logger.ts` | Tiny logger: levels, human-readable in dev, JSON lines in production |
| `utils/redact.ts` | Replaces values of sensitive keys (`password`, `token`, `apiKey`, ...) with `[REDACTED]` before logging |

### `middleware/`

| File | Purpose |
|---|---|
| `middleware/request-logger.middleware.ts` | One log line per request: method, path, status, duration. Never logs bodies or query strings (they could contain patient data) |
| `middleware/not-found.middleware.ts` | Turns "no route matched" into an `AppError` (404) |
| `middleware/error-handler.middleware.ts` | The **only** place error responses are created |

### Routes, controllers, services, repositories

| File | Purpose |
|---|---|
| `routes/index.ts` | `apiRouter`: combines all routers; mounts diagnostics only outside production |
| `routes/system.routes.ts` | `GET /health`, `GET /info` |
| `controllers/system.controller.ts` | `getHealth`, `getInfo`, `getRoot` |
| `services/system.service.ts` | Builds the health/info data |
| `repositories/in-memory.repository.ts` | Generic `InMemoryRepository<T>` (placeholder until SQL Server) |
| `modules/diagnostics/*` | Dev-only endpoints that deliberately throw errors |

### `examples/typescript-fundamentals/`

Run them all with:

```bash
npm run examples
```

| File | Topics |
|---|---|
| `01-types-and-interfaces.ts` | type aliases, interfaces, `extends`, optional & readonly properties, intersections |
| `02-unions-and-enums.ts` | literal unions, `enum` vs `as const`, discriminated unions, exhaustive `switch` |
| `03-generics.ts` | generic functions, constraints, generic interfaces, the project's generic repository |
| `04-utility-types.ts` | `Partial`, `Required`, `Pick`, `Omit`, `Readonly`, `Record`, `ReturnType`, `Awaited`, `Parameters` |
| `05-async-and-errors.ts` | `async/await`, `Promise.all`, `Promise.allSettled`, `try/catch` with `unknown`, `Result` type |

---

## 3. Types vs interfaces in this project

Both describe the shape of data. This project uses a simple convention:

- **`interface`** for **object contracts** that other code implements or
  extends: `AppConfig`, `HealthStatus`, `Repository<T>`.
- **`type`** for everything an interface can't express: **unions**, literal
  sets, and derived types.

```ts
// interfaces/system.interface.ts: an object contract
export interface HealthStatus {
  name: string;
  environment: Environment;
  status: HealthState;
  uptimeSeconds: number;
  timestamp: string;
}

// a union: only possible with `type`
export type HealthState = "ok" | "degraded" | "down";
```

### Optional properties

A `?` means "may be missing". TypeScript then forces you to handle `undefined`:

```ts
interface Person {
  firstName: string;
  phone?: string;
}

function describeContact(person: Person): string {
  return person.phone ?? "No phone on file"; // must handle the missing case
}
```

### Const objects instead of enums

TypeScript has `enum`, but this project's production code uses
**const objects with `as const`**:

```ts
// constants/error-codes.ts
export const ERROR_CODES = {
  NOT_FOUND: "NOT_FOUND",
  ROUTE_NOT_FOUND: "ROUTE_NOT_FOUND",
  // ...
} as const;

// "Take every value of ERROR_CODES and make a union type from them"
export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
// → "NOT_FOUND" | "ROUTE_NOT_FOUND" | ...
```

Why? It's plain JavaScript (no special compiled output), it works with
Node's built-in type stripping, and you get the same autocomplete and safety.
`02-unions-and-enums.ts` shows both styles side by side.

### Discriminated unions

`ApiResponse<T>` is either a success **or** an error. The `success` field
tells TypeScript which one you have:

```ts
export type ApiResponse<T> = ApiSuccessResponse<T> | ApiErrorResponse;

function handle(response: ApiResponse<HealthStatus>) {
  if (response.success) {
    console.log(response.data.uptimeSeconds); // ✅ data exists here
  } else {
    console.log(response.error.code);         // ✅ error exists here
  }
}
```

### Utility types in real code

```ts
// interfaces/repository.interface.ts
export type CreateInput<T extends Entity> = Omit<T, "id">;          // no id yet when creating
export type UpdateInput<T extends Entity> = Partial<Omit<T, "id">>; // change any field except id

// services/system.service.ts
export type SystemService = ReturnType<typeof createSystemService>; // type derived from code
```

---

## 4. How generics work here

A **generic** is a type parameter: a placeholder (`T`) that gets filled in
when the code is used. You write the code once; TypeScript keeps it typed for
every use.

### Generic response envelope

```ts
// types/api-response.types.ts
export interface ApiSuccessResponse<T> {
  success: true;
  message: string;
  data: T;          // ← whatever this endpoint returns
  timestamp: string;
}

// utils/api-response.ts
export function buildSuccessResponse<T>(data: T, message = "Request successful"): ApiSuccessResponse<T> {
  return { success: true, message, data, timestamp: new Date().toISOString() };
}
```

When the health controller calls `sendSuccess(res, health)`, TypeScript
**infers** `T = HealthStatus`. You never have to write the type yourself.

### Generic repository with a constraint

```ts
// T can be any type, as long as it has an `id: string`
export interface Repository<T extends Entity> {
  findById(id: string): Promise<T | undefined>;
  create(input: CreateInput<T>): Promise<T>;
  // ...
}

const appointments = new InMemoryRepository<Appointment>();
await appointments.create({ patientName: "Demo", startsAt: "2026-01-02T10:00:00Z" }); // ✅
await appointments.create({ patientName: "Demo" }); // ❌ compile error: startsAt is missing
```

Later, a `SqlServerRepository<T>` will implement the same interface, and code
that uses `Repository<Appointment>` won't need to change.

### Generic with literal inference

```ts
// config/env-reader.ts
oneOf<const T extends string>(name: string, allowed: readonly T[], defaultValue: T): T

const level = env.oneOf("LOG_LEVEL", ["debug", "info", "warn", "error"], "info");
// level has type "debug" | "info" | "warn" | "error", not just string
```

---

## 5. How centralized error handling works

### The idea

Controllers and services **never build error responses**. They just
`throw`. A single error middleware at the end of the chain converts *anything*
that was thrown into the standard JSON error format.

### `AppError`: the error the API understands

```ts
throw AppError.notFound("Patient not found");
throw AppError.validation("Invalid phone number", { field: "phone" });
throw AppError.conflict("That slot is already booked");
```

Each `AppError` carries:

- `statusCode`: the HTTP status (typed, so only known codes are allowed)
- `code`: the machine-readable error code
- `details`: optional extra info that is safe for clients
- `isOperational`: `true` for expected problems (bad input), `false` for bugs

### Operational vs unexpected errors

| | Operational (`AppError`) | Unexpected (any other `Error`) |
|---|---|---|
| Example | "Patient not found" | `TypeError: cannot read 'x' of undefined` |
| Client sees | the real message | `"Something went wrong"` |
| Status | whatever you chose (400, 404, ...) | 500 |
| Logged as | `WARN` | `ERROR` with stack trace |

This protects you: if a database error message contains a table name or a
connection string, the client never sees it.

### Inside the error handler

```ts
export const errorHandler: ErrorRequestHandler = (error: unknown, req, res, next) => {
  if (res.headersSent) { next(error); return; }   // too late to send JSON

  const appError = normalizeError(error);         // anything → AppError
  // log it (ERROR for 5xx, WARN for 4xx) ...

  const includeStack = appError.statusCode >= 500 && !config.isProduction;
  res.status(appError.statusCode).json(
    buildErrorResponse(appError.message, {
      code: appError.code,
      ...(appError.details ? { details: appError.details } : {}),
      ...(includeStack ? { stack: original.stack } : {}),   // never in production
    }),
  );
};
```

`normalizeError` also recognises errors thrown by Express itself:
malformed JSON becomes `400 INVALID_JSON`, a body over 1 MB becomes
`413 PAYLOAD_TOO_LARGE`.

> **Why does Express know this is an error handler?** Because the function
> has **four** parameters `(err, req, res, next)`. Remove one and Express treats
> it as normal middleware.

### Async errors in Express 5

In Express 4 an `async` handler that threw would crash or hang the request
unless you wrapped it in `try/catch` or an `asyncHandler` helper. **Express 5
handles this for you**: if an async handler's promise rejects, Express calls
`next(error)` automatically. So this is all you need:

```ts
export async function throwAsyncError(_req: Request, _res: Response): Promise<never> {
  await delay(10);
  throw new Error("Simulated failure after an await"); // → error middleware
}
```

That's why this project has **no** `asyncHandler` wrapper.

### The 404 handler

```ts
export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(AppError.notFound(`Route ${req.method} ${req.path} not found`, ERROR_CODES.ROUTE_NOT_FOUND));
};
```

It is registered **after** all routes, so a request only reaches it if
nothing matched. It doesn't send a response itself; it forwards an error so
the response format still comes from one place. It uses `req.path` (no query
string), so a URL like `/x?ssn=123` doesn't echo the SSN back.

---

## 6. How a request flows through Express

```
HTTP request
   │
   ▼
helmet()              security headers
cors()                allow only configured origins
requestLogger         start timer (logs when the response finishes)
express.json()        parse JSON body  ── invalid JSON? → jumps to errorHandler
express.urlencoded()  parse form body
   │
   ▼
app.get("/")          root info
app.use("/api/v1", apiRouter)
   │   ├── systemRouter:  GET /health → getHealth → systemService.getHealth()
   │   │                  GET /info   → getInfo   → systemService.getInfo()
   │   └── diagnosticsRouter (dev only): GET /diagnostics/errors/*
   │
   ▼  (nothing matched)
notFoundHandler       → next(AppError 404)
   │
   ▼  (any error from anywhere above)
errorHandler          → standard JSON error response
```

A successful `GET /api/v1/health`, step by step:

1. Helmet adds security headers; CORS checks the `Origin` header.
2. The request logger notes the start time.
3. `apiRouter` matches `/health` and calls the `getHealth` controller.
4. The controller awaits `systemService.getHealth()`, which returns a typed `HealthStatus`.
5. `sendSuccess(res, health, { message: "Service is healthy" })` wraps it in the standard envelope.
6. The response finishes; the request logger writes `GET /api/v1/health {"statusCode":200,...}`.

---

## 7. Trying it yourself

```bash
npm run typecheck   # type errors?
npm run build       # compile to dist/
npm run dev         # start with auto-reload
npm run examples    # run the TypeScript learning examples
```

```bash
curl http://localhost:3000/api/v1/health
```
```json
{
  "success": true,
  "message": "Service is healthy",
  "data": {
    "name": "AI Healthcare Voice Agent",
    "environment": "development",
    "status": "ok",
    "uptimeSeconds": 8,
    "timestamp": "2026-12-02T05:32:34.435Z"
  },
  "timestamp": "2026-12-02T05:32:34.435Z"
}
```

```bash
curl http://localhost:3000/api/v1/info
```
```json
{
  "success": true,
  "message": "Application information",
  "data": {
    "name": "AI Healthcare Voice Agent",
    "apiVersion": "v1",
    "runtime": { "name": "node", "version": "v26.14.0" },
    "environment": "development"
  },
  "timestamp": "2026-12-02T05:32:34.716Z"
}
```

```bash
curl http://localhost:3000/api/v1/does-not-exist
```
```json
{
  "success": false,
  "message": "Route GET /api/v1/does-not-exist not found",
  "error": { "code": "ROUTE_NOT_FOUND" },
  "timestamp": "2026-12-02T05:32:34.999Z"
}
```

Development-only error demos:

```bash
curl http://localhost:3000/api/v1/diagnostics/errors/operational  # 400, real message + details
curl http://localhost:3000/api/v1/diagnostics/errors/unexpected   # 500, "Something went wrong" (+ stack in dev)
curl http://localhost:3000/api/v1/diagnostics/errors/async        # 500, proves Express 5 catches async errors
curl -X POST -H "Content-Type: application/json" -d "{bad json" http://localhost:3000/api/v1/health  # 400 INVALID_JSON
```

> On Windows PowerShell, use `curl.exe` (not `curl`, which is an alias for
> `Invoke-WebRequest`), or use `Invoke-RestMethod http://localhost:3000/api/v1/health`.

---

## 8. Key takeaways

1. **Validate config at startup.** Fail fast with every problem listed at once.
2. **One response format.** Success and error envelopes are built by helpers, never by hand.
3. **Throw, don't respond, on errors.** The error middleware is the single source of error responses.
4. **Operational vs unexpected.** Show clients safe messages; hide internals and stack traces in production.
5. **Layers with one job each.** Routes → controllers → services → repositories.
6. **Let TypeScript do the work.** Generics, unions and utility types catch mistakes before the code runs.
7. **Healthcare-specific habit:** never log request bodies or query strings; they may contain patient data.
