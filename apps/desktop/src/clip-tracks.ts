import { pauseClip, releaseDetachedTransports, renderTransport } from "./playback";

interface ActorTrack {
  actorId: string;
  label: string;
  voice: string;
  url: string;
  sha256: string;
  duration: number;
  bytes: number;
}
interface ClipTracks { tracks: ActorTrack[]; reason?: string; transcriptSha256?: string; }
let manifest: Promise<Record<string, ClipTracks>> | undefined;
let loadTrack: (path: string) => Promise<Blob | null> = async () => {
  throw new Error("Actor recordings require the installed desktop audio listener.");
};
const views = new Set<{ root: HTMLElement; dispose: () => void }>();

export { loadTrack as loadLibraryAudio };
export function setActorTrackLoader(loader: typeof loadTrack): void { loadTrack = loader; }
export function releaseDetachedActorTracks(): void {
  for (const view of [...views]) if (!view.root.isConnected) view.dispose();
}

async function catalog(): Promise<Record<string, ClipTracks>> {
  return manifest ??= fetch("/library/actor-tracks.json").then(async response => {
    if (!response.ok) throw new Error("Actor track catalog unavailable.");
    const data = await response.json();
    if (data.schemaVersion !== 1 || !data.clips || typeof data.clips !== "object") throw new Error("Invalid actor track catalog.");
    for (const [clipId, clip] of Object.entries(data.clips as Record<string, ClipTracks>)) {
      if (!/^[a-z0-9_-]+$/.test(clipId) || !Array.isArray(clip.tracks)) throw new Error("Invalid actor track list.");
      const transcript = clip.transcriptSha256 ?? "";
      if (clip.tracks.length && !/^[a-f0-9]{64}$/.test(transcript)) throw new Error("Missing actor transcript digest.");
      const ids = new Set<string>();
      for (const track of clip.tracks) {
        if (!/^[a-z][a-z0-9_]*$/.test(track.actorId) || ids.has(track.actorId) ||
            typeof track.label !== "string" || !track.label || track.label.length > 80 ||
            typeof track.voice !== "string" || !/^[a-f0-9]{64}$/.test(track.sha256) ||
            typeof track.url !== "string" ||
            !track.url.startsWith(`/library/voice-samples/actor-tracks/${clipId}/${track.actorId}-`) ||
            !/^\/library\/voice-samples\/actor-tracks\/[a-z0-9_-]+\/[a-z0-9_]+-[a-f0-9]{12}-[a-f0-9]{12}\.wav$/.test(track.url) ||
            !track.url.endsWith(`-${transcript.slice(0, 12)}.wav`) ||
            !Number.isFinite(track.duration) || track.duration <= 0 || track.duration > 7200 ||
            !Number.isSafeInteger(track.bytes) || track.bytes <= 44 || track.bytes > 64 * 1024 * 1024) {
          throw new Error("Invalid actor recording.");
        }
        ids.add(track.actorId);
      }
    }
    return data.clips;
  }).catch(error => { manifest = undefined; throw error; });
}

export function renderClipTracks(
  clipId: string, title: string, originalUrl: string | undefined, originalDuration: number | undefined,
  selected: (actor: boolean) => void,
): HTMLElement {
  const root = document.createElement("section"); root.className = "clip-actor-tracks";
  const label = document.createElement("label"); label.hidden = true;
  const picker = document.createElement("select"); picker.setAttribute("aria-label", `${title} recording track`);
  picker.append(new Option("Original recording", "")); picker.disabled = true; label.append(picker);
  const status = document.createElement("p"); status.className = "ve-help"; status.setAttribute("role", "status");
  const transport = document.createElement("div");
  const original = renderTransport(clipId, originalUrl, originalDuration, { label: title });
  transport.append(original);
  root.append(label, transport, status);
  let tracks: ActorTrack[] = [], sequence = 0, blobUrl = "", installedActor = "", installedClip = clipId;
  const view = { root, dispose: () => {
    sequence++; pauseClip(installedClip);
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    views.delete(view);
    releaseDetachedTransports();
  } };
  views.add(view);
  void catalog().then(entry => {
    if (!root.isConnected) return;
    tracks = entry[clipId]?.tracks ?? [];
    picker.append(...tracks.map(track => new Option(`${track.label} - ${track.duration.toFixed(1)}s`, track.actorId)));
    picker.disabled = !tracks.length;
    label.hidden = !tracks.length;
    const facts = root.closest(".library-tile")?.querySelector(".clip-facts");
    (facts ?? root).append(tracks.length ? `${tracks.length} synthetic Kokoro performances of the source transcript.`
      : entry[clipId]?.reason ?? "Only the original recording is available because the exact transcript is missing.");
  }).catch(error => { if (root.isConnected) status.textContent = String(error); });
  picker.addEventListener("change", () => {
    const request = ++sequence, actor = picker.value;
    pauseClip(installedClip);
    void (async () => {
      try {
        const track = tracks.find(row => row.actorId === actor);
        if (actor && !track) throw new Error("Actor recording not found.");
        let nextUrl = "", nextClip = clipId, nextTransport: HTMLElement;
        if (track) {
          status.textContent = `Loading ${track.label}'s recording...`;
          const blob = await loadTrack(track.url);
          if (request !== sequence || !root.isConnected) return;
          if (!blob || blob.size !== track.bytes) throw new Error("Actor recording missing or incomplete.");
          const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
          if (request !== sequence || !root.isConnected) return;
          const hash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
          if (hash !== track.sha256) throw new Error("Actor recording integrity check failed.");
          nextUrl = URL.createObjectURL(blob); nextClip = `actor-track-${clipId}-${actor}`;
          nextTransport = renderTransport(nextClip, nextUrl, track.duration, { reportUserPlay: false, profile: { id: "persona:" + track.actorId, name: track.label, voice: track.voice }, label: `${title} - ${track.label}` });
        } else nextTransport = original;
        // The strip and the cube listen to this exact audio element.
        original.hidden = Boolean(track);
        transport.replaceChildren(...(track ? [original, nextTransport] : [original]));
        releaseDetachedTransports();
        if (blobUrl) URL.revokeObjectURL(blobUrl);
        blobUrl = nextUrl; installedActor = actor; installedClip = nextClip; root.dataset.actorId = actor;
        selected(Boolean(track));
        status.textContent = track ? "Spectrogram available on the original recording." : "";
      } catch (error) {
        if (request !== sequence || !root.isConnected) return;
        picker.value = installedActor; status.textContent = error instanceof Error ? error.message : String(error);
      }
    })();
  });
  return root;
}
