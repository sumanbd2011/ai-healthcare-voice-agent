# Week 2 · Day 1: SQL Server Data Access Foundation

Week 1 kept every piece of data in memory. From this week on, data moves to **SQL Server**. Today
builds only the **foundation**: configuration, a connection pool, health checks, migrations and the
first table. No repository uses the database yet; doctors move on Day 2, then chat, tickets and
idempotency keys. Without a database configured, the app behaves exactly as before.

```bash
npm run db:migrate          # apply pending migrations to VoiceAgentDev
npm run db:migrate:test     # ...and to VoiceAgentTest
npm test                    # 247 unit/API tests, no database needed
npm run test:integration    # 23 tests against VoiceAgentTest (skipped if not configured)
```

---

## 0. What was built

| Piece | Where | What it does |
|---|---|---|
| Config | `src/config/` | `DATA_PROVIDER` + 11 `DB_*` settings, validated at startup; tests use `TEST_DB_NAME` |
| Database module | `src/infrastructure/database/` | One Kysely instance + tedious connection pool, error classification, startup retry |
| Migrations | `src/infrastructure/database/migrations/` | Versioned TypeScript files with `up` and `down`; first one creates `dbo.Doctors` |
| Migration CLI | `migrate.cli.ts` + `npm run db:*` | `latest`, `down`, `status`, against DB_NAME or TEST_DB_NAME |
| Health probes | `src/routes/health.routes.ts` | `GET /health/live`, `GET /health/ready` (the old `GET /health` is unchanged) |
| Tests | `tests/services/database.test.ts`, `tests/api/health.test.ts`, `tests/integration/` | 33 new unit/API tests + 23 integration tests |

---

## 1. How Node talks to SQL Server

SQL Server speaks one network protocol: **TDS** (Tabular Data Stream). .NET's `SqlClient`, SSMS and
`sqlcmd` all speak it. In Node, the driver that speaks TDS is **tedious** (pure JavaScript, no native
code). Kysely does not talk to the network itself: it builds SQL and hands it to tedious.

```mermaid
flowchart LR
    subgraph Node["voice-service (one Node.js process)"]
        R[Route / service] --> K[Kysely<br/>builds SQL + parameters]
        K --> P[tarn pool<br/>min 0, max 10]
        P --> C1[tedious connection 1]
        P --> C2[tedious connection 2]
        P --> Cn[...]
    end
    C1 & C2 & Cn -- "TDS over TCP 1433<br/>(TLS encrypted)" --> S[(SQL Server<br/>VoiceAgentDev)]
```

Opening one connection is expensive. It involves:

1. a **TCP** handshake with `localhost:1433`;
2. **PRELOGIN**: the client and server agree on encryption;
3. a **TLS** handshake: the server shows its certificate (self-signed on a local SQL Server Express);
4. **LOGIN7**: the user name and password travel inside the encrypted channel;
5. the server checks the login, opens the database (`DB_NAME`) and sends back session settings.

That is several network round trips and real CPU work on both sides. Doing it for every query would be
slow, so we keep a **pool** of open connections:

```mermaid
sequenceDiagram
    participant Q as Query
    participant Pool as tarn pool
    participant SQL as SQL Server
    Q->>Pool: acquire()
    alt an idle connection exists
        Pool-->>Q: reuse it (validated with SELECT 1)
    else below max
        Pool->>SQL: open new connection (TCP + TLS + login)
        SQL-->>Pool: ready
        Pool-->>Q: new connection
    else pool full
        Pool-->>Q: wait (up to the acquire timeout)
    end
    Q->>SQL: SELECT ... WHERE Email = @1
    SQL-->>Q: rows
    Q->>Pool: release()
```

Kysely borrows a connection for each query (or for a whole transaction) and gives it back right
after. Our settings (`src/infrastructure/database/database.ts`):

| Setting | Value | Why |
|---|---|---|
| `min` / `max` | `DB_POOL_MIN` (0) / `DB_POOL_MAX` (10) | Per process. See pool sizing below |
| `acquireTimeoutMillis` | connect timeout + 1 s | Waiting for a connection must not take longer than opening one |
| `propagateCreateError` | `true` | A query gets the **real** error (login failed, refused) instead of a generic pool timeout |
| `idleTimeoutMillis` | 30 s | Idle connections above `min` are closed |
| tedious `appName` | `voice-service` | DBAs see it in `sys.dm_exec_sessions` |
| tedious `useUTC` | `true` | `DATETIME2` values are read and written as UTC |

> Kysely runs `SELECT 1` on every connection it takes from the pool (`validateConnections`, on by
> default). It costs one tiny round trip, and it means a connection that died while it sat idle is
> never handed to your query.

### Pool sizing basics

- **The total is what SQL Server sees**: `app instances × DB_POOL_MAX`. Four containers with
  `max = 10` can open 40 connections. Azure SQL tiers cap concurrent sessions and workers, so a large
  pool on many instances can hit those caps.
- **A bigger pool does not make the database faster.** SQL Server has a fixed number of CPU cores. Past
  a point, more concurrent queries only queue inside the database instead of inside your pool.
- **Little's law** gives a starting point: connections busy on average = requests per second × time
  per query. For example, 200 queries/s at 5 ms each keeps about 1 connection busy. A `max` of 10
  leaves room for spikes and slow queries.
