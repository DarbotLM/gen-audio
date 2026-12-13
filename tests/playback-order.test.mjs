import test from "node:test";
import assert from "node:assert/strict";
import { PlaybackOrder } from "../apps/desktop/src/playback-order.ts";

const clips = ["one", "two", "three", "four", "five", "six"];

test("single auditions finish and explicit skips wrap in page order", () => {
  const order = new PlaybackOrder();
  assert.equal(order.target(clips, "one", "ended"), undefined);
  assert.equal(order.target(clips, "one", "previous"), "six");
  assert.equal(order.target(clips, "six", "next"), "one");
  assert.equal(order.target(clips, "two", "next"), "three");
});

test("repeat all wraps, repeat one replays but allows manual skips, off stops", () => {
  const order = new PlaybackOrder();
  order.cycleRepeat();
  assert.equal(order.target(clips, "six", "ended"), "one");
  order.cycleRepeat();
  assert.equal(order.target(clips, "two", "ended"), "two");
  assert.equal(order.target(clips, "two", "next"), "three");
  order.cycleRepeat();
  assert.equal(order.target(clips, "two", "ended"), undefined);
});

test("shuffle plays each clip once, supports previous, and honors repeat all", () => {
  const order = new PlaybackOrder();
  order.toggleShuffle();
  const pass = ["four"];
  for (let i = 1; i < clips.length; i++) {
    const previous = pass.at(-1);
    const next = order.target(clips, previous, "ended");
    assert.equal(order.target(clips, next, "previous"), previous);
    pass.push(next);
  }
  assert.deepEqual(new Set(pass), new Set(clips));
  assert.equal(order.target(clips, pass.at(-1), "ended"), undefined);
  order.cycleRepeat();
  assert.equal(order.target(clips, pass.at(-1), "ended"), "four");
  order.toggleShuffle();
  assert.equal(order.target(clips, "four", "next"), "five");
});

test("stale or unavailable clips cannot enter a new page's queue", () => {
  const order = new PlaybackOrder();
  order.toggleShuffle();
  order.target(clips, "one", "next");
  assert.equal(order.target([], "one", "previous"), undefined);
  assert.equal(order.target(["a", "b"], "one", "next"), undefined);
  assert.equal(order.target(["a", "b"], "a", "next"), "b");
  assert.equal(order.target(["a"], "a", "ended"), undefined);
});
