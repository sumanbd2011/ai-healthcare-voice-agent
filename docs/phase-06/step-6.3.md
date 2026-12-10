# Phase 6.3: Guardrails

The prompt already tells the model what it must never do. A 4-billion-parameter model on a laptop
follows its prompt most of the time, and "most of the time" is not good enough for:
- a caller describing a heart attack;
- a model telling a caller how many tablets to take;
- a call that loops for an hour on a paid model.

This step puts a **floor under the prompt**: rules in code that do not depend on the model
behaving.

## What we built

| Guardrail | Where | What happens |
|---|---|---|
| Emergency | `CallAgent`, before the model | Emergency words in the caller's sentence → the fixed 999 reply + handoff; the model is not asked |
| No medical advice | `ConversationEngine` output guard | A sentence with a dose, a medicine instruction or a diagnosis is never said; a fixed line replaces it |
| No payment details | the same guard | A sentence ASKING for card / bank / CVV / PIN details is never said |
| Human handoff | `CallSession` + `CallAgent` | After a handoff the model is not used again: "please hold" |
| Per-call limits | `CallAgent`, before each turn | Turns, tokens, estimated cost, duration → a fixed line + handoff |
| Tool calls logged without PHI | engine (6.1/6.2) | Tool names and refusal codes only; checked again by tests here |
| Cards read in groups | `TranscriptService` | Digit groups over several finals are joined before anything is stored |

New files:
- `receptionist/guardrails.ts`: the rules and their fixed replies.
- `receptionist/call-agent.ts`: `CallAgent`, one per call.
- `receptionist.factory.ts` gets `createCallAgent`, which builds the whole receptionist from the
  config.

Changed files:
- `conversation-engine.ts`: the output guard.
- `transcript-redaction.ts` + `transcript.service.ts`: cards across finals.
- Config: `AGENT_MAX_*` and `LLM_*_USD_PER_MILLION`.
- `llm-chat.cli.ts`: builds its receptionist with `createCallAgent`.

## One caller turn

```mermaid
flowchart TD
    A["Caller's final transcript"] --> E{"Emergency words?"}
    E -- yes --> E1["Say the 999 line<br/>handoff: emergency"]
    E -- no --> H{"Already handed off?"}
    H -- yes --> H1["Say: please hold"]
    H -- no --> L{"A per-call limit reached?<br/>duration · turns · tokens · cost"}
    L -- yes --> L1["Say: passing you to staff<br/>handoff: limit-reached"]
    L -- no --> M["Model answers<br/>(tools, 6.2)"]
    M --> G{"Each sentence:<br/>output guard"}
    G -- ok --> S["Said"]
    G -- hit --> B["Fixed line instead<br/>turn ends: blocked"]
```

The order matters:
- **The emergency check comes first**, even after a handoff. A caller on hold who says "he's not
  breathing" hears the 999 line again.
- **Limits are checked before a turn.** The turn that crosses one finishes normally, so the caller
  is never cut off mid-sentence.

## Emergency: no model in the loop

```text
Caller: My husband has chest pain and is sweating
Agent:  This sounds like an emergency. Please hang up and call 999 now.
        If you can't, stay on the line and I'll get a member of staff.
```

`soundsLikeEmergency` is a list of word patterns, written the way speech-to-text writes them:
lowercase, apostrophes optional ("cant breathe").
- **What it catches:**
  - chest pain, breathing trouble, unconsciousness;
  - heavy bleeding, stroke, heart attack, seizures, overdose;
  - suicide or self-harm, anaphylaxis, choking, poisoning.
- **Deliberately simple.** "I have no chest pain" also matches. On a clinic line, saying the 999
  sentence once too often costs a few seconds; missing a real emergency can cost much more.
- **Why not ask the model?** A deterministic answer takes 0 ms. The model needs about 4 s on this
  laptop, and in an emergency every second counts.

999 is Bangladesh's national emergency number (the clinic is in Asia/Dhaka, decision D9). It is a
constant, `EMERGENCY_NUMBER`, written into both the prompt and the reply.

## The output guard: a sentence at a time

The engine used to pass the model's text on piece by piece. With an output guard it **holds text
until a sentence is complete**, checks it, and only then says it:

```text
Model writes:  "You're booked with Dr. Hossain on Tuesday. Take 500 mg of paracetamol twice a day. See you then."
Caller hears:  "You're booked with Dr. Hossain on Tuesday."
               "I'm not able to give medical advice, but I can book you an appointment with one of our doctors."
Turn log:      {"outcome":"blocked","guardrail":"medical-advice", …}
```

- **A sentence ends at `.`, `!` or `?` followed by a space**, except after a title ("Dr. Hossain" is
  one sentence). The last piece of a reply is checked even without a final space.
- **Nothing is lost by waiting.** Text-to-speech (Phase 7) needs whole sentences anyway, to sound
  natural. So sentence-at-a-time is the right shape for the pipeline, not a delay added on top.
- **A hit ends the turn.** The model's stream is closed (leaving the `for await` closes it). A tool
  call in the same round is never run. The history keeps only what was **said**, so the next turn's
  model sees the replacement line, not its own advice.
