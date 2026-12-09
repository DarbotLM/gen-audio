"""Generate real contextual actor performances with the isolated local Qwen runtime."""

from __future__ import annotations

import hashlib
import json
import os
import re
import time
from pathlib import Path

import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[2]
PERFORMANCE_NAMES = {
    "Studio neutral",
    "Upbeat collaborator",
    "Quiet reassurance",
    "Deep and resonant",
    "Broadcast presenter",
    "Warm storyteller",
    "Technical guide",
    "Patient insurance agent",
}


def _digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _write_json(path: Path, data: dict) -> None:
    pending = path.with_suffix(".partial")
    pending.write_text(json.dumps(data, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    pending.replace(path)


def _sample_filename(plan_sha: str, delivery: str) -> str:
    slug = re.sub("[^a-z0-9]+", "-", delivery.lower()).strip("-")
    return f"{plan_sha[:16]}-{slug}.wav"


def _verify_performances(folder: Path, plan_sha: str, performances: dict, seen: set[str]) -> None:
    import soundfile as sf

    actor = folder.name
    if set(performances) != PERFORMANCE_NAMES:
        raise ValueError(f"Stored actor must have all eight named performances: {actor}")
    for name, sample in performances.items():
        path = folder / _sample_filename(plan_sha, name)
        if (sample["url"] != f"/library/voice-samples/designed-actors/{actor}/{path.name}"
                or sample["voice"] != f"designed-{actor}" or sample["delivery"] != name
                or sample["engine"] != "qwen_voice_design" or sample["kind"] != "synthesized"):
            raise ValueError(f"Stored performance does not match the design: {actor}/{name}")
        if path.stat().st_size != sample["bytes"] or _digest(path) != sample["sha256"]:
            raise ValueError(f"Stored performance integrity failed: {actor}/{name}")
        audio, rate = sf.read(path)
        duration = len(audio) / rate
        if (rate != 24000 or audio.ndim != 1 or not 2 <= duration <= 30
                or duration != sample["duration"] or not np.isfinite(audio).all()
                or not np.any(audio) or sample["sha256"] in seen):
            raise ValueError(f"Invalid or duplicate stored performance: {actor}/{name}")
        seen.add(sample["sha256"])


def generate_performances(output: Path, model_path: Path | None = None) -> None:
    import soundfile as sf
    import torch
    from transformers.utils.logging import disable_progress_bar
    from qwen_tts import Qwen3TTSModel
    from gen_audio.prompt_script import PERSONAS

    output = output.resolve()
    if output == REPO_ROOT or REPO_ROOT in output.parents:
        raise ValueError("Generated performances must live in the external user library")
    model_catalog = json.loads(
        (REPO_ROOT / "runtimes" / "voice-models.json").read_text(encoding="utf-8")
    )["models"]["qwen_voice_design"]
    model_path = (
        model_path or REPO_ROOT / model_catalog["directory"]
    ).resolve()
    lock = json.loads((model_path / "download.json").read_text(encoding="utf-8"))
    if (lock.get("repository"), lock.get("revision"), lock.get("license")) != (
        model_catalog["repository"],
        model_catalog["revision"],
        model_catalog["license"],
    ):
        raise ValueError("Local Qwen model identity does not match the runtime catalog")
    if {item.get("file") for item in lock["files"]} != set(model_catalog["files"]):
        raise ValueError("Local Qwen model manifest files do not match the runtime catalog")
    for item in lock["files"]:
        path = (model_path / item["file"]).resolve()
        if model_path not in path.parents:
            raise ValueError(f"Local Qwen model file escapes its root: {item['file']}")
        if path.stat().st_size != item["bytes"] or _digest(path) != item["sha256"]:
            raise ValueError(f"Local Qwen model verification failed: {item['file']}")
    config = json.loads((REPO_ROOT / "voices" / "designed_actors.json").read_text(encoding="utf-8"))
    library = REPO_ROOT / "apps" / "desktop" / "public" / "library"
    imported = json.loads((library / "agentvoice" / "assets.json").read_text(encoding="utf-8"))["voices"]
    expected = {*PERSONAS, *(row["alias"] for row in imported)}
    if set(config["actors"]) != expected or set(config["performances"]) != PERFORMANCE_NAMES:
        raise ValueError("Designed casting must cover every catalog actor with eight performances")
    if any(re.fullmatch(r"[a-z][a-z0-9_]{0,63}", actor) is None for actor in expected):
        raise ValueError("Designed casting contains an unsafe actor id")
    runtime = REPO_ROOT / "runtimes" / "qwen-voice-design"
    code_sha = hashlib.sha256(b"".join(path.read_bytes() for path in sorted((runtime / "qwen_tts").rglob("*.py")))).hexdigest()
    labels = {actor: persona["name"] for actor, persona in PERSONAS.items()}
    labels.update({row["alias"]: row["alias"].replace("_", " ").title() for row in imported})
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    torch.set_num_threads(4)
    disable_progress_bar()
    model = None
    output.mkdir(parents=True, exist_ok=True)
    manifest = {"schemaVersion": 1, "complete": False, "engine": "qwen_voice_design", "actors": {}}
    seen = set()
    for actor, description in config["actors"].items():
        seed = int(hashlib.sha256(actor.encode()).hexdigest()[:8], 16)
        plan = {"actor": actor, "description": description, "text": config["text"],
                "performances": config["performances"], "seed": seed, "modelRevision": lock["revision"],
                "modelSha256": next(item["sha256"] for item in lock["files"] if item["file"] == "model.safetensors"),
                "runtimeSha256": code_sha, "configVersion": config["version"]}
        plan_sha = hashlib.sha256(json.dumps(plan, sort_keys=True).encode()).hexdigest()
        folder = output / actor
        folder.mkdir(exist_ok=True)
        record_path = folder / f"{plan_sha[:16]}.json"
        started = time.perf_counter()
        if record_path.exists():
            record = json.loads(record_path.read_text(encoding="utf-8"))
            if record.get("planSha256") != plan_sha or record.get("plan") != plan:
                raise ValueError(f"Stored performance plan changed: {actor}")
        else:
            if model is None:
                print("LOADING_VERIFIED_LOCAL_QWEN", flush=True)
                model = Qwen3TTSModel.from_pretrained(str(model_path), device_map="cpu",
                    dtype=torch.float32, attn_implementation="eager", local_files_only=True)
            instructions = [f"{description} Keep this actor's defining accent, timbre, and vocal identity. {context}"
                            for context in config["performances"].values()]
            torch.manual_seed(seed)
            print(json.dumps({"actor": actor, "state": "generating", "performances": 8}), flush=True)
            waves, rate = model.generate_voice_design(text=[config["text"]] * 8,
                language=["English"] * 8, instruct=instructions, max_new_tokens=384, do_sample=True)
            if rate != 24000 or len(waves) != 8:
                raise ValueError(f"Unexpected Qwen performance batch: {actor}")
            performances = {}
            for (name, context), wave in zip(config["performances"].items(), waves, strict=True):
                wave = np.asarray(wave, dtype=np.float32).reshape(-1)
                duration = len(wave) / rate
                if not np.isfinite(wave).all() or not 2 <= duration <= 30 or np.max(np.abs(wave)) < 0.01:
                    raise ValueError(f"Invalid or truncated generated performance: {actor}/{name} ({duration:.2f}s)")
                peak = float(np.max(np.abs(wave)))
                if peak > 10 ** (-1 / 20):
                    wave *= 10 ** (-1 / 20) / peak
                filename = _sample_filename(plan_sha, name)
                path = folder / filename
                staged = path.with_suffix(".partial.wav")
                sf.write(staged, wave, rate, subtype="PCM_16")
                staged.replace(path)
                performances[name] = {"label": labels[actor], "kind": "synthesized",
                    "engine": "qwen_voice_design", "voice": f"designed-{actor}", "delivery": name,
                    "text": config["text"], "instruction": f"{description} {context}", "seed": seed,
                    "url": f"/library/voice-samples/designed-actors/{actor}/{filename}",
                    "sha256": _digest(path), "bytes": path.stat().st_size, "duration": duration,
                    "identityNote": "Generated synthetic actor performance; not a clone of an original recorded speaker."}
            record = {"planSha256": plan_sha, "plan": plan, "performances": performances,
                      "generationSeconds": time.perf_counter() - started}
            _write_json(record_path, record)
        _verify_performances(folder, plan_sha, record["performances"], seen)
        manifest["actors"][actor] = {"label": labels[actor], "description": description,
            "designSha256": plan_sha, "base": record["performances"]["Studio neutral"],
            "performances": record["performances"]}
        _write_json(output / "generation-state.json", manifest)
        print(json.dumps({"actor": actor, "state": "verified", "performances": 8,
            "durations": {name: sample["duration"] for name, sample in record["performances"].items()},
            "wallSeconds": time.perf_counter() - started}), flush=True)
    manifest["complete"] = True
    _write_json(library / "actor-performances.json", manifest)
    _write_json(output / "generation-state.json", manifest)
    print(f"DESIGNED_PERFORMANCES_VERIFIED actors={len(expected)} performances={len(seen)}", flush=True)
