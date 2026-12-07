# Proof round 2 - workshop-hub (CPC-dayou-WHBLH), 2026-12-07 PT

Rendered after the approved upgrade (dayour t36s3) on Python 3.15.2.

- gen-audio engine SHA: 4b0b6db6ffd29a4b24a1d11dcf2070ce170f728c (render checkout); supersedes the unpushed 20261206 manifest that cited 15f4916.
- Forks (dayour): misaki c958ff7c3846493672b0fcc5001ab7c5214afba2, kokoro 3ccce9ba6c97877bf41fa229cbdafff77ba56834, kokoro-onnx 1e16515481ff933711961d62fedb71cb87473766, installed editable.
- Fresh clip: `gen_audio.cli.render_speech --engine kokoro_dayour` with Misaki G2P (no `--no-misaki-g2p`). Numbers are spelled out in the text.
- v1-v8: dayour kokoro fork KPipeline with Misaki G2P. All eight use torch because kokoro-onnx is BLOCKED: the fork needs onnxruntime>=1.33.0 and the corp feed tops out at 1.32.0, with no cp315 wheel.
- ASR: faster-whisper 1.2.0 tiny.en from the local cache. WER is reported raw and digit-normalized.
- VibeVoice and PersonaPlex: UNVERIFIED (no runtime or weights, no license accepted).
- WAVs stay in `artifacts/proof-20261207-whblh-r2` and are not committed. Their sha256 values are in manifest.json.