/** Agent personas vs TTS voice models. Connector ids are not agents. */

export const MAX_AGENTS = 8;
export const SAMPLED_PERSONA_IDS = [
  "anton", "alice", "khortana", "rocky", "optimus", "max", "chach",
  "frank", "nova", "ivo", "sable", "darbot_devbox1", "darbot_devbox2",
  "devbox3_agentworkshop_hub", "devbox4_poweragent", "darbotlm", "darbotlabs",
] as const;

export interface Persona {
  id: string;
  name: string;
  tone: string;
  purpose: string;
  domain: string;
  accent: string;
  traits: string;
  refs: string[];
  f0: number;
  formants: number[];
}

export interface VoiceModel {
  id: string;
  label: string;
  waveform: boolean;
  synthAdapter: boolean;
  unavailable: boolean;
  /** No in-app adapter; library clips were rendered elsewhere (availability offline_only). */
  offlineReason?: string;
  note: string;
}

export const PERSONAS: Persona[] = [
  {
    id: "anton",
    name: "Anton",
    tone: "measured",
    purpose: "Host a Darbot WinGEN briefing",
    domain: "Desktop app and SDK layout",
    accent: "General American",
    traits: "Low-mid pitch, even pace, short pauses. Not a connector model.",
    refs: ["persona:anton", "voice-blend:persona-anton"],
    f0: 102,
    formants: [500, 1400, 2400],
  },
  {
    id: "alice",
    name: "Alice",
    tone: "warm",
    purpose: "Walk through a labeled example",
    domain: "SDK onboarding",
    accent: "General American",
    traits: "Persona Alice is the agent name. Kokoro pack id af_heart is a reference on this profile, not the Voice selector.",
    refs: ["kokoro-pack:af_heart", "persona:alice"],
    f0: 196,
    formants: [730, 2050, 2970],
  },
  {
    id: "khortana",
    name: "Khortana",
    tone: "bright",
    purpose: "Offer a contrasting take",
    domain: "Product critique",
    accent: "General American",
    traits: "Higher placement and a quicker glide. Not a TTS model id.",
    refs: ["persona:khortana", "voice-blend:persona-khortana"],
    f0: 220,
    formants: [800, 2200, 3100],
  },
  {
    id: "rocky",
    name: "Rocky",
    tone: "gravel",
    purpose: "Short reactions between turns",
    domain: "Studio banter",
    accent: "General American",
    traits: "Low pitch and a narrow band. Not a TTS model id.",
    refs: ["persona:rocky", "voice-blend:persona-rocky"],
    f0: 90,
    formants: [450, 1100, 2200],
  },
  {
    id: "optimus",
    name: "Optimus Timelarp",
    tone: "assertive",
    purpose: "Gate and harden product stamps",
    domain: "Product / A-E stamps",
    accent: "General American",
    traits: "Decisive, honest, screenshot-proof. AP-7 hard kill. Not a TTS model id.",
    refs: ["persona:optimus", "voice-blend:persona-optimus", "tts:kokoro_onnx", "cube:library_cube_explainer", "clip:lib-cube-explainer"],
    f0: 118,
    formants: [520, 1400, 2550],
  },
  {
    id: "max",
    name: "Max",
    tone: "upbeat",
    purpose: "Bring fun and momentum to a conversation",
    domain: "Energetic hosting and studio banter",
    accent: "General American",
    traits: "Playful male Kokoro blend of am_puck and am_fenrir. The reference sample uses energetic pacing; not emotion-conditioned acting.",
    refs: ["persona:max", "voice-blend:persona-max"],
    f0: 111,
    formants: [270, 1770, 2672],
  },
  {
    id: "chach",
    name: "Chach",
    tone: "articulate",
    purpose: "Explain ideas with polished, clear delivery",
    domain: "Presentations and thoughtful conversation",
    accent: "General American",
    traits: "Well-spoken female Kokoro blend of af_bella and af_heart, with measured pacing and clear punctuation.",
    refs: ["persona:chach", "voice-blend:persona-chach"],
    f0: 205,
    formants: [328, 1008, 2309],
  },
  {
    id: "frank",
    name: "Frank",
    tone: "plain",
    purpose: "Second chair on a briefing",
    domain: "Multi-speaker scripts",
    accent: "British English",
    traits: "Clear British stock casting, deliberately contrasting with Optimus Timelarp's resonant American blend. Not an original-speaker recording.",
    refs: ["kokoro-pack:bm_fable", "locale:en-gb", "persona:frank"],
    f0: 108,
    formants: [480, 1160, 2390],
  },
  {
    id: "nova",
    name: "Nova",
    tone: "clear",
    purpose: "Read a status line",
    domain: "Readiness and health",
    accent: "General American",
    traits: "Mid pitch, little glide. Not a connector.",
    refs: ["persona:nova", "voice-blend:persona-nova"],
    f0: 165,
    formants: [650, 1750, 2750],
  },
  {
    id: "ivo",
    name: "Ivo",
    tone: "dry",
    purpose: "Name what is stubbed",
    domain: "Engine honesty",
    accent: "General American",
    traits: "Flat delivery. Magpie, VibeVoice, and Pocket stay unavailable when this persona is selected.",
    refs: ["persona:ivo", "voice-blend:persona-ivo"],
    f0: 128,
    formants: [540, 1500, 2500],
  },
  {
    id: "sable",
    name: "Sable",
    tone: "soft",
    purpose: "Close a segment",
    domain: "Clip outros",
    accent: "General American",
    traits: "Softer high end. Does not imply a video track.",
    refs: ["persona:sable", "voice-blend:persona-sable"],
    f0: 185,
    formants: [700, 1900, 2900],
  },
  {
    id: "darbot_devbox1",
    name: "darbot_devbox1",
    tone: "calm",
    purpose: "Speak for its Darbot node",
    domain: "Darbot fleet",
    accent: "General American",
    traits: "Fleet node agent. Speaks the voices/agents/darbot_devbox1.json Kokoro blend through Misaki. Not a connector.",
    refs: ["persona:darbot_devbox1", "voice-blend:darbot_devbox1"],
    f0: 120,
    formants: [620, 1550, 2550],
  },
  {
    id: "darbot_devbox2",
    name: "darbot-devbox2",
    tone: "bright",
    purpose: "Speak for its Darbot node",
    domain: "Darbot fleet",
    accent: "General American",
    traits: "Fleet node agent. Speaks the voices/agents/darbot-devbox2.json Kokoro blend through Misaki. Not a connector.",
    refs: ["persona:darbot_devbox2", "voice-blend:darbot-devbox2"],
    f0: 215,
    formants: [760, 2150, 3050],
  },
  {
    id: "devbox3_agentworkshop_hub",
    name: "devbox3-agentworkshop-hub",
    tone: "workshop",
    purpose: "Speak for its Darbot node",
    domain: "Darbot fleet",
    accent: "General American",
    traits: "Fleet node agent. Speaks the voices/agents/devbox3-agentworkshop-hub.json Kokoro blend through Misaki. Not a connector.",
    refs: ["persona:devbox3_agentworkshop_hub", "voice-blend:devbox3-agentworkshop-hub"],
    f0: 128,
    formants: [640, 1600, 2600],
  },
  {
    id: "devbox4_poweragent",
    name: "devbox4-poweragent",
    tone: "calm",
    purpose: "Speak for its Darbot node",
    domain: "Darbot fleet",
    accent: "General American",
    traits: "Fleet node agent. Speaks the voices/agents/devbox4-poweragent.json Kokoro blend through Misaki. Not a connector.",
    refs: ["persona:devbox4_poweragent", "voice-blend:devbox4-poweragent"],
    f0: 112,
    formants: [600, 1500, 2500],
  },
  {
    id: "darbotlm",
    name: "darbotlm",
    tone: "balanced",
    purpose: "Speak for its Darbot node",
    domain: "Darbot fleet",
    accent: "General American",
    traits: "Fleet node agent. Speaks the voices/agents/darbotlm.json Kokoro blend through Misaki. Not a connector.",
    refs: ["persona:darbotlm", "voice-blend:darbotlm"],
    f0: 160,
    formants: [680, 1800, 2750],
  },
  {
    id: "darbotlabs",
    name: "darbotlabs",
    tone: "warm",
    purpose: "Speak for its Darbot node",
    domain: "Darbot fleet",
    accent: "General American",
    traits: "Fleet node agent. Speaks the voices/agents/darbotlabs.json Kokoro blend through Misaki. Not a connector.",
    refs: ["persona:darbotlabs", "voice-blend:darbotlabs"],
    f0: 205,
    formants: [740, 2050, 2980],
  },
];


