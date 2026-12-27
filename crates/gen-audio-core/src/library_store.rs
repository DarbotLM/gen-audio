//! User library for clips this process generated.
//!
//! Files and v1 envelopes live under the user library root, never only in the
//! temp work directory. The root is outside the repository. Writes are
//! confined to that root and the catalog file is replaced atomically.

#[cfg(any(test, feature = "test-support"))]
use std::cell::RefCell;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{json, Value};

use crate::asset::{self, glyph_from_uid, sha256_hex, EnvelopeParts, MediaDigest};
use crate::paths::Scratch;
use crate::paths::find_repo_root;

#[cfg(any(test, feature = "test-support"))]
thread_local! {
    static ROOT_OVERRIDE: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
}

/// Tests pin the library root to a temp directory. Other threads are unaffected.
/// Release builds do not export this: the library root is the env or the
/// user data directory.
#[cfg(any(test, feature = "test-support"))]
pub fn set_root_override_for_test(path: Option<PathBuf>) {
    ROOT_OVERRIDE.with(|slot| *slot.borrow_mut() = path);
}

pub fn user_library_dir() -> Result<PathBuf, String> {
    #[cfg(any(test, feature = "test-support"))]
    if let Some(path) = ROOT_OVERRIDE.with(|slot| slot.borrow().clone()) {
        return finish_library_dir(path);
    }
    let dir = if let Ok(raw) = std::env::var("GEN_AUDIO_LIBRARY") {
        if raw.trim().is_empty() {
            return Err("GEN_AUDIO_LIBRARY is empty".into());
        }
        PathBuf::from(raw)
    } else {
        let base = std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME")
                    .map(|home| PathBuf::from(home).join(".local").join("share"))
            })
            .unwrap_or_else(std::env::temp_dir);
        base.join("gen-audio").join("library")
    };
    finish_library_dir(dir)
}

fn finish_library_dir(dir: PathBuf) -> Result<PathBuf, String> {
    fs::create_dir_all(&dir).map_err(|err| format!("library directory: {err}"))?;
    let dir = dir
        .canonicalize()
        .map_err(|err| format!("library directory: {err}"))?;
    if let Some(repo) = find_repo_root() {
        if dir.starts_with(&repo) || repo.starts_with(&dir) {
            return Err("library directory must not contain or sit inside the repository".into());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))
            .map_err(|err| err.to_string())?;
    }
    Ok(dir)
}

