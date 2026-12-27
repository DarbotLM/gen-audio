import { ACOUSTIC_LAYERS } from "./acoustic-layers";
import { personaById, SAMPLED_PERSONA_IDS } from "./catalog";
import { loadLibraryAudio, renderClipTracks } from "./clip-tracks";
import { createTileCube, renderTileCube } from "./tile-cube";
import { backTransport } from "./agentvoice";
import { measureVoice } from "./voice-dsp";
import { decodeVoice } from "./voice-audio";
import { copyUidButton, flipGlyph, flipGlyphLabel, glyphMark } from "./glyph";
import type { LibraryCatalog, ModelCubes } from "./library-assets";
import { emptyStrip } from "./livestrip";
import { getClipAudio, registerPlayer, renderTransport, syncFloater } from "./playback";
import { renderVoiceEditor, synthesize } from "./voice-editor";
import { SnapAnimator, WheelGesture, stepIndex, type SlideKey } from "./snap";
import type { ViewportCard, ViewportDocument } from "./validate";

const EMPTY_COPY = "No cards in this viewport.";
let pluginSpeech = Promise.resolve();

export type SlideSchema = {
  id: string;
  title: string;
  blurb: string;
  columns: number;
  cardIds: string[];
  layer: string;
  /** Catalog-driven slide: AgentVoice tiles fill `[data-agentvoice-slot]` once /library/agentvoice/assets.json loads. */
  slot?: "agentvoice" | "audio";
};

/** Viewport tab (data-layer) -> slide id. "clips" is the pre-rename tab id, kept for old callers. */
export const wikiSections: Record<string, [title: string, heading: string, summary: string, first: string, second: string, third: string, icon: string]> = {
  models: ["Agent Voice Models", "Choose a voice model",
    "Each model has its own voice options and runtime requirements. Some models include recorded examples.",
    "Check the model’s status and choose an available model in the sidepane.",
    "Flip the model tile and select Cube to find its recordings.",
    "Play an available recording to hear the voice and explore its eight audio layers.",
    "M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4"],
  profiles: ["Voice tools", "Shape a voice",
    "A voice profile pairs a persona with a recorded sample. Compare the same passage as you adjust the sound.",
    "Choose a persona and play its original recording.",
    "Adjust the equalizer and listen to the same phrase again.",
    "Save a variation or export a WAV when the balance sounds right.",
    "M5 3v5m0 4v9M12 3v11m0 4v3M19 3v3m0 4v11M2 10h6m1 6h6m1-8h6"],
  agentvoice: ["AgentVoice", "Trace a speaker",
    "Each speaker has a voice card. The audition and source audio have separate timelines.",
    "Play the audition and follow the spectrogram.",
    "Expand Source recording + analysis to check for an original WAV or a reconstructed preview.",
    "Flip the tile and inspect the cube alongside the speaker’s appearances.",
    "M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0ZM5 10v1a7 7 0 0 0 14 0v-1m-7 8v4m-4 0h8"],
  library: ["Audio", "Read a recording",
    "The spectrogram shows frequencies from low to high. Time moves from left to right, and brighter regions show stronger energy.",
    "Play a clip or select a point on its timeline.",
    "For clips with captions, the colored stamps mark the start of each caption card.",
    "Flip the tile to inspect the same recording in the cube.",
    "M3 4h18v16H3ZM6 10v4m3-7v10m3-9v8m3-10v12m3-8v4"],
  "audio-agentvoice": ["Audio · AgentVoice", "Compare speaker recordings",
    "These tiles group speaker recordings inside Audio. The playback clock belongs to the recording selected on each tile.",
    "Choose a speaker and listen for a distinctive phrase.",
    "Seek to the phrase on the playback bar and compare the spectrogram.",
    "Flip the tile to inspect the signal. With a matching transcript, toggle Words to show or hide text.",
    "M3 7h10M3 12h7M3 17h10m2-8 6 3-6 3Z"],
  video: ["Video", "Follow the playback slice",
    "The selected recording drives the video layers. The moving slice locates the current moment inside the cube.",
    "Choose a recording and move the playback bar to a phrase.",
    "Switch between head-on, top-down and rotated views to examine its shape.",
    "For recordings with a matching transcript, compare caption cards and 3D words or turn text off.",
    "M3 5h12v14H3Zm12 5 6-4v12l-6-4Z"],
  spatial: ["Cube", "Explore eight layers",
    "The cube maps time, frequency and layer depth. The background and floor show the same recording as a two-dimensional spectrogram.",
    "Choose From start or From end to look along the time axis.",
    "Drag to rotate, use the wheel to zoom, or choose Exploded to separate the layers.",
    "Use Layers to adjust the mix. Read the current time slice above the timeline.",
    "M12 2 22 7v10l-10 5-10-5V7Zm0 20V12L2 7m10 5 10-5M2 12l10 5 10-5"],
  studio: ["Studio", "Work from one clock",
    "The clip catalog, captions and visual layers share a playback position. Each widget has its own detail view.",
    "Select a recording in the clip catalog.",
    "If the recording has a matching transcript, select a caption to jump to it and follow the highlighted words.",
    "Flip a widget for its details and schema. Use the dock control to move the widget rail.",
    "M2 4h20v16H2Zm6 0v16m8-16v16M8 14h8M2 9h6m8 1h6"],
  connectors: ["Plugins", "Run a tool or pipeline",
    "A plugin card shows connection status and plays its spoken explanation. Regenerate the recording when its status changes.",
    "Choose Details & tools to check configuration and availability.",
    "Choose Tools to inspect the input schema and run a single operation.",
    "Pipeline runs up to 16 calls in order and stops at the first failure. Review each result before retrying.",
    "M8 3v5m8-5v5M5 8h14v3a7 7 0 0 1-14 0Zm7 10v4"],
  pipeline: ["Pipeline", "Check readiness",
    "Check the local MCP connection and audio service before running a pipeline.",
    "On the MCP tile, choose Details & tools to check the connection.",
    "Open Pipeline, run the steps and review each result for errors.",
    "After successful direct synthesis, open Studio and select Saved to play the recording.",
    "M3 3h6v6H3Zm12 12h6v6h-6ZM9 6h6a3 3 0 0 1 0 6H9a3 3 0 0 0 0 6h6"],
  more: ["More", "Inspect additional tiles",
    "This AgentCard collects the remaining items in the current workspace.",
    "Choose a tile to see its current state.",
    "Use its glyph to inspect the available faces.",
    "Return to the front to continue working with the tile.",
    "M3 3h7v7H3Zm11 0h7v7h-7ZM3 14h7v7H3Zm14 0v7m-3-3.5h7"],
};

export const LAYER_SLIDES: Record<string, string> = {
  models: "models",
  profiles: "profiles",
  agentvoice: "agentvoice",
  audio: "library",
  clips: "library",
  video: "video",
  connectors: "connectors",
  cube: "spatial",
  studio: "studio",
};

export function slideForLayer(layer: string | undefined): string {
  return layer ? LAYER_SLIDES[layer] ?? "" : "";
}

/** Slide id -> the tab that owns it (both Audio slides light the Audio tab). */
export function layerForSlide(slideId: string | undefined): string {
  if (slideId === "profiles") return "profiles";
  if (slideId === "library" || slideId === "audio-agentvoice") return "audio";
  if (slideId === "agentvoice") return "agentvoice";
  if (slideId === "models") return "models";
  if (slideId === "video") return "video";
  if (slideId === "connectors") return "connectors";
  if (slideId === "spatial") return "cube";
  if (slideId === "studio") return "studio";
  return "";
}

export interface CardFace {
  id: string;
  name: string;
}

const CLIP_FACES: readonly CardFace[] = [
  { id: "clip", name: "Clip" },
  { id: "cube", name: "Cube" },
  { id: "layers", name: "Layers" },
  { id: "spectrogram", name: "Spectrogram" },
  { id: "relations", name: "Relations" },
];
const MODEL_FACES: readonly CardFace[] = [
  { id: "model", name: "Model" },
  { id: "cubes", name: "Cubes" },
  { id: "relations", name: "Relations" },
];
const PROFILE_FACES: readonly CardFace[] = [
  { id: "profile", name: "Profile" },
  { id: "persona", name: "Persona" },
  { id: "relations", name: "Relations" },
];

const MODEL_FACE_IDS: Record<string, readonly string[]> = {
  kokoro_onnx: ["model", "cubes", "relations"],
  kokoro_dayour: ["model", "cubes", "relations"],
  vibevoice: ["model", "cubes", "relations"],
  misaki: ["model", "relations"],
  magpie: ["model", "cubes", "relations"],
  pocket_tts: ["model", "cubes", "relations"],
};

/** Provisional faces from the card document. viewport_get replaces these with reducer-owned values. */
export function facesForCard(card: ViewportCard): CardFace[] {
  if (card.kind === "LibraryClip") {
    const ids = card.body.synthesizedSpeech === true && typeof card.body.wavUrl === "string"
      ? CLIP_FACES.map((face) => face.id)
      : ["clip", "relations"];
    return ids.map((id) => CLIP_FACES.find((face) => face.id === id) as CardFace);
  }
  if (card.kind === "EngineStatus") {
    const engineId = String(card.body.engineId ?? "");
    const ids = MODEL_FACE_IDS[engineId] ?? ["model"];
    return ids.map((id) => MODEL_FACES.find((face) => face.id === id) as CardFace);
  }
  if (card.kind === "ConnectorStatus") return [{ id: "connector", name: "Front" }, { id: "details", name: "Details" }, { id: "tools", name: "Tools" }, { id: "pipeline", name: "Pipeline" }];
  if (card.kind === "VoiceProfile") return PROFILE_FACES.map((face) => ({ ...face }));
  return [
    { id: "summary", name: "Summary" },
    { id: "details", name: "Details" },
  ];
}

/** Snap slides. Layers group voice models, clips, and video previews. */
export const SLIDE_SCHEMAS: SlideSchema[] = [
  {
    id: "models",
    title: "Agent Voice Models",
    blurb: "Inspect each model’s status and audition its recorded outputs.",
    columns: 3,
    layer: "models",
    cardIds: ["engine-kokoro", "engine-kokoro-dayour", "engine-misaki", "engine-vibevoice", "engine-magpie", "engine-pocket"],
  },
  {
    id: "profiles",
    title: "Agent Voice Profiles",
    blurb: "Flip a tile to explore a voice’s tone, accent and references.",
    columns: 3,
    layer: "profiles",
    cardIds: SAMPLED_PERSONA_IDS.map(id => `profile-${id}`),
  },
  {
    id: "agentvoice",
    title: "AgentVoice",
    blurb: "Flip a speaker tile to explore the inverse-HDR cube and episode appearances.",
    columns: 3,
    layer: "agentvoice",
    cardIds: [],
    slot: "agentvoice",
  },
  {
    id: "library",
    title: "Audio",
    blurb: "Play a clip to follow its spectrogram. The next AgentCard features AgentVoice recordings.",
    columns: 3,
    layer: "audio",
    cardIds: [
      "lib-cube-explainer",
      "lib-kokoro-onnx",
      "lib-kokoro",
      "lib-misaki-kokoro",
      "lib-bitdot-braille-vibevoice",
      "lib-magpie",
      "lib-vibevoice",
      "lib-pocket",
    ],
  },
  {
    id: "audio-agentvoice",
    title: "Audio · AgentVoice",
    blurb: "Listen to each voice and explore its spectrogram and cube.",
    columns: 3,
    layer: "audio",
    cardIds: [],
    slot: "audio",
  },
  {
    id: "connectors",
    title: "Plugins",
    blurb: "LLM and agent integration status",
    columns: 3,
    layer: "connectors",
    cardIds: [
      "conn-acp",
      "conn-harness",
      "conn-copilot",
      "conn-claude",
      "conn-gpt",
      "conn-gemini",
    ],
  },
  {
    id: "pipeline",
    title: "Pipeline / Ready",
    blurb: "Check MCP and audio service status before generating a recording.",
    columns: 3,
    layer: "pipeline",
    cardIds: ["conn-mcp"],
  },
];

export function showRejected(board: HTMLElement, empty: HTMLElement, error: string): void {
  board.replaceChildren();
  board.hidden = true;
  empty.hidden = false;
  empty.textContent = `Viewport rejected: ${error}`;
  syncSlideChrome(0, 0);
}

export interface RenderOptions {
  onFlip?: (tileId: string) => void;
}

