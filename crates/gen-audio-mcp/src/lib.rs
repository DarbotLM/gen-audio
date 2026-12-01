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

fn tool_defs() -> Vec<Value> {
    let mut tools = vec![
        tool("synth", "Plan or run kokoro-onnx synthesis. Without model env vars this returns a refusal and writes no speech."),
        tool("improve", "Run the Python publish chain on a WAV already in the work directory."),
        tool("master_audio", "Create a separate independently verified podcast master from an issued mono 24 kHz PCM16 WAV (up to 600 seconds). Rust runs bounded, shell-free FFmpeg two-pass loudness normalization to -16 LUFS/-1.5 dBTP/LRA 4 and persists a WAV plus JSON report. This is audio processing, not speech synthesis."),
        tool("wingen.audio_mix", "Render a verified stereo float WAV from catalog audio_clip UIDs, hash-pinned files relative to the operator's GEN_AUDIO_INPUT_ROOT, or process-issued files. Supports WAV/MP3/FLAC/OGG/Opus/M4A/AAC and native resampling. Optional authored sequence has source slips, variable gaps, explicit voice overlap and speech/music-only sections. Applies gain, pan/balance, mute/solo and fades. Requires limiter:false, no loudness target, loops or ducking. Bounded synchronous execution; WAV/provenance artifacts only, not new speech or ga1 assets."),
        tool("spectrogram", "Run the Python spectrogram helper on work-directory WAVs."),
        tool("wingen.bitcube", "Analyze an authorized catalog, operator-root, or issued audio source with the native .NET/F# host. Publishes a real 3D time/frequency/layer cube PNG, point JSON, and spectrogram with source hashes, per-channel metrics and attenuation-only mixing guidance. Analysis resamples to 24 kHz and downmixes only for metrics; source audio is unchanged. Maximum 60-second analysis window. No speaker recognition, video, or calibrated LUFS claims."),
        tool("cube_revision", "Run the Python inverse-HDR cube revision sketch on a work-directory WAV."),
        tool("serve_health", "Probe a configured genaid-audio host. With no host the result is unconfigured and is not a live probe."),
        tool("connector_health", "Health for one connector id or the full roster of seven."),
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
        tool("ui_generate", "Start generation and return a job id. The clip lands in the library when the job reaches done. Unset model env vars refuse and invent no speech. cancel=true stops a running job."),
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
                "output": {"type": "string"},
                "provider": {"type": "string", "pattern": "^[A-Za-z][A-Za-z0-9]*ExecutionProvider$"},
                "vocab": {"type": "string"},
                "trim": {"type": "boolean"},
                "continuous": {"type": "boolean"},
                "misakiG2p": {"type": "boolean"},
                "sentencePause": {"type": "number", "minimum": 0, "maximum": 5},
                "clausePause": {"type": "number", "minimum": 0, "maximum": 5},
                "gap": {"type": "number", "minimum": 0, "maximum": 30},
                "improve": {"type": "boolean"}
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
                "persona": {"type": "string", "maxLength": 8192},
                "voiceRefs": {"type": "array", "items": {"type": "string"}, "maxItems": 4},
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
                "mode": {"type": "string", "enum": control::CUBE_MODES, "description": "single, or compare (Library formulas rev 3 beside Pipeline formulas rev 2 on the same WAV)"},
                "tileId": {"type": "string", "description": "library clip tile id, e.g. lib-misaki-kokoro; compare only needs it when no clip is in Compare yet"},
                "uid": UID_PROP.clone()
            }),
            json!(["mode"]),
        ),
        "ui_seek_report" => (
            json!({"seq": {"type": "integer", "minimum": 1}, "requested_t": {"type": "number"}, "landed_t": {"type": ["number", "null"]}, "ok": {"type": "boolean"}, "reason": {"type": "string", "maxLength": 240}}),
            json!(["seq", "requested_t", "landed_t", "ok", "reason"]),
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
        "list_connectors" => json!({"connectors": health_all()}),
        "model_status" => model_worker::call("status", &args).map_err(|error| (-32602, error))?,
        "model_preflight" => {
            model_worker::call("preflight", &args).map_err(|error| (-32602, error))?
        }
        "model_load" => model_worker::call("load", &args).map_err(|error| (-32602, error))?,
        "model_unload" => model_worker::call("unload", &args).map_err(|error| (-32602, error))?,
        "model_generate" => {
            model_worker::call("generate", &args).map_err(|error| (-32602, error))?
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
        "synth" => &[
            "script",
            "castMap",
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
            "persona",
            "voiceRefs",
            "output",
            "maxNewTokens",
            "maxSeconds",
            "timeoutSeconds",
            "seed",
            "cfgScale",
            "inferenceSteps",
        ],
        "connector_health" => &["id"],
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
    match server.repo.as_deref() {
        Some(repo) => match bridge::plan(PythonTool::Synth, repo, &server.scratch, args) {
            Err(message) if message.contains("No speech was invented") => {
                let progress = control::note_progress("kokoro_onnx", "refused", &message, false);
                Ok(json!({
                    "ok": false,
                    "synthesized": false,
                    "synthesizedSpeech": false,
                    "phase": "refused",
                    "reason": message,
                    "mock": true,
                    "progress": progress
                }))
            }
            Err(message) => Err((-32602, message)),
            Ok(plan) => {
                let _ = control::note_progress(
                    "kokoro_onnx",
                    "running",
                    "kokoro-onnx synth started",
                    false,
                );
                let mut ran = bridge::run_plan(&plan).map_err(|message| (-32603, message))?;
                let speech = ran.get("synthesizedSpeech").and_then(Value::as_bool) == Some(true);
                let phase = if speech { "ok" } else { "refused" };
                let detail = if speech {
                    "synth reported speech"
                } else {
                    "synth finished without a speech claim"
                };
                ran["phase"] = json!(phase);
                ran["progress"] = control::note_progress("kokoro_onnx", phase, detail, speech);
                Ok(ran)
            }
        },
        None => Ok(json!({
            "ok": false,
            "synthesized": false,
            "reason": "repository root not found; no speech was invented",
            "mock": true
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
    fn mix_validation_rejects_bounds_nested_keys_and_duck_cycles() {
        let server = Server::isolated();
        let call = |args: Value| gen_audio_core::mix::validate(&args["project"]).map_err(ToolError::from);
        for (pointer, value) in [
            ("/duration_ms", json!(600001)),
            ("/duration_ms", json!(10000.0)),
            ("/layers/1/id", json!("voice")),
            ("/layers/0/source", json!("../voice.wav")),
            ("/layers/1/loop", json!({"mode":"off","xfade_ms":10})),
            ("/layers/1/loop", json!({"mode":"count"})),
            ("/layers/1/duck/keys", json!(["missing"])),
            ("/layers/1/duck/keys", json!(["bed"])),
            ("/layers/1/duck/keys", json!(["voice","voice"])),
            ("/layers/1/duck/lookahead_ms", json!(101)),
            ("/layers/1/duck", json!({"keys":["voice"],"extra":true})),
        ] {
            let mut project = mix_project();
            *project.pointer_mut(pointer).unwrap() = value;
            assert_eq!(call(json!({"project":project})).unwrap_err().code, -32602, "{pointer}");
        }
        let mut project = mix_project();
        project["layers"][0]["duck"] = project["layers"][1]["duck"].clone();
        project["layers"][0]["duck"]["keys"] = json!(["bed"]);
        assert!(call(json!({"project":project})).unwrap_err().message.contains("cycle"));
        let mut project = mix_project();
        project["layers"][0]["trim_end_ms"] = json!(600000);
        assert!(call(json!({"project":project})).unwrap_err().message.contains("trim"));
        let mut project = mix_project();
        project["master"] = json!({"unknown":false});
        assert_eq!(call(json!({"project":project})).unwrap_err().code, -32602);
        assert_eq!(call_tool(&server, &json!({"name":"wingen.audio_mix",
            "arguments":{"project":mix_project(),"output":"mix.wav","unknown":true}})).unwrap_err().code, -32602);
    }

    #[test]
    fn mix_validation_returns_honest_source_and_resource_refusals() {
        let call = |project: Value| {
            let result = gen_audio_core::mix::validate(&project).unwrap();
            assert_eq!(result["ok"], false);
            result
        };
        for (source, code) in [
            ("ga:audio_clip:aaaaaaaaaaaaaaaaaaaaaaaaaa", "asset_not_found"),
            ("ga:voice_model:aaaaaaaaaaaaaaaaaaaaaaaaaa", "kind_mismatch"),
            ("ga:mix:aaaaaaaaaaaaaaaaaaaaaaaaaa", "not_configured"),
        ] {
            let mut project = mix_project();
            project["layers"][0]["source"] = json!(source);
            let payload = call(project);
            assert_eq!(payload["code"], code);
            assert_eq!(payload["renderedAudio"], false);
            assert!(payload.get("projectSha256").is_none());
        }
        let mut project = mix_project();
        project["layers"] = json!(vec![project["layers"][0].clone(); 17]);
        let payload = call(project);
        assert_eq!(payload["code"], "limit_exceeded");
        assert_eq!(payload["limit"]["got"], 17);
    }

    #[test]
    fn semantic_cube_tools_project_real_records_and_reject_bad_requests() {
        let server = Server::isolated();
        let call = |name: &str, args: Value| handle(
            &server,
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
                "params":{"name":name,"arguments":args}}),
        ).unwrap().unwrap();
        let response = call("semantic_schema_library", json!({}));
        let library: Value = serde_json::from_str(
            response["result"]["content"][0]["text"].as_str().unwrap(),
        ).unwrap();
        assert_eq!(library["schemas"].as_array().unwrap().len(), 2);
        let mut doc = library["examples"][0].clone();
        let response = call("semantic_cube_project", json!({"document":doc,"limit":1}));
        let page: Value = serde_json::from_str(
            response["result"]["content"][0]["text"].as_str().unwrap(),
        ).unwrap();
        assert_eq!(page["points"].as_array().unwrap().len(), 1);
        assert_eq!(page["totalPoints"], 48);
        assert_eq!(page["nextOffset"], 1);
        for bad in [json!(-1), json!(0.5), json!("1"), Value::Null, json!(2049), json!(0)] {
            assert_eq!(call("semantic_cube_project",json!({"document":doc,"limit":bad}))["error"]["code"], -32602);
        }
        assert_eq!(call("semantic_cube_project",json!({"document":doc,"offset":-1}))["error"]["code"], -32602);
        assert_eq!(call("semantic_cube_project",json!({"document":doc,"unexpected":true}))["error"]["code"], -32602);
        doc["layers"][0]["color"] = json!("red");
        assert_eq!(call("semantic_cube_project",json!({"document":doc}))["error"]["code"], -32602);
        assert_eq!(call("semantic_cube_project",json!({"document":"bad"}))["error"]["code"], -32602);
    }


    #[test]
    fn calls_do_not_require_a_stored_session() {
        let server = Server::boot();
        let first = handle(
            &server,
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_connectors","arguments":{}}}),
        )
        .unwrap()
        .unwrap();
        assert!(first["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("mcp"));
        let second = handle(
            &server,
            json!({"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"fixture_tone","arguments":{}}}),
        )
        .unwrap()
        .unwrap();
        assert!(second["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("notPodcast"));
        let note = handle(
            &server,
            json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
        )
        .unwrap();
        assert!(note.is_none());
        let _ = std::fs::remove_dir_all(&server.scratch.dir);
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

    #[test]
    fn master_audio_has_a_strict_non_speech_contract() {
        let server = Server::boot();
        let listed = handle(
            &server,
            json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}),
        )
        .unwrap()
        .unwrap();
        let tool = listed["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "master_audio")
            .expect("master_audio is listed");
        assert_eq!(tool["inputSchema"]["additionalProperties"], false);
        assert_eq!(tool["inputSchema"]["required"], json!(["input"]));
        assert_eq!(
            tool["inputSchema"]["properties"]
                .as_object()
                .unwrap()
                .keys()
                .cloned()
                .collect::<Vec<_>>(),
            ["input".to_string(), "output".to_string()]
        );
        assert!(tool["inputSchema"]["properties"]["input"]["pattern"]
            .as_str()
            .unwrap()
            .contains("wav"));
        for arguments in [
            json!({}),
            json!({"input":"../escape.wav"}),
            json!({"input":"issued.wav","output":null}),
            json!({"input":"issued.wav","filter":"anull"}),
        ] {
            let response = handle(
                &server,
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"master_audio","arguments":arguments}}),
            )
            .unwrap()
            .unwrap();
            assert_eq!(response["error"]["code"], -32602, "{response}");
            assert!(!response["error"]["message"]
                .as_str()
                .unwrap_or("")
                .contains("synthesizedSpeech"));
        }

        let fixture = handle(
            &server,
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"fixture_tone","arguments":{}}}),
        )
        .unwrap()
        .unwrap();
        assert!(fixture.get("error").is_none(), "{fixture}");
        let wrong_format = handle(
            &server,
            json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"master_audio","arguments":{"input":"fixture-tone.wav"}}}),
        )
        .unwrap()
        .unwrap();
        let message = wrong_format["error"]["message"].as_str().unwrap();
        assert!(message.contains("24000 Hz"), "{message}");
        assert!(!message.contains(&server.scratch.dir.to_string_lossy().to_string()));
        let _ = std::fs::remove_dir_all(&server.scratch.dir);
    }

    #[test]
    fn unprobed_serve_url_is_not_healthy_and_protocol_is_negotiated() {
        let server = Server::boot();
        let health = handle(
            &server,
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"serve_health","arguments":{}}}),
        )
        .unwrap()
        .unwrap();
        let text = health["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("\"healthy\":false"), "{text}");
        assert!(text.contains("\"probed\":false"), "{text}");
        assert!(text.contains("unconfigured"), "{text}");
        assert!(!text.contains("<node>"), "{text}");
        assert!(!text.contains("Placeholder host"), "{text}");
        assert_eq!(health["result"]["isError"], false);
        let init = handle(
            &server,
            json!({"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
        for (asked, got) in [
            ("2025-06-18", "2025-06-18"),
            ("2025-11-25", "2025-11-25"),
            ("2099-01-01", "2025-11-25"),
        ] {
            let init = handle(
                &server,
                json!({"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion": asked}}),
            )
            .unwrap()
            .unwrap();
            assert_eq!(init["result"]["protocolVersion"], got, "{asked}");
        }
        assert_eq!(super::negotiate_protocol("2025-6-18"), None);
        let rejected = handle(
            &server,
            json!({"jsonrpc":"2.0","id":3,"method":"initialize","params":{"protocolVersion":"1999-01-01"}}),
        )
        .unwrap()
        .unwrap();
        assert!(rejected["error"]["message"]
            .as_str()
            .unwrap()
            .contains("unsupported"));
        let engines = handle(
            &server,
            json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"list_engines","arguments":{}}}),
        )
        .unwrap()
        .unwrap();
        let listed = engines["result"]["content"][0]["text"].as_str().unwrap();
        assert!(listed.contains("\"liveSynth\":false"), "{listed}");
        assert!(
            listed.contains("\"weightsBundled\":false")
                || listed.contains("\"weights_bundled\":false"),
            "{listed}"
        );
        let _ = std::fs::remove_dir_all(&server.scratch.dir);
    }

    #[test]
    fn sidepane_rejects_connector_ids_and_kokoro_pack_ids() {
        let server = Server::boot();
        let rejected_agent = handle(
            &server,
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ui_set_sidepane","arguments":{"agents":["copilot"],"voice":"kokoro_onnx"}}}),
        )
        .unwrap()
        .unwrap();
        let agent_msg = rejected_agent["error"]["message"].as_str().unwrap_or("");
        assert!(
            agent_msg.contains("connector") || agent_msg.contains("persona"),
            "{agent_msg}"
        );
        let rejected_voice = handle(
            &server,
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"ui_set_sidepane","arguments":{"agents":["alice"],"voice":"af_heart"}}}),
        )
        .unwrap()
        .unwrap();
        let voice_msg = rejected_voice["error"]["message"].as_str().unwrap_or("");
        assert!(voice_msg.contains("af_heart"), "{voice_msg}");
        let ok = handle(
            &server,
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ui_set_sidepane","arguments":{"agents":["alice","rocky"],"voice":"kokoro_onnx"}}}),
        )
        .unwrap()
        .unwrap();
        let text = ok["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("\"synthesizedSpeech\":false"), "{text}");
        assert!(text.contains("alice"), "{text}");
        let profile = handle(
            &server,
            json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"voice_profile_get","arguments":{"personaId":"alice"}}}),
        )
        .unwrap()
        .unwrap();
        let profile_text = profile["result"]["content"][0]["text"].as_str().unwrap();
        assert!(profile_text.contains("af_heart"), "{profile_text}");
        assert!(
            profile_text.contains("\"notPodcast\":true"),
            "{profile_text}"
        );
        assert!(profile_text.contains("kokoro_onnx"), "{profile_text}");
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
        assert_eq!(read["cube_compare"]["left_method"], "library_r4");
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

    #[test]
    fn harvest_attaches_a_clip_ref_without_decoding_audio() {
        // E3: hermetic. With GEN_AUDIO_KOKORO_* set, the synth call below
        // would start a real synth and the refusal asserts would not hold.
        let _env = gen_audio_core::bridge::NoKokoroEnv::new();
        let server = Server::boot();
        let cursor = control::since(u64::MAX).cursor;
        let harvested = handle(
            &server,
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"library_harvest","arguments":{"clipId":"lib-kokoro-onnx","personaId":"alice","apply":true}}}),
        )
        .unwrap()
        .unwrap();
        let text = harvested["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("\"decodedAudio\":false"), "{text}");
        assert!(text.contains("\"openedWav\":false"), "{text}");
        assert!(
            text.contains("816 words")
                || text.contains("sidecar-counts")
                || text.contains("kokoro_onnx"),
            "{text}"
        );
        assert!(!text.contains("voices-v1.0.bin"), "{text}");
        assert!(!text.contains("D:\\\\"), "{text}");
        let profile = handle(
            &server,
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"voice_profile_get","arguments":{"personaId":"alice"}}}),
        )
        .unwrap()
        .unwrap();
        let profile_text = profile["result"]["content"][0]["text"].as_str().unwrap();
        assert!(
            profile_text.contains("clip:lib-kokoro-onnx"),
            "{profile_text}"
        );
        assert!(
            profile_text.contains("\"notPodcast\":true"),
            "{profile_text}"
        );
        let status_events = control::since(cursor).events;
        let card_status = status_events
            .iter()
            .find(|event| event["op"] == "card_status" && event["args"]["personaId"] == "alice")
            .expect("library_harvest emits card_status");
        assert_eq!(card_status["args"]["tileId"], "profile-alice");
        assert_eq!(card_status["args"]["attached"], true);
        assert_eq!(card_status["args"]["ref"], "clip:lib-kokoro-onnx");
        assert!(
            status_events.iter().all(|event| event["op"] != "flipcard"),
            "flipcard is receive-only compatibility, not emitted"
        );
        let cube = handle(
            &server,
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"cube_layers","arguments":{"clipId":"lib-kokoro-onnx"}}}),
        )
        .unwrap()
        .unwrap();
        let cube_text = cube["result"]["content"][0]["text"].as_str().unwrap();
        assert!(cube_text.contains("signal"), "{cube_text}");
        assert!(cube_text.contains("tonality"), "{cube_text}");
        assert!(cube_text.contains("confidence"), "{cube_text}");
        assert!(cube_text.contains("quality"), "{cube_text}");
        assert!(
            cube_text.contains("\"absolutePathsOmitted\":true"),
            "{cube_text}"
        );
        assert!(!cube_text.contains("points_preview"), "{cube_text}");
        assert!(!cube_text.contains("D:\\\\"), "{cube_text}");
        let empty = handle(
            &server,
            json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"cube_layers","arguments":{"clipId":"lib-magpie"}}}),
        )
        .unwrap()
        .unwrap();
        let empty_text = empty["result"]["content"][0]["text"].as_str().unwrap();
        assert!(empty_text.contains("unavailable"), "{empty_text}");
        assert!(!empty_text.contains("points_preview"), "{empty_text}");
        let flip = handle(
            &server,
            json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"ui_flip","arguments":{"tileId":"profile-alice","personaId":"alice","flipped":true}}}),
        )
        .unwrap()
        .unwrap();
        let flip_text = flip["result"]["content"][0]["text"].as_str().unwrap();
        assert!(flip_text.contains("\"op\":\"flip\""), "{flip_text}");
        assert!(flip_text.contains("af_heart"), "{flip_text}");
        let synth = handle(
            &server,
            json!({"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"synth","arguments":{"output":"request.wav","script":"examples/podcast_script_sample.txt"}}}),
        )
        .unwrap()
        .unwrap();
        let synth_text = synth["result"]["content"][0]["text"].as_str().unwrap();
        assert!(synth_text.contains("\"phase\":\"refused\""), "{synth_text}");
        assert!(
            synth_text.contains("No speech was invented"),
            "{synth_text}"
        );
        assert!(
            !synth_text.contains("\"synthesizedSpeech\":true"),
            "{synth_text}"
        );
        let _ = std::fs::remove_dir_all(&server.scratch.dir);
    }

    // One contract, tested from both sides: the fixtures below are exactly
    // what the desktop window posts (apps/desktop/tests/play-control.test.ts
    // asserts that from the desktop's own builders); here the server accepts them.
    const DESKTOP_USER_PLAY: &str =
        include_str!("../../../schemas/examples/control/desktop-user-play.json");
    const SEEK_ROUND_TRIP: &str =
        include_str!("../../../schemas/examples/control/seek-round-trip.json");

    fn tool_text(response: &Value) -> Value {
        let text = response["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_else(|| panic!("no tool text: {response}"));
        serde_json::from_str(text).expect("tool text is json")
    }

    fn bus_events_for(tile: &str, after: u64) -> Vec<Value> {
        control::since(after)
            .events
            .into_iter()
            .filter(|event| event["args"]["tileId"] == tile)
            .collect()
    }

    #[test]
    fn contract_the_desktop_play_payload_is_accepted_and_carries_origin_user() {
        let _bus = control::TestBus::fresh().bind();
        let server = Server::boot();
        let request: Value = serde_json::from_str(DESKTOP_USER_PLAY).unwrap();
        let tile = request["params"]["arguments"]["tileId"]
            .as_str()
            .unwrap()
            .to_string();
        let before = control::since(0).cursor;
        let response = handle(&server, request).unwrap().unwrap();
        assert!(
            response.get("error").is_none(),
            "the server rejected the desktop's Play payload: {response}"
        );
        let body = tool_text(&response);
        assert_eq!(body["args"]["origin"], "user");
        let events = bus_events_for(&tile, before);
        assert!(
            events
                .iter()
                .any(|event| event["op"] == "playback" && event["args"]["origin"] == "user"),
            "{events:?}"
        );
    }

    #[test]
    fn ui_playback_origin_is_a_validated_enum_and_a_bad_value_changes_nothing() {
        let _bus = control::TestBus::fresh().bind();
        let server = Server::boot();
        let mut request: Value = serde_json::from_str(DESKTOP_USER_PLAY).unwrap();
        // A tile only this test uses, so the bus check cannot see another test's event.
        request["params"]["arguments"]["tileId"] = json!("contract-origin-bad");
        for bad in [
            json!("agent"),
            json!("mcp"),
            json!(""),
            json!(5),
            json!(null),
        ] {
            request["params"]["arguments"]["origin"] = bad.clone();
            let before = control::since(0).cursor;
            let response = handle(&server, request.clone()).unwrap().unwrap();
            assert_eq!(
                response["error"]["code"], -32602,
                "origin {bad}: {response}"
            );
            assert!(
                bus_events_for("contract-origin-bad", before).is_empty(),
                "origin {bad} reached the bus"
            );
        }
        request["params"]["arguments"]["origin"] = json!("auto");
        let response = handle(&server, request).unwrap().unwrap();
        assert_eq!(tool_text(&response)["args"]["origin"], "auto");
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
    fn authoring_tools_expose_exact_bounded_schemas_and_annotations() {
        let definitions = tool_defs();
        let find = |name: &str| {
            definitions
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap_or_else(|| panic!("{name} not listed"))
        };

        let analyze = find("script_analyze");
        assert_eq!(analyze["annotations"], json!({"readOnlyHint":true}));
        assert_eq!(
            analyze["inputSchema"]["required"],
            json!(["scriptText", "agents"])
        );
        assert_eq!(
            analyze["inputSchema"]["properties"]["scriptText"]["maxLength"],
            262144
        );
        assert_eq!(
            analyze["inputSchema"]["properties"]["indexing"]["enum"],
            json!(["one_based", "zero_based", "alternating"])
        );
        assert_eq!(
            analyze["inputSchema"]["properties"]["agents"]["uniqueItems"],
            true
        );

        let plan = find("draft_plan");
        assert_eq!(plan["annotations"], json!({"readOnlyHint":true}));
        assert_eq!(
            plan["inputSchema"]["required"],
            json!(["request", "connector"])
        );
        let request = &plan["inputSchema"]["properties"]["request"];
        assert_eq!(request["additionalProperties"], false);
        assert_eq!(
            request["required"],
            json!(["topic", "agents", "durationMinutes"])
        );
        assert_eq!(request["properties"]["language"]["enum"], json!(["en"]));
        assert_eq!(request["properties"]["durationMinutes"]["maximum"], 15);
        assert_eq!(request["properties"]["existingScript"]["maxLength"], 4000);

        let generate = find("draft_generate");
        assert_eq!(
            generate["annotations"],
            json!({"readOnlyHint":false,"openWorldHint":true})
        );
        assert_eq!(
            generate["inputSchema"]["required"],
            json!(["request", "connector", "promptSha256", "confirmed"])
        );
        assert_eq!(
            generate["inputSchema"]["properties"]["connector"]["enum"],
            json!(["gpt", "claude", "copilot", "gemini"])
        );
        assert_eq!(
            generate["inputSchema"]["properties"]["promptSha256"]["pattern"],
            "^[a-f0-9]{64}$"
        );
        assert_eq!(
            generate["inputSchema"]["properties"]["confirmed"]["const"],
            true
        );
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

    #[test]
    fn a_seek_no_window_answers_says_so_and_bad_reports_record_nothing() {
        let _bus = control::TestBus::fresh().bind();
        let server = Server::boot();
        let call = |name: &str, args: Value| {
            handle(&server, json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name": name, "arguments": args}})).unwrap().unwrap()
        };
        let timed_out = call(
            "ui_playback",
            json!({"tileId": "contract-seek-quiet", "action": "seek", "seconds": 3.25, "waitMs": 0}),
        );
        let body = tool_text(&timed_out);
        assert_eq!(body["requested_t"], 3.25);
        assert!(body["landed_t"].is_null());
        assert_eq!(body["ok"], false);
        assert!(
            body["reason"]
                .as_str()
                .unwrap()
                .contains("no window reported"),
            "{body}"
        );
        let seq = body["seq"].as_u64().unwrap();
        let report = |args: Value| call("ui_seek_report", args);
        let code = |response: Value| response["error"]["code"].clone();
        assert_eq!(
            code(report(
                json!({"seq": seq + 100_000, "requested_t": 3.25, "landed_t": 3.25, "ok": true, "reason": "x"})
            )),
            -32602,
            "unknown seq"
        );
        assert_eq!(
            code(report(
                json!({"seq": seq, "requested_t": 9.0, "landed_t": 3.25, "ok": true, "reason": "x"})
            )),
            -32602,
            "wrong requested_t"
        );
        assert_eq!(
            code(report(
                json!({"seq": seq, "requested_t": 3.25, "landed_t": null, "ok": true, "reason": "x"})
            )),
            -32602,
            "ok without landed_t"
        );
        assert_eq!(
            code(report(
                json!({"seq": seq, "requested_t": 3.25, "landed_t": -1, "ok": false, "reason": "x"})
            )),
            -32602,
            "negative landed_t"
        );
        assert_eq!(
            code(report(
                json!({"seq": seq, "requested_t": 3.25, "landed_t": 0, "ok": false, "reason": "r".repeat(241)})
            )),
            -32602,
            "long reason"
        );
        assert_eq!(
            code(call(
                "ui_playback",
                json!({"tileId": "contract-seek-quiet", "action": "seek", "seconds": 1, "waitMs": 60_000})
            )),
            -32602,
            "waitMs cap"
        );
        assert_eq!(
            code(call(
                "ui_playback",
                json!({"tileId": "contract-seek-quiet", "action": "pause", "waitMs": 10})
            )),
            -32602,
            "waitMs on pause"
        );
        // None of the bad reports was recorded: the honest one still is.
        let honest = report(
            json!({"seq": seq, "requested_t": 3.25, "landed_t": 0, "ok": false, "reason": "seek failed: this WAV source cannot seek (stays at 0:00)"}),
        );
        assert!(honest.get("error").is_none(), "{honest}");
        assert_eq!(tool_text(&honest)["report"]["landed_t"], 0.0);
    }
}
