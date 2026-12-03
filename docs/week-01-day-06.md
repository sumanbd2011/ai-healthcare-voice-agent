# Week 1 · Day 6: Secure Real-Time Chat (Week 1 capstone)

Today ties the week together. We build a small **real-time chat** for patients, doctors and
admins: REST for rooms and history, WebSockets for live messages, typing indicators and
presence. The same building blocks (ordered messages, idempotent sends, resumable streams,
fan-out to many connections) are what a **live call transcript** needs later.

Before that, we fix something that bothered us since Day 5: some Day 3 timing tests were
**flaky** under load. They are now deterministic.

```bash
npm run dev     # then open http://localhost:3000/dev/chat/ in two browser tabs
npm test        # 214 tests (167 from Days 1-5 + 47 new), full parallelism
```

> Everything is in memory and **development only**: fictional users, mock authentication.
> Never type real patient information into the dev chat.

---

## 0. What was built

| Area | Files |
|---|---|
| Deterministic timing tests | `tests/helpers/fake-time.ts`; Day 3 tests rewritten; `delay()` now uses the global `setTimeout` (`src/utils/async.ts`) |
| Chat domain | `src/modules/chat/`: `chat.entity.ts`, `chat.schemas.ts` (Zod DTOs), `chat.mapper.ts`, `chat.repository.ts` (interfaces + in-memory), `chat.service.ts` |
| Chat REST | `chat.controller.ts`, `chat.routes.ts` → `/api/v1/chat/...` |
| Chat realtime | `chat.realtime.ts` (handlers registered on the existing router), `chat.realtime.schemas.ts`, `chat-presence.ts` |
| One-time tickets | `src/modules/realtime/realtime-ticket.store.ts`, `realtime-ticket.routes.ts` → `POST /api/v1/realtime/tickets` |
| Channel authorization | `src/modules/realtime/channel-authorization.ts` (the generic `subscribe` is now checked) |
| Composition | `src/realtime-router.ts` (core + chat handlers), new entries in `src/dependencies.ts` |
| Dev browser client | `public/dev-chat/` (HTML + CSS + JS), served by `src/modules/dev-chat/dev-chat.routes.ts` at `/dev/chat/` (development only) |
| Docs | OpenAPI now documents the chat and ticket endpoints |
| Tests | `tests/api/chat.test.ts` (15), `chat-realtime.test.ts` (17), `chat-logging.test.ts` (1), `tests/services/chat-units.test.ts` (11), `tests/helpers/realtime-server.ts`; +3 in the converted Day 3 files |

**No new dependencies.**

---

## 1. Part 0: flaky timing tests made deterministic

### 1.1 Why they were flaky

The Day 3 tests measured **real milliseconds**: "two 40 ms tasks in parallel take less
than 80 ms". `npm test` runs test files in parallel processes, and each one compiles
TypeScript at startup. When the CPU is busy, a 40 ms timer can fire after 90 ms. The
code was right; the *measurement* was noisy. Day 5 worked around it with
`--test-concurrency=2`, which made the whole suite slower and only made failures rarer.

### 1.2 The fix: fake time

Node's test runner can **mock timers**. With `mock.timers.enable({ apis: ["setTimeout", "Date"] })`,
`setTimeout` and `Date.now()` follow a virtual clock that only moves when the test says so.
Our helper `withFakeTime` adds two things:

- `performance.now()` is mocked too (our stopwatch uses it), so measured durations
  come from the same virtual clock;
- `clock.run(promise)` moves time forward **1 ms at a time**, letting all promise callbacks
  run between steps, until the promise settles.

```ts
await withFakeTime(async (clock) => {
  const report = await clock.run(runInParallel(createTasks()));
  assert.equal(report.totalDurationMs, 120); // exactly the longest task, every time
});
```

```mermaid
sequenceDiagram
    participant T as Test
    participant C as Fake clock
    participant S as Code under test
    T->>S: start runInParallel()
    S->>C: setTimeout(120), setTimeout(80), setTimeout(40)
    loop until the promise settles
        T->>C: tick(1 ms)
        C-->>S: fire timers that are due
        T->>T: let promise callbacks run
    end
    S-->>T: report (totalDurationMs = 120)
```

One code change was needed. `delay()` imported `setTimeout` from `node:timers/promises`,
which mock timers **do not** control. It now wraps the global `setTimeout` (same behavior:
it rejects with an `AbortError` and clears its timer when the signal aborts).

### 1.3 Stronger, not weaker

