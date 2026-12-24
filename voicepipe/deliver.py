#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
deliver.py —— 语音转写文本 -> DSH 引擎(3092) 主会话 用户消息投递器。

协议出处（实证，非想象）：
  - /sdcard/1/dsh/aiyayi-memory/toolbox/chair_deliver.py（同族工具，已在生产验证）：
      1) GET /connect?token=<T>&interactions=none  -> Set-Cookie: dsh-auth-*
      2) POST /api/<method>  body={"type":"client-request","rpcId":...,
         "method":"<m>","payload":{"args":{...}}}
      3) session/list  args={"_request":{}}：行里 cwd+sessionId/id，preset/title 在
         projections.values，asOfSeq 在 projections
      4) session/prompt args={"request":{"sessionId","requestId","mode":"queue",
         "content":[{"type":"text","text":...}]}}
  - 2026-12-21 实测 3092：/?token= 200 并发 cookie；裸 /api/* 未带 cookie 401。

目标会话选择（"当前会话"的服务端近似）：
  cwd=/sdcard/1/dsh + preset=aiyayi + 未归档 + id 以 session- 开头，
  按 updatedAt 最新取一；可用环境变量 VOICE_TARGET_SESSION 钉死指定 session id。

2026-12-23 李浩新口径：语音输入自动投送会话不限预设 aiyayi，只取点击麦克风时的
当前会话——GUI 侧把当前会话 id 随 /deliver（body targetSession 或 X-Target-Session
header）显式传上来，本层显式 id 优先（列表里找不到也照投，引擎是最终裁决者）；
无显式 id 的回退挑选去掉 preset=aiyayi 过滤（其余条件不变：session- 前缀+cwd+
未归档+updatedAt 最新）。
"""
import json
import os
import time
import urllib.request
import urllib.error

# 2026-12-24 开箱化：引擎端口与 token 配置不再写死本机绝对路径——
#   端口提示链：VF_ENGINE_BASE env > DSH_WEB_URL（引擎 spawn 子进程自带，
#   实测 3092 形态）> cfg 文件自身 port；TOKEN_CFG 文件按端口提示匹配挑
#   （多引擎共存的机器上选对正主，绝不把 3092 会话的语音错投 3090），
#   无匹配回退首个存在的文件；VF_TOKEN_CFG env 仍最高优先。
_TOKEN_CFG_CANDIDATES = [
    "/sdcard/1/dsh/runtime-url.json",
    "/sdcard/1/dsh/runtime-url-selftest.json",  # 3092 = 自测引擎（本机 dev 正位）
]
ENGINE_BASE = os.environ.get("VF_ENGINE_BASE") or "http://127.0.0.1:3092"
TOKEN_CFG = os.environ.get("VF_TOKEN_CFG") or next(
    (c for c in _TOKEN_CFG_CANDIDATES if os.path.isfile(c)), _TOKEN_CFG_CANDIDATES[-1])
CHAIR_CWD = os.environ.get("VF_CHAIR_CWD") or "/sdcard/1/dsh"


def _port_hint():
    import re as _re
    u = os.environ.get("VF_ENGINE_BASE") or os.environ.get("DSH_WEB_URL") or ""
    m = _re.search(r":(\d+)(?:/|$)", u)
    return int(m.group(1)) if m else None

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # 302/303 原样返回，由调用方读 Set-Cookie

OPENER = urllib.request.build_opener(NoRedirect)  # 绝不自动跟随 302（跟随=GET remote.mux=401 假象）
COOKIES = {}
_rpc_n = [0]


def _cfg():
    # 端口提示链：env VF_ENGINE_BASE / DSH_WEB_URL（引擎 spawn 子进程自带）优先，
    # 据此挑 port 匹配的 cfg 文件（多引擎共存选对正主）；env VF_TOKEN_CFG 直接指定
    # 文件时不匹配照用（显式指定=信任）。
    hint = _port_hint()
    cfg_file = os.environ.get("VF_TOKEN_CFG")
    if not cfg_file:
        cands = [c for c in _TOKEN_CFG_CANDIDATES if os.path.isfile(c)]
        if cands:
            match = None
            for c in cands:
                try:
                    if int(json.load(open(c, encoding="utf-8")).get("port") or 0) == hint:
                        match = c
                        break
                except (OSError, ValueError):
                    continue
            cfg_file = match or cands[0]
        else:
            cfg_file = _TOKEN_CFG_CANDIDATES[-1]
    with open(cfg_file, encoding="utf-8") as f:
        cfg = json.load(f)
    token = cfg.get("token")
    if not token and "token=" in (cfg.get("url") or ""):
        token = cfg["url"].split("token=", 1)[1].split("&", 1)[0]
    port = cfg.get("port")
    base = ENGINE_BASE if port == 3092 else "http://127.0.0.1:%s" % port
    return base, token


def _capture(headers):
    try:
        for line in headers.get_all("Set-Cookie") or []:
            nv = line.split(";", 1)[0]
            if "=" in nv:
                n, v = nv.split("=", 1)
                COOKIES[n.strip()] = v.strip()
    except Exception:
        pass


def _http(method, path, body=None, timeout=30):
    req = urllib.request.Request(ORIGIN + path, method=method)
    req.add_header("Content-Type", "application/json")
    req.add_header("Host", "127.0.0.1:3092")
    if COOKIES:
        req.add_header("Cookie", "; ".join("%s=%s" % (n, v) for n, v in COOKIES.items()))
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    try:
        resp = OPENER.open(req, data=data, timeout=timeout)
        raw = resp.read().decode("utf-8", "replace")
        _capture(resp.headers)
        return resp.getcode(), raw
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        _capture(e.headers)
        return e.code, raw



ORIGIN, TOKEN = _cfg()


def connect(tries=2):
    last = None
    for _ in range(tries):
        code, _raw = _http("GET", "/connect?token=%s&interactions=none" % TOKEN, timeout=15)
        if any(n.startswith("dsh-auth") for n in COOKIES):
            return True, code
        last = code
        time.sleep(1)
    raise RuntimeError("connect 未取得 dsh-auth cookie（HTTP %s）" % last)


def api(method, args, timeout=30):
    _rpc_n[0] += 1
    rpcid = "vf-%s-%d-%d" % (method.replace("/", "-"), int(time.time() * 1000) % 100000000, _rpc_n[0])
    body = {"type": "client-request", "rpcId": rpcid, "method": method, "payload": {"args": args}}
    code, raw = _http("POST", "/api/" + method, body=body, timeout=timeout)
    return code, raw


def _find_key(obj, key, out):
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k == key:
                out.append(v)
            _find_key(v, key, out)
    elif isinstance(obj, list):
        for it in obj:
            _find_key(it, key, out)


def _find_sessions(obj, out):
    if isinstance(obj, dict):
        if "cwd" in obj and ("sessionId" in obj or "id" in obj):
            out.append(obj)
        for v in obj.values():
            _find_sessions(v, out)
    elif isinstance(obj, list):
        for it in obj:
            _find_sessions(it, out)


def list_sessions():
    code, raw = api("session/list", {"_request": {}})
    if code != 200:
        raise RuntimeError("session/list HTTP %d: %s" % (code, raw[:200]))
    cands = []
    _find_sessions(json.loads(raw), cands)
    rows = []
    for c in cands:
        pv = (c.get("projections") or {}).get("values") or {}
        rows.append({
            "id": c.get("sessionId") or c.get("id"),
            "cwd": c.get("cwd"),
            "preset": c.get("agentPreset") or pv.get("agentPreset"),
            "title": (pv.get("title") or "")[:30],
            "running": c.get("running"),
            "blank": c.get("blank"),
            "asOfSeq": (c.get("projections") or {}).get("asOfSeq"),
            "updatedAt": c.get("updatedAt"),
            "archived": c.get("archived") or c.get("archivedAt") or False,
        })
    return rows


def pick_target(rows, session_id=""):
    pin = str(session_id or "").strip() or os.environ.get("VOICE_TARGET_SESSION", "").strip()
    if pin:
        if not pin.startswith("session-"):
            raise ValueError("目标会话 id 须 session- 前缀（裸 UUID=子代理会话，不投）：%r"
                             % pin[:20])
        for r in rows:
            if r["id"] == pin or str(r["id"]).endswith(pin):
                return r
        # 显式 id 在 session/list 快照里没有（新建会话/缓存差）：照投，引擎是最终
        # 裁决者——它报什么（不存在/agent-busy）原样回传调用方，绝不静默吞。
        return {"id": pin, "cwd": None, "preset": None, "title": "(list外)",
                "running": None, "blank": None, "asOfSeq": None,
                "updatedAt": None, "archived": False}
    # 回退挑选（无显式 id，独立语音页等无"当前会话"概念的入口）：
    # 2026-12-23 起**不限预设**（李浩口径），其余条件照旧。
    pool = [r for r in rows
            if r["id"] and str(r["id"]).startswith("session-")
            and r["cwd"] == CHAIR_CWD
            and not r["archived"]]
    if not pool:
        raise RuntimeError("没有可投会话（cwd=%s session- 前缀 未归档，不限预设）" % CHAIR_CWD)
    pool.sort(key=lambda r: str(r["updatedAt"] or ""), reverse=True)
    return pool[0]


def deliver_text(text: str, mode: str = "queue", session_id: str = ""):
    """把 text 作为用户消息投进主会话。返回证据 dict。

    mode: queue=排队（默认，不打断）；steer=插话模式（打断当前回复，唤醒词命中用）。
    session_id: 显式目标会话 id（2026-12-23 主路：GUI 点麦克风时的当前会话）；
    空=回退挑选（updatedAt 最新，不限预设）。
    """
    connect()
    rows = list_sessions()
    tgt = pick_target(rows, session_id=session_id)
    body = {"request": {
        "sessionId": tgt["id"],
        "requestId": "req-%d" % int(time.time() * 1000),
        "mode": mode,
        "content": [{"type": "text", "text": str(text)}],
    }}
    code, raw = api("session/prompt", body, timeout=30)
    accepted = None
    try:
        acc = []
        _find_key(json.loads(raw), "accepted", acc)
        if acc:
            accepted = acc[0]
    except Exception:
        pass
    if code != 200:
        raise RuntimeError("session/prompt HTTP %d: %s" % (code, raw[:300]))
    return {"sessionId": tgt["id"], "title": tgt["title"], "running": tgt["running"],
            "asOfSeq": tgt["asOfSeq"], "http": code, "accepted": accepted}


if __name__ == "__main__":
    import sys
    text = sys.argv[1] if len(sys.argv) > 1 else "免提语音投递自测"
    try:
        print(json.dumps(deliver_text(text), ensure_ascii=False))
    except Exception as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False))
        sys.exit(1)
