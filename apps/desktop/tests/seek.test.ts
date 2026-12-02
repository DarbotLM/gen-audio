// Seek bug (PR #5): Tauri's embedded-asset protocol has no Range support, so
// WebView2 reports seekable 0-0 and a seek to 60 s lands at 0 while `seeked`
// still fires. FakeMedia models exactly that for http-ish sources and a
// fully seekable element for blob: sources.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HAVE_METADATA, Seeker, landed, seekableCovers, type MediaLike, type SourceOps } from "../src/seek.ts";

class FakeMedia implements MediaLike {
  src: string;
  duration = Number.NaN;
  readyState = 0;
  paused = true;
  loads = 0;
  /** Ignore seeks entirely even on blob: (a source that can never seek). */
  neverSeeks = false;
  /** Fire `seeked` but leave currentTime alone (the honest-status case). */
  lieAboutSeek = false;
  private time = 0;
  private listeners = new Map<string, Set<() => void>>();

  constructor(src: string, private readonly realDuration = 247.067) {
    this.src = src;
  }
  get rangeCapable(): boolean {
    return this.src.startsWith("blob:") && !this.neverSeeks;
  }
  get seekable() {
    const end = this.readyState >= HAVE_METADATA && this.rangeCapable ? this.duration : 0;
    const length = this.readyState >= HAVE_METADATA ? 1 : 0;
    return { length, start: () => 0, end: () => end };
  }
  get currentTime(): number {
    return this.time;
  }
  set currentTime(value: number) {
    // A 200-only source restarts from byte 0: the clock lands at 0.
    this.time = this.rangeCapable && !this.lieAboutSeek ? value : this.lieAboutSeek ? this.time : 0;
    queueMicrotask(() => this.emit("seeked"));
  }
  addEventListener(type: string, listener: () => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }
  /** Metadata arrives (asynchronously, like a real element). */
  loadMetadata(): void {
    this.readyState = HAVE_METADATA;
    this.duration = this.realDuration;
    this.emit("loadedmetadata");
  }
  load(): void {
    this.loads += 1;
    this.readyState = 0;
    this.time = 0;
    setTimeout(() => this.loadMetadata(), 1);
  }
  async play(): Promise<void> {
    this.paused = false;
  }
  pause(): void {
    this.paused = true;
  }
}

function blobOps(): SourceOps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async toObjectUrl(url: string) {
      calls.push(url);
      return `blob:gen-audio/${calls.length}`;
    },
  };
}

const fast = { timeoutMs: 200, settleMs: 0 };

test("a 200-only source is moved onto a blob: URL once, then the seek lands and says seeked", async () => {
  const media = new FakeMedia("http://tauri.localhost/library/bitdot_braille_vibevoice.wav");
  media.loadMetadata();
  const ops = blobOps();
  const seeker = new Seeker(ops, fast);
  assert.equal(seekableCovers(media, 60), false, "seekable is 0-0 on the embedded protocol");
  const first = await seeker.seek(media, 60);
  assert.equal(first.ok, true, first.status);
  assert.equal(first.reloaded, true);
  assert.equal(media.currentTime, 60);
  assert.match(first.status, /^seeked to 1:00$/);
  assert.deepEqual(ops.calls, ["http://tauri.localhost/library/bitdot_braille_vibevoice.wav"]);
  const second = await seeker.seek(media, 90);
  assert.equal(second.ok, true);
  assert.equal(second.reloaded, false, "already on the blob: URL");
  assert.equal(ops.calls.length, 1);
});

test("validation: no wav, bad seconds, past end", async () => {
  const seeker = new Seeker(blobOps(), fast);
  const empty = new FakeMedia("");
  assert.equal((await seeker.seek(empty, 1)).status, "no wav");
  const media = new FakeMedia("blob:gen-audio/v");
  media.loadMetadata();
  assert.equal((await seeker.seek(media, -1)).status, "bad seek");
  assert.equal((await seeker.seek(media, Number.NaN)).status, "bad seek");
  assert.equal((await seeker.seek(media, 300)).status, "past end (4:07)");
});

test("latest seek wins; the older one resolves superseded", async () => {
  const media = new FakeMedia("blob:gen-audio/drag");
  const seeker = new Seeker(blobOps(), fast);
  const older = seeker.seek(media, 30);
  const newer = seeker.seek(media, 60);
  media.loadMetadata();
  assert.equal((await older).status, "superseded");
  assert.equal((await newer).ok, true);
  assert.equal(media.currentTime, 60);
});

/** Source ops that count object URLs made and revoked (D: blob leak). */
function countingOps(): SourceOps & { created: string[]; revoked: string[]; live(): string[] } {
  const created: string[] = [];
  const revoked: string[] = [];
  return {
    created,
    revoked,
    live: () => created.filter((url) => !revoked.includes(url)),
    async toObjectUrl(url: string) {
      const objectUrl = `blob:gen-audio/${created.length + 1}?of=${url}`;
      created.push(objectUrl);
      return objectUrl;
    },
    revokeObjectUrl(url: string) {
      revoked.push(url);
    },
  };
}

