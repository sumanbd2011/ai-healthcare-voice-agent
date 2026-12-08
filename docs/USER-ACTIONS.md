# USER ACTIONS

Things only you can do: accounts, keys, phone calls, decisions. Each entry gives exact steps.
When a step in `docs/ROADMAP.md` is blocked, the instructions appear here, and work stops until you report back.

**Never paste secrets into chat, code, docs or commits.** Put them in `.env` (it is git-ignored) yourself.

## Pending

### Phase 4.0 + 4.5: Twilio + ngrok, then one real test call

Everything in Phase 4 so far (4.1–4.4) runs and is tested **without** Twilio. Local simulators
send signed webhooks and a signed Media Stream with synthetic audio. Only the last step, **4.5**,
needs real accounts: one real call through ngrok to the running voice-service, watched on the
dashboard's Live calls page.

**Prices: none are written here on purpose.** Check them yourself on Twilio's pricing pages (links
below) and your mobile operator's site on the day you sign up. They change, and they depend on the
country and the number type.

#### 1. Twilio account, and why a trial is not enough

1. Sign up at <https://www.twilio.com/try-twilio> with your own Bangladesh mobile number. That
   number is verified automatically.
2. Twilio's trial rules (as documented on <https://www.twilio.com/docs/usage/trials> and
   <https://www.twilio.com/docs/usage/trials/try-out-voice>; re-read them, they change):
   - calls only to and from **verified** numbers (up to 5), and only within your sign-up country;
   - 10 minutes per call, a total voice quota, 5 concurrent calls, and 30 days;
   - trial numbers are shared Twilio numbers, and you cannot keep one after upgrading;
   - **`<Stream>` is a blocked verb on trial accounts.** Twilio replaces it with *"The Stream verb
     is not available on trial accounts."*
3. **Consequence:** our incoming-call answer is `<Connect><Stream>`, so **a trial account cannot
   run the 4.5 test**: the caller would only hear that sentence. `<Dial><Number>` is blocked too,
   and Phase 7's hand-off to staff needs it.
   - **Upgrade the account:** Console → **Admin → Account billing → Upgrade**. Add the smallest
     balance it allows; check the minimum on that screen.
   - Optional: a usage trigger or alert under Billing, so a mistake cannot drain the balance.

#### 2. A phone number

After upgrading: Console → **Phone Numbers → Manage → Buy a number**. Tick **Voice**.

- A **US local number** is usually the simplest for testing.
- Some countries need a regulatory bundle (an identity or address). Twilio shows that on the
  number before you buy, and <https://www.twilio.com/en-us/guidelines> explains the rules.
- Check the monthly number price on <https://www.twilio.com/en-us/voice/pricing/us> (or the page
  of the country you pick).

#### 3. ngrok (a public https URL for your laptop)

1. Create a free account at <https://ngrok.com>.
2. Install ngrok for Windows from <https://ngrok.com/download>.
3. In **your own** terminal (never in chat), run `ngrok config add-authtoken <your token>`. The
   token is on the ngrok dashboard → *Your Authtoken*.
4. The free plan gives you **one fixed dev domain** that never changes between restarts. Copy it
   **exactly** from the ngrok dashboard → *Domains*: the docs show both `….ngrok-free.app` and
   `….ngrok-free.dev`.
