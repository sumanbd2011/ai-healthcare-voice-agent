# Week 1 · Day 3: Async Processing, the Event Loop and Concurrency

A voice agent is a latency game. Every millisecond between the caller finishing a
sentence and hearing a reply is awkward silence. Today's lab is about the tools
Node.js gives you to keep that silence short: the event loop, promises,
async/await, parallel and limited concurrency, timeouts and cancellation.

Everything here runs against **simulated** services (no OpenAI, Deepgram,
ElevenLabs, Twilio or SQL Server yet), so you can experiment freely.

```bash
npm run examples:async                    # run every lesson
npm run examples:async -- voice-pipeline  # run one lesson
npm test                                  # 66 automated tests
npm run dev                               # then try the /api/v1/diagnostics endpoints
```

---

## 0. What was built

| Area | Files |
|---|---|
| Lessons (runnable) | `src/examples/async/*.example.ts` + `index.ts` runner |
| Reusable services | `services/sequential-processing.service.ts`, `parallel-processing.service.ts`, `concurrency.service.ts`, `event-loop.service.ts`, `voice-pipeline.service.ts`, `simulated-request.service.ts`, `simulated-voice-providers.service.ts` |
| Utilities | `utils/async.ts` (delay, timeouts, cancellation), `utils/timing.ts` (stopwatch, measurement), `utils/query-params.ts`, `utils/request-abort.ts`, `utils/error-message.ts` |
| Types | `interfaces/processing.interface.ts`, `interfaces/voice-pipeline.interface.ts` |
| API | `modules/diagnostics/*`: four new dev-only endpoints |
| Tests | `tests/**/*.test.ts` using Node's built-in test runner |

The lessons, the API endpoints and the tests all call **the same services**, so
what you read in an example is exactly what the endpoint runs and what the tests verify.

---

## 1. What is the event loop?

JavaScript runs on **one thread**: it can only execute one piece of code at a time.
Yet a Node server handles thousands of requests at once. How?

Because most of a server's time is spent **waiting**: for the network, the database,
a file. Node doesn't wait with the thread. It hands the waiting to the operating
system, keeps running other code, and gets notified when the result is ready. The
**event loop** is the mechanism that decides *which callback runs next*.

### The pieces

| Piece | What lives there | When it runs |
|---|---|---|
| **Call stack** | The function running right now | Until it finishes. Nothing interrupts it |
| **nextTick queue** | `process.nextTick` callbacks | As soon as the stack empties |
| **Microtask queue** | Promise callbacks (`.then`, code after `await`), `queueMicrotask` | Right after nextTicks, **drained completely** |
| **Timers phase** | `setTimeout`, `setInterval` callbacks | Once per loop iteration |
| **Poll phase** | I/O callbacks (network, files) | Once per loop iteration |
| **Check phase** | `setImmediate` callbacks | Right after the poll phase |

```mermaid
flowchart TD
    Start([Script / callback runs on the call stack]) --> Drain
    Drain["Drain process.nextTick queue<br/>then drain ALL microtasks<br/>(repeat until both are empty)"] --> Timers
    Timers["Timers phase<br/>setTimeout / setInterval"] --> D1[Drain nextTick + microtasks] --> Poll
    Poll["Poll phase<br/>I/O callbacks: network, files"] --> D2[Drain nextTick + microtasks] --> Check
    Check["Check phase<br/>setImmediate"] --> D3[Drain nextTick + microtasks] --> Close
    Close["Close callbacks"] --> Timers
```

The key rule: **after every single callback, Node drains the nextTick queue and
the microtask queue before doing anything else.**

### Execution order in practice

From `src/examples/async/event-loop.example.ts`:

```ts
log("A. sync start");
setTimeout(() => log("F. setTimeout 0"), 0);
setImmediate(() => log("E. setImmediate"));
Promise.resolve().then(() => log("C. Promise.then"));
queueMicrotask(() => log("D. queueMicrotask"));
process.nextTick(() => log("B2. process.nextTick"));
log("B. sync end");
```

Actual output:

```
A. sync start
B. sync end
B2. process.nextTick
C. Promise.then
D. queueMicrotask
E. setImmediate
F. setTimeout 0
```

1. **A, B**: synchronous code always finishes first. Nothing can interrupt it.
2. **B2**: the nextTick queue is drained first.
3. **C, D**: then the whole microtask queue, in the order things were queued.
4. **E, F**: then macrotasks, one phase at a time.

