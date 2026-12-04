# Phase 2 Summary: SQL Server persistence and the clinic domain

> Phase 2 took the voice-service from in-memory demo stores to a **SQL Server** backend. It also
> added the clinic domain the voice agent will need: doctors, patients (PHI), availability and
> appointments, plus the APIs a dashboard needs. Every repository runs on two implementations
> (memory and SQL Server), and **one** contract suite proves they behave the same.

## What was built, step by step

| Step | Title | Highlights | Guide |
|---|---|---|---|
| 2.0 | SQL Server data access foundation | Kysely + tedious pool, `DATA_PROVIDER`, test-DB isolation, startup retry with classified errors, `/health/live` + `/health/ready`, migrations CLI | `docs/week-02-day-01.md` |
| 2.1 | Contract tests + Doctors on SQL Server | One contract suite for both providers, LIKE escaping, allow-listed sorting, `ROWVERSION` → `ETag` / `If-Match` → 412, idempotent seed | `step-2.1.md` |
| 2.2 | Chat on SQL Server | Gap-free per-room sequences in one transaction, idempotent retries (`ClientMessageId`), one direct room per pair (filtered unique index) | `step-2.2.md` |
| 2.3 | Tickets + webhook idempotency on SQL Server | Hash-only one-time tickets consumed by a single `DELETE … OUTPUT`, PK-based idempotency claims, `MaintenanceService` batched cleanup | `step-2.3.md` |
| 2.4 | Patients (PHI) | Masked by default, audited fail-closed reveal (`PhiAccessLog`), MRN sequence, phone lookup, RBAC, PHI log redaction | `step-2.4.md` |
| 2.5 | Clinic timezone + availability | Built-in `Temporal`, local weekly hours expanded per date (DST-aware), UTC time-off, per-doctor row lock, `RangeOverlapError` | `step-2.5.md` |
| 2.6 | Appointments | Fixed slot grid, **no double booking** (lock + filtered unique index), `Idempotency-Key`, reschedule needs `If-Match` (428), idempotent cancel | `step-2.6.md` |
| 2.7 | Dashboard APIs + complete OpenAPI | `/me`, `/dashboard/summary` (clinic-local day), committed `openapi.json`, route table ⇔ OpenAPI test | `step-2.7.md` |
| 2.8 | Phase close | Independent review, fixes (below), this summary, tag `phase-2-complete` | this file |

## Architecture at the end of Phase 2

```mermaid
flowchart TB
    subgraph HTTP["Express 5 app (createApp)"]
        MW["requestContext → helmet → cors → logger → rate limit → webhooks (raw) → json → routes → 404 → errors"]
        R["/api/v1 routers<br/>doctors · availability · slots · appointments · patients · chat · me · dashboard · settings · realtime/tickets · health"]
    end
    subgraph SVC["Services (RBAC, rules)"]
        DS[DoctorService]
        AS[AvailabilityService]
        APS[AppointmentService]
        PS[PatientService]
        CS[ChatService]
        DBS[DashboardService]
    end
    subgraph REPO["Repository interfaces"]
        I["one interface per resource"]
        M["In-memory implementations<br/>(dev / unit tests)"]
        S["SqlServer* implementations<br/>(Kysely, typed queries)"]
    end
    DB[("SQL Server<br/>VoiceAgentDev / VoiceAgentTest")]
    CT["tests/contracts/*<br/>run against BOTH"]
    WS["WebSocket /ws/v1/realtime<br/>(tickets, chat, presence)"]
    MS["MaintenanceService<br/>(expired rows, every 60 s)"]

    MW --> R --> SVC --> I
    I --> M
    I --> S --> DB
    CT -.proves.-> M
    CT -.proves.-> S
    WS --> CS
    MS --> S
```

## Key ideas worth remembering

1. **The database owns the invariants.** Unique constraints, filtered unique indexes and CHECKs are
   the last line of defense. Application pre-checks only give friendlier errors. Examples: one email
   per doctor, one booked appointment per doctor and start time, one direct room per pair.
2. **One contract, two implementations.** The memory store must behave exactly like SQL Server, down
   to these details:
   - case-insensitive uniqueness;
   - lowercase GUIDs;
   - `DuplicateKeyError` / `VersionMismatchError`.

   The shared contract suites make that testable.
3. **Optimistic concurrency with `ROWVERSION`.** Responses carry a strong `ETag`. Writes send
   `If-Match`; a stale one gives `412`. Rescheduling *requires* it (`428`). The check and the write
   happen in one statement (`WHERE Id = @id AND RowVersion IN (...)`).
4. **Pessimistic locking where a check spans many rows.** Overlap checks (time-off, appointments)
   lock the doctor row (`UPDLOCK, HOLDLOCK`) inside a transaction, so writes for one doctor run one
   at a time. Other doctors are unaffected. In memory, `KeyedMutex` plays the same role.
