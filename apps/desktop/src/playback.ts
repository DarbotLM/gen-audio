import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, PhysicalPosition, PhysicalSize } from "@tauri-apps/api/window";
import { recordingProfiles, type AgentProfile } from "./library-meta";
import { VOICE_BANDS } from "./voice-dsp";
import { clipDrivesCube } from "./clock-bind";
import { PlaybackOrder } from "./playback-order";
import { getCubeMeta, setCubeScrub, startLiveCubeClock, stopLiveCubeClock } from "./cubeview";
import { surfaceUiError, type PlayOrigin } from "./play-control";
import { Seeker, type MediaLike, type SeekResult } from "./seek";
export type { PlayOrigin };
/** What a play listener learns: who started it. Focus is not decided here (C1: Rust reducer). */
export interface PlayInfo {
  origin: PlayOrigin;
}
/** HTML audio transport for library tiles. Missing files stay missing. */

export const voiceGains = new Map<string, readonly number[]>();
const profiles = new WeakMap<HTMLAudioElement, AgentProfile>();
const equalizers = new WeakMap<HTMLAudioElement, BiquadFilterNode[]>();
const flat = VOICE_BANDS.map(() => 0);
let playbackContext: AudioContext | undefined;
const players = new Map<string, HTMLAudioElement>();
/** The source each clip's transport was rendered with (before any blob swap). */
const playerSources = new Map<string, string>();


let activeId: string | null = null;
/** The clip the cube is showing. The cube clock follows only this clip, not the last one played. */
let cubeClockClip: string | null = null;

/** Asset uid of the clock source clip (seconds on this uid drive the cube). */
let cubeClockUid: string | null = null;
const playListeners = new Set<(clipId: string, info: PlayInfo) => void>();

/** Reports a UI Play click (origin "user") to the control bus; set by main.ts. */
let reportUserPlay: (clipId: string) => void = () => {};

export function setUserPlayReporter(report: (clipId: string) => void): void {
  reportUserPlay = report;
}

/** One seeker for every library transport (deferred, verified seeks; see seek.ts). */
let seeker = new Seeker();

/** Test seam: swap the seeker (fake source ops, no settle delay). */
export function setSeeker(next: Seeker): void {
  seeker.releaseAll();
  seeker = next;
}

/** Seek an element and keep the cube and floater on the clock it actually reached. */
async function seekTo(clipId: string, audio: HTMLAudioElement, seconds: number): Promise<SeekResult> {
  try {
    if (!anyPlaying() || !audio.paused) activeId = clipId;
    // One cached blob URL per clip (seek.ts); the clip id keys it.
    const outcome = await seeker.seek(audio as unknown as MediaLike, seconds, clipId);
    if (outcome.status !== "superseded" && drivesCube(clipId)) {
      // ONE clock: the cube shows where the audio is, not where we asked it to go.
      const fraction = cubeFractionAt(outcome.ok ? outcome.actual : audio.currentTime, audio.duration);
      if (fraction !== null) setCubeScrub(fraction, { silent: true });
    }
    if (activeId === clipId) syncFloater(clipId);
    return outcome;
  } catch (error) {
    surfaceUiError(error, "seek");
    const actual = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    return { ok: false, target: seconds, actual, deferred: false, reloaded: false, status: `seek failed: ${String(error)}` };
  }
}

/** Test seam: register a transport element without building the tile DOM. */
export function registerPlayer(clipId: string, audio: HTMLAudioElement): void {
  const previous = players.get(clipId);
  if (previous && previous !== audio && !previous.paused) previous.pause();
  const source = audio.src;
  const prior = playerSources.get(clipId);
  // Same clip, new source: its cached blob copies the old file, so revoke it.
  if (prior !== undefined && prior !== source) seeker.release(clipId);
  playerSources.set(clipId, source);
  players.set(clipId, audio);
}

/**
 * Drop transports whose element left the document (a re-render removed the
 * tile) and revoke their cached blob URLs. main.ts calls it after each render.
 */
export function releaseDetachedTransports(): string[] {
  const released: string[] = [];
  for (const [clipId, audio] of players) {
    if (audio.isConnected !== false) continue;
    if (!audio.paused) audio.pause();
    if (audio.dataset.queue === "plugins" && audio.src.startsWith("blob:")) URL.revokeObjectURL(audio.src);
    players.delete(clipId);
    if (activeId === clipId) {
      activeId = null;
      setPlayingChrome(false);
    }
    playerSources.delete(clipId);
    seeker.release(clipId);
    released.push(clipId);
  }
  return released;
}

/** Revoke every cached blob URL (page teardown). */
export function releaseAllSeekBlobs(): void {
  seeker.releaseAll();
}

export function setCubeClockClip(clipId: string | null, uid: string | null = null): void {
  cubeClockClip = clipId;
  cubeClockUid = clipId ? uid : null;
  const timeline = document.querySelector<HTMLInputElement>("#cube-scrub");
  if (timeline) {
    timeline.dataset.captionClip = clipId ? player(clipId)?.dataset.clipId ?? clipId : "";
    document.dispatchEvent(new Event("caption-timelines"));
    if (document.body.classList.contains("cube-active")) syncFloater();
  }
  if (!clipId) {
    stopLiveCubeClock();
    return;
  }
  syncCubeToClip(clipId);
  const audio = player(clipId);
  if (audio && !audio.paused && !audio.ended) startLiveCubeClock(cubeFraction);
}

