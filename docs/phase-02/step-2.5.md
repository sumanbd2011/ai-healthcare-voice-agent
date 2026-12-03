# Phase 2.5: Clinic timezone + doctor availability

> **Goal:** store a doctor's working hours so they stay correct when the clocks change for
> daylight saving time (DST). Everything is stored in UTC or as local wall-clock rules, and
> converted at the edges.

## What we built

| Piece | What it does |
|---|---|
| `CLINIC_TIMEZONE` | The clinic's IANA time zone (default `Asia/Dhaka`). It is validated at startup and spelled the canonical way (`asia/dhaka` → `Asia/Dhaka`). Offsets such as `+06:00` are refused, because they carry no DST rules. |
| `GET /settings/clinic` | Returns the zone, `now` in UTC, the local time with its offset, today's date in the clinic, and the current UTC offset. |
| `GET/PUT /doctors/:id/availability` | The doctor's **weekly schedule**: slot length (10/15/20/30/45/60 min) plus intervals per weekday in **local** time. PUT replaces the whole schedule, and responses carry an `ETag`; `If-Match` → 412 if someone changed it meanwhile. |
| `GET /doctors/:id/availability/intervals?from&days` | Turns the weekly rules into **exact UTC intervals** for up to 31 local days, minus time-off. |
| `POST /doctors/:id/time-off`, `DELETE …/time-off/:timeOffId` | Absences as exact **UTC ranges**. An overlapping range is a 409, with `conflictingTimeOffId`. |
| `clinic-time.ts` | Small pure functions built on the **built-in `Temporal` API** (Node 26). There is no hand-written offset math. |
| Migration `2026_12_03_005_create_doctor_availability` | Creates the tables `DoctorSchedules`, `DoctorWeeklyHours` (`TIME(0)`) and `DoctorTimeOff` (`DATETIME2(3)` UTC). |

Decision **D7** is settled: Node 26 ships `Temporal`, so we added **no dependency** (no Luxon). TypeScript gets the type definitions from `"lib": ["ES2022", "ESNext.Temporal"]` in `tsconfig.json`.

## Why two kinds of time?

There are two very different questions:

1. **"Dr. Rivera works Mondays 09:00–17:00."** This is a *rule* in local wall-clock time. In
   New York, 09:00 is 14:00 UTC in winter and 13:00 UTC in summer. If we stored "14:00 UTC",
   the doctor would start at 10:00 local all summer. So rules are stored as **local `TIME`**.
2. **"Dr. Rivera is away from 2030-11-04 12:00 to 13:00 New York time."** This is a *real stretch
   of time*: one exact start and one exact end. It is stored as **UTC instants**.

```mermaid
flowchart LR
    subgraph Stored
      R["DoctorWeeklyHours<br/>monday 09:00-17:00<br/>(local TIME)"]
      T["DoctorTimeOff<br/>17:00Z-18:00Z<br/>(UTC DATETIME2)"]
    end
    Z["CLINIC_TIMEZONE<br/>America/New_York"]
    R --> E["expandWeeklyHours<br/>(per local date, Temporal)"]
    Z --> E
    E --> S["subtractRanges"]
    T --> S
    S --> O["workingIntervals<br/>startsAt (UTC) + localStartsAt (with offset)"]
```

## The two DST traps (and what we do)

When the clocks change, two odd things happen to local times:

| Night | What happens | Example (New York) | Our rule ("compatible", like calendar apps) |
|---|---|---|---|
| Spring forward | One local hour **does not exist** | 02:00–02:59 on 2026-03-08 | Move forward by the gap: 02:30 → **03:30** EDT |
| Fall back | One local hour **happens twice** | 01:00–01:59 on 2026-11-01 | Take the **earlier** one: 01:30 → 01:30 **EDT** (−04:00) |

