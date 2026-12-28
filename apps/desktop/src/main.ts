import releaseDoc from "../../../schemas/examples/viewport.release.json";
import {
  bindCompareCube,
  fitCube,
  setCubeSpectrum,
  bindCube,
  boundCubeUrl,
  clearCube,
  cubeNameFromUrl,
  exitCompare,
  getCubeMeta,
  isCompareOn,
  isSemanticCube,
  loadSemanticCube,
  semanticCubeCaption,
  loadCompareCube,
  loadCube,
  onCubeClock,
  rebuildLayerMatrixUi,
  setCubeCameraPreset,
  setCubeScrub,
  unbindCube,
  zoomCube,
} from "./cubeview";
import { getClipAudio, isClipPlaying, seekActiveFraction, seekClipFraction, setCubeClockClip } from "./playback";
import { applyClipNames, harvestNames } from "./library-meta";
import { bindFloatingPlayback, pauseClip, playClip, releaseAllSeekBlobs, releaseDetachedTransports, renderTransport, seekClipOutcome, setUserPlayReporter } from "./playback";
import {
  assetResolveFailure,
  consumeMcpControlStream,
  controlPlayOrigin,
  controlBackoffMs,
  controlDisconnectedNotice,
  fetchLibraryBlob,
  McpFailureCounter,
  mcpOriginFromStatus,
  noteAssetResolveFailure,
  noteMcpLookupError,
  postMcp,
  reportAsync,
  seekReportControl,
  setReportSink,
  surfaceUiError,
  userPlayControl,
} from "./play-control";
import { projectSemanticCube } from "./semantic-cube";
import { bindSemanticCubePanel } from "./semantic-cube-panel";
import { loadLibraryCatalog, mediaUrl, sourceSha256, type LibraryCatalog } from "./library-assets";
import { decorateLibraryTiles, decorateSavedTile } from "./livestrip";
import { releaseDetachedActorTracks, setActorTrackLoader } from "./clip-tracks";
import { releaseDetachedTileCubes, setTileCubeOpener, setSavedCubeLoader } from "./tile-cube";
import { fillAgentVoiceSlides, flipAgentVoiceTile, loadAgentVoiceCatalog } from "./agentvoice";
import { profilePreview, type ProfilePreview, type VoiceSelection } from "./profiles";
import {
  announceCopy,
  applyCardOp,
  applyProfileUpdate,
  fillCubeGlyph,
  fillModelCubes,
  bindSlideScroll,
  setFaceRequester,
  goToSlide,
  goToSlideId,
  isSnapping,
  moveFocus,
  moveSlide,
  renderBoard,
  mountSavedClip,
  setCardFace,
  setCardFlip,
  showRejected,
  slideForLayer,
  slides,
  wikiSections,
} from "./render";
import { slideKey } from "./snap";
import { applySidepane, bindStudio, promptNote, promptText, readSelection, type StudioSelection } from "./studio";
import { voiceById } from "./catalog";
import { drawCube, drawSpectrogram, makeFixture, play } from "./signal";
import { CUBE_CONTROL_OP, createCubeModeController, type CubeCompareState, type ToolReply } from "./cube-mode";
import { CONNECTOR_MODES, validateViewport, type ViewportDocument } from "./validate";
import { waveformSpectrum } from "./video-spectrum";
import { bindVideo, type VideoClip } from "./video";
import { releaseDetachedVoiceEditors, setPerformanceCatalogLoader, setVoiceSynthesizer } from "./voice-editor";
import { setVoiceFetch } from "./voice-audio";

function required(id: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(id);
  if (!node) throw new Error(`missing ${id}`);
  return node;
}

/**
 * Release builds boot the real Library deck (viewport.release.json) directly
 * with zero dev-fixture imports or Vite Rolldown fixture chunks.
 */
const loadShippedDocument = async (): Promise<ViewportDocument> => releaseDoc as ViewportDocument;
const loadDevAssets = async (): Promise<unknown[]> => [];

const board = required("#board");
document.addEventListener("gen-audio:floating-open-slide", (event) => {
  const slideId = (event as CustomEvent<{ slideId?: string }>).detail?.slideId;
  if (slideId) goToSlideId(board, slideId);
});
setTileCubeOpener((url, id) => reportAsync(openCube(url, id), "cube"));
new MutationObserver(() => { releaseDetachedVoiceEditors(); releaseDetachedActorTracks(); releaseDetachedTileCubes(); }).observe(board, { childList: true, subtree: true });
const empty = required("#empty");
const status = required("#status");
setReportSink((message) => {
  status.textContent = message;
});
// Window->MCP failures are counted on McpFailureCounter and mirrored to
// <html data-mcp-failures>. viewport_get (resyncViewport) is the MCP-readable
// status. A failed address lookup, library fetch, or asset_resolve is counted
// and shown; none of those failures is swallowed.
const mcpFailures = new McpFailureCounter(undefined, (snapshot) => {
  document.documentElement.dataset.mcpFailures = JSON.stringify(snapshot);
});
const fixture = makeFixture();
let selection: VoiceSelection = {
  engineId: "",
  engineTitle: "",
  agents: ["alice"],
  voice: "kokoro_onnx",
  durationMin: 3,
};
let activePreview: ProfilePreview = profilePreview(selection);
let controlCursor = 0;
const seenControl = new Set<number>();
let libraryCatalog: LibraryCatalog | null = null;
let mcpOrigin = "http://127.0.0.1:8765";
let mcpToken: string | null = null;
let controlAttempt = 0;

function failUi(error: unknown, where: string): void {
  status.textContent = surfaceUiError(error, where);
}

/** The gap listener and a skipped control seq both resync through this. */
let controlResync: () => Promise<unknown> = () => resyncViewport();

function onControlGap(): Promise<unknown> {
  return reportAsync(controlResync(), "viewport");
}

/** Test seam. Production leaves the real viewport_get resync in place. */
export function setControlResyncForTest(work: (() => Promise<unknown>) | null): void {
  controlResync = work ?? (() => resyncViewport());
}

/**
 * Paint a catalog load. The rejection lands here: loadLibraryCatalog does not
 * swallow it, so removing this catch leaves the failure unlogged.
 */
export function presentLibraryCatalog(work: Promise<LibraryCatalog | null>): void {
  void work
    .then((catalog) => {
      libraryCatalog = catalog;
      decorateLibraryTiles(board, catalog, { onCopy: announceCopy });
      fillModelCubes(board, catalog, {
        openCube: (url, source) => reportAsync(openCube(url, source), "cube"),
        selectTile,
      });
      refreshVideoTiles();
      refreshCubeSources();
      const preferred = cubeClipId && cubeSources().find(item => item.clipId === cubeClipId);
      if (!isSemanticCube() && preferred && boundCubeUrl() && preferred.url !== boundCubeUrl()) {
        reportAsync(bindCubeSource(preferred.clipId, preferred.url, "default"), "cube catalog update");
      }
      syncCubeChrome();
    })
    .catch((error: unknown) => failUi(error, "library catalog"));
}

/** AgentVoice slides (Yumlog Studio voices): filled from /library/agentvoice/assets.json. */
function presentAgentVoices(): void {
  void loadAgentVoiceCatalog()
    .then((doc) => {
      const count = fillAgentVoiceSlides(board, doc, {
        onCopy: announceCopy,
        openCube: (tileId, url, uid, label) => reportAsync(openAgentVoiceCube(tileId, url, uid, label), "cube"),
      });
      document.documentElement.dataset.agentvoices = String(count);
    })
    .catch((error: unknown) => {
      fillAgentVoiceSlides(board, null);
      failUi(error, "AgentVoice catalog");
    });
}

/** Bind an AgentVoice cube to the Cube tab; that tile's audio drives the slice. */
async function openAgentVoiceCube(tileId: string, url: string, uid: string, label: string): Promise<void> {
  goToSlideId(board, "spatial");
  cubeBindSeq += 1;
  const seq = cubeBindSeq;
  cubeClipId = tileId;
  noCubeClipId = "";
  setCubeClockClip(tileId, uid || null);
  const message = await loadCube(url);
  if (seq !== cubeBindSeq) return;
  refreshCubeFloor(tileId, seq);
  const caption = document.querySelector<HTMLElement>("#cube-caption");
  if (caption) caption.textContent = `AgentVoice ${label}: ${message}`;
  syncCubeChrome();
  status.textContent = `Cube tab bound (AgentVoice ${label}).`;
}

/** Dev/screenshot hook: flip an AgentVoice tile without synthetic input. */
(window as unknown as { genAudioAgentVoice?: unknown }).genAudioAgentVoice = {
  flip: (tileId: string, face: 0 | 1) => flipAgentVoiceTile(board, tileId, face),
  goTo: (slideId: string) => goToSlideId(board, slideId),
};

/** One control-stream frame. A bad frame is counted and shown; the stream stays up. */
export function acceptControlFrame(data: string): void {
  try {
    const parsed = JSON.parse(data) as { seq?: number; op?: string; args?: Record<string, unknown> };
    if (typeof parsed.seq === "number" && parsed.seq > controlCursor + 1) {
      void onControlGap();
      return;
    }
    applyControl(parsed);
  } catch (error) {
    // Keep the stream. One bad frame must not look like a disconnect.
    mcpFailures.note("control_stream", "malformed");
    failUi(error, "control event");
  }
}

export async function discoverMcp(): Promise<string> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const reported = await invoke<{ addr?: string; token?: string | null; handshake_ok?: boolean }>("mcp_status");
    const found = mcpOriginFromStatus(reported, mcpOrigin, mcpFailures);
    mcpOrigin = found.origin;
    mcpToken = found.token;
    if (found.notice) status.textContent = found.notice;
  } catch (error) {
    if (import.meta.env?.DEV === true) {
      const explicitDev = (window as unknown as {
        __GEN_AUDIO_MCP__?: { addr?: string; token?: string };
      }).__GEN_AUDIO_MCP__;
      if (explicitDev) {
        const found = mcpOriginFromStatus(
          { ...explicitDev, handshake_ok: true },
          mcpOrigin,
          mcpFailures,
        );
        mcpOrigin = found.origin;
        mcpToken = found.token;
        if (found.notice) status.textContent = found.notice;
        return mcpOrigin;
      }
    }
    mcpToken = null;
    status.textContent = noteMcpLookupError(error, mcpOrigin, mcpFailures);
  }
  return mcpOrigin;
}

