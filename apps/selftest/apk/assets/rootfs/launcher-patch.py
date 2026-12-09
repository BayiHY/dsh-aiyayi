# launcher-patch.py — APK v0.5.0 注入 launcher.py 的可选增强（由 launcher.py 主入口 exec(globals()) 调用）
# 现役 proot 的 /root/workspace/aiyayi-launcher/ 无此文件 → 钩子静默跳过，行为不变。
#
# 内容①：stop 白名单放宽 —— 现役 _cmdline_is_second_instance_now 要求 cmdline「无 boot-cache」，
#   但 APK 第二实例走 rootfs 自带 dsh shim（exec node --import=boot-cache ... bin.js），
#   boot-cache 是 shim 特征、必然出现 → 现闸门会拒绝停止我们的实例。这里放宽为：
#   bin.js + 端口匹配 + 非 3080 即放行（官方引擎由「端口=3080」判据挡住，永不误杀）。
# 内容②：/api/instance_url 兼容 —— config.json 的 dsh_url 指向 3090 时，instance_url 的
#   日志解析路径对 APK 实例同样有效（实例日志由 APK 转写进 logs/instance.log），无需改动。
# 值纪律：本文件不含任何 token/credentials 值。

print("[aiyayi-launcher-patch] APK v0.5.0 补丁已加载（stop 白名单放宽 + 共享端口文件跳过）", flush=True)

# 共享 panel-port.json（/sdcard/1/dsh/）跳过：老实例的 launcher 也写同一路，互踩会让
# APK 端口发现翻烧饼。本实例端口固定 3091，APK 侧直连，无需共享记账。
AY_SKIP_SHARED_PORT_FILE = True


def _apk_second_instance_now(cmd_now, expected_port=None):
    """APK 口径的第二实例进程特征：bin.js + 端口匹配 + 非 3080。
    与原版差异：不排除 boot-cache（shim 特征必然出现）。"""
    import re as _re
    c = cmd_now or ""
    port_pat = expected_port or 3092   # selftest 变体
    return bool(
        _re.search(rf"--port[ =]{port_pat}\b", c)
        and "@deepseek-ai/dsh/lib/bin.js" in c
        and not _re.search(r"--port[ =]3080\b", c)
    )


_cmdline_is_second_instance_now = _apk_second_instance_now


# ============================================================================
# 内容③【2026-12-08 remote 设备标签→聊天页 · 方案②可行原型（panel-remote-ui）】
# 端点挂进 do_GET 的 else 404 分支前：面板 HTTP 路由是 if/elif 链，主文件路由
# 改不到（源码三份近同、改动必须三处一致且 2026-12-07 晚并行线在改主文件），
# 所以用 launcher-patch 的 exec(globals()) 机制把 handler 整体替换——与既有
# 内容①覆盖 _cmdline_is_second_instance_now 同一手法，未命中路由时原 else
# 行为（404 JSON）原样兜底，报错不挡启动（__main__ 段 try 包着 exec）。
#
# GET /api/remote/devices —— 返回 {ok, devices:[{name, url, same, source}]}：
#   • 数据源 1：面板 config.json 的 remote_hosts（AccountActivity 登录后
#     syncRemoteHostToPanel 写入的「账号设备」占位项，url=官方云 app 页带 token）。
#   • 数据源 2：runtime-url 账本（/root/.dsh-launch/runtime-url.json，APP
#     EngineManager 拉起成功后 POST /api/runtime_announce 自报家门的 3090
#     带 token URL）——单独作 source="runtime" 一条，补上自家环境带 token
#     实时地址（config 的 remote_hosts 目前没有自家条目）。
#   • url 的 token 一律原样带出（同 GET /api/config 既有口径：面板
#     owner-only，只绑 127.0.0.1，config 接口本来就这么出）。
#   • CORS：Access-Control-Allow-Origin 限定 http://127.0.0.1:3092（勿扰壳
#     3092 的 Web GUI）——GDS 对话界面插件 fetch 本端点跨源场景所需；面板
#     只绑 loopback、凭据是 token 本身，限定单源 = 最小放行面。
#   • OPTIONS 预检同答（全 200，无副作用）。
#   • 原型页 GET /dsh-jump —— 不改 PAGE_TEMPLATE（同样受三份同步约束），
#     独立小页：拉 /api/remote/devices 渲染标签卡片，点卡片按 same 开新窗
#     （跨机）或 location 直跳（同机）；兼作②的视觉验收页。
# 值纪律：本文件不含任何 token/credentials 值（token 只在运行时从账本/配置
#   读出透传，不写死、不落日志）。
# ============================================================================

