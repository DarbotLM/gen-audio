export const VOICE_BANDS = [80, 160, 315, 630, 1250, 2000, 3200, 5000] as const;
export const SAMPLE_SECONDS = 30;

export interface VoiceAudio {
  sampleRate: number;
  channels: Float32Array<ArrayBuffer>[];
}

export interface VoiceSettings {
  bands: number[];
  speed: number;
  energy: number;
  pitch: number;
  delivery: "neutral" | "happy" | "tired" | "energetic";
}

export function defaultVoiceSettings(): VoiceSettings {
  return { bands: VOICE_BANDS.map(() => 0), speed: 1, energy: 0, pitch: 0, delivery: "neutral" };
}

export function checkedSettings(value: unknown): VoiceSettings {
  const v = value as Partial<VoiceSettings> | null;
  const number = (n: unknown, min: number, max: number): number => {
    if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max) throw new Error("Invalid voice controls");
    return n;
  };
  if (!v || !Array.isArray(v.bands) || v.bands.length !== 8 ||
      !["neutral", "happy", "tired", "energetic"].includes(String(v.delivery))) throw new Error("Invalid voice settings");
  return {
    bands: v.bands.map(n => number(n, -12, 12)),
    speed: number(v.speed, 0.5, 2), energy: number(v.energy, -1, 1),
    pitch: number(v.pitch, -12, 12), delivery: v.delivery as VoiceSettings["delivery"],
  };
}

export function fft(real: Float64Array, imaginary: Float64Array, inverse = false): void {
  const size = real.length;
  for (let i = 1, j = 0; i < size; i++) {
    let bit = size >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [real[i], real[j]] = [real[j], real[i]];
      [imaginary[i], imaginary[j]] = [imaginary[j], imaginary[i]];
    }
  }
  for (let span = 2; span <= size; span *= 2) {
    const angle = (inverse ? 2 : -2) * Math.PI / span;
    const cr = Math.cos(angle), ci = Math.sin(angle);
    for (let offset = 0; offset < size; offset += span) {
      let wr = 1, wi = 0;
      for (let k = 0; k < span / 2; k++) {
        const a = offset + k, b = a + span / 2;
        const re = real[b] * wr - imaginary[b] * wi;
        const im = real[b] * wi + imaginary[b] * wr;
        real[b] = real[a] - re; imaginary[b] = imaginary[a] - im;
        real[a] += re; imaginary[a] += im;
        const next = wr * cr - wi * ci;
        wi = wr * ci + wi * cr; wr = next;
      }
    }
  }
  if (inverse) for (let i = 0; i < size; i++) { real[i] /= size; imaginary[i] /= size; }
}

/** Centered phase vocoder; resampling afterwards changes pitch independently of duration. */
function stretch(samples: Float32Array, ratio: number): Float32Array<ArrayBuffer> {
  if (Math.abs(ratio - 1) < 1e-8) return samples.slice();
  const size = 2048, hop = 256, bins = size / 2 + 1;
  const window = Float64Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / size));
  const frames = Math.ceil(samples.length / hop) + 2;
  const spectra: { magnitude: Float64Array; phase: Float64Array }[] = [];
  for (let frame = 0; frame < frames; frame++) {
    const real = new Float64Array(size), imaginary = new Float64Array(size);
    for (let i = 0; i < size; i++) real[i] = (samples[frame * hop + i - size / 2] ?? 0) * window[i];
    fft(real, imaginary);
    spectra.push({
      magnitude: Float64Array.from({ length: bins }, (_, k) => Math.hypot(real[k], imaginary[k])),
      phase: Float64Array.from({ length: bins }, (_, k) => Math.atan2(imaginary[k], real[k])),
    });
  }
  const length = Math.max(1, Math.round(samples.length * ratio));
  const output = new Float64Array(length + size * 2), weight = new Float64Array(output.length);
  const phase = spectra[0].phase.slice();
  for (let frame = 0; frame * hop < length + size / 2; frame++) {
    const position = frame / ratio, index = Math.floor(position), fraction = position - index;
    const a = spectra[Math.min(index, spectra.length - 1)], b = spectra[Math.min(index + 1, spectra.length - 1)];
    const real = new Float64Array(size), imaginary = new Float64Array(size);
    for (let k = 0; k < bins; k++) {
      const mag = a.magnitude[k] * (1 - fraction) + b.magnitude[k] * fraction;
      real[k] = mag * Math.cos(phase[k]); imaginary[k] = mag * Math.sin(phase[k]);
      if (k > 0 && k < size / 2) { real[size - k] = real[k]; imaginary[size - k] = -imaginary[k]; }
      const expected = 2 * Math.PI * k * hop / size;
      let delta = b.phase[k] - a.phase[k] - expected;
      delta -= 2 * Math.PI * Math.round(delta / (2 * Math.PI));
      phase[k] += expected + delta;
    }
    fft(real, imaginary, true);
    for (let i = 0; i < size; i++) {
      const at = frame * hop + i;
      if (at >= output.length) break;
      output[at] += real[i] * window[i]; weight[at] += window[i] ** 2;
    }
  }
  return Float32Array.from({ length }, (_, i) => {
    const at = i + size / 2;
    return weight[at] > 1e-8 ? output[at] / weight[at] : 0;
  });
}

