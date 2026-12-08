# Step 5.1: Local voice test without Twilio

Phases 5–7 build the voice agent: speech-to-text, the LLM, text-to-speech. To try each piece you
need to **talk to a call**. A real phone call needs a paid Twilio account (deferred to ROADMAP
Phase 9), so this step adds a development-only **Local voice test** button to the dashboard's Live
calls page:

- your browser plays **Twilio's part**: it records the microphone, turns it into the same audio
  Twilio sends (8 kHz μ-law, 20 ms frames) and sends the same Media Stream events (`connected`,
  `start`, `media`, `mark`, `stop`) to voice-service over our own WebSocket;
- voice-service runs the call with **exactly the code a phone call uses** after the first step
  (the "transport"): the same call record, one-time stream token, `MediaStreamSession`, audio
  handler hook, and `calls.live` updates;
- whatever the server says back (`media`, `mark`, `clear`) is played in the browser, like Twilio
  plays it to a caller.

There is no agent yet, so in development a small **echo** answers: it plays back each thing you say
after a short pause. That proves the way back (server → caller) works before there is anything
clever to say.

## What we built

| Where | What |
|---|---|
| voice-service `src/modules/telephony/media/twilio-media.server.ts` | The upgrade check is now a plug-in (`MediaUpgradeAuthorizer`) with a `path` option. Twilio's rules (`twilioUpgradeAuthorizer`: no Origin, `X-Twilio-Signature`) stay the default. Everything after the upgrade is unchanged and shared. Upgrades still being authorized count toward the stream limit |
| `src/modules/telephony/call.service.ts` | `acceptIncomingCall(params)`: what the voice webhook does (store the call, look up the caller, make a one-time stream token, broadcast), without writing TwiML. `incomingCall` = `acceptIncomingCall` + TwiML |
| `src/modules/telephony/voice-test/` | `POST /api/v1/telephony/voice-test/calls` (**dev only, staff/admin**): plays Twilio's incoming-call webhook through `acceptIncomingCall` (`From = client:test_…`, a pseudonym) and answers `{ callId, callSid, accountSid, streamToken, mediaPath }`: what Twilio would read from our TwiML. `voiceTestUpgradeAuthorizer`: an allowed Origin + **one one-time realtime ticket** from staff/admin, instead of Twilio's signature |
| `src/websocket-endpoints.ts` | A second instance of the **same** Media Streams server at `/ws/v1/telephony/voice-test`, with the same `CallService` and the same audio handler; only the authorizer differs. Not created in production |
| `src/modules/telephony/media/dev-echo-handler.ts` | `DEV_MEDIA_ECHO` (default `true` in development, `false` in test, **refused in production**): a stand-in agent for every Media Stream, Twilio's or the browser's |
| `src/modules/docs/` + `openapi.json` | the new route documented; `npm run openapi:export` no longer reads `.env` (a half-filled one stopped it) |
| dashboard `src/dev/voice-test/` | `audio.ts` (resample to 8 kHz, μ-law, 20 ms frames, Base64), `media-stream-client.ts` (Twilio's side of the protocol), `browser-audio.ts` (microphone through an AudioWorklet, playback with Web Audio), `voice-test.ts` (the engine: microphone → call → ticket → socket), `voice-test-button.tsx` (the dialog), a context so tests can pass a fake |
| dashboard `src/pages/calls/live-calls-page.tsx` | the **Local voice test** button next to **Test call**, `import.meta.env.DEV ? lazy(...) : null` |

## How a local voice test travels

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser (dashboard, localhost:5173)
    participant V as Vite dev server (proxies /api and /ws)
    participant API as voice-service
    B->>B: getUserMedia (microphone; headset recommended)
    B->>V: POST /api/v1/telephony/voice-test/calls (staff)
    V->>API: same request
    API-->>B: { callId, callSid, accountSid, streamToken, mediaPath }<br/>(the call is stored "ringing" and broadcast on calls.live)
    B->>API: POST /api/v1/realtime/tickets → one-time ticket (30 s)
    B->>API: WebSocket /ws/v1/telephony/voice-test?ticket=… (Origin checked, ticket consumed)
    B->>API: connected, start { customParameters: callId + streamToken }
    API->>API: CallService.attachStream: token consumed → "in-progress"
    loop every 20 ms
        B->>API: media { track: inbound, payload: 160 bytes μ-law, Base64 }
    end
    API-->>B: media (the echo / later the agent) + mark "echo-1"
    B->>B: plays it; echoes mark "echo-1" when it has finished playing
    B->>API: stop (Hang up)
    API->>API: detachStream → "completed", calls.live
    API-->>B: close 1000
```

## One pipeline, two front doors

```mermaid
flowchart LR
    T["Twilio<br/>(phone call, browser SDK call)"] -->|"X-Twilio-Signature<br/>/ws/v1/twilio/media"| A1["twilioUpgradeAuthorizer"]
    D["Dashboard Local voice test<br/>(dev only)"] -->|"?ticket= (staff/admin)<br/>/ws/v1/telephony/voice-test"| A2["voiceTestUpgradeAuthorizer"]
    A1 --> S["createTwilioMediaServer<br/>(same function, two instances)"]
    A2 --> S
    S --> P["start → CallService.attachStream (one-time stream token)<br/>media → MediaStreamSession + MediaStreamHandler<br/>stop / close → detachStream<br/>calls.live broadcasts"]
    P --> H["Audio handler:<br/>now the dev echo,<br/>later STT → LLM → TTS"]
```

Only the box that checks **who may connect** differs. The proof is in the tests: the same `start`
rules (a reused stream token or a wrong `callId` → close 1008), the same stored statistics, the same
`MediaStreamHandler` hook receiving the session.

## Who can reach what

| Request | Development, localhost | Through the ngrok host | Production |
|---|---|---|---|
| `POST /api/v1/telephony/voice-test/calls` | staff/admin 201; patient/doctor 403; nobody 401 | 404 (tunnel guard, not in the allow-list) | 404 (not mounted) |
| WebSocket `/ws/v1/telephony/voice-test` | one unused ticket of staff/admin; allowed Origin (or none) | 404 before the ticket is even read | 404 (not created) |
| `DEV_MEDIA_ECHO=true` | on by default | n/a | config error: the server does not start |

A Twilio signature does not open the voice-test path, and a ticket does not open Twilio's path.

## The browser side (dev only)

**Microphone → phone audio.** Browsers record at 44.1 or 48 kHz as floating point. A tiny
AudioWorklet hands each block of samples to the page. `createDownsampler` low-pass filters (a
63-tap windowed-sinc FIR at 3.6 kHz, so nothing above the new Nyquist frequency of 4 kHz folds back
as noise) and resamples to 8 kHz. Then each sample is μ-law encoded and the stream is cut into
160-byte frames (20 ms). Mute keeps sending frames, as silence (Twilio does the same).

**Phone audio → speakers.** Each `media` from the server becomes an 8 kHz `AudioBuffer`, scheduled
right after the previous one. Like Twilio, the browser echoes a `mark` only when the audio sent
before it has finished playing, and on `clear` drops the queued audio and echoes every waiting mark
at once. The agent (Phase 7) uses exactly this to know what the caller has really heard.

**Order matters.** The microphone is asked for **first**: if you refuse it, no call is created. The
ticket is requested just before the socket opens (it lives 30 s; a permission prompt can take
longer). Closing the dialog hangs up.

## The development echo

```mermaid
stateDiagram-v2
    [*] --> listening
    listening --> recording: 60 ms of speech (keeps 200 ms before it)
    recording --> playing: 700 ms of quiet (or 10 s of speech)<br/>→ media × N + mark "echo-n"
    recording --> listening: less than 200 ms of speech (a click, a cough)
    playing --> listening: mark "echo-n" comes back (playback finished)
    playing --> recording: you speak over it → clear (barge-in)
```

"Speech" here is only loudness (RMS of the decoded frame ≥ 500), measured in audio time, not
clock time, so the unit tests are exact. Real voice activity detection comes with local STT (5.7).

## Try it (PowerShell)

```powershell
# Terminal 1 (DEV_MEDIA_ECHO is on by default in development)
cd voice-service; npm run dev
# Terminal 2
cd dashboard; npm run dev
# Browser: http://localhost:5173 → Receptionist → Calls → Local voice test → Start test
#   → allow the microphone → "Connected. Speak now." → say something, pause → you hear it back
#   → the call is a row in Live calls ("Browser test call") → Hang up → it moves to Call history

# The call endpoint directly (mock auth headers, development only):
curl.exe -i -X POST http://localhost:3000/api/v1/telephony/voice-test/calls `
  -H "X-Dev-User-Id: dev-staff-1" -H "X-Dev-User-Roles: staff"
# → 201 { callId, callSid: "CA…", accountSid, streamToken, mediaPath: "/ws/v1/telephony/voice-test" }
#   (the call stays "ringing" until the stale-calls task fails it after 10 minutes: nobody streamed)
curl.exe -i -X POST http://localhost:3000/api/v1/telephony/voice-test/calls `
  -H "X-Dev-User-Id: dev-doctor-1" -H "X-Dev-User-Roles: doctor"
# → 403 FORBIDDEN
```

Use a headset: through speakers the echo (and later the agent) is picked up by the microphone and
answered again. The browser's echo cancellation helps, but a headset is the reliable fix.

To turn the echo off: `DEV_MEDIA_ECHO=false` in `.env`. Calls still work; nothing comes back.

## Tests

- voice-service `tests/api/voice-test.test.ts` (13): `DEV_MEDIA_ECHO` defaults and the production
  refusal; the route (201 shape, `no-store`, stored like a browser call and broadcast; admin 201,
  patient/doctor 403, nobody 401, GET 405; 404 through the tunnel); the upgrade (no ticket, two
  tickets, an invalid ticket and a used ticket 401; a patient's ticket 403; a foreign Origin 403;
  same origin and no Origin allowed; a Twilio signature does not open it, a ticket does not open
  Twilio's path; the tunnel answers 404 **without consuming the ticket**); a whole call
  (connected/start/200 frames/stop → in-progress → completed, the same handler hook gets the session,
  stored statistics, no token, ticket or audio in the debug logs); the one-time stream token and the
  `callId` check (1008); the echo over a real socket (media + mark back, the simulator's mark echo);
  production (neither the route nor the path exists, even with Twilio configured).
- voice-service `tests/services/dev-echo-handler.test.ts` (6): silence → nothing; an utterance is
  played back exactly after 700 ms of quiet (pre-roll + speech + quiet, then the mark); clicks and
  sub-200 ms utterances ignored; barge-in → `clear`, the old mark ignored, the new utterance played as
  `echo-2`; listening again after the mark; 10 s cap.
- dashboard `src/dev/voice-test/*.test.ts(x)` (14 earlier for audio + protocol, now 10 for the
  engine and 5 for the dialog, with fakes): the order microphone → call → ticket → socket; the URL;
  frames dropped before `start`; media counted and played; mute; hang up → `stop` → normal close →
  ended (or our own close after 2 s); abnormal close → connection failure; a refused upgrade, a
  refused microphone (no call created), an unsupported browser, an API error (microphone released);
  the dialog's states, messages, counters, focus return.
- dashboard E2E `e2e/dev/voice-test.spec.ts`: **a real test call** with Chromium's fake microphone
  playing a generated speech-like WAV: Connected → the row in Live calls → audio sent → the echo's
  audio received → Hang up → the row disappears and the API says `completed` with > 50 frames.
  Plus axe and no horizontal scroll at 1440/1024/390 and screenshots
  `dashboard/docs/phase-05/screenshots/5.1-local-voice-test-dialog-*.png`.
- dashboard `e2e/dev-only.spec.ts`: no built file contains the dialog, the Media Stream client or
  the audio worklet (each marker proven to exist in its source first).

Totals: voice-service 583 unit/API + 164 integration; dashboard 255 unit + 89 E2E.

![The Local voice test dialog at 1440 px](../../../dashboard/docs/phase-05/screenshots/5.1-local-voice-test-dialog-1440.png)

### E2E stability (found while testing this step)

The full E2E suite failed 1–4 different tests per run, all the same way: the page was still showing
"Loading page" after 5 s. The Vite **dev** server serves every page as a lazy, unbundled chunk, and
with 4 workers loading pages at once one chunk can take longer than Playwright's default 5 s. It also
happened without the new spec (one failure in a run without it). Fixed in `playwright.config.ts`: the
`dev` project waits up to 10 s per expectation (waits only; every check must still come true; the
production-build project keeps 5 s). The doctors accessibility test is marked `test.slow()` (three
pages and three axe scans). After the fix: 89/89 in two full runs.

## Honest notes

- **Latency is not measured in this step.** The echo waits 700 ms of quiet on purpose, so its delay
  says nothing about the agent's. Latency per stage (STT, LLM, TTS) is measured from 5.7 on.
- The voice test is a test of **our** pipeline. It does not test Twilio, the phone network or
  Twilio's jitter buffer; those stay in Phase 9.1/9.2.
- The browser applies echo cancellation, noise suppression and auto gain before we see the audio.
  A phone line has its own processing. Good enough to develop on; Phase 9 checks the real thing.

## Interview questions

1. **Why does the browser speak Twilio's protocol instead of a simpler one of our own?**
   So everything after the connection is the production code path. A private protocol would need
   its own server code, and bugs in the real path (token checks, ordering, marks, the handler
   hook) would hide behind it. The only new code on the server is the upgrade check.
2. **The Twilio path checks a signature; why does the browser path use a ticket instead?**
   A browser cannot sign like Twilio (it does not have, and must never have, the auth token), and
   it cannot set headers on a WebSocket. A one-time ticket from an authenticated REST call proves
   who the user is, works once and expires in 30 s, and the URL with it is never logged.
3. **Why filter before downsampling from 48 kHz to 8 kHz?**
   8 kHz can only represent frequencies below 4 kHz. Anything higher (in speech: "s", "f") would
   fold back as false lower tones (aliasing). The FIR low-pass removes it first.
4. **What does a `mark` tell the server, and why does `clear` echo all pending marks?**
   A mark comes back when the audio sent before it has finished playing, so the server knows what
   the caller actually heard. On `clear` that audio was thrown away; echoing the marks at once tells
   the server "playback is over" so it never waits for audio that will not play.
5. **How do you prove a dev-only feature cannot reach production?**
   On three levels, each tested: the server does not mount the route or create the WebSocket path in
   production (404), the config refuses `DEV_MEDIA_ECHO=true` in production, and the production
   bundle does not contain the dialog, protocol client or worklet (a test reads every built file for
   strings that are first proven to exist in the sources).

## বাংলা সারসংক্ষেপ

এই ধাপে ড্যাশবোর্ডের Live calls পেজে একটি ডেভেলপমেন্ট-অনলি **Local voice test** বোতাম যোগ হয়েছে।
ব্রাউজার নিজেই Twilio-র ভূমিকা নেয়: মাইক্রোফোনের অডিওকে ৮ kHz μ-law, ২০ ms ফ্রেমে রূপান্তর করে
Twilio-র মতো একই Media Stream ইভেন্ট (connected, start, media, mark, stop) আমাদের নিজস্ব
WebSocket-এ পাঠায়। সার্ভারে শুধু সংযোগ যাচাইয়ের অংশ আলাদা (Twilio-র সিগনেচারের বদলে staff/admin-এর
এককালীন টিকিট); তার পরের সব কোড (কল রেকর্ড, এককালীন stream token, MediaStreamSession, অডিও হ্যান্ডলার,
calls.live) আসল ফোন কলের সাথে হুবহু এক। এজেন্ট এখনো নেই, তাই ডেভেলপমেন্টে একটি echo হ্যান্ডলার আপনার
বলা কথা একটু বিরতির পর ফেরত বাজায়: এতে সার্ভার থেকে কলারের দিকের অডিও পথও প্রমাণিত হয়। ngrok হোস্ট দিয়ে
এটি পৌঁছানো যায় না, প্রোডাকশনে রুট ও সকেট নেই, আর প্রোডাকশন বান্ডেলেও এর কোড নেই; সবই টেস্ট করা।
হেডসেট ব্যবহার করুন, যাতে এজেন্ট নিজের কণ্ঠ শুনে আবার উত্তর না দেয়।
