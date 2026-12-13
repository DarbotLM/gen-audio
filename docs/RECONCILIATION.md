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

## Branch and worktree review, 13 December 2026

The GitHub comparison used [DarbotLM/gen-audio](https://github.com/DarbotLM/gen-audio) at `fdfbef7`. The local checkout uses `darbotlabs/gen-audio` as its origin. Compare against the current Studio changes as well as the remote base before applying an older patch.

| Priority | Candidate and source | Acceptance check |
| --- | --- | --- |
| 1 | Bring the request revision check from `apps/desktop/src/engine-load.ts` and the backend, hardware and precision report from `crates/gen-audio-core/src/execution.rs` in `2ad27d2` forward. Compare the loader with `1c7b68a` first. | Start two engine loads, finish the first one last and verify only the second engine is reported as ready. Clear the selection during loading and check that no late response restores it. Check actual execution details against a completed render. |
| 2 | Recover the verified reference audition from `agent-profile-library.ts` in `2ad27d2`. Use the current shared player and retain the distinction between a reference and a generated performance. | Reject a wrong ID, digest or synthesized reference. Switch profiles mid-load and verify stale audio never plays. |
| 3 | Port the isolated Qwen voice-design worker from the [preservation branch](https://github.com/DarbotLM/gen-audio/compare/main...wip/machine-preservation-20261208-gen-audio) at `2238404`. Its actor catalog contains 29 descriptions and eight performance settings. Keep the current profile directory structure. Preserve the runtime licenses, provenance and model checks. | Verify the pinned model files and render one actor in two deliveries. Verify both WAV hashes and the actor metadata after restart. Reject a modified model file. Expand the batch only after this passes. |
| 4 | Recover the untracked connector `agent.rs` regression runner with its matching connector API. It checks proposed examples against real path, script, timing and asset ID validators. The current ACP pipeline already runs ordered local tool calls. | Replay fixed proposals offline, check disagreements and reject invalid proposals. Confirm missing credentials or disabled live access produce no provider traffic. |

### Changes to leave in place

- The canonical (`153d60b`), cube comparison (`663312f`) and PR 5 (`829db99`) worktree commits are ancestors of the current development branch. Keep their registrations. The detached casting worktree uses the older `fdfbef7` base.
- The December 12 snapshot `7165cc3` has identical audio input, project validation and mix schema files. The only difference in `mix_render.rs` is the FFmpeg filter script argument. Keep the current renderer. Review cluster scripts in `6e76685` separately from desktop work. The conflict snapshot `300f64d` changes documentation, package metadata and tests.
- Stash `bbb1840` contains 72 tracked changes and 76 additional paths in its third parent. Compare its worker and audio limit tests with the later implementation before porting. Stash `1c7b68a` contains 56 tracked changes and no untracked parent. The legacy connector agent and Pocket worker require separate preservation.

## Recovery references

The earlier branch includes merge `836e8da`, test change `6172f91` and version change `7c884fb`. The comparison found 56 tracked changes and 15 untracked entries, including nested checkouts and build artifacts. Review source and artifacts separately. Preserve linked worktrees and their registrations during this review.

The pre-reconciliation stash is `1c7b68a`. The six earlier stash references are `bbb1840`, `ac59135`, `81d5e4c`, `55dea0a`, `5315c89` and `557c32f`. Review each against its own base before selecting individual changes. The branch `local-backup/1.0.3-2ad27d2` is a separate recovery point.