- `min = 0` is fine in development. In production, a small `min` (2) avoids paying the connection cost
  on the first requests after a quiet period.
- When requests wait for the pool, look for **slow queries** or **long transactions** before raising
  `max`.

---

## 2. Kysely vs EF Core vs Prisma vs raw `mssql`

| | **EF Core** (.NET) | **Prisma** | **Kysely** (chosen) | **raw tedious / `mssql`** |
|---|---|---|---|---|
| What it is | Full ORM | ORM with its own schema language | Typed **query builder** | Driver only |
| You write | LINQ | Prisma client calls | SQL-shaped TypeScript | SQL strings |
| Types come from | C# entity classes | Generated from `schema.prisma` | An interface you write (`database.types.ts`) | Nothing (you cast) |
| Change tracking / unit of work | Yes (`SaveChanges`) | No | No | No |
| Migrations | Generated from model changes | Generated from schema changes | **Written by you** (we use plain T-SQL) | Your own scripts |
| Control over SQL | Medium (you inspect the generated SQL) | Lower | **High**: what you write is what runs | Total |
| SQL Server specifics (ROWVERSION, named constraints, OUTPUT) | Good | Partial, sometimes raw SQL | Good via the `sql` tag | Total |

**Coming from EF Core.** Kysely is closer to **Dapper with compile-time checking** than to EF Core.
- There is no `DbContext` tracking entities and no `SaveChanges()`. Every insert or update is an
  explicit statement.
- There is no lazy loading and no N+1 surprise. A join exists only if you write it.
- `Add-Migration` has no equivalent: you write each migration. That is more work, but nothing is
  hidden, and for SQL Server you get exactly the types, names and indexes you chose.

**Why not Prisma.** Prisma is productive, but it owns the schema in its own language and generates
the SQL and migrations. Here we want exact control over SQL Server types, constraint names, indexes
and `ROWVERSION`, and we want SQL that a SQL Server person can read. Prisma would need workarounds
for some of that.

**Why not raw `mssql`.** It gives total control, but every query is a string and every result is
`any`. Kysely keeps the "it's just SQL" feel and adds two things:
- the compiler checks table names, column names and result types;
- values are always sent as **parameters**, never pasted into the SQL text (see section 9).

**Honest downsides of Kysely:**
- `database.types.ts` is **hand-written** and can drift from the real schema. The integration test
  "creates dbo.Doctors with the SQL Server types…" compares them.
- Kysely is still **0.x**. Version 0.29 moved the migration API to `kysely/migration`, and we hit
  that today.
- The schema builder has no SQL Server types (`nvarchar`, `uniqueidentifier`, `bit`, `rowversion`), so
  our migrations are plain T-SQL in Kysely's `sql` tag.
- The MSSQL dialect has fewer users than the PostgreSQL one.

---

## 3. Configuration

All settings live in `src/config/index.ts` (the same `EnvReader` as Week 1). Problems are collected
and reported together, and messages name the variable, never its value.

| Variable | Default | Rules |
|---|---|---|
| `DATA_PROVIDER` | `memory` (dev/test), `sqlserver` (production) | `memory` \| `sqlserver`. **Production requires `sqlserver`** |
| `DB_HOST` | (required) | Host name or IP. `MYPC\SQLEXPRESS` is rejected (see section 12) |
| `DB_PORT` | `1433` | 1–65535 |
| `DB_NAME` | (required) | Letters, digits, `_`, `-`. **Never read when `NODE_ENV=test`** |
| `TEST_DB_NAME` | (required when `NODE_ENV=test`) | Must contain `test` and differ from `DB_NAME` |
| `DB_USER` | (required) | |
| `DB_PASSWORD` | (required) | Never logged, never echoed in errors, redacted by the logger |
| `DB_ENCRYPT` | `true` | `true`/`false`. **Must be `true` in production** |
| `DB_TRUST_SERVER_CERTIFICATE` | `false` | `true` is allowed **only outside production** |
| `DB_POOL_MIN` / `DB_POOL_MAX` | `0` / `10` | 0–100 / 1–100, min ≤ max |
| `DB_CONNECT_TIMEOUT_MS` | `15000` | 1000–120000 |
| `DB_REQUEST_TIMEOUT_MS` | `15000` | 1000–600000 |

Three ideas behind the design:

1. **With `memory`, no `DB_*` variable is read.** A fresh clone runs, and `npm test` passes, with no
   database and no password.
2. **Tests can never reach the development database.** The config chooses the database name like
   this:

   ```ts
   const databaseVariable = nodeEnv === "test" ? "TEST_DB_NAME" : "DB_NAME";
   ```

   Integration tests and `npm run db:*:test` force `NODE_ENV=test`, so they read `TEST_DB_NAME`. Two
   more rules (the name contains "test" and differs from `DB_NAME`) catch copy-paste mistakes. A test
   helper also asserts the same thing again.
3. **Type-safe access.** `config.database` is a discriminated union, so code cannot read connection
   settings without first checking the provider:

   ```ts
   type DatabaseConfig =
     | { provider: "memory" }
     | { provider: "sqlserver"; sqlServer: SqlServerConfig };
   ```

`getLoggableConfig()` reports host, port, database, user, encryption and pool size, but **never the
password**. Even if someone logs the raw settings object, the logger's redaction replaces any
`password` key with `[REDACTED]`, and a unit test proves both.

