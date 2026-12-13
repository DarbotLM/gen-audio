# Gen-Audio reconciliation

This review compares the desktop based on `fdfbef7` with the earlier checkout at `7c884fb` and its local edits. It covers the first playback changes. The remaining rows are work to verify before integrating into main.

## Playback changes carried forward

| Behavior | Implementation | How to check |
| --- | --- | --- |
| See clip lengths before playback | `library_list` joins the asset record to each clip. Studio uses the WAV duration, including for saved clips. | Restart, filter to **Saved** and compare the lengths with the individual WAVs before pressing Play. |
| Find recent recordings | The saved list uses the WAV modification time. Editing captions alone leaves the order unchanged. | Compare the first saved clip with the most recently modified WAV. A copied WAV can have a different modification time. |
| Check saved audio on load | The player compares available byte counts and SHA-256 digests before creating a playback URL. | Use a disposable test library to check a mismatched WAV. Preserve the original recordings. |
| Compare media at one instant | The lower-left timestamps read the media clock. See [Studio playback](../README.md#studio-playback) and [the layer guide](EIGHT_LAYER_AUDIO.md#inspect-a-recording). | Pause, seek to a caption preview and compare the time in the caption, monitor, spectrogram and Video views. |

## Remaining comparisons

| Area | Evidence and next check |
| --- | --- |
| Saved generation history | The older `generation_store.rs` saves and reopens verified synthesis results. Compare its receipts, IDs and paths with `library_store.rs` imports and overlays. Reopen a generation after restart and check that distinct takes survive without duplicate entries. |
| Linked video | The current store looks for `clip.mp4` beside the recording. The earlier store also associates catalogued videos by source WAV. Check matching and mismatched hashes and confirm that original WAV playback still works without a video. |
| Model workers | Compare the older `model_worker.rs` and untracked `pocket_worker.py` with the current MCP model commands and synthesis adapters. For each engine, test a real render and record its duration, sample rate and output hash separately from readiness checks. |
| Connectors and ACP | Review the older connector changes together with the untracked `agent.rs`. Compare tool discovery, authorization, cancellation, result reporting and disabled-provider behavior across MCP and ACP. |
| Contracts and packaging | Compare schema fixtures, validators, asset tests, build scripts and MSIX support together. Keep current asset tests and review the older deletion independently. Check installed shortcuts and signer on a packaged build before changing release versions. |

## Recovery references

The earlier branch includes merge `836e8da`, test change `6172f91` and version change `7c884fb`. The comparison found 56 tracked changes and 15 untracked entries, including nested checkouts and build artifacts. Review source and artifacts separately. Preserve linked worktrees and their registrations during this review.

The pre-reconciliation stash is `1c7b68a`. The six earlier stash references are `bbb1840`, `ac59135`, `81d5e4c`, `55dea0a`, `5315c89` and `557c32f`. Review each against its own base before selecting individual changes. The branch `local-backup/1.0.3-2ad27d2` is a separate recovery point.