export function renderBoard(
  board: HTMLElement,
  empty: HTMLElement,
  document: ViewportDocument,
  options: RenderOptions = {},
): void {
  board.replaceChildren();
  empty.hidden = document.cards.length > 0;
  board.hidden = document.cards.length === 0;
  if (document.cards.length === 0) {
    empty.textContent = EMPTY_COPY;
    syncSlideChrome(0, 0);
    return;
  }

  const byId = new Map(document.cards.map((card) => [card.id, card]));
  const slides = SLIDE_SCHEMAS.map((schema) => {
    const cards = schema.cardIds.map((id) => byId.get(id)).filter((c): c is ViewportCard => Boolean(c));
    return { schema, cards };
  }).filter((slide) => slide.cards.length > 0 || Boolean(slide.schema.slot));

  // Any leftover cards not claimed by a schema land on a catch-all slide.
  const claimed = new Set(slides.flatMap((s) => s.cards.map((c) => c.id)));
  const leftovers = document.cards.filter((c) => !claimed.has(c.id));
  if (leftovers.length > 0) {
    slides.push({
      schema: {
        id: "more",
        title: "More",
        blurb: "Additional cards from the viewport document",
        columns: document.columns ?? 3,
        layer: "more",
        cardIds: leftovers.map((c) => c.id),
      },
      cards: leftovers,
    });
  }

  const utilityIndex = Math.min(5, slides.length);
  let globalIndex = 0;
  slides.forEach((slide, index) => {
    if (index === utilityIndex) appendUtilitySlides(board, utilityIndex);
    const slideIndex = index < utilityIndex ? index : index + 3;
    const section = window.document.createElement("section");
    section.className = "slide";
    section.dataset.slide = slide.schema.id;
    section.dataset.layer = slide.schema.layer;
    section.dataset.slideIndex = String(slideIndex);
    section.style.setProperty("--cols", String(slide.schema.columns));
    section.setAttribute("aria-label", `AgentCard ${slideIndex + 1}: ${slide.schema.title}`);

    const banner = window.document.createElement("div");
    banner.className = "slide-banner";
    const heading = window.document.createElement("h3");
    heading.textContent = slide.schema.title;
    const blurb = window.document.createElement("p");
    blurb.textContent = slide.schema.blurb;
    banner.append(heading, blurb);
    section.append(banner);

    slide.cards.forEach((card) => {
      const article = window.document.createElement("article");
      article.className = "card livetile";
      article.tabIndex = globalIndex === 0 ? 0 : -1;
      article.dataset.id = card.id;
      article.dataset.kind = card.kind;
      article.dataset.slideIndex = String(slideIndex);
      if (card.kind === "LibraryClip") {
        article.classList.add("library-tile");
        article.dataset.engineId = String(card.body.engineId ?? "");
        if (card.body.synthesizedSpeech === true) article.dataset.hasWav = "1";
        article.dataset.wavUrl = typeof card.body.wavUrl === "string" ? card.body.wavUrl : "";
        article.dataset.cubeJson = typeof card.body.cubeJsonUrl === "string" ? card.body.cubeJsonUrl : "";
        article.dataset.sidecarUrl = typeof card.body.sidecarUrl === "string" ? card.body.sidecarUrl : "";
        article.dataset.faceName = card.title;
        article.dataset.semanticName = typeof card.body.semanticName === "string" ? card.body.semanticName : "";
      }
      if (card.kind === "VoiceProfile") {
        article.classList.add("profile-tile");
        article.dataset.personaId = String(card.body.personaId ?? "");
        article.dataset.voiceModel = String(card.body.voiceModel ?? "");
      }
      if (card.kind === "EngineStatus") {
        article.classList.add("engine-source");
        article.dataset.engineId = String(card.body.engineId ?? card.id);
        article.dataset.engineTitle = card.title;
      }
      const span = Math.min(card.span ?? 1, slide.schema.columns);
      if (span > 1) article.dataset.span = String(span);
      article.setAttribute("aria-label", `${card.kind}: ${card.title}`);

      mountFaces(article, card, () => {
        article.querySelectorAll(":scope > .profile-status").forEach((node) => node.remove());
        options.onFlip?.(card.id);
      });
      section.append(article);
      globalIndex += 1;
    });

    if (slide.schema.slot) {
      const slot = window.document.createElement("div");
      slot.className = "agentvoice-slot";
      slot.dataset.agentvoiceSlot = slide.schema.slot;
      const waiting = window.document.createElement("p");
      waiting.className = "av-empty";
      waiting.textContent = "Loading the AgentVoice catalog\u2026";
      slot.append(waiting);
      section.append(slot);
    }

    if (slide.schema.id === "pipeline" && !slide.cards.some((card) => card.kind === "Cube3D")) {
      const note = window.document.createElement("p");
      note.className = "pipeline-empty";
      note.dataset.honesty = "empty";
      note.textContent = "no pipeline output yet";
      section.append(note);
    }

    board.append(section);
  });

  if (utilityIndex === slides.length) appendUtilitySlides(board, utilityIndex);
  const total = slides.length + 3;
  buildSlideDots(total);
  syncSlideChrome(0, total);
  board.scrollTop = 0;
}

function mountFaces(article: HTMLElement, card: ViewportCard, onFlip: () => void): void {
  const flip = document.createElement("div");
  flip.className = "flip";
  const faces = facesForCard(card);
  flip.append(...faces.map((face, index) => cardFace(card, face, index)));
  const audio = flip.querySelector<HTMLAudioElement>(".front .transport audio");
  const panel = flip.querySelector<HTMLElement>('.profile-back, [data-face-id="details"] .plugin-control');
  if (audio && panel) {
    const cube = createTileCube({ url: null, audio: () => audio, interactive: true, measuredEQ: true });
    panel.prepend(cube.root, backTransport(audio, card.title, 0));
  }
  if (audio && card.kind === "LibraryClip") {
    for (const cube of flip.querySelectorAll(".back .library-bitcube"))
      cube.after(backTransport(audio, card.title, Number(card.body.duration_s) || 0));
  }
  article.append(flip);
  const glyph = flipGlyph(card.uid, onFlip);
  if (glyph) article.append(glyph);
  setArticleFaceState(article, {
    face_index: 0, face_count: faces.length,
    ids: faces.map(face => face.id), names: faces.map(face => faceLabel(card, face)),
  });
}

/** Runtime clips have asset identities but no card in the initial viewport. */
export function mountSavedClip(article: HTMLElement, card: ViewportCard): void {
  article.replaceChildren();
  article.dataset.saved = "true";
  article.dataset.faceName = card.title;
  article.setAttribute("aria-label", "Saved recording: " + card.title);
  mountFaces(article, card, () => {
    const next = (Number(article.dataset.faceIndex) + 1) % Number(article.dataset.faceCount);
    setArticleFaceState(article, { face_index: next });
  });
}

function cardFace(card: ViewportCard, definition: CardFace, index: number): HTMLElement {
  const face = index === 0 ? frontFace(card) : detailFace(card, definition);
  face.dataset.faceId = definition.id;
  face.classList.toggle("front", index === 0);
  face.classList.toggle("back", index > 0);
  markFace(face, index !== 0);
  return face;
}

function frontFace(card: ViewportCard): HTMLElement {
  const face = window.document.createElement("div");
  face.className = "face";
  const row = window.document.createElement("div");
  row.className = "live-row";
  const kind = window.document.createElement("div");
  kind.className = "kind";
  kind.textContent = card.kind;
  const live = window.document.createElement("span");
  live.className = "live-mark";
  live.textContent = liveLabel(card);
  row.append(kind, live);
  const title = window.document.createElement("h2");
  title.textContent = card.title;
  if (card.kind === "SpectrogramPanel") title.classList.add("spec-title");
  if (card.kind !== "LibraryClip" && card.kind !== "ConnectorStatus") face.append(row);
  face.append(title, bodyFor(card, card.kind, card.body));
  return face;
}

function liveLabel(card: ViewportCard): string {
  if (card.kind === "Cube3D") {
    if (card.body.datasetBound === "library" || card.body.source === "library-clip") return "Library";
    return "Unbound";
  }
  if (card.kind === "SpectrogramPanel") return "Panel";
  if (card.kind === "PodcastCast") return "Cast";
  if (card.kind === "BenchmarkCompare") return card.body.measuredHere === true ? "Measured" : "Unmeasured";
  if (card.kind === "EngineStatus") {
    const status = String(card.body.status ?? "");
    if (status === "implemented") return "Engine";
    return status || "Status";
  }
  if (card.kind === "ConnectorStatus") {
    return card.body.mode === "live" || card.body.mode === "local" ? "Probed" : String(card.body.mode ?? "Status");
  }
  if (card.kind === "ServeHealth") {
    if (card.body.probed !== true) return "Unprobed";
    return card.body.ok === true ? "Up" : "Down";
  }
  if (card.kind === "LibraryClip") {
    if (card.body.synthesizedSpeech === true) return "WAV";
    return String(card.body.status ?? "Status");
  }
  if (card.kind === "VoiceProfile") return "Profile";
  return "Tile";
}

let requestFace: ((tileId: string, faceId: string) => void) | null = null;
/** main.ts routes tab selections through ui_flip so the Rust reducer owns the face. */
export function setFaceRequester(request: (tileId: string, faceId: string) => void): void { requestFace = request; }

function faceLabel(card: ViewportCard, face: CardFace): string {
  return card.kind === "LibraryClip" && face.id === "relations" ? "Tags" : face.name;
}

/** Back-face tabs for a clip: Tags first, then the technical faces. */
function clipDetailTabs(card: ViewportCard, current: string): HTMLElement {
  const tabs = window.document.createElement("div");
  tabs.className = "back-tabs";
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", card.title + " details");
  const details = facesForCard(card).slice(card.kind === "ConnectorStatus" ? 0 : 1)
    .sort((a, b) => Number(b.id === "relations") - Number(a.id === "relations"));
  details.forEach((face, index) => {
    const tab = button(faceLabel(card, face));
    tab.dataset.faceTarget = face.id;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", String(face.id === current));
    tab.tabIndex = face.id === current ? 0 : -1;
    tab.addEventListener("click", (event) => {
      event.stopPropagation();
      const article = tab.closest<HTMLElement>(".card");
      if (!article) return;
      setArticleFaceState(article, { face_id: face.id });
      article.querySelector<HTMLButtonElement>(`.face[data-face-id="${face.id}"] [data-face-target="${face.id}"]`)?.focus({ preventScroll: true });
      if (face.id === "connector") article.querySelector<HTMLButtonElement>("[data-plugin-open]")?.focus({preventScroll:true});
      if (!article.dataset.saved) requestFace?.(card.id, face.id);
    });
    tab.addEventListener("keydown", (event) => {
      const next = event.key === "ArrowRight" ? index + 1 : event.key === "ArrowLeft" ? index - 1
        : event.key === "Home" ? 0 : event.key === "End" ? details.length - 1 : null;
      if (next === null) return;
      event.preventDefault();
      event.stopPropagation();
      (tabs.children[(next + details.length) % details.length] as HTMLButtonElement).click();
    });
    tabs.append(tab);
  });
  return tabs;
}

/** Status, semantic name and technical facts moved off the compact clip front. */
function clipFacts(card: ViewportCard): HTMLElement {
  const body = card.body;
  const wrap = window.document.createElement("div");
  wrap.className = "clip-facts";
  const speech = body.synthesizedSpeech === true;
  wrap.append(pill(liveLabel(card), !speech));
  const semantic = paragraph(typeof body.semanticName === "string" && body.semanticName ? body.semanticName : String(body.summary ?? ""));
  semantic.className = "summary semantic-name";
  wrap.append(semantic);
  if (speech) {
    const recording = paragraph([
      body.engineId,
      typeof body.duration_s === "number" && body.duration_s.toFixed(3) + " s",
      typeof body.sample_rate === "number" && body.sample_rate.toLocaleString() + " Hz",
      body.channels === 1 ? "Mono" : body.channels === 2 ? "Stereo" : body.channels && body.channels + " channels",
      typeof body.wavBytes === "number" && (body.wavBytes / 1048576).toFixed(2) + " MiB",
      typeof body.savedAt === "number" && new Date(body.savedAt).toLocaleString(),
    ].filter(Boolean).join(" · "));
    recording.dataset.recording = "";
    wrap.append(recording);
  }
  if (typeof body.inv_hdr === "number") wrap.append(paragraph("Original inv-HDR " + body.inv_hdr.toFixed(3)));
  return wrap;
}

