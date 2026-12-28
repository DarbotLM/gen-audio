import { ACOUSTIC_LAYERS } from "./acoustic-layers";
import type { SpectrumTexture } from "./video-spectrum";
/** Interactive library cube. Points come from cube JSON only. No invented layers. */

import { surfaceUiError } from "./play-control";
import { axisValue, hexRgb, type SemanticCube, type SemanticResult } from "./semantic-cube";
import {
  checkPair,
  paneHeading,
  sharedAxes,
  sharedPoint,
  sideFromDoc,
  sliceReadout,
  slicesAt,
  type CompareSide,
  type CubeDocFields,
  type SharedAxes,
  type SliceHead,
} from "./cube-compare";

export interface CubePoint {
  t: number;
  f: number;
  z: number;
  v: number;
  layer: string;
}

export type BlendMode = "normal" | "add" | "multiply";
export type ScaleMode = "linear" | "log" | "variance";
export type CameraPreset = "iso" | "start" | "end" | "above" | "through" | "below" | "rotated" | "exploded" | "cards" | "words" | "off";

export interface LayerParams {
  id: string;
  on: boolean;
  opacity: number; // 0..1
  gain: number; // 0.25..3
  blend: BlendMode;
  scale: ScaleMode;
  relief: number; // 0..0.60 vertical signal relief & 1D trace spread
  overlay: boolean; // collapse layer onto shared y=0 correlation plane
  order: number; // draw order only; the plane height comes from the layer (z) in JSON
  label?: string;
  color?: string;
  position?: number;
}

interface LayerStats {
  min: number;
  max: number;
  mean: number;
  std: number;
  fSpan: number;
  count: number;
}

/** Legend colors match the matplotlib reference PNG: blue / green / orange / pink. */
export const LAYER_COLORS: Record<string, [number, number, number]> = {
  signal: [0.12, 0.53, 1],
  timbre: [0.63, 0.43, 1],
  tonality: [0.16, 0.87, 0.36],
  confidence: [1, 0.75, 0.12],
  quality: [0.94, 0.27, 0.56],
  pitch: [0.22, 0.86, 0.93],
  pace: [1, 0.54, 0.23],
  volume: [0.83, 0.91, 0.39],
};

export type CaptionCard = [number, number, string][];
export const captionAxes: { cube?: CaptionCard[]; video?: CaptionCard[]; clips: Map<string, CaptionCard[]>; mode: "cards" | "words" | "off" } =
  { clips: new Map(), mode: "cards" };

export interface CubeMeta {
  url: string;
  name: string;
  title: string;
  invHdr: number | null;
  points: number;
  timeBins: number;
  freqBins: number;
  /** WAV duration the cube JSON was computed from. */
  durationS: number | null;
  /** Seconds per cube time bin (hop x time downsample / sr). */
  binSeconds: number | null;
  /** Seconds the cube's time bins actually cover. */
  coversS: number | null;
  revision: number | null;
  pngUrl: string;
}

export interface CubePlayhead {
  seconds: number;
  bin: number;
  timeBins: number;
  x: number; // normalized 0..1 bin position
  beyond: boolean; // audio time is past what the cube covers
}

const CORE_LAYERS = ["signal", "tonality", "confidence", "quality"] as const;
const ACOUSTIC_LAYER_IDS: readonly string[] = ACOUSTIC_LAYERS.map(([id]) => id);

/** Box half-extents: time is the long axis (like the reference), freq is depth, layers are height. */
const BOX: [number, number, number] = [1.5, .72, 1.28]; // 16:9 across frequency and height
const EXPLODED_BOX: [number, number, number] = [2.65, 1.7, 0.74];
const CAMERA = 4.6;
const SCALE = 2.1;
const LIFT = 0.1;
/** Compare halves each canvas; pull the camera back so the plane names stay on screen. */
const COMPARE_FIT = 0.84;

function zoomNow(view: CubeView): number {
  // In either time-axis view the camera travels with the audio. Keep the current face in frame.
  const camera = cameraFor(view);
  if (camera.travel) {
    const fit = Math.min(1 / BOX[1], aspect(view) / BOX[2]);
    return Math.min(.98, .84 * (1.8 / camera.zoom) * fit / SCALE) * Math.max(1, 1 / aspect(view));
  }
  const width = Math.max(1, view.canvas?.clientWidth ?? 1);
  const height = Math.max(1, view.canvas?.clientHeight ?? 1);
  const annotated = !!view.labels;
  const right = annotated ? 1 - Math.min(0.38, 2 * 72 / width) : 0.88;
  const top = annotated ? 1 - Math.min(0.32, 2 * 22 / height) : 0.88;
  const bottom = annotated ? 1 - Math.min(0.40, 2 * 40 / height) : 0.88;
  let fit = 2.4;
  for (const x of [-1, 1]) {
    for (const y of [-1.04, 1]) {
      for (const z of [-1, 1]) {
        const [nx, ny] = projectedUnit(view, x, y, z);
        fit = Math.min(fit, (nx > 0 ? right : 0.90) / Math.abs(nx), (ny > 0 ? top - LIFT : bottom + LIFT) / Math.abs(ny));
      }
    }
  }
  const compareScale = !isProjectionView(view) && state.compare ? COMPARE_FIT : 1;
  return fit * cameraFor(view).zoom * compareScale;
}

interface GlCache {
  gl: WebGLRenderingContext;
  points: WebGLProgram;
  lines: WebGLProgram;
  layerBuffers: Map<string, { buffer: WebGLBuffer; count: number }>;
  gridBuffer: WebGLBuffer | null;
  gridCount: number;
  headBuffer: WebGLBuffer | null;
  flatGrid?: { buffer: WebGLBuffer; count: number };
  spectrum?: { program: WebGLProgram; buffer: WebGLBuffer; texture: WebGLTexture; data: SpectrumTexture | HTMLImageElement | null };
  volumes?: { track: CaptionCard[]; span: number; buffer: WebGLBuffer; count: number; faces: number };
  caption?: {
    card: CaptionCard; texture: WebGLTexture; mesh: WebGLBuffer; span: number;
    words: { start: number; end: number; left: number; width: number; row: number; offset: number; count: number; extent: number }[];
    rows: number; first: number;
  };
}

/**
 * One drawn cube: the bound Library cube ("primary") or, in Compare mode, the
 * same WAV's cube under another layer method ("compare"). Camera, layer
 * params and the clock are shared; each view has its own canvas and data.
 */
interface CubeView {
  eye: number;
  id: "primary" | "compare" | "video" | "floating";
  layerNames?: string[];
  canvas: HTMLCanvasElement | null;
  labels: HTMLCanvasElement | null;
  points: CubePoint[];
  meta: CubeMeta | null;
  /** The cube JSON fields Compare needs (kept from the last load). */
  doc: CubeDocFields | null;
  resize: ResizeObserver | null;
  unbind: AbortController | null;
  fit: (() => void) | null;
  glCache: GlCache | null;
  glLost: boolean;
  glFailed: string;
  dataVersion: number;
  builtVersion: number;
  fallbackSelector: string;
}

function newView(id: CubeView["id"], fallbackSelector: string): CubeView {
  return {
    eye: CAMERA,
    id,
    canvas: null,
    labels: null,
    points: [],
    meta: null,
    doc: null,
    resize: null,
    unbind: null,
    fit: null,
    glCache: null,
    glLost: false,
    glFailed: "",
    dataVersion: 0,
    builtVersion: -1,
    fallbackSelector,
  };
}

const primary = newView("primary", "#cube-fallback");
const compareView = newView("compare", "#cube-compare-fallback");
const videoView = newView("video", "#video-bitcube-fallback");
const floatingView = newView("floating", "#fp-cube-empty");
const videoCamera = { yaw: -0.45, pitch: -0.55, zoom: 1, travel: 0, panX: 0, panY: 0, exploded: false, orthographic: false };
const floatingCamera = { yaw: 0, pitch: 0, zoom: 1, travel: 0, panX: 0, panY: 0, exploded: false, orthographic: true };
let videoSeconds = 0;
let videoFlat = false;
let videoSpectrum: SpectrumTexture | null = null;
let videoFloor: HTMLImageElement | null = null;
let videoFloorSeconds = 0;

function isProjectionView(view: CubeView): boolean {
  return view.id === "video" || view.id === "floating";
}
function drawProjectionViews(): void {
  drawView(videoView, null);
  drawView(floatingView, null);
}
let cubeSpectrum: SpectrumTexture | HTMLImageElement | null = null;
let cubeSpectrumSeconds = 0;

/** Paint once per binding, independent of camera transforms and WebGL redraws. */
export function setCubeSpectrum(texture: SpectrumTexture | HTMLImageElement | null, coverage = 1, imageSeconds = 0, video = false): void {
  if (video) {
    videoFloor = texture instanceof HTMLImageElement ? texture : null;
    videoFloorSeconds = imageSeconds;
    drawProjectionViews();
  } else {
    cubeSpectrum = texture;
    cubeSpectrumSeconds = texture && "duration" in texture ? texture.duration : imageSeconds;
    if (texture) draw();
  }
  const backdrop = document.querySelector<HTMLElement>(video ? ".video-layout .cube-spectrum" : ".cube-stage .cube-spectrum");
  const canvas = backdrop?.querySelector("canvas");
  if (!backdrop || !canvas) return;
  backdrop.hidden = true;
  const studio = video ? document.querySelector<HTMLCanvasElement>(".st-spectrum canvas") : null;
  if (studio) studio.hidden = true;
  if (!texture) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  if (texture instanceof HTMLImageElement) {
    canvas.width = texture.naturalWidth;
    canvas.height = texture.naturalHeight;
    canvas.style.transform = "";
    ctx.drawImage(texture, 0, 0, canvas.width * coverage, canvas.height);
  } else {
    canvas.width = texture.width;
    canvas.height = texture.height;
    // WAV texture rows start at DC, unlike the catalog PNGs.
    canvas.style.transform = "scaleY(-1)";
    ctx.putImageData(new ImageData(new Uint8ClampedArray(texture.rgba), texture.width, texture.height), 0, 0);
  }
  backdrop.hidden = false;
  if (studio) {
    studio.width = canvas.width;
    studio.height = canvas.height;
    studio.style.transform = canvas.style.transform;
    studio.getContext("2d")?.drawImage(canvas, 0, 0);
    studio.hidden = false;
  }
  if (!video) syncClockUi();
}

export function fitCube(): void {
  setCubeCameraPreset("iso");
}

export function setCubeCameraPreset(preset: CameraPreset, video = false): void {
  if (preset === "cards" || preset === "words" || preset === "off") {
    captionAxes.mode = preset;
    for (const control of document.querySelectorAll<HTMLButtonElement>("[data-caption-mode]")) {
      control.setAttribute("aria-pressed", String(control.dataset.captionMode === preset));
    }
    draw();
    drawProjectionViews();
    return;
  }
  const camera = video ? videoCamera : state;
  camera.exploded = preset === "exploded";
  camera.orthographic = camera.exploded || preset === "above" || preset === "through";
  camera.zoom = 1;
  camera.panX = 0;
  camera.panY = 0;
  camera.travel = preset === "start" ? 1 : preset === "end" ? -1 : 0;
  if (camera.travel) {
    camera.yaw = camera.travel * Math.PI / 2;
    camera.pitch = 0;
  } else if (preset === "above") {
    camera.yaw = 0;
    camera.pitch = -Math.PI / 2;
  } else if (preset === "below") {
    camera.yaw = -0.25;
    camera.pitch = 1.15;
  } else if (preset === "through") {
    camera.yaw = 0;
    camera.pitch = 0;
  } else if (preset === "rotated") {
    camera.yaw = Math.PI / 4;
    camera.pitch = -0.72;
  } else if (preset === "exploded") {
    camera.yaw = -0.25;
    camera.pitch = -0.17;
  } else {
    camera.yaw = -0.45;
    camera.pitch = -0.55;
  }
  if (video) drawProjectionViews();
  else draw();
}

export function zoomCube(factor: number, video = false): void {
  const camera = video ? videoCamera : state;
  if (!Number.isFinite(factor) || factor <= 0) return;
  camera.zoom = Math.max(0.35, Math.min(8.0, camera.zoom * factor));
  if (video) drawProjectionViews();
  else draw();
}
const videoLayers = new Set(["spectrum", ...ACOUSTIC_LAYER_IDS, "grid"]);

export function setVideoProjection(flat: boolean): void {
  videoFlat = flat;
  drawProjectionViews();
}

export function setVideoSpectrum(spectrum: SpectrumTexture | null): void {
  videoSpectrum = spectrum;
  if (!spectrum || !videoFloor) setCubeSpectrum(spectrum, 1, 0, true);
  else if (videoFlat) drawProjectionViews();
}

export function setVideoLayer(id: string, visible: boolean): void {
  if (visible) videoLayers.add(id);
  else videoLayers.delete(id);
  drawProjectionViews();
}

function cameraFor(view: CubeView) {
  return view.id === "floating" ? floatingCamera : view.id === "video" ? videoCamera : state;
}

function layersFor(view: CubeView): LayerParams[] {
  if (!isProjectionView(view)) return listCubeLayers();
  return (view.layerNames ?? []).map((id, order) => ({
    id, order, on: videoLayers.has(id), opacity: 1, gain: 1, blend: "normal",
    scale: id === "volume" || id === "pace" || id === "pitch" || id === "timbre" ? "log" : "linear",
    relief: id === "volume" || id === "pace" || id === "pitch" ? 0.28 : 0.14,
    overlay: false,
  }));
}

export function bindVideoCube(canvas: HTMLCanvasElement): void {
  bindView(videoView, canvas, canvas.parentElement?.querySelector<HTMLCanvasElement>(".cube-labels") ?? null);
}

export function bindFloatingCube(canvas: HTMLCanvasElement, labels: HTMLCanvasElement | null): void {
  bindView(floatingView, canvas, labels);
}

