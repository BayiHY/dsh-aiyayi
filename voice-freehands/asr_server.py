#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
免提语音一期 · ASR 微服务（stdlib only + sherpa_onnx + numpy）

监听 127.0.0.1:8737（proot 与手机浏览器共享网络栈，手机浏览器直接可达）。
零引擎侵入；模型只读 /sdcard/1/dsh/models/asr/sense-voice-small-int8/。

路由：
  GET  /health          -> {"ok":true,"asrLoaded":bool,"model":"sense-voice-small-int8"}
  GET  /                -> index.html（语音页）
  GET  /vendor/<file>   -> 静态 vendor 资产（vad-web / onnxruntime-web / silero onnx）
  POST /asr             -> body=16k 16bit 单声道 WAV；返回 {"text": "...", "ms": 耗时}
  POST /deliver         -> {"text":"..."}；把文本作为用户消息投进 DSH 主会话（3092）

启动：python3 asr_server.py [--port 8737] [--no-preload]
预加载模型约 2s；--no-preload 则首次 /asr 请求时才加载。
"""
import argparse
import base64
import json
import os
import re
import speaker_gate  # 声纹门禁（三期提前，08:04 队列重排）：模型只读 models/speaker/
import tenvad_check  # TenVAD 段结构复核（11:20 立项，11:25 路 A 实测落地）：models/vad/ten-vad.onnx
import struct
import urllib.parse
import urllib.request
import sys
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
VENDOR_DIR = os.path.join(ROOT, "vendor")
# 模型根目录（2026-12-23 目录收敛定案）：默认=工作区根下 models/（不写死 /sdcard，
# PC 侧自动落对应位），可用环境变量 AIYAYI_MODELS_DIR 覆盖（设置页自定义目录走它）。
# 八件：asr/{model.int8.onnx,tokens.txt} speaker/2 vad/{silero_vad.onnx,ten-vad.onnx}
# punct/model.int8.onnx denoiser/gtcrn_simple.onnx。
MODELS_ROOT = os.environ.get("AIYAYI_MODELS_DIR") or os.path.join(
    os.path.dirname(os.path.dirname(ROOT)), "models")  # ROOT=…/src/voice-freehands → 上两级=工作区根
ASR_DIR = os.path.join(MODELS_ROOT, "asr", "sense-voice-small-int8")
ASR_MODEL = os.path.join(ASR_DIR, "model.int8.onnx")
ASR_TOKENS = os.path.join(ASR_DIR, "tokens.txt")
LOG_PATH = os.path.join(ROOT, "server.log")

# 目录浏览白名单（2026-12-23 PC 适配）：手机只允许 /sdcard；Windows 允许任意存在的盘符根。
DEFAULT_BROWSE_ROOT = "/sdcard" if os.name != "nt" else "C:\\"
# PC 盘符列表层的虚拟路径（哨兵值，非真实路径）：初始进入/从盘根"上一级"都落这一层，
# 其"目录项"= _browse_roots() 枚举出的盘符，点击即进对应盘根。
ROOTS_PATH = "__drives__"

def _browse_roots():
    if os.name == "nt":
        import string
        roots = ["%s:\\" % d for d in string.ascii_uppercase if os.path.isdir("%s:\\" % d)]
        return roots or [DEFAULT_BROWSE_ROOT]
    return ["/sdcard"]

def is_browse_allowed(p):
    if os.name == "nt":
        return os.path.isabs(p) and os.path.isdir(os.path.dirname(p) or p)
    return p == "/sdcard" or p.startswith("/sdcard/")

# ---------------------------------------------------------------- logging
_log_lock = threading.Lock()
def log(msg: str):
    line = "[%s] %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg)
    with _log_lock:
        try:
            with open(LOG_PATH, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except OSError:
            pass
    try:
        sys.stderr.write(line + "\n")
        sys.stderr.flush()
    except Exception:
        pass

# ---------------------------------------------------------------- ASR core
# SenseVoice 输出内嵌 <|zh|><|NEUTRAL|><|Speech|> 等 lang/emotion/event 标记 token，
# 投递/返回前一律剥掉（lead 定）。
TAG_RE = re.compile(r"<\|[^|]*\|>")

def clean_text(t: str) -> str:
    return TAG_RE.sub("", t or "").strip()

# 八件清单（相对 MODELS_ROOT；校验口径=存在+字节数>0，工程无 SHA 清单正本不现编）。
PUNCT_NOTE = "punct 实测可省（README TODO5），列入清单作占位齐装口径"
EIGHT_PIECES = [
    "asr/sense-voice-small-int8/model.int8.onnx",
    "asr/sense-voice-small-int8/tokens.txt",
    "speaker/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
    "speaker/campplus_sv_zh-cn_16k-common.onnx",
    "vad/silero_vad.onnx",
    "vad/ten-vad.onnx",
    "punct/model.int8.onnx",
    "denoiser/gtcrn_simple.onnx",
]

# ---------------------------------------------------------------- MeloTTS TTS
# 离线 TTS 兜底（2026-12-23 李浩听了试听件拍板接入）：sherpa-onnx OfflineTts +
# vits-melo-tts-zh_en（中文+英文 1 speaker，int8）。模型加载 1.91s 实测——常驻
# 单例不重复加载；首次调用时才加载（延迟加载，避免拖慢 ASR 服务启动）。
_tts_obj = None
_tts_lock = threading.Lock()

def _tts_ensure():
    """加载 MeloTTS（常驻单例）。返回 OfflineTts 实例或 None（加载失败不挡主链）。"""
    global _tts_obj
    if _tts_obj is not None:
        return _tts_obj
    with _tts_lock:
        if _tts_obj is not None:
            return _tts_obj
        try:
            import sherpa_onnx
            d = os.path.join(MODELS_ROOT, "tts", "melo")
            model_p = os.path.join(d, "model.int8.onnx")
            if not os.path.isfile(model_p):
                log("MeloTTS model missing: " + model_p)
                return None
            vits = sherpa_onnx.OfflineTtsVitsModelConfig(
                model=model_p,
                tokens=os.path.join(d, "tokens.txt"),
                lexicon=os.path.join(d, "lexicon.txt"),
                data_dir=d,
                noise_scale=0.667, noise_scale_w=0.8, length_scale=1.0,
            )
            cfg = sherpa_onnx.OfflineTtsConfig(
                model=sherpa_onnx.OfflineTtsModelConfig(vits=vits),
                rule_fsts=",".join(os.path.join(d, f) for f in
                    ("phone.fst", "new_heteronym.fst", "number.fst", "date.fst")),
                max_num_sentences=1,
            )
            t0 = time.time()
            _tts_obj = sherpa_onnx.OfflineTts(cfg)
            log("MeloTTS loaded in %.2fs" % (time.time() - t0))
            return _tts_obj
        except Exception as e:  # noqa: BLE001
            log("MeloTTS load fail: %r" % e)
            return None


def models_ready(root: str = None):
    """八件齐装检查：返回缺失相对路径列表（空=齐）。存在+字节>0 即算。"""
    r = root or MODELS_ROOT
    missing = []
    for rel in EIGHT_PIECES:
        p = os.path.join(r, rel)
        try:
            if not (os.path.exists(p) and os.path.getsize(p) > 0):
                missing.append(rel)
        except OSError:
            missing.append(rel)
    return missing

# ---------------------------------------------------------------- model downloader
# 八件下载源（2026-12-23 考证，依据=12-21 凌晨下载战役会话实录 + 当日 HEAD/GET 字节对账，
# 无一件现编）：
#  - ASR 两件：ModelScope pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue API 直链
#    （12-21 走通源，HEAD Content-Length 逐字节一致；hf-mirror 当日全域超时，今天仍不通）
#  - campplus_sv_zh-cn_16k-common：gh-proxy → GitHub sherpa-onnx release
#    speaker-recongition-models（官方拼写错误 tag），12-21 走通源，HEAD 28,281,139 对上
#  - punct：gh-proxy → GitHub release punctuation-models 的 int8 tar.bz2（64,717,756B，
#    解包抽 model.int8.onnx=75,519,198；12-21 实录解包落位；tar Accept-Ranges: bytes 已验）
#  - silero/ten-vad/3dspeaker_advanced/gtcrn：本地源=SV-Keyboard 仓 assets 正本
#    （12-21 实录"assets 有正本另路复制就位"；四件 SHA 与部署件逐字节一致已验；
#     远端 v5 系字节不匹配 2204103!=643854，绝不混用）
DL_SOURCES = {
    "asr/sense-voice-small-int8/model.int8.onnx": {
        "urls": ["https://www.modelscope.cn/api/v1/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/repo?Revision=master&FilePath=model.int8.onnx"],
        "expect_bytes": 239233841},
    "asr/sense-voice-small-int8/tokens.txt": {
        "urls": ["https://www.modelscope.cn/api/v1/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/repo?Revision=master&FilePath=tokens.txt"],
        "expect_bytes": 315894},
    "speaker/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx": {
        "urls": ["local:/sdcard/1/dsh/src/SV-Keyboard/SV-Keyboard-main/app/src/main/assets/campp/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"],
        "expect_bytes": 28281164},
    "speaker/campplus_sv_zh-cn_16k-common.onnx": {
        "urls": ["https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"],
        "expect_bytes": 28281139},
    "vad/silero_vad.onnx": {
        "urls": ["local:/sdcard/1/dsh/src/SV-Keyboard/SV-Keyboard-main/app/src/main/assets/vad/silero_vad.onnx"],
        "expect_bytes": 643854},
    "vad/ten-vad.onnx": {
        "urls": ["local:/sdcard/1/dsh/src/SV-Keyboard/SV-Keyboard-main/app/src/main/assets/vad/ten-vad.onnx"],
        "expect_bytes": 332211},
    "punct/model.int8.onnx": {
        "urls": ["tar+https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/punctuation-models/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8.tar.bz2"],
        "expect_bytes": 75519198},
    "denoiser/gtcrn_simple.onnx": {
        "urls": ["local:/sdcard/1/dsh/src/SV-Keyboard/SV-Keyboard-main/app/src/main/assets/denoiser/gtcrn_simple.onnx"],
        "expect_bytes": 535638},
    # 流式 zipformer 双语 int8（2026-12-23 考证：hf-mirror 当日恢复可用，HEAD 逐件对账；
    # 12-21 当日超时的结论只对当时成立，源可用性随时间变化，考证结论要带日期）。
    # 选型理由：int8 与现役 SenseVoice int8 同精度档、双语 zh-en 对齐场景、189MB 体积
    # 可控（fp32 tar 511MB 的 37%）。与现役 sense-voice 并存不覆盖，二期切流式零等待。
    "asr/streaming-zipformer/encoder-epoch-99-avg-1.int8.onnx": {
        "urls": ["https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20/resolve/main/encoder-epoch-99-avg-1.int8.onnx"],
        "expect_bytes": 181895032},
    "asr/streaming-zipformer/decoder-epoch-99-avg-1.int8.onnx": {
        "urls": ["https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20/resolve/main/decoder-epoch-99-avg-1.int8.onnx"],
        "expect_bytes": 13091040},
    "asr/streaming-zipformer/joiner-epoch-99-avg-1.int8.onnx": {
        "urls": ["https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20/resolve/main/joiner-epoch-99-avg-1.int8.onnx"],
        "expect_bytes": 3228404},
    "asr/streaming-zipformer/tokens.txt": {
        "urls": ["https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20/resolve/main/tokens.txt"],
        "expect_bytes": 56317},
    # MeloTTS（TTS 备货，李浩令"放个melotTS试试吧，先把模型卸上"）：sherpa-onnx 官方
    # vits-melo-tts-zh_en（中文+英文 1 speaker，int8 与现役 SenseVoice int8 同精度档）。
    # 2026-12-23 考证：hf-mirror 仓 csukuangfj/vits-melo-tts-zh_en 在，7 件 HEAD/GET 对账
    # （51.3MB+6.8MB lexicon=58MB 量级）；不接服务端功能，仅备货。
    "tts/melo/model.int8.onnx": {
        "urls": ["https://hf-mirror.com/csukuangfj/vits-melo-tts-zh_en/resolve/main/model.int8.onnx"],
        "expect_bytes": 53517430},
    "tts/melo/tokens.txt": {
        "urls": ["https://hf-mirror.com/csukuangfj/vits-melo-tts-zh_en/resolve/main/tokens.txt"],
        "expect_bytes": 655},
    "tts/melo/lexicon.txt": {
        "urls": ["https://hf-mirror.com/csukuangfj/vits-melo-tts-zh_en/resolve/main/lexicon.txt"],
        "expect_bytes": 6837671},
    "tts/melo/phone.fst": {
        "urls": ["https://hf-mirror.com/csukuangfj/vits-melo-tts-zh_en/resolve/main/phone.fst"],
        "expect_bytes": 88630},
    "tts/melo/new_heteronym.fst": {
        "urls": ["https://hf-mirror.com/csukuangfj/vits-melo-tts-zh_en/resolve/main/new_heteronym.fst"],
        "expect_bytes": 21974},
    "tts/melo/number.fst": {
        "urls": ["https://hf-mirror.com/csukuangfj/vits-melo-tts-zh_en/resolve/main/number.fst"],
        "expect_bytes": 64482},
    "tts/melo/date.fst": {
        "urls": ["https://hf-mirror.com/csukuangfj/vits-melo-tts-zh_en/resolve/main/date.fst"],
        "expect_bytes": 59154},
}
_DL_UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36"}

_dl_state = {"running": False, "total": 0, "done": 0, "current": "",
             "currentPct": 0, "failed": [], "log": []}
_dl_lock = threading.Lock()

_bargein = {"on": False}  # 插话模式开关（2026-12-23 定案）：前端 /voice/config 热切换，
                          # /asr 每请求读，免重启免环境变量；与 VF_WAKE_MODE env 兼容（env 设
                          # gate_steer 时仍生效，前端开关+env 任一满足即开）
_bargein_lock = threading.Lock()


def _dl_progress_update(**kw):
    with _dl_lock:
        _dl_state.update(kw)


def _dl_log(msg):
    log("DL: " + msg)
    with _dl_lock:
        _dl_state["log"] = (_dl_state["log"] + [msg])[-30:]


def _dl_fetch_to_part(url, part_path, resume_from=0):
    """流式下载到 .part（支持 Range 续传）。返回服务器总字节（未知 None）。"""
    headers = dict(_DL_UA)
    if resume_from > 0:
        headers["Range"] = "bytes=%d-" % resume_from
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=60) as r:
        cl = r.headers.get("Content-Length")
        total = int(cl) + resume_from if (cl and resume_from > 0 and r.status == 206) else (int(cl) if cl else None)
        mode = "ab" if (resume_from > 0 and r.status == 206) else "wb"
        got = resume_from if mode == "ab" else 0
        with open(part_path, mode) as f:
            while True:
                chunk = r.read(1 << 16)
                if not chunk:
                    break
                f.write(chunk)
                got += len(chunk)
                if total:
                    _dl_progress_update(currentPct=min(100, int(got * 100 / total)))
        return total


def _dl_one(rel, target_root):
    """下载/拷贝单件到 target_root/rel。走 DL_SOURCES 源序，字节数对上才原子改名。"""
    spec = DL_SOURCES[rel]
    dest = os.path.join(target_root, rel)
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    expect = spec["expect_bytes"]
    _dl_progress_update(current=rel, currentPct=0)
    for src in spec["urls"]:
        try:
            if src.startswith("local:"):
                srcp = src[6:]
                if not os.path.exists(srcp):
                    raise RuntimeError("local source missing: " + srcp)
                if os.path.getsize(srcp) != expect:
                    raise RuntimeError("local bytes %d != expect %d" % (os.path.getsize(srcp), expect))
                tmp = dest + ".part"
                with open(srcp, "rb") as fi, open(tmp, "wb") as fo:
                    while True:
                        chunk = fi.read(1 << 16)
                        if not chunk:
                            break
                        fo.write(chunk)
                os.replace(tmp, dest)
                _dl_progress_update(done=_dl_state["done"] + 1, current="", currentPct=100)
                return True
            if src.startswith("tar+"):
                # tar.bz2 包：下到 .part → tarfile 解包找 model.int8.onnx → 校验字节 → 落位
                import tarfile
                tmp = dest + ".part"
                total = _dl_fetch_to_part(src[4:], tmp, 0)
                size_now = os.path.getsize(tmp)
                if total is not None and size_now != total:
                    raise RuntimeError("tar bytes %d != server %d" % (size_now, total))
                _dl_log("tar downloaded %d, extracting..." % size_now)
                with tarfile.open(tmp, "r:bz2") as tf:
                    cand = [m for m in tf.getmembers()
                            if m.isfile() and os.path.basename(m.name) == "model.int8.onnx"]
                    if not cand:
                        raise RuntimeError("model.int8.onnx not found in tar")
                    big = max(cand, key=lambda m: m.size)
                    data = tf.extractfile(big).read()
                os.remove(tmp)
                if len(data) != expect:
                    raise RuntimeError("extracted %d != expect %d" % (len(data), expect))
                with open(dest + ".dl", "wb") as f:
                    f.write(data)
                os.replace(dest + ".dl", dest)
                _dl_progress_update(done=_dl_state["done"] + 1, current="", currentPct=100)
                return True
            # 普通 http(s) 直链：Range 断点续传，字节数对上才 rename
            tmp = dest + ".part"
            resume = os.path.getsize(tmp) if os.path.exists(tmp) else 0
            total = _dl_fetch_to_part(src, tmp, resume)
            size_now = os.path.getsize(tmp)
            if total is not None and size_now != total:
                raise RuntimeError("bytes %d != server total %d" % (size_now, total))
            if size_now != expect:
                raise RuntimeError("bytes %d != expect %d" % (size_now, expect))
            os.replace(tmp, dest)
            _dl_progress_update(done=_dl_state["done"] + 1, current="", currentPct=100)
            return True
        except Exception as e:  # noqa: BLE001
            _dl_log("source failed for %s: %r" % (rel[:48], e))
            continue
    with _dl_lock:
        _dl_state["failed"] = _dl_state["failed"] + [rel]
        _dl_state["done"] = _dl_state["done"] + 1
    return False


def _dl_worker(rels, target_root):
    """后台串行下载线程主体：先磁盘空间检查（需求+500MB 余量），逐件下载。"""
    try:
        need = sum(spec["expect_bytes"] for rel, spec in DL_SOURCES.items()
                   if rel in rels and not (os.path.exists(os.path.join(target_root, rel))
                                           and os.path.getsize(os.path.join(target_root, rel)) == spec["expect_bytes"]))
        if need:
            st = os.statvfs(target_root)
            free_mb = st.f_bavail * st.f_frsize / 1048576
            if free_mb < need / 1048576 + 500:
                with _dl_lock:
                    _dl_state["failed"] = ["<disk:free %.0fMB need %.0fMB>" % (free_mb, need / 1048576)]
                _dl_log("disk low: free %.0fMB < need %.0fMB + 500 reserve" % (free_mb, need / 1048576))
                return
        for rel in rels:
            spec = DL_SOURCES[rel]
            dest = os.path.join(target_root, rel)
            if os.path.exists(dest) and os.path.getsize(dest) == spec["expect_bytes"]:
                _dl_progress_update(done=_dl_state["done"] + 1)
                continue
            _dl_one(rel, target_root)
    finally:
        _dl_progress_update(running=False, current="")
        _dl_log("download batch finished (done=%d failed=%r)" % (_dl_state["done"], _dl_state["failed"]))


def api_models_download(body):
    """POST /models/download {dir?, items?}: 对缺失件（按 expect 字节口径）串行下载。防重入。
    items 缺省=EIGHT_PIECES（八件齐装口径）；传 items=["asr/streaming-zipformer/..."] 可
    指定额外件（如流式模型四件，与现役 sense-voice 并存不覆盖）。"""
    d = str((body or {}).get("dir") or "").strip() or MODELS_ROOT
    if not os.path.isdir(d):
        return {"ok": False, "error": "目录不存在: " + d}
    items = (body or {}).get("items") or EIGHT_PIECES
    unknown = [r for r in items if r not in DL_SOURCES]
    if unknown:
        return {"ok": False, "error": "未知模型件: " + ", ".join(unknown)}
    missing = [rel for rel in items
               if not (os.path.exists(os.path.join(d, rel))
                       and os.path.getsize(os.path.join(d, rel)) == DL_SOURCES[rel]["expect_bytes"])]
    if not missing:
        return {"ok": True, "state": "ready", "missing": [], "message": "八件已齐，无需下载"}
    with _dl_lock:
        if _dl_state["running"]:
            return {"ok": True, "state": "running", "message": "已有下载批在跑",
                    "progress": {k: _dl_state[k] for k in ("total", "done", "current", "currentPct", "failed")}}
        _dl_state.update({"running": True, "total": len(missing), "done": 0,
                          "current": "", "currentPct": 0, "failed": [], "log": []})
    threading.Thread(target=_dl_worker, args=(missing, d), daemon=True).start()
    return {"ok": True, "state": "started", "missing": missing,
            "message": "开始下载 %d 件（串行，进度见 GET /models/download/progress）" % len(missing)}


def api_models_download_progress():
    """GET /models/download/progress: 当前批进度快照。"""
    with _dl_lock:
        snap = {k: _dl_state[k] for k in ("running", "total", "done", "current", "currentPct", "failed")}
        snap["logTail"] = _dl_state["log"][-5:]
    return snap


class ASR:
    def __init__(self):
        self.rec = None
        self.lock = threading.Lock()  # sherpa decode 串行化（单请求 ~200ms，足够）

    def ensure(self):
        if self.rec is not None:
            return
        import sherpa_onnx  # 延迟导入，让 --no-preload 时不阻塞启动
        t0 = time.time()
        self.rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=ASR_MODEL,
            tokens=ASR_TOKENS,
            use_itn=True,
            num_threads=2,
            debug=0,
        )
        log("ASR model loaded in %.2fs" % (time.time() - t0))

    def transcribe_pcm(self, pcm16_bytes: bytes, sample_rate: int = 16000):
        """pcm16_bytes: 16bit LE 单声道。返回 (text, elapsed_ms)。"""
        import numpy as np
        self.ensure()
        samples = np.frombuffer(pcm16_bytes, dtype="<i2").astype(np.float32) / 32768.0
        if sample_rate != 16000:  # 线性插值重采样兜底
            n_out = int(len(samples) * 16000 / sample_rate)
            x_old = np.linspace(0.0, 1.0, len(samples), endpoint=False)
            x_new = np.linspace(0.0, 1.0, n_out, endpoint=False)
            samples = np.interp(x_new, x_old, samples).astype(np.float32)
        t0 = time.time()
        with self.lock:
            s = self.rec.create_stream()
            s.accept_waveform(16000, samples)
            self.rec.decode_stream(s)
            text = clean_text(s.result.text)
        return text, int((time.time() - t0) * 1000)

ASR_CORE = ASR()

# TTS 播放状态（12:44 回环单）：由 3092 页面 TTS 客户端 POST 汇报，本页面 GET 轮询。
# {speaking: bool, ts: 汇报时刻}——30s 内无心跳视为已结束（防页面关掉后卡在 speaking）。
TTS_STATE = {"speaking": False, "ts": 0.0, "src": ""}

# ---------------------------------------------------------------- WAV parse
def parse_wav(body: bytes):
    """严格但宽容地解析 WAV：返回 (pcm16 bytes, sample_rate, channels, bits)。
    兼容 Leading garbage（某些浏览器/工具会在 RIFF 前垫字节）。"""
    idx = body.find(b"RIFF")
    if idx < 0:
        raise ValueError("not a RIFF wav")
    if len(body) - idx < 44:
        raise ValueError("wav too short")
    # 手动解析 chunks
    pos = idx + 12  # 跳过 RIFF + size + WAVE
    fmt = None
    data = None
    while pos + 8 <= len(body):
        cid = body[pos:pos + 4]
        (sz,) = struct.unpack("<I", body[pos + 4:pos + 8])
        payload = body[pos + 8:pos + 8 + sz]
        if cid == b"fmt ":
            audio_fmt, ch, rate, _byte_rate, _align, bits = struct.unpack(
                "<HHIIHH", payload[:16])
            fmt = (audio_fmt, ch, rate, bits)
        elif cid == b"data":
            data = payload
        pos += 8 + sz + (sz & 1)  # chunk 按字对齐
    if not fmt or data is None:
        raise ValueError("bad wav chunks")
    audio_fmt, ch, rate, bits = fmt
    if audio_fmt not in (1, 3):  # PCM / IEEE float
        raise ValueError("unsupported audio format %d" % audio_fmt)
    if bits not in (16, 32):
        raise ValueError("unsupported bit depth %d" % bits)
    return data, rate, ch, bits

def to_pcm16(body: bytes):
    """任意受支持的 WAV -> (pcm16 bytes, rate)。多声道混为单声道（取均值）。"""
    data, rate, ch, bits = parse_wav(body)
    import numpy as np
    if bits == 16:
        arr = np.frombuffer(data[: len(data) - (len(data) % 2)], dtype="<i2")
    else:
        f = np.frombuffer(data[: len(data) - (len(data) % 4)], dtype="<f4")
        arr = np.clip(f, -1.0, 1.0)
        arr = (arr * 32767).astype("<i2")
    if ch > 1:
        arr = arr[: len(arr) - (len(arr) % ch)].reshape(-1, ch).mean(axis=1).astype("<i2")
    return arr.tobytes(), rate

# ---------------------------------------------------------------- history cache
# 历史语音缓存（08:16 声纹 UX 单）：过 VAD 的段落滚动留存，"历史语音标记为声纹"用。
# 保留策略：最近 50 段或 24h 取小；目录 voice-freehands/history/（README 说明）。
HISTORY_DIR = os.path.join(ROOT, "history")
HISTORY_MAX_COUNT = 50
HISTORY_MAX_AGE_S = 24 * 3600
_history_lock = threading.Lock()
def api_models_browse(path):
    """GET /models/browse?path=…：列子目录（点选式目录浏览的后端）。
    安全边界：手机只允许 /sdcard 下（防穿越）；PC 允许任意盘符下的目录。
    path 空/哨兵 → PC 返回盘符列表层（dirs=盘符，parent=None）；手机仍默认 /sdcard。
    返回子目录名列表（不含文件）+ 当前路径 + parent（上一级）。"""
    p = (path or "").strip()
    # PC 盘符列表层：path 为空 或等于哨兵 → 返回所有存在盘符作为目录项（parent=null）。
    # 手机（POSIX）不进这一层，path 空仍默认 /sdcard，语义不变。
    if os.name == "nt" and (p == "" or p == ROOTS_PATH):
        roots = _browse_roots()
        return {"ok": True, "path": ROOTS_PATH, "dirs": roots, "parent": None, "roots": True}
    p = p or DEFAULT_BROWSE_ROOT
    p = os.path.normpath(p)
    if not is_browse_allowed(p):
        return {"ok": False, "error": "只允许浏览 %s 下目录" % DEFAULT_BROWSE_ROOT, "path": p}
    if not os.path.isdir(p):
        return {"ok": False, "error": "目录不存在", "path": p}
    dirs = []
    try:
        for name in sorted(os.listdir(p)):
            fp = os.path.join(p, name)
            try:
                if os.path.isdir(fp) and not os.path.islink(fp):
                    dirs.append(name)
            except OSError:
                pass
    except OSError as e:
        return {"ok": False, "error": str(e), "path": p}
    # 盘根（如 C:\、D:\）的"上一级"回到盘符列表层（Windows）；子目录上一级为父目录。
    # POSIX 保持原语义：/sdcard 的上一级为 None，其余取父目录。
    if os.name == "nt":
        d = os.path.dirname(p)
        parent = d if (d and d != p) else ROOTS_PATH
    else:
        parent = None if p == DEFAULT_BROWSE_ROOT else os.path.dirname(p)
    return {"ok": True, "path": p, "dirs": dirs, "parent": parent}



def save_history(pcm: bytes, rate: int, text: str, ms: int, gate_score=None, speaker=None, vad=None):
    os.makedirs(HISTORY_DIR, exist_ok=True)
    with _history_lock:
        now = time.time()
        # sid 加毫秒：同一秒多段不互相覆盖（测试曾同秒 53 连发只剩 2 段的教训）
        sid = time.strftime("%Y%m%d-%H%M%S") + ("-%03d" % int(now * 1000 % 1000))
        wav_path = os.path.join(HISTORY_DIR, "%s.wav" % sid)
        with open(wav_path, "wb") as f:
            f.write(make_wav(pcm, rate))
        meta = {"id": sid, "ts": time.strftime("%Y-%m-%d %H:%M:%S"), "dur": round(len(pcm) / 32000.0, 2),
                "text": text[:60], "ms": ms, "score": gate_score, "pool": "review",
                "speaker": speaker}
        if vad:
            meta["vad"] = vad  # 双层 VAD 切点元数据 {start, end}（相对段起点秒）
        with open(os.path.join(HISTORY_DIR, "%s.json" % sid), "w", encoding="utf-8") as f:
            json.dump(meta, f, ensure_ascii=False)
        # 滚动清理只对 review 池（候选池 pool=candidate 独立保留不滚动，08:17 双池定案）
        _roll_history(now)


def _roll_history(now=None):
    now = now or time.time()
    entries = [fn for fn in os.listdir(HISTORY_DIR) if fn.endswith(".json")]
    review = []
    for fn in entries:
        try:
            with open(os.path.join(HISTORY_DIR, fn), encoding="utf-8") as f:
                m = json.load(f)
            if m.get("pool") == "candidate":
                continue  # 候选池独立保留
            if now - time.mktime(time.strptime(m["ts"], "%Y-%m-%d %H:%M:%S")) > HISTORY_MAX_AGE_S:
                _drop_history(fn[:-5])  # 24h 到期
                continue
            review.append(fn)
        except (OSError, ValueError, KeyError):
            continue
    while len(review) > HISTORY_MAX_COUNT:
        review.sort()
        _drop_history(review.pop(0)[:-5])


def list_history():
    """历史段清单（双池分列）。返回 {review:[...], candidate:[...]}，新→旧。"""
    out = {"review": [], "candidate": []}
    if not os.path.isdir(HISTORY_DIR):
        return out
    for fn in os.listdir(HISTORY_DIR):
        if not fn.endswith(".json"):
            continue
        try:
            with open(os.path.join(HISTORY_DIR, fn), encoding="utf-8") as f:
                m = json.load(f)
            m["hasWav"] = os.path.exists(os.path.join(HISTORY_DIR, fn[:-5] + ".wav"))
            out.setdefault(m.get("pool", "review"), []).append(m)
        except (OSError, ValueError):
            continue
    for k in out:
        out[k].sort(key=lambda x: x.get("ts", ""), reverse=True)
    return out


def set_history_pool(sid, pool):
    """段在 review/candidate 两池间移动。"""
    if pool not in ("review", "candidate"):
        raise ValueError("pool must be review|candidate")
    path = os.path.join(HISTORY_DIR, "%s.json" % sid)
    with open(path, encoding="utf-8") as f:
        m = json.load(f)
    m["pool"] = pool
    with open(path, "w", encoding="utf-8") as f:
        json.dump(m, f, ensure_ascii=False)
    if pool == "review":
        _roll_history()
    return m


def read_history_wav(sid):
    path = os.path.join(HISTORY_DIR, "%s.wav" % sid)
    with open(path, "rb") as f:
        return f.read()


def read_history_path(sid):
    """history/ 里 wav 的磁盘路径（供移池/移动用）。"""
    return os.path.join(HISTORY_DIR, "%s.wav" % sid)


SPEAKER_REFS_DIR = os.path.join(ROOT, "speaker_refs")


def list_speaker_refs(speaker: str):
    d = os.path.join(SPEAKER_REFS_DIR, speaker)
    if not os.path.isdir(d):
        return []
    return sorted(fn for fn in os.listdir(d) if fn.endswith(".wav"))


def read_speaker_ref(speaker: str, fn: str):
    if "/" in fn or "\\" in fn or ".." in fn:
        raise ValueError("bad ref name")
    path = os.path.join(SPEAKER_REFS_DIR, speaker, fn)
    with open(path, "rb") as f:
        return f.read()


def delete_speaker_ref(speaker: str, fn: str):
    if "/" in fn or "\\" in fn or ".." in fn:
        raise ValueError("bad ref name")
    try:
        os.remove(os.path.join(SPEAKER_REFS_DIR, speaker, fn))
    except OSError:
        pass


def rename_speaker_refs(speaker_old: str, speaker_new: str):
    """改名时同步搬 speaker_refs/<旧名> → <新名>（10:24 改名单）。"""
    if not speaker_old or not speaker_new or speaker_old == speaker_new:
        return
    d_old = os.path.join(SPEAKER_REFS_DIR, speaker_old)
    d_new = os.path.join(SPEAKER_REFS_DIR, speaker_new)
    if not os.path.isdir(d_old):
        return
    if os.path.isdir(d_new):
        raise ValueError("speaker_refs 已有同名目录：%s" % speaker_new)
    os.makedirs(os.path.dirname(d_new), exist_ok=True)
    os.rename(d_old, d_new)


def delete_speaker_refs_all(speaker: str):
    d = os.path.join(SPEAKER_REFS_DIR, speaker)
    if os.path.isdir(d):
        for fn in os.listdir(d):
            try:
                os.remove(os.path.join(d, fn))
            except OSError:
                pass
        try:
            os.rmdir(d)
        except OSError:
            pass


def _drop_history(sid):
    for ext in (".wav", ".json"):
        try:
            os.remove(os.path.join(HISTORY_DIR, sid + ext))
        except OSError:
            pass


def make_wav(pcm: bytes, rate: int) -> bytes:
    import io
    buf = io.BytesIO()
    w = wave.open(buf, "wb")
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(rate)
    w.writeframes(pcm)
    w.close()
    return buf.getvalue()

# ---------------------------------------------------------------- deliver (3092)
# 引擎投递通道：POST JSON 到 DSH Web GUI 同源 HTTP API（详见 README/LOG）。
ENGINE_BASE = "http://127.0.0.1:3092"
_deliver_impl = None  # 由 retriever 取证后注入；见 deliver.py

def deliver_text(text: str, mode: str = "queue"):
    """投递包装（二期段3 起支持 mode：queue=排队 / steer=插话打断当前回复）。"""
    global _deliver_impl
    if _deliver_impl is None:
        import deliver  # 同目录 deliver.py
        _deliver_impl = deliver.deliver_text
    return _deliver_impl(text, mode=mode)

# ---------------------------------------------------------------- HTTP
MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".wasm": "application/wasm",
    ".onnx": "application/octet-stream",
    ".css": "text/css; charset=utf-8",
    ".png": "image/png",
}

class Handler(BaseHTTPRequestHandler):
    server_version = "voice-freehands/0.1"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 静音默认 stderr 行，统一走 log()
        log("%s %s" % (self.address_string(), fmt % args))

    # ---- helpers
    def _send(self, code, body: bytes, ctype: str, extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code, obj):
        self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"),
                   "application/json; charset=utf-8")

    def _read_body(self) -> bytes:
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0:
            raise ValueError("empty body")
        if n > 20 * 1024 * 1024:
            raise ValueError("body too large (>20MB)")
        return self.rfile.read(n)

    def _serve_file(self, path, fallback_type="application/octet-stream"):
        try:
            with open(path, "rb") as f:
                data = f.read()
        except OSError:
            self._json(404, {"error": "not found"})
            return
        ext = os.path.splitext(path)[1].lower()
        ctype = MIME.get(ext, fallback_type)
        self._send(200, data, ctype,
                   {"Cache-Control": "no-cache" if ext == ".html" else "max-age=3600"})

    # ---- routes
    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "86400")
        self.end_headers()

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path in ("/", "/index.html"):
            self._serve_file(os.path.join(ROOT, "index.html"))
        elif path == "/health":
            self._json(200, {"ok": True, "asrLoaded": ASR_CORE.rec is not None,
                             "model": "sense-voice-small-int8",
                             "modelsRoot": MODELS_ROOT,
                             "ready": models_ready(),
                             "modelCount": "%d/8" % sum(
                                 1 for _p in EIGHT_PIECES
                                 if os.path.exists(os.path.join(MODELS_ROOT, _p)))})
        elif path == "/models/check":
            # 模型目录切换校验（2026-12-23 定案）：GET ?dir=绝对路径 → 八件齐装检查，
            # 空 dir=默认根。只读不改任何东西，前端切换前预检用。
            try:
                qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
                d = (qs.get("dir", [""])[0] or "").strip() or MODELS_ROOT
                if not os.path.isdir(d):
                    self._json(200, {"ok": True, "dir": d, "missing": EIGHT_PIECES,
                                     "error": "目录不存在"})
                else:
                    self._json(200, {"ok": True, "dir": d, "missing": models_ready(d)})
            except Exception as e:
                self._json(400, {"ok": False, "error": str(e)})
        elif path == "/voice/config":
            # 插话模式读（2026-12-23）：GET 返回当前内存态
            with _bargein_lock:
                self._json(200, {"ok": True, "bargein": _bargein["on"]})
        elif path == "/tts/ready":
            # 本地TTS 就绪检查（2026-12-23 新用户全自动拉取）：七件齐+模型可加载
            d = os.path.join(MODELS_ROOT, "tts", "melo")
            need = ["model.int8.onnx", "tokens.txt", "lexicon.txt",
                    "phone.fst", "new_heteronym.fst", "number.fst", "date.fst"]
            missing = [f for f in need
                       if not (os.path.exists(os.path.join(d, f))
                               and os.path.getsize(os.path.join(d, f)) > 0)]
            self._json(200, {"ok": True, "ready": not missing, "missing": missing,
                             "loaded": _tts_obj is not None, "dir": d})
        elif path == "/models/browse":
            qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            self._json(200, api_models_browse(qs.get("path", [""])[0]))
        elif path == "/models/apply":
            self._json(501, {"ok": False, "error": "apply 走 POST"})
        elif path == "/models/download/progress":
            self._json(200, api_models_download_progress())
        elif path == "/tts-state":
            # TTS 播放状态（12:44 回环单）：3092 页面 TTS 客户端在播放起止时 POST 过来，
            # 本页面轮询读取 → 朗读期间暂停采集（半双工防蓝牙耳机回录自问自答）。
            # CORS：3092 页面跨端口调用，必须放 Access-Control-Allow-Origin（_send 已带 *）。
            try:
                self._json(200, TTS_STATE)
            except Exception as e:
                self._json(500, {"error": str(e)})
        elif path == "/speaker/recent":
            # 最近 N 条 gate 判定（内存环形缓冲，重启清空），给管理页调参对照：/speaker/recent?n=5
            try:
                q = self.path.split("?", 1)
                n = 5
                if len(q) == 2:
                    for kv in q[1].split("&"):
                        if kv.startswith("n="):
                            n = int(kv[2:])
                self._json(200, speaker_gate.recent(n))
            except Exception as e:
                self._json(400, {"error": str(e)})
        elif path == "/speaker/state":
            try:
                self._json(200, speaker_gate.read_state())
            except Exception as e:
                self._json(500, {"error": str(e)})
        elif path == "/history":
            try:
                self._json(200, list_history())
            except Exception as e:
                self._json(500, {"error": str(e)})
        elif path.startswith("/history/wav/"):
            try:
                sid = path[len("/history/wav/"):]
                if not sid or "/" in sid or "\\" in sid or ".." in sid:
                    raise ValueError("bad sid")
                self._send(200, read_history_wav(sid), "audio/wav")
            except Exception as e:
                self._json(404, {"error": str(e)})
        elif path.startswith("/speaker/ref/"):
            # 已归档样本回听（08:58 拍板）：/speaker/ref/<speaker>/<idx 或文件名>
            # 说话人名可含中文：URL 先 unquote（前端 encodeURIComponent）
            try:
                rest = urllib.parse.unquote(path[len("/speaker/ref/"):])
                parts = rest.split("/")
                if len(parts) != 2 or not parts[0] or not parts[1]:
                    raise ValueError("path must be /speaker/ref/<speaker>/<idx|file>")
                speaker, fn = parts[0], parts[1]
                refs = list_speaker_refs(speaker)
                if re.fullmatch(r"\d+", fn):
                    idx = int(fn)
                    if idx >= len(refs):
                        raise ValueError("ref index out of range")
                    fn = refs[idx]
                data = read_speaker_ref(speaker, fn)
                self._send(200, data, "audio/wav")
            except Exception as e:
                self._json(404, {"error": str(e)})
        elif path.startswith("/vendor/"):
            name = os.path.basename(path[len("/vendor/"):])
            self._serve_file(os.path.join(VENDOR_DIR, name))
        else:
            self._json(404, {"error": "no route", "path": path})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        try:
            body = self._read_body()
        except Exception as e:
            self._json(400, {"error": str(e)})
            return
        if path == "/voice/config":
            # 插话模式开关（2026-12-23 定案）：前端语音页"插话模式"开关切换，
            # 内存态热生效免重启。请求体 {bargein: true|false}；无体=读当前态。
            if body:
                try:
                    bj = json.loads(body.decode("utf-8") or "{}")
                    v = bool(bj.get("bargein", False))
                    with _bargein_lock:
                        _bargein["on"] = v
                    log("BARGEIN-SET %s" % v)
                    self._json(200, {"ok": True, "bargein": v})
                    return
                except (ValueError, TypeError):
                    self._json(400, {"ok": False, "error": "bad json"})
                    return
            with _bargein_lock:
                self._json(200, {"ok": True, "bargein": _bargein["on"]})
            return
        if path == "/models/download":
            self._json(200, api_models_download(json.loads(body.decode("utf-8") or "{}") if body else {}))
            return
        if path == "/models/apply":
            # 目录切换落地（2026-12-23 定案，重启带参生效）：校验八件→换 env 重启自己。
            # 生效机制选型=重启带 AIYAYI_MODELS_DIR（不选热切：ASR/gate 提取器进程内
            # 常驻冷加载，热切要给三个模块做卸载重载+并发窗口；重启 4s 内完成且面板
            # 端点同机制，最小且真生效）。实现=os.execve 换 env 原位重生（同端口同脚本）。
            try:
                obj = json.loads(body.decode("utf-8") or "{}")
            except ValueError:
                obj = {}
            d = str(obj.get("dir") or "").strip()
            if d and not os.path.isdir(d):
                self._json(400, {"ok": False, "error": "目录不存在: " + d})
                return
            if d:
                missing = models_ready(d)
                if missing:
                    self._json(400, {"ok": False, "error": "缺 %d 件" % len(missing),
                                     "missing": missing})
                    return
            env = dict(os.environ)
            if d:
                env["AIYAYI_MODELS_DIR"] = d
            else:
                env.pop("AIYAYI_MODELS_DIR", None)  # 空=回落默认（工作区根/models）
            log("MODELS-APPLY dir=%r → execve restart" % (d or "(default)"))
            self._json(200, {"ok": True, "dir": d or MODELS_ROOT, "restarting": True})
            # 给响应留 flush 窗口后原位重生（sys.executable 保证同一解释器）
            threading.Timer(0.5, lambda: os.execve(
                sys.executable, [sys.executable] + sys.argv, env)).start()
            return
        if path == "/tts/synthesize":
            # MeloTTS 离线合成（2026-12-23 接入）：入参 {text} → 返回 audio/wav。
            # 模型常驻单例（首次调用加载 1.91s 实测）。前端朗读链离线分支走这。
            try:
                bj = json.loads(body.decode("utf-8") or "{}")
                text = str(bj.get("text") or "").strip()
            except ValueError:
                self._json(400, {"ok": False, "error": "bad json"})
                return
            if not text:
                self._json(400, {"ok": False, "error": "text required"})
                return
            tts = _tts_ensure()
            if tts is None:
                self._json(500, {"ok": False, "error": "MeloTTS unavailable"})
                return
            try:
                import numpy as np
                t0 = time.time()
                audio = tts.generate(text[:1000])
                samples = np.asarray(audio.samples, dtype=np.float32).ravel()
                sr = int(audio.sample_rate)
                n = int(samples.shape[0])
                rtf = (time.time() - t0) / (n / sr) if n else 0
                pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
                wav_bytes = make_wav(pcm.tobytes(), sr)
                log("TTS-SYNTH ok text30=%r dur=%.2fs rtf=%.2f" % (text[:30], audio.samples.shape[0] / sr, rtf))
                self._send(200, wav_bytes, "audio/wav")
            except Exception as e:  # noqa: BLE001
                self._json(500, {"ok": False, "error": str(e)[:120]})
            return
        if path == "/tts-state":
            # TTS 播放状态汇报（3092 页面 TTS 客户端调）：{"speaking": true|false}
            try:
                obj = json.loads(body.decode("utf-8"))
                old = TTS_STATE["speaking"]
                TTS_STATE["speaking"] = bool(obj.get("speaking"))
                TTS_STATE["ts"] = time.time()
                TTS_STATE["src"] = str(obj.get("src") or "")[:32]
                if TTS_STATE["speaking"] != old:
                    log("TTS-STATE %s (src=%s)" % ("ON→半双工暂停采集" if TTS_STATE["speaking"] else "OFF→恢复", TTS_STATE["src"]))
                self._json(200, {"ok": True})
            except Exception as e:
                self._json(400, {"error": str(e)})
        elif path == "/asr":
            try:
                pcm, rate = to_pcm16(body)
                # 声纹门禁（专注模式默认开）：非主人声连 /asr 都不打，直接 403
                prof_raw = None
                try:
                    with open(speaker_gate.PROFILE_PATH, encoding="utf-8") as _f:
                        prof_raw = json.load(_f)
                except (OSError, ValueError):
                    prof_raw = None
                gate_enabled = bool((prof_raw or {}).get("enabled", True))
                # TenVAD 段结构复核（11:20 立项路 A，11:25 实测落地）：在 CAM++ 之前，
                # 过滤结构不完整/短伪段（零痕迹）。VF_TENVAD_ENABLE=0 可关（默认开）。
                # 边界（11:25 实测）：拦短伪段/断半段；真·人声杂音（TV/家人）它和 silero
                # 一样拦不住，靠 CAM++；真嗓零误杀（16/16 历史段，thr=0.4 同链口径）。
                tenvad_on = os.environ.get("VF_TENVAD_ENABLE", "1") not in ("0", "false", "False")
                if tenvad_on:
                    t0 = time.time()
                    try:
                        tv = tenvad_check.check_segment(pcm)
                    except Exception as te:  # noqa: BLE001  复核故障不拦主链
                        log("TENVAD-ERROR fail-open: %r" % te)
                        tv = {"pass": True, "speech_sec": 0.0, "segs": 0, "error": str(te)}
                    if not tv.get("pass"):
                        log("TENVAD-DROP speech=%.2fs segs=%d dur=%.1fs in=%dB (%.0fms)"
                            % (tv.get("speech_sec", 0.0), tv.get("segs", 0),
                               len(pcm) / 32000.0, len(body), (time.time() - t0) * 1000))
                        self._json(403, {"rejected": "tenvad",
                                         "speech_sec": tv.get("speech_sec", 0.0),
                                         "segs": tv.get("segs", 0),
                                         "hint": "no_speech_structure"})
                        return
                    log("TENVAD-PASS speech=%.2fs segs=%d (%.0fms)"
                        % (tv.get("speech_sec", 0.0), tv.get("segs", 0), (time.time() - t0) * 1000))
                if gate_enabled:
                    g = speaker_gate.gate(pcm, rate)
                    if g["decision"] == "rejected":
                        log("VOICE-GATE 403 score=%s thr=%s model=%s"
                            % (g["score"], g["threshold"], g["model"]))
                        self._json(403, {"rejected": "voice", "score": g["score"],
                                         "threshold": g["threshold"], "hint": g.get("hint")})
                        return
                    if g["decision"] == "no-profile":
                        # 未注册：放行但带提示（避免锁死主人），前端状态行提示去注册
                        log("VOICE-GATE no-profile, pass-through")
                        pcm_gate_hint = True
                    else:
                        log("VOICE-GATE pass score=%s thr=%s speaker=%r"
                            % (g["score"], g["threshold"], g.get("speaker")))
                text, ms = ASR_CORE.transcribe_pcm(pcm, rate)
                dur = len(pcm) / 32000.0
                # 历史缓存（08:16 声纹 UX 升级单）：过 VAD 的段落滚动留存，给"历史语音标记为声纹"用
                try:
                    _vad_hdr = {}
                    try:
                        _vs = self.headers.get("X-VAD-Start")
                        _ve = self.headers.get("X-VAD-End")
                        if _vs and _ve:
                            _vad_hdr = {"start": float(_vs), "end": float(_ve)}
                    except (ValueError, TypeError):
                        _vad_hdr = {}
                    save_history(pcm, rate, text, ms, gate_score=(
                        g.get("score") if gate_enabled else None),
                        speaker=(g.get("speaker") if gate_enabled else None),
                        vad=_vad_hdr or None)
                except Exception as he:  # 缓存失败不影响主链
                    log("HISTORY save fail: %r" % he)
                # 五件套①：访问日志（07:16 定位轮）——时间/字节/时长/耗时/文本前30/HTTP码
                log("ASR 200 in=%dB dur=%.1fs %dHz ms=%d text30=%r"
                    % (len(body), dur, rate, ms, text[:30]))
                resp = {"text": text, "ms": ms}
                if gate_enabled:
                    # 09:52 多 focus 身份：pass 时带说话人（投递前缀用）
                    if g.get("speaker"):
                        resp["speaker"] = g.get("speaker")
                        resp["gateScore"] = g.get("score")
                    if g.get("decision") == "no-profile":
                        resp["noProfile"] = True
                self._json(200, resp)
            except Exception as e:
                log("ASR 500 in=%dB err=%r" % (len(body), e))
                self._json(500, {"error": str(e)})
        elif path == "/speaker/enroll":
            try:
                obj = json.loads(body.decode("utf-8"))
                label = str(obj.get("label") or "")
                pcm, rate = to_pcm16(__import__("base64").b64decode(obj.get("wavB64") or b""))
                res = speaker_gate.enroll(pcm, label, rate)
                log("SPEAKER-ENROLL label=%r total=%s dim=%s" % (label, res["total"], res["dim"]))
                self._json(200, {"ok": True, "enrolled": res})
            except Exception as e:
                log("SPEAKER-ENROLL fail: %r" % e)
                self._json(500, {"error": str(e)})
        elif path == "/speaker/state":
            try:
                self._json(200, speaker_gate.read_state())
            except Exception as e:
                self._json(500, {"error": str(e)})
        elif path == "/speaker/config":
            try:
                obj = json.loads(body.decode("utf-8"))
                # 删样本前先定位 wav（删完 state 里就查不到了）
                rm_sp = obj.get("speaker")
                rm_idx = obj.get("removeIndex")
                ref_fn = None
                if rm_sp is not None and rm_idx is not None:
                    refs = list_speaker_refs(str(rm_sp))
                    if 0 <= int(rm_idx) < len(refs):
                        ref_fn = refs[int(rm_idx)]
                st = speaker_gate.set_state(
                    enabled=obj.get("enabled"),
                    threshold=obj.get("threshold"),
                    remove_index=rm_idx,
                    speaker=rm_sp)
                if ref_fn is not None:
                    delete_speaker_ref(str(rm_sp), ref_fn)  # 防孤儿 wav（08:58 拍板④）
                vec_total = sum(len(s["vectors"]) for s in st["speakers"])
                log("SPEAKER-CONFIG -> enabled=%s thr=%s vectors=%d speakers=%d refDel=%s"
                    % (st["enabled"], st["threshold"], vec_total, len(st["speakers"]), ref_fn))
                self._json(200, st)
            except Exception as e:
                log("SPEAKER-CONFIG fail: %r" % e)
                self._json(500, {"error": str(e)})
        elif path == "/speaker/set":
            try:
                obj = json.loads(body.decode("utf-8"))
                # 删说话人时同步清 speaker_refs（防孤儿目录）
                if obj.get("remove"):
                    try:
                        delete_speaker_refs_all(str(obj.get("name") or ""))
                    except Exception:  # noqa: BLE001
                        pass
                elif obj.get("newName"):
                    # 改名（10:24 单）：向量不动 gate 零影响；speaker_refs 目录同步改，回听不断链
                    old = str(obj.get("name") or "").strip()
                    new = str(obj.get("newName") or "").strip()
                    if old and new and old != new:
                        try:
                            rename_speaker_refs(old, new)
                        except Exception:  # noqa: BLE001
                            pass
                st = speaker_gate.set_speaker(
                    name=obj.get("name") or "",
                    policy=obj.get("policy"),
                    remove=bool(obj.get("remove")),
                    new_name=obj.get("newName"))
                log("SPEAKER-SET name=%r newName=%r policy=%s remove=%s"
                    % (obj.get("name"), obj.get("newName"), obj.get("policy"), obj.get("remove")))
                self._json(200, st)
            except Exception as e:
                log("SPEAKER-SET fail: %r" % e)
                self._json(500, {"error": str(e)})
        elif path == "/speaker/enroll-sid":
            try:
                # 历史段归档声纹（08:44 定稿交互）：按 sid 取缓存 wav → 提 embedding →
                # 归属说话人+顺便定 policy（一个动作完成三件事）→ 删原始 wav 脱池
                obj = json.loads(body.decode("utf-8"))
                sid = str(obj.get("sid") or "")
                if not sid or "/" in sid or "\\" in sid or ".." in sid:
                    raise ValueError("bad sid")
                speaker = str(obj.get("speaker") or speaker_gate.DEFAULT_OWNER).strip()[:24]
                if not speaker:
                    raise ValueError("speaker required")
                label = str(obj.get("label") or "")
                policy = obj.get("policy")  # focus|deny|None=仅归档不设策略
                if policy is not None and policy not in ("focus", "deny"):
                    raise ValueError("policy must be focus|deny")
                wav = read_history_wav(sid)
                pcm, rate = to_pcm16(wav)
                res = speaker_gate.enroll(pcm, label, rate, speaker=speaker)
                if policy is not None:
                    speaker_gate.set_speaker(name=speaker, policy=policy)
                # 归档成功：wav 移入 speaker_refs/（08:58 拍板：回听保留+换模型重提有料），
                # 历史池里删 json+wav（脱离滚动缓存）
                ref_dir = os.path.join(ROOT, "speaker_refs", speaker)
                os.makedirs(ref_dir, exist_ok=True)
                ref_idx = 0
                while os.path.exists(os.path.join(
                        ref_dir, "%s-%02d.wav" % (sid, ref_idx))):
                    ref_idx += 1
                os.replace(read_history_path(sid),
                           os.path.join(ref_dir, "%s-%02d.wav" % (sid, ref_idx)))
                _drop_history(sid)  # 只删 history/ 里的 json（wav 已移走）
                log("SPEAKER-ENROLL-SID sid=%s speaker=%r policy=%s total=%s ref=%s-%02d.wav"
                    % (sid[:20], speaker, policy, res["total"], sid, ref_idx))
                self._json(200, {"ok": True, "enrolled": res, "ref": "%s-%02d.wav" % (sid, ref_idx),
                                 "state": speaker_gate.read_state()})
            except Exception as e:
                log("SPEAKER-ENROLL-SID fail: %r" % e)
                self._json(500, {"error": str(e)})
        elif path == "/history/pool":
            try:
                obj = json.loads(body.decode("utf-8"))
                m = set_history_pool(str(obj.get("sid") or ""), str(obj.get("pool") or ""))
                log("HISTORY-POOL sid=%s -> %s" % (m.get("id"), m.get("pool")))
                self._json(200, {"ok": True, "meta": m})
            except Exception as e:
                log("HISTORY-POOL fail: %r" % e)
                self._json(500, {"error": str(e)})
        elif path == "/history/delete":
            try:
                obj = json.loads(body.decode("utf-8"))
                sid = str(obj.get("sid") or "")
                if not sid or "/" in sid or "\\" in sid or ".." in sid:
                    raise ValueError("bad sid")
                _drop_history(sid)
                log("HISTORY-DELETE sid=%s" % sid[:20])
                self._json(200, {"ok": True})
            except Exception as e:
                log("HISTORY-DELETE fail: %r" % e)
                self._json(500, {"error": str(e)})
        elif path == "/deliver":
            try:
                obj = json.loads(body.decode("utf-8"))
                text = (obj.get("text") or "").strip()
                if not text:
                    raise ValueError("text required")
                # ==== 二期段3·唤醒词闸 + 插话即停（voice-ph2 2026-12-21）====
                # wake=true 时必须含唤醒词才投（未命中 403 零痕迹）；命中且 gate_steer
                # 走插话（打断当前回复），唤醒词本身从文本剥掉。方案=关键词 ASR 复用
                # 现成链（SenseVoice 转写文本找词，无额外模型）。可配：VF_WAKE_WORD
                # （默认「娅伊」）/ VF_WAKE_MODE（off|gate|gate_steer，默认 off）。
                WAKE_WORD = os.environ.get("VF_WAKE_WORD", "娅伊").strip()
                # 插话模式热生效：前端开关（/voice/config 切）或 env VF_WAKE_MODE=gate_steer 任一
                _bargein_on = False
                if str(os.environ.get("VF_WAKE_MODE", "")).lower() == "gate_steer":
                    _bargein_on = True
                else:
                    with _bargein_lock:
                        _bargein_on = _bargein["on"]
                WAKE_MODE = "gate_steer" if _bargein_on else "off"
                mode = "queue"
                if obj.get("wake") and WAKE_MODE != "off":
                    ww = WAKE_WORD.lower()
                    hit = ww in text.lower()
                    if WAKE_MODE == "gate_steer" and hit:
                        idx = text.lower().find(ww)
                        if idx >= 0:
                            text = (text[:idx] + text[idx + len(ww):]).strip(" ，。,。")
                        mode = "steer"
                    elif not hit:
                        log("WAKE-DROP text30=%r" % text[:30])
                        self._json(403, {"rejected": "wake", "hint": "no_wake_word",
                                         "wakeWord": WAKE_WORD})
                        return
                # ==== 二期段4·目标说话人过滤（voice-ph2 2026-12-21）====
                # obj.speaker 由壳层透传 /asr 返回值；VF_TARGET_SPEAKER 设置时非目标
                # 不投（零痕迹）。专注模式一期已在 /asr 层拦；这里补交流模式筛选。
                # gate 关时 speaker 可能为空，空视为非目标拦截（宁漏勿错）。
                TARGET_SPEAKER = os.environ.get("VF_TARGET_SPEAKER", "").strip()
                speaker = str((obj.get("speaker") or "")).strip()[:24]
                if TARGET_SPEAKER and speaker != TARGET_SPEAKER:
                    log("SPEAKER-DROP got=%r target=%r text30=%r"
                        % (speaker, TARGET_SPEAKER, text[:30]))
                    self._json(403, {"rejected": "speaker", "hint": "not_target",
                                     "got": speaker, "target": TARGET_SPEAKER})
                    return
                # 投递统一加 [语音] 前缀（李浩点单 07:45）＋多 focus 身份前缀（09:52）
                prefix = "[语音·%s] " % (speaker or "未知")
                res = deliver_text(prefix + text, mode=mode)
                log("DELIVER 200 mode=%s text30=%r sid=%s accepted=%s"
                    % (mode, (prefix + text)[:30], (res or {}).get("sessionId", "?")[:18],
                       (res or {}).get("accepted")))
                self._json(200, {"ok": True, "delivered": res, "mode": mode})
            except Exception as e:
                log("DELIVER 500 text30=%r err=%r"
                    % (body[:60], e))
                self._json(500, {"error": str(e)})
        else:
            self._json(404, {"error": "no route", "path": path})

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8737)
    ap.add_argument("--no-preload", action="store_true")
    args = ap.parse_args()
    if not os.path.exists(ASR_MODEL) or not os.path.exists(ASR_TOKENS):
        log("FATAL: model missing: %s / %s" % (ASR_MODEL, ASR_TOKENS))
        sys.exit(2)
    if not args.no_preload:
        try:
            ASR_CORE.ensure()
        except Exception as e:
            log("FATAL: preload failed: %r" % e)
            sys.exit(2)
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    log("listening on http://127.0.0.1:%d" % args.port)
    srv.serve_forever()

if __name__ == "__main__":
    main()
