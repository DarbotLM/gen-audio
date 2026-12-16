"""Kokoro (torch KPipeline) renders + Misaki G2P phonemes for the kokoro-onnx voices. Offline only."""
import os, sys, json, glob, wave, time, hashlib
os.environ["HF_HUB_OFFLINE"] = "1"
import numpy as np, torch
import misaki, kokoro
from misaki import en, espeak
from kokoro import KModel, KPipeline
spec = json.load(open(sys.argv[1], encoding="utf-8"))
out = spec["out_dir"]
bank = np.load(r"Q:\gen-audio\models\voices-v1.0.bin")
snap = glob.glob(os.path.expanduser(r"~\.cache\huggingface\hub\models--hexgrad--Kokoro-82M\snapshots\*"))[0]
cfg, pth = os.path.join(snap, "config.json"), os.path.join(snap, "kokoro-v1_0.pth")
print("kokoro", kokoro.__file__, "misaki", misaki.__file__, "weights", pth, flush=True)
model = KModel(repo_id="hexgrad/Kokoro-82M", config=cfg, model=pth).eval()
pipes, log, phon = {}, [], {}
def blend(b):
    v = sum(w * bank[k].astype(np.float32) for k, w in b.items()) / sum(b.values())
    return v
for v in spec["voices"]:
    if v["engine"] == "kokoro_torch_kpipeline":
        lc = v["lang"]
        if lc not in pipes:
            pipes[lc] = KPipeline(lang_code=lc, repo_id="hexgrad/Kokoro-82M", model=model)
        p = pipes[lc]
        vt = torch.from_numpy(blend(v["blend"])).float()
        t0 = time.time(); chunks, ps = [], []
        for r in p(v["text"], voice=vt, speed=v["speed"]):
            ps.append(r.phonemes); chunks.append(r.audio.numpy())
        audio = np.concatenate(chunks)
        path = os.path.join(out, v["id"] + ".wav")
        pcm = (np.clip(audio, -1, 1) * 32767).astype("<i2")
        with wave.open(path, "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000); w.writeframes(pcm.tobytes())
        log.append({"id": v["id"], "g2p": "misaki.en.G2P (via KPipeline lang=%s)" % lc, "phonemes": " ".join(ps), "render_s": round(time.time()-t0, 2)})
        print("rendered", path, len(audio), flush=True)
    else:
        fb = espeak.EspeakFallback(british=v["british"])
        g2p = en.G2P(trf=False, british=v["british"], fallback=fb)
        ps, _ = g2p(v["text"])
        phon[v["id"]] = ps
        log.append({"id": v["id"], "g2p": "misaki.en.G2P(trf=False, british=%s, fallback=EspeakFallback)" % v["british"], "phonemes": ps})
        print("g2p", v["id"], ps, flush=True)
json.dump(phon, open(os.path.join(out, "_misaki_phonemes.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
json.dump({"kokoro_file": kokoro.__file__, "misaki_file": misaki.__file__, "weights": pth, "config": cfg,
           "weights_sha256": hashlib.sha256(open(pth, "rb").read()).hexdigest(), "items": log},
          open(os.path.join(out, "_torch_log.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
