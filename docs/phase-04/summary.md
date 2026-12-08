# Phase 4 Summary: Twilio telephony (simulator-first)

Phase 4 connected the clinic to the phone network, as far as possible without paying for it.
A call arrives as a signed Twilio webhook. We store it, link the caller to a patient when exactly
one has that number, and answer with TwiML that opens a **Media Stream**: a WebSocket carrying the
caller's voice as 8 kHz μ-law frames. Staff watch calls live on the dashboard. Everything was built
and tested against local simulators that speak Twilio's exact formats.

> **Live tests: not yet run.** On 2026-12-08 you decided to subscribe to Twilio (and the other paid
> providers) later. The real phone call (4.5) and the real browser call (live part of 4.6) are
> **[DEFERRED — needs paid Twilio]**: ROADMAP Phase 9.1 and 9.2 have the exact steps. This phase
> closes on simulator evidence only.

## What was built, step by step

| Step | What | Doc |
|---|---|---|
| 4.1 | Twilio webhook security: HMAC-SHA1 signature over `PUBLIC_BASE_URL` + path + sorted params (documented vector reproduced, constant-time), form-urlencoded router (415 → 401 → 403 → 422), masked phone numbers in logs, webhook simulator, **tunnel guard** (through ngrok only Twilio's endpoints answer) | `step-4.1.md` |
| 4.2 | Incoming call → `<Connect><Stream>`: `dbo.Calls`, memory + SQL repositories under one contract suite, caller lookup (link only on one match), one-time hashed stream token, forward-only status machine, staff `GET /calls` | `step-4.2.md` |
| 4.3 | Media Streams WebSocket: signed upgrade, Twilio event schemas, per-stream state machine (token at `start`, ordered handling, timeouts, detach once), outbound audio with backpressure, G.711 + WAV utilities, media simulator + `npm run simulate:call`, staff-only `calls.live` channel | `step-4.3.md` |
| 4.4 | Dashboard: Live calls, Call history, call detail, overview live box (REST + `calls.live`, stale-answer race handled) | `dashboard/docs/phase-04/step-4.4.md` |
| 4.5 | Live phone call through ngrok | **deferred → Phase 9.1** |
| 4.6 | Browser test calls (Twilio Voice JS SDK): dev-only staff token endpoint (outgoing-only JWT, pseudonymous identity), dev-only Test call dialog (SDK lazy-loaded, absent from production), `simulate:call --client` | `step-4.6.md`; live part **deferred → Phase 9.2** |
| 4.7 | This close: independent review, fixes, this summary | this file |

## Architecture at the end of Phase 4

```mermaid
flowchart LR
    subgraph Twilio["Twilio (simulated in tests and dev)"]
        PSTN["Phone / browser caller"]
    end
    subgraph Tunnel["ngrok host (dev) — tunnel guard"]
        G{"only /telephony/twilio/voice,<br/>/status and /ws/v1/twilio/media"}
    end
    subgraph API["voice-service"]
        WH["Twilio webhooks<br/>(signature, AccountSid, Zod)"]
        CS["CallService<br/>(caller lookup, stream token,<br/>status machine, stale-call sweep)"]
        MS["Media Streams server<br/>(signed upgrade, start token,<br/>MediaStreamHandler hook)"]
        RT["Realtime server<br/>calls.live (staff/admin)"]
        DB[("dbo.Calls")]
    end
    subgraph Dash["dashboard"]
        LC["Live calls / History / Detail"]
    end
    PSTN -- "POST /voice, /status" --> G --> WH --> CS --> DB
    PSTN -- "wss media" --> G --> MS --> CS
    CS -- "call.updated (masked)" --> RT --> LC
    LC -- "GET /calls" --> API
```

## Key ideas worth remembering

- **Sign the public URL, not the request you received.** Behind ngrok the server sees
  `http://127.0.0.1:3000/...`, but Twilio signed `https://<domain>/...`. We rebuild the URL from
  `PUBLIC_BASE_URL` and never trust `Host` or `X-Forwarded-*` for it.
- **Twilio's signatures have no timestamp**, so a captured request can be replayed. For the media
  stream a one-time token in the TwiML (only its SHA-256 stored, 2-minute TTL, consumed atomically)
  makes a replayed handshake useless.
- **Status callbacks arrive late, twice, or out of order.** `applyStatusUpdate` only moves forward
  (queued < ringing < in-progress < ended); an ended call is final except a duration filling in.
- **Phone numbers are PHI.** They are stored, but every response, broadcast and log line carries
  only `***1234` (`client:***` for browser calls).
- **Check everything at the upgrade.** A refused WebSocket upgrade is an ordinary HTTP error; an
  accepted-then-closed socket wastes a slot and hides the reason.
- **Calls can lose their end.** If the server is down when Twilio's final callback arrives, the call
  would stay "active" for ever. Maintenance now ends calls that cannot still be live (see review).
- **Dev-only means unreachable**: not mounted in production, refused through the tunnel, and (in the
  dashboard) not even in the production bundle, each proven by a test.

## Numbers

- voice-service: **564 unit/API tests + 164 integration tests** passing (Phase 3 end: 453 + 152).
- dashboard: **226 unit tests + 96 Playwright tests** passing (axe, 3 widths, screenshots; one day-navigation test failed once under load in the full run and passed 3 of 3 runs on its own).
- 1 migration (`2026_12_07_007_create_calls`), 2 WebSocket endpoints on one port, 0 paid services used.

## Independent review (4.7)

A separate reviewer read both repositories' Phase 4 changes, ran the unit tests and looked at every
screenshot. Findings and what was done:

| # | Severity | Finding | Outcome |
|---|---|---|---|
| 1 | high | Real Twilio values pasted into the dev placeholders in `src/constants/app.ts` (uncommitted, not from Claude's edits) | **Not committed**; the file is left for you to restore (see below). Never staged by any commit since |
| 2 | medium | `npm test` (and integration tests) depended on the developer's `.env`: a half-filled `TWILIO_*` block made 7 files fail at import | **Fixed**: `tests/helpers/hermetic-env.ts` preload; unit tests never read `.env`, integration tests take only `DB_*` / `TEST_DB_NAME` from it; a test pins it |
| 3 | low | A call whose stream never started, or whose end was lost (crash, server down), stayed "active" for ever | **Fixed**: `CallService.endStaleCalls` as the `stale-calls` maintenance task: never started + older than 10 min → `failed`; answered + older than Twilio's 4 h limit + 15 min → `completed`; through the same forward-only state machine, broadcast; 4 tests |
| 4 | low | The overview's live-calls box said "No live calls" when loading failed | **Fixed**: inline error + Try again; test |
| 5 | low | The browser-call token had `nbf = now`: a fast local clock could make Twilio refuse a fresh token | **Fixed**: no `nbf` (like twilio-node by default); test |
| 6 | low | Untested risky paths: dialog closed while a call is still starting; socket closed while `start` is attaching; WebSocket path spellings through the tunnel | **Fixed**: three new tests (the path test also has a localhost control, which caught a wrong path in the first draft of the test itself) |
| 7 | nit | A doc comment in `src/constants/app.ts` sits above the wrong constant | Left: that file holds your uncommitted edit (finding 1) |
| 8 | nit | Screenshots: 4.4 live-calls predates the Test call button; "Several patients share this num…" cut at 1024 px; "Calls › History" breadcrumb on a live call | **Fixed**: patient cells wrap (`wrap` column option), live calls get a "Live calls" breadcrumb, 4.4 screenshots retaken |

Clean areas (reviewer): signature verification, tunnel guard (HTTP + WebSocket), stream token, access
token format, dev-only gating, PHI in DTOs/broadcasts/logs, status machine locking, stream lifecycle,
live-update races, accessibility of the new pages.

### Your action on finding 1

`src/constants/app.ts` has an uncommitted change that replaced the three fictional development
placeholders with real-looking values. Restore it yourself: `git checkout -- src/constants/app.ts`
in `voice-service` (it only undoes that edit). Real values belong in `.env` only. Because one of them
matches your API key secret, rotating that key in the Twilio Console is cheap insurance. Also fix
`.env`: `TWILIO_TWIML_APP_SID` holds an `AC…` value and `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN`
are missing, so `npm run dev` refuses to start. Since Twilio is deferred, the simplest fix is to
blank all `TWILIO_*` lines for now.

## Known limitations / future work

- No real Twilio call has been made yet (Phase 9.1, 9.2). Which URL spelling Twilio signs for the
  WebSocket is logged on the first real stream, to confirm the simulator's assumption.
- The tunnel guard trusts `Host` + proxy headers; with `HOST=0.0.0.0` anyone on the LAN can claim to
  be local. Keep the dev server on localhost.
- The stale-call sweep sees at most one batch of the oldest active calls per run; more than 500
  long-running answered calls would delay ending older unanswered ones by a run.
- No audio is consumed yet: the `MediaStreamHandler` hook is where Phase 5's speech-to-text plugs in.

## Quiz (10 questions)

1. Twilio calls `https://clinic.ngrok-free.app/api/v1/telephony/twilio/voice`, but your server sees
   `http://127.0.0.1:3000/...`. Which URL do you use to check the signature, and why not the Host header?
   <details><summary>Answer</summary>The public one, rebuilt from PUBLIC_BASE_URL + req.originalUrl, because that is what Twilio signed. Host and X-Forwarded-* come from the request and can be forged; if we built the URL from them, an attacker could choose the URL their signature is checked against.</details>

2. Why is the signature compared with `timingSafeEqual` instead of `===`?
   <details><summary>Answer</summary>`===` stops at the first different character, so the response time leaks how many leading characters were right; an attacker can guess a signature byte by byte. A constant-time comparison takes the same time whatever matches.</details>

3. Twilio's signature has no timestamp. What stops someone replaying a captured Media Stream handshake?
   <details><summary>Answer</summary>The `start` message must carry the one-time streamToken from our TwiML. Only its SHA-256 is stored, it expires after 2 minutes, and one atomic UPDATE consumes it. A replay passes the signature check but the token is already used, so the stream is closed with 1008.</details>

4. Two status callbacks arrive out of order: `completed` first, then `ringing`. What does the call show?
   <details><summary>Answer</summary>Completed. The state machine only moves forward (queued < ringing < in-progress < ended) and an ended call is final, except that the same end status may fill in a missing CallDuration. The late `ringing` changes nothing.</details>

5. Why does a family's shared phone number give `callerMatch: "multiple"` and no linked patient?
   <details><summary>Answer</summary>Phone numbers are not unique per patient. Linking the call to one of several patients would be a guess, and showing the wrong patient's record is a privacy incident. We link only when exactly one patient has the number.</details>

6. The outbound socket to Twilio is backed up. What happens to audio and to marks, and why the difference?
   <details><summary>Answer</summary>Audio frames are skipped (and counted) above 256 KB buffered: late speech is worse than a short gap. Marks and clear are tiny control messages that the conversation logic depends on, so they are always sent.</details>

7. With ngrok running, someone opens `https://<your-domain>/api/v1/doctors`. What do they get, and how does the server know the request came through the tunnel?
   <details><summary>Answer</summary>The ordinary 404 ROUTE_NOT_FOUND, identical to an unknown path. A request counts as public unless its Host is loopback AND it has no proxy header (X-Forwarded-*, Forwarded, X-Real-IP); ngrok adds those. Only the two Twilio webhooks and the Media Streams upgrade are allowed through.</details>

8. The server was down when Twilio sent a call's final status callback. Before this phase's review, what happened to that call, and what happens now?
   <details><summary>Answer</summary>Before: it stayed "active" for ever on Live calls. Now the stale-calls maintenance task ends it: never answered and older than 10 minutes → failed; answered and older than Twilio's 4-hour limit plus a margin → completed. It uses the normal state machine, so a real end that arrives first wins.</details>

9. Why is the browser test call's identity `test_<hash>` and not the staff member's user ID? Why no `nbf` in the token?
   <details><summary>Answer</summary>The identity goes to Twilio and comes back as From=client:…; a one-way hash tells staff apart without giving a third party our user IDs. Without `nbf`, a local clock running slightly ahead of Twilio's cannot make a fresh token "not yet valid"; the short `exp` still limits it.</details>

10. `npm test` passed on the reviewer's machine only with three variables blanked. What was wrong, and how was it fixed?
    <details><summary>Answer</summary>Importing the config module loaded the developer's .env, and an invalid TWILIO_* block made config validation throw at import, so test files failed before running. A preload now sets VOICE_SERVICE_IGNORE_DOTENV for every test process: unit tests build their own config, integration tests take only DB_* and TEST_DB_NAME from .env. Results no longer depend on whose machine runs them.</details>

## বাংলা সারসংক্ষেপ

Phase 4-এ ক্লিনিককে ফোন নেটওয়ার্কের সাথে যুক্ত করা হয়েছে, কিন্তু কোনো পেইড অ্যাকাউন্ট ছাড়াই: সব কিছু
Twilio-র হুবহু ফরম্যাটে কথা বলা লোকাল সিমুলেটর দিয়ে তৈরি ও পরীক্ষা করা। কল আসে সাইন-করা ওয়েবহুক হিসেবে;
আমরা পাবলিক URL দিয়ে সিগনেচার যাচাই করি, কল সংরক্ষণ করি, ঠিক একজন রোগীর নম্বর মিললে তবেই রোগীকে যুক্ত করি,
আর একবার-ব্যবহারযোগ্য টোকেনসহ Media Stream খুলি। স্টাফরা ড্যাশবোর্ডে লাইভ কল, হিস্টরি আর বিস্তারিত দেখেন;
ফোন নম্বর সবসময় মাস্ক করা (`***1234`)। ngrok চালু থাকলে tunnel guard শুধু Twilio-র এন্ডপয়েন্টগুলো খোলা রাখে।
স্বাধীন রিভিউয়ের পর ঠিক করা হয়েছে: টেস্ট এখন ডেভেলপারের `.env`-এর উপর নির্ভর করে না, শেষ-না-হওয়া "ভূতুড়ে" কল
মেইনটেন্যান্স নিজেই শেষ করে, ওভারভিউতে লোড ব্যর্থ হলে ভুল করে "No live calls" দেখায় না, টোকেন থেকে `nbf` বাদ।
আসল ফোন কল আর ব্রাউজার কল এখনও চালানো হয়নি: Twilio সাবস্ক্রাইব করার পর Phase 9-এ একসাথে করা হবে।
