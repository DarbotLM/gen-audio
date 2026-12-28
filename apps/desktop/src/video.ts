import { ACOUSTIC_LAYERS } from "./acoustic-layers";
import {
  bindVideoCube, formatClock, setCubeCameraPreset, setCubeSpectrum, setVideoCube, setVideoCubeTime,
  setVideoLayer, setVideoProjection, setVideoSpectrum, unbindVideoCube, videoAvailableLayers, zoomCube,
  captionAxes, draw as drawCube, type CameraPreset, type CaptionCard,
} from "./cubeview";
import { waveformSpectrum } from "./video-spectrum";
import { createTileCube } from "./tile-cube";
import { applyOutput, getClipAudio, isClipPlaying, pauseClip, playClip, seekClipFraction, seekClipOutcome, syncFloater } from "./playback";

export interface VideoClip {
  id: string;
  title: string;
  wav: string;
  cube: string;
  poster?: string;
  spectrum?: string;
  coverage?: number;
  duration?: number;
  sampleRateHz?: number;
  channels?: number;
  engineId?: string;
  wavBytes?: number;
  wavSha256?: string;
  savedAt?: number;
  saved?: boolean;
  mp4?: string;
}

interface VideoActions {
  transcribe: (clip: VideoClip) => Promise<string>;
  loadAudio: (clip: VideoClip) => Promise<void>;
  loadSaved: (path: string) => Promise<Blob | null>;
  reportPlay: (clip: VideoClip) => void;
}

