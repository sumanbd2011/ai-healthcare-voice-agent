# Week 1 · Day 4: REST API Engineering and Webhook Architecture

Until today the API had health checks and diagnostics. Today it gets its first
real resource, **Doctors**, built the way production APIs are built: validated
input, DTOs, pagination, role-based access control, rate limiting, consistent
errors and generated documentation. It also gets the **webhook foundation**
that Twilio will plug into later.

Nothing external is integrated yet: data lives in memory (no SQL Server),
authentication is a clearly marked development-only mock (no real JWT), and
webhooks use our own HMAC scheme (no Twilio).

```bash
npm run dev          # seeds 10 fictional doctors, then open http://localhost:3000/api/v1/docs
npm test             # 135 automated tests
```

---

## 0. What was built

| Area | Files |
|---|---|
| Doctors resource | `src/modules/doctors/`: `doctor.entity.ts`, `doctor.schemas.ts` (DTOs), `doctor.mapper.ts`, `doctor.repository.ts`, `doctor.service.ts`, `doctor.controller.ts`, `doctor.routes.ts`, `doctor.constants.ts`, `doctor.seed.ts` |
| Webhooks | `src/modules/webhooks/`: `webhook.routes.ts`, `webhook.controller.ts`, `webhook.service.ts`, `webhook-providers.ts`, `webhook-handlers.ts`, `webhook.schemas.ts`, `webhook.types.ts`, `hmac-signature.verifier.ts` |
| API docs | `src/modules/docs/`: OpenAPI 3.1 generated from Zod + Swagger UI (development only) |
| Middleware | `request-context`, `validate-request`, `auth` (authenticate + authorize), `rate-limit`, `http-semantics` (415 / 405) |
| Services | `services/auth/auth-providers.ts`, `services/idempotency.service.ts` |
| Composition | `src/dependencies.ts`: one place that creates every store and provider |
| Utilities | `utils/request-context.ts`, `utils/pagination.ts`, `utils/common-schemas.ts` |
| Tests | `tests/api/doctors.test.ts`, `webhooks.test.ts`, `platform.test.ts`, `tests/services/stores.test.ts` |

---

## 1. REST principles

REST is a style for designing HTTP APIs around **resources** (nouns) rather than
actions (verbs).

| Principle | What it means here |
|---|---|
| Resources have URLs | `/api/v1/doctors` is the collection; `/api/v1/doctors/{id}` is one doctor |
| HTTP methods are the verbs | `GET` reads, `POST` creates, `PUT` replaces, `PATCH` updates, `DELETE` removes. No `/getDoctors` or `/deleteDoctor` |
| Status codes carry meaning | `201` created, `204` no content, `404` missing, `409` conflict, `422` invalid... Clients branch on the code, not on the message text |
| Stateless | Every request carries everything needed (credentials, filters). The server keeps no per-client session between requests |
| Uniform representation | Every response uses the same envelope: `{ success, message, data, timestamp }` or `{ success, message, error, timestamp }` |

```text
GOOD                                   BAD
GET    /api/v1/doctors?search=ana      GET  /api/v1/searchDoctors?name=ana
POST   /api/v1/doctors                 POST /api/v1/createDoctor
DELETE /api/v1/doctors/{id}            GET  /api/v1/doctors/{id}/delete
```

---

## 2. HTTP methods

| Method | Purpose | Safe? | Idempotent? | Success code here |
|---|---|---|---|---|
| `GET` | Read | ✅ | ✅ | `200` |
| `HEAD` | `GET` without the body | ✅ | ✅ | `200` |
| `POST` | Create (server picks the ID) | ❌ | ❌ | `201` + `Location` header |
| `PUT` | Replace the **whole** resource | ❌ | ✅ | `200` |
| `PATCH` | Change **some** fields | ❌ | ❌ (in general) | `200` |
| `DELETE` | Remove | ❌ | ✅ | `204` (empty body) |

- **Safe** = does not change anything.
- **Idempotent** = doing it twice has the same effect as doing it once. Sending the
  same `PUT` twice leaves the same state; sending the same `POST` twice creates two
  doctors (here the second fails with `409` because the email must be unique).

### PUT vs PATCH in this API