AY_DSH_GUI_ORIGIN = "http://127.0.0.1:3092"   # 自测壳世界：DSH 聊天页(GUI)=3092（生产份=3090）


def _remote_devices_payload():
    """收集 remote 设备清单：config.remote_hosts + runtime-url 账本。"""
    devices = []
    try:
        cfg = load_config()
        for h in cfg.get("remote_hosts") or []:
            if not isinstance(h, dict):
                continue
            name, url = str(h.get("name") or ""), str(h.get("url") or "")
            if not url:
                continue
            devices.append({"name": name or "未命名设备", "url": url,
                            "same": _same_host(url, AY_DSH_GUI_ORIGIN),
                            "source": "config.remote_hosts"})
    except Exception:
        pass
    # runtime-url 账本（自家环境带 token 实时地址；读文件失败零兜底动作）。
    # 2026-12-08 路径修正：SELF_HOME(/root/.dsh-launch) 下没有 runtime-url.json
    # （APK 第二实例的账本是 APP 写在 LAUNCHER_DIR 的那份，实测 17:31 存在），
    # 旧路径恒读空 → 自家环境签恒缺。改读 LAUNCHER_DIR/runtime-url.json；
    # 名称按读到的 port 动态拼，取不到 port 才回退旧字面量，不再写死 3090。
    try:
        with open(LAUNCHER_DIR + "/runtime-url.json", "r", encoding="utf-8") as f:
            d = json.load(f)
        url = str(d.get("url") or "")
        if d.get("running") and url:
            _rt_port = d.get("port")
            try:
                _rt_name = "自家环境(%d)" % int(_rt_port)
            except (TypeError, ValueError):
                _rt_name = "自家环境(3090)"
            devices.append({"name": _rt_name, "url": url,
                            "same": _same_host(url, AY_DSH_GUI_ORIGIN),
                            "source": "runtime-url.json"})
    except Exception:
        pass
    return devices


def _same_host(u, base):
    """same 判据对齐面板标签条口径（isSameMachine）：只比 hostname，不比端口。
    3090/3091/3092 同机互跳=同机；真跨机（LAN IP/域名）才走新窗。"""
    try:
        from urllib.parse import urlparse as _up
        return (_up(u).hostname or "") == (_up(base).hostname or "")
    except Exception:
        return False


def _remote_devices_response():
    """组装 CORS 响应头 + JSON 体。"""
    body = json.dumps({"ok": True, "devices": _remote_devices_payload()},
                      ensure_ascii=False, indent=2).encode("utf-8")
    return body


def _cors_headers(handler):
    handler.send_header("Access-Control-Allow-Origin", AY_DSH_GUI_ORIGIN)
    handler.send_header("Vary", "Origin")
    handler.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
    handler.send_header("Access-Control-Allow-Headers", "Content-Type")


_DSHJUMP_PAGE = r"""<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>设备直跳（原型）</title>
<style>
body{background:#101623;color:#e8eaed;font:14px/1.6 system-ui,sans-serif;margin:0;padding:16px}
h1{font-size:17px;margin:0 0 4px}
.note{color:#8a93a5;font-size:12px;margin:0 0 14px}
.card{display:block;background:#182031;border:1px solid #2a3550;border-radius:10px;
padding:12px 14px;margin:0 0 10px;color:#e8eaed;text-decoration:none}
.card:hover{border-color:#4c8dff}
.card .nm{font-weight:600;font-size:15px}
.card .meta{color:#8a93a5;font-size:12px;margin-top:2px;word-break:break-all}
.badge{display:inline-block;font-size:11px;border-radius:6px;padding:1px 7px;margin-left:8px;
background:#223a5e;color:#9dc1ff;vertical-align:1px}
button{background:#182031;border:1px solid #2a3550;color:#e8eaed;border-radius:8px;
padding:8px 14px;font-size:13px;margin-top:6px}
</style>
</head>
<body>
<h1>设备直跳 <span class="badge">方案②原型</span></h1>
<p class="note">数据源：面板 /api/remote/devices（config.remote_hosts + runtime-url 账本）。
这是 GDS 对话界面「标签卡片」跳聊天页的同一跳转链路预览。</p>
<div id="list">加载中…</div>
<button onclick="location.reload()">刷新</button>
<button onclick="location.href='/'">回控制台</button>
<script>
async function main(){
  const el = document.getElementById('list');
  try{
    const r = await fetch('/api/remote/devices');
    const j = await r.json();
    if(!j.ok || !j.devices.length){ el.textContent = '暂无设备（remote_hosts 空 + 账本无 runtime 记录）'; return; }
    el.innerHTML = '';
    for(const d of j.devices){
      const a = document.createElement('a');
      a.className = 'card';
      a.href = '#';
      a.innerHTML = '<span class="nm">' + (d.name||'未命名') + '</span>'
        + '<span class="badge">' + (d.same ? '同机·本窗直跳' : '跨机·新窗') + '</span>'
        + '<div class="meta">' + (d.url||'').replace(/token=[^&]+/, 'token=…') + '</div>';
      a.onclick = (ev) => { ev.preventDefault();
        if(d.same){ location.href = d.url; } else { window.open(d.url, '_blank', 'noopener'); } };
      el.appendChild(a);
    }
  }catch(e){ el.textContent = '读取失败：' + e.message; }
}
main();
</script>
</body>
</html>
"""