---

## 4. Where the code lives, and why

```
src/infrastructure/database/
  database.ts            createDatabase(), pingDatabase(), createDatabaseHealthCheck()
  database.types.ts      Kysely table types (Database, DoctorsTable)
  database-errors.ts     describeDatabaseError(): classified, secret-free failures
  database-startup.ts    waitForDatabase(): retries with exponential backoff
  migrator.ts            createMigrator(): Kysely Migrator with our history table
  migrate.cli.ts         the db:migrate / db:migrate:down / db:status command
  migrations/
    index.ts             explicit, ordered list of migrations
    2026_12_03_001_create_doctors.ts
```

Why `infrastructure/` and not `modules/`? `src/modules/` holds **features** (doctors, chat,
webhooks): each has an entity, routes, a service and a repository. The database is not a feature.
It is plumbing that many features will share, like the logger. Putting it in its own top-level
folder keeps the direction of dependencies clear: modules use infrastructure, and infrastructure never
imports a module.

The Kysely instance is created in **one place**, `createDependencies()` (the composition root), and
only when `DATA_PROVIDER=sqlserver`:

```ts
const database = appConfig.database.provider === "sqlserver" ? createDatabase(appConfig.database.sqlServer) : null;
```

Creating it opens nothing; the first query opens the first connection. Tests can pass
`{ database: null }` or fake `healthChecks` as overrides.

---

## 5. Startup: retries, backoff and clear errors

When `DATA_PROVIDER=sqlserver`, `server.ts` checks the database **before** it starts listening.
- Transient failures are retried up to 5 times with **exponential backoff**: 0.5 s, 1 s, 2 s, 4 s.
- Permanent failures stop immediately. Retrying a wrong password cannot help, and repeated bad
  logins can **lock the login** when SQL Server applies the Windows password policy.

Real output from today, with the port pointed at a closed port:

```
WARN  Database not reachable (attempt 1): CONNECTION_REFUSED. Retrying in 500 ms
WARN  Database not reachable (attempt 2): CONNECTION_REFUSED. Retrying in 1000 ms
WARN  Database not reachable (attempt 3): CONNECTION_REFUSED. Retrying in 2000 ms
WARN  Database not reachable (attempt 4): CONNECTION_REFUSED. Retrying in 4000 ms
ERROR CONNECTION_REFUSED: Nothing accepted the connection at 127.0.0.1:1434. Check that SQL Server is
      running, that TCP/IP is enabled (SQL Server Configuration Manager → Network Configuration →
      Protocols), and that the port is right (named instances such as SQLEXPRESS use a dynamic port
      unless you set one). (after 5 attempts)
(exit code 1)
```

And with a database that does not exist (no retry):

```
ERROR DATABASE_NOT_FOUND: The database "VoiceAgentNope" does not exist or the login has no user in it.
      Create the database, or map the login to a database user. (after 1 attempt)
```

`describeDatabaseError()` turns any driver or pool error into one of these codes:

| Code | Typical cause | Retried? |
|---|---|---|
| `LOGIN_FAILED` | Wrong user or password, SQL authentication disabled, login disabled or locked | No |
| `DATABASE_NOT_FOUND` | `DB_NAME` missing, or the login has no user in it | No |
| `CONNECTION_REFUSED` | SQL Server stopped, **TCP/IP disabled**, wrong port | Yes |
| `HOST_NOT_FOUND` | Typo in `DB_HOST` | Yes |
| `TIMEOUT` | Firewall drops packets, wrong host, server overloaded | Yes |
| `CERTIFICATE` | Self-signed certificate without `DB_TRUST_SERVER_CERTIFICATE=true` | No |
| `UNKNOWN` | Anything else: reported as codes only (e.g. `code EREQUEST, SQL error 2627`) | Yes |

The messages are written by us and never copy the driver's text. Driver text can contain data
values: a duplicate-key error quotes the duplicate email, for example. That would put PHI or PII in
the logs.

> **A detail worth knowing.** For a missing database, SQL Server sends two errors: 4060 "Cannot open
> database" and then 18456 "Login failed". tedious reports only the last one, which looks like a wrong
> password. `SqlServerConnection` (in `database.ts`) records the error numbers sent during login, so
> the real cause is reported. An integration test covers exactly this case.

---

## 6. Graceful shutdown

On `SIGINT`/`SIGTERM` the order is:

```mermaid
flowchart LR
    A[Signal] --> B[Close WebSockets<br/>code 1001] --> C[Stop HTTP server<br/>finish in-flight requests] --> D[Destroy the DB pool<br/>close every connection] --> E[Exit]
```

The pool goes **last**, because requests still running inside the HTTP server may need a connection.
`db.destroy()` closes connections cleanly, which also releases their sessions on SQL Server at once.

---

## 7. Migrations

### 7.1 Why versioned migrations

The schema is code. It must evolve in small, reviewed, repeatable steps, and every environment must
be able to answer "which steps have I applied?". A **migration** is one such step, with:
- `up`: apply the change;
- `down`: undo it (rollback in development, and proof that the change is reversible).

Kysely records applied migrations in `dbo.SchemaMigrations` (the equivalent of EF Core's
`__EFMigrationsHistory`).