/** Shared clock source: the clip (legacy tile id and asset uid) whose seconds drive the cube. */
export function getClockSource(): { clipId: string | null; uid: string | null } {
  return { clipId: cubeClockClip, uid: cubeClockUid };
}

/** Called after a library clip starts playing, with its origin. Listeners must not move focus. */
export function onClipPlay(listener: (clipId: string, info: PlayInfo) => void): () => void {
  playListeners.add(listener);
  return () => playListeners.delete(listener);
}

/** Seconds on the clip -> cube scrub fraction, using the cube's own WAV duration when loaded. */
function cubeFractionAt(seconds: number, audioDuration: number): number | null {
  const clock = getCubeMeta()?.durationS ?? (Number.isFinite(audioDuration) && audioDuration > 0 ? audioDuration : 0);
  if (!(clock > 0) || !Number.isFinite(seconds)) return null;
  return Math.max(0, Math.min(1, seconds / clock));
}

/** Park the cube at the clip's current second (pause, end, paused seek). */
function syncCubeToClip(clipId: string): void {
  const audio = player(clipId);
  if (!audio || !drivesCube(clipId)) return;
  const fraction = cubeFractionAt(audio.currentTime, audio.duration);
  if (fraction !== null) setCubeScrub(fraction, { silent: true });
}

function drivesCube(clipId: string | null): boolean {
  if (clipDrivesCube(clipId, cubeClockClip)) return true;
  const audio = clipId ? player(clipId) : undefined;
  return Boolean(audio && cubeClockClip && audio === player(cubeClockClip));
}

function cubeFraction(): number | null {
  const current = cubeClockClip ? player(cubeClockClip) : undefined;
  if (!current || current.paused || current.ended) return null;
  return cubeFractionAt(current.currentTime, current.duration);
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return `${minutes}:${rest.toString().padStart(2, "0")}`;
}

export function renderTransport(
  clipId: string,
  wavUrl: string | undefined,
  durationHint?: number,
  options: { reportUserPlay?: boolean; label?: string; queue?: string; profile?: AgentProfile } = {},
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "transport";
  wrap.dataset.clipId = clipId;
  const audio = document.createElement("audio");
  if (options.profile) profiles.set(audio, options.profile);
  if (wavUrl) audio.dataset.recording = wavUrl;
  audio.dataset.queue = options.queue ?? "library";
  audio.dataset.reportPlay = String(options.reportUserPlay !== false);
  applyOutput(audio);
  audio.preload = "metadata";
  audio.dataset.clipId = clipId;
  // CEF can report an infinite duration until a WAV finishes buffering.
  if (durationHint && Number.isFinite(durationHint) && durationHint > 0) {
    audio.dataset.duration = String(durationHint);
  }
  if (options.label) audio.dataset.clipTitle = options.label;
  if (wavUrl) audio.src = wavUrl;
  registerPlayer(clipId, audio);
  bindTransportClock(clipId, audio);

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "transport-toggle";
  toggle.dataset.action = "toggle-playback";
  toggle.dataset.clipId = clipId;
  toggle.textContent = "Play";

  const time = document.createElement("span");
  time.className = "transport-time";
  time.textContent = `0:00 / ${formatTime(durationHint ?? 0)}`;

  const scrub = document.createElement("input");
  scrub.type = "range";
  scrub.min = "0";
  scrub.max = "1000";
  scrub.value = "0";
  scrub.dataset.action = "scrub";
  if (audio.dataset.queue === "library") scrub.dataset.captionClip = clipId;
  scrub.setAttribute("aria-label", `Scrub ${options.label ?? clipId}`);

  const setMissing = (reason: string) => {
    toggle.disabled = true;
    scrub.disabled = true;
    time.textContent = reason;
    wrap.dataset.missing = "1";
  };

  if (!wavUrl) {
    setMissing("No WAV");
  }

  audio.addEventListener("error", () => {
    setMissing("WAV missing");
  });
  audio.addEventListener("loadedmetadata", () => {
    const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : durationHint;
    time.textContent = [formatTime(audio.currentTime), duration ? formatTime(duration) : "–:––"].join(" / ");
    wrap.dataset.missing = "0";
  });
  audio.addEventListener("timeupdate", () => {
    const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : durationHint ?? 0;
    time.textContent = `${formatTime(audio.currentTime)} / ${formatTime(duration)}`;
    if (!scrub.matches(":active") && duration > 0) {
      scrub.value = String(Math.round((audio.currentTime / duration) * 1000));
    }
  });
  audio.addEventListener("play", () => {
    toggle.textContent = "Pause";
    toggle.setAttribute("aria-pressed", "true");
  });
  audio.addEventListener("pause", () => {
    toggle.textContent = "Play";
    toggle.setAttribute("aria-pressed", "false");
  });
  audio.addEventListener("ended", () => {
    toggle.textContent = "Play";
  });

  toggle.addEventListener("click", (event) => {
    event.stopPropagation();
    if (audio.paused) {
      if (options.reportUserPlay !== false) reportUserPlay(clipId);
      void playClip(clipId, "user").catch((error: unknown) => surfaceUiError(error, "play"));
    } else pauseClip(clipId);
  });
  scrub.addEventListener("input", () => {
    const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : durationHint ?? 0;
    if (duration > 0 && wrap.dataset.missing !== "1") {
      void seekTo(clipId, audio, (Number(scrub.value) / 1000) * duration).catch((error: unknown) => surfaceUiError(error, "seek"));
    }
  });

  const row = document.createElement("div");
  row.className = "transport-row";
  row.append(toggle, time);
  wrap.append(audio, row, scrub);
  return wrap;
}

