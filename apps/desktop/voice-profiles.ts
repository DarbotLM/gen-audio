import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";

/** Package only the individual WAVs identified by the casting manifest. */
export function voiceProfiles(directory?: string): Plugin {
  const profiles: Record<string, unknown> = Object.create(null);
  const files = new Map<string, Buffer>();
  if (directory) {
    const records = JSON.parse(readFileSync(join(directory, "casting.json"), "utf8"));
    if (!Array.isArray(records)) throw new Error("Expected a list of voice profiles");
    for (const { alias, direction, text, engine, voice, sha256, measurements } of records) {
      if (typeof alias !== "string" || !/^[a-z][a-z0-9_]*$/.test(alias) || alias in profiles ||
          ![direction, text, engine, voice].every(value => typeof value === "string" && value.trim()) ||
          !Number.isFinite(measurements?.duration_s) || measurements.duration_s <= 0) {
        throw new Error("Invalid voice profile: " + alias);
      }
      const wav = readFileSync(join(directory, alias + ".wav"));
      if (createHash("sha256").update(wav).digest("hex") !== sha256) throw new Error("Voice profile hash mismatch: " + alias);
      const url = "/library/voice-profiles/" + alias + "-" + sha256.slice(0, 12) + ".wav";
      profiles[alias] = { url, direction, text, engine, voice, duration: measurements.duration_s };
      files.set(url, wav);
    }
  }
  return {
    name: "agent-voice-profiles",
    config: () => ({ define: { __AGENTVOICE_PROFILES__: JSON.stringify(profiles) } }),
    generateBundle() {
      for (const [url, source] of files) this.emitFile({ type: "asset", fileName: url.slice(1), source });
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const wav = files.get(req.url?.split("?")[0] ?? "");
        if (!wav) return next();
        res.setHeader("Content-Type", "audio/wav");
        res.setHeader("Content-Length", wav.length);
        res.end(wav);
      });
    },
  };
}
