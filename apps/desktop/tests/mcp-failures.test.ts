// Silent MCP failures must be counted. An empty catch, a null return, or a
// dropped tile is a stub: nothing in the window shows that the call failed.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  McpFailureCounter,
  assetResolveFailure,
  fetchLibraryBlob,
  mcpOriginFromStatus,
  noteAssetResolveFailure,
  noteMcpLookupError,
} from "../src/play-control.ts";

test("a stale or malformed credential is rejected instead of reusing an endpoint", () => {
  for (const token of [undefined, "", "not-a-token"]) {
    const failures = new McpFailureCounter(() => {});
    const found = mcpOriginFromStatus(
      { addr: "127.0.0.1:8766", token, handshake_ok: true },
      "http://127.0.0.1:8765",
      failures,
    );
    assert.equal(found.origin, "http://127.0.0.1:8765");
    assert.equal(found.token, null);
    assert.match(found.notice ?? "", /disabled/);
    assert.equal(failures.total(), 1);
  }
});

test("an MCP address outside the CSP-approved desktop range is rejected", () => {
  for (const addr of [
    "127.0.0.1:8764",
    "127.0.0.1:8771",
    "localhost:8766",
    "[::1]:8766",
  ]) {
    const found = mcpOriginFromStatus(
      { addr, token: "ab".repeat(32), handshake_ok: true },
      "http://127.0.0.1:8765",
      new McpFailureCounter(() => {}),
    );
    assert.equal(found.origin, "http://127.0.0.1:8765");
    assert.equal(found.token, null);
    assert.match(found.notice ?? "", /disabled/);
  }
});

test("a path outside /library/ is not a media failure", async () => {
  const failures = new McpFailureCounter(() => {});
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return new Response(null, { status: 500 });
  };
  const blob = await fetchLibraryBlob(
    fetchImpl as typeof fetch,
    "http://127.0.0.1:8765",
    "/other",
    failures,
    "ab".repeat(32),
  );
  assert.equal(blob, null);
  assert.equal(called, false);
  assert.equal(failures.total(), 0);
});

