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
           "NLTK_DATA", "lexicon_entries", "ipa_word_set",
           "word_to_ipa", "ARP2IPA", "warmup", "g2p_ready"]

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
    # 2026-12-26 22:54 坐实：rebase 是 cmudict OOV，走谐音兜底被读成"热贝斯"
    #（r-诶+b-欸+s，server.log TTS-PHON 实录）。第一版给英文 IPA 原音 ɹ i b e ɪ s，
    # 李浩耳听终审：原音路径机器腔，不如中文谐音"瑞贝斯"韵律自然——23:50 改判走
    # 中文音素：瑞 rui4 + 贝 bei4 + 斯 si1（照 lexicon 中文字条目既有拼音+调号口径，
    # 与 polyphone 词组层同格式），与 target 同路径同听感。lexicon 增量触发热重建，即时生效。
    "rebase": "rui4 bei4 si1",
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
        except Exception:  # noqa: BLE001  坏数据（截断 zip/BadZipFile 等）=缺失语义，进 missing 触发自愈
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
            fields = ipa.split()
            if fields and all(re.fullmatch(r"[a-z]{1,6}[1-5]", f) for f in fields):
                pass  # 中文拼音+调号形态（rebase→rui4 bei4 si1，2026-12-26 耳听终审）：
                      # lexicon 原生格式（同「瑞 rui4」「重申 chong2 shen1」），
                      # 不经 tokens.txt IPA 单字符校验——数字调号必被误杀。
            elif valid_tokens and any(ch not in valid_tokens for ch in ipa.replace(" ", "")):
                ipa = None
        if not ipa:
            # 2026-12-27 第三源：lexicon.txt 已有词条（G2P 现学/手工 IPA）命中即 known——
            # 防谐音层把学过的词再覆盖成中文谐音（cmudict 案实锤）。
            try:
                import asr_server as _as
                _lex = os.path.join(_as.MODELS_ROOT, *(_as.TTS_ENGINE_DIR[_as.TTS_ENGINE] if isinstance(_as.TTS_ENGINE_DIR, dict) else _as.TTS_ENGINE_DIR).split("/"), "lexicon.txt")
                _heads = _lexicon_ipa_heads(_lex)
                if key in _heads:
                    entries[w] = _heads[key]
                    continue
            except Exception:
                pass
        if ipa:
            entries[w] = ipa
    return entries, []


_LEX_HEAD_CACHE = {"sig": None, "heads": {}}

def _lexicon_ipa_heads(lexicon_path):
    """lexicon.txt 现有英文词条 {word_lower: ipa}（mtime 签名缓存）。
    2026-12-27 机制断点修复：G2P 现学/手工 IPA 写进 lexicon 后，known 判定
    （ipa_word_set→lexicon_entries）此前只查 nltk cmudict+TECH_IPA 两源，
    学进词表的词下次仍被谐音层拦截——手工 IPA 永远不生效。补第三源：lexicon
    词头命中=known，谐音层跳过，frontend 直接用 lexicon 词条（命中优先）。"""
    import os as _os
    try:
        st = _os.stat(lexicon_path)
        sig = (st.st_mtime_ns, st.st_size)
    except OSError:
        return {}
    if _LEX_HEAD_CACHE["sig"] == sig:
        return _LEX_HEAD_CACHE["heads"]
    heads = {}
    try:
        with open(lexicon_path, encoding="utf-8") as f:
            for ln in f:
                p = ln.rstrip("\n").split(" ", 1)
                # 2026-12-27 根因修正：去掉 isascii/isalpha 过滤——中文多音字词条
                # （了/行/长 等）也要进 known，否则谐音层把它们覆盖成中文谐音字
                # （实弹坐实：「统一了」→谐音层→「统一料」liao3，lexicon 词条被架空）。
                if len(p) == 2 and p[0] and p[0] not in heads:
                    heads[p[0]] = p[1].strip()
    except OSError:
        return {}
    _LEX_HEAD_CACHE["sig"] = sig
    _LEX_HEAD_CACHE["heads"] = heads
    return heads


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


