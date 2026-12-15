"""Render a playable approximation from a Gen-Audio ga-ember spectrogram.

Usage: python scripts/spectrogram_preview.py LIBRARY OUTPUT
Reads the AgentVoice catalog and writes separately named PCM16 previews and receipts.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import wave
from pathlib import Path

import numpy as np
from PIL import Image

from gen_audio.audio_io import read_wav, write_wav
from gen_audio.improve import improve, measure_audio_quality
from gen_audio.spectrogram_strip import ANCHORS
from gen_audio.inverse_hdr_preview import shape_voice, voiced_excitation


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def band_levels(path: Path, size: tuple[int, int]) -> np.ndarray:
    with Image.open(path) as image:
        if image.size != size:
            raise ValueError(f"Spectrogram dimensions differ from its catalog: {path}")
        rgb = np.asarray(image.convert("RGB"), dtype=np.uint32)
    codes = (rgb[:, :, 0] << 16) | (rgb[:, :, 1] << 8) | rgb[:, :, 2]
    colors, inverse = np.unique(codes.ravel(), return_inverse=True)
    pixels = np.column_stack((colors >> 16, (colors >> 8) & 255, colors & 255))
    # Project each rounded PNG color onto its closest segment of the original palette.
    directions = np.diff(ANCHORS, axis=0)
    deltas = pixels[:, None, :] - ANCHORS[None, :-1, :]
    along = np.clip((deltas * directions).sum(axis=2) / (directions**2).sum(axis=1), 0, 1)
    segment = ((deltas - along[:, :, None] * directions)**2).sum(axis=2).argmin(axis=1)
    levels = (segment + along[np.arange(len(colors)), segment]) / len(directions)
    return levels[inverse].reshape(codes.shape)[::-1].T


def render(image: Path, fields: dict, params: dict, samples: int, target: Path, cube: dict | None = None) -> None:
    rate, n_fft, hop = (fields[k] for k in ("sample_rate_hz", "n_fft", "hop_frames"))
    width, bands = fields["width_px"], fields["n_bands"]
    values = band_levels(image, (width, bands))
    amplitudes = 10 ** ((1 - values) * fields["db_floor"] / 20)
    amplitudes[values == 0] = 0  # Pixels clamped to the display floor carry no measurable energy.
    edges = np.geomspace(params["f_min_hz"], params["f_max_hz"], bands + 1)
    frequencies = np.fft.rfftfreq(n_fft, 1 / rate)
    bins = np.searchsorted(edges, frequencies, side="right") - 1
    keep = (bins >= 0) & (bins < bands)
    window = np.hanning(n_fft)
    step = min(n_fft // 4, hop)
    covered = min(samples, width * hop)
    if cube is not None:
        pulses, voicing = voiced_excitation(amplitudes, edges, rate, hop, covered)
        pulses = np.pad(pulses, n_fft // 2)
        pulse_frames = np.lib.stride_tricks.sliding_window_view(pulses, n_fft)
        amplitudes = shape_voice(amplitudes, edges, cube, rate, hop)
    # Work in batches so even hour-long clips never allocate a dense frame × FFT matrix.
    audio = np.zeros(covered + n_fft, dtype=np.float32)
    rng = np.random.default_rng(20261130)
    centers = np.arange(0, covered, step)
    for start in range(0, len(centers), 128):
        batch = centers[start:start + 128]
        columns = np.clip(batch / hop - .5, 0, width - 1)
        left = columns.astype(int)
        blend = (columns - left)[:, None]
        envelope = amplitudes[left] * (1 - blend) + amplitudes[np.minimum(left + 1, width - 1)] * blend
        spectrum = np.zeros((len(batch), len(bins)), dtype=np.complex64)
        phase = rng.uniform(0, 2 * np.pi, size=(len(batch), int(keep.sum())))
        excitation = np.exp(1j * phase)
        if cube is not None:
            harmonic = np.fft.rfft(pulse_frames[batch] * window, axis=1)[:, keep]
            norm = np.sqrt(np.mean(np.abs(harmonic) ** 2, axis=1, keepdims=True))
            harmonic /= np.maximum(norm, 1e-9)
            mix = np.interp(columns, np.arange(len(voicing)), voicing)[:, None]
            mix = mix * np.clip((4800 - frequencies[keep]) / 1800, 0, 1)
            # Coherent pulses add across adjacent Hann windows; random phase does not.
            excitation = np.sqrt(1 - mix**2) * excitation + .68 * mix * harmonic
        spectrum[:, keep] = envelope[:, bins[keep]] * excitation
        frames = np.fft.irfft(spectrum, n=n_fft, axis=1) * window
        for center, frame in zip(batch, frames):
            audio[center:center + n_fft] += frame
    audio = audio[n_fft // 2:n_fft // 2 + covered]
    # The image discards absolute gain. Match active-level RMS across previews and
    # reserve peak headroom. Short tapers prevent a click where coverage starts or ends.
    taper = min(round(rate * .008), covered // 2)
    if taper:
        ramp = np.sin(np.linspace(0, np.pi / 2, taper)) ** 2
        audio[:taper] *= ramp
        audio[-taper:] *= ramp[::-1]
    block = min(max(1, round(rate * .05)), covered)
    windows = audio[:covered // block * block].reshape(-1, block)
    power = np.einsum("ij,ij->i", windows, windows, dtype=np.float64) / block
    active = power[power > max(power.max() * .001, 1e-24)]
    rms = np.sqrt(active.mean()) if len(active) else 0.0
    gain = 32767 * min(10 ** (-20 / 20) / max(rms, 1e-12),
                       10 ** (-3 / 20) / max(float(np.abs(audio).max()), 1e-12))
    with wave.open(str(target), "wb") as wav:
        wav.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        for start in range(0, len(audio), rate * 10):
            wav.writeframesraw(np.rint(audio[start:start + rate * 10] * gain).astype("<i2").tobytes())
        wav.writeframesraw(bytes((samples - covered) * 2))


def render_bitdot_preview(image, fields, params, samples, target, cube, target_rate, host, evidence):
    """Apply the saved layers, then publish the native v4 archive's decoded audio."""
    executable = host or shutil.which("wingen.audio") or Path(os.environ.get("LOCALAPPDATA", ".")) / "Gen-Audio/wingen.audio.exe"
    if not Path(executable).is_file():
        raise ValueError("Inverse-HDR preview requires the native Wingen CLI; supply --bitdot-host")

    def native(*options):
        subprocess.run([str(executable), *map(str, options)], check=True, stdout=subprocess.DEVNULL)

    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp)
        clean = work / "cleaned.wav"
        v4 = work / "eight-layers.json"
        archive = work / "voice.bdt"
        decoded = work / "decoded.wav"
        render(image, fields, params, samples, clean, cube)
        native("cube-layers", "--input", clean, "--output", v4,
               "--stem", image.stem.removesuffix("_spec2d"), "--engine", "spectrogram-preview")
        native("bitdot", "pack", "--input", clean, "--cube", v4, "--output", archive,
               "--sample-rate", target_rate, "--bits", 8, "--law", "mulaw")
        native("bitdot", "unpack", "--input", archive, "--output", decoded)
        shutil.copyfile(decoded, target)
        if evidence:
            evidence.mkdir(parents=True, exist_ok=True)
            for artifact in (clean, v4, archive, decoded):
                shutil.copyfile(artifact, evidence / artifact.name)
        return dict(cleaned_sha256=sha256(clean), archive_sha256=sha256(archive),
                    bits=8, law="mulaw", input_rate=fields["sample_rate_hz"])


