//! Personas, TTS voice models, and the library clip catalog.
//!
//! Agent ids here are voice personas. Connector ids (copilot, claude, gpt,
//! gemini) are not personas. Voice ids are TTS / G2P models. Kokoro pack ids
//! such as `af_heart` are references on a persona, not Voice selector values.

use serde::Serialize;
use serde_json::{json, Value};

pub const MAX_AGENTS_PER_TRACK: usize = 8;

pub const SLIDES: &[&str] = &[
    "models",
    "profiles",
    "agentvoice",
    "studio",
    "library",
    "video",
    "spatial",
    "connectors",
    "pipeline",
];

const CONNECTOR_IDS: &[&str] = &[
    "mcp", "acp", "harness", "copilot", "claude", "gpt", "gemini", "local",
];

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Persona {
    pub id: &'static str,
    pub name: &'static str,
    pub tone: &'static str,
    pub purpose: &'static str,
    pub domain: &'static str,
    pub accent: &'static str,
    pub traits: &'static str,
    pub refs: &'static [&'static str],
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceModel {
    pub id: &'static str,
    pub label: &'static str,
    pub waveform: bool,
    pub synth_adapter: bool,
    pub unavailable: bool,
    pub note: &'static str,
    /// Set when this app has no adapter for the model but a library clip was
    /// rendered with it elsewhere: availability `offline_only` with this reason
    /// (the VibeVoice honesty contract). Only models Generate can produce
    /// (`synth_adapter`) have status ok.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offline_reason: Option<&'static str>,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryClipMeta {
    pub id: &'static str,
    pub title: &'static str,
    pub engine_id: &'static str,
    pub status: &'static str,
    pub synthesized_speech: bool,
    pub wav_url: Option<&'static str>,
    pub cube_json_url: Option<&'static str>,
    pub sidecar_url: Option<&'static str>,
    pub summary: &'static str,
}

