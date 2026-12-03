## What and why

<!-- What changed, why, and what you deliberately left out. -->

## Evidence

<!-- Paste the TEST_SUMMARY lines and the step table, plus anything the reviewer must reproduce. -->

## Required checks

- [ ] **with-WAV test.ps1 run (required for merge).** Repository WAVs (Git LFS) are present (`git lfs pull` if they are pointer text), including the locked library clips in `apps/desktop/public/library`, and I ran `pwsh -NoProfile -File scripts/test.ps1 -Tag <pr> -WithWav` on this head SHA. The Wavs step matched every sha256 in `schemas/asset-object/media.lock.json`, and the result was `TEST_SUMMARY PASS` with no WAV skips. Machine, head SHA and log dir: <!-- e.g. SMAX, abc1234, artifacts/test-logs/... -->
  CI checks out with `lfs: true` and runs `-FromLock`. That ties every cube JSON to its locked WAV sha256 and verifies committed cube bytes. Re-run the `-WithWav` production gate before approving a media change.
- [ ] CI green (`ci.yml`: python, rust regen gate `--from-lock`, desktop, windows scripts).
- [ ] No new one-off or helper scripts. Canonical entry points only (`scripts/test.ps1`, `cube_revision.py`, `build_assets`).
