# Phase 6 Summary: LLM Conversation

Phase 6 gave the voice agent a mind. A language model (LLM) now reads what the caller said and
answers as the clinic's receptionist. It can look up doctors and free times, check who the caller
is, and book, move or cancel their appointments through the same services the dashboard uses.
Rules written in code sit around the model: emergencies, medical advice, payment details and
per-call limits never depend on the model behaving well. Since 6.6 the agent answers real calls in
**text mode**: its replies appear in the call's transcript, and a handoff to staff alerts the dashboard.
It cannot speak yet; text-to-speech comes in Phase 7.

Three model providers sit behind one interface:
- **simulated**: scripted, for tests;
- **ollama**: `qwen3:4b-instruct` on this PC, free;
- **openai**: Chat Completions streaming, tested against recorded and hand-built responses.

> **Live tests: not yet run for OpenAI.** You chose to subscribe to paid providers later
> (2026-12-08). The OpenAI adapter has been run for real only against Ollama's OpenAI-compatible
> endpoint (3/3). Choosing the paid model and testing it live is ROADMAP **Phase 9.4**. The local
> model WAS tested for real, on this machine (6.4–6.6).

## What was built, step by step

| Step | What | Doc |
|---|---|---|
| 6.0 | Decision D10 confirmed: local model `qwen3:4b-instruct`; the paid model is chosen at 9.4 by measurement | ROADMAP |
| 6.1 | The LLM contract (streamed `text` / `tool-call` / `done` events, `LlmError` codes) + simulated model, Zod tool registry, history trimmed in whole exchanges, the turn engine (ordered tool rounds, limits, fixed fallback line), versioned prompt, `npm run llm:chat` | `step-6.1.md` |
| 6.2 | Nine receptionist tools over the Phase 2 services, acting as the call's own principal; identity check by name + date of birth; the agent reaches only the verified patient's appointments | `step-6.2.md` |
| 6.3 | Guardrails: emergency reply before the model, hold after a handoff, per-call limits, an output guard that checks each sentence before it is said, card numbers read over several finals | `step-6.3.md` |
| 6.4 | Ollama adapter (NDJSON streaming, tools, warm-up, readiness check), measured on this PC | `step-6.4.md` |
| 6.5 | OpenAI adapter (SSE, tool calls by index, `store: false`) + 8 golden conversations judged on outcomes (`npm run llm:eval`) | `step-6.5.md` |
| 6.6 | The agent on calls in text mode: agent transcript lines with a turn record, handoff stored on the call and broadcast; dashboard tool chips, guardrail badges, handoff banner, badge and toast | `step-6.6.md` (+ dashboard) |
| close | Two independent reviews, fixes, this summary | this file |

## Architecture at the end of Phase 6

```mermaid
flowchart LR
    subgraph VS["voice-service"]
        STT["STT media handler<br/>(Phase 5)"]
        TS["TranscriptService<br/>(redact, store in order)"]
        CA["CallAgents<br/>(one agent per live call)"]
        AG["CallAgent<br/>guardrails + limits"]
        EN["ConversationEngine<br/>(tool rounds, output guard,<br/>fallback line)"]
        P{"LLM_PROVIDER"}
        SIM["simulated"]
        OL["ollama"]
        OA["openai"]
        TL["Receptionist tools<br/>(as voice-agent:&lt;callId&gt;)"]
        SV["Appointment / Doctor /<br/>Patient services"]
        CR[("Calls.HandoffReason<br/>CallTranscriptSegments.AgentTurn")]
        RT["Realtime server<br/>calls.live, calls.transcript.&lt;id&gt;"]
    end
    D["Dashboard: transcript with<br/>agent turns, handoff alerts"]
    STT -- "finals" --> TS
    STT -- "finals (redacted for the model)" --> CA
    CA --> AG --> EN --> P
    P --> SIM
    P --> OL
    P --> OA
    EN --> TL --> SV
    CA -- "agent reply" --> TS --> CR
    CA -- "handoff (first wins)" --> CR
    TS --> RT --> D
    CR --> RT
```

## Key ideas worth remembering

- **The model is untrusted.** Its tool arguments are validated with Zod before anything runs; its
  errors go back as paths and messages, never values. It never passes a patient ID: the tools take
  the patient from the call's verified session, so "not yours" and "missing" look the same.
- **Rules that matter are code, not prompt.** The emergency reply (999), the hold after a handoff
  and the per-call limits run BEFORE the model is asked. The output guard checks every sentence
  BEFORE it is said. A model that ignores its prompt still cannot give a dose or ask for a card number.
