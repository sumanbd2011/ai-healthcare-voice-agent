# Step 4.6: Browser test calls (Twilio Voice JS SDK, "option C")

> **Status (2026-12-08):** the code is done and tested with simulators. The live Twilio part (API
> Key, TwiML App, one real browser call) is **deferred until you subscribe to Twilio**: ROADMAP
> Phase 9.2. Until then, step 5.1's local voice test (no Twilio) is the default way to test calls.

Before closing Phase 4 you asked for a cheaper, simpler way to test calls for Phases 5–7: talk to
the voice agent **from the browser**, with a headset, instead of a phone. This
step adds a development-only **Test call** button on the dashboard's Live calls page. The call goes
through Twilio exactly like a phone call: same signed webhook, same `<Connect><Stream>`, same Media
Stream, same Live calls row and call history.

## What we built

| Where | What |
|---|---|
| voice-service `src/config/index.ts` | `TWILIO_API_KEY_SID` (`SK…`), `TWILIO_API_KEY_SECRET` (secret, ≥ 16 chars), `TWILIO_TWIML_APP_SID` (`AP…`): all three or none, and only together with a real `TWILIO_ACCOUNT_SID` + `TWILIO_AUTH_TOKEN` → `config.telephony.voiceSdk` (or `null`). The config log shows only `browserTestCalls: "configured" / "disabled"` |
| `src/modules/telephony/browser-call/voice-access-token.ts` | `createVoiceAccessToken`: a Twilio Access Token (HS256 JWT, the same format twilio-node builds) with ONE grant: an outgoing call to our TwiML App. Built with `node:crypto` (no `twilio` package). `browserCallIdentity(userId)` = `test_` + 20 hex of a SHA-256 (a pseudonym, never the user ID) |
| `src/modules/telephony/browser-call/browser-call.routes.ts` | `POST /api/v1/telephony/browser-calls/token`: **development only** (not mounted in production), **staff/admin only**, 10-minute token, `Cache-Control: no-store`, 503 when the three keys are missing. Logs the pseudonym and expiry, never the token |
| `src/modules/telephony/twilio.schemas.ts` | `To` is optional for the voice webhook (a browser call through a TwiML App may send none) |
| `simulator/` + `npm run simulate:call -- --client <name>` | plays a browser call locally: `From=client:<name>`, `ApplicationSid`, no `To` |
| dashboard `src/dev/test-call/` | the button + dialog (status, timer, Mute, Hang up, headset tip), the `BrowserCallStarter` interface, the real Twilio starter (SDK loaded with `import()` only when a call starts), a context for a fake in tests |
| dashboard `src/pages/calls/` | a browser call shows as **Browser test call** / *No patient (test call)* instead of a masked number |

## How a browser call travels

```mermaid
sequenceDiagram
    autonumber
    participant B as Dashboard (localhost:5173)
    participant API as voice-service (localhost:3000)
    participant T as Twilio
    participant N as ngrok (public host)
    B->>API: POST /api/v1/telephony/browser-calls/token (staff, localhost only)
    API-->>B: { token (10 min, outgoing to AP… only), identity: test_… }
    B->>T: Voice JS SDK: device.connect() with the token (WebRTC, microphone)
    T->>N: POST /api/v1/telephony/twilio/voice (signed; From=client:test_…, ApplicationSid=AP…)
    N->>API: same request (tunnel guard: allowed path)
    API-->>T: TwiML <Connect><Stream url="wss://…/ws/v1/twilio/media"> + one-time streamToken
    T->>N: WebSocket /ws/v1/twilio/media (signed)
    N->>API: Media Stream: your voice as μ-law 8 kHz frames
    API-->>B: calls.live → the Live calls row appears
```

Steps 4–9 are **exactly** the phone-call path from 4.2/4.3. Only the first three steps are new.

## Why a TwiML App?

A phone number has a "when a call comes in, POST this URL" setting. A browser has no number, so
Twilio needs another place to look up that URL: a **TwiML App** is just a named Voice URL (+ status
callback URL). The access token names the app (`application_sid`), and Twilio calls the app's URL
when the browser dials. We point it at our existing `/telephony/twilio/voice` webhook, so nothing
on the server needed a second code path.

