import { SAMPLE_SECONDS, VOICE_BANDS, type VoiceAudio, type VoiceSettings } from "./voice-dsp";

export async function decodeVoice(blob: Blob): Promise<VoiceAudio> {
  if (blob.size > 100 * 1024 * 1024) throw new Error("Import an audio file smaller than 100 MB");
  const bytes = await blob.arrayBuffer(), header = new DataView(bytes);
  let sampleRate = 24000;
  if (bytes.byteLength > 44 && header.getUint32(0, false) === 0x52494646 && header.getUint32(8, false) === 0x57415645) {
    for (let at = 12; at + 24 <= bytes.byteLength;) {
      if (header.getUint32(at, false) === 0x666d7420) {
        const rate = header.getUint32(at + 12, true);
        if (rate >= 8000 && rate <= 96000) sampleRate = rate;
        break;
      }
      const size = header.getUint32(at + 4, true); at += 8 + size + size % 2;
    }
  }
  const decoded = await new OfflineAudioContext(1, 1, sampleRate).decodeAudioData(bytes);
  const frames = Math.min(decoded.length, Math.round(decoded.sampleRate * SAMPLE_SECONDS));
  return { sampleRate: decoded.sampleRate, channels: Array.from({ length: Math.min(2, decoded.numberOfChannels) }, (_, ch) => decoded.getChannelData(ch).slice(0, frames)) };
}

export async function equalizeVoice(audio: VoiceAudio, settings: VoiceSettings): Promise<VoiceAudio> {
  if (settings.bands.every(v => v === 0) && settings.energy === 0 && settings.speed === 1 && settings.pitch === 0 && settings.tone === 0) return audio;
  const context = new OfflineAudioContext(audio.channels.length, audio.channels[0].length, audio.sampleRate);
  const buffer = context.createBuffer(audio.channels.length, audio.channels[0].length, audio.sampleRate);
  audio.channels.forEach((samples, ch) => buffer.copyToChannel(samples, ch));
  const source = context.createBufferSource();
  source.buffer = buffer;
  let previous: AudioNode = source;
  VOICE_BANDS.forEach((frequency, i) => {
    if (frequency >= audio.sampleRate / 2 || settings.bands[i] === 0) return;
    const filter = context.createBiquadFilter();
    filter.type = i === 0 ? "lowshelf" : i === 7 ? "highshelf" : "peaking";
    filter.frequency.value = frequency; filter.Q.value = 0.65; filter.gain.value = settings.bands[i];
    previous.connect(filter); previous = filter;
  });
  if (settings.energy > 0) {
    const compressor = context.createDynamicsCompressor();
    compressor.threshold.value = -28; compressor.knee.value = 12;
    compressor.ratio.value = 1 + settings.energy * 7;
    compressor.attack.value = 0.004; compressor.release.value = 0.12;
    previous.connect(compressor); previous = compressor;
  }
  const gain = context.createGain();
  gain.gain.value = 10 ** (settings.energy * 15 / 20);
  previous.connect(gain); gain.connect(context.destination); source.start();
  const rendered = await context.startRendering();
  const channels = audio.channels.map((_, ch) => rendered.getChannelData(ch).slice());
  let peak = 0;
  for (const samples of channels) for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  const ceiling = 10 ** (-1 / 20), scale = peak > ceiling ? ceiling / peak : 1;
  if (scale < 1) for (const samples of channels) for (let i = 0; i < samples.length; i++) samples[i] *= scale;
  return { sampleRate: audio.sampleRate, channels };
}

export type VoiceFetch = (path: string, range?: string) => Promise<Response>;
let fetchVoice: VoiceFetch = (path, range) => fetch(path, { headers: range ? { Range: range } : {} });
export function setVoiceFetch(next: VoiceFetch): void { fetchVoice = next; }

export async function loadVerifiedVoiceSample(path: string, sha256: string, size: number): Promise<VoiceAudio> {
  if (!/^\/library\/voice-samples\/designed-actors\/[a-z][a-z0-9_]{0,63}\/[a-z0-9-]+\.wav$/.test(path))
    throw new Error("Generated performance path is invalid");
  if (!/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size < 44 || size > 64 * 1024 * 1024)
    throw new Error("Generated performance identity is invalid");
  const response = await fetchVoice(path);
  if (!response.ok) throw new Error(`Generated performance unavailable (HTTP ${response.status})`);
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== size) throw new Error("Generated performance byte count differs from its catalog");
  const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(n => n.toString(16).padStart(2, "0")).join("");
  if (digest !== sha256) throw new Error("Generated performance failed audio integrity verification");
  const audio = await decodeVoice(new Blob([bytes], { type: "audio/wav" }));
  if (audio.channels.some(channel => channel.some(sample => !Number.isFinite(sample)))) throw new Error("Generated performance has invalid audio samples");
  return audio;
}