function resample(samples: Float32Array, length: number): Float32Array<ArrayBuffer> {
  const scale = samples.length / length;
  const cutoff = Math.min(1, 1 / scale);
  return Float32Array.from({ length }, (_, i) => {
    const position = i * scale, center = Math.floor(position);
    let sum = 0, total = 0;
    for (let tap = -16; tap <= 16; tap++) {
      const at = center + tap;
      if (at < 0 || at >= samples.length) continue;
      const distance = position - at, x = Math.PI * distance * cutoff;
      const sinc = Math.abs(x) < 1e-8 ? 1 : Math.sin(x) / x;
      const w = sinc * cutoff * (0.5 + 0.5 * Math.cos(Math.PI * distance / 17));
      sum += samples[at] * w; total += w;
    }
    return total ? sum / total : 0;
  });
}

export function changeProsody(audio: VoiceAudio, settings: VoiceSettings): VoiceAudio {
  const length = Math.max(1, Math.round(audio.channels[0].length / settings.speed));
  const pitch = 2 ** (settings.pitch / 12);
  return {
    sampleRate: audio.sampleRate,
    channels: audio.channels.map(samples => {
      if (settings.speed === 1 && settings.pitch === 0) return samples.slice();
      const stretched = stretch(samples, pitch / settings.speed);
      return settings.pitch === 0 ? stretched : resample(stretched, length);
    }),
  };
}

export interface BandMeasurement {
  columns: number;
  levels: Float32Array<ArrayBuffer>;
  average: number[];
}

export function measureVoice(audio: VoiceAudio): BandMeasurement {
  const size = 2048, columns = 64;
  const levels = new Float32Array(columns * 8), sums = VOICE_BANDS.map(() => 0);
  const channels = audio.channels;
  const binHz = audio.sampleRate / size;
  const edges = [0, ...VOICE_BANDS.slice(1).map((f, i) => Math.sqrt(f * VOICE_BANDS[i])), audio.sampleRate / 2];
  for (let col = 0; col < columns; col++) {
    const start = Math.round((col + 0.5) * channels[0].length / columns) - size / 2;
    const powers = VOICE_BANDS.map(() => 0);
    for (const samples of channels) {
      const real = new Float64Array(size), imaginary = new Float64Array(size);
      for (let i = 0; i < size; i++) real[i] = (samples[start + i] ?? 0) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / size));
      fft(real, imaginary);
      for (let k = 1; k <= size / 2; k++) {
        const hz = k * binHz;
        const band = edges.findIndex((edge, i) => i > 0 && hz <= edge) - 1;
        if (band >= 0 && VOICE_BANDS[band] < audio.sampleRate / 2) {
          // Hann power correction; summed one-sided bin power is RMS squared.
          powers[band] += (real[k] ** 2 + imaginary[k] ** 2) * (k === size / 2 ? 1 : 2) / (size * size * 0.375);
        }
      }
    }
    for (let band = 0; band < 8; band++) {
      const power = powers[band] / channels.length;
      sums[band] += power;
      levels[col * 8 + band] = 10 * Math.log10(Math.max(1e-10, power));
    }
  }
  return { columns, levels, average: sums.map(sum => 10 * Math.log10(Math.max(1e-10, sum / columns))) };
}

export function wavBytes(audio: VoiceAudio): ArrayBuffer {
  const frames = audio.channels[0].length, channels = audio.channels.length;
  const buffer = new ArrayBuffer(44 + frames * channels * 2), view = new DataView(buffer);
  const text = (offset: number, value: string) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
  text(0, "RIFF"); view.setUint32(4, buffer.byteLength - 8, true); text(8, "WAVE"); text(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, channels, true);
  view.setUint32(24, audio.sampleRate, true); view.setUint32(28, audio.sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true); view.setUint16(34, 16, true); text(36, "data"); view.setUint32(40, frames * channels * 2, true);
  for (let i = 0; i < frames; i++) for (let ch = 0; ch < channels; ch++) {
    const v = Math.max(-1, Math.min(1, audio.channels[ch][i]));
    view.setInt16(44 + 2 * (i * channels + ch), Math.round(v * (v < 0 ? 32768 : 32767)), true);
  }
  return buffer;
}
