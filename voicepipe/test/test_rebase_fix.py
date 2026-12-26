#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# rebase 口音修复对照验证（2026-12-26 voice-rebase-fix）
# 三向合成：old=热贝斯（旧谐音读法）/ target=瑞贝斯（目标注音）/ fixed=rebase（修后词条）
# DTW 对齐 mel 相似度：fixed 应更贴近 target（瑞-头），远离 old（热-头）。
import struct
import numpy as np
import sherpa_onnx

D = "/sdcard/1/dsh/models/tts/matcha-icefall-zh-en"
OUT = "/sdcard/1/dsh/src/voicepipe/test/out"


def build_tts():
    matcha = sherpa_onnx.OfflineTtsMatchaModelConfig(
        acoustic_model=D + "/model-steps-3.onnx",
        vocoder=D + "/vocos-16khz-univ.onnx",
        tokens=D + "/tokens.txt",
        lexicon=D + "/lexicon.txt",
        data_dir=D + "/espeak-ng-data",
    )
    cfg = sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(matcha=matcha, num_threads=4),
        max_num_sentences=1,
        rule_fsts=D + "/phone-zh.fst," + D + "/date-zh.fst," + D + "/number-zh.fst",
    )
    return sherpa_onnx.OfflineTts(cfg)


def gen(tts, text):
    a = tts.generate(text, speed=1.1)
    return np.asarray(a.samples, dtype=np.float32).ravel(), int(a.sample_rate)


def trim(s, sr):
    idx = np.where(np.abs(s) > 0.01)[0]
    if idx.size:
        s = s[max(0, idx[0] - int(0.03 * sr)):min(len(s), idx[-1] + int(0.08 * sr))]
    return s


def wav(p, s, sr):
    pcm = (np.clip(s, -1, 1) * 32767).astype("<i2")
    h = (b"RIFF" + struct.pack("<I", 36 + len(pcm) * 2) + b"WAVEfmt "
         + struct.pack("<IHHIIHH", 16, 1, 1, sr, sr * 2, 2, 16)
         + b"data" + struct.pack("<I", len(pcm) * 2))
    open(p, "wb").write(h + pcm.tobytes())


def mel(s, n_mels=64, n_fft=1024, hop=256):
    win = np.hanning(n_fft)
    frames = [np.abs(np.fft.rfft(s[i:i + n_fft] * win))
              for i in range(0, len(s) - n_fft, hop)]
    if not frames:
        return None
    mag = np.stack(frames).T
    melbank = np.array_split(np.arange(mag.shape[0]), n_mels)
    m = np.log(np.stack([np.sqrt((mag[idx] ** 2).sum(0) + 1e-10)
                         for idx in melbank]) + 1e-6)
    return m  # n_mels x T


def dtw_cost(A, B):
    # 帧级欧氏距离 DTW 最小累积代价，按路径长归一
    na, nb = A.shape[1], B.shape[1]
    D = np.full((na + 1, nb + 1), np.inf)
    D[0, 0] = 0.0
    for i in range(1, na + 1):
        a = A[:, i - 1]
        for j in range(1, nb + 1):
            c = np.sqrt(((a - B[:, j - 1]) ** 2).sum())
            D[i, j] = c + min(D[i - 1, j], D[i, j - 1], D[i - 1, j - 1])
    return D[na, nb] / (na + nb)


def dtw_sim(a, b):
    A, B = mel(a), mel(b)
    if A is None or B is None:
        return 0.0
    return 1.0 - dtw_cost(A, B)


def main():
    tts = build_tts()
    S = {}
    for tag, text in [("old", "热贝斯"), ("target", "瑞贝斯"), ("fixed", "rebase")]:
        s, sr = gen(tts, text)
        S[tag] = trim(s, sr)
        wav("%s/rebase_%s.wav" % (OUT, tag), S[tag], sr)
        print("%s: dur=%.2fs" % (tag, len(S[tag]) / sr), flush=True)
    print("DTW-sim(fixed, target 瑞贝斯) = %.3f" % dtw_sim(S["fixed"], S["target"]))
    print("DTW-sim(fixed, old   热贝斯) = %.3f" % dtw_sim(S["fixed"], S["old"]))
    print("DTW-sim(old,   target 瑞贝斯) = %.3f" % dtw_sim(S["old"], S["target"]))
    print("DTW-sim(fixed, repo-瑞头参照) = %.3f" % dtw_sim(S["fixed"][: int(0.28 * 22050)],
                                                        S["target"][: int(0.28 * 22050)]))


if __name__ == "__main__":
    main()
