"""Offline execution fence, audio validation, and durable receipt publication."""

from __future__ import annotations

import hashlib
import json
import os
import sys
import threading
import time
import wave
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from .contracts import SAMPLE_RATE, Request, WorkerError
from .preflight import preflight


_offline_lock = threading.RLock()
_offline_depth = 0


def _deny_network(event, _args):
    if _offline_depth and event in {
        "socket.connect", "socket.getaddrinfo", "socket.gethostbyname", "socket.gethostbyaddr",
        "socket.getnameinfo", "socket.sendto", "socket.sendmsg",
    }:
        raise WorkerError("network_forbidden", "Network access is disabled in model workers")


sys.addaudithook(_deny_network)


@contextmanager
def offline_runtime():
    global _offline_depth
    flags = {
        key: "1"
        for key in (
            "HF_HUB_OFFLINE",
            "TRANSFORMERS_OFFLINE",
            "HF_DATASETS_OFFLINE",
            "HF_HUB_DISABLE_TELEMETRY",
            "DO_NOT_TRACK",
            "GENAID_LOCAL_FILES_ONLY",
        )
    }
    flags["TOKENIZERS_PARALLELISM"] = "false"
    with _offline_lock:
        previous = {key: os.environ.get(key) for key in flags}
        _offline_depth += 1
        try:
            os.environ.update(flags)
            yield
        finally:
            _offline_depth -= 1
            for key, value in previous.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value


def check_deadline(deadline: float) -> None:
    if time.monotonic() >= deadline:
        raise WorkerError("generation_timeout", "Model worker exceeded its cooperative deadline")


def checked_audio(audio, *, max_seconds: float, allow_silence: bool = False):
    import numpy as np

    if hasattr(audio, "detach"):
        audio = audio.detach().float().cpu().numpy()
    values = np.asarray(audio)
    if values.ndim == 2 and values.shape[0] == 1:
        values = values[0]
    if values.ndim != 1 or values.size == 0 or values.size > SAMPLE_RATE * max_seconds:
        raise WorkerError("invalid_generated_audio", "Expected mono audio within the duration cap")
    if values.dtype.kind != "f" or not np.isfinite(values).all():
        raise WorkerError("invalid_generated_audio", "Audio must contain only finite floating-point samples")
    if not allow_silence and not np.any(values):
        raise WorkerError("invalid_generated_audio", "Model produced only silence")
    return np.ascontiguousarray(values, dtype=np.float32)


def read_pcm(
    path: Path,
    *,
    seconds: float,
    allow_silence: bool = False,
    resample: bool = False,
):
    import numpy as np

    from .preflight import inspect_wav

    info = inspect_wav(
        path,
        maximum=seconds,
        allowed_rates=(16_000, 22_050, 24_000, 44_100, 48_000)
        if resample
        else (SAMPLE_RATE,),
    )
    with wave.open(str(path), "rb") as handle:
        values = np.frombuffer(handle.readframes(handle.getnframes()), dtype="<i2").astype(np.float32) / 32768.0
    if info["sample_rate"] != SAMPLE_RATE:
        from math import gcd

        from scipy.signal import resample_poly

        factor = gcd(info["sample_rate"], SAMPLE_RATE)
        values = resample_poly(
            values,
            SAMPLE_RATE // factor,
            info["sample_rate"] // factor,
        ).astype(np.float32)
    return checked_audio(values, max_seconds=seconds, allow_silence=allow_silence)


def _replace_staged(staged: Path, destination: Path) -> None:
    os.replace(staged, destination)


