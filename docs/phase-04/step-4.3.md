# Step 4.3: The Media Streams WebSocket, a Twilio audio simulator, and live call updates

> Phase 4, step 3. Still simulator-first: a whole phone call (webhook, audio stream, hang-up) now runs on your laptop
> with no Twilio account and no phone.

## What we built

- **`/ws/v1/twilio/media`**: the WebSocket Twilio opens after our `<Connect><Stream>` TwiML. It receives the caller's
  audio (G.711 μ-law, 8 kHz, 20 ms frames) and can send audio back.
- **Checks before the WebSocket exists**: path, shutdown, no browser `Origin`, Twilio's signature over the
  **public** `wss://` URL, and a limit on concurrent streams.
- **The one-time stream token** from step 4.2: the stream's `start` message must carry it, or the stream is closed.
- **Talking back**: `sendAudio`, `sendMark`, `clear`, with backpressure, plus a `MediaStreamHandler` hook where
  speech-to-text plugs in (Phase 5).
- **Audio utilities**: a μ-law encoder/decoder and a WAV reader/writer (no new dependency), and a synthetic,
  fictional caller recording, `fixtures/audio/synthetic-caller-8k-mulaw.wav`.
- **`TwilioMediaSimulator`**: Twilio's side of the socket, with the documented message shapes. `npm run simulate:call`
  now plays a whole call.
- **`calls.live`**: a WebSocket channel for staff and admins with masked `call.updated` events. The Live Calls page
  (step 4.4) listens to it.

```mermaid
sequenceDiagram
    participant T as Twilio (or the simulator)
    participant S as voice-service
    participant D as Dashboard (staff)
    T->>S: POST /voice (signed)
    S-->>T: TwiML: <Connect><Stream url="wss://…/ws/v1/twilio/media"> + callId + streamToken
    S-->>D: calls.live: call.updated (ringing, ***0123)
    T->>S: GET /ws/v1/twilio/media (Upgrade, X-Twilio-Signature)
    Note over S: path → Origin → signature → capacity
    S-->>T: 101 Switching Protocols
    T->>S: {"event":"connected"}
    T->>S: {"event":"start", customParameters: {callId, streamToken}}
    Note over S: consume the token (single use)
    S-->>D: calls.live: in-progress
    loop every 20 ms
        T->>S: {"event":"media", payload: 160 μ-law bytes (Base64)}
    end
    T->>S: {"event":"stop"}
    S-->>T: close 1000
    S-->>D: calls.live: completed
```

## The messages (Twilio's real shapes)

From Twilio to us. All numbers arrive as strings:

```json
{ "event": "connected", "protocol": "Call", "version": "1.0.0" }
{ "event": "start", "sequenceNumber": "1", "streamSid": "MZ…",
  "start": { "accountSid": "AC…", "streamSid": "MZ…", "callSid": "CA…", "tracks": ["inbound"],
             "mediaFormat": { "encoding": "audio/x-mulaw", "sampleRate": 8000, "channels": 1 },
             "customParameters": { "callId": "…", "streamToken": "…" } } }
{ "event": "media", "sequenceNumber": "2", "streamSid": "MZ…",
  "media": { "track": "inbound", "chunk": "1", "timestamp": "0", "payload": "/38A…" } }
{ "event": "mark", "sequenceNumber": "9", "streamSid": "MZ…", "mark": { "name": "greeting-done" } }
{ "event": "dtmf", "sequenceNumber": "10", "streamSid": "MZ…", "dtmf": { "track": "inbound_track", "digit": "1" } }
{ "event": "stop", "sequenceNumber": "11", "streamSid": "MZ…", "stop": { "accountSid": "AC…", "callSid": "CA…" } }
```

From us to Twilio:

```json
{ "event": "media", "streamSid": "MZ…", "media": { "payload": "…" } }   // audio to play
{ "event": "mark",  "streamSid": "MZ…", "mark": { "name": "greeting-done" } } // tell me when playback gets here
{ "event": "clear", "streamSid": "MZ…" }                                   // stop playing now (caller interrupted)
```

The schemas are "loose": Twilio may add fields, and a new field must never hang up a live call. Unknown **event types**
are ignored for the same reason.

## What is μ-law?

Telephones carry 8,000 samples per second. μ-law squeezes each 16-bit sample into **1 byte** on a logarithmic scale:
quiet sounds keep their detail, loud ones lose a little (about 3 %). So 20 ms of audio = 160 samples = **160 bytes**,
and Twilio sends 50 of those frames per second, **silence included**. That is why "no message for 15 s" safely means
the peer is gone.

## The checks, in order