pub fn runtime_assets() -> Vec<Value> {
    let Ok(root) = user_library_dir() else {
        return Vec::new();
    };
    let path = root.join("catalog.json");
    let Ok(text) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let Ok(doc) = serde_json::from_str::<Value>(&text) else {
        return Vec::new();
    };
    doc.get("assets")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// Verify a generated grid independently of the small display preview.
pub fn verify_full_cube(doc: &Value, wav_sha: &str, rate: u64, frames: u64) -> Result<(), String> {
    use base64::Engine;
    use std::io::Read;
    let grid = &doc["full_grid"];
    let names = ["signal", "timbre", "tonality", "confidence", "quality", "pitch", "pace", "volume"];
    let nf = grid["shape"][1].as_u64().unwrap_or_default();
    let nt = grid["shape"][2].as_u64().unwrap_or_default();
    let seconds = frames as f64 / rate as f64;
    let shape = json!([nf, nt]);
    if rate == 0 || frames == 0 || wav_sha.len() != 64 || doc["source_sha256"] != wav_sha
        || doc["sample_rate"] != rate || grid["samples"] != frames
        || (doc["duration_s"].as_f64().unwrap_or(-1.) - seconds).abs() > 1e-6
        || (doc["cube_covers_s"].as_f64().unwrap_or(-1.) - seconds).abs() > 1e-6
        || doc["bin_seconds"].as_f64().unwrap_or_default() * (nt as f64) + 1e-6 < seconds
        || !(1..=128).contains(&nf) || !(1..=400).contains(&nt)
        || grid["shape"] != json!([8, nf, nt]) || doc["cube_shape_f_t"] != shape
        || grid["encoding"] != "zlib+base64/f32le" || grid["layers"] != json!(names)
        || names.iter().any(|name| doc["layers"][*name]["shape"] != shape)
        || doc["points_preview"].as_array().is_none_or(|points| points.is_empty())
    {
        return Err("Incomplete eight-layer cube or mismatched WAV".into());
    }
    let packed = grid["data"].as_str().ok_or("Missing cube grid")?;
    if packed.len() > 3_000_000 {
        return Err("Oversized cube grid".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(packed).map_err(|e| e.to_string())?;
    let expected = 8 * nf * nt * 4;
    let mut raw = Vec::new();
    flate2::read::ZlibDecoder::new(&bytes[..]).take(expected + 1)
        .read_to_end(&mut raw).map_err(|e| e.to_string())?;
    if raw.len() as u64 != expected || grid["sha256"] != sha256_hex(&raw)
        || raw.chunks_exact(4).any(|v| !f32::from_le_bytes(v.try_into().unwrap()).is_finite())
    {
        return Err("Corrupt cube grid".into());
    }
    Ok(())
}

/// A new job must carry its own measured cube. Historic imports can still read older envelopes.
pub fn import_generated(work: &Path, manifest: &Value) -> Result<Imported, String> {
    let files = &manifest["files"];
    let wav = &manifest["assets"]["wav"];
    let cube = &manifest["assets"]["cube"];
    let name = files["cubeJson"].as_str().ok_or("Missing cube JSON")?;
    if name != "cube.json" || files["cubePng"] != "cube.png" || !work.join("cube.png").is_file()
        || !cube["uid"].as_str().is_some_and(|s| s.starts_with("ga:cube_ihdr:"))
    {
        return Err("Missing generated cube assets".into());
    }
    let path = work.join(name);
    let meta = path.symlink_metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > 8 * 1024 * 1024 {
        return Err("Invalid cube JSON file".into());
    }
    let raw = fs::read(path).map_err(|e| e.to_string())?;
    let doc: Value = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
    if cube["sha256"] != sha256_hex(&raw) || doc["derived_from"][0] != wav["uid"] {
        return Err("Generated cube identity mismatch".into());
    }
    let frames = doc["full_grid"]["samples"].as_u64().ok_or("Missing cube samples")?;
    let rate = wav["fields"]["sample_rate_hz"].as_u64().ok_or("Missing WAV rate")?;
    let ms = wav["fields"]["duration_ms"].as_u64().ok_or("Missing WAV duration")?;
    if (frames as f64 * 1000. / rate as f64 - ms as f64).abs() > 1. {
        return Err("Generated cube duration mismatch".into());
    }
    verify_full_cube(&doc, wav["sha256"].as_str().unwrap_or_default(), rate, frames)?;
    import_pipeline(work, manifest)
}

pub fn import_pipeline(work: &Path, manifest: &Value) -> Result<Imported, String> {
    let root = user_library_dir()?;
    let assets = manifest
        .get("assets")
        .and_then(Value::as_object)
        .ok_or("manifest has no assets")?;
    let wav = assets.get("wav").ok_or("manifest has no wav asset")?;
    let wav_uid = wav
        .get("uid")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if !wav_uid.starts_with("ga:audio_clip:") {
        return Err("generate did not mint an audio_clip uid".into());
    }
    let legacy = legacy_for(&wav_uid);
    let folder = root.join("generated").join(&legacy);
    fs::create_dir_all(&folder).map_err(|err| format!("library folder: {err}"))?;
    let folder = folder
        .canonicalize()
        .map_err(|err| format!("library folder: {err}"))?;
    if !folder.starts_with(&root) {
        return Err("library folder escaped the library root".into());
    }

    let files = manifest.get("files").cloned().unwrap_or(Value::Null);
    let wav_name = files
        .get("wav")
        .and_then(Value::as_str)
        .unwrap_or("fitted.wav");
    let expected_sha = wav["sha256"].as_str().filter(|sha| asset::is_sha256_hex(sha))
        .ok_or("Missing or invalid generated WAV digest")?;
    copy_from_work(work, wav_name, &folder, "fitted.wav", Some(expected_sha))?;
    copy_optional(
        work,
        files.get("spectrogramPng").and_then(Value::as_str),
        &folder,
        "spectrogram.png",
    )?;
    copy_optional(
        work,
        files.get("spectrogramJson").and_then(Value::as_str),
        &folder,
        "spectrogram.json",
    )?;
    copy_optional(
        work,
        files.get("cubeJson").and_then(Value::as_str),
        &folder,
        "cube.json",
    )?;
    copy_optional(
        work,
        files.get("cubePng").and_then(Value::as_str),
        &folder,
        "cube.png",
    )?;
    let video_copied = copy_optional(
        work,
        files.get("video").and_then(Value::as_str),
        &folder,
        "clip.mp4",
    )?;
    let script_rel = work.join("scripts").join("script.txt");
    if script_rel.is_file() {
        copy_from_work(work, "scripts/script.txt", &folder, "script.txt", None)?;
    }

    let cube_doc = fs::read_to_string(folder.join("cube.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or(Value::Null);
    let prefix = format!("generated/{legacy}");
    let engine = manifest
        .get("engine")
        .and_then(Value::as_str)
        .unwrap_or("kokoro_onnx");
    let voice_model = baked_voice_model(engine);
    let mut envelopes = Vec::new();
    if script_rel.is_file() {
        if let Some(script) = assets.get("script") {
            envelopes.push(envelope(
                script,
                &format!("{prefix}/script.txt"),
                "text/plain",
                "Generated script",
                &[],
                false,
                None,
                None,
                &Value::Null,
            )?);
        }
    }
    let mut recording = envelope(
        wav,
        &format!("{prefix}/fitted.wav"),
        "audio/wav",
        "Generated clip",
        &["real_wav", "synthesized_speech"],
        true,
        Some(engine),
        voice_model.as_deref(),
        &cube_doc,
    )?;
    if wav["fields"]["channels"].is_null() {
        let header = crate::bridge::read_wav_header(&folder.join("fitted.wav"))?;
        recording["body"]["channels"] = json!(header.channels);
    }
    if let Some(metadata) = manifest.get("metadata").filter(|value| !value.is_null()) {
        let names: Vec<String> = serde_json::from_value(metadata["agentNames"].clone())
            .map_err(|_| "Invalid agent names in recording manifest")?;
        let bytes = fs::read(folder.join("fitted.wav")).map_err(|e| e.to_string())?;
        crate::audio_metadata::verify(&bytes, metadata, &names)?;
        recording["body"]["metadata"] = metadata.clone();
    }
    recording["body"]["agentProfile"] = manifest
        .get("agentProfile")
        .or_else(|| wav.get("agentProfile"))
        .cloned()
        .unwrap_or(Value::Null);
    envelopes.push(recording);
    let spec_uid = if let Some(spec) = assets.get("spectrogram") {
        let env = envelope(
            spec,
            &format!("{prefix}/spectrogram.png"),
            "image/png",
            "Generated spectrogram",
            &["library_spectrogram"],
            false,
            None,
            None,
            &Value::Null,
        )?;
        let uid = env["uid"].as_str().unwrap_or("").to_string();
        envelopes.push(env);
        uid
    } else {
        String::new()
    };
    let cube_uid = if let Some(cube) = assets.get("cube") {
        let env = envelope(
            cube,
            &format!("{prefix}/cube.json"),
            "application/json",
            "Generated cube",
            &["library_cube"],
            false,
            None,
            None,
            &cube_doc,
        )?;
        let uid = env["uid"].as_str().unwrap_or("").to_string();
        envelopes.push(env);
        uid
    } else {
        String::new()
    };
    for env in &envelopes {
        asset::validate_envelope(env)
            .map_err(|err| format!("library envelope {}: {err}", env["uid"]))?;
    }
    upsert(&root, envelopes)?;

    let wav_sha = wav.get("sha256").and_then(Value::as_str).unwrap_or("");
    let source_sha = cube_doc
        .get("source_sha256")
        .and_then(Value::as_str)
        .unwrap_or("");
    let derived = cube_doc.get("derived_from").and_then(Value::as_array);
    let clip_in_src = !wav_sha.is_empty()
        && source_sha == wav_sha
        && derived.is_some_and(|items| {
            items
                .iter()
                .any(|item| item.as_str() == Some(wav_uid.as_str()))
        });
    let video_url = if video_copied {
        Some(format!("/library/{prefix}/clip.mp4"))
    } else {
        None
    };
    Ok(Imported {
        wav_uid,
        legacy_id: legacy,
        spec_uid,
        cube_uid,
        wav_url: format!("/library/{prefix}/fitted.wav"),
        spec_url: format!("/library/{prefix}/spectrogram.png"),
        cube_url: format!("/library/{prefix}/cube.json"),
        video_url,
        clip_duration_s: manifest
            .get("duration_s")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
        recorded_source_duration_s: cube_doc
            .get("duration_s")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
        sec_per_bin: cube_doc
            .get("bin_seconds")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
        selector_end: cube_doc
            .get("cube_covers_s")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
        clip_in_src,
    })
}

/// Persist a verified direct or resident-worker synthesis in the same user
/// catalog used by `ui_generate`. The receipt never makes the speech claim:
/// the returned WAV and manifest are independently parsed and re-hashed here.
pub fn save_synthesized(scratch: &Scratch, result: &Value) -> Result<Value, String> {
    save_synthesized_at(user_library_dir()?, Some(scratch), result)
}

/// Persist a receipt returned by a loopback resident worker. Worker output
/// paths are trusted only as resolved local artifacts; callers cannot provide
/// arbitrary paths as file requests.
pub fn save_worker_synthesized(result: &Value) -> Result<Value, String> {
    save_synthesized_at(user_library_dir()?, None, result)
}

fn save_synthesized_at(
    root: PathBuf,
    scratch: Option<&Scratch>,
    result: &Value,
) -> Result<Value, String> {
    if result["synthesizedSpeech"] != true {
        return Err("Only independently verified generated speech can be saved".into());
    }
    let (wav_path, manifest_path) = synthesis_artifact_paths(scratch, result)?;
    use std::io::Read;
    let mut wav_bytes = Vec::new();
    fs::File::open(&wav_path)
        .and_then(|file| file.take(asset::MAX_MEDIA_BYTES + 1).read_to_end(&mut wav_bytes))
        .map_err(|err| format!("generated WAV: {err}"))?;
    if wav_bytes.len() as u64 > asset::MAX_MEDIA_BYTES {
        return Err("Generated WAV exceeds the media limit".into());
    }
    let mut manifest_bytes = Vec::new();
    fs::File::open(&manifest_path)
        .and_then(|file| file.take(512 * 1024 + 1).read_to_end(&mut manifest_bytes))
        .map_err(|err| format!("generation manifest: {err}"))?;
    if manifest_bytes.len() > 512 * 1024 {
        return Err("Generation manifest exceeds 512 KiB".into());
    }
    let manifest: Value =
        serde_json::from_slice(&manifest_bytes).map_err(|_| "Generation manifest is invalid")?;
    if !manifest.is_object() {
        return Err("Generation manifest must be an object".into());
    }
    let wav = crate::mix_render::wav(&wav_bytes)?;
    if wav.channels != 1 || wav.rate == 0 || wav.frames == 0
        || !matches!((wav.format, wav.bits), (1, 16) | (3, 32))
    {
        return Err("Generated audio must be mono PCM16 or float32 WAV".into());
    }
    let sample_rate = wav.rate;
    let samples = wav.frames;
    let wav_sha = sha256_hex(&wav_bytes);
    if result["sha256"] != wav_sha {
        return Err("Generated WAV changed before publication".into());
    }
    if let Some(metadata) = manifest.get("metadata") {
        let names: Vec<String> = serde_json::from_value(metadata.get("agentNames").cloned().unwrap_or_else(|| json!([])))
            .map_err(|_| "Invalid agent names in recording manifest")?;
        crate::audio_metadata::verify(&wav_bytes, metadata, &names)?;
    }
    if scratch.is_none() && result.get("metadata") != manifest.get("metadata") {
        return Err("Worker and recording manifest attribution differ".into());
    }
    if result["samples"] != samples || manifest["samples"] != samples {
        return Err("Generated WAV sample count changed before publication".into());
    }
    if result["sample_rate"] != sample_rate || manifest["sample_rate"] != sample_rate {
        return Err("Generated WAV sample rate changed before publication".into());
    }
    let engine = result
        .get("engine")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && manifest["engine"] == *value)
        .ok_or("Generation engine is missing or differs from the manifest")?;
    let path = wav_path.with_extension("cube.json");
    let name = path.file_name().and_then(|s| s.to_str()).ok_or("Invalid cube name")?;
    let cube = &manifest["cube"];
    if cube["name"] != name || cube["source_sha256"] != wav_sha {
        return Err("Generation manifest does not identify the measured cube and WAV".into());
    }
    let cube_path = if let Some(scratch) = scratch {
        scratch.open_input(name)?
    } else {
        if manifest["synthesizedSpeech"] != true || manifest["sha256"] != wav_sha {
            return Err("Resident worker manifest does not match the generated WAV".into());
        }
        refuse_symlink(&path)?;
        if !path.is_file() {
            return Err("Resident worker cube is missing".into());
        }
        path
    };
    let mut cube_bytes = Vec::new();
    fs::File::open(cube_path)
        .and_then(|file| file.take(8 * 1024 * 1024 + 1).read_to_end(&mut cube_bytes))
        .map_err(|err| format!("generated cube: {err}"))?;
    if cube_bytes.len() > 8 * 1024 * 1024 || cube["sha256"] != result["cubeSha256"]
        || cube["sha256"] != sha256_hex(&cube_bytes)
    {
        return Err("Generated cube exceeds the size limit or changed before publication".into());
    }
    let doc = serde_json::from_slice(&cube_bytes).map_err(|_| "Invalid generated cube JSON")?;
    verify_full_cube(&doc, &wav_sha, sample_rate, samples)?;
    let complete = result
        .get("complete")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let fields = json!({
        "engine": engine,
        "sample_rate_hz": sample_rate,
        "duration_ms": asset::ms_from_frames(samples, sample_rate),
        "channels": 1
    });
    let voice_model = crate::asset_catalog::uid_for_legacy("voice_model", engine);
    let sources: Vec<String> = voice_model.iter().cloned().collect();
    let provisional = asset::mint(
        "audio_clip",
        &fields,
        &[MediaDigest {
            role: "wav".into(),
            sha256: wav_sha.clone(),
        }],
        &sources,
    )
    .map_err(|err| err.to_string())?;
    let legacy = legacy_for(&provisional.uid);
    let prefix = format!("generated/{legacy}");
    let wav_rel = format!("{prefix}/fitted.wav");
    let manifest_sha = sha256_hex(&manifest_bytes);
    let mut provenance = serde_json::Map::new();
    provenance.insert("generator".into(), json!("verified_synthesis"));
    provenance.insert("engine".into(), json!(engine));
    provenance.insert(
        "params".into(),
        json!({
            "generation_complete": complete,
            "manifest_sha256": manifest_sha,
            "manifest_bytes": manifest_bytes.len(),
            "transcript_verified": false
        }),
    );
    if let Some(uid) = &voice_model {
        provenance.insert("voice_model".into(), json!(uid));
    }
    let envelope = asset::build_envelope(EnvelopeParts {
        kind: "audio_clip",
        legacy_id: Some(legacy.clone()),
        title: format!("{engine} generation"),
        summary: Some(
            "Locally generated audio with verified WAV bytes; transcript not verified".into(),
        ),
        status: "ok",
        fields,
        media: vec![json!({
            "role": "wav",
            "path": wav_rel,
            "mime": "audio/wav",
            "sha256": wav_sha,
            "bytes": wav_bytes.len()
        })],
        src: sources,
        relations: serde_json::Map::new(),
        honesty: json!({
            "synthesized_speech": true,
            "fixture": false,
            "not_podcast": false,
            "claims": ["real_wav", "synthesized_speech"]
        }),
        provenance,
        body: json!({
            "wav_url": format!("/library/{prefix}/fitted.wav"),
            "duration_s": samples as f64 / sample_rate as f64,
            "agentProfile": manifest.get("agentProfile"),
            "metadata": manifest.get("metadata")
        }),
    })
    .map_err(|err| err.to_string())?;
    asset::validate_envelope(&envelope).map_err(|err| err.to_string())?;
    let uid = envelope
        .get("uid")
        .and_then(Value::as_str)
        .ok_or("minted generation UID is missing")?
        .to_string();
    if uid != provisional.uid {
        return Err("saved generation UID changed after cataloguing media".into());
    }
    let folder = root.join("generated").join(&legacy);
    fs::create_dir_all(&folder).map_err(|err| format!("generation folder: {err}"))?;
    let folder = folder
        .canonicalize()
        .map_err(|err| format!("generation folder: {err}"))?;
    if !folder.starts_with(&root) {
        return Err("generation folder escaped the library root".into());
    }
    copy_new_bytes(&folder.join("fitted.wav"), &wav_bytes)?;
    copy_new_bytes(&folder.join("cube.json"), &cube_bytes)?;
    let runs = folder.join("runs");
    fs::create_dir_all(&runs).map_err(|err| format!("generation receipts: {err}"))?;
    refuse_symlink(&runs)?;
    copy_new_bytes(&runs.join(format!("{manifest_sha}.json")), &manifest_bytes)?;
    upsert(&root, vec![envelope])?;
    Ok(json!({
        "uid": uid,
        "assetUid": uid,
        "saved": true,
        "complete": complete,
        "wavUrl": format!("/library/{prefix}/fitted.wav"),
        "cubeJsonUrl": format!("/library/{prefix}/cube.json"),
        "manifestSha256": manifest_sha
    }))
}

fn synthesis_artifact_paths(
    scratch: Option<&Scratch>,
    result: &Value,
) -> Result<(PathBuf, PathBuf), String> {
    if let Some(scratch) = scratch {
        let wav = result["wav"]
            .as_str()
            .ok_or("verified synthesis result is missing its WAV name")?;
        let manifest = result["manifest"]
            .as_str()
            .ok_or("verified synthesis result is missing its manifest name")?;
        return Ok((scratch.open_input(wav)?, scratch.open_input(manifest)?));
    }
    let wav = PathBuf::from(
        result["output"]
            .as_str()
            .ok_or("resident worker result is missing its output path")?,
    );
    let manifest = PathBuf::from(
        result["manifest"]
            .as_str()
            .ok_or("resident worker result is missing its manifest path")?,
    );
    if !wav.is_absolute() || !manifest.is_absolute() {
        return Err("resident worker output paths must be absolute".into());
    }
    if wav.extension().and_then(|value| value.to_str()) != Some("wav")
        || manifest.extension().and_then(|value| value.to_str()) != Some("json")
    {
        return Err("resident worker returned unexpected artifact types".into());
    }
    refuse_symlink(&wav)?;
    refuse_symlink(&manifest)?;
    let wav = wav
        .canonicalize()
        .map_err(|err| format!("resident worker WAV: {err}"))?;
    let manifest = manifest
        .canonicalize()
        .map_err(|err| format!("resident worker manifest: {err}"))?;
    if !wav.is_file() || !manifest.is_file() || wav.parent() != manifest.parent() {
        return Err("resident worker artifacts are not a paired local output".into());
    }
    Ok((wav, manifest))
}

fn copy_new_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    refuse_symlink(path)?;
    match fs::OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(mut file) => {
            if let Err(error) = file.write_all(bytes).and_then(|_| file.sync_all()) {
                drop(file);
                let _ = fs::remove_file(path);
                return Err(format!("library publication: {error}"));
            }
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            if !path.symlink_metadata().is_ok_and(|meta| meta.is_file())
                || fs::read(path).map_err(|err| err.to_string())? != bytes
            {
                return Err(format!(
                    "refusing to replace a different saved file: {}",
                    path.file_name().and_then(|value| value.to_str()).unwrap_or("artifact")
                ));
            }
            Ok(())
        }
        Err(error) => Err(format!("library publication: {error}")),
    }
}

fn refuse_symlink(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            Err(format!("refusing library symlink {}", path.display()))
        }
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("library path {}: {error}", path.display())),
    }
}

