//! Stateless Model Context Protocol server.
//!
//! `initialize` stores nothing. `tools/call` does not read a session map.
//! HTTP responses do not set `Mcp-Session-Id`. Stdio is newline-delimited JSON-RPC.

use std::io::{BufRead, Write};
use std::path::PathBuf;

use gen_audio_connectors::health_all;
use gen_audio_core::benchmark::{reference_rows, SOURCE_NOTE};
use gen_audio_core::bridge::{self, PythonTool};
use gen_audio_core::engines;
use gen_audio_core::fixture::{self, write_fixture_tone};
use gen_audio_core::paths::{self, find_repo_root, Scratch};
use gen_audio_core::redact::redact_secrets;
use gen_audio_core::serve::{self, health_url, node_base_url, ready_url};
use serde_json::{json, Value};

mod authoring;
mod model_worker;

#[derive(Clone, Debug)]
pub struct ToolError {
    pub code: i32,
    pub message: String,
    pub data: Option<Value>,
}

impl From<(i32, String)> for ToolError {
    fn from((code, message): (i32, String)) -> Self {
        Self {
            code,
            message,
            data: None,
        }
    }
}

pub struct Server {
    pub scratch: Scratch,
    pub repo: Option<PathBuf>,
    /// HTTP rejections seen by this server's listener (served on /health).
    pub rejections: std::sync::Arc<http::RejectionStats>,
    /// Monotonic identity. A raw address can be recycled after the previous
    /// Server is dropped, so the local accept_loop pin compares this. Test
    /// builds only; the release binary does not carry the counter.
    #[cfg(test)]
    pub(crate) instance_id: u64,
}

#[cfg(test)]
static NEXT_SERVER_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[cfg(test)]
fn next_server_id() -> u64 {
    NEXT_SERVER_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

impl Server {
    pub fn boot() -> Self {
        let scratch = if let Ok(raw) = std::env::var("GEN_AUDIO_WORK_DIR") {
            Scratch::new(PathBuf::from(raw)).expect(
                "GEN_AUDIO_WORK_DIR must be outside the repository or under artifacts/runtime",
            )
        } else {
            Scratch::create().expect("work directory")
        };
        Self {
            scratch,
            repo: find_repo_root(),
            rejections: Default::default(),
            #[cfg(test)]
            instance_id: next_server_id(),
        }
    }

    /// Fresh scratch for one remote HTTP request. Not shared with other clients.
    pub fn isolated() -> Self {
        Self {
            scratch: Scratch::create().expect("isolated work directory"),
            repo: find_repo_root(),
            rejections: Default::default(),
            #[cfg(test)]
            instance_id: next_server_id(),
        }
    }
}

pub fn smoke() -> Result<String, String> {
    let server = Server::boot();
    let init = handle(
        &server,
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}),
    )?
    .ok_or("initialize did not answer")?;
    if init.get("id").is_none() {
        return Err("initialize did not answer".into());
    }
    let listed = handle(
        &server,
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
    )?
    .ok_or("tools/list did not answer")?;
    let tools = listed["result"]["tools"]
        .as_array()
        .ok_or("tools/list missing tools")?;
    let names: Vec<_> = tools
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    for required in [
        "synth",
        "improve",
        "spectrogram",
        "cube_revision",
        "serve_health",
        "connector_health",
        "model_status",
        "model_preflight",
        "model_load",
        "model_unload",
        "model_generate",
        "fixture_tone",
        "list_connectors",
        "ui_navigate",
        "ui_select_tile",
        "ui_playback",
        "ui_seek_report",
        "ui_set_sidepane",
        "ui_generate",
        "master_audio",
        "wingen.audio_mix",
        "wingen.bitcube",
        "library_list",
        "library_rename",
        "library_harvest",
        "voice_profile_get",
        "voice_profile_list",
        "ui_flip",
        "ui_cube",
        "ui_compare",
        "viewport_get",
        "card_export",
        "cube_layers",
        "semantic_schema_library",
        "semantic_cube_project",
        "asset_resolve",
        "asset_list",
        "asset_glyph",
        "script_analyze",
        "draft_plan",
        "draft_generate",
    ] {
        if !names.contains(&required) {
            return Err(format!("missing tool {required}"));
        }
    }
    let tone = handle(
        &server,
        json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"fixture_tone","arguments":{}}}),
    )?
    .ok_or("fixture tool did not answer")?;
    let text = tone["result"]["content"][0]["text"]
        .as_str()
        .ok_or("fixture tool returned no text")?;
    if !text.contains("notPodcast") {
        return Err("fixture tool did not label the tone".into());
    }
    Ok(format!("mcp smoke ok ({} tools)", names.len()))
}

pub fn handle(server: &Server, message: Value) -> Result<Option<Value>, String> {
    let obj = message.as_object().ok_or("request must be an object")?;
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Ok(Some(error_response(
            obj.get("id").cloned(),
            -32600,
            "jsonrpc must be 2.0",
        )));
    }
    let id = obj.get("id").cloned();
    let notification = match &id {
        None | Some(Value::Null) => true,
        _ => false,
    };
    let method = obj.get("method").and_then(Value::as_str).unwrap_or("");
    let params = obj.get("params").cloned().unwrap_or(json!({}));
    let result: Result<Value, ToolError> = match method {
        "initialize" => initialize_result(&params).map_err(ToolError::from),
        "notifications/initialized" | "initialized" => {
            return Ok(None);
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({"tools": tool_defs()})),
        "tools/call" if std::env::args().any(|arg| arg == "--desktop") => {
            match (gen_audio_core::paths::read_mcp_addr(), params["name"].as_str()) {
                (Some(addr), Some(name)) => http::tools_call_result(&addr, name,
                    &params.get("arguments").cloned().unwrap_or(json!({})))
                    .map_err(|message| ToolError::from((-32603, message))),
                (None, _) => Err(ToolError::from((-32603, "Launch the matching desktop first".to_string()))),
                _ => Err(ToolError::from((-32602, "Missing tool name".to_string()))),
            }
        }
        "tools/call" => call_tool(server, &params),
        _ => Err(ToolError::from((
            -32601,
            format!("method not found: {method}"),
        ))),
    };
    if notification {
        return Ok(None);
    }
    match result {
        Ok(value) => Ok(Some(json!({"jsonrpc":"2.0","id": id, "result": value}))),
        Err(err) => Ok(Some(error_response_data(
            id,
            err.code,
            &err.message,
            err.data.as_ref(),
        ))),
    }
}

/// MCP revisions this server speaks, oldest first.
pub const SUPPORTED_PROTOCOLS: &[&str] = &["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];

/// A known revision is echoed. A well-formed revision newer than the newest
/// known one gets the newest known one back, which is how MCP negotiates.
/// Anything older or malformed is refused.
pub fn negotiate_protocol(requested: &str) -> Option<&'static str> {
    if let Some(known) = SUPPORTED_PROTOCOLS
        .iter()
        .find(|version| **version == requested)
    {
        return Some(known);
    }
    let dated = requested.len() == 10
        && requested.bytes().enumerate().all(|(index, byte)| {
            if index == 4 || index == 7 {
                byte == b'-'
            } else {
                byte.is_ascii_digit()
            }
        });
    let newest = SUPPORTED_PROTOCOLS[SUPPORTED_PROTOCOLS.len() - 1];
    (dated && requested > newest).then_some(newest)
}

fn initialize_result(params: &Value) -> Result<Value, (i32, String)> {
    let requested = params
        .get("protocolVersion")
        .and_then(Value::as_str)
        .unwrap_or("2024-11-05");
    let negotiated = negotiate_protocol(requested)
        .ok_or_else(|| (-32602, format!("unsupported protocolVersion {requested}")))?;
    Ok(json!({
        "protocolVersion": negotiated,
        "capabilities": {"tools": {"listChanged": false}},
        "serverInfo": {"name": "gen-audio", "version": env!("CARGO_PKG_VERSION")},
        "instructions": "Stateless Gen-Audio MCP. initialize stores no session. UI tools queue a loopback command and do not write speech. Agent ids are personas (anton, alice, khortana, rocky, and the rest of the catalog), not connector ids. Voice ids are TTS models (kokoro_onnx, kokoro_dayour, misaki, vibevoice, vibevoice_realtime, magpie, pocket_tts). af_heart is a Kokoro pack ref, not a Voice id. GET /health is liveness. GET /ready means this listener is up, not that a model is loaded. GET /control/stream is a short stateless SSE snapshot."
    }))
}