const PERSONAS: &[Persona] = &[
    Persona {
        id: "anton",
        name: "Anton",
        tone: "measured",
        purpose: "Host a Gen-Audio briefing",
        domain: "Desktop app and SDK layout",
        accent: "General American",
        traits: "Low-mid pitch, even pace, short pauses. Not a connector model.",
        refs: &["persona:anton", "voice-blend:persona-anton"],
    },
    Persona {
        id: "alice",
        name: "Alice",
        tone: "warm",
        purpose: "Walk through a labeled example",
        domain: "SDK onboarding",
        accent: "General American",
        traits: "Persona Alice is the agent name. Kokoro pack id af_heart is a reference on this profile, not the Voice selector.",
        refs: &["kokoro-pack:af_heart", "persona:alice"],
    },
    Persona {
        id: "khortana",
        name: "Khortana",
        tone: "bright",
        purpose: "Offer a contrasting take",
        domain: "Product critique",
        accent: "General American",
        traits: "Higher placement and a quicker glide. Not a TTS model id.",
        refs: &["persona:khortana", "voice-blend:persona-khortana"],
    },
    Persona {
        id: "rocky",
        name: "Rocky",
        tone: "gravel",
        purpose: "Short reactions between turns",
        domain: "Studio banter",
        accent: "General American",
        traits: "Low pitch and a narrow band. Not a TTS model id.",
        refs: &["persona:rocky", "voice-blend:persona-rocky"],
    },
    Persona {
        id: "optimus",
        name: "Optimus Timelarp",
        tone: "assertive",
        purpose: "Gate and harden product stamps",
        domain: "Product / A-E stamps",
        accent: "General American",
        traits: "Decisive, honest, screenshot-proof. AP-7 hard kill. Not a TTS model id.",
        refs: &[
            "persona:optimus",
            "voice-blend:persona-optimus",
            "tts:kokoro_onnx",
            "cube:library_cube_explainer",
            "clip:lib-cube-explainer",
        ],
    },
    Persona {
        id: "max",
        name: "Max",
        tone: "upbeat",
        purpose: "Bring fun and momentum to a conversation",
        domain: "Energetic hosting and studio banter",
        accent: "General American",
        traits: "Playful male Kokoro blend of am_puck and am_fenrir. The reference sample uses energetic pacing; not emotion-conditioned acting.",
        refs: &["persona:max", "voice-blend:persona-max"],
    },
    Persona {
        id: "chach",
        name: "Chach",
        tone: "articulate",
        purpose: "Explain ideas with polished, clear delivery",
        domain: "Presentations and thoughtful conversation",
        accent: "General American",
        traits: "Well-spoken female Kokoro blend of af_bella and af_heart, with measured pacing and clear punctuation.",
        refs: &["persona:chach", "voice-blend:persona-chach"],
    },
    Persona {
        id: "frank",
        name: "Frank",
        tone: "plain",
        purpose: "Second chair on a briefing",
        domain: "Multi-speaker scripts",
        accent: "British English",
        traits: "Clear British stock casting, deliberately contrasting with Optimus Timelarp's resonant American blend. Not an original-speaker recording.",
        refs: &["kokoro-pack:bm_fable", "locale:en-gb", "persona:frank"],
    },
    Persona {
        id: "nova",
        name: "Nova",
        tone: "clear",
        purpose: "Read a status line",
        domain: "Readiness and health",
        accent: "General American",
        traits: "Mid pitch, little glide. Not a connector.",
        refs: &["persona:nova", "voice-blend:persona-nova"],
    },
    Persona {
        id: "ivo",
        name: "Ivo",
        tone: "dry",
        purpose: "Name what is stubbed",
        domain: "Engine honesty",
        accent: "General American",
        traits: "Flat delivery. Magpie, VibeVoice, and Pocket stay unavailable when this persona is selected.",
        refs: &["persona:ivo", "voice-blend:persona-ivo"],
    },
    Persona {
        id: "sable",
        name: "Sable",
        tone: "soft",
        purpose: "Close a segment",
        domain: "Clip outros",
        accent: "General American",
        traits: "Softer high end. Does not imply a video track.",
        refs: &["persona:sable", "voice-blend:persona-sable"],
    },
    Persona {
        id: "darbot_devbox1",
        name: "darbot_devbox1",
        tone: "calm",
        purpose: "Speak for its Darbot node",
        domain: "Darbot fleet",
        accent: "General American",
        traits: "Fleet node agent. Speaks the voices/agents/darbot_devbox1.json Kokoro blend through Misaki. Not a connector.",
        refs: &["persona:darbot_devbox1", "voice-blend:darbot_devbox1"],
    },
    Persona {
        id: "darbot_devbox2",
        name: "darbot-devbox2",
        tone: "bright",
        purpose: "Speak for its Darbot node",
        domain: "Darbot fleet",
        accent: "General American",
        traits: "Fleet node agent. Speaks the voices/agents/darbot-devbox2.json Kokoro blend through Misaki. Not a connector.",
        refs: &["persona:darbot_devbox2", "voice-blend:darbot-devbox2"],
    },
    Persona {
        id: "devbox3_agentworkshop_hub",
        name: "devbox3-agentworkshop-hub",
        tone: "workshop",
        purpose: "Speak for its Darbot node",
        domain: "Darbot fleet",
        accent: "General American",
        traits: "Fleet node agent. Speaks the voices/agents/devbox3-agentworkshop-hub.json Kokoro blend through Misaki. Not a connector.",
        refs: &["persona:devbox3_agentworkshop_hub", "voice-blend:devbox3-agentworkshop-hub"],
    },
    Persona {
        id: "devbox4_poweragent",
        name: "devbox4-poweragent",
        tone: "calm",
        purpose: "Speak for its Darbot node",
        domain: "Darbot fleet",
        accent: "General American",
        traits: "Fleet node agent. Speaks the voices/agents/devbox4-poweragent.json Kokoro blend through Misaki. Not a connector.",
        refs: &["persona:devbox4_poweragent", "voice-blend:devbox4-poweragent"],
    },
    Persona {
        id: "darbotlm",
        name: "darbotlm",
        tone: "balanced",
        purpose: "Speak for its Darbot node",
        domain: "Darbot fleet",
        accent: "General American",
        traits: "Fleet node agent. Speaks the voices/agents/darbotlm.json Kokoro blend through Misaki. Not a connector.",
        refs: &["persona:darbotlm", "voice-blend:darbotlm"],
    },
    Persona {
        id: "darbotlabs",
        name: "darbotlabs",
        tone: "warm",
        purpose: "Speak for its Darbot node",
        domain: "Darbot fleet",
        accent: "General American",
        traits: "Fleet node agent. Speaks the voices/agents/darbotlabs.json Kokoro blend through Misaki. Not a connector.",
        refs: &["persona:darbotlabs", "voice-blend:darbotlabs"],
    },
];

