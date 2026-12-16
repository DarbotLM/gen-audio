# Eight acoustic layers for the DARBOT learner

The display has nine surfaces. Layer 0 is the WAV spectrogram. Layers 1–8 are synchronized descriptors, each answering a different question about the same recording. Decode a compact audio payload to regenerate samples for playback. Eight descriptor values alone cannot identify a waveform. For example, reversing the polarity of every sample changes the waveform while leaving magnitude spectra, RMS levels, and periodicity estimates unchanged.

## Check a voice and follow its captions

1. Open **AgentVoice → Open studio**. The expanded equalizer plots eight frequency bands across 64 time slices behind the controls. Hollow markers show the source. Filled markers show the playback version. Play or seek to move the slice and read the levels under the sliders. Compare the original before saving a variation. This FFT view measures signal levels in dBFS. The casting cube on the card back uses the eight acoustic descriptors described below.
2. On **Video**, select **Cards** for groups of up to eight words or **3D Words** for individual shapes. **From start** and **From end** let you read along the time axis. The colored stamps on the timeline mark caption starts. The green fill tracks playback.
3. Open **Studio → Closed captions → BitNet → Check with BitNet Voice** for a fresh local transcript. The desktop uses the separately installed VibeVoice-ASR-BitNet runtime. Set `GEN_AUDIO_BITNET_HOME` to the absolute installation directory. Local Cargo builds also recognize a sibling `bitnet-voice` checkout. Put the decoder in `build/bin` and both GGUF files together in `models/vibeasr` (the default setup location) or `models`. The decoder processes short sections of up to ten seconds. The edit count compares the result with the existing captions and leaves their timings intact. Grading recognition requires an independent reference transcript. Translation requires a separate target-language reference.
4. Close the main window during playback to keep the compact player onscreen. Use **Restore** to return to the workspace at the same position.

## Hear a plugin briefing and run a local check

Open **Plugins** to generate spoken summaries locally using Kokoro. Each card reports the plugin's purpose and setup state. **Regen** checks the current state and renders the briefing again. A working briefing for a provider can still report that the provider needs credentials.

Open **ACP → Details & tools → Pipeline**. Review the steps and choose **Run pipeline**. The default sequence checks connector health and reads the viewport. A successful run reports two completed steps. Use **Tools** for individual requests and **Front** to return to playback. The MCP card is on **Pipeline**.

## Rotate an AgentVoice cube

Flip a card on **AgentVoice**. **Casting · 8** opens the eight layers measured from that voice’s packaged synthetic casting sample. Play or seek on either face of the card. Both faces share the editor’s player. A translucent plane follows the current time through the cube and a line tracks it over the spectrogram. The lower-left clock shows elapsed playback time.

The cube measures the original casting WAV. The time slice follows the fraction played when edits change the duration. Changing EQ or loading another recording into the editor does not remeasure the casting sample.

Drag to orbit, Shift-drag to pan and use the wheel over the plot to zoom. With the plot focused, the arrow keys rotate, Shift and arrows pan, plus and minus zoom, and Home resets the view. Choose **Top down**, **Head on**, **Rotated** or **Exploded** from the camera menu. **Fit** resets the camera. Select a layer to hide or restore it, Shift-click to isolate one, or choose **All** to restore every layer.

**Source** retains the imported cube and speaker appearances. Some archives have four measured layers and a spectrogram reconstruction for playback. The casting sample and archived source are different recordings.

## Full recording grids

The Python CLI and resident workers write `<stem>.cube.json` beside the final WAV. The podcast pipeline writes `cube.json` and `cube.png` for the fitted WAV. The desktop verifies the source hash, sample count, duration, layer order, grid dimensions and digest before publication. The library keeps `fitted.wav`, `cube.json` and a generation receipt under the recording’s identifier. The original sample count determines the duration, rounded to the nearest millisecond with ties rounded up.

