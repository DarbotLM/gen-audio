"""Local ASR and word error rate."""

from __future__ import annotations

from functools import lru_cache
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from threading import Lock

_VIBEVOICE_LOCK = Lock()
_WORD = re.compile(r"[a-z0-9']+")


class AsrError(RuntimeError):
    """ASR could not run. The message names what is missing."""


def normalize_words(text: str) -> list[str]:
    """Lowercase word tokens. Punctuation is not part of the WER alignment."""
    return _WORD.findall(text.lower())


def _spoken_english(text: str) -> str:
    """Spell clock times, years, ordinals and cardinals before word alignment."""
    try:
        from num2words import num2words
    except ImportError as exc:
        raise AsrError("spoken-form WER requires num2words; raw WER does not") from exc

    def clock(match: re.Match) -> str:
        hour, minute = map(int, match.groups())
        words = num2words(hour)
        if minute:
            words += (" oh " if minute < 10 else " ") + num2words(minute)
        return words

    text = re.sub(r"\b([01]?\d|2[0-3]):([0-5]\d)\b", clock, text.lower())
    text = re.sub(r"\b(1\d{3}|20\d{2})\b", lambda m: num2words(int(m[1]), to="year"), text)
    text = re.sub(r"\b(\d+)(?:st|nd|rd|th)\b", lambda m: num2words(int(m[1]), to="ordinal"), text)
    text = re.sub(r"\b\d+\b", lambda m: num2words(int(m[0])), text)
    return re.sub(r"\b([ap])\.\s?m\.?(?=\W|$)", r"\1 m", text)


def word_error_rate(reference: str, hypothesis: str, *, spoken_forms: bool = False) -> float:
    """Word error rate in ``[0, inf)``. An empty reference with no hypothesis is 0."""
    if spoken_forms:
        reference, hypothesis = _spoken_english(reference), _spoken_english(hypothesis)
    ref = normalize_words(reference)
    hyp = normalize_words(hypothesis)
    if not ref:
        return 0.0 if not hyp else 1.0
    return _levenshtein(ref, hyp) / float(len(ref))


def configured_recognizer() -> tuple[str, str]:
    """Use one explicit recognizer for both inference and reported scores."""
    nemo = os.environ.get("GEN_AUDIO_NEMOTRON_ASR_MODEL", "").strip()
    vibe = os.environ.get("GEN_AUDIO_VIBEVOICE_ASR_MODEL", "").strip()
    if nemo and vibe:
        raise AsrError("Conflicting ASR settings. Select either Nemotron or VibeVoice ASR.")
    if nemo:
        return "nemo-speech", nemo
    if vibe:
        return "VibeVoice ASR-HF", vibe
    raise AsrError("Set GEN_AUDIO_NEMOTRON_ASR_MODEL or GEN_AUDIO_VIBEVOICE_ASR_MODEL for transcript QA")


def recognizer_name() -> str:
    package, model = configured_recognizer()
    return f"{package} {Path(model).name}"


