// Flat 2D spectrogram strip on an audio-clip livetile.
//
// Data: the clip's spectrogram_2d asset (a PNG computed from the real WAV by
// gen_audio.spectrogram_strip). The playhead is transport-local: it reads this
// tile's own <audio>.currentTime in seconds every frame while playing, and is
// placed against the clip duration. Past the strip's coverage it is marked
// "beyond". Clips without data say so; nothing is drawn in their place.

import { createTileCube } from "./tile-cube";
import { waveformSpectrum } from "./video-spectrum";
import { formatClock } from "./cubeview";
import { getClipAudio } from "./playback";
import { copyUidButton, glyphMark } from "./glyph";
import type { AssetEnvelope, LibraryCatalog } from "./library-assets";
import { mediaUrl } from "./library-assets";

const STRIP_HEIGHT = 48;

/** Saved WAVs can predate the bundled spectrogram catalog. Measure the verified blob. */
export async function decorateSavedTile(tile: HTMLElement, wav: Blob): Promise<void> {
  const slot = tile.querySelector<HTMLElement>(".spec-strip-slot");
  const audio = getClipAudio(tile.dataset.id!);
  if (!slot || !audio) return;
  slot.className = "spec-strip";
  const canvas = document.createElement("canvas");
  canvas.className = "spec-strip-canvas";
  canvas.style.transform = "scaleY(-1)";
  slot.append(canvas);
  if (tile.dataset.cubeJson) {
    slot.append(createTileCube({url: tile.dataset.cubeJson, audio: () => audio, overlay: true}).root);
  }
  let frame = 0;
  const update = () => {
    frame = 0;
    if (!slot.isConnected) return;
    const stamp = formatClock(audio.currentTime, true);
    if (slot.dataset.playhead !== stamp) slot.dataset.playhead = stamp;
    if (!audio.paused && !audio.ended) frame = requestAnimationFrame(update);
  };
  for (const name of ["play", "pause", "seeked", "ended", "timeupdate"]) {
    audio.addEventListener(name, () => { if (!frame) update(); });
  }
  update();
  const bytes = await wav.arrayBuffer();
  if (!slot.isConnected) return;
  const texture = await waveformSpectrum(bytes, new AbortController().signal);
  canvas.width = texture.width;
  canvas.height = texture.height;
  canvas.getContext("2d")?.putImageData(new ImageData(new Uint8ClampedArray(texture.rgba), texture.width, texture.height), 0, 0);
  slot.dataset.state = "ready";
}

function intField(asset: AssetEnvelope, key: string): number {
  const value = asset.fields[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export interface StripHandle {
  root: HTMLElement;
  redraw(): void;
}

/** Honest empty strip: says why there is no spectrogram. */
export function emptyStrip(reason: string): HTMLElement {
  const root = document.createElement("div");
  root.className = "spec-strip";
  root.dataset.state = "none";
  const label = document.createElement("p");
  label.className = "spec-strip-label";
  label.textContent = `No spectrogram \u2014 ${reason}`;
  root.append(label);
  return root;
}

export function spectrogramStrip(spec: AssetEnvelope, clip: AssetEnvelope, audio: HTMLAudioElement | null, playbackLabel?: string): StripHandle {
  const root = document.createElement("div");
  root.className = "spec-strip";
  root.dataset.state = "loading";
  root.dataset.uid = spec.uid;
  root.dataset.clipUid = clip.uid;
  const canvas = document.createElement("canvas");
  canvas.className = "spec-strip-canvas";
  canvas.setAttribute("role", "img");
  const label = document.createElement("p");
  label.className = "spec-strip-label";
  root.append(canvas, label);

  const durationMs = intField(clip, "duration_ms") || intField(spec, "duration_ms");
  const coversMs = intField(spec, "covers_ms");
  const bands = intField(spec, "n_bands");
  // Caption text comes from the clip's honesty claims (status -> honesty table), never hard-coded.
  const source = playbackLabel ?? (clip.honesty?.claims?.includes("real_wav") ? "real WAV" : "WAV (no real_wav claim)");
  const caption = `2D spectrogram \u00b7 ${bands} bands \u00b7 ${source}`;
  canvas.setAttribute("aria-label", `${caption}, ${formatClock(durationMs / 1000)} long. Playhead follows this tile's audio.`);
  const image = new Image();
  let ready = false;
  let frame = 0;

  const seconds = () => (audio && Number.isFinite(audio.currentTime) ? audio.currentTime : 0);

  const redraw = () => {
    const stamp = formatClock(seconds(), true);
    if (root.dataset.playhead !== stamp) root.dataset.playhead = stamp;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round((canvas.clientWidth || 240) * ratio));
    const height = Math.max(1, Math.round((canvas.clientHeight || STRIP_HEIGHT) * ratio));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    ctx.fillStyle = "#06090f";
    ctx.fillRect(0, 0, width, height);
    if (!ready || durationMs <= 0) return;
    // Time axis is the clip duration; the image spans only what it covers (never stretched past it).
    const coveredWidth = Math.min(width, (coversMs / durationMs) * width);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(image, 0, 0, image.naturalWidth, image.naturalHeight, 0, 0, coveredWidth, height);
    if (coveredWidth < width - 0.5) {
      ctx.fillStyle = "rgba(255,255,255,0.06)";
      ctx.fillRect(coveredWidth, 0, width - coveredWidth, height);
    }
    const nowMs = seconds() * 1000;
    const fraction = Math.max(0, Math.min(1, nowMs / durationMs));
    const x = Math.min(width - 1, fraction * width);
    const beyond = nowMs > coversMs + 1;
    // Not yet played: dimmed. Played: full color.
    ctx.fillStyle = "rgba(4,6,10,0.42)";
    ctx.fillRect(x, 0, width - x, height);
    // The foreground cube draws the playhead when its measured data is ready.
    if (root.lastElementChild?.classList.contains("av-cube") && root.lastElementChild.getAttribute("data-state") === "ready") {
      root.classList.toggle("is-beyond", beyond);
      return;
    }
    ctx.fillStyle = beyond ? "#ff8a3d" : "#f4fbff";
    ctx.fillRect(Math.round(x) - Math.max(1, ratio), 0, Math.max(2, 2 * ratio), height);
    root.classList.toggle("is-beyond", beyond);
  };

  const syncLabel = () => {
    const now = seconds();
    const beyond = now * 1000 > coversMs + 1;
    label.textContent = `${caption} \u00b7 ${formatClock(now)} / ${formatClock(durationMs / 1000)}${beyond ? " \u00b7 beyond strip" : ""}`;
    root.dataset.seconds = now.toFixed(2);
  };

  const loop = () => {
    redraw();
    if (audio && root.isConnected && !audio.paused && !audio.ended) frame = window.requestAnimationFrame(loop);
    else frame = 0;
  };
  const kick = () => {
    syncLabel();
    if (!frame) frame = window.requestAnimationFrame(loop);
  };

  const url = mediaUrl(spec, "spectrogram_png");
  if (!url) {
    root.dataset.state = "none";
    label.textContent = "No spectrogram \u2014 the asset lists no image.";
  } else {
    image.addEventListener("load", () => {
      ready = true;
      root.dataset.state = "ready";
      syncLabel();
      redraw();
    });
    image.addEventListener("error", () => {
      root.dataset.state = "missing";
      label.textContent = "No spectrogram \u2014 the strip image did not load.";
      redraw();
    });
    image.src = url;
    label.textContent = `${caption} \u00b7 loading`;
  }

  if (audio) {
    for (const name of ["play", "playing", "seeking", "seeked", "timeupdate", "loadedmetadata"]) audio.addEventListener(name, kick);
    for (const name of ["pause", "ended"]) {
      audio.addEventListener(name, () => {
        syncLabel();
        redraw();
      });
    }
  }
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => redraw()).observe(canvas);
  return { root, redraw };
}