The `full_grid` object stores all eight decimated matrices in layer, frequency, time order. Decode `data` from Base64, decompress with zlib and read little-endian 32-bit floats using `shape`. Its SHA-256 covers the decompressed bytes. The decimator averages partial edge blocks over their actual cells, preserving the final time frame and highest frequency bin. The separate `points_preview` keeps drawing costs bounded. `n_points_source` counts measured points passing the layer thresholds before preview selection.

## Check saved recordings

Open a saved recording in Studio to load its tile on **Audio**. The tile measures its spectrogram from the WAV. If the recording has a matching cube, the tile also draws the eight layers. Flip the tile to read recording details under **Tags**.

### Check or fill missing cubes

From the checkout root, use the Python environment containing the audio dependencies. The first command checks the packaged AgentVoice samples. For the second, replace `<library>` with the folder containing `catalog.json` and `generated`.

```sh
python scripts/cube_revision.py agentvoice
python scripts/cube_revision.py saved "<library>"
```

Both commands are read-only by default. They check the WAV against its catalog and verify the source hash, eight layers, preview and time coverage of each cube. A missing or invalid cube reports the recording identifier and returns a nonzero exit code.

Append `--write` to create missing `persona-samples/<alias>.cube.json` or `generated/<id>/cube.json` files. The command checks the source hash again before publishing each cube with a hard link on the same filesystem. It leaves existing cubes, WAVs and captions untouched. Restart the desktop app to refresh the library.

## Inspect a Recording

1. Open a clip with cube data in **Cube** or choose **3D Cube** in **Video**. Layer 0 puts the 2D spectrogram behind the cube and on its floor. Play or scrub to move the vertical slice through the available acoustic layers.
2. Choose **Top down**, **Head on** or **Rotated** to align the planes. **Exploded** separates them for inspection. Drag to orbit, hold Shift while dragging to pan, or scroll to zoom. **Fit** restores the default angle and spacing.
3. In **Video**, switch to **Flat spectrogram** to read time from left to right and frequency from bottom to top. Return to **3D Cube** to inspect individual layers. Studio's **Monitor** follows the Video view.

Use the translucent lower-left timestamp to compare the same instant across playback strips, Cube, Video and Studio's monitor, spectrogram and captions. For example, `0:12.4` means 12.4 seconds from the start of the recording. If a cube covers only part of the WAV, the **beyond cube** indicator marks playback outside the measured interval.

## Coordinates and precision

For sample rate `Fs`, a window of `N` samples and hop `H`, the complex STFT is `X[m,k] = Σ x[mH+n] w[n] exp(−j2πkn/N)`. Spectrogram intensity comes from squared magnitude. Time advances by `H/Fs`, and adjacent FFT frequencies differ by `Fs/N`. With the learner's 1,024-sample Hann window, 256-sample hop and a 24 kHz source, these are 42.67 ms of window support, 10.67 ms between observations, and 23.44 Hz between frequency bins. The preview groups observations into coarser display cells. Read its stored bin duration when mapping playback to those cells. A screen pixel does not define an analysis bin. [librosa STFT](https://librosa.org/doc/main/api/generated/librosa.stft.html)

