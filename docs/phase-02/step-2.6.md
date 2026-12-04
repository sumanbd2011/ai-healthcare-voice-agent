# Phase 2.6: Appointments

> **Goal:** booking that can **never** double-book, even when many people click "Book" on the
> same slot at the same moment, and that is safe to retry when the network drops.

## What we built

| Piece | What it does |
|---|---|
| `GET /doctors/:id/slots?from&to` | Free **future** slots: weekly hours cut into a fixed grid, minus time-off, minus booked appointments, minus the past. `from`/`to` are local clinic dates (inclusive, max 31 days). |
| `POST /appointments` + `Idempotency-Key` | Books a slot. A retry with the same key returns the original (`201`, `Idempotent-Replayed: true`). The same key with a different body → `422 IDEMPOTENCY_KEY_REUSED`. A missing key → `400`. |
| `GET /appointments`, `GET /appointments/:id` | List (filters: doctor, patient, status, start range; paged, by start time) and detail with an `ETag`. |
| `PATCH /appointments/:id {startsAt}` | Reschedule to another free slot of the same doctor. **`If-Match` is required**: missing → `428 PRECONDITION_REQUIRED`, stale → `412`. |
| `POST /appointments/:id/cancel` | Cancel. **Idempotent**: cancelling twice returns `200` both times. The slot becomes free again. |
| Migration `2026_12_03_006_create_appointments` | `dbo.Appointments` with the **filtered unique index** `UX_Appointments_DoctorId_StartsAt_Booked` and `UQ_Appointments_CreatedBy_IdempotencyKey`. |
| `KeyedMutex` (`src/utils/keyed-mutex.ts`) | The in-memory per-doctor lock. |
| Doctor access to patients | A doctor may now read and reveal a patient **they have a booked appointment with** (and loses access when it is cancelled). |

New error codes: `SLOT_UNAVAILABLE` (409), `IDEMPOTENCY_KEY_REUSED` (422) and `PRECONDITION_REQUIRED` (428).

## The slot grid

```mermaid
flowchart LR
    W["Weekly hours<br/>Mon 09:00-12:00 (local)"] --> E["expand per local date<br/>(Temporal, DST-aware)"]
    E --> G["slotsOf: 30-min grid<br/>09:00, 09:30, ... 11:30"]
    G --> F{"remove"}
    T["time-off"] --> F
    B["booked appointments"] --> F
    N["the past"] --> F
    F --> S["free slots"]
```

The grid always starts at the **start of the weekly interval**. Time-off removes whole slots; it
never shifts the grid. A booking must start **exactly** on a grid slot. A start off the grid
(09:10), outside the hours or in the past is a client mistake → `422`. A slot on the grid that is
taken or in time-off → `409 SLOT_UNAVAILABLE` ("someone was faster, pick another one").

## How double booking is made impossible

Two receptionists click "Book 09:00" at the same moment. Without care, both requests check
"is 09:00 free?", both see "yes", and both insert. That is a **race condition**.

We use two layers:

```mermaid
sequenceDiagram
    participant A as Request A
    participant B as Request B
    participant DB as SQL Server
    A->>DB: BEGIN; SELECT doctor WITH (UPDLOCK, HOLDLOCK)
    B->>DB: BEGIN; SELECT doctor WITH (UPDLOCK, HOLDLOCK)
    Note over B,DB: B waits: A holds the doctor's lock
    A->>DB: overlap check → none; INSERT 09:00; COMMIT
    DB-->>B: lock granted
    B->>DB: overlap check → finds A's row
    B-->>B: RangeOverlapError → 409 SLOT_UNAVAILABLE
```

1. **The per-doctor lock (application logic).** Booking and rescheduling run in a transaction that
   first locks the doctor's row (`UPDLOCK, HOLDLOCK`). Requests for one doctor queue up, while
   other doctors are not blocked at all. Inside the lock, we check for any **overlapping** booked
   appointment. This also catches partial overlaps, which can happen after a doctor changes the
   slot length from 30 to 15 minutes.
