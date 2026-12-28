# Wingen Audio

`wingen.audio.exe` is Gen-Audio's self-contained Windows-native execution host.
It is built for .NET 11 and packages the managed runtime, F# contracts,
PowerTorch native dependencies, and the Microsoft eXecution Container (MXC)
bindings into one Windows x64 executable.

## Native speech and execution evidence

Build with the existing `scripts\build-tauri-windows.ps1`. Place the FONNX,
MXC and PowerTorch checkouts beside Gen-Audio, or set `WINGEN_FONNX_ROOT`
to the FONNX checkout. Release builds compare `src\Fonnx.Native` with the
commit in `src\WingenAudio.Contracts\WingenAudio.Contracts.fsproj`.
`wingen.audio version` reports the embedded FONNX provider catalog.

From Gen-Audio, using the existing model and language assets:

```powershell
$data = '.\.venv-kokoro-onnx\Lib\site-packages'
.\target\release\wingen.audio.exe kokoro generate --provider cpu-reference `
  --model .\models\kokoro-onnx\kokoro-v1.0.onnx --voices .\models\kokoro-onnx\voices-v1.0.bin `
  --vocab "$data\kokoro_onnx\config.json" --voice af_heart:0.7,af_bella:0.3 `
  --g2p-config .\src\gen_audio\data\g2p\misaki.en-us.json --lexicon "$data\misaki\data\us_gold.json" `
  --espeak-root "$data\espeakng_loader" --text 'Studio uses Wingen for audio analysis.' --output studio.wav
```

The native path reads data files and the eSpeak DLL; it does not start Python.
The existing `scripts\model_clients.ps1 -Engine kokoro -Action Generate -RequestPath FILE`
accepts a JSON object with the same option names, using hyphens or underscores.
Use `--phonemes` instead of text and language assets for precomputed IPA.
English lexicon lookup and eSpeak are not contextual or transformer Misaki.
Timed word alignment, streaming and continuous duration exports remain separate
Python features. The optional spaCy path can report a `preshed` ABI mismatch
even when the FONNX CPU doctor passes.

`--provider amd-windows --device 0` checks the DXGI vendor. The Kokoro v1
graph requires explicit `--allow-cpu-nodes true` for mixed DirectML/CPU
execution. CPU is the reference; compare equal-length WAVs with `codec measure`.
ROCm, CUDA and NPU are not enabled by the native Windows ONNX binding.
PowerTorch owns the native VibeVoice CPU graph; checkpoint parsing is not
evidence of a completed 1.5B or 7B render.

Native Kokoro and VibeVoice write `NAME.wav`, `NAME.bitcube.json` and then
`NAME.wav.manifest.json`. Treat the manifest as the completion marker. A
publication failure rolls back newly created files. The local Wingen worker
gateway adds `NAME.execution.bitcube.json` alongside the original worker
files. For a transferred or older take, use `bitcube --input NAME.wav
--receipt NAME.synth.json --output NAME.execution.bitcube.json`.

`executionBitcube.cells` groups eleven stable Braille glyphs by placement,
memory, latency and output. Red marks CPU fallback node executions (not a
time share), and pink flags a real-time factor above one. Missing observations
are null, not zero. ONNX providers come from node events; legacy worker
placement is worker-reported. Peak RAM is the process working-set high-water
mark; VRAM is sampled dedicated process memory, not shared memory or a budget.
PersonaPlex and VibeVoice return a compact `provenance` object so Wingen
can build the same execution plane without access to the worker's disk.
Model load time refers to the original load, even for a resident worker.
The real-time factor includes loading only for nonresident calls. Windows
workers report peak working set, not the configured RAM budget. A worker's
allocator reservation is not a dedicated VRAM measurement.
`bitdot pack` and `bitdot verify` check the plane against the WAV digest,
sample count and canonical glyph schema. A matching sample count alone does
not establish waveform parity.

## Output directory

Run `wingen.audio output-dir` to print the effective directory. On Windows the
per-user configuration file is `%LOCALAPPDATA%\Wingen Audio\.env`. Set
`WINGEN_AUDIO_ENV_FILE` to select another file. Add one literal absolute path,
using ordinary backslashes for UNC paths.

```dotenv
WINGEN_AUDIO_OUTPUT_DIR=\\fschia\genai-media\audio\wingen_audio
```

An explicit command output path wins. For omitted destinations, Wingen reads
the output key from the file, then the process variable of the same name,
then the Windows Documents known folder plus `Wingen Audio`. With an
unavailable configured destination, the write reports an error. The
`output-dir` command only resolves the path. Other scripts can use
`$outputRoot = & wingen.audio.exe output-dir` before creating a session folder.

