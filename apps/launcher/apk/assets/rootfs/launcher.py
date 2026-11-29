#!/opt/python/bin/python3
# -*- coding: utf-8 -*-
"""
aiyayi-launcher · 娅伊面板 —— 极轻量 DSH 引擎启动器（我们自己的壳）
====================================================================

单文件、纯 Python 标准库（http.server / json / subprocess / zlib / struct），
无任何第三方依赖。面板 http://127.0.0.1:3081/ ，手机浏览器直接打开。

★ 红线（写死在代码里的最高优先级约束）：
  1. 本启动器只管理"它自己按 config.json 的 engine_cmd 拉起、写进 pidfile 的实例"；
  2. /api/start 拒绝任何命中受保护端口（3080=DSH 官方引擎、52123=TTS 桥）的命令模板；
  3. /api/stop 只停 pidfile 里登记的 pid，且停之前再扫一遍 /proc 命令行，
     命中受保护标识（dsh/lib/bin.js 等）一律拒绝；
  4. /api/status 对 3080 官方引擎只做只读监控（engine_watch），绝不发信号。

结构索引（改造入口，详见 README.md「改造入口指南」）：
  1. 常量区            —— 路径/端口/版本/保护名单
  2. PNG 图标生成      —— class PngIcon（zlib+struct 手写 PNG，无第三方库）
  3. 配置              —— DEFAULT_CONFIG / load_config / save_config
  4. /proc 只读探测    —— read_proc_pids / proc_cmdline / list_node_processes / engine_watch_info
  5. 实例管理          —— pidfile / api_start / api_stop
  6. API handlers      —— api_status / api_logs / api_config_* / api_exec
  7. 静态资产          —— PAGE_TEMPLATE（面板 HTML）/ SW_JS / _manifest
  8. HTTP 骨架         —— LauncherHandler / run()
"""

import json
import os
import re
import signal
import socket
import stat
import struct
import subprocess
import sys
import threading
import time
import zlib
from html import escape as html_escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

# ======================================================================
# 1. 常量区
# ======================================================================

LAUNCHER_VERSION = "0.1.0"
LAUNCHER_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(LAUNCHER_DIR, "config.json")
PIDFILE_PATH = os.path.join(LAUNCHER_DIR, "instance.pid")
LOGS_DIR = os.path.join(LAUNCHER_DIR, "logs")
LOG_FILE = os.path.join(LOGS_DIR, "instance.log")
ICONS_DIR = os.path.join(LAUNCHER_DIR, "icons")

PYTHON_BIN = sys.executable or "/opt/python/bin/python3"
BIND_HOST = "127.0.0.1"


# ★ 受保护端口：本启动器永远不会对它们做任何写操作（start 拒绝 / stop 拒绝）
PROTECTED_PORTS = {3080, 52123}
PROTECTED_PORTS_DESC = "3080=DSH官方引擎(活会话，绝不能动), 52123=TTS桥"

# ---- vc38：3091 自家环境模式（面板只描述/管理自家环境，不碰 3081 账本）----
SELF_HOME = "/root/.dsh-launch"
SELF_RUNTIME_PID = SELF_HOME + "/runtime.pid"
SELF_ENGINE_PORT = 3090
SELF_PANEL_PORT = 3091

def _detect_self_mode():
    """vc41 双保险判据（双定义清理合一，本函数为唯一权威）：主判据=EngineManager 判活
    前缀拉 3091 时显式注入 AY_SELF_MODE=1 env（vc41 起拉起链注入，env 在则 env 说了算）；
    次判据=config panel_port==3091（兜底）。3081 宿主面板永远 False（⑥宿主不动）。
    这条是"引擎卡未知"的根治——ENGINE_DIR 三元（vc40）随判据活。"""
    forced = os.environ.get("AY_SELF_MODE", "").strip()
    if forced:
        return forced == "1"
    try:
        cfg = load_config()
        if int(cfg.get("panel_port", DEFAULT_CONFIG["panel_port"])) == 3091:
            return True
    except Exception:
        pass
    return False


SELF_MODE = _detect_self_mode()
if SELF_MODE:
    # ④自家端口组并入保护名单：面板永不 start/stop 撞 3090/3091 的命令
    PROTECTED_PORTS = PROTECTED_PORTS | {3090, 3091}
    PROTECTED_PORTS_DESC = "自家端口组：3090=自家引擎 3091=自家面板（面板不 start/stop 它们）"
# ★ 受保护进程标识：/proc cmdline 命中即拒绝 stop/start
PROC_BANNED_TOKENS = (
    "@deepseek-ai/dsh/lib/bin.js",   # DSH 官方引擎
    "dsh-go-bridge",                 # dsh-go 桥
)

THEME_COLOR = "#101623"
DEFAULT_CONFIG = {
    # 引擎命令模板：占位 sleep 999999，只用于验证启动/停止链路。
    # 真实引擎命令怎么填 → 见 README.md「怎么填真实引擎命令」。
    "engine_cmd": "sleep 999999",
    # 受管实例端口（面板 3081 / 官方引擎 3080 / TTS 52123 都不许占用）
    "instance_port": 3082,
    # 面板端口：启动时绑定，运行期只读
    "panel_port": 3081,
    # 「进入 DSH」按钮的目标视图：SPA 路由 /dsh（iframe 池常驻）；
    # dsh_url 仍作 /api/instance_url 兜底。config 可配；
    # 不做任何嵌入/代理/缓存。3080 官方 GUI 只是面板角落的过渡期次级链接）
    "dsh_url": "http://127.0.0.1:3082",
    # /api/exec 预留门：默认锁死。见 api_exec 注释。
    "exec_enabled": False,
    # 拉起实例时透传的环境变量白名单（干净环境，防泄漏）
    "env_whitelist": ["LANG", "PATH", "HOME", "TERM", "TMPDIR", "DSH_HOME"],
    # 键级 env 覆盖（2026-11-28 加，直接编辑 config.json 配置）：只允许覆盖
    # env_whitelist 里已有的键；第二实例用它注入 DSH_HOME=/root/.dsh2 与
    # NODE_OPTIONS（堆 512 + proot-dns）。必须留在 DEFAULT_CONFIG，否则
    # load_config 会把它当未知键过滤掉（第一次启动 env 失效的根因）。
    "env": {},
    # 标签选项卡：是否显示「官方实例」(3080) 过渡期标签（默认隐藏）。
    # ★必须留在 DEFAULT_CONFIG，否则 load_config 白名单过滤会把它丢掉（env 键同款教训）。
    "show_official_tab": False,
    # 远程主机清单（2026-11-28 加）：[{name, url, added_at}]，url=远端引擎完整 token URL。
    # 浏览器打开即完整 remote 客户端（token→签名 cookie→RPC/事件流），零协议实现。
    # ★必须留在 DEFAULT_CONFIG，否则 load_config 白名单过滤会把它丢掉（env 键同款教训）。
    # 注意：url 含远端 token，config.json 与 GET /api/config 都会带出——面板本身 owner-only，可接受。
    "remote_hosts": [],
}

START_LOCK = threading.RLock()  # 2026-11-29 panel-fix：改 RLock 修 _plugin_worker 外锁嵌套 api_stop/api_start 的非重入自死锁
ACTIVE_PROCS = {}  # pid -> Popen（用于收尸 reaping；launcher 重启后为空也能靠 /proc 兜底）


# ======================================================================
# 2. PNG 图标生成（纯 Python 手写 PNG：zlib + struct，无第三方库）
# ======================================================================

class PngIcon:
    """生成圆角底 + 心形图案的 PNG 图标（PWA 用 192/512 两档）。

    实现要点（踩坑记录）：
    * 24x24 图案按最近邻采样放大到任意 size（192/512 精确出图，不再依赖整除）；
    * 每个网格行必须展开成 block 条扫描线，每条扫描线都带 \x00 filter 字节，
      否则 IHDR 的 h 与 IDAT 行数不符 → 解码器报 malformed（v0.1.0 踩过）；
    * 圆角外 alpha=0，圆角弧线处 1.5px 渐变抗锯齿；RGBA(color type 6)。
    """

    SIZES = (192, 512)
    BG = (16, 22, 35, 255)        # 底色 #101623
    ACCENT = (255, 77, 109, 255)  # 心形 #ff4d6d
    # 24x24 心形图案（X=心形像素，.=底色），垂直居中（上下留边）
    PATTERN = (
        "........................",
        "........................",
        "........................",
        "..XXX..............XXX..",
        ".XXXXX............XXXXX.",
        "XXXXXXXX........XXXXXXXX",
        "XXXXXXXXX......XXXXXXXXX",
        "XXXXXXXXXXXXXXXXXXXXXXXX",
        "XXXXXXXXXXXXXXXXXXXXXXXX",
        ".XXXXXXXXXXXXXXXXXXXXXX.",
        "..XXXXXXXXXXXXXXXXXXXX..",
        "...XXXXXXXXXXXXXXXXXX...",
        "....XXXXXXXXXXXXXXXX....",
        "......XXXXXXXXXXXX......",
        "........XXXXXXXX........",
        "..........XXXX..........",
        "...........XX...........",
        "........................",
        "........................",
        "........................",
        "........................",
        "........................",
        "........................",
        "........................",
    )

    @classmethod
    def _chunk(cls, tag, data):
        c = struct.pack("!I", len(data)) + tag + data
        return c + struct.pack("!I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    @classmethod
    def _png(cls, w, h, raw):
        sig = b"\x89PNG\r\n\x1a\n"
        ihdr = struct.pack("!IIBBBBB", w, h, 8, 6, 0, 0, 0)  # 8bit RGBA
        return sig + cls._chunk(b"IHDR", ihdr) + cls._chunk(b"IDAT", zlib.compress(raw, 9)) + cls._chunk(b"IEND", b"")

    @classmethod
    def render(cls, size):
        N = 24
        rad = int(size * 0.22)
        r2o = rad * rad
        r2i = (rad - 1.5) ** 2 if rad > 2 else r2o
        # 图案画在中央 inner 区域（四周留 margin，不贴边）；margin 外一律底色
        m = int(size * 0.10)
        inner = size - 2 * m
        scanlines = []
        for y in range(size):
            ty = (y - m) * N / inner
            line = cls.PATTERN[int(ty)] if 0 <= ty < N else None  # None=图案区外
            row = bytearray()
            for x in range(size):
                ch = "."
                if line is not None:
                    tx = (x - m) * N / inner
                    if 0 <= tx < N:
                        ch = line[int(tx)]  # 越界当 '.'，绝不钳到边缘列
                r, g, b, a = cls.ACCENT if ch == "X" else cls.BG
                dx = min(x, size - 1 - x)
                dy = min(y, size - 1 - y)
                if dx < rad and dy < rad:  # 四角区域：圆角裁切 + 弧线抗锯齿
                    cdx, cdy = rad - dx, rad - dy
                    d2 = cdx * cdx + cdy * cdy
                    if d2 >= r2o:
                        a = 0
                    elif r2i < r2o and d2 > r2i:
                        a = int(255 * (r2o - d2) / (r2o - r2i))
                row += bytes((r, g, b, a))
            scanlines.append(b"\x00" + bytes(row))
        raw = b"".join(scanlines)
        return cls._png(size, size, raw)

    @classmethod
    def write_icons(cls, icon_dir):
        os.makedirs(icon_dir, exist_ok=True)
        written = []
        for size in cls.SIZES:
            path = os.path.join(icon_dir, f"icon-{size}.png")
            if not (os.path.exists(path) and os.path.getsize(path) > 0):
                with open(path, "wb") as f:
                    f.write(cls.render(size))
            written.append(path)
        return written


# ======================================================================
# 3. 配置
# ======================================================================

def load_config():
    if not os.path.exists(CONFIG_PATH):
        save_config(DEFAULT_CONFIG)
        return dict(DEFAULT_CONFIG)
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    except (json.JSONDecodeError, OSError):
        return dict(DEFAULT_CONFIG)
    merged = dict(DEFAULT_CONFIG)
    merged.update({k: v for k, v in cfg.items() if k in DEFAULT_CONFIG})
    return merged


def save_config(cfg):
    tmp = CONFIG_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, CONFIG_PATH)


def _is_second_instance_cmd(cmd, port=3082):
    """受管第二实例判据：标记串 + 端口 + 无 boot-cache，三条全中才算。
    validate_engine_cmd（start 闸门，固定 3082 首选）与 api_stop（登记命令，
    动态端口时代传 pidfile 记账的实际端口）共用。"""
    cmd = (cmd or "").strip()
    return bool(
        re.search(rf"--port[ =]{port}\b", cmd)
        and "aiyayi-launcher/second-instance" in cmd
        and "boot-cache" not in cmd
    )


def _cmdline_is_second_instance_now(cmd_now, expected_port=None):
    """进程现 cmdline 的第二实例特征（api_stop 用）。

    sh 启动后被 exec 替换，标记串 aiyayi-launcher/second-instance 只留在
    pidfile 登记命令里、不在现 cmdline；改用 进程特征 判定：bin.js + 无
    boot-cache + 无 3080 + 端口=期望端口（动态端口时代 pidfile 记账的实际
    端口；未给则退回 3082 首选值）。3080 官方引擎（boot-cache + port 3080）
    必然不满足，pid 重用误杀被挡住。"""
    c = cmd_now or ""
    port_pat = expected_port or 3082
    return bool(
        re.search(rf"--port[ =]{port_pat}\b", c)
        and "@deepseek-ai/dsh/lib/bin.js" in c
        and "boot-cache" not in c
        and not re.search(r"--port[ =]3080\b", c)
    )


def validate_engine_cmd(cmd):
    """红线闸门：命令模板里不许出现受保护端口/受保护进程标识。"""
    cmd = (cmd or "").strip()
    if not cmd:
        return {"ok": True, "error": None, "warning": "engine_cmd 为空"}
    # 白名单放行（2026-11-28，README 预留改法）：受管第二实例，判据三条全中——
    # ① 显式绑定 --port 3082 ② 含标记串 aiyayi-launcher/second-instance
    # ③ 不含 boot-cache（第二实例不与 3080 共享 boot-cache 导入）。
    # 三个条件之外命中受保护标识/端口仍一律拒绝。
    if _is_second_instance_cmd(cmd):
        return {"ok": True, "error": None, "warning": "3082 第二实例白名单放行"}
    for tok in PROC_BANNED_TOKENS:
        if tok in cmd:
            return {"ok": False, "error": f"engine_cmd 命中受保护进程标识 '{tok}'，拒绝（红线）"}
    nums = [int(x) for tup in re.findall(r"--port[ =]?(\d+)|-p[ =](\d+)|\b(\d{4,5})\b", cmd) for x in tup if x]
    for p in nums:
        if p in PROTECTED_PORTS:
            return {"ok": False, "error": f"engine_cmd 里出现受保护端口 {p}（{PROTECTED_PORTS_DESC}），拒绝（红线）"}
    return {"ok": True, "error": None}


def build_env(cfg):
    """白名单环境变量 + 最小兜底，给子进程一个干净环境。"""
    env = {}
    for key in cfg.get("env_whitelist", DEFAULT_CONFIG["env_whitelist"]):
        val = os.environ.get(key)
        if val is not None:
            env[key] = val
    env.setdefault("PATH", os.environ.get("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"))
    env.setdefault("HOME", os.environ.get("HOME", "/root"))
    env.setdefault("LANG", "C.UTF-8")
    # config["env"] 显式覆盖（2026-11-28 加）：给第二实例注入 DSH_HOME=/root/.dsh2、
    # NODE_OPTIONS（含 proot-dns --import，与 3080 同款 DNS 修正但堆上限降到 512）。
    # config 值优先生效；值必须覆盖白名单键，不引入白名单之外的新键。
    for key, val in (cfg.get("env") or {}).items():
        if key in env:
            env[key] = str(val)
    return env


# ======================================================================
# 4. /proc 只读探测（全部只读）
# ======================================================================

def cmd_trunc(s, n=120):
    s = (s or "").replace("\n", " ").strip()
    return s if len(s) <= n else s[: n - 1] + "…"


def proc_cmdline(pid):
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            raw = f.read()
        return raw.replace(b"\x00", b" ").decode("utf-8", errors="replace").strip()
    except OSError:
        return ""


def read_proc_pids():
    pids = {}
    try:
        names = os.listdir("/proc")
    except OSError:
        return pids
    for name in names:
        if not name.isdigit():
            continue
        cmd = proc_cmdline(int(name))
        if cmd:
            pids[int(name)] = cmd
    return pids


def pid_alive(pid):
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            return bool(f.read().strip(b"\x00"))
    except OSError:
        return False


