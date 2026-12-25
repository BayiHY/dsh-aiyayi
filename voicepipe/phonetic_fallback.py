#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
免提语音 · 英文谐音兜底（TTS 预处理，2026-12-24 李浩 00:43 令"谐音兜底你试试"+ 00:55 升级三层瀑布）

背景：本地 TTS 引擎（matcha 系 zh-en/zh-baker）lexicon 查不到英文词时整词跳过
（OOV 不发音），英文念不出来。本模块把英文词转成"中文母语者听得出是那个词"的
汉字谐音，汉字必进 lexicon，从而出声。中文/数字/标点一字不碰。

三层瀑布（优先级从高到低，李浩 00:55 亲授思路定案）：
  ①整词表 PHRASE_WORDS：高频词/缩读/品牌官方译名整词映射（hello→哈喽、matcha→马茶、
    android→安卓……）。收词判据=日常/IT 高频；品牌认官方通用译名。
  ②音节拼读 SYLLABLE_RULES：英文词按 CVC 结构切音节（声母簇+元音组+韵尾），辅音
    按发音配近似中文字（m=马 t=特 ch=吃），元音 a=啊 e=诶 i=衣 o=欧 u=乌；开音节
    念长元音（a→欸：baker→贝克尔）、闭音节念短元音（test→特诶斯特）、魔法e 让
    尾元音变长（make→梅克）、r 化元音组（er=尔 ar=啊 or=奥）、叠辅音去重。
  ③字母名兜底 LETTER_NAMES：连续辅音串/单字母等拼不圆的，退化逐字母念
    （A→欸 B→币 C→西……）。全大写输出。