def _ay_patch_do_GET(self):
    """原型端点路由（挂在原 do_GET 的 ApiError 处理前，未命中走原逻辑）。"""
    from urllib.parse import urlparse as _up
    path = _up(self.path).path
    if path == "/api/remote/devices":
        body = _remote_devices_response()
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        _cors_headers(self)
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass
        return True
    if path == "/dsh-jump":
        self._send_html(_DSHJUMP_PAGE)
        return True
    return False


def _ay_patch_do_OPTIONS(self):
    """CORS 预检（只对 /api/remote/devices 生效，其余 404 原样）。"""
    from urllib.parse import urlparse as _up
    if _up(self.path).path == "/api/remote/devices":
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        _cors_headers(self)
        self.end_headers()
        return True
    return False


# handler 整体替换（exec(globals()) 环境里 LauncherHandler 可见；同内容①手法）：
# 原 do_GET 逻辑全保留，未命中 /api/remote/devices、/dsh-jump 时按原链走
# （404 JSON 兜底）。do_OPTIONS 面板原本没有——BaseHTTPRequestHandler 默认
# 回 501，补上只服务 CORS 预检。
if "LauncherHandler" in globals():
    _LauncherHandler_orig_do_GET = LauncherHandler.do_GET
    _LauncherHandler_orig_do_POST = LauncherHandler.do_POST

    def _patched_do_GET(self):
        try:
            if _ay_patch_do_GET(self):
                return
        except Exception:
            pass  # 原型路由内部异常：落回原路由，不让原型拖死面板
        _LauncherHandler_orig_do_GET(self)

    def _patched_do_OPTIONS(self):
        try:
            if _ay_patch_do_OPTIONS(self):
                return
        except Exception:
            pass
        self._send_json({"ok": False, "error": "not found"}, 404)

    LauncherHandler.do_GET = _patched_do_GET
    LauncherHandler.do_OPTIONS = _patched_do_OPTIONS
    print("[aiyayi-launcher-patch] ③remote 设备端点已挂：GET /api/remote/devices + /dsh-jump 原型页", flush=True)


# ============================================================================
# 内容④【2026-12-09 A2 件2 · 账号绑定授权窗（面板代持 OAuth QR 流）】
# 背景：引擎 GUI 里 ds-harness-remote 的绑定/登录会把用户带离 3092 界面且回不来
#  （"有去无回"族第三例）。李浩 19:19 定案：注册绑定只在 3093 面板做（自家
#   origin、壳 WebView 返回栈完好），3092 只收结果。
# 机制（预研八问坐实）：官方 OAuth=QR 模式——3092 侧 POST
#   /ds-harness-remote/client.account.qr.start {provider} 得 {qrId,scanUrl}，
#   scanUrl 是官方云页面（不可自定义回调）；3093 代开 scanUrl 让用户在本面板
#   origin 的 WebView 里完成授权（无需扫自己的二维码），3093 代轮询
#   client.account.qr.poll，complete 后凭据由 3092 插件自己落盘（token 不经 3093）。
# 端点（挂在面板 do_GET 路由，同内容③ exec(globals()) 手法）：
#   GET /api/remote/bind/status  —— 3092 授权态只读视图（status+qr 进行态）
#   GET /api/remote/bind/qr      —— 发起 qr.start（缓存 qrId）并返回 {scanUrl}
#   GET /api/remote/bind/poll    —— 代轮询一次 qr.poll，返回 {status,...}
# 安全：3092 token 从 LAUNCHER_DIR/runtime-url.json 读（内容③同款路径），换
#   cookie 后调 control route；token/凭据零落盘零日志；面板仅绑 loopback。
# ============================================================================
import json as _json_4
import urllib.request as _urllib_4
import http.cookiejar as _cookiejar_4
import threading as _threading_4