const mcpReady = discoverMcp();
/** Resolves once the first board (with the Cube stage) has rendered; bus events can arrive before that. */
let markBoardReady: () => void = () => {};
const boardReady = new Promise<void>((resolve) => {
  markBoardReady = resolve;
});

bindSlideScroll(board);
setFaceRequester((tileId, face) => { void applyFlipTool(tileId, face).catch(() => undefined); });

let modelRevision = 0;
const worker = document.querySelector<HTMLButtonElement>("#model-worker")!;
const receipt = document.querySelector<HTMLElement>("#loaded-model-id")!;
async function updateSelection(input: StudioSelection | FocusEvent, action?: "model_load" | "model_unload" | "model_status") {
  const refresh = "type" in input;
  if (refresh && !document.hidden && videoPanel) reportAsync(loadSavedVideoClips(), "saved clips");
  if (refresh && (worker.hidden || worker.disabled || document.hidden)) return;
  const next = refresh ? selection : input;
  if (refresh) action = "model_status";
  const changed = !!action || !modelRevision || next.voice !== selection.voice || receipt.textContent === next.voice;
  selection = next;
  if (!action && paintProfile()) status.textContent = activePreview.caption;
  if (!changed) return;
  const revision = ++modelRevision;
  const engine = next.voice;
  const resident = engine === "personaplex";
  worker.hidden = !resident;
  worker.textContent = "Check worker";
  worker.disabled = true;
  const command = action ?? (resident ? "model_status" : "list_engines");
  receipt.removeAttribute("title");
  if (voiceById(engine)?.preset) {
    receipt.textContent = engine === "vibevoice" ? "Local CPU · The 7B worker is separate." : "Local preset · Runs on request";
    return;
  }
  receipt.textContent = command === "model_load" ? "Loading worker…" : command === "model_unload" ? "Unloading worker…" : "Checking runtime…";
  try {
    const result = toolBody(await mcpCall(command, resident ? { engine } : {}));
    if (revision !== modelRevision) return;
    if (!resident) {
      const row = (result?.engines as Array<{id: string; status: string}> | undefined)?.find(item => item.id === engine);
      receipt.textContent = !row ? "Runtime status unavailable" : row.status === "library" ? "Pronunciation library" :
        row.status === "external" ? "External engine · runs on request" : row.status === "implemented" ? "Local adapter · runs on request" : row.status;
      return;
    }
    if (!result || result.engine !== engine || typeof result.loaded !== "boolean" || result.ok === false ||
        (command === "model_load" && !result.loaded) || (command === "model_unload" && result.loaded)) {
      if (Array.isArray(result?.errors)) {
        for (const error of result.errors) {
          if (typeof error?.message === "string" && error.message.trim()) throw new Error(error.message.trim().slice(0, 240));
        }
      }
      throw new Error(command === "model_status" ? "Worker unavailable · check local service" :
        command === "model_load" ? "Model load was not confirmed" : "Model unload was not confirmed");
    }
    if (result.loaded && (!Number.isSafeInteger(result.pid) || Number(result.pid) <= 0))
      throw new Error("Worker did not confirm a valid model process");
    const exec = result.execution as {backend?: string; precision?: string; hardware?: {name?: string}; torch_device?: string} | undefined;
    const details = [exec?.backend, exec?.precision, exec?.hardware?.name ?? exec?.torch_device].filter(value => typeof value === "string").join(" · ");
    receipt.textContent = result.loaded ? "Loaded · PID " + result.pid + (details ? " · " + details : "") : "Worker connected · " + String(result.phase ?? "unloaded");
    worker.textContent = result.loaded ? "Unload model" : "Load model";
    worker.onclick = () => { void updateSelection(selection, result.loaded ? "model_unload" : "model_load"); };
  } catch (error) {
    if (revision !== modelRevision) return;
    receipt.textContent = resident && error instanceof Error ? error.message.slice(0, 240) : "Runtime status unavailable";
    receipt.title = receipt.textContent;
    worker.textContent = "Retry";
    worker.onclick = () => { void updateSelection(selection, "model_status"); };
  } finally {
    if (revision === modelRevision) worker.disabled = false;
  }
}
bindStudio(board, status, updateSelection);
window.addEventListener("focus", updateSelection);

function show(documentIn: unknown): void {
  const error = validateViewport(documentIn, "release");
  if (error) {
    status.textContent = `Viewport rejected: ${error}`;
    showRejected(board, empty, error);
    return;
  }
  const doc = documentIn as ViewportDocument;
  videoPanel?.dispose();
  renderBoard(board, empty, doc, {
    onFlip: (tileId) => {
      void reportAsync(applyFlipTool(tileId), `flip ${tileId}`);
    },
  });
  // D: tiles this render removed give back their cached seek blob URLs.
  releaseDetachedTransports();
  paintProfile();
  bindCubeCanvas();
  bindVideoPanel();
  bindRename();
  reportAsync(harvestLibrary(), "library harvest");
  bindFloatingPlayback();
  presentLibraryCatalog(loadLibraryCatalog(loadDevAssets()));
  presentAgentVoices();
  const n = slides(board).length;
  if (status.dataset.control !== "disconnected") {
    status.textContent = `${doc.cards.length} tiles · ${n} AgentCards`;
  }
  requestAnimationFrame(() => goToSlide(board, 0));
  markBoardReady();
}

function paintProfile(): boolean {
  activePreview = profilePreview(selection);
  const panel = board.querySelector<HTMLElement>('[data-kind="SpectrogramPanel"]');
  const before = board.querySelector<HTMLCanvasElement>('[data-canvas="spec-before"]');
  const after = board.querySelector<HTMLCanvasElement>('[data-canvas="spec-after"]');
  const cube = board.querySelector<HTMLCanvasElement>('[data-canvas="cube"]');
  if (before) {
    drawSpectrogram(before, activePreview.before, activePreview.beforeTitle);
    before.dataset.profileKey = activePreview.key;
  }
  if (after) {
    drawSpectrogram(after, activePreview.after, activePreview.afterTitle);
    after.dataset.profileKey = activePreview.key;
  }
  panel?.querySelectorAll<HTMLElement>(".spec-title").forEach((node) => {
    node.textContent = activePreview.heading;
  });
  panel?.querySelectorAll<HTMLElement>(".spec-disclaimer").forEach((node) => {
    node.textContent = activePreview.caption;
  });
  if (panel) panel.dataset.profileKey = activePreview.key;
  if (cube && cube.dataset.painted !== "tone") {
    drawCube(cube, fixture);
    cube.dataset.painted = "tone";
  }
  board.querySelectorAll<HTMLButtonElement>("[data-action='play-profile']").forEach((node) => {
    node.onclick = () => play(activePreview.before);
  });
  return before !== null;
}

/** Default Cube-tab binding: the misaki\u2192kokoro Inverse-HDR cube (real WAV + cube JSON). */
const DEFAULT_CUBE_CLIP = "lib-misaki-kokoro";
let cubeClipId = "";
/** Set when focus binds the Cube tab to a clip that has no cube: the tab says so and borrows nothing. */
let noCubeClipId = "";
let cubeBindSeq = 0;

function clipUid(clipId: string): string | null {
  return libraryCatalog?.clipForTile(clipId)?.uid ?? savedVideoClips.get(clipId)?.uid ?? null;
}

function tileTitle(clipId: string): string {
  return libraryTile(clipId)?.querySelector("h2")?.textContent?.trim() || clipId;
}

function cubeSources(): Array<{ clipId: string; url: string; label: string }> {
  const sources = new Map<string, { clipId: string; url: string; label: string }>();
  for (const tile of board.querySelectorAll<HTMLElement>(".library-tile[data-cube-json]")) {
    const { id, cubeJson } = tile.dataset;
    if (id && cubeJson) sources.set(id, {
      clipId: id, url: cubeJson, label: `${tileTitle(id)} · ${cubeNameFromUrl(cubeJson)}`,
    });
  }
  for (const clip of savedVideoClips.values()) {
    if (clip.cube) sources.set(clip.id, { clipId: clip.id, url: clip.cube, label: clip.title });
  }
  return [...sources.values()];
}

function refreshCubeSources(): void {
  const select = document.querySelector<HTMLSelectElement>("#cube-source");
  if (!select) return;
  select.replaceChildren(...cubeSources().map(item => {
    const option = new Option(item.label, item.clipId);
    option.dataset.cubeJson = item.url;
    return option;
  }));
  if (isSemanticCube()) select.selectedIndex = -1;
  else if (cubeClipId) select.value = cubeClipId;
}

function syncCubeChrome(): void {
  const meta = getCubeMeta();
  const title = document.querySelector<HTMLElement>("#cube-title");
  if (title) {
    title.textContent = meta
      ? meta.title
      : noCubeClipId
        ? `No cube for this clip — ${tileTitle(noCubeClipId)}`
        : "Inverse-HDR cube \u2014 nothing bound";
  }
  const glyphSlot = document.querySelector<HTMLElement>("#cube-glyph");
  if (glyphSlot) {
    const cube = meta && libraryCatalog ? libraryCatalog.cubeForUrl(meta.url) : null;
    fillCubeGlyph(glyphSlot, cube?.uid ?? null, announceCopy);
  }
  const select = document.querySelector<HTMLSelectElement>("#cube-source");
  if (select) {
    if (isSemanticCube()) select.selectedIndex = -1;
    else if (cubeClipId) select.value = cubeClipId;
  }
  const compareToggle = document.querySelector<HTMLButtonElement>("#cube-compare-toggle");
  if (compareToggle) {
    compareToggle.setAttribute("aria-pressed", cubeMode.state().cube_mode === "compare" ? "true" : "false");
    const available = Boolean(compareCubeFor(cubeClipId));
    compareToggle.disabled = isSemanticCube() || (!isCompareOn() && !available);
    compareToggle.title = available || isCompareOn()
      ? "Library and pipeline formulas on the same WAV, one playback slice"
      : "No comparison cube for this clip in assets.json";
  }
  const play = document.querySelector<HTMLButtonElement>("#cube-play");
  if (play) {
    const tile = cubeClipId ? board.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(cubeClipId)}"]`) : null;
    play.disabled = isSemanticCube() || !(tile?.dataset.wavUrl || savedVideoClips.get(cubeClipId)?.wav || getClipAudio(cubeClipId)?.src);
    play.textContent = cubeClipId && isClipPlaying(cubeClipId) ? "Pause" : "Play";
  }
}