> ⚠️ **setTimeout(0) vs setImmediate.** Inside an I/O or timer callback,
> `setImmediate` always runs first (the check phase comes before the loop returns to
> timers). From the **main module** the order is *not guaranteed*. That's why the
> demos schedule from inside a callback.

> ⚠️ **ES modules gotcha.** Top-level code in an ES module already runs inside a
> microtask, so at the top level of a `.ts` file `Promise.then` can run *before*
> `process.nextTick`. Ordering demos at the top level of a module can lie to you.

### Never block the event loop

Because there is one thread, **synchronous CPU work blocks everything**: other
requests, timers, audio streams. `GET /api/v1/diagnostics/event-loop` measures it:

```json
"blocking": {
  "timerRequestedDelayMs": 0,
  "nonBlockingActualDelayMs": 12,
  "blockingActualDelayMs": 50.8,
  "blockedForMs": 50
}
```

A `setTimeout(0)` fired after ~1–12 ms (Windows timer granularity) while the code
was `await`ing, but after **50.8 ms** while a synchronous loop held the thread. In a
voice agent serving 100 calls, a 50 ms block is 50 ms of frozen audio for *every* caller.

---

## 2. How Node.js handles asynchronous operations

```mermaid
sequenceDiagram
    participant JS as Your code (1 thread)
    participant Node as Node / libuv
    participant OS as OS / network
    JS->>Node: fetch(patient API)  (returns a pending Promise)
    Node->>OS: send request
    Note over JS: thread is FREE: handles other requests
    OS-->>Node: response arrived
    Node-->>JS: queue the promise continuation (microtask)
    JS->>JS: code after "await" runs
```

