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
import hashlib
import json
import os
import re
import socket
import speaker_gate  # 声纹门禁（三期提前，08:04 队列重排）：模型只读 models/speaker/
import tenvad_check  # TenVAD 段结构复核（11:20 立项，11:25 路 A 实测落地）：models/vad/ten-vad.onnx
import struct
import urllib.parse
import urllib.request
import sys
import threading
import tarfile
import shutil
import time
import fastdl_core  # 分段并发下载核心（2026-12-23 落链，与 asr_server 同目录）
import phonetic_fallback  # 英文谐音兜底（2026-12-24 李浩令）：英文词→中文谐音，治 lexicon OOV 跳读
import eng_g2p  # 英文 G2P 原音链（2026-12-25）：cmudict IPA 注入 lexicon + OfflineTts 热重建
import text_norm  # TTS 文本规范化最前层（2026-12-25 数字读法决策与时间戳 TN）
import polyphone_sync  # 中文发音习惯 polyphone.txt 热注入 + 正则上下文消歧
import subprocess  # 依赖自愈（pip 当前解释器安装 sherpa_onnx / nltk）
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
_IS_PC = os.name == "nt" or not os.path.isdir("/sdcard")
VENDOR_DIR = os.path.join(ROOT, "vendor")


def _dir_has_pieces(d, pieces):
    """模型根齐装打分：每件存在且非空得 1 分。用于「认已下载的根」，不下载不创建。"""
    try:
        return sum(1 for rel in pieces
                   if os.path.isfile(os.path.join(d, rel))
                   and os.path.getsize(os.path.join(d, rel)) > 0)
    except OSError:
        return 0


def _default_models_root():
    """模型根解析（2026-12-25 李浩定：未指定目录时默认当前工作区目录）。

    优先级：
    ① env AIYAYI_MODELS_DIR（用户显式选择最高优先，不强改）；
    ② GUI 上报的当前会话工作区 → <工作区>/models（_SESSION_CWD，见 POST /models/session-cwd）；
    ③ 源码仓布局（服务目录父目录是 src）→ src 的父目录/models；
    ④ 进程 cwd 向上找当前会话工作区根 → 工作区根/models（排除 node_modules 包目录）；
    ⑤ Android proot /sdcard/1/dsh/models。
    PC 不再把 ~/.dsh-launch/models 当默认或优先项（该目录已迁出，避免回落到 C 盘）。"""
    home = os.path.expanduser("~")
    parent = os.path.dirname(ROOT)                  # …/src 或 …/dsh-aiyayi
    # 源码仓布局：…/src/voicepipe 或 …/src/dsh-aiyayi/voicepipe（实机装位形状，2026-12-29 修）
    if (os.path.basename(parent) == "src"
            or os.path.isfile(os.path.join(parent, "voicepipe", "asr_server.py"))):
        # …/src/voicepipe → src 的父目录；…/src/dsh-aiyayi/voicepipe → 取工作区根 /models
        _anchor = parent if os.path.basename(parent) == "src" else os.path.dirname(parent)
        return os.path.join(os.path.dirname(_anchor), "models")
    # _SESSION_CWD 与 _session_workspace_models_root 定义在 MODELS_ROOT 之后：
    # 启动期用 global 声明就地读取，避免前向引用 NameError（模块导入即崩）。
    global _SESSION_CWD, _SESSION_CWD_LOCK
    with _SESSION_CWD_LOCK:
        sess_cwd = _SESSION_CWD
    if sess_cwd and "node_modules" not in sess_cwd.split(os.sep):
        try:
            sess_root = os.path.abspath(os.path.normpath(sess_cwd))
            if sess_root != os.path.dirname(sess_root) and os.path.isdir(sess_root):
                return os.path.join(sess_root, "models")
        except (OSError, ValueError, TypeError):
            pass
    cwd_abs = os.path.abspath(os.getcwd())
    # 包目录（node_modules 内）不是当前会话工作区：不把它当工作区根候选
    cwd_is_workspace = ("node_modules" not in cwd_abs.split(os.sep)
                        and os.path.isdir(cwd_abs))
    ws_root = None
    cur = cwd_abs
    for _ in range(8):
        if (os.path.isfile(os.path.join(cur, "src", "voicepipe", "asr_server.py"))
                or os.path.isfile(os.path.join(cur, "src", "dsh-aiyayi", "voicepipe", "asr_server.py"))
                or os.path.isfile(os.path.join(cur, "源码", "dsh-aiyayi", "voicepipe", "asr_server.py"))):
            ws_root = cur
            break
        up = os.path.dirname(cur)
        if up == cur:
            break
        cur = up
    # 任何齐装根优先于空/不齐的兜底目录：杜绝 cwd 漂到包目录时落到
    # ~/dsh/models 或 ~/.dsh-launch/models 这类空 C 盘根反复触发重复下载。
    tts_pieces = {"matcha": MATCHA_PIECES, "baker": BAKER_PIECES,
                  "melo": MELO_PIECES}.get(TTS_ENGINE, MATCHA_PIECES)
    complete_roots = []
    known_roots = []
    # 已知工作区正位（PC 家庭机 G:\阿依娅伊\models，跨会话稳定锚；不是硬编码模型根，
    # 仅在它确实齐装时才被选中，且仍低于 env 与 GUI 上报的当前会话工作区）。
    for base in (os.path.join(os.path.expanduser("~"), ".."), "G:" + os.sep, "D:" + os.sep, "E:" + os.sep, "F:" + os.sep):
        try:
            for name in os.listdir(base):
                p = os.path.join(base, name, "models")
                if os.path.isdir(p) and p not in known_roots:
                    known_roots.append(p)
        except OSError:
            pass
    for c in ([os.path.join(ws_root, "models")] if ws_root else []) + known_roots + [
              os.path.join(home, "dsh", "models"),
              os.path.join(home, ".dsh-launch", "models"),
              "/sdcard/1/dsh/models"]:
        if not c or c in complete_roots:
            continue
        # 判定只看当前 TTS 引擎齐装（19/23 中语音输入 4 件按需下载，不要求 23/23 全齐）；
        # 齐装根优先于任何空/不齐的 C 盘兜底目录。
        if _dir_has_pieces(c, tts_pieces) == len(tts_pieces):
            complete_roots.append(c)
    if complete_roots:
        return complete_roots[0]
    if cwd_is_workspace:
        return os.path.join(ws_root or cwd_abs, "models")
    return "/sdcard/1/dsh/models" if os.path.isdir("/sdcard") else os.path.join(
        os.path.expanduser("~"), "dsh", "models")


def _valid_models_dir(d):
    """自定义模型目录合法性校验：归一化 + 绝对路径 + 非盘符根 + 无 NUL。
    返回归一化后的绝对路径；不合法返回 None（不创建、不访问）。"""
    if not d:
        return None
    try:
        d = str(d).strip()
        if not d or "\x00" in d:
            return None
        p = os.path.abspath(os.path.normpath(d))
        # 拒绝盘符根/文件系统根（防误把整盘当模型目录乱建/乱扫）
        if os.path.dirname(p) == p:
            return None
        return p
    except (OSError, ValueError, TypeError):
        return None


def _ensure_models_dir(d):
    """递归创建模型目录（含自定义 dir 与默认 MODELS_ROOT），失败返回错误文案。"""
    p = _valid_models_dir(d)
    if not p:
        return None, "目录路径不合法: " + str(d)
    try:
        os.makedirs(p, exist_ok=True)
    except OSError as e:
        return None, "无法创建目录 %s: %s" % (p, e)
    if not os.path.isdir(p):
        return None, "目录不存在: " + p
    return p, None


def migrate_models(src, dst):
    """切换模型目录时把源目录已有的模型件补迁到目标目录（2026-12-25 李浩）。

    只按 DL_SOURCES/MODEL_PIECES 清单逐件拷贝已存在文件；目标已有同名文件不覆盖；
    源目录一律只读不删，失败不破坏已有文件。返回迁移统计，供前端显示进度/状态。"""
    s, e1 = _ensure_models_dir(src)
    d, e2 = _ensure_models_dir(dst)
    if e1 or e2:
        log("MODELS-MIGRATE invalid src=%r dst=%r err=%s" % (src, dst, e1 or e2))
        return {"ok": False, "error": e1 or e2, "copied": [], "skipped": 0, "failed": []}
    rels = list(dict.fromkeys(list(MODEL_PIECES) + list(DL_SOURCES.keys())))
    out = {"ok": True, "copied": [], "skipped": 0, "failed": []}
    log("MODELS-MIGRATE start src=%s dst=%s candidates=%d" % (s, d, len(rels)))
    for rel in rels:
        sp = os.path.join(s, rel)
        dp = os.path.join(d, rel)
        tmp = dp + ".migrate-part"
        try:
            if not (os.path.isfile(sp) and os.path.getsize(sp) > 0):
                continue
            if os.path.isfile(dp) and os.path.getsize(dp) > 0:
                out["skipped"] += 1
                continue
            os.makedirs(os.path.dirname(dp), exist_ok=True)
            shutil.copy2(sp, tmp)
            os.replace(tmp, dp)
            out["copied"].append(rel)
        except OSError as exc:
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except OSError:
                pass
            out["failed"].append("%s: %s" % (rel, exc))
            log("MODELS-MIGRATE fail rel=%s err=%s" % (rel, exc))
    out["ok"] = not out["failed"]
    log("MODELS-MIGRATE done src=%s dst=%s copied=%d skipped=%d failed=%d" % (
        s, d, len(out["copied"]), out["skipped"], len(out["failed"])))
    return out


def _browse_roots():
    """目录浏览器平台自适应允许根列表：Android 仍限 /sdcard；
    PC 允许工作区根 + 所有本地盘符根（C:\\、D:\\、G:\\ …），防穿越靠归一+前缀校验。"""
    if os.path.isdir("/sdcard"):
        return ["/sdcard"]
    # 把当前会话工作区也纳入允许根（与盘符根并列，便于从当前工作区起选）
    roots = []
    sess = _session_workspace_models_root()
    if sess and os.path.isdir(sess):
        roots.append(sess)
    else:
        sess_cwd = None
        with _SESSION_CWD_LOCK:
            sess_cwd = _SESSION_CWD
        if sess_cwd and os.path.isdir(sess_cwd) and "node_modules" not in sess_cwd.split(os.sep):
            roots.append(os.path.abspath(os.path.normpath(sess_cwd)))
    if hasattr(os, "listdrives"):  # win32：枚举所有本地盘符根
        try:
            roots.extend(d for d in os.listdrives() if os.path.isdir(d))
        except OSError:
            pass
    if not roots:
        roots = [os.path.abspath(os.sep)]
    return roots


def _browse_roots_for_path(p, roots):
    """给定路径所属的允许根（盘符根集合里按前缀匹配最长的那个）；不在任何根内返回 None。"""
    try:
        np = os.path.normcase(os.path.abspath(os.path.normpath(p)))
        hit = None
        for root in roots:
            nr = os.path.normcase(root.rstrip(os.sep))
            if np == nr or np.startswith(nr + os.sep):
                if hit is None or len(nr) > len(hit):
                    hit = root
        return hit
    except (OSError, ValueError):
        return None


