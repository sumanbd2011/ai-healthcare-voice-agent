# Phase 2.3: Realtime tickets + webhook idempotency on SQL Server, expiry cleanup

**Goal:** two kinds of short-lived data survive a restart and work across several server instances:
- **one-time WebSocket tickets** (`POST /api/v1/realtime/tickets` → `?ticket=`);
- **webhook idempotency keys** ("did we already handle event `evt_123`?").

Until now both lived in a `Map` inside one Node.js process. That breaks as soon as there are **two instances behind a load balancer**:
- a ticket issued by instance A is unknown to instance B, so the WebSocket upgrade fails;
- a webhook retried to instance B is processed a second time, because only A remembers it.

With `DATA_PROVIDER=sqlserver` both stores now use SQL Server tables that every instance shares. A new `MaintenanceService` deletes the expired rows in the background.

```mermaid
flowchart LR
    LB[Load balancer] --> A[Instance A]
    LB --> B[Instance B]
    A -- "issue ticket / claim event" --> DB[(SQL Server<br/>RealtimeTickets<br/>IdempotencyKeys)]
    B -- "consume ticket / claim event" --> DB
    M[MaintenanceService<br/>every 60 s] -- "DELETE TOP (500) … expired" --> DB
```

## The tables

The migration is `2026_12_03_003_create_tickets_and_idempotency.ts`.

```mermaid
erDiagram
    RealtimeTickets {
        char64 TokenHash PK "hex SHA-256 of the ticket (BIN2)"
        nvarchar UserId "BIN2"
        varchar Roles "doctor,admin"
        varchar AuthMethod "mock | jwt"
        datetime2 ExpiresAt "indexed"
        datetime2 CreatedAt
    }
    IdempotencyKeys {
        nvarchar IdempotencyKey PK "provider:eventId (BIN2)"
        varchar State "in-progress | completed"
        nvarchar Outcome "processed | ignored"
        datetime2 FirstSeenAt
        datetime2 CompletedAt
        datetime2 ExpiresAt "indexed"
    }
```

- **Only the hash of a ticket is stored.** A database backup, a `SELECT *` or a support screenshot never contains a usable ticket.
  - A plain SHA-256 is enough, unlike for passwords: a ticket has 256 random bits, so there is nothing to guess.
- **The primary key is the guarantee.** `PK_RealtimeTickets` and `PK_IdempotencyKeys` make "only once" a database rule, not an application hope.
- **`IX_…_ExpiresAt`** lets the cleanup find expired rows without scanning the whole table.
- **CHECK constraints** keep the data honest:
  - the hash is lowercase hex;
  - the state is one of two values;
  - a completed key has a `CompletedAt`;
  - `ExpiresAt >= FirstSeenAt`.

## Tickets: single use in one statement

```sql
DELETE FROM dbo.RealtimeTickets
OUTPUT deleted.UserId, deleted.Roles, deleted.AuthMethod
WHERE TokenHash = @1 AND ExpiresAt > @2
```

SQL Server deletes a row **at most once**. If 20 upgrades race with the same ticket:
- exactly one `DELETE` finds the row and gets it back through `OUTPUT`;
- the other 19 delete nothing and get `null` → `401`.

There is no "read, then delete" gap that two requests could slip through.

```mermaid
sequenceDiagram
    participant C1 as Upgrade 1 (instance A)
    participant C2 as Upgrade 2 (instance B)
    participant DB as SQL Server
    C1->>DB: DELETE … OUTPUT deleted.* WHERE TokenHash=@h AND ExpiresAt > now
    C2->>DB: DELETE … OUTPUT deleted.* WHERE TokenHash=@h AND ExpiresAt > now
    DB-->>C1: 1 row (alice, doctor) → 101 Switching Protocols
    DB-->>C2: 0 rows → 401
```

`issue` also keeps a **soft cap** of 10,000 outstanding tickets (`COUNT` of unexpired rows, then `INSERT`):
- two concurrent issues may both pass the count, so the cap is approximate;
- its job is to stop a flood from filling the table, and the endpoint is rate-limited as well.

## Idempotency: the INSERT is the claim

```mermaid
flowchart TD
    B["begin('internal:evt_1')"] --> I[INSERT row, State = in-progress]
    I -- ok --> ACQ[acquired: true → run the handler]
    I -- "2627 on PK_IdempotencyKeys" --> S[SELECT the existing row]
    S -- "not expired" --> DUP["acquired: false + record<br/>(completed → 200 duplicate, in-progress → 409)"]
    S -- "expired" --> D[DELETE it WHERE still expired] --> I
    S -- "gone (released meanwhile)" --> I
```