def process_started_ts(pid):
    """从 /proc/pid/stat 估算进程启动时刻（epoch 秒），用于运行时长。"""
    try:
        with open(f"/proc/{pid}/stat", "rb") as f:
            data = f.read()
        rp = data.rfind(b")")
        rest = data[rp + 2:].split()
        starttime_ticks = float(rest[19])          # 第 22 字段 starttime
        hz = os.sysconf("SC_CLK_TCK") or 100
        with open("/proc/uptime", "r") as f:
            uptime_now = float(f.read().split()[0])
        return time.time() - uptime_now + starttime_ticks / hz
    except Exception:
        return None


def format_uptime(started_ts):
    if not started_ts:
        return None
    secs = max(0, int(time.time() - started_ts))
    d, rem = divmod(secs, 86400)
    h, rem = divmod(rem, 3600)
    m, s = divmod(rem, 60)
    if d:
        return f"{d}天{h}小时{m}分"
    if h:
        return f"{h}小时{m}分{s}秒"
    if m:
        return f"{m}分{s}秒"
    return f"{s}秒"


def list_node_processes():
    """node 进程概览（只读）。命中受保护标识的标 protected:true，仅供展示。"""
    out = []
    for pid, cmd in sorted(read_proc_pids().items()):
        argv0 = cmd.split(" ")[0]
        base = argv0.rsplit("/", 1)[-1]
        if base.startswith("node"):
            out.append({
                "pid": pid,
                "cmd": cmd_trunc(cmd, 140),
                "age": format_uptime(process_started_ts(pid)),
                "protected": any(tok in cmd for tok in PROC_BANNED_TOKENS),
            })
    return out


def engine_watch_info(cfg):
    """官方引擎（3080）只读监控：只报告 pid/在线状态，绝不操作。

    2026-11-28 修正：原实现从 dsh_url（3082）解析端口，导致 ①官方引擎被标成
    "端口 3082" ②自家第二实例可能被误标为"官方引擎"。现固定监控 3080，
    并跳过带第二实例标记的进程与 pidfile 里登记的受管 pid。"""
    port = 3080
    managed_pid = (read_pidfile() or {}).get("pid")
    for pid, cmd in read_proc_pids().items():
        if pid == managed_pid or "aiyayi-launcher/second-instance" in cmd:
            continue  # 自家受管第二实例，不是官方引擎
        if any(tok in cmd for tok in PROC_BANNED_TOKENS) or re.search(rf"--port[ =]{port}\b", cmd):
            return {
                "state": "watch", "port": port, "pid": pid,
                "cmd": cmd_trunc(cmd, 160),
                "age": format_uptime(process_started_ts(pid)),
                "message": f"DSH 官方引擎 pid={pid} 在线（端口 {port}）。受保护：本启动器绝不 stop/kill/重启 它。",
            }
    return {"state": "absent", "port": port, "pid": None,
            "message": f"未发现端口 {port} 的引擎进程（可能未启动）。无论如何本启动器都不会操作它。"}


# ======================================================================
# 5. 实例管理（pidfile / start / stop）
# ======================================================================

