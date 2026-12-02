// Cube tab Compare mode: the Misaki Library cube (library_r4) beside the same
// WAV's pipeline_r2 cube, driven by ONE clock. Uses the committed cube JSON
// files and asset envelopes from public/library (real data, no fixtures).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  checkPair,
  layerMethodOf,
  LAYER_METHOD_LABELS,
  paneHeading,
  sideFromDoc,
  sliceReadout,
  slicesAt,
  sharedAxes,
  type CompareSide,
} from "../src/cube-compare.ts";

const LIBRARY = fileURLToPath(new URL("../public/library/", import.meta.url));
const read = (name: string) => JSON.parse(readFileSync(`${LIBRARY}${name}`, "utf8"));
const MISAKI = "library_genaid_full_misaki_kokoro_cube3d.json";
const MISAKI_R2 = "library_genaid_full_misaki_kokoro_pipeline_r2_cube3d.json";
const BITDOT = "library_bitdot_braille_vibevoice_cube3d.json";
const BITDOT_R2 = "library_bitdot_braille_vibevoice_pipeline_r2_cube3d.json";

const assets: Array<{ kind: string; media: Array<{ role: string; path: string }>; fields: Record<string, unknown>; provenance?: { params?: Record<string, unknown> } }> =
  read("assets.json").assets;
function envelopeSha(jsonName: string): string {
  const cube = assets.find((asset) => asset.kind === "cube_ihdr" && asset.media.some((m) => m.role === "cube_json" && m.path === jsonName));
  assert.ok(cube, `assets.json has a cube_ihdr for ${jsonName}`);
  return String(cube.fields.source_sha256);
}

// cubeview/playback touch the DOM only through querySelector and rAF.
const frames: Array<() => void> = [];
const globals = globalThis as unknown as Record<string, unknown>;
globals.document = { querySelector: () => null, querySelectorAll: () => [] };
globals.window = {
  requestAnimationFrame: (callback: () => void) => {
    frames.push(callback);
    return frames.length;
  },
  cancelAnimationFrame: () => {},
};
globals.fetch = async (url: string) => {
  const name = String(url).replace(/^\/library\//, "");
  try {
    const body = readFileSync(`${LIBRARY}${name}`, "utf8");
    return { ok: true, status: 200, json: async () => JSON.parse(body) };
  } catch {
    return { ok: false, status: 404, json: async () => null };
  }
};
/** Run the frame the live cube clock queued (one rAF tick). */
function tick(): void {
  const pending = frames.splice(0);
  for (const callback of pending) callback();
}

function side(name: string): CompareSide {
  const result = sideFromDoc(`/library/${name}`, read(name), envelopeSha(name));
  assert.equal(typeof result, "object", String(result));
  return result as CompareSide;
}

test("layer methods are read from the cube JSON, never guessed", () => {
  assert.equal(layerMethodOf(read(MISAKI)), `library_r${read(MISAKI).cube_revision}`);
  assert.equal(layerMethodOf({ provenance: { layer_method: "library_r3" } }), "library_r3");
  assert.equal(layerMethodOf({ provenance: { layer_method: "library_r4" } }), "library_r4");
  assert.equal(layerMethodOf(read(MISAKI_R2)), "pipeline_r2");
  // Every Library cube names its method in provenance.
  const kokoro = read("library_kokoro_onnx_cube3d.json");
  assert.equal(layerMethodOf(kokoro), `library_r${kokoro.cube_revision}`);
  // Never guessed: a JSON that records no method is unknown, layer_score or not.
  assert.equal(layerMethodOf({ layer_score: 0.25 }), null);
  assert.equal(layerMethodOf({ provenance: { layer_method: "pipeline_r9" } }), null);
  assert.equal(LAYER_METHOD_LABELS.library_r3, "Library formulas, rev 3");
  assert.equal(LAYER_METHOD_LABELS.pipeline_r2, "Pipeline formulas, rev 2 (PR #4)");
});

test("a mismatched source_sha256 is refused", () => {
  const left = side(MISAKI);
  const other = side(BITDOT_R2);
  const verdict = checkPair(left, other);
  assert.equal(verdict.ok, false);
  assert.match((verdict as { reason: string }).reason, /different WAVs/);
  // The JSON's own sha must agree with its envelope's.
  const forged = { ...read(MISAKI_R2), source_sha256: "0".repeat(64) };
  assert.match(String(sideFromDoc(`/library/${MISAKI_R2}`, forged, envelopeSha(MISAKI_R2))), /asset envelope says/);
  // A library_r3 JSON records its WAV's sha (#5 E4), so it matches without the envelope;
  // a cube JSON with no sha and no envelope cannot be matched.
  assert.equal((sideFromDoc(`/library/${MISAKI}`, read(MISAKI), null) as CompareSide).sourceSha256, read(MISAKI).source_sha256);
  const { source_sha256: _dropped, ...noSha } = read(MISAKI);
  assert.match(String(sideFromDoc(`/library/${MISAKI}`, noSha, null)), /no source_sha256/);
});

test("assets.json: comparison cubes are real cube_ihdr envelopes of the same WAV, never the clip's own cube", () => {
  const compare = assets.filter((asset) => asset.kind === "cube_ihdr" && asset.provenance?.params?.layer_method === "pipeline_r2");
  assert.equal(compare.length, 2);
  for (const envelope of compare) {
    const roles = envelope.media.map((m) => m.role).sort();
    assert.deepEqual(roles, ["cube_json", "cube_png"], "B2: a real cube carries cube_json and cube_png");
    const json = envelope.media.find((m) => m.role === "cube_json")!.path;
    assert.equal(read(json).source_sha256, envelope.fields.source_sha256);
    assert.equal(read(json).layer_method, "pipeline_r2");
  }
});
