"""Synthesize a Speaker script or a local single-voice sample."""

from __future__ import annotations

import argparse
import json
import os
import sys
from dataclasses import replace
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

from gen_audio.adapters import EngineRefusal, synthesize, synthesize_and_clean
from gen_audio.artifacts import publish_copy
from gen_audio.assets import asset_object, sha256_file
from gen_audio.pipeline import cube_document
from gen_audio.audio_io import read_wav, write_wav
from gen_audio.audio_metadata import tag_wav
from gen_audio.cast import load_cast_map, read_script
from gen_audio.media_presets import resolve as resolve_media_preset
from gen_audio.library_manifest import OUTSIDE, WRITE_HINT, file_facts, label_work_dir_paths, outside_repo_label
from gen_audio.synth_kokoro_onnx import (
    KokoroOnnxSynthesizer,
    OnnxSynthesisOptions,
    resolve_model_paths,
)
from gen_audio.engines import synthesis_engines
from gen_audio.voice_synthesis import plan_persona_sample


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Synthesize a multi-speaker script through a selected local waveform runtime."
    )
    parser.add_argument(
        "--engine",
        choices=tuple(spec.id for spec in synthesis_engines()),
        default="kokoro_onnx",
        help="waveform engine; use a Kokoro persona, Pocket Alba, Magpie Aria, or VibeVoice Alice",
    )
    parser.add_argument("script", type=Path, nargs="?", help="UTF-8 script with Speaker N turns")
    parser.add_argument("--cast-map", type=Path, help="cast map JSON matching --engine")
    parser.add_argument("--text", help="Actual sample text, up to 500 characters; requires --persona")
    parser.add_argument("--persona", help="Existing persona id for an individual voice sample")
    parser.add_argument("--actor-tracks", action="store_true", help="Render all actor versions of exact library transcripts; -o is the external track directory")
    parser.add_argument("--actor-performances", action="store_true",
                        help="Generate or verify eight Qwen voice-design performances per actor")
    parser.add_argument("--speed", type=float, default=1.0, help="Persona sample synthesis speed, 0.5 to 2")
    parser.add_argument("--delivery", choices=("neutral", "happy", "tired", "energetic"), default="neutral")
    parser.add_argument("--energy", type=float, default=0.0, help="Sample delivery pacing intensity, -1 to 1")
    parser.add_argument("-o", "--output", type=Path, required=True,
                        help="Output WAV or external voice-samples/actor-tracks or voice-samples/designed-actors directory")
    parser.add_argument("--model", help="Kokoro ONNX file or local Qwen model directory with --actor-performances")
    parser.add_argument("--voices", help="path to the kokoro voices bin (or GEN_AUDIO_KOKORO_VOICES)")
    parser.add_argument(
        "--duration-preset",
        help="Shared target, e.g. 5s, 15s, 3m, 120m; reports drift without changing speech",
    )
    parser.add_argument("--vocab", help="path to an exported Kokoro vocabulary config")
    parser.add_argument("--provider", help="ONNX Runtime execution provider")
    parser.add_argument("--espeak-lib", help="explicit eSpeak shared library path")
    parser.add_argument("--espeak-data", help="explicit eSpeak data directory")
    parser.add_argument(
        "--trim",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="trim model silence (default: GEN_AUDIO_KOKORO_TRIM or true)",
    )
    parser.add_argument(
        "--continuous",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="use overlapping continuous windows (requires a duration-export graph)",
    )
    parser.add_argument(
        "--misaki-g2p",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="phonemize with the pinned Misaki config before ONNX inference",
    )
    parser.add_argument("--sentence-pause", type=float)
    parser.add_argument("--clause-pause", type=float)
    parser.add_argument("--gap", type=float, default=0.35, help="silence between turns, in seconds")
    parser.add_argument(
        "--improve",
        action="store_true",
        help="also run the 24 kHz publish chain on the concatenated render",
    )
    parser.add_argument(
        "--cleanup-profile",
        choices=("publish", "agentvoice_24k"),
        default="publish",
        help="cleanup contract used with --improve",
    )
    parser.add_argument(
        "--artifact-dir",
        help="copy the WAV and manifest here (or set GEN_AUDIO_ARTIFACT_DIR)",
    )
    return parser


# Default repo root for the sidecar's input paths: the checkout this module runs from.
REPO_ROOT = Path(os.environ.get("GEN_AUDIO_REPO") or Path(__file__).resolve().parents[3]).resolve()
NATIVE_VOICES = {"vibevoice": "Alice", "pocket_tts": "alba", "magpie": "Aria"}