const VOICE_MODELS: &[VoiceModel] = &[
    VoiceModel {
        id: "kokoro_onnx",
        label: "kokoro-onnx",
        waveform: true,
        synth_adapter: true,
        unavailable: false,
        note: "DarbotLM kokoro-onnx 0.6.1 with timed, streaming, continuous, Misaki, and explicit-provider support. Weights stay local.",
        offline_reason: None,
    },
    VoiceModel {
        id: "kokoro_dayour",
        label: "DarbotLM/kokoro",
        waveform: true,
        synth_adapter: true,
        unavailable: false,
        note: "Python 3.15.2 Kokoro 0.9.4 path with shared KModel, Misaki G2P, and local or opt-in HF weights.",
        offline_reason: None,
    },
    VoiceModel {
        id: "misaki",
        label: "misaki (G2P, not a waveform)",
        waveform: false,
        synth_adapter: false,
        unavailable: false,
        note: "Grapheme-to-phoneme for Kokoro. It does not emit a waveform by itself.",
        offline_reason: Some("G2P only, used by Kokoro; no in-app waveform adapter"),
    },
    VoiceModel {
        id: "vibevoice_realtime",
        label: "VibeVoice Realtime 0.5B",
        waveform: true,
        synth_adapter: true,
        unavailable: false,
        note: "Uses the configured DLM Speech worker. Alice and Frank select stock presets.",
        offline_reason: None,
    },
    VoiceModel {
        id: "vibevoice",
        label: "VibeVoice 1.5B",
        waveform: true,
        synth_adapter: true,
        unavailable: false,
        note: "Alice uses the local 1.5B CPU adapter and a synthetic reference.",
        offline_reason: None,
    },
    VoiceModel {
        id: "magpie",
        label: "Magpie",
        waveform: true,
        synth_adapter: true,
        unavailable: false,
        note: "Aria uses NeMo Speech with Magpie and NanoCodec.",
        offline_reason: None,
    },
    VoiceModel {
        id: "pocket_tts",
        label: "Pocket TTS",
        waveform: true,
        synth_adapter: true,
        unavailable: false,
        note: "Alba uses the local Pocket TTS runtime and voice embedding.",
        offline_reason: None,
    },
];

const LIBRARY: &[LibraryClipMeta] = &[
    LibraryClipMeta {
        id: "lib-cube-explainer",
        title: "Cube explainer",
        engine_id: "kokoro_onnx",
        status: "ok",
        synthesized_speech: true,
        wav_url: Some("/library/library_cube_explainer_kokoro_onnx.wav"),
        cube_json_url: Some("/library/library_cube_explainer_kokoro_onnx_cube3d.json"),
        sidecar_url: Some("/library/library_cube_explainer_kokoro_onnx.synth.json"),
        summary: "Catalog says this clip is a real kokoro-onnx explainer of spectrogram cubes. This process does not open the WAV.",
    },
    LibraryClipMeta {
        id: "lib-kokoro-onnx",
        title: "kokoro-onnx",
        engine_id: "kokoro_onnx",
        status: "ok",
        synthesized_speech: true,
        wav_url: Some("/library/library_kokoro_onnx.wav"),
        cube_json_url: Some("/library/library_kokoro_onnx_cube3d.json"),
        sidecar_url: Some("/library/library_kokoro_onnx.synth.json"),
        summary: "Catalog says this clip is a real kokoro-onnx briefing. This process does not open the WAV.",
    },
    LibraryClipMeta {
        id: "lib-kokoro",
        title: "dayour/kokoro",
        engine_id: "kokoro_dayour",
        status: "ok",
        synthesized_speech: true,
        wav_url: Some("/library/library_kokoro.wav"),
        cube_json_url: Some("/library/library_kokoro_cube3d.json"),
        sidecar_url: None,
        summary: "Catalog says this clip is a real historical dayour/kokoro briefing rendered outside this app. A current in-app Kokoro adapter exists, but this process does not rerender or open the WAV.",
    },
    LibraryClipMeta {
        id: "lib-misaki-kokoro",
        title: "misaki→kokoro",
        engine_id: "misaki_kokoro",
        status: "ok",
        synthesized_speech: true,
        wav_url: Some("/library/genaid_full_misaki_kokoro.wav"),
        cube_json_url: Some("/library/library_genaid_full_misaki_kokoro_cube3d.json"),
        sidecar_url: None,
        summary: "Catalog says this clip is a real misaki→kokoro WAV rendered offline (dayour/misaki G2P + dayour/kokoro torch, outside this app), with an Inverse-HDR cube. This process does not open the WAV.",
    },
    LibraryClipMeta {
        id: "lib-bitdot-braille-vibevoice",
        title: "Bitdot braille (VibeVoice-1.5B)",
        engine_id: "vibevoice",
        status: "ok",
        synthesized_speech: true,
        wav_url: Some("/library/bitdot_braille_vibevoice.wav"),
        cube_json_url: Some("/library/library_bitdot_braille_vibevoice_cube3d.json"),
        sidecar_url: Some("/library/bitdot_braille_vibevoice.synth.json"),
        summary: "Catalog says this clip is a real VibeVoice-1.5B podcast (Alice, Frank) rendered offline, with an Inverse-HDR cube. This app has no VibeVoice adapter; it only plays the WAV.",
    },
    LibraryClipMeta {
        id: "lib-magpie",
        title: "Magpie",
        engine_id: "magpie",
        status: "ok",
        synthesized_speech: true,
        wav_url: Some("/library/library_magpie.wav"),
        cube_json_url: Some("/library/library_magpie_cube3d.json"),
        sidecar_url: None,
        summary: "Magpie via NeMo Speech and NanoCodec, using Aria. Eight measured layers from this recording.",
    },
    LibraryClipMeta {
        id: "lib-vibevoice",
        title: "VibeVoice",
        engine_id: "vibevoice",
        status: "ok",
        synthesized_speech: true,
        wav_url: Some("/library/library_vibevoice.wav"),
        cube_json_url: Some("/library/library_vibevoice_cube3d.json"),
        sidecar_url: None,
        summary: "VibeVoice 1.5B using the synthesized Alice reference. Eight measured layers from this recording.",
    },
    LibraryClipMeta {
        id: "lib-pocket",
        title: "Pocket TTS",
        engine_id: "pocket_tts",
        status: "ok",
        synthesized_speech: true,
        wav_url: Some("/library/library_pocket_tts.wav"),
        cube_json_url: Some("/library/library_pocket_tts_cube3d.json"),
        sidecar_url: None,
        summary: "Pocket TTS using the Alba preset. Eight measured layers from this recording.",
    },
];

