# Phase 5 Summary: Speech-to-Text

Phase 5 taught the voice agent to listen. A call's audio (from Twilio, or from the dashboard's local
voice test) now flows into a **speech-to-text (STT) provider**. The provider produces interim text
while the caller speaks and one final text per sentence. Finals are redacted, stored and shown live
on the call's page. Three providers sit behind one interface:
- **simulated** (scripted, for tests);
- **local** (whisper.cpp on this PC, free);
- **deepgram** (paid streaming, built against hand-made fixtures and a fake server).

> **Live tests: not yet run for Deepgram.** You chose to subscribe to paid providers later
> (2026-12-08). The Deepgram adapter is proven against a fake server and documented message shapes
> only. Its live test is ROADMAP **Phase 9.3**. The local provider WAS tested for real, with
> whisper-server on this machine (5.7).

## What was built, step by step

| Step | What | Doc |
|---|---|---|
| 5.0 | Decision D9: English now; every provider declares its languages (Bangla later) | ROADMAP |
| 5.1 | Local voice test without Twilio: the browser plays Twilio (microphone → μ-law frames → the same Media Streams server), dev-only, ticket-authenticated; `DEV_MEDIA_ECHO` echo until the agent exists | `step-5.1.md` (+ dashboard) |
| 5.2 | The STT contract (`SttProvider` / `SttStream`, events in audio time) + the simulated provider + the media handler that feeds one STT stream per call | `step-5.2.md` |
| 5.3 | Deepgram streaming adapter: buffer + replay after a drop, KeepAlive, ping watchdog, backoff, `npm run stt:check` | `step-5.3.md` |
| 5.4 | Transcript storage: redacted finals in `dbo.CallTranscriptSegments`, audited REST read, live channel `calls.transcript.<callId>`, retention | `step-5.4.md` |
| 5.5 | Dashboard: live transcript panel in call detail | `dashboard/docs/phase-05/step-5.5.md` |
| 5.6 | [USER ACTION] local AI installs (Ollama, whisper.cpp, Piper), measured on this PC | `step-5.6.md` |
| 5.7 | Local STT adapter: our own voice-activity detector cuts sentences, whisper-server transcribes them | `step-5.7.md` |
| 5.8 | This close: two independent reviews, fixes, this summary | this file |

## Architecture at the end of Phase 5

```mermaid
flowchart LR
    subgraph Callers
        T["Twilio Media Stream<br/>(simulated today)"]
        B["Dashboard local voice test<br/>(dev only)"]
    end
    subgraph VS["voice-service"]
        MS["Media Streams server<br/>(one handler per call)"]
        H["STT media handler"]
        P{"STT_PROVIDER"}
        SIM["simulated"]
        LOC["local: VAD → WAV →<br/>whisper-server"]
        DG["deepgram: streaming<br/>(fake server in tests)"]
        TS["TranscriptService<br/>(redact, store in order,<br/>audit every read)"]
        DB[("CallTranscriptSegments<br/>TranscriptAccessLog")]
        RT["Realtime server<br/>calls.transcript.&lt;id&gt;"]
    end
    D["Dashboard transcript panel"]
    T --> MS
    B --> MS
    MS --> H --> P
    P --> SIM
    P --> LOC
    P --> DG
    H -- "finals + interims" --> TS
    TS --> DB
    TS -- "segment / interim" --> RT --> D
    D -- "GET /calls/:id/transcript" --> TS
```

## Key ideas worth remembering

- **Interim vs final.** Interim text changes while the caller speaks: show it, never store it, never
  act on it. The final is the version the agent will use, and the one we store.
- **Time comes from the audio, not the clock.** Every event says where in the call's audio it
  happened (`startMs`, `endMs`). The wall clock is only used to measure latency honestly: from the
  moment the frame where speech ended arrived to the moment its final appeared.
- **A provider must never end the call.** A provider that throws when it starts, while it runs, or
  when it finishes is logged and skipped. The phone call goes on without transcription.
- **Order needs a design.** Finals are written one after another per call (a promise chain), and
  sequence numbers are allocated under a call-row lock. So the stored order is the speaking order,
  even when one write is slow.
