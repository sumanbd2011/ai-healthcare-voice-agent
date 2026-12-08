# USER ACTIONS

Things only you can do: accounts, keys, phone calls, decisions. Each entry gives exact steps.
When a step in `docs/ROADMAP.md` is blocked, the instructions appear here, and work stops until you report back.

**Never paste secrets into chat, code, docs or commits.** Put them in `.env` (it is git-ignored) yourself.

## Pending

### Phase 5.6: all local AI installs, one stop (LLM, speech-to-text, text-to-speech)

**Why:** Phases 5.7, 6 and 7 add *free local* providers next to the simulated ones:
- an LLM through **Ollama**;
- speech-to-text through **whisper.cpp**;
- text-to-speech through **Piper**.

They run on your own machine, no account and no key. Everything below is installed **once**.
Each part ends with a check, and you report the results back (list at the end).

**Your machine:** Windows 11, 24 GB RAM, CPU only, SQL Server capped at 4 GB.
**Budget:** all local models together under ~8 GB RAM.

**What gets installed** (sizes from the publishers' pages on 2026-12-08; evidence and alternatives
in `docs/phase-05/local-providers-research.md`):

| Part | What | Download | Disk | RAM while loaded |
|---|---|---|---|---|
| LLM runtime | Ollama 0.40.21 (`winget`) | 1.9 GB installer | ≥ 4 GB free (Ollama's requirement) | small |
| LLM model | `qwen3:4b-instruct` (Qwen3-4B-Instruct-2507, Q4_K_M, Apache 2.0) | 2.5 GB | 2.5 GB | **≈ 3.1 GB** (estimate: file + 4096-token context) |
| STT runtime | whisper.cpp `whisper-bin-x64.zip` (build `b5907`) | 9 MB | 25 MB | n/a |
| STT models | `ggml-base.en-q5_1.bin` + `ggml-small.en-q5_1.bin` | 57 MB + 181 MB | 240 MB | base ≈ 0.4 GB, small ≈ 0.85 GB (README, fp16 figures; q5 is lower) |
| VAD model | `ggml-silero-v6.2.0.bin` | 0.9 MB | 1 MB | tiny |
| Python | Python 3.14 (`winget`) | ≈ 30 MB | ≈ 150 MB | n/a |
| TTS | `piper-tts[http]` 1.9.0 (pulls onnxruntime) + voice `en_US-lessac-medium` | ≈ 60 MB + 63 MB | ≈ 300 MB | not published; expect a few hundred MB |

**Total:** about **5 GB to download** and **~10 GB of free disk** to be comfortable. Expected RAM
with everything loaded is about 4–5 GB, well under the 8 GB budget.

**Decisions with defaults** (in `docs/ROADMAP.md`; tell me if you object, otherwise they stand):
- **D10:** `qwen3:4b-instruct` as the local LLM. It is the best small model on the Berkeley
  function-calling leaderboard, and it is a non-thinking model, so it answers fast.
- **D15:** whisper.cpp for local STT (not faster-whisper). It is a ready-made HTTP server: no
  Python code of ours, and less RAM. Speed is similar.
- **D16:** Piper voice `en_US-lessac-medium`, **for development only.** Its training data is
  licensed for research use only, with no commercial use. It must be replaced before any real
  deployment.
- A 7–8B "comparison" model (`llama3.1:8b`, 4.9 GB) is **optional**: it would use most of the
  RAM budget by itself. Skip it unless you want to compare answer quality.

Everything goes in one folder **outside both git repos**: `D:\Projects\ai-healthcare-voice-agent\local-ai`.
Big binaries never get near a commit. Ollama keeps its models in its own folder (`C:\Users\<you>\.ollama\models`).

All three servers listen on **127.0.0.1 only** (your machine). Nothing is reachable from the network.

| Server | Port |
|---|---|
| Ollama | 11434 (its default) |
| whisper.cpp | 8178 |
| Piper | 5150 |

None of them uses 3000.

#### 0. Make the folder (PowerShell)

```powershell
New-Item -ItemType Directory -Force D:\Projects\ai-healthcare-voice-agent\local-ai | Out-Null
cd D:\Projects\ai-healthcare-voice-agent\local-ai
Get-PSDrive C, D | Select-Object Name, @{n="FreeGB";e={[math]::Round($_.Free/1GB,1)}}   # want ≥ 10 GB free
```

If drive C has less than ~6 GB free, you can keep Ollama's models on D instead. Run this
**before** step 1, then sign out and back in:
`[Environment]::SetEnvironmentVariable("OLLAMA_MODELS", "D:\ollama-models", "User")`

#### 1. Ollama + the LLM

```powershell
winget install --id Ollama.Ollama -e
# Close and reopen PowerShell (PATH), then:
ollama --version
ollama pull qwen3:4b-instruct
ollama run qwen3:4b-instruct "Reply in one short sentence: what does a clinic receptionist do?"
ollama ps        # note the SIZE column: the RAM the model really uses
```

- **Pass:** a sensible one-sentence answer, and `ollama ps` shows `qwen3:4b-instruct`.
- The first answer is slow (the model loads). Run the same `ollama run` line again and roughly
  time it.
- Ollama starts a tray app that keeps running. That is normal. It unloads the model after
  5 minutes idle.
- Optional, quality comparison only: `ollama pull llama3.1:8b` (4.9 GB).

#### 2. whisper.cpp (speech-to-text)

```powershell
cd D:\Projects\ai-healthcare-voice-agent\local-ai
curl.exe -L -o whisper-bin-x64.zip https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip
Expand-Archive whisper-bin-x64.zip -DestinationPath whisper -Force
Get-ChildItem whisper -Recurse -Filter whisper-server.exe | Select-Object FullName   # must find it

New-Item -ItemType Directory -Force whisper-models | Out-Null
curl.exe -L -o whisper-models\ggml-base.en-q5_1.bin  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en-q5_1.bin
curl.exe -L -o whisper-models\ggml-small.en-q5_1.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en-q5_1.bin
curl.exe -L -o whisper-models\ggml-silero-v6.2.0.bin https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v6.2.0.bin
Get-ChildItem whisper-models | Select-Object Name, Length   # ≈ 59.7 MB, 190 MB, 0.9 MB
```

`b5907` is a *prerelease* build: whisper.cpp publishes its Windows binaries only on those. If
`whisper-server.exe` is **not** in the zip, stop there and tell me. Do not build it yourself.

Start it (a second PowerShell window; it stays open). Use the full path the `Get-ChildItem` line
printed, for example:

```powershell
cd D:\Projects\ai-healthcare-voice-agent\local-ai
.\whisper\Release\whisper-server.exe -m whisper-models\ggml-base.en-q5_1.bin --host 127.0.0.1 --port 8178 -l en -t 4
```

Check it with a spoken sentence made by Windows itself (16 kHz, 16-bit, mono WAV, the format
whisper-server reads without ffmpeg). Run this in the first window:

```powershell
cd D:\Projects\ai-healthcare-voice-agent\local-ai
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$s.SetOutputToWaveFile("$PWD\hello-16k.wav", $f)
$s.Speak("Hello, I would like to book an appointment with a doctor on Thursday morning.")
$s.Dispose()
Measure-Command { curl.exe -s http://127.0.0.1:8178/inference -F file=@hello-16k.wav -F response_format=json } | Select-Object TotalMilliseconds
curl.exe -s http://127.0.0.1:8178/inference -F file=@hello-16k.wav -F response_format=json
```

- **Pass:** JSON whose `text` is close to the sentence.
- Note the milliseconds.
- Then stop the server (Ctrl+C), start it again with `ggml-small.en-q5_1.bin`, and run the last
  two lines again. Note that time too.

#### 3. Python + Piper (text-to-speech)

```powershell
winget install -e --id Python.Python.3.14
# Close and reopen PowerShell, then:
py -3.14 --version
cd D:\Projects\ai-healthcare-voice-agent\local-ai
py -3.14 -m venv piper-venv
.\piper-venv\Scripts\python.exe -m pip install --upgrade pip
.\piper-venv\Scripts\python.exe -m pip install "piper-tts[http]"
New-Item -ItemType Directory -Force piper-voices | Out-Null
cd piper-voices
..\piper-venv\Scripts\python.exe -m piper_tts.download_voices en_US-lessac-medium
Get-ChildItem   # en_US-lessac-medium.onnx (≈ 63 MB) + .onnx.json
```

- If a command says `No module named piper_tts`, use `piper` instead of `piper_tts` in that
  command (older releases used that name).
- If `pip install` fails on 3.14, use Python 3.12 instead:
  `winget install -e --id Python.Python.3.12`, then `py -3.12` in the lines above. The research
  shows that every wheel exists for both.

Start the server (a third window; it stays open):

```powershell
cd D:\Projects\ai-healthcare-voice-agent\local-ai
.\piper-venv\Scripts\python.exe -m piper_tts.http_server -m en_US-lessac-medium --data-dir piper-voices --host 127.0.0.1 --port 5150
```

Check it from the first window:

```powershell
cd D:\Projects\ai-healthcare-voice-agent\local-ai
Measure-Command { Invoke-WebRequest -Uri http://127.0.0.1:5150/synthesize -Method Post -ContentType "application/json" -Body '{"text":"Thank you for calling the clinic. How can I help you today?"}' -OutFile piper-test.wav } | Select-Object TotalMilliseconds
Start-Process piper-test.wav
```

- **Pass:** you hear the sentence in a clear voice.
- Note the milliseconds.

#### 4. RAM with everything loaded

With whisper-server (small model) and Piper still running, run
`ollama run qwen3:4b-instruct "Say hello."` once more. Then open Task Manager → **Memory**, and
note **In use**, plus the memory of `ollama`, `whisper-server` and `python` on the Details tab.
SQL Server stays as it is.

#### 5. Report back (plain text in the chat, no secrets involved)

1. `ollama --version` and the `ollama ps` line (SIZE);
2. the time of the second `ollama run` answer (roughly);
3. whisper: the `text` it returned, and the milliseconds for base and for small;
4. Piper: did it sound right, and the milliseconds;
5. the RAM figures from step 4;
6. which Python version you ended up with, and anything that failed (the exact error text).

Then say **continue**. Step 5.7 builds `STT_PROVIDER=local` on whisper-server and measures its
latency on your machine.

You can stop the servers when you are not working on the project. Close their windows, or quit
Ollama from the tray. Nothing starts automatically except Ollama's tray app. To turn that off:
Settings → Apps → Startup → Ollama.

## Deferred (needs paid accounts → `docs/ROADMAP.md` Phase 9)

You decided on 2026-12-08 to subscribe to Twilio and the other paid providers later. Everything
below is kept, unchanged, so that Phase 9 can run all live tests in one session.

### Phase 4.6: browser test calls (option C): an API Key and a TwiML App (→ Phase 9.2)

The code is built and tested without Twilio (`docs/phase-04/step-4.6.md`). To make a real call from
the browser you create two things in the Twilio Console and put three values in `.env`. It reuses
everything from 4.0/4.5 below: the upgraded account, ngrok and `PUBLIC_BASE_URL`. **No phone number
is needed for these calls**, and none of your phone numbers is involved.

**Price:** a browser call is billed as a Twilio *Voice SDK / client* call, not as a phone call.
Check the current rate yourself on <https://www.twilio.com/en-us/voice/pricing/us> (the client /
SDK row) before you start. None is written here on purpose.

