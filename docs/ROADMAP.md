# ROADMAP: from Week 2 Day 2 to a production AI receptionist + clinic dashboard

**Legend:** `[ ]` todo · `[x]` done · **[USER ACTION]** you must do it · **[DEFERRED — needs paid …]** kept, run later in Phase 9.
**Repos:** **API** = `voice-service` (this repo) · **UI** = `dashboard` (sibling repo, `D:\Projects\ai-healthcare-voice-agent\dashboard`).

- Step docs go to `docs/phase-XX/step-X.Y.md` in the repo that owns the code.
- `ROADMAP.md` and `USER-ACTIONS.md` live here (`voice-service/docs`).

**Every step must pass:**
- **Backend gates:** `npm run typecheck`, `npm run build`, `npm test`, `npm run test:integration`.
- **UI gates (UI steps):**
  - lint, typecheck, Vitest and build;
  - Playwright E2E;
  - axe, with zero serious violations;
  - screenshots at 1440, 1024 and 390 px.

**Cross-cutting rule:** every external provider sits behind an interface with a **simulated implementation**. That covers telephony, STT, LLM, TTS, identity and cache. The whole pipeline, and the dashboard's live views, must run and be tested with no paid service.

**No paid accounts for now (your instruction, 2026-12-08).** Every STT, LLM and TTS provider gets three implementations behind ONE interface, chosen by config (`STT_PROVIDER`, `LLM_PROVIDER`, `TTS_PROVIDER`):
1. **simulated**: scripted, deterministic, for tests;
2. **local** (free, on this Windows 11 machine): Ollama with a small tool-calling model (LLM), a local speech-to-text engine (choice compared and explained at 5.6), Piper or similar (TTS);
3. **paid adapter** (Deepgram, OpenAI, ElevenLabs): built and tested against recorded/simulated API responses; its live test is added to **Phase 9**.

Latency is measured and documented honestly for each. Local CPU models are slower than paid streaming APIs: the pipeline is designed for the real-time target (p50 < 1.5 s, p95 < 2.5 s, 7.5), never bent around local slowness. All local installs are ONE [USER ACTION] stop (5.6). Every live test that needs a paid account is collected in **Phase 9** (end of this file).

How each step is executed (workflow, stop conditions, phase close): see `CLAUDE.md` → "Execution Workflow".

---

## Phase 2: Database persistence and appointment booking (API)

- [x] **2.0 SQL Server data access foundation**
  - Week 2 Day 1: `docs/week-02-day-01.md`.
  - Delivered: Kysely + tedious, `DATA_PROVIDER`, migrations, and `/health/ready`.

- [x] **2.1 Contract-test harness + Doctors on SQL Server** (done: `docs/phase-02/step-2.1.md`)
  - **Goal:** `SqlServerDoctorRepository` behind `DoctorRepository`, selected by `DATA_PROVIDER` in `createDependencies`.
  - **Deliverables:**
    - Shared contract suite `tests/contracts/doctor-repository.contract.ts`. It runs against the memory repository in `npm test` and against SQL in `test:integration`.
    - Paging, search and sort done in SQL:
      - `OFFSET/FETCH` plus `COUNT`;
      - search with `LIKE`, escaping the wildcards `%`, `_` and `[`;
      - sort through an allow-list, with an `Id` tie-break.
    - Unique violations 2627/2601 → 409 with the conflicting field.
    - Optimistic concurrency:
      - a `version` on the entity, taken from `ROWVERSION`;
      - an `ETag` on GET, PUT and PATCH responses;
      - a stale `If-Match` → **412 `PRECONDITION_FAILED`**;
      - `If-Match` stays optional, so existing clients keep working.
    - The memory repository gets a version counter, so both implementations behave the same.
    - A dev-only `npm run db:seed`.
  - **Acceptance:**
    - The contract suite passes on both implementations.
    - The existing doctors API tests pass unchanged.
    - A new integration test runs the doctors API with `DATA_PROVIDER=sqlserver`.
    - The 409, 412 and literal-`%` search tests pass.
  - **Doc:** `docs/phase-02/step-2.1.md`. **Prereq:** the baseline is green.

- [x] **2.2 Chat on SQL Server** (done: `docs/phase-02/step-2.2.md`)
  - **Goal:** chat rooms, members and messages persist in SQL Server, with the same behavior as today.
  - **Deliverables:**
    - Migrations:
      - `ChatRooms`, with `LastSequence`;
      - `ChatRoomMembers`: PK (RoomId, UserId), index on UserId;
      - `ChatMessages`: PK (RoomId, Sequence), UNIQUE (RoomId, SenderId, ClientMessageId);
      - direct-room uniqueness through a filtered unique index.
    - **Gap-free sequences:** `UPDATE … SET LastSequence += 1 OUTPUT inserted.LastSequence` and the INSERT run in one transaction, so a rollback leaves no gap.
    - An idempotent retry: a unique violation returns the original message as a duplicate.
    - Contract suites for both chat repositories.
  - **Acceptance:**
    - 50 parallel appends get sequences exactly 1..50, on both implementations.
    - A duplicate `clientMessageId` returns the original message.
    - The existing chat tests pass.
  - **Doc:** `docs/phase-02/step-2.2.md`. **Prereq:** 2.1.

- [x] **2.3 Realtime tickets + webhook idempotency on SQL Server, expiry cleanup**
  - **Goal:** one-time tickets and idempotency keys survive a restart and work across instances.
  - **Deliverables:**
    - `RealtimeTickets`:
      - only the SHA-256 hash is stored;
      - single use through `DELETE … OUTPUT deleted.* WHERE TokenHash=@h AND ExpiresAt > SYSUTCDATETIME()`.
    - `IdempotencyKeys`: `begin` is an INSERT, guarded by the primary key.
    - A `MaintenanceService` that deletes expired rows in batches (`DELETE TOP (n)`). `server.ts` starts and stops it.
    - Rate-limit counters stay in memory; the doc explains the Redis plan.
  - **Acceptance:**
    - Contract suites pass on both implementations.
    - 20 parallel consumes of one ticket → exactly 1 succeeds.
    - Cleanup is tested with fake time.
  - **Doc:** `docs/phase-02/step-2.3.md`. **Prereq:** 2.1.