# 八件清单（相对 MODELS_ROOT；校验口径=存在+字节数>0，工程无 SHA 清单正本不现编）。
# 定义在 MODELS_ROOT 之前：_default_models_root() 按已齐装件打分选稳定根。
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
# 本地 TTS 件（2026-12-24 引擎切 zh-en）：matcha 默认四件 + baker 回退四件 + melo 七件。
# 校验仍走"存在+字节数对 expect"（下载链）；models_ready 只查存在+>0。
MATCHA_PIECES = [
    "tts/matcha-icefall-zh-en/model-steps-3.onnx",
    "tts/matcha-icefall-zh-en/vocos-16khz-univ.onnx",
    "tts/matcha-icefall-zh-en/lexicon.txt",
    "tts/matcha-icefall-zh-en/tokens.txt",
]
BAKER_PIECES = [
    "tts/matcha-icefall-zh-baker/model-steps-3.onnx",
    "tts/matcha-icefall-zh-baker/vocos-22khz-univ.onnx",
    "tts/matcha-icefall-zh-baker/lexicon.txt",
    "tts/matcha-icefall-zh-baker/tokens.txt",
]
MELO_PIECES = [
    "tts/melo/model.int8.onnx",
    "tts/melo/tokens.txt",
    "tts/melo/lexicon.txt",
    "tts/melo/phone.fst",
    "tts/melo/new_heteronym.fst",
    "tts/melo/number.fst",
    "tts/melo/date.fst",
]
# 本地 TTS 引擎选择（2026-12-24 李浩听 zhen-zh 拍板：切 zh-en）：
#   matcha = matcha-icefall-zh-en（16kHz 中英模型，本机 RTF 0.069~0.073，需专属 vocos-16khz vocoder）
#   baker  = matcha-icefall-zh-baker（22kHz 纯中文，RTF 0.10~0.111，留盘可回切）
#   melo   = vits-melo-tts-zh_en（44.1kHz，RTF 1.6，最早回退）
# 注意：zh-en 需 data_dir=espeak-ng-data（tar 自带）；三目录全在盘，回切=改 env 即可。
TTS_ENGINE = (os.environ.get("VF_TTS_ENGINE") or "matcha").strip().lower()
if TTS_ENGINE not in ("matcha", "baker", "melo"):
    TTS_ENGINE = "matcha"
# matcha 分段并发下载线程数（fastdl_core nseg；大件 75M/54M 用 4 路，实测 ~10 倍单路）
FASTDL_SEG = int(os.environ.get("VF_FASTDL_SEG") or "4")

# 当前会话工作区目录（GUI 经 POST /models/session-cwd 上报；未上报时 None）。
# 必须在 MODELS_ROOT 之前初始化：_default_models_root() 启动期要读它。
_SESSION_CWD = None
_SESSION_CWD_LOCK = threading.Lock()

# 模型根目录（2026-12-24 开箱化定案）：默认=工作区根下 models/（不写死 /sdcard，
# PC 侧自动落对应位），可用环境变量 AIYAYI_MODELS_DIR 覆盖（设置页自定义目录走它）。
# 解析链（2026-12-25 李浩定：未指定目录默认当前工作区目录）：
#   ① env AIYAYI_MODELS_DIR（最高优先，用户显式选择优先保留）
#   ② GUI 上报的当前会话工作区 → <工作区>/models（_SESSION_CWD）
#   ③ 源码仓布局（…/src/voicepipe）：上两级=工作区根 → 工作区根/models
#   ④ 进程 cwd 向上找当前会话工作区根 → 工作区根/models（排除 node_modules 包目录）
#   ⑤ Android proot /sdcard/1/dsh/models；PC 不再兜底 ~/.dsh-launch/models。
MODELS_ROOT = os.environ.get("AIYAYI_MODELS_DIR") or _default_models_root()
ASR_DIR = os.path.join(MODELS_ROOT, "asr", "sense-voice-small-int8")
ASR_MODEL = os.path.join(ASR_DIR, "model.int8.onnx")
ASR_TOKENS = os.path.join(ASR_DIR, "tokens.txt")
LOG_PATH = os.path.join(ROOT, "server.log")
# 当前会话工作区目录（GUI 经 POST /models/session-cwd 上报；未上报时 None）。
# 用于「未指定目录时默认当前工作区目录」：服务进程 cwd 常是包目录/启动目录，
# 与用户当前会话工作区无关，不能拿进程 cwd 冒充当前工作区。
_migrate_lock = threading.Lock()
_migrate_status = {"running": False, "done": 0, "copied": [], "skipped": 0, "failed": [], "error": ""}


def _session_workspace_models_root():
    """上报的当前会话工作区 → <工作区>/models（不落 node_modules、不覆盖显式指定）。"""
    with _SESSION_CWD_LOCK:
        cwd = _SESSION_CWD
    if not cwd or "node_modules" in cwd.split(os.sep):
        return None
    try:
        root = os.path.abspath(os.path.normpath(cwd))
        if root == os.path.dirname(root) or not os.path.isdir(root):
            return None
        return os.path.join(root, "models")
    except (OSError, ValueError, TypeError):
        return None

# 实例身份（2026-12-24 实例可见性硬化，李浩定案）：08:46 冷启动测试实例占主位 27
# 分钟无人察觉——打实例身份到日志与 /health，跨实例对账有锚。
INSTANCE_ID = "%s@%s" % (socket.gethostname(), ROOT)
_LEGACY_PROFILE = "/sdcard/1/dsh/src/voice-freehands/speaker-profile.json"


def _migrate_legacy_profile():
    """升级兼容（三态硬化配套）：老版本把 profile 写死在本机绝对路径；新版按脚本
    目录解析。首次在新位置跑且旧文件存在、新位置还没有时，复制迁移（留 .bak，
    复制不移动），存量用户升级不丢向量。返回迁移与否。"""
    try:
        if (ROOT != os.path.dirname(_LEGACY_PROFILE)
                and os.path.isfile(_LEGACY_PROFILE)
                and not os.path.exists(speaker_gate.PROFILE_PATH)):
            import shutil
            os.makedirs(os.path.dirname(speaker_gate.PROFILE_PATH), exist_ok=True)
            shutil.copy2(_LEGACY_PROFILE, speaker_gate.PROFILE_PATH)
            shutil.copy2(_LEGACY_PROFILE, speaker_gate.PROFILE_PATH + ".bak-migrated-%s"
                         % time.strftime("%Y%m%d-%H%M%S"))
            return True
    except Exception as e:  # noqa: BLE001 迁移失败不挡启动（fail-closed 会兜住）
        log("PROFILE-MIGRATE fail: %r" % e)
    return False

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

# 当前引擎合成必需的本地 TTS 件（/tts/ready 与 /models/download group=tts 的唯一事实源）：
# 只含默认引擎模型本体 + 对应 vocoder + lexicon/tokens（melo 另含四件 fst），
# 绝不含 asr/、vad/silero、ten-vad、campplus、punct、denoiser 等语音输入件。
TTS_PIECES = {"matcha": MATCHA_PIECES,
              "baker": BAKER_PIECES,
              "melo": MELO_PIECES}[TTS_ENGINE]
# 全量齐装口径（/health modelCount 与 /models/download 缺省 items，语音页「模型目录」入口）：
# 八件基础 + 默认引擎件 + baker/melo 回退件（磁盘保留=可回切，仍算齐装必需；去重保序）。
_TTS_FALLBACK_PIECES = {"matcha": BAKER_PIECES + MELO_PIECES,
                        "baker": MATCHA_PIECES + MELO_PIECES,
                        "melo": MATCHA_PIECES + BAKER_PIECES}[TTS_ENGINE]
MODEL_PIECES = list(dict.fromkeys(EIGHT_PIECES + TTS_PIECES + _TTS_FALLBACK_PIECES))
MODEL_PIECES_TOTAL = len(MODEL_PIECES)
# /tts/ready 的 items 是相对 MODELS_ROOT 的完整路径；missing 仍保留历史口径（纯文件名，
# 供旧客户端显示"缺失 N 件"）。前端按 items 传回 /models/download，杜绝前后端清单漂移。
TTS_ENGINE_DIR = {"matcha": "tts/matcha-icefall-zh-en",
                  "baker": "tts/matcha-icefall-zh-baker",
                  "melo": "tts/melo"}[TTS_ENGINE]

# ---------------------------------------------------------------- MeloTTS TTS
# 离线 TTS 兜底（2026-12-23 李浩听了试听件拍板接入）：sherpa-onnx OfflineTts +
# vits-melo-tts-zh_en（中文+英文 1 speaker，int8）。模型加载 1.91s 实测——常驻
# 单例不重复加载；首次调用时才加载（延迟加载，避免拖慢 ASR 服务启动）。
_tts_obj = None
_tts_engine_loaded = None  # 当前已加载引擎（matcha|melo），作 engine 参数与加载态一致性判据
_tts_lock = threading.Lock()
# 合成串行锁（12-23 分段流式接入）：sherpa OfflineTts 单实例并发 generate 会炸会话
# （OutputError），前端预取窗会并行打两发 /tts/synthesize——合成必须串行。
_tts_synth_lock = threading.Lock()

# ---------------------------------------------------------------- TTS 依赖开箱自愈
# 2026-12-25 李浩定「PC 端拉齐本地 TTS 环境时缺什么自动补什么」：
# 依赖清单 = sherpa_onnx（合成引擎）+ nltk 包 + 三件 NLTK 数据（英文 G2P 原音链）。
# 只用当前 sys.executable pip 安装，不联网装大包以外的东西，不碰语音输入/ASR 链。
# 并发防重入：_tts_deps_lock + _tts_deps_state（installing/ready/failed + 明细）。
_TTS_PIP_PKGS = ("sherpa_onnx", "nltk")
_TTS_NLTK_DATA = eng_g2p.NLTK_DATA
_TTS_NLTK_ZIPS = {
    "corpora/cmudict": "corpora/cmudict.zip",
    "taggers/averaged_perceptron_tagger_eng": "taggers/averaged_perceptron_tagger_eng.zip",
    "taggers/maxent_treebank_pos_tagger": "taggers/maxent_treebank_pos_tagger.zip",
}
_TTS_NLTK_BASES = (
    os.environ.get("NLTK_DATA", ""),
    os.path.join(os.path.dirname(sys.executable), "nltk_data"),
    os.path.join(os.path.expanduser("~"), "nltk_data"),
    "/usr/local/share/nltk_data", "/usr/share/nltk_data",
)
_TTS_GHPROXY = "https://gh-proxy.com/https://raw.githubusercontent.com/nltk/nltk_data/gh-pages/packages/"
# 2026-12-30 无声案修复：nltk 数据下载整体预算（秒）。原实现只有 socket timeout=60s，
# gh-proxy 慢速滴流可无限续命 → 下载线程抱死 _TTS_DEPS_LOCK，全服务 /tts/synthesize
# 永久排队（00:40-01:20 实锤：假绿 ready + synth 100% 超时）。整体限时到点抛错走重试。
_TTS_NLTK_DL_BUDGET_S = 90.0
# 锁获取超时（秒）：_TTS_DEPS_LOCK / _tts_lock 拿不到=有线程抱死，宁可回 503 真话
# 也不永久挂死 synth 线程（2026-12-30 无声案第二刀）。
_TTS_LOCK_TIMEOUT_S = 30.0
_TTS_DEPS_LOCK = threading.Lock()
_TTS_DEPS_STATE = {"status": "idle", "running": False, "missing": [], "installed": [],
                   "error": "", "at": 0, "errorDetail": ""}
_tts_reload_lock = threading.Lock()


def _tts_nltk_data_dir():
    """选一个可写的 NLTK 数据根目录（优先 NLTK_DATA 环境变量，其次用户目录）。"""
    for d in _TTS_NLTK_BASES:
        if d and (os.path.isdir(d) or (os.path.isabs(d) and not d.startswith("/"))):
            return d
    return os.path.join(os.path.expanduser("~"), "nltk_data")


