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

  function sync() {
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
    if (seconds !== lastTime) {
      lastTime = seconds;
      setVideoCubeTime(seconds);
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
    selection = new AbortController();
    const { signal } = selection;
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
    for (const event of ["loadedmetadata", "play", "pause", "ended", "seeking", "seeked", "timeupdate"]) {
      audio?.addEventListener(event, sync, { signal });
    }
    audio?.addEventListener("error", () => {
      status.textContent = `${clip.title} · Audio unavailable.`;
    }, { signal });
    status.textContent = `${clip.title} · ${audioStatus || (audio?.src ? cubeStatus : "Audio unavailable.")}`;
    sync();
  }

  function update(next: VideoClip[]) {
    if (JSON.stringify(clips) === JSON.stringify(next)) return;
    clips = next;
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
      events.abort();
      selection?.abort();
      cancelAnimationFrame(frame);
      unbindVideoCube();
    },
  };
}
