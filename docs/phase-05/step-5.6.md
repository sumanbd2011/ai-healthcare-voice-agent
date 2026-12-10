# Phase 5.6: Local AI Installs (LLM, Speech-to-Text, Text-to-Speech)

From this step on, the voice agent has free, local versions of its three AI parts, next to the
simulated ones:

- an LLM through **Ollama**;
- speech-to-text through **whisper.cpp**;
- text-to-speech through **Piper**.

They run on the developer's own laptop: no account, no key, no cost. This step was a
**[USER ACTION]**: the user installed them, and then everything was measured on the real machine.
No voice-service code changed. Steps 5.7 (local STT), 6.x (LLM) and 7.x (TTS) build the adapters.

## What is installed, and where

```mermaid
flowchart LR
  subgraph laptop["The laptop (127.0.0.1 only)"]
    VS["voice-service<br/>(port 3000)"]
    O["Ollama<br/>qwen3:4b-instruct<br/>port 11434"]
    W["whisper-server<br/>ggml-base.en-q5_1<br/>port 8178"]
    P["Piper http_server<br/>en_US-lessac-medium<br/>port 5150"]
  end
  VS -- "5.7: utterance WAV (16 kHz)" --> W
  VS -- "6.x: chat + tools" --> O
  VS -- "7.x: text → WAV (22.05 kHz)" --> P
```

- Everything lives in `D:\Projects\ai-healthcare-voice-agent\local-ai`, **outside both git repos**.
  Model files are hundreds of megabytes and never go near a commit.
- Ollama keeps its models in its own folder (`C:\Users\<you>\.ollama\models`).
- The three servers listen on **127.0.0.1** only: nothing is reachable from the network.

| Part | Installed | Version |
|---|---|---|
| LLM runtime | Ollama | 0.40.21 |
| LLM model | `qwen3:4b-instruct` (Qwen3-4B-Instruct-2507, Q4_K_M, Apache 2.0) | digest `0edcdef34593` |
| STT runtime | whisper.cpp `whisper-server.exe` (prebuilt Windows build `b5907`) | AVX-512 CPU backend picked automatically |
| STT models | `ggml-base.en-q5_1.bin` (57 MB), `ggml-small.en-q5_1.bin` (181 MB), Silero VAD `ggml-silero-v6.2.0.bin` | |
| Python | 3.14.10 (in a virtual environment `piper-venv`) | |
| TTS | `piper-tts[http]` 1.9.0 + voice `en_US-lessac-medium` (22 050 Hz) | |

## Measured on this machine

Machine: Intel Core i7-1165G7 (4 cores, 8 threads), 24 GB RAM, no GPU, Windows "Balanced" power
plan, on mains power. Measured on 2026-12-10; each figure is several runs after a warm-up.

### Speech-to-text (whisper-server, 4 threads)