- [x] **2.4 Patients**
  - **Goal:** patient records that receptionists and the voice agent can look up, with PHI protected.
  - **Deliverables:**
    - Patient fields:
      - MRN (unique);
      - name and date of birth;
      - phone: E.164, indexed, not unique because families share phones;
      - optional email;
      - preferred language.
    - CRUD, search (name, MRN, phone) and a caller lookup by phone.
    - New role `staff` (receptionist). RBAC:
      - staff and admin have full access;
      - a doctor sees only their own patients (once appointments exist);
      - a patient sees only their own record.
    - **PHI masked in list responses.**
    - `POST /patients/:id/reveal {field}` returns the value and writes an audit entry: who, when and which field, never the value.
    - PHI keys are added to the logger redaction.
    - Memory and SQL implementations, with a contract suite.
  - **Acceptance:**
    - The masking, reveal, RBAC and lookup tests pass.
    - A log-capture test proves no PHI is logged.
  - **Doc:** `docs/phase-02/step-2.4.md`. **Prereq:** 2.1, decisions D4 and D5.

- [x] **2.5 Clinic timezone + doctor availability**
  - **Goal:** the clinic's local working hours, stored and calculated correctly across DST changes.
  - **Deliverables:**
    - `CLINIC_TIMEZONE`: default `Asia/Dhaka`, validated.
    - `GET /settings/clinic`.
    - Tables:
      - `DoctorWeeklyHours`: day, start and end as local `TIME`;
      - a slot length per doctor;
      - `DoctorTimeOff`: a UTC range.
    - `GET/PUT /doctors/:id/availability`, plus POST/DELETE for time-off.
    - Everything is stored in UTC and converted at the edges.
  - **Acceptance:**
    - DST-correct tests, using `America/New_York` as well.
    - Overlapping ranges are rejected.
    - Contract suites pass.
  - **Doc:** `docs/phase-02/step-2.5.md`. **Prereq:** 2.1, decision D7.

- [x] **2.6 Appointments**
  - **Goal:** booking that can never double-book, even under concurrent requests.
  - **Deliverables:**
    - `GET /doctors/:id/slots?from&to`: weekly hours − time-off − booked − past.
    - `POST /appointments` with an `Idempotency-Key` header:
      - unique on (CreatedBy, IdempotencyKey);
      - a retry returns the original appointment;
      - the same key with a different body → 422.
    - Reschedule (with `If-Match`), cancel (idempotent), lists by doctor/patient/status/date range, and a detail endpoint.
    - **The database makes double booking impossible:**
      - a fixed slot grid;
      - a **filtered unique index** `(DoctorId, StartsAt) WHERE Status='booked'`;
      - the booking runs in a transaction.
      - The doc compares this approach with SERIALIZABLE + `UPDLOCK, HOLDLOCK` range checks and with `sp_getapplock`.
    - The memory implementation uses a per-doctor mutex.
  - **Acceptance:**
    - **20 parallel bookings of one slot → exactly 1 succeeds (201) and 19 get 409 `SLOT_UNAVAILABLE`**, on both implementations.
    - Reschedule and cancel races are tested.
  - **Doc:** `docs/phase-02/step-2.6.md`. **Prereq:** 2.4, 2.5, decision D6.

- [x] **2.7 Dashboard APIs + complete OpenAPI**
  - **Goal:** everything the dashboard needs, described by an exported OpenAPI file.
  - **Deliverables:**
    - `GET /dashboard/summary`: today in the clinic timezone (counts by status, the next appointments, doctors working today).
    - `GET /me`.
    - The same list/filter/sort/paging rules everywhere.
    - OpenAPI covers **every** route: health, info, patients, availability, appointments and dashboard, plus the 409/412/428/503 responses.
    - `ETag`, `If-Match` and `Idempotency-Key` headers are documented, and CORS exposes `ETag`.
    - `npm run openapi:export` writes `openapi.json`, which is committed.
  - **Acceptance:**
    - A test compares the Express route table with the OpenAPI paths and fails if they differ.
    - A test fails if `openapi.json` is stale.
  - **Doc:** `docs/phase-02/step-2.7.md`. **Prereq:** 2.6.

- [x] **2.8 Phase 2 close**
  - An independent review subagent; fix the confirmed issues.
  - `docs/phase-02/summary.md`, with a 10-question quiz.
  - Tag `phase-2-complete`, then **STOP**.

## Phase 3: Clinic Dashboard UI (UI; API changes where noted)

Every Phase 3 step must pass the UI gates. Screenshots go to `dashboard/docs/phase-03/screenshots/`.

**Requirements carried from Phase 2 (apply to every Phase 3 step that touches these flows):**
- **R1 Optimistic concurrency in forms:** every edit form sends `If-Match` with the `ETag` it loaded. A **412** shows a clear message: *"This record was changed by someone else. Reload to see the latest version."* (with a Reload action). Applies to 3.5, 3.6, 3.7 and 3.8.
- **R2 Time-off warning:** when adding doctor time-off, the form first lists any **booked appointments inside that period** as a warning, before the user saves. Applies to 3.7.
- **R3 Idempotent booking:** the booking form creates one `Idempotency-Key` per booking attempt and reuses it on a double-click or retry, so one attempt can never create two appointments. Applies to 3.8.

