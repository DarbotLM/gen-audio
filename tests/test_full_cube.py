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

from gen_audio.cli.synth import build_parser, main
from gen_audio.full_cube import decimate, full_cube
from gen_audio.media_presets import catalog, resolve
from gen_audio.voice_design import PERFORMANCE_NAMES, _sample_filename, _verify_performances


class BenchmarkTests(unittest.TestCase):
    def test_spectrum_uses_the_same_frequency_grid_across_rates(self):
        from gen_audio.studio_benchmark import spectrum

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "tone.wav"
            for rate in (22050, 24000, 48000):
                sf.write(path, 0.3 * np.sin(2*np.pi*6000*np.arange(rate)/rate), rate)
                result = spectrum(path)
                self.assertAlmostEqual(result["bw95"], 6000, delta=50)
                self.assertGreater(result["high"], 99.0)
                self.assertEqual(len(base64.b64decode(result["bins"])), 101*213)

    def test_report_fails_closed_on_wrong_profile_or_audio(self):
        from gen_audio.studio_benchmark import digest, measurements

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            profile = root/"voice.json"
            profile.write_text('{"engines":{"kokoro":"am_michael"}}')
            wav = root/"kokoro.wav"
            wav.write_bytes(b"changed")
            record = {"elapsed":1, "exit":0, "engine":"kokoro", "profileSha256":digest(profile),
                      "result":{"engine":"kokoro", "sha256":"mismatch"}}
            (root/"measurements.jsonl").write_text(json.dumps(record))
            with self.assertRaisesRegex(ValueError, "Audio digest"):
                measurements(root)
            profile.write_text("{}")
            with self.assertRaisesRegex(ValueError, "profile mismatch"):
                measurements(root)


class MediaPresetTests(unittest.TestCase):
    def test_desktop_and_synthesis_share_duration_catalog(self):
        data = catalog()
        desktop = Path(__file__).resolve().parents[1] / "apps/desktop/src/media-presets.json"
        self.assertEqual(json.loads(desktop.read_text(encoding="utf-8")), data)
        self.assertEqual([p["seconds"] for p in data["durationPresets"]],
                         [5, 15, 30, 60, 120, 180, 300, 600, 900, 1800, 2700, 3600, 5400, 7200])

    def test_portrait_and_fractional_rate_are_exact(self):
        plan = resolve("120m", "29.97", "portrait-1080p")
        self.assertEqual(plan["duration"]["seconds"], 7200)
        self.assertEqual((plan["frameRate"]["numerator"], plan["frameRate"]["denominator"]), (30000, 1001))
        self.assertEqual((plan["resolution"]["width"], plan["resolution"]["height"]), (1080, 1920))

    def test_unknown_presets_are_rejected(self):
        for duration, rate in [("7m", "30"), ("5s", "29")]:
            with self.subTest(duration=duration, rate=rate), self.assertRaises(ValueError):
                resolve(duration, rate)

    def test_duration_target_is_independent_of_playback_speed(self):
        parser = build_parser()
        script = ["script.txt", "--cast-map", "cast.json", "-o", "out.wav"]
        args = parser.parse_args([*script, "--duration-preset", "5s"])
        self.assertEqual(args.duration_preset, "5s")
        self.assertEqual(args.speed, parser.parse_args(script).speed)
        self.assertFalse(hasattr(args, "time_stretch"))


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
