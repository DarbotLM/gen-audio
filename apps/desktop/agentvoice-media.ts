import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";

type Medium = { role: string; path: string; sha256: string };
type Preview = { file: string; source_wav_sha256: string; source_image_sha256: string; preview_sha256: string; method?: string; source_cube_sha256?: string };
type VoiceAudio = { url: string; preview: boolean; bitdot?: boolean };

/** Index only the audio actually staged for this build. The source catalog also describes absent WAVs. */
export function agentVoiceAudio(library: string): Record<string, VoiceAudio> {
  const result: Record<string, VoiceAudio> = {};
  const catalog = JSON.parse(readFileSync(resolve(library, "agentvoice/assets.json"), "utf8")) as {
    voices: { clip_uid?: string; spectrogram_uid?: string; cube_uid?: string }[];
    assets: { uid: string; media: Medium[] }[];
  };
  const assets = new Map(catalog.assets.map(asset => [asset.uid, asset.media]));
  const previewDir = "agentvoice/previews/";
  const manifest = resolve(library, previewDir, "manifest.json");
  const previews: Preview[] = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).clips : [];
  const checked = (name: string, expected: string): boolean => {
    const path = resolve(library, name);
    if (!path.startsWith(resolve(library) + sep)) throw new Error("Invalid AgentVoice media path: " + name);
    if (!existsSync(path)) return false;
    if (createHash("sha256").update(readFileSync(path)).digest("hex") !== expected) {
      throw new Error("AgentVoice media hash mismatch: " + name);
    }
    return true;
  };
  for (const voice of catalog.voices) {
    if (!voice.clip_uid) continue;
    const wav = assets.get(voice.clip_uid)?.find(m => m.role === "wav");
    if (!wav) continue;
    if (checked(wav.path, wav.sha256)) {
      result[voice.clip_uid] = { url: "/library/" + wav.path, preview: false };
      continue;
    }
    const image = assets.get(voice.spectrogram_uid ?? "")?.find(m => m.role === "spectrogram_png");
    const preview = previews.find(p => p.source_wav_sha256 === wav.sha256 && p.source_image_sha256 === image?.sha256);
    if (image && preview && checked(image.path, image.sha256) && checked(previewDir + preview.file, preview.preview_sha256)) {
      const bitdot = preview.method === "inverse-hdr-voice-v1";
      if (bitdot) {
        const cube = assets.get(voice.cube_uid ?? "")?.find(m => m.role === "cube_json");
        if (!cube || cube.sha256 !== preview.source_cube_sha256 || !checked(cube.path, cube.sha256)) {
          throw new Error("Bitdot preview does not match its source cube: " + preview.file);
        }
      }
      result[voice.clip_uid] = { url: "/library/" + previewDir + preview.file, preview: true, bitdot };
    }
  }
  return result;
}