5. **Idempotency everywhere a retry is likely.**
   - webhooks: `provider:eventId`;
   - chat sends: `ClientMessageId`;
   - bookings: `Idempotency-Key` + a SHA-256 of the body;
   - cancel: naturally idempotent.
6. **Time.** Store instants in UTC. Keep weekly rules as **local** wall-clock times. Expand them per
   local date with `Temporal`; never add 24 h. A "day" is local midnight to local midnight, which
   lasts 23 or 25 h on DST days.
7. **PHI by design.**
   - responses are masked by default;
   - reveals are audited, and the audit row is written *before* the value is returned (fail closed);
   - `no-store`;
   - the logger redacts PHI keys, and logs carry IDs only;
   - "missing" and "not yours" return the same 403.
8. **Errors never leak internals.** Driver errors become classified codes (`describeDatabaseError`,
   `DatabaseQueryError`). SQL text and duplicate values are never logged or returned.
9. **Documentation that cannot drift.** OpenAPI is generated from Zod. A test compares it with the
   live route table, and another fails if the committed `openapi.json` is stale.

## Numbers

- 6 migrations, all reversible: the migrations test rolls every one back and re-applies it.
- Tests at the phase close: **444** unit/API tests and **149** integration tests (SQL Server).

## Independent review (2.8)

An independent reviewer (a separate agent that saw the code, not our conclusions) checked all of
Phase 2 for security, correctness and convention problems. Every finding was checked against the code
before anything was changed.

| # | Finding | Verdict | What we did |
|---|---|---|---|
| 1 | A retry with the same `Idempotency-Key`, racing its own first attempt, could get **409 SLOT_UNAVAILABLE** although the booking succeeded (SQL checked the slot before the key). | Confirmed (proved with a failing contract test) | SQL `book` checks the key under the doctor lock **before** the overlap, like memory. The service treats any slot conflict as "maybe my own first attempt": if the key exists, it replays. New contract test (10 parallel, one key) plus API tests on both providers. |
| 2 | On SQL Server, **reschedule** read the version and status, then ran an unconditional UPDATE. A concurrent cancel (which takes no doctor lock) could slip in between. | Confirmed | The UPDATE now also requires `Status = 'booked' AND RowVersion IN (…)`; when no row is updated, it re-reads to report 412 or 409. |
| 3 | A login with **both** `doctor` and `patient` roles could reschedule other patients' appointments with that doctor. | Confirmed | Rescheduling now requires staff, admin, or being the appointment's **patient** (`isOwnPatient`). API test added. |
| 4 | A booking can race with new time-off for the same slot. | Not a bug | Time-off may deliberately be added over existing bookings (staff then rebook). The race result equals the legal order "booked first, then time-off". Documented here. |
| 5 | The in-memory appointments did not imitate `ON DELETE CASCADE`. | Confirmed | The memory repository now forgets appointments whose doctor or patient is gone. A cascade test moved into the shared contract suite. |
| 6 | Rows with equal sort values come back in a different order on memory and SQL Server (GUID byte order vs text). | Accepted | Both orders are stable, so paging never loses or repeats rows; only the order of exact ties differs. Listed under limitations. |
| 7 | `npm test` could flake when Windows handed out a port that `fetch()` refuses (e.g. 6000). | Confirmed | The test helpers pick a new port when they get a blocked one. |
| 8 | A doctor's self-edit compared IDs case-sensitively. | Confirmed | Compared case-insensitively, like everywhere else; test added. |
| 9 | Chat history queries used `.top(limit)` without `topLimit()`. | Confirmed (convention) | `topLimit()` added. |

The reviewer also confirmed that these hold:
- no SQL injection paths;
- no SQL text or PHI in errors or logs;
- PHI is masked, and reveals are audited and fail closed;
- "missing" and "not yours" give the same 403;
- dev-only routes are unreachable in production;
- the doctor-lock and filtered-index protection against double booking;
- gap-free chat sequences;
- single-statement ticket consumption;
- the DST handling.

## Known limitations / future work

- **Auth is still a mock** (`X-Dev-User-*` headers). A real JWT / identity provider comes later; the
  `AuthProvider` interface is ready for it.
- **Rate limit and presence are in memory**, so they are per instance. Redis comes later.
- **Logins:** one SQL login does both DDL and DML in dev. Production should separate the migration
  login from the app login (`db_datareader`/`db_datawriter`).
- **Dashboard counts** use one `COUNT(*)` per status. That is fine for a clinic; at larger scale, use
  one grouped query or a cached read model.
- **Reminders, no-shows and appointment types** are not modelled yet.
- **Tie order differs by provider** for rows with equal sort values (SQL Server orders `uniqueidentifier` by its byte layout). Each provider is stable on its own.

## Quiz (10 questions)

1. Why does every repository have both an in-memory and a SQL Server implementation, and what makes
   sure they behave the same?
   <details><summary>Answer</summary>Memory keeps unit tests fast and lets the app run with no database; SQL Server is production. One shared contract suite (tests/contracts) runs against both, so any difference (case-insensitive uniqueness, ID format, error types) fails a test.</details>

