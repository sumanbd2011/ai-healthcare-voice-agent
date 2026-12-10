# Phase 5.7: Local Speech-to-Text (`STT_PROVIDER=local`)

The voice agent can now hear for real, for free: with `STT_PROVIDER=local`, every call's audio is
transcribed by the whisper.cpp server installed in step 5.6, on this machine. It sits behind the
same `SttProvider` interface as the simulated provider (5.2) and Deepgram (5.3). The transcript
store (5.4), the live panel (5.5) and everything after see no difference.

## What we built

- **`STT_PROVIDER=local`** (`src/modules/speech/stt/local/`):
  - `utterance-detector.ts`: our own voice activity detection (VAD). It decides when the caller
    starts and stops talking, in audio time;
  - `whisper-client.ts`: one HTTP request per utterance to `whisper-server`, plus a readiness check;
  - `local-stt.provider.ts`: the stream that connects the two and emits the standard STT events.
- **Audio conversion** for Whisper: μ-law 8 kHz → 16-bit PCM → **16 kHz** with a small
  interpolation filter (`src/modules/telephony/audio/resample.ts`) → a WAV file in memory
  (`buildPcm16Wav`). Nothing is written to disk.
- **Configuration**: `LOCAL_STT_URL`, `LOCAL_STT_TIMEOUT_MS`, `LOCAL_STT_ENDPOINTING_MS`,
  `LOCAL_STT_MAX_UTTERANCE_MS`. Plain `http://` is allowed **only to a loopback host**: call audio
  is PHI and must not cross a network unencrypted.