export const VOICE_MODELS: VoiceModel[] = [
  {
    id: "kokoro_onnx",
    label: "kokoro-onnx",
    waveform: true,
    synthAdapter: true,
    unavailable: false,
    note: "DarbotLM kokoro-onnx 0.6.1 with timed, streaming, continuous, Misaki, and explicit-provider support. Weights stay local.",
  },
  {
    id: "kokoro_dayour",
    label: "DarbotLM/kokoro",
    waveform: true,
    synthAdapter: true,
    unavailable: false,
    note: "Python 3.15.2 Kokoro 0.9.4 path with shared KModel, Misaki G2P, and local or opt-in HF weights.",
  },
  {
    id: "misaki",
    label: "misaki (G2P, not a waveform)",
    waveform: false,
    synthAdapter: false,
    unavailable: false,
    note: "Grapheme-to-phoneme for Kokoro. It does not emit a waveform by itself.",
    offlineReason: "G2P only, used by Kokoro; no in-app waveform adapter",
  },
  {
    id: "vibevoice_realtime",
    label: "VibeVoice Realtime 0.5B",
    waveform: true,
    synthAdapter: true,
    unavailable: false,
    note: "Uses the configured DLM Speech worker. Alice and Frank select stock presets.",
  },
  {
    id: "vibevoice",
    label: "VibeVoice (unavailable)",
    waveform: true,
    synthAdapter: false,
    unavailable: true,
    note: "No adapter and no verified synth in this app.",
  },
  {
    id: "magpie",
    label: "Magpie (unavailable)",
    waveform: true,
    synthAdapter: false,
    unavailable: true,
    note: "GGUF may exist on a machine; magpie-tts.cpp is not built here. No fake audio.",
  },
  {
    id: "pocket_tts",
    label: "Pocket TTS (unavailable)",
    waveform: true,
    synthAdapter: false,
    unavailable: true,
    note: "pocket_tts is not installed in this app. No teaser audio is reused.",
  },
];

export const SLIDE_IDS = ["models", "profiles", "studio", "library", "video", "spatial", "connectors", "pipeline"] as const;

export function personaById(id: string): Persona | undefined {
  return PERSONAS.find((item) => item.id === id);
}

export function voiceById(id: string): VoiceModel | undefined {
  return VOICE_MODELS.find((item) => item.id === id);
}
