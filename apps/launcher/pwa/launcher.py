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

START_LOCK = threading.Lock()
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


def _is_second_instance_cmd(cmd):
    """受管第二实例（3082）判据：三条全中才算。validate_engine_cmd 与 api_stop 共用。"""
    cmd = (cmd or "").strip()
    return bool(
        re.search(r"--port[ =]3082\b", cmd)
        and "aiyayi-launcher/second-instance" in cmd
        and "boot-cache" not in cmd
    )


def _cmdline_is_second_instance_now(cmd_now):
    """进程现 cmdline 的第二实例特征（api_stop 用）。

    sh 启动后被 exec 替换，标记串 aiyayi-launcher/second-instance 只留在
    pidfile 登记命令里、不在现 cmdline；改用 进程特征 判定：绑定 3082 +
    bin.js + 无 boot-cache + 无 3080。3080 官方引擎（boot-cache + port 3080）
    必然不满足，pid 重用误杀被挡住。"""
    c = cmd_now or ""
    return bool(
        re.search(r"--port[ =]3082\b", c)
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


def api_start(self=None):
    cfg = load_config()
    with START_LOCK:
        reap_active()
        info = instance_status()
        if info.get("running"):
            return {"ok": False, "error": f"实例已在运行（pid {info.get('pid')}），请先 POST /api/stop", "instance": info}
        port = cfg.get("instance_port", DEFAULT_CONFIG["instance_port"])
        if port in PROTECTED_PORTS:
            return {"ok": False, "error": f"instance_port={port} 是受保护端口（{PROTECTED_PORTS_DESC}），拒绝拉起（红线）"}
        if port == cfg.get("panel_port"):
            return {"ok": False, "error": f"instance_port={port} 与面板端口冲突，拒绝拉起"}
        v = validate_engine_cmd(cfg.get("engine_cmd", ""))
        if not v["ok"]:
            return {"ok": False, "error": v["error"]}
        cmd = (cfg.get("engine_cmd") or "").strip()
        if not cmd:
            return {"ok": False, "error": "engine_cmd 为空：请先在 config.json 或 POST /api/config 配好命令模板（默认占位 sleep 999999）"}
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
        if hit and not (_cmdline_is_second_instance_now(cmd_now)
                        and _is_second_instance_cmd(str(rec.get("cmd", "")))):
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


def api_instance_url():
    """「进入 DSH」与「绑定 Remote 账号」用的动态地址：从实例日志解析最新 token 拼 URL。

    token 每次实例重启都会变（独立 DSH_HOME 各自生成），静态 dsh_url 裸访问只会撞 401；
    这里实时读 logs/instance.log 尾部 64KB，取最后一条 `dsh web: ...?token=...` 的 token。
    解析不到（实例没跑/日志轮转）时兜底 dsh_url，前端按 fallback 提示。"""
    cfg = load_config()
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
# 5.5 插件健康（dsh-aiyayi 检查/更新；只碰 /root/.dsh2/profiles/）
# ======================================================================

PLUGIN_PROFILE_DIR = "/root/.dsh2/profiles/web"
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
    return bool(isinstance(v, str) and re.fullmatch(r"[0-9]+(\.[0-9]+){1,3}", v))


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
        raise ApiError("没有可更新的字段（允许：engine_cmd / instance_port / env_whitelist / dsh_url / exec_enabled=false / remote_hosts）")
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

<div class="card">
  <h2>绑定 Remote 账号 <span id="rhCount" style="color:#5b9bd5;font-size:12px;font-weight:500"></span></h2>
  <p class="note">三步：① 点下方按钮到官方云控制台（dsh.r2049.cn/app）登录账号 → ② 设备在控制台内操作（连接走 relay 加密协议，非 token URL）→ ③ 要把局域网设备挂进标签条用下方折叠清单（设备连接走 relay 加密协议，非 token URL，清单是标签外的独立入口）。</p>
  <div class="actions">
    <button id="btnBindRemote" class="btn primary">① 登录 Remote 账号 ↗</button>
  </div>
  <p class="note" style="margin-top:10px">为什么不能自动拉设备清单：官方云 API 无 CORS 开放且设备连接凭据不落浏览器（Noise 端到端加密，DSH-Go App 也是经 relay 协议连设备）——设备页面请留在控制台内操作。</p>
  <button id="btnSyncDevices" class="btn ghost">② 在控制台操作设备 ↗</button>
  <details style="margin-top:10px">
    <summary style="cursor:pointer;color:#8a93a5;font-size:12px">③ 手动添加局域网设备（token URL，高级）</summary>
    <select id="rhSelect" class="rh-input" style="margin-top:8px"></select>
    <div class="actions">
      <button id="btnRhOpen" class="btn primary">打开远程主机 ↗</button>
      <button id="btnRhDel" class="btn danger">删除选中</button>
    </div>
    <input id="rhName" class="rh-input" placeholder="主机名称（如：家里机）" autocomplete="off">
    <input id="rhUrl" class="rh-input" placeholder="完整 token URL：http://IP:端口/?token=…" autocomplete="off" spellcheck="false">
    <button id="btnRhAdd" class="btn ghost">添加主机</button>
  </details>
</div>

<div class="card">
  <h2>引擎实例（端口 <span id="port">…</span>）</h2>
  <div class="status off" id="status">加载中…</div>
  <div class="actions">
    <button id="btnStart" class="btn primary">启动实例</button>
    <button id="btnStop" class="btn danger">停止实例</button>
  </div>
  <div class="kv" id="kv"></div>
</div>

<div class="card">
  <h2>dsh-aiyayi 插件检查 <span id="pkVer" style="color:#5b9bd5;font-size:12px;font-weight:500"></span></h2>
  <div class="kv" id="pkKv"></div>
  <div class="actions">
    <button id="btnPkCheck" class="btn primary">检查更新</button>
    <button id="btnPkUpdate" class="btn ghost" disabled>更新插件</button>
  </div>
  <p class="note" id="pkNote">更新流程自动完成：停实例 → pnpm 安装 → 重启 → 验证（失败自动回滚 package.json）。过程约 30-60 秒。</p>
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
    <li><code>GET /api/status</code> — 实例状态 + node 进程概览（只读）+ 官方引擎 watchdog</li>
    <li><code>POST /api/start</code> — 按 config.json 的 engine_cmd 拉起受管实例（写 pidfile，日志进 logs/）</li>
    <li><code>POST /api/stop</code> — 只停 pidfile 登记的进程（SIGTERM → 等3s → SIGKILL）</li>
    <li><code>GET /api/logs?n=100</code> — 实例日志尾部（最多 1000 行）</li>
    <li><code>GET /api/instance_url</code> — 「进入 DSH」/「绑定 Remote 账号」用：从实例日志解析最新 token 拼出带 token 的地址</li>
    <li><code>GET/POST /api/config</code> — 读写配置（engine_cmd / instance_port / dsh_url / env_whitelist / remote_hosts）。⚠ remote_hosts.url 含远端 token，GET 会原样带出——面板仅 owner 本机使用，勿把该接口暴露给他人</li>
    <li><code>GET/POST /api/plugin/status·check·update</code> — 插件健康：查版本/查最新/后台更新（仅 dsh-aiyayi，先停实例再装再重启）</li>
    <li><code>POST /api/exec</code> — 预留门，默认锁死（exec_enabled:false）</li>
    <li><code>GET /manifest.webmanifest · /sw.js · /icons/*</code> — PWA 支持</li>
  </ul>
  <p class="note">红线：只管理自己拉起的实例；3080（官方引擎）与 52123（TTS 桥）只读监控、绝不操作。</p>
</details>

<footer>aiyayi-launcher v__VERSION__ · 127.0.0.1:__PORT__ · <a id="legacyLink" class="legacy" href="http://127.0.0.1:3080" target="_blank" rel="noopener">官方实例(过渡期)→3080 · DSH-Go 自有，与我们无关</a></footer>
</div>
<div id="toast"></div>
<script>
const $ = (id) => document.getElementById(id);
function esc(s){const d=document.createElement('div');d.textContent=String(s??'');return d.innerHTML;}
let instRunning = false;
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
    const bd = $('btnDsh');
    if (running) {
      bd.classList.remove('disabled');
      bd.removeAttribute('aria-disabled');
      bd.textContent = '进入 DSH →';
    } else {
      bd.classList.add('disabled');
      bd.setAttribute('aria-disabled', 'true');
      bd.textContent = '实例未运行';
    }
    const w = s.engine_watch || {};
    const rows = [
      ['pid', inst.pid ?? '—'],
      ['运行时长', inst.uptime || '—'],
      ['启动时间', inst.started_at || '—'],
      ['watchdog · 官方引擎 ' + (w.port ?? '3080'), w.state === 'watch' ? ('在线 pid=' + w.pid) : (w.state || '—')],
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
$('btnStop').onclick = () => act('/api/stop');
$('btnDsh').onclick = (e) => {
  e.preventDefault();
  if (!instRunning) { toast('实例未运行：先「启动实例」再打开'); return; }   // 置灰拦截保留
  navigate('dsh');              // SPA 路由：进 DSH 页（iframe 池常驻不销毁）
  if(TABS.length) tabActivate(TABS.find(t => t.id === 'local') ? 'local' : TABS[0].id);  // 默认激活本机引擎标签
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
// ===== 远程主机 =====
let remoteHosts = [];
function rhRender(){
  const sel = $('rhSelect');
  sel.innerHTML = remoteHosts.length
    ? remoteHosts.map((h,i)=>'<option value="'+i+'">'+esc(h.name)+'</option>').join('')
    : '<option value="">（尚未添加主机）</option>';
  $('btnRhOpen').disabled = $('btnRhDel').disabled = !remoteHosts.length;
}
async function rhLoad(){
  try{
    const j = await jfetch('/api/config');
    remoteHosts = Array.isArray(j.config.remote_hosts) ? j.config.remote_hosts : [];
  }catch(e){ remoteHosts = []; toast('远程主机读取失败：'+e.message); }
  rhRender();
  tabsInit();   // 远程主机增删后标签条同步重建（iframe 池按稳定 id 复用，不销毁已加载的）
}
$('btnBindRemote').onclick = openRelayConsole;
$('btnSyncDevices').onclick = openRelayConsole;
function openRelayConsole(){
  // DSH-Go 同款逻辑（源码 AppInfo.remoteConsole 实锤）：登录+设备列表直达
  // 官方云控制台 https://dsh.r2049.cn/app。引擎侧 Remote 是设置抽屉页、
  // 无 URL 深链（前端 bundle 实锤无 hash/无查询参数路由），不再绕道 3082 首页。
  window.open('https://dsh.r2049.cn/app', '_blank', 'noopener');
}
$('btnRhAdd').onclick = async () => {
  const name = $('rhName').value.trim(), url = $('rhUrl').value.trim();
  if(!name || !url){ toast('名称与 URL 都要填'); return; }
  if(!(url.startsWith('http://')||url.startsWith('https://')) || !url.includes('token=')){ toast('URL 需为含 token= 的完整地址'); return; }
  if(remoteHosts.some(h=>h.url===url)){ toast('该 URL 已存在'); return; }
  try{
    await jfetch('/api/config', {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({remote_hosts: remoteHosts.concat([{name, url, added_at:new Date().toISOString()}])})});
    $('rhName').value=''; $('rhUrl').value='';
    toast('已添加：'+name);
    await rhLoad();
  }catch(e){ toast('添加失败：'+e.message); }
};
$('btnRhDel').onclick = async () => {
  const i = $('rhSelect').value;
  if(i===''){ toast('先选中要删除的主机'); return; }
  try{
    await jfetch('/api/config', {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({remote_hosts: remoteHosts.filter((_,k)=>k!==Number(i))})});
    toast('已删除');
    await rhLoad();
  }catch(e){ toast('删除失败：'+e.message); }
};
$('btnRhOpen').onclick = () => {
  const i = $('rhSelect').value;
  if(i===''){ toast('尚未添加主机'); return; }
  window.open(remoteHosts[Number(i)].url, '_blank', 'noopener');
};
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
  TABS = [{id:'local', name:'本机引擎', type:'local', url:null, same:true}];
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
                self._send_json(api_instance_url())
            elif path == "/api/plugin/status":
                self._send_json(api_plugin_status())
            elif path == "/api/plugin/check":
                self._send_json(api_plugin_check())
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
            elif path == "/api/config":
                self._send_json(api_config_post(self._read_body_json()))
            elif path == "/api/plugin/update":
                self._send_json(api_plugin_update(self._read_body_json()))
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
    panel_port = int(cfg.get("panel_port", DEFAULT_CONFIG["panel_port"]))
    if panel_port in PROTECTED_PORTS:
        raise SystemExit(f"panel_port={panel_port} 是受保护端口（{PROTECTED_PORTS_DESC}），拒绝启动")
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
    run()
