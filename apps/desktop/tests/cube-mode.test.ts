// Cube tab mode over MCP (rule 5): the Compare button and an agent's ui_cube
// go through one setter, and the state matches viewport_get. Contract shared
// with the Rust tests: schemas/examples/ui_cube.contract.json. The cubes are
// the committed library_r3 / pipeline_r2 JSON (real data, no fixtures).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseSemanticCube, projectSemanticCube, SEMANTIC_MAX_BYTES } from "../src/semantic-cube.ts";
import {
  CUBE_CONTROL_OP,
  MCP_DOWN,
  createCubeModeController,
  cubeModeRequest,
  cubeStateFrom,
  type CubeCompareState,
  type CubeModeEffects,
  type ToolReply,
} from "../src/cube-mode.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const LIBRARY = `${ROOT}apps/desktop/public/library/`;
const contract = JSON.parse(readFileSync(`${ROOT}schemas/examples/ui_cube.contract.json`, "utf8"));
const ENTER = contract.enter.state;
const EXIT = contract.exit.state;

type Envelope = { uid: string; kind: string; media: Array<{ role: string; path: string }>; fields: Record<string, unknown> };
const assets: Envelope[] = JSON.parse(readFileSync(`${LIBRARY}assets.json`, "utf8")).assets;
const byUid = (uid: string) => {
  const found = assets.find((asset) => asset.uid === uid);
  assert.ok(found, `assets.json has ${uid}`);
  return found;
};
const cubeUrl = (uid: string) => `/library/${byUid(uid).media.find((m) => m.role === "cube_json")!.path}`;
const sha = (uid: string) => String(byUid(uid).fields.source_sha256);

// cubeview touches the DOM only through querySelector and rAF.
const globals = globalThis as unknown as Record<string, unknown>;
globals.document = { querySelector: () => null, querySelectorAll: () => [] };
globals.window = { requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} };
globals.fetch = async (url: string) => {
  try {
    const body = readFileSync(`${LIBRARY}${String(url).replace(/^\/library\//, "")}`, "utf8");
    return { ok: true, status: 200, json: async () => JSON.parse(body) };
  } catch {
    return { ok: false, status: 404, json: async () => null };
  }
};

/** Window effects over the real cubeview: bind the clip's Library cube, then load the comparison cube. */
async function realEffects(log: string[]): Promise<CubeModeEffects & { cube: typeof import("../src/cubeview.ts") }> {
  const cube = await import("../src/cubeview.ts");
  return {
    cube,
    async enter(pair: CubeCompareState) {
      log.push(`enter ${pair.tileId}`);
      await cube.loadCube(cubeUrl(pair.left_cube_uid));
      const result = await cube.loadCompareCube(cubeUrl(pair.right_cube_uid), { primary: sha(pair.left_cube_uid), compare: sha(pair.right_cube_uid) });
      return result.ok ? { ok: true } : { ok: false, reason: result.reason };
    },
    exit() {
      log.push("exit");
      cube.exitCompare();
    },
  };
}

/** A stand-in for the MCP listener that answers with the contract states the Rust tests pin. */
function server(seqStart = 0) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let seq = seqStart;
  let state: unknown = EXIT;
  let cubeSeq = 0;
  const post = async (name: string, args: Record<string, unknown>): Promise<ToolReply> => {
    calls.push({ name, args });
    if (name === "viewport_get") return { body: { ok: true, cube_seq: cubeSeq, ...(state as object) } };
    if (name !== "ui_cube") return { error: `unknown tool ${name}` };
    if (args.mode === "single") state = EXIT;
    else if (args.mode === "compare" && (args.tileId === "lib-misaki-kokoro" || (args.tileId === undefined && state === ENTER))) state = ENTER;
    else return { error: `no comparison cube for ${String(args.tileId)} in assets.json` };
    cubeSeq = ++seq;
    return { body: { ok: true, op: "cube", seq: cubeSeq, args: state } };
  };
  return { post, calls };
}

