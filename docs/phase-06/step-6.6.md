# Phase 6.6: The voice agent on calls (text mode) + conversation log and handoff alerts

Until now the receptionist (steps 6.1–6.5) lived only in tests, `npm run llm:chat` and
`npm run llm:eval`. This step puts it **on real calls**. It runs in **text mode**: the agent hears
what the caller says (the speech-to-text finals of Phase 5) and answers in writing. It cannot speak
yet, because text-to-speech and barge-in come with Phase 7.

Staff can follow the agent live in the dashboard.

- **Its lines appear in the call transcript**, each with how it came about: the tools it ran, a
  sentence a guardrail blocked, a fixed reply, and how long the caller waited for the first words.
- **A call the agent hands to staff raises an alert:**
  - a banner on the call's page;
  - a "Needs staff" badge in the live list and the history;
  - one toast per call.

Code: voice-service `282ce48` + `6ab1dc5`, dashboard `ebc84fd`.

## What we built

### Backend (voice-service)

| Part | What it does |
|---|---|
| `CallAgents` (`src/modules/conversation/receptionist/call-agents.ts`) | One `CallAgent` (6.3: prompt, tools, guardrails, limits) per live call, driven by the call's speech-to-text handler: `start` → greeting, `hear` → each caller final, `finish` → the call's audio ended |
| `AgentTurn` record (`src/modules/telephony/transcripts/agent-turn.ts`) | How one agent line came about: kind (model / emergency / limit / held), greeting, outcome, guardrail code, tools (name, ok, refusal code), first-text and total ms, handoff. **No PHI**: names and fixed codes only, never arguments or results |
| `TranscriptService.recordAgentReply` | Stores the agent's line as an `agent` segment (redacted like any final, same per-call write chain) and broadcasts it on `calls.transcript.<id>` |
| `CallRepository.recordHandoff` | Saves the first handoff on the call (`HandoffReason`, `HandoffAt`); the call is then broadcast on `calls.live` |
| Migration `2026_12_10_009_add_agent_to_calls` | `Calls.HandoffReason` + `HandoffAt` (`CK_Calls_Handoff`), `CallTranscriptSegments.AgentTurn` JSON (`CK_..._AgentTurn`: only on agent lines, `ISJSON`) |
| `AGENT_ON_CALLS` | On by default in development, off in test, **refused in production** (an agent that cannot speak must not answer real patients) |
| Start-up warm-up | `server.ts` loads the model and its prompt prefix when the server starts (`CallAgents.warmUp`), so the first caller is not greeted after a cold load |
| API | `CallResponse.handoff` and `TranscriptSegmentResponse.agentTurn` (OpenAPI + `openapi.json`) |

### Dashboard

| Part | What it shows |
|---|---|
| Transcript panel | "Voice agent" lines with `AgentTurnDetails`: tool chips (✓ done / ✗ refused with the code, e.g. "Caller's appointments: not verified"), "Fixed reply: emergency", "Blocked by a guardrail: medical advice", "first words after 0.8 s", "Handed to staff: …" |
| Call detail | A banner at the top: "Handed to staff: Possible emergency", the clinic time, and "please take over the call" while it is live |
| Live calls + history | A "Needs staff" badge under the status (the reason is in the badge for screen readers) |
| Toast | Once per call, when the `calls.live` broadcast hands it over: red for an emergency, amber otherwise; the reason only, never the number or a name |

## How a call runs now

```mermaid
sequenceDiagram
    participant C as Caller (audio)
    participant M as Media Stream
    participant S as Speech-to-text
    participant A as CallAgents
    participant T as TranscriptService
    participant D as Dashboard (staff)
    M->>S: stream starts
    S->>A: onStarted → start(callId)
    A->>T: greeting (agent segment + AgentTurn)
    T-->>D: transcript.segment
    C->>M: "Hello, I would like to book…"
    M->>S: audio frames
    S->>T: final (caller segment)
    S->>A: hear(final)
    A->>A: CallAgent.respond (guardrails, model, tools)
    A->>T: reply (agent segment + AgentTurn)
    T-->>D: transcript.segment
    Note over A: emergency / "a person please" / limit → handoff
    A->>D: calls.live: call.updated {handoff}
    M->>S: stream ends
    S->>A: onFinished → finish (abort the turn in progress)
```

The wiring is in `src/websocket-endpoints.ts`. The STT handler that already fed the transcript
gets three listeners:

- `onStarted` calls `callAgents.start(callId)`;
- `onEvent` sends each event to both the transcript and the agent;
- `onFinished` first runs `await callAgents.finish(callId)`, then `await transcripts.settle(callId)`.

