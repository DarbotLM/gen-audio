// main.ts used to be checked by matching source text, so an early return above
// the calls still passed. This loads the module and runs the three paths.
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createServer, type ViteDevServer } from "vite";

type El = {
  tagName: string;
  id: string;
  className: string;
  textContent: string;
  value: string;
  type: string;
  hidden: boolean;
  disabled: boolean;
  dataset: Record<string, string>;
  style: { setProperty: (name: string, value: string) => void };
  children: El[];
  parent: El | null;
  classList: { add: () => void; remove: () => void; toggle: () => boolean; contains: () => boolean };
  append: (...nodes: (El | string)[]) => void;
  appendChild: (node: El) => El;
  prepend: (...nodes: El[]) => void;
  replaceChildren: (...nodes: El[]) => void;
  setAttribute: (key: string, value: string) => void;
  getAttribute: (key: string) => string | null;
  addEventListener: () => void;
  removeEventListener: () => void;
  querySelector: (sel: string) => El | null;
  querySelectorAll: (sel: string) => El[];
  closest: (sel: string) => El | null;
  setPointerCapture: () => void;
  focus: () => void;
  matches: (sel: string) => boolean;
};

function matches(el: El, sel: string): boolean {
  const attr = /^(?:\.([A-Za-z0-9-]+))?\[data-([A-Za-z0-9-]+)(?:="([^"]*)")?\]$/.exec(sel);
  if (attr) {
    if (attr[1] && !el.className.split(/\s+/).includes(attr[1])) return false;
    const datasetKey = attr[2].replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    const value = el.dataset[datasetKey];
    return attr[3] === undefined ? value !== undefined : value === attr[3];
  }
  if (sel.startsWith("#") && !sel.includes(" ") && !sel.includes(".")) return el.id === sel.slice(1);
  if (sel.startsWith(".")) return el.className.split(/\s+/).includes(sel.slice(1));
  return el.tagName.toLowerCase() === sel.toLowerCase();
}

function walk(el: El, visit: (node: El) => void): void {
  visit(el);
  for (const child of el.children) walk(child, visit);
}

function queryAll(root: El, sel: string): El[] {
  const parts = sel.trim().split(/\s+/);
  let current = [root];
  for (const part of parts) {
    const next: El[] = [];
    for (const node of current) {
      const pool: El[] = [];
      walk(node, (item) => {
        if (item !== node) pool.push(item);
      });
      for (const item of pool) if (matches(item, part)) next.push(item);
    }
    current = next;
  }
  return current;
}

function query(root: El, sel: string): El | null {
  if (sel.startsWith("#") && !sel.includes(" ") && !sel.includes("[") && !sel.includes(".")) {
    let found: El | null = null;
    walk(root, (node) => {
      if (node.id === sel.slice(1)) found = node;
    });
    return found;
  }
  return queryAll(root, sel)[0] ?? null;
}

function makeEl(tag = "div"): El {
  const style: Record<string, string> = {};
  const el = {
    tagName: tag.toUpperCase(),
    id: "",
    className: "",
    textContent: "",
    value: "",
    type: "",
    hidden: false,
    disabled: false,
    selected: false,
    dataset: {} as Record<string, string>,
    style: {
      setProperty(name: string, value: string) {
        style[name] = value;
      },
    },
    children: [] as El[],
    parent: null as El | null,
    classList: {
      add() {},
      remove() {},
      toggle() {
        return false;
      },
      contains() {
        return false;
      },
    },
    append(...nodes: (El | string)[]) {
      for (const node of nodes) {
        if (typeof node === "string") {
          el.textContent += node;
          continue;
        }
        node.parent = el as El;
        el.children.push(node);
      }
    },
    appendChild(node: El) {
      el.append(node);
      return node;
    },
    prepend(...nodes: El[]) {
      el.children.unshift(...nodes);
    },
    replaceChildren(...nodes: El[]) {
      el.children = [];
      el.append(...nodes);
    },
    setAttribute() {},
    getAttribute() {
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel: string) {
      return query(el as El, sel);
    },
    querySelectorAll(sel: string) {
      return queryAll(el as El, sel);
    },
    closest(sel: string) {
      let node: El | null = el as El;
      while (node) {
        if (matches(node, sel)) return node;
        node = node.parent;
      }
      return null;
    },
    setPointerCapture() {},
    focus() {},
    matches(sel: string) {
      return matches(el as El, sel);
    },
  };
  return new Proxy(el, {
    get(target, key, receiver) {
      if (Reflect.has(target, key)) return Reflect.get(target, key, receiver);
      return () => receiver;
    },
  }) as El;
}

function installDom(): { root: El; byId: Map<string, El>; timers: number[] } {
  const byId = new Map<string, El>();
  const timers: number[] = [];
  const body = makeEl("body");
  const root = makeEl("html");
  root.append(body);
  const ids = [
    "board",
    "empty",
    "status",
    "model-drop",
    "loaded-model",
    "loaded-model-id",
    "prompt",
    "source-files",
    "file-list",
    "voice",
    "agents",
    "add-agent",
    "duration",
    "generate-podcast",
    "show-empty",
    "layer-switch",
    "floating-playback",
  ];
  for (const id of ids) {
    const tag = id === "voice" || id === "duration" ? "select" : id === "prompt" ? "textarea" : id === "source-files" ? "input" : "div";
    const el = makeEl(tag);
    el.id = id;
    byId.set(id, el);
    body.append(el);
  }
  const documentMock = {
    documentElement: root,
    body,
    querySelector(sel: string) {
      if (sel.startsWith("#") && !sel.includes(" ")) return byId.get(sel.slice(1)) ?? query(body, sel);
      return query(body, sel);
    },
    querySelectorAll(sel: string) {
      return queryAll(body, sel);
    },
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag),
    addEventListener() {},
  };
  const windowMock = {
    document: documentMock,
    addEventListener() {},
    requestAnimationFrame() {
      return 1;
    },
    cancelAnimationFrame() {},
    setTimeout(fn: () => void, ms?: number) {
      timers.push(ms ?? 0);
      void fn;
      return 0;
    },
    clearTimeout,
    setInterval() {
      return 0;
    },
    clearInterval() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    devicePixelRatio: 1,
    location: { href: "http://127.0.0.1/" },
  };
  Object.assign(globalThis, {
    document: documentMock,
    window: windowMock,
    Option: function OptionMock(label: string, value: string) {
      const option = makeEl("option");
      option.textContent = label;
      option.value = value;
      return option;
    },
    CSS: { escape: (value: string) => value },
    requestAnimationFrame() {
      return 1;
    },
    cancelAnimationFrame() {},
  });
  return { root, byId, timers };
}