## The access token

```mermaid
flowchart LR
    K["API Key SID (SK…)<br/>+ API Key Secret"] -->|HMAC-SHA256| J["JWT<br/>iss = SK…, sub = AC…<br/>exp = now + 600 s<br/>grants.voice.outgoing.application_sid = AP…<br/>grants.identity = test_…"]
    J --> S["Twilio Voice SDK<br/>in the browser"]
```

- **Short-lived:** 10 minutes. It only has to last until the call starts.
- **Least privilege:** outgoing calls to OUR app only. No `incoming` grant (nobody can call the
  browser), no other app, no REST API access.
- **API Key, not the Auth Token:** a Standard API Key can be deleted on its own if it leaks; the
  Auth Token is the account's master secret and stays only on the server (webhook signatures).
- **Pseudonymous identity:** Twilio sees `test_<20 hex>`, a hash of the user ID, never the ID.
  Our webhook receives it as `From=client:test_…`, masked to `client:***` everywhere.

## Who can reach what

| Request | Through `localhost` | Through the ngrok host | In production |
|---|---|---|---|
| `POST /telephony/browser-calls/token` | staff/admin (others 403, no auth 401) | **404** (tunnel guard) | **404** (not mounted) |
| `POST /telephony/twilio/voice`, `/status` | signed only | signed only (already public since 4.1) | signed only |
| `/ws/v1/twilio/media` | signed only | signed only | signed only |

The SDK talks to **Twilio**, never to our ngrok host, so the tunnel's allow-list did not change:
"only what the SDK strictly needs" is nothing beyond the webhook Twilio already calls.

## The dashboard part (dev only)

- The Live calls page imports the button with `import.meta.env.DEV ? lazy(...) : null`. In a
  production build that is `null`: the button, the dialog and the Twilio SDK are **not in the
  bundle** (a Playwright test reads every built `.js` file and checks for SDK and dialog strings,
  after first proving those strings exist in their sources, so the check can fail).
- The SDK is a separate chunk, downloaded only when you press **Start call**.
- The page never shows the SDK's error text. Errors become kinds: *microphone*, *token*,
  *unsupported browser*, *other*, plus *not set up* (503) from our API.
- Closing the dialog hangs up. A call that finishes starting after the dialog closed is hung up
  at once.

![The Test call dialog at 1440 px](../../../dashboard/docs/phase-04/screenshots/4.6-test-call-dialog-1440.png)

## Try it (PowerShell)

Without Twilio (no keys): the button explains the setup.

```powershell
# Terminal 1
cd voice-service; npm run dev
# Terminal 2
cd dashboard; npm run dev
# Browser: http://localhost:5173 → Receptionist → Calls → Test call → Start call
#   → "Browser test calls are not set up. Add TWILIO_API_KEY_SID, …"

# The token endpoint directly (mock auth headers, development only):
curl.exe -i -X POST http://localhost:3000/api/v1/telephony/browser-calls/token `
  -H "X-Dev-User-Id: dev-staff-1" -H "X-Dev-User-Roles: staff"
# → 503 SERVICE_UNAVAILABLE without the keys; 200 { token, identity: "test_…", expiresAt, ttlSeconds: 600 } with them
curl.exe -i -X POST http://localhost:3000/api/v1/telephony/browser-calls/token `
  -H "X-Dev-User-Id: dev-doctor-1" -H "X-Dev-User-Roles: doctor"
# → 403 FORBIDDEN