Rules:
- **Never edit a migration after it has run anywhere.** Write a new one. The migration that created
  `Doctors` must still describe what was created on 2026-12-03.
- **Migrations don't import app code.** The specialization list is written out in the migration
  instead of imported from `doctor.constants.ts`: if the constant changes, history must not.
- Names sort in run order: `yyyy_mm_dd_nnn_description`.
- The list is explicit (`migrations/index.ts`), not a folder scan. It is type-checked, it works the
  same after `npm run build`, and it avoids Windows path issues with dynamic `import()`.

Kysely runs pending migrations **inside one transaction** (SQL Server supports transactional DDL),
so a failing step rolls back completely. Before migrating, it takes an exclusive lock
(`sp_getapplock`), so two runners started at the same time cannot apply the same step twice.

### 7.2 Commands (work in PowerShell, cmd and bash)

| Command | Database | Does |
|---|---|---|
| `npm run db:migrate` | `DB_NAME` | Apply all pending migrations |
| `npm run db:migrate:down` | `DB_NAME` | Roll back the most recent one |
| `npm run db:status` | `DB_NAME` | List applied / pending |
| `npm run db:migrate:test`, `db:migrate:down:test`, `db:status:test` | `TEST_DB_NAME` | Same, on the test database |
| `node dist/infrastructure/database/migrate.cli.js latest` | from env | For deploy pipelines (after `npm run build`) |

> Why separate `:test` scripts instead of `npm run db:migrate -- --test`? In Windows PowerShell, `--`
> can be swallowed before npm sees it, and then npm treats `--test` as its own setting. Separate
> scripts behave the same in every shell.

### 7.3 Never at app startup

Migrations run as a **separate, deliberate step** (`npm run db:migrate` locally, a pipeline job in
production), never when the app boots:

- **Several instances.** Five containers starting together would all try to migrate. The lock
  prevents corruption, but four of them wait, startup slows down, and a failure blocks every instance.
- **Permissions.** Migrations need DDL rights (`CREATE TABLE`); the running app should not have them
  (section 10).
- **Deploy pipelines.** The order is usually "migrate, then deploy new code". The migration result is
  visible in the pipeline, and a failed migration stops the deploy before new code goes live.
- **Rollbacks.** Rolling back app code must not re-run or undo schema changes by accident.

### 7.4 Proof: up / down / up (real output)

```
> npm run db:migrate              Database: VoiceAgentDev on localhost:1433 as voice_agent_app
                                    [ok] up   2026_12_03_001_create_doctors
> npm run db:migrate:down           [ok] down 2026_12_03_001_create_doctors
> npm run db:status                 pending                            2026_12_03_001_create_doctors
                                  0 applied, 1 pending (history table dbo.SchemaMigrations)
> npm run db:migrate                [ok] up   2026_12_03_001_create_doctors
> npm run db:migrate              Already up to date.
> npm run db:migrate:test         Database: VoiceAgentTest on localhost:1433 as voice_agent_app
                                    [ok] up   2026_12_03_001_create_doctors
> npm run db:migrate:down:test      [ok] down 2026_12_03_001_create_doctors
> npm run db:migrate:test           [ok] up   2026_12_03_001_create_doctors
> npm run db:status:test            applied 2026-12-03T07:21:48.109Z  2026_12_03_001_create_doctors
                                  1 applied, 0 pending (history table dbo.SchemaMigrations)
```

The integration test `migrations.test.ts` repeats up → down → up on every run and checks every
column, constraint and index.

---

## 8. The `dbo.Doctors` table

```sql
CREATE TABLE dbo.Doctors (
  Id                     UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_Doctors_Id DEFAULT NEWSEQUENTIALID(),
  FirstName              NVARCHAR(100)    NOT NULL,
  LastName               NVARCHAR(100)    NOT NULL,
  Email                  NVARCHAR(254)    NOT NULL,
  Phone                  NVARCHAR(16)     NOT NULL,
  Specialization         NVARCHAR(50)     NOT NULL,
  LicenseNumber          NVARCHAR(20)     NOT NULL,
  YearsOfExperience      TINYINT          NOT NULL,
  IsAcceptingNewPatients BIT              NOT NULL CONSTRAINT DF_Doctors_IsAcceptingNewPatients DEFAULT (1),
  InternalNotes          NVARCHAR(1000)   NULL,
  CreatedAt              DATETIME2(3)     NOT NULL CONSTRAINT DF_Doctors_CreatedAt DEFAULT SYSUTCDATETIME(),
  UpdatedAt              DATETIME2(3)     NOT NULL CONSTRAINT DF_Doctors_UpdatedAt DEFAULT SYSUTCDATETIME(),
  RowVersion             ROWVERSION       NOT NULL,
  CONSTRAINT PK_Doctors PRIMARY KEY CLUSTERED (Id),
  CONSTRAINT UQ_Doctors_Email UNIQUE (Email),
  CONSTRAINT UQ_Doctors_LicenseNumber UNIQUE (LicenseNumber),
  CONSTRAINT CK_Doctors_Specialization CHECK (Specialization IN (N'cardiology', /* ... 8 values */)),
  CONSTRAINT CK_Doctors_YearsOfExperience CHECK (YearsOfExperience BETWEEN 0 AND 70)
)
```

### 8.1 Type choices

