// AgentVoice tab + "Audio" rename. The tab strip, slide order and layer map are
// read from the shipped sources; the voice count and per-voice spectrogram/cube
// come from the committed catalog (public/library/agentvoice/assets.json), which
// `python -m gen_audio.cli.agent_voices import` writes from a Yumlog Studio
// agent-voices.json. Nothing here is a hand-written voice list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  agentVoiceModels,
  appearanceOffset,
  clock,
  pageCount,
  summaryLine,
  type AgentVoiceCatalogDoc,
} from "../src/agentvoice.ts";
import { SLIDE_SCHEMAS, layerForSlide, slideForLayer } from "../src/render.ts";

const repo = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const CATALOG = repo("apps/desktop/public/library/agentvoice/assets.json");

test("viewport tabs include Agent Voice Models, AgentVoice, Audio, Plugins, Video, and Cube", () => {
  const html = readFileSync(repo("apps/desktop/index.html"), "utf8");
  const strip = html.slice(html.indexOf('id="layer-switch"'), html.indexOf("</div>", html.indexOf('id="layer-switch"')));
  const tabs = [...strip.matchAll(/data-layer="([a-z]+)"[^>]*>([^<]+)</g)].map((m) => [m[1], m[2].trim()]);
  assert.deepEqual(tabs, [
    ["models", "Agent Voice Models"],
    ["agentvoice", "AgentVoice"],
    ["audio", "Audio"],
    ["connectors", "Plugins"],
    ["video", "Video"],
    ["cube", "Cube"],
  ]);
});

test("committed AgentVoice catalog: one tile per source voice; every voice with audio has a spectrogram and a cube", () => {
  assert.ok(existsSync(CATALOG), "public/library/agentvoice/assets.json is missing; run python -m gen_audio.cli.agent_voices import");
  const doc = JSON.parse(readFileSync(CATALOG, "utf8")) as AgentVoiceCatalogDoc;
  const expected = doc.sources.reduce((sum, source) => sum + source.voice_count, 0);
  assert.ok(expected > 0);
  const models = agentVoiceModels(doc);
  assert.equal(models.length, expected, "tile count must equal the Yumlog source voice_count");
  const withAudio = models.filter((model) => model.status === "ok");
  assert.ok(withAudio.length > 0, "no voice has audio");
  for (const model of withAudio) {
    assert.ok(model.spectrogram, `${model.alias} has audio but no spectrogram`);
    assert.ok(model.cube, `${model.alias} has audio but no cube`);
    assert.equal(model.segments.length, model.appearances.length, `${model.alias} segment/appearance mismatch`);
    assert.ok(model.cube.media.some((item) => item.role === "cube_json"));
  }
  for (const model of models.filter((m) => m.status !== "ok")) assert.ok(model.reason.length > 0);
});
