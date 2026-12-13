import base64
import hashlib
import unittest
import zlib

import numpy as np

from gen_audio.full_cube import decimate, full_cube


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