# ============================================================================
# 手机端正典兼容层（g2p_en / ARPAbet，2026-12-24 远端 main 能力并存保留）
# ----------------------------------------------------------------------------
# 远端 main 的 asr_server.py 走 eng_g2p.word_to_ipa()/warmup()/g2p_ready()/ARP2IPA
# （g2p_en 惰性加载）；PC 端现役走上面的 ensure_lexicon()/deps_status()/NLTK_DATA
# （nltk cmudict）。两套 API 同模块并存：g2p_en 不可用时 word_to_ipa 安全返回 None，
# warmup 异常全吞，PC 路径零影响；任一侧调用都不会 AttributeError。
# ---------------------------------------------------------------- g2p_en 兼容映射表
# ARPAbet → tokens.txt 已收录 IPA。双元音拆单元音序列；ˈ 独立 token；
# ER→ɚ（ɝ 缺失顶替）；重音 1=ˈ（主重音），2/0 不标（模型无次重音训练面证据）。
ARP2IPA = {
    "AA": "ɑ", "AE": "æ", "AH": "ə", "AO": "ɔ", "AW": "a ʊ", "AY": "a ɪ",
    "EH": "ɛ", "ER": "ɚ", "EY": "e ɪ", "IH": "ɪ", "IY": "i",
    "OW": "o ʊ", "OY": "ɔ ɪ", "UH": "ʊ", "UW": "u",
    "B": "b", "CH": "tʃ", "D": "d", "DH": "ð", "F": "f", "G": "ɡ", "HH": "h",
    "JH": "dʒ", "K": "k", "L": "l", "M": "m", "N": "n", "NG": "ŋ", "P": "p",
    "R": "ɹ", "S": "s", "SH": "ʃ", "T": "t", "TH": "θ", "V": "v",
    "W": "w", "Y": "j", "Z": "z", "ZH": "ʒ",
}
_VALID = re.compile(r"^[A-Z]{1,2}[0-2]?$")

_g2p = None
_g2p_lock = threading.Lock()


def _load_g2p():
    """惰性加载 g2p_en（3-4s，只发生一次）。失败返回 None（调用方降级谐音）。"""
    global _g2p
    with _g2p_lock:
        if _g2p is not None:
            return _g2p
        try:
            data_root = os.environ.get("NLTK_DATA") or "/root/nltk_data"
            if os.path.isdir(data_root):
                os.environ.setdefault("NLTK_DATA", data_root)
                try:
                    import nltk
                    if data_root not in nltk.data.path:
                        nltk.data.path.insert(0, data_root)
                except Exception:
                    pass
            import g2p_en
            _g2p = g2p_en.G2p()
        except Exception:
            _g2p = None
    return _g2p


def warmup():
    """后台预热入口（asr_server 启动线程调用；异常全吞不挡启动）。"""
    try:
        _load_g2p()
    except Exception:
        pass


def g2p_ready() -> bool:
    return _g2p is not None


def word_to_ipa(word: str):
    """英文词 → IPA token 序列串（空格分隔，直接可写 lexicon 行尾）。
    返回 None=g2p 未就绪/词拼不出（纯标点/数字），调用方走谐音兜底。
    只收纯 ASCII 字母词（含 ' 与 -，如 don't / mother-in-law 由 g2p 自行处理）。"""
    if not word or not re.fullmatch(r"[A-Za-z][A-Za-z'-]*", word):
        return None
    g = _load_g2p()
    if g is None:
        return None
    try:
        seq = [t for t in g(word.strip().lower()) if t.strip() and t != "'"]
    except Exception:
        return None
    out = []
    for tok in seq:
        m = _VALID.match(tok)
        if not m:
            return None  # 词典外怪串（数字/符号）——整词放弃，宁谐音不乱读
        base = tok.rstrip("012")
        ipa = ARP2IPA.get(base)
        if ipa is None:
            return None
        if tok.endswith("1"):
            ipa = "ˈ " + ipa  # 主重音独立 token
        out.append(ipa)
    ipa = " ".join(out).strip()
    # 重音不落词首（首音节重音时挪掉，模型对词首 ˈ 的处理未验证，保守起见）
    if ipa.startswith("ˈ "):
        ipa = ipa[2:]
    return ipa or None