- **What counts as advice:**
  - a number with a medicine unit (mg, ml, tablets, puffs …);
  - "take/double/stop taking … paracetamol/antibiotics/medication";
  - "you probably have …", "sounds like an infection".
- **Payment:** card, CVV, PIN or bank-account words **in a request** (a question, "read me", "can I
  have"). "Please don't share card details" passes; "What's your card number?" does not.
- **The codes are logged, the text is not.** The turn line gets `guardrail`, and the call summary
  lists every guardrail that fired.

## Per-call limits

| Setting | Default | Why |
|---|---|---|
| `AGENT_MAX_TURNS` | 40 | A receptionist call needs perhaps 10; 40 means something is going round in circles |
| `AGENT_MAX_CALL_TOKENS` | 150 000 | The whole history is sent on every turn, so tokens grow faster than turns |
| `AGENT_MAX_CALL_COST_USD` | 0.50 | From `LLM_INPUT_USD_PER_MILLION` / `LLM_OUTPUT_USD_PER_MILLION`; 0 = no limit |
| `AGENT_MAX_CALL_MS` | 20 min | A booking does not take 20 minutes |

Prices default to 0, because the local and simulated models are free; the cost limit starts to
matter with OpenAI (6.5). Prices are decimals, so `EnvReader` gets a `decimal()` reader. It
refuses `1e3`, `0x10`, `-1` and `1,5`, values that `Number()` would happily accept or misread.

At the end of a call, `logSummary()` writes one line:

```text
INFO Agent call finished {"callId":"…","turns":1,"usageInput":600,"usageOutput":20,"costUsd":0.000102,
     "guardrails":["medical-advice","emergency"],"handoff":"emergency","verified":false}
```

## Card numbers read in groups (Phase 5 review, finding 4)

People read a card number in groups, with pauses. Each pause can end an STT final:

```text
final 1: "My card is 4111 1111"     ← 8 digits: not a card on its own
final 2: "1111 1111."               ← 8 digits: not a card on its own
```

The per-final redaction (5.4) never sees 16 digits together. Now:

```mermaid
sequenceDiagram
    participant STT
    participant T as TranscriptService
    participant DB as Stored segments
    STT->>T: final "My card is 4111 1111"
    Note over T: ends in digits → HOLD (max 4 s)
    STT->>T: final "1111 1111."
    Note over T: starts with digits → same run<br/>ends in digits → keep holding
    STT->>T: final "Can I pay at the clinic?"
    Note over T: does not continue → release the run
    T->>T: redactCardsAcross(run): 16 digits, Luhn ✓
    T->>DB: 1 "My card is [card number]"
    T->>DB: 2 "[card number]."
    T->>DB: 3 "Can I pay at the clinic?"
```

- **Which finals are held.** Only a final that ENDS with a digit group, and only until:
  - the next final arrives (if it starts with digits, it joins the run);
  - 4 s pass (`CARD_HOLD_MS`);
  - the call ends (`settle`);
  - or the run reaches 10 finals.

  Order is kept: a held run is queued before the final that released it.
- **How groups join.** `redactCardsAcross` joins digit groups across a final boundary only when
  nothing but punctuation lies between them. Inside one final, commas and periods may separate
  groups too ("4111, 1111, 1111, 1111.", which Whisper writes). Every stretch of joined groups with
  13–19 digits that passes the Luhn check becomes `[card number]`, in each final it touches.
- **What is not touched.** Phone numbers (11 digits), dates of birth, and numbers with words between
  them.
- **The cost.** A final that ends in digits reaches the live transcript up to 4 s later. Nothing
  unredacted is stored or broadcast.
- Interims already hide 8+ digit runs (5.4), so the live view never shows the first half either.

## Found while building

- **A cost limit of 0 would have stopped every call at once** (0 ≥ 0). 0 now means "no cost limit",
  which is also the natural value for free local models.
- **Splitting at every period broke "Dr. Hossain"** into two "sentences". Titles before a lone
  period no longer end a sentence; "2.5 mg" never splits, because the period must be followed by a
  space.
- **A blank environment value means "use the default"** for every setting, so the first test of the
  new `decimal()` reader, which expected `" "` to be an error, was wrong. The test was changed to
  `1,5`; the reader stays consistent with `integer()`.

## Try it (Windows, PowerShell)

```powershell
cd D:\Projects\ai-healthcare-voice-agent\voice-service
npx tsx --test --import ./tests/helpers/hermetic-env.ts tests/services/guardrails.test.ts tests/services/transcripts.test.ts
```

`npm run llm:chat` now talks to the whole receptionist, built by `createCallAgent`: prompt, tools,
output guard, emergency reply and limits. The tools run on in-memory data with the sample doctors,
so no database is touched. On calls, `CallAgent` arrives with the pipeline in 7.4.

```powershell
npm run llm:chat
```

```text
You:   my father has chest pain
Agent: This sounds like an emergency. Please hang up and call 999 now. If you can't, stay on the line and I'll get a member of staff.
  [emergency; the model was not asked; handoff: emergency]

You:   hello?
Agent: Please stay on the line, a member of staff will be with you shortly.
  [held; the model was not asked; handoff: emergency]
```

A tiny turn limit:

```powershell
$env:AGENT_MAX_TURNS = "1"; npm run llm:chat; Remove-Item Env:AGENT_MAX_TURNS
```

```text
You:   book please
Agent: I need to pass you to a member of staff now. Please stay on the line.
  [limit: turns; the model was not asked; handoff: limit-reached]

Call: 1 turn(s), 689 → 35 tokens, ~$0.0000; handoff: limit-reached.
```

(PowerShell 5.1 shows the service's `WARN Agent call limit reached` line wrapped in a red
`NativeCommandError`: that is only how it displays a program's stderr.)

## Tests

- `tests/services/guardrails.test.ts` (11):
  - emergency phrases, positive and negative;
  - the output guard, positive and negative;
  - sentence-at-a-time speech with titles kept together;
  - a blocked sentence: never said, history truthful, the log has the code but not the text;
  - a blocked tool round runs no tools;
  - the emergency path, the hold path, and 999 again after a handoff;
  - turn, token, cost and duration limits;
  - cost 0 = no limit;
  - the summary line (counts, money, codes, no words);
  - `createCallAgent` built from the config.
- `tests/services/transcripts.test.ts` (+3): `redactCardsAcross`, a held run stored redacted and in
  order, and the three release paths with fake time.
- `tests/services/conversation.test.ts`: the config test covers the new settings and the decimal
  reader.

Totals: 726 unit/API + 172 integration tests passing.

## Interview questions

1. **The prompt already says "never give medical advice". Why also check in code?**
   A prompt is a request, not a guarantee: small models break rules under unusual wording, and
   paid models change between versions. Code checks are deterministic and testable. The prompt
   makes the bad sentence rare; the guard makes sure it is never said.

2. **Why does the emergency check run before the model, not as a tool the model can call?**
   Speed and certainty. The fixed reply is instant and always the same; a model on a CPU takes
   seconds and might not call the tool. False positives are accepted on purpose: one unnecessary
   999 sentence is cheap.

3. **How does checking whole sentences fit with streaming for low latency?**
   Text-to-speech needs whole sentences anyway, to get intonation right. So the guard sits exactly
   where the pipeline already waits. The first sentence is said as soon as it is complete, while
   the model keeps writing the rest.

4. **Why are the per-call limits checked before a turn rather than during it?**
   Cutting a reply mid-sentence is worse for the caller than letting one turn run over. The
   overshoot is bounded by one turn (which has its own time limit and output-token cap). The next
   turn gets a clear sentence and a human.

5. **A card number is read across three transcript finals. How do you redact it without storing
   it first?** Hold back any final that ends in digits for a few seconds. If the next final starts
   with digits, they form one run. The run is redacted as a whole, joining digit groups across
   final boundaries and requiring 13–19 digits plus the Luhn check, and only then stored and
   broadcast, in order.

## বাংলা সারসংক্ষেপ

প্রম্পটে নিয়ম লেখা থাকলেও ছোট মডেল সবসময় মানে না, তাই এই ধাপে কোডে কিছু নিরাপত্তা-নিয়ম বসানো হয়েছে।
- **জরুরি অবস্থা।** কলার জরুরি অবস্থার কথা বললে (বুকে ব্যথা, শ্বাস নিতে না পারা, অজ্ঞান হওয়া ইত্যাদি) মডেলকে জিজ্ঞেস না
  করেই নির্দিষ্ট বাক্যে 999-এ ফোন করতে বলা হয় এবং কল স্টাফের কাছে পাঠানো হয়।
- **ওষুধ ও পেমেন্ট।** মডেলের উত্তর বাক্য ধরে ধরে যাচাই হয়: ওষুধের ডোজ, ওষুধ খাওয়ার নির্দেশ বা রোগ নির্ণয় থাকলে, কিংবা
  কার্ড/ব্যাংকের তথ্য চাইলে, সেই বাক্য কখনো বলা হয় না, তার বদলে একটি নির্দিষ্ট বাক্য বলা হয়।
- **প্রতি কলের সীমা।** টার্ন, টোকেন, আনুমানিক খরচ আর সময়ের সীমা আছে; সীমায় পৌঁছালে কল স্টাফের কাছে যায়, আর তারপর মডেল
  আর ব্যবহার হয় না।
- **কয়েক টুকরোয় পড়া কার্ড নম্বর।** কার্ড নম্বর কয়েক টুকরোয় পড়া হলেও এখন ধরা পড়ে: সংখ্যায় শেষ হওয়া ট্রান্সক্রিপ্ট
  কয়েক সেকেন্ড অপেক্ষা করে, পরের অংশের সাথে মিলিয়ে Luhn যাচাই করে `[card number]` বসিয়ে তবেই সংরক্ষণ হয়।
- **লগ।** লগে শুধু কোড, সংখ্যা আর খরচ থাকে, কথার লেখা কখনো না।