```jsonc
// PUT /doctors/{id}: the body IS the new doctor. Omitted optional fields reset to defaults.
{ "firstName": "Ana", "lastName": "Rivera", "email": "...", "phone": "...",
  "specialization": "cardiology", "licenseNumber": "MD-1", "yearsOfExperience": 12 }
// → isAcceptingNewPatients resets to true, internalNotes resets to null

// PATCH /doctors/{id}: only what changes. Must contain at least one field.
{ "isAcceptingNewPatients": false }
```

### Unsupported methods and media types

- `PATCH /doctors` (collection) → **405 Method Not Allowed** with an `Allow: GET, HEAD, POST` header.
- `POST /doctors` with `Content-Type: application/x-www-form-urlencoded` → **415 Unsupported Media Type**.

---

## 3. Middleware order and the request lifecycle

Express runs middleware **top to bottom**. The order in `src/app.ts` is deliberate:

```mermaid
flowchart TD
    A[Incoming request] --> B["1 requestContext<br/>X-Request-Id + start time"]
    B --> C["2 helmet + cors<br/>security headers"]
    C --> D["3 requestLogger<br/>logs on response close"]
    D --> E{"/api/v1/docs?<br/>(dev only)"}
    E -- yes --> DOCS[Swagger UI]
    E -- no --> F["4 rate limiter<br/>(skips /health)"]
    F --> G{"/api/v1/webhooks?"}
    G -- yes --> W["express.raw → signature → idempotency → handler"]
    G -- no --> H["5 express.json (1 MB limit)"]
    H --> I["6 API router"]
    I --> J["authenticate → authorize → requireJsonBody → validateRequest → controller"]
    J --> K["service → repository"]
    I -. no route .-> NF[404 handler]
    J -. thrown AppError .-> EH[error handler]
    W -. thrown AppError .-> EH
    F -. 429 .-> EH
```

Why this order?

| Position | Reason |
|---|---|
| `requestContext` first | Every later log line and error response can include the request ID |
| Rate limiter **before** body parsing | A flood of requests is rejected before we spend CPU parsing 1 MB bodies |
| Webhooks **before** `express.json()` | Signature checks need the **exact raw bytes**; `express.json()` would consume and discard them |
| `authenticate` before `authorize` | You can't check someone's role before knowing who they are |
| Authorization before validation | An unauthorized caller gets `403`, not a detailed list of which fields they got wrong |
| Error handler last | Express only sends errors to error-handling middleware registered after the route |

### One request, end to end

```mermaid
sequenceDiagram
    participant C as Client
    participant MW as Middleware
    participant Ctl as Controller
    participant S as DoctorService
    participant R as Repository
    C->>MW: PATCH /api/v1/doctors/{id}<br/>X-Dev-User-Id / Roles
    MW->>MW: request ID, rate limit, parse JSON
    MW->>MW: authenticate (who?) → authorize (role ok?)
    MW->>MW: validate params + body (Zod)
    MW->>Ctl: req.validated
    Ctl->>S: update(id, dto, actor)
    S->>S: ownership check (doctor edits only self)
    S->>R: findById / update
    R-->>S: DoctorEntity
    S-->>Ctl: DoctorEntity
    Ctl->>Ctl: toDoctorResponse(entity, viewer)
    Ctl-->>C: 200 { success, data: DoctorResponse }
```

### Request ID (correlation ID)

Every response has an `X-Request-Id` header. If the caller sends a well-formed one
(`[A-Za-z0-9._:-]{8,128}`), we reuse it so a trace can span several services;
otherwise we generate a UUID. Error bodies include it too:

```json
{ "success": false, "message": "Authentication required",
  "error": { "code": "UNAUTHORIZED", "requestId": "13a3001b-ebca-4e00-bb02-fe11dca00acb" }, ... }
```

The ID is stored in `AsyncLocalStorage` (`utils/request-context.ts`), so the logger
adds it to **every** log line automatically, even deep inside a service, without passing it around.

---

## 4. DTO vs Entity

| | Entity (`doctor.entity.ts`) | DTO (`doctor.schemas.ts`) |
|---|---|---|
| Represents | How we **store** a doctor | What crosses the **API boundary** |
| Contains | Everything, including `licenseNumber`, `internalNotes` | Only what that caller may send or see |
| Changes when | The database changes | The public contract changes (carefully!) |