/** When the Cube tab opens with nothing bound, bind the default library cube. */
function ensureDefaultCube(): void {
  if (isSemanticCube() || boundCubeUrl() || noCubeClipId) return;
  const sources = cubeSources();
  const preferred = sources.find((item) => item.clipId === DEFAULT_CUBE_CLIP) ?? sources[0];
  if (!preferred) {
    clearCube("No library clip has cube JSON yet. Nothing is drawn.");
    return;
  }
  reportAsync(bindCubeSource(preferred.clipId, preferred.url, "default"), "cube");
}

let cubeFloorRequest: AbortController | undefined;
function refreshCubeFloor(clipId: string, seq: number): void {
  cubeFloorRequest?.abort();
  const request = new AbortController();
  cubeFloorRequest = request;
  const tile = board.querySelector<HTMLElement>(`:is(.card,.av-back-panel)[data-id="${CSS.escape(clipId)}"]`);
  const path = savedVideoClips.get(clipId)?.wav ?? tile?.dataset.wavUrl;
  const uid = clipUid(clipId);
  const spec = uid && libraryCatalog?.derivedFrom(uid, "spectrogram_2d");
  const png = spec ? mediaUrl(spec, "spectrogram_png") : null;
  if (!boundCubeUrl() || isSemanticCube()) return;
  const load = async () => {
    if (png && spec) {
      const image = new Image();
      image.src = png;
      try {
        await image.decode();
        if (request.signal.aborted || seq !== cubeBindSeq || !boundCubeUrl() || isSemanticCube()) return;
        const coverage = Number(spec.fields.covers_ms) / Number(spec.fields.duration_ms);
        if (coverage > 0 && Number.isFinite(coverage)) {
          setCubeSpectrum(image, Math.min(1, coverage), Number(spec.fields.covers_ms) / 1000);
          return;
        }
      } catch (error) {
        if (!path) throw error;
        console.warn("Cube spectrogram image unavailable, measuring WAV", error);
      }
    }
    if (!path || request.signal.aborted || seq !== cubeBindSeq) return;
    const blob = path.startsWith("/library/generated/") ? await nativeLibraryBlob(path)
      : await fetch(path, { signal: request.signal }).then(response => response.ok ? response.blob() : null);
    if (!blob || request.signal.aborted || seq !== cubeBindSeq) return;
    const texture = await waveformSpectrum(await blob.arrayBuffer(), request.signal);
    if (seq === cubeBindSeq && !request.signal.aborted && boundCubeUrl() && !isSemanticCube()) setCubeSpectrum(texture);
  };
  void load().catch(error => { if (!request.signal.aborted) failUi(error, "Cube spectrogram"); });
}

/** Bind a clip's Library cube to the Cube tab. False when a newer binding won. Never touches the Cube mode. */
async function loadBoundCube(clipId: string, url: string, source: string): Promise<boolean> {
  const seq = ++cubeBindSeq;
  cubeClipId = clipId;
  noCubeClipId = "";
  setCubeClockClip(clipId, clipUid(clipId));
  const caption = document.querySelector<HTMLElement>("#cube-caption");
  const nativeRead = url.startsWith("/library/generated/") ? async () => {
    const blob = await nativeLibraryBlob(url);
    if (!blob) throw new Error("Saved cube is unavailable.");
    return JSON.parse(await blob.text()) as unknown;
  } : undefined;
  const message = await loadCube(url, nativeRead);
  if (seq !== cubeBindSeq) return false; // a newer binding won
  refreshCubeFloor(clipId, seq);
  setCubeClockClip(clipId, clipUid(clipId));
  if (caption) caption.textContent = source === "default" ? message : `${source}: ${message}`;
  syncCubeChrome();
  return true;
}

async function bindCubeSource(clipId: string, url: string, source: string): Promise<void> {
  if (await loadBoundCube(clipId, url, source)) await followCubeMode(clipId);
}

/** Loading a cube drops the second pane. If Compare is on, follow the new clip through ui_cube (or leave Compare and say why). */
async function followCubeMode(clipId: string): Promise<void> {
  if (!clipId) {
    if (cubeMode.state().cube_mode === "compare") reportCubeMode(await cubeMode.request("single"));
    return;
  }
  const result = await cubeMode.rebound(clipId);
  if (result) reportCubeMode(result);
}

/** The bound clip's comparison cube envelope (release assets.json only; no stand-in). */
function compareCubeFor(clipId: string) {
  const uid = clipId ? clipUid(clipId) : null;
  return uid && libraryCatalog ? libraryCatalog.compareCubesFor(uid)[0] ?? null : null;
}

/**
 * Compare mode: the bound clip's Library cube beside the same WAV's
 * pipeline_r2 cube. Both slices follow the one cube clock (setCubeScrub),
 * which the bound clip's audio drives, so Play/Pause/Seek/scrub move both.
 */
async function enterCompare(pair: CubeCompareState): Promise<{ ok: true } | { ok: false; reason: string }> {
  const caption = document.querySelector<HTMLElement>("#cube-caption");
  const meta = getCubeMeta();
  const compare = compareCubeFor(cubeClipId);
  const url = compare ? mediaUrl(compare, "cube_json") : null;
  const bound = meta && libraryCatalog ? libraryCatalog.cubeForUrl(meta.url) : null;
  let refusal = "";
  if (!meta) refusal = "Bind a library cube before comparing.";
  else if (!compare || !url) refusal = `No comparison cube for ${cubeClipId || "this cube"} in assets.json. Nothing is drawn in its place.`;
  else if (compare.uid !== pair.right_cube_uid || bound?.uid !== pair.left_cube_uid) {
    refusal = `ui_cube named ${pair.left_cube_uid} | ${pair.right_cube_uid}, but this window has ${bound?.uid ?? "no catalog cube"} | ${compare.uid}. Not drawn.`;
  }
  if (refusal || !compare || !url || !meta) {
    exitCompare();
    if (caption) caption.textContent = refusal;
    syncCubeChrome();
    return { ok: false, reason: refusal };
  }
  const seq = cubeBindSeq;
  const result = await loadCompareCube(url, {
    primary: sourceSha256(bound),
    compare: sourceSha256(compare),
  });
  if (seq !== cubeBindSeq) return { ok: false, reason: "The bound cube changed while the comparison cube loaded." };
  if (caption) caption.textContent = result.ok ? result.message : result.reason;
  status.textContent = result.ok ? `Compare on: one slice follows ${cubeClipId}` : result.reason;
  if (result.ok) {
    // Two half-width cubes: fold the layer matrix away (the Layers button reopens it).
    const matrix = document.querySelector("#cube-layer-matrix");
    const layersToggle = document.querySelector<HTMLButtonElement>("#cube-matrix-toggle");
    if (matrix && !matrix.classList.contains("is-collapsed")) {
      matrix.classList.add("is-collapsed");
      if (layersToggle) {
        layersToggle.textContent = "Layers \u25b8";
        layersToggle.setAttribute("aria-expanded", "false");
      }
    }
  }
  syncCubeChrome();
  return result.ok ? { ok: true } : { ok: false, reason: result.reason };
}

/**
 * Cube tab mode (rule 5). The MCP server owns it (ui_cube / viewport_get);
 * the Compare button posts ui_cube like any agent, and the server's answer,
 * or its `cube` bus event, is applied through the controller's one setter.
 */
const cubeMode = createCubeModeController(
  {
    async enter(pair) {
      await boardReady;
      libraryCatalog ??= await loadLibraryCatalog(loadDevAssets());
      goToSlideId(board, "spatial");
      if (cubeClipId !== pair.tileId || !boundCubeUrl()) {
        const source = cubeSources().find((item) => item.clipId === pair.tileId);
        if (!source) return { ok: false, reason: `No library tile ${pair.tileId} with cube JSON on this board.` };
        if (!(await loadBoundCube(pair.tileId, source.url, "ui_cube"))) {
          return { ok: false, reason: "A newer cube binding won while Compare loaded." };
        }
      }
      return enterCompare(pair);
    },
    exit() {
      exitCompare();
      syncCubeChrome();
    },
  },
  async (name, args): Promise<ToolReply> => {
    const payload = await mcpCall(name, args);
    if (!payload) return null;
    const error = (payload as { error?: { message?: unknown } }).error;
    if (error) return { error: String(error.message ?? "MCP error") };
    const body = toolBody(payload);
    return body ? { body } : { error: `${name} returned no body` };
  },
);

function reportCubeMode(result: { ok: boolean; reason?: string; state: { cube_mode: string } }): void {
  syncCubeChrome();
  if (result.ok) return;
  const caption = document.querySelector<HTMLElement>("#cube-caption");
  if (caption && result.reason) caption.textContent = result.reason;
  // The disconnected-control notice outranks this line, as it does the board status.
  if (result.reason && status.dataset.control !== "disconnected") {
    status.textContent = `Cube mode stays ${result.state.cube_mode}: ${result.reason}`;
  }
}

/**
 * Play origin (C1): TS never rebinds the Cube tab or the shared clock on
 * Play. A UI Play click plays locally and posts
 * `ui_playback {action:"play", origin:"user"}` on the control bus; focus and
 * rebind belong to the Rust viewport reducer, not to this file.
 * Autoplay and other non-user starts use `playClip(..., "auto")` and change
 * nothing but the audio.
 */
