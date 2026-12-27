//! Asset object model v1: golden vectors, schema parity and the library catalog.

use std::path::Path;

use gen_audio_core::asset::{
    glyph_from_uid, is_dev_fixture, mint, normalize_nfc, validate_envelope, validate_set,
    MediaDigest,
};
use gen_audio_core::asset_migrate::verify_cube_lock;
use serde_json::{json, Map, Value};

const VECTORS: &str = include_str!("../../../schemas/asset-object/vectors/v1.json");
const FIXTURES: &str = include_str!("../../../schemas/asset-object/vectors/fixtures_v1.json");
const SCHEMA: &str = include_str!("../../../schemas/asset-object.schema.json");
const CARD_SCHEMA: &str = include_str!("../../../schemas/card-viewport.schema.json");
const PROFILE_SCHEMA: &str = include_str!("../../../schemas/voice_profile.schema.json");
const ASSETS: &str = include_str!("../../../apps/desktop/public/library/assets.json");
const VIEWPORT: &str = include_str!("../../../schemas/examples/viewport.example.json");
const RELEASE_VIEWPORT: &str = include_str!("../../../schemas/examples/viewport.release.json");
const DEV_ASSETS: &str = include_str!("../../../schemas/asset-object/fixtures/assets.dev.json");
const MEDIA_LOCK: &str = include_str!("../../../schemas/asset-object/media.lock.json");

fn json(text: &str) -> Value {
    serde_json::from_str(text).expect("json")
}

fn code<T>(result: Result<T, gen_audio_core::asset::AssetError>) -> Value {
    match result {
        Ok(_) => Value::Null,
        Err(error) => Value::String(error.code.into()),
    }
}

fn validator() -> jsonschema::Validator {
    let card = json(CARD_SCHEMA);
    let profile = json(PROFILE_SCHEMA);
    let card_id = card["$id"].as_str().unwrap().to_owned();
    let profile_id = profile["$id"].as_str().unwrap().to_owned();
    let registry = jsonschema::Registry::new()
        .add(card_id, card)
        .expect("card schema registers")
        .add(profile_id, profile)
        .expect("profile schema registers")
        .prepare()
        .expect("registry prepares");
    jsonschema::options()
        .with_draft(jsonschema::Draft::Draft202012)
        .with_registry(&registry)
        .build(&json(SCHEMA))
        .expect("asset-object.schema.json compiles")
}

#[test]
fn mint_vectors_match() {
    let doc = json(VECTORS);
    for vector in doc["mint"].as_array().unwrap() {
        let name = vector["name"].as_str().unwrap();
        let mut fields = json(vector["fields_json"].as_str().unwrap());
        if vector["normalize_nfc"] == true {
            fields = normalize_nfc(&fields);
        }
        let media: Vec<MediaDigest> = vector["media"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| MediaDigest {
                role: m["role"].as_str().unwrap().into(),
                sha256: m["sha256"].as_str().unwrap().into(),
            })
            .collect();
        let src: Vec<String> = vector["src"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s.as_str().unwrap().into())
            .collect();
        let minted = mint(vector["kind"].as_str().unwrap(), &fields, &media, &src)
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        let expect = &vector["expect"];
        assert_eq!(minted.canonical, expect["canonical"], "{name} canonical");
        assert_eq!(
            minted.preimage_hex, expect["preimage_hex"],
            "{name} preimage"
        );
        assert_eq!(minted.digest_hex, expect["digest_hex"], "{name} digest");
        assert_eq!(minted.uid, expect["uid"], "{name} uid");
        assert_eq!(minted.glyph, expect["glyph"], "{name} glyph");
        assert_eq!(
            glyph_from_uid(&minted.uid).unwrap(),
            minted.glyph,
            "{name} glyph from uid text"
        );
        assert!(
            minted.preimage_hex.starts_with("67612d61737365742d763100"),
            "{name} domain tag ga-asset-v1\\0"
        );
    }
    let uid = |name: &str| {
        doc["mint"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["name"] == name)
            .unwrap()["expect"]["uid"]
            .clone()
    };
    assert_eq!(uid("nfc_cafe"), uid("nfd_cafe_normalized_at_ingest"));
    assert_eq!(uid("nfc_cafe"), uid("key_order_shuffle"));
    assert_ne!(uid("media_a"), uid("media_b_changes_uid"));
}

#[test]
fn envelope_vectors_match_validator_and_schema() {
    let schema = validator();
    for vector in json(VECTORS)["envelopes"].as_array().unwrap() {
        let name = vector["name"].as_str().unwrap();
        assert_eq!(
            code(validate_envelope(&vector["envelope"])),
            vector["error"],
            "{name} validator"
        );
        assert_eq!(
            schema.is_valid(&vector["envelope"]),
            vector["schema_valid"] == true,
            "{name} jsonschema"
        );
    }
}