def _tts_deps_probe():
    """只读探测全部运行时依赖状态，返回 {"ok":bool,"missing":[...],"details":{...}}。"""
    missing, details = [], {}
    for pkg in _TTS_PIP_PKGS:
        try:
            m = __import__(pkg)
            details[pkg] = getattr(m, "__version__", "installed")
        except ImportError:
            details[pkg] = None
            missing.append(pkg)
    if details.get("nltk"):
        try:
            import nltk
            for res in _TTS_NLTK_DATA:
                try:
                    p = nltk.data.find(res)
                    details[res] = str(p)
                except LookupError:
                    details[res] = None
                    missing.append(res)
                except Exception as e:  # noqa: BLE001  坏数据（截断 zip/BadZipFile）=缺失语义，进 missing 触发自愈重下
                    details[res] = "error:%r" % (e,)
                    missing.append(res)
        except Exception as e:  # noqa: BLE001
            details["nltk"] = "error:%r" % (e,)
    else:
        for res in _TTS_NLTK_DATA:
            details[res] = None
            missing.append(res)
    # 合成额外依赖：numpy（生成 wav 必需）
    try:
        import numpy
        details["numpy"] = getattr(numpy, "__version__", "installed")
    except ImportError:
        details["numpy"] = None
        missing.append("numpy")
    return {"ok": not missing, "missing": missing, "details": details}


def _tts_deps_install_locked():
    """持 _TTS_DEPS_LOCK 内执行：探测 → 缺则 pip（清华源）→ 缺 NLTK 数据则 gh-proxy 下载解压。
    返回 (ok, error_text)。不重复装已齐项。"""
    probe = _tts_deps_probe()
    if probe["ok"]:
        _TTS_DEPS_STATE.update({"status": "ready", "running": False, "missing": [],
                                "installed": [], "error": "", "errorDetail": "", "at": time.time()})
        return True, ""
    missing = probe["missing"]
    installed = []
    try:
        pip_pkgs = [p for p in ("sherpa_onnx", "nltk", "numpy")
                    if p in missing or (p == "numpy" and not probe["details"].get("numpy"))]
        if pip_pkgs:
            cmd = [sys.executable, "-m", "pip", "install", "-i",
                   "https://mirrors.tuna.tsinghua.edu.cn/pypi/web/simple"]
            cmd += ["sherpa-onnx" if p == "sherpa_onnx" else p for p in pip_pkgs]
            log("TTS-DEPS pip start: %s" % " ".join(cmd[4:]))
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
            if r.returncode != 0:
                tail = (r.stderr or r.stdout or "")[-400:]
                log("TTS-DEPS pip fail rc=%d tail=%r" % (r.returncode, tail))
                _TTS_DEPS_STATE.update({"status": "failed", "running": False,
                                        "missing": missing, "installed": installed,
                                        "error": "pip 安装失败: %s" % ", ".join(pip_pkgs),
                                        "errorDetail": tail, "at": time.time()})
                return False, "TTS deps pip failed (%s): %s" % (", ".join(pip_pkgs), tail[-160:])
            installed += pip_pkgs
            log("TTS-DEPS pip ok: %s" % ", ".join(pip_pkgs))

        missing_data = [res for res in _TTS_NLTK_DATA if res in missing]
        if missing_data:
            import zipfile
            base = _tts_nltk_data_dir()
            for res in missing_data:
                rel_zip = _TTS_NLTK_ZIPS.get(res)
                if not rel_zip:
                    continue
                url = _TTS_GHPROXY + rel_zip
                dest_zip = os.path.join(base, rel_zip)
                dest_dir = os.path.join(base, *res.split("/"))
                os.makedirs(os.path.dirname(dest_zip), exist_ok=True)
                log("TTS-DEPS nltk data start: %s" % res)
                req = urllib.request.Request(url, headers={"User-Agent": "voicepipe/1.0"})
                last_e = None
                for attempt in range(3):
                    try:
                        with urllib.request.urlopen(req, timeout=60) as resp, open(dest_zip, "wb") as f:
                            expect_len = resp.headers.get("Content-Length")
                            # 整体预算（2026-12-30）：socket 60s 只管单次 read 空闲，慢速滴流
                            # 可无限拖——copyfileobj 循环限时 _TTS_NLTK_DL_BUDGET_S，到点抛错
                            # 走下方重试，绝不抱锁干等。
                            _dl_deadline = time.time() + _TTS_NLTK_DL_BUDGET_S
                            while True:
                                chunk = resp.read(1 << 17)
                                if not chunk:
                                    break
                                if time.time() > _dl_deadline:
                                    raise IOError("download budget exceeded (>%.0fs) %s"
                                                  % (_TTS_NLTK_DL_BUDGET_S, res))
                                f.write(chunk)
                        # 完整性闸（2026-12-26 NLTK-FIX；2026-12-30 加固双验）：截断件头部
                        # PK 合法但无 EOCD，nltk.data.find 时 BadZipFile 穿透炸合成请求。
                        # 双验=①落盘字节 vs 远端 Content-Length 逐字节一致（缺头视为可疑
                        # 直接拒，防 00:40 截断 4.98MB/10.15MB 溜过闸）②zip testzip 全件
                        # CRC。任一不过=失败删件重下（上限 3 次，全败走下方 raise）。
                        got = os.path.getsize(dest_zip)
                        if not expect_len:
                            raise IOError("no Content-Length from remote, reject %s" % res)
                        if got != int(expect_len):
                            raise IOError("truncated: got %d bytes, expect %s"
                                          % (got, expect_len))
                        with zipfile.ZipFile(dest_zip) as zf:
                            bad = zf.testzip()
                            if bad is not None:
                                raise IOError("zip CRC mismatch: %s" % bad)
                            zf.extractall(os.path.dirname(dest_dir))
                        last_e = None
                        break
                    except Exception as e:  # noqa: BLE001
                        last_e = e
                        try:
                            os.remove(dest_zip)  # 不完整/坏件立即清走，防残件被 probe 误读
                        except OSError:
                            pass
                        log("TTS-DEPS nltk data retry %d/3 %s: %r" % (attempt + 1, res, e))
                        time.sleep(1)
                if last_e is not None:
                    raise last_e
                installed.append(res)
                log("TTS-DEPS nltk data ok: %s -> %s" % (res, dest_dir))
        after = _tts_deps_probe()
        ok = after["ok"]
        _TTS_DEPS_STATE.update({"status": "ready" if ok else "failed", "running": False,
                                "missing": after["missing"], "installed": installed,
                                "error": "" if ok else "仍有缺失依赖: " + ", ".join(after["missing"]),
                                "errorDetail": "", "at": time.time()})
        return ok, _TTS_DEPS_STATE["error"]
    except Exception as e:  # noqa: BLE001
        tail = repr(e)
        log("TTS-DEPS fail: %s" % tail)
        _TTS_DEPS_STATE.update({"status": "failed", "running": False, "missing": missing,
                                "installed": installed, "error": "依赖自愈失败: " + str(e)[:200],
                                "errorDetail": tail, "at": time.time()})
        return False, "TTS deps self-heal failed: " + tail


def api_tts_deps(install=False):
    """GET/POST /tts/deps：只读状态或触发自愈（幂等+防重入）。
    锁带超时（2026-12-30）：_TTS_DEPS_LOCK 被抱死时回 503 真话，不永久挂。"""
    if not _TTS_DEPS_LOCK.acquire(timeout=_TTS_LOCK_TIMEOUT_S):
        return {"status": "lock-timeout", "running": True, "missing": [],
                "installed": [], "error": "TTS 依赖锁被占用超过 %.0fs（疑似自愈卡死），请稍后重试或重启服务" % _TTS_LOCK_TIMEOUT_S,
                "at": time.time()}
    try:
        if _TTS_DEPS_STATE["running"]:
            snap = {k: _TTS_DEPS_STATE[k] for k in ("status", "running", "missing", "installed", "error", "at")}
            snap["probe"] = _tts_deps_probe()
            return snap
        if install:
            _TTS_DEPS_STATE.update({"status": "installing", "running": True, "at": time.time()})
            _tts_deps_install_locked()
        snap = {k: _TTS_DEPS_STATE[k] for k in ("status", "running", "missing", "installed", "error", "at")}
        snap["probe"] = _tts_deps_probe()
        return snap
    finally:
        _TTS_DEPS_LOCK.release()


def _tts_deps_ensure():
    """合成前调：依赖齐就直接返回；缺则自动安装（只装一次，失败给明确原因）。
    锁带超时（2026-12-30）：拿不到锁=有线程抱死自愈链，返回错误让 synth 回 503 真话，
    绝不永久挂死请求线程。"""
    if not _TTS_DEPS_LOCK.acquire(timeout=_TTS_LOCK_TIMEOUT_S):
        return False, "本地TTS依赖锁被占用超过 %.0fs（疑似自愈卡死），请稍后重试或重启服务" % _TTS_LOCK_TIMEOUT_S
    try:
        if _TTS_DEPS_STATE["running"]:
            return False, "本地TTS依赖正在自动安装（%s），请稍候重试" % (
                ", ".join(_TTS_DEPS_STATE["missing"]) or "installing")
        if _TTS_DEPS_STATE["status"] == "ready" and _TTS_DEPS_STATE["at"]:
            probe = _tts_deps_probe()
            if probe["ok"]:
                return True, ""
        if _TTS_DEPS_STATE["status"] == "failed" and _TTS_DEPS_STATE["at"]:
            # 上次自愈失败过：允许重试一次（例如网络瞬断），避免永久卡死在旧失败态
            probe = _tts_deps_probe()
            if probe["ok"]:
                _TTS_DEPS_STATE.update({"status": "ready", "running": False, "missing": [],
                                        "error": "", "errorDetail": "", "at": time.time()})
                return True, ""
        _TTS_DEPS_STATE.update({"status": "installing", "running": True, "at": time.time()})
        ok, err = _tts_deps_install_locked()
        return ok, err
    finally:
        _TTS_DEPS_LOCK.release()


def _tts_ensure():
    """加载本地 TTS（常驻单例，引擎由 VF_TTS_ENGINE 选：默认 matcha，melo 回退）。
    返回 OfflineTts 实例或 None（加载失败不挡主链）。不双载：同一时刻只有选中引擎的模型。"""
    global _tts_obj, _tts_engine_loaded
    if _tts_obj is not None:
        return _tts_obj
    # 锁带超时（2026-12-30）：_tts_lock 被抱死时返回 None（加载失败不挡主链），
    # 由 synth 路由回 503 真话，不永久挂死请求线程。
    if not _tts_lock.acquire(timeout=_TTS_LOCK_TIMEOUT_S):
        log("TTS load fail: _tts_lock busy >%.0fs（疑似加载卡死）" % _TTS_LOCK_TIMEOUT_S)
        return None
    try:
        if _tts_obj is not None:
            return _tts_obj
        ok, err = _tts_deps_ensure()
        if not ok:
            log("TTS load fail (deps): %s" % err)
            return None
        try:
            import sherpa_onnx
            if TTS_ENGINE in ("matcha", "baker"):
                d = os.path.join(MODELS_ROOT, "tts",
                                 "matcha-icefall-zh-en" if TTS_ENGINE == "matcha"
                                 else "matcha-icefall-zh-baker")
                acoustic_p = os.path.join(d, "model-steps-3.onnx")
                voc_name = ("vocos-16khz-univ.onnx" if TTS_ENGINE == "matcha"
                            else "vocos-22khz-univ.onnx")
                vocoder_p = os.path.join(d, voc_name)
                if not (os.path.isfile(acoustic_p) and os.path.isfile(vocoder_p)):
                    log("MatchaTTS[%s] model missing: %s" % (TTS_ENGINE, acoustic_p))
                    return None
                matcha = sherpa_onnx.OfflineTtsMatchaModelConfig(
                    acoustic_model=acoustic_p,
                    vocoder=vocoder_p,
                    tokens=os.path.join(d, "tokens.txt"),
                    lexicon=os.path.join(d, "lexicon.txt"),
                    # zh-en 专属：espeak-ng-data（tar 自带；baker 无此目录，传空串无害）
                    data_dir=os.path.join(d, "espeak-ng-data") if TTS_ENGINE == "matcha" else "",
                )
                model_cfg = sherpa_onnx.OfflineTtsModelConfig(
                    matcha=matcha, num_threads=4)
                fst_names = (("phone-zh.fst", "date-zh.fst", "number-zh.fst")
                             if TTS_ENGINE == "matcha"
                             else ("phone.fst", "number.fst", "date.fst"))
                rule_fsts = ",".join(os.path.join(d, f)
                                     for f in fst_names
                                     if os.path.isfile(os.path.join(d, f)))
            else:  # melo 回退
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
                model_cfg = sherpa_onnx.OfflineTtsModelConfig(vits=vits, num_threads=4)
                rule_fsts = ",".join(os.path.join(d, f)
                                     for f in ("phone.fst", "new_heteronym.fst",
                                               "number.fst", "date.fst"))
            cfg = sherpa_onnx.OfflineTtsConfig(model=model_cfg, max_num_sentences=1)
            if rule_fsts:
                cfg.rule_fsts = rule_fsts
            t0 = time.time()
            _tts_obj = sherpa_onnx.OfflineTts(cfg)
            _tts_engine_loaded = TTS_ENGINE
            log("%s loaded in %.2fs" % ("MatchaTTS" if TTS_ENGINE == "matcha" else "MeloTTS",
                                        time.time() - t0))
            return _tts_obj
        except Exception as e:  # noqa: BLE001
            log("TTS load fail (engine=%s): %r" % (TTS_ENGINE, e))
            return None
    finally:
        _tts_lock.release()