- [x] **3.1 Scaffold `dashboard/`** (done: `dashboard/docs/phase-03/step-3.1.md`)
  - **Deliverables:**
    - Vite + React + TypeScript strict, Tailwind, shadcn/ui init, ESLint.
    - Vitest + Testing Library; Playwright + axe; a screenshot helper.
    - `npm run api:generate`: openapi-typescript from `../voice-service/openapi.json`, plus `openapi-fetch`.
    - `npm run check` (lint, typecheck, test, build).
    - `git init`.
  - **Acceptance:** all gates pass on an empty app, and the generated types compile.
  - **Doc:** `dashboard/docs/phase-03/step-3.1.md`. **Prereq:** 2.7.
- [x] **3.2 Design system** (done: `dashboard/docs/phase-03/step-3.2.md`, reference `dashboard/docs/design-system.md`)
  - **Tokens:**
    - colors for light and dark;
    - a type scale (Inter / system UI, tabular numbers);
    - 8 px spacing, a radius scale, shadows;
    - motion of 150–200 ms that respects reduced motion.
  - **Components:**
    - Button, Input, Select, Textarea, Checkbox;
    - Dialog, Sheet/Drawer, Toast;
    - DataTable: sticky header, fixed column widths, stacked cards on mobile;
    - Badge, Card, Skeleton, EmptyState, PageHeader, Breadcrumb;
    - Tabs, Tooltip, DropdownMenu, ConfirmDialog;
    - **MaskedField** (reveals PHI one field at a time).
  - **Also:** `docs/design-system.md` and a dev-only `/design` gallery.
  - **Acceptance:** component tests, axe with zero serious issues, and screenshots at 1440/1024/390.
- [x] **3.3 App shell + auth + data layer** (done: `dashboard/docs/phase-03/step-3.3.md`)
  - **Layout:**
    - a fixed 240 px sidebar that collapses to a 72 px rail, and becomes a drawer on mobile;
    - a 64 px header;
    - only the main area scrolls;
    - one page template.
  - **Sign-in:**
    - a dev-only mock user picker with a clear warning banner;
    - the user is kept in memory and sessionStorage (no PHI); nothing goes in localStorage.
  - **Also:** an idle-timeout warning, a TanStack Query client, an error boundary, a 404 page, and a clinic-timezone formatter.
  - **Acceptance:** E2E sign-in and sign-out, keyboard navigation, and no layout shift between skeleton and content.
- [x] **3.4 Overview page** (done: `dashboard/docs/phase-03/step-3.4.md`):
  - today's appointments and key stats;
  - the upcoming list;
  - an empty "Live calls" placeholder.
- [x] **3.5 Doctors pages** (done: `dashboard/docs/phase-03/step-3.5.md`):
  - a list (search, filter, sort, paging), a detail page, and create/edit;
  - a 409 shows an inline field error;
  - a 412 shows a "changed by someone else, reload" dialog (R1).
- [x] **3.6 Patients pages** (done: `dashboard/docs/phase-03/step-3.6.md`):
  - a list and a detail page, with PHI masked;
  - per-field reveal through the audited endpoint;
  - create/edit (`If-Match` + 412 reload dialog, R1).
- [x] **3.7 Availability editor** (done: `dashboard/docs/phase-03/step-3.7.md`):
  - a weekly grid and a time-off list;
  - shown in the clinic timezone, with the zone label visible;
  - the weekly-hours save sends `If-Match` and handles 412 (R1);
  - adding time-off first shows the booked appointments inside that period as a warning (R2).
- [x] **3.8 Appointments** (done: `dashboard/docs/phase-03/step-3.8.md`):
  - a day/week calendar built with CSS grid (no calendar library);
  - a list view;
  - a booking flow with a slot picker and an `Idempotency-Key` that is reused on a double-click or retry (R3);
  - reschedule (`If-Match` required; 412 → reload dialog, R1);
  - cancel, with a confirmation.
- [x] **3.9 Staff chat page** (done: `dashboard/docs/phase-03/step-3.9.md`):
  - tickets + WebSocket, resume, typing and presence;
  - `/dev/chat` stays dev-only.
- [x] **3.10 Settings + polish + Phase 3 close** (done: `dashboard/docs/phase-03/step-3.10.md`, summary `dashboard/docs/phase-03/summary.md`, tag `phase-3-complete` in the dashboard repo)
  - A settings page (timezone display, profile).
  - A full responsive and accessibility pass.
  - The review checks the screenshots against the UI/UX standards.
  - Summary and tag, then **STOP**.
  - Review follow-ups recorded for later: first save of a schedule has no version (needs `If-None-Match: *` → 412 here in the API); Express weak auto-ETags on unversioned responses; ~840 kB JS chunk (route `lazy()`); batch "names" endpoint for the week calendar; native date/time inputs follow the browser locale.

### Phase 3 follow-ups (before Phase 4)

- [x] **3.F1 First-schedule race** (done: `docs/phase-03/follow-up-first-schedule-race.md`): the first save of a weekly schedule sends `If-None-Match: *`; the API checks it atomically under the doctor lock (412 if one exists); the dashboard shows the R1 reload flow.
- [x] **3.F2 Route-based code splitting** (done: `dashboard/docs/phase-03/follow-up-code-splitting.md`): every page is a `React.lazy` chunk, page-shaped skeleton in the shell's `Suspense`; first-visit JS 867.63 kB (263.07 kB gzip) → 591.75 kB (185.51 kB gzip) + the page chunk; 650 kB entry budget tested.

## Phase 4: Twilio telephony

**Simulator-first (your instruction at the Phase 4 start):** 4.1–4.4 and 4.6 are built and tested against a local Twilio webhook simulator and a Media Streams simulator, with no account. **2026-12-08:** you will subscribe to Twilio later, so every live Twilio test is **[DEFERRED — needs paid Twilio]** and collected in Phase 9 (9.1, 9.2). Phase 4 closes on simulator evidence.

