import hashlib
import json
import io
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

import numpy as np
import soundfile as sf

from gen_audio.audio_metadata import read_artist
from gen_audio import cluster
from gen_audio.cli import generate, synth
from gen_audio.pipeline import AsrError, VideoError
from gen_audio.legacy_adapters import EngineRefusal, _child_env, _missing_pocket, _synth_vibevoice
from gen_audio.model_workers.contracts import WorkerError
from gen_audio.model_workers.execution import Execution, resolve
from gen_audio.model_workers.preflight import read_json, safetensors_header


class ModelWorkerPreflightTests(unittest.TestCase):
    def test_studio_english_prompt_matches_nemotron_dictionary(self):
        from gen_audio.studio_nemotron import EN_US_PROMPT
        from gen_audio.studio_voice import STREAMING

        self.assertEqual(EN_US_PROMPT, 0)
        if STREAMING.is_file():
            with STREAMING.open("rb") as stream:
                header = stream.read(8192)
            self.assertIn(b"asr.rnnt.prompt_dictionary", header)
            self.assertIn(f"en-US:{EN_US_PROMPT}".encode(), header)

    def test_studio_route_and_worker_identity(self):
        from gen_audio import studio_voice as studio

        with mock.patch.object(studio, "missing", return_value=[]):
            tools = studio.execute({"engine": "catalog"})["tools"]
        routes = {tool["id"]: tool["action"] for tool in tools}
        self.assertEqual(routes["livekit"], "speak")
        self.assertEqual(routes["bitnet"], "transcribe")
        self.assertEqual(routes["copilot"], "transcribe")
        self.assertEqual(routes["nemotron-3-diarization"], "speakers")
        self.assertFalse(any("pocket" in key for key in routes))
        with self.assertRaisesRegex(ValueError, "Unknown voice"):
            studio.execute({"engine": "not-an-engine"})
        with mock.patch.object(Path, "is_file", return_value=True), mock.patch.object(
            subprocess, "run", return_value=subprocess.CompletedProcess([], 0, '{"engine":"other"}', "")
        ), self.assertRaisesRegex(RuntimeError, "identity mismatch"):
            studio.execute({"engine":"livekit","text":"Ready."})

    def test_studio_rejects_mislabeled_checkpoints(self):
        from gen_audio import studio_voice as studio

        with mock.patch.object(Path, "read_text", return_value='{"decoder_config":{"hidden_size":1536}}'):
            studio.check_model("vibevoice-1.5b")
            with self.assertRaisesRegex(ValueError, "checkpoint size"):
                studio.check_model("vibevoice-7b")
        with mock.patch.object(Path, "read_text", return_value='{"tts_model_type":"custom_voice","tts_model_size":"0b6"}'):
            studio.check_model("qwen-custom")
            with self.assertRaisesRegex(ValueError, "checkpoint size"):
                studio.check_model("qwen-voice-design")

    def test_studio_verifies_full_vibevoice_manifest_with_compact_cli_receipt(self):
        from gen_audio import studio_voice as studio

        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "voice.wav"
            sf.write(output, np.ones(2400, dtype=np.float32) * 0.1, 24000)
            summary = {
                "engine": "vibevoice",
                "synthesizedSpeech": True,
                "sha256": hashlib.sha256(output.read_bytes()).hexdigest(),
            }
            record = {**summary, "provenance": {"model_dir": str(studio.VV7)}}
            output.with_suffix(".synth.json").write_text(json.dumps(record), encoding="utf-8")
            studio.verify_vibevoice_receipt("vibevoice-7b", output, summary)
            with self.assertRaisesRegex(ValueError, "wrong model"):
                studio.verify_vibevoice_receipt("vibevoice-1.5b", output, summary)
            output.write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "digest"):
                studio.verify_vibevoice_receipt("vibevoice-7b", output, summary)

    @staticmethod
    def cluster_node(name, **changes):
        value = {
            "ok": True,
            "node_id": name,
            "weight": 1.0,
            "ram_free_bytes": 48 * 1024**3,
            "cpu_cores": 24,
            "gpu": [{"name": "test GPU", "total_mib": 10_240, "free_mib": 9_000}],
            "model_paths": {"vibevoice_exists": True, "personaplex_exists": True},
            "workers": {
                "vibevoice": {"loaded": False},
                "personaplex": {"loaded": False},
            },
        }
        value.update(changes)
        return value

    def test_cluster_prefers_residency_and_engine_specific_weight(self):
        report = {
            "nodes": [
                self.cluster_node("weighted", weight=1.2),
                self.cluster_node(
                    "resident",
                    weight=1.0,
                    workers={
                        "vibevoice": {"loaded": True},
                        "personaplex": {"loaded": False},
                    },
                ),
            ]
        }
        self.assertEqual(cluster.select_node(report, "vibevoice")["node_id"], "resident")
        report["nodes"][1]["workers"]["vibevoice"]["loaded"] = False
        self.assertEqual(cluster.select_node(report, "vibevoice")["node_id"], "weighted")

        report = {
            "nodes": [
                self.cluster_node(
                    "generic",
                    weight=1.5,
                    engine_weights={"vibevoice": 1.0, "personaplex": 1.5},
                ),
                self.cluster_node(
                    "vibe",
                    weight=0.8,
                    engine_weights={"vibevoice": 1.8, "personaplex": 0.8},
                ),
            ]
        }
        self.assertEqual(cluster.select_node(report, "vibevoice")["node_id"], "vibe")
        self.assertEqual(cluster.select_node(report, "personaplex")["node_id"], "generic")

    def test_cluster_rejects_missing_model_and_unscoped_remote_paths(self):
        with self.assertRaisesRegex(RuntimeError, "no cluster node"):
            cluster.select_node(
                {"nodes": [
                    self.cluster_node("missing", model_paths={"vibevoice_exists": False}),
                    self.cluster_node("small", ram_free_bytes=25 * 1024**3),
                ]},
                "vibevoice",
            )
        self.assertTrue(
            cluster._remote_path(r"D:\out", "generated/speech.wav").endswith(
                r"out\generated\speech.wav"
            )
        )
        for unsafe in ("../secret.wav", r"..\secret.wav", r"C:\secret.wav"):
            with self.subTest(path=unsafe), self.assertRaisesRegex(ValueError, "relative"):
                cluster._remote_path(r"D:\out", unsafe)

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

        settings = {
            "GEN_AUDIO_WORKER_ROOT": "deleted-checkout",
            "PYTHONPATH": "unrelated-site",
            "GEN_AUDIO_MCP_TOKEN": "private",
            "OTHER_SECRET": "private",
            "GEN_AUDIO_MODEL_DIR": "models",
            "GEN_AUDIO_POCKET_PYTHON": "pocket-python",
            "GEN_AUDIO_NEMO_SPEECH": "nemo-speech",
            "NEMO_SPEECH_MODEL_DIR": "nemo-models",
            "GEN_AUDIO_VIBEVOICE_PYTHON": "vibe-python",
            "GEN_AUDIO_VIBEVOICE_MODEL_DIR": "vibe-models",
            "GEN_AUDIO_VIBEVOICE_TOKENIZER": "tokenizer",
            "GEN_AUDIO_VIBEVOICE_DTYPE": "bf16",
        }
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(os.environ, settings, clear=True):
            for engine, voice, keys in (
                ("pocket_tts", "alba", {"GEN_AUDIO_POCKET_PYTHON"}),
                ("magpie", "aria", {"GEN_AUDIO_NEMO_SPEECH", "NEMO_SPEECH_MODEL_DIR"}),
                ("vibevoice", "alice", {"GEN_AUDIO_VIBEVOICE_TOKENIZER", "GEN_AUDIO_VIBEVOICE_DTYPE"}),
            ):
                with self.subTest(engine=engine), mock.patch.object(
                    subprocess, "run", side_effect=OSError("stop before inference")
                ) as launch, redirect_stderr(io.StringIO()):
                    output = str(Path(directory, "sample.wav"))
                    self.assertEqual(synth.main(["--engine", engine, "--persona", voice, "--text", "Test", "-o", output]), 1)
                    launch.assert_called_once()
                    request = launch.call_args.kwargs
                    self.assertEqual(request["cwd"], Path(__file__).resolve().parents[1] / "src")
                    env = request["env"]
                    self.assertEqual(settings.keys() & env.keys(), keys | {"GEN_AUDIO_MODEL_DIR"})
                    self.assertEqual(env["HF_HUB_OFFLINE"], "1")
                    self.assertEqual(env["PYTHONNOUSERSITE"], "1")
                    if engine == "vibevoice":
                        self.assertEqual(launch.call_args.args[0][0], "vibe-python")
                        self.assertEqual(Path(json.loads(request["input"])[1]).name, "alice.wav")
                        self.assertEqual(env["GEN_AUDIO_VIBEVOICE_MODEL"], "vibe-models")
                        self.assertEqual(env["GEN_AUDIO_VIBEVOICE_SIZE"], "1.5B")
                        self.assertEqual(env["GEN_AUDIO_VIBEVOICE_DEVICE"], "cpu")
                        self.assertEqual(env["GEN_AUDIO_VIBEVOICE_DTYPE"], "bf16")
                    prompt = Path(directory, "prompt.txt")
                    prompt.write_text("Test", encoding="utf-8")
                    command = ["--prompt-file", str(prompt), "--out-dir", directory, "--engine", engine, "--personas"]
                    with redirect_stdout(io.StringIO()) as reply:
                        self.assertEqual(generate.main(command + [voice]), 0)
                    self.assertIn("stop before inference", json.loads(reply.getvalue())["reason"])
                    self.assertEqual(launch.call_count, 2)
                    self.assertEqual(json.loads(launch.call_args.kwargs["input"])[:3], json.loads(request["input"])[:3])
                    for wrong in ("frank", voice + ",frank"):
                        with redirect_stdout(io.StringIO()) as reply:
                            self.assertEqual(generate.main(command + [wrong]), 0)
                        self.assertFalse(json.loads(reply.getvalue())["synthesizedSpeech"])
                    self.assertEqual(launch.call_count, 2)

        for engine, voice in (("pocket_tts", "alba"), ("magpie", "aria"), ("vibevoice", "alice")):
            with self.subTest(engine=engine), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                prompt = root / "prompt.txt"
                prompt.write_text("Short line.", encoding="utf-8")
                samples = np.pad(0.2 * np.sin(np.arange(12000) * 2 * np.pi * 330 / 24000), 6000)
                sf.write(root / "raw.wav", samples, 24000)
                command = ["--prompt-file", str(prompt), "--out-dir", directory, "--engine", engine, "--personas", voice]
                if engine == "pocket_tts":
                    command += ["--duration-s", "60"]
                with mock.patch.object(synth, "main", return_value=0) as render, redirect_stdout(io.StringIO()) as reply, \
                     mock.patch("gen_audio.pipeline.compare_clip", side_effect=AsrError("offline")), \
                     mock.patch("gen_audio.pipeline.render_clip_mp4", side_effect=VideoError("offline")):
                    self.assertEqual(generate.main(command), 0)
                render.assert_called_once()
                self.assertTrue(render.call_args.kwargs["raw_sample"])
                self.assertTrue(json.loads(reply.getvalue())["ok"], reply.getvalue())
                manifest = json.loads((root / "manifest.json").read_bytes())
                self.assertEqual(manifest["spokenText"], "Short line.")
                self.assertEqual(manifest["duration_s"], 1.0)
                self.assertEqual(manifest["speech_s"], 1.0)
                self.assertIsNone(manifest["durationTarget_s"])
                self.assertIsNone(manifest["durationHonoured"])
                self.assertEqual(manifest["metadata"]["agentNames"], [voice.title()])
                fitted = root / "fitted.wav"
                self.assertEqual(read_artist(fitted), voice.title())
                self.assertEqual(sf.info(fitted).frames, len(samples))
                digest = hashlib.sha256(fitted.read_bytes()).hexdigest()
                self.assertEqual(manifest["assets"]["wav"]["sha256"], digest)
                cube = json.loads((root / "cube.json").read_bytes())
                self.assertEqual(cube["source_sha256"], digest)
                self.assertEqual(cube["full_grid"]["shape"][0], 8)

    def test_cpu_worker_rejects_fused_only_attention(self):
        with self.assertRaises(WorkerError):
            resolve(Execution(backend="cpu", device="cpu", attention="efficient"))
        memory = mock.Mock()
        memory.virtual_memory.return_value.available = 1
        decoder = {"hidden_size": 1536, "num_hidden_layers": 28}
        assets = {"architecture_fp32_bytes": 1024, "config": {"decoder_config": decoder}}
        with mock.patch.dict(os.environ, {
            "GEN_AUDIO_VIBEVOICE_SIZE": "1.5B", "GEN_AUDIO_VIBEVOICE_DEVICE": "cpu",
        }, clear=True), mock.patch.dict(sys.modules, {"psutil": memory}), mock.patch(
            "gen_audio.model_workers.preflight._vibevoice_assets", return_value=(assets, [])
        ):
            with self.assertRaisesRegex(EngineRefusal, "GiB free"):
                _synth_vibevoice([], None, Path("unused.wav"))
            decoder.update(hidden_size=3584, num_hidden_layers=28)
            with self.assertRaisesRegex(EngineRefusal, "Expected a VibeVoice 1.5B"):
                _synth_vibevoice([], None, Path("unused.wav"))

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
