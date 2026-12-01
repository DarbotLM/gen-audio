/** A time-by-frequency texture measured directly from the selected WAV. */
export interface SpectrumTexture {
  width: number;
  height: number;
  rgba: Uint8Array;
  duration: number;
  maxHz: number;
}

export async function waveformSpectrum(bytes: ArrayBuffer, signal: AbortSignal): Promise<SpectrumTexture> {
  const decoded = await new OfflineAudioContext(1, 1, 24000).decodeAudioData(bytes);
  signal.throwIfAborted();
  const size = 1024;
  const height = size / 2;
  const width = Math.min(1536, Math.max(16, Math.ceil(decoded.duration * 24)));
  const rgba = new Uint8Array(width * height * 4);
  const real = new Float32Array(size);
  const imaginary = new Float32Array(size);
  const channels = Array.from({ length: decoded.numberOfChannels }, (_, i) => decoded.getChannelData(i));
  const window = Float32Array.from({ length: size }, (_, i) => (1 - Math.cos(2 * Math.PI * i / (size - 1))) / 2);
  const reverse = new Uint16Array(size);
  for (let i = 1; i < size; i++) reverse[i] = (reverse[i >> 1] >> 1) | ((i & 1) * height);
  const cosine = Float32Array.from({ length: height }, (_, i) => Math.cos(-2 * Math.PI * i / size));
  const sine = Float32Array.from({ length: height }, (_, i) => Math.sin(-2 * Math.PI * i / size));

  for (let column = 0; column < width; column++) {
    const start = Math.round((column + 0.5) * decoded.length / width) - height;
    imaginary.fill(0);
    for (let i = 0; i < size; i++) {
      const frame = start + i;
      let value = 0;
      for (const samples of channels) value += samples[frame] ?? 0;
      real[reverse[i]] = value * window[i] / channels.length;
    }
    for (let span = 2; span <= size; span *= 2) {
      const half = span / 2;
      for (let offset = 0; offset < size; offset += span) {
        for (let k = 0; k < half; k++) {
          const left = offset + k;
          const right = left + half;
          const phase = k * size / span;
          const re = real[right] * cosine[phase] - imaginary[right] * sine[phase];
          const im = real[right] * sine[phase] + imaginary[right] * cosine[phase];
          real[right] = real[left] - re;
          imaginary[right] = imaginary[left] - im;
          real[left] += re;
          imaginary[left] += im;
        }
      }
    }
    for (let bin = 0; bin < height; bin++) {
      const db = 20 * Math.log10(Math.hypot(real[bin], imaginary[bin]) * 4 / size + 1e-6);
      const level = Math.max(0, Math.min(1, (db + 78) / 60));
      const i = 4 * (bin * width + column);
      rgba[i] = 10 + 245 * level ** 0.95;
      rgba[i + 1] = 12 + 190 * level ** 1.8;
      rgba[i + 2] = 24 + 105 * level ** 0.6;
      rgba[i + 3] = 255;
    }
    if (column % 64 === 63) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
    }
  }
  return { width, height, rgba, duration: decoded.duration, maxHz: decoded.sampleRate / 2 };
}
