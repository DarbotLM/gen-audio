"""Compatibility surface for the native PowerShell plugin host.

VibeVoice and PersonaPlex 7B already dispatch through ``scripts/plugins.ps1``.
The remaining Python engines stay isolated here until their native plugins are
implemented; callers retain the existing ``probe`` and ``synthesize`` API.
"""

from pathlib import Path

from gen_audio.audio_io import read_wav, write_wav
from gen_audio.improve import improve, measure_audio_quality
from gen_audio.legacy_adapters import EngineRefusal, Probe, probe, synthesize
from gen_audio.speakers import SpeechSegment, remap_through_improve


def synthesize_and_clean(
    engine: str,
    turns,
    cast,
    output: Path,
    *,
    profile: str = "agentvoice_24k",
    gap_seconds: float | None = None,
) -> dict:
    """Render through any registered engine, then publish with one measured profile."""
    receipt = synthesize(engine, turns, cast, output, gap_seconds=gap_seconds)
    raw, rate = read_wav(output)
    before = measure_audio_quality(raw, rate)
    cleaned = improve(raw, rate, profile=profile)
    write_wav(output, cleaned.audio, cleaned.sample_rate, subtype="PCM_16")
    after = measure_audio_quality(cleaned.audio, cleaned.sample_rate)
    receipt["sample_rate"] = cleaned.sample_rate
    receipt["samples"] = int(cleaned.audio.size)
    receipt["cleanup"] = {
        "profile": profile,
        "input_sample_rate": cleaned.input_sample_rate,
        "stages": cleaned.stages,
        "quality_before": before.as_dict(),
        "quality_after": after.as_dict(),
        "synthesized": True,
        "spectral_entropy": after.spectral_entropy,
    }
    speech = receipt.get("speech")
    if isinstance(speech, dict) and isinstance(speech.get("segments"), list):
        segments = [
            SpeechSegment(
                speaker_idx=int(segment["speaker_idx"]),
                start_sample=int(segment["start_sample"]),
                end_sample=int(segment["end_sample"]),
            )
            for segment in speech["segments"]
        ]
        remapped = remap_through_improve(
            segments,
            trim_start=int(cleaned.trim_start),
            trimmed_len=int(cleaned.trimmed_samples),
            published_len=int(cleaned.audio.size),
        )
        receipt["speech"] = {
            **speech,
            "segments": [
                {
                    "speaker_idx": int(segment.speaker_idx),
                    "start_sample": int(segment.start_sample),
                    "end_sample": int(segment.end_sample),
                }
                for segment in remapped
            ],
            "sample_rate": cleaned.sample_rate,
        }
    return receipt


__all__ = [
    "EngineRefusal",
    "Probe",
    "probe",
    "synthesize",
    "synthesize_and_clean",
]