Never return an entity directly. `doctor.mapper.ts` copies fields **explicitly**:

```ts
export function toDoctorResponse(entity: DoctorEntity, viewer: AuthenticatedUser): DoctorResponseDto {
  const dto: DoctorResponseDto = { id: entity.id, firstName: entity.firstName, /* ... */ };
  if (viewer.roles.includes("admin")) {
    dto.licenseNumber = entity.licenseNumber;
    dto.internalNotes = entity.internalNotes;
  }
  return dto;
}
```

Why explicit copying instead of `{ ...entity }`? When someone later adds a
`passwordHash` or `ssn` column to the entity, a spread would leak it silently.
Explicit mapping means a new field is **private until someone decides otherwise**.

The same idea applies to input: request bodies use `z.strictObject`, so a client
cannot sneak in `"id"`, `"createdAt"` or `"role": "admin"` (**mass assignment**):

```json
{ "error": { "code": "VALIDATION_ERROR",
  "details": { "issues": [ { "location": "body", "field": "role", "message": "Unknown field", "code": "unrecognized_keys" } ] } } }
```

---

## 5. Input validation with Zod

One Zod schema per request part does three jobs at once:

```mermaid
flowchart LR
    Z["Zod schema<br/>doctor.schemas.ts"] --> V["validates requests<br/>(validateRequest)"]
    Z --> T["TypeScript DTO types<br/>(z.output)"]
    Z --> D["OpenAPI docs<br/>(z.toJSONSchema)"]
```

Change a rule once and validation, types and documentation change together.

```ts
router.route("/:id").patch(
  authorize("admin", "doctor"),
  requireJsonBody,
  validateRequest(patchDoctorRequest),   // { params: uuidParamsSchema, body: patchDoctorBodySchema }
  controller.update,
);

// In the controller: fully typed, already transformed (email lowercased, etc.)
const { params, body } = getValidated(req, patchDoctorRequest);
```

The middleware checks **params, query and body together**, so the client learns about
every problem in one round trip. All validation failures use the same shape:

```http
GET /api/v1/doctors?pageSize=500&sortBy=password
422 Unprocessable Entity
```
```json
{ "success": false, "message": "Request validation failed",
  "error": { "code": "VALIDATION_ERROR", "details": { "issues": [
    { "location": "query", "field": "pageSize", "message": "Too big: expected number to be <=100", "code": "too_big" },
    { "location": "query", "field": "sortBy", "message": "Invalid option: expected one of ...", "code": "invalid_value" } ] },
    "requestId": "..." } }
```

| Situation | Status |
|---|---|
| Body is not valid JSON | `400 INVALID_JSON` |
| Body valid JSON but breaks the rules, bad query param, non-UUID id | `422 VALIDATION_ERROR` |
| Wrong `Content-Type` | `415` |
| Body over 1 MB (256 KB for webhooks) | `413` |

**Validate at the edge, trust inside.** Services receive typed, validated DTOs and
don't re-check formats; they enforce **business** rules (uniqueness, ownership).

---

## 6. Pagination, filtering and sorting

```http
GET /api/v1/doctors?page=2&pageSize=3&search=ana&specialization=cardiology&sortBy=yearsOfExperience&sortOrder=desc
```

| Parameter | Rules |
|---|---|
| `page` | integer ≥ 1 (default 1) |
| `pageSize` | integer 1–**100** (default 20). Larger values are **rejected** (422), not silently capped, so clients notice |
| `search` | ≤ 100 chars; case-insensitive match on first name, last name or email |
| `specialization` | one of the known specializations |
| `sortBy` | `lastName` (default), `firstName`, `specialization`, `yearsOfExperience`, `createdAt` (an **allow-list**; never sort by arbitrary client input) |
| `sortOrder` | `asc` (default) or `desc` |

Response:

```json
{
  "success": true,
  "message": "Doctors retrieved",
  "data": [ { "id": "...", "fullName": "Dr. Ana Rivera", ... } ],
  "pagination": {
    "currentPage": 2, "pageSize": 3, "totalRecords": 10, "totalPages": 4,
    "hasNextPage": true, "hasPreviousPage": true
  },
  "timestamp": "..."
}
```