export function getClipAudio(clipId: string): HTMLAudioElement | undefined {
  return player(clipId);
}

function player(clipId: string): HTMLAudioElement | undefined {
  const direct = players.get(clipId);
  if (direct) return direct;
  const tile = document.querySelector<HTMLElement>(`.library-tile[data-uid="${CSS.escape(clipId)}"]`);
  const id = tile?.dataset.id;
  return id ? players.get(id) : undefined;
}

export async function playClip(clipId: string, origin: PlayOrigin = "auto"): Promise<string> {
  const audio = player(clipId);
  if (!audio || !audio.src) return "no wav";
  for (const other of players.values()) {
    if (other !== audio && !other.paused) other.pause();
  }
  try {
    activeId = clipId;
    applyOutput(audio);
    setPlayingChrome(true);
    await audio.play();
    syncFloater(clipId);
    startLiveCubeClock(cubeFraction);
    const info: PlayInfo = { origin };
    for (const listener of playListeners) listener(clipId, info);
    return "playing";
  } catch (error) {
    if (!anyPlaying()) setPlayingChrome(false);
    surfaceUiError(error, "play");
    return `play failed: ${String(error)}`;
  }
}

export function pauseClip(clipId: string): string {
  const audio = player(clipId);
  if (!audio) return "no player";
  audio.pause();
  let playing = false;
  for (const other of players.values()) {
    if (!other.paused && !other.ended) { playing = true; break; }
  }
  if (!playing) stopLiveCubeClock();
  return "paused";
}

/**
 * Seek a library clip (MCP ui_playback seek, unified transport). Waits for
 * metadata, makes the source seekable if it is not, and reports "seeked"
 * only when currentTime actually landed (seek.ts).
 */
export async function seekClip(clipId: string, seconds: number): Promise<string> {
  return (await seekClipOutcome(clipId, seconds)).status;
}

/** Where a seek landed: what the window reports back for an MCP seek (ui_seek_report). */
export interface SeekOutcome {
  ok: boolean;
  /** currentTime after the attempt; null when there is no element or no number. */
  actual: number | null;
  status: string;
}

export async function seekClipOutcome(clipId: string, seconds: number): Promise<SeekOutcome> {
  const audio = player(clipId);
  if (!audio || !audio.src) return { ok: false, actual: null, status: "no wav" };
  const outcome = await seekTo(clipId, audio, seconds);
  return { ok: outcome.ok, actual: Number.isFinite(outcome.actual) ? outcome.actual : null, status: outcome.status };
}

/** Seek a specific library clip by shared-clock fraction 0..1 (the clip bound to the cube). */
export async function seekClipFraction(clipId: string, fraction: number): Promise<string> {
  const audio = player(clipId);
  if (!audio || !audio.src) return "no wav";
  const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : Number(audio.dataset.duration);
  if (!Number.isFinite(duration) || duration <= 0) return "no duration";
  // The scrub fraction is on the cube's clock (its WAV duration); convert to seconds on this clip.
  const clock = drivesCube(clipId) ? getCubeMeta()?.durationS ?? duration : duration;
  const outcome = await seekTo(clipId, audio, Math.min(duration, Math.max(0, Math.min(1, fraction)) * clock));
  return outcome.ok ? `seeked ${clipId}` : outcome.status;
}

export function isClipPlaying(clipId: string): boolean {
  const audio = player(clipId);
  return Boolean(audio && !audio.paused && !audio.ended);
}

export function getActiveClipId(): string | null {
  return activeId;
}

/** Seek the active library clip by shared-clock fraction 0..1. */
export async function seekActiveFraction(fraction: number): Promise<string> {
  if (!activeId) {
    // Prefer first available player with a WAV.
    for (const [id, audio] of players) {
      if (audio.src) {
        activeId = id;
        break;
      }
    }
  }
  if (!activeId) return "no player";
  const clipId = activeId;
  const audio = player(clipId);
  if (!audio || !audio.src) return "no wav";
  const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : Number(audio.dataset.duration);
  if (!Number.isFinite(duration) || duration <= 0) return "no duration";
  const outcome = await seekTo(clipId, audio, Math.max(0, Math.min(1, fraction)) * duration);
  return outcome.ok ? `seeked ${clipId}` : outcome.status;
}

/** Floating transport + viewport playing chrome. */