function detailFace(card: ViewportCard, definition: CardFace): HTMLElement {
  const face = window.document.createElement("div");
  face.className = "face";
  const kind = window.document.createElement("div");
  kind.className = "kind";
  kind.textContent = faceLabel(card, definition);
  const title = window.document.createElement("h2");
  title.textContent = card.title;
  face.append(kind, title);
  if (card.kind === "LibraryClip" || card.kind === "ConnectorStatus") face.append(clipDetailTabs(card, definition.id));
  if (card.kind === "LibraryClip" && definition.id === "relations") face.append(clipFacts(card));
  if (card.kind === "ConnectorStatus") {
    const id = String(card.body.connectorId);
    const pipeline = definition.id === "pipeline";
    const group = document.createElement("div");
    group.className = "plugin-control";
    face.append(group);
    const health = { name: "connector_health", arguments: { id } };
    const vendor = ["claude", "gpt", "gemini", "copilot"].includes(id);
    const primary = vendor ? "draft_plan" : id === "harness" ? "harness_plan" : id === "acp" ? "viewport_get" : "list_engines";
    const request = { topic: "Audio signals", agents: ["alice", "frank"], durationMinutes: 1, style: "explainer" };
    const add = button("Add step"), remove = button("Remove last");
    const summary = document.createElement("output");
    const run = button(pipeline ? "Run pipeline" : definition.id === "tools" ? "Run tool" : "Check configuration");
    const result = document.createElement("pre");
    result.setAttribute("aria-label", "ACP response");
    result.tabIndex = 0;
    const args = document.createElement("textarea");
    args.spellcheck = false;
    const tools = document.createElement("select");
    tools.setAttribute("aria-label", "MCP tool");
    const spec = document.createElement("details");
    const label = document.createElement("summary");
    label.textContent = "Input schema";
    const schema = document.createElement("pre");
    spec.append(label, schema);
    if (definition.id === "details") {
      group.append(paragraph(String(card.body.detail)), paragraph("Connector · " + id + " · " + String(card.body.mode)),
        paragraph(vendor ? "Preview a draft locally in Tools. Sending it requires a reviewed prompt and explicit confirmation." :
          id === "harness" ? "Check the script and its speaker assignments before synthesis." :
          id === "acp" ? "Inspect the viewport or run a sequence of tools in one ACP session." :
          "Inspect local engines, generate audio and access the MCP tool catalog."));
    } else {
      args.setAttribute("aria-label", pipeline ? "Ordered ACP steps as JSON" : "Tool arguments as JSON");
      args.rows = pipeline ? 6 : 4;
      if (pipeline) {
        args.value = JSON.stringify([health, { name: primary, arguments: vendor ? { connector: id, request } : {} }], null, 2);
        group.append(paragraph("Edit 1–16 steps in order. A failure stops the remaining steps."));
      }
      const description = paragraph("Loading tools…");
      const preset = document.createElement("select");
      preset.setAttribute("aria-label", "Sample engine and voice");
      preset.hidden = true;
      for (const [name, value] of [["Pocket TTS · Alba","pocket_tts/alba"], ["Magpie · Aria","magpie/aria"], ["VibeVoice · Alice","vibevoice/alice"]]) {
        preset.append(new Option(name, value));
      }
      preset.onchange = () => {
        try {
          const sample = JSON.parse(args.value);
          [sample.engine, sample.personaId] = preset.value.split("/");
          sample.output = "sample-" + Date.now() + ".wav";
          args.value = JSON.stringify(sample, null, 2);
        } catch { result.textContent = "Fix the JSON before changing voices."; }
      };
      const actions = document.createElement("div");
      actions.className = "plugin-steps";
      actions.append(add, remove);
      group.append(tools, preset, description, spec);
      if (pipeline) group.append(actions);
      group.append(args);
      add.disabled = remove.disabled = true;
      run.disabled = true;
      void import("@tauri-apps/api/core").then(({ invoke }) =>
        invoke<Array<{name:string; description:string; inputSchema:{required?:string[];properties?:Record<string,{type?:string;default?:unknown;enum?:unknown[]}>}}>>("connector_statuses", {tools:true})
      ).then((defs) => {
        const recommended = [primary, health.name, ...(vendor ? ["script_analyze", "draft_generate", "connector_agent"] :
          id === "harness" ? ["script_analyze", "synth", "improve"] :
          id === "acp" ? ["ui_navigate", "ui_playback", "ui_cube"] : ["synth", "model_status", "library_list"])];
        for (const title of ["Suggested for " + card.title, "All other tools"]) {
          const section = document.createElement("optgroup");
          section.label = title;
          for (const def of defs) {
            if (recommended.includes(def.name) === title.startsWith("Suggested")) section.append(new Option(def.name, def.name));
          }
          if (section.childElementCount) tools.append(section);
        }
        if (defs.some(def => def.name === primary)) tools.value = primary;
        if (!defs.length) throw new Error("No MCP tools were advertised.");
        tools.onchange = () => {
          const def = defs.find((item) => item.name === tools.value);
          preset.hidden = pipeline || tools.value !== "synth";
          preset.selectedIndex = 0;
          description.textContent = def?.description ?? "No tools available";
          schema.textContent = JSON.stringify(def?.inputSchema, null, 2);
          const sample: Record<string, unknown> = {};
          const required = def?.inputSchema.required ?? [];
          for (const key of required) {
            const field = def?.inputSchema.properties?.[key];
            sample[key] = field?.default ?? field?.enum?.[0] ?? (field?.type === "array" ? [] :
              field?.type === "object" ? {} : field?.type === "boolean" ? false : field?.type === "integer" || field?.type === "number" ? 0 : "");
          }
          if (tools.value === "connector_agent" && vendor) sample.id = id;
          if (tools.value === health.name) Object.assign(sample, health.arguments);
          if (tools.value === "synth") Object.assign(sample, { engine: "pocket_tts", personaId: "alba", text: "Welcome to the studio.", output: "sample-" + Date.now() + ".wav" });
          if (tools.value === "draft_plan" || tools.value === "draft_generate") Object.assign(sample, { connector: vendor ? id : "gpt", request });
          if (tools.value === "script_analyze") Object.assign(sample, {scriptText: "Speaker 1: Welcome to the studio.\nSpeaker 2: Let's explore sound.", agents: request.agents});
          if (tools.value === "ui_navigate") sample.slide = "slide:library";
          if (!pipeline && tools.value === "draft_generate" && tools.dataset.review) {
            Object.assign(sample, JSON.parse(tools.dataset.review), { confirmed: false });
          }
          label.textContent = "Input schema · " + (required.length ? required.length + " required" : "optional fields");
          tools.dataset.sample = JSON.stringify(sample);
          if (!pipeline) args.value = JSON.stringify(sample, null, 2);
          run.disabled = add.disabled = remove.disabled = !def;
          run.textContent = pipeline ? "Run pipeline" : tools.value === "draft_generate" ? "Send reviewed prompt" : "Run tool";
          if (!pipeline && !(tools.value === "draft_generate" && tools.dataset.review)) {
            player.pause();
            if (player.src.startsWith("blob:")) URL.revokeObjectURL(player.src);
            player.removeAttribute("src");
            player.hidden = true;
            summary.textContent = result.textContent = "";
          }
        };
        tools.dispatchEvent(new Event("change"));
      }).catch((error) => { description.textContent = String(error); });
    }
    const player = document.createElement("audio");
    player.controls = true;
    player.hidden = true;
    player.style.width = "100%";
    group.append(run, summary, player, result);
    group.onclick = async (event) => {
      if (event.target !== run && event.target !== add && event.target !== remove) return;
      event.stopPropagation();
      if (pipeline && event.target !== run) {
        try {
          const steps = JSON.parse(args.value);
          if (!Array.isArray(steps)) throw new Error("Use a JSON array for the pipeline.");
          if (event.target === add) {
            if (steps.length >= 16) throw new Error("A pipeline accepts up to 16 steps.");
            steps.push({ name: tools.value, arguments: JSON.parse(tools.dataset.sample!) });
          } else steps.pop();
          args.value = JSON.stringify(steps, null, 2);
          args.scrollTop = args.scrollHeight;
          summary.dataset.state = "ready";
          summary.textContent = steps.length + " / 16 steps · Review the arguments before running.";
          result.textContent = "";
        } catch (error) {
          summary.dataset.state = "error";
          summary.textContent = "Could not edit · " + String(error);
        }
        return;
      }
      add.disabled = remove.disabled = true;
      run.disabled = tools.disabled = args.disabled = true;
      group.querySelectorAll("select").forEach((select) => { select.disabled = true; });
      player.pause();
      if (player.src.startsWith("blob:")) URL.revokeObjectURL(player.src);
      player.removeAttribute("src");
      player.hidden = true;
      result.textContent = "";
      summary.dataset.state = "busy";
      summary.textContent = pipeline ? "Running steps in order…" : "Checking request…";
      try {
        const input = pipeline ? JSON.parse(args.value) : definition.id === "tools"
          ? { name: tools.value, arguments: JSON.parse(args.value) } : health;
        const steps = pipeline ? input : [input];
        if (!Array.isArray(steps) || !steps.length || steps.length > 16) throw new Error("Provide a JSON array of 1–16 steps.");
        for (const [index, step] of steps.entries()) {
          const prefix = pipeline ? "Step " + (index + 1) + " · " : "";
          if (!step || typeof step.name !== "string" || !step.name.trim()) throw new Error(prefix + "Enter a tool name.");
          if (pipeline && !Array.from(tools.options).some(option => option.value === step.name)) throw new Error(prefix + "Unknown tool “" + step.name + "”.");
          if (pipeline && step.arguments === undefined) step.arguments = {};
          if (step.arguments === null || typeof step.arguments !== "object" || Array.isArray(step.arguments)) {
            throw new Error(prefix + "Arguments must be a JSON object.");
          }
          if (step.name === "connector_agent" && vendor && step.arguments.id !== id) {
            throw new Error(prefix + "Select the matching plugin before running a live connector agent.");
          }
          if (step.name === "draft_generate" && (step.arguments.confirmed !== true || !/^[a-f0-9]{64}$/.test(step.arguments.promptSha256 ?? ""))) {
            throw new Error(prefix + "Run draft_plan first. Review the prompt and verify its promptSha256, then set confirmed to true to send.");
          }
        }
        if (!pipeline && tools.value === "draft_plan") delete tools.dataset.review;
        const acp = (pipeline ? "/pipeline " : "/tool ") + JSON.stringify(input);
        if (Array.from(acp).length > 8000) throw new Error("The ACP request exceeds 8,000 characters. Shorten the arguments or split the pipeline.");
        const { invoke } = await import("@tauri-apps/api/core");
        const turn = await invoke<{response:{error?:{message:string};result?:{success:boolean;status:string;completedToolCalls:number;failedToolCalls:Array<{error?:string;step?:number;tool?:string}>}};
          events:Array<{params:{update:{sessionUpdate:string; rawOutput?:unknown}}}>}>(
          "connector_statuses", {acp});
        const updates = turn.events.map((note) => note.params.update).filter((u) => u.sessionUpdate === "tool_call_update");
        const report = turn.response.result;
        if (turn.response.error || !report) throw new Error(turn.response.error?.message ?? "No ACP result returned.");
        const failed = report.failedToolCalls?.[0];
        const ok = report.success && !failed && report.completedToolCalls === steps.length;
        if (ok && !pipeline && tools.value === "draft_plan") {
          const plan = updates.at(-1)?.rawOutput as { promptSha256?: string; connector?: string } | undefined;
          if (plan?.connector === input.arguments.connector && /^[a-f0-9]{64}$/.test(plan?.promptSha256 ?? "")) {
            tools.dataset.review = JSON.stringify({ ...input.arguments, promptSha256: plan?.promptSha256 });
          }
        }
        summary.dataset.state = ok ? "ok" : "error";
        summary.textContent = ok ? (pipeline ? "Completed " + steps.length + " steps" : steps[0].name + " completed") :
          "Step " + (failed?.step ?? report.completedToolCalls + 1) + " of " + steps.length + " · " +
          (failed?.tool ?? steps[report.completedToolCalls]?.name ?? "ACP") + " · " + (failed?.error ?? report.status);
        result.textContent = JSON.stringify({ ...report, outputs: updates.map((u, index) => ({
          step: index + 1, tool: steps[index]?.name, result: u.rawOutput ?? u,
        })) }, null, 2);
        for (const step of [...updates].reverse()) {
          const output = step.rawOutput as {wavUrl?:string; synthesizedSpeech?:boolean} | undefined;
          if (output?.synthesizedSpeech && output.wavUrl?.startsWith("/library/voice-samples/")) {
            const blob = await loadLibraryAudio(output.wavUrl);
            if (blob) {
              player.src = URL.createObjectURL(blob);
              player.hidden = false;
            }
            if (!pipeline && tools.value === "synth") {
              const next = JSON.parse(args.value);
              next.output = "sample-" + Date.now() + ".wav";
              args.value = JSON.stringify(next, null, 2);
            }
            break;
          }
        }
      } catch (error) {
        summary.dataset.state = "error";
        summary.textContent = "Could not run · " + (error instanceof Error ? error.message : String(error));
        result.textContent = "";
      } finally {
        run.disabled = tools.disabled = args.disabled = add.disabled = remove.disabled = false;
        group.querySelectorAll("select").forEach((select) => { select.disabled = false; });
        if (face.hidden) return;
        if (result.textContent) result.focus({preventScroll:true});
        else if (definition.id !== "details") args.focus({preventScroll:true});
        group.scrollTop = Math.max(0, run.getBoundingClientRect().top - group.getBoundingClientRect().top + group.scrollTop);
      }
    };
  } else if (card.kind === "EngineStatus" && (definition.id === "cubes" || card.body.engineId === "misaki")) {
    face.append(engineBack(card));
  } else if (card.kind === "VoiceProfile" && definition.id === "persona") {
    face.append(voiceProfileBack(card));
  } else if (card.kind === "LibraryClip" && (definition.id === "cube" || definition.id === "layers")) {
    face.append(renderTileCube(typeof card.body.cubeJsonUrl === "string" ? card.body.cubeJsonUrl : undefined,
      () => { const audio = getClipAudio(card.id); return audio?.dataset.clipId === card.id ? audio : undefined; }, card.id));
  } else if (card.kind === "LibraryClip" && definition.id === "relations" && card.body.saved) {
    const hash = card.body.wavSha256;
    if (typeof hash === "string") face.append(paragraph("SHA-256 " + hash));
  } else if (card.kind === "LibraryClip" && definition.id === "spectrogram") {
    face.append(paragraph("The Clip face's strip follows this tile's audio clock."));
  } else {
    face.append(adaptiveFace(card));
  }
  if (card.kind === "LibraryClip" && definition.id === "relations" && !card.body.saved) face.append(renameBlock(card));
  return face;
}