#### 1. A Standard API Key (signs the browser's access tokens)

1. Twilio Console → **Account** (top right) → **API keys & tokens** → **Create API key**.
2. Friendly name: e.g. `voice-agent-dev-browser-calls`. Region: leave **United States (US1)**.
   Key type: **Standard** (not Main, not Restricted).
3. Twilio shows the key's **SID** (`SK…`) and its **Secret** **once**. Put both straight into
   `voice-service/.env` (step 3). Do not paste them anywhere else. If you lose the secret, delete
   the key and create a new one.

#### 2. A TwiML App (where a browser call goes)

1. Twilio Console → **Phone Numbers → Manage → TwiML apps** (or type "TwiML Apps" in the Console
   search) → **Create new TwiML App**.
2. Friendly name: e.g. `voice-agent-dev`.
3. **Voice Configuration**:

   | Field | Value |
   |---|---|
   | Request URL | `https://<your ngrok dev domain>/api/v1/telephony/twilio/voice`, **HTTP POST** |
   | Status Callback URL | `https://<your ngrok dev domain>/api/v1/telephony/twilio/status` (POST) |

   These are the SAME two URLs as your phone number in 4.5: a browser call follows exactly the
   path of a phone call (signed webhook → `<Connect><Stream>` → Media Stream).