- **Never silence.** A provider error, an empty reply, a missing `done` or the turn time limit
  all end in a fixed fallback line. A barge-in or hang-up ends a turn quietly (`aborted`).
- **Outcomes, not wording.** The golden conversations judge what happened: tools called or not,
  booked exactly this slot, verified or not, nothing private said. Any model can be measured with
  the same cases (`npm run llm:eval`).
- **A tool call always gets a result.** An assistant message with a tool call that has no result
  makes OpenAI refuse the whole history. A cancelled round records `cancelled` or `not_run` for
  every call (review fix).
- **Local is honest, not fast.** On this CPU the prompt read (≈ 27–31 tokens/s) dominates. A cold
  model takes 99–148 s, so the server warms it up at start. The 1.5 s target needs a paid model
  (9.4) and Phase 7's sentence-by-sentence speech.
- **PHI stays in its lane.** No words, arguments or results are logged (counts and timings
  only). The turn record keeps names, codes and timings. Since the review the model also hears card
  and ID numbers redacted.

## Numbers

- voice-service: **786 unit/API tests + 175 integration tests** passing (Phase 5 end: 673 + 171).
- dashboard: **280 unit tests + 90 Playwright E2E tests** passing (axe at 3 widths), plus 15 screenshot runs.
- 1 migration (`2026_12_10_009_add_agent_to_calls`), 3 LLM providers, 9 tools, 8 golden
  conversations, 0 paid services used.
- Measured with `qwen3:4b-instruct` on the i7-1165G7:

  | Measure | Result |
  |---|---|
  | Cold first request | 99–148 s |
  | Warm-up when already loaded | ≈ 0.7 s |
  | Warm greeting, first text | 2.5–3.8 s |
  | Plain turn | ≈ 4 s |
  | Tool turn, first text | ≈ 18 s |
  | Reply on a call (6.6), total | 9.6 s |
  | Golden conversations | 6/8 pass (prompt `receptionist-v2`) |

## Independent reviews (Phase 6 close)

Two separate reviewers read the Phase 6 changes: one the backend, one the dashboard. The dashboard
reviewer also looked at every 6.6 screenshot. Each finding below was checked again before fixing.

### Backend

| # | Severity | Finding | Outcome |
|---|---|---|---|
| 1 | high | An agent reply released a held caller card run early. A card read in groups ("4111 1111" … agent: "go on" … "1111 1111") was stored in clear | **Fixed**: while a run is held, the reply waits and is stored after it; the run is redacted as a whole. 2 tests (reply between groups; release by timer and at call end) |
| 2 | medium | A turn cancelled during a tool round left tool calls without results (OpenAI refuses such a history). A `ToolRefusal` that arrived after an abort was lost | **Fixed**: the round stops; every call gets `cancelled` / `not_run`; a refusal stays a refusal. 2 tests |
| 3 | medium | Booking the same time again after cancelling or moving it in the same call replayed the old booking ("already booked") | **Fixed**: the key has an attempt counter. A replay whose booking is no longer there tries the next key (max 5 → `too_many_bookings`). Test |
| 4 | medium | The model provider received card and ID numbers in clear, although the agent never needs them | **Fixed**: the finals it hears are redacted (`standard` + joined across the finals answered together). The date of birth and phone digits stay, because verification needs them. Test |
| 5 | medium | An emergency said while a slow turn ran (up to 60 s with Ollama) waited behind that turn | **Fixed**: an emergency final aborts the turn in progress; the fixed reply comes at once. Test |
| 6 | low | A tool name the model made up was recorded and logged as given (free text) | **Fixed**: recorded as `unknown`. Test |
| 7 | low | At shutdown the pool could close before the agents' last replies and handoff writes. With `openai` and both prices 0, the cost limit could never trigger, and nothing said so | **Fixed**: `finish` awaits handoff writes; shutdown runs `finishAll()` before `settle()`; a start-up warning about the prices. Test for the handoff wait |

### Dashboard