export interface CardFaceState {
  face_id?: string;
  face_index?: number;
  face_count?: number;
  ids?: string[];
  names?: string[];
  glyph_label?: string;
}

function setArticleFaceState(article: HTMLElement, state: CardFaceState): boolean {
  const priorIds = (article.dataset.faceIds ?? "").split(" ").filter(Boolean);
  const ids = state.ids?.length ? state.ids : priorIds;
  const priorNames = (article.dataset.faceNames ?? "").split("|").filter(Boolean);
  const names = state.names?.length ? state.names : priorNames.length === ids.length
    ? priorNames
    : ids.map((id) => id.slice(0, 1).toUpperCase() + id.slice(1));
  const count = state.face_count ?? ids.length;
  if (count < 1 || ids.length < count) return false;
  let index = Number.isInteger(state.face_index) ? Number(state.face_index) : 0;
  if (state.face_id) {
    const named = ids.indexOf(state.face_id);
    if (named >= 0) index = named;
  }
  if (index < 0 || index >= count) return false;
  article.dataset.faceIds = ids.slice(0, count).join(" ");
  article.dataset.faces = article.dataset.faceIds;
  article.dataset.faceNames = names.slice(0, count).join("|");
  article.dataset.faceId = ids[index];
  article.dataset.face = article.dataset.faceId;
  article.dataset.faceIndex = String(index);
  article.dataset.faceCount = String(count);
  article.classList.toggle("is-flipped", index !== 0);
  article.querySelectorAll<HTMLElement>(":scope > .flip > .face").forEach((face) => {
    markFace(face, face.dataset.faceId !== article.dataset.faceId);
  });
  const glyph = article.querySelector<HTMLButtonElement>(":scope > .flip-glyph");
  if (glyph) {
    const disabled = count === 1;
    glyph.setAttribute("aria-disabled", disabled ? "true" : "false");
    glyph.setAttribute(
      "aria-label",
      disabled
        ? (state.glyph_label ?? `Card has 1 face: ${names[0] ?? ids[0]}`)
        : flipGlyphLabel(index, names.slice(0, count)),
    );
  }
  return true;
}

export function setCardFace(board: HTMLElement, tileId: string, state: CardFaceState): boolean {
  const tile = board.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(tileId)}"]`);
  if (!tile) return false;
  return setArticleFaceState(tile, state);
}

/** Compatibility for callers that still send front/back; real state uses setCardFace. */
export function setCardFlip(board: HTMLElement, tileId: string, flipped: boolean): boolean {
  return setCardFace(board, tileId, { face_index: flipped ? 1 : 0 });
}

/** Face state for tiles the desktop owns (AgentVoice): same dataset, hidden/inert and glyph label as reducer tiles. */
export function setTileFaceState(article: HTMLElement, state: CardFaceState): boolean {
  return setArticleFaceState(article, state);
}

function markFace(face: HTMLElement, hidden: boolean): void {
  face.hidden = hidden;
  face.setAttribute("aria-hidden", hidden ? "true" : "false");
  if (hidden) face.setAttribute("inert", "");
  else face.removeAttribute("inert");
}

export function applyProfileUpdate(board: HTMLElement, profile: Record<string, unknown>): boolean {
  const personaId = String(profile.personaId ?? "");
  if (!personaId) return false;
  const tile = board.querySelector<HTMLElement>(`.card[data-id="profile-${CSS.escape(personaId)}"]`);
  if (!tile) return false;
  const refs = Array.isArray(profile.refs) ? profile.refs.map(String) : [];
  const slot = tile.querySelector<HTMLElement>('[data-field="refs"]');
  if (slot) slot.textContent = refs.join(", ");
  const refsFace = slot?.closest<HTMLElement>(".face")?.dataset.faceId
    ?? (tile.dataset.faceIds ?? "").split(" ").find((id) => id === "persona")
    ?? "profile";
  let badge = tile.querySelector<HTMLElement>(":scope > .profile-status");
  if (!badge) {
    badge = window.document.createElement("p");
    badge.className = "profile-status";
    badge.setAttribute("role", "status");
    tile.append(badge);
  }
  const latest = typeof profile.status === "string" ? profile.status
    : refs.length ? `Refs are on the ${refsFace} face.` : "Profile refs are up to date.";
  badge.textContent = refs.length
    ? `Profile refs updated: ${refs.join(", ")}. ${latest}`
    : latest;
  return true;
}

/** Apply only the reducer echo. Attach/card_status and its legacy alias never select a face. */
export function applyCardOp(board: HTMLElement, op: string, args: Record<string, unknown>): boolean {
  const profile = args.profile && typeof args.profile === "object"
    ? args.profile as Record<string, unknown>
    : null;
  if (op === "flip" && typeof args.tileId === "string") {
    if (profile) applyProfileUpdate(board, profile);
    const hasFaceState = ["face_id", "face_index", "face_count", "ids"].some((key) => key in args);
    if (hasFaceState) {
      return setCardFace(board, args.tileId, {
        face_id: typeof args.face_id === "string" ? args.face_id : undefined,
        face_index: typeof args.face_index === "number" ? args.face_index : undefined,
        face_count: typeof args.face_count === "number" ? args.face_count : undefined,
        ids: Array.isArray(args.ids) ? args.ids.map(String) : undefined,
        glyph_label: typeof args.glyph_label === "string" ? args.glyph_label : undefined,
      });
    }
    return setCardFlip(board, args.tileId, args.flipped !== false);
  }
  if ((op === "card_status" || op === "flipcard") && profile) {
    return applyProfileUpdate(board, profile);
  }
  return false;
}

function syncLayerTabs(slideId: string | undefined): void {
  const layer = layerForSlide(slideId);
  window.document.querySelectorAll<HTMLButtonElement>("#layer-switch [data-layer]").forEach((button) => {
    button.setAttribute("aria-selected", button.dataset.layer === layer ? "true" : "false");
  });
}

function bodyFor(card: ViewportCard, kind: string, body: Record<string, unknown>): HTMLElement {
  const wrap = window.document.createElement("div");
  if (kind === "EngineStatus") {
    wrap.append(pill(String(body.status), body.status !== "implemented"));
    wrap.append(paragraph(String(body.summary ?? "")));
    if (body.synthesizedSpeech !== true) {
      wrap.append(paragraph("This status check does not generate audio."));
    }
  } else if (kind === "SpectrogramPanel") {
    wrap.append(pill("profile preview", true));
    const note = paragraph(String(body.disclaimer ?? ""));
    note.classList.add("spec-disclaimer");
    wrap.append(note);
    wrap.append(paragraph("Browser profile map — not synthesized speech."));
    const before = canvas("spec-before");
    const after = canvas("spec-after");
    const play = button("Play profile preview");
    play.dataset.action = "play-profile";
    wrap.append(before, after, play);
  } else if (kind === "Cube3D") {
    const bound = body.datasetBound === "library" || body.source === "library-clip";
    wrap.append(pill(bound ? "library-bound" : "unbound", !bound));
    wrap.append(paragraph(String(body.disclaimer ?? "")));
    wrap.append(paragraph(bound
      ? "Open the Cube tab to inspect the measured layers for this clip."
      : "Preview only. Select a library clip with cube data to inspect its measured layers."));
    const cube = canvas("cube");
    if (body.cubeJsonUrl) cube.dataset.cubeJsonUrl = String(body.cubeJsonUrl);
    wrap.append(cube);
  } else if (kind === "PodcastCast") {
    wrap.append(pill("script", true));
    wrap.append(paragraph("Speaker names identify personas. Each persona references a voice pack such as af_heart or am_michael."));
    const list = window.document.createElement("ul");
    const speakers = Array.isArray(body.speakers) ? body.speakers : [];
    for (const speaker of speakers) {
      if (!speaker || typeof speaker !== "object") continue;
      const row = speaker as Record<string, unknown>;
      const item = window.document.createElement("li");
      item.textContent = `Speaker ${row.id}: ${row.name} → ${row.voice}`;
      list.append(item);
    }
    wrap.append(list);
  } else if (kind === "ServeHealth") {
    const probed = body.probed === true;
    const ok = body.ok === true;
    const label = !probed ? "not probed" : ok ? "reachable" : "unreachable";
    wrap.append(pill(label, !probed || !ok));
    wrap.append(paragraph(String(body.healthUrl ?? "")));
    wrap.append(paragraph(`Role: ${String(body.role ?? "")}`));
  } else if (kind === "BenchmarkCompare") {
    wrap.append(pill(body.measuredHere === true ? "Measured here" : "Outside this build", body.measuredHere !== true));
    wrap.append(paragraph(String(body.sourceNote ?? "")));
    const table = window.document.createElement("table");
    const head = window.document.createElement("tr");
    for (const label of ["Engine", "Metric", "Value"]) {
      const cell = window.document.createElement("th");
      cell.textContent = label;
      head.append(cell);
    }
    table.append(head);
    const rows = Array.isArray(body.rows) ? body.rows : [];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const record = row as Record<string, unknown>;
      const tr = window.document.createElement("tr");
      for (const key of ["engine", "metric", "value"]) {
        const cell = window.document.createElement("td");
        cell.textContent = String(record[key] ?? "");
        tr.append(cell);
      }
      table.append(tr);
    }
    wrap.append(table);
  } else if (kind === "LibraryClip") {
    // Compact front: title, playback and layered visualization. Status, semantic name and
    // technical facts live on the Tags face (clipFacts).
    const speech = body.synthesizedSpeech === true;
    if (speech) {
      wrap.className = "clip-playback";
      const dur = typeof body.duration_s === "number" ? body.duration_s : undefined;
      if (body.saved && typeof body.wavUrl === "string") {
        const tracks = document.createElement("section");
        tracks.className = "clip-actor-tracks";
        tracks.append(renderTransport(card.id, body.wavUrl, dur, { label: card.title }));
        wrap.append(tracks);
      } else wrap.append(renderClipTracks(card.id, card.title, typeof body.wavUrl === "string" ? body.wavUrl : undefined, dur, actor => {
        wrap.querySelectorAll<HTMLElement>(".spec-strip-slot, .spec-strip, .cube-thumb").forEach(element => { element.hidden = actor; });
      }));
      // Filled from /library/assets.json once it loads (spectrogram strip + clip glyph).
      const slot = window.document.createElement("div");
      slot.className = "spec-strip-slot";
      wrap.append(slot);
    } else {
      wrap.append(paragraph("No recording available."));
      wrap.append(renderTransport(card.id, undefined));
      wrap.append(emptyStrip("this clip has no audio file."));
    }
  } else if (kind === "VoiceProfile") {
    const model = pill(String(body.voiceModel ?? "voice"), false);
    const tone = paragraph(String(body.tone ?? ""));
    wrap.append(model);
    wrap.addEventListener("voice-source", event => {
      const source = (event as CustomEvent<{ engine?: string; kind: string; delivery?: string; instruction?: string }>).detail;
      model.textContent = source.engine ?? source.kind;
      tone.textContent = source.engine === "qwen_voice_design" ? source.delivery ?? "Designed actor" : String(body.tone ?? "");
      tone.title = source.instruction ?? "";
    });
    wrap.append(tone);
    wrap.append(paragraph(displayPurpose(body)));
    const personaId = String(body.personaId ?? "");
    wrap.append(renderVoiceEditor({ key: `persona:${personaId}`, label: card.title, personaId }));
  } else if (kind === "ConnectorStatus") {
    const id = String(body.connectorId);
    const descriptions: Record<string, string> = {
      acp: "A C P manages local agent sessions and runs ordered tool steps.",
      mcp: "M C P connects the studio to local tools for audio, playback and analysis.",
      harness: "The harness plans tool calls and records execution traces for review.",
      copilot: "Copilot connects planning requests to GitHub Models or a Copilot Studio endpoint.",
      claude: "Claude drafts audio plans using Anthropic Messages.",
      gpt: "G P T drafts scripts and audio plans through a chat completion endpoint.",
      gemini: "Gemini drafts audio plans through Google's content generation service.",
    };
    const summary = descriptions[id] ?? card.title + " provides studio tools.";
    const badge = pill(String(body.mode), !["live", "local"].includes(String(body.mode)));
    const clip = "plugin-" + id;
    const transport = renderTransport(clip, undefined, undefined, { label: card.title, reportUserPlay: false, queue: "plugins", profile: { id: "persona:alice", name: "Alice" } });
    const audio = transport.querySelector("audio")!;
    const message = paragraph("Preparing voice summary…");
    message.setAttribute("role", "status");
    const regen = button("Regen");
    regen.title = "Check this plugin again and regenerate the spoken summary";
    regen.setAttribute("aria-label", "Regenerate " + card.title + " audio");
    wrap.className = "plugin-summary";
    wrap.append(badge, paragraph(summary), transport, message);
    const visible = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      visible.disconnect();
      if (!audio.src && !regen.disabled) regen.click();
    });
    visible.observe(wrap);
    regen.onclick = event => {
      event.stopPropagation();
      visible.disconnect();
      const regenerate = !!audio.src || event.isTrusted;
      regen.disabled = true;
      message.textContent = "Queued for local speech…";
      pluginSpeech = pluginSpeech.then(async () => {
        if (!wrap.isConnected) return;
        let mode = String(body.mode);
        if ("__TAURI_INTERNALS__" in window) {
          const { invoke } = await import("@tauri-apps/api/core");
          const reports = await invoke<Array<{ connector_id: string; mode: string; detail: string; authenticated: boolean }>>("connector_statuses");
          const report = reports.find(item => item.connector_id === id);
          if (!report) throw new Error("Plugin status unavailable");
          mode = report.mode;
          badge.title = report.detail;
        }
        badge.textContent = mode;
        badge.classList.toggle("warn", mode !== "local" && mode !== "live");
        const condition: Record<string, string> = {
          local: "Available locally. No external sign in is required.",
          live: "Live mode is enabled. Check the connection before sending a request.",
          unconfigured: "Setup is required. Configure the connection and enable live calls.",
          token_present: "A credential is present. Live access is unverified.",
          configured: "Configured. Run a connection check before use.",
          misconfigured: "Configuration needs attention. Check the endpoint and credentials.",
        };
        const text = summary + " " + (condition[mode] ?? "Current status is " + mode.replaceAll("_", " ") + ". Check Details.");
        message.textContent = "Rendering locally…";
        const { blob } = await synthesize({ plugin: id, regenerate, text, personaId: "alice", engine: "kokoro_onnx", energy: 0, delivery: "neutral" });
        const voiceBands = measureVoice(await decodeVoice(blob));
        if (!wrap.isConnected) return;
        Object.assign(audio, { voiceBands });
        audio.dataset.speechText = text;
        if (audio.src.startsWith("blob:")) { audio.pause(); URL.revokeObjectURL(audio.src); }
        audio.src = URL.createObjectURL(blob);
        registerPlayer(clip, audio);
        for (const input of transport.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button")) input.disabled = false;
        transport.dataset.missing = "0";
        transport.title = text;
        audio.load();
        message.textContent = condition[mode] ?? mode;
      }).catch(error => {
        message.textContent = (audio.src ? "Previous clip retained. " : "") + String(error).slice(0, 160);
      }).finally(() => { regen.disabled = false; });
    };
    const open = button("Details & tools");
    open.dataset.pluginOpen = "true";
    open.onclick = () => {
      const article = open.closest<HTMLElement>(".card");
      if (!article) return;
      setArticleFaceState(article, {face_id:"details"});
      article.querySelector<HTMLButtonElement>('[data-face-id="details"] [aria-selected="true"]')?.focus({preventScroll:true});
      requestFace?.(card.id, "details");
    };
    const actions = window.document.createElement("div");
    actions.className = "plugin-actions";
    actions.append(open, regen);
    wrap.append(actions);
  }
  return wrap;
}