async function readRange(path: string, start: number, end: number): Promise<ArrayBuffer> {
  const response = await fetchVoice(path, `bytes=${start}-${end}`);
  if (!response.ok) throw new Error(`Sample unavailable (HTTP ${response.status})`);
  const stream = response.body?.getReader();
  if (!stream) throw new Error("Sample response has no audio");
  const offset = response.status === 206 ? 0 : start, limit = end - start + 1;
  const result = new Uint8Array(limit);
  let seen = 0, copied = 0;
  try {
    while (copied < limit) {
      const { value, done } = await stream.read();
      if (done) break;
      const skip = Math.max(0, offset - seen);
      if (skip < value.length) {
        const count = Math.min(value.length - skip, limit - copied);
        result.set(value.subarray(skip, skip + count), copied); copied += count;
      }
      seen += value.length;
    }
  } finally { await stream.cancel(); }
  return result.buffer.slice(0, copied);
}

/** Fetch only the requested uncompressed WAV excerpt, even when the server ignores Range. */
export async function loadVoiceExcerpt(path: string, startSeconds = 0, seconds = 15, expected?: string): Promise<VoiceAudio> {
  let verified: ArrayBuffer | undefined;
  if (expected || path.startsWith("/library/persona-samples/")) {
    if (!expected || !/^[a-f0-9]{64}$/i.test(expected)) throw new Error("Missing voice sample digest");
    const response = await fetchVoice(path);
    if (!response.ok) throw new Error("Voice sample unavailable");
    verified = await response.arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", verified));
    if (Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("") !== expected.toLowerCase())
      throw new Error("Voice sample does not match its SHA-256 digest");
  }
  const header = verified ?? await readRange(path, 0, 65535), view = new DataView(header);
  const tag = (at: number) => String.fromCharCode(...new Uint8Array(header, at, 4));
  if (header.byteLength < 44 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("Expected a recorded WAV sample");
  let format = 0, channels = 0, rate = 0, bits = 0, block = 0, dataStart = 0, dataSize = 0;
  for (let at = 12; at + 8 <= header.byteLength;) {
    const kind = tag(at), size = view.getUint32(at + 4, true);
    if (kind === "fmt " && size >= 16 && at + 24 <= header.byteLength) {
      format = view.getUint16(at + 8, true); channels = view.getUint16(at + 10, true);
      rate = view.getUint32(at + 12, true); block = view.getUint16(at + 20, true); bits = view.getUint16(at + 22, true);
      if (format === 65534 && size >= 40 && at + 48 <= header.byteLength) format = view.getUint16(at + 32, true);
    }
    if (kind === "data") { dataStart = at + 8; dataSize = size; break; }
    at += 8 + size + (size % 2);
  }
  if (!dataStart || ![1, 3].includes(format) || channels < 1 || channels > 8 ||
      rate < 8000 || rate > 192000 || ![8, 16, 24, 32].includes(bits) ||
      (format === 3 && bits !== 32) || block !== channels * bits / 8) throw new Error("Unsupported WAV sample format");
  const first = Math.floor(Math.max(0, startSeconds) * rate);
  const frames = Math.min(Math.floor(dataSize / block) - first, Math.floor(Math.min(SAMPLE_SECONDS, seconds) * rate));
  if (frames <= 0) throw new Error("The excerpt starts after the recording ends");
  const start = dataStart + first * block;
  const bytes = verified?.slice(start, start + frames * block) ?? await readRange(path, start, start + frames * block - 1), pcm = new DataView(bytes);
  const count = Math.floor(bytes.byteLength / block);
  if (!count) throw new Error("Sample has no audio frames");
  const output = Array.from({ length: Math.min(2, channels) }, () => new Float32Array(count));
  for (let i = 0; i < count; i++) for (let ch = 0; ch < output.length; ch++) {
    const at = i * block + ch * bits / 8;
    let value = 0;
    if (format === 3) value = pcm.getFloat32(at, true);
    else if (bits === 8) value = (pcm.getUint8(at) - 128) / 128;
    else if (bits === 16) value = pcm.getInt16(at, true) / 32768;
    else if (bits === 32) value = pcm.getInt32(at, true) / 2147483648;
    else { const v = pcm.getUint8(at) | (pcm.getUint8(at + 1) << 8) | (pcm.getUint8(at + 2) << 16); value = (v & 0x800000 ? v - 0x1000000 : v) / 8388608; }
    output[ch][i] = Number.isFinite(value) ? value : 0;
  }
  return { sampleRate: rate, channels: output };
}