Fake time makes durations **exact**, so the assertions got stricter:

| Before (real time) | After (fake time) |
|---|---|
| sequential ≥ 235 ms and < 360 ms | sequential **=== 240**, timeline `[0,120] [120,200] [200,240]` |
| parallel < 160 ms, < 0.75 × sequential | parallel **=== 120**, all three start at 0 |
| limited: each task < 80 ms, last start ≥ 75 | every task **=== 40 ms**, starts `[0,0,40,40,80,80]` |
| cancelled turn < 160 ms | cancelled turn **=== 100 ms** (the abort time) |
| TTS #1 ≥ LLM start + 75 | TTS #1 starts **exactly** at LLM start + 80 |
| — | first audio: sequential 300, concurrent 260, streaming 180 (exact) |

A small set of **real-timing smoke tests** stays, clearly named, because fake timers can't
simulate them: blocking the event loop (`Blocking the event loop (real timing smoke)`,
now with a 150 ms block and a 75 ms margin), the diagnostics HTTP speedup (`(real timing smoke)`,
~160 ms slack) and `AbortSignal.timeout` (asserts only *that* it cancels, not *when*).

### 1.4 Proof: 10 runs in a row, full parallelism

`--test-concurrency=2` is gone. `npm test` ran 10 times in a row after the fix (170 tests at
that point):

| Run | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |
|---|---|---|---|---|---|---|---|---|---|---|
| Passed | 170/170 | 170/170 | 170/170 | 170/170 | 170/170 | 170/170 | 170/170 | 170/170 | 170/170 | 170/170 |
| Duration (s) | 8.3 | 5.9 | 7.7 | 8.4 | 7.0 | 6.7 | 7.6 | 6.9 | 6.4 | 7.0 |

And again at the end of the day, with all 214 tests (including the new real-server chat tests):

| Run | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |
|---|---|---|---|---|---|---|---|---|---|---|
| Passed | 214/214 | 214/214 | 214/214 | 214/214 | 214/214 | 214/214 | 214/214 | 214/214 | 214/214 | 214/214 |
| Duration (s) | 5.9 | 5.4 | 5.3 | 5.6 | 5.5 | 5.5 | 5.6 | 5.6 | 5.6 | 5.6 |

---

## 2. Architecture

```mermaid
flowchart LR
    subgraph Browser["Browser (dev chat) / mobile app"]
        UI[UI]
    end

    subgraph Server["voice-service (one Node process, one port)"]
        direction TB
        subgraph HTTP["Express /api/v1"]
            CR[chat.routes] --> CC[chat.controller]
            TR[realtime/tickets]
        end
        subgraph WS["WebSocket /ws/v1/realtime"]
            UP[upgrade checks<br/>origin · capacity · ticket/headers] --> RT[MessageRouter]
            RT --> CH[chat handlers<br/>join · leave · send · typing]
            RT --> CORE[core handlers<br/>ping · echo · subscribe · audio]
        end
        CC --> SVC[ChatService<br/>membership · idempotency · history]
        CH --> SVC
        CH --> PR[PresenceTracker]
        CH --> CM[ConnectionManager<br/>channels · fan-out]
        CH --> RL[RateLimitStore<br/>per user]
        TR --> TS[RealtimeTicketStore]
        UP --> TS
        SVC --> RR[(ChatRoomRepository)]
        SVC --> MR[(ChatMessageRepository)]
    end

    UI -- "REST: rooms, history, ticket" --> HTTP
    UI -- "WebSocket: live events" --> WS
```

- **REST** does what is naturally request/response: create rooms, list them, add members,
  page through history, get a ticket.
- **WebSocket** does what must be pushed: new messages, acks, typing, presence.
- **ChatService** holds the business rules and is shared by both, so a rule like "only members
  can read a room" is written once.
- Every store sits behind an interface and is created in `dependencies.ts`. The SQL Server and
  Redis versions will replace them there and nowhere else.

---

## 3. The chat domain

Same pattern as doctors: **entity** (how it is stored) → **mapper** (explicit field copy) →
**DTO** (what clients see), with Zod schemas as the single source of truth.

```ts
interface ChatRoomEntity    { id; name; type: "direct" | "group"; memberIds: string[]; createdBy; createdAt }
interface ChatMessageEntity { id; roomId; senderId; clientMessageId; sequence; text; createdAt }
```

Rules:

- **Text** is trimmed and must be 1–2000 characters. It may contain health information, so it
  is **never logged**: logs carry IDs only (`roomId`, `messageId`, `sequence`, `senderId`).
