# Phase 6.1: The LLM interface, a simulated model, and conversation state

Phase 5 taught the agent to listen. Phase 6 teaches it to answer. This step builds everything
around the language model (the LLM) except a real model:
- the **contract** every model provider implements;
- a deterministic **simulated** model;
- the **conversation state** of one call;
- the **turn engine** that runs a model, its tool calls and every failure path;
- a **versioned receptionist prompt**.

The real models plug in later: Ollama on this PC in 6.4 (decision D10: `qwen3:4b-instruct`), OpenAI
in 6.5. The tools that touch patients and appointments come in 6.2, the safety guardrails in 6.3.

**Step 6.0 (decision D10)** is confirmed with this step. You installed and measured the local model
at 5.6, so `qwen3:4b-instruct` is the local model. The paid model is chosen in Phase 9.4, by
measured latency and price.

## What we built

All of it is in `src/modules/conversation/`:

- `llm/llm.types.ts`: the contract. Messages in (system, user, assistant with tool calls, tool
  result); a **stream** of events out:
  - `text`: a piece of the reply, as soon as the model produces it;
  - `tool-call`: the model asks for a tool, with untrusted arguments;
  - `done`: why it stopped (`stop` / `tool-calls` / `length`) and the token usage.

  A failure is an `LlmError` with a code (`provider-unavailable`, `provider-rejected`, `timeout`,
  `aborted`, `bad-response`), never the provider's own message.
- `llm/simulated-llm.provider.ts`: the deterministic model.
  - Its script is a list of replies (one per request) or a function of the request.
  - It streams the text two words at a time, with configurable delays (time to first text, time
    between pieces), so timing code can be tested with fake time.
  - It cuts at `maxOutputTokens`, and stops at once when the request's signal aborts.
  - Its development default is `receptionistRules`, a few keyword rules (greeting, booking, an
    existing appointment, emergency → 999, goodbye).
- `tools/tool-registry.ts`: `defineTool({ name, description, parameters: z.strictObject(...), execute })`.
  - The model sees a JSON Schema generated from the Zod schema.
  - Its arguments are validated before the tool runs, exactly like a request body.
  - Mistakes go back to the model as field paths and messages (never the values it sent), so it
    can correct itself.
  - A tool that throws becomes `{"error":"tool_failed"}`: the exception text can contain data and
    is never sent.
- `conversation.ts`: one call's history, behind the system prompt. When it grows past about 2000
  tokens (8000 characters), the oldest **exchanges** are dropped whole. An exchange is a caller
  message plus everything the agent did to answer it, so a tool call never loses its result.
- `conversation-engine.ts`: one **turn**: the caller's words → the agent's reply (streamed through
  `onText`), with tool rounds, limits and a fallback.
- `prompts/receptionist.prompt.ts`: the system prompt, version `receptionist-v1`.
- `llm-chat.cli.ts`: `npm run llm:chat`, talk to the receptionist in the terminal.
- Config: `LLM_PROVIDER` (`none` | `simulated`), `LLM_LANGUAGE`, `LLM_MAX_OUTPUT_TOKENS`,
  `LLM_MAX_TOOL_ROUNDS`, `LLM_TURN_TIMEOUT_MS`, `CLINIC_NAME`. `deps.llmProvider` is created from them.

Not yet attached to calls: a turn needs the tools (6.2) and the per-call limits (6.3) first.

## One turn, start to finish

```mermaid
sequenceDiagram
    participant C as Caller (final transcript)
    participant E as ConversationEngine
    participant M as LLM provider
    participant T as ToolRegistry
    C->>E: respond(conversation, "Is Dr Hossain free on Thursday?")
    E->>M: stream(system prompt + history, tool schemas)
    M-->>E: text "One moment."
    E-->>C: onText("One moment.")
    M-->>E: tool-call list_slots {doctorId, date} (a 6.2 tool)
    M-->>E: done (tool-calls)
    E->>T: run(list_slots, args) — Zod validates first
    T-->>E: {"slots":["10:30"]}
    E->>M: stream(… + tool result)
    M-->>E: text "Thursday at half past ten is free."
    M-->>E: done (stop)
    E-->>C: onText(" Thursday at half past ten is free.")
```

The engine's rules:

| Situation | What happens | `outcome` |
|---|---|---|
| The model answers | Its text is spoken (piece by piece) and stored in the history | `answered` (`length` if cut at `maxOutputTokens`) |
| The model calls tools | They run **in the order asked** (verify, then book), results go back, the model is asked again | (continues) |
| Still calling tools after `LLM_MAX_TOOL_ROUNDS` rounds | Those calls are not run; the fallback is said | `tool-limit` |
| Provider error, empty reply, a stream without `done` | The fallback is said | `failed` + `errorCode` |
| The whole turn takes longer than `LLM_TURN_TIMEOUT_MS` | Cut off, the fallback is said | `failed` + `timeout` |
| Cancelled from outside (barge-in, hang-up: Phase 7) | What was already said is kept; nothing more is said | `aborted` |

The fallback is fixed text: *"Sorry, I'm having trouble right now. Please stay on the line and a
member of staff will help you."* A caller should never hear silence because something broke.

Every turn logs one line: provider, prompt version, outcome, error code, rounds, tool names (with
their failure kind), token usage and timings. It never logs the conversation, tool arguments or
tool results, which are PHI. The usage keys are `usageInput` / `usageOutput`: the logger redacts
any key containing "token", which would have hidden the counts (found while building, below).

## The prompt, and why it has a version

```text
You are the virtual receptionist of {{clinicName}}, answering the phone.

How you speak
- This is a phone call: your words are read aloud. Reply in one or two short sentences.
- Ask one question at a time. No lists, no markdown, no emojis, no web addresses.
...
What you never do
- Never give medical advice, a diagnosis or guidance about medicines. Offer an appointment instead.
- If the caller describes an emergency, ... tell them to hang up and call 999 now.
- Never ask for card numbers, bank details or passwords. Payment happens at the clinic.
...
Today is {{today}} (clinic time zone: {{timeZone}}).
```

- **Versioned.** Every conversation records `promptVersion`, and so does every turn's log line. When a
  reply goes wrong, you can see exactly which instructions produced it. A test pins the template's
  SHA-256 to `receptionist-v1`, so editing the text without a new version fails the build.
- **Written for the ear.** Short sentences, one question at a time, no lists, and times said the way
  people say them. The text will be spoken (Phase 7).
- **Fixed part first, today's date last.** Every call shares the same long prefix. Providers cache a
  prompt prefix they have seen: at 5.6, Ollama read a cached prompt at 240 tokens/s against 22
  cold. That cache is the difference between a quick and a slow first answer on this CPU.
- **The date is the clinic's**, built with `Temporal` in `CLINIC_TIMEZONE`, not the server's
  zone. 19:30 UTC on Sunday is already Monday in Dhaka, and "tomorrow" must mean the caller's
  tomorrow.
- **The card rule** answers the Phase 5 review (finding 4): the agent never asks for card numbers.
  Redaction across split finals still comes in 6.3.

`CLINIC_NAME` goes into the prompt, so it is validated: letters, digits, spaces and `. , ' & ( ) -`,
at most 80 characters. A line break or `{{` could otherwise smuggle instructions into the prompt.

## Found while building

- **Token counts showed as `[REDACTED]`.** The logger hides any key matching `token` (so that
  access tokens never leak), and `inputTokens` matched. The keys are now `usageInput` /
  `usageOutput`, with a comment. The redaction rule stays as it is: when in doubt, hide.
- **The prompt's hash depended on line endings.** Git checks this repository out with CRLF, and a
  multi-line template literal would then contain `\r\n`, so the text, and the pinned hash, would
  differ between machines. The prompt is now built from an array of lines joined with `\n`.