export function fillCubeGlyph(
  slot: HTMLElement,
  uid: string | null | undefined,
  onCopy?: (uid: string, copied: boolean) => void,
): void {
  const mark = uid ? glyphMark(uid, { role: "cube" }) : null;
  const copy = mark ? copyUidButton(uid, { label: "Copy cube uid", onCopy }) : null;
  if (mark && copy) slot.replaceChildren(mark, copy);
  else slot.replaceChildren();
}

export function announceCopy(uid: string, copied: boolean): void {
  const status = window.document.querySelector<HTMLElement>("#status");
  if (status) status.textContent = copied ? `Copied ${uid}` : `Clipboard unavailable. uid: ${uid}`;
}

function pill(text: string, warn: boolean): HTMLElement {
  const node = window.document.createElement("span");
  node.className = warn ? "pill warn" : "pill";
  node.textContent = text;
  return node;
}

function paragraph(text: string): HTMLElement {
  const node = window.document.createElement("p");
  node.className = "summary";
  node.textContent = text;
  return node;
}

function canvas(name: string): HTMLCanvasElement {
  const node = window.document.createElement("canvas");
  node.dataset.canvas = name;
  return node;
}

function button(label: string): HTMLButtonElement {
  const node = window.document.createElement("button");
  node.type = "button";
  node.textContent = label;
  return node;
}

function adaptiveFace(card: ViewportCard): HTMLElement {
  const wrap = window.document.createElement("div");
  wrap.className = "adaptive-body";
  const blocks = card.adaptive?.type === "AdaptiveCard" && Array.isArray(card.adaptive.body)
    ? card.adaptive.body
    : [];
  let wrote = false;
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type === "TextBlock" && typeof record.text === "string") {
      wrap.append(paragraph(record.text));
      wrote = true;
    } else if (record.type === "FactSet" && Array.isArray(record.facts)) {
      const list = window.document.createElement("ul");
      for (const fact of record.facts) {
        if (!fact || typeof fact !== "object") continue;
        const row = fact as Record<string, unknown>;
        const item = window.document.createElement("li");
        item.textContent = `${String(row.title ?? "")}: ${String(row.value ?? "")}`;
        list.append(item);
      }
      if (list.childElementCount > 0) {
        wrap.append(list);
        wrote = true;
      }
    }
  }
  if (!wrote) {
    wrap.append(paragraph(fallbackBack(card.kind, card.body)));
  }
  return wrap;
}

/**
 * Voice model (EngineStatus) back face: a Status tab (the adaptive card) and a
 * Cube tab listing the engine's real cubes (E4). The Cube tab reads "pending"
 * until /library/assets.json loads; fillModelCubes then fills it.
 */
function engineBack(card: ViewportCard | { id: string; title: string; tabs: [string, HTMLElement][] }): HTMLElement {
  const wrap = window.document.createElement("div");
  wrap.className = "engine-back";
  const list = window.document.createElement("div");
  list.className = "back-tabs";
  list.setAttribute("role", "tablist");
  list.setAttribute("aria-label", `${card.title} details`);
  const panels: HTMLElement[] = [];
  const tabs: HTMLButtonElement[] = [];
  const select = (index: number, focus: boolean) => {
    tabs.forEach((tab, i) => {
      tab.setAttribute("aria-selected", String(i === index));
      tab.tabIndex = i === index ? 0 : -1;
      panels[i].hidden = i !== index;
    });
    if (focus) tabs[index].focus();
  };
  const content: [string, HTMLElement][] = "tabs" in card ? card.tabs : [];
  if (!("tabs" in card)) {
    const cube = window.document.createElement("div");
    cube.className = "model-cubes";
    cube.dataset.modelCubes = String(card.body.engineId ?? card.id);
    cube.append(paragraph("pending"));
    content.push(["Cube", cube], ["Status", adaptiveFace(card)]);
  }
  content.forEach(([label, panel], index) => {
    const id = `${card.id}-tab-${label.toLowerCase()}`;
    const tab = button(label);
    tab.id = id;
    tab.dataset.tab = label.toLowerCase();
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", `${id}-panel`);
    tab.addEventListener("click", (event) => {
      event.stopPropagation();
      select(index, false);
    });
    tab.addEventListener("keydown", (event) => {
      const next = event.key === "ArrowRight" ? index + 1 : event.key === "ArrowLeft" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : null;
      if (next === null) return;
      event.preventDefault();
      event.stopPropagation();
      select((next + tabs.length) % tabs.length, true);
    });
    panel.id = `${id}-panel`;
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", id);
    tabs.push(tab);
    panels.push(panel);
    list.append(tab);
  });
  wrap.append(list, ...panels);
  select(0, false);
  return wrap;
}

export interface ModelCubeActions {
  openCube(jsonUrl: string, source: string): void;
  selectTile(tileId: string): void;
}

const fixed = (value: number | null, digits: number) => (value === null ? "pending" : value.toFixed(digits));

/** Fill every voice model card's Cube tab from the asset catalog (E4). */
export function fillModelCubes(board: HTMLElement, catalog: LibraryCatalog | null, actions: ModelCubeActions): void {
  board.querySelectorAll<HTMLElement>("[data-model-cubes]").forEach((panel) => {
    const view: ModelCubes = catalog ? catalog.modelCubes(panel.dataset.modelCubes ?? "") : { state: "unknown" };
    panel.dataset.state = view.state;
    panel.replaceChildren();
    const engine = panel.dataset.modelCubes;
    const choices = new Map<string, { title: string; url: string }>();
    for (const clip of board.querySelectorAll<HTMLElement>(".library-tile[data-cube-json]")) {
      const id = clip.dataset.id!;
      if (!clip.dataset.cubeJson || !engine) continue;
      if (clip.dataset.engineId === engine || (view.state === "g2p" && view.clips.some(c => c.clipId === id)) ||
          (view.state === "cubes" && view.rows.some(c => c.clipId === id))) {
        choices.set(id, { title: clip.dataset.faceName ?? id, url: clip.dataset.cubeJson });
      }
    }
    if (view.state === "cubes") for (const row of view.rows) {
      if (row.jsonUrl && !choices.has(row.clipId) && getClipAudio(row.clipId))
        choices.set(row.clipId, { title: row.clipTitle, url: row.jsonUrl });
    }
    if (choices.size) {
      const select = document.createElement("select");
      select.setAttribute("aria-label", "Recorded model output");
      for (const [id, entry] of choices) {
        const audio = getClipAudio(id);
        if (!audio) continue;
        select.add(new Option(entry.title, id));
        const preview = document.createElement("div");
        preview.dataset.previewId = id;
        preview.hidden = select.options.length !== 1;
        preview.append(renderTileCube(entry.url, () => audio, id), backTransport(audio, entry.title, 0));
        panel.append(preview);
      }
      select.onchange = () => {
        for (const preview of panel.querySelectorAll<HTMLElement>("[data-preview-id]")) {
          if (!preview.hidden && preview.dataset.previewId !== select.value) getClipAudio(preview.dataset.previewId!)?.pause();
          preview.hidden = preview.dataset.previewId !== select.value;
        }
      };
      panel.prepend(select);
    }
    if (view.state === "unknown") {
      if (!choices.size) panel.append(paragraph("Waiting for the recording catalog"));
    } else if (view.state === "none") {
      if (!choices.size) panel.append(paragraph("No recording from this engine yet"));
    } else if (view.state === "unavailable") {
      panel.append(paragraph(`Engine unavailable (${view.reason})`));
    } else if (view.state === "g2p") {
      const first = view.clips[0];
      panel.append(paragraph(first ? `G2P only, see ${first.clipTitle}` : "G2P only: no clip yet"));
      for (const clip of view.clips) {
        const link = button(`Open ${clip.clipTitle}`);
        link.dataset.action = "select-tile";
        link.dataset.tileId = clip.clipId;
        link.addEventListener("click", (event) => {
          event.stopPropagation();
          actions.selectTile(clip.clipId);
        });
        panel.append(link);
      }
    } else {
      if (view.offline) panel.append(paragraph("Offline run: rendered outside this app (its provenance says offline run)."));
      const table = window.document.createElement("table");
      table.className = "model-cube-table";
      const head = window.document.createElement("tr");
      for (const label of ["Clip", "Cube uid", "rev", "shape", "inv-HDR", "layer score", ""]) {
        const th = window.document.createElement("th");
        th.textContent = label;
        head.append(th);
      }
      table.append(head);
      for (const row of view.rows) {
        const tr = window.document.createElement("tr");
        tr.dataset.cubeUid = row.cubeUid;
        const cells = [
          view.offline ? `${row.clipTitle} (offline run)` : row.clipTitle,
          row.cubeUid,
          row.revision === null ? "pending" : String(row.revision),
          row.shape ? `${row.shape[0]}\u00d7${row.shape[1]}` : "pending",
          fixed(row.invHdr, 4),
          fixed(row.layerScore, 4),
        ];
        cells.forEach((text, i) => {
          const td = window.document.createElement("td");
          td.textContent = text;
          if (i === 1) td.className = "mono";
          tr.append(td);
        });
        const open = button("Open 3D cube");
        open.dataset.action = "open-cube";
        open.dataset.cubeJson = row.jsonUrl;
        open.addEventListener("click", (event) => {
          event.stopPropagation();
          actions.openCube(row.jsonUrl, row.clipId);
        });
        const td = window.document.createElement("td");
        td.append(open);
        tr.append(td);
        table.append(tr);
      }
      panel.append(table);
    }
  });
}

