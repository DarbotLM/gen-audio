import os, sys, types, json, re
os.environ["HF_HUB_OFFLINE"] = "1"
sys.modules.setdefault("av", types.ModuleType("av"))
import soundfile as sf, numpy as np
from scipy.signal import resample_poly
from faster_whisper import WhisperModel
asr = WhisperModel("tiny.en", device="cpu", compute_type="int8", local_files_only=True)
out = r"Q:\gen-audio\artifacts\proof-20261207-whblh-r2"
def toks(s): return re.sub(r"[^a-z0-9' ]+", " ", s.lower().replace("-", " ")).split()
def wer(r, h):
    d = list(range(len(h)+1))
    for i in range(1, len(r)+1):
        prev, d[0] = d[0], i
        for j in range(1, len(h)+1):
            cur = d[j]; d[j] = min(d[j]+1, d[j-1]+1, prev + (r[i-1] != h[j-1])); prev = cur
    return d[len(h)] / max(1, len(r))
refs = {"smoke_v5_post_kokoro_upgrade.wav": "The second act was a triumph of scenery over meaning. I adored the curtains. The curtains deserved a bow.",
        "smoke_cli_post_kokoro_upgrade.wav": "Smoke test after the kokoro fork upgrade. Misaki phonemes feed the Kokoro pipeline."}
for f, ref in refs.items():
    p = os.path.join(out, f)
    if not os.path.exists(p): print(f, "MISSING"); continue
    d, sr = sf.read(p, dtype="float32")
    segs, _ = asr.transcribe(resample_poly(d, 2, 3).astype(np.float32), beam_size=5, language="en")
    hyp = " ".join(s.text.strip() for s in segs)
    print(f, "dur", round(len(d)/sr, 3), "sr", sr, "WER_raw", round(wer(toks(ref), toks(hyp)), 4), "|", hyp)