function floater(): {
  root: HTMLElement;
  btn: HTMLButtonElement;
  title: HTMLElement;
  scrub: HTMLInputElement;
  time: HTMLElement;
} | null {
  const root = document.querySelector<HTMLElement>("#floating-playback");
  const btn = document.querySelector<HTMLButtonElement>("#fp-playpause");
  const title = document.querySelector<HTMLElement>("#fp-title");
  const scrub = document.querySelector<HTMLInputElement>("#fp-scrub");
  const time = document.querySelector<HTMLElement>("#fp-time");
  if (!root || !btn || !title || !scrub || !time) return null;
  return { root, btn, title, scrub, time };
}

const order = new PlaybackOrder();
let level = 100, muted = false, speed = 1;

export function applyOutput(audio: HTMLAudioElement, change?: { level?: number; speed?: number }): void {
  if (change?.level !== undefined) { level = change.level; muted = false; }
  if (change?.speed !== undefined) speed = change.speed;
  // Reserve 1.5 dB for reconstructed inter-sample peaks on the output device.
  audio.volume = (level / 100) * 10 ** (-1.5 / 20);
  audio.muted = muted;
  audio.defaultPlaybackRate = speed;
  audio.playbackRate = speed;
  if (change) {
    const ui = floater();
    if (!ui) return;
    const volume = ui.root.querySelector<HTMLInputElement>("#fp-volume")!;
    const mute = ui.root.querySelector<HTMLButtonElement>("#fp-mute")!;
    volume.value = String(level);
    volume.title = "Volume " + level + "%";
    mute.setAttribute("aria-pressed", String(muted || level === 0));
    describe(mute, muted || level === 0 ? "Unmute" : "Mute");
    ui.root.querySelector<HTMLSelectElement>("#fp-rate")!.value = String(speed);
  }
}

function queueFor(audio: HTMLAudioElement): string[] {
  const slide = audio.closest(".slide");
  if (!slide) return [audio.dataset.clipId!];
  const ids: string[] = [];
  for (const item of slide.querySelectorAll<HTMLAudioElement>("audio[data-clip-id]")) {
    const id = item.dataset.clipId!;
    if (players.get(id) === item && item.dataset.queue === audio.dataset.queue &&
        item.src && !item.error && !item.closest(".card[hidden], .transport[hidden]")) ids.push(id);
  }
  return ids;
}

function describe(button: HTMLButtonElement, label: string): void {
  button.title = label;
  button.setAttribute("aria-label", label);
}

