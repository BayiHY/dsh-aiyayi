#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
tenvad_check.py —— 服务端 TenVAD 段结构复核（2026-12-21 11:20 立项，11:21 验证路 A 成立）。

背景：李浩明确要 TenVAD 落地（架构与 SV-Keyboard 输入法对齐）。sherpa-onnx 2.0.4 原生支持
TenVadModelConfig（验证：model=/sdcard/1/dsh/models/vad/ten-vad.onnx 332KB，加载+跑通；
SV-Keyboard VadDetector.kt 同参数系：threshold 0.4-0.6 / minSpeech 0.25 / window 256）。

职责（三层闸 11:10 定稿，本闸=第二道人声检测器）：
- 不背"是不是人声"的锅——判人声主力是前端 silero；CAM++ 认身份不碰这个。
- 增量价值=段的起止结构复核：对 silero 已断出的段做"有没有完整语音流"二次校验，
  过滤"断段断一半"/短促伪段（11:24 实测：短伪段 ./Yeah./嗯. 0 段=被拦，完整句检出）。
- **★预期边界（11:25 实测，如实告知）**：TenVAD 与 silero 都是人声检测器，对短词杂音的
  区分力**弱**（阈值扫描：短伪段 18-24/24 能过闸），对 TV 外放/家人说话这类真·人声杂音
  两者判定一致、都拦不住（拦这些靠 CAM++）。**增量价值=结构复核+架构对齐（李浩明确要的），
  不是拦短词**。
- **★默认口径（11:25 扫描定）**：gain_comp=False（与前端同链、直接吃×6 信号，不还原），
  threshold=0.4 → 真嗓 11/11 **零误杀**；gain_comp=True 会误杀真嗓（4/11），禁用。
  阈值可调：VF_TENVAD_THRESHOLD、VF_TENVAD_ENABLE。

调用方：asr_server.py /asr，在 gate（CAM++）之前；复核不过=段丢弃零痕迹（不写 history）。
阈值/开关环境变量可调：VF_TENVAD_THRESHOLD（默认 0.4）、VF_TENVAD_ENABLE（默认 1）。
"""
import os
import threading

import numpy as np


def _default_models_root():
    """与 asr_server._default_models_root 同链（2026-12-25 工作区根优先）：
    env > 服务目录父目录名是 src → src 父目录/models > cwd 向上搜工作区根/models
    > 持久区候选。"""
    parent = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if os.path.basename(parent) == "src":
        return os.path.join(os.path.dirname(parent), "models")
    cur = os.path.abspath(os.getcwd())
    for _ in range(8):
        if (os.path.isfile(os.path.join(cur, "src", "voicepipe", "asr_server.py"))
                or os.path.isfile(os.path.join(cur, "源码", "dsh-aiyayi", "voicepipe", "asr_server.py"))):
            return os.path.join(cur, "models")
        up = os.path.dirname(cur)
        if up == cur:
            break
        cur = up
    home = os.path.expanduser("~")
    candidates = [
        "/sdcard/1/dsh/models",
        os.path.join(home, ".dsh-launch", "models"),
        os.path.join(home, "dsh", "models"),
    ]
    for c in candidates:
        if os.path.isdir(c):
            return c
    return candidates[0] if os.path.isdir("/sdcard") else candidates[1]


# 模型根跟 asr_server 同一口径：AIYAYI_MODELS_DIR 覆盖，默认=本文件上两级/models
MODELS_ROOT = os.environ.get("AIYAYI_MODELS_DIR") or _default_models_root()
MODEL_PATH = os.path.join(MODELS_ROOT, "vad", "ten-vad.onnx")


def bind_models_root(root):
    """权威模型根注入（asr_server 2026-12-26 根因修复契约）：cwd 漂移时同步重算
    import 期派生的 MODELS_ROOT / MODEL_PATH。"""
    global MODELS_ROOT, MODEL_PATH
    if not root:
        return
    MODELS_ROOT = root
    MODEL_PATH = os.path.join(MODELS_ROOT, "vad", "ten-vad.onnx")
DEFAULT_THRESHOLD = float(os.environ.get("VF_TENVAD_THRESHOLD", "0.5"))  # 11:56 双回归定：0.5=真嗓31/31零误杀+短杂拦8/11（0.4只拦3/11，min_speech对0.28s固定粒度无效）
DEFAULT_MIN_SILENCE = 0.5
DEFAULT_MIN_SPEECH = 0.25
DEFAULT_MAX_SPEECH = 20.0
DEFAULT_WINDOW_SIZE = 256
# 11:25 扫描定：与前端识别同链（×6 后信号），不还原原始电平——还原会误杀真嗓
DEFAULT_GAIN_COMP = False

_lock = threading.Lock()
_vad_cfg = None


def _make_detector():
    import sherpa_onnx
    cfg = sherpa_onnx.VadModelConfig()
    cfg.ten_vad.model = MODEL_PATH
    cfg.ten_vad.threshold = DEFAULT_THRESHOLD
    cfg.ten_vad.min_silence_duration = DEFAULT_MIN_SILENCE
    cfg.ten_vad.min_speech_duration = DEFAULT_MIN_SPEECH
    cfg.ten_vad.max_speech_duration = DEFAULT_MAX_SPEECH
    cfg.ten_vad.window_size = DEFAULT_WINDOW_SIZE
    cfg.sample_rate = 16000
    cfg.num_threads = 1
    cfg.provider = "cpu"
    cfg.validate()
    return sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=30)


def _load_cfg():
    global _vad_cfg
    if _vad_cfg is not None:
        return
    with _lock:
        if _vad_cfg is None:
            _vad_cfg = _make_detector()  # 建首个实例验证模型可用
    # 每次判定新开实例（VAD 状态机会吃流，不复用半状态实例）


def check_segment(pcm: bytes, gain_comp: bool = DEFAULT_GAIN_COMP):
    """复核一段音频（16bit LE PCM）。返回 {pass, speech_sec, segs}。
    pass=True=TenVAD 判为有完整语音流（继续走 CAM++）；False=结构不完整，丢弃零痕迹。
    gain_comp 默认 False（11:25 扫描定）：与前端识别同链直接判，还原会误杀真嗓。"""
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    if gain_comp:
        samples = samples / 6.0
    if samples.size == 0:
        return {"pass": False, "speech_sec": 0.0, "segs": 0}
    _load_cfg()
    import sherpa_onnx
    with _lock:
        v = _make_detector()
    v.accept_waveform(samples)
    segs = 0
    total = 0
    while not v.empty():
        total += len(v.front.samples)
        segs += 1
        v.pop()
    v.flush()
    while not v.empty():
        total += len(v.front.samples)
        segs += 1
        v.pop()
    return {"pass": total > 0, "speech_sec": total / 16000.0, "segs": segs}


def model_status():
    try:
        _load_cfg()
        return {"loaded": True, "model": os.path.basename(MODEL_PATH),
                "threshold": DEFAULT_THRESHOLD}
    except Exception as e:  # noqa: BLE001
        return {"loaded": False, "error": str(e)}