#[derive(Debug)]
pub struct Imported {
    pub wav_uid: String,
    pub legacy_id: String,
    pub spec_uid: String,
    pub cube_uid: String,
    pub wav_url: String,
    pub spec_url: String,
    pub cube_url: String,
    pub video_url: Option<String>,
    pub clip_duration_s: f64,
    pub recorded_source_duration_s: f64,
    pub sec_per_bin: f64,
    pub selector_end: f64,
    pub clip_in_src: bool,
}

fn learner_cube_url(legacy: &str, wav_sha: Option<&str>) -> Option<String> {
    let expected = wav_sha?;
    let relative = format!("generated/{legacy}/cube-r4.json");
    let (path, _) = open_library_media(&relative).ok()?;
    if std::fs::metadata(&path).ok()?.len() > 8 * 1024 * 1024 {
        return None;
    }
    let doc: Value = serde_json::from_reader(std::io::BufReader::new(std::fs::File::open(path).ok()?)).ok()?;
    (matches!(doc["cube_revision"].as_u64(), Some(4 | 5)) && doc["source_sha256"].as_str() == Some(expected))
        .then(|| format!("/library/{relative}"))
}

/// Rows for `library_list`: generated clips, plus display overrides of baked clips.
pub fn list_overlays() -> Vec<Value> {
    runtime_assets()
        .into_iter()
        .filter(|asset| asset.get("kind").and_then(Value::as_str) == Some("audio_clip"))
        .map(|asset| {
            let legacy = asset.get("legacy_id").and_then(Value::as_str).unwrap_or("");
            let title = asset
                .pointer("/display/semantic_name")
                .or_else(|| asset.pointer("/display/title"))
                .and_then(Value::as_str)
                .unwrap_or(legacy);
            let wav_media = asset
                .get("media")
                .and_then(Value::as_array)
                .and_then(|items| items.iter().find(|item| item.get("role").and_then(Value::as_str) == Some("wav")));
            let wav = wav_media.and_then(|item| item["path"].as_str()).map(|path| format!("/library/{path}"));
            let wav_sha = wav_media.and_then(|item| item["sha256"].as_str());
            let derived_url = |file: &str| {
                let rel = format!("generated/{legacy}/{file}");
                open_library_media(&rel).ok().map(|_| format!("/library/{rel}"))
            };
            json!({
                "id": legacy,
                "title": title,
                "engineId": asset.pointer("/fields/engine").cloned().unwrap_or(Value::Null),
                "status": asset.get("status").cloned().unwrap_or(json!("ok")),
                "synthesizedSpeech": asset.pointer("/honesty/synthesized_speech").cloned().unwrap_or(json!(false)),
                "wavUrl": wav,
                "agentProfile": asset.pointer("/body/agentProfile"),
                "metadata": asset.pointer("/body/metadata"),
                "channels": asset.pointer("/fields/channels").or_else(|| asset.pointer("/body/channels")),
                "wavSha256": wav_sha,
                "cubeJsonUrl": learner_cube_url(legacy, wav_sha).or_else(|| derived_url("cube.json")),
                "videoUrl": derived_url("clip.mp4"),
                "sidecarUrl": Value::Null,
                "summary": asset.pointer("/display/summary").cloned().unwrap_or(json!("Generated clip")),
                "uid": asset.get("uid").cloned().unwrap_or(Value::Null),
                "generated": legacy.starts_with("gen-")
            })
        })
        .collect()
}

