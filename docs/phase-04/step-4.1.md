# Step 4.1: Twilio webhook security, a form-urlencoded router, and a webhook simulator

> Phase 4 (Twilio telephony) is built **simulator-first**: every step runs and is tested with no Twilio
> account and no ngrok. The few things only you can do (account, number, ngrok, a real call) are collected
> in `docs/USER-ACTIONS.md` at the end of the phase.

## What we built

| Piece | File | What it does |
|---|---|---|
| Configuration | `src/config/index.ts` | `TWILIO_ACCOUNT_SID` + `TWILIO_AUTH_TOKEN` (both or neither), `PUBLIC_BASE_URL`, `TWILIO_MEDIA_MAX_STREAMS`. Development falls back to fictional placeholders; production without them = Twilio disabled (404). |
| Signature algorithm | `src/modules/telephony/twilio-signature.ts` | Twilio's documented HMAC-SHA1 scheme, port variants, WebSocket variants, constant-time compare |
| Verifier | `twilio-signature.verifier.ts` | The same algorithm behind the existing `WebhookSignatureVerifier` interface |
| Router | `twilio.routes.ts` | `POST /api/v1/telephony/twilio/voice` (answers TwiML) and `/status` (204); raw form body → signature (401) → AccountSid (403) → Zod (422) |
| TwiML | `twiml.ts` | Escaped XML builders: `sayAndHangup`, `connectStream` (used in 4.2) |
| Masking | `src/utils/mask-phone.ts` + `redact.ts` | `***5678`; Twilio's `From`/`To`/`Caller`/`Called`/`ForwardedFrom`/`CallerName` keys are redacted in logs |
| Simulator | `simulator/twilio-webhook-simulator.ts` + `npm run simulate:call` | Sends signed, form-urlencoded requests exactly like Twilio, through a pretend proxy |

## How Twilio proves a request is really from Twilio

Twilio signs every webhook with your **Auth Token**, a secret only Twilio and your server know.

```mermaid
flowchart LR
    A["Public URL Twilio called<br/>https://clinic.ngrok-free.app/api/v1/telephony/twilio/voice"] --> C
    B["Form parameters, sorted by name<br/>AccountSid AC… · CallSid CA… · From +1555… · To …"] --> C
    C["URL + name1 + value1 + name2 + value2 …"] --> D["HMAC-SHA1 with the Auth Token"]
    D --> E["Base64"] --> F{"equals the<br/>X-Twilio-Signature header?"}
    F -- yes --> G[handle the call]
    F -- no --> H[401]
```

Twilio's own documented example is a test (`tests/services/twilio-signature.test.ts`): token `12345`,
URL `https://example.com/myapp.php?foo=1&bar=2`, the five example parameters → `L/OH5YylLD5NRKLltdqwSvS0BnU=`.
Our code produces exactly that value.

