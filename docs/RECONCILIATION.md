# Gen-Audio reconciliation

Use these checks to compare Gen-Audio and SWE Studio on 1.0.4. Keep the same test recording and playback position when comparing the two apps.

## Playback changes carried forward

| Behavior | Implementation | How to check |
| --- | --- | --- |
| See clip lengths before playback | `library_list` joins the asset record to each clip. Studio uses the WAV duration, including for saved clips. | Restart, filter to **Saved** and compare the lengths with the individual WAVs before pressing Play. |
| Find recent recordings | The saved list uses the WAV modification time. Editing captions alone leaves the order unchanged. | Compare the first saved clip with the most recently modified WAV. A copied WAV can have a different modification time. |
| Check saved audio on load | The player compares available byte counts and SHA-256 digests before creating a playback URL. | Use a disposable test library to check a mismatched WAV. Preserve the original recordings. |
| Compare media at one instant | The lower-left timestamps read the media clock. See [Studio playback](../README.md#studio-playback) and [the layer guide](EIGHT_LAYER_AUDIO.md#inspect-a-recording). | Pause, seek to a caption preview and compare the time in the caption, monitor, spectrogram and Video views. |

## Recording and runtime checks

| Area | Evidence and next check |
| --- | --- |
| Saved generation history | Save a new local synthesis, restart the listener and find its asset UID in `library_list`. Check that the saved WAV and eight-layer cube share a source hash, sample count and duration. Publishing an identical take twice should keep one catalog entry. |
| Linked video | The current store looks for `clip.mp4` beside the recording. The earlier store also associates catalogued videos by source WAV. Check matching and mismatched hashes and confirm that original WAV playback still works without a video. |
| Model workers | Run each [offline preset](CONNECTORS.md#desktop-plugins). Verify the WAV, duration, sample rate and cube after reopening. A readiness check alone cannot verify a render. |
| Connectors and ACP | Compare tool discovery, authorization, cancellation and failure reporting across MCP and ACP. Confirm that a failed step stops the rest of the pipeline. |
| Contracts and packaging | Compare schema fixtures, validators, asset tests, build scripts and MSIX support together. Keep current asset tests and review the older deletion independently. Check installed shortcuts and signer on a packaged build before changing release versions. |

## Additional verification cases

| Priority | Candidate and source | Acceptance check |
| --- | --- | --- |
| 1 | Bring the request revision check from `apps/desktop/src/engine-load.ts` and the backend, hardware and precision report from `crates/gen-audio-core/src/execution.rs` in `2ad27d2` forward. Compare the loader with `1c7b68a` first. | Start two engine loads, finish the first one last and verify only the second engine is reported as ready. Clear the selection during loading and check that no late response restores it. Check actual execution details against a completed render. |
| 2 | Recover the verified reference audition from `agent-profile-library.ts` in `2ad27d2`. Use the current shared player and retain the distinction between a reference and a generated performance. | Reject a wrong ID, digest or synthesized reference. Switch profiles mid-load and verify stale audio never plays. |
| 3 | Port the isolated Qwen voice-design worker from the [preservation branch](https://github.com/DarbotLM/gen-audio/compare/main...wip/machine-preservation-20261208-gen-audio) at `2238404`. Its actor catalog contains 29 descriptions and eight performance settings. Keep the current profile directory structure. Preserve the runtime licenses, provenance and model checks. | Verify the pinned model files and render one actor in two deliveries. Verify both WAV hashes and the actor metadata after restart. Reject a modified model file. Expand the batch only after this passes. |
| 4 | The `connector_agent` tool evaluates proposed cases with the local path, script, timing and asset ID validators. | Reject invalid cases. Verify that missing credentials and disabled live access prevent provider calls. |

## Source references for further comparisons

The application sources include the Pocket worker and connector validator. Use the original change history to investigate remaining differences in the loader, reference audition and Qwen worker. Relevant commits include `836e8da`, `6172f91`, `7c884fb` and `2ad27d2`. Use `7165cc3` for rendering comparisons, `6e76685` for cluster scripts and `300f64d` for package metadata and tests.

The original local references are `1c7b68a`, `bbb1840`, `ac59135`, `81d5e4c`, `55dea0a`, `5315c89` and `557c32f`. Compare each against its own base and include untracked parents when present.
