"""CPU streaming RNN-T decoder for the Microsoft generic CPU v3 ONNX bundle."""

import json

import numpy as np

# Nemotron 3.5 asr.rnnt.prompt_dictionary maps en-US to 0, sv-SE to 24.
# The vocabulary token index is a separate namespace from encoder prompts.
EN_US_PROMPT = 0


def features(audio):
    # Centered 25 ms Hann frames, Slaney-normalized triangular mel filters.
    samples = np.append(audio[:1], audio[1:] - 0.97 * audio[:-1])
    frames = np.lib.stride_tricks.sliding_window_view(
        np.pad(samples, 256, mode="reflect"), 512
    )[::160]
    power = abs(np.fft.rfft(frames * np.pad(np.hanning(400), 56))) ** 2
    step = np.log(6.4) / 27
    mel = np.linspace(0, 15 + np.log(8) / step, 130)
    edges = np.where(mel < 15, mel * 200 / 3, 1000 * np.exp((mel - 15) * step))
    slopes = np.fft.rfftfreq(512, 1 / 16000) - edges[:, None]
    widths = np.diff(edges)[:, None]
    filters = np.maximum(
        0, np.minimum(slopes[:-2] / widths[:-1], -slopes[2:] / widths[1:])
    )
    filters *= 2 / (widths[1:] + widths[:-1])
    return np.log(power @ filters.T + 1e-10).astype(np.float32)


def recognize(folder, session, audio):
    config = json.loads((folder / "genai_config.json").read_text())["model"]
    if config["type"] != "nemotron_speech" or config["chunk_samples"] != 8960:
        raise ValueError("Expected the 560 ms Nemotron streaming model")
    vocab = (folder / "vocab.txt").read_text(encoding="utf8").splitlines()
    encoder, decoder, joint = (
        session(folder / (n + ".onnx")) for n in ("encoder", "decoder", "joint")
    )
    channel = np.zeros((1, 24, 56, 1024), np.float32)
    time = np.zeros((1, 24, 1024, 8), np.float32)
    length = np.zeros(1, np.int64)
    h = c = np.zeros((2, 1, 640), np.float32)

    def predict(token):
        state, hn, cn = decoder.run(
            None, {"targets": np.array([[token]], np.int64), "h_in": h, "c_in": c}
        )
        return state.transpose(0, 2, 1), hn, cn

    blank = config["blank_id"]
    pred, h, c = predict(blank)
    tokens = []
    # Offline cuts may start at the first voiced sample. Supply the model's
    # configured VAD pre-roll, then flush delayed tokens with silent PCM.
    # Zero log-mel bins would represent unit energy instead of silence.
    step = config["chunk_samples"]
    prefix = config["vad"]["prefix_padding_ms"] * config["sample_rate"] // 1000
    tail = (-(prefix + len(audio))) % step + step
    mel = features(np.pad(audio, (prefix, tail)))[:-1]
    chunks = np.pad(mel, ((9, 56), (0, 0)))
    for start in range(0, len(mel), 56):
        values, sizes, channel, time, length = encoder.run(
            None,
            {
                "audio_signal": chunks[None, start : start + 65],
                "length": np.array([min(len(mel) - start, 56) + 9], np.int64),
                "cache_last_channel": channel,
                "cache_last_time": time,
                "cache_last_channel_len": length,
                "lang_id": np.array([EN_US_PROMPT], np.int64),
            },
        )
        for frame in values[0, : int(sizes[0])]:
            for _ in range(config["max_symbols_per_step"]):
                (logits,) = joint.run(
                    None, {"encoder_output": frame[None, None], "decoder_output": pred}
                )
                token = int(logits.argmax())
                if token == blank:
                    break
                tokens.append(vocab[token])
                pred, h, c = predict(token)
    return "".join(t for t in tokens if not t.startswith("<")).replace("▁", " ").strip()