```mermaid
sequenceDiagram
    participant API as GET /intervals?from=2030-03-04&days=8
    participant T as Temporal
    API->>T: 2030-03-04 (Mon) + 09:00 in America/New_York
    T-->>API: 14:00Z (EST, -05:00)
    API->>T: 2030-03-11 (Mon) + 09:00 in America/New_York
    Note over T: DST began Sun 2030-03-10
    T-->>API: 13:00Z (EDT, -04:00)
```

So a "01:00–03:00" night shift really lasts **1 hour** on spring-forward night and **3 hours**
on fall-back night. That is real elapsed time, which is what a clinic pays for and books. The
unit tests (`tests/services/clinic-time.test.ts`) pin these exact cases down.

Each local **date** is converted on its own (`PlainDate.toZonedDateTime({ timeZone, plainTime })`).
We never do "add 24 hours", because a local day can be 23 or 25 hours long.

## Safe concurrent writes

Two receptionists might add overlapping time-off at the same moment. Both would check "any
overlap?", see none, and both would insert. The SQL repository prevents this with a
**per-doctor lock**:

```sql
BEGIN TRANSACTION
SELECT Id FROM dbo.Doctors WITH (UPDLOCK, HOLDLOCK) WHERE Id = @doctorId  -- the 2nd request waits here
SELECT TOP 1 Id FROM dbo.DoctorTimeOff WHERE DoctorId = @d AND StartsAt < @end AND EndsAt > @start
INSERT ... OUTPUT inserted.*
COMMIT
```

The same lock protects the schedule's version check (`If-Match`). The contract suite runs
**10 parallel requests**: exactly 1 succeeds and 9 fail, on both the in-memory and the SQL Server
implementation. The in-memory version is atomic because it has no `await` between its check and
its write.

Ranges are **half-open**, `[start, end)`: 09:00–12:00 and 12:00–15:00 touch but do not overlap.

## Who may do what

| Action | patient | doctor | staff | admin |
|---|---|---|---|---|
| Read schedule / intervals / clinic settings | ✅ | ✅ | ✅ | ✅ |
| PUT schedule, add/delete time-off | ❌ | own only | ✅ | ✅ |
| See time-off `reason` | ❌ (null) | own only | ✅ | ✅ |

Reasons can be sensitive ("medical leave"), so other people get `reason: null`.

## Try it (Windows, PowerShell)

```powershell
npm run db:migrate            # applies 2026_12_03_005 to DB_NAME
$env:PORT="3101"; $env:DATA_PROVIDER="sqlserver"; $env:CLINIC_TIMEZONE="America/New_York"; npm run dev
```

In a second window:

```powershell
$H = @("-H","X-Dev-User-Id: reception-1","-H","X-Dev-User-Roles: staff")
curl.exe -s http://localhost:3101/api/v1/settings/clinic @H

$doc = (curl.exe -s "http://localhost:3101/api/v1/doctors?pageSize=1" @H | ConvertFrom-Json).data[0].id
'{"slotMinutes":30,"weeklyHours":[{"day":"monday","start":"09:00","end":"12:00"}]}' | Out-File -Encoding ascii -NoNewline sched.json
curl.exe -i -X PUT "http://localhost:3101/api/v1/doctors/$doc/availability" @H -H "Content-Type: application/json" --data-binary "@sched.json"

# Across the 2027-03-14 DST change: 09:00-05:00 (14:00Z), then 09:00-04:00 (13:00Z)
curl.exe -s "http://localhost:3101/api/v1/doctors/$doc/availability/intervals?from=2027-03-08&days=8" @H

'{"startsAt":"2027-03-15T10:00:00-04:00","endsAt":"2027-03-15T11:00:00-04:00","reason":"Dentist"}' | Out-File -Encoding ascii -NoNewline off.json
curl.exe -s -X POST "http://localhost:3101/api/v1/doctors/$doc/time-off" @H -H "Content-Type: application/json" --data-binary "@off.json"
```

Send the same time-off again: you get `409` with `details.conflictingTimeOffId`. Put an old ETag in
`If-Match` on the PUT: you get `412`.

## Tests