function fallbackBack(kind: string, body: Record<string, unknown>): string {
  if (kind === "EngineStatus") return `${String(body.engineId ?? "Engine")} is ${String(body.status ?? "unknown")}.`;
  if (kind === "ConnectorStatus") return `${String(body.connectorId ?? "connector")} mode ${String(body.mode ?? "unknown")}.`;
  if (kind === "ServeHealth") return String(body.healthUrl ?? "Health URL is not set.");
  if (kind === "PodcastCast") return "Speaker assignments for this podcast.";
  if (kind === "BenchmarkCompare") return String(body.sourceNote ?? "Scores were measured outside this window.");
  if (kind === "LibraryClip") {
    if (body.synthesizedSpeech === true) {
      return "Recording · " + String(body.duration_s ?? "?") + "s · " + String(body.wavUrl ?? "");
    }
    return String(body.engineId ?? "Recording") + " · " + String(body.status ?? "unavailable");
  }
  return String(body.disclaimer ?? "No additional details available.");
}

function displayPurpose(body: ViewportCard["body"]): string {
  const purpose = String(body.purpose ?? "");
  // The stored wording participates in the original profile and card UIDs.
  if (body.personaId === "anton" && purpose === "Host a Gen-Audio briefing") {
    return personaById("anton")?.purpose ?? purpose;
  }
  return purpose;
}

function voiceProfileBack(card: ViewportCard): HTMLElement {
  const wrap = window.document.createElement("div");
  wrap.className = "profile-back";
  const body = card.body;
  const persona = personaById(String(body.personaId ?? ""));
  if (persona) {
    const use = button("Use in Studio");
    use.dataset.studioPersona = persona.id;
    use.title = "Select " + persona.name + " as the only speaker and keep the current engine and prompt";
    wrap.append(use);
  }
  const rows: Array<[string, string]> = [
    ["Agent", String(body.agentName ?? "")],
    ["Voice model", String(body.voiceModel ?? "")],
    ["Tone", String(body.tone ?? "")],
    ["Purpose", displayPurpose(body)],
    ["Domain", String(body.domain ?? "")],
    ["Accent", String(body.accent ?? "")],
    ["Traits", String(body.traits ?? "")],
    ["Refs", Array.isArray(body.refs) ? body.refs.map((item) => String(item)).join(", ") : ""],
  ];
  const list = window.document.createElement("dl");
  list.className = "profile-schema";
  for (const [label, value] of rows) {
    const term = window.document.createElement("dt");
    term.textContent = label;
    const detail = window.document.createElement("dd");
    detail.dataset.field = label.toLowerCase().replace(/\s+/g, "-");
    detail.textContent = value;
    list.append(term, detail);
  }
  const schema = window.document.createElement("a");
  schema.href = new URL("../../../schemas/avp.wingent.audio.schema.json", import.meta.url).href;
  schema.download = "avp.wingent.audio.schema.json";
  schema.textContent = "Download Agent Voice Profile schema";
  wrap.append(list, schema);
  wrap.append(paragraph("This voice profile describes the speaker settings. It is not a podcast recording."));
  return wrap;
}

function renameBlock(card: ViewportCard): HTMLElement {
  const wrap = window.document.createElement("div");
  wrap.className = "rename-block";
  const note = window.document.createElement("p");
  note.className = "summary harvest-note";
  note.textContent = "Names harvest from the filename and sidecar counts. Audio is not decoded. Attach writes a clip ref on a persona in this process only.";
  const semantic = window.document.createElement("input");
  semantic.type = "text";
  semantic.dataset.field = "semantic";
  semantic.maxLength = 80;
  semantic.placeholder = "Semantic name";
  semantic.setAttribute("aria-label", `Semantic name for ${card.id}`);
  semantic.value = typeof card.body.semanticName === "string" ? card.body.semanticName : "";
  const face = window.document.createElement("input");
  face.type = "text";
  face.dataset.field = "face";
  face.maxLength = 80;
  face.placeholder = "Face / display name";
  face.setAttribute("aria-label", `Face name for ${card.id}`);
  face.value = typeof card.body.faceName === "string" ? card.body.faceName : card.title;
  const apply = button("Apply names");
  apply.dataset.action = "rename-clip";
  apply.dataset.clipId = card.id;
  const attach = button("Attach to profile");
  attach.dataset.action = "attach-profile";
  attach.dataset.clipId = card.id;
  wrap.append(note, semantic, face, apply, attach);
  return wrap;
}

function renderVideoSlide(startIndex: number): HTMLElement {
  const video = window.document.createElement("section");
  video.className = "slide";
  video.dataset.slide = "video";
  video.dataset.layer = "video";
  video.dataset.slideIndex = String(startIndex);
  video.setAttribute("aria-label", `AgentCard ${startIndex + 1}: Video`);
  const videoBanner = window.document.createElement("div");
  videoBanner.className = "slide-banner";
  const videoTitle = window.document.createElement("h3");
  videoTitle.textContent = "Video";
  const videoCopy = window.document.createElement("p");
  videoCopy.dataset.videoStatus = "empty";
  videoCopy.textContent = "Select a clip to preview its bitcube.";
  const headerControls = window.document.createElement("div");
  headerControls.className = "video-header-controls";
  videoBanner.classList.add("video-banner");
  videoBanner.append(headerControls, videoCopy);
  const videoSlot = window.document.createElement("div");
  videoSlot.dataset.videoSlot = "1";
  videoSlot.className = "video-layout";
  const list = window.document.createElement("div");
  list.className = "video-tiles";
  list.dataset.videoTiles = "1";
  list.setAttribute("aria-label", "Video clips");
  const stage = window.document.createElement("div");
  stage.className = "video-stage";
  const canvas = window.document.createElement("canvas");
  canvas.id = "video-bitcube";
  const labels = window.document.createElement("canvas");
  labels.className = "cube-labels";
  labels.setAttribute("aria-hidden", "true");
  const backdrop = window.document.createElement("div");
  backdrop.className = "cube-spectrum";
  backdrop.hidden = true;
  backdrop.setAttribute("aria-hidden", "true");
  backdrop.append(window.document.createElement("canvas"));
  canvas.setAttribute("aria-label", "Bitcube synchronized to the selected audio clip");
  const fallback = window.document.createElement("img");
  fallback.id = "video-bitcube-fallback";
  fallback.alt = "Static cube for the selected audio clip";
  fallback.hidden = true;
  const controls = window.document.createElement("div");
  controls.className = "video-controls";
  const play = button("Play");
  play.dataset.videoPlay = "1";
  const preset = window.document.createElement("select");
  preset.dataset.videoPreset = "1";
  preset.setAttribute("aria-label", "Video view preset");
  preset.append(new Option("3D Cube", "3d"), new Option("Flat spectrogram", "flat"));
  const layers = window.document.createElement("fieldset");
  layers.className = "video-layers";
  layers.setAttribute("aria-label", "Video layers");
  for (const [id, text] of [["spectrum", "Layer 0 · Spectrogram"], ...ACOUSTIC_LAYERS, ["grid", "Grid"]]) {
    const label = window.document.createElement("label");
    const toggle = window.document.createElement("input");
    toggle.type = "checkbox";
    toggle.dataset.videoLayer = id;
    toggle.checked = true;
    label.append(toggle, text);
    layers.append(label);
  }
  const scale = window.document.createElement("div");
  scale.className = "video-flat-scale";
  scale.hidden = true;
  for (const [key, text] of [["upper", ""], ["lower", "0 Hz"], ["start", "0:00"], ["end", ""]]) {
    const label = window.document.createElement("span");
    label.dataset.videoScale = key;
    label.textContent = text;
    scale.append(label);
  }
  const seek = window.document.createElement("input");
  seek.type = "range";
  seek.min = "0";
  seek.max = "1000";
  seek.value = "0";
  seek.dataset.videoSeek = "1";
  seek.setAttribute("aria-label", "Seek selected audio clip");
  const clock = window.document.createElement("output");
  clock.dataset.videoClock = "1";
  const download = window.document.createElement("a");
  download.dataset.videoDownload = "1";
  download.textContent = "Save MP4";
  download.download = "clip.mp4";
  download.hidden = true;
  headerControls.append(videoTitle, play, clock, preset, download);
  controls.append(seek);
  stage.append(canvas, labels, fallback, scale);
  videoSlot.append(backdrop, list, stage, controls, layers);
  video.append(videoBanner, videoSlot);
  return video;
}

