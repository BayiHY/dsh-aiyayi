#!/usr/bin/env python3
# MeloTTS 对照基准：走现役 8737 /tts/synthesize，存 wav，读 server.log 的 RTF 行
import sys, time, json, urllib.request
TEXT = "今天天气不错，我们一起去公园散步吧。晚风轻拂，远处的灯一盏盏亮了起来，像撒了一地的星星。"
out_wav = sys.argv[1] if len(sys.argv) > 1 else "/sdcard/1/dsh/tmp/tts-bench-melo.wav"
rows = []
for i in range(3):
    t0 = time.time()
    req = urllib.request.Request("http://127.0.0.1:8737/tts/synthesize",
        data=json.dumps({"text": TEXT, "speed": 1.1}).encode(),
        headers={"Content-Type": "application/json"})
    r = urllib.request.urlopen(req, timeout=120)
    wav = r.read()
    dt = time.time() - t0
    rows.append({"run": i, "total_s": round(dt, 3), "bytes": len(wav)})
    if i == 2:
        with open(out_wav, "wb") as f: f.write(wav)
print(json.dumps({"ok": True, "endpoint_calls": rows, "wav": out_wav}, ensure_ascii=False))