/// Persist a display rename onto the catalog envelope and bump `display_rev`.
pub fn persist_rename(
    legacy_id: &str,
    semantic: Option<&str>,
    face: Option<&str>,
) -> Result<u64, String> {
    let root = user_library_dir()?;
    let mut asset =
        find_audio_clip(legacy_id).ok_or_else(|| format!("unknown library clip {legacy_id}"))?;
    let display = asset
        .as_object_mut()
        .ok_or("envelope is not an object")?
        .entry("display")
        .or_insert_with(|| json!({}));
    let display = display.as_object_mut().ok_or("display is not an object")?;
    if let Some(name) = semantic {
        display.insert("semantic_name".into(), json!(name));
        display.insert("title".into(), json!(name));
    }
    if let Some(name) = face {
        display.insert("face_name".into(), json!(name));
    }
    let rev = display
        .get("display_rev")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .saturating_add(1);
    display.insert("display_rev".into(), json!(rev));
    asset::validate_envelope(&asset).map_err(|err| format!("renamed envelope: {err}"))?;
    upsert(&root, vec![asset])?;
    Ok(rev)
}

pub fn open_library_media(rel: &str) -> Result<(PathBuf, &'static str), String> {
    crate::asset::check_media_path(rel).map_err(|err| err.to_string())?;
    let root = user_library_dir()?;
    let path = root.join(rel);
    if path
        .symlink_metadata()
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err("refusing a library symlink".into());
    }
    let canon = path
        .canonicalize()
        .map_err(|_| "library media is not in the library".to_string())?;
    if !canon.starts_with(&root) || !canon.is_file() {
        return Err("library media escaped the library root".into());
    }
    let mime = match canon.extension().and_then(|ext| ext.to_str()) {
        Some("wav") => "audio/wav",
        Some("png") => "image/png",
        Some("json") => "application/json",
        Some("mp4") => "video/mp4",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    };
    Ok((canon, mime))
}