pub fn tool_defs() -> Vec<Value> {
    let mut tools = vec![
        tool("synth", "Render text to a fresh WAV using engine and personaId. Choose pocket_tts/alba, magpie/aria, vibevoice/alice or a Kokoro persona. Set output to a new filename ending in .wav. External engines require installed workers."),
        tool("improve", "Run the Python publish chain on a WAV already in the work directory."),
        tool("master_audio", "Create a separate independently verified podcast master from an issued mono 24 kHz PCM16 WAV (up to 600 seconds). Rust runs bounded, shell-free FFmpeg two-pass loudness normalization to -16 LUFS/-1.5 dBTP/LRA 4 and persists a WAV plus JSON report. This is audio processing, not speech synthesis."),
        tool("wingen.audio_mix", "Render a verified stereo float WAV from catalog audio_clip UIDs, hash-pinned files relative to the operator's GEN_AUDIO_INPUT_ROOT, or process-issued files. Supports WAV/MP3/FLAC/OGG/Opus/M4A/AAC and native resampling. Optional authored sequence has source slips, variable gaps, explicit voice overlap and speech/music-only sections. Applies gain, pan/balance, mute/solo and fades. Requires limiter:false, no loudness target, loops or ducking. Bounded synchronous execution; WAV/provenance artifacts only, not new speech or ga1 assets."),
        tool("spectrogram", "Run the Python spectrogram helper on work-directory WAVs."),
        tool("wingen.bitcube", "Analyze an authorized catalog, operator-root, or issued audio source with the native .NET/F# host. Publishes a real 3D time/frequency/layer cube PNG, point JSON, and spectrogram with source hashes, per-channel metrics and attenuation-only mixing guidance. Analysis resamples to 24 kHz and downmixes only for metrics; source audio is unchanged. Maximum 60-second analysis window. No speaker recognition, video, or calibrated LUFS claims."),
        tool("cube_revision", "Run the Python inverse-HDR cube revision sketch on a work-directory WAV."),
        tool("serve_health", "Probe a configured genaid-audio host. With no host the result is unconfigured and is not a live probe."),
        tool("connector_health", "Health for one connector id or the full roster of seven."),
        tool("connector_agent", "Run a live vendor connector against real Gen-Audio validators. Copilot checks media paths, Claude checks speaker scripts, GPT checks frame timing, and Gemini checks ga1 asset UIDs. Requires that connector's own credential and GEN_AUDIO_CONNECTOR_LIVE=1."),
        tool("list_connectors", "List connector ids and modes."),
        tool("list_engines", "List compare-list engines and whether this repo can synthesize with them."),
        tool("model_status", "Read one resident VibeVoice/PersonaPlex 7B hybrid worker status."),
        tool("model_preflight", "Check one 7B worker's exact checkpoint, CUDA, RAM, and runtime readiness."),
        tool("model_load", "Load one isolated 7B model and keep it resident for subsequent generations."),
        tool("model_unload", "Unload the currently resident VibeVoice or PersonaPlex 7B model."),
        tool("model_generate", "Generate 24 kHz speech with the resident VibeVoice 7B or PersonaPlex 7B worker."),
        tool("fixture_tone", "Write a labeled sine WAV. Not speech and not a podcast."),
        tool("benchmark_reference", "Return 2026-10-06 compare figures. measuredHere is false."),
        tool("harness_plan", "Parse the sample script and return a harness-style plan. Does not synthesize."),
        tool("ui_navigate", "Queue a viewport slide change for the local Gen-Audio window. Does not render audio."),
        tool("ui_select_tile", "Queue selection of a card id. Loads a 3D cube only when that tile has cube JSON."),
        tool("ui_flip", "Queue an explicit card flip. next:true advances one face and wraps. face selects an applicable id, or the front/back aliases. A bare call still means back. Optional personaId attaches the voice-profile payload. Does not render audio."),
        tool("ui_playback", "Queue play, pause, or seek for a library tile. A seek waits (waitMs, default 2000) for the window and returns {requested_t, landed_t, ok, reason}. Does not open the WAV in this process."),
        tool("ui_seek_report", "Desktop window only: report where a queued ui_playback seek (bus seq) landed. Records the result ui_playback returns."),
        tool("ui_cube", "Set the Cube tab mode: single, or compare (the clip's Library cube beside the same WAV's pipeline_r2 cube, one playback slice). compare takes tileId or uid. The desktop Compare button posts this same tool."),
        tool("ui_set_sidepane", "Queue Agent personas (max 8) and a Voice TTS model. Connector ids are rejected."),
        tool("ui_generate", "Generate a library clip and return a job id. For a single line of 1 to 500 characters use voice vibevoice with agents [\"alice\"], magpie with [\"aria\"], or pocket_tts with [\"alba\"]. Omit duration for natural speech length. The clip is saved when the job reaches done. cancel=true stops a running job."),
        tool("ui_compare", "Set the A/B compare list (max 2). Optional select is a user Play: focus and clock.source follow that side."),
        tool("viewport_get", "Return the reduced viewport: slides, views, focus, clock source, jobs, plus the Cube tab mode: cube_mode (single or compare) and cube_compare {tileId, clip_uid, left_method, right_method, left_cube_uid, right_cube_uid} or null. No webview."),
        tool("card_export", "Export facts() as an Adaptive Card 1.5 JSON document. The webview does not template cards."),
        tool("library_list", "List the library catalog. Does not open WAV bytes. Unavailable clips stay unavailable."),
        tool("library_rename", "Persist a semantic name and/or face name into the library catalog. Does not rewrite the WAV."),
        tool("library_harvest", "Propose a semantic name and face name from the filename and sidecar counts. apply writes a clip ref onto a persona. Does not decode the WAV."),
        tool("voice_profile_get", "Return one persona profile: tone, purpose, domain, accent, traits, refs. Not audio."),
        tool("voice_profile_list", "List personas and TTS voice models. LLM ids are connectors, not agents."),
        tool("cube_layers", "Read signal, tonality, confidence, and quality summaries from an allowlisted library cube JSON. Omits point clouds and absolute paths."),
        tool("semantic_schema_library", "Return the bundled semantic metric schemas and labeled examples. No network or live data."),
        tool("semantic_cube_project", "Validate a semantic metric cube and return a bounded page of normalized points. Missing observations remain missing; clipping is explicit. No external data fetch."),
        tool("asset_resolve", "Resolve a ga1 asset uid (or a ga:<kind>: prefix of 8+ chars) from the library catalog. Media come back as /library URLs plus sha256."),
        tool("asset_list", "Page through library assets in uid order. Optional kind; limit 1 to 100 (default 50); cursor is the last uid returned."),
        tool("asset_glyph", "Braille glyph, dot pattern, kind hue class and aria label for a ga1 uid. Visual hint only; resolve by uid."),
        tool("music_capabilities", "Return Level 0 music capabilities. No capability is claimed as configured."),
        tool("noise_generate", "Declared Level 1 noise generator. This build returns not_configured without writing assets."),
        tool("ambient_generate", "Declared Level 1 ambient generator. This build returns not_configured without writing assets."),
        tool("midi_import", "Declared bounded MIDI import. This build returns not_configured without copying or decoding files."),
        tool("midi_compose", "Declared structured MIDI composer. This build returns not_configured without evaluating note data."),
        tool("midi_export", "Declared MIDI export. This build returns not_configured without reading assets."),
        tool("instrument_list", "Declared instrument catalog. This build returns not_configured until a verified bank is configured."),
        tool("instrument_render", "Declared Level 2 instrument renderer. This build returns not_configured without loading a bank."),
        tool("music_generate", "Declared symbolic/model music generator. This build returns not_configured without loading weights."),
        tool("audio_encode", "Declared audio encoder. This build returns not_configured without re-encoding or minting assets."),
        tool("music_job_status", "Declared music job status. This build has no Level 0 job registry."),
        tool("music_job_cancel", "Declared music job cancellation. This build has no Level 0 job registry."),
        tool("music_stream_open", "Declared Teams-compatible music stream. This build returns not_configured without streaming."),
        tool("music_stream_status", "Declared music stream status. This build has no active Level 0 streams."),
        tool("music_stream_close", "Declared music stream close. This build has no active Level 0 streams."),
    ];
    tools.extend(authoring::definitions());
    tools
}

static UID_PROP: std::sync::LazyLock<Value> = std::sync::LazyLock::new(
    || json!({"type": "string", "description": "ga1 asset uid, ga:<kind>:<26 base32>", "maxLength": 44}),
);