def _tts_lexicon_paths():
    """当前 TTS 引擎的 lexicon.txt / tokens.txt 路径（G2P 注入与热重建用）。"""
    if TTS_ENGINE in ("matcha", "baker"):
        d = os.path.join(MODELS_ROOT, "tts",
                         "matcha-icefall-zh-en" if TTS_ENGINE == "matcha"
                         else "matcha-icefall-zh-baker")
    else:
        d = os.path.join(MODELS_ROOT, "tts", "melo")
    return os.path.join(d, "lexicon.txt"), os.path.join(d, "tokens.txt")


def _tts_rebuild_from_lexicon():
    """lexicon.txt 被 G2P 注入新词后热重建 OfflineTts（sherpa 只读 lexicon 于加载时）。
    持 _tts_lock + _tts_reload_lock，重建失败保留旧实例不中断播放。"""
    global _tts_obj, _tts_engine_loaded
    with _tts_lock, _tts_reload_lock:
        if _tts_obj is None:
            return _tts_ensure()
        try:
            import sherpa_onnx
            if TTS_ENGINE in ("matcha", "baker"):
                d = os.path.join(MODELS_ROOT, "tts",
                                 "matcha-icefall-zh-en" if TTS_ENGINE == "matcha"
                                 else "matcha-icefall-zh-baker")
                voc_name = ("vocos-16khz-univ.onnx" if TTS_ENGINE == "matcha"
                            else "vocos-22khz-univ.onnx")
                matcha = sherpa_onnx.OfflineTtsMatchaModelConfig(
                    acoustic_model=os.path.join(d, "model-steps-3.onnx"),
                    vocoder=os.path.join(d, voc_name),
                    tokens=os.path.join(d, "tokens.txt"),
                    lexicon=os.path.join(d, "lexicon.txt"),
                    data_dir=os.path.join(d, "espeak-ng-data") if TTS_ENGINE == "matcha" else "",
                )
                model_cfg = sherpa_onnx.OfflineTtsModelConfig(matcha=matcha, num_threads=4)
                fst_names = (("phone-zh.fst", "date-zh.fst", "number-zh.fst")
                             if TTS_ENGINE == "matcha"
                             else ("phone.fst", "number.fst", "date.fst"))
                rule_fsts = ",".join(os.path.join(d, f)
                                     for f in fst_names
                                     if os.path.isfile(os.path.join(d, f)))
            else:
                d = os.path.join(MODELS_ROOT, "tts", "melo")
                vits = sherpa_onnx.OfflineTtsVitsModelConfig(
                    model=os.path.join(d, "model.int8.onnx"),
                    tokens=os.path.join(d, "tokens.txt"),
                    lexicon=os.path.join(d, "lexicon.txt"),
                    data_dir=d, noise_scale=0.667, noise_scale_w=0.8, length_scale=1.0,
                )
                model_cfg = sherpa_onnx.OfflineTtsModelConfig(vits=vits, num_threads=4)
                rule_fsts = ",".join(os.path.join(d, f)
                                     for f in ("phone.fst", "new_heteronym.fst",
                                               "number.fst", "date.fst"))
            cfg = sherpa_onnx.OfflineTtsConfig(model=model_cfg, max_num_sentences=1)
            if rule_fsts:
                cfg.rule_fsts = rule_fsts
            t0 = time.time()
            obj = sherpa_onnx.OfflineTts(cfg)
            _tts_obj = obj
            _tts_engine_loaded = TTS_ENGINE
            log("TTS-G2P hot-reload OfflineTts in %.2fs" % (time.time() - t0))
            return obj
        except Exception as e:  # noqa: BLE001
            log("TTS-G2P hot-reload fail (keep old instance): %r" % (e,))
            return _tts_obj


def models_ready(root: str = None):
    """全量齐装检查（8 基础件+TTS 引擎件）：返回缺失相对路径列表（空=齐）。存在+字节>0 即算。"""
    r = root or MODELS_ROOT
    missing = []
    for rel in MODEL_PIECES:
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
        # 官方 release Content-Length=28281165（HEAD/Range 实测），下链期望与落盘一致，
        # 避免 _dl_worker 因 1B 差把已下成的 28MB 件判缺失反复重下。
        "expect_bytes": 28281165},
    "speaker/campplus_sv_zh-cn_16k-common.onnx": {
        "urls": ["https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"],
        "expect_bytes": 28281139},
    "vad/silero_vad.onnx": {
        "urls": ["local:/sdcard/1/dsh/src/SV-Keyboard/SV-Keyboard-main/app/src/main/assets/vad/silero_vad.onnx"],
        "expect_bytes": 643854},
    "vad/ten-vad.onnx": {
        # 2026-12-26：手机-3092 01:08 将正本备份到 voicepipe 仓 c585da9（双远端齐），
        # blobs/<blob-sha> 内容指纹永不漂；local 首源留给 Android，PC 缺失自动走匿名 raw。
        "urls": ["local:/sdcard/1/dsh/src/SV-Keyboard/SV-Keyboard-main/app/src/main/assets/vad/ten-vad.onnx",
                 "https://raw.gitcode.com/BayiHY/voicepipe/blobs/fbf6103317ff9341e456f9c180062eb8c34a6778/models/vad/ten-vad.onnx"],
        "expect_bytes": 332211},
    "punct/model.int8.onnx": {
        "urls": ["tar+https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/punctuation-models/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8.tar.bz2"],
        "expect_bytes": 75519198},
    "denoiser/gtcrn_simple.onnx": {
        "urls": ["local:/sdcard/1/dsh/src/SV-Keyboard/SV-Keyboard-main/app/src/main/assets/denoiser/gtcrn_simple.onnx",
                 "https://raw.gitcode.com/BayiHY/voicepipe/blobs/99012f53b64fb78e8734af9ef9b97a6a41e95649/models/denoiser/gtcrn_simple.onnx"],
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
    # MatchaTTS zh-en 默认引擎件（2026-12-24 李浩听 zhen-zh 拍板切换）：gh-proxy tar 主源
    # （79,033,838B sha256=271b804af570… 实测）+ hf-mirror csukuangfj/matcha-icefall-zh-en
    # 备源（HEAD 实测在）。vocos-16khz-univ 专属（22khz 拒载坐实）。SHA 实测值全件闸。
    # 2026-12-25 订正 expect_sha256：旧值 524286bf6cf11be78393… 后 52 位抄错；
    # 双源实测一致（gh-proxy 官方 tar member + hf-mirror 分段拼接，均 75717082B），
    # 真实 sha256=524286bf6cf11be74329ae1c682ac69e34d6860c2ea9fd1290319d561540b16a。
    "tts/matcha-icefall-zh-en/model-steps-3.onnx": {
        "urls": ["tar|matcha-icefall-zh-en.tar.bz2|model-steps-3.onnx|https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/matcha-icefall-zh-en.tar.bz2",
                 "https://hf-mirror.com/csukuangfj/matcha-icefall-zh-en/resolve/main/model-steps-3.onnx"],
        "expect_bytes": 75717082,
        "expect_sha256": "524286bf6cf11be74329ae1c682ac69e34d6860c2ea9fd1290319d561540b16a"},
    "tts/matcha-icefall-zh-en/vocos-16khz-univ.onnx": {
        "urls": ["https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/vocoder-models/vocos-16khz-univ.onnx"],
        "expect_bytes": 53882848,
        "expect_sha256": "b599142a1fb8"},
    "tts/matcha-icefall-zh-en/lexicon.txt": {
        "urls": ["https://hf-mirror.com/csukuangfj/matcha-icefall-zh-en/resolve/main/lexicon.txt"],
        "expect_bytes": 1400278},
    "tts/matcha-icefall-zh-en/tokens.txt": {
        "urls": ["https://hf-mirror.com/csukuangfj/matcha-icefall-zh-en/resolve/main/tokens.txt"],
        "expect_bytes": 21146},
    # MatchaTTS baker 回退引擎件（2026-12-23 接入；切回 baker=VF_TTS_ENGINE=baker）：
    # 主件走 gh-proxy tar 直链（实测 75,447,964B sha256=5708a0b8…，内含 onnx/lexicon/
    # tokens/fst/dict），vocos vocoder 单件（53,884,024B sha256=0574a135…）；hf-mirror
    # csukuangfj/matcha-icefall-zh-baker 仓直文件做备源（当日 HEAD 实测在）。SHA 全件闸。
    "tts/matcha-icefall-zh-baker/model-steps-3.onnx": {
        "urls": ["tar|matcha-icefall-zh-baker.tar.bz2|model-steps-3.onnx|https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/matcha-icefall-zh-baker.tar.bz2",
                 "https://hf-mirror.com/csukuangfj/matcha-icefall-zh-baker/resolve/main/model-steps-3.onnx"],
        "expect_bytes": 75624612,
        "expect_sha256": "47be2d1fab9b6ae851d22c67ba4438a93f454aeb9dd0d061e0fa357ae19143f8"},
    "tts/matcha-icefall-zh-baker/vocos-22khz-univ.onnx": {
        "urls": ["https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/vocoder-models/vocos-22khz-univ.onnx"],
        "expect_bytes": 53884024,
        "expect_sha256": "0574a135aa1db2de6e181050db2ec528496cacd4a4701fc5d7faf9f9804c0081"},
    "tts/matcha-icefall-zh-baker/lexicon.txt": {
        "urls": ["https://hf-mirror.com/csukuangfj/matcha-icefall-zh-baker/resolve/main/lexicon.txt"],
        "expect_bytes": 1363705,
        "expect_sha256": "38b886d46aefa50da6322a64d72fd595d5f4fae1051adb160d647541b1e0a4a2"},
    "tts/matcha-icefall-zh-baker/tokens.txt": {
        "urls": ["https://hf-mirror.com/csukuangfj/matcha-icefall-zh-baker/resolve/main/tokens.txt"],
        "expect_bytes": 19591,
        "expect_sha256": "56209b2bf609d5ac1d66ede6dae7bf5254bd3f8aa24c4a6823713d5b884d87ba"},
    "tts/matcha-icefall-zh-baker/phone.fst": {
        "urls": ["https://hf-mirror.com/csukuangfj/matcha-icefall-zh-baker/resolve/main/phone.fst",
                 "tar|matcha-icefall-zh-baker.tar.bz2|phone.fst|https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/matcha-icefall-zh-baker.tar.bz2"],
        "expect_bytes": 88630,
        "expect_sha256": "1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7"},
    "tts/matcha-icefall-zh-baker/number.fst": {
        "urls": ["https://hf-mirror.com/csukuangfj/matcha-icefall-zh-baker/resolve/main/number.fst",
                 "tar|matcha-icefall-zh-baker.tar.bz2|number.fst|https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/matcha-icefall-zh-baker.tar.bz2"],
        "expect_bytes": 64482,
        "expect_sha256": "743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd"},
    "tts/matcha-icefall-zh-baker/date.fst": {
        "urls": ["https://hf-mirror.com/csukuangfj/matcha-icefall-zh-baker/resolve/main/date.fst",
                 "tar|matcha-icefall-zh-baker.tar.bz2|date.fst|https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/matcha-icefall-zh-baker.tar.bz2"],
        "expect_bytes": 59154,
        "expect_sha256": "eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718"},
}
_DL_UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36"}

