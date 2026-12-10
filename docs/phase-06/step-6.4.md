# Phase 6.4: The local model through Ollama

Until now the receptionist talked through a keyword-rule stand-in. This step connects it to a real
language model running on this laptop: **qwen3:4b-instruct** in Ollama (decision D10, installed at
5.6). It costs nothing, needs no account, and keeps the conversation on the machine. We measured
what that means for latency.

## What we built

- **`src/modules/conversation/llm/ollama/ollama-llm.provider.ts`** has two parts:
  - **`createOllamaLlmProvider`** is the `LlmProvider` for Ollama's streaming `POST /api/chat`.
    - It reads the NDJSON answer line by line, even when a line arrives in two pieces.
    - Every request sends `think: false`, temperature 0, `num_predict` and `keep_alive`.
    - When the engine stops reading (barge-in, output guard), it aborts the request.
    - Failures become `LlmError` codes; Ollama's own error text is never passed on.
  - **`createOllamaHealthCheck`** is a `/health/ready` check named `language-model`: Ollama answers
    and the model is installed.
- **Config:**
  - `LLM_PROVIDER=ollama`;
  - `OLLAMA_URL`: https, or plain http only to loopback (the conversation is PHI);
  - `OLLAMA_MODEL` and `OLLAMA_KEEP_ALIVE`;
  - `LLM_TURN_TIMEOUT_MS` now defaults to **60 s with Ollama** (20 s otherwise).
- **`ConversationEngine.prefill` / `CallAgent.warmUp()`:** load the model and its prompt cache before
  the first caller speaks.
- **`LlmError.detail`:** a fixed reason code (`HTTP_404`, `MODEL_MISSING`, …) for logs and readiness.
- **`npm run llm:chat`:**
  - warms up first;
  - with `LLM_PROVIDER=ollama` it is a real conversation, real tools included;
  - two input bugs fixed (below).
- **Recorded fixtures** `fixtures/ollama/*.json`: real answers from this machine's Ollama 0.40.21,
  replayed by the fake server `tests/helpers/fake-ollama.ts`.

## How a turn travels

```mermaid
sequenceDiagram
    participant E as ConversationEngine
    participant P as Ollama adapter
    participant O as Ollama (127.0.0.1:11434)
    E->>P: stream(messages, tools, maxOutputTokens)
    P->>O: POST /api/chat {stream: true, think: false, temperature 0, num_predict}
    O-->>P: {"message":{"content":"We"},"done":false}
    P-->>E: text "We"
    O-->>P: {"message":{"content":" have"},"done":false}
    P-->>E: text " have"
    Note over O,P: … one token per line …
    O-->>P: {"done":true,"done_reason":"stop","prompt_eval_count":239,"eval_count":19}
    P-->>E: done (stop, usage 239 → 19)
```

What we learned from recording real answers (the fixtures):
- **Tool calls arrive whole**, usually in the final `done` line, with Ollama's own id and the
  arguments already as an object.
- **`done_reason` stays `"stop"` even after a tool call**, so the adapter reports `tool-calls`
  whenever it saw one.
- **A tool result goes back** as `{"role":"tool","tool_name":…,"tool_call_id":…}`.
- **An unknown model** answers HTTP 404 with `{"error":"model '…' not found"}`. The adapter turns
  that into `provider-rejected` (retrying will not help); 5xx and refused connections become
  `provider-unavailable`.

### Why temperature 0 and `think: false`

- **Temperature 0:** the same question gets the same answer. Tool use is more reliable, and the
  golden-conversation tests of 6.5 stay stable.
- **`think: false`:** the model must not "reason aloud" first. Every reasoning token costs about
  0.13 s on this CPU before the caller hears anything.

## Measured on this machine (i7-1165G7, CPU only)

The whole receptionist: the `receptionist-v1` prompt plus nine tool schemas, **2,629 prompt tokens**
before the caller says anything.

