# Phase 2.4: Patients

**Goal:** patient records that receptionists (and, later, the voice agent) can find quickly, while the personal data inside them stays protected:
- **masked by default:** every response hides the date of birth, phone and email;
- **revealed one field at a time,** and every reveal is **audited**;
- **never logged.**

## What was added

| Piece | Where |
|---|---|
| Role `staff` (receptionist), decision D4 | `src/interfaces/auth.interface.ts` |
| `PatientEntity`, masking, schemas, mapper, service, controller, routes | `src/modules/patients/` |
| Memory + SQL Server repositories, one contract suite | `patient.repository.ts`, `patient.sqlserver.repository.ts`, `tests/contracts/patient-repository.contract.ts` |
| Migration: `PatientMrnSequence`, `Patients`, `PhiAccessLog` | `2026_12_03_004_create_patients.ts` |
| PHI keys in the log redaction | `src/utils/redact.ts` |

## The endpoints

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/patients?search=&sortBy=` | staff, admin | List and search (masked, paginated) |
| POST | `/patients` | staff, admin | Register; the MRN is generated |
| GET | `/patients/lookup?phone=+880…` | staff, admin | **Caller lookup:** everyone on that number |
| GET | `/patients/me` | patient | My own record |
| GET | `/patients/:id` | staff, admin, patient (own) | One record (masked) + `ETag` |
| PATCH | `/patients/:id` | staff, admin | Update (`If-Match` → 412 if stale) |
| DELETE | `/patients/:id` | admin | Delete (the audit trail stays) |
| POST | `/patients/:id/reveal` | staff, admin, patient (own) | `{ "field": "phone" }` → the real value, **audited** |
| GET | `/patients/:id/access-log` | admin | Who revealed what, newest first |

**Doctors have no access yet.** "A doctor sees their own patients" needs a definition of *their own*, and that comes from appointments (step 2.6). Until then the safest default, least privilege, is no access at all.

**A patient** sees only the record linked to their login (`userId`). Asking for any other ID returns `403`, *whether or not it exists*, so a patient can't probe which IDs are real.

## Masking and the audited reveal

```mermaid
sequenceDiagram
    participant R as Receptionist (staff)
    participant API as Patients API
    participant LOG as PhiAccessLog
    R->>API: GET /patients?search=uddin
    API-->>R: phone "+*********0111", dateOfBirth "1985-**-**", email "r***@example.com"
    R->>API: POST /patients/{id}/reveal { "field": "phone" }
    API->>LOG: INSERT (patientId, field=phone, actor=reception-1, roles, requestId, time)
    LOG-->>API: ok
    API-->>R: { "field": "phone", "value": "+8801711000111" }  (Cache-Control: no-store)
```

| Field | Masked as | Why it is kept partly visible |
|---|---|---|
| `phone` | `+*********0111` | "the number ending 0111" confirms the right caller |
| `email` | `r***@example.com` | the domain alone rarely identifies anyone |
| `dateOfBirth` | `1985-**-**` | the year gives the age group; HIPAA's Safe Harbor rule allows years |

- **Names and the MRN stay visible.** Staff need them to pick the right record: the "minimum necessary" principle, not "show nothing".
- **Masked values can't be saved back.** `+*********0111` is not E.164 and `1985-**-**` is not a date, so a client that sends a masked value back gets `422` instead of corrupting the record.
- **Fail closed.** The audit row is written *before* the value is returned. If the insert fails, the request fails (`500`) and nothing is revealed. A test injects a broken audit store to prove it.
- **The audit has no value column.** It records who, which field, when and the request ID. Storing the value there would create a second copy of the PHI.
- **No foreign key from the audit to `Patients`.** The history of who saw a record must survive the record's deletion.
- **`Cache-Control: no-store`** is set on every patient response, so browsers and proxies never keep a copy.

## The MRN: a SQL `SEQUENCE` (decision D5)

```sql
CREATE SEQUENCE dbo.PatientMrnSequence AS INT START WITH 1 INCREMENT BY 1 NO CYCLE CACHE 20;
-- column default:
Mrn VARCHAR(20) NOT NULL DEFAULT (CONCAT('MRN-', FORMAT(NEXT VALUE FOR dbo.PatientMrnSequence, 'D6')))
```

- **The database assigns it.** The API rejects an `mrn` in the request body (`strictObject` → `422`), and the Kysely type is `ColumnType<string, never, never>`, so even our own code can't write it.
- **`FORMAT(n, 'D6')`** pads to six digits (`MRN-000042`) and simply grows after 999,999.
- **Why a `SEQUENCE` here, but not for chat messages (2.2)?**
  - A sequence is fast and never blocks, but numbers burned by a rolled-back insert leave gaps.
  - Gaps are harmless in an *identifier*.
  - They would be harmful in chat, where a gap means "a message is missing".
- **Easy to read out on the phone,** and it contains no PHI (unlike, say, initials plus a birth date).
- **Proof:** 20 parallel `POST /patients` on SQL Server produce 20 distinct MRNs.

## Search and caller lookup

`?search=` means one of three things, decided by `classifyPatientSearch` (shared by both implementations):

```mermaid
flowchart LR
    S[search text] --> M{"MRN-123…?"}
    M -- yes --> E1["Mrn = @v (exact, any case)"]
    M -- no --> P{"+E.164?"}
    P -- yes --> E2["Phone = @v (exact, IX_Patients_Phone)"]
    P -- no --> N["FirstName LIKE %v% OR LastName LIKE %v% (wildcards escaped)"]
