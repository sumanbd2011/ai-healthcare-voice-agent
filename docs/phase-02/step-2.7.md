# Phase 2.7: Dashboard APIs + complete OpenAPI

> **Goal:** give the clinic dashboard (Phase 3) everything it needs, and describe **every** route in
> one exported, committed `openapi.json`. Tests make sure that file can never lie.

## What we built

| Piece | What it does |
|---|---|
| `GET /me` | Who is signed in: `id`, `roles`, the clinic `timeZone`, and the linked `patientId` / `doctorId` (or `null`). The dashboard uses it to decide which screens to show. |
| `GET /dashboard/summary?date=YYYY-MM-DD` | One clinic day at a glance: appointment counts (total / booked / cancelled), up to 10 upcoming bookings, and the doctors working that day with their hours (minus time-off) and booked count. Without `date` it is **today in the clinic's zone**. |
| Scopes | Staff and admin see the whole clinic (`scope: "clinic"`). A doctor sees only their own appointments and hours (`scope: "doctor"`). Patients → `403`. |
| `AvailabilityRepository.listSchedules()` | All weekly schedules in **two** queries (not one per doctor). It is in the shared contract suite, so it is proven on both providers. |
| `appointment.mapper.ts` | `toAppointmentResponse()`, shared by `/appointments` and the dashboard, so an appointment looks the same everywhere. |
| OpenAPI: system routes | `/health`, `/health/live`, `/health/ready` (with its **503** `ServiceUnavailable` response) and `/info` are now documented. Their Zod schemas (`system.schemas.ts`) are checked **at compile time** against the TypeScript interfaces. |
| `npm run openapi:export` | Writes `openapi.json` at the repository root. The dashboard will generate its typed client from it (`openapi-typescript`). |
| Contract tests (`tests/api/openapi-contract.test.ts`) | Route table = OpenAPI paths; `openapi.json` not stale; the export does not depend on `.env`; every `$ref` resolves; every list uses the same paging rules. |

## How the summary is built

```mermaid
flowchart TD
    Q["GET /dashboard/summary?date=2030-03-11"] --> A{"Who is asking?"}
    A -- "staff / admin" --> C["scope = clinic<br/>doctorId = (all)"]
    A -- "doctor" --> D["scope = doctor<br/>doctorId = me"]
    A -- "patient" --> X["403"]
    C --> W
    D --> W
    W["Day window:<br/>local midnight → next local midnight<br/>(converted to UTC)"] --> P1["count booked<br/>(findPage, pageSize 1)"]
    W --> P2["count cancelled"]
    W --> P3["next 10 booked<br/>from max(now, midnight)"]
    W --> P4["schedules → hours that date<br/>minus time-off<br/>+ booked count"]
    P1 & P2 & P3 & P4 --> R["one JSON response"]
```

The four parts run **in parallel** (`Promise.all`). Counting uses `findPage(..., pageSize: 1)` and
reads only `totalRecords`: on SQL Server that is a `COUNT(*)`, so no rows are loaded just to be counted.

### Why "today" is tricky

"Today" means the **clinic's** date, not the server's and not UTC's.

| Clinic zone | Local time | UTC time | Clinic date | UTC date |
|---|---|---|---|---|
| Asia/Dhaka (+06:00) | 01:00 on 7 Jan | 19:00 on 6 Jan | **7 Jan** | 6 Jan |
| America/New_York | 10 Mar 2030 (DST starts) | n/a | the day is **23 h** long | n/a |
| America/New_York | 3 Nov 2030 (DST ends) | n/a | the day is **25 h** long | n/a |

So the window is computed with `Temporal`: `date.toZonedDateTime(zone)` gives local midnight, and
`date.add({ days: 1 })` gives the next one. We never add 24 hours. The response shows both ends in
UTC (`startsAt`, `endsAt`), so a client can check it.

```text
GET /dashboard/summary?date=2030-03-11   (America/New_York)
→ startsAt 2030-03-11T04:00:00.000Z   (midnight, -04:00)
  endsAt   2030-03-12T04:00:00.000Z
```