fn find_audio_clip(legacy_id: &str) -> Option<Value> {
    if let Some(asset) = runtime_assets().into_iter().find(|asset| {
        asset.get("kind").and_then(Value::as_str) == Some("audio_clip")
            && asset.get("legacy_id").and_then(Value::as_str) == Some(legacy_id)
    }) {
        return Some(asset);
    }
    baked_assets().into_iter().find(|asset| {
        asset.get("kind").and_then(Value::as_str) == Some("audio_clip")
            && asset.get("legacy_id").and_then(Value::as_str) == Some(legacy_id)
    })
}

fn baked_voice_model(engine: &str) -> Option<String> {
    baked_assets()
        .into_iter()
        .find(|asset| {
            asset.get("kind").and_then(Value::as_str) == Some("voice_model")
                && asset.get("legacy_id").and_then(Value::as_str) == Some(engine)
        })
        .and_then(|asset| asset.get("uid").and_then(Value::as_str).map(str::to_string))
}

fn baked_assets() -> Vec<Value> {
    let doc: Value = serde_json::from_str(include_str!(
        "../../../apps/desktop/public/library/assets.json"
    ))
    .unwrap_or(Value::Null);
    doc.get("assets")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn upsert(root: &Path, incoming: Vec<Value>) -> Result<(), String> {
    // One lock covers the read, merge, and rename. The rename is already
    // atomic; without this, two generate jobs each read the old catalog and
    // the second rename drops the first job's envelopes.
    static CATALOG: Mutex<()> = Mutex::new(());
    let _guard = CATALOG.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut assets = runtime_assets();
    for env in incoming {
        let uid = env
            .get("uid")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if let Some(slot) = assets
            .iter_mut()
            .find(|item| item.get("uid").and_then(Value::as_str) == Some(uid.as_str()))
        {
            *slot = env;
        } else {
            assets.push(env);
        }
    }
    assets.sort_by(|a, b| {
        a.get("uid")
            .and_then(Value::as_str)
            .unwrap_or("")
            .cmp(b.get("uid").and_then(Value::as_str).unwrap_or(""))
    });
    let body = serde_json::to_vec_pretty(&json!({"schema_version": "1.0.0", "assets": assets}))
        .map_err(|err| err.to_string())?;
    let dest = root.join("catalog.json");
    let tmp = root.join(".catalog.json.tmp");
    if dest.parent() != Some(root) || tmp.parent() != Some(root) {
        return Err("catalog path escaped the library root".into());
    }
    fs::write(&tmp, body).map_err(|err| format!("catalog write: {err}"))?;
    fs::rename(&tmp, &dest).map_err(|err| format!("catalog rename: {err}"))?;
    Ok(())
}

/// Copy the cube JSON provenance onto the envelope in the library-cube shape:
/// `generator` is the module path, `generator_sha256` is the content hash of
/// that file, `layer_method` is the method name, and `params` are the
/// generator parameters. Missing keys stay absent. A document that only
/// recorded `module` still fills `generator` from that path.
fn apply_cube_provenance(provenance: &mut Value, cube: &Value) {
    let Some(recorded) = cube.get("provenance").and_then(Value::as_object) else {
        return;
    };
    if let Some(method) = recorded.get("layer_method").filter(|value| value.is_string()) {
        provenance["layer_method"] = method.clone();
    }
    if let Some(hash) = recorded.get("generator_sha256").filter(|value| value.is_string()) {
        provenance["generator_sha256"] = hash.clone();
    }
    let generator = recorded
        .get("generator")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .or_else(|| {
            recorded
                .get("module")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
        });
    if let Some(generator) = generator {
        provenance["generator"] = json!(generator);
    }
    if let Some(params) = recorded.get("params").filter(|value| value.is_object()) {
        provenance["params"] = params.clone();
    }
}

/// Copy recorded speaker facts from cube.json. Missing facts stay unresolved.
fn apply_speech_facts(body: &mut Value, kind: &str, cube: &Value) {
    let speakers = cube.get("speakers").cloned().unwrap_or(json!("unresolved"));
    body["speakers"] = speakers.clone();
    if speakers.as_str() == Some("unresolved") {
        return;
    }
    if let Some(segments) = cube.get("segments") {
        body["segments"] = segments.clone();
    }
    if kind == "cube_ihdr" {
        if let Some(duration) = cube.get("duration_s") {
            body["duration_s"] = duration.clone();
        }
        if let Some(bins) = cube.get("speaker_idx") {
            body["speaker_idx"] = bins.clone();
        }
    }
}

fn envelope(
    asset: &Value,
    rel: &str,
    mime: &str,
    title: &str,
    claims: &[&str],
    synthesized: bool,
    engine: Option<&str>,
    voice_model: Option<&str>,
    cube: &Value,
) -> Result<Value, String> {
    let uid = asset
        .get("uid")
        .and_then(Value::as_str)
        .ok_or("asset uid missing")?;
    let (kind, _) = asset::parse_uid(uid).map_err(|err| err.to_string())?;
    let sha = asset
        .get("sha256")
        .and_then(Value::as_str)
        .ok_or("asset sha256 missing")?;
    let bytes = read_media_bytes(rel)?;
    if sha256_hex(&bytes) != sha {
        return Err(format!("{rel} sha256 does not match the minted asset"));
    }
    let role = match kind {
        "audio_clip" => "wav",
        "spectrogram_2d" => "spectrogram_png",
        "cube_ihdr" => "cube_json",
        "podcast_script" => "script_txt",
        other => return Err(format!("cannot catalog kind {other}")),
    };
    // B2: a real cube's ga: uid covers cube_json and cube_png. The png sits
    // beside the json (generated/{id}/cube.png) and is hashed into the mint.
    let mut media_files: Vec<(&str, String, String, u64, &str)> = vec![(role, rel.to_string(), sha.to_string(), bytes.len() as u64, mime)];
    if kind == "cube_ihdr" {
        let png_rel = match rel.rsplit_once('/') {
            Some((dir, _)) => format!("{dir}/cube.png"),
            None => "cube.png".to_string(),
        };
        let png_bytes = read_media_bytes(&png_rel).map_err(|_| {
            "a real cube needs cube.png beside cube.json".to_string()
        })?;
        media_files.push((
            "cube_png",
            png_rel,
            sha256_hex(&png_bytes),
            png_bytes.len() as u64,
            "image/png",
        ));
    }
    let fields = coerce_ints(asset.get("fields").cloned().unwrap_or(json!({})));
    let src: Vec<String> = asset
        .get("derived_from")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str())
                .filter(|item| item.starts_with("ga:"))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let digests: Vec<MediaDigest> = media_files
        .iter()
        .map(|(role, _, sha, _, _)| MediaDigest {
            role: (*role).to_string(),
            sha256: sha.clone(),
        })
        .collect();
    let minted = asset::mint(kind, &fields, &digests, &src).map_err(|err| err.to_string())?;
    if minted.uid != uid {
        return Err(format!("uid {uid} != recomputed {}", minted.uid));
    }
    let glyph = glyph_from_uid(uid).map_err(|err| err.to_string())?;
    let mut provenance = json!({"generator": "ui_generate"});
    if let Some(engine) = engine {
        provenance["engine"] = json!(engine);
    }
    if let Some(model) = voice_model {
        provenance["voice_model"] = json!(model);
    }
    if kind == "cube_ihdr" {
        apply_cube_provenance(&mut provenance, cube);
    }
    let mut body = json!({});
    if kind == "audio_clip" {
        body["wav_url"] = json!(format!("/library/{rel}"));
        if let Some(duration) = asset.get("duration_s") {
            body["duration_s"] = duration.clone();
        }
    }
    if kind == "audio_clip" || kind == "cube_ihdr" {
        apply_speech_facts(&mut body, kind, cube);
    }
    Ok(json!({
        "schema_version": "1.0.0",
        "uid_scheme": "ga1",
        "kind": kind,
        "uid": uid,
        "legacy_id": legacy_for(uid),
        "status": "ok",
        "fields": fields,
        "media": media_files.iter().map(|(role, path, sha, nbytes, mime)| json!({
            "role": role,
            "path": path,
            "sha256": sha,
            "bytes": nbytes,
            "mime": mime
        })).collect::<Vec<_>>(),
        "src": src,
        "relations": {},
        "honesty": {
            "claims": claims,
            "fixture": false,
            "synthesized_speech": synthesized
        },
        "provenance": provenance,
        "display": {"title": title, "glyph": glyph, "display_rev": 1},
        "body": body
    }))
}

