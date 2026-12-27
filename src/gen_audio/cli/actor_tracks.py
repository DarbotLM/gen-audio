"""Resident Kokoro generation of immutable actor tracks from exact library transcripts."""

from __future__ import annotations

import hashlib
import json
import re
import time
from pathlib import Path

import numpy as np

from gen_audio.audio_io import read_wav, write_wav
from gen_audio.cast import Turn
from gen_audio.prompt_script import PERSONAS
from gen_audio.synth_kokoro_onnx import KokoroOnnxSynthesizer, resolve_model_paths
from gen_audio.voice_synthesis import REPO_ROOT, plan_persona_sample
from gen_audio.voices.agents import agent_voice


def _digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _write_json(path: Path, value: dict) -> None:
    staged = path.with_suffix(".partial")
    staged.write_text(json.dumps(value, indent=2, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")
    staged.replace(path)


def generate(output: Path) -> None:
    import onnxruntime as ort

    output = output.resolve()
    if output == REPO_ROOT or REPO_ROOT in output.parents:
        raise ValueError("Actor recordings must live in the external user library, not the embedded app")
    output.mkdir(parents=True, exist_ok=True)
    library = REPO_ROOT / "apps" / "desktop" / "public" / "library"
    clips = json.loads((library / "manifest.json").read_text(encoding="utf-8"))["clips"]
    imported = json.loads((library / "agentvoice" / "assets.json").read_text(encoding="utf-8"))["voices"]
    actors = [*PERSONAS, *(row["alias"] for row in imported)]
    model, voices = resolve_model_paths()
    model_sha, pack_sha = _digest(model), _digest(voices)
    styles: dict[str, str] = {}
    plans = {}
    with np.load(voices) as pack:
        for actor in actors:
            plan = plan_persona_sample(actor, "Casting validation.", 1, "neutral", 0)
            voice = plan.cast.speakers["1"].voice
            definition = agent_voice(voice)
            parts = definition["params"]["blend"] if definition else [{"voice_id": voice, "weight": 1}]
            style = sum(pack[part["voice_id"]].astype(np.float32) * part["weight"] for part in parts)
            digest = hashlib.sha256(style.astype("<f4").tobytes()).hexdigest()
            if digest in styles.values():
                raise ValueError(f"Duplicate actor style vector: {actor}")
            styles[actor], plans[actor] = digest, plan
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    options.inter_op_num_threads = 1
    session = ort.InferenceSession(str(model), sess_options=options, providers=["CPUExecutionProvider"])
    synth = KokoroOnnxSynthesizer(model, voices, session=session)
    manifest = {"schemaVersion": 1, "actors": [], "clips": {}}
    for actor, plan in plans.items():
        assignment = plan.cast.speakers["1"]
        manifest["actors"].append({"id": actor, "label": assignment.name, "voice": assignment.voice,
            "language": assignment.lang, "styleSha256": styles[actor]})
    manifest_path = library / "actor-tracks.json"
    for clip in clips:
        if not clip.get("wavUrl"):
            continue
        if not re.fullmatch(r"[a-z0-9_-]+", clip["id"]):
            raise ValueError("Invalid source clip id")
        receipt_path = library / (Path(clip["wavUrl"]).stem + ".synth.json")
        receipt = json.loads(receipt_path.read_text(encoding="utf-8")) if receipt_path.is_file() else {}
        texts = [turn.get("text") for turn in receipt.get("turns", [])]
        if not texts or any(not isinstance(text, str) or not text.strip() for text in texts):
            manifest["clips"][clip["id"]] = {"tracks": [], "reason": "Exact source transcript unavailable; original recording retained."}
            continue
        transcript_sha = hashlib.sha256(json.dumps(texts, ensure_ascii=False).encode("utf-8")).hexdigest()
        source_sha = _digest(library / Path(clip["wavUrl"]).name)
        tracks = []
        manifest["clips"][clip["id"]] = {"tracks": tracks, "sourceSha256": source_sha, "transcriptSha256": transcript_sha}
        folder = output / clip["id"]
        folder.mkdir(exist_ok=True)
        for actor, plan in plans.items():
            assignment = plan.cast.speakers["1"]
            filename = f"{actor}-{styles[actor][:12]}-{transcript_sha[:12]}.wav"
            wav = folder / filename
            record = wav.with_suffix(".json")
            started = time.perf_counter()
            if wav.exists() or record.exists():
                saved = json.loads(record.read_text(encoding="utf-8"))
                expected = {"transcriptSha256": transcript_sha, "styleSha256": styles[actor],
                            "actorId": actor, "sourceClipId": clip["id"], "sourceSha256": source_sha,
                            "sourceReceiptSha256": _digest(receipt_path), "modelSha256": model_sha,
                            "voicePackSha256": pack_sha, "engine": "kokoro_onnx"}
                if saved["sha256"] != _digest(wav) or any(saved.get(key) != value for key, value in expected.items()):
                    raise ValueError(f"Existing actor recording does not match its provenance: {wav}")
            else:
                turns = [Turn("1", text, assignment.name, index + 1) for index, text in enumerate(texts)]
                result = synth.synthesize_turns(turns, plan.cast, gap_s=float(receipt.get("gap_s", 0.35)),
                    improve_publish=True, cleanup_profile="agentvoice_24k")
                if result.sample_rate != 24000 or not np.isfinite(result.audio).all() or not np.any(result.audio):
                    raise ValueError(f"Invalid actor audio: {actor}")
                staged = wav.with_name(wav.stem + ".partial.wav")
                write_wav(staged, result.audio, result.sample_rate)
                staged.replace(wav)
                saved = {**result.manifest(), "actorId": actor, "sourceClipId": clip["id"], "sourceSha256": source_sha,
                    "sourceReceiptSha256": _digest(receipt_path), "transcriptSha256": transcript_sha, "styleSha256": styles[actor],
                    "sha256": _digest(wav), "engine": "kokoro_onnx", "modelSha256": model_sha,
                    "voicePackSha256": pack_sha, "generationSeconds": time.perf_counter() - started,
                    "identityNote": "Synthetic actor casting; not a clone of an original recorded speaker."}
                _write_json(record, saved)
            audio, rate = read_wav(wav)
            if rate != 24000 or not np.isfinite(audio).all() or not np.any(audio):
                raise ValueError(f"Stored actor audio failed verification: {actor}")
            track = {"actorId": actor, "label": assignment.name, "voice": assignment.voice,
                "url": f"/library/voice-samples/actor-tracks/{clip['id']}/{filename}",
                "sha256": saved["sha256"], "duration": len(audio) / rate, "bytes": wav.stat().st_size}
            if any(item["sha256"] == track["sha256"] for item in tracks):
                raise ValueError(f"Duplicate generated actor waveform: {actor}")
            tracks.append(track)
            _write_json(manifest_path, manifest)
            print(json.dumps({"clip": clip["id"], **track, "wallSeconds": time.perf_counter() - started}), flush=True)
    _write_json(manifest_path, manifest)
    print(f"ACTOR_TRACKS_VERIFIED actors={len(actors)} tracks={sum(len(c['tracks']) for c in manifest['clips'].values())}", flush=True)
