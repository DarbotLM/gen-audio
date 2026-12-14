# Connectors

Seven surfaces are registered with `gen_audio_connectors::roster`, the MCP `list_connectors` tool, and the desktop ConnectorStatus cards.

| Id | Mode without secrets | What "live" means |
| --- | --- | --- |
| `mcp` | `local` | This process. No vendor call. |
| `acp` | `local` | This process. No vendor call. |
| `harness` | `local` | This process. No vendor call. |
| `copilot` | `unconfigured` | HTTPS call to GitHub Models, or to `COPILOT_STUDIO_ENDPOINT` if set. |
| `claude` | `unconfigured` | HTTPS call to the Anthropic Messages API, or the Claude Code CLI when explicitly enabled. |
| `gpt` | `unconfigured` | HTTPS call to the OpenAI chat completions URL. |
| `gemini` | `unconfigured` | HTTPS call to Gemini `generateContent`. |

Vendor completions return an error when the provider is unavailable. Set the provider credentials and `GEN_AUDIO_CONNECTOR_LIVE=1` to enable requests. The local configuration check cannot verify vendor authentication. Only a completed provider call verifies access.

`complete_one_with_limit` is the bounded completion path used by script
authoring. Its output budget is 256 through 4096 tokens; the legacy
`complete_one` remains fixed at 256. Live responses are decoded by provider
shape, and responses that explicitly report an output-limit termination are
rejected as incomplete.

## Environment

Never commit these. `.env` files are gitignored.

| Variable | Connector | Role |
| --- | --- | --- |
| `GEN_AUDIO_CONNECTOR_LIVE` | vendor connectors | Must be `1` before any vendor HTTP call. |
| `GITHUB_TOKEN`, `GH_TOKEN`, or `COPILOT_GITHUB_TOKEN` | copilot | Bearer token for GitHub Models. |
| `COPILOT_GITHUB_MODEL` | copilot | Model id. Default `gpt-4o-mini`. |
| `COPILOT_STUDIO_ENDPOINT` | copilot | Optional https URL you operate. Receives `{"prompt","source","max_tokens"}`. |
| `ANTHROPIC_API_KEY` | claude | Messages API key. |
| `ANTHROPIC_MODEL` | claude | Default `claude-3-5-haiku-latest`. |
| `CLAUDE_CODE_BIN` | claude | Optional path to the `claude` binary. |
| `GEN_AUDIO_CLAUDE_CODE_CLI` | claude | Must be `1` before that binary is spawned. |
| `OPENAI_API_KEY` | gpt | Chat completions key. |
| `OPENAI_MODEL` | gpt | Default `gpt-4o-mini`. |
| `OPENAI_BASE_URL` | gpt | Default `https://api.openai.com/v1`. http is allowed only when the host is exactly `127.0.0.1` or `localhost`. https endpoints must resolve to a public address unless `GEN_AUDIO_CONNECTOR_ALLOW_PRIVATE=1`. |
| `GEMINI_API_KEY` or `GOOGLE_API_KEY` | gemini | Sent as `x-goog-api-key`. |
| `GEMINI_MODEL` | gemini | Default `gemini-2.0-flash`. |

Config shapes live in `schemas/connectors/`.

## Smoke without secrets

```bash
cargo test -p gen-audio-connectors
cargo run -p gen-audio-mcp -- --smoke
cargo run -p gen-audio-acp -- --smoke
cargo run -p gen-audio-harness -- --fixture
```

The MCP smoke writes a fixture tone. The harness trace includes one `connector_health` line per id and a `tool_plan` line with `synthesized: false`.

## Script authoring

MCP exposes three authoring tools without adding a speech-synthesis path:

- `script_analyze` runs locally. It accepts an ordered cast of 1-8 distinct
  persona ids, explicitly interprets `one_based`, `zero_based`, or
  `alternating` labels, requires every selected persona to appear, and returns
  canonical dialogue plus word-based timing warnings.