export function unbindVideoCube(): void {
  unbindView(videoView);
  videoView.canvas = null;
  videoView.labels = null;
  videoFloor = null;
  videoSpectrum = null;
  videoView.points = [];
  videoView.meta = null;
  videoView.layerNames = [];
}

export function unbindFloatingCube(): void {
  unbindView(floatingView);
  floatingView.canvas = null;
  floatingView.labels = null;
  floatingView.points = [];
  floatingView.meta = null;
  floatingView.layerNames = [];
}

export function setVideoCube(source: unknown, url = ""): string | null {
  const parsed = source && typeof source === "object" ? parseCubeDoc(url, source as CubeDoc) : null;
  for (const view of [videoView, floatingView]) {
    view.points = typeof parsed === "object" && parsed ? parsed.points : [];
    view.meta = typeof parsed === "object" && parsed ? parsed.meta : null;
    view.layerNames = typeof parsed === "object" && parsed ? parsed.names : [];
    view.dataVersion += 1;
    hideFallback(view);
    if (view.glFailed && view.meta) showFallback(view, view.glFailed);
    drawView(view, null);
  }
  return typeof parsed === "string" ? parsed : videoView.glFailed || floatingView.glFailed || null;
}

export function videoAvailableLayers(): readonly string[] {
  return videoView.layerNames ?? [];
}

export function setVideoCubeTime(seconds: number): void {
  videoSeconds = seconds;
  drawView(videoView, null);
  drawView(floatingView, null);
}

export function setFloatingCubeCamera(preset: CameraPreset): void {
  const camera = floatingCamera;
  camera.exploded = preset === "exploded";
  camera.orthographic = camera.exploded || preset === "above" || preset === "through";
  camera.zoom = 1;
  camera.panX = 0;
  camera.panY = 0;
  camera.travel = preset === "start" ? 1 : preset === "end" ? -1 : 0;
  if (camera.travel) {
    camera.yaw = camera.travel * Math.PI / 2;
    camera.pitch = 0;
  } else if (preset === "above") {
    camera.yaw = 0;
    camera.pitch = -Math.PI / 2;
  } else if (preset === "through") {
    camera.yaw = 0;
    camera.pitch = 0;
  } else {
    camera.yaw = -0.45;
    camera.pitch = -0.55;
  }
  drawView(floatingView, null);
}

let loadRevision = 0;
const state = {
  semantic: null as SemanticCube | null,
  semanticCaption: "",
  layerIds: [] as string[],
  layers: new Map<string, LayerParams>(),
  exploded: false,
  orthographic: false,
  yaw: -0.45,
  pitch: -0.55,
  travel: 0,
  zoom: 1,
  panX: 0,
  panY: 0,
  scrub: 0,
  sourceUrl: "",
  clockListeners: new Set<(fraction: number) => void>(),
  rafId: 0 as number,
  audioClock: null as (() => number | null) | null,
  /** Compare mode: [primary side, compare side] on shared axes, or null when off. */
  compare: null as { sides: [CompareSide, CompareSide]; axes: SharedAxes } | null,
};

function ensureLayer(id: string, order: number): LayerParams {
  const existing = state.layers.get(id);
  if (existing) return existing;
  const isScalar = id === "volume" || id === "pace" || id === "pitch";
  const created: LayerParams = {
    id,
    on: true,
    opacity: 1,
    gain: 1,
    blend: "normal",
    scale: isScalar || id === "timbre" ? "log" : "linear",
    relief: isScalar ? 0.30 : 0.14,
    overlay: false,
    order,
  };
  state.layers.set(id, created);
  return created;
}

/**
 * Full vertical orbit: negative pitch looks from above (-1.55), 0 looks straight
 * through edge-on, positive pitch looks from below (+1.55). Draw order reverses
 * automatically when viewing from underneath.
 */
const PITCH_MIN = -Math.PI / 2;
const PITCH_MAX = Math.PI / 2;
function clampPitch(pitch: number): number {
  return Math.max(PITCH_MIN, Math.min(PITCH_MAX, pitch));
}

function dpr(): number {
  return Math.min(2, Math.max(1, window.devicePixelRatio || 1));
}

/**
 * Bind the WebGL cube canvas. The canvas fills its host: a ResizeObserver
 * sizes the backing store to CSS size x devicePixelRatio (clamped to 2), so
 * there is no fixed 640x360 buffer. An optional 2D label canvas draws ticks/axes.
 */
export function bindCube(canvas: HTMLCanvasElement, labels?: HTMLCanvasElement | null): void {
  bindView(primary, canvas, labels ?? null);
}

/** Bind the Compare pane's canvas (same camera, layers and clock as the primary cube). */
export function bindCompareCube(canvas: HTMLCanvasElement, labels?: HTMLCanvasElement | null): void {
  bindView(compareView, canvas, labels ?? null);
}

function bindView(view: CubeView, canvas: HTMLCanvasElement, labels: HTMLCanvasElement | null): void {
  unbindView(view);
  const listeners = new AbortController();
  const signal = listeners.signal;
  view.unbind = listeners;
  view.canvas = canvas;
  view.labels = labels;
  view.glCache = null;
  view.glLost = false;
  view.builtVersion = -1;
  view.glFailed = "";
  const camera = cameraFor(view);
  const redraw = isProjectionView(view) ? () => drawView(view, null) : draw;
  const fit = () => {
    const ratio = dpr();
    const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
    for (const node of [canvas, view.labels]) {
      if (!node) continue;
      if (node.width !== width) node.width = width;
      if (node.height !== height) node.height = height;
    }
    redraw();
  };
  view.fit = fit;
  if (typeof ResizeObserver !== "undefined") {
    view.resize = new ResizeObserver(fit);
    // The canvas too: Compare mode halves it without resizing the stage.
    view.resize.observe(canvas.parentElement ?? canvas);
    if (canvas.parentElement) view.resize.observe(canvas);
  }
  window.addEventListener("resize", fit, { signal });
  // Re-arm on DPR changes (display scaling, monitor moves, zoom).
  const watchDpr = () => {
    const query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    query.addEventListener("change", () => {
      if (signal.aborted) return;
      fit();
      watchDpr();
    }, { once: true, signal });
  };
  watchDpr();
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    view.glLost = true;
    view.glCache = null;
  }, { signal });
  canvas.addEventListener("webglcontextrestored", () => {
    view.glLost = false;
    view.glCache = null;
    view.builtVersion = -1;
    redraw();
  }, { signal });
  fit();
  let drag: { x: number; y: number; yaw: number; pitch: number; panX: number; panY: number; pan: boolean } | null = null;
  canvas.addEventListener("contextmenu", (event) => event.preventDefault(), { signal });
  canvas.addEventListener("pointerdown", (event) => {
    if (isProjectionView(view) && videoFlat) return;
    const pan = event.shiftKey || event.button === 1 || event.button === 2;
    drag = {
      x: event.clientX,
      y: event.clientY,
      yaw: camera.yaw,
      pitch: camera.pitch,
      panX: camera.panX ?? 0,
      panY: camera.panY ?? 0,
      pan,
    };
    canvas.setPointerCapture(event.pointerId);
  }, { signal });
  canvas.addEventListener("pointermove", (event) => {
    if (!drag) return;
    if (drag.pan) {
      const w = Math.max(1, canvas.clientWidth);
      const h = Math.max(1, canvas.clientHeight);
      camera.panX = Math.max(-2.5, Math.min(2.5, drag.panX + ((event.clientX - drag.x) / w) * 2));
      camera.panY = Math.max(-2.5, Math.min(2.5, drag.panY - ((event.clientY - drag.y) / h) * 2));
    } else {
      if (camera.travel) { camera.travel = 0; camera.zoom = 1; }
      camera.yaw = drag.yaw + (event.clientX - drag.x) * 0.01;
      camera.pitch = clampPitch(drag.pitch - (event.clientY - drag.y) * 0.01);
    }
    redraw();
  }, { signal });
  const end = () => {
    drag = null;
  };
  canvas.addEventListener("pointerup", end, { signal });
  canvas.addEventListener("pointercancel", end, { signal });
  canvas.addEventListener(
    "wheel",
    (event) => {
      if (isProjectionView(view) && videoFlat) return;
      event.preventDefault();
      if (view.id === "floating") {
        floatingCamera.zoom = Math.max(.35, Math.min(8, floatingCamera.zoom * (event.deltaY > 0 ? .90 : 1.11)));
        redraw();
      } else zoomCube(event.deltaY > 0 ? 0.90 : 1.11, view.id === "video");
    },
    { passive: false, signal },
  );
}

/** Drop every listener/observer bindCube added (called on re-render and teardown). */
export function unbindCube(): void {
  unbindView(primary);
  unbindView(compareView);
}

function unbindView(view: CubeView): void {
  view.unbind?.abort();
  view.unbind = null;
  view.resize?.disconnect();
  view.resize = null;
  view.fit = null;
}

export function getCubeMeta(): CubeMeta | null {
  return primary.meta ? { ...primary.meta } : null;
}

export function getFloatingCubeMeta(): CubeMeta | null {
  return floatingView.meta ? { ...floatingView.meta } : null;
}

export function boundCubeUrl(): string {
  return state.sourceUrl;
}

/** Short clip name from a cube URL: library_<name>_cube3d.json -> <name>. */
export function cubeNameFromUrl(url: string): string {
  const file = url.split("/").pop() ?? url;
  return file.replace(/\.json$/i, "").replace(/^library_/, "").replace(/_cube3d$/, "");
}

