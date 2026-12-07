# Step 4.2: Incoming call → TwiML `<Connect><Stream>`, the Calls table, and the call state machine

> Phase 4, step 2. Still simulator-first: everything here runs and is tested with no Twilio account.

## What we built

- **`dbo.Calls`** (migration `2026_12_07_007_create_calls`): one row per phone call, `CallSid` unique.
  `FromNumber` / `ToNumber` are **PHI**: stored, but only ever shown or logged masked (`***0123`).
- **Caller lookup**: on an incoming call we search patients by the caller's phone. Families share phones, so a call is
  linked to a patient **only when exactly one** patient has that number (`callerMatch`: `none` / `single` / `multiple`).
- **The answer to Twilio**: `POST /api/v1/telephony/twilio/voice` now answers
  `<Connect><Stream url="wss://PUBLIC_HOST/ws/v1/twilio/media">` with two `<Parameter>`s: `callId` and a **one-time
  stream token**. (Step 4.3 builds that WebSocket.)
- **The call state machine** (`call-state.ts`): status callbacks may arrive late, twice or out of order; only forward
  moves are applied.
- **Staff REST views**: `GET /api/v1/calls` (filters + paging) and `GET /api/v1/calls/:id`, staff/admin only,
  numbers masked, `Cache-Control: no-store`.
- `CallRepository` in memory and on SQL Server, both proven by one contract suite (11 tests).

```mermaid
sequenceDiagram
    participant Caller as Caller (phone)
    participant Twilio
    participant API as voice-service
    participant DB as SQL Server
    Caller->>Twilio: dials the clinic number
    Twilio->>API: POST /telephony/twilio/voice (signed form)
    API->>DB: patients with this phone? (max 2)
    API->>DB: upsert Calls row (CallSid unique) + SHA-256 of a new stream token
    API-->>Twilio: TwiML <Connect><Stream url="wss://…/ws/v1/twilio/media"> + callId + streamToken
    Twilio->>API: WebSocket to /ws/v1/twilio/media (step 4.3) with the token
    API->>DB: consume token (one UPDATE, single use, 2 min expiry)
    Twilio->>API: POST /status (ringing, in-progress, completed + CallDuration)
    API->>DB: apply only if the status moves forward
```

## The Calls table

| Column | Why |
|---|---|
| `CallSid CHAR(34) BIN2` + `UQ_Calls_CallSid` | Twilio's ID; a retried webhook finds the same row (case-sensitive, like Twilio) |
| `FromNumber`, `ToNumber` | PHI: masked in every response and log |
| `Status` + `CK_Calls_Status` | Twilio's `CallStatus` values |
| `PatientId` FK `ON DELETE SET NULL` | Deleting a patient keeps the call record, without the link |
| `CallerMatch` | `none` / `single` / `multiple`: how sure the lookup was |
| `StartedAt`, `AnsweredAt`, `EndedAt`, `DurationSeconds` | The timeline |
| `StreamSid`, `StreamStartedAt`, `StreamEndedAt`, `MediaFrames`, `MediaBytes` | Media Stream statistics (never audio) |
| `StreamTokenHash CHAR(64)` + `StreamTokenExpiresAt` | Only the SHA-256 of the one-time token; a CHECK says both are set or both are NULL |
| `IX_Calls_Active` (filtered) | Fast "live calls" view: only rows that are still active |

## Why a one-time stream token?

