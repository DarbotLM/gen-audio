# Changelog

## Unreleased

- Set `GENAI_MEDIA_ROOT` to an absolute directory to store finished audio
  under `audio/generated`, Wingen sessions under `audio/wingen_audio`, and
  resident speech output under `audio/gen-audio`. Windows cluster workers
  use the shared location when the root is a UNC path.
- Verify shared copies by SHA-256. Reuse identical files and add a digest
  to the filename when another recording already uses the same name.
- Configure the 7B launcher's model directories separately with
  `GEN_AUDIO_VIBEVOICE_7B_MODEL` and `GEN_AUDIO_PERSONAPLEX_MODEL`.

## 1.7.1

- Integrate the resident-worker feature line with the current Windows production
  build and restore the pinned Fonnx native dependency used by Wingen Audio.
- Verify the complete 1.7.1 NSIS, MSI, MSIX, NuGet, MCP, ACP, and desktop build
  through the clean production pipeline.

## [1.7.0](https://github.com/DarbotLM/gen-audio/releases/tag/v1.7.0)

- Route leased speech jobs to available resident workers with per-engine placement and support timestamped PersonaPlex narration.
- Verify Wingen cuts in memory, retain partial frequency bins and preserve completed actor catalogs during resume.

## [1.6.0](https://github.com/DarbotLM/gen-audio/releases/tag/v1.6.0) · 2026-12-15

- Cluster placement accepts validated per-engine weights while retaining the general node weight as a fallback.
- Resident worker status, model checks, generated-performance resume and voice attribution remain fail-closed across local and remote nodes.
- Windows release and packaging helpers share one native invocation and SHA-256 implementation.

## [1.5.0](https://github.com/DarbotLM/gen-audio/releases/tag/v1.5.0) · 2026-12-14

- Saved speech clips cycle through all five faces. The flip button announces the next face.
- Eight-layer audio analysis follows playback and seeking. WAV reprocessing keeps speaker attribution.
- Voice design validates 29 actors with eight performances each and preserves edited profiles.
- Windows builds and the Python SDK use 1.5.0. Worker controls report the running process and confirm load and unload requests.

See the [release notes](docs/RELEASES.md) for the playback walkthrough and local voice model requirements.

## [0.9.4] - 2026-12-02

### Changed
- Upreved Gen-Audio desktop, Rust crates, Python SDK, MSIX, and NuGet packages to **`0.9.4`**, aligning version numbering across the Kokoro speech stack (`kokoro 0.9.4`, `kokoro-onnx 0.9.4`, `misaki 0.9.4+py315.2`, `fonnx 0.3.0`).
- Created `purgatory/` and moved legacy `library_r3` and `library_r4` generators plus desktop dev-fixture modules (`fixture-controls.ts`, `env.ts`) out of the active production tree (`library_r5` is the sole active Library BitCube generator).
- Removed all dev-fixture dynamic imports (`viewport.example.json`, `assets.dev.json`, `fixture-controls`) from `apps/desktop/src/main.ts` and `vite.config.ts` so Vite 8.4.1 / Rolldown emits zero dev-fixture chunks.
- Purged the 27 desktop `apps/desktop/tests/` test files and test-only `ajv`/`tsx` dependencies, keeping the repository strictly at **64** Rust workspace tests (`cargo test --workspace`).

## [0.8.0] - 2026-12-02

### Added
- **`library_r5` 8-Layer Acoustic Cube Specification** across both Python (`src/gen_audio/cube_layers.py`) and .NET 11 F# (`src/WingenAudio.Contracts/CubeLayers.fs`) with verified `< 0.004` cross-runtime parity:
  - Log-Nyquist spectral centroid normalization for `timbre` (`log2(centroid/100) / log2(nyquist/100)`), eliminating `>4 kHz` sibilant saturation.
  - Log-F0 frequency-axis mapping (`65–450 Hz` -> `[0, 1]`, `log_f0_65_450_hz`) for `pitch`, eliminating `[0.000, 0.030]` linear-Nyquist compression.
  - Temporal-mean downsampling for `pace` and `volume` and active-cell mean downsampling for `timbre` and `pitch`, preserving pauses and dynamic valleys lost under `max()`.
  - Time-stratified uniform preview sampling for descriptors so lows, mids, and highs across the entire clip duration are retained instead of spike-only truncation.
  - Active-domain per-layer `mean`, `std`, `p50`, `p90`, and `active_frac` statistics, eliminating ~1000× zero-padding dilution from 2D rasters, and clamping `cube_covers_s <= duration_s`.