def publish(request: Request, audio, provenance: dict) -> dict:
    import numpy as np

    from gen_audio.assets import asset_object
    from gen_audio.audio_metadata import tag_wav
    from gen_audio.full_cube import full_cube

    if request.output is None:
        raise WorkerError("missing_output", "Generation requires an output WAV")
    output = request.output
    manifest = output.with_suffix(".synth.json")
    cube_path = output.with_suffix(".cube.json")
    for destination in (output, manifest, cube_path):
        if destination.exists() or destination.is_symlink():
            raise FileExistsError(f"Refusing to overwrite {destination}")
    output.parent.mkdir(parents=True, exist_ok=True)
    audio = checked_audio(audio, max_seconds=request.max_seconds)
    pcm = np.rint(np.clip(audio, -1, 1) * 32767).astype("<i2")
    if not np.any(pcm):
        raise WorkerError("invalid_generated_audio", "Output quantizes to silence")
    token = uuid4().hex
    staged_wav = output.with_name(f".{output.name}.{token}.partial")
    staged_manifest = manifest.with_name(f".{manifest.name}.{token}.partial")
    staged_cube = cube_path.with_name(f".{cube_path.name}.{token}.partial")
    receipt = {
        "schema_version": "1.0",
        "ok": True,
        "synthesizedSpeech": True,
        "engine": request.engine,
        "output": str(output),
        "manifest": str(manifest),
        "sample_rate": SAMPLE_RATE,
        "samples": int(pcm.size),
        "duration_s": pcm.size / SAMPLE_RATE,
    }
    record = {
        **receipt,
        "task": "speech_to_speech" if request.input_audio else "script_tts",
        "transcript_verified": False,
        "output_semantics": (
            "generated_conversation_speech"
            if request.input_audio
            else "generated_script_speech"
        ),
        "clipped_samples": int(np.count_nonzero(np.abs(audio) > 1)),
        "peak": float(np.max(np.abs(audio))),
        "rms": float(np.sqrt(np.mean(np.square(audio, dtype=np.float64)))),
        "provenance": provenance,
    }
    try:
        with wave.open(str(staged_wav), "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(SAMPLE_RATE)
            handle.writeframes(pcm.tobytes())
        receipt["metadata"] = tag_wav(staged_wav, request.agent_names)
        with wave.open(str(staged_wav), "rb") as handle:
            if handle.getnframes() != pcm.size or handle.getframerate() != SAMPLE_RATE:
                raise WorkerError("publication_failed", "Written WAV failed verification")
            measured = np.frombuffer(handle.readframes(pcm.size), dtype="<i2")
            if not np.array_equal(measured, pcm):
                raise WorkerError("publication_failed", "Written PCM samples failed verification")
        clip = asset_object(
            staged_wav, kind="wav", derived_from=[], engine=request.engine,
            sample_rate=SAMPLE_RATE, n_frames=int(measured.size),
        )
        cube, _ = full_cube(
            measured.astype(np.float32) / 32768.0, SAMPLE_RATE,
            stem=output.stem, engine=request.engine, source_sha256=clip["sha256"],
        )
        cube["derived_from"] = [clip["uid"]]
        cube["source_wav"] = output.name
        cube.pop("wavUrl", None)
        cube.pop("pngUrl", None)
        encoded = json.dumps(cube, allow_nan=False, separators=(",", ":")).encode("utf-8")
        if len(encoded) > 8 * 1024 * 1024:
            raise WorkerError("publication_failed", "Generated cube exceeds the library size limit")
        staged_cube.write_bytes(encoded)
        receipt["sha256"] = clip["sha256"]
        receipt["cubeSha256"] = hashlib.sha256(encoded).hexdigest()
        receipt["cube"] = {
            "name": cube_path.name,
            "sha256": receipt["cubeSha256"],
            "source_sha256": clip["sha256"],
            "covers_s": cube["cube_covers_s"],
        }
        record.update(receipt)
        staged_manifest.write_text(
            json.dumps(record, indent=2, allow_nan=False) + "\n",
            encoding="utf-8",
        )
        _replace_staged(staged_wav, output)
        _replace_staged(staged_cube, cube_path)
        _replace_staged(staged_manifest, manifest)
    finally:
        staged_wav.unlink(missing_ok=True)
        staged_cube.unlink(missing_ok=True)
        staged_manifest.unlink(missing_ok=True)
    return receipt


def execute(request: Request, *, resident: dict | None = None) -> dict:
    report = preflight(request, resident=resident)
    if not report["ready"]:
        return report
    deadline = time.monotonic() + request.timeout_seconds
    started = time.perf_counter()
    with offline_runtime():
        if request.engine == "vibevoice":
            from .vibevoice import generate
        else:
            from .personaplex import generate
        audio, details = generate(request, report, deadline, resident=resident)
    check_deadline(deadline)
    elapsed = time.perf_counter() - started
    real_time_factor = elapsed / (audio.size / SAMPLE_RATE)
    execution = report["execution"]
    # Only expose placement and timing to remote hosts, not model paths or the device map.
    summary = {
        "runtime_repository": report["runtime"]["repository"],
        "runtime_revision": report["runtime"]["revision"],
        "execution": {
            "requested": {"backend": execution["requested"]["backend"]},
            "backend": execution["backend"],
            "precision": execution["precision"],
            "hardware": {"name": execution.get("hardware", {}).get("name")},
        },
        "timing": {"real_time_factor": real_time_factor},
    }
    for key in (
        "model_load_seconds", "peak_working_set_bytes", "time_to_first_audio_seconds",
        "voice_format", "voice_code", "voice_prompt_sha256",
    ):
        if key in details:
            summary[key] = details[key]
    receipt = publish(
        request,
        audio,
        {
            "runtime_revision": report["runtime"]["revision"],
            "runtime_repository": report["runtime"]["repository"],
            "runtime_requirements": report["runtime"]["requirements"],
            "model_dir": report["model_dir"],
            "weights": report["assets"]["weights"],
            "execution": execution,
            "offline": True,
            "timing": {
                "generation_seconds": elapsed,
                "includes_model_load": resident is None,
                "real_time_factor": real_time_factor,
            },
            "seed": request.seed,
            **details,
        },
    )
    receipt["provenance"] = summary
    return receipt
