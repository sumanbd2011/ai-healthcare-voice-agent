# Week 1 Summary: the voice-service foundation

Week 1 built everything **around** the AI: a production-style TypeScript backend with a clean
architecture, safe configuration, consistent errors, async patterns for a voice pipeline, a secure
REST API, signed webhooks, a WebSocket layer, and a real-time chat that proves the streaming
patterns end to end. No AI, telephony or database is integrated yet; those arrive in the next weeks
and plug into the interfaces built here.

---

## What was built, day by day

| Day | Built | Key concepts | Tests (total) |
|---|---|---|---|
| **1** | Express 5 + TypeScript (strict, ESM) skeleton, server entry, env config | ES modules with `.js` specifiers, strict compiler flags, `tsx` for development | – (no suite yet) |
| **2** | Validated config, `AppError` + error middleware, standard API responses, health/info, logger | fail-fast config (`EnvReader`), operational vs programmer errors, one response envelope, structured logs with redaction | – |
| **3** | Async lab: event loop, sequential vs parallel, concurrency limiter, timeouts/cancellation, simulated voice pipeline, dev diagnostics | event-loop phases, `Promise.all/allSettled/race/any`, `AbortSignal`, deadlines, streaming vs waiting (time to first audio) | 66 |
| **4** | Doctors CRUD (Zod, DTOs, pagination), mock auth + RBAC, rate limiting, request IDs, signed idempotent webhooks, OpenAPI docs | entity/DTO/mapper, validation at the edge, 401 vs 403 and no existence leaks, HMAC + timestamps, idempotency keys, composition root | 135 |
| **5** | WebSocket foundation (`ws`): secure upgrade, typed protocol + router, heartbeat, backpressure, limits, close codes, simulated audio | reject at the upgrade (never accept-then-close), message router, ping/pong, `bufferedAmount`, droppable vs essential messages | 167 |
| **6** | Deterministic timing tests; secure real-time chat: rooms, history, one-time tickets, join/send/typing/presence, resume, dev browser client | mock timers, per-room sequence numbers, idempotent sends, resume with bounded replay, presence across connections, channel authorization | **214** |

All 214 tests run in about 5–6 seconds at full parallelism, and passed 10 runs out of 10 in a row.

---

## Architecture at the end of Week 1

```mermaid
flowchart TB
    subgraph Clients
        BR[Browser / dev chat]
        APP[Mobile or web app]
        SYS[Partner systems]
    end

    subgraph VS["voice-service (one Node.js process, one port)"]
        direction TB
        MW["Middleware: request ID → Helmet → CORS → logger → rate limit → body parsing"]
        subgraph REST["REST /api/v1"]
            SYS_R[health · info]
            DOC_R[doctors]
            CHAT_R[chat rooms · history]
            TICK_R[realtime tickets]
            WH_R[webhooks: raw body + HMAC]
            DEV_R["docs · diagnostics · /dev/chat (dev only)"]
        end
        subgraph RT["WebSocket /ws/v1/realtime"]
            UPG[upgrade checks: path · origin · capacity · ticket/headers]
            ROUTER[MessageRouter]
            CORE_H[core: ping · echo · subscribe · audio.simulated]
            CHAT_H[chat: join · leave · send · typing]
        end
        subgraph SERVICES[Services]
            DS[DoctorService]
            CS[ChatService]
            WS_S[WebhookService]
            AUTH[AuthProvider: mock / disabled]
        end
        subgraph STORES["Stores (in memory, behind interfaces)"]
            ST1[(doctors)]
            ST2[(chat rooms + messages)]
            ST3[(idempotency keys)]
            ST4[(rate-limit windows)]
            ST5[(tickets)]
            ST6[(connections · presence)]
        end
    end

    BR & APP --> MW --> REST
    BR & APP --> UPG --> ROUTER --> CORE_H & CHAT_H
    SYS --> WH_R
    DOC_R --> DS --> ST1
    CHAT_R --> CS --> ST2
    CHAT_H --> CS
    WH_R --> WS_S --> ST3
    MW --> ST4
    TICK_R --> ST5
    UPG --> ST5
    UPG --> AUTH
    CHAT_H --> ST6
```