- A **direct** room has exactly two members and is unique per pair (a second one → 409 with the
  existing `roomId`). A **group** room has up to 50 members.
- Only **members** can see a room, its messages, or join its channel.

---

## 4. REST endpoints

| Method | Path | Who | Result |
|---|---|---|---|
| `POST` | `/api/v1/chat/rooms` | any role | 201 + `Location`; the creator becomes a member |
| `GET` | `/api/v1/chat/rooms?page=&pageSize=` | any role | 200, the caller's rooms only, newest first |
| `GET` | `/api/v1/chat/rooms/:id` | members | 200 |
| `POST` | `/api/v1/chat/rooms/:id/members` | members of a group room, or admin | 200 with the updated room |
| `GET` | `/api/v1/chat/rooms/:id/messages` | members | 200, cursor-based history |
| `POST` | `/api/v1/realtime/tickets` | any role | 201, one-time WebSocket ticket |

### 4.1 No existence leak (the Day 4 rule again)

A non-member asking for a room gets **403 "You are not a member of this chat room"**, the same
answer whether the room exists or not. Otherwise "403 vs 404" would let anyone probe which room
IDs exist. Admins may manage membership, so for them a missing room is a 404, but admins still
**cannot read** messages of rooms they aren't in.

### 4.2 Cursor-based history

Page numbers break for a chat: new messages arrive while you page, so "page 2" shifts. Instead we
page by **sequence number** (section 6):

```text
GET .../messages?limit=10                    → the newest 10      nextCursor { beforeSequence: 16 }
GET .../messages?limit=10&beforeSequence=16  → the 10 before that nextCursor { beforeSequence: 6 }
GET .../messages?afterSequence=25            → everything newer than 25 (catching up)
```

Items are **always oldest first**. The server fetches `limit + 1` rows to know if there is
another page (`hasMore`) without a `COUNT(*)`. Using both cursors at once, or `limit > 100`, is a
422.

---

## 5. One-time tickets for browser WebSockets

### 5.1 The problem

Browsers can't set headers on a WebSocket (`new WebSocket(url)` has no headers option). So the
credential has to go in the **URL**. Normally a token in a URL is dangerous, because URLs leak:

- server and proxy **access logs** record full URLs,
- browser **history** and bookmarks keep them,
- the **Referer** header can send them to other sites,
- crash reporters, analytics and screenshots capture them.

A session token or JWT leaked this way works for hours.

### 5.2 The accepted pattern: short-lived, single-use tickets

```mermaid
sequenceDiagram
    participant B as Browser
    participant API as POST /api/v1/realtime/tickets
    participant TS as Ticket store
    participant WS as WebSocket upgrade

    B->>API: normal authenticated request (headers / later: JWT)
    API->>TS: issue(user, ttl = 30 s)
    TS-->>API: rt_<256 random bits> (only its SHA-256 hash is stored)
    API-->>B: 201 { ticket, expiresAt, websocketPath } + Cache-Control: no-store
    B->>WS: GET /ws/v1/realtime?ticket=rt_... (Upgrade)
    WS->>WS: path · shutdown · Origin · capacity checks
    WS->>TS: consume(ticket): delete + return user
    alt unknown, expired or already used
        WS-->>B: HTTP 401 (no WebSocket created)
    else valid
        WS-->>B: 101 Switching Protocols → welcome { user }
    end
```

Why this is acceptable even though the ticket is in the URL:

| Property | Why it matters |
|---|---|
| **Random** (256 bits, `crypto.randomBytes`) | can't be guessed |
| **Short TTL** (`REALTIME_TICKET_TTL_MS`, default 30 s) | a copy from a log is almost always expired |
| **Single use** (deleted on the first upgrade) | a leaked copy is usually already used |
| **Bound to one user** | a ticket presented together with a *different* identity is rejected (and burned) |
| **Hashed at rest** | a memory dump or debug print contains no usable ticket |
| **Never logged** | the upgrade log has no URL; `ticket` fields are redacted by the logger |
| **`Cache-Control: no-store`** | no browser or proxy keeps the response |

The store is an interface (`RealtimeTicketStore`). With several servers it becomes Redis
(`SET ... EX 30` to issue, `GETDEL` to consume atomically).

### 5.3 Same-origin pages

