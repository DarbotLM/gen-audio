# Round 3 (2026-12-07 PT), workshop-hub

- v5 re-rendered, same engine (torch Kokoro KPipeline via the dayour fork at 3ccce9b + Misaki G2P). Only the script wording changed ("over sense" to "over meaning"). Voice blend and speed are unchanged. The round-2 v5 (WER 0.0526) stays on disk and is recorded under v5_history in manifest.json.
- All 9 clips are scored with faster-whisper tiny.en. The exact strict/normalized rules are in manifest.json under normalization_rules.
- kokoro fork fast-forwarded 3ccce9b to c39dc33 (contains DarbotLM c50ff8c). Corp feed only. pip check after the upgrade: kokoro no longer conflicts with misaki. Still open, both pre-existing: misaki 0.9.5 needs regex>=2026.12.2 (corp feed tops out at 2026.11.25; BLOCKED, wheel is on darbot-dev), and kokoro-onnx needs onnxruntime>=1.33.0 (feed tops out at 1.32.0; BLOCKED).
- The 8 voices and the fresh clip other than v5 were rendered at kokoro 3ccce9b (kokoro_sha_at_render per item). Post-upgrade smoke renders are in the smoke_* files (not committed, no WAVs).
- Nothing in this commit has been pushed.