```powershell
wingen.audio bitcube --input narration.wav --stem narration
.\scripts\cube_layers.ps1 -InputPath narration.wav -Stem narration -Engine vibevoice
wingen.audio bitdot pack --input narration.wav --cube "$(wingen.audio output-dir)\narration.cube.json"
```

The analysis commands derive filenames from the input basename. Codec and
bitdot decoding use `.decoded.wav`. New voice generations get a unique WAV
name. A generation request that already specifies a worker-owned output keeps that destination unless the client gives an explicit output. For a remote worker, the worker receipt retains its remote output path
when the file is inaccessible to the client. The cluster scripts handle remote
file transfer. Explicit paths used by the Library and packaging scripts continue
to select the destinations they specify.

## Bitdot cube layers

The Cube tab binds each acoustic cube to its clip. Layer 0 is the measured WAV
spectrogram. Above it, Signal shows spectral energy, Timbre tracks brightness,
Tonality shows tonal structure, Confidence measures prominence above the noise
floor, and Quality estimates speech clarity. Pitch tracks voiced fundamental
frequency, Pace marks acoustic onsets, and Volume measures windowed RMS level.
Legacy cubes expose the layers recorded in their JSON. Custom metric cubes use
their authored axes. [Mathematics, units and limits](EIGHT_LAYER_AUDIO.md) ·
[Bitdot archive format](wingen-codec.md#bitdot-archive)

## Responsibility split

| Surface | Responsibility |
| --- | --- |
| `wingen.audio.exe` | C# command/HTTP host, bounded JSON, process lifecycle, artifact hashing/publication, MXC execution, and worker protocol handling |
| `WingenAudio.Contracts` | F# worker contracts, placement signals, engine/action parsing, and scoring |
| `WingenAudio.VibeVoice` | Native VibeVoice configuration, tokenizer, WAV input, Qwen2 graph, state-map validation, tokenizer graphs, diffusion graph, and generation capability receipts |
| `PowerTorch` | BF16/CPU tensors, sharded safetensors loading, attention/normalization/embedding/codec primitives, generation primitives, DirectML capability, and PowerShell binary cmdlets |
| `cluster.ps1` / `model_clients.ps1` | Windows inventory, node placement, SSH fan-out, lifecycle, bounded worker HTTP, failover, and output promotion |
| `plugins.ps1` | Native adapter registry plus Windows OpenSSH, WSL SSH, and PowerShell-over-SSH remoting |
| `contracts.ps1` / `execution.ps1` / `preflight.ps1` / `vibevoice.ps1` | PowerShell contracts, device policy, model/voice confinement, capability gates, and native VibeVoice control |

Python is no longer the adapter boundary for VibeVoice or PersonaPlex 7B.
`src/gen_audio/adapters.py` is a narrow compatibility surface over
`legacy_adapters.py`; migrated 7B operations cross `plugins.ps1` and
`wingen.audio.exe`.

## Commands

```powershell
wingen.audio.exe version
wingen.audio.exe powertorch probe
wingen.audio.exe mxc probe
wingen.audio.exe mxc run --command COMMAND --backend processcontainer

wingen.audio.exe worker --action status --engine vibevoice
wingen.audio.exe worker --action generate --engine vibevoice --request request.json --output output.wav
wingen.audio.exe worker-server --engine personaplex --listen http://127.0.0.1:8997 --upstream http://127.0.0.1:18997

wingen.audio.exe vibevoice capability --model-dir PATH
wingen.audio.exe vibevoice synthetic --tokenizer-dir PATH
wingen.audio.exe vibevoice generate --model-dir .\models\Vibevoice-7B --voice-root .\apps\desktop\public\library\persona-samples --voice-refs alice.wav --script "Speaker 1: Welcome to the studio." --output .\welcome.wav
wingen.audio.exe bitcube --input analysis.wav --output analysis.json --png analysis-cube.png --spectrogram analysis-spectrogram.png --stem analysis
```

The public VibeVoice/PersonaPlex ports remain `8996` and `8997`. Isolated model
workers use private local ports and are addressed through the native
`worker-server` front end.

For CPU-only PersonaPlex, install `runtimes/requirements-personaplex-hybrid.txt`
in the isolated CPython 3.12 worker environment. The CUDA-capable wheel also
supports `--backend cpu`. Start the worker on loopback before the native HTTP
front end. From the checkout with `PYTHONPATH` set to the absolute `src` path,
use these commands in separate terminals with your existing weights and voices.

```powershell
.\.venv-personaplex-hybrid\Scripts\python.exe -s -P -B -m gen_audio.model_workers.service --engine personaplex --backend cpu --device-index 0 --model-dir $env:GEN_AUDIO_PERSONAPLEX_MODEL --tokenizer "$env:GEN_AUDIO_PERSONAPLEX_MODEL\tokenizer_spm_32k_3.model" --voice-root $env:GENAID_VOICES_DIR --output-root .\outputs --port 18997
wingen.audio.exe worker-server --engine personaplex --listen http://127.0.0.1:8997 --upstream http://127.0.0.1:18997
```

Set `GEN_AUDIO_PERSONAPLEX_WORKER_URL=http://127.0.0.1:8997` for the client.
Run `gen-audio-7b load --engine personaplex`. Verify that status reports
`engine=personaplex`, `loaded=true`, `execution.backend=cpu` and zero GPU
layers. DLM Speech uses the direct WebSocket at `ws://127.0.0.1:18997/api/chat`.
Verify generated speech separately against the WAV and synthesis receipt.

### Placement and queued speech

In `runtimes\cluster.windows.json`, set a positive finite `weight` per node.
`engine_weights` overrides it by engine, for example `{"vibevoice":1.8,"personaplex":0.8}`.
Generation requires a loaded, ready worker of the requested engine, a writable
output root, a model and enough free memory. A live PersonaPlex stream owns its
runtime until the stream closes. Calling load on a resident model reuses it.

```powershell
wingen.audio score --engine vibevoice --weight 1 --vibevoice-weight 1.8 --free-memory-gib 48 --loaded true
.\scripts\cluster.ps1 -Action Queue -QueueAction submit -PayloadBase64 $payload
.\scripts\cluster.ps1 -Action Queue -QueueAction dispatch -Engine vibevoice
.\scripts\cluster.ps1 -Action Queue -QueueAction stats
```

`$payload` is Base64 of UTF-8 JSON with `engine`, a worker `request` object
and optional `preferredNode`, `priority`, `maxAttempts` and `idempotencyKey`.
Use relative output paths and voice references, not inline audio. Use the same
`-StatePath` for each call. Dispatch claims one job, renews its lease every
30 seconds, and requires a matching synthesized-speech receipt before completion.
Use `-NoFallback` to pin a preferred node. An empty queue returns `dispatched: false`.

PersonaPlex accepts either `inputAudio` for conversation or `scriptText` with
`wordStarts` for timed narration. Supply a persona and either one WAV in
`voiceRefs` or a stock `voiceCode` such as `NATM1`, never both.
For narration, use one increasing onset in seconds per whitespace-separated
word within `maxSeconds`. Allow at least 12.5 steps per second in `maxNewTokens`.
The worker advances conditioning by two frames, checks token round-trip and
rejects scripts that cannot fit. Forced tokens are not a transcript verification.

### Casting from the existing 7B CLI

Run `gen-audio-7b` from the SDK or use `python -m gen_audio.cli.model7b`
with `$env:PYTHONPATH = (Resolve-Path .\src).Path` from the checkout. PersonaPlex
needs a loaded worker, a persona and a WAV under its voice root or a licensed
stock prompt in the worker's `MODEL_DIR\voices` directory. The worker accepts
`NATF0`-`NATF3`, `NATM0`-`NATM3`, `VARF0`-`VARF4` and `VARM0`-`VARM4`.
It verifies the matching `CODE.pt` by SHA-256 and reads only the two tensor
buffers without unpickling. A stock code is not a file path. The receipt
records the code and digest; prompt files are not distributed with the app.
Supply the text persona with `--persona` (also `--prompt`) or `--prompt-file`,
not both. The client reads a nonempty UTF-8 file (up to 32 KiB and 8,192
characters) and sends the text, not the local path, to the worker.
The two Wingen schedules use the same 61-word narration. The revised schedule
adjusts the pauses around confidence, pace and volume.

```powershell
gen-audio-7b personaplex --input-audio cue.wav --prompt-file persona.txt --voice-code NATF2 --output reply.wav
gen-audio-7b personaplex --curious-builder --persona "Warm, conversational teacher" --voice-ref speaker.wav --output builder.wav
gen-audio-7b personaplex --curious-builder --persona "Warm, conversational teacher" --voice-code NATM1 --output stock-builder.wav
gen-audio-7b personaplex --wingen revised --persona "Clear educational narrator" --voice-ref speaker.wav --output cube.wav
gen-audio-7b personaplex --text "Listen closely." --word-starts 0.2 0.7 --max-seconds 2 --persona "Teacher" --voice-ref speaker.wav
```

Kyutai Moshi runs locally, **not** in the NVIDIA PersonaPlex environment.
Use a separate interpreter with `moshi==0.2.13`, `safetensors>=0.8.0`,
the audio SDK dependencies and BF16-capable CUDA or ROCm PyTorch. The download
command needs only Python 3.11+ and a filesystem supporting hard links. It
fetches Moshiko, Mimi and SentencePiece from the pinned Kyutai revision
`2bfc9ae6e89079a5cc7ed2a68436010d91a3d289` (about 15.8 GB total).
Rerun to resume interrupted ranges. Only size- and SHA-256-verified files
are promoted. Existing mismatched files are rejected, never replaced.

```powershell
$env:PYTHONPATH = (Resolve-Path .\src).Path
python -m gen_audio.cli.model7b moshi-download --model-dir .\models\moshi
python -m gen_audio.cli.model7b moshi-download --model-dir .\models\moshi --verify-only
python -m gen_audio.cli.model7b moshi --model-dir .\models\moshi --input-audio cue.wav --output take.wav
python -m gen_audio.cli.model7b moshi --model-dir .\models\moshi --input-audio cue.wav --lead-in --output lead.wav
python -m gen_audio.cli.model7b moshi --model-dir .\models\moshi --input-audio cue.wav --start 9 --text "Listen closely." --word-starts 0 0.6 --narration-only --output words.wav
```

Supply your own mono 24 kHz PCM16 cue in whole 80 ms frames (16 seconds
for the default 9.6-second start, 60 seconds maximum). `--lead-in` adds
"Okay." and `--conversation` lets the model respond without forcing tokens.
`--verify-only` and generation read local assets only. Each Moshi render writes
a WAV, `.synth.json` receipt and `.cube.json` analysis. Forced text describes
conditioning, not a verified transcript. Release audio contains generated
outputs only; no input cues, voice prompts or model weights are bundled.

Moshi word offsets are relative to `--start`, not absolute PersonaPlex onsets.
Supply one increasing, nonnegative offset per word. `--narration-only` removes
the cue before the first scheduled word, retaining up to 160 ms of context.
The receipt records the removed sample count; the WAV and cube use the cut
clock. This cannot be combined with an unscheduled conversation.

For a dedicated PersonaPlex AMD worker, pass `--backend rocm --gpu-memory-gib 24`
to `python -m gen_audio.model_workers.service` with the usual model, tokenizer,
voice/output roots, device index and port. This opt-in profile needs the local
CPython 3.12 `moshi-personaplex==0.1.0+genaudio.1` wheel pinned by SHA-256 in
`preflight.py`, PyTorch `2.9.1+rocm7.2.1`, safetensors 0.8.0, accelerate 1.15.0
and psutil 7.2.2. It requires BF16 and 24-32 GiB of device budget; it does not
enable VibeVoice 7B or replace the CUDA hybrid pins. A Kyutai `moshi` import
in this worker is an error. The local wheel is not bundled with the app.

### Comparing takes

Use `bitcube` with explicit `--output`, `--png` and `--spectrogram` paths to
keep each take together. Omitting an image path uses the Wingen output directory,
not the JSON's parent. Run `bitdot verify --input take.wav --cube take.bitcube.json`
on the same encoded WAV. Revision 5 includes partial frequency and time blocks;
check `cube_covers_s` against `duration_s` as well as the source hash. Compare
100 ms activity, peak, RMS and layer means on the same spoken interval. Silence
in a cue can skew all of them. Verify words separately: even matching conditioned
tokens and a clean waveform do not establish intelligibility.

Kokoro ONNX is the synthesizer. FONNX supplies runtime packages, while
`--misaki-g2p` changes phonemization. Check `misaki_g2p`, `runtime_versions`
and `providers` in the synthesis receipt rather than counting three models.

## Native audio analysis

MCP `wingen.bitcube` is the authorized encoded-audio entry point. It accepts the
same catalog UID, `GEN_AUDIO_INPUT_ROOT`-relative SHA256-pinned source, or
process-issued source reference as `wingen.audio_mix`. Rust owns confinement,
bounded FFmpeg decoding, timeout and artifact publication; `bitcube` in the
existing .NET 11 host runs `WingenAudio.Contracts.CubeLayers`.

`output` is a JSON basename; the tool also publishes `-cube.png` and
`-spectrogram.png`. Optional `startMs`/`durationMs` selects an explicit window,
up to 60 seconds. Analysis resamples to 24 kHz, preserves the channel count in
its decoded input, records per-channel RMS/peak/DC/full-scale fraction, and
averages channels **only for analysis**. It never rewrites the mix audio.
The JSON includes actual three-dimensional time/frequency/layer-strength points,
an isometric Z-projected PNG with labels/legend, a windowed-amplitude spectrogram,
100 ms activity measurements, downmix cancellation and an attenuation-only
sample-headroom recommendation. None is speaker recognition, calibrated LUFS/
true peak, or proof of perceptual quality. No video is produced.

The native analysis and Library generators both emit revision 5 (`library_r5`). The eight
planes are Signal, Timbre, Tonality, Confidence, Quality, Pitch, Pace and
Volume. Timbre uses spectral centroid as a brightness measure. Pitch estimates
voiced fundamental frequency. Pace reports detected acoustic onsets per
second. Volume reports windowed RMS in dBFS. Pace and Volume have a time-only
anchor at the zero-frequency edge. Legacy four-layer cubes retain their own
plane indexing.

Set `WINGEN_AUDIO_EXE` to the built native host when it is not beside the MCP
binary or in the checkout's production sidecar staging directory.
The original `cube-layers` command and `scripts\cube_layers.ps1` arguments remain
compatible; the F# implementation now handles stereo/float WAVs, corrects CRLF
hash normalization and single-sample reflection, and caps STFT frame allocation.
The generator's own source is embedded for reproducible provenance even without
a source checkout installed.

## PowerShell plugin and remoting model

`plugins.ps1` selects one of these transports:

1. Windows OpenSSH with the current user's `~\.ssh\config` and identities.
2. A logged-in WSL distribution's own `~/.ssh` when a distribution is present.
3. PowerShell Remoting over SSH using `Invoke-Command -HostName -UserName`.

`Enable-PSRemoting` is available through
`plugins.ps1 -Action EnableRemoting`; it reports the elevated-run command when
the current shell is not administrator. The public status command distinguishes
SSH-based remoting from WinRM endpoint enumeration.

## Pinned PowerTorch runtime

`runtimes/powertorch.version.json` pins the PowerTorch source commit used by
source builds.

Build-time and runtime probes expose:

- .NET 11 runtime identity
- CPU BF16/F32 support
- DirectML device/capability
- native MXC backend and isolation tier
- exact PowerTorch source pin

The current CPU capability set includes BF16 tensor IO, elementwise operations,
reshape/permute/slice, matmul, softmax, layer/RMS norm, embedding, rotary,
causal GQA attention, Conv1D/ConvTranspose1D, GELU, concat, KV append, argmax,
random normal, sin/cos, sharded safetensors loading, and bounded host residency.

## VibeVoice native contracts

- 10-shard / 1,205-tensor VibeVoice 7B state validation.
- Qwen2 decoder shape construction: 28 layers, 3,584 hidden, 28 attention
  heads, 4 KV heads, 152,064 vocabulary.
- Qwen2 BPE tokenizer, merges, added/special tokens, and 1..4-speaker scripts.
- Mono PCM16 WAV input at 16, 22.05, 24, 44.1, and 48 kHz with 24 kHz output
  resampling.
- Acoustic tokenizer encode/decode, semantic tokenizer encode, and diffusion
  head graph validation.

`vibevoice capability` inspects the graph without generating speech. Even an
empty `missing` list is not a synthesis receipt. `vibevoice generate` uses
PowerTorch on CPU, not the Python worker. Allow room for the entire checkpoint
(about 18.7 GB for the ten shards) plus activations and caches. The CLI checks
numeric limits and rejects an existing WAV or `.wav.manifest.json` before
loading weights. Use a fresh output name. Check `synthesizedSpeech`, the
24 kHz WAV and its SHA-256 against the manifest before evaluating a take.

## Build and release

Development:

```powershell
pwsh -NoProfile -File G:\PowerTorch\scripts\Build-PowerTorch.ps1 -Configuration Release
dotnet build .\src\wingen.audio\wingen.audio.csproj -c Release
dotnet publish .\src\wingen.audio\wingen.audio.csproj -c Release -r win-x64 --self-contained true
```

Production release:

```powershell
pwsh -NoProfile -File .\scripts\build-tauri-windows.ps1 -Mode Full
```

The release build verifies the MXC and PowerTorch probes, hashes
`wingen.audio.exe`, stages it as a Tauri external binary, and carries that
exact payload through installer/package provenance checks.

## Live rollout and rollback

The native control plane can be rolled out independently of native model
compute. VibeVoice and PersonaPlex remain available through the existing worker
URLs during model-runtime parity work. Model unload/load is a graceful API
operation; a failed native experiment must not terminate production workers or
leave them unloaded.