只动含 ASCII 字母的 token：数字（含混排 s3→艾斯+3，数字留给服务端 number.fst）
与标点原样；中文零接触。纯函数、零外置依赖；开关判据在 asr_server 侧
（VF_TTS_PHONETIC + 引擎 + 请求级 phon 参数），本模块只认显式 enabled。
"""
import re

__all__ = ["transliterate", "PHRASE_WORDS", "LETTER_NAMES", "oov_only"]

# ---------------------------------------------------------------- 块① 整词表
# 键一律小写；命中按原词大小写形态复刻（全大写→全大写、首大→首大）。
PHRASE_WORDS = {
    # -- 日常高频
    "hello": "哈喽", "hi": "嗨", "ok": "欧克", "okay": "欧克", "yes": "也斯",
    "no": "诺", "bye": "拜", "good": "古德", "morning": "猫宁",
    "thanks": "三克斯", "thank": "三克", "sorry": "骚瑞", "please": "普利斯",
    "welcome": "威尔康", "nice": "奈斯", "cool": "库尔", "well": "维尔",
    "goodbye": "古德拜", "yeah": "爷", "hey": "嘿", "the": "泽",
    "little": "丽特尔", "table": "泰布尔", "people": "皮剖", "middle": "米斗",
    "letter": "莱特尔", "better": "贝特尔", "water": "沃特尔", "after": "阿夫特尔",
    "three": "斯若", "four": "佛", "five": "法爱夫", "six": "西克斯",
    "seven": "赛文", "eight": "欸特", "nine": "奈恩", "ten": "泰恩", "zero": "泽若",
    "this": "迪斯", "that": "栽特", "there": "泽尔", "they": "贼",
    "then": "泽恩", "these": "泽斯", "those": "欧兹", "with": "维兹",
    "quick": "快克", "mother": "马泽", "father": "法泽",
    # -- IT/网络高频
    "app": "艾普", "api": "欸-屁-艾", "ai": "欸-艾", "it": "艾-提",
    "pc": "屁-西", "cpu": "西-屁-油", "usb": "油-艾斯-币", "ip": "艾-屁",
    "url": "油-啊-艾欧", "http": "欸曲-提-提-屁", "https": "欸曲-提-提-屁-艾斯",
    "wifi": "歪-弗爱", "qq": "扣扣", "id": "艾-弟", "ui": "油-艾",
    "os": "欧-艾斯", "gps": "记-屁-艾斯", "bug": "巴格", "log": "老格",
    "code": "扣德", "test": "泰斯特", "server": "瑟沃尔", "service": "瑟维斯",
    "update": "阿普戴特", "download": "当楼的", "upload": "阿普楼的",
    "file": "弗艾尔", "data": "戴塔", "cache": "凯什", "cloud": "克劳德",
    "token": "投肯", "login": "烙格因", "user": "油泽",
    "password": "帕斯沃尔德", "version": "沃尔身", "model": "猫豆",
    "engine": "恩金", "port": "泡特", "error": "艾若", "debug": "迪巴格",
    # -- 品牌/产品官方或通用译名（读音不作谐音、认官方名，人耳秒懂）
    "android": "安卓", "google": "谷歌", "chrome": "克隆姆", "linux": "李纳克斯",
    "github": "吉特哈布", "python": "派森", "java": "佳瓦",
    "windows": "温都斯", "office": "奥菲斯", "excel": "艾克赛尔",
    "word": "沃尔德", "deepseek": "迪普西克", "openai": "欧喷欸艾",
    "chatgpt": "拆特记屁提", "gpt": "记-屁-提", "claude": "克劳德",
    "bluetooth": "蓝牙", "samsung": "三星", "huawei": "华为",
    "xiaomi": "小米", "weixin": "微信", "wechat": "微信",
    "douyin": "抖音", "tiktok": "提克套克",
    # -- 本 household 高频专名（李浩例词 matcha；baker=TTS 引擎名）
    "matcha": "马茶", "baker": "贝克", "sherpa": "舍尔帕",
    # -- 单位读音词
    "kg": "千克", "km": "公里", "mb": "兆", "gb": "吉", "tb": "梯",
}

# ---------------------------------------------------------------- 块③ 字母名
# 李浩 00:43 逐字母给定口径（全大写输出）。
LETTER_NAMES = {
    "a": "欸", "b": "币", "c": "西", "d": "弟", "e": "意", "f": "艾副",
    "g": "记", "h": "欸曲", "i": "爱", "j": "杰", "k": "开", "l": "艾欧",
    "m": "艾姆", "n": "恩", "o": "欧", "p": "屁", "q": "抠", "r": "啊",
    "s": "艾斯", "t": "提", "u": "油", "v": "维", "w": "达布留",
    "x": "艾克斯", "y": "歪", "z": "贼",
}

# ---------------------------------------------------------------- 块② 音节拼读
CONSONANT_LETTERS = set("bcdfghjklmnpqrstvwxyz")
VOWEL_LETTERS = set("aeiou")

# 元音组/变化读法（先于单字母贪吃匹配；r 化组放这里统一处理）
VOWEL_GROUPS = {
    "ar": "啊", "er": "尔", "ir": "额", "or": "奥", "ur": "额", "yr": "额",
    "oo": "乌", "ee": "意", "ea": "意", "ou": "奥", "ow": "奥",
    "ai": "欸", "ay": "欸", "ei": "欸", "ey": "欸", "oi": "奥衣", "oy": "奥衣",
    "au": "奥", "aw": "奥", "ie": "意", "ue": "乌", "ui": "维",
    "oa": "欧", "oe": "欧", "eu": "油", "ew": "油",
}
# 辅音组（声母/韵尾均可命中）
CONSONANT_GROUPS = {
    "sh": "什", "ch": "吃", "th": "斯", "ph": "弗", "wh": "沃",
    "qu": "阔", "ck": "克", "ng": "嗯", "gh": "格",
}
# 单辅音声母（按发音配近似中文字，李浩 00:55 思路）
SINGLE_CONS = {
    "b": "布", "c": "克", "d": "德", "f": "弗", "g": "格", "h": "赫",
    "j": "杰", "k": "克", "l": "乐", "m": "马", "n": "恩", "p": "普",
    "q": "奎", "r": "若", "s": "斯", "t": "特", "v": "沃", "w": "沃",
    "x": "克斯", "y": "耶", "z": "兹",
}
# 单元音：闭音节短音 / 开音节（或魔法e）长音
VOWEL_SHORT = {"a": "啊", "e": "诶", "i": "衣", "o": "欧", "u": "乌"}
VOWEL_LONG = {"a": "欸", "e": "衣", "i": "爱", "o": "欧", "u": "油"}
# 韵尾单辅音（收尾轻读，尽量贴中文韵尾感）
CODA_CONS = {
    "n": "恩", "m": "姆", "ng": "嗯", "l": "尔", "r": "尔",
    "s": "斯", "z": "兹", "k": "克", "t": "特", "d": "德", "p": "普",
    "b": "布", "f": "弗", "v": "沃", "g": "格", "h": "赫", "j": "几",
    "c": "克", "q": "尔", "x": "克斯", "w": "乌", "y": "衣",
}


# ---------------------------------------------------------------- 预合成声韵表
# 中文音译的传统粒度=一个汉字对一个英文音节（baker→贝克：贝=/beɪ/ 克=/kə/）。
# 本表把 (声母, 元音音值) 预合成单字；未收录组合回退到"声母字+元音字"拼接。
# 收字判据=常用字（忌生僻）；同音多字取音译惯用形。
OV_TABLE = {
    # -- 元音 啊 /a/
    ("b", "啊"): "巴", ("p", "啊"): "怕", ("m", "啊"): "马", ("f", "啊"): "发",
    ("d", "啊"): "大", ("t", "啊"): "塔", ("n", "啊"): "那", ("l", "啊"): "拉",
    ("g", "啊"): "嘎", ("k", "啊"): "卡", ("h", "啊"): "哈", ("zh", "啊"): "扎",
    ("ch", "啊"): "茶", ("sh", "啊"): "沙", ("z", "啊"): "杂", ("c", "啊"): "擦",
    ("s", "啊"): "萨", ("j", "啊"): "家", ("w", "啊"): "瓦", ("y", "啊"): "呀",
    # -- 元音 欸 /eɪ/
    ("b", "欸"): "贝", ("p", "欸"): "佩", ("m", "欸"): "梅", ("f", "欸"): "飞",
    ("d", "欸"): "戴", ("t", "欸"): "泰", ("n", "欸"): "内", ("l", "欸"): "莱",
    ("g", "欸"): "盖", ("h", "欸"): "黑", ("k", "欸"): "开", ("zh", "欸"): "这", ("ch", "欸"): "车",
    ("sh", "欸"): "谁", ("r", "欸"): "瑞", ("z", "欸"): "贼", ("s", "欸"): "塞",
    ("w", "欸"): "未", ("y", "欸"): "耶", ("j", "欸"): "杰",
    # -- 元音 爱 /aɪ/
    ("b", "爱"): "白", ("p", "爱"): "派", ("m", "爱"): "买", ("d", "爱"): "代",
    ("t", "爱"): "太", ("n", "爱"): "耐", ("l", "爱"): "来", ("g", "爱"): "改",
    ("k", "爱"): "开", ("h", "爱"): "嗨", ("zh", "爱"): "寨", ("ch", "爱"): "柴",
    ("sh", "爱"): "晒", ("z", "爱"): "在", ("c", "爱"): "猜", ("s", "爱"): "赛",
    ("w", "爱"): "外",
    # -- 元音 衣 /ɪ iː/
    ("b", "衣"): "比", ("p", "衣"): "皮", ("m", "衣"): "米", ("f", "衣"): "非",
    ("d", "衣"): "地", ("t", "衣"): "提", ("n", "衣"): "你", ("l", "衣"): "李",
    ("zh", "衣"): "之", ("ch", "衣"): "吃", ("sh", "衣"): "是", ("r", "衣"): "日",
    ("z", "衣"): "资", ("c", "衣"): "词", ("s", "衣"): "丝", ("j", "衣"): "机",
    ("q", "衣"): "七", ("x", "衣"): "西", ("y", "衣"): "以", ("w", "衣"): "威",
    # -- 元音 欧 /oʊ əʊ/
    ("b", "欧"): "波", ("p", "欧"): "颇", ("m", "欧"): "莫", ("f", "欧"): "否",
    ("d", "欧"): "豆", ("t", "欧"): "偷", ("n", "欧"): "诺", ("l", "欧"): "楼",
    ("g", "欧"): "构", ("k", "欧"): "口", ("h", "欧"): "后", ("zh", "欧"): "周",
    ("ch", "欧"): "抽", ("sh", "欧"): "收", ("r", "欧"): "肉", ("z", "欧"): "邹",
    ("c", "欧"): "凑", ("s", "欧"): "搜", ("j", "欧"): "就", ("w", "欧"): "我",
    ("y", "欧"): "有",
    # -- 元音 乌 /ʊ uː/
    ("b", "乌"): "不", ("p", "乌"): "普", ("m", "乌"): "木", ("f", "乌"): "夫",
    ("d", "乌"): "度", ("t", "乌"): "图", ("n", "乌"): "奴", ("l", "乌"): "路",
    ("g", "乌"): "古", ("k", "乌"): "库", ("h", "乌"): "虎", ("zh", "乌"): "朱",
    ("ch", "乌"): "出", ("sh", "乌"): "书", ("r", "乌"): "如", ("z", "乌"): "组",
    ("c", "乌"): "粗", ("s", "乌"): "苏", ("w", "乌"): "五", ("j", "乌"): "居",
    ("q", "乌"): "去", ("x", "乌"): "须", ("y", "乌"): "于",
    # -- 元音 油 /juː/
    ("d", "油"): "丢", ("n", "油"): "牛", ("l", "油"): "六", ("m", "油"): "谬",
    ("j", "油"): "九", ("q", "油"): "求", ("x", "油"): "修", ("y", "油"): "由",
    # -- 元音 奥 /aʊ/
    ("b", "奥"): "报", ("p", "奥"): "泡", ("m", "奥"): "猫", ("d", "奥"): "到",
    ("t", "奥"): "套", ("n", "奥"): "闹", ("l", "奥"): "老", ("g", "奥"): "告",
    ("k", "奥"): "靠", ("h", "奥"): "好", ("zh", "奥"): "找", ("ch", "奥"): "超",
    ("sh", "奥"): "少", ("r", "奥"): "绕", ("z", "奥"): "早", ("c", "奥"): "草",
    ("s", "奥"): "扫", ("y", "奥"): "要",
    # -- 元音 诶 /ɛ ə/
    ("b", "诶"): "贝", ("p", "诶"): "佩", ("m", "诶"): "美", ("f", "诶"): "非",
    ("d", "诶"): "得", ("t", "诶"): "特", ("l", "诶"): "乐", ("g", "诶"): "格",
    ("k", "诶"): "克", ("l", "诶"): "勒", ("h", "诶"): "赫", ("z", "诶"): "则", ("c", "诶"): "测",
    ("s", "诶"): "瑟", ("zh", "诶"): "者", ("ch", "诶"): "彻", ("sh", "诶"): "舍",
    ("r", "诶"): "热", ("j", "诶"): "姐", ("q", "诶"): "切", ("x", "诶"): "些",
    ("y", "诶"): "爷",
    # -- 补遗：w+or 组合（world/work 的 or 实读 /ɜː/，中文惯例=沃）
    ("w", "奥"): "沃", ("c", "欸"): "凯", ("m", "衣"): "米",
    # -- qu 系（qu 组表先命中，走合成字防"阔衣"双元音串）
    ("qu", "衣"): "亏", ("qu", "欸"): "快", ("qu", "啊"): "夸", ("qu", "欧"): "阔",
    # -- 鼻音安系（短元音+鼻韵尾合成字：thank→斯安克 之外的常用声母）
    ("b", "安"): "班", ("m", "安"): "曼", ("s", "安"): "三", ("d", "安"): "单",
    ("k", "安"): "看", ("t", "安"): "谈", ("p", "安"): "潘", ("l", "安"): "蓝",
    ("g", "安"): "干", ("h", "安"): "含", ("sh", "安"): "山", ("ch", "安"): "缠",
    ("zh", "安"): "战", ("j", "安"): "见", ("r", "安"): "然", ("z", "安"): "暂",
    ("c", "安"): "残", ("f", "安"): "饭", ("w", "安"): "万", ("y", "安"): "言",
    ("n", "安"): "难", ("qu", "安"): "圈",
}

_GROUPS = dict(VOWEL_GROUPS)
_GROUPS.update(CONSONANT_GROUPS)


def _render_coda(coda: str) -> str:
    """韵尾串→中文：相邻重复字母去重（ll→乐），其余逐字母用 CODA_CONS。"""
    out = []
    prev = None
    i = 0
    while i < len(coda):
        ch = coda[i]
        if coda[i:i + 2] == "ng":   # 鼻组单元（sing 的 ng→嗯），防 n+g 拆念
            out.append("嗯")
            i += 2
            continue
        if ch == prev:      # geminate 叠辅音（hello 的 ll）中文无对应，只念一次
            prev = ch
            i += 1
            continue
        out.append(CODA_CONS.get(ch, SINGLE_CONS.get(ch, ch)))
        prev = ch
        i += 1
    return "".join(out)


def _syllables(word: str) -> list:
    """块②：英文词→音节列表 [(声母, 元音, 韵尾)]。CVC 贪吃装配：
    声母最多 2 字母（组表优先）、元音组优先、韵尾吃到下一个元音前；
    元音后紧跟"辅音+元音"时该辅音归下一音节声母（开音节→长元音）。"""
    w = word.lower()
    magic_e = False
    # 魔法e：词尾 e 且前面还有元音 → 去尾 e、末元音念长音（make→梅克）
    trailing_schwa = False
    if (len(w) >= 3 and w.endswith("e") and w[-2] in CONSONANT_LETTERS
            and any(c in VOWEL_LETTERS for c in w[:-1])):
        if len(w) >= 3 and w[-2] == w[-3]:
            trailing_schwa = True  # summer/happy 类：双辅音+e，e=弱读 /ə/ → 尔
        else:
            magic_e = True
        w = w[:-1]
    out = []
    i, L = 0, len(w)
    while i < L:
        onset = ""
        if w[i] in CONSONANT_LETTERS:
            j = i
            while j < L and w[j] in CONSONANT_LETTERS and (j - i) < 2:
                j += 1
            # 两字母簇仅当命中组表或整体是常见声母簇（st/tr/bl…）才整取；
            # 否则只取 1 字母当声母，剩余留给韵尾/下音节
            if j - i == 2 and (w[i:j] in _GROUPS or
                               (w[i] in SINGLE_CONS and w[i + 1] in SINGLE_CONS
                                and i + 2 < L and w[i + 2] in VOWEL_LETTERS
                                and w[i] != w[i + 1])):
                onset = w[i:j]
            else:
                onset = w[i]
            i += len(onset)
        vowel = ""
        if i < L and (w[i] in VOWEL_LETTERS or w[i:i + 2] in VOWEL_GROUPS):
            if w[i:i + 2] in VOWEL_GROUPS:
                vowel = w[i:i + 2]
            else:
                vowel = w[i]
            i += len(vowel)
        coda = ""
        if i < L and w[i] in CONSONANT_LETTERS:
            # 辅音后跟元音 → 它是下一音节的声母，本音节开音节（无韵尾）
            if i + 1 < L and w[i + 1] in VOWEL_LETTERS and w[i] != w[i + 1]:
                coda = ""
            else:
                j = i
                while j < L and w[j] in CONSONANT_LETTERS:
                    j += 1
                # VCCV（letter：e-tt-e）：末辅音归下一音节声母，余下归本音节韵尾
                if j < L and j - i >= 2:
                    coda = w[i:j - 1]
                    i = j - 1
                else:
                    coda = w[i:j]
                    i = j
        out.append((onset, vowel, coda))
        if not onset and not vowel and not coda:  # 理论不可达，防死循环
            i += 1
    # 渲染
    res = []
    idx = -1
    for onset, vowel, coda in out:
        idx += 1
        piece = []
        if onset in _GROUPS:
            piece.append(_GROUPS[onset])  # 双字母组一次渲染（修 th→特斯 重复病）
        else:
            piece.extend(SINGLE_CONS.get(ch, ch) for ch in onset)
        if vowel:
            # 元音音值：双字母组直取组表；单字母按长短音（魔法e/末开音节→长音）
            if len(vowel) == 2:
                v_sound = VOWEL_GROUPS[vowel]
                # 尔化组（er）在声母后：先试 OV 合成字（summer→苏美尔 非 苏姆尔）
                if v_sound == "尔" and onset and (onset, "诶") in OV_TABLE:
                    piece = [OV_TABLE[(onset, "诶")]]
                    piece.append("尔")  # r 化尾巴保留（美+尔），只替换元音字
                    v_sound = ""
            else:
                is_last = (idx == len(out) - 1)
                long_v = (magic_e and is_last) or (is_last and out[idx][2] == "")
                # 长音 u：/juː/ 只在腭音/齿龈声母后成立，其余 /uː/ 念乌
                if long_v and vowel == "u" and onset not in ("j", "q", "x", "y", "l", "n", "d", "t", "m", "b"):
                    v_sound = "乌"
                else:
                    v_sound = VOWEL_LONG[vowel] if long_v else VOWEL_SHORT[vowel]
            # 鼻音平滑（短元音+鼻韵尾 a→安/i→因/e→恩）：thank→斯安克 非"斯啊恩克"；
            # 消耗 coda 首个 n，防"恩"重复
            if (coda and coda[0] == "n" and not coda.startswith("ng")
                    and v_sound in ("啊", "衣", "诶") and len(vowel) == 1):
                v_sound = {"啊": "安", "衣": "因", "诶": "恩"}[v_sound]
                coda = coda[1:]
            # 预合成表优先：一个汉字覆盖 声母+元音（贝/梅/开……），命中则跳过声母渲染
            if onset and v_sound and (onset, v_sound) in OV_TABLE:
                piece = [OV_TABLE[(onset, v_sound)]]
            elif v_sound:
                piece.append(v_sound)
        if coda:
            piece.append(_render_coda(coda))
        s = "".join(piece)
        if s:
            res.append(s)
    if trailing_schwa:
        res.append("尔")
    return res


def _match_case(template: str, src: str) -> str:
    """复刻 src 的大小写形态：全大写→全大写；首大写→首大写；否则原样。"""
    if src.isupper():
        return template.upper()
    if src[:1].isupper():
        return template[:1].upper() + template[1:]
    return template


_CONS_ONLY = re.compile(r"^[bcdfghjklmnpqrstvwxyz]+$")


def _word_phonetic(word: str) -> str:
    """单词管线：①整词表 → ②音节拼读 → ③字母名兜底。"""
    low = word.lower()
    hit = PHRASE_WORDS.get(low)
    if hit:
        return _match_case(hit, word)
    joined = "".join(_syllables(low))
    # ③退化判据（李浩 01:07 口径，忌讳保守）：仅两种情况落字母名——
    #   a. 音节化结果为空；b. 原词是纯辅音串拼不出元音（hmm/shh/psst）或单字母。
    if not joined or _CONS_ONLY.match(low) or len(low) == 1:
        return _match_case("".join(LETTER_NAMES.get(ch, ch) for ch in low), word)
    return _match_case(joined, word)


_ALL_ASCII = re.compile(r"^[A-Za-z]+$")
_WORDISH = re.compile(r"^[A-Za-z]+(?:['-][A-Za-z]+)+$")


def _compound(tok: str) -> str:
    """撇号/连字符复合词：各字母段分别过单词管线，连接符丢弃（谐音串内不留
    TTS 念不出的符号）。don't→东特、mother-in-law→马泽因乐。"""
    parts = re.split(r"['-]", tok)
    return "".join(_word_phonetic(p) for p in parts if p)


