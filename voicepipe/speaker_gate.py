#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
speaker_gate.py —— CAM++ 声纹门禁（三期提前，2026-12-21 08:04 队列重排到队首）。

模型：/sdcard/1/dsh/models/speaker/（只读）3dspeaker_...common_advanced.onnx 优先，
     失败回落 campplus_sv_zh-cn_16k-common.onnx。192 维 embedding。
流程：16k PCM → SpeakerEmbeddingExtractor(create_stream→accept→input_finished→compute)
     → 与 profile 内 N 向量逐一余弦（numpy 自算，mgr.score 实测=向量平均后余弦，
       多向量 max 语义自己算更可控）→ max ≥ 阈值放行。
Profile：/sdcard/1/dsh/src/voice-freehands/speaker-profile.json
     {"owner":"lihao","vectors":[{vec:[...192],label:"正常",ts:"..."},...],"createdAt":"..."}
红线：models/ 只读；阈值可调走 profile 文件 threshold 字段（默认 0.6）。
"""
import collections
import json
import os
import threading
import time

import numpy as np

# 模型根跟 asr_server 同一口径：AIYAYI_MODELS_DIR 覆盖，默认=本文件上两级/models
# （src/voice-freehands → 工作区根），2026-12-23 目录收敛定案。
# MODELS_ROOT：与 asr_server._default_models_root() 同链（2026-12-24 开箱化）：
# env AIYAYI_MODELS_DIR > 服务目录父目录名是 src → src 父目录/models（源码仓布局）
# > 持久区候选（Android /sdcard/1/dsh/models 优先；包布局绝不落 node_modules）。
_MODELS_ROOT = os.environ.get("AIYAYI_MODELS_DIR")
if not _MODELS_ROOT:
    _parent = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if os.path.basename(_parent) == "src":
        _MODELS_ROOT = os.path.join(os.path.dirname(_parent), "models")
    else:
        # 包布局：从 cwd 向上找当前会话工作区根（与 asr_server._default_models_root 同链）
        _cur = os.path.abspath(os.getcwd())
        for _ in range(8):
            if (os.path.isfile(os.path.join(_cur, "src", "voicepipe", "asr_server.py"))
                    or os.path.isfile(os.path.join(_cur, "源码", "dsh-aiyayi", "voicepipe", "asr_server.py"))):
                _MODELS_ROOT = os.path.join(_cur, "models")
                break
            _up = os.path.dirname(_cur)
            if _up == _cur:
                break
            _cur = _up
        if not _MODELS_ROOT:
            _candidates = [
                "/sdcard/1/dsh/models",
                os.path.join(os.path.expanduser("~"), ".dsh-launch", "models"),
                os.path.join(os.path.expanduser("~"), "dsh", "models"),
            ]
            _MODELS_ROOT = next((c for c in _candidates if os.path.isdir(c)),
                                _candidates[0] if os.path.isdir("/sdcard") else _candidates[1])
MODELS_ROOT = _MODELS_ROOT
MODEL_DIR = os.path.join(MODELS_ROOT, "speaker")
MODEL_CANDIDATES = [
    os.path.join(MODEL_DIR, "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"),
    os.path.join(MODEL_DIR, "campplus_sv_zh-cn_16k-common.onnx"),
]


def bind_models_root(root):
    """权威模型根注入（asr_server 2026-12-26 根因修复契约）：cwd 漂移时同步重算
    import 期派生的 MODELS_ROOT / MODEL_DIR / MODEL_CANDIDATES。"""
    global MODELS_ROOT, MODEL_DIR, MODEL_CANDIDATES
    if not root:
        return
    MODELS_ROOT = root
    MODEL_DIR = os.path.join(MODELS_ROOT, "speaker")
    MODEL_CANDIDATES = [
        os.path.join(MODEL_DIR, "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"),
        os.path.join(MODEL_DIR, "campplus_sv_zh-cn_16k-common.onnx"),
    ]
# PROFILE_PATH：脚本目录自适应（2026-12-24 开箱化：与 dsh-aiyayi 包内副本对齐，
# 部署到任何位置 profile 都落自身目录；AIYAYI_PROFILE_PATH 环境变量可覆盖）。
PROFILE_PATH = os.environ.get("AIYAYI_PROFILE_PATH") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "speaker-profile.json")
DEFAULT_THRESHOLD = 0.6          # 10:20 校准：0.56 相似度曾误放非本人声音 → 默认 0.6
DEFAULT_OWNER = "主人"           # 发布化：通用默认名（不写死个人名），用户可随时改名
THRESHOLD_MIN, THRESHOLD_MAX = 0.45, 0.80   # UI 滑块范围（服务端同样夹取，防越界）
RECENT_MAX = 200                 # gate 记录环形缓冲上限（最近 N 条，给管理页调参对照）

_recent = collections.deque(maxlen=RECENT_MAX)

_lock = threading.Lock()
_ex = None
_dim = None
_model_name = None


def _is_owner_name(prof, name):
    """owner 判定兼容旧数据：owner 字段 / 第一条注册的说话人 / 自定义 isOwner 标志 任一命中。
    防误删的是「主人这个身份」，不绑死字段值叫什么名字（发布化 10:26）。"""
    if not prof:
        return False
    sps = prof.get("speakers") or []
    if sps and sps[0].get("name") == name:
        return True
    if prof.get("owner") and prof.get("owner") == name:
        return True
    return any(s.get("name") == name and s.get("isOwner") for s in sps)


def record_gate(g):
    """记录一条 gate 判定（门禁关闭时调用，便于对照调参）。只留 score/decision/speaker/ts。"""
    if not g:
        return
    _recent.append({"ts": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "score": g.get("score"), "threshold": g.get("threshold"),
                    "decision": g.get("decision"), "speaker": g.get("speaker"),
                    "hint": g.get("hint")})


def recent(n: int = 5):
    """最近 N 条 gate 记录，新的在前。"""
    n = max(1, min(int(n or 5), RECENT_MAX))
    items = list(_recent)[-n:]
    items.reverse()
    return {"recent": items, "count": len(_recent), "max": RECENT_MAX}


def _load():
    global _ex, _dim, _model_name
    if _ex is not None:
        return
    import sherpa_onnx
    last_err = None
    for path in MODEL_CANDIDATES:
        if not os.path.exists(path):
            continue
        try:
            cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
                model=path, num_threads=2, debug=0, provider="cpu")
            ex = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)
            _ex, _dim, _model_name = ex, ex.dim, os.path.basename(path)
            return
        except Exception as e:  # noqa: PERF203
            last_err = e
    raise RuntimeError("no speaker model loadable: %r" % last_err)


def _cos(a, b):
    a = np.asarray(a, dtype=np.float32)
    b = np.asarray(b, dtype=np.float32)
    na, nb = np.linalg.norm(a), np.linalg.norm(b)
    if na == 0 or nb == 0:
        return 0.0
    return float(np.dot(a, b) / (na * nb))


def extract_embedding(pcm16: bytes, rate: int = 16000):
    """16bit LE PCM → 192 维向量。走与 ASR 同一条音频（前端 16k + GainNode 后信号）。"""
    with _lock:
        _load()
        samples = np.frombuffer(pcm16, dtype="<i2").astype(np.float32) / 32768.0
        if rate != 16000:
            n_out = int(len(samples) * 16000 / rate)
            x_old = np.linspace(0.0, 1.0, len(samples), endpoint=False)
            x_new = np.linspace(0.0, 1.0, n_out, endpoint=False)
            samples = np.interp(x_new, x_old, samples).astype(np.float32)
        if len(samples) < int(rate * 0.6):
            raise ValueError("audio too short for embedding (%.2fs)" % (len(samples) / rate))
        stream = _ex.create_stream()
        stream.accept_waveform(16000, samples)
        stream.input_finished()
        return np.asarray(_ex.compute(stream), dtype=np.float32)


def _read_profile():
    """读 profile。2026-12-24 三态硬化（李浩定案）：文件不存在=新环境返回 None
    （开箱放行链路用）；文件存在但读取/解析失败=抛 RuntimeError（fail-closed，
    调用方按拒绝处理+日志+页面提示），绝不能静默当零用户放行——08:46 副本实例
    事故+12-24 排障轮的教训形状：静默空态把「坏了」伪装成「没注册过」。"""
    if not os.path.exists(PROFILE_PATH):
        return None
    try:
        with open(PROFILE_PATH, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError) as e:
        raise RuntimeError("speaker profile 损坏或不可读（%s）：%s —— 门禁 fail-closed 拒绝，请检查文件或恢复备份"
                           % (PROFILE_PATH, e))


def _normalize(prof):
    """旧结构（顶层 vectors）→ 新结构 speakers:[{name,policy,vectors}]。纯内存，不写盘。"""
    if not prof:
        return {"owner": DEFAULT_OWNER, "speakers": [], "enabled": True, "threshold": DEFAULT_THRESHOLD}
    if "speakers" in prof:
        return prof
    vecs = [{"vec": v["vec"], "label": v.get("label", ""), "ts": v.get("ts", ""),
             "source": "enroll"} for v in prof.get("vectors", [])]
    owner = prof.get("owner") or DEFAULT_OWNER
    return {"owner": owner,
            "speakers": [{"name": owner, "policy": "focus",
                          "vectors": vecs}] if vecs else [],
            "enabled": prof.get("enabled", True),
            "threshold": prof.get("threshold", DEFAULT_THRESHOLD)}


def gate(pcm16: bytes, rate: int = 16000):
    """门禁判定（多说话人 policy 版，08:17 升级单）。
    语义：专注开=只有 focus 说话人过闸；关=全部放行除 deny（绝对黑名单）；
    未注册=ignore（专注开拒、关放行）。
    返回 {decision:'pass'|'rejected'|'ignore'|'no-profile', score, threshold,
          speaker, policy, model}
    """
    vec = extract_embedding(pcm16, rate)
    # 三态硬化：profile 损坏（存在但解析失败）→ fail-closed 拒绝并提示，
    # 绝不静默走 no-profile 放行（12-24 排障轮教训形状）。
    try:
        prof = _normalize(_read_profile())
    except RuntimeError as _rp:
        g = {"decision": "rejected", "score": None, "threshold": None,
             "speaker": None, "policy": None, "hint": "profile_error",
             "error": str(_rp), "model": _model_name}
        record_gate(g)
        return g
    threshold = prof.get("threshold", DEFAULT_THRESHOLD)
    # 09:19 语义修正：focus 匹配与 deny 命中分离——
    # focus 池找 max 余弦（过阈值放行）；deny 池独立检查（任一向量超阈值=无条件拒）。
    # 旧实现混在"最优归属"里，环境音可能借道 deny 高分被算作成功匹配后走错分支。
    best = (-1.0, None)   # (score, focus speaker)
    deny_hit = -1.0
    for sp in prof.get("speakers", []):
        for item in sp.get("vectors", []):
            try:
                s = _cos(vec, item["vec"])
            except (KeyError, TypeError, ValueError):
                continue
            if sp.get("policy") == "deny":
                if s > deny_hit:
                    deny_hit = s
                continue  # deny 向量不参与 focus 最优匹配
            if s > best[0]:
                best = (s, sp)
    score, sp = best
    # deny 命中即拒，优先于 focus 通过（李浩 09:20 拍板：宁严勿漏——
    # 被拉黑声音若因与主人相似就放行，黑名单形同虚设；主人误拒可重说/调阈值，拉黑漏进无自愈）
    if deny_hit >= threshold:
        g = {"decision": "rejected", "score": round(deny_hit, 4),
             "threshold": threshold, "speaker": None, "policy": "deny",
             "hint": "deny_list", "model": _model_name}
        record_gate(g)
        return g
    if sp is None:
        # 09:21 语义统一 + 12-24 开箱律修订：sp is None 有两种成因，必须拆开——
        # ① profile 里完全没有任何说话人向量（新用户开箱态/手动清空）= no-profile
        #   放行（服务端 pass-through + noProfile 提示，开箱即用不拦路；这是
        #   no-profile 唯一产出点，此前该分支是死代码、空 profile 会被
        #   below_threshold 误拒=新用户第一句话就被 403）；
        # ② 有 focus 定义但全部比对不中 = below_threshold 拒（主人声没匹配上）。
        # 门禁关（enabled=false）恒放行。与 lead 侧 403 hint 三细分口径对齐。
        has_any_vector = any(
            len(sp_any.get("vectors") or []) > 0
            for sp_any in prof.get("speakers", [])
        )
        if not prof.get("enabled", True) or not has_any_vector:
            g = {"decision": "no-profile" if has_any_vector is False else "pass",
                 "score": None, "threshold": threshold,
                 "speaker": None, "policy": None, "model": _model_name}
            record_gate(g)
            return g
        g = {"decision": "rejected", "score": None, "threshold": threshold,
             "speaker": None, "policy": None, "hint": "below_threshold",
             "model": _model_name}
        record_gate(g)
        return g
    policy = sp.get("policy", "focus")
    name = sp.get("name", "?")
    hint = None
    if policy == "deny":
        decision = "rejected"      # 绝对黑名单，不随开关变
        hint = "deny_list"
    elif policy == "focus":
        decision = "pass" if prof.get("enabled", True) else "pass"  # 关门禁也放行 focus
    else:
        decision = "ignore" if prof.get("enabled", True) else "pass"
    # score 过闸判定只对 focus/未注册生效；deny 无条件拒
    # score 过闸判定只对 focus/未注册生效；deny 无条件拒。
    # 12-24 语义对齐：门禁关（交流模式）时 score 阈值判定跳过——原实现这行在开关
    # 判定之后无条件生效，enabled=False 时短句/噪音环境 score<阈值照样拒，把
    # 交流模式拒在门外（现状样本：profile enabled=False、focus 向量、静音输入
    # score=-0.1284 < 0.6 → decision=rejected，2026-12-24 08:24 TEST3b 实测）。
    # 对齐后：关=focus 命中即放行（deny 黑名单仍在更早分支无条件拒，宁严勿漏不变）。
    if prof.get("enabled", True) and policy == "focus" and score < threshold:
        decision = "rejected"
        hint = "below_threshold"
    g = {"decision": decision, "score": round(score, 4), "threshold": threshold,
         "speaker": name, "policy": policy, "hint": hint, "model": _model_name}
    record_gate(g)
    return g


def enroll(pcm16: bytes, label: str, rate: int = 16000, speaker: str = DEFAULT_OWNER):
    """注册/追加声纹样本到指定说话人（默认 DEFAULT_OWNER）。"""
    vec = extract_embedding(pcm16, rate)
    with _lock:
        prof = _normalize(_read_profile())
        if not prof.get("owner"):
            prof["owner"] = DEFAULT_OWNER
        sps = prof.setdefault("speakers", [])
        sp = next((x for x in sps if x.get("name") == speaker), None)
        if sp is None:
            first = len(sps) == 0
            sp = {"name": speaker, "policy": "focus", "vectors": []}
            if first:
                # 第一条注册 = 主人位（改名/改 owner 都保住这个标志）
                sp["isOwner"] = True
                prof["owner"] = speaker
            sps.append(sp)
        sp["vectors"].append({
            "vec": [round(float(x), 5) for x in vec],
            "label": (label or "").strip()[:16] or "未命名",
            "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
            "source": "enroll",
        })
        prof["model"] = _model_name
        _write_profile(prof)
        return {"added": True, "speaker": speaker, "total": len(sp["vectors"]),
                "dim": _dim, "model": _model_name}


def read_state():
    prof = _normalize(_read_profile())
    owner = prof.get("owner") or DEFAULT_OWNER
    owner_name = owner
    sps = prof.get("speakers", [])
    if not sps and not (owner in (None, "")):
        owner_name = owner  # 空库：owner 只是默认注册名
    elif sps and not any(s.get("name") == owner or s.get("isOwner") for s in sps):
        # owner 字段陈旧（改过名没同步）：以第一条说话人为准
        owner_name = sps[0].get("name")
    return {
        "enabled": bool(prof.get("enabled", True)),
        "owner": owner_name,
        "thresholdMin": THRESHOLD_MIN, "thresholdMax": THRESHOLD_MAX,
        "threshold": prof.get("threshold", DEFAULT_THRESHOLD),
        "model": _model_name,
        "dim": _dim,
        "speakers": [{"name": s.get("name"), "policy": s.get("policy"),
                      "vectors": [{"label": v.get("label", ""), "ts": v.get("ts", ""),
                                   "source": v.get("source", "")}
                                  for v in s.get("vectors", [])]}
                     for s in prof.get("speakers", [])],
    }


def set_state(enabled=None, threshold=None, remove_index=None, speaker=None):
    """改配置：开关/阈值/删样本（speaker 名下第 remove_index 条）。"""
    with _lock:
        prof = _normalize(_read_profile())
        if enabled is not None:
            prof["enabled"] = bool(enabled)
        if threshold is not None:
            t = float(threshold)
            if not (THRESHOLD_MIN <= t <= THRESHOLD_MAX):
                raise ValueError("threshold 超出范围 [%.2f, %.2f]" % (THRESHOLD_MIN, THRESHOLD_MAX))
            prof["threshold"] = round(t, 2)
        if remove_index is not None and speaker:
            sps = prof.get("speakers", [])
            sp = next((x for x in sps if x.get("name") == speaker), None)
            if not sp:
                raise ValueError("speaker not found: %s" % speaker)
            vs = sp.get("vectors", [])
            if 0 <= int(remove_index) < len(vs):
                sp["vectors"] = vs[:int(remove_index)] + vs[int(remove_index) + 1:]
            else:
                raise ValueError("vector index out of range")
        # 安全自留：主人不许被设 deny（防手滑锁死主人）——owner 按「第一条说话人」判定
        for sp in prof.get("speakers", []):
            if _is_owner_name(prof, sp.get("name")) and sp.get("policy") == "deny":
                sp["policy"] = "focus"
        _write_profile(prof)
    return read_state()


def set_speaker(name, policy=None, remove=False, new_name=None):
    """说话人管理：加（默认 focus）/改 policy/改名/删。

    改名（10:24 单）：只动名字，向量不动 → gate 比对零影响，[语音·新名字] 前缀即时生效。
    owner 也允许改名；防误删照旧（owner = 第一条说话人 / owner 字段 / isOwner 标志）。
    """
    if not name or not str(name).strip():
        raise ValueError("speaker name required")
    name = str(name).strip()[:24]
    with _lock:
        prof = _normalize(_read_profile())
        sps = prof.setdefault("speakers", [])
        sp = next((x for x in sps if x.get("name") == name), None)
        if new_name is not None:
            new_name = str(new_name).strip()[:24]
            if not new_name:
                raise ValueError("新名字不能为空")
            if new_name != name and any(x.get("name") == new_name for x in sps):
                raise ValueError("已有同名说话人：%s" % new_name)
            if sp is None:
                raise ValueError("speaker not found: %s" % name)
            sp["name"] = new_name
            if prof.get("owner") == name or _is_owner_name(prof, name):
                prof["owner"] = new_name
            _write_profile(prof)
            return read_state()
        if remove:
            if _is_owner_name(prof, name):
                raise ValueError("不能删除 owner（%s）" % name)
            if sp:
                sps.remove(sp)
        else:
            if policy is not None and policy not in ("focus", "deny"):
                raise ValueError("policy must be focus|deny")
            if sp is None:
                sp = {"name": name, "policy": policy or "focus", "vectors": []}
                if len(sps) == 0:
                    sp["isOwner"] = True
                    prof["owner"] = name
                sps.append(sp)
            elif policy is not None:
                if _is_owner_name(prof, name) and policy == "deny":
                    raise ValueError("不能把 owner（%s）设为 deny" % name)
                sp["policy"] = policy
        _write_profile(prof)
    return read_state()


def _write_profile(prof):
    tmp = PROFILE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(prof, f, ensure_ascii=False)
    os.replace(tmp, PROFILE_PATH)


def model_status():
    try:
        with _lock:
            _load()
        return {"loaded": True, "model": _model_name, "dim": _dim}
    except Exception as e:  # noqa: BLE001
        return {"loaded": False, "error": str(e)}
