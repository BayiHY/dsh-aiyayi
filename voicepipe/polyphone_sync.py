#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
中文发音习惯 polyphone.txt 热注入 + 正则上下文消歧（2026-12-25 李浩令 PC 齐装）。

顺序：text_norm.py（TN/数字读法决策）→ 本模块正则规则 → polyphone 词组 lexicon
→ 英文 G2P IPA 原音 → 音节谐音兜底 → OfflineTts。

- mtime_ns/size 零开销检测 polyphone.txt 变更，变更才并入 lexicon；
- 词组行与 lexicon.txt 同格式，用户行覆盖同名词组（含基础冲突行「重装」等）；
- 正则规则行 `目标字 替换字 | 正则`（恰好 2 捕获组）只改合成输入不改原文；
- 现学英文词镜像（612 条 IPA 词条）每次同步并集补齐，服务重启/重建 lexicon 不丢；
- 写入走 tmp + os.replace 原子替换，写前留 .bak-时间戳 备份。
"""
import os
import re
import shutil
import time

_TN_CACHE = {}
_LEX_SYNC_CACHE = {}


def _lex_backup(lex_p, tag):
    try:
        ts = time.strftime("%Y%m%d-%H%M%S")
        dst = "%s.bak-%s-%s" % (lex_p, ts, tag)
        if not os.path.exists(dst):
            shutil.copy2(lex_p, dst)
    except OSError as e:
        log("TTS-LEX backup fail: %r" % (e,))


def _lex_atomic_merge(lex_p, additions, replacements, tag):
    """原子并入/覆盖 lexicon 词条；保留其余所有原始行（含引擎自学尾部 IPA 词条）。"""
    if not additions and not replacements:
        return 0, 0
    with open(lex_p, "rb") as f:
        raw = f.read()
    crlf = b"\r\n" in raw
    lines = raw.decode("utf-8").splitlines()
    seen = set()
    changed = 0
    out = []
    for ln in lines:
        s = ln.strip()
        if not s or s.startswith("#"):
            out.append(ln)
            continue
        sp = s.split(" ", 1)
        if len(sp) != 2:
            out.append(ln)
            continue
        key = sp[0].lower()
        if key in seen:
            continue
        seen.add(key)
        if key in replacements:
            new = "%s %s" % (key, replacements[key])
            if new != s:
                changed += 1
            out.append(new)
        else:
            out.append(ln)
    add_n = 0
    for key, ph in additions.items():
        if key not in seen:
            out.append("%s %s" % (key, ph))
            seen.add(key)
            add_n += 1
    body = ("\r\n" if crlf else "\n").join(out) + ("\r\n" if crlf else "\n")
    if body.encode("utf-8") == raw:
        return 0, 0
    _lex_backup(lex_p, tag)
    tmp = lex_p + ".tmp-%d" % os.getpid()
    with open(tmp, "wb") as f:
        f.write(body.encode("utf-8"))
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, lex_p)
    return add_n, changed


def _polyphone_load(ROOT):
    """读 polyphone.txt：返回 (词组行 dict, 正则规则 list, 签名 (mtime_ns, size))。"""
    p = os.path.join(ROOT, "polyphone.txt")
    try:
        st = os.stat(p)
        sig = (st.st_mtime_ns, st.st_size)
    except OSError:
        return {}, [], None
    cache = _TN_CACHE.get(p)
    if cache and cache[0] == sig:
        return cache[1], cache[2], sig
    words, rules = {}, []
    try:
        with open(p, encoding="utf-8") as f:
            for ln in f:
                s = ln.strip()
                if not s or s.startswith("#"):
                    continue
                if "|" in s:
                    try:
                        left, pat = s.split("|", 1)
                        target, rep = left.strip().split(None, 1)
                        compiled = re.compile(pat.strip())
                        if compiled.groups != 2:
                            raise ValueError("groups=%d" % compiled.groups)
                        rules.append((target, rep.strip(), compiled))
                    except Exception as e:  # noqa: BLE001
                        log("TTS-POLY rule skip %r: %r" % (s[:60], e))
                    continue
                sp = s.split()
                if len(sp) >= 2:
                    words[sp[0].lower()] = " ".join(sp[1:])
    except OSError as e:
        log("TTS-POLY load fail: %r" % (e,))
        return {}, [], sig
    _TN_CACHE[p] = (sig, words, rules)
    return words, rules, sig


def _mirror_path(ROOT):
    """现学英文词镜像：按记忆根多层兜底，找不到返回 None。"""
    cands = []
    home = os.environ.get("AIYAYI_HOME")
    if home:
        cands.append(os.path.join(home, "docs", "shared", "voice", "lexicon-现学英文词镜像"))
    # 从 ROOT 逐级向上找记忆根（PC 装位在 C:\Users\LH\.dsh\profiles\desktop\node_modules\dsh-aiyayi\voicepipe）
    d = os.path.abspath(ROOT)
    for _ in range(8):
        cands.append(os.path.join(d, "记忆", "docs", "shared", "voice", "lexicon-现学英文词镜像"))
        cands.append(os.path.join(d, "docs", "shared", "voice", "lexicon-现学英文词镜像"))
        parent = os.path.dirname(d)
        if parent == d:
            break
        d = parent
    # 常见非系统盘记忆根兜底
    for drv in ("F:", "G:", "I:", "J:", "E:", "D:"):
        cands.append(os.path.join(drv + os.sep, "阿依娅伊", "记忆", "docs", "shared", "voice",
                                  "lexicon-现学英文词镜像"))
    for c in cands:
        if os.path.isfile(c):
            return c
    return None


def maybe_polyphone_sync(ROOT, lex_p, tok_p, log_fn):
    """polyphone.txt 变更才并集 lexicon；用户行覆盖同名词组。返回 (词组数, 规则数, 新增, 覆盖)。"""
    global log
    log = log_fn
    words, rules, sig = _polyphone_load(ROOT)
    if not words and not rules:
        return 0, 0, 0, 0
    st = None
    try:
        st = os.stat(lex_p)
    except OSError:
        return len(words), len(rules), 0, 0
    cache = _LEX_SYNC_CACHE.get(lex_p)
    if cache and cache[0] == sig and cache[1] == st.st_size and cache[2] == st.st_mtime_ns:
        return len(words), len(rules), 0, 0
    additions, replacements = {}, {}
    # 中文拼音词组行不校验 tokens.txt（phones 由拼音 FST 处理，tokens.txt 只列
    # 英文 IPA 单字符 token；早期校验曾把 62 行全误杀成 invalid phoneme skip）。
    # 仅校验含逗号等异形拼音的异常行，避免写坏 lexicon。
    for k, ph in words.items():
        if any(ch not in "abcdefghijklmnopqrstuvwxyz012345 " for ch in ph.replace(",", "")):
            log("TTS-POLY invalid phoneme skip %s %s" % (k, ph))
            continue
        replacements[k] = ph
    # 英文 IPA 词条按 tokens.txt 100% 覆盖校验（防无效 IPA token 打碎 OfflineTts）
    valid_tokens = None
    if tok_p and os.path.isfile(tok_p):
        try:
            with open(tok_p, encoding="utf-8") as f:
                valid_tokens = {ln.rstrip("\n").split(" ", 1)[0] for ln in f if ln.strip()}
        except OSError:
            pass
    mir = _mirror_path(ROOT)
    mir_n = 0
    if mir:
        try:
            with open(mir, encoding="utf-8") as f:
                for ln in f:
                    s = ln.strip()
                    if not s or s.startswith("#"):
                        continue
                    sp = s.split(None, 1)
                    if len(sp) == 2 and re.match(r"^[A-Za-z]", sp[0]):
                        if valid_tokens is not None and any(ch not in valid_tokens for ch in sp[1].replace(" ", "")):
                            log("TTS-POLY mirror IPA invalid skip %s %s" % (sp[0], sp[1]))
                            continue
                        additions[sp[0].lower()] = sp[1]
                        mir_n += 1
        except OSError as e:
            log("TTS-POLY lexicon mirror read fail: %r" % (e,))
    added, changed = _lex_atomic_merge(lex_p, additions, replacements, "polyphone")
    log("TTS-POLY sync words=%d rules=%d mirror=%d added=%d replaced=%d sig=%s" % (
        len(words), len(rules), mir_n, added, changed, sig))
    st2 = os.stat(lex_p)
    _LEX_SYNC_CACHE[lex_p] = (sig, st2.st_size, st2.st_mtime_ns)
    return len(words), len(rules), added, changed


def prepare_text(text, ROOT, log_fn):
    """合成前：polyphone 正则上下文消歧（只动合成输入，不动原文）。"""
    global log
    log = log_fn
    if not text:
        return text
    _words, rules, _sig = _polyphone_load(ROOT)
    n_rule = 0
    t = text
    for _target, rep, rgx in rules:
        # 竖线前格式：`目标字 替换字 | 正则`，恰好两个捕获组（组1=前文语境、组2=目标字）
        # 命中时把组2【替换】为同音替换字（2026-12-27 手机侧修正：原实现是"插入+保留"
        # →「干一行」→「干一航行」多出一个 xíng 音节，实测坐实 0.93s/4音节；替换后
        # 「干一航」走 lexicon 词组/单字链 gan1-yi1-hang2 恰为 3 音节）。
        # 例：([0-9一二两三四五六七八九十百千万亿]+\s*)(行)(?![人们]) → 「一行」→「一航」
        # 但「一行人」被 (?![人们]) 排除，保持 xing2。
        t, k = rgx.subn(lambda m: m.group(1) + rep, t)
        n_rule += k
    if n_rule:
        log("TTS-POLY rules hit=%d text40=%r -> %r" % (n_rule, text[:40], t[:60]))
    return t


def polyphone_hits(text, ROOT):
    """词组命中计数（日志对账用）。"""
    words, _rules, _sig = _polyphone_load(ROOT)
    tl = text.lower()
    return sum(1 for k in words if k and k in tl)