def render_source_clean_preview(source: Path, expected: str, sample_rate: int, target: Path) -> dict:
    """Preserve source phase and timing while applying a bounded, documented voice cleanup."""
    if sha256(source) != expected:
        raise ValueError(f"Source-clean input hash differs from the catalog: {source}")
    audio, source_rate = read_wav(source)
    before = measure_audio_quality(audio, source_rate)
    cleaned = improve(audio, source_rate, profile="agentvoice_24k", trim=False)
    write_wav(target, cleaned.audio, cleaned.sample_rate, subtype="PCM_16")
    with wave.open(str(target), "rb") as wav:
        if wav.getframerate() != sample_rate or wav.getnchannels() != 1:
            raise ValueError(f"Source-clean output format differs from the recipe: {target}")
    return {
        "method": "source-clean-v1",
        "profile": "bitdot-reference-natural-v1",
        "cleanup_profile": "agentvoice_24k",
        "quality_before": before.as_dict(),
        "quality_after": measure_audio_quality(cleaned.audio, cleaned.sample_rate).as_dict(),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("library", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--alias", action="append", dest="aliases",
                        help="Render only this AgentVoice alias; repeat for multiple aliases")
    parser.add_argument("--source-audio", type=Path,
                        help="Exact source WAV for a single source-clean alias")
    parser.add_argument("--bitdot-host", type=Path, help="Wingen executable for catalog entries with an inverse-HDR recipe")
    parser.add_argument("--bitdot-artifacts", type=Path, help="Keep cleaned inputs, v4 cubes and bitdot archives outside the preview folder")
    args = parser.parse_args()
    catalog = json.loads((args.library / "agentvoice/assets.json").read_text(encoding="utf-8"))
    assets = {asset["uid"]: asset for asset in catalog["assets"]}
    recipes_path = args.library / "agentvoice/preview-recipes.json"
    recipes = json.loads(recipes_path.read_text(encoding="utf-8")) if recipes_path.exists() else {}
    args.output.mkdir(parents=True, exist_ok=True)
    multiple_sets = len({voice["set"] for voice in catalog["voices"]}) > 1
    records = []
    aliases = set(args.aliases or [])
    if args.aliases:
        unknown = aliases - {voice["alias"] for voice in catalog["voices"]}
        if unknown:
            parser.error(f"Unknown AgentVoice alias(es): {', '.join(sorted(unknown))}")
    if args.source_audio and len(aliases) != 1:
        parser.error("--source-audio requires exactly one --alias")
    manifest_path = args.output / "manifest.json"
    previous_manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.exists() else {}
    previous_by_alias = {record["alias"]: record for record in previous_manifest.get("clips", [])}
    catalog_output_manifest = args.library / "agentvoice/previews/manifest.json"
    catalog_previous = json.loads(catalog_output_manifest.read_text(encoding="utf-8")) \
        if catalog_output_manifest.exists() else previous_manifest
    catalog_previous_by_alias = {
        record["alias"]: record for record in catalog_previous.get("clips", [])
    }
    records_by_alias = dict(previous_by_alias)
    for voice in catalog["voices"]:
        if aliases and voice["alias"] not in aliases:
            continue
        if not voice.get("spectrogram_uid"):
            continue
        clip = assets[voice["clip_uid"]]
        spec = assets[voice["spectrogram_uid"]]
        media = next(m for m in spec["media"] if m["role"] == "spectrogram_png")
        source = next(m for m in clip["media"] if m["role"] == "wav")
        fields = spec["fields"]
        if fields["colormap"] != "ga-ember" or fields["source_sha256"] != source["sha256"]:
            raise ValueError(f"Unsupported palette or catalog identity mismatch for {voice['alias']}")
        image = (args.library / media["path"]).resolve()
        if not image.is_relative_to(args.library.resolve()) or sha256(image) != media["sha256"]:
            raise ValueError(f"Spectrogram path or hash mismatch for {voice['alias']}")
        stem = Path(source["path"]).stem
        folder = args.output / voice["set"] if multiple_sets else args.output
        if not folder.resolve().is_relative_to(args.output.resolve()):
            raise ValueError(f"Invalid catalog set for {voice['alias']}")
        folder.mkdir(parents=True, exist_ok=True)
        dest = folder / f"{stem}.spectrogram-preview.wav"
        rate = fields["sample_rate_hz"]
        samples = round(fields["duration_ms"] * rate / 1000)
        represented = min(samples, fields["width_px"] * fields["hop_frames"])
        recipe = recipes.get(source["sha256"])
        processing = {}
        with tempfile.NamedTemporaryFile(dir=folder, suffix=".wav", delete=False) as tmp:
            staging = Path(tmp.name)
        try:
            if recipe:
                if recipe["method"] == "source-clean-v1":
                    target_rate = recipe["sample_rate"]
                    if args.source_audio:
                        processing = render_source_clean_preview(
                            args.source_audio, source["sha256"], target_rate, staging
                        )
                    else:
                        preserved = previous_by_alias.get(voice["alias"])
                        if not preserved or preserved.get("method") != recipe["method"]:
                            preserved = catalog_previous_by_alias.get(voice["alias"])
                        curated = args.output / voice["set"] / preserved.get("file", "").split("/")[-1] \
                            if multiple_sets and preserved else dest
                        if not curated.is_file() and preserved:
                            curated = args.library / "agentvoice/previews" / preserved["file"]
                        if (not preserved or not curated.is_file()
                                or preserved.get("method") != recipe["method"]
                                or sha256(curated) != preserved.get("preview_sha256")):
                            raise ValueError(
                                f"{voice['alias']} has a curated source-clean recipe; "
                                "supply --source-audio and --alias to regenerate it"
                            )
                        shutil.copyfile(curated, staging)
                        processing = {
                            key: preserved[key] for key in (
                                "method", "profile", "cleanup_profile", "quality_before",
                                "quality_after", "reference_wav_sha256"
                            ) if key in preserved
                        }
                    processing["reference_wav_sha256"] = recipe["reference_wav_sha256"]
                    rate = target_rate
                    samples = round(samples * target_rate / fields["sample_rate_hz"])
                    represented = round(represented * target_rate / fields["sample_rate_hz"])
                elif recipe["method"] != "inverse-hdr-voice-v1":
                    raise ValueError(f"Unknown preview recipe for {stem}")
                else:
                    cube_medium = next(m for m in assets[voice["cube_uid"]]["media"] if m["role"] == "cube_json")
                    cube_path = (args.library / cube_medium["path"]).resolve()
                    if not cube_path.is_relative_to(args.library.resolve()) or sha256(cube_path) != cube_medium["sha256"]:
                        raise ValueError(f"Cube path or catalog hash mismatch for {stem}")
                    cube = json.loads(cube_path.read_text(encoding="utf-8"))
                    if cube["source_sha256"] != source["sha256"] or cube["sample_rate"] != rate:
                        raise ValueError(f"Cube does not describe the original {stem}")
                    target_rate = recipe["sample_rate"]
                    evidence = args.bitdot_artifacts / source["sha256"] if args.bitdot_artifacts else None
                    processing = render_bitdot_preview(image, fields, spec["provenance"]["params"], samples, staging,
                                                       cube, target_rate, args.bitdot_host, evidence)
                    processing.update(method=recipe["method"], source_cube_sha256=cube_medium["sha256"])
                    samples = round(samples * target_rate / rate)
                    represented = round(represented * target_rate / rate)
                    rate = target_rate
            else:
                render(image, fields, spec["provenance"]["params"], samples, staging)
            with wave.open(str(staging), "rb") as wav:
                if (wav.getframerate(), wav.getnchannels(), wav.getnframes()) != (rate, 1, samples):
                    raise ValueError(f"Unexpected rendered WAV format for {dest}")
            staging.replace(dest)
        finally:
            staging.unlink(missing_ok=True)
        records_by_alias[voice["alias"]] = dict(
            alias=voice["alias"], file=dest.relative_to(args.output).as_posix(), frames=samples,
            sample_rate=rate, represented_frames=represented, **processing,
            source_wav_sha256=source["sha256"], source_image_sha256=media["sha256"],
            preview_sha256=sha256(dest)
        )
        print(f"{voice['alias']} ({samples / rate:.3f} s)", flush=True)
    records = [records_by_alias[voice["alias"]] for voice in catalog["voices"]
               if voice["alias"] in records_by_alias]
    manifest_path.write_text(json.dumps({
        "method": "Default unless overridden by the clip method: ga-ember band magnitudes, interpolated between columns, deterministic random phase, Hann overlap-add, active RMS target -20 dBFS, peak ceiling -3 dBFS, 8 ms edge tapers; uncovered tail zero-filled",
        "identity": "Approximate sonifications unless a record names a curated source-clean method. Source-clean records retain the original waveform's phase, timing and voice identity.",
        "clips": records}, indent=2) + "\n", encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