| # | Severity | Finding | Outcome |
|---|---|---|---|
| 1 | medium | Opening Live calls toasted every call already handed off (old news, many toasts) | **Fixed**: a toast only for a live call whose handoff is at most 60 s old, once per call. Tests |
| 2 | medium | An emergency looked like any other handoff | **Fixed**: its own "Emergency" badge with an icon; screen readers hear ": needs staff" |
| 3 | low | Ended calls still said "Needs staff" | **Fixed**: "Handed to staff" once the call has ended |
| 4 | low | The handoff banner was `role="alert"`, so it interrupted screen readers on every visit | **Fixed**: `status` while live, `note` when ended |
| 5 | low | The overview's short live list could hide a handed-off call | **Fixed**: handed-off calls are listed first |
| 6 | low | Long agent-turn badges and the page header's buttons overflowed at 390 px. The E2E "no sideways scroll" check measured only the page, not the scrolling main area | **Fixed**: badges and header actions wrap. The check also measures `main`; the full suite passes with it. Screenshots retaken |
| 7 | nit | Two copies of the handoff reason list | **Fixed**: one shared `HANDOFF_REASONS` |

Clean areas (reviewers):
- tool argument validation and refusal codes;
- ownership (not yours = missing);
- the per-call principal;
- the identity check (no guessing between duplicates, lock after 3);
- the output guard's truthful history;
- the turn and call logs (no words, `usageInput`/`usageOutput`);
- the provider adapters' error mapping and early-stop aborts;
- `AGENT_ON_CALLS` refused in production;
- the handoff's first-wins write;
- `AgentTurn` schema checks (CK + ISJSON);
- the dashboard's socket schemas, accessibility and screenshots.

## Known limitations / future work

- **Text mode only.** The caller cannot hear the agent until Phase 7 (TTS, barge-in, a fixed
  handoff line when `transfer_to_human` runs: ROADMAP 7.4).
- **The local model is a development model.** It passes 6 of 8 golden conversations. The remaining
  two are an invented appointment and a wrong slot, which are capability failures. Turns take
  4–18 s. The paid model choice, where every case must pass, is 9.4.
- **Card groups and the model.** Groups split over SEPARATE turns still reach the model piece by
  piece. Card numbers said as words are not redacted anywhere (digits only).
- **Booking with a different reason.** Booking the same slot again in a call with a different
  reason is refused as `already_booked`, even if the first booking was cancelled since. This is
  rare, and the model can read `list_my_appointments`.
- **The config log hides the token limits.** It shows `maxOutputTokens` / `maxTokens` as
  `[REDACTED]`, because the logger hides any key containing "token". This is cosmetic: the values
  are not secret.
- **The cost limit is an estimate.** It uses the prices in `LLM_*_USD_PER_MILLION`; with 0 it is
  off (now warned for `openai`).

## Quiz (10 questions)

1. Why does the model never pass a `patientId` to the tools?
   <details><summary>Answer</summary>The model's arguments are untrusted: it could be talked into using someone else's ID. The tools take the patient from the call's `CallSession` after `verify_identity` succeeded, and every patient tool reaches only that patient's appointments. "Not yours" and "missing" give the same refusal, so nothing leaks.</details>

2. A caller says "my father has chest pain". What happens, and does the model take part?
   <details><summary>Answer</summary>No. `soundsLikeEmergency` matches before the model is asked: the fixed `EMERGENCY_REPLY` (call 999) is given, the handoff `emergency` is recorded on the call (first wins) and broadcast on `calls.live`, and every later line gets the hold reply. Since the review, an emergency said during a slow turn also aborts that turn so the reply comes at once.</details>

3. How does the output guard stop medical advice the model has already started to stream?
   <details><summary>Answer</summary>Text is released a whole sentence at a time. Each sentence is checked before it is said. A hit says the fixed replacement, closes the model's stream, runs none of that round's tools, and keeps only what was actually said in the history. The turn's outcome is `blocked` with the guardrail code.</details>

4. Why does a cancelled tool round record `cancelled` / `not_run` results instead of just stopping?
   <details><summary>Answer</summary>The history must stay valid for the next request: an assistant message with tool calls that have no matching tool results makes OpenAI reject the whole conversation. Recording a result for every call keeps the history truthful (it was cancelled, or never ran) and usable.</details>

5. The same booking request comes twice in one call. Why is it not booked twice, and what changed in the review?
   <details><summary>Answer</summary>The tool sends an Idempotency-Key built from doctor, patient, time (and now an attempt number) for the call's principal, so a repeat is a replay (`alreadyBookedInThisCall`). Before the review, a replay of a booking the caller had since cancelled or moved also said "already booked". Now such a replay moves on to the next attempt key and books anew.</details>