**Composition root**: `src/dependencies.ts` creates every store and provider; `src/realtime-router.ts`
assembles the WebSocket message handlers. Tests and future database work swap implementations there
only.

---

## Key ideas worth remembering

1. **Validate at the edge, trust inside.** Zod schemas validate every request and WebSocket message;
   services receive typed DTOs.
2. **Entities never leave the service layer.** Mappers copy fields explicitly, so new internal columns
   can't leak.
3. **Fail closed.** Production refuses mock auth, insecure CORS origins and the dev webhook secret; the
   default auth provider authenticates nobody; the default channel authorizer allows nothing.
4. **Never log PHI or secrets.** Logs carry IDs; a redaction safety net hides secret-looking keys; tests
   capture real log output to prove it.
5. **Idempotency everywhere a retry can happen**: webhooks (`provider:eventId`), chat sends
   (`room + sender + clientMessageId`).
6. **Order with sequence numbers, not clocks**, and make every stream resumable.
7. **Backpressure is a feature**: drop what can be recovered (live events), never drop what can't.
8. **Tests control time** instead of waiting for it.

---

## Known limitations

- **In-memory, single-instance state.** Restarting loses data; two instances don't share it.
- **Mock authentication** only (JWT provider still to come). Tickets already isolate the WebSocket from
  the auth mechanism.
- **Rate limiting behind proxies** needs `TRUST_PROXY_HOPS` set correctly (ngrok / cloud load balancers).
- **WebSocket fan-out is local**; multiple instances need Redis pub/sub.
- **Twilio not integrated**: no `/ws/v1/twilio/media`, no `X-Twilio-Signature` validation, no
  form-encoded webhooks yet.
- Chat: members can't be removed; no editing, read receipts or attachments; message text is not
  encrypted at rest; no retention policy.
- Simulated providers stand in for speech-to-text, LLM and text-to-speech.

---

## In-memory stores the SQL Server step will replace

| Store (interface → current class) | Created in | Week 2 replacement |
|---|---|---|
| `DoctorRepository` → `InMemoryDoctorRepository` | `dependencies.ts` | SQL Server table `Doctors` (UNIQUE email, license number) |
| `ChatRoomRepository` → `InMemoryChatRoomRepository` | `dependencies.ts` | `ChatRooms` + `ChatRoomMembers` |
| `ChatMessageRepository` → `InMemoryChatMessageRepository` | `dependencies.ts` | `ChatMessages` (per-room sequence in a transaction; UNIQUE (RoomId, SenderId, ClientMessageId)) |
| `IdempotencyStore` → `InMemoryIdempotencyStore` | `dependencies.ts` | SQL table with a unique key (or Redis `SET NX` with TTL) |

These are not relational data and will move to **Redis** rather than SQL Server when the service runs
on more than one instance:

| Store | Created in | Shared replacement |
|---|---|---|
| `RateLimitStore` → `InMemoryRateLimitStore` (HTTP + per-user chat limit) | `dependencies.ts` | Redis `INCR` + `PEXPIRE` |
| `RealtimeTicketStore` → `InMemoryRealtimeTicketStore` | `dependencies.ts` | Redis `SET ... EX` / `GETDEL` |
| `PresenceTracker` | `dependencies.ts` | Redis sets per user with TTL |
| `ConnectionManager` channels / fan-out | `dependencies.ts` | Redis pub/sub (connections themselves stay local) |
| Typing throttle map | `chat.realtime.ts` | Redis key with a 2 s TTL (or stays local: it's best-effort) |

---

## Next: Week 2, SQL Server persistence

Replace the repositories above with SQL Server implementations behind the same interfaces, add
migrations and seed data, keep the in-memory versions for fast unit tests, and run the API tests against
both.
