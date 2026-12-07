import { ACOUSTIC_LAYERS } from "./acoustic-layers";
import { LAYER_COLORS, parseCubeDoc, type CubePoint } from "./cubeview";

interface TileCubeOptions {
  url: string | null;
  audio: () => HTMLAudioElement | null | undefined;
  uid?: string;
  unavailable?: string;
  open?: () => void;
}
export interface TileCube { root: HTMLElement; start(): void; }
const views = new Set<{ root: HTMLElement; dispose: () => void }>();
let openLibraryCube: (url: string, id: string) => void = () => {};
export function setTileCubeOpener(open: typeof openLibraryCube): void { openLibraryCube = open; }
export function releaseDetachedTileCubes(): void {
  for (const view of [...views]) if (!view.root.isConnected) view.dispose();
}

/** Shared AgentVoice projection; each tile owns its measured points and source clock. */
export function createTileCube(options: TileCubeOptions): TileCube {
  const root = document.createElement("div"); root.className = "av-cube";
  const label = document.createElement("p"); label.className = "av-cube-label";
  if (!options.url) {
    root.dataset.state = "none"; label.textContent = options.unavailable ?? "No measured cube JSON available.";
    root.append(label); return { root, start() {} };
  }
  const url = options.url;
  const canvas = document.createElement("canvas"); canvas.className = "av-cube-canvas"; canvas.setAttribute("role", "img");
  const legend = document.createElement("ul"); legend.className = "av-cube-legend";
  label.textContent = "Inverse-HDR cube · loading";
  root.dataset.state = "loading"; root.dataset.cubeUrl = url;
  if (options.uid) root.dataset.uid = options.uid;
  root.append(canvas, legend, label);
  if (options.open) {
    const open = document.createElement("button"); open.className = "av-open-cube"; open.type = "button"; open.textContent = "Open in Cube tab";
    open.addEventListener("click", event => { event.stopPropagation(); options.open?.(); });
    root.append(open);
  }
  const lifetime = new AbortController();
  let points: CubePoint[] = [], coversS = 0, timeBins = 0, frame = 0, visible = false;
  let loaded: Promise<void> | undefined;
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
    const style = getComputedStyle(root);
    ctx.fillStyle = style.getPropertyValue("--cp-bg").trim(); ctx.fillRect(0, 0, width, height);
    const depthX = width * 0.16, depthY = height * 0.2;
    const spanX = width - depthX - 12 * ratio, spanY = height - depthY - 10 * ratio;
    const project = (t: number, f: number, z: number) => [6 * ratio + t * spanX + z * depthX, height - 6 * ratio - f * spanY - z * depthY];
    const now = seconds(), slice = coversS > 0 ? Math.min(1, now / coversS) : 0;
    const near = timeBins > 0 ? 1.5 / timeBins : 0.01, dot = Math.max(1.5, 1.6 * ratio);
    for (const point of points) {
      const [x, y] = project(point.t, point.f, point.z);
      const [r, g, b] = LAYER_COLORS[point.layer] ?? [1, 1, 1];
      const lit = Math.abs(point.t - slice) <= near;
      const alpha = lit ? 1 : 0.25 + 0.55 * Math.max(0, Math.min(1, point.v));
      ctx.fillStyle = `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${alpha.toFixed(3)})`;
      ctx.fillRect(x - dot / 2, y - dot / 2, lit ? dot * 1.8 : dot, lit ? dot * 1.8 : dot);
    }
    ctx.beginPath();
    [project(slice, 0, 0), project(slice, 1, 0), project(slice, 1, 1), project(slice, 0, 1)].forEach(([x, y], index) => {
      if (index) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    });
    ctx.closePath();
    ctx.globalAlpha = 0.1; ctx.fillStyle = style.getPropertyValue("--cp-text").trim(); ctx.fill();
    ctx.globalAlpha = 0.75;
    ctx.strokeStyle = style.getPropertyValue(now > coversS + 0.001 && coversS > 0 ? "--cp-warning" : "--cp-text").trim();
    ctx.lineWidth = Math.max(1, ratio); ctx.stroke(); ctx.globalAlpha = 1;
    root.dataset.slice = slice.toFixed(4); root.dataset.seconds = now.toFixed(2);
  };
  const loop = () => {
    frame = 0; draw();
    const audio = options.audio();
    if (visible && root.isConnected && audio && !audio.paused && !audio.ended) frame = requestAnimationFrame(loop);
  };
  const kick = () => { if (visible && !frame) frame = requestAnimationFrame(loop); };
  const load = () => {
    loaded ??= fetch(url, { signal: lifetime.signal })
      .then(response => response.ok ? response.json() : Promise.reject(new Error(`cube JSON ${response.status}`)))
      .then(data => {
        if (lifetime.signal.aborted) return;
        const parsed = parseCubeDoc(url, data);
        if (typeof parsed === "string") throw new Error(parsed);
        points = [...parsed.points].sort((a, b) => b.z - a.z);
        coversS = parsed.meta.coversS ?? 0; timeBins = parsed.meta.timeBins;
        root.dataset.state = "ready"; root.dataset.layers = parsed.names.join(" ");
        root.dataset.points = String(points.length); root.dataset.revision = String(parsed.meta.revision ?? "");
        for (const [id, title] of ACOUSTIC_LAYERS.filter(([id]) => parsed.names.includes(id))) {
          const item = document.createElement("li"); item.dataset.layer = id; item.textContent = title; legend.append(item);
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
  const resize = new ResizeObserver(draw); resize.observe(canvas);
  for (const name of ["play", "playing", "seeked", "timeupdate"]) {
    document.addEventListener(name, event => { if (event.target === options.audio()) kick(); }, { capture: true, signal: lifetime.signal });
  }
  const view = { root, dispose: () => {
    lifetime.abort(); visibility.disconnect(); resize.disconnect(); cancelAnimationFrame(frame);
    points = []; views.delete(view);
  } };
  views.add(view);
  return { root, start: load };
}

export function renderTileCube(url: string | undefined, audio: TileCubeOptions["audio"], id: string): HTMLElement {
  const cube = createTileCube({ url: url ?? null, audio, open: url ? () => openLibraryCube(url, id) : undefined });
  cube.root.classList.add("library-bitcube"); return cube.root;
}
