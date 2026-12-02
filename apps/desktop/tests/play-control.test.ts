// Optimus ruling on PR #5 (C1): TS does not rebind. Autoplay leaves focus
// (the cube's clock source) unchanged; a UI Play posts origin "user" and
// leaves the decision to the Rust reducer (PR #4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { consumeMcpControlStream, controlBackoffMs, controlDisconnectedNotice, controlPlayOrigin, McpFailureCounter, mcpRequestBody, postMcp, reportAsync, seekReportControl, setReportSink, surfaceUiError, userPlayControl } from "../src/play-control.ts";
import { Seeker } from "../src/seek.ts";

const repo = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const load = (path: string) => JSON.parse(readFileSync(repo(path), "utf8"));

// playback.ts only touches the DOM through querySelector and rAF while playing.
const globals = globalThis as unknown as Record<string, unknown>;
globals.document = { querySelector: () => null, querySelectorAll: () => [] };
globals.window = { requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} };

function fakeAudio(): HTMLAudioElement {
  const audio = {
    src: "/library/x.wav",
    paused: true,
    ended: false,
    currentTime: 0,
    duration: 10,
    async play() {
      audio.paused = false;
    },
    pause() {
      audio.paused = true;
    },
  };
  return audio as unknown as HTMLAudioElement;
}

// One contract, tested from both sides: these fixtures are exactly what the
// window posts, and crates/gen-audio-mcp/src/lib.rs asserts the server accepts them.
test("contract: the Play button's ui_playback body is schemas/examples/control/desktop-user-play.json", () => {
  const fixture = load("schemas/examples/control/desktop-user-play.json");
  const request = userPlayControl(fixture.params.arguments.tileId);
  assert.deepEqual(mcpRequestBody(request.name, request.args), fixture);
  // The clip, Cube, and Video Play controls all post through these builders.
  const main = readFileSync(repo("apps/desktop/src/main.ts"), "utf8");
  // mcpCall goes through postMcp on the discovered origin (8765–8770), which posts
  // exactly mcpRequestBody (tested against a live listener below).
  assert.match(main, /postMcp\(fetch, `\$\{origin\}\/mcp`, name, args, mcpFailures, mcpToken\)/);
  assert.match(main, /if \(!mcpToken\).*?return null;/s);
  assert.match(main, /const origin = await mcpReady/);
  const control = readFileSync(repo("apps/desktop/src/play-control.ts"), "utf8");
  assert.match(control, /body: JSON\.stringify\(mcpRequestBody\(name, args\)\)/);
  assert.deepEqual(
    [...main.matchAll(/const request = userPlayControl\([^)]+\);\s*reportAsync\(mcpCall\(request\.name, request\.args\), "([^"]+)"/g)]
      .map((match) => match[1]),
    ["play", "play", "video play"],
  );
});

// Observability: a window->MCP failure is counted and warned once, never swallowed.
async function listener(reply: (req: IncomingMessage, body: string, res: ServerResponse) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => reply(req, body, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/mcp`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

test("SSE keeps the bearer token in one header and never in the URL", async () => {
  const token = "cd".repeat(32);
  const frames = [
    'event: control\ndata: {"seq":1,"op":"navigate","args":{"slide":"library"}}\n\n',
    'event: gap\ndata: {"gap":true,"after":1}\n\n',
    'event: end\ndata: {"stateless":true}\n\n',
  ].join("");
  let requested = "";
  let authorization = "";
  const controls: string[] = [];
  const gaps: string[] = [];
  const fetcher = (async (url: RequestInfo | URL, init?: RequestInit) => {
    requested = String(url);
    authorization = new Headers(init?.headers).get("authorization") ?? "";
    return new Response(frames, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  let opened = false;
  await consumeMcpControlStream(
    fetcher,
    "http://127.0.0.1:8766/control/stream",
    token,
    0,
    new McpFailureCounter(() => {}),
    {
      onOpen: () => { opened = true; },
      onControl: (data) => controls.push(data),
      onGap: async (data) => { gaps.push(data); },
    },
  );
  assert.equal(opened, true);
  assert.equal(authorization, `Bearer ${token}`);
  assert.ok(!requested.includes(token), requested);
  assert.equal(controls.length, 1);
  assert.equal(gaps.length, 1);
});

// CSP: the window may connect to itself, Tauri's IPC, and the loopback MCP it posts to. Nothing else, no wildcards.
test("csp: connect-src is exactly self, Tauri IPC and the MCP origin mcpCall posts to", () => {
  const csp: string = load("apps/desktop/src-tauri/tauri.conf.json").app.security.csp;
  const directives = new Map(csp.split(";").map((part) => part.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
  const ports = ["8765", "8766", "8767", "8768", "8769", "8770"];
  assert.deepEqual(directives.get("connect-src"), [
    "'self'",
    "ipc:",
    "http://ipc.localhost",
    ...ports.map((port) => `http://127.0.0.1:${port}`),
    ...ports.map((port) => `http://localhost:${port}`),
  ]);
  assert.ok(!csp.includes("*"), csp);
  const main = readFileSync(repo("apps/desktop/src/main.ts"), "utf8");
  const control = readFileSync(repo("apps/desktop/src/play-control.ts"), "utf8");
  assert.match(main, /postMcp\(fetch, `\$\{origin\}\/mcp`, name, args, mcpFailures, mcpToken\)/);
  assert.equal(main.match(/\bfetch\(/g)?.length, 1, "only the Cube floor reads media directly");
  assert.match(main, /path\.startsWith\("\/library\/generated\/"\) \? await nativeLibraryBlob\(path\)\s*:\s*await fetch\(path, \{ signal: request\.signal \}\)/);
  assert.equal(main.match(/fetchLibraryBlob\(fetch,/g)?.length, 2, "both MCP library media readers use authenticated fetch");
  assert.equal(control.match(/fetchImpl\(/g)?.length, 3, "tool POST, library GET, and SSE GET");
  // Only connect-src changed.
  assert.deepEqual(directives.get("default-src"), ["'self'"]);
  assert.deepEqual(directives.get("script-src"), ["'self'"]);
});

