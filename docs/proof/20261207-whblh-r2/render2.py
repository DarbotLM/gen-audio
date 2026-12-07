"""Round 2 renders on the upgraded stack: fresh clip via gen_audio.cli.render_speech (kokoro_dayour, Misaki G2P),
v1-v8 via the dayour kokoro fork KPipeline (Misaki G2P). Offline HF only."""
import os, sys, json, glob, wave, time, hashlib, subprocess, datetime
os.environ["HF_HUB_OFFLINE"] = "1"
from num2words import num2words
OUT = r"Q:\gen-audio\artifacts\proof-20261207-whblh-r2"
os.makedirs(OUT, exist_ok=True)
PY = r"Q:\gen-audio\.venv\Scripts\python.exe"
now = datetime.datetime.now()
h12 = now.hour % 12 or 12
mins = "o'clock" if now.minute == 0 else (("oh " + num2words(now.minute)) if now.minute < 10 else num2words(now.minute))
ampm = "A M" if now.hour < 12 else "P M"
day = num2words(now.day, to="ordinal")
text = (f"Workshop hub proof clip, rendered on {now:%A}, {now:%B} {day}, twenty twenty six, "
        f"at {num2words(h12)} {mins} {ampm} Pacific time. This is a brand new recording from the upgraded "
        f"gen audio stack, with Misaki phonemes feeding the Kokoro fork.").replace("-", " ")
assert not any(c.isdigit() for c in text), text
# Local-only kokoro torch config: HF-cache config/weights + a .pt pack cut from the local voices-v1.0.bin
import numpy as _np, torch as _torch
_snap = glob.glob(os.path.expanduser(r"~\.cache\huggingface\hub\models--hexgrad--Kokoro-82M\snapshots\*"))[0]
os.environ["GEN_AUDIO_KOKORO_TORCH_CONFIG"] = os.path.join(_snap, "config.json")
os.environ["GEN_AUDIO_KOKORO_TORCH_WEIGHTS"] = os.path.join(_snap, "kokoro-v1_0.pth")
LIB = r"C:\Users\dayour\proof-whblh-work\voice-lib"
os.makedirs(os.path.join(LIB, "kokoro", "voices"), exist_ok=True)
_pt = os.path.join(LIB, "kokoro", "voices", "bm_george.pt")
_torch.save(_torch.from_numpy(_np.load(r"Q:\gen-audio\models\voices-v1.0.bin")["bm_george"].astype(_np.float32)), _pt)
os.environ["GENAID_VOICES_DIR"] = LIB
os.environ["GENAID_MODEL_BASE"] = os.path.dirname(os.path.dirname(_snap))
fresh = os.path.join(OUT, "fresh_clip_20261207.wav")
cmd = [PY, "-m", "gen_audio.cli.render_speech", "--engine", "kokoro_dayour", "--voice", "bm_george",
       "--language", "en-gb", "--output", fresh]
t0 = time.time()
p = subprocess.run(cmd, input=text.encode("utf-8"), capture_output=True, cwd=r"Q:\gen-audio")
fresh_rec = {"id": "fresh_clip_20261207", "name": "Fresh proof clip (round 2)", "engine": "kokoro_dayour via gen_audio.cli.render_speech",
             "voice": "bm_george (stock, unblended)", "g2p": "Misaki (kokoro_dayour assigns Misaki explicitly; no --no-misaki-g2p)",
             "started_local": now.isoformat(timespec="seconds"), "command": "<text on stdin> | " + " ".join(cmd),
             "exit": p.returncode, "cli_stdout": p.stdout.decode("utf-8", "replace").strip(),
             "cli_stderr_tail": p.stderr.decode("utf-8", "replace").strip()[-1500:], "render_s": round(time.time()-t0, 2), "env": {k: os.environ[k] for k in ("GEN_AUDIO_KOKORO_TORCH_CONFIG","GEN_AUDIO_KOKORO_TORCH_WEIGHTS","GENAID_VOICES_DIR","GENAID_MODEL_BASE","HF_HUB_OFFLINE")},
             "voice_pack": _pt, "voice_pack_sha256": hashlib.sha256(open(_pt,"rb").read()).hexdigest(), "text": text}
print(json.dumps(fresh_rec, indent=1), flush=True)
json.dump(fresh_rec, open(os.path.join(OUT, "_fresh_clip.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
if p.returncode != 0:
    sys.exit("fresh clip failed")

import numpy as np, torch, misaki, kokoro
from kokoro import KModel, KPipeline
spec = json.load(open(sys.argv[1], encoding="utf-8"))
bank = np.load(r"Q:\gen-audio\models\voices-v1.0.bin")
snap = glob.glob(os.path.expanduser(r"~\.cache\huggingface\hub\models--hexgrad--Kokoro-82M\snapshots\*"))[0]
cfg, pth = os.path.join(snap, "config.json"), os.path.join(snap, "kokoro-v1_0.pth")
model = KModel(repo_id="hexgrad/Kokoro-82M", config=cfg, model=pth).eval()
pipes, log = {}, []
for v in spec["voices"]:
    lc = {"en-gb": "b", "en-us": "a"}.get(v["lang"], v["lang"])
    if lc not in pipes:
        pipes[lc] = KPipeline(lang_code=lc, repo_id="hexgrad/Kokoro-82M", model=model)
    style = sum(w * bank[k].astype(np.float32) for k, w in v["blend"].items()) / sum(v["blend"].values())
    t0 = time.time(); chunks, ps = [], []
    for r in pipes[lc](v["text"], voice=torch.from_numpy(style).float(), speed=v["speed"]):
        ps.append(r.phonemes); chunks.append(r.audio.numpy())
    audio = np.concatenate(chunks)
    path = os.path.join(OUT, v["id"] + ".wav")
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000)
        w.writeframes((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())
    log.append({"id": v["id"], "engine": "kokoro_torch_kpipeline (dayour fork)", "first_round_engine": v["engine"],
                "g2p": f"misaki.en.G2P via KPipeline lang_code={lc}", "phonemes": " ".join(ps), "render_s": round(time.time()-t0, 2)})
    print("rendered", path, len(audio), flush=True)
json.dump({"kokoro_file": kokoro.__file__, "misaki_file": misaki.__file__, "misaki_version": misaki.__version__,
           "weights": pth, "config": cfg, "weights_sha256": hashlib.sha256(open(pth, "rb").read()).hexdigest(), "items": log},
          open(os.path.join(OUT, "_torch_log.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print("RENDER_DONE", flush=True)
