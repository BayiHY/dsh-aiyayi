#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
英文 G2P 原音链（2026-12-25 PC 端补齐，对齐手机端正典四层瀑布）：

① 谐音词表（phonetic_fallback.PHRASE_WORDS，高频稳定区/品牌官方译名——保留"官方名"待遇）
   → ② NLTK cmudict + 双 tagger 查真音，映射成 matcha tokens.txt 里的 IPA 单字符 token，
      动态注入 lexicon.txt 并触发 OfflineTts 热重建（~7s）
   → ③ 音节拼读（phonetic_fallback）
   → ④ 字母名兜底

判据：IPA 原音优先于谐音；只有 cmudict OOV 或 IPA→tokens 映射失败时才降级谐音。
自愈：nltk 包 / cmudict / averaged_perceptron_tagger_eng / maxent_treebank_pos_tagger
      由 asr_server.py 的 _tts_deps_ensure() 自动 pip/下载；本模块只读报告缺失项。
"""
import os
import re
import threading

__all__ = ["check_deps", "ensure_lexicon", "prepare", "deps_status", "CMU_PHONEMES",
           "NLTK_DATA", "lexicon_entries", "ipa_word_set"]

# 手机端正本实际使用的 NLTK 数据（由 asr_server 自愈清单消费）
NLTK_DATA = (
    "corpora/cmudict",
    "taggers/averaged_perceptron_tagger_eng",
    "taggers/maxent_treebank_pos_tagger",
)

# cmudict 音素 → IPA（matcha-icefall-zh-en tokens.txt 仅 114 个单字符 token，
# 实测「python p ˈ a ɪ θ ɑ n / github ˈ ɡ ɪ t h ʌ b / review r ɪ ˈ v j uː」
# 无 skip unknown token；多字符 ARPAbet / 数字重音一律不合法）。
CMU_PHONEMES = {
    "AA": "ɑ", "AE": "æ", "AH": "ʌ", "AO": "ɔ", "AW": "aʊ", "AY": "aɪ",
    "B": "b", "CH": "tʃ", "D": "d", "DH": "ð", "EH": "ɛ", "ER": "ɚ",
    "EY": "eɪ", "F": "f", "G": "ɡ", "HH": "h", "IH": "ɪ", "IY": "i",
    "JH": "dʒ", "K": "k", "L": "l", "M": "m", "N": "n", "NG": "ŋ",
    "OW": "oʊ", "OY": "ɔɪ", "P": "p", "R": "ɹ", "S": "s", "SH": "ʃ",
    "T": "t", "TH": "θ", "UH": "ʊ", "UW": "u", "V": "v", "W": "w",
    "Y": "j", "Z": "z", "ZH": "ʒ",
}

# cmudict 未收的技术/品牌词；按 tokens.txt 单字符 IPA 逐字核过合法性。
# 英文词一律走原音；汉字固定译名（蓝牙/安卓/微信/三星/华为/小米/抖音/千克…）仍留 PHRASE_WORDS。
TECH_IPA = {
    "github": "ɡ ɪ t h ʌ b", "api": "e ɪ p i a ɪ", "gpt": "d ʒ i p i t i",
    "openai": "o ʊ p ʌ n a ɪ", "chatgpt": "tʃ æ t d ʒ i p i t i",
    "deepseek": "d i p s i k", "matcha": "m ɑ tʃ ɑ", "sherpa": "ʃ ɚ p ʌ",
    "tiktok": "t ɪ k t ɑ k", "qq": "k j u k j u",
    "cpu": "s i p i u", "usb": "j u ɛ s b i", "url": "j u ɑ ɹ ɛ l",
    "http": "e ɪ tʃ t i t i p i", "https": "e ɪ tʃ t i t i p i ɛ s",
    "wifi": "w a ɪ f a ɪ", "ui": "j u a ɪ", "gps": "d ʒ i p i ɛ s",
    "upload": "ʌ p l o ʊ d", "login": "l ɑ ɡ ɪ n",
}

_WORD_RE = re.compile(r"[A-Za-z][A-Za-z'\-]*")
_lock = threading.Lock()
_injected = 0  # 本进程累计注入 lexicon 的词条数（日志/状态用）


def deps_status():
    """只读报告 nltk + 三件数据是否齐备（不触发下载）。"""
    missing = []
    try:
        import nltk
    except ImportError:
        return {"ready": False, "missing": ["nltk"] + list(NLTK_DATA), "nltk": False}
    for res in NLTK_DATA:
        try:
            nltk.data.find(res)
        except LookupError:
            missing.append(res)
    return {"ready": not missing, "missing": missing, "nltk": True}


def check_deps():
    """兼容别名：返回缺失依赖列表（空=齐）。"""
    return deps_status()["missing"]


def _ipa_from_cmu(word, cmu_dict, valid_tokens):
    """cmudict 查词 → IPA 单字符 token 串；任何字符不在 tokens.txt 里返回 None。"""
    phs_list = cmu_dict.get(word.lower())
    if not phs_list:
        return None
    out = []
    for p in phs_list[0]:
        base = re.sub(r"[0-9]+$", "", p)
        ipa = CMU_PHONEMES.get(base)
        if not ipa:
            return None
        for ch in ipa:
            if valid_tokens and ch not in valid_tokens:
                return None
            out.append(ch)
    return " ".join(out)


def lexicon_entries(text, valid_tokens=None):
    """扫描文本里的英文词，返回 {word: 'ipa token ...'}（仅 IPA 原音，不含谐音）。

    去重、跳过 phonetic_fallback 整词表里的官方译名（它们本就按品牌名念，
    不需要也不该被 ARPAbet 音译覆盖）。
    """
    st = deps_status()
    if not st["ready"]:
        return {}, st["missing"]
    try:
        from nltk.corpus import cmudict
        import phonetic_fallback
        cmu = cmudict.dict()
    except Exception as e:  # noqa: BLE001
        return {}, ["import:%r" % (e,)]
    if valid_tokens is None:
        try:
            # tokens.txt 与 lexicon.txt 同目录（由 asr_server 传入更稳）
            import asr_server
            d = os.path.join(asr_server.MODELS_ROOT, *asr_server.TTS_ENGINE_DIR.split("/"))
            valid_tokens = set(_load_tokens(os.path.join(d, "tokens.txt")))
        except Exception:  # noqa: BLE001
            valid_tokens = None
    # 2026-12-25 李浩定「英文单词要用原音、别用谐音」：IPA 原音优先于 PHRASE_WORDS，
    # 仅中文固定译名（bluetooth→蓝牙 等）保留品牌待遇；英文词一律优先走 cmudict IPA。
    entries = {}
    for m in _WORD_RE.finditer(text or ""):
        w = m.group(0)
        key = w.lower()
        if key in entries:
            continue
        ipa = _ipa_from_cmu(key, cmu, valid_tokens)
        if not ipa and key in TECH_IPA:
            ipa = TECH_IPA[key]
            if valid_tokens and any(ch not in valid_tokens for ch in ipa.replace(" ", "")):
                ipa = None
        if ipa:
            entries[w] = ipa
    return entries, []


def ipa_word_set(text, valid_tokens=None):
    """返回本句可走 IPA 原音的小写英文词集合（供谐音兜底只处理 OOV 词）。"""
    entries, _missing = lexicon_entries(text, valid_tokens)
    return {w.lower() for w in entries}


def _load_tokens(path):
    try:
        with open(path, encoding="utf-8") as f:
            return [ln.rstrip("\n").split(" ", 1)[0] for ln in f if ln.strip()]
    except OSError:
        return []


def ensure_lexicon(text, lexicon_path, tokens_path=None):
    """把本句新英文词的 IPA 原音追加进 lexicon.txt；返回 (新增词数, 缺失依赖列表)。

    幂等：已存在的词不重复写；写前整行精确匹配 `^word `，避免把 'python' 误判进 'pythonic'。
    写入失败不抛异常，交调用方看 missing/error。
    """
    entries, missing = lexicon_entries(text, _load_tokens(tokens_path) if tokens_path else None)
    if missing or not entries:
        return 0, missing
    with _lock:
        existing = set()
        try:
            with open(lexicon_path, encoding="utf-8") as f:
                for ln in f:
                    sp = ln.strip().split(" ", 1)
                    if len(sp) == 2:
                        existing.add(sp[0].lower())
        except OSError:
            pass
        add = [(w, ipa) for w, ipa in entries.items() if w.lower() not in existing]
        if add:
            with open(lexicon_path, "a", encoding="utf-8") as f:
                for w, ipa in add:
                    f.write("%s %s\n" % (w, ipa))
            global _injected
            _injected += len(add)
    return len(add), []


def prepare(text, lexicon_path, tokens_path=None):
    """给 asr_server 的一站式入口：返回 {added, missing, ready, injectedTotal}。"""
    added, missing = ensure_lexicon(text, lexicon_path, tokens_path)
    return {"added": added, "missing": missing,
            "ready": not missing, "injectedTotal": _injected}