- Two instances receiving the same webhook at the same moment both `INSERT`; the primary key lets **exactly one** succeed.
- The loser reads the winner's row, so it knows whether the event is finished (`duplicate`) or still running (`409`, retry later).
- `complete` is an `UPDATE`; `release` (the handler failed) is a `DELETE`, so the sender's retry can claim the key again.
- The retry loop is bounded (3 attempts). It only repeats when another caller deleted the row between our `INSERT` and `SELECT`.

## Whose clock?

The roadmap sketch compared with `SYSUTCDATETIME()`, the database clock. The stores instead **pass the time as a parameter** (`ExpiresAt > @now`), taken from an injectable `now()` function:
- **Tests control time exactly.** The same contract test moves a manual clock by 1 ms ("valid at 999 ms, gone at 1,000 ms") on memory *and* SQL Server, without sleeping.
- **One clock per decision.** The `expiresAt` returned to the client and the one checked later come from the same source.
- **The trade-off:** app servers must keep their clocks in sync (NTP), which they need anyway for JWT expiry and TLS. A drift of a second barely matters for a 30 s ticket or a 24 h key.

## Cleaning up: `MaintenanceService`

Expired rows are already ignored by every read, so cleanup only reclaims space. `src/services/maintenance.service.ts`:
- **Every 60 s** it calls `deleteExpired(500)` on each store until a batch comes back short, at most 20 batches per store per run.
- **Small batches** (`DELETE TOP (500)`) keep each statement short. SQL Server never holds thousands of locks or escalates to a table lock (around 5,000 locks), so live requests are not blocked.
- **No overlap:** it uses a chain of `setTimeout` calls, not `setInterval`, so the next run is scheduled only after the previous one finished.
- **Failures are contained:** a failing store is logged with a reason code only (`TIMEOUT`, `UNEXPECTED_ERROR`, never driver text) and retried next run. The other store still runs, and nothing crashes.
- **The timer is `unref()`'d**, so it never keeps the process alive by itself.
- **Shutdown:** `server.ts` calls `stop()` first, waits for a batch in progress, and only then closes the pool.
- **Several instances are safe:** each instance deletes only rows that are already expired, and two instances doing it at once simply find fewer rows.

`TOP (n)` is written into the SQL text by Kysely (it is not a parameter), so `topLimit()` rejects anything but a positive integer before the query is built.

```mermaid
sequenceDiagram
    participant T as setTimeout(60 s)
    participant M as MaintenanceService
    participant DB as SQL Server
    T->>M: run
    loop until a batch < 500 (max 20)
        M->>DB: DELETE TOP (500) FROM RealtimeTickets WHERE ExpiresAt <= @now
    end
    loop until a batch < 500 (max 20)
        M->>DB: DELETE TOP (500) FROM IdempotencyKeys WHERE ExpiresAt < @now
    end
    M->>T: schedule the next run (60 s after this one ENDED)
```

## Rate limits stay in memory (for now)

The rate-limit counters (`RateLimitStore`) deliberately stay in memory, per instance:
- **Why not SQL Server?** A counter changes on *every* request. Writing it to SQL Server would add a database round trip and a hot row to each API call, which is the wrong tool for the job.
- **The plan is Redis:** `INCR key` + `PEXPIRE` (or a small Lua script) gives an atomic, shared, self-expiring counter in well under a millisecond.
- **Until then,** with N instances each client effectively gets N × the limit. That is acceptable for one or two instances, and the interface is ready to swap.

## Try it on Windows

```powershell
npm run db:migrate                  # applies 2026_12_03_003_create_tickets_and_idempotency
$env:PORT = "3101"; $env:DATA_PROVIDER = "sqlserver"; npm run dev

# Issue a ticket (valid 30 s, single use)
curl.exe -s -X POST -H "X-Dev-User-Id: alice" -H "X-Dev-User-Roles: doctor" http://localhost:3101/api/v1/realtime/tickets
```

In SQL Server Management Studio (VoiceAgentDev):

```sql
SELECT TokenHash, UserId, Roles, ExpiresAt FROM dbo.RealtimeTickets;  -- a 64-char hash, never the ticket
```

- Open `http://localhost:3101/dev/chat/` and connect: the page fetches a ticket and uses it, and the row disappears.
- Wait about 90 s without using a ticket: the cleanup deletes the expired row. With `LOG_LEVEL=debug` you will see `Expired rows deleted {"task":"realtime-tickets","deleted":1}`.

## Tests added