def transcribe(path: Path | str) -> str:
    """Transcribe a WAV with the configured recognizer."""
    wav = Path(path)
    if not wav.is_file():
        raise AsrError(f"ASR input is missing: {wav.name}")
    package, model_id = configured_recognizer()
    if package == "VibeVoice ASR-HF":
        from gen_audio.audio_io import read_wav

        try:
            audio, rate = read_wav(wav)
            with _VIBEVOICE_LOCK:
                recognizer = _vibevoice_recognizer(Path(model_id).resolve())
                return recognizer.transcribe(audio, rate, context=os.environ.get("GEN_AUDIO_VIBEVOICE_ASR_CONTEXT"))["text"]
        except Exception as exc:
            raise AsrError(f"VibeVoice ASR failed: {exc}") from exc
    if package == "nemo-speech":
        encoder = os.environ.get("GEN_AUDIO_NEMOTRON_ASR_ENCODER")
        if not encoder and "nemotron-3.5-asr-streaming" in Path(model_id).name.lower() and wav.suffix.lower() == ".wav":
            import numpy as np
            import soundfile as sf

            # Flush the streaming decoder's last word on short clips during text scoring.
            try:
                with sf.SoundFile(wav) as source:
                    rate = source.samplerate
                    if 0 < source.frames <= 30 * rate and rate <= 192000 and source.channels <= 2:
                        audio = source.read(dtype="float32", always_2d=True)
                        if np.any(audio[-(rate // 2):]):
                            with tempfile.TemporaryDirectory(prefix="gen-audio-asr-") as scratch:
                                probe = Path(scratch) / "input.wav"
                                sf.write(probe, np.pad(audio, ((0, rate // 2), (0, 0))), rate, subtype="FLOAT")
                                return run_nemotron(probe, model_id)
            except (OSError, sf.SoundFileError, ValueError) as exc:
                raise AsrError(f"Could not prepare Nemotron input: {exc}") from exc
        return run_nemotron(wav, model_id, encoder=encoder)
    raise AsrError(f"Unsupported ASR package: {package}")


def samples_16k(audio, rate: int):
    """Prepare mono float32 input at the recognizer's rate without file decoding in PyAV."""
    import numpy as np
    from gen_audio.improve import resample_audio

    return resample_audio(audio, rate, 16000).astype(np.float32, copy=False)


def load_local_whisper(name: str):
    try:
        from faster_whisper import WhisperModel
        return WhisperModel(name, device="cpu", compute_type="int8", local_files_only=True)
    except (ImportError, OSError, RuntimeError, ValueError) as exc:
        raise AsrError(f"local faster-whisper {name} is unavailable: {exc}") from exc


def whisper_transcript(model, audio_16k, *, vad_filter: bool = False) -> str:
    try:
        segments, _info = model.transcribe(audio_16k, beam_size=5, language="en", vad_filter=vad_filter)
        return " ".join(segment.text.strip() for segment in segments).strip()
    except Exception as exc:
        raise AsrError(f"faster-whisper transcription failed: {exc}") from exc


@lru_cache(maxsize=1)
def _vibevoice_recognizer(directory: Path):
    from gen_audio.vibevoice_asr import VibeVoiceASR

    return VibeVoiceASR(directory)


def run_nemotron(
    wav: Path, model: str, *, encoder: str | None = None, language: str | None = None,
    timed: bool = False, timeout: int = 300,
) -> str:
    """Run the native recognizer, optionally with its separate SALM encoder."""
    binary = shutil.which(os.environ.get("GEN_AUDIO_NEMO_SPEECH") or "nemo-speech")
    if not binary:
        raise AsrError("Nemotron ASR requires the local nemo-speech executable")
    command = [binary, "transcribe", str(wav), "--model", model, "--format", "json" if timed else "text"]
    if encoder:
        command.extend(["--salm-encoder", encoder, "--device", "cpu"])
    if language and language != "auto":
        command.extend(["--language", language])
    if timed:
        command.append("--word-times")
    try:
        result = subprocess.run(command, capture_output=True, encoding="utf-8", errors="replace",
                                timeout=timeout, check=True)
    except subprocess.CalledProcessError as exc:
        raise AsrError(f"Nemotron ASR exited with code {exc.returncode}: {exc.stderr.strip()[-500:]}") from exc
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise AsrError(f"Nemotron ASR failed: {exc}") from exc
    return result.stdout.strip()


def _levenshtein(ref: list[str], hyp: list[str]) -> int:
    rows = len(ref) + 1
    cols = len(hyp) + 1
    previous = list(range(cols))
    for i in range(1, rows):
        current = [i]
        for j in range(1, cols):
            cost = 0 if ref[i - 1] == hyp[j - 1] else 1
            current.append(min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost))
        previous = current
    return previous[-1]
