"""Generate measured cubes for the 12 packaged AgentVoice casting samples."""
from pathlib import Path
import json
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
from gen_audio.assets import asset_object
from gen_audio.audio_io import read_wav
from gen_audio.pipeline import cube_document


def main():
    library = ROOT / "apps/desktop/public/library"
    samples = library / "persona-samples"
    cast = json.loads((samples / "manifest.json").read_bytes())
    voices = json.loads((library / "agentvoice/assets.json").read_bytes())["voices"]
    for voice in voices:
        alias = voice["alias"]
        entry = cast[alias]
        if not alias.isidentifier() or entry["url"] != f"/library/persona-samples/{alias}.wav":
            raise ValueError(f"Unexpected casting sample for {alias}")
        wav = samples / f"{alias}.wav"
        audio, rate = read_wav(wav)
        clip = asset_object(wav, kind="wav", derived_from=[], engine=entry["engine"],
                            sample_rate=rate, n_frames=len(audio))
        if entry["sha256"] != clip["sha256"]:
            raise ValueError(f"Recording changed for {alias}")
        doc = cube_document(audio, rate, duration_s=len(audio) / rate, engine=entry["engine"],
                            derived_from=[clip["uid"]], source_sha256=clip["sha256"])
        doc["title"] = alias + " · casting sample"
        doc["wavUrl"] = entry["url"]
        data = json.dumps(doc, allow_nan=False, separators=(",", ":")).encode()
        wav.with_suffix(".cube.json").write_bytes(data)
        print(alias, len(doc["layers"]), doc["n_points_source"], doc["cube_covers_s"])


if __name__ == "__main__":
    main()
