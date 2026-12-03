# Phase 2.2: Chat on SQL Server

**Goal:** chat rooms, members and messages survive a restart. With `DATA_PROVIDER=sqlserver`, the chat REST API and the WebSocket chat use SQL Server, and keep three guarantees from Week 1 Day 6:
1. **Per-room sequence numbers are 1, 2, 3, … with no gaps and no duplicates**, even under concurrent sends.
2. **A retried send never creates a second message** (idempotency by `clientMessageId`).
3. **Only one direct room per pair of users**, even when both users click "message" at the same time.

## The tables

```mermaid
erDiagram
    ChatRooms ||--o{ ChatRoomMembers : "has members"
    ChatRooms ||--o{ ChatMessages : "has messages"
    ChatRooms {
        uniqueidentifier Id PK "NEWSEQUENTIALID()"
        nvarchar Name
        varchar Type "direct | group"
        nvarchar CreatedBy "BIN2"
        datetime2 CreatedAt
        int LastSequence "message counter"
        nvarchar DirectKey "smaller|larger, NULL for groups"
    }
    ChatRoomMembers {
        uniqueidentifier RoomId PK,FK
        nvarchar UserId PK "BIN2"
        int Ordinal "join order"
    }
    ChatMessages {
        uniqueidentifier RoomId PK,FK
        int Sequence PK
        uniqueidentifier Id UK
        nvarchar SenderId "BIN2"
        varchar ClientMessageId "BIN2"
        nvarchar Text "PHI: never logged"
    }
```

The migration is `2026_12_03_002_create_chat.ts`. Key points:
- **`PK_ChatMessages (RoomId, Sequence)`** is the clustered key. "Messages after 40 in room R" and "the 50 before 120" are range scans that read only the rows they return.
- **`UQ_ChatMessages_ClientMessageId (RoomId, SenderId, ClientMessageId)`** is the idempotency key.
- **`UX_ChatRooms_DirectKey`** is a *filtered* unique index (`WHERE DirectKey IS NOT NULL`):
  - group rooms are not even in the index;
  - a direct room's key is its two member IDs, sorted: `ana|ben`;
  - so `ben → ana` and `ana → ben` collide.
- **`ON DELETE CASCADE`:** deleting a room deletes its members and messages.
- **`COLLATE Latin1_General_100_BIN2`** on user-ID columns. The database default (`…_CI_AS`) is case-*in*sensitive, which would make users `Ana` and `ana` the same person in SQL Server but not in memory. Binary collation keeps the two implementations identical, and the contract tests check it.

## Gap-free sequences

The simplest idea, `SELECT MAX(Sequence) + 1`, breaks under concurrency: two senders read 41 and both write 42. SQL Server's `IDENTITY` and `SEQUENCE` objects are global, not per room, and they *skip* numbers after a rollback. Gaps would make the client think it missed messages.

Instead, every room row holds its own counter, and one transaction does both steps:

```mermaid
sequenceDiagram
    participant A as append (sender A)
    participant B as append (sender B)
    participant DB as SQL Server
    A->>DB: BEGIN; UPDATE ChatRooms SET LastSequence += 1<br/>OUTPUT inserted.LastSequence WHERE Id=@room  → 42
    Note over DB: room row is now locked (X) until A commits
    B->>DB: BEGIN; UPDATE ChatRooms … (waits for the lock)
    A->>DB: INSERT ChatMessages (Sequence = 42); COMMIT
    DB-->>B: lock granted → 43
    B->>DB: INSERT ChatMessages (Sequence = 43); COMMIT
```

- **Serialized per room:** the row lock queues concurrent sends *to the same room*. Other rooms are not affected.
- **No gaps:** if the `INSERT` fails, the `ROLLBACK` also undoes the `+= 1`, so the next message gets the same number.
- **Proof:** the contract test sends **50 parallel appends** and asserts the sequences are exactly `1..50`, on memory *and* SQL Server.

## Idempotent retries

```mermaid
flowchart TD
    S[append room, sender, clientMessageId] --> F{already stored?}
    F -- yes --> R1[return original, created=false]
    F -- no --> T[transaction: counter += 1, INSERT]
    T -- ok --> R2[return new message, created=true]
    T -- "2627 on UQ_ChatMessages_ClientMessageId<br/>(a parallel retry won)" --> RB[ROLLBACK undoes the += 1] --> L[read the winner] --> R1
```

The proof is the contract test "10 parallel retries of one clientMessageId":
- exactly 1 message is created and every caller gets it;
- `lastSequence` stays 1, and the next message is 2 (no gap).

## Adding members safely

`addMembers` must not lose a member when two people add others at the same time. It reads the current members and the highest `Ordinal`, then inserts. That read-then-write must be protected, so the transaction first locks the room row:

```sql
SELECT * FROM dbo.ChatRooms WITH (UPDLOCK, HOLDLOCK) WHERE Id = @1
```

Kysely has no builder for table hints, so this one query uses the `sql` template. The value is still a parameter (`@1`), never concatenated text. The contract test runs 10 parallel `addMembers` calls and checks that 12 distinct members remain.

## What else changed
- **WebSocket `roomId`** now uses `z.guid()` as well. SQL Server room IDs (`NEWSEQUENTIALID`) would fail the strict `z.uuid()` (the same decision as in 2.1).
- **A shared `runQuery`** in `database-errors.ts` translates driver errors for every SQL repository: duplicates → `DuplicateKeyError(field)`, anything else → the log-safe `DatabaseQueryError`.
- **ChatService:** a second direct room raced past the pre-check → the repository's `DuplicateKeyError` → the same `409` with `details.roomId` of the existing room.
- **In-memory repositories:**
  - the direct-room rule (one per pair);
  - "newest first" for `findAllForMember`;
  - case-insensitive room-ID lookups (like GUIDs in SQL Server).