- `tests/services/clinic-time.test.ts` covers Dhaka (no DST), New York spring-forward and fall-back, a nonexistent 02:30, an ambiguous 01:30, the 1 h / 3 h night shift, a shift pushed out of existence, and `subtractRanges`.
- `tests/contracts/availability-repository.contract.ts` has 13 tests, run on **both** implementations: sorting, PUT replace, versions, a missing doctor, overlaps (including 1 ms), per-doctor scope, the 10-way races, and cascade on doctor delete.
- `tests/api/availability.test.ts` runs in `America/New_York`: validation, RBAC, ETag/412, intervals across DST, private reasons, 409, the 31-day limit, and invalid dates.
- `tests/integration/availability-api.test.ts` checks what SQL Server really stores (local `TIME`, UTC `DATETIME2`), fall-back, the parallel 409s and the cascade. `migrations.test.ts` checks the types, foreign keys, CHECKs and the clustered index.

## Interview questions

1. **Why not store working hours in UTC?**
   A weekly rule is a local wall-clock time. Its UTC equivalent changes twice a year with DST.
   A UTC rule would shift the doctor's local hours by an hour for half the year. Store the local
   rule plus the zone, and convert per date.
2. **Why store time-off in UTC, then?**
   Time-off is one real span of time, not a repeating rule. UTC instants are unambiguous, sort
   correctly and compare directly in SQL (`StartsAt < @end AND EndsAt > @start`).
3. **What happens to 02:30 on spring-forward night, or 01:30 on fall-back night?**
   02:30 doesn't exist, so it moves forward by the gap to 03:30. 01:30 happens twice, so we take
   the earlier one (still summer time). This is Temporal's `"compatible"` disambiguation, the
   same as RFC 5545 calendars.
4. **How do you stop two overlapping time-off inserts from both succeeding?**
   Serialize the check and the insert per doctor: a transaction that locks the doctor row with
   `UPDLOCK, HOLDLOCK`. The second request waits, then sees the first one's row. A plain unique
   index can't express "ranges must not overlap".
5. **Why does `GET /availability/intervals` have no strong ETag, while `GET /availability` does?**
   A strong ETag must change whenever the response changes. The schedule's ROWVERSION covers
   only the schedule. The intervals also depend on time-off and on the date window. Reusing the
   schedule version there would make a conditional GET answer `304` for stale data.

## বাংলা সারসংক্ষেপ

এই ধাপে ক্লিনিকের টাইমজোন (`CLINIC_TIMEZONE`, ডিফল্ট `Asia/Dhaka`) যোগ করা হয়েছে। ডাক্তারের
সাপ্তাহিক কাজের সময় **লোকাল সময়ে** (যেমন সোমবার ০৯:০০–১৭:০০) `TIME` কলামে রাখা হয়, আর ছুটি
(time-off) রাখা হয় **UTC** তে। ডেলাইট সেভিং (DST) বদলালেও লোকাল ০৯:০০ সবসময় ০৯:০০ থাকে, শুধু
UTC সময় এক ঘণ্টা সরে যায়। হিসাব করা হয় Node 26-এর বিল্ট-ইন `Temporal` দিয়ে, কোনো নতুন লাইব্রেরি
লাগেনি। যে সময় নেই (০২:৩০) তা সামনে সরে ০৩:৩০ হয়; যে সময় দুবার আসে (০১:৩০) তার আগেরটা নেওয়া হয়।
একই ডাক্তারের ওভারল্যাপ করা ছুটি ঠেকাতে SQL Server-এ ডাক্তারের row লক (`UPDLOCK, HOLDLOCK`)
ব্যবহার করা হয়েছে, তাই ১০টা একসাথে অনুরোধে ঠিক একটাই সফল হয়। শিডিউলে `ETag`/`If-Match` আছে
(পুরোনো ভার্সন হলে 412)। ছুটির কারণ শুধু স্টাফ, অ্যাডমিন আর সেই ডাক্তার দেখতে পান।