## Keeping the documentation honest

A hand-written API document drifts: someone adds a route and forgets the docs. We prevent that in
three layers.

```mermaid
flowchart LR
    Z["Zod schemas<br/>(validate requests)"] --> G["buildOpenApiDocument()"]
    G --> S["/api/v1/docs (dev only)"]
    G --> F["npm run openapi:export<br/>→ openapi.json (committed)"]
    F --> DSH["dashboard: openapi-typescript<br/>→ typed client"]
    T1["test: Express route table<br/>== OpenAPI paths"] -.checks.-> G
    T2["test: openapi.json<br/>== freshly rendered"] -.checks.-> F
```

1. **Generated, not written.** Request and response shapes come from the same Zod schemas that
   validate requests.
2. **The route table test.** It walks Express's router (`app.router.stack`, recursively, using each
   layer's mount path) and lists every `METHOD /path` under `/api/v1`. Dev-only `/docs` and
   `/diagnostics` are left out. It must equal the list of operations in the document, in **both**
   directions:
   - a route nobody documented fails the test;
   - a documented path that does not exist ("phantom") fails it too.
   The `405` catch-alls (`.all(methodNotAllowed)`) are ignored, because they are not operations.
3. **The stale-file test.** It renders the document again and compares it with the committed
   `openapi.json`. Windows line endings are normalized first. Forgot `npm run openapi:export`? The
   test tells you.

The export uses a **fixed** configuration (development, mock auth, memory), not your `.env`. That
way the file changes only when the API changes, never because two developers have different settings.

### Compile-time checks for the system payloads

`/health` and `/info` build plain objects typed by interfaces (`HealthStatus`, `AppInfo`...). Their
documentation schemas live in `src/modules/docs/system.schemas.ts`, followed by:

```ts
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
true satisfies Same<z.output<typeof healthStatusSchema>, HealthStatus>;
```

If someone adds a field to `HealthStatus` and not to the schema, `npm run typecheck` fails.

### One rule for every list

All five paginated lists (`/doctors`, `/patients`, `/patients/{id}/access-log`, `/appointments` and
`/chat/rooms`) follow the same rules:

- they use the shared `paginationQueryShape`: `page` ≥ 1 (default 1), and `pageSize` from 1 up to a maximum of at most 100;
- `sortOrder` is `asc|desc`;
- every response carries the same `pagination` block.

A test reads the OpenAPI document and fails if a new list breaks the pattern. Chat **history** is
intentionally different: it pages by message `sequence` (a cursor), because new messages arrive all
the time.

## Try it (Windows, PowerShell)

```powershell
npm run build
$env:PORT = "3101"; $env:DATA_PROVIDER = "sqlserver"; node dist/server.js
```

In a second window:

```powershell
# Who am I?
curl.exe -s http://localhost:3101/api/v1/me -H "X-Dev-User-Id: reception-1" -H "X-Dev-User-Roles: staff"

# Today in the clinic (clinic scope)
curl.exe -s http://localhost:3101/api/v1/dashboard/summary -H "X-Dev-User-Id: reception-1" -H "X-Dev-User-Roles: staff"

# A given local date, as a doctor (use a real doctor ID from GET /doctors)
curl.exe -s "http://localhost:3101/api/v1/dashboard/summary?date=2030-01-07" -H "X-Dev-User-Id: <doctor-guid>" -H "X-Dev-User-Roles: doctor"

# Patients may not see it → 403
curl.exe -s -o NUL -w "%{http_code}`n" http://localhost:3101/api/v1/dashboard/summary -H "X-Dev-User-Id: p1" -H "X-Dev-User-Roles: patient"

