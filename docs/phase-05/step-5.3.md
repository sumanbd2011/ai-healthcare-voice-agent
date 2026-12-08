# Step 5.3: The Deepgram streaming adapter

Deepgram is the **paid** speech-to-text service in the plan (your plan, 2026-12-08: build every paid
adapter now, test it on recorded or simulated responses, and run the live test later in Phase 9.3).
This step adds `STT_PROVIDER=deepgram`. It implements the same `SttProvider` interface as the
simulated STT from 5.2, so nothing else in the service changes: the call's audio goes in and the same
`speech-started` / `transcript` / `utterance-end` / `error` events come out.

No Deepgram account was used. The adapter is tested in two ways:

1. **Message fixtures** (`fixtures/deepgram/*.json`). I built them by hand from the message shapes in
   Deepgram's documentation. They are **not recordings of the live API**, and each file says so in its
   `source` field. Phase 9.3 records real ones with `npm run stt:check -- --record`.
2. **A fake Deepgram server** (`tests/helpers/fake-deepgram.ts`): a local WebSocket server at
   `ws://127.0.0.1:<port>/v1/listen`. It records the Authorization header, the query and every frame.
   It can refuse the handshake (401, 503), drop the connection, or stay silent.

## What we built

| Where | What |
|---|---|
| `src/modules/speech/stt/deepgram/deepgram-messages.ts` | Zod schemas for Deepgram's server messages (`Results`, `SpeechStarted`, `UtteranceEnd`, `Metadata`, `Error`). They are loose: new fields are ignored, and an unknown type or bad JSON gives `null`. Also the `KeepAlive` and `CloseStream` control messages |
| `src/modules/speech/stt/deepgram/deepgram-assembler.ts` | `DeepgramResultAssembler`: Deepgram messages → our events. It joins `is_final` pieces into one final, ends an utterance at `speech_final` or `UtteranceEnd`, adds the reconnection offset, and drops replayed duplicates. Pure: no timers, no sockets |
| `src/modules/speech/stt/deepgram/deepgram-stt.provider.ts` | `DeepgramSttStream`: the connection. It handles the buffer, sending, KeepAlive, ping watchdog, reconnecting with backoff, paced replay, and `finish()` via `CloseStream` |
| `src/modules/speech/stt/stt-provider.factory.ts` | `case "deepgram"` (the factory now receives the whole `SpeechConfig`) |
| `src/modules/speech/stt/stt-check.cli.ts` | `npm run stt:check`: plays a WAV through the configured provider and prints the events plus the final latency. `--record` saves Deepgram's raw messages as a fixture |
| `src/config/` | `DEEPGRAM_API_KEY` (a required secret, never logged), `DEEPGRAM_MODEL` (`nova-3`), `DEEPGRAM_LISTEN_URL` (`wss://` only in production), `DEEPGRAM_ENDPOINTING_MS` (300), `DEEPGRAM_UTTERANCE_END_MS` (1000) |
| `fixtures/deepgram/` | Two fixtures built from the documented shapes: one where `speech_final` ends the utterance, one where `UtteranceEnd` is the fallback |

## The connection, step by step

```mermaid
sequenceDiagram
  participant Call as Call audio (Media Stream)
  participant S as DeepgramSttStream
  participant DG as Deepgram (wss /v1/listen)
  participant A as Assembler
  S->>DG: upgrade, Authorization: Token <key><br/>?encoding=mulaw&sample_rate=8000&interim_results=true&endpointing=300&utterance_end_ms=1000&vad_events=true…
  Call->>S: 20 ms μ-law frame (sendAudio, never blocks)
  S->>DG: binary frame (kept in the buffer too)
  DG-->>S: SpeechStarted / Results (interim, is_final, speech_final) / UtteranceEnd
  S->>A: parsed message
  A-->>Call: speech-started, transcript (interim/final), utterance-end
  Note over S,DG: idle ≥ 3 s → {"type":"KeepAlive"} · every 1 s → ping
  Call->>S: stop (finish)
  S->>DG: {"type":"CloseStream"}
  DG-->>S: last Results, Metadata, close
  S->>A: flush (end any open utterance)
```

- **Audio format.** Twilio's audio is sent as it is: μ-law, 8 kHz, mono. There is no conversion and
  no extra delay.
- **Interim vs final.** Deepgram's `is_final` means "this stretch of text will not change". Long
  speech is finalized in several pieces. `speech_final` means "the speaker paused" (endpointing,
  `DEEPGRAM_ENDPOINTING_MS` of quiet). Our **final** is all the pieces of the utterance joined
  together. Our **interims** always show the whole utterance so far: the settled pieces plus the
  current guess.
- **`UtteranceEnd` as a fallback.** Background noise can stop `speech_final` from ever firing.
  Deepgram's documented fallback is `UtteranceEnd`, which comes from word timings after
  `DEEPGRAM_UTTERANCE_END_MS`. We end the utterance there. `last_word_end: -1` means there is nothing
  to end, and we ignore it.