def oov_only(text: str, known_words) -> str:
    """仅替换 known_words 之外的英文词为谐音；已知词原样保留，交给 IPA 原音链。

    known_words 为小写英文词集合（cmudict 可查且 IPA 映射成功 + 本句已注入 lexicon 的词）。
    中文/数字/标点/空白零接触；大小写按原样保留。
    """
    if not text:
        return text
    known = set(known_words or ())
    out = []
    i, n = 0, len(text)
    buf: list = []

    def flush() -> None:
        if buf:
            out.append("".join(buf))
            buf.clear()

    while i < n:
        ch = text[i]
        if ("a" <= ch <= "z") or ("A" <= ch <= "Z"):
            buf.append(ch)
            i += 1
            continue
        if ch in ("'", "-") and buf:
            nxt = text[i + 1] if i + 1 < n else ""
            if nxt and (("a" <= nxt <= "z") or ("A" <= nxt <= "Z")):
                buf.append(ch)   # 词内撇号/连字符（don't / mother-in-law）
                i += 1
                continue
            flush()              # 悬空撇号/连字符：断词
            out.append(ch)
            i += 1
            continue
        flush()
        out.append(ch)
        i += 1
    flush()
    res = []
    for tok in out:
        if _ALL_ASCII.match(tok):
            res.append(tok if tok.lower() in known else _word_phonetic(tok))
        elif _WORDISH.match(tok):
            res.append("".join(p if p.lower() in known else _word_phonetic(p)
                               for p in re.split(r"['-]", tok) if p))
        else:
            res.append(tok)
    return "".join(res)