fn tool(name: &str, description: &str) -> Value {
    let (properties, required) = match name {
        "wingen.bitcube" => (json!({"source":gen_audio_core::mix::source_schema(),
            "output":{"type":"string","maxLength":100,"pattern":"^[A-Za-z0-9][A-Za-z0-9._-]*\\.json$"},
            "startMs":{"type":"integer","minimum":0,"maximum":600000},
            "durationMs":{"type":"integer","minimum":1,"maximum":60000}}), json!(["source","output"])),
        "wingen.audio_mix" => (json!({"project":gen_audio_core::mix::project_schema(),"output":{"type":"string","maxLength":128,"pattern":"^[A-Za-z0-9][A-Za-z0-9._-]*\\.wav$"}}), json!(["project","output"])),
        "semantic_cube_project" => (json!({"document":{"type":"object"},"offset":{"type":"integer","minimum":0,"maximum":32768},"limit":{"type":"integer","minimum":1,"maximum":2048,"default":2048}}), json!(["document"])),
        "synth" => (
            json!({
                "script": {"type": "string"},
                "castMap": {"type": "string"},
                "engine": {"type": "string", "enum": ["adaptive", "kokoro_dayour", "kokoro_onnx", "livevoice", "magpie", "pocket_tts", "vibevoice", "vibevoice_realtime"], "default": "kokoro_onnx"},
                "text": {"type": "string", "minLength": 1, "maxLength": 500},
                "personaId": {"type": "string"},
                "speed": {"type": "number", "minimum": 0.5, "maximum": 2},
                "energy": {"type": "number", "minimum": -1, "maximum": 1},
                "delivery": {"type": "string", "enum": ["neutral", "happy", "tired", "energetic"]},
                "output": {"type": "string"},
                "provider": {"type": "string", "pattern": "^[A-Za-z][A-Za-z0-9]*ExecutionProvider$"},
                "vocab": {"type": "string"},
                "trim": {"type": "boolean"},
                "continuous": {"type": "boolean"},
                "misakiG2p": {"type": "boolean"},
                "sentencePause": {"type": "number", "minimum": 0, "maximum": 5},
                "clausePause": {"type": "number", "minimum": 0, "maximum": 5},
                "gap": {"type": "number", "minimum": 0, "maximum": 30},
                "improve": {"type": "boolean"},
                "cleanupProfile": {"type": "string", "enum": ["publish", "agentvoice_24k"]}
            }),
            json!(["output"]),
        ),
        "improve" => (
            json!({"input": {"type": "string"}, "output": {"type": "string"}}),
            json!(["input", "output"]),
        ),
        "master_audio" => (
            json!({
                "input": {
                    "type": "string",
                    "minLength": 5,
                    "maxLength": 180,
                    "pattern": "^[A-Za-z0-9][A-Za-z0-9_.-]*\\.wav$",
                    "description": "Issued scratch WAV basename; mono 24 kHz PCM16, at most 600 seconds."
                },
                "output": {
                    "type": "string",
                    "minLength": 5,
                    "maxLength": 180,
                    "pattern": "^[A-Za-z0-9][A-Za-z0-9_.-]*\\.wav$",
                    "description": "Optional unique unused scratch WAV basename. Never overwrites the input."
                }
            }),
            json!(["input"]),
        ),
        "cube_revision" => (
            json!({"input": {"type": "string"}, "output": {"type": "string"}, "maxSteps": {"type": "integer"}}),
            json!(["input", "output"]),
        ),
        "spectrogram" => (
            json!({"before": {"type": "string"}, "after": {"type": "string"}}),
            json!(["before"]),
        ),
        "model_status" | "model_preflight" | "model_load" | "model_unload" => (
            json!({"engine": {"type": "string", "enum": ["vibevoice", "personaplex"]}}),
            json!(["engine"]),
        ),
        "model_generate" => (
            json!({
                "engine": {"type": "string", "enum": ["vibevoice", "personaplex"]},
                "scriptText": {"type": "string", "maxLength": 8192},
                "inputAudio": {"type": "string"},
                "wordStarts": {"type": "array", "items": {"type": "number", "minimum": 0, "exclusiveMaximum": 60},
                    "description": "For timed PersonaPlex narration, supply one increasing onset in seconds per scriptText word."},
                "voiceCode": {"type": "string", "pattern": "^(NAT[FM][0-3]|VAR[FM][0-4])$",
                    "description": "Verified PersonaPlex stock prompt. Omit voiceRefs when using a voiceCode."},
                "persona": {"type": "string", "maxLength": 8192},
                "voiceRefs": {"type": "array", "items": {"type": "string"}, "maxItems": 4},
                "agentNames": {"type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 128}, "maxItems": 8},
                "output": {"type": "string", "description": "Absolute or relative path under the configured durable output root."},
                "maxNewTokens": {"type": "integer", "minimum": 1, "maximum": 1024},
                "maxSeconds": {"type": "number", "exclusiveMinimum": 0, "maximum": 60},
                "timeoutSeconds": {"type": "number", "exclusiveMinimum": 0, "maximum": 1800},
                "seed": {"type": "integer", "minimum": 0},
                "cfgScale": {"type": "number", "minimum": 0, "maximum": 4},
                "inferenceSteps": {"type": "integer", "minimum": 1, "maximum": 50}
            }),
            json!(["engine"]),
        ),
        "music_capabilities" => (json!({}), json!([])),
        "noise_generate" => (json!({
            "color":{"type":"string","enum":["white","pink","brown","blue","violet","grey"]},
            "durationMs":{"type":"integer","minimum":100,"maximum":600000},
            "sampleRate":{"type":"integer","enum":[16000,24000,44100,48000]},
            "channels":{"type":"integer","enum":[1,2]},
            "seed":{"type":"integer","minimum":0},
            "levelMdbfs":{"type":"integer","minimum":-60000,"maximum":-6000},
            "widthMilli":{"type":"integer","minimum":0,"maximum":1000},
            "loop":{"type":"boolean"},"loopXfadeMs":{"type":"integer","minimum":0,"maximum":5000},
            "bitDepth":{"type":"string","enum":["pcm16","pcm24","f32"]},
            "output":{"type":"string","maxLength":128},"waitMs":{"type":"integer","minimum":0,"maximum":10000}
        }), json!(["color","durationMs"])),
        "ambient_generate" => (json!({
            "scene":{"type":"string","enum":["rain","wind","surf","stream","fire","room_tone","crowd","cafe","night","thunder"]},
            "durationMs":{"type":"integer","minimum":100,"maximum":600000},
            "intensityMilli":{"type":"integer","minimum":0,"maximum":1000},
            "variationMilli":{"type":"integer","minimum":0,"maximum":1000},
            "sampleRate":{"type":"integer","enum":[16000,24000,44100,48000]},
            "channels":{"type":"integer","enum":[1,2]},"seed":{"type":"integer","minimum":0},
            "levelMdbfs":{"type":"integer","minimum":-60000,"maximum":-6000},
            "loop":{"type":"boolean"},"loopXfadeMs":{"type":"integer","minimum":0,"maximum":5000},
            "bitDepth":{"type":"string","enum":["pcm16","pcm24","f32"]},
            "output":{"type":"string","maxLength":128},"waitMs":{"type":"integer","minimum":0,"maximum":10000}
        }), json!(["scene","durationMs"])),
        "midi_import" => (json!({
            "input":{"type":"string","maxLength":128},"preserveSysex":{"type":"boolean"}
        }), json!(["input"])),
        "midi_compose" => (json!({
            "ppqn":{"type":"integer","minimum":24,"maximum":960},
            "tempoBpmMilli":{"type":"integer","minimum":20000,"maximum":300000},
            "timeSig":{"type":"string","pattern":"^(1|2|3|4|5|6|7|9|12)/(2|4|8|16)$"},
            "keySig":{"type":"string","pattern":"^[A-G](#|b)?:(maj|min)$"},
            "smfFormat":{"type":"integer","enum":[0,1]},"gmReset":{"type":"boolean"},
            "tracks":{"type":"array","minItems":1,"maxItems":16,"items":{"type":"object"}},
            "output":{"type":"string","maxLength":128}
        }), json!(["tracks"])),
        "midi_export" => (json!({
            "uid":{"type":"string","maxLength":48},"smfFormat":{"type":"integer","enum":[0,1]},
            "output":{"type":"string","maxLength":128}
        }), json!(["uid"])),
        "instrument_list" => (json!({
            "family":{"type":"string","maxLength":32},"bank":{"type":"string","maxLength":48}
        }), json!([])),
        "instrument_render" => (json!({
            "midi":{"type":"string","maxLength":48},"backend":{"type":"string","maxLength":80},
            "programOverrides":{"type":"array","maxItems":16,"items":{"type":"object"}},
            "maxPolyphony":{"type":"integer","minimum":1,"maximum":64},
            "reverbMilli":{"type":"integer","minimum":0,"maximum":1000},
            "tailMs":{"type":"integer","minimum":0,"maximum":10000},
            "sampleRate":{"type":"integer","enum":[16000,24000,44100,48000]},
            "channels":{"type":"integer","enum":[1,2]},
            "bitDepth":{"type":"string","enum":["pcm16","pcm24","f32"]},
            "output":{"type":"string","maxLength":128},"waitMs":{"type":"integer","minimum":0,"maximum":10000}
        }), json!(["midi"])),
        "music_generate" => (json!({
            "engine":{"type":"string","enum":["symbolic_v1","ace_step","magenta_rt","musicgen"]},
            "prompt":{"type":"string","maxLength":500},"genre":{"type":"string","maxLength":32},
            "mood":{"type":"string","maxLength":32},"tempoBpmMilli":{"type":"integer","minimum":40000,"maximum":220000},
            "keySig":{"type":"string","pattern":"^[A-G](#|b)?:(maj|min)$"},
            "instruments":{"type":"array","maxItems":8,"uniqueItems":true,"items":{"type":"string","maxLength":32}},
            "durationMs":{"type":"integer","minimum":1000,"maximum":300000},
            "seed":{"type":"integer","minimum":0},"loopable":{"type":"boolean"},"emitMidi":{"type":"boolean"},
            "sampleRate":{"type":"integer","enum":[16000,24000,44100,48000]},
            "channels":{"type":"integer","enum":[1,2]},
            "output":{"type":"string","maxLength":128},"waitMs":{"type":"integer","minimum":0,"maximum":10000}
        }), json!(["durationMs"])),
        "audio_encode" => (json!({
            "uid":{"type":"string","maxLength":48},"codec":{"type":"string","enum":["wav","flac","ogg_opus","mp3"]},
            "sampleRate":{"type":"integer","enum":[16000,24000,44100,48000]},
            "channels":{"type":"integer","enum":[1,2]},"bitDepth":{"type":"string","enum":["pcm16","pcm24","f32"]},
            "opusBitrateKbps":{"type":"integer","minimum":32,"maximum":256}
        }), json!(["uid","codec"])),
        "music_job_status" | "music_job_cancel" => (json!({
            "jobId":{"type":"string","minLength":1,"maxLength":36}
        }), json!(["jobId"])),
        "music_stream_open" => (json!({
            "source":{"type":"string","maxLength":48},"sink":{"type":"string","enum":["teams_rtm_pcm16k_20ms"]},
            "loop":{"type":"boolean"},"startOffsetMs":{"type":"integer","minimum":0,"maximum":600000},
            "maxDurationMs":{"type":"integer","minimum":1000,"maximum":14400000},
            "levelMdb":{"type":"integer","minimum":-40000,"maximum":0},
            "consentRef":{"type":"string","maxLength":128}
        }), json!(["source","sink"])),
        "music_stream_status" | "music_stream_close" => (json!({
            "streamId":{"type":"string","minLength":1,"maxLength":36}
        }), json!(["streamId"])),
        "serve_health" => (
            json!({"host": {"type": "string"}, "port": {"type": "integer"}, "probe": {"type": "boolean"}}),
            json!([]),
        ),
        "connector_health" => (json!({"id": {"type": "string"}}), json!([])),
        "ui_navigate" => (
            json!({
                "slide": {"type": "string", "description": "slide:<slug> (e.g. slide:library). A bare slug is a deprecated alias: it resolves and the result carries a deprecation note."},
                "tileId": {"type": "string"},
                "uid": UID_PROP.clone()
            }),
            json!(["slide"]),
        ),
        "ui_select_tile" => (
            json!({"tileId": {"type": "string"}, "uid": UID_PROP.clone()}),
            json!([]),
        ),
        "ui_flip" => (
            json!({"tileId": {"type": "string"}, "uid": UID_PROP.clone(), "view": {"type": "string"}, "next": {"type": "boolean"}, "flipped": {"type": "boolean"}, "face": {"type": "string"}, "section": {"type": "string"}, "personaId": {"type": "string"}}),
            json!([]),
        ),
        "ui_playback" => (
            json!({"tileId": {"type": "string"}, "uid": UID_PROP.clone(), "action": {"type": "string"}, "seconds": {"type": "number"}, "origin": {"type": "string", "enum": ["user", "auto"], "description": "play only; default user"}, "waitMs": {"type": "integer", "minimum": 0, "maximum": 10000, "description": "seek only; default 2000"}}),
            json!(["action"]),
        ),
        "ui_cube" => (
            json!({
                "mode": {"type": "string", "enum": control::CUBE_MODES, "description": "single, or compare (Library acoustic measurements rev 5 beside Pipeline formulas rev 2 on the same WAV)"},
                "tileId": {"type": "string", "description": "library clip tile id, e.g. lib-misaki-kokoro; compare only needs it when no clip is in Compare yet"},
                "uid": UID_PROP.clone()
            }),
            json!(["mode"]),
        ),
        "ui_seek_report" => (
            json!({"seq": {"type": "integer", "minimum": 1}, "requested_t": {"type": "number"}, "landed_t": {"type": ["number", "null"]}, "ok": {"type": "boolean"}, "reason": {"type": "string", "maxLength": 240}}),
            json!(["seq", "requested_t", "landed_t", "ok", "reason"]),
        ),
        "connector_agent" => (
            json!({
                "id": {"type": "string", "enum": ["copilot", "claude", "gpt", "gemini"]},
                "focus": {"type": "string", "maxLength": 400},
                "maxRounds": {"type": "integer", "minimum": 1, "maximum": 5}
            }),
            json!(["id"]),
        ),
        "asset_resolve" | "asset_glyph" => (json!({"uid": UID_PROP.clone()}), json!(["uid"])),
        "asset_list" => (
            json!({"kind": {"type": "string"}, "cursor": {"type": "string"}, "limit": {"type": "integer", "minimum": 1, "maximum": 100}}),
            json!([]),
        ),
        "ui_set_sidepane" => (
            json!({"agents": {"type": "array"}, "voice": {"type": "string"}, "durationMin": {"type": "number", "minimum": 0.0833333333, "maximum": 120}, "promptNote": {"type": "string"}}),
            json!(["agents", "voice"]),
        ),
        "ui_generate" => (
            json!({"agents": {"type": "array"}, "voice": {"type": "string"}, "durationMin": {"type": "number", "minimum": 0.0833333333, "maximum": 120}, "duration_s": {"type": "number", "minimum": 0.5, "maximum": 7200}, "prompt": {"type": "string"}, "promptNote": {"type": "string"}, "prompt_ref": {"type": "string"}, "focus": {"type": "boolean"}, "cancel": {"type": "boolean"}, "job": {"type": "string"}, "provider": {"type": "string", "pattern": "^[A-Za-z][A-Za-z0-9]*ExecutionProvider$"}, "vocab": {"type": "string"}, "trim": {"type": "boolean"}, "continuous": {"type": "boolean"}, "misakiG2p": {"type": "boolean"}, "sentencePause": {"type": "number", "minimum": 0, "maximum": 5}, "clausePause": {"type": "number", "minimum": 0, "maximum": 5}}),
            json!(["agents", "voice"]),
        ),
        "ui_compare" => (
            json!({"uids": {"type": "array"}, "select": {"type": "string"}}),
            json!(["uids"]),
        ),
        "card_export" => (
            json!({"uid": {"type": "string"}, "format": {"type": "string"}}),
            json!(["uid"]),
        ),
        "library_rename" => (
            json!({"clipId": {"type": "string"}, "semanticName": {"type": "string"}, "faceName": {"type": "string"}}),
            json!(["clipId"]),
        ),
        "library_harvest" => (
            json!({"clipId": {"type": "string"}, "personaId": {"type": "string"}, "apply": {"type": "boolean"}}),
            json!(["clipId"]),
        ),
        "cube_layers" => (json!({"clipId": {"type": "string"}}), json!(["clipId"])),
        "voice_profile_get" => (
            json!({"personaId": {"type": "string"}, "agentName": {"type": "string"}}),
            json!(["personaId"]),
        ),
        _ => (json!({}), json!([])),
    };
    json!({
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "additionalProperties": false,
            "properties": properties,
            "required": required
        }
    })
}