- **`/health/ready`** gets a `speech-to-text` check (whisper's `GET /health`) when the local
  provider is on. A voice agent that cannot hear is not ready.
- `npm run stt:check` works with it unchanged (it uses whatever `STT_PROVIDER` says).

## Why we cut the audio ourselves

Deepgram is *streaming*: it receives audio continuously and sends words back as they are heard.
Whisper is *batch*: it reads a whole clip and returns its text. So the local provider must decide
where each clip begins and ends. That is the job of the **utterance detector**:

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Idle: quiet frame (kept as pre-roll, last 300 ms)
  Idle --> Speaking: 60 ms of loud frames → speech-started
  Speaking --> Speaking: speech, or a pause shorter than 500 ms
  Speaking --> Idle: 500 ms of quiet → clip = pre-roll + speech + 200 ms tail
  Speaking --> Idle: clip reaches 10 s → cut here (the next words start a new clip)
```

- "Loud" means the frame's RMS (its average loudness) is at least 500, the same rule the
  simulated provider uses.
- The **pre-roll** keeps the soft start of the first word ("h" in "hello") that comes before the
  detector is sure it hears speech.
- The **10 s cut** exists because whisper-server is started with a ≈ 10 s window (`-ac 512`, see
  5.6): a longer clip would lose its end. Every frame lands in exactly one clip, so nothing is
  repeated or lost at a cut (a test proves it).

## One utterance, start to finish

```mermaid
sequenceDiagram
  participant T as Twilio / voice test
  participant D as UtteranceDetector
  participant Q as Stream (queue)
  participant W as whisper-server
  participant S as TranscriptService
  T->>D: 20 ms μ-law frames
  D-->>S: speech-started (#1)
  T->>D: ... 500 ms of quiet
  D->>Q: clip #1 (μ-law)
  Q->>W: POST /inference (16 kHz WAV, verbose_json, temperature 0)
  W-->>Q: {"text": " My name is ...", segments[].words[].probability}
  Q-->>S: transcript FINAL #1 (text cleaned, confidence = mean word probability)
  Q-->>S: utterance-end #1
  Note over S: stored (redacted) + broadcast → the dashboard's panel
```

The stream's rules:

| Situation | What happens |
|---|---|
| Two clips ready at once | **One request at a time per call**: finals stay in speaking order |
| Whisper answers `""` (noise, a cough) | `utterance-end` without a final |
| Text with `[BLANK_AUDIO]`, `(coughs)`, `*music*` | Those markers are removed (not words the caller said) |
| Connection refused, timeout (15 s), 5xx, unreadable answer | `provider-unavailable`: that clip is lost, the next one is tried. **One error per outage**, not one per clip |
| 4xx (whisper's "Invalid request") | `provider-rejected` |
| More than 6 clips waiting (the server is too slow) | The newest is dropped, one `audio-dropped`; its `utterance-end` still comes, in order |
| Call ends mid-sentence | `finish()` sends the last clip and waits for its final |
| Socket gone / shutdown | `close()` aborts the request in flight; nothing more is emitted |

There are **no interim results**: Whisper only answers once per clip. The dashboard's panel
simply shows the final when it arrives.

Every answer is checked with Zod before use, and only the fields we need are read. Error codes
(`HTTP_503`, `TIMEOUT`, `CONNECTION`, …) go to the logs, never the server's own text. Transcript
text never reaches a log line.

## Measured on this machine

i7-1165G7 (4 cores), whisper-server with `-t 4 -ac 512`. The test audio is fictional sentences
spoken by the Windows voice, saved as **8 kHz telephone audio**, so the same quality a phone call
has. Latency = from the last audio of the utterance being sent to the final, **including the
500 ms of quiet** the detector waits for.

| Model | Sentence | Final text | Latency |
|---|---|---|---|
| base.en | "Hello, I would like to book an appointment with Doctor Example next Monday." | "Hello, I would like to book an appointment with Dr. Example next Monday." | 1.9 s |
| base.en | "My name is Rahim Uddin." | "My name is Rahimuddin." | 1.8 s |
| base.en | "My date of birth is the fourth of March, nineteen eighty five." | "My date of birth is 4 March 1985." | 1.8 s |
| base.en | "Is a doctor free on Thursday morning? / Half past nine works for me. / Thank you, goodbye." | all three exact, three finals | 1.9 s each |
| small.en | the same files | "Rahim **Unein**", "Dr. example", the rest close | 5.8 s, then the queue backs up: **up to 15.6 s** |

The whole path on the real server (simulated Twilio call with the spoken WAV → stored transcript
→ REST read): two finals, confidence 0.79 and 0.81, **median final latency 2.0 s**.

**Decision D15 confirmed: `base.en` with the 10 s window.** It is about 3× faster than `small.en`,
and it was *not* less accurate on telephone audio. On this CPU, `small.en` is slower than speech,
so its finals arrive later and later.

| Provider | Final latency after speech ends | Cost |
|---|---|---|
| simulated (5.2) | the 500 ms endpointing, nothing else | free, but cannot understand audio |
| **local, base.en (5.7)** | **≈ 1.8–2.0 s** | free, on this laptop |
| Deepgram (5.3) | to be measured with a real key (ROADMAP 9.3) | paid |

## Found while building

- **Whisper writes numbers as digits** ("4 March 1985"). That is good for the agent: dates of
  birth and times are easy to parse. It also means the digit-based redaction (5.4) applies to
  them. With `TRANSCRIPT_REDACTION=standard` a year stays visible; `strict` hides every run of
  4+ digits.
- **The bigger model is not automatically better.** On these telephone clips, `small.en` got a
  name wrong that `base.en` got right, and it was 3× slower. Measure on the audio you will really
  have.
- **Two servers on one port** (see 5.6): during testing, a second whisper-server started on a port
  that was already in use, and requests went to the other one. The measurements above use a
  separate port with nothing else on it.

Known gaps (written down, not hidden):

- The VAD is energy-based with a fixed threshold. A noisy line (traffic, TV) can look like speech:
  that costs CPU (Whisper then returns `""`) but no wrong text. A neural VAD (Silero, already
  downloaded) is a later improvement.
- Whisper sometimes "hears" a short phrase in pure noise ("Thank you."). Markers are removed, but
  real-looking phrases cannot be told apart from speech.
- English only (`base.en`; decision D9).

## Try it (Windows, PowerShell)

1. Start whisper-server with the 10 s window (one window, leave it open):

   ```powershell
   cd D:\Projects\ai-healthcare-voice-agent\local-ai
   .\whisper\Release\whisper-server.exe -m whisper-models\ggml-base.en-q5_1.bin --host 127.0.0.1 --port 8178 -l en -t 4 -ac 512
   ```

2. In `voice-service\.env`: `STT_PROVIDER=local` (the URL default is `http://127.0.0.1:8178/inference`).

3. A telephone-quality test sentence, then the check:

   ```powershell
   Add-Type -AssemblyName System.Speech
   $s = New-Object System.Speech.Synthesis.SpeechSynthesizer
   $f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(8000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
   $s.SetOutputToWaveFile("$env:TEMP\phone.wav", $f); $s.Speak("Is a doctor free on Thursday morning? Half past nine works for me."); $s.Dispose()
   cd D:\Projects\ai-healthcare-voice-agent\voice-service
   npm run stt:check -- --audio $env:TEMP\phone.wav
   ```

   Expected: *speech started*, then a **FINAL** per sentence with its latency, then *utterance end*.

4. With your own voice: `npm run dev` here and `npm run dev` in the dashboard. Open **Calls** →
   **Local voice test**, speak a sentence, pause, and watch the call's **Transcript** panel.

5. Readiness: `curl.exe -s http://localhost:3000/api/v1/health/ready` lists `"speech-to-text"`. Stop
   whisper-server and it turns `down` (503).

## Tests

| Test | What it proves |
|---|---|
| `tests/services/local-stt.test.ts` (19) | Upsampling keeps the original samples, keeps DC, reproduces a 1 kHz tone at 16 kHz within 2 %; PCM WAV round trip. Detector: start after 60 ms, end after 500 ms with 300 ms pre-roll + 200 ms tail (exact bytes), short pauses ignored, 10 s cuts without repeating audio, `flush()`. Client against a **fake whisper-server over real HTTP**: multipart shape (`verbose_json`, `temperature 0`, the exact WAV), text cleaning, confidence (punctuation excluded), 400 → rejected, 503 / bad JSON / missing text / refused / timeout → unavailable with a code, caller abort is not a failure, readiness check. Stream: final then utterance-end, **speaking order with a slow first answer**, empty answer, one error per outage, queue overflow, `finish()` and `close()` |
| `tests/api/stt-pipeline.test.ts` (+2) | Config: defaults, loopback-only http (`10.0.0.5`, `stt.example`, query, credentials refused; https and `[::1]` allowed), ranges, language, loggable host + timings, allowed in production, health check registered. **A simulated Twilio call** with `STT_PROVIDER=local` against the fake server: every request is a 16 kHz PCM WAV, the final is stored and read back over REST with its confidence, `/health/ready` up → 503 `HTTP_503` when whisper is down, no transcript text in the logs |

All gates: typecheck, build, **658 unit/API tests** and **170 integration tests** pass.

## Interview questions

1. **Deepgram streams; Whisper reads whole clips. How do you put a batch model behind a streaming interface?**
   Do the streaming part yourself. A VAD in front of the model turns the audio stream into clips
   (start on speech, end on silence, cap the length). Each clip is sent as one request, and the
   answer becomes the final for that clip. The interface (`speech-started`, final, `utterance-end`)
   stays the same, so nothing downstream changes. What you lose is interim results.

2. **Why must the requests for one call run one at a time?**
   Finals are stored with a sequence number in the order they arrive. If two clips were
   transcribed in parallel, a short second clip could finish before a long first one, and the
   transcript would put the answer before the question. One request at a time per call keeps
   speaking order. Different calls still run side by side.

3. **Why upsample 8 kHz audio to 16 kHz with a filter instead of repeating each sample?**
   Whisper was trained on 16 kHz audio. Repeating samples (or straight lines between them) creates
   mirror images of the voice between 4 and 8 kHz, a hiss the model never heard on real phones.
   A low-pass interpolation filter (a windowed sinc) fills the gaps with values that contain only
   the original 0–4 kHz band.

4. **The STT server runs on the same machine. Why does the config still care about http vs https?**
   Because the setting can be changed to any URL. If someone points it at another host, the
   caller's voice (PHI) would cross the network in clear text. The config allows plain http only
   to a loopback address and requires https otherwise: a mistake fails at startup instead of
   leaking audio.

5. **A smaller model was both faster and more accurate than the bigger one. How can that be?**
   Accuracy figures are averages over a benchmark; your audio is not the benchmark. On 8 kHz
   telephone speech the difference between `base.en` and `small.en` is small (the Whisper paper's
   telephone sets show it too), and a single name can go either way. Speed, though, is predictable:
   `small.en` does ≈ 3× the work. Measure both on your own audio before choosing.

## বাংলা সারসংক্ষেপ

এই ধাপে voice agent সত্যিকারের কথা শুনতে পারে, বিনামূল্যে, এই কম্পিউটারেই:
`STT_PROVIDER=local` দিলে কলের অডিও whisper-server লেখায় রূপান্তর করে।

**কীভাবে কাজ করে:**
- Whisper একসাথে পুরো একটি অংশ (clip) পড়ে, তাই অডিও আমরা নিজেরাই ভাগ করি (VAD)।
- ৬০ ms জোরালো শব্দ হলে কথা শুরু, ৫০০ ms নীরবতা হলে কথা শেষ।
- একটি clip সর্বোচ্চ ১০ সেকেন্ড, যাতে Whisper-এর window-তে আঁটে।
- প্রতিটি clip ৮ kHz থেকে ১৬ kHz-এ রূপান্তর হয়ে একটি HTTP request-এ যায়।
- একটি কলের request একটির পর একটি যায়, তাই বাক্যগুলো বলার ক্রমেই সংরক্ষিত হয়।

**নিরাপত্তা:**
- অডিও PHI, তাই সাধারণ http শুধু এই কম্পিউটারের (loopback) ঠিকানায় চলে; অন্য কোথাও https লাগে।
- লগে লেখা (text) যায় না, শুধু সংখ্যা আর সময়।

**মাপা ফল:** টেলিফোন-মানের অডিওতে base.en মডেল কথা শেষ হওয়ার প্রায় ১.৮–২.০ সেকেন্ড পরে নির্ভুল লেখা দেয়।
small.en তিনগুণ ধীর, আর নামের ক্ষেত্রে বেশি নির্ভুলও নয়। তাই base.en রাখা হলো (D15)।