5. `ngrok http 3000` uses that domain automatically
   (<https://ngrok.com/docs/pricing-limits/free-plan-limits/>).
6. The free plan's browser warning page appears only for browsers. It does not affect Twilio's
   webhooks or WebSocket connections.

> 🔒 **Tunnel guard (built in).** While `PUBLIC_BASE_URL` is your ngrok domain, requests that come
> through the tunnel reach **only** the two Twilio webhooks and the Media Streams WebSocket.
> Everything else (mock sign-in, REST API, `/dev/chat`, docs, diagnostics) answers 404. The startup
> log says `Tunnel guard: requests through https://… reach ONLY the Twilio webhooks…`. Your local
> dashboard (`localhost`) works as usual. Start ngrok exactly as shown (`ngrok http 3000`), still use
> **fictional data only**, and stop ngrok (Ctrl+C) right after the call.

#### 4. `.env` keys in voice-service (names only: you type the values)

| Key | Value |
|---|---|
| `TWILIO_ACCOUNT_SID` | Console → Account Info → Account SID (`AC…`) |
| `TWILIO_AUTH_TOKEN` | Console → Account Info → Auth Token (secret) |
| `PUBLIC_BASE_URL` | `https://<your ngrok dev domain>`: scheme + host only, no path, no trailing slash. Twilio signs the exact URL it calls, so this must match the Console URLs character for character |
| `TRUST_PROXY_HOPS` | `1` (ngrok is one proxy) |
| `TWILIO_MEDIA_MAX_STREAMS` | optional, default `20` |

Restart `npm run dev` after editing `.env`. The startup log prints the Twilio routes and
`(public: …)`: check that it shows your ngrok domain. The token is never printed.

#### 5. Twilio Console: point the number at your laptop

Console → **Phone Numbers → Manage → Active numbers →** your number → **Voice configuration**:

| Field | Value |
|---|---|
| A call comes in | **Webhook**, `https://<your ngrok dev domain>/api/v1/telephony/twilio/voice`, **HTTP POST** |
| Call status changes | `https://<your ngrok dev domain>/api/v1/telephony/twilio/status` (POST) |

Save. The Media Stream URL (`wss://<domain>/ws/v1/twilio/media`) is NOT entered anywhere: our
TwiML answer tells Twilio where to connect.

#### 6. Cheapest way to place test calls from Bangladesh

Three ways work with the server as it is (it accepts `inbound` and `outbound-api` calls, and a
`client:` caller). Which is cheapest depends on prices you must look up. Fill in this table
yourself:

| | A. Call the US number from your BD mobile | B. Twilio calls your verified BD mobile | C. Browser call (Twilio Voice JS SDK) |
|---|---|---|---|
| What you pay per minute | your operator's **international** rate to the US + Twilio's **inbound** rate for the number | Twilio's **outbound** rate to **Bangladesh mobile** (receiving is normally free for you; check your plan) | Twilio's **Voice SDK / client** rate only (no phone network) |
| Where to check | your operator's site (Grameenphone / Robi / Banglalink / Teletalk) + <https://www.twilio.com/en-us/voice/pricing/us> | <https://www.twilio.com/en-us/voice/pricing/bd> | <https://www.twilio.com/en-us/voice/pricing/us> (client / SDK row) |
| Also needed | the bought number | the bought number; Console → **Voice → Settings → Geo permissions**: allow **Bangladesh** (I could not confirm the default: check it) | an API key + secret, a **TwiML App** whose Voice URL is our `/voice` webhook, an access-token endpoint and a small browser page: **not built yet** (would be a small dev-only step) |
| What it tests | the real path: a caller dials the clinic (`Direction=inbound`) | the same webhook + Media Stream, but `Direction=outbound-api` and `From` = the Twilio number (caller lookup shows "Not a known number") | the same webhook + stream, `From=client:<name>` |
| Notes | international routes sometimes drop or change the caller ID | no international call from your phone | cheapest-looking, but needs code first |

**My recommendation:** use **B** for the first live test (no code, no international call from your
phone), if the Bangladesh outbound rate is acceptable. Then do **A** once, to prove a real inbound
call. Ask me for **C** only if you will make many test calls. Recheck the prices first.

How to start call B (PowerShell, in **your** terminal; the token is read without echo and never
saved):

```powershell
$sid   = Read-Host "Account SID"
$token = [Net.NetworkCredential]::new("", (Read-Host "Auth token" -AsSecureString)).Password
curl.exe -X POST "https://api.twilio.com/2010-04-01/Accounts/$sid/Calls.json" `
  -u "${sid}:${token}" `
  --data-urlencode "To=+8801XXXXXXXXX" `
  --data-urlencode "From=+1XXXXXXXXXX" `
  --data-urlencode "Url=https://<your ngrok dev domain>/api/v1/telephony/twilio/voice" `
  --data-urlencode "StatusCallback=https://<your ngrok dev domain>/api/v1/telephony/twilio/status"
Remove-Variable token
```

`To` = your verified BD mobile. `From` = your Twilio number. Answer the phone, say a few words, then
hang up.

#### 7. The 4.5 test itself

1. Terminal 1: `cd voice-service; npm run dev` (memory provider, port 3000).
2. Terminal 2: `ngrok http 3000`. Check the guard: `curl.exe -i https://<your ngrok dev domain>/api/v1/health`
   must answer **404**, and `curl.exe -i http://localhost:3000/api/v1/health` answers 200.
3. Terminal 3: `cd dashboard; npm run dev`, then <http://localhost:5173> → **Receptionist** → **Calls**.
4. Place the call (A or B). Expected:
   - the call appears on **Live calls** (masked number), then *In progress*;
   - you hear silence: the voice agent arrives in Phase 5/6;
   - after you hang up it moves to **History** as *Completed*, with the audio seconds received on its detail page;
   - the voice-service log shows the call and stream with `***1234` numbers only.
5. Stop ngrok.

**Report back** with "4.5 done", which option you used, and anything unexpected, such as a 401/403
in the voice-service log or the trial sentence. **Never paste the SID, token or full phone numbers
into chat.** Then I will finish Phase 4: live-test notes, the independent review, the summary and
the tag.

## Done

- Week 2 Day 1: enabled TCP/IP on port 1433 for SQL Server Express, and added the `DB_*` settings to `.env`.
- Roadmap start: `DB_HOST=localhost` in `.env`. A host must not contain `\INSTANCE`; the port selects the instance.
