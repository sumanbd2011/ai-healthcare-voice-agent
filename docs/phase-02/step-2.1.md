# Phase 2.1: Contract tests + Doctors on SQL Server

**Goal:** with `DATA_PROVIDER=sqlserver`, the Doctors API reads and writes the real `dbo.Doctors` table, and it behaves *exactly* like the in-memory version. On top of that:
- **409** when two requests race for the same email (the database decides);
- **412** when you try to save over someone else's newer change (optimistic concurrency with ETag / If-Match).

## What you will learn
- **The repository pattern:** one interface with two implementations, chosen in one place.
- **Contract tests:** one test suite that every implementation must pass.
- **Why the database must enforce uniqueness:** a "check first, then insert" in code is not enough.
- **ROWVERSION → ETag → If-Match → 412:** how you avoid the "lost update" problem.
- **Safe SQL:**
  - parameters;
  - an allow-list for `ORDER BY`;
  - escaping `LIKE` wildcards;
  - stable paging;
  - never logging SQL Server's own error text.

---

## 1. The big picture

```mermaid
classDiagram
    class DoctorService {
      +list() +getById() +create()
      +replace(ifMatch?) +update(ifMatch?) +delete(ifMatch?)
    }
    class DoctorRepository {
      <<interface>>
      +findById(id)
      +findPage(query)
      +findByEmail(email)
      +findByLicenseNumber(n)
      +create(input)
      +update(id, changes, expectedVersions?)
      +delete(id, expectedVersions?)
    }
    class InMemoryDoctorRepository
    class SqlServerDoctorRepository {
      -db: Kysely~Database~
    }
    DoctorService --> DoctorRepository : depends on the interface only
    DoctorRepository <|.. InMemoryDoctorRepository
    DoctorRepository <|.. SqlServerDoctorRepository
```

`createDependencies` (the composition root, `src/dependencies.ts`) picks the implementation:

```ts
doctorRepository:
  overrides.doctorRepository ??
  (database === null ? new InMemoryDoctorRepository() : new SqlServerDoctorRepository(database)),
```

The service, the controller and the routes did not have to know that SQL Server exists. That is the whole point of the repository interface.

Both implementations report problems with the **same typed errors** (`src/repositories/repository-errors.ts`):

| Situation | Repository throws | Service turns it into |
|---|---|---|
| Email or license number already used | `DuplicateKeyError { field }` | `409 CONFLICT`, `details.field` |
| `If-Match` version is not the current one | `VersionMismatchError` | `412 PRECONDITION_FAILED` |
| Record does not exist | returns `undefined` / `false` | `404 NOT_FOUND` |

## 2. Contract tests: one suite, two implementations

`tests/contracts/doctor-repository.contract.ts` describes how **any** `DoctorRepository` must behave. That covers round-trips of every field, case-insensitive email lookups, duplicates, versions, paging, searching with `%`, and two race tests. It runs twice:

| Runner | Implementation | Command |
|---|---|---|
| `tests/services/doctor-repository.memory.test.ts` | `InMemoryDoctorRepository` | `npm test` |
| `tests/integration/doctor-repository.sqlserver.test.ts` | `SqlServerDoctorRepository` on VoiceAgentTest | `npm run test:integration` |

If a future Redis or PostgreSQL implementation passes the same suite, the service can use it without changes.

The suite already caught a real bug:
- **The symptom:** SQL Server stored `05.678` as `05.677`.
- **The cause:** Kysely sends every JavaScript `Date` as the old `DATETIME` type, which rounds to 1/300 of a second.
- **The fix:** one line in `createDatabase`, which maps that slot to `DATETIME2`, which is exact.

## 3. Why the database must own uniqueness

The service still checks "is this email taken?" before inserting, because that gives a friendly 409 in the common case. But **check-then-insert is not atomic**:

```mermaid
sequenceDiagram
    participant A as Request A
    participant B as Request B
    participant DB as SQL Server
    A->>DB: SELECT … WHERE Email = 'x'  → none
    B->>DB: SELECT … WHERE Email = 'x'  → none
    A->>DB: INSERT 'x'  → OK
    B->>DB: INSERT 'x'  → error 2627 (UQ_Doctors_Email)
    Note over B: repository → DuplicateKeyError("email") → 409
```

The `UNIQUE` constraint is the real guarantee. The repository maps SQL errors **2627/2601** to `DuplicateKeyError`. It reads only the constraint *name* (`UQ_Doctors_Email` → `email`) from the error, because the rest of SQL Server's message contains the duplicate value, and that may be personal data.

The proof is in `tests/integration/doctors-api.test.ts`: **10 parallel POSTs with one email → exactly 1 × 201 and 9 × 409 `{ field: "email" }`.**

## 4. Optimistic concurrency: ETag, If-Match, 412

The problem, called the **lost update**:
1. Two admins open the same doctor.
2. Admin 1 saves a new phone number.
3. Admin 2, still looking at the old data, saves a new specialization, and with it overwrites the phone back to the old value.

