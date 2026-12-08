# Step 5.4: Storing call transcripts

5.2 and 5.3 turned the caller's audio into text events. Until now that text disappeared when the
call ended. This step keeps what is worth keeping, and only that:

- **Final** segments (the speech-to-text provider's last word on an utterance) are **stored** per
  call, numbered 1, 2, 3 … with no gaps.
- **Interim** results (the text while the caller is still speaking) are **never stored**. They are
  only **broadcast** live, as droppable messages, to staff watching the call.
- Transcripts are **PHI**. They are redacted before they are stored or shown. They are deleted
  after a retention period. Every read is audited first, and if the audit can't be written, nothing
  is returned.

**Decision D11** (default kept, "defaults are used unless you object"): call **audio is never
stored**. Transcripts are stored with a retention setting, 30 days by default.

## What we built

| Where | What |
|---|---|
| `src/infrastructure/database/migrations/2026_12_08_008_create_call_transcripts.ts` | `dbo.CallTranscriptSegments` (FK → Calls, `ON DELETE CASCADE`, `UQ (CallId, Sequence)`, `IX (CreatedAt)` for retention) and `dbo.TranscriptAccessLog` (no FK, no text column) |
| `src/modules/telephony/transcripts/transcript-redaction.ts` | `redactTranscript(text, mode, { interim })`: card numbers (Luhn), SSN-shaped IDs; `strict` also 4+ digit runs; interims also hide 8+ digit runs |
| `…/transcript.repository.ts` + `…/transcript.sqlserver.repository.ts` | `append` (next sequence, atomic), `findAfter`, `deleteExpired` (retention, an `ExpiringStore`), `logAccess` / `findAccess`. Memory and SQL Server, one contract suite |
| `…/transcript.service.ts` | `handleSttEvent` (the STT listener: store finals in speaking order, broadcast interims and stored segments), `read` (audit first, fail closed), `settle` (shutdown) |
| `…/transcript.schemas.ts` | Query, DTOs (`TranscriptResponse`, `TranscriptSegmentResponse`, `TranscriptInterim`), explicit mapper |
| `src/modules/telephony/call.routes.ts` | `GET /api/v1/calls/:id/transcript?afterSequence&limit` (staff/admin, `no-store`) |
| `src/modules/realtime/channel-authorization.ts` | Channel `calls.transcript.<callId>` (staff/admin, a well-formed lowercase GUID only) |
| `src/websocket-endpoints.ts` | The STT handler's `onEvent` → `transcriptService.handleSttEvent` |
| `src/server.ts` | Maintenance task `transcript-retention`; on shutdown the pending segment writes finish before the pool closes |
| `src/config/` | `TRANSCRIPT_REDACTION` (`standard` \| `strict`), `TRANSCRIPT_RETENTION_DAYS` (1–3650, default 30) |

## The flow

```mermaid
sequenceDiagram
  participant STT as STT stream (simulated / Deepgram)
  participant T as TranscriptService
  participant R as Redaction
  participant DB as CallTranscriptSegments
  participant WS as calls.transcript.<callId> (staff)
  STT->>T: transcript (interim) "My card is 4111 1111"
  T->>R: redact (interim)
  T-->>WS: transcript.interim "My card is [number]" (not stored, droppable)
  STT->>T: transcript (final) "My card is 4111 1111 1111 1111."
  T->>R: redact (final)
  T->>DB: append: lock the call row, sequence = MAX + 1
  DB-->>T: segment #1 "My card is [card number]."
  T-->>WS: transcript.segment #1 (droppable)
  Note over T,DB: finals of one call are written one after another (a promise chain), so the numbering follows speaking order
```

Reading it later:

```mermaid
flowchart LR
  A[GET /calls/:id/transcript<br/>staff or admin] --> B{call exists?}
  B -- no --> N[404]
  B -- yes --> C[INSERT TranscriptAccessLog<br/>who, call, when, requestId: no text]
  C -- fails --> E[500: nothing returned<br/>fail closed]
  C -- ok --> D[SELECT segments > afterSequence<br/>limit + 1 → hasMore]
  D --> F[200, Cache-Control: no-store]
```

## Design choices, explained

**Why a promise chain per call?** Two finals arrive close together. If the first write is slow, the
second would get sequence 1 and the transcript would read backwards. Each final waits for the
previous write of the same call. A test makes the first write the slowest and checks the order.

**Why a call-row lock instead of a counter column?** Chat keeps `LastSequence` on the room row. Here
the call row is locked (`UPDLOCK, HOLDLOCK`), and `MAX(Sequence) + 1` is read under that lock, so
`dbo.Calls` needs no new column. `UQ_CallTranscriptSegments_CallId_Sequence` is the backstop. The
contract test runs 20 parallel appends on two calls and expects exactly 1…10 for each.

**Redaction: what and why.**

| Mode | Replaced | Kept |
|---|---|---|
| `standard` (default) | card numbers (13–19 digits passing the **Luhn** check) → `[card number]`; `123-45-6789` → `[ID number]` | phone numbers, dates, times, other numbers (the clinic needs them; access is controlled and audited) |
| `strict` | the above + every run of 4+ digits → `[number]` | short numbers ("room 12", "3 pm") |
| interims (both modes) | also any run of 8+ digits → `[number]` | |

A card number is read out a few digits at a time. "4111 1111" is too short for the Luhn check, so
an interim hides any 8+ digit run until the final decides.

**Known limit:** redaction works on **digits**. Deepgram's `smart_format` writes spoken numbers as
digits. A number transcribed as words ("four one one one…") is not detected. The local engine (5.7)
will be checked for this.

**Retention.** `MaintenanceService` runs `deleteExpired` every minute in batches of 500 (at most 20
batches a run), like tickets and idempotency keys. Deleting a call deletes its segments (cascade).
The access log is kept: an audit trail must outlive what it audits.

**Where text never goes:** logs (only `callId`, counts and reason codes), URLs, the access log, and
the call list.

## Try it (PowerShell, no account)

```powershell
cd voice-service
npm run db:migrate              # SQL Server: adds the two tables (memory provider: nothing to do)
npm run dev                     # STT_PROVIDER=simulated by default in development

# Terminal 2: a whole simulated call (the simulated STT "hears" a scripted line)
npm run simulate:call

# Find the call and read its transcript as a receptionist (mock auth headers, development only)
$h = @{ "X-Dev-User-Id" = "reception-1"; "X-Dev-User-Roles" = "staff" }
$call = (Invoke-RestMethod "http://localhost:3000/api/v1/calls?pageSize=1" -Headers $h).data[0]
Invoke-RestMethod "http://localhost:3000/api/v1/calls/$($call.id)/transcript" -Headers $h | ConvertTo-Json -Depth 5
#   items: [ { sequence: 1, speaker: "caller", text: "Hello, I would like to book an appointment.", ... } ]
#   retentionDays: 30

# A doctor may not read it:
curl.exe -i -H "X-Dev-User-Id: doctor-1" -H "X-Dev-User-Roles: doctor" "http://localhost:3000/api/v1/calls/$($call.id)/transcript"
#   HTTP/1.1 403 Forbidden

# Every read is in the audit table (SQL Server):
#   SELECT CallId, ActorId, ActorRoles, AccessedAt FROM dbo.TranscriptAccessLog ORDER BY Id DESC;
```

The live channel is easiest to watch from the dashboard's call detail page (5.5).

## Tests

| Test | Proves |
|---|---|
| `tests/contracts/transcript-repository.contract.ts` (memory + SQL Server) | fields round-trip (unicode, null confidence); unknown or malformed call → nothing stored; 20 parallel appends → 1…10 per call; paging; retention boundary (exactly the retention keeps, older deletes, `limit` respected, numbering continues); audit entries without a foreign key |
| `tests/services/transcripts.test.ts` | redaction rules (Luhn, SSN, strict, interim prefix); interims broadcast-only; finals stored + broadcast; speaking order with a slow first write; a failed write logs a reason code (never text) and the next final is stored; 4000-char cut; read: audit first, paging, 404 without an audit entry, audit failure → no read at all |
| `tests/api/transcripts.test.ts` | a signed simulated Twilio call whose caller reads out a (fictional) card number: the live channel shows interims with the digits hidden, then the stored segment `My card is [card number].`; REST read (staff), `no-store`, audit row with a requestId; 401/403 (patient, doctor)/404/422/405; channel refused for doctors, patients and malformed ids |
| `tests/api/stt-pipeline.test.ts` | the new config values, defaults and bounds |

## Interview questions

1. **Why store finals but not interims?**
   Interims are guesses that the provider replaces a moment later. Storing them would multiply the
   PHI kept, and the storage would mostly hold wrong text. A final is the provider's last word, so
   it is what the agent and staff rely on. Interims are only for live display, which is why they are
   droppable broadcasts.
2. **How do you guarantee gap-free, ordered sequence numbers per call?**
   In the database, appends for one call are serialized by locking the call row
   (`UPDLOCK, HOLDLOCK`) and reading `MAX(Sequence) + 1` under that lock. A unique constraint on
   `(CallId, Sequence)` is the backstop. In the application, each call's writes are chained, so a
   slow first write can't let the second segment take number 1.
3. **Why audit before reading, and what happens if the audit insert fails?**
   For PHI, "who saw what" must be provable. If we read first and the audit failed, someone would
   have seen data with no record of it. So the audit row is written first, and a failure aborts the
   request with nothing returned (fail closed). The audit stores who, which call, when and the
   request id, never the text.
4. **How does the card-number redaction avoid hiding every long number?**
   It requires 13–19 digits **and** a valid Luhn checksum. Card numbers always pass it, and most
   other long numbers (order numbers, phone numbers) don't. Interims are the exception: a card read
   out digit by digit is too short to check, so any 8+ digit run is hidden there until the final
   decides.
5. **What does the retention job have to be careful about?**
   It must not hold big locks or run unbounded. It deletes in small batches (`DELETE TOP (500)`), at
   most 20 batches per run, with an index on `CreatedAt`. It runs on a non-overlapping `setTimeout`
   chain, logs only a reason code on failure, and is stopped before the database pool closes. The
   cutoff comes from an injected clock, so tests can check the exact boundary.

## বাংলা সারসংক্ষেপ

এই ধাপে কলের ট্রান্সক্রিপ্ট সংরক্ষণ করা হয়েছে। স্পিচ-টু-টেক্সটের **final** অংশগুলো প্রতিটি কলের জন্য
১, ২, ৩ … ক্রমে (কোনো ফাঁক ছাড়া) ডেটাবেসে রাখা হয়। **interim** লেখা কখনো সংরক্ষণ হয় না; শুধু
`calls.transcript.<callId>` চ্যানেলে staff/admin-দের কাছে লাইভ পাঠানো হয় (droppable)। সিদ্ধান্ত D11
অনুযায়ী কলের অডিও কখনো রাখা হয় না, আর ট্রান্সক্রিপ্ট ডিফল্টভাবে ৩০ দিন পর মুছে যায়
(`TRANSCRIPT_RETENTION_DAYS`)। ট্রান্সক্রিপ্ট PHI, তাই সংরক্ষণের আগে redaction হয়: Luhn-যাচাই করা কার্ড
নম্বর আর SSN-এর মতো নম্বর লুকানো হয়, `strict` মোডে ৪+ অঙ্কের সব নম্বরও লুকানো হয়, আর interim-এ ৮+
অঙ্কের যেকোনো সারি লুকানো থাকে। `GET /calls/:id/transcript` শুধু staff/admin পড়তে পারে। প্রতিটি পড়ার
আগে কে, কোন কল, কখন পড়ল তা `TranscriptAccessLog`-এ লেখা হয়; লেখা না গেলে কিছুই ফেরত দেওয়া হয় না
(fail closed)। একই কলের final-গুলো ক্রমানুসারে লেখা হয়, ডেটাবেসে call row lock দিয়ে sequence নিশ্চিত করা
হয়, আর memory ও SQL Server দুটোই একই contract test পাস করে।