test("main.ts counts a failed lookup, a failed library fetch, and a dropped resolve", async () => {
  const { root, byId, timers } = installDom();
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if ((init?.method ?? "GET") === "POST") {
      const body = JSON.stringify({ ok: false, error: "missing uid" });
      return new Response(JSON.stringify({ result: { content: [{ text: body }] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("no", { status: 404 });
  }) as typeof fetch;

  let server: ViteDevServer | undefined;
  try {
    server = await createServer({
      root: fileURLToPath(new URL("..", import.meta.url)),
      configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
      server: { middlewareMode: true },
      appType: "custom",
      logLevel: "error",
    });
    const main = (await server.ssrLoadModule("/src/main.ts")) as {
      discoverMcp: () => Promise<string>;
      mediaBlob: (urlPath: string) => Promise<string | null>;
      insertGeneratedTile: (uid: string, args: Record<string, unknown>) => Promise<void>;
      presentLibraryCatalog: (work: Promise<null>) => void;
      acceptControlFrame: (data: string) => void;
      connectControl: () => void;
      setControlResyncForTest: (work: (() => Promise<unknown>) | null) => void;
    };
    const bootDeadline = Date.now() + 5_000;
    while (Date.now() < bootDeadline && byId.get("board")!.querySelectorAll(".card").length < 10) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const bootCards = byId.get("board")!.querySelectorAll(".card");
    assert.ok(bootCards.length >= 10, `main.ts boot rendered only ${bootCards.length} cards before the wall-clock deadline`);
    const bootIds = new Set(bootCards.map((card) => card.dataset.id));
    assert.ok(bootIds.has("lib-misaki-kokoro"), "release boot includes the real library deck");
    assert.ok(!bootIds.has("spec-fixture") && !bootIds.has("cube-fixture"), "release boot excludes fixture cards");
    const bootStatus = byId.get("status");
    assert.equal(bootStatus?.dataset.control, "disconnected");
    assert.match(bootStatus?.textContent ?? "", /disconnected/i);
    assert.equal(timers[0], undefined, "without an owned credential, no unauthenticated reconnect is scheduled");
    const booted = JSON.parse(root.dataset.mcpFailures ?? "{}") as Record<string, number>;
    assert.equal(booted["mcp_status:TypeError"], 1, "boot lookup must count the tauri failure");

    const origin = await main.discoverMcp();
    assert.equal(origin, "http://127.0.0.1:8765");
    assert.match(byId.get("status")?.textContent ?? "", /127\.0\.0\.1:8765/);
    assert.match(byId.get("status")?.textContent ?? "", /TypeError/);

    const blob = await main.mediaBlob("/library/x.wav");
    assert.equal(blob, null);
    const afterFetch = JSON.parse(root.dataset.mcpFailures ?? "{}") as Record<string, number>;
    assert.equal(afterFetch["library_media:owned_listener"], 1);
    assert.ok(!calls.some((line) => line.includes("/library/x.wav")), "no unauthenticated request: " + calls.join("\n"));

    const uid = "ga:audio_clip:abc";
    await main.insertGeneratedTile(uid, {});
    const slide = byId.get("board")?.querySelector('[data-slide="library"]');
    const tile = slide?.querySelector(`[data-uid="${uid}"]`);
    assert.ok(tile, "a failed resolve still paints a tile");
    assert.equal(tile?.dataset.resolve, "failed");
    const error = tile?.querySelector(".resolve-error");
    assert.match(error?.textContent ?? "", new RegExp(uid));
    assert.match(error?.textContent ?? "", /asset_resolve failed/);
    const afterResolve = JSON.parse(root.dataset.mcpFailures ?? "{}") as Record<string, number>;
    assert.equal(afterResolve["asset_resolve:ok_false"], 1);

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => {
      warnings.push(String(message));
    };
    try {
      main.presentLibraryCatalog(Promise.reject(new TypeError("offline")));
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(byId.get("status")?.textContent, "library catalog: TypeError: offline");
      assert.deepEqual(warnings, ["gen-audio: library catalog: TypeError: offline"]);

      main.acceptControlFrame("{");
      const malformed = JSON.parse(root.dataset.mcpFailures ?? "{}") as Record<string, number>;
      assert.equal(malformed["control_stream:malformed"], 1);
      assert.match(byId.get("status")?.textContent ?? "", /^control event: SyntaxError: /);

      main.setControlResyncForTest(() => Promise.reject(new TypeError("offline")));
      main.connectControl();
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(byId.get("status")?.dataset.control, "disconnected");
      main.setControlResyncForTest(null);
    } finally {
      console.warn = originalWarn;
    }
  } finally {
    await server?.close();
  }
});
