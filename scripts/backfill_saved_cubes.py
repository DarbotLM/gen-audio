"""Check saved audio and optionally build missing eight-layer cube files."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from gen_audio.pipeline import cube_document, read_wav


def check_clip(root: Path, asset: dict, write: bool) -> str:
    clip = asset["legacy_id"]
    media = next(m for m in asset["media"] if m["role"] == "wav")
    expected = f"generated/{clip}/fitted.wav"
    if media["path"] != expected or Path(clip).name != clip:
        raise ValueError(f"{clip} has an unexpected WAV path")
    wav = (root / expected).resolve(strict=True)
    if wav.relative_to(root).as_posix() != expected:
        raise ValueError(f"{clip} resolves outside its recording directory")
    digest = hashlib.sha256(wav.read_bytes()).hexdigest()
    if digest != media["sha256"] or wav.stat().st_size != media["bytes"]:
        raise ValueError(f"{clip} does not match the catalog")
    samples, rate = read_wav(wav)
    duration = len(samples) / rate
    fields = asset["fields"]
    if rate != fields["sample_rate_hz"] or abs(duration * 1000 - fields["duration_ms"]) > 1:
        raise ValueError(f"{clip} has inconsistent audio metadata")
    output = wav.with_name("cube.json")
    if output.is_symlink():
        raise ValueError(f"{clip} has a linked cube file")
    if output.exists():
        doc = json.loads(output.read_bytes())
        if doc.get("source_sha256") != digest or len(doc.get("layers", [])) != 8:
            raise ValueError(f"{clip} needs review before replacing its cube")
        return "verified"
    if not write:
        return "missing"
    doc = cube_document(samples, rate, duration_s=duration, engine=fields["engine"],
                        derived_from=[asset["uid"]], source_sha256=digest)
    if len(doc["layers"]) != 8 or not doc["points_preview"]:
        raise ValueError(f"{clip} has incomplete measurements")
    data = json.dumps(doc, allow_nan=False, separators=(",", ":")).encode()
    # Publish a complete file without replacing an existing cube, even on a concurrent run.
    with tempfile.TemporaryDirectory(dir=wav.parent) as scratch:
        staged = Path(scratch) / "cube.json"
        staged.write_bytes(data)
        if hashlib.sha256(wav.read_bytes()).hexdigest() != digest:
            raise ValueError(f"{clip} changed during analysis")
        os.link(staged, output)
    return "created"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("library", type=Path, help="Library containing catalog.json")
    parser.add_argument("--write", action="store_true", help="Generate missing cubes")
    args = parser.parse_args()
    root = args.library.resolve(strict=True)
    assets = json.loads((root / "catalog.json").read_bytes())["assets"]
    failed = False
    for asset in assets:
        clip = asset.get("legacy_id", "")
        if asset.get("kind") != "audio_clip" or not clip.startswith("gen-"):
            continue
        try:
            print(clip, check_clip(root, asset, args.write))
        except (KeyError, OSError, StopIteration, TypeError, ValueError) as error:
            failed = True
            print(clip, "check failed", error, file=sys.stderr)
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
