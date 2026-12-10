# Phase 6.2: The receptionist's tools

At 6.1 the agent could talk but could not *do* anything. This step gives it nine tools. They work
through the same Phase 2 services as the REST API, so the agent books with the same rules as the
staff dashboard:
- the slot grid;
- no double booking;
- idempotency keys;
- If-Match.

The one new idea is **who the agent is allowed to act for**, and that is decided in code, not by
the model.

## What we built

In `src/modules/conversation/receptionist/`:

| Tool | Needs a verified caller | What the model gets back |
|---|---|---|
| `clinic_info` | no | clinic name, time zone, today's date, the time now ("Monday 7 January at 09:00") |
| `find_doctors` | no | up to 5 doctors: `doctorId`, "Dr. Nadia Hossain", specialization, accepting new patients |
| `list_slots` | no | up to 8 free slots for 1–7 days: `startsAt` (to book with) + `when` (to say) |
| `verify_identity` | — | `{ verified: true }` or `{ verified: false, attemptsLeft }`, nothing else |
| `list_my_appointments` | yes | up to 5 upcoming: `appointmentId`, doctor, `when` |
| `book_appointment` | yes | `appointmentId`, doctor, `when`, `alreadyBookedInThisCall` |
| `reschedule_appointment` | yes | new `when` (same doctor) |
| `cancel_appointment` | yes | `cancelled: true` |
| `transfer_to_human` | no | "Tell the caller you are transferring them" (records the handoff) |

Other parts of this step:
- `call-session.ts` (`CallSession`) keeps what the agent knows about ONE call: the caller's number
  (never shown to the model), the verified patient, failed checks, and the handoff request.
- `identity-check.ts` compares a spoken name with the stored one.
- `receptionist.factory.ts` builds the tools' services over the app's repositories.
- `tools/tool-registry.ts` gets `ToolRefusal`: a tool's expected "no" (see below).
- `interfaces/auth.interface.ts`: a new auth method, `"system"`, for the agent's own principal.

## Who the agent acts for

```mermaid
flowchart LR
    M["Model<br/>(untrusted words)"] -->|tool call + arguments| Z["Zod validation"]
    Z --> T["Receptionist tool"]
    T -->|"checks"| S["CallSession<br/>verifiedPatientId"]
    T -->|"as voice-agent:&lt;callId&gt;<br/>(staff rights)"| SV["Phase 2 services<br/>AppointmentService / DoctorService"]
    SV --> DB[("Repositories<br/>memory or SQL Server")]
```

- The services check roles, and the agent is not a logged-in user. So it gets its own principal:
  `voice-agent:<callId>`, with staff rights and method `"system"`.
  - No auth provider ever returns `"system"`, so no request can claim it.
  - `CreatedBy` and `CancelledBy` show which call made each change.
- Staff rights are far too wide for a stranger on the phone. The tools narrow them:
  - every patient tool needs `session.verifiedPatientId`;
  - it only reaches that patient's appointments;
  - "someone else's appointment" and "no such appointment" give the same answer
    (`appointment_not_found`), so the agent cannot be used to probe.
- The model never chooses the patient. `book_appointment` has no `patientId` argument: it books for
  the verified patient, whatever the model says.

## Verifying a caller

```mermaid
sequenceDiagram
    participant C as Caller
    participant M as Model
    participant V as verify_identity
    participant P as Patients (repository)
    C->>M: "Ana Rivera, fifth of March 1985"
    M->>V: {fullName: "Ana Rivera", dateOfBirth: "1985-03-05"}
    V->>P: findByPhone(the call's number)
    P-->>V: Ana, Ben (same family phone)
    V->>V: date of birth equal AND every name word equal
    V-->>M: {verified: true}
    Note over V: session.verifiedPatientId = Ana
```

- **The phone number decides who can be checked.** Candidates are the patients registered under the
  number the call comes from. A caller using another phone gives the registered number too
  (`phone`). A browser test call has no number, so the tool answers `phone_needed`. This is "find a
  patient by phone", without the model ever seeing a number.
- **The name is compared like speech-to-text writes it.** Lowercase, no accents, no punctuation;
  given name first or family name first; a leading "Mrs"/"Dr" ignored. Every word must match:
  "Ana Rivera" does not prove "Ana Maria Rivera".
- **The answer is only true or false.** A wrong birthday, a wrong name, and a person who exists but
  not behind this number all look the same, so the tool cannot be used to find out who is a patient.
- **3 failures lock it** (`verification_locked`): the agent must offer a human. Asking for a number
  (`phone_needed`) does not count as an attempt.
