# Local providers research: LLM (Ollama), STT, TTS on Windows 11, CPU only

Target machine: Windows 11, 24 GB RAM, no GPU, SQL Server already using 4 GB. Budget: all local models together under ~8 GB RAM. Use case: real-time phone agent (8 kHz μ-law, short turns), English first.

Pages were fetched on 2026-12-08. Every number below comes from the cited page. Anything marked **ESTIMATE** is my own arithmetic, and the inputs are cited. Anything a page did not state is marked "not stated (checked <URL>)".

---

## 1. Ollama on Windows

### Install
| Fact | Value | Source |
|---|---|---|
| winget package id | `Ollama.Ollama` (manifest `PackageIdentifier: Ollama.Ollama`, `PackageVersion: 0.40.21`, `InstallerType: inno`, `Scope: user`) | https://raw.githubusercontent.com/microsoft/winget-pkgs/master/manifests/o/Ollama/Ollama/0.40.21/Ollama.Ollama.installer.yaml |
| winget command | `winget install --id Ollama.Ollama -e` (built from the id above) | same |
| Latest release | `v0.40.21`, published 2026-12-04T03:20:31Z | https://api.github.com/repos/ollama/ollama/releases/latest |
| Installer URL | https://github.com/ollama/ollama/releases/download/v0.40.21/OllamaSetup.exe | same |
| Installer size | `OllamaSetup.exe` = 2,027,628,024 bytes (≈1.89 GiB; it includes GPU libraries) | same |
| Standalone zip | `ollama-windows-amd64.zip` = 1,742,541,101 bytes (≈1.62 GiB). The docs say it "contains the CLI and NVIDIA GPU libraries" and is meant for embedding or for running `ollama serve` as a service (e.g. via NSSM) | same + https://docs.ollama.com/windows |
| Disk space | The binary install needs at least 4 GB of free space (models not included) | https://docs.ollama.com/windows |
| OS requirement | Windows 10 22H2 or later | https://docs.ollama.com/windows |
| Model storage | `C:\Users\%username%\.ollama\models` by default. Set `OLLAMA_MODELS` to change it (a user environment variable), then quit the tray app and start it again | https://docs.ollama.com/faq, https://docs.ollama.com/windows |
| API endpoint | `http://localhost:11434/api`. Binds to `127.0.0.1:11434` by default; change it with `OLLAMA_HOST` | https://docs.ollama.com/faq |

### Tool calling and streaming
- `/api/chat` accepts a `tools` array (`type: "function"`, with name, description and JSON-Schema parameters).
- The docs have a section called "Tool calling with streaming": it uses `stream: true` together with `tools`. You collect the `thinking`, `content` and `tool_calls` chunks, then send them back with the tool results in the next request. Source: https://docs.ollama.com/capabilities/tool-calling
- Thinking models: send `"think": false` to get no thinking output. "Models that cannot disable thinking use their lowest supported level instead." Source: https://docs.ollama.com/capabilities/thinking