| Layer | Mathematical principle and learner implementation | Interpretation and useful view |
| --- | --- | --- |
| 1 · Signal | Normalize the log magnitude of each time-frequency cell against clip reference levels, bound to 0–1, then apply a display exponent of 0.65. | Reveals where energy stands out within this clip. Inspect ridges in flat view and use Volume for between-clip level comparisons. [STFT magnitude and phase](https://librosa.org/doc/main/api/generated/librosa.stft.html) |
| 2 · Timbre | Track spectral centroid, `Σ fₖ Aₖ / Σ Aₖ`, on sufficiently energetic frames. In `library_r5`, normalized logarithmically over `[100 Hz, Nyquist]` (`log₂(centroid/100) / log₂(Nyquist/100)`) so sibilants above 4 kHz do not clip to 1.0. | Captures one aspect of brightness without high-frequency saturation. Two instruments can have the same centroid and differ in attack, harmonic envelope or noisiness. Use flat view over the spectrogram to inspect that distinction. [McAdams on timbre perception](https://www.mcgill.ca/mpcl/files/mpcl/mcadams_2019_timbreacoustperceptcogn_ch2.pdf) · [Centroid reference](https://librosa.org/doc/main/api/generated/librosa.feature.spectral_centroid.html) |
| 3 · Tonality | Combine frame tonalness, `1 − geometric_mean(power)/arithmetic_mean(power)`, with local spectral peak prominence. The inherited score weights those terms 0.55 and 0.45 and gates weak signal. | Strength indicates narrow, sustained spectral structure. Harmonic key and chord labels would require a separate model. Inspect tonal bands against broadband consonants. [Spectral flatness](https://librosa.org/doc/main/api/generated/librosa.feature.spectral_flatness.html) |
| 4 · Confidence | Compare each magnitude to that frequency band's 20th-percentile floor across the clip, using a bounded logarithmic ratio and a weak-signal gate. | Measures evidence above the local floor. A stationary hum can score poorly despite being real. A numerical probability of correct recognition would require calibration on labeled audio. pYIN illustrates a distinct estimator with an explicit voicing probability. [pYIN outputs](https://librosa.org/doc/main/api/generated/librosa.pyin.html) |
| 5 · Quality | Combine relative low-, speech-, and high-band energy with speech-band salience. The inherited frame term weights resistance to muddiness 0.6 and clarity 0.4. | A speech-oriented engineering proxy. It can penalize a clean bass instrument. For perceived quality, listen blind to reference and reconstruction at matched level, or use a validated metric in its operating domain. [ITU-T P.800 listening methods](https://www.itu.int/rec/T-REC-P.800/en) · [ITU-T P.863](https://www.itu.int/itu-t/recommendations/rec.aspx?rec=13570) |
| 6 · Pitch | Estimate periodicity from window-corrected autocorrelation, select a supported local maximum, and map its lag to `f₀ = Fs / lag`. In `library_r5`, voiced speech F0 (`65–450 Hz`) maps logarithmically across the full `[0, 1]` frequency-bin axis (`log_f0_65_450_hz`) rather than linear Nyquist (`f ≤ 0.03`), and unvoiced frames stay empty. | Overlay on harmonic bands or correlate in 3D relief. A weak or missing fundamental can still yield a pitch. Octave errors, two speakers, and very low notes deserve separate evaluation. YIN's normalized difference function is a useful independent comparison. [de Cheveigné and Kawahara](https://doi.org/10.1121/1.1458024) |
| 7 · Pace | Accumulate positive spectral changes, detect separated onset peaks, and count onsets per second over a local two-second window. In `library_r5`, temporal downsampling uses block mean (preserving pauses/valleys instead of `max()`) and per-layer statistics compute over row 0 rather than zero-padded 2D cells. | Describes the local rate of acoustic events. Word rate needs time-aligned words, and musical tempo needs beat tracking. The desktop BitCube expands 1D traces into 3D vertical/depth relief with per-layer `lin` / `log` / `var σ` scaling. [Spectral flux and onset strength](https://librosa.org/doc/main/api/generated/librosa.onset.onset_strength.html) |
| 8 · Volume | Estimate window-corrected frame RMS from power using Parseval's identity and record its digital level in dBFS. Normalized preview height uses the −60 to 0 dBFS range, with `library_r5` temporal mean downsampling and active-row statistics. | Inspect dynamics, pauses, and overload separately from brightness. Microphone calibration is needed for acoustic SPL, and perceptual program loudness uses weighting and integration. Use the Cube tab's `Overlay (OL)` toggle and live `±σ` slice readout to correlate loudness against pitch, pace, and timbre. [RMS reference](https://librosa.org/doc/main/api/generated/librosa.feature.rms.html) · [ITU-R BS.1770 loudness and true peak](https://www.itu.int/rec/R-REC-BS.1770-5-202311-I) |

## Revision 5 (`library_r5`) improvements

Both `src/gen_audio/cube_layers.py` (Python) and `src/WingenAudio.Contracts/CubeLayers.fs` (.NET 11 F#) share four `library_r5` mathematical fixes while remaining backward-compatible with existing `library_r4` and `library_r3` archives:

1. **Log-Nyquist `timbre` scaling**: Replaces `clip(centroid / 4000, 0, 1)` (which clipped sibilants above 4 kHz to `1.0`) with `log₂(max(centroid, 100) / 100) / log₂(Nyquist / 100)`.
2. **Log-F0 `pitch` depth mapping**: Maps speech F0 (`65–450 Hz`) logarithmically across the full `[0, 1]` depth axis (`log_f0_65_450_hz`) instead of cramming voiced points into `f ∈ [0.000, 0.030]`.
3. **Temporal-mean / active-mean downsampling & time-stratified preview**: Replaces block `max()` (which erased pauses and quiet troughs) with temporal mean for `pace`/`volume` and active-cell mean for `timbre`/`pitch`, and selects preview points uniformly in time instead of `argsort(-v)` spike-only truncation.
4. **Accurate active-domain layer statistics**: Computes `mean`, `std`, `p50`, `p90`, and `active_frac` over row 0 for `pace`/`volume` and over active (`> 0`) cells for `timbre`/`pitch`, eliminating ~1000× zero-padding dilution.

## Regeneration and decimation

The native analyzer bounds memory on long recordings by increasing the STFT hop. Read `hop`, `stft_frames`, and `bin_seconds` from the emitted document for the actual clip. Its standalone 3D PNG and flat spectrogram are two projections. The MCP `wingen.bitcube` entry point also records the analyzed time window and source identity. For whole-clip bitdot packing, supply the full-WAV cube produced for the exact archive input.

A presence mask with eight bits can describe 256 combinations of active descriptors at one cell. An unsigned eight-bit intensity can represent 256 levels *for one descriptor*. A nearest-level value `round(255v)` for a normalized `v` introduces at most `1/510` absolute error. Neither figure specifies time resolution, pitch error, acoustic dynamic range, or waveform fidelity. Sparse preview data preserves selected observations. Absence and a measured zero have different meanings.

The learner's Wingen codec stores a separately decodable sample stream. Default to the input sample rate to preserve bandwidth. Reducing that rate requires low-pass filtering before rate conversion. Frequencies removed by that filter will be absent in the reconstruction. The codec's optional companding devotes more quantization levels to quiet signals; listening quality still depends on the source. An exact-sample archive requires a lossless representation. FLAC uses prediction and coded residuals, while Opus is a useful perceptual bitrate baseline. [Rate conversion](https://docs.scipy.org/doc/scipy/reference/generated/scipy.signal.resample_poly.html) · [FLAC specification](https://datatracker.ietf.org/doc/html/rfc9639) · [Opus specification](https://datatracker.ietf.org/doc/html/rfc6716)

## Learner checks and interpretation

- **Identity before comparison.** Join the cube to a WAV using the recorded SHA-256. Display old four-layer sources according to their revision. An unavailable measurement stays unavailable.
- **Reconstruction without the source.** Decode in a separate working directory containing only the encoded artifact, then compare on an aligned sample grid. Report total encoded bytes, duration, sample rate, channel count, full-band SNR and, for decimated audio, in-band SNR. The latter answers a narrower question.
- **Inspect an assumption with a counterexample.** A low-passed result can score well in-band and still lose audible high-frequency consonants. A quiet voiced frame can have stable pitch and weak signal. A high local quality score does not establish that the reconstructed voice sounds natural.
- **Playback ground truth.** Check the installed application on DARBOT with the clip actually playing. Verify all eight switches, the spectrogram floor, the time cursor and the same source identity. A four-layer comparison or archived clip should keep its own geometry.

The desktop uses TypeScript and WebGL for display, Rust for catalog and playback contracts, and the .NET Wingen host with F# DSP for native extraction. The Python/NumPy reference path gives an independent place to inspect formulas and derived assets. The codec measurement procedure and results are in [the Wingen codec notes](wingen-codec.md).
