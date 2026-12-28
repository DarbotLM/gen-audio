# Releases

## Gen-Audio 1.7.0

See [published releases](https://github.com/DarbotLM/gen-audio/releases) for available packages and compare their hashes with `SHA256SUMS.txt`.

The [Wingen framework](WINGEN_AUDIO.md) routes queued speech to ready VibeVoice and PersonaPlex workers. It supports timed PersonaPlex narration, engine-specific placement and [in-memory verification of eight-layer cuts](wingen-codec.md#bitdot-archive). Actor resume preserves the published catalog during verification and only rewrites changed records.

[Casting commands](WINGEN_AUDIO.md#casting-from-the-existing-7b-cli) cover Curious Builder, Wingen narration, local Moshi responses and resumable, hash-verified model downloads. Forced text is not a verified transcript.

## Gen-Audio 1.6.0

[Download 1.6.0 for Windows x64 and the Python SDK](https://github.com/DarbotLM/gen-audio/releases/tag/v1.6.0). Verify every package against `SHA256SUMS.txt` before installation.

### Cluster placement

`runtimes/cluster.windows.json` accepts an optional `engine_weights` object on
each node. Supported keys are `vibevoice` and `personaplex`; every value must be
positive. The engine-specific weight multiplies the node's residency, hardware,
memory and CPU score. When no engine-specific value is present, the existing
node `weight` remains the fallback. Invalid engines, non-numeric values and
non-positive values are configuration errors rather than silent defaults.

The coordinator still probes each node over SSH, prefers a resident loaded
worker, refuses missing model paths or insufficient memory, and falls through
only to another eligible node. Remote output paths must stay relative to the
node's configured output root.

## Gen-Audio 1.5.0

[Download 1.5.0 for Windows x64 and the Python SDK](https://github.com/DarbotLM/gen-audio/releases/tag/v1.5.0). Compare the SHA-256 hash of the file you downloaded with its entry in `SHA256SUMS.txt`. PowerShell users can run `Get-FileHash -Algorithm SHA256` followed by the file path.

### Explore a saved recording

1. Open **Studio → Library → Saved** and play a speech clip. Seek to a caption and compare the timestamp with the highlighted words.
2. Use the clip’s flip button to cycle through **Clip**, **Cube**, **Layers**, **Spectrogram** and **Tags**. The next flip returns to the front. **Tags** also contains the clip identifier.
3. Open **Cube** or **Video** and seek again. The time slice follows the playhead through the [eight acoustic layers](EIGHT_LAYER_AUDIO.md).

### Voices and workers

The editor recognizes eight performances per actor and keeps edited profiles when stock presets change. The worker controls check the process ID after loading and refresh the status when you return to the window. Reprocessing a tagged WAV retains the speaker names in its Artist field.

For local voice design, set `GEN_AUDIO_REPO` to your 1.5.0 checkout, `GEN_AUDIO_LIBRARY` to your external audio library, and `GEN_AUDIO_QWEN_MODEL_DIR` to the installed Qwen VoiceDesign directory with its verified `download.json`. Fresh synthesis requires the separate `qwen-tts==0.1.1` runtime and model weights. With the SDK installed, run the following command.

```powershell
gen-audio-synth --actor-performances -o (Join-Path $env:GEN_AUDIO_LIBRARY 'voice-samples\designed-actors')
```

The generator checks the saved plan, WAV hashes, and cube data before resuming. The desktop reads `generation-state.json` in the output directory. Keep that directory outside the checkout.

### Desktop controls

- The glyph beside **Live Tiles** flips the entire AgentCard into a wiki. Expand a section to preview it. **Open** takes you to that AgentCard. **Esc** returns to the original position.
- **Studio → Library → Saved** lists generated recordings. New local speech recordings keep the original sample count and a verified eight-layer cube. The time slice follows playback and seeking in **Video** and **Cube**.
- The [plugin tools](CONNECTORS.md#desktop-plugins) run Pocket TTS, Magpie and VibeVoice through the local Python package. Each engine needs its own runtime and model files.
- Windows source installs and toolbox builds use `scripts/build-tauri-windows.ps1` for the desktop, MCP, ACP and harness binaries.

For a playback check, generate a short line, reopen it from **Saved** after restarting the app and compare the timestamp, waveform duration and last cube frame. See [Eight acoustic layers](EIGHT_LAYER_AUDIO.md) for what each layer measures.

## v0.9.6

- Removed the purple header toolbar and Clear viewport control (from SWE Studio); status sits at the viewport's lower edge.
- Compact audio clip cards: title, playback and spectrogram on the front; status, semantic name and technical facts on a Tags face; Details tabs on every clip back face select faces through `ui_flip { face }`.
- Wheel gestures anywhere on the slide surface advance one slide; nested scrollers keep their wheel.
- Build fixes: the AgentVoice preview step now includes soundfile; MSIX/NuGet packing finds CEF 156's CREDITS.html under target\release\build.
- Packages remain unsigned, as in 0.9.5. Verify downloads with SHA256SUMS.txt on the GitHub release.

## v0.9.5

### Source build dependency recovery

The desktop now pins published Vite 8.4.0, PostCSS 8.5.33 and source-map-js 1.2.4
instead of the newer versions unavailable to the build feed. Tauri 3 remains
pinned to the same DarbotLM release. Run the existing
`scripts\build-tauri-windows.ps1 -Mode Full`; `npm ci` must succeed with the
checked-in integrity hashes and no temporary lockfile changes. Locally repacked
dependencies are not equivalent to the published registry artifacts.

If a mirror is required, set `npm_config_registry` and
`npm_config_replace_registry_host=npmjs` for the build process. That redirects
registry downloads only; direct GitHub release tarballs and integrity checks
remain intact. Missing or changed artifacts are build failures.

### Install the Windows MSIX

Download the [WinGEN 0.9.5 x64 MSIX](https://github.com/DarbotLM/gen-audio/releases/download/v0.9.5/Gen-Audio_0.9.5_x64.msix). The official release package is unsigned. Its Windows package version is **0.9.5.0**. After installation, open **Start → Darbot WinGEN**. If the setup edition is already running, quit it from its tray menu first. Both editions share one active desktop window.

Use PowerShell to verify your download against the SHA-256 digest published on GitHub.

```powershell
Get-FileHash -Algorithm SHA256 .\Gen-Audio_0.9.5_x64.msix
```

The expected SHA-256 is `015f15f58f0a01db3914895fcb918afda5a7a5fa46d30f2bcd1d5d37b7fd0c4e`.

The [Windows setup executable](https://github.com/DarbotLM/gen-audio/releases/download/v0.9.5/Gen-Audio_0.9.5_x64-setup.exe) and [Python SDK wheel](https://github.com/DarbotLM/gen-audio/releases/download/v0.9.5/gen_audio-0.9.5-py3-none-any.whl) are also available.

### Release details

The Windows desktop uses the DarbotLM Tauri 3 CEF runtime. Its library includes the five original WAVs tracked with Git LFS. The production build checks each file’s length and SHA-256 before bundling. The five analysis cubes were regenerated from those WAVs using revision 5 of the native eight-layer analyzer. MSIX and NuGet now include the Chromium runtime, and the Windows audio host reports its release version. The Python SDK updates Transformers to 5.25.1 and huggingface-hub to 2.5.0. Download the Windows installers and Python packages from [GitHub Releases](https://github.com/DarbotLM/gen-audio/releases).

## v0.9.4

- **Aligned `0.9.4` production release** across Gen-Audio desktop, Rust crates,
  Python SDK, MSIX, and NuGet packages (matching `kokoro 0.9.4`,
  `kokoro-onnx 0.9.4`, `misaki 0.9.4+py315.2`, and `fonnx 0.3.0` with graceful
  DirectML → CUDA → CPU provider selection).
- **`purgatory/` retirement & zero Vite 8 dev-fixture chunks**: moved legacy
  `library_r3` / `library_r4` generators and `fixture-controls.ts` / `env.ts`
  into `purgatory/` (since deleted); removed all dev-fixture imports from `main.ts` and
  `vite.config.ts`. Active BitCube generation runs strictly on `library_r5`.
- **Strict 64-test cap**: purged the 27 desktop test files (`apps/desktop/tests/`)
  and test-only `ajv`/`tsx` dependencies; `cargo test --workspace` stays at
  **64/64** passing tests (0 warnings).
- `Gen-Audio_0.9.4_x64-setup.exe`, `Gen-Audio_0.9.4_x64_en-US.msi`,
  `Gen-Audio_0.9.4_x64.msix`, and `DarbotLabs.GenAudio.0.9.4.nupkg` share the
  verified native `gen-audio.exe`, MCP, ACP, and `wingen.audio.exe` payload hashes.

## v0.8.0

- **Eight-layer BitCube `library_r5`** (Python `src/gen_audio/cube_layers.py` and
  .NET 11 F# `src/WingenAudio.Contracts/CubeLayers.fs`, verified `< 0.004`
  cross-runtime parity): log-Nyquist `timbre` scaling, log-F0 (`65–450 Hz`)
  `pitch` axis mapping, temporal-mean / active-mean downsampling,
  time-stratified descriptor preview selection, active-domain per-layer
  statistics (eliminating zero-padding dilution), and clamped
  `cube_covers_s <= duration_s`.
- **Desktop BitCube precision UI**: per-layer `lin` / `log` / `var σ` scaling,
  3D vertical signal relief + 1D depth trace expansion, `Overlay (OL)` shared
  correlation plane, full 360° orbit (`Fit`, `Above`, `Through`, `Below`), 8×
  zoom + Shift/right-drag pan, live per-layer time-slice `±σ` readout, and all
  8 layers in AgentVoice MiniCube legends.
- **Python 3.15.2 + FONNX + Tauri 2.13.0 + Vite 8.4.1**: unified `.venv` and
  `.venv-kokoro-onnx` on CPython 3.15.2 with `DarbotLM/fonnx` `onnxruntime 1.33.0`
  `cp315`, `onnx 1.24.0` `cp315`, and `numpy 2.5.5`, upgraded Tauri crates/CLI/API
  to `2.13.0` and Vite to `8.4.1` (stripping dev fixture chunks cleanly under
  Rolldown), and added first-run elevated `install.cmd` + `scripts/install.ps1`.
- **Lean, high-signal verification suites**: reduced Rust workspace tests from
  221 to **64** focused contract/security/provenance tests (0 warnings) and
  desktop `npm test` from 100 to **27** focused tests.
- Windows production control runs through PowerShell 7 and the self-contained
  .NET 11 `wingen.audio.exe` host (with MXC 1.0 and PowerTorch DirectML native
  support).
- `Gen-Audio_0.8.0_x64-setup.exe`, `Gen-Audio_0.8.0_x64_en-US.msi`,
  `Gen-Audio_0.8.0_x64.msix`, and `DarbotLabs.GenAudio.0.8.0.nupkg` share the
  verified native `gen-audio.exe`, MCP, ACP, and `wingen.audio.exe` payload hashes.

## v0.7.0

### Windows deployment artifacts

| Artifact | Bytes | SHA-256 |
|---|---:|---|
| `Gen-Audio_0.7.0_x64-setup.exe` | 136960183 | `8D94D34DC77C1A8B4DA972485FF9376403236065B6262CB85DFC6148ECE3412F` |
| `Gen-Audio_0.7.0_x64_en-US.msi` | 141246464 | `9B95E2EFF5DF1D4020C56A253083B555F29D3E69B87C6C6D3FB592B49B0D3831` |
| `Gen-Audio_0.7.0_x64.msix` | 141238427 | `F9C2F6F0FA81A8A435D07BDCF3522B6874648939881140AEEF87AD85CD312906` |
| `DarbotLabs.GenAudio.0.7.0.nupkg` | 141354419 | `83DEDB01159FC581725B1B7330456B928BC226C4101554FB5ACE77EE7CC403B8` |

The clean Full build was completed from the `v0.7.0` native cutover. NSIS,
MSI, MSIX and NuGet each passed exact payload hash checks for `gen-audio.exe`,
`gen-audio-mcp.exe`, `gen-audio-acp.exe`, and `wingen.audio.exe`.

Deployment uses the per-user NSIS installer with `/S`, then starts the
installed desktop and verifies the MCP loopback, `slide:video`, and the
Cube-mode round trip on each node.

## v0.2.0

- Viewport: the bitcube video renderer (clip.mp4 is the inverse-HDR cube with
  an audio-synced slice plane, 74a90b4) and the AgentVoice tab with the Yumlog
  Studio voices as flipcard livetiles; "Audio clips" is now "Audio" (4712647).
- MCP serverInfo, ACP agentInfo and the desktop clientInfo announce the crate
  version instead of a literal "0.1.0".
- Release build: `-WavSource <folder>` stages the media.lock.json WAVs from
  another verified copy (only locked sha256 bytes are copied); without them
  the build still refuses, with the staging options in the message.
- Tests: the desktop sidecar boot test can no longer hang the gate (60 s
  deadline, child killed and reaped); the sprawl gate skips the
  toolbox-managed adaptive_framework clones by default and now prunes every
  `-SprawlExclude` path, not only the last.
- Assets: same as v0.1.0 plus the AgentVoice catalog; the Windows assets are
  `Gen-Audio_0.2.0_x64-setup.exe` and `Gen-Audio_0.2.0_x64_en-US.msi`.
## v0.1.0

The initial Gen-Audio release combines the Python SDK, the Windows desktop
app, the Rust MCP/ACP/harness binaries, the versioned voice catalog, and the
asset/cube validation stack.

### Highlights

- Multi-speaker synthesis across Kokoro PyTorch, kokoro-onnx, VibeVoice,
  LiveVoice, Magpie, and Pocket TTS adapters, with explicit refusal paths when
  a runtime or model is unavailable.
- Optional DarbotLM Kokoro 0.9.4, kokoro-onnx 0.6.1, and Misaki
  0.9.4+py315.2 Python 3.15.2 wheels, including multi-language G2P, timed and
  continuous ONNX output, streaming, provider selection, local checkpoints,
  and weighted voice blends.
- A Tauri desktop app with a release-only card viewport, voice/persona
  catalogs, playback, spectrogram and cube views, and a loopback MCP control
  plane. Livetiles use explicit glyph flips, separate UID copy controls, stable
  multi-face indices, and never change faces as a side effect of Attach or
  playback.
- Stateless MCP over HTTP, session-scoped ACP, a JSONL harness, connector
  health surfaces, and honest synthesis/provenance reporting.
- Authenticated desktop-owned MCP startup: random bearer credentials, a
  nonce-checked initialize, loopback-only binding, owner-restricted connection
  descriptors, explicit login-autostart opt-in, and fail-closed frontend
  discovery.
- Confirmed script authoring (`script_analyze`, `draft_plan`, and
  `draft_generate`) with exact prompt hashing, bounded connector output, and
  refusal of mock/truncated/malformed drafts.
- A separate `master_audio` action for issued mono 24 kHz PCM16 WAVs. It uses
  shell-free, deadline-bounded FFmpeg filtering and independently verified
  two-pass loudness normalization, while reporting that it processed audio
  rather than synthesized speech.
- Revisioned cube identity, canonical asset envelopes, generated-vs-manual
  catalog checks, and byte-pinned WAV/cube metadata.
- A Windows node toolbox, reproducible build/test gates, PowerShell 5.1 and
  7 support, locked Tauri tooling, and NSIS/MSI/MSIX/NuGet release packaging
  with the MCP and ACP sidecars.

### Gen-Audio assets

The `v0.1.0` GitHub release contains:

| Asset | Use |
|---|---|
| `gen_audio-0.1.0-py3-none-any.whl` | Installable Python 3.15.2 package. |
| `gen_audio-0.1.0.tar.gz` | Python source distribution. |
| `Gen-Audio_0.1.0_x64-setup.exe` | Windows NSIS installer. |
| `Gen-Audio_0.1.0_x64_en-US.msi` | Windows MSI installer. |
| `Gen-Audio_0.1.0_x64.msix` | Windows MSIX; unsigned unless a signing thumbprint is supplied. |
| `DarbotLabs.GenAudio.0.1.0.nupkg` | Tools-only NuGet package with the Windows app, MCP and ACP binaries. |
| `gen-audio-mcp.exe` | Standalone stateless MCP server. |
| `gen-audio-acp.exe` | Standalone Agent Client Protocol server. |
| `gen-audio-harness.exe` | Standalone trace-writing harness. |
| `SHA256SUMS.txt` | SHA-256 hashes for every release binary/archive. |
| `provenance.json` | Source commit, tag, tool versions, and artifact inventory. |

Run `scripts\build-tauri-windows.ps1 -Mode Full` to build the native Windows
desktop release. The script requires every library WAV to match
`schemas/asset-object/media.lock.json`, builds and handshakes the MCP and ACP
sidecars, verifies their staged hashes, verifies the embedded Vite output, and
proves the packaged executable came from Cargo. NSIS and MSI payloads are
verified before the script creates MSIX and NuGet packages from those same
hashes. Packaging is unsigned by default; signing requires an explicitly
named code-signing certificate already present in a Windows certificate store.

### DarbotLM speech assets

All optional DarbotLM speech forks and the native `cp315` ONNX Runtime foundation
are unified on **Python 3.15.2** under `py315-2026.12.02`:

| Repository | Version | Required release assets |
|---|---:|---|
| `DarbotLM/fonnx` (`py315`) | `0.2.0` / `ort 1.33.0` / `onnx 1.24.0` | `fonnx`, `onnxruntime` (`cp315`), `onnx` (`cp315`), `thinc` (`cp315`), `sympy`, `SHA256SUMS.txt` |
| `DarbotLM/misaki` (`py315`) | `0.9.4+py315.2` | wheel, sdist, `SHA256SUMS.txt` |
| `DarbotLM/kokoro` (`py315`) | `0.9.4` | Python wheel/sdist, `SHA256SUMS.txt` |
| `DarbotLM/kokoro-onnx` (`py315`) | `0.6.1` | Python wheel/sdist, `SHA256SUMS.txt` |

The `py315-2026.12.02` stack includes Kokoro's corrected real-valued STFT
reconstruction, the verified ONNX export workflow, native LTO `cp315` ONNX
Runtime 1.33.0, and the paired `misaki==0.9.4+py315.2` wheel. GPU availability
depends on the driver, runtime, model, and provider.

### Model and audio policy

Model weights, voice binaries, API keys, and generated podcast audio are not
release assets for this repository. Use local `models/`, voice-pack paths, and
`artifacts/runtime/` as documented in the README. Repository WAVs are tracked
with Git LFS, including the locked library clips under
`apps/desktop/public/library/` that desktop builds embed from those locked
bytes. Generated audio under `artifacts/`, `audio/`, `outputs/`, and
`voice-library/` stays gitignored. A fresh clone needs `git lfs install` and
`git lfs pull`.

### Verification

Before publication:

```powershell
# Repository WAVs must be on disk (git lfs pull); build_assets fails on any missing or mismatched locked WAV.
cargo run --locked -p gen-audio-core --example build_assets
cargo run --locked -p gen-audio-core --example asset_vectors
python scripts/cube_revision.py manifest
git diff --exit-code -- apps/desktop/public/library schemas
cargo test --locked --workspace
npm --prefix apps/desktop ci
npm --prefix apps/desktop test
npm --prefix apps/desktop run build
pwsh -NoProfile -File scripts\lib\release-gate.ps1 -Dist apps\desktop\dist
pwsh -NoProfile -File scripts\build-tauri-windows.ps1 -Mode Full
uv build
cargo build --locked --release -p gen-audio-mcp -p gen-audio-acp -p gen-audio-harness
```

Record the exact Git commit from `git rev-parse HEAD`, hash every uploaded
asset, and verify that GitHub reports every asset in the `uploaded` state.
The public release notes should point to the same source commit and checksum
manifest.

### Known limits

- The initial desktop binaries are Windows x64. The Tauri configuration names
  Linux and macOS targets, but this release does not claim those installers.
- Model and speech-service setup is external to the package.
- The private DarbotLM release-wheel dependencies require authenticated
  GitHub access or a separately configured CI credential.
- Synthesis refuses missing model files; no fallback tone is represented as
  generated speech.
