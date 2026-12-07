"""Round 4: re-render v1-v8 and the fresh clip on the current kokoro checkout (c39dc33e).
Same scripts/voices/settings as the scored set: r3 v5 wording, same fresh-clip text and voice.
Writes *_r4.wav into the existing artifacts directory. Offline HF only."""
import os, sys, json, glob, wave, time, hashlib, subprocess, datetime
os.environ["HF_HUB_OFFLINE"] = "1"
import numpy as np, torch, misaki, kokoro
from kokoro import KModel, KPipeline

spec = json.load(open(sys.argv[1], encoding="utf-8"))
OUT = spec["out_dir"]
git = lambda *a, cwd: subprocess.run(["git", *a], cwd=cwd, capture_output=True, text=True).stdout.strip()
KOKORO_SHA = git("rev-parse", "HEAD", cwd=r"Q:\gen-audio\adaptive_framework\kokoro")
MISAKI_SHA = git("rev-parse", "HEAD", cwd=r"Q:\gen-audio\adaptive_framework\misaki")
print("kokoro", kokoro.__file__, KOKORO_SHA, "misaki", misaki.__file__, MISAKI_SHA, flush=True)

# --- fresh clip via render_speech, same text/voice/env as round 2/3 ---
fresh_prev = json.load(open(os.path.join(OUT, "_fresh_clip.json"), encoding="utf-8-sig"))
text = fresh_prev["text"]
snap = glob.glob(os.path.expanduser(r"~\.cache\huggingface\hub\models--hexgrad--Kokoro-82M\snapshots\*"))[0]
os.environ["GEN_AUDIO_KOKORO_TORCH_CONFIG"] = os.path.join(snap, "config.json")
os.environ["GEN_AUDIO_KOKORO_TORCH_WEIGHTS"] = os.path.join(snap, "kokoro-v1_0.pth")
os.environ["GENAID_VOICES_DIR"] = r"C:\Users\dayour\proof-whblh-work\voice-lib"
os.environ["GENAID_MODEL_BASE"] = os.path.dirname(os.path.dirname(snap))
PY = r"Q:\gen-audio\.venv\Scripts\python.exe"
fresh_path = os.path.join(OUT, "fresh_clip_20261207_r4.wav")
cmd = [PY, "-m", "gen_audio.cli.render_speech", "--engine", "kokoro_dayour",
       "--voice", "bm_george", "--language", "en-gb", "--output", fresh_path]
t0 = time.time()
p = subprocess.run(cmd, input=text.encode("utf-8"), capture_output=True, cwd=r"Q:\gen-audio")
fresh_rec = {
    "id": "fresh_clip_20261207", "name": "Fresh proof clip (round 4 re-render on kokoro c39dc33e)",
    "engine": "kokoro_dayour via gen_audio.cli.render_speech",
    "voice": "bm_george (stock, unblended)",
    "g2p": "Misaki (kokoro_dayour assigns Misaki explicitly; no --no-misaki-g2p)",
    "started_local": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
    "command": "<text on stdin> | " + " ".join(cmd),
    "exit": p.returncode,
    "cli_stdout": p.stdout.decode("utf-8", "replace").strip(),
    "cli_stderr_tail": p.stderr.decode("utf-8", "replace").strip()[-1500:],
    "render_s": round(time.time() - t0, 2),
    "text": text, "file": fresh_path,
    "kokoro_sha_at_render": KOKORO_SHA, "misaki_sha_at_render": MISAKI_SHA,
}
print(json.dumps(fresh_rec, indent=1), flush=True)
json.dump(fresh_rec, open(os.path.join(OUT, "_fresh_clip_r4.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
if p.returncode != 0:
    sys.exit("fresh clip r4 failed")

# --- v1-v8 via KPipeline, r3 wording for v5 ---
bank = np.load(r"Q:\gen-audio\models\voices-v1.0.bin")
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
    path = os.path.join(OUT, v["id"] + "_r4.wav")
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000)
        w.writeframes((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())
    rec = {"id": v["id"], "engine": "kokoro_torch_kpipeline (dayour fork @ " + KOKORO_SHA[:7] + ")",
           "g2p": f"misaki.en.G2P via KPipeline lang_code={lc}", "phonemes": " ".join(ps),
           "render_s": round(time.time()-t0, 2), "text": v["text"], "file": path,
           "sha256": hashlib.sha256(open(path, "rb").read()).hexdigest(),
           "samples": int(len(audio)), "kokoro_sha_at_render": KOKORO_SHA,
           "misaki_sha_at_render": MISAKI_SHA}
    log.append(rec)
    print("rendered", path, rec["samples"], rec["sha256"], flush=True)
json.dump({"kokoro_file": kokoro.__file__, "misaki_file": misaki.__file__,
           "misaki_version": getattr(misaki, "__version__", ""), "weights": pth,
           "weights_sha256": hashlib.sha256(open(pth, "rb").read()).hexdigest(),
           "kokoro_sha": KOKORO_SHA, "items": log},
          open(os.path.join(OUT, "_torch_log_r4.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print("RENDER4_DONE", flush=True)