2. **The filtered unique index (the database's guarantee).**
   ```sql
   CREATE UNIQUE INDEX UX_Appointments_DoctorId_StartsAt_Booked
     ON dbo.Appointments (DoctorId, StartsAt) WHERE Status = 'booked'
   ```
   Even if a bug, a script or a future code path skipped the lock, SQL Server itself refuses a
   second **booked** row for the same doctor and start (error 2601 → `DuplicateKeyError("startsAt")`
   → 409). Cancelled rows are outside the filter, so a cancelled slot can be booked again while
   the history stays.

The in-memory implementation does the same with a `KeyedMutex` keyed by doctor ID.

**Acceptance:** 20 parallel bookings of one slot → exactly **1 × 201 and 19 × 409
`SLOT_UNAVAILABLE`**, tested over HTTP on both providers. The contract suite also races two
reschedules into one slot, and a reschedule against a cancel.

### Other ways to do it (and why we didn't)

| Approach | How | Pros | Cons |
|---|---|---|---|
| **Fixed grid + filtered unique index + per-doctor row lock** (ours) | as above | The database enforces the invariant; simple; per-doctor locks don't block other doctors | Needs a fixed grid for the index to bite (we have one); the lock serializes one doctor's bookings |
| `SERIALIZABLE` + range check | `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`, then `SELECT … WITH (UPDLOCK, HOLDLOCK) WHERE DoctorId=@d AND StartsAt < @end AND EndsAt > @start`, then INSERT | Works for free-form times (no grid); key-range locks cover only that range | Key-range locks depend on the indexes (a missing index means a table-range lock); **deadlocks** between concurrent inserts are common and must be retried (error 1205) |
| `sp_getapplock` | `EXEC sp_getapplock @Resource = 'doctor:<id>', @LockMode = 'Exclusive', @LockOwner = 'Transaction'` | A named lock without touching any table; flexible | Invisible to the schema: forget it in one code path and nothing stops a double booking; no constraint backs it |

The deciding argument: with the unique index, **correctness does not depend on every code path
remembering a lock**. The lock just turns a would-be 2601 error into a clean 409 and handles
partial overlaps.

## Idempotency: safe retries

Mobile networks drop responses. If the app re-sends "Book 09:00" after a timeout, it must not
book twice. So every booking request carries `Idempotency-Key: <uuid>`:

```mermaid
flowchart TD
    R["POST /appointments<br/>Idempotency-Key: K"] --> L{"(createdBy, K) exists?"}
    L -- no --> BK["validate slot → book<br/>(store K + SHA-256 of the body)"] --> C201["201 Created"]
    L -- "yes, same body hash" --> RP["201 + Idempotent-Replayed: true<br/>(the ORIGINAL appointment)"]
    L -- "yes, different body" --> E422["422 IDEMPOTENCY_KEY_REUSED"]
```

- The key is unique **per user** (`UQ_Appointments_CreatedBy_IdempotencyKey`), so two users can't collide.
- The body hash is computed on the **normalized** body: `…+06:00` and the same instant in `Z` count as one request.
- If two requests with the same key race, the unique constraint lets only one insert. The other re-reads the winner and replays it.

## Who may do what

| Action | patient | doctor | staff | admin |
|---|---|---|---|---|
| See slots | ✅ | ✅ | ✅ | ✅ |
| Book | own record | ❌ | ✅ | ✅ |
| List / get | own | own | all | all |
| Reschedule (If-Match) | own | ❌ | ✅ | ✅ |
| Cancel | own | own | ✅ | ✅ |
| Read/reveal a patient | own | **with a booked appointment** | all | all |

A patient or doctor gets the same `403` for "not yours" and "doesn't exist", so IDs can't be
probed. Appointment responses are `Cache-Control: no-store`, and the visit `reason` (PHI) is never
logged.

## Try it (Windows, PowerShell)

```powershell
npm run db:migrate      # applies 2026_12_03_006
$env:PORT="3101"; $env:DATA_PROVIDER="sqlserver"; npm run dev
```

```powershell
$H = @("-H","X-Dev-User-Id: reception-1","-H","X-Dev-User-Roles: staff")
$base = "http://localhost:3101/api/v1"
$doc = (curl.exe -s "$base/doctors?pageSize=1" @H | ConvertFrom-Json).data[0].id
$pat = (curl.exe -s "$base/patients?pageSize=1" @H | ConvertFrom-Json).data[0].id
'{"slotMinutes":30,"weeklyHours":[{"day":"monday","start":"09:00","end":"12:00"}]}' | Out-File -Encoding ascii -NoNewline s.json
curl.exe -s -X PUT "$base/doctors/$doc/availability" @H -H "Content-Type: application/json" --data-binary "@s.json"
curl.exe -s "$base/doctors/$doc/slots?from=2030-01-07&to=2030-01-07" @H

"{`"doctorId`":`"$doc`",`"patientId`":`"$pat`",`"startsAt`":`"2030-01-07T09:00:00+06:00`"}" | Out-File -Encoding ascii -NoNewline b.json
$k = [guid]::NewGuid()
curl.exe -i -X POST "$base/appointments" @H -H "Content-Type: application/json" -H "Idempotency-Key: $k" --data-binary "@b.json"
curl.exe -i -X POST "$base/appointments" @H -H "Content-Type: application/json" -H "Idempotency-Key: $k" --data-binary "@b.json"       # replay
curl.exe -s -X POST "$base/appointments" @H -H "Content-Type: application/json" -H "Idempotency-Key: new-$k" --data-binary "@b.json"  # 409
```

## Tests

- `tests/contracts/appointment-repository.contract.ts` has 11 tests on **both** implementations: round-trip, per-user keys, overlaps, idempotent cancel, reschedule rules, filters and paging, `hasBooked`, and three races.
- `tests/api/appointments.test.ts` covers slots, idempotency, 422 vs 409, the 20-way race, RBAC, 428/412, cancel, parallel reschedules, CORS, and doctor access to patients.
- `tests/integration/appointments-api.test.ts` runs the 20-way race on SQL Server (one row), checks that the **index alone** rejects a direct second insert (2601) while a cancelled duplicate is allowed, plus replay, cancel and reschedule.
- `tests/utils/keyed-mutex.test.ts` checks ordering, independence of keys, release on error, and no lost updates. `clinic-time.test.ts` covers `slotsOf` and `rangesOverlap`.

## Interview questions

1. **Why isn't "check if the slot is free, then insert" enough?**
   Two requests can both run the check before either inserts. Both see "free" and both insert.
   You need either a lock that serializes the check and the insert, or a constraint that makes the
   second insert fail. We use both.
2. **What does a filtered unique index give you that a normal one can't?**
   It enforces uniqueness only for rows matching the filter (`Status = 'booked'`). A slot can have
   many cancelled rows (history) but only one booked row. A normal unique index on
   `(DoctorId, StartsAt)` would block re-booking a cancelled slot.
3. **What is an Idempotency-Key, and why store a hash of the body?**
   A client-chosen ID for one logical operation. Retrying with the same key returns the first
   result instead of doing the work again. The hash detects misuse: the same key with a different
   request is an error (422), not a silent replay of something else.
4. **Why require If-Match for reschedule but not for cancel?**
   Rescheduling based on stale data (someone already moved or cancelled it) silently overwrites
   their decision, so the client must prove it saw the current version (428 without it). Cancel is
   idempotent and its outcome is the same whoever does it first, so If-Match is optional.
5. **When would you pick `sp_getapplock` or SERIALIZABLE instead?**
   For free-form times without a grid, where no unique index can express "no overlap".
   SERIALIZABLE key-range locks work but need the right index and deadlock retries.
   `sp_getapplock` is a flexible named lock, but every code path must remember to take it.

## বাংলা সারসংক্ষেপ

এই ধাপে অ্যাপয়েন্টমেন্ট বুকিং যোগ হয়েছে। ডাক্তারের সাপ্তাহিক সময়কে নির্দিষ্ট দৈর্ঘ্যের স্লটে
ভাগ করা হয় (fixed grid), তারপর ছুটি, আগে বুক হওয়া স্লট আর অতীতের সময় বাদ দিয়ে খালি স্লট দেখানো
হয় (`GET /doctors/:id/slots`)। একই স্লট দুবার বুক হওয়া অসম্ভব, দুই স্তরে: (১) ট্রানজ্যাকশনে
ডাক্তারের row লক করে ওভারল্যাপ চেক, (২) ডাটাবেসের filtered unique index `(DoctorId, StartsAt)
WHERE Status='booked'`, যা কোডে ভুল থাকলেও দ্বিতীয় বুকিং আটকায়। ২০টা একসাথে অনুরোধে ঠিক ১টা সফল
(201), বাকি ১৯টা 409 `SLOT_UNAVAILABLE`। `Idempotency-Key` হেডার দিয়ে নেটওয়ার্ক সমস্যায় আবার
পাঠালেও দুবার বুক হয় না; একই key-তে অন্য বডি পাঠালে 422। রিশিডিউলে `If-Match` বাধ্যতামূলক (না দিলে
428, পুরোনো হলে 412); ক্যানসেল idempotent। ডাক্তার এখন শুধু তাঁর বুক করা রোগীদের তথ্য দেখতে পারেন।