fn music_level_zero(name: &str, args: &Value) -> Result<Value, ToolError> {
    let required: &[&str] = match name {
        "noise_generate" => &["color", "durationMs"],
        "ambient_generate" => &["scene", "durationMs"],
        "midi_import" => &["input"],
        "midi_compose" => &["tracks"],
        "midi_export" => &["uid"],
        "instrument_render" => &["midi"],
        "music_generate" => &["durationMs"],
        "audio_encode" => &["uid", "codec"],
        "music_job_status" | "music_job_cancel" => &["jobId"],
        "music_stream_open" => &["source", "sink"],
        "music_stream_status" | "music_stream_close" => &["streamId"],
        _ => &[],
    };
    for key in required {
        if args.get(key).is_none_or(Value::is_null) {
            return Err((-32602, format!("music tool {name} requires {key}")).into());
        }
    }
    let expect_string = |key: &str| -> Result<(), ToolError> {
        match args.get(key) {
            None => Ok(()),
            Some(Value::String(value)) if !value.is_empty() && value.len() <= 8192 => Ok(()),
            _ => Err((-32602, format!("{key} must be a non-empty string")).into()),
        }
    };
    let expect_integer = |key: &str, minimum: i64, maximum: i64| -> Result<(), ToolError> {
        match args.get(key) {
            None => Ok(()),
            Some(value) => value
                .as_i64()
                .filter(|number| (minimum..=maximum).contains(number))
                .map(|_| ())
                .ok_or_else(|| (-32602, format!("{key} must be an integer in {minimum}..={maximum}")).into()),
        }
    };
    for key in [
        "color", "scene", "input", "uid", "midi", "codec", "jobId", "source",
        "sink", "streamId", "prompt", "genre", "mood", "keySig", "backend",
    ] {
        expect_string(key)?;
    }
    if let Some(color) = args.get("color").and_then(Value::as_str) {
        if !["white", "pink", "brown", "blue", "violet", "grey"].contains(&color) {
            return Err((-32602, "color is not a supported noise color".to_string()).into());
        }
    }
    if let Some(scene) = args.get("scene").and_then(Value::as_str) {
        if !["rain", "wind", "surf", "stream", "fire", "room_tone", "crowd", "cafe", "night", "thunder"].contains(&scene) {
            return Err((-32602, "scene is not a supported ambient scene".to_string()).into());
        }
    }
    if let Some(sink) = args.get("sink").and_then(Value::as_str) {
        if sink != "teams_rtm_pcm16k_20ms" {
            return Err((-32602, "sink must be teams_rtm_pcm16k_20ms".to_string()).into());
        }
    }
    expect_integer("durationMs", 100, 600000)?;
    expect_integer("waitMs", 0, 10000)?;
    if name == "music_generate" {
        expect_integer("durationMs", 1000, 300000)?;
        if args.get("prompt").is_none() && args.get("genre").is_none() {
            return Err((-32602, "music_generate requires prompt or genre".to_string()).into());
        }
    }
    if name == "midi_compose" && !args.get("tracks").is_some_and(Value::is_array) {
        return Err((-32602, "tracks must be an array".to_string()).into());
    }
    Ok(json!({
        "ok": false,
        "code": "not_configured",
        "tool": name,
        "reason": format!("{name} is declared but not implemented in this Level 0 build")
    }))
}