_AY_BIND_POLL_INTERVAL = 3.0
_AY_BIND_STATE = {"qrId": None, "provider": None, "last": None, "done": False, "error": None}
_AY_BIND_LOCK = _threading_4.Lock()

def _ay_bind_3092_token():
    """读 LAUNCHER_DIR/runtime-url.json 的 3092 token（内容③同款路径）。"""
    try:
        with open(LAUNCHER_DIR + "/runtime-url.json", "r", encoding="utf-8") as f:
            d = _json_4.load(f)
        tok = str(d.get("token") or "")
        port = int(d.get("port") or 3092)
        return tok, port
    except Exception:
        return "", 3092

def _ay_bind_call_control(method, payload):
    """以 cookie 会话调 3092 control route：GET /?token= 换 dsh-auth cookie 后
    POST /ds-harness-remote/<method>（官方消息形态 {type,rpcId,method,payload}）。"""
    tok, port = _ay_bind_3092_token()
    if not tok:
        return None, "no-token"
    cj = _cookiejar_4.CookieJar()
    op = _urllib_4.build_opener(_urllib_4.HTTPCookieProcessor(cj))
    try:
        op.open("http://127.0.0.1:%d/?token=%s" % (port, tok), timeout=8)
        req = _urllib_4.Request(
            "http://127.0.0.1:%d/ds-harness-remote/%s" % (port, method),
            data=_json_4.dumps({"type": "client-request", "rpcId": "panel-bind-%d" % (int(__import__("time").time() * 1000) % 100000000), "method": method, "payload": payload}).encode("utf-8"),
            headers={"content-type": "application/json"}, method="POST")
        r = op.open(req, timeout=15)
        env = _json_4.loads(r.read().decode("utf-8", "replace"))
        res = env.get("result") or {}
        if res.get("ok"):
            return res.get("value"), None
        err = res.get("error") or {}
        return None, str(err.get("code") or "") + " " + str(err.get("message") or "")
    except Exception as e:
        return None, repr(e)[:160]

def _ay_bind_status_view():
    value, err = _ay_bind_call_control("status", {})
    if err:
        return {"ok": False, "error": err, "qr": _ay_bind_state_public()}
    host = (value or {}).get("host") or {}
    return {"ok": True,
            "authorized": host.get("authorized") is True,
            "online": host.get("online") is True,
            "deviceName": (value or {}).get("deviceName"),
            "deviceId": host.get("deviceId"),
            "qr": _ay_bind_state_public()}

def _ay_bind_state_public():
    with _AY_BIND_LOCK:
        s = dict(_AY_BIND_STATE)
        s.pop("qrId", None)  # 内部态不外露
        return s

