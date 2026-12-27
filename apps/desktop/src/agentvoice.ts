// AgentVoice livetiles: Yumlog Studio speaker voices, imported into the asset
// object model by `python -m gen_audio.cli.agent_voices import` and served as
// /library/agentvoice/assets.json.
//
// One flipcard per source voice. Front: name, appearance count, total time,
// the appearance timeline over the source recording, play/scrub (the shared
// transport) and the voice's own 2D spectrogram strip. Back: the voice's own
// inverse-HDR cube (same cube JSON pipeline and layer colors as the Cube tab,
// time slice following this tile's audio) plus the appearance list. A voice
// without a WAV says so; nothing is drawn in its place, and no other voice's
// spectrogram or cube is borrowed.

import { checkMediaPath, isUid } from "./asset";
import { createTileCube, type TileCube } from "./tile-cube";
import { copyUidButton, flipGlyph, glyphMark } from "./glyph";
import { mediaUrl, type AssetEnvelope } from "./library-assets";
import { emptyStrip, spectrogramStrip } from "./livestrip";
import { pauseClip, playClip, renderTransport, seekClip } from "./playback";
import { formatClock } from "./cubeview";
import { setTileFaceState } from "./render";
import { renderVoiceEditor } from "./voice-editor";

export const AGENTVOICE_CATALOG_URL = "/library/agentvoice/assets.json";
export const AGENTVOICE_PAGE_SIZE = 6;
const APPEARANCE_PAGE = 6;
declare const __AGENTVOICE_AUDIO__: Record<string, { url: string; preview: boolean; bitdot?: boolean }>;
declare const __AGENTVOICE_CUBES__: Record<string, { url: string; cube: string; uid: string; duration: number }>;
declare const __AGENTVOICE_PROFILES__: Record<string, {
  url: string; direction: string; text: string; engine: string; voice: string; duration: number;
}>;

export interface Appearance {
  start_s: number;
  end_s: number;
}

export interface AgentVoiceRow {
  set: string;
  alias: string;
  speaker_id?: string;
  legacy_id: string;
  status: string;
  reason?: string;
  appearance_count: number;
  total_s: number;
  appearances: Appearance[];
  clip_uid?: string;
  spectrogram_uid?: string;
  cube_uid?: string;
  spectrogram_reason?: string;
}

export interface AgentVoiceSource {
  set: string;
  schema: string;
  method: string;
  recording_duration_s: number;
  voice_count: number;
}

export interface AgentVoiceCatalogDoc {
  sources: AgentVoiceSource[];
  voices: AgentVoiceRow[];
  assets: unknown[];
}

export interface AgentVoiceModel {
  key: string;
  set: string;
  alias: string;
  status: "ok" | "unavailable";
  reason: string;
  appearances: Appearance[];
  /** Appearance spans inside the combined-excerpt WAV (body.segments), same order. */
  segments: Appearance[];
  totalS: number;
  recordingS: number;
  clip: AssetEnvelope | null;
  spectrogram: AssetEnvelope | null;
  cube: AssetEnvelope | null;
}

const num = (value: unknown, fallback = 0): number => (typeof value === "number" && Number.isFinite(value) ? value : fallback);

function spans(value: unknown): Appearance[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => ({ start_s: num((item as Appearance)?.start_s, NaN), end_s: num((item as Appearance)?.end_s, NaN) }))
    .filter((item) => Number.isFinite(item.start_s) && Number.isFinite(item.end_s) && item.end_s > item.start_s);
}

function safeAsset(value: unknown): value is AssetEnvelope {
  const asset = value as Partial<AssetEnvelope> | null;
  if (!asset || typeof asset !== "object" || !isUid(asset.uid) || typeof asset.kind !== "string") return false;
  if (!asset.uid.startsWith(`ga:${asset.kind}:`) || !Array.isArray(asset.media) || !Array.isArray(asset.src)) return false;
  try {
    asset.media.forEach((item) => checkMediaPath(item.path));
  } catch {
    return false;
  }
  return asset.src.every((uid) => isUid(uid));
}