_dl_state = {"running": False, "total": 0, "done": 0, "current": "",
             "currentPct": 0, "failed": [], "log": []}
_dl_lock = threading.Lock()

# 插话模式开关（2026-12-23 定案；2026-12-28 持久化改造）：前端 /voice/config 热切换，
# /asr 每请求读，免重启免环境变量；落盘 ROOT/config.json（启动读、POST 写）——
# 8737 重启后配置不再回默认（此前内存态，重启即 false，是"插话没用"旧案一环）。
# env VF_WAKE_MODE=gate_steer 仍兼容（任一满足即开）。
_bargein_lock = threading.Lock()
_CONFIG_PATH = os.path.join(ROOT, "config.json")


def _bargein_load():
    try:
        with open(_CONFIG_PATH, encoding="utf-8") as f:
            return bool(json.load(f).get("bargein", False))
    except Exception:
        return False  # 文件不存在/损坏=false，由 UI 显式开


def _bargein_save(v):
    try:
        tmp = _CONFIG_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"bargein": bool(v)}, f)
        os.replace(tmp, _CONFIG_PATH)  # 原子写
        return True
    except Exception as e:
        log("BARGEIN-SAVE fail: %r" % e)
        return False


_bargein = {"on": _bargein_load()}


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
    """下载/拷贝单件到 target_root/rel。走 DL_SOURCES 源序，字节数/SHA 对上才原子改名。
    2026-12-23 并发化：普通直链/tar 源走 fastdl_core（N 路 Range 分片并发+分片断点
    续传+SHA 闸），local: 源保持原样（本机拷贝无网络）。"""
    spec = DL_SOURCES[rel]
    dest = os.path.join(target_root, rel)
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    expect = spec["expect_bytes"]
    expect_sha = spec.get("expect_sha256")
    _dl_progress_update(current=rel, currentPct=0, currentBytes=0)

    def _prog(delta):
        # 并发分片的增量回调 → 汇入整件进度。tar| 源的分母用包总字节（expect 是
        # 包内 member 的字节数，直接拿它做分母会瞬间顶满又长期停 100%）。
        try:
            denom = _dl_state.get("currentDenom") or expect
            with _dl_lock:
                cur = _dl_state.get("currentBytes", 0) + delta
                _dl_state["currentBytes"] = cur
                _dl_state["currentPct"] = min(100, int(cur * 100 / denom)) if denom else 0
        except Exception:
            pass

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
            if src.startswith("tar|"):
                # tar|包名|包内member|URL（2026-12-23 matcha 系）：并发下整包 .part →
                # tarfile 抽指定 member → SHA/字节双闸 → 落位。包缓存同目录共享，
                # 七件只下一次包。
                try:
                    _, arcname, member_name, url = src.split("|", 3)
                except ValueError:
                    raise RuntimeError("bad tar| source: " + src[:80])
                _dl_progress_update(currentDenom=75447964 + 53884024)  # matcha tar 包近似总大小（进度分母）
                arc_part = dest + ".dl." + arcname + ".part"
                arc_full = dest + ".dl." + arcname
                if not (os.path.exists(arc_full) and os.path.getsize(arc_full) > 0):
                    r = fastdl_core.fastdl_fetch(
                        [url], arc_part if not os.path.exists(arc_full) else arc_full,
                        nseg=FASTDL_SEG, timeout=90, progress=_prog,
                        log=lambda m: _dl_log(m))
                    if not r.get("ok"):
                        raise RuntimeError("tar dl fail: %s" % r.get("err"))
                    if not os.path.exists(arc_full):
                        os.replace(arc_part, arc_full)
                _dl_log("tar cached %s, extracting %s..." % (arcname, member_name))
                with tarfile.open(arc_full, "r:bz2") as tf:
                    cand = [m for m in tf.getmembers()
                            if m.isfile() and os.path.basename(m.name) == member_name]
                    if not cand:
                        raise RuntimeError("%s not found in tar" % member_name)
                    big = max(cand, key=lambda m: m.size)
                    data = tf.extractfile(big).read()
                sha = hashlib.sha256(data).hexdigest()
                if expect_sha and not sha.startswith(expect_sha):
                    raise RuntimeError("member sha %s != expect" % sha[:12])
                if len(data) != expect:
                    raise RuntimeError("extracted %d != expect %d" % (len(data), expect))
                with open(dest + ".dl", "wb") as f:
                    f.write(data)
                os.replace(dest + ".dl", dest)
                _dl_progress_update(done=_dl_state["done"] + 1, current="", currentPct=100,
                                    currentBytes=0, currentDenom=0)
                return True
            if src.startswith("tar+"):
                # tar.bz2 包（旧格式，punct 用）：并发下到 .part → tarfile 解包找
                # model.int8.onnx → 校验字节 → 落位
                tmp = dest + ".part"
                r = fastdl_core.fastdl_fetch(
                    [src[4:]], tmp, nseg=FASTDL_SEG, timeout=90, progress=_prog,
                    log=lambda m: _dl_log(m))
                if not r.get("ok"):
                    raise RuntimeError("tar dl fail: %s" % r.get("err"))
                size_now = os.path.getsize(tmp)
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
                _dl_progress_update(done=_dl_state["done"] + 1, current="", currentPct=100,
                                    currentBytes=0)
                return True
            # 普通 http(s) 直链：fastdl_core 分段并发（Range 断点续传+SHA 闸）
            tmp = dest + ".part"
            r = fastdl_core.fastdl_fetch(
                [src], tmp, expect_bytes=expect, expect_sha256=expect_sha,
                nseg=FASTDL_SEG, timeout=90, progress=_prog,
                log=lambda m: _dl_log(m))
            if not r.get("ok"):
                raise RuntimeError("dl fail: %s" % r.get("err"))
            os.replace(tmp, dest)  # fastdl_core 只保证 tmp 完整，落位在此处
            _dl_progress_update(done=_dl_state["done"] + 1, current="", currentPct=100,
                                currentBytes=0)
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
            # PC(win32) 无 os.statvfs：用 shutil.disk_usage 跨平台取可用字节
            if hasattr(os, "statvfs"):
                st = os.statvfs(target_root)
                free_mb = st.f_bavail * st.f_frsize / 1048576
            else:
                free_mb = shutil.disk_usage(target_root).free / 1048576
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
    """POST /models/download {dir?, items?, group?}: 对缺失件（按 expect 字节口径）串行下载。防重入。
    - group="tts"（缺省且无 items）：只下当前 TTS_ENGINE 合成必需的件（TTS_PIECES，
      绝不含语音输入件）。2026-12-25 缺省由 all 收为 tts：兜住未刷新的旧缓存前端发
      空 body {} 选本地TTS 时误拉 asr/vad/声纹全量；全量须显式 group="all"。
    - group="all"：全量 MODEL_PIECES（语音页「模型目录」入口显式传 group:"all"）。
    - items 显式清单优先：可传 /tts/ready 回包的 items，也可传
      ["asr/streaming-zipformer/..."] 指定额外件（与现役并存不覆盖）。
    兼容闸：旧客户端（client.js 已存设备版）会显式传 melo 七件——引擎为 matcha 时自动
    扩成 matcha+melo 全套 TTS 件，避免"按 melo 清单下齐但 /tts/ready 查 matcha 仍不齐"的死循环。"""
    d, err = _ensure_models_dir((body or {}).get("dir") or MODELS_ROOT)
    if err:
        return {"ok": False, "error": err}
    body = body or {}
    group = str(body.get("group") or "tts").strip().lower()
    if group not in ("all", "tts"):
        return {"ok": False, "error": "未知模型组: " + group}
    items = body.get("items") or (TTS_PIECES if group == "tts" else MODEL_PIECES)
    if TTS_ENGINE == "matcha" and any(r.startswith("tts/melo/") for r in items) \
            and not any(r.startswith("tts/matcha") for r in items):
        items = list(dict.fromkeys(list(items) + MATCHA_PIECES))
    unknown = [r for r in items if r not in DL_SOURCES]
    if unknown:
        return {"ok": False, "error": "未知模型件: " + ", ".join(unknown)}
    missing = [rel for rel in items
               if not (os.path.exists(os.path.join(d, rel))
                       and os.path.getsize(os.path.join(d, rel)) == DL_SOURCES[rel]["expect_bytes"])]
    if not missing:
        return {"ok": True, "state": "ready", "missing": [], "message": "模型已齐，无需下载"}
    with _dl_lock:
        if _dl_state["running"]:
            return {"ok": True, "state": "running", "message": "已有下载批在跑",
                    "progress": {k: _dl_state[k] for k in ("total", "done", "current", "currentPct", "failed")}}
        _dl_state.update({"running": True, "total": len(missing), "done": 0,
                          "current": "", "currentPct": 0, "currentBytes": 0, "failed": [], "log": []})
    threading.Thread(target=_dl_worker, args=(missing, d), daemon=True).start()
    return {"ok": True, "state": "started", "missing": missing,
            "message": "开始下载 %d 件（并发分片，进度见 GET /models/download/progress）" % len(missing)}


def api_models_download_progress():
    """GET /models/download/progress: 当前批进度快照。"""
    with _dl_lock:
        snap = {k: _dl_state[k] for k in ("running", "total", "done", "current", "currentPct", "failed")}
        snap["logTail"] = _dl_state["log"][-20:]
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