| What | Time |
|---|---|
| First request, model not loaded (no warm-up) | **99 s** to the first word |
| Warm-up (`prefill`) from cold: load + read the 2,629-token prefix | **104 s** |
| Greeting after the warm-up | first text **2.4–2.5 s**, whole turn 4.1–4.4 s |
| A plain question ("thank you, goodbye") | first text **4.0 s**, turn 5.0 s |
| A question answered from the prompt (today's date) | first text 9.1 s |
| A turn with one tool round (`find_doctors`) | first text **17.9 s**, turn 20.4–20.6 s (2 requests) |
| Emergency sentence (6.3, no model) | 0 ms |

From the raw API (the fixtures):
- reading a new prompt: **≈ 27–31 tokens/s**;
- generating: **≈ 7–8 tokens/s**;
- a prompt prefix already in Ollama's cache: essentially free (206 of 239 tokens were cached).

What this means:
- **Prompt reading dominates.** Every new token in the history (the caller's words, a tool result's
  JSON) costs about 35 ms to read. The `find_doctors` result with GUIDs is most of the 18 s of a
  tool round. Shorter tool results are cheap latency wins, and 6.5 will measure them.
- **Warm-up is essential.** Without it the first caller waits 99 s. The fixed part of the prompt
  comes first and today's date last (6.1), so the cached prefix is shared by every call on the
  same day.
- **Local is for development.** The roadmap target is p50 < 1.5 s from the end of speech to the
  first audio. A tool turn here takes about 18 s. That confirms the 5.6 conclusion: real latency
  needs the paid providers (OpenAI 6.5 / Phase 9.4). The local model proves the whole pipeline
  for free.
- **The default turn timeout of 20 s** would have cut every tool round with the fallback line. With
  Ollama it is now 60 s; an explicit `LLM_TURN_TIMEOUT_MS` still wins.

The model did well on behaviour:
- it called `find_doctors` for "a skin doctor" and named the seeded dermatologist;
- it read today's date from the prompt correctly;
- it declined "what should I take for a headache?" by itself (the prompt rule; the 6.3 guard had
  nothing to stop).

## Found while building

- **`llm:chat` crashed** when piped input ended during a slow turn (`ERR_USE_AFTER_CLOSE`: prompting
  a closed readline). It now checks first. With the instant simulated model this never happened.
- **`llm:chat` lost piped lines** that arrived during the greeting. readline's async iterator only
  starts listening when it is created, so the iterator is now created before the warm-up.
- **The fake server kept counting replies across tests.** Assigning a new script now starts it from
  its first reply.

## Try it (Windows, PowerShell)

Ollama must be running with the model (installed at 5.6):

```powershell
curl.exe -s http://127.0.0.1:11434/api/tags
cd D:\Projects\ai-healthcare-voice-agent\voice-service
$env:LLM_PROVIDER = "ollama"; npm run llm:chat; Remove-Item Env:LLM_PROVIDER
```

```text
ollama (en), prompt receptionist-v1, clinic "the clinic". Empty line or /quit to end.
Loading the model and its prompt cache … ready in 103.9 s.

Agent: Hello, this is the clinic reception. How can I help you today?
  [answered; first text 2491 ms, turn 4411 ms; 1 request(s), 2629 → 16 tokens]

You:   I'd like to book with a skin doctor please
Agent: Dr. Elif Demir is a dermatologist who accepts new patients. Would you like to book an appointment with her?
  [answered; first text 17890 ms, turn 20421 ms; 2 request(s), 5436 → 50 tokens; tools: find_doctors]
```

The tools run on in-memory sample doctors, so no database is touched. The sample doctors have no
weekly hours, so `list_slots` finds nothing. A second run within `OLLAMA_KEEP_ALIVE` (30 min) skips
the 100 s load.

With the server running and `LLM_PROVIDER=ollama` in `.env`, readiness includes the model:

```powershell
curl.exe -s http://localhost:3000/api/v1/health/ready
```

## Tests

`tests/services/ollama-llm.test.ts` (11) runs against the fake Ollama server with the recorded
answers:
- config: defaults, the private-URL rule, names, the loggable view, the 60 s default;
- the request body sent;
- a recorded tool call;
- a recorded reply with every line cut across two TCP writes;
- `length`, and a call without an id;
- seven failure kinds, none of which leaks Ollama's text;
- aborted vs timeout, and an early stop that closes the request;
- a whole engine turn: recorded tool call → our tool → recorded reply, with the tool result sent
  back under the right call id;
- the warm-up request;
- readiness: OK, model missing, untagged name, connection refused.

Totals: 737 unit/API + 172 integration tests passing.

## Interview questions

1. **Why does the adapter abort its HTTP request when the engine stops reading early?**
   A local model keeps generating for the abandoned answer and holds the CPU, and the next turn
   would wait behind it. Closing the request is how Ollama learns to stop. The generator's
   `finally` aborts an internal controller, so this works however the consumer leaves (break,
   throw, output guard).

2. **The first request took 99 s and the next one 2.5 s. What happened in between?**
   The model had to be loaded, and the 2,629-token prompt prefix read at about 27 tokens/s. Ollama
   then keeps the model in memory (`keep_alive`) and caches the processed prefix, so a request
   sharing that prefix only reads its new tokens. That is why the warm-up exists, and why the
   prompt puts the per-call date last.

3. **How do you test an adapter for a model that takes minutes and gives slightly different
   answers?** Record real answers once (fixtures, labelled as recordings) and replay them from a
   fake server over real HTTP. That covers the parsing, chunk boundaries, errors and cancellation,
   deterministically and in milliseconds. The live model is used for measuring, not for the test
   suite.

4. **Why is `provider-rejected` (404) treated differently from `provider-unavailable` (500,
   refused)?** A 4xx means our request or configuration is wrong (e.g. the model is not
   installed), and retrying will never help: it needs a person. A 5xx or a refused connection may
   pass. Phase 7 can retry or fall back for those.

5. **Local tool turns take about 18 s. Is the local adapter useless for a voice agent?**
   Not for its purpose. It runs the real pipeline, real tool calls and real guardrails for free,
   and it is honest about latency. Production latency targets need a fast hosted model (6.5,
   Phase 9.4), and because both sit behind one `LlmProvider` interface, switching is a config
   change.

## বাংলা সারসংক্ষেপ

এই ধাপে রিসেপশনিস্টকে এই কম্পিউটারে চলা আসল ভাষা-মডেলের (Ollama-তে qwen3:4b-instruct) সাথে যুক্ত করা হয়েছে, কোনো
অ্যাকাউন্ট বা খরচ ছাড়া।
- **অ্যাডাপ্টার।** Ollama-র স্ট্রিমিং উত্তর লাইন ধরে পড়ে, টুল কল চালায়, ত্রুটিকে কোডে বদলায় (Ollama-র নিজের লেখা কখনো
  বাইরে যায় না), আর কলার কথা বললে অনুরোধ বন্ধ করে দেয় যাতে মডেল বৃথা কাজ না করে।
- **পরীক্ষা।** আসল উত্তর রেকর্ড করে নকল সার্ভার দিয়ে আবার চালানো হয়, তাই কোনো মডেল ছাড়াই দ্রুত হয়।
- **মাপা ফল।** ঠান্ডা অবস্থায় প্রথম উত্তরে ৯৯ সেকেন্ড লাগে (মডেল লোড আর ২৬২৯ টোকেনের প্রম্পট পড়া), তাই এখন আগে
  warm-up হয়; তারপর অভিবাদন ২.৫ সেকেন্ডে আসে, কিন্তু একটি টুল-সহ টার্নে প্রায় ১৮ সেকেন্ড লাগে।
- **সিদ্ধান্ত।** লোকাল মডেল ডেভেলপমেন্টের জন্য ভালো, কিন্তু ১.৫ সেকেন্ডের লক্ষ্যের জন্য পেইড প্রোভাইডার লাগবে
  (6.5 / Phase 9)। Ollama-র জন্য টার্নের সময়সীমা এখন ৬০ সেকেন্ড।