Why a maximum page size? Without one, `pageSize=1000000` makes the server load and
serialize the whole table: an accidental (or deliberate) denial of service.

Sorting always adds a **tie-breaker** (`id`), so two doctors with the same last name
never swap places between pages. When SQL Server arrives, `findPage` becomes
`ORDER BY ... OFFSET @skip ROWS FETCH NEXT @take ROWS ONLY` with a `COUNT(*)`; the
controller and the response shape don't change.

---

## 7. Authentication vs authorization

| | Authentication (authn) | Authorization (authz) |
|---|---|---|
| Question | **Who** are you? | **What** may you do? |
| Fails with | `401 Unauthorized` (+ `WWW-Authenticate: Bearer`) | `403 Forbidden` |
| Here | `createAuthenticate(provider)` | `authorize(...roles)` + ownership checks in the service |

```mermaid
flowchart LR
    R[Request] --> A{"AuthProvider<br/>authenticate()"}
    A -- "null (no credentials)" --> E401[401]
    A -- "invalid credentials" --> E401
    A -- user --> B{"authorize(roles)<br/>role allowed?"}
    B -- no --> E403[403]
    B -- yes --> S{"service<br/>owns resource?"}
    S -- no --> E403
    S -- yes --> OK[200]
```

### Role-based access control (RBAC)

| Endpoint | patient | doctor | admin |
|---|---|---|---|
| `GET /doctors`, `GET /doctors/{id}` | ✅ | ✅ | ✅ (also sees `licenseNumber`, `internalNotes`) |
| `POST`, `PUT`, `DELETE` | ❌ | ❌ | ✅ |
| `PATCH /doctors/{id}` | ❌ | ✅ **own profile only**, only `phone` and `isAcceptingNewPatients` | ✅ any field |

Role checks happen on the route (`authorize`). Rules that depend on **which record**
(ownership) happen in the service, because only the service knows the record. The
ownership check runs *before* loading the doctor, so a doctor probing other IDs gets
`403` every time and can't learn which IDs exist from `403` vs `404`.

### The development-only mock

There is no login yet. To exercise RBAC locally, `MockAuthProvider` reads two headers:

```http
X-Dev-User-Id: admin-1
X-Dev-User-Roles: admin          (comma-separated: patient, doctor, admin)
```

Three independent safeguards keep it out of production:

1. `AUTH_MODE` defaults to `disabled` in production (every protected route → `401`).
2. Config validation **refuses to start** if `AUTH_MODE=mock` and `NODE_ENV=production`.
3. `MockAuthProvider`'s constructor throws if given a production config.

The server logs a `WARN` line at startup whenever mock auth is on. The rest of the
app only knows the `AuthProvider` interface, so a `JwtAuthProvider` can replace the
mock without touching routes, controllers or services.

---

## 8. JWT fundamentals (for the next step)

A **JSON Web Token** is a signed, base64url-encoded string in three parts:

```text
eyJhbGciOiJSUzI1NiJ9 . eyJzdWIiOiJ1c2VyLTEiLCJyb2xlcyI6WyJkb2N0b3IiXSwiZXhwIjoxNzY3MjI2NTAwfQ . <signature>
      header                                  payload (claims)                                  signature
{"alg":"RS256"}            {"sub":"user-1","roles":["doctor"],"exp":1767226500}
```

- The payload is **readable by anyone** (base64 is encoding, not encryption). Never put PHI or secrets in it.
- The **signature** proves the issuer created it and nobody changed it.
- `exp` makes it expire; short lifetimes (5–15 min) + refresh tokens limit damage from a stolen token.

How it will plug in:

```ts
class JwtAuthProvider implements AuthProvider {
  readonly name = "jwt";
  async authenticate(req: Request): Promise<AuthenticatedUser | null> {
    const header = req.get("Authorization");          // "Bearer <token>"
    if (header === undefined) return null;            // → 401
    const claims = await verify(token, publicKeys, {  // e.g. the `jose` library
      algorithms: ["RS256"], issuer, audience,        // pin the algorithm: never accept "none"
    });                                               // throws on bad signature / expired → 401
    return { id: claims.sub, roles: parseRoles(claims), method: "jwt" };
  }
}
```