Details that matter:
- **The query string is part of the URL**; form parameters are **sorted case-sensitively** (`B` before `a`).
- A name that appears twice: values de-duplicated and sorted, each appended as name + value (what Twilio's Node library does).
- **Ports:** Twilio drops the port for HTTPS voice webhooks, so we accept the URL with and without the default port.
- **WebSocket handshakes** (step 4.3): Twilio's docs suggest also trying a trailing `/`; they do not say whether `wss://` or `https://` is signed, so both are tried and the live test (4.5) logs which one matched.
- Comparison is **constant-time** (`timingSafeEqual`), so response timing reveals nothing.

## The proxy (ngrok) case: why `PUBLIC_BASE_URL` exists

```mermaid
sequenceDiagram
    participant T as Twilio
    participant N as ngrok (https://clinic.ngrok-free.app)
    participant S as voice-service (http://localhost:3000)
    T->>N: POST https://clinic.ngrok-free.app/api/v1/telephony/twilio/voice<br/>X-Twilio-Signature: (over the https URL)
    N->>S: POST http://localhost:3000/api/v1/telephony/twilio/voice<br/>X-Forwarded-Host: clinic.ngrok-free.app
    Note over S: Twilio signed the PUBLIC URL.<br/>We rebuild it from PUBLIC_BASE_URL + path,<br/>never from Host / X-Forwarded-* (anyone can send those).
    S-->>N: 200 TwiML
    N-->>T: 200 TwiML
```

Two mistakes this prevents (both are tests in `tests/api/twilio-webhooks.test.ts`):
1. **Validating the local URL** (`http://localhost:3000/...`): every real Twilio request would fail → 401.
2. **Trusting `X-Forwarded-Host`**: an attacker could name their own host and present a signature made for it → we ignore the header → 401.

`TRUST_PROXY_HOPS=1` behind ngrok is a separate setting: it makes `req.ip` the caller's IP (rate limiting), it is **not** used for signatures.

### Tunnel guard (added before the first live test)

A tunnel puts the **whole** dev server on the internet: mock sign-in (`X-Dev-User-*`), the REST
API, `/dev/chat`, the docs and the diagnostics. So while `PUBLIC_BASE_URL` is a public host
(development only), a request that did not come straight from this machine may reach **only**:

- `POST /api/v1/telephony/twilio/voice` and `/status` (exact paths);
- the WebSocket upgrade to `/ws/v1/twilio/media`.

Everything else gets the ordinary `404 ROUTE_NOT_FOUND`. It looks the same as an unknown path,
so the tunnel reveals nothing. The guard runs before CORS, so preflights get the 404 too.

"Straight from this machine" means a loopback `Host` (`localhost`, `127.x`, `[::1]`) **and** no
proxy header (`X-Forwarded-*`, `Forwarded`, `X-Real-IP`). The guard fails closed:

| Request | Result |
|---|---|
| through ngrok: `Host` = the ngrok domain | public: Twilio paths only |
| `ngrok --host-header=rewrite`: `Host: localhost`, but `X-Forwarded-For` added | public |
| another host (a LAN IP), no `Host`, a malformed `Host` | public |
| the dashboard's Vite proxy, `curl localhost:3000`, tests on `127.0.0.1` | local: everything works as before |

Here, unlike in signature checks, it is safe to read `Host` and `X-Forwarded-*`. A forged header
can only make a request **more** restricted, never less. The guard is off when `PUBLIC_BASE_URL`
is loopback (the default) and in production, where the public host IS the API behind real
authentication. Code: `src/middleware/public-host-guard.middleware.ts`. Tests:
`tests/api/public-host-guard.test.ts`, which sends forged `Host` headers with `node:http`.

## Order of checks in the router

1. Content-Type must be `application/x-www-form-urlencoded` → else **415**.
2. Signature over `PUBLIC_BASE_URL + originalUrl` and the raw form body → else **401** (`INVALID_SIGNATURE`, no reason given to the sender; the reason is logged).
3. `AccountSid` must be this account's → else **403**.
4. Zod validation of the parameters we use (`CallSid` = `CA` + 32 hex, `CallStatus`, `Direction`, …) → else **422**.

The router is mounted **before** `express.json()` / `express.urlencoded()` (like the generic webhooks), because the
signature covers the parameters exactly as sent; we parse the raw body ourselves.

Why not the generic `/webhooks/:provider` pipeline? Twilio's voice webhook must answer **synchronously with TwiML**
(XML that tells Twilio what to do), not a JSON acknowledgement. So Twilio gets its own router, while the signature
check reuses the existing `WebhookSignatureVerifier` interface (`TwilioSignatureVerifier`).

In this step `/voice` answers a placeholder ("not available yet", then hang up); step 4.2 stores calls and connects the Media Stream.

## Phone numbers are PHI

- Logs only ever carry `maskPhone(...)`: `+15555550123` → `***0123` (a fixed `***` also hides the number's length).
- The log redactor drops any key named `From`, `To`, `Caller`, `Called`, `ForwardedFrom` or `CallerName` (any case), as a safety net.
- Tests and the simulator use fictional `555-01xx` numbers only.

## Try it (PowerShell)

```powershell
# Terminal 1: the API (development placeholders for Twilio, no account needed)
npm run dev

# Terminal 2: play Twilio against it
npm run simulate:call
# Simulated call CA… from ***0123 → http://localhost:3000 (signed for http://localhost:3000)
# POST /voice → 200
# <?xml version="1.0" encoding="UTF-8"?><Response><Say>Thank you for calling…</Say><Hangup/></Response>
# POST /status (in-progress) → 204
# POST /status (completed) → 204

# A forged request is refused:
curl.exe -s -X POST http://localhost:3000/api/v1/telephony/twilio/voice -H "Content-Type: application/x-www-form-urlencoded" -H "X-Twilio-Signature: AAAA" --data "CallSid=CA00000000000000000000000000000000"
# {"success":false,"message":"Invalid webhook signature",...}
```

If you run the API on another port, give both programs the same `PUBLIC_BASE_URL` (the simulator signs for it):
`$env:PUBLIC_BASE_URL="http://localhost:3107"; npm run simulate:call -- --target http://localhost:3107`.

## Tests

- `tests/services/twilio-signature.test.ts`: Twilio's documented vector; order independence; case-sensitive sort;
  repeated names; form decoding; tampered parameter / added / removed / other URL / other token / missing header;
  port variants; WebSocket variants; TwiML escaping; `maskPhone`; log redaction of Twilio keys.
- `tests/api/twilio-webhooks.test.ts`: through the real app with the simulator: signed → 200 TwiML; status → 204;
  tampered body / URL → 401; signed query string → 200; forged `X-Forwarded-Host` → 401; local-URL signature → 401;
  wrong token / no header → 401; other account → 403; bad params → 422; JSON → 415; GET → 405; production without
  Twilio → 404; config rules (placeholders refused in production, https `PUBLIC_BASE_URL`, both-or-neither, secrets never echoed).

## Interview questions

1. **Why does Twilio sign the URL and not only the body?** So a signed request can't be replayed against another
   endpoint or with another query string: the destination is part of what is signed.
2. **Your server is behind ngrok and every Twilio request fails validation. Why?** You validate the local URL
   (`http://localhost:3000/...`) but Twilio signed the public `https://…ngrok-free.app/...` URL. Configure the public
   URL (`PUBLIC_BASE_URL`) and validate against it.
3. **Why not rebuild the URL from `X-Forwarded-Host`?** Clients control that header. An attacker could choose the host
   the signature is checked against. A configured value can't be influenced by a request.
4. **Why compare signatures with `timingSafeEqual`?** A normal string comparison stops at the first different
   character, so response times leak how much of a guess was right.
5. **Twilio has no timestamp in its signature. What does that mean?** A captured request can be replayed. Mitigations:
   HTTPS everywhere (nothing to capture), idempotent handlers (a replayed status changes nothing), and one-time tokens
   for anything powerful (the Media Stream token in step 4.2/4.3).

## বাংলা সারসংক্ষেপ

Twilio প্রতিটি ওয়েবহুকে `X-Twilio-Signature` পাঠায়: পাবলিক URL আর নাম অনুযায়ী সাজানো ফর্ম প্যারামিটারগুলোর উপর Auth Token দিয়ে HMAC-SHA1। আমরা Twilio-র ডকুমেন্টেড উদাহরণ হুবহু মিলিয়ে টেস্ট করেছি। ngrok-এর পেছনে সার্ভার লোকাল URL দেখে, কিন্তু Twilio পাবলিক URL সাইন করে, তাই আমরা `PUBLIC_BASE_URL` + পাথ দিয়ে যাচাই করি এবং `X-Forwarded-*` হেডার কখনও বিশ্বাস করি না। ভুল সিগনেচার → 401, অন্য অ্যাকাউন্ট → 403। ফোন নম্বর PHI, তাই লগে শুধু শেষ ৪ সংখ্যা (`***0123`) থাকে। `npm run simulate:call` কোনো Twilio অ্যাকাউন্ট ছাড়াই Twilio-র মতো সাইন করা রিকোয়েস্ট পাঠায়।