- **A later check can switch patient.** A parent calling for a child proves the child's details,
  just as at the front desk.
- **Two records with the same name, birthday and phone** count as a failure: the tool never guesses.
- Logged: "Caller identity verified" (callId, patientId) and "Caller identity check failed"
  (callId, attempt). Never the name, birthday or number.

## Refusals: an expected "no"

Some answers are not errors: the slot was just taken, or the caller is not verified yet. The model
must read them and act. A tool throws `ToolRefusal(code, guidance)`:

```json
{"error":"slot_unavailable","message":"That time is no longer free. Offer other times from list_slots."}
```

Both the code and the guidance are fixed text written by us, so they are safe to log. The turn log
now shows them:

```text
INFO Conversation turn finished {"tools":["list_my_appointments:not_verified","verify_identity","list_slots","book_appointment"], ...}
```

| Code | When |
|---|---|
| `not_verified` | a patient tool before `verify_identity` succeeded |
| `phone_needed` / `verification_locked` | identity check without any number / after 3 failures |
| `doctor_not_found` / `appointment_not_found` | unknown ID (or not yours) |
| `slot_unavailable` | taken or in time-off (the service's 409 `SLOT_UNAVAILABLE`) |
| `invalid_time` | off the slot grid, or in the past (the service's 422) |
| `not_changeable` | cancelled or already started (409) |
| `changed_meanwhile` | changed by someone else between read and write (412) |
| `already_booked` | the same slot asked again in this call with a different reason |

Anything else (a database outage, a bug) stays `{"error":"tool_failed"}`, with no detail. That is
the model's cue to apologise and offer a human.

## Booking once, even when asked twice

Models repeat themselves. After a slow answer, or a fallback, the next turn may ask for the same
booking again. `book_appointment` derives its `Idempotency-Key` from the call, doctor, patient and
time:
- The key is `agent-` + 40 hex characters of SHA-256(doctor | patient | startsAt).
- It is unique per `CreatedBy`, and `CreatedBy` is the call's principal, so the key is per call.
- `startsAt` is normalized first: `2030-01-08T10:00:00+06:00` and `2030-01-08T04:00:00.000Z` are
  the same request.

The second request is a **replay**: the same appointment comes back with
`alreadyBookedInThisCall: true`, and the tool's description tells the model so. Two different
calls asking for the same slot are two people: one gets it, the other gets `slot_unavailable`.

Reschedule and cancel read the appointment first, then send its version as If-Match. A staff
member changing it in between gives `changed_meanwhile`, never a silent overwrite.

## What the model never gets

The tool results go into the conversation, and with a paid provider (6.5) to a third party. So they
carry only what is needed to talk:
- IDs, doctor names and spoken times;
- no date of birth, phone number, MRN or visit reason;
- not even the caller's first name, which they said themselves.

`spokenDateTime` turns `2030-01-08T04:30:00.000Z` into "Tuesday 8 January at 10:30" in the clinic's
zone. The year is added only when it is not this year. A small model then reads times out
correctly, instead of converting UTC itself.

## Not yet

- **Live calls.** The tools do not run on live calls yet: 6.3 adds the guardrails (time, turn and
  cost limits per call; redaction across finals), and the pipeline (7.4) creates a `CallSession`
  per call.
- **The transfer itself.** `transfer_to_human` only records the handoff and tells the session's
  listener. The transfer and the staff alert come with 6.3/6.6.
- **`npm run llm:chat`.** It still talks to the keyword-rule model, which never calls tools. With
  Ollama (6.4) the CLI gets the tools.

## Try it (Windows, PowerShell)

The tools are exercised by tests (no model can call them yet in the CLI):

```powershell
cd D:\Projects\ai-healthcare-voice-agent\voice-service
npx tsx --test --import ./tests/helpers/hermetic-env.ts tests/services/receptionist-tools.test.ts
```

You will see the log lines a real call would produce, for example:

```text
WARN  Caller identity check failed {"callId":"c0000000-…-000000000007","attempt":1}
INFO  Caller identity verified {"callId":"c0000000-…-000000000008","patientId":"7c525a17-…"}
INFO  Appointment booked {"appointmentId":"e9cd…","doctorId":"0f23…","patientId":"7c52…","actorId":"voice-agent:c0000000-…-000000000008"}
INFO  Conversation turn finished {…,"tools":["list_my_appointments:not_verified","verify_identity","list_slots","book_appointment"],…}
```

On SQL Server (VoiceAgentTest), `npm run test:integration` includes the same flow:
- verify, then book;
- book again (still one appointment);
- reschedule, then cancel;
- `CreatedBy` / `CancelledBy` = `voice-agent:<callId>`.

## Tests

`tests/services/receptionist-tools.test.ts` has 17 tests:
- spoken times (zone, midnight, year);
- name matching;
- the session principal;
- `ToolRefusal`;
- a throwing handoff listener;
- the nine tools in a fixed order with strict schemas;
- clinic info and doctors;
- slots (the past excluded, the limit, an unknown doctor);
- every patient tool refused before verification;
- verification: family phone, switching patient, someone else's details, another registered
  number, a browser call, lockout;
- booking: principal, replay across spellings, taken / off-grid / past;
- ownership: "not yours" = "missing", reschedule, cancel, `not_changeable`;
- handoff;
- a whole engine turn whose log names the tools and contains no name, birthday, reason or number.

`tests/integration/receptionist-tools.sqlserver.test.ts` runs the flow on SQL Server.

Totals: 712 unit/API + 172 integration tests passing.

## Interview questions

1. **The agent books through services that check roles. Why not just make it "staff"?**
   Staff can see and change every patient, and the person on the phone is a stranger until
   proven otherwise. The agent does run with staff rights inside the services, as its own principal
   (`voice-agent:<callId>`, method "system"). But the tools narrow that to the one patient the
   caller has proven to be, and the model cannot name a different patient: `book_appointment` has
   no `patientId` argument.

2. **Why does `verify_identity` answer only true/false?**
   Any more detail turns it into an oracle. "Wrong birthday" would confirm the name is a patient;
   "no patient with this phone" would confirm the number is not. A uniform answer and a limit of 3
   attempts keep it a check, not a search.

3. **What stops the agent booking the same appointment twice?**
   An idempotency key derived from (call, doctor, patient, normalized time). The service stores it
   with a unique constraint per creator, so a repeat is answered as a replay of the first booking.
   A different call gets its own key: for the same slot that is a real conflict, and the second
   caller is offered other times.

4. **What is the difference between a refusal and a failure?**
   A refusal is an expected business answer the model must act on: slot taken, not verified,
   locked. It comes with fixed guidance and a code we log. A failure is something broken; the model
   only learns "tool_failed" (exception text may contain data) and should apologise and offer a
   human.

5. **Why does the tool give the model "Tuesday 8 January at 10:30" instead of letting it format the
   UTC time?** Small models get time zone arithmetic wrong, and a wrong time read to a patient is a
   missed appointment. The code converts in the clinic's zone (DST-safe, with Temporal). The model
   only reads the result, and passes `startsAt` back unchanged to book.

## বাংলা সারসংক্ষেপ

এই ধাপে এজেন্ট নয়টি টুল পেয়েছে: ক্লিনিকের তথ্য, ডাক্তার খোঁজা, খালি সময় দেখা, পরিচয় যাচাই, নিজের অ্যাপয়েন্টমেন্ট
দেখা, বুক/রিশিডিউল/বাতিল করা, আর মানুষের কাছে কল হস্তান্তর। সব টুল Phase 2-এর একই সার্ভিস দিয়ে চলে, তাই ডাবল বুকিং,
idempotency আর If-Match-এর নিয়ম একই থাকে। এজেন্ট নিজের একটি পরিচয়ে (`voice-agent:<callId>`) কাজ করে, কিন্তু কোন
রোগীর জন্য কাজ করবে তা মডেল ঠিক করে না: কলার নাম আর জন্মতারিখ বলে, আর কোড সেটা কলের ফোন নম্বরে নিবন্ধিত রোগীদের
সাথে মেলায়। উত্তর শুধু "হ্যাঁ/না", তিনবার ভুল হলে যাচাই বন্ধ হয়ে যায় এবং মানুষের কাছে পাঠাতে হয়। যাচাইয়ের পর টুলগুলো
শুধু সেই রোগীর অ্যাপয়েন্টমেন্টে পৌঁছায়; অন্যের অ্যাপয়েন্টমেন্ট আর না-থাকা অ্যাপয়েন্টমেন্টের উত্তর একই। একই কলে একই
বুকিং দুবার চাইলে একবারই বুক হয়। মডেল কখনো জন্মতারিখ, ফোন নম্বর বা ভিজিটের কারণ ফেরত পায় না, আর লগে শুধু টুলের নাম
ও কোড থাকে। লাইভ কলে যুক্ত হবে 6.3-এর সীমা আর 7.4-এর পাইপলাইনের পরে।
