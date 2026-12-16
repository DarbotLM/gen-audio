"""kokoro-onnx renders from Misaki phonemes (is_phonemes=True). Local model/voices only."""
import os, sys, json, time
import numpy as np, soundfile as sf, kokoro_onnx
from kokoro_onnx import Kokoro
spec = json.load(open(sys.argv[1], encoding="utf-8")); out = spec["out_dir"]
phon = json.load(open(os.path.join(out, "_misaki_phonemes.json"), encoding="utf-8"))
model, voices = r"Q:\gen-audio\models\kokoro-v1.0.onnx", r"Q:\gen-audio\models\voices-v1.0.bin"
k = Kokoro(model, voices); bank = np.load(voices); log = []
print("kokoro_onnx", kokoro_onnx.__file__, flush=True)
for v in spec["voices"]:
    if v["engine"] != "kokoro_onnx": continue
    b = v["blend"]; style = (sum(w * bank[n].astype(np.float32) for n, w in b.items()) / sum(b.values())).astype(np.float32)
    t0 = time.time()
    audio, sr = k.create(phon[v["id"]], voice=style, speed=v["speed"], lang=v["lang"], is_phonemes=True)
    path = os.path.join(out, v["id"] + ".wav"); sf.write(path, audio, sr, subtype="PCM_16")
    log.append({"id": v["id"], "sr": sr, "render_s": round(time.time()-t0, 2)}); print("rendered", path, sr, len(audio), flush=True)
json.dump({"kokoro_onnx_file": kokoro_onnx.__file__, "model": model, "voices": voices, "items": log},
          open(os.path.join(out, "_onnx_log.json"), "w", encoding="utf-8"), indent=1)