- [ ] **4.0 [USER ACTION] [DEFERRED — needs paid Twilio]** (→ Phase 9.1; **exact steps: `docs/USER-ACTIONS.md` → Deferred**) You need:
  - a Twilio account, **upgraded**: Twilio's trial blocks `<Stream>` (and `<Dial><Number>`), so a trial cannot run our `<Connect><Stream>` answer;
  - a voice-capable phone number (a US local number is the simplest);
  - an ngrok account, its authtoken, ngrok installed, and the free fixed dev domain;
  - a staff phone number for handoff (Phase 7).
- [x] **4.1 Telephony interface + simulated provider; Twilio webhook security** (done: `docs/phase-04/step-4.1.md`)
  - **Deliverables:**
    - `PUBLIC_BASE_URL` and `TRUST_PROXY_HOPS` set up for ngrok.
    - A router for form-urlencoded webhooks.
    - `X-Twilio-Signature` validation: HMAC-SHA1 over the exact public URL plus the sorted parameters, built as a `TwilioWebhookProvider` + verifier.
  - **Acceptance:**
    - Tests with known-good signature vectors pass.
    - A tampered body, URL or proxy header → 401.
- [x] **4.2 Incoming call → TwiML `<Connect><Stream>`** (done: `docs/phase-04/step-4.2.md`)
  - A `Calls` table: CallSid unique; From/To treated as PHI; status; timestamps; optional `patientId`.
  - Caller lookup by phone.
  - A status-callback webhook and the call state machine.
- [x] **4.3 Media Streams WebSocket `/ws/v1/twilio/media`** (done: `docs/phase-04/step-4.3.md`)
  - The signature is checked at the upgrade.
  - An `event` adapter for connected/start/media/mark/stop messages, carrying μ-law 8 kHz frames, with backpressure.
  - A simulated Twilio media client.
  - A `calls.live` channel for staff only.
- [x] **4.4 UI:** (done: `dashboard/docs/phase-04/step-4.4.md`)
  - a Live Calls page: active calls, caller masked, duration, status;
  - Call History: filters and a detail shell.
- [ ] **4.5 Live test via ngrok [USER ACTION: place a call] [DEFERRED — needs paid Twilio]** (→ Phase 9.1; steps and the Bangladesh calling comparison: `docs/USER-ACTIONS.md` → Deferred). Not yet run.
- [x] **4.6 Browser test calls (option C)** (code done: `docs/phase-04/step-4.6.md`)
  - [ ] **Live Twilio part [DEFERRED — needs paid Twilio]** (→ Phase 9.2): API Key + TwiML App + one real browser call. Until then, 5.1's local voice test is the default way to test calls.
  - A dev-only, staff/admin-only "Test call" button on the dashboard's Live calls page: Twilio Voice JS SDK, browser microphone + headset.
  - The SDK calls a **TwiML App** whose Voice URL is our signed `/telephony/twilio/voice` webhook: the same incoming-call flow and Media Stream as a phone call.
  - Short-lived (10 min), outgoing-only access tokens from `POST /telephony/browser-calls/token` (staff/admin, dev only, `no-store`, pseudonymous identity); `TWILIO_API_KEY_SID` / `TWILIO_API_KEY_SECRET` / `TWILIO_TWIML_APP_SID` in `.env`.
  - Nothing new through ngrok: the token endpoint is localhost-only (tunnel guard), the SDK talks to Twilio, and Twilio calls the webhook that was already public.
- [x] **4.7 Phase 4 close (simulator evidence only)** (done: `docs/phase-04/summary.md`): live-test notes say "not yet run" (→ Phase 9), independent review + fixes, summary (+ quiz), tag `phase-4-complete`. Then Phase 5 (your instruction: continue).

## Phase 5: Speech-to-Text

- [x] **5.0 Decision D9:** English now; a per-provider language setting so Bangla can be added later (decided 2026-12-08).
- [x] **5.1 Local voice test without Twilio** (UI + API; replaces the deferred Twilio browser call as the default way to test calls) (done: `docs/phase-05/step-5.1.md`; `DEV_MEDIA_ECHO` echo until the agent exists)
  - A dev-only, staff/admin-only dashboard button that captures the browser microphone (headset recommended in the UI), converts it to **8 kHz μ-law, 20 ms frames**, and sends **Twilio-shaped Media Stream events** (`connected`, `start`, `media`, `mark`, `stop`) over our own WebSocket into the same call pipeline.
  - It plays the agent's outbound audio (`media` + `mark` / `clear` from the server) back in the browser. Until there is an agent, a dev echo handler sends the caller's audio back, to prove the outbound path.
  - After the transport layer it uses **exactly the same code path** as a real Twilio call: the same call record, one-time stream token, `MediaStreamSession`, `MediaStreamHandler` hook and `calls.live` updates.
  - Not reachable through the ngrok host (tunnel guard), absent from production (server: not mounted; dashboard: not bundled), tested as such.
- [x] **5.2 STT interface + simulated STT** (`STT_PROVIDER=simulated`): scripted interim and final transcripts with timings, plus endpointing events; fed by the `MediaStreamHandler` hook. (done: `docs/phase-05/step-5.2.md`)
- [x] **5.3 Deepgram streaming adapter** (`STT_PROVIDER=deepgram`), tested against recorded/simulated Deepgram responses (no key): (done: `docs/phase-05/step-5.3.md`; fixtures are hand-built from the documented message shapes, real recordings come with 9.3)
  - μ-law 8 kHz, interim results, endpointing, keep-alive;
  - reconnection with buffered audio and backoff;
  - its live test → Phase 9.3.