def _ay_bind_start_qr(provider):
    with _AY_BIND_LOCK:
        if _AY_BIND_STATE.get("done") and _AY_BIND_STATE.get("last") == "complete":
            return {"ok": True, "already": True, "qr": _ay_bind_state_public()}
        _AY_BIND_STATE.update({"done": False, "error": None, "last": "starting", "provider": provider})
    value, err = _ay_bind_call_control("client.account.qr.start", {"provider": provider or "zhihu"})
    if err:
        with _AY_BIND_LOCK:
            _AY_BIND_STATE.update({"last": "start-failed", "error": err})
        return {"ok": False, "error": err}
    qr_id = str((value or {}).get("qrId") or "")
    scan_url = str((value or {}).get("scanUrl") or "")
    if not qr_id or not scan_url:
        with _AY_BIND_LOCK:
            _AY_BIND_STATE.update({"last": "start-failed", "error": "bad-qr-session"})
        return {"ok": False, "error": "bad-qr-session"}
    with _AY_BIND_LOCK:
        _AY_BIND_STATE.update({"qrId": qr_id, "last": "waiting-scan", "error": None})
    # 后台代轮询线程：complete/expired 即停，结果进 _AY_BIND_STATE
    def _poll_loop():
        import time as _t
        deadline = _t.time() + 600
        while _t.time() < deadline:
            _t.sleep(_AY_BIND_POLL_INTERVAL)
            with _AY_BIND_LOCK:
                qid = _AY_BIND_STATE.get("qrId")
                if not qid or _AY_BIND_STATE.get("done"):
                    return
            v, e = _ay_bind_call_control("client.account.qr.poll", {"qrId": qid})
            if e:
                continue  # 瞬时失败容忍，下一轮再试
            st = (v or {}).get("status")
            if st in ("pending",):
                continue
            with _AY_BIND_LOCK:
                _AY_BIND_STATE.update({"last": st or "unknown", "done": True, "qrId": None,
                                        "error": None if st == "complete" else ("qr-" + str(st))})
            return
        with _AY_BIND_LOCK:
            if not _AY_BIND_STATE.get("done"):
                _AY_BIND_STATE.update({"last": "expired", "done": True, "qrId": None, "error": "timeout"})
    _threading_4.Thread(target=_poll_loop, daemon=True).start()
    return {"ok": True, "scanUrl": scan_url, "provider": provider or "zhihu", "qr": _ay_bind_state_public()}

def _ay_bind_poll_once():
    with _AY_BIND_LOCK:
        return {"ok": True, "qr": _ay_bind_state_public()}

def _ay_bind_do_GET(self):
    """内容④路由（同内容③挂法：原 do_GET 前置分支，未命中走原链）。"""
    from urllib.parse import urlparse as _up4
    path = _up4(self.path).path
    if path == "/api/remote/bind/status":
        body = _json_4.dumps(_ay_bind_status_view(), ensure_ascii=False).encode("utf-8")
    elif path == "/api/remote/bind/qr":
        try:
            ln = int(self.headers.get("Content-Length") or 0)
            payload = _json_4.loads(self.rfile.read(ln).decode("utf-8")) if ln else {}
        except Exception:
            payload = {}
        body = _json_4.dumps(_ay_bind_start_qr(str(payload.get("provider") or "zhihu")), ensure_ascii=False).encode("utf-8")
    elif path == "/api/remote/bind/poll":
        body = _json_4.dumps(_ay_bind_poll_once(), ensure_ascii=False).encode("utf-8")
    else:
        return False
    self.send_response(200)
    self.send_header("Content-Type", "application/json; charset=utf-8")
    self.send_header("Content-Length", str(len(body)))
    self.send_header("Cache-Control", "no-store")
    self.send_header("Access-Control-Allow-Origin", AY_DSH_GUI_ORIGIN)
    self.send_header("Vary", "Origin")
    self.end_headers()
    try:
        self.wfile.write(body)
    except (BrokenPipeError, ConnectionResetError):
        pass
    return True

# 挂载（内容③同手法）：在 patched do_GET 里再套一层内容④路由；直接改内容③的
# _patched_do_GET 会造成两内容耦合，这里独立包一层（先④后③再原链）。
if "LauncherHandler" in globals() and "_ay_bind_installed" not in globals():
    _ay_bind_prev_do_GET = LauncherHandler.do_GET
    def _ay_bind_patched_do_GET(self):
        try:
            if _ay_bind_do_GET(self):
                return
        except Exception:
            pass  # 授权窗内部异常：落回下层路由，不拖死面板
        _ay_bind_prev_do_GET(self)
    LauncherHandler.do_GET = _ay_bind_patched_do_GET
    _ay_bind_installed = True
    print("[aiyayi-launcher-patch] ④账号绑定授权窗已挂：GET /api/remote/bind/{status,qr,poll}", flush=True)


