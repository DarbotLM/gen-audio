# Architecture

gen-audio is a small Python 3.15.2 toolkit (`requires-python` is `>=3.15,<3.16`). The installable import name is `gen_audio`. It turns a labeled script into a mono WAV through DarbotLM Kokoro ONNX or Kokoro PyTorch when the corresponding real weights are available, and it can process a WAV you already have without any model.

The same floor applies to the spectrogram, the genaid-audio URL helpers, podcast script parsing, and any compare-list engine this package scores (VibeVoice, the PersonaPlex CPU stand-in `pocket_tts`, Magpie). genlm-audio, Gradio, and PersonaPlex are not vendored here. A process that imports `gen_audio` uses `>=3.15,<3.16`. Request limits, voice and model path confinement, checksum pins, and `/health` versus `/ready` live in `gen_audio.guards` and the release requirements in [PRODUCTION_COMPLETION_SPEC.md](PRODUCTION_COMPLETION_SPEC.md).

[darbotlabs/genaid](https://github.com/darbotlabs/genaid) is a different project (a JavaScript prompting framework). Nothing in that repository is imported here.

## Engines

`gen_audio.engines` is a registry, not a loader.

| Id | Kind | In this package |
| --- | --- | --- |
| `kokoro_onnx` | waveform synth | `KokoroOnnxSynthesizer` uses pinned DarbotLM `kokoro-onnx 0.6.1`: timed, streaming, continuous-window, provider-selected, Misaki-capable ONNX synthesis. |
| `kokoro_dayour` | waveform synth | DarbotLM `Kokoro 0.9.4`: one shared `KModel`, one `KPipeline` per language, explicit Misaki G2P, CPU/CUDA/MPS selection, and local `.pt`/weighted-blend support. |
| `misaki` | grapheme-to-phoneme | DarbotLM `Misaki 0.9.4+py315.2` for English, Japanese, Chinese, Korean, Vietnamese, and Kokoro eSpeak languages. It is never a waveform synth. |
| `vibevoice` | waveform synth | Adapter calls the local VibeVoice processor when `GEN_AUDIO_VIBEVOICE_MODEL` is set. Weights stay on disk. |
| `magpie` | waveform synth | NVIDIA NeMo Speech CLI with Magpie and NanoCodec. The configured NeMo Python adapter can also run on CUDA. |
| `pocket_tts` | waveform synth | Kyutai Pocket TTS model with local CPU inference. |
| `vibevoice_realtime` | waveform synth | Calls the configured dlm_speech worker with one preset per turn. |
| `adaptive` | waveform synth | Uses each cast speaker’s chosen engine and joins the decoded waveforms. |
| `agentyankers` | podcast format | Rundown mix: VibeVoice commentary, laugh and stinger cues, a bed, spectrogram, and cube revision. Live calls stay in `genaid_audio.agentyankers`. |

`gen_audio.compare.score_wav` reads a finished WAV and records inv-HDR, BW95, and clip fraction. An unregistered engine id is allowed and marked `"registered": false`. The score file does not sort engines or assign a quality rating.

Engine adapters load their runtimes when rendering is requested. Importing `gen_audio` leaves the model runtimes unloaded.

### kokoro-onnx path

1. Parse the script (`gen_audio.cast.parse_script`).
2. Load the cast map. `engine` must be `kokoro_onnx`.
3. Resolve each turn's speaker id to `voice`, `lang`, and `speed`.
4. Resolve a legacy pack id or a `voice_id` descriptor. A descriptor can provide a weighted style-vector blend and a Misaki config.
5. By default call `Kokoro.create_timed(text, ...)` once per turn. The Misaki path passes `is_phonemes=True`; `stream_described` and `stream_with_g2p` expose `create_stream` without inventing file output.
6. Validate the fork's finite/non-empty output and concatenate mono float audio with `gap_s` seconds of silence. If a later turn reports a different sample rate, that turn is resampled to the first turn's rate before the join.
7. Record absolute phoneme timings when the graph exposes a duration output. Older timing-free graphs return an empty list.
8. Optionally run the publish chain (`improve_publish=True` or `--improve`).

The synth CLI writes a float32 WAV when `--improve` is off, because PCM_16 clips anything outside [-1, 1] and the publish chain has not run yet. With `--improve`, the file is PCM_16 at 24 kHz after the peak has been brought to about 0.89.

kokoro-onnx v1 reports 24 kHz. The code keeps whatever rate `create` returns, and the publish chain is still what forces the 24 kHz deliverable. That matters for WAVs that did not come from Kokoro.
`continuous=True` is available only on a duration-export graph; the fork raises
before synthesis when that capability is missing. `trim`, sentence/clause pauses,
explicit vocabulary, eSpeak paths, provider selection, and Misaki are first-class
CLI/MCP options. Invalid or non-finite audio and invalid duration vectors are
errors from the fork, not inputs to the publish chain.

Paths:

* `--model` or `GEN_AUDIO_KOKORO_MODEL`
* `--voices` or `GEN_AUDIO_KOKORO_VOICES`
* `--vocab` or `GEN_AUDIO_KOKORO_VOCAB`
* `--provider` or `ONNX_PROVIDER`

There is no model download step. A missing file raises `FileNotFoundError` before the optional package is imported. A missing install raises `ImportError` telling you to install `gen-audio[kokoro-onnx]`.

The example cast map uses `af_heart` and `am_michael` for speakers 1 and 2. Those are Kokoro v1 voice ids. kokoro-onnx raises if the loaded voice pack does not contain the id. The same file also names a VibeVoice speaker and a character-to-voice table for other frameworks. That layer is documented in [VOICES.md](VOICES.md).

Kokoro and `kokoro_onnx` speeds are checked against 0.5–2.0 at cast-map load, which is the range kokoro-onnx asserts. Other frameworks accept a finite speed greater than 0 and at most 4 so an older map that always wrote `speed` still loads. That number is not their synthesis parameter.

### Kokoro PyTorch path

`KokoroTorchSession` loads one `KModel` and reuses it across the script's
language pipelines. `GEN_AUDIO_KOKORO_TORCH_CONFIG` plus
`GEN_AUDIO_KOKORO_TORCH_WEIGHTS` select local checkpoint files; both must be
set together. `GEN_AUDIO_KOKORO_REPO` chooses the Hugging Face repository when
those local files are absent. A `.pt` voice under `GENAID_VOICES_DIR`, or a
weighted tensor from a descriptor, is passed directly to `KPipeline`.

With `GEN_AUDIO_ALLOW_HF_DOWNLOAD=0` (the node default), `HF_HUB_OFFLINE` and
`TRANSFORMERS_OFFLINE` are scoped around model and voice loading. Missing cache
entries fail loudly; a network fallback is never silent. The renderer defaults
to CPU and allows `auto`, `cuda`, `cuda:N`, or `mps` only through
`GEN_AUDIO_KOKORO_DEVICE`. Explicit CUDA/MPS requests are refused when that
device is unavailable.

## 24 kHz publish path

Podcast delivery in this toolkit is mono, 24 kHz. `improve()` is the only function that defines that deliverable. Cube revision does not resample and does not replace this chain. `improve(profile="agentvoice_24k")` is the shared synthesis-and-clean path for recovered AgentVoice audio and generated speech; `adapters.synthesize_and_clean()` applies it after any registered synthesis engine.

`PUBLISH_SAMPLE_RATE` is 24000. Resampling uses `scipy.signal.resample_poly` with the integer up/down ratio of the two rates.

Float arrays inside the library are amplitude units, about [-1, 1]. `read_wav` asks soundfile for float32. Integer arrays passed straight into `as_mono` are divided by the integer full-scale value.

`write_wav` defaults to PCM_16. A 0.89 peak can move by about one 16-bit step on the way back in. Pass `subtype="FLOAT"` if you need the float32 samples preserved. The AgentVoice profile instead targets −22 dBFS RMS with a −3 dBFS peak ceiling.

## Improve pipeline order

The order is intentional. Do not reorder the stages in callers by running them ad hoc and calling the result "the publish chain".

1. **Trim leading and trailing silence.** Threshold defaults to −40 dB relative to that file's peak, so a quiet take is not judged against full scale. 30 ms is put back on each cut when those samples exist, so a soft consonant on the edge is less likely to be clipped. Samples between the first and last loud sample stay, including pauses.
2. **High-pass at 70 Hz.** Butterworth order 2, zero-phase (`sosfiltfilt`, so the magnitude response is applied twice). This runs before peak normalization so a low-frequency thump does not decide the gain. Speech at a normal fundamental is above this cutoff; the stage is a rumble trim, not a telephone filter.
3. **Peak normalize to 0.89 linear.** That is about −1.0 dBFS (`20 log10(0.89)`). Silence (peak under `1e-12`) is left alone, but the trim stage already refuses an all-silent file.
4. **Resample to 24 kHz.** Last, so every engine lands on the same grid. The resampler can move the peak a little. The 0.89 target applies to the pre-resample signal.

The `agentvoice_24k` profile keeps the same trim/high-pass/resample boundaries but inserts a phase-preserving presence profile: +2 dB at 200 Hz, −2.5 dB at 650 Hz, and +2.5 dB at 2.5 kHz. It records spectral entropy, flatness, centroid, crest factor, speech contrast, and energy ratios before and after cleanup. `realtime_spectral_entropy()` performs the same bounded calculation on the newest 250 ms for streaming decoders. These are deterministic acceptance measurements, not a MOS score.

Kokoro and Kokoro-ONNX emit waveforms and can use either profile through `--improve`. VibeVoice emits 24 kHz PCM and uses the same profile through `adapters.synthesize_and_clean()` or the generation pipeline. Misaki is G2P-only; it improves Kokoro pronunciation but never emits or cleans an audio waveform itself.

An empty file, a non-finite sample, or a file that is entirely under the trim threshold raises `ValueError` instead of writing a substitute tone.

## Spectrogram panels

`spectrogram.py` writes PNGs with matplotlib's Agg canvas (no window is opened).

* `write_spectrogram` — one magnitude spectrogram.
* `write_before_after_panel` — before on the top row, after on the bottom.

NFFT is 1024 when the buffer is long enough, otherwise 256. Fewer than 256 samples raises. The plot is a visual check of the render and of the publish chain. It is not a MOS and it does not identify which engine produced the file.

Use the raw concatenation as "before" and the `improve` output as "after" when you want to see the publish chain. `--improve` on the synthesizer collapses that pair into one file; leave it off if you want both.

## Cube revision sketch

`cube_revision.py` measures three numbers and may apply one signal op at a time.

| Name | Definition in this repo |
| --- | --- |
| inv-HDR | `rms / peak`, the inverse of the linear crest factor. `hdr_db` is `20 log10(peak / rms)` when both are positive. |
| BW95 | Hertz between the 2.5 and 97.5 percentiles of Hann-weighted rFFT power (the central 95% of spectral power). |
| clip fraction | Fraction of samples with absolute value ≥ 0.99. |

Candidate ops, in priority order, using the default thresholds:

| Condition | Op | What it actually does |
| --- | --- | --- |
| clip fraction > 1e-4 | `reduce_clip` | Scales the buffer so the peak is 0.89, then clips to that range. It does not rebuild flattened peaks. |
| inv-HDR > 0.45 | `expand_crest` | Multiplies samples below 0.35×peak by 0.55. A buffer that sits entirely on the peak does not change. |
| inv-HDR < 0.08 | `lift_body` | Applies a 0.75 power curve to the normalized magnitude and restores the original peak. Zeros and the peak sample stay put. |
| BW95 < 2500 Hz | `widen_band` | Mixes in a 1.8 kHz high-passed copy (mix 0.35) and restores the original peak. A pure tone has no energy to reveal, so its spectrum does not grow. |

After an op changes the samples, the three measurements are taken again. An op that does not change the buffer is skipped. The loop stops at 4 successful changes, or sooner when nothing left in the candidate list has an effect.

The 3D plot places a point at `(inv_hdr, bw95/nyquist, clip_frac)` before and after. That is the "cube": three axes in about the unit range, not a graphics scene and not an HDR image format.

These thresholds are knobs on `CubeThresholds`. They are not a broadcast specification.

Run the publish chain when you need the 24 kHz deliverable. Run cube revision only when you want this measurement-driven pass. They are not stacked inside one function.

## Durable artifacts

Scratch directories (`/tmp`, Ray worker local disks, `tempfile.TemporaryDirectory`) go away when the process or the node does. The WAV, the spectrogram PNGs, and the JSON manifest are the artifacts worth keeping.

* Pass `--artifact-dir`, or set `GEN_AUDIO_ARTIFACT_DIR`.
* `publish_copy` copies a finished file into that directory.
* If neither is set, the CLI leaves the file at the `-o` path you named. Pick that path on durable storage yourself.

Do not point the artifact directory at a folder you then commit. Generated audio and model weights are gitignored.

## Module map

| Module | Role |
| --- | --- |
| `cast.py` | Script parser and cast map |
| `voices/` | Voice descriptors, framework registry, catalog, adapters |
| `synth_kokoro_onnx.py` | kokoro-onnx multi-turn render |
| `improve.py` | Publish chain and its stage functions |
| `spectrogram.py` | PNG helpers |
| `cube_revision.py` | Metrics, serial ops, cube scatter |
| `compare.py` | Score existing files |
| `engines.py` | Compare-list text |
| `serve.py` | Per-node URL builder and health JSON |
| `agentyankers/` | AgentYankers rundown mix: VibeVoice commentary, beds, spectrogram, cube revision, optional `genaid_audio.agentyankers` import |
| `audio_io.py` | WAV read/write, mono float |
| `artifacts.py` | Copy out of scratch |
| `cli/` | argparse entry points used by `scripts/` |
| `shows/agent_yankers/` | Agent Yankers premise, marks, consent gate, session plan, voiceover cues, genaid episode manifest |

`scripts/*.py` insert `src/` on `sys.path` so a checkout runs without an editable install, as long as the dependencies are present. Console scripts (`gen-audio-synth`, and the rest) come from `pip install`.

## Desktop shell

`apps/desktop` is a Vite + TypeScript viewport. `apps/desktop/src-tauri/Cargo.toml` pins the DarbotLM Tauri shell and CEF runtime to `3.0.0-alpha.7`. Its MCP IPC status returns the loopback address and boot credential for an owned listener only after an authenticated initialize proves the child's boot nonce. Debug IPC also provides the fixture commands. `run_fixture_improve` writes a fixture tone into the process work directory and calls `scripts/improve.py` without accepting a shell string.

The browser checker in `apps/desktop/src/validate.ts` enforces the same honesty rules as `gen_audio_core::cards`: fixture visuals, `sampleScript: true`, unprobed versus probed serve rows, connector ids, and benchmark notes that say the figures were not remeasured. A rejected document replaces the board with that error. An empty card list keeps the empty-state sentence. Cards are validated again in `gen_audio_core::cards` before a document is treated as renderable. `SpectrogramPanel` and `Cube3D` must set `source` to `fixture-tone` and `notPodcast` to true. `BenchmarkCompare.measuredHere` must be false. Figures in the example board are copied from the 2026-10-06 compare notes (`gen_audio_core::benchmark`) and are not recomputed here. Inverse-HDR is not a publish ranking: those notes preferred the wider VibeVoice final even when Kokoro's inv-HDR rose more.

The setup pane draws a browser DFT of the voice profile, including up to eight personas, the Voice model, duration and loaded engine. The demo pipeline cube uses a sine fixture. During playback, Studio and Video share the selected WAV's media clock. The desktop can measure its spectrogram directly and load the matching cube JSON. The [eight-layer guide](EIGHT_LAYER_AUDIO.md) explains how to inspect the measurements.

For saved recordings, `library_list` in `crates/gen-audio-mcp/src/control.rs` exposes available `durationMs`, `sampleRateHz`, `channels`, `wavBytes` and `wavSha256` from the asset record. When a listener omits duration, sample rate or channels, `apps/desktop/src/main.ts` requests `asset_resolve`. The desktop converts duration to seconds for playback and updates it from the media element once loaded.

Saved clips appear newest first. `savedAt` is the WAV modification time in Unix milliseconds, so editing a caption file leaves the order unchanged. A clip without a timestamp follows dated clips. When loading a saved WAV, the desktop checks its size and SHA-256 against the available catalog fields before creating a playback URL. If either check fails, playback reports the mismatch.

### Desktop caption files

Studio reads `captionCards` and `captionReview` from `apps/desktop/public/library/manifest.json` for eight built-in clips. The offline review used Whisper base.en, Whisper small.en and Wav2Vec2 ASR Base 960h. Four tracks used the script and audio, and four used audio consensus. Nine additional reviewed tracks were local to the development library. These files stay with their saved recordings.

For a saved recording, place `captions.json` beside `fitted.wav`. A minimal file for one two-word caption looks like this.

```json
{
  "captionCards": [
    [[0, 320, "Play"], [320, 850, "again."]]
  ]
}
```

`apps/desktop/src/video.ts` accepts up to 10,000 cards of 1–128 words each. Each word is a `[startMs, endMs, text]` tuple. Use nonnegative integer milliseconds from the start of the clip, positive intervals in order across cards, no overlaps, and nonblank text up to 256 characters. Check that the final word ends within the recording.

Optional `captionReview` records `models`, `source` and `spellChecked`. Studio reads this provenance without running transcription or spell checking during playback. **Data** shows the current card and playhead. **Schema** describes that live object, which includes the card number and preview in addition to the stored words.

## Connectors

| Surface | Crate / binary | Session | Live behavior |
| --- | --- | --- | --- |
| MCP | `gen-audio-mcp` | None. `initialize` stores nothing. Desktop-owned HTTP adds a header-only bearer credential and a boot-nonce proof while HTTP remains stateless: `X-Gen-Audio-Stateless` is set and `Mcp-Session-Id` is not. `GET /ready` is listener readiness (`speech: false`). `GET /control/stream` is an authenticated short SSE snapshot of the process-local command ring, not a client session. | Tools call the Python CLIs, write a fixture tone, or queue a UI command. Flip, harvest, and progress events are on that ring. Harvest reads sidecar counts only. `cube_layers` omits point clouds and absolute paths. UI tools do not invent speech. Synth progress is `running`, `refused`, or `unavailable` until a result sets `synthesizedSpeech` true. |
| ACP | `gen-audio-acp` | In-memory `sessionId`, required by ACP, dropped on `session/cancel`. | `health` / `status` return connector health. Other prompts call MCP voice-profile and UI tools and emit `tool_call` updates. It does not call vendor APIs and it does not invent speech. |
| Harness | `gen-audio-harness` | None. JSONL trace on stdout. | Skips synth. Optional fixture and Python improve. |
| Copilot | `gen-audio-connectors` | None | GitHub Models `POST /inference/chat/completions`, or `COPILOT_STUDIO_ENDPOINT` if you set one. Not the in-IDE Copilot SDK. |
| Claude | same | None | Anthropic Messages API. `claude -p` only when `GEN_AUDIO_CLAUDE_CODE_CLI=1`. |
| GPT | same | None | OpenAI-compatible chat completions. |
| Gemini | same | None | `generateContent`. The key is a header, not a query parameter. |

Vendor calls also require `GEN_AUDIO_CONNECTOR_LIVE=1`. Without it, a present token is reported as `token_present` and `complete` stays a mock envelope. With it, health is `configured` and deliberately not authenticated until a real completion succeeds; possessing a token is not a vendor liveness probe. Redirects are disabled so a `Location` header cannot carry `Authorization` to another host. Model ids reject `..` and `/`. Tool paths from MCP reject absolute paths, drive-letter paths (`C:\...`), UNC paths, and `..`. User-supplied repo reads are only `examples/` and `voices/`. Python scripts are an exact trusted list. Writes are a single file name inside the process scratch, and reads only succeed for files this process created. Model files for synth must live under `GEN_AUDIO_MODEL_DIR`. Python child processes do not inherit vendor API keys. Vendor URLs must be `https` to a public host, or `http` on `127.0.0.1` / `localhost` exactly (`http://127.0.0.1.evil.com` is rejected). `serve_health` with `probe=true` only contacts loopback, `10.1.8.70`, or `GEN_AUDIO_PROBE_HOSTS`.

## Agent Yankers

`gen_audio.shows.agent_yankers` plans one show. It does not open LiveKit, load PersonaPlex, or synthesize host lines. The call runner refuses a mark that lacks a recorded opt-in from both the caller and the mark, and it refuses before the transport is probed. `is_agent` is stored on the mark and copied onto call segments. It does not replace that check. The episode document (`schemas/shows/agent_yankers/episode.v1.schema.json`) is what genaid walks: `segments` in order, skipping `status: planned`. Field-by-field instructions are in [AGENT_YANKERS.md](AGENT_YANKERS.md).

## Work directory

`GEN_AUDIO_WORK_DIR`, or a fresh `0700` directory under the system temp dir. It must not be the repository, a parent of the repository, the home directory, or the temp root. Fixture WAVs and Python outputs go there. They are not podcast renders. Do not commit that directory. Loopback MCP shares that scratch across tool calls in one process so `fixture_tone` can feed `improve`. A non-loopback bind (`GEN_AUDIO_MCP_HTTP_ALLOW_REMOTE=1`) uses a fresh scratch per connection and deletes it when the response is sent, so remote clients cannot read each other's files. The scratch is explicit data flow, not an MCP session id.

`master_audio` accepts only issued scratch basenames and requires a non-silent, mono 24 kHz PCM16 WAV of at most 600 seconds. It never overwrites the source or an existing output. The core module runs FFmpeg directly (never through a shell) with fixed high-pass, low-pass, compressor, and two-pass `loudnorm` stages targeting -16 LUFS, -1.5 dBTP, and LRA 4. A cumulative 120-second deadline, four-process capacity, byte caps, and source/output integrity checks bound the operation. `GEN_AUDIO_FFMPEG` may name `ffmpeg` on `PATH` or an absolute trusted executable; a missing executable is a refusal, not a fallback. A separate final measurement must pass before the WAV and its JSON report are published without clobbering. Reports contain only scratch basenames, hashes, measurements, and fixed-profile validation; they carry `processedAudio: true`, `verifiedAudio: true`, and `synthesizedSpeech: false`. Paths and child stderr never appear in MCP errors.
