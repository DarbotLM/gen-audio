import { ACOUSTIC_LAYERS } from "./acoustic-layers";
import { tileCamera } from "./tile-camera";
import { waveformSpectrum } from "./video-spectrum";
import { captionAxes, formatClock, LAYER_COLORS, parseCubeDoc, playheadAt, type CubeMeta, type CubePoint } from "./cubeview";
import type { BandMeasurement } from "./voice-dsp";

interface TileCubeOptions {
  url: string | null;
  audio: () => HTMLAudioElement | null | undefined;
  uid?: string;
  overlay?: boolean;
  floating?: boolean;
  interactive?: boolean;
  spectrumWav?: string;
  measuredEQ?: boolean;
  unavailable?: string;
  open?: () => void;
}
export interface TileCube { root: HTMLElement; start(): void; }
const views = new Set<{ root: HTMLElement; dispose: () => void }>();
let openLibraryCube: (url: string, id: string) => void = () => {};
export function setTileCubeOpener(open: typeof openLibraryCube): void { openLibraryCube = open; }
let savedMedia: ((path: string) => Promise<Blob | null>) | undefined;
export function setSavedCubeLoader(loader: typeof savedMedia): void { savedMedia = loader; }
async function readTileCube(url: string, signal: AbortSignal) {
  if (url.startsWith("/library/generated/") && savedMedia) {
    const blob = await savedMedia(url);
    signal.throwIfAborted();
    if (!blob) throw new Error("Saved cube unavailable");
    return JSON.parse(await blob.text());
  }
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`cube JSON ${response.status}`);
  return response.json();
}
export function releaseDetachedTileCubes(): void {
  for (const view of [...views]) if (!view.root.isConnected) view.dispose();
}