def read_pidfile():
    try:
        with open(PIDFILE_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return None


def _remove_pidfile():
    try:
        os.remove(PIDFILE_PATH)
    except FileNotFoundError:
        pass


def reap_active():
    for pid, proc in list(ACTIVE_PROCS.items()):
        try:
            if proc.poll() is not None:
                ACTIVE_PROCS.pop(pid, None)
        except Exception:
            ACTIVE_PROCS.pop(pid, None)


def instance_status():
    if SELF_MODE:
        return _self_instance_status()
    cfg = load_config()
    port = cfg.get("instance_port", DEFAULT_CONFIG["instance_port"])
    rec = read_pidfile()
    if not rec:
        return {"running": False, "pid": None, "port": port, "log_file": LOG_FILE,
                "pidfile": PIDFILE_PATH, "pidfile_exists": False,
                "message": "pidfile 不存在：实例未由本启动器登记"}
    pid = rec.get("pid")
    running = isinstance(pid, int) and pid_alive(pid)
    info = {
        "running": running,
        "pid": pid,
        "port": rec.get("port", port),
        "cmd": rec.get("cmd"),
        "started_at": rec.get("started_at"),
        "log_file": LOG_FILE,
        "pidfile": PIDFILE_PATH,
        "pidfile_exists": True,
    }
    if running:
        info["uptime"] = format_uptime(rec.get("started_ts"))
        info["cmdline_now"] = cmd_trunc(read_proc_pids().get(pid, ""), 200)
    else:
        info["uptime"] = None
        info["message"] = "pidfile 里登记的进程已不在运行（可能已退出或被外部终止）"
    return info


def _tcp_alive(port, timeout=0.8):
    """TCP connect 判活（proot 下不用 ss；self 口径主力/兜底双保险用）。"""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect(("127.0.0.1", int(port)))
        return True
    except OSError:
        return False
    finally:
        try:
            s.close()
        except OSError:
            pass


def _self_instance_status():
    """vc38 ①：自家口径 instance_status——3090 活性 = runtime.pid 判 + TCP connect 兜底
    双保险（规格拍板）。pidfile 由 APP EngineManager 拉起链写（rootfs 内），面板只读不写。"""
    pid = None
    try:
        pid = int(open(SELF_RUNTIME_PID).read().strip())
    except Exception:
        pid = None
    tcp_ok = _tcp_alive(SELF_ENGINE_PORT)
    if isinstance(pid, int) and not pid_alive(pid):
        pid = None  # pidfile 死账
    running = bool(tcp_ok) or isinstance(pid, int)
    info = {"running": running, "pid": pid, "port": SELF_ENGINE_PORT,
            "self_mode": True, "pidfile": SELF_RUNTIME_PID, "pidfile_exists": os.path.isfile(SELF_RUNTIME_PID)}
    if running:
        info["message"] = "自家环境引擎 3090 在线" + ("" if tcp_ok else "（TCP 未应答，仅 pidfile 记账）")
        if isinstance(pid, int):
            try:
                import time as _t
                st = os.stat(SELF_RUNTIME_PID)
                info["started_at"] = _t.strftime("%Y-%m-%d %H:%M:%S", _t.localtime(st.st_mtime))
                info["uptime"] = format_uptime(st.st_mtime)
            except Exception:
                pass
    else:
        info["uptime"] = None
        info["message"] = "自家环境未拉起（runtime.pid 无活账 + 3090 无监听）——在 APP 迁移页点「拉起环境」"
    # vc41 ③【挂账·本轮不修】：3090 挂起案——TCP LISTEN 在（宿主 netstat 见 3090/3091 监听+CLOSE_WAIT
    # 积压）但 HTTP 零应答（recv timeout，宿主侧 curl 同 000），形态=node event loop 冻死/
    # accept 积压不消费。本轮不修，复现后取证（jstack 不可用→node 场景用 kill -USR1/
    # clinic 或 engine 内核诊断）。台账已记。
    return info


PANEL_PORT_FILE = LAUNCHER_DIR + "/panel-port.json"


def panel_port_actual():
    """面板实际端口：panel-port.json 记账优先（随机回退时写入），无则 3081 首选。"""
    try:
        with open(PANEL_PORT_FILE, "r", encoding="utf-8") as f:
            return int(json.load(f).get("port"))
    except Exception:
        return None


def _port_free(port):
    """端口占用探测：TCP bind 试探（proot 网络栈共享，bind 失败=被占）。
    vc35 修正：SO_REUSEADDR 与 ThreadingHTTPServer 真实 bind 同口径——旧值 0 时
    被杀监听的 TIME_WAIT 残留会让探针误报"被占"，面板冤走随机端口（实测复现
    多次）；Linux 下 SO_REUSEADDR 只放行 TIME_WAIT 重绑，活 LISTEN 依旧拦，
    探针不会放过真占用者。"""
    import socket as _s
    s = _s.socket(_s.AF_INET, _s.SOCK_STREAM)
    try:
        s.setsockopt(_s.SOL_SOCKET, _s.SO_REUSEADDR, 1)
        s.bind(("127.0.0.1", port))
        return True
    except OSError:
        return False
    finally:
        s.close()


def _pick_instance_port(preferred):
    """首选端口可用就用它；被占则 bind(0) 让系统分配随机端口（再防撞受保护名单）。"""
    if preferred not in PROTECTED_PORTS and _port_free(preferred):
        return preferred, "preferred"
    import socket as _s
    for _ in range(20):
        s = _s.socket(_s.AF_INET, _s.SOCK_STREAM)
        try:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        except OSError:
            port = None
        finally:
            s.close()
        if port and port not in PROTECTED_PORTS and port != preferred and _port_free(port):
            return port, "random"
    return None, "exhausted"


def _self_engine_start():
    """vc45 ①：自家引擎拉起（3091 面板放开的启停权）——dsh shim 同款命令，写 runtime.pid。
    注意：rootfs 内跑（本面板就在 rootfs 内），无需 proot 包装。"""
    cmd = ("echo $$ > /root/.dsh-launch/runtime.pid; "
           "exec /usr/local/bin/dsh web --patch /opt/dsh-app/ai.patch.yml"
           " --host 127.0.0.1 --port 3090 --no-open")
    subprocess.Popen(["/bin/sh", "-c", cmd],
                     cwd="/root/.dsh-launch",
                     stdout=open("/tmp/ay-self-engine.out", "ab"),
                     stderr=subprocess.STDOUT,
                     start_new_session=True)
    for _ in range(40):  # ≤20s 端口探测
        if _tcp_alive(SELF_ENGINE_PORT, 1.0):
            return {"ok": True, "self_mode": True, "port": SELF_ENGINE_PORT,
                    "message": "自家引擎 3090 已拉起（端口就绪；token 由 APP 捕获后经 announce 同步）"}
        time.sleep(0.5)
    return {"ok": False, "self_mode": True,
            "error": "自家引擎拉起后 20s 内 3090 未就绪（详情 /tmp/ay-self-engine.out）"}


def api_start(self=None):
    if SELF_MODE:
        # vc45 ①（李浩拍板 b 方向）：启停权交还 3091——自家面板就是自家环境的管理中枢，
        # 有 runtime.pid 账本+TCP 探活，能力具备；停了之后 APP 侧探活自然感知状态。
        # 更新仍禁（rootfs 资产整包，npm in-place=错误手段）。
        if _tcp_alive(SELF_ENGINE_PORT):
            return {"ok": False, "already_running": True, "self_mode": True,
                    "error": "自家环境引擎 3090 已在运行（无需启动）"}
        return _self_engine_start()
    cfg = load_config()
    with START_LOCK:
        reap_active()
        info = instance_status()
        if info.get("running"):
            return {"ok": False, "error": f"实例已在运行（pid {info.get('pid')}），请先 POST /api/stop", "instance": info}
        preferred = int(cfg.get("instance_port", DEFAULT_CONFIG["instance_port"]))
        if preferred in PROTECTED_PORTS:
            return {"ok": False, "error": f"instance_port={preferred} 是受保护端口（{PROTECTED_PORTS_DESC}），拒绝拉起（红线）"}
        if preferred == cfg.get("panel_port"):
            return {"ok": False, "error": f"instance_port={preferred} 与面板端口冲突，拒绝拉起"}
        # 动态端口：首选被占自动换随机可用端口；实际端口写回 config（instance_port_actual）
        port, how = _pick_instance_port(preferred)
        if not port:
            return {"ok": False, "error": "找不到可用端口（随机探测 20 次均失败）"}
        if how == "random":
            cfg["instance_port_actual"] = port
            save_config(cfg)
        elif "instance_port_actual" in cfg:
            cfg.pop("instance_port_actual")
            save_config(cfg)
        # 命令模板端口动态替换：--port 首选值 → 实际端口
        v = validate_engine_cmd(cfg.get("engine_cmd", ""))
        if not v["ok"]:
            return {"ok": False, "error": v["error"]}
        cmd = (cfg.get("engine_cmd") or "").strip()
        if not cmd:
            return {"ok": False, "error": "engine_cmd 为空：请先在 config.json 或 POST /api/config 配好命令模板（默认占位 sleep 999999）"}
        if port != preferred:
            cmd = cmd.replace(f"--port {preferred}", f"--port {port}").replace(f"--port={preferred}", f"--port={port}")
        try:
            log_fh = open(LOG_FILE, "a", encoding="utf-8", errors="replace")
        except OSError as exc:
            return {"ok": False, "error": f"日志文件打不开: {exc}"}
        try:
            # start_new_session：子进程独立成组，launcher 退出不连带杀实例；
            # 但 /api/stop 仍只按 pidfile 里的 pid 精确打击。
            proc = subprocess.Popen(
                ["/bin/sh", "-c", cmd],
                cwd=LAUNCHER_DIR,
                stdin=subprocess.DEVNULL,
                stdout=log_fh,
                stderr=subprocess.STDOUT,
                start_new_session=True,
                env=build_env(cfg),
            )
        except Exception as exc:
            log_fh.close()
            return {"ok": False, "error": f"拉起失败: {exc.__class__.__name__}: {exc}"}
        stamp = time.strftime("%Y-%m-%d %H:%M:%S")
        try:
            log_fh.write(f"\n[launcher {stamp}] ===== 拉起受管实例 pid={proc.pid} port={port} cmd={cmd_trunc(cmd, 120)} =====\n")
            log_fh.flush()
        except OSError:
            pass
        log_fh.close()
        rec = {"pid": proc.pid, "started_at": stamp, "started_ts": time.time(), "cmd": cmd, "port": port}
        with open(PIDFILE_PATH, "w", encoding="utf-8") as f:
            json.dump(rec, f, ensure_ascii=False, indent=2)
        ACTIVE_PROCS[proc.pid] = proc
        time.sleep(0.2)
        return {"ok": True, "pid": proc.pid, "port": port, "cmd": cmd,
                "alive_after_start": pid_alive(proc.pid),
                "log_file": LOG_FILE, "pidfile": PIDFILE_PATH,
                "note": "实例已独立成组并登记 pidfile；/api/stop 只会停这个 pid。"}


def proc_pgrp(pid):
    """读 /proc/pid/stat 的 pgrp 字段（组长=pid 表示自成进程组）。读不到返回 None。"""
    try:
        with open(f"/proc/{pid}/stat", "rb") as f:
            data = f.read()
        rp = data.rfind(b")")
        rest = data[rp + 2:].split()
        return int(rest[2])  # state, ppid, pgrp
    except Exception:
        return None


def pgrp_members(pgid):
    """列出某进程组内所有存活成员（只读 /proc；僵尸无 cmdline 自然被排除）。"""
    return [p for p in read_proc_pids() if proc_pgrp(p) == pgid]


def api_stop(self=None):
    if SELF_MODE:
        # vc45 ①：启停权交还——按 runtime.pid 账本停自家引擎（SIGTERM 整组→等 3s→SIGKILL）。
        # 红线复检：cmdline 必须是 3090 引擎特征（bin.js+port 3090），否则拒绝（绝不误杀）。
        pid = None
        try:
            pid = int(open(SELF_RUNTIME_PID).read().strip())
        except Exception:
            pid = None
        if not pid or pid <= 1 or pid == os.getpid():
            if _tcp_alive(SELF_ENGINE_PORT):
                return {"ok": False, "self_mode": True,
                        "error": "3090 在监听但 runtime.pid 无有效账——请经 APP 侧停止（EngineManager 链）"}
            return {"ok": True, "self_mode": True, "message": "自家引擎未运行（账与端口一致）"}
        cmd_now = proc_cmdline(pid) or ""
        ok_cmd = ("@deepseek-ai/dsh/lib/bin.js" in cmd_now
                  and re.search(r"--port[ =]3090\b", cmd_now))
        if not ok_cmd:
            return {"ok": False, "self_mode": True,
                    "error": f"runtime.pid 记的 pid {pid} 不是 3090 引擎特征（{cmd_trunc(cmd_now, 80)}），拒绝停止（红线）"}
        pgid = proc_pgrp(pid)
        try:
            if pgid == pid:
                os.killpg(pgid, signal.SIGTERM)
            else:
                os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        deadline = time.time() + 3.0
        while time.time() < deadline and pid_alive(pid):
            time.sleep(0.15)
        if pid_alive(pid):
            try:
                if pgid == pid:
                    os.killpg(pgid, signal.SIGKILL)
                else:
                    os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            os.remove(SELF_RUNTIME_PID)
        except OSError:
            pass
        return {"ok": True, "self_mode": True, "pid": pid,
                "message": "自家引擎已停止（runtime.pid 已清；APP 侧探活自然感知）。"
                           "注意：停止将同时关闭管理页（3091 与引擎同一环境），重新拉起请打开 APP。"}
    with START_LOCK:
        rec = read_pidfile()
        if not rec:
            return {"ok": False, "error": "pidfile 不存在：没有本启动器登记的实例可停（绝不碰未登记进程）"}
        try:
            pid = int(rec.get("pid"))
        except (TypeError, ValueError):
            return {"ok": False, "error": f"pidfile 内容异常: {rec!r}"}
        if pid <= 1 or pid == os.getpid():
            return {"ok": False, "error": f"pid {pid} 非法，拒绝停止"}
        cmd_now = proc_cmdline(pid) or str(rec.get("cmd", ""))
        hit = [t for t in PROC_BANNED_TOKENS if t in cmd_now]
        # 白名单出口（2026-11-28）：pidfile 登记命令满足第二实例全判据、且现 cmdline
        # 满足第二实例进程特征（exec 替换 sh 后标记串消失，见 _cmdline_is_second_instance_now）
        # 时允许整组停止；3080 官方引擎两条都过不了，永不误杀。
        if hit and not (_cmdline_is_second_instance_now(cmd_now, rec.get("port"))
                        and _is_second_instance_cmd(str(rec.get("cmd", "")), rec.get("port"))):
            return {"ok": False, "pid": pid,
                    "error": f"pid {pid} 命令行命中受保护标识 {hit}，拒绝停止（红线）",
                    "cmdline": cmd_trunc(cmd_now, 160)}
        if not pid_alive(pid):
            _remove_pidfile()
            return {"ok": True, "pid": pid, "was_running": False, "message": "登记的进程已不存在，pidfile 已清理"}
        # 打击范围：受管实例 start_new_session 自成进程组，组员全是它的后代（如 sh 的子 sleep），
        # 整组打击才能不留孤儿。组长身份校验失败则退化为只打单个 pid。
        pgid = proc_pgrp(pid)
        group_kill = pgid == pid
        term_sent = True
        try:
            if group_kill:
                os.killpg(pgid, signal.SIGTERM)
            else:
                os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            term_sent = False
        deadline = time.time() + 3.0
        while time.time() < deadline and pid_alive(pid):
            time.sleep(0.15)
        sigkill = False
        if pid_alive(pid):
            try:
                if group_kill:
                    os.killpg(pgid, signal.SIGKILL)
                else:
                    os.kill(pid, signal.SIGKILL)
                sigkill = True
            except ProcessLookupError:
                pass
        proc = ACTIVE_PROCS.pop(pid, None)
        if proc is not None:
            try:
                proc.wait(timeout=1)  # 收尸，防僵尸
            except Exception:
                pass
        time.sleep(0.3)
        # 兜底清点：该进程组还有活口就补一刀 SIGKILL（仍只限本实例自己的组）
        leftovers = []
        if group_kill:
            leftovers = pgrp_members(pgid)
            for extra in leftovers:
                try:
                    os.kill(extra, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            if leftovers:
                time.sleep(0.3)
                leftovers = pgrp_members(pgid)
        still_alive = pid_alive(pid) or bool(leftovers)
        if still_alive:
            return {"ok": False, "pid": pid, "leftovers": leftovers,
                    "error": "停止后仍有存活进程（罕见，可能为僵尸态，请人工检查）"}
        _remove_pidfile()
        return {"ok": True, "pid": pid, "sigterm": term_sent, "sigkill": sigkill,
                "group_kill": group_kill, "cleaned_extras": len(leftovers) if group_kill else 0,
                "cmd": cmd_trunc(cmd_now, 120), "message": "实例已停止（含子进程整组清理），pidfile 已清理"}


# ======================================================================
# 6. API handlers
# ======================================================================

class ApiError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def api_status():
    reap_active()
    cfg = load_config()
    return {
        "ok": True,
        "launcher": {
            "version": LAUNCHER_VERSION,
            "panel_port": cfg.get("panel_port", DEFAULT_CONFIG["panel_port"]),
            "dir": LAUNCHER_DIR,
            "pidfile": PIDFILE_PATH,
            "log_file": LOG_FILE,
            "python": PYTHON_BIN,
            "launcher_pid": os.getpid(),
        },
        "instance": instance_status(),
        "engine_watch": engine_watch_info(cfg),
        "node_processes": list_node_processes(),
        "protected_ports": sorted(PROTECTED_PORTS),
        "protected_ports_desc": PROTECTED_PORTS_DESC,
        "note": "启动器只管理自己按配置拉起的实例；受保护端口只读监控、绝不操作。",
    }


def api_logs(query):
    try:
        n = int(parse_qs(query).get("n", ["100"])[0])
    except (TypeError, ValueError):
        n = 100
    n = max(1, min(n, 1000))
    if not os.path.exists(LOG_FILE):
        return {"ok": True, "lines": [], "returned": 0, "total_lines": 0, "n": n,
                "log_file": LOG_FILE, "message": "日志文件不存在（实例可能从未启动过）"}
    try:
        size = os.path.getsize(LOG_FILE)
        with open(LOG_FILE, "rb") as f:
            if size > 262144:
                f.seek(-262144, os.SEEK_END)
            data = f.read()
        lines = data.decode("utf-8", errors="replace").splitlines()
        tail = lines[-n:]
        return {"ok": True, "lines": tail, "returned": len(tail), "total_lines": len(lines),
                "n": n, "log_file": LOG_FILE}
    except OSError as exc:
        return {"ok": False, "error": f"读日志失败: {exc}", "log_file": LOG_FILE}


ENGINE_CMD_EXAMPLES = [
    "sleep 999999                          # 占位：验证启动/停止链路",
    "tail -f /root/workspace/aiyayi-launcher/logs/instance.log   # 占位：产出日志的测试命令",
    "# 真实第二引擎示例（端口改 3082，别用 3080！见 README）：",
    "/opt/node/bin/node --import=/opt/dsh-go/boot-cache.mjs /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js web --host 127.0.0.1 --port 3082 --no-open",
    "# ↑ 注意：示例里含 dsh/lib/bin.js 标识，POST /api/config 存没问题，但 POST /api/start 会被红线闸门拒绝——这是故意的。",
]


def api_boot_log():
    """v0.5.7：APP 拉起链事件流（BootLogFeed 双写）。v0.5.16 双源读：
    Download/DSH-Go/boot-log.jsonl 优先；scoped storage 拒写时 APK 改道
    app-specific external（/storage/emulated/0/Android/data/com.aiyayi.launcher/files/
    boot-log.jsonl，proot 同样可读）——两处都试，谁有读谁。"""
    candidates = [
        "/sdcard/Download/DSH-Go/boot-log.jsonl",
        "/storage/emulated/0/Android/data/com.aiyayi.launcher/files/boot-log.jsonl",
    ]
    events = []
    used = None
    for path in candidates:
        try:
            with open(path, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        events.append(json.loads(line))
                    except Exception:
                        events.append({"ts": "?", "level": "RAW", "text": line[:120]})
            used = path
            break
        except OSError:
            continue
    if used is None:
        return {"ok": False, "error": "boot-log.jsonl 两处都读不到（Download + app-specific）",
                "events": []}
    return {"ok": True, "count": len(events), "source": used, "events": events[-200:]}


# ======================================================================
# 5.4 「进入 DSH」动态地址（vc35 修复批：v0.5.7 commit cde189b 误删 def 行，
#     函数体成了 api_boot_log 后面的不可达死代码，路由 404→500 已实测）。
#     函数体从 git 759a7d6 原样回归。
# ======================================================================

# vc40 ①：runtime-url 账本改为 proot 内本地文件（APP 自报家门 POST /api/runtime_announce
# 写入；/sdcard 与 external 双落点权限根坐实已废，两头堵死不留死代码）。
RUNTIME_URL_LEDGER = LAUNCHER_DIR + "/runtime-url.json"
_RUNTIME_MEM = {"data": None}   # 内存缓存（账本文件读失败的降级源）


def api_runtime_announce(body):
    """vc40 ①：APP EngineManager 拉起成功后自报家门（port/token）。
    写 proot 内本地账本 + 内存缓存。零落日志（token 值不进任何日志）。"""
    if not isinstance(body, dict):
        raise ApiError("请求体必须是 JSON 对象")
    port = int(body.get("port") or 3090)
    token = str(body.get("token") or "")
    if port != 3090:
        raise ApiError("port 必须是 3090（自家引擎口）")
    doc = {"port": port, "token": token, "running": bool(token),
           "url": "http://127.0.0.1:%d/?token=%s" % (port, token) if token
                  else "http://127.0.0.1:%d/" % port,
           "announced_at": time.strftime("%Y-%m-%d %H:%M:%S")}
    _RUNTIME_MEM["data"] = doc
    try:
        tmp = RUNTIME_URL_LEDGER + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False)
        os.replace(tmp, RUNTIME_URL_LEDGER)  # 原子换入
    except OSError:
        pass  # 内存缓存已兜底
    return {"ok": True, "message": "runtime-url 已登记", "running": doc["running"]}


def _mig_runtime_url():
    """读自家环境实时地址（vc40 ①）：账本文件→内存缓存→None。
    alive=TCP connect 3090 实测（账本可能过期：token 换代/引擎死时 APP 会重报）。"""
    d = None
    try:
        with open(RUNTIME_URL_LEDGER, "r", encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        d = _RUNTIME_MEM.get("data")
    if d is None:
        return None
    port = int(d.get("port") or 3090)
    d = dict(d)
    d["alive"] = _tcp_alive(port, 1.2)  # vc40：统一走 _tcp_alive（可测/可复用）
    return d


def api_instance_url(target=None):
    """「进入 DSH」/「绑定 Remote 账号」/「朗读」用的动态地址：从实例日志解析最新 token 拼 URL。

    vc37 终局口径（李浩拍板）：「我们的实例」=迁移后的自家环境（3090，/root/.dsh-launch）。
    默认分支（无 target）= 3090 优先：读 APP external dir / runtime-url.json（APP
    EngineManager 持有 token 后落盘的权威源；3090 token 不落任何 proot 可读日志，
    前置验证双日志源皆死——instance.log 无 3090 行、boot-log.jsonl 不在盘上且 v0.5.8
    脱敏闸门挡明文）。3090 活→返回其实时 token URL（source=runtime-preferred）；
    未拉起/文件缺→回落现行为（3081 受管实例日志解析），响应带 runtime_alive 布尔，
    前端按它显示「先拉起环境」引导。
    target=runtime（v0.5.3 案1 保留）：强制查新环境（3090），不可达如实 ok=false。
    target=managed：强制旧口径（3081 受管实例），降级路径保留。
    无 target 且 3090 活=runtime-preferred；3090 死=managed 口径。

    token 每次实例重启都会变（独立 DSH_HOME 各自生成），静态 dsh_url 裸访问只会撞 401；
    这里实时读 logs/instance.log 尾部 64KB，取最后一条 `dsh web: ...?token=...` 的 token。
    解析不到（实例没跑/日志轮转）时兜底 dsh_url，前端按 fallback 提示。"""
    if target is None:
        # vc37 默认分支：3090 优先（终局口径=「我们的实例」=迁移后自家环境）。
        # runtime-url.json（APP EngineManager 落盘的权威 token 源）活着→runtime-preferred；
        # 否则回落 managed 口径并带 runtime_alive=false（前端引导「先拉起环境」）。
        rt = _mig_runtime_url()
        if rt and rt.get("alive") and rt.get("running") and rt.get("token"):
            return {"ok": True, "url": rt["url"], "token": rt["token"],
                    "source": "runtime-preferred", "runtime_alive": True,
                    "port": rt.get("port", 3090)}
        if rt is None and _tcp_alive(3090, 1.2):
            # vc40 ①：账本空+引擎端口活=3091 重启后账本丢失（等 APP 重报/用户重拉）
            return {"ok": False, "runtime_alive": "unknown", "port": 3090,
                    "error": "自家引擎 3090 在运行但面板没有它的地址账本（3091 可能刚重启）"
                             "——等 APP 重报，或在 APP 重新拉起一次"}
        if SELF_MODE:
            # vc42 ②（李浩拍板：APP 全面切断 308x 兜底）：自家面板 runtime 不可用=如实报，
            # 绝不静默回落 3081 受管实例（旧世界入口不进 APP 可达面）
            return {"ok": False, "runtime_alive": False, "port": 3090, "self_mode": True,
                    "error": "自家环境未拉起（3090 无监听）——在 APP 点「拉起环境」后再进 DSH"}
        base_res = _api_instance_url_managed()
        if isinstance(base_res, dict):
            base_res["runtime_alive"] = False
        return base_res

    if target == "runtime":
        # 新环境实例：APP 自家 rootfs 的 DSH_HOME（/root/.dsh-launch）独立于本面板管的实例；
        # 面板侧从 APK 转写的实例日志（logs/instance.log 由 launcher-patch 兼容路径写）取最新
        # token。判据=日志里出现 3090 端口的 dsh web 行（新环境专用端口）。
        try:
            with open(LOG_FILE, "rb") as f:
                f.seek(0, os.SEEK_END)
                size = f.tell()
                f.seek(max(0, size - 65536))
                tail = f.read().decode("utf-8", errors="replace")
        except OSError as exc:
            return {"ok": False, "target": "runtime",
                    "error": f"新环境未拉起（读不到实例日志：{exc}）"}
        toks = []
        for u in re.findall(r"dsh web:\s*(\S+)", tail):
            if ":3090/" not in u and ":3090?" not in u:
                continue
            m = re.search(r"[?&]token=([A-Za-z0-9_.\-]+)", u)
            if m:
                toks.append(m.group(1))
        if toks:
            return {"ok": True, "target": "runtime",
                    "url": f"http://127.0.0.1:3090/?token={toks[-1]}", "token": toks[-1],
                    "source": "runtime-log"}
        return {"ok": False, "target": "runtime",
                "error": "新环境未拉起或日志无 3090 token 行（先在 APP 里点「拉起环境」）"}

    return _api_instance_url_managed()  # target=managed：旧口径强制路径


def _api_instance_url_managed():
    """旧口径（vc37 降级路径保留，仅 3081 宿主面板可用）：3081 受管实例日志解析。
    vc42 ②：self 模式（3091）下拒绝——自家面板不服务旧世界。"""
    if SELF_MODE:
        return {"ok": False, "self_mode": True, "runtime_alive": False,
                "error": "自家面板不提供旧受管实例地址（旧世界入口请在 Chrome 开 3081）"}
    cfg = load_config()
    # base 用实例实际端口（pidfile 记账优先）——动态端口切换后 instance_url 必须跟过去
    rec = read_pidfile()
    if rec and rec.get("port"):
        base = "http://127.0.0.1:%d" % int(rec["port"])
    else:
        base = str(cfg.get("dsh_url", DEFAULT_CONFIG["dsh_url"])).rstrip("/")
    try:
        with open(LOG_FILE, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - 65536))
            tail = f.read().decode("utf-8", errors="replace")
    except OSError as exc:
        return {"ok": True, "url": base, "token": None,
                "source": "fallback", "message": f"日志读不到（{exc}），退回 dsh_url"}
    toks = []
    for u in re.findall(r"dsh web:\s*(\S+)", tail):
        m = re.search(r"[?&]token=([A-Za-z0-9_.\-]+)", u)
        if m:
            toks.append(m.group(1))
    if toks:
        return {"ok": True, "url": f"{base}/?token={toks[-1]}", "token": toks[-1], "source": "log"}
    return {"ok": True, "url": base, "token": None,
            "source": "fallback", "message": "日志里没解析到 token，退回 dsh_url"}


# ======================================================================
# 5.4.5 B 批迁移 API（vc35）：实例枚举 + 打包触发。
#       零读取凭证值（只 stat + sha256 前 16 位指纹）；源侧只读；幂等。
#       mig_pack.py 是既定打包器（tools/ 下，A 批 fixture 同源），本面板只薄封装。
# ======================================================================

MIG_PACK_SCRIPT = "/root/workspace/aiyayi-launcher/tools/mig_pack.py"
MIG_STAGING_DIR = "/root/workspace/aiyayi-launcher/tools/mig_staging"
MIG_PACK_TIMEOUT_S = 300          # 双 mtime 采样 2.3s×N + 打包，历史包 2-5s 量级，给足余量
MIG_STATE = {"phase": "idle", "step": "", "error": None, "package": None,
             "package_bytes": None, "package_sha256": None, "manifest": None,
             "started_ts": None, "finished_ts": None}
_MIG_LOCK = threading.Lock()

def _mig_du_bytes(path):
    """目录字节量（os.walk，统计文件实量；探测级精度即可）。"""
    total = 0
    for dp, _dn, fn in os.walk(path):
        for f in fn:
            try:
                total += os.lstat(os.path.join(dp, f)).st_size
            except OSError:
                pass
    return total


def _mig_fingerprint16(path):
    """sha256 前 16 位指纹（凭证等敏感文件只给指纹不给内容，供实例比对）。"""
    import hashlib
    try:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            while True:
                b = f.read(1 << 20)
                if not b:
                    break
                h.update(b)
        return h.hexdigest()[:16]
    except OSError:
        return None


def _mig_probe_home(home, home_kind, env_map=None):
    """单实例探测：家底估算 + 端口归属。返回 dict（敏感值零返回，凭证只给指纹）。"""
    info = {"home": home, "home_kind": home_kind, "exists": os.path.isdir(home),
            "bytes": 0, "plugins": 0, "plugin_names": [], "config_files": 0,
            "profiles": [], "credentials_fingerprint": None, "engine_ports": []}
    if not info["exists"]:
        return info
    for top in sorted(os.listdir(home)):
        if top.startswith("."):
            continue
        p = os.path.join(home, top)
        try:
            if os.path.isdir(p):
                info["bytes"] += _mig_du_bytes(p)
            elif os.path.isfile(p):
                info["bytes"] += os.lstat(p).st_size
        except OSError:
            pass
    prof_root = os.path.join(home, "profiles")
    if os.path.isdir(prof_root):
        info["profiles"] = sorted(os.listdir(prof_root))
        web = os.path.join(prof_root, "web")
        pkg = os.path.join(web, "package.json")
        try:
            with open(pkg, "r", encoding="utf-8") as f:
                deps = (json.load(f).get("dependencies") or {})
            info["plugins"] = len(deps)
            info["plugin_names"] = sorted(deps.keys())
        except Exception:
            pass
        for prof in info["profiles"]:
            for f in ("cordis.yml", "cordis.patch.yml", "package.json",
                      "pnpm-workspace.yaml", "pnpm-lock.yaml"):
                if os.path.isfile(os.path.join(prof_root, prof, f)):
                    info["config_files"] += 1
    cred = os.path.join(home, ".credentials.yaml")
    if os.path.isfile(cred):
        info["credentials_fingerprint"] = _mig_fingerprint16(cred)
    # 端口归属（vc36）：env_map 由 _mig_engine_port_map() 提供（DSH_HOME→port 精确映射）；
    # 归属不到的实例 engine_ports 留空 =「未运行」，全局活端口单列 ports_running。
    if env_map:
        hp = env_map.get(home)
        if hp:
            info["engine_ports"] = [hp]
    return info


def _mig_engine_port_map():
    """扫 /proc 引擎 cmdline 的 --port + environ 的 DSH_HOME → {home: port} 精确归属
    （proot root 可读 /proc/<pid>/environ；vc35 全局端口误归属 .dsh2 3080 的修正）。"""
    env_map = {}
    try:
        for pid in os.listdir("/proc"):
            if not pid.isdigit():
                continue
            try:
                with open("/proc/%s/cmdline" % pid, "rb") as f:
                    argv = f.read().decode("utf-8", "replace").split("\0")
            except OSError:
                continue
            port = None
            for i, a in enumerate(argv):
                if a == "--port" and i + 1 < len(argv):
                    port = argv[i + 1]
            if port is None or not any(a.endswith("/dsh/lib/bin.js") for a in argv):
                continue
            try:
                with open("/proc/%s/environ" % pid, "rb") as f:
                    env = f.read().decode("utf-8", "replace").split("\0")
                for kv in env:
                    if kv.startswith("DSH_HOME="):
                        env_map[kv[len("DSH_HOME="):].strip()] = port
                        break
            except OSError:
                pass
    except OSError:
        pass
    return env_map


def _mig_detect_instances():
    """枚举 proot 内可见的 DSH 实例（/root/.dsh* 目录 + 引擎 cmdline 扫描 + 活跃端口）。"""
    homes = []
    for name in sorted(os.listdir("/root")):
        if name.startswith(".dsh"):
            p = os.path.join("/root", name)
            if os.path.isdir(p):
                if SELF_MODE and p == SELF_HOME:
                    continue  # vc44 ②：自家环境不是可迁移实例（迁移=老世界→新世界单程票）
                homes.append(p)
    # 引擎进程 cmdline 扫描（bin.js 标识 + --port 参数；纯元数据）
    ports = set()
    try:
        for pid in os.listdir("/proc"):
            if not pid.isdigit():
                continue
            try:
                with open("/proc/%s/cmdline" % pid, "rb") as f:
                    argv = f.read().decode("utf-8", "replace").split("\0")
            except OSError:
                continue
            if any(a.endswith("/dsh/lib/bin.js") for a in argv):
                for i, a in enumerate(argv):
                    if a == "--port" and i + 1 < len(argv):
                        ports.add(argv[i + 1])
    except OSError:
        pass
    env_map = _mig_engine_port_map()
    instances = []
    for h in homes:
        inst = _mig_probe_home(h, "dsh-home", env_map)
        inst["role"] = "primary-guess" if inst["home"].endswith("/.dsh") else "secondary-guess"
        instances.append(inst)
    return {"ok": True, "instances": instances, "engine_ports_running": sorted(ports),
            "ports_running": sorted(set(env_map.values())),
            "note": "engine_ports=按 DSH_HOME environ 精确归属；未运行实例为空列表；默认选中=APP 侧按 bytes 估（内容最多者）"}


def _mig_state_snapshot():
    return dict(MIG_STATE)


def api_migrate_instances():
    """GET /api/migrate/instances：实例清单+体积/插件数/配置数估算字段。凭证值零返回。"""
    try:
        return _mig_detect_instances()
    except Exception as exc:
        return {"ok": False, "error": f"实例枚举失败: {exc.__class__.__name__}: {exc}",
                "instances": []}


def _mig_worker():
    """后台打包线程：调 mig_pack.py pack（自带稳定性采样/钉版/自检/push）。"""
    try:
        MIG_STATE.update({"phase": "running", "step": "mig_pack pack 启动",
                          "error": None, "started_ts": time.strftime("%Y-%m-%d %H:%M:%S")})
        os.makedirs(MIG_STAGING_DIR, exist_ok=True)
        args = [sys.executable, MIG_PACK_SCRIPT, "pack", "--staging", MIG_STAGING_DIR]
        proc = subprocess.run(args, capture_output=True, text=True,
                              timeout=MIG_PACK_TIMEOUT_S)
        out = proc.stdout or ""
        try:
            summary = json.loads(out)
        except ValueError:
            raise RuntimeError("mig_pack 输出非 JSON: %s…" % out[:200])
        MIG_STATE.update({
            "phase": "done" if summary.get("ok") else "error",
            # mig_pack 的 self_verify 报告无 "ok" 键（字段=archive_sha256_match/
            # member_count_ok/sha_mismatches/pin_failures/extra_members/error），逐字段判
            "step": "打包完成（自检%s，push=%s）" % (
                "过" if (not (summary.get("self_verify") or {}).get("error")
                         and (summary.get("self_verify") or {}).get("archive_sha256_match")
                         and (summary.get("self_verify") or {}).get("member_count_ok")
                         and not (summary.get("self_verify") or {}).get("sha_mismatches")
                         and not (summary.get("self_verify") or {}).get("pin_failures")
                         and not (summary.get("self_verify") or {}).get("extra_members"))
                else "未过",
                summary.get("delivery", {}).get("pushed", False)),
            "package": summary.get("package"),
            "package_bytes": summary.get("package_bytes"),
            "package_sha256": summary.get("package_sha256"),
            "manifest": summary.get("manifest"),
            "error": None if summary.get("ok") else json.dumps(
                {"self_verify": summary.get("self_verify"),
                 "unstable": summary.get("unstable"),
                 "missing": summary.get("missing")}, ensure_ascii=False)[:400],
            "finished_ts": time.strftime("%Y-%m-%d %H:%M:%S"),
        })
    except Exception as exc:
        MIG_STATE.update({"phase": "error", "step": "打包失败",
                          "error": f"{exc.__class__.__name__}: {exc}"[:400],
                          "finished_ts": time.strftime("%Y-%m-%d %H:%M:%S")})


def _mig_fresh_package(max_age_s=300):
    """vc36：staging 内 <max_age_s 的最新包对（tar.gz+同名 manifest 齐备且自检过）。
    有则 run 直接复用（防手滑连点产生同 sha 包堆积），无则 None。"""
    try:
        best = None
        for fn in os.listdir(MIG_STAGING_DIR):
            if not (fn.startswith("aiyayi-mig-pack-") and fn.endswith(".tar.gz")):
                continue
            p = os.path.join(MIG_STAGING_DIR, fn)
            age = time.time() - os.path.getmtime(p)
            if age > max_age_s:
                continue
            base = p[:-7]
            if not os.path.isfile(base + ".manifest.json"):
                continue
            if best is None or os.path.getmtime(p) > os.path.getmtime(best):
                best = p
        if best is None:
            return None
        # 只复用 delivery.json 显示 push 过/或自检过的包（没有记录的不复用，宁重打）
        base = best[:-7]
        ok = False
        dj = base + ".delivery.json"
        if os.path.isfile(dj):
            try:
                with open(dj, "r", encoding="utf-8") as f:
                    ok = bool(json.load(f).get("delivery", {}).get("pushed"))
            except Exception:
                ok = False
        return best if ok else None
    except OSError:
        return None


def api_migrate_run(body):
    """POST /api/migrate/run：触发 mig_pack.py pack。幂等：running 中重复请求原样返回；
    同名包已存在时 mig_pack 自动 -rN 换名，绝不覆盖旧包。凭证值零读取零返回。
    name 由 mig_pack 自带时间戳，API 层不接收外部 name（防目录穿越）。
    vc36：5min 内已有推送过的同 sha 新鲜包直接复用（防手滑连点包堆积）。"""
    if not os.path.isfile(MIG_PACK_SCRIPT):
        return {"ok": False, "error": f"打包器不存在: {MIG_PACK_SCRIPT}"}
    fresh = _mig_fresh_package()
    if fresh:
        try:
            with open(fresh[:-7] + ".manifest.json", "r", encoding="utf-8") as f:
                man = json.load(f)
            MIG_STATE.update({"phase": "done", "step": "复用 %d 秒前的新鲜包（未重新打包）"
                              % int(time.time() - os.path.getmtime(fresh)),
                              "error": None,
                              "package": fresh,
                              "package_bytes": os.path.getsize(fresh),
                              "package_sha256": man.get("archive", {}).get("sha256"),
                              "manifest": fresh[:-7] + ".manifest.json",
                              "started_ts": time.strftime("%Y-%m-%d %H:%M:%S"),
                              "finished_ts": time.strftime("%Y-%m-%d %H:%M:%S")})
            return {"ok": True, "reused": True,
                    "message": "5 分钟内已有打包产物，直接复用（未重新打包）",
                    "state": _mig_state_snapshot()}
        except (OSError, ValueError):
            pass  # 读 manifest 失败就老实重打
    with _MIG_LOCK:
        if MIG_STATE.get("phase") == "running":
            return {"ok": False, "busy": True,
                    "error": "打包任务进行中（幂等保护），稍后用 /api/migrate/status 查询",
                    "state": _mig_state_snapshot()}
        MIG_STATE.update({"phase": "running", "step": "排队", "error": None,
                          "package": None, "package_bytes": None,
                          "package_sha256": None, "manifest": None,
                          "started_ts": time.strftime("%Y-%m-%d %H:%M:%S"),
                          "finished_ts": None})
    threading.Thread(target=_mig_worker, daemon=True).start()
    return {"ok": True, "message": "打包任务已启动（后台执行；完成态查 /api/migrate/status）",
            "state": _mig_state_snapshot()}


def api_migrate_status():
    """GET /api/migrate/status：打包状态轮询（包路径/sha256/manifest 路径；凭证值零）。"""
    return {"ok": True, "state": _mig_state_snapshot()}


_MIG_PKG_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")


def _mig_resolve_package(name):
    """包名解析：name 缺省用最近一次打包产物；只允许 staging 目录内 basename，
    防目录穿越。返回绝对路径或抛 ApiError。"""
    if name:
        if not _MIG_PKG_NAME_RE.match(name) or ".." in name or "/" in name:
            raise ApiError("包名不合法（只允许 staging 内 basename）")
        p = os.path.join(MIG_STAGING_DIR, name)
    else:
        p = MIG_STATE.get("package")
        if not p:
            raise ApiError("尚无打包产物（先 POST /api/migrate/run）")
    real = os.path.realpath(p)
    staging_real = os.path.realpath(MIG_STAGING_DIR) + os.sep
    if not real.startswith(staging_real) or not os.path.isfile(real):
        raise ApiError("包不存在或不在 staging 目录内")
    return real


def _send_mig_package(self, qs):
    """GET /api/migrate/package?name=xxx.tar.gz：包/manifest 下载（APP 侧 adb push
    失败时的 HTTP 兜底传输；127.0.0.1:3081 同机网络栈直连）。"""
    name = qs.get("name", [None])[0]
    p = _mig_resolve_package(name)
    size = os.path.getsize(p)
    self.send_response(200)
    self.send_header("Content-Type",
                     "application/gzip" if p.endswith(".tar.gz")
                     else "application/json; charset=utf-8")
    self.send_header("Content-Length", str(size))
    self.send_header("X-Package-Name", os.path.basename(p))
    self.end_headers()
    with open(p, "rb") as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                break
            try:
                self.wfile.write(chunk)
            except (BrokenPipeError, ConnectionResetError):
                return


# ======================================================================
# 5.5 插件健康（dsh-aiyayi 检查/更新；只碰 /root/.dsh2/profiles/）
# ======================================================================

# vc38 ③：插件卡目标 self 化——自家 /root/.dsh-launch/profiles/web；3081 保持 .dsh2 旧账
PLUGIN_PROFILE_DIR = (SELF_HOME + "/profiles/web") if SELF_MODE else "/root/.dsh2/profiles/web"
PLUGIN_PKG_DIR = PLUGIN_PROFILE_DIR + "/node_modules/dsh-aiyayi"
PLUGIN_STATE = {"phase": "idle", "step": "", "error": None,
                "local": None, "latest": None, "updated_to": None, "ts": None}
_PLUGIN_LOCK = threading.Lock()


def _plugin_local_version():
    try:
        with open(PLUGIN_PKG_DIR + "/package.json", "r", encoding="utf-8") as f:
            return json.load(f).get("version")
    except Exception:
        return None


def _ver_ok(v):
    # x.y.z[.w] 可带预发布后缀（-rc.1 / -beta.2 等）；仅限 [0-9A-Za-z.-]，
    # 壳元字符（空格/分号/$ 等）全拒——pnpm/npm 均为列表参数调用，双保险。
    return bool(isinstance(v, str) and re.fullmatch(r"\d+(\.\d+){1,3}(-[0-9A-Za-z.\-]+)?", v))


def _plugin_set(**kw):
    PLUGIN_STATE.update(kw)
    PLUGIN_STATE["ts"] = time.strftime("%Y-%m-%d %H:%M:%S")


def _plugin_worker(target):
    """后台线程：停实例 → pnpm add 定版 → 重启 → 验证；失败回滚 package.json。"""
    profile = PLUGIN_PROFILE_DIR
    pj = profile + "/package.json"
    lock = profile + "/pnpm-lock.yaml"
    bdir = LAUNCHER_DIR + "/backup-plugin-" + time.strftime("%Y%m%d_%H%M%S")
    try:
        os.makedirs(bdir, exist_ok=True)
        for src in (pj, lock):
            if os.path.exists(src):
                subprocess.run(["cp", "-p", src, bdir + "/"], check=True)
        _plugin_set(phase="running", step="备份 package.json/lock 完成")
        # 1. 停实例（教训：改 profile/凭据必须停引擎，防内存态回写）
        if SELF_MODE:
            # vc38 ③自家口径：3090 活时才需要停（信号发不出也无妨——pnpm 改的是盘上文件，
            # 引擎内存态回写风险由「重启生效」链兜：装完引导 APP 重拉）；死实例跳过停。
            if _tcp_alive(SELF_ENGINE_PORT):
                _plugin_set(step="检测到自家引擎 3090 在跑（盘上装新版本，装完请经 APP 重启生效）")
            else:
                _plugin_set(step="自家引擎未运行（跳过停止，直接装）")
        else:
            _plugin_set(step="停止 3082 实例")
            with START_LOCK:
                stop_res = api_stop()
            if not stop_res.get("ok") and "pidfile 不存在" not in str(stop_res.get("error", "")):
                raise RuntimeError("停实例失败: " + str(stop_res.get("error")))
        # 2. pnpm add 定版（v10 ignored-builds 坑：exit 1 但可能已装好；重跑幂等确认）
        _plugin_set(step="pnpm add dsh-aiyayi@" + target)
        r1 = subprocess.run(["pnpm", "add", "dsh-aiyayi@" + target, "--registry",
                             "https://registry.npmmirror.com"],
                            cwd=profile, capture_output=True, text=True, timeout=300)
        v_after = _plugin_local_version()
        if v_after != target:
            r2 = subprocess.run(["pnpm", "add", "dsh-aiyayi@" + target, "--registry",
                                 "https://registry.npmmirror.com"],
                                cwd=profile, capture_output=True, text=True, timeout=300)
            v_after = _plugin_local_version()
            if v_after != target:
                raise RuntimeError("pnpm add 未达目标版本 %s（实测 %s）: %s"
                                   % (target, v_after, (r1.stderr or r1.stdout)[-300:]))
        _plugin_set(step="安装完成 " + target)
        # 3. 重启实例
        if SELF_MODE:
            # vc38 ③：3091 无权 start 引擎（①同款边界）——装完引导 APP 侧重拉
            _plugin_set(step="安装完成；请在 APP 侧「拉起环境/重启引擎」使新版本生效",
                        updated_to=target, local=target, error=None)
            return
        _plugin_set(step="重启 3082 实例")
        with START_LOCK:
            start_res = api_start()
        if not start_res.get("ok"):
            raise RuntimeError("重启实例失败: " + str(start_res.get("error")))
        time.sleep(8)
        # 4. 终验
        v_final = _plugin_local_version()
        if v_final != target:
            raise RuntimeError("重启后版本异常: " + str(v_final))
        _plugin_set(phase="done", step="已是最新 " + target,
                    updated_to=target, local=v_final, error=None)
    except Exception as exc:
        _plugin_set(phase="error", error=str(exc)[:300],
                    step="已回滚 package.json/lock（如需恢复实例请手动启动）")
        try:
            for f in os.listdir(bdir):
                subprocess.run(["cp", "-p", os.path.join(bdir, f), profile + "/"], check=True)
        except Exception:
            pass


def api_plugin_status():
    s = dict(PLUGIN_STATE)
    s["local_now"] = _plugin_local_version()
    return {"ok": True, "plugin": s}


def api_plugin_check():
    local = _plugin_local_version()
    try:
        r = subprocess.run(["npm", "view", "dsh-aiyayi", "version",
                            "--registry=https://registry.npmmirror.com"],
                           capture_output=True, text=True, timeout=30)
        latest = (r.stdout or "").strip()
    except Exception as exc:
        latest = ""
        err = str(exc)
    if not _ver_ok(latest):
        return {"ok": False, "error": "npm view 失败/返回异常: " + (latest[:80] or "空"),
                "local": local}
    with _PLUGIN_LOCK:
        PLUGIN_STATE.update({"local": local, "latest": latest,
                             "phase": "idle", "step": "已检查", "error": None})
    return {"ok": True, "local": local, "latest": latest,
            "up_to_date": local == latest}


def api_plugin_update(body):
    target = str((body or {}).get("version", "")).strip()
    if not _ver_ok(target):
        raise ApiError("version 必须是 x.y.z 形式（仅数字与点）")
    if PLUGIN_STATE.get("phase") == "running":
        return {"ok": False, "error": "更新任务进行中，请勿重复启动"}
    if _plugin_local_version() == target and PLUGIN_STATE.get("phase") != "idle":
        pass
    _plugin_set(phase="running", step="启动", error=None, updated_to=None)
    threading.Thread(target=_plugin_worker, args=(target,), daemon=True).start()
    return {"ok": True, "message": "更新任务已启动（后台执行，前端轮询 /api/plugin/status）",
            "target": target}


ENGINE_DIR = "/opt/dsh" if SELF_MODE else "/opt/dsh2-engine"  # vc40 ②：self=APP rootfs 内引擎包（/usr/local/bin/dsh shim 的实包路径，与 DSH-Go 模板同款）
ENGINE_STATE = {"phase": "idle", "step": "", "error": None,
                "local": None, "latest": None, "updated_to": None, "compat": None, "ts": None}


def _engine_local_version():
    try:
        with open(ENGINE_DIR + "/node_modules/@deepseek-ai/dsh/package.json", "r", encoding="utf-8") as f:
            return json.load(f).get("version")
    except Exception:
        return None


def _engine_compat_preflight():
    """升级前兼容性预检：patch 文件存在性 + 引擎包内 patches 相关文件。"""
    checks = []
    for f in ("/etc/dsh-app/dsh-web.patch.yml", "/opt/dsh-app/speech.patch.yml",
              "/opt/dsh-app/auth/auth.patch.yml", "/opt/dsh-app/search.patch.yml",
              "/opt/dsh-app/phone/phone.patch.yml", "/opt/dsh-go/direct/proot-dns.mjs"):
        checks.append({"item": f, "ok": os.path.exists(f)})
    return checks


def _engine_set(**kw):
    ENGINE_STATE.update(kw)
    ENGINE_STATE["ts"] = time.strftime("%Y-%m-%d %H:%M:%S")


def _engine_worker(target):
    """后台线程：备份 dsh2 → 停实例 → npm 定版 → 重启 → 验证；失败回滚包目录版本。"""
    bdir = LAUNCHER_DIR + "/backup-engine-" + time.strftime("%Y%m%d_%H%M%S")
    pkg_json = ENGINE_DIR + "/package.json"
    pkg_lock = ENGINE_DIR + "/package-lock.json"
    try:
        os.makedirs(bdir, exist_ok=True)
        for src in (pkg_json, pkg_lock):
            if os.path.exists(src):
                subprocess.run(["cp", "-p", src, bdir + "/"], check=True)
        _engine_set(phase="running", step="备份 engine package.json/lock")
        _engine_set(step="停止 3082 实例")
        # 不持 START_LOCK：api_stop/api_start 内部各自拿锁；worker 线程单飞，
        # 再包一层外锁会非重入自锁死（首跑实测卡死在停实例步）。
        stop_res = api_stop()
        if not stop_res.get("ok") and "pidfile 不存在" not in str(stop_res.get("error", "")):
            raise RuntimeError("停实例失败: " + str(stop_res.get("error")))
        _engine_set(step="npm install @deepseek-ai/dsh@" + target)
        r1 = subprocess.run(["npm", "install", "@deepseek-ai/dsh@" + target,
                             "--registry=https://registry.npmmirror.com"],
                            cwd=ENGINE_DIR, capture_output=True, text=True, timeout=600)
        v_after = _engine_local_version()
        if v_after != target:
            r2 = subprocess.run(["npm", "install", "@deepseek-ai/dsh@" + target,
                                 "--registry=https://registry.npmmirror.com"],
                                cwd=ENGINE_DIR, capture_output=True, text=True, timeout=600)
            v_after = _engine_local_version()
            if v_after != target:
                raise RuntimeError("npm install 未达目标版本 %s（实测 %s）: %s"
                                   % (target, v_after, (r1.stderr or r1.stdout)[-300:]))
        _engine_set(step="安装完成 " + target)
        _engine_set(step="重启 3082 实例")
        start_res = api_start()  # 同上，不加外锁防死锁
        time.sleep(10)
        v_final = _engine_local_version()
        if v_final != target:
            raise RuntimeError("重启后版本异常: " + str(v_final))
        _engine_set(phase="done", step="已是最新 " + target, updated_to=target,
                    local=v_final, error=None)
    except Exception as exc:
        _engine_set(phase="error", error=str(exc)[:300], step="已回滚 engine package.json/lock（如需恢复实例请手动启动）")
        try:
            for f in os.listdir(bdir):
                subprocess.run(["cp", "-p", os.path.join(bdir, f), ENGINE_DIR + "/"], check=True)
        except Exception:
            pass


def api_engine_status():
    s = dict(ENGINE_STATE)
    s["local_now"] = _engine_local_version()
    s["compat"] = _engine_compat_preflight()
    # 面板重启后内存态清零：从状态文件恢复上次检查结果（最新版/检查时间）
    try:
        with open(LAUNCHER_DIR + "/engine-check-state.json", "r", encoding="utf-8") as f:
            saved = json.load(f)
        if not s.get("latest") and saved.get("latest"):
            s["latest"] = saved.get("latest")
            s["local"] = saved.get("local")
            s["step"] = "已检查（" + str(saved.get("ts", "")) + "）"
    except Exception:
        pass
    if SELF_MODE:
        s["desc_idle"] = "引擎包在自家 rootfs /opt/dsh；装完请在 APP「拉起环境/重启引擎」生效。"
        s["desc_confirm"] = "把自家引擎包（rootfs /opt/dsh）从 {from} 更新到 {to}？流程：备份→安装→验证；装完请在 APP 重启引擎生效。"
    else:
        s["desc_idle"] = "升级影响 3082 专用隔离目录，不动官方 3080 的 /opt/dsh 共享包。"
        s["desc_confirm"] = "把 3082 专用引擎从 {from} 更新到 {to}？流程：备份→停实例→安装→重启→验证。"
    return {"ok": True, "engine": dict(s, self_mode=SELF_MODE)}


def api_engine_check():
    if SELF_MODE:
        # vc44 ⑥（李浩点破"更新引擎更新的是 308x 的？"）：自家引擎随环境版本走（rootfs
        # 资产整包），面板内 npm in-place 更新=错误动作（且面板无权重启引擎，动作链断头）。
        # 诚实行为优于错误动作：check 直接拒，UI 显示禁用文案。
        return {"ok": False, "self_mode": True, "local": _engine_local_version(),
                "error": "自家引擎随环境版本走，暂不支持面板内更新（rootfs 资产整包，更新=环境换代经 APP）"}
    local = _engine_local_version()
    try:
        r = subprocess.run(["npm", "view", "@deepseek-ai/dsh", "version",
                            "--registry=https://registry.npmmirror.com"],
                           capture_output=True, text=True, timeout=30)
        latest = (r.stdout or "").strip()
    except Exception as exc:
        latest = ""
    if not _ver_ok(latest):
        return {"ok": False, "error": "npm view 失败/返回异常: " + (latest[:80] or "空"), "local": local}
    with _PLUGIN_LOCK:
        ENGINE_STATE.update({"local": local, "latest": latest,
                             "phase": "idle", "step": "已检查", "error": None})
    try:
        with open(LAUNCHER_DIR + "/engine-check-state.json", "w", encoding="utf-8") as f:
            json.dump({"local": local, "latest": latest,
                       "ts": time.strftime("%Y-%m-%d %H:%M:%S")}, f, ensure_ascii=False)
    except Exception:
        pass
    return {"ok": True, "local": local, "latest": latest, "up_to_date": local == latest,
            "compat": _engine_compat_preflight()}


def api_engine_update(body):
    if SELF_MODE:
        return {"ok": False, "self_mode": True,
                "error": "自家引擎随环境版本走，暂不支持面板内更新（rootfs 资产整包，更新=环境换代经 APP）"}
    target = str((body or {}).get("version", "")).strip()
    if not _ver_ok(target):
        raise ApiError("version 必须是 x.y.z 形式（仅数字与点）")
    if ENGINE_STATE.get("phase") == "running":
        return {"ok": False, "error": "更新任务进行中，请勿重复启动"}
    _engine_set(phase="running", step="启动", error=None, updated_to=None)
    threading.Thread(target=_engine_worker, args=(target,), daemon=True).start()
    return {"ok": True, "message": "引擎更新任务已启动（隔离目录 /opt/dsh2-engine，不影响 3080）", "target": target}


def _env_health_impl():
    """vc41 ②：env_health 实际体（原体，抽出来给 8s 总时限线程跑）。
    单线程 HTTPServer 的 handler 严禁无时限外呼（vc40 双进程挂起案教训）。"""
    items = []
    if SELF_MODE:
        # vc38 ②：自家口径——面板 3091/引擎 3090/rootfs 磁盘/node/内存，全从自家环境实测
        # （proc/df），不读 panel-port.json 与宿主 pidfile 共享记账（那是 3081 的账本）。
        try:
            r = subprocess.run(["/opt/node/bin/node", "--version"], capture_output=True, text=True, timeout=10)
            v = (r.stdout or "").strip()
            items.append({"item": "node 版本", "ok": v.startswith("v24") or v.startswith("v25"),
                          "value": v or "无输出"})
        except Exception as exc:
            items.append({"item": "node 版本", "ok": False, "value": str(exc)[:60]})
        try:
            import shutil as _sh
            u = _sh.disk_usage("/")
            free_gb = u.free / 1024**3
            items.append({"item": "rootfs 磁盘", "ok": free_gb > 1,
                          "value": "余 %.1f GB" % free_gb})
        except Exception as exc:
            items.append({"item": "rootfs 磁盘", "ok": False, "value": str(exc)[:60]})
        try:
            info = {}
            for line in open("/proc/meminfo"):
                k, _, v = line.partition(":")
                info[k.strip()] = int(v.strip().split()[0]) * 1024
            avail_mb = info.get("MemAvailable", 0) // 1024**2
            items.append({"item": "内存水位", "ok": avail_mb > 400,
                          "value": "可用 %d MB" % avail_mb})
        except Exception as exc:
            items.append({"item": "内存水位", "ok": False, "value": str(exc)[:60]})
        for label, port in (("自家面板 3091", SELF_PANEL_PORT), ("自家引擎 3090", SELF_ENGINE_PORT)):
            ok = _tcp_alive(port, 1.0)
            items.append({"item": "端口 " + label, "ok": ok, "value": "监听中" if ok else "无监听"})
        items.append({"item": "引擎 pidfile", "ok": os.path.isfile(SELF_RUNTIME_PID),
                      "value": SELF_RUNTIME_PID + ("（在）" if os.path.isfile(SELF_RUNTIME_PID) else "（无）")})
        return {"ok": True, "items": items, "all_ok": all(i["ok"] for i in items),
                "self_mode": True,
                "note": "自家环境口径（3091/3090/.dsh-launch）；宿主 3081 账本不掺和"}
    items = []
    # 1. node 版本（引擎要求 node>=24.9）
    try:
        r = subprocess.run(["/opt/node/bin/node", "--version"], capture_output=True, text=True, timeout=10)
        v = (r.stdout or "").strip()
        m = re.match(r"v(\d+)\.(\d+)", v)
        ok = bool(m) and (int(m.group(1)) > 24 or (int(m.group(1)) == 24 and int(m.group(2)) >= 9))
        items.append({"item": "node 版本", "ok": ok, "value": v + "（要求 ≥24.9）"})
    except Exception as exc:
        items.append({"item": "node 版本", "ok": False, "value": str(exc)[:60]})
    # 2. 磁盘余量（/ 与 /sdcard）
    import shutil as _sh
    for label, path in (("/（引擎与 HOME）", "/"), ("/sdcard（记忆库）", "/sdcard")):
        try:
            u = _sh.disk_usage(path)
            free_gb = u.free / 1024**3
            items.append({"item": "磁盘" + label, "ok": free_gb > 2, "value": "余 %.1f GB" % free_gb})
        except Exception as exc:
            items.append({"item": "磁盘" + label, "ok": False, "value": str(exc)[:60]})
    # 3. 内存水位
    try:
        info = {}
        for line in open("/proc/meminfo"):
            k, _, v = line.partition(":")
            info[k.strip()] = int(v.strip().split()[0]) * 1024
        avail_mb = info.get("MemAvailable", 0) // 1024**2
        swt, swf = info.get("SwapTotal", 0), info.get("SwapFree", 0)
        swap_used_pct = (swt - swf) * 100 // swt if swt else 0
        items.append({"item": "内存水位", "ok": avail_mb > 400, "value": "可用 %d MB · swap %d%%" % (avail_mb, swap_used_pct)})
    except Exception as exc:
        items.append({"item": "内存水位", "ok": False, "value": str(exc)[:60]})
    # 4. 关键端口存活（TCP connect 试探，proot 下不用 ss）
    import socket as _s
    # 实例端口动态化：读 pidfile 记账的实际端口（与 instance_url 同源），无则用首选值
    inst_port = (read_pidfile() or {}).get("port") or load_config().get("instance_port", DEFAULT_CONFIG["instance_port"])
    panel_port = panel_port_actual() or 3081
    for label, port in (("面板 %d" % panel_port, panel_port), ("实例 %s" % inst_port, int(inst_port))):
        try:
            with _s.create_connection(("127.0.0.1", int(port)), timeout=3):
                items.append({"item": "端口 " + label, "ok": True, "value": "监听中"})
        except Exception:
            items.append({"item": "端口 " + label, "ok": False, "value": "无监听"})
    # 5. TTS 桥探活（vc39：curl→urllib——APP rootfs 无 curl 二进制实锤，subprocess 必
    #    FileNotFoundError；宿主 52123 实际活，纯探活姿势错。urllib 标准库零依赖。）
    try:
        import urllib.request as _ur
        try:
            with _ur.urlopen("http://127.0.0.1:52123/health", timeout=3) as _resp:  # vc41：3s 时限
                code = str(_resp.status)
        except _ur.HTTPError as _he:   # 非 2xx 也算"有应答"，HTTPError 带状态码
            code = str(_he.code)
        items.append({"item": "TTS 桥 52123", "ok": code == "200", "value": "HTTP " + (code or "无响应")})
    except Exception as exc:
        items.append({"item": "TTS 桥 52123", "ok": False, "value": str(exc)[:60]})
    return {"ok": True, "items": items,
            "all_ok": all(i["ok"] for i in items),
            "checked_at": time.strftime("%Y-%m-%d %H:%M:%S")}



def api_env_health():
    """vc41 ②：总时限壳——8s 内必返回；超时项标「探测超时」不全卡死。"""
    import threading as _th
    box = {}
    def _run():
        try:
            box["res"] = _env_health_impl()
        except Exception as exc:
            box["res"] = {"ok": False, "items": [{"item": "环境检查", "ok": False,
                          "value": f"检查线程异常: {exc.__class__.__name__}"}], "all_ok": False}
    t = _th.Thread(target=_run, daemon=True)
    t.start()
    t.join(timeout=8.0)
    if t.is_alive():
        return {"ok": True, "items": [{"item": "环境检查", "ok": False,
                "value": "探测超时（>8s，某项外呼卡死被总时限拦下；不影响面板其他功能）"}],
                "all_ok": False, "timed_out": True}
    return box.get("res") or {"ok": False, "items": [], "all_ok": False}
def api_config_get():
    cfg = load_config()
    return {"ok": True, "config": cfg, "config_path": CONFIG_PATH,
            "protected_ports": sorted(PROTECTED_PORTS),
            "protected_ports_desc": PROTECTED_PORTS_DESC,
            "engine_cmd_examples": ENGINE_CMD_EXAMPLES}


def api_config_post(body):
    if not isinstance(body, dict) or not body:
        raise ApiError('请求体应为 JSON 对象，例如 {"engine_cmd": "sleep 999999"}')
    cur = load_config()
    updates = {}
    if "engine_cmd" in body:
        cmd = str(body["engine_cmd"])
        v = validate_engine_cmd(cmd)
        if not v["ok"]:
            raise ApiError(v["error"])
        updates["engine_cmd"] = cmd
    if "instance_port" in body:
        try:
            p = int(body["instance_port"])
        except (TypeError, ValueError):
            raise ApiError("instance_port 必须是整数")
        if not (1024 <= p <= 65535):
            raise ApiError("instance_port 需在 1024-65535")
        if p in PROTECTED_PORTS:
            raise ApiError(f"instance_port={p} 是受保护端口（{PROTECTED_PORTS_DESC}），拒绝")
        if p == cur.get("panel_port"):
            raise ApiError("instance_port 不能与面板端口相同")
        updates["instance_port"] = p
    if "env_whitelist" in body:
        wl = body["env_whitelist"]
        if not isinstance(wl, list) or not all(isinstance(x, str) for x in wl):
            raise ApiError("env_whitelist 必须是字符串数组")
        updates["env_whitelist"] = sorted(set(wl))
    if "dsh_url" in body:
        updates["dsh_url"] = str(body["dsh_url"])
    if "panel_port" in body:
        try:
            p = int(body["panel_port"])
        except (TypeError, ValueError):
            raise ApiError("panel_port 必须是整数")
        if p != cur.get("panel_port"):
            raise ApiError("panel_port 在启动器启动时绑定，运行期修改无效；请编辑 config.json 后重启启动器")
    if "auto_relaunch" in body:  # vc44 ④：APP 自动拉起开关（默认关；3091 设置区写）
        updates["auto_relaunch"] = bool(body["auto_relaunch"])
    if "exec_enabled" in body:
        if body["exec_enabled"] is True:
            raise ApiError("exec_enabled 不接受 true：/api/exec 是预留门，如确要开启请手动编辑 config.json 并自担风险")
        updates["exec_enabled"] = False
    if "remote_hosts" in body:
        hosts = body["remote_hosts"]
        if not isinstance(hosts, list):
            raise ApiError("remote_hosts 必须是数组")
        cleaned = []
        for h in hosts:
            if not isinstance(h, dict):
                raise ApiError("remote_hosts 每项应为对象 {name, url, added_at}")
            name = str(h.get("name", "")).strip()
            url = str(h.get("url", "")).strip()
            if not name or not url:
                raise ApiError("remote_hosts 每项都需非空 name 与 url")
            if not re.match(r"^https?://", url) or "token=" not in url:
                raise ApiError(f"主机「{name}」的 url 需为含 token= 的完整地址（如 http://IP:端口/?token=…）")
            if any(c["url"] == url for c in cleaned):
                continue  # 同 URL 去重
            item = {"name": name[:40], "url": url}
            if h.get("added_at"):
                item["added_at"] = str(h.get("added_at"))
            cleaned.append(item)
        updates["remote_hosts"] = cleaned
    if not updates:
        raise ApiError("没有可更新的字段（允许：engine_cmd / instance_port / env_whitelist / dsh_url / exec_enabled=false / auto_relaunch / remote_hosts）")
    cur.update(updates)
    save_config(cur)
    return {"ok": True, "updated": updates, "config": cur,
            "note": "配置已写回 config.json；engine_cmd 变更对已在跑的实例无效，下次 start 生效。"}


def api_exec(body):
    """【预留门 · 默认锁死】

    将来用途：把「面板代为执行白名单脚本」挂进来，例如——
      * 一键切换模型渠道 / 一键导出日志包；
      * 受控重启我们自己的辅助服务（TTS 桥等，仍不在受保护名单之列的才允许）；
    免去每次开终端手敲。它和 /api/start 的区别：start 只拉 engine_cmd 模板，
    exec 面向"任意白名单脚本 + 参数"。

    现状：双层闸锁死——
      闸门① config.json exec_enabled:false（API 层直接拒绝）；
      闸门② 即便手动把它改成 true，下面的执行闸门（白名单目录校验 + 命令行扫描）
            也尚未实现，仍然拒绝并提示。两层都过才可能执行——现在不可能。
    改造入口：实现 _exec_gate() 并在 body 里约定 {script, args} 协议后再放行。
    """
    cfg = load_config()
    if cfg.get("exec_enabled") is not True:
        return {"ok": False, "locked": True, "gate": 1,
                "error": "/api/exec 已锁死（config.json: exec_enabled=false），请求未执行。",
                "designed_for": "将来挂白名单脚本：切渠道/导日志包/受控重启自有辅助服务",
                "how_to_enable": "手动编辑 config.json 把 exec_enabled 改为 true（自担风险），且执行闸门实现前仍会被第二层拒绝"}
    # 闸门②：即使 exec_enabled=true，执行闸门未实现前仍然拒绝。
    return {"ok": False, "locked": True, "gate": 2,
            "error": "exec_enabled=true 已写入，但执行闸门（白名单目录+命令行扫描）尚未实现，仍然拒绝执行。",
            "todo": "在 launcher.py 的 api_exec 里实现 _exec_gate() 后再放行"}


# ======================================================================
# 7. 静态资产：面板 HTML / Service Worker / manifest
# ======================================================================

SW_JS = """/* aiyayi-launcher service worker —— 最小 passthrough，不缓存任何内容 */
const SW_VERSION = 'aiyayi-launcher-sw-v1';
self.addEventListener('install', (event) => { self.skipWaiting(); });
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;               // API 的 POST 一律直连
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 跨域不管
  if (url.pathname.startsWith('/api/')) return;    // ★ API 永不缓存
  event.respondWith(fetch(req));                   // 其余 passthrough
});
"""

PAGE_TEMPLATE = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="__THEME_COLOR__">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icons/icon-192.png" type="image/png">
<link rel="apple-touch-icon" href="/icons/icon-192.png">
<title>娅伊面板</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:system-ui,-apple-system,'PingFang SC','Noto Sans SC',sans-serif;background:#0f1218;color:#e8eaed;padding:12px;max-width:560px;margin:0 auto;-webkit-tap-highlight-color:transparent}
header{display:flex;align-items:center;gap:10px;padding:6px 0 14px}
h1{font-size:18px}
.sub{font-size:12px;color:#8a93a5}
.hint{display:flex;align-items:center;justify-content:space-between;gap:8px;background:#15202b;border:1px solid #24384d;color:#9fc3e8;font-size:12px;border-radius:10px;padding:8px 10px;margin-bottom:12px}
.hint button{background:none;border:none;color:#9fc3e8;font-size:16px;line-height:1;padding:2px 4px;cursor:pointer}
.card{background:#171c26;border:1px solid #232b3a;border-radius:14px;padding:14px;margin-bottom:12px}
.card h2{font-size:15px;margin-bottom:10px}
.btn{display:block;width:100%;padding:12px;border-radius:12px;border:none;font-size:15px;font-weight:600;text-align:center;cursor:pointer;margin-bottom:8px;text-decoration:none}
.btn:disabled{opacity:.4}
.btn.disabled{opacity:.4;pointer-events:auto;background:#3a4356;color:#8a93a5}
.btn.dsh{background:#2b6cb0;color:#fff;font-size:16px}
.btn.primary{background:#2f9e6e;color:#fff}
.btn.danger{background:#c0392b;color:#fff}
.btn.ghost{background:#232b3a;color:#cdd6e4;font-weight:500}
.actions{display:flex;gap:8px}
.actions .btn{flex:1;margin-bottom:0}
.status{font-size:15px;font-weight:600;margin-bottom:10px}
.status.ok{color:#4ade80}.status.off{color:#8a93a5}.status.err{color:#f87171}
.kv{margin-top:10px;border-top:1px solid #232b3a;padding-top:8px}
.kv .row{display:flex;justify-content:space-between;gap:10px;font-size:12px;padding:3px 0;color:#8a93a5}
.kv .row b{color:#cdd6e4;font-weight:500;text-align:right;word-break:break-all}
.note{font-size:11px;color:#8a93a5;margin-top:8px}
code{background:#232b3a;border-radius:4px;padding:1px 4px;font-size:11px}
.loghead{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:8px}
.logmeta{font-size:11px;color:#8a93a5}
.log{background:#0c0f14;border:1px solid #232b3a;border-radius:10px;padding:10px;font:11px/1.5 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-all;max-height:260px;overflow-y:auto;margin-bottom:10px;color:#a8b3c7}
.auto{display:flex;align-items:center;gap:6px;font-size:12px;color:#8a93a5}
.api summary{cursor:pointer;font-size:14px;font-weight:600}
.api ul{margin:10px 0 0;padding-left:18px;font-size:12px;color:#a8b3c7;line-height:1.9}
footer{text-align:center;font-size:11px;color:#5b6472;padding:8px 0 20px}
footer .legacy{color:#5b6472;font-size:10px;text-decoration:underline}
#toast{position:fixed;left:50%;bottom:70px;transform:translateX(-50%);background:#2b3546;color:#e8eaed;font-size:13px;border-radius:10px;padding:10px 16px;opacity:0;transition:opacity .25s;pointer-events:none;max-width:80%;text-align:center;z-index:9}
#toast.show{opacity:1}
.rh-input{width:100%;padding:10px 12px;border-radius:10px;border:1px solid #3a4a5f;background:#1a2230;color:#e8eaed;font-size:14px;margin-bottom:8px;box-sizing:border-box;-webkit-appearance:none;appearance:none}
body.view-dsh{max-width:none;padding:8px}
body.view-dsh #viewConsole{display:none}
body.view-console #viewDsh{display:none}
#viewDsh{display:flex;flex-direction:column;height:calc(100vh - 16px)}
.dshbar{display:flex;align-items:center;gap:2px;min-height:36px}
.back{flex:0 0 auto;background:none;border:none;color:#e8eaed;font-size:20px;padding:2px 12px 2px 4px;cursor:pointer;opacity:.85;-webkit-tap-highlight-color:transparent}
.back:active{opacity:1}
.tabbar{flex:1;display:flex;gap:0;overflow-x:auto;align-items:center}
.tab{flex:0 0 auto;padding:7px 11px;background:#1a2230;border:none;color:#cdd6e4;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap;border-radius:0;margin-right:1px}
.tab.active{background:#e8eaed;color:#101623}
.tabwrap{flex:1;display:flex;flex-direction:column}
.tabwrap iframe{flex:1;width:100%;height:auto;min-height:60vh;border:0;border-radius:10px;background:#0d1117;display:none}
.tabwrap iframe.on{display:block}
</style>
</head>
<body class="view-tabs">
<body class="view-console">
<div id="viewDsh" hidden>
  <div class="dshbar">
    <button id="btnBackConsole" class="back" aria-label="回控制台">←</button>
    <div class="tabbar" id="tabBar"></div>
  </div>
  <div class="tabwrap" id="tabWrap"></div>
</div>
<div id="viewConsole">
<header>
  <div class="titles"><h1>娅伊面板</h1><p class="sub">aiyayi-launcher · 我们自己的壳</p></div>
</header>

<div class="hint" id="pwaHint">
  <span>浏览器菜单 → 「添加到主屏幕」，可像 APP 一样打开</span>
  <button id="hintClose" aria-label="关闭提示">×</button>
</div>

<div class="card">
  <a class="btn dsh" id="btnDsh" href="#">进入 DSH →</a>
  <p class="note">进入全屏标签视图：每个标签一台设备的 DSH 界面（同机内嵌、跨机 ↗ 外开；标签随远程主机自动增删）。实例停止时置灰。</p>
</div>

<div class="actions" style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:0 0 12px">
  <a class="btn ghost quick-tile" id="btnRead" href="aiyayi://read" style="border:1px solid #2a3550;background:#141c2c;border-radius:10px;padding:12px 10px;text-align:center">
    <span style="font-size:17px;display:block">🔊 朗读</span>
    <span style="display:block;color:#8a93a6;font-size:11px;margin-top:3px">经引擎页外开 Chrome</span>
  </a>
  <a class="btn ghost quick-tile" id="btnAdb" href="aiyayi://adb" style="border:1px solid #2a3550;background:#141c2c;border-radius:10px;padding:12px 10px;text-align:center">
    <span style="font-size:17px;display:block">🛠 手机调试</span>
    <span style="display:block;color:#8a93a6;font-size:11px;margin-top:3px">配对 / 连接 / 保活</span>
  </a>
__MIG_TILE__
</div>
<p class="note" style="margin:0 0 12px;font-size:11px;color:#666">__TILE_NOTE__</p>

<div class="card">
  <h2>绑定 Remote 账号 <span id="rhCount" style="color:#5b9bd5;font-size:12px;font-weight:500"></span></h2>
  <p class="note">账号绑定与设备列表在 APP 原生层完成（登录后设备列表原生显示；浏览器打开面板时按钮跳官方云控制台 dsh.r2049.cn/app）。</p>
  <div class="actions">
    <a class="btn primary" id="btnBindRemote" href="aiyayi://account">绑定 Remote 账号</a>
    <script>/* vc44 ⑤A：浏览器点绑定→引导回 APP（网页授权无人收割=今天根因，宁引导不白跳） */
    (function(){
      var a=document.getElementById('btnBindRemote');
      if(!a) return;
      a.addEventListener('click', function(ev){
        var ua = navigator.userAgent;
        var isAppWebView = (ua.indexOf('; wv)') >= 0); // Android WebView UA 特征 "; wv)"（避开正则转义）
        if(!isAppWebView){
          ev.preventDefault();
          alert('请在「娅伊面板」APP 内完成账号绑定（浏览器网页授权无法回收令牌）');
        }
      });
    })();</script>
  </div>
  <p class="note" style="margin-top:10px">登录后账号设备自动出现在「进入 DSH」标签条（APP 原生层登录后同步给面板）；LAN 设备自动识别在 v0.5 规划（需设备间 token 分发机制）。</p>
</div>

<div class="card">
  <h2>DeepSeek Harness 引擎实例（端口 <span id="port">…</span>）</h2>
  <div class="status off" id="status">加载中…</div>
  <div class="actions">
    <button id="btnStart" class="btn primary">启动实例</button>
    <button id="btnStop" class="btn danger">停止实例</button>
  </div>
  <div class="kv" id="kv"></div>
  <div class="loghead" style="margin-top:10px"><span class="logmeta">自家环境拉起日志（APP 侧事件流）</span><span class="logmeta" id="bootLogCount"></span></div>
  <div class="log" id="bootLog" style="color:#33ff66;background:#0a0f0a;max-height:180px">（暂无事件——APP 内点「拉起环境」后此处实时围观）</div>
</div>
</div>

<div class="card">
  <h2>DSH引擎检查 <span id="ekVer" style="color:#5b9bd5;font-size:12px;font-weight:500"></span></h2>
  <p class="note">__EK_DESC__</p>
  <div class="kv" id="ekKv"></div>
  <div class="actions">
    <button id="btnEkCheck" class="btn primary">检查更新</button>
    <button id="btnEkUpdate" class="btn ghost" disabled>更新引擎</button>
  </div>
  <p class="note" id="ekNote"></p>
</div>

<div class="card">
  <h2>dsh-aiyayi 检查 <span id="pkVer" style="color:#5b9bd5;font-size:12px;font-weight:500"></span></h2>
  <div class="kv" id="pkKv"></div>
  <div class="actions">
    <button id="btnPkCheck" class="btn primary">检查更新</button>
    <button id="btnPkUpdate" class="btn ghost" disabled>更新插件</button>
  </div>
  <p class="note" id="pkNote">更新流程自动完成：停实例 → pnpm 安装 → 重启 → 验证（失败自动回滚 package.json）。过程约 30-60 秒。</p>
</div>

<div class="card">
  <h2>环境检查 <span id="ehVer" style="color:#5b9bd5;font-size:12px;font-weight:500"></span></h2>
  <div class="kv" id="ehKv"></div>
  <div class="actions">
    <button id="btnEhCheck" class="btn ghost">重新体检</button>
  </div>
  <p class="note">纯只读体检：node 版本 / 磁盘余量 / 内存水位 / 关键端口 / TTS 桥。不装包不更新。</p>
</div>

<details class="card">
  <summary class="loghead"><h2>实例日志</h2><span class="logmeta" id="logMeta"></span></summary>
  <pre id="log" class="log">（尚未加载）</pre>
  <div class="actions">
    <button id="btnRefresh" class="btn ghost">刷新日志</button>
    <label class="auto"><input type="checkbox" id="autoRefresh"> 自动刷新(3s)</label>
  </div>
</details>

<details class="card api">
  <summary>API 文档</summary>
  <ul>
    <li><code>GET /api/status</code> — 实例状态 + node 进程概览（只读）+ 引擎 watchdog__WD_NOTE__</li>
    <li><code>POST /api/start</code> — 按 config.json 的 engine_cmd 拉起受管实例（写 pidfile，日志进 logs/）</li>
    <li><code>POST /api/stop</code> — 只停 pidfile 登记的进程（SIGTERM → 等3s → SIGKILL）</li>
    <li><code>GET /api/logs?n=100</code> — 实例日志尾部（最多 1000 行）</li>
    <li><code>GET /api/instance_url</code> — 「进入 DSH」/「绑定 Remote 账号」用：从实例日志解析最新 token 拼出带 token 的地址</li>
    <li><code>GET /api/migrate/instances</code> — vc35：枚举 proot 内可见 DSH 实例（家底估算/插件数/配置数；凭证只给指纹，值零读取零返回）</li>
    <li><code>POST /api/migrate/run</code> — vc35：触发 B 批迁移打包（mig_pack.py pack，幂等防重；完成态查 /api/migrate/status）</li>
    <li><code>GET /api/migrate/status</code> — vc35：打包状态轮询（包路径/sha256/manifest 路径）</li>
    <li><code>GET/POST /api/config</code> — 读写配置（engine_cmd / instance_port / dsh_url / env_whitelist / remote_hosts）。⚠ remote_hosts.url 含远端 token，GET 会原样带出——面板仅 owner 本机使用，勿把该接口暴露给他人</li>
    <li><code>GET/POST /api/plugin/status·check·update</code> — 插件健康：查版本/查最新/后台更新（仅 dsh-aiyayi，先停实例再装再重启）</li>
    <li><code>POST /api/exec</code> — 预留门，默认锁死（exec_enabled:false）</li>
    <li><code>GET /manifest.webmanifest · /sw.js · /icons/*</code> — PWA 支持</li>
  </ul>
  <p class="note">__REDLINE_NOTE__</p>
</details>

<footer>aiyayi-launcher v__VERSION__ · 127.0.0.1:__PORT__ · __FOOTER_EXTRA__</footer>
</div>
<div id="toast"></div>
<script>
const $ = (id) => document.getElementById(id);
function esc(s){const d=document.createElement('div');d.textContent=String(s??'');return d.innerHTML;}
let instRunning = false;
let instRuntimeAlive = null;   // vc37：自家环境 3090 活性（点「进入 DSH」时现查 instance_url 得来）
function toast(msg){
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._tm);
  toast._tm = setTimeout(() => t.classList.remove('show'), 2200);
}
async function jfetch(url, opts){
  const r = await fetch(url, opts);
  let j; try { j = await r.json(); } catch(e){ throw new Error('HTTP '+r.status); }
  if (!j.ok) throw new Error(j.error || ('HTTP '+r.status));
  return j;
}
async function refresh(){
  try{
    const s = await jfetch('/api/status');
    const inst = s.instance || {};
    const running = inst.running === true;
    $('port').textContent = inst.port ?? '—';
    $('status').textContent = running ? '● 运行中' : '○ 已停止';
    $('status').className = 'status ' + (running ? 'ok' : 'off');
    $('btnStart').disabled = running;
    $('btnStop').disabled = !running;
    instRunning = running;
    // v0.5.7：自家环境拉起日志围观（APK BootLogFeed 的 jsonl 事件流）
    try{
      const bl = await jfetch('/api/boot_log');
      const el = $('bootLog');
      if (bl.ok && bl.events.length){
        el.textContent = bl.events.map(e=>`[${e.ts}] [${e.level}] ${e.text}`).join('\\n');
        $('bootLogCount').textContent = bl.count + ' 条';
        el.scrollTop = el.scrollHeight;
      }
    }catch(e){ /* 无日志文件时静默保持占位 */ }
    const bd = $('btnDsh');
    // vc37：runtime_alive=false（自家环境 3090 未拉起）时按钮文案引导先拉起环境
    const rtAlive = (typeof instRuntimeAlive === 'boolean') ? instRuntimeAlive : null;
    if (rtAlive === false && running) {
      bd.classList.add('disabled'); bd.setAttribute('aria-disabled','true');
      bd.textContent = '自家环境未拉起 · 先在 APP 点「拉起环境」';
    } else if (running) {
      bd.classList.remove('disabled');
      bd.removeAttribute('aria-disabled');
      bd.textContent = '进入 DSH →';
    } else {
      bd.classList.add('disabled');
      bd.setAttribute('aria-disabled', 'true');
      bd.textContent = '实例未运行';
    }
    const selfMode = !!(inst.self_mode);
    const engUp = !!inst.running;   // self 口径：instance_status 已做 TCP 3090 探活兜底
    const w = s.engine_watch || {};
    const rows = [
      ['pid', inst.pid ?? '—'],
      ['运行时长', inst.uptime || '—'],
      ['启动时间', inst.started_at || '—'],
      selfMode
        ? ['引擎探活 · 自家 3090', engUp ? ('在线' + (inst.pid ? ' pid=' + inst.pid : '')) : '无监听（APP 拉起后显示）']
        : ['watchdog · 引擎 ' + (w.port ?? ''), w.state === 'watch' ? ('在线 pid=' + w.pid) : (w.state || '—')],  // vc44：3080 字样数据化（w.port 自带）
    ];
    $('kv').innerHTML = rows.map(([k,v]) =>
      '<div class="row"><span>'+esc(k)+'</span><b>'+esc(v)+'</b></div>').join('');
  }catch(e){
    $('status').textContent = '● 面板异常';
    $('status').className = 'status err';
  }
  await refreshLog();
}
async function refreshLog(){
  try{
    const j = await jfetch('/api/logs?n=100');
    const t = j.lines || [];
    $('log').textContent = t.length ? t.join('\\n') : '（日志为空）';
    $('logMeta').textContent = (j.returned ?? 0) + '/' + (j.total_lines ?? 0) + ' 行';
    $('log').scrollTop = $('log').scrollHeight;
  }catch(e){ $('logMeta').textContent = '加载失败：' + e.message; }
}
async function act(url){
  $('btnStart').disabled = true; $('btnStop').disabled = true;
  try{ await jfetch(url, {method:'POST'}); }catch(e){ alert('操作失败：' + e.message); }
  await refresh();
}
$('btnStart').onclick = () => act('/api/start');
$('btnStop').onclick = () => {
  // vc46 ①：停止前置告知——面板与引擎同一环境，停了管理页也会没（别等停止完才发现）
  if(!confirm('停止实例将同时关闭管理页（同一环境内）。\\n重新拉起请打开「娅伊面板」APP（迁移页「拉起环境」）。确认停止？')) return;
  act('/api/stop');
};
$('btnDsh').onclick = async (e) => {
  e.preventDefault();
  if (!instRunning) { toast('实例未运行：先「启动实例」再打开'); return; }   // 置灰拦截保留
  // vc37：自家环境活性现查（instance_url 默认分支已 3090 优先，runtime_alive 如实带出）
  let url = null, alive = null;
  try{
    const j = await jfetch('/api/instance_url');
    url = j.url; alive = j.runtime_alive;
    if (alive === false) { toast('自家环境未拉起：先在 APP 点「拉起环境」（或等引擎就绪后再进）'); return; }
    instRuntimeAlive = true;
    const loc = TABS.find(t => t.id === 'local');
    if (loc) { loc.url = url; loc.same = isSameMachine(url); }
  }catch(e){ toast('实例地址获取失败：'+e.message); return; }
  navigate('dsh');              // SPA 路由：进 DSH 页（iframe 池常驻不销毁）
  if(TABS.length) tabActivate(TABS.find(t => t.id === 'local') ? 'local' : TABS[0].id);  // 默认激活自家环境标签
};
// ===== SPA 视图路由（/ 控制台 · /dsh 标签页）=====
function showView(v){
  document.body.classList.toggle('view-dsh', v === 'dsh');
  document.body.classList.toggle('view-console', v !== 'dsh');
  $('viewDsh').hidden = v !== 'dsh';
  $('viewConsole').hidden = v === 'dsh';
  window.scrollTo(0, 0);
}
function navigate(v, push){
  showView(v);
  if(push !== false){
    const url = v === 'dsh' ? '/dsh' : '/';
    try{ history.pushState({view: v}, '', url); }catch(e){}
  }
}
$('btnBackConsole').onclick = () => { if(history.state && history.state.view === 'dsh') history.back(); else navigate('console'); };
window.addEventListener('popstate', (e) => showView((e.state && e.state.view) || (location.pathname === '/dsh' ? 'dsh' : 'console')));
// ===== 远程主机（数据源：APP 原生层同步；本批起无手动添加 UI）=====
let remoteHosts = [];
async function rhLoad(){
  try{
    const j = await jfetch('/api/config');
    remoteHosts = Array.isArray(j.config.remote_hosts) ? j.config.remote_hosts : [];
  }catch(e){ remoteHosts = []; }
  tabsInit();   // 清单变化（含 APP 同步）后标签条重建
}
// ===== 标签选项卡 =====
let TABS = [];
const IFRAMES = {};
const isSameMachine = (u) => { try { return new URL(u).hostname === location.hostname; } catch(e){ return false; } };
async function tabsInit(){
  let showOff = false, hosts = [];
  try{
    const j = await jfetch('/api/config');
    hosts = Array.isArray(j.config.remote_hosts) ? j.config.remote_hosts : [];
    showOff = j.config.show_official_tab === true;
  }catch(e){ toast('标签数据读取失败：'+e.message); }
  TABS = [{id:'local', name:'自家环境(3090)', type:'local', url:null, same:true}];
  hosts.forEach(h => TABS.push({id:'remote:'+h.url, name:h.name, type:'remote', url:h.url, same:isSameMachine(h.url)}));
  if(showOff){
    const ou = 'http://127.0.0.1:3080/';
    TABS.push({id:'official', name:'官方实例', type:'official', url:ou, same:isSameMachine(ou)});
  }
  const loc = TABS.find(t => t.id === 'local');
  try{ const j = await jfetch('/api/instance_url'); loc.url = j.url; loc.same = isSameMachine(j.url); }catch(e){}
  tabRender();
  if(!document.querySelector('.tab.active') && TABS.length && !$('viewDsh').hidden) tabActivate(TABS[0].id);
}
function tabRender(){
  const bar = $('tabBar'); bar.innerHTML = '';
  TABS.forEach(t => {
    const b = document.createElement('button');
    b.className = 'tab'; b.dataset.id = t.id;
    b.textContent = t.name + (t.type === 'remote' && !t.same ? ' ↗' : '');
    b.onclick = () => tabActivate(t.id);
    bar.appendChild(b);
  });
  const cnt = $('rhCount');
  if(cnt) cnt.textContent = TABS.length > 1 ? ('已绑定 ' + (TABS.length - 1) + ' 台') : '';
}
async function tabActivate(id){
  const t = TABS.find(x => x.id === id); if(!t) return;
  if(t.type === 'remote' && !t.same){ window.open(t.url, '_blank', 'noopener'); return; }
  if((t.type === 'local' || t.type === 'official') && !t.url){
    try{ if(t.type === 'local'){ const j = await jfetch('/api/instance_url'); t.url = j.url; } }catch(e){ toast('实例地址获取失败：'+e.message); return; }
  }
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.id === id));
  if(!IFRAMES[id]){
    const f = document.createElement('iframe');
    f.src = t.url; f.title = t.name; f.setAttribute('referrerpolicy', 'no-referrer');
    $('tabWrap').appendChild(f); IFRAMES[id] = f;
  }
  Object.entries(IFRAMES).forEach(([k, f]) => f.classList.toggle('on', k === id));
}
rhLoad();
showView(location.pathname === '/dsh' ? 'dsh' : 'console');   // 初始路由：直达 /dsh 时直接进标签页（不推历史）
// ===== 插件健康 =====
let pkTarget = null, pkTimer = null;
function pkRender(s){
  const p = s.plugin || s;
  $('pkVer').textContent = '当前 ' + (p.local_now || '未知') + ' · 最新 ' + (p.latest || '未检查');
  const rows = [['状态', p.step || p.phase]];
  if(p.updated_to) rows.push(['已更新到', p.updated_to]);
  if(p.error) rows.push(['错误', p.error]);
  $('pkKv').innerHTML = rows.map(([k,v]) => '<div class="row"><span>'+esc(k)+'</span><b>'+esc(v)+'</b></div>').join('');
  const running = p.phase === 'running';
  $('btnPkCheck').disabled = running;
  $('btnPkUpdate').disabled = running || !pkTarget || pkTarget === s.local_now;
  $('pkNote').textContent = p.error ? ('失败：' + p.error) : (p.phase === 'running' ? '更新进行中：' + (p.step||'') + '…' : (p.phase === 'done' ? '更新完成 ' + (p.updated_to||'') : '更新流程自动完成：停实例 → pnpm 安装 → 重启 → 验证（失败自动回滚）。过程约 30-60 秒。'));
}
async function pkRefresh(){ try{ pkRender(await jfetch('/api/plugin/status')); }catch(e){} }
async function pkPoll(){  // running 时 1.5s 轮询进度，结束后停轮询
  await pkRefresh();
  try{
    const j = await jfetch('/api/plugin/status');
    if(j.plugin.phase === 'running'){ if(pkTimer) clearTimeout(pkTimer); pkTimer = setTimeout(pkPoll, 1500); }
    else { await refresh(); }
  }catch(e){}
}
$('btnPkCheck').onclick = async () => {
  $('btnPkCheck').disabled = true;
  try{
    const j = await jfetch('/api/plugin/check');
    if(!j.ok){ toast(j.error); pkRender(await jfetch('/api/plugin/status')); return; }
    pkTarget = j.up_to_date ? null : j.latest;   // 已是最新：清目标，更新按钮保持禁用
    toast(j.up_to_date ? ('已是最新 ' + j.local) : ('可更新：' + j.local + ' → ' + j.latest));
    await pkRefresh();
  }catch(e){ toast('检查失败：' + e.message); }
  $('btnPkCheck').disabled = false;
};
$('btnPkUpdate').onclick = async () => {
  if(!pkTarget){ toast('先检查更新'); return; }
  try{
    await jfetch('/api/plugin/update', {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({version: pkTarget})});
    pkPoll();
  }catch(e){ toast('启动更新失败：' + e.message); }
};
pkRefresh();
// ===== 引擎检查 =====
let ekTarget = null, ekTimer = null;
function ekRender(s){
  const p = s.engine || s;
  $('ekVer').textContent = '当前 ' + (p.local_now || '未知') + ' · 最新 ' + (p.latest || '未检查');
  const rows = [['状态', p.step || p.phase]];
  if(p.updated_to) rows.push(['已更新到', p.updated_to]);
  if(p.error) rows.push(['错误', p.error]);
  if(p.compat) p.compat.forEach(c => rows.push([c.ok ? '✓ 预检' : '✗ 预检', c.item]));
  $('ekKv').innerHTML = rows.map(([k,v]) => '<div class="row"><span>'+esc(k)+'</span><b>'+esc(v)+'</b></div>').join('');
  const running = p.phase === 'running';
  $('btnEkCheck').disabled = running;
  $('btnEkUpdate').disabled = running || !p.latest || p.latest === p.local_now;   // 由服务端 latest 驱动，页面刷新不丢
  const ekIdle = p.desc_idle || '';
  $('ekNote').textContent = p.error ? ('失败：' + p.error) : (p.phase === 'running' ? '更新进行中：' + (p.step||'') + '…' : (p.phase === 'done' ? '更新完成 ' + (p.updated_to||'') : ekIdle));
}
async function ekRefresh(){ try{ ekRender(await jfetch('/api/engine/status')); }catch(e){} }
async function ekPoll(){
  await ekRefresh();
  try{
    const j = await jfetch('/api/engine/status');
    if(j.engine.phase === 'running'){ if(ekTimer) clearTimeout(ekTimer); ekTimer = setTimeout(ekPoll, 1500); }
    else { await refresh(); }
  }catch(e){}
}
$('btnEkCheck').onclick = async () => {
  $('btnEkCheck').disabled = true;
  try{
    const j = await jfetch('/api/engine/check');
    if(!j.ok){ toast(j.error); ekRender(await jfetch('/api/engine/status')); return; }
    ekTarget = j.up_to_date ? null : j.latest;
    toast(j.up_to_date ? ('已是最新 ' + j.local) : ('可更新：' + j.local + ' → ' + j.latest));
    await ekRefresh();
  }catch(e){ toast('检查失败：' + e.message); }
  $('btnEkCheck').disabled = false;
};
$('btnEkUpdate').onclick = async () => {
  const p = (await (await fetch('/api/engine/status')).json()).engine;
  if(!p.latest || p.latest === p.local_now){ toast('当前已是最新，无需更新'); return; }
  if(!confirm((p.desc_confirm || '把引擎从 ' + p.local_now + ' 更新到 ' + p.latest + '？').replace('{from}', p.local_now).replace('{to}', p.latest))) return;
  try{
    await jfetch('/api/engine/update', {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({version: p.latest})});
    ekPoll();
  }catch(e){ toast('启动更新失败：' + e.message); }
};
ekRefresh();
// ===== 环境检查 =====
async function ehRefresh(){
  try{
    const j = await jfetch('/api/env/health');
    $('ehVer').textContent = j.all_ok ? '✓ 全部正常' : '✗ 有异常';
    $('ehKv').innerHTML = j.items.map(i => '<div class="row"><span>'+(i.ok?'✓':'✗')+' '+esc(i.item)+'</span><b>'+esc(i.value)+'</b></div>').join('');
  }catch(e){ $('ehVer').textContent = '体检失败'; }
}
$('btnEhCheck').onclick = () => ehRefresh();
ehRefresh();
$('btnRefresh').onclick = () => refreshLog();
$('autoRefresh').onchange = (e) => { refreshLog(); };
setInterval(() => { if ($('autoRefresh').checked) refresh(); }, 3000);
$('hintClose').onclick = () => { $('pwaHint').remove(); try{localStorage.setItem('pwaHintClosed','1');}catch(_){}};
try{ if (localStorage.getItem('pwaHintClosed') === '1') $('pwaHint').remove(); }catch(_){}
if ('serviceWorker' in navigator) { navigator.serviceWorker.register('/sw.js').catch(()=>{}); }
refresh();
</script>
</body>
</html>
"""


# ======================================================================
# 8. HTTP 骨架
# ======================================================================

class LauncherHandler(BaseHTTPRequestHandler):
    server_version = "aiyayi-launcher/" + LAUNCHER_VERSION

    # ---- helpers ----
    def _send_bytes(self, data, ctype, status=200, cache="no-store"):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_json(self, obj, status=200):
        self._send_bytes(json.dumps(obj, ensure_ascii=False, indent=2).encode("utf-8"),
                         "application/json; charset=utf-8", status)

    def _send_html(self, text, status=200):
        self._send_bytes(text.encode("utf-8"), "text/html; charset=utf-8", status)

    def _read_body_json(self):
        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
        except ValueError:
            raise ApiError("Content-Length 非法")
        if length <= 0:
            return {}
        if length > 65536:
            raise ApiError("请求体过大（>64KB）")
        raw = self.rfile.read(length)
        if not raw.strip():
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiError(f"请求体不是合法 JSON: {exc}")

    def _render_page(self):
        cfg = load_config()
        page = PAGE_TEMPLATE
        page = page.replace("__THEME_COLOR__", THEME_COLOR)
        page = page.replace("__VERSION__", LAUNCHER_VERSION)
        page = page.replace("__PORT__", str(cfg.get("panel_port", DEFAULT_CONFIG["panel_port"])))
        if SELF_MODE:
            page = page.replace("__FOOTER_EXTRA__",
                "自家环境面板（管理页）· 引擎 3090 · 停止/拉起引擎请在 APP 侧操作")
            page = page.replace("__EK_DESC__",
                "引擎在自家环境 rootfs 内 /opt/dsh（本面板管理自家环境 3090）。更新流程：备份 → 安装 → 验证；装完请在 APP「拉起环境/重启引擎」生效（面板无权重启引擎）。")
            page = page.replace("__REDLINE_NOTE__",
                "红线：自家面板只描述/管理自家环境（3090 引擎/3091 面板）；宿主 308x 账本不掺和。")
            page = page.replace("__WD_NOTE__", "（自家面板=自家引擎探活 3090）")
            # vc44 ③：迁移卡在自家页面整个隐藏（迁移=老世界→新世界单程票，SELF 世界无迁移需求；
            # 入口只保留在 APP 迁移页）
            page = page.replace("__MIG_TILE__", "")
            page = page.replace("__TILE_NOTE__", "两入口在 APP 内经原生层完成；浏览器打开时无动作。"
                " <a class=\"legacy\" href=\"aiyayi://migrate\">重新迁移（经 APP）</a>")
        else:
            page = page.replace("__FOOTER_EXTRA__",
                '<a id="legacyLink" class="legacy" href="http://127.0.0.1:3080" target="_blank" rel="noopener">官方实例→3080（只读过渡）</a>'
                ' · <a class="legacy" href="http://127.0.0.1:3082" target="_blank" rel="noopener">旧受管实例→3082（寄宿 DSH-Go）</a>'
                ' · <a class="legacy" href="http://127.0.0.1:3091" target="_blank" rel="noopener">自家环境面板→3091</a>')
            page = page.replace("__EK_DESC__",
                "引擎跑在隔离目录 /opt/dsh2-engine（3082 专用）——升级不影响官方 3080（它用 /opt/dsh 共享包）。更新流程：备份 → 停实例 → npm 定版 → 重启 → 验证，失败自动回滚。")
        page = page.replace("__REDLINE_NOTE__",
            "红线：只管理自己拉起的实例；3080（官方引擎）与 52123（TTS 桥）只读监控、绝不操作。")
        page = page.replace("__WD_NOTE__", "")
        page = page.replace("__MIG_TILE__",
            '<a class="btn ghost quick-tile" id="btnMigrate" href="aiyayi://migrate" style="border:1px solid #2a3550;background:#141c2c;border-radius:10px;padding:12px 10px;text-align:center">'
            '<span style="font-size:17px;display:block">📦 迁移</span>'
            '<span style="display:block;color:#8a93a6;font-size:11px;margin-top:3px">老实例配置一键搬家</span>'
            '</a>')
        page = page.replace("__TILE_NOTE__", "三入口在 APP 内经原生层完成；浏览器打开时无动作。")
        return page

    def _serve_icon(self, path):
        name = os.path.basename(path)
        if not re.fullmatch(r"icon-(192|512)\.png", name):
            self._send_json({"ok": False, "error": "not found"}, 404)
            return
        full = os.path.join(ICONS_DIR, name)
        if not os.path.isfile(full):
            PngIcon.write_icons(ICONS_DIR)
        try:
            with open(full, "rb") as f:
                data = f.read()
            self._send_bytes(data, "image/png", 200, cache="public, max-age=86400")
        except OSError:
            self._send_json({"ok": False, "error": "icon missing"}, 404)

    def log_message(self, fmt, *args):  # 静默访问日志（launcher.out 干净些）
        pass

    # ---- routes ----
    def do_GET(self):
        try:
            path = urlparse(self.path).path
            if path == "/":
                self._send_html(self._render_page())
            elif path == "/dsh":
                self._send_html(self._render_page())
            elif path == "/api/status":
                self._send_json(api_status())
            elif path == "/api/logs":
                self._send_json(api_logs(urlparse(self.path).query))
            elif path == "/api/instance_url":
                q = parse_qs(urlparse(self.path).query)
                self._send_json(api_instance_url(target=q.get("target", [None])[0]))
            elif path == "/api/migrate/instances":
                self._send_json(api_migrate_instances())
            elif path == "/api/migrate/status":
                self._send_json(api_migrate_status())
            elif path == "/api/migrate/package":
                _send_mig_package(self, parse_qs(urlparse(self.path).query))
            elif path == "/api/boot_log":
                self._send_json(api_boot_log())
            elif path == "/api/plugin/status":
                self._send_json(api_plugin_status())
            elif path == "/api/plugin/check":
                self._send_json(api_plugin_check())
            elif path == "/api/engine/status":
                self._send_json(api_engine_status())
            elif path == "/api/engine/check":
                self._send_json(api_engine_check())
            elif path == "/api/env/health":
                self._send_json(api_env_health())
            elif path == "/api/config":
                self._send_json(api_config_get())
            elif path == "/manifest.webmanifest":
                self._send_json(self._manifest())
            elif path == "/sw.js":
                self._send_bytes(SW_JS.encode("utf-8"), "application/javascript; charset=utf-8",
                                 200, cache="no-cache")
            elif path.startswith("/icons/"):
                self._serve_icon(path)
            else:
                self._send_json({"ok": False, "error": "not found", "path": path}, 404)
        except ApiError as exc:
            self._send_json({"ok": False, "error": str(exc)}, exc.status)
        except Exception as exc:
            self._send_json({"ok": False, "error": f"internal error: {exc.__class__.__name__}: {exc}"}, 500)

    def do_POST(self):
        try:
            path = urlparse(self.path).path
            if path == "/api/start":
                self._send_json(api_start(self))
            elif path == "/api/stop":
                self._send_json(api_stop(self))
            elif path == "/api/exec":
                self._send_json(api_exec(self._read_body_json()))
            elif path == "/api/runtime_announce":
                self._send_json(api_runtime_announce(self._read_body_json()))
            elif path == "/api/migrate/run":
                self._send_json(api_migrate_run(self._read_body_json()))
            elif path == "/api/config":
                self._send_json(api_config_post(self._read_body_json()))
            elif path == "/api/plugin/update":
                self._send_json(api_plugin_update(self._read_body_json()))
            elif path == "/api/engine/update":
                self._send_json(api_engine_update(self._read_body_json()))
            else:
                self._send_json({"ok": False, "error": "not found", "path": path}, 404)
        except ApiError as exc:
            self._send_json({"ok": False, "error": str(exc)}, exc.status)
        except Exception as exc:
            self._send_json({"ok": False, "error": f"internal error: {exc.__class__.__name__}: {exc}"}, 500)

    def _manifest(self):
        return {
            "name": "娅伊面板",
            "short_name": "娅伊",
            "description": "aiyayi-launcher：我们自己的 DSH 引擎启动器管理面板",
            "lang": "zh-CN",
            "start_url": "/",
            "scope": "/",
            "display": "standalone",
            "orientation": "portrait",
            "background_color": "#0f1218",
            "theme_color": THEME_COLOR,
            "icons": [
                {"src": "/icons/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any"},
                {"src": "/icons/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any maskable"},
            ],
        }


def run():
    os.makedirs(LOGS_DIR, exist_ok=True)
    written = PngIcon.write_icons(ICONS_DIR)
    cfg = load_config()
    preferred = int(cfg.get("panel_port", DEFAULT_CONFIG["panel_port"]))
    if preferred in PROTECTED_PORTS and not (SELF_MODE and preferred == SELF_PANEL_PORT):
        # vc43 ①（3091 自杀案一行修，smoke-vc32 口径）：保护语义=约束 start/stop 动作
        # 不约束自绑——SELF_MODE 下面板绑自家 3091 天经地义（vc41 ④把 3091 并入保护名单
        # 后启动自检撞上它自杀；今天 RAW 取证通道立功死因一行可见）。api_start/api_config
        # 两处保护保留不动：start 撞 3090/3091 依旧拒绝。
        raise SystemExit(f"panel_port={preferred} 是受保护端口（{PROTECTED_PORTS_DESC}），拒绝启动")
    # 面板端口"首选+回退"：首选被占时，先分辨是不是自家旧面板没死（launcher.pid
    # 活着且 cmdline 是本面板 → 提示用户那是自撞，不换端口直接退出）；真是别的
    # 进程占才 bind(0) 随机换口，实际端口写 panel-port.json 给 APK 动态读取。
    panel_port = preferred
    if not _port_free(preferred):
        stale = None
        try:
            spid = int(open(os.path.join(LAUNCHER_DIR, "launcher.pid")).read().strip())
            if spid != os.getpid() and pid_alive(spid):
                c = proc_cmdline(spid) or ""
                if "launcher.py" in c:
                    stale = spid
        except Exception:
            pass
        if stale:
            raise SystemExit(f"panel_port={preferred} 被自家旧面板占用（pid {stale}）——先 kill {stale} 再启动，不换端口")
        import socket as _s
        panel_port = None
        for _ in range(20):
            s = _s.socket(_s.AF_INET, _s.SOCK_STREAM)
            try:
                s.bind(("127.0.0.1", 0))
                cand = s.getsockname()[1]
            except OSError:
                cand = None
            finally:
                s.close()
            if cand and cand not in PROTECTED_PORTS and cand != preferred and _port_free(cand):
                panel_port = cand
                break
        if not panel_port:
            raise SystemExit("panel_port 随机探测 20 次均失败，无法启动")
        print(f"[aiyayi-launcher] ⚠ 首选端口 {preferred} 被其他进程占用，面板改用随机端口 {panel_port}", flush=True)
    try:
        with open(PANEL_PORT_FILE, "w", encoding="utf-8") as f:
            json.dump({"port": panel_port, "preferred": preferred,
                       "ts": time.strftime("%Y-%m-%d %H:%M:%S")}, f, ensure_ascii=False, indent=2)
    except Exception:
        pass
    try:  # APK 在 proot 外读不到 /root——同步一份到共享存储供其动态发现
        # APK v0.5.0 第二实例跳过共享写（globals 开关由 launcher-patch.py 置位）：
        # 老 launcher 也写同一路，两实例互踩会让 APK 的端口发现翻烧饼。
        if not globals().get("AY_SKIP_SHARED_PORT_FILE"):
            with open("/sdcard/1/dsh/panel-port.json", "w", encoding="utf-8") as f:
                json.dump({"port": panel_port, "preferred": preferred,
                           "ts": time.strftime("%Y-%m-%d %H:%M:%S")}, f, ensure_ascii=False, indent=2)
    except Exception:
        pass
    httpd = ThreadingHTTPServer((BIND_HOST, panel_port), LauncherHandler)
    print(f"[aiyayi-launcher v{LAUNCHER_VERSION}] 面板 http://{BIND_HOST}:{panel_port}/  (launcher pid={os.getpid()})", flush=True)
    print(f"[aiyayi-launcher] 图标已就绪: {', '.join(os.path.basename(p) for p in written)}", flush=True)
    print(f"[aiyayi-launcher] 受保护端口 {sorted(PROTECTED_PORTS)}（{PROTECTED_PORTS_DESC}）只读监控、绝不操作", flush=True)
    print(f"[aiyayi-launcher] 受管实例端口 {cfg.get('instance_port')} / engine_cmd={cfg.get('engine_cmd')!r}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n[aiyayi-launcher] 面板关闭（已拉起的实例进程不受影响）", flush=True)


if __name__ == "__main__":
    # APK v0.5.0 钩子：同目录有 launcher-patch.py 就递 globals() 给它（APK 侧可选增强，
    # 如 stop 白名单放宽到本 launcher 拉起过的实例）。补丁缺失/报错都不挡面板启动。
    try:
        # vc43 ②：去重——4 连重复加载（重启竞态下 __main__ 段被多次 exec 实测）幂等守卫，
        # 已加载直接跳过（patch 本身幂等但重复 print/重复覆盖判据没意义）。
        if not globals().get("AY_PATCH_LOADED"):
            _patch_path = os.path.join(LAUNCHER_DIR, "launcher-patch.py")
            if os.path.exists(_patch_path):
                exec(open(_patch_path, encoding="utf-8").read(), globals())
            globals()["AY_PATCH_LOADED"] = True
    except Exception as _e:
        print(f"[aiyayi-launcher] launcher-patch 加载失败（不挡启动）: {_e}", flush=True)
    run()
