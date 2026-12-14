import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Plugin } from "vite";
import { SAMPLED_PERSONA_IDS } from "./src/catalog.ts";

/** Package only the individual WAVs identified by the casting manifest. */
export function voiceProfiles(directory?: string): Plugin {
  const sampleRoot = resolve(import.meta.dirname, "public", "library", "persona-samples");
  const samples = JSON.parse(readFileSync(join(sampleRoot, "manifest.json"), "utf8"));
  const agentVoices = JSON.parse(readFileSync(resolve(import.meta.dirname, "public", "library", "agentvoice", "assets.json"), "utf8"));
  const sampleIds = [...SAMPLED_PERSONA_IDS, ...agentVoices.voices.map((voice: { alias: string }) => voice.alias)];
  for (const personaId of sampleIds) {
    const sample = samples[personaId];
    if (!sample || sample.kind !== "synthesized" || sample.engine !== "kokoro_onnx" ||
        sample.url !== `/library/persona-samples/${personaId}.wav` ||
        createHash("sha256").update(readFileSync(join(sampleRoot, personaId + ".wav"))).digest("hex") !== sample.sha256) {
      throw new Error("Invalid recorded persona sample: " + personaId);
    }
  }
  const cubes: Record<string, unknown> = Object.create(null);
  for (const { alias } of agentVoices.voices) {
    const cube = JSON.parse(readFileSync(join(sampleRoot, alias + ".cube.json"), "utf8"));
    if (cube.source_sha256 !== samples[alias].sha256 || cube.full_grid?.shape?.[0] !== 8 ||
        cube.cube_covers_s !== cube.duration_s || cube.wavUrl !== samples[alias].url) {
      throw new Error("Check casting cubes with python scripts/cube_revision.py agentvoice for " + alias);
    }
    cubes[alias] = { url: cube.wavUrl, cube: cube.wavUrl.replace(/\.wav$/, ".cube.json"),
      duration: cube.duration_s, uid: cube.derived_from[0] };
  }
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
    config: () => ({ define: { __AGENTVOICE_PROFILES__: JSON.stringify(profiles), __AGENTVOICE_CUBES__: JSON.stringify(cubes) } }),
    generateBundle() {
      for (const [url, source] of files) this.emitFile({ type: "asset", fileName: url.slice(1), source });
    },
    configureServer(server) {
      let rendering = false;
      server.middlewares.use("/api/voice-sample", (req, res, next) => {
        if (req.method !== "POST") return next();
        const host = req.headers.host ?? "";
        if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) ||
            (req.headers.origin && req.headers.origin !== `http://${host}`)) {
          res.statusCode = 403; res.end("Voice synthesis requires the local app origin"); return;
        }
        if (rendering) { res.statusCode = 429; res.end("A voice sample is already rendering"); return; }
        let body = "", oversized = false;
        req.setEncoding("utf8");
        req.on("data", chunk => {
          if (oversized) return;
          body += chunk;
          if (body.length > 8000) { oversized = true; res.statusCode = 413; res.end("Voice sample request too large"); }
        });
        req.on("end", () => {
          if (oversized) return;
          void (async () => {
            let work: string | undefined;
            try {
              const { engine, personaId, text, delivery, energy } = JSON.parse(body);
              if (!sampleIds.includes(personaId) ||
                  !["kokoro_onnx", "kokoro_dayour"].includes(engine) ||
                  typeof text !== "string" || !text.trim() || text.length > 500 ||
                  !["neutral", "happy", "tired", "energetic"].includes(delivery) ||
                  typeof energy !== "number" || !Number.isFinite(energy) || energy < -1 || energy > 1) {
                res.statusCode = 400; res.end("Invalid voice sample controls"); return;
              }
              if (rendering) { res.statusCode = 429; res.end("A voice sample is already rendering"); return; }
              rendering = true;
              const repo = resolve(import.meta.dirname, "..", "..");
              const runtime = JSON.parse(await readFile(join(repo, "scripts", "runtime.json"), "utf8"));
              const parent = join(repo, "artifacts", "runtime");
              await mkdir(parent, { recursive: true });
              work = await mkdtemp(join(parent, "voice-sample-"));
              const output = join(work, "sample.wav");
              const python = process.env.GEN_AUDIO_PYTHON || resolve(repo, ...runtime.paths.python.split(/[\\/]/));
              await promisify(execFile)(python, [join(repo, "scripts", "synth_kokoro_onnx.py"),
                "--engine", engine, `--text=${text}`, `--persona=${personaId}`, "--delivery", delivery, "--energy", String(energy),
                "--improve", "--cleanup-profile", "agentvoice_24k", "-o", output],
              { cwd: repo, timeout: 120000, maxBuffer: 128 * 1024, windowsHide: true });
              const receipt = JSON.parse(await readFile(join(work, "sample.json"), "utf8"));
              const wav = await readFile(output);
              res.setHeader("Content-Type", "audio/wav");
              res.setHeader("Content-Length", wav.length);
              res.setHeader("X-Voice-Sample", encodeURIComponent(JSON.stringify(receipt.voiceSample)));
              res.end(wav);
            } catch (error) {
              if (!res.writableEnded) {
                res.statusCode = 503;
                const failure = error as { stderr?: string; message?: string };
                res.end((failure.stderr || failure.message || "Local speech synthesis unavailable").slice(-1000));
              }
            } finally {
              if (work) await rm(work, { recursive: true, force: true });
              rendering = false;
            }
          })();
        });
      });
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