export function syncFloater(clipId?: string): void {
  const ui = floater();
  if (!ui) return;
  const watch = ui.root.querySelector<HTMLElement>("#fp-watch");
  if (!clipId) {
    if (!watch || watch.hidden) return;
    // A playing clip owns the watch even if another slide is browsing a different recording.
    if (!anyPlaying()) {
      const selected = document.body.classList.contains("cube-active") ? cubeClockClip :
        document.body.matches(".video-active, .studio-active") ?
          document.querySelector<HTMLInputElement>("[data-video-seek]")?.dataset.captionClip : null;
      if (selected && player(selected)?.src) activeId = player(selected)!.dataset.clipId ?? selected;
      if (!activeId || !player(activeId)?.src || player(activeId)?.error) {
        activeId = null;
        for (const [id, item] of players) {
          if (item.src && !item.error && item.dataset.queue === "library") { activeId = id; break; }
        }
      }
    }
    if (!activeId) {
      ui.title.textContent = "Select a recording";
      ui.time.textContent = "No audio loaded";
      ui.btn.disabled = ui.scrub.disabled = true;
      return;
    }
    clipId = activeId;
  }
  const audio = player(clipId);
  if (!audio || clipId !== activeId) return;
  ui.btn.disabled = ui.scrub.disabled = false;
  if (ui.scrub.dataset.captionClip !== audio.dataset.clipId) {
    ui.scrub.dataset.captionClip = audio.dataset.clipId ?? "";
    document.dispatchEvent(new Event("caption-timelines"));
  }
  const tile = audio.closest(".card");
  const label = audio.dataset.clipTitle || tile?.querySelector("h2")?.textContent?.trim() || clipId;
  const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : Number(audio.dataset.duration) || 0;
  const cur = audio.currentTime || 0;
  const recording = recordingProfiles.get(audio.dataset.recording ?? "");
  const direct = profiles.get(audio);
  const speakers = direct ? [direct] : recording?.speakers ?? [];
  const turn = recording?.turns.find(item => item.start <= cur && cur < item.end);
  const speaker = direct ?? turn?.profile ?? (!recording?.turns.length && speakers.length === 1 ? speakers[0] : null);
  const gains = speaker && audio.dataset.queue !== "editor" ? voiceGains.get(speaker.id) ?? flat : flat;
  const agentProfile = { id: speaker?.id ?? null, name: speaker?.name ?? null, voice: speaker?.voice ?? null,
    speakers, frequenciesHz: VOICE_BANDS, gainsDb: gains };
  const nextTitle = speaker ? speaker.name + " · " + label : label;
  if (ui.title.textContent !== nextTitle) ui.title.textContent = ui.title.title = nextTitle;
  if (!audio.paused && gains.some(gain => gain !== 0) && !equalizers.has(audio) &&
      typeof AudioContext !== "undefined" && (audio.src.startsWith("blob:") || new URL(audio.src, location.href).origin === location.origin)) {
    try {
      playbackContext ??= new AudioContext();
      if (playbackContext.state === "running") {
        const filters = VOICE_BANDS.map((hz, i) => {
          const filter = playbackContext!.createBiquadFilter();
          filter.type = i === 0 ? "lowshelf" : i === 7 ? "highshelf" : "peaking";
          filter.frequency.value = hz;
          filter.Q.value = 0.65;
          return filter;
        });
        filters.forEach((filter, i) => filter.connect(filters[i + 1] ?? playbackContext!.destination));
        playbackContext.createMediaElementSource(audio).connect(filters[0]);
        equalizers.set(audio, filters);
      } else if (playbackContext.state === "suspended") {
        void playbackContext.resume().catch(error => surfaceUiError(error, "AgentVoice EQ"));
      }
    } catch (error) {
      surfaceUiError(error, "AgentVoice EQ");
    }
  }
  equalizers.get(audio)?.forEach((filter, i) => {
    if (Math.abs(filter.gain.value - gains[i]) > 0.001) filter.gain.setTargetAtTime(gains[i], filter.context.currentTime, 0.008);
  });
  const activeProfile = !audio.paused && speaker ? speaker.id : "";
  if (ui.root.dataset.agentProfile !== activeProfile) {
    ui.root.dataset.agentProfile = activeProfile;
    for (const editor of document.querySelectorAll<HTMLElement>(".voice-editor[data-profile-key]")) {
      editor.toggleAttribute("data-speaking", editor.dataset.profileKey === activeProfile);
    }
  }
  ui.time.textContent = `${formatTime(cur)} / ${formatTime(duration)}`;
  ui.root.style.setProperty("--progress", (duration ? Math.min(100, cur / duration * 100) : 0) + "%");
  if (watch?.dataset.view === "data" && !watch.hidden) {
    const panel = watch.querySelector<HTMLElement>("#fp-data")!;
    const data = JSON.stringify({
      widget: "media-player", clipId: audio.dataset.clipId ?? clipId, title: label, agentProfile,
      state: audio.ended ? "ended" : !audio.paused ? "playing" : cur ? "paused" : "stopped",
      positionMs: Math.round(cur * 1000), durationMs: duration ? Math.round(duration * 1000) : null,
      volume: level, muted: muted || level === 0, speed, shuffle: order.shuffle, repeat: order.repeat,
    }, null, 2);
    if (panel.textContent !== data) panel.textContent = data;
  }
  ui.scrub.setAttribute("aria-valuetext", ui.time.textContent);
  if (!ui.scrub.matches(":active")) ui.scrub.value = duration > 0 ? String(Math.round(cur / duration * 1000)) : "0";
  ui.btn.dataset.playing = String(!audio.paused);
  describe(ui.btn, audio.paused ? "Play" : "Pause");
  const ids = queueFor(audio);
  for (const btn of ui.root.querySelectorAll<HTMLButtonElement>("#fp-next, #fp-previous")) {
    btn.disabled = ids.length < 2 || !ids.includes(audio.dataset.clipId!);
  }
}

function setPlayingChrome(on: boolean): void {
  document.querySelector(".viewport")?.classList.toggle("is-playing", on);
  const ui = floater();
  if (!ui) return;
  if (!activeId && !document.body.hasAttribute("data-mini-player")) {
    ui.root.style.setProperty("--progress", "0%");
    ui.root.querySelector<HTMLElement>("#fp-watch")?.setAttribute("hidden", "");
    ui.root.querySelector("#fp-bubble")?.setAttribute("aria-expanded", "false");
  }
}

function anyPlaying(): boolean {
  for (const audio of players.values()) {
    if (!audio.paused && !audio.ended) return true;
  }
  return false;
}

function advance(action: "previous" | "next" | "ended"): void {
  const audio = activeId && player(activeId);
  if (!audio) return;
  const id = order.target(queueFor(audio), audio.dataset.clipId!, action);
  const target = id && players.get(id);
  if (!id || !target) return;
  target.currentTime = 0;
  if (action !== "ended" && target.dataset.reportPlay === "true") reportUserPlay(id);
  void playClip(id, action === "ended" ? "auto" : "user").catch(error => surfaceUiError(error, "play"));
}