#[test]
fn library_catalog_is_valid_and_pinned() {
    let catalog = json(ASSETS);
    let assets = catalog["assets"].as_array().unwrap().clone();
    validate_set(&assets).expect("assets.json is a valid set");
    let schema = validator();
    for asset in &assets {
        let errors: Vec<String> = schema
            .iter_errors(asset)
            .map(|error| format!("{error} at {}", error.instance_path()))
            .collect();
        assert!(
            errors.is_empty(),
            "{} fails the schema: {errors:?}",
            asset["uid"]
        );
        assert_eq!(
            glyph_from_uid(asset["uid"].as_str().unwrap()).unwrap(),
            asset["display"]["glyph"]
        );
    }
    let cube = assets.iter().find(|a| a["provenance"].get("decimator").is_some()).unwrap();
    for (pointer, invalid) in [
        ("/provenance/decimator_sha256", json!("invalid")),
        ("/body/json_url", json!("/library/../cube.json")),
        ("/src", Value::Null),
        ("/status", json!("unknown")),
        ("/display/summary", json!("x".repeat(401))),
    ] {
        let mut asset = cube.clone();
        *asset.pointer_mut(pointer).unwrap() = invalid;
        assert!(!schema.is_valid(&asset), "{pointer}");
        assert!(validate_envelope(&asset).is_err(), "{pointer}");
    }
    let fixtures = json(FIXTURES);
    let mut union = catalog["legacy_index"].as_object().unwrap().clone();
    union.extend(
        json(DEV_ASSETS)["legacy_index"]
            .as_object()
            .unwrap()
            .clone(),
    );
    assert_eq!(
        Value::Object(union),
        fixtures["legacy_index"],
        "fixtures_v1.json is stale; rerun build_assets"
    );
    let index = fixtures["legacy_index"].as_object().unwrap();
    for card in json(VIEWPORT)["cards"].as_array().unwrap() {
        let id = card["id"].as_str().unwrap();
        assert_eq!(card["uid"], index[&format!("card:{id}")], "card {id} uid");
    }
}

