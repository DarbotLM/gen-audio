import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from gen_audio.legacy_adapters import _child_env, _missing_pocket
from gen_audio.model_workers.contracts import WorkerError
from gen_audio.model_workers.execution import Execution, resolve
from gen_audio.model_workers.preflight import read_json, safetensors_header


class ModelWorkerPreflightTests(unittest.TestCase):
    def test_safetensors_header_verifies_tensor_extents(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "model.safetensors")
            for case, offsets in (
                ("adjacent", ([0, 4], [4, 8])),
                ("gap", ([4, 8],)),
                ("overlap", ([0, 4], [0, 4])),
            ):
                with self.subTest(case=case):
                    header = json.dumps({
                        f"weight{i}": {"dtype": "F32", "shape": [1], "data_offsets": bounds}
                        for i, bounds in enumerate(offsets)
                    }).encode()
                    path.write_bytes(struct.pack("<Q", len(header)) + header + bytes(8))
                    if case != "adjacent":
                        with self.assertRaisesRegex(WorkerError, "Overlapping or sparse"):
                            safetensors_header(path)
                        continue
                    report = safetensors_header(path)
                    self.assertEqual(report["tensor_count"], 2)
                    self.assertEqual(report["fp32_bytes"], 8)
                    self.assertEqual(report["tensors"]["weight0"]["shape"], [1])

    def test_runtime_json_rejects_duplicate_keys(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "config.json")
            path.write_text('{"model_type":"vibevoice","model_type":"other"}')
            with self.assertRaises(WorkerError):
                read_json(path)

    def test_pocket_runtime_environment_is_local_and_secret_free(self):
        with mock.patch.dict(
            os.environ,
            {
                "GITHUB_TOKEN": "secret",
                "GEN_AUDIO_MCP_TOKEN": "secret",
                "UNCHANGED": "value",
            },
            clear=True,
        ):
            child = _child_env()
            self.assertNotIn("GITHUB_TOKEN", child)
            self.assertNotIn("GEN_AUDIO_MCP_TOKEN", child)
            self.assertEqual(child["UNCHANGED"], "value")
            self.assertEqual(child["HF_HUB_OFFLINE"], "1")

    def test_cpu_worker_rejects_fused_only_attention(self):
        with self.assertRaises(WorkerError):
            resolve(Execution(backend="cpu", device="cpu", attention="efficient"))

    def test_pocket_probe_names_only_configured_local_inputs(self):
        with tempfile.TemporaryDirectory() as directory:
            model_dir = Path(directory)
            (model_dir / "model.safetensors").write_bytes(b"x")
            (model_dir / "tokenizer.json").write_text("{}")
            with mock.patch.dict(
                os.environ,
                {
                    "GEN_AUDIO_POCKET_PYTHON": sys.executable,
                    "GEN_AUDIO_POCKET_MODEL_DIR": str(model_dir),
                },
                clear=True,
            ):
                self.assertEqual(_missing_pocket(), [])

    def test_pocket_worker_refuses_missing_weights_before_import(self):
        worker = Path(__file__).parents[1] / "src" / "gen_audio" / "pocket_worker.py"
        with tempfile.TemporaryDirectory() as directory:
            ran = subprocess.run(
                [sys.executable, str(worker)],
                input=json.dumps({"model_dir": directory, "output": "out.wav", "turns": [{}]}),
                capture_output=True,
                text=True,
                check=False,
            )
            receipt = json.loads(ran.stdout)
            self.assertNotEqual(ran.returncode, 0)
            self.assertEqual(receipt["error"], "missing_weights")


if __name__ == "__main__":
    unittest.main()