Because the stream's end is awaited (5.8), the agent's last line is stored before the call is
reported ended.

### The rules `CallAgents` follows

- **One turn at a time, in order.** The turns of a call form a promise chain.
- **Finals that arrive while a turn runs are answered together.** A slow local model can take
  15 s. If the caller says two more things meanwhile, the next turn hears them as one message
  ("I need a dermatologist. Next week if possible."), not as two turns.
- **The call ends → the turn in progress is aborted.** The `AbortSignal` reaches the model request
  (Ollama/OpenAI stop), and nothing more is answered: the caller has gone. A final that arrives
  just as the call ends is stored, but not answered.
- **A line is placed where its words were ready.** Its position is the time since the agent
  started on the call, but never before the words it answers. Without this, a slow greeting was
  shown at 0:00 *after* what the caller had said meanwhile (found while measuring, below).
- **Failures never end the call.**
  - an unknown call → no agent;
  - a model error → the engine's fixed fallback line (6.1);
  - a throw → one log line with an error name;
  - a failed handoff write → logged; the reply is still stored.
- **No words in the logs.** The turn line and the call summary line from 6.3 carry counts, codes
  and timings only. The new "Call handed to staff" line carries `callId` + `reason`.

### Why a handoff is stored on the call

The agent's `CallSession` already knew about the handoff (6.2/6.3), but only in memory. Staff
need it:

- **on the call:** `GET /calls/:id`, the history, a page opened later;
- **pushed live:** `calls.live`.

So it is a column pair with a CHECK constraint. The first reason wins in SQL too:

```sql
UPDATE dbo.Calls SET HandoffReason = @reason, HandoffAt = @at, UpdatedAt = @now
OUTPUT inserted.*
WHERE Id = @id AND HandoffReason IS NULL
```

A contract test fires 10 handoffs in parallel at one call. Exactly one reason is kept, and every
answer shows that same one.

### Why `AgentTurn` is JSON on the segment

The record belongs to exactly one agent line and is read only with it. A child table would need
joins and a second write in the transcript's per-call write chain. One `NVARCHAR(2000)` column:

- is written in the same `INSERT`;
- is checked by `ISJSON`;
- is allowed only on `Speaker = 'agent'`;
- is read back through a Zod schema that turns bad data into `null`, never into a crash.

## Measured on this machine (i7-1165G7, CPU only, `qwen3:4b-instruct` via Ollama)

A dev server with `LLM_PROVIDER=ollama`, then `npm run simulate:call -- --fast --hold` (the
simulated caller says "Hello, I would like to book an appointment."):

| | First words | Whole line |
|---|---|---|
| Warm-up at server start, model not loaded | | **148 s** (`Voice agent warmed up {"ms":148113}`) |
| Warm-up at server start, model already loaded | | 0.7 s |
| Greeting (warm) | 3.8 s | 6.6 s |
| Reply to the caller (warm; waited for the greeting first) | 9.6 s | 17.1 s |

The stored transcript of that call (times are positions in the call):

```text
1 caller   0:00  Hello, I would like to book an appointment.
2 agent    0:06  Hello, this is the clinic reception. How can I help you today?
3 agent    0:23  I'd be happy to help you book an appointment. Could you please provide your full name
                 and date of birth so I can verify your identity?
```

Without the warm-up, the first caller after a restart would have waited about 2.5 minutes for the
greeting. These numbers are far from the 1.5 s target: Phase 7.5 measures the whole pipeline, and
Phase 9.4 picks the paid model.

## Found while building

- **A slow greeting was shown out of order.** The caller's first line (said while the model was
  still writing the greeting) got sequence 1; the greeting got sequence 2 but time 0:00. Lines
  are now placed at the time their words were ready (above), with a test.
- **The first greeting after a restart took 148 s** with the local model. Fixed by the start-up
  warm-up, with a test (one request: system message + tools, 1 token, nothing stored; a failure is
  logged by code).
- **The OpenAPI export put `AgentTurn` under `$defs`.** A nested schema with an id needs its own
  entry in `componentSchemas`. The existing "no `$defs`" test caught it.
- **The dashboard's live-socket schemas would have dropped the new fields silently.** `z.object`
  strips unknown keys. Both schemas now name `handoff` / `agentTurn`, and an unreadable `agentTurn`
  becomes `null` (the line is kept).
- **The agent is on in development, so existing development-mode tests met it.** The realtime test
  server now sets `AGENT_ON_CALLS=false` unless a test opts in; the transcript E2E now expects the
  greeting first.
