#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
TTS 文本规范化最前层（2026-12-25 李浩令：数字中文发音习惯 + 自我修正）。

规则管线（长格式优先，防短格式先吃掉长格式）：
  1. 日期 YYYY年M月D日 / YYYY年 → 年、月、日均按数值读（十百千万）
  2. 时间 HH:MM:SS / HH:MM → HH 去前导零数值读、MM/SS 恒 2 位逐位读
  3. 百分比 N% → 百分之 + 数值读
  4. 小数 N.M → 整数数值读 + 点 + 小数部分逐位
  5. 比分/比例 N:M → 数值读 + 比 + 数值读
  6. 电话/长数字（≥11 位）→ 逐位读
  7. 中文量词夹数字（3万5千）→ 两侧按位数读，不重复单位
  8. 版本号 v1.35.5 / 编号 agent-19 → 逐位读
  9. 序数「第N次/第N行/第N个」→ 数值读
 10. 其余纯数字 → 数值读（十百千万/亿）
 11. 字母-数字连字符→空格（手机端正典，保 G2P IPA 词条命中）

【数字读法决策表】
  逐位读：手机号/≥11 位无语义长数字、版本号、编号/序号、时间戳分秒、小数尾部
    → 13800138000 一三八零零一三八零零零；v1.35.5 v点一点三五点五
  数值读（十百千万/亿）：普通整数、金额、数量、年份、序数、比分/比例/百分比
    → 1001 一千零一、1010 一千零一十、1100 一千一百、10000 一万、
      10001 一万零一、10010 一万零一十、10100 一万零一百、11000 一万一千、
      100000 十万、1000000 一百万、2026 二千零二十六、3万5千 三万五千、
      100% 百分之一百、3:2 三比二、1:100 一比一百、3.14 三点一四
  日期：2026年12月25日 → 二千零二十六年十二月二十五日
  时间：2026年12月25日 23:34 → 二千零二十六年十二月二十五日 二十三点三四
