"""Score clip sets with faster-whisper tiny.en and small.en (local HF cache only).
Normalization rules are identical to round 3 and are written into the manifest."""
import os, sys, types, json, hashlib, re, datetime, itertools, subprocess
os.environ["HF_HUB_OFFLINE"] = "1"
sys.modules.setdefault("av", types.ModuleType("av"))
import numpy as np, soundfile as sf
from scipy.signal import resample_poly
from scipy.fft import dct
from num2words import num2words
from faster_whisper import WhisperModel
import faster_whisper

spec = json.load(open(sys.argv[1], encoding="utf-8"))
out = spec["out_dir"]
set_name = sys.argv[2]  # 'r3' or 'r4'
out_json = sys.argv[3]

def toks(s):
    s = s.lower().replace("-", " ")
    return re.sub(r"[^a-z0-9' ]+", " ", s).split()

def spell(s):
    s = re.sub(r"\b(\d{1,2}):(\d{2})\b", lambda m: num2words(int(m.group(1))) + " " + (("oh " + num2words(int(m.group(2)))) if int(m.group(2)) < 10 and m.group(2) != "00" else ("" if m.group(2) == "00" else num2words(int(m.group(2))))), s)
    s = re.sub(r"\b(1[0-9]{3}|20[0-9]{2})\b", lambda m: num2words(int(m.group(1)), to="year"), s)
    s = re.sub(r"\b(\d+)(st|nd|rd|th)\b", lambda m: num2words(int(m.group(1)), to="ordinal"), s)
    s = re.sub(r"\b\d+\b", lambda m: num2words(int(m.group(0))), s)
    s = re.sub(r"\b([ap])\.\s?m\.?(?=\W|$)", lambda m: m.group(1) + " m", s, flags=re.I)
    return s.replace(",", " ").replace("-", " ")

def wer(r, h):
    d = list(range(len(h)+1))
    for i in range(1, len(r)+1):
        prev, d[0] = d[0], i
        for j in range(1, len(h)+1):
            cur = d[j]; d[j] = min(d[j]+1, d[j-1]+1, prev + (r[i-1] != h[j-1])); prev = cur
    return d[len(h)] / max(1, len(r))