Then add `"jwt"` to `AUTH_MODES` and a case in `createAuthProvider`. Nothing else changes.

---

## 9. Webhook architecture

A **webhook** is an HTTP call *from* another system *to* us when something happens
(Twilio: "a call started", "a call ended", "a recording is ready"). Three hard facts shape the design:

1. **Anyone can call our URL**, so we must prove the sender is genuine (signature).
2. **Senders retry** on timeouts or non-2xx responses, so the **same event can arrive twice** (idempotency).
3. **Senders time out quickly** (Twilio waits ~15 s), so we must answer fast.

```mermaid
sequenceDiagram
    participant P as Provider
    participant R as webhook.routes<br/>(express.raw)
    participant S as WebhookService
    participant V as SignatureVerifier
    participant I as IdempotencyStore
    participant H as EventHandler
    P->>R: POST /api/v1/webhooks/internal (raw bytes)
    R->>S: process(rawBody, headers, url)
    S->>V: verify()
    V-->>S: invalid → 401 (reason logged, not returned)
    S->>S: parse + validate envelope (400 / 415 / 422)
    S->>I: begin("internal:evt_123")
    alt already completed
        I-->>S: completed
        S-->>P: 200 status: "duplicate"
    else in progress (concurrent retry)
        I-->>S: in-progress
        S-->>P: 409 + Retry-After
    else first time
        S->>H: handler(event)
        alt handler throws
            S->>I: release(key)
            S-->>P: 500 → provider retries later
        else success
            S->>I: complete(key, "processed")
            S-->>P: 200 status: "processed"
        end
    end
```

### Building blocks

| Piece | Role |
|---|---|
| `WebhookSignatureVerifier` | Interface: `verify(request) → { valid } or { valid: false, reason }` |
| `HmacSha256SignatureVerifier` | Our generic scheme for senders we control |
| `WebhookProvider` | Pairs a verifier with a parser: `name`, `verifier`, `parseEvent()` |
| `WebhookHandlerRegistry` | Event type → handler (`test.ping`, `call.started`, `call.completed`) |
| `WebhookService` | The pipeline above, framework-independent and unit-testable |

Unknown event types are **acknowledged** (`200 "ignored"`): returning an error would
make the sender retry an event we will never handle.

### Our generic signature scheme

```text
X-Webhook-Timestamp: 1767225600                    (Unix seconds)
X-Webhook-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
```

- Signing the **raw bytes** means re-serialized JSON (different spacing or key order) fails, as it should.
- Including the **timestamp** and rejecting anything older than 5 minutes stops **replay attacks**.
- Comparison uses `crypto.timingSafeEqual`, so response time doesn't reveal how many characters matched.
- The **signature is checked before the body is parsed**: unauthenticated input never reaches the JSON parser or Zod.
- Without `WEBHOOK_SIGNING_SECRET` in production, the `internal` provider is not registered at all (→ 404). Fail closed.

### How Twilio signature validation will be implemented (not done yet)

The generic verifier above **does not and cannot** validate Twilio requests. Twilio uses a different algorithm:

| | Our scheme | Twilio |
|---|---|---|
| Header | `X-Webhook-Signature` + `X-Webhook-Timestamp` | `X-Twilio-Signature` |
| Algorithm | HMAC-**SHA256**, hex | HMAC-**SHA1**, base64 |
| Key | `WEBHOOK_SIGNING_SECRET` | The account's **Auth Token** |
| Signed data | `timestamp.rawBody` | The **full URL** Twilio called + every POST parameter, **sorted by name**, each `name+value` appended (for JSON bodies: URL with a `bodySHA256` query param) |
| Replay window | 5 minutes | None built in (idempotency on `CallSid` / event IDs covers it) |

Plan:

1. Add `TwilioSignatureVerifier implements WebhookSignatureVerifier`, using the official
   `twilio` package's `validateRequest(authToken, signature, url, params)` rather than
   hand-rolled crypto.
2. Reconstruct the **exact public URL** Twilio called. Behind a load balancer this needs
   `TRUST_PROXY_HOPS` set correctly (already supported) so `req.protocol`/host are the public ones;
   a mismatch is the #1 cause of "valid" Twilio requests failing.