The solution:
- SQL Server's `ROWVERSION` column changes automatically on every UPDATE. We expose it as the entity's `version` (16 hex characters).
- The API sends it as the **`ETag`** header.
- A client that wants protection sends it back in **`If-Match`**.

```mermaid
sequenceDiagram
    participant C as Client
    participant API as Express
    participant S as DoctorService
    participant DB as SQL Server
    C->>API: GET /doctors/42
    API-->>C: 200, ETag: "00000000000007D1"
    Note over C: user edits the form…
    C->>API: PATCH /doctors/42  If-Match: "00000000000007D1"
    API->>S: update(id, changes, {versions:["00000000000007D1"]})
    S->>DB: UPDATE Doctors SET … OUTPUT inserted.*<br/>WHERE Id=@id AND RowVersion IN (@v)
    alt still that version
        DB-->>S: 1 row (new RowVersion)
        S-->>C: 200, ETag: "00000000000007D9"
    else someone changed it
        DB-->>S: 0 rows → row exists? yes
        S-->>C: 412 PRECONDITION_FAILED (nothing written)
    end
```

Important details:
- **One statement does the check and the write:** `WHERE Id = @id AND RowVersion IN (...)`. No other writer can slip in between, and the 10-parallel-updates contract test proves that exactly one wins.
- **`If-Match` is optional.** Old clients keep working (last write wins). The dashboard (Phase 3) will always send it.
- **`If-Match: *`** means "any version, as long as the doctor exists".
- **Weak ETags (`W/"..."`) never match.** RFC 9110 requires strong comparison for `If-Match`.
- **A missing doctor is still 404,** even with `If-Match`. RFC 9110: conditions are ignored when the request would fail anyway.
- **412 wins over 409:** a stale client must reload before anything else matters.
- **The in-memory repository** uses a process-wide counter in the same 16-hex format, so both implementations look identical.

## 5. Safe and correct queries

| Concern | How it is solved |
|---|---|
| SQL injection | Every value is a parameter (`@1`, `@2`, …). Kysely never concatenates values into SQL. |
| `ORDER BY` from user input | `sortBy` is validated by Zod **and** mapped through `SORT_COLUMNS`, an allow-list object, so user text never reaches the SQL |
| Search for `50%` | `escapeLikePattern("50%")` → `50[%]`: the brackets make `%`, `_` and `[` literal. The pattern is still a parameter |
| Stable paging | `ORDER BY <column>, Id`. Without the `Id` tie-break, rows with equal values can jump between pages |
| Paging cost | `OFFSET … FETCH NEXT …` plus a separate `COUNT(*)`, run in parallel on two pooled connections |
| Error text in logs | Unknown driver errors become `DatabaseQueryError`, which carries only the code and SQL error number (e.g. `SQL error 2628`), never SQL Server's text such as `Truncated value: 'Jane Roe'`. An integration test proves it |

## 6. Doctor IDs: database GUIDs (decision)

The table's default is `NEWSEQUENTIALID()`. Its GUIDs are always increasing, so inserts go to the end of the clustered index (no page splits). They are not RFC "version 4/7" UUIDs, though: the third group looks like `…-f111-…`.

So the `:id` route parameter now uses `z.guid()` (any `8-4-4-4-12` hex) instead of the strict `z.uuid()`. The error message stays the same. The repository returns IDs in lowercase, and an uppercase ID finds the same row.

## 7. Seeding the development database

In-memory data disappears on restart, so the server seeds it on every start. A database keeps its data, so seeding it is a deliberate command. `seedDoctors` skips doctors that already exist, so running it twice is safe.

## Try it on Windows

```powershell
# 1. Schema + sample data (VoiceAgentDev)
npm run db:migrate
npm run db:seed          # "Inserted 10 sample doctors."
npm run db:seed          # "Sample doctors already present; nothing inserted."

# 2. Start the API on SQL Server (port 3101, so it doesn't collide with your 3000)
$env:PORT = "3101"; $env:DATA_PROVIDER = "sqlserver"; npm run dev
```

In a second PowerShell window:

```powershell
$h = @("-H", "X-Dev-User-Id: admin-1", "-H", "X-Dev-User-Roles: admin")

# List and pick an id
curl.exe -s @h "http://localhost:3101/api/v1/doctors?pageSize=2"

# Read one doctor and look at the ETag header (-i shows headers)
curl.exe -i @h "http://localhost:3101/api/v1/doctors/<id>"

# Conditional PATCH. Windows PowerShell 5.1 strips plain " from native arguments,
# so escape them as \" (otherwise the server sees a malformed If-Match → 400).
'{"yearsOfExperience": 26}' | Out-File -Encoding ascii patch.json
curl.exe -s -X PATCH @h -H "Content-Type: application/json" -H 'If-Match: \"<etag-without-quotes>\"' --data-binary "@patch.json" "http://localhost:3101/api/v1/doctors/<id>"
# Run the same command again → 412 PRECONDITION_FAILED (the version moved on)
```