Twilio's signature has **no timestamp**. Someone who captured a signed WebSocket handshake could replay it later and
pretend to be a call. So the TwiML carries a random 32-byte token in a `<Parameter>` (Twilio sends it back in the
stream's `start` message). We store only its hash; the stream is accepted only if one statement succeeds:

```sql
UPDATE dbo.Calls
SET StreamTokenHash = NULL, StreamTokenExpiresAt = NULL
OUTPUT inserted.*
WHERE CallSid = @callSid AND StreamTokenHash = @hash AND StreamTokenExpiresAt > @now
```

Two parallel attempts → exactly one gets the row (the contract test runs 10 in parallel). Parameters are used
instead of a query string because Twilio does not allow a query string in a `<Stream url>`.

A retried voice webhook (Twilio's first answer may have been lost) keeps **one** call row but issues a **new** token.

## The call state machine

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> ringing
    initiated --> ringing
    ringing --> in_progress: answered
    queued --> in_progress
    in_progress --> completed
    ringing --> busy
    ringing --> no_answer
    ringing --> canceled
    queued --> failed
    completed --> [*]
    busy --> [*]
    no_answer --> [*]
    canceled --> [*]
    failed --> [*]
```

Each status has a rank: `queued/initiated` 0 → `ringing` 1 → `in-progress` 2 → any end status 3. An update is applied
only if its rank is **higher**. A late `ringing` after `in-progress` changes nothing; so does a duplicate.
End statuses are final, with one exception: when the stream stops we end the call ourselves, and Twilio's final
callback may arrive later with the exact `CallDuration`; the same end status then fills in that duration.

`applyStatusUpdate` is a **pure function** used by both repositories, and the SQL repository runs it inside a
transaction that locks the call row (`UPDLOCK, HOLDLOCK`), so parallel callbacks converge on the furthest status.

## The REST views

`GET /api/v1/calls?state=active|ended&status=&patientId=&startedFrom=&startedTo=&sortOrder=desc&page=1&pageSize=20`

```json
{
  "id": "…",
  "callSid": "CA…",
  "direction": "inbound",
  "fromMasked": "***0123",
  "toMasked": "***0100",
  "status": "in-progress",
  "active": true,
  "patientId": null,
  "callerMatch": "multiple",
  "startedAt": "2026-12-07T09:00:00.000Z",
  "answeredAt": "2026-12-07T09:00:03.000Z",
  "endedAt": null,
  "durationSeconds": null,
  "stream": { "streamSid": null, "startedAt": null, "endedAt": null, "mediaFrames": 0, "audioSeconds": 0 },
  "updatedAt": "2026-12-07T09:00:03.000Z"
}
```

There is no way to get the full number from this API: the dashboard (step 4.4) shows the masked value, and a linked
patient's phone is revealed only through the audited patient reveal from step 2.4.

## Try it (PowerShell)

```powershell
# Terminal 1 (memory provider, dev placeholders for Twilio: no account needed)
npm run dev

# Terminal 2: a simulated call
npm run simulate:call
# POST /voice → 200
# <?xml …?><Response><Connect><Stream url="ws://localhost:3000/ws/v1/twilio/media"><Parameter name="callId" …/>
#   <Parameter name="streamToken" …/></Stream></Connect></Response>
# POST /status (in-progress) → 204
# POST /status (completed) → 204

# The staff view (masked numbers)
curl.exe -s "http://localhost:3000/api/v1/calls?pageSize=5" -H "X-Dev-User-Id: staff-1" -H "X-Dev-User-Roles: staff"

# Only live calls
curl.exe -s "http://localhost:3000/api/v1/calls?state=active" -H "X-Dev-User-Id: staff-1" -H "X-Dev-User-Roles: staff"

# A doctor is refused (403)
curl.exe -s "http://localhost:3000/api/v1/calls" -H "X-Dev-User-Id: doc-1" -H "X-Dev-User-Roles: doctor"
```

With SQL Server: `npm run db:migrate` first (adds `dbo.Calls`), then run with `DATA_PROVIDER=sqlserver`.

## Tests

- `tests/contracts/call-repository.contract.ts` (memory + SQL Server): create/find; retried webhook keeps the call and
  replaces the token; parallel retries → one call; token single-use / must match / expires; 10 parallel consumes →
  1 success; forward-only status; busy/no-answer → duration 0; parallel callbacks converge; stream stats; filters +
  newest-first + complete paging; patient delete → `SET NULL`.
- `tests/api/calls.test.ts`: TwiML with the wss public URL and both parameters; patient linked only for one match;
  retried webhook; status flow + late `ringing`; unknown CallSid → 204 and nothing stored; masked list + `state`
  filter + `no-store`; detail / 404 / 422; RBAC (doctor/patient 403, anonymous 401); filter validation; **log capture
  of a whole call proves no full phone number is ever logged**.
- `openapi-contract.test.ts`: `/calls` follows the shared paging rules; `openapi.json` re-exported.

Totals: 498 unit/API tests + 163 integration tests passing.

## Interview questions

1. **Why is `CallSid` unique and the webhook an upsert?** Twilio retries webhooks when our answer is slow or lost. A
   unique key turns the retry into "the same call", never a second row.
2. **Why link a patient only when exactly one record matches the phone?** Family members share a phone. Guessing would
   show one person's record to a caller who may be someone else: a privacy incident, not a convenience.
3. **Status callbacks arrive out of order. How do you avoid going backwards?** Rank the statuses and apply only
   updates with a higher rank, atomically (row lock or a conditional UPDATE). Duplicates and late arrivals become no-ops.
4. **Why store only the hash of the stream token?** If the database leaks, a hash can't be used to open a stream. The
   token only needs to be compared, never read back, exactly like a password.
5. **Why does the API return `fromMasked` and no full number at all?** Least privilege: listing calls doesn't need the
   number. When someone truly needs it, it goes through the audited patient reveal, so every view of PHI is logged.

## বাংলা সারসংক্ষেপ

এই ধাপে প্রতিটি ইনকামিং কলের জন্য `dbo.Calls` টেবিলে একটি সারি রাখা হয় (`CallSid` ইউনিক, তাই Twilio-র রিট্রাই একই কল থাকে)। কলারের ফোন নম্বর দিয়ে রোগী খোঁজা হয়, কিন্তু ঠিক একজন রোগী মিললেই কেবল লিঙ্ক করা হয়, কারণ পরিবারের সদস্যরা একই ফোন ব্যবহার করে। Twilio-কে আমরা `<Connect><Stream>` TwiML পাঠাই, যার সাথে `callId` আর একবার-ব্যবহারযোগ্য একটি স্ট্রিম টোকেন থাকে; ডাটাবেসে শুধু টোকেনের SHA-256 থাকে এবং একটি মাত্র UPDATE দিয়ে টোকেনটি খরচ হয়। স্ট্যাটাস কলব্যাক দেরিতে বা উল্টো ক্রমে এলেও স্টেট মেশিন শুধু সামনের দিকে যায়। স্টাফ ও অ্যাডমিন `GET /calls` দিয়ে কল দেখতে পারেন, কিন্তু ফোন নম্বর সবসময় মাস্ক করা (`***0123`), আর লগেও কখনও পূর্ণ নম্বর যায় না।