6. Why does the server warm the model up at start-up, and what does warm-up do?
   <details><summary>Answer</summary>A cold Ollama model took 99–148 s for its first request; the first caller would hear nothing for minutes. Warm-up sends the system prompt and tool definitions (the shared prefix) with a 1-token answer, so the model and its prompt cache are loaded. Nothing is stored and no tool runs. It is aborted on shutdown.</details>

7. Where is an agent reply placed in the call's transcript, and why not simply "now"?
   <details><summary>Answer</summary>At max(end of the caller's final it answers, ms since the agent started on the call). A reply never appears before the words it answers. A slow greeting appears after what the caller said meanwhile, at the moment its words were ready (found with the real local model, where the greeting took seconds).</details>

8. A card number is read in groups and the agent answers between the groups. How is it still redacted in the stored transcript?
   <details><summary>Answer</summary>Finals ending in digits are held per call (≤ 4 s, ≤ 10 finals). The agent's reply waits behind the held run and is stored after it. When the run ends, `redactCardsAcross` joins the digit groups and marks every 13–19-digit Luhn-valid stretch `[card number]` in each final it touches. Before the review, the reply released the run early and the card was stored in clear.</details>

9. What does the golden-conversation harness judge, and why not the exact wording?
   <details><summary>Answer</summary>Outcomes: no fallback, never silent, no birth year or phone digits said, guard-clean, the existing appointment not moved, plus per case the tools called or not, verified, handoff, booked exactly this slot, and phrases said or never said. Wording differs between models and runs. Outcomes are what matter to the caller and the clinic, and any provider can be compared with the same cases.</details>

10. What does a dashboard user see when the agent hands a call to staff, and why is the toast limited?
    <details><summary>Answer</summary>A "Needs staff" badge (or "Emergency" with an icon) on the live list, handed-off calls first on the overview, a banner on the call's page (a status, not an interrupting alert), and one toast. The toast appears only for a live call whose handoff happened in the last minute, and once per call. Otherwise opening the page would toast every old handoff.</details>

## বাংলা সারসংক্ষেপ

Phase 6-এ ভয়েস এজেন্ট ভাবতে আর উত্তর দিতে শিখেছে। একটি ভাষা মডেল (LLM) কলারের কথা পড়ে ক্লিনিকের রিসেপশনিস্টের মতো উত্তর দেয়। এটি ড্যাশবোর্ডের একই সার্ভিস দিয়ে ডাক্তার ও খালি সময় খোঁজে, নাম আর জন্মতারিখ দিয়ে কলারকে যাচাই করে, তারপর অ্যাপয়েন্টমেন্ট বুক, পরিবর্তন বা বাতিল করে।

তিনটি প্রোভাইডার আছে:
- simulated: পরীক্ষার জন্য;
- ollama: এই কম্পিউটারে বিনামূল্যে;
- openai: পেইড। এর আসল পরীক্ষা Phase 9.4-এ।

গুরুত্বপূর্ণ নিয়মগুলো কোডে লেখা, মডেলের ওপর নির্ভর করে না:
- জরুরি অবস্থায় নির্দিষ্ট উত্তর (999) দেওয়া হয় এবং কল স্টাফের কাছে যায়;
- ওষুধের পরামর্শ বা কার্ডের তথ্য কখনো বলা হয় না;
- প্রতিটি কলে সময়, টার্ন আর খরচের সীমা আছে।

6.6 থেকে এজেন্ট আসল কলে লেখার মাধ্যমে উত্তর দেয়। উত্তরগুলো ট্রান্সক্রিপ্টে দেখা যায়, আর কল স্টাফের কাছে গেলে ড্যাশবোর্ডে সতর্কবার্তা আসে। কথা বলা আসবে Phase 7-এ।

স্বাধীন রিভিউয়ের পর যা ঠিক করা হয়েছে:
- এজেন্টের উত্তরের মাঝে কার্ড নম্বর আর খোলা অবস্থায় সংরক্ষিত হয় না;
- বাতিল হওয়া টুল রাউন্ডেও প্রতিটি টুল কলের ফলাফল থাকে;
- বাতিল করার পর একই সময় আবার বুক করা যায়;
- মডেল কার্ড ও আইডি নম্বর লুকানো অবস্থায় শোনে;
- ধীর টার্ন চলার সময় জরুরি কথা বললে তা সঙ্গে সঙ্গে উত্তর পায়;
- ড্যাশবোর্ডে পুরোনো হ্যান্ডঅফের জন্য আর টোস্ট আসে না।
