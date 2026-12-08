# Step 5.2: The speech-to-text interface and a simulated STT

The voice agent has to know what the caller said. That is **speech-to-text (STT)**. Three kinds of
STT will exist (your plan, 2026-12-08): a **simulated** one for tests, a **free local** one on your
CPU (5.7) and a **paid** one, Deepgram (5.3, tested on recorded responses; live in Phase 9.3). This
step defines the ONE interface all three implement, builds the simulated one, and plugs it into
every call's audio, so Phase 5's later steps (storing transcripts, the transcript panel) and Phase 6
(the LLM) can be built and tested with no model and no account.

## What we built

| Where | What |
|---|---|
| `src/modules/speech/stt/stt.types.ts` | The contract: `SttProvider.open({ callId, language }, onEvent)` → `SttStream` (`sendAudio(frame)`, `finish()`, `close()`). Events: `speech-started`, `transcript` (interim or final, with `startMs`/`endMs`/`confidence`), `utterance-end` (endpointing), `error` (a code, never the provider's text) |
| `src/modules/speech/stt/stt.constants.ts` | `STT_PROVIDERS` (`none`, `simulated`; `deepgram` comes in 5.3, `local` in 5.7) and the languages each supports (D9: `simulated` → `en`) |
| `src/modules/speech/stt/simulated-stt.provider.ts` | A deterministic stand-in: loudness-based speech detection, the next line of a script per utterance, interim words while you speak, the final after 500 ms of quiet |
| `src/modules/speech/stt/stt-media-handler.ts` | The bridge from a call's Media Stream to an STT stream (one per call), passing events to a listener (5.4 stores them) and measuring the **final latency** on the wall clock |
| `src/modules/telephony/media/combine-handlers.ts` | Several audio consumers on one call (STT + the dev echo now, the agent later); one that throws is logged and skipped |
| `src/modules/telephony/audio/mulaw.ts` | `mulawRms` (frame loudness), now shared by the echo and the simulated STT |
| `src/config/` | `STT_PROVIDER` (development/test default `simulated`, production default `none`, `simulated` refused in production) and `STT_LANGUAGE` (BCP 47, default `en`, must be supported by the provider) |
| `src/dependencies.ts` | `deps.sttProvider` (`createSttProvider(config)`; tests can pass a fake) |
| `src/websocket-endpoints.ts` | Every Media Stream (Twilio's and the local voice test's) gets STT + (dev) echo, combined |

## Where STT sits

```mermaid
flowchart LR
    subgraph Transport["Transport (5.1 / 4.3)"]
      T["Twilio Media Stream"]
      V["Local voice test (browser)"]
    end
    T --> S["MediaStreamSession<br/>(same code for both)"]
    V --> S
    S --> C["combineHandlerFactories"]
    C --> H["STT media handler<br/>one SttStream per call"]
    C --> E["Dev echo (DEV_MEDIA_ECHO)"]
    H --> P{{"SttProvider (STT_PROVIDER)"}}
    P --> P1["simulated (now)"]
    P --> P2["deepgram (5.3)"]
    P --> P3["local Whisper + VAD (5.7)"]
    H -->|events| L["listener: 5.4 stores finals,<br/>broadcasts interims"]
```

The handler is the only thing that knows about calls; providers only see frames and a call ID for
their own bookkeeping. Swapping the provider is one line in the config.

## The events, in audio time

Every position is **milliseconds of audio since the stream started**, not clock time. A slow
provider gives the same positions as a fast one; only the moment the event arrives differs.

```mermaid
sequenceDiagram
    participant A as Caller audio (20 ms frames)
    participant S as STT stream
    participant L as Listener
    A->>S: frames... (quiet)
    A->>S: speech for 60 ms
    S->>L: speech-started { segment 1, atMs: 1000 }
    A->>S: speech...
    S->>L: transcript { isFinal: false, "one" }
    S->>L: transcript { isFinal: false, "one two" }  (replaces the previous)
    A->>S: speech ends at 2200 ms, then quiet
    Note over S: endpointing: 500 ms of quiet
    S->>L: transcript { isFinal: true, "one two three four five", 1000–2200 ms }
    S->>L: utterance-end { segment 1, atMs: 2700 }
```

- **Interim** results are guesses that will change ("one two" may become "won to"). Show them, never
  act on them.
- The **final** result is what the agent answers. It comes only after the provider has heard enough
  quiet to be sure the caller paused: that wait (**endpointing**) is a real part of latency.
- **utterance-end** is the signal "the caller has finished speaking": Phase 7 starts the reply there.

## The simulated STT

It cannot understand audio. It detects speech by loudness (a frame's RMS ≥ 500, 60 ms in a row, the
same rule as the dev echo) and "hears" the next line of its script: one more word per 250 ms of
speech in the interim results (never the whole line), the whole line as the final after 500 ms of
quiet, or at 15 s. Default script (fictional): *"Hello, I would like to book an appointment."*,
*"My name is Rahim Uddin."*, *"Is a doctor free on Monday morning?"*, *"Yes, half past nine works
for me."*, *"Thank you, goodbye."* So in a local voice test, whatever you say, the server "hears" a
believable receptionist call, which is exactly what Phase 6 needs to drive the LLM.

## Measuring latency honestly

The handler notes when each frame **arrived** (wall clock). When a final comes, it looks up the
arrival of the frame where the utterance's speech **ended** (`endMs`) and records `now − that`. That
figure includes the endpointing wait, because a caller really does wait for it. At the end of each
call one log line gives `frames`, `utterances`, `interims`, `finals`, `errors`,
`finalLatencyMedianMs` and `finalLatencyMaxMs`: counts and timings, **never text** (transcripts are
PHI). For the simulated STT on a real-time call the figure is ≈ 500 ms (its endpointing). 5.7 adds
the local engine's numbers next to it.

## Failure isolation

- A provider whose `sendAudio` throws: transcription stops **for that call** (logged once, counted
  as an error); the call, the echo and everything else go on.
- A listener that throws: logged once per call; events keep flowing.
- `combineHandlerFactories`: each consumer is called in its own `try`; one broken consumer never
  starves the others.
- `sendAudio` must never block: a network provider (5.3) buffers or drops inside its own stream.

## Try it (PowerShell)

```powershell
# Development defaults: STT_PROVIDER=simulated, STT_LANGUAGE=en
cd voice-service; npm run dev
# Then a call: the dashboard's Local voice test (5.1), or the simulator:
npm run simulate:call -- --fast
# In the server log, when the call ends (counts and timings only, never the words):
#   INFO Speech-to-text finished {"callId":"…","provider":"simulated","reason":"stop","frames":200,
#        "utterances":1,"interims":9,"finals":1,"errors":0,"finalLatencyMedianMs":…}
# With --fast the frames arrive faster than real time, so the latency figure is not meaningful;
# without --fast (or with the Local voice test) it is about 500 ms.

# Turn transcription off, or try a language the provider does not support:
$env:STT_PROVIDER="none"; npm run dev
$env:STT_LANGUAGE="bn"; npm run dev   # → config error: "bn" is not supported by STT_PROVIDER=simulated
```

## Tests

- `tests/services/simulated-stt.test.ts` (7): the exact event sequence and positions for one
  utterance (interims at 300/600/900/1200 ms of speech, the final at 500 ms of quiet, utterance-end);
  script lines cycled and short pauses kept inside an utterance; clicks ignored; `finish()` delivers
  the pending final and stops; `close()` stops at once; the 15 s cap; the declared language.
- `tests/services/stt-media-handler.test.ts` (5): events reach the listener with the call ID; the
  latency figure with a manual clock (exactly 500 ms); no transcript text in debug logs; a throwing
  provider stops only that call's transcription; a throwing listener is logged once; the combiner's
  order and isolation.
- `tests/api/stt-pipeline.test.ts` (5): config defaults, the production refusal, language checks, the
  loggable config; the composition root; a Twilio call and a local voice test call each feed all 200
  frames to the STT stream, which ends with a final + utterance-end.

Totals: 600 unit/API + 164 integration tests passing.

## Interview questions

1. **Why do STT events carry audio positions instead of timestamps?**
   Audio time is the same for every provider and every run, so tests are exact and transcripts line
   up with the recording. Clock time depends on how fast the provider is: that is the latency, which
   we measure separately by comparing arrival times.
2. **What is the difference between an interim and a final transcript, and what may the agent do with each?**
   An interim is the provider's current guess and can still change; it is for display (and for early
   barge-in detection). A final will not change; only finals are stored and sent to the LLM.