export function formatClock(seconds: number, tenths = false): string {
  if (!Number.isFinite(seconds) || seconds < 0) return tenths ? "0:00.0" : "0:00";
  const whole = Math.floor(seconds);
  const time = `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
  return tenths ? time + "." + (Math.floor(seconds * 10) % 10) : time;
}

/**
 * Playhead by SECONDS: audio time -> cube time bin using the cube's own bin size.
 * A cube shorter than the WAV is never stretched; past its end the bin clamps and
 * `beyond` is true.
 */
export function getCubePlayhead(): CubePlayhead | null {
  return playheadAt(primary.meta, state.scrub * (primary.meta?.durationS ?? 0));
}

export function playheadAt(meta: CubeMeta | null, seconds: number): CubePlayhead | null {
  if (!meta || meta.timeBins < 2) return null;
  const duration = meta.durationS ?? 0;
  const binSeconds = meta.binSeconds ?? (duration > 0 ? duration / meta.timeBins : 0);
  if (!(binSeconds > 0)) return null;
  const raw = Math.floor(seconds / binSeconds);
  const bin = Math.max(0, Math.min(meta.timeBins - 1, raw));
  const covers = meta.coversS ?? meta.timeBins * binSeconds;
  return { seconds, bin, timeBins: meta.timeBins, x: bin / (meta.timeBins - 1), beyond: seconds > covers + 1e-6 };
}

/** ONE clock: fraction 0..1 of the bound clip's WAV. Optionally notify audio scrubbers. */
export function setCubeScrub(fraction: number, opts?: { silent?: boolean }): void {
  if (!Number.isFinite(fraction) || (state.semantic && opts?.silent)) return;
  state.scrub = Math.max(0, Math.min(1, fraction));
  draw();
  if (!opts?.silent && !state.semantic) {
    for (const listener of state.clockListeners) listener(state.scrub);
  }
  const scrub = document.querySelector<HTMLInputElement>("#cube-scrub");
  if (scrub && !scrub.matches(":active")) scrub.value = String(Math.round(state.scrub * 1000));
  syncClockUi();
}

export function getCubeScrub(): number {
  return state.scrub;
}

/** Readout + coverage badge + covered scrub segment. Classes only (CSP style-src 'self'). */
function syncClockUi(): void {
  const plot = document.querySelector<HTMLElement>(".cube-plot");
  const head = getCubePlayhead();
  if (plot) {
    const stamp = !state.semantic && head ? formatClock(head.seconds, true) : "";
    if (plot.dataset.playhead !== stamp) plot.dataset.playhead = stamp;
  }
  const backdrop = document.querySelector<HTMLElement>(".cube-stage .cube-spectrum");
  if (backdrop && !backdrop.hidden) {
    // Match the 0.5rem footer inset and the native range thumb's 8px radius.
    const fraction = Math.round(state.scrub * 1000) / 1000;
    backdrop.style.setProperty("--head", `calc(${fraction * 100}% + ${0.5 - fraction}rem + ${8 - 16 * fraction}px)`);
  }
  if (state.semantic) {
    const clock = document.querySelector<HTMLElement>("#cube-clock");
    if (clock) {
      clock.textContent = axisValue(state.semantic.axes.x, state.scrub);
      clock.classList.remove("is-beyond");
    }
    const badge = document.querySelector<HTMLElement>("#cube-badge");
    if (badge) {
      badge.textContent = `Metric cube · ${state.semantic.source.kind} · ${state.semantic.source.label}`;
      badge.classList.remove("is-partial", "is-beyond");
    }
    const compareClock = document.querySelector<HTMLElement>("#cube-compare-clock");
    if (compareClock) compareClock.textContent = "";
    return;
  }
  const meta = primary.meta;
  const compareClock = document.querySelector<HTMLElement>("#cube-compare-clock");
  if (compareClock) {
    const heads = getComparePlayheads();
    compareClock.textContent = heads && meta ? sliceReadout(heads, meta.durationS ?? 0) : "";
  }
  const clock = document.querySelector<HTMLElement>("#cube-clock");
  if (clock) {
    clock.textContent = head && meta
      ? `${formatClock(head.seconds)} / ${formatClock(meta.durationS ?? 0)} \u00b7 bin ${head.bin} / ${head.timeBins - 1}${head.beyond ? " \u00b7 beyond cube" : ""}`
      : "";
    clock.classList.toggle("is-beyond", Boolean(head?.beyond));
  }
  const badge = document.querySelector<HTMLElement>("#cube-badge");
  if (badge) {
    if (meta && meta.durationS) {
      const covers = meta.coversS ?? meta.durationS;
      const full = covers >= meta.durationS - 1;
      badge.textContent = `Library \u00b7 cube covers 0:00\u2013${formatClock(covers)} of ${formatClock(meta.durationS)}${meta.revision ? ` \u00b7 rev ${meta.revision}` : ""}`;
      badge.classList.toggle("is-partial", !full);
      badge.classList.toggle("is-beyond", Boolean(head?.beyond));
    } else {
      badge.textContent = "";
    }
  }
  syncSliceReadout();
}

/**
 * LIVE viewport: drive cube time-bin from audio via rAF while playing.
 * getFraction returns 0..1 from the cube's bound Library WAV, or null if idle.
 */
export function startLiveCubeClock(getFraction: () => number | null): void {
  state.audioClock = getFraction;
  if (state.rafId) return;
  const tick = () => {
    state.rafId = window.requestAnimationFrame(tick);
    if (!state.audioClock) return;
    const fraction = state.audioClock();
    if (fraction === null || !Number.isFinite(fraction)) return;
    // silent: do not re-seek audio; only advance the bitdot time-slice + scrub UI
    setCubeScrub(fraction, { silent: true });
    const fp = document.querySelector<HTMLInputElement>("#fp-scrub");
    if (fp && !fp.matches(":active")) fp.value = String(Math.round(fraction * 1000));
  };
  state.rafId = window.requestAnimationFrame(tick);
}

export function stopLiveCubeClock(): void {
  state.audioClock = null;
  if (state.rafId) {
    window.cancelAnimationFrame(state.rafId);
    state.rafId = 0;
  }
}

export function onCubeClock(listener: (fraction: number) => void): () => void {
  state.clockListeners.add(listener);
  return () => {
    state.clockListeners.delete(listener);
  };
}

/** True while the Cube tab draws the comparison cube next to the bound one. */
export function isCompareOn(): boolean {
  return state.compare !== null;
}

/** Both sides (primary first) while Compare is on. */
export function getCompareSides(): [CompareSide, CompareSide] | null {
  return state.compare ? [{ ...state.compare.sides[0] }, { ...state.compare.sides[1] }] : null;
}

/**
 * The ONE slice on both cubes: seconds = the shared scrub fraction x the bound
 * WAV's duration (the same clock getCubePlayhead reads), mapped per cube by
 * its bin_seconds and cube_covers_s. Null when Compare is off.
 */
export function getComparePlayheads(): SliceHead[] | null {
  const compare = state.compare;
  const meta = primary.meta;
  if (!compare || !meta || !meta.durationS) return null;
  return slicesAt(state.scrub * meta.durationS, compare.sides, compare.axes);
}

export type CompareResult = { ok: true; message: string } | { ok: false; reason: string };

/**
 * Enter Compare mode: load `url` (a comparison cube of the bound clip's WAV)
 * into the second pane. `shas` are the asset envelopes' fields.source_sha256
 * for the bound cube and the comparison cube (assets.json). Refuses, and draws
 * nothing in the second pane, unless both cubes come from the same WAV.
 */
export async function loadCompareCube(url: string, shas: { primary: string | null; compare: string | null }): Promise<CompareResult> {
  const refuse = (reason: string): CompareResult => {
    exitCompare();
    return { ok: false, reason };
  };
  if (!primary.meta || !primary.doc) return refuse("Bind a library cube before comparing.");
  const boundUrl = primary.meta.url;
  const revision = loadRevision;
  const left = sideFromDoc(boundUrl, primary.doc, shas.primary);
  if (typeof left === "string") return refuse(left);
  let data: CubeDoc;
  try {
    const response = await fetch(url);
    if (revision !== loadRevision) return { ok: false, reason: "Cube binding superseded." };
    if (!response.ok) return refuse(`Comparison cube JSON did not load (${response.status}). Nothing is drawn in its place.`);
    data = await response.json();
  } catch (error) {
    if (revision !== loadRevision) return { ok: false, reason: "Cube binding superseded." };
    return refuse(`Comparison cube JSON did not load (${String(error)}). Nothing is drawn in its place.`);
  }
  if (revision !== loadRevision) return { ok: false, reason: "Cube binding superseded." };
  if (primary.meta?.url !== boundUrl) return refuse("The bound cube changed while the comparison cube loaded.");
  const right = sideFromDoc(url, data, shas.compare);
  if (typeof right === "string") return refuse(right);
  const verdict = checkPair(left, right);
  if (!verdict.ok) return refuse(verdict.reason);
  const parsed = parseCubeDoc(url, data);
  if (typeof parsed === "string") return refuse(`Comparison cube: ${parsed}`);
  compareView.points = parsed.points;
  compareView.layerNames = parsed.names;
  compareView.meta = parsed.meta;
  compareView.doc = data;
  const sides: [CompareSide, CompareSide] = [left, right];
  state.compare = { sides, axes: sharedAxes(sides) };
  primary.dataVersion += 1;
  compareView.dataVersion += 1;
  setCompareChrome();
  draw();
  syncClockUi();
  return { ok: true, message: `Compare: ${paneHeading(left)} | ${paneHeading(right)} · one slice, same WAV (sha256 ${left.sourceSha256.slice(0, 12)}…)` };
}

/** Leave Compare mode: the second pane empties and the bound cube returns to bin axes. */
export function exitCompare(): void {
  const was = state.compare !== null;
  state.compare = null;
  compareView.points = [];
  compareView.layerNames = undefined;
  compareView.meta = null;
  compareView.doc = null;
  compareView.dataVersion += 1;
  if (was) primary.dataVersion += 1;
  setCompareChrome();
  draw();
  syncClockUi();
}

/** Stage class, pane headings and aria labels for Compare mode. Classes only (CSP style-src 'self'). */
function setCompareChrome(): void {
  const compare = state.compare;
  const stage = primary.canvas?.closest<HTMLElement>(".cube-stage") ?? document.querySelector<HTMLElement>(".cube-stage");
  stage?.classList.toggle("is-compare", Boolean(compare));
  const heads: Array<[string, CompareSide | null]> = [
    ["#cube-pane-head-primary", compare ? compare.sides[0] : null],
    ["#cube-pane-head-compare", compare ? compare.sides[1] : null],
  ];
  for (const [selector, side] of heads) {
    const node = document.querySelector<HTMLElement>(selector);
    if (!node) continue;
    node.textContent = side ? paneHeading(side) : "";
    node.hidden = !side;
    if (side) node.dataset.method = side.method;
    else delete node.dataset.method;
  }
  if (primary.canvas) {
    primary.canvas.setAttribute(
      "aria-label",
      compare
        ? `${compare.sides[0].label} cube. Shared axes: seconds by Hz by layer. Drag to rotate both cubes, wheel to zoom.`
        : state.semantic ? "Semantic metric cube. Drag to rotate, wheel to zoom." : "Inverse-HDR bitdot cube. Drag to rotate, wheel to zoom.",
    );
  }
  if (compareView.canvas) {
    compareView.canvas.hidden = !compare;
    compareView.canvas.setAttribute(
      "aria-label",
      compare ? `${compare.sides[1].label} cube. Shared axes: seconds by Hz by layer. Drag to rotate both cubes, wheel to zoom.` : "Comparison cube (off)",
    );
  }
  if (compareView.labels) compareView.labels.hidden = !compare;
  const toggle = document.querySelector<HTMLButtonElement>("#cube-compare-toggle");
  if (toggle) {
    toggle.setAttribute("aria-pressed", compare ? "true" : "false");
    toggle.textContent = compare ? "Single" : "Compare";
  }
  primary.fit?.();
  compareView.fit?.();
}

export function setCubeLayer(layer: string, on: boolean): void {
  if (!state.layers.has(layer)) return; // never invent layers
  state.layers.get(layer)!.on = on;
  draw();
  syncSliceReadout();
}

export function setLayerOpacity(layer: string, opacity: number): void {
  if (!state.layers.has(layer)) return;
  state.layers.get(layer)!.opacity = Math.max(0, Math.min(1, opacity));
  draw();
}

export function setLayerGain(layer: string, gain: number): void {
  if (!state.layers.has(layer)) return;
  state.layers.get(layer)!.gain = Math.max(0.25, Math.min(3, gain));
  draw();
}

export function setLayerBlend(layer: string, blend: BlendMode): void {
  if (!state.layers.has(layer)) return;
  state.layers.get(layer)!.blend = blend;
  draw();
}

export function setLayerScale(layer: string, scale: ScaleMode): void {
  if (!state.layers.has(layer)) return;
  state.layers.get(layer)!.scale = scale;
  draw();
  syncSliceReadout();
}

export function setLayerRelief(layer: string, relief: number): void {
  if (!state.layers.has(layer)) return;
  state.layers.get(layer)!.relief = Math.max(0, Math.min(0.6, relief));
  draw();
}

export function setLayerOverlay(layer: string, overlay: boolean): void {
  if (!state.layers.has(layer)) return;
  state.layers.get(layer)!.overlay = overlay;
  draw();
}

const statsCache = new WeakMap<CubeView, { version: number; byLayer: Map<string, LayerStats> }>();

function layerStatsFor(view: CubeView): Map<string, LayerStats> {
  const cached = statsCache.get(view);
  if (cached && cached.version === view.dataVersion) return cached.byLayer;
  const groups = new Map<string, { vs: number[]; fMin: number; fMax: number }>();
  for (const pt of view.points) {
    let g = groups.get(pt.layer);
    if (!g) {
      g = { vs: [], fMin: pt.f, fMax: pt.f };
      groups.set(pt.layer, g);
    }
    g.vs.push(pt.v);
    if (pt.f < g.fMin) g.fMin = pt.f;
    if (pt.f > g.fMax) g.fMax = pt.f;
  }
  const byLayer = new Map<string, LayerStats>();
  for (const [id, g] of groups) {
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (const v of g.vs) {
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
    }
    const count = g.vs.length;
    const mean = count ? sum / count : 0;
    let varSum = 0;
    for (const v of g.vs) varSum += (v - mean) * (v - mean);
    const std = count ? Math.sqrt(varSum / count) : 0;
    byLayer.set(id, { min, max, mean, std, fSpan: g.fMax - g.fMin, count });
  }
  statsCache.set(view, { version: view.dataVersion, byLayer });
  return byLayer;
}

function syncSliceReadout(): void {
  const host = document.querySelector<HTMLElement>("#cube-slice-readout");
  if (!host) return;
  if (state.semantic || primary.points.length === 0) {
    host.replaceChildren();
    return;
  }
  const head = getCubePlayhead();
  const targetT = head ? head.x : state.scrub;
  const tol = head && head.timeBins > 1 ? 1.05 / (head.timeBins - 1) : 0.015;
  const stats = layerStatsFor(primary);
  const layers = listCubeLayers().filter((l) => l.on);
  const items: HTMLElement[] = [];
  for (const layer of layers) {
    const st = stats.get(layer.id);
    if (!st) continue;
    let sum = 0;
    let n = 0;
    let peak = -Infinity;
    for (const pt of primary.points) {
      if (pt.layer === layer.id && Math.abs(pt.t - targetT) <= tol) {
        sum += pt.v;
        if (pt.v > peak) peak = pt.v;
        n += 1;
      }
    }
    const label = layer.label ?? ACOUSTIC_LAYERS.find(([id]) => id === layer.id)?.[1] ?? layer.id;
    const chip = document.createElement("span");
    chip.className = "cube-slice-chip";
    chip.dataset.layer = layer.id;
    const scaleTag = layer.scale === "log" ? "log" : layer.scale === "variance" ? "σ" : "lin";
    if (n > 0) {
      const avg = sum / n;
      const z = st.std > 1e-4 ? (avg - st.mean) / st.std : 0;
      const zSign = z >= 0 ? "+" : "";
      chip.textContent = `${label} ${avg.toFixed(3)} (${zSign}${z.toFixed(1)}σ · ${scaleTag}${layer.overlay ? "·OL" : ""})`;
      chip.title = `${label}: slice mean=${avg.toFixed(4)}, peak=${peak.toFixed(4)}, layer range=[${st.min.toFixed(4)}, ${st.max.toFixed(4)}], μ=${st.mean.toFixed(4)}, σ=${st.std.toFixed(4)}`;
    } else {
      chip.textContent = `${label} — (μ${st.mean.toFixed(2)} ±${st.std.toFixed(2)} · ${scaleTag})`;
      chip.title = `${label}: no active points at this time slice. Layer μ=${st.mean.toFixed(4)}, σ=${st.std.toFixed(4)}`;
    }
    items.push(chip);
  }
  host.replaceChildren(...items);
}

/** Reorder by id list. Unknown ids ignored; missing kept at end. JSON layer set only. */
export function setLayerOrder(orderIds: string[]): void {
  const known = orderIds.filter((id) => state.layers.has(id));
  const rest = state.layerIds.filter((id) => !known.includes(id));
  state.layerIds = [...known, ...rest];
  state.layerIds.forEach((id, index) => {
    const params = state.layers.get(id);
    if (params) params.order = index;
  });
  draw();
}

export function listCubeLayers(): LayerParams[] {
  return state.layerIds.map((id) => ({ ...state.layers.get(id)! })).sort((a, b) => a.order - b.order);
}

function resetCube(): void {
  setCubeSpectrum(null);
  state.semantic = null;
  state.semanticCaption = "";
  if (state.compare) exitCompare();
  primary.points = [];
  primary.doc = null;
  state.layerIds = [];
  state.layers.clear();
  state.sourceUrl = "";
  primary.meta = null;
  primary.dataVersion += 1;
}

type CubeDoc = CubeDocFields & {
  points_preview?: CubePoint[];
  engine?: string;
  inv_hdr?: number;
  title?: string;
  duration_s?: number;
  cube_shape_f_t?: number[];
  bin_seconds?: number;
  cube_covers_s?: number;
  cube_revision?: number;
  pngUrl?: string;
  layers?: Record<string, unknown> | string[];
};

/** Parse measured acoustic layers. Legacy documents supply only the four original layers. */
export function parseCubeDoc(url: string, data: CubeDoc): { points: CubePoint[]; names: string[]; meta: CubeMeta } | string {
  const points = Array.isArray(data.points_preview) ? data.points_preview : [];
  const declared = Array.isArray(data.layers) ? data.layers : Object.keys(data.layers ?? {});
  const names = ACOUSTIC_LAYER_IDS.filter(name => declared.includes(name));
  const missing = CORE_LAYERS.filter(name => !names.includes(name));
  if (points.length === 0 || missing.length > 0) return "Cube JSON has no signal/tonality/confidence/quality preview.";
  const kept = points.filter(point => point && names.includes(point.layer)
    && [point.t, point.f, point.z, point.v].every(value => Number.isFinite(value) && value >= 0 && value <= 1));
  const name = cubeNameFromUrl(url);
  const shape = shapeOf(data);
  const durationS = typeof data.duration_s === "number" && data.duration_s > 0 ? data.duration_s : null;
  const binSeconds =
    typeof data.bin_seconds === "number" && data.bin_seconds > 0
      ? data.bin_seconds
      : durationS && shape[1] > 0
        ? durationS / shape[1]
        : null;
  const meta: CubeMeta = {
    url,
    name,
    title: typeof data.title === "string" && data.title ? data.title : `Inverse-HDR cube \u2014 ${name}`,
    invHdr: typeof data.inv_hdr === "number" ? data.inv_hdr : null,
    points: kept.length,
    freqBins: shape[0],
    timeBins: shape[1],
    durationS,
    binSeconds,
    coversS:
      typeof data.cube_covers_s === "number" && data.cube_covers_s > 0
        ? data.cube_covers_s
        : binSeconds && shape[1] > 0
          ? binSeconds * shape[1]
          : durationS,
    revision: typeof data.cube_revision === "number" ? data.cube_revision : null,
    pngUrl: typeof data.pngUrl === "string" && data.pngUrl.startsWith("/") ? data.pngUrl : "",
  };
  return { points: kept, names, meta };
}

export async function loadCube(url: string, readJson?: () => Promise<unknown>): Promise<string> {
  const revision = ++loadRevision;
  let data: CubeDoc;
  try {
    if (readJson) data = await readJson() as CubeDoc;
    else {
      const response = await fetch(url);
      if (revision !== loadRevision) return "Cube load superseded.";
      if (!response.ok) {
        resetCube();
        draw();
        return `Cube JSON did not load (${response.status}).`;
      }
      data = await response.json();
    }
  } catch (error) {
    if (revision !== loadRevision) return "Cube load superseded.";
    resetCube();
    draw();
    surfaceUiError(error, "cube");
    return `Cube JSON did not load (${String(error)}).`;
  }
  if (revision !== loadRevision) return "Cube load superseded.";
  const parsed = parseCubeDoc(url, data);
  if (typeof parsed === "string") {
    resetCube();
    draw();
    return parsed;
  }
  // A new bound cube ends Compare: the comparison cube belonged to the old WAV.
  state.semantic = null;
  state.semanticCaption = "";
  if (state.compare) exitCompare();
  setCompareChrome();
  setCubeSpectrum(null);
  primary.points = parsed.points;
  primary.doc = data;
  state.layerIds = [...parsed.names];
  state.layers.clear();
  parsed.names.forEach((id, index) => ensureLayer(id, index));
  state.scrub = 0;
  state.sourceUrl = url;
  primary.dataVersion += 1;
  primary.meta = parsed.meta;
  const { durationS, timeBins } = parsed.meta;
  draw();
  if (primary.glFailed) showFallback(primary, primary.glFailed);
  rebuildLayerMatrixUi();
  syncClockUi();
  const inv = primary.meta.invHdr === null ? "?" : primary.meta.invHdr.toFixed(4);
  const span = durationS ? ` \u00b7 ${formatClock(durationS)} \u00b7 ${timeBins} time bins` : "";
  return `${primary.meta.title} \u00b7 inv_hdr ${inv} \u00b7 ${primary.points.length} points${span} \u00b7 axes time bin / freq bin / layer`;
}

function shapeOf(data: { cube_shape_f_t?: unknown; layers?: Record<string, unknown> | string[] }): [number, number] {
  const direct = data.cube_shape_f_t;
  if (Array.isArray(direct) && direct.length === 2 && direct.every((n) => Number.isFinite(n) && n > 0)) {
    return [Number(direct[0]), Number(direct[1])];
  }
  if (data.layers && !Array.isArray(data.layers)) {
    for (const value of Object.values(data.layers)) {
      const shape = (value as { shape?: unknown })?.shape;
      if (Array.isArray(shape) && shape.length === 2 && shape.every((n) => Number.isFinite(n) && Number(n) > 0)) {
        return [Number(shape[0]), Number(shape[1])];
      }
    }
  }
  return [0, 0];
}

export function clearCube(message: string): void {
  loadRevision++;
  resetCube();
  setCompareChrome();
  draw();
  const caption = document.querySelector<HTMLElement>("#cube-caption");
  if (caption) caption.textContent = message;
  rebuildLayerMatrixUi();
  syncClockUi();
}

/** A validated native projection is rendered by the existing WebGL viewport. */
export function isSemanticCube(): boolean { return state.semantic !== null; }

export function semanticCubeDocument(): SemanticCube | null {
  if (!state.semantic) return null;
  const doc = structuredClone(state.semantic);
  doc.layers = listCubeLayers().map(params => {
    const source = doc.layers.find(layer => layer.id === params.id)!;
    return { ...source, enabled: params.on, opacity: params.opacity, gain: params.gain, blend: params.blend };
  });
  return doc;
}

export function semanticCubeCaption(): string { return state.semanticCaption; }

export function loadSemanticCube(result: SemanticResult): string {
  const { document: doc, projection } = result;
  loadRevision++;
  resetCube();
  state.semantic = structuredClone(doc);
  primary.points = projection.points;
  state.layerIds = doc.layers.map(layer => layer.id);
  doc.layers.forEach((layer, order) => state.layers.set(layer.id, {
    id: layer.id, label: layer.label, color: layer.color, position: layer.position,
    on: layer.enabled, opacity: layer.opacity, gain: layer.gain, blend: layer.blend,
    scale: "linear", relief: 0, overlay: false, order,
  }));
  state.scrub = 0;
  primary.meta = { url: "", name: doc.id, title: doc.title, invHdr: null, points: projection.points.length,
    freqBins: 0, timeBins: 0, durationS: null, binSeconds: null, coversS: null, revision: null, pngUrl: "" };
  primary.dataVersion++;
  state.semanticCaption = `${doc.source.label} · ${projection.points.length} observations · ${projection.skipped} missing · ${projection.clipped} clipped`;
  setCompareChrome();
  draw(); rebuildLayerMatrixUi(); setCubeScrub(0);
  return state.semanticCaption;
}

/** Build / refresh opacity·gain·blend·reorder controls from JSON layers only. */
export function rebuildLayerMatrixUi(): void {
  const host = document.querySelector<HTMLElement>("#cube-layer-matrix");
  if (!host) return;
  host.replaceChildren();
  const layers = listCubeLayers();
  const legend = document.querySelector<HTMLElement>(".cube-legend");
  if (legend) {
    legend.replaceChildren();
    const entries = layers.map(layer => ({ id: layer.id, label: layer.label ?? ACOUSTIC_LAYERS.find(([id]) => id === layer.id)?.[1] ?? layer.id }));
    for (const entry of entries) {
      const item = document.createElement("li");
      item.dataset.layer = entry.id;
      item.style.setProperty("--swatch", layerCss(entry.id));
      item.textContent = entry.label;
      legend.append(item);
    }
  }
  if (layers.length === 0) {
    const empty = document.createElement("p");
    empty.className = "summary";
    empty.textContent = "Select a library clip with cube data to view its layers.";
    host.append(empty);
    return;
  }
  const head = document.createElement("div");
  head.className = "cube-layer-row cube-layer-head";
  for (const label of ["", "Layer", "Scale", "Relief", "OL", "Opac", "Gain", "Blend", "", ""]) {
    const cell = document.createElement("span");
    cell.textContent = label;
    head.append(cell);
  }
  host.append(head);
  for (const layer of layers) {
    const row = document.createElement("div");
    row.className = "cube-layer-row";
    row.dataset.layerId = layer.id;

    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.checked = layer.on;
    toggle.dataset.cubeLayer = layer.id;
    toggle.setAttribute("aria-label", `Toggle ${layer.id}`);
    toggle.addEventListener("change", () => setCubeLayer(layer.id, toggle.checked));

    const stats = layerStatsFor(primary).get(layer.id);
    const name = document.createElement("span");
    name.className = "cube-layer-name";
    name.textContent = layer.label ?? layer.id;
    name.dataset.layer = layer.id; // swatch color via CSS class rules (CSP style-src self)
    if (stats) {
      name.title = `μ=${stats.mean.toFixed(4)} σ=${stats.std.toFixed(4)} [${stats.min.toFixed(4)}..${stats.max.toFixed(4)}] (${stats.count} pts)`;
    }

    const scaleSel = document.createElement("select");
    scaleSel.setAttribute("aria-label", `${layer.id} scale mode`);
    scaleSel.title = "Per-layer transfer curve: linear, log10, or variance (z-score σ)";
    for (const [val, txt] of [["linear", "lin"], ["log", "log"], ["variance", "var σ"]] as Array<[ScaleMode, string]>) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = txt;
      if (val === layer.scale) opt.selected = true;
      scaleSel.append(opt);
    }
    scaleSel.addEventListener("change", () => setLayerScale(layer.id, scaleSel.value as ScaleMode));

    const relief = document.createElement("input");
    relief.type = "range";
    relief.min = "0";
    relief.max = "60";
    relief.value = String(Math.round(layer.relief * 100));
    relief.setAttribute("aria-label", `${layer.id} vertical relief`);
    relief.title = "Vertical signal relief / 1D waveform expansion (0=flat, 60=high relief)";
    relief.addEventListener("input", () => setLayerRelief(layer.id, Number(relief.value) / 100));

    const overlay = document.createElement("input");
    overlay.type = "checkbox";
    overlay.checked = layer.overlay;
    overlay.setAttribute("aria-label", `Overlay ${layer.id} on shared correlation plane`);
    overlay.title = "Overlay: project onto shared y=0 plane to correlate directly with other overlaid layers";
    overlay.addEventListener("change", () => setLayerOverlay(layer.id, overlay.checked));

    const opacity = document.createElement("input");
    opacity.type = "range";
    opacity.min = "0";
    opacity.max = "100";
    opacity.value = String(Math.round(layer.opacity * 100));
    opacity.setAttribute("aria-label", `${layer.id} opacity`);
    opacity.title = "Layer opacity";
    opacity.addEventListener("input", () => setLayerOpacity(layer.id, Number(opacity.value) / 100));

    const gain = document.createElement("input");
    gain.type = "range";
    gain.min = "25";
    gain.max = "300";
    gain.value = String(Math.round(layer.gain * 100));
    gain.setAttribute("aria-label", `${layer.id} gain`);
    gain.title = "Signal gain multiplier";
    gain.addEventListener("input", () => setLayerGain(layer.id, Number(gain.value) / 100));

    const blend = document.createElement("select");
    blend.setAttribute("aria-label", `${layer.id} blend`);
    for (const mode of ["normal", "add", "multiply"] as BlendMode[]) {
      const opt = document.createElement("option");
      opt.value = mode;
      opt.textContent = mode;
      if (mode === layer.blend) opt.selected = true;
      blend.append(opt);
    }
    blend.addEventListener("change", () => setLayerBlend(layer.id, blend.value as BlendMode));

    const up = document.createElement("button");
    up.type = "button";
    up.textContent = "↑";
    up.setAttribute("aria-label", `Draw ${layer.id} earlier`);
    up.title = "Draw order only. Plane height stays fixed by layer.";
    up.addEventListener("click", () => {
      const ids = listCubeLayers().map((item) => item.id);
      const index = ids.indexOf(layer.id);
      if (index > 0) {
        [ids[index - 1], ids[index]] = [ids[index], ids[index - 1]];
        setLayerOrder(ids);
        rebuildLayerMatrixUi();
      }
    });

    const down = document.createElement("button");
    down.type = "button";
    down.textContent = "↓";
    down.setAttribute("aria-label", `Draw ${layer.id} later`);
    down.title = "Draw order only. Plane height stays fixed by layer.";
    down.addEventListener("click", () => {
      const ids = listCubeLayers().map((item) => item.id);
      const index = ids.indexOf(layer.id);
      if (index >= 0 && index < ids.length - 1) {
        [ids[index + 1], ids[index]] = [ids[index], ids[index + 1]];
        setLayerOrder(ids);
        rebuildLayerMatrixUi();
      }
    });

    row.append(toggle, name, scaleSel, relief, overlay, opacity, gain, blend, up, down);
    host.append(row);
  }
  if (!state.semantic) {
    const missing = ACOUSTIC_LAYERS.filter(([id]) => !state.layers.has(id));
    if (missing.length) {
      const note = document.createElement("p");
      note.className = "summary";
      note.textContent = `${missing.map(([, name]) => name).join(", ")} unavailable for this clip. Generate or analyze a new clip to measure them.`;
      host.append(note);
    }
  }
}

/** Layer planes stack vertically like the matplotlib reference: signal bottom, quality top. Flat, no jitter. */
function acousticPlanes(view: CubeView): Array<{ id: string; label: string; position: number }> {
  const names = view.layerNames ?? (view.id === "primary" ? state.layerIds : []);
  const positions = new Map<string, number>();
  for (const point of view.points) {
    if (!positions.has(point.layer)) positions.set(point.layer, point.z);
  }
  return ACOUSTIC_LAYERS.filter(([id]) => names.includes(id)).map(([id, label], index) => ({
    id, label, position: positions.get(id) ?? index / Math.max(1, names.length - 1),
  }));
}

function planeY(z: number): number {
  return -0.9 + z * 1.8;
}

function aspect(view: CubeView): number {
  const canvas = view.canvas;
  if (!canvas || canvas.clientHeight === 0) return 1;
  return canvas.clientWidth / canvas.clientHeight;
}

/** The shader's projection before zoom and vertical lift. */
function projectedUnit(view: CubeView, x: number, y: number, z: number): [number, number] {
  const cy = Math.cos(cameraFor(view).yaw);
  const sy = Math.sin(cameraFor(view).yaw);
  const cx = Math.cos(cameraFor(view).pitch);
  const sx = Math.sin(cameraFor(view).pitch);
  const box = cameraFor(view).exploded ? EXPLODED_BOX : BOX;
  x *= box[0];
  y *= box[1];
  z *= box[2];
  const x1 = x * cy - z * sy;
  const z1 = x * sy + z * cy;
  const y2 = y * cx - z1 * sx;
  const z2 = y * sx + z1 * cx;
  const w = cameraFor(view).orthographic ? CAMERA : Math.max(.04, view.eye + z2);
  const a = aspect(view);
  return [(x1 * SCALE) / (w * Math.max(1, a)), (y2 * SCALE * Math.min(1, a)) / w];
}

/** Same transform as the vertex shaders, for the 2D label overlay. Returns buffer pixel coords. */
function project(view: CubeView, x: number, y: number, z: number): { px: number; py: number } | null {
  const canvas = view.canvas;
  if (!canvas) return null;
  const [xUnit, yUnit] = projectedUnit(view, x, y, z);
  const zoom = zoomNow(view);
  const cam = cameraFor(view);
  const panX = cam.panX ?? 0;
  const panY = cam.panY ?? 0;
  return {
    px: ((xUnit * zoom + panX + 1) / 2) * canvas.width,
    py: ((1 - (yUnit * zoom + panY) - LIFT) / 2) * canvas.height,
  };
}

const SHARED_VS = `
  uniform float u_yaw;
  uniform float u_pitch;
  uniform float u_zoom;
  uniform vec2 u_pan;
  uniform float u_aspect;
  uniform vec3 u_box;
  uniform float u_camera;
  uniform float u_scale;
  uniform float u_lift;
  uniform float u_flat;
  uniform bool u_ortho;
  vec4 place(vec3 a) {
    if (u_flat > 0.5) return vec4(a.x * 0.96, a.z * 0.90, 0.0, 1.0);
    vec3 p = a * u_box;
    float cy = cos(u_yaw);
    float sy = sin(u_yaw);
    float cx = cos(u_pitch);
    float sx = sin(u_pitch);
    float x1 = p.x * cy - p.z * sy;
    float z1 = p.x * sy + p.z * cy;
    float y2 = p.y * cx - z1 * sx;
    float z2 = p.y * sx + z1 * cx;
    float w = u_ortho ? u_camera : u_camera + z2;
    float px = x1 * u_zoom * u_scale;
    float py = y2 * u_zoom * u_scale;
    if (u_aspect > 1.0) px = px / u_aspect; else py = py * u_aspect;
    return vec4(px + u_pan.x * w, py + (u_lift + u_pan.y) * w, -0.04, w);
  }
`;

const POINTS_VS = `
  attribute vec4 a_pt; // x, y(plane), z(freq), v
  uniform vec3 u_color;
  uniform float u_opacity;
  uniform float u_gain;
  uniform float u_head;
  uniform float u_band;
  uniform float u_point;
  uniform float u_scale_mode; // 0=linear, 1=log10, 2=variance(z-score)
  uniform float u_v_min;
  uniform float u_v_max;
  uniform float u_v_mean;
  uniform float u_v_std;
  uniform float u_relief;
  uniform float u_overlay;
  uniform float u_spread_1d;
  varying vec4 v_color;
  ${SHARED_VS}
  void main() {
    float span = max(u_v_max - u_v_min, 1e-4);
    float norm = clamp((a_pt.w - u_v_min) / span, 0.0, 1.0);
    float scaled = norm;
    if (u_scale_mode > 1.5) {
      float zscore = (a_pt.w - u_v_mean) / max(u_v_std, 1e-4);
      scaled = clamp(0.5 + zscore / 5.0, 0.0, 1.0);
    } else if (u_scale_mode > 0.5) {
      scaled = log(1.0 + 9.0 * norm) / 2.3025851;
    }
    vec3 pos = a_pt.xyz;
    if (u_overlay > 0.5) {
      pos.y = 0.0;
    }
    pos.y += (scaled - 0.5) * u_relief;
    if (u_spread_1d > 0.5 && u_relief > 0.001) {
      pos.z = mix(pos.z, (scaled * 2.0 - 1.0) * 0.85, clamp(u_relief * 3.0, 0.0, 1.0));
    }
    gl_Position = place(pos);
    float g = clamp(scaled * u_gain, 0.0, 1.0);
    float near = 1.0 - step(u_band, abs(a_pt.x - u_head));
    float alpha = (0.35 + 0.65 * g) * u_opacity * mix(0.76, 1.0, near);
    v_color = vec4(mix(u_color, vec3(1.0), 0.45 * near), alpha);
    gl_PointSize = u_point * (0.65 + 0.9 * g) * (1.0 + 0.9 * near);
  }
`;

const POINTS_FS = `
  precision mediump float;
  varying vec4 v_color;
  void main() {
    if (length(gl_PointCoord - vec2(0.5)) > 0.5) discard;
    gl_FragColor = vec4(v_color.rgb * v_color.a, v_color.a);
  }
`;

const LINES_VS = `
  attribute vec3 a_pos;
  attribute vec4 a_color;
  varying vec4 v_color;
  ${SHARED_VS}
  void main() {
    gl_Position = place(a_pos);
    v_color = a_color;
  }
`;

const LINES_FS = `
  precision mediump float;
  varying vec4 v_color;
  void main() { gl_FragColor = vec4(v_color.rgb * v_color.a, v_color.a); }
`;

function compile(gl: WebGLRenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("createShader failed");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
    const log = gl.getShaderInfoLog(shader) ?? "unknown";
    gl.deleteShader(shader);
    throw new Error(`shader compile failed: ${log}`);
  }
  return shader;
}

function link(gl: WebGLRenderingContext, vs: string, fs: string): WebGLProgram {
  const program = gl.createProgram();
  if (!program) throw new Error("createProgram failed");
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error(`program link failed: ${gl.getProgramInfoLog(program) ?? "unknown"}`);
  }
  return program;
}

function glCache(view: CubeView): GlCache | null {
  const canvas = view.canvas;
  if (!canvas || view.glLost || view.glFailed) return null;
  if (view.glCache) return view.glCache;
  const gl = canvas.getContext("webgl", { alpha: true, preserveDrawingBuffer: true, antialias: true });
  if (!gl) {
    showFallback(view, "WebGL is unavailable in this view.");
    return null;
  }
  try {
    view.glCache = {
      gl,
      points: link(gl, POINTS_VS, POINTS_FS),
      lines: link(gl, LINES_VS, LINES_FS),
      layerBuffers: new Map(),
      gridBuffer: null,
      gridCount: 0,
      headBuffer: gl.createBuffer(),
    };
    view.builtVersion = -1;
    return view.glCache;
  } catch (error) {
    surfaceUiError(error, "cube");
    showFallback(view, `WebGL shader error: ${String(error)}`);
    return null;
  }
}

/** The compare side for a view while Compare is on (shared seconds/Hz axes), else null (bin axes). */
function sideOf(view: CubeView): CompareSide | null {
  const compare = state.compare;
  if (!compare || isProjectionView(view)) return null;
  return view.id === "primary" ? compare.sides[0] : compare.sides[1];
}

/** Static VBOs built once per loaded cube (and after a context restore), not per frame. */
function buildBuffers(view: CubeView, cache: GlCache): void {
  if (view.builtVersion === view.dataVersion) return;
  const { gl } = cache;
  for (const entry of cache.layerBuffers.values()) gl.deleteBuffer(entry.buffer);
  cache.layerBuffers.clear();
  const side = sideOf(view);
  const axes = isProjectionView(view) ? null : state.compare?.axes ?? null;
  for (const { id } of layersFor(view)) {
    const data: number[] = [];
    for (const point of view.points) {
      if (point.layer !== id) continue;
      if (side && axes) {
        // Compare: seconds and Hz on axes shared by both cubes.
        const at = sharedPoint(side, axes, point.t, point.f);
        data.push(at.x * 2 - 1, planeY(point.z), at.y * 2 - 1, point.v);
      } else {
        data.push(point.t * 2 - 1, planeY(point.z), point.f * 2 - 1, point.v);
      }
    }
    const buffer = gl.createBuffer();
    if (!buffer) continue;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
    cache.layerBuffers.set(id, { buffer, count: data.length / 4 });
  }
  const grid = gridLines(view);
  if (cache.gridBuffer) gl.deleteBuffer(cache.gridBuffer);
  cache.gridBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, cache.gridBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(grid), gl.STATIC_DRAW);
  cache.gridCount = grid.length / 7;
  view.builtVersion = view.dataVersion;
}

function setShared(view: CubeView, gl: WebGLRenderingContext, program: WebGLProgram): void {
  const cam = cameraFor(view);
  gl.uniform1f(gl.getUniformLocation(program, "u_yaw"), cam.yaw);
  gl.uniform1f(gl.getUniformLocation(program, "u_pitch"), cam.pitch);
  gl.uniform1f(gl.getUniformLocation(program, "u_zoom"), zoomNow(view));
  gl.uniform2f(gl.getUniformLocation(program, "u_pan"), cam.panX ?? 0, cam.panY ?? 0);
  gl.uniform1f(gl.getUniformLocation(program, "u_aspect"), aspect(view));
  const box = cam.exploded ? EXPLODED_BOX : BOX;
  gl.uniform3f(gl.getUniformLocation(program, "u_box"), box[0], box[1], box[2]);
  gl.uniform1i(gl.getUniformLocation(program, "u_ortho"), cam.orthographic ? 1 : 0);
  gl.uniform1f(gl.getUniformLocation(program, "u_camera"), view.eye);
  gl.uniform1f(gl.getUniformLocation(program, "u_scale"), SCALE);
  gl.uniform1f(gl.getUniformLocation(program, "u_lift"), LIFT);
  gl.uniform1f(gl.getUniformLocation(program, "u_flat"), isProjectionView(view) && videoFlat ? 1 : 0);
}

function drawLines(view: CubeView, cache: GlCache, buffer: WebGLBuffer | null, count: number, faces = 0): void {
  if (!buffer || count === 0) return;
  const { gl, lines } = cache;
  gl.useProgram(lines);
  setShared(view, gl, lines);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  const pos = gl.getAttribLocation(lines, "a_pos");
  const col = gl.getAttribLocation(lines, "a_color");
  gl.enableVertexAttribArray(pos);
  gl.vertexAttribPointer(pos, 3, gl.FLOAT, false, 28, 0);
  gl.enableVertexAttribArray(col);
  gl.vertexAttribPointer(col, 4, gl.FLOAT, false, 28, 12);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  if (faces) gl.drawArrays(gl.TRIANGLES, 0, faces);
  gl.drawArrays(gl.LINES, faces, count - faces);
  gl.disableVertexAttribArray(col);
}

function drawSpectrum(view: CubeView, cache: GlCache, track?: CaptionCard[]): void {
  const flat = isProjectionView(view) && videoFlat;
  const videoTexture = flat ? videoSpectrum : videoFloor ?? videoSpectrum;
  const spectrum = isProjectionView(view) ? (videoLayers.has("spectrum") ? videoTexture : null)
    : state.semantic ? null : cubeSpectrum;
  const image = spectrum instanceof HTMLImageElement;
  const seconds = track ? 1 : image ? (isProjectionView(view) ? videoFloorSeconds : cubeSpectrumSeconds) : spectrum?.duration;
  if (!seconds || seconds <= 0) return;
  const { gl } = cache;
  const newTexture = track ? !cache.caption : !cache.spectrum?.data;
  if (!cache.spectrum) {
    const buffer = gl.createBuffer();
    const texture = gl.createTexture();
    if (!buffer || !texture) return;
    const program = link(gl, `
      attribute vec4 a_vertex;
      uniform bool u_card;
      attribute vec4 a_word;
      uniform float u_phase;
      uniform float u_travel;
      uniform vec4 u_page;
      uniform float u_pageTime;
      varying float v_shade;
      varying float v_alpha;
      varying vec2 v_uv;
      ${SHARED_VS}
      void main() {
        v_uv = a_vertex.zw;
        v_shade = a_word.w;
        v_alpha = 1.0;
        if (!u_card) {
          gl_Position = place(vec3(a_vertex.x, -1.0, a_vertex.y));
          return;
        }

        // The helix lives in the cube. Only the readable face switches ends.
        float q = a_word.y - u_phase;
        float focus = exp(-1.32*q*q);
        float angle = q * 1.32;
        float size = .53 + .47 * focus;
        float halfDepth = .036 * size;
        float time = clamp(a_word.x - .042*cos(angle), -.985 + halfDepth, .985 - halfDepth);
        float forward = sin(u_yaw) * cos(u_pitch);
        float facing = u_travel != 0.0 ? u_travel :
          (u_ortho ? forward : u_camera * forward + time * u_box.x);
        float end = facing > 0.0 ? -1.0 : 1.0;
        float roll = .095 * sin(angle - .7);
        float x = a_vertex.x * size * .695;
        float y = a_vertex.y * size;
        float back = a_word.z * size;
        // Reserve the outlined glyph extents before moving the baseline. The
        // final bound also covers the sampled side walls at the atlas edges.
        float across = (.97 - .86*size) * sin(angle);
        float height = clamp(-.35*q, -.97 + .40*size, .97 - .40*size);
        vec3 p = vec3(
          time + end * halfDepth * (1.0 - 2.0*a_word.z),
          height + y*cos(roll) + x*sin(roll) + .034*sin(angle + 2.0*x) - .029*back,
          across + end * (x*cos(roll) - y*sin(roll) + .028*back));
        if (u_page.w != 0.0) {
          p = vec3(u_pageTime - u_page.w * .006 * a_word.z,
                   u_page.y + a_vertex.y * u_page.z,
                   u_page.w * (u_page.x + a_vertex.x * u_page.z) * .695);
        }
        p = clamp(p, vec3(-.985), vec3(.985));
        vec4 clip = place(p);
        float depth = dot(p*u_box, vec3(forward, sin(u_pitch), cos(u_yaw)*cos(u_pitch)));
        clip.z = u_ortho ? .20*depth*clip.w : clip.w - .06;
        gl_Position = clip;
        if (u_page.w == 0.0) v_alpha = (1.0 - smoothstep(2.0, 3.1, abs(q))) * (.78 + .22 * focus);
      }
    `, `
      precision mediump float;
      uniform sampler2D u_map;
      uniform float u_intensity;
      uniform bool u_card;
      uniform vec3 u_read;
      varying vec2 v_uv;
      varying float v_shade;
      varying float v_alpha;
      void main() {
        vec2 uv = v_uv;
        vec4 texel = texture2D(u_map, uv);
        if (u_card) {
          if (v_alpha < .01) discard;
          bool spoken = uv.y < u_read.y || (uv.y < u_read.z && uv.x < u_read.x);
          if (v_shade > 0.0) {
            vec3 edge = spoken ? vec3(.04,.72,.46) : vec3(.10,.52,1.0);
            texel = vec4(edge * v_shade, .92);
          } else {
            if (texel.a < .12) discard;
            if (spoken && texel.r > 0.5) texel.rgb *= vec3(0.25, 1.0, 0.55);
          }
          gl_FragColor = vec4(texel.rgb * texel.a, texel.a) * (u_intensity * v_alpha);
        } else {
          gl_FragColor = vec4(texel.rgb * u_intensity, 1.0);
        }
      }
    `);
    cache.spectrum = { buffer, texture, program, data: null };
  }
  const { buffer, texture, program } = cache.spectrum;
  gl.activeTexture(gl.TEXTURE0);
  gl.useProgram(program);
  gl.uniform1i(gl.getUniformLocation(program, "u_card"), track ? 1 : 0);
  let phase = 0;
  const page = track && captionAxes.mode === "cards";
  let pageSide = 0;
  if (track) {
    const ms = Math.round(1000 * (isProjectionView(view) ? videoSeconds : state.scrub * (primary.meta?.durationS ?? 0)));
    const span = 1000 * ((!isProjectionView(view) && state.compare?.axes.timeMaxS) ||
      view.meta?.coversS || view.meta?.durationS || 0);
    if (!span) return;
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    const pairs = [[.30, .87, .93], [.72, .61, 1], [1, .76, .36], [.35, .93, .62]];
    // Batch the entire track once. Each box stops at its final word, leaving silent gaps open.
    if (cache.volumes?.track !== track || cache.volumes.span !== span) {
      const batch = cache.volumes?.buffer ?? gl.createBuffer();
      if (!batch) return;
      const surfaces: number[] = [], outlines: number[] = [];
      const density = Math.min(1, 24 / track.length);
      for (const [index, cue] of track.entries()) {
        if (cue[0][0] >= span) break;
        const from = 2 * cue[0][0] / span - 1;
        const to = 2 * Math.min(1, cue[cue.length - 1][1] / span) - 1;
        const tint = pairs[index % pairs.length];
        const edge = [...tint, .12 + .23 * density];
        const side = [...tint, .07 * density];
        for (let i = 0; i < 4; i++) {
          const a = corners[i], b = corners[(i + 1) % 4];
          const p = [from, ...a], q = [from, ...b], r = [to, ...a], s = [to, ...b];
          surfaces.push(...p, ...side, ...q, ...side, ...r, ...side, ...r, ...side, ...q, ...side, ...s, ...side);
          pushSeg(outlines, p, q, edge);
          pushSeg(outlines, p, r, edge);
          pushSeg(outlines, r, s, edge);
        }
        // For dense tracks keep the shells and expand individual word planes on the current card.
        if (track.length <= 64) {
          for (const [i, word] of cue.entries()) {
            if (!i || word[0] >= span) continue;
            const x = 2 * word[0] / span - 1;
            const color = [...pairs[(i >> 1) % pairs.length], .10 * density];
            for (let j = 0; j < 4; j++) pushSeg(outlines, [x, ...corners[j]], [x, ...corners[(j + 1) % 4]], color);
          }
        }
      }
      const packed = new Float32Array(surfaces.length + outlines.length);
      packed.set(surfaces);
      packed.set(outlines, surfaces.length);
      gl.bindBuffer(gl.ARRAY_BUFFER, batch);
      gl.bufferData(gl.ARRAY_BUFFER, packed, gl.STATIC_DRAW);
      cache.volumes = { track, span, buffer: batch, count: packed.length / 7, faces: surfaces.length / 7 };
    }
    const volumes = cache.volumes;
    drawLines(view, cache, volumes.buffer, volumes.count, volumes.faces);
    // Read the same first-word boundary as Studio. Include the neighboring words so the flow continues across card boundaries.
    let low = 0, high = track.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (track[mid][0][0] <= ms) low = mid;
      else high = mid;
    }
    const card = track[low];
    if (card[0][0] >= span) return;
    if (cache.caption?.card !== card || cache.caption.span !== span) {
      const previous = track.slice(Math.max(0, low - 3), low).flat().slice(-3);
      const following = track.slice(low + 1, low + 4).flat().slice(0, 3);
      const ribbon = [...previous, ...card, ...following];
      const rows = ribbon.length;
      const sheet = document.createElement("canvas");
      sheet.width = 1024;
      sheet.height = Math.min(2048, rows * 112);
      const ctx = sheet.getContext("2d");
      const ink = cache.caption?.texture ?? gl.createTexture();
      const mesh = cache.caption?.mesh ?? gl.createBuffer();
      if (!ctx || !ink || !mesh) return;
      const fontSize = Math.floor(sheet.height / rows * .79);
      ctx.font = '900 ' + fontSize + 'px "Segoe UI", sans-serif';
      ctx.textBaseline = "middle";
      ctx.strokeStyle = "#021427";
      ctx.lineWidth = fontSize * .08;
      ctx.lineJoin = "round";
      const words: NonNullable<GlCache["caption"]>["words"] = [];
      for (const [row, [start, end, text]] of ribbon.entries()) {
        const width = Math.min(sheet.width * .94, ctx.measureText(text).width);
        const x = (sheet.width - width) / 2;
        const y = sheet.height * (row + .5) / rows;
        const face = ctx.createLinearGradient(0, y - fontSize * .35, 0, y + fontSize * .4);
        face.addColorStop(0, "#fff");
        face.addColorStop(.6, "#eef9ff");
        face.addColorStop(1, "#90d3ff");
        ctx.fillStyle = face;
        ctx.strokeText(text, x, y, width);
        ctx.fillText(text, x, y, width);
        words.push({ start, end, left: x / sheet.width, width: width / sheet.width, row, offset: 0, count: 0, extent: 0 });
      }
      // Pack independent word solids into one buffer. Each run of ink has two
      // caps, with walls only at the outer contours and the holes in letters.
      const { width: w, height: h } = sheet;
      const pixels = ctx.getImageData(0, 0, w, h).data;
      const geometry: number[] = [];
      for (const [i, word] of words.entries()) {
        if (word.start >= span) break;
        const time = (word.start + Math.min(span, word.end)) / span - 1;
        const unit = Math.min(.355 / fontSize, 1.50 / Math.max(1, word.width * w));
        word.extent = word.width * w * unit;
        const x0 = Math.max(0, Math.floor(word.left * w - fontSize * .18)), x1 = w - x0;
        const y0 = Math.round(i * h / rows), y1 = Math.round((i + 1) * h / rows);
        const cy = (y0 + y1) / 2;
        word.offset = geometry.length / 8;
        for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
          const p = 4 * (y * w + x) + 3;
          if (pixels[p] < 126) continue;
          if (x === x0 || pixels[p - 8] < 126 || (x - x0) % 16 === 0) {
            let right = x + 2;
            while (right < x1 && (right - x0) % 16 && pixels[p + 4 * (right - x)] >= 126) right += 2;
            for (const far of [0, 1]) for (const corner of [0, 1, 2, 0, 2, 3]) {
              const px = corner === 0 || corner === 3 ? x : right;
              const py = corner < 2 ? y : y + 2;
              geometry.push((px - w/2)*unit, (cy - py)*unit, px/w, py/h, time, i, far, 0);
            }
          }
          for (let side = 0; side < 4; side++) {
            const vertical = side < 2;
            const step = side % 2 ? 2 : -2;
            const outside = vertical ? x + step < x0 || x + step >= x1 : y + step < y0 || y + step >= y1;
            if (!outside && pixels[p + step * 4 * (vertical ? 1 : w)] >= 126) continue;
            const u = (x + (side === 1 ? 2 : 0)) / w;
            const v = (y + (side === 3 ? 2 : 0)) / h;
            const light = side === 2 ? 1 : side === 3 ? .46 : .76;
            for (const corner of [0, 1, 2, 0, 2, 3]) {
              const far = corner >= 2;
              const along = corner === 1 || corner === 2;
              const s = u + (along && !vertical ? 2 / w : 0);
              const t = v + (along && vertical ? 2 / h : 0);
              geometry.push((s*w - w/2)*unit, (cy - t*h)*unit, s, t, time, i, far ? 1 : 0, far ? light * .34 : light);
            }
          }
        }
        word.count = geometry.length / 8 - word.offset;
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(geometry), gl.STATIC_DRAW);
      gl.bindTexture(gl.TEXTURE_2D, ink);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sheet);
      cache.caption = { card, texture: ink, mesh, span, words, rows, first: previous.length };
    }
    const { texture: ink, rows, words, first } = cache.caption;
    const start = 2 * card[0][0] / span - 1;
    const finish = 2 * Math.min(1, card[card.length - 1][1] / span) - 1;
    const inside = ms >= card[0][0] && ms < card[card.length - 1][1];
    const rim = inside ? [.23, 1, .54, .95] : [.25, .68, 1, .77];
    const glass = [rim[0], rim[1], rim[2], inside ? .16 : .085];
    const vertices: number[] = [], edges: number[] = [];
    for (let i = 0; i < 4; i++) {
      const a = corners[i], b = corners[(i + 1) % 4];
      const p = [start, ...a], q = [start, ...b], r = [finish, ...a], s = [finish, ...b];
      vertices.push(...p, ...glass, ...q, ...glass, ...r, ...glass, ...r, ...glass, ...q, ...glass, ...s, ...glass);
      pushSeg(edges, p, q, rim);
      pushSeg(edges, p, r, rim);
      pushSeg(edges, r, s, rim);
    }
    for (const corner of [0, 1, 2, 0, 2, 3]) {
      vertices.push(finish, ...corners[corner], rim[0], rim[1], rim[2], .045);
    }
    let cursor = words[first];
    for (let i = 0; i < card.length; i++) {
      const word = words[first + i];
      if (word.start >= span) break;
      if (ms >= word.start) cursor = word;
      const active = ms >= word.start && ms < word.end;
      const color = active ? [.15, 1, .45] : pairs[(i >> 1) % pairs.length];
      const x = 2 * word.start / span - 1;
      for (const corner of [0, 1, 2, 0, 2, 3]) {
        vertices.push(x, ...corners[corner], ...color, active ? .095 : .009);
      }
      for (let side = 0; side < 4; side++) {
        pushSeg(edges, [x, ...corners[side]], [x, ...corners[(side + 1) % 4]],
          [...color, active ? 1 : .42]);
      }
    }
    // The playhead has already drawn. Reuse its dynamic buffer for the caption volume.
    gl.bindBuffer(gl.ARRAY_BUFFER, cache.headBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([...vertices, ...edges]), gl.DYNAMIC_DRAW);
    drawLines(view, cache, cache.headBuffer, (vertices.length + edges.length) / 7, vertices.length / 7);
    gl.useProgram(program);
    gl.bindTexture(gl.TEXTURE_2D, ink);
    if (page) {
      const cam = cameraFor(view);
      const forward = Math.sin(cam.yaw) * Math.cos(cam.pitch);
      const facing = cam.travel || (cam.orthographic ? forward : view.eye * forward + (start + finish) * BOX[0] / 2);
      pageSide = facing > 0 ? -1 : 1;
      const face = cam.travel ? (pageSide < 0 ? finish : start) : (pageSide < 0 ? start : finish);
      gl.uniform1f(gl.getUniformLocation(program, "u_pageTime"), Math.max(-.99, Math.min(.99, face)));
    }
    const fill = Math.max(0, Math.min(1, (ms - cursor.start) / (cursor.end - cursor.start)));
    phase = cursor.row + fill - .5;
    gl.uniform1f(gl.getUniformLocation(program, "u_phase"), phase);
    gl.uniform1f(gl.getUniformLocation(program, "u_travel"), cameraFor(view).travel);
    gl.uniform3f(gl.getUniformLocation(program, "u_read"), cursor.left + cursor.width * fill,
      cursor.row / rows, (cursor.row + 1) / rows);
  } else if (spectrum) {
    gl.bindTexture(gl.TEXTURE_2D, texture);
  } else return;
  if (!track && spectrum && cache.spectrum.data !== spectrum) {
    if (image) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, spectrum);
    } else {
      const { width, height, rgba } = spectrum;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    }
    cache.spectrum.data = spectrum;
  }
  if (newTexture) {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }
  // Shared seconds in Compare, individual cube coverage otherwise. Never extend data past the WAV.
  const axes = isProjectionView(view) ? null : state.compare?.axes;
  const coverage = flat || track ? seconds : axes?.timeMaxS || view.meta?.coversS || seconds;
  const end = Math.min(1, coverage / seconds);
  const right = 2 * Math.min(1, seconds / coverage) - 1;
  // PNG rows run high to low, measured FFT rows low to high.
  const low = track || image ? 1 : 0;
  const high = 1 - low;
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  setShared(view, gl, program);
  gl.uniform1i(gl.getUniformLocation(program, "u_map"), 0);
  gl.uniform1f(gl.getUniformLocation(program, "u_intensity"), flat ? 1 : 0.95);
  const vertex = gl.getAttribLocation(program, "a_vertex");
  if (track && cache.caption) {
    const word = gl.getAttribLocation(program, "a_word");
    gl.bindBuffer(gl.ARRAY_BUFFER, cache.caption.mesh);
    gl.enableVertexAttribArray(vertex);
    gl.enableVertexAttribArray(word);
    gl.vertexAttribPointer(vertex, 4, gl.FLOAT, false, 32, 0);
    gl.vertexAttribPointer(word, 4, gl.FLOAT, false, 32, 16);
    gl.depthMask(true);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    const layout = gl.getUniformLocation(program, "u_page");
    gl.uniform4f(layout, 0, 0, 0, 0);
    const { words, first, card } = cache.caption;
    const lines = Math.ceil(card.length / 2);
    for (const shape of words) {
      if (page) {
        const index = shape.row - first;
        if (index < 0 || index >= card.length) continue;
        const line = Math.floor(index / 2);
        const a = words[first + 2 * line].extent;
        const b = 2 * line + 1 < card.length ? words[first + 2 * line + 1].extent : 0;
        const gap = b ? .09 : 0;
        const scale = Math.min(1.12, 2.56 / (a + gap + b));
        const x = (index % 2 ? a + gap : -b - gap) * scale / 2;
        gl.uniform4f(layout, x, .91 * (1 - (2 * line + 1) / lines), scale, pageSide);
      }
      if (shape.count && (page || Math.abs(shape.row - phase) < 3.1)) {
        gl.drawArrays(gl.TRIANGLES, shape.offset, shape.count);
      }
    }
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.disableVertexAttribArray(word);
    gl.disableVertexAttribArray(vertex);
    return;
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
    -1, -1, 0, low, right, -1, end, low,
    -1,  1, 0, high, right, 1, end, high,
  ]), gl.STREAM_DRAW);
  gl.enableVertexAttribArray(vertex);
  gl.vertexAttribPointer(vertex, 4, gl.FLOAT, false, 0, 0);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.disableVertexAttribArray(vertex);
}

function drawVideoFlatGrid(view: CubeView, cache: GlCache): void {
  const { gl } = cache;
  if (!cache.flatGrid) {
    const buffer = gl.createBuffer();
    if (!buffer) return;
    const color = [0.07, 0.10, 0.14, 0.25];
    const segments: number[] = [];
    for (let i = 0; i <= 8; i++) {
      const at = i / 4 - 1;
      pushSeg(segments, [at, 0, -1], [at, 0, 1], color);
      pushSeg(segments, [-1, 0, at], [1, 0, at], color);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(segments), gl.STATIC_DRAW);
    cache.flatGrid = { buffer, count: segments.length / 7 };
  }
  drawLines(view, cache, cache.flatGrid.buffer, cache.flatGrid.count);
}

/** Draw every bound view from the same clock (state.scrub), so Compare's two slices never drift. */
export function draw(): void {
  const heads = getComparePlayheads();
  drawView(primary, heads?.[0] ?? null);
  if (state.compare) drawView(compareView, heads?.[1] ?? null);
}

function drawView(view: CubeView, slice: SliceHead | null): void {
  const canvas = view.canvas;
  if (!canvas) return;
  const cache = glCache(view);
  if (!cache) return;
  const { gl } = cache;
  hideFallback(view);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  const camera = cameraFor(view);
  const clock = isProjectionView(view) ? videoSeconds : state.scrub * (primary.meta?.durationS ?? 0);
  const span = (!isProjectionView(view) && state.compare?.axes.timeMaxS) || view.meta?.coversS || view.meta?.durationS;
  const focus = span ? Math.min(1, clock / span) : state.scrub;
  view.eye = camera.travel ? 1.8 / camera.zoom - camera.travel * (2 * focus - 1) * BOX[0] : CAMERA;
  drawLabels(view, slice);
  if (view.points.length === 0 && !(isProjectionView(view) && (videoSpectrum || videoFloor))) return;
  buildBuffers(view, cache);
  gl.disable(gl.DEPTH_TEST);
  gl.depthMask(false);
  gl.enable(gl.BLEND);
  drawSpectrum(view, cache);
  if (!isProjectionView(view) || videoLayers.has("grid")) {
    if (isProjectionView(view) && videoFlat) drawVideoFlatGrid(view, cache);
    else drawLines(view, cache, cache.gridBuffer, cache.gridCount);
  }
  let headX = -1;
  let planeX = -1;
  let band = 0;
  if (!isProjectionView(view) && state.semantic) {
    headX = state.scrub * 2 - 1;
    planeX = headX;
    band = 0.04;
  } else if (slice) {
    // Compare: the slice plane sits at the clock's exact second (same x on both cubes);
    // the highlight band follows this cube's own bin under it.
    planeX = slice.x * 2 - 1;
    headX = slice.binX * 2 - 1;
    band = 1.01 * 2 * slice.binWidth;
  } else {
    const head = isProjectionView(view) ? playheadAt(view.meta, videoSeconds) : getCubePlayhead();
    headX = head ? head.x * 2 - 1 : -1;
    const coverage = videoFlat ? videoSpectrum?.duration : view.meta?.coversS ?? videoSpectrum?.duration ?? videoFloorSeconds;
    planeX = isProjectionView(view) && coverage ? 2 * Math.min(1, videoSeconds / coverage) - 1 : headX;
    band = head ? 1.01 * (2 / Math.max(1, head.timeBins - 1)) : 0;
  }
  // Playhead frame + translucent plane at the bound clip's current time.
  const headLines: number[] = [];
  if (isProjectionView(view) && videoFlat) {
    pushSeg(headLines, [planeX, 0, -1], [planeX, 0, 1], [0.16, 0.83, 1, 1]);
  } else {
    headLines.push(...playheadLines(planeX));
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, cache.headBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(headLines), gl.DYNAMIC_DRAW);
  drawLines(view, cache, cache.headBuffer, headLines.length / 7);
  const { points } = cache;
  gl.useProgram(points);
  setShared(view, gl, points);
  gl.uniform1f(gl.getUniformLocation(points, "u_head"), headX);
  gl.uniform1f(gl.getUniformLocation(points, "u_band"), band);
  gl.uniform1f(
    gl.getUniformLocation(points, "u_point"),
    Math.max(1.6, Math.min(5, canvas.clientHeight / 150)) * dpr() * 0.85,
  );
  const loc = gl.getAttribLocation(points, "a_pt");
  gl.enableVertexAttribArray(loc);
  const stats = layerStatsFor(view);
  const orderedLayers = layersFor(view);
  const drawOrder = cameraFor(view).pitch > 0 ? [...orderedLayers].reverse() : orderedLayers;
  for (const layer of drawOrder) {
    if (!layer.on) continue;
    const entry = cache.layerBuffers.get(layer.id);
    if (!entry || entry.count === 0) continue;
    const st = stats.get(layer.id);
    const color = layer.color ? hexRgb(layer.color) : LAYER_COLORS[layer.id] ?? [0.7, 0.7, 0.7];
    gl.uniform3f(gl.getUniformLocation(points, "u_color"), color[0], color[1], color[2]);
    gl.uniform1f(gl.getUniformLocation(points, "u_opacity"), layer.opacity);
    gl.uniform1f(gl.getUniformLocation(points, "u_gain"), layer.gain);
    gl.uniform1f(
      gl.getUniformLocation(points, "u_scale_mode"),
      layer.scale === "variance" ? 2.0 : layer.scale === "log" ? 1.0 : 0.0,
    );
    gl.uniform1f(gl.getUniformLocation(points, "u_v_min"), st ? st.min : 0.0);
    gl.uniform1f(gl.getUniformLocation(points, "u_v_max"), st ? st.max : 1.0);
    gl.uniform1f(gl.getUniformLocation(points, "u_v_mean"), st ? st.mean : 0.5);
    gl.uniform1f(gl.getUniformLocation(points, "u_v_std"), st ? st.std : 0.25);
    const semantic = !isProjectionView(view) && state.semantic;
    const relief = cameraFor(view).exploded ? 0.25 : 1;
    gl.uniform1f(gl.getUniformLocation(points, "u_relief"), semantic ? 0.0 : layer.relief * relief);
    gl.uniform1f(gl.getUniformLocation(points, "u_overlay"), !semantic && layer.overlay ? 1.0 : 0.0);
    gl.uniform1f(gl.getUniformLocation(points, "u_spread_1d"), !semantic && st && st.fSpan < 0.06 ? 1.0 : 0.0);
    // Premultiplied output: normal = over, add = additive, multiply = darken toward color.
    if (layer.blend === "add") gl.blendFunc(gl.ONE, gl.ONE);
    else if (layer.blend === "multiply") gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA);
    else gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindBuffer(gl.ARRAY_BUFFER, entry.buffer);
    gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.POINTS, 0, entry.count);
  }
  gl.disableVertexAttribArray(loc);
  if (isProjectionView(view) && videoFlat) drawLines(view, cache, cache.headBuffer, headLines.length / 7);
  else {
    const cards = isProjectionView(view) ? captionAxes.video : state.semantic ? undefined : captionAxes.cube;
    if (captionAxes.mode !== "off" && cards?.length && view.meta) drawSpectrum(view, cache, cards);
  }
}

function pushSeg(out: number[], a: number[], b: number[], rgba: number[]): void {
  out.push(a[0], a[1], a[2], ...rgba, b[0], b[1], b[2], ...rgba);
}

/** 3D bounding box, floor + back-wall grid, plane outlines. Interleaved xyz rgba. */
function gridLines(view: CubeView): number[] {
  const out: number[] = [];
  const box = [0.62, 0.7, 0.82, 0.55];
  const faint = [0.5, 0.58, 0.7, 0.16];
  for (const y of [-1, 1]) {
    for (const z of [-1, 1]) pushSeg(out, [-1, y, z], [1, y, z], box);
    for (const x of [-1, 1]) pushSeg(out, [x, y, -1], [x, y, 1], box);
  }
  for (const x of [-1, 1]) for (const z of [-1, 1]) pushSeg(out, [x, -1, z], [x, 1, z], box);
  const meta = view.meta;
  const axes = isProjectionView(view) ? null : state.compare?.axes ?? null;
  const timeTicks = !isProjectionView(view) && state.semantic ? [0, 0.25, 0.5, 0.75, 1] : axes ? secondTicks(axes.timeMaxS).map((s) => s / axes.timeMaxS) : ticks(meta?.timeBins ?? 0, tickStep(meta?.timeBins ?? 0, 50));
  for (const t of timeTicks) {
    const x = t * 2 - 1;
    pushSeg(out, [x, -1, -1], [x, -1, 1], faint);
    pushSeg(out, [x, -1, 1], [x, 1, 1], faint);
  }
  const freqTicks = !isProjectionView(view) && state.semantic ? [0, 0.25, 0.5, 0.75, 1] : axes ? hzTicks(axes.freqMaxHz).map((hz) => hz / axes.freqMaxHz) : ticks(meta?.freqBins ?? 0, tickStep(meta?.freqBins ?? 0, 20));
  for (const f of freqTicks) {
    const z = f * 2 - 1;
    pushSeg(out, [-1, -1, z], [1, -1, z], faint);
    pushSeg(out, [-1, -1, z], [-1, 1, z], faint);
  }
  const planes = !isProjectionView(view) && state.semantic
    ? state.semantic.layers.map(layer => layer.position)
    : acousticPlanes(view).map(layer => layer.position);
  planes.forEach(position => {
    const y = planeY(position);
    pushSeg(out, [-1, y, 1], [1, y, 1], faint);
    pushSeg(out, [-1, y, -1], [-1, y, 1], faint);
  });
  return out;
}

function playheadLines(x: number): number[] {
  const out: number[] = [];
  const head = [0.16, 0.83, 1, 0.9];
  const plane = [0.16, 0.83, 1, 0.12];
  pushSeg(out, [x, -1, -1], [x, -1, 1], head);
  pushSeg(out, [x, 1, -1], [x, 1, 1], head);
  pushSeg(out, [x, -1, -1], [x, 1, -1], head);
  pushSeg(out, [x, -1, 1], [x, 1, 1], head);
  // translucent plane hatching at the playhead
  for (let i = 1; i < 12; i += 1) {
    const z = -1 + (i / 12) * 2;
    pushSeg(out, [x, -1, z], [x, 1, z], plane);
  }
  return out;
}

function tickStep(bins: number, preferred: number): number {
  if (bins <= 0) return 0;
  return bins / preferred > 9 ? preferred * 2 : preferred;
}

/** Shared time axis ticks (seconds) for Compare: about six, on round steps. */
function secondTicks(maxS: number): number[] {
  if (!(maxS > 0)) return [];
  const step = [5, 10, 15, 30, 60, 120, 300].find((candidate) => maxS / candidate <= 8) ?? 600;
  const out: number[] = [];
  for (let s = 0; s <= maxS + 1e-9; s += step) out.push(s);
  return out;
}

/** Shared frequency axis ticks (Hz) for Compare, every 2 kHz. */
function hzTicks(maxHz: number): number[] {
  if (!(maxHz > 0)) return [];
  const out: number[] = [];
  for (let hz = 0; hz <= maxHz + 1e-9; hz += 2000) out.push(hz);
  return out;
}

/** Normalized 0..1 positions for integer bin ticks. */
function ticks(bins: number, step: number): number[] {
  if (bins <= 1 || step <= 0) return [];
  const out: number[] = [];
  for (let b = 0; b <= bins - 1; b += step) out.push(b / (bins - 1));
  return out;
}

export function layerCss(id: string, video = false): string {
  const authored = video ? undefined : state.layers.get(id)?.color;
  const c = authored ? hexRgb(authored) : LAYER_COLORS[id] ?? [0.7, 0.7, 0.7];
  return `rgb(${Math.round(c[0] * 255)}, ${Math.round(c[1] * 255)}, ${Math.round(c[2] * 255)})`;
}

/** 2D overlay: tick labels, axis names, layer plane names. Pixel-exact with the GL projection. */
function drawLabels(view: CubeView, slice: SliceHead | null): void {
  const labels = view.labels;
  if (!labels) return;
  const ctx = labels.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, labels.width, labels.height);
  const video = isProjectionView(view);
  if (video && (videoFlat || !videoLayers.has("grid"))) return;
  const camera = cameraFor(view);
  const semantic = video ? null : state.semantic;
  const meta = view.meta;
  if (!meta || view.points.length === 0) return;
  const project3 = (x: number, y: number, z: number) => project(view, x, y, z);
  const ratio = dpr();
  const font = Math.round(Math.max(10, Math.min(15, labels.height / ratio / 48)) * ratio);
  ctx.font = `${font}px "Segoe UI", system-ui, sans-serif`;
  ctx.textBaseline = "middle";
  ctx.shadowColor = "#050812";
  ctx.shadowBlur = 3 * ratio;
  const ink = "rgba(200, 212, 230, 0.92)";
  ctx.fillStyle = ink;
  const text = (value: string, p: { px: number; py: number } | null, dx = 0, dy = 0, align: CanvasTextAlign = "center") => {
    if (!p) return;
    const width = ctx.measureText(value).width;
    const offset = align === "center" ? width / 2 : align === "right" ? width : 0;
    const x = Math.max(4 + offset, Math.min(labels.width - 4 - width + offset, p.px + dx * ratio));
    const y = Math.max(font / 2, Math.min(labels.height - font / 2, p.py + dy * ratio));
    ctx.textAlign = align;
    ctx.fillText(value, x, y);
  };
  const axes = isProjectionView(view) ? null : state.compare?.axes ?? null;
  const edgeOn = camera.orthographic && Math.abs(Math.sin(camera.pitch)) < 0.22 && Math.abs(Math.sin(camera.yaw)) < 0.35;
  if (camera.travel && !semantic) {
    // The lengthwise ticks converge in this view. Keep the current time and layer names legible.
    const seconds = video ? videoSeconds : state.scrub * (primary.meta?.durationS ?? 0);
    const duration = axes?.timeMaxS || meta.coversS || meta.durationS;
    const x = duration ? Math.min(1, seconds / duration) * 2 - 1 : -1;
    const label = camera.travel > 0 ? "From start" : "From end";
    text(label + " · " + formatClock(seconds, true), { px: 14 * ratio, py: 18 * ratio }, 0, 0, "left");
    for (const layer of acousticPlanes(view)) {
      if (video && !videoLayers.has(layer.id)) continue;
      ctx.fillStyle = layerCss(layer.id, video);
      text(layer.label, project3(x, planeY(layer.position), -camera.travel), 12, 0, "left");
    }
    return;
  }
  if (semantic) {
    const doc = semantic;
    for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
      text(axisValue(doc.axes.x, fraction), project3(fraction * 2 - 1, -1, -1), 0, 14);
      if (!edgeOn) text(axisValue(doc.axes.y, fraction), project3(1, -1, fraction * 2 - 1), 14, 8, "left");
    }
    text(`${doc.axes.x.label} (${doc.axes.x.unit})`, project3(0, -1, -1.28), 0, 26);
    if (!edgeOn) text(`${doc.axes.y.label} (${doc.axes.y.unit})`, project3(1.3, -1, 0), 20, 18, "left");
  } else if (axes) {
    // Compare: shared axes in seconds and kHz, identical on both cubes.
    for (const s of secondTicks(axes.timeMaxS)) text(formatClock(s), project3((s / axes.timeMaxS) * 2 - 1, -1, -1), 0, 14);
    text("time (s, shared)", project3(0, -1, -1.28), 0, 26);
    if (!edgeOn) {
      for (const hz of hzTicks(axes.freqMaxHz)) text(`${hz / 1000}k`, project3(1, -1, (hz / axes.freqMaxHz) * 2 - 1), 14, 8, "left");
      text("Hz", project3(1.3, -1, 0), 20, 18, "left");
    }
  } else {
    const tStep = tickStep(meta.timeBins, 50);
    for (let b = 0; meta.timeBins > 1 && b <= meta.timeBins - 1; b += tStep) {
      text(String(b), project3((b / (meta.timeBins - 1)) * 2 - 1, -1, -1), 0, 14);
    }
    text("time bin", project3(0, -1, -1.28), 0, 26);
    const fStep = tickStep(meta.freqBins, 20);
    for (let b = 0; !edgeOn && meta.freqBins > 1 && b <= meta.freqBins - 1; b += fStep) {
      text(String(b), project3(1, -1, (b / (meta.freqBins - 1)) * 2 - 1), 14, 8, "left");
    }
    if (!edgeOn) text("freq bin", project3(1.3, -1, 0), 20, 18, "left");
  }
  const labelPlanes = semantic ? semantic.layers.map(layer => ({ id: layer.id, label: layer.label, position: layer.position })) : acousticPlanes(view);
  // Follow the outer edge during orbit so the names stay outside the point cloud.
  if (!camera.orthographic || Math.abs(Math.cos(camera.pitch)) >= 0.12) {
    let edgeX = 1;
    let edgeZ = 1;
    let right = -Infinity;
    for (const x of [-1, 1]) for (const z of [1, -1]) {
      const corner = project3(x, 0, z);
      if (corner && corner.px > right) {
        right = corner.px;
        edgeX = x;
        edgeZ = z;
      }
    }
    for (const layer of labelPlanes) {
      if (video && !videoLayers.has(layer.id)) continue;
      ctx.fillStyle = layerCss(layer.id, video);
      text(layer.label, project3(edgeX, planeY(layer.position), edgeZ), 10, 0, "left");
    }
    ctx.fillStyle = ink;
    text(semantic ? "metric layer" : "layer (+value)", project3(-edgeX, 1, -edgeZ), -8, 8, "right");
  }
  ctx.fillStyle = "rgba(41, 211, 255, 0.95)";
  if (semantic) {
    text(axisValue(semantic.axes.x, state.scrub), project3(state.scrub * 2 - 1, 1, -1), 0, -12);
  } else if (slice) {
    text(`bin ${slice.bin}`, project3(slice.x * 2 - 1, 1, -1), 0, -12);
  } else {
    const head = video ? playheadAt(meta, videoSeconds) : getCubePlayhead();
    if (head) text(`bin ${head.bin}`, project3(head.x * 2 - 1, 1, -1), 0, -12);
  }

  // Pin cues to the same floor edge and time transform as the slice, including shared axes.
  const cards = video ? captionAxes.video : captionAxes.cube;
  if (semantic || !cards?.length) return;
  const ms = Math.round(1000 * (video ? videoSeconds : state.scrub * (primary.meta?.durationS ?? 0)));
  const colors = ["#4dddec", "#b89bff", "#ffc15b", "#59ed9f"];
  ctx.save();
  ctx.shadowBlur = 0;
  let anchor = null;
  let active = 0;
  for (let i = 0; i < cards.length; i++) {
    const start = cards[i][0][0] / 1000;
    const head = playheadAt(meta, start);
    if (!head || head.beyond) break;
    const span = axes?.timeMaxS ?? (video ? meta.coversS : null);
    const x = span ? start / span : head.x;
    const point = project3(x * 2 - 1, -1, -1);
    if (!point) continue;
    const current = (i === 0 || cards[i][0][0] <= ms) &&
      (i === cards.length - 1 || cards[i + 1][0][0] > ms);
    if (current) {
      anchor = point;
      active = i;
    }
    const step = (current ? 3 : 2) * ratio;
    ctx.globalAlpha = current ? 1 : .72;
    for (let dot = 0; dot < 8; dot++) {
      ctx.fillStyle = colors[dot >> 1];
      ctx.fillRect(Math.round(point.px - step / 2), Math.round(point.py - (8 - dot) * step), step, step - ratio);
    }
  }
  ctx.restore();
  if (captionAxes.mode === "off" || Math.abs(Math.sin(camera.yaw) * Math.cos(camera.pitch)) > .8) return;
  if (!anchor || labels.width < 150 * ratio || labels.height < 110 * ratio ||
      anchor.px < 0 || anchor.px > labels.width || anchor.py < 0 || anchor.py > labels.height) return;

  // Only expand the current card so long recordings and steep camera angles stay legible.
  ctx.save();
  ctx.shadowBlur = 0;
  const card = cards[active];
  const maxWidth = Math.min(244 * ratio, labels.width - 32 * ratio);
  ctx.font = `600 ${13 * ratio}px "Segoe UI", sans-serif`;
  const lines = [""];
  for (const [, , word] of card) {
    const last = lines.length - 1;
    const line = lines[last] ? lines[last] + " " + word : word;
    if (lines[last] && ctx.measureText(line).width > maxWidth) lines.push(word);
    else lines[last] = line;
  }
  if (lines.length > 3) {
    lines.length = 3;
    lines[2] += "…";
  }
  let width = 128 * ratio;
  for (const line of lines) width = Math.max(width, Math.min(maxWidth, ctx.measureText(line).width));
  const height = (28 + 17 * lines.length) * ratio;
  // Keep the card on the open side of the projected ticks, even when the axis slopes backwards.
  const first = project3(-1, -1, -1)!;
  const last = project3(1, -1, -1)!;
  const dx = last.px - first.px;
  const dy = last.py - first.py;
  const box = width + 20 * ratio;
  const limit = labels.height - height - (video ? 8 : 36) * ratio;
  const below = anchor.py + 30 * ratio <= limit;
  const top = Math.max(6 * ratio, below ? anchor.py + 30 * ratio : limit);
  const side = Math.abs(dy) < .12 * Math.abs(dx) ? 0 : -Math.sign(dx * dy);
  let left = anchor.px - box / 2 + side * (box / 2 + 12 * ratio);
  if (!below) {
    // Near the footer, clear the end of the axis instead of covering the last bins.
    const right = Math.max(first.px, last.px) + 40 * ratio;
    const west = Math.min(first.px, last.px) - 40 * ratio - box;
    if (anchor.px >= (first.px + last.px) / 2 && right + box < labels.width) left = right;
    else if (west > 0) left = west;
    else if (right + box < labels.width) left = right;
  }
  left = Math.max(6 * ratio, Math.min(left, labels.width - box - 6 * ratio));
  ctx.strokeStyle = "#83ecc7bc";
  ctx.lineWidth = ratio;
  ctx.beginPath();
  ctx.moveTo(anchor.px, anchor.py);
  if (anchor.py >= top && (anchor.px < left || anchor.px > left + box)) {
    ctx.lineTo(anchor.px < left ? left : left + box, Math.max(top + 8 * ratio, Math.min(top + height - 8 * ratio, anchor.py)));
  } else {
    ctx.lineTo(Math.max(left + 8 * ratio, Math.min(left + box - 8 * ratio, anchor.px)), top);
  }
  ctx.stroke();
  ctx.fillStyle = "#071824ed";
  ctx.beginPath();
  ctx.roundRect(left, top, box, height, 8 * ratio);
  ctx.fill();
  ctx.stroke();
  ctx.textAlign = "left";
  ctx.fillStyle = "#f1f6ff";
  for (const [line, value] of lines.entries()) {
    ctx.fillText(value, left + 10 * ratio, top + (30 + 17 * line) * ratio, width);
  }
  ctx.font = `600 ${11 * ratio}px "Segoe UI", sans-serif`;
  ctx.fillStyle = "#82ebc2";
  ctx.fillText(formatClock(card[0][0] / 1000, true), left + 10 * ratio, top + 12 * ratio);
  ctx.textAlign = "right";
  ctx.fillText(`${active + 1} of ${cards.length}`, left + width + 10 * ratio, top + 12 * ratio);
  ctx.restore();
}

/** WebGL missing or shaders failed: show the matplotlib PNG as a labeled static image. */
function showFallback(view: CubeView, reason: string): void {
  view.glFailed = view.glFailed || reason;
  const img = document.querySelector<HTMLImageElement>(view.fallbackSelector);
  if (img && view.meta?.pngUrl) {
    img.src = view.meta.pngUrl;
    img.alt = `Static cube image (${reason})`;
    img.hidden = false;
  }
  const selector = view.id === "video" ? "[data-video-status]" : view.id === "floating" ? "#fp-cube-empty" : "#cube-caption";
  const caption = document.querySelector<HTMLElement>(selector);
  if (caption) caption.textContent = view.meta?.pngUrl ? `${reason} Showing the static cube PNG.` : reason;
}

function hideFallback(view: CubeView): void {
  const img = document.querySelector<HTMLImageElement>(view.fallbackSelector);
  if (img && !img.hidden) img.hidden = true;
}
