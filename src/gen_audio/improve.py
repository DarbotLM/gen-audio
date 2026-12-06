"""Publish and AgentVoice cleanup profiles for generated and recorded speech.

The default stage order is part of the existing publish contract:

1. Trim leading and trailing silence (internal pauses stay).
2. Mild zero-phase high-pass around 70 Hz.
3. Peak-normalize to about 0.89 linear (about -1.0 dBFS).
4. Resample to 24 kHz.

Resampling is last, so the stored peak can sit slightly off 0.89. PCM_16
quantization can move it again. See ``docs/ARCHITECTURE.md``.

``agentvoice_24k`` adds a bounded voice-profile EQ and RMS/peak level stage
between the high-pass and resampling steps. The profile is intentionally
phase-preserving: it changes no timing or periodic structure, so it is useful
for both synthesized outputs and recovered real speech.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np
from scipy import signal

from gen_audio.audio_io import as_mono

PUBLISH_SAMPLE_RATE = 24_000
HIGHPASS_HZ = 70.0
PEAK_TARGET = 0.89
TRIM_THRESHOLD_DB = -40.0
TRIM_PAD_MS = 30.0
HIGHPASS_ORDER = 2
AGENTVOICE_EQ = ((200.0, 1.3, 2.0), (650.0, 1.0, -2.5), (2500.0, 1.0, 2.5))
AGENTVOICE_RMS_TARGET_DB = -22.0
AGENTVOICE_PEAK_TARGET = 10.0 ** (-3.0 / 20.0)


@dataclass(frozen=True)
class CleanupProfile:
    """One documented cleanup contract."""

    name: str
    highpass_hz: float
    peak_target: float
    target_sr: int
    trim_threshold_db: float
    trim_pad_ms: float
    eq: tuple[tuple[float, float, float], ...] = ()
    rms_target_db: float | None = None


CLEANUP_PROFILES = {
    "publish": CleanupProfile(
        name="publish",
        highpass_hz=HIGHPASS_HZ,
        peak_target=PEAK_TARGET,
        target_sr=PUBLISH_SAMPLE_RATE,
        trim_threshold_db=TRIM_THRESHOLD_DB,
        trim_pad_ms=TRIM_PAD_MS,
    ),
    "agentvoice_24k": CleanupProfile(
        name="agentvoice_24k",
        highpass_hz=HIGHPASS_HZ,
        peak_target=AGENTVOICE_PEAK_TARGET,
        target_sr=PUBLISH_SAMPLE_RATE,
        trim_threshold_db=TRIM_THRESHOLD_DB,
        trim_pad_ms=TRIM_PAD_MS,
        eq=AGENTVOICE_EQ,
        rms_target_db=AGENTVOICE_RMS_TARGET_DB,
    ),
}


@dataclass(frozen=True)
class ImproveResult:
    """Mono float32 audio at the publish sample rate, plus stage notes."""

    audio: np.ndarray
    sample_rate: int
    input_sample_rate: int
    input_seconds: float
    output_seconds: float
    peak: float
    trim_start: int = 0
    trimmed_samples: int = 0
    stages: dict[str, float | str] = field(default_factory=dict)


@dataclass(frozen=True)
class AudioQuality:
    """Deterministic long-form measures used to accept or reject a cleanup."""

    sample_rate: int
    seconds: float
    rms_dbfs: float
    peak_dbfs: float
    crest_db: float
    spectral_entropy: float
    spectral_flatness: float
    spectral_centroid_hz: float
    speech_contrast_db: float
    band_energy: dict[str, float]

    def as_dict(self) -> dict:
        return {
            "sample_rate": self.sample_rate,
            "seconds": self.seconds,
            "rms_dbfs": self.rms_dbfs,
            "peak_dbfs": self.peak_dbfs,
            "crest_db": self.crest_db,
            "spectral_entropy": self.spectral_entropy,
            "spectral_flatness": self.spectral_flatness,
            "spectral_centroid_hz": self.spectral_centroid_hz,
            "speech_contrast_db": self.speech_contrast_db,
            "band_energy": self.band_energy,
        }


def trim_bounds(
    audio: np.ndarray,
    sample_rate: int,
    *,
    threshold_db: float = TRIM_THRESHOLD_DB,
    pad_ms: float = TRIM_PAD_MS,
) -> tuple[int, int]:
    """Sample span kept by :func:`trim_silence`, as ``[start, end)``.

    ``start`` is the first sample that survives the cut, so a later stage can
    remap speaker cursors by subtracting it. An all-silent buffer returns
    ``(0, 0)``.
    """
    values = as_mono(audio)
    if values.size == 0:
        return 0, 0
    peak = float(np.max(np.abs(values)))
    if peak == 0.0:
        return 0, 0
    threshold = peak * (10.0 ** (float(threshold_db) / 20.0))
    loud = np.abs(values) >= threshold
    if not np.any(loud):
        return 0, 0
    indices = np.flatnonzero(loud)
    pad = int(round(sample_rate * (float(pad_ms) / 1000.0)))
    start = max(0, int(indices[0]) - pad)
    end = min(values.size, int(indices[-1]) + 1 + pad)
    return start, end


def trim_silence(
    audio: np.ndarray,
    sample_rate: int,
    *,
    threshold_db: float = TRIM_THRESHOLD_DB,
    pad_ms: float = TRIM_PAD_MS,
) -> np.ndarray:
    """Drop leading and trailing samples quieter than ``threshold_db`` below the peak.

    The threshold is relative to this file's own peak, so a quiet take is not
    discarded just because it never approaches full scale. Internal pauses are
    kept. ``pad_ms`` samples are restored on each cut edge when they exist.
    """
    values = as_mono(audio)
    start, end = trim_bounds(values, sample_rate, threshold_db=threshold_db, pad_ms=pad_ms)
    return values[start:end]


def highpass(
    audio: np.ndarray,
    sample_rate: int,
    *,
    cutoff_hz: float = HIGHPASS_HZ,
    order: int = HIGHPASS_ORDER,
) -> np.ndarray:
    """Zero-phase Butterworth high-pass.

    ``sosfiltfilt`` applies the section forward and back, so the effective
    rolloff is steeper than ``order`` alone. The cutoff is about 70 Hz by
    default: low enough to leave speech fundamentals, high enough to ease
    rumble before the peak stage measures headroom.
    """
    values = as_mono(audio)
    cutoff = float(cutoff_hz)
    nyquist = float(sample_rate) / 2.0
    if cutoff <= 0.0 or cutoff >= nyquist * 0.95:
        raise ValueError(f"high-pass cutoff {cutoff} Hz is outside the usable band at {sample_rate} Hz")
    sos = signal.butter(int(order), cutoff, btype="highpass", fs=int(sample_rate), output="sos")
    try:
        filtered = signal.sosfiltfilt(sos, values)
    except ValueError as exc:
        raise ValueError(f"audio is too short to high-pass at {sample_rate} Hz ({values.size} samples)") from exc
    return np.ascontiguousarray(filtered, dtype=np.float64)


def peak_normalize(audio: np.ndarray, target: float = PEAK_TARGET) -> np.ndarray:
    """Scale so the peak absolute sample equals ``target``.

    Silence is returned unchanged. ``target`` is linear amplitude, not dBFS.
    0.89 linear is about -1.0 dBFS.
    """
    if target <= 0.0 or target > 1.0:
        raise ValueError(f"peak target must be in (0, 1], got {target}")
    values = as_mono(audio)
    peak = float(np.max(np.abs(values))) if values.size else 0.0
    if peak < 1e-12:
        return values
    return values * (float(target) / peak)


def peaking_eq(
    audio: np.ndarray,
    sample_rate: int,
    *,
    frequency_hz: float,
    q: float,
    gain_db: float,
) -> np.ndarray:
    """Apply one RBJ peaking filter with zero phase and no latency."""
    values = as_mono(audio)
    frequency = float(frequency_hz)
    quality = float(q)
    gain = float(gain_db)
    nyquist = float(sample_rate) / 2.0
    if not 0.0 < frequency < nyquist:
        raise ValueError(f"EQ frequency {frequency} Hz is outside the usable band")
    if quality <= 0.0 or not all(math.isfinite(value) for value in (frequency, quality, gain)):
        raise ValueError("EQ frequency, Q, and gain must be finite; Q must be positive")
    if abs(gain) < 1e-12:
        return values
    amplitude = 10.0 ** (gain / 40.0)
    omega = 2.0 * math.pi * frequency / float(sample_rate)
    alpha = math.sin(omega) / (2.0 * quality)
    b0 = 1.0 + alpha * amplitude
    b1 = -2.0 * math.cos(omega)
    b2 = 1.0 - alpha * amplitude
    a0 = 1.0 + alpha / amplitude
    a1 = b1
    a2 = 1.0 - alpha / amplitude
    try:
        filtered = signal.sosfiltfilt(
            np.asarray([[b0 / a0, b1 / a0, b2 / a0, 1.0, a1 / a0, a2 / a0]]),
            values,
        )
    except ValueError as exc:
        raise ValueError("audio is too short for the selected EQ filter") from exc
    return np.ascontiguousarray(filtered, dtype=np.float64)


def level_audio(
    audio: np.ndarray,
    *,
    rms_target_db: float | None = None,
    peak_target: float = PEAK_TARGET,
) -> np.ndarray:
    """Normalize RMS when requested, always preserving the sample-peak ceiling."""
    if peak_target <= 0.0 or peak_target > 1.0:
        raise ValueError(f"peak target must be in (0, 1], got {peak_target}")
    values = as_mono(audio)
    if values.size == 0:
        return values
    peak = float(np.max(np.abs(values)))
    if peak < 1e-12:
        return values
    gain = float(peak_target) / peak
    if rms_target_db is not None:
        rms = float(np.sqrt(np.mean(values * values)))
        if rms > 1e-12:
            gain = min(gain, 10.0 ** (float(rms_target_db) / 20.0) / rms)
    return values * gain


def measure_audio_quality(audio: np.ndarray, sample_rate: int) -> AudioQuality:
    """Measure phase-independent quality facts for acceptance and live status."""
    values = as_mono(audio)
    rate = int(sample_rate)
    if values.size == 0 or rate <= 0:
        raise ValueError("audio must be nonempty and sample rate positive")
    peak = float(np.max(np.abs(values)))
    rms = float(np.sqrt(np.mean(values * values)))
    block = max(1, round(rate * 0.05))
    covered = values[: values.size // block * block]
    if covered.size:
        frame_rms = np.sqrt(
            np.mean(covered.reshape(-1, block).astype(np.float64) ** 2, axis=1)
        )
        low, high = np.percentile(frame_rms, (10, 90))
        contrast = 20.0 * math.log10(
            max(float(high) / max(float(low), 1e-12), 1e-12)
        )
    else:
        contrast = 0.0
    frequencies, power = signal.welch(
        values.astype(np.float64),
        fs=rate,
        window="hann",
        nperseg=min(2048, values.size),
        noverlap=min(1024, max(values.size // 2, 0)),
        scaling="spectrum",
    )
    usable = (frequencies >= 60.0) & (frequencies <= min(rate / 2.0, 8000.0))
    if not usable.any() or power[usable].sum() <= 0.0:
        raise ValueError("audio has no measurable spectrum from 60 Hz to 8 kHz")
    spectrum = np.maximum(power[usable], 1e-300)
    probabilities = spectrum / spectrum.sum()
    entropy = -float(np.sum(probabilities * np.log(probabilities))) / math.log(
        max(len(probabilities), 2)
    )
    flatness = float(np.exp(np.mean(np.log(probabilities))) / np.mean(probabilities))
    centroid = float(np.sum(frequencies[usable] * spectrum) / spectrum.sum())
    total = float(np.trapezoid(spectrum, frequencies[usable]))
    bands = {}
    for low_hz, high_hz in ((80, 300), (300, 1200), (1200, 3500), (3500, 8000)):
        selected = (frequencies >= low_hz) & (frequencies <= min(high_hz, rate / 2.0))
        bands[f"{low_hz}-{high_hz}Hz"] = (
            float(np.trapezoid(power[selected], frequencies[selected]) / total)
            if selected.sum() > 1 and total > 0.0
            else 0.0
        )
    return AudioQuality(
        sample_rate=rate,
        seconds=float(values.size) / rate,
        rms_dbfs=20.0 * math.log10(max(rms, 1e-12)),
        peak_dbfs=20.0 * math.log10(max(peak, 1e-12)),
        crest_db=20.0 * math.log10(max(peak / max(rms, 1e-12), 1e-12)),
        spectral_entropy=entropy,
        spectral_flatness=flatness,
        spectral_centroid_hz=centroid,
        speech_contrast_db=contrast,
        band_energy=bands,
    )


def realtime_spectral_entropy(
    audio_chunk: np.ndarray,
    sample_rate: int,
    *,
    window_s: float = 0.25,
) -> float:
    """Normalized entropy of one bounded 24 kHz-compatible realtime chunk.

    Call this from a streaming decoder after it has accumulated at least one
    short window. The newest samples are retained, so the operation is bounded
    even when a caller accidentally passes a growing buffer.
    """
    values = as_mono(audio_chunk)
    rate = int(sample_rate)
    duration = float(window_s)
    if rate <= 0 or not math.isfinite(duration) or duration <= 0.0:
        raise ValueError("sample rate and entropy window must be positive")
    if values.size == 0:
        raise ValueError("audio chunk is empty")
    size = min(values.size, max(32, round(rate * duration)))
    frame = values[-size:] * np.hanning(size)
    if float(np.sqrt(np.mean(frame * frame))) < 1e-10:
        return 0.0
    magnitude = np.abs(np.fft.rfft(frame))
    power = magnitude * magnitude
    power = np.maximum(power, 1e-300)
    probabilities = power / power.sum()
    return -float(np.sum(probabilities * np.log(probabilities))) / math.log(
        max(len(probabilities), 2)
    )


def resample_audio(audio: np.ndarray, orig_sr: int, target_sr: int = PUBLISH_SAMPLE_RATE) -> np.ndarray:
    """Resample with ``scipy.signal.resample_poly``."""
    values = as_mono(audio)
    orig = int(orig_sr)
    target = int(target_sr)
    if orig <= 0 or target <= 0:
        raise ValueError("sample rates must be positive")
    if orig == target or values.size == 0:
        return values
    divisor = math.gcd(orig, target)
    up = target // divisor
    down = orig // divisor
    converted = signal.resample_poly(values, up, down)
    return np.ascontiguousarray(converted, dtype=np.float64)


def improve(
    audio: np.ndarray,
    sample_rate: int,
    *,
    profile: str | CleanupProfile = "publish",
    hp_hz: float | None = None,
    peak_target: float | None = None,
    target_sr: int | None = None,
    threshold_db: float | None = None,
    pad_ms: float | None = None,
    trim: bool = True,
) -> ImproveResult:
    """Run a named cleanup profile and return 24 kHz mono float32 audio."""
    source_rate = int(sample_rate)
    if source_rate <= 0:
        raise ValueError("sample rate must be positive")
    try:
        selected = CLEANUP_PROFILES[profile] if isinstance(profile, str) else profile
    except KeyError as exc:
        known = ", ".join(sorted(CLEANUP_PROFILES))
        raise ValueError(f"unknown cleanup profile {profile!r}; known profiles: {known}") from exc
    if not isinstance(selected, CleanupProfile):
        raise ValueError(f"unknown cleanup profile {profile!r}")
    hp_hz = selected.highpass_hz if hp_hz is None else float(hp_hz)
    peak_target = selected.peak_target if peak_target is None else float(peak_target)
    target_sr = selected.target_sr if target_sr is None else int(target_sr)
    threshold_db = (
        selected.trim_threshold_db if threshold_db is None else float(threshold_db)
    )
    pad_ms = selected.trim_pad_ms if pad_ms is None else float(pad_ms)
    original = as_mono(audio)
    if original.size == 0:
        raise ValueError("audio is empty")
    input_seconds = float(original.size) / float(source_rate)

    if trim:
        trim_start, trim_end = trim_bounds(
            original, source_rate, threshold_db=threshold_db, pad_ms=pad_ms
        )
        trimmed = original[trim_start:trim_end]
    else:
        trim_start, trim_end = 0, original.size
        trimmed = original
    if trimmed.size == 0:
        raise ValueError("audio is silence at the trim threshold; nothing to publish")
    filtered = highpass(trimmed, source_rate, cutoff_hz=hp_hz)
    for frequency, q, gain_db in selected.eq:
        filtered = peaking_eq(
            filtered,
            source_rate,
            frequency_hz=frequency,
            q=q,
            gain_db=gain_db,
        )
    normalized = level_audio(
        filtered,
        rms_target_db=selected.rms_target_db,
        peak_target=peak_target,
    )
    published = resample_audio(normalized, source_rate, target_sr)
    final = np.ascontiguousarray(published, dtype=np.float32)
    output_seconds = float(final.size) / float(target_sr) if target_sr else 0.0
    peak = float(np.max(np.abs(final))) if final.size else 0.0
    return ImproveResult(
        audio=final,
        sample_rate=int(target_sr),
        input_sample_rate=source_rate,
        input_seconds=input_seconds,
        output_seconds=output_seconds,
        peak=peak,
        trim_start=int(trim_start),
        trimmed_samples=int(trimmed.size),
        stages={
            "profile": selected.name,
            "trim_threshold_db": float(threshold_db),
            "trim_pad_ms": float(pad_ms),
            "highpass_hz": float(hp_hz),
            "peak_target": float(peak_target),
            "rms_target_db": float(selected.rms_target_db or 0.0),
            "publish_hz": float(target_sr),
            "trimmed_samples": float(trimmed.size),
            "eq_bands": float(len(selected.eq)),
        },
    )