def mfcc(y, sr=16000, n_fft=512, hop=160, n_mels=40, n=20):
    y = np.pad(y, n_fft//2)
    frames = np.lib.stride_tricks.sliding_window_view(y, n_fft)[::hop] * np.hanning(n_fft)
    pw = np.abs(np.fft.rfft(frames, axis=1))**2
    mel = lambda f: 2595*np.log10(1+f/700); imel = lambda m: 700*(10**(m/2595)-1)
    pts = imel(np.linspace(mel(0), mel(sr/2), n_mels+2)); bins = np.floor((n_fft+1)*pts/sr).astype(int)
    fb = np.zeros((n_mels, n_fft//2+1))
    for i in range(1, n_mels+1):
        l, c, r = bins[i-1], bins[i], bins[i+1]
        fb[i-1, l:c] = (np.arange(l, c)-l)/max(1, c-l); fb[i-1, c:r] = (r-np.arange(c, r))/max(1, r-c)
    return dct(np.log(pw @ fb.T + 1e-10), type=2, axis=1, norm="ortho")[:, :n]

RULES = {
 "scorer": "faster-whisper {version} {{model}}.en, local HF cache (Systran/faster-whisper-{{model}}.en), int8 CPU, beam_size=5, language=en; audio resampled 24k->16k (scipy resample_poly 2/3) and passed as float32 array",
 "wer_definition": "word-level Levenshtein (substitution, insertion, deletion each cost 1) divided by reference word count; reference = the exact script text rendered",
 "strict_raw": ["lowercase", "replace hyphen with space", "replace every char outside [a-z0-9' ] with a space (all punctuation stripped; apostrophes kept)", "split on whitespace", "NO digit-to-word conversion, NO number/time/abbreviation handling, so digits in the ASR transcript count as errors against spelled-out reference words"],
 "normalized": ["apply the strict_raw steps AFTER the following rewrite, applied to BOTH reference and ASR transcript", "H:MM time -> cardinal hour + 'oh '+minute if minute 1-9, nothing if :00, else cardinal minute", "standalone 4-digit number 1000-2099 -> year reading (num2words to='year', e.g. 2026 -> twenty twenty-six, 1230 -> twelve thirty)", "Nth/NNth ordinal digits -> ordinal words (7th -> seventh)", "any other digit run -> cardinal words (num2words)", "a.m./p.m. WITH dots (a.m., a. m.) -> 'a m' / 'p m'; undotted 'am'/'pm' is left alone so the word 'am' is never rewritten", "commas -> space; hyphens -> space (so twenty-six == twenty six)", "no stemming, no spelling correction, no homophone mapping: 'Kakoro' vs 'Kokoro' and 'scents' vs 'sense' stay errors"],
 "bar": "WER <= 0.05"
}

# Build item list from voices + fresh text, resolving filenames per set
if set_name == "r3":
    fresh = json.load(open(os.path.join(out, "_fresh_clip.json"), encoding="utf-8-sig"))
    g2p = {i["id"]: i for i in json.load(open(os.path.join(out, "_torch_log.json"), encoding="utf-8-sig"))["items"]}
    g2p.update({i["id"]: i for i in json.load(open(os.path.join(out, "_torch_log_r3.json"), encoding="utf-8-sig"))["items"]})
    def path_for(it):
        if it["id"].startswith("v5_"):
            return os.path.join(out, "v5_dame_marigold_ashby_r3.wav")
        return os.path.join(out, it["id"] + ".wav")
elif set_name == "r4":
    fresh = json.load(open(os.path.join(out, "_fresh_clip_r4.json"), encoding="utf-8-sig"))
    g2p = {i["id"]: i for i in json.load(open(os.path.join(out, "_torch_log_r4.json"), encoding="utf-8-sig"))["items"]}
    def path_for(it):
        return os.path.join(out, it["id"] + "_r4.wav")
else:
    raise SystemExit("set must be r3 or r4")

items = [dict(v) for v in spec["voices"]] + [dict(fresh)]
# ensure file field
for it in items:
    if it["id"].startswith("fresh") and set_name == "r4":
        it["file"] = os.path.join(out, "fresh_clip_20261207_r4.wav")
    elif it["id"].startswith("fresh"):
        it["file"] = os.path.join(out, "fresh_clip_20261207.wav")
    else:
        it["file"] = path_for(it)

models = {}
for name in ("tiny.en", "small.en"):
    print("loading", name, flush=True)
    models[name] = WhisperModel(name, device="cpu", compute_type="int8", local_files_only=True)
    print("loaded", name, flush=True)

feats = {}
for it in items:
    p = it["file"]
    data, sr = sf.read(p, dtype="float32")
    y16 = resample_poly(data, 2, 3).astype(np.float32) if sr == 24000 else data
    st = os.stat(p)
    it.update({
        "sha256": hashlib.sha256(open(p, "rb").read()).hexdigest(),
        "bytes": st.st_size,
        "mtime_local": datetime.datetime.fromtimestamp(st.st_mtime).isoformat(timespec="seconds"),
        "sample_rate": sr,
        "duration_s": round(len(data)/sr, 3),
        "peak": round(float(np.max(np.abs(data))), 4),
        "scores": {}
    })
    if it["id"] in g2p:
        it.update({k: g2p[it["id"]][k] for k in ("engine", "g2p", "phonemes", "kokoro_sha_at_render") if k in g2p[it["id"]]})
    if "kokoro_sha_at_render" not in it and set_name == "r4":
        it["kokoro_sha_at_render"] = fresh.get("kokoro_sha_at_render")
    if "kokoro_sha_at_render" not in it and set_name == "r3":
        it["kokoro_sha_at_render"] = g2p.get(it["id"], {}).get("kokoro_sha_at_render", "3ccce9ba6c97877bf41fa229cbdafff77ba56834")
    for name, asr in models.items():
        segs, _ = asr.transcribe(y16, beam_size=5, language="en")
        hyp = " ".join(s.text.strip() for s in segs)
        rec = {
            "asr_engine": f"faster-whisper {faster_whisper.__version__} {name} (Systran, local HF cache, int8 CPU)",
            "asr_transcript": hyp,
            "wer_raw": round(wer(toks(it["text"]), toks(hyp)), 4),
            "wer_normalized": round(wer(toks(spell(it["text"])), toks(spell(hyp))), 4),
        }
        it["scores"][name] = rec
        print(it["id"], name, it["sha256"], it["duration_s"], "raw", rec["wer_raw"], "norm", rec["wer_normalized"], "|", hyp, flush=True)
    m = mfcc(y16)[:, 1:]
    feats[it["id"]] = np.concatenate([m.mean(0), m.std(0)])

# convenience aliases from tiny.en (r3 compatibility) plus both models
for it in items:
    t = it["scores"]["tiny.en"]
    it["wer_raw"] = t["wer_raw"]
    it["wer_normalized"] = t["wer_normalized"]
    it["asr_transcript_tiny"] = t["asr_transcript"]
    if "small.en" in it["scores"]:
        it["asr_transcript_small"] = it["scores"]["small.en"]["asr_transcript"]

ids = [v["id"] for v in spec["voices"]]
pairs = {f"{a}|{b}": round(1 - float(feats[a] @ feats[b] / (np.linalg.norm(feats[a]) * np.linalg.norm(feats[b]))), 4)
         for a, b in itertools.combinations(ids, 2)}
git = lambda *a, cwd=r"Q:\gen-audio": subprocess.run(["git", *a], cwd=cwd, capture_output=True, text=True).stdout.strip()
forks = {r: git("rev-parse", "HEAD", cwd=rf"Q:\gen-audio\adaptive_framework\{r}") for r in ("misaki", "kokoro", "kokoro-onnx")}
hashes = [i["sha256"] for i in items]
RULES = dict(RULES)
RULES["scorer"] = RULES["scorer"].format(version=faster_whisper.__version__)
manifest = {
  "node": "CPC-dayou-WHBLH (workshop-hub)",
  "created_local": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
  "timezone": "America/Los_Angeles",
  "job": f"t35u proof audio, round 4 ({set_name} clips scored with tiny.en and small.en)",
  "set": set_name,
  "normalization_rules": RULES,
  "asr_models": {
    "tiny.en": "Systran/faster-whisper-tiny.en from the default Hugging Face Hub cache at %USERPROFILE%\\.cache\\huggingface\\hub\\models--Systran--faster-whisper-tiny.en (present since 2026-11-19; used throughout rounds 2-3)",
    "small.en": "Systran/faster-whisper-small.en from the same Hugging Face Hub cache (same source as tiny.en)",
  },
  "gen_audio_engine_sha": git("rev-parse", "HEAD"),
  "fork_shas": forks,
  "python": sys.version.split()[0],
  "all_hashes_distinct": len(set(hashes)) == len(hashes),
  "speaker_distinctness": {
    "method": "PROXY ONLY: cosine distance of MFCC(2-20) mean+std at 16 kHz (numpy/scipy); not a speaker-embedding model",
    "min": min(pairs.values()) if pairs else None,
    "max": max(pairs.values()) if pairs else None,
    "pairs": pairs,
  },
  "items": items,
}
json.dump(manifest, open(out_json, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print("ANALYZE4_DONE", out_json, "distinct", manifest["all_hashes_distinct"], flush=True)
