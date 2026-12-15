"""Generate real contextual actor performances with the isolated local Qwen runtime."""

from __future__ import annotations

import hashlib
import json
import os
import re
import time
from importlib import metadata
from importlib.util import find_spec
from pathlib import Path

import numpy as np

from gen_audio.assets import sha256_file

REPO_ROOT = Path(os.environ.get("GEN_AUDIO_REPO") or Path(__file__).resolve().parents[2]).resolve()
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


def _write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    pending = path.with_suffix(".partial")
    if pending.is_symlink():
        raise ValueError(f"Invalid performance staging path: {pending.name}")
    pending.write_text(json.dumps(data, allow_nan=False, separators=(",", ":")) + "\n", encoding="utf-8")
    pending.replace(path)


def _sample_filename(plan_sha: str, delivery: str) -> str:
    slug = re.sub("[^a-z0-9]+", "-", delivery.lower()).strip("-")
    return f"{plan_sha[:16]}-{slug}.wav"


def _verify_performances(folder: Path, plan_sha: str, performances: dict, seen: set[str]) -> None:
    import soundfile as sf
    from gen_audio.pipeline import cube_document

    actor = folder.name
    if set(performances) != PERFORMANCE_NAMES:
        raise ValueError(f"Stored actor must have all eight named performances: {actor}")
    for name, sample in performances.items():
        path = folder / _sample_filename(plan_sha, name)
        if (sample["url"] != f"/library/voice-samples/designed-actors/{actor}/{path.name}"
                or sample["voice"] != f"designed-{actor}" or sample["delivery"] != name
                or sample["engine"] != "qwen_voice_design" or sample["kind"] != "synthesized"):
            raise ValueError(f"Stored performance does not match the design: {actor}/{name}")
        if (path.is_symlink() or not 44 <= path.stat().st_size <= 64 * 1024 * 1024
                or path.stat().st_size != sample["bytes"] or sha256_file(path) != sample["sha256"]):
            raise ValueError(f"Stored performance integrity failed: {actor}/{name}")
        audio, rate = sf.read(path)
        duration = len(audio) / rate
        if (rate != 24000 or audio.ndim != 1 or not 2 <= duration <= 30
                or duration != sample["duration"] or not np.isfinite(audio).all()
                or not np.any(audio) or sample["sha256"] in seen):
            raise ValueError(f"Invalid or duplicate stored performance: {actor}/{name}")
        seen.add(sample["sha256"])
        cube_path = path.with_suffix(".cube.json")
        cube = sample.get("cube") or {}
        if (cube_path.is_symlink() or not cube_path.is_file() or not isinstance(cube, dict)
                or cube.get("name") != cube_path.name or cube.get("layers") != 8
                or cube.get("source_sha256") != sample["sha256"] or cube.get("covers_s") != duration
                or cube.get("sha256") != sha256_file(cube_path)):
            document = cube_document(audio, rate, duration_s=duration, engine=sample["engine"],
                                     derived_from=[plan_sha], source_sha256=sample["sha256"])
            _write_json(cube_path, document)
            sample["cube"] = {"name": cube_path.name, "sha256": sha256_file(cube_path),
                              "layers": document["full_grid"]["shape"][0],
                              "source_sha256": sample["sha256"], "covers_s": document["cube_covers_s"]}


