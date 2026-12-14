import { decodeVoice, equalizeVoice, loadVerifiedVoiceSample, loadVoiceExcerpt } from "./voice-audio";
import { tileCamera } from "./tile-camera";
import { personaById, SAMPLED_PERSONA_IDS } from "./catalog";
import { defaultVoiceSettings, EQ_GAIN_LIMIT, INITIAL_VOICE_PRESETS, measureVoice, PITCH_LIMIT, SAMPLE_SECONDS, VOICE_BANDS, VOICE_PRESETS, wavBytes, type BandMeasurement, type VoiceAudio, type VoiceSettings } from "./voice-dsp";
import { voiceGains, pauseClip, playClip, registerPlayer, renderTransport, releaseDetachedTransports } from "./playback";
import { deleteVoice, listVoices, refreshVoiceSource, saveVoice, type SavedVoice, type VoiceSourceInfo } from "./voice-store";

interface PerformanceSample extends VoiceSourceInfo {
  url: string;
  sha256: string;
  bytes: number;
  duration: number;
  instruction: string;
  seed: number;
}
interface DesignedActor {
  label: string;
  description: string;
  designSha256: string;
  base: PerformanceSample;
  performances: Record<string, PerformanceSample>;
}
const PERFORMANCE_PRESETS: Readonly<Record<string, string>> = {
  "Studio neutral": "Studio neutral",
  "Upbeat collaborator": "Higher, brighter, energetic",
  "Quiet reassurance": "Soft and quiet",
  "Deep and resonant": "Deep and resonant",
  "Broadcast presenter": "Clear broadcast",
  "Warm storyteller": "Warm storyteller",
  "Technical guide": "Crisp and focused",
  "Patient insurance agent": "Airy and light",
};
let performanceCatalog: Promise<Record<string, DesignedActor>> | undefined;
let performanceExpires = 0;
let performanceCompleted = 0;
let performanceExpected = 0;
let loadPerformanceState: (path: string) => Promise<Blob | null> = async path => {
  const response = await fetch(path);
  if (response.status === 404 || (response.ok && response.headers.get("content-type")?.includes("text/html"))) return null;
  if (!response.ok) throw new Error(`Generated performance catalog unavailable (HTTP ${response.status})`);
  return response.blob();
};
export function setPerformanceCatalogLoader(loader: typeof loadPerformanceState): void { loadPerformanceState = loader; }
function performanceGenerationProgress(): number { return performanceCompleted; }
function performanceGenerationExpected(): number { return performanceExpected; }

async function designedActor(id: string): Promise<DesignedActor | undefined> {
  if (Date.now() >= performanceExpires) performanceCatalog = undefined;
  if (!performanceCatalog) performanceExpires = Date.now() + 15000;
  const actors = await (performanceCatalog ??= loadPerformanceState(
    "/library/voice-samples/designed-actors/generation-state.json",
  ).then(async blob => {
    if (!blob) return {};
    const data = JSON.parse(await blob.text()) as {
      schemaVersion?: number;
      complete?: boolean;
      expectedActors?: number;
      engine?: string;
      actors?: Record<string, DesignedActor>;
    };
    if (data.schemaVersion !== 1 || data.engine !== "qwen_voice_design" || !data.actors)
      throw new Error("Generated actor catalog is invalid");
    performanceExpected = Number.isInteger(data.expectedActors) && Number(data.expectedActors) > 0
      ? Number(data.expectedActors) : 29;
    const actorCount = Object.keys(data.actors).length;
    if (actorCount > performanceExpected || (data.complete === true && actorCount !== performanceExpected))
      throw new Error("Generated actor performances are incomplete");
    const hashes = new Set<string>();
    for (const [actorId, actor] of Object.entries(data.actors)) {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(actorId) || !actor.label || actor.label.length > 120 ||
          !actor.description || actor.description.length > 2000 ||
          !/^[a-f0-9]{64}$/.test(actor.designSha256) ||
          Object.keys(actor.performances).length !== Object.keys(PERFORMANCE_PRESETS).length ||
          actor.base.sha256 !== actor.performances["Studio neutral"]?.sha256 ||
          actor.base.url !== actor.performances["Studio neutral"]?.url)
        throw new Error("Invalid actor performance set");
      for (const [delivery, sample] of Object.entries(actor.performances)) {
        if (!Object.prototype.hasOwnProperty.call(PERFORMANCE_PRESETS, delivery) ||
            sample.delivery !== delivery || sample.engine !== "qwen_voice_design" ||
            sample.kind !== "synthesized" || sample.voice !== `designed-${actorId}` ||
            sample.url !== sample.url.trim() ||
            !new RegExp(`^/library/voice-samples/designed-actors/${actorId}/[a-z0-9-]+[.]wav$`).test(sample.url) ||
            !/^[a-f0-9]{64}$/.test(sample.sha256) || hashes.has(sample.sha256) ||
            typeof sample.text !== "string" || sample.text.length < 1 || sample.text.length > 500 ||
            typeof sample.instruction !== "string" || sample.instruction.length > 2000 ||
            !Number.isSafeInteger(sample.seed) || !Number.isSafeInteger(sample.bytes) ||
            sample.bytes < 44 || sample.bytes > 64 * 1024 * 1024 ||
            !Number.isFinite(sample.duration) || sample.duration < 2 || sample.duration > 30)
          throw new Error("Invalid generated actor sample");
        hashes.add(sample.sha256);
      }
      actor.base = actor.performances["Studio neutral"];
    }
    performanceCompleted = actorCount;
    performanceExpires = data.complete === true ? Infinity : Date.now() + 15000;
    return data.actors;
  }).catch(error => { performanceCatalog = undefined; throw error; }));
  return actors[id];
}

interface SampleReference extends VoiceSourceInfo { url: string; replacesSha256?: string; }
export interface VoiceEditorOptions {
  key: string;
  label: string;
  personaId?: string;
  sample?: SampleReference;
}
export interface VoiceSynthesisRequest {
  plugin?: string;
  regenerate?: boolean;
  engine: "kokoro_onnx" | "kokoro_dayour";
  personaId: string;
  text: string;
  delivery: VoiceSettings["delivery"];
  energy: number;
}
type Synthesizer = (request: VoiceSynthesisRequest) => Promise<{ blob: Blob; info: VoiceSourceInfo }>;
export let synthesize: Synthesizer = async request => {
  const response = await fetch("/api/voice-sample", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request),
  });
  if (!response.ok) throw new Error((await response.text()).slice(0, 300) || "Speech engine unavailable");
  const sample = JSON.parse(decodeURIComponent(response.headers.get("X-Voice-Sample") ?? "%7B%7D")) as { voice?: string; identityNote?: string };
  return { blob: await response.blob(), info: {
    label: request.personaId, kind: "synthesized", text: request.text, engine: request.engine,
    delivery: request.delivery, voice: sample.voice, identityNote: sample.identityNote,
  } };
};
export function setVoiceSynthesizer(next: Synthesizer): void { synthesize = next; }

