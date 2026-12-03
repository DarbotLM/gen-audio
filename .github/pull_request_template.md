## What and why

<!-- What changed, why, and what you deliberately left out. -->

## Evidence

<!-- Paste the command output for the checks you ran (PSScriptAnalyzer, Pester, cargo, npm, build_assets --from-lock), plus anything the reviewer must reproduce. -->

## Required checks

- [ ] **WAV-backed `build_assets` run (required for media changes).** Repository WAVs (Git LFS) are present (`git lfs pull` if they are pointer text), including the locked library clips in `apps/desktop/public/library`, and I ran `cargo run --locked -p gen-audio-core --example build_assets` (without `--from-lock`) on this head SHA. It matched every sha256 in `schemas/asset-object/media.lock.json` with no missing or skipped WAV. Machine and head SHA: <!-- e.g. SMAX, abc1234 -->
  CI checks out with `lfs: true` and runs `build_assets --from-lock`. That ties every cube JSON to its locked WAV sha256 and verifies committed cube bytes. Re-run the WAV-backed command before approving a media change.
- [ ] CI green (`ci.yml`: python, rust regen gate `--from-lock`, desktop, windows scripts).
- [ ] No new one-off or helper scripts. Canonical entry points only (`cube_revision.py`, `build_assets`, the scripts listed in the README).