- **KeepAlive.** Deepgram closes a stream after about 12 s with nothing from the client. During
  silence (for example while the agent is speaking) we send `KeepAlive` every 3 s.

## Reconnection without losing words

```mermaid
flowchart TD
  A[Audio frame arrives] --> B[Append to buffer<br/>position += 20 ms]
  B --> C{Connected?}
  C -- yes, no backlog --> D[Send now]
  C -- yes, backlog --> E[Queue behind the replay]
  C -- no --> F[Keep in buffer]
  G[Connection drops / watchdog: no frame for 3 s] --> H[error provider-unavailable, retryable: once per outage]
  H --> I[Backoff 0.25 / 0.5 / 1 / 2 / 4 / 8 s ± 20 % jitter]
  I --> J{Connected?}
  J -- 401/402/403/400 --> K[error provider-rejected, not retryable: STT stops for this call]
  J -- other failure --> I
  J -- all attempts used --> L[error provider-unavailable, not retryable]
  J -- yes --> M[Replay buffer from the last final position<br/>at ≤ 1.25× real time]
  M --> N[Offset = replay start; duplicate finals dropped]
```

- **What is kept:** the audio after the last **final** position (`confirmedMs`), at most 60 s.
  Older audio is lost in a very long outage, and we report that once as `audio-dropped`.
- **Times restart at 0 on every new connection.** The assembler adds the audio position of the
  replay's first byte (the *connection offset*), so events stay in call audio time.
- **Duplicates.** The replay includes audio Deepgram may already have finalized. A result that ends
  at or before the committed position is dropped.
- **Pacing.** Deepgram asks for at most 1.25× real time. The pump sends the backlog with a time
  credit, so unused credit carries over and the average never exceeds the limit. Live audio queues
  behind the backlog, so the order is always kept.
- **Silent drops.** A dead network path can leave the socket "open" while nothing arrives. We ping
  every second. If no frame (message or pong) has arrived for 3 s, we close the socket and reconnect.
- **A refused key is not retried.** A handshake answer of 400/401/402/403 will not get better on
  retry. That call's transcription stops with `provider-rejected`. The call itself carries on (the
  media handler isolates STT failures, 5.2).

These rules come from Deepgram's documentation (reconnection, KeepAlive, CloseStream, the 1.25× replay
limit, timestamps restarting per connection). Their close codes and error bodies are not documented
precisely, so the adapter does not depend on them. It looks only at the handshake HTTP status and at
whether the socket is still alive.

## Secrets and PHI

- The API key travels only in the `Authorization: Token …` header. It is never in the URL, never in a
  log line (the config log shows `deepgram: { model, host }`), and never in an error. The tests check
  the captured log output for the key.
- Transcript text is PHI. The adapter never logs it. The pipeline test checks that the words Deepgram
  returned do not appear in the logs. `Error` messages from Deepgram become a bare code
  (`provider-rejected`), never their description.
- `stt:check` prints transcript text to **your console** for your own test audio. It refuses
  `NODE_ENV=production`. Use fictional speech only.

## Try it (PowerShell, no account)

```powershell
cd voice-service
# 1. A speech WAV from Windows' built-in voice (8 kHz mono, fictional words, nothing to install):
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(8000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$s.SetOutputToWaveFile("$env:TEMP\stt-check.wav", $f); $s.Speak("Hello, I would like to book an appointment."); $s.Dispose()

# 2. Through the simulated STT (the default in development): real time, so the latency is real.
npm run stt:check -- --audio $env:TEMP\stt-check.wav
#      1 ms  #1 speech started at 140 ms
#    ...     #1 interim [140–1160 ms]  Hello, I
#   4805 ms  #1 FINAL   [140–4320 ms] +498 ms  Hello, I would like to book an appointment.
#   Done: 1 final(s); final latency median 498 ms ...   (the simulated STT's 500 ms endpointing)

# 3. A misconfigured Deepgram setup is refused at startup, with every issue listed:
$env:STT_PROVIDER = "deepgram"; npm run stt:check
#   → DEEPGRAM_API_KEY is required when STT_PROVIDER=deepgram (Deepgram Console → API Keys)
Remove-Item Env:STT_PROVIDER

# 4. The adapter's tests (fixtures + fake Deepgram server):
npx tsx --test --import ./tests/helpers/hermetic-env.ts tests/services/deepgram-stt.test.ts tests/api/stt-pipeline.test.ts
```

The live run with a real key is **ROADMAP Phase 9.3**. It covers the exact steps: key, `stt:check`,
recording real fixtures, a Wi-Fi drop test, a wrong-key test, and a 20 s silent call that proves the
KeepAlive/ping assumptions against the real service.

## Tests