window.addEventListener("pagehide", () => releaseAllSeekBlobs());

setUserPlayReporter((clipId) => {
  const request = userPlayControl(clipId);
  reportAsync(mcpCall(request.name, request.args), "play");
});

function libraryTile(clipId: string): HTMLElement | null {
  const escaped = CSS.escape(clipId);
  return (
    board.querySelector<HTMLElement>(`.library-tile[data-id="${escaped}"]`) ??
    board.querySelector<HTMLElement>(`.library-tile[data-uid="${escaped}"]`)
  );
}

function bindCubeToPlayingClip(clipId: string): void {
  if (isSemanticCube()) return;
  const tile = libraryTile(clipId);
  if (!tile) return;
  clipId = tile.dataset.id || clipId;
  const url = tile.dataset.cubeJson || "";
  if (url) {
    if (cubeClipId !== clipId || boundCubeUrl() !== url) reportAsync(bindCubeSource(clipId, url, "focus"), "cube");
    else setCubeClockClip(clipId, clipUid(clipId));
    return;
  }
  cubeBindSeq += 1;
  cubeClipId = clipId;
  noCubeClipId = clipId;
  setCubeClockClip(clipId, clipUid(clipId));
  clearCube(`No cube for this clip (${tileTitle(clipId)}). Nothing is drawn; another clip's cube is not borrowed.`);
  syncCubeChrome();
}

/** Mark the focused clip without scrolling the deck (the user is already looking at it, or asked over MCP). */
function focusClipTile(clipId: string): void {
  const tile = libraryTile(clipId);
  if (!tile) return;
  board.querySelectorAll<HTMLElement>(".card.is-selected").forEach((node) => node.classList.remove("is-selected"));
  tile.classList.add("is-selected");
}

function bindCubeCanvas(): void {
  const canvas = document.querySelector<HTMLCanvasElement>("#cube-viewport");
  if (!canvas) {
    unbindCube(); // stage gone: drop the old canvas's window/DPR listeners
    return;
  }
  if (canvas.dataset.bound === "1") return;
  canvas.dataset.bound = "1";
  document.querySelector("#cube-fit")?.addEventListener("click", fitCube);
  for (const preset of ["start", "end", "above", "through", "rotated", "exploded", "below", "cards", "words", "off"] as const) {
    document.querySelector("#cube-view-" + preset)?.addEventListener("click", () => setCubeCameraPreset(preset));
  }
  document.querySelector("#cube-zoom-in")?.addEventListener("click", () => zoomCube(1.35));
  document.querySelector("#cube-zoom-out")?.addEventListener("click", () => zoomCube(0.74));
  bindCube(canvas, document.querySelector<HTMLCanvasElement>("#cube-labels"));
  const compareCanvas = document.querySelector<HTMLCanvasElement>("#cube-compare-viewport");
  if (compareCanvas) bindCompareCube(compareCanvas, document.querySelector<HTMLCanvasElement>("#cube-compare-labels"));
  // Same path as an agent: post ui_cube, apply what the server returns.
  document.querySelector<HTMLButtonElement>("#cube-compare-toggle")?.addEventListener("click", () => {
    const next = cubeMode.state().cube_mode === "compare" ? "single" : "compare";
    void cubeMode.request(next, cubeClipId || null).then(reportCubeMode);
  });
  rebuildLayerMatrixUi();
  const picker = document.querySelector<HTMLElement>(".cube-picker");
  if (picker) bindSemanticCubePanel(picker, (value, current) => projectSemanticCube(value, async args => {
    const payload = await mcpCall("semantic_cube_project", args);
    const error = (payload as { error?: { message?: unknown } } | null)?.error;
    if (error) throw new Error(String(error.message ?? "Metric cube refused"));
    const body = toolBody(payload);
    if (!body) throw new Error("Native semantic projection unavailable");
    return body;
  }, current), async (result, current) => {
    const before = cubeBindSeq;
    if (!current()) return;
    if (cubeMode.state().cube_mode === "compare") {
      const ended = await cubeMode.request("single");
      if (!ended.ok) throw new Error(ended.reason);
    }
    if (!current() || before !== cubeBindSeq) throw new Error("Cube binding changed while applying metrics");
    cubeBindSeq++;
    cubeClipId = "";
    noCubeClipId = "";
    setCubeClockClip(null);
    const message = loadSemanticCube(result);
    const caption = document.querySelector<HTMLElement>("#cube-caption");
    if (caption) caption.textContent = message;
    syncCubeChrome();
  });
  const select = document.querySelector<HTMLSelectElement>("#cube-source");
  if (select) {
    refreshCubeSources();
    select.addEventListener("change", () => {
      const option = select.selectedOptions[0];
      if (option?.dataset.cubeJson) reportAsync(bindCubeSource(option.value, option.dataset.cubeJson, option.value), "cube");
    });
  }
  const layersToggle = document.querySelector<HTMLButtonElement>("#cube-matrix-toggle");
  layersToggle?.addEventListener("click", () => {
    const collapsed = document.querySelector("#cube-layer-matrix")?.classList.toggle("is-collapsed") ?? false;
    layersToggle.textContent = collapsed ? "Layers \u25b8" : "Layers \u25be";
    layersToggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
  });
  document.querySelector<HTMLButtonElement>("#cube-play")?.addEventListener("click", () => {
    if (!cubeClipId) return;
    const action = isClipPlaying(cubeClipId) ? pauseClip(cubeClipId) : null;
    if (action) {
      syncCubeChrome();
      return;
    }
    const clipId = cubeClipId;
    setCubeClockClip(clipId, clipUid(clipId));
    const request = userPlayControl(clipId);
    reportAsync(mcpCall(request.name, request.args), "play");
    void loadSavedClipAudio(clipId).then(() => cubeClipId === clipId ? playClip(clipId, "user") : "superseded")
      .then((result) => {
        status.textContent = result === "playing" ? `Cube live clock follows ${cubeClipId}` : result;
        syncCubeChrome();
      })
      .catch((error: unknown) => failUi(error, "play"));
  });
  document.querySelector("#cube-scrub")?.addEventListener("input", (event) => {
    const input = event.target as HTMLInputElement;
    const fraction = Number(input.value) / 1000;
    // ONE clock: scrubber seeks library audio AND slices cube layers.
    setCubeScrub(fraction);
    if (isSemanticCube()) return;
    void (cubeClipId ? seekClipFraction(cubeClipId, fraction) : seekActiveFraction(fraction))
      .then((seeked) => {
        if (seeked !== "no player" && seeked !== "superseded") status.textContent = `Shared clock ${Math.round(fraction * 100)}% \u00b7 ${seeked}`;
      })
      .catch((error: unknown) => failUi(error, "seek"));
  });
  onCubeClock((fraction) => {
    const fp = document.querySelector<HTMLInputElement>("#fp-scrub");
    if (fp && !fp.matches(":active")) fp.value = String(Math.round(fraction * 1000));
  });
  const spatial = canvas.closest<HTMLElement>(".slide");
  if (spatial && typeof IntersectionObserver !== "undefined") {
    new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          ensureDefaultCube();
          syncCubeChrome();
        }
      },
      { root: board, threshold: 0.5 },
    ).observe(spatial);
  }
  // Re-render keeps the bound cube; first render binds the default cube.
  const already = boundCubeUrl();
  if (isSemanticCube()) {
    const caption = document.querySelector<HTMLElement>("#cube-caption");
    if (caption) caption.textContent = semanticCubeCaption();
    canvas.setAttribute("aria-label", "Semantic metric cube. Drag to rotate, wheel to zoom.");
    syncCubeChrome();
  } else if (already) reportAsync(bindCubeSource(cubeClipId || DEFAULT_CUBE_CLIP, already, "default"), "cube");
  else ensureDefaultCube();
}

function bindRename(): void {
  board.querySelectorAll<HTMLButtonElement>("[data-action='rename-clip']").forEach((node) => {
    node.addEventListener("click", (event) => {
      event.stopPropagation();
      const id = node.dataset.clipId;
      const tile = node.closest<HTMLElement>(".card");
      if (!id || !tile) return;
      const semantic = tile.querySelector<HTMLInputElement>("[data-field='semantic']")?.value ?? "";
      const face = tile.querySelector<HTMLInputElement>("[data-field='face']")?.value ?? "";
      applyClipNames(tile, semantic, face);
      status.textContent = `Renamed ${id} in this window. The WAV file was not rewritten.`;
      reportAsync(mcpCall("library_rename", { clipId: id, semanticName: semantic, faceName: face }), "library rename");
    });
  });
  board.querySelectorAll<HTMLButtonElement>("[data-action='attach-profile']").forEach((node) => {
    node.addEventListener("click", (event) => {
      event.stopPropagation();
      const id = node.dataset.clipId;
      const tile = node.closest<HTMLElement>(".card");
      if (!id || !tile) return;
      const personaId = readSelection().agents[0];
      if (!personaId) {
        status.textContent = "Add an Agent persona before attaching a clip ref.";
        return;
      }
      const semantic = tile.querySelector<HTMLInputElement>("[data-field='semantic']")?.value ?? "";
      const face = tile.querySelector<HTMLInputElement>("[data-field='face']")?.value ?? "";
      applyClipNames(tile, semantic, face);
      void mcpCall("library_harvest", { clipId: id, personaId, apply: true })
        .then((payload) => {
          const body = toolBody(payload);
          if (!body) {
            status.textContent = `Names stay on ${id}. MCP is not listening, so the profile ref was not written.`;
            return;
          }
          status.textContent = `Attached clip:${id} to persona ${personaId}. Audio was not decoded. synthesizedSpeech is false.`;
          if (body.attached === true && tile.dataset.wavUrl && !tile.dataset.sidecarUrl) {
            void harvestNames(tile.dataset.wavUrl, undefined, { speakers: [{ persona: personaId }] });
          }
          if (body.profile && typeof body.profile === "object") {
            applyProfileUpdate(board, body.profile as Record<string, unknown>);
          }
        })
        .catch((error: unknown) => failUi(error, "library harvest"));
    });
  });
}