| Column | Type | Why |
|---|---|---|
| `Id` | `UNIQUEIDENTIFIER` + `NEWSEQUENTIALID()` | The API already uses UUIDs. See 8.3 for the sequential default |
| Names | `NVARCHAR(100)` | Matches Zod `max(100)`. `N` = Unicode (José, Nguyễn, 王). Zod counts UTF-16 code units, and so does `NVARCHAR(n)` |
| `Email` | `NVARCHAR(254)` | 254 is the practical maximum length of an email address, and Zod's limit |
| `Phone` | `NVARCHAR(16)` | E.164 = `+` and up to 15 digits |
| `LicenseNumber` | `NVARCHAR(20)` | Zod: 4–20 characters |
| `Specialization` | `NVARCHAR(50)` + `CHECK` | The database refuses values the app doesn't know |
| `YearsOfExperience` | `TINYINT` + `CHECK 0–70` | 0–255 in 1 byte; the CHECK mirrors Zod |
| `IsAcceptingNewPatients` | `BIT` | tedious maps it to `boolean` |
| `InternalNotes` | `NVARCHAR(1000) NULL` | The only optional field, as in the entity |
| `CreatedAt`, `UpdatedAt` | `DATETIME2(3)` + `SYSUTCDATETIME()` | Millisecond precision, the same as a JS `Date`. **Always UTC**; the API converts to ISO strings |
| `RowVersion` | `ROWVERSION` | 8 bytes that SQL Server changes on **every** update (section 8.4) |

**Why NVARCHAR even for ASCII-only values (phone, licence)?** tedious sends every JavaScript string as
an **NVARCHAR parameter**. If the column were `VARCHAR`, SQL Server would have to convert the column
to compare it with the parameter. That **implicit conversion** can turn an index seek into a full
scan. The extra bytes for a few short columns are negligible.

**Why name every constraint?** Unnamed constraints get random names (`DF__Doctors__Id__3B75D760`) that
differ per database. Then a later migration cannot drop them reliably.

### 8.2 Constraints: why the database checks again

The service already rejects duplicate emails, so why a `UNIQUE` constraint? Because two requests can
arrive at the same moment:

```mermaid
sequenceDiagram
    participant A as Request A
    participant B as Request B
    participant DB as SQL Server
    A->>DB: SELECT ... WHERE Email = 'x' (none)
    B->>DB: SELECT ... WHERE Email = 'x' (none)
    A->>DB: INSERT 'x'  ✔
    B->>DB: INSERT 'x'  ✖ 2627 UQ_Doctors_Email
```

Only the database sees both inserts, so only the database can guarantee uniqueness. Day 2 turns
error 2627 into `409 CONFLICT`. With the default collation (`SQL_Latin1_General_CP1_CI_AS`, where
**CI** means case-insensitive), `DUP@clinic.example` and `dup@clinic.example` count as duplicates too,
and a test checks that.

### 8.3 The primary key: GUID, clustered, sequential

A clustered index **is** the table: rows are stored in key order. Random GUIDs (UUID v4) insert at
random places, which causes page splits and fragmentation. `NEWSEQUENTIALID()` generates increasing
GUIDs on this server, so new rows go to the end. For a doctors directory (thousands of rows) either
would be fine; for chat messages (millions) it matters.

Day 2 decision: either let SQL Server generate the id (`OUTPUT inserted.Id`), or keep generating
UUIDs in Node and accept the random order. A third option for very large tables is a separate
`BIGINT IDENTITY` clustered key, with the GUID as a unique nonclustered key.

### 8.4 ROWVERSION: ready for optimistic concurrency

Two admins open the same doctor, both edit, both save. Without protection, the last save silently
wins. With `RowVersion`:

```sql
UPDATE dbo.Doctors SET Phone = @phone, UpdatedAt = SYSUTCDATETIME()
WHERE Id = @id AND RowVersion = @rowVersionTheClientSaw;
-- 0 rows affected → someone changed it first → 409/412, ask the user to reload
```

This is the same idea as EF Core's `[Timestamp]`. The column exists today; the API will use it later
(an `ETag` / `If-Match` header is the HTTP way to carry it).

### 8.5 Indexes and the queries they support

The existing `GET /doctors` supports `search`, a `specialization` filter, and `sortBy` (lastName,
firstName, specialization, yearsOfExperience, createdAt) with an `id` tie-break.

| Index | Supports |
|---|---|
| `PK_Doctors` (clustered, `Id`) | `GET /doctors/:id`, `PUT`, `PATCH`, `DELETE` |
| `UQ_Doctors_Email` | The duplicate check (`findByEmail`) and uniqueness |
| `UQ_Doctors_LicenseNumber` | `findByLicenseNumber` and uniqueness |
| `IX_Doctors_LastName (LastName)` | The **default** listing `ORDER BY LastName, Id`. A non-unique index silently carries the clustered key, so its real key is `(LastName, Id)`: exactly our order, with no sort step |
| `IX_Doctors_Specialization_LastName` | `WHERE Specialization = @s ORDER BY LastName, Id`: one seek, rows already in order |
| `IX_Doctors_CreatedAt` | `sortBy=createdAt` ("newest first" when descending) |

Deliberately **not** indexed:
- **`search` (`LIKE '%ana%'`).** A leading wildcard cannot use a B-tree index, so the query scans.
  That is fine for thousands of doctors. At larger scale the options are prefix search
  (`LIKE 'ana%'`, which can seek) or Full-Text Search.
