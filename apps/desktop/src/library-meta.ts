import { surfaceUiError } from "./play-control";

export interface AgentProfile { id: string; name: string; voice?: string }
interface VoiceTurn { start: number; end: number; profile: AgentProfile }
export const recordingProfiles = new Map<string, { speakers: AgentProfile[]; turns: VoiceTurn[] }>();

export interface HarvestedNames {
  semantic: string;
  face: string;
  source: "filename" | "sidecar" | "filename-only";
}

export async function harvestNames(wavUrl: string, sidecarUrl?: string, storedProfile?: Record<string, unknown>): Promise<HarvestedNames> {
  const file = decodeURIComponent(wavUrl.split("/").pop() || wavUrl);
  const stem = file.replace(/\.(wav|mp4|webm|mov)$/i, "");
  const face = stem.replace(/[_-]+/g, " ").trim() || stem;
  let semantic = face;
  let source: HarvestedNames["source"] = "filename";
  if (sidecarUrl || storedProfile) {
    try {
      const response = sidecarUrl && !storedProfile ? await fetch(sidecarUrl) : undefined;
      if (storedProfile || response?.ok) {
        const data = storedProfile ?? await response!.json();
        const meta: Record<string, unknown> = data.agentProfile && typeof data.agentProfile === "object"
          ? { ...data, ...data.agentProfile } : data;
        const engine = typeof meta.engine === "string" ? meta.engine : "";
        const speakers = new Map<string, AgentProfile>();
        const timeline: VoiceTurn[] = [];
        const cast = Array.isArray(meta.speakers) ? meta.speakers : [];
        for (const person of cast) {
          if (typeof person?.persona !== "string" || !person.persona.trim()) continue;
          const name = person.persona.trim();
          speakers.set(name, { id: "persona:" + name.toLowerCase(), name, voice: typeof person.voice === "string" ? person.voice : undefined });
        }
        if (meta.voices && typeof meta.voices === "object") {
          for (const item of Object.values(meta.voices)) {
            if (typeof item?.name !== "string" || !item.name.trim()) continue;
            const name = item.name.trim();
            speakers.set(name, { id: "persona:" + name.toLowerCase(), name });
          }
        }
        const segments = Array.isArray(meta.segments) ? meta.segments : [];
        const rows = segments.length ? segments : Array.isArray(meta.turns) ? meta.turns : [];
        let cursor = 0;
        for (const row of rows) {
          const person = cast[row?.speaker_idx];
          const name = person?.persona ?? row?.name ?? row?.speaker;
          const voice = person?.voice ?? row?.voice;
          const start = segments.length ? row?.start_s : cursor;
          const end = segments.length ? row?.end_s : cursor + row?.duration_s;
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < cursor || end <= start) {
            timeline.length = 0;
            break;
          }
          const gap = meta.turn_gap_s ?? meta.gap_s;
          cursor = end + (!segments.length && typeof gap === "number" && Number.isFinite(gap) && gap > 0 ? gap : 0);
          if (typeof name !== "string" || !name.trim()) continue;
          const id = person?.persona || row?.name ? "persona:" + name.trim().toLowerCase() : wavUrl + "#" + name;
          const profile = { id, name, voice: typeof voice === "string" ? voice : undefined };
          speakers.set(name, profile);
          timeline.push({ start, end, profile });
        }
        if (speakers.size) recordingProfiles.set(wavUrl, { speakers: [...speakers.values()], turns: timeline });
        const words = typeof meta.n_words === "number" ? `${meta.n_words} words` : "";
        const turns = typeof meta.n_turns === "number" ? `${meta.n_turns} turns` : "";
        const harvested = [engine, turns, words].filter((part) => part.length > 0).join(" · ");
        if (harvested) {
          semantic = harvested;
          source = "sidecar";
        }
      }
    } catch (error) {
      surfaceUiError(error, "sidecar harvest");
      source = "filename-only";
    }
  }
  return { semantic, face, source };
}

export function applyClipNames(tile: HTMLElement, semantic?: string, face?: string): void {
  if (face && face.trim()) {
    tile.dataset.faceName = face.trim();
    tile.querySelectorAll("h2").forEach((node) => {
      node.textContent = face.trim();
    });
  }
  if (semantic && semantic.trim()) {
    tile.dataset.semanticName = semantic.trim();
    const line = tile.querySelector<HTMLElement>(".semantic-name");
    if (line) line.textContent = semantic.trim();
  }
}