| Test | Proves |
|---|---|
| `deepgram-stt.test.ts` → assembler on `speech-final-two-pieces.json` | `is_final` pieces joined; interims show the whole utterance; final = joined text, mean confidence; utterance-end at `speech_final` |
| … on `utterance-end-fallback.json` | `UtteranceEnd` ends an utterance `speech_final` never closed; `-1` ignored; empty finals ignored |
| … reconnect offset | times offset by the replay start; a piece ending at or before the committed position produces no event |
| … flush / parse | `finish()` keeps settled text only (the guess is dropped); unknown, bad or malformed messages are ignored |
| fake server: streaming | `Authorization: Token <key>`, the documented query, audio byte for byte (frames sent before the connection opened included), results → events, `CloseStream` then the last results |
| fake server: KeepAlive | sent while no audio flows |
| fake server: reconnect | a drop → one `provider-unavailable (retryable)`; connection 2 receives exactly the unconfirmed audio (frames 30–54) in order; the final joins text from both connections with the right times |
| fake server: pacing | 1 s of backlog at 10× takes ≥ 80 ms (a lower bound: a slow machine can be slower, never faster) |
| fake server: 401 / 503 / silent / long outage | rejected → no retry; unreachable → retry, then give up; no pong → watchdog reconnects; buffer overflow → one `audio-dropped` |
| `stt-pipeline.test.ts` → config | key required (min length), defaults, bounds, model pattern, `wss://` in production, the key never in the loggable config |
| `stt-pipeline.test.ts` → on a call | a signed simulated Twilio call with `STT_PROVIDER=deepgram` → the fake server receives the call's μ-law exactly; results are counted in the `Speech-to-text finished` line; neither the key nor the words appear in the logs |

The connection tests use **real sockets with short timings**, not fake time, because the socket I/O
is real. They wait for conditions, not fixed sleeps. The one exception is proving that something did
*not* happen (no retry after a 401). They passed three repeated runs.

## Interview questions

1. **Why does the adapter keep audio after sending it?**
   If the connection drops, Deepgram may not have finalized the last seconds. We keep everything after
   the last final position (`confirmedMs`) and replay it on the new connection, so no words are lost.
   Older audio is already final, so it is dropped from the buffer.
2. **Deepgram's timestamps restart at 0 on a new connection. How do you keep them correct?**
   On reconnect, the replay starts at a known audio position. The assembler adds that position (the
   connection offset) to every time in the new connection's messages. Results that end at or before
   what is already committed are duplicates from the replay and are dropped.
3. **What is the difference between `is_final`, `speech_final` and `UtteranceEnd`?**
   `is_final`: this piece of text won't change. `speech_final`: the speaker paused for the
   endpointing time, so the utterance is over. `UtteranceEnd`: a word-timing-based fallback for when
   noise prevents `speech_final`. Our final joins every `is_final` piece and is emitted at
   `speech_final` or `UtteranceEnd`.
4. **Why not retry a 401 like a network error?**
   A wrong or revoked key will fail every time. Retrying would just hammer the provider and fill the
   logs. Fatal handshake answers (400/401/402/403) stop transcription for that call with a
   non-retryable error. Network errors and 5xx answers are retried with exponential backoff and jitter.
5. **How do you test a paid streaming API without an account, and what can't you prove that way?**
   With fixtures in the documented message shapes and a local fake WebSocket server that records what
   the client sends and replays messages, drops connections or refuses keys. What it cannot prove is
   the real service's behavior: real message timing, whether it answers pings, real accuracy and
   latency. Those are listed as explicit checks in Phase 9.3, and the fixtures are labelled as
   hand-built until real recordings replace them.

## বাংলা সারসংক্ষেপ

এই ধাপে Deepgram-এর (পেইড স্পিচ-টু-টেক্সট) স্ট্রিমিং অ্যাডাপ্টার বানানো হয়েছে (`STT_PROVIDER=deepgram`)।
5.2-এর একই `SttProvider` ইন্টারফেস ব্যবহার করে, তাই বাকি কোড বদলায়নি। কলের μ-law 8 kHz অডিও সরাসরি
পাঠানো হয়। Deepgram-এর `is_final` টুকরোগুলো জোড়া লাগিয়ে একটি final তৈরি হয়, আর `speech_final` বা
`UtteranceEnd` এলে বাক্য শেষ ধরা হয়। নীরবতার সময় প্রতি ৩ সেকেন্ডে KeepAlive যায়। কানেকশন হঠাৎ কেটে
গেলে backoff ও jitter দিয়ে আবার যুক্ত হয়, শেষ final-এর পরের অডিও (সর্বোচ্চ ৬০ সেকেন্ড) ১.২৫× গতির
মধ্যে আবার পাঠায়, সময় ঠিক রাখতে offset যোগ করে এবং ডুপ্লিকেট ফলাফল বাদ দেয়। ভুল API key (401) হলে
আর চেষ্টা করে না। API key শুধু Authorization হেডারে যায়, কখনো লগে যায় না, আর ট্রান্সক্রিপ্টের লেখাও
(PHI) লগে যায় না। কোনো অ্যাকাউন্ট ছাড়াই ডকুমেন্টেশনের মেসেজ-আকৃতি থেকে বানানো fixture আর একটি নকল
Deepgram সার্ভার দিয়ে পরীক্ষা করা হয়েছে। আসল key দিয়ে লাইভ পরীক্ষা হবে ROADMAP Phase 9.3-এ
(`npm run stt:check`)।
