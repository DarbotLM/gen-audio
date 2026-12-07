"""Round-2 analysis: sha256, duration, ASR (faster-whisper tiny.en, local cache only), raw + digit-normalized WER,
MFCC distinctness proxy (numpy/scipy) -> manifest.json. PyAV is not on the corp feed for cp315, so a stub 'av'
module is registered; audio is passed to faster-whisper as a 16 kHz float32 array (decode_audio is never called)."""
import os, sys, types, json, glob, hashlib, re, datetime, itertools, subprocess
os.environ["HF_HUB_OFFLINE"] = "1"
sys.modules.setdefault("av", types.ModuleType("av"))
import numpy as np, soundfile as sf
from scipy.signal import resample_poly
from scipy.fft import dct
from num2words import num2words
from faster_whisper import WhisperModel
import faster_whisper
spec = json.load(open(sys.argv[1], encoding="utf-8")); out = spec["out_dir"]
fresh = json.load(open(os.path.join(out, "_fresh_clip.json"), encoding="utf-8-sig"))
tl = json.load(open(os.path.join(out, "_torch_log.json"), encoding="utf-8-sig"))
tl3 = json.load(open(os.path.join(out, "_torch_log_r3.json"), encoding="utf-8-sig"))
g2p = {i["id"]: i for i in tl["items"]}
g2p.update({i["id"]: i for i in tl3["items"]})
old_manifest = json.load(open(os.path.join(out, "manifest.json"), encoding="utf-8-sig"))
kokoro_sha_r2 = old_manifest["fork_shas"]["kokoro"]
old_manifest_v5 = [i for i in old_manifest["items"] if i["id"].startswith("v5_")][0]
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
    y = np.pad(y, n_fft//2); frames = np.lib.stride_tricks.sliding_window_view(y, n_fft)[::hop] * np.hanning(n_fft)
    pw = np.abs(np.fft.rfft(frames, axis=1))**2
    mel = lambda f: 2595*np.log10(1+f/700); imel = lambda m: 700*(10**(m/2595)-1)
    pts = imel(np.linspace(mel(0), mel(sr/2), n_mels+2)); bins = np.floor((n_fft+1)*pts/sr).astype(int)
    fb = np.zeros((n_mels, n_fft//2+1))
    for i in range(1, n_mels+1):
        l, c, r = bins[i-1], bins[i], bins[i+1]
        fb[i-1, l:c] = (np.arange(l, c)-l)/max(1, c-l); fb[i-1, c:r] = (r-np.arange(c, r))/max(1, r-c)
    return dct(np.log(pw @ fb.T + 1e-10), type=2, axis=1, norm="ortho")[:, :n]
asr = WhisperModel("tiny.en", device="cpu", compute_type="int8", local_files_only=True)
items = [dict(v) for v in spec["voices"]] + [fresh]
feats = {}
for it in items:
    p = os.path.join(out, it.get("file", it["id"] + ".wav"))
    data, sr = sf.read(p, dtype="float32")
    y16 = resample_poly(data, 2, 3).astype(np.float32) if sr == 24000 else data
    segs, _ = asr.transcribe(y16, beam_size=5, language="en")
    hyp = " ".join(s.text.strip() for s in segs)
    st = os.stat(p)
    it.update({"file": p, "kokoro_sha_at_render": g2p.get(it["id"], {}).get("kokoro_sha_at_render", kokoro_sha_r2), "sha256": hashlib.sha256(open(p, "rb").read()).hexdigest(), "bytes": st.st_size,
               "mtime_local": datetime.datetime.fromtimestamp(st.st_mtime).isoformat(timespec="seconds"),
               "sample_rate": sr, "duration_s": round(len(data)/sr, 3), "peak": round(float(np.max(np.abs(data))), 4),
               "asr_engine": f"faster-whisper {faster_whisper.__version__} tiny.en (local HF cache, int8 CPU)",
               "asr_transcript": hyp, "wer_raw": round(wer(toks(it["text"]), toks(hyp)), 4),
               "wer_normalized": round(wer(toks(spell(it["text"])), toks(spell(hyp))), 4)})
    if it["id"] in g2p:
        it.update({k: g2p[it["id"]][k] for k in ("engine", "g2p", "phonemes") if k in g2p[it["id"]]})
    m = mfcc(y16)[:, 1:]; feats[it["id"]] = np.concatenate([m.mean(0), m.std(0)])
    print(it["id"], it["sha256"], it["duration_s"], "WER raw", it["wer_raw"], "norm", it["wer_normalized"], "|", hyp, flush=True)
ids = [v["id"] for v in spec["voices"]]
pairs = {f"{a}|{b}": round(1 - float(feats[a] @ feats[b] / (np.linalg.norm(feats[a]) * np.linalg.norm(feats[b]))), 4) for a, b in itertools.combinations(ids, 2)}
git = lambda *a, cwd=r"Q:\gen-audio": subprocess.run(["git", *a], cwd=cwd, capture_output=True, text=True).stdout.strip()
forks = {r: git("rev-parse", "HEAD", cwd=rf"Q:\gen-audio\adaptive_framework\{r}") for r in ("misaki", "kokoro", "kokoro-onnx")}
hashes = [i["sha256"] for i in items]
RULES = {
 "scorer": "faster-whisper tiny.en, local HF cache, int8 CPU, beam_size=5, language=en; audio resampled 24k->16k (scipy resample_poly 2/3) and passed as float32 array",
 "wer_definition": "word-level Levenshtein (substitution, insertion, deletion each cost 1) divided by reference word count; reference = the exact script text rendered",
 "strict_raw": ["lowercase", "replace hyphen with space", "replace every char outside [a-z0-9' ] with a space (all punctuation stripped; apostrophes kept)", "split on whitespace", "NO digit-to-word conversion, NO number/time/abbreviation handling, so digits in the ASR transcript count as errors against spelled-out reference words"],
 "normalized": ["apply the strict_raw steps AFTER the following rewrite, applied to BOTH reference and ASR transcript", "H:MM time -> cardinal hour + 'oh '+minute if minute 1-9, nothing if :00, else cardinal minute", "standalone 4-digit number 1000-2099 -> year reading (num2words to='year', e.g. 2026 -> twenty twenty-six, 1230 -> twelve thirty)", "Nth/NNth ordinal digits -> ordinal words (7th -> seventh)", "any other digit run -> cardinal words (num2words)", "a.m./p.m. WITH dots (a.m., a. m.) -> 'a m' / 'p m'; undotted 'am'/'pm' is left alone so the word 'am' is never rewritten", "commas -> space; hyphens -> space (so twenty-six == twenty six)", "no stemming, no spelling correction, no homophone mapping: 'Kakoro' vs 'Kokoro' and 'scents' vs 'sense' stay errors"],
 "bar": "WER <= 0.05"}
manifest = {"normalization_rules": RULES, "node": "CPC-dayou-WHBLH (workshop-hub)", "created_local": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
  "timezone": "America/Los_Angeles", "job": "t35u proof audio, round 3 (v5 re-render + rescoring of all 9 clips)",
  "gen_audio_engine_sha": git("rev-parse", "HEAD"), "gen_audio_origin_main_at_render": git("rev-parse", "origin/main"),
  "fork_shas": forks, "python": sys.version.split()[0] + " (render venv Q:\\gen-audio\\.venv 3.15.2)",
  "engines_used": {"kokoro_dayour_cli": "gen_audio.cli.render_speech --engine kokoro_dayour (fresh clip)",
                   "kokoro_torch": tl["kokoro_file"], "misaki_g2p": tl["misaki_file"] + " v" + tl["misaki_version"]},
  "weights": {"kokoro_torch_pth": tl["weights"], "kokoro_torch_pth_sha256": tl["weights_sha256"], "voices_bank": r"Q:\gen-audio\models\voices-v1.0.bin"},
  "engines_unavailable": {
    "kokoro_onnx": "BLOCKED - fork 1e16515 requires onnxruntime>=1.33.0; the corp feed tops out at 1.32.0 and has no cp315 onnxruntime wheel. Not installed, no outside mirror used. v5-v8 (kokoro_onnx in round 1) were rendered with the kokoro torch fork + Misaki instead.",
    "vibevoice": "UNVERIFIED - not installed, no checkpoint, no license accepted, no weights downloaded.",
    "personaplex": "UNVERIFIED - no runtime; gated weights not on disk; no license accepted."},
  "all_hashes_distinct": len(set(hashes)) == len(hashes),
  "speaker_distinctness": {"method": "PROXY ONLY: cosine distance of MFCC(2-20) mean+std at 16 kHz (numpy/scipy); not a speaker-embedding model",
                           "min": min(pairs.values()), "max": max(pairs.values()), "pairs": pairs},
  "v5_history": {"round2_file": "v5_dame_marigold_ashby.wav", "round2_sha256": old_manifest_v5["sha256"], "round2_wer_raw": old_manifest_v5["wer_raw"], "round2_wer_normalized": old_manifest_v5["wer_normalized"], "round2_text": old_manifest_v5["text"], "r3_change": "wording only: scenery over sense -> scenery over meaning (same engine, blend bf_emma .65/bf_isabella .35, speed 0.95, Misaki G2P). Round-2 v5 WAV kept on disk, not scored in this manifest."}, "items": items}
json.dump(manifest, open(os.path.join(out, "manifest_r3.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print("MANIFEST_DONE distinct", manifest["all_hashes_distinct"], "mfcc min/max", manifest["speaker_distinctness"]["min"], manifest["speaker_distinctness"]["max"], "engine", manifest["gen_audio_engine_sha"])