async function harvestLibrary(): Promise<void> {
  const tiles = board.querySelectorAll<HTMLElement>(".library-tile");
  for (const tile of Array.from(tiles)) {
    const wav = tile.dataset.wavUrl;
    if (!wav) continue;
    const harvested = await harvestNames(wav, tile.dataset.sidecarUrl || undefined);
    const semantic = tile.querySelector<HTMLInputElement>("[data-field='semantic']");
    const face = tile.querySelector<HTMLInputElement>("[data-field='face']");
    if (semantic && !semantic.value) semantic.value = harvested.semantic;
    if (face && !face.value) face.value = tile.dataset.faceName || harvested.face;
    const note = tile.querySelector(".harvest-note");
    if (note) {
      note.textContent = `Harvested from ${harvested.source}. Rename changes the labels in this window only.`;
    }
    if (!tile.dataset.semanticName) tile.dataset.semanticName = harvested.semantic;
  }
}

async function openCube(url: string, source: string): Promise<void> {
  goToSlideId(board, "spatial");
  const caption = document.querySelector<HTMLElement>("#cube-caption");
  if (!url) {
    cubeClipId = "";
    setCubeClockClip(null);
    clearCube("This tile has no cube JSON. Magpie, VibeVoice, and Pocket do not get a substitute cloud.");
    return;
  }
  const owner = board.querySelector<HTMLElement>(`.library-tile[data-cube-json="${CSS.escape(url)}"]`);
  const seq = ++cubeBindSeq;
  cubeClipId = owner?.dataset.id ?? "";
  noCubeClipId = "";
  setCubeClockClip(cubeClipId || null, cubeClipId ? clipUid(cubeClipId) : null);
  const message = await loadCube(url);
  if (seq !== cubeBindSeq) return;
  refreshCubeFloor(cubeClipId, seq);
  if (caption) caption.textContent = `${source}: ${message}`;
  syncCubeChrome();
  await followCubeMode(cubeClipId);
  status.textContent = `Cube tab bound (${source}).`;
}

function selectTile(id: string): void {
  const tile = board.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(id)}"]`);
  if (!tile) {
    status.textContent = `No tile ${id}.`;
    return;
  }
  board.querySelectorAll<HTMLElement>(".card.is-selected").forEach((node) => node.classList.remove("is-selected"));
  tile.classList.add("is-selected");
  const slide = tile.closest<HTMLElement>(".slide");
  if (slide?.dataset.slide) goToSlideId(board, slide.dataset.slide);
  tile.focus({ preventScroll: true });
  const cube = tile.dataset.cubeJson;
  if (cube) reportAsync(openCube(cube, id), "cube");
}

async function refreshConnectors(doc: ViewportDocument): Promise<ViewportDocument> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const reports = await invoke<Array<{ connector_id: string; mode: string; authenticated: boolean; detail: string }>>(
      "connector_statuses",
    );
    const next = structuredClone(doc);
    for (const card of next.cards) {
      if (card.kind !== "ConnectorStatus") continue;
      const id = String(card.body.connectorId);
      const report = reports.find((item) => item.connector_id === id);
      if (!report) continue;
      if (!CONNECTOR_MODES.includes(report.mode as (typeof CONNECTOR_MODES)[number])) continue;
      if (typeof report.detail !== "string" || report.detail.length === 0 || report.detail.length > 400) continue;
      card.body.mode = report.mode;
      card.body.authenticated = report.authenticated === true;
      card.body.detail = report.detail;
    }
    return next;
  } catch (error) {
    failUi(error, "connector status");
    return doc;
  }
}

document.querySelector("#generate-podcast")?.addEventListener("click", () => {
  reportAsync(submitGenerate(), "generate");
});

document.querySelectorAll<HTMLButtonElement>("#layer-switch [data-layer]").forEach((button) => {
  button.addEventListener("click", () => {
    const layer = button.dataset.layer;
    const target = slideForLayer(layer);
    if (target) goToSlideId(board, target);
    if (target === "spatial") {
      ensureDefaultCube();
      syncCubeChrome();
    }
  });
});

(board.closest(".studio") ?? board).addEventListener("click", (event) => {
  const target = event.target as HTMLElement | null;
  const persona = target?.closest<HTMLButtonElement>(".profile-back button[data-studio-persona]")?.dataset.studioPersona;
  if (persona) {
    const current = voiceById(readSelection().voice);
    if (current?.preset && current.preset !== persona) {
      status.textContent = current.note + " Select a Kokoro model to change speakers.";
      return;
    }
    applySidepane({ agents: [persona] });
    goToSlideId(board, "studio");
    document.querySelector<HTMLTextAreaElement>("#prompt")?.focus({ preventScroll: true });
    return;
  }
  const action = target?.closest<HTMLButtonElement>("#wiki-flip, #wiki-return, #wiki-open, #wiki-index button");
  if (action) {
    const frame = board.closest<HTMLElement>(".studio")!;
    const wiki = frame.querySelector<HTMLElement>("#agent-wiki")!;
    const trigger = frame.querySelector<HTMLButtonElement>("#wiki-flip")!;
    const back = frame.querySelector<HTMLButtonElement>("#wiki-return")!;
    const list = wiki.querySelector<HTMLElement>("#wiki-index")!;
    const pages = slides(board);
    const entering = action === trigger;
    const leaving = action === back || action.id === "wiki-open";
    if (entering || leaving) {
      if (entering) {
        document.querySelector<HTMLElement>(".st-inspector:popover-open")?.hidePopover();
        const player = document.querySelector<HTMLButtonElement>('#fp-bubble[aria-expanded="true"]');
        wiki.toggleAttribute("data-player", !!player);
        player?.click();
      }
      for (const face of frame.querySelectorAll<HTMLElement>(":scope > .sidepane, :scope > .viewport")) face.inert = entering;
      wiki.inert = leaving;
      frame.classList.toggle("wiki-open", entering);
      trigger.setAttribute("aria-expanded", String(entering));
      if (leaving) {
        if (wiki.hasAttribute("data-player")) document.querySelector<HTMLButtonElement>('#fp-bubble[aria-expanded="false"]')?.click();
        trigger.focus({ preventScroll: true });
        if (action.id === "wiki-open" && action.dataset.page) {
          goToSlideId(board, action.dataset.page);
          if (action.dataset.page === "spatial") { ensureDefaultCube(); syncCubeChrome(); }
        }
        return;
      }
      list.replaceChildren();
      for (const [i, page] of pages.entries()) {
        const item = document.createElement("button");
        const [name, heading, , , , , path] = wikiSections[page.dataset.slide ?? ""] ?? wikiSections.more;
        item.type = "button";
        item.dataset.position = String(i);
        item.setAttribute("aria-expanded", "false");
        item.setAttribute("aria-controls", "wiki-preview-" + i + " wiki-reader");
        item.setAttribute("aria-label", name);
        item.innerHTML = `<span><small>${String(i+1).padStart(2, "0")}</small><b>${name}</b><i aria-hidden="true"></i></span>
          <span class="wiki-preview" id="wiki-preview-${i}" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="${path}"/></svg><strong>${heading}</strong></span>`;
        list.append(item);
      }
      back.focus({ preventScroll: true });
    }
    const index = Number(entering ? trigger.dataset.position : action.dataset.position);
    const page = pages[index];
    const row = list.querySelector<HTMLButtonElement>(`button[data-position="${index}"]`);
    if (!page || !row) return;
    const expand = row.getAttribute("aria-expanded") !== "true";
    const changingSection = !row.hasAttribute("data-current");
    for (const item of list.querySelectorAll("button")) {
      item.setAttribute("aria-expanded", String(item === row && expand));
      item.toggleAttribute("data-current", item === row);
    }
    row.scrollIntoView({ block: "nearest" });
    if (!expand) return;
    const [title, heading, summary, first, second, third, path] = wikiSections[page.dataset.slide ?? ""] ?? wikiSections.more;
    const reader = wiki.querySelector<HTMLElement>("#wiki-reader")!;
    wiki.querySelector("#wiki-position")!.textContent = `AgentCard ${index + 1}/${pages.length} · Wiki`;
    reader.querySelector("path")!.setAttribute("d", path);
    reader.querySelector("h1")!.textContent = title;
    reader.querySelector("h2")!.textContent = heading;
    reader.querySelector("p")!.textContent = summary;
    const steps = reader.querySelectorAll("li");
    steps[0].textContent = first;
    steps[1].textContent = second;
    steps[2].textContent = third;
    const contents = reader.querySelector("ul")!;
    contents.replaceChildren();
    const names = new Set<string>();
    for (const entry of page.querySelectorAll<HTMLElement>(".card h2, .studio-console header b, .cube-title, .video-tiles .video-tile > span")) {
      const name = entry.textContent?.trim();
      if (name) names.add(name);
    }
    if (!names.size && page.dataset.slide !== "video") {
      for (const entry of page.querySelectorAll<HTMLElement>(".card[aria-label], button:not([hidden])")) {
        const name = (entry.getAttribute("aria-label") || entry.textContent)?.trim();
        if (name) names.add(name);
        if (names.size >= 8) break;
      }
    }
    for (const name of names) {
      const item = document.createElement("li");
      item.textContent = name;
      contents.append(item);
    }
    reader.querySelector("h3")!.hidden = !names.size;
    const open = reader.querySelector<HTMLButtonElement>("#wiki-open")!;
    open.dataset.page = page.dataset.slide;
    open.textContent = `Open ${title} →`;
    if (changingSection) reader.scrollTop = 0;
    return;
  }
  if (!target || !board.contains(target) || target.closest("button, input, audio, select, textarea, a")) return;
  const card = target.closest<HTMLElement>(".card");
  if (!card?.dataset.id) return;
  selectTile(card.dataset.id);
});

