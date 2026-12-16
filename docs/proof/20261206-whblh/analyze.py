"""Hash, measure, ASR (faster-whisper tiny.en, local cache only), WER, MFCC distinctness proxy -> manifest.json"""
import os, sys, json, glob, hashlib, re, datetime, itertools
os.environ["HF_HUB_OFFLINE"] = "1"
import numpy as np, soundfile as sf, librosa
from faster_whisper import WhisperModel
spec = json.load(open(sys.argv[1], encoding="utf-8")); out = spec["out_dir"]
extra = json.load(open(os.path.join(out, "_fresh_clip.json"), encoding="utf-8-sig"))
tl = json.load(open(os.path.join(out, "_torch_log.json"), encoding="utf-8-sig"))
ol = json.load(open(os.path.join(out, "_onnx_log.json"), encoding="utf-8-sig"))
g2p = {i["id"]: i for i in tl["items"]}
def norm(s):
    s = s.lower().replace("-", " ")
    return re.sub(r"[^a-z0-9' ]+", " ", s).split()
def wer(ref, hyp):
    r, h = norm(ref), norm(hyp); d = list(range(len(h)+1))
    for i in range(1, len(r)+1):
        prev, d[0] = d[0], i
        for j in range(1, len(h)+1):
            cur = d[j]; d[j] = min(d[j]+1, d[j-1]+1, prev + (r[i-1] != h[j-1])); prev = cur
    return d[len(h)] / max(1, len(r))
asr = WhisperModel("tiny.en", device="cpu", compute_type="int8", local_files_only=True)
items = [dict(v) for v in spec["voices"]] + [extra]
feats = {}
for it in items:
    p = os.path.join(out, it["id"] + ".wav")
    data, sr = sf.read(p, dtype="float32")
    segs, _ = asr.transcribe(p, beam_size=5, language="en")
    hyp = " ".join(s.text.strip() for s in segs)
    st = os.stat(p)
    it.update({"file": p, "sha256": hashlib.sha256(open(p, "rb").read()).hexdigest(), "bytes": st.st_size,
               "mtime_local": datetime.datetime.fromtimestamp(st.st_mtime).isoformat(timespec="seconds"),
               "sample_rate": sr, "duration_s": round(len(data)/sr, 3), "peak": round(float(np.max(np.abs(data))), 4),
               "asr_engine": "faster-whisper 1.2.1 tiny.en (Systran, local HF cache, int8 CPU)",
               "asr_transcript": hyp, "wer": round(wer(it["text"], hyp), 4)})
    if it["id"] in g2p: it["g2p"] = g2p[it["id"]]["g2p"]; it["misaki_phonemes"] = g2p[it["id"]]["phonemes"]
    y = librosa.resample(data, orig_sr=sr, target_sr=16000)
    m = librosa.feature.mfcc(y=y, sr=16000, n_mfcc=20)[1:]
    feats[it["id"]] = np.concatenate([m.mean(1), m.std(1)])
    print(it["id"], it["sha256"][:12], it["duration_s"], "WER", it["wer"], "|", hyp, flush=True)
ids = [v["id"] for v in spec["voices"]]
pairs = {}
for a, b in itertools.combinations(ids, 2):
    x, y = feats[a], feats[b]; pairs[f"{a}|{b}"] = round(1 - float(x @ y / (np.linalg.norm(x) * np.linalg.norm(y))), 4)
hashes = [i["sha256"] for i in items]
manifest = {"node": "CPC-dayou-WHBLH (workshop-hub)", "created_local": datetime.datetime.now().isoformat(timespec="seconds"),
  "timezone": "America/Los_Angeles", "job": "t35u proof audio",
  "engines_used": {"kokoro_torch": tl["kokoro_file"], "misaki_g2p": tl["misaki_file"], "kokoro_onnx": ol["kokoro_onnx_file"]},
  "weights": {"kokoro_torch_pth": tl["weights"], "kokoro_torch_pth_sha256": tl["weights_sha256"], "kokoro_onnx_model": ol["model"], "voices_bank": ol["voices"]},
  "engines_unavailable": {"vibevoice": "UNVERIFIED - vibevoice package not installed in Q:\\gen-audio\\.venv; GEN_AUDIO_VIBEVOICE_MODEL unset; no VibeVoice TTS or ASR checkpoint on C:/Q:; no CUDA. Not rendered, no fallback.",
                          "personaplex": "UNVERIFIED - no runtime (moshi/personaplex modules absent); nvidia/personaplex-7b-v1 weights are gated (license acceptance required) and not on disk; voices\\personaplex\\*.json are metadata only. Not rendered, no fallback."},
  "all_hashes_distinct": len(set(hashes)) == len(hashes),
  "speaker_distinctness": {"method": "PROXY ONLY: cosine distance of MFCC(2-20) mean+std vectors at 16 kHz; not a speaker-embedding model (resemblyzer/speechbrain/wespeaker not installed)",
                           "min": min(pairs.values()), "max": max(pairs.values()), "pairs": pairs},
  "items": items}
json.dump(manifest, open(os.path.join(out, "manifest.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print("manifest written; distinct hashes:", manifest["all_hashes_distinct"], "mfcc-dist min/max", manifest["speaker_distinctness"]["min"], manifest["speaker_distinctness"]["max"])
