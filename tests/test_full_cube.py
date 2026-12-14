import base64
import hashlib
import io
import json
import tempfile
import unittest
import zlib
from contextlib import redirect_stderr
from pathlib import Path

import numpy as np
import soundfile as sf

from gen_audio.cli.synth import main
from gen_audio.full_cube import decimate, full_cube
from gen_audio.voice_design import PERFORMANCE_NAMES, _sample_filename, _verify_performances


class FullGridTests(unittest.TestCase):
    def test_partial_blocks_keep_last_frequency_and_time(self):
        edge = np.zeros((5, 7), dtype=float)
        edge[-1, -1] = 1
        volume = np.zeros_like(edge)
        volume[0, -1] = 1
        layers, sf, st = decimate({"signal": edge, "pitch": edge, "volume": volume}, 3, 3)
        self.assertEqual((sf, st), (2, 3))
        self.assertEqual(layers["signal"][-1, -1], 1)
        self.assertEqual(layers["pitch"][-1, -1], 1)
        self.assertEqual(layers["volume"][0, -1], 1)
        self.assertEqual(layers["volume"][1:].sum(), 0)

    def test_grid_round_trip_and_coverage(self):
        t = np.arange(107123) / 24000
        samples = .2 * np.sin(2 * np.pi * 210 * t)
        doc, cloud = full_cube(samples, 24000, stem="test", engine="test",
                               source_sha256=hashlib.sha256(samples.tobytes()).hexdigest())
        self.assertEqual(doc["duration_s"], doc["cube_covers_s"])
        self.assertEqual(doc["n_points_source"], len(cloud[0]))
        grid = doc["full_grid"]
        raw = zlib.decompress(base64.b64decode(grid["data"]))
        self.assertEqual(grid["sha256"], hashlib.sha256(raw).hexdigest())
        self.assertEqual(grid["shape"], [8, *doc["cube_shape_f_t"]])
        decoded = np.frombuffer(raw, dtype="<f4").reshape(grid["shape"])
        self.assertTrue(np.isfinite(decoded).all())

        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory).resolve() / "alice"
            folder.mkdir()
            plan = "a" * 64
            performances = {}
            for number, delivery in enumerate(sorted(PERFORMANCE_NAMES)):
                wav = folder / _sample_filename(plan, delivery)
                sf.write(wav, .2 * np.sin(2 * np.pi * (200 + number * 20) * t[:48000]), 24000)
                performances[delivery] = {
                    "delivery": delivery, "duration": 2, "voice": "designed-alice",
                    "kind": "synthesized", "engine": "qwen_voice_design",
                    "url": f"/library/voice-samples/designed-actors/alice/{wav.name}",
                    "bytes": wav.stat().st_size, "sha256": hashlib.sha256(wav.read_bytes()).hexdigest(),
                }
            _verify_performances(folder, plan, performances, set())
            self.assertEqual(len(performances), 8)
            for sample in performances.values():
                payload = (folder / sample["cube"]["name"]).read_bytes()
                self.assertEqual(hashlib.sha256(payload).hexdigest(), sample["cube"]["sha256"])
                cube = json.loads(payload)
                self.assertEqual(cube["source_sha256"], sample["sha256"])
                self.assertEqual(cube["cube_covers_s"], sample["duration"])
                self.assertEqual(cube["full_grid"]["shape"][0], 8)
            damaged = folder / performances["Studio neutral"]["cube"]["name"]
            damaged.write_bytes(b"invalid")
            _verify_performances(folder, plan, performances, set())
            self.assertEqual(json.loads(damaged.read_bytes())["full_grid"]["shape"][0], 8)
            wav.write_bytes(b"invalid")
            with self.assertRaisesRegex(ValueError, "integrity"):
                _verify_performances(folder, plan, performances, set())
            with redirect_stderr(io.StringIO()) as error:
                args = ["--actor-performances", "--model", directory, "-o", directory]
                self.assertEqual(main([*args, "--actor-tracks"]), 1)
                self.assertIn("without synthesis overrides", error.getvalue())
                (folder.parent / "download.json").write_text("{}", encoding="utf-8")
                self.assertEqual(main(args), 1)
                self.assertIn("model identity", error.getvalue())