- [x] **5.4 Transcript persistence** (done: `docs/phase-05/step-5.4.md`; D11 applied: no audio, transcripts 30 days by default)
  - Final segments are stored per call with a sequence number.
  - Interim segments are broadcast only, as droppable messages.
  - Transcripts are PHI: redaction and a retention setting (decision D11).
- [x] **5.5 UI:** a live transcript panel in call detail: speaker labels, and auto-scroll that pauses when you scroll up. (done: `dashboard/docs/phase-05/step-5.5.md`: REST read + `calls.transcript.<id>`, re-read after subscribe and on a skipped sequence, interims outside the `role="log"`, "Jump to latest")
- [x] **5.6 [USER ACTION] ALL local installs, one stop** (done 2026-12-10: `docs/phase-05/step-5.6.md`; measured on the i7-1165G7: whisper base.en with a 10 s window 0.78 s for 5 s of speech, small.en 2.8 s; Piper 0.7–1.4 s for 3 s of speech; qwen3:4b-instruct 3.2 GB, ≈ 5 tokens/s generation; all loaded ≈ 4.5 GB; a local turn ≈ 4 s, so the 1.5 s target needs the paid providers (Phase 9); evidence: `docs/phase-05/local-providers-research.md`). Your machine: Windows 11, 24 GB RAM, **CPU only**, SQL Server capped at 4 GB; **all local models together under ~8 GB RAM**.
  - LLM: Ollama + a **3–4B, 4-bit** model with reliable tool calling (exact tag verified in the Ollama library); optionally a 7–8B model for quality comparison only.
  - STT: **faster-whisper or whisper.cpp**, `base` or `small` in **int8**: compared on accuracy for 8 kHz phone audio, CPU latency and Windows setup effort, then one is picked. **VAD** cuts utterances (local Whisper is not natively streaming).
  - TTS: **Piper** with one English voice.
  - Each download with its size, disk space, RAM/CPU expectations and exact Windows install commands.
- [x] **5.7 Local STT adapter** (`STT_PROVIDER=local`) behind the same interface; measured latency (honest numbers on this machine) next to the simulated and (later) Deepgram figures. Then the Phase 5 close. (done: `docs/phase-05/step-5.7.md`; whisper-server base.en with a 10 s window, our energy VAD cuts utterances; finals 1.8–2.0 s after speech ends on telephone audio, endpointing included; small.en 3× slower and not more accurate)
- [x] **5.8 Phase 5 close** (done: `docs/phase-05/summary.md`): two independent reviews (backend + dashboard, screenshots checked) → fixed: the last sentence is stored before the call is reported ended (also on shutdown), Deepgram backoff restarts only after a healthy connection, the live transcript subscription is audited, strict redaction fits the column, a consumer failing to start never drops the call, late `UtteranceEnd`, dashboard keeps the transcript when the call ends, microphone released on setup failure, voice test aborts on close; summary (+ quiz), tag `phase-5-complete`.

## Phase 6: LLM conversation

- [x] **6.0 Decision D10:** the models: local = the Ollama model installed at 5.6; paid = chosen in Phase 9 by measuring latency and price. (done: confirmed with 6.1: local `qwen3:4b-instruct`, installed and measured at 5.6; paid → 9.4)
- [x] **6.1 LLM interface + simulated LLM** (`LLM_PROVIDER=simulated`) (done: `docs/phase-06/step-6.1.md`; streamed events contract + `LlmError` codes, deterministic simulated model (fake-time pieces, length cut, abort/timeout), Zod tool registry (errors without values), history trimmed in whole exchanges, turn engine (ordered tool rounds, tool-round limit, turn timeout, fixed fallback line, counts-only log), prompt `receptionist-v1` with a pinned hash, `npm run llm:chat`):
  - scripted replies and tool calls;
  - conversation state;
  - a versioned receptionist system prompt.