Network and file I/O are handled by the OS and libuv (Node's C library). Your
JavaScript only runs **when results come back**. This is why Node is excellent at
I/O-heavy work (APIs, voice streams) and poor at CPU-heavy work (which belongs in
worker threads or other services).

---

## 3. Promises, and how they differ from async/await

### A promise is a placeholder for a future value

| State | Meaning |
|---|---|
| `pending` | Still working |
| `fulfilled` | Done, has a value (`resolve(value)`) |
| `rejected` | Failed, has an error (`reject(error)` or a `throw`) |

```ts
function checkInsuranceEligibility(memberId: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      if (memberId.trim() === "") return reject(new Error("memberId is required"));
      resolve(memberId.startsWith("INS-"));
    }, 50);
  });
}
```

### Chaining

Each `.then` returns a **new** promise. A `throw` skips ahead to the next `.catch`:

```ts
lookupPatient()
  .then((patient) => fetchAppointments(patient.id)) // returns a promise: the chain waits
  .then((appointments) => { throw new Error("calendar service unavailable"); })
  .then(() => log("SKIPPED"))
  .catch((error) => log(`catch: ${error.message}`))
  .finally(() => log("finally: cleanup"));
// then #1 → then #2 → catch → finally
```

### async/await is the same thing with nicer syntax

```ts
// Promise style
function getHistory(id: string): Promise<string> {
  return findPatient(id).then((patient) => loadHistory(patient));
}

// async/await style: identical behaviour
async function getHistory(id: string): Promise<string> {
  const patient = await findPatient(id);
  return loadHistory(patient);
}
```

| | Promises (`.then`) | async/await |
|---|---|---|
| What it is | The underlying object | Syntax built on promises |
| Error handling | `.catch()` | `try / catch` |
| Cleanup | `.finally()` | `finally { }` |
| Reads like | A chain of callbacks | Normal top-to-bottom code |
| Return value | A Promise | **Still a Promise**: `async` functions always return one |

`await` pauses **only the current function**, never the whole program. Other
requests keep being served while one handler awaits.

### Error propagation

A rejection travels up through every `await` until something catches it:

```ts
async function repositoryFindPatient(id) { /* rejects: "connection refused" */ }
async function serviceGetPatient(id) { return repositoryFindPatient(id); } // no catch: propagates
async function controllerHandleRequest(id) {
  try { return await serviceGetPatient(id); }
  catch (error) { return `responded with 503 (${getErrorMessage(error)})`; }
}
```

In our Express 5 app you often don't even need the controller's `try/catch`: an
async handler's rejection goes straight to the centralized error middleware (Day 2).

### Two pitfalls

```ts
// ❌ forEach does not wait for async callbacks
ids.forEach(async (id) => { await save(id); });
// code here runs BEFORE any save finished

// ✅ sequential: for...of     ✅ parallel: Promise.all(ids.map(...))
for (const id of ids) await save(id);
await Promise.all(ids.map((id) => save(id)));
```

```ts
// ❌ Fire-and-forget a promise that can fail → "unhandled rejection" crashes Node
sendAuditLog(event);
// ✅ await it, return it, or attach .catch()
sendAuditLog(event).catch((error) => logger.warn("audit log failed", { error }));
```

---

## 4. Sequential vs parallel execution

**Sequential**: start the next task after the previous one finishes.
**Parallel** (strictly, *concurrent*): start them all, then wait for all.

```ts
// Sequential: ~600 ms
const profile = await fetchProfile();           // 300 ms
const appointments = await fetchAppointments(); // 200 ms
const hours = await fetchClinicHours();         // 100 ms

// Parallel: ~300 ms (start all three first, then wait together)
const [profile, appointments, hours] = await Promise.all([
  fetchProfile(), fetchAppointments(), fetchClinicHours(),
]);
```

```mermaid
gantt
    title Three independent requests (ms)
    dateFormat x
    axisFormat %L
    section Sequential
    patientProfile 300 :0, 300
    appointments 200   :300, 500
    clinicHours 100    :500, 600
    section Parallel
    patientProfile 300 :0, 300
    appointments 200   :0, 200
    clinicHours 100    :0, 100
```

Measured by `GET /api/v1/diagnostics/processing` on this machine:

```
sequential 633.1 ms | parallel 312.3 ms | speedup 2.03x | saved 321 ms
```

### Why is parallel faster on a single thread?

Because **waiting doesn't use the thread**. Each request spends ~99% of its time
waiting for the network. Sequential code waits for each one in turn, so the waits
**add up**. Parallel code starts all three, so the waits **overlap**:

- sequential total ≈ **sum** of durations
- parallel total ≈ **longest** duration

The sequential vs parallel report shows this clearly: the *sum of individual task
durations* is about the same in both modes (~623 ms vs ~640 ms). Each request takes
just as long; parallel only overlaps the waiting.

### When parallel is wrong

Only run things in parallel when **neither needs the other's result**:

```ts
// Must be sequential: history needs the patientId
const patientId = await findPatientByPhone(phone);
const history = await loadHistory(patientId);
```

And parallel doesn't help CPU-bound work: the thread can't compute two things at once.

---

## 5. Concurrency vs parallelism

These words are often mixed up:

| | Concurrency | Parallelism |
|---|---|---|
| Meaning | Several tasks **in progress** over the same period | Several tasks **executing** at the same instant |
| Needs | One thread is enough (interleaving) | Multiple CPU cores / threads |
| Node example | `Promise.all` over 3 API calls | Worker threads, or the OS doing I/O on many sockets |
| Analogy | One receptionist handling 3 phone lines: puts callers on hold, switches between them | Three receptionists, each on their own line |

When we say "parallel requests" in Node we really mean **concurrent**: one
JavaScript thread, many in-flight I/O operations.

---

## 6. How Promise.all works

```mermaid
flowchart LR
    A["Promise.all([p1, p2, p3])"] --> W{Wait}
    W -->|all fulfilled| R["fulfills with [v1, v2, v3]<br/>(input order, not finish order)"]
    W -->|any rejects| X["rejects immediately with that error<br/>(others keep running; results discarded)"]
```

Key facts:

1. **It doesn't start anything.** The promises are already running when you pass
   them in. `Promise.all` only waits.
2. Results come back in **input order**, whatever order they finished in.
3. It **fails fast**: one rejection rejects the whole thing immediately, and the
   other results are lost (though those operations keep running!).

| Combinator | Resolves when | Rejects when | Use it for |
|---|---|---|---|
| `Promise.all` | all fulfill | **any** rejects (fail fast) | all results are required |
| `Promise.allSettled` | all settle | never | you want every outcome, success or failure |
| `Promise.race` | first **settles** | first settles with an error | timeouts |
| `Promise.any` | first **fulfills** | all reject (`AggregateError`) | fallback providers: "whichever TTS answers first" |

Our processing services use `Promise.all` over `measureTask(...)`, which **never
rejects** (it turns failures into `{ status: "rejected" }` outcomes). That gives
`allSettled` behaviour plus timing data, so **no result is ever lost**:

```
With one failure: 2 fulfilled, 1 rejected:
  patientProfile: ok
  appointments: Scheduling API returned 500
  clinicHours: ok
```

---

## 7. How concurrency limiting works

`Promise.all` over 200 TTS requests fires **200 requests at once**. Real providers
allow a handful of concurrent requests and answer the rest with HTTP 429 (Too
Many Requests). A **concurrency limiter** keeps at most *N* tasks in flight and
queues the rest.

```mermaid
flowchart LR
    Q["Queue (FIFO)<br/>task4 task5 task6 …"] -->|slot frees up| S
    subgraph S["Running (max = 3)"]
        T1[task1]
        T2[task2]
        T3[task3]
    end
    S -->|task finishes or fails| Next["active−1 → start next queued task"]
    Next --> Q
```

Usage (`src/services/concurrency.service.ts`):

```ts
const limiter = new ConcurrencyLimiter(3);

const results = await Promise.allSettled(
  sentences.map((sentence) => limiter.run(() => textToSpeech(sentence))),
);
```

How it works inside:

1. `run(task)` returns a new promise and pushes a job onto the queue.
2. `startNext()` starts queued jobs while `active < maxConcurrency`.
3. When a job settles (fulfilled **or** rejected) it decrements `active` in a
   `finally` and calls `startNext()` again, so a failure never stalls the queue.
4. The job's result/error goes to **that caller's** promise, so nothing is lost.
5. Optional: pass an `AbortSignal`. If it aborts while the job is still queued,
   the job is removed without ever running.

Live output (8 tasks, limit 3, `clip-6` fails on purpose):

```
   1 ms  start clip-1   (active 1, queued 0)
   1 ms  start clip-2   (active 2, queued 0)
   1 ms  start clip-3   (active 3, queued 0)
 108 ms  done  clip-1
 108 ms  start clip-4   (active 3, queued 4)
 ...
 405 ms  done  clip-8
results: 7 fulfilled, 1 rejected
stats: {"maxConcurrency":3,"active":0,"pending":0,"peakActive":3,"completed":7,"failed":1}
```

Same 6 tasks of 100 ms with different limits (total ≈ ⌈tasks ÷ limit⌉ × 100 ms):

```
limit 1:  670.3 ms, peak 1
limit 2:  341.6 ms, peak 2
limit 3:    220 ms, peak 3
limit 6:  115.5 ms, peak 6
```

---

## 8. Timeouts and how AbortController works

### A promise can't be cancelled, only abandoned

`withTimeout` (built on `Promise.race`) stops **waiting**, but the work continues:

```
caller gave up: Operation timed out after 50ms
underlying work still ran to completion: true  ← wasted effort
```

For an LLM call, that's tokens you pay for and nobody reads.

### Cooperative cancellation with AbortController

```mermaid
sequenceDiagram
    participant Caller
    participant AC as AbortController
    participant Op as Async operation
    Caller->>AC: new AbortController()
    Caller->>Op: start(…, { signal: ac.signal })
    Op->>Op: working (listens to signal)
    Caller->>AC: ac.abort(new Error("Caller hung up"))
    AC-->>Op: "abort" event, signal.aborted = true
    Op-->>Caller: rejects with AbortError, stops its timers / closes its socket
```

```ts
const controller = new AbortController();
setTimeout(() => controller.abort(new Error("Caller hung up")), 60);

try {
  await slowOperation(500, controller.signal); // fetch, timers/promises, SDKs accept `signal`
} catch (error) {
  isAbortError(error);        // true
  controller.signal.reason;   // Error: Caller hung up
}
```

- **AbortController**: the remote control. You call `.abort(reason)` on it.
- **AbortSignal** (`controller.signal`): the receiver you hand to operations. It
  has `.aborted`, `.reason` and an `"abort"` event.
- Cancellation is **cooperative**: the operation must check or listen to the signal.

### Built-in helpers

```ts
AbortSignal.timeout(50)                                   // aborts itself after 50 ms
AbortSignal.any([userCancel.signal, AbortSignal.timeout(1_000)]) // whichever fires first
```

### This project's helpers (`src/utils/async.ts`)

| Helper | Stops waiting | Stops the work | Use when |
|---|---|---|---|
| `withTimeout(promise, ms)` | ✅ | ❌ | The operation doesn't accept a signal |
| `runWithTimeout((signal) => op(signal), ms, { signal })` | ✅ | ✅ | It accepts a signal (preferred) |
| `createDeadline(ms, { signal })` | — | ✅ | You need a deadline signal across several awaits (e.g. a stream) |
| `delay(ms, signal)` | — | ✅ | A cancellable sleep |

The HTTP layer uses the same idea: `createClientDisconnectSignal(res)` aborts when
the browser/client disconnects. Verified live: the client gave up after ~800 ms and
the simulation was cancelled 2 ms later:

```
WARN  GET /api/v1/diagnostics/voice-pipeline aborted by client before the response was sent {"durationMs":796.1}
INFO  Voice pipeline simulation cancelled: client disconnected {"cancelledStrategies":["sequential","concurrent","streaming"]}
```

---

## 9. Applying it to a real-time voice agent

### What depends on what

One conversational **turn**: the caller speaks, the agent replies.

```mermaid
flowchart LR
    Audio([Caller audio]) --> STT[Speech-to-Text]
    Phone([Caller phone #]) --> Ctx[Patient context lookup]
    STT -->|transcript| LLM[LLM response]
    Ctx -->|patient record| LLM
    LLM -->|sentences| TTS[Text-to-Speech]
    TTS --> Out([Audio to caller])
    STT -->|transcript| Save[Save transcript<br/>audit log]
```

| Stage | Needs | Can overlap with |
|---|---|---|
| STT | caller audio | patient lookup |
| Patient lookup | phone number only | STT |
| LLM | transcript **and** patient context | saving the transcript |
| TTS | an LLM sentence | LLM generating the *next* sentence; saving |
| Save transcript | transcript | LLM, TTS |

> 🚫 **STT → LLM → TTS is a dependency chain.** Running them with
> `Promise.all([stt(), llm(), tts()])` would be a bug: the LLM would start before
> there is a transcript, and TTS before there is text. Concurrency is only for
> work that doesn't need each other's output.

This rule is encoded once, in `VOICE_STAGE_DEPENDENCIES`, and a test checks every
strategy's timeline against it.

### Three strategies (`src/services/voice-pipeline.service.ts`)

**1. Sequential**: await everything in order. Correct, but every wait adds up.

**2. Concurrent**: overlap only independent work:

```ts
const contextPromise = startPatientLookup(turn);   // start now, don't await yet
turn.transcript = await transcribe(turn);          // STT (critical)
const savePromise = startSavingTranscript(turn, turn.transcript); // runs alongside LLM/TTS

const context = await contextPromise;              // LLM needs BOTH inputs
await generateResponse(turn, turn.transcript, context, (s) => sentences.push(s));
const audio = await Promise.all(sentences.map((s, i) => synthesize(turn, limiter, s, i)));
await savePromise;
```

**3. Streaming**: concurrent **plus pipelining**. The LLM streams sentence by
sentence, and TTS starts on sentence 1 while the LLM is still writing sentence 2.
The dependency rule still holds *per sentence*.

```mermaid
gantt
    title One voice turn: streaming strategy (measured, ms)
    dateFormat x
    axisFormat %L
    section Input
    patient lookup  :0, 154
    speech-to-text  :0, 216
    section Reply
    LLM response (streams 3 sentences) :216, 836
    TTS #1 :524, 682
    TTS #2 :682, 835
    TTS #3 :835, 994
    section Background
    save transcript :216, 325
```

### Measured results (same simulated latencies)

```
strategy     status      first audio   total
sequential   completed     1161.2 ms   1581.3 ms
concurrent   completed      997.7 ms   1152.3 ms
streaming    completed      682.2 ms    995.0 ms
```

**Time to first audio** is what the caller experiences as silence. Streaming cut
it by **~41%** without changing any provider's speed, purely by ordering the work better.

### Failure handling: critical vs non-critical

| Failure | Classification | What the caller experiences | Status |
|---|---|---|---|
| STT fails | critical: nothing to answer | (would transfer/retry) | `failed` |
| Patient lookup fails | non-critical | Generic greeting, asks for date of birth | `degraded` |
| LLM error / timeout | recoverable | Safe fallback: *"Let me connect you with our staff."* | `degraded` |
| TTS fails | critical: no audio | (would retry/transfer) | `failed` |
| Saving transcript fails | non-critical | Nothing; logged as a warning | `degraded` |
| Caller hangs up | cancellation | In-flight work is aborted | `cancelled` |

Patterns that make this safe:

- **Non-critical side work never rejects.** `startOptional()` attaches `.catch`
  immediately, records a warning, and resolves with a fallback. A promise that is
  started early but awaited later can't become an *unhandled rejection* if STT
  fails in between.
- **Critical failure cancels side work.** If STT fails, the in-flight patient
  lookup is aborted: no wasted calls.
- **Every turn drains its background work** (`turn.drain()`) before returning,
  so nothing keeps running (or logging) after the result is sent. A test verifies this.
- **The LLM has a time budget** (`llmTimeoutMs`, default 2 s), enforced with a
  deadline signal that also cancels the stream.

### Try it

```bash
curl.exe "http://localhost:3000/api/v1/diagnostics/voice-pipeline"
curl.exe "http://localhost:3000/api/v1/diagnostics/voice-pipeline?strategy=streaming&fail=patientContext"
curl.exe "http://localhost:3000/api/v1/diagnostics/voice-pipeline?strategy=concurrent&llmTimeoutMs=100"
curl.exe "http://localhost:3000/api/v1/diagnostics/concurrency?limit=2&tasks=10"
curl.exe "http://localhost:3000/api/v1/diagnostics/processing"
curl.exe "http://localhost:3000/api/v1/diagnostics/event-loop?blockMs=100"
```

| Endpoint | Query parameters |
|---|---|
| `GET /diagnostics/event-loop` | `blockMs` 0–200 (default 50) |
| `GET /diagnostics/processing` | none |
| `GET /diagnostics/concurrency` | `limit` 1–10 (default 3), `tasks` 1–20 (default 8) |
| `GET /diagnostics/voice-pipeline` | `strategy` = sequential / concurrent / streaming (default: all), `fail` = stt / patientContext / llm / tts / saveTranscript, `llmTimeoutMs` 50–10000 |

Invalid values return `422 VALIDATION_ERROR` through the Day 2 error handler.
None of these routes exist when `NODE_ENV=production` (a test checks this).

---

## 10. Measuring performance

`src/utils/timing.ts`:

```ts
const sw = startStopwatch();      // uses performance.now()
await doWork();
sw.elapsed();                     // ms, rounded to 0.1

const { value, durationMs } = await measure(() => fetchProfile());
```

Use `performance.now()`, not `Date.now()`, for durations: it is monotonic (never
jumps when the system clock is adjusted) and has sub-millisecond precision.

`ConcurrencyTracker` counts in-flight operations (`enter()` / `exit()`) and keeps the
peak. Every report includes `totalDurationMs`, per-task `startedAtMs`, `endedAtMs`,
`durationMs`, and `peakConcurrency`.

> Timer precision on Windows is coarse (often ~1–15 ms). That's why the tests
> assert with tolerances (`tests/helpers/timing.ts`) instead of exact numbers.

---

## 11. Tests

Run with `npm test` (Node's built-in `node:test` runner via `tsx`: **no new
dependencies**). 66 tests in 20 suites:

| File | Covers |
|---|---|
| `tests/utils/async.test.ts` | delay + abort, `withTimeout`, `runWithTimeout`, parent-signal cancellation, deadlines |
| `tests/services/promises.test.ts` | success/failure/cancel, `all`, `allSettled`, `race`, `any` |
| `tests/services/processing.test.ts` | sequential ≈ sum, parallel ≈ max, order, failures kept |
| `tests/services/concurrency.test.ts` | limit never exceeded, FIFO, results kept, rejections, sync throws, queued abort, `onIdle` |
| `tests/services/event-loop.test.ts` | exact execution order, determinism, blocking |
| `tests/services/voice-pipeline.test.ts` | dependency rules on every timeline, overlap where allowed, all failure modes, cancellation, no leftover work |
| `tests/api/diagnostics.test.ts` | the 4 endpoints over real HTTP, 422 validation, **404 in production** |

Tests live in `tests/` with their own `tsconfig.json`, so `npm run typecheck`
checks them but `npm run build` never puts them in `dist/`.

---

## 12. Interview questions

**Q1. Is Node.js single-threaded?**
Your JavaScript runs on a single thread. But Node itself uses the OS's async I/O and a
libuv thread pool (for things like file system and DNS work), so I/O happens in the
background while your thread keeps running JavaScript.

**Q2. What's the difference between the microtask queue and the macrotask queue?**
Microtasks (promise callbacks, `queueMicrotask`) run right after the current
callback finishes, and the queue is drained completely. Macrotasks (`setTimeout`,
`setImmediate`, I/O callbacks) run one at a time in event-loop phases, and
microtasks are drained again after each one.

**Q3. In what order do these log?** `setTimeout(0)`, `setImmediate`, `Promise.then`, `process.nextTick`, sync `console.log`.
Sync log → nextTick → Promise.then → then setImmediate/setTimeout. Between the last two
the order depends on context: inside an I/O callback setImmediate wins; from the
main module it's not guaranteed.

**Q4. `process.nextTick` vs `setImmediate`?**
Despite the names, `nextTick` runs *sooner*: before promises, as soon as the current
operation completes. `setImmediate` runs in the check phase of the event loop.
Recursive `nextTick` can starve I/O, so prefer `setImmediate` or `queueMicrotask`
unless you specifically need nextTick's timing.

**Q5. What happens if you run a CPU-heavy loop in a request handler?**
It blocks the event loop: no other request, timer or stream is processed until it
ends. Move CPU work to worker threads or another service, or split it into chunks.

**Q6. Promise.all vs Promise.allSettled?**
`all` rejects as soon as one promise rejects (fail fast) and you lose the other
results. `allSettled` waits for everything and reports each outcome. Use `all` when
every result is required, `allSettled` when partial success is useful.

**Q7. Does Promise.all run things in parallel?**
No. It only *waits*. The work starts when you *create* the promises (call the
functions). `Promise.all` just combines them. CPU-bound work still runs one piece at a time.

**Q8. Concurrency vs parallelism?**
Concurrency: several tasks in progress over the same period (interleaved on one
thread). Parallelism: tasks executing at the same instant on multiple cores. Node's
async I/O gives you concurrency; worker threads give you parallelism.

**Q9. Why would you limit concurrency?**
To respect provider rate limits (avoid 429s), protect your database connection pool,
and bound memory and socket usage, while still getting most of the speed benefit.

**Q10. How do you cancel a promise?**
You can't cancel a promise itself. You cancel the *operation* cooperatively: pass
an `AbortSignal` into it and call `controller.abort()`. The operation stops and its
promise rejects with an AbortError.

**Q11. What's wrong with implementing a timeout using only Promise.race?**
It stops waiting but doesn't stop the work, which keeps consuming resources (and,
for paid APIs, money). Combine it with an AbortSignal so the operation is actually cancelled.