4. Save, then copy the app's **SID** (`AP…`).

#### 3. `.env` keys in voice-service (names only: you type the values)

| Key | Value |
|---|---|
| `TWILIO_API_KEY_SID` | the API key's SID (`SK…`, step 1) |
| `TWILIO_API_KEY_SECRET` | the API key's secret (step 1; a secret, never printed) |
| `TWILIO_TWIML_APP_SID` | the TwiML App's SID (`AP…`, step 2) |

Set all three or none. They work only together with `TWILIO_ACCOUNT_SID` + `TWILIO_AUTH_TOKEN`
(already in your `.env` from 4.5); otherwise the server refuses to start and says which one is
wrong. Restart `npm run dev`: the startup config log shows `browserTestCalls: "configured"`.

#### 4. Try it

1. Terminal 1: `cd voice-service; npm run dev`. Terminal 2: `ngrok http 3000` (Twilio must reach
   the webhook). Terminal 3: `cd dashboard; npm run dev`.
2. Plug in a **headset** (through laptop speakers the agent would later hear itself).
3. <http://localhost:5173> → **Receptionist** → **Calls** → **Test call** → **Start call**. Allow
   the microphone when the browser asks. Use the dashboard on `localhost` (the browser allows the
   microphone there; the ngrok host serves no dashboard: tunnel guard).