- **Noticed, not changed here:** the start-up config log shows `maxOutputTokens` and `maxTokens` as
  `[REDACTED]`, because the logger hides every key containing "token". This is for the phase review.

## Try it (Windows, PowerShell)

Start a dev server on a free port (not 3000) with the simulated model (instant), or with
`$env:LLM_PROVIDER="ollama"` for the local one:

```powershell
cd D:\Projects\ai-healthcare-voice-agent\voice-service
$env:PORT="3007"; $env:DATA_PROVIDER="memory"; $env:AUTH_MODE="mock"
npm run dev
```

In a second window, play a call and keep it open for a few seconds (`--hold`; press Enter to hang
up):

```powershell
$env:PORT="3007"; $env:DATA_PROVIDER="memory"; $env:AUTH_MODE="mock"
npm run simulate:call -- --target http://localhost:3007 --from +15555550101 --fast --hold
```

Read the transcript (a staff user; the read is audited):

```powershell
$h = @("-H", "X-Dev-User-Id: reception-1", "-H", "X-Dev-User-Roles: staff")
$call = (curl.exe -s @h "http://localhost:3007/api/v1/calls?pageSize=1" | ConvertFrom-Json).data[0].id
curl.exe -s @h "http://localhost:3007/api/v1/calls/$call/transcript"
```

Real output with the simulated model (abridged):

```text
{"sequence":1,"speaker":"agent","text":"Hello, thank you for calling. How can I help you today?","startMs":0,
 "agentTurn":{"kind":"model","greeting":true,"outcome":"answered","guardrail":null,"tools":[],"firstTextMs":0,...}}
{"sequence":2,"speaker":"caller","text":"Hello, I would like to book an appointment.","startMs":400,"agentTurn":null}
{"sequence":3,"speaker":"agent","text":"I can help you book an appointment. May I have your full name and date of birth, please?","startMs":3600,...}
```

In the dashboard (`npm run dev` in `dashboard`, sign in as the receptionist), open **Calls**, play
a call, and open it. The transcript shows the agent's lines as they are written. To see a handoff,
the agent must hear real words: start the server with `STT_PROVIDER=local` (whisper-server, step
5.7), use the **Local voice test**, and say anything with "chest pain" (the emergency rule needs no
model), or "I want to talk to a person" (with `LLM_PROVIDER=ollama`). The simulated speech-to-text
only "hears" its fixed booking script.

![The live list with two handed-off calls](../../../dashboard/docs/phase-06/screenshots/6.6-live-calls-handoff-1440.png)