/** One model per catalog voice row, largest total time first (Yumlog's order). Pure; no DOM. */
export function agentVoiceModels(doc: AgentVoiceCatalogDoc | null): AgentVoiceModel[] {
  if (!doc || !Array.isArray(doc.voices)) return [];
  const assets = (Array.isArray(doc.assets) ? doc.assets : []).filter(safeAsset);
  const byUid = new Map(assets.map((asset) => [asset.uid, asset]));
  const recording = new Map((doc.sources ?? []).map((source) => [source.set, num(source.recording_duration_s)]));
  const pick = (uid: unknown, kind: string): AssetEnvelope | null => {
    const asset = typeof uid === "string" ? byUid.get(uid) : undefined;
    return asset && asset.kind === kind ? asset : null;
  };
  return doc.voices
    .map((row): AgentVoiceModel => {
      const clip = row.status === "ok" ? pick(row.clip_uid, "audio_clip") : null;
      const derived = (uid: unknown, kind: string) => {
        const asset = clip ? pick(uid, kind) : null;
        return asset && asset.src.length === 1 && asset.src[0] === clip?.uid ? asset : null;
      };
      return {
        key: `${row.set}-${row.alias}`,
        set: row.set,
        alias: row.alias,
        status: clip ? "ok" : "unavailable",
        reason: clip ? "" : row.reason ?? "No audio_clip asset for this voice.",
        appearances: spans(row.appearances),
        segments: spans(clip?.body?.segments),
        totalS: num(row.total_s),
        recordingS: recording.get(row.set) ?? 0,
        clip,
        spectrogram: derived(row.spectrogram_uid, "spectrogram_2d"),
        cube: derived(row.cube_uid, "cube_ihdr"),
      };
    })
    .sort((a, b) => b.totalS - a.totalS || a.alias.localeCompare(b.alias));
}

export function pageCount(total: number, size: number): number {
  return Math.max(1, Math.ceil(total / Math.max(1, size)));
}

/** Seconds in the combined-excerpt WAV where appearance `index` starts. */
export function appearanceOffset(model: AgentVoiceModel, index: number): number | null {
  const segment = model.segments[index];
  return segment ? segment.start_s : null;
}

export function clock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const whole = Math.floor(seconds);
  return `${String(Math.floor(whole / 60)).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}`;
}

export function summaryLine(model: Pick<AgentVoiceModel, "appearances" | "totalS">): string {
  const n = model.appearances.length;
  return `${n} appearance${n === 1 ? "" : "s"} \u00b7 ${clock(model.totalS)} total`;
}

let pending: Promise<AgentVoiceCatalogDoc | null> | null = null;

export function loadAgentVoiceCatalog(): Promise<AgentVoiceCatalogDoc | null> {
  pending ??= fetch(AGENTVOICE_CATALOG_URL)
    .then((response) => (response.ok ? (response.json() as Promise<AgentVoiceCatalogDoc>) : null))
    .catch((error: unknown) => {
      pending = null;
      throw error;
    });
  return pending;
}

// ------------------------------------------------------------------ DOM

export type Placement = "agentvoice" | "audio";