"""
import re

__all__ = ["normalize", "normalize_timestamps", "split_hyphen_alnum", "split_underscores", "int_to_cn"]

_D = "零一二三四五六七八九"
_DIGITS = {str(i): _D[i] for i in range(10)}

_HYPHEN_ALPHA_DIGIT = re.compile(r"(?<=[A-Za-z])-(?=\d)|(?<=\d)-(?=[A-Za-z])")
_TS_LONG = re.compile(r"(?<!\d)(\d{2}):(\d{2}):(\d{2})(?!\d)")
_TS_SHORT = re.compile(r"(?<!\d)(\d{1,2}):(\d{2})(?!\d)")


def digit_by_digit(s):
    """逐位读（去前导零；0 单独读零）。"""
    s = s.lstrip("0") or "0"
    return "".join(_DIGITS[c] for c in s)


def int_to_cn(n, _leading_zero=False):
    """整数 → 中文十百千万亿读法（正确处理所有零位，不以简单逐位拼单位）。"""
    if n < 0:
        return "负" + int_to_cn(-n)
    if n < 10:
        return ("零" + _D[n]) if _leading_zero else _D[n]
    if n < 20:
        return "十" + ("" if n == 10 else _D[n % 10])
    if n < 100:
        t, o = divmod(n, 10)
        return _D[t] + "十" + ("" if o == 0 else _D[o])
    if n < 10000:
        out = ""
        zero = False
        for unit, div in (("千", 1000), ("百", 100), ("十", 10)):
            d, n = divmod(n, div)
            if d:
                if zero:
                    out += "零"
                out += _D[d] + unit
                zero = False
            elif out:
                zero = True
        if n:
            if zero:
                out += "零"
            out += _D[n]
        return out
    sections = []
    while n:
        sections.append(n % 10000)
        n //= 10000
    units = ["", "万", "亿", "兆"]
    out = ""
    for i in range(len(sections) - 1, -1, -1):
        sec = sections[i]
        if sec == 0:
            continue
        # 高位节已输出且本节的千位为 0 → 节间补一个「零」（10001=一万零一、
        # 10010=一万零一十、10100=一万零一百；11000=一万一千不补）
        if out and i < len(sections) - 1 and sec < 1000:
            out += "零"
        out += int_to_cn(sec, _leading_zero=False) + units[i]
    return out


def _num_token(s):
    """纯数字串的数值读/逐位读决策（≥11 位无语义或前导零→逐位；其余→十百千万）。"""
    if len(s) >= 11 or (len(s) > 1 and s[0] == "0"):
        return digit_by_digit(s)
    return int_to_cn(int(s))


def _date_ymd(m):
    return int_to_cn(int(m.group(1))) + "年" + int_to_cn(int(m.group(2))) + "月" + int_to_cn(int(m.group(3))) + "日"


def _year(m):
    return int_to_cn(int(m.group(1))) + "年"


def _ts_long(m):
    return "%s点%s分%s秒" % (int_to_cn(int(m.group(1))), digit_by_digit(m.group(2)), digit_by_digit(m.group(3)))


def _ts_short(m):
    return "%s点%s" % (int_to_cn(int(m.group(1))), digit_by_digit(m.group(2)))


def _percent(m):
    return "百分之" + _num_token(m.group(1))


def _decimal(m):
    return _num_token(m.group(1)) + "点" + digit_by_digit(m.group(2))


def _ratio(m):
    return _num_token(m.group(1)) + "比" + _num_token(m.group(2))


def _phone(m):
    return digit_by_digit(m.group(0))


def _mixed_unit(m):
    """3万5千 → 三万五千（两侧按位数读，不重复单位）。"""
    return digit_by_digit(m.group(1)) + m.group(2) + digit_by_digit(m.group(3))


def _version(m):
    # 数字部分逐位、点号汉字化（v1.35.5 → v一点三点五点五），防残留 '.' 进 TTS
    return m.group(1) + "点".join(digit_by_digit(g) for g in m.group(2).split("."))


def _code(m):
    """编号 agent-19 / CL-1985：字母原样，数字逐位。"""
    return "".join(digit_by_digit(c) if c.isdigit() else c for c in m.group(0))


def _ordinal(m):
    """序数 第3次 / 第 12 行：数值读，保留空格。"""
    return m.group(1) + _num_token(m.group(2))


def _number(m):
    return _num_token(m.group(0))


def normalize_timestamps(text: str):
    """时间戳规范化（手机端正典口径，兼容原 API）。返回 (new_text, hit_count)。"""
    if not text or ":" not in text:
        return text, 0
    out, h1 = _TS_LONG.subn(_ts_long, text)
    out, h2 = _TS_SHORT.subn(_ts_short, out)
    return out, h1 + h2


_UNDERSCORE_ALPHA = re.compile(r"(?<=[A-Za-z])_(?=[A-Za-z])")


def split_underscores(text: str):
    """下划线词→空格分词（mem_sync→mem sync）。"_" 非 token：纯下划线词起头的
    合成会生成退化 token 序列炸 bad frame rate（12-27 mem_sync 案坐实）。
    返回 (new_text, hit_count)。"""
    return _UNDERSCORE_ALPHA.subn(" ", text)


def split_hyphen_alnum(text: str):
    """字母-数字连字符→空格。返回 (new_text, hit_count)。"""
    return _HYPHEN_ALPHA_DIGIT.subn(" ", text)


def normalize(text: str):
    """TTS 文本规范化主入口：返回 (new_text, hit_count)，纯函数不改原文。"""
    if not text or not re.search(r"\d", text):
        return text, 0
    hit = 0
    t = text
    for pat, fn in (
        (r"(?<!\d)(\d{4})年(\d{1,2})月(\d{1,2})日", _date_ymd),
        (r"(?<!\d)(\d{4})年", _year),
        (_TS_LONG, _ts_long),
        (_TS_SHORT, _ts_short),
        (r"(?<!\d)(\d+(?:\.\d+)?)%", _percent),
        # 版本/小数在前：分别用中文「点」替换小数点（版本号逐位、小数整数数值读+尾逐位）
        (r"(?i)(?<![A-Za-z])([vV])(\d+(?:\.\d+)+)(?![A-Za-z0-9])", _version),
        (r"(?<!\d)(\d+)\.(\d+)(?!\d)", _decimal),
        (r"(?<!\d)(\d{1,3}):(\d{1,4})(?!\d)", _ratio),
        (r"(?<!\d)1[3-9]\d{9}(?!\d)", _phone),
        (r"(?<!\d)(\d+)([万千百十])(\d+)(?!\d)", _mixed_unit),
        (r"(?i)\b[a-z]+-?\d+[a-z0-9-]*\b", _code),
        (r"(第\s*)(\d+)(?![万千百十])", _ordinal),
        (r"\d+", _number),
    ):
        t, n = re.subn(pat, fn, t)
        hit += n
    return t, hit