function appendUtilitySlides(board: HTMLElement, startIndex: number): void {
  const video = renderVideoSlide(startIndex);
  board.append(video);

  const spatial = window.document.createElement("section");
  spatial.className = "slide spatial-slide";
  spatial.dataset.slide = "spatial";
  spatial.dataset.layer = "cube";
  spatial.dataset.slideIndex = String(startIndex + 1);
  spatial.setAttribute("aria-label", `AgentCard ${startIndex + 2}: Cube`);

  // The WebGL cube is the whole card. Everything else is a translucent overlay.
  const stage = window.document.createElement("div");
  stage.className = "cube-stage";
  const canvas = window.document.createElement("canvas");
  canvas.id = "cube-viewport";
  canvas.dataset.canvas = "cube-viewport";
  canvas.setAttribute("aria-label", "Inverse-HDR cube. Drag to rotate, wheel to zoom.");
  const labels = window.document.createElement("canvas");
  labels.id = "cube-labels";
  labels.className = "cube-labels";
  labels.setAttribute("aria-hidden", "true");

  // Compare mode (Cube tab): the same WAV's pipeline_r2 comparison cube,
  // drawn beside the bound cube on shared axes with the same playback slice.
  const compareCanvas = window.document.createElement("canvas");
  compareCanvas.id = "cube-compare-viewport";
  compareCanvas.className = "cube-compare-canvas";
  compareCanvas.hidden = true;
  compareCanvas.setAttribute("aria-label", "Comparison cube (off)");
  const compareLabels = window.document.createElement("canvas");
  compareLabels.id = "cube-compare-labels";
  compareLabels.className = "cube-labels cube-compare-labels";
  compareLabels.hidden = true;
  compareLabels.setAttribute("aria-hidden", "true");
  const compareFallback = window.document.createElement("img");
  compareFallback.id = "cube-compare-fallback";
  compareFallback.className = "cube-fallback cube-compare-fallback";
  compareFallback.hidden = true;
  compareFallback.alt = "Static comparison cube image";
  const paneHeads = (["primary", "compare"] as const).map((pane) => {
    const head = window.document.createElement("p");
    head.id = `cube-pane-head-${pane}`;
    head.className = `cube-overlay cube-pane-head cube-pane-head-${pane}`;
    head.hidden = true;
    return head;
  });
  const compareClock = window.document.createElement("p");
  compareClock.id = "cube-compare-clock";
  compareClock.className = "cube-overlay cube-compare-clock";
  compareClock.setAttribute("aria-live", "off");
  compareClock.setAttribute("aria-label", "Playback slice time on both cubes");

  const title = window.document.createElement("p");
  title.id = "cube-title";
  title.className = "cube-overlay cube-title";
  title.textContent = "Inverse-HDR cube";

  const legend = window.document.createElement("ul");
  legend.className = "cube-overlay cube-legend";
  legend.setAttribute("aria-label", "Cube layer legend");
  const picker = window.document.createElement("div");
  picker.className = "cube-overlay cube-picker";
  const select = window.document.createElement("select");
  select.id = "cube-source";
  select.setAttribute("aria-label", "Library cube source");
  const play = window.document.createElement("button");
  play.type = "button";
  play.id = "cube-play";
  play.textContent = "Play";
  play.setAttribute("aria-label", "Play the clip bound to this cube");
  const layersToggle = window.document.createElement("button");
  layersToggle.type = "button";
  layersToggle.id = "cube-matrix-toggle";
  layersToggle.className = "cube-matrix-toggle";
  layersToggle.textContent = "Layers \u25b8";
  layersToggle.setAttribute("aria-expanded", "false");
  layersToggle.setAttribute("aria-controls", "cube-layer-matrix");
  const cubeGlyph = window.document.createElement("span");
  cubeGlyph.id = "cube-glyph";
  cubeGlyph.className = "cube-glyph";
  const compareToggle = window.document.createElement("button");
  compareToggle.type = "button";
  compareToggle.id = "cube-compare-toggle";
  compareToggle.textContent = "Compare";
  compareToggle.setAttribute("aria-pressed", "false");
  compareToggle.setAttribute("aria-label", "Compare library formulas with pipeline formulas on the same WAV");
  const fit = window.document.createElement("button");
  fit.type = "button";
  fit.id = "cube-fit";
  fit.textContent = "Fit";
  fit.title = "Reset camera to isometric fit (drag=orbit 360°, Shift+drag=pan, wheel=zoom up to 8×)";

  const viewAbove = window.document.createElement("button");
  viewAbove.type = "button";
  viewAbove.id = "cube-view-above";
  viewAbove.textContent = "Top down";
  viewAbove.title = "Look straight down at time and frequency";

  const viewThrough = window.document.createElement("button");
  viewThrough.type = "button";
  viewThrough.id = "cube-view-through";
  viewThrough.textContent = "Head on";
  viewThrough.title = "View time and layer height straight from the front";

  const fromStart = window.document.createElement("button");
  fromStart.type = "button";
  fromStart.id = "cube-view-start";
  fromStart.textContent = "From start";
  fromStart.title = "Follow playback looking toward the end. Wheel or +/− to move through the layers.";
  const fromEnd = window.document.createElement("button");
  fromEnd.type = "button";
  fromEnd.id = "cube-view-end";
  fromEnd.textContent = "From end";
  fromEnd.title = "Follow playback looking toward the start. Wheel or +/− to move through the layers.";

  const rotated = window.document.createElement("button");
  rotated.type = "button";
  rotated.id = "cube-view-rotated";
  rotated.textContent = "Rotated";
  rotated.title = "View the spectrogram floor and layers from the opposite corner";

  const exploded = window.document.createElement("button");
  exploded.type = "button";
  exploded.id = "cube-view-exploded";
  exploded.textContent = "Exploded";
  exploded.title = "Separate the layer planes for inspection. Fit restores normal spacing.";

  const viewBelow = window.document.createElement("button");
  viewBelow.type = "button";
  viewBelow.id = "cube-view-below";
  viewBelow.textContent = "Below";
  viewBelow.title = "Inspect from underneath the BitCube";

  const zoomIn = window.document.createElement("button");
  zoomIn.type = "button";
  zoomIn.id = "cube-zoom-in";
  zoomIn.textContent = "+";
  zoomIn.setAttribute("aria-label", "Zoom in");
  zoomIn.title = "Zoom in (up to 8×)";

  const zoomOut = window.document.createElement("button");
  zoomOut.type = "button";
  zoomOut.id = "cube-zoom-out";
  zoomOut.textContent = "−";
  zoomOut.setAttribute("aria-label", "Zoom out");
  zoomOut.title = "Zoom out";

  picker.append(fit, fromStart, fromEnd, viewAbove, viewThrough, rotated, exploded, viewBelow, zoomIn, zoomOut);
  for (const mode of ["cards", "words", "off"]) {
    const control = window.document.createElement("button");
    control.type = "button";
    control.id = "cube-view-" + mode;
    control.dataset.captionMode = mode;
    control.textContent = mode === "cards" ? "Cards" : mode === "off" ? "Off" : "3D Words";
    control.title = mode === "cards" ? "Show the full timed caption card" : mode === "off" ? "Hide caption words and keep the time slice" : "Flow individual words through the cube";
    control.setAttribute("aria-pressed", String(mode === "cards"));
    picker.append(control);
  }
  const videoHeader = video.querySelector<HTMLElement>(".video-header-controls")!;
  for (const control of picker.children) {
    const copy = control.cloneNode(true) as HTMLButtonElement;
    copy.id = control.id.replace("cube-", "video-");
    copy.dataset.videoCamera = copy.id.slice("video-".length);
    videoHeader.append(copy);
  }
  picker.append(cubeGlyph, select, play, compareToggle, layersToggle);

  const badge = window.document.createElement("p");
  badge.id = "cube-badge";
  badge.className = "cube-overlay cube-badge";

  const clock = window.document.createElement("p");
  clock.id = "cube-clock";
  clock.className = "cube-overlay cube-clock";
  clock.setAttribute("aria-live", "off");

  const fallback = window.document.createElement("img");
  fallback.id = "cube-fallback";
  fallback.className = "cube-fallback";
  fallback.hidden = true;
  fallback.alt = "Static cube image";

  const caption = window.document.createElement("p");
  caption.id = "cube-caption";
  caption.className = "cube-overlay cube-caption";
  caption.textContent = "Loading the library cube JSON.";

  const matrix = window.document.createElement("div");
  matrix.id = "cube-layer-matrix";
  matrix.className = "cube-layer-matrix is-collapsed";
  matrix.setAttribute("role", "region");
  matrix.tabIndex = 0;
  matrix.setAttribute("aria-label", "Cube layer matrix: opacity, gain, blend, order");

  const scrub = window.document.createElement("input");
  scrub.type = "range";
  scrub.id = "cube-scrub";
  scrub.className = "cube-overlay";
  scrub.min = "0";
  scrub.max = "1000";
  scrub.value = "0";
  scrub.setAttribute("aria-label", "Shared cube and audio clock");

  const header = window.document.createElement("div");
  header.className = "cube-header";
  const identity = window.document.createElement("div");
  identity.className = "cube-identity";
  identity.append(title, badge, legend);
  header.append(identity, picker);

  const spectrum = window.document.createElement("div");
  spectrum.className = "cube-spectrum";
  spectrum.hidden = true;
  spectrum.setAttribute("aria-hidden", "true");
  spectrum.append(window.document.createElement("canvas"));

  const plot = window.document.createElement("div");
  plot.className = "cube-plot";
  plot.append(canvas, labels, fallback, compareCanvas, compareLabels, compareFallback, ...paneHeads, compareClock);

  const workspace = window.document.createElement("div");
  workspace.className = "cube-workspace";
  workspace.append(plot, matrix);

  const sliceReadoutEl = window.document.createElement("div");
  sliceReadoutEl.id = "cube-slice-readout";
  sliceReadoutEl.className = "cube-slice-readout";
  sliceReadoutEl.setAttribute("aria-label", "Live per-layer time-slice measurements and variance");

  const footer = window.document.createElement("div");
  footer.className = "cube-footer";
  footer.append(sliceReadoutEl, caption, clock, scrub);
  stage.append(header, spectrum, workspace, footer);
  spatial.append(stage);
  board.append(spatial);

  const template = window.document.querySelector<HTMLTemplateElement>("#studio-layout")!;
  const studio = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
  studio.dataset.slideIndex = String(startIndex + 2);
  studio.setAttribute("aria-label", `AgentCard ${startIndex + 3}: Studio`);
  const rail = studio.querySelector<HTMLElement>("#studio-widgets")!;
  const dock = studio.querySelector<HTMLButtonElement>('[data-st-action="dock"]')!;
  const left = window.localStorage.getItem("gen-audio-widget-dock") === "left";
  studio.dataset.dock = left ? "left" : "right";
  dock.textContent = left ? "Widgets →" : "← Widgets";
  dock.title = left ? "Move widgets to the right" : "Move widgets to the left";
  dock.setAttribute("aria-label", dock.title);
  dock.onclick = () => {
    const moveLeft = studio.dataset.dock !== "left";
    studio.dataset.dock = moveLeft ? "left" : "right";
    dock.textContent = moveLeft ? "Widgets →" : "← Widgets";
    dock.title = moveLeft ? "Move widgets to the right" : "Move widgets to the left";
    dock.setAttribute("aria-label", dock.title);
    window.localStorage.setItem("gen-audio-widget-dock", studio.dataset.dock);
  };
  for (const [app, name, help, path] of [
    ["audio", "Audio", "Play a clip or flip its card to inspect the recording.", "M3 10v4m4-8v12m5-16v20m5-16v12m4-8v4"],
    ["video", "Video", "Switch between the interactive cube and flat spectrogram.", "M3 5h13v14H3z M16 10l5-3v10l-5-3z"],
    ["cube", "Cube", "Drag to orbit. Shift and drag to pan. Scroll to zoom.", "M12 2l9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10"],
    ["profiles", "Voice tools", "Choose a voice to tune its EQ and preview a sample.", "M5 3v8m0 4v6m7-18v3m0 4v11m7-18v11m0 4v3M2 11h6v4H2zM9 6h6v4H9zM16 14h6v4h-6z"],
    ["models", "Models", "Drop a model into the setup pane to select an engine.", "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z"],
    ["connectors", "Plugins", "Flip a plugin card to inspect its tools and connection.", "M8 3v5m8-5v5M5 8h14v4a7 7 0 0 1-14 0z M12 19v3"],
  ]) {
    const widget = window.document.createElement("article");
    widget.className = "st-widget";
    widget.setAttribute("aria-label", name);
    const flip = window.document.createElement("div");
    flip.className = "flip";
    const front = button("");
    front.className = "face front";
    front.dataset.faceId = "app";
    front.dataset.stOpen = app;
    front.title = "Open " + name;
    const icon = window.document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("aria-hidden", "true");
    const lines = window.document.createElementNS(icon.namespaceURI, "path");
    lines.setAttribute("d", path);
    icon.append(lines);
    const value = window.document.createElement("small");
    value.dataset.stWidget = app;
    if (app === "cube") {
      const idle = window.document.createElement("span");
      idle.className = "st-cube-idle";
      idle.append(icon, name, value);
      const live = window.document.createElement("span");
      live.className = "st-cube-live";
      live.setAttribute("aria-hidden", "true");
      front.append(idle, live);
      front.setAttribute("aria-label", "Open Cube");
    } else front.append(icon, name, value);
    widget.dataset.stKey = app;
    widget.dataset.guide = help;
    flip.append(front);
    widget.append(flip);
    rail.append(widget);
  }
  for (const [key, title, guide] of [
    ["deck", "Now playing", "Play or pause the selected recording. Scrub to move the captions and both visualizations together. Next plays the first queued clip."],
    ["monitor", "Monitor", "Preview the active Video camera. Open Video to rotate the cube, choose a projection or inspect individual layers."],
    ["output", "Spectrogram", "Time runs left to right. The vertical line tracks playback. Brighter areas show stronger energy in each frequency band."],
    ["sources", "Library", "Filter by built-in or saved recordings. Queued lists your clips in playback order, including repeats."],
    ["catalog", "Clip catalog", "Select a title to load its recording. Use + to queue it. In the Queued view, use × to remove an entry."],
    ["captions", "Closed captions", "Select a preview to seek to that caption."],
    ["results", "Clip search", "Search all clip titles from the footer. Clear the search to browse other recordings."],
  ]) {
    const panel = studio.querySelector<HTMLElement>(".st-" + key)!;
    panel.dataset.stKey = key;
    panel.dataset.guide = guide;
    panel.setAttribute("aria-label", title);
    const flip = window.document.createElement("div");
    flip.className = "flip";
    const front = window.document.createElement("div");
    front.className = "face front";
    front.dataset.faceId = "app";
    front.append(...panel.childNodes);
    flip.append(front);
    panel.append(flip);
  }
  for (const widget of studio.querySelectorAll<HTMLElement>("[data-st-key]")) {
    const name = widget.getAttribute("aria-label")!;
    const id = "studio-" + widget.dataset.stKey;
    const back = window.document.createElement("div");
    back.className = "face back st-inspector";
    back.dataset.faceId = "details";
    back.popover = "auto";
    back.id = id + "-back";
    back.setAttribute("aria-label", name + " details");
    const heading = window.document.createElement("b");
    heading.textContent = name;
    const close = button("↻");
    close.className = "st-return";
    close.setAttribute("aria-label", "Return to " + name);
    close.title = "Flip back";
    const data = window.document.createElement("pre");
    data.dataset.stData = "";
    const schema = window.document.createElement("pre");
    schema.dataset.stSchema = "";
    data.tabIndex = schema.tabIndex = 0;
    if (widget.dataset.stKey === "captions") {
      const flip = widget.querySelector<HTMLElement>(".flip")!;
      const front = flip.querySelector<HTMLElement>(".front")!;
      const stage = front.querySelector<HTMLElement>(".st-caption-stage")!;
      const preview = window.document.createElement("div");
      preview.className = "st-caption-preview";
      preview.append(stage);
      const check = window.document.createElement("div");
      check.className = "st-bitnet";
      const run = button("Check with BitNet Voice");
      const result = window.document.createElement("pre");
      result.setAttribute("role", "status");
      result.tabIndex = 0;
      result.textContent = "Compare a fresh local transcript with the selected clip’s captions.";
      check.append(run, result);
      const inspector = engineBack({ id, title: name, tabs: [["Preview", preview], ["BitNet", check], ["Data", data], ["Schema", schema]] });
      const tabs = inspector.querySelector<HTMLElement>(".back-tabs")!;
      const header = window.document.createElement("header");
      header.append(heading, tabs);
      const list = window.document.createElement("nav");
      list.className = "st-caption-list";
      list.setAttribute("aria-label", "Seek to caption");
      list.title = widget.dataset.guide!;
      back.removeAttribute("popover");
      back.className = "face back st-caption-back";
      back.append(list, inspector);
      flip.append(back);
      const count = window.document.createElement("span");
      count.className = "st-caption-count";
      count.hidden = true;
      widget.prepend(header);
      close.className = "flip-glyph";
      close.setAttribute("aria-controls", back.id);
      widget.append(count, close);
      setTileFaceState(widget, { ids: ["app", "details"], names: ["Full captions", "Caption previews"], face_index: 1 });
      close.title = "Show full captions";
      close.onclick = () => {
        const showList = back.hidden;
        setTileFaceState(widget, { face_index: showList ? 1 : 0 });
        (showList ? preview : front).append(stage);
        close.title = showList ? "Show full captions" : "Show caption previews";
        const active = list.querySelector<HTMLElement>('[aria-current="true"]');
        if (showList && active) list.scrollTop = active.offsetTop - list.clientHeight / 2;
      };
      tabs.addEventListener("click", () => { if (back.hidden) close.click(); }, true);
      tabs.addEventListener("keydown", event => {
        if (back.hidden && ["Home", "End", "ArrowLeft", "ArrowRight"].includes(event.key)) close.click();
      }, true);
      continue;
    }
    back.append(heading, close, engineBack({
      id, title: name, tabs: [["Cube", paragraph("Select a recording")], ["Guide", paragraph(widget.dataset.guide!)], ["Data", data], ["Schema", schema]],
    }));
    const turn = button("↻");
    turn.className = "flip-glyph";
    turn.title = name + " · Guide, data and schema";
    turn.setAttribute("aria-controls", back.id);
    widget.querySelector(".flip")!.append(back);
    widget.append(turn);
    setTileFaceState(widget, { ids: ["app", "details"], names: [name, name + " details"] });
    turn.onclick = () => {
      const rect = widget.getBoundingClientRect();
      // Keep a small tile's back legible without widening the rail or moving its neighbours.
      const width = Math.min(window.innerWidth - 24, Math.max(342, rect.width));
      const height = Math.min(window.innerHeight - 24, Math.max(236, rect.height));
      back.style.width = width + "px";
      back.style.height = height + "px";
      back.style.left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)) + "px";
      back.style.top = Math.max(12, Math.min(rect.top, window.innerHeight - height - 12)) + "px";
      setTileFaceState(widget, { face_index: 1 });
      back.showPopover();
      back.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus({ preventScroll: true });
    };
    close.onclick = () => back.hidePopover();
    back.ontoggle = () => {
      if (back.matches(":popover-open")) return;
      setTileFaceState(widget, { face_index: 0 });
      if (document.activeElement === document.body) turn.focus({ preventScroll: true });
    };
  }
  board.append(studio);
}

