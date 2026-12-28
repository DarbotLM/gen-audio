"""Compare measured Studio runs using native revision 5 BitCubes and one ASR judge."""

import base64
import hashlib
import json
import math
from pathlib import Path

from .asr_wer import word_error_rate
from .studio_voice import TOOLS, analyze, run


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def measurements(folder):
    profile = folder / "voice.json"
    spec = json.loads(profile.read_bytes())
    identity = digest(profile)
    rows = {}
    for line in (
        (folder / "measurements.jsonl").read_text(encoding="utf-8-sig").splitlines()
    ):
        item = json.loads(line)
        name = item["engine"]
        if name not in TOOLS or item["profileSha256"].lower() != identity:
            raise ValueError(f"Unexpected engine or profile mismatch for {name}")
        if item["exit"] or item["result"].get("engine") != name or name in rows:
            raise ValueError(f"Failed, mislabeled or duplicate measurement for {name}")
        if not 0 < item["elapsed"] < 86400:
            raise ValueError("Invalid elapsed time")
        if (
            TOOLS[name][1] in {"speak", "clean"}
            and digest(folder / f"{name}.wav") != item["result"]["sha256"]
        ):
            raise ValueError(f"Audio digest mismatch for {name}")
        rows[name] = item
    if set(spec["engines"]) != {k for k in rows if TOOLS[k][1] == "speak"}:
        raise ValueError("Measured generation engines differ from the voice profile")
    if set(TOOLS) != set(rows):
        raise ValueError("Incomplete Studio suite")
    control = rows["kokoro"]["result"]["sha256"]
    for name, row in rows.items():
        if TOOLS[name][1] != "speak" and row.get("sourceSha256", "").lower() != control:
            raise ValueError(f"Control WAV mismatch for {name}")
    return spec, rows


def native_cube(folder, host, name):
    wav = folder / f"{name}.wav"
    files = [
        folder / f"{name}.{suffix}"
        for suffix in ("bitcube.json", "cube.png", "spectrogram.png")
    ]
    if not any(p.exists() for p in files):
        run(
            host,
            "bitcube",
            "--input",
            wav,
            "--output",
            files[0],
            "--png",
            files[1],
            "--spectrogram",
            files[2],
            "--stem",
            name,
        )
    data = json.loads(files[0].read_bytes())
    if (
        data["source_sha256"] != digest(wav)
        or data["cube_revision"] != 5
        or len(data["layers"]) != 8
        or data["n_points"] != len(data["points_preview"])
        or not all(p.read_bytes().startswith(b"\x89PNG\r\n\x1a\n") for p in files[1:])
    ):
        raise ValueError(f"Invalid native analysis for {name}")
    return data


def spectrum(path):
    """Absolute amplitudes on a shared 24 kHz grid, plus fractional band energy."""
    import numpy as np
    import soundfile as sf
    from scipy.signal import resample_poly

    data, rate = sf.read(path, always_2d=True)
    y = resample_poly(data.mean(axis=1), 24000, rate)
    windows = np.lib.stride_tricks.sliding_window_view(np.pad(y, 512), 1024)[::240]
    window = np.hanning(1024)
    mag = abs(np.fft.rfft(windows * window)) * (2 / window.sum())
    mag[:, [0, -1]] *= 0.5
    freq = np.fft.rfftfreq(1024, 1 / 24000)
    power = (mag**2).sum(axis=0)
    power /= max(float(power.sum()), 1e-15)
    bins = mag[:, 1:427].reshape(len(windows), 213, 2).max(axis=2)
    pixels = np.clip(20 * np.log10(np.maximum(bins, 1e-6)) + 100, 0, 100).astype(
        "uint8"
    )
    return {
        "bins": base64.b64encode(pixels.tobytes()).decode(),
        "high": float(power[freq >= 4000].sum() * 100),
        "bw95": float(freq[min(len(freq) - 1, power.cumsum().searchsorted(0.95))]),
    }


def db(value):
    return 20 * math.log10(max(value, 1e-9))


