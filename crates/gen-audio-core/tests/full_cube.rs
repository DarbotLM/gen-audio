use gen_audio_core::library_store::{import_generated, list_overlays, verify_full_cube};
use serde_json::{json, Value};
use std::{fs, path::PathBuf};

#[test]
fn full_vibevoice_grid_requires_all_layers_and_last_frame() {
    let library = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../apps/desktop/public/library");
    let wav = fs::read(library.join("library_vibevoice.wav")).unwrap();
    let digest = gen_audio_core::asset::sha256_hex(&wav);
    let cube: Value = serde_json::from_slice(
        &fs::read(library.join("library_vibevoice_cube3d.json")).unwrap(),
    ).unwrap();
    let verify = |doc: &Value| verify_full_cube(doc, &digest, 24000, 214400);
    verify(&cube).unwrap();
    for (key, bad) in [("cube_covers_s", json!(8.928)), ("source_sha256", json!("bad")),
                       ("layers", json!({})), ("points_preview", json!([]))] {
        let mut edited = cube.clone();
        edited[key] = bad;
        assert!(verify(&edited).is_err(), "accepted {key}");
    }
    let mut corrupt = cube.clone();
    corrupt["full_grid"]["data"] = json!("AA==");
    assert!(verify(&corrupt).is_err());
}

#[test]
#[ignore = "Set GA_PIPELINE_TEST_DIR to an output folder containing manifest.json"]
fn import_real_pipeline_into_isolated_library() {
    let work = PathBuf::from(std::env::var_os("GA_PIPELINE_TEST_DIR").unwrap());
    let manifest: Value = serde_json::from_slice(&fs::read(work.join("manifest.json")).unwrap()).unwrap();
    let dest = PathBuf::from(std::env::var_os("GEN_AUDIO_LIBRARY").unwrap());
    assert!(!dest.exists(), "test needs a new isolated directory");
    let mut missing = manifest.clone();
    missing["files"]["cubeJson"] = Value::Null;
    assert!(import_generated(&work, &missing).is_err());
    assert!(!dest.exists());
    let result = import_generated(&work, &manifest).expect("generated clip");
    assert!(result.clip_in_src);
    assert!(dest.join("catalog.json").is_file());
    let clips = list_overlays();
    assert_eq!(clips.len(), 1);
    assert_eq!(clips[0]["uid"], result.wav_uid);
    assert_eq!(clips[0]["channels"], 1);
}