Test audio: a 5.0 s sentence spoken by the Windows voice ("Hello, I would like to book an
appointment with a doctor on Thursday morning."), 16 kHz.

| Model | Encoder window | Time per request | Text | Memory |
|---|---|---|---|---|
| base.en q5_1 | 30 s (default) | ≈ 2.2 s | exact | ≈ 170 MB |
| base.en q5_1 | **≈ 10 s (`-ac 512`)** | **≈ 0.78 s** | exact | ≈ 170 MB |
| base.en q5_1 | ≈ 15 s (`-ac 768`) | ≈ 1.1 s | exact | |
| small.en q5_1 | 30 s (default) | ≈ 8.7 s | exact | ≈ 360 MB (860 MB private) |
| small.en q5_1 | ≈ 10 s (`-ac 512`) | ≈ 2.8 s | exact | |

### Text-to-speech (Piper)

- "Thank you for calling the clinic. How can I help you today?" → 3.0 s of audio in **0.7–1.4 s**.
- The server starts in about 1 s; it uses about 420 MB (private memory).
- Intelligibility check: whisper (small) transcribed Piper's output **word for word**.

### LLM (Ollama, `/api/chat`, context 4096)

A short receptionist prompt (49 tokens) and a one-sentence reply:

| | Cold prompt | Warm prompt (same prefix) | Reply |
|---|---|---|---|
| Speed | ≈ 22 tokens/s | ≈ 240 tokens/s | **≈ 5 tokens/s** |
| Example | 49 tokens in 2.2 s | 49 tokens in 0.2 s | 25–29 tokens in 5.3–5.6 s |

- Model in memory (`ollama ps`): **3.2 GB** (the research estimated 3.1 GB), 100 % CPU.
- Answer quality was fine: "Hi! Yes, we do have doctor appointments available on Thursday morning.
  Let me check the schedule for you…"

### Memory with everything loaded

Ollama 3.2 GB + whisper small 0.86 GB + Piper 0.42 GB ≈ **4.5 GB**, inside the 8 GB budget (with
whisper base instead of small: ≈ 3.8 GB). The whole laptop was at 19.9 of 23.8 GB in use, with VS
Code, browsers and SQL Server running, so the budget matters.

## What the numbers mean for a phone turn

A turn is: the caller stops talking → we notice the silence → speech-to-text → the LLM's first
sentence → text-to-speech of that sentence → the caller hears it.

```mermaid
gantt
  title One turn, local providers (estimate from the measurements, milliseconds)
  dateFormat x
  axisFormat %L
  section Caller
  silence detection (endpointing) :a, 0, 500
  section voice-service
  STT whisper base, 10 s window   :b, after a, 780
  LLM first ~10 tokens (warm)     :c, after b, 2200
  TTS first sentence              :d, after c, 700
```

- That is about **4 s** from the end of the caller's words to the first word of the reply.
  The project's real-time target (p50 < 1.5 s, ROADMAP 7.5) is **not reachable with local CPU
  models on this laptop**, and we say so instead of bending the pipeline around it. The paid
  streaming providers are measured in Phase 9.
- The slowest part is the LLM's **generation** (≈ 5 tokens/s). Two things help, and the later
  steps use both:
  - **stream** the reply and speak the first sentence while the rest is still being generated;
  - keep the system prompt and tool definitions **identical** at the start of every request, so
    Ollama can reuse its cache. Cold, a 1000-token prompt would cost ≈ 45 s at 22 tokens/s; warm
    it costs a few seconds.
- whisper must not run on the default 30 s window: a phone utterance is a few seconds, and the
  window is what costs the time. Step 5.7 cuts utterances at about 10 s (VAD maximum length) so a
  10 s window always fits.

## Decisions confirmed

- **D10** (LLM): `qwen3:4b-instruct` stays. Quality was fine; speed is CPU-bound, and the 8B model
  already on this machine (`qwen3:8b`, 5.2 GB) would be slower still and break the memory budget.
- **D15** (STT): whisper.cpp, **`base.en` with a ≈ 10 s window** (`-ac 512`) is the default for
  5.7: 0.78 s and exact on the test sentence. `small.en` stays for an accuracy comparison on
  telephone (8 kHz) audio in 5.7.
- **D16** (TTS voice): `en_US-lessac-medium`, development only (research-only training data).

## Found while measuring

- **Wrong folder.** The first install ran inside the `voice-service` repo (step 0 was skipped), so
  330 MB of models showed up as untracked files. They were moved to `local-ai`. A Python
  virtual environment survives such a move when it is started as `python.exe -m …`, but the `.exe`
  launchers in `Scripts\` (such as `pip.exe`) keep the old path: use `python.exe -m pip`.
- **Two servers on one port.** While the user's own whisper-server (small) was running on 8178,
  a second whisper-server could still start on 8178. Windows allowed both to listen, and every
  request went to the first one. The symptom: "base" and "small" took the same time, and the
  server we had started used almost no CPU. A client cannot see this from inside a request, so
  the rule is one server per port: check who owns the port before starting one (command below).
- **curl's timing is not the server's timing.** Measuring with `-w '%{time_starttransfer}'` and
  the server's CPU time is what separated "waiting" from "working".

## Try it (Windows, PowerShell)

Start the servers (one window each), then talk to them:

```powershell
cd D:\Projects\ai-healthcare-voice-agent\local-ai
.\whisper\Release\whisper-server.exe -m whisper-models\ggml-base.en-q5_1.bin --host 127.0.0.1 --port 8178 -l en -t 4 -ac 512
```

```powershell
cd D:\Projects\ai-healthcare-voice-agent\local-ai
.\piper-venv\Scripts\python.exe -m piper_tts.http_server -m en_US-lessac-medium --data-dir piper-voices --host 127.0.0.1 --port 5150
```

```powershell
cd D:\Projects\ai-healthcare-voice-agent\local-ai
curl.exe -s http://127.0.0.1:8178/inference -F file=@hello-16k.wav -F response_format=json
Invoke-WebRequest -Uri http://127.0.0.1:5150/synthesize -Method Post -ContentType "application/json" -Body '{"text":"Your appointment is on Thursday at ten thirty."}' -OutFile reply.wav; Start-Process reply.wav
ollama run qwen3:4b-instruct "Reply in one short sentence: what does a clinic receptionist do?"
ollama ps
```

To check that nothing else holds a port before you start a server:

```powershell
Get-NetTCPConnection -State Listen | Where-Object LocalPort -in 8178, 5150, 11434 | Select-Object LocalPort, OwningProcess
```

## Interview questions

1. **Why run the local models as separate HTTP servers instead of loading them inside Node?**
   Each model has its own native runtime (llama.cpp, whisper.cpp, onnxruntime). Native add-ons
   for Node would tie us to specific Node versions and compilers, and a crash in native code would
   take down the whole call service. A local HTTP server keeps the model in its own process: it
   can crash, restart or be swapped for a paid API without touching voice-service, and the same
   adapter interface covers all three.

2. **Whisper took 2.2 s for 5 s of audio, then 0.78 s after one flag. What changed?**
   Whisper's encoder always processes a 30 s window; shorter audio is padded with silence, and the
   encoder's cost grows with the window. `audio_ctx` (`-ac`) shrinks the window: 512 of the 1500
   positions ≈ 10 s, about a third of the work. The catch: speech longer than the window is cut
   off, so the pipeline must cap each utterance below that length.

3. **The LLM reads a prompt at 240 tokens/s but writes at 5 tokens/s. Why the difference, and what does it mean for design?**
   Reading the prompt is one big parallel matrix computation over all tokens. Writing is one token
   at a time, and each token needs the whole model's weights from memory, so memory bandwidth limits
   it. For a voice agent this means: keep replies short, stream them, and start speaking after the
   first sentence. The prompt side is cheap only when it is cached. A stable prefix (system prompt +
   tools) lets Ollama reuse its cache across turns.

4. **How would you notice that two servers are listening on the same port?**
   The numbers looked wrong: two different models took the same time, and the process we started
   used almost no CPU. On Windows, a second listener can bind a port that is already in use, so
   "the port is open" proves nothing about *which* process answers. Check the owning process
   (`Get-NetTCPConnection`), and have the client verify what it talks to (the model name or
   version the server reports) before trusting a measurement.

5. **Why are these models allowed on a healthcare project when their outputs are PHI?**
   They run on 127.0.0.1, so audio and transcripts never leave the machine. That is the strongest
   privacy position of the three provider kinds. What still matters: the servers must not be
   exposed on the network, nothing may log transcript text, and licences matter. The Piper voice
   used here is licensed for research only, so it may not be used in a real deployment (D16).

## বাংলা সারসংক্ষেপ

এই ধাপে ল্যাপটপে তিনটি বিনামূল্যের AI সার্ভার বসানো হয়েছে:
- **Ollama** (LLM, `qwen3:4b-instruct`);
- **whisper.cpp** (কথা থেকে লেখা);
- **Piper** (লেখা থেকে কথা)।

সব ফাইল `local-ai` ফোল্ডারে আছে, git repo-র বাইরে। সার্ভারগুলো শুধু এই কম্পিউটার থেকে
(127.0.0.1) ব্যবহার করা যায়।

**মাপা ফলাফল:**
- whisper base, ১০ সেকেন্ডের window-তে: ৫ সেকেন্ডের বাক্য প্রায় ০.৭৮ সেকেন্ডে, নির্ভুলভাবে।
- Piper: ৩ সেকেন্ডের কথা ০.৭ থেকে ১.৪ সেকেন্ডে।
- LLM: উত্তর লেখে প্রতি সেকেন্ডে প্রায় ৫টি token, তাই এটিই সবচেয়ে ধীর অংশ।
- সব মিলিয়ে মেমরি প্রায় ৪.৫ GB, ৮ GB সীমার মধ্যে।

**এর মানে:** কলার কথা শেষ করার পর উত্তর শুরু হতে প্রায় ৪ সেকেন্ড লাগবে। লক্ষ্য ছিল ১.৫ সেকেন্ড,
যা এই CPU-তে সম্ভব নয়; এটা সৎভাবে লিখে রাখা হলো। Paid provider-দের সময় Phase 9-এ মাপা হবে।

পরের ধাপ (5.7): voice-service-এ `STT_PROVIDER=local`, যা whisper-server ব্যবহার করবে।

## Appendix: the install steps (as given to the user)

These are the exact steps from `docs/USER-ACTIONS.md`, kept here for a reinstall or a second
machine. Run every block from the `local-ai` folder: the prompt should end in `local-ai>`.

### 0. Make the folder (PowerShell)

```powershell
New-Item -ItemType Directory -Force D:\Projects\ai-healthcare-voice-agent\local-ai | Out-Null
cd D:\Projects\ai-healthcare-voice-agent\local-ai
Get-PSDrive C, D | Select-Object Name, @{n="FreeGB";e={[math]::Round($_.Free/1GB,1)}}   # want ≥ 10 GB free
```

If drive C has less than ~6 GB free, you can keep Ollama's models on D instead. Run this
**before** step 1, then sign out and back in:
`[Environment]::SetEnvironmentVariable("OLLAMA_MODELS", "D:\ollama-models", "User")`

### 1. Ollama + the LLM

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

### 2. whisper.cpp (speech-to-text)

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

### 3. Python + Piper (text-to-speech)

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

### 4. RAM with everything loaded

With whisper-server (small model) and Piper still running, run
`ollama run qwen3:4b-instruct "Say hello."` once more. Then open Task Manager → **Memory**, and
note **In use**, plus the memory of `ollama`, `whisper-server` and `python` on the Details tab.
SQL Server stays as it is.

You can stop the servers when you are not working on the project. Close their windows, or quit
Ollama from the tray. Nothing starts automatically except Ollama's tray app. To turn that off:
Settings → Apps → Startup → Ollama.