- `draft_plan` runs locally. It builds an English draft/rewrite prompt, reports
  its exact SHA-256 and bounded output-token budget, and returns
  `externalRequestSent: false`. English is the only supported language and the
  maximum target is 15 minutes at 1-600 words per minute; a plan that needs
  more than the connector's verified token cap is refused rather than clipped.
- `draft_generate` may contact only the selected configured vendor connector.
  It first rebuilds the plan and requires both `confirmed: true` and the exact
  current `promptSha256`. Simulated, local, wrong-connector, provider-truncated, and
  malformed dialogue outputs are refused. Accepted dialogue still needs human
  review and always returns `needsReview: true` and `synthesizedSpeech: false`.

The tool schemas reject unknown fields and enforce the raw text, topic,
rewrite, cast, timing, hash, connector, and confirmation bounds. The authoring
module never invokes the speech bridge or a local model worker.

## MCP tools

`script_analyze`, `draft_plan`, `draft_generate`, `synth`, `improve`,
`spectrogram`, `cube_revision`, `serve_health`, `connector_health`,
`list_connectors`, `list_engines`, `fixture_tone`, `benchmark_reference`,
`harness_plan`, `model_status`, `model_preflight`, `model_load`, `model_unload`, `model_generate`.

`serve_health` builds `http://<host>:8002/genaid-audio/health`. An unprobed row sets `healthy` and `probed` to false and does not set `ok`, so `isError` stays false without claiming the node is up. A probe sets `healthy` only when the JSON body has `"service": "genaid-audio"`. `GET /health` on the MCP port is the MCP process, not the node speech route. That body says `"service": "gen-audio-mcp"`. `initialize` accepts protocol versions `2024-11-05` and `2025-03-26` and stores no session. The harness `cast_resolved` event reads `voices/cast_map.example.json` and sets `synthesized` to false. ACP `session/new` requires `cwd` and does not open that directory. Its typed session-store interface explicitly advertises process-lifetime in-memory semantics in the default binary; durable stores can be injected without changing protocol handling. Intent plugins are registry-validated, and unrecognized prompts return an unsupported-intent error instead of falling back to a fake list action.

Synth from MCP reads `GEN_AUDIO_KOKORO_MODEL` and `GEN_AUDIO_KOKORO_VOICES` from the environment, and both files must sit under `GEN_AUDIO_MODEL_DIR`. `script` and `castMap` may only name files under `examples/` or `voices/`. The Claude Code prompt is written to the CLI stdin, not argv. `CLAUDE_CODE_BIN` must be a file named `claude`. The desktop capability set allows the three app commands and does not grant shell or filesystem plugins. `run_fixture_improve` returns status fields only, not Python stdout.

## Desktop plugins

Open **Plugins**, then **Details & tools** on a card. **Details** checks local configuration. **Tools** exposes the desktop MCP registry, including input schemas. Each card starts with its own connector ID. The other tools operate on the shared desktop session. **Pipeline** accepts a JSON array of one to sixteen tool calls and stops at the first failed call. A queued UI action can finish later. Check the viewport or job state before depending on its output.

For a local test, select **synth**, choose a preset, change the text and press **Run tool**. Use a fresh WAV name each time. The player uses the preview in `voice-samples`. A successful save returns `librarySaved` and `assetUid`. Reopen that recording from **Studio → Library → Saved**. A later `library_list` call returns the saved WAV and cube URLs, duration in milliseconds, sample rate, channels and byte count.

| Engine | personaId | Runtime |
| --- | --- | --- |
| `pocket_tts` | `alba` | Pocket TTS and the Alba embedding |
| `magpie` | `aria` | NeMo Speech with Magpie and NanoCodec |
| `vibevoice` | `alice` | VibeVoice 1.5B with the bundled synthetic Alice reference |

### Generate a voice clip in Studio