document.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement | null;
  if (target?.closest("#floating-playback") && !target.closest('#fp-bubble[aria-expanded="false"]')) {
    if (event.key === "Escape") {
      document.querySelector<HTMLButtonElement>('#fp-bubble[aria-expanded="true"]')?.click();
    }
    return;
  }
  if (board.closest(".wiki-open")) {
    if (event.key === "Escape") {
      event.preventDefault();
      document.querySelector<HTMLButtonElement>("#wiki-return")?.click();
    }
    return;
  }
  if (target && target.id !== "wiki-flip" && ["INPUT", "TEXTAREA", "SELECT", "BUTTON", "A"].includes(target.tagName)) return;
  const move = slideKey(event.key);
  if (move) {
    event.preventDefault();
    // Exactly one slide per press; auto-repeat while a glide runs is dropped.
    if (!event.repeat || !isSnapping(board)) moveSlide(board, move);
    return;
  }
  if (event.key === "ArrowRight") {
    event.preventDefault();
    moveFocus(board, 1);
  } else if (event.key === "ArrowLeft") {
    event.preventDefault();
    moveFocus(board, -1);
  }
});

async function submitGenerate(): Promise<void> {
  const selectionNow = readSelection();
  const preset = voiceById(selectionNow.voice)?.preset;
  const text = promptText();
  if (preset && (!text.trim() || Array.from(text.trim()).length > 500 || /[\r\n]/.test(text))) {
    status.textContent = "Enter one line of 1–500 characters to generate a clip.";
    document.querySelector<HTMLTextAreaElement>("#prompt")?.focus();
    return;
  }
  const recorded = await mcpCall("ui_generate", {
    agents: selectionNow.agents,
    voice: selectionNow.voice,
    ...(preset ? {} : { durationMin: selectionNow.durationMin, duration_s: selectionNow.durationMin * 60 }),
    prompt: preset ? text.trim() : text,
    promptNote: promptNote(),
  });
  if (!recorded) {
    showRun(selectionNow.voice, "unavailable", `MCP is not listening on ${mcpOrigin}`, false);
    return;
  }
  const body = toolBody(recorded);
  const phase = String(body?.phase ?? "refused");
  const detail = String(body?.note ?? "");
  showRun(selectionNow.voice, phase, detail, body?.synthesizedSpeech === true);
}

function toolBody(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== "object") return null;
  const text = (payload as { result?: { content?: Array<{ text?: string }> } }).result?.content?.[0]?.text;
  if (!text) return null;
  try {
    const body = JSON.parse(text) as unknown;
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch (error) {
    failUi(error, "tool result");
    return null;
  }
}

function showRun(voice: string, phase: string, detail: string, speech: boolean): void {
  const safePhase = speech && phase === "ok" ? "ok" : phase === "ok" ? "refused" : phase;
  board.querySelectorAll<HTMLElement>(`.engine-source[data-engine-id="${CSS.escape(voice)}"]`).forEach((tile) => {
    tile.dataset.run = safePhase;
    let node = tile.querySelector<HTMLElement>(".run-state");
    if (!node) {
      node = document.createElement("p");
      node.className = "run-state";
      tile.querySelector(".face.front")?.prepend(node);
    }
    node.textContent = speech && safePhase === "ok" ? "Speech generated" :
      safePhase === "running" ? "Generating speech…" : [safePhase, detail].filter(Boolean).join(" · ");
  });
  status.textContent = speech && safePhase === "ok" ? `Speech generated with ${voice}.` :
    [voice, safePhase, detail].filter(Boolean).join(" · ");
}

async function mcpCall(name: string, args: Record<string, unknown>): Promise<unknown | null> {
  const origin = await mcpReady;
  if (!mcpToken) {
    mcpFailures.note(name, "owned_listener");
    return null;
  }
  const payload = await postMcp(fetch, `${origin}/mcp`, name, args, mcpFailures, mcpToken);
  if (payload !== null) noteControlSeq(payload);
  return payload;
}

async function applyFlipTool(tileId: string, face?: string): Promise<unknown | null> {
  const payload = await mcpCall("ui_flip", face ? { tileId, face } : { tileId, next: true });
  const body = toolBody(payload);
  if (
    body?.op === "flip" &&
    body.args &&
    typeof body.args === "object" &&
    !Array.isArray(body.args)
  ) {
    applyCardOp(board, "flip", body.args as Record<string, unknown>);
  }
  return payload;
}

function noteControlSeq(payload: unknown): void {
  if (!payload || typeof payload !== "object") return;
  const text = (payload as { result?: { content?: Array<{ text?: string }> } }).result?.content?.[0]?.text;
  if (!text) return;
  try {
    const body = JSON.parse(text) as { seq?: number; sidepane?: { seq?: number } };
    if (typeof body.seq === "number") seenControl.add(body.seq);
    if (typeof body.sidepane?.seq === "number") seenControl.add(body.sidepane.seq);
  } catch {
    // Tool text is often a generate result, not a control envelope. A parse
    // failure here means "no seq to remember", which is not a stream error.
  }
}

function applyControl(event: { seq?: number; op?: string; args?: Record<string, unknown> }): void {
  if (typeof event.seq === "number") {
    controlCursor = Math.max(controlCursor, event.seq);
    if (seenControl.has(event.seq)) return;
    seenControl.add(event.seq);
  }
  const args = event.args ?? {};
  if (board.closest(".wiki-open") && (
    (event.op === "navigate" && typeof args.slide === "string") ||
    (event.op === "select" && typeof args.tileId === "string") ||
    (event.op === "focus" && typeof args.uid === "string")
  )) {
    document.querySelector<HTMLButtonElement>("#wiki-return")?.click();
  }
  if (event.op === "navigate" && typeof args.slide === "string") {
    // C5: MCP sends the canonical "slide:<slug>"; a bare slug is the deprecated alias.
    const slug = args.slide.startsWith("slide:") ? args.slide.slice("slide:".length) : args.slide;
    goToSlideId(board, slug);
    if (slug === "spatial") {
      ensureDefaultCube();
      syncCubeChrome();
    }
    if (typeof args.tileId === "string") selectTile(args.tileId);
  } else if (event.op === "select" && typeof args.tileId === "string") {
    selectTile(args.tileId);
  } else if (event.op === "flip" || event.op === "card_status" || event.op === "flipcard") {
    applyCardOp(board, event.op, args);
  } else if (event.op === "progress" && typeof args.voice === "string") {
    showRun(args.voice, String(args.phase ?? "unavailable"), String(args.detail ?? ""), args.synthesizedSpeech === true);
  } else if (event.op === "focus" && typeof args.uid === "string") {
    focusClipTile(args.uid);
    bindCubeToPlayingClip(args.uid);
  } else if (event.op === "play" && typeof args.playing === "string") {
    const origin = args.origin === "user" ? "user" : "auto";
    void playClip(args.playing, origin)
      .then((result) => {
        status.textContent = result === "playing" ? `Playing ${args.playing}` : result;
        syncCubeChrome();
      })
      .catch((error: unknown) => failUi(error, "play"));
  } else if (event.op === "playback" && typeof args.tileId === "string") {
    const action = String(args.action ?? "");
    if (action === "play") {
      void playClip(args.tileId, controlPlayOrigin(args))
        .then((result) => {
          if (result !== "playing") status.textContent = result;
          else if (isClipPlaying(String(args.tileId))) status.textContent = "Playing " + tileTitle(String(args.tileId));
        })
        .catch((error: unknown) => failUi(error, "play"));
    }
    else if (action === "pause") status.textContent = pauseClip(args.tileId);
    else if (action === "seek") {
      const requested = Number(args.seconds);
      void seekClipOutcome(args.tileId, requested)
        .then((landing) => {
          if (landing.status !== "superseded") status.textContent = landing.status;
          // Tell MCP where it landed: ui_playback answers the agent with {requested_t, landed_t, ok, reason}.
          if (typeof event.seq === "number") {
            const report = seekReportControl(event.seq, requested, landing);
            reportAsync(mcpCall(report.name, report.args), "seek report");
          }
        })
        .catch((error: unknown) => failUi(error, "seek"));
    }
  } else if (event.op === "sidepane") {
    applySidepane({
      agents: Array.isArray(args.agents) ? args.agents.map(String) : undefined,
      voice: typeof args.voice === "string" ? args.voice : undefined,
      durationMin: typeof args.durationMin === "number" ? args.durationMin : undefined,
    });
  } else if (event.op === "generate") {
    applySidepane({
      agents: Array.isArray(args.agents) ? args.agents.map(String) : undefined,
      voice: typeof args.voice === "string" ? args.voice : undefined,
      durationMin: typeof args.durationMin === "number" ? args.durationMin : undefined,
    });
  } else if (event.op === "job") {
    reportAsync(applyJob(args), "job");
  } else if (event.op === CUBE_CONTROL_OP) {
    void cubeMode.applyControl(args).then(reportCubeMode);
  } else if (event.op === "rename" && typeof args.clipId === "string") {
    const tile = board.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(args.clipId)}"]`);
    if (!tile) return;
    applyClipNames(
      tile,
      typeof args.semanticName === "string" ? args.semanticName : undefined,
      typeof args.faceName === "string" ? args.faceName : undefined,
    );
    const semantic = tile.querySelector<HTMLInputElement>("[data-field='semantic']");
    const face = tile.querySelector<HTMLInputElement>("[data-field='face']");
    if (semantic && typeof args.semanticName === "string") semantic.value = args.semanticName;
    if (face && typeof args.faceName === "string") face.value = args.faceName;
  }
}

function honestyOf(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const honesty = (value as { honesty?: unknown }).honesty;
  return typeof honesty === "string" ? honesty : "";
}

function setDerived(parentUid: string, role: string, honesty: string): void {
  if (!parentUid || !honesty) return;
  const node = libraryTile(parentUid)?.querySelector<HTMLElement>(`[data-derived="${role}"]`);
  if (node) node.textContent = `${role}: ${honesty}`;
}

