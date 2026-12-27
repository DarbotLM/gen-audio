"""Engine-neutral persona casting and delivery planning for speech samples."""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass
from math import isfinite
from pathlib import Path

from gen_audio.cast import CastMap, Turn, VoiceAssignment
from gen_audio.engines import get_engine
from gen_audio.prompt_script import PERSONAS, voice_for

KOKORO_ENGINES = frozenset({"kokoro_onnx", "kokoro_dayour"})
REPO_ROOT = Path(os.environ.get("GEN_AUDIO_REPO") or Path(__file__).resolve().parents[2]).resolve()
DELIVERY = {
    "neutral": (1.0, 0.25, 0.1),
    "happy": (1.05, 0.18, 0.07),
    "tired": (0.85, 0.4, 0.18),
    "energetic": (1.15, 0.12, 0.05),
}


@dataclass(frozen=True)
class PersonaSamplePlan:
    """Validated inputs shared by CLI, MCP, Kokoro, and realtime surfaces."""

    engine: str
    turns: list[Turn]
    cast: CastMap
    controls: dict[str, float]
    receipt: dict


def available_persona_engines() -> tuple[str, ...]:
    """Kokoro backends currently share one stock-voice/casting contract."""
    return tuple(engine for engine in sorted(KOKORO_ENGINES) if get_engine(engine).emits_waveform)


def plan_persona_sample(
    persona: str,
    text: str,
    speed: float,
    delivery: str,
    energy: float,
    *,
    engine: str = "kokoro_onnx",
) -> PersonaSamplePlan:
    """Build one honest stock-voice sample without cloning identity."""
    if engine not in KOKORO_ENGINES:
        raise ValueError(
            f"persona samples support {', '.join(available_persona_engines())}, not {engine!r}"
        )
    if not isinstance(text, str) or not text.strip() or len(text) > 500:
        raise ValueError("sample text must contain 1 to 500 characters")
    if not isfinite(speed) or not 0.5 <= speed <= 2:
        raise ValueError("sample speed must be from 0.5 to 2")
    if not isfinite(energy) or not -1 <= energy <= 1:
        raise ValueError("sample energy must be from -1 to 1")
    if delivery not in DELIVERY:
        raise ValueError(f"unknown delivery preset {delivery!r}")

    factor, sentence, clause = DELIVERY[delivery]
    language, base_speed, casting = "en-us", 1.0, None
    if persona in PERSONAS:
        voice = voice_for(engine, persona)
        name = PERSONAS[persona]["name"]
        if voice.startswith("b"):
            language = "en-gb"
    else:
        if re.fullmatch(r"[a-z][a-z0-9_]{0,63}", persona) is None:
            raise ValueError("invalid casting persona id")
        catalog = json.loads(
            (
                REPO_ROOT
                / "apps"
                / "desktop"
                / "public"
                / "library"
                / "agentvoice"
                / "assets.json"
            ).read_text(encoding="utf-8")
        )
        if persona not in {row["alias"] for row in catalog["voices"]}:
            raise ValueError("persona is not in the AgentVoice catalog")
        path = (
            REPO_ROOT
            / "voices"
            / "agents"
            / "persona-voice-casting"
            / f"{persona}.avp.wingent.audio.json"
        )
        casting = json.loads(path.read_text(encoding="utf-8"))
        if casting.get("voiceModel") != "kokoro_onnx" or casting.get("personaId") != persona:
            raise ValueError("casting configuration does not match the requested persona")
        refs = casting.get("refs", [])
        packs = [ref.removeprefix("kokoro-pack:") for ref in refs if ref.startswith("kokoro-pack:")]
        locales = [ref.removeprefix("locale:") for ref in refs if ref.startswith("locale:")]
        speeds = [float(ref.removeprefix("speed:")) for ref in refs if ref.startswith("speed:")]
        if len(packs) != 1 or len(locales) != 1 or len(speeds) != 1:
            raise ValueError("casting configuration must name one voice pack, locale, and speed")
        voice, language, base_speed = packs[0], locales[0], speeds[0]
        if language not in {"en-us", "en-gb"} or not isfinite(base_speed) or not 0.5 <= base_speed <= 2:
            raise ValueError("unsupported casting locale or speed")
        name = casting["agentName"]

    pace = min(2.0, max(0.5, speed * base_speed * factor * (1 + 0.08 * energy)))
    spoken = " ".join(text.split())
    cast = CastMap(
        engine,
        language,
        pace,
        {"1": VoiceAssignment("1", name, voice, language, pace)},
    )
    controls = (
        {
            "sentence_pause": sentence * (1 - energy * 0.3),
            "clause_pause": clause * (1 - energy * 0.3),
        }
        if engine == "kokoro_onnx"
        else {}
    )
    receipt = {
        "personaId": persona,
        "engine": engine,
        "voice": voice,
        "text": spoken,
        "delivery": delivery,
        "energy": energy,
        "speed": pace,
        "emotionConditioned": False,
        "method": "kokoro-pacing-presets-v1",
        "punctuationPausesApplied": engine == "kokoro_onnx",
        **controls,
    }
    if casting is not None:
        receipt.update(
            {
                "castingConfig": str(path.relative_to(REPO_ROOT)).replace("\\", "/"),
                "matchesOriginalSpeaker": False,
                "identityNote": (
                    "Synthetic stock-voice casting sample, not the original Yumlog speaker."
                ),
            }
        )
    return PersonaSamplePlan(
        engine=engine,
        turns=[Turn("1", spoken, name, 1)],
        cast=cast,
        controls=controls,
        receipt=receipt,
    )
