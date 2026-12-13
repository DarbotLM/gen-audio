import { ACOUSTIC_LAYERS } from "./acoustic-layers";
import {
  bindVideoCube, formatClock, setCubeCameraPreset, setCubeSpectrum, setVideoCube, setVideoCubeTime,
  setVideoLayer, setVideoProjection, setVideoSpectrum, unbindVideoCube, videoAvailableLayers, zoomCube,
  type CameraPreset,
} from "./cubeview";
import { waveformSpectrum } from "./video-spectrum";
import { getClipAudio, isClipPlaying, pauseClip, playClip, seekClipFraction } from "./playback";

export interface VideoClip {
  id: string;
  title: string;
  wav: string;
  cube: string;
  poster?: string;
  spectrum?: string;
  coverage?: number;
  duration?: number;
  saved?: boolean;
  mp4?: string;
}

interface VideoActions {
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
  const queue: string[] = [];
  const captions = desk.querySelector<HTMLElement>("[data-st-caption]")!;
  // Each card contains [start ms, end ms, spoken word] tuples for this recording.
  type Card = [number, number, string][];
  let cards: Card[] = [];
  let displayed: Card | undefined;
  type CaptionLibrary = { clips: { id: string; captionCards?: Card[] }[] };
  let library: Promise<CaptionLibrary> | undefined;
  let source = "all";
  let clips: VideoClip[] = [];
  let current: VideoClip | undefined;
  let selection: AbortController | undefined;
  let frame = 0;
  let lastTime = -1;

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
    clock.value = duration ? `${formatClock(seconds)} / ${formatClock(duration)}` : "";
    deckPlay.disabled = play.disabled;
    deckPlay.textContent = play.textContent;
    deckSeek.disabled = seek.disabled;
    if (!deckSeek.matches(":active")) deckSeek.value = seek.value;
    deckClock.value = clock.value;
    volume.disabled = rate.disabled = !audio;
    if (audio && !volume.matches(":active")) volume.value = String(Math.round(audio.volume * 100));
    if (audio) rate.value = String(audio.playbackRate);
    spectrumPanel.style.setProperty("--head", progress * 100 + "%");
    if (cards.length) {
      // Read the media clock directly so seeks, pauses and changes of speed stay in step.
      const ms = seconds * 1000;
      let low = 0, high = cards.length;
      while (low + 1 < high) {
        const mid = (low + high) >>> 1;
        const prior = cards[mid - 1];
        const change = Math.max(prior[prior.length - 1][1], cards[mid][0][0] - 180);
        if (ms < change) high = mid;
        else low = mid;
      }
      const card = cards[low];
      if (card !== displayed) {
        displayed = card;
        const words = document.createDocumentFragment();
        for (const [, , word] of card) {
          const span = document.createElement("span");
          span.textContent = word;
          if (words.childNodes.length) words.append(" ");
          words.append(span);
        }
        captions.replaceChildren(words);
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
    if (deckClock.dataset.time !== clock.value || deckClock.dataset.mode !== play.textContent) {
      deckClock.dataset.time = clock.value;
      deckClock.dataset.mode = play.textContent;
      desk.querySelector("[data-st-time]")!.textContent = formatClock(seconds);
      desk.querySelector('[data-st-widget="audio"]')!.textContent = formatClock(seconds);
      desk.querySelector("[data-st-state]")!.textContent = play.disabled ? "No audio" :
        audio?.ended ? "Ended" : !audio?.paused ? "Playing" : seconds ? "Paused" : "Ready";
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
    if (current?.id === clip.id && current.cube === clip.cube && current.wav === clip.wav && current.spectrum === clip.spectrum) {
      current = clip;
      download.hidden = !clip.mp4;
      return;
    }
    if (current && current.id !== clip.id && isClipPlaying(current.id)) pauseClip(current.id);
    current = clip;
    selection?.abort();
    desk.querySelector("[data-st-title]")!.textContent = clip.title;
    update(clips, true);
    selection = new AbortController();
    const { signal } = selection;
    cards = [];
    displayed = undefined;
    captions.textContent = "";
    const track = clip.saved && clip.wav.endsWith("/fitted.wav")
      ? actions.loadSaved(clip.wav.replace(/\/fitted\.wav$/, "/captions.json")).then(async blob =>
        blob && blob.size <= 2_000_000 ? JSON.parse(await blob.text()) : null)
      : (library ??= fetch("/library/manifest.json").then(response => {
          if (!response.ok) throw new Error("Clip manifest unavailable");
          return response.json() as Promise<CaptionLibrary>;
        })).then(data => data.clips.find(item => item.id === clip.id)?.captionCards);
    void track.then(data => {
      if (signal.aborted) return;
      let previous = 0;
      if (!Array.isArray(data) || !data.length) {
        captions.textContent = "No captions available";
        return;
      }
      for (const card of data) {
        if (!Array.isArray(card) || !card.length) throw new Error("Empty caption");
        for (const [start, end, word] of card) {
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < previous || end <= start ||
            typeof word !== "string" || !word.trim()) throw new Error("Invalid caption timing");
          previous = end;
        }
      }
      cards = data;
      sync();
    }).catch(() => {
      if (!signal.aborted) captions.textContent = "Captions unavailable";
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
      actions.loadAudio(clip).then(() => "", () => "Audio unavailable."),
    ]);
    if (signal.aborted) return;
    const audio = getClipAudio(clip.id);
    for (const event of ["loadedmetadata", "play", "pause", "ended", "seeking", "seeked", "timeupdate", "ratechange", "volumechange"]) {
      audio?.addEventListener(event, sync, { signal });
    }
    audio?.addEventListener("error", () => {
      status.textContent = `${clip.title} · Audio unavailable.`;
    }, { signal });
    status.textContent = `${clip.title} · ${audioStatus || (audio?.src ? cubeStatus : "Audio unavailable.")}`;
    sync();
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
          load.title = "Load " + clip.title;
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
          duration.textContent = length && Number.isFinite(length) ? formatClock(length) : "—";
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
    if (JSON.stringify(clips) === JSON.stringify(next)) return;
    clips = next;
    for (let i = queue.length - 1; i >= 0; i--) if (!clips.some(clip => clip.id === queue[i])) queue.splice(i, 1);
    update(clips, true);
    const selected = clips.find((clip) => clip.id === current?.id) ?? clips[0];
    const buttons = clips.map((clip) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "video-tile";
      button.dataset.clip = clip.id;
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
  desk.addEventListener("input", event => {
    const audio = current && getClipAudio(current.id);
    if (event.target === search) update(clips, true);
    if (event.target === volume && audio) audio.volume = volume.valueAsNumber / 100;
    if (event.target === rate && audio) audio.playbackRate = Number(rate.value);
    if (event.target === deckSeek && current) void seekClipFraction(current.id, deckSeek.valueAsNumber / 1000);
  }, { signal: events.signal });
  desk.addEventListener("click", async event => {
    const button = (event.target as Element).closest("button");
    if (!button) return;
    const data = button.dataset;
    const action = data.stAction;
    if (data.stOpen) {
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
      message.value = play.disabled ? "Audio unavailable" : "Loaded · " + clip.title;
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
      visibility.disconnect();
      events.abort();
      selection?.abort();
      cancelAnimationFrame(frame);
      unbindVideoCube();
    },
  };
}