export function bindFloatingPlayback(): void {
  const ui = floater();
  if (!ui || ui.root.dataset.bound === "1") return;
  ui.root.dataset.bound = "1";
  const button = (id: string) => ui.root.querySelector<HTMLButtonElement>("#fp-" + id)!;
  const volume = ui.root.querySelector<HTMLInputElement>("#fp-volume")!;
  const rate = ui.root.querySelector<HTMLSelectElement>("#fp-rate")!;
  const mute = button("mute"), shuffle = button("shuffle"), repeat = button("repeat");
  const bubble = button("bubble");
  const watch = ui.root.querySelector<HTMLElement>("#fp-watch")!;
  const properties = {
    widget: { const: "media-player" }, clipId: { type: "string" }, title: { type: "string" },
    agentProfile: { type: "object", required: ["id", "name", "voice", "speakers", "frequenciesHz", "gainsDb"],
      properties: { id: { type: ["string", "null"] }, name: { type: ["string", "null"] }, voice: { type: ["string", "null"] },
        speakers: { type: "array", items: { type: "object", required: ["id", "name"] } },
        frequenciesHz: { const: VOICE_BANDS }, gainsDb: { type: "array", minItems: 8, maxItems: 8, items: { type: "number" } } } },
    state: { enum: ["playing", "paused", "stopped", "ended"] },
    positionMs: { type: "integer", minimum: 0 }, durationMs: { type: ["integer", "null"], minimum: 0 },
    volume: { type: "integer", minimum: 0, maximum: 100 }, muted: { type: "boolean" },
    speed: { enum: [0.5, 0.75, 1, 1.25, 1.5, 2] }, shuffle: { type: "boolean" },
    repeat: { enum: ["off", "all", "one"] },
  };
  watch.querySelector("#fp-schema")!.textContent = JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema", title: "Floating media player",
    type: "object", properties, required: Object.keys(properties), additionalProperties: false,
  }, null, 2);
  const output = () => {
    const audio = activeId && player(activeId);
    if (audio) applyOutput(audio, {});
  };
  volume.oninput = () => { level = volume.valueAsNumber; muted = false; output(); };
  mute.onclick = () => {
    if (!level) { level = 50; muted = false; }
    else muted = !muted;
    output();
  };
  rate.onchange = () => { speed = Number(rate.value); output(); };
  shuffle.onclick = () => {
    order.toggleShuffle();
    shuffle.setAttribute("aria-pressed", String(order.shuffle));
  };
  repeat.onclick = () => {
    order.cycleRepeat();
    repeat.dataset.mode = order.repeat;
    repeat.setAttribute("aria-pressed", String(order.repeat !== "off"));
    describe(repeat, "Repeat " + order.repeat);
  };
  button("previous").onclick = () => advance("previous");
  button("next").onclick = () => advance("next");
  const stop = () => {
    if (!activeId) return;
    const audio = player(activeId);
    if (!audio) return;
    pauseClip(activeId);
    audio.currentTime = 0;
    syncCubeToClip(activeId);
    syncFloater(activeId);
    const status = document.querySelector<HTMLElement>("#status");
    if (status && status.dataset.control !== "disconnected") status.textContent = "Stopped · " + ui.title.textContent;
  };
  button("stop").onclick = stop;
  const resize = button("resize");
  const layoutKey = "floating-player.layout.v1";
  const layout = ["--fp-inset", "--fp-bottom", "--fp-diameter"];
  try {
    const saved = JSON.parse(localStorage.getItem(layoutKey) || "{}");
    if (saved.side === "left") ui.root.dataset.side = "left";
    for (const name of layout) {
      if (Number.isFinite(saved[name])) ui.root.style.setProperty(name, saved[name] + "px");
    }
  } catch { /* Storage can be unavailable in private sessions. */ }
  describe(button("dock"), ui.root.dataset.side === "left" ? "Move to right" : "Move to left");
  bubble.title = "Open player · Drag to move";
  const desktop = "__TAURI_INTERNALS__" in window ? getCurrentWindow() : null;
  let full: { position: PhysicalPosition; size: PhysicalSize; maximized: boolean; hidden: boolean } | undefined;
  let switching = false;
  if (desktop) {
    void listen<boolean>("player-window", event => {
      if (switching || (!event.payload && !full)) return;
      bubble.dataset.window = event.payload ? "close" : "restore";
      bubble.click();
    }).catch(error => surfaceUiError(error, "play"));
  }
  let drag: { id: number; x: number; y: number; inset: number; bottom: number; diameter: number; sizing: boolean } | undefined;
  let moved = false;
  for (const kind of ["pointerdown", "pointermove", "pointerup", "pointercancel", "lostpointercapture", "keydown", "click"] as const) {
    ui.root.addEventListener(kind, async event => {
      const target = event.target as Element;
      const control = target.closest("button");
      if (desktop && event.type === "click" && (bubble.dataset.window ||
          (full && (control === bubble || control === button("close"))))) {
        const closing = bubble.dataset.window === "close" || control === button("close");
        delete bubble.dataset.window;
        if (switching) return;
        switching = true;
        try {
          if (full) {
            if (closing) stop();
            await desktop.setAlwaysOnTop(false);
            await desktop.setDecorations(true);
            await desktop.setSize(full.size);
            await desktop.setPosition(full.position);
            if (full.maximized) await desktop.maximize();
            document.body.removeAttribute("data-mini-player");
            watch.hidden = full.hidden;
            bubble.setAttribute("aria-expanded", String(!watch.hidden));
            describe(bubble, watch.hidden ? "Open player" : "Minimize player");
            bubble.title += " · Drag to move";
            full = undefined;
            if (closing) await desktop.hide();
          } else if (!anyPlaying()) {
            await desktop.hide();
          } else {
            const maximized = await desktop.isMaximized();
            if (maximized) await desktop.unmaximize();
            const position = await desktop.outerPosition();
            const size = await desktop.innerSize();
            full = { position, size, maximized, hidden: !!watch.hidden };
            watch.hidden = false;
            watch.dataset.view = "player";
            syncFloater();
            const box = watch.getBoundingClientRect();
            const scale = window.devicePixelRatio;
            const side = Math.round((box.width + 16) * scale);
            const origin = new PhysicalPosition(position.x + Math.round((box.left - 8) * scale),
              position.y + Math.round((box.top - 8) * scale));
            await desktop.setDecorations(false);
            await desktop.setSize(new PhysicalSize(side, side));
            await desktop.setPosition(origin);
            await desktop.setAlwaysOnTop(true);
            document.body.setAttribute("data-mini-player", "");
            bubble.setAttribute("aria-expanded", "true");
            describe(bubble, "Restore full window");
            ui.btn.focus({ preventScroll: true });
          }
        } catch (error) {
          surfaceUiError(error, "play");
          if (full) {
            await desktop.setAlwaysOnTop(false);
            await desktop.setDecorations(true);
            await desktop.setSize(full.size);
            document.body.removeAttribute("data-mini-player");
            full = undefined;
          }
        } finally {
          switching = false;
        }
        return;
      }
      const leftDock = ui.root.dataset.side === "left";
      const sign = leftDock ? 1 : -1;
      if (event.type === "pointerdown" && event instanceof PointerEvent) {
        if (!event.isPrimary || event.button !== 0) return;
        moved = false;
        if ((control && control !== bubble && control !== resize) ||
            target.closest("input, select, label, pre, #fp-ring, .fp-meta")) return;
        if (full && desktop && control !== resize) {
          if (control !== bubble) await desktop.startDragging();
          return;
        }
        const rect = ui.root.getBoundingClientRect();
        drag = { id: event.pointerId, x: event.clientX, y: event.clientY, sizing: control === resize,
          inset: leftDock ? rect.left : innerWidth - rect.right, bottom: innerHeight - rect.bottom,
          diameter: watch.offsetWidth };
        (control ?? watch).setPointerCapture(event.pointerId);
        return;
      } else if (event instanceof PointerEvent && event.type !== "click") {
        if (!drag || drag.id !== event.pointerId) return;
        if (event.type === "pointermove") {
          const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
          if (!moved && Math.hypot(dx, dy) < 4) return;
          moved = true;
          ui.root.dataset.drag = drag.sizing ? "size" : "move";
          if (drag.sizing) {
            const delta = full ? (dx + dy) / 1.7071 : (sign * dx - dy) / 1.7071;
            const size = Math.max(264, Math.min(680, drag.diameter + delta,
              full ? window.screen.availHeight - 16 : Math.min(innerWidth - 20, innerHeight - 81)));
            ui.root.style.setProperty("--fp-diameter", Math.round(size) + "px");
            if (full && desktop) {
              const side = Math.round((size + 16) * window.devicePixelRatio);
              await desktop.setSize(new PhysicalSize(side, side));
            }
          } else {
            ui.root.style.setProperty("--fp-inset", drag.inset + sign * dx + "px");
            ui.root.style.setProperty("--fp-bottom", drag.bottom - dy + "px");
          }
          return;
        }
        drag = undefined;
        delete ui.root.dataset.drag;
        if (!moved) return;
      } else if (event instanceof KeyboardEvent) {
        if (control !== resize && control !== bubble) return;
        const step = event.shiftKey ? 40 : 12;
        if (event.key === "+" || event.key === "=" || event.key === "-") {
          if (watch.hidden) return;
          const size = watch.offsetWidth + (event.key === "-" ? -step : step);
          ui.root.style.setProperty("--fp-diameter", Math.max(264, Math.min(680, size)) + "px");
        } else if (!full && control === bubble && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
          const rect = ui.root.getBoundingClientRect();
          const dx = event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0;
          const dy = event.key === "ArrowUp" ? step : event.key === "ArrowDown" ? -step : 0;
          ui.root.style.setProperty("--fp-inset", (leftDock ? rect.left : innerWidth - rect.right) + sign * dx + "px");
          ui.root.style.setProperty("--fp-bottom", innerHeight - rect.bottom + dy + "px");
        } else return;
        event.preventDefault();
      } else if (event.type !== "click" || (moved && event.detail !== 0)) {
        return;
      } else if (control === resize) {
        ui.root.style.setProperty("--fp-diameter", watch.offsetWidth < 350 ? "360px" : watch.offsetWidth < 460 ? "480px" : "280px");
      } else if (control === bubble || control === button("close")) {
        if (control !== bubble) stop();
        watch.hidden = !watch.hidden;
        watch.dataset.view = "player";
        if (!watch.hidden) syncFloater();
        bubble.setAttribute("aria-expanded", String(!watch.hidden));
        describe(bubble, watch.hidden ? "Open player" : "Minimize player");
        bubble.title += " · Drag to move";
        if (watch.hidden) bubble.focus({ preventScroll: true });
        else ui.btn.focus({ preventScroll: true });
        return;
      } else if (control?.dataset.fpView) {
        const view = control.dataset.fpView;
        watch.dataset.view = view;
        for (const tab of watch.querySelectorAll<HTMLButtonElement>(".fp-tabs button")) {
          tab.setAttribute("aria-pressed", String(tab.dataset.fpView === view));
          if (tab.dataset.fpView === view) tab.focus({ preventScroll: true });
        }
        if (view === "player") button("more").focus({ preventScroll: true });
        if (view === "data" && activeId) syncFloater(activeId);
        return;
      } else if (control === button("dock")) {
        const left = ui.root.dataset.side !== "left";
        ui.root.dataset.side = left ? "left" : "right";
        ui.root.style.setProperty("--fp-inset", "18px");
        describe(control, left ? "Move to right" : "Move to left");
      } else if (target.id === "fp-ring" && event instanceof MouseEvent) {
        const box = target.getBoundingClientRect();
        const turn = Math.atan2(event.clientX - box.left - box.width / 2, box.top + box.height / 2 - event.clientY);
        ui.scrub.value = String(Math.round(((turn / (2 * Math.PI) + 1) % 1) * 1000));
        ui.scrub.dispatchEvent(new Event("input"));
        return;
      } else return;
      if (full && desktop) {
        const side = Math.round((parseFloat(ui.root.style.getPropertyValue("--fp-diameter")) + 16) * window.devicePixelRatio);
        if (Number.isFinite(side)) await desktop.setSize(new PhysicalSize(side, side));
      } else {
        const rect = ui.root.getBoundingClientRect();
        if (watch.hidden) ui.root.dataset.side = rect.left < innerWidth / 2 ? "left" : "right";
        const onLeft = ui.root.dataset.side === "left";
        describe(button("dock"), onLeft ? "Move to right" : "Move to left");
        ui.root.style.setProperty("--fp-inset", Math.round(onLeft ? rect.left : innerWidth - rect.right) + "px");
        ui.root.style.setProperty("--fp-bottom", Math.round(innerHeight - rect.bottom) + "px");
      }
      const saved: Record<string, number | string> = { side: ui.root.dataset.side ?? "right" };
      for (const name of layout) {
        const value = parseFloat(ui.root.style.getPropertyValue(name));
        if (Number.isFinite(value)) saved[name] = value;
      }
      try { localStorage.setItem(layoutKey, JSON.stringify(saved)); } catch { /* Keep in memory. */ }
    });
  }
  ui.btn.onclick = () => {
    if (!activeId) return;
    const audio = player(activeId);
    if (!audio) return;
    if (audio.paused) void playClip(activeId, "resume").catch(error => surfaceUiError(error, "play"));
    else pauseClip(activeId);
  };
  ui.scrub.oninput = () => {
    if (!activeId) return;
    const audio = player(activeId);
    if (!audio) return;
    const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : Number(audio.dataset.duration);
    if (!Number.isFinite(duration) || duration <= 0) return;
    void seekTo(activeId, audio, ui.scrub.valueAsNumber / 1000 * duration).catch(error => surfaceUiError(error, "seek"));
  };
}