/** Shared AgentVoice projection; each tile owns its measured points and source clock. */
export function createTileCube(options: TileCubeOptions): TileCube {
  const root = document.createElement("div"); root.className = "av-cube";
  const label = document.createElement("p"); label.className = "av-cube-label";
  if (!options.url && !options.measuredEQ) {
    root.dataset.state = "none"; label.textContent = options.unavailable ?? "No measured cube JSON available.";
    root.append(label); return { root, start() {} };
  }
  const url = options.url ?? "";
  const canvas = document.createElement("canvas"); canvas.className = "av-cube-canvas"; canvas.setAttribute("role", "img");
  const legend = document.createElement("ul"); legend.className = "av-cube-legend";
  label.textContent = "Inverse-HDR cube · loading";
  root.dataset.state = "loading"; root.dataset.cubeUrl = url;
  if (options.uid) root.dataset.uid = options.uid;
  root.append(canvas);
  if (!options.overlay) root.append(legend, label);
  if (options.open) {
    const open = document.createElement("button"); open.className = "av-open-cube"; open.type = "button"; open.textContent = "Open in Cube tab";
    open.addEventListener("click", event => { event.stopPropagation(); options.open?.(); });
    root.append(open);
  }
  const lifetime = new AbortController();
  let points: CubePoint[] = [], coversS = 0, timeBins = 0, frame = 0, visible = false;
  let loaded: Promise<void> | undefined;
  let meta: CubeMeta | null = null;
  let measured: BandMeasurement | undefined;
  const words = document.createElement("button");
  words.type = "button";
  words.textContent = "Words";
  words.setAttribute("aria-pressed", "true");
  const cloud = document.createElement("canvas");
  let floor: HTMLCanvasElement | undefined;
  const camera = options.interactive || options.floating ? tileCamera(canvas, () => {
    cloud.width = 0;
    for (const button of legend.querySelectorAll<HTMLButtonElement>("button")) {
      button.setAttribute("aria-pressed", String(!camera?.hidden.has(button.value)));
    }
    kick();
  }, lifetime.signal) : undefined;
  if (options.floating) {
    canvas.removeAttribute("tabindex");
    canvas.removeAttribute("title");
    canvas.removeAttribute("aria-description");
  } else if (camera) {
    root.classList.add("av-interactive");
    words.onclick = event => {
      event.stopPropagation();
      words.setAttribute("aria-pressed", String(words.getAttribute("aria-pressed") !== "true"));
      kick();
    };
    if (options.measuredEQ) camera.bar.lastElementChild?.remove();
    camera.bar.append(words);
    root.prepend(camera.bar);
    label.title = canvas.title;
  }
  const scrub = options.overlay && !options.floating ? options.audio()?.closest(".transport")?.querySelector<HTMLInputElement>("input[type=range]") : null;
  const seconds = () => {
    const now = options.audio()?.currentTime ?? 0; return Number.isFinite(now) ? now : 0;
  };
  const draw = () => {
    if (!visible || !root.isConnected) return;
    const ctx = canvas.getContext("2d"); if (!ctx) return;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round((canvas.clientWidth || 240) * ratio));
    const height = Math.max(1, Math.round((canvas.clientHeight || 110) * ratio));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const media = options.audio() as (HTMLAudioElement & { voiceBands?: BandMeasurement }) | undefined;
    if (options.measuredEQ && (!media?.voiceBands || measured !== media.voiceBands)) {
      measured = media?.voiceBands;
      cloud.width = 0;
      if (!measured) {
        ctx.clearRect(0, 0, width, height);
        label.textContent = "Waiting for the recorded sample";
        root.dataset.state = "none";
        return;
      }
      root.dataset.state = "ready";
      timeBins = measured.columns;
      points = Array.from(measured.levels, (level, index) => {
        const band = index % 8;
        const v = Math.max(0, Math.min(1, (level + 80) / 80));
        return { t: Math.floor(index / 8) / (timeBins - 1), f: band / 7, z: v, v, layer: ACOUSTIC_LAYERS[band][0] };
      });
      canvas.setAttribute("aria-label", "Eight frequency bands across 64 time slices, measured from playback");
    }
    if (!meta && !measured) return;
    const now = seconds();
    if (!options.overlay) {
      const stamp = formatClock(now, true);
      if (root.dataset.playhead !== stamp) root.dataset.playhead = stamp;
    }
    const length = options.audio()?.duration;
    const position = Math.min(1, now / (camera && length && Number.isFinite(length) ? length : meta?.durationS || coversS || 1));
    const head = meta && playheadAt(meta, camera && meta.durationS ? position * meta.durationS : now);
    const slice = head?.x ?? position;
    if (scrub && !scrub.matches(":active")) scrub.value = String(Math.round(position * 1000));
    const depthX = width * 0.16, depthY = height * 0.2;
    const spanX = width - depthX - 12 * ratio, spanY = height - depthY - 10 * ratio;
    const project = camera?.projection(width, height) ??
      ((t: number, f: number, z: number) => [6 * ratio + t * spanX + z * depthX, height - 6 * ratio - f * spanY - z * depthY]);
    const near = timeBins > 0 ? 0.55 / (timeBins - 1 || 1) : 0.01;
    const dot = options.floating ? ratio : Math.max(1.5, 1.6 * ratio);

    // Cache the projected eight-layer cloud. Only the current bin changes during playback.
    if (cloud.width !== width || cloud.height !== height) {
      cloud.width = width; cloud.height = height;
      const ink = cloud.getContext("2d"); if (!ink) return;
      if (!options.overlay) {
        ink.fillStyle = getComputedStyle(root).getPropertyValue("--cp-bg").trim() || "#0c111b";
        ink.fillRect(0, 0, width, height);
      } else if (!options.floating) {
        ink.lineWidth = ratio * 0.75;
        ink.strokeStyle = "rgba(176,216,255,.35)";
        for (const z of [0, 1]) {
          ink.beginPath();
          const [left, top] = project(0, 1, z);
          ink.rect(left, top, spanX, spanY);
          ink.stroke();
        }
        for (const f of [0, 1]) for (const t of [0, 1]) {
          const [x, y] = project(t, f, 0);
          ink.beginPath(); ink.moveTo(x, y); ink.lineTo(x + depthX, y - depthY); ink.stroke();
        }
      }
      if (camera) {
        if (floor) {
          ink.save();
          ink.globalAlpha = .40;
          ink.translate(0, height);
          ink.scale(1, -1);
          ink.drawImage(floor, 0, 0, width, height);
          ink.restore();
          const [x,y] = project(0,0,0);
          const a = project(1,0,0), b = project(0,1,0);
          ink.save();
          ink.globalAlpha = .85;
          ink.transform(a[0]-x, a[1]-y, b[0]-x, b[1]-y, x, y);
          ink.drawImage(floor, 0, 0, 1, 1);
          ink.restore();
        }
        ink.strokeStyle = options.floating ? "rgba(185,237,255,.78)" : "rgba(184,219,255,.40)";
        ink.lineWidth = .8 * ratio;
        ink.beginPath();
        for (const t of [0,1]) for (const f of [0,1]) for (const z of [0,1]) {
          const [x,y] = project(t,f,z);
          for (const end of [!t && project(1,f,z), !f && project(t,1,z), !z && project(t,f,1)]) {
            if (end) { ink.moveTo(x,y); ink.lineTo(end[0],end[1]); }
          }
        }
        ink.stroke();
        const depths = new Map(points.map(p => [p, project(p.t,p.f,p.z)[2]]));
        points.sort((a,b) => depths.get(b)! - depths.get(a)!);
      }
      for (const point of points) {
        if (camera?.hidden.has(point.layer)) continue;
        const [x, y] = project(point.t, point.f, point.z);
        const [r, g, b] = LAYER_COLORS[point.layer] ?? [1, 1, 1];
        const alpha = (options.overlay ? 0.38 : 0.25) + 0.55 * point.v;
        ink.fillStyle = `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${alpha.toFixed(3)})`;
        ink.fillRect(x - dot / 2, y - dot / 2, dot, dot);
      }
    }
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(cloud, 0, 0);
    const tint = head?.beyond ? "#ffad58" : "#99fcff";
    const live = now > 0 || options.audio()?.paused === false;
    if (live || !options.overlay) {
      ctx.beginPath();
      [project(slice, 0, 0), project(slice, 1, 0), project(slice, 1, 1), project(slice, 0, 1)].forEach(([x, y], index) => {
        if (index) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      });
      ctx.closePath();
      ctx.globalAlpha = camera ? .23 : .14; ctx.fillStyle = tint; ctx.fill();
      ctx.globalAlpha = 0.9; ctx.strokeStyle = tint;
      ctx.lineWidth = Math.max(1, ratio * (camera ? 1.6 : 1)); ctx.stroke(); ctx.globalAlpha = 1;
      if (camera && floor) {
        ctx.fillStyle = "#a1fffcaa";
        ctx.fillRect(Math.round(position * (width - ratio)), 0, ratio, height);
      }
      if (options.overlay && !options.floating) {
        const inset = (scrub ? (canvas.clientWidth - scrub.clientWidth) / 2 + 8 : 0) * ratio;
        const x = inset + position * (width - 2 * inset);
        ctx.fillStyle = "#f4feff";
        ctx.fillRect(Math.round(x) - ratio * 0.7, 0, 1.4 * ratio, height);
      }
      for (const point of points) {
        if (camera?.hidden.has(point.layer) || Math.abs(point.t - slice) > near) continue;
        const [x, y] = project(point.t, point.f, point.z);
        const [r, g, b] = LAYER_COLORS[point.layer] ?? [1, 1, 1];
        ctx.fillStyle = `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
        ctx.fillRect(x - dot, y - dot, dot * 2, dot * 2);
      }
    }
    if (camera && !options.floating) {
      const track = captionAxes.clips.get(media?.dataset.clipId ?? "");
      const ms = now * 1000;
      const timed = track?.length && length && track.at(-1)!.at(-1)![1] <= Math.ceil(length * 1000) + 1;
      const script = media?.dataset.speechText?.trim().split(/\s+/).filter(Boolean) ?? [];
      const index = Math.min(script.length - 1, Math.floor(position * script.length));
      const cue = timed ? track.find(card => card.at(-1)![1] > ms) ?? track.at(-1) : undefined;
      const text = cue?.find(word => word[1] > ms)?.[2] ?? cue?.at(-1)?.[2] ?? script[index];
      words.disabled = !text;
      words.title = timed ? "Toggle timed captions" : text ? "Toggle script words · estimated timing" : "No matching transcript";
      if (text && words.getAttribute("aria-pressed") === "true") {
        const [cx, cy] = project(slice, .5, .5);
        ctx.save();
        const size = Math.min(height * .19, width * .115, 34 * ratio);
        ctx.font = "900 " + size + "px Segoe UI, sans-serif";
        ctx.textAlign = "center"; ctx.textBaseline = "middle";
        const w = Math.min(width * .72, ctx.measureText(text).width);
        const x = Math.max(w / 2 + 4, Math.min(width - w / 2 - 4, cx));
        const y = Math.max(size, Math.min(height - size, cy));
        ctx.lineJoin = "round"; ctx.lineWidth = size * .16;
        ctx.strokeStyle = "#00141e"; ctx.fillStyle = "#138970";
        ctx.strokeText(text, x, y + 2 * ratio, w);
        ctx.fillText(text, x, y + 2 * ratio, w);
        ctx.fillStyle = "#58ffac";
        ctx.fillText(text, x, y, w);
        ctx.restore();
      }
    }
    root.dataset.bin = String(head?.bin ?? Math.round(position * (timeBins - 1)));
    root.dataset.slice = slice.toFixed(4); root.dataset.seconds = now.toFixed(2);
  };
  const loop = () => {
    frame = 0; draw();
    const audio = options.audio();
    if (visible && root.isConnected && audio && !audio.paused && !audio.ended) frame = requestAnimationFrame(loop);
  };
  const kick = () => { if (visible && !frame) frame = requestAnimationFrame(loop); };
  async function measureFloor(wav: string) {
    const response = await fetch(wav, { signal: lifetime.signal });
    if (!response.ok) throw new Error("Casting audio unavailable");
    const texture = await waveformSpectrum(await response.arrayBuffer(), lifetime.signal);
    floor = document.createElement("canvas");
    floor.width = texture.width; floor.height = texture.height;
    floor.getContext("2d")?.putImageData(new ImageData(new Uint8ClampedArray(texture.rgba), texture.width, texture.height), 0, 0);
    cloud.width = 0;
    kick();
  }
  const load = () => {
    if (options.measuredEQ) { kick(); return; }
    if (!loaded && options.spectrumWav) {
      void measureFloor(options.spectrumWav).catch(error => {
        if (!lifetime.signal.aborted) console.warn("Casting spectrogram unavailable", error);
      });
    }
    loaded ??= readTileCube(url, lifetime.signal)
      .then(data => {
        if (lifetime.signal.aborted) return;
        const parsed = parseCubeDoc(url, data);
        if (typeof parsed === "string") throw new Error(parsed);
        points = [...parsed.points].sort((a, b) => b.z - a.z);
        meta = parsed.meta; cloud.width = 0;
        coversS = parsed.meta.coversS ?? 0; timeBins = parsed.meta.timeBins;
        root.dataset.state = "ready"; root.dataset.layers = parsed.names.join(" ");
        root.dataset.points = String(points.length); root.dataset.revision = String(parsed.meta.revision ?? "");
        if (!options.overlay) for (const [id, title] of ACOUSTIC_LAYERS.filter(([id]) => parsed.names.includes(id))) {
          const item = document.createElement("li");
          item.dataset.layer = id;
          if (camera) {
            const button = document.createElement("button");
            button.type = "button"; button.value = id; button.textContent = title;
            button.setAttribute("aria-pressed", "true");
            button.title = "Toggle " + title + " · Shift + click to isolate";
            button.onclick = event => {
              event.stopPropagation();
              if (event.shiftKey) {
                camera.hidden.clear();
                for (const name of parsed.names) if (name !== id) camera.hidden.add(name);
              } else if (!camera.hidden.delete(id)) camera.hidden.add(id);
              for (const control of legend.querySelectorAll<HTMLButtonElement>("button")) {
                control.setAttribute("aria-pressed", String(!camera.hidden.has(control.value)));
              }
              cloud.width = 0;
              kick();
            };
            item.append(button);
          } else item.textContent = title;
          legend.append(item);
        }
        label.textContent = `Inverse-HDR cube rev ${parsed.meta.revision ?? "?"} · ${parsed.names.length} measured layers · inv_hdr ${parsed.meta.invHdr?.toFixed(4) ?? "?"} · ${points.length} points · ${parsed.meta.freqBins}×${parsed.meta.timeBins} bins · source audio clock`;
        label.title = label.textContent; canvas.setAttribute("aria-label", label.textContent); draw();
      }).catch(error => {
        if (lifetime.signal.aborted) return;
        root.dataset.state = "missing"; label.textContent = `No measured cube — ${String(error)}`;
      });
    kick();
  };
  const visibility = new IntersectionObserver(entries => {
    visible = entries.some(entry => entry.isIntersecting);
    if (visible) load();
    else { cancelAnimationFrame(frame); frame = 0; }
  });
  visibility.observe(root);
  if (options.interactive) document.addEventListener("caption-timelines", kick, { signal: lifetime.signal });
  const resize = new ResizeObserver(draw); resize.observe(canvas);
  for (const name of ["play", "playing", "seeking", "seeked", "timeupdate", "pause", "ended", "loadedmetadata"]) {
    document.addEventListener(name, event => { if (event.target === options.audio()) kick(); }, { capture: true, signal: lifetime.signal });
  }
  const view = { root, dispose: () => {
    lifetime.abort(); visibility.disconnect(); resize.disconnect(); cancelAnimationFrame(frame);
    points = []; cloud.width = 0; views.delete(view);
  } };
  views.add(view);
  return { root, start: load };
}

export function renderTileCube(url: string | undefined, audio: TileCubeOptions["audio"], id: string): HTMLElement {
  const cube = createTileCube({ url: url ?? null, audio, interactive: true, open: url ? () => openLibraryCube(url, id) : undefined });
  cube.root.classList.add("library-bitcube"); return cube.root;
}
