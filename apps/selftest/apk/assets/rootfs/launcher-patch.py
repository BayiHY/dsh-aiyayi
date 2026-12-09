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