You can also use Swagger UI at `http://localhost:3101/api/v1/docs`: PUT, PATCH and DELETE now show an optional `If-Match` header and a 412 response.

## Tests added

| File | What it proves |
|---|---|
| `tests/contracts/doctor-repository.contract.ts` (×2 runners) | 28 behaviors, identical in memory and in SQL Server, including both race tests |
| `tests/api/doctors-concurrency.test.ts` | ETag on GET/POST/PUT/PATCH; If-Match current/stale/`*`/weak/malformed; DELETE 412; 404 wins; CORS allows `If-Match` and exposes `ETag` |
| `tests/utils/conditional-request.test.ts` | The If-Match parser (lists, commas inside tags, weak tags, malformed → 400) |
| `tests/services/database.test.ts` (added) | LIKE escaping, GUID check, ROWVERSION ↔ hex, constraint-name extraction, `DatabaseQueryError` has no SQL text |
| `tests/integration/doctors-api.test.ts` | The full API on SQL Server, the 10-way POST race, `%` search, no data in 500 responses or logs |

The existing `tests/api/doctors.test.ts` is unchanged and still passes.

## Interview questions

1. **Why do you need a UNIQUE constraint if the service already checks for duplicates?**
   - The check and the insert are two separate steps.
   - Two requests can both pass the check before either inserts.
   - Only the database can make "check and write" atomic.
   - The service check is kept only to give a friendlier error in the common case.
2. **What is optimistic concurrency, and when would you choose pessimistic locking instead?**
   - Optimistic concurrency: read without locking, and at write time verify the version hasn't changed (`WHERE RowVersion = @v`). On conflict, tell the client (412).
   - It suits web apps, where users think for minutes and conflicts are rare.
   - Pessimistic locking (`UPDLOCK`, `SELECT … FOR UPDATE`) holds locks for the duration. It is only for short, high-contention transactions, never across a user's think time.
3. **Why is `ORDER BY lastName` not enough for paging?**
   - Rows with equal last names have no defined order, and the database may return them differently on each query.
   - A row can then appear on two pages, or on none.
   - Adding a unique tie-breaker (`, Id`) makes the order total and stable.
4. **How do you search for a literal `%` with `LIKE`, and is escaping enough to prevent SQL injection?**
   - Wrap wildcards in brackets (`[%]`, `[_]`, `[[]`), or use `ESCAPE`.
   - Escaping only controls *wildcard meaning*. Injection is prevented by sending the value as a **parameter**, and we do both.
5. **Why not log the database error message for 500s?**
   - SQL Server messages can contain data, e.g. the duplicate key value or `Truncated value: '…'`, and in a healthcare app that may be PHI.
   - Log a classification and the SQL error number instead. Developers can reproduce the problem locally.

## বাংলা সারসংক্ষেপ

এই ধাপে ডাক্তারদের ডেটা এখন সত্যিকারের SQL Server টেবিলে (`dbo.Doctors`) সংরক্ষিত হয়, যখন `DATA_PROVIDER=sqlserver`।

- **একই ইন্টারফেস, দুটি বাস্তবায়ন:** একই `DoctorRepository` ইন্টারফেসের পেছনে দুটি বাস্তবায়ন আছে: মেমরি ও SQL Server।
- **কন্ট্রাক্ট টেস্ট:** একটি "কন্ট্রাক্ট টেস্ট" স্যুট দুটোর উপরেই চলে এবং প্রমাণ করে যে দুটো হুবহু একইভাবে কাজ করে।
- **ডুপ্লিকেট ইমেইল:** ইউনিকনেস এখন ডাটাবেসের `UNIQUE` কনস্ট্রেইন্ট নিশ্চিত করে। ১০টি একসাথে আসা অনুরোধের মধ্যে ঠিক একটি সফল হয়, বাকি ৯টি 409 পায়।
- **হারিয়ে যাওয়া আপডেট ঠেকানো:** `ROWVERSION` থেকে `ETag` পাঠানো হয়।
  - ক্লায়েন্ট `If-Match` দিয়ে সেটা ফেরত পাঠালে, এর মধ্যে অন্য কেউ ডেটা বদলে থাকলে 412 পাওয়া যায়।
  - তখন কিছুই লেখা হয় না।
- **নিরাপদ কোয়েরি:**
  - সব মান প্যারামিটার হিসেবে যায়;
  - `ORDER BY` শুধু অনুমোদিত তালিকা থেকে আসে;
  - `%` খুঁজলে সেটা আক্ষরিকভাবে খোঁজা হয়।
- **লগে তথ্য ফাঁস হয় না:** SQL Server-এর নিজের ত্রুটি-বার্তা কখনো লগে বা রেসপন্সে যায় না, কারণ তাতে রোগীর তথ্য থাকতে পারে।
- **ডেভ ডেটাবেস ভরানো:** `npm run db:seed` দিয়ে ডেভ ডেটাবেসে নমুনা ডাক্তার যোগ করা যায়। দ্বিতীয়বার চালালে কিছুই যোগ হয় না।