- **"Ended" must mean "complete".** The call is now marked ended (and broadcast) only after STT has
  finished the last sentence and it is stored (waiting at most 8 s). Before the review, the
  dashboard could re-read too early and miss the last sentence.
- **Transcripts are PHI.** They are redacted before storage, deleted after 30 days, never logged,
  and every read is audited first (fail closed). Since the review this includes following a call
  live over WebSocket.
- **Local is honest, not fast.** whisper base.en on this CPU gives exact text 1.8–2.0 s after the
  caller stops (endpointing included). The 1.5 s whole-turn target needs the paid streaming
  providers (Phase 9).

## Numbers

- voice-service: **673 unit/API tests + 171 integration tests** passing (Phase 4 end: 564 + 164).
- dashboard: **272 unit tests + 89 Playwright E2E tests** passing (axe at 3 widths, plus the screenshot runs).
- 1 migration (`2026_12_08_008_create_call_transcripts`), 3 STT providers, 0 paid services used.
- Measured (5.6 / 5.7): finals 1.8–2.0 s after speech ends with whisper base.en; median 2.0 s on a
  real server with a simulated call.

## Independent reviews (5.8)

Two separate reviewers read the Phase 5 changes: one the backend, one the dashboard (the dashboard
reviewer also looked at every screenshot). The backend reviewer proved three findings by running
them. Each finding below was checked again before fixing.

### Backend

| # | Severity | Finding | Outcome |
|---|---|---|---|
| 1 | high | Deepgram: the backoff reset at every successful handshake, so a server that accepts and then closes was retried for ever, replaying up to 60 s of audio each time (29 handshakes in 2 s in the reviewer's run) | **Fixed**: the backoff restarts only after the connection proves healthy (its first message, or 10 s open: `stableMs`); 2 tests |
| 2 | high | The last sentence could be lost: the stream's end did not wait for STT to finish. On shutdown the pool could close first; on a normal hang-up the call was reported ended before its last final was stored | **Fixed**: `onEnd` may return a promise; the media server waits for it (≤ 8 s, `MEDIA_HANDLER_END_TIMEOUT_MS`), the STT handler waits for `finish()` and the call's transcript writes, then the end is recorded and broadcast. A test proves it with a slow whisper, and fails without the fix |
| 3 | medium | Following `calls.transcript.<id>` live delivered PHI with no audit row | **Fixed**: the subscription writes the same `TranscriptAccessLog` row first (fail closed: no row → 503, no subscription; unknown call → refused, no row) |
| 4 | medium | A card number read out in groups with pauses becomes several finals of 4–8 digits each; each is too short to look like a card, so it is stored in clear (`standard` mode) | **Not fixed, recorded**: needs holding back finals that end in digits (a design change). Tracked in ROADMAP 6.3; until then `TRANSCRIPT_REDACTION=strict` hides every 4+ digit run |
| 5 | low | `strict` redaction makes text longer ("1234" → "[number]"), so a 4000-character final could overflow the column and be lost on SQL Server | **Fixed**: cut to 4000 after redaction, never inside a character; contract case with exactly 4000 characters on both stores |
| 6 | low | An audio consumer that threw while being created dropped the call (1011) | **Fixed**: creation is isolated too (one consumer or several); test |
| 7 | low | A late `UtteranceEnd` from Deepgram could end the next utterance early | **Fixed**: ignored when its last word ends before the open utterance started; test. Real message order checked again with recordings in 9.3 |
| 8 | nit | Deepgram `finish()`: its timer kept the process alive, and the watchdog could reconnect while finishing | **Fixed**: the timer is unref'd, `close()` ends the wait, and no ticks run while finishing; test |
| 9 | nit | Interim times were not rounded (the API documents integers) | **Fixed**; test |
| 10 | nit | Two tests depended on real timing (a 40/20 ms ordering test; a 150 ms Deepgram watchdog under load) | **Fixed**: the ordering test uses an explicit gate; the watchdog is 1 s except in the watchdog test |

Design note, kept: with `STT_PROVIDER=local`, `/health/ready` answers 503 while whisper-server is
down, which takes the whole API out of a load balancer's rotation. That is deliberate (a voice agent
that cannot hear is not ready). Revisit if REST traffic must survive an STT outage.