# A browser call played by the simulator (no Twilio account):
cd voice-service; npm run simulate:call -- --client front_desk --fast
# → the Live calls page shows "Browser test call" until the simulated call ends
```

With Twilio: create the API Key and the TwiML App (`docs/USER-ACTIONS.md`, Phase 4.6), put the
three values into `.env`, restart, start ngrok, plug in a headset, then press **Test call**.

## Tests

- voice-service `tests/api/browser-call.test.ts` (10): config all-or-none and formats; the JWT's
  header, payload, grant, 600 s lifetime and signature (verified with the secret); the pseudonym;
  staff/admin 200, doctor/patient 403, no auth 401, 503 without keys, `no-store`; 404 through the
  tunnel host and in production; the log never contains the token or the API key secret; a browser-call
  webhook creates a call with `client:***`, an empty `toMasked` and `callerMatch: "none"`.
- dashboard `src/dev/test-call/test-call.test.tsx` (7, with a fake starter): token → SDK → ringing
  → connected → mute (`aria-pressed`) → hang up; 503 explains the setup and never starts the SDK;
  microphone refused; a failure mid-call; closing hangs up and returns focus; a browser call row;
  SDK error codes → failure kinds.
- dashboard E2E `e2e/dev/test-call.spec.ts`: the dialog with the real backend (keys blanked by
  the Playwright config, so it answers 503: no microphone, no Twilio, no cost), axe and no
  horizontal scroll at 1440/1024/390, screenshots `dashboard/docs/phase-04/screenshots/4.6-test-call-dialog-*.png`;
  `e2e/dev-only.spec.ts`: nothing of it in the production build.

## Interview questions

1. **Why does the browser need a token from our server at all?** The SDK must prove to Twilio
   which account it belongs to and what it may do. Only the server holds the API Key secret, so it
   signs a short JWT that grants exactly one thing (an outgoing call to our TwiML App) for a few
   minutes. The secret never reaches the browser.
2. **Why sign the JWT ourselves instead of installing the `twilio` package?** The format is a
   small, documented HS256 JWT; `node:crypto` builds it in ~20 lines, and a test checks every field
   against the format twilio-node produces. That avoids a large dependency for one function.
3. **The token endpoint is dev-only and staff-only. What else limits the damage of a leaked token?**
   It expires in 10 minutes, it can only call our own TwiML App (which runs our signed webhook),
   it carries no incoming grant, and the API Key can be deleted in the Console without touching
   the Auth Token.
4. **Why is the SDK loaded with `import()` behind `import.meta.env.DEV`?** Vite replaces
   `import.meta.env.DEV` with `false` in production builds, so the lazy import disappears and the
   SDK is never bundled. In development it is a separate chunk, fetched only when a call starts.
5. **Why use a pseudonym (`test_<hash>`) as the Twilio identity?** The identity travels to Twilio
   and back in the `From` field and may appear in Twilio's logs. A one-way hash still tells calls
   from different staff apart without sending our user IDs to a third party.

## বাংলা সারসংক্ষেপ

এই ধাপে ড্যাশবোর্ডের Live calls পেজে একটি "Test call" বাটন যোগ হয়েছে, যা শুধু ডেভেলপমেন্টে আর শুধু
স্টাফ/অ্যাডমিনের জন্য। এটি Twilio Voice JS SDK দিয়ে ব্রাউজারের মাইক্রোফোন (হেডসেট) থেকে কল করে।
কলটি একটি TwiML App হয়ে আমাদের আগের সাইন-করা `/telephony/twilio/voice` ওয়েবহুকে আসে, তাই ফোন কলের মতোই
`<Connect><Stream>` আর Media Stream চলে এবং Live calls ও কল হিস্টরিতে দেখা যায়। ব্যাকএন্ড
`POST /telephony/browser-calls/token` থেকে ১০ মিনিটের একটি টোকেন দেয়, যা শুধু আমাদের TwiML App-এ
আউটগোয়িং কল করতে পারে; পরিচয় হিসেবে ইউজার আইডির বদলে একটি হ্যাশ (`test_…`) যায়। API Key-এর SID ও
Secret আর TwiML App-এর SID শুধু `.env`-এ থাকে। টোকেন এন্ডপয়েন্ট ngrok দিয়ে পৌঁছানো যায় না (tunnel guard),
প্রোডাকশনে নেই, আর SDK প্রোডাকশন বান্ডেলে ঢোকে না। Phase 5–7-এ কল টেস্ট করার এটাই হবে মূল উপায়।
