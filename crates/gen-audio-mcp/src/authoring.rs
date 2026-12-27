//! Local authoring plus explicitly confirmed vendor drafting. No speech is generated here.

use gen_audio_connectors::Completion;
use gen_audio_core::authoring::{self, DraftRequest};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Vendor {
    Gpt,
    Claude,
    Copilot,
    Gemini,
}

impl Vendor {
    fn id(&self) -> &'static str {
        match self {
            Self::Gpt => "gpt",
            Self::Claude => "claude",
            Self::Copilot => "copilot",
            Self::Gemini => "gemini",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Preview {
    request: DraftRequest,
    connector: Vendor,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Generate {
    request: DraftRequest,
    connector: Vendor,
    prompt_sha256: String,
    confirmed: bool,
}

fn bitnet_home() -> Result<std::path::PathBuf, String> {
    if let Some(raw) = std::env::var_os("GEN_AUDIO_BITNET_HOME") {
        let path = std::path::PathBuf::from(raw);
        if !path.is_absolute() {
            return Err("GEN_AUDIO_BITNET_HOME must be an absolute directory".into());
        }
        return Ok(path);
    }
    // Anchor discovery to the installed executable, never a caller's working directory.
    if let Ok(exe) = std::env::current_exe() {
        for dir in exe.ancestors() {
            if dir.join("crates/gen-audio-mcp/Cargo.toml").is_file() {
                if let Some(parent) = dir.parent() {
                    let sibling = parent.join("bitnet-voice");
                    if sibling.join("build/bin").is_dir() {
                        return Ok(sibling);
                    }
                }
                break;
            }
        }
    }
    Ok(std::path::PathBuf::from(r"D:\studio-bitnet"))
}

fn bitnet_models(home: &std::path::Path) -> Result<(std::path::PathBuf, std::path::PathBuf), String> {
    let models = home.join("models");
    for dir in [models.join("vibeasr"), models.clone()] {
        let encoder = dir.join("vibeasr-vae-encoder-i8_s.gguf");
        let decoder = dir.join("vibeasr-lm-i2_s-embed-q6_k.gguf");
        if encoder.is_file() && decoder.is_file() {
            return Ok((encoder, decoder));
        }
    }
    Err(format!("Missing BitNet Voice GGUF pair in {} or its vibeasr subdirectory. Run setup_env.py --skip-build in the BitNet installation.", models.display()))
}

pub fn handles(name: &str) -> bool {
    matches!(name, "script_analyze" | "draft_plan" | "draft_generate")
}

pub fn call(name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "script_analyze" if args.get("bitnetClipId").is_some() => {
            use gen_audio_core::{asset, library_store, paths};
            use std::fs;
            use std::io::Read;
            use std::process::{Command, Stdio};
            use std::time::{Duration, Instant};

            let id = args["bitnetClipId"].as_str().filter(|id| {
                !id.is_empty() && id.len() <= 128 &&
                    id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            }).ok_or("bitnetClipId must be an id from library_list")?;
            if args.as_object().map(|obj| obj.len()) != Some(1) {
                return Err("Pass only bitnetClipId for local transcription".into());
            }
            let catalog = crate::control::library_list();
            let clip = catalog["clips"].as_array()
                .and_then(|clips| clips.iter().find(|row| row["id"] == id))
                .ok_or("Unknown BitNet library clip")?;
            let rel = clip["wavUrl"].as_str()
                .and_then(|url| url.strip_prefix("/library/"))
                .filter(|path| path.ends_with(".wav")).ok_or("Clip has no library WAV")?;
            let wav = if clip["generated"] == true {
                library_store::open_library_media(rel)?.0
            } else {
                let repo = paths::find_repo_root().ok_or("Audio library root unavailable")?;
                paths::read_repo_relative(&repo.join("apps/desktop/public/library"), rel)?
            };
            let max_bytes = 64 * 1024 * 1024;
            if !matches!(clip["durationMs"].as_u64(), Some(1..=600_000)) {
                return Err("BitNet requires a measured clip of at most ten minutes".into());
            }
            let mut bytes = Vec::new();
            fs::File::open(wav).map_err(|e| format!("Cannot open library recording. {e}"))?
                .take(max_bytes + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
            if bytes.len() < 44 || bytes.len() as u64 > max_bytes
                || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WAVE"
                || clip["wavBytes"].as_u64() != Some(bytes.len() as u64)
                || clip["wavSha256"] != asset::sha256_hex(&bytes) {
                return Err("Library WAV failed the size, format or SHA-256 integrity check".into());
            }
            let home = bitnet_home()?;
            let exe = home.join("build/bin").join(format!("asr_infer{}", std::env::consts::EXE_SUFFIX));
            if !exe.is_file() {
                return Err(format!("BitNet Voice unavailable. Missing {}", exe.display()));
            }
            let (encoder, model) = bitnet_models(&home)?;
            static INFERENCE: std::sync::Mutex<()> = std::sync::Mutex::new(());
            let _guard = INFERENCE.try_lock().map_err(|_| "BitNet Voice is already transcribing")?;
            // Give the decoder the exact bytes verified above, even if a saved clip is replaced.
            let work = paths::make_work_dir().map_err(|e| e.to_string())?;
            let verified = work.join("verified.wav");
            fs::write(&verified, &bytes).map_err(|e| e.to_string())?;
            let wav = gen_audio_core::bridge::read_wav_header(&verified)?;
            let rate = wav.sample_rate as usize;
            let frames = wav.frames as usize;
            let stride = usize::from(wav.block_align);
            if !(8_000..=96_000).contains(&rate) || !(1..=2).contains(&wav.channels)
                || !matches!((wav.audio_format, wav.bits), (1, 16) | (3, 32))
                || wav.frames > u64::from(wav.sample_rate) * 600
                || (wav.frames * 1000 / u64::from(wav.sample_rate))
                    .abs_diff(clip["durationMs"].as_u64().unwrap_or(0)) > 1 {
                return Err("BitNet requires mono/stereo PCM16 or float32 WAV with a matching duration of at most ten minutes".into());
            }
            gen_audio_core::bridge::validate_wav_audio(&verified, &wav)?;
            let samples = &bytes[wav.data_offset as usize..][..frames * stride];
            // Rebuild a minimal WAV per run so no original header can overstate the slice length.
            let mut header = [0u8; 44];
            header[..4].copy_from_slice(b"RIFF");
            header[8..16].copy_from_slice(b"WAVEfmt ");
            header[16..20].copy_from_slice(&16u32.to_le_bytes());
            header[20..22].copy_from_slice(&wav.audio_format.to_le_bytes());
            header[22..24].copy_from_slice(&wav.channels.to_le_bytes());
            header[24..28].copy_from_slice(&wav.sample_rate.to_le_bytes());
            header[28..32].copy_from_slice(&((rate * stride) as u32).to_le_bytes());
            header[32..34].copy_from_slice(&wav.block_align.to_le_bytes());
            header[34..36].copy_from_slice(&wav.bits.to_le_bytes());
            header[36..40].copy_from_slice(b"data");

            let out = work.join("transcript.txt");
            let log = work.join("decoder.log");
            let deadline = Instant::now() + Duration::from_secs(510);
            let mut transcript = String::new();
            let mut start = 0;
            while start < frames {
                if Instant::now() >= deadline {
                    return Err("BitNet Voice timed out".into());
                }
                // Bound decoder memory. Cut at the quietest 50 ms near 8–10 s,
                // leaving at least a second for the last slice.
                let mut end = (start + rate * 10).min(frames);
                if end < frames {
                    let half = rate / 40;
                    let mut quietest = f64::INFINITY;
                    for mid in (end - 2 * rate..=(end - half).min(frames - rate)).step_by(half) {
                        let window = &samples[(mid - half) * stride..(mid + half) * stride];
                        let mut energy = 0.0;
                        for sample in window.chunks_exact(usize::from(wav.bits / 8)) {
                            let amp = if wav.bits == 16 {
                                f64::from(i16::from_le_bytes([sample[0], sample[1]]))
                            } else {
                                f64::from(f32::from_le_bytes([sample[0], sample[1], sample[2], sample[3]]))
                            };
                            energy += amp * amp;
                        }
                        if energy <= quietest {
                            quietest = energy;
                            end = mid;
                        }
                    }
                }
                let chunk = &samples[start * stride..end * stride];
                let len = chunk.len() as u32;
                header[4..8].copy_from_slice(&(len + 36).to_le_bytes());
                header[40..44].copy_from_slice(&len.to_le_bytes());
                let mut input = Vec::with_capacity(44 + chunk.len());
                input.extend_from_slice(&header);
                input.extend_from_slice(chunk);
                fs::write(work.join("input.wav"), input).map_err(|e| e.to_string())?;
                let mut command = Command::new(&exe);
                command.current_dir(work.path()).arg("--vae-model").arg(&encoder)
                    .arg("--lm-model").arg(&model)
                    .args(["--audio", "input.wav", "-t", "4", "--greedy",
                        "-c", "1024", "-b", "512", "--max-tokens", "256"])
                    .stdin(Stdio::null())
                    .stdout(fs::File::create(&out).map_err(|e| e.to_string())?)
                    .stderr(fs::File::create(&log).map_err(|e| e.to_string())?);
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    command.creation_flags(0x0800_0000);
                }
                let mut child = command.spawn().map_err(|e| format!("Unable to start BitNet Voice. {e}"))?;
                drop(command);
                let status = loop {
                    match child.try_wait() {
                        Ok(Some(status)) => break status,
                        Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(100)),
                        other => {
                            let _ = child.kill();
                            let _ = child.wait();
                            return Err(match other {
                                Err(e) => format!("BitNet Voice wait failed. {e}"),
                                _ => "BitNet Voice timed out".into(),
                            });
                        }
                    }
                };
                let diagnostics = fs::read_to_string(&log).map_err(|e| e.to_string())?;
                if let Some(error) = diagnostics.lines().find(|line| line.trim_start().starts_with("Error:")) {
                    return Err(format!("BitNet Voice {}", error.chars().take(240).collect::<String>()));
                }
                if !status.success() {
                    return Err(format!("BitNet Voice failed with {status}"));
                }
                let piece = fs::read_to_string(&out).map_err(|e| e.to_string())?;
                let piece = piece.trim();
                if piece.is_empty() || transcript.len() + piece.len() + 1 > 262_144 {
                    return Err("BitNet Voice produced an empty or oversized transcript".into());
                }
                if !transcript.is_empty() {
                    transcript.push(' ');
                }
                transcript.push_str(piece);
                start = end;
            }
            Ok(json!({"clipId":id, "model":"BitNet Voice VibeASR i2_s", "transcript":transcript}))
        }
        "script_analyze" => authoring::analyze(args),
        "draft_plan" => {
            let request: Preview = serde_json::from_value(args.clone())
                .map_err(|e| format!("invalid draft preview: {e}"))?;
            let mut result = serde_json::to_value(authoring::plan_draft(&request.request)?)
                .map_err(|e| e.to_string())?;
            result["connector"] = json!(request.connector.id());
            result["externalRequestSent"] = json!(false);
            result["synthesizedSpeech"] = json!(false);
            Ok(result)
        }
        "draft_generate" => generate_with(args, |id, prompt, tokens| {
            gen_audio_connectors::complete_one_with_limit(id, prompt, tokens)
                .map_err(|e| e.to_string())
        }),
        _ => Err("unknown authoring operation".into()),
    }
}

fn generate_with(
    args: &Value,
    complete: impl FnOnce(&str, &str, u32) -> Result<Completion, String>,
) -> Result<Value, String> {
    let request: Generate = serde_json::from_value(args.clone())
        .map_err(|e| format!("invalid draft generation: {e}"))?;
    let plan = authoring::plan_draft(&request.request)?;
    if !request.confirmed || request.prompt_sha256 != plan.prompt_sha256 {
        return Err(
            "Preview and explicitly confirm the exact current draft prompt before sending.".into(),
        );
    }
    let result = complete(request.connector.id(), &plan.prompt, plan.max_output_tokens)?;
    let local_or_mock_model = result.model.trim().eq_ignore_ascii_case("local")
        || result.model.trim().eq_ignore_ascii_case("mock");
    if result.mock || local_or_mock_model || result.connector_id != request.connector.id() {
        return Err(
            "Drafting requires a configured live provider; the response was rejected."
                .into(),
        );
    }
    let draft = authoring::validate_draft(&request.request, &result.text)?;
    let mut output = serde_json::to_value(draft).map_err(|e| e.to_string())?;
    output["ok"] = json!(true);
    output["connector"] = json!(result.connector_id);
    output["model"] = json!(result.model);
    output["needsReview"] = json!(true);
    output["synthesizedSpeech"] = json!(false);
    Ok(output)
}

pub fn definitions() -> Vec<Value> {
    let agents = json!({"type":"array","items":{"type":"string","maxLength":64},"minItems":1,"maxItems":8,"uniqueItems":true});
    let duration = json!({"type":"integer","minimum":1,"maximum":15});
    let wpm = json!({"type":"integer","minimum":1,"maximum":600});
    let request = json!({
        "type":"object","additionalProperties":false,"required":["topic","agents","durationMinutes"],
        "properties":{
            "topic":{"type":"string","minLength":1,"maxLength":1000},
            "agents":agents,"durationMinutes":duration,"wordsPerMinute":wpm,
            "language":{"enum":["en"],"default":"en"},
            "style":{"enum":["conversational","interview","explainer"],"default":"conversational"},
            "existingScript":{"type":"string","minLength":1,"maxLength":4000}
        }
    });
    let vendor = json!({"type":"string","enum":["gpt","claude","copilot","gemini"]});
    vec![
        json!({
            "name":"script_analyze",
            "description":"Analyze dialogue with scriptText and agents, or pass only bitnetClipId from library_list to transcribe a verified local WAV with BitNet Voice. No network request.",
            "annotations":{"readOnlyHint":true},
            "inputSchema":{"type":"object","additionalProperties":false,
                "oneOf":[{"required":["scriptText","agents"],"not":{"required":["bitnetClipId"]}},{"required":["bitnetClipId"],"maxProperties":1}],
                "properties":{"bitnetClipId":{"type":"string","minLength":1,"maxLength":128,"pattern":"^[A-Za-z0-9_-]+$"},
                    "scriptText":{"type":"string","maxLength":262144},"agents":agents,
                    "indexing":{"enum":["one_based","zero_based","alternating"],"default":"one_based"},
                    "durationMinutes":duration,"wordsPerMinute":wpm}}
        }),
        json!({
            "name":"draft_plan","description":"Build the exact English draft/rewrite provider prompt locally. Show prompt, connector and promptSha256 to the user; no external request is sent.",
            "annotations":{"readOnlyHint":true},
            "inputSchema":{"type":"object","additionalProperties":false,"required":["request","connector"],
                "properties":{"request":request,"connector":vendor}}
        }),
        json!({
            "name":"draft_generate","description":"After explicit user review and confirmation, send the current draft_plan prompt to the selected configured live provider. Requires matching promptSha256 and confirmed=true. Rejects simulated or malformed dialogue; user must review before applying. Does not synthesize.",
            "annotations":{"readOnlyHint":false,"openWorldHint":true},
            "inputSchema":{"type":"object","additionalProperties":false,"required":["request","connector","promptSha256","confirmed"],
                "properties":{"request":request,"connector":vendor,"promptSha256":{"type":"string","pattern":"^[a-f0-9]{64}$"},"confirmed":{"const":true}}}
        }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bitnet_requires_a_matched_pair_and_prefers_the_setup_layout() {
        let tmp = gen_audio_core::paths::make_work_dir().unwrap();
        let flat = tmp.path().join("models");
        let nested = flat.join("vibeasr");
        std::fs::create_dir_all(&nested).unwrap();
        let vae = "vibeasr-vae-encoder-i8_s.gguf";
        let lm = "vibeasr-lm-i2_s-embed-q6_k.gguf";
        std::fs::write(flat.join(vae), []).unwrap();
        std::fs::write(nested.join(lm), []).unwrap();
        assert!(bitnet_models(tmp.path()).is_err());
        std::fs::write(flat.join(lm), []).unwrap();
        assert_eq!(bitnet_models(tmp.path()).unwrap(), (flat.join(vae), flat.join(lm)));
        std::fs::write(nested.join(vae), []).unwrap();
        assert_eq!(bitnet_models(tmp.path()).unwrap(), (nested.join(vae), nested.join(lm)));
    }

    fn request() -> Value {
        json!({"topic":"Audio signals","agents":["alice","frank"],"durationMinutes":1,"style":"explainer"})
    }

    #[test]
    fn confirmation_is_bound_to_the_exact_prompt_before_any_call() {
        let preview = call(
            "draft_plan",
            &json!({"request":request(),"connector":"gpt"}),
        )
        .unwrap();
        let mut args = json!({"request":request(),"connector":"gpt","promptSha256":preview["promptSha256"],"confirmed":true});
        args["confirmed"] = json!(false);
        assert!(generate_with(&args, |_, _, _| panic!("must not send")).is_err());
        args["confirmed"] = json!(true);
        args["request"]["topic"] = json!("Different topic after review");
        assert!(generate_with(&args, |_, _, _| panic!("must not send")).is_err());
        assert_eq!(preview["externalRequestSent"], false);
    }

}
