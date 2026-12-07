"""Round 3: re-render ONLY v5 with the same engine as round 2 (torch Kokoro KPipeline via the dayour fork + Misaki G2P). Offline."""
import os, sys, json, glob, wave, time, hashlib, subprocess
os.environ["HF_HUB_OFFLINE"] = "1"
import numpy as np, torch, misaki, kokoro
from kokoro import KModel, KPipeline
spec = json.load(open(sys.argv[1], encoding="utf-8")); OUT = spec["out_dir"]
git = lambda *a, cwd: subprocess.run(["git", *a], cwd=cwd, capture_output=True, text=True).stdout.strip()
bank = np.load(r"Q:\gen-audio\models\voices-v1.0.bin")
snap = glob.glob(os.path.expanduser(r"~\.cache\huggingface\hub\models--hexgrad--Kokoro-82M\snapshots\*"))[0]
cfg, pth = os.path.join(snap, "config.json"), os.path.join(snap, "kokoro-v1_0.pth")
model = KModel(repo_id="hexgrad/Kokoro-82M", config=cfg, model=pth).eval()
log = []
for v in spec["voices"]:
    if not v["id"].startswith("v5_"): continue
    lc = {"en-gb": "b", "en-us": "a"}[v["lang"]]
    pipe = KPipeline(lang_code=lc, repo_id="hexgrad/Kokoro-82M", model=model)
    style = sum(w * bank[k].astype(np.float32) for k, w in v["blend"].items()) / sum(v["blend"].values())
    t0 = time.time(); chunks, ps = [], []
    for r in pipe(v["text"], voice=torch.from_numpy(style).float(), speed=v["speed"]):
        ps.append(r.phonemes); chunks.append(r.audio.numpy())
    audio = np.concatenate(chunks)
    path = os.path.join(OUT, "smoke_v5_post_kokoro_upgrade.wav")
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000)
        w.writeframes((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())
    log.append({"id": v["id"], "engine": "kokoro_torch_kpipeline (dayour fork)", "g2p": f"misaki.en.G2P via KPipeline lang_code={lc}",
                "phonemes": " ".join(ps), "render_s": round(time.time()-t0, 2), "text": v["text"], "text_round2": v["text_r2"],
                "kokoro_sha_at_render": git("rev-parse", "HEAD", cwd=r"Q:\gen-audio\adaptive_framework\kokoro"),
                "misaki_sha_at_render": git("rev-parse", "HEAD", cwd=r"Q:\gen-audio\adaptive_framework\misaki"),
                "sha256": hashlib.sha256(open(path, "rb").read()).hexdigest(), "samples": len(audio)})
    print("rendered", path, len(audio), log[-1]["sha256"], flush=True)
json.dump({"kokoro_file": kokoro.__file__, "misaki_file": misaki.__file__, "items": log}, open(os.path.join(OUT, "_torch_log_post_upgrade_smoke.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print("SMOKE_DONE", flush=True)