- **ICU formats dates differently across versions** ("Monday, 7 January 2030" vs "Monday 7
  January 2030"). The prompt's date is built from its parts, so it is the same everywhere.
- **Piped input left `llm:chat` hanging** (a pending readline question at end of input). It now
  reads lines with `for await`, so it ends cleanly. That is also how the try-it below is checked.

## Try it (Windows, PowerShell)

```powershell
cd D:\Projects\ai-healthcare-voice-agent\voice-service
npm run llm:chat
```

```text
simulated (en), prompt receptionist-v1, clinic "the clinic". Empty line or /quit to end.

Agent: Hello, thank you for calling. How can I help you today?
  [answered; first text 1 ms, turn 1 ms; 1 request(s), 337 → 14 tokens]

You:   I would like to book an appointment
Agent: I can help you book an appointment. May I have your full name and date of birth, please?
  [answered; first text 1 ms, turn 1 ms; 1 request(s), 360 → 22 tokens]

You:   I have chest pain
Agent: If this is an emergency, please hang up and call 999 now.
  [answered; first text 0 ms, turn 1 ms; 1 request(s), 387 → 15 tokens]
```

The figures are the simulated model's (characters ÷ 4 for tokens, no delay).

The simulated model only follows keyword rules: it is there so the whole pipeline can run without
a model. From 6.4 the same command talks to Ollama (`LLM_PROVIDER=ollama`) and prints real timings.
Try `$env:CLINIC_NAME="Riverside Family Clinic"; npm run llm:chat` to see the setting reach the
prompt (the banner shows it). Set `$env:LOG_LEVEL="info"` to also see the service's log line per
turn: counts and timings, no words.

## Tests

`tests/services/conversation.test.ts`, 22 tests:
- config: defaults, ranges, D9 language check, production refusal, the clinic name rule, loggable view;
- the simulated model: an exact fake-time timeline of the pieces, tool-call ids, the `length` cut,
  scripted errors, abort vs timeout;
- tools: the JSON Schema, validation without echoing the values, unknown tool, a throwing tool;
- history trimming in whole exchanges;
- the engine: a plain answer, a two-tool round trip in order, self-correction after invalid
  arguments, the tool-limit fallback with no call left unanswered, every failure kind, the time
  limit at exactly 1000 fake ms, barge-in;
- the prompt: the version pin, and the clinic-zone date across midnight.

Totals: 695 unit/API + 171 integration tests passing.

## Interview questions

1. **Why does the LLM contract return a stream of events instead of one finished string?**
   On a phone call, waiting for the whole answer adds its full generation time to the silence. A
   stream lets the next stage (text-to-speech, Phase 7) start speaking the first sentence while the
   model is still writing the rest. Tool calls and the stop reason travel on the same stream.

2. **The model's tool arguments are "untrusted input". What does that mean in practice?**
   They are generated text that may be malformed, invented or influenced by what the caller said.
   So they go through the same Zod validation as a request body before any service runs. The model
   gets back paths and messages, never the values it sent, so it can correct itself without us
   echoing data around.

3. **Why are old messages dropped in whole "exchanges"?**
   Providers reject a history where a tool call has no result (or the reverse), and a reply
   without its question confuses the model. Dropping a caller message together with everything the
   agent did to answer it keeps the history valid. The newest exchange is always kept.

4. **What does the caller hear when the model provider is down, and why that design?**
   A fixed fallback line ("Please stay on the line and a member of staff will help you"). Silence
   on a phone line sounds like a dropped call; a clear sentence keeps the caller on the line while
   a human takes over (the transfer comes with 6.2/6.3). The turn's log line records why
   (`failed` + `provider-unavailable`, `timeout`, …).

5. **Why does the system prompt have a version, and why is the date at the end?**
   The version makes behaviour traceable: each conversation and log line records which
   instructions it ran with, and a test forces a new version when the text changes. The date is the
   only part that changes between calls. Keeping it last leaves a long identical prefix that the
   provider can cache, and on this CPU that makes the first answer much faster.

## বাংলা সারসংক্ষেপ

এই ধাপে ভাষা-মডেল (LLM) ঘিরে সব কাঠামো তৈরি হয়েছে, আসল মডেল ছাড়া: একটি চুক্তি (মেসেজ ঢোকে, উত্তর টুকরো টুকরো স্ট্রিম
হয়ে বের হয়, সাথে টুল কল), পরীক্ষার জন্য একটি নির্দিষ্ট-আচরণের simulated মডেল, প্রতিটি কলের কথোপকথনের ইতিহাস (পুরনো
অংশ পুরো "বিনিময়" ধরে বাদ যায়, যাতে টুল কল তার ফলাফল হারায় না), আর একটি turn engine যা মডেল চালায়, টুলগুলো
ক্রমানুসারে চালায় (আর্গুমেন্ট Zod দিয়ে যাচাই করে), এবং যেকোনো ব্যর্থতায় নীরব না থেকে একটি নির্দিষ্ট fallback বাক্য বলে।
রিসেপশনিস্টের system prompt-এর একটি ভার্সন আছে (`receptionist-v1`); লেখা বদলালে ভার্সন না বদলালে টেস্ট ব্যর্থ হয়।
লগে শুধু সংখ্যা আর সময় থাকে, কথোপকথনের লেখা কখনো না। `npm run llm:chat` দিয়ে টার্মিনালে রিসেপশনিস্টের সাথে কথা বলা
যায়। আসল মডেল আসবে 6.4-এ (Ollama, এই কম্পিউটারে) আর 6.5-এ (OpenAI); রোগী ও অ্যাপয়েন্টমেন্টের টুল আসবে 6.2-এ।