- **The migrations test** now rolls back *every* migration (newest first) and re-applies all of them, so each new migration is automatically checked for reversibility.

## Try it on Windows

```powershell
npm run db:migrate                  # applies 2026_12_03_002_create_chat
$env:PORT = "3101"; $env:DATA_PROVIDER = "sqlserver"; npm run dev
```

Open `http://localhost:3101/dev/chat/` in two browser windows (users `alice` and `bob`), create a room, and send messages. Then stop the server with Ctrl+C, start it again, reload, and join the room: the history is still there, numbered without gaps.

```powershell
# REST: create a room and read history (PowerShell 5.1: escape inner quotes or use a JSON file)
'{"name":"Ward 4","type":"group","memberIds":["bob"]}' | Out-File -Encoding ascii room.json
curl.exe -s -X POST -H "X-Dev-User-Id: alice" -H "X-Dev-User-Roles: patient" -H "Content-Type: application/json" --data-binary "@room.json" http://localhost:3101/api/v1/chat/rooms
curl.exe -s -H "X-Dev-User-Id: bob" -H "X-Dev-User-Roles: patient" "http://localhost:3101/api/v1/chat/rooms/<roomId>/messages?limit=10"
```

## Tests added

| File | What it proves |
|---|---|
| `tests/contracts/chat-repository.contract.ts` (memory + SQL runners) | 15 behaviors on both implementations: member order, one direct room per pair (also 10 in parallel), case-sensitive user IDs, newest-first stable paging, safe parallel `addMembers`, sequences per room, **50 parallel appends → 1..50**, retries return the original with no gap, **10 parallel retries → 1 message**, history paging |
| `tests/integration/chat-api.test.ts` | REST on SQL Server: rooms, members, 403 for non-members, 10 parallel direct-room requests → 1 × 201 + 9 × 409 with the winner's `roomId`, 20 parallel sends → 1..20, history cursors |
| `tests/integration/migrations.test.ts` (extended) | All migrations down and up; BIN2 collations, the filtered unique index, cascading foreign keys |

## Interview questions

1. **Why not use `IDENTITY` or a `SEQUENCE` for per-room message numbers?**
   - Both are global counters, not per room.
   - Both are deliberately *not* transactional: a rolled-back insert burns a number and leaves a gap.
   - Clients use "after sequence N" to detect missed messages, so gaps would look like data loss.
   - A counter row updated in the same transaction is per room and rolls back cleanly.
2. **Doesn't the counter row become a bottleneck?**
   - Only for messages in the *same* room, which must be ordered anyway. Different rooms lock different rows.
   - The lock is held for two short statements.
   - Hot rooms at very high volume would need another design (e.g. a sequence assigned by a single writer). A clinic's staff chat is nowhere near that.
3. **What is a filtered unique index, and why use it for direct rooms?**
   - It is a unique index over only the rows matching a `WHERE` clause.
   - Here: only rooms with a `DirectKey` (direct rooms) must be unique per pair, while group rooms with the same two people are allowed.
   - The database enforces it atomically, so two simultaneous "start chat" clicks can't create two rooms.
4. **Why does collation matter for IDs?**
   - The default SQL Server collation is case-insensitive, so `WHERE UserId = 'ana'` would also match `'Ana'`.
   - For identifiers that are case-sensitive everywhere else (auth, memory), that is a subtle security and consistency bug.
   - A binary collation (`BIN2`) compares exact code points.
5. **What does `WITH (UPDLOCK, HOLDLOCK)` do?**
   - `UPDLOCK` takes an update lock that other updaters must wait for. Plain readers are not blocked.
   - `HOLDLOCK` keeps it (serializable range semantics) until the transaction ends.
   - Together they turn a read-then-write sequence into a critical section for that row, without blocking normal readers.

## বাংলা সারসংক্ষেপ

এই ধাপে চ্যাটের রুম, সদস্য ও মেসেজ SQL Server-এ সংরক্ষিত হয়, তাই সার্ভার রিস্টার্ট করলেও হারায় না।

- **ফাঁকহীন ক্রমিক নম্বর:**
  - প্রতিটি রুমের নিজস্ব কাউন্টার (`LastSequence`) একই ট্রানজ্যাকশনে বাড়ানো হয় এবং মেসেজ ইনসার্ট করা হয়।
  - তাই ৫০টি একসাথে পাঠানো মেসেজ ঠিক ১ থেকে ৫০ নম্বর পায়, কোনো ফাঁক বা পুনরাবৃত্তি ছাড়া।
  - ব্যর্থ হলে রোলব্যাক কাউন্টারও ফিরিয়ে নেয়।
- **একই মেসেজ দুবার নয়:** একই `clientMessageId` দিয়ে আবার পাঠালে মূল মেসেজটিই ফেরত আসে, নতুন মেসেজ তৈরি হয় না।
- **এক জোড়ার জন্য একটিই রুম:** দুজন ব্যবহারকারীর মধ্যে একটির বেশি ডাইরেক্ট রুম তৈরি হতে পারে না। এটা ডাটাবেসের ফিল্টার্ড ইউনিক ইনডেক্স নিশ্চিত করে।
- **ছোট-বড় হাতের অক্ষর:** ইউজার আইডি কলামে বাইনারি কোলেশন ব্যবহার করা হয়েছে, যাতে "Ana" আর "ana" আলাদা ব্যবহারকারী থাকে, ঠিক মেমরি সংস্করণের মতো।