In the sidepane, open **Agent Voice Model** and choose Pocket TTS, Magpie or VibeVoice 1.5B. Enter one line of 1–500 characters and select **Generate clip**. The preset supplies the speaker and uses the recording’s actual length. For a multi-speaker script, select a podcast model to restore the cast, files, duration and **Generate podcast** controls.

With the desktop app open, call `ui_generate` with the matching engine and speaker from the table. Omit the duration for these presets.

```json
{"voice":"vibevoice","agents":["alice"],"prompt":"The music fades and the room goes quiet.","focus":false}
```

Find the returned job ID in the `jobs` array from `viewport_get`. When its phase is `done`, match its `target` to the clip’s `uid` in `library_list`. Open **Studio → Library → Saved** to play the clip or inspect the spectrogram and eight-layer cube. The WAV Artist field records the preset speaker. The VibeVoice 1.5B preset runs locally without starting the separate 7B service.

### Local model settings

For VibeVoice on CPU, the worker reserves 2 GiB beyond the model estimate. It uses FP32 by default. If FP32 would exceed available memory and PyTorch reports native AVX-512 BF16 support, it tries BF16 and checks memory again. Set `GEN_AUDIO_VIBEVOICE_DTYPE` to `fp32` or `bf16` to request a specific precision. The memory check still applies.

For local transcript scoring, set `GEN_AUDIO_NEMO_SPEECH` to the NeMo Speech executable and `GEN_AUDIO_NEMOTRON_ASR_MODEL` to the Nemotron 3.5 ASR streaming model. For mono or stereo WAVs up to 30 seconds at up to 192 kHz with audio in the final half second, the scorer appends half a second of silence to a temporary copy so the decoder can finish the last word. The saved recording, cube and timed captions retain their original duration.

These presets accept one line of up to 500 characters at the default delivery, energy and speed. The CLI loads workers from its own `gen_audio` package. Point `GEN_AUDIO_PYTHON` at the application interpreter and `GEN_AUDIO_MODEL_DIR` at the local model directory. Install the engines and weights separately.

| Runtime | Local settings |
| --- | --- |
| Pocket TTS | Set `GEN_AUDIO_POCKET_PYTHON` to the interpreter with Pocket TTS and the Alba preset. |
| Magpie | Set `GEN_AUDIO_NEMO_SPEECH` to the executable and `NEMO_SPEECH_MODEL_DIR` to its model directory. |
| VibeVoice | Set `GEN_AUDIO_VIBEVOICE_PYTHON`, `GEN_AUDIO_VIBEVOICE_MODEL_DIR` and `GEN_AUDIO_VIBEVOICE_TOKENIZER`. The 1.5B CPU adapter checks the checkpoint and available memory before loading weights. The resident 7B worker has separate requirements. |

The vendor tool `connector_agent` sends validation cases to the selected provider. It requires that provider’s credential and `GEN_AUDIO_CONNECTOR_LIVE=1`. Keep live requests disabled for local playback and synthesis checks.

The Windows build emits [Agent Plugins 1.0](https://agent-plugins.org/specification) metadata in `target/release/plugin.json` and [MCP configuration](https://agent-plugins.org/plugin-authors/mcp-servers) in `target/release/mcp.json`. Launch the matching app first. The stdio server uses `--desktop` and the matching repository's owner-restricted session file. Keep the files local to the install and regenerate them if the checkout moves.

The `labs.darbot.acp` manifest extension describes the ACP executable for clients that recognize this extension. Other ACP clients can launch `gen-audio-acp.exe` directly with the same `GEN_AUDIO_REPO`. Use ACP v1 `initialize`, `session/new`, then [session/prompt](https://agentclientprotocol.com/protocol/v1/prompt-turn) with one of these text commands.

```text
/tool {"name":"connector_health","arguments":{"id":"mcp"}}
/pipeline [{"name":"list_engines"},{"name":"library_list"}]
```

The slash commands are specific to this agent. Inspect each tool update and the final success flag. For vendor drafting, review the exact output from `draft_plan` before a separate confirmed `draft_generate` request. Never put credentials in the pipeline.
