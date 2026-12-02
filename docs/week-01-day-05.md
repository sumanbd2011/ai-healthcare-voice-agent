# Week 1 · Day 5: WebSocket Real-Time Communication

A phone call is a **stream**: the caller's voice arrives as a new audio packet every
20 ms, and our reply has to flow back just as continuously. Request/response HTTP
can't do that. Later, **Twilio Media Streams** will open a **WebSocket** to this
server and send the caller's audio over it. Today we build that WebSocket
foundation: secure handshake, connection lifecycle, a typed message protocol,
heartbeats, backpressure, limits, and a simulated audio stream. Twilio itself is
not integrated yet.

```bash
npm run dev            # terminal 1: server with ws://localhost:3000/ws/v1/realtime
npm run examples:ws    # terminal 2: streams 50 simulated audio frames in real time
npm test               # 167 tests (135 from Days 1-4 + 32 new)
```

---

## 0. What was built

| Area | Files |
|---|---|
| WebSocket server | `src/modules/realtime/realtime.server.ts`: upgrade checks, lifecycle, heartbeat, shutdown |
| Session registry | `connection-manager.ts` (connections + channels), `realtime-connection.ts` (one session: counters, rate limit, backpressure) |
| Protocol | `realtime.schemas.ts` (Zod), `message-router.ts` (type → handler), `realtime-handlers.ts` (default handlers) |
| Audio simulation | `audio-stream-tracker.ts`: sequence gaps/duplicates/late frames, frames per second, jitter |
| Diagnostics (dev only) | `realtime.diagnostics.routes.ts`: `GET /api/v1/diagnostics/realtime`, `POST .../broadcast` |
| Example client | `src/examples/realtime/ws-client.example.ts` (`npm run examples:ws`) |
| Wiring | `ConnectionManager` in `src/dependencies.ts`; `createRealtimeServer()` attached in `src/server.ts` |
| Config | `REALTIME_*` settings (section 9) |
| Tests | `tests/api/realtime.test.ts` (22), `tests/services/realtime-units.test.ts` (10), `tests/helpers/ws-client.ts` |

One small refactor made this possible: auth providers now receive **only the request
headers** (`AuthRequest`) instead of an Express `Request`. A WebSocket upgrade is a
raw Node request, not an Express one, so HTTP routes and WebSockets now authenticate
through **exactly the same providers**.

---

## 1. HTTP vs WebSocket

| | HTTP (REST) | WebSocket |
|---|---|---|
| Who speaks first | Always the client | Either side, any time |
| Shape | One request → one response | Long-lived, two-way stream of messages |
| Overhead per message | Full headers (hundreds of bytes) | 2–14 bytes of frame header |
| Server can push? | No (only polling or SSE) | Yes |
| Good for | CRUD, webhooks, anything request-shaped | Live audio, chat, notifications, dashboards |

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    Note over C,S: HTTP: a new request for every update
    C->>S: GET /status
    S-->>C: 200 {nothing new}
    C->>S: GET /status
    S-->>C: 200 {nothing new}
    Note over C,S: WebSocket: one connection, messages both ways
    C->>S: (upgrade once)
    S-->>C: 101 Switching Protocols
    C->>S: audio frame
    C->>S: audio frame
    S-->>C: audio.ack
    S-->>C: channel.message (server push)
