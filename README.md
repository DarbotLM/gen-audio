# Gen-Audio

The canonical public repository is
[`DarbotLM/gen-audio`](https://github.com/DarbotLM/gen-audio).

Use [Studio](#studio-playback) to queue clips, follow word-timed captions and inspect a recording in 2D and 3D. The repository also provides a Python SDK for multi-speaker podcasts, a stateless MCP server, an Agent Client Protocol agent, a trace-writing harness and connectors for Copilot, Claude, GPT and Gemini.

[genaid](https://github.com/darbotlabs/genaid) is a separate JavaScript prompting framework. This repository does not vendor that code.

The setup pane previews a voice profile with a browser formant map. The demo pipeline cube uses a sine tone. To inspect measured audio, open a recording in **Studio → Library → Saved** and flip the card through **Clip**, **Cube**, **Layers**, **Spectrogram** and **Tags**.

## Releases

See the [1.7.0 downloads](https://github.com/DarbotLM/gen-audio/releases/tag/v1.7.0), [Wingen framework](docs/WINGEN_AUDIO.md) and [voice setup](docs/RELEASES.md#voices-and-workers). The SDK uses `GEN_AUDIO_REPO` to find the actor catalog in a local checkout.

The [latest release](https://github.com/DarbotLM/gen-audio/releases/latest) lists the Windows installers, tools NuGet package, Python wheel and source archive. The desktop uses DarbotLM’s Tauri 3 CEF runtime, Vite and .NET 11. It includes the five reference WAVs from the Git LFS library. Model weights are installed separately. For local development, use Node 26 and Python 3.15.2.

The main SDK's optional Kokoro and ONNX forks use **Python 3.15.2**, including native
`cp315`/`cp315t` ONNX Runtime 1.33.0 from
[`DarbotLM/fonnx`](https://github.com/DarbotLM/fonnx/releases/tag/v0.9.5),
[`DarbotLM/misaki`](https://github.com/DarbotLM/misaki/releases/tag/py315-2026.12.02),
[`DarbotLM/kokoro`](https://github.com/DarbotLM/kokoro/releases/tag/py315-2026.12.02),
and
[`DarbotLM/kokoro-onnx`](https://github.com/DarbotLM/kokoro-onnx/releases/tag/v0.9.5).
The optional FrameGen integration uses separate Python 3.12 environments for
its PyTorch models and LiveKit plugin. See the
[Windows voice setup](docs/WINGEN_AUDIO.md#framegen-voice-tools-on-windows)
for the tested package combinations.

See [CHANGELOG.md](CHANGELOG.md) and [docs/RELEASES.md](docs/RELEASES.md) for
the full release matrix, verification procedure, known limitations, and complete
release notes.

## Wingen Audio and the bitdot cube

Wingen Audio generates and analyzes local audio. The native CLI writes media to
the configured output directory and prints the effective path with
`wingen.audio output-dir`. On an unconfigured Windows account the default is
**Documents/Wingen Audio**. [Output configuration and CLI commands](docs/WINGEN_AUDIO.md)

The **Cube** tab displays eight measured `library_r5` acoustic planes above the
selected WAV's spectrogram (`signal`, `timbre`, `tonality`, `confidence`,
`quality`, `pitch`, `pace`, `volume`), with per-layer `lin`/`log`/`var σ`
scaling, 3D vertical signal relief, `Overlay (OL)` correlation plane, full 360°
orbit + 8× zoom/pan, and live `±σ` time-slice readout. A portable `.bdt` stores
both a decodable audio stream and its quantized descriptor track.
[Camera controls and layer definitions](docs/EIGHT_LAYER_AUDIO.md) ·
[Bitdot packing and decoding](docs/wingen-codec.md#bitdot-archive)

## Studio Playback

For the interactive **AgentVoice** backs, see [Rotate an AgentVoice cube](docs/EIGHT_LAYER_AUDIO.md#rotate-an-agentvoice-cube). Each card shares one playback clock between its front editor and casting cube. Switch to **Source** for archived appearances.

Open **Studio** (`slide:studio`) next to **Cube** in the desktop build from this checkout.

1. Choose **Built-in** or **Saved** in **Library**, then select a title in **Clip catalog**. The footer searches all clip titles, even when the catalog is filtered. **Now playing** and the title and length tooltips show the engine, duration, sample rate, channels and WAV size when available. A dash means the length is unknown.
2. Press **Play** in **Now playing**. Scrub or change speed and compare the lower-left timestamps in **Monitor**, **Spectrogram** and **Closed captions**. Select **Monitor** to open the full **Video** view.
3. Use **+** beside a clip or **+ Queue** for the current recording. **Queued** shows playback order, including repeats. Remove an entry with **×**. **Next** plays the first queued item. Studio advances automatically when a clip ends while the tab is active. The queue lasts for the session.

The **Widgets** arrow moves the shortcut pane to either side and remembers your choice locally. Select a tile to open Audio, Video, Cube, Voice tools, Models or Plugins. Use the flip control on a tile or workspace panel for **Guide**, **Data** and **Schema**. Press **Esc** to close the details.

### Follow a caption

**Closed captions** has its own header tabs. In **Preview**, each word fills green as it plays. The bottom-right counter shows the current card and total. The list shows up to seven characters per card. Select a preview to jump to that card, or hover for the full text and start time. Flip to read full-width captions. **Data** shows the active words, timing and review details. **Schema** describes those fields.

The [library manifest](apps/desktop/public/library/manifest.json) includes reviewed captions for eight built-in clips. Saved clips need a [local caption file](docs/ARCHITECTURE.md#desktop-caption-files) beside the WAV. Recording, generating or playing a clip does not automatically transcribe it.

## FrameGen voice tools and benchmarks

[FrameGen Studio in a2swe](https://github.com/DarbotLM/a2swe/blob/main/apps/desktop/README.md#framegen-studio)
can use this checkout for 21 local operations. Place the checkouts side by
side or set `GEN_AUDIO_HOME` to this directory before starting a2swe.

| Task | Available paths |
| --- | --- |
| Generate or audition | Kokoro via FONNX, Magpie, VibeVoice 1.5B and 7B, VibeVoice Realtime, LiveKit Voice, PersonaPlex, Qwen3-TTS CustomVoice and VoiceDesign |
| Transcribe | Nemotron 3.5 streaming GGUF or Copilot ONNX via FONNX, Nemotron 3.5 Transcribe 30B, BitNet Voice, Parakeet and Whisper |
| Inspect or clean | Nemotron 3 Diarization, Sortformer, Silero, Wav2Vec2, ECAPA-TDNN and DeepFilterNet3 |

After [setting up the local runtimes](docs/WINGEN_AUDIO.md#framegen-voice-tools-on-windows),
check prerequisites from the root of the Gen-Audio checkout in PowerShell.

```powershell
$env:PYTHONPATH = (Resolve-Path .\src).Path
'{"engine":"catalog"}' | .\.venv\Scripts\python.exe -B -P -s -m gen_audio.studio_voice
```

The catalog checks files and ports. Confirm inference with a short recording.
The [benchmark guide](docs/WINGEN_AUDIO.md#comparing-studio-runs) explains
how to compare outputs with a shared prompt, listen to A/B samples and
inspect synchronized spectra, eight-layer BitCubes and worker timings.
Recordings, model weights and generated reports stay local.

## Synthesis engines

The Python 3.15.2 Kokoro stack is pinned to the DarbotLM forks and their
release wheels:
[fonnx](https://github.com/DarbotLM/fonnx) `0.9.5` (`onnxruntime==1.33.0` `cp315`, `onnx==1.24.0` `cp315`),
[misaki](https://github.com/DarbotLM/misaki) `0.9.4+py315.2`,
[kokoro](https://github.com/DarbotLM/kokoro) `0.9.4`, and
[kokoro-onnx](https://github.com/DarbotLM/kokoro-onnx) `0.9.5`.
They stay optional and import only when an engine is requested.

`kokoro_onnx` accepts a local ONNX graph and voice pack, supports
`create_timed` phoneme timestamps, asynchronous chunk streaming, and
duration-export `continuous=True` synthesis. `ONNX_PROVIDER` selects a
provider such as `CPUExecutionProvider` or `CUDAExecutionProvider`; the fork
refuses an unavailable provider or an implicit CPU fallback. `--provider`,
`--vocab`, `--misaki-g2p`, `--continuous`, `--no-trim`,
`--sentence-pause`, and `--clause-pause` expose the production controls.
`GEN_AUDIO_KOKORO_USE_MISAKI`, `GEN_AUDIO_KOKORO_TRIM`,
`GEN_AUDIO_KOKORO_CONTINUOUS`, and the two `GEN_AUDIO_KOKORO_*_PAUSE`
environment variables carry the same defaults through MCP and the desktop.

`kokoro_dayour` uses one shared DarbotLM `KModel` and one `KPipeline` per
language. It assigns Misaki explicitly, supports local `.pt` voice packs and
weighted blends, and records the same sample-accurate speaker offsets as the
ONNX adapter. `GEN_AUDIO_KOKORO_DEVICE` defaults to `cpu`; `auto`, `cuda`,
`cuda:N`, and `mps` are opt-in. `GEN_AUDIO_KOKORO_TORCH_CONFIG` and
`GEN_AUDIO_KOKORO_TORCH_WEIGHTS` are a paired local config/checkpoint override.
Without those files, `GEN_AUDIO_ALLOW_HF_DOWNLOAD=1` permits the Hugging Face
load; otherwise Hugging Face is forced offline and a missing cache is a refusal.

Misaki is G2P-only. The shipped configurations cover American/British English,
Japanese (`pyopenjtalk`), Chinese (legacy or 1.1), Korean, Vietnamese, and the
Kokoro eSpeak languages Spanish, French, Hindi, Italian, and Brazilian
Portuguese. `gen-audio-voices phonemize CONFIG --text TEXT` prints phonemes but
never creates a waveform.

`vibevoice_realtime` uses the Microsoft Realtime 0.5B provider in `dlm_speech`.
Set `GEN_AUDIO_DLM_SPEECH_URL` to its base URL and, if the worker requires
authentication, set `GEN_AUDIO_DLM_SPEECH_TOKEN` in the renderer environment.
Select a loaded stock preset such as `en-Carter_man`. The script generator
maps the Alice and Frank personas to the stock Emma and Frank presets.
For authored cast maps, `livevoice` also selects the Realtime adapter.
The existing `vibevoice` engine uses the separately configured long-form
checkpoint and its reference WAVs.

```powershell
'VibeVoice is running on this node.' | python -m gen_audio.cli.render_speech --engine vibevoice_realtime --voice en-Carter_man --output speech.wav
```

Install `nemo-speech` from NVIDIA to use Magpie and its NanoCodec decoder on
CPU. Set `GEN_AUDIO_NEMO_SPEECH` to the executable or put it on PATH.
`nemo-speech pull magpie` provisions the model, tokenizer, and codec.
For transcript QA, run `nemo-speech pull nemotron-3.5` and set
`GEN_AUDIO_NEMOTRON_ASR_MODEL` to the returned GGUF path. The comparison
command uses the configured recognizer unless you request `--whisper-model`.
Pocket TTS uses the separately installed
`pocket-tts` package and its own presets.

For mixed narration use `engine: adaptive` in an authored cast map and name
the synthesis framework and voice on each speaker. Pass the cast with
`gen-audio-generate --engine adaptive --cast-map PATH --prompt-file SCRIPT
--duration-s SECONDS --out-dir DIRECTORY`. Keep the Speaker script and cast
map inside the work directory. The adapter decodes each
runtime's audio, converts it to mono at 24 kHz, and records sample offsets
after conversion. It accepts WAV and declared PCM16 byte orders from the speech
service, including older DLM Speech builds. Each model runs its own neural
codec and keeps its own voice preset format.

## Speech recognition

Use Transformers 5.25.1+ with Accelerate for the Microsoft VibeVoice ASR-HF
checkpoint. The command reads local weights and emits JSON with plain text,
speaker segments, and timestamps. Use `--context` for vocabulary hints. Set
`GEN_AUDIO_VIBEVOICE_ASR_MODEL` to the ASR-HF directory to use it for Gen-Audio
transcript QA. `GEN_AUDIO_VIBEVOICE_ASR_CONTEXT` supplies optional QA vocabulary.

```powershell
gen-audio-transcribe-vibevoice recording.wav --model C:\models\vibevoice-asr-hf --context "Darbot, VibeVoice"
```

### Yumlog Studio integration

Yumlog discovers a gen-audio checkout, Python environment, Kokoro engine/voice,
and VibeVoice ASR checkpoint without requiring files to move into Yumlog. The
recommended local layout is:

```text
<dlm-lib>\
  models\
    vibevoice-asr-hf\
  services\
    gen-audio\
```

Yumlog first honors `GEN_AUDIO_ROOT`, `GEN_AUDIO_PYTHON`,
`YUMLOG_GEN_AUDIO_ENGINE`, `YUMLOG_GEN_AUDIO_VOICE`, and
`GEN_AUDIO_VIBEVOICE_ASR_MODEL`. When `GEN_AUDIO_ROOT` is unset it can discover
an existing checkout such as `G:\gen-audio`. For the Kokoro ONNX environment,
Yumlog uses the checkout's `.venv-kokoro-onnx\Scripts\python.exe`, engine
`kokoro_onnx`, and voice descriptor `kokoro_onnx.af_heart` when those assets
exist.

`VibeVoice ASR checkpoint` is intentionally not inferred from a synthesis
checkpoint. It must point to a VibeVoice ASR-HF directory. This keeps
speech-synthesis weights separate from transcription weights and prevents a
working TTS checkout from being advertised as usable ASR.

Yumlog executes the same stable boundaries documented here:

- `python -m gen_audio.cli.render_speech`
- `python -m gen_audio.cli.transcribe_vibevoice`

The JSON receipt remains authoritative; Yumlog verifies generated WAV SHA-256,
sample rate, and duration before attaching output to a Studio card.

Use a separate environment for the Microsoft streaming source, Transformers
4.57.6, and either ASR Streaming checkpoint. Install this package in that
environment and expose the upstream source on `PYTHONPATH`. Populate the Qwen
tokenizer cache and run with `HF_HUB_OFFLINE=1`. Streaming emits JSON lines in
checkpoint order and uses the checkpoint's chunk and lookahead settings.

```powershell
gen-audio-transcribe-vibevoice recording.wav --model C:\models\vibevoice-asr-streaming-15 --streaming
```

For an installed Nemotron 3.5 Transcribe 30B-A4B SALM pair, set
`GEN_AUDIO_NEMOTRON_ASR_MODEL` to the decoder and
`GEN_AUDIO_NEMOTRON_ASR_ENCODER` to its matching encoder. The Gen-Audio
transcript QA path sends both to the local NeMo Speech runtime.

## Desktop app

Targets: Windows (WebView2, NSIS, MSI, MSIX and a tools NuGet package), macOS (WebKit, dmg), Linux (webkit2gtk 4.1, deb/appimage). Ship the installer from the build script. Do not launch `target/release/gen-audio-desktop.exe` from a bare `cargo build -p gen-audio-desktop`: that compile leaves the `custom-protocol` feature off, so the WebView loads `devUrl` `http://localhost:1420` and Edge reports `ERR_CONNECTION_REFUSED`. MCP on `127.0.0.1:8765` can still be healthy while that window is dead.

Release builds embed `apps/desktop/dist` (`frontendDist`: `../dist`). `devUrl` is only for `tauri dev`. The scripts build the Vite app and refuse to continue if `apps/desktop/dist/index.html` is missing, then run `tauri build`. The installed app keeps a tray icon and a taskbar button while the window is open. It starts and authenticates its own `gen-audio-mcp` beside the executable on `127.0.0.1:8765` (or a configured `GEN_AUDIO_MCP_ADDR` inside the CSP-approved `8765`-`8770` range), choosing another loopback port in that range when the address is occupied rather than attaching to an unrelated listener. The random bearer credential is sent only in child environment, IPC, HTTP headers, and an owner-restricted `mcp.addr` descriptor; it is never in a URL or process argument. The child must prove the boot nonce through an authenticated `initialize`. The app carries `gen-audio-acp` as another external sidecar. Closing the window hides it. Quit stops the owned MCP sidecar and removes the descriptor. On Windows, login autostart is disabled unless `GEN_AUDIO_AUTOSTART=1` is explicitly set.

```bash
# Windows: scripts\build-tauri-windows.ps1 -Mode Full|NoBundle (see Scripts below), the only build script.
# There is no Linux or macOS build script; CI's rust job runs `cargo check -p gen-audio-desktop` on Linux.

# Windows, from Windows PowerShell 5.1 or PowerShell 7:
# scripts/build-tauri-windows.ps1      # MCP/ACP checks, npm run build, NSIS/MSI, MSIX/NuGet
```

`apps/desktop` declares Node `>=26.0.0 <27`, pins `@tauri-apps/cli` 2.12.6 and
`@tauri-apps/api` 2.12.5, and resolves through the public npm registry named by
`.npmrc`. `scripts/build-tauri-windows.ps1` runs the installed CLI with
`npx --no -- tauri`; it never downloads a Tauri CLI during a build.

```bash
# library crates and ACP / MCP / harness tests
cargo test --workspace --exclude gen-audio-desktop
cargo check -p gen-audio-desktop

# UI
cd apps/desktop
npm ci
npm run build
npm run dev   # browser preview on :1420, or `cargo tauri dev` inside src-tauri
```

### AgentCards and live tiles

An **AgentCard** is one full dashboard page. The eight tabs run from **Agent Voice Models** through **Voice tools**, **AgentVoice**, **Audio**, **Video**, **Cube**, **Studio** and **Plugins**. The default dashboard has ten positions. Audio spans two AgentCards, **Audio** and **Audio · AgentVoice**. **Pipeline** follows Plugins and has its own position dot.

Use the position dots, scroll one page at a time, or press **Page Up** or **Page Down**. **Home** and **End** jump to the first and last AgentCards. **Left** and **Right** move between tiles on the current page when the dashboard has focus.

Choose the glyph beside **Live Tiles** to flip the whole dashboard to the wiki. Its index starts on the current AgentCard. Expand a section to see its rectangular preview and read the full wiki card alongside it. **Open Studio**, for example, takes you to Studio. **Esc** or **Live tiles** returns to the page you were using. A tile’s own **Flip** control changes that tile alone.

Automation still uses `ui_navigate` with `slide:<slug>`. See the [AgentCard navigation table](docs/ASSET_OBJECT_MODEL.md#agentcard-navigation) for the position and protocol names.

### Voices and recordings

In the setup pane, **Agent Voice Profile** selects a persona. Use **+** to add up to eight personas to a track. **Agent Voice Model** selects the speech or pronunciation model. For example, `af_heart` is Alice’s Kokoro voice pack. Set the duration and paste a prompt below these controls.

Check the model’s status before generating speech. For a recorded example, flip the model tile and choose **Cube** when available. A stored recording can play even when the [synthesis engine](#synthesis-engines) is unavailable locally.

**AgentVoice** shows one tile per imported Yumlog Studio speaker. Import voices with `python -m gen_audio.cli.agent_voices import <studio-dir> --set <name>`. Expand **Source recording + analysis** to check for an original WAV or a reconstructed preview. Flip the tile to inspect the inverse-HDR cube and speaker appearances.

**Audio** holds library clips and a second page of speaker tiles. Play, pause or scrub a clip with an available WAV. Renaming a clip changes its semantic and display names in the current window. In **Voice tools**, flip a profile tile to inspect its tone, accent, traits and references.

Persona and AgentVoice tiles also expose a **flat bitcube voice EQ** measured
from actual sample audio: eight bands at 80, 160, 315, 630, 1250, 2000, 3200,
and 5000 Hz, with gains from -24 to +24 dB. The dashed spectrum is the source,
the solid spectrum is the edited audio, and the dots are time-sliced band RMS.
Speed (0.5-2x) and pitch (-24 to +24 semitones) are independent; Tone shifts
the vocal-tract envelope without changing pitch. All four dials use 0.01 steps;
vertical dragging moves one step per pixel, or ten with Shift. Energy changes
gain and dynamics, with a -1 dBFS output ceiling when processing is applied.
**Open studio** opens original/edited audition, microphone recording, audio
import, named editable variations saved in IndexedDB, WAV export, and settings
export. Recording and imported excerpts are bounded to 30 seconds; imported
files must be smaller than 100 MB. Saves belong to the current app/browser
origin, so export audio before moving to another installation.

All seventeen catalog personas have VoiceProfile tiles and genuine Kokoro samples using their
packs or blends. **Max** combines `am_puck` and `am_fenrir` with upbeat,
energetic reference pacing; **Chach** combines `af_bella` and `af_heart` for
a warm, articulate female voice. Both appear in the desktop persona cards,
the Agent selector, and the voice editor's synthesis selector. Each actor has
eight editable shaping presets with subtle speed offsets (at most 3%).
**Create 8 preset profiles** renders each preset against that actor's current
sample and saves the original audio plus editable settings locally, without
overwriting existing presets or custom edits. The twelve
AgentVoice casting samples use the stock voices,
locales, and speeds declared in `voices/agents/persona-voice-casting/`; they
explicitly **do not claim to match the original Yumlog speakers**. Original
recordings, reconstructions, spectrograms, and cubes remain under **Source
recording + analysis**. Render a fresh sample with the local engine or import a
recorded performance. Happy, tired, and energetic delivery presets adjust
Kokoro synthesis speed and pauses; Kokoro is not an emotion-conditioned acting
model. The energy knob also affects the recorded audio's intensity and dynamics.
Neither a preset nor the EQ is a voice-cloning claim.

Real Audio clip tiles have a **Recording track** selector: the original recording
or a separate full performance by each of the 29 studio/casting actors.
The cube explainer has an exact shipped transcript and supports all 29 tracks.
Clips without their exact source text retain only the original; no guessed or
transcribed replacement is generated. Frank uses British `bm_fable`, distinct
from Optimus Timelarp's American blend; Curious Builder uses `af_jessica`,
distinct from Alice. Unmodified factory presets follow refreshed casting samples;
custom edits and original recordings are preserved.

Generate these tracks through the existing CLI with
`scripts\synth_kokoro_onnx.py --actor-tracks -o <user-library>\voice-samples\actor-tracks`.
One resident CPU Kokoro session checks distinct style vectors and writes
hash-verified WAVs and provenance receipts outside the app bundle. The embedded
`library/actor-tracks.json` contains only metadata. The desktop loads recordings
through its authenticated local listener and verifies their hashes before
playback. Alternate tracks never reuse the original clip's cube or spectrogram.

The Audio tiles' **Cube** and **Layers** faces render the original recording's
actual eight-layer revision-5 JSON using the same scaled point-cloud renderer
as the AgentVoice backs, not static PNGs. Each cube fills its tile and follows
only its own original audio clock; actor recordings never borrow that analysis.
**Open in Cube tab** opens the full orbit/zoom view. The bitcube equalizer uses
the existing blue/green/black card theme, with blue source and green edited traces.

`scripts/synth_kokoro_onnx.py --persona alice --text "Your sample text" --delivery
happy --energy 0.5 --improve -o sample.wav` uses the same synthesis path as the
editor. Casting aliases such as `thoughtful_guide` are also accepted. The native
`synth` tool accepts `text`, `personaId`, `delivery`, `energy`, and `speed`; its
response exposes `wavUrl` only after validating and persisting actual speech.

Connection and operation messages appear at the lower edge of the viewport. Dev and test builds (`VITE_GEN_AUDIO_FIXTURES=1` with a debug Tauri shell) add **Load labeled example** and **Run Python improve on fixture** to the viewport controls. Release builds omit those controls and the `viewport_example` and `run_fixture_improve` commands.

When the original AgentVoice WAV is missing, the catalog still records its SHA-256. Use that hash to identify an exact copy. To hear the frequency and timing information retained by the library images, run this command from an installed Gen-Audio Python environment:

```powershell
python scripts/spectrogram_preview.py apps/desktop/public/library "$env:TEMP/agentvoice-previews"
```

The command checks each PNG against its catalog hash and writes separate `.spectrogram-preview.wav` files plus a manifest. Each preview interpolates the image’s frequency bands, supplies synthetic phase, and tapers both ends. Rendering targets −20 dBFS active RMS with a −3 dBFS sample-peak ceiling. The images store ten columns per second and discard phase and absolute level. Use the previews to hear broad spectral changes. Recover the original WAV or a sample-bearing archive for faithful speech.

The Windows release build stages these previews automatically. Pass `-PreviewPython` to select a Python environment with NumPy and Pillow. For a frontend-only build, point the command’s output at `apps/desktop/public/library/agentvoice/previews` before starting Vite. In the AgentVoice and Audio views, a tile plays its verified original when present, otherwise it plays its labeled spectrogram preview when available. Each preview is matched to the catalog by both its source WAV and image hashes.

The Studio Ignite `curious_builder` tile uses a **Bitdot preview**. Its recipe matches the original recording’s hash. The renderer uses the original cube’s signal, tonality, confidence and quality cells to protect salient bands during noise reduction. It estimates periodic excitation from harmonics visible in the spectrogram and retains noise excitation for unvoiced sounds. Wingen then analyzes the reconstruction into eight layers, decimates the audio from 16 to 12 kHz, packs it with 8-bit μ-law and supplies the archive’s decoded WAV to the player. The inferred excitation cannot establish the original speaker’s waveform or exact words.

`practical_explorer` instead uses a **curated source-clean preview**. Its exact Yumlog source WAV is cleaned with the reusable `agentvoice_24k` profile: preserve phase and duration, remove sub-70 Hz rumble, rebalance the 200/650/2500 Hz speech bands, cap peak at −3 dBFS while targeting −22 dBFS RMS, and publish mono PCM16 at 24 kHz. The receipt records spectral entropy, flatness, centroid, crest, contrast and band-energy measurements before and after cleanup. The Bitdot Braille VibeVoice-1.5B WAV is the reference hash in this recipe; it contributes a measured target, not copied voice identity.

Use `--bitdot-host PATH` to select the Wingen executable outside a Windows release build. Use `--bitdot-artifacts DIRECTORY` to retain the intermediate WAV, eight-layer cube, archive and decoded WAV for comparison. Use `--alias practical_explorer --source-audio PATH` only when rebuilding the curated source-clean WAV from the exact catalog hash. A clean checkout preserves and verifies the committed curated WAV; it does not overwrite it with a random-phase sonification.

All synthesis engines share the 24 kHz cleanup boundary through `adapters.synthesize_and_clean()` or the generation pipeline. Kokoro and Kokoro-ONNX emit speech, with Misaki optionally supplying G2P; Misaki itself is not a waveform engine. VibeVoice emits 24 kHz audio and receives the same measured cleanup and entropy receipt.

The card contract is `schemas/card-viewport.schema.json`. The example board is `schemas/examples/viewport.example.json`.

## MCP, ACP, and harness

```bash
cargo run -p gen-audio-mcp -- --smoke
cargo run -p gen-audio-mcp -- --http 127.0.0.1:8765
cargo run -p gen-audio-acp -- --smoke
cargo run -p gen-audio-harness -- --fixture
```

MCP is stateless: `initialize` stores no session, HTTP does not set `Mcp-Session-Id`, and the listener refuses non-loopback binds. A desktop-owned listener requires a 64-hex bearer token for `/mcp`, control, health, and library reads; the browser uses an `Authorization` header for both fetch and SSE (the token is never placed in the URL). `GET /health` is liveness, and it also counts the HTTP requests this listener refused: `rejected` (per status, e.g. `{"400":0,"401":1,"403":2,"411":0,"415":1}`) and `last_rejected` (`{method, path, status, t}`, with no request body or headers). Every refusal is also one stderr line `gen-audio-mcp http: rejected <method> <path or tool> <code> <reason> peer=<addr> seq=<n>`, where `<n>` numbers this process's refusals from 1, so no two lines are the same text. When the desktop starts the sidecar, it keeps that stderr in `gen-audio-mcp.log` in the Tauri app log dir (on Windows `%LOCALAPPDATA%\labs.darbot.genaudio\logs`), rotating at 1 MiB with three files kept. A line it cannot write (a failed rotation) is counted, never dropped silently: the next line that can be written is preceded by one `gen-audio-desktop: sidecar log dropped <n> line(s): <reason>` marker. Each line gets a unix-ms stamp and is redacted whole before it is capped at 512 bytes: no request bodies, header values, query strings, `token=`/`key=`/`password=` values, emails, home-directory user names or token-shaped strings. `GET /ready` means this MCP listener is up (`speech` is false, models are not loaded). It is not genaid-audio `/ready`. `GET /control` and `GET /control/stream` expose a short loopback command ring (SSE, no session id) for the desktop window. UI tools (`ui_navigate`, `ui_select_tile`, `ui_flip`, `ui_playback`, `ui_set_sidepane`, `ui_generate`, `library_list`, `library_rename`, `library_harvest`, `voice_profile_get`, `voice_profile_list`, `cube_layers`) queue that ring or return catalog data. They do not write speech. `ui_playback` takes `origin` (`user` or `auto`, play only). A `ui_playback` seek waits up to `waitMs` (default 2000, max 10000) for the window, which posts `ui_seek_report` once its seek finishes, and returns `{requested_t, landed_t, ok, reason}`: where the clock actually landed, or `ok: false` with the reason (including "no window reported"). The exact bodies the window posts live in `schemas/examples/control/`; the npm tests assert the desktop builds them and the cargo tests assert the server accepts them. `ui_cube {mode: "single"|"compare", tileId?|uid?}` sets the Cube tab mode (Compare: the clip's Library cube, `library_r3`, beside the same WAV's `pipeline_r2` cube on one playback slice); the Compare button posts the same tool, and `viewport_get` reads `cube_mode` and `cube_compare` back (contract: `schemas/examples/ui_cube.contract.json`). `ui_generate` records a running or unavailable phase and does not call `synth`. `synth` still refuses when the Kokoro model env vars are unset and publishes `phase: refused` with `synthesizedSpeech: false`. The voice-profile contract is `schemas/voice_profile.schema.json`.

ACP is session-scoped because that protocol requires `sessionId`. `session/new` can bind persona agents and a Voice model. A prompt such as `profile alice`, `agent alice rocky voice kokoro_onnx`, or `generate` calls those MCP tools and emits `tool_call` updates. `generate` also calls `synth` when the Voice model has an adapter, and the result stays a refusal until model files are configured. Prompt audio is false. The exact prompts `health` and `status` still return connector health. The harness prints JSONL. It skips synthesis instead of inventing speech. `--fixture` writes a labeled sine WAV. `--improve` runs the Python publish chain on that fixture when the checkout is available.

Plugin controls, connector configuration, and the live flag are in [docs/CONNECTORS.md](docs/CONNECTORS.md).

## Python SDK

The installable package is `gen_audio`. With local model files it can render a
two-speaker script through DarbotLM Kokoro ONNX or Kokoro PyTorch, then run the
24 kHz publish chain, draw spectrogram PNGs, and produce the cube-revision sketch.

AgentYankers episodes are a format in that SDK. `gen_audio.agentyankers` mixes a rundown with VibeVoice host and multi-speaker commentary, laugh and stinger cues, a ducked bed, a spectrogram, and a cube revision. `POST /genaid-audio/agentyankers/episode` dry-runs or renders that rundown. Live calls stay in `genaid_audio.agentyankers` and are used when that package imports. Voice files are read from `GENAID_VOICES_DIR`. See [docs/AGENTYANKERS.md](docs/AGENTYANKERS.md).

## What actually runs

| Piece | Status |
| --- | --- |
| `Speaker N` parsing and cast-map voice resolution | Implemented |
| Multi-turn synthesis via Python `kokoro-onnx` 0.9.5 | Implemented: timed, streamed, blended, continuous, CPU/GPU-provider-aware when local model files are provided |
| Publish chain: trim silence, ~70 Hz high-pass, peak ~0.89, resample 24 kHz | Implemented |
| Before/after spectrogram PNGs | Implemented |
| Inverse-HDR / BW95 / clip-fraction revision sketch | Implemented as a heuristic, not a mastering standard |
| Engine compare on WAVs you already have | Implemented as measurement only; it does not rank engines |
| VibeVoice, Magpie, Pocket TTS, DarbotLM Kokoro | VibeVoice and both Kokoro backends have adapters that run when real weights are configured. Magpie and Pocket stay separate optional runtimes |
| AgentYankers episode format | Implemented. Dry-run tones, or VibeVoice commentary when weights are configured. Laugh, stinger, bed, spectrogram, and cube revision |
| Misaki 0.9.4+py315.2 | Implemented as English/Japanese/Chinese/Korean/Vietnamese and eSpeak G2P. It is never presented as a waveform engine |
| Node HTTP process | Not started by import. URL helpers plus `python -m gen_audio.node_http` |
| Tauri desktop card viewport | Implemented. Agent is a persona and Voice is a TTS model. Library tiles play a WAV when the file loads. The spectrogram panel follows that profile. The pipeline cube card stays a fixture; the spatial slide draws library cube JSON when a clip has one |
| Stateless MCP (`gen-audio-mcp`) | Implemented (stdio and loopback HTTP) |
| ACP agent (`gen-audio-acp`) | Implemented handshake and `session/prompt` |
| Harness traces (`gen-audio-harness`) | Implemented. Synth is skipped without weights |
| Copilot, Claude, GPT, Gemini connectors | Provider requests require credentials and `GEN_AUDIO_CONNECTOR_LIVE=1` |
| Agent Yankers (`gen_audio.shows.agent_yankers`) | Premise, marks, call-session plan, voiceover plan, and the genaid episode manifest are implemented. The call runner refuses a mark without recorded two-party consent. LiveKit stays stubbed; VibeVoice host lines render through the configured local adapter, and PersonaPlex remains the call-voice integration boundary |

kokoro-onnx voice ids in the example cast are `af_heart` (Alice, Speaker 1) and `am_michael` (Frank, Speaker 2). Those ids exist in the Kokoro v1 voice list. A voice id still has to be present in the voice pack you load; this repo does not check that until kokoro-onnx does.

## Agent Yankers

Agent Yankers is a show module: a caller gets a premise outline and a mark, improvises the call, and a podcast layer plans host lines, crowd laughter, and stingers. [genaid](https://github.com/darbotlabs/genaid) stitches the episode from the manifest. The field guide is [docs/AGENT_YANKERS.md](docs/AGENT_YANKERS.md).

Every mark has `is_agent` and a consent record. `CallRunner` refuses a target unless both the caller and the mark have recorded consent, and it does that before a LiveKit session exists. The examples under `examples/agent_yankers/` are fictional agents.

LiveKit and the PersonaPlex call transport remain stubbed until their runtimes are
configured. VibeVoice host lines render through the local VibeVoice adapter when
`GEN_AUDIO_VIBEVOICE_MODEL` is available; missing configuration refuses instead of
writing a substitute tone. A laughter or stinger cue copies a wav you already put
in `GEN_AUDIO_AGENT_YANKERS_SFX_DIR`. Do not commit credentials.

```bash
python -m gen_audio.cli.agent_yankers validate-marks examples/agent_yankers/marks.example.json
python -m gen_audio.cli.agent_yankers plan \
  --premise examples/agent_yankers/premise.example.json \
  --marks examples/agent_yankers/marks.example.json \
  --voiceover examples/agent_yankers/voiceover.example.json \
  --highlights examples/agent_yankers/highlights.example.json \
  --records examples/agent_yankers \
  --episode-id ay-001 \
  --title "The ticket that was never filed"
```

## Install

Python 3.15.2 is required (`requires-python = ">=3.15,<3.16"`). Install it from [python.org](https://www.python.org/downloads/) or with uv:

```bash
uv python install 3.15.2
uv venv --python 3.15.2 .venv
source .venv/bin/activate
pip install -e ".[dev]"
```

For a complete Windows node, use the one-command bootstrap from the
[node runbook](docs/NODE_RUNBOOK.md):

```powershell
$toolbox = Join-Path $env:TEMP 'gen-audio-toolbox.ps1'
Invoke-WebRequest `
  -Uri 'https://raw.githubusercontent.com/DarbotLM/gen-audio/main/scripts/toolbox.ps1' `
  -OutFile $toolbox
pwsh -NoProfile -File $toolbox -Step Node -RepoRoot 'G:\gen-audio'
```

It installs all extras, stages the model files, builds the native services,
runs the locked gate, launches Node/MCP/preview, and verifies their health.
The private DarbotLM wheels are downloaded through authenticated GitHub CLI
(`gh auth login`), SHA-256 checked, and substituted into the local requirements
file; no token or wheel is written into this repository.

`soundfile` needs the system `libsndfile` library (`libsndfile1` on Debian/Ubuntu).

The speech extras are granular: `kokoro-onnx`, `kokoro-torch`, `kokoro-gpu`,
`misaki`, and the compatibility aggregate `kokoro`. The toolbox is the
supported installer for the private release wheels. It installs the locked
`kokoro` aggregate and keeps the graph frozen. ONNX synthesis still needs the
model and voice pack on disk:

```powershell
gh auth login
pwsh -NoProfile -File scripts\toolbox.ps1 -Step Build -RepoRoot 'D:\darbot\gen-audio'
$env:GEN_AUDIO_KOKORO_MODEL = 'C:\models\kokoro-v1.0.onnx'
$env:GEN_AUDIO_KOKORO_VOICES = 'C:\models\voices-v1.0.bin'
```

Those filenames are the v1 pair documented by kokoro-onnx. The model assets
remain separate from the DarbotLM package wheels: the code fork has release
wheels but no replacement graph release, so the toolbox verifies the upstream
model asset independently. Do not commit model files here. `.gitignore` ignores `*.onnx`, `*.bin`, and
the `models/`, `artifacts/`, `audio/`, `outputs/`, and `voice-library/`
directories. Repository WAVs are tracked with Git LFS. A fresh clone needs
Git LFS: run `git lfs install`, then `git lfs pull` if any `*.wav` file is
pointer text instead of audio.

The `vibevoice` extra is the locked VibeVoice-1.5B inference runtime (torch
2.14.1+cpu from the PyTorch CPU index, Transformers `>=5.17,<6`, Accelerate
1.15.0, Diffusers 0.39.0, librosa). Native packages resolve to CPython 3.15.2
wheels for Linux x86_64 and Windows AMD64; pure-Python Misaki dependencies may
use hash-locked source archives:

```bash
uv sync --frozen --extra vibevoice
```

It does not include VibeVoice code or weights. Upstream `datasets`,
`gradio`, and `peft` are fine-tuning or demo dependencies and are left out.

`apps/desktop` builds with TypeScript ~7.0.2 (`npm ci`, then `npx tsc --noEmit` and `npm run build`).

## Checkout-local deployment

Keep downloaded `kokoro-v1.0.onnx` and `voices-v1.0.bin` in `models/`.
Keep generated audio, harness results and logs in `artifacts/runtime/`; neither
directory is committed. Install the Python package into `.venv` with the Kokoro
extra before starting the services.

Run these examples from the checkout root. From another working directory,
invoke `scripts\run.ps1` by its full path; the launcher resolves the checkout
from the script location.

```powershell
.\scripts\run.ps1 -Service Mcp       # native MCP, loopback :8765
.\scripts\run.ps1 -Service Node      # health/readiness HTTP, loopback :8002
.\scripts\run.ps1 -Service Desktop   # native release app, not Vite
.\scripts\run.ps1 -Service Preview   # optional Vite preview, loopback :1420
.\scripts\run.ps1 -Service Mcp -Check
.\scripts\run.ps1 -Service Desktop -Port 8768 -Check
```

Actual launches run in the foreground; use a separate terminal or your service
supervisor. For MCP, Node and Preview, `-Port` selects the listener port. For
Desktop, it selects the preferred address of the app's MCP sidecar (in the
`8765`–`8770` range), not a port for the UI. `-Check` prints the launch plan
without changing files or starting the service; it does not check that the
executable exists or the port is free. Before an actual MCP,
Node or Preview launch, `run.ps1` reports the PID and process name already
listening on the requested port. The launcher configures
the native app and its child MCP/Python processes with the same checkout,
`.venv`, and `models/` paths, without changing user-wide environment variables.
Model path and checksum guards remain enabled for synthesis, including when
Rust passes Windows extended-length paths. Service startup itself does not
require a loaded model; generation refuses clearly until its real files are
configured. MCP output is confined to `artifacts/runtime/mcp/`;
pre-existing files cannot be overwritten or read as scratch inputs.

Build the native MCP with `cargo build --release -p gen-audio-mcp`. Build the
desktop through `scripts\build-tauri-windows.ps1 -Mode NoBundle` (or `Full` for
installers); the locked library WAVs from Git LFS must be present and must
match `schemas/asset-object/media.lock.json`.

## Quickstart

From a checkout, with the environment variables above set:

```bash
python scripts/synth_kokoro_onnx.py examples/podcast_script_sample.txt \
  --cast-map voices/cast_map.example.json \
  --provider CPUExecutionProvider \
  --misaki-g2p \
  -o audio/sample.wav
# sample.wav is float32 so peaks outside [-1, 1] are not clipped yet.

python scripts/improve.py audio/sample.wav -o audio/sample-24k.wav

python scripts/voices.py phonemize misaki.ja --text "こんにちは。"

python scripts/spectrogram.py \
  --before audio/sample.wav \
  --after audio/sample-24k.wav \
  --out-dir artifacts/sample

python scripts/cube_revision.py audio/sample-24k.wav \
  -o audio/sample-cube.wav \
  --plot artifacts/sample/cube.png
```

The same commands are installed as `gen-audio-synth`, `gen-audio-improve`, `gen-audio-spectrogram`, and `gen-audio-cube`.

`examples/podcast_script_sample.txt` is a labeled fixture. It is not a news script and not a recording.

Library use of the publish chain, which does not need a model:

```python
from gen_audio.audio_io import read_wav, write_wav
from gen_audio.improve import improve

audio, sample_rate = read_wav("take.wav")
result = improve(audio, sample_rate)
write_wav("take-24k.wav", result.audio, result.sample_rate)
```

Score WAVs rendered elsewhere. This writes measurements; it does not declare a better engine:

```bash
python scripts/compare_wavs.py \
  kokoro_onnx=audio/sample.wav \
  pocket_tts=audio/pocket-render.wav \
  -o artifacts/scores.json
```

`python scripts/compare_wavs.py --list-engines` prints the compare list and the status of each id.

## Script format

```text
# comments are ignored
Speaker 1: Same-line text.
Speaker 2 (Frank):
Following lines stay with this speaker until the next header.
```

The parenthetical name is stored and is not the lookup key. `voices/cast_map.example.json` maps speaker `"1"` and `"2"` to kokoro-onnx voices `af_heart` and `am_michael`, and maps other characters onto VibeVoice, Kokoro torch packs, PersonaPlex, and the streaming presets. Kokoro speeds outside 0.5–2.0 are rejected. The voice schemas, the `GENAID_VOICES_DIR` library, and `gen-audio-voices` are described in [docs/VOICES.md](docs/VOICES.md).

## Publish chain

Order is fixed: trim leading and trailing silence (default −40 dB relative to the file peak, 30 ms pad), zero-phase high-pass at 70 Hz, peak-normalize to 0.89 linear, resample to 24 kHz. Internal pauses are kept. Details and the scratch-directory copy step are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

Set `GEN_AUDIO_ARTIFACT_DIR` (or pass `--artifact-dir`) when a job writes under a temporary directory. The helpers copy the finished WAV, PNG, or JSON there.

## Nodes

Per-node base URL: `http://<node>:8002/genaid-audio`

Health: `http://<node>:8002/genaid-audio/health`

`10.1.8.70:8002` is the shared gateway row in the Power Table, not a stand-in for each node. See [docs/SERVE_APIM.md](docs/SERVE_APIM.md).

## Scripts

Windows tooling uses a small set of canonical entry points. Compatibility scripts run under Windows PowerShell 5.1 and PowerShell 7; GPU/native worker and cube entry points use PowerShell 7. Each entry point checks every native exit code and exits non-zero on failure. Extend an existing entry point with a parameter instead of adding an arbitrary script: the sprawl contract in `runtimes/powershell/BuildScripts.Tests.ps1` fails on tracked or untracked scripts outside its explicit allowlist.

| Entry point | What it does |
|---|---|
| `scripts\toolbox.ps1 -Step Node -RepoRoot <path>` | Fresh-node bootstrap: clone or preserve the checkout, install the complete framework and model files, build, test, persist local configuration, launch Node/MCP/preview, and verify health. |
| `scripts\run.ps1 -Service Mcp\|Node\|Desktop\|Preview [-Port n] [-Check]` | Launches against checkout-local `models/`, `.venv/` and `artifacts/runtime/`. Native desktop children inherit the same configuration. `-Check` prints the launch plan without side effects. |
| `scripts\build-tauri-windows.ps1 [-Mode Full\|NoBundle] [-NoRestore] [-CertificateThumbprint thumb]` | The only build path. Imports the MSVC environment (`Import-VsDevEnv`), checks every locked library WAV, builds and handshakes both `gen-audio-mcp` and `gen-audio-acp`, hash-checks their `externalBin` staging, runs `npm ci` unless `-NoRestore` reuses installed dependencies, and invokes the locally installed Tauri CLI. `Full` (default) builds and verifies NSIS/MSI payloads first, then creates MSIX and NuGet packages from those exact proven hashes. `NoBundle` runs `tauri build --no-bundle`, which still embeds `frontendDist`. Packages default to unsigned; an operator may opt into signing with an existing code-signing certificate. The build judges `dist`, `gen-audio.exe`, installer payloads and the staged sidecars by content, never mtime, and prints `BUILD_OK` only after every output and provenance gate passes. Every run, failed ones included, saves its transcript to `target/logs/build-<sha>-<timestamp>.log`. |
| `scripts\cube_layers.ps1 WAV OUT_JSON -Stem name -Engine engine [-Label text] [-Png OUT_PNG]` | PowerShell 7 operator entry point for Library rev-5 cube generation. `.NET 11`/F# owns WAV parsing, STFT, the eight layers, preview selection, JSON, and native PNG output inside `wingen.audio.exe`; Python is not launched. |
| `scripts\pack-windows-msix-nuget.ps1` | Allowlisted packaging helper called by `build-tauri-windows.ps1 -Mode Full` after NSIS/MSI verification. It creates `bundle\msix` and `bundle\nuget` from verified `gen-audio.exe`, MCP and ACP release binaries, rechecks archive payload hashes, and signs both only when `-CertificateThumbprint` names an existing certificate with a private key. |
| `wingen.audio.exe` | Self-contained .NET 11 Windows-native execution host. C# owns worker HTTP, JSON limits, atomic artifact promotion, PowerTorch runtime access, and MXC execution; F# owns worker contracts and placement scoring. `worker` drives the `/v1` model-worker API, `mxc` uses DarbotLM/MXC ProcessContainer or WSLC, and `powertorch probe` reports the pinned native tensor/runtime capabilities. |
| `scripts\cluster.ps1` / `scripts\model_clients.ps1` | PowerShell 7 production control plane. Cluster control adds CIM, GPU, volume, worker, path, and native-host inventory with SSH and fallback. Model clients prefer `wingen.audio.exe` when available and retain PowerShell HTTP as a resilient extension path. |
| `scripts\plugins.ps1` | Native adapter registry and remoting boundary. VibeVoice 7B and PersonaPlex dispatch through `wingen.audio.exe`, with Windows `~\.ssh`, logged-in WSL SSH state, or PowerShell Remoting. `adapters.py` remains only as a compatibility bridge for not-yet-migrated engines. |
| `scripts\contracts.ps1`, `scripts\execution.ps1`, `scripts\preflight.ps1`, `scripts\vibevoice.ps1` | PowerShell-native VibeVoice contract, placement, safetensors/tokenizer/WAV preflight, and generation orchestration. The entry point imports the pinned DarbotLM/PowerTorch binary module and fails closed with named capability gaps until every required 7B operator is implemented; it never launches Python. |
| `scripts\mcp-call.ps1 -Tool <name> [-ArgsJson <json>] [-Port <n>]` | One MCP `tools/call` over HTTP. Finds the server from `-Port`, `GEN_AUDIO_MCP_ADDR`, `127.0.0.1:8765`, then the loopback ports a `gen-audio` process listens on, and checks `initialize` says `gen-audio`. Example: `scripts\mcp-call.ps1 -Tool ui_navigate -ArgsJson '{"slide":"slide:library"}'`. |
| `scripts\ui-shot.ps1 -Out <png>` | Captures the Darbot WinGEN window with Win32 `PrintWindow`. No input injection and no screen-scrape fallback. Fails on a blank capture and prints the PNG's sha256. |

See [docs/WINGEN_AUDIO.md](docs/WINGEN_AUDIO.md) for the verified command
surface, native model state, PowerTorch/MXC pinning, SSH/WSL/PowerShell remoting,
release integration, and the exact remaining production gates.

`scripts/lib/devenv.ps1` holds the shared helpers (`Import-VsDevEnv`, `Invoke-Checked`) and is the only file that may source `vcvars64.bat`. The remaining `scripts/*.py` files are compatibility shims into `gen_audio.cli`. Library rev-5 cube JSON/PNG comes from `scripts\cube_layers.ps1 WAV OUT_JSON -Stem STEM -Engine ENGINE [-Label LABEL] [-Png PNG]`; the F# generator records its own normalized source hash. The existing Python manifest command still synchronizes legacy cube blocks while the rest of manifest ownership moves native. The Library manifest has one home, `apps/desktop/public/library/manifest.json`. Vite copies it into `dist` at build time.

## Layout

```text
src/gen_audio/          installable package
  cast.py               Speaker N parsing and cast maps
  voices/               voice descriptors, framework registry, catalog
  synth_kokoro_onnx.py  multi-turn kokoro-onnx render
  improve.py            24 kHz publish chain
  spectrogram.py        before/after PNG helpers
  guards.py             length, path, checksum, and TTS error guards
  gateway.py            /health versus /ready and proxy status classes
  node_http.py          loopback genaid-audio health, ready, and AgentYankers routes
  agentyankers/         AgentYankers rundown mix, consent, and VibeVoice commentary
  cube_revision.py      serial inv-HDR / BW95 / clip_frac sketch
  cube_layers.py        compatibility reference for the native F# Library rev-5 generator
  compare.py            measure existing WAVs
  engines.py            compare-list registry
  serve.py              per-node URL and health-body helpers
  shows/agent_yankers/  premise, consented marks, call plan, genaid episode manifest
scripts/                CLI entry points for the modules above
schemas/shows/agent_yankers/   JSON Schema 2020-12 for the show documents
examples/agent_yankers/        fictional agent-only premise, marks, and episode
docs/AGENT_YANKERS.md
voices/                 example voices, G2P configs, catalog, cast map
examples/podcast_script_sample.txt
docs/ARCHITECTURE.md
docs/VOICES.md
docs/SERVE_APIM.md
```

## Tests

```powershell
# PowerShell: PSScriptAnalyzer 1.25.0 over every tracked script, then the Pester contracts
$settings = (Resolve-Path PSScriptAnalyzerSettings.psd1).Path
git ls-files '*.ps1' '*.psm1' '*.psd1' | ForEach-Object { Invoke-ScriptAnalyzer -Path (Resolve-Path $_).Path -Settings $settings }
Invoke-Pester -Path runtimes/powershell -Output Detailed

# Rust and generated outputs (CI uses --from-lock; drop it when the library WAVs are on disk)
cargo test --locked --workspace
cargo run --locked -p gen-audio-core --example build_assets -- --from-lock
cargo run --locked -p gen-audio-core --example asset_vectors
python scripts/cube_revision.py manifest
git diff --exit-code -- apps/desktop/public/library schemas

# Desktop UI
npm --prefix apps/desktop ci
npm --prefix apps/desktop test
npm --prefix apps/desktop run build
pwsh -NoProfile -File scripts/lib/release-gate.ps1 -Dist apps/desktop/dist
```

PowerShell, build-script, runner, and native runtime orchestration contracts run
in the Pester modules under `runtimes/powershell`. Rust and TypeScript own
product contract coverage; the Python runtime remains only behind production
audio/model entry points. A real kokoro render is a manual step once the ONNX
files are on disk.

## License

MIT. See [LICENSE](LICENSE).


> Runtime cutover note: `plugins.ps1` and `wingen.audio.exe` own the Windows 7B control plane. VibeVoice and PersonaPlex can use explicit CPU, DirectML, CUDA, or hybrid placement; their upstream compute backend remains isolated only until the pinned PowerTorch graph reaches verified parity. Kokoro-ONNX remains separately isolated until its native runtime migration completes.