export function bindVideo(section: HTMLElement, actions: VideoActions) {
  const tiles = section.querySelector<HTMLElement>("[data-video-tiles]")!;
  const status = section.querySelector<HTMLElement>("[data-video-status]")!;
  const canvas = section.querySelector<HTMLCanvasElement>("#video-bitcube")!;
  const play = section.querySelector<HTMLButtonElement>("[data-video-play]")!;
  const seek = section.querySelector<HTMLInputElement>("[data-video-seek]")!;
  const clock = section.querySelector<HTMLOutputElement>("[data-video-clock]")!;
  const download = section.querySelector<HTMLAnchorElement>("[data-video-download]")!;
  const events = new AbortController();
  const desk = section.parentElement!.querySelector<HTMLElement>(".studio-slide")!;
  const deckPlay = desk.querySelector<HTMLButtonElement>('[data-st-action="play"]')!;
  const deckNext = desk.querySelector<HTMLButtonElement>('[data-st-action="next"]')!;
  const deckSeek = desk.querySelector<HTMLInputElement>("[data-st-seek]")!;
  const deckClock = desk.querySelector<HTMLOutputElement>("[data-st-clock]")!;
  const volume = desk.querySelector<HTMLInputElement>("[data-st-volume]")!;
  const rate = desk.querySelector<HTMLSelectElement>("[data-st-rate]")!;
  const search = desk.querySelector<HTMLInputElement>("[data-st-search]")!;
  const message = desk.querySelector<HTMLOutputElement>("[data-st-message]")!;
  const monitor = desk.querySelector<HTMLCanvasElement>(".st-monitor canvas")!;
  const spectrumPanel = desk.querySelector<HTMLElement>(".st-spectrum")!;
  const recording = desk.querySelector<HTMLElement>("[data-st-facts]")!;
  const layers = [spectrumPanel, monitor.parentElement!, desk.querySelector<HTMLElement>(".st-captions")!,
    section.querySelector<HTMLElement>(".video-stage")!];
  const queue: string[] = [];
  const captions = desk.querySelector<HTMLElement>("[data-st-caption]")!;
  const captionList = desk.querySelector<HTMLElement>(".st-caption-list")!;
  const captionCount = desk.querySelector<HTMLElement>(".st-caption-count")!;
  const captionData = desk.querySelector<HTMLElement>(".st-captions [data-st-data]")!;
  const captionSchema = desk.querySelector<HTMLElement>(".st-captions [data-st-schema]")!;
  const captionProperties = {
    widget: { const: "captions" },
    clipId: { type: "string", minLength: 1 },
    cardNumber: { type: "integer", minimum: 1, maximum: 10000 },
    cardCount: { type: "integer", minimum: 1, maximum: 10000 },
    preview: { type: "string", minLength: 1, maxLength: 7 },
    text: { type: "string", minLength: 1 },
    startMs: { type: "integer", minimum: 0 },
    endMs: { type: "integer", minimum: 1 },
    positionMs: { type: "integer", minimum: 0 },
    models: { type: "array", uniqueItems: true, maxItems: 16, items: { type: "string", minLength: 1, maxLength: 120 } },
    source: { type: "string", minLength: 1, maxLength: 120 },
    spellChecked: { type: "boolean" },
    words: {
      type: "array", minItems: 1, maxItems: 8,
      description: "Ordered word intervals in milliseconds from the clip start. Intervals cannot overlap.",
      items: {
        type: "array", minItems: 3, maxItems: 3, items: false, prefixItems: [
          { title: "Start (ms)", type: "integer", minimum: 0 },
          { title: "End (ms)", type: "integer", minimum: 1 },
          { title: "Word", type: "string", minLength: 1, maxLength: 256, pattern: "\\S" },
        ],
      },
    },
  };
  captionSchema.textContent = JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema", title: "Closed caption card", type: "object",
    properties: captionProperties, required: Object.keys(captionProperties), additionalProperties: false,
  }, null, 2);
  // Each card contains [start ms, end ms, spoken word] tuples for this recording.
  type Card = CaptionCard;
  let cards: Card[] = [];
  let displayed: Card | undefined;
  let inspecting: HTMLElement | null = null;
  type Review = { models: string[]; source: string; spellChecked: boolean };
  type CaptionLibrary = { clips: { id: string; captionCards?: Card[]; captionReview?: Review }[] };
  let review: Review | undefined;
  let library: Promise<CaptionLibrary> | undefined;
  let source = "all";
  let clips: VideoClip[] = [];
  type Track = { cards: Card[]; review?: Review };
  const tracks = new Map<string, { wav: string; ready: Promise<Track | null>; cards: Card[] }>();
  // Each stamp owns the interval up to the next cue. Leave the slider free for fine scrubbing.
  const timelines = new Map<HTMLInputElement, { row: HTMLElement; data: Card[]; duration: number; index: number }>();
  const preview = document.createElement("span");
  preview.className = "cc-preview";
  preview.popover = "manual";
  for (const event of ["pointerover", "pointerout", "focusin", "focusout", "keydown", "click",
    "caption-timelines", "timeupdate", "seeked", "loadedmetadata", "durationchange"]) {
    document.addEventListener(event, e => {
      if (e instanceof MouseEvent || e instanceof FocusEvent || e instanceof KeyboardEvent) {
        const mark = e.target instanceof HTMLButtonElement && e.target.dataset.ccIndex !== undefined ? e.target : null;
        if (e instanceof KeyboardEvent && e.key === "Escape" && preview.isConnected) preview.hidePopover();
        if (!mark) return;
        const row = mark.parentElement!;
        const input = row.nextElementSibling as HTMLInputElement;
        const timeline = timelines.get(input);
        const index = Number(mark.dataset.ccIndex);
        const cue = timeline?.data[index];
        if (!timeline || !cue) return;
        if (e instanceof KeyboardEvent) {
          const next = e.key === "ArrowRight" ? index + 1 : e.key === "ArrowLeft" ? index - 1 :
            e.key === "Home" ? 0 : e.key === "End" ? timeline.data.length - 1 : null;
          if (next !== null) {
            e.preventDefault();
            e.stopPropagation();
            const target = row.children[next] as HTMLButtonElement | undefined;
            if (next < timeline.data.length && target) {
              mark.tabIndex = -1;
              target.tabIndex = 0;
              target.focus({ preventScroll: true });
            }
          }
        } else if (event === "click") {
          e.stopPropagation();
          if (preview.isConnected) preview.hidePopover();
          void seekClipOutcome(input.dataset.captionClip!, cue[0][0] / 1000);
        } else if (event === "pointerout" || event === "focusout") {
          if (preview.isConnected) preview.hidePopover();
        } else {
          const rect = mark.getBoundingClientRect();
          preview.textContent = mark.getAttribute("aria-label");
          if (preview.parentElement !== row) row.append(preview);
          preview.showPopover();
          preview.style.left = Math.max(6, Math.min(rect.left - 12, innerWidth - preview.offsetWidth - 6)) + "px";
          preview.style.top = (rect.top > preview.offsetHeight + 8 ? rect.top - preview.offsetHeight - 6 :
            rect.bottom + 6) + "px";
        }
        return;
      }
      const audio = e.target instanceof HTMLAudioElement ? e.target : null;
      if (audio && !audio.dataset.clipId) return;
      if (!audio) {
        for (const input of timelines.keys()) if (!input.isConnected) timelines.delete(input);
      }
      const sliders = audio ? timelines.keys() : document.querySelectorAll<HTMLInputElement>("input[data-caption-clip]");
      for (const input of sliders) {
        const id = input.dataset.captionClip ?? "";
        if (audio && id !== audio.dataset.clipId) continue;
        const media = audio ?? (id ? getClipAudio(id) : undefined);
        const duration = media?.duration && Number.isFinite(media.duration) ? media.duration :
          clips.find(clip => clip.id === id)?.duration ?? 0;
        const data = tracks.get(id)?.cards;
        let timeline = timelines.get(input);
        const valid = data?.length && duration && data.at(-1)!.at(-1)![1] <= Math.ceil(duration * 1000) + 1;
        const axis = input === seek ? "video" : input.id === "cube-scrub" ? "cube" : null;
        if (axis && captionAxes[axis] !== (valid ? data : undefined)) {
          captionAxes[axis] = valid ? data : undefined;
          if (axis === "cube") drawCube();
          else setVideoCubeTime(media?.currentTime ?? 0);
        }
        if (!valid || !data) {
          if (timeline) {
            timeline.row.parentElement!.replaceWith(input);
            timelines.delete(input);
          }
          continue;
        }
        if (!timeline || timeline.data !== data || timeline.duration !== duration) {
          const row = timeline?.row ?? document.createElement("span");
          if (!timeline) {
            const wrap = document.createElement("span");
            wrap.className = "cc-timeline";
            row.className = "cc-stamps";
            row.setAttribute("role", "group");
            row.setAttribute("aria-label", "Caption cards. Use left or right to browse, Enter to seek.");
            input.before(wrap);
            wrap.append(row, input);
          }
          const marks = document.createDocumentFragment();
          for (const [i, card] of data.entries()) {
            const mark = document.createElement("button");
            mark.type = "button";
            mark.tabIndex = i === 0 ? 0 : -1;
            mark.dataset.ccIndex = String(i);
            const start = card[0][0];
            const end = data[i + 1]?.[0][0] ?? duration * 1000;
            mark.style.left = start / (duration * 10) + "%";
            mark.style.width = (end - start) / (duration * 10) + "%";
            const words = [];
            for (const word of card) words.push(word[2]);
            const text = words.join(" ");
            mark.setAttribute("aria-label", `${i + 1} of ${data.length}  ·  ${formatClock(start / 1000, true)}\n${text}`);
            mark.dataset.preview = Array.from(text).slice(0, captionProperties.preview.maxLength).join("");
            marks.append(mark);
          }
          row.replaceChildren(marks);
          timeline = { row, data, duration, index: -1 };
          timelines.set(input, timeline);
        }
        const now = Math.round((media?.currentTime ?? 0) * 1000);
        let index = Math.max(0, timeline.index);
        while (index > 0 && data[index][0][0] > now) index--;
        while (index + 1 < data.length && data[index + 1][0][0] <= now) index++;
        if (timeline.index !== index) {
          const old = timeline.row.children[timeline.index] as HTMLButtonElement | undefined;
          if (old) {
            old.removeAttribute("aria-current");
          }
          const selected = timeline.row.children[index] as HTMLButtonElement;
          selected.setAttribute("aria-current", "true");
          if (!timeline.row.contains(document.activeElement)) {
            const tab = timeline.row.querySelector<HTMLButtonElement>('button[tabindex="0"]');
            if (tab) tab.tabIndex = -1;
            selected.tabIndex = 0;
          }
          timeline.index = index;
        }
      }
    }, { capture: true, signal: events.signal });
  }
  let current: VideoClip | undefined;
  const check = desk.querySelector<HTMLButtonElement>(".st-bitnet button")!;
  const result = desk.querySelector<HTMLElement>(".st-bitnet pre")!;
  check.addEventListener("click", async event => {
    event.stopPropagation();
    const clip = current;
    const selected = selection;
    if (!clip || check.disabled) return;
    check.disabled = true;
    result.textContent = "Listening locally to " + clip.title + "…";
    try {
      const transcript = await actions.transcribe(clip);
      if (selected !== selection || events.signal.aborted) return;
      const reference = cards.flat().map(word => word[2]).join(" ").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
      const detected = transcript.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
      let summary = "No timed captions to compare.";
      if (reference.length && reference.length * detected.length <= 8_000_000) {
        const costs = Array.from({ length: detected.length + 1 }, (_, i) => i);
        for (let i = 1; i <= reference.length; i++) {
          let prev = costs[0];
          costs[0] = i;
          for (let j = 1; j <= detected.length; j++) {
            const above = costs[j];
            costs[j] = Math.min(above + 1, costs[j - 1] + 1, prev + Number(reference[i - 1] !== detected[j - 1]));
            prev = above;
          }
        }
        const edits = costs[detected.length];
        summary = edits + " edits across " + reference.length + " caption words · " +
          (100 * edits / reference.length).toFixed(1) + "% difference. This compares transcripts. Accuracy requires a verified script.";
      } else if (reference.length) summary = "Transcript exceeds the interactive comparison limit.";
      result.textContent = clip.title + "\n" + summary + "\n\n" + transcript;
    } catch (error) {
      if (selected === selection) result.textContent = String(error);
    } finally { check.disabled = false; }
  }, { signal: events.signal });
  let selection: AbortController | undefined;
  let frame = 0;
  let lastTime = -1;

  // The rail follows the actual audio element, including playback started on another slide.
  const cubeButton = desk.querySelector<HTMLButtonElement>('.st-rail [data-st-open="cube"]')!;
  const live = cubeButton.querySelector<HTMLElement>(".st-cube-live")!;
  let liveAudio: HTMLAudioElement | undefined;
  for (const name of ["playing", "pause", "ended", "emptied", "error"]) {
    document.addEventListener(name, event => {
      const audio = event.target;
      if (!(audio instanceof HTMLAudioElement) || !audio.dataset.clipId) return;
      if (name !== "playing") {
        if (audio === liveAudio && (audio.paused || audio.ended || audio.error)) {
          cubeButton.classList.remove("is-live");
          cubeButton.title = "Open Cube";
        }
        return;
      }
      if (audio.paused || audio.ended) return;
      const clip = clips.find(item => item.id === audio.dataset.clipId);
      if (clip && current?.id !== clip.id && getClipAudio(clip.id) === audio) void select(clip);
      const url = audio.dataset.cubeUrl || clip?.cube;
      if (!url) {
        cubeButton.classList.remove("is-live");
        cubeButton.title = "Open Cube";
        return;
      }
      if (liveAudio !== audio || live.firstElementChild?.getAttribute("data-cube-url") !== url) {
        liveAudio = audio;
        const cube = createTileCube({ url, overlay: true, floating: true, audio: () => audio });
        live.replaceChildren(cube.root);
      }
      cubeButton.title = "Open Cube · " + (clip?.title || audio.dataset.clipTitle || "Now playing");
      cubeButton.classList.add("is-live");
    }, { capture: true, signal: events.signal });
  }

  const preset = section.querySelector<HTMLSelectElement>("[data-video-preset]")!;
  const backdrop = section.querySelector<HTMLElement>(".cube-spectrum")!;
  const cameras = section.querySelectorAll<HTMLButtonElement>("[data-video-camera]");
  const scale = section.querySelector<HTMLElement>(".video-flat-scale")!;
  const upper = scale.querySelector<HTMLElement>('[data-video-scale="upper"]')!;
  const end = scale.querySelector<HTMLElement>('[data-video-scale="end"]')!;
  const toggles = [...section.querySelectorAll<HTMLInputElement>("[data-video-layer]")];
  const presetLayers = {
    cube: new Set(toggles.filter(toggle => toggle.checked).map(toggle => toggle.dataset.videoLayer!)),
    flat: new Set(["spectrum"]),
  };
  const currentLayers = () => preset.value === "flat" ? presetLayers.flat : presetLayers.cube;
  bindVideoCube(canvas);
  setVideoProjection(false);
  for (const control of cameras) {
    const action = control.dataset.videoCamera!;
    control.addEventListener("click", () => {
      if (action === "zoom-in" || action === "zoom-out") zoomCube(action === "zoom-in" ? 1.35 : 0.74, true);
      else setCubeCameraPreset(action === "fit" ? "iso" : action.slice(5) as CameraPreset, true);
    }, { signal: events.signal });
  }
  preset.addEventListener("change", () => {
    const flat = preset.value === "flat";
    section.classList.toggle("is-flat", flat);
    for (const control of cameras) control.hidden = flat;
    scale.hidden = !flat;
    canvas.setAttribute("aria-label", flat
      ? "Flat spectrogram with a synchronized playback cursor"
      : "Bitcube synchronized to the selected audio clip");
    for (const toggle of toggles) {
      const id = toggle.dataset.videoLayer!;
      toggle.checked = !toggle.disabled && currentLayers().has(id);
      setVideoLayer(id, toggle.checked);
    }
    setVideoProjection(flat);
  }, { signal: events.signal });
  for (const toggle of toggles) {
    const id = toggle.dataset.videoLayer!;
    setVideoLayer(id, toggle.checked);
    toggle.addEventListener("change", () => {
      if (toggle.checked) currentLayers().add(id);
      else currentLayers().delete(id);
      setVideoLayer(id, toggle.checked);
    }, { signal: events.signal });
  }

  const acousticIds: readonly string[] = ACOUSTIC_LAYERS.map(([id]) => id);
  const updateLayerAvailability = () => {
    const available = videoAvailableLayers();
    for (const toggle of toggles) {
      const id = toggle.dataset.videoLayer!;
      if (!acousticIds.includes(id)) continue;
      toggle.disabled = !available.includes(id);
      toggle.checked = !toggle.disabled && currentLayers().has(id);
      toggle.parentElement!.title = toggle.disabled ? "Unavailable for this clip. Generate or analyze a new clip to measure this layer." : "";
      setVideoLayer(id, toggle.checked);
    }
  };

  function sync(event?: Event) {
    const audio = current && getClipAudio(current.id);
    const seconds = audio?.currentTime ?? 0;
    const duration = audio && Number.isFinite(audio.duration) && audio.duration > 0
      ? audio.duration : Number(audio?.dataset.duration) || current?.duration || 0;
    play.disabled = !audio?.src;
    play.textContent = audio && !audio.paused ? "Pause" : "Play";
    seek.disabled = !duration;
    if (!seek.matches(":active")) seek.value = String(Math.round(duration ? seconds * 1000 / duration : 0));
    const progress = seek.valueAsNumber / 1000;
    backdrop.style.setProperty("--head", `calc(${progress * 100}% + ${8 - 16 * progress}px)`);
    clock.value = duration ? `${formatClock(seconds, true)} / ${formatClock(duration, duration < 60)}` : "";
    deckPlay.disabled = play.disabled;
    deckPlay.textContent = play.textContent;
    deckSeek.disabled = seek.disabled;
    if (!deckSeek.matches(":active")) deckSeek.value = seek.value;
    deckClock.value = clock.value;
    volume.disabled = rate.disabled = !audio;
    if (audio && !volume.matches(":active")) volume.value = String(audio.muted ? 0 : Math.round(audio.volume * 100 / 10 ** (-1.5 / 20)));
    if (audio) rate.value = String(audio.playbackRate);
    spectrumPanel.style.setProperty("--head", progress * 100 + "%");
    const stamp = current && duration ? formatClock(seconds, true) : "";
    if (spectrumPanel.dataset.playhead !== stamp) {
      for (const layer of layers) layer.dataset.playhead = stamp;
    }
    if (current && audio && Number.isFinite(audio.duration) && audio.duration > 0 &&
        (!current.duration || Math.abs(current.duration - audio.duration) > .001)) {
      current.duration = audio.duration;
      recording.textContent = clipFacts(current);
      update(clips, true);
    }
    if (cards.length && duration && cards[cards.length - 1].at(-1)![1] > Math.ceil(duration * 1000) + 1) {
      cards = [];
      displayed = undefined;
      captionList.replaceChildren();
      captionCount.hidden = true;
      captionData.textContent = captions.textContent = "Caption timing exceeds the recording.";
    }
    if (cards.length) {
      // Read the media clock directly so seeks, pauses and changes of speed stay in step.
      const ms = Math.round(seconds * 1000);
      let low = 0, high = cards.length;
      while (low + 1 < high) {
        const mid = (low + high) >>> 1;
        const change = cards[mid][0][0];
        if (ms < change) high = mid;
        else low = mid;
      }
      const card = cards[low];
      if (card !== displayed) {
        displayed = card;
        captionCount.hidden = false;
        captionCount.textContent = `${low + 1} of ${cards.length}`;
        captionList.querySelector("[aria-current]")?.removeAttribute("aria-current");
        const active = captionList.children[low] as HTMLButtonElement;
        active.setAttribute("aria-current", "true");
        if (active.offsetTop < captionList.scrollTop ||
            active.offsetTop + active.offsetHeight > captionList.scrollTop + captionList.clientHeight) {
          captionList.scrollTop = active.offsetTop - (captionList.clientHeight - active.offsetHeight) / 2;
        }
        const words = document.createDocumentFragment();
        for (const [, , word] of card) {
          const span = document.createElement("span");
          span.textContent = word.trim();
          if (words.childNodes.length) words.append(" ");
          words.append(span);
        }
        captions.replaceChildren(words);
      }
      if (!captionData.hidden) {
        captionData.textContent = JSON.stringify({
          widget: "captions", clipId: current!.id, cardNumber: low + 1, cardCount: cards.length,
          preview: captionList.children[low].textContent, text: captions.textContent,
          startMs: card[0][0], endMs: card[card.length - 1][1], positionMs: ms,
          models: review?.models ?? [], source: review?.source ?? "Unverified",
          spellChecked: review?.spellChecked === true, words: card,
        }, null, 2);
      }
      for (const [i, [start, end]] of card.entries()) {
        const span = captions.children[i] as HTMLElement;
        const fill = Math.max(0, Math.min(1, (ms - start) / (end - start)));
        const percent = (fill * 100).toFixed(2) + "%";
        if (span.style.getPropertyValue("--fill") !== percent) {
          span.style.setProperty("--fill", percent);
          if (fill > 0 && fill < 1) span.setAttribute("aria-current", "true");
          else span.removeAttribute("aria-current");
        }
      }
    }
    const mode = play.disabled ? "No audio" : audio?.ended ? "Ended" :
      !audio?.paused ? "Playing" : seconds ? "Paused" : "Ready";
    if (deckClock.dataset.time !== clock.value || deckClock.dataset.mode !== mode) {
      deckClock.dataset.time = clock.value;
      deckClock.dataset.mode = mode;
      desk.querySelector('[data-st-widget="audio"]')!.textContent = stamp;
      desk.querySelector("[data-st-state]")!.textContent = mode;
    }
    if (inspecting) {
      const key = inspecting.dataset.stKey!;
      const preview = inspecting.querySelector<HTMLElement>('.st-inspector [id$="-cube-panel"]');
      if (preview && preview.dataset.clip !== (current?.id ?? "")) {
        preview.dataset.clip = current?.id ?? "";
        const source = audio;
        preview.replaceChildren(current?.cube && source ? createTileCube({
          url: current.cube, interactive: true, audio: () => source,
        }).root : "Select a recording with a measured cube");
      }
      const payload: Record<string, string | boolean | number | string[] | Card> = { widget: key };
      const clipId = current?.id ?? "";
      if (key === "deck") {
        Object.assign(payload, { clipId, title: current?.title ?? "", playing: !!audio && !audio.paused,
          engineId: current?.engineId ?? "", sampleRateHz: current?.sampleRateHz ?? null, channels: current?.channels ?? null,
          wavBytes: current?.wavBytes ?? null, wavSha256: current?.wavSha256 ?? null, savedAt: current?.savedAt ?? null,
          seconds, duration, volume: audio?.volume ?? 0, speed: audio?.playbackRate ?? 1, queue });
      } else if (key === "output") {
        Object.assign(payload, { clipId, seconds, duration, progress,
          available: !spectrumPanel.querySelector("canvas")!.hidden });
      } else if (key === "monitor") {
        Object.assign(payload, { clipId, seconds, projection: preset.value, cube: current?.cube ?? "",
          layers: [...currentLayers()].map(item => String(item)) });
      } else if (key === "sources") {
        Object.assign(payload, { source, builtIn: clips.filter(item => !item.saved).length,
          saved: clips.filter(item => item.saved).length, queue });
      } else if (key === "catalog" || key === "results") {
        payload[key === "catalog" ? "source" : "query"] = key === "catalog" ? source : search.value;
        payload.selected = clipId;
        payload.clips = [...inspecting.querySelectorAll<HTMLButtonElement>("[data-load]")].map(item => item.dataset.load!);
      } else {
        payload.layer = inspecting.querySelector<HTMLElement>("[data-st-open]")!.dataset.stOpen!;
        payload.label = inspecting.getAttribute("aria-label")!;
        payload.status = inspecting.querySelector("[data-st-widget]")!.textContent ?? "";
        if (key === "audio") Object.assign(payload, { clipId, seconds, duration });
        else if (key === "video") Object.assign(payload, { clipId, projection: preset.value });
        else if (key === "cube") payload.clips = clips.filter(item => item.cube).map(item => item.id);
        else payload.cards = [...section.parentElement!.querySelectorAll<HTMLElement>(`[data-slide="${key}"] .card`)]
          .map(item => item.dataset.id ?? item.id);
      }
      const data = inspecting.querySelector<HTMLElement>("[data-st-data]")!;
      const schema = inspecting.querySelector<HTMLElement>("[data-st-schema]")!;
      const json = JSON.stringify(payload, null, 2);
      if (data.textContent !== json) data.textContent = json;
      if (!schema.textContent) {
        const properties: Record<string, unknown> = {};
        for (const [field, value] of Object.entries(payload)) {
          properties[field] = field === "widget" ? { const: key } :
            field === "wavSha256" ? { type: ["string", "null"], pattern: "^[a-fA-F0-9]{64}$" } :
            ["sampleRateHz", "channels", "wavBytes", "savedAt"].includes(field) ? { type: ["integer", "null"], minimum: 1 } :
            Array.isArray(value) ? { type: "array", items: { type: "string" } } : { type: typeof value };
        }
        schema.textContent = JSON.stringify({
          $schema: "https://json-schema.org/draft/2020-12/schema",
          title: inspecting.getAttribute("aria-label"), type: "object", properties,
          required: Object.keys(properties), additionalProperties: false,
        }, null, 2);
      }
    }
    if (seconds !== lastTime) {
      lastTime = seconds;
      setVideoCubeTime(seconds);
    }
    // The small monitor follows the selected Video camera without binding a second WebGL scene.
    if (document.body.classList.contains("studio-active")) {
      const ctx = monitor.getContext("2d");
      const size = Math.min(canvas.width, canvas.height);
      ctx?.clearRect(0, 0, monitor.width, monitor.height);
      if (size > 0) ctx?.drawImage(canvas, (canvas.width - size) / 2, (canvas.height - size) / 2,
        size, size, 0, 0, monitor.width, monitor.height);
      if (event?.type === "ended" && queue.length) deckNext.click();
    }
    if (audio && !audio.paused && !frame) {
      frame = requestAnimationFrame(() => { frame = 0; sync(); });
    }
  }

  async function select(clip: VideoClip) {
    document.dispatchEvent(new CustomEvent("gen-audio:floating-clip", {
      detail: {
        ...clip,
        loadVideo: clip.mp4 && clip.saved ? () => actions.loadSaved(clip.mp4!) : undefined,
      },
    }));
    if (current?.id === clip.id && current.cube === clip.cube && current.wav === clip.wav && current.spectrum === clip.spectrum) {
      current = clip;
      desk.querySelector("[data-st-title]")!.textContent = clip.title;
      recording.textContent = clipFacts(clip);
      sync();
      download.hidden = !clip.mp4;
      return;
    }
    if (current && current.id !== clip.id && isClipPlaying(current.id)) pauseClip(current.id);
    current = clip;
    selection?.abort();
    desk.querySelector("[data-st-title]")!.textContent = clip.title;
    recording.textContent = clipFacts(clip);
    update(clips, true);
    selection = new AbortController();
    const { signal } = selection;
    cards = [];
    review = undefined;
    result.textContent = "Compare a fresh local transcript with " + clip.title + " captions.";
    displayed = undefined;
    captionList.replaceChildren();
    captionCount.hidden = true;
    captionData.textContent = captions.textContent = "Loading captions…";
    seek.dataset.captionClip = deckSeek.dataset.captionClip = clip.id;
    if (document.body.matches(".video-active, .studio-active")) syncFloater();
    document.dispatchEvent(new Event("caption-timelines"));
    void tracks.get(clip.id)!.ready.then(record => {
      if (signal.aborted) return;
      if (!record) throw new Error("Captions unavailable");
      const data = record.cards;
      if (!data.length) {
        captionData.textContent = captions.textContent = "No captions available";
        return;
      }
      const previews = document.createDocumentFragment();
      for (const [index, card] of data.entries()) {
        const text = card.map(word => word[2].trim()).join(" ");
        const item = document.createElement("button");
        item.type = "button";
        item.dataset.stCue = String(index);
        item.textContent = Array.from(text).slice(0, captionProperties.preview.maxLength).join("");
        item.title = `${index + 1} of ${data.length} · ${formatClock(card[0][0] / 1000)} · ${text}`;
        item.setAttribute("aria-label", item.title);
        previews.append(item);
      }
      const audit = record.review;
      if (Array.isArray(audit?.models) && audit.models.length <= captionProperties.models.maxItems &&
        new Set(audit.models).size === audit.models.length &&
        audit.models.every((name: unknown) => typeof name === "string" && name.trim() && name.length <= 120) &&
        typeof audit.source === "string" && audit.source.trim() && audit.source.length <= 120 &&
        typeof audit.spellChecked === "boolean") review = audit;
      captionList.replaceChildren(previews);
      captionList.scrollTop = 0;
      cards = data;
      sync();
    }).catch(() => {
      if (!signal.aborted) {
        cards = [];
        captionList.replaceChildren();
        captionCount.hidden = true;
        captionData.textContent = captions.textContent = "Captions unavailable";
      }
    });
    for (const tile of tiles.querySelectorAll<HTMLButtonElement>("button")) {
      tile.setAttribute("aria-pressed", String(tile.dataset.clip === clip.id));
    }
    download.hidden = !clip.mp4;
    status.textContent = `Loading ${clip.title}…`;
    setVideoCube(null);
    updateLayerAvailability();
    setVideoSpectrum(null);
    upper.textContent = "";
    end.textContent = "";
    const spectrum = async () => {
      if (!clip.wav) return;
      if (clip.spectrum && clip.coverage && clip.duration && clip.coverage > 0 && clip.duration > 0) {
        const image = new Image();
        image.src = clip.spectrum;
        try {
          await image.decode();
          if (signal.aborted) return;
          setCubeSpectrum(image, Math.min(1, clip.coverage / clip.duration), clip.coverage, true);
          sync();
        } catch (error) {
          if (signal.aborted) return;
          console.warn("Video spectrogram image unavailable, measuring WAV", error);
        }
      }
      // Keep the measured full-resolution FFT available for flat mode and saved clips.
      try {
        const data = clip.saved
          ? await (await actions.loadSaved(clip.wav))?.arrayBuffer()
          : await fetch(clip.wav, { signal }).then((response) => {
            if (!response.ok) throw new Error(String(response.status));
            return response.arrayBuffer();
          });
        if (signal.aborted || !data) return;
        const texture = await waveformSpectrum(data, signal);
        if (signal.aborted) return;
        upper.textContent = `${texture.maxHz / 1000} kHz`;
        end.textContent = formatClock(texture.duration);
        setVideoSpectrum(texture);
        sync();
      } catch {
        if (!signal.aborted) status.textContent = `${clip.title} · Spectrogram unavailable.`;
      }
    };
    void spectrum();
    lastTime = -1;
    sync();

    const cube = async () => {
      if (!clip.cube) return "Bitcube unavailable.";
      try {
        const data = clip.saved
          ? await (await actions.loadSaved(clip.cube))?.text().then(JSON.parse)
          : await fetch(clip.cube, { signal }).then((response) => {
            if (!response.ok) throw new Error(String(response.status));
            return response.json();
          });
        if (signal.aborted) return "";
        if (!data) return "Bitcube unavailable.";
        const issue = setVideoCube(data, clip.cube);
        updateLayerAvailability();
        return issue ?? "Bitcube follows the audio clock.";
      } catch {
        return "Bitcube unavailable.";
      }
    };
    const [cubeStatus, audioStatus] = await Promise.all([
      cube(),
      actions.loadAudio(clip).then(() => "", error => error instanceof Error ? error.message : "Audio unavailable."),
    ]);
    if (signal.aborted) return;
    const audio = getClipAudio(clip.id);
    for (const event of ["loadedmetadata", "durationchange", "play", "pause", "ended", "seeking", "seeked", "timeupdate", "ratechange", "volumechange"]) {
      audio?.addEventListener(event, sync, { signal });
    }
    audio?.addEventListener("error", () => {
      status.textContent = `${clip.title} · Audio unavailable.`;
    }, { signal });
    status.textContent = `${clip.title} · ${audioStatus || (audio?.src ? cubeStatus : "Audio unavailable.")}`;
    if (audioStatus) message.value = audioStatus;
    sync();
  }

  function clipFacts(clip: VideoClip) {
    const { duration, sampleRateHz, channels, wavBytes } = clip;
    return [clip.engineId, duration && duration.toFixed(3) + " s", sampleRateHz && sampleRateHz.toLocaleString() + " Hz",
      channels === 1 ? "Mono" : channels === 2 ? "Stereo" : channels && channels + " channels",
      wavBytes && (wavBytes / 1048576).toFixed(2) + " MiB",
      clip.savedAt && new Date(clip.savedAt).toLocaleString()].filter(Boolean).join(" · ");
  }

  function update(next: VideoClip[], studioOnly = false) {
    if (studioOnly) {
      const query = search.value.trim().toLowerCase();
      const catalog = clips.filter(clip => source === "all" || (source === "saved" ? clip.saved : !clip.saved));
      const results = clips.filter(clip => query ? clip.title.toLowerCase().includes(query) : clip.id !== current?.id);
      const upcoming = queue.map(id => clips.find(clip => clip.id === id)).filter((clip): clip is VideoClip => !!clip);
      deckNext.disabled = !upcoming.length;
      desk.querySelector(".st-catalog header b")!.textContent = source === "queue" ? "Playback queue" : "Clip catalog";
      desk.querySelector("[data-st-count]")!.textContent = String(source === "queue" ? upcoming.length : catalog.length);
      desk.querySelector("[data-st-queued]")!.textContent = String(upcoming.length);
      desk.querySelector("[data-st-found]")!.textContent = String(results.length);
      desk.querySelector("[data-st-result-title]")!.textContent = query ? "Search results" : "More clips";
      for (const stat of desk.querySelectorAll<HTMLElement>("[data-st-widget]")) {
        const app = stat.dataset.stWidget!;
        if (app === "audio") continue;
        if (app === "video") stat.textContent = preset.value === "flat" ? "2D" : "3D";
        else if (app === "cube") stat.textContent = clips.filter(clip => clip.cube).length + " cubes";
        else stat.textContent = section.parentElement!.querySelectorAll(`[data-slide="${app}"] .card`).length + " cards";
      }
      for (const list of desk.querySelectorAll<HTMLElement>("[data-st-list]")) {
        const kind = list.dataset.stList === "catalog" && source === "queue" ? "queue" : list.dataset.stList;
        const items = kind === "catalog" ? catalog : kind === "queue" ? upcoming : results;
        const rows = document.createDocumentFragment();
        for (const [index, clip] of items.entries()) {
          const row = document.createElement("div");
          row.className = "st-row";
          const load = document.createElement("button");
          load.type = "button";
          load.dataset.load = clip.id;
          load.title = [clip.title, clipFacts(clip)].filter(Boolean).join("\n");
          load.textContent = (kind === "queue" ? (index + 1) + ". " : "") + clip.title;
          load.setAttribute("aria-pressed", String(clip.id === current?.id));
          row.append(load);
          if (kind !== "results") {
            const origin = document.createElement("span");
            origin.textContent = clip.saved ? "Saved" : "Built-in";
            row.append(origin);
          }
          const duration = document.createElement("span");
          const player = getClipAudio(clip.id);
          const length = clip.duration || Number(player?.dataset.duration) || player?.duration;
          duration.textContent = length && Number.isFinite(length) ? formatClock(length, length < 60) : "—";
          duration.title = clipFacts(clip);
          const action = document.createElement("button");
          action.type = "button";
          if (kind === "queue") action.dataset.remove = String(index);
          else action.dataset.enqueue = clip.id;
          action.textContent = kind === "queue" ? "×" : "+";
          action.title = kind === "queue" ? "Remove " + clip.title : "Queue " + clip.title;
          action.setAttribute("aria-label", action.title);
          row.append(duration, action);
          rows.append(row);
        }
        if (!items.length) {
          const note = document.createElement("p");
          note.textContent = kind === "queue" ? "Use + beside a clip to queue it." : query && kind === "results" ?
            "No matching clips." : "No clips in this collection.";
          rows.append(note);
        }
        list.replaceChildren(rows);
      }
      return;
    }
    if (JSON.stringify(clips) === JSON.stringify(next)) {
      document.dispatchEvent(new Event("caption-timelines"));
      return;
    }
    clips = next;
    // Read each caption track once for both the caption deck and the playback timelines.
    for (const clip of next) {
      if (tracks.get(clip.id)?.wav === clip.wav) continue;
      const track = clip.saved && clip.wav.endsWith("/fitted.wav")
        ? actions.loadSaved(clip.wav.replace(/\/fitted\.wav$/, "/captions.json")).then(async blob =>
          blob && blob.size <= 2_000_000 ? JSON.parse(await blob.text()) : null)
        : (library ??= fetch("/library/manifest.json").then(response => {
            if (!response.ok) throw new Error("Clip manifest unavailable");
            return response.json() as Promise<CaptionLibrary>;
          })).then(data => data.clips.find(item => item.id === clip.id));
      const ready = track.then(record => {
        const data = Array.isArray(record) ? record : record?.captionCards;
        let previous = 0;
        if (data == null || (Array.isArray(data) && !data.length)) {
          return { cards: [] as Card[], review: undefined };
        }
        if (!Array.isArray(data) || data.length > captionProperties.cardCount.maximum) throw new Error("Invalid caption list");
        const pages: Card[] = [];
        for (const card of data) {
          if (!Array.isArray(card) || !card.length || card.length > 128) throw new Error("Invalid caption");
          for (const tuple of card) {
            if (!Array.isArray(tuple) || tuple.length !== 3) throw new Error("Invalid caption tuple");
            const [start, end, word] = tuple;
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < previous || end <= start ||
              typeof word !== "string" || !word.trim() || word.length > 256) throw new Error("Invalid caption timing");
            previous = end;
          }
          // Preserve the authored breaks. Paginate longer cues once for every view.
          for (let i = 0; i < card.length; i += captionProperties.words.maxItems) {
            pages.push(card.slice(i, i + captionProperties.words.maxItems) as Card);
          }
          if (pages.length > captionProperties.cardCount.maximum) throw new Error("Too many caption cards");
        }
        return { cards: pages, review: record?.captionReview as Review | undefined };
      }).catch(() => null);
      const entry = { wav: clip.wav, ready, cards: [] as Card[] };
      tracks.set(clip.id, entry);
      captionAxes.clips.delete(clip.id);
      void ready.then(result => {
        if (!result || events.signal.aborted || tracks.get(clip.id) !== entry) return;
        entry.cards = result.cards;
        captionAxes.clips.set(clip.id, result.cards);
        document.dispatchEvent(new Event("caption-timelines"));
      });
    }
    document.dispatchEvent(new Event("caption-timelines"));
    for (let i = queue.length - 1; i >= 0; i--) if (!clips.some(clip => clip.id === queue[i])) queue.splice(i, 1);
    update(clips, true);
    const selected = clips.find((clip) => clip.id === current?.id) ?? clips[0];
    const buttons = clips.map((clip) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "video-tile";
      button.dataset.clip = clip.id;
      button.title = [clip.title, clipFacts(clip)].filter(Boolean).join("\n");
      button.setAttribute("aria-pressed", String(clip.id === selected?.id));
      if (clip.poster) {
        const image = document.createElement("img");
        image.alt = "";
        image.src = clip.poster;
        button.append(image);
      }
      const label = document.createElement("span");
      label.textContent = clip.title;
      button.append(label);
      if (clip.duration) {
        const length = document.createElement("small");
        length.textContent = formatClock(clip.duration, clip.duration < 60);
        button.append(length);
      }
      button.setAttribute("aria-label", `Play or pause ${clip.title}`);
      button.onclick = () => void select(clip).then(() => {
        if (current?.id === clip.id) togglePlayback();
      });
      return button;
    });
    tiles.replaceChildren(...buttons);
    if (selected) void select(selected);
  }

  play.disabled = true;
  seek.disabled = true;
  function togglePlayback() {
    const clip = current;
    if (!clip) return;
    if (isClipPlaying(clip.id)) pauseClip(clip.id);
    else {
      void playClip(clip.id, "user").then((result) => {
        if (current?.id !== clip.id) return;
        if (result === "playing") actions.reportPlay(clip);
        else status.textContent = result;
      });
    }
  }
  play.addEventListener("click", togglePlayback, { signal: events.signal });
  const visibility = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) {
      update(clips, true);
      sync();
    }
  }, { threshold: 0.6 });
  visibility.observe(desk);
  const dataTab = desk.querySelector<HTMLButtonElement>('.st-captions [data-tab="data"]')!;
  dataTab.addEventListener("focus", sync, { signal: events.signal });
  dataTab.addEventListener("click", sync, { signal: events.signal });
  desk.querySelector(".st-captions .flip-glyph")!.addEventListener("click", sync, { signal: events.signal });
  desk.addEventListener("toggle", event => {
    if (!(event.target instanceof HTMLElement) || !event.target.classList.contains("st-inspector")) return;
    inspecting = desk.querySelector<HTMLElement>("[data-st-key]:has(.st-inspector:popover-open)");
    if (inspecting) sync();
  }, { capture: true, signal: events.signal });
  desk.addEventListener("input", event => {
    const audio = current && getClipAudio(current.id);
    if (event.target === search) update(clips, true);
    if (event.target === volume && audio) applyOutput(audio, { level: volume.valueAsNumber });
    if (event.target === rate && audio) applyOutput(audio, { speed: Number(rate.value) });
    if (event.target === deckSeek && current) void seekClipFraction(current.id, deckSeek.valueAsNumber / 1000);
  }, { signal: events.signal });
  desk.addEventListener("click", async event => {
    const button = (event.target as Element).closest("button");
    if (!button) return;
    const data = button.dataset;
    const action = data.stAction;
    if (data.stCue !== undefined && current) {
      const cue = cards[Number(data.stCue)];
      if (!cue) return;
      const clip = current;
      const outcome = await seekClipOutcome(clip.id, cue[0][0] / 1000);
      if (current !== clip || events.signal.aborted) return;
      if (!outcome.ok) message.value = outcome.status;
      sync();
    } else if (data.stOpen) {
      document.querySelector<HTMLButtonElement>(`#layer-switch [data-layer="${data.stOpen}"]`)?.click();
    } else if (data.stSource) {
      source = data.stSource;
      for (const item of desk.querySelectorAll<HTMLElement>("[data-st-source]")) {
        item.setAttribute("aria-pressed", String(item === button));
      }
      update(clips, true);
    } else if (action === "play") {
      togglePlayback();
    } else if (action === "restart" && current) {
      await seekClipFraction(current.id, 0);
    } else if (data.enqueue || action === "enqueue") {
      const clip = data.enqueue ? clips.find(clip => clip.id === data.enqueue) : current;
      if (!clip) return;
      queue.push(clip.id);
      message.value = "Queued · " + clip.title;
      update(clips, true);
    } else if (data.remove !== undefined) {
      queue.splice(Number(data.remove), 1);
      message.value = "Removed from queue";
      update(clips, true);
    } else if (data.load || action === "next") {
      const id = data.load ?? queue.shift();
      const clip = clips.find(item => item.id === id);
      if (!clip) return;
      await select(clip);
      if (current?.id !== id || events.signal.aborted) return;
      message.value = play.disabled ? status.textContent ?? "Audio unavailable" : "Loaded · " + clip.title;
      if (action === "next") {
        update(clips, true);
        await seekClipFraction(clip.id, 0);
        if (current?.id === id && !isClipPlaying(clip.id)) togglePlayback();
      }
    }
  }, { signal: events.signal });
  seek.addEventListener("input", () => {
    if (current) void seekClipFraction(current.id, Number(seek.value) / 1000);
  }, { signal: events.signal });
  download.addEventListener("click", (event) => {
    event.preventDefault();
    const clip = current;
    if (!clip?.mp4) return;
    void actions.loadSaved(clip.mp4).then((blob) => {
      if (!blob) {
        if (current?.id === clip.id) status.textContent = "Saved video unavailable.";
        return;
      }
      const link = document.createElement("a");
      const url = URL.createObjectURL(blob);
      link.href = url;
      link.download = `${clip.id}.mp4`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30000);
    });
  }, { signal: events.signal });
  download.href = "#";

  return {
    update,
    dispose() {
      preview.remove();
      delete captionAxes.cube;
      captionAxes.clips.clear();
      delete captionAxes.video;
      visibility.disconnect();
      events.abort();
      selection?.abort();
      cancelAnimationFrame(frame);
      unbindVideoCube();
    },
  };
}
