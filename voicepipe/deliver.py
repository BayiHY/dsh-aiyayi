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

# 2026-12-26 PC 适配：引擎端口/token 不再写死 Android 路径，PC 上 /sdcard/...
# 不存在时 import 期绝不崩。端口提示链：VF_ENGINE_BASE > DSH_WEB_URL（引擎 spawn
# 子进程自带，PC 每次重启端口会变）> cfg 自身 port；token 文件优先 VF_TOKEN_CFG >
# 按端口提示匹配的 runtime-url.json > Android 两路径。
_ANDROID_TOKEN_CFGS = [
    "/sdcard/1/dsh/runtime-url.json",
    "/sdcard/1/dsh/runtime-url-selftest.json",  # 3092 = 自测引擎（本机 dev 正位）
]
_PC_TOKEN_CFGS = [
    os.path.join(os.path.expanduser("~"), ".dsh", "runtime-url.json"),
    os.path.join(os.path.expanduser("~"), ".dsh-launch", "runtime-url.json"),
]
_TO_TOKEN_CFG_CANDIDATES = _ANDROID_TOKEN_CFGS + _PC_TOKEN_CFGS
_IS_PC = os.name == "nt" or not os.path.isdir("/sdcard")


def _port_hint():
    import re as _re
    u = os.environ.get("VF_ENGINE_BASE") or os.environ.get("DSH_WEB_URL") or ""
    m = _re.search(r":(\d+)(?:/|$)", u)
    return int(m.group(1)) if m else None


def _cfg_files():
    """按当前平台排候选顺序：PC 优先 ~/.dsh/runtime-url.json，Android 优先 /sdcard。"""
    if _IS_PC:
        return _PC_TOKEN_CFGS + _ANDROID_TOKEN_CFGS
    return _ANDROID_TOKEN_CFGS + _PC_TOKEN_CFGS


def _read_cfg_file(path):
    try:
        with open(path, encoding="utf-8") as f:
            cfg = json.load(f)
    except (OSError, ValueError):
        return None, None
    token = cfg.get("token")
    if not token and "token=" in (cfg.get("url") or ""):
        token = cfg["url"].split("token=", 1)[1].split("&", 1)[0]
    return cfg, token


def _cfg(engine_origin=""):
    """返回 (base, token, cfg_port)；按 engine_origin / env 提示端口现选，不冻结 Android 3092。"""
    import re as _re
    hint = _port_hint()
    explicit = ""
    m = _re.match(r"^https?://(?:127\.0\.0\.1|localhost):(\d+)$",
                  str(engine_origin or "").strip().rstrip("/"))
    if m:
        hint = int(m.group(1))
        explicit = "http://127.0.0.1:%d" % hint
    env_base = os.environ.get("VF_ENGINE_BASE")
    m2 = _re.match(r"^https?://(?:127\.0\.0\.1|localhost):(\d+)$",
                   str(env_base or "").strip().rstrip("/"))
    if m2 and not explicit:
        hint = int(m2.group(1))
        explicit = "http://127.0.0.1:%d" % hint
    cfg_file = os.environ.get("VF_TOKEN_CFG")
    cands = [c for c in _cfg_files() if os.path.isfile(c)]
    chosen = None
    if cfg_file and os.path.isfile(cfg_file):
        chosen = cfg_file
    elif cands:
        match = None
        if hint:
            for c in cands:
                cfg, _tok = _read_cfg_file(c)
                if cfg and int(cfg.get("port") or 0) == hint:
                    match = c
                    break
        chosen = match or cands[0]
    cfg, token = _read_cfg_file(chosen) if chosen else (None, None)
    port = int(cfg.get("port") or 0) if cfg else 0
    if explicit:
        base = explicit
    elif port and (not hint or port == hint):
        base = "http://127.0.0.1:%d" % port
    elif _IS_PC:
        base = os.environ.get("DSH_WEB_URL") or "http://127.0.0.1:%d" % (hint or 3092)
    else:
        base = "http://127.0.0.1:%d" % (hint or 3092)
    return base.rstrip("/"), token, port


def _engine_for(engine_origin=""):
    base, token, _port = _cfg(engine_origin)
    return base, token


ENGINE_BASE, TOKEN, _INIT_PORT = _cfg()
ORIGIN = ENGINE_BASE
TOKEN_CFG = os.environ.get("VF_TOKEN_CFG") or next(
    (c for c in _cfg_files() if os.path.isfile(c)), _cfg_files()[0])
# PC 端当前会话工作区：优先 env，其次 GUI 经 /models/session-cwd 上报值（由
# asr_server 注入）；Android 仍用 /sdcard/1/dsh。
CHAIR_CWD = os.environ.get("VF_CHAIR_CWD") or (
    "G:\阿依娅伊" if _IS_PC else "/sdcard/1/dsh")

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # 302/303 原样返回，由调用方读 Set-Cookie

OPENER = urllib.request.build_opener(NoRedirect)  # 绝不自动跟随 302（跟随=GET remote.mux=401 假象）
COOKIES = {}
_rpc_n = [0]


def _capture(headers):
    try:
        for line in headers.get_all("Set-Cookie") or []:
            nv = line.split(";", 1)[0]
            if "=" in nv:
                n, v = nv.split("=", 1)
                COOKIES[n.strip()] = v.strip()
    except Exception:
        pass


def _http(method, path, body=None, timeout=30, base=None):
    origin = (base or ORIGIN).rstrip("/")
    host = origin.split("://", 1)[-1]  # 动态 Host 头：PC 端口不固定，不能写死 3092
    req = urllib.request.Request(origin + path, method=method)
    req.add_header("Content-Type", "application/json")
    req.add_header("Host", host)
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


def connect(tries=2, base=None, token=None):
    last = None
    tok = token if token is not None else TOKEN
    for _ in range(tries):
        code, _raw = _http("GET", "/connect?token=%s&interactions=none" % tok,
                           timeout=15, base=base)
        if any(n.startswith("dsh-auth") for n in COOKIES):
            return True, code
        last = code
        time.sleep(1)
    raise RuntimeError("connect 未取得 dsh-auth cookie（HTTP %s）" % last)


def api(method, args, timeout=30, base=None):
    _rpc_n[0] += 1
    rpcid = "vf-%s-%d-%d" % (method.replace("/", "-"), int(time.time() * 1000) % 100000000, _rpc_n[0])
    body = {"type": "client-request", "rpcId": rpcid, "method": method, "payload": {"args": args}}
    code, raw = _http("POST", "/api/" + method, body=body, timeout=timeout, base=base)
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


def list_sessions(base=None):
    code, raw = api("session/list", {"_request": {}}, base=base)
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


def deliver_text(text: str, mode: str = "queue", session_id: str = "",
                 engine_origin: str = ""):
    """把 text 作为用户消息投进主会话。返回证据 dict。

    mode: queue=排队（默认，不打断）；steer=插话模式（打断当前回复，唤醒词命中用）。
    session_id: 显式目标会话 id（2026-12-23 主路：GUI 点麦克风时的当前会话）；
    空=回退挑选（updatedAt 最新，不限预设）。
    """
    base, token = _engine_for(engine_origin)
    connect(base=base, token=token)
    rows = list_sessions(base=base)
    tgt = pick_target(rows, session_id=session_id)
    body = {"request": {
        "sessionId": tgt["id"],
        "requestId": "req-%d" % int(time.time() * 1000),
        "mode": mode,
        "content": [{"type": "text", "text": str(text)}],
    }}
    code, raw = api("session/prompt", body, timeout=30, base=base)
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