export function goToSlideId(board: HTMLElement, id: string): boolean {
  const bare = id.startsWith("slide:") ? id.slice("slide:".length) : id;
  const index = slides(board).findIndex((slide) => slide.dataset.slide === bare || slide.dataset.slide === id);
  if (index < 0) return false;
  goToSlide(board, index);
  return true;
}

export function cards(board: HTMLElement): HTMLElement[] {
  return Array.from(board.querySelectorAll<HTMLElement>(".card"));
}

export function slides(board: HTMLElement): HTMLElement[] {
  return Array.from(board.querySelectorAll<HTMLElement>(".slide"));
}

export function currentSlideIndex(board: HTMLElement): number {
  const list = slides(board);
  if (list.length === 0) return 0;
  const mid = board.getBoundingClientRect().top + board.clientHeight / 2;
  let best = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  list.forEach((slide, index) => {
    const rect = slide.getBoundingClientRect();
    const center = (rect.top + rect.bottom) / 2;
    const dist = Math.abs(center - mid);
    if (dist < bestDist) {
      bestDist = dist;
      best = index;
    }
  });
  return best;
}

export function currentSlide(board: HTMLElement): HTMLElement | null {
  const list = slides(board);
  return list[currentSlideIndex(board)] ?? null;
}

const animators = new WeakMap<HTMLElement, SnapAnimator>();

function animatorFor(board: HTMLElement): SnapAnimator {
  let animator = animators.get(board);
  if (!animator) {
    animator = new SnapAnimator(board, (index) => syncSlideChrome(index, slides(board).length));
    animators.set(board, animator);
  }
  return animator;
}

/** True while a slide animation is running (input lock). */
export function isSnapping(board: HTMLElement): boolean {
  return animatorFor(board).locked;
}

/**
 * Jump or glide to a slide by its position in the DOM slide list. Dots, label and
 * layer tabs update to the target immediately and again when the glide lands.
 */
export function goToSlide(board: HTMLElement, index: number, options: { animate?: boolean } = {}): void {
  const list = slides(board);
  if (list.length === 0) return;
  const next = Math.min(list.length - 1, Math.max(0, index));
  const slide = list[next];
  const slideCards = Array.from(slide.querySelectorAll<HTMLElement>(".card"));
  cards(board).forEach((item) => {
    item.tabIndex = -1;
  });
  syncSlideChrome(next, list.length);
  syncLayerTabs(slide.dataset.slide);
  animatorFor(board).go(slide, next, options.animate === true);
  if (slideCards[0]) {
    slideCards[0].tabIndex = 0;
    slideCards[0].focus({ preventScroll: true });
  }
}

/** One slide per call (keys, wheel); ignored while the previous glide is still running. */
export function moveSlide(board: HTMLElement, direction: 1 | -1 | Exclude<SlideKey, null>): boolean {
  const list = slides(board);
  if (list.length === 0) return false;
  const animator = animatorFor(board);
  if (animator.locked) return false;
  const current = currentSlideIndex(board);
  const target = stepIndex(current, direction, list.length);
  if (target === current) return false;
  goToSlide(board, target, { animate: true });
  return true;
}

export function moveFocus(board: HTMLElement, direction: 1 | -1 | "home" | "end"): void {
  const slide = currentSlide(board);
  const items = slide ? Array.from(slide.querySelectorAll<HTMLElement>(".card")) : cards(board);
  if (items.length === 0) return;
  const active = window.document.activeElement;
  const current = items.findIndex((item) => item === active || item.contains(active));
  let next = 0;
  if (direction === "home") next = 0;
  else if (direction === "end") next = items.length - 1;
  else next = Math.min(items.length - 1, Math.max(0, (current < 0 ? 0 : current) + direction));
  cards(board).forEach((item) => {
    item.tabIndex = -1;
  });
  items[next].tabIndex = 0;
  items[next].focus();
  items[next].scrollIntoView({ block: "nearest" });
}

function buildSlideDots(count: number): void {
  const host = window.document.querySelector<HTMLElement>("#slide-dots");
  if (!host) return;
  host.replaceChildren();
  for (let i = 0; i < count; i += 1) {
    const dot = window.document.createElement("button");
    dot.type = "button";
    dot.className = "slide-dot";
    dot.setAttribute("role", "tab");
    dot.setAttribute("aria-label", `Go to AgentCard ${i + 1}`);
    dot.dataset.slideIndex = String(i);
    dot.addEventListener("click", () => {
      const board = window.document.querySelector<HTMLElement>("#board");
      if (board) goToSlide(board, i, { animate: true });
    });
    host.append(dot);
  }
}

export function syncSlideChrome(index: number, total: number): void {
  const board = window.document.querySelector<HTMLElement>("#board");
  const page = board ? slides(board)[index] : undefined;
  const flip = window.document.querySelector<HTMLButtonElement>("#wiki-flip");
  if (flip) {
    const topic = wikiSections[page?.dataset.slide ?? ""] ?? wikiSections.more;
    flip.disabled = !page;
    flip.dataset.position = String(index);
    flip.title = `Flip AgentCard ${index + 1} · ${topic[0]} wiki`;
    flip.querySelector("path")?.setAttribute("d", topic[6]);
    flip.setAttribute("aria-label", flip.title);
  }
  const label = window.document.querySelector<HTMLElement>("#slide-label");
  if (label) {
    label.textContent = total > 0 ? `AgentCard ${index + 1}/${total}` : "AgentCard —";
  }
  const host = window.document.querySelector<HTMLElement>("#slide-dots");
  host?.querySelectorAll<HTMLButtonElement>(".slide-dot").forEach((dot, i) => {
    dot.setAttribute("aria-selected", i === index ? "true" : "false");
  });
  const layer = page?.dataset.layer;
  window.document.body.classList.toggle("cube-active", layer === "cube");
  window.document.body.classList.toggle("video-active", layer === "video");
  window.document.body.classList.toggle("studio-active", layer === "studio");
  if (window.document.querySelector("#fp-watch:not([hidden])")) syncFloater();
  if (layer !== "studio") window.document.querySelector<HTMLElement>(".st-inspector:popover-open")?.hidePopover();
  syncSidepane(layer);

  window.document.querySelectorAll<HTMLButtonElement>("#layer-switch [data-layer]").forEach((button) => {
    button.setAttribute("aria-selected", button.dataset.layer === layer ? "true" : "false");
  });
}

let sidepanePreference: string | null | undefined;
function syncSidepane(layer?: string): void {
  const toggle = window.document.querySelector<HTMLButtonElement>("#toggle-sidepane");
  const pane = window.document.querySelector<HTMLElement>("#podcast-sidepane");
  if (!toggle || !pane) return;
  if (sidepanePreference === undefined) sidepanePreference = window.localStorage.getItem("gen-audio-sidepane");
  if (!toggle.dataset.bound) {
    toggle.dataset.bound = "1";
    toggle.addEventListener("click", () => {
      sidepanePreference = toggle.getAttribute("aria-expanded") === "true" ? "hidden" : "visible";
      window.localStorage.setItem("gen-audio-sidepane", sidepanePreference);
      syncSidepane();
    });
  }
  const hidden = sidepanePreference === null ? layer === "video" || layer === "cube" || layer === "studio" : sidepanePreference === "hidden";
  pane.hidden = hidden;
  window.document.body.classList.toggle("sidepane-hidden", hidden);
  toggle.setAttribute("aria-expanded", String(!hidden));
  toggle.textContent = hidden ? "Show Sidepane" : "Hide Sidepane";
}

/** Nested controls keep their wheel; the slide surface always advances the deck. */
function ownsWheel(target: EventTarget | null, deltaY: number): boolean {
  let node = target instanceof Element ? target : null;
  while (node && !node.matches(".slide, .board, .viewport")) {
    if (node.matches("select, input[type='range'], textarea, #studio-widgets, .st-list, .st-inspector, .st-caption-back")) return true;
    if (node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1) {
      const overflow = window.getComputedStyle(node).overflowY;
      if (overflow === "auto" || overflow === "scroll") {
        const canScroll = deltaY > 0 ? node.scrollTop + node.clientHeight < node.scrollHeight - 1 : node.scrollTop > 0;
        if (canScroll) return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

export function bindSlideScroll(board: HTMLElement): void {
  let frame = 0;
  board.addEventListener(
    "scroll",
    () => {
      if (frame || isSnapping(board)) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const total = slides(board).length;
        syncSlideChrome(currentSlideIndex(board), total);
      });
    },
    { passive: true },
  );
  const gesture = new WheelGesture();
  (board.closest<HTMLElement>(".viewport") ?? board).addEventListener(
    "wheel",
    (event) => {
      // The cube canvas zooms on wheel and calls preventDefault first.
      if (event.defaultPrevented || event.ctrlKey || Math.abs(event.deltaY) < Math.abs(event.deltaX)) return;
      if (ownsWheel(event.target, event.deltaY)) return;
      event.preventDefault();
      const step = gesture.feed(event.deltaY, event.deltaMode, event.timeStamp || performance.now(), isSnapping(board));
      if (step !== 0) moveSlide(board, step);
    },
    { passive: false },
  );
}
