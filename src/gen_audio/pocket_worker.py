"""Kyutai Pocket TTS render worker. Runs inside the pocket-tts interpreter.

``GEN_AUDIO_POCKET_PYTHON`` names a separate interpreter that has the
``pocket-tts`` package, so torch never enters the app environment. This file
imports nothing from ``gen_audio``. It reads one JSON request on stdin:

    {"model_dir": ..., "output": ..., "gap_s": 0.15,
     "turns": [{"speaker_idx": 0, "voice": "alba", "text": "..."}]}

``model_dir`` holds ``model.safetensors``, ``tokenizer.json`` and
``embeddings/<voice>.safetensors`` from the ungated
kyutai/pocket-tts-without-voice-cloning repository. Every path is local and
the Hugging Face hub is forced offline; a missing file is an error, never a
download. It writes a float32 mono WAV and prints one JSON line with the
sample rate and the half-open sample range of each turn.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"


def _fail(code: str, message: str) -> int:
    print(json.dumps({"ok": False, "error": code, "message": message}))
    return 1


def _local_config(model_dir: Path, workdir: Path) -> Path:
    import yaml
    import pocket_tts

    base = Path(pocket_tts.__file__).resolve().parent / "config" / "english.yaml"
    config = yaml.safe_load(base.read_text(encoding="utf-8"))
    config["weights_path"] = str(model_dir / "model.safetensors")
    config["weights_path_without_voice_cloning"] = None
    config["flow_lm"]["lookup_table"]["tokenizer_path"] = str(model_dir / "tokenizer.json")
    path = workdir / "pocket-local.yaml"
    path.write_text(yaml.safe_dump(config, sort_keys=False), encoding="utf-8")
    return path


def main() -> int:
    try:
        request = json.loads(sys.stdin.read())
        model_dir = Path(request["model_dir"]).resolve()
        output = Path(request["output"]).resolve()
        turns = list(request["turns"])
        gap_s = float(request.get("gap_s", 0.15))
    except (KeyError, TypeError, ValueError) as exc:
        return _fail("bad_request", str(exc))
    for name in ("model.safetensors", "tokenizer.json"):
        if not (model_dir / name).is_file():
            return _fail("missing_weights", f"{name} is not present in {model_dir}")
    if not turns:
        return _fail("bad_request", "no turns to render")
    voices = {str(turn["voice"]) for turn in turns}
    for voice in voices:
        if not (model_dir / "embeddings" / f"{voice}.safetensors").is_file():
            return _fail("missing_voice", f"voice embedding {voice}.safetensors is not present")
    try:
        import numpy as np
        import soundfile as sf
        from pocket_tts import TTSModel
    except ImportError as exc:
        return _fail("missing_package", f"pocket-tts runtime import failed: {exc}")
    with tempfile.TemporaryDirectory(prefix="gen-audio-pocket-") as workdir:
        model = TTSModel.load_model(config=_local_config(model_dir, Path(workdir)))
    rate = int(model.sample_rate)
    states = {voice: model.get_state_for_audio_prompt(str(model_dir / "embeddings" / f"{voice}.safetensors"))
              for voice in sorted(voices)}
    gap = np.zeros(int(round(gap_s * rate)), dtype=np.float32)
    chunks, segments, cursor = [], [], 0
    for turn in turns:
        audio = model.generate_audio(states[str(turn["voice"])], str(turn["text"]))
        samples = audio.detach().cpu().numpy().astype(np.float32).reshape(-1)
        if samples.size == 0:
            return _fail("empty_audio", f"Pocket TTS returned no samples for line {len(segments) + 1}")
        if chunks and gap.size:
            chunks.append(gap)
            cursor += int(gap.size)
        chunks.append(samples)
        segments.append({"speaker_idx": int(turn["speaker_idx"]), "start_sample": cursor,
                         "end_sample": cursor + int(samples.size)})
        cursor += int(samples.size)
    joined = np.concatenate(chunks)
    output.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(output), joined, rate, subtype="FLOAT")
    print(json.dumps({"ok": True, "sample_rate": rate, "samples": int(joined.size), "segments": segments}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
