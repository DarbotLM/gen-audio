"""Standard-library-only contracts shared by the 7B workers and clients."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

GIB = 1024**3
SAMPLE_RATE = 24_000
MAX_JSON_BYTES = 16 * 1024**2
MAX_TEXT_BYTES = 32 * 1024
MAX_TEXT_CHARS = 8_192
MAX_REFERENCE_SECONDS = 30.0
MAX_SECONDS = 60.0
MAX_NEW_TOKENS = 1_024
MAX_INPUT_TOKENS = 4_096

VIBEVOICE_REVISION = "952326ddb264062466a888cf32a5b2f4e803e16e"
PERSONAPLEX_REVISION = "3428dfd95309a7f3c84fd93259ded0f810d1ff91"
PERSONAPLEX_PROMPTS = {
    "NATF0": "65bd02f4a682a3e50b9dc9af368c93c36aa71f94b9bafdc473359ca2da1b579d",
    "NATF1": "1631bd1167d9ec2f1b510f51cb654e340cf8f1f625653d66b248162b60d89ffd",
    "NATF2": "b76cca73bcc8402e08ec3128c422160e95411a3b0af1503cb955aecf027f3e73",
    "NATF3": "265a90152956300b6bf882cc7d00e05e3b598264031b672e63ab82f9f2ade40f",
    "NATM0": "339ca482cd79b31d47533a9fc0f0b01cba7e79e68ccf9fdd1ba2fabb53cfd8c8",
    "NATM1": "bff40eb9d5f6fe420818ceaafc54752718d9855866f0011893bef5aeaba724ff",
    "NATM2": "51680a4a0cece4bd24922f898085fe9ab457b9e05a68310e477b347cdba2339e",
    "NATM3": "9139bea0da697dd27add68922803f579aa33d62babfae2430db7583085748108",
    "VARF0": "71d23565e524c879b7edc659f5084e486600b1955880fce5ba6ab69deeda87fb",
    "VARF1": "0f464018d3cc04463408ac96a10a8889fe9fc9af4189c8c01218daaf4bdaf30f",
    "VARF2": "0db6a0b16d2bfcb7d11203498db11d4dff983b80acd0696096615890f9bd77d4",
    "VARF3": "d40f7dc2119fcc6c82998f18cf733f5d26428731450857193feffb9a945f9cd0",
    "VARF4": "231dd654c03c3d9c54cd4ff58eb0ef363da98cf247a1076510a2445337dce343",
    "VARM0": "00fe086484e678914b3a4da0a18253343f4321013e3995f696603d4c53c633b8",
    "VARM1": "b8862cc1ea994eb458ba1baaf977bd01379d9c741d94656f10c841ca688386c4",
    "VARM2": "48cea1db0160015cc14d0a6047783fabec99db32ac883477a2d8b3a9082e7b51",
    "VARM3": "662b65df46c6581973d5ba97115ad90b78b5bf6be876779908fc297916e5bc46",
    "VARM4": "65935c6291fa95326ec78935d67eb7690f59d4b12b5c6424f5e4fc6b2bf01246",
}


class WorkerError(ValueError):
    """A user/actionable worker failure with a stable code."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class Request:
    engine: str
    model_dir: Path
    output: Path | None = None
    text: str | None = None
    input_audio: Path | None = None
    persona: str | None = None
    voice_refs: tuple[Path, ...] = ()
    tokenizer: Path | None = None
    device_index: int = 0
    max_new_tokens: int = 256
    max_seconds: float = 30.0
    timeout_seconds: float = 600.0
    seed: int = 0
    cfg_scale: float = 1.3
    inference_steps: int = 10
    execution: dict[str, Any] | None = None
    agent_names: tuple[str, ...] = ()
    word_starts: tuple[float, ...] = ()
    voice_code: str | None = None


@dataclass
class WorkerStatus:
    engine: str
    phase: str = "unloaded"
    loaded: bool = False
    metadata: dict[str, Any] = field(default_factory=dict)


def runtime_spec(engine: str) -> dict[str, Any]:
    if engine == "vibevoice":
        return {
            "engine": engine,
            "distribution": "vibevoice",
            "repository": "https://github.com/vibevoice-community/VibeVoice",
            "revision": VIBEVOICE_REVISION,
            "requirements": "runtimes/requirements-vibevoice-hybrid.txt",
            "capability": "script_tts",
            "cuda_build": "12.4",
        }
    if engine == "personaplex":
        return {
            "engine": engine,
            "distribution": "moshi-personaplex",
            "repository": "https://github.com/NVIDIA/personaplex",
            "revision": PERSONAPLEX_REVISION,
            "requirements": "runtimes/requirements-personaplex-hybrid.txt",
            "capability": "speech_to_speech",
            "cuda_build": "12.1",
        }
    raise WorkerError("unsupported_engine", f"Unknown engine: {engine}")