export interface AgentVoiceOptions {
  onCopy?: (uid: string, copied: boolean) => void;
  /** Bind the voice's cube to the Cube tab (the WebGL viewport) with this tile's audio as its clock. */
  openCube?: (tileId: string, url: string, clipUid: string, label: string) => void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function tileId(model: AgentVoiceModel, placement: Placement): string {
  return `${placement === "audio" ? "audio-" : ""}av-${model.key}`;
}

function timeline(model: AgentVoiceModel): HTMLElement {
  const bar = el("div", "av-timeline");
  bar.setAttribute("role", "img");
  bar.setAttribute("aria-label", `${model.alias}: ${summaryLine(model)} across a ${clock(model.recordingS)} recording`);
  if (model.recordingS > 0) {
    for (const turn of model.appearances) {
      const mark = el("i");
      mark.style.left = `${(100 * turn.start_s) / model.recordingS}%`;
      mark.style.width = `${Math.max(0.35, (100 * (turn.end_s - turn.start_s)) / model.recordingS)}%`;
      bar.append(mark);
    }
  }
  return bar;
}

/** Mirror the existing media element. Moving or cloning the element would restart playback. */
export function backTransport(audio: HTMLAudioElement, label: string, hint: number) {
  const key = audio.dataset.clipId!;
  const row = el("div", "transport");
  const toggle = el("button", "", "Play");
  const time = el("span", "transport-time");
  const scrub = el("input", "");
  scrub.type = "range"; scrub.min = "0"; scrub.max = "1000"; scrub.value = "0";
  scrub.setAttribute("aria-label", "Scrub " + label);
  const duration = () => Number.isFinite(audio.duration) && audio.duration > 0
    ? audio.duration : Number(audio.dataset.duration) || hint;
  const sync = () => {
    toggle.textContent = audio.paused ? "Play" : "Pause";
    toggle.disabled = scrub.disabled = !audio.src || !!audio.error;
    time.textContent = formatClock(audio.currentTime, true) + " / " + formatClock(duration(), true);
    if (!scrub.matches(":active")) scrub.value = String(1000 * audio.currentTime / (duration() || 1));
  };
  toggle.onclick = event => {
    event.stopPropagation();
    if (audio.paused) void playClip(key, "user");
    else pauseClip(key);
  };
  scrub.oninput = () => { void seekClip(key, duration() * scrub.valueAsNumber / 1000); };
  for (const name of ["loadedmetadata","durationchange","timeupdate","play","pause","seeked","ended","error"]) {
    audio.addEventListener(name, sync);
  }
  sync();
  row.append(toggle, time, scrub);
  const editor = audio.closest(".voice-editor")?.querySelector<HTMLButtonElement>("[data-voice-open]");
  if (editor) {
    const eq = el("button", "", "EQ");
    eq.type = "button";
    eq.title = "Open the full 3D equalizer";
    eq.onclick = event => { event.stopPropagation(); editor.click(); };
    row.append(eq);
  }
  return row;
}

/** The voice's cube drawn from its own cube JSON, with the time slice on this tile's audio clock. */
function miniCube(model: AgentVoiceModel, audio: HTMLAudioElement | null, id: string, options: AgentVoiceOptions): TileCube {
  const url = model.cube ? mediaUrl(model.cube, "cube_json") : null;
  return createTileCube({
    url: model.cube && model.clip ? url : null, uid: model.cube?.uid, audio: () => audio, interactive: true,
    unavailable: `No cube \u2014 ${model.status === "ok" ? "no cube was computed for this voice." : "this voice has no WAV."}`,
    open: url ? () => options.openCube?.(id, url, model.clip?.uid ?? "", model.alias) : undefined,
  });
}

function appearanceList(model: AgentVoiceModel, id: string): HTMLElement {
  const wrap = el("div", "av-appearances");
  let page = 0;
  const pages = pageCount(model.appearances.length, APPEARANCE_PAGE);
  const list = el("ol", "av-appearance-list");
  const pager = el("div", "av-pager");
  const prev = el("button", "", "\u2039");
  const next = el("button", "", "\u203a");
  const where = el("span", "av-page");
  prev.type = next.type = "button";
  prev.setAttribute("aria-label", `Previous appearances of ${model.alias}`);
  next.setAttribute("aria-label", `Next appearances of ${model.alias}`);
  const show = () => {
    list.replaceChildren();
    list.start = page * APPEARANCE_PAGE + 1;
    model.appearances.slice(page * APPEARANCE_PAGE, (page + 1) * APPEARANCE_PAGE).forEach((turn, offset) => {
      const index = page * APPEARANCE_PAGE + offset;
      const item = el("li");
      const go = el("button", "av-appearance", `${clock(turn.start_s)}\u2013${clock(turn.end_s)}`);
      go.type = "button";
      const at = appearanceOffset(model, index);
      go.disabled = at === null || model.status !== "ok";
      go.title = at === null ? "No WAV for this voice" : `Recording ${clock(turn.start_s)}; plays from ${clock(at)} in the combined excerpts`;
      go.addEventListener("click", (event) => {
        event.stopPropagation();
        if (at === null) return;
        void seekClip(id, at).then(() => playClip(id, "user"));
      });
      item.append(go);
      list.append(item);
    });
    where.textContent = `${page + 1} / ${pages}`;
    prev.disabled = page === 0;
    next.disabled = page + 1 >= pages;
  };
  prev.addEventListener("click", (event) => {
    event.stopPropagation();
    page = Math.max(0, page - 1);
    show();
  });
  next.addEventListener("click", (event) => {
    event.stopPropagation();
    page = Math.min(pages - 1, page + 1);
    show();
  });
  pager.append(prev, where, next);
  wrap.append(el("p", "av-hint", "Appearances in the source recording"), list);
  if (pages > 1) wrap.append(pager);
  show();
  return wrap;
}

/** One AgentVoice flipcard livetile. Faces: voice (front), cube (back: cube + appearances). */
export function renderAgentVoiceTile(model: AgentVoiceModel, placement: Placement, options: AgentVoiceOptions = {}): HTMLElement {
  const id = tileId(model, placement);
  const article = el("article", "card livetile agentvoice-tile");
  article.tabIndex = -1;
  article.dataset.id = id;
  article.dataset.kind = "AgentVoice";
  article.dataset.placement = placement;
  article.dataset.voice = model.alias;
  article.dataset.status = model.status;
  if (model.clip) article.dataset.clipUid = model.clip.uid;
  if (model.spectrogram) article.dataset.spectrogramUid = model.spectrogram.uid;
  if (model.cube) article.dataset.cubeUid = model.cube.uid;
  article.setAttribute("aria-label", `AgentVoice: ${model.alias}`);

  const flip = el("div", "flip");
  const front = el("div", "face front");
  front.dataset.faceId = "voice";
  const row = el("div", "live-row");
  row.append(el("div", "kind", "AgentVoice"));
  const original = model.clip && mediaUrl(model.clip, "wav");
  const media = model.clip && (typeof __AGENTVOICE_AUDIO__ === "undefined"
    ? (original ? { url: original, preview: false, bitdot: false } : null)
    : __AGENTVOICE_AUDIO__[model.clip.uid]);
  const previewLabel = media?.bitdot ? "Bitdot preview" : "Spectrogram preview";
  const badge = el("span", media ? "live-mark" : "live-mark is-unavailable",
    media?.preview ? previewLabel : media ? "Original WAV" : "Unavailable");
  article.dataset.audioSource = media?.preview ? "spectrogram" : media ? "original" : "missing";
  if (model.clip && !media) article.dataset.status = "wav-missing";
  row.append(badge);
  front.append(row, el("h2", "", model.alias));
  const profile = typeof __AGENTVOICE_PROFILES__ === "undefined" ? undefined : __AGENTVOICE_PROFILES__[model.alias];
  const agent = { id: "agentvoice:" + model.set + ":" + model.alias, name: model.alias, voice: profile?.voice };
  const editor = renderVoiceEditor({
    key: agent.id, label: model.alias, personaId: model.alias,
    sample: profile ? { url: profile.url, label: model.alias, kind: "synthesized", text: profile.text, engine: profile.engine, voice: profile.voice }
      : media ? { url: media.url, label: model.alias, kind: media.preview ? "reconstructed" : "recorded" } : undefined,
  });
  front.append(editor);
  const archive = el("details", "av-archive");
  archive.append(el("summary", "", "Source recording + analysis"), badge);
  row.append(el("span", "live-mark", profile ? "Voice profile" : "Casting sample"));
  front.append(archive);
  if (profile) {
    article.dataset.voiceProfile = profile.voice;
    archive.append(el("p", "av-summary", profile.direction),
      renderTransport("profile-" + id, profile.url, profile.duration, { label: model.alias + " profile", queue: "profile", profile: agent }),
      el("p", "av-profile-script", profile.text), el("p", "av-hint", profile.engine + " · " + profile.voice));
  }
  if (model.clip) {
    const identity = el("div", "clip-identity");
    const mark = glyphMark(model.clip.uid, { role: "clip" });
    const code = el("code", "clip-uid", model.clip.uid);
    const copy = copyUidButton(model.clip.uid, { label: "Copy uid", onCopy: options.onCopy });
    if (mark) identity.append(mark);
    identity.append(code);
    if (copy) identity.append(copy);
    archive.append(identity);
  }
  archive.append(el("p", "av-summary", summaryLine(model)), timeline(model));
  let audio: HTMLAudioElement | null = null;
  if (model.clip) {
    const transport = renderTransport(id, media?.url, num(model.clip.body?.duration_s), { label: model.alias + " source", queue: "source", profile: agent });
    audio = transport.querySelector("audio");
    if (audio) audio.preload = "none";
    audio?.addEventListener("error", () => {
      badge.textContent = "WAV missing";
      badge.classList.add("is-unavailable");
      article.dataset.status = "wav-missing";
    });
    const hint = media?.bitdot ? "Spectrogram reconstruction with inverse-HDR cleanup."
      : media?.preview ? "Approximate audio reconstructed from frequency bands."
      : media ? "Combined source excerpts" : "Audio unavailable in this library.";
    archive.append(el("p", "av-hint", hint), transport);
    archive.append(model.spectrogram ? spectrogramStrip(model.spectrogram, model.clip, audio, media?.preview ? previewLabel : undefined).root : emptyStrip("no spectrogram was computed for this voice."));
  } else {
    archive.append(el("p", "av-reason", model.reason));
    archive.append(emptyStrip("this voice has no recording."));
  }

  const back = el("div", "face back");
  back.dataset.faceId = "cube";
  const header = el("div", "av-back-header");
  header.append(el("strong", "", model.alias));
  const source = el("div", "av-back-panel");
  const originalCube = miniCube(model, audio, id, options);
  if (audio && originalCube.root.dataset.cubeUrl) audio.dataset.cubeUrl = originalCube.root.dataset.cubeUrl;
  source.append(originalCube.root);
  if (audio) source.append(backTransport(audio, model.alias + " source", model.totalS));
  source.append(appearanceList(model, id));
  let cube = originalCube;
  const sample = typeof __AGENTVOICE_CUBES__ === "undefined" ? undefined : __AGENTVOICE_CUBES__[model.alias];
  back.append(header, source);
  if (sample) {
    const casting = el("div", "av-back-panel");
    const track = editor.querySelector("audio")!;
    track.dataset.cubeUrl = sample.cube;
    const key = track.dataset.clipId!;
    const player = backTransport(track, model.alias + " casting", sample.duration);
    const castingCube = createTileCube({
      url: sample.cube, audio: () => track, interactive: true, spectrumWav: sample.url,
      open: () => options.openCube?.(key, sample.cube, sample.uid, model.alias + " casting sample"),
    });
    casting.dataset.id = key;
    casting.dataset.wavUrl = sample.url;
    casting.append(castingCube.root, player);
    back.append(casting);
    const castButton = el("button", "", "Casting · 8");
    const sourceButton = el("button", "", "Source");
    castButton.title = "Casting sample analysis · time slice follows editor playback, scaled to its duration";
    sourceButton.title = "Archived source analysis and appearances";
    header.append(castButton, sourceButton);
    function switchPanel(original: boolean) {
      source.hidden = !original;
      casting.hidden = original;
      castButton.setAttribute("aria-pressed", String(!original));
      sourceButton.setAttribute("aria-pressed", String(original));
      cube = original ? originalCube : castingCube;
      if (article.dataset.faceIndex === "1") cube.start();
    }
    castButton.onclick = event => { event.stopPropagation(); if (audio) pauseClip(id); switchPanel(false); };
    sourceButton.onclick = event => { event.stopPropagation(); pauseClip(key); switchPanel(true); };
    switchPanel(false);
  }
  flip.append(front, back);
  article.append(flip);

  const faces = { ids: ["voice", "cube"], names: ["Voice", "Interactive cube and appearances"] };
  const glyph = model.clip
    ? flipGlyph(model.clip.uid, () => {
        const next = article.dataset.faceIndex === "1" ? 0 : 1;
        if (next === 1) cube.start();
        setTileFaceState(article, { face_index: next, ...faces });
      })
    : null;
  const button = el("button", "av-flip", "Interactive cube");
  button.type = "button";
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const next = article.dataset.faceIndex === "1" ? 0 : 1;
    if (next === 1) cube.start();
    setTileFaceState(article, { face_index: next, ...faces });
  });
  const backButton = el("button", "av-flip", "Flip to voice");
  backButton.type = "button";
  backButton.addEventListener("click", (event) => {
    event.stopPropagation();
    setTileFaceState(article, { face_index: 0, ...faces });
  });
  front.append(button);
  back.append(backButton);
  if (glyph) article.append(glyph);
  setTileFaceState(article, { face_index: 0, ...faces });
  return article;
}