The Day 5 Origin check allowed only `CORS_ORIGIN`. The dev chat page is served **by this
server**, so its `Origin` (`http://localhost:3000`) wasn't in the list. A page from the same host
isn't cross-site, so the check now also accepts an Origin whose host equals the request's `Host`.
A page on `evil.example` still sends `Origin: https://evil.example` and is rejected with 403.

---

## 6. Sequence numbers and resume

Every message gets a **per-room sequence**: 1, 2, 3, ... assigned by the server when it stores
the message. Clocks can disagree and networks reorder, but sequences give **every client the
same order**.

```mermaid
sequenceDiagram
    participant A as alice
    participant S as Server
    participant B as bob

    A->>S: chat.send (seq 1..3 stored)
    S-->>B: chat.message #1, #2, #3
    Note over B: network drops (bob remembers lastSequence = 3)
    A->>S: chat.send → #4, #5, #6
    Note over B: reconnects (new ticket)
    B->>S: chat.join { roomId, lastSequence: 3 }
    S-->>B: chat.joined { resume: { status: "replayed", count: 3 } }
    S-->>B: chat.message #4, #5, #6 (replay: true, in order)
```

- **Bounded**: at most 100 missed messages are replayed over the socket. If more were missed,
  `chat.joined` says `{ status: "too_many", afterSequence, historyPath }` and the client pages
  REST history instead. A huge burst never floods a just-reconnected (often mobile) client.
- **Gap detection**: live `chat.message` events are *droppable* under backpressure (Day 5). A client
  that receives #9 after #7 knows #8 is missing and fetches `?afterSequence=7`.
- **Dedupe by sequence**: keep messages in a map keyed by `sequence`; a message that arrives twice
  (live and replayed) collapses into one.