fn coerce_ints(fields: Value) -> Value {
    let Some(map) = fields.as_object() else {
        return fields;
    };
    let mut out = serde_json::Map::new();
    for (key, value) in map {
        if key == "engine" || key == "colormap" || key == "format" || key == "source_sha256" {
            out.insert(key.clone(), value.clone());
            continue;
        }
        if let Some(number) = value.as_f64() {
            if number.is_finite()
                && number >= 0.0
                && number.fract() == 0.0
                && number <= u64::MAX as f64
            {
                out.insert(key.clone(), json!(number as u64));
                continue;
            }
        }
        if let Some(number) = value.as_i64() {
            if number >= 0 {
                out.insert(key.clone(), json!(number as u64));
                continue;
            }
        }
        out.insert(key.clone(), value.clone());
    }
    Value::Object(out)
}

fn read_media_bytes(rel: &str) -> Result<Vec<u8>, String> {
    let (path, _) = open_library_media(rel)?;
    fs::read(&path).map_err(|err| format!("read {rel}: {err}"))
}

fn legacy_for(uid: &str) -> String {
    let body = uid.rsplit(':').next().unwrap_or("clip");
    format!("gen-{body}")
}

fn copy_optional(
    work: &Path,
    rel: Option<&str>,
    folder: &Path,
    dest_name: &str,
) -> Result<bool, String> {
    let Some(rel) = rel.filter(|text| !text.is_empty()) else {
        return Ok(false);
    };
    if !work.join(rel).is_file() {
        return Ok(false);
    }
    copy_from_work(work, rel, folder, dest_name, None)?;
    Ok(true)
}