# 合成健康锚点（2026-12-27）：/health 的 lastSynthOkTs 字段源——客户端区分「服务健康但连接被掐」。
_SYNTH_HEALTH = {"last_ok_ts": 0.0}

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
    安全边界：Android 只允许 /sdcard 下，PC 允许所有本地盘符根（防穿越=归一化+前缀匹配）；
    返回子目录名列表（不含文件）+ 当前路径 + 允许根列表 + 上级路径。"""
    roots = _browse_roots()
    # 默认路径兜底（2026-12-29 修）：MODELS_ROOT 不存在时回落第一个允许根，杜绝
    # 「目录不存在」堵死浏览面板（曾因默认根解析到不存在的 …/voicepipe/models 复发）。
    p = (path or "").strip() or (
        MODELS_ROOT
        if os.path.isdir(MODELS_ROOT) and _browse_roots_for_path(MODELS_ROOT, roots)
        else roots[0])
    p = os.path.abspath(os.path.normpath(p))
    root = _browse_roots_for_path(p, roots)
    if not root:
        return {"ok": False, "error": "只允许浏览本地盘符/允许目录", "path": p, "roots": roots}
    if not os.path.isdir(p):
        return {"ok": False, "error": "目录不存在", "path": p, "root": root, "roots": roots}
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
    parent = os.path.dirname(p)
    if parent == p or not _browse_roots_for_path(parent, roots):
        parent = None
    return {"ok": True, "path": p, "dirs": dirs, "parent": parent, "root": root, "roots": roots}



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

def deliver_text(text: str, mode: str = "queue", session_id: str = "",
                 engine_origin: str = ""):
    """投递包装（二期段3 起支持 mode；2026-12-23 起支持显式 session_id 定向投递）。

    session_id 空=服务端回退挑选（updatedAt 最新、**不限预设**——李浩 2026-12-23
    口径）；非空=显式定向（session- 前缀校验，裸 UUID=子代理会话在门口拦）。
    engine_origin：2026-12-24 症状一修复（远端 7acc341 并回）——按请求 origin
    现选引擎 base+token（服务进程 env 无 DSH_WEB_URL 时旧模块级 ORIGIN 冻结在
    错误端口）。
    """
    global _deliver_impl
    if _deliver_impl is None:
        import deliver  # 同目录 deliver.py
        _deliver_impl = deliver.deliver_text
    return _deliver_impl(text, mode=mode, session_id=session_id,
                         engine_origin=engine_origin)

# 2026-12-26 PC 会话登记（deliver 通道）：GUI 同源已鉴权拿到当前 sessionId /
# engineOrigin，登记到这里供 /deliver 优先取用；绝不收 token、绝不写盘/日志。
_pc_session_lock = threading.Lock()
_pc_session = {"sessionId": "", "engineOrigin": "", "cwd": ""}
# PC 内存待投队列（仅内存、零 token 交接）：/deliver 收到文本后入队，
# 已鉴权 GUI 侧轮询 /deliver/pending 取走并同源 session/prompt 直投，再回写
# /deliver/result。不落盘、不记日志正文、进程退出即清空。
_pc_deliver_lock = threading.Lock()
_pc_deliver_queue = []
_pc_deliver_seq = [0]
_pc_deliver_results = {}


def _set_pc_session(obj):
    sid = str(obj.get("sessionId") or "").strip()
    org = str(obj.get("engineOrigin") or "").strip()
    cwd = str(obj.get("cwd") or "").strip()
    import re as _re
    if sid and not sid.startswith("session-"):
        raise ValueError("sessionId 须 session- 前缀")
    if org and not _re.match(r"^https?://(?:127\.0\.0\.1|localhost):\d+$", org.rstrip("/")):
        raise ValueError("engineOrigin 须本机 http URL")
    with _pc_session_lock:
        if sid:
            _pc_session["sessionId"] = sid
        if org:
            _pc_session["engineOrigin"] = org.rstrip("/")
        if cwd:
            _pc_session["cwd"] = cwd
    return dict(_pc_session)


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
        # 2026-12-23：放行自定义 header（GUI 跨源 3090→8737 要带 X-Target-Session）。
        # 2026-12-28：X-Voice-Wake 退役（唤醒词闸下线，该头从未被服务端读过，纯死头）。
        self.send_header("Access-Control-Allow-Headers",
                         "Content-Type, X-Target-Session, X-VAD-Start, X-VAD-End, X-Engine-Origin")
        self.send_header("Access-Control-Max-Age", "86400")
        self.end_headers()

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        _LAST_ACT["t"] = time.time()  # 空闲退出计时刷新（含 /health 探活，自愈链探测即算活跃）
        if path in ("/", "/index.html"):
            self._serve_file(os.path.join(ROOT, "index.html"))
        elif path == "/health":
            _deps = api_tts_deps(install=False)
            self._json(200, {"ok": True, "asrLoaded": ASR_CORE.rec is not None,
                             "model": "sense-voice-small-int8",
                             "ttsEngine": TTS_ENGINE,
                             "modelsRoot": MODELS_ROOT,
                             "instance": INSTANCE_ID,
                             "profilePath": speaker_gate.PROFILE_PATH,
                             "ready": models_ready(),
                             "ttsDeps": _deps,
                             "lastSynthOkTs": round(_SYNTH_HEALTH["last_ok_ts"], 3),
                             "modelCount": "%d/%d" % (
                                 sum(1 for _p in MODEL_PIECES
                                     if os.path.exists(os.path.join(MODELS_ROOT, _p))),
                                 MODEL_PIECES_TOTAL)})
        elif path == "/models/check":
            # 模型目录切换校验（2026-12-23 定案）：GET ?dir=绝对路径 → 全量齐装检查，
            # 空 dir=默认根。只读不改任何东西，前端切换前预检用。
            try:
                qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
                d, err = _ensure_models_dir(qs.get("dir", [""])[0] or MODELS_ROOT)
                if err:
                    self._json(200, {"ok": False, "dir": d, "missing": MODEL_PIECES,
                                     "error": err})
                else:
                    self._json(200, {"ok": True, "dir": d, "missing": models_ready(d)})
            except Exception as e:
                self._json(400, {"ok": False, "error": str(e)})
        elif path == "/voice/config":
            # 插话模式读（2026-12-23）：GET 返回当前内存态
            with _bargein_lock:
                self._json(200, {"ok": True, "bargein": _bargein["on"]})
        elif path == "/tts/ready":
            # 本地TTS 就绪检查：按 VF_TTS_ENGINE 选中的引擎出清单（TTS_PIECES 唯一事实源，
            # matcha=zh-en 四件 / baker=baker 四件 / melo=七件，纯 TTS、不含语音输入件）。
            # items=相对 MODELS_ROOT 的完整路径，直接回传 POST /models/download 即可；
            # missing 保留历史口径（纯文件名）供旧客户端显示"缺失 N 件"；
            # bytes=缺失件 expect_bytes 合计，供前端确认弹窗按真实子集算体积。
            d = os.path.join(MODELS_ROOT, *TTS_ENGINE_DIR.split("/"))
            items = list(TTS_PIECES)
            # items 已是相对 MODELS_ROOT 的完整路径，直接拼 MODELS_ROOT（不要重复拼引擎子目录 d）
            missing_items = [rel for rel in items
                             if not (os.path.exists(os.path.join(MODELS_ROOT, rel))
                                     and os.path.getsize(os.path.join(MODELS_ROOT, rel)) > 0)]
            missing = [os.path.basename(rel) for rel in missing_items]  # 旧口径：纯文件名
            missing_bytes = sum(DL_SOURCES[rel]["expect_bytes"] for rel in missing_items)
            _deps = api_tts_deps(install=False)
            self._json(200, {"ok": True, "ready": not missing and _deps["probe"]["ok"],
                             "missing": missing,
                             "items": items, "missingItems": missing_items,
                             "missingBytes": missing_bytes,
                             "deps": _deps,
                             "engine": TTS_ENGINE,
                             "loaded": _tts_obj is not None,
                             "engineLoaded": _tts_engine_loaded, "dir": d})
        elif path == "/models/browse":
            qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            self._json(200, api_models_browse(qs.get("path", [""])[0]))
        elif path == "/models/session-cwd":
            with _SESSION_CWD_LOCK:
                cwd = _SESSION_CWD
            self._json(200, {"ok": True, "cwd": cwd,
                             "defaultModelsRoot": _session_workspace_models_root()})
        elif path == "/session-context":
            with _pc_session_lock:
                self._json(200, {"ok": True, **_pc_session})
        elif path == "/deliver/pending":
            # GUI 侧短轮询取走待投文本（FIFO；浏览器同源 cookie 已鉴权）
            with _pc_deliver_lock:
                item = _pc_deliver_queue.pop(0) if _pc_deliver_queue else None
            self._json(200, {"ok": True, "item": item})
        elif path == "/deliver/result":
            qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            qid = str((qs.get("id") or [""])[0]).strip()
            with _pc_deliver_lock:
                res = _pc_deliver_results.pop(qid, None)
            self._json(200, {"ok": True, "result": res})
        elif path == "/models/migrate":
            self._json(405, {"ok": False, "error": "migrate 走 POST"})
        elif path == "/models/migrate/progress":
            with _migrate_lock:
                self._json(200, dict(_migrate_status))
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
        elif path == "/tts/deps":
            self._json(200, api_tts_deps(install=False))
        else:
            self._json(404, {"error": "no route", "path": path})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        _LAST_ACT["t"] = time.time()  # 空闲退出计时刷新
        try:
            body = self._read_body()
        except Exception as e:
            self._json(400, {"error": str(e)})
            return
        if path == "/session-context":
            try:
                obj = json.loads(body.decode("utf-8"))
                st = _set_pc_session(obj)
                self._json(200, {"ok": True, **st})
            except Exception as e:
                self._json(400, {"ok": False, "error": str(e)})
        if path == "/deliver/result":
            try:
                obj = json.loads(body.decode("utf-8") or "{}")
                qid = str(obj.get("id") or "").strip()
                with _pc_deliver_lock:
                    if qid:
                        _pc_deliver_results[qid] = {
                            "ok": bool(obj.get("ok")),
                            "error": str(obj.get("error") or ""),
                            "sessionId": str(obj.get("sessionId") or ""),
                        }
                self._json(200, {"ok": True})
            except Exception as e:
                self._json(400, {"ok": False, "error": str(e)})
        if path == "/voice/config":
            # 插话模式开关（2026-12-23 定案）：前端语音页"插话模式"开关切换，
            # 热生效免重启；2026-12-28 起落盘 config.json（重启不再回默认）。
            # 请求体 {bargein: true|false}；无体=读当前态。
            if body:
                try:
                    bj = json.loads(body.decode("utf-8") or "{}")
                    v = bool(bj.get("bargein", False))
                    with _bargein_lock:
                        _bargein["on"] = v
                    _bargein_save(v)
                    log("BARGEIN-SET %s (persisted=%s)" % (v, os.path.isfile(_CONFIG_PATH)))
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
        if path == "/models/session-cwd":
            # 当前会话工作区上报（GUI 通过同源/via 8737 fetch 调用）：只记目录，
            # 不据此切 MODELS_ROOT（已显式选择的根/已有默认绝不覆盖）。
            try:
                obj = json.loads(body.decode("utf-8") or "{}")
            except ValueError:
                obj = {}
            cwd = str(obj.get("cwd") or "").strip()
            valid = _valid_models_dir(cwd)
            if cwd and not valid:
                self._json(400, {"ok": False, "error": "非法工作区目录: " + cwd})
                return
            global _SESSION_CWD
            with _SESSION_CWD_LOCK:
                _SESSION_CWD = valid or None
            self._json(200, {"ok": True, "cwd": _SESSION_CWD,
                             "defaultModelsRoot": _session_workspace_models_root()})
            return
        if path == "/tts/deps":
            # 本地TTS 运行时依赖自愈（GET 只读状态 / POST 触发自动安装 sherpa_onnx+nltk+数据）
            self._json(200, api_tts_deps(install=(self.command == "POST")))
            return
        if path == "/models/apply":
            # 目录切换落地（2026-12-25 李浩：不因缺件拒绝切换，缺件留给下载链补齐）：
            # 只做路径合法性校验，换 env 重启自己；已有模型随切换迁移由 /models/migrate 负责。
            # 生效机制选型=重启带 AIYAYI_MODELS_DIR（不选热切：ASR/gate 提取器进程内
            # 常驻冷加载，热切要给三个模块做卸载重载+并发窗口；重启 4s 内完成且面板
            # 端点同机制，最小且真生效）。实现=os.execve 换 env 原位重生（同端口同脚本）。
            try:
                obj = json.loads(body.decode("utf-8") or "{}")
            except ValueError:
                obj = {}
            d = str(obj.get("dir") or "").strip()
            if d:
                d, err = _ensure_models_dir(d)
                if err:
                    log("MODELS-APPLY reject dir=%r err=%s" % (obj.get("dir"), err))
                    self._json(400, {"ok": False, "error": err})
                    return
            env = dict(os.environ)
            if d:
                env["AIYAYI_MODELS_DIR"] = d
            else:
                env.pop("AIYAYI_MODELS_DIR", None)  # 空=回落默认（当前会话工作区/models）
            log("MODELS-APPLY dir=%r prev=%s → execve restart" % (d or "(default)", MODELS_ROOT))
            self._json(200, {"ok": True, "dir": d or MODELS_ROOT, "restarting": True})
            # 给响应留 flush 窗口后原位重生（sys.executable 保证同一解释器）
            threading.Timer(0.5, lambda: os.execve(
                sys.executable, [sys.executable] + sys.argv, env)).start()
            return
        if path == "/models/migrate":
            # 已有模型件补迁到目标目录（异步由前端发起，后台线程执行，避免几百 MB 卡住 HTTP）
            try:
                obj = json.loads(body.decode("utf-8") or "{}")
            except ValueError:
                obj = {}
            src = str(obj.get("src") or MODELS_ROOT).strip()
            dst = str(obj.get("dst") or "").strip()
            if not dst:
                log("MODELS-MIGRATE reject: empty dst src=%r" % src)
                self._json(400, {"ok": False, "error": "目标目录不能为空"})
                return
            d, err = _ensure_models_dir(dst)
            if err:
                log("MODELS-MIGRATE reject: bad dst=%r err=%s" % (dst, err))
                self._json(400, {"ok": False, "error": err})
                return
            s, serr = _ensure_models_dir(src)
            if serr:
                log("MODELS-MIGRATE reject: bad src=%r err=%s" % (src, serr))
                self._json(400, {"ok": False, "error": serr})
                return
            if os.path.normcase(s) == os.path.normcase(d):
                log("MODELS-MIGRATE same src=dst=%s" % s)
                self._json(200, {"ok": True, "copied": [], "skipped": 0, "failed": [], "same": True})
                return
            log("MODELS-MIGRATE request src=%s dst=%s" % (s, d))
            _migrate_state = {"running": True, "done": 0, "copied": [], "skipped": 0,
                              "failed": [], "error": ""}
            with _migrate_lock:
                _migrate_status = _migrate_state

            def _run():
                try:
                    res = migrate_models(s, d)
                    _migrate_state.update(res)
                except Exception as exc:  # noqa: BLE001 异常也要让前端能收到结束态
                    log("MODELS-MIGRATE exception src=%s dst=%s err=%s" % (s, d, exc))
                    _migrate_state["ok"] = False
                    _migrate_state["error"] = str(exc)
                finally:
                    _migrate_state["running"] = False

            threading.Thread(target=_run, daemon=True).start()
            self._json(200, {"ok": True, "started": True, "src": s, "dst": d})
            return
        if path == "/tts/synthesize":
            # 本地 TTS 离线合成（2026-12-23 接入；引擎=VF_TTS_ENGINE，默认 matcha，
            # melo 回退）：入参 {text, speed?, engine?} → 返回 audio/wav。模型常驻单例
            # （matcha 加载 ~2.2s / melo ~1.9s 实测）。前端朗读链离线分支走这。
            try:
                bj = json.loads(body.decode("utf-8") or "{}")
                text = str(bj.get("text") or "").strip()
                # 语速（12-23 分段流式）：speed>1 更快，与晓晓 +10% 口径对齐；
                # 夹取 0.5~2.0 防注入怪值。
                try:
                    speed = float(bj.get("speed", 1.1))
                except (TypeError, ValueError):
                    speed = 1.1
                speed = max(0.5, min(2.0, speed))
                # 引擎指定（可选）：缺省=VF_TTS_ENGINE；只能选已加载或未加载引擎，
                # 不双载——已加载 A 引擎时指定 B 返回 409（切引擎=重启或改 env）。
                eng = str(bj.get("engine") or TTS_ENGINE).strip().lower()
                if eng not in ("matcha", "melo"):
                    eng = TTS_ENGINE
                # 英文谐音兜底开关（2026-12-24 李浩令"谐音兜底你试试"）：
                # 请求级 ?phon:true/false > 环境变量 VF_TTS_PHONETIC(1/0) > 默认开。
                # 默认全引擎开（lead 01:20 批准）：zh-en 双语但英文词条覆盖不全，
                # 音译汉字必进 lexicon，谐音仍是有效解法；melo/系统语音本来懂英文，
                # 开着无益也无害，个别请求可用 phon:false 关。
                phon_env = os.environ.get("VF_TTS_PHONETIC")
                phon_default = True if phon_env is None else phon_env.strip() not in ("0", "false", "off")
                phon = bool(bj.get("phon")) if isinstance(bj.get("phon"), bool) else phon_default
                if _tts_obj is not None and _tts_engine_loaded != eng:
                    self._json(409, {"ok": False,
                                     "error": "engine %s loaded, %s needs restart (VF_TTS_ENGINE)" % (
                                         _tts_engine_loaded, eng),
                                     "loaded": _tts_engine_loaded})
                    return
            except ValueError:
                self._json(400, {"ok": False, "error": "bad json"})
                return
            if not text:
                self._json(400, {"ok": False, "error": "text required"})
                return
            # 英文四层瀑布（2026-12-25 李浩令 PC 端补齐 G2P 原音，并纳入依赖自愈）：
            # ① 谐音词表（官方译名/高频稳定区）→ ② cmudict IPA 原音动态注入 lexicon +
            # OfflineTts 热重建 → ③ 音节拼读谐音 → ④ 字母名。
            # 依赖缺失（nltk/cmudict/tagger）触发自愈；自愈失败不静默退回谐音，明确报错。
            # phon=False 时整条英文处理跳过（保留请求级对照能力）。
            g2p_info = {"path": "none", "added": 0, "reloaded": False}
            try:
                _lx, _tk = _tts_lexicon_paths()
                polyphone_sync.maybe_polyphone_sync(ROOT, _lx, _tk, log)
            except Exception as _e:  # noqa: BLE001 习惯层异常不挡合成
                log("TTS-POLY sync fail: %r" % (_e,))
            if phon:
                lex_p, tok_p = _tts_lexicon_paths()
                if os.path.isfile(lex_p) and _tts_deps_probe()["ok"]:
                    added, missing = eng_g2p.ensure_lexicon(text, lex_p, tok_p)
                    if missing:
                        self._json(503, {"ok": False,
                                         "error": "本地TTS英文G2P依赖缺失，正在自动安装: " + ", ".join(missing),
                                         "missing": missing})
                        return
                    if added:
                        tts = _tts_rebuild_from_lexicon()
                        g2p_info["added"] = added
                        g2p_info["reloaded"] = True
                        log("TTS-G2P injected %d IPA entries into %s" % (added, lex_p))
                    g2p_info["path"] = "ipa"
                elif not os.path.isfile(lex_p):
                    pass  # 模型还没下：后面 _tts_ensure 会给明确错误
                else:
                    # 依赖未齐 → 触发自愈，绝不静默退谐音假装成功
                    ok, err = _tts_deps_ensure()
                    if not ok:
                        self._json(503, {"ok": False, "error": err,
                                         "deps": api_tts_deps(install=False)})
                        return
                    added, missing = eng_g2p.ensure_lexicon(text, lex_p, tok_p)
                    if missing:
                        self._json(503, {"ok": False,
                                         "error": "本地TTS英文G2P依赖缺失: " + ", ".join(missing),
                                         "missing": missing})
                        return
                    if added:
                        _tts_rebuild_from_lexicon()
                    g2p_info["path"] = "ipa"
                    g2p_info["added"] = added
                    g2p_info["reloaded"] = bool(added)
                # 仅对 cmudict 未覆盖（或 IPA 映射失败）的英文词走谐音兜底
                if phonetic_fallback is not None:
                    known = eng_g2p.ipa_word_set(text, eng_g2p._load_tokens(tok_p)) if os.path.isfile(tok_p) else set()
                    t_pho = phonetic_fallback.oov_only(text, known)
                    if t_pho != text:
                        log("TTS-PHON on text40=%r -> %r (g2p=%s, oov_only=%d)" % (
                            text[:40], t_pho[:40], g2p_info["path"], len(known)))
                        text = t_pho
                        g2p_info["fallbackPhonetic"] = True
            tts = _tts_ensure()
            if tts is None:
                _d = api_tts_deps(install=False)
                self._json(503, {"ok": False,
                                 "error": "TTS unavailable (engine=%s, deps=%s)" % (
                                     TTS_ENGINE, _d["status"]),
                                 "deps": _d})
                return
            try:
                import numpy as np
                t0 = time.time()
                text = _tts_prepare_text(text)
                with _tts_synth_lock:
                    audio = tts.generate(text[:1000], speed=speed)
                samples = np.asarray(audio.samples, dtype=np.float32).ravel()
                sr = int(audio.sample_rate)
                # 首尾静音裁剪（12-23 分段流式）：MeloTTS 尾部固定 ~0.18s/首部 ~0.06-0.12s
                # 静音，分段播放时段间空隙直接吃它——裁到 30ms/80ms 余量，ready 即播段
                # 的空隙可进 300ms 量级（合成欠账段的空隙是 RTF>1 物理界，裁剪救不了）。
                idx = np.where(np.abs(samples) > 0.01)[0]
                if idx.size:
                    lo = max(0, int(idx[0]) - int(0.03 * sr))
                    hi = min(samples.shape[0], int(idx[-1]) + int(0.08 * sr))
                    samples = samples[lo:hi]
                n = int(samples.shape[0])
                rtf = (time.time() - t0) / (n / sr) if n else 0
                pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
                wav_bytes = make_wav(pcm.tobytes(), sr)
                _dur = n / sr
                log("TTS-SYNTH ok engine=%s speed=%.2f text30=%r dur=%.2fs rtf=%.2f" % (
                    _tts_engine_loaded, speed, text[:30], _dur, rtf))
                _SYNTH_HEALTH["last_ok_ts"] = time.time()  # 合成本身已成功，连接状况单独判
                try:
                    self._send(200, wav_bytes, "audio/wav")
                except (BrokenPipeError, ConnectionResetError):
                    log("DEBUG TTS-SYNTH client disconnected mid-send, wav discarded")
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
                # 2026-12-23 会话定向：/asr 只转写不投递，这里回显调用方带来的目标
                # 会话（header 透传先例=X-VAD-Start/End），GUI 用它在响应里核对链路；
                # 真正消费在 /deliver（body targetSession 或同名 header）。
                _tgt_hdr = (self.headers.get("X-Target-Session") or "").strip()
                # 2026-12-24 症状一修复（远端 7acc341 并回）：GUI 页面把自身 origin
                # 随 X-Engine-Origin 带上来（/asr 回显、/deliver 消费）——deliver
                # 按请求 origin 现选引擎 base，不再依赖服务进程 env 提示链。
                _org_hdr = (self.headers.get("X-Engine-Origin") or "").strip()
                # 声纹门禁（专注模式默认开）：非主人声连 /asr 都不打，直接 403
                prof_raw = None
                try:
                    with open(speaker_gate.PROFILE_PATH, encoding="utf-8") as _f:
                        prof_raw = json.load(_f)
                except (OSError, ValueError):
                    prof_raw = None
                # 2026-12-24 开箱律：profile 文件不存在/空（无任何向量）时门禁默认关——
                # 新用户开箱态=没有声纹库，专注门禁此时没有可比对的身份，开着只会
                # 把第一句话拒在门外。profile 存在且有向量时，enabled 字段说了算。
                def _prof_has_vector(p):
                    return any(len((s or {}).get("vectors") or []) > 0
                               for s in ((p or {}).get("speakers") or []))
                gate_enabled = (
                    bool((prof_raw or {}).get("enabled", True))
                    and _prof_has_vector(prof_raw)
                )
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
                        log("VOICE-GATE 403 score=%s thr=%s model=%s hint=%s"
                            % (g.get("score"), g.get("threshold"), g.get("model"), g.get("hint")))
                        payload = {"rejected": "voice", "score": g.get("score"),
                                   "threshold": g.get("threshold"), "hint": g.get("hint")}
                        if g.get("hint") == "profile_error":
                            payload["error"] = str(g.get("error") or "speaker profile 损坏")
                        self._json(403, payload)
                        return
                    if g["decision"] == "no-profile":
                        # 未注册：放行但带提示（避免锁死主人），前端状态行提示去注册
                        log("VOICE-GATE no-profile, pass-through")
                        pcm_gate_hint = True
                    else:
                        log("VOICE-GATE pass score=%s thr=%s speaker=%r"
                            % (g["score"], g["threshold"], g.get("speaker")))
                # 2026-12-24 开箱律：模型没加载（缺依赖/缺模型/预热失败）不再 500 裸
                # AttributeError——先当场懒加载重试一次（模型可能刚补齐），仍不行才
                # 503 + 补齐指引（管理页 /models/download 一键补）。
                if ASR_CORE.rec is None:
                    try:
                        ASR_CORE.ensure()
                    except Exception as _ee:
                        log("ASR lazy-ensure fail: %r" % _ee)
                if ASR_CORE.rec is None:
                    log("ASR 503 model not loaded (missing deps/models?)")
                    self._json(503, {"error": "语音模型未就绪：缺少依赖或模型文件（首次使用请下载模型，约239MB）",
                                     "hint": "model_missing"})
                    return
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
                if _tgt_hdr:
                    resp["targetSession"] = _tgt_hdr  # 回显（不截断，供前端核对）
                if _org_hdr:
                    resp["engineOrigin"] = _org_hdr  # 回显（12-24 症状一修复配套）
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
                # 12-24 修（注册 UI 三症状）：speaker 可由 body 显式指定（注册区下拉），
                # 不带=沿用 DEFAULT_OWNER（兼容旧调用）；服务端日志带上 speaker 名。
                speaker = str(obj.get("speaker") or speaker_gate.DEFAULT_OWNER).strip()[:24]
                pcm, rate = to_pcm16(__import__("base64").b64decode(obj.get("wavB64") or b""))
                res = speaker_gate.enroll(pcm, label, rate, speaker=speaker)
                log("SPEAKER-ENROLL label=%r speaker=%r total=%s dim=%s"
                    % (label, speaker, res["total"], res["dim"]))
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
                # ==== 插话即停·终态（2026-12-28 李浩拍板：唤醒词退役）====
                # 旧闸（2026-12-21 voice-ph2）：wake=true 且文本含唤醒词才 steer，
                # 未命中 403。实诊 2026-12-27：正式链路从未工作过——客户端从不递
                # body.wake（X-Voice-Wake 头服务端也从未读过），且「娅伊」常被
                # ASR 转成「耶咿呀咿」，词门打不开。终态：bargein 开=一律 steer
                #（打断当前回复；引擎 idle 时自然落 next-turn 不丢话），唤醒词/
                # WAKE_WORD/VF_WAKE_WORD 判定整段退役。VF_WAKE_MODE=gate_steer
                # env 兼容保留（任一满足即开）。
                _bargein_on = False
                if str(os.environ.get("VF_WAKE_MODE", "")).lower() == "gate_steer":
                    _bargein_on = True
                else:
                    with _bargein_lock:
                        _bargein_on = _bargein["on"]
                mode = "steer" if _bargein_on else "queue"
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
                # ==== 2026-12-23 会话定向（李浩口径：投「点麦克风时的当前会话」，
                # 不限预设）==== body.targetSession 优先，X-Target-Session header 兜底
                # （双通道，GUI 两侧都好传）；防呆=deliver.pick_target 门口 session- 前缀
                # 校验，裸 UUID（子代理会话）报 400 拒投；非法形状一律 400 零痕迹。
                with _pc_session_lock:
                    _reg_sid = _pc_session["sessionId"]
                    _reg_org = _pc_session["engineOrigin"]
                    _reg_cwd = _pc_session["cwd"]
                _sid = str(obj.get("targetSession") or "").strip() or \
                    (self.headers.get("X-Target-Session") or "").strip() or _reg_sid
                _origin = (str(obj.get("engineOrigin") or "").strip()
                           or (self.headers.get("X-Engine-Origin") or "").strip()
                           or _reg_org)
                if _reg_cwd and not os.environ.get("VF_CHAIR_CWD"):
                    import deliver as _deliver_mod
                    _deliver_mod.CHAIR_CWD = _reg_cwd
                # 投递统一加 [语音] 前缀（李浩点单 07:45）＋多 focus 身份前缀（09:52）
                prefix = "[语音·%s] " % (speaker or "未知")
                # PC 无明文 token：入内存待投队列，由已鉴权 GUI 同源直投（A1）
                if _IS_PC and not os.environ.get("VF_ENGINE_BASE") and not os.environ.get("VF_TOKEN_CFG"):
                    with _pc_deliver_lock:
                        _pc_deliver_seq[0] += 1
                        qid = "d%d" % _pc_deliver_seq[0]
                        _pc_deliver_queue.append({"id": qid, "text": prefix + text,
                                                  "mode": mode, "sessionId": _sid,
                                                  "ts": time.strftime("%Y-%m-%d %H:%M:%S")})
                    log("DELIVER-QUEUED id=%s mode=%s sid=%s" % (qid, mode, _sid[:24] or "-"))
                    self._json(200, {"ok": True, "queued": True, "id": qid,
                                     "message": "已转交 GUI 投递"})
                    return
                if _sid and not _sid.startswith("session-"):
                    log("DELIVER 400 sid-shape=%r" % _sid[:20])
                    self._json(400, {"error": "targetSession 须 session- 前缀（裸 UUID=子代理会话，不投）",
                                     "got": _sid[:24]})
                    return
                if _sid:
                    log("DELIVER-TARGET explicit sid=%s" % _sid[:24])
                res = deliver_text(prefix + text, mode=mode, session_id=_sid,
                                   engine_origin=_origin)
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

# ---------------------------------------------------------------- TTS 文本规范化 + 中文发音习惯（2026-12-25 李浩令）
# 管线最前层：TN（数字读法决策/时间戳/连字符）→ polyphone 正则上下文消歧 →
# polyphone 词组热注入 → 英文 G2P IPA 原音 → 音节谐音兜底 → OfflineTts。
# 所有变更走原子写+备份链，lexicon 任何重写前先并入 polyphone/现学英文词，保证不丢。
def _tts_prepare_text(text):
    """合成前文本规范化链（TN → polyphone 正则消歧 → 词组日志）。返回送 TTS 的文本。"""
    if not text:
        return text
    try:
        t, n1 = text_norm.normalize(text)
        t, n2 = text_norm.split_hyphen_alnum(t)
        t, n3 = text_norm.split_underscores(t)
        hit = n1 + n2 + n3
        if hit:
            log("TTS-TN hit=%d text40=%r -> %r" % (hit, text[:40], t[:60]))
    except Exception as e:  # noqa: BLE001
        log("TTS-TN fail: %r" % (e,))
        t = text
    try:
        t = polyphone_sync.prepare_text(t, ROOT, log)
        n_word = polyphone_sync.polyphone_hits(t, ROOT)
        if n_word:
            log("TTS-POLY words hit=%d text40=%r" % (n_word, text[:40]))
    except Exception as e:  # noqa: BLE001
        log("TTS-POLY rules fail: %r" % (e,))
    return t


class GuardedThreadingHTTPServer(ThreadingHTTPServer):
    # 2027-01-01 僵尸雪球治本：Windows 下 SO_REUSEADDR 允许双绑，端口已被占也起
    # 得起来 → 探活失灵、僵尸叠僵尸。关掉它，双开第二只 bind 必炸退出。
    allow_reuse_address = False


_LAST_ACT = {"t": time.time()}  # 空闲退出：最后一次请求时刻（Handler 每请求刷新）


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8737)
    ap.add_argument("--no-preload", action="store_true")
    args = ap.parse_args()
    # 2026-12-24 开箱律：缺模型/预热失败不再退出——服务照常起，/health 如实报
    # asrLoaded=false + /asr 返回 503 引导下载，/models/download 可补齐。
    # 旧逻辑 sys.exit(2) 会让新用户裸环境 spawn 即死（模型五件套 239MB 还没下），
    # 自动拉起链永远等不到端口，且死因只有翻 server.log 才看得到。
    if not os.path.exists(ASR_MODEL) or not os.path.exists(ASR_TOKENS):
        log("WARN: asr model missing: %s / %s —— 服务仍启动（/asr 将 503，可走 /models/download 补齐）"
            % (ASR_MODEL, ASR_TOKENS))
    if not args.no_preload:
        try:
            ASR_CORE.ensure()
        except Exception as e:
            log("WARN: preload failed: %r —— 服务仍启动（/asr 将 503）: %r" % (e, e))
    # 2026-12-26 根因修复：把权威模型根注入两个子模块，同步重算 import 期派生的
    # MODEL_DIR / MODEL_CANDIDATES / MODEL_PATH，杜绝 cwd 漂移时 speaker_gate /
    # tenvad_check 各自猜到空 ~/.dsh-launch/models（CAM++ / TenVAD 双缺）。
    speaker_gate.bind_models_root(MODELS_ROOT)
    tenvad_check.bind_models_root(MODELS_ROOT)
    # 2027-01-01 硬守卫：bind 前 TCP connect 探活，端口已有活实例则直接让位退出，
    # 杜绝双实例叠僵尸（此前实例叠到 21 只 edge_tts 的同族问题在 asr 侧提前阻断）。
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    probe.settimeout(1.5)
    try:
        probe.connect(("127.0.0.1", args.port))
        print("asr_server: port %d already in use by a live instance, exit 0" % args.port)
        return
    except OSError:
        pass
    finally:
        probe.close()
    srv = GuardedThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    # 实例身份：日志打全（跨实例对账锚——08:46 副本实例占主位 27 分钟无人察觉的洞）
    log("listening on http://127.0.0.1:%d instance=%s" % (args.port, INSTANCE_ID))
    log("instance paths: modelsRoot=%s profile=%s" % (MODELS_ROOT, speaker_gate.PROFILE_PATH))
    if _migrate_legacy_profile():
        log("PROFILE-MIGRATE done: %s → %s（.bak-migrated 已留档）"
            % (_LEGACY_PROFILE, speaker_gate.PROFILE_PATH))
    # 空闲退出：N 分钟（env ASR_IDLE_EXIT_MIN，默认 10）无任何请求则自行 shutdown，
    # 防止长存实例在引擎重启/换工作区后变成无人认领的僵尸占着模型内存。
    def _idle_watchdog():
        ttl_min = float(os.environ.get("ASR_IDLE_EXIT_MIN", "10"))
        if ttl_min <= 0:
            return
        while True:
            time.sleep(30)
            idle = time.time() - _LAST_ACT["t"]
            if idle >= ttl_min * 60:
                log("IDLE-EXIT: no requests for %.0f min, shutting down (pid=%d)"
                    % (idle / 60.0, os.getpid()))
                srv.shutdown()
                return
    threading.Thread(target=_idle_watchdog, daemon=True, name="asr-idle-watchdog").start()
    try:
        srv.serve_forever()
    finally:
        log("server loop exited (pid=%d)" % os.getpid())

if __name__ == "__main__":
    # 12-25 结构加固（手机侧 e0d9e51 并回）：启动前清自身目录 __pycache__——
    # sdcard(fuse) mtime 不可靠，引擎重启后由 voice-ensure/面板拉起的实例曾两轮
    # （23:55、01:19）import 到陈旧字节码（deliver 行为退回旧版=engineOrigin 链失效
    # 连 3090），清掉强制按盘上源编译。PC 侧同样受益，不触碰任何其他文件。
    import shutil as _shutil
    try:
        _shutil.rmtree(os.path.join(os.path.dirname(os.path.abspath(__file__)), "__pycache__"),
                       ignore_errors=True)
    except Exception:
        pass
    main()