4. Expected:
   - the dialog says *Calling the voice agent…*, then *Connected. Speak now.* with a timer;
   - **Live calls** shows a row **Browser test call** / *No patient (test call)*, *In progress*;
   - you hear silence (the voice agent arrives in Phase 5/6). Try **Mute**, then **Hang up**;
   - the call moves to **History** as *Completed*; its detail page shows the audio seconds received;
   - the voice-service log shows `Browser test call token issued` with a `test_…` identity
     (never your user ID or the token), and the call with `client:***`.
5. Stop ngrok.

If the dialog says *Twilio refused the access token*: the key's region is not US1, the secret was
copied wrongly, or the App SID belongs to another account. *Could not use your microphone*: allow
it in the browser's site settings (the padlock/site icon next to the address).

**Never paste the SIDs, the secret, the token or phone numbers into chat.**

### Phase 4.0 + 4.5: Twilio + ngrok, then one real test call (→ Phase 9.1; not yet run)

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
| Also needed | the bought number | the bought number; Console → **Voice → Settings → Geo permissions**: allow **Bangladesh** (I could not confirm the default: check it) | an API key + secret and a **TwiML App** whose Voice URL is our `/voice` webhook (the token endpoint and the dashboard button are built in 4.6: see "Phase 4.6" above) |
| What it tests | the real path: a caller dials the clinic (`Direction=inbound`) | the same webhook + Media Stream, but `Direction=outbound-api` and `From` = the Twilio number (caller lookup shows "Not a known number") | the same webhook + stream, `From=client:<name>` |
| Notes | international routes sometimes drop or change the caller ID | no international call from your phone | built in 4.6; the default for Phases 5–7 |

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

**Report back** (in the Phase 9 session) with which option you used and anything unexpected, such
as a 401/403 in the voice-service log or the trial sentence. **Never paste the SID, token or full
phone numbers into chat.**

## Done

- Week 2 Day 1: enabled TCP/IP on port 1433 for SQL Server Express, and added the `DB_*` settings to `.env`.
- Roadmap start: `DB_HOST=localhost` in `.env`. A host must not contain `\INSTANCE`; the port selects the instance.
