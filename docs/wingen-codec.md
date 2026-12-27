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

## Bitdot archive

```powershell
wingen.audio bitdot verify --input source.wav --cube source.cube.json
wingen.audio bitdot pack --input source.wav --cube source.cube.json --output clip.bdt --bits 8 --sample-rate 12000
wingen.audio bitdot unpack --input clip.bdt --output reconstructed.wav --descriptors track.json --audio-payload audio.wac
wingen.audio codec decode --input audio.wac --output audio-only.wav
```

Pack and verify require a Cube v4 or v5 whose SHA-256 and clock match the exact WAV. The last frequency block may be partial and the last time bin may end at the recording boundary. Verify builds the package and decodes its WAC1 payload in memory without writing files. BDT1 stores the preview, not the full grid. A stored zero is a known quantized value; an omitted cell is unknown. Only the WAC1 stream regenerates audio.

The four-byte magic `BDT1` is followed by three little-endian 32-bit integers for WAC1 byte length, metadata byte length, and point count. The sections follow in that order. Metadata is UTF-8 JSON with the source digest, original clock and coverage, FFT and downsample geometry, canonical descriptor order, normalized ranges, and available descriptor methods and units. Each sorted point is a 32-bit little-endian flattened cell index followed by one unsigned amplitude byte. Cell indices are `(layer × frequencyBins + frequencyBin) × timeBins + timeBin`. A SHA-256 of all preceding bytes follows the final point. Unpack validates bounds, digest, metadata, point uniqueness, and the nested WAC1 before writing to caller-selected output paths. Each output is published by a same-directory rename.

Use `codec measure` to compare aligned samples. In-band SNR uses the low-passed, rate-converted reference; original-rate SNR also includes bandwidth loss. Neither measures intelligibility.