2. A client sends `PATCH /doctors/:id` with `If-Match: "00000000000007D1"`, but the row's version is
   now `…07D5`. What happens, and why is it safe under concurrency?
   <details><summary>Answer</summary>412 PRECONDITION_FAILED and nothing is written. The UPDATE has `WHERE Id = @id AND RowVersion IN (@v)`, so the check and the write are one atomic statement: no other writer can slip in between.</details>

3. Two receptionists book the same doctor at the same minute at the same instant. Name the two
   mechanisms that guarantee only one succeeds.
   <details><summary>Answer</summary>The transaction first locks the doctor row (UPDLOCK, HOLDLOCK), so bookings for that doctor are serialized and the overlap check is reliable. Underneath, the filtered unique index UX_Appointments_DoctorId_StartsAt_Booked (WHERE Status = 'booked') rejects a second booked row even if code were wrong (2601 → 409).</details>

4. Why is the unique index on appointments *filtered* (`WHERE Status = 'booked'`)?
   <details><summary>Answer</summary>A cancelled appointment must free its slot. Without the filter, the cancelled row would still hold (DoctorId, StartsAt) and block a new booking.</details>

5. A booking request times out on the client, which retries with the same `Idempotency-Key`. What
   does the server return, and what if the retry has a different body?
   <details><summary>Answer</summary>Same body (same SHA-256): the original appointment, 201 with `Idempotent-Replayed: true`, and no second booking. Different body: 422 IDEMPOTENCY_KEY_REUSED.</details>

6. A doctor works Mondays 09:00–12:00 in America/New_York. Why do we store `09:00` (local) instead of
   `13:00Z`?
   <details><summary>Answer</summary>The doctor's hours follow the local clock. 09:00 local is 13:00Z in summer and 14:00Z in winter. Storing local rules and expanding them per date with Temporal keeps the right local time across DST.</details>

7. How long is the local day 2030-03-10 in New York, and how does the dashboard compute its window?
   <details><summary>Answer</summary>23 hours (clocks spring forward). The window is `date.toZonedDateTime(zone)` to `date.add({days: 1}).toZonedDateTime(zone)`, two real local midnights converted to UTC, never "+24 h".</details>

8. Why does a patient asking for someone else's record get **403**, the same as for a record that does
   not exist?
   <details><summary>Answer</summary>Different answers (404 vs 403) would let an attacker enumerate which patient IDs exist. Returning the same status for "missing" and "not yours" leaks nothing.</details>

9. What happens when a staff member reveals a patient's phone number, and why is the order of steps
   important?
   <details><summary>Answer</summary>The service writes a PhiAccessLog row (who, which field, when, request ID; never the value) and only then returns the value. If the audit write fails, the reveal fails (fail closed), so no unaudited PHI access is possible.</details>

10. How does the project make sure the OpenAPI file used by the dashboard matches the real API?
    <details><summary>Answer</summary>The document is generated from the same Zod schemas that validate requests. A test walks Express's route table and compares it with the documented operations both ways. Another test fails if the committed openapi.json differs from a fresh render (`npm run openapi:export`).</details>

## বাংলা সারসংক্ষেপ

Phase 2-এ voice-service in-memory ডেমো থেকে SQL Server-ভিত্তিক backend-এ পরিণত হয়েছে।

**কী যোগ হয়েছে**
- ডাক্তার, রোগী (PHI), ক্লিনিকের সময় অঞ্চল ও ডাক্তারের সময়সূচি;
- অ্যাপয়েন্টমেন্ট, চ্যাট, এককালীন টিকিট ও webhook idempotency;
- ড্যাশবোর্ডের API।

প্রতিটি repository-র দুটি রূপ আছে: memory আর SQL Server। একই contract টেস্ট দুটিকেই প্রমাণ করে।

**মূল শিক্ষা**
- ডাটাবেসের constraint-ই শেষ রক্ষাকবচ।
- একসাথে লেখার সময় সুরক্ষা: `ROWVERSION` + `ETag`/`If-Match` (412/428), আর ডাক্তারের row lock।
- Double booking অসম্ভব: lock আর filtered unique index।
- Retry নিরাপদ: `Idempotency-Key`।
- সময় UTC-তে রাখা হয়, কিন্তু সাপ্তাহিক নিয়ম স্থানীয় সময়ে। Temporal দিয়ে DST ঠিক রাখা হয়।
- PHI সবসময় mask করা থাকে, আর প্রকাশ করার আগে audit লেখা হয়।

শেষে স্বাধীন review হয়েছে, পাওয়া সমস্যাগুলো ঠিক করা হয়েছে, আর tag `phase-2-complete` দেওয়া হয়েছে। পরের ধাপ Phase 3: ক্লিনিক ড্যাশবোর্ড UI।