pub fn call_tool(server: &Server, params: &Value) -> Result<Value, ToolError> {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .ok_or((-32602, "tools/call needs a name".into()))?;
    let args = params.get("arguments").cloned().unwrap_or(json!({}));
    if authoring::handles(name) {
        let payload = authoring::call(name, &args).map_err(|error| (-32602, error))?;
        return Ok(json!({
            "content": [{"type": "text", "text": payload.to_string()}],
            "isError": false
        }));
    }
    known_arguments(name, &args)?;
    let payload = match name {
        "wingen.bitcube" => gen_audio_core::bitcube::analyze(&server.scratch, server.repo.as_deref(), &args)?,
        "wingen.audio_mix" => gen_audio_core::mix_render::render(&server.scratch, server.repo.as_deref(), &args)?,
        "semantic_schema_library" => gen_audio_core::semantic_cube::library(),
        "semantic_cube_project" => {
            let page_value = |key: &str, default: usize, maximum: usize| -> Result<usize, ToolError> {
                match args.get(key) {
                    None => Ok(default),
                    Some(value) => value.as_u64()
                        .filter(|n| *n <= maximum as u64)
                        .map(|n| n as usize)
                        .ok_or_else(|| ToolError::from((-32602, format!("invalid {key}")))),
                }
            };
            let offset = page_value("offset", 0, 32768)?;
            let limit = page_value("limit", 2048, 2048)?;
            gen_audio_core::semantic_cube::project_page(&args["document"], offset, limit)
                .map_err(|error| (-32602, error))?
        }
        "synth" => synth(server, &args)?,
        "improve" => python_tool(server, PythonTool::Improve, &args)?,
        "master_audio" => gen_audio_core::mastering::master(&server.scratch, &args)
            .map_err(|error| (-32602, error))?,
        "spectrogram" => python_tool(server, PythonTool::Spectrogram, &args)?,
        "cube_revision" => python_tool(server, PythonTool::Cube, &args)?,
        "serve_health" => serve_health(&args)?,
        "connector_health" => connector_health(&args)?,
        "connector_agent" => {
            let id = args
                .get("id")
                .and_then(Value::as_str)
                .ok_or((-32602, "id is required".to_string()))?;
            let rounds = match args.get("maxRounds") {
                None => 3,
                Some(value) => value
                    .as_u64()
                    .and_then(|number| u32::try_from(number).ok())
                    .ok_or((-32602, "maxRounds must be an integer".to_string()))?,
            };
            let report = gen_audio_connectors::agent::run(
                id,
                args.get("focus").and_then(Value::as_str),
                rounds,
            )
            .map_err(|error| (-32602, error.to_string()))?;
            let mut value = json!(report);
            value["synthesizedSpeech"] = json!(false);
            value
        }
        "list_connectors" => json!({"connectors": health_all()}),
        "model_status" => model_worker::call("status", &args).map_err(|error| (-32602, error))?,
        "model_preflight" => {
            model_worker::call("preflight", &args).map_err(|error| (-32602, error))?
        }
        "model_load" => model_worker::call("load", &args).map_err(|error| (-32602, error))?,
        "model_unload" => model_worker::call("unload", &args).map_err(|error| (-32602, error))?,
        "model_generate" => {
            let names: Vec<String> = serde_json::from_value(args.get("agentNames").cloned().unwrap_or_else(|| json!([])))
                .map_err(|_| (-32602, "agentNames must be an array of names".to_string()))?;
            let expected = gen_audio_core::audio_metadata::for_agents(&names).map_err(|error| (-32602, error))?;
            let mut result =
                model_worker::call("generate", &args).map_err(|error| (-32602, error))?;
            if result["synthesizedSpeech"] == true {
                if result.get("metadata").cloned().unwrap_or_else(|| json!({})) != expected {
                    return Err((-32603, "Worker attribution differs from the requested speakers".to_string()).into());
                }
                let saved = gen_audio_core::library_store::save_worker_synthesized(&result)
                    .map_err(|error| (-32603, error))?;
                result["assetUid"] = saved["uid"].clone();
                result["librarySaved"] = json!(true);
                result["wavUrl"] = saved["wavUrl"].clone();
                result["cubeJsonUrl"] = saved["cubeJsonUrl"].clone();
            }
            result
        }
        "music_capabilities" => {
            let capabilities = [
                "noise", "ambient", "midi_io", "midi_compose", "instrument_render",
                "music_model", "mix", "encode", "teams_prompt", "teams_stream",
                "midi_devices", "midi2",
            ].map(|id| json!({"id": id, "status": "not_configured"}));
            json!({
                "ok": true, "level": 0, "capabilities": capabilities,
                "liveModel": false, "weightsBundled": false
            })
        }
        "noise_generate" | "ambient_generate" | "midi_import" | "midi_compose"
        | "midi_export" | "instrument_list" | "instrument_render" | "music_generate"
        | "audio_encode" | "music_job_status" | "music_job_cancel"
        | "music_stream_open" | "music_stream_status" | "music_stream_close" => {
            music_level_zero(name, &args)?
        }
        "list_engines" => {
            json!({"liveSynth": false, "weightsBundled": false, "engines": engines::engines()})
        }
        "fixture_tone" => fixture(server)?,
        "benchmark_reference" => {
            json!({"measuredHere": false, "sourceNote": SOURCE_NOTE, "rows": reference_rows()})
        }
        "harness_plan" => harness_plan(server)?,
        "ui_navigate" => control::ui_navigate(&args)?,
        "ui_select_tile" => control::ui_select_tile(&args)?,
        "ui_flip" => match control::ui_flip(&args) {
            Ok(value) => value,
            Err((code, message, data)) => {
                return Err(ToolError {
                    code,
                    message,
                    data,
                })
            }
        },
        "ui_playback" => control::ui_playback(&args)?,
        "ui_cube" => control::ui_cube(&args)?,
        "ui_seek_report" => control::ui_seek_report(&args)?,
        "ui_set_sidepane" => control::ui_set_sidepane(&args)?,
        "ui_generate" => control::ui_generate(&args)?,
        "ui_compare" => control::ui_compare(&args)?,
        "viewport_get" => control::viewport_get(),
        "card_export" => control::card_export(&args)?,
        "library_list" => control::library_list(),
        "library_rename" => control::library_rename(&args)?,
        "library_harvest" => control::library_harvest(server.repo.as_deref(), &args)?,
        "cube_layers" => control::cube_layers(server.repo.as_deref(), &args)?,
        "voice_profile_get" => control::voice_profile_get(&args)?,
        "voice_profile_list" => control::voice_profile_list(),
        "asset_resolve" => assets::asset_resolve(&args)?,
        "asset_list" => assets::asset_list(&args)?,
        "asset_glyph" => assets::asset_glyph(&args)?,
        _ => return Err(ToolError::from((-32602, format!("unknown tool {name}")))),
    };
    Ok(json!({
        "content": [{"type": "text", "text": payload.to_string()}],
        "isError": payload.get("ok").and_then(Value::as_bool) == Some(false)
    }))
}

/// Argument names each tool accepts. Must equal the tool's advertised
/// inputSchema properties (tested): the UI and agents speak one contract.
fn allowed_arguments(name: &str) -> &'static [&'static str] {
    match name {
        "wingen.bitcube" => &["source","output","startMs","durationMs"],
        "wingen.audio_mix" => &["project","output"],
        "semantic_schema_library" => &[],
        "semantic_cube_project" => &["document", "offset", "limit"],
        "music_capabilities" => &[],
        "noise_generate" => &[
            "color", "durationMs", "sampleRate", "channels", "seed", "levelMdbfs",
            "widthMilli", "loop", "loopXfadeMs", "bitDepth", "output", "waitMs",
        ],
        "ambient_generate" => &[
            "scene", "durationMs", "intensityMilli", "variationMilli", "sampleRate",
            "channels", "seed", "levelMdbfs", "loop", "loopXfadeMs", "bitDepth",
            "output", "waitMs",
        ],
        "midi_import" => &["input", "preserveSysex"],
        "midi_compose" => &[
            "ppqn", "tempoBpmMilli", "timeSig", "keySig", "smfFormat", "gmReset",
            "tracks", "output",
        ],
        "midi_export" => &["uid", "smfFormat", "output"],
        "instrument_list" => &["family", "bank"],
        "instrument_render" => &[
            "midi", "backend", "programOverrides", "maxPolyphony", "reverbMilli",
            "tailMs", "sampleRate", "channels", "bitDepth", "output", "waitMs",
        ],
        "music_generate" => &[
            "engine", "prompt", "genre", "mood", "tempoBpmMilli", "keySig",
            "instruments", "durationMs", "seed", "loopable", "emitMidi",
            "sampleRate", "channels", "output", "waitMs",
        ],
        "audio_encode" => &["uid", "codec", "sampleRate", "channels", "bitDepth", "opusBitrateKbps"],
        "music_job_status" | "music_job_cancel" => &["jobId"],
        "music_stream_open" => &["source", "sink", "loop", "startOffsetMs", "maxDurationMs", "levelMdb", "consentRef"],
        "music_stream_status" | "music_stream_close" => &["streamId"],
        "synth" => &[
            "script",
            "castMap",
            "engine",
            "text",
            "personaId",
            "speed",
            "energy",
            "delivery",
            "output",
            "provider",
            "vocab",
            "trim",
            "continuous",
            "misakiG2p",
            "sentencePause",
            "clausePause",
            "gap",
            "improve",
            "cleanupProfile",
        ],
        "improve" => &["input", "output"],
        "master_audio" => &["input", "output"],
        "spectrogram" => &["before", "after"],
        "cube_revision" => &["input", "output", "maxSteps"],
        "serve_health" => &["host", "port", "probe"],
        "model_status" | "model_preflight" | "model_load" | "model_unload" => &["engine"],
        "model_generate" => &[
            "engine",
            "scriptText",
            "inputAudio",
            "wordStarts",
            "voiceCode",
            "persona",
            "voiceRefs",
            "agentNames",
            "output",
            "maxNewTokens",
            "maxSeconds",
            "timeoutSeconds",
            "seed",
            "cfgScale",
            "inferenceSteps",
        ],
        "connector_health" => &["id"],
        "connector_agent" => &["id", "focus", "maxRounds"],
        "list_connectors"
        | "list_engines"
        | "fixture_tone"
        | "benchmark_reference"
        | "harness_plan"
        | "library_list"
        | "voice_profile_list" => &[],
        "ui_navigate" => &["slide", "tileId", "uid"],
        "ui_select_tile" => &["tileId", "uid"],
        "ui_flip" => &[
            "tileId",
            "uid",
            "view",
            "next",
            "flipped",
            "face",
            "section",
            "personaId",
        ],
        "ui_playback" => &["tileId", "uid", "action", "seconds", "origin", "waitMs"],
        "ui_cube" => &["mode", "tileId", "uid"],
        "ui_seek_report" => &["seq", "requested_t", "landed_t", "ok", "reason"],
        "asset_resolve" | "asset_glyph" => &["uid"],
        "asset_list" => &["kind", "cursor", "limit"],
        "ui_set_sidepane" => &["agents", "voice", "durationMin", "promptNote"],
        "ui_generate" => &[
            "agents",
            "voice",
            "durationMin",
            "duration_s",
            "prompt",
            "promptNote",
            "prompt_ref",
            "focus",
            "cancel",
            "job",
            "provider",
            "vocab",
            "trim",
            "continuous",
            "misakiG2p",
            "sentencePause",
            "clausePause",
        ],
        "ui_compare" => &["uids", "select"],
        "viewport_get" => &[],
        "card_export" => &["uid", "format"],
        "library_rename" => &["clipId", "semanticName", "faceName"],
        "library_harvest" => &["clipId", "personaId", "apply"],
        "cube_layers" => &["clipId"],
        "script_analyze" => &[
            "bitnetClipId",
            "scriptText",
            "agents",
            "indexing",
            "durationMinutes",
            "wordsPerMinute",
        ],
        "draft_plan" => &["request", "connector"],
        "draft_generate" => &["request", "connector", "promptSha256", "confirmed"],
        "voice_profile_get" => &["personaId", "agentName"],
        _ => &[],
    }
}