```

**Caller lookup** (`/patients/lookup?phone=`) is the voice agent's future first step: "who is calling from this number?"
- **Not unique:** families share phones, so it returns *every* match (at most 20), sorted by name.
- **Indexed:** `IX_Patients_Phone` turns it into an index seek, so it stays fast with a million patients.
- **Not in the URL path:** the phone travels in the query string, and the request logger never logs query strings.

## Keeping PHI out of the logs

Three layers, each tested:
1. **The code logs IDs only:** `Patient created {patientId, actorId}`, `Patient field revealed {patientId, field, actorId}`, and `fields: ["phone"]` (names, never values).
2. **The redaction safety net:** the logger now redacts PHI-looking keys at any depth (`firstName`, `lastName`, `fullName`, `dateOfBirth`, `dob`, `phone*`, `email`, `mrn`, `*address*`, `text`) as well as secrets.
3. **The proof:** a log-capture test runs every endpoint at `LOG_LEVEL=debug`, including a validation error and a duplicate, and asserts that none of the fictional patient's values (name, phone digits, email, birth date, MRN) appear anywhere in the output.

## The tables

```mermaid
erDiagram
    Patients {
        uniqueidentifier Id PK
        varchar Mrn UK "DEFAULT from PatientMrnSequence"
        nvarchar FirstName
        nvarchar LastName "IX (LastName, FirstName)"
        date DateOfBirth
        varchar Phone "IX_Patients_Phone, not unique"
        nvarchar Email "nullable"
        varchar PreferredLanguage "en | bn | es"
        nvarchar UserId "UX filtered: unique when not NULL (BIN2)"
        rowversion RowVersion "ETag"
    }
    PhiAccessLog {
        bigint Id PK "IDENTITY"
        uniqueidentifier PatientId "no FK: outlives the record"
        varchar Field "dateOfBirth | phone | email"
        varchar Action "reveal"
        nvarchar ActorId
        varchar ActorRoles
        varchar RequestId
        datetime2 AccessedAt
    }
```

## Try it on Windows

```powershell
npm run db:migrate          # applies 2026_12_03_004_create_patients
$env:PORT = "3101"; $env:DATA_PROVIDER = "sqlserver"; npm run dev

'{"firstName":"Demo","lastName":"Patient","dateOfBirth":"1979-09-09","phone":"+8801700555444"}' | Out-File -Encoding ascii patient.json
curl.exe -s -X POST -H "X-Dev-User-Id: reception-1" -H "X-Dev-User-Roles: staff" -H "Content-Type: application/json" --data-binary "@patient.json" http://localhost:3101/api/v1/patients
# → "mrn":"MRN-000001", "phone":"+*********5444"

'{"field":"phone"}' | Out-File -Encoding ascii reveal.json
curl.exe -s -X POST -H "X-Dev-User-Id: reception-1" -H "X-Dev-User-Roles: staff" -H "Content-Type: application/json" --data-binary "@reveal.json" http://localhost:3101/api/v1/patients/<id>/reveal