In the in-memory repository, "check the idempotency key, take the next sequence, insert" happens in
one block with no `await`, so two concurrent sends can't get the same number. In SQL Server this
becomes one transaction (increment the room's counter + insert), plus a UNIQUE index.

---

## 7. Idempotent sends (client and server)

Networks fail **after** the server stored a message but **before** the client got the ack. The
client can't know, so it retries. Without protection: duplicate messages.

**Client side**: every message gets a `clientMessageId` (a UUID) when the user presses Send. It
waits in an **outbox** until `chat.ack` arrives. On reconnect, everything still in the outbox is
re-sent **with the same `clientMessageId`**.

**Server side**: `(roomId, senderId, clientMessageId)` is unique.

```mermaid
flowchart TD
    S[chat.send] --> M{member?}
    M -- no --> F[error 403]
    M -- yes --> E{already stored with this clientMessageId?}
    E -- yes --> D[chat.ack duplicate: true<br/>same messageId + sequence<br/>no broadcast, not rate limited]
    E -- no --> R{per-user rate limit OK?}
    R -- no --> L[error 429 + retryAfterMs<br/>nothing stored]
    R -- yes --> ST[store: next sequence] --> A[chat.ack to the sender] --> FO[chat.message to the room]
```

The key is per **sender**, so it also works across connections: a retry from a new connection after
a reconnect still returns the original message.

---

## 8. Fan-out and presence

### 8.1 Fan-out

Joining a room subscribes the connection to the channel `chat.room.<roomId>`. A stored message is
serialized **once** and sent to every subscribed connection: all members, **all their devices**
(the sender's other tabs too). The sending connection also gets a `chat.ack` first, so it can mark
its outbox entry as delivered.

### 8.2 Presence with multiple connections

A user is **online while at least one** of their chat connections is open (phone + laptop + second
tab). Only two transitions matter:

```mermaid
stateDiagram-v2
    [*] --> Offline
    Offline --> Online: first connection joins a room (0 → 1)<br/>presence.update online
    Online --> Online: more connections (2, 3, ...)<br/>no update
    Online --> Online: one of several closes<br/>no update
    Online --> Offline: last connection closes (1 → 0)<br/>presence.update offline
```

`presence.update` goes **only to people who share a room** with the user. Telling everyone who is
online would leak who uses the service (and, in healthcare, who is a patient).

### 8.3 Typing indicators

`chat.typing { roomId }` is broadcast to the room's **other users** (never echoed to the typer's own
tabs), at most **once per 2 s per user per room**. Extra ones are dropped silently. Typing is
**never stored**: only the time of the last broadcast is kept, to throttle.

### 8.4 Per-user rate limit

Day 5 limits messages **per connection**. A user with five tabs would get five times the budget. Now
`chat.send` also goes through the **same fixed-window `RateLimitStore`** the HTTP limiter uses, keyed
by user (`realtime:user:<id>`) with the realtime limit settings, so all of a user's connections share
one budget. A rejected send gets an `error` (`TOO_MANY_REQUESTS`, `retryAfterMs`, `clientMessageId`),
is **not stored**, and can be retried later with the same `clientMessageId`.

---

## 9. The WebSocket protocol, extended

Chat types are **registered on the existing `MessageRouter`** with `router.on(schema, handler)`. The
router, the connection class and the server's message loop didn't change.

| Direction | Type | Payload |
|---|---|---|
| → server | `chat.join` | `{ roomId, lastSequence? }` |
| → server | `chat.leave` | `{ roomId }` |
| → server | `chat.send` | `{ roomId, clientMessageId, text }` |
| → server | `chat.typing` | `{ roomId }` (must have joined) |
| ← client | `chat.joined` | `{ roomId, name, lastSequence, members: [{ userId, online }], resume }` |
| ← client | `chat.left` | `{ roomId }` |
| ← client | `chat.message` | message DTO (+ `replay: true` when resumed) |
| ← client | `chat.ack` | `{ roomId, clientMessageId, messageId, sequence, duplicate }` |
| ← client | `chat.typing` | `{ roomId, userId }` |
| ← client | `presence.update` | `{ userId, status: "online" \| "offline", at }` |
| ← client | `error` | `{ code, message, details? }`, with the request's `id` |

Example:

```json
→ { "type": "chat.send", "id": "req-7", "payload": { "roomId": "3f2a...", "clientMessageId": "b1c4...", "text": "See you at 3pm" } }
← { "type": "chat.ack", "id": "req-7", "payload": { "roomId": "3f2a...", "clientMessageId": "b1c4...", "messageId": "9e0d...", "sequence": 12, "duplicate": false } }
← { "type": "chat.message", "payload": { "id": "9e0d...", "roomId": "3f2a...", "senderId": "patient-1", "sequence": 12, "text": "See you at 3pm", ... } }
```

### 9.1 Closing the Day 5 channel gap

On Day 5, `subscribe` accepted **any** channel name: anyone could listen to anything. Now every
`subscribe` goes through a `ChannelAuthorizer`:

- `chat.*` and `presence.*` are **reserved**: only `chat.join` (which checks membership) gets you in;
- free-form demo channels (`calls`, `alerts`) work **only outside production**;
- the default router with no authorizer **denies everything** (secure by default).

---

## 10. Try it: two browser tabs

1. `npm run dev`
2. Open **http://localhost:3000/dev/chat/** in two tabs (or two browsers).
3. Tab 1: user **patient-1** → **Connect**. Create a room: name "Knee follow-up", type `group`,
   members `doctor-1` → **Create**. The room opens.
4. Tab 2: user **doctor-1** → **Connect** → **Refresh my rooms** → click the room.
   Tab 1 shows doctor-1's dot turn green (presence).
5. Type in one tab: the other shows "… is typing".
6. Send messages both ways. The protocol log (right) shows `chat.send` → `chat.ack` → `chat.message`.
7. **Resume**: in tab 2 click **Simulate disconnect** (tab 1 sees doctor-1 go offline). Send a few
   messages from tab 1. In tab 2 click **Connect**: it gets a fresh ticket, re-joins with its
   `lastSequence`, and the missed messages appear marked "(resumed)".
8. **Offline send**: disconnect tab 2, type a message there (shown faded, "sending…"), reconnect: it is
   re-sent with the same `clientMessageId` and appears once.

The page is plain HTML + one external script, so the default Helmet CSP (`script-src 'self'`) is
untouched. All text is rendered with `textContent`, so a message containing `<script>` is shown as
text, never executed. `/dev/chat` doesn't exist in production (tested).

---

## 11. Why this design maps to live call transcripts

| Chat today | Live call transcript (coming weeks) |
|---|---|
| room | one phone call |
| members | agent dashboard users allowed to watch that call |
| `chat.message` with per-room `sequence` | transcript segment (caller / AI) with per-call `sequence` |
| sender = a user | sender = speech-to-text or the LLM |
| resume with `lastSequence` | a supervisor's dashboard reconnects mid-call without losing lines |
| `clientMessageId` idempotency | provider retries (Deepgram/Twilio) don't duplicate segments |
| typing indicator | "caller is speaking…" / partial transcripts (ephemeral, never stored) |
| presence | which staff are watching / available to take over the call |
| membership check on join | only authorized staff can see a call's PHI |

The hard problems (ordering, exactly-once *effect*, reconnecting, authorization per stream, not
logging PHI) are already solved and tested; only the producer of the messages changes.

---

## 12. Security checklist

- One-time, 30 s, single-use, user-bound tickets; hashed at rest; never logged; `no-store`.
- WebSocket Origin check: CORS list or same host; everything else 403 **before** the upgrade.
- Membership checked on every join, send and history read; same 403 for "missing" and "forbidden".
- Generic `subscribe` can't reach chat/presence channels; demo channels are dev-only.
- Message text never logged (a test captures **all** debug output of a full flow and checks it).
- Text rendered with `textContent` in the dev client (no XSS).
- Per-connection **and** per-user rate limits; typing throttled; resume bounded.
- `/dev/chat` and mock auth don't exist in production (tested).

---

## 13. Tests

| File | Covers |
|---|---|
| `tests/api/chat.test.ts` | room creation, direct-room rules, validation, pagination, 403 without existence leak, add members, cursor paging both directions, ticket endpoint, `/dev/chat` (no inline script, CSP intact), production restrictions |
| `tests/api/chat-realtime.test.ts` | tickets (success, reuse, expiry with an injected clock, wrong user, garbage, same-origin), non-members can't join/send/type, `subscribe` can't reach chat channels, fan-out to all connections + ack, idempotent resend, resume exactly the missed messages + "too many", typing throttle (injected clock), presence with multiple connections, per-user rate limit |
| `tests/api/chat-logging.test.ts` | full flow at LOG_LEVEL=debug: logs contain neither message text nor tickets |
| `tests/services/chat-units.test.ts` | sequences under concurrency, idempotency, ticket store expiry/single use, presence tracker, channel authorizer, redaction |

The realtime tests never `sleep`. To prove "nothing else arrived", they send a **barrier**
message: each socket delivers in order, so anything sent to a receiver earlier is already in its
inbox when the barrier arrives.

---

## 14. Limitations (honest list)

- Everything is **in memory** and **per instance**: rooms, messages, tickets, presence, typing
  throttle, rate-limit counters. A restart loses them; two instances don't share them.
- Fan-out is local. With several instances, publishing needs a shared bus (Redis pub/sub).
- Members can be added but not removed; rooms can't be renamed or deleted.
- Mock authentication only; real JWTs come later (the ticket flow stays the same).
- Message text is stored in plain text in memory; production would encrypt at rest and define
  retention.
- No read receipts, attachments or message editing.

---

## 15. Interview questions

**1. Why not authenticate the WebSocket with a JWT in the query string?**
URLs end up in access logs, proxy logs, browser history and Referer headers. A JWT there is a
long-lived credential copied into many places. A one-time ticket that expires in 30 s and is deleted
on first use is worthless by the time anyone reads those logs.

**2. How do you guarantee message order across clients?**
The server assigns a per-room sequence number when it stores the message, atomically. Clients sort and
dedupe by sequence, never by timestamps (clocks differ, networks reorder).

**3. A client sends a message, the connection drops before the ack. What happens?**
The message sits in the client's outbox. After reconnecting, the client re-sends it with the same
`clientMessageId`. The server finds the stored message by `(room, sender, clientMessageId)` and returns
the original ack (`duplicate: true`) without storing or broadcasting again.

**4. How does a reconnecting client catch up?**
It sends `chat.join` with the last sequence it has. The server replays newer messages in order. If more
than a bound (100) were missed, it tells the client to use REST history (`afterSequence`) instead of
flooding the socket.

**5. A user has three tabs open. When are they "offline"?**
Only when the last connection closes. Presence counts connections per user; only the 0 → 1 and 1 → 0
transitions are broadcast, and only to users who share a room with them.

**6. Why return 403 instead of 404 for a room you're not in?**
If missing rooms returned 404 and existing ones 403, anyone could discover which room IDs exist. The
same 403 for both reveals nothing.

**7. Why are live chat messages "droppable" for slow clients, but replays aren't?**
A slow client must not make the server buffer unbounded data (backpressure). Dropping a live message is
safe because sequence numbers let the client detect the gap and fetch it. Replays are an explicit
request from a client that is catching up, so they're sent reliably.

**8. How would this scale to several server instances?**
Replace each in-memory store behind its interface: SQL Server for rooms/messages (sequence via a
transaction, UNIQUE index for idempotency), Redis for tickets (`GETDEL`), presence, rate limits and typing
throttles, and Redis pub/sub so a message stored on instance A reaches subscribers connected to instance
B. Handlers and protocol stay the same.