# ============================================================================
# 内容⑤【2026-12-09 跨网标签直开家机 DSH · LoopbackPreview 起桥端点】
# 背景：面板「进入 DSH」标签条里的「账号设备（APP 内查看）」是 AccountActivity
#   登录后 syncRemoteHostToPanel 写入的占位项（url=官方云 app 页带 token），点开
#   =奔 remote 管理页去且回不来（李浩 12-09 否决）。A2 件1（aiyayi-remote-bridge，
#   3092 GUI 侧）已把官方 ds-harness-remote 的 control route 暴露成
#   POST /ds-harness-remote/<method>（同源 dsh cookie）。本内容⑤=面板侧起桥链：
#   跨网标签点击 → 面板代理发官方 control RPC → 拿 LoopbackPreview 本机 URL
#   → 面板 JS location.href 真导航过去（壳返回键天然回面板，3092 侧无需改动）。
# 链路（预研八问 + relay-bridge-survey 坐实）：
#   1. POST /ds-harness-remote/settings.development.set {ports:[3090]} —— 家机
#      loopback.ports 白名单幂等预配置（协议支持、官方 GUI 未露；失败不挡，
#      preview.open 报 LOOPBACK_PORT_DENIED 时 JS 侧给指引）。
#   2. POST /ds-harness-remote/preview.open {port:3090} —— 官方 LoopbackPreview：
#      3092 本机起 127.0.0.1 HTTP+WS 服务翻译成 loopback.call 灌进官方 Noise 隧道，
#      家机 Host 连它本机白名单端口；返回 {url:"http://dsh-<48hex>.localhost:<随机口>/"}
#      （随机 hostname+Origin 校验+限额，本机 only）。前置 activeRemote()：3092 必须
#      已连接家机 client 会话，否则 TRANSPORT_CLOSED（未绑账号/未选家机都落这）。
#   3. JS 拿 url 直接导航（不探测不重试——面板 WebView 与 3092 同机回环，A2 第一验
#      证明 *.localhost 解析可用，导航失败由壳返回键+重试按钮兜底，避免长等待卡顿）。
# 端点：
#   GET  /api/remote/bridge/status —— 3092 前置态只读 {authorized,online,deviceName}
#   POST /api/remote/bridge/open   —— 起桥链（内容④同款 cookie 会话调 3092 control）
# 安全：token 从 LAUNCHER_DIR/runtime-url.json 读（内容④同路径），凭据零落盘零日志；
#   面板仅绑 loopback；CORS 同内容③④（只放行 3092 GUI origin）。
# 值纪律：本文件不含任何 token/credentials 值。
# ============================================================================
_AY_BRIDGE_HOME_PORT = 3090
_AY_BRIDGE_CALL_TIMEOUT = 20  # preview.open 家机握手可能慢，20s 兜底（内容④ 15s 不够）

def _ay_bridge_call_control(method, payload, timeout=None):
    """内容④ _ay_bind_call_control 的超时可调版（避免改内容④既有行为）。"""
    tok, port = _ay_bind_3092_token()
    if not tok:
        return None, "no-token"
    cj = _cookiejar_4.CookieJar()
    op = _urllib_4.build_opener(_urllib_4.HTTPCookieProcessor(cj))
    try:
        op.open("http://127.0.0.1:%d/?token=%s" % (port, tok), timeout=8)
        req = _urllib_4.Request(
            "http://127.0.0.1:%d/ds-harness-remote/%s" % (port, method),
            data=_json_4.dumps({"type": "client-request",
                                "rpcId": "panel-bridge-%d" % (int(__import__("time").time() * 1000) % 100000000),
                                "method": method,
                                "payload": payload}).encode("utf-8"),
            headers={"content-type": "application/json"}, method="POST")
        r = op.open(req, timeout=timeout or 15)
        env = _json_4.loads(r.read().decode("utf-8", "replace"))
        res = env.get("result") or {}
        if res.get("ok"):
            return res.get("value"), None
        err = res.get("error") or {}
        return None, str(err.get("code") or "") + " " + str(err.get("message") or "")
    except Exception as e:
        return None, repr(e)[:200]

def _ay_bridge_status_view():
    value, err = _ay_bridge_call_control("status", {})
    if err:
        return {"ok": False, "error": err}
    host = (value or {}).get("host") or {}
    return {"ok": True,
            "authorized": host.get("authorized") is True,
            "online": host.get("online") is True,
            "deviceName": (value or {}).get("deviceName"),
            "deviceId": host.get("deviceId")}

