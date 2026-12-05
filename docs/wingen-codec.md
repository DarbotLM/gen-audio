# Wingen.audio compact WAV regeneration

WAC1 is an experimental, deterministic lossy audio format. Decode reconstructs playable mono PCM16 WAV from the packed samples and header. It needs no original WAV, model, layer descriptor, or sidecar. Quantization precision is the number of bits in each stored audio sample. The eight descriptor layers describe or visualize audio and do not enter the codec.

## Commands

```powershell
wingen.audio codec encode --input source.wav --output clip.wac --bits 8 --sample-rate 12000 --law mulaw
wingen.audio codec decode --input clip.wac --output reconstructed.wav
wingen.audio codec measure --input source.wav --decoded reconstructed.wav
```

Encode accepts mono PCM16 and IEEE Float32 little-endian RIFF/WAVE at 8–192 kHz, up to 16 million frames. The default keeps the source sample rate and uses 8-bit μ-law with μ = 255. Available precisions are 2–8 bits. Use `--law linear` for uniform quantization. The μ-law option uses a signed codebook with an exact zero and its own packing format. It has no G.711 wire compatibility. Decode writes PCM16 at the encoded sample rate. Encode and decode refuse to overwrite an existing destination.

Before rate reduction, the encoder applies a Blackman-windowed sinc low-pass, with cutoff at 90% of the target Nyquist frequency and a transition band. Reducing the sample rate trades away high-frequency content. Reducing bit depth increases quantization distortion. The codec learns no parameters from the audio. Duration follows the encoded sample count and may differ by up to half a target sample interval during ordinary resampling.

## Packed representation

WAC1 starts with a 16-byte little-endian header.

| Bytes | Field |
|---:|---|
| 4 | ASCII magic `WAC1` |
| 4 | Encoded sample rate in Hz |
| 4 | Number of mono samples |
| 1 | Bits per sample |
| 1 | Law, 0 for linear and 1 for μ-law |
| 2 | Reserved zero |

Samples follow in chronological order as offset signed codes, packed least-significant bit first with zero padding in the final byte. For precision `b`, offset `K = 2^(b−1)` is added to each quantized value in `[−K, K−1]`. Linear decode divides the signed value by `K`. μ-law decode applies the inverse logarithmic mapping after that division. A 32-byte SHA-256 of the header and packed samples concludes the file. The file size is `48 + ceil(samples × bits / 8)` bytes. The format stores no source path or source bytes beyond what the quantized payload represents.

## Stock-clip measurements

The source was **Cube explainer (kokoro-onnx)**, `library_cube_explainer_kokoro_onnx.wav`, a 157.134-second mono Float32 WAV at 24 kHz (15,084,944 bytes). Source SHA-256 was `fefaaf94378f87717a05c7ad97630a3ee527bf37ecfe37f27d8e67913e1473b9`.

Each trial launched the .NET Release CLI in an isolated working directory containing only its WAC1 payload before decode. The reference WAV was in a separate directory and supplied only to encode and measure. Timings are single local observations from inside the CLI, including file reads and writes and excluding process startup. The in-band SNR compares decoded samples to the low-passed, rate-converted reference at the encoded rate. The original-rate SNR compares the decoded audio interpolated back to 24 kHz to the original WAV and includes bandwidth loss.

| Rate | Bits / law | WAC1 bytes | Reduction vs stock Float32 WAV | Nominal reduction vs 24 kHz PCM16 | SNR, in-band / original | Encode / decode |
|---:|---|---:|---:|---:|---:|---:|
| 24 kHz | 8 / μ-law | 3,771,264 | 75.0% | 50.0% | 37.77 / 37.77 dB | 214 / 92 ms |
| 12 kHz | 8 / μ-law | 1,885,656 | 87.5% | 75.0% | 37.76 / 13.39 dB | 744 / 78 ms |
| 12 kHz | 8 / linear | 1,885,656 | 87.5% | 75.0% | 30.45 / 13.33 dB | 670 / 62 ms |
| 12 kHz | 6 / μ-law | 1,414,254 | 90.6% | 81.25% | 25.71 / 13.19 dB | 668 / 56 ms |
| 12 kHz | 4 / μ-law | 942,852 | 93.75% | 87.5% | 13.50 / 10.71 dB | 663 / 79 ms |