3. **What is endpointing and why is it part of latency?**
   Deciding that the caller has finished, by waiting for enough quiet. Too short and you cut people
   off mid-sentence; too long and every reply feels slow. The caller waits through it, so an honest
   latency figure includes it.
4. **Why does `sendAudio` return nothing and never wait?**
   It runs on every 20 ms frame of a live call. If it waited for a slow network or model, audio
   handling would stall and the call would glitch. Providers buffer or drop internally and report
   `error { retryable }`.
5. **How does the design leave room for Bangla (D9)?**
   The language is a per-provider setting (`STT_LANGUAGE`, BCP 47), and each provider declares the
   languages it supports; the config refuses a combination that cannot work, at startup, instead of
   producing garbage on a live call.

## বাংলা সারসংক্ষেপ

এই ধাপে স্পিচ-টু-টেক্সটের (STT) একটি মাত্র ইন্টারফেস তৈরি হয়েছে, যেটি সিমুলেটেড, লোকাল (5.7) আর
Deepgram (5.3) তিনটিই মেনে চলবে; কোনটি চলবে তা `STT_PROVIDER` দিয়ে ঠিক হয়। প্রতিটি কলের অডিও (Twilio
বা লোকাল ভয়েস টেস্ট, দুটোই একই পথে) একটি STT স্ট্রিমে যায়, আর স্ট্রিম ফেরত দেয় speech-started, অন্তর্বর্তী
(interim) ও চূড়ান্ত (final) ট্রান্সক্রিপ্ট এবং utterance-end; সব অবস্থান অডিও-সময়ে (ms) মাপা। সিমুলেটেড
STT অডিও বোঝে না: শব্দের জোর দেখে কথা চেনে আর একটি স্ক্রিপ্টের পরের লাইন "শোনে", ৫০০ ms নীরবতার পর final
দেয়, তাই টেস্ট প্রতিবার একই ফল দেয়। হ্যান্ডলার প্রতিটি final-এর আসল বিলম্ব (latency) মাপে, endpointing-এর
অপেক্ষাসহ, আর লগে শুধু সংখ্যা ও সময় লেখে, কখনো লেখা নয় (ট্রান্সক্রিপ্ট PHI)। ভাষা `STT_LANGUAGE` (এখন
`en`); প্রতিটি প্রোভাইডার নিজের সমর্থিত ভাষা জানায়, তাই পরে বাংলা যোগ করা সহজ।