// AgentVoice and saved clips mount asynchronously, after the floating UI binds.
// Bind once per transport, including when its editor later swaps the source.
function bindTransportClock(clipId: string, audio: HTMLAudioElement): void {
  audio.addEventListener("play", () => {
    if (player(clipId) !== audio || audio.paused) return;
    activeId = clipId;
    setPlayingChrome(true);
    syncFloater(clipId);
    const status = document.querySelector<HTMLElement>("#status");
    if (status && status.dataset.control !== "disconnected") {
      status.textContent = "Playing " + (audio.dataset.clipTitle || clipId);
    }
    startLiveCubeClock(cubeFraction);
  });
  const stop = () => {
    if (player(clipId) === audio) {
      if (activeId === clipId) {
        syncFloater(clipId);
        const status = document.querySelector<HTMLElement>("#status");
        if (audio.paused && status && status.dataset.control !== "disconnected" && status.textContent?.startsWith("Playing ")) {
          const state = audio.ended ? "Finished" : audio.currentTime === 0 ? "Stopped" : "Paused";
          status.textContent = state + " · " + (audio.dataset.clipTitle || clipId);
        }
      }
      syncCubeToClip(clipId);
    }
    if (!anyPlaying()) {
      setPlayingChrome(false);
      stopLiveCubeClock();
    }
  };
  audio.addEventListener("seeked", () => { if (player(clipId) === audio) syncFloater(clipId); });
  audio.addEventListener("pause", stop);
  audio.addEventListener("ended", () => {
    stop();
    if (audio.ended && activeId === clipId && player(clipId) === audio &&
        !document.querySelector("body.studio-active [data-remove]")) advance("ended");
  });
  audio.addEventListener("timeupdate", () => {
    if (activeId !== clipId || player(clipId) !== audio) return;
    syncFloater(clipId);
    if (!audio.paused && drivesCube(clipId)) {
      const fraction = cubeFractionAt(audio.currentTime, audio.duration);
      if (fraction !== null) setCubeScrub(fraction, { silent: true });
    }
  });
}