### Memory-related settings (from https://docs.ollama.com/faq)
- The default context window is **4096** tokens. Change it with `OLLAMA_CONTEXT_LENGTH`, or per request with `options.num_ctx`.
- Parallel requests multiply the effective context: "a 2K context with 4 parallel requests becomes 8K", which needs more memory. `OLLAMA_NUM_PARALLEL` defaults to 1 on non-MLX backends.
- Keep-alive: models stay loaded for **5 minutes** by default. Change it with `OLLAMA_KEEP_ALIVE`, or per request with `keep_alive` (`"24h"`, a number of seconds, a negative value = keep loaded, `0` = unload right away). For a phone agent, keep the model loaded (e.g. `-1`) so the first turn of a call is not slowed by a model load.
- `OLLAMA_MAX_LOADED_MODELS` defaults to 3 for CPU inference.
- `OLLAMA_KV_CACHE_TYPE` defaults to `f16`. `q8_0` is "about half the memory of f16", `q4_0` about a quarter. It applies when Flash Attention is on (`OLLAMA_FLASH_ATTENTION=1` forces it on).
- Ollama gives no RAM formula (checked https://docs.ollama.com/faq).

### Candidate models (Ollama library)
All of these tags have the **tools** badge on the library page. Sizes are the download sizes the library shows.

| Tag | Params | Quant (default tag) | Download | Context (library) | License | Source |
|---|---|---|---|---|---|---|
| `qwen2.5:3b` | 3.09B | Q4_K_M | 1.9 GB | 32K (tag list); the readme says up to 128K | **Qwen Research License** (3B and 72B only; the other sizes are Apache 2.0) | https://ollama.com/library/qwen2.5:3b, https://ollama.com/library/qwen2.5 |
| `llama3.2:3b` (= `latest`) | 3.21B | Q4_K_M | 2.0 GB | 128K | Llama 3.2 Community License | https://ollama.com/library/llama3.2:3b, https://ollama.com/library/llama3.2 |
| `qwen3:4b-instruct` (= `qwen3:4b-instruct-2507-q4_K_M`, digest `0edcdef34593`, non-thinking 2507 Instruct) | 4.02B | Q4_K_M | 2.5 GB | 256K | Apache 2.0 | https://ollama.com/library/qwen3:4b-instruct, https://ollama.com/library/qwen3/tags |
| `qwen3:4b` (= `qwen3:4b-thinking-2507-q4_K_M`, digest `359d7dd4bcda`, a **thinking** model) | 4.02B | Q4_K_M | 2.5 GB | 256K | Apache 2.0 | https://ollama.com/library/qwen3:4b, https://ollama.com/library/qwen3/tags |
| `phi4-mini` / `phi4-mini:3.8b` | 3.84B | Q4_K_M | 2.5 GB | 128K | MIT | https://ollama.com/library/phi4-mini:3.8b (needs Ollama ≥ 0.5.13, https://ollama.com/library/phi4-mini) |
| `granite3.3:2b` | 2.53B | Q4_K_M | 1.5 GB | 128K | Apache 2.0 | https://ollama.com/library/granite3.3:2b |
| `granite3.3:8b` (= `latest`) | not stated | not stated | 4.9 GB | 128K | Apache 2.0 | https://ollama.com/library/granite3.3 |
| `granite4:3b` (= `granite4:micro`; also a hybrid Mamba-2 `granite4:3b-h`) | 3.4B | Q4_K_M | 2.1 GB | 128K | Apache 2.0 | https://ollama.com/library/granite4:3b, https://ollama.com/library/granite4 |
| `qwen3.5:4b` (also has vision + thinking) | 4.21B + a 334M vision projector | Q4_K_M (projector BF16) | 3.3 GB (2.6 GB model + 676 MB projector) | 256K | Apache 2.0 | https://ollama.com/library/qwen3.5:4b |
| `bonsai-2:4b` (Prism ML, ternary weights; vision, tools, thinking) | 4b (tag) | not stated | 1.6 GB | 256K | Apache 2.0 | https://ollama.com/library/bonsai-2 (new and unproven; I found no tool-calling benchmark for it) |

Other tools-badge models on https://ollama.com/search?c=tools are all larger or smaller (e.g. `lfm3` 1.7b, `qwen4` 35b-a3b = 36 GB). None of them fits better.

**7–8B comparison options (quality reference only):**
| Tag | Params | Quant | Download | Context | Source |
|---|---|---|---|---|---|
| `llama3.1:8b` | 8.03B | Q4_K_M | 4.9 GB | 128K | https://ollama.com/library/llama3.1:8b |
| `qwen3:8b` (= `latest`; thinking + tools) | not checked on the tag page | `qwen3:8b-q4_K_M` is also 5.2 GB | 5.2 GB | 40K | https://ollama.com/library/qwen3/tags |
| `qwen2.5:7b` (= `latest`) | not checked | not checked | 4.7 GB | 32K | https://ollama.com/library/qwen2.5 |

### Tool-calling reliability evidence
**Berkeley Function Calling Leaderboard (BFCL V4).** The page says it was last updated 2026-04-12 (https://gorilla.cs.berkeley.edu/leaderboard.html). The numbers below come from https://gorilla.cs.berkeley.edu/data_overall.csv. These are full-precision models, not Ollama's Q4 builds.

| Model (BFCL name) | Rank | Overall | Non-Live AST | Live Acc | Live Simple AST | Multi-Turn | Irrelevance detection |
|---|---|---|---|---|---|---|---|
| Qwen3-8B (FC) | 39 | 42.57% | 87.58% | 80.53% | 84.50% | 41.75% | 79.07% |
| Qwen3-4B-Instruct-2507 (FC) | 54 | 35.68% | 87.88% | 76.39% | 79.07% | 22.12% | 84.93% |
| Llama-3.1-8B-Instruct (Prompt) | 85 | 25.83% | 84.00% | 70.76% | 72.87% | 11.12% | 42.70% |
| Llama-3.2-3B-Instruct (FC) | 98 | 21.95% | 82.67% | 58.33% | 65.12% | 4.00% | 52.06% |
| Granite-3.2-8B-Instruct (FC) | 83 | 26.87% | 79.77% | 60.33% | 60.47% | 7.38% | 80.53% |

- Not in the CSV: Phi-4-mini, Qwen2.5-3B, Qwen2.5-7B, the small Qwen3.5 models and Granite-4 micro. Only `Granite-4.0-350m` (18.98%) is listed.
- Meta's own model card (older BFCL V2, bf16): Llama 3.2 3B 67.0, Llama 3.1 8B 67.1, Llama 3.2 1B 25.7. Source: https://github.com/meta-llama/llama-models/blob/main/models/llama3_2/MODEL_CARD.md
- Phi-4-mini model card: lists BFCL as an evaluation dataset but **reports no score**. Its red-team notes say the model "could sometimes hallucinate function names or URL's". Source: https://huggingface.co/microsoft/Phi-4-mini-instruct

### RAM when loaded: **ESTIMATE**
Ollama does not publish this. Rule of thumb: resident RAM ≈ model file size + KV cache + a small compute buffer. Below is the f16 KV cache, computed as 2 (K and V) × layers × KV heads × head_dim × 2 bytes per token, from the Hugging Face config.json files.

| Model | Layers / KV heads / head_dim | KV per token | KV @ 4096 ctx | KV @ 8192 ctx | File + KV @ 4096 (**ESTIMATE**) |
|---|---|---|---|---|---|
| qwen2.5:3b | 36 / 2 / 128 (128 derived from 2048/16) ([config](https://huggingface.co/Qwen/Qwen2.5-3B-Instruct/raw/main/config.json)) | 36 KiB | 144 MiB | 288 MiB | ≈ 2.1 GB |
| qwen3:4b-instruct | 36 / 8 / 128 ([config](https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507/raw/main/config.json)) | 144 KiB | 576 MiB | 1152 MiB | ≈ 3.1 GB |
| llama3.2:3b | 28 / 8 / 128 ([config](https://huggingface.co/unsloth/Llama-3.2-3B-Instruct/raw/main/config.json)) | 112 KiB | 448 MiB | 896 MiB | ≈ 2.5 GB |
| phi4-mini | 32 / 8 / 128 (128 derived from 3072/24) ([config](https://huggingface.co/microsoft/Phi-4-mini-instruct/raw/main/config.json)) | 128 KiB | 512 MiB | 1024 MiB | ≈ 3.0 GB |

To check on the real machine, run `ollama ps` after a request. Keep `num_ctx` at 4096 and `OLLAMA_NUM_PARALLEL=1`; `OLLAMA_KV_CACHE_TYPE=q8_0` roughly halves the KV part.

---

## 2. Speech-to-text, CPU only

### faster-whisper (SYSTRAN)
| Fact | Value | Source |
|---|---|---|
| Latest | 1.2.1 (wheel uploaded 2025-10-31) | https://pypi.org/pypi/faster-whisper/json |
| Python | `>=3.9` (README: "Python 3.9 or greater") | same + https://github.com/SYSTRAN/faster-whisper |
| Install | `pip install faster-whisper` | https://github.com/SYSTRAN/faster-whisper |
| Dependencies | `ctranslate2>=4.0,<5`, `huggingface-hub>=0.21`, `tokenizers>=0.13,<1`, `onnxruntime>=1.14,<2` (used for Silero VAD), `av>=11` (PyAV bundles FFmpeg, so no separate FFmpeg install), `tqdm` | https://pypi.org/pypi/faster-whisper/json |
| CPU int8 | `WhisperModel(model_size, device="cpu", compute_type="int8")` | README |
| VAD | Built-in Silero VAD (`vad_filter=True`). The default only removes silence longer than 2 s; tune it with `vad_parameters=dict(min_silence_duration_ms=500)` | README |
| Streaming | The core library has none. The README points to third-party projects (Whisper-Streaming, WhisperLive, speaches) | https://raw.githubusercontent.com/SYSTRAN/faster-whisper/master/README.md |
| Input | Path, file-like object or waveform. `decode_audio` resamples to 16000 Hz mono by default. A numpy array must already be 16 kHz (`detect_language` docstring: "must be a 1D float array sampled at 16khz") | https://raw.githubusercontent.com/SYSTRAN/faster-whisper/master/faster_whisper/audio.py, .../transcribe.py |
| Windows notes | CPU needs nothing extra. The NVIDIA cuBLAS/cuDNN DLLs (Purfview's whisper-standalone-win archive) are needed for GPU only | README |

**Windows wheels (Python versions).** All of these are `win_amd64`:
- `ctranslate2` 4.9.2: cp39, cp310, cp311, cp312, cp313, cp314 (+ cp314t), cp315 (+ cp315t); uploaded 2026-12-04. https://pypi.org/pypi/ctranslate2/4.9.2/json
- `onnxruntime` 1.32.0: cp311, cp312, cp313, cp314 (requires_python `>=3.11`). https://pypi.org/pypi/onnxruntime/1.32.0/json
- `av` 19.0.2: `cp312-abi3` (works on 3.12 and later) + cp314t (requires_python `>=3.12`). https://pypi.org/pypi/av/19.0.2/json
- `tokenizers` 0.23.3: `cp310-abi3` + cp314t. https://pypi.org/pypi/tokenizers/0.23.3/json
- Result: **Python 3.12–3.14 gets the newest wheels of every dependency.**

**Models.** These are CTranslate2 conversions; the weights are stored in **FP16** ("Note that the model weights are saved in FP16"), and `compute_type="int8"` quantizes them at load time.

| Repo | model.bin (bytes) | Source |
|---|---|---|
| Systran/faster-whisper-base.en | 145,216,508 (≈138 MiB) | https://huggingface.co/api/models/Systran/faster-whisper-base.en/tree/main |
| Systran/faster-whisper-base | 145,217,532 (≈138 MiB) | https://huggingface.co/api/models/Systran/faster-whisper-base/tree/main |
| Systran/faster-whisper-small.en | 483,545,366 (≈461 MiB) | https://huggingface.co/api/models/Systran/faster-whisper-small.en/tree/main |
| Systran/faster-whisper-small | 483,546,902 (≈461 MiB) | https://huggingface.co/api/models/Systran/faster-whisper-small/tree/main |

Each repo also holds tokenizer.json (≈2.1–2.2 MB) and vocabulary.txt (≈0.4 MB). FP16 note: https://huggingface.co/Systran/faster-whisper-base.en

**README CPU benchmark.** Section "Small model on CPU": 13 minutes of audio, Intel Core i7-12700K, 8 threads, beam size 5, faster-whisper v1.1.0, whisper.cpp v1.7.2.

| Implementation | Precision | Time | RAM |
|---|---|---|---|
| openai/whisper | fp32 | 6m58s | 2335 MB |
| whisper.cpp | fp32 | 2m05s | 1049 MB |
| whisper.cpp (OpenVINO) | fp32 | 1m45s | 1642 MB |
| faster-whisper | fp32 | 2m37s | 2257 MB |
| faster-whisper (batch_size=8) | fp32 | 1m06s | 4230 MB |
| faster-whisper | **int8** | **1m42s** | **1477 MB** |
| faster-whisper (batch_size=8) | int8 | 51s | 3608 MB |

The README has no benchmark for base or base.en: not stated (checked https://github.com/SYSTRAN/faster-whisper).

### whisper.cpp (ggml-org)
| Fact | Value | Source |
|---|---|---|
| Latest tagged release | `v1.9.6`, 2026-11-23. This release has **no binary assets** (source only) | https://api.github.com/repos/ggml-org/whisper.cpp/releases/latest |
| Prebuilt Windows binaries | Published on the `bNNNN` build releases, which are marked **prerelease**. Newest: `b5907` (2026-11-20). `whisper-bin-x64.zip` = 9,168,428 bytes; `whisper-blas-bin-x64.zip` = 21,955,392 bytes; also `whisper-bin-Win32.zip`, `whisper-bin-win-cuda-12.4.0-x64.zip` (735 MB) and others | https://api.github.com/repos/ggml-org/whisper.cpp/releases?per_page=6, https://api.github.com/repos/ggml-org/whisper.cpp/releases/tags/b5907 |
| What is in the x64 zip | The release workflow zips the whole `build/bin/Release` folder (CMake `-DBUILD_SHARED_LIBS=ON -DWHISPER_SDL2=ON -DGGML_BACKEND_DL=ON -DGGML_CPU_ALL_VARIANTS=ON`). `WHISPER_BUILD_SERVER` defaults to ON in a top-level build, so `whisper-server.exe` **should** be inside. This is an inference: the asset list does not name its contents | https://raw.githubusercontent.com/ggml-org/whisper.cpp/master/.github/workflows/release.yml, https://raw.githubusercontent.com/ggml-org/whisper.cpp/master/CMakeLists.txt |
| HTTP server | `whisper-server` with flags `-m/--model`, `-t/--threads`, `--host`, `--port`, `-l/--language`, `--inference-path` (default `/inference`), `--convert` (needs ffmpeg on the server), `--vad`, `-vm/--vad-model`, `-vt/--vad-threshold`, `-ng` (no GPU), `-nt` (no timestamps) and others. Endpoints: `POST /inference` (multipart `file`, `temperature`, `response_format=json`, `prompt`, …) and `POST /load` | https://github.com/ggml-org/whisper.cpp/blob/master/examples/server/README.md |
| Audio input | whisper-cli "currently runs only with 16-bit WAV files". The README's conversion example is `ffmpeg -i input.mp3 -ar 16000 -ac 1 -c:a pcm_s16le output.wav` | https://github.com/ggml-org/whisper.cpp |
| VAD | Silero VAD: `--vad --vad-model <file>`. Windows download: `.\models\download-vad-model.cmd silero-v6.2.0` → `ggml-silero-v6.2.0.bin` (885,098 bytes). Options: `--vad-threshold`, `--vad-min-speech-duration-ms`, `--vad-min-silence-duration-ms`, `--vad-max-speech-duration-s`, `--vad-speech-pad-ms`, `--vad-samples-overlap` | https://github.com/ggml-org/whisper.cpp, https://huggingface.co/api/models/ggml-org/whisper-vad/tree/main |
| Model download | `.\models\download-ggml-model.cmd base.en` (Windows), `sh ./models/download-ggml-model.sh base.en`. The files live at https://huggingface.co/ggerganov/whisper.cpp | https://github.com/ggml-org/whisper.cpp |
| Quantization | whisper.cpp uses ggml integer quantization (**q5_0 / q5_1 / q8_0**), not CTranslate2 "int8". Command: `quantize models/ggml-base.en.bin models/ggml-base.en-q5_0.bin q5_0`. Pre-quantized q5_1 and q8_0 files are already on Hugging Face | same + the HF tree below |
| Memory table (README, fp16 files) | tiny 75 MiB disk / ~273 MB RAM; **base 142 MiB / ~388 MB**; **small 466 MiB / ~852 MB**; medium 1.5 GiB / ~2.1 GB | https://github.com/ggml-org/whisper.cpp |

**Model files** (https://huggingface.co/api/models/ggerganov/whisper.cpp/tree/main):

| File | Bytes | ≈ MiB |
|---|---|---|
| ggml-base.en.bin | 147,964,211 | 141 |
| ggml-base.en-q8_0.bin | 81,781,811 | 78 |
| ggml-base.en-q5_1.bin | 59,721,011 | 57 |
| ggml-small.en.bin | 487,614,201 | 465 |
| ggml-small.en-q8_0.bin | 264,477,561 | 252 |
| ggml-small.en-q5_1.bin | 190,098,681 | 181 |
| ggml-tiny.en.bin / -q8_0 / -q5_1 | 77,704,715 / 43,550,795 / 32,166,155 | 74 / 42 / 31 |

### Whisper on 8 kHz telephone audio
- Whisper resamples everything to 16 kHz: "All audio is re-sampled to 16,000 Hz" (paper §2.2, https://ar5iv.labs.arxiv.org/html/2212.04356). For our pipeline that means μ-law 8 kHz → PCM16 → upsample to 16 kHz (or let faster-whisper's PyAV resampler do it when you hand it a WAV file).
- The paper's CallHome and Switchboard test sets are LDC2002S09/LDC2002T43. LDC describes them as "English conversational telephone speech", stored as "two channel interleaved mulaw" (https://catalog.ldc.upenn.edu/LDC2002S09). This is the closest published evidence for phone audio. The LDC page does not state the sampling rate.
- English WER (%), greedy decoding, paper Appendix D.1.1:

| Model | LibriSpeech clean | LibriSpeech other | CallHome (telephone) | Switchboard (telephone) |
|---|---|---|---|---|
| base.en | 4.2 | 10.2 | 20.9 | 15.2 |
| base | 5.0 | 12.4 | 23.0 | 16.8 |
| small.en | 3.1 | 7.4 | 18.2 | 15.7 |
| small | 3.4 | 7.6 | 17.5 | 14.5 |

- So on telephone speech, base.en → small.en lowers CallHome WER 20.9 → 18.2 and Switchboard 15.2 → 15.7 (slightly worse). Telephone WER is roughly 4–5× the clean-speech WER for both sizes.

### Vosk (natively streaming alternative)
| Fact | Value | Source |
|---|---|---|
| Streaming | "Provides streaming API for the best user experience" | https://alphacephei.com/vosk/ |
| English models | `vosk-model-small-en-us-0.15` **40M**, WER 9.85 (LibriSpeech clean), Apache 2.0; `vosk-model-en-us-0.22-lgraph` 128M, WER 7.82; `vosk-model-en-us-0.22` 1.8G, WER 5.69 (and **29.78 "callcenter"**) | https://alphacephei.com/vosk/models |
| RAM of the small model | not stated (checked https://alphacephei.com/vosk/ and /models) | |
| Bengali model | none listed (checked https://alphacephei.com/vosk/models) | |
| Windows | Python wheel `vosk-0.3.45-py3-none-win_amd64.whl` (2022-12-14) | https://pypi.org/pypi/vosk/0.3.45/json |
| Node binding | npm `vosk` latest **0.3.39, published 2022-05-24**. It depends on `ffi-napi ^4.0.3` + `ref-napi`; `engines: node >= 12` | https://registry.npmjs.org/vosk |
| ffi-napi status | The node-gyp docs have a section "`ffi-napi` is no longer maintained", suggesting Koffi or node-ffi-rs instead. Users report build failures on recent Node (e.g. Node 22, and Node 24 on Windows 11). **I expect it not to install on Node 26 without a fork. Not tested.** | https://github.com/nodejs/node-gyp/blob/main/docs/README.md, https://github.com/napi-ffi/node-ffi-napi |

---

## 3. Piper TTS on Windows

| Fact | Value | Source |
|---|---|---|
| rhasspy/piper | **Archived** (read-only since Oct 6, 2025): "Development has moved: https://github.com/OHF-Voice/piper1-gpl" | https://github.com/rhasspy/piper, https://api.github.com/repos/rhasspy/piper |
| Last Windows binary (old repo) | Release `2023.11.14-2`: `piper_windows_amd64.zip` = 22,477,236 bytes (https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip) | https://api.github.com/repos/rhasspy/piper/releases?per_page=3 |
| Old CLI raw streaming | `echo '...' \| ./piper --model en_US-lessac-medium.onnx --output-raw \| aplay -r 22050 -f S16_LE -t raw -` (raw = 16-bit little-endian mono PCM at the voice's sample rate) | https://raw.githubusercontent.com/rhasspy/piper/2023.11.14-2/README.md |
| New home | OHF-Voice/piper1-gpl, license **GPL-3.0** (the PyPI package says GPL-3.0-or-later). It embeds espeak-ng | https://github.com/OHF-Voice/piper1-gpl, https://pypi.org/pypi/piper-tts/json |
| pip package | `piper-tts` 1.9.0 (2026-12-03), `requires_python >=3.9`. Windows wheel `piper_tts-1.9.0-cp39-abi3-win_amd64.whl` (stable ABI → works on Python 3.9+). Depends on `onnxruntime>=1,<2` (so on Python ≥ 3.11 you get the newest onnxruntime) | https://pypi.org/pypi/piper-tts/json |
| New CLI | `python3 -m piper_tts.download_voices en_US-lessac-medium`; `python3 -m piper_tts -m en_US-lessac-medium -f test.wav -- 'This is a test.'`. `--output-raw` is mentioned "for streaming" without an example ("see --help"). The doc warns that the CLI reloads the model on every run and recommends the web server instead | https://raw.githubusercontent.com/OHF-Voice/piper1-gpl/main/docs/CLI.md |
| HTTP server | `python3 -m pip install 'piper-tts[http]'` → `python3 -m piper_tts.http_server -m en_US-lessac-medium` (port **5000**; `--host`, `--port`, `--data-dir`). `POST /synthesize` with JSON `{ "text": ... }` (+ `voice`, `speaker_id`, `length_scale`, `noise_scale`, `noise_w_scale`, `sentence_silence`) **returns a WAV file**. Also `GET /info`, `GET /voices`, `POST /download`, `GET /health` | https://raw.githubusercontent.com/OHF-Voice/piper1-gpl/main/docs/API_HTTP.md |
| RAM | not stated (checked the two docs above and the PyPI page) | |

Note on module names: the current docs use `piper_tts` (e.g. `python3 -m piper_tts.http_server`). Older guides use `python -m piper` / `piper.http_server`.

### English voices (https://huggingface.co/rhasspy/piper-voices)
| Voice | Files | .onnx bytes | Sample rate | Speakers | Training-data license |
|---|---|---|---|---|---|
| en_US-lessac-medium | `en_US-lessac-medium.onnx` + `.onnx.json` (4,885 B) | 63,201,294 (≈60 MiB) | 22050 | 1 | Blizzard 2013 Lessac: **research purposes only, commercial use expressly excluded** ([license](https://www.cstr.ed.ac.uk/projects/blizzard/2013/lessac_blizzard2013/license.html)) |
| en_US-amy-medium | `en_US-amy-medium.onnx` + `.onnx.json` (6,289 B) | 63,221,984 (≈60 MiB) | 22050 | 1 | The model card says "See URL" → MycroftAI/mimic3-voices (repo license CC-BY-SA-4.0; no per-voice license stated). **Unclear** |
| en_US-libritts_r-medium | `.onnx` + `.onnx.json` (20,123 B) | 78,580,914 (≈75 MiB) | 22050 | 904 | Dataset LibriTTS-R, CC BY 4.0, but **fine-tuned from lessac** |
| en_US-ryan-medium | | not checked | 22050 | 1 | CC BY-NC-SA 4.0 (non-commercial) |
| en_US-hfc_female-medium | | not checked | 22050 | 1 | CC BY-NC-SA 4.0 (non-commercial) |

Sources: the HF tree API for each folder (e.g. https://huggingface.co/api/models/rhasspy/piper-voices/tree/main/en/en_US/lessac/medium), MODEL_CARD files (e.g. https://huggingface.co/rhasspy/piper-voices/raw/main/en/en_US/amy/medium/MODEL_CARD) and the `.onnx.json` files (`audio.sample_rate: 22050`, `quality: medium`, `espeak voice: en-us`).

- The Piper maintainer says Piper "does not impose any additional licenses" on voices. Each voice carries its dataset's license. He also flagged that espeak-ng is GPL and he does not know whether that affects the WAV output. Source: https://github.com/rhasspy/piper/discussions/271
- **For a learning/dev project:** en_US-lessac-medium (most used) or en_US-amy-medium are fine. **Before any real or commercial use:** neither is cleared, so get a licensing decision.
- **Bangla:** a `bn/bn_BD/google` voice folder exists (https://huggingface.co/api/models/rhasspy/piper-voices/tree/main/bn/bn_BD). Its quality, size and license were not checked.
- **Phone path:** 22050 Hz PCM16 must be resampled to 8000 Hz and μ-law encoded before it goes into a Twilio media frame.

---

## 4. Python on Windows
| Fact | Value | Source |
|---|---|---|
| winget id (3.12) | `Python.Python.3.12`. The newest manifest is **3.12.10** (installer https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe, scope user or machine). Command: `winget install -e --id Python.Python.3.12` | https://raw.githubusercontent.com/microsoft/winget-pkgs/master/manifests/p/Python/Python/3/12/3.12.10/Python.Python.3.12.installer.yaml, https://api.github.com/repos/microsoft/winget-pkgs/contents/manifests/p/Python/Python/3/12 |
| Other ids | `Python.Python.3.13` (newest 3.13.17), `Python.Python.3.14` (newest 3.14.10) | winget-pkgs folders …/3/13, …/3/14 |
| Support status | 3.12: security-only, EOL 2028-10. 3.13: security-only, EOL 2029-10. 3.14: bugfix, EOL 2030-10 | https://devguide.python.org/versions/ |
| Wheel coverage | faster-whisper deps: Windows wheels for 3.12, 3.13 and 3.14 (ctranslate2 cp39–cp315, onnxruntime cp311–cp314, av cp312-abi3, tokenizers cp310-abi3). piper-tts: cp39-abi3 (any 3.9+). **Python 3.12 works for both.** 3.13/3.14 also have every wheel | see section 2 and 3 |

Observation: winget's 3.12 line stops at 3.12.10, consistent with 3.12 being security-only. If you want the line that still gets bugfix releases, 3.14 also has all the needed wheels.

---

## Summary table

| Component | Recommended option | Download size | Expected RAM | Windows install | Sources |
|---|---|---|---|---|---|
| LLM runtime | Ollama 0.40.21 | OllamaSetup.exe 2,027,628,024 B (≈1.9 GiB); ≥ 4 GB free disk | runtime itself: not stated | `winget install --id Ollama.Ollama -e` (optional: set user env `OLLAMA_MODELS`, `OLLAMA_KEEP_ALIVE=-1`, `OLLAMA_CONTEXT_LENGTH=4096`) | docs.ollama.com/windows, docs.ollama.com/faq, winget manifest |
| LLM model | `qwen3:4b-instruct` (Qwen3-4B-Instruct-2507, non-thinking, Apache 2.0, best small model on BFCL: 35.68% overall / 79.07% Live Simple). Fallbacks: `llama3.2:3b` (2.0 GB), `qwen2.5:3b` (1.9 GB, research license), `granite4:3b` (2.1 GB) | 2.5 GB | **ESTIMATE** ≈ 3.1 GB at num_ctx 4096 (2.5 GB + 576 MiB f16 KV); ≈ 2.8 GB with q8_0 KV | `ollama pull qwen3:4b-instruct` | ollama.com/library/qwen3:4b-instruct, ollama.com/library/qwen3/tags, gorilla.cs.berkeley.edu/data_overall.csv |
| LLM comparison | `llama3.1:8b` (Q4_K_M) or `qwen3:8b` | 4.9 GB / 5.2 GB | **ESTIMATE** > 5.5 GB: too big next to STT + TTS inside 8 GB, for tests only | `ollama pull llama3.1:8b` | ollama.com/library/llama3.1:8b, ollama.com/library/qwen3/tags |
| STT (option A) | faster-whisper 1.2.1, `base.en` with `device="cpu", compute_type="int8"`, `vad_filter=True`; move to `small.en` if accuracy is short | base.en 145 MB, small.en 484 MB (FP16 files; int8 at load) | small int8: 1477 MB measured (README, 13 min audio, beam 5); base: not stated | `winget install -e --id Python.Python.3.12` → `py -3.12 -m venv .venv` → `.venv\Scripts\pip install faster-whisper` | github.com/SYSTRAN/faster-whisper, PyPI JSON, HF Systran trees |
| STT (option B, no Python) | whisper.cpp `whisper-server.exe` + `ggml-base.en-q5_1.bin` (or `ggml-small.en-q5_1.bin`) + `--vad -vm ggml-silero-v6.2.0.bin`, HTTP `POST /inference` | whisper-bin-x64.zip 9.2 MB + model 60 MB (base q5_1) / 190 MB (small q5_1) + VAD 0.9 MB | README: base ~388 MB, small ~852 MB (fp16 models; q5 lower, not stated) | Download `whisper-bin-x64.zip` from release `b5907` (prerelease); `.\models\download-ggml-model.cmd base.en` + `.\models\download-vad-model.cmd silero-v6.2.0` (both scripts are in the source tree, not in the zip) | github.com/ggml-org/whisper.cpp, its releases API, examples/server/README.md, HF ggerganov/whisper.cpp |
| STT (streaming alt.) | Vosk `vosk-model-small-en-us-0.15` | 40 MB | not stated | Python only (`pip install vosk`). The npm `vosk` 0.3.39 (2022) needs the unmaintained ffi-napi: **not recommended on Node 26** | alphacephei.com/vosk/models, registry.npmjs.org/vosk, node-gyp docs |
| TTS | Piper (`piper-tts` 1.9.0, GPL-3.0) HTTP server + `en_US-lessac-medium` (dev only; research-only data) or `en_US-amy-medium` | wheel: size not checked; voice ≈ 63 MB | not stated | `pip install "piper-tts[http]"` → `python -m piper_tts.download_voices en_US-lessac-medium` → `python -m piper_tts.http_server -m en_US-lessac-medium --port 5000` | github.com/OHF-Voice/piper1-gpl (docs/CLI.md, docs/API_HTTP.md), pypi piper-tts, HF rhasspy/piper-voices |
| Python | 3.12 (`Python.Python.3.12`, 3.12.10); 3.13/3.14 also covered by all the wheels | not checked | n/a | `winget install -e --id Python.Python.3.12` | winget-pkgs manifest, devguide.python.org/versions |

**Budget check (ESTIMATE):** qwen3:4b-instruct ≈ 3.1 GB + faster-whisper small int8 ≈ 1.5 GB (base is lower) + Piper (not stated; a 60 MB ONNX model in onnxruntime, likely a few hundred MB) ≈ **5 GB or less**, under the 8 GB budget. A 7–8B LLM instead of the 4B one would use most of the headroom.