fn copy_from_work(
    work: &Path,
    rel: &str,
    folder: &Path,
    dest_name: &str,
    expected_sha: Option<&str>,
) -> Result<(), String> {
    use std::io::{Read, Write};
    if rel.contains("..") || rel.starts_with('/') || rel.starts_with('\\') {
        return Err("output path escaped the work directory".into());
    }
    if dest_name.contains('/') || dest_name.contains('\\') || dest_name.contains("..") {
        return Err("library file name is invalid".into());
    }
    let work = work
        .canonicalize()
        .map_err(|err| format!("work directory: {err}"))?;
    let source = work.join(rel);
    if source
        .symlink_metadata()
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err("refusing a work-directory symlink".into());
    }
    let source = source
        .canonicalize()
        .map_err(|err| format!("work file: {err}"))?;
    if !source.starts_with(&work) || !source.is_file() {
        return Err("output path escaped the work directory".into());
    }
    let root = user_library_dir()?;
    let folder = folder
        .canonicalize()
        .map_err(|err| format!("library folder: {err}"))?;
    if !folder.starts_with(&root) {
        return Err("library folder escaped the library root".into());
    }
    let dest = folder.join(dest_name);
    if dest.parent() != Some(folder.as_path()) {
        return Err("library file escaped the library root".into());
    }
    let mut bytes = Vec::new();
    fs::File::open(&source).map_err(|e| e.to_string())?
        .take(asset::MAX_MEDIA_BYTES + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > asset::MAX_MEDIA_BYTES {
        return Err(format!("Library file exceeds the media limit: {dest_name}"));
    }
    if expected_sha.is_some_and(|sha| sha256_hex(&bytes) != sha) {
        return Err("Generated WAV changed before import".into());
    }
    match fs::File::create_new(&dest) {
        Ok(mut file) => {
            if let Err(error) = file.write_all(&bytes).and_then(|_| file.sync_all()) {
                drop(file);
                let _ = fs::remove_file(&dest);
                return Err(format!("library copy: {error}"));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let meta = dest.symlink_metadata().map_err(|e| e.to_string())?;
            if !meta.is_file() || meta.len() != bytes.len() as u64
                || fs::read(&dest).map_err(|e| e.to_string())? != bytes
            {
                return Err(format!("Refusing to replace a different saved file: {dest_name}"));
            }
        }
        Err(e) => return Err(format!("library copy: {e}")),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn library_root_refuses_the_repository() {
        let repo = find_repo_root().expect("repo");
        set_root_override_for_test(Some(repo));
        let err = user_library_dir().unwrap_err();
        assert!(err.contains("repository"), "{err}");
        set_root_override_for_test(None);
    }

    #[test]
    fn verified_synthesis_is_published_to_the_runtime_catalog() {
        use base64::Engine;
        use std::io::Write;
        let root = std::env::temp_dir().join(format!(
            "ga-synth-library-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        set_root_override_for_test(Some(root.clone()));
        let work = Scratch::create().unwrap();
        let wav_path = work.prepare_output("verified.wav").unwrap();
        let manifest_path = work.prepare_output("verified.synth.json").unwrap();
        let sample_rate = 24_000_u32;
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&38_u32.to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16_u32.to_le_bytes());
        wav.extend_from_slice(&1_u16.to_le_bytes());
        wav.extend_from_slice(&1_u16.to_le_bytes());
        wav.extend_from_slice(&sample_rate.to_le_bytes());
        wav.extend_from_slice(&(sample_rate * 2).to_le_bytes());
        wav.extend_from_slice(&2_u16.to_le_bytes());
        wav.extend_from_slice(&16_u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&2_u32.to_le_bytes());
        wav.extend_from_slice(&240_i16.to_le_bytes());
        fs::write(&wav_path, &wav).unwrap();
        let mut worker = json!({
            "synthesizedSpeech": true,
            "engine": "kokoro_onnx",
            "output": wav_path,
            "manifest": manifest_path,
            "sha256": sha256_hex(&wav),
            "samples": 1,
            "sample_rate": sample_rate
        });
        fs::write(&manifest_path, serde_json::to_vec(&worker).unwrap()).unwrap();
        assert!(save_worker_synthesized(&worker).is_err());
        let layers = ["signal", "timbre", "tonality", "confidence", "quality", "pitch", "pace", "volume"];
        let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        let raw = [0_u8; 32];
        encoder.write_all(&raw).unwrap();
        let seconds = 1.0 / f64::from(sample_rate);
        let mut doc = json!({
            "source_sha256": sha256_hex(&wav), "sample_rate": sample_rate,
            "duration_s": seconds, "cube_covers_s": seconds, "bin_seconds": seconds,
            "cube_shape_f_t": [1, 1], "points_preview": [[0, 0, 0]],
            "full_grid": {
                "data": base64::engine::general_purpose::STANDARD.encode(encoder.finish().unwrap()),
                "encoding": "zlib+base64/f32le", "layers": layers, "shape": [8, 1, 1],
                "samples": 1, "sha256": sha256_hex(&raw)
            }
        });
        for layer in layers {
            doc["layers"][layer] = json!({"shape": [1, 1]});
        }
        let cube_path = work.prepare_output("verified.cube.json").unwrap();
        let worker_cube = serde_json::to_vec(&doc).unwrap();
        fs::write(&cube_path, &worker_cube).unwrap();
        worker["cubeSha256"] = json!(sha256_hex(&worker_cube));
        worker["cube"] = json!({
            "name": "verified.cube.json", "sha256": sha256_hex(&worker_cube),
            "source_sha256": sha256_hex(&wav), "covers_s": seconds
        });
        fs::write(&manifest_path, serde_json::to_vec(&worker).unwrap()).unwrap();
        let resident = save_worker_synthesized(&worker).unwrap();
        assert!(resident["cubeJsonUrl"].is_string());
        assert!(list_overlays().iter().any(|clip| {
            clip["uid"] == resident["uid"] && clip["wavUrl"] == resident["wavUrl"]
                && clip["cubeJsonUrl"] == resident["cubeJsonUrl"]
        }));
        let frames = 12_u32;
        let seconds = f64::from(frames) / f64::from(sample_rate);
        wav[4..8].copy_from_slice(&(36 + frames * 4).to_le_bytes());
        wav[20..22].copy_from_slice(&3_u16.to_le_bytes());
        wav[28..32].copy_from_slice(&(sample_rate * 4).to_le_bytes());
        wav[32..34].copy_from_slice(&4_u16.to_le_bytes());
        wav[34..36].copy_from_slice(&32_u16.to_le_bytes());
        wav[40..44].copy_from_slice(&(frames * 4).to_le_bytes());
        wav.truncate(44);
        wav.extend_from_slice(&0.25_f32.to_le_bytes().repeat(frames as usize));
        fs::write(&wav_path, &wav).unwrap();
        doc["full_grid"]["samples"] = json!(frames);
        for key in ["duration_s", "cube_covers_s", "bin_seconds"] {
            doc[key] = json!(seconds);
        }
        doc["source_sha256"] = json!(sha256_hex(&wav));
        let cube = serde_json::to_vec(&doc).unwrap();
        fs::write(&cube_path, &cube).unwrap();
        let receipt = json!({
            "synthesizedSpeech": true, "engine": "kokoro_onnx", "wav": "verified.wav",
            "manifest": "verified.json", "sha256": sha256_hex(&wav), "samples": frames,
            "sample_rate": sample_rate, "cubeSha256": sha256_hex(&cube)
        });
        let manifest = json!({
            "engine": "kokoro_onnx", "sample_rate": sample_rate, "samples": frames,
            "cube": {
                "name": "verified.cube.json", "sha256": sha256_hex(&cube),
                "source_sha256": sha256_hex(&wav), "covers_s": seconds
            }
        });
        fs::write(work.prepare_output("verified.json").unwrap(), serde_json::to_vec(&manifest).unwrap()).unwrap();
        let saved = save_synthesized(&work, &receipt).unwrap();
        let uid = saved["uid"].as_str().unwrap();
        assert_eq!(saved["saved"], true);
        assert!(saved["wavUrl"]
            .as_str()
            .unwrap()
            .starts_with("/library/generated/gen-"));
        assert!(runtime_assets().iter().any(|asset| {
            asset["uid"] == uid && asset["fields"]["duration_ms"] == 1
        }));
        assert!(list_overlays().iter().any(|clip| {
            clip["uid"] == uid
                && clip["wavSha256"] == receipt["sha256"]
                && clip["wavUrl"] == saved["wavUrl"]
                && clip["cubeJsonUrl"] == saved["cubeJsonUrl"]
                && clip["generated"] == true
        }));
        for (key, bytes) in [("wavUrl", &wav), ("cubeJsonUrl", &cube)] {
            let url = saved[key].as_str().unwrap().strip_prefix("/library/").unwrap();
            assert_eq!(&fs::read(open_library_media(url).unwrap().0).unwrap(), bytes);
        }
        assert_eq!(save_synthesized(&work, &receipt).unwrap()["uid"], uid);
        fs::write(&cube_path, b"{}").unwrap();
        assert!(save_synthesized(&work, &receipt).is_err());
        set_root_override_for_test(None);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn import_pipeline_mints_a_real_cube_with_png() {
        let root = std::env::temp_dir().join(format!("ga-lib-cube-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        set_root_override_for_test(Some(root.clone()));
        let work = std::env::temp_dir().join(format!("ga-lib-cube-work-{}", std::process::id()));
        let _ = fs::remove_dir_all(&work);
        fs::create_dir_all(&work).unwrap();
        let wav_bytes = &crate::fixture::encode_wav(&vec![0.125; 24_000], 24_000)[..];
        let hash = "ab".repeat(32);
        let json_bytes = format!(
            r#"{{"speakers":"unresolved","duration_s":1.0,"provenance":{{"generator":"src/gen_audio/cube_layers.py","generator_sha256":"{hash}","layer_method":"library_r3","params":{{"n_fft":1024,"hop":256}}}}}}"#
        )
        .into_bytes();
        let png_bytes = b"\x89PNG-cube";
        fs::write(work.join("fitted.wav"), wav_bytes).unwrap();
        fs::write(work.join("cube.json"), &json_bytes).unwrap();
        fs::write(work.join("cube.png"), png_bytes).unwrap();
        let wav_sha = sha256_hex(wav_bytes);
        let json_sha = sha256_hex(&json_bytes);
        let png_sha = sha256_hex(png_bytes);
        let wav_fields = json!({"engine": "kokoro_onnx", "sample_rate_hz": 24000, "duration_ms": 1000});
        let wav = asset::mint(
            "audio_clip",
            &wav_fields,
            &[MediaDigest { role: "wav".into(), sha256: wav_sha.clone() }],
            &[],
        )
        .unwrap();
        let cube_fields = json!({
            "source_sha256": wav_sha,
            "sample_rate_hz": 24000,
            "bin_frames": 256,
            "time_bins": 1,
            "freq_bins": 102,
            "duration_ms": 1000,
            "covers_ms": 1000,
            "inv_hdr_ppm": 70211,
            "cube_revision": 3,
            "n_points": 1,
            "generator_sha256": hash,
            "layer_method": "library_r3"
        });
        let cube = asset::mint(
            "cube_ihdr",
            &cube_fields,
            &[
                MediaDigest { role: "cube_json".into(), sha256: json_sha.clone() },
                MediaDigest { role: "cube_png".into(), sha256: png_sha.clone() },
            ],
            &[wav.uid.clone()],
        )
        .unwrap();
        assert!(cube.uid.starts_with("ga:cube_ihdr:"));
        let manifest = json!({
            "agentProfile": {"speakers": [{"persona": "Alice", "voice": "af_heart"}], "segments": []},
            "duration_s": 1.0,
            "engine": "kokoro_onnx",
            "synthesizedSpeech": true,
            "assets": {
                "wav": {"uid": wav.uid, "sha256": wav_sha, "fields": wav_fields, "derived_from": []},
                "cube": {
                    "uid": cube.uid,
                    "sha256": json_sha,
                    "fields": cube_fields,
                    "derived_from": [wav.uid],
                    "media": [
                        {"role": "cube_json", "sha256": json_sha},
                        {"role": "cube_png", "sha256": png_sha}
                    ]
                }
            },
            "files": {"wav": "fitted.wav", "cubeJson": "cube.json", "cubePng": "cube.png"}
        });
        let imported = import_pipeline(&work, &manifest).expect("import");
        let repeated = import_pipeline(&work, &manifest).expect("repeat import");
        assert_eq!(repeated.wav_uid, imported.wav_uid);
        assert!(list_overlays().iter().any(|clip| {
            clip["uid"] == imported.wav_uid && clip["agentProfile"] == manifest["agentProfile"]
                && clip["channels"] == 1
        }));
        fs::write(work.join("fitted.wav"), b"changed recording").unwrap();
        assert!(import_pipeline(&work, &manifest).err().unwrap().contains("WAV changed"));
        let saved = open_library_media(imported.wav_url.strip_prefix("/library/").unwrap()).unwrap().0;
        assert_eq!(fs::read(&saved).unwrap(), wav_bytes);
        fs::write(work.join("fitted.wav"), wav_bytes).unwrap();
        fs::write(work.join("cube.png"), b"different image").unwrap();
        assert!(import_pipeline(&work, &manifest).err().unwrap().contains("Refusing to replace"));
        assert_eq!(fs::read(saved.with_file_name("cube.png")).unwrap(), png_bytes);
        assert!(imported.cube_uid == cube.uid, "import changed the minted cube UID");
        match crate::asset_catalog::resolve(&imported.cube_uid) {
            Ok(crate::asset_catalog::Resolve::Found(asset)) => {
                let roles: Vec<&str> = asset["media"].as_array().unwrap().iter().map(|item| item["role"].as_str().unwrap()).collect();
                assert_eq!(roles, ["cube_json", "cube_png"]);
                assert!(asset["honesty"]["claims"].as_array().unwrap().iter().any(|claim| claim == "library_cube"));
                assert_eq!(asset["provenance"]["layer_method"], "library_r3");
                assert_eq!(asset["provenance"]["generator"], "src/gen_audio/cube_layers.py");
                assert_eq!(asset["provenance"]["generator_sha256"], hash);
                assert_eq!(asset["fields"]["generator_sha256"], hash);
                assert_eq!(asset["fields"]["layer_method"], "library_r3");
                assert_eq!(asset["provenance"]["params"]["n_fft"], 1024);
                assert!(asset["provenance"].get("module").is_none());
            }
            _ => panic!("expected the imported cube to resolve uniquely"),
        }
        set_root_override_for_test(None);
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&work);
    }

}
