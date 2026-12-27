"""Control resident speech workers and run verified local Kyutai Moshi casting."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path

from gen_audio.model_clients import (
    generate_worker,
    load_worker,
    preflight_worker,
    unload_worker,
    worker_status,
)
from gen_audio.model_workers.contracts import MAX_TEXT_BYTES, MAX_TEXT_CHARS, PERSONAPLEX_PROMPTS
from gen_audio.model_workers.preflight import local_file

MOSHI_REPO = "kyutai/moshiko-pytorch-bf16"
MOSHI_REVISION = "2bfc9ae6e89079a5cc7ed2a68436010d91a3d289"
MOSHI_FILES = {
    "model.safetensors": (15375500136, "5b835c664f3830bf453808cbca9bfbcc9de332c328cc01cbffdfbaba2a8838a7"),
    "tokenizer-e351c8d8-checkpoint125.safetensors": (384644900, "09b782f0629851a271227fb9d36db65c041790365f11bbe5d3d59369cf863f50"),
    "tokenizer_spm_32k_3.model": (552778, "78d4336533ddc26f9acf7250d7fb83492152196c6ea4212c841df76933f18d2d"),
}
CAST_LINE = "Let's build a small example. Change one thing, listen closely, and tell me what you notice."
CAST_STARTS = (0.06, 0.39, 0.65, 0.76, 1.15, 2.12, 2.49, 2.73, 3.17, 3.55,
               4.16, 4.32, 4.56, 4.80, 5.02, 5.18)
WINGEN_LINE = (
    "Look down through the bit cube. The spectrogram on the floor maps time from left to right "
    "and frequency from low to high. Above it, signal shows energy. Timbre tracks brightness. "
    "Tonality highlights tones. Confidence shows how far sound rises above the noise floor. "
    "Quality estimates speech clarity. Pitch follows the voice. Pace counts sound onsets. "
    "Volume tracks the recording level."
)
WINGEN_STARTS = (
    0.28, 0.54, 0.82, 1.12, 1.28, 1.44, 2.22, 2.40, 2.92, 3.34, 3.46, 3.72, 4.10,
    4.52, 4.86, 5.14, 5.38, 5.66, 6.00, 6.32, 6.88, 7.16, 7.36, 8.43, 8.74, 9.02,
    9.26, 9.86, 11.02, 11.40, 11.76, 13.18, 13.64, 14.20, 15.74, 16.20, 16.52,
    16.88, 17.16, 17.64, 18.08, 18.48, 18.70, 18.94, 20.25, 20.62, 20.99, 21.40,
    22.66, 23.03, 23.40, 23.66, 24.80, 25.13, 25.50, 25.92, 27.34, 27.72, 28.02, 28.40, 28.76,
)


def parser() -> argparse.ArgumentParser:
    root = argparse.ArgumentParser(description=__doc__)
    sub = root.add_subparsers(dest="command", required=True)
    for command in ("status", "preflight", "load", "unload"):
        item = sub.add_parser(command)
        item.add_argument("--engine", choices=("vibevoice", "personaplex"), required=True)
    vibe = sub.add_parser("vibevoice")
    vibe.add_argument("--text")
    vibe.add_argument("--input-text", type=Path)
    vibe.add_argument("--voice-ref", action="append", required=True)
    _generation_args(vibe)
    vibe.add_argument("--cfg-scale", type=float, default=1.3)
    vibe.add_argument("--inference-steps", type=int, default=10)
    persona = sub.add_parser("personaplex")
    source = persona.add_mutually_exclusive_group(required=True)
    source.add_argument("--input-audio")
    source.add_argument("--text")
    source.add_argument("--curious-builder", action="store_true")
    source.add_argument("--wingen", choices=("original", "revised"))
    persona.add_argument("--word-starts", nargs="+", type=float, help="One onset in seconds per word")
    voice = persona.add_mutually_exclusive_group(required=True)
    voice.add_argument("--voice-ref", help="WAV in the worker's voice library")
    voice.add_argument("--voice-code", choices=PERSONAPLEX_PROMPTS, help="Stock prompt installed on the worker")
    prompt = persona.add_mutually_exclusive_group(required=True)
    prompt.add_argument("--persona", "--prompt")
    prompt.add_argument("--prompt-file", type=Path, help="Read the persona from a local UTF-8 text file")
    _generation_args(persona)
    persona.set_defaults(max_seconds=None, max_new_tokens=None)
    download = sub.add_parser("moshi-download", help="Fetch and verify the pinned Moshiko, Mimi and tokenizer files")
    download.add_argument("--model-dir", type=Path, required=True)
    download.add_argument("--verify-only", action="store_true")
    moshi = sub.add_parser("moshi", help="Cast timed narration, the Curious Builder line or a response to a WAV cue")
    moshi.add_argument("--model-dir", type=Path, required=True)
    moshi.add_argument("--input-audio", required=True, type=Path)
    moshi.add_argument("--output", required=True, type=Path)
    moshi.add_argument("--seed", type=int, default=4242)
    moshi.add_argument("--start", type=float, default=9.6)
    variant = moshi.add_mutually_exclusive_group()
    variant.add_argument("--lead-in", action="store_true", help="Precede the line with 'Okay.'")
    variant.add_argument("--conversation", action="store_true", help="Generate a response without forcing text")
    variant.add_argument("--text", help="Narration to condition on instead of the casting preset")
    moshi.add_argument("--word-starts", nargs="+", type=float, help="One offset per word, relative to --start")
    moshi.add_argument("--narration-only", action="store_true", help="Remove cue pre-roll, keeping 160 ms before the first word")
    return root


def _generation_args(command) -> None:
    command.add_argument("--output")
    command.add_argument("--max-new-tokens", type=int, default=256)
    command.add_argument("--max-seconds", type=float, default=30)
    command.add_argument("--timeout-seconds", type=float, default=1_200)
    command.add_argument("--seed", type=int, default=0)
    command.add_argument("--publish", action="store_true")


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    try:
        if args.command in {"moshi-download", "moshi"}:
            if args.command == "moshi":
                if args.narration_only and args.conversation:
                    raise ValueError("--narration-only requires scheduled speech")
                if (args.text is None) != (args.word_starts is None):
                    raise ValueError("Timed narration requires both --text and --word-starts")
                if args.text is not None and (
                    not args.text.strip() or len(args.text.encode()) > 32768
                    or len(args.text.split()) != len(args.word_starts)
                    or any(not 0 <= offset < 60 - args.start for offset in args.word_starts)
                    or any(a >= b for a, b in zip(args.word_starts, args.word_starts[1:]))
                ):
                    raise ValueError("Provide one increasing offset per word within 60 seconds")
                if not 0 <= args.start < 60 or not 0 <= args.seed < 2**32:
                    raise ValueError("Invalid casting seed or start time")
            from http.client import HTTPException
            from urllib.request import Request as DownloadRequest, urlopen

            root = args.model_dir.resolve()
            paths = {}
            for name, (size, digest) in MOSHI_FILES.items():
                path = root / name
                if path.is_symlink():
                    raise ValueError(f"Refusing linked Moshi asset: {name}")
                candidate = path
                if not path.exists() and args.command == "moshi-download" and not args.verify_only:
                    root.mkdir(parents=True, exist_ok=True)
                    candidate = root / f"{name}.{digest}.partial"
                    if candidate.is_symlink() or (candidate.exists() and (
                        not candidate.is_file() or candidate.stat().st_nlink != 1
                    )):
                        raise ValueError(f"Refusing linked or non-file download: {name}")
                    url = f"https://huggingface.co/{MOSHI_REPO}/resolve/{MOSHI_REVISION}/{name}"
                    if candidate.exists() and candidate.stat().st_size > size:
                        raise ValueError(f"Oversized partial download: {name}")
                    with candidate.open("ab") as output:
                        while (start := output.tell()) < size:
                            end = min(size, start + 32 * 1024**2) - 1
                            request = DownloadRequest(url, headers={
                                "Range": f"bytes={start}-{end}", "Accept-Encoding": "identity",
                            })
                            try:
                                with urlopen(request, timeout=120) as response:
                                    if (response.status != 206 or not response.url.startswith("https://")
                                            or response.headers.get("Content-Range") != f"bytes {start}-{end}/{size}"):
                                        raise ValueError(f"Unexpected range for {name} at byte {start}")
                                    block = response.read(end - start + 2)
                            except (HTTPException, OSError) as exc:
                                raise OSError(f"Transfer interrupted for {name} at byte {start}; rerun to resume") from exc
                            if len(block) != end - start + 1 or candidate.stat().st_size != start:
                                raise ValueError(f"Short or concurrent transfer for {name} at byte {start}")
                            output.write(block)
                            output.flush()
                if not candidate.is_file() or candidate.stat().st_size != size:
                    raise ValueError(f"Missing or mismatched Moshi asset: {name}")
                with candidate.open("rb") as data:
                    verified = hashlib.file_digest(data, "sha256").hexdigest() == digest
                if not verified:
                    if candidate != path:
                        candidate.unlink()
                    raise ValueError(f"SHA-256 mismatch for {name}")
                if candidate != path:
                    os.link(candidate, path)
                    candidate.unlink()
                paths[name] = path
            result = {"ok": True, "repository": MOSHI_REPO, "revision": MOSHI_REVISION,
                      "sha256": {name: spec[1] for name, spec in MOSHI_FILES.items()}}
            if args.command == "moshi":
                from importlib.metadata import version

                import numpy as np
                import torch
                from safetensors import safe_open
                from moshi.models import LMGen, loaders
                from moshi.run_inference import seed_all
                from moshi.utils.compile import no_compile, no_cuda_graph
                from gen_audio.assets import sha256_file
                from gen_audio.model_workers.contracts import Request
                from gen_audio.model_workers.runtime import offline_runtime, publish, read_pcm

                if version("moshi") != "0.2.13" or not hasattr(loaders, "CheckpointInfo"):
                    raise ValueError("Use an isolated Kyutai moshi==0.2.13 environment, not moshi-personaplex")
                if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
                    raise ValueError("Moshiko casting requires a BF16-capable CUDA or ROCm device")
                if args.output.suffix.lower() != ".wav" or any(
                    args.output.with_suffix(ext).exists() for ext in (".wav", ".synth.json", ".cube.json")
                ):
                    raise ValueError("Choose an unused .wav destination")
                cue = read_pcm(args.input_audio, seconds=60, allow_silence=True)
                seed_all(args.seed)
                with offline_runtime(), torch.inference_mode(), no_compile(), no_cuda_graph():
                    info = loaders.CheckpointInfo(
                        moshi_weights=paths["model.safetensors"],
                        mimi_weights=paths["tokenizer-e351c8d8-checkpoint125.safetensors"],
                        tokenizer=paths["tokenizer_spm_32k_3.model"],
                    )
                    mimi = info.get_mimi(device="cuda")
                    tokenizer = info.get_text_tokenizer()
                    frame_size = round(mimi.sample_rate / mimi.frame_rate)
                    if mimi.sample_rate != 24000 or len(cue) % frame_size:
                        raise ValueError("Cue must contain whole 24 kHz Mimi frames")
                    schedule = [3] * (len(cue) // frame_size + 1)
                    expected = []
                    if not args.conversation:
                        words = list(zip((args.text or CAST_LINE).split(), args.word_starts or CAST_STARTS, strict=True))
                        if args.lead_in:
                            words.insert(0, ("Okay.", -0.96))
                        cursor = 0
                        for word, offset in words:
                            ids = tokenizer.encode(word)
                            if args.start + offset < 0 or not ids:
                                raise ValueError("Invalid word onset or tokenization")
                            start = max(cursor, round((args.start + offset) * mimi.frame_rate))
                            cursor = start + len(ids)
                            if cursor >= len(schedule):
                                raise ValueError("The casting line does not fit the cue")
                            schedule[start:cursor] = ids
                            expected.extend(ids)
                        if tokenizer.decode(expected) != " ".join(word for word, _ in words):
                            raise ValueError("Tokenization changed the casting line")
                        steps = iter(schedule)
                    # Read each tensor once without mapping the entire checkpoint on Windows ROCm.
                    lm = info.get_moshi(device="meta", dtype=torch.bfloat16, load_weight=False)
                    with safe_open(info.moshi_weights, framework="pt", device="cpu", backend="pread") as weights:
                        lm.load_state_dict({
                            key: weights.get_tensor(key).to("cuda") for key in weights.keys()
                        }, strict=True, assign=True)
                    stream = LMGen(
                        lm, use_sampling=True, temp=0.72, temp_text=0.7,
                        on_text_hook=None if args.conversation else lambda token: token.fill_(next(steps)),
                    )
                    speech, returned = [], []
                    with mimi.streaming(1), stream.streaming(1):
                        frames = torch.from_numpy(cue[None, None, :]).to("cuda").split(frame_size, dim=2)
                        for index, frame in enumerate(frames):
                            codes = mimi.encode(frame)
                            if index == 0:
                                stream.step(codes)
                            tokens = stream.step(codes)
                            if tokens is not None:
                                speech.append(mimi.decode(tokens[:, 1:])[0, 0].float().cpu().numpy())
                                returned.append(tokens[0, 0, 0].item())
                    if not speech or (expected and [t for t in returned if t != 3] != expected):
                        raise ValueError("Moshi did not emit the complete requested take")
                cut = max(0, round((args.start + words[0][1] - 0.16) * mimi.sample_rate)) if args.narration_only else 0
                result = publish(Request("moshi", root, output=args.output, max_seconds=60,
                                         input_audio=args.input_audio if args.conversation else None),
                                 np.concatenate(speech)[cut:], {
                                     **result, "seed": args.seed, "cue_sha256": sha256_file(args.input_audio),
                                     "text_is_forced": bool(expected), "forced_text": tokenizer.decode(expected) if expected else None,
                                     "start_seconds": args.start if expected else None,
                                     "word_offsets": [offset for _, offset in words] if expected else [],
                                     "removed_preroll_samples": cut,
                                 })
        elif args.command == "status":
            result = worker_status(args.engine)
        elif args.command == "preflight":
            result = preflight_worker(args.engine)
        elif args.command == "load":
            result = load_worker(args.engine)
        elif args.command == "unload":
            result = unload_worker(args.engine)
        elif args.command == "vibevoice":
            text = args.text
            if args.input_text is not None:
                if text is not None:
                    raise ValueError("Use either --text or --input-text")
                text = args.input_text.read_text(encoding="utf-8-sig")
            result = generate_worker(
                "vibevoice",
                {
                    "scriptText": text,
                    "voiceRefs": args.voice_ref,
                    **_common(args),
                    "cfgScale": args.cfg_scale,
                    "inferenceSteps": args.inference_steps,
                },
                local_output=Path(args.output) if args.output else None,
            )
        else:
            if args.prompt_file is not None:
                path = local_file(args.prompt_file, max_bytes=MAX_TEXT_BYTES)
                with path.open(encoding="utf-8-sig") as stream:
                    args.persona = stream.read(MAX_TEXT_CHARS + 1)
            if not args.persona.strip() or len(args.persona) > MAX_TEXT_CHARS:
                raise ValueError(f"Persona must contain nonblank text of at most {MAX_TEXT_CHARS} characters")
            if (args.curious_builder or args.wingen) and args.word_starts:
                raise ValueError("Casting presets supply their own word starts")
            if args.curious_builder:
                args.text = CAST_LINE.replace("'", "\u2019")
                args.word_starts = [0.20, 0.49, 0.72, 0.82, 1.13, 1.98, 2.30, 2.46,
                                    2.89, 3.17, 3.57, 3.72, 3.89, 4.03, 4.18, 4.35]
            elif args.wingen:
                args.text = WINGEN_LINE
                args.word_starts = list(WINGEN_STARTS)
                if args.wingen == "revised":
                    for phrase, delta in (("Confidence", -0.16), ("Pace", -0.16), ("counts", 0.10),
                                          ("the recording", -0.08), ("recording", -0.16)):
                        args.word_starts[len(args.text[:args.text.index(phrase)].split())] += delta
            if args.max_seconds is None:
                args.max_seconds = 6.4 if args.curious_builder else 30
            if args.max_new_tokens is None:
                args.max_new_tokens = 512 if args.text else 256
            if (args.text is not None) != bool(args.word_starts):
                raise ValueError("Timed narration requires both --text and --word-starts")
            if args.word_starts and (
                len(args.text.split()) != len(args.word_starts)
                or any(not 0 <= t < args.max_seconds for t in args.word_starts)
                or any(a >= b for a, b in zip(args.word_starts, args.word_starts[1:]))
            ):
                raise ValueError("Provide one increasing onset per word within --max-seconds")
            result = generate_worker(
                "personaplex",
                {
                    "inputAudio": args.input_audio,
                    "scriptText": args.text,
                    "wordStarts": args.word_starts or [],
                    **({"voiceCode": args.voice_code} if args.voice_code else {"voiceRefs": [args.voice_ref]}),
                    "persona": args.persona.strip(),
                    **_common(args),
                },
                local_output=Path(args.output) if args.output else None,
            )
        if args.command in {"vibevoice", "personaplex"} and args.publish:
            result["published"] = publish_receipt(result)
    except (OSError, ValueError, RuntimeError, ImportError) as exc:
        print(json.dumps({"ok": False, "errors": [{"code": "client_failed", "message": str(exc)}]}))
        return 2
    print(json.dumps(result, indent=2))
    return 0


def _common(args) -> dict:
    result = {
        "maxNewTokens": args.max_new_tokens,
        "maxSeconds": args.max_seconds,
        "timeoutSeconds": args.timeout_seconds,
        "seed": args.seed,
    }
    if args.output:
        result["output"] = args.output
    return result


def publish_receipt(receipt: dict) -> dict:
    from gen_audio.audio_io import read_wav, write_wav
    from gen_audio.improve import improve

    raw = Path(receipt["output"])
    audio, rate = read_wav(raw)
    result = improve(audio, rate, target_sr=24_000)
    output = raw.with_name(f"{raw.stem}-published.wav")
    manifest = raw.with_suffix(".pipeline.json")
    if output.exists() or manifest.exists():
        raise ValueError(f"refusing to overwrite publish artifacts for {raw.name}")
    write_wav(output, result.audio, result.sample_rate)
    payload = {
        "schema_version": "1.0",
        "ok": True,
        "engine": receipt["engine"],
        "source": str(raw),
        "output": str(output),
        "sample_rate": result.sample_rate,
        "samples": int(result.audio.size),
        "duration_s": float(result.output_seconds),
        "peak": float(result.peak),
        "input_sample_rate": result.input_sample_rate,
        "input_duration_s": float(result.input_seconds),
        "chain": ["trim", "highpass", "peak_normalize", "resample_24khz", "pcm16"],
        "sha256": hashlib.sha256(output.read_bytes()).hexdigest(),
    }
    manifest.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return payload


if __name__ == "__main__":
    raise SystemExit(main())
