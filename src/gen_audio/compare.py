"""Score existing WAV files with the cube metrics.

Pass renders you already have (kokoro-onnx output, or a WAV from an external
engine). This does not synthesize, and it does not pick a winner.
"""

from __future__ import annotations

import hashlib
import json
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

import numpy as np
import soundfile as sf

from gen_audio.asr_wer import (
    configured_recognizer, load_local_whisper, samples_16k, transcribe, whisper_transcript, word_error_rate,
)
from gen_audio.audio_io import read_wav
from gen_audio.cube_revision import measure
from gen_audio.engines import ENGINES


def score_wav(engine_id: str, path: Path | str) -> dict:
    """Measure one file and attach its engine label.

    Unregistered ids are allowed so a local render can be scored before an
    adapter exists. ``registered`` is false in that case.
    """
    row, _, _ = _read_score(engine_id, Path(path))
    return row


def _read_score(engine_id: str, audio_path: Path) -> tuple[dict, np.ndarray, int]:
    engine = engine_id.strip()
    if not engine:
        raise ValueError("engine id is empty")
    audio, sample_rate = read_wav(audio_path)
    file_info = sf.info(audio_path)
    with audio_path.open("rb") as source:
        sha256 = hashlib.file_digest(source, "sha256").hexdigest()
    manifest = audio_path.with_suffix(".synth.json")
    identity = "caller_supplied"
    if manifest.is_file():
        receipt = json.loads(manifest.read_text(encoding="utf-8-sig"))
        if not isinstance(receipt, dict) or receipt.get("engine") != engine:
            raise ValueError(f"Engine label conflicts with {manifest.name}")
        claimed = receipt.get("sha256") or receipt.get("output_sha256")
        if not claimed and isinstance(receipt.get("outside_repo"), dict):
            # Legacy library manifests index the WAV by its original export path.
            claimed = next((v.get("sha256") for k, v in receipt["outside_repo"].items()
                            if Path(k).name == audio_path.name and isinstance(v, dict)), None)
        if claimed and claimed != sha256:
            raise ValueError(f"Audio digest conflicts with {manifest.name}")
        if claimed:
            identity = "matching_synthesis_receipt"
    metrics = measure(audio, sample_rate)
    spec = ENGINES.get(engine)
    seconds = (audio.size / sample_rate) if sample_rate else 0.0
    return {
        "engine": engine,
        "engine_source": identity,
        "registered": spec is not None,
        "engine_kind": None if spec is None else spec.kind,
        "engine_status": None if spec is None else spec.status,
        "path": str(audio_path),
        "source": {
            "sha256": sha256,
            "bytes": audio_path.stat().st_size,
            "frames": file_info.frames,
            "channels": file_info.channels,
            "format": file_info.format,
            "subtype": file_info.subtype,
        },
        "sample_rate": sample_rate,
        "seconds": seconds,
        "metrics": metrics.to_dict(),
    }, audio, sample_rate


def _mfcc_signature(audio_16k: np.ndarray) -> np.ndarray | None:
    """Unit vector of the means and standard deviations of MFCCs 2-20, not a speaker ID."""
    from scipy.fft import dct

    if not audio_16k.size or not np.any(audio_16k):
        return None
    n_fft, n_mels = 512, 40
    hz = 700 * (10 ** np.linspace(0, np.log10(1 + 8000 / 700), n_mels + 2) - 1)
    bins = np.floor((n_fft + 1) * hz / 16000).astype(int)
    filters = np.zeros((n_mels, n_fft // 2 + 1))
    for band, (left, center, right) in enumerate(zip(bins, bins[1:], bins[2:])):
        filters[band, left:center] = np.arange(center - left) / max(1, center - left)
        filters[band, center:right] = (right - np.arange(center, right)) / max(1, right - center)
    frames = np.lib.stride_tricks.sliding_window_view(np.pad(audio_16k, n_fft // 2), n_fft)[::160]
    window = np.hanning(n_fft)
    total, squares = np.zeros(19), np.zeros(19)
    for start in range(0, len(frames), 256):
        power = np.abs(np.fft.rfft(frames[start:start + 256] * window, axis=1)) ** 2
        coeff = dct(np.log(power @ filters.T + 1e-10), axis=1, norm="ortho")[:, 1:20]
        total += coeff.sum(axis=0)
        squares += np.square(coeff).sum(axis=0)
    mean = total / len(frames)
    signature = np.concatenate((mean, np.sqrt(np.maximum(0, squares / len(frames) - mean**2))))
    norm = np.linalg.norm(signature)
    return signature / norm if norm > 1e-10 else None


def score_files(
    items: list[tuple[str, Path | str]], *, reference: str | None = None,
    whisper_models: tuple[str, ...] = (), spoken_forms: bool = False, timbre: bool = False,
) -> list[dict]:
    """Score existing renders in order. Optional transcripts all use the same exact reference."""
    if reference is None and (whisper_models or spoken_forms):
        raise ValueError("transcript scoring needs --reference")
    if reference is not None and not reference.strip():
        raise ValueError("reference text is empty")
    if timbre and len(items) < 2:
        raise ValueError("timbre comparison needs at least two inputs")
    models = {}
    if reference is not None:
        models = {name: load_local_whisper(name) for name in dict.fromkeys(whisper_models)}
    try:
        whisper_version = version("faster-whisper")
    except PackageNotFoundError:
        whisper_version = None
    rows = []
    signatures = []
    for engine, path in items:
        row, audio, rate = _read_score(engine, Path(path))
        rows.append(row)
        if reference is None and not timbre:
            continue
        if models or timbre:
            mono = samples_16k(audio, rate)
        if reference is not None:
            row["reference"] = reference
            if models:
                row["whisper_scores"] = {}
            else:
                package, model_id = configured_recognizer()
                hypothesis = transcribe(path)
                row["asr_score"] = {
                    "recognizer": {"package": package, "model": Path(model_id).name},
                    "transcript": hypothesis,
                    "wer_raw": word_error_rate(reference, hypothesis),
                }
                if spoken_forms:
                    row["asr_score"]["wer_normalized"] = word_error_rate(reference, hypothesis, spoken_forms=True)
            for name, model in models.items():
                hypothesis = whisper_transcript(model, mono)
                score = {
                    "recognizer": {
                        "package": "faster-whisper",
                        "package_version": whisper_version,
                        "model": name,
                    },
                    "transcript": hypothesis,
                    "wer_raw": word_error_rate(reference, hypothesis),
                }
                if spoken_forms:
                    score["wer_normalized"] = word_error_rate(reference, hypothesis, spoken_forms=True)
                row["whisper_scores"][name] = score
        if timbre:
            signature = _mfcc_signature(mono)
            row["mfcc_distance_to_prior"] = [
                float(1 - np.clip(signature @ prior, -1, 1)) if signature is not None and prior is not None else None
                for prior in signatures
            ]
            signatures.append(signature)
    return rows