interface Session {
  options: VoiceEditorOptions;
  settings: VoiceSettings;
  source?: VoiceAudio;
  sourceBlob?: Blob;
  sourceInfo?: VoiceSourceInfo;
  output?: VoiceAudio;
  originalMeasurement?: BandMeasurement;
  measurement?: BandMeasurement;
  saved: SavedVoice[];
  selectedId: string;
  message: string;
  busy: boolean;
  creatingPresets?: boolean;
  actor?: DesignedActor;
  performance?: string;
  loadingPerformance?: boolean;
  version: number;
  sourceVersion: number;
  loaded?: Promise<void>;
  worker?: Worker;
  cancelRender?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  listeners: Set<() => void>;
}
const sessions = new Map<string, Session>();
const views = new Set<{ root: HTMLElement; dispose: () => void }>();
let samples: Promise<Record<string, SampleReference>> | undefined;
async function personaSample(id: string): Promise<SampleReference | undefined> {
  const catalog = await (samples ??= fetch("/library/persona-samples/manifest.json").then(async response => {
    if (!response.ok) throw new Error("Persona sample catalog unavailable; import or record a sample");
    return await response.json() as Record<string, SampleReference>;
  }).catch(error => { samples = undefined; throw error; }));
  const sample = catalog[id];
  if (sample && (sample.url !== "/library/persona-samples/" + id + ".wav" || sample.kind !== "synthesized" || !sample.sha256))
    throw new Error("Voice sample identity mismatch for " + id);
  return sample;
}

function sessionFor(options: VoiceEditorOptions): Session {
  let session = sessions.get(options.key);
  if (!session) {
    session = {
      options, settings: defaultVoiceSettings(), saved: [], selectedId: "", message: "Load a real audio sample to measure this voice.",
      busy: false, version: 0, sourceVersion: 0, listeners: new Set(),
    };
    sessions.set(options.key, session);
  }
  return session;
}
function notify(session: Session): void { for (const listener of session.listeners) listener(); }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function fail(session: Session, error: unknown, complete = false): void {
  session.message = message(error); if (complete) session.busy = false; notify(session);
}

async function replaceSource(session: Session, source: VoiceAudio, info: VoiceSourceInfo, settings?: VoiceSettings, selectedId = ""): Promise<void> {
  session.sourceVersion++;
  session.loadingPerformance = false;
  session.source = source; session.sourceInfo = info; session.sourceBlob = new Blob([wavBytes(source)], { type: "audio/wav" });
  session.performance = info.delivery && info.sha256 && session.actor?.performances[info.delivery]?.sha256 === info.sha256 ? info.delivery : undefined;
  const defaults = defaultVoiceSettings();
  if (["neutral", "happy", "tired", "energetic"].includes(info.delivery ?? "")) defaults.delivery = info.delivery as VoiceSettings["delivery"];
  session.originalMeasurement = measureVoice(source); session.settings = structuredClone(settings ?? defaults); session.selectedId = selectedId;
  await process(session);
}

async function installActorProfiles(session: Session, legacy?: SampleReference): Promise<number> {
  if (!session.actor) return 0;
  let rows = await listVoices(session.options.key), created = 0;
  for (const [name, sample] of Object.entries(session.actor.performances)) {
    const title = `${session.options.label} - ${name}`;
    if (rows.some(row => row.sourceInfo.sha256 === sample.sha256 && row.name === title)) continue;
    const audio = await loadVerifiedVoiceSample(sample.url, sample.sha256, sample.bytes);
    const blob = new Blob([wavBytes(audio)], { type: "audio/wav" });
    const preset = PERFORMANCE_PRESETS[name];
    const old = rows.find(row => row.id === `preset-v1:${session.options.key}:${preset}`);
    const unchanged = old && legacy?.sha256 && old.sourceInfo.sha256 === legacy.sha256 &&
      old.sourceInfo.kind === "synthesized" && old.sourceInfo.url === legacy.url &&
      old.sourceInfo.startSeconds === 0 && old.name === `${session.options.label} - ${preset}` &&
      [INITIAL_VOICE_PRESETS, VOICE_PRESETS].some(bank =>
        JSON.stringify(old.settings) === JSON.stringify(bank[preset]));
    if (unchanged) {
      await refreshVoiceSource(old, blob, { ...sample, startSeconds: 0 },
        { settings: defaultVoiceSettings(), name: title });
    } else {
      const id = `performance-v1:${session.options.key}:${name}`;
      if (rows.some(row => row.id === id)) continue;
      await saveVoice({ id, voiceKey: session.options.key, name: title, source: blob,
        sourceInfo: { ...sample, startSeconds: 0 }, settings: defaultVoiceSettings(), updatedAt: new Date().toISOString() });
      created++;
    }
    rows = await listVoices(session.options.key);
  }
  session.saved = rows;
  return created;
}

async function choosePerformance(session: Session, name: string): Promise<void> {
  const sample: PerformanceSample | undefined = session.actor?.performances[name];
  if (!sample || session.creatingPresets) return;
  const request = ++session.sourceVersion;
  clearTimeout(session.timer); session.version++; session.cancelRender?.();
  session.loadingPerformance = true; session.busy = true;
  session.message = `Loading generated ${name.toLowerCase()} performance...`; notify(session);
  try {
    const audio = await loadVerifiedVoiceSample(sample.url, sample.sha256, sample.bytes);
    if (request !== session.sourceVersion) return;
    await replaceSource(session, audio, { ...sample, startSeconds: 0 });
  } catch (error) {
    if (request === session.sourceVersion) { session.loadingPerformance = false; fail(session, error, true); }
  }
}