fn known_arguments(name: &str, args: &Value) -> Result<(), (i32, String)> {
    let allowed = allowed_arguments(name);
    let obj = args
        .as_object()
        .ok_or((-32602, "arguments must be an object".to_string()))?;
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err((-32602, format!("unexpected argument {key}")));
        }
    }
    Ok(())
}

fn synth(server: &Server, args: &Value) -> Result<Value, (i32, String)> {
    let engine = args
        .get("engine")
        .and_then(Value::as_str)
        .unwrap_or("kokoro_onnx");
    match server.repo.as_deref() {
        Some(repo) => match bridge::plan(PythonTool::Synth, repo, &server.scratch, args) {
            Err(message) if message.contains("No speech was invented") => {
                let progress = control::note_progress(engine, "refused", &message, false);
                Ok(json!({
                    "ok": false,
                    "synthesized": false,
                    "synthesizedSpeech": false,
                    "phase": "refused",
                    "reason": message,
                    "progress": progress
                }))
            }
            Err(message) => Err((-32602, message)),
            Ok(plan) => {
                let _ = control::note_progress(
                    engine,
                    "running",
                    &format!("{engine} synth started"),
                    false,
                );
                let mut ran = bridge::run_plan(&plan).map_err(|message| (-32603, message))?;
                let speech = ran.get("synthesizedSpeech").and_then(Value::as_bool) == Some(true);
                if speech {
                    let output = plan
                        .speech
                        .as_ref()
                        .ok_or((-32603, "verified synthesis output is missing".to_string()))?;
                    server
                        .scratch
                        .adopt_new_files()
                        .map_err(|message| (-32603, message))?;
                    let wav_name = output
                        .wav
                        .file_name()
                        .and_then(|name| name.to_str())
                        .ok_or((-32603, "synthesis WAV has no file name".to_string()))?;
                    let manifest_name = output
                        .manifest
                        .file_name()
                        .and_then(|name| name.to_str())
                        .ok_or((-32603, "synthesis manifest has no file name".to_string()))?;
                    let evidence = ran["speechEvidence"].clone();
                    let bytes = std::fs::read(&output.wav)
                        .map_err(|err| (-32603, err.to_string()))?;
                    ran["wav"] = json!(wav_name);
                    ran["manifest"] = json!(manifest_name);
                    ran["engine"] = evidence["engine"].clone();
                    ran["sample_rate"] = evidence["sampleRate"].clone();
                    ran["samples"] = evidence["frames"].clone();
                    ran["sha256"] =
                        json!(gen_audio_core::asset::sha256_hex(&bytes));
                }
                let phase = if speech { "ok" } else { "refused" };
                let detail = if speech {
                    "synth reported speech"
                } else {
                    "synth finished without a speech claim"
                };
                ran["phase"] = json!(phase);
                if speech && args.get("text").is_some() {
                    let output = plan.speech.as_ref().ok_or((-32603, "sample output missing".into()))?;
                    let bytes = std::fs::read(&output.wav).map_err(|err| (-32603, err.to_string()))?;
                    let digest = gen_audio_core::asset::sha256_hex(&bytes);
                    let root = gen_audio_core::library_store::user_library_dir()
                        .map_err(|err| (-32603, err))?;
                    let folder = root.join("voice-samples");
                    std::fs::create_dir_all(&folder).map_err(|err| (-32603, err.to_string()))?;
                    let folder = folder.canonicalize().map_err(|err| (-32603, err.to_string()))?;
                    if !folder.starts_with(&root) {
                        return Err((-32603, "voice sample folder escaped the library".into()));
                    }
                    let cube = std::fs::read(output.wav.with_extension("cube.json"))
                        .map_err(|err| (-32603, err.to_string()))?;
                    let cube_hash = gen_audio_core::asset::sha256_hex(&cube);
                    if ran["cubeSha256"] != cube_hash {
                        return Err((-32603, "Synthesis cube changed during publication".into()));
                    }
                    let cube_name = format!("{cube_hash}.cube.json");
                    let cube_dest = folder.join(&cube_name);
                    match std::fs::OpenOptions::new().write(true).create_new(true).open(&cube_dest) {
                        Ok(mut file) => std::io::Write::write_all(&mut file, &cube)
                            .map_err(|err| (-32603, err.to_string()))?,
                        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                            if !cube_dest.symlink_metadata().is_ok_and(|meta| meta.is_file())
                                || std::fs::read(&cube_dest).ok().as_ref() != Some(&cube) {
                                return Err((-32603, "Unexpected existing sample cube".into()));
                            }
                        }
                        Err(err) => return Err((-32603, err.to_string())),
                    }
                    ran["cubeJsonUrl"] = json!(format!("/library/voice-samples/{cube_name}"));
                    let destination = folder.join(format!("{digest}.wav"));
                    match std::fs::OpenOptions::new().write(true).create_new(true).open(&destination) {
                        Ok(mut file) => std::io::Write::write_all(&mut file, &bytes)
                            .map_err(|err| (-32603, err.to_string()))?,
                        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                            if destination.symlink_metadata().map_err(|err| (-32603, err.to_string()))?.file_type().is_symlink()
                                || gen_audio_core::asset::sha256_hex(&std::fs::read(&destination).map_err(|err| (-32603, err.to_string()))?) != digest
                            {
                                return Err((-32603, "existing voice sample is not the expected recording".into()));
                            }
                        }
                        Err(err) => return Err((-32603, err.to_string())),
                    }
                    let manifest: Value = serde_json::from_slice(&std::fs::read(&output.manifest)
                        .map_err(|err| (-32603, err.to_string()))?).map_err(|err| (-32603, err.to_string()))?;
                    ran["wavUrl"] = json!(format!("/library/voice-samples/{digest}.wav"));
                    ran["voiceSample"] = manifest["voiceSample"].clone();
                }
                if speech {
                    let saved =
                        gen_audio_core::library_store::save_synthesized(&server.scratch, &ran)
                            .map_err(|error| (-32603, error))?;
                    ran["assetUid"] = saved["uid"].clone();
                    if ran["wavUrl"].is_null() {
                        ran["wavUrl"] = saved["wavUrl"].clone();
                        ran["cubeJsonUrl"] = saved["cubeJsonUrl"].clone();
                    }
                    ran["librarySaved"] = json!(true);
                }
                ran["progress"] = control::note_progress(engine, phase, detail, speech);
                Ok(ran)
            }
        },
        None => Ok(json!({
            "ok": false,
            "synthesized": false,
            "reason": "repository root not found; no speech was invented",
            "phase": "refused", "synthesizedSpeech": false
        })),
    }
}

fn python_tool(server: &Server, tool: PythonTool, args: &Value) -> Result<Value, (i32, String)> {
    let repo = server
        .repo
        .as_ref()
        .ok_or((-32603, "repository root not found".to_string()))?;
    let plan =
        bridge::plan(tool, repo, &server.scratch, args).map_err(|message| (-32602, message))?;
    let ran = bridge::run_plan(&plan).map_err(|message| (-32603, message))?;
    let _ = server.scratch.adopt_new_files();
    Ok(ran)
}

fn fixture(server: &Server) -> Result<Value, (i32, String)> {
    let tone = write_fixture_tone(&server.scratch).map_err(|err| (-32603, err))?;
    let meta = std::fs::read_to_string(&tone.sidecar).map_err(|err| (-32603, err.to_string()))?;
    let meta: Value = serde_json::from_str(&meta).map_err(|err| (-32603, err.to_string()))?;
    Ok(json!({
        "ok": true,
        "wav": fixture::FIXTURE_WAV_NAME,
        "sidecar": meta
    }))
}