def sidecar_payload(manifest: dict, subtype: str, inputs: dict[str, Path], repo_root: Path) -> dict:
    """The JSON written next to the WAV: the synth result, the WAV subtype, and
    the input files as provenance: repo-relative inside the repo, an
    ``<outside-repo>/...`` label outside it (never ``../`` or absolute: the
    sidecar can ship in dist), with each outside file's sha256 and size in
    ``outside_repo``."""
    payload = dict(manifest)
    payload["wav_subtype"] = subtype
    labels = {name: outside_repo_label(os.path.abspath(os.fspath(path)), os.path.abspath(os.fspath(repo_root))) for name, path in inputs.items()}
    payload["inputs"] = labels
    outside = {labels[name]: file_facts(Path(path)) for name, path in inputs.items() if labels[name].startswith(OUTSIDE + "/")}
    if outside:
        payload["outside_repo"] = dict(sorted(outside.items()))
    problems = label_work_dir_paths(payload, Path(repo_root), None, {}, "sidecar", hint=WRITE_HINT)
    if problems:
        raise ValueError("; ".join(problems))
    return payload


def main(argv: list[str] | None = None, *, raw_sample: bool = False) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.actor_performances:
            overrides = [name for name, value in vars(args).items()
                         if name not in {"actor_performances", "output", "model"} and value != parser.get_default(name)]
            if overrides:
                raise ValueError("Actor performances use the validated local Qwen design plan without synthesis overrides")
            from gen_audio.voice_design import generate_performances

            generate_performances(args.output, Path(args.model) if args.model else None)
            return 0
        if args.actor_tracks:
            overrides = [name for name, value in vars(args).items()
                         if name not in {"actor_tracks", "output", "engine"} and value != parser.get_default(name)]
            if args.engine != "kokoro_onnx" or overrides:
                raise ValueError("actor tracks use fixed validated Kokoro casting and exact library transcripts, without synthesis overrides")
            from gen_audio.cli.actor_tracks import generate

            generate(args.output)
            return 0
        preset = resolve_media_preset(args.duration_preset) if args.duration_preset else None
        destinations = [args.output]
        if not raw_sample:
            destinations.extend((args.output.with_suffix(".json"), args.output.with_suffix(".cube.json")))
        for destination in destinations:
            if destination.exists() or destination.is_symlink():
                raise FileExistsError(f"Refusing to overwrite {destination}")
        sample = None
        sample_controls = {}
        external = args.engine in NATIVE_VOICES and args.text is not None
        if external:
            import subprocess
            import tempfile
            import soundfile as sf

            persona = NATIVE_VOICES[args.engine].lower()
            if args.script or args.cast_map or args.persona != persona:
                raise ValueError(f"Use --persona {persona} and --text without a script or cast map")
            if args.speed != 1 or args.delivery != "neutral" or args.energy or args.improve:
                raise ValueError("Native voice samples require default delivery, speed and energy without improve")
            if not 1 <= len(args.text.strip()) <= 500 or "\n" in args.text or "\r" in args.text:
                raise ValueError("Use a single line of 1 to 500 characters")
            workers = Path(__file__).resolve().parents[2]
            settings = {
                "pocket_tts": {"GEN_AUDIO_POCKET_PYTHON", "GEN_AUDIO_POCKET_MODEL_DIR"},
                "magpie": {"GEN_AUDIO_NEMO_SPEECH", "NEMO_SPEECH_MODEL_DIR", "GEN_AUDIO_MAGPIE_MODEL"},
                "vibevoice": {"GEN_AUDIO_VIBEVOICE_TOKENIZER", "GEN_AUDIO_VIBEVOICE_MODEL", "GEN_AUDIO_VIBEVOICE_DTYPE"},
            }[args.engine]
            env = {k: v for k, v in os.environ.items() if k.upper() in {
                "PATH", "TEMP", "TMP", "SYSTEMROOT", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
                "PROGRAMFILES", "PROGRAMDATA", "WINDIR", "COMSPEC", "GEN_AUDIO_MODEL_DIR",
                *settings}}
            env.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", PYTHONUTF8="1", PYTHONNOUSERSITE="1")
            args.output.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix="ga-native-") as temp:
                wav = Path(temp) / "voice.wav"
                python = sys.executable
                voice = NATIVE_VOICES[args.engine]
                if args.engine == "vibevoice":
                    ref = REPO_ROOT / "apps/desktop/public/library/persona-samples/alice.wav"
                    voice = str(ref.resolve(strict=True))
                    python = os.environ["GEN_AUDIO_VIBEVOICE_PYTHON"]
                    env["GEN_AUDIO_VIBEVOICE_MODEL"] = os.environ.get("GEN_AUDIO_VIBEVOICE_MODEL_DIR") or env["GEN_AUDIO_VIBEVOICE_MODEL"]
                    env.update(GEN_AUDIO_VIBEVOICE_SIZE="1.5B", GEN_AUDIO_VIBEVOICE_DEVICE="cpu")
                command = [python, "-B", "-c", """
from pathlib import Path
import json, sys
from gen_audio.cast import VoiceAssignment, CastMap, Turn
from gen_audio.adapters import EngineRefusal, synthesize
engine, voice, text, output = json.load(sys.stdin)
cast = CastMap(engine, "en", 1.0, {"1": VoiceAssignment("1", Path(voice).stem.title(), voice, "en", 1.0)})
try:
    synthesize(engine, [Turn("1", text, None, 1)], cast, Path(output))
except EngineRefusal as exc:
    sys.exit("; ".join(exc.missing))
except (ValueError, OSError, ImportError) as exc:
    sys.exit(str(exc))
"""]
                request = [args.engine, voice, args.text.strip(), str(wav)]
                try:
                    result = subprocess.run(command, cwd=workers, env=env, timeout=510, capture_output=True,
                                            input=json.dumps(request).encode("utf-8"))
                except subprocess.TimeoutExpired as exc:
                    raise RuntimeError(f"{args.engine} timed out") from exc
                if result.returncode or not wav.is_file():
                    detail = result.stderr.decode("utf-8", "replace").strip()[-500:] or "No audio was returned"
                    raise RuntimeError(f"{args.engine} failed: {detail}")
                info = sf.info(wav)
                if info.frames < 1 or info.channels != 1:
                    raise ValueError("Expected non-empty mono speech")
                if args.engine == "vibevoice" and (info.samplerate != 24000 or info.duration > 45):
                    raise ValueError("Expected VibeVoice audio at 24 kHz up to 45 seconds")
                sample_rate, samples, subtype = info.samplerate, info.frames, info.subtype
                with args.output.open("xb") as dest:
                    dest.write(wav.read_bytes())
            if raw_sample:
                # Generate publishes the fitted WAV and its analysis through run_pipeline.
                return 0
            turn_count = 1
            sample = {"engine": args.engine, "personaId": args.persona, "text": args.text}
            manifest = {"engine": args.engine, "turns": 1, "sample_rate": sample_rate, "samples": samples,
                        "seconds": samples / sample_rate, "improved": False}
        elif args.text is not None or args.persona is not None:
            if args.script is not None or args.cast_map is not None or not args.persona or args.text is None:
                raise ValueError("use --text and --persona together, without a script or cast map")
            plan = plan_persona_sample(
                args.persona,
                args.text,
                args.speed,
                args.delivery,
                args.energy,
                engine=args.engine,
            )
            turns, cast, sample_controls, sample = (
                plan.turns,
                plan.cast,
                plan.controls,
                plan.receipt,
            )
        else:
            if args.script is None or args.cast_map is None:
                raise ValueError("a script and --cast-map are required")
            if args.delivery != "neutral" or args.energy != 0 or args.speed != 1:
                raise ValueError("delivery, energy, and speed controls require --text and --persona")
            turns = read_script(args.script)
            cast = load_cast_map(args.cast_map)
        if not external and cast.engine != args.engine:
            raise ValueError(f"cast engine is {cast.engine!r}, not selected engine {args.engine!r}")
        model_path = voices_path = None
        if args.engine == "kokoro_onnx":
            model_path, voices_path = resolve_model_paths(args.model, args.voices)
            synth = KokoroOnnxSynthesizer(
                model_path,
                voices_path,
                vocab_config=args.vocab,
                espeak_lib=args.espeak_lib,
                espeak_data=args.espeak_data,
                provider=args.provider,
            )
            controls = OnnxSynthesisOptions.from_env()
            changes = {
                "trim": args.trim,
                "continuous": args.continuous,
                "use_misaki": args.misaki_g2p,
                "sentence_pause": args.sentence_pause,
                "clause_pause": args.clause_pause,
            }
            controls = replace(
                controls,
                **{
                    **sample_controls,
                    **{
                        name: value
                        for name, value in changes.items()
                        if value is not None
                    },
                },
            )
            result = synth.synthesize_turns(
                turns,
                cast,
                gap_s=args.gap,
                improve_publish=args.improve,
                cleanup_profile=args.cleanup_profile,
                options=controls,
                library=os.environ.get("GENAID_VOICES_DIR"),
            )
            subtype = "PCM_16" if result.improved else "FLOAT"
            write_wav(args.output, result.audio, result.sample_rate, subtype=subtype)
            manifest = result.manifest()
            manifest["misaki_g2p"] = controls.use_misaki
            manifest["runtime_versions"] = {}
            for package in ("kokoro-onnx", "onnxruntime", "onnxruntime-gpu", "onnxruntime-directml", "fonnx", "misaki"):
                if package == "misaki" and not controls.use_misaki:
                    continue
                try:
                    manifest["runtime_versions"][package] = version(package)
                except PackageNotFoundError:
                    continue
            sample_rate, samples = result.sample_rate, int(result.audio.size)
            turn_count = len(result.turns)
        elif not external:
            render = synthesize_and_clean if args.improve else synthesize
            receipt = render(
                args.engine,
                turns,
                cast,
                args.output,
                gap_seconds=args.gap,
                **({"profile": args.cleanup_profile} if args.improve else {}),
            )
            audio, sample_rate = read_wav(args.output)
            samples = int(audio.size)
            turn_count = int(receipt["turns"])
            subtype = "PCM_16" if args.improve else "FLOAT"
            manifest = {
                **receipt,
                "seconds": samples / sample_rate,
                "improved": args.improve,
            }
        manifest_path = args.output.with_suffix(".json")
        inputs = {"output": args.output}
        if model_path is not None and voices_path is not None:
            inputs.update({"model": model_path, "voices": voices_path})
        if args.script is not None:
            inputs.update({"script": args.script, "cast_map": args.cast_map})
        elif external:
            if args.engine == "vibevoice":
                inputs["voice_reference"] = ref
        else:
            inputs["persona_catalog"] = REPO_ROOT / "crates" / "gen-audio-core" / "src" / "catalog.rs"
            if sample and sample.get("castingConfig"):
                inputs["casting_config"] = REPO_ROOT / sample["castingConfig"]
        if args.vocab:
            inputs["vocab"] = Path(args.vocab)
        speakers = manifest.get("speakers")
        segments = manifest.get("segments")
        agent_profile = {
            "speakers": [
                {"persona": sample["personaId"], "voice": sample.get("voice")}
            ] if sample else [
                {"persona": entry.get("persona"), "voice": entry.get("voice")}
                for entry in (speakers if isinstance(speakers, list) else [])
                if isinstance(entry, dict)
            ],
            "segments": [
                {key: entry.get(key) for key in ("speaker_idx", "start_s", "end_s")}
                for entry in (segments if isinstance(segments, list) else [])
                if isinstance(entry, dict)
            ],
        }
        names = [speaker["persona"] for speaker in agent_profile["speakers"] if speaker.get("persona")]
        metadata = tag_wav(args.output, names) if names else None
        payload = sidecar_payload(manifest, subtype, inputs, REPO_ROOT)
        payload["agentProfile"] = agent_profile
        if metadata is not None:
            payload["metadata"] = metadata
        if sample is not None:
            payload["voiceSample"] = sample
        if preset:
            actual_seconds = samples / sample_rate
            target_seconds = preset["duration"]["seconds"]
            payload["duration_preset"] = preset["duration"]
            payload["duration_evaluation"] = {
                "actualSeconds": actual_seconds,
                "targetSeconds": target_seconds,
                "errorSeconds": actual_seconds - target_seconds,
                "speechAltered": False,
            }
        # Analyze the final encoded WAV so the cube follows any trimming and quantization.
        measured, hz = read_wav(args.output)
        clip = asset_object(args.output, kind="wav", derived_from=[], engine=args.engine,
                            sample_rate=hz, n_frames=len(measured))
        cube_path = args.output.with_suffix(".cube.json")
        cube = cube_document(measured, hz, duration_s=len(measured) / hz, engine=args.engine,
                             derived_from=[clip["uid"]], source_sha256=clip["sha256"])
        with cube_path.open("x", encoding="utf-8") as handle:
            json.dump(cube, handle, allow_nan=False, separators=(",", ":"))
        payload["cube"] = {"name": cube_path.name, "sha256": sha256_file(cube_path),
                           "source_sha256": clip["sha256"], "covers_s": cube["cube_covers_s"]}
        manifest_path.write_text(json.dumps(payload, indent=2, allow_nan=False) + "\n", encoding="utf-8")
        publish_copy(cube_path, args.artifact_dir)
        durable_wav = publish_copy(args.output, args.artifact_dir)
        durable_manifest = publish_copy(manifest_path, args.artifact_dir)
    except (EngineRefusal, OSError, ValueError, KeyError, RuntimeError, ImportError) as exc:
        if raw_sample:
            raise
        print(f"error: {exc}", file=sys.stderr)
        return 1
    print(
        f"wrote {durable_wav} ({sample_rate} Hz, {samples} samples, "
        f"{turn_count} turns); manifest {durable_manifest}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