```

For a voice call, 50 audio frames per second as 50 HTTP requests would be absurd.
One WebSocket carries them all with almost no overhead.

---

## 2. The upgrade handshake

A WebSocket **starts as an HTTP request**. The client asks to "upgrade" the TCP
connection to the WebSocket protocol, and if the server agrees, the same connection
switches protocols. That's why one port (3000) serves both REST and WebSockets.

```mermaid
sequenceDiagram
    participant C as Client
    participant H as Node HTTP server
    participant R as realtime.server.ts
    participant W as ws library
    C->>H: GET /ws/v1/realtime<br/>Connection: Upgrade, Upgrade: websocket<br/>Sec-WebSocket-Key, Origin?, X-Dev-User-*
    H->>R: "upgrade" event (Express is NOT involved)
    R->>R: 1. path = /ws/v1/realtime? else 404
    R->>R: 2. shutting down? → 503
    R->>R: 3. Origin allowed (CORS list)? else 403
    R->>R: 4. capacity left? else 503 + Retry-After
    R->>R: 5. authProvider.authenticate(headers) → else 401
    R->>W: handleUpgrade()
    W-->>C: 101 Switching Protocols<br/>Sec-WebSocket-Accept
    R-->>C: {"type":"welcome", ...}
    Note over C,R: From here on: WebSocket frames, not HTTP
