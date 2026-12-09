import type { VoiceSourceInfo } from "./voice-store";

export interface PerformanceSample extends VoiceSourceInfo {
  url: string;
  sha256: string;
  bytes: number;
  duration: number;
}
export interface DesignedActor {
  label: string;
  description: string;
  designSha256: string;
  base: PerformanceSample;
  performances: Record<string, PerformanceSample>;
}
let catalog: Promise<Record<string, DesignedActor>> | undefined;
let expires = 0;
let completed = 0;
let loadProgress: (path: string) => Promise<Blob | null> = async () => null;
export function setPerformanceCatalogLoader(loader: typeof loadProgress): void { loadProgress = loader; }
export function performanceGenerationProgress(): number { return completed; }

export async function designedActor(id: string): Promise<DesignedActor | undefined> {
  if (Date.now() >= expires) catalog = undefined;
  if (!catalog) expires = Date.now() + 15000;
  const actors = await (catalog ??= fetch("/library/actor-performances.json").then(async response => {
    let data: { schemaVersion?: number; complete?: boolean; actors?: Record<string, DesignedActor> };
    const raw = await response.text();
    if (response.status === 404 || (response.ok && /^<!doctype html\b/i.test(raw.trimStart()))) {
      const progress = await loadProgress("/library/voice-samples/designed-actors/generation-state.json");
      if (!progress) return {};
      data = JSON.parse(await progress.text()) as typeof data;
    } else {
      if (!response.ok) throw new Error("Generated actor catalog unavailable");
      data = JSON.parse(raw) as typeof data;
      if (data.complete !== true) {
        const progress = await loadProgress("/library/voice-samples/designed-actors/generation-state.json");
        if (progress) data = JSON.parse(await progress.text()) as typeof data;
        else return {};
      }
    }
    if (data.schemaVersion !== 1 || !data.actors || Object.keys(data.actors).length > 29 ||
        (data.complete === true && Object.keys(data.actors).length !== 29)) {
      throw new Error("Generated actor performances are incomplete");
    }
    const hashes = new Set<string>();
    for (const [id, actor] of Object.entries(data.actors)) {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(id) || !/^[a-f0-9]{64}$/.test(actor.designSha256) ||
          Object.keys(actor.performances).length !== Object.keys(LEGACY_PERFORMANCE_NAMES).length ||
          actor.base.sha256 !== actor.performances["Studio neutral"]?.sha256) throw new Error("Invalid actor performance set");
      for (const [name, sample] of Object.entries(actor.performances)) {
        if (!Object.hasOwn(LEGACY_PERFORMANCE_NAMES, name) || sample.delivery !== name ||
            sample.engine !== "qwen_voice_design" || sample.kind !== "synthesized" || sample.voice !== `designed-${id}` ||
            !sample.url.startsWith(`/library/voice-samples/designed-actors/${id}/`) ||
            !/^\/library\/voice-samples\/designed-actors\/[a-z0-9_]+\/[a-z0-9-]+\.wav$/.test(sample.url) ||
            !/^[a-f0-9]{64}$/.test(sample.sha256) || hashes.has(sample.sha256) ||
            !Number.isInteger(sample.bytes) || sample.bytes < 44 || sample.bytes > 64 * 1024 * 1024 ||
            !Number.isFinite(sample.duration) || sample.duration < 2 || sample.duration > 30) {
          throw new Error("Invalid generated actor sample");
        }
        hashes.add(sample.sha256);
      }
      // Playback must use the URL and metadata of the sample we just validated.
      actor.base = actor.performances["Studio neutral"];
    }
    completed = Object.keys(data.actors).length;
    expires = data.complete === true ? Infinity : Date.now() + 15000;
    return data.actors;
  }).catch(error => { catalog = undefined; throw error; }));
  return actors[id];
}

export const LEGACY_PERFORMANCE_NAMES: Readonly<Record<string, string>> = {
  "Studio neutral": "Studio neutral",
  "Upbeat collaborator": "Higher, brighter, energetic",
  "Quiet reassurance": "Soft and quiet",
  "Deep and resonant": "Deep and resonant",
  "Broadcast presenter": "Clear broadcast",
  "Warm storyteller": "Warm storyteller",
  "Technical guide": "Crisp and focused",
  "Patient insurance agent": "Airy and light",
};