def report(folder: Path, host: Path):
    spec, rows = measurements(folder)
    results = []
    for name, row in rows.items():
        label, action, _ = TOOLS[name]
        result = row["result"]
        item = {
            "id": name,
            "label": label,
            "action": action,
            "elapsed": row["elapsed"],
            "result": result,
        }
        if action in {"speak", "clean"}:
            path = folder / f"{name}.wav"
            cube = native_cube(folder, host, name)
            if (
                cube["sample_rate"] != result["sampleRate"]
                or abs(cube["duration_s"] - result["seconds"]) > 1e-4
            ):
                raise ValueError(f"Timing mismatch for {name}")
            layers = cube["layers"]
            channel = cube["analysis"]["channels"][0]
            item.update(
                voice=spec["engines"].get(name, "Kokoro input"),
                rtf=row["elapsed"] / result["seconds"],
                rms=db(channel["rms"]),
                peak=db(channel["sample_peak"]),
                full=channel["full_scale_fraction"],
                score=cube["layer_score"],
                inv=cube["inv_hdr"],
                pitch=layers["pitch"]["measurement_median"],
                centroid=layers["timbre"]["measurement_median"],
                pace=layers["pace"]["measurement_median"],
                means={k: v["mean"] for k, v in layers.items()},
                transcript=analyze("nemotron-asr", path, None)["transcript"],
                **spectrum(path),
            )
        elif action == "transcribe":
            item["transcript"] = result["transcript"]
        if "transcript" in item:
            item["wer"] = word_error_rate(spec["text"], item["transcript"])
        results.append(item)
    summary = {
        "profile": spec,
        "profileHash": digest(folder / "voice.json"),
        "hostHash": digest(host),
        "contractsHash": digest(host.with_name("WingenAudio.Contracts.dll"))
        if host.with_name("WingenAudio.Contracts.dll").exists()
        else None,
        "started": next(iter(rows.values()))["started"],
        "rows": results,
    }
    telemetry = folder / "telemetry.json"
    if telemetry.is_file():
        observed = json.loads(telemetry.read_bytes())
        for worker in observed["workers"]:
            if rows[worker["id"]]["result"]["sha256"] != worker["sha256"]:
                raise ValueError("Worker telemetry belongs to another recording")
        summary["telemetry"] = observed
    for trial in ("retest", "english"):
        retest = folder / f"fonnx-{trial}.jsonl"
        if not retest.is_file():
            continue
        checks = {}
        for line in retest.read_text(encoding="utf-8-sig").splitlines():
            entry = json.loads(line)
            key = entry["name"]
            if (
                key not in spec["engines"]
                or key in checks
                or entry["result"].get("engine") != "copilot"
                or entry["sourceSha256"].lower() != rows[key]["result"]["sha256"]
            ):
                raise ValueError(f"Inconsistent FONNX retest for {key}")
            entry["wer"] = word_error_rate(spec["text"], entry["result"]["transcript"])
            checks[key] = entry
        if set(checks) != set(spec["engines"]):
            raise ValueError("Incomplete FONNX retest")
        summary[trial] = checks
    compact = json.dumps(
        summary, allow_nan=False, ensure_ascii=True, separators=(",", ":")
    )
    (folder / "comparison.json").write_text(compact, encoding="utf8")
    for item in results:
        if "bins" in item:
            name = item["id"]
            for key, suffix, mime in (
                ("wav", "wav", "audio/wav"),
                ("cube", "cube.png", "image/png"),
                ("spectrogram", "spectrogram.png", "image/png"),
            ):
                item[key] = (
                    f"data:{mime};base64,"
                    + base64.b64encode(
                        (folder / f"{name}.{suffix}").read_bytes()
                    ).decode()
                )
    from .studio_comparison import PAGE

    payload = json.dumps(
        summary, allow_nan=False, ensure_ascii=True, separators=(",", ":")
    ).replace("<", r"\u003c")
    destination = folder / "index.html"
    destination.write_text(PAGE.replace("__RESULTS__", payload), encoding="utf8")
    return destination