3. Parse the `application/x-www-form-urlencoded` raw body into params for both the
   signature and a `TwilioWebhookProvider.parseEvent()` that maps `CallSid`, `CallStatus`, ... to `WebhookEvent`.
4. Register it in `createWebhookProviders()` only when `TWILIO_AUTH_TOKEN` is configured.
5. Test with signatures generated by the Twilio library, plus a recorded real request.

The route, service, idempotency and handler registry stay exactly as they are.

---

## 10. Idempotency

An operation is **idempotent** if repeating it has no additional effect. Webhook
*delivery* is "at least once", so *processing* must be made idempotent.

```ts
const claim = await store.begin(`${provider}:${event.id}`);
if (!claim.acquired) return claim.record.state === "completed" ? "duplicate" : 409;
try { await handler(event); } catch (e) { await store.release(key); throw e; }
await store.complete(key, "processed");
```

Details that matter:

- `begin` must be **atomic**: two simultaneous deliveries must not both acquire the key.
  In memory that's guaranteed by Node's single thread (no `await` between check and set).
  With several server instances: Redis `SET key value NX PX <ttl>` or a SQL table with a `UNIQUE` key.
- **In progress ≠ done.** A concurrent duplicate gets `409 + Retry-After`, not `200`:
  if the first attempt then fails, a `200` would have lost the event.
- **Failure releases the key**, so the provider's retry is processed instead of being reported as a duplicate.
- Keys **expire** (24 h default) and the store is **bounded** (10 000 keys, oldest evicted first).

---

## 11. Rate limiting

```mermaid
flowchart LR
    Req[Request from IP] --> K["key = client IP"]
    K --> Hit["store.hit(key)<br/>count in current window"]
    Hit --> C{"count > max?"}
    C -- no --> Next["continue<br/>RateLimit-Remaining: n"]
    C -- yes --> T["429 Too Many Requests<br/>Retry-After: seconds"]
```

- **Fixed window**: each client gets `RATE_LIMIT_MAX_REQUESTS` (default 100) per
  `RATE_LIMIT_WINDOW_MS` (default 60 s). Simple and predictable; a client can burst up to
  2× at a window boundary, which is acceptable here.
- Every response carries `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`; a `429` adds `Retry-After`.
- `/api/v1/health` is exempt: load balancers poll it constantly.
- The key is `req.ip`. Behind a proxy, set `TRUST_PROXY_HOPS` to the exact number of proxies.
  Never use "trust all": anyone could then send a fake `X-Forwarded-For` and get a fresh limit per request.
- `RateLimitStore` is an interface; with multiple instances, a Redis store (`INCR` + `PEXPIRE`) shares counts.

Rate limiting is one of several **security measures** added today:

| Measure | Where |
|---|---|
| Rate limiting | `rate-limit.middleware.ts` |
| Request size limits | 1 MB JSON, 256 KB webhooks (→ 413) |
| Input validation + unknown-field rejection | Zod schemas, `validate-request.middleware.ts` |
| Secure errors | No stack traces in production; generic message for 500s; signature failure reasons only logged |
| Redaction | Logger redacts sensitive keys; request bodies/query strings are never logged; logs use IDs, not names or phone numbers |
| Production config checks | Startup fails on `AUTH_MODE=mock`, non-https CORS origins, the dev webhook secret, or a secret shorter than 32 chars; secrets are never echoed |
| Dev-only surfaces | `/docs` and `/diagnostics` are not mounted in production |
| Helmet + CORS | Preserved; CORS now also exposes `X-Request-Id`, `Location`, rate-limit headers |

---

## 12. API versioning

All routes live under `/api/v1`. When a **breaking** change is needed (removing a
field, renaming one, changing a type or meaning), we add `/api/v2` alongside v1 and
give clients time to migrate.

| Change | Breaking? |
|---|---|
| Add an optional request field or a response field | No (clients must ignore unknown response fields) |
| Add a new endpoint | No |
| Remove/rename a field, make an optional field required | **Yes** → new version |
| Change a status code or error code clients depend on | **Yes** |