### Dashboard

| # | Severity | Finding | Outcome |
|---|---|---|---|
| 1 | medium | When the call ended, the transcript engine was rebuilt: a failed re-read replaced the transcript on screen with an error, and the last final could be missed | **Fixed** (with backend 2): the same engine is kept (`setLive(false)`): the socket closes, the interim goes, one more read picks up the last final, and a failed read keeps what is shown; 2 tests |
| 2 | medium | The microphone stayed on if audio setup failed after permission was granted | **Fixed**: tracks stopped on any setup failure |
| 3 | low | Closing the voice-test dialog while the microphone prompt was open still created a call afterwards | **Fixed**: an `AbortSignal`: aborted before the call exists → no call ("cancelled"); 2 tests |
| 4 | low | The 390 px 5.5 screenshot showed the top of the transcript, not the newest lines | **Fixed**: screenshots can prepare each width (scroll after the resize); retaken |
| 5 | low | A test comment promised a case the test did not run | **Fixed**: the case is now tested |
| 6 | low | Moving from one call to another kept the old panel's scroll state | **Fixed**: the panel is keyed by call ID |
| 7 | nit | "Test again" briefly showed the previous test's audio counters | **Fixed**; test |
| 8 | nit | Opening a live call writes more than one audit row (first read, re-read after subscribing, the subscription itself) | **Kept**: each is a real access; the audit is meant to over-record, never under-record |

Clean areas (reviewers): sequence allocation and write order, the audited REST read, the channel
name rule, dev-only gating of the voice test, the Media Streams authorizer refactor, config rules
(simulated refused in production, key only in a header, http only to loopback), no text/audio/token
in logs, the voice activity detector and resampler maths, the Deepgram assembler's offsets and
de-duplication, the dashboard's dedupe/gap logic, accessibility, and the 5.1 and 5.5 screenshots.

## Known limitations / future work

- Deepgram has never been called for real (9.3). Its close codes, error bodies and the exact order
  of `speech_final` / `UtteranceEnd` are taken from the documentation, not observed.
- Card numbers split across sentences (review finding 4); number words ("four one one one") are not
  redacted at all (digits only).
- Local STT has no interim text (whisper transcribes whole sentences) and is CPU-bound: calls at the
  same time share the CPU, so their sentences wait for each other (not load-tested yet).
- Only the caller's side is transcribed. The agent's side (`speaker: "agent"`) arrives with TTS in
  Phase 7.

## Quiz (10 questions)

1. Why does the agent act only on final transcripts, never on interims?
   <details><summary>Answer</summary>Interims are the provider's current guess and change as more audio arrives ("I need a" → "I need an appointment"). Acting on one would mean acting on words the caller may not have said. A final is the provider's settled text for a whole sentence; it is also the only thing stored.</details>

2. STT events carry `startMs` / `endMs` in **audio time**. Why not just use the server's clock?
   <details><summary>Answer</summary>Audio can arrive late, in bursts, or be replayed after a reconnect, so arrival time says nothing reliable about when the caller spoke. Audio time is the position in the call's own audio, the same however it was delivered. The wall clock is used for one thing only: measuring latency (the frame where speech ended arrived → the final appeared).</details>

3. Deepgram's connection drops mid-sentence. What does the adapter do so nothing is lost or doubled?
   <details><summary>Answer</summary>It keeps the audio after the last final in a buffer (≤ 60 s), reconnects with jittered backoff, and replays that audio at ≤ 1.25× real time. Deepgram's times restart at 0, so the replay's starting position is added to every result. A final ending at or before what was already committed is dropped as a duplicate.</details>

4. Before the review, a Deepgram server that accepted connections and then closed them was retried for ever. Why, and what is the rule now?
   <details><summary>Answer</summary>The backoff counter was reset as soon as the handshake succeeded, so every short-lived connection started the backoff from the beginning. Now a connection only counts as healthy after its first message from Deepgram or 10 s open; until then each drop moves further along the backoff, which ends with a final provider-unavailable.</details>