```mermaid
flowchart TD
    U[Upgrade request] --> P{path exactly /ws/v1/twilio/media?}
    P -- no --> E404[404]
    P -- yes --> SD{shutting down?}
    SD -- yes --> E503a[503]
    SD -- no --> O{Origin header?}
    O -- yes: a browser --> E403[403]
    O -- no --> SIG{X-Twilio-Signature over the PUBLIC wss URL?}
    SIG -- no --> E401[401]
    SIG -- yes --> CAP{fewer than TWILIO_MEDIA_MAX_STREAMS?}
    CAP -- no --> E503b[503 + Retry-After]
    CAP -- yes --> WS[WebSocket open]
    WS --> ST{start within 10 s with a valid one-time token + callId?}
    ST -- no --> C1008[close 1008]
    ST -- yes --> STREAM[streaming: media / mark / dtmf ... stop → close 1000]
```

- **The signature** is the same HMAC-SHA1 as for webhooks (step 4.1), over the stream URL with **no parameters**.
  Twilio's docs don't say exactly which spelling it signs for a WebSocket, so we accept `wss://` or `https://`, with
  or without a trailing `/`, and log which one matched. The live test in step 4.5 tells us which one Twilio uses.
- **Why the token as well?** Twilio's signature has no timestamp. A captured handshake would verify forever.
  The token is single-use and expires after 2 minutes. A replayed handshake gets in, but its `start` is refused
  (1008), and it can only send 5 bad messages or wait 10 s before it is closed.
- **A tampered `callId`** burns the token: even the honest `start` that follows is refused. Tampering ends the
  stream instead of letting anyone retry.

## When a stream ends

| How | Close code | Recorded as |
|---|---|---|
| Twilio sends `stop` (caller hung up) | 1000 | `reason: "stop"` |
| The socket drops | (none) | `socket-closed` |
| No message for 15 s | terminate (1006) | `idle-timeout` |
| 5 invalid messages | 1008 | `protocol-violation` |
| Server shutting down | 1001 | `server-shutdown` |

