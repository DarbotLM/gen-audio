"""Shared media targets. Presets plan duration; synthesis reports actual length."""

from __future__ import annotations

import argparse
import json
from importlib.resources import files
from typing import Any


def catalog() -> dict[str, Any]:
    return json.loads(
        files("gen_audio")
        .joinpath("data/media-presets.json")
        .read_text(encoding="utf-8")
    )


def resolve(
    duration: str = "3m",
    frame_rate: str = "30",
    resolution: str = "1080p",
    audio: str = "video-48k-stereo",
) -> dict[str, Any]:
    data = catalog()
    result: dict[str, Any] = {"schemaVersion": data["schemaVersion"]}
    for key, requested in (
        ("duration", duration),
        ("frameRate", frame_rate),
        ("resolution", resolution),
        ("audio", audio),
    ):
        found = next(
            (preset for preset in data[key + "Presets"] if preset["id"] == requested),
            None,
        )
        if found is None:
            raise ValueError(f"Unknown {key} preset: {requested}")
        result[key] = found
    result["durationSemantics"] = (
        "Authoring target; never silently truncate, stretch or pad speech."
    )
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--duration")
    parser.add_argument("--frame-rate", default="30")
    parser.add_argument("--resolution", default="1080p")
    parser.add_argument("--audio", default="video-48k-stereo")
    args = parser.parse_args(argv)
    result = (
        resolve(args.duration, args.frame_rate, args.resolution, args.audio)
        if args.duration
        else catalog()
    )
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