- [x] **6.2 Tools wired into the Phase 2 services:** (done: `docs/phase-06/step-6.2.md`; nine tools over `AppointmentService`/`DoctorService` as the call's principal `voice-agent:<callId>` (method `system`), `CallSession` holds the verified patient, identity = name + date of birth among the patients of the call's number (or a registered number the caller gives), true/false only, locked after 3; patient tools reach only the verified patient's records; `ToolRefusal` codes; per-call booking idempotency key; handoff recorded (the transfer itself: 6.3/6.6))
  - find a patient by phone;
  - verify identity (name + date of birth) before any PHI or booking;
  - list slots, book, reschedule, cancel;
  - clinic info, and transfer to a human.
  - Arguments are validated with Zod; idempotency keys are used.
- [x] **6.3 Guardrails:** (done: `docs/phase-06/step-6.3.md`; `CallAgent` per call: deterministic emergency reply (999) + handoff before the model, hold after a handoff, per-call limits on turns / tokens / estimated cost / duration (`AGENT_MAX_*`, `LLM_*_USD_PER_MILLION`) → fixed line + handoff; engine output guard checks each sentence before it is said (doses, medicine instructions, diagnoses, requests for payment details → fixed line, turn `blocked`); cards read over several finals: finals ending in digits held ≤ 4 s and redacted as a run (`redactCardsAcross`); `createCallAgent`; `llm:chat` uses it)
  - no medical advice;
  - emergency escalation (Bangladesh: 999) and human handoff;
  - limits on tokens, cost, turns and time per call;
  - tool calls are logged without PHI;
  - card numbers read out in groups (split over several finals, each too short to look like a card; Phase 5 review finding 4): redaction across consecutive finals, and the agent never asks for card details.
- [x] **6.4 Local LLM adapter: Ollama** (`LLM_PROVIDER=ollama`): streaming chat + tool calls; measured latency (time to first token, tokens/s) on this machine. (done: `docs/phase-06/step-6.4.md`; NDJSON streaming adapter (temperature 0, think off, abort on early stop, coded errors), `language-model` readiness check, recorded fixtures + fake server, warm-up (`prefill`); measured with the full receptionist (2,629-token prefix): cold first request 99 s, warm-up 104 s, then greeting first text 2.5 s, plain turn 4 s, tool turn 18 s first text; prompt read ≈ 27–31 tok/s, generation ≈ 7–8 tok/s; 60 s turn timeout default with Ollama; local = development, 1.5 s target needs 6.5 / 9.4)
- [x] **6.5 OpenAI streaming adapter + evaluation harness** (`LLM_PROVIDER=openai`), tested against recorded/simulated OpenAI responses:
  - golden conversation tests run against the simulated LLM and (optionally) Ollama;
  - the live evaluation → Phase 9.4.
  (done: `docs/phase-06/step-6.5.md`; Chat Completions SSE adapter (tool calls assembled by index, `store: false`, usage chunk, coded errors incl. `QUOTA`, abort on early stop), `OPENAI_*` config (key header-only, model required), readiness via `GET /models/<model>`; fixtures recorded from Ollama's OpenAI-compatible endpoint + hand-built documented shapes; 8 golden conversations judged on outcomes + `npm run llm:eval`; local model 5/8 → 6/8 after a `find_doctors` full-name fix + prompt `receptionist-v2`; remaining 2 = invented appointment / wrong slot (model capability → 9.4 choice); adapter live against Ollama `/v1` 3/3; tool-result size measured: ≈ 46 tokens / 1.5 s per slot on CPU)
- [x] **6.6 UI:** a conversation log with tool calls and handoff alerts. Then the Phase 6 close. (done: `docs/phase-06/step-6.6.md`; the agent on calls in TEXT mode (`AGENT_ON_CALLS`, dev only until Phase 7), agent transcript lines with an `AgentTurn` record, handoff stored on the call + `calls.live`, dashboard tool chips / guardrail badges / handoff banner, badge and toast, start-up warm-up)

## Phase 7: Text-to-Speech + full real-time pipeline

- [ ] **7.1 TTS interface + simulated TTS** (`TTS_PROVIDER=simulated`), plus audio utilities (PCM16 ↔ μ-law, resampling to 8 kHz) with tests.
- [ ] **7.2 Local TTS adapter: Piper** (or the engine chosen at 5.6; `TTS_PROVIDER=piper`): sentence chunking, PCM → μ-law 8 kHz; measured time to first audio.
- [ ] **7.3 ElevenLabs streaming adapter** (`TTS_PROVIDER=elevenlabs`), tested against recorded/simulated responses: sentence chunking from the LLM stream, μ-law 8 kHz output where the provider supports it; the live test → Phase 9.5.
- [ ] **7.4 Pipeline orchestrator**
  - STT → LLM → TTS → Twilio frames and marks (the same frames reach the 5.1 browser test).
  - Barge-in: clear the audio when the caller speaks.
  - Cancellation through AbortSignal (the Week 1 Day 3 utilities).
  - Provider fallbacks: "please hold", or a backup provider.
  - A fixed handoff line when `transfer_to_human` runs (6.5: the local model said "you are now speaking to a member of staff" while transferring).
- [ ] **7.5 Latency budget + measurement**
  - A per-turn timeline, from end of speech to first audio byte.
  - Targets: p50 < 1.5 s, p95 < 2.5 s (designed for these; local CPU numbers are reported as they are, not used to loosen them).
  - Metrics stored per turn, labelled with the provider combination.
  - A load test with simulated providers.
  - Levers measured at 6.5: the first audio waits for the first whole SENTENCE (output guard, 6.3); tool results cost ≈ 46 tokens per `list_slots` slot (≈ 1.5 s each on the local CPU): fewer slots or no duplicated `startsAt`/`when` if the chosen model needs it.
- [ ] **7.6 UI:** latency and call-quality analytics. Then the Phase 7 close.

## Phase 8: Production readiness

- [ ] **8.0 [USER ACTION]** An Azure subscription.
  - **Decisions:** D12 (hosting), D13 (identity provider), the domain and the budget.
- [ ] **8.1 Real JWT auth**
  - API: JWKS validation and role claims.
  - Dashboard: OIDC login with PKCE.
  - Mock auth is removed from production builds.
- [ ] **8.2 Redis:** rate limits, tickets, presence, and pub/sub fan-out across instances. Behind the existing interfaces, with contract tests.
- [ ] **8.3 Observability:**
  - OpenTelemetry traces and metrics;
  - request and call correlation;
  - an audit log for PHI access;
  - dashboards.
- [ ] **8.4 Security and privacy review for health data:**
  - threat model, retention and deletion, encryption at rest;
  - secrets in Key Vault;
  - dependency audit, dashboard CSP, backups;
  - a checklist of the regulations that apply, to confirm with a professional.
- [ ] **8.5 Docker:**
  - multi-stage builds for the API and the dashboard;
  - docker-compose with SQL Server and Redis for local development.
- [ ] **8.6 CI (GitHub Actions):**
  - lint, typecheck and unit tests;
  - integration tests against a SQL Server service container;
  - build and E2E;
  - a migration job.
- [ ] **8.7 Azure deployment (Bicep)** [USER ACTION: subscription]:
  - Container Apps for the API (with WebSockets);
  - Static Web Apps for the dashboard;
  - Azure SQL and Azure Cache for Redis;
  - Key Vault and managed identity.
- [ ] **8.8 Load test + runbook:**
  - a load test covering REST, WebSocket and simulated calls;
  - a runbook for incidents, migrations and rollback, and key rotation;
  - the final review, then tag `v1.0.0`.

---

## Decisions

### Already decided

| # | Decision | Choice |
|---|---|---|
| D1 | Dashboard repository layout | **Confirmed (Phase 3 start):** sibling repo `D:\Projects\ai-healthcare-voice-agent\dashboard` with **its own git repository**. The backend exports `openapi.json`; the dashboard generates its typed client from `../voice-service/openapi.json` |
| D2 | UI stack | **Confirmed (Phase 3 start): the recommended defaults.** React, TS strict, Vite, Tailwind, shadcn/ui (Radix), lucide-react, TanStack Query, React Router, react-hook-form + Zod, openapi-typescript, **plus** `openapi-fetch` and ESLint |
| D3 | Brand primary color | **Teal `#0F766E`** (confirmed at Phase 3 start; replaces the earlier "about `#0D9488`"). White text on it is about 5.5 : 1, so it passes WCAG AA for normal text. Slate neutrals |

### Decisions needed from me (defaults are used unless you object)

| # | Decision | Default | Why | Needed by |
|---|---|---|---|---|
| D4 | Add a `staff` (receptionist) role | Yes | Receptionists book for patients but are not admins | 2.4 |
| D5 | MRN format | System-generated `MRN-000001` from a SQL `SEQUENCE` | Unique, easy to read out on the phone, contains no PHI | 2.4 |
| D6 | Double-booking strategy | **Resolved (2.6):** fixed slot grid + filtered unique index + transaction with a per-doctor row lock | The database enforces it; simple and fast. The trade-offs are documented | 2.6 |
| D7 | Time/zone library | **Resolved (2.5):** built-in `Temporal` (Node 26 ships it); no Luxon | DST-correct, no hand-written date math | 2.5 |
| D8 | Where step docs live | In the repo that owns the code; ROADMAP and USER-ACTIONS stay here | Docs version together with their code | 3.1 |
| D9 | Call languages | **Decided (2026-12-08): English now.** Every STT/LLM/TTS provider takes a language setting (BCP 47, e.g. `en`, later `bn`) and declares which languages it supports, so Bangla can be added per provider later | Provider support for Bangla varies | 5.2 |
| D10 | LLM model | **Local (now):** the small tool-calling Ollama model installed at 5.6 (default `qwen3:4b-instruct`: Qwen3-4B-Instruct-2507, non-thinking, Apache 2.0, best small model on BFCL V4). **Paid (Phase 9.4):** chosen by measuring latency and price. **Confirmed at 6.0** (local model installed + measured at 5.6) | Free now; models and prices change fast | 5.6 / 9.4 |
| D11 | Audio recording | **Applied (5.4, default kept):** no call audio stored; final transcript segments stored redacted (`TRANSCRIPT_REDACTION`, default `standard`) and deleted after `TRANSCRIPT_RETENTION_DAYS` (default 30) | Less PHI kept, less risk | 5.4 |
| D12 | Hosting | Azure Container Apps + Static Web Apps + Azure SQL + Redis | You use Azure; Container Apps supports WebSockets | 8.0 |
| D13 | Identity provider | Microsoft Entra ID | Fits Azure; managed identities; MFA | 8.0 |
| D14 | Load-test tool | k6 (a separate binary, not an npm dependency) | Handles WebSockets; scriptable | 8.8 |
| D15 | Local STT engine | **Default (5.6, unless you object; confirmed by measurement 5.6):** whisper.cpp `whisper-server` (prebuilt Windows binary, HTTP `POST /inference`), `base.en` q5_1 with a ≈ 10 s encoder window (`-ac 512`: 0.78 s vs 2.2 s at the default 30 s), `small.en` q5_1 for comparison; utterances cut by VAD in voice-service at ≤ 10 s | A ready local HTTP server: no Python code of ours; less RAM than faster-whisper int8 (README: ~388 MB base / ~852 MB small vs 1477 MB small int8) at similar speed; Whisper accuracy is the model's, not the runtime's (comparison: `docs/phase-05/local-providers-research.md`) | 5.6 / 5.7 |
| D16 | Local TTS voice | **Default (5.6, dev only):** Piper `en_US-lessac-medium` through the `piper-tts[http]` server | Most used English Piper voice. Its training data (Blizzard 2013 Lessac) is licensed for **research only, no commercial use**: fine for this learning project, must be replaced (or licensed) before any real deployment | 5.6 / 7.x |

---

## Phase 9: Deferred live verification

Every live test that needs a **paid account**, collected so you can run them all in ONE session after
subscribing. Each later phase adds its entries here. The code for each is built and tested earlier
against simulators and recorded responses; this phase only proves it against the real service.
(Phase 8.7's Azure deployment also needs a paid subscription; it stays in Phase 8.)

**Before you start (once):**
1. Put every key below into `voice-service/.env` yourself (names only here; never paste values into chat).
2. `cd voice-service; npm run typecheck; npm test` → all green before spending money.
3. Use fictional data only; stop ngrok and any running call right after each test.
4. Check each provider's current prices on its own pricing page on the day (none are written here).

- [ ] **9.1 Twilio phone call** (deferred from 4.0 + 4.5)
  1. Twilio account, **upgraded** (the trial blocks `<Stream>`), a voice number, ngrok with its free fixed domain: `docs/USER-ACTIONS.md` → Deferred → "Twilio + ngrok", sections 1–5.
  2. `.env`: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `PUBLIC_BASE_URL=https://<ngrok domain>`, `TRUST_PROXY_HOPS=1`.
  3. Terminal 1 `cd voice-service; npm run dev` · Terminal 2 `ngrok http 3000` · Terminal 3 `cd dashboard; npm run dev`.
  4. Guard check: `curl.exe -i https://<ngrok domain>/api/v1/health` → **404**; `curl.exe -i http://localhost:3000/api/v1/health` → 200.
  5. Place the call: option A (dial the Twilio number) or B (Twilio calls your verified mobile, PowerShell command in USER-ACTIONS section 6).
  6. Expect: Live calls shows the masked caller, *In progress*; after hang-up History shows *Completed* with audio seconds; the log has only `***1234` numbers.
- [ ] **9.2 Twilio browser call** (deferred live part of 4.6)
  1. Needs 9.1's account + ngrok. Create a Standard API Key (US1) and a TwiML App (Voice URL = `https://<ngrok domain>/api/v1/telephony/twilio/voice`, status URL `/status`): `docs/USER-ACTIONS.md` → Deferred → "Phase 4.6".
  2. `.env`: `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_TWIML_APP_SID`; restart → config log `browserTestCalls: "configured"`.
  3. Dashboard (localhost:5173) → Receptionist → Calls → **Test call** → Start call, with a headset.
  4. Expect: *Connected* + timer; Live calls row **Browser test call**; Mute and Hang up work; History *Completed*; log shows a `test_…` identity, never a token.
- [ ] **9.3 Deepgram live STT** (adapter: 5.3, `docs/phase-05/step-5.3.md`)
  1. Deepgram Console → create a project → **API Keys** → create a key with the lowest role offered (Member) and an expiry date.
  2. `.env`: `STT_PROVIDER=deepgram`, `DEEPGRAM_API_KEY=<your key>` (optional: `DEEPGRAM_MODEL`, default `nova-3`). Restart → the config log shows `deepgram: { model, host }` and never the key.
  3. Make a speech WAV with Windows' built-in voice (fictional words, 8 kHz mono, no install):
     ```powershell
     Add-Type -AssemblyName System.Speech
     $s = New-Object System.Speech.Synthesis.SpeechSynthesizer
     $f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(8000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
     $s.SetOutputToWaveFile("$env:TEMP\stt-check.wav", $f); $s.Speak("Hello, I would like to book an appointment with Doctor Example next Monday."); $s.Dispose()
     ```
  4. `cd voice-service; npm run stt:check -- --audio $env:TEMP\stt-check.wav` → expect *speech started*, growing interims, one **FINAL** close to the sentence, *utterance end*, and a final-latency line. Write the median down (compare with the local engine, 5.7).
  5. Record real fixtures: `npm run stt:check -- --audio $env:TEMP\stt-check.wav --record fixtures\deepgram\live-recording.json`, commit the file, and ask Claude to add a test that replays it (the hand-built fixtures stay as documented-shape tests).
  6. Drop test: start step 4 without `--fast`, switch Wi-Fi off for ~5 s, then on → expect `error: provider-unavailable (retrying)`, then the text continues with no repeated words.
  7. Wrong key test: set a wrong `DEEPGRAM_API_KEY` → `error: provider-rejected`, no retries. Put the right key back.
  8. A 5.1 local voice test call with `STT_PROVIDER=deepgram`, staying silent for ~20 s in the middle → the log's `Speech-to-text finished` line shows `provider: "deepgram"`, `finals ≥ 1`, the latency figures, and NO `Deepgram connection silent` warning (proves Deepgram answers pings / KeepAlive keeps it open: the one assumption the fake server cannot prove). Transcript panel: after 5.5.
  9. With the recording from step 5, ask Claude to check the message order the Phase 5 review could not observe: does an `UtteranceEnd` ever arrive after the next utterance has started (the assembler ignores such late ones), and does Deepgram ever accept a connection and then close it (the backoff then restarts only after a healthy connection)?
- [ ] **9.4 OpenAI live LLM** (adapter + evaluation harness: 6.5, `docs/phase-06/step-6.5.md`)
  1. platform.openai.com: create a project API key and set a **monthly budget / spend limit** for the project (a 429 `QUOTA` in the log means it was reached).
  2. `.env`: `LLM_PROVIDER=openai`, `OPENAI_API_KEY=<key>`, `OPENAI_MODEL=<candidate>`, and the candidate's prices from the pricing page as `LLM_INPUT_USD_PER_MILLION` / `LLM_OUTPUT_USD_PER_MILLION` (the per-call cost limit and the eval's cost line use them). A reasoning model needs `OPENAI_TEMPERATURE=default` (it refuses other temperatures) and a larger `LLM_MAX_OUTPUT_TOKENS` (reasoning tokens count against it).
  3. `npm run dev`, then `curl.exe -s http://localhost:3000/api/v1/health/ready` → `language-model` ok (a 401 = wrong key, `MODEL_MISSING` = the key's project cannot use that model).
  4. `npm run llm:eval -- --repeat 3` for each candidate model (decision D10): write down passed runs, first-text median/p95, turn median/p95 and the cost line; pick the model; record the choice in the D10 row. Expect every case to pass; a failing case is a prompt or tool finding (6.5 found three with the local model).
  5. Record live fixtures: ask Claude to add `--record` to `llm:eval` (saves the raw SSE of one case to `fixtures/openai/live-*.json`) and a test that replays them; the hand-built `documented-*` fixtures stay as documented-shape tests. Check two things the docs leave open: does OpenAI ever send an `error` event inside a stream, and do tool-call deltas repeat the name?
  6. A 5.1 voice test call through the whole pipeline; compare time to first text with Ollama (6.4/6.5) and against the 7.5 targets.
- [ ] **9.5 ElevenLabs live TTS** (adapter: 7.3; exact steps finalized when 7.3 is built)
  1. ElevenLabs API key + a chosen voice → `.env`: `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`, `TTS_PROVIDER=elevenlabs`.
  2. Run the optional live test (command added in 7.3).
  3. A 5.1 voice test call: compare time to first audio with Piper (7.2).
- [ ] **9.6 Full paid pipeline on a real phone call:** `STT_PROVIDER=deepgram`, `LLM_PROVIDER=openai`, `TTS_PROVIDER=elevenlabs`, a 9.1 phone call; record the p50/p95 turn latency against the 7.5 targets.