async function ensureLoaded(session: Session): Promise<void> {
  if (session.source) return;
  await (session.loaded ??= (async () => {
    const sourceVersion = session.sourceVersion;
    session.busy = true; session.message = "Loading recorded audio..."; notify(session);
    try {
      const stock = session.options.personaId ? await personaSample(session.options.personaId) : undefined;
      session.actor = session.options.personaId ? await designedActor(session.options.personaId) : undefined;
      const reference = session.actor?.base ?? (session.options.sample?.kind === "synthesized"
        ? session.options.sample : stock ?? session.options.sample);
      if (!reference) throw new Error("No recorded sample for this voice; record, import, or synthesize one.");
      const source = session.actor
        ? await loadVerifiedVoiceSample(session.actor.base.url, session.actor.base.sha256, session.actor.base.bytes)
        : await loadVoiceExcerpt(reference.url, 0, 15, reference.sha256);
      if (sourceVersion !== session.sourceVersion) return;
      if (session.actor) await installActorProfiles(session, stock);
      if ("replacesSha256" in reference && reference.replacesSha256) {
        const rows = await listVoices(session.options.key);
        for (const [presetName, settings] of Object.entries(VOICE_PRESETS)) {
          const row = rows.find(item => item.id === `preset-v1:${session.options.key}:${presetName}`);
          if (row?.sourceInfo.kind !== "synthesized" || row.sourceInfo.sha256 !== reference.replacesSha256 ||
              row.sourceInfo.url !== reference.url || row.sourceInfo.startSeconds !== 0 ||
              row.name !== `${session.options.label} - ${presetName}` ||
              (JSON.stringify(row.settings) !== JSON.stringify(settings) &&
               JSON.stringify(row.settings) !== JSON.stringify(INITIAL_VOICE_PRESETS[presetName]))) continue;
          await refreshVoiceSource(row, new Blob([wavBytes(source)], { type: "audio/wav" }),
            { ...reference, startSeconds: 0 });
        }
        session.saved = await listVoices(session.options.key); notify(session);
      }
      if (sourceVersion !== session.sourceVersion) return;
      await replaceSource(session, source, { ...reference, startSeconds: 0 });
    } catch (error) { session.loaded = undefined; if (sourceVersion === session.sourceVersion) fail(session, error, true); }
  })());
}

async function process(session: Session): Promise<void> {
  if (!session.source) return;
  const version = ++session.version;
  session.cancelRender?.();
  session.busy = true; session.message = "Rendering your voice variation..."; notify(session);
  const source = session.source;
  const settings = structuredClone(session.settings);
  const worker = new Worker(new URL("./voice-worker.ts", import.meta.url), { type: "module" });
  session.worker = worker;
  const result = new Promise<VoiceAudio>((resolve, reject) => {
    session.cancelRender = () => { worker.terminate(); reject(new DOMException("Superseded voice render", "AbortError")); };
    worker.onmessage = event => {
      worker.terminate();
      if (event.data.error) reject(new Error(event.data.error));
      else resolve(event.data.audio as VoiceAudio);
    };
    worker.onerror = event => { worker.terminate(); reject(new Error(event.message || "Voice processing failed")); };
  });
  worker.postMessage({ audio: source, settings });
  try {
    const prosody = await result;
    if (version !== session.version) return;
    session.cancelRender = undefined;
    const output = await equalizeVoice(prosody, settings);
    if (version !== session.version) return;
    session.output = output; session.measurement = measureVoice(output); session.busy = false;
    const duration = output.channels[0].length / output.sampleRate;
    const expected = performanceGenerationExpected();
    const generated = performanceGenerationProgress();
    session.message = `${duration.toFixed(1)}s measured audio. ${session.performance
      ? `${session.performance}: generated acting; EQ controls edit this performance.`
      : !session.actor && expected > 0 && generated < expected
      ? `Stock reference: ${generated}/${expected} designed actor sets are verified.`
      : session.sourceInfo?.identityNote ?? "EQ recipes reshape this recording; they do not synthesize acting."}`;
    notify(session);
  } catch (error) { if (version === session.version) { session.cancelRender = undefined; fail(session, error, true); } }
}

function schedule(session: Session): void {
  clearTimeout(session.timer);
  // Invalidate a render immediately; it must never publish controls that are already stale.
  session.version++; session.cancelRender?.();
  session.busy = true; session.message = "Rendering your voice variation..."; notify(session);
  session.timer = setTimeout(() => { void process(session); }, 140);
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const result = document.createElement(tag); result.className = className; result.textContent = text; return result;
}
function action(text: string, run: () => void | Promise<void>): HTMLButtonElement {
  const button = node("button", "", text); button.type = "button";
  button.addEventListener("click", event => { event.stopPropagation(); void run(); });
  return button;
}