At the same 12 kHz rate and file size, companding improved target-rate SNR by 7.31 dB for this clip. Keeping 24 kHz avoided the larger original-rate loss associated with decimation. The sample metrics quantify waveform differences and do not establish listening quality or intelligibility.

A separate filter check at 24→12 kHz used 4 kHz and 7 kHz test tones. Decoded interior RMS was 0.5764 for the 4 kHz tone and zero at 8-bit resolution for the 7 kHz tone, excluding the first and last 300 output samples where the filter crosses the clip boundary. Full hashes, sample counts, correlations, and unrounded timings are in `artifacts/wingen-codec/evidence.json`. The isolated trial folders retain their compact payloads and reconstructed WAVs.

## Bitdot archive

```powershell
wingen.audio bitdot pack --input source.wav --cube source-cube-v4.json --output clip.bdt --bits 8 --sample-rate 12000
wingen.audio bitdot unpack --input clip.bdt --output reconstructed.wav --descriptors track.json --audio-payload audio.wac
wingen.audio codec decode --input audio.wac --output audio-only.wav
```

Pack requires a real Cube v4 whose source SHA-256 and clock match the exact input WAV. BDT1 contains a complete WAC1 stream alongside the Cube v4 preview. It stores only the bins present in the source preview. A stored zero is a known quantized value. An omitted cell is unknown, including previews that dropped a measured cell during selection. The preview preserves no waveform phase and does not regenerate audio. The separately encoded WAC1 stream regenerates audio without reading the preview.

The four-byte magic `BDT1` is followed by three little-endian 32-bit integers for WAC1 byte length, metadata byte length, and point count. The sections follow in that order. Metadata is UTF-8 JSON with the source digest, original clock and coverage, FFT and downsample geometry, canonical descriptor order, normalized ranges, and available descriptor methods and units. Each sorted point is a 32-bit little-endian flattened cell index followed by one unsigned amplitude byte. Cell indices are `(layer × frequencyBins + frequencyBin) × timeBins + timeBin`. A SHA-256 of all preceding bytes follows the final point. Unpack validates bounds, digest, metadata, point uniqueness, and the nested WAC1 before writing to caller-selected output paths. Each output is published by a same-directory rename.

On the same stock clip, the Wingen Cube v4 generator produced 6,000 preview points with a 102×398 grid over eight layers. BDT1 occupied **1,916,935 bytes** including 1,885,656 WAC1 bytes, 31,231 descriptor bytes, and 48 framing and checksum bytes. That is an 87.65% reduction against the two source files (15,084,944-byte WAV and 440,117-byte Cube JSON). Pack took 1,092 ms, and unpack with both optional outputs took 191 ms.

All 6,000 preview cell locations survived. Of these, 23 were present with quantized value zero. The remaining 318,768 grid cells were omitted. Maximum normalized amplitude error was 0.0019604 and RMS amplitude error was 0.0010525. A file-only decode of the extracted WAC1 produced the same PCM16 SHA-256 as the archive unpack. The test also rejected a one-byte archive mutation and a mismatched input WAV without creating the requested outputs. Raw measurements and artifact hashes are in `artifacts/wingen-codec/bitdot-evidence.json`.

The final shipped analysis uses a 768-frame hop for this recording. Its 102×377 shape contains 5,846 preview cells. The matching archive occupies **1,916,140 bytes**, including 30,436 descriptor bytes and 48 framing and checksum bytes. Pack and unpack took 928 ms and 153 ms. The audio payload gives the same reconstructed WAV as the earlier trial. All five final stock clips passed the isolated archive and independent WAC1 round-trips. See `artifacts/wingen-codec/final-cut/evidence.json`.