![A handed-off call: banner, the agent's tools and guardrails](../../../dashboard/docs/phase-06/screenshots/6.6-call-conversation-1440.png)

## Tests

- **Contracts (memory + SQL Server):**
  - `recordHandoff` keeps the first reason, gives the call a new version, shows it in
    `findById`/`findPage`, and answers `undefined` for unknown or bad ids;
  - 10 parallel handoffs → one reason;
  - an agent segment's `agentTurn` round-trips; caller segments have `null`.
- **`CallAgents`** (`tests/services/call-agents.test.ts`, the golden clinic):
  - the greeting is stored at 0 ms with `greeting: true`;
  - finals are answered after themselves, at their end time; interims and empty finals are not;
  - finals that arrive during a turn are merged;
  - tool names and refusal codes are recorded, with no arguments;
  - an emergency gets the fixed reply and the handoff is recorded and broadcast once; a later
    line gets the hold reply; no words reach the logs;
  - `finish` aborts the turn and drops the rest;
  - an unknown call is ignored;
  - the warm-up;
  - a slow greeting is placed after the caller's words.
- **`TranscriptService.recordAgentReply`:** stored and broadcast with its record; a held
  card-number run of the caller is stored first; the agent's own words are redacted too.
- **End to end** (`tests/api/agent-on-calls.test.ts`): a signed simulated Twilio call through the
  real server with `AGENT_ON_CALLS=true`. The transcript reads greeting → caller → fixed emergency
  reply. The handoff is on `GET /calls/:id` and on `calls.live`, masked, and the agent is gone once
  the stream ends.
- **Config:** the defaults per environment, and the refusal in production.
- **Dashboard:**
  - the handoff announcement rules (once per call, reason only, emergency = error tone);
  - the socket schemas keep `handoff` / `agentTurn`;
  - the live list's badge and toast;
  - the detail banner and the agent turn details;
  - E2E: the real simulated call now shows the agent's greeting and answer;
  - a mocked handed-off call: axe + no sideways scrolling at 1440/1024/390, and the 6.6
    screenshots.

Totals: voice-service 779 unit/API + 175 integration; dashboard 279 unit + 90 E2E.

## Interview questions

1. **Why does the agent answer in text before it can speak?**
   Every part except speech can be built and tested now: turn order, interruption at hang-up,
   storage, the audit trail, staff alerts. When Phase 7 adds text-to-speech, the agent's line also
   goes to the speaker; the rest stays. Shipping it to production in text mode would be wrong (a
   caller hears silence), so the config refuses `AGENT_ON_CALLS` in production.

2. **Two finals arrive while the model is still answering the first. What happens, and why?**
   They wait in `pending`, and the next turn answers both joined into one message. Answering each
   separately would make a slow model fall further behind with every sentence and reply to things
   already covered. One turn per "batch" keeps the conversation in step with the caller.

3. **How is a handoff kept from being lost or duplicated?**
   It is stored on the call with `WHERE HandoffReason IS NULL`, so the first reason wins even
   under concurrent writes (contract-tested with 10 in parallel). The call is then broadcast on
   `calls.live`. The dashboard announces only the update that changes "no handoff" into "handoff",
   once per call per tab, so a later status change does not alert again. A page opened later still
   sees it, because it is part of the call.

4. **Why store tool names and codes with each agent line, but not tool arguments or results?**
   The names and codes explain the line to staff ("it tried to list the caller's appointments but
   the caller was not verified") and help debug the model. Arguments and results contain PHI: names,
   dates of birth, appointment times. The transcript already holds what was said; the record adds
   only what can be shown to any staff member and kept for the retention period without new risk.

5. **The greeting from a CPU model took 7 s, and the caller spoke meanwhile. How should the
   transcript show that?**
   In the order things happened: the caller's line first, then the greeting at 0:06. The stored
   order (sequence) follows when each line was ready, and the time shown is the position in the
   call when the words were ready (never before the words they answer). Showing the greeting at
   0:00 under the caller's line would misrepresent the call to staff reading it.

## বাংলা সারসংক্ষেপ

এই ধাপে রিসেপশনিস্ট এজেন্ট প্রথমবার আসল কলে যুক্ত হয়েছে, তবে এখনো শুধু লেখায় (text mode)। কথা বলা আসবে
Phase 7-এ।

- **কলের সময় কী হয়।**
  - স্ট্রিম শুরু হলে এজেন্ট শুভেচ্ছা জানায়।
  - কলার যা বলে (STT final), এজেন্ট তার উত্তর দেয়।
  - কল শেষ হলে চলমান উত্তর বন্ধ হয়ে যায়।
  - একটা উত্তর চলার সময় কলার আরো কিছু বললে, পরের উত্তরে সব একসাথে শোনা হয়।
- **ট্রান্সক্রিপ্টে এজেন্টের লাইন।** প্রতিটি লাইনের সাথে থাকে কোন টুল চলেছে, কোন গার্ডরেইল বাক্য আটকেছে,
  আর প্রথম শব্দ আসতে কত সময় লেগেছে। কোনো PHI থাকে না: শুধু নাম আর কোড।
- **স্টাফের কাছে হস্তান্তর (handoff)।**
  - জরুরি অবস্থা, কলারের অনুরোধ বা সীমা পার হলে কলটি স্টাফকে দেওয়া হয়।
  - এটি কলে সংরক্ষিত হয় (প্রথম কারণটাই থাকে) আর `calls.live`-এ পাঠানো হয়।
  - ড্যাশবোর্ডে কল পেজে ব্যানার, তালিকায় "Needs staff" ব্যাজ, আর প্রতি কলে একবার নোটিফিকেশন দেখা যায়।
- **নিরাপত্তা।** প্রোডাকশনে `AGENT_ON_CALLS` চালু করা যায় না, কারণ যে এজেন্ট কথা বলতে পারে না সে
  আসল রোগীর কলে থাকতে পারে না।
- **মাপা ফল (লোকাল মডেল)।**
  - ঠান্ডা অবস্থায় মডেল লোড হতে ১৪৮ সেকেন্ড লাগে, তাই সার্ভার চালু হওয়ার সময়েই warm-up করা হয়।
  - গরম অবস্থায় শুভেচ্ছার প্রথম শব্দ ৩.৮ সেকেন্ডে, উত্তরের প্রথম শব্দ ৯.৬ সেকেন্ডে আসে।
  - একটি ধীর শুভেচ্ছা ভুল ক্রমে দেখাচ্ছিল; এখন প্রতিটি লাইন যখন তৈরি হয়েছে সেই সময়ে দেখানো হয়।