export interface DecorateOptions {
  onCopy?: (uid: string, copied: boolean) => void;
}

function clipIdentity(uid: string, options: DecorateOptions): HTMLElement | null {
  const copy = copyUidButton(uid, { label: "Copy clip uid", onCopy: options.onCopy });
  if (!copy) return null;
  const row = document.createElement("div");
  row.className = "clip-identity";
  row.dataset.clipUid = uid;
  const mark = glyphMark(uid, { role: "clip" });
  const code = document.createElement("code");
  code.className = "clip-uid";
  code.textContent = uid;
  if (mark) row.append(mark);
  row.append(code, copy);
  return row;
}

/** Keep playback on the front and the clip identity and strip caption under Tags. */
export function decorateLibraryTiles(
  board: HTMLElement,
  catalog: LibraryCatalog | null,
  options: DecorateOptions = {},
): void {
  board.querySelectorAll<HTMLElement>(".library-tile").forEach((tile) => {
    const slot = tile.querySelector<HTMLElement>(".spec-strip-slot");
    const id = tile.dataset.id ?? "";
    const clip = catalog?.clipForTile(id) ?? null;
    if (clip) {
      tile.dataset.clipUid = clip.uid;
      const facts = tile.querySelector<HTMLElement>(".clip-facts");
      const recording = facts?.querySelector<HTMLElement>("[data-recording]");
      if (recording) {
        const ms = intField(clip, "duration_ms");
        const hz = intField(clip, "sample_rate_hz");
        const channels = intField(clip, "channels");
        recording.textContent = [
          clip.fields.engine, ms && (ms / 1000).toFixed(3) + " s", hz && hz.toLocaleString() + " Hz",
          channels === 1 ? "Mono" : channels === 2 ? "Stereo" : channels && channels + " channels",
        ].filter(Boolean).join(" · ");
      }
      if (facts && !facts.querySelector(".clip-identity")) {
        const identity = clipIdentity(clip.uid, options);
        if (identity) facts.prepend(identity);
      }
      const cube = catalog?.derivedFrom(clip.uid, "cube_ihdr");
      if (cube) {
        tile.dataset.cubeUid = cube.uid;
        const url = mediaUrl(cube, "cube_json");
        if (url) tile.dataset.cubeJson = url;
      }
    }
    if (!slot) return;
    if (!catalog) {
      slot.replaceWith(emptyStrip("the library asset catalog did not load."));
      return;
    }
    if (!clip) {
      slot.replaceWith(emptyStrip("no audio clip asset for this tile."));
      return;
    }
    const spec = catalog.derivedFrom(clip.uid, "spectrogram_2d");
    if (!spec) {
      slot.replaceWith(emptyStrip("no spectrogram was computed for this clip."));
      return;
    }
    const audio = getClipAudio(id);
    const strip = spectrogramStrip(spec, clip, audio ?? null).root;
    if (audio && tile.dataset.cubeJson) {
      const cube = createTileCube({ url: tile.dataset.cubeJson, audio: getClipAudio.bind(null, id), overlay: true });
      strip.append(cube.root);
    }
    const caption = strip.querySelector(".spec-strip-label");
    if (caption) tile.querySelector(".clip-facts")?.append(caption);
    strip.hidden = slot.hidden;
    slot.replaceWith(strip);
  });
}