/** Flip an AgentVoice tile from outside (dev hooks, screenshots). */
export function flipAgentVoiceTile(board: HTMLElement, id: string, faceIndex: 0 | 1): boolean {
  const tile = board.querySelector<HTMLElement>(`.agentvoice-tile[data-id="${CSS.escape(id)}"]`);
  const button = tile?.querySelector<HTMLButtonElement>(faceIndex === 1 ? ".face.front .av-flip" : ".face.back .av-flip");
  if (!tile || !button) return false;
  if ((tile.dataset.faceIndex === "1") !== (faceIndex === 1)) button.click();
  return true;
}

/** Fill the AgentVoice slide and the Audio tab's AgentVoice slide, one page of tiles at a time. */
export function fillAgentVoiceSlides(board: HTMLElement, doc: AgentVoiceCatalogDoc | null, options: AgentVoiceOptions = {}): number {
  const models = agentVoiceModels(doc);
  board.querySelectorAll<HTMLElement>("[data-agentvoice-slot]").forEach((slot) => {
    const placement = (slot.dataset.agentvoiceSlot === "audio" ? "audio" : "agentvoice") as Placement;
    const section = slot.closest<HTMLElement>(".slide");
    const status = section?.querySelector<HTMLElement>(".slide-banner p");
    slot.replaceChildren();
    if (!doc) {
      slot.append(el("p", "av-empty", "AgentVoice catalog did not load (/library/agentvoice/assets.json)."));
      return;
    }
    if (models.length === 0) {
      slot.append(el("p", "av-empty", "No AgentVoice set imported yet. Run python -m gen_audio.cli.agent_voices import."));
      return;
    }
    const tiles = models.map((model) => renderAgentVoiceTile(model, placement, options));
    const pages = pageCount(tiles.length, AGENTVOICE_PAGE_SIZE);
    let page = 0;
    const originals = tiles.filter(tile => tile.dataset.audioSource === "original").length;
    const previews = tiles.filter(tile => tile.dataset.audioSource === "spectrogram").length;
    const profileCount = tiles.filter(tile => tile.dataset.voiceProfile).length;
    const pager = el("span", "av-slide-pager");
    const prev = el("button", "", "\u2039 Prev");
    const next = el("button", "", "Next \u203a");
    const where = el("span", "av-page");
    prev.type = next.type = "button";
    const show = () => {
      tiles.forEach((tile, index) => {
        tile.hidden = Math.floor(index / AGENTVOICE_PAGE_SIZE) !== page;
      });
      where.textContent = `Page ${page + 1} of ${pages}`;
      prev.disabled = page === 0;
      next.disabled = page + 1 >= pages;
      slot.dataset.page = String(page);
    };
    prev.addEventListener("click", () => {
      page = Math.max(0, page - 1);
      show();
    });
    next.addEventListener("click", () => {
      page = Math.min(pages - 1, page + 1);
      show();
    });
    pager.append(prev, where, next);
    const sets = [...new Set(models.map((model) => model.set))].join(", ");
    if (status) status.textContent = `${models.length} Yumlog Studio voices (${sets}) · ${originals} original WAVs · ${previews} spectrogram previews` +
      (profileCount ? ` · ${profileCount} generated profiles` : "");
    section?.querySelector(".slide-banner")?.append(pager);
    slot.append(...tiles);
    slot.dataset.count = String(tiles.length);
    show();
  });
  return models.length;
}