- **`firstName` / `yearsOfExperience` sorts.** They are rare, and sorting one filtered page of a small
  table is cheap. Every index slows down every write and uses space, so add indexes for the queries
  you measure (the "Include Actual Execution Plan" button in SSMS).

Paging uses `OFFSET … FETCH`. It is simple, but deep pages get slower, because SQL Server still reads
the skipped rows. Keyset ("seek") paging, like the chat history cursor from Day 6, avoids that when
needed.

---

## 9. SQL injection and parameterization

Never build SQL by concatenating user input:

```ts
// ✖ NEVER: the input becomes part of the SQL text
`SELECT * FROM Doctors WHERE LastName = '${lastName}'`
// lastName = "x'; DROP TABLE Doctors;--"  →  two statements, one of them destructive
```

Kysely sends the SQL text and the values **separately**, as TDS parameters. SQL Server compiles the
text first and only then plugs in the values as data:

```ts
db.selectFrom("Doctors").select("Id").where("LastName", "=", "Robert'); DROP TABLE dbo.Doctors;--").compile();
// sql:        select "Id" from "Doctors" where "LastName" = @1
// parameters: [ "Robert'); DROP TABLE dbo.Doctors;--" ]
```

The integration test inserts that exact name, finds it again, and checks that the table still exists.
Bonus: SQL Server can reuse the cached plan for `... = @1` with any value.

Kysely still has escape hatches: `sql.raw()`, `sql.lit()`, `sql.id()` and dynamic table or column
names. **Never feed user input into them.** For dynamic sorting, map the input through an allow-list
(our Zod `DOCTOR_SORT_FIELDS` enum) to a fixed column name.

---

## 10. Least-privilege logins (production)

In development, `voice_agent_app` is `db_owner` of both databases: convenient, and fine on your
laptop. Production should use **two logins**:

| Login | Used by | Rights | Why |
|---|---|---|---|
| `voice_agent_migrator` | Pipeline job running `db:migrate` | `db_owner` (or `db_ddladmin` + read/write) | Creates and alters tables, briefly, during deploys |
| `voice_agent_app` | The running service | `db_datareader`, `db_datawriter` (later `EXECUTE` on stored procedures) | Cannot drop tables or change the schema, even if an attacker gets SQL injection or the password |

```sql
-- Run as an administrator, once per environment.
CREATE LOGIN voice_agent_app WITH PASSWORD = '<from your secret store>', CHECK_POLICY = ON;
USE VoiceAgentProd;
CREATE USER voice_agent_app FOR LOGIN voice_agent_app;
ALTER ROLE db_datareader ADD MEMBER voice_agent_app;
ALTER ROLE db_datawriter ADD MEMBER voice_agent_app;
```

There is no extra setting for this: the migration job simply runs with **its own** environment
variables (`DB_USER=voice_agent_migrator`, its own `DB_PASSWORD`), while the app runs with the app
login. On Azure, prefer **Microsoft Entra ID with managed identities**, which means no password at
all. Supporting that would be a new authentication type in `createDatabase()`.

---

## 11. Health checks: live, ready, and the old `/health`

| Endpoint | Question | Touches the DB? | When it fails, the platform… |
|---|---|---|---|
| `GET /api/v1/health` | (unchanged, for existing clients) | No | – |
| `GET /api/v1/health/live` | "Is the process alive and not stuck?" | **Never** | **restarts** the container |
| `GET /api/v1/health/ready` | "Can it serve traffic right now?" | Yes (`SELECT 1`, 2 s timeout) | **stops sending** traffic to it, until it passes again |

```mermaid
flowchart TB
    LB[Load balancer / Kubernetes Service] -- "traffic only if READY" --> P1[Pod 1]
    LB -.->|"not ready: skipped"| P2[Pod 2]
    K[Kubelet] -- "GET /health/live (restart if it fails)" --> P1 & P2
    K -- "GET /health/ready (route traffic if it passes)" --> P1 & P2
    P1 --> DB[(SQL Server)]
    P2 -. "DB unreachable" .-> DB
```

**Why the database must not be part of liveness.** If SQL Server goes down for a minute and liveness
checked it, the platform would restart **every** container. Restarting cannot fix the database; it
only adds cold starts, a restart storm and lost in-flight requests on top of the outage. Readiness
instead takes the pods out of rotation and puts them back automatically when SQL Server returns.

Where they plug in:
- **Kubernetes**: `livenessProbe` → `/health/live`, `readinessProbe` → `/health/ready`. A
  `startupProbe` gives a slow start extra time.
- **Azure Container Apps**: the same three probe types.
- **Azure App Service**: one "Health check" path. Point it at `/health/ready`; instances that keep
  failing are taken out of the load balancer (and eventually replaced).

Probes are **exempt from rate limiting**: orchestrators poll them constantly.

Real responses from today:

```jsonc
// memory provider: GET /health/ready → 200 (no external dependencies)
{ "success": true, "message": "Service is ready", "data": { "status": "ready", "checks": {} }, "timestamp": "…" }

// sqlserver provider, database up: GET /health/ready → 200
{ "success": true, "message": "Service is ready",
  "data": { "status": "ready", "checks": { "database": { "status": "up", "latencyMs": 6 } } }, "timestamp": "…" }

// GET /health/live → 200 (even while the database is down)
{ "success": true, "message": "Process is alive", "data": { "status": "alive", "uptimeSeconds": 1 }, "timestamp": "…" }

// development, database unreachable: GET /health/ready → 503
{ "success": false, "message": "Service is not ready",
  "error": { "code": "SERVICE_UNAVAILABLE", "requestId": "…",
             "details": { "checks": { "database": { "status": "down", "latencyMs": 2, "reason": "CONNECTION_REFUSED" } } } },
  "timestamp": "…" }

// production, database unreachable: GET /health/ready → 503, no reason, no host, no stack
{ "success": false, "message": "Service is not ready",
  "error": { "code": "SERVICE_UNAVAILABLE", "requestId": "…",
             "details": { "checks": { "database": { "status": "down", "latencyMs": 2 } } } },
  "timestamp": "…" }
```

