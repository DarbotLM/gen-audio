import hashlib
import json
import os
import struct
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

import numpy as np
import soundfile as sf

from gen_audio.asr_wer import AsrError, transcribe, word_error_rate
from gen_audio.compare import score_files, score_wav
from gen_audio.audio_io import read_wav, write_wav
from gen_audio.audio_metadata import agent_metadata, read_artist, tag_wav
from gen_audio.cli.improve import main
from gen_audio.model_workers.contracts import Request
from gen_audio.model_workers.runtime import publish


class AudioMetadataTests(unittest.TestCase):
    def test_compare_uses_configured_nemotron_and_never_retries_whisper(self):
        path = Path(self.enterContext(TemporaryDirectory())) / "sample.wav"
        write_wav(path, np.sin(np.arange(24000) * 0.05).astype(np.float32) * 0.1, 24000)
        with mock.patch.dict(os.environ, {"GEN_AUDIO_NEMOTRON_ASR_MODEL": "nemotron-3.5"}, clear=True), \
                mock.patch("gen_audio.compare.load_local_whisper") as whisper, \
                mock.patch("gen_audio.asr_wer.run_nemotron", return_value="ready") as decode:
            row, = score_files([("external", path)], reference="ready")
            self.assertEqual(row["engine_source"], "caller_supplied")
            self.assertEqual(row["asr_score"]["recognizer"], {"package": "nemo-speech", "model": "nemotron-3.5"})
            self.assertEqual(row["asr_score"]["wer_raw"], 0.0)
            self.assertNotIn("whisper_scores", row)
            decode.side_effect = AsrError("unavailable")
            with self.assertRaisesRegex(AsrError, "unavailable"):
                score_files([("external", path)], reference="ready")
            whisper.assert_not_called()

    def test_conflicting_and_unconfigured_asr_fail_before_inference(self):
        path = Path(self.enterContext(TemporaryDirectory())) / "sample.wav"
        path.touch()
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaisesRegex(AsrError, "GEN_AUDIO_NEMOTRON_ASR_MODEL"):
                transcribe(path)
            os.environ.update(GEN_AUDIO_NEMOTRON_ASR_MODEL="nemotron-3.5", GEN_AUDIO_VIBEVOICE_ASR_MODEL="other")
            with self.assertRaisesRegex(AsrError, "Conflicting"):
                transcribe(path)

    def test_personaplex_label_must_match_synthesis_receipt_and_audio(self):
        path = Path(self.enterContext(TemporaryDirectory())) / "sample.wav"
        write_wav(path, np.sin(np.arange(24000) * 0.05).astype(np.float32) * 0.1, 24000)
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        manifest = path.with_suffix(".synth.json")
        manifest.write_text(json.dumps({"engine": "pocket_tts", "sha256": digest}))
        with self.assertRaisesRegex(ValueError, "Engine label"):
            score_wav("personaplex", path)
        manifest.write_text(json.dumps({"engine": "personaplex", "sha256": "0" * 64}))
        with self.assertRaisesRegex(ValueError, "digest"):
            score_wav("personaplex", path)
        manifest.write_text(json.dumps({"engine": "personaplex", "sha256": digest}))
        self.assertEqual(score_wav("personaplex", path)["engine_source"], "matching_synthesis_receipt")

    def test_spoken_form_wer_normalizes_clocks_years_and_ordinals(self):
        reference = "Meet at 3:05 p.m. on November 2nd, 2025."
        hypothesis = "Meet at three oh five p m on November second twenty twenty-five."
        self.assertEqual(word_error_rate(reference, hypothesis, spoken_forms=True), 0.0)

    def test_tags_preserve_exact_pcm_and_replace_artist_without_growth(self):
        path = Path(self.enterContext(TemporaryDirectory())) / "sample.wav"
        samples = np.sin(np.arange(2400) * 0.05).astype(np.float32) * 0.1
        write_wav(path, samples, 24000)
        before, rate = read_wav(path)
        metadata = tag_wav(path, ["Alice", "Frank", "Alice"])
        self.assertEqual(metadata, {
            "artist": "Alice; Frank",
            "artists": ["Alice", "Frank"],
            "agentNames": ["Alice", "Frank"],
        })
        self.assertEqual(read_artist(path), "Alice; Frank")
        after, after_rate = read_wav(path)
        self.assertEqual(after_rate, rate)
        np.testing.assert_array_equal(after, before)
        tag_wav(path, ["José"])
        size = path.stat().st_size
        tag_wav(path, ["José"])
        self.assertEqual(path.stat().st_size, size)
        self.assertEqual(read_artist(path), "José")

        tagged = path.read_bytes()
        with mock.patch.dict(os.environ, {"GEN_AUDIO_NEMOTRON_ASR_MODEL": "nemotron-3.5-asr-streaming-0.6b.gguf"},
                             clear=True), mock.patch("gen_audio.asr_wer.run_nemotron", return_value="roof") as decode:
            self.assertEqual(transcribe(path), "roof")
            probe = decode.call_args.args[0]
            self.assertNotEqual(probe, path)
            self.assertFalse(probe.exists())
            self.assertEqual(path.read_bytes(), tagged)
            write_wav(path, np.pad(samples, (0, 12000)), rate)
            transcribe(path)
            self.assertEqual(decode.call_args.args[0], path)

    def test_bad_artist_names_are_rejected(self):
        for names in [[""], ["Alice\nOther"], [" Alice"], ["x" * 129], ["Agent"] * 9]:
            with self.subTest(names=names), self.assertRaises(ValueError):
                agent_metadata(names)

    def test_model_worker_publishes_artist_before_hashing(self):
        tmp_path = Path(self.enterContext(TemporaryDirectory()))
        output = tmp_path / "voice.wav"
        request = Request(engine="vibevoice", model_dir=tmp_path, output=output, agent_names=("Alice", "Frank"))
        receipt = publish(request, np.sin(np.arange(2400) * 0.05).astype(np.float32) * 0.1, {})
        manifest = json.loads(output.with_suffix(".synth.json").read_text(encoding="utf-8"))
        self.assertEqual(read_artist(output), "Alice; Frank")
        self.assertEqual(receipt["sha256"], hashlib.sha256(output.read_bytes()).hexdigest())
        self.assertEqual(manifest["metadata"], receipt["metadata"])
        improved = tmp_path / "improved.wav"
        self.assertEqual(main([str(output), "-o", str(improved)]), 0)
        self.assertEqual(read_artist(improved), "Alice; Frank")

    def test_truncated_chunks_are_rejected_without_modifying_the_input(self):
        path = Path(self.enterContext(TemporaryDirectory())) / "broken.wav"
        raw = b"RIFF" + struct.pack("<I", 14) + b"WAVE" + b"LIST" + struct.pack("<I", 100) + b"xx"
        path.write_bytes(raw)
        with self.assertRaises(ValueError):
            tag_wav(path, ["Alice"])
        self.assertEqual(path.read_bytes(), raw)

    def test_rf64_input_remains_supported_by_the_publish_chain(self):
        tmp_path = Path(self.enterContext(TemporaryDirectory()))
        source, output = tmp_path / "source.wav", tmp_path / "published.wav"
        sf.write(source, np.sin(np.arange(2400) * 0.05) * 0.1, 24000, format="RF64", subtype="PCM_16")
        self.assertEqual(source.read_bytes()[:4], b"RF64")
        self.assertIsNone(read_artist(source))
        self.assertEqual(main([str(source), "-o", str(output)]), 0)
        self.assertGreater(read_wav(output)[0].size, 0)