def transliterate(text: str, enabled: bool = True) -> str:
    """英文谐音兜底主入口。enabled=False 原样返回（逐字节零变化）。
    只替换含 ASCII 字母的 token；中文/数字/标点/空白不动（数字留给服务端 number.fst）。"""
    if not enabled or not text:
        return text
    out = []
    i, n = 0, len(text)
    buf: list = []

    def flush() -> None:
        if buf:
            out.append("".join(buf))
            buf.clear()

    while i < n:
        ch = text[i]
        if ("a" <= ch <= "z") or ("A" <= ch <= "Z"):
            buf.append(ch)
            i += 1
            continue
        if ch in ("'", "-") and buf:
            nxt = text[i + 1] if i + 1 < n else ""
            if nxt and (("a" <= nxt <= "z") or ("A" <= nxt <= "Z")):
                buf.append(ch)   # 词内撇号/连字符（don't / mother-in-law）
                i += 1
                continue
            flush()              # 悬空撇号/连字符：断词
            out.append(ch)
            i += 1
            continue
        flush()
        out.append(ch)
        i += 1
    flush()
    return "".join(
        _word_phonetic(tok) if _ALL_ASCII.match(tok)
        else (_compound(tok) if _WORDISH.match(tok) else tok)
        for tok in out
    )