The health check endpoints are public. A response that said "Failed to connect to sql-prod-01:1433
as voice_agent_app" would hand an attacker the server name, the port and the login. In production the
reason is left out. The server's own log still records it (`Readiness check failed {"reason":
"CONNECTION_REFUSED"}`).

---

## 12. Troubleshooting SQL Server connections on Windows

This is what happened on this machine today, step by step:

1. `localhost:1433` refused connections. The instance is SQL Server **Express**, a **named instance**
   (`SQLEXPRESS`), and Express ships with **TCP/IP disabled**. SSMS still worked because it connects
   through **shared memory**, which Node cannot use.
2. Fix: SQL Server Configuration Manager → *SQL Server Network Configuration* → *Protocols for
   SQLEXPRESS* → **TCP/IP: Enabled** → *IP Addresses* → *IPAll*: clear "TCP Dynamic Ports", set
   **TCP Port = 1433** → restart the *SQL Server (SQLEXPRESS)* service. (We changed the same two
   registry values and restarted the service.)
3. `DB_HOST=SUMON\SQLEXPRESS` (the name SSMS shows) "worked" by accident. tedious ran the name
   through `url.domainToASCII()`, which treats `\` as a separator and returned just `sumon`: the
   instance name was silently dropped. The config now rejects `HOST\INSTANCE` with a clear message.
   Use `DB_HOST=localhost` and the port.

| Symptom (our code) | Likely cause | Fix |
|---|---|---|
| `CONNECTION_REFUSED` on `localhost:1433` | TCP/IP disabled; SQL Server stopped; instance uses a **dynamic port** | Enable TCP/IP and set a fixed port (above); `Get-Service MSSQL*` |
| `TIMEOUT` | Firewall drops packets (remote server); wrong IP | Allow TCP 1433 inbound on the server; check `DB_HOST` |
| `HOST_NOT_FOUND` | Typo in `DB_HOST` | `Resolve-DnsName <host>` |
| `LOGIN_FAILED` | Wrong password; **SQL Server authentication disabled** (Windows-only mode); login disabled or locked | Server properties → Security → "SQL Server and Windows Authentication mode", then restart; `ALTER LOGIN … ENABLE` / `UNLOCK` |
| `DATABASE_NOT_FOUND` | Database missing, or the login has no user in it | `CREATE DATABASE`; `CREATE USER … FOR LOGIN …` |
| `CERTIFICATE` | Local SQL Server uses a **self-signed** certificate and `DB_ENCRYPT=true` | Development: `DB_TRUST_SERVER_CERTIFICATE=true`. Production: a CA-signed certificate (Azure SQL already has one) |
| Config error: `DB_HOST must be a host name…` | `HOST\INSTANCE` in `DB_HOST` | Host in `DB_HOST`, port in `DB_PORT` |

Useful commands (PowerShell):

```powershell
Get-Service MSSQL*                                      # is the instance running?
Get-NetTCPConnection -State Listen -LocalPort 1433      # is anything listening on 1433?
Test-NetConnection localhost -Port 1433                 # can a TCP connection be opened?
sqlcmd -S localhost,1433 -U voice_agent_app -d VoiceAgentDev -Q "SELECT DB_NAME()"   # prompts for the password
```

---

## 13. Tests

| Suite | Command | Count | Needs a DB? |
|---|---|---|---|
| Unit + API | `npm test` | **247** (214 before + 33 new) | **No**. Proven by running it with SQL Server stopped |
| Integration | `npm run test:integration` | **23** | `VoiceAgentTest` only; skipped with a clear message if not configured |

New unit/API tests (no database):
- **config**: memory default, production rules, every validation message, the `TEST_DB_NAME` rules,
  and the password never echoed or logged;
- **error classification**, with realistic tedious errors (including the 4060/18456 case);
- **retry and backoff**, with exact fake-time timelines `[0, 500, 1500, 3500, 7500]`;
- **readiness service**, including a hanging check that times out at exactly 2000 fake ms;
- **health endpoints** in memory mode and with injected failing checks: 503 shapes, no detail in
  production, rate-limit exemption, and liveness never calling the dependency.

Integration tests (`tests/integration/`):
- **connectivity**: the right database (`DB_NAME()` = `TEST_DB_NAME`), TCP transport, application
  name, and pooling (6 parallel queries on at most 2 sessions);
- **real failures** classified correctly: wrong port, missing database, untrusted certificate, unknown
  login. A random marker password and the real one never appear in errors or logs;
- **migrations**: history table, every column type, every constraint and index, up → down → up, and
  an idempotent re-run;
- **constraints**: defaults, duplicate email (also in different case), duplicate licence, CHECKs, NOT
  NULL, length limits, ROWVERSION changing, and the SQL injection demonstration;
- **readiness**: 200 with the database up; 503 with a wrong port in development (with a reason) and
  in production (no host, port, database, user, driver text or password).

The integration files share one database, so they run **one file at a time**
(`--test-concurrency=1`). Each file cleans up the rows it creates. The "login failed" test uses a login
that **does not exist**, so the real account's bad-password counter is never touched.

---

## 14. Security checklist

- [x] `DB_PASSWORD` is required but never logged, echoed in validation errors or returned. Redaction
  is the safety net, and tests prove all three.
- [x] Driver error text never reaches logs or responses (it can contain data values); only
  classification codes do.
- [x] Production: SQL Server required, encryption required, self-signed certificates rejected.
- [x] Readiness responses in production name only the dependency and up/down.
- [x] Tests are structurally unable to use `DB_NAME`.
- [x] All values travel as parameters; migrations interpolate nothing.
- [x] Permanent failures (wrong password) are not retried, to avoid lockouts.
- [x] `.env` stays untracked; `.env.example` contains placeholders only.

---

## 15. Limitations (honest list)

- **No repository uses SQL Server yet.** With `DATA_PROVIDER=sqlserver`, doctors, chat, tickets and
  idempotency keys are still in memory. Production would require the database but not yet store
  anything in it (Day 2+).
- One login for app and migrations in development (`db_owner`); production should split them
  (section 10).
- `database.types.ts` is hand-written; only the integration test guards against drift.
- Kysely's MSSQL driver writes socket errors that happen after a connection is established straight
  to `console.error` (outside our logger). tedious messages contain no passwords, but they are
  unstructured.
- Readiness does not yet report "shutting down". Platforms usually stop routing on `SIGTERM` anyway.
- Startup backoff has no jitter. With many instances restarting together, add random jitter.
- No Entra ID / managed identity authentication yet (password only).
- 503 readiness responses are logged at ERROR with a stack trace, as every 5xx is. That gets noisy
  during a long outage.

---

## 16. Interview questions

**1. What is the difference between liveness and readiness, and why must a liveness probe never
check the database?**
Liveness asks "is this process broken beyond repair?"; failing it restarts the container. Readiness
asks "can it serve right now?"; failing it only removes the instance from the load balancer. If
liveness checked the database, a short database outage would restart every instance: a restart storm
that fixes nothing, because the database is still down.

**2. Why not run migrations automatically when the app starts?**
Many instances start at once and race; the app login would need DDL rights it should never have; the
deploy pipeline should migrate first and stop the release if that fails; and rolling back code must
not touch the schema. Migrations are a separate, observable step with a separate, more privileged
login.

**3. What is a connection pool and how do you size it?**
A set of already-open connections that queries borrow and return. Opening a connection costs a TCP
handshake, a TLS handshake and a login. Size it per instance, remembering that the database sees
instances × max. Start from Little's law (requests per second × query time) plus headroom, measure,
and fix slow queries before raising the limit. A bigger pool doesn't add database CPU.

**4. How do parameterized queries prevent SQL injection? Does using a query builder make you
immune?**
The SQL text is compiled first, and values are sent separately as typed parameters, so a value can
never change the statement's structure. A query builder parameterizes values automatically, but raw
escape hatches (`sql.raw`, dynamic identifiers, string-built `ORDER BY`) can still be injected. Use
allow-lists for identifiers and never pass user input to raw APIs.

**5. What's wrong with a random GUID as a clustered primary key, and what are the options?**
A clustered index stores rows in key order. Random GUIDs insert at random positions, which causes
page splits, fragmentation and poor cache use. The options:
- `NEWSEQUENTIALID()` (increasing per server);
- time-ordered UUIDs (v7) generated by the app;
- a narrow `BIGINT IDENTITY` clustered key, with the GUID as a unique nonclustered key.

**6. How does `ROWVERSION` implement optimistic concurrency?**
SQL Server changes the column on every update. The client reads the value; the update includes
`WHERE Id = @id AND RowVersion = @seen`. Zero affected rows means someone else changed the row first,
so you return 409 or 412 instead of silently overwriting. In HTTP it maps naturally to
`ETag`/`If-Match`. It is the same idea as EF Core's `[Timestamp]`.

**7. The service already checks for duplicate emails. Why add a UNIQUE constraint?**
Check-then-insert is a race: two requests can both see "no duplicate" and both insert. Only the
database sees every write, so only a constraint guarantees uniqueness. The application check gives a
friendly error in the common case; the constraint (error 2627 → 409) handles the race.

**8. Why NVARCHAR for an ASCII-only column such as a licence number, when VARCHAR is half the size?**
tedious sends JavaScript strings as NVARCHAR parameters. Comparing a VARCHAR column with an NVARCHAR
parameter makes SQL Server convert the column (NVARCHAR has higher type precedence), and depending on
collation that can turn an index seek into a scan. Matching the column type to the parameter type
keeps lookups indexable. For a few short columns, the storage difference doesn't matter.