```

Key points:

- **Every check happens before the WebSocket exists.** A rejected client gets a normal
  HTTP error (`401`, `403`, `404`, `503`) with the same JSON error body as the REST API and
  an `X-Request-Id`. It never gets an open socket that is closed later.
- `Sec-WebSocket-Key` / `Sec-WebSocket-Accept` is a hash handshake that proves the server
  really speaks WebSocket. It is **not** authentication.
- We use `ws` in **`noServer` mode**: Node's HTTP server emits `upgrade`, and our code decides
  whether to hand the socket to `ws`. That is where path, origin, capacity and auth checks live.

### Why check the Origin header?

A browser automatically attaches cookies to WebSocket requests and **does not apply
CORS to WebSockets**. So a malicious page on `evil.example` could open a socket to
our server as the logged-in user (**Cross-Site WebSocket Hijacking**). Browsers always
send `Origin`, so we allow only our `CORS_ORIGIN` list. Non-browser clients (Twilio,
servers, our example client) send no `Origin`; authentication protects that path.

### Authentication

The upgrade request goes through the **same `AuthProvider`** as the HTTP routes:

- Development: mock headers `X-Dev-User-Id` / `X-Dev-User-Roles`.
- Production: `AUTH_MODE=disabled` → every upgrade gets `401` (fail closed), exactly like the REST routes.

Browsers cannot set custom headers on `new WebSocket(url)`. When JWT arrives, browser
clients will send the token in the `Sec-WebSocket-Protocol` header or exchange it for a
short-lived one-time ticket in the URL. Twilio will be authenticated by its
`X-Twilio-Signature` on the upgrade request (section 10).

---

## 3. Frames: text vs binary

After the handshake, data travels in **frames**. Each frame has a tiny header (opcode,
length, mask) and a payload.

| Opcode | Frame | Used for |
|---|---|---|
| `0x1` | Text (UTF-8) | Our JSON messages |
| `0x2` | Binary | Raw bytes (not accepted by our protocol yet) |
| `0x8` | Close | Close code + reason |
| `0x9` / `0xA` | Ping / Pong | Heartbeat (section 5) |

Our protocol is **JSON in text frames**, because Twilio Media Streams does the same: it
sends audio as **base64 inside JSON** text frames. Base64 makes audio ~33% bigger, but
a 160-byte frame becomes only ~216 characters, which is trivial. Binary frames are
answered with an `UNSUPPORTED_MEDIA_TYPE` error.

Two safety settings:

- `maxPayload` = `REALTIME_MAX_MESSAGE_BYTES` (64 KB): bigger messages are rejected by `ws`
  **before being buffered**, and the connection closes with **1009**.
- Compression (`permessage-deflate`) stays **off**: it costs CPU on every message and a
  tiny compressed message can expand into a huge one ("zip bomb").

---

## 4. Why `ws` and not Socket.IO?

| | `ws` | Socket.IO |
|---|---|---|
| Protocol | Plain RFC 6455 WebSocket | Its **own protocol** on top of WebSocket (with HTTP long-polling fallback) |
| Can Twilio connect to it? | ✅ Yes | ❌ No. Twilio speaks plain WebSocket, not the Socket.IO protocol |
| Extras | None (we build what we need) | Rooms, auto-reconnect, acknowledgements, broadcasting |
| Size / overhead | Small, fast, no dependencies | Larger; extra framing per message |
| Scaling | Any load balancer that supports upgrades | Needs sticky sessions for polling fallback + an adapter |

The deciding factor: **Twilio Media Streams connects with plain WebSocket**. A
Socket.IO server can't talk to it. `ws` is also the library most Node WebSocket
servers are built on, and it has zero dependencies. The features we need from
Socket.IO (rooms → our channels, heartbeats, typed messages) are a few hundred lines
that we understand completely.

---

## 5. Heartbeat: connections die silently

TCP only notices a dead peer when it **tries to send** and gets no answer, which can
take minutes, or never happens if we're only waiting to receive. Real causes:

- the caller's phone switches from Wi-Fi to 4G,
- a laptop goes to sleep,
- a NAT router or load balancer silently drops an idle connection (often after 60 s),
- a client process freezes.

Without a heartbeat, these "half-open" connections stay in our registry forever,
holding memory and a connection slot.

```mermaid
sequenceDiagram
    participant S as Server (every heartbeat interval)
    participant A as Healthy client
    participant B as Dead client
    S->>S: isAlive = false for everyone
    S->>A: ping
    S->>B: ping
    A-->>S: pong → isAlive = true
    Note over B: no answer
    S->>S: next interval: A alive ✔, B still false ✘
    S->>B: terminate() (no close handshake: it can't answer anyway)
```

- Interval: `REALTIME_HEARTBEAT_INTERVAL_MS` (default 30 s, below the common 60 s
  load-balancer idle timeout, so the pings also keep the connection from being cut).
- A client that misses a whole interval is detected within 1–2 intervals.
- Any message from the client also counts as "alive".
- Ping/pong are **protocol-level control frames**; browsers and `ws` answer pings automatically.

---

## 6. Backpressure: when a client is too slow

`socket.send()` never blocks. If the client (or its network) reads slower than we
write, unsent data piles up in memory, visible as **`socket.bufferedAmount`**. With
thousands of connections, one slow client per hundred could exhaust server memory.

Our policy (`RealtimeConnection.sendText`), with the threshold `REALTIME_MAX_BUFFERED_BYTES` (1 MB):

| Message kind | Below threshold | Above threshold |
|---|---|---|
| **Droppable** (`audio.ack`, `channel.message`) | sent | **skipped**, counted in `messagesDropped` |
| **Essential** (replies, errors, welcome) | sent | connection **closed with 1013** "Try again later" |

Why: stats and broadcasts are "latest value wins", so skipping one is harmless. A
reply the client is waiting for must not vanish silently; closing with 1013 tells a
well-behaved client to reconnect when it can keep up. A client that stops reading
entirely also stops answering pings, so the heartbeat eventually removes it.

For outgoing **audio** (later, our TTS reply to Twilio), dropping frames causes
audible glitches, so the plan there is to pace sending to real time (one 20 ms frame
per 20 ms) instead of dumping the whole reply at once.

---

## 7. Close codes

| Code | Name | When this server uses it |
|---|---|---|
| **1000** | Normal closure | Conversation finished (client or server) |
| **1001** | Going away | Server shutting down (graceful shutdown) |
| **1006** | Abnormal closure | *Never sent.* What a peer observes when the TCP connection drops without a close frame (e.g. after a heartbeat `terminate()`) |
| **1008** | Policy violation | 5 invalid messages, or flooding (more than 2× the message rate limit in one window) |
| **1009** | Message too big | Message larger than `REALTIME_MAX_MESSAGE_BYTES` |
| **1011** | Internal error | A message handler crashed unexpectedly |
| **1013** | Try again later | Client too slow (backpressure) |

Graceful shutdown (`SIGINT`/`SIGTERM` in `server.ts`): new upgrades get `503`, every client
receives **1001 "Server shutting down"**, we wait up to 5 s for the close handshakes
(clients that don't answer are terminated), *then* the HTTP server closes, all within
the existing 10 s shutdown timeout. Clients see a deliberate 1001 instead of a dropped
connection, so they know to reconnect (to another instance during a deploy).

---

## 8. Message protocol design

Every message in both directions is one JSON object:

```json
{ "type": "echo", "id": "msg-42", "payload": { "text": "hello" } }
```

- `type` picks the message kind (a Zod **discriminated union**).
- `id` (optional, client-chosen) is copied into the reply and any error, so the client can
  match responses to requests over a connection where messages interleave.
- `payload` holds the type-specific data, validated by that type's strict schema.

| Client → server | Payload | Reply |
|---|---|---|
| `ping` | `{ clientTime? }` | `pong { serverTime, clientTime }` |
| `echo` | `{ text }` (≤ 1000 chars) | `echo { text }` |
| `subscribe` | `{ channel }` | `subscribed { channel }` |
| `unsubscribe` | `{ channel }` | `unsubscribed { channel }` |
| `audio.simulated` | `{ sequence, chunk (base64) }` | `audio.ack { stats }` every 10 frames |

| Server → client | When |
|---|---|
| `welcome` | Right after connecting: connection ID, request ID, user, protocol version, limits, heartbeat interval |
| `pong`, `echo`, `subscribed`, `unsubscribed` | Replies |
| `channel.message` | Something was published to a channel you subscribed to |
| `audio.ack` | Audio stream statistics |
| `error` | `{ code, message, details? }` using the same error codes as the REST API |

(`subscribed`/`unsubscribed` were added beyond the original list so a client knows
when a subscription is active; without them, tests and clients would have to guess.)

### Errors don't kill the connection, at first

| Problem | Error code | Counts as violation? |
|---|---|---|
| Not JSON | `INVALID_JSON` | yes |
| No `type` / schema mismatch / unknown field | `VALIDATION_ERROR` (with `issues`) | yes |
| Unknown `type` | `BAD_REQUEST` (with `supportedTypes`) | yes |
| Binary frame | `UNSUPPORTED_MEDIA_TYPE` | yes |
| Rate limit exceeded | `TOO_MANY_REQUESTS` (once per window, message dropped) | no (flooding → 1008) |
| Handler crashed | `INTERNAL_SERVER_ERROR` | no (closes with 1011) |

After **5 violations** the connection closes with **1008**. One typo shouldn't
disconnect a phone call, but a broken or hostile client shouldn't be served forever.

### The router pattern

```ts
// realtime-handlers.ts: adding a message type = one schema + one handler
new MessageRouter()
  .on(pingMessageSchema, (message, { connection }) => connection.send({ type: "pong", ... }))
  .on(audioFrameMessageSchema, (message, { connection }) => { /* ... */ });
```

The core (`realtime.server.ts`) only knows "resolve the message, run its handler,
report errors". The router validates with the handler's own schema, so a handler
receives a fully typed, validated message. New message types (Twilio's `start`,
`media`, `stop`) never touch the core.

### Simulated audio and stream health

`audio.simulated` mimics a Twilio `media` event. `AudioStreamTracker` watches the
stream the way a voice server must:

| Metric | Meaning | Example |
|---|---|---|
| `gaps` / `missingFrames` | Sequence jumped ahead: frames lost | 2 → 4: frame 3 missing |
| `duplicates` | Same sequence twice | 4, 4 |
| `lateFrames` | An older frame arrived after a newer one (fills a gap) | 4 then 3 |
| `framesPerSecond` | Should be ~50 for 20 ms frames | 50.7 |
| `jitterMs` | How unevenly frames arrive (simplified RFC 3550) | 0 = perfectly even |

High jitter is why real voice systems use a **jitter buffer**: hold a few frames
(e.g. 60 ms) so playback stays smooth even when the network delivers in bursts.

---

## 9. Configuration

| Variable | Default | Meaning |
|---|---|---|
| `REALTIME_MAX_CONNECTIONS` | 100 | Connections per instance; more → `503` at upgrade |
| `REALTIME_MAX_MESSAGE_BYTES` | 65536 | Larger message → close 1009 |
| `REALTIME_RATE_LIMIT_MAX_MESSAGES` | 100 | Messages per window per connection (audio needs 50/s) |
| `REALTIME_RATE_LIMIT_WINDOW_MS` | 1000 | Rate-limit window |
| `REALTIME_HEARTBEAT_INTERVAL_MS` | 30000 | Ping interval |
| `REALTIME_MAX_BUFFERED_BYTES` | 1048576 | Backpressure threshold |

All are range-checked at startup like every other setting.

---

## 10. How Twilio Media Streams will plug in

When a call arrives, Twilio asks our webhook what to do; we answer with TwiML that
says "stream this call to our WebSocket":

```xml
<Response>
  <Connect>
    <Stream url="wss://api.example.com/ws/v1/twilio/media">
      <Parameter name="sessionToken" value="..." />
    </Stream>
  </Connect>
</Response>
```

```mermaid
sequenceDiagram
    participant Caller
    participant T as Twilio
    participant W as POST /webhooks/twilio (Day 4)
    participant WS as WebSocket /ws/v1/twilio/media
    participant AI as STT → LLM → TTS (Day 3 pipeline)
    Caller->>T: phone call
    T->>W: incoming call webhook (signed)
    W-->>T: TwiML <Connect><Stream url=wss://...>
    T->>WS: upgrade (X-Twilio-Signature, no Origin)
    WS-->>T: 101 Switching Protocols
    T->>WS: {"event":"connected"}
    T->>WS: {"event":"start", streamSid, callSid, mediaFormat: μ-law 8 kHz}
    loop every 20 ms
        T->>WS: {"event":"media", sequenceNumber, media.payload (base64)}
        WS->>AI: audio chunk
    end
    AI-->>WS: reply audio
    WS-->>T: {"event":"media", payload} + {"event":"mark"}
    T->>WS: {"event":"mark"} (playback reached the mark)
    Caller->>T: hangs up
    T->>WS: {"event":"stop"}
    WS-->>T: close 1000
```

What carries over unchanged from today:

| Today | With Twilio |
|---|---|
| `noServer` upgrade checks | Add path `/ws/v1/twilio/media`; authenticate with `X-Twilio-Signature` (validated against the **public `wss://` URL**, so `TRUST_PROXY_HOPS` must be right) instead of user headers; Twilio sends no `Origin` |
| `MessageRouter` | New schemas + handlers for `connected`, `start`, `media`, `mark`, `stop` (Twilio uses `event` instead of `type`, so a small adapter maps it) |
| `AudioStreamTracker` | Fed with Twilio's `sequenceNumber` (a string there) to detect loss/jitter per call |
| Heartbeat, limits, backpressure, close codes, graceful shutdown | Unchanged |
| `ConnectionManager` | One connection = one call (`callSid`); channels can notify dashboards about live calls |

Twilio requires **`wss://`** (TLS). Locally that means a tunnel such as ngrok; in the
cloud, the load balancer terminates TLS.

---

## 11. Scaling WebSockets across servers (conceptual)

A WebSocket is pinned to the server instance that accepted it, for its whole life.

```mermaid
flowchart LR
    C1[Caller A] --> LB[Load balancer<br/>supports Upgrade,<br/>long idle timeout]
    C2[Dashboard B] --> LB
    LB --> S1[Instance 1<br/>ConnectionManager]
    LB --> S2[Instance 2<br/>ConnectionManager]
    S1 <--> R[(Redis pub/sub<br/>channel messages)]
    S2 <--> R
```

1. **Sticky sessions** aren't needed for plain WebSocket (the connection itself stays on
   one instance). They are needed for Socket.IO's HTTP-polling fallback, or if
   reconnects must reach the instance that holds a session's in-memory state.
