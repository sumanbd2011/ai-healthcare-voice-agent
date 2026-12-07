# Phase 3 follow-up 1: the first-schedule race (`If-None-Match: *`)

> Repos: **API** (`voice-service`) + **UI** (`dashboard`). Found by the Phase 3 review (ROADMAP 3.10).

## The problem in one picture

Every edit form in the dashboard sends `If-Match` with the ETag it was loaded from (R1), so two people
can never silently overwrite each other. But a doctor who has **never** had a schedule has no ETag:
there is no version yet. Before this fix, the first save was sent with **no precondition at all**.
If two receptionists both opened the empty schedule and pressed Save, the second one silently replaced the first.

```mermaid
sequenceDiagram
    participant A as Receptionist A
    participant B as Receptionist B
    participant API as voice-service
    A->>API: GET /doctors/42/availability
    API-->>A: version: null (never saved)
    B->>API: GET /doctors/42/availability
    API-->>B: version: null
    A->>API: PUT ... If-None-Match: *
    API-->>A: 200, ETag "…07D1"
    B->>API: PUT ... If-None-Match: *
    API-->>B: 412 PRECONDITION_FAILED (one already exists)
    Note over B: "This record was changed by someone else" → Reload
```

## The HTTP rule we used

RFC 9110 has two conditional headers for writes:

| Header | Meaning on a PUT | Fails with |
|---|---|---|
| `If-Match: "v1"` | only if the current version is `v1` | 412 |
| `If-Match: *` | only if the resource **exists** | 412 |
| `If-None-Match: *` | only if the resource does **not exist yet** (create-only) | 412 |

So the client now sends `If-None-Match: *` when `version` is `null`, and `If-Match` otherwise.

## What changed in the API

- `src/utils/conditional-request.ts`: `parseIfNoneMatch` (only `*`; a tag list is a 400 on a write),
  `WritePrecondition` (`exists` / `absent` / `versions`), `writePrecondition(ifMatch, ifNoneMatch)`
  (both headers at once → 400) and `satisfiesPrecondition`.
- `AvailabilityRepository.saveSchedule(doctorId, schedule, precondition?)`: the precondition is checked
  **inside the same lock** as the write (SQL Server: the doctor row `UPDLOCK, HOLDLOCK`; memory: no
  `await` between check and write). That is what makes it race-safe: a separate "does it exist?" query
  before the write would let both requests see "no schedule yet".
- Bonus: `If-Match: *` used to be checked with a separate read in the service; it now goes through the
  same atomic check.
- CORS allows `If-None-Match`; OpenAPI documents it (`components.parameters.IfNoneMatch`).

## What changed in the dashboard

`useSaveSchedule` sends `If-None-Match: *` when the form was filled from a never-saved schedule. The 412
goes through the existing `handleSaveError` → `StaleRecordDialog` → Reload flow (R1). After Reload the form
holds the real ETag, so the next save uses `If-Match`.

## Tests

- Contract (memory + SQL Server): `exists`/`absent` semantics, and **10 parallel first saves with `absent` → exactly 1 wins**, nothing of the losers is stored.
- API: create-once (second create → 412, nothing overwritten), 5 parallel creates → one 200 + four 412, `If-None-Match: "tag"` → 400, both headers → 400, CORS preflight allows `If-None-Match`.
- Unit: `parseIfNoneMatch`, `writePrecondition`, `satisfiesPrecondition`.
- Dashboard unit: first save sends `If-None-Match: *` (and a versioned save does not); a concurrent first save → 412 dialog → Reload → next save uses `If-Match`.
- Dashboard E2E (real API): someone else creates the first week while the page is open → 412 dialog → Reload shows their week.

## Try it (PowerShell)

```powershell
# A doctor with no schedule yet (dev server on port 3000, memory data, mock auth)
$headers = @{ "X-Dev-User-Id" = "staff-1"; "X-Dev-User-Roles" = "staff"; "If-None-Match" = "*" }
$body = '{"slotMinutes":20,"weeklyHours":[{"day":"monday","start":"09:00","end":"13:00"}]}'
$url = "http://localhost:3000/api/v1/doctors/<doctorId>/availability"
Invoke-WebRequest -Method Put -Uri $url -Headers $headers -ContentType "application/json" -Body $body   # 200 + ETag
Invoke-WebRequest -Method Put -Uri $url -Headers $headers -ContentType "application/json" -Body $body   # error: 412 Precondition Failed
```

## Interview questions

1. **Why can't `If-Match` protect the first save?** There is no version to match yet; `If-Match: *` means "must exist", the opposite of what a create needs.
2. **Why check the precondition inside the repository and not in the service?** A check in a separate query leaves a window between "check" and "write"; both racers pass the check. The lock makes check + write one step.
3. **Why 412 and not 409?** 412 is the standard answer to a failed conditional header; the client already treats 412 as "reload and retry" (R1).
4. **Why reject `If-None-Match: "tag"` on a PUT?** Tag lists on writes are legal but unusual and easy to misuse; refusing them (400) keeps the contract small and explicit.
5. **What would you do with both `If-Match` and `If-None-Match: *`?** They contradict each other for an existing-or-not resource; we answer 400 rather than guess.

## বাংলা সারসংক্ষেপ

কোনো ডাক্তারের প্রথম সাপ্তাহিক সময়সূচির কোনো ভার্সন থাকে না, তাই আগে প্রথম সেভ কোনো শর্ত ছাড়াই যেত এবং দুজন একসাথে সেভ করলে একজনের কাজ চুপচাপ মুছে যেত। এখন ড্যাশবোর্ড প্রথম সেভে `If-None-Match: *` পাঠায়: "শুধু তখনই তৈরি করো, যদি এখনও কেউ না করে থাকে"। API এই শর্ত ডাক্তারের রো লক করে লেখার সাথেই একসাথে যাচাই করে, তাই দ্বিতীয় জন 412 পায় এবং R1-এর মতোই "অন্য কেউ পরিবর্তন করেছে — রিলোড করুন" ডায়ালগ দেখে।