fn serve_health(args: &Value) -> Result<Value, (i32, String)> {
    let host = args
        .get("host")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|host| !host.is_empty());
    let Some(host) = host else {
        return Ok(json!({
            "healthy": false,
            "probed": false,
            "status": "unconfigured",
            "note": "No host is configured. This is not a live genaid-audio probe."
        }));
    };
    let port = match args.get("port").and_then(Value::as_u64) {
        Some(port) if port > 0 && port <= u16::MAX as u64 => port as u16,
        Some(_) => return Err((-32602, "port must be between 1 and 65535".into())),
        None => serve::configured_node_port().map_err(|err| (-32602, err))?,
    };
    let base = node_base_url(host, port).map_err(|err| (-32602, err))?;
    let health = health_url(host, port).map_err(|err| (-32602, err))?;
    let ready = ready_url(host, port).map_err(|err| (-32602, err))?;
    let probe = args.get("probe").and_then(Value::as_bool).unwrap_or(true);
    if probe {
        serve::probe_host_allowed(host).map_err(|err| (-32602, err))?;
    }
    if !probe {
        return Ok(json!({
            "healthy": false,
            "probed": false,
            "baseUrl": base,
            "healthUrl": health,
            "readyUrl": ready,
            "expectedBody": serve::health_payload(),
            "note": "URL only. /health is liveness. /ready is readiness. This is not a live genaid-audio probe."
        }));
    }
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(std::time::Duration::from_secs(2)))
        .timeout_recv_response(Some(std::time::Duration::from_secs(2)))
        .timeout_recv_body(Some(std::time::Duration::from_secs(2)))
        .max_redirects(0)
        .build()
        .into();
    match agent.get(&health).call() {
        Ok(response) => {
            let body = response.into_body().read_to_string().unwrap_or_default();
            let clipped: String = body.chars().take(512).collect();
            let parsed: Value = serde_json::from_str(&clipped).unwrap_or(Value::Null);
            let service = parsed.get("service").and_then(Value::as_str);
            let status = parsed.get("status").and_then(Value::as_str);
            let matches = service == Some(serve::SERVICE_NAME);
            Ok(json!({
                "ok": matches,
                "healthy": matches,
                "probed": true,
                "baseUrl": base,
                "healthUrl": health,
                "readyUrl": ready,
                "service": service,
                "status": status
            }))
        }
        Err(err) => Ok(json!({
            "ok": false,
            "healthy": false,
            "probed": true,
            "baseUrl": base,
            "healthUrl": health,
            "error": redact_secrets(&err.to_string())
        })),
    }
}

fn connector_health(args: &Value) -> Result<Value, (i32, String)> {
    match args.get("id").and_then(Value::as_str) {
        Some(id) => {
            let report =
                gen_audio_connectors::health_one(id).map_err(|err| (-32602, err.to_string()))?;
            Ok(json!(report))
        }
        None => Ok(json!({"connectors": health_all()})),
    }
}

fn harness_plan(server: &Server) -> Result<Value, (i32, String)> {
    let repo = server
        .repo
        .as_ref()
        .ok_or((-32603, "repository root not found".to_string()))?;
    let text = std::fs::read_to_string(
        paths::read_user_repo_file(repo, "examples/podcast_script_sample.txt")
            .map_err(|err| (-32603, err))?,
    )
    .map_err(|err| (-32603, err.to_string()))?;
    let turns = gen_audio_core::script::parse_script(&text).map_err(|err| (-32602, err))?;
    Ok(json!({
        "ok": true,
        "synthesized": false,
        "turns": turns.len(),
        "speakers": turns.iter().map(|turn| &turn.speaker_id).collect::<Vec<_>>(),
        "next": "fixture_tone then improve. synth stays refused until model files are configured."
    }))
}

fn error_response(id: Option<Value>, code: i32, message: &str) -> Value {
    error_response_data(id, code, message, None)
}

fn error_response_data(id: Option<Value>, code: i32, message: &str, data: Option<&Value>) -> Value {
    let mut error = json!({"code": code, "message": redact_secrets(message)});
    if let Some(data) = data {
        error["data"] = data.clone();
    }
    json!({
        "jsonrpc": "2.0",
        "id": id.unwrap_or(Value::Null),
        "error": error
    })
}

pub fn stdio_loop(server: &Server) {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(line) => line,
            Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        if line.len() > 1024 * 1024 {
            let _ = writeln!(
                stdout,
                "{}",
                error_response(None, -32600, "request larger than 1 MiB")
            );
            let _ = stdout.flush();
            continue;
        }
        let message: Value = match serde_json::from_str(&line) {
            Ok(value) => value,
            Err(_) => {
                let _ = writeln!(stdout, "{}", error_response(None, -32700, "parse error"));
                let _ = stdout.flush();
                continue;
            }
        };
        match handle(server, message) {
            Ok(Some(response)) => {
                let _ = writeln!(stdout, "{response}");
                let _ = stdout.flush();
            }
            Ok(None) => {}
            Err(err) => {
                let _ = writeln!(stdout, "{}", error_response(None, -32603, &err));
                let _ = stdout.flush();
            }
        }
    }
}

pub mod assets;
pub mod control;
pub mod http;

#[cfg(test)]
mod tests {
    use super::*;

    fn mix_project() -> Value {
        let source = gen_audio_core::asset_catalog::uid_for_legacy("audio_clip", "lib-misaki-kokoro").unwrap();
        json!({"schema":"ga-mix-1","duration_ms":10000,"layers":[
            {"id":"voice","source":source,"role":"voice"},
            {"id":"bed","source":source,"role":"ambient","loop":{"mode":"fill"},
             "duck":{"keys":["voice"],"depth_mdb":-12000,"threshold_mdbfs":-40000,
                     "attack_ms":50,"release_ms":400,"hold_ms":100,"lookahead_ms":10}}
        ]})
    }

    #[test]
    fn mix_validation_normalizes_hashes_and_writes_no_media() {
        let server = Server::isolated();
        let call = |project: Value| gen_audio_core::mix::validate(&project).unwrap();
        let files = || std::fs::read_dir(&server.scratch.dir).unwrap().count();
        let before = files();
        let payload = call(mix_project());
        assert_eq!(payload["ok"], true);
        assert_eq!(payload["normalized"]["sample_rate_hz"], 48000);
        assert_eq!(payload["normalized"]["layers"][0]["solo_safe"], true);
        assert_eq!(payload["normalized"]["layers"][1]["solo_safe"], false);
        assert_eq!(payload["normalized"]["layers"][1]["loop"]["xfade_ms"], 500);
        assert!(payload["normalized"]["master"].get("target_lufs_milli").is_none());
        assert_eq!(payload["renderedAudio"], false);
        assert_eq!(payload["synthesizedSpeech"], false);
        assert!(payload.get("asset").is_none());
        let mut explicit = payload["normalized"].clone();
        explicit["layers"][0]["duck"] = Value::Null;
        let again = call(explicit.clone());
        assert_eq!(payload["normalized"], again["normalized"]);
        assert_eq!(payload["projectSha256"], again["projectSha256"]);
        explicit["layers"][1]["gain_mdb"] = json!(-6000);
        let changed = call(explicit);
        assert_ne!(payload["projectSha256"], changed["projectSha256"]);
        assert_eq!(files(), before);
    }