# Regenerate the contract file after changing a route or schema
npm run openapi:export
git diff --stat openapi.json
```

Swagger UI (development only): <http://localhost:3101/api/v1/docs/> now shows the **System** and
**Account** groups too.

## Tests

| Test | Proves |
|---|---|
| `tests/api/dashboard.test.ts` | `/me` for each role; clinic and doctor scope; cancelled and other-day bookings counted correctly; a doctor fully on time-off is not "working"; partial time-off trims hours; sorting by last name; 23 h / 25 h DST days; default date = clinic today; invalid dates → 422. |
| `tests/integration/dashboard-api.test.ts` | The same numbers on SQL Server; a non-GUID doctor user never reaches SQL as a `uniqueidentifier`. |
| `tests/api/openapi-contract.test.ts` | Route table ⇔ OpenAPI, stale file, environment-independent export, `$ref`s resolve, paging rules. |
| Availability contract (`listSchedules`) | Both providers return every schedule with its hours, sorted by doctor ID. |

Totals: **440** unit/API tests and **146** integration tests passing.

## Interview questions

1. **Why does the summary compute "today" in the clinic's time zone instead of using UTC?**
   Staff think in local days. At 01:00 in Dhaka it is still "yesterday" in UTC, so a UTC-based
   dashboard would show the wrong appointments. The server converts the local day's two midnights to
   UTC instants and queries with those.

2. **Why not just add 24 hours to midnight to get the end of the day?**
   On DST days the local day is 23 or 25 hours long. Adding 24 h would drop or double-count an hour of
   appointments. `Temporal`'s `date.add({ days: 1 })` followed by `toZonedDateTime` gives the real
   next midnight.

3. **How do you keep an OpenAPI document in sync with the code?**
   Generate it from the validation schemas, and test it. One test compares the framework's route table
   with the documented paths in both directions; another fails when the committed export is stale.
   Type-level checks tie hand-written schemas to their interfaces.

4. **Why commit a generated file like `openapi.json`?**
   It is the **contract** between the backend and the dashboard (and future clients). A committed file
   shows API changes in code review as a readable diff, and the frontend can build without starting the
   backend. The stale-file test prevents the usual downside, a forgotten regeneration.

5. **How do you count rows for a dashboard without loading them?**
   Ask the repository for a page of size 1 and read `totalRecords`. On SQL Server that runs a
   `COUNT(*)` with the same `WHERE` as the list. The counts run in parallel with the other queries. For
   much bigger clinics you would add a single grouped query (`GROUP BY Status`) or a cached read model.

## বাংলা সারসংক্ষেপ

এই ধাপে ড্যাশবোর্ডের জন্য দুটি নতুন API যোগ হয়েছে।
- `GET /me`: কে লগ-ইন করেছে, তার role, ক্লিনিকের টাইম জোন, আর তার সাথে যুক্ত patient বা doctor রেকর্ড জানায়।
- `GET /dashboard/summary`: ক্লিনিকের **স্থানীয়** একটি দিনের হিসাব দেয়: মোট, বুক করা ও বাতিল অ্যাপয়েন্টমেন্টের সংখ্যা, পরের ১০টি বুকিং, আর সেদিন কোন ডাক্তাররা কাজ করছেন।

কে কী দেখবে:
- staff ও admin পুরো ক্লিনিক দেখে;
- doctor শুধু নিজের তথ্য দেখে;
- patient পায় 403।

দিনের সীমা Temporal দিয়ে হিসাব করা হয়, তাই DST-র দিনে ২৩ বা ২৫ ঘণ্টার দিনও ঠিকভাবে ধরা পড়ে।

OpenAPI এখন **প্রতিটি** route বর্ণনা করে: health, info, ready (503 সহ), `/me` আর dashboard।
- `npm run openapi:export` রিপোজিটরির রুটে `openapi.json` লেখে, আর ফাইলটি commit করা হয়।
- একটি টেস্ট Express-এর route table আর OpenAPI-এর path দুই দিক থেকে মিলিয়ে দেখে।
- আরেকটি টেস্ট `openapi.json` পুরনো হয়ে গেলে fail করে।
- আরেকটি টেস্ট দেখে, সব paginated list একই নিয়ম মানে কি না।

ফলে ড্যাশবোর্ড (Phase 3) এই ফাইল থেকে নির্ভরযোগ্যভাবে typed client বানাতে পারবে।