def generate_performances(output: Path, model_path: Path | None = None) -> None:
    import soundfile as sf
    from gen_audio.model_workers.preflight import read_json, read_json_bytes
    from gen_audio.prompt_script import PERSONAS

    output = output.resolve()
    if output == REPO_ROOT or REPO_ROOT in output.parents:
        raise ValueError("Generated performances must live in the external user library")
    model_catalog = json.loads(
        (REPO_ROOT / "runtimes" / "voice-models.json").read_text(encoding="utf-8")
    )["models"]["qwen_voice_design"]
    model_root = Path(os.environ.get("GEN_AUDIO_MODEL_DIR") or REPO_ROOT / "models")
    model_path = Path(model_path or os.environ.get("GEN_AUDIO_QWEN_MODEL_DIR")
                      or model_root / Path(model_catalog["directory"]).name)
    if model_path.is_symlink() or not model_path.is_dir():
        raise ValueError("Qwen model directory must be a regular local directory")
    model_path = model_path.resolve(strict=True)
    lock_path = model_path / "download.json"
    if lock_path.is_symlink() or not lock_path.is_file():
        raise ValueError("Qwen model download.json is missing or is a symlink")
    with lock_path.open("rb") as stream:
        lock_bytes = stream.read(512 * 1024 + 1)
    if len(lock_bytes) > 512 * 1024:
        raise ValueError("Qwen model lock exceeds 512 KiB")
    lock = read_json_bytes(lock_bytes, lock_path)
    if not isinstance(lock, dict):
        raise ValueError("Qwen download.json must contain a model manifest")
    if (lock.get("repository"), lock.get("revision"), lock.get("license")) != (
        model_catalog["repository"],
        model_catalog["revision"],
        model_catalog["license"],
    ):
        raise ValueError("Local Qwen model identity does not match the runtime catalog")
    if not isinstance(lock.get("files"), list):
        raise ValueError("Qwen model lock has no bounded file manifest")
    indexed = {}
    for item in lock["files"]:
        name = item.get("file") if isinstance(item, dict) else None
        if (not isinstance(name, str) or name in indexed or Path(name).is_absolute()
                or any(part in {"", ".", ".."} for part in Path(name).parts)
                or type(item.get("bytes")) is not int or item["bytes"] <= 0
                or not isinstance(item.get("sha256"), str)
                or re.fullmatch(r"[a-f0-9]{64}", item["sha256"]) is None):
            raise ValueError("Qwen model lock contains an invalid file record")
        indexed[name] = item
    if set(indexed) != set(model_catalog["files"]):
        raise ValueError("Local Qwen model manifest files do not match the runtime catalog")
    pinned_lock = os.environ.get("GEN_AUDIO_QWEN_LOCK_SHA256", "").strip().lower()
    if pinned_lock and (re.fullmatch(r"[a-f0-9]{64}", pinned_lock) is None
            or hashlib.sha256(lock_bytes).hexdigest() != pinned_lock):
        raise ValueError("Qwen download.json does not match GEN_AUDIO_QWEN_LOCK_SHA256")
    for name, item in indexed.items():
        path = model_path / name
        if path.is_symlink() or path.resolve(strict=True) != path or not path.is_file():
            raise ValueError(f"Local Qwen model file escapes its root: {item['file']}")
        if path.stat().st_size != item["bytes"] or sha256_file(path) != item["sha256"]:
            raise ValueError(f"Local Qwen model verification failed: {item['file']}")
    if output.name != "designed-actors" or output.parent.name != "voice-samples":
        raise ValueError("Output must be an external voice-samples/designed-actors directory")
    config = json.loads((REPO_ROOT / "voices" / "designed_actors.json").read_text(encoding="utf-8"))
    library = REPO_ROOT / "apps" / "desktop" / "public" / "library"
    imported = json.loads((library / "agentvoice" / "assets.json").read_text(encoding="utf-8"))["voices"]
    expected = {*PERSONAS, *(row["alias"] for row in imported)}
    if set(config["actors"]) != expected or set(config["performances"]) != PERFORMANCE_NAMES:
        raise ValueError("Designed casting must cover every catalog actor with eight performances")
    if any(re.fullmatch(r"[a-z][a-z0-9_]{0,63}", actor) is None for actor in expected):
        raise ValueError("Designed casting contains an unsafe actor id")
    text = config.get("text")
    if not isinstance(text, str) or not 1 <= len(text.strip()) <= 500:
        raise ValueError("Designed actor text must contain 1 to 500 characters")
    if type(config.get("version")) is not int or config["version"] < 1:
        raise ValueError("Designed actor configuration version is invalid")
    runtime = find_spec("qwen_tts")
    code_sha = None
    if runtime and runtime.origin:
        sources = sorted(Path(runtime.origin).parent.rglob("*.py"))
        if sources:
            digest = hashlib.sha256()
            for path in sources:
                if path.is_symlink():
                    raise ValueError(f"Qwen runtime source may not be a symlink: {path}")
                digest.update(path.name.encode())
                digest.update(b"\0")
                digest.update(path.read_bytes())
            code_sha = digest.hexdigest()
    if code_sha:
        try:
            runtime_version = metadata.version(model_catalog["runtime"])
        except metadata.PackageNotFoundError as exc:
            raise ValueError(
                f"Install the isolated {model_catalog['runtime']}=={model_catalog['runtime_version']} runtime"
            ) from exc
        if runtime_version != model_catalog["runtime_version"]:
            raise ValueError(
                f"Qwen runtime must be {model_catalog['runtime_version']}; found {runtime_version}"
            )
    labels = {actor: persona["name"] for actor, persona in PERSONAS.items()}
    labels.update({row["alias"]: row["alias"].replace("_", " ").title() for row in imported})
    model = None
    output.mkdir(parents=True, exist_ok=True)
    state = output / "generation-state.json"
    previous_manifest = read_json(state) if state.is_file() else {}
    previous = previous_manifest.get("actors", {})
    manifest = {"schemaVersion": 1, "complete": False, "expectedActors": len(expected),
                "engine": "qwen_voice_design",
                "model": {key: model_catalog[key] for key in ("repository", "revision", "license")}, "actors": {}}
    seen = set()
    for actor, description in config["actors"].items():
        if not isinstance(description, str) or not 1 <= len(description) <= 1000:
            raise ValueError(f"Invalid designed actor description: {actor}")
        seed = int(hashlib.sha256(actor.encode()).hexdigest()[:8], 16)
        folder = output / actor
        if folder.resolve() != folder:
            raise ValueError(f"Actor directory escapes the performance library: {actor}")
        runtime_sha = code_sha
        if not runtime_sha:
            saved = previous.get(actor, {}).get("designSha256", "")
            if not re.fullmatch("[0-9a-f]{64}", saved):
                raise ValueError(f"Generation for {actor} requires the isolated Qwen3-TTS runtime")
            runtime_sha = read_json(folder / f"{saved[:16]}.json")["plan"]["runtimeSha256"]
            if not re.fullmatch("[0-9a-f]{64}", runtime_sha):
                raise ValueError(f"Invalid stored runtime identity: {actor}")
        plan = {"actor": actor, "description": description, "text": config["text"],
                "performances": config["performances"], "seed": seed, "modelRevision": lock["revision"],
                "modelSha256": next(item["sha256"] for item in lock["files"] if item["file"] == "model.safetensors"),
                "runtimeSha256": runtime_sha, "configVersion": config["version"]}
        plan_sha = hashlib.sha256(json.dumps(plan, sort_keys=True).encode()).hexdigest()
        if not code_sha and plan_sha != saved:
            raise ValueError(f"Stored performance plan changed: {actor}")
        folder.mkdir(exist_ok=True)
        record_path = folder / f"{plan_sha[:16]}.json"
        started = time.perf_counter()
        if record_path.is_symlink():
            raise ValueError(f"Invalid performance record path: {actor}")
        existing = record_path.is_file()
        if existing:
            record = read_json(record_path)
            if record.get("planSha256") != plan_sha or record.get("plan") != plan:
                raise ValueError(f"Stored performance plan changed: {actor}")
            for name, sample in record["performances"].items():
                if (sample.get("text") != config["text"] or sample.get("seed") != seed
                        or sample.get("instruction") != f"{description} {config['performances'].get(name)}"):
                    raise ValueError(f"Stored performance metadata changed: {actor}/{name}")
        else:
            if model is None:
                if not code_sha:
                    raise ValueError(f"Generation for {actor} requires the isolated Qwen3-TTS runtime")
                import psutil
                required = 2 * sum(item["bytes"] for item in lock["files"]
                                   if item["file"].endswith(".safetensors")) + 2 * 1024**3
                if psutil.virtual_memory().available < required:
                    raise ValueError(f"Qwen CPU voice design requires {required / 1024**3:.1f} GiB free")
                os.environ["HF_HUB_OFFLINE"] = "1"
                os.environ["TRANSFORMERS_OFFLINE"] = "1"
                import torch
                from transformers.utils.logging import disable_progress_bar
                from qwen_tts import Qwen3TTSModel

                torch.set_num_threads(4)
                disable_progress_bar()
                print("LOADING_VERIFIED_LOCAL_QWEN", flush=True)
                model = Qwen3TTSModel.from_pretrained(str(model_path), device_map="cpu",
                    dtype=torch.float32, attn_implementation="eager", local_files_only=True,
                    trust_remote_code=False, use_safetensors=True)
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
                if staged.is_symlink():
                    raise ValueError(f"Invalid staging path for {actor}/{name}")
                sf.write(staged, wave, rate, subtype="PCM_16")
                staged.replace(path)
                performances[name] = {"label": labels[actor], "kind": "synthesized",
                    "engine": "qwen_voice_design", "voice": f"designed-{actor}", "delivery": name,
                    "text": config["text"], "instruction": f"{description} {context}", "seed": seed,
                    "url": f"/library/voice-samples/designed-actors/{actor}/{filename}",
                    "sha256": sha256_file(path), "bytes": path.stat().st_size, "duration": duration,
                    "identityNote": "Synthetic actor performance generated from a voice description."}
            record = {"planSha256": plan_sha, "plan": plan, "performances": performances,
                      "generationSeconds": time.perf_counter() - started}
        saved_cubes = [sample.get("cube") for sample in record["performances"].values()]
        _verify_performances(folder, plan_sha, record["performances"], seen)
        if not existing or saved_cubes != [sample["cube"] for sample in record["performances"].values()]:
            _write_json(record_path, record)
        manifest["actors"][actor] = {"label": labels[actor], "description": description,
            "designSha256": plan_sha, "base": record["performances"]["Studio neutral"],
            "performances": record["performances"]}
        if code_sha and not previous_manifest.get("complete") and len(manifest["actors"]) > len(previous):
            _write_json(state, manifest)
        print(json.dumps({"actor": actor, "state": "verified", "performances": 8,
            "durations": {name: sample["duration"] for name, sample in record["performances"].items()},
            "wallSeconds": time.perf_counter() - started}), flush=True)
    manifest["complete"] = True
    if manifest != previous_manifest:
        _write_json(state, manifest)
    print(f"DESIGNED_PERFORMANCES_VERIFIED actors={len(expected)} performances={len(seen)}", flush=True)