async function verifiedMediaBlob(urlPath: string, expected?: { wavBytes?: number; wavSha256?: string }): Promise<Blob | null> {
  const origin = await mcpReady;
  if (!mcpToken) {
    mcpFailures.note("library_media", "owned_listener");
    return null;
  }
  const blob = await fetchLibraryBlob(fetch, origin, urlPath, mcpFailures, mcpToken);
  if (blob && expected?.wavBytes && blob.size !== expected.wavBytes) {
    throw new Error("The saved WAV size differs from the catalog.");
  }
  if (blob && expected?.wavSha256) {
    const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    const actual = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    if (actual !== expected.wavSha256.toLowerCase()) throw new Error("The saved WAV does not match its catalog hash.");
  }
  return blob;
}

export async function mediaBlob(urlPath: string): Promise<string | null> {
  const blob = await verifiedMediaBlob(urlPath);
  return blob ? URL.createObjectURL(blob) : null;
}

interface SavedVideoClip extends VideoClip {
  agentProfile?: Record<string, unknown>;
  uid: string;
  wav: string;
}

let videoPanel: ReturnType<typeof bindVideo> | undefined;
const savedVideoClips = new Map<string, SavedVideoClip>();

// Normalize asset_resolve, library_list and the bundled catalog to the same WAV facts.
function audioFacts(record: Record<string, unknown> | undefined) {
  const fields = record?.fields as Record<string, unknown> | undefined;
  const body = record?.body as Record<string, unknown> | undefined;
  const media = Array.isArray(record?.media) ? record.media.find(item => item?.role === "wav") : undefined;
  const ms = Number(fields?.duration_ms ?? record?.durationMs);
  const engine = fields?.engine ?? record?.engineId;
  const hash = media?.sha256 ?? record?.wavSha256;
  return {
    duration: Number.isFinite(ms) && ms > 0 ? ms / 1000 : undefined,
    sampleRateHz: Number(fields?.sample_rate_hz ?? record?.sampleRateHz) || undefined,
    channels: Number(fields?.channels ?? body?.channels ?? record?.channels) || undefined,
    engineId: typeof engine === "string" ? engine : undefined,
    wavBytes: Number(media?.bytes ?? record?.wavBytes) || undefined,
    wavSha256: typeof hash === "string" && hash ? hash : undefined,
  };
}

function refreshVideoTiles(): void {
  const clips = new Map<string, VideoClip>();
  for (const tile of board.querySelectorAll<HTMLElement>('.library-tile[data-has-wav="1"]')) {
    const id = tile.dataset.id;
    if (!id || !tile.dataset.wavUrl || savedVideoClips.has(id)) continue;
    const uid = clipUid(id);
    const spec = uid && libraryCatalog?.derivedFrom(uid, "spectrogram_2d");
    const asset = libraryCatalog?.clipForTile(id);
    const facts = audioFacts({ fields: asset?.fields, media: asset?.media });
    clips.set(id, {
      id,
      title: tileTitle(id),
      spectrum: spec ? mediaUrl(spec, "spectrogram_png") ?? undefined : undefined,
      coverage: spec ? Number(spec.fields.covers_ms) / 1000 : undefined,
      ...facts,
      duration: facts.duration ?? (Number(getClipAudio(id)?.dataset.duration) || (spec ? Number(spec.fields.duration_ms) / 1000 : undefined)),
      wav: tile.dataset.wavUrl ?? "",
      cube: tile.dataset.cubeJson ?? "",
      poster: tile.querySelector<HTMLImageElement>(".cube-thumb")?.getAttribute("src") ?? undefined,
    });
  }
  for (const clip of [...savedVideoClips.values()].sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0))) {
    clips.set(clip.id, clip);
  }
  videoPanel?.update([...clips.values()]);
}

async function nativeLibraryBlob(path: string): Promise<Blob | null> {
  const origin = await mcpReady;
  return mcpToken ? fetchLibraryBlob(fetch, origin, path, mcpFailures, mcpToken) : null;
}

if ("__TAURI_INTERNALS__" in window) {
  setActorTrackLoader(nativeLibraryBlob);
  setPerformanceCatalogLoader(nativeLibraryBlob);
  setSavedCubeLoader(nativeLibraryBlob);
  setVoiceFetch(async path => {
    // CEF's embedded asset protocol does not serve HTTP byte ranges.
    if (!path.startsWith("/library/voice-samples/")) return fetch(path);
    const origin = await mcpReady;
    if (!mcpToken || !path.startsWith("/library/")) throw new Error("Owned audio listener unavailable");
    // The native library serves complete bounded files; loadVoiceExcerpt cancels after its excerpt.
    return fetch(`${origin}${path}`, { headers: { authorization: `Bearer ${mcpToken}` }, credentials: "omit", redirect: "error" });
  });
  setVoiceSynthesizer(async request => {
    const key = request.plugin ? "plugin-voice.v1." + request.plugin : "";
    if (key && !request.regenerate) {
      try {
        const cached = JSON.parse(localStorage.getItem(key) ?? "null");
        const hash = /^\/library\/voice-samples\/([a-f0-9]{64})\.wav$/.exec(cached?.url)?.[1];
        if (hash && cached.text === request.text && cached.engine === request.engine && cached.personaId === request.personaId) {
          const blob = await verifiedMediaBlob(cached.url, { wavSha256: hash });
          if (blob && blob.size > 44) return { blob, info: {
            label: request.personaId, kind: "synthesized", text: request.text, engine: request.engine, sha256: hash,
          } };
        }
      } catch { /* Rebuild a missing or stale local sample. */ }
    }
    const payload = await mcpCall("synth", {
      engine: request.engine, text: request.text, personaId: request.personaId,
      delivery: request.delivery, energy: request.energy,
      output: `voice-${crypto.randomUUID()}.wav`, improve: true, cleanupProfile: "agentvoice_24k",
    });
    const body = toolBody(payload);
    if (body?.synthesizedSpeech !== true || typeof body.wavUrl !== "string") {
      throw new Error(String(body?.stderr || body?.reason || body?.speechRefusal || "Speech synthesis unavailable"));
    }
    if (body.engine !== request.engine || typeof body.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.sha256) ||
        body.wavUrl !== "/library/voice-samples/" + body.sha256 + ".wav") {
      throw new Error("The voice sample does not match its synthesis receipt");
    }
    const blob = await verifiedMediaBlob(body.wavUrl, { wavSha256: body.sha256 });
    if (!blob) throw new Error("The engine produced a sample but its recorded audio could not be loaded");
    if (body.librarySaved === true) await loadSavedVideoClips();
    if (key) {
      try { localStorage.setItem(key, JSON.stringify({ text: request.text, url: body.wavUrl, engine: request.engine, personaId: request.personaId })); }
      catch { /* This playback still works without a persistent cache. */ }
    }
    const sample = body.voiceSample as { voice?: string; identityNote?: string } | undefined;
    return { blob, info: { label: request.personaId, kind: "synthesized", text: request.text,
      engine: request.engine, voice: sample?.voice, delivery: request.delivery, sha256: String(body.sha256),
      identityNote: sample?.identityNote } };
  });
}

async function loadSavedClipAudio(clipId: string): Promise<void> {
  if (getClipAudio(clipId)?.isConnected) return;
  const saved = savedVideoClips.get(clipId);
  if (saved) await insertGeneratedTile(saved.uid, { legacyId: saved.id, wavUrl: saved.wav, cubeUrl: saved.cube });
}

function bindVideoPanel(): void {
  const section = board.querySelector<HTMLElement>('[data-slide="video"]');
  if (!section) return;
  videoPanel = bindVideo(section, {
    transcribe: async clip => {
      const payload = await mcpCall("script_analyze", { bitnetClipId: clip.id });
      const body = toolBody(payload);
      if (body?.clipId !== clip.id || typeof body.transcript !== "string" || !body.transcript.trim()) {
        throw new Error(String(body?.reason ?? body?.error ?? (payload as { error?: {message?: string} })?.error?.message ?? "BitNet Voice returned no transcript."));
      }
      return body.transcript;
    },
    loadSaved: nativeLibraryBlob,
    reportPlay: (clip) => {
      if (status.dataset.control !== "disconnected") status.textContent = `Playing ${clip.title}`;
      bindCubeToPlayingClip(clip.id);
      const request = userPlayControl(clip.id);
      reportAsync(mcpCall(request.name, request.args), "video play");
    },
    loadAudio: (clip) => loadSavedClipAudio(clip.id),
  });
  refreshVideoTiles();
  reportAsync(loadSavedVideoClips(), "saved videos");
}

async function loadSavedVideoClips(): Promise<void> {
  const catalog = toolBody(await mcpCall("library_list", {}));
  if (!Array.isArray(catalog?.clips)) return;
  for (const row of catalog.clips) {
    if (row.generated !== true || typeof row.id !== "string" || typeof row.uid !== "string" ||
        typeof row.wavUrl !== "string" || !row.wavUrl.startsWith("/library/generated/")) continue;
    let facts = audioFacts(row);
    if (!facts.duration || !facts.sampleRateHz || !facts.channels) {
      // Older local listeners may only return links in library_list.
      const resolved = toolBody(await mcpCall("asset_resolve", { uid: row.uid }));
      if (resolved?.asset && typeof resolved.asset === "object") facts = audioFacts(resolved.asset as Record<string, unknown>);
    }
    savedVideoClips.set(row.id, {
      ...facts,
      agentProfile: row.agentProfile && typeof row.agentProfile === "object" ? row.agentProfile : undefined,
      id: row.id,
      uid: row.uid,
      savedAt: typeof row.savedAt === "number" && row.savedAt > 0 ? row.savedAt : undefined,
      wav: row.wavUrl,
      saved: true,
      title: typeof row.title === "string" ? row.title : row.id,
      cube: typeof row.cubeJsonUrl === "string" ? row.cubeJsonUrl : "",
      mp4: typeof row.videoUrl === "string" ? row.videoUrl : undefined,
    });
  }
  refreshVideoTiles();
  refreshCubeSources();
  syncCubeChrome();
}