| File | What it proves |
|---|---|
| `tests/contracts/expiring-stores.contract.ts` (memory + SQL runners) | 14 behaviors on both implementations: ticket format and TTL to the millisecond, single use, **20 parallel consumes → 1**, user binding, the cap (429), batched `deleteExpired`; idempotency: **20 parallel begins → 1**, in-progress → completed records, release, case-sensitive keys, the TTL boundary, **10 parallel re-claims of an expired key → 1** |
| `tests/integration/expiring-stores.sqlserver.test.ts` | Plus: only the SHA-256 is stored; a ticket issued by one store instance is consumed by another; over-long keys are rejected; `TOP (n)` validation and the expiry indexes |
| `tests/integration/multi-instance.test.ts` | **Two app servers on one database:** a ticket from A opens a socket on B exactly once; 10 parallel upgrades across both → 1 opens; a webhook processed on A is a `duplicate` on B; 10 parallel deliveries across both → processed once |
| `tests/services/maintenance.test.ts` (fake time) | First run after exactly one interval; batching until a short batch; the per-run cap; **no overlapping runs**; `stop()` waits for the running batch; a failing store logs only a reason code and the others continue; end to end with the in-memory stores |
| `tests/integration/migrations.test.ts` (extended) | Binary collations, CHECK constraints and indexes of the new tables; all migrations down and up |

## Interview questions

1. **Why is `DELETE … OUTPUT` better than `SELECT` then `DELETE` for a one-time token?**
   - `SELECT` then `DELETE` has a gap: two requests can both read the row before either deletes it, and both log in.
   - A single `DELETE … OUTPUT` is atomic: the row is returned to exactly one statement.
   - Redis's equivalent is `GETDEL`.
2. **How does a primary key make webhook processing idempotent across instances?**
   - The claim is an `INSERT` of the event key. The database rejects the second `INSERT` of the same key with error 2627, however close together they arrive, on any instance.
   - The loser reads the existing row to answer correctly: `duplicate` if it is completed, `409 retry later` if it is still in progress.
3. **Why delete expired rows in batches instead of one big `DELETE`?**
   - One huge delete holds many locks for a long time and can escalate to a table lock, blocking live traffic.
   - It also produces one huge transaction-log record set.
   - Small batches (`TOP (500)`) finish in milliseconds, each releases its locks, and a cap per run bounds the total work.
4. **Why `setTimeout` chaining instead of `setInterval` for a background job?**
   - `setInterval` fires on schedule even if the previous run hasn't finished, so a slow database leads to overlapping runs that compete with each other.
   - Chaining schedules the next run only after the current one ends.
   - `unref()` keeps the timer from holding the process open, and `stop()` waits for the running batch before the pool closes.
5. **Why not store rate-limit counters in SQL Server too?**
   - They change on every request, so SQL would add a write and a contended hot row to each API call.
   - Counters can be lost without harm (they reset anyway), so durability buys nothing.
   - An in-memory data store like Redis (`INCR` + expiry) is shared, atomic and fast. That is the planned replacement behind the same `RateLimitStore` interface.

## বাংলা সারসংক্ষেপ

এই ধাপে দুই ধরনের স্বল্পমেয়াদি ডেটা SQL Server-এ সরানো হয়েছে, যাতে একাধিক সার্ভার ইনস্ট্যান্স একই তথ্য দেখতে পায় এবং রিস্টার্টেও হারায় না।

- **এককালীন WebSocket টিকিট:**
  - ডাটাবেসে শুধু টিকিটের SHA-256 হ্যাশ রাখা হয়, আসল টিকিট কখনো নয়।
  - একটি মাত্র `DELETE … OUTPUT` স্টেটমেন্ট টিকিট ব্যবহার করে। তাই ২০টি একসাথে চেষ্টা করলেও ঠিক একটি সফল হয়।
  - সার্ভার A-তে তৈরি টিকিট সার্ভার B-তেও কাজ করে, কিন্তু একবারই।
- **ওয়েবহুক আইডেমপোটেন্সি:**
  - ইভেন্ট কী `INSERT` করাটাই "দাবি"; প্রাইমারি কী নিশ্চিত করে যে কেবল একজন জেতে।
  - একই ইভেন্ট অন্য সার্ভারে এলে সেটা `duplicate` হিসেবে চিহ্নিত হয়।
- **মেয়াদোত্তীর্ণ সারি মুছে ফেলা:**
  - `MaintenanceService` প্রতি মিনিটে ছোট ছোট ব্যাচে (`DELETE TOP (500)`) পুরনো সারি মুছে ফেলে, যাতে লাইভ রিকোয়েস্ট আটকে না যায়।
  - একটি রান শেষ হলে তবেই পরেরটি শুরু হয়।
  - কোনো ত্রুটি হলে শুধু কারণ-কোড লগ হয়, সার্ভার ক্র্যাশ করে না।
- **রেট লিমিট:** আপাতত মেমরিতেই থাকছে; পরবর্তীতে Redis-এ যাবে, কারণ প্রতিটি রিকোয়েস্টে ডাটাবেসে লেখা উপযুক্ত নয়।