function draw(canvas: HTMLCanvasElement & { frame?: number }, session: Session, camera?: ReturnType<typeof tileCamera>, audio?: HTMLAudioElement, original = false): void {
  const ctx = canvas.getContext("2d"); if (!ctx) return;
  const measurement = original ? session.originalMeasurement : session.measurement;
  if (camera && audio) {
    if (canvas.frame) cancelAnimationFrame(canvas.frame);
    if (!canvas.isConnected) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.round(canvas.clientWidth * ratio), height = Math.round(canvas.clientHeight * ratio);
    if (!width || !height) return;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    ctx.clearRect(0, 0, width, height);
    if (!measurement) return;
    const project = camera.projection(width, height);
    const { levels, columns } = measurement;
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    const progress = duration ? Math.min(1, audio.currentTime / duration) : 0;
    const bin = Math.min(columns - 1, Math.floor(progress * columns));
    const colors = ["#62acff", "#ab93ff", "#6ee2f2", "#3ef7a4", "#f6df83", "#ff9c65", "#f887fc", "#67e3d8"];
    ctx.lineWidth = ratio;
    ctx.beginPath();
    for (const t of [0, 1]) for (const f of [0, 1]) for (const z of [0, 1]) {
      const [x, y] = project(t, f, z);
      for (const end of [!t && project(1, f, z), !f && project(t, 1, z), !z && project(t, f, 1)]) {
        if (end) { ctx.moveTo(x, y); ctx.lineTo(end[0], end[1]); }
      }
    }
    ctx.strokeStyle = "#85d6ff80"; ctx.stroke();
    ctx.beginPath();
    for (const [f, z] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
      const [x, y] = project(progress, f, z);
      ctx.lineTo(x, y);
    }
    ctx.closePath(); ctx.fillStyle = "#3fffd528"; ctx.fill();
    ctx.strokeStyle = "#64ffda"; ctx.lineWidth = 1.5 * ratio; ctx.stroke();
    // X is time, depth is the EQ band, height is measured power in dBFS.
    // Compare like fractions of the source and edited clips after a speed change.
    const readouts = canvas.parentElement?.querySelectorAll<HTMLElement>(".ve-level");
    for (let band = 7; band >= 0; band--) {
      const f = band / 7;
      if (VOICE_BANDS[band] >= (session.source?.sampleRate ?? 0) / 2) continue;
      ctx.beginPath();
      for (let col = 0; col < columns; col++) {
        const db = levels[col * 8 + band];
        const [x, y] = project((col + .5) / columns, f, Math.max(0, Math.min(1, (db + 80) / 80)));
        ctx.lineTo(x, y);
        ctx.fillStyle = colors[band];
        ctx.fillRect(x - 1.6*ratio, y - 1.6*ratio, 3.2*ratio, 3.2*ratio);
      }
      ctx.strokeStyle = colors[band] + "77"; ctx.lineWidth = ratio; ctx.stroke();
      const db = levels[bin * 8 + band];
      const [x, y] = project(progress, f, Math.max(0, Math.min(1, (db + 80) / 80)));
      const source = session.originalMeasurement;
      if (!original && source) {
        const old = source.levels[Math.min(source.columns - 1, Math.floor(progress * source.columns)) * 8 + band];
        const [ox, oy] = project(progress, f, Math.max(0, Math.min(1, (old + 80) / 80)));
        ctx.beginPath(); ctx.moveTo(ox, oy); ctx.lineTo(x, y);
        ctx.strokeStyle = "#ebfaffce"; ctx.setLineDash([3*ratio, 2*ratio]); ctx.stroke(); ctx.setLineDash([]);
        ctx.strokeRect(ox - 3*ratio, oy - 3*ratio, 6*ratio, 6*ratio);
      }
      ctx.beginPath(); ctx.arc(x, y, 4.5*ratio, 0, Math.PI * 2);
      ctx.fillStyle = colors[band]; ctx.fill(); ctx.strokeStyle = "#fff"; ctx.stroke();
      const readout = readouts?.[band];
      if (readout) {
        readout.style.color = colors[band];
        const level = db < -80 ? "< −80 dB" : db.toFixed(1) + " dB";
        if (readout.textContent !== level) readout.textContent = level;
      }
    }
    canvas.dataset.slice = String(bin);
    const words = camera.bar.querySelector<HTMLButtonElement>("[data-eq-words]");
    if (words) {
      const script = session.sourceInfo?.text?.trim().split(/\s+/).filter(Boolean) ?? [];
      words.disabled = !script.length;
      const word = script[Math.min(script.length - 1, Math.floor(progress * script.length))];
      if (word && words.getAttribute("aria-pressed") === "true") {
        const [x] = project(progress, .5, .5);
        ctx.save();
        ctx.font = "900 " + Math.min(34 * ratio, height * .085) + "px Segoe UI, sans-serif";
        ctx.lineJoin = "round"; ctx.lineWidth = 5 * ratio; ctx.textAlign = "center";
        ctx.strokeStyle = "#041720"; ctx.fillStyle = "#60ffaf";
        const cx = Math.max(.21 * width, Math.min(x, .79 * width));
        ctx.strokeText(word, cx, height * .205, width * .4);
        ctx.fillText(word, cx, height * .205, width * .4);
        ctx.restore();
      }
    }
    const stamp = canvas.parentElement?.querySelector<HTMLElement>(".ve-slice");
    if (stamp) stamp.textContent = audio.currentTime.toFixed(2) + " s · Slice " + (bin + 1) + " / " + columns;
    if (!audio.paused && !audio.ended) canvas.frame = requestAnimationFrame(draw.bind(null, canvas, session, camera, audio, original));
    return;
  }
  const style = getComputedStyle(canvas);
  const color = (name: string) => style.getPropertyValue(name).trim();
  canvas.width = 480; canvas.height = 132;
  ctx.fillStyle = color("--cp-surface-soft"); ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (!measurement) {
    ctx.fillStyle = color("--cp-text-muted"); ctx.font = '14px "Segoe UI"';
    ctx.fillText("No audio measured", 16, 62); return;
  }
  for (let col = 0; col < measurement.columns; col++) for (let band = 0; band < 8; band++) {
    const db = measurement.levels[col * 8 + band];
    ctx.globalAlpha = Math.max(0.05, Math.min(0.6, (db + 80) / 65));
    ctx.fillStyle = color("--cp-accent");
    const x = 20 + band * 58 + col * 40 / measurement.columns;
    const y = 100 - Math.max(0, Math.min(1, (db + 80) / 80)) * 86;
    ctx.fillRect(x, y, 2, 2);
  }
  ctx.globalAlpha = 1; ctx.fillStyle = color("--cp-text-muted"); ctx.font = '10px "Segoe UI"';
  ctx.fillText("0 dBFS", 2, 12); ctx.fillText("-80", 2, 105);
  ctx.fillText("80Hz", 24, 125); ctx.fillText("frequency", 202, 125); ctx.fillText("5kHz", 428, 125);
  const trace = (average: number[], ink: string, dashed: boolean) => {
    ctx.strokeStyle = ink; ctx.lineWidth = 2; ctx.setLineDash(dashed ? [4, 4] : []);
    ctx.beginPath();
    average.forEach((db, i) => {
      const x = 40 + i * 58, y = 100 - Math.max(0, Math.min(1, (db + 80) / 80)) * 86;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke(); ctx.setLineDash([]);
  };
  if (session.originalMeasurement) trace(session.originalMeasurement.average, color("--cp-link"), true);
  trace(measurement.average, color("--cp-accent"), false);
  canvas.setAttribute("aria-label", `${session.options.label} measured eight-band frequency spectrum; edited RMS ${measurement.average.map(db => db.toFixed(1)).join(", ")} dBFS. Dashed line: source; solid: edited; dots: time-sliced band RMS.`);
}

let nextViewId = 0;
function buildEditor(session: Session, expanded: boolean): HTMLElement {
  const root = node("section", `voice-editor${expanded ? " voice-editor-expanded" : ""}`);
  root.setAttribute("aria-label", `${session.options.label} voice equalizer`);
  root.dataset.profileKey = session.options.key;
  const heading = node("div", "ve-heading");
  heading.append(node("strong", "", expanded ? "3D BitCube EQ" : "Flat bitcube EQ"), node("span", "ve-source-kind", "No sample"));
  const canvas: HTMLCanvasElement & { frame?: number } = node("canvas", "ve-spectrum");
  canvas.setAttribute("role", "img");
  const bands = node("div", "ve-bands");
  const bandNames = ["Sub", "Bass", "Warmth", "Body", "Tone", "Clarity", "Presence", "Air"];
  const controls: { input: HTMLInputElement; output: HTMLOutputElement; value: () => number; label: (n: number) => string }[] = [];
  for (const [index, frequency] of VOICE_BANDS.entries()) {
    const label = node("label", "ve-band");
    label.append(node("span", "", frequency >= 1000 ? `${frequency / 1000}k` : String(frequency)));
    const input = node("input"); input.type = "range"; input.min = String(-EQ_GAIN_LIMIT); input.max = String(EQ_GAIN_LIMIT); input.step = "0.5";
    input.setAttribute("aria-label", `${session.options.label} ${frequency} Hz gain`);
    const output = node("output", "", "0");
    input.addEventListener("input", () => { session.settings.bands[index] = Number(input.value); schedule(session); });
    label.append(input, output, node("span", "", bandNames[index])); bands.append(label);
    controls.push({ input, output, value: () => session.settings.bands[index], label: n => `${n > 0 ? "+" : ""}${n.toFixed(1)}` });
  }
  bands.setAttribute("aria-label", "Eight equalizer gains, minus 24 to plus 24 dB");
  const knobs = node("div", "ve-knobs");
  for (const [key, title, min, max, step, format] of [
    ["speed", "Speed", 0.5, 2, 0.01, (n: number) => `${n.toFixed(2)}x`],
    ["energy", "Energy", -1, 1, 0.01, (n: number) => n === 0 ? "Neutral" : `${n > 0 ? "+" : ""}${Math.round(n * 100)}%`],
    ["pitch", "Pitch", -PITCH_LIMIT, PITCH_LIMIT, 0.01, (n: number) => `${n > 0 ? "+" : ""}${n.toFixed(2)} st`],
    ["tone", "Tone", -12, 12, 0.01, (n: number) => `${n > 0 ? "+" : ""}${n.toFixed(2)} st`],
  ] as const) {
    const label = node("label", "ve-knob");
    const dial = node("span", "ve-dial");
    const indicator = node("span", "ve-dial-indicator"); dial.append(indicator);
    const input = node("input"); input.type = "range"; input.min = String(min); input.max = String(max); input.step = String(step);
    input.setAttribute("aria-label", `${session.options.label} ${title}`);
    input.title = "Drag vertically: 0.01 per pixel. Hold Shift for 0.10 steps.";
    input.addEventListener("input", () => { session.settings[key] = Number(input.value); schedule(session); });
    let drag: { y: number; value: number; pointerId: number } | undefined;
    input.addEventListener("pointerdown", event => {
      if (input.disabled || event.button !== 0) return;
      event.preventDefault(); input.focus(); input.setPointerCapture(event.pointerId);
      drag = { y: event.clientY, value: session.settings[key], pointerId: event.pointerId };
    });
    input.addEventListener("pointermove", event => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      const value = Number(Math.max(min, Math.min(max, Math.round((drag.value + (drag.y - event.clientY) * step * (event.shiftKey ? 10 : 1)) / step) * step)).toFixed(2));
      session.settings[key] = Number((Math.round(value / step) * step).toFixed(2)); schedule(session);
    });
    const endDrag = () => { drag = undefined; };
    input.addEventListener("pointerup", endDrag); input.addEventListener("pointercancel", endDrag);
    dial.append(input);
    const output = node("output");
    label.append(node("span", "", title), dial, output); knobs.append(label);
    controls.push({ input, output, value: () => session.settings[key], label: format });
    if (expanded) {
      const numeric = node("input", "ve-control-value");
      numeric.type = "number"; numeric.min = String(min); numeric.max = String(max); numeric.step = String(step);
      numeric.setAttribute("aria-label", `${session.options.label} ${title} value`);
      numeric.addEventListener("change", () => {
        const value = numeric.valueAsNumber;
        if (!Number.isFinite(value) || value < min || value > max) { numeric.value = String(session.settings[key]); return; }
        session.settings[key] = value; schedule(session);
      });
      label.append(numeric);
      const syncNumeric = () => { numeric.value = String(session.settings[key]); numeric.disabled = !session.source || Boolean(session.creatingPresets); };
      session.listeners.add(syncNumeric); syncNumeric();
      root.addEventListener("ve-dispose", () => session.listeners.delete(syncNumeric), { once: true });
    }
    const update = () => { indicator.style.transform = `rotate(${-135 + (session.settings[key] - min) / (max - min) * 270}deg)`; };
    session.listeners.add(update);
    root.addEventListener("ve-dispose", () => session.listeners.delete(update), { once: true });
  }
  const clipId = `voice-edit-${++nextViewId}`;
  const transport = renderTransport(clipId, undefined, undefined, {
    reportUserPlay: false, label: `${session.options.label} voice variation`, queue: "editor",
    profile: { id: session.options.key, name: session.options.personaId ?? session.options.label },
  });
  const audio = transport.querySelector("audio")!;
  const sourceKind = heading.querySelector<HTMLElement>(".ve-source-kind")!;
  const status = node("p", "ve-status"); status.setAttribute("role", "status");
  const buttons = node("div", "ve-actions");
  let original = false, auditionVersion = session.version, audioUrl = "", installed: VoiceAudio | undefined, loaded: (() => void) | undefined;
  let installedSourceVersion = -1;
  const audition = action("Original", () => { original = !original; installed = undefined; update(); });
  audition.setAttribute("aria-pressed", "false");
  const reset = action("Reset", () => { session.settings = defaultVoiceSettings(); schedule(session); });
  buttons.append(audition, reset);
  if (!expanded) {
    const open = action("Open studio", () => openEditor(session));
    open.dataset.voiceOpen = "";
    buttons.append(open);
  }
  const presets = node("select"); presets.setAttribute("aria-label", `${session.options.label} voice shaping preset`);
  presets.append(new Option("8 actor presets", ""), ...Object.keys(VOICE_PRESETS).map(name => new Option(name, name)));
  presets.addEventListener("change", () => {
    if (session.actor) { void choosePerformance(session, presets.value); return; }
    if (!VOICE_PRESETS[presets.value]) return;
    session.settings = structuredClone(VOICE_PRESETS[presets.value]); session.selectedId = "";
    schedule(session); presets.value = "";
  });
  buttons.append(presets);
  const lifetime = new AbortController();
  const camera = expanded ? tileCamera(canvas, () => draw(canvas, session, camera, audio, original), lifetime.signal) : undefined;
  if (camera) {
    camera.bar.lastElementChild?.remove();
    const words = action("Words", () => {
      words.setAttribute("aria-pressed", String(words.getAttribute("aria-pressed") !== "true"));
      draw(canvas, session, camera, audio, original);
    });
    words.dataset.eqWords = "";
    words.title = "Show script words with estimated timing";
    words.setAttribute("aria-pressed", "true");
    camera.bar.append(words);
    heading.insertBefore(camera.bar, sourceKind);
    const stage = node("div", "ve-cube-stage");
    const stamp = node("span", "ve-slice");
    for (const band of bands.children) band.append(node("span", "ve-level", "—"));
    canvas.setAttribute("aria-label", "Voice EQ cube. Time, eight frequency bands and measured dBFS. Squares show the source, circles show playback.");
    stage.append(canvas, stamp, node("span", "ve-cube-key", "□ Source   ● Playing · dBFS"), bands, knobs);
    root.append(heading, stage, transport, buttons, status);
    for (const event of ["play", "pause", "seeking", "seeked", "loadedmetadata", "ended"]) {
      audio.addEventListener(event, () => draw(canvas, session, camera, audio, original), { signal: lifetime.signal });
    }
    const resize = new ResizeObserver(() => draw(canvas, session, camera, audio, original));
    resize.observe(canvas);
    root.addEventListener("ve-dispose", () => { lifetime.abort(); resize.disconnect(); if (canvas.frame) cancelAnimationFrame(canvas.frame); }, { once: true });
  } else root.append(heading, canvas, bands, knobs, transport, buttons, status);

  function update(): void {
    if (auditionVersion !== session.version) { original = false; auditionVersion = session.version; }
    const hasAudio = Boolean(session.source);
    for (const [i, control] of controls.entries()) {
      control.input.value = String(control.value()); control.output.value = control.label(control.value());
      control.input.disabled = !hasAudio || Boolean(session.creatingPresets) || Boolean(session.loadingPerformance) || (i < 8 && VOICE_BANDS[i] >= (session.source?.sampleRate ?? 0) / 2);
      if (hasAudio && i < 8 && control.input.disabled) {
        control.output.value = "N/A"; control.input.title = "Above this recording's Nyquist frequency";
      }
    }
    audition.disabled = !hasAudio || Boolean(session.loadingPerformance);
    reset.disabled = !hasAudio || Boolean(session.creatingPresets) || Boolean(session.loadingPerformance);
    presets.disabled = !hasAudio || Boolean(session.creatingPresets);
    const names = Object.keys(session.actor?.performances ?? VOICE_PRESETS);
    const mode = session.actor ? "acting" : "eq";
    if (presets.dataset.mode !== mode) {
      presets.dataset.mode = mode;
      presets.setAttribute("aria-label", `${session.options.label} ${session.actor ? "acted delivery" : "voice shaping preset"}`);
      presets.replaceChildren(new Option(session.actor ? "8 acted deliveries" : "8 actor presets", ""),
        ...names.map(name => new Option(name, name)));
    }
    if (session.actor && !session.loadingPerformance) presets.value = session.performance ?? "";
    transport.querySelector<HTMLButtonElement>("button")!.disabled = !hasAudio || (session.busy && !original);
    audition.textContent = original ? "Return to edited" : "Compare original"; audition.setAttribute("aria-pressed", String(original));
    sourceKind.textContent = session.sourceInfo ? `${session.sourceInfo.engine ?? session.sourceInfo.kind} · ${session.busy ? "Rendering" : original ? "Original" : "Edited"}` : "No sample";
    status.textContent = session.message;
    voiceGains.set(session.options.key, session.settings.bands);
    root.dataset.busy = String(session.busy);
    root.dataset.sourceEngine = session.sourceInfo?.engine ?? "";
    root.dataset.performance = session.performance ?? "";
    if (session.sourceInfo) root.dispatchEvent(new CustomEvent("voice-source", { bubbles: true, detail: session.sourceInfo }));
    draw(canvas, session, camera, audio, original);
    const selected = original ? session.source : session.output;
    audio.dataset.clipTitle = `${session.options.label} ${original ? "source sample" : "voice variation"}`;
    if (selected && selected !== installed && (!session.busy || original)) {
      const playing = !audio.paused;
      const oldDuration = audio.duration;
      const fraction = installedSourceVersion === session.sourceVersion && oldDuration > 0 ? audio.currentTime / oldDuration : 0;
      audio.pause();
      if (audioUrl) URL.revokeObjectURL(audioUrl);
      audioUrl = URL.createObjectURL(new Blob([wavBytes(selected)], { type: "audio/wav" }));
      audio.dataset.speechText = session.sourceInfo?.text ?? "";
      Object.assign(audio, { voiceBands: original ? session.originalMeasurement : session.measurement });
      installed = selected; installedSourceVersion = session.sourceVersion; audio.src = audioUrl; registerPlayer(clipId, audio);
      transport.dataset.missing = "0";
      const seconds = selected.channels[0].length / selected.sampleRate;
      transport.querySelector<HTMLElement>(".transport-time")!.textContent = `0:00 / ${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
      transport.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input,button").forEach(n => { n.disabled = false; });
      if (loaded) audio.removeEventListener("loadedmetadata", loaded);
      loaded = () => {
        audio.currentTime = Math.max(0, Math.min(audio.duration, fraction * audio.duration));
        if (playing) void playClip(clipId, "user");
      };
      audio.addEventListener("loadedmetadata", loaded, { once: true });
      audio.load();
    }
  }
  const observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); update(); void ensureLoaded(session); }
  });
  observer.observe(root); session.listeners.add(update); update();
  const view = { root, dispose: () => {
    observer.disconnect(); session.listeners.delete(update); root.dispatchEvent(new Event("ve-dispose"));
    pauseClip(clipId); if (audioUrl) URL.revokeObjectURL(audioUrl); views.delete(view);
    if (!session.listeners.size) { clearTimeout(session.timer); session.version++; session.cancelRender?.(); }
  } };
  views.add(view);
  return root;
}

export function renderVoiceEditor(options: VoiceEditorOptions): HTMLElement { return buildEditor(sessionFor(options), false); }

export function releaseDetachedVoiceEditors(): void {
  for (const view of [...views]) if (!view.root.isConnected) view.dispose();
}

function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob), link = node("a"); link.href = url; link.download = filename;
  link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function openEditor(session: Session): void {
  const dialog = node("dialog", "ve-dialog");
  const title = node("h2", "", `${session.options.label} voice studio`);
  const close = action("Close", () => dialog.close());
  const header = node("div", "ve-dialog-heading"); header.append(title, close);
  const editor = buildEditor(session, true);
  const description = node("p", "ve-help", session.actor
    ? `${session.actor.description} Choose a separately generated acted delivery. The EQ, speed, pitch, tone, and energy controls edit that verified performance. Saves stay on this device.`
    : "Eight broad EQ bands, ±24 dB. Pitch shifts up/down two octaves while Tone shifts the vocal-tract envelope independently. Speed changes duration; Energy shapes volume and compression. These effects reshape recorded audio, not accent or emotional acting. Saves stay on this device.");
  const saved = node("select"); saved.setAttribute("aria-label", "Saved voice variation");
  const name = node("input"); name.type = "text"; name.maxLength = 80; name.placeholder = "Variation name"; name.setAttribute("aria-label", "Variation name");
  name.value = session.saved.find(row => row.id === session.selectedId)?.name ?? "";
  const saving = node("div", "ve-save");
  const save = async (asNew: boolean) => {
    try {
      if (!session.sourceBlob || session.busy || !session.output) throw new Error("Wait for a recorded sample and completed render before saving");
      if (!name.value.trim()) throw new Error("Name your voice variation");
      const id = !asNew && session.selectedId ? session.selectedId : crypto.randomUUID();
      await saveVoice({ id, voiceKey: session.options.key, name: name.value.trim(), settings: structuredClone(session.settings),
        source: session.sourceBlob, sourceInfo: session.sourceInfo!, updatedAt: new Date().toISOString() });
      session.saved = await listVoices(session.options.key); session.selectedId = id;
      session.message = `Saved "${name.value.trim()}" on this device.`; notify(session);
    } catch (error) { fail(session, error); }
  };
  const saveChanges = action("Save changes", () => save(false));
  const saveNew = action("Save as new", () => save(true));
  const createPresets = action(session.actor ? "Save 8 acted performances" : "Create 8 preset profiles", async () => {
    if (session.actor) {
      if (session.creatingPresets) return;
      session.creatingPresets = true; notify(session);
      try {
        const count = await installActorProfiles(session);
        session.message = `${count} new profiles saved; eight verified acted deliveries are available. Custom edits were preserved.`;
      } catch (error) { fail(session, error); }
      finally { session.creatingPresets = false; notify(session); }
      return;
    }
    if (session.creatingPresets || session.busy || !session.sourceBlob || !session.sourceInfo) return;
    const sourceVersion = session.sourceVersion, sourceBlob = session.sourceBlob, sourceInfo = { ...session.sourceInfo };
    const settings = structuredClone(session.settings), selectedId = session.selectedId;
    session.creatingPresets = true; notify(session);
    let created = 0, error: unknown;
    try {
      const existing = new Set((await listVoices(session.options.key)).map(row => row.id));
      for (const [presetName, presetSettings] of Object.entries(VOICE_PRESETS)) {
        const id = `preset-v1:${session.options.key}:${presetName}`;
        if (existing.has(id)) continue;
        if (sourceVersion !== session.sourceVersion) throw new Error("Source changed; preset generation stopped.");
        session.settings = structuredClone(presetSettings);
        const previousOutput = session.output;
        await process(session);
        if (sourceVersion !== session.sourceVersion || !session.output || session.output === previousOutput || session.busy) {
          throw new Error(session.message || "Preset render failed.");
        }
        await saveVoice({ id, voiceKey: session.options.key, name: `${session.options.label} - ${presetName}`,
          settings: structuredClone(presetSettings), source: sourceBlob, sourceInfo, updatedAt: new Date().toISOString() });
        created++;
      }
      session.saved = await listVoices(session.options.key);
    } catch (failure) { error = failure; }
    finally {
      session.creatingPresets = false;
      if (sourceVersion === session.sourceVersion) {
        session.settings = settings; session.selectedId = selectedId; await process(session);
      }
      session.message = error ? message(error) : `${created} new profiles rendered and saved; 8 actor presets available on this device. Existing edits were preserved.`;
      notify(session);
    }
  });
  const remove = action("Delete variation", async () => {
    if (!session.selectedId) return;
    if (!window.confirm(`Delete "${saved.selectedOptions[0]?.textContent}"? The original sample is kept.`)) return;
    try {
      await deleteVoice(session.selectedId); session.selectedId = "";
      session.saved = await listVoices(session.options.key); session.message = "Saved variation deleted."; notify(session);
    } catch (error) { fail(session, error); }
  });
  const exportAudio = action("Export WAV", () => {
    if (!session.output || session.busy) return;
    const safeName = (name.value.trim() || session.options.label).replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 80);
    download(new Blob([wavBytes(session.output)], { type: "audio/wav" }), `${safeName}.wav`);
  });
  const exportSettings = action("Export settings", () => {
    const safeName = (name.value.trim() || session.options.label).replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 80);
    download(new Blob([JSON.stringify({ schemaVersion: 1, name: name.value.trim(), source: session.sourceInfo,
      settings: session.settings, bandFrequenciesHz: VOICE_BANDS,
      processing: "eight-band EQ, phase-vocoder speed/pitch, cepstral formant/tone shaping, energy dynamics" }, null, 2)], { type: "application/json" }), `${safeName}.voice.json`);
  });
  saving.append(saved, name, saveChanges, saveNew, createPresets, remove, exportAudio, exportSettings);
  const refreshSaved = () => {
    saved.replaceChildren(new Option("Choose a saved variation", ""), ...session.saved.map(row => new Option(row.name, row.id)));
    saved.value = session.selectedId;
    const generating = session.busy || Boolean(session.creatingPresets);
    saved.disabled = Boolean(session.creatingPresets);
    saveChanges.disabled = !session.selectedId || generating || !session.source;
    saveNew.disabled = generating || !session.source; remove.disabled = !session.selectedId || generating;
    createPresets.disabled = generating || !session.source;
    exportAudio.disabled = session.busy || !session.output;
  };
  session.listeners.add(refreshSaved); refreshSaved();
  void listVoices(session.options.key).then(rows => { session.saved = rows; refreshSaved(); }).catch(error => fail(session, error));
  saved.addEventListener("change", async () => {
    const row = session.saved.find(item => item.id === saved.value); if (!row) return;
    try {
      const version = ++session.sourceVersion;
      const audio = await decodeVoice(row.source); if (version !== session.sourceVersion) return;
        name.value = row.name; delivery.value = row.settings.delivery; text.value = row.sourceInfo.text ?? text.value;
      await replaceSource(session, audio, row.sourceInfo, row.settings, row.id);
    } catch (error) { fail(session, error); }
  });
  const source = node("fieldset", "ve-source");
  source.append(node("legend", "", "Recorded sample"));
  const input = node("input"); input.type = "file"; input.accept = "audio/*"; input.setAttribute("aria-label", "Import voice audio");
  input.addEventListener("change", async () => {
    const file = input.files?.[0]; if (!file) return;
    try {
      const version = ++session.sourceVersion; const audio = await decodeVoice(file);
      if (version === session.sourceVersion) await replaceSource(session, audio, { label: file.name, kind: "imported" });
    }
    catch (error) { fail(session, error); }
    input.value = "";
  });
  let recorder: MediaRecorder | undefined, stream: MediaStream | undefined, recordingTimer: ReturnType<typeof setTimeout> | undefined;
  let recording = false;
  const record = action("Record microphone", async () => {
    if (recording) { if (recorder?.state === "recording") recorder.stop(); return; }
    record.disabled = true;
    try {
      const sourceVersion = ++session.sourceVersion;
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      if (!dialog.open) { stream.getTracks().forEach(track => track.stop()); return; }
      recorder = new MediaRecorder(stream); const chunks: Blob[] = []; recording = true;
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.onstop = () => {
        const blob = new Blob(chunks, { type: recorder?.mimeType || "audio/webm" });
        stream?.getTracks().forEach(track => track.stop()); recording = false; clearTimeout(recordingTimer);
        record.textContent = "Record microphone";
        if (!dialog.open || sourceVersion !== session.sourceVersion) return;
        void decodeVoice(blob).then(audio => {
          if (dialog.open && sourceVersion === session.sourceVersion) {
            return replaceSource(session, audio, { label: "Microphone recording", kind: "recorded" });
          }
        }).catch(error => { if (sourceVersion === session.sourceVersion) fail(session, error); });
      };
      recorder.onerror = () => {
        stream?.getTracks().forEach(track => track.stop()); recording = false; clearTimeout(recordingTimer);
        record.textContent = "Record microphone"; fail(session, new Error("Microphone recording failed"));
      };
      recorder.start(); record.textContent = "Stop recording"; session.message = `Recording microphone (up to ${SAMPLE_SECONDS}s)...`; notify(session);
      recordingTimer = setTimeout(() => { if (recorder?.state === "recording") recorder.stop(); }, SAMPLE_SECONDS * 1000);
    } catch (error) { stream?.getTracks().forEach(track => track.stop()); fail(session, error); }
    finally { record.disabled = false; }
  });
  const detail = node("p", "ve-help");
  const sourceDetail = () => {
    const info = session.sourceInfo;
    detail.textContent = info ? `${info.kind}: ${info.label}${info.engine ? ` · ${info.engine}` : ""}${info.voice ? ` · ${info.voice}` : ""}. ${session.source ? (session.source.channels[0].length / session.source.sampleRate).toFixed(1) : "0"}s excerpt. ${info.delivery ? `Delivery: ${info.delivery}. ` : ""}${info.instruction ?? info.identityNote ?? (info.kind === "reconstructed" ? "This source is an approximate reconstruction, not the original voice waveform." : "")}` : "No sample loaded.";
  };
  session.listeners.add(sourceDetail); sourceDetail();
  const shipped = action(session.actor ? "Load designed actor sample" : "Load shipped sample", async () => {
    try {
      const version = ++session.sourceVersion;
      if (session.options.personaId) {
        const actor = await designedActor(session.options.personaId);
        if (version !== session.sourceVersion || !dialog.open) return;
        if (actor) {
          session.actor = actor;
          await installActorProfiles(session, await personaSample(session.options.personaId));
          if (version !== session.sourceVersion || !dialog.open) return;
          await choosePerformance(session, "Studio neutral");
          return;
        }
      }
      const reference = session.options.sample?.kind === "synthesized" ? session.options.sample
        : (session.options.personaId ? await personaSample(session.options.personaId) : undefined) ?? session.options.sample;
      if (!reference) throw new Error("No shipped sample for this voice");
      const audio = await loadVoiceExcerpt(reference.url, 0, 15, reference.sha256);
      if (dialog.open && version === session.sourceVersion) await replaceSource(session, audio, { ...reference, startSeconds: 0 });
    } catch (error) { fail(session, error); }
  });
  source.append(input, record, shipped, detail, node("p", "ve-help", `Imports use the first ${SAMPLE_SECONDS}s. Microphone audio is saved only when you save a variation.`));
  const reference = session.options.sample;
  if (reference) {
    const start = node("input"); start.type = "number"; start.min = "0"; start.step = "0.1"; start.value = "0"; start.setAttribute("aria-label", "Recording excerpt start in seconds");
    source.append(start, action("Load 15s excerpt", async () => {
      try {
        const seconds = Number(start.value); if (!Number.isFinite(seconds) || seconds < 0) throw new Error("Choose a valid excerpt start");
        const version = ++session.sourceVersion;
        const audio = await loadVoiceExcerpt(reference.url, seconds, 15, reference.sha256);
        if (dialog.open && version === session.sourceVersion) await replaceSource(session, audio, { ...reference, startSeconds: seconds });
      } catch (error) { fail(session, error); }
    }));
  }
  const synthesis = node("fieldset", "ve-synthesis"); synthesis.append(node("legend", "", session.actor ? "Synthesize stock casting sample" : "Synthesize delivery"));
  const persona = node("select"); persona.setAttribute("aria-label", "Synthesis persona");
  for (const id of SAMPLED_PERSONA_IDS) persona.append(new Option(personaById(id)!.name, id));
  if (session.options.personaId && ![...persona.options].some(option => option.value === session.options.personaId)) {
    persona.append(new Option(`${session.options.label} (casting voice)`, session.options.personaId));
  }
  persona.value = session.options.personaId ?? "alice";
  const engine = node("select"); engine.setAttribute("aria-label", "Synthesis engine");
  engine.append(new Option("Kokoro ONNX", "kokoro_onnx"), new Option("Kokoro Torch", "kokoro_dayour"));
  const delivery = node("select"); delivery.setAttribute("aria-label", "Synthesis delivery");
  for (const id of ["neutral", "happy", "tired", "energetic"]) delivery.append(new Option(id[0].toUpperCase() + id.slice(1), id));
  delivery.value = session.settings.delivery;
  delivery.addEventListener("change", () => { session.settings.delivery = delivery.value as VoiceSettings["delivery"]; });
  const syncDelivery = () => { delivery.value = session.settings.delivery; };
  session.listeners.add(syncDelivery);
  const text = node("textarea"); text.rows = 3; text.maxLength = 500; text.setAttribute("aria-label", "Voice delivery text");
  text.value = session.sourceInfo?.text ?? "This is my voice sample. I can shape its tone, pacing, and energy, then save a variation.";
  const render = action("Render speech sample", async () => {
    if (!text.value.trim() || session.busy) return;
    session.busy = true; session.message = "Synthesizing actual speech with the local engine..."; notify(session); render.disabled = true;
    const sourceVersion = ++session.sourceVersion;
    const requestedDelivery = delivery.value as VoiceSettings["delivery"], energy = session.settings.energy;
    try {
      const result = await synthesize({
        engine: engine.value as VoiceSynthesisRequest["engine"],
        personaId: persona.value,
        text: text.value.trim(),
        delivery: requestedDelivery,
        energy,
      });
      if (sourceVersion !== session.sourceVersion || !dialog.open) return;
      const audio = await decodeVoice(result.blob);
      if (sourceVersion !== session.sourceVersion || !dialog.open) return;
      await replaceSource(session, audio, result.info, session.settings);
    } catch (error) { if (sourceVersion === session.sourceVersion) fail(session, error, true); }
    finally {
      render.disabled = false;
      if (sourceVersion === session.sourceVersion && !dialog.open) { session.busy = false; notify(session); }
    }
  });
  synthesis.append(engine, persona, delivery, text, render, node("p", "ve-help", session.actor
    ? "This section generates a Kokoro stock casting sample, not the designed actor. Choose an acted delivery above for the generated Qwen performance, or record/import another performance."
    : "Kokoro delivery presets adjust synthesis pacing, not emotion-conditioned acting. ONNX also supports punctuation pauses. This renders the selected stock persona; it does not clone a source recording. For a specific emotional performance, record or import that delivery."));
  dialog.append(header, description, editor, saving, source, synthesis);
  document.body.append(dialog); dialog.showModal(); void ensureLoaded(session);
  dialog.addEventListener("close", () => {
    clearTimeout(recordingTimer); if (recorder?.state === "recording") recorder.stop();
    stream?.getTracks().forEach(track => track.stop());
    session.listeners.delete(refreshSaved); session.listeners.delete(sourceDetail); session.listeners.delete(syncDelivery);
    dialog.remove(); releaseDetachedVoiceEditors(); releaseDetachedTransports();
  }, { once: true });
}

window.addEventListener("pagehide", () => { for (const view of [...views]) view.dispose(); });