def _ay_bridge_open():
    """起桥链：端口白名单（幂等，失败不挡）→ preview.open → 返回本机 URL。
    错误码原样透传（JS 侧做中文映射：TRANSPORT_CLOSED/LOOPBACK_PORT_DENIED）。"""
    skip = None
    _, err = _ay_bridge_call_control("settings.development.set",
                                     {"ports": [_AY_BRIDGE_HOME_PORT]})
    if err:
        skip = err  # 有的世界端点未激活：不挡流程，preview.open 会给 LOOPBACK_PORT_DENIED
    value, err = _ay_bridge_call_control("preview.open",
                                         {"port": _AY_BRIDGE_HOME_PORT},
                                         timeout=_AY_BRIDGE_CALL_TIMEOUT)
    if err:
        return {"ok": False, "error": err, "portsSkip": skip}
    url = str((value or {}).get("url") or "")
    if not url.startswith("http"):
        return {"ok": False, "error": "bad-preview-url", "portsSkip": skip}
    return {"ok": True, "url": url, "portsSkip": skip}

def _ay_bridge_do_GET(self):
    """内容⑤路由（同内容④挂法：do_GET 前置分支，未命中走下层；POST body 只在
    /bridge/open 读，GET /bridge/status 无 body）。"""
    from urllib.parse import urlparse as _up5
    path = _up5(self.path).path
    if path == "/api/remote/bridge/open":
        try:
            ln = int(self.headers.get("Content-Length") or 0)
            if ln:
                self.rfile.read(ln)  # body 形参不用（provider 无关），读了防连接残留
        except Exception:
            pass
        body = _json_4.dumps(_ay_bridge_open(), ensure_ascii=False).encode("utf-8")
    elif path == "/api/remote/bridge/status":
        body = _json_4.dumps(_ay_bridge_status_view(), ensure_ascii=False).encode("utf-8")
    else:
        return False
    self.send_response(200)
    self.send_header("Content-Type", "application/json; charset=utf-8")
    self.send_header("Content-Length", str(len(body)))
    self.send_header("Cache-Control", "no-store")
    self.send_header("Access-Control-Allow-Origin", AY_DSH_GUI_ORIGIN)
    self.send_header("Vary", "Origin")
    self.end_headers()
    try:
        self.wfile.write(body)
    except (BrokenPipeError, ConnectionResetError):
        pass
    return True

# 挂载（内容④同手法再包一层：先⑤后④后③再原链）。
# 2026-12-09 自检修正：/bridge/open 是 POST 语义（起桥有副作用，避免 WebView 对 GET
# 预取误触发），而面板原 do_POST 链没有补丁路由——只挂 do_GET 的话 POST 会落 404
# （沙箱面板实测坐实）。这里 GET/POST 双挂：GET 只放 /bridge/status，POST 只放
# /bridge/open，各自未命中都落回下层原链（④/③/原 do_GET、原 do_POST）。
if "LauncherHandler" in globals() and "_ay_bridge_installed" not in globals():
    _ay_bridge_prev_do_GET = LauncherHandler.do_GET
    _ay_bridge_prev_do_POST = getattr(LauncherHandler, "do_POST", None)

    def _ay_bridge_patched_do_GET(self):
        from urllib.parse import urlparse as _up5g
        if _up5g(self.path).path == "/api/remote/bridge/open":
            # GET 误触 open：不给起桥（副作用只留 POST），明确提示
            body = _json_4.dumps({"ok": False,
                                  "error": "method-not-allowed（POST 此端点）"},
                                 ensure_ascii=False).encode("utf-8")
            self.send_response(405)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass
            return
        try:
            if _ay_bridge_do_GET(self):
                return
        except Exception:
            pass  # 起桥链内部异常：落回下层路由，不拖死面板
        _ay_bridge_prev_do_GET(self)

    def _ay_bridge_patched_do_POST(self):
        from urllib.parse import urlparse as _up5p
        if _up5p(self.path).path == "/api/remote/bridge/open":
            try:
                if _ay_bridge_do_GET(self):   # open 分支（含 body 读取/响应头）复用同一处理
                    return
            except Exception:
                pass
        if _ay_bridge_prev_do_POST:
            _ay_bridge_prev_do_POST(self)
        else:
            self._send_json({"ok": False, "error": "not found"}, 404)

    LauncherHandler.do_GET = _ay_bridge_patched_do_GET
    LauncherHandler.do_POST = _ay_bridge_patched_do_POST
    _ay_bridge_installed = True
    print("[aiyayi-launcher-patch] ⑤跨网标签起桥端点已挂：GET /api/remote/bridge/status + POST /api/remote/bridge/open", flush=True)