5. How does the local provider decide where a sentence ends, without a streaming model?
   <details><summary>Answer</summary>Our own energy voice-activity detector: speech starts after 60 ms above an RMS threshold and ends after 500 ms of quiet (with 300 ms of pre-roll and a 200 ms tail kept), and a long sentence is cut at 10 s. Each cut clip is converted to 16 kHz WAV and sent to whisper-server in one request.</details>

6. Two finals arrive; the first one's database write is slow. How do they still get sequence 1 and 2 in speaking order?
   <details><summary>Answer</summary>TranscriptService chains the writes per call: the second write starts only after the first finishes. The repository allocates MAX+1 under a lock on the call row, with a unique (CallId, Sequence) index as a backstop, so the numbers are gap-free and in order.</details>

7. The caller says their last sentence and hangs up immediately. What makes sure the dashboard shows that sentence?
   <details><summary>Answer</summary>The stream's end waits for the STT handler: the provider finishes the last utterance, the final is stored, and only then is the call's end recorded and `calls.live` broadcast (bounded at 8 s). The dashboard keeps the same transcript engine when the call ends and reads once more, so it picks the final up even if the live broadcast was dropped.</details>

8. Name every way a staff member can see a call's transcript, and what each writes to the audit log.
   <details><summary>Answer</summary>`GET /calls/:id/transcript` and subscribing to `calls.transcript.<callId>`. Both write a TranscriptAccessLog row (who, roles, which call, when, request ID; never the text) BEFORE any text is returned, and refuse if the row cannot be written (fail closed).</details>

9. With `TRANSCRIPT_REDACTION=standard`, which numbers are hidden, which are not, and what gap did the review find?
   <details><summary>Answer</summary>Hidden: Luhn-valid 13–19 digit card numbers and SSN-shaped IDs. Kept: other numbers (dates, times). Interims also hide 8+ digit runs. Not handled: numbers said as words, and (the review's finding) a card read in groups with pauses, which becomes several short finals that each look harmless. `strict` hides every 4+ digit run in the meantime.</details>

10. Why is `strict` redaction applied BEFORE the text is cut to 4000 characters, and not after?
    <details><summary>Answer</summary>That was the bug: the text was cut first, then redaction made it longer ("1234" → "[number]"), so it could exceed the NVARCHAR(4000) column and the insert failed, losing the segment. Now redaction runs first and the cut comes last (never inside a character), so what reaches the database always fits.</details>

## বাংলা সারসংক্ষেপ

Phase 5-এ ভয়েস এজেন্ট শুনতে শিখেছে। কলের অডিও (Twilio থেকে, বা ড্যাশবোর্ডের লোকাল ভয়েস টেস্ট থেকে) এখন একটি
speech-to-text প্রোভাইডারে যায়: পরীক্ষার জন্য simulated, এই কম্পিউটারে বিনামূল্যে চলা local (whisper.cpp), আর
পেইড Deepgram (fake সার্ভার দিয়ে পরীক্ষিত; আসল পরীক্ষা Phase 9.3-এ)। কথা বলার সময় interim লেখা শুধু দেখানো হয়;
প্রতিটি বাক্যের final লেখা redact করে (কার্ড ও আইডি নম্বর লুকিয়ে) কথার ক্রমে সংরক্ষণ করা হয়, ৩০ দিন পর মুছে যায়,
আর প্রতিটি পড়া (REST বা লাইভ WebSocket) আগে অডিট লগে লেখা হয়। স্বাধীন রিভিউয়ের পর ঠিক করা হয়েছে: কল শেষ
দেখানোর আগে শেষ বাক্যটি সংরক্ষিত হয় (আগে হারিয়ে যেতে পারত), Deepgram আর অবিরাম reconnect করে না, লাইভ
ট্রান্সক্রিপ্ট দেখাও অডিট হয়, strict redaction-এর পর লেখা কলামে আঁটে, এবং ড্যাশবোর্ডে কল শেষ হলে ট্রান্সক্রিপ্ট
মুছে যায় না ও মাইক্রোফোন বন্ধ হয়। বাকি আছে: বিরতি দিয়ে বলা কার্ড নম্বর কয়েকটি বাক্যে ভাগ হয়ে গেলে লুকানো (Phase 6.3)।