In every case the call's end is recorded **exactly once**: the call is marked completed and its frames and bytes are
stored. Shutdown waits for these writes before the database pool closes. Twilio's own final status callback may still
arrive later with the exact `CallDuration` (step 4.2's state machine accepts it).

## Backpressure when we talk back

`bufferedAmount` is data we handed to the socket that hasn't left yet. Above 256 KB, `sendAudio` **skips** the frame
and counts it (`outboundDropped`): a missing 20 ms is a tiny glitch, while waiting would delay every word after it.
Marks and `clear` are tiny control messages and are always sent.

## Live updates for staff: `calls.live`

```json
{ "type": "subscribe", "id": "1", "payload": { "channel": "calls.live" } }
```

Only `staff` and `admin` may subscribe, in every environment. Each change of a call is broadcast as
`{ "event": "call.updated", "call": <the same masked object as GET /calls> }`. Broadcasts are droppable (a slow client
skips one), so a client re-reads `GET /calls?state=active` after (re)subscribing.

## Privacy rules (enforced by tests)

- Audio is never logged. The log redactor also drops keys named `payload`, `audio` and `digit(s)`.
- Key presses (DTMF) are counted, never logged: callers type dates of birth and numbers.
- Phone numbers appear only masked (`***0123`), in logs and broadcasts.
- The stream token is never logged.
- The test fixture is **synthetic**: voiced "syllables" made from harmonics, not a recording of anyone.

## Try it (PowerShell)

```powershell
# Terminal 1: the API (memory provider, Twilio development placeholders: no account needed)
npm run dev

# Terminal 2: a whole call, 4 s of synthetic audio in real time
npm run simulate:call
# Simulated call CA… from ***0123 → http://localhost:3000 (signed for http://localhost:3000)
# POST /voice → 200
# Media Stream → ws://localhost:3000/ws/v1/twilio/media (signed for ws://localhost:3000/ws/v1/twilio/media), 4 s of audio
# Stream MZ…: 200 frames sent; server closed with 1000 (Stream stopped)
# POST /status (completed, 4 s) → 204

# Faster, with two key presses, or your own audio (mono 8 kHz WAV, μ-law or 16-bit PCM):
npm run simulate:call -- --fast --dtmf 12
npm run simulate:call -- --audio C:\path\to\my-test.wav

# What staff see
curl.exe -s "http://localhost:3000/api/v1/calls?pageSize=1" -H "X-Dev-User-Id: staff-1" -H "X-Dev-User-Roles: staff"
```

In terminal 1 you'll see `Media Stream signature verified`, `Media Stream started` and `Media Stream ended` with
`mediaFrames: 200`, `audioSeconds: 4`, `sequenceGaps: 0`, and no audio or phone numbers.

To regenerate the fixture: `npx tsx src/modules/telephony/simulator/audio-fixture.cli.ts`.

## Tests

- `tests/services/telephony-audio.test.ts` (10): μ-law reference values, every byte round-trips, PCM error bound,
  20 ms framing; WAV build/parse, odd lengths, PCM → μ-law, refusals (stereo, 16 kHz, float, truncated); the fixture is
  4 s of speech-like audio and equals the generator's output.
- `tests/services/twilio-media-units.test.ts` (9): every documented message shape parses; extra fields tolerated;
  malformed rejected; sequence gaps; outbound shapes; backpressure; the upgrade dispatcher; the `calls.live` rule in
  development and production; the broadcast is masked.
- `tests/api/twilio-media.test.ts` (21, real sockets): a whole call (200 frames, live updates ringing → in-progress →
  completed, no numbers, tokens or audio in logs); 401 without or with a wrong signature, or one over the local URL;
  forged `X-Forwarded-*`; accepted spellings; 403 Origin; 404; 503 capacity; production without Twilio → 404; wrong,
  replayed or tampered tokens, other account, missing parameters → 1008; 5 violations → 1008; unknown events ignored;
  dropped socket → call ended with its frames; DTMF to the handler, not the logs; audio + mark echo; `clear`;
  shutdown 1001 with the end recorded; start and idle timeouts (two real-timing smoke tests); doctors and patients
  can't subscribe to `calls.live`.
- `tests/integration/twilio-media.sqlserver.test.ts`: the same call on SQL Server (token consumed once, 200 frames,
  32,000 bytes, replay refused).

Totals: 538 unit/API tests + 164 integration tests passing.

## Interview questions

1. **Why check everything during the HTTP upgrade instead of accepting the socket and then closing it?**
   A refused upgrade is a normal HTTP error (401/403/503) that costs almost nothing. An accepted socket holds memory and
   a connection slot, and a "1008 later" gives clients no clear status code.
2. **Twilio's signature has no timestamp. How do you stop a replayed WebSocket handshake?** Put a single-use,
   short-lived secret in the TwiML (a `<Parameter>`) and require it in `start`. Store only its hash, and consume it
   atomically. A replay then passes the signature check but can't start a stream.
3. **Why handle a socket's messages one at a time (a promise queue)?** `start` does a database write. Media frames that
   arrive during that write must not be counted before the stream is accepted, and the end of the stream must be
   recorded after everything before it.
4. **The outbound socket is backed up. Drop audio or wait?** For live speech, drop (and count): a 20 ms gap is barely
   audible, while queueing delays every later word. Control messages (mark, clear) are tiny and must never be lost.
5. **How do you know a Media Stream's peer is dead without WebSocket pings?** Twilio sends a frame every 20 ms even
   during silence, so a long gap (15 s) means the peer is gone. Terminate the socket and record the call's end.

## বাংলা সারসংক্ষেপ

এই ধাপে Twilio Media Streams-এর WebSocket (`/ws/v1/twilio/media`) তৈরি হয়েছে। সকেট খোলার আগেই পাথ, ব্রাউজারের Origin, পাবলিক `wss://` URL-এর উপর Twilio সিগনেচার আর একসাথে কতগুলো স্ট্রিম চলছে তা যাচাই করা হয়। Twilio-র সিগনেচারে কোনো সময় থাকে না, তাই `start` মেসেজে আগের ধাপের একবার-ব্যবহারযোগ্য টোকেন লাগে। রিপ্লে করা হ্যান্ডশেক ঢুকতে পারলেও স্ট্রিম শুরু করতে পারে না (1008)। কলারের অডিও μ-law 8 kHz-এ ২০ মিলিসেকেন্ডের ফ্রেমে আসে। আমরা ফ্রেম গুনি, কিন্তু অডিও, কী-প্রেস বা পূর্ণ ফোন নম্বর কখনও লগ করি না। উল্টো দিকে অডিও, mark আর clear পাঠানো যায়, আর সকেট জমে গেলে অডিও ফ্রেম বাদ পড়ে (backpressure)। `TwilioMediaSimulator` Twilio-র আসল মেসেজ ফরম্যাটে একটি কৃত্রিম (কারও কণ্ঠ নয়) অডিও ফাইল বাজায়, আর `npm run simulate:call` পুরো একটি কল চালায়। স্টাফরা `calls.live` চ্যানেলে মাস্ক করা নম্বরসহ কলের লাইভ আপডেট পান।