pub fn personas() -> &'static [Persona] {
    PERSONAS
}

pub fn persona(id: &str) -> Option<&'static Persona> {
    PERSONAS.iter().find(|item| item.id == id)
}

pub fn voice_models() -> &'static [VoiceModel] {
    VOICE_MODELS
}

pub fn voice_model(id: &str) -> Option<&'static VoiceModel> {
    VOICE_MODELS.iter().find(|item| item.id == id)
}

pub fn library_clips() -> &'static [LibraryClipMeta] {
    LIBRARY
}

pub fn library_clip(id: &str) -> Option<&'static LibraryClipMeta> {
    LIBRARY.iter().find(|item| item.id == id)
}

pub fn is_connector_id(id: &str) -> bool {
    CONNECTOR_IDS.contains(&id)
}

pub fn voice_profile_value(id: &str) -> Option<Value> {
    let person = persona(id)?;
    let voice = voice_models().iter().find(|item| item.id == "kokoro_onnx");
    let voice_label = voice.map(|item| item.label).unwrap_or("kokoro-onnx");
    // Persona config only (H): no spectrogram, no cube hook, no audio claim.
    // Its honest link is voiceModel; that engine's own clips and cubes link from there.
    Some(json!({
        "agentName": person.name,
        "personaId": person.id,
        "voiceModel": "kokoro_onnx",
        "voiceLabel": voice_label,
        "tone": person.tone,
        "purpose": person.purpose,
        "domain": person.domain,
        "accent": person.accent,
        "traits": person.traits,
        "refs": person.refs,
        "spectrogram2d": "none",
        "spectrogram3d": "none",
        "notPodcast": true,
        "synthesizedSpeech": false,
        "disclaimer": format!(
            "Persona config for {} on voice model {}. No audio of this persona yet; not a podcast render.",
            person.name, voice_label
        )
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn misaki_kokoro_clip_is_real_with_cube() {
        let clip = library_clip("lib-misaki-kokoro").expect("misaki clip");
        assert_eq!(clip.status, "ok");
        assert!(clip.synthesized_speech);
        assert_eq!(clip.wav_url, Some("/library/genaid_full_misaki_kokoro.wav"));
        assert_eq!(
            clip.cube_json_url,
            Some("/library/library_genaid_full_misaki_kokoro_cube3d.json")
        );
    }

    #[test]
    fn profiles_are_persona_config_without_spectrogram_or_cube() {
        for person in personas() {
            let profile = voice_profile_value(person.id).expect("profile");
            assert!(profile.get("cubeJsonUrl").is_none(), "{}", person.id);
            assert_eq!(profile["spectrogram2d"], "none", "{}", person.id);
            assert_eq!(profile["spectrogram3d"], "none", "{}", person.id);
            assert!(
                profile["disclaimer"]
                    .as_str()
                    .unwrap_or_default()
                    .contains("No audio of this persona yet"),
                "{}",
                person.id
            );
        }
    }

}
