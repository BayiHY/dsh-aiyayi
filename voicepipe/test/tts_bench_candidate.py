#!/usr/bin/env python3
# 免提语音工程·轻量本地 TTS 候选基准（独立脚本，不碰 asr_server.py）
# 用法: python3 tts_bench_candidate.py <model_dir> <engine_type: matcha|vits> <out_wav> [threads]
import sys, os, time, json

TEXT = "今天天气不错，我们一起去公园散步吧。晚风轻拂，远处的灯一盏盏亮了起来，像撒了一地的星星。"

def make_wav(pcm_bytes, sr):
    import struct
    data = b"RIFF" + struct.pack("<I", 36 + len(pcm_bytes)) + b"WAVEfmt " + struct.pack(
        "<IHHIIHH", 16, 1, 1, sr, sr*2, 2, 16) + b"data" + struct.pack("<I", len(pcm_bytes))
    return data + pcm_bytes

def main():
    mdir, engine, out_wav = sys.argv[1], sys.argv[2], sys.argv[3]
    threads = int(sys.argv[4]) if len(sys.argv) > 4 else 4
    import sherpa_onnx, numpy as np
    t0 = time.time()
    if engine == "matcha":
        sub = sherpa_onnx.OfflineTtsMatchaModelConfig(
            acoustic_model=os.path.join(mdir, "model-steps-3.onnx"),
            vocoder=os.path.join(mdir, "vocos-22khz-univ.onnx"),
            lexicon=os.path.join(mdir, "lexicon.txt"),
            tokens=os.path.join(mdir, "tokens.txt"),
        )
    else:  # vits
        sub = sherpa_onnx.OfflineTtsVitsModelConfig(
            model=os.path.join(mdir, "model.onnx"),
            lexicon=os.path.join(mdir, "lexicon.txt"),
            tokens=os.path.join(mdir, "tokens.txt"),
        )
    mc = sherpa_onnx.OfflineTtsModelConfig(
        matcha=sub if engine == "matcha" else sherpa_onnx.OfflineTtsMatchaModelConfig(),
        vits=sub if engine == "vits" else sherpa_onnx.OfflineTtsVitsModelConfig(),
        num_threads=threads,
    )
    fsts = [os.path.join(mdir, f) for f in ("phone.fst", "date.fst", "number.fst")
            if os.path.exists(os.path.join(mdir, f))]
    cfg = sherpa_onnx.OfflineTtsConfig(model=mc, max_num_sentences=1)
    if fsts:
        cfg.rule_fsts = ",".join(fsts)
    if not cfg.validate():
        print(json.dumps({"ok": False, "error": "config invalid"})); sys.exit(1)
    tts = sherpa_onnx.OfflineTts(cfg)
    t_load = time.time() - t0
    rows = []
    for i in range(3):
        ta = time.time()
        audio = tts.generate(TEXT)
        gen = time.time() - ta
        samples = np.asarray(audio.samples, dtype=np.float32).ravel()
        sr = int(audio.sample_rate)
        dur = samples.shape[0] / sr
        rows.append({"run": i, "gen_s": round(gen, 3), "audio_s": round(dur, 3), "rtf": round(gen/dur, 3)})
    idx = np.where(np.abs(samples) > 0.01)[0]
    if idx.size:
        lo = max(0, int(idx[0]) - int(0.03*sr)); hi = min(samples.shape[0], int(idx[-1]) + int(0.08*sr))
        samples = samples[lo:hi]
    pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
    with open(out_wav, "wb") as f:
        f.write(make_wav(pcm.tobytes(), sr))
    print(json.dumps({"ok": True, "engine": engine, "model_dir": mdir, "threads": threads,
                      "load_s": round(t_load, 3), "runs": rows, "wav": out_wav,
                      "wav_dur_s": round(samples.shape[0]/sr, 2)}, ensure_ascii=False))

if __name__ == "__main__":
    main()