2. **Broadcasts need a shared bus.** Our `ConnectionManager.broadcast` reaches only local
   subscribers. With several instances, publish to Redis pub/sub; every instance
   delivers to its own subscribers.
3. **Shared state moves out of memory**: call/session state goes to Redis or SQL, so any
   instance can handle a reconnect.
4. **Capacity is per instance**: `REALTIME_MAX_CONNECTIONS` protects each instance;
   autoscale on connection count and CPU, not just requests per second.
5. **Deploys drain connections**: 1001 on shutdown, and clients reconnect with
   exponential backoff (randomized, so thousands don't reconnect at the same moment).
6. **Load-balancer idle timeouts** must be longer than the heartbeat interval.

---

## 12. Try it (Windows)

```powershell
# Terminal 1
npm run dev

# Terminal 2: the streaming example
npm run examples:ws
# or against another port:
npm run examples:ws -- ws://localhost:3101/ws/v1/realtime

# Live connections (dev only). PowerShell: use curl.exe, not curl
curl.exe http://localhost:3000/api/v1/diagnostics/realtime

# Publish to a channel (subscribers receive a channel.message)
curl.exe -X POST http://localhost:3000/api/v1/diagnostics/realtime/broadcast `
  -H "Content-Type: application/json" -d '{\"channel\":\"calls\",\"data\":{\"event\":\"demo\"}}'
```

Example output (real run, Windows 11):

```text
Connecting to ws://localhost:3101/ws/v1/realtime
    0 ms  welcome  connection=007be85b-9c74-482a-9585-fdae56390d4c protocol=v1
           limits: 100 msgs/1000 ms, 65536 bytes/msg, heartbeat 30000 ms
   17 ms  pong     round trip 15.4 ms
   17 ms  streaming 50 frames x 20 ms (real-time pace)...
  205 ms  ack      frames=10 last=9 fps=55.7 jitter=3 ms gaps=0 duplicates=0
  404 ms  ack      frames=20 last=19 fps=52.7 jitter=4.5 ms gaps=0 duplicates=0
  604 ms  ack      frames=30 last=29 fps=51.7 jitter=5.5 ms gaps=0 duplicates=0
  808 ms  ack      frames=40 last=39 fps=51 jitter=6.7 ms gaps=0 duplicates=0
 1010 ms  ack      frames=50 last=49 fps=50.7 jitter=7.4 ms gaps=0 duplicates=0

Sent 50 frames in 992 ms (ideal 980 ms)
Acks received: 5
Server saw: 50 frames, 8000 bytes, 50.7 fps, jitter 7.4 ms, missing 0, duplicates 0
Closed with code 1000 (1000 = normal closure)
```

The few ms of jitter even on localhost comes from **Windows timer granularity**
(`setTimeout` fires in ~1–15 ms steps), the same effect seen in the Day 3 tests.

For an interactive session you can use the third-party `wscat` tool (downloaded on first use):

```powershell
npx wscat -c ws://localhost:3000/ws/v1/realtime -H "X-Dev-User-Id: me" -H "X-Dev-User-Roles: patient"
> {"type":"ping","id":"1"}
> {"type":"subscribe","payload":{"channel":"calls"}}
> {"type":"oops"}
```

---

## 13. Tests

`tests/api/realtime.test.ts` starts the real app + WebSocket server on a random port and
uses real `ws` clients: welcome, ping/echo, origin 403, auth 401, unknown path 404, invalid
JSON, schema/unknown-type/binary errors, violations → 1008, oversized → 1009, rate limit +
flood → 1008, max connections → 503, heartbeat terminating a dead client (100 ms interval,
`autoPong: false`), channels, diagnostics without payloads, audio gaps/duplicates/late frames,
handler crash → 1011, graceful shutdown → 1001 + 503, production restrictions.
`tests/services/realtime-units.test.ts` covers jitter/fps math with a fake clock,
backpressure with a fake socket (hard to provoke reliably over a real loopback connection),
rate-limit decisions and the router.

`npm test` now runs test files with `--test-concurrency=2`. The Day 3 timing tests
measure real timers. With more test processes starting in parallel (each compiling
TypeScript), the CPU contention delayed their timers past the tolerance. Limiting
parallelism keeps them reliable without loosening their assertions.

---

## 14. Interview questions

**1. How does a WebSocket connection start?**
As an HTTP/1.1 `GET` with `Connection: Upgrade`, `Upgrade: websocket` and a random
`Sec-WebSocket-Key`. If the server agrees, it answers `101 Switching Protocols` with
`Sec-WebSocket-Accept` (a hash of the key), and the same TCP connection then carries
WebSocket frames. All authentication and validation should happen *before* the 101.

**2. TCP already detects broken connections. Why do we need a heartbeat?**
TCP only notices a dead peer when it sends data and gets no acknowledgement, which can
take many minutes. A server that mostly *receives* may never notice. NATs and load
balancers also drop idle connections silently. Periodic ping/pong detects dead peers
quickly and keeps idle connections alive through middleboxes.

**3. What is backpressure in a WebSocket server and how do you handle it?**
The server producing data faster than a client consumes it; unsent bytes accumulate
in `bufferedAmount`. Handle it by checking `bufferedAmount` before sending, dropping
non-essential messages, closing (1013) clients that can't keep up with essential
traffic, pacing streams to real time, and relying on heartbeats for frozen clients.

**4. When would you choose `ws` over Socket.IO?**
When you need plain RFC 6455 interoperability (Twilio, IoT devices, other languages),
minimal overhead, or full control. Socket.IO adds rooms, reconnection and fallbacks
but uses its own protocol, so standard WebSocket clients can't talk to it.

**5. How do you authenticate WebSocket connections, given browsers can't set headers?**
Authenticate during the upgrade: cookies (+ strict Origin checking against CSWSH), a
token in `Sec-WebSocket-Protocol`, or a short-lived single-use ticket obtained over
authenticated HTTP and passed in the URL. Avoid long-lived tokens in URLs (they end
up in logs). Server-to-server clients can use headers or signatures.

**6. How do you scale WebSockets horizontally?**
Load balancer with upgrade support and idle timeouts above the heartbeat interval;
per-instance connection limits; a pub/sub bus (Redis) for cross-instance broadcasts;
external session state; graceful draining with 1001 and client reconnect with jittered
exponential backoff. Sticky sessions only if a fallback transport or in-memory session requires it.

**7. What's the difference between close codes 1000, 1001, 1006, 1008 and 1011?**
1000 normal, 1001 going away (shutdown/navigation), 1006 abnormal: no close frame
received (never sent on the wire), 1008 policy violation, 1011 unexpected server
error. Meaningful codes let clients decide whether to reconnect and how fast.

**8. Why does Twilio send audio as base64 in JSON text frames instead of binary frames?**
One uniform JSON message format carries control events (`start`, `mark`, `stop`) and
audio together, with metadata (sequence number, timestamp, track) next to each chunk.
The ~33% base64 overhead is negligible at 160 bytes per 20 ms. The cost is
encoding/decoding CPU, which is small compared with speech processing.

---

## 15. Limitations (next steps)

- `ConnectionManager` is in memory: broadcasts reach only this instance (Redis pub/sub later).
- Any authenticated user may subscribe to any channel; per-channel authorization comes with real channels.
- Browser clients can't use the dev mock headers; JWT via subprotocol/ticket comes with real auth.
- Binary frames are rejected; Twilio integration needs a `/ws/v1/twilio/media` path, signature validation and an event adapter.
- The message rate limiter is a per-connection fixed window (bursts up to 2× at window edges).