test("the Compare button posts exactly the contract's ui_cube call; states parse strictly", () => {
  assert.deepEqual({ name: cubeModeRequest("compare", "lib-misaki-kokoro").name, arguments: cubeModeRequest("compare", "lib-misaki-kokoro").args }, contract.enter.call);
  assert.deepEqual({ name: cubeModeRequest("single").name, arguments: cubeModeRequest("single").args }, contract.exit.call);
  assert.deepEqual(cubeStateFrom(ENTER), ENTER);
  assert.deepEqual(cubeStateFrom(EXIT), EXIT);
  assert.equal(CUBE_CONTROL_OP, "cube");
  // viewport_get / the bus event must carry the field; a missing one is not "single".
  assert.equal(cubeStateFrom({ cube_mode: "single" }), null);
  assert.equal(cubeStateFrom({ cube_mode: "compare" }), null);
  assert.equal(cubeStateFrom({ cube_mode: "side-by-side", cube_compare: null }), null);
  const { right_method: _drop, ...noRight } = ENTER.cube_compare;
  assert.equal(cubeStateFrom({ cube_mode: "compare", cube_compare: noRight }), null);
  assert.equal(cubeStateFrom({ cube_mode: "compare", cube_compare: { ...ENTER.cube_compare, right_method: ENTER.cube_compare.left_method } }), null);
  assert.equal(cubeStateFrom({ cube_mode: "compare", cube_compare: { ...ENTER.cube_compare, clip_uid: "lib-misaki-kokoro" } }), null);
});

test("viewport_get resyncs the window; a reply without the cube fields is refused", async () => {
  const log: string[] = [];
  const fx = await realEffects(log);
  const mcp = server();
  await mcp.post("ui_cube", contract.enter.call.arguments); // an agent set Compare before this window opened
  const window = createCubeModeController(fx, mcp.post);
  const synced = await window.sync();
  assert.equal(synced.ok, true, JSON.stringify(synced));
  assert.deepEqual(window.state(), ENTER);
  assert.equal(fx.cube.isCompareOn(), true);
  // The bus replay of that same event is not drawn again.
  await window.applyControl(ENTER);
  assert.deepEqual(log, ["enter lib-misaki-kokoro"]);

  const omits = createCubeModeController(fx, async () => ({ body: { ok: true, cube_seq: 4, cube_mode: "compare" } }));
  const refused = await omits.sync();
  assert.equal(refused.ok, false);
  assert.match((refused as { reason: string }).reason, /no cube_mode \/ cube_compare/);
  const unregistered = createCubeModeController(fx, async (name) => ({ error: `unknown tool ${name}` }));
  assert.match(((await unregistered.request("compare", "lib-misaki-kokoro")) as { reason: string }).reason, /unknown tool ui_cube/);
  assert.match(((await unregistered.sync()) as { reason: string }).reason, /unknown tool viewport_get/);
});

test("main.ts wiring: the bus routes `cube` to the controller and the Compare button posts ui_cube (no local flag)", () => {
  const main = readFileSync(`${ROOT}apps/desktop/src/main.ts`, "utf8");
  assert.match(main, /event\.op === CUBE_CONTROL_OP\) \{\s*void cubeMode\.applyControl\(args\)/);
  const button = main.slice(main.indexOf('"#cube-compare-toggle")?.addEventListener'));
  assert.match(button.slice(0, 400), /cubeMode\.request\(next, cubeClipId \|\| null\)/);
  assert.doesNotMatch(main, /compareWanted/);
  // enterCompare runs only from the controller's enter effect.
  assert.equal(main.match(/\benterCompare\(/g)?.length, 2, "one definition and one call");
  assert.match(main, /return enterCompare\(pair\);/);
  assert.match(main, /cubeMode\.sync\(\)/);
});

function semanticDocument(count: number) {
  return { schema_version: "1.0.0", kind: "semantic_cube", layers: [{id:"metric",position:0.5}],
    records: Array.from({length:count}, (_,i) => ({id:`r${i}`})) };
}