**Q12. What is an unhandled promise rejection, and how do you avoid it?**
A promise that rejects with no `.catch`/`await` handling it. Modern Node terminates
the process by default. Always `await`, return, or `.catch()` every promise. When you
start work early and await it later, attach a `.catch` immediately (as `startOptional` does).

**Q13. In a voice agent, can STT, LLM and TTS run in parallel?**
Not for the same piece of speech: each needs the previous stage's output. You *can*
overlap independent work (patient lookup alongside STT, logging alongside LLM) and
*pipeline* the chain with streaming: TTS speaks sentence 1 while the LLM writes sentence 2.

**Q14. What latency metric matters most for a voice agent?**
Time to first audio (how long the caller hears silence), more than total
processing time. Streaming and pipelining exist mainly to reduce it.

**Q15. Why `performance.now()` instead of `Date.now()` for measuring?**
It's monotonic (unaffected by system clock changes) and higher resolution.

---

## 13. Key takeaways

1. One thread runs your JavaScript; **waiting is free, computing is not**.
2. After every callback: nextTick queue, then all microtasks, then the next phase.
3. `await` in sequence for **dependent** work; `Promise.all` for **independent** work.
4. Promise.all fails fast; allSettled (or never-rejecting wrappers) keeps every result.
5. Limit concurrency to protect providers and resources.
6. Timeouts need **cancellation** (AbortSignal), not just `Promise.race`.
7. In a voice agent, respect the STT → LLM → TTS chain, overlap everything else,
   stream to cut time-to-first-audio, and decide up front which failures are critical.