URL versioning (`/v1`) was chosen over header versioning because it is visible in
logs, trivially routable, and easy to test with curl. `API_PREFIX` is a single constant.

---

## 13. API documentation

In development, open **http://localhost:3000/api/v1/docs** for Swagger UI, or fetch
`/api/v1/docs/openapi.json`. The document is **generated** from the Zod schemas,
so it can't drift from what the API actually validates. It covers the Doctor endpoints,
request/response DTOs, validation errors, pagination and the webhook endpoint.
Click **Authorize** and fill in `X-Dev-User-Id` / `X-Dev-User-Roles` to try requests.

It is not mounted in production: public API docs are a map for attackers, and this
one describes the development mock.

---

## 14. Try it

Start `npm run dev`. In PowerShell use `curl.exe` (plain `curl` is an alias for
`Invoke-WebRequest`), or use Git Bash.

```bash
# List (any role)
curl -s "http://localhost:3000/api/v1/doctors?pageSize=3&sortBy=yearsOfExperience&sortOrder=desc" \
  -H "X-Dev-User-Id: p1" -H "X-Dev-User-Roles: patient"

# Create (admin) → 201 + Location
curl -si -X POST http://localhost:3000/api/v1/doctors \
  -H "X-Dev-User-Id: admin-1" -H "X-Dev-User-Roles: admin" -H "Content-Type: application/json" \
  -d '{"firstName":"Maya","lastName":"Chen","email":"maya.chen@clinic.example","phone":"+15550123456","specialization":"pediatrics","licenseNumber":"MD-55555","yearsOfExperience":9}'

# Forbidden (patient trying to delete) → 403
curl -s -X DELETE http://localhost:3000/api/v1/doctors/<id> -H "X-Dev-User-Id: p1" -H "X-Dev-User-Roles: patient"
```

Sending a signed webhook (the dev secret is the placeholder from `constants/app.ts`):

```bash
BODY='{"id":"evt_demo_1","type":"call.started","occurredAt":"2026-12-02T10:00:00Z","data":{}}'
TS=$(date +%s)
SIG="v1=$(printf '%s' "$TS.$BODY" | openssl dgst -sha256 -hmac 'dev-only-insecure-webhook-secret-do-not-use-in-prod' | sed 's/^.* //')"
curl -s -X POST http://localhost:3000/api/v1/webhooks/internal \
  -H "Content-Type: application/json" -H "X-Webhook-Timestamp: $TS" -H "X-Webhook-Signature: $SIG" -d "$BODY"
# Run the same curl again → "status": "duplicate"
```

---

## 15. Tests

`npm test` runs 135 tests (66 from Days 1–3, 69 new). The new ones start the real app on
a random port with injected dependencies (`createApp(config, createDependencies(config, overrides))`):

| File | Covers |
|---|---|
| `tests/api/doctors.test.ts` | All methods, CRUD, invalid bodies and IDs, unknown fields, 415/405/409, pagination, max pageSize, search, filter, sort, RBAC, doctor self-edit, admin-only fields |
| `tests/api/webhooks.test.ts` | Valid/invalid/tampered/stale signatures, duplicates, ignored types, 400/415/422/413, handler failure → retry succeeds, concurrent delivery → 409 |
| `tests/api/platform.test.ts` | Request IDs, Helmet/CORS, body limit, rate limiting + 429, OpenAPI document, production restrictions (no docs/diagnostics, auth fails closed, no stack traces), config validation |
| `tests/services/stores.test.ts` | Idempotency store (atomic claim, TTL, eviction) and rate-limit store (windows, sweeping) |

---

## 16. Key takeaways

1. **Resources + methods + status codes** are the contract; keep them consistent.
2. **Validate at the edge** with one schema that also produces types and docs.
3. **Entities stay inside; DTOs go out**, mapped field by field.
4. **401 = who are you? 403 = you can't.** Roles on the route, ownership in the service.
5. **Mock auth must be impossible in production**, not just discouraged.
6. **Webhooks: verify first, parse second, process once.** Delivery is at-least-once; processing must be idempotent.
7. **A generic HMAC verifier is not a Twilio verifier.** Each provider gets its own.
8. **Bound everything**: page size, body size, request rate, idempotency memory.