curl.exe -s -H "X-Dev-User-Id: admin-1" -H "X-Dev-User-Roles: admin" http://localhost:3101/api/v1/patients/<id>/access-log
curl.exe -s "http://localhost:3101/api/v1/patients/lookup?phone=%2B8801700555444" -H "X-Dev-User-Id: reception-1" -H "X-Dev-User-Roles: staff"
```

In the server console you will only see IDs: `Patient field revealed {"patientId":"…","field":"phone","actorId":"reception-1"}`. (`%2B` is a URL-encoded `+`; a bare `+` in a query string means a space.)

## Tests added

| File | What it proves |
|---|---|
| `tests/contracts/patient-repository.contract.ts` (memory + SQL runners) | 9 behaviors on both implementations: exact round trip including `DATE`, MRN format and uniqueness (also 10 in parallel), one record per login (case-sensitive, many NULLs), family lookup order and limit, search by name/MRN/phone with literal wildcards, sorting and stable paging, partial update and version changes, If-Match, an append-only access log that outlives the record |
| `tests/api/patients.test.ts` | Masking in every response, validation (masked values rejected), search, family lookup, RBAC (doctor 403, patient own-only, same 403 for missing), the audited reveal, **fail closed**, 412/409, **no PHI in logs** |
| `tests/services/patient-units.test.ts` | Mask functions, search classification, MRN format, PHI key redaction |
| `tests/integration/patients-api.test.ts` | SQL Server: 20 parallel creates → 20 distinct MRNs; one `PhiAccessLog` row with no value; database-enforced 412 and 409 |
| `tests/integration/migrations.test.ts` (extended) | The sequence, the MRN default, the indexes, and no foreign key on the audit log |

## Interview questions

1. **Why mask by default instead of trusting the UI to hide data?**
   - Anything the API sends can end up in browser memory, caches, screenshots, HAR files and logs.
   - If the server never sends the value unless it was explicitly requested, a UI bug can't leak it.
   - Every exposure becomes a deliberate, attributable act.
2. **What belongs in a PHI access audit entry, and what must not?**
   - It holds who (ID and roles), what (record and field), when, and a correlation ID.
   - Never the value itself: that would be a second, less protected copy of the PHI.
   - It should be append-only and should outlive the record it describes.
3. **Why does a patient get 403 for a record that doesn't exist, while staff get 404?**
   - Different 403/404 answers would let a patient probe which IDs exist (enumeration).
   - Staff may legitimately know any record exists, so a precise 404 helps them.
4. **Why is the phone indexed but not unique?**
   - Families and care homes share numbers, so uniqueness would reject real patients.
   - The lookup must still be fast, so there is a non-unique index, and the API returns every match for the receptionist (or agent) to disambiguate, by name or date of birth.
5. **`SEQUENCE` vs `IDENTITY` vs a counter row: when would you use each?**
   - A `SEQUENCE` is a separate object: it can format into a column default, is shared across tables, and is fast, but it has gaps.
   - `IDENTITY` is tied to one column, also has gaps, and is fine for surrogate keys (`PhiAccessLog.Id`).
   - A counter row updated in the same transaction is gap-free, but serializes writers. Use it only when gaps are wrong, as for chat sequences.

## বাংলা সারসংক্ষেপ

এই ধাপে রোগীর রেকর্ড (Patients) যোগ হয়েছে, যেখানে ব্যক্তিগত স্বাস্থ্য তথ্য (PHI) সুরক্ষিত।

- **নতুন ভূমিকা `staff` (রিসেপশনিস্ট):**
  - staff ও admin সব রোগীর রেকর্ড দেখতে পারে;
  - রোগী শুধু নিজের রেকর্ড দেখতে পারে;
  - ডাক্তাররা অ্যাপয়েন্টমেন্ট (ধাপ ২.৬) আসার আগ পর্যন্ত কোনো অ্যাক্সেস পান না।
- **মাস্কিং:**
  - জন্মতারিখ, ফোন ও ইমেইল প্রতিটি রেসপন্সে লুকানো থাকে, যেমন `+*********0111`।
  - আসল মান দেখতে হলে `reveal` এন্ডপয়েন্ট দিয়ে একবারে একটি ফিল্ড চাইতে হয়।
  - কে, কখন, কোন ফিল্ড দেখল তা অডিট লগে লেখা হয়; মান কখনো লেখা হয় না।
  - অডিট লেখা ব্যর্থ হলে মান ফেরত দেওয়া হয় না।
- **MRN:** SQL Server-এর SEQUENCE থেকে স্বয়ংক্রিয়ভাবে তৈরি হয় (`MRN-000001`)। ২০টি একসাথে তৈরি করলেও প্রতিটি আলাদা নম্বর পায়।
- **কলার লুকআপ:** ফোন নম্বর দিয়ে খুঁজলে পরিবারের সবাইকে পাওয়া যায়, কারণ একই নম্বর একাধিক রোগীর হতে পারে।
- **লগে PHI নেই:** কোডে শুধু আইডি লগ করা হয়, লগার PHI-কী স্বয়ংক্রিয়ভাবে মুছে দেয়, আর একটি টেস্ট প্রমাণ করে যে কোনো রোগীর তথ্য লগে যায় না।