#[test]
fn release_catalog_and_deck_leave_out_dev_fixtures() {
    let release = json(ASSETS)["assets"].as_array().unwrap().clone();
    assert!(
        release.iter().all(|asset| !is_dev_fixture(asset)),
        "release assets.json carries a dev fixture"
    );
    let dev = json(DEV_ASSETS)["assets"].as_array().unwrap().clone();
    assert!(!dev.is_empty() && dev.iter().all(is_dev_fixture));
    let mut dev_cards: Vec<String> = dev
        .iter()
        .filter_map(|asset| {
            asset
                .pointer("/fields/card_id")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect();
    dev_cards.sort_unstable();
    assert_eq!(
        dev_cards,
        [
            "bench-ref",
            "cast-sample",
            "cube-fixture",
            "serve-gateway",
            "serve-node",
            "spec-fixture"
        ]
    );
    // Dev + release is the full migrated set and is valid as one set.
    let mut all = release.clone();
    all.extend(dev);
    validate_set(&all).expect("release + dev is a valid set");
    let example = json(VIEWPORT);
    let shipped = json(RELEASE_VIEWPORT);
    let expected: Vec<Value> = example["cards"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|card| !dev_cards.iter().any(|id| card["id"] == id.as_str()))
        .cloned()
        .collect();
    assert_eq!(
        shipped["cards"],
        Value::Array(expected),
        "viewport.release.json is stale; rerun build_assets"
    );
    for key in ["version", "title", "columns"] {
        assert_eq!(shipped[key], example[key]);
    }
}

/// Every cube file (JSON + PNG) the library manifest names, the clip's cube
/// and each cube.compare[] cube, with its on-disk facts; `edit` may rewrite
/// one file's bytes first (a hand edit).
fn cube_file_facts(edit: impl Fn(&str, Vec<u8>) -> Vec<u8>) -> Map<String, Value> {
    let library = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/desktop/public/library");
    let manifest: Value = json(&std::fs::read_to_string(library.join("manifest.json")).unwrap());
    let mut facts = Map::new();
    for clip in manifest["clips"].as_array().unwrap() {
        let mut cube_blocks = vec![clip["cube"].clone()];
        cube_blocks.extend(
            clip["cube"]["compare"]
                .as_array()
                .cloned()
                .unwrap_or_default(),
        );
        for block in &cube_blocks {
            for key in ["jsonUrl", "pngUrl"] {
                if let Some(path) = block[key]
                    .as_str()
                    .and_then(|url| url.strip_prefix("/library/"))
                {
                    let bytes = edit(path, std::fs::read(library.join(path)).unwrap());
                    facts.insert(path.into(), serde_json::json!({"sha256": gen_audio_core::asset::sha256_hex(&bytes), "bytes": bytes.len()}));
                }
            }
        }
    }
    facts
}

/// -FromLock verifies the cube bytes: the WAV-backed regen pins every cube
/// file it made in media.lock.json "cubes", byte for byte.
#[test]
fn media_lock_pins_every_cube_file_byte_for_byte() {
    let locked = json(MEDIA_LOCK)["cubes"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    let actual = cube_file_facts(|_, bytes| bytes);
    assert_eq!(
        actual.len(),
        (8 + 2) * 2,
        "(8 library + 2 pipeline_r2 compare) cubes x (JSON, PNG)"
    );
    assert_eq!(verify_cube_lock(&locked, &actual), Ok(()));
}

fn speaker(idx: u64) -> Value {
    json!({"idx": idx, "persona": format!("Persona {idx}"), "voice": "af_heart", "engine": "kokoro_onnx"})
}

#[test]
fn speech_facts_reject_nine_speakers_overlap_and_overrun() {
    let catalog = json(ASSETS);
    let assets = catalog["assets"].as_array().unwrap();
    let clip = assets
        .iter()
        .find(|asset| asset["kind"] == "audio_clip")
        .unwrap();
    assert_eq!(clip["body"]["speakers"], "unresolved");
    validate_envelope(clip).expect("library clip with unresolved speakers");

    let mut nine = clip.clone();
    nine["body"]["speakers"] = Value::Array((0..9).map(speaker).collect());
    nine["body"]["segments"] = json!([]);
    assert_eq!(code(validate_envelope(&nine)), "too_many_speakers");

    let mut overlap = clip.clone();
    overlap["body"]["speakers"] = json!([speaker(0), speaker(1)]);
    overlap["body"]["segments"] = json!([
        {"speaker_idx": 0, "start_s": 0.0, "end_s": 1.0},
        {"speaker_idx": 1, "start_s": 0.5, "end_s": 1.5}
    ]);
    assert_eq!(code(validate_envelope(&overlap)), "segments_overlap");

    let mut unsorted = clip.clone();
    unsorted["body"]["speakers"] = json!([speaker(0), speaker(1)]);
    unsorted["body"]["segments"] = json!([
        {"speaker_idx": 1, "start_s": 2.0, "end_s": 3.0},
        {"speaker_idx": 0, "start_s": 0.0, "end_s": 1.0}
    ]);
    assert_eq!(code(validate_envelope(&unsorted)), "segments_unsorted");

    let mut past = clip.clone();
    past["body"]["speakers"] = json!([speaker(0)]);
    past["body"]["segments"] = json!([{"speaker_idx": 0, "start_s": 0.0, "end_s": 1.0e6}]);
    assert_eq!(code(validate_envelope(&past)), "segment_exceeds_duration");

    let mut guessed = clip.clone();
    guessed["body"]["segments"] = json!([{"speaker_idx": 0, "start_s": 0.0, "end_s": 1.0}]);
    assert_eq!(code(validate_envelope(&guessed)), "speakers_unresolved");

    let mut touching = clip.clone();
    touching["body"]["speakers"] = json!([speaker(0), speaker(1)]);
    touching["body"]["segments"] = json!([
        {"speaker_idx": 0, "start_s": 0.0, "end_s": 1.0},
        {"speaker_idx": 1, "start_s": 1.0, "end_s": 2.0}
    ]);
    validate_envelope(&touching).expect("touching segments fit the clip");

    let cube = assets
        .iter()
        .find(|asset| asset["legacy_id"] == "lib-kokoro.cube")
        .expect("primary Kokoro cube in the release catalog");
    assert_eq!(cube["kind"], "cube_ihdr");
    assert_eq!(cube["body"]["speakers"], "unresolved");
    let time_bins = cube["fields"]["time_bins"].as_u64().unwrap() as usize;
    let mut short = cube.clone();
    short["body"]["speakers"] = json!([speaker(0)]);
    short["body"]["segments"] = json!([]);
    short["body"]["speaker_idx"] = Value::Array(vec![json!(255); time_bins - 1]);
    assert_eq!(code(validate_envelope(&short)), "bad_speaker_idx");
    short["body"]["speaker_idx"] = Value::Array(vec![json!(255); time_bins]);
    validate_envelope(&short).expect("silence bins match time_bins");

    let schema = validator();
    assert!(!schema.is_valid(&nine), "schema allows a ninth speaker");
    assert!(
        schema.is_valid(&touching),
        "schema rejects a 2-speaker clip"
    );
}
