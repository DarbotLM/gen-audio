"""FrameGen's offline voice operations. One JSON request per isolated process."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[2]
MODELS = ROOT / "models"
LOCAL = Path(os.environ.get("LOCALAPPDATA", Path.home()))
NEMO = Path(
    os.environ.get("GEN_AUDIO_NEMO_SPEECH")
    or LOCAL
    / "Gen-Audio/toolbox/tools/nemo-speech/nemo-speech-0.4.0-windows-x86_64-cpu/bin/nemo-speech.exe"
)
NVIDIA = LOCAL / "NeMoSpeech/models/nvidia"


def cached(filename):
    return next(NVIDIA.glob("*/*/" + filename), NVIDIA / filename)


STREAMING = Path(
    os.environ.get("GEN_AUDIO_NEMOTRON_ASR_MODEL")
    or cached("nemotron-3.5-asr-streaming-0.6b.q8_0.gguf")
)
MAGPIE = cached("magpie_tts_multilingual_357m.v2607.f16.gguf")
CODEC = cached("nemo_nano_codec_22khz_1.89kbps_21.5fps.decoder.f16.gguf")
TRANSCRIBE = cached("NVIDIA-Nemotron-3.5-Transcribe-30B-A4B-IQ4_NL.gguf")
ENCODER = cached("NVIDIA-Nemotron-3.5-Transcribe-30B-A4B-Encoder-F16.gguf")
BIT = Path(os.environ.get("GEN_AUDIO_BITNET_HOME") or ROOT.parent / "bitnet-voice")
ASR = BIT / "models/vibeasr"
COPILOT = Path(
    os.environ.get("COPILOT_MODEL_DIR")
    or Path.home()
    / ".github-copilot-cli/cache/models/Microsoft/nemotron-3.5-asr-streaming-0.6b-generic-cpu-3/v3"
)
FILTER = LOCAL / "Gen-Audio/toolbox/tools/deep-filter-0.5.6-x86_64-pc-windows-msvc.exe"
VV7 = ROOT.parent / "models/VibeVoice-7B"
REF = ROOT.parent / "genaid-voices/en-Carter_man.wav"
STUDIO = ROOT / ".venv-studio/Scripts/python.exe"
HYBRID = ROOT / ".venv-vibevoice-hybrid/Scripts/python.exe"
TOOLS = {
    "kokoro": (
        "Kokoro 82M · FONNX",
        "speak",
        [MODELS / "kokoro-v1.0.onnx", MODELS / "voices-v1.0.bin"],
    ),
    "realtime": (
        "VibeVoice Realtime 0.5B · DLM Speech",
        "speak",
        [MODELS / "vibevoice-realtime/model.safetensors"],
    ),
    "livekit": (
        "LiveKit Voice · VibeVoice room monitor",
        "speak",
        [STUDIO, MODELS / "vibevoice-realtime/model.safetensors"],
    ),
    "vibevoice-1.5b": (
        "VibeVoice 1.5B",
        "speak",
        [HYBRID, MODELS / "vibevoice-1.5b/model.safetensors.index.json", REF],
    ),
    "vibevoice-7b": (
        "VibeVoice 7B",
        "speak",
        [HYBRID, VV7 / "model.safetensors.index.json", REF],
    ),
    "personaplex": ("PersonaPlex 7B · scripted speech", "speak", []),
    "qwen-voice-design": (
        "Qwen3-TTS 1.7B VoiceDesign",
        "speak",
        [STUDIO, MODELS / "qwen-voice-design/model.safetensors"],
    ),
    "qwen-custom": (
        "Qwen3-TTS 0.6B CustomVoice",
        "speak",
        [STUDIO, MODELS / "qwen-custom/model.safetensors"],
    ),
    "magpie": ("Magpie multilingual 357M", "speak", [NEMO, MAGPIE, CODEC]),
    "nemotron-asr": (
        "Nemotron 3.5 streaming 0.6B · GGUF",
        "transcribe",
        [NEMO, STREAMING],
    ),
    "copilot": (
        "Nemotron 3.5 streaming 0.6B · Copilot FONNX",
        "transcribe",
        [COPILOT / f"{name}.onnx" for name in ("encoder", "decoder", "joint")],
    ),
    "nemotron-transcribe": (
        "Nemotron 3.5 Transcribe 30B-A4B",
        "transcribe",
        [NEMO, TRANSCRIBE, ENCODER],
    ),
    "parakeet-tdt": (
        "Parakeet TDT 0.6B v3",
        "transcribe",
        [NEMO, cached("parakeet-tdt-0.6b-v3.q8_0.gguf")],
    ),
    "bitnet": (
        "VibeVoice ASR · BitNet",
        "transcribe",
        [
            BIT / "build/bin/asr_infer.exe",
            ASR / "vibeasr-vae-encoder-i8_s.gguf",
            ASR / "vibeasr-lm-i2_s-embed-q6_k.gguf",
        ],
    ),
    "whisper-turbo": (
        "Whisper large-v3-turbo",
        "transcribe",
        [STUDIO, MODELS / "whisper-turbo/model.safetensors"],
    ),
    "nemotron-3-diarization": (
        "Nemotron 3 Diarization",
        "speakers",
        [NEMO, cached("Nemotron-3-Diarization.q8_0.gguf")],
    ),
    "sortformer": (
        "Streaming Sortformer",
        "speakers",
        [NEMO, cached("diar_streaming_sortformer_4spk-v2.q8_0.gguf")],
    ),
    "silero": ("Silero · speech intervals", "inspect", [STUDIO]),
    "wav2vec2": (
        "Wav2Vec2 · English word timing",
        "inspect",
        [STUDIO, MODELS / "wav2vec2/model.safetensors"],
    ),
    "ecapa": (
        "ECAPA-TDNN · first vs second half",
        "inspect",
        [STUDIO, MODELS / "ecapa/embedding_model.ckpt"],
    ),
    "deepfilter": ("DeepFilterNet3 · denoise", "clean", [FILTER]),
}


def missing(engine, checks):
    problems = [p.name for p in TOOLS[engine][2] if not p.is_file()]
    if engine == "livekit":
        try:
            with socket.create_connection(("127.0.0.1", 7880), timeout=0.25):
                pass
        except OSError:
            problems.append("localhost:7880")
    if not problems and TOOLS[engine][1] == "speak":
        model = "realtime" if engine == "livekit" else engine
        if model not in checks:
            try:
                check_model(model)
                checks[model] = None
            except (OSError, ValueError, KeyError, TypeError) as exc:
                checks[model] = str(exc) or type(exc).__name__
        if checks[model]:
            problems.append(checks[model])
    return problems


def check_model(engine):
    if engine == "personaplex":
        from .model_clients import require_worker, worker_url

        if not worker_url(engine):
            os.environ["GEN_AUDIO_PERSONAPLEX_WORKER_URL"] = "http://127.0.0.1:8997"
        require_worker(engine, timeout=2)
    if engine in ("livekit", "realtime"):
        with build_opener(ProxyHandler({})).open(
            "http://127.0.0.1:8999/v1/providers/vibevoice", timeout=5
        ) as response:
            provider = json.load(response)["provider"]
        if (
            provider.get("name") != "vibevoice"
            or not provider.get("configured")
            or Path(provider["model"]).resolve()
            != (MODELS / "vibevoice-realtime").resolve()
            or provider.get("source_commit")
            != "94da20d98b2fa7688e9cbfaf7692ddb4954f7600"
        ):
            raise ValueError(
                "Unexpected DLM Speech provider, checkpoint or runtime revision"
            )
        engine = "vibevoice-realtime"
    if engine.startswith("vibevoice-"):
        folder = VV7 if engine == "vibevoice-7b" else MODELS / engine
        config = json.loads((folder / "config.json").read_text())
        widths = {
            "vibevoice-realtime": 896,
            "vibevoice-1.5b": 1536,
            "vibevoice-7b": 3584,
        }
        if config["decoder_config"]["hidden_size"] != widths[engine]:
            raise ValueError("Wrong VibeVoice checkpoint size")
    if engine.startswith("qwen-"):
        config = json.loads((MODELS / engine / "config.json").read_text())
        expected = (
            ("0b6", "custom_voice")
            if engine == "qwen-custom"
            else ("1b7", "voice_design")
        )
        if (config.get("tts_model_size"), config.get("tts_model_type")) != expected:
            raise ValueError("Wrong Qwen3-TTS checkpoint size or voice mode")


def run(*args):
    proc = subprocess.run(
        [str(a) for a in args],
        check=False,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        timeout=1100,
        cwd=ROOT,
    )
    if proc.returncode:
        if proc.stdout.strip().startswith("{"):
            errors = json.loads(proc.stdout).get("errors")
            if errors:
                raise RuntimeError(errors[0]["message"])
        raise RuntimeError(
            (proc.stderr or proc.stdout)[-1000:] or f"Exit {proc.returncode}"
        )
    return proc.stdout.strip()


def session(path):
    import fonnx

    return fonnx.load_session(
        path, provider="CPUExecutionProvider", strict=True, intra_op_num_threads=4
    )


def synthesize(engine, text, voice, output):
    import soundfile as sf

    if engine in {
        "livekit",
        "realtime",
        "vibevoice-1.5b",
        "vibevoice-7b",
    } and voice not in ("", REF.stem):
        raise ValueError(
            f"{engine} is configured for {REF.stem}. Unsupported voice request."
        )
    check_model(engine)
    if engine == "kokoro":
        from kokoro_onnx import Kokoro

        model = Kokoro.from_session(
            session(MODELS / "kokoro-v1.0.onnx"), str(MODELS / "voices-v1.0.bin")
        )
        samples, rate = model.create(text, voice=voice or "af_heart", lang="en-us")
        sf.write(output, samples, rate)
    elif engine == "personaplex":
        from .model_clients import generate_worker

        starts = [round(i * 0.39, 2) for i in range(len(text.split()))]
        generate_worker(
            engine,
            {
                "scriptText": text,
                "wordStarts": starts,
                **(
                    {"voiceRefs": [REF.name]}
                    if voice == REF.stem
                    else {"voiceCode": voice or "NATF2"}
                ),
                "persona": "You are a clear and friendly assistant.",
                "maxSeconds": starts[-1] + 2,
                "timeoutSeconds": 900,
                "output": "generated/" + output.name,
            },
            local_output=output,
        )
    elif engine == "magpie":
        if voice and voice not in {"Aria", "Jason", "John", "Leo", "Sofia"}:
            raise ValueError("Unknown Magpie speaker")
        if text.startswith("-"):
            raise ValueError("Start the narration with a word")
        run(
            NEMO,
            "synthesize",
            text,
            *(["--voice", voice] if voice else []),
            "--device",
            "cpu",
            "--output",
            output,
            "--magpie-model",
            MAGPIE,
            "--codec-model",
            CODEC,
            "--tokenizer-dir",
            MAGPIE.parent / "tokenizer",
        )
    elif engine.startswith("qwen-"):
        import torch
        from qwen_tts import Qwen3TTSModel

        model = Qwen3TTSModel.from_pretrained(
            str(MODELS / engine),
            device_map="cpu",
            dtype=torch.float32,
            attn_implementation="eager",
            local_files_only=True,
        )
        args = {
            "text": text,
            "language": "English",
            "max_new_tokens": 400,
            "do_sample": False,
        }
        if engine == "qwen-custom":
            waves, rate = model.generate_custom_voice(speaker=voice or "Ryan", **args)
        else:
            waves, rate = model.generate_voice_design(
                instruct=voice or "Warm, precise English narration.", **args
            )
        sf.write(output, waves[0], rate)
    elif engine in ("vibevoice-7b", "vibevoice-1.5b"):
        execution = {
            "backend": "cpu",
            "device": "cpu",
            "device_index": 0,
            "precision": "bfloat16",
            "attention": "math",
            "offload": "none",
            "cpu_memory_gib": 36,
        }
        result = run(
            HYBRID,
            "-s",
            "-P",
            "-B",
            "-m",
            "gen_audio.model_workers",
            "--engine",
            "vibevoice",
            "--model-dir",
            VV7 if engine == "vibevoice-7b" else MODELS / engine,
            "--tokenizer",
            VV7 / "tokenizer",
            "--execution",
            json.dumps(execution),
            "--voice-ref",
            REF,
            "--text=" + text,
            "--max-seconds",
            30,
            "--timeout-seconds",
            900,
            "--output",
            output,
        )
        verify_vibevoice_receipt(engine, output, json.loads(result))
    elif engine == "livekit":
        from .studio_livekit import audition

        with tempfile.TemporaryDirectory() as tmp:
            original = Path(tmp) / "sender.wav"
            receipt = asyncio.run(
                asyncio.wait_for(audition(text, output, original), 360)
            )
            if NEMO.is_file() and STREAMING.is_file():
                before = analyze("nemotron-asr", original, None)["transcript"]
                after = analyze("nemotron-asr", output, None)["transcript"]
                receipt["senderTranscript"] = before
                words = [
                    re.findall(r"\w+", s.casefold()) for s in (text, before, after)
                ]
                receipt["transcript"] = "Room monitor · " + after
                if words[1] != words[2]:
                    receipt["transcript"] += (
                        " — Check playback. Sender transcript · " + before
                    )
                elif words[0] != words[1]:
                    receipt["transcript"] += (
                        " — Both transcripts differ from the script. Review before export."
                    )
            return receipt
    elif engine == "realtime":
        import numpy as np

        request = Request(
            "http://127.0.0.1:8999/v1/tts/vibevoice",
            json.dumps({"version": 1, "text": text, "voice": "en-Carter_man"}).encode(),
            {"Content-Type": "application/json"},
        )
        with build_opener(ProxyHandler({})).open(request, timeout=300) as response:
            raw = response.read()
        sf.write(output, np.frombuffer(raw, dtype="<i2"), 24000)
    else:
        raise ValueError("Unknown synthesis engine")
    return {}


def verify_vibevoice_receipt(engine, output, receipt):
    # The CLI emits a compact summary. The adjacent manifest names the actual checkpoint.
    record = json.loads(output.with_suffix(".synth.json").read_text(encoding="utf-8"))
    expected = VV7 if engine == "vibevoice-7b" else MODELS / engine
    digest = hashlib.sha256(output.read_bytes()).hexdigest()
    if Path(record["provenance"]["model_dir"]).resolve() != expected.resolve() or any(
        item.get("engine") != "vibevoice"
        or item.get("synthesizedSpeech") is not True
        or item.get("sha256") != digest
        for item in (record, receipt)
    ):
        raise ValueError("VibeVoice worker returned the wrong model or WAV digest")


def analyze(engine, source, output):
    import soundfile as sf
    from scipy.signal import resample_poly

    if engine in ("nemotron-3-diarization", "sortformer"):
        data = json.loads(
            run(
                NEMO,
                "diarize",
                source,
                "--model",
                TOOLS[engine][2][1],
                "--format",
                "json",
                "--device",
                "cpu",
                "--quiet",
            )
        )
        return {"segments": data["segments"]}
    if engine == "bitnet":
        exe, vae, lm = TOOLS[engine][2]
        return {
            "transcript": run(
                exe,
                "--vae-model",
                vae,
                "--lm-model",
                lm,
                "--audio",
                source,
                "-t",
                4,
                "--greedy",
                "-c",
                1024,
                "-b",
                512,
                "--max-tokens",
                256,
            )
        }
    if engine in ("parakeet-tdt", "nemotron-asr", "nemotron-transcribe"):
        extra = ["--salm-encoder", ENCODER] if engine == "nemotron-transcribe" else []
        return {
            "transcript": run(
                NEMO,
                "transcribe",
                source,
                "--model",
                TOOLS[engine][2][1],
                *extra,
                "--format",
                "text",
                "--device",
                "cpu",
                "--quiet",
            )
        }
    audio, rate = sf.read(source, dtype="float32", always_2d=True)
    if not 0 < len(audio) <= 30 * rate:
        raise ValueError("Select up to 30 seconds of audio")
    if engine == "deepfilter":
        with tempfile.TemporaryDirectory() as tmp:
            clean = Path(tmp) / "out"
            clean.mkdir()
            wav = Path(tmp) / "selection.wav"
            sf.write(wav, resample_poly(audio.mean(axis=1), 48000, rate), 48000)
            run(FILTER, "-D", "-o", clean, wav)
            output.write_bytes(next(clean.glob("*.wav")).read_bytes())
        return {}
    samples = resample_poly(audio.mean(axis=1), 16000, rate)
    if engine == "copilot":
        from .studio_nemotron import recognize

        return {"transcript": recognize(COPILOT, session, samples)}
    import torch

    with torch.inference_mode():
        if engine == "silero":
            from silero_vad import get_speech_timestamps, load_silero_vad

            return {
                "segments": get_speech_timestamps(
                    torch.from_numpy(samples), load_silero_vad(), return_seconds=True
                )
            }
        if engine == "ecapa":
            from speechbrain.lobes.features import Fbank
            from speechbrain.lobes.models.ECAPA_TDNN import ECAPA_TDNN
            from speechbrain.processing.features import InputNormalization

            if len(samples) < 32000:
                raise ValueError("Select at least two seconds of voiced audio")
            model = ECAPA_TDNN(input_size=80, channels=[1024, 1024, 1024, 1024, 3072])
            model.load_state_dict(
                torch.load(
                    MODELS / "ecapa/embedding_model.ckpt",
                    map_location="cpu",
                    weights_only=True,
                )
            )
            feats = Fbank(n_mels=80)(
                torch.from_numpy(samples[: len(samples) // 2 * 2]).reshape(2, -1)
            )
            norm = InputNormalization(norm_type="sentence", std_norm=False)
            a, b = model.eval()(norm(feats, torch.ones(2))).flatten(1)
            return {"cosineSimilarity": float(torch.cosine_similarity(a, b, dim=0))}
        if engine == "wav2vec2":
            from transformers import Wav2Vec2ForCTC, Wav2Vec2Processor

            processor = Wav2Vec2Processor.from_pretrained(MODELS / engine)
            model = Wav2Vec2ForCTC.from_pretrained(MODELS / engine)
            logits = model(
                **processor(samples, sampling_rate=16000, return_tensors="pt")
            ).logits
            result = processor.decode(logits[0].argmax(-1), output_word_offsets=True)
            dt = model.config.inputs_to_logits_ratio / 16000
            return {
                "transcript": result.text,
                "words": [
                    {
                        "word": w["word"],
                        "start": w["start_offset"] * dt,
                        "end": w["end_offset"] * dt,
                    }
                    for w in result.word_offsets
                ],
            }
        if engine == "whisper-turbo":
            from transformers import WhisperForConditionalGeneration, WhisperProcessor

            processor = WhisperProcessor.from_pretrained(MODELS / engine)
            model = WhisperForConditionalGeneration.from_pretrained(MODELS / engine)
            features = processor(
                samples,
                sampling_rate=16000,
                return_tensors="pt",
                return_attention_mask=True,
            )
            ids = model.generate(**features, task="transcribe", max_new_tokens=300)
            return {
                "transcript": processor.batch_decode(ids, skip_special_tokens=True)[
                    0
                ].strip()
            }
    raise ValueError("Unknown analysis engine")


def execute(request):
    if request.get("engine") == "catalog":
        checks = {}
        return {
            "tools": [
                {"id": k, "label": l, "action": a, "missing": missing(k, checks)}
                for k, (l, a, _) in TOOLS.items()
            ]
        }
    engine = request["engine"]
    if engine not in TOOLS:
        raise ValueError("Unknown voice engine")
    _, action, files = TOOLS[engine]
    for file in files:
        if not file.is_file():
            raise FileNotFoundError(file.name)
    if STUDIO in files and Path(sys.executable).resolve() != STUDIO.resolve():
        child = subprocess.run(
            [STUDIO, "-B", "-P", "-s", "-m", "gen_audio.studio_voice"],
            check=False,
            input=json.dumps(request),
            capture_output=True,
            encoding="utf-8",
            timeout=1150,
        )
        if not child.stdout.strip():
            raise RuntimeError(child.stderr[-700:] or "Studio worker stopped")
        result = json.loads(child.stdout.strip().splitlines()[-1])
        if child.returncode or result.get("engine") != engine:
            raise RuntimeError(result.get("error") or "Studio worker identity mismatch")
        return result
    output = Path(request["output"]) if action in ("speak", "clean") else None
    if output and (output.exists() or output.suffix != ".wav"):
        raise ValueError("A new WAV output path is required")
    if action == "speak":
        text = request["text"].strip()
        if not text or len(text) > 320 or len(text.split()) > 60:
            raise ValueError("Enter 1–60 words, up to 320 characters")
        data = synthesize(engine, text, request.get("voice", "").strip(), output)
    else:
        data = analyze(engine, Path(request["source"]), output)
    if output:
        import numpy as np
        import soundfile as sf

        audio, rate = sf.read(output)
        if (
            not audio.size
            or not np.isfinite(audio).all()
            or np.max(np.abs(audio)) < 0.001
        ):
            raise ValueError("Engine produced invalid or silent audio")
        data.update(
            seconds=len(audio) / rate,
            sampleRate=rate,
            sha256=hashlib.sha256(output.read_bytes()).hexdigest(),
        )
        if os.environ.get("GENAI_MEDIA_ROOT") and not request.get("projectManaged"):
            from .artifacts import publish_copy

            data["publishedPath"] = str(publish_copy(output))
    return {"engine": engine, **data}


if __name__ == "__main__":
    os.environ.update(HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1", PYTHONUTF8="1")
    try:
        with contextlib.redirect_stdout(sys.stderr):
            response = execute(json.load(sys.stdin))
        print(json.dumps(response, allow_nan=False))
    except (
        ValueError,
        KeyError,
        TypeError,
        OSError,
        ImportError,
        RuntimeError,
        subprocess.SubprocessError,
    ) as error:
        print(json.dumps({"error": str(error)[:1200] or type(error).__name__}))
        sys.exit(1)