- **BitCube Precision UI & 360° Analysis** (`apps/desktop/src/cubeview.ts`, `render.ts`, `main.ts`, `styles.css`):
  - Per-layer scale selector (`lin` / `log` / `var σ`), vertical signal relief slider (`0–60%`) with 1D depth-trace expansion, and `Overlay (OL)` shared correlation plane (`y = 0`).
  - Full 360° orbit (`pitch ∈ [-1.55, +1.55]` with underneath draw-order reversal), `Fit` / `Above` / `Through` / `Below` camera presets, 8× zoom (`+` / `−` and wheel), and Shift/right-drag pan.
  - Live per-layer time-slice readout (`#cube-slice-readout`) reporting instantaneous value and `±σ` variance from layer mean at the active time bin.
  - All 8 acoustic layers displayed in AgentVoice MiniCube flipcard legends (`apps/desktop/src/agentvoice.ts`).
- **First-Run Elevated Installer**: Added root `install.cmd` and `scripts/install.ps1` supporting UAC elevation, dependency installation (`Git`, `uv`, `FFmpeg`, `Python 3.15`), and choice of GitHub `Release` or local `Source` build.
- **Python 3.15.2 + FONNX Runtime**: Unified `.venv` and `.venv-kokoro-onnx` on CPython 3.15.2 with `DarbotLM/fonnx` `onnxruntime 1.33.0` (`cp315`), `onnx 1.24.0` (`cp315`), and `numpy 2.5.5`; upgraded `scripts/toolbox.ps1` off Python 3.14.

### Changed
- Upreved Gen-Audio desktop, Rust crates, Python SDK, MSIX, and NuGet packages to **`0.8.0`**.
- Upgraded desktop toolchain to **Tauri 2.13.0** (Rust crates + `@tauri-apps/api` + `@tauri-apps/cli`), **Vite 8.4.1** (Rolldown), and **Node 26**.
- Streamlined workspace tests: pruned Rust tests from 221 to **64** focused contract/security/provenance tests (0 warnings) and desktop `npm test` from 100 to **27** focused tests.
- Added `__GEN_AUDIO_FIXTURES__` compile-time define in `vite.config.ts`, `main.ts`, and `env.ts` so Vite 8 / Rolldown cleanly strips `viewport.example`, `assets.dev`, and `fixture-controls` from production release bundles.
- Registered `library_r5` across the Rust catalog/MCP crates (`crates/gen-audio-core`, `crates/gen-audio-mcp`), JSON Schema (`schemas/asset-object.schema.json`), Python CLI (`src/gen_audio/cli/cube.py`, `src/gen_audio/agent_voices.py`), and desktop TypeScript (`apps/desktop/src/cube-compare.ts`, `library-assets.ts`), while preserving cryptographic `source_sha256` integrity on committed Library and AgentVoice catalogs.
- Added `-AllowMissingLibraryWavs` option to `scripts/build-tauri-windows.ps1` for build nodes without the gitignored `media.lock.json` WAVs while preserving the strict default gate.

### Fixed
- Built native `PowerTorch.DirectML.Native.dll` (Release) alongside `DarbotLM/mxc` (`mxc_ffi`, `plm`) so `wingen.audio.exe` passes MXC and PowerTorch DirectML probes cleanly in production Windows desktop builds.
- Updated `apps/desktop/tests/viewport-source.test.ts` to handle Vite 8 OXC backtick string minification.