    #[test]
    fn untrusted_tool_args_cannot_read_arbitrary_files() {
        let server = Server::boot();
        let readme = handle(
            &server,
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"synth","arguments":{"output":"x.wav","script":"README.md"}}}),
        )
        .unwrap()
        .unwrap();
        let message = readme["error"]["message"].as_str().unwrap_or("");
        assert!(message.contains("examples/"), "{message}");
        let extra = handle(
            &server,
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"serve_health","arguments":{"host":"169.254.169.254","probe":true,"token":"sk-supersecret"}}}),
        )
        .unwrap()
        .unwrap();
        assert!(extra["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("unexpected argument"));
        let probe = handle(
            &server,
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"serve_health","arguments":{"host":"169.254.169.254","probe":true}}}),
        )
        .unwrap()
        .unwrap();
        assert!(probe["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("allowlist"));
        let _ = std::fs::remove_dir_all(&server.scratch.dir);
    }

    /// Rule 5 falsifier: Compare is reachable and readable over MCP. Fails if
    /// ui_cube or viewport_get is unregistered or unlisted, if the schema stops
    /// constraining mode, or if viewport_get omits cube_mode / cube_compare.
    /// The arguments are the ones the desktop Compare button posts
    /// (schemas/examples/ui_cube.contract.json, also read by the npm test).
    #[test]
    fn ui_cube_enters_and_leaves_compare_and_viewport_get_reports_it() {
        let server = Server::isolated();
        let contract: Value = serde_json::from_str(include_str!(
            "../../../schemas/examples/ui_cube.contract.json"
        ))
        .unwrap();
        let rpc = |id: u64, call: &Value| {
            handle(
                &server,
                json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":call}),
            )
            .unwrap()
            .unwrap()
        };
        let body = |response: &Value| -> Value {
            assert!(response.get("error").is_none(), "{response}");
            serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap()
        };
        let listed = handle(
            &server,
            json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}),
        )
        .unwrap()
        .unwrap();
        let tools = listed["result"]["tools"].as_array().unwrap();
        let find = |name: &str| {
            tools
                .iter()
                .find(|tool| tool["name"] == name)
                .cloned()
                .unwrap_or_else(|| panic!("{name} not listed"))
        };
        let cube = find("ui_cube");
        assert_eq!(
            cube["inputSchema"]["properties"]["mode"]["enum"],
            json!(["single", "compare"])
        );
        assert_eq!(cube["inputSchema"]["required"], json!(["mode"]));
        assert_eq!(find("viewport_get")["inputSchema"]["properties"], json!({}));

        let entered = body(&rpc(2, &contract["enter"]["call"]));
        assert_eq!(entered["op"], "cube");
        assert_eq!(
            entered["args"], contract["enter"]["state"],
            "the queued state is the contract state"
        );
        let seq = entered["seq"].as_u64().unwrap();
        let events = control::since(seq - 1).events;
        let event = events
            .iter()
            .find(|event| event["seq"] == seq)
            .expect("ui_cube queued a bus event");
        assert_eq!(event["op"], "cube");
        assert_eq!(event["args"], contract["enter"]["state"]);
        let read = body(&rpc(3, &contract["read"]["call"]));
        assert_eq!(read["cube_mode"], "compare");
        assert_eq!(
            read["cube_compare"],
            contract["enter"]["state"]["cube_compare"]
        );
        assert_eq!(read["cube_compare"]["left_method"], "library_r5");
        assert_eq!(read["cube_compare"]["right_method"], "pipeline_r2");
        assert_eq!(read["cube_seq"], seq);

        // compare without a clip keeps the clip already in Compare.
        let again = body(&rpc(
            4,
            &json!({"name": "ui_cube", "arguments": {"mode": "compare"}}),
        ));
        assert_eq!(again["args"], contract["enter"]["state"]);
        // A rejected call leaves the state alone.
        let refused = rpc(
            5,
            &json!({"name": "ui_cube", "arguments": {"mode": "compare", "tileId": "lib-kokoro-onnx"}}),
        );
        assert_eq!(refused["error"]["code"], -32602);
        assert_eq!(
            body(&rpc(6, &contract["read"]["call"]))["cube_mode"],
            "compare"
        );
        let extra = rpc(
            7,
            &json!({"name": "ui_cube", "arguments": {"mode": "single", "left": "pipeline_r2"}}),
        );
        assert!(extra["error"]["message"]
            .as_str()
            .unwrap()
            .contains("unexpected argument left"));

        let left = body(&rpc(8, &contract["exit"]["call"]));
        assert_eq!(left["args"], contract["exit"]["state"]);
        let read = body(&rpc(9, &contract["read"]["call"]));
        assert_eq!(read["cube_mode"], "single");
        assert!(
            read.get("cube_compare").is_some_and(Value::is_null),
            "single reports cube_compare: null, not a missing field"
        );
        let no_clip = rpc(
            10,
            &json!({"name": "ui_cube", "arguments": {"mode": "compare"}}),
        );
        assert!(no_clip["error"]["message"]
            .as_str()
            .unwrap()
            .contains("needs tileId or uid"));
        // A cube uid names its clip: either cube of the pair enters Compare on misaki.
        let right_cube_uid = contract["enter"]["state"]["cube_compare"]["right_cube_uid"]
            .as_str()
            .unwrap();
        let by_cube = body(&rpc(
            11,
            &json!({"name": "ui_cube", "arguments": {"mode": "compare", "uid": right_cube_uid}}),
        ));
        assert_eq!(by_cube["args"], contract["enter"]["state"]);
        body(&rpc(12, &contract["exit"]["call"]));
        let _ = std::fs::remove_dir_all(&server.scratch.dir);
    }

    const SEEK_ROUND_TRIP: &str =
        include_str!("../../../schemas/examples/control/seek-round-trip.json");

    fn tool_text(response: &Value) -> Value {
        let text = response["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_else(|| panic!("no tool text: {response}"));
        serde_json::from_str(text).expect("tool text is json")
    }

    #[test]
    fn every_tool_accepts_exactly_its_advertised_input_schema_properties() {
        for def in tool_defs() {
            let name = def["name"].as_str().unwrap();
            let mut advertised: Vec<&str> = def["inputSchema"]["properties"]
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect();
            let mut allowed = allowed_arguments(name).to_vec();
            advertised.sort_unstable();
            allowed.sort_unstable();
            assert_eq!(
                advertised, allowed,
                "{name}: inputSchema and the allowed-args list disagree"
            );
        }
    }

    #[test]
    fn music_level_zero_declarations_are_honest_and_validated() {
        let server = Server::boot();
        let call = |name: &str, args: Value| {
            call_tool(
                &server,
                &json!({"name": name, "arguments": args}),
            )
        };
        let capabilities = call("music_capabilities", json!({})).unwrap();
        assert_eq!(capabilities["isError"], false);
        let body: Value = serde_json::from_str(
            capabilities["content"][0]["text"].as_str().unwrap(),
        ).unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(body["level"], 0);
        assert_eq!(body["weightsBundled"], false);
        assert_eq!(body["capabilities"].as_array().unwrap().len(), 12);
        assert!(body["capabilities"].as_array().unwrap().iter()
            .all(|entry| entry["status"] == "not_configured"));

        let before = std::fs::read_dir(&server.scratch.dir).unwrap().count();
        let declarations = [
            ("noise_generate", json!({"color":"white","durationMs":1000})),
            ("ambient_generate", json!({"scene":"rain","durationMs":1000})),
            ("midi_import", json!({"input":"source.mid"})),
            ("midi_compose", json!({"tracks":[{"channel":0,"notes":[]}]})),
            ("midi_export", json!({"uid":"ga:midi_sequence:aaaaaaaaaaaaaaaaaaaaaaaaaa"})),
            ("instrument_list", json!({})),
            ("instrument_render", json!({"midi":"ga:midi_sequence:aaaaaaaaaaaaaaaaaaaaaaaaaa"})),
            ("music_generate", json!({"genre":"ambient","durationMs":30000})),
            ("audio_encode", json!({"uid":"ga:audio_clip:aaaaaaaaaaaaaaaaaaaaaaaaaa","codec":"flac"})),
            ("music_job_status", json!({"jobId":"job"})),
            ("music_job_cancel", json!({"jobId":"job"})),
            ("music_stream_open", json!({"source":"ga:mix:aaaaaaaaaaaaaaaaaaaaaaaaaa","sink":"teams_rtm_pcm16k_20ms"})),
            ("music_stream_status", json!({"streamId":"stream"})),
            ("music_stream_close", json!({"streamId":"stream"})),
        ];
        for (name, args) in declarations {
            let declared = call(name, args).unwrap();
            assert_eq!(declared["isError"], true, "{name}");
            let body: Value = serde_json::from_str(
                declared["content"][0]["text"].as_str().unwrap(),
            ).unwrap();
            assert_eq!(body["ok"], false, "{name}");
            assert_eq!(body["code"], "not_configured", "{name}");
        }
        assert_eq!(std::fs::read_dir(&server.scratch.dir).unwrap().count(), before);
        assert!(call("music_generate", json!({"durationMs":30000})).is_err());
        assert!(call("noise_generate", json!({"color":"white"})).is_err());
        assert!(call("music_stream_open", json!({"source":"ga:audio_clip:x","sink":"https"})).is_err());
        assert!(call("noise_generate", json!({"color":"white","durationMs":600001})).is_err());
    }

    #[test]
    fn contract_seek_round_trip_returns_where_the_window_landed() {
        let fixture: Value = serde_json::from_str(SEEK_ROUND_TRIP).unwrap();
        let seek = fixture["agentSeek"].clone();
        let seconds = seek["params"]["arguments"]["seconds"].as_f64().unwrap();
        let bus = control::TestBus::fresh();
        let _bus = bus.bind();
        let before = control::since(0).cursor;
        let child_bus = bus.clone();
        let agent = std::thread::spawn(move || {
            let _bus = child_bus.bind();
            let server = Server::boot();
            handle(&server, seek).unwrap().unwrap()
        });
        // The window: find the queued seek, then post the fixture report for its seq.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
        let seq = loop {
            let found = control::since(before).events.into_iter().find(|event| {
                event["op"] == "playback"
                    && event["args"]["action"] == "seek"
                    && event["args"]["seconds"].as_f64() == Some(seconds)
            });
            if let Some(event) = found {
                assert!(
                    event["args"].get("waitMs").is_none(),
                    "waitMs stays off the bus"
                );
                break event["seq"].as_u64().unwrap();
            }
            assert!(
                std::time::Instant::now() < deadline,
                "the seek never reached the bus"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        };
        let mut report = fixture["desktopReport"].clone();
        report["params"]["arguments"]["seq"] = json!(seq);
        let server = Server::boot();
        let recorded = handle(&server, report.clone()).unwrap().unwrap();
        assert!(
            recorded.get("error").is_none(),
            "the server rejected the desktop's seek report: {recorded}"
        );
        let result = tool_text(&agent.join().unwrap());
        for key in ["requested_t", "landed_t", "ok", "reason"] {
            let (got, want) = (&result[key], &fixture["agentResult"][key]);
            match want.as_f64() {
                Some(number) => assert_eq!(got.as_f64(), Some(number), "{key}: {result}"),
                None => assert_eq!(got, want, "{key}: {result}"),
            }
        }
        // A second report for the same seek is refused.
        assert_eq!(
            handle(&server, report).unwrap().unwrap()["error"]["code"],
            -32602
        );
    }

}