export async function insertGeneratedTile(uid: string, args: Record<string, unknown>): Promise<void> {
  const slide = board.querySelector<HTMLElement>('[data-slide="library"]');
  if (!slide) return;
  const resolved = toolBody(await mcpCall("asset_resolve", { uid }));
  const resolveError = assetResolveFailure(resolved);
  if (resolveError || !resolved) {
    const message = noteAssetResolveFailure(uid, resolveError ?? "asset_resolve failed", mcpFailures);
    let tile = libraryTile(uid);
    if (!tile) {
      tile = document.createElement("article");
      tile.className = "card livetile library-tile";
      tile.tabIndex = -1;
      slide.append(tile);
    }
    tile.dataset.uid = uid;
    tile.dataset.kind = "LibraryClip";
    tile.dataset.resolve = "failed";
    let node = tile.querySelector<HTMLElement>(".resolve-error");
    if (!node) {
      node = document.createElement("p");
      node.className = "resolve-error";
      tile.append(node);
    }
    node.textContent = message;
    status.textContent = message;
    return;
  }
  const legacy = String(resolved.tileId ?? args.legacyId ?? uid);
  const asset = (resolved.asset && typeof resolved.asset === "object" ? resolved.asset : {}) as Record<string, unknown>;
  const prior = savedVideoClips.get(legacy);
  const facts = audioFacts(asset);
  // asset_resolve can omit byte counts. Keep the catalog's integrity fields for this WAV.
  if (prior && prior.uid === uid && prior.wav === args.wavUrl) {
    facts.wavBytes = prior.wavBytes ?? facts.wavBytes;
    facts.wavSha256 = prior.wavSha256 ?? facts.wavSha256;
    facts.duration ??= prior.duration;
    facts.sampleRateHz ??= prior.sampleRateHz;
    facts.channels ??= prior.channels;
    facts.engineId ??= prior.engineId;
  }
  const display = (asset.display && typeof asset.display === "object" ? asset.display : {}) as Record<string, unknown>;
  const title = prior?.title ?? String(display.title ?? "Generated clip");
  let tile = libraryTile(uid) ?? libraryTile(legacy);
  if (!tile) {
    tile = document.createElement("article");
    tile.className = "card livetile library-tile";
    tile.tabIndex = -1;
    const heading = document.createElement("h2");
    heading.textContent = title;
    const spec = document.createElement("p");
    spec.dataset.derived = "spectrogram";
    const cube = document.createElement("p");
    cube.dataset.derived = "cube";
    tile.append(heading, spec, cube);
    slide.append(tile);
  }
  tile.dataset.id = legacy;
  tile.dataset.uid = uid;
  tile.dataset.kind = "LibraryClip";
  const wavPath = typeof args.wavUrl === "string" ? args.wavUrl : "";
  if (typeof args.cubeUrl === "string" && args.cubeUrl.startsWith("/library/generated/")) {
    tile.dataset.cubeJson = args.cubeUrl;
  }
  if (wavPath && !tile.querySelector("audio")) {
    const recording = await verifiedMediaBlob(wavPath, facts);
    if (recording) {
      const blob = URL.createObjectURL(recording);
      const metadata = asset.body as Record<string, unknown> | undefined;
      const profile = metadata?.agentProfile ?? prior?.agentProfile;
      if (profile && typeof profile === "object") await harvestNames(blob, undefined, profile as Record<string, unknown>);
      tile.dataset.wavUrl = blob;
      tile.dataset.hasWav = "1";
      const honesty = asset.honesty as Record<string, unknown> | undefined;
      if (honesty?.synthesized_speech === true || resolved.synthesizedSpeech === true) {
        mountSavedClip(tile, { id: legacy, uid, kind: "LibraryClip", title, body: {
          ...facts, saved: true, savedAt: prior?.savedAt, synthesizedSpeech: true,
          wavUrl: blob, cubeJsonUrl: tile.dataset.cubeJson,
          duration_s: facts.duration, sample_rate: facts.sampleRateHz,
        }});
        reportAsync(decorateSavedTile(tile, recording), "saved spectrogram");
      } else {
        tile.append(renderTransport(legacy, blob, facts.duration, { label: title }));
      }
    }
  }
  setDerived(uid, "spectrogram", honestyOf(args.spectrogram) || "pending");
  setDerived(uid, "cube", honestyOf(args.cube) || "pending");
  if (wavPath && tile.dataset.hasWav === "1") {
    savedVideoClips.set(legacy, {
      agentProfile: prior?.agentProfile,
      ...facts,
      id: legacy,
      savedAt: prior?.savedAt,
      uid,
      wav: wavPath,
      title: prior?.title ?? title,
      saved: true,
      cube: typeof args.cubeUrl === "string" ? args.cubeUrl : prior?.cube ?? "",
      mp4: typeof args.videoUrl === "string" ? args.videoUrl : prior?.mp4,
    });
    refreshVideoTiles();
    refreshCubeSources();
    syncCubeChrome();
  }
}

async function applyJob(args: Record<string, unknown>): Promise<void> {
  const phase = String(args.phase ?? "");
  const voice = typeof args.voice === "string" ? args.voice : "";
  if (phase === "running") {
    if (voice) showRun(voice, "running", "generating", false);
    return;
  }
  const target = typeof args.target === "string" ? args.target : "";
  if (phase !== "done") return;
  const audioClip = /^ga:audio_clip:[^:]+$/.test(target);
  if (audioClip) {
    await insertGeneratedTile(target, args);
  }
  if (target.endsWith(":spectrogram")) {
    setDerived(target.slice(0, -":spectrogram".length), "spectrogram", String(args.honesty ?? "real"));
  }
  if (target.endsWith(":cube")) {
    setDerived(target.slice(0, -":cube".length), "cube", String(args.honesty ?? "real"));
  }
  if (audioClip || args.cubeUrl || args.videoUrl) {
    await loadSavedVideoClips();
  }
}

async function resyncViewport(): Promise<void> {
  const payload = await mcpCall("viewport_get", {});
  const body = toolBody(payload);
  if (!body) return;
  if (typeof body.cursor === "number") controlCursor = body.cursor;
  const ui = body.ui;
  if (ui && typeof ui === "object") {
    const record = ui as {
      slide?: unknown;
      focus?: unknown;
      flipped?: unknown;
      faces?: unknown;
      compare?: unknown;
    };
    if (typeof record.slide === "string") goToSlideId(board, record.slide);
    if (typeof record.focus === "string") {
      focusClipTile(record.focus);
      bindCubeToPlayingClip(record.focus);
    } else if (record.focus === null) {
      board.querySelectorAll(".card.is-selected").forEach(node => node.classList.remove("is-selected"));
    }
    if (record.faces && typeof record.faces === "object") {
      for (const [view, state] of Object.entries(record.faces as Record<string, Record<string, unknown>>)) {
        const tileId = typeof state.tileId === "string"
          ? state.tileId
          : view.startsWith("view:") ? view.slice("view:".length) : view;
        setCardFace(board, tileId, {
          face_id: typeof state.face_id === "string" ? state.face_id : undefined,
          face_index: typeof state.face_index === "number" ? state.face_index : undefined,
          face_count: typeof state.face_count === "number" ? state.face_count : undefined,
          ids: Array.isArray(state.ids) ? state.ids.map(String) : undefined,
          glyph_label: typeof state.glyph_label === "string" ? state.glyph_label : undefined,
        });
      }
    } else if (record.flipped && typeof record.flipped === "object") {
      for (const [view, state] of Object.entries(record.flipped as Record<string, { face?: string }>)) {
        const tileId = view.startsWith("view:") ? view.slice("view:".length) : view;
        setCardFlip(board, tileId, state?.face === "back");
      }
    }
    board.querySelectorAll<HTMLElement>(".card.is-compare").forEach((node) => node.classList.remove("is-compare"));
    if (Array.isArray(record.compare)) {
      for (const uid of record.compare) {
        if (typeof uid !== "string") continue;
        board.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(uid)}"]`)?.classList.add("is-compare");
      }
    }
  }
  if (Array.isArray(body.jobs)) {
    for (const job of body.jobs) {
      if (!job || typeof job !== "object") continue;
      const record = job as { voice?: unknown; phase?: unknown; reason?: unknown; synthesized?: unknown };
      if (typeof record.voice === "string" && record.voice) {
        showRun(record.voice, String(record.phase ?? "unavailable"), String(record.reason ?? ""), record.synthesized === true);
      }
    }
  }
}

void loadShippedDocument()
  .then(refreshConnectors)
  .then(show)
  .catch((error: unknown) => failUi(error, "viewport"));

function markControlDown(): void {
  status.dataset.control = "disconnected";
  status.textContent = controlDisconnectedNotice(controlAttempt);
  const wait = controlBackoffMs(controlAttempt);
  controlAttempt += 1;
  window.setTimeout(connectControl, wait);
}

function markControlUp(): void {
  controlAttempt = 0;
  if (status.dataset.control === "disconnected") delete status.dataset.control;
}

export function connectControl(): void {
  void mcpReady
    .then(async (origin) => {
      if (!mcpToken) {
        status.dataset.control = "disconnected";
        status.textContent = "MCP owned listener unavailable; control disconnected and authentication is required.";
        return;
      }
      try {
        await consumeMcpControlStream(
          fetch,
          `${origin}/control/stream`,
          mcpToken,
          controlCursor,
          mcpFailures,
          {
            onOpen: markControlUp,
            onControl: acceptControlFrame,
            onGap: () => onControlGap(),
          },
        );
        window.setTimeout(connectControl, 50);
      } catch (error) {
        failUi(error, "control stream");
        markControlDown();
      }
    })
    .catch((error: unknown) => {
      failUi(error, "control stream");
      markControlDown();
    });
}
// The bus ring holds 128 events; viewport_get is the Cube mode's resync.
void boardReady.then(() => cubeMode.sync()).then(reportCubeMode);
void boardReady.then(() => reportAsync(resyncViewport(), "viewport bootstrap"));
connectControl();
