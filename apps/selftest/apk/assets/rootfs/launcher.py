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

import hashlib
import glob
# 2026-12-08 账本持久化：remote_hosts 正本文件（/root/.dsh-launch 为 panel-ledger
# bind 目录，在 APP 侧 config.json 重写手覆盖范围之外，重启不丢）。
REMOTE_HOSTS_PERSIST = "/root/.dsh-launch/remote-hosts-persist.json"
import json
import os
import re
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tarfile
import threading
import time
import time as _t   # vc20：模块级别名（页脚 svc/铺 标记用；既有函数内局部导入不受影响）
import urllib.parse
import urllib.request
import zlib
from html import escape as html_escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

# ======================================================================
# 1. 常量区
# ======================================================================

LAUNCHER_VERSION = "0.1.0"
_svc_start_dt = _t.localtime()   # vc20：进程启动时刻（页脚 svc 标记用）
def _svc_start_stamp():
    return _t.strftime("%m-%d %H:%M", _svc_start_dt)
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
# 案Y②（vc103，k60-shot-ocr 实锤自测页监控生产引擎）：端口常量 env 自适应——案5 双壳
# 同源注入链（startPanel env 注入 AY_SELF_PANEL_PORT/AY_SELF_ENGINE_PORT，selftest=
# 3093/3092、生产=3091/3090）此前声明了 env 但本文件零消费（grep 零命中）=
# SELF_ENGINE_PORT 恒 3090 硬编码 → 自测壳探活/显示全指生产引擎（跨引擎误操作风险）。
SELF_ENGINE_PORT = int(os.environ.get("AY_SELF_ENGINE_PORT", "").strip() or 3090)

SELF_PANEL_PORT = int(os.environ.get("AY_SELF_PANEL_PORT", "").strip() or 3091)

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
        if int(cfg.get("panel_port", DEFAULT_CONFIG["panel_port"])) == SELF_PANEL_PORT:
            return True  # 案Y②：次判据自适应（selftest 3093 同判）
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

def _merge_remote_hosts_persist(cfg):
    """账本持久化合并（2026-12-08 治本补丁）：remote_hosts 以 PERSIST 文件为准
    并入内存配置。背景：启动链 APP 侧重写手（GuestSetup.deployLauncher /
    EngineManager.startPanel writePanelConfig）每次启动会无条件重写 config.json，
    把 remote_hosts 抹回空（2026-12-08 17:31/18:03 两次实证）。
    合并规则：PERSIST 与 config 按 url 去重合并，PERSIST 条目优先（setdefault
    反向），config 独有条目保留；PERSIST 缺失/损坏时静默跳过不阻塞启动。
    vc78 摘除账号设备占位：PERSIST 里 name 以"账号设备"开头的占位条目一律
    清洗跳过（历史残留防复活）。load_config 全部 return 路径（引导/损坏回退/
    正常合并）都过本函数。"""
    try:
        with open(REMOTE_HOSTS_PERSIST, "r", encoding="utf-8") as _pf:
            _persist = json.load(_pf)
    except Exception:
        return cfg
    _m = {h.get("url"): h for h in (cfg.get("remote_hosts") or []) if isinstance(h, dict)}
    for _h in (_persist.get("remote_hosts") or []):
        if not isinstance(_h, dict):
            continue
        if str(_h.get("name") or "").startswith("账号设备"):   # vc78 摘除：占位条目账本清洗
            continue
        _u = _h.get("url")
        if not _u or not isinstance(_u, str):
            continue
        if _u in _m:
            _m[_u] = _h
        else:
            _m.setdefault(_u, _h)
    cfg["remote_hosts"] = list(_m.values())
    return cfg


def load_config():
    if not os.path.exists(CONFIG_PATH):
        # 2026-12-08 账本持久化：引导路径先合并 PERSIST 再落盘——
        # 若先写空账本再读，会把 PERSIST 也抹掉（顺序不能反）。
        _boot = _merge_remote_hosts_persist(dict(DEFAULT_CONFIG))
        save_config(_boot)
        return dict(_boot)
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    except (json.JSONDecodeError, OSError):
        # 2026-12-08 账本持久化：损坏回退路径同样从 PERSIST 恢复账本。
        return dict(_merge_remote_hosts_persist(dict(DEFAULT_CONFIG)))
    merged = dict(DEFAULT_CONFIG)
    merged.update({k: v for k, v in cfg.items() if k in DEFAULT_CONFIG})
    merged.setdefault("remote_hosts", [])
    return _merge_remote_hosts_persist(merged)


def save_config(cfg):
    tmp = CONFIG_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, CONFIG_PATH)
    # 2026-12-08 账本持久化回写：config.json 任何一次合法写入都同步落
    # PERSIST（/root/.dsh-launch bind 目录，APP 侧重写手覆盖范围之外），
    # 下次启动被抹后 load_config 从这里合并恢复。失败静默不阻塞配置主流程。
    try:
        with open(REMOTE_HOSTS_PERSIST, "w", encoding="utf-8") as _pf:
            json.dump({"remote_hosts": cfg.get("remote_hosts") or []},
                      _pf, ensure_ascii=False)
    except Exception:
        pass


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
        info["message"] = "自家环境引擎 %d 在线" % SELF_ENGINE_PORT + ("" if tcp_ok else "（TCP 未应答，仅 pidfile 记账）")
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
        info["message"] = "自家环境未拉起（runtime.pid 无活账 + %d 无监听）——在 APP 迁移页点「拉起环境」" % SELF_ENGINE_PORT
    # vc41 ③【挂账·本轮不修】：3090 挂起案——TCP LISTEN 在（宿主 netstat 见 3090/3091 监听+CLOSE_WAIT
    # 积压）但 HTTP 零应答（recv timeout，宿主侧 curl 同 000），形态=node event loop 冻死/
    # accept 积压不消费。本轮不修，复现后取证（jstack 不可用→node 场景用 kill -USR1/
    # clinic 或 engine 内核诊断）。台账已记。
    return info


PANEL_PORT_FILE = LAUNCHER_DIR + "/panel-port.json"


def panel_port_actual():
    """面板实际端口：panel-port.json 记账优先（随机回退时写入），无则 3081 首选。
    vc52 分层兜底：host 世界读不到本地记账时再试共享文件 /sdcard/1/dsh/panel-port.json
    （独立面板 proot 从 launcher-dir 写它；APP 侧端口发现同源）。"""
    try:
        with open(PANEL_PORT_FILE, "r", encoding="utf-8") as f:
            return int(json.load(f).get("port"))
    except Exception:
        pass
    if not SELF_MODE:
        try:
            with open("/sdcard/1/dsh/panel-port.json", "r", encoding="utf-8") as f:
                p = int(json.load(f).get("port"))
            if p == 3081:
                return None  # 共享文件还在 preferred 默认值=无随机回退事实，等本地记账
            return p
        except Exception:
            pass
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
    """vc53【死锁根修·b 拓扑拆分】：面板不再 spawn 引擎，改为明确引导。
    依据（解剖报告 2026-11-30T01:48Z + 考古）：vc52 现场面板 proot ptrace lost-wakeup
    死锁，直接扳机=旧引擎 proot 自退后本函数在面板 proot 内 spawn 引擎 node（proot→
    子进程再 fork 的 ptrace 事件路径；tracer 单线程停摆→tracee 舰队跟随冻死）。proot
    无参数可绕（libproot 5.1.107.102 无 ptrace 开关，官方 DSH-Go 的无 ptrace 方案
    libtawcroot 本环境不可得），根修=拓扑拆分：引擎只由 APP 侧独立 proot 链拉起
    （EngineManager.start()），面板只管 3091 HTTP。
    与 APP 侧 PanelWatchdog 口径对齐：看门狗 90s×3 连续失败且 runtime.pid 活账时
    重启的是面板 proot 本体（startPanel），重启后 3091 回来但引擎依旧缺失——同一
    引导文案兜住（面板无权重启引擎是 vc44 ① 既定边界，不因拓扑拆分而变）。
    vc54 ①【一键深链】：deep_link=aiyayi://engine-start——APP WebView 内点「启动实例」
    被 shouldOverrideUrlLoading 拦截直走 EngineManager.start()（拉起链唯一权威源头，
    面板 proot 零参与=vc53 拆分原则不破）；浏览器/PWA 场景 location.href 跳转由系统
    分发给 APP（MainActivity 深链 intent-filter 兜底）。前端拿到本回执即跳深链。"""
    return {"ok": False, "self_mode": True, "guidance": True,
            "deep_link": "aiyayi://engine-start",
            "error": "面板不负责拉起引擎（vc53 拓扑拆分：面板 proot 内 spawn 引擎会触发 "
                     "proot ptrace 死锁，见 2026-11-30 解剖报告）。"
                     "已交给 APP 拉起（aiyayi://engine-start→EngineManager 独立拉起链）。"}


# 【2026-12-05 重启引擎工单】POST /api/engine/restart + GET /api/engine/restart/state
# 设计要点（详版 /sdcard/1/dsh/tmp/restart-btn-recon.md）：
#   · stop 腿=复用 api_stop SELF_MODE 分支（killpg SIGTERM→SIGKILL，cmdline 红线复检）；
#   · start 腿=deep-link aiyayi://engine-start 交 APP EngineManager.start()（经
#     PhoneBridgeServer TCP 桥 open 动词→startActivity→深链 intent→MainActivity
#     handleDeepLinkIntent）。vc52 铁律：面板 proot 内 spawn 引擎=ptrace 死锁，绝不做；
#   · APP 侧幂等保障：引擎进程被停后 pty stdout EOF→drain 线程 running=false；
#     EngineManager.start 自身孤儿接管/running 短路双保险，不会双拉。
#   · 幂等保护：RESTART_LOCK 非阻塞 acquire，重复触发 409 "restart in progress"；
#   · 失败可见：RESTART_STATE 阶段账本（phase=error 时带 error），前端轮询 state 展示，
#     绝不永远转圈。
# ======================================================================

RESTART_LOCK = threading.Lock()
RESTART_STATE = {"phase": "idle", "step": "", "error": None,
                 "old_pid": None, "new_pid": None, "ts": None,
                 "started_ts": None, "finished_ts": None}
RESTART_STOP_TIMEOUT = 15.0    # stop 腿探死最长时间（秒）
RESTART_ALIVE_TIMEOUT = 150.0  # start 腿探活最长时间（秒，与 APP token 预算同数量级）

ENGINE_START_DEEPLINK = "aiyayi://engine-start"


def _restart_set(**kw):
    RESTART_STATE.update(kw)
    RESTART_STATE["ts"] = time.strftime("%Y-%m-%d %H:%M:%S")


def _tcp_refused(port):
    """TCP 快探：connection refused/超时=False（死），connect 成功=True。1s 预算。"""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(1.0)
    try:
        s.connect(("127.0.0.1", port))
        return True
    except OSError:
        return False
    finally:
        try: s.close()
        except OSError: pass


def _engine_http_alive(port=SELF_ENGINE_PORT, timeout=2.0, retries=0):
    """HTTP 探活：任何 HTTP 应答（含 401）=活；拒连/超时=死。vc49 ② 口径
    （TCP connect 在挂起态会被内核 backlog 代答=假活，HTTP 应答才算真活）。
    案N 反转修（vc95，15:01 实锤"探活在线但按钮卡拉起中"）：单次探活偶发超时
    （重启负载/慢机 1.5s 窗不够）→ engine_alive 抖动假阴性 → 按钮态翻转。retries>0
    =失败后补探（读端口径用 retries=1 消抖；三腿/stop 探死语义要快，默认 0 不变）。"""
    for i in range(retries + 1):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=timeout)
            return True
        except Exception as exc:
            # HTTPError=收到应答（401 门在听）=活；URLError/timeout=死
            import urllib.error
            if isinstance(exc, urllib.error.HTTPError):
                return True
            if i < retries:
                time.sleep(0.4)
    return False


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """vc94：禁自动重定向的 opener 组件——urllib 默认跟随 3xx Location（且不带
    cookie），`/?token=T` 首跳 303+set-cookie 正确，但跟随后的裸 `/` 无 cookie
    撞 401，token 被误判 stale（2026-12-16 vc94 根因）。禁用后只看首跳。
    redirect_request 返回 None = urllib 不跟随、原响应以 HTTPError 抛出。"""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _token_probe_ledger(timeout=4.5):
    """vc116：读 APP runtime-url.json 权威账本（RUNTIME_URL_LEDGER）里的 url，
    带 token 真发一次探，返回 _engine_token_probe 的 "ok"/"stale"/"down"/
    "no-ledger"。★边界（lead 认可见下）：
      · 账本不存在/读不动/无 url → 返 "no-ledger"（不是 "down"！）——不能把"账本
        还没被 APP 刷新"当"引擎死"死等；调用方见 no-ledger 退化为原 probe（端口活即算，
        老行为兜底，记真话），不阻断重启完成。
      · 引擎真死 → probe() 本身返回 false，根本不进 token 分支，故这里探不到 http 时
        _engine_token_probe 返 "down" 只在"端口有人在听但 token 真过期"场景出现；
        "死"由外层 STATUS_ORACLE.probe() 判，不靠本函数。
    ★RUNTIME_URL_LEDGER 在本函数之后定义，Python 运行期解析名字，调用时已就绪。"""
    try:
        import json as _json
        if not os.path.isfile(RUNTIME_URL_LEDGER):
            return "no-ledger"
        with open(RUNTIME_URL_LEDGER, "r", encoding="utf-8") as f:
            rt = _json.load(f)
        url = rt.get("url") if isinstance(rt, dict) else None
        if not url:
            return "no-ledger"
        return _engine_token_probe(url, timeout=timeout)
    except Exception:
        return "no-ledger"

def _engine_token_probe(url, timeout=15.0):
    # 2026-12-31 终极实锤（vc150 终验）：带 token 请求首字节稳定 ~8.8s（引擎 session
    # 创建开销，两次实测 8.2/8.8/8.8s），裸 / 仅 14ms——4.5s 超时恒小于 8.8s →
    # tp 永远 down → "引擎没起"假报全天主因。15s = 8.8s×1.7 余量。
    """账本 token 有效性 HTTP 核验（2026-12-16 agent-5 根因配套）：带 token 的 URL
    真发一次请求看应答——200/3xx=有效；401/403=token 过期（引擎重启后轮换，账本
    留旧值）；无 HTTP 应答=down（引擎没起来，另走引导）。返回 "ok"|"stale"|"down"。
    只看状态码不看正文，token 值零落日志。★vc94：禁自动重定向只看首跳——
    `/?token=T` 首跳 303(种 cookie)/200=token 有效；裸 urlopen 自动跟随 Location
    再 GET `/`（不带 cookie）撞 401 是 vc93 误判 stale 的真根因（同日实证坐实）。
    urllib 细节：禁跟随下 303/401/403/500 全以 HTTPError 抛出，判定全走 code。
    区别于 _tcp_alive/_engine_http_alive：
    后两者只证"引擎在听"，401 门内 token 是否仍有效管不着——面板"自认知有效
    实际 401"（unauthorized 进不去 DSH）的根治即在此。
    ★vc93 治本（dsh-click-enginekill 根因）：超时 2.5s→4.5s 放宽——慢一拍的引擎
    别被误判成 down（down 会进自动重拉链）。401/stale 与 down 在此严格分流：
    stale 只代表 token 过期≠引擎死，绝不喂自动重拉。"""
    import urllib.error  # 显式顶部导入，避免 except 分支内 import 使 urllib 变局部变量
    op = urllib.request.build_opener(_NoRedirect)
    try:
        op.open(url, timeout=timeout)
        return "ok"  # 2xx 等正常应答=token 有效
    except Exception as exc:
        if isinstance(exc, urllib.error.HTTPError):
            if exc.code in (401, 403):
                return "stale"
            return "ok"  # 含 303 首跳（种 cookie）在内的一切其它 HTTP 应答=门在听且没拒
        return "down"


def _mask_url_token(url):
    """vc94 留痕脱敏：把 url 里 `token=<val>` 的 val 打码成前4***后3（≤7 位全 ***），
    零明文。BootLogFeed.log 侧脱敏闸门兜底，此处先打一道双保险。"""
    def _sub(m):
        val = m.group(2)
        if len(val) <= 7:
            return m.group(1) + "***"
        return m.group(1) + val[:4] + "***" + val[-3:]
    return re.sub(r"([?&]token=)([A-Za-z0-9_.\-]+)", _sub, str(url))


# ======================================================================
# 案W（vc100）StatusOracle：引擎生命周期状态机——单一事实源（第一期 py 后端）
# 设计稿=workspace/20261214-案W状态机设计稿.md（lead 批准版，范围=引擎生命周期 6 态+ERROR）。
# 单写者：transition(event) 唯一入口；探活/生命周期按钮/自动链/观察窗只喂事件。
# 消费方读 snapshot() 投影（api_status/api_engine_restart_state 双发兼容字段）。
# 第一期收编范围=py 可达 4 消费方（api_status/api_engine_restart_state/restart worker
# 三腿/api_start+api_stop 事件源）；JS 侧 refresh/btnDsh/rsPoll 留第二期（payload 已就绪）。
# ======================================================================
class _StatusOracle(object):
    STATES = ("BOOTING", "INSTALLING", "RESTARTING", "STOPPING", "STOPPED", "RUNNING", "ERROR")
    # 观察窗 CONFIG（既有语义收编：案Q 60s 探活接力/案S 12s 探死/案F 12s 宽限/150s token 预算）
    WINDOWS = {"RESTART_DONE_PROBE": 60.0, "RESTART_GRACE": 12.0,
               "STOP_CONFIRM": 12.0, "BOOT_MAX": 150.0}

    def __init__(self):
        self._lock = threading.RLock()
        self._state = "STOPPED"
        self._since = time.time()
        self._detail = ""
        self._streak = 0            # alive=false 连续计数（粘滞，案N 反转修语义）
        self._alive_last = False

    def _to(self, st, detail=""):
        self._state = st
        self._since = time.time()
        if detail:
            self._detail = str(detail)[:200]

    def probe(self, retries=0):
        """唯一探活入口：retries=0 三腿/探死快失败；retries=1 读端口径消抖（案N）。
        ★vc93 治本：超时 1.5s→3.0s 放宽（重启负载/慢机窗不够时误判"拉起中"的
        假阴性根因之一）——读端口径 retries=1 消抖保留，慢一拍不再误判死。"""
        return _engine_http_alive(timeout=3.0, retries=retries)

    def feed(self, event, alive=None, detail=""):
        """唯一写者：transition(event)。事件=start/stop/restart/install/alive/done/timeout。
        幂等：同态事件零转移（防风暴）。"""
        with self._lock:
            st = self._state
            if event == "restart" and st != "RESTARTING":
                self._streak = 0
                self._to("RESTARTING", detail or "重启流程开始")
            elif event == "stop" and st not in ("STOPPING", "STOPPED"):
                self._streak = 0
                self._to("STOPPING", detail or "停止流程开始")
            elif event == "start" and st != "BOOTING":
                self._streak = 0
                self._to("BOOTING", detail or "启动链开始")
            elif event == "install" and st != "INSTALLING":
                self._streak = 0
                self._to("INSTALLING", detail or "引擎 npm 安装中")
            elif event == "alive" and alive is not None:
                self._alive_last = bool(alive)
                if alive:
                    self._streak = 0
                    # 案W补丁（vc101，k20-page-dead 实锤 lifecycle 卡 STOPPED）：探活即真话——
                    # STOPPED/INSTALLING/ERROR 态 alive=true 一律转 RUNNING（ensure 自动装链
                    # 不喂 start 事件的等价覆盖：探活事件源已全家覆盖，无需 Java 桥接）。
                    if st in ("BOOTING", "RESTARTING", "STOPPED", "INSTALLING", "ERROR"):
                        self._to("RUNNING", "探活确认（%s→RUNNING）" % st)
                    # RUNNING 内 alive=true=零转移；STOPPING 内不转（探死语义优先）
                else:
                    self._streak += 1
                    # T10 粘滞：RUNNING 内连续<2 次 false 不转态（降级显示由投影表达）
                    if st in ("BOOTING", "RESTARTING") and self._streak >= 2:
                        self._detail = "done 后探活未恢复（观察窗）"  # BOOTING 观察窗语义
                    if st == "RUNNING" and self._streak >= 3:
                        self._to("ERROR", "运行中探活连续失败（%d 次）" % self._streak)
            elif event == "dead" and st in ("STOPPING", "RESTARTING"):
                self._streak = 0
                self._to("STOPPED", detail or "探活确认死")
            elif event == "timeout" and st in ("BOOTING", "RESTARTING", "STOPPING"):
                self._streak = 0
                self._to("ERROR", detail or "观察窗超时")
        # 幂等：不匹配的 event 零转移

    def snapshot(self):
        with self._lock:
            return {"state": self._state, "since": self._since,
                    "detail": self._detail, "alive_streak": self._streak,
                    "alive_last": self._alive_last,
                    "windows": dict(self.WINDOWS)}


STATUS_ORACLE = _StatusOracle()  # 案W：引擎生命周期唯一事实源（模块级单例）


def _engine_pid_from_ledger():
    """runtime.pid 账本读 pid（不校验活性，仅记录用）。"""
    try:
        return int(open(SELF_RUNTIME_PID).read().strip())
    except Exception:
        return None


def _engine_pid_alive():
    """runtime.pid 账本 pid 活性（件C 半死态判定用）。"""
    try:
        return pid_alive(int(open(SELF_RUNTIME_PID).read().strip()))
    except Exception:
        return False


def _restart_world_app():
    """本面板所属 APP 包名（深链显式组件用）：3093=selftest 壳，3091=生产面板。
    两个 APP 都注册 aiyayi:// scheme——隐式 intent 会弹系统解析器（抢屏红线），
    start 腿必须显式组件路由。"""
    try:
        if int(SELF_PANEL_PORT) == 3093:
            return "com.aiyayi.yayiselftest"
    except Exception:
        pass
    return "com.aiyayi.launcher"


def _adb_open_deeplink(url, app):
    """start 腿末位兜底通道（vc85 ⑩降位）：adb shell am start 显式组件 + 深链 data。
    【vc85 降位理由（12-14 定案：重启引擎去 adb 化）】K20 rc5base 实锤：proot rootfs
    里没有 adb 二进制，裸调 subprocess adb 直接 FileNotFoundError——穿总 except 上屏
    成"启动失败"，把可救的重启变成假死。现役位次=第三腿，且入口先 shutil.which 预检：
    找不到 adb 立即返回失败原因（不炸不重试），由 _restart_worker 走报错文案。
    依据（adb 在位时）：①adb 服务器与 adbd 走本机网络栈（proot 共享 127.0.0.1）；
    ②同 rootfs /root/.android/adbkey 已被 adbd 信任（adb5555 通道实测）；③显式组件
    -n 不经系统解析器（两 APP 同 scheme 的二义性雷区）。am start 会把 APP 带到前台——
    重启语境可接受（用户刚在面板按了按钮，面板 WebView 就是该 APP 前台页）。"""
    # vc85 ⑩：adb 预检——二进制不在（rc5base/minimal 镜像常态）直接短路报原因，
    # 绝不让 FileNotFoundError 穿出去。
    if not shutil.which("adb"):
        return False, "adb 不可用：rootfs 内无 adb 二进制（minimal 镜像常态）——跳过 adb 腿"
    serial = "127.0.0.1:5555"
    comp = app + "/.MainActivity"
    last_err = ""
    for attempt in range(3):
        # ① 先确保 adb 服务器在（首次命令自动拉起；服务器活在本 proot 进程树，
        #    引擎重启期间本面板 proot 存活=服务器存活）
        subprocess.run(["adb", "start-server"], capture_output=True, timeout=15)
        # ② 连接本机 adbd（幂等）
        r = subprocess.run(["adb", "connect", serial], capture_output=True,
                           text=True, timeout=15)
        out = (r.stdout or "") + (r.stderr or "")
        # ③ 显式组件 + VIEW + data：直达 MainActivity.handleDeepLinkIntent
        cmd = ["adb", "-s", serial, "shell", "am", "start", "-n", comp,
               "-a", "android.intent.action.VIEW", "-d", url]
        r2 = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
        out2 = (r2.stdout or "") + (r2.stderr or "")
        if r2.returncode == 0 and "Error" not in out2 and "Exception" not in out2:
            return True, "am start ok: " + out2.strip()[:120]
        last_err = "rc=%s out=%s" % (r2.returncode, (out2 or out).strip()[:160])
        # -s 失败（5555 未连/无线调试断）→ 退化为默认设备（单设备场景）
        r3 = subprocess.run(["adb", "shell", "am", "start", "-n", comp,
                             "-a", "android.intent.action.VIEW", "-d", url],
                            capture_output=True, text=True, timeout=20)
        out3 = (r3.stdout or "") + (r3.stderr or "")
        if r3.returncode == 0 and "Error" not in out3 and "Exception" not in out3:
            return True, "am start ok(默认设备): " + out3.strip()[:120]
        last_err += " | 默认设备: " + out3.strip()[:160]
        time.sleep(1.0)
    return False, "adb am start 三试均败: " + last_err[:300]


def _bridge_open_app(app):
    """start 腿备通道：桥 open 动词按包名拉起（getLaunchIntentForPackage=显式
    intent，不弹解析器）。注意：无深链 data→走 APP boot 链自动拉起（仅在装新版
    后的一次性窗口或 auto_relaunch 开启时生效）——是兜底不是主力。"""
    candidates = [
        "/sdcard/Android/data/" + app + "/files/bridge.json",
        "/sdcard/aiyayi-bridge/bridge.json",
        "/sdcard/Download/DSH-Go/bridge.json",
    ]
    cfg = None
    for p in candidates:
        try:
            with open(p, "r", encoding="utf-8") as f:
                j = json.load(f) or {}
            # 包名核验：bridge.json 可能是另一个 APP 写的（共享位翻烧饼），token 对上才算
            if j.get("tcpPort") and j.get("token") and j.get("app") in (None, "", app):
                cfg = j
                break
        except Exception:
            continue
    if not cfg:
        return False, "bridge.json 不可得（无 tcpPort/token/包名不符）"
    try:
        s = socket.create_connection(("127.0.0.1", int(cfg["tcpPort"])), timeout=5.0)
        s.settimeout(10.0)
        s.sendall((json.dumps({"token": str(cfg["token"])}) + "\n").encode())
        rep = s.recv(4096).decode("utf-8", "replace")
        if '"ok":true' not in rep.replace(" ", ""):
            try: s.close()
            except OSError: pass
            return False, "桥 hello 拒绝: " + rep[:120]
        req = {"id": int(time.time() * 1000) % 1000000, "method": "tools/call",
               "params": {"name": "open", "arguments": {"app": app}}}
        s.sendall((json.dumps(req) + "\n").encode())
        buf = b""
        s.settimeout(15.0)
        while b"\n" not in buf:
            chunk = s.recv(65536)
            if not chunk:
                break
            buf += chunk
        try: s.close()
        except OSError: pass
        out = buf.decode("utf-8", "replace")
        if '"ok":true' in out.replace(" ", ""):
            return True, "bridge open(app) allowed"
        return False, "bridge open 拒绝/无应答: " + out[:160]
    except Exception as exc:
        return False, "桥通道异常: " + f"{exc.__class__.__name__}: {exc}"[:140]


def _restart_worker():
    """重启主流程（后台线程，锁已持）：stop→探死→deep-link 交 APP→探活→状态落地。
    任何失败 phase=error（可从 state 读到）；finally 必释放锁（否则二次重启永远 409）。"""
    try:
        # ---- ① stop 腿（复用 api_stop SELF_MODE 分支）----
        old_pid = _engine_pid_from_ledger()
        _restart_set(phase="stopping", step="停止引擎进程", error=None, old_pid=old_pid)
        stop_res = api_stop()
        # api_stop SELF_MODE：账与端口一致才 ok；"未运行"也是合法前置（幂等重启）
        if not stop_res.get("ok"):
            msg = str(stop_res.get("error", ""))
            if "未运行" not in msg and "不在监听" not in msg:
                raise RuntimeError("停引擎失败: " + msg)
        # ---- ② 探死：pid 消失 + TCP 拒连（最长 RESTART_STOP_TIMEOUT）----
        _restart_set(step="等待引擎进程退出")
        deadline = time.time() + RESTART_STOP_TIMEOUT
        dead = False
        while time.time() < deadline:
            pid_gone = (old_pid is None) or (not pid_alive(old_pid))
            tcp_dead = not _tcp_refused(SELF_ENGINE_PORT)
            if pid_gone and tcp_dead:
                dead = True
                break
            time.sleep(0.3)
        if not dead:
            raise RuntimeError(
                f"引擎进程未在 {RESTART_STOP_TIMEOUT:.0f}s 内退出（pid={old_pid}，"
                f"账={_engine_pid_from_ledger()}）——为防半死态已中止重启，请人工介入")
        _restart_set(phase="stopped", step="引擎已停止，交 APP 拉起链")
        # ---- ③ start 腿（vc85 ⑩三腿制，12-14 定案：重启引擎去 adb 化；vc52 铁律
        #      不 spawn——三腿都只是"触发 APP 拉起链"的信号，引擎由 APP start() 拉）：
        #      ①桥通道（_bridge_open_app，已存在）：本地桥 TCP open 动词按包名拉 APP，
        #        不依赖 adb 二进制，WebView/浏览器通吃 → 主腿；
        #      ②前端深链：控制页 JS location.href='aiyayi://engine-start'——APP 内嵌
        #        WebView 拦 scheme 走 handleDeepLinkIntent；仅 WebView 内有效（浏览器
        #        场景 scheme 多半被吞），由重启页轮询 state 在 starting 段自动发；
        #      ③adb 深链降末位兜底：入口 shutil.which('adb') 预检，rootfs 无 adb
        #        （K20 rc5base 实锤常态）不炸不重试，直接带原因走报错文案。
        #      引擎死期间本线程独立存活把流程走完。 ----
        app = _restart_world_app()
        legs = []
        delivered = False  # 案F①②（vc88-r1）：送达唯一定义=引擎 HTTP 探活确认（open/允许≠送达）
        _restart_set(phase="starting", step="交 APP 拉起链（①桥通道）")
        ok, detail = _bridge_open_app(app)
        legs.append("桥:" + ("通" if ok else detail[-60:]))
        if ok:
            # 案F①：桥 open=把 APP 带前台，EngineManager.start 是否被触发只有引擎探活
            # 能证明（boot 链自动拉起仅新版窗口/auto_relaunch 场景生效）——8s 确认窗，
            # 窗内引擎活=真送达；不活=未确认，落深链腿重试而不是算已送达。
            _restart_set(step="①桥通道已通——8s 确认窗等引擎探活（open≠送达）")
            t_bd = time.time()
            while time.time() - t_bd < 8.0:
                if STATUS_ORACLE.probe():
                    STATUS_ORACLE.feed('alive', alive=True)
                    delivered = True
                    detail = "桥通道生效（引擎探活确认）"
                    break
                time.sleep(0.5)
            if not delivered:
                legs[-1] = "桥:通但未确认送达"
        if not delivered:
            # 案F②：深链确认闭环——页面轮询见 starting 段标记自动发深链，本线程 12s
            # 窗口轮询探 3090，引擎活=送达成功；窗口结束未活才走 adb 腿。
            _restart_set(step="①桥通道未确认送达，②前端深链已交页面轮询（starting 段自动发）")
            t_dl = time.time()
            while time.time() - t_dl < 12.0:
                if STATUS_ORACLE.probe():
                    STATUS_ORACLE.feed('alive', alive=True)
                    delivered = True
                    detail = "深链/APP 链生效（引擎探活确认）"
                    break
                time.sleep(0.5)
            legs.append("深链:" + ("通" if delivered else "12s 窗未生效"))
            if not delivered and not STATUS_ORACLE.probe():
                STATUS_ORACLE.feed('alive', alive=False)
                _restart_set(step="①②未生效，③adb 兜底（预检 which adb）")
                ok3, detail3 = _adb_open_deeplink(ENGINE_START_DEEPLINK, app)
                legs.append("adb:" + ("通" if ok3 else detail3[-60:]))
                if ok3:
                    # adb 腿预算窗：APP 收 scheme 后拉引擎要几秒（stop 收尾竞态宽容）
                    t_ad = time.time()
                    while time.time() - t_ad < 12.0:
                        if STATUS_ORACLE.probe():
                            STATUS_ORACLE.feed('alive', alive=True)
                            delivered = True
                            detail = "adb 腿生效（引擎探活确认）"
                            break
                        time.sleep(0.5)
        if not delivered:
            # 终宽限窗：三腿瞬时都未确认但 APP 侧拉起链可能迟到（stop 收尾/首启安装），
            # 再给 12s——窗内复活=成功收口，窗内仍死才真报丧。
            t_g = time.time()
            while time.time() - t_g < 12.0:
                if STATUS_ORACLE.probe():
                    STATUS_ORACLE.feed('alive', alive=True)
                    delivered = True
                    detail = "宽限窗生效（" + "；".join(legs) + "）"
                    break
                time.sleep(0.5)
        ok = delivered
        if not ok:
            raise RuntimeError(
                "start 腿失败（三腿均未确认送达 APP：桥/深链/adb）——" + " || ".join(legs)
                + "。若是浏览器开的控制页：把 APP 切到前台（或进面板页）即可由深链腿接手拉起")
        _restart_set(step="拉起链已触发（" + detail[:60] + "），等引擎探活")
        # ---- ④ 探活：HTTP 应答恢复 + 新 token 可用（最长 RESTART_ALIVE_TIMEOUT）----
        # vc116 修（23:06 取证）：原判据只认"任何 HTTP 应答（含 401）=活"——引擎刚起时
        # 3090 在听但 token 还是旧的（401）就判 alive→重启完成，可面板拿旧 token 访问
        # 是 401 →"重启完成但进不了 dsh"（李浩实测，停止再启动才正常=走全链现捕 token）。
        # 修复：probe() 通过后再读 runtime-url.json，用 _engine_token_probe 核验新 token
        # 有效（ok/3xx），否则继续等（直到 APP start 链 persistToken 刷新账本）。
        deadline = time.time() + RESTART_ALIVE_TIMEOUT
        alive = False
        _probe_seen = 0     # vc118：探活循环诊断打点（probe 状态×token 状态 每组合首次记录）
        _seen_combo = set()
        _bootlog_line("[vc118] _restart_worker ④段开始：RESTART_ALIVE_TIMEOUT=%.0fs ledger=%s"
                      % (RESTART_ALIVE_TIMEOUT, RUNTIME_URL_LEDGER))
        while time.time() < deadline:
            if STATUS_ORACLE.probe():
                tp = _token_probe_ledger()
                combo = ("probe_ok", tp)
                if combo not in _seen_combo:
                    _seen_combo.add(combo)
                    _bootlog_line("[vc118] 重启探活：端口活 × token=%s（第%d次 probe）" % (tp, _probe_seen + 1))
                _probe_seen += 1
                if tp == "ok":
                    STATUS_ORACLE.feed('alive', alive=True)
                    _bootlog_line("[vc118] 重启完成判据达成：端口活 × token ok（耗时 %.0fs）"
                                  % (RESTART_ALIVE_TIMEOUT - (deadline - time.time())))
                    alive = True
                    break
                if tp == "down":
                    STATUS_ORACLE.feed('alive', alive=False)
                elif tp == "no-ledger":
                    # 账本未刷新（APP 还没 persistToken）——端口在听即可，退化原判据，
                    # 不记死、不写"重启完成"后又不认账（下次迭代账本刷新即判 ok 收口）。
                    pass  # vc118：组合首次已打点，不再逐拍刷屏
            else:
                c2 = ("probe_dead", "")
                if c2 not in _seen_combo:
                    _seen_combo.add(c2)
                    _bootlog_line("[vc118] 重启探活：端口死（等引擎起）")
            time.sleep(2.0)
        if not alive:
            _bootlog_line("[vc118] 重启 ④段超时未达成：alive=False，probe_seen=%d combos=%s"
                          % (_probe_seen, sorted(_seen_combo)))
        if not alive:
            raise RuntimeError(
                f"拉起信号已发但引擎 {RESTART_ALIVE_TIMEOUT:.0f}s 内未恢复 HTTP 应答"
                f"（腿次：{'；'.join(legs)}；启动失败：看 APP boot_log/engine-boot.log 取证）")
        # ---- ⑤ 成功收尾：记账新 pid（等账本刷新再读，读不到不挡 ok）----
        new_pid = None
        for _ in range(20):
            new_pid = _engine_pid_from_ledger()
            if new_pid and new_pid != old_pid:
                break
            time.sleep(0.5)
        _restart_set(phase="done", step="引擎已重启",
                     new_pid=new_pid if new_pid != old_pid else None,
                     finished_ts=time.time())
    except Exception as exc:
        _restart_set(phase="error", step="重启失败", error=str(exc)[:400],
                     finished_ts=time.time())
    finally:
        try:
            RESTART_LOCK.release()
        except Exception:
            pass


def api_engine_restart():
    """POST /api/engine/restart：幂等重启自家引擎（仅 SELF_MODE）。
    运行中重复触发→ApiError(409, "restart in progress ...")；不排队不重入。
    引擎本来就不在=不拒绝，走"启动"语义（幂等）。"""
    if not SELF_MODE:
        return {"ok": False, "error": "restart 仅自家环境模式（%d）支持" % SELF_PANEL_PORT}
    # 幂等保护①：非阻塞抢锁，抢不到=有重启在途（worker 全程持锁）
    if not RESTART_LOCK.acquire(blocking=False):
        cur = dict(RESTART_STATE)
        raise ApiError('restart in progress（phase=%s：%s）'
                       % (cur.get("phase"), cur.get("step") or "进行中"), 409)
    STATUS_ORACLE.feed("stop", detail="停止实例信号")  # 案W：生命周期事件喂状态机
    # 幂等保护②（防御性）：锁自由但 phase 残留在途值=上次 worker 异常残账，同样拒绝
    cur = dict(RESTART_STATE)
    if cur.get("phase") in ("stopping", "stopped", "starting"):
        RESTART_LOCK.release()
        raise ApiError('restart in progress（phase=%s：%s）'
                       % (cur.get("phase"), cur.get("step") or "进行中"), 409)
    try:
        RESTART_STATE.clear()
        RESTART_STATE.update({"phase": "stopping", "step": "开始重启流程", "error": None,
                              "old_pid": None, "new_pid": None,
                              "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
                              "started_ts": time.time(), "finished_ts": None})
        STATUS_ORACLE.feed("restart", detail="重启流程开始")  # 案W：生命周期事件喂状态机
        threading.Thread(target=_restart_worker, daemon=True).start()
        return {"ok": True, "message": "重启流程已启动（stop→探死→交 APP 拉起→探活）",
                "state": dict(RESTART_STATE)}
    except Exception as exc:
        try: RESTART_LOCK.release()
        except Exception: pass
        _restart_set(phase="error", error=f"重启启动失败: {exc}")
        return {"ok": False, "error": f"重启启动失败: {exc}"}


def api_engine_restart_state():
    """GET /api/engine/restart/state：前端轮询用（phase/step/error/new_pid）。
    案F③（vc88-r1，12:33 实锤"报错弹出后引擎实际已拉起，弹窗不撤"）：error 态读端
    自愈——引擎探活已复活=状态过期，当场改判 done（带自愈标记），前端轮询下帧撤红字
    显示运行中。不改 worker 写路径（单写者纪律），只修读端口径。"""
    s = dict(RESTART_STATE)
    s["running"] = RESTART_STATE.get("phase") in ("stopping", "stopped", "starting")
    s["engine_alive"] = STATUS_ORACLE.probe(retries=1) if SELF_MODE else None  # 案W 收编
    if SELF_MODE:
        # 案W：探活事件喂状态机（读端口径）+投影双发
        STATUS_ORACLE.feed("alive", alive=s["engine_alive"])
        s["lifecycle"] = STATUS_ORACLE.snapshot()
    if (s.get("phase") == "error" and s.get("engine_alive")
            and RESTART_LOCK.acquire(blocking=False)):
        try:
            _restart_set(phase="done", step="引擎已重启（过期报错自愈：state 读端探活复活改判）",
                         error=None, finished_ts=time.time())
            s = dict(RESTART_STATE)
        finally:
            RESTART_LOCK.release()
    return {"ok": True, "restart": s}


def _engine_upgrade_active():
    """vc81 ②：引擎升级窗独占锁探活（只读，账本文件方案）。
    数据源=APP EngineManager 升级/快修还原窗内写的 engine-upgrade-active.json
    （落 rootfs 内 DSH_HOME=面板 proot 可读区，env-upgrade.json 同惯例；
    APP 侧 finally 必删；进程被杀留下的死账按 mtime 超时兜底——APP 升级窗上限
    20min，>25min 视为残留不拦，绝不永久锁死拉起）。
    返回 True=升级中；False=空闲；None=账本读不到（不拦）。"""
    p = "/root/.dsh-launch/engine-upgrade-active.json"
    try:
        st = os.stat(p)
        if time.time() - st.st_mtime > 25 * 60:
            return None  # 死账超时（升级窗 20min 上限已过=APP 侧没正常收锁）
        with open(p, "r", encoding="utf-8") as f:
            j = json.load(f)
        return bool(j.get("active"))
    except Exception:
        return None


def api_start(self=None):
    STATUS_ORACLE.feed("start", detail="启动实例信号")  # 案W：生命周期事件喂状态机
    if SELF_MODE:
        # vc45 ①→vc53：启停权交还 3091 只保留"停"；"起"回归 APP——vc53 拓扑拆分
        # （面板 proot 内 spawn 引擎=vc52 ptrace 死锁扳机，_self_engine_start 已改引导）。
        # 更新仍禁（rootfs 资产整包，npm in-place=错误手段）。
        # vc81 ②：升级窗拉起闸——APP 侧 EngineManager.upgradeActive 在跑时拒绝引导
        # 拉起（撞窗拉起=守卫重装旧版，npm 升级白做；面板禁用是引导、APP 拒绝是保险）。
        # 探活判据=rc.5 起引擎 /api/upgrade_active 端点；探活失败不挡（APP 没起来时
        # 引擎也不可能升级中——升级执行件是 APP 自己）。
        if _tcp_alive(SELF_ENGINE_PORT):
            return {"ok": False, "already_running": True, "self_mode": True,
                    "error": "自家环境引擎 %d 已在运行（无需启动）" % SELF_ENGINE_PORT}
        _up = _engine_upgrade_active()
        if _up is True:
            return {"ok": False, "self_mode": True, "upgrade_active": True,
                    "error": "引擎升级进行中，请勿拉起（升级完成后 APP 会自动重拉）"}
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
        # 红线复检：cmdline 必须是自家引擎特征（bin.js+port 自家引擎口），否则拒绝（绝不误杀）。
        pid = None
        try:
            pid = int(open(SELF_RUNTIME_PID).read().strip())
        except Exception:
            pid = None
        if not pid or pid <= 1 or pid == os.getpid():
            if _tcp_alive(SELF_ENGINE_PORT):
                return {"ok": False, "self_mode": True,
                        "error": "%d 在监听但 runtime.pid 无有效账——请经 APP 侧停止（EngineManager 链）" % SELF_ENGINE_PORT}
            return {"ok": True, "self_mode": True, "message": "自家引擎未运行（账与端口一致）"}
        cmd_now = proc_cmdline(pid) or ""
        ok_cmd = ("@deepseek-ai/dsh/lib/bin.js" in cmd_now
                  and re.search(r"--port[ =]%d\b" % SELF_ENGINE_PORT, cmd_now))
        if not ok_cmd:
            return {"ok": False, "self_mode": True,
                    "error": f"runtime.pid 记的 pid {pid} 不是 {SELF_ENGINE_PORT} 引擎特征（{cmd_trunc(cmd_now, 80)}），拒绝停止（红线）"}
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
                           "注意：停止将同时关闭管理页（%d 与引擎同一环境），重新拉起请打开 APP。" % SELF_PANEL_PORT}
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


# ===== vc91：面板侧 down/stale 自动重拉引擎（治本空缺闭环）=====
# ★★vc93 治本改版（dsh-click-enginekill 根因，2026-12-16）：自动重拉整体禁用。
# vc91 原口径（探到 down/stale 连续 2 次→自动 api_engine_restart()）被实测证伪为
# 误杀闭环：判活物理基础不稳（token 轮换 vs 账本重报窗口、超时偏短）时，401(stale)
# 也被当"引擎死"计数，前端六处 jfetch instance_url（进入/长按/刷新）每次都喂计数，
# 密集点「进入 DSH」凑满 2 次 → 无条件 SIGTERM/SIGKILL 杀掉账本里活着的引擎 pid，
# 且 start 腿拉不起 → 引擎净死亡。硬底线（lead 2026-12-16 定）：本轮交付后任何用户
# 前端动作都绝不能触发引擎 stop——故：
#   ①api_instance_url 全路径 allow_relaunch 默认 False（查询语义，永不喂 feed）；
#   ②_auto_relaunch_feed 保留计数与文案（观察能力），触发出口=永 no-op（D 条硬底线：
#     没有专用后台探活节拍前，宁可不自动修，也绝不自动杀）；
#   ③stale(401/403) 永远不当"引擎死"：只引导 APP 重报 token（engine-reannounce 深链）；
#   ④down 才可能进重拉链，且重拉前必须过 _engine_down_confirm 二次确认（B 条）。
_AUTO_RELAUNCH = {"n": 0, "last_fired": 0.0, "note": ""}
_AUTO_RELAUNCH_N = 2           # 连续 2 次 down/stale 判稳（防抖，间隔由调用方轮询节流）
_AUTO_RELAUNCH_COOLDOWN = 600  # 限次：10 分钟最多 1 次
_AUTO_RELAUNCH_SEEN_STALE = False  # 本轮是否见过 stale（stale 也应重拉：账本 token 过期）
_AUTO_RELAUNCH_DISABLED = True  # ★vc93：自动重拉总开关=False 时 feed 只计数不触发


def _engine_down_confirm():
    """B 条纵深防御：引擎"真死"二次确认（宽窗 + 双腿 HTTP 探）。

    判死一次不可信（慢应答/重启负载/线程抢占都会假阴性）。真死判据=在
    RESTART_STOP_TIMEOUT 级的宽窗内，_engine_http_alive(retries=2, timeout=3)
    连续两轮都无任何 HTTP 应答（含 401 也算活）。任一轮有应答=引擎活着。
    返回 True=确认真死（可进重拉链）；False=还活着（绝不 stop）。
    绝不因本函数去 stop 任何进程——它只读。"""
    # 第一轮：宽窗探活（retries=2 消抖，timeout=3s 放宽）
    if _engine_http_alive(timeout=3.0, retries=2):
        return False
    # 第二轮：再给一次机会（引擎若正在慢启动，这轮往往就起来了）
    time.sleep(1.5)
    if _engine_http_alive(timeout=3.0, retries=2):
        return False
    return True


def _request_runtime_reannounce():
    """B 条：stale(401/403) 时请 APP 重报 token——绝不 stop/重启引擎。

    401 只代表账本里的 token 过期（引擎重启后 token 轮换），引擎本身活着。
    正确修复=让 EngineManager 把当前 token 重新 announce 到面板账本。
    通道：桥 open 动词把 APP 带到前台（触发 APP 侧 announce/孤儿接管链），
    绝不携带任何 stop 语义。
    ★异步执行（fire-and-forget 后台线程）：_bridge_open_app 的 socket 连接最长
    可达十几秒，绝不能在进入 DSH 的查询路径里同步阻塞（jfetch 15s 兜底会被拖）。
    本函数立即返回，实际重报在后台跑，失败静默（不影响查询回执）。"""
    app = _restart_world_app()
    def _run():
        try:
            _bridge_open_app(app)
        except Exception:
            pass
    try:
        threading.Thread(target=_run, daemon=True).start()
    except Exception:
        pass

def _auto_relaunch_note(ar):
    """自动重拉状态 → 附在 error 文案后的一句人话（给前端/日志看按钮有没有真在修）。
    ★vc93：自动重拉已禁用，本函数只可能看到 triggered=False/disabled 的回执，
    不再产出"已自动触发"文案（保持兼容：入参异常时一律空串）。"""
    if not isinstance(ar, dict):
        return ""
    if ar.get("disabled"):
        return ""
    if ar.get("triggered"):
        return "（已自动触发第 %d 次引擎重拉：%s）" % (
            1, ar.get("note") or ("已交 APP 拉起链" if ar.get("ok") else "触发失败"))
    if ar.get("cooldown"):
        return "（自动重拉冷却中，%ds 后再试）" % ar.get("cooldown_left", 0)
    return ""

def _auto_relaunch_feed(state):
    """探活结果喂自动重拉判定（state: 'down'|'stale'|'ok'）。返回 None=本轮不触发；
    返回 dict 含触发结果（triggered/cooldown/note）。
    ★★vc93 治本（硬底线）：触发出口整体拆除——本函数只保留计数与文案观测，
    任何 state 都绝不再调 api_engine_restart()。理由：判活物理基础不稳时
    （token 轮换 vs 账本重报窗口、401≠引擎死、慢应答≠死），"自动判死自动重启"
    在用户密集点击场景退化为"点一下杀一次引擎"。恢复自动重拉的前提（后续批次）：
    ①专用后台探活节拍（唯一喂食源，前端动作永不喂）＋②down 二次确认＋③stale
    永不进链。当前无节拍，宁可禁用（D 条：no-op 保留计数）。"""
    global _AUTO_RELAUNCH_SEEN_STALE
    if state == "ok":
        _AUTO_RELAUNCH["n"] = 0
        _AUTO_RELAUNCH_SEEN_STALE = False
        return None
    if state == "stale":
        _AUTO_RELAUNCH_SEEN_STALE = True
    # down/stale 均计数（仅观测：供日志/回执看判死频率，不再触发任何动作）
    _AUTO_RELAUNCH["n"] += 1
    if _AUTO_RELAUNCH_DISABLED:
        # vc93 硬底线：触发出口拆除。连续判死达到阈值时只留痕一行（观测用），
        # 绝不 stop/绝不动引擎进程。计数不清零（保持判死连击可观测），直到 ok 归零。
        if _AUTO_RELAUNCH["n"] == _AUTO_RELAUNCH_N:
            # B 条纵深防御：即使将来恢复自动重拉，"重拉前二次确认引擎真死"也是硬前置。
            # 这里先跑一遍确认逻辑并留痕（观测：判断"判死"是真死还是慢一拍假阴性），
            # 仍不触发任何动作（disabled 恒 True）。
            try:
                _really_dead = not _engine_down_confirm()
            except Exception:
                _really_dead = None
            try:
                with open(LOG_FILE, "a", encoding="utf-8", errors="replace") as _f:
                    _f.write("\n[launcher " + time.strftime("%Y-%m-%d %H:%M:%S")
                             + "] [vc93-auto-relaunch] 引擎 %s 连续 %d 次判死（stale=%s，"
                             "二次确认真死=%s）——自动重拉已禁用（vc93 治本），仅观测不动作\n"
                             % (SELF_ENGINE_PORT, _AUTO_RELAUNCH["n"],
                                _AUTO_RELAUNCH_SEEN_STALE, _really_dead))
            except Exception:
                pass
        return None
    # ——以下原触发链已死代码化（_AUTO_RELAUNCH_DISABLED 恒 True 不可达，留档备查）——
    if _AUTO_RELAUNCH["n"] < _AUTO_RELAUNCH_N:
        return None
    return None


# ===== 件C（2026-12-07 重启反馈链修复）：引擎半死侦测（TCP 通但 HTTP 无响应）=====
# 移植自 selftest 壳 vc32 ③（apps/selftest/apk/assets/rootfs/launcher.py L972-1047）：
# 3090 挂起案（vc41 ③ 挂账）形态=TCP LISTEN 在但 HTTP 零应答（event loop 冻死）。
# ★生产版口径：只检测+显性出口，绝不自动触发修复链（自动=无预警重启引擎，生产稳定优先）——
# 回执带 deep_link 字段，前端出红色横幅+按钮，人工点了才跳 aiyayi://engine-start。
_HALFDEAD = {"n": 0, "fired_at": 0}
_HALFDEAD_N = 3           # 连续 3 次（控制页 3s 自动刷新≈9s 内判定；未勾选时手动刷新驱动）
_HALFDEAD_COOLDOWN = 120  # 触发留痕后 120s 冷却（防 launcher 日志连环刷）

def _engine_http_probe():
    """HTTP 层探 3090（区别于 _tcp_alive）：带超时 GET，任何 HTTP 应答（含 401 门）=活；
    TCP 通但 read 超时=半死形态主信号。返回 'ok' | 'halfdead' | 'down'。"""
    if not _tcp_alive(SELF_ENGINE_PORT, 1.0):
        return "down"
    try:
        import http.client as _hc
        _c = _hc.HTTPConnection("127.0.0.1", SELF_ENGINE_PORT, timeout=3.5)
        _c.request("GET", "/")
        _r = _c.getresponse()
        _r.read()
        _c.close()
        return "ok"   # 任何状态码（401/303/200）都=HTTP 栈活
    except Exception:
        return "halfdead"   # TCP 通但 HTTP 无应答

def engine_halfdead_check():
    """进 api_status 调用：半死计数+判定（只检测留痕，动作全在人工按钮）。"""
    st = _engine_http_probe()
    if st != "halfdead":
        _HALFDEAD["n"] = 0
        return {"halfdead": False, "n": 0, "probe": st, "deep_link": None}
    _HALFDEAD["n"] += 1
    fired = False
    if _HALFDEAD["n"] >= _HALFDEAD_N and (time.time() - _HALFDEAD["fired_at"]) > _HALFDEAD_COOLDOWN:
        _HALFDEAD["fired_at"] = time.time()
        fired = True
        try:   # 留痕：launcher 日志一行（launcher.out 里可 grep halfdead）
            with open(LOG_FILE, "a", encoding="utf-8", errors="replace") as _f:
                _f.write("\n[launcher " + time.strftime("%Y-%m-%d %H:%M:%S") + "] [halfdead] 3090 半死判定（TCP通/HTTP超时x" + str(_HALFDEAD["n"]) + "）——出口=控制页「点此修复」按钮（aiyayi://engine-start）\n")
        except Exception:
            pass
    return {"halfdead": _HALFDEAD["n"] >= _HALFDEAD_N, "n": _HALFDEAD["n"],
            "fired": fired, "cooldown_left": max(0, int(_HALFDEAD_COOLDOWN - (time.time() - _HALFDEAD["fired_at"]))),
            "probe": st, "deep_link": "aiyayi://engine-start"}



def api_status():
    reap_active()
    cfg = load_config()
    _up = _engine_upgrade_active()  # vc81 ①②：锁态现查一次（True=升级中/None=账本读不到）
    # 案N（vc93，李浩 14:43"引擎状态至少要和进入按钮的拦截状态一致"）：单源探活字段
    # ——磁贴/状态行/进入按钮拦截全部以 _engine_http_alive 为准（与案F restart state
    # 同一函数），杜绝"账本运行中但 HTTP 未起"的两套判据分叉。
    _eng_alive = STATUS_ORACLE.probe(retries=1) if SELF_MODE else None  # 案W：唯一探活入口收编
    if SELF_MODE:
        STATUS_ORACLE.feed("alive", alive=_eng_alive)  # 案W：探活事件喂状态机（读端口径）
    return {
        "ok": True,
        "engine_alive": _eng_alive,  # 旧字段兼容保留（双发）
        "lifecycle": STATUS_ORACLE.snapshot() if SELF_MODE else None,  # 案W：状态机投影（新字段）
        "launcher": {
            "version": LAUNCHER_VERSION,
            "self_mode": SELF_MODE,          # 案Y①：重启钮判定单源（JS 写死 3091 退役）
            "engine_port": SELF_ENGINE_PORT,  # 案Y②：探活/显示端口单源
            "panel_port": cfg.get("panel_port", DEFAULT_CONFIG["panel_port"]),
            "dir": LAUNCHER_DIR,
            "pidfile": PIDFILE_PATH,
            "log_file": LOG_FILE,
            "python": PYTHON_BIN,
            "launcher_pid": os.getpid(),
        },
        "instance": instance_status(),
        "engine_watch": engine_watch_info(cfg),
        "engine_halfdead": engine_halfdead_check(),   # 件C：半死侦测（TCP通/HTTP超时×3→前端红色横幅，人工点按钮才走修复链）
        # vc81 ①②：升级锁态透传（前端禁「启动实例」按钮+进度面板轮询的判定源）
        "upgrade_lock": {"active": _up is True, "unknown": _up is None},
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
        # vc54 ②③：APP EngineLog 镜像（rootfs 内 DSH_HOME——APP 拉起/看门狗/换代关键行
        # 双通道口径的 proot 可读份；前两处 jsonl 在位时优先，此处兜底围观）
        "/root/.dsh-launch/launcher-wd.log",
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


def _localpack_ledger_read():
    """vc82：导入进度账本读取（APP 侧 localpack-active.json 三落点）。
    数据语义：active=true=导入进行中（phase/done/total 实时）；active=false=收尾定格
    （ts=收尾时刻，前端据 started_ts 算总耗时）。mtime>30min 视为 APP 被杀残账，
    照常返回但置 stale=true（前端当已结束渲染，防永久转圈）。"""
    import os as _os
    candidates = [
        "/root/.dsh-launch/localpack-active.json",      # panel-ledger bind 位（主）
        "/sdcard/1/dsh/localpack-active.json",           # 巡检位
        "/storage/emulated/0/Android/data/com.aiyayi.launcher/files/localpack-active.json",
    ]
    for p in candidates:
        try:
            st = _os.stat(p)
            if time.time() - st.st_mtime > 30 * 60:
                return {"ok": True, "ledger": None, "stale": True, "source": p}
            with open(p, "r", encoding="utf-8") as f:
                j = json.load(f)
            return {"ok": True, "ledger": j, "stale": False, "source": p}
        except FileNotFoundError:
            continue
        except Exception:
            continue
    return {"ok": True, "ledger": None, "stale": False, "source": None}


def api_import_state():
    """vc82：本地导入进度状态（面板导入页进度卡数据源）。
    返回 {ok, active, phase, done, total, note, started_ts, ended_ts, source}；
    账本不存在={active:False}（空闲态）。"""
    j = _localpack_ledger_read()
    led = j.get("ledger")
    if not led:
        return {"ok": True, "active": False, "stale": j.get("stale", False),
                "source": j.get("source")}
    return {
        "ok": True,
        "active": bool(led.get("active")),
        "stale": j.get("stale", False),
        "phase": led.get("phase", ""),
        "done": led.get("done", 0),
        "total": led.get("total", 0),
        "note": led.get("note", ""),
        "started_ts": led.get("started_ts", 0),
        "ended_ts": led.get("ts", 0),
        "source": j.get("source"),
    }


# ======================================================================
# 5.4 「进入 DSH」动态地址（vc35 修复批：v0.5.7 commit cde189b 误删 def 行，
#     函数体成了 api_boot_log 后面的不可达死代码，路由 404→500 已实测）。
#     函数体从 git 759a7d6 原样回归。
# ======================================================================

# vc40 ①：runtime-url 账本改为 proot 内本地文件（APP 自报家门 POST /api/runtime_announce
# 写入；/sdcard 与 external 双落点权限根坐实已废，两头堵死不留死代码）。
# 2026-12-31 修（账本撞车·李浩确认 a）：账本文件按面板口隔离——生产(3091)/自测(3093)
# 两壳同 bind 引擎 rootfs workspace，曾共写一份 runtime-url.json 互相顶掉对方的
# engine token（实锤：自测读到生产 3090 token → "环境未拉起"/3090 假活两病同根）。
# 隔离名=runtime-url-<panel_port>.json；旧 runtime-url.json 读兜底保留（旧包平滑过渡），
# 写只落新名（不再污染对方）。
RUNTIME_URL_LEDGER = LAUNCHER_DIR + "/runtime-url-%d.json" % SELF_PANEL_PORT
RUNTIME_URL_LEDGER_LEGACY = LAUNCHER_DIR + "/runtime-url.json"
_RUNTIME_MEM = {"data": None}   # 内存缓存（账本文件读失败的降级源）


def api_runtime_announce(body):
    """vc40 ①：APP EngineManager 拉起成功后自报家门（port/token）。
    写 proot 内本地账本 + 内存缓存。零落日志（token 值不进任何日志）。"""
    if not isinstance(body, dict):
        raise ApiError("请求体必须是 JSON 对象")
    port = int(body.get("port") or SELF_ENGINE_PORT)
    token = str(body.get("token") or "")
    if port != SELF_ENGINE_PORT:
        raise ApiError("port 必须是 %d（自家引擎口）" % SELF_ENGINE_PORT)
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


_IDENTITY_LOGGED = {"done": False}
def _log_identity_once():
    """2026-12-31 终验取证：一次面板进程只打一行自身身份（文件路径+sha 前 12 位）
    进 boot-log——杜绝"到底加载了哪个 launcher.py"悬案（vc142-147 五版通道断裂
    的定位成本教训）。_bootlog_line 在后方定义，故延迟到首次调用。"""
    if _IDENTITY_LOGGED["done"]:
        return
    _IDENTITY_LOGGED["done"] = True
    try:
        import hashlib
        with open(os.path.abspath(__file__), "rb") as f:
            sha = hashlib.sha256(f.read()).hexdigest()[:12]
        _bootlog_line("[20261231][launcher-identity] file=%s sha256=%s panel_port=%d"
                      % (os.path.abspath(__file__), sha, SELF_PANEL_PORT))
    except Exception:
        pass

def _mig_runtime_url():
    """读自家环境实时地址（vc40 ①）：账本文件→内存缓存→None。
    alive=TCP connect 自家引擎口实测（账本可能过期：token 换代/引擎死时 APP 会重报）。"""
    _log_identity_once()
    d = None
    try:
        with open(RUNTIME_URL_LEDGER, "r", encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        # 隔离账本读不到时兜底读旧名（旧包遗留；旧名可能被生产壳污染成 3090——
        # 只在内容 port==SELF_ENGINE_PORT 时采信，3090 内容一律不认）
        try:
            with open(RUNTIME_URL_LEDGER_LEGACY, "r", encoding="utf-8") as f:
                _legacy = json.load(f)
            if int(_legacy.get("port") or 0) == SELF_ENGINE_PORT:
                d = _legacy
        except Exception:
            pass
    if d is None:
        d = _RUNTIME_MEM.get("data")
    if d is None:
        # 2026-12-31 修（空窗兜底·李浩确认）：三源皆空时读 APP 权威账本
        # /sdcard/1/dsh/runtime-url-selftest.json（APP EngineManager token 捕获即写，
        # 比 announce 更早更稳——announce 依赖面板 HTTP 先起，且本 proot 内存缓存
        # 不跨进程）。只认 port==SELF_ENGINE_PORT，3090/他壳内容一律不认。
        # 双路径兜底（2026-12-31 终验实锤）：identity 行证明面板可写 /sdcard/Download/DSH-Go
        # （boot-log 同目录），但 /sdcard/1/dsh 对面板 uid 不可读（FUSE 授权差异）——
        # 两处都试，先 1/dsh（引擎侧可读正本）后 Download（面板实测可读）。
        for _p in ("/sdcard/1/dsh/runtime-url-selftest.json",
                   "/sdcard/Download/DSH-Go/runtime-url-selftest.json"):
            try:
                with open(_p, "r", encoding="utf-8") as f:
                    _app = json.load(f)
                if int(_app.get("port") or 0) == SELF_ENGINE_PORT and _app.get("token"):
                    d = _app
                    break
            except Exception:
                continue
    if d is None:
        return None
    port = int(d.get("port") or SELF_ENGINE_PORT)
    d = dict(d)
    # 2026-12-31 修（李浩确认）：账本 alive 判据 TCP 1.2s→HTTP 同源口径——TCP 在挂起态
    # 被内核 backlog 代答=假活，与 APP/状态行的 HTTP 口径分叉是"全绿进控制页却报
    # 引擎没起"的根因之一。HTTP 任何应答（含 401）=活，3s 超时。
    # 2026-12-31 终验实锤（vc149 仍失败定位）：面板对引擎的**首连**稳定慢/超时
    # （冷连接 3s 窗不够），retries=0 单探即判 alive=false → 兜底账本被白白作废。
    # STATUS_ORACLE（retries=1）一直成功=第二探成功——首连慢、重试通的模式实锤。
    # 与 token 探测 8.9s 慢应答同族（首连开销）。补 retries=1 消抖。
    d["alive"] = _engine_http_alive(port, timeout=3.0, retries=1)
    return d


# 2026-12-31 修 A（李浩批准·"后端忙"根治）：instance_url 结果 TTL 缓存——
# token 探测实测 10-20s 且引擎串行排队，前端 7 处调用点+3s 轮询会把引擎请求
# 队列堆爆（status 也被拖过 15s abort → "后端忙"）。缓存策略：ok 结果 60s、
# down/rotating/stale 30s、其它 10s；缓存期内直接返回上次结果，不重探。
# token 轮换场景由 rotating 分支+APP announce 重报自然刷新缓存键（url 变则缓存 miss）。
_IU_CACHE = {"key": None, "ts": 0.0, "resp": None}
_IU_TTL = {"ok": 60.0, "neg": 30.0, "other": 10.0}

def _iu_cache_get(key):
    import time as _t
    c = _IU_CACHE
    if c["key"] != key or c["resp"] is None:
        return None
    age = _t.time() - c["ts"]
    resp = c["resp"]
    if resp.get("ok") is True:
        ttl = _IU_TTL["ok"]
    elif resp.get("token_state") in ("down", "rotating", "stale"):
        ttl = _IU_TTL["neg"]
    else:
        ttl = _IU_TTL["other"]
    return resp if age <= ttl else None

def _iu_cache_put(key, resp):
    import time as _t
    _IU_CACHE["key"] = key
    _IU_CACHE["ts"] = _t.time()
    _IU_CACHE["resp"] = resp

def api_instance_url(target=None, allow_relaunch=False):
    """「进入 DSH」/「绑定 Remote 账号」/「朗读」用的动态地址：从实例日志解析最新 token 拼 URL。

    ★2026-12-31 修 A：入口即查 TTL 缓存（ok 60s / 负结果 30s / 其它 10s）——token
    探测单次 10-20s 且引擎串行，无缓存时前端 3s 轮询+7 调用点会把引擎堆爆
    （"后端忙"实锤）。缓存键含 target/allow_relaunch，语义隔离。

    ★★vc93 治本（dsh-click-enginekill 根因）：本函数默认是**纯只读查询**
    （allow_relaunch=False）——判 stale/down 只返回 ok:false + 引导文案，
    绝不喂 _auto_relaunch_feed，绝不 stop/restart 引擎。前端全部六处
    jfetch('/api/instance_url')（进入 DSH/标签渲染/长按/刷新/iframe 换址/tabActivate）
    一律走默认 False 路径。只有"专用后台探活节拍"（当前未启用）才显式传 True。
    实现选型说明：选了**默认 False 的参数**而非"前端统一加 ?noauto=1"——
    理由：①默认安全（漏改任一调用点也不会误杀，改动最小）；②路由层无新分支；
    ③参数名与语义直白，日后恢复自动重拉时只有节拍处显式 True，易审计。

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
    _ck = "t:%s|rl:%s" % (target, allow_relaunch)
    _hit = _iu_cache_get(_ck)
    if _hit is not None:
        return _hit
    _resp = _api_instance_url_impl(target=target, allow_relaunch=allow_relaunch)
    try:
        _iu_cache_put(_ck, _resp)
    except Exception:
        pass
    return _resp

def _api_instance_url_impl(target=None, allow_relaunch=False):
    if target is None:
        # vc37 默认分支：3090 优先（终局口径=「我们的实例」=迁移后自家环境）。
        # runtime-url.json（APP EngineManager 落盘的权威 token 源）活着→runtime-preferred；
        # 否则回落 managed 口径并带 runtime_alive=false（前端引导「先拉起环境」）。
        # vc68（李浩 16:03 回访案）：面板重启窗口账本未就绪=真空常态——3090 活时主动等账
        # （launcher-patch/APP 重报通常几秒内），最多 12s×2s；期间账本就绪即直通，不等死。
        rt = _mig_runtime_url()
        if not (rt and rt.get("alive") and rt.get("running") and rt.get("token")) \
                and _tcp_alive(SELF_ENGINE_PORT, 1.2):
            for _ in range(6):
                time.sleep(2.0)
                rt = _mig_runtime_url()
                if rt and rt.get("alive") and rt.get("running") and rt.get("token"):
                    break
        if rt and rt.get("alive") and rt.get("running") and rt.get("token"):
            # ★2026-12-16（agent-5 根因）：账本 token 可能已过期——引擎每次重启都
            # 轮换 token，账本留旧值时面板"自认知有效"实际 401（进 DSH unauthorized）。
            # 这里真发一次带 token 的请求核验：stale=账本过期（引导重报/重拉起），
            # down=引擎没应答（走未拉起引导）；只有 ok 才当真有效地址返回。
            _tp = _engine_token_probe(rt["url"])
            # vc94 留痕：面板实际读到的账本 URL + 判活结果（token 打码，消 down 残留疑点）
            _bootlog_line("[vc94][token-probe] branch=default rt_url=%s tp=%s" %
                          (_mask_url_token(rt.get("url", "")), _tp))
            if _tp == "stale":
                # 2026-12-31 修①（李浩确认）：stale≠引擎死。判 stale 后先对引擎口现探
                # HTTP（3s 口径）——引擎活=只是 token 轮换窗，不报"引擎没起/token 失效"，
                # 改报"token 轮换中"并等服务端 2s 自动重试一次（账本可能已重报）。
                if _engine_http_alive(SELF_ENGINE_PORT, timeout=3.0):
                    for _ in range(1):
                        time.sleep(2.0)
                        rt2 = _mig_runtime_url()
                        if rt2 and rt2.get("token") and _engine_token_probe(rt2["url"]) == "ok":
                            return {"ok": True, "url": rt2["url"], "token": rt2["token"],
                                    "source": "runtime-preferred", "runtime_alive": True,
                                    "port": rt2.get("port", SELF_ENGINE_PORT)}
                    _bootlog_line("[20261231][stale-alive] 引擎 HTTP 活但账本 token 仍 stale——报轮换中，不报没启动")
                    return {"ok": False, "runtime_alive": True, "token_state": "rotating",
                            "port": SELF_ENGINE_PORT, "self_mode": True,
                            "error": ("引擎在运行，但访问令牌正在轮换（引擎重启后 APP 重报中）"
                                      "——几秒后自动恢复，稍候再点「进入 DSH」")}
                # 引擎 HTTP 也不通=真没起，维持原 stale 引导文案
                # vc93 B 条：401/403=token 过期≠引擎死，绝不喂自动重拉、绝不 stop。
                # 只请 APP 重报 token（桥 open 触发 announce 链，不携带 stop 语义）。
                _ar = None
                if allow_relaunch:
                    _ar = _auto_relaunch_feed("stale")  # 仅专用节拍（当前无）才会走到
                try: _request_runtime_reannounce()
                except Exception: pass
                return {"ok": False, "runtime_alive": "stale", "port": rt.get("port", SELF_ENGINE_PORT),
                        "token_state": "stale", "self_mode": True,
                        "auto_relaunch": _ar,
                        "error": ("账本里的引擎 token 已失效（引擎重启后 token 轮换，账本留的是旧值）"
                                  "——已请 APP 重报门牌，稍候再点进入；或在 APP 点「拉起环境」"
                                  + (_auto_relaunch_note(_ar) if _ar else ""))}
            if _tp == "down":
                # 2026-12-31 修③：down 判死前二次现探 HTTP——单次网络抖动不再误报
                # "引擎没起"（与 APP 侧 vc142 二次确认同思路）。
                if _engine_http_alive(SELF_ENGINE_PORT, timeout=3.0):
                    _bootlog_line("[20261231][down-alive] token 探 down 但引擎 HTTP 活——按轮换中处理")
                    return {"ok": False, "runtime_alive": True, "token_state": "rotating",
                            "port": SELF_ENGINE_PORT, "self_mode": True,
                            "error": ("引擎在运行，但访问令牌尚未就绪（重启后 APP 重报中）"
                                      "——稍候再点「进入 DSH」")}
                # vc93 B 条：down=无 HTTP 应答。纯查询路径（allow_relaunch=False）只出文案，
                # 绝不喂 feed、绝不 stop。只有专用节拍（当前无）且二次确认真死才尝试重拉。
                _ar = None
                if allow_relaunch:
                    if _engine_down_confirm():
                        _ar = _auto_relaunch_feed("down")
                return {"ok": False, "runtime_alive": False, "port": rt.get("port", SELF_ENGINE_PORT),
                        "token_state": "down", "self_mode": True,
                        "auto_relaunch": _ar,
                        "error": "自家引擎 %d 无 HTTP 应答（账本在但引擎没起）——在 APP 点「拉起环境」"
                                 % SELF_ENGINE_PORT + (_auto_relaunch_note(_ar) if _ar else "")}
            return {"ok": True, "url": rt["url"], "token": rt["token"],
                    "source": "runtime-preferred", "runtime_alive": True,
                    "port": rt.get("port", SELF_ENGINE_PORT)}
        if rt is None and _tcp_alive(SELF_ENGINE_PORT, 1.2):
            # vc40 ①：账本空+引擎端口活=面板重启后账本丢失（等 APP 重报/用户重拉）
            return {"ok": False, "runtime_alive": "unknown", "port": SELF_ENGINE_PORT,
                    "error": ("自家引擎 %d 在运行但面板没有它的地址账本（面板口 %d 可能刚重启）"
                              "——等 APP 重报，或在 APP 重新拉起一次"
                              % (SELF_ENGINE_PORT, SELF_PANEL_PORT))}
        if SELF_MODE:
            # vc42 ②（李浩拍板：APP 全面切断 308x 兜底）：自家面板 runtime 不可用=如实报，
            # 绝不静默回落 3081 受管实例（旧世界入口不进 APP 可达面）
            return {"ok": False, "runtime_alive": False, "port": SELF_ENGINE_PORT, "self_mode": True,
                    "error": "自家环境未拉起（%d 无监听）——在 APP 点「拉起环境」后再进 DSH" % SELF_ENGINE_PORT}
        base_res = _api_instance_url_managed()
        if isinstance(base_res, dict):
            base_res["runtime_alive"] = False
        return base_res

    if target == "runtime":
        # vc55：先读 runtime-url.json 权威账本（APP 自报家门的真 token 源）。旧
        # instance.log 正则口径永远落空——v0.5.8 脱敏闸门把日志里的 token 行写成
        # 打码字面量，正则抠不出明文（假阴性根因）。
        _rt = _mig_runtime_url()
        if _rt and _rt.get("token"):
            if _rt.get("alive"):
                # ★2026-12-16（agent-5 根因）：账本 token 可能已过期（引擎重启轮换，
                # 账本留旧值→401 unauthorized）。真发一次带 token 请求核验。
                _tp = _engine_token_probe(_rt["url"])
                # vc94 留痕：target=runtime 分支实际读到的账本 URL + 判活结果（token 打码）
                _bootlog_line("[vc94][token-probe] branch=runtime rt_url=%s tp=%s" %
                              (_mask_url_token(_rt.get("url", "")), _tp))
                if _tp == "stale":
                    # vc93 B 条：stale≠引擎死，绝不 stop。只请 APP 重报。
                    _ar = None
                    if allow_relaunch:
                        _ar = _auto_relaunch_feed("stale")
                    try: _request_runtime_reannounce()
                    except Exception: pass
                    return {"ok": False, "target": "runtime", "runtime_alive": "stale",
                            "token_state": "stale", "port": _rt.get("port", SELF_ENGINE_PORT),
                            "auto_relaunch": _ar,
                            "error": ("账本引擎 token 已失效（引擎重启后轮换，账本留旧值）"
                                      "——已请 APP 重报门牌，稍候再点；或在 APP 点「拉起环境」重新自报门牌")}
                if _tp == "down":
                    # vc93 B 条：down 查询路径只文案；仅专用节拍+二次确认真死才尝试重拉。
                    _ar = None
                    if allow_relaunch:
                        if _engine_down_confirm():
                            _ar = _auto_relaunch_feed("down")
                    return {"ok": False, "target": "runtime", "runtime_alive": False,
                            "token_state": "down", "port": _rt.get("port", SELF_ENGINE_PORT),
                            "auto_relaunch": _ar,
                            "error": "runtime-url.json 有账本但 %d 无 HTTP 应答（引擎未拉起）——在 APP 点「拉起环境」" % SELF_ENGINE_PORT}
                return {"ok": True, "target": "runtime",
                        "url": _rt["url"], "token": _rt["token"],
                        "source": "runtime-url", "runtime_alive": True,
                        "port": _rt.get("port", SELF_ENGINE_PORT)}
            return {"ok": False, "target": "runtime", "runtime_alive": False,
                    "port": _rt.get("port", SELF_ENGINE_PORT),
                    "error": "runtime-url.json 有账本但 %d 无监听（引擎未拉起或已退出）——在 APP 点「拉起环境」" % SELF_ENGINE_PORT}
        # 账本缺失/无 token→先看 3090 实活（vc67 诚实文案：面板重启窗口账本未就绪是
        # 常态真空，如实报"在运行但账本未就绪"，不再误导用户去点「拉起环境」）。
        if _tcp_alive(SELF_ENGINE_PORT, 1.2):
            return {"ok": False, "target": "runtime", "runtime_alive": "unknown",
                    "port": SELF_ENGINE_PORT,
                    "error": "引擎 %d 在运行，但地址账本未就绪（面板刚重启）——稍候几秒再点朗读" % SELF_ENGINE_PORT}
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
            if (":%d/" % SELF_ENGINE_PORT) not in u and (":%d?" % SELF_ENGINE_PORT) not in u:
                continue
            m = re.search(r"[?&]token=([A-Za-z0-9_.\-]+)", u)
            if m:
                toks.append(m.group(1))
        if toks:
            return {"ok": True, "target": "runtime",
                    "url": f"http://127.0.0.1:{SELF_ENGINE_PORT}/?token={toks[-1]}", "token": toks[-1],
                    "source": "runtime-log"}
        return {"ok": False, "target": "runtime",
                "error": "新环境未拉起或日志无 %d token 行（先在 APP 里点「拉起环境」）" % SELF_ENGINE_PORT}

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
                continue  # 权限/瞬时消失：跳过（2026-11-30 实测 proot 可遇 PermissionError，
                          # 不设防会让 /api/migrate/instances 整页 500——vc52 分层批加固）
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
        # 2026-11-30 平移批③：旧世界角色命名（dsh-app 枚举实例非自家环境）——3081 运行位
        # 一律标 self_mode=false；未标=旧 APP 兼容（识别不到标志的旧实现按旧口径处理）。
        inst["self_mode"] = False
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


def _mig_last_import_evidence():
    """vc41 ④（对齐自测壳 vc40）：APP 侧证据回显——读最近导入黑匣子
    （aiyayi-mig-result-*.json，MigImporter 每轮导入都写）与最近拉起闸门判定
    （aiyayi-panel-gate.json，startPanel 每次覆盖写），挑关键字段回显给
    /api/migrate/status 消费方（导入链生效性/闸门/触发源一眼可查；热修排障用）。
    路径口径：panel proot 只 bind /sdcard 整层，APP external dir 在
    /sdcard/Android/data/<包名>/files/——filesDir 内部路径（/data/user/0/...）
    guest 不可见。包名按 SELF_PANEL_PORT 判（_restart_world_app 同源逻辑）。
    读不到/坏 JSON 返回 None（端点降级为无 evidence 字段，不报错；字段向后兼容）。"""
    try:
        app = _restart_world_app()
    except Exception:
        app = "com.aiyayi.launcher"
    base = "/sdcard/Android/data/" + app + "/files"
    out = {}
    try:
        cands = sorted(glob.glob(os.path.join(base, "aiyayi-mig-result-*.json")))
        if cands:
            with open(cands[-1], "r", encoding="utf-8") as f:
                j = json.load(f)
            out["import"] = {
                "file": os.path.basename(cands[-1]),
                "ts": j.get("ts"),
                "package": j.get("package"),
                "ok": j.get("ok"),
                "error": j.get("error"),
                "counts": j.get("counts"),
                "hotfixFlag": j.get("hotfixFlag"),
                "gateDecision": j.get("gateDecision"),
                "hotfix_sha256": j.get("hotfix_sha256"),
                "triggerSource": j.get("triggerSource"),
            }
    except Exception:
        pass
    try:
        gp = os.path.join(base, "aiyayi-panel-gate.json")
        if os.path.isfile(gp):
            with open(gp, "r", encoding="utf-8") as f:
                out["gate"] = json.load(f)
    except Exception:
        pass
    return out or None


def api_migrate_status():
    """GET /api/migrate/status：打包状态轮询（包路径/sha256/manifest 路径；凭证值零）。
    vc41 ④：附 APP 侧证据 import_evidence（最近导入黑匣子 hotfixFlag/gateDecision/
    triggerSource/hotfix_sha256 + 最近拉起闸门 gate——导入链生效性与闸门判定回显，
    排障不再抓瞎；读不到时无此字段，向后兼容）。"""
    st = {"ok": True, "state": _mig_state_snapshot()}
    ev = _mig_last_import_evidence()
    if ev is not None:
        st["import_evidence"] = ev
    return st


# ======================================================================
# vc42 备份/还原（2026-12-09 李浩定案「DSH 配合备份还原」）：备份=把当前
# DSH 配置导出成迁移包（结构同现役 aiyayi-mig-pack-*.tar.gz：顶层目录/
# README.md + root/ → $DSH_HOME + src/dsh-aiyayi-model → 真仓副本），
# 落正位 /sdcard/aiyayi/backup/dsh-config/；还原=列包+解包落位+软链重放。
# 与 vc35 老实例迁移链的关系：结构同源（root/ 映射不变），但执行层自洽——
# 原 mig_pack.py（MIG_PACK_SCRIPT 指向 /root/workspace/aiyayi-launcher/
# tools/mig_pack.py）已不存在，/api/migrate/run 通道废弃不动；本段自带
# 打包/落位实现，proot 内 panel 直接读写 /sdcard（bind 挂载）。
# 旧包轮换：同日只留最新（后缀 -rN 递增绝不覆盖既有包）。
# 2026-12-16 范围收窄（李浩口径）：备份/还原只含三样——插件本体(node_modules 实体)、
# 插件配置、dsh 加载配置(cordis.yml/cordis.patch.yml/package.json)；凭据/运行时件
# (.credentials.yaml/channel-pack/dumate state/openai-gateway/runtime token)一律不进包、
# 不还原。治还原覆盖凭据→引擎 token 与面板账本错位→unauthorized。
# ======================================================================

BK_ROOT = "/sdcard/aiyayi/backup/dsh-config"

# vc83（2026-12-13 工作区流水线单）：用户存储侧工作区根——与 APK 侧 GuestSetup.USER_WS_ROOT
# 同值双保险（APK ensureUserWorkspace 每次引擎启动先建；面板 startup 段第二道，容忍已存在）。
# 工作区默认落此目录由 ai.patch.yml workspace-controller 段声明（拼法经 dump-config-schema
# 实锤：documentsDirectory 为该插件 config 顶层键）。
USER_WS_ROOT = "/sdcard"  # vc116：documentsDirectory=/sdcard（与 APK GuestSetup 同改；默认工作区=/sdcard/deepseek-harness/default-workspace）
_BK_STAGING = "/tmp/aybk-staging"          # 打包暂存（/tmp，重启即清）
BK_APPLY_LOCK = threading.Lock()
_BK_APPLY_LAST = {"state": None}           # 最近一次还原结果（GET 读取）
_BK_APPLYING = {"on": False}

_BK_ROOT_MEMBERS = [  # root/ 侧收集白名单（三样口径：插件本体+插件配置+dsh 加载配置全在 profiles 树）
    "profiles",
]
_BK_ROOT_EXCLUDES = {"pnpm-workspace.yaml.tmp*", "*.pre-bk-*", "*.tmp",
                     "*.bak-*"}  # 凭据/运行时件由 _bk_is_credential_path 统一挡；node_modules 实体照收(自带完整包跳 pnpm install)


def _bk_is_credential_path(rel):
    """备份/还原共用判据：相对 DSH_HOME 的路径是否命中凭据/运行时敏感件。
    三样口径之外的凭据一律不进包、不还原（老包含凭据时还原端同样拒收，保现场原样）。
    命中=顶层目录/文件为凭据正本宿主，或路径内带 credentials 段。"""
    r = rel.replace("\\", "/").lstrip("./")
    base = r.split("/")[0]
    # 只看首段（凭据正本相对 DSH_HOME 恒在顶层）。★不能用 "credentials" in r 子串——
    # 插件本体里有 node_modules/dsh-aiyayi-model/src/credentials.js 等合法源码文件，
    # 子串判据会误杀插件本体、破坏三样还原。
    return base in (".credentials.yaml", "channel-pack", "dumate-provider",
                    "openai-gateway", "credentials", ".mig-pending")
# vc66 宽名（2026-12-09 李浩定案：文件名带实例特征段，防不同 DSH 导出重名混淆）：
# aiyayi-mig-pack-YYYYMMDD-config[-特征[-rN]].tar.gz；特征=panel/selftest（两壳自报）
# 或 hostname/端口等外部 DSH 自报段；-rN=同日同特征防覆盖递增。
_BK_NAME_RE = re.compile(r"^aiyayi-mig-pack-\d{8}-config(?:-[A-Za-z0-9.\u4e00-\u9fff]+)*\.tar\.gz$")
# 本机实例特征（李浩 13:26 分层口径：同机三/四实例 hostname 全同，实例身份名才是
# 可区分特征——生产壳=panel、自测壳=selftest；外部 DSH 走导出提示词自报 hostname+端口）
_BK_LABEL = "panel"


def _bk_stem(name):
    """去 .tar.gz 与 -rN 尾，回包正名（防覆盖/轮换的同一把尺）。"""
    s = name[:-7] if name.endswith(".tar.gz") else name
    return re.sub(r"-r\d+$", "", s)


def _bk_pack_name(dest_dir, stem):
    """vc66 落名（防覆盖硬规矩，create/外部拷包共用同一把尺）：stem 已被占 →
    追加 -rN 递增取空号，绝不覆盖既有文件。"""
    seq = 0
    while True:
        name = stem + ".tar.gz" if seq == 0 else "%s-r%d.tar.gz" % (stem, seq)
        if not os.path.exists(os.path.join(dest_dir, name)):
            return name
        seq += 1


def _bk_line(msg):
    _f = "/tmp/aybk-apply.log"
    try:
        with open(_f, "a", encoding="utf-8") as _h:
            _h.write("[" + time.strftime("%m-%d %H:%M:%S") + "] " + str(msg) + "\n")
    except Exception:
        pass


def _bootlog_line(text, level="INFO"):
    """顺手项（2026-12-13 自举配套）：还原结果回写一行进 APP boot-log.jsonl
    （插页围观页可见）。/tmp/aybk-apply.log 重启即清，boot-log 落 /sdcard 可留证。
    文件不在/写不了（scoped storage 等场景）静默跳过，绝不影响还原本体。"""
    path = "/sdcard/Download/DSH-Go/boot-log.jsonl"
    try:
        # vc118 修（00:41 真机取证）：原文件不存在就静默 return——fresh 装机后 boot-log
        # 尚未创建，导致 launcher.py 侧一切打点（重启探活/seed 分支）全部丢失，诊断通道
        # 断死。改为不存在则建目录+touch 创建，之后照常追加。写入失败仍静默（绝不挡本体）。
        if not os.path.isfile(path):
            _dir = os.path.dirname(path)
            if _dir and not os.path.isdir(_dir):
                try: os.makedirs(_dir, exist_ok=True)
                except Exception: pass
            with open(path, "a", encoding="utf-8"):
                pass
        with open(path, "a", encoding="utf-8") as _h:
            _h.write(json.dumps({"ts": time.strftime("%H:%M:%S.000"),
                                 "level": level, "text": str(text)[:200]},
                                ensure_ascii=False) + "\n")
    except Exception:
        pass


def _bk_build_config_pack(dest_dir):
    """vc42 备份：把当前 DSH 配置导出成迁移包（结构=现役 20261209 包实勘契约）。
    返回 (tar 路径, 包内成员数)。"""
    home = SELF_HOME
    root_exist = [m for m in _BK_ROOT_MEMBERS
                  if os.path.exists(os.path.join(home, m))]
    if not root_exist:
        raise ApiError("DSH_HOME 无可备份件（%s 下无 profiles 等）" % home)
    stamp = time.strftime("%Y%m%d")
    stem = "aiyayi-mig-pack-%s-config-%s" % (stamp, _BK_LABEL)
    # vc80：备份正位目录兜底创建（防只走备份路径不经 run() 初始化的调用）
    try:
        os.makedirs(dest_dir, exist_ok=True)
    except OSError as e:
        raise ApiError("备份正位不可用（%s 创建失败：%s）" % (dest_dir, e))
    name = _bk_pack_name(dest_dir, stem)   # vc66：同日同特征已存在→-rN 递增，绝不覆盖
    pkg_name = name[:-7]
    work = os.path.join(_BK_STAGING, pkg_name)
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(os.path.join(work, "root"), exist_ok=True)
    members = 0
    cred_skipped = []
    for m in root_exist:
        srcp = os.path.join(home, m)
        dstp = os.path.join(work, "root", m)
        if os.path.isdir(srcp):
            def _bk_ignore(dirname, names):
                """copytree ignore 回调：目录名与文件全名双口径挡凭据 + 排备份/临时件。"""
                keep = []
                for n in names:
                    full = os.path.normpath(os.path.join(dirname, n))
                    rel = os.path.relpath(full, srcp)
                    # 目录级：整个凭据/运行时子目录不收
                    if os.path.isdir(os.path.join(dirname, n)) and _bk_is_credential_path(rel):
                        keep.append(n)
                        continue
                    if _bk_is_credential_path(rel):
                        cred_skipped.append(rel)
                        keep.append(n)
                        continue
                    # 通用排除（含目录自身：node_modules 等由白名单口径管，此处只排备份件）
                    import fnmatch
                    if n == "__pycache__" or any(
                            fnmatch.fnmatch(n, pat) for pat in _BK_ROOT_EXCLUDES):
                        keep.append(n)
                        continue
                return set(keep)
            shutil.copytree(srcp, dstp, ignore=_bk_ignore, symlinks=True)
        else:
            if _bk_is_credential_path(m):
                cred_skipped.append(m)
                continue
            shutil.copy2(srcp, dstp)
        members += 1
    # README（三样口径，无凭据提示；包名/日期/机况入文）
    # vc113：自测壳备份包必须读自测自家账本（RUNTIME_URL_LEDGER=本 launcher 工作目录下
    # runtime-url.json，自测=3092），不读生产 /sdcard/1/dsh/runtime-url.json（3090）——
    # 原硬编码把自测壳备份包 README 的 engine 写成生产 3090，误导排障（两壳同源，
    # 生产壳那处待单独评估；本次只修自测壳，read 失败保守写 engine ? 不猜端口）。
    try:
        with open(RUNTIME_URL_LEDGER, "r", encoding="utf-8") as _rf:
            _ru = json.load(_rf)
        _eng = "engine %s（%s）" % (_ru.get("port"), _ru.get("url", "").split("?")[0])
    except Exception:
        _eng = "engine ?"
    with open(os.path.join(work, "README.md"), "w", encoding="utf-8") as _rm:
        _rm.write(
            "# %s — DSH 配置备份包（面板备份，特征=%s）\n\n"
            "> 范围：插件本体（node_modules 实体）+ 插件配置 + dsh 加载配置；"
            "不含凭据（.credentials.yaml/channel-pack/dumate state），无需外传顾虑。\n\n"
            "- 包日期：%s（面板层制作，引擎运行中未触碰）\n"
            "- 引擎：%s\n"
            "- root/ → $DSH_HOME（%s）；结构=vc42 备份契约（同现役迁移包 root/ 段）。\n\n"
            "## 恢复\n"
            "面板控制页「⚙ 配置备份」→「还原」选本包；或手工：root/ 覆盖到 %s 后重启引擎。\n"
            % (pkg_name, _BK_LABEL, time.strftime("%Y-%m-%d"), _eng, home, home))
    # tar.gz（顶层目录形如 aiyayi-mig-pack-YYYYMMDD-config/）
    os.makedirs(dest_dir, exist_ok=True)
    dest = os.path.join(dest_dir, name)
    with tarfile.open(dest, "w:gz") as tf:
        for root, dirs, files in os.walk(work):
            dirs.sort()
            for f in sorted(files):
                fp = os.path.join(root, f)
                tf.add(fp, arcname=os.path.relpath(fp, _BK_STAGING))
    shutil.rmtree(work, ignore_errors=True)
    return dest, members, cred_skipped


def _bk_list_packs():
    """列备份包（最新优先）：文件名 + mtime + 字节。
    2026-12-16 范围收窄：三样口径包不含凭据 → has_credentials 恒 False（旧包可能含，
    实际是否含凭据由还原端 _bk_is_credential_path 拒收双保险兜底）。"""
    out = []
    if not os.path.isdir(BK_ROOT):
        return out
    for n in sorted(os.listdir(BK_ROOT)):
        if not _BK_NAME_RE.match(n):
            continue
        p = os.path.join(BK_ROOT, n)
        try:
            st = os.stat(p)
        except OSError:
            continue
        out.append({"name": n, "bytes": st.st_size,
                    "mtime": time.strftime("%Y-%m-%d %H:%M",
                                           time.localtime(st.st_mtime)),
                    "has_credentials": False})
    out.sort(key=lambda x: x["name"], reverse=True)
    return out


def _bk_rotate(dirpath, keep_name):
    """旧包轮换（vc66 特征段口径）：同正名 stem（同日+同特征）只留 keep_name 一份。
    特征段不同的包（panel/selftest/外部 DSH 自报）互不清理——防误删别家备份。"""
    stem = _bk_stem(keep_name)
    removed = []
    try:
        names = sorted(os.listdir(dirpath))
    except OSError:
        return removed
    for n in names:
        if n == keep_name or not _BK_NAME_RE.match(n):
            continue
        if _bk_stem(n) == stem:
            try:
                os.remove(os.path.join(dirpath, n))
                removed.append(n)
            except OSError:
                pass
    return removed


def _bk_verify_pack(tarpath):
    """tar.gz 结构预检：gzip 完整 + 顶层目录名合法 + root/ 或 README 在位。"""
    with tarfile.open(tarpath, "r:gz") as tf:
        names = tf.getnames()
    tops = set()
    for n in names:
        tops.add(n.split("/")[0])
    if len(tops) != 1:
        raise ApiError("包结构异常：顶层目录不止一个")
    top = tops.pop()
    if not re.match(r"^aiyayi-mig-pack-\d{8}-config", top):
        raise ApiError("包顶层目录名不合规（应为 aiyayi-mig-pack-YYYYMMDD-config*）")
    if not any(n == top + "/README.md" or n.startswith(top + "/root/")
               for n in names):
        raise ApiError("包缺 README.md / root/ 段（非本家备份包）")
    return top


def _bk_nm_bundled_complete(nm_members):
    """还原包内是否自带完整 node_modules 实体（决定是否跳过 pnpm install）。

    nm_members: 包内 root/profiles/web/node_modules/ 下的相对路径集合，
                如 {'dsh-aiyayi/package.json', 'dsh-free-model/package.json', ...}。

    根因（2026-12-16 现场实证）：还原包含完整 node_modules（dsh-free-model 3.4.4
    等实体文件）时，旧逻辑无条件落 .mig-pending → 守卫下次拉起跑 pnpm install →
    ①stdin/网络阻塞卡死（进程活着、3092 LISTEN、HTTP 全 CLOSE_WAIT）；
    ②按 pnpm-lock.yaml 把 dsh-free-model 3.4.4 打回旧版 3.3.2。
    此时 install 完全多余且有害——不写标志、跳过 install 才是根治。

    判据（两个判据文件全在才算完整，缺任一即不完整→照旧走 install 自愈）：
      · dsh-aiyayi/package.json —— 框架核心（软链重放会指回 /sdcard src）；
      · dsh-free-model/package.json —— 本次事故主角、防被打回的锚点。
    只认『包内自带』而非落盘残留：minimal 包不含 node_modules 时 home 里即使有
    上次残留的完整实体也不能误判 skip（新 package.json 的依赖仍需 install）。
    """
    return ("dsh-aiyayi/package.json" in nm_members
            and "dsh-free-model/package.json" in nm_members)


def _bk_apply_pack(tarpath):
    """vc42 还原：解包 → root/ 落位 DSH_HOME（逐件备份 .pre-bk-<ts>）→
    软链重放（dsh-aiyayi/dsh-aiyayi-model 指回 /sdcard/1/dsh/src/）→
    同日旧包轮换。Bash 侧进程跑，需重启引擎才完全生效。
    2026-12-16 范围收窄（李浩口径）：只还原三样——插件本体+插件配置+dsh 加载配置。
    ★ 凭据/运行时件一律不写、不覆盖、不删除（_bk_is_credential_path 命中即拒收，
    现场凭据保持原样）；旧包含凭据件时同款拒收，绝不倒灌凭据。"""
    top = _bk_verify_pack(tarpath)
    ts = time.strftime("%Y%m%d-%H%M%S")
    bak_log, apply_log, skip_log, err_log = [], [], [], []
    home = SELF_HOME
    nm_members = set()  # 2026-12-16：记录包内自带 node_modules 的判据文件（skip 依据）
    cred_rejected = []  # 2026-12-16：包内凭据/运行时件被拒清单（审计可见）
    with tarfile.open(tarpath, "r:gz") as tf:
        for m in tf.getmembers():
            if not m.isfile():
                continue
            rel = m.name
            if not rel.startswith(top + "/root/"):
                continue  # README/src 段跳过（src 真仓以 /sdcard 为准）
            # ★凭据/运行时件拒收（三样口径）：不写、不覆盖、不删除，现场原样保留
            rel_in_root = rel[len(top + "/root/"):]
            if _bk_is_credential_path(rel_in_root):
                cred_rejected.append(rel_in_root)
                _bk_line("restore REJECT credentials member (keep on-disk): " + rel_in_root)
                continue
            _nm_prefix = top + "/root/profiles/web/node_modules/"
            if rel.startswith(_nm_prefix):
                nm_members.add(rel[len(_nm_prefix):])
            dst = os.path.join(home, rel_in_root)
            if dst.endswith("/"):
                continue
            if not os.path.abspath(dst).startswith(home + os.sep):
            # 目录穿越防（root/ 内相对路径必须落在 DSH_HOME 内）
                raise ApiError("包内路径越界（穿越拒绝）：%s" % rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            if os.path.lexists(dst):
                if os.path.islink(dst) or os.path.isfile(dst):
                    b = dst + ".pre-bk-" + ts
                    shutil.copy2(dst, b, follow_symlinks=False)
                    bak_log.append(os.path.basename(b))
                else:
                    shutil.rmtree(dst)
            data = tf.extractfile(m).read()  # tarfile 对 seekable 文件支持同句柄随机取成员
            with open(dst, "wb") as f:
                f.write(data)
            os.chmod(dst, m.mode & 0o777 or 0o600)
            apply_log.append(rel_in_root)
    # 软链重放：pnpm file: 声明要真链（结构=12-09 恢复四步的软链步）
    for link, target in (
            ("dsh-aiyayi", "/sdcard/1/dsh/src/dsh-aiyayi"),
            ("dsh-aiyayi-model", "/sdcard/1/dsh/src/dsh-aiyayi-model")):
        lp = os.path.join(home, "profiles/web/node_modules", link)
        try:
            if os.path.isdir(os.path.dirname(lp)):
                if os.path.islink(lp):
                    if os.path.realpath(lp) != target:
                        os.unlink(lp)
                    else:
                        continue
                elif os.path.exists(lp):
                    shutil.rmtree(lp)
                os.symlink(target, lp)
        except OSError as exc:
            err_log.append("symlink %s: %s" % (link, exc))
    removed = _bk_rotate(BK_ROOT, os.path.basename(tarpath))
    # 2026-12-16 还原链死锁根治：包自带完整 node_modules 实体 → 跳过 pnpm install。
    # 旧逻辑无条件落 .mig-pending（守卫下次拉起跑 pnpm install）；但还原包含完整
    # node_modules 时 install 既卡死（HTTP CLOSE_WAIT）又按 pnpm-lock 把 dsh-free-model
    # 3.4.4 打回 3.3.2——完全多余且有害。判据见 _bk_nm_bundled_complete。
    # 守卫脚本 ay-mig-pnpm.sh 另有一道兜底自检（防旧版 launcher/他路写标志）。
    nm_complete = _bk_nm_bundled_complete(nm_members)
    if nm_complete:
        _bk_line("restore guard SKIP: bundled node_modules complete, no .mig-pending "
                 "(avoid pnpm install deadlock/downgrade)")
    if not nm_complete:
        # 2026-12-13 自举配套（守卫脚本只认 .mig-pending 作触发闸，status 只是记录）：
        # 包不含完整 node_modules 才落标志，守卫下次拉起真跑一次 pnpm install 重铺依赖。
        try:
            with open(os.path.join(home, ".mig-pending"), "w") as _h:
                _h.write(str(int(time.time())))
            _bk_line("restore guard: .mig-pending dropped (守卫将重装依赖)")
        except OSError as exc:
            _bk_line("restore guard WARN: .mig-pending 未落地: %s" % exc)
    try:
        os.remove(os.path.join(home, ".mig-guard-status.json"))
        _bk_line("restore guard: .mig-guard-status.json cleared")
    except OSError:
        pass
    return {"applied": len(apply_log), "backed_up": len(bak_log),
            "guard_install_skipped": nm_complete,
            "skipped": len(skip_log), "errors": err_log,
            "credentials_rejected": cred_rejected,
            "applied_list": apply_log[:12], "backed_up_list": bak_log[:8],
            "rotated_away": removed, "tar": os.path.basename(tarpath)}


def _bk_apply_worker(tarpath):
    _BK_APPLYING["on"] = True
    try:
        r = _bk_apply_pack(tarpath)
        r["ok"] = True
        _ncred = len(r.get("credentials_rejected", []))
        r["note"] = ("还原完成，重启引擎后生效（profiles 已换新）。"
                     "三样口径：插件本体+配置+加载配置，不含/不碰凭据。"
                     + ("包内 %d 个凭据/运行时件已拒收（现场原样保留）。" % _ncred
                        if _ncred else ""))
        _BK_APPLY_LAST["state"] = r
        _bk_line("restore ok: %s applied=%s rotated=%s"
                 % (r["tar"], r["applied"], len(r["rotated_away"])))
        _tail = ("包自带完整 node_modules，已跳过 pnpm install"
                 if r.get("guard_install_skipped") else "守卫将重装依赖")
        _bootlog_line("[mig-restore] 还原完成 %s（%d 件）；重启引擎生效，%s"
                      % (r["tar"], r["applied"], _tail))
    except Exception as exc:
        _BK_APPLY_LAST["state"] = {
            "ok": False, "error": "%s: %s" % (exc.__class__.__name__, exc)[:300],
            "tar": os.path.basename(str(tarpath))}
        _bk_line("restore FAIL: %s %s" % (exc.__class__.__name__, exc))
        _bootlog_line("[mig-restore] 还原失败：%s %s" % (exc.__class__.__name__, exc))
    finally:
        _BK_APPLYING["on"] = False


def _bk_backup_worker():
    _BK_APPLYING["on"] = True
    try:
        dest, members, cred_skipped = _bk_build_config_pack(BK_ROOT)
        removed = _bk_rotate(BK_ROOT, os.path.basename(dest))
        _BK_APPLY_LAST["state"] = {
            "ok": True, "mode": "backup", "package": os.path.basename(dest),
            "bytes": os.path.getsize(dest), "members": members,
            "rotated_away": removed,
            "credentials_skipped": cred_skipped,
            "note": ("备份完成：%s（三样口径：插件本体+配置+加载配置，不含凭据）。"
                     "同日旧包已轮换 %d 份。"
                     % (os.path.basename(dest), len(removed)))}
        _bk_line("backup ok: %s (%d members)" % (os.path.basename(dest), members))
    except Exception as exc:
        _BK_APPLY_LAST["state"] = {
            "ok": False, "mode": "backup",
            "error": "%s: %s" % (exc.__class__.__name__, exc)[:300]}
        _bk_line("backup FAIL: %s %s" % (exc.__class__.__name__, exc))
    finally:
        _BK_APPLYING["on"] = False


def api_bk_list():
    return {"ok": True, "packs": _bk_list_packs(), "dir": BK_ROOT,
            "applying": _BK_APPLYING["on"], "last": _BK_APPLY_LAST["state"]}


def api_bk_backup(body):
    if _BK_APPLYING["on"]:
        raise ApiError("备份/还原进行中（幂等保护），稍后刷新查询")
    threading.Thread(target=_bk_backup_worker, daemon=True).start()
    return {"ok": True, "message": "备份已启动（后台执行；刷新本页看进度与结果）"}


def api_bk_restore(body):
    if _BK_APPLYING["on"]:
        raise ApiError("备份/还原进行中（幂等保护），稍后刷新查询")
    name = str((body or {}).get("name") or "")
    if not _BK_NAME_RE.match(name):
        raise ApiError("包名不合法（aiyayi-mig-pack-YYYYMMDD-config[-特征][-rN].tar.gz）")
    p = os.path.join(BK_ROOT, name)
    if not os.path.isfile(p):
        raise ApiError("包不存在：%s" % name)
    threading.Thread(target=_bk_apply_worker, args=(p,), daemon=True).start()
    return {"ok": True, "message": "还原已启动（%s）；完成后本页提示，重启引擎生效" % name}


_MIG_PKG_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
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
                _plugin_set(step="检测到自家引擎 %d 在跑（盘上装新版本，装完请经 APP 重启生效）" % SELF_ENGINE_PORT)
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
                             "https://registry.npmjs.org"],
                            cwd=profile, capture_output=True, text=True, timeout=300)
        v_after = _plugin_local_version()
        if v_after != target:
            r2 = subprocess.run(["pnpm", "add", "dsh-aiyayi@" + target, "--registry",
                                 "https://registry.npmjs.org"],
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
        # 2026-12-07 弃镜像直连官方 registry；官方失败（网络抖动/DNS）重试一次。
        try:
            r = subprocess.run(["npm", "view", "dsh-aiyayi", "version",
                                "--registry=https://registry.npmjs.org"],
                               capture_output=True, text=True, timeout=30)
            latest = (r.stdout or "").strip()
        except Exception:
            r = subprocess.run(["npm", "view", "dsh-aiyayi", "version",
                                "--registry=https://registry.npmjs.org"],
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


# ======================================================================
# vc56 ①【真升级通道·线上源】引擎 npm 对比 + rootfs 整包源探测（只查不动）。
# 李浩定案（2026-12-07 更新）：查询/装包全链弃镜像直连官方 registry.npmjs.org（两包都小，
# 官方直连实测可用），失败自动重试一次、不做镜像回退。面板职责=真对比+深链引导；升级执行件=APP 侧
# （aiyayi://engine-npm-upgrade / aiyayi://env-upgrade），vc53「面板 proot 零引擎
# 动作」边界不破。engines 检查内建（李浩 2026-11-30 追加）：最新版 node 要求不满足
# 盘上 node 时绝不引导升级（升到起不来的版本=事故）。
# ======================================================================

NPM_REGISTRY = "https://registry.npmjs.org"
GITEE_OWNER = "BayiHY"
GITEE_REPO = "dsh-aiyayi"
# 案I（vc92）：整包换代资产双命名（旧 aiyayi-rootfs-<ver> 退役中；新 rootfs-base-<yyyymmdd>[-rN]
# 与 /sdcard/aiyayi/base 现役包同名——APP 侧 GiteeSource.java:29 同款正则，两处同步改）。
GITEE_ASSET_RE = re.compile(r'^(?:aiyayi-rootfs-([0-9][A-Za-z0-9._-]*))\.(?:tar\.xz)$'
                            r'|^(rootfs-base-[0-9]{8}(?:-r[0-9]+)?)\.(?:tar\.xz)$', re.I)


def _semver_tuple(v):
    """semver 宽松解析：'0.2.2-rc.5'/'v1.2.3' → ((1,2,3),(…pre…))；失败 None。"""
    try:
        core, _, pre = str(v).strip().lstrip('vV').partition('-')
        nums = []
        for x in core.split('.')[:3]:
            nums.append(int(x))
        while len(nums) < 3:
            nums.append(0)
        pre_t = tuple((int(p) if p.isdigit() else p) for p in pre.split('.')) if pre else ()
        return (tuple(nums), pre_t)
    except Exception:
        return None


def _cmp_tuples(ta, tb):
    (na, pa), (nb, pb) = ta, tb
    if na != nb:
        return -1 if na < nb else 1
    if pa == pb:
        return 0
    if not pa:
        return 1      # 无 prerelease > 有（0.2.3 > 0.2.3-rc.1）
    if not pb:
        return -1
    for x, y in zip(pa, pb):
        if x == y:
            continue
        if isinstance(x, int) and isinstance(y, int):
            return -1 if x < y else 1
        return -1 if isinstance(x, int) else 1  # semver 规范：数字 < 字符串
    return -1 if len(pa) < len(pb) else 1


def _semver_cmp(a, b):
    """返回 -1/0/1；任一侧解析失败返回 None（不猜）。"""
    ta, tb = _semver_tuple(a), _semver_tuple(b)
    if ta is None or tb is None:
        return 0 if str(a) == str(b) else None
    return _cmp_tuples(ta, tb)


def _node_satisfies(node_v, expr):
    """engines.node 判定（vc56 ①内建）：支持 >=/<=/>/</^/~/||/空格AND；node_v 形如
    'v24.22.1'。表达式解析不了的子句按满足处理（不误拦），版本解析不了按满足处理。"""
    if not expr or not str(expr).strip():
        return True
    nv = _semver_tuple(node_v)
    if nv is None:
        return True
    any_clause = False
    for clause in str(expr).split('||'):
        clause = clause.strip()
        clause = re.sub(r'(>=|<=|>|<|\^|~|=)\s+', r'\1', clause)  # ">= 24.9" 归一（防空格拆裂算子）
        if not clause:
            return True
        clause_ok = True
        clause_known = False
        for rng in clause.split():   # 空格 = AND（保守口径）
            m = re.match(r'^(>=|<=|>|<|\^|~|=)?\s*v?(\d+(?:\.\d+){0,2})$', rng.strip())
            if not m:
                continue  # x-range/未知形态不误拦
            clause_known = True
            op, ver = m.group(1) or '=', m.group(2)
            parts = [int(p) for p in ver.split('.')]
            while len(parts) < 3:
                parts.append(0)
            tgt = (tuple(parts), ())
            c = _cmp_tuples(nv, tgt)
            if op == '>=':
                clause_ok = clause_ok and c >= 0
            elif op == '<=':
                clause_ok = clause_ok and c <= 0
            elif op == '>':
                clause_ok = clause_ok and c > 0
            elif op == '<':
                clause_ok = clause_ok and c < 0
            elif op == '^':
                clause_ok = clause_ok and (c >= 0 and nv[0][0] == tgt[0][0])
            elif op == '~':
                clause_ok = clause_ok and (c >= 0 and nv[0][:2] == tgt[0][:2])
            else:  # '='：engines 裸版本=精确匹配
                clause_ok = clause_ok and c == 0
        if clause_known and clause_ok:
            return True  # || 任一子句满足即可
        if clause_known:
            any_clause = True
    return not any_clause  # 全部子句可解析且全不满足 → False；无法解析 → True


def _read_gitee_key():
    """GITEE_KEY：env 优先，其次 /root/.dsh/keys.env（只取值，不回显不落日志）。"""
    v = os.environ.get("GITEE_KEY", "").strip()
    if v:
        return v
    try:
        with open("/root/.dsh/keys.env", "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                m = re.match(r'\s*(?:export\s+)?GITEE_KEY\s*=\s*["\']?([A-Za-z0-9_\-]+)', line)
                if m:
                    return m.group(1)
    except Exception:
        pass
    return None


def _npm_latest_compare():
    """vc56 ①：npm 通道真对比（只查官方 registry，零动作）。
    返回 {ok, local, latest, engines, node, node_ok, upgrade_pending, blocked,
          target, deep_link}。engines 检查：最新版要求不满足盘上 node → blocked
    （不硬给降级方案——拦截即如实，等整包升级带来新 node）。"""
    local = _engine_local_version()
    node_local = None
    try:
        r = subprocess.run(["/opt/node/bin/node", "--version"],
                           capture_output=True, text=True, timeout=10)
        node_local = (r.stdout or "").strip().lstrip('v') or None
    except Exception:
        node_local = None
    latest, engines_node = None, None
    try:
        import urllib.request as _ur
        # 2026-12-07 弃镜像直连官方 registry；官方失败（网络抖动/DNS）重试一次。
        # vc135（2026-12-25）：官方发布语义 prerelease（版本号带 -）自动挂 next 不进
        # latest（deepseek-harness scripts/release/families.ts distTagForVersion 实证）
        # → 引擎 0.3.0-rc.5 发布两周 latest 仍钉 rc.4，「检查引擎版本」查不到新版的
        # 根因。修法=latest/next/alpha 三 tag 各取一份元数据，按 _semver_cmp 取最大
        # （预发布严格序 rc.5>rc.4）；alpha 404/解析失败跳过不硬造；node 闸口径不变
        # （选中版本的 engines.node 照拦，rc.5 仍要求 ^24.22.3——盘上 24.22.1 会如实
        # 报 blocked 等 node 2.4.4 整包换代）。
        _TAGS = ("latest", "next", "alpha")

        def _fetch_tag(tag):
            req = _ur.Request(NPM_REGISTRY + "/@deepseek-ai%2Fdsh/" + tag,
                              headers={"User-Agent": "aiyayi-launcher-vc56"})
            with _ur.urlopen(req, timeout=15) as f:
                return json.loads(f.read().decode("utf-8"))

        def _fetch_all():
            got = {}
            for _t in _TAGS:
                try:
                    got[_t] = _fetch_tag(_t)   # tag 网络失败仅丢该 tag，不整体报错
                except Exception:
                    pass
            if not got:
                raise Exception("registry latest/next/alpha 全不可达")
            return got

        try:
            _got = _fetch_all()
        except Exception:
            _got = _fetch_all()
        _best_key, _best_ver = None, None
        for _t, _d in _got.items():
            _v = _d.get("version")
            if not _v or _semver_tuple(_v) is None:   # 版本号解析不了的不参选
                continue
            if _best_ver is None or _semver_cmp(_v, _best_ver) > 0:
                _best_ver, _best_key = _v, _t
        if _best_key is None:
            raise Exception("registry 三 tag 均无合法版本号")
        d = _got[_best_key]
        latest = d.get("version")
        engines_node = (d.get("engines") or {}).get("node")
        # vc135：通道明细透传（stable/next/alpha 各 tag 现值）——前端/人审可判
        # "最新的是哪条线"，alpha 实验线与 stable 的差不藏在单值里。
        _channels = {("stable" if _t == "latest" else _t): _d.get("version")
                     for _t, _d in _got.items()}
    except Exception as exc:
        return {"ok": False, "local": local, "node": node_local,
                "error": "registry 查询失败: " + str(exc)[:120]}
    node_ok = _node_satisfies(node_local, engines_node) if node_local else None
    pending, blocked = False, None
    # vc81 ③d：实包不可读（残骸态）显性化——07:51/07:56 两连败后 /opt/dsh 下
    # node_modules 被 rmrf 半删，package.json 读不到 → local=None → 旧口径静默
    # upgrade_pending=false，前端把残骸当"已是最新"（李浩被误导的点）。
    # 现在显式报"残骸态"，且这是可自愈形态（拉起链守卫 pnpm 重装 / 快修还原）。
    local_unreadable = None
    if not local:
        import os as _os
        _nm = (_shim_engine_dir() or ENGINE_DIR) + "/node_modules"
        if _os.path.isdir(_nm):
            local_unreadable = ("盘上实包不可读（残骸态）：%s/node_modules 在场但 "
                                "@deepseek-ai/dsh/package.json 缺失——上轮升级 rmrf 半删/依赖未装完。"
                                "修复：APP 拉起链守卫会自动 pnpm 重装，或深链 aiyayi://engine-rollback 快修还原"
                                % (_shim_engine_dir() or ENGINE_DIR))
        else:
            local_unreadable = "盘上实包缺失（node_modules 不在场）——首次导入后依赖未装，拉起链守卫会自动安装"
    if latest and local:
        c = _semver_cmp(local, latest)
        if c is not None and c < 0:
            if node_ok is False:
                blocked = ("最新版 %s 要求 node %s，盘上 node %s 不满足——引擎升级被拦"
                           "（等整包升级带来新 node 后再升）"
                           % (latest, engines_node or "?", node_local))
            else:
                pending = True
    return {"ok": True, "local": local, "latest": latest, "engines": engines_node,
            "channels": _channels, "node": node_local, "node_ok": node_ok,
            "upgrade_pending": pending,
            "blocked": blocked, "target": latest if pending else None,
            "deep_link": ("aiyayi://engine-npm-upgrade?version=" + latest) if pending else None,
            "rollback": _rollback_state(),
            "local_unreadable": local_unreadable}


def _rollback_state():
    """vc58 ④：快修还原状态探测（只读，零动作）——vc57 升级挂死现场：
    node_modules 被原子备份挪走（node_modules.vc56-backup）未还原，引擎死于
    ERR_MODULE_NOT_FOUND。backup 在 + node_modules 不在 = rescue 可用。
    注意：这条在升级「成功收尾」或「失败回滚」时都会变回 in_place（真三态，不猜）。"""
    st = {"rescue": False, "in_place": False, "backup_version": None}
    try:
        bk = "/opt/dsh/node_modules.vc56-backup"
        nm = "/opt/dsh/node_modules"
        if os.path.isdir(nm):
            st["in_place"] = True
        if os.path.isdir(bk):
            pj = os.path.join(bk, "@deepseek-ai", "dsh", "package.json")
            try:
                with open(pj, "r", encoding="utf-8") as f:
                    st["backup_version"] = (json.load(f) or {}).get("version")
            except Exception:
                pass
            if not st["in_place"] and st["backup_version"]:
                st["rescue"] = True
    except Exception:
        pass
    return st


# ======================================================================
# node-ensure（2026-12-25 vc131/vc135 批）：base 拉起后自更新 node——launcher.py 一肩挑。
# 设计稿正典：/sdcard/1/dsh/tmp/node-selfupdate-design-20261225.md v1（已过目）。
# 落位三层：正本 /sdcard/1/dsh/tools/node/<ver>/（用户存储，可见可管理，版本目录隔离）；
#          缓存 /data/local/tmp/ay-node/<ver>/（/sdcard noexec 技术必然，java21 同构）；
#          rootfs /opt/node/bin/node → symlink → 缓存执行体（node.real 原生实体保留=回滚锚）。
# 版本规则（算法非常量表）：解析引擎 engines 区间（^/>=/<=/</精确 + || + 空格AND）→
#          满足者里取最高主线的线最新版（prerelease 不参选；当前 ^24.22.3||>=26.13.1 → v26.15.1）。
# 静默策略：自动执行不弹不问（cred-patch 同量级先例：双源 CDN + sha256 边下边算 +
#          失败不阻断 + 切链自证闸）。
# 触发：T1 启动守卫（run() 后台幂等检查 + ay-ensure-node.sh 拉旗）/ T2 升级链 blocked
#      前置（api_engine_update）/ T3 fresh 首装 npm install 前（_engine_worker）。
# 红线：引擎运行中绝不热换（切链只在引擎未启/已停时刻）；原生 /opt/node 实体永不覆盖
#      （node.real 永不删）；任何失败 log-only 不阻断（[node-ensure] FAIL），引擎对 node
#      的 blocked 现状维持（诚实降级）。
# 本块零壳特异引用（无端口/无 SELF_MODE/无 self 分支），两壳同源逐字节一致（md5 对账）。
# ======================================================================

import lzma

AY_NODE_ROOT = "/sdcard/1/dsh/tools/node"
AY_NODE_CACHE = "/data/local/tmp/ay-node"
AY_NODE_GUARD_SH = "/opt/dsh-app/ay-ensure-node.sh"
AY_NODE_PENDING = "/opt/dsh/.node-ensure-pending"
AY_NODE_UA = "aiyayi-launcher-node-ensure"
AY_NODE_INDEX_URLS = ("https://cdn.npmmirror.com/binaries/node/index.json",
                      "https://nodejs.org/dist/index.json")
AY_NODE_DIST_URLS = ("https://cdn.npmmirror.com/binaries/node",
                     "https://nodejs.org/dist")
AY_NODE_SHASUM_URLS = ("https://cdn.npmmirror.com/binaries/node",
                       "https://nodejs.org/dist")
AY_NODE_MIN_BYTES = 8000000
AY_NODE_DL_CHUNK = 65536
AY_NODE_KEEP_VERSIONS = 2
# 运行库兜底映射（探针演练 2026-12-25 实测）：node v26 官方 linux-arm64 二进制链接
# libatomic.so.1，rootfs(noble) 未装该包（dpkg 0 命中，v24 不需要）→ 缓存体 rc=127。
# 只列实测缺过的库+唯一确定性映射；其他缺失 log-only 不猜（R8 同款诚实口径）。
AY_NODE_COMPAT = {"libatomic.so.1": ("libatomic1", "http://ports.ubuntu.com/pool/main/g/gcc-14/")}


def _ay_node_compat_libs(cache_node):
    """运行库兜底：ldd 扫缓存 node 缺失库 → 已知映射的从 Ubuntu ports pool 目录取
    最新 arm64 deb → dpkg-deb -x 抽取 → 落 /usr/lib/aarch64-linux-gnu + ldconfig
    （全局生效：Java 守卫/launcher 自证/引擎 exec 三路都受益）。失败 log-only。"""
    fixed = []
    try:
        r = subprocess.run(["ldd", cache_node], capture_output=True, text=True, timeout=30)
        missing = sorted(set(re.findall(r'(lib[\w+-]*\.so[\w.]*)\s*=> not found', r.stdout)))
    except Exception:
        return fixed
    if not missing:
        return fixed
    libdir = "/usr/lib/aarch64-linux-gnu"
    for soname in missing:
        ent = AY_NODE_COMPAT.get(soname)
        if not ent:
            _ay_node_log("COMPAT 缺失库 %s 无映射（log-only 不猜）" % soname)
            continue
        pkg, pool = ent
        done = False
        deb = None
        try:
            req = urllib.request.Request(pool, headers={"User-Agent": AY_NODE_UA})
            with urllib.request.urlopen(req, timeout=20) as f:
                html = f.read().decode("utf-8", "replace")
            cands = sorted(set(re.findall(pkg + r'_[^"]*_arm64\.deb', html)), reverse=True)
            for fn in cands:
                deb = "/tmp/.ay-compat-" + fn
                try:
                    urllib.request.urlretrieve(pool + fn, deb)
                    ex = "/tmp/.ay-compat-x"
                    shutil.rmtree(ex, ignore_errors=True)
                    os.makedirs(ex, exist_ok=True)
                    rr = subprocess.run(["dpkg-deb", "-x", deb, ex],
                                        capture_output=True, timeout=60)
                    if rr.returncode != 0:
                        continue
                    hits = []
                    for root, _dirs, files in os.walk(ex + "/usr/lib"):
                        for f2 in files:
                            if f2 == soname or f2.startswith(soname + "."):
                                hits.append(os.path.join(root, f2))
                    if not hits:
                        continue
                    os.makedirs(libdir, exist_ok=True)
                    for hp in hits:
                        shutil.copy2(hp, libdir + "/")
                    for ldc in ("/usr/sbin/ldconfig", "ldconfig"):
                        try:
                            subprocess.run([ldc], capture_output=True, timeout=60)
                            break
                        except Exception:
                            continue
                    _ay_node_log("COMPAT 已补 %s（%s → %s）" % (soname, fn, libdir))
                    fixed.append(soname)
                    done = True
                    break
                except Exception:
                    continue
                finally:
                    try:
                        os.remove(deb)
                    except OSError:
                        pass
        except Exception as e:
            _ay_node_log("COMPAT %s 兜底异常（log-only）: %s" % (soname, str(e)[:120]))
        if not done:
            _ay_node_log("COMPAT %s 全候选失败（log-only，引擎维持现状）" % soname)
    return fixed


def _ay_node_log(msg):
    print("[node-ensure] " + str(msg)[:400], flush=True)


def _ay_node_flagpath(tv):
    return "/opt/dsh/.node-ensure-done-" + tv


def _ay_node_current_v():
    try:
        r = subprocess.run(["/opt/node/bin/node", "--version"],
                           capture_output=True, text=True, timeout=10)
        v = (r.stdout or "").strip()
        return v if r.returncode == 0 and v.startswith("v") else None
    except Exception:
        return None


def _ay_node_npm_ok(cache):
    """npm 双证之二：用缓存 node 直跑缓存 bin/npm --version（显式 node 路径，
    零 PATH/shebang 依赖），rc=0 且输出版本号才算好；好→返回版本串，坏→None。
    【2026-12-25 生产事故根修】FUSE 摊平把 bin/npm 变成 54B stub（内容=
    npm-cli.js 本体，其内 require('../lib/cli.js') 相对路径在 bin/ 位解析不到）
    → node -v 过而 npm 必炸 MODULE_NOT_FOUND。自证只跑 node --version 检不出，
    生产侧 npm 全炸后才暴露。此探针=第二道闸，专抓"入口坏"。"""
    try:
        r = subprocess.run([cache + "/bin/node", cache + "/bin/npm", "--version"],
                           capture_output=True, text=True, timeout=15)
        v = (r.stdout or "").strip()
        return v if r.returncode == 0 and bool(v) else None
    except Exception:
        return False


def _ay_node_rebuild_bin_links(cache):
    """stub 体检（FUSE 摊平根治）：cp -a 后 bin/ 下 npm/npx/corepack 若是常规
    文件且指向 _ORIG_LINKS 已知目标 → 按 _ORIG_LINKS 重建正确相对 symlink
    （缓存位 /data/local/tmp 支持 symlink，实测过）；判定不了（内容异常/
    目标缺失）不动+log，绝不猜着重建。【硬闸】任一已知目标文件不存在 →
    npm 侧结构性缺损，整体失败：删缓存返回 False（下次重走 ensure 全链），
    不放半残缓存进 ACTIVE。"""
    lib_nm = cache + "/lib/node_modules/npm"
    known = {"npm": lib_nm + "/bin/npm-cli.js",
             "npx": lib_nm + "/bin/npx-cli.js"}
    for name, tgt in known.items():
        if not os.path.isfile(tgt):
            _ay_node_log("STUB 体检 %s：npm 包体缺 %s → 缓存不可用，删除重装" % (name, tgt))
            shutil.rmtree(cache, ignore_errors=True)
            return False
    try:
        for name, tgt in known.items():
            p = cache + "/bin/" + name
            if os.path.islink(p):
                continue  # 已是 symlink：cp -a 保真成功或已重建，不动
            if os.path.isfile(p):
                with open(p, "rb") as f:
                    head = f.read(512)
                looks_stub = (head.lstrip().startswith(b"#!") and len(head) <= 4096
                              and (b"require(" in head or b"cli.js" in head))
                if looks_stub or len(head) <= 512:
                    tmp = p + ".rebuild"
                    try:
                        os.remove(tmp)
                    except OSError:
                        pass
                    os.symlink(os.path.relpath(tgt, cache + "/bin"), tmp)
                    os.replace(tmp, p)
                    _ay_node_log("STUB 体检 %s：摊平 stub → 相对 symlink 重建（FUSE 无 symlink 的解法）" % name)
            # corepack：本 dist 无该件（lib/node_modules 只有 npm），缺失=正常，不建
        # cli 执行位补刀（symlink exec 走目标权限，无 x 位=126 Permission denied，
        # 23:18 现场实测）——FUSE 摊平会把 exec 位抹掉。
        for tgt in known.values():
            try:
                os.chmod(tgt, 0o755)
            except OSError:
                pass
        return True
    except Exception as e:
        _ay_node_log("STUB 体检异常（不阻断，真伪由 npm 双证兜底）: " + str(e)[:160])
        return True


def _ay_node_engines_range():
    """引擎 engines.node 现值（盘上实包 package.json）；读不到返回 None。"""
    try:
        with open(ENGINE_DIR + "/node_modules/@deepseek-ai/dsh/package.json",
                  "r", encoding="utf-8") as f:
            return ((json.load(f) or {}).get("engines") or {}).get("node")
    except Exception:
        return None


def _engines_pick_version(expr, available):
    """npm engines 形态 → 在 available 里挑「满足要求的最高主线的该线最新版」。
    只认 ^/>=/<=/</精确 五算子 + || 分支 + 空格 AND；prerelease（alpha/RC 线）不参选；
    子句不可解析不参选、全部不可解析返回 None（不猜不乱切——设计稿 R8）。"""
    if not expr or not available:
        return None
    clauses = []
    for c in str(expr).split("||"):
        comparators = []
        parse_ok = True
        for tok in c.split():
            m = re.match(r'^(>=|<=|>|<|\^|=)?\s*v?(\d+(?:\.\d+){0,2})$', tok)
            if not m:
                parse_ok = False
                break
            op, ver = m.group(1) or "=", m.group(2)
            parts = [int(x) for x in ver.split(".")]
            while len(parts) < 3:
                parts.append(0)
            comparators.append((op, (tuple(parts), ())))
        if parse_ok and comparators:
            clauses.append(comparators)
    if not clauses:
        return None

    def _sat(t, comparators):
        for op, tgt in comparators:
            cv = _cmp_tuples(t, tgt)
            if op == ">=":
                good = cv >= 0
            elif op == "<=":
                good = cv <= 0
            elif op == ">":
                good = cv > 0
            elif op == "<":
                good = cv < 0
            elif op == "^":
                good = cv >= 0 and t[0][0] == tgt[0][0]
            else:
                good = cv == 0
            if not good:
                return False
        return True

    best = None  # (major, ver)
    for v in available:
        t = _semver_tuple(v)
        if t is None or t[1]:
            continue  # 版本解析不了 / prerelease 不参选
        if not any(_sat(t, cl) for cl in clauses):
            continue
        if best is None or t[0][0] > best[0] or \
                (t[0][0] == best[0] and _semver_cmp(v, best[1]) > 0):
            best = (t[0][0], v)
    return best[1] if best else None


def _ay_node_http_json(urls):
    last = None
    for u in urls:
        try:
            req = urllib.request.Request(u, headers={"User-Agent": AY_NODE_UA})
            with urllib.request.urlopen(req, timeout=20) as f:
                return json.loads(f.read().decode("utf-8"))
        except Exception as e:
            last = e
    raise last or Exception("index.json 全源不可达")


def _ay_node_download(url, dst_part):
    """流式下载到 dst_part，sha256 边下边算；返回 (hexdigest, bytes)。体积过小判废。"""
    h = hashlib.sha256()
    n = 0
    req = urllib.request.Request(url, headers={"User-Agent": AY_NODE_UA})
    with urllib.request.urlopen(req, timeout=90) as f, open(dst_part, "wb") as out:
        while True:
            chunk = f.read(AY_NODE_DL_CHUNK)
            if not chunk:
                break
            out.write(chunk)
            h.update(chunk)
            n += len(chunk)
    if n < AY_NODE_MIN_BYTES:
        raise RuntimeError("下载体积过小 %dB (<%d，疑似错误页/半包)" % (n, AY_NODE_MIN_BYTES))
    return h.hexdigest(), n


def _ay_node_expected_sha(tv, fname, prefer_base):
    """官方 SHASUMS256.txt 解析目标行；同源优先、异源兜底（两源逐字节一致，§1.5 实测）。"""
    order = [prefer_base] + [b for b in AY_NODE_SHASUM_URLS if b != prefer_base]
    last = None
    for base in order:
        try:
            req = urllib.request.Request(base + "/" + tv + "/SHASUMS256.txt",
                                         headers={"User-Agent": AY_NODE_UA})
            with urllib.request.urlopen(req, timeout=30) as f:
                text = f.read().decode("utf-8", "replace")
            for line in text.splitlines():
                seg = line.split(None, 1)
                if len(seg) == 2 and seg[1].strip() == fname and \
                        re.fullmatch(r'[0-9a-f]{64}', seg[0]):
                    return seg[0]
            last = Exception("SHASUMS 无该文件行: " + fname)
        except Exception as e:
            last = e
    raise last or Exception("SHASUMS256.txt 全源不可达")


def _ay_node_extract(tarball_xz, dest_dir):
    """lzma 解压 → .tar 中转 → tarfile 逐成员落 dest_dir（镜像无 xz，python 标准库）。
    探针演练实测（2026-12-25）：官方 tarball 含 hardlink 成员，mode="r|" 流式直抽
    触发 lzma 回读 seek 报 "seeking backwards is not allowed"——先解压成完整 .tar
    再非流式抽取（磁盘峰值 +150MB 临时件，finally 删）。"""
    os.makedirs(dest_dir, exist_ok=True)
    tar_mid = tarball_xz + ".tar"
    try:
        with lzma.open(tarball_xz) as xz, open(tar_mid, "wb") as out:
            shutil.copyfileobj(xz, out, 1024 * 1024)
        with tarfile.open(tar_mid, mode="r:") as tf:
            for m in tf:
                tf.extract(m, dest_dir, filter="data")
        # 官方 tarball 自带根目录 node-<ver>-linux-arm64/——上移归一（dest 直接含
        # bin/ lib/，缓存 cp -a 后 cache/bin/node 才在位；探针演练实测教训）。
        entries = os.listdir(dest_dir)
        if len(entries) == 1 and entries[0].startswith("node-") and \
                os.path.isdir(os.path.join(dest_dir, entries[0])):
            inner = os.path.join(dest_dir, entries[0])
            for name in os.listdir(inner):
                os.rename(os.path.join(inner, name), os.path.join(dest_dir, name))
            os.rmdir(inner)
    finally:
        try:
            os.remove(tar_mid)
        except OSError:
            pass
    if not os.listdir(dest_dir):
        raise RuntimeError("解包结果为空")
    return True


def _ay_symlink_atomic(target, link_path):
    """两步原子替换 symlink（ln -sfn + mv -T 语义：tmp 建好后 os.replace，无中间态裸露 §3.2）。"""
    tmp = link_path + ".new"
    try:
        os.remove(tmp)
    except OSError:
        pass
    os.symlink(target, tmp)
    os.replace(tmp, link_path)


_ORIG_LINKS = {"npm": "../lib/node_modules/npm/bin/npm-cli.js",
               "npx": "../lib/node_modules/npm/bin/npx-cli.js",
               "corepack": "../lib/node_modules/corepack/dist/corepack.js"}


def _ay_node_link_cache(tv):
    """缓存装载（cp -a 正本→缓存 + ACTIVE）+ rootfs 切链 + node -v 自证闸。
    自证不符→自动回滚（symlink 还原 / node.real 复位），返回 (ok, detail)。"""
    src = AY_NODE_ROOT + "/" + tv
    cache = AY_NODE_CACHE + "/" + tv
    bin_dir = "/opt/node/bin"
    node_p = bin_dir + "/node"
    real_p = bin_dir + "/node.real"
    # 缓存装载：整树 cp -a（npm/npx/corepack 相对 symlink 依赖完整 lib 树，§3.1）
    os.makedirs(cache, exist_ok=True)
    r = subprocess.run(["cp", "-a", src + "/.", cache + "/"],
                       capture_output=True, text=True, timeout=300)
    if r.returncode != 0:
        return False, "缓存装载失败: " + (r.stderr or "")[-160:]
    # ★fuse 权限位补刀：/sdcard（fuse noexec）落位的正本 exec 位被抹（探针演练实测
    # 21:42 教训，bin/node=rw-rw----），cp -a 原样带过来 → 缓存执行体 126。缓存位
    # /data/local/tmp 非 fuse，chmod 有效——bin 下实体件全补 755。
    for name in os.listdir(cache + "/bin"):
        p = cache + "/bin/" + name
        if os.path.isfile(p) and not os.path.islink(p):
            try:
                os.chmod(p, 0o755)
            except OSError:
                pass
    # ★stub 体检（2026-12-25 生产事故根治）：/sdcard FUSE 无 symlink——正本 bin/
    # 的 npm/npx/corepack 落位即摊平常规文件，cp -a 忠实带病。此处重建相对
    # symlink；结构性缺损直接失败（删缓存），绝不放半残缓存进 ACTIVE。
    if not _ay_node_rebuild_bin_links(cache):
        return False, "npm 包体缺损（STUB 体检硬闸），缓存已清，重走 ensure 全链"
    # 首装链运行库兜底（探针实测：rootfs 缺 libatomic 时 v26 体 rc=127）——
    # 用缓存副本预扫 ldd 缺失，缺→Ubuntu pool 全局补库（_ay_node_compat_libs）。
    probe_bin = cache + "/bin/.node-probe"
    try:
        shutil.copy2(cache + "/bin/node", probe_bin)
        os.chmod(probe_bin, 0o755)
        _ay_node_compat_libs(probe_bin)
    except Exception:
        pass
    finally:
        try:
            os.remove(probe_bin)
        except OSError:
            pass
    # ACTIVE 旗改到双证通过后写（2026-12-25 收口）：旧序在自证前写，坏入口缓存也留
    # ACTIVE——现按"双证全过→ACTIVE 落地"（见函数尾 return True 前）。
    # node.real 原生实体保留锚（首次切时改名保留；永删=红线 §3.3）
    if os.path.exists(node_p) and not os.path.islink(node_p) and not os.path.exists(real_p):
        os.rename(node_p, real_p)
    # 切链：node 主链 + npm/npx/corepack 三入口同步指缓存
    _ay_symlink_atomic(cache + "/bin/node", node_p)
    for name in _ORIG_LINKS:
        tgt = cache + "/bin/" + name
        if os.path.exists(tgt):
            try:
                _ay_symlink_atomic(tgt, bin_dir + "/" + name)
            except Exception:
                pass
    # 自证闸（2026-12-25 事故后升级双证）：node -v 只证 node 本体，npm 入口坏
    # 检不出（vc131 批生产事故实锤）——npm --version 第二证全过才算好。
    # 任一证不过 → 回滚 node.real + npm/npx/corepack 链还原 _ORIG_LINKS，
    # 返回失败；ACTIVE 旗只由双证全过写。
    # ★第一证用缓存 node 直跑（12-26 加固）：旧写法 _ay_node_current_v() 走
    # /opt/node/bin/node——"缓存被清"场景（清理工具清 /data/local/tmp）下它是
    # 悬空 symlink → v=None → 自证误判死→回滚，正本重装缓存的努力全废（桩演练
    # 实锤：缓存其实重建好了、node 能跑，却被 /opt 链的悬空连坐）。探针改
    # cache/bin/node 直跑：探的就是"缓存自身健康"，与 /opt 链断不断无关；
    # /opt 链的重指由切链步骤 + 启动守卫（_ay_node_relink_optbin）负责。
    v = None
    try:
        r = subprocess.run([cache + "/bin/node", "--version"],
                           capture_output=True, text=True, timeout=10)
        v = (r.stdout or "").strip()
        if r.returncode != 0 or not v.startswith("v"):
            v = None
    except Exception:
        v = None
    npm_v = _ay_node_npm_ok(cache) if v == tv else None
    if v == tv and npm_v:
        try:  # 双证全过 → ACTIVE 旗落地（只在此处写）
            with open(cache + "/ACTIVE", "w", encoding="utf-8") as f:
                f.write(tv + "\n" + time.strftime("%Y-%m-%d %H:%M:%S") + "\n")
        except Exception:
            pass
        return True, "node -v=" + v + " npm -v=" + npm_v
    _ay_node_log("SELF-CHECK FAIL got=%s want=%s npm_ok=%s → 回滚 node.real"
                 % (v, tv, bool(npm_v)))
    try:
        if os.path.islink(node_p):
            os.remove(node_p)
        if os.path.exists(real_p) and not os.path.exists(node_p):
            os.rename(real_p, node_p)
        for name, rel in _ORIG_LINKS.items():
            try:
                _ay_symlink_atomic(rel, bin_dir + "/" + name)
            except Exception:
                pass
    except Exception as rexc:
        _ay_node_log("ROLLBACK 异常: " + str(rexc)[:160])
    return False, "自证不符（got=%s want=%s），已回滚" % (v, tv)


def _ay_node_prune_old(tv):
    """磁盘预算（R7）：正本保留最近 N 版 + 现役；缓存位只留现役。删除全 log。"""
    try:
        def _verkey(d):
            # 兼容两种目录名：v<ver>（extract 归一后实际名）与 node-v<ver>（历史）
            v = d[4:] if d.startswith("node-v") else (d if d.startswith("v") else "")
            return _semver_tuple(v)

        dirs = [d for d in os.listdir(AY_NODE_ROOT) if _verkey(d) is not None]
        dirs.sort(key=_verkey, reverse=True)
        keep = set(dirs[:AY_NODE_KEEP_VERSIONS]) | {tv}
        for d in dirs:
            if d not in keep:
                shutil.rmtree(os.path.join(AY_NODE_ROOT, d), ignore_errors=True)
                _ay_node_log("PRUNE 正本 " + d)
        if os.path.isdir(AY_NODE_CACHE):
            for d in os.listdir(AY_NODE_CACHE):
                if d != tv and os.path.isdir(os.path.join(AY_NODE_CACHE, d)):
                    shutil.rmtree(os.path.join(AY_NODE_CACHE, d), ignore_errors=True)
                    _ay_node_log("PRUNE 缓存 " + d)
    except Exception as e:
        _ay_node_log("PRUNE 跳过: " + str(e)[:120])


def ensure_node(trigger="boot"):
    """node 自更新主链（设计稿 §4.1 十步）。任何失败 log-only 不阻断，返回 dict：
    {ok, trigger, version?, skipped?, bytes?, source?, sha256?, ms?, reason?/error?}。"""
    out = {"ok": False, "trigger": trigger}
    t0 = time.time()
    try:
        expr = _ay_node_engines_range()
        idx = _ay_node_http_json(AY_NODE_INDEX_URLS)
        avail = [r.get("version") for r in idx
                 if isinstance(r, dict) and r.get("version")]
        tv = _engines_pick_version(expr, avail)
        if not tv:
            out["reason"] = "version-resolve"
            _ay_node_log("FAIL version-resolve expr=%r avail=%d（engines 不可解析/无满足版，维持现状）"
                         % (expr, len(avail)))
            return out
        out["version"] = tv
        cur = _ay_node_current_v()
        cache_bin = AY_NODE_CACHE + "/" + tv + "/bin/node"  # 前置（幂等闸体检要用）
        # 幂等闸升级（12-26 第二轮升级失败根治）：旧闸只验 /opt 链 node 健康，
        # "缓存存在但 npm 坏"（=vc131 事故遗留形态）永远 SKIP 不修——标记在+node
        # 活着就当一切正常，npm 一炸到天荒地老。现改缓存完整性体检：
        #   node 证=缓存 node 直跑 -v；npm 证=缓存 npm 直跑 --version；
        #   symlink 证=bin 三件在位（npm/npx 必须是可解析 symlink）。
        # 任一不过 → 不 SKIP，走重铺（删坏缓存→正本 cp -a→stub 体检→双证→ACTIVE，
        # 见 _ay_node_link_cache；正本 stub 已是正确相对路径，重铺即用）。
        def _cache_ok():
            try:
                b = cache_bin.rsplit("/", 1)[0]
                if not (os.path.islink(b + "/npm") and os.path.islink(b + "/npx")):
                    return False
                r1 = subprocess.run([cache_bin, "--version"], capture_output=True,
                                    text=True, timeout=10)
                if r1.returncode != 0 or not (r1.stdout or "").strip().startswith("v"):
                    return False
                r2 = subprocess.run([cache_bin, b + "/npm", "--version"],
                                    capture_output=True, text=True, timeout=15)
                return r2.returncode == 0 and bool((r2.stdout or "").strip())
            except Exception:
                return False
        if cur == tv and os.path.exists(_ay_node_flagpath(tv)) and _cache_ok():
            _ay_node_log("SKIP done=%s node=%s（幂等闸命中：缓存完整性体检过）" % (tv, cur))
            out.update(ok=True, skipped=True)
            return out
        if cur == tv and os.path.exists(_ay_node_flagpath(tv)) and not _cache_ok():
            _ay_node_log("幂等闸体检不过（缓存存在但 npm/node 链坏）→ 走重铺")
        fname = "node-%s-linux-arm64.tar.xz" % tv
        part = AY_NODE_ROOT + "/." + fname + ".part"
        unpack = AY_NODE_ROOT + "/.unpack-" + tv
        dest = AY_NODE_ROOT + "/" + tv
        if not (os.path.exists(cache_bin) and os.path.exists(dest + "/bin/node")):
            # 正本缺失才走下载（缓存自愈/正本复用先走，免重下 §4.1 步骤 3-4）
            if not os.path.exists(dest + "/bin/node"):
                os.makedirs(AY_NODE_ROOT, exist_ok=True)
                got = None
                for base in AY_NODE_DIST_URLS:
                    try:
                        dl, n = _ay_node_download(base + "/" + tv + "/" + fname, part)
                        want = _ay_node_expected_sha(tv, fname, base)
                        if dl != want:
                            try:
                                os.remove(part)
                            except OSError:
                                pass
                            _ay_node_log("SHA MISMATCH from %s got=%s want=%s → 换源"
                                         % (base, dl[:12], want[:12]))
                            continue
                        got = dl
                        out["bytes"] = n
                        out["source"] = base
                        out["sha256"] = got
                        break
                    except Exception as e:
                        _ay_node_log("源失败 %s: %s" % (base, str(e)[:120]))
                        try:
                            os.remove(part)
                        except OSError:
                            pass
                if got is None:
                    out["reason"] = "download"
                    _ay_node_log("FAIL download 双源皆败（引擎对 node 的 blocked 状态维持现状）")
                    return out
                try:
                    with open(dest + ".sha256", "w", encoding="utf-8") as f:
                        f.write("%s  %s\n" % (out["sha256"], fname))
                except Exception:
                    pass
                # 抽取（.unpack → 原子改名到正本位；坏档即弃，.part 清理）
                # ★FUSE 坑备忘（2026-12-25 vc131 生产事故）：/sdcard FUSE 存不了
                # symlink——官方 tarball 里 bin/npm、bin/npx 的 symlink 会在抽取时被
                # 摊平成"目标内容"的常规文件（bin/npm=54B stub，内部相对路径在 bin/
                # 位解析不到）。正本位保持 stub 常规文件即可，别试图在 /sdcard 建
                # symlink；缓存装载（_ay_node_link_cache→_ay_node_rebuild_bin_links）
                # 时按 _ORIG_LINKS 重建正确相对 symlink——重建动作只在 /data/local/tmp
                # （支持 symlink）做。
                try:
                    shutil.rmtree(unpack, ignore_errors=True)
                    _ay_node_extract(part, unpack)
                    if os.path.exists(dest):
                        shutil.rmtree(dest)
                    os.replace(unpack, dest)
                except Exception as e:
                    shutil.rmtree(unpack, ignore_errors=True)
                    out["reason"] = "extract"
                    _ay_node_log("FAIL extract: " + str(e)[:160])
                    return out
                finally:
                    try:
                        os.remove(part)
                    except OSError:
                        pass
        # 装载+切链+自证（引擎此刻必然未跑：T1 在 exec 前 / T2 在 stop 后 install 前）
        ok, detail = _ay_node_link_cache(tv)
        if not ok:
            out["reason"] = "self-check"
            out["detail"] = detail
            _ay_node_log("FAIL " + detail)
            return out
        os.makedirs("/opt/dsh", exist_ok=True)
        with open(_ay_node_flagpath(tv), "w", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S") + " trigger=" + trigger + "\n")
        _ay_node_prune_old(tv)
        out["ok"] = True
        out["ms"] = int((time.time() - t0) * 1000)
        _ay_node_log("OK %s bytes=%s ms=%d（正本 %s）" % (tv, out.get("bytes", "-"), out["ms"], dest))
        return out
    except Exception as exc:
        out["error"] = str(exc)[:200]
        _ay_node_log("FAIL %s: %s" % (out.get("reason") or trigger, str(exc)[:200]))
        return out


def _ay_node_guard_sh_text():
    """B3 守卫轻脚本正本（~20 行 sh，只判断+拉旗，零下载零依赖，§5.2）：
    node 与 done 标记一致→秒过；否则拉 pending 旗，launcher.py 看门狗消费旗子跑
    完整 ensure。任何路径都 exit 0（绝不挡引擎 exec——旧 node 照跑）。"""
    return "#!/bin/sh\n" \
        "# ay-ensure-node.sh — node 自更新守卫（launcher.py 拉起链预落 /opt/dsh-app/）\n" \
        "# 职责=只判断+拉旗（设计稿 §5.2）；重活（下载/校验/抽取/切链）全在 launcher.py 侧。\n" \
        "DONE=$(ls /opt/dsh/.node-ensure-done-* 2>/dev/null | head -1)\n" \
        "CURV=$(/opt/node/bin/node --version 2>/dev/null)\n" \
        "if [ -n \"$DONE\" ] && [ -n \"$CURV\" ]; then\n" \
        "    TV=$(basename \"$DONE\" | sed 's/^\\.node-ensure-done-//')\n" \
        "    [ \"$TV\" = \"$CURV\" ] && exit 0\n" \
        "fi\n" \
        "mkdir -p /opt/dsh 2>/dev/null\n" \
        "touch /opt/dsh/.node-ensure-pending 2>/dev/null\n" \
        "exit 0\n"


def _ay_ensure_guard_deploy():
    """守卫脚本落位 /opt/dsh-app/ay-ensure-node.sh（幂等，同内容不重写；失败不阻断）。"""
    try:
        os.makedirs("/opt/dsh-app", exist_ok=True)
        txt = _ay_node_guard_sh_text()
        try:
            with open(AY_NODE_GUARD_SH, "r", encoding="utf-8") as f:
                if f.read() == txt:
                    return True
        except Exception:
            pass
        tmp = AY_NODE_GUARD_SH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(txt)
        os.chmod(tmp, 0o755)
        os.replace(tmp, AY_NODE_GUARD_SH)
        return True
    except Exception as e:
        _ay_node_log("守卫脚本落位失败（不阻断）: " + str(e)[:120])
        return False


def _ay_node_watchdog():
    """pending 旗看门狗（daemon）：60s 周期；旗在→消费（先删旗防重复）跑 ensure；
    每周期顺带 /opt/node/bin 三 symlink 探活自愈（微秒级，12-26 第二道底）。"""
    while True:
        time.sleep(60)
        try:
            _ay_node_relink_optbin()
        except Exception:
            pass
        try:
            if os.path.exists(AY_NODE_PENDING):
                try:
                    os.remove(AY_NODE_PENDING)
                except OSError:
                    pass
                ensure_node(trigger="pending-flag")
        except Exception:
            pass


def _ay_node_relink_optbin():
    """/opt/node/bin 三 symlink 探活+自愈重指（12-26 加固，第二道底）：
    缓存 /data/local/tmp/ay-node 被清（清理工具/系统回收）时三件 symlink 悬空，
    引擎重启必炸（spawn ENOENT）。这里逐件探活：不可解析→重指缓存现役版本的
    对应件；缓存里 node 实体都没有→置 pending 旗（ensure 链从正本重装缓存）。
    纯文件存在性检查，微秒级，挂在启动链与 pending 看门狗周期，绝不挡引擎 exec。"""
    try:
        cache = AY_NODE_CACHE
        cands = [d for d in (os.listdir(cache) if os.path.isdir(cache) else [])
                 if os.path.isfile(cache + "/" + d + "/bin/node")]
        cands.sort(reverse=True)  # 版本目录名 vN.N.N 字典序=最新
        if not cands:
            # 缓存全无：拉旗让 ensure 从正本重装（§4.1 步骤 5 既有路径），自愈交给它
            try:
                os.makedirs("/opt/dsh", exist_ok=True)
                open(AY_NODE_PENDING, "a").close()
            except Exception:
                pass
            return
        tgt = cache + "/" + cands[0] + "/bin"
        os.makedirs("/opt/node/bin", exist_ok=True)
        for name in ("node", "npm", "npx"):
            p = "/opt/node/bin/" + name
            if os.path.exists(p):  # exists 对 symlink=解析到真件才 True，悬空=False
                continue
            try:
                tmp = p + ".new"
                try:
                    os.remove(tmp)
                except OSError:
                    pass
                os.symlink(tgt + "/" + name, tmp)
                os.replace(tmp, p)
                _ay_node_log("RELINK /opt/node/bin/%s → %s/%s（缓存自愈重指）" % (name, cands[0], name))
            except Exception:
                pass
    except Exception:
        pass


def _ay_node_boot():
    """T1 启动守卫（后台线程，绝不阻塞面板启动）：守卫脚本落位 → ensure 幂等跑
    （done+node 匹配秒回 SKIP；否则真下载）→ 进 pending 看门狗循环。"""
    try:
        _ay_node_relink_optbin()
    except Exception:
        pass
    try:
        _ay_ensure_guard_deploy()
    except Exception:
        pass
    try:
        ensure_node(trigger="boot")
    except Exception:
        pass
    try:
        _ay_node_watchdog()
    except Exception:
        pass


GITEE_BASE_RE = re.compile(r'^rootfs-base-([0-9]{8})-r([0-9]+?)(?:\.tar\.xz)?$', re.I)


def _gitee_base_verkey(name):
    """rootfs-base-<yyyymmdd>-rN 资产名 → (日期, rN) 排序键；不匹配返回 None。"""
    m = GITEE_BASE_RE.match(name or "")
    return (int(m.group(1)), int(m.group(2))) if m else None


def _gitee_asset_size(url):
    """资产字节数兜底取值（vc134 ①）：gitee API 实测 releases 列表与 tags 详情的
    assets[].size 都回 null（2026-12-20 base-r3/r4 实弹），虚 0 会让前端显示
    "0 MB"——对下载 URL 发 HEAD 读 Content-Length；拿不到返回 None（前端显
    「大小未知」，宁缺勿假）。"""
    if not url:
        return None
    try:
        import urllib.request as _ur
        req = _ur.Request(url, method="HEAD",
                          headers={"User-Agent": "aiyayi-launcher-vc134"})
        with _ur.urlopen(req, timeout=10) as f:
            n = int(f.headers.get("Content-Length") or 0)
        return n or None
    except Exception:
        return None


def _gitee_release_probe():
    """vc56 ②→vc134（2026-12-20 李浩实测两病修）：gitee Release 整包源探测（只读）。
    ①「最新资产」=扫最近 8 个 release 收集全部 rootfs-base-<yyyymmdd>-rN 候选，
      按 (yyyymmdd, rN) 取最大——不再按 API 返回序取第一个命中（实测 base-r3 在
      base-r4 之前返回，曾把更旧的 r3 当最新报出）。
    ②size：API 的 assets[].size 实测恒 null → 资产 size 兜底走 HEAD Content-Length
      （实测 rootfs-base-20261215-r1.tar.xz = 70652468 字节）；拿不到为 None，
      前端显「大小未知」，不虚报 0 MB。
    ③版本门（新）：资产 (日期, rN) 与已装基线（_local_rootfs_version，即
      env-version.json 的 rootfs-base-<yyyymmdd>-rN）比对——更新才 available=True
      提示「有新资产」可点确认；相同/更旧 → available=False + note「已是最新」，
      前端确认钮不渲染升级流；基线读不到 → 无法比对，保持可升级（不误拦）。
    旧名 aiyayi-rootfs-* 资产无 (日期,rN) 结构，不进门控，保持旧行为可升级。"""
    url = "https://gitee.com/api/v5/repos/%s/%s/releases?per_page=8" % (GITEE_OWNER, GITEE_REPO)
    key = _read_gitee_key()
    if key:
        url += "&access_token=" + key
    try:
        import urllib.request as _ur
        req = _ur.Request(url, headers={"User-Agent": "aiyayi-launcher-vc56"})
        with _ur.urlopen(req, timeout=15) as f:
            rels = json.loads(f.read().decode("utf-8"))
    except Exception as exc:
        return {"ok": False, "available": False, "error": "gitee 查询失败: " + str(exc)[:120]}
    cands = []
    for rel in rels or []:
        assets = rel.get("assets") or []
        for a in assets:
            name = a.get("name") or ""
            m = GITEE_ASSET_RE.match(name)
            if not m:
                continue
            sha = None
            for x in assets:
                if x.get("name") == name + ".sha256":
                    sha = x.get("browser_download_url")
                    break
            # 案I：双命名版本提取（组1=旧名，组2=新名，恰一个非空——GiteeSource.java 同款）
            ver = m.group(1) or m.group(2)
            cands.append({"asset": name, "version": ver, "size": a.get("size"),
                          "url": a.get("browser_download_url"), "sha256_url": sha,
                          "tag": rel.get("tag_name"), "published": rel.get("created_at"),
                          "verkey": _gitee_base_verkey(name)})
    if not cands:
        return {"ok": True, "available": False,
                "note": "gitee Release 无 rootfs 整包资产（整包升级源未开通）"}
    keyed = [c for c in cands if c["verkey"]]
    best = max(keyed, key=lambda c: c["verkey"]) if keyed else cands[0]
    size = best["size"]
    if not size:
        size = _gitee_asset_size(best["url"])
    out = {"ok": True, "version": best["version"], "asset": best["asset"],
           "size": size, "url": best["url"], "sha256_url": best["sha256_url"],
           "tag": best["tag"], "published": best["published"]}
    if best["verkey"]:
        local_v = _local_rootfs_version()
        lk = _gitee_base_verkey(local_v)
        if lk is None:
            out["available"] = True
            out["gate"] = "unverifiable"
            out["note"] = "已装基线不可读（%s），无法比对是否更新" % (local_v or "无标记")
        elif best["verkey"] > lk:
            out["available"] = True
            out["gate"] = "newer"
        else:
            out["available"] = False
            out["gate"] = "same" if best["verkey"] == lk else "older"
            out["note"] = ("已是最新（已装 %s）" % local_v
                           if best["verkey"] == lk else
                           "已装基线更新，无需升级（已装 %s，gitee 最新 %s）"
                           % (local_v, best["version"]))
    else:
        out["available"] = True  # 旧命名资产无版本门，保持旧行为
    return out


def _shim_engine_dir():
    """解析 /usr/local/bin/dsh shim 实际指向的引擎根目录。
    支持两种 shim 形态：sh 脚本（exec 行）与 symlink（realpath）。
    返回引擎根（如 /opt/dsh2-engine）；缺/读不了/解析不出返回 None（调用方兜底）。
    （2026-12-04 实弹修正：PlanB 切 shim 后 ENGINE_DIR 常量仍是 /opt/dsh（rc.1 残留），
    启动链已指 dsh2-engine 而版本探针没跟——shim 是启动链真指针，解析它自动跟随。）"""
    try:
        real = os.path.realpath("/usr/local/bin/dsh")
        if real != "/usr/local/bin/dsh" and os.path.isdir(real):
            return real
        with open("/usr/local/bin/dsh", "r", encoding="utf-8", errors="replace") as f:
            text = f.read()
        m = re.search(r"(/[^'\"\s]+)/node_modules/@deepseek-ai/dsh/", text)
        return m.group(1) if m else None
    except Exception:
        return None


def _engine_local_version():
    """shim 优先版引擎实包版本：shim 解析出的引擎目录 → ENGINE_DIR 兜底。"""
    shim_dir = _shim_engine_dir()
    if shim_dir:
        try:
            with open(shim_dir + "/node_modules/@deepseek-ai/dsh/package.json", "r", encoding="utf-8") as f:
                v = json.load(f).get("version")
                if v:
                    return v
        except Exception:
            pass
    try:
        with open(ENGINE_DIR + "/node_modules/@deepseek-ai/dsh/package.json", "r", encoding="utf-8") as f:
            return json.load(f).get("version")
    except Exception:
        return None


def _engine_compat_preflight():
    """升级前兼容性预检（vc81 ⑤ 语义修正：必需/可选分组）。
    来历：李浩 08:17「无效预检显示清理一下」——旧口径 6 项全按 ✗ 红叉显示，
    其中 4 项（speech/auth/search/phone patch）在 minimal 包下**设计性缺失**
    （本壳引擎 --patch /opt/dsh-app/ai.patch.yml 单 overlay 取代四件，引擎源码
    实证；minimal rootfs 本就不烤这 4 个文件），残局与全新导入显示一模一样，
    永远亮红叉但不是故障。
    分组判据（本批核对于 12-13，证据链见 vc81 报告 §⑤）：
      - dsh-web.patch.yml：引擎启动 --patch 挂的 web patch（夜班台账 11：rootfs
        出厂资产，GuestSetup/mig 重放会带）——必需项；
      - speech/auth/search/phone 4 patch：完整机四件，本壳被 ai.patch.yml overlay
        取代——可选项（装了才有对应能力，缺失显示灰色中性态不亮红叉）；
      - proot-dns.mjs：dsh-go/direct DNS 修正件（NODE_OPTIONS --import 指路，
        本壳 launcher 自身 NODE_OPTIONS 注释有它但引擎启动链未挂）——可选。
    本函数只管数据分组；"是否允许升级"判定完全不在这里（预检本来就不拦）。"""
    checks = []
    # ——必需项（引擎起得来的最小资产；缺失=红字，真该修）——
    checks.append({"item": "/etc/dsh-app/dsh-web.patch.yml",
                   "ok": os.path.exists("/etc/dsh-app/dsh-web.patch.yml"),
                   "required": True,
                   "label": "引擎 web patch（启动链挂载）"})
    # ——可选项（能力扩展件；缺失=中性态「可选·未安装」，不是故障）——
    for f, cap in (("/opt/dsh-app/speech.patch.yml", "语音能力 patch"),
                   ("/opt/dsh-app/auth/auth.patch.yml", "鉴权能力 patch"),
                   ("/opt/dsh-app/search.patch.yml", "搜索能力 patch"),
                   ("/opt/dsh-app/phone/phone.patch.yml", "手机桥能力 patch"),
                   ("/opt/dsh-go/direct/proot-dns.mjs", "DNS 修正件（dsh-go/direct）")):
        checks.append({"item": f, "ok": os.path.exists(f),
                       "required": False, "label": cap})
    # 汇总行：让用户一眼看懂"这不是坏"（必需齐+可选缺 N 的典型 minimal 形态）
    req_missing = [c for c in checks if c["required"] and not c["ok"]]
    opt_missing = [c for c in checks if not c["required"] and not c["ok"]]
    if not req_missing and opt_missing:
        checks.append({"item": "summary", "required": False, "ok": True,
                       "label": ("核心组件齐备；%d 项扩展能力未安装（minimal 包常态，非故障）"
                                 % len(opt_missing))})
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
        # node-ensure T3（2026-12-25 vc131/vc135 批）：fresh 首装链前置——npm install
        # 前 node 先就位（幂等：done+node 匹配秒回）；失败不阻断，npm 照试（诚实降级）。
        # 此刻实例已停，切链无热换风险。
        ensure_node(trigger="engine-worker")
        r1 = subprocess.run(["npm", "install", "@deepseek-ai/dsh@" + target,
                             "--registry=https://registry.npmjs.org"],
                            cwd=ENGINE_DIR, capture_output=True, text=True, timeout=600)
        v_after = _engine_local_version()
        if v_after != target:
            r2 = subprocess.run(["npm", "install", "@deepseek-ai/dsh@" + target,
                                 "--registry=https://registry.npmjs.org"],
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
    # 面板重启后内存态清零：从状态文件恢复上次检查结果（最新版/检查时间）。
    # 2026-11-30 平移批①：恢复只属非 self 世界——self（3091）check 直接拒（vc44 ⑥口径），
    # 自家实例不应写出也不应继承 engine-check-state.json（旧世界检查账不进自家卡）。
    if not SELF_MODE:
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
        # vc54 ②：status 透传环境版本对比（前端按钮态由 deploy_pending 驱动——
        # 页面刷新/重启面板不丢「更新待部署」态，不必先点 check）。
        try: s["env_version"] = api_env_version()
        except Exception: pass
        # vc56 ①：npm 对比 + gitee 整包源探测透传（前端按钮态三通道驱动）。
        try: s["npm"] = _npm_latest_compare()
        except Exception as exc: s["npm"] = {"ok": False, "error": str(exc)[:100]}
        try: s["gitee"] = _gitee_release_probe()
        except Exception as exc: s["gitee"] = {"ok": False, "available": False,
                                               "error": str(exc)[:100]}
        # vc53 ③→vc54 ②：自家环境=环境包换代口径（真对比+深链）。
        s["desc_idle"] = ("自家引擎随环境版本走（rootfs /opt/dsh 资产整包，非 npm in-place）。"
                          "「检查更新」=本地 rootfs 版本 vs APP 内资产版本真对比；有差 → "
                          "「更新待部署」→ aiyayi://env-upgrade 经 APP 重解包（配置自动迁移）。")
        s["desc_confirm"] = ("环境换代经 APP 侧执行：aiyayi://env-upgrade → APP 重解包新资产"
                             " → 迁移重放 → 自动拉起。面板零参与（vc53 拆分：面板 proot 内不动引擎）。")
    else:
        s["desc_idle"] = "升级影响 3082 专用隔离目录，不动官方 3080 的 /opt/dsh 共享包。"
        s["desc_confirm"] = "把 3082 专用引擎从 {from} 更新到 {to}？流程：备份→停实例→安装→重启→验证。"
    return {"ok": True, "engine": dict(s, self_mode=SELF_MODE)}


def api_engine_check():
    if SELF_MODE:
        # vc44 ⑥→vc53 ③：自家引擎随环境版本走（rootfs 资产整包），面板内 npm in-place
        # 更新=错误动作（且面板无权重启引擎，动作链断头）——面板永远不做 npm 动作。
        # vc54 ②c【真对比语义恢复】：check 恢复"本地 vs 上游"真对比——上游=APP APK 内
        # 资产版本（经 env-upgrade.json 账本，EngineManager.upgradeRootfs 重解包时写），
        # 本地=盘上 rootfs 版本标记。有差 → deploy_pending=true + deep_link 引导
        # （点「更新待部署」→ aiyayi://env-upgrade → APP 侧重解包+迁移重放+重拉）。
        try:
            ev = api_env_version()
        except Exception as exc:  # 对比链故障不挡自报（降级回 vc53 只读口径）
            ev = None
        # vc56 ①：npm 真对比（只查官方 registry，零动作——升级执行件=APP 侧深链）。
        try:
            npm = _npm_latest_compare()
        except Exception as exc:
            npm = {"ok": False, "error": str(exc)[:100], "local": _engine_local_version()}
        # vc56 ②：gitee 整包源探测（李浩定案的 rootfs 整包线上源；资产未上传时
        # available=false 如实显示「整包升级源未开通」——不猜不装假源）。
        try:
            gitee = _gitee_release_probe()
        except Exception as exc:
            gitee = {"ok": False, "error": str(exc)[:100], "available": False}
        out = {"ok": True, "self_mode": True, "local": _engine_local_version(),
               "npm": npm, "gitee": gitee, "env_version": ev}
        # 上游/待部署口径沿用 vc54 语义；npm 通道有新版时 deploy 语义让位
        # engine-npm-upgrade（前端按 npm.upgrade_pending 选深链）。
        out["up_to_date"] = ev.get("up_to_date") if ev else None
        out["deploy_pending"] = ev.get("deploy_pending") if ev else None
        out["deep_link"] = ev.get("deep_link") if ev else None
        out["latest"] = (ev.get("upstream") or {}).get("runtime_version") if ev else None
        out["guidance"] = ev.get("guidance") if ev else None
        return out
    local = _engine_local_version()
    try:
        # 2026-12-07 弃镜像直连官方 registry；官方失败（网络抖动/DNS）重试一次。
        try:
            r = subprocess.run(["npm", "view", "@deepseek-ai/dsh", "version",
                                "--registry=https://registry.npmjs.org"],
                               capture_output=True, text=True, timeout=30)
            latest = (r.stdout or "").strip()
        except Exception:
            r = subprocess.run(["npm", "view", "@deepseek-ai/dsh", "version",
                                "--registry=https://registry.npmjs.org"],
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
        # vc53 ③→vc54 ②b→vc56 ①：面板不做 npm in-place（vc44 ①边界不变）；更新入口=
        # 深链交 APP 执行，按对比结果分流：npm 新版→aiyayi://engine-npm-upgrade
        # （引擎轻量升级，APP 侧备份→一次性 proot npm install→校验→重拉→失败回滚）；
        # rootfs 换代/gitee 资产→aiyayi://env-upgrade（重解包+迁移重放+重拉）。
        # 面板无动作、只给深链与引导文案。
        try:
            npm = _npm_latest_compare()
        except Exception as exc:
            npm = {"ok": False, "error": str(exc)[:100]}
        if npm.get("blocked") and npm.get("engines"):
            # node-ensure T2（2026-12-25 vc131/vc135 批）：升级链 blocked 前置——
            # node 闸拦死升级时先跑 ensure（幂等，引擎此刻未跑热换风险=0），成功后
            # 重查 node_ok 翻 true → 落到下方 upgrade_pending 分支正常发 npm 升级引导；
            # 失败维持 blocked 现状（诚实降级，引导文案不变）。
            _er = ensure_node(trigger="engine-update")
            if _er.get("ok"):
                try:
                    npm = _npm_latest_compare()
                except Exception:
                    pass
        if npm.get("upgrade_pending") and npm.get("target"):
            return {"ok": False, "self_mode": True, "channel": "npm",
                    "deep_link": npm["deep_link"],
                    "target": npm["target"],
                    "guidance": ("引擎可升级 %s → %s（官方 npm registry 线上源，不动 rootfs）。"
                                 "点「升级引擎 · 线上源」或 %s 深链交给 APP 执行"
                                 "（备份→停引擎→npm 安装→校验→自动重拉，失败自动回滚）。"
                                 % (npm.get("local"), npm["target"], npm["deep_link"]))}
        try:
            gt = _gitee_release_probe()
        except Exception as exc:
            gt = {"available": False}
        if gt.get("available"):
            # vc134 ②：gitee.available 已内建版本门（新资产才 True；基线不可读=
            # unverifiable 保持可升级，note 里如实说明）——此处直接透传引导。
            return {"ok": False, "self_mode": True, "channel": "gitee",
                    "deep_link": "aiyayi://env-upgrade?source=gitee",
                    "guidance": ("gitee 整包源有新 rootfs 资产 v%s。点「整包升级」交给 APP："
                                 "下载（%s）→ sha256 校验 → 重解包 → 迁移重放 → 自动拉起。"
                                 % (gt.get("version"),
                                    ("%.1f MB" % (gt["size"] / 1048576.0)) if gt.get("size") else "大小未知"))}
        if gt.get("gate") in ("same", "older"):
            # vc134 ③：版本门拦下（资产与基线相同/更旧）——明确说"已是最新"，
            # 不再与 npm 混流成"无新版且整包源未开通"的误导话术。
            return {"ok": False, "self_mode": True,
                    "guidance": ("npm 无新版；整包升级源无更新资产（%s）——环境已是最新。"
                                 % gt.get("note", "已是最新"))}
        return {"ok": False, "self_mode": True,
                "deep_link": "aiyayi://env-upgrade",
                "guidance": ("npm 无新版%s；rootfs 换代沿 vc54 口径：点「更新待部署」"
                             "或 aiyayi://env-upgrade 深链交给 APP 执行（配置自动迁移，"
                             "完成自动拉起）。面板零参与。"
                             % ("且 gitee 整包源未开通（等资产上传）"
                                if not gt.get("available") else ""))}
    target = str((body or {}).get("version", "")).strip()
    if not _ver_ok(target):
        raise ApiError("version 必须是 x.y.z 形式（仅数字与点）")
    if ENGINE_STATE.get("phase") == "running":
        return {"ok": False, "error": "更新任务进行中，请勿重复启动"}
    _engine_set(phase="running", step="启动", error=None, updated_to=None)
    threading.Thread(target=_engine_worker, args=(target,), daemon=True).start()
    return {"ok": True, "message": "引擎更新任务已启动（隔离目录 /opt/dsh2-engine，不影响 3080）", "target": target}


# ======================================================================
# vc54 ②：引擎换代检测（李浩拍板=环境包换代非 npm in-place）。
# 本地口径 = 盘上 rootfs 版本标记（APP RuntimeExtractor 解包后写 rootfs.version）
#           + rootfs 内引擎实包版本（/opt/dsh package.json，_engine_local_version 同源）；
# 上游口径 = APP APK 体外账本 env-upgrade.json（APP 侧 EngineManager.upgradeRootfs()
#           重解包时写入：{upstream_runtime_version, upstream_apk_version, ts}，
#           落 panel-port.json 同款共享位 /sdcard/1/dsh/——proot 可读实证区，账本方案
#           对齐 runtime-url/panel-port 惯例，零端口、零权限雷区）。
# 有差 → deploy_pending=true → 前端显示「更新待部署」按钮 → 点击跳 aiyayi://env-upgrade
# （APP WebView 拦截 → RuntimeExtractor 重解包 + 迁移重放 + 重拉）；浏览器场景深链由
# 系统分发给 APP。APP 未跑新解包流程时账本不存在/滞后 → 检测结果如实「未检测到新资产」。
# ======================================================================

ENV_UPGRADE_LEDGER = "/sdcard/1/dsh/env-upgrade.json"

# 共享账本只读候选（vc54 修正口径：面板 proot 不 bind /sdcard——APK startPanel 只挂
# launcher.py/config.json/panel-ledger→/root/.dsh-launch 三条，共享位读不到；
# 主读位=rootfs 内 DSH_HOME 账本（APP EnvLedger 写），共享位/app-specific 为人类
# 巡检与备份位。环境变量 fallback 供纯 proot 自测注入，仅显式设置时生效。）
def _env_ledger_candidates():
    cands = ["/root/.dsh-launch/env-upgrade.json",
             ENV_UPGRADE_LEDGER,
             "/storage/emulated/0/Android/data/com.aiyayi.launcher/files/env-upgrade.json"]
    _env = os.environ.get("AY_ENV_UPGRADE_LEDGER", "")
    if _env:
        cands.insert(0, _env)  # 自测注入位（仅显式设置时生效，产码路径不受影响）
    return cands


def _local_rootfs_version():
    """盘上 rootfs 版本标记（RuntimeExtractor 装机时写；proot 视角宿主 filesDir 不可见
    ——读 rootfs 内 DSH_HOME 账本 env-version.json（APP persistToken/换代链每次写），
    共享位镜像为次。"""
    for path in ("/root/.dsh-launch/env-version.json",
                 "/sdcard/1/dsh/env-version.json",
                 "/storage/emulated/0/Android/data/com.aiyayi.launcher/files/env-version.json"):
        try:
            with open(path, "r", encoding="utf-8") as f:
                v = (json.load(f) or {}).get("version")
            if v:
                return str(v)
        except Exception:
            continue
    return None


def _local_engine_version():
    """rootfs 内引擎实包版本（/opt/dsh package.json——拉起链 exec /usr/local/bin/dsh
    shim 的实包路径，与 _engine_local_version 同源；self 口径引擎版本随 rootfs 资产走）。"""
    return _engine_local_version()


def api_env_version():
    """GET /api/env/version（vc54 ②a/c）：本地环境版本 vs APP APK 内资产版本对比。
    纯只读对比，零动作零信号（动 rootfs 是 APP 侧 RuntimeExtractor 的权）。
    回执：{ok, self_mode, local:{rootfs,engine}, upstream:{runtime_version,apk_version,ts}|null,
           up_to_date, deploy_pending, deep_link, guidance}。
    up_to_date 判据：双方版本齐全且相等；任一侧缺版本=未知（不猜，显式提示）。"""
    local = {"rootfs": _local_rootfs_version(), "engine": _local_engine_version()}
    upstream = None
    for path in _env_ledger_candidates():
        try:
            with open(path, "r", encoding="utf-8") as f:
                j = json.load(f) or {}
            if j.get("upstream_runtime_version"):
                upstream = {"runtime_version": str(j.get("upstream_runtime_version")),
                            "apk_version": str(j.get("upstream_apk_version") or ""),
                            "ts": str(j.get("ts") or "")}
                break
        except Exception:
            continue
    if upstream is None:
        # 账本缺位=APP 侧从未跑过/没写账（环境装好后首次启动属常态）——回退读本地口径
        # 账本 env-version.json（APP persistToken 每次拉起写），有=以它为上游口径。
        for path in _env_ledger_candidates():
            try:
                with open(path.replace("env-upgrade.json", "env-version.json"),
                          "r", encoding="utf-8") as f:
                    j = json.load(f) or {}
                if j.get("version"):
                    upstream = {"runtime_version": str(j.get("version")),
                                "apk_version": str(j.get("apk_version") or ""),
                                "ts": str(j.get("ts") or ""), "source": "env-version"}
                    break
            except Exception:
                continue
    known = bool(local["rootfs"]) and bool(upstream)
    # vc138（2026-12-27 方向病修）：up_to_date 改方向感知——旧判据 `upstream == local`
    # 只认相等不认方向：本地 rootfs-base-20261226-r1 比账本 upstream 20261215-r1 新
    # （12-26 换代后账本未跟上）却被判"更新待部署"，点「更新待部署」→ APP 重解包
    # 12-19 旧资产=版本倒退。现在 (日期,rN) 序：local ≥ upstream 即无待部署；local
    # 更新=中性行如实说，绝不再引导重解包旧资产。verkey 不匹配（旧命名/异构串）=
    # 无法比方向，保守维持旧相等判据（有差仍报待部署——与旧行为一致，不新造假绿灯）。
    lk = _gitee_base_verkey(str(local["rootfs"] or ""))
    uk = _gitee_base_verkey(str((upstream or {}).get("runtime_version") or ""))
    if lk is not None and uk is not None:
        up_to_date = known and lk >= uk
        local_newer = known and lk > uk
    else:
        up_to_date = known and upstream["runtime_version"] == local["rootfs"]
        local_newer = False
    deploy_pending = bool(known and not up_to_date)
    return {"ok": True, "self_mode": True,
            "local": local, "upstream": upstream,
            "up_to_date": up_to_date if known else None,
            "deploy_pending": deploy_pending,
            "deep_link": "aiyayi://env-upgrade",
            # vc138：本地比账本新=中性行（前端灰字显示，不用红/黄警示、不渲染升级钮）
            "local_newer": local_newer,
            "guidance": ("检测到新资产 " + str(upstream["runtime_version"]) + "（APK " +
                          str(upstream.get("apk_version") or "?") + "）待部署：点「更新待部署」"
                          "经 APP 重解包（配置自动迁移），完成自动拉起。"
                          if deploy_pending else
                          ("本地环境（%s）比账本资产（%s）新——无需部署，账本将在下次换代时跟上。"
                           % (local["rootfs"], upstream["runtime_version"])
                           if local_newer else
                          "环境随 APP 资产版本走（rootfs 整包换代非 npm in-place）。"
                          "检测=本地 rootfs 版本 vs APP 内资产版本，有差经 APP 重解包部署。"))}


def _node_version_ok(v):
    """vc137（2026-12-27 体检假警报修）：node 版本语义判据，两处共用——
    major.minor 解析，major>24 或 (major==24 且 minor>=9) 即过（引擎要求 node>=24.9）。
    修掉旧硬编码前缀白名单（startswith v24/v25）对 v26.x 的误报：实机 node v26.15.1
    实际达标（引擎 package.json engines = ^24.22.3 || >=26.13.1）却被报"检查 node
    版本异常"。非 v<major>.<minor> 形态（含空串/异常输出）一律 False 不放行。"""
    m = re.match(r"v(\d+)\.(\d+)", v or "")
    return bool(m) and (int(m.group(1)) > 24 or (int(m.group(1)) == 24 and int(m.group(2)) >= 9))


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
            # vc137：语义判据（≥24.9）替代旧前缀白名单，v26.x 不再误报（v23.x 仍正确判不达标）
            items.append({"item": "node 版本", "ok": _node_version_ok(v),
                          "value": (v or "无输出") + ("（要求 ≥24.9）" if v else "")})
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
        for label, port in (("自家面板 %d" % SELF_PANEL_PORT, SELF_PANEL_PORT),
                            ("自家引擎 %d" % SELF_ENGINE_PORT, SELF_ENGINE_PORT)):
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

PAGE_TEMPLATE = r"""<!doctype html>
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
/* vc67：独立操作页（/bk /tts）可见性——body 类单一路径控制，页间互斥 */
body.view-bk #viewConsole,body.view-bk #viewDsh,body.view-bk #viewTts{display:none!important}
body.view-tts #viewConsole,body.view-tts #viewDsh,body.view-tts #viewBk{display:none!important}
body.view-bk #viewBk{display:flex;flex-direction:column;height:calc(100vh - 16px)}
body.view-tts #viewTts{display:flex;flex-direction:column;height:calc(100vh - 16px)}
/* vc30 ②（追一天终局修）：对话视图下 body 直接子元素里除 #viewDsh 外一律不渲染——
   不依赖 JS 摘挂时序/状态记忆/实机路径差异，纯 CSS 封死全部可能（含未来新增区块）。
   #tabMenu 浮层菜单单列豁免。 */
body.view-dsh > :not(#viewDsh):not(#tabMenu){display:none!important}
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
<body class="view-console">
<div id="viewDsh" hidden>
  <div class="dshbar">
    <button id="btnBackConsole" class="back" aria-label="回控制台">←</button>
    <div class="tabbar" id="tabBar"></div>
  </div>
  <div class="tabwrap" id="tabWrap"></div>
</div>
<!-- vc67：配置备份独立操作页（磁贴点击跳转，页头返回同 dshbar 先例；系统返回键走 pushState 路由） -->
<div id="viewBk" hidden>
  <div class="dshbar">
    <button class="back" data-back="console" aria-label="回控制台">←</button>
    <div class="tabbar"><button class="tab active">⚙ 配置备份</button></div>
  </div>
  <div class="tabwrap" style="padding:10px 2px">
    <div class="card" style="border:1px solid #2a3550">
      <p class="note" id="bkNotePage">DSH 配置（插件本体/插件配置/dsh 加载配置）导出成迁移包，落 /sdcard/aiyayi/backup/dsh-config/。三样口径不含凭据；还原会覆盖当前插件与配置（原件自动备份 .pre-bk-*），凭据保持现场原样，需重启引擎生效。</p>
      <div class="actions" style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
        <button id="btnBkBackup" class="btn primary" style="padding:10px 6px">💾 备份现在</button>
        <button id="btnBkRestore" class="btn ghost" style="padding:10px 6px">♻ 还原选中包</button>
      </div>
      <div class="actions" style="margin-top:8px">
        <button id="btnBkPrompt" class="btn ghost" style="padding:10px 6px;width:100%">📋 复制导出提示词</button>
      </div>
      <select id="bkPackSel" style="width:100%;margin-top:8px;background:#141c2c;color:#e8eaed;border:1px solid #2a3550;border-radius:8px;padding:8px;font-size:13px"></select>
      <p class="note" id="bkBadge" style="margin-top:6px"></p>
      <p class="note" id="bkNote" style="margin-top:4px"></p>
      <p class="note" id="bkDetail" style="margin-top:6px">加载中…</p>
    </div>
  </div>
</div>
<!-- vc67：朗读测试独立操作页（检查/试听/外跳；vc68 起"打开DSH"与主入口同链 dshOpenLocal） -->
<div id="viewTts" hidden>
  <div class="dshbar">
    <button class="back" data-back="console" aria-label="回控制台">←</button>
    <div class="tabbar"><button class="tab active">🔊 朗读测试</button></div>
  </div>
  <div class="tabwrap" style="padding:10px 2px">
    <div class="card" style="border:1px solid #2a3550">
      <p class="note">edgeTTS 桥（52123）状态与合成试听。检查/试听在此页；桥由本面板常驻拉起（案6c「启动/修复」钮）。</p>
      <p class="note" id="ttsPageState" style="margin-top:6px">状态检测中…</p>
      <div class="actions" style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px">
        <button id="btnTtsCheck" class="btn primary" style="padding:10px 6px">🔍 检查桥状态</button>
        <button id="btnTtsFix" class="btn ghost" style="padding:10px 6px">🔧 启动/修复</button>
        <button id="btnTtsTry" class="btn ghost" style="padding:10px 6px">▶ 试听一句</button>
      </div>
      <audio id="ttsAudio" controls style="width:100%;margin-top:10px;display:none"></audio>
      <div class="actions" style="margin-top:8px">
        <a class="btn ghost" id="btnTtsOpen" href="#" style="padding:10px 6px;text-align:center;display:block">📖 打开 DSH 对话页（听全文）</a>
      </div>
      <p class="note" style="font-size:10px;margin-top:8px">取数链与主入口「进入 DSH」同源同命（vc68：同一 dshOpenLocal 函数）。</p>
    </div>
  </div>
</div>
<div id="viewConsole">
<header>
  <div class="titles"><h1>娅伊面板</h1><p class="sub">aiyayi-launcher · 我们自己的壳</p></div>
</header>

<div class="hint" id="pwaHint">
  <span>浏览器菜单 → 「添加到主屏幕」，可像 APP 一样打开</span>
  <button id="hintClose" aria-label="关闭提示">×</button>
</div>

<div id="hdBanner" style="display:none;background:#3a1215;border:1px solid #ff6b6b;color:#ffd9d9;border-radius:10px;padding:10px 12px;margin:0 0 12px">
  <span style="font-size:13px">🚨 引擎半死（TCP 通但 HTTP 无响应）——聊天页会一直打不开。</span>
  <button id="btnHdFix" style="margin-left:8px;background:#ff6b6b;border:none;color:#1a0505;border-radius:8px;padding:6px 12px;font-weight:600">点此修复</button>
</div>

<div class="card">
  <a class="btn dsh" id="btnDsh" href="#">进入 DSH →</a>
  <p class="note">进入全屏标签视图：每个标签一台设备的 DSH 界面（同机内嵌、跨机 ↗ 外开；标签随远程主机自动增删）。实例停止时置灰。</p>
</div>

<div class="actions" style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:0 0 12px">
  <a class="btn ghost quick-tile" id="btnTtsTile" href="/tts" style="border:1px solid #2a3550;background:#141c2c;border-radius:10px;padding:12px 10px;text-align:center">
    <span style="font-size:17px;display:block">🎤 朗读测试</span>
    <span style="display:block;color:#8a93a6;font-size:11px;margin-top:3px" id="ttsTileState">检查 / 试听 / 状态</span>
  </a>
  <a class="btn ghost quick-tile" id="btnAdb" href="aiyayi://adb" style="border:1px solid #2a3550;background:#141c2c;border-radius:10px;padding:12px 10px;text-align:center">
    <span style="font-size:17px;display:block">🛠 手机调试</span>
    <span style="display:block;color:#8a93a6;font-size:11px;margin-top:3px">配对 / 连接 / 保活</span>
  </a>
  <a class="btn ghost quick-tile" id="btnBindTile" href="aiyayi://account" style="border:1px solid #2a3550;background:#141c2c;border-radius:10px;padding:12px 10px;text-align:center">
    <span style="font-size:17px;display:block">🌐 远程访问</span>
    <span style="display:block;color:#8a93a6;font-size:11px;margin-top:3px">绑定账号 / 设备列表</span>
  </a>
  <a class="btn ghost quick-tile" id="btnBkTile" href="/bk" style="border:1px solid #2a3550;background:#141c2c;border-radius:10px;padding:12px 10px;text-align:center">
    <span style="font-size:17px;display:block">💾 配置备份</span>
    <span style="display:block;color:#8a93a6;font-size:11px;margin-top:3px">备份 / 还原 / 导出提示词</span>
  </a>
__MIG_TILE__
</div>
<p class="note" style="margin:0 0 12px;font-size:11px;color:#666">__TILE_NOTE__</p>

<div class="card">
  <h2>DeepSeek Harness 引擎实例（端口 <span id="port">…</span>）</h2>
  <div class="status off" id="status">状态获取中…（自动刷新已开启，3s 内出数据）</div>
  <div class="actions">
    <button id="btnStart" class="btn primary">启动实例</button>
    <button id="btnEngineRestart" class="btn" style="background:#2b3b52;color:#e8eaed;display:none">重启引擎</button>
    <button id="btnStop" class="btn danger">停止实例</button>
  </div>
  <p class="note" id="rsNote" style="display:none"></p>
  <div class="kv" id="kv"></div>
  <div class="loghead" style="margin-top:10px"><span class="logmeta">自家环境拉起日志（APP 侧事件流）</span><span class="logmeta" id="bootLogCount"></span></div>
  <div class="log" id="bootLog" style="color:#33ff66;background:#0a0f0a;max-height:180px">（暂无事件——APP 内点「拉起环境」后此处实时围观）</div>
  <div id="upProg" style="display:none;margin-top:10px;border:1px solid #2a3550;border-radius:8px;padding:10px 12px;background:#101828">
    <div style="display:flex;justify-content:space-between;align-items:center">
      <b id="upProgTitle" style="color:#5b9bd5;font-size:13px">引擎升级进行中</b>
      <span id="upProgElapsed" style="color:#8a93a6;font-size:11px">已用时 0s</span>
    </div>
    <div id="upProgStages" style="margin-top:6px;font-size:12px;line-height:1.8"></div>
  </div>
  <div id="impProg" style="display:none;margin-top:10px;border:1px solid #2a3550;border-radius:8px;padding:10px 12px;background:#101828">
    <div style="display:flex;justify-content:space-between;align-items:center">
      <b id="impProgTitle" style="color:#5b9bd5;font-size:13px">环境导入进行中</b>
      <span id="impProgElapsed" style="color:#8a93a6;font-size:11px">已用时 0s</span>
    </div>
    <div style="margin-top:6px;height:6px;background:#0a0f1a;border-radius:3px;overflow:hidden">
      <div id="impProgBar" style="height:100%;width:0%;background:linear-gradient(90deg,#2d6cdf,#5b9bd5);transition:width .6s"></div>
    </div>
    <div id="impProgStages" style="margin-top:6px;font-size:12px;line-height:1.8"></div>
  </div>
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
    <label class="auto"><input type="checkbox" id="autoRefresh" checked> 自动刷新(3s)</label>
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
    <li><code>GET /api/tts/status</code> — edgeTTS 桥 52123 探活+合成试（只读展示）；<code>POST /api/tts/start</code> — 启动/修复桥（本面板常驻 proot 内 诊断→清 stale→拉→实探，案6b/6c）</li>
    <li><code>POST /api/exec</code> — 预留门，默认锁死（exec_enabled:false）</li>
    <li><code>GET /manifest.webmanifest · /sw.js · /icons/*</code> — PWA 支持</li>
  </ul>
  <p class="note">__REDLINE_NOTE__</p>
</details>

<footer>aiyayi-launcher v__VERSION__ · 127.0.0.1:__PORT__ · __FOOTER_EXTRA__</footer>
</div>
<div id="toast"></div>
<script>
// 案X②（vc102）：JS 死亡自白——任何未捕获错误显到页面顶部错误条（红底常驻），
// 不再静默死页（WebView console 不进 logcat 的取证盲区收口）。
window.addEventListener('error', function(ev){
  try{
    const b = document.getElementById('jsErrBar') || (() => {
      const bar = document.createElement('div');
      bar.id = 'jsErrBar';
      bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:#7a1f1f;color:#fff;font-size:11px;padding:6px 8px;word-break:break-all;';
      (document.body || document.documentElement).appendChild(bar);
      return bar;
    })();
    b.textContent = '⚠ 页面脚本错误：' + (ev.message || 'unknown')
        + ' @' + (ev.lineno ?? '?') + ':' + (ev.colno ?? '?');
  }catch(_e){}
});
// vc107①（案Z2 时序缺口）：tab 标签端口 bootstrap 真值——服务端插值（_render_page 把
// __AY_ENGINE_PORT__ 替换成 SELF_ENGINE_PORT），不再等 refresh() 与 tabsInit() 赛跑
// （vc106 实锤：__enginePort 在 renderStatus 首赋，tabRender 先用回落 3090 渲染后
// 无人重跑=自测壳 tab 恒显 (3090)；CDP 实测页面 __enginePort=3092 而 tab 文字 3090）。
// 运行期端口漂移仍由 refresh 侧就地改写兜底（见 refresh 内 vc107① 注释）。
window.__enginePort = __AY_ENGINE_PORT__;
const $ = (id) => document.getElementById(id);
// 案X③：元素守卫——缺失元素返回哑对象（warn 可见）而非 null，DOM 与 JS 永不互相炸级联
const __missingEl = (id) => {
  console.warn('[案X守卫] 缺元素 #' + id + '（addEventListener/setText 落哑对象）');
  const el = document.createElement('div');
  el.id = '_missing_' + id;
  el.style.display = 'none';
  el.classList.add('__missing');
  el.setAttribute = function(){}; el.removeAttribute = function(){};
  el.addEventListener = function(){};
  return el;
};
const _$raw = document.getElementById.bind(document);
document.getElementById = function(id){
  const el = _$raw(id);
  return el || __missingEl(id);
};
function esc(s){const d=document.createElement('div');d.textContent=String(s??'');return d.innerHTML;}
let instRunning = false;
let instRuntimeAlive = null;   // vc37：自家环境 3090 活性（点「进入 DSH」时现查 instance_url 得来）
let engAliveStreak = 0;        // 案N 反转修（vc95）：engine_alive 连续 false 计数（粘滞判据）
let stopActive = false;        // 案S（vc97）：停止实例生命周期接管标志
let stopStartTs = null;        // 案S：停止计时锚
let stopDoneAt = null;         // 案S：停止完成时刻（账本残留强制窗口锚）
let panelFailSince = null;     // 案R（vc96）：面板自身不可达起始时刻（启动窗/观察窗语义）
let panelFailStreak = 0;       // 案R：连续失败计数
function toast(msg){
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._tm);
  toast._tm = setTimeout(() => t.classList.remove('show'), 5000);  // vc53 ③：引导文案加长到 5s（原文 2.2s 读不完流程说明）
}
async function jfetch(url, opts){
  // 案V①（vc99，16:18 磁贴永停"加载中"实锤）：fetch 无超时=后端单线程被长请求占用/
  // 网络异常时永久挂起，磁贴/状态行停在初始文案。AbortController 15s 兜底，catch 显真话。
  const ctl = new AbortController();
  const tmr = setTimeout(() => ctl.abort(), 15_000);
  let r;
  try {
    r = await fetch(url, Object.assign({}, opts || {}, { signal: ctl.signal }));
  } finally { clearTimeout(tmr); }
  let j; try { j = await r.json(); } catch(e){ throw new Error('HTTP '+r.status); }
  if (!j.ok) throw new Error(j.error || ('HTTP '+r.status));
  return j;
}
async function refresh(){
  try{
    // vc19：对话视图已把 #viewConsole 摘出 DOM——内部节点 getElementById 落空，静默跳过渲染
    if ($('autoRefresh') == null) return;
    const s = await jfetch('/api/status');
    panelFailSince = null; panelFailStreak = 0; // 案R：面板可达即复位启动窗
    hdCheck(s);   // 件C：半死横幅（有则显示人工修复按钮）
    const inst = s.instance || {};
    const running = inst.running === true;
    // 案N（vc93）：单源判据=engine_alive（后端 _engine_http_alive，与进入按钮语义对齐）
    // ——账本 running 但 HTTP 未起（重启中）时状态行显"拉起中"，进入按钮拦截。
    // 案N 反转修（vc95）：前端粘滞——后端 retries=1 消抖之上，连续 2 次 false 才判"拉起中"
    //（单次抖动假阴性不得翻转按钮态）；true 即刻恢复（先对后被盖回=单次 false 盖回实锤）。
    const engAlive = (s.engine_alive === true);
    const engAliveKnown = (s.engine_alive === true || s.engine_alive === false);
    if (!engAliveKnown) engAliveStreak = 0;
    else if (engAlive) engAliveStreak = 0;
    else engAliveStreak = (engAliveStreak || 0) + 1;
    const engAliveSolid = engAlive || engAliveStreak < 2; // 粘滞态（连续<2 次 false 视为仍活）
    // vc33：重启按钮显示逻辑（self 模式才显示；launcher 回执字段 launcher.self_mode 判）
    const isSelf = s.launcher && s.launcher.self_mode === true; // 案Y①：单源 self_mode（写死 3091 退役——自测 3093 重启钮恢复）
    const rsBtn = $('btnEngineRestart');
    if (rsBtn) rsBtn.style.display = isSelf ? '' : 'none';
    $('port').textContent = inst.port ?? '—';
    const prevPort = window.__enginePort;
    window.__enginePort = inst.port || (s.launcher && s.launcher.engine_port) || 3090; // 案Z2①：tab 标签消费
    // vc107①：端口实值变化才就地改自家标签文字（不重建标签条——防清单重建抖动/丢激活态；
    // bootstrap 真值已由服务端插值给出，这里只兜运行期漂移，如实例换端口）
    if (prevPort !== undefined && prevPort !== window.__enginePort) {
      const locT = TABS.find(t => t.id === 'local');
      const locB = document.querySelector('.tab[data-id="local"]');
      if (locT && locB) locB.textContent = locT.name.replace(/\(3090\)/, '(' + window.__enginePort + ')');
    }
    // 案Q（vc96，15:19 实锤两阶段各错一半）：重启生命周期接管状态显示——rsActive
    // （restart 在途/观察窗）期间 status 恒"重启中"（带计时），探活/缓存一律不参与
    // 渲染（单一状态机=唯一事实源，engine_alive 只在非 restart 态参与）。
    // 案S（vc97）：停止实例生命周期接管——点停瞬间 status 恒"停止中…"；停止完成后
    // 5s 内账本 running 残留强制视为已停止（15:41 实锤"停止成功仍显运行中+进入亮"）。
    const stopJustDone = (stopDoneAt !== null && Date.now() - stopDoneAt < 5000);
    if (stopActive) {
        const stTs = (stopStartTs ? Math.floor((Date.now() - stopStartTs) / 1000) : 0);
        $('status').textContent = '◌ 停止中…（' + stTs + 's）';
        $('status').className = 'status off';
    } else if (stopJustDone) {
        $('status').textContent = '○ 已停止';
        $('status').className = 'status off';
    } else if (rsActive) {
        const rsTs = (rsStartTs ? Math.floor((Date.now() - rsStartTs) / 1000) : 0);
        $('status').textContent = '◌ 重启中…（' + rsTs + 's）';
        $('status').className = 'status off';
    } else {
        $('status').textContent = engAliveKnown
            ? (engAliveSolid ? '● 运行中' : (running ? '◌ 拉起中/重启中…' : '○ 已停止'))
            : (running ? '● 运行中' : '○ 已停止');
        $('status').className = 'status ' + (engAliveKnown ? (engAliveSolid ? 'ok' : 'off') : (running ? 'ok' : 'off'));
    }
    // vc81 ②：升级窗拉起闸（UI 层）——锁在=禁「启动实例」并提示（引擎侧 upgradeActive
    // 拒绝是保险层，这里是引导层）；锁态未知（账本读不到）不误拦。
    const upLock = !!(s.upgrade_lock && s.upgrade_lock.active);
    $('btnStart').disabled = running || upLock;
    $('btnStart').textContent = upLock ? '升级中 · 禁止拉起' : '启动实例';
    $('btnStart').title = upLock ? '引擎升级进行中（npm install 约 1-10 分钟），升级完成后 APP 自动重拉' : '';
    $('btnStop').disabled = !running;
    instRunning = running;
    // v0.5.7：自家环境拉起日志围观（APK BootLogFeed 的 jsonl 事件流）
    let bl0 = null;
    try{
      const bl = await jfetch('/api/boot_log');
      bl0 = bl;
      const el = $('bootLog');
      if (bl.ok && bl.events.length){
        el.textContent = bl.events.map(e=>`[${e.ts}] [${e.level}] ${e.text}`).join('\n');
        $('bootLogCount').textContent = bl.count + ' 条';
        el.scrollTop = el.scrollHeight;
      }
    }catch(e){ /* 无日志文件时静默保持占位 */ }
    upProgressTick(s, bl0);   // vc81 ①：升级进度面板（数据源=锁态+bootlog 阶段行）
    impProgressTick(bl0);     // vc82：导入进度面板（数据源=导入账本+bootlog [localpack] 行）
    const bd = $('btnDsh');
    // vc37：runtime_alive=false（自家环境 3090 未拉起）时按钮文案引导先拉起环境
    // 案N：拦截态对齐单源——engine_alive=false（HTTP 未起）一律拦截（即使账本 running）。
    // 案Q：重启生命周期期间恒拦截（"重启中…稍候"，探活接力由 rsPoll done 分支管）。
    const rtAlive = (typeof instRuntimeAlive === 'boolean') ? instRuntimeAlive : null;
    if (stopActive || stopJustDone) {
      bd.classList.add('disabled'); bd.setAttribute('aria-disabled','true');
      bd.textContent = stopActive ? '停止中…' : '实例已停止';
    } else if (rsActive) {
      bd.classList.add('disabled'); bd.setAttribute('aria-disabled','true');
      bd.textContent = '重启中…（探活接力后可进）';
    } else if (engAliveKnown && !engAliveSolid && running) {
      bd.classList.add('disabled'); bd.setAttribute('aria-disabled','true');
      bd.textContent = '引擎拉起中/重启中…（HTTP 未就绪）稍候再进';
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
        ? ['引擎探活 · 自家 ' + (inst.port ?? 3090), engUp ? ('在线' + (inst.pid ? ' pid=' + inst.pid : '')) : '无监听（APP 拉起后显示）']
        : ['watchdog · 引擎 ' + (w.port ?? ''), w.state === 'watch' ? ('在线 pid=' + w.pid) : (w.state || '—')],  // vc44：3080 字样数据化（w.port 自带）
    ];
    $('kv').innerHTML = rows.map(([k,v]) =>
      '<div class="row"><span>'+esc(k)+'</span><b>'+esc(v)+'</b></div>').join('');
  }catch(e){
    // 案R（vc96，李浩 15:22"停止实例→点启动→面板 proot 拉起几十秒期间被判面板异常"）：
    // 面板自身不可达≠面板异常——启动/重启窗语义。60s 内=启动中等待恢复（interval 自愈），
    // 超 60s 才转异常态+重试指引（面板子状态独立于引擎磁贴，busyState 骨架两子状态并存）。
    panelFailStreak++;
    if (panelFailSince === null) panelFailSince = Date.now();
    const secs = Math.floor((Date.now() - panelFailSince) / 1000);
    const isAbort = String(e && e.name) === 'AbortError';
    if (secs < 60) {
      $('status').textContent = (isAbort ? '◌ 状态获取超时（后端忙）——' : '◌ 面板连接断开——')
          + '启动中/重启中，等待恢复（' + secs + 's）…';
      $('status').className = 'status off';
    } else {
      $('status').textContent = '● 面板异常（' + secs + 's 未恢复' + (isAbort ? '，多为后端忙' : '')
          + '）——回 APP 重启面板或检查引擎';
      $('status').className = 'status err';
    }
  }
  await refreshLog();
}
async function refreshLog(){
  try{
    // vc19：console 摘出期间 log/logMeta 不在文档流，静默跳过（回控制台后 refresh 会补渲染）
    if ($('log') == null || $('logMeta') == null) return;
    const j = await jfetch('/api/logs?n=100');
    const t = j.lines || [];
    $('log').textContent = t.length ? t.join('\n') : '（日志为空）';
    $('logMeta').textContent = (j.returned ?? 0) + '/' + (j.total_lines ?? 0) + ' 行';
    $('log').scrollTop = $('log').scrollHeight;
  }catch(e){ $('logMeta').textContent = '加载失败：' + e.message; }
}
// ===== vc81 ①：引擎升级进度面板 =====
// 数据源不用新造：APP 升级链本就把 [vc56]/[vc13]/[vc58] 阶段行写进 boot-log.jsonl
// （EngineManager.upgradeEngineNpm 链），过滤升级相关行映射成阶段列表 + 各阶段耗时
// （事件行自带 ts）；npm 内部包级进度不做（脆弱且没意义），阶段级+计时诚实够用。
// 触发=锁态 active（/api/status upgrade_lock）；锁收（完成/回滚）后面板定格显示结果，
// 用户关面板或下次刷新即复位。
const UP_STAGE_PAT = /(引擎 npm 升级开始|\[vc58\] 升级暂停窗开启|\[vc13\] 面板 proot 已隔离|停引擎|\[vc58\] 孤儿清理|\[vc13\] 开窗前收尸检查|\[vc13\] 残留备份|\[vc13\] .+换目录完成|npm install @deepseek-ai\/dsh|版本校验失败|npm install 后版本校验|\[vc56\] 引擎 npm 升级完成|\[vc56\] 升级失败，自动回滚|\[vc56\] 已回滚|\[vc56\] 回滚 rename 失败|引擎升级失败|环境换代开始|\[env-upgrade\]|停引擎（换代前停机）|迁移重放（mig_pack 包复用）|重拉引擎（token 预算)/;
// vc125（2026-12-18 李浩实测升级成功但两条体验问题）：①升级中按钮还能再点=缺防并发闸
// ②看不到进度=upProg 卡只由 upgrade_lock 驱动，而 gitee 换代链（APP 侧 runEnvUpgradeFlow）
// 从不写锁账本（只有 npm 链写）→ 锁恒 unknown/active:false → 卡永不显示。
// 修法（案N 单写者纪律）：ekBusy=升级在途唯一前端闸——写点=点击执行时刻+boot_log 会话
// 重建（页面重载自愈）；解除点唯一=终态行（[env-upgrade] 换代完成/失败）或非 self 链
// phase done/error；按钮态唯一写入点=ekRender（disabled/textContent 都由它管，
// ekDisarm 在 busy 期不动按钮文案防迟到定时器盖回）。
let ekBusy = false;
let upDoneShownAt = 0;   // 升级终态定格收卡时刻（8s）
const ENV_UP_TERM_PAT = /\[env-upgrade\] 换代完成|换代失败：/;
function ekBusyRelease(){ ekBusy = false; }
function upProgressTick(s, bl){
  const box = $('upProg'); if (!box) return;
  const lockOn = !!(s && s.upgrade_lock && s.upgrade_lock.active);
  const events = (bl && bl.ok && bl.events) || [];
  // 会话边界：取最后一条 "=== session" 分隔行之后的阶段行（resetSession 追加式分隔）
  let startIdx = 0;
  for (let i = 0; i < events.length; i++){
    if ((events[i].text || '').indexOf('=== session') >= 0 || events[i].t === 'init') startIdx = i;
  }
  const stageLines = events.filter((e, i) => i >= startIdx && UP_STAGE_PAT.test(e.text || ''));
  // vc125：触发源双轨——①锁态 active（npm 链写锁）②会话内 env-upgrade 阶段行新鲜
  // （gitee 换代链不写锁，靠 boot_log 行兜底）+ 前端 ekBusy（点击执行中）。
  const envLines = stageLines.filter(e => /\[env-upgrade\]|环境换代开始|换代失败/.test(e.text || ''));
  const envTerm = envLines.some(e => ENV_UP_TERM_PAT.test(e.text || ''));
  const envFresh = envLines.length > 0 && _impTsAgeSecs(envLines[envLines.length - 1].ts) < 600;
  const show = lockOn || ekBusy || (envFresh && !envTerm);
  // 终态定格 8s：换代完成/失败行出现后卡不立刻消失，让人看清"升级完成/失败"
  if (!show){
    if (envTerm && envLines.length){
      const t = envLines[envLines.length - 1];
      $('upProgTitle').textContent = /换代失败/.test(t.text || '') ? '升级失败（详见 boot_log，可回滚）' : '升级完成（新版本已拉起）';
      $('upProgTitle').style.color = /换代失败/.test(t.text || '') ? '#ff6b6b' : '#4ade80';
      $('upProgElapsed').textContent = '';
      $('upProgStages').innerHTML = '<div style="color:' + (/换代失败/.test(t.text || '') ? '#ff6b6b' : '#4ade80') + '">[' + esc(t.ts || '') + '] ' + esc(t.text || '') + '</div>';
      if (!upDoneShownAt) upDoneShownAt = Date.now();
      if (Date.now() - upDoneShownAt < 8000){ box.style.display = ''; return; }
      ekBusyRelease();   // 终态才解锁按钮（单解除点）
    }
    box.style.display = 'none';
    if (!lockOn && !envFresh) ekBusyRelease();
    return;
  }
  upDoneShownAt = 0;   // 新一轮升级开始→清定格记忆
  box.style.display = '';
  $('upProgTitle').style.color = '';
  $('upProgTitle').textContent = envLines.length ? '引擎换代进行中（重解包+迁移+重拉，勿拉起/重启）' : '引擎升级进行中（升级窗内请勿拉起/重启）';
  const nowMs = Date.now();
  // 总计时：用第一条阶段行的 ts 起算（boot-log ts 是 HH:mm:ss.SSS 本地时区）
  let html = '';
  if (stageLines.length){
    const t0 = stageLines[0].ts || '';
    const secs = (() => {
      try{
        const m = t0.match(/(\d{2}):(\d{2}):(\d{2})/);
        if (!m) return 0;
        const ev = new Date(); ev.setHours(+m[1], +m[2], +m[3], 0);
        return Math.max(0, Math.round((nowMs - ev.getTime()) / 1000));
      }catch(e){ return 0; }
    })();
    $('upProgElapsed').textContent = '已用时 ' + secs + 's（自阶段 1 起）';
    html = stageLines.map(e => {
      const lv = e.level || 'INFO';
      const col = lv === 'OK' ? '#4ade80' : lv === 'FAIL' ? '#ff6b6b' : '#9fb3c8';
      return '<div style="color:' + col + '">[' + esc(e.ts || '') + '] [' + esc(lv) + '] ' + esc(e.text || '') + '</div>';
    }).join('');
  } else {
    $('upProgElapsed').textContent = '…';
    html = '<div style="color:#9fb3c8">升级链已启动（阶段行尚未写入 boot-log，约 1-2s 后出现）</div>';
  }
  $('upProgStages').innerHTML = html;
}
// ===== vc82：本地环境包导入进度面板 =====
// 数据通道与升级进度（vc81 ①）同款：boot-log 阶段行过滤 + 账本态驱动。
// 触发双源：①账本 active（/api/import_state，APP 写 panel-ledger——vc81 锁账本
// 错位教训的正位版）；②bootlog 会话内有 [localpack] 行（账本残缺时兜底显示）。
// 显示：阶段行列表（boot-log，人读）+ 进度条（账本 done/total，机器读）+ 计时。
// 完成态（active=false 且 ended_ts 在 90s 内）定格显示总耗时后收卡。
let impActive = false;        // 导入在途（供 refresh() 联动置灰）
let impDoneShownAt = 0;       // 完成态收卡时刻
const IMP_STAGE_PAT = /\[localpack\]|本地环境包导入开始|导入失败|导入完成/;
function _impTsAgeSecs(tsStr){
  // boot-log ts=HH:mm:ss.SSS 本地时区 → 距今秒数（跨午夜回退 86400 修正）
  try{
    const m = (tsStr || '').match(/(\d{2}):(\d{2}):(\d{2})/);
    if (!m) return 1e9;
    const d = new Date(); d.setHours(+m[1], +m[2], +m[3], 0);
    let age = Math.round((Date.now() - d.getTime()) / 1000);
    if (age < -43200) age += 86400;
    return age;
  }catch(e){ return 1e9; }
}
async function impProgressTick(bl){
  const box = $('impProg'); if (!box) return;
  let led = {};
  try { led = (await jfetch('/api/import_state')) || {}; } catch(e) {}
  const ledger = led.active ? led : null;
  const events = (bl && bl.ok && bl.events) || [];
  // 会话边界（与 upProgressTick 同款）：最后一条 session 分隔行之后
  let startIdx = 0;
  for (let i = 0; i < events.length; i++){
    const t = events[i].text || '';
    if (t.indexOf('=== session') >= 0 || events[i].t === 'init') startIdx = i;
  }
  const stageLines = events.filter((e, i) => i >= startIdx && IMP_STAGE_PAT.test(e.text || ''));
  const hasLocalpack = stageLines.length > 0;
  const lastFresh = hasLocalpack && _impTsAgeSecs(stageLines[stageLines.length - 1].ts) < 600;
  // 完成态（账本收尾 10min 内且有阶段行）：展示 6s 后收卡，本会话旧行不再复活
  const finished = !led.active && (led.ended_ts || 0) > 0
      && (Date.now() - led.ended_ts) < 600000 && hasLocalpack;
  if (ledger) impDoneShownAt = 0;   // 新一轮导入开始 → 清收卡记忆
  if (impDoneShownAt && Date.now() - impDoneShownAt > 6000){
    box.style.display = 'none'; impActive = false; return;
  }
  if (!ledger && !finished && !lastFresh){
    box.style.display = 'none'; impActive = false; impDoneShownAt = 0; return;
  }
  box.style.display = '';
  impActive = !!ledger;
  // 进度条（账本口径：verify 按字节 / extract 按条目）
  let pct = 0, phaseTxt = '';
  if (ledger){
    if (ledger.phase === 'verify') { pct = ledger.total > 0 ? Math.min(99, Math.round(ledger.done * 100 / ledger.total)) : 0; phaseTxt = '①/③ 校验中（sha256 流式）'; }
    else if (ledger.phase === 'extract') { pct = ledger.total > 0 ? Math.min(100, Math.round(ledger.done * 100 / ledger.total)) : 0; phaseTxt = '②/③ 解包中'; }
    // vc85 ②：extract→install 阶段切换续写账本——换代/验收段不再冻结在解包终值
    else if (ledger.phase === 'install') { pct = 97; phaseTxt = '换代落位中'; }
    else if (ledger.phase === 'verify2') { pct = 98; phaseTxt = '换代验收'; }
    else if (ledger.phase === 'proot') { pct = 99; phaseTxt = '③/③ proot 四件套'; }
    else if (ledger.phase === 'done') { pct = 100; phaseTxt = '完成'; }
    else if (ledger.phase) { pct = 3; phaseTxt = ledger.phase; }
    $('impProgBar').style.width = pct + '%';
  }
  // 阶段行列表（boot-log 人读流，升级卡同款渲染）
  let html = stageLines.map(e => {
    const lv = e.level || 'INFO';
    const col = lv === 'OK' ? '#4ade80' : lv === 'FAIL' ? '#ff6b6b' : '#9fb3c8';
    return '<div style="color:' + col + '">[' + esc(e.ts || '') + '] [' + esc(lv) + '] ' + esc(e.text || '') + '</div>';
  }).join('');
  if (!html) html = '<div style="color:#9fb3c8">导入链已启动（阶段行尚未写入 boot-log，约 1-2s 后出现）</div>';
  $('impProgStages').innerHTML = (ledger
      ? '<div style="color:#5b9bd5">' + esc(phaseTxt + ' ' + ledger.done + (ledger.total > 0 ? ' / ' + ledger.total : '') + '（' + pct + '%）') + '</div>'
      : '') + html;
  // 计时：started_ts（账本）或首条阶段行 ts
  let startedMs = (led.started_ts || 0);
  if (!startedMs && stageLines.length){
    const m = (stageLines[0].ts || '').match(/(\d{2}):(\d{2}):(\d{2})/);
    if (m){ const d = new Date(); d.setHours(+m[1], +m[2], +m[3], 0); startedMs = d.getTime(); }
  }
  const fmtSecs = (secs) => { const mm = Math.floor(secs / 60); return (mm > 0 ? mm + 'm ' : '') + (secs % 60) + 's'; };
  if (startedMs && !finished){
    const secs = Math.max(0, Math.round((Date.now() - startedMs) / 1000));
    $('impProgTitle').textContent = '环境导入进行中' + (phaseTxt ? '（' + phaseTxt + '）' : '');
    $('impProgElapsed').textContent = '已用时 ' + fmtSecs(secs);
  } else if (startedMs && finished){
    const secs = Math.max(0, Math.round(((led.ended_ts || Date.now()) - startedMs) / 1000));
    $('impProgTitle').textContent = '环境导入完成';
    $('impProgBar').style.width = '100%';
    $('impProgElapsed').textContent = '总耗时 ' + fmtSecs(secs);
    if (!impDoneShownAt) impDoneShownAt = Date.now();
  } else {
    $('impProgElapsed').textContent = '…';
  }
}
async function act(url){
  $('btnStart').disabled = true; $('btnStop').disabled = true;
  try{ await jfetch(url, {method:'POST'}); }catch(e){ alert('操作失败：' + e.message); }
  await refresh();
}
$('btnStart').onclick = async () => {
  // vc54 ①：self 模式「启动实例」=深链直达 APP 拉起链——api_start 回执带 deep_link
  // （aiyayi://engine-start）；APP WebView 内被 shouldOverrideUrlLoading 拦截 →
  // EngineManager.start()（拉起链唯一权威源头，面板 proot 零参与）；浏览器场景
  // location.href 由系统分发给 APP（深链 intent-filter 兜底）。
  $('btnStart').disabled = true; $('btnStop').disabled = true;
  try{
    const j = await jfetch('/api/start', {method:'POST'});
    if (j.deep_link) { location.href = j.deep_link; toast('已交给 APP 拉起引擎'); }
  }catch(e){
    // jfetch 对 ok=false 回执抛 Error(error)——错误文案含深链字样即 self 引导分支，提取跳转
    const m = String(e.message || '').match(/aiyayi:[/][/][a-z-]+/);
    if (m) { location.href = m[0]; toast('已交给 APP 拉起引擎'); }
    else alert('操作失败：' + e.message);
  }
  await refresh();
};
// =====【2026-12-05 重启引擎工单】POST /api/engine/restart =====
// 幂等：重启在途重复触发→409（后端 ApiError）；重启中三钮全置灰防连点；
// 失败可见：phase=error 时 rsNote 红字显示原因，绝不永远转圈。
let rsTimer = null;           // state 轮询定时器
let rsActive = false;         // 重启在途标志（供 refresh() 同步置灰）
let rsDeeplinkFired = false;  // vc85 ⑩②：本轮重启的深链腿已发过（会话级防重复）
let rsErrPolls = null;        // bug2 修（vc90）：error 态自愈观察窗计数（新轮重启复位）
let rsStartTs = null;         // 案Q（vc96）：重启计时锚（onclick 置）
let rsDoneProbe = 0;          // 案Q（vc96）：done 后探活观察窗计数
// 案X（vc102）审计收编：stopActive/stopStartTs/stopDoneAt 声明统一在 refresh 前段
// （L3832 区）——此处重复 let 曾是 SyntaxError 全页死根因（两机两壳 16:xx 实锤）。
function rsSetNote(html, isErr){
  const el = $('rsNote');
  if (!html) { el.style.display = 'none'; el.textContent = ''; return; }
  el.style.display = '';
  el.style.color = isErr ? '#ff6b6b' : '';
  el.innerHTML = html;
}
function rsSyncButtons(phase){
  // phase 在途 → 全部置灰；否则恢复 refresh() 的常规置灰口径
  rsActive = (phase === 'stopping' || phase === 'stopped' || phase === 'starting');
  $('btnEngineRestart').disabled = rsActive;
  $('btnStart').disabled = rsActive;
  $('btnStop').disabled = rsActive;
}
async function rsPoll(){
  try{
    const j = await jfetch('/api/engine/restart/state');
    const r = j.restart || {};
    rsSyncButtons(r.phase);
    if (r.phase === 'running' || r.phase === 'idle' || !r.phase){
      // 无在途任务（轮询兜底）→ 停轮询恢复常规态
      rsStopPoll(); rsSetNote(''); await refresh(); return;
    }
    if (r.phase === 'done'){
      // 案Q（vc96）③④：done≠立即终态——探活接力（state.engine_alive 后端每轮现探）。
      // true=转"运行中"+按钮亮（同一帧）；false=保持"重启中"+60s 观察窗（3s 轮），
      // 窗内探活真了即转；超时仍 false=报错+重试钮。
      if (r.engine_alive === true || rsDoneProbe >= 20){ // 20×3s=60s 观察窗
        rsStopPoll();
        if (r.engine_alive === true){
          rsSetNote('✅ 引擎已重启' + (r.new_pid ? ('（新 pid=' + esc(String(r.new_pid)) + '）') : ''), false);
          toast('引擎重启完成');
          dshIframeRefresh();
          rsActive = false; await refresh(); return;
        }
        rsActive = false;
        rsSetNote('❌ 重启后 60s 探活未恢复——引擎启动失败？看 APP boot_log 取证', true);
        rsSyncButtons('error'); await refresh(); return;
      }
      rsDoneProbe++;
      rsSetNote('⏳ 重启完成，等待引擎探活（观察窗 ' + (rsDoneProbe*3) + '/60s）…', false);
      rsTimer = setTimeout(rsPoll, 3000);
      return;
    }
    if (r.phase === 'error'){
      // bug2 修（vc90，13:50 实锤）：error 即 rsStopPoll 停轮 → 服务端 state 读端自愈
      // （error+探活复活→done）永远读不到——报错弹窗挂死 23s+（引擎 pid 22847 已在线）。
      // 修=error 后不立即停轮：继续轮 60s（间隔 3s），窗内服务端自愈改判 done → 正常
      // 撤红字显"引擎已重启"；窗内未自愈（引擎真没起来）才停轮定格红字。手动刷新页面
      // 或下次进控制页时 rsRestore 仍可再触发。
      if (rsErrPolls === undefined || rsErrPolls === null) rsErrPolls = 0;
      rsErrPolls++;
      if (rsErrPolls <= 20){                       // 20×3s=60s 自愈观察窗
        // 案T（vc97）：观察窗内中性显示——三腿/瞬态 error 红字不闪现，终态失败才上屏
        rsSetNote('⏳ 重启中…（' + (r.step || '收尾') + '；失败将在观察窗后确认，引擎若已在启动中会自动恢复）', false);
        rsSyncButtons(r.phase);
        rsStopPoll(); rsTimer = setTimeout(rsPoll, 3000);
        return;
      }
      rsStopPoll();
      rsSetNote('❌ 启动失败：' + esc(r.error || r.step || '未知原因'), true);
      await refresh(); return;
    }
    // 在途：显示 step
    rsSetNote('⏳ ' + esc(r.step || r.phase) + '…', false);
    // vc85 ⑩②前端深链腿：重启 start 腿走三腿制（桥→前端深链→adb 兜底）。后端桥腿
    // 未通时会停进「②前端深链」标记段等页面送深链——这里看到标记就发一次
    // location.href='aiyayi://engine-start'（rsDeeplinkFired 会话级防重复）。
    // APP 内嵌 WebView：shouldOverrideUrlLoading 拦下 scheme→handleDeepLinkIntent
    // →EngineManager.start()；手机浏览器：系统弹「打开应用」选择器，点允许同样送达。
    // 找不到处理器的浏览器：导航静默失败，轮询照跑，后端宽限窗/adb 腿兜底。
    if (r.phase === 'starting' && String(r.step || '').indexOf('②前端深链') >= 0 && !rsDeeplinkFired){
      rsDeeplinkFired = true;
      try{ location.href = 'aiyayi://engine-start'; toast('已交 APP 拉起引擎（深链）'); }
      catch(_e){ /* 深链发送失败不碍轮询 */ }
    }
    rsTimer = setTimeout(rsPoll, 1500);
  }catch(e){
    // 轮询失败（面板自身重启中？）：不放弃，慢速重试
    rsTimer = setTimeout(rsPoll, 3000);
  }
}
function rsStopPoll(){ if (rsTimer) { clearTimeout(rsTimer); rsTimer = null; } }
// 件A（2026-12-07 重启反馈链修复）：页面加载/刷新时恢复在途重启的轮询视图——
// 重启是后台异步流程，页面刷新会丢掉轮询；这里读一次 state，phase 在途就接着轮。
async function rsRestore(){
  try{
    const j = await jfetch('/api/engine/restart/state');
    const r = (j && j.restart) || {};
    if (r.phase === 'stopping' || r.phase === 'stopped' || r.phase === 'starting'){
      rsSetNote('⏳ ' + esc(r.step || r.phase) + '…', false);
      rsStopPoll(); rsTimer = setTimeout(rsPoll, 1200);
    }
  }catch(e){ /* state 接口异常时静默：常规 refresh 兜底 */ }
}
$('btnEngineRestart').onclick = async () => {
  $('btnEngineRestart').disabled = true;
  rsDeeplinkFired = false; // vc85 ⑩：新一轮重启，深链腿允许再发
  rsErrPolls = null;       // bug2 修（vc90）：新一轮重启，自愈观察窗计数复位
  rsDoneProbe = 0;         // 案Q（vc96）：探活观察窗计数复位
  rsStartTs = Date.now();  // 案Q：重启计时锚
  rsActive = true;         // 案Q①：点重启瞬间状态立即置"重启中"（不等下一轮 refresh）
  rsSetNote('⏳ 重启中…（上一轮报错已作废，本轮全程中性显示）', false); // 案T：清残留 error 一帧闪现
  try{
    const j = await jfetch('/api/engine/restart', {method:'POST'});
    rsSetNote('⏳ ' + esc((j.state && j.state.step) || '开始重启流程') + '…', false);
    rsActive = true; $('btnStart').disabled = true; $('btnStop').disabled = true;
    rsStopPoll(); rsTimer = setTimeout(rsPoll, 1200);
  }catch(e){
    $('btnEngineRestart').disabled = false;
    if (String(e.message||'').indexOf('restart in progress') >= 0){
      toast('重启已在进行中（勿重复点击）');
      rsActive = true; $('btnStart').disabled = true; $('btnStop').disabled = true;
      rsStopPoll(); rsTimer = setTimeout(rsPoll, 800);
    } else {
      rsSetNote('❌ ' + esc(e.message || '重启请求失败'), true);
    }
  }
};
$('btnStop').onclick = () => {
  // vc46 ①：停止前置告知——面板与引擎同一环境，停了管理页也会没（别等停止完才发现）
  if(!confirm('停止实例将同时关闭管理页（同一环境内）。\n重新拉起请打开「娅伊面板」APP（迁移页「拉起环境」）。确认停止？')) return;
  // 案S（vc97，15:41 实锤"停止成功仍显运行中+进入亮"）：停止生命周期接管状态机——
  // 点停瞬间 status 恒"停止中…"（探活/缓存不参与渲染）→ POST stop → 轮 state
  // engine_alive 确认死（≤12s）→ stopDoneAt 置位（5s 账本残留强制已停止）→ refresh。
  stopActive = true; stopStartTs = Date.now(); stopDoneAt = null;
  (async () => {
    try { await act('/api/stop'); } catch(e) { /* act 内部已 toast 报真话 */ }
    for (let i = 0; i < 6; i++) {            // ≤12s 探死确认
      try {
        const j = await jfetch('/api/engine/restart/state');
        if (j.restart && j.restart.engine_alive === false) break;
      } catch(e) { break; }                  // 面板都不可达=环境已停（停止语义达成）
      await new Promise(r => setTimeout(r, 2000));
    }
    stopActive = false; stopDoneAt = Date.now();
    await refresh();
  })();
};
// ===== edgeTTS 状态副行（2026-12-07 生产壳口径：只读展示；磁贴深链 aiyayi://read 原样保留）=====
async function ttsTileRefresh(){
  const el = $('ttsTileState');
  if (!el) return;
  try {
    const j = await jfetch('/api/tts/status');
    const icon = j.state === 'ok' ? '🟢' : (j.state === 'degraded' ? '🟡' : '🔴');
    el.textContent = icon + (j.state === 'ok' ? ('edgeTTS 运行中' + (j.pid ? ' · pid=' + j.pid : '')) : (j.state === 'degraded' ? 'edgeTTS 合成异常' : 'edgeTTS 未运行（点「启动/修复」钮，案6c）'));
  } catch(e){ el.textContent = 'edgeTTS 状态获取失败'; }
}
ttsTileRefresh();
// vc67：朗读测试独立页（检查/试听；桥数据源=/api/tts/status 同磁贴副行）
async function ttsPageRefresh(){
  const el = $('ttsPageState');
  if (!el) return;
  try{
    const j = await jfetch('/api/tts/status');
    const icon = j.state === 'ok' ? '🟢' : (j.state === 'degraded' ? '🟡' : '🔴');
    el.textContent = icon + (j.state === 'ok'
      ? ('edgeTTS 桥运行中' + (j.pid ? ' · pid=' + j.pid : '') + '（52123 /health ok）')
      : (j.state === 'degraded' ? 'edgeTTS 合成异常（桥活着但合成失败）' : 'edgeTTS 未运行（点下方「启动/修复」钮）'));
  }catch(e){ el.textContent = '状态获取失败：' + e.message; }
}
$('btnTtsCheck').onclick = () => { $('ttsPageState').textContent = '检测中…'; ttsPageRefresh(); };
// 案6c：「启动/修复」钮——POST /api/tts/start（常驻面板 proot 内 诊断→清 stale→拉→实探），
// 回执即真实探活结果；起不来显示真实错误+桥输出尾，不装死。
$('btnTtsFix').onclick = async () => {
  const b = $('btnTtsFix'); const st = $('ttsPageState');
  b.disabled = true; b.textContent = '修复中…'; st.textContent = '诊断→清 stale→拉起→实探中…（最多 ~4s）';
  try{
    // vc86 热修：不走 jfetch（它对 ok:false 抛 "HTTP 200"=像网络错误，err 摘要成死
    // 代码）——专用 fetch，ok:false 走真实失败分支，有 err 显 err 摘要（pip 报告在 err 头部）。
    const r = await fetch('/api/tts/start', {method:'POST'});
    const j = await r.json().catch(() => ({}));
    if(j.ok){ st.textContent = '🟢 ' + (j.message || '桥已就绪（52123 /health 200）');
      // 追加案B（vc88）：修复成功后磁贴副行即时重渲染（共享同源 /api/tts/status，
      // 磁贴/页内状态不再脱节）。
      try { ttsTileRefresh(); } catch(e){} }
    else {
      st.textContent = '🔴 ' + (j.message || '启动失败（实探未通）');
      if(j.err) st.textContent += '\n错误尾（真话）：' + j.err.split('\n').slice(-4).join('\n');
      else if(j.out_tail) st.textContent += '\n桥输出尾：' + j.out_tail;
      if(j.stale_killed) st.textContent += '\n（已清 stale 桥进程 ' + j.stale_killed + ' 个）';
    }
  }catch(e){ st.textContent = '🔴 请求失败：' + e.message; }
  b.disabled = false; b.textContent = '🔧 启动/修复';
};
$('btnTtsTry').onclick = async () => {
  const au = $('ttsAudio'); const b = $('btnTtsTry');
  b.disabled = true; b.textContent = '合成中…';
  try{
    const j = await jfetch('/api/tts/status');
    if(!(j.synth && j.synth.ok)) throw new Error(j.message || '合成不可用');
    const r = await fetch('http://127.0.0.1:52123/tts?text=%E6%9C%97%E8%AF%BB%E6%B5%8B%E8%AF%95%EF%BC%8C%E5%A8%85%E4%BC%8A%E9%9D%A2%E6%9D%BF%E4%B8%80%E5%88%87%E6%AD%A3%E5%B8%B8');
    if(!r.ok) throw new Error('HTTP ' + r.status);
    const blob = await r.blob();
    au.src = URL.createObjectURL(blob);
    au.style.display = ''; au.play();
    $('ttsPageState').textContent = '✅ 试听音频已就绪（桥合成正常）';
  }catch(e){ toast('试听失败：' + e.message); }
  b.disabled = false; b.textContent = '▶ 试听一句';
};
// vc68：/tts 页「打开 DSH」与主入口同链（同 dshOpenLocal 同源同命，李浩 16:05 补充证据案：
// 67 版此钮走 aiyayi://read 深链=Java 侧 target=runtime 独立链，主入口通它不通）。
// 兜底预案（李浩 16:12 授权）：装机实测若此钮仍异常，下批直接删钮回归纯测试页。
$('btnTtsOpen').onclick = async (e) => { e.preventDefault(); await dshOpenLocal(false); };
async function dshOpenLocal(quiet){
  if (!instRunning) { if(!quiet) toast('实例未运行：先「启动实例」再打开'); return false; }   // 置灰拦截保留
  // vc37：自家环境活性现查（instance_url 默认分支已 3090 优先，runtime_alive 如实带出）
  let url = null, alive = null;
  try{
    const j = await jfetch('/api/instance_url');
    url = j.url; alive = j.runtime_alive;
    if (alive === false) { if(!quiet) toast('自家环境未拉起：先在 APP 点「拉起环境」（或等引擎就绪后再进）'); return false; }
    instRuntimeAlive = true;
    const loc = TABS.find(t => t.id === 'local');
    if (loc) { loc.url = url; loc.same = isSameMachine(url); }
  }catch(e){
    // vc120 ③（李浩 03:5x：重启后点进入 DSH 报"实例获取失败"不友好）：账本 token
    // stale（引擎重启后 APP persistToken 尚未刷新账本）时，api_instance_url 返回
    // ok:false+token_state=stale——jfetch 抛 Error(中文 error)。识别 stale/down 语义：
    // 改"等待新令牌"文案+自动重试一次（2s 后），不再直接弹错误。
    const msg = String(e && e.message || e);
    if (msg.includes('token 已失效') || msg.includes('无 HTTP 应答') || msg.includes('令牌正在轮换') || msg.includes('令牌尚未就绪')) {
      // 2026-12-31 修③：报"没启动"类错误前先查 /api/status engine_alive——活=只是
      // token 轮换窗，给"轮换中"提示并自动重试，绝不弹"没启动"误导文案。
      let engineAlive = null;
      try{ const s0 = await jfetch('/api/status'); engineAlive = (s0.engine_alive === true); }catch(_e){}
      if(!quiet && engineAlive) toast('引擎在运行，令牌轮换中——稍候自动重试…');
      if(!quiet && engineAlive === false) toast('引擎重启中，正在等待新令牌…（自动重试）');
      await new Promise(r => setTimeout(r, 2000));
      try {
        const j2 = await jfetch('/api/instance_url');
        if (j2.ok && j2.url) {
          const loc = TABS.find(t => t.id === 'local');
          if (loc) { loc.url = j2.url; loc.same = isSameMachine(j2.url); }
          instRuntimeAlive = true;
          navigate('dsh');
          if(TABS.length) tabActivate(TABS.find(t => t.id === 'local') ? 'local' : TABS[0].id);
          return true;
        }
      } catch(e2) { /* 重试仍败=真没就绪，落原错误提示 */ }
      if(!quiet) toast(engineAlive === true ? '引擎在运行，令牌未就绪——稍候再点「进入 DSH」' : '引擎重启中，令牌未就绪——稍候再点「进入 DSH」');
      return false;
    }
    if(!quiet) toast('实例地址获取失败：'+msg); return false;
  }
  vcLedgerUrl = url;            // vc129：对账器基准同步——刚现查的地址别再当"变化"重复换址
  navigate('dsh');              // SPA 路由：进 DSH 页（iframe 池常驻不销毁）
  if(TABS.length) tabActivate(TABS.find(t => t.id === 'local') ? 'local' : TABS[0].id);  // 默认激活自家环境标签
  return true;
}
$('btnDsh').onclick = async (e) => {
  e.preventDefault();
  await dshOpenLocal(false);
};
// 件B（2026-12-07 重启反馈链修复）：重启完成时 DSH 标签 iframe 里的旧 token 已失效，
// 若「进入 DSH」视图正开着就用 /api/instance_url 现查新地址刷新 iframe src（按钮 onclick
// 的现查逻辑抽成 dshOpenLocal/dshIframeRefresh 复用；静默失败不弹窗）。
// iframe 池里 local 标签没建过=压根没开过 DSH 页，跳过。
// 件C（2026-12-07）：半死态显性出口——api_status 带 engine_halfdead，红色横幅+人工按钮。
// ★默认绝不自动跳深链：引擎重启只能人点（自动触发=无预警重启引擎，生产红线）。
function hdCheck(s){
  const banner = $('hdBanner'); if (!banner) return;
  const hd = s && s.engine_halfdead;
  const btn = $('btnHdFix');
  if (hd && hd.halfdead){
    banner.style.display = '';
    if (btn && !btn.onclick) btn.onclick = () => { location.href = (hd.deep_link || 'aiyayi://engine-start'); };
  } else {
    banner.style.display = 'none';
  }
}
async function dshIframeRefresh(){
  try{
    if ($('viewDsh').hidden) return;                  // 没开 DSH 视图就不用刷
    const loc = TABS.find(t => t.id === 'local');
    if (!loc || !IFRAMES[loc.id]) return;             // local 标签 iframe 未激活过
    const j = await jfetch('/api/instance_url');
    if (j && j.url){ loc.url = j.url; IFRAMES[loc.id].src = j.url; toast('DSH 页已换新地址（重启后 token 轮换）'); }
  }catch(e){ /* 换地址失败不打扰：用户手点标签时 tabActivate 会现查 */ }
}
// ===== SPA 视图路由（/ 控制台 · /dsh 标签页）=====
// vc19（2026-12-06 李浩点破"别研究怎么遮住"）：对话视图激活时把 #viewConsole 从渲染里
// 整个移除（removeChild 摘出 DOM 流，回控制台时原位插回）——CSS 类切换/hidden 属性
// 在实机WebView 仍出现过残留，结构移除后文档流里 console 零节点，无内容可滚出。
// 摘挂引用保存在模块级，避免重复摘挂与引用丢失。
let __vcConsoleNode = null;
function showView(v){
  document.body.className = 'view-' + v;   // 单一路径设 body 类：进入任一视图时其他视图的类必被清除
  $('viewDsh').hidden = v !== 'dsh';
  const vb = $('viewBk'); if (vb) vb.hidden = v !== 'bk';
  const vt = $('viewTts'); if (vt) vt.hidden = v !== 'tts';
  // 追加案B（vc88）：磁贴状态只在页面加载时取一次（ttsTileRefresh 首调），修复成功后
  // 不重渲染 → 磁贴显示"未运行"而页内状态"运行正常"脱节（李浩 12:59）。进 tts 视图
  // 时强制重拉（数据源与朗读页同源 /api/tts/status，口径统一 52123 /health 实探）。
  if (v === 'tts') { try { ttsTileRefresh(); } catch(e){} }
  // 案Z②（vc104）dispatch 语义与案Z2②（vc106）统一渲染口径保留；vc107② 两处落刀：
  // ①结构判断改走 _$raw——案S 哑元素包装（getElementById 缺失→真值 dummy）把返回路径
  //   上摘除态的 viewConsole 查成 dummy → `!vc` 恒假 → 重插分支永跳过 → 按钮/磁贴/port
  //   全留文档流外（李浩 0.4.45 浏览器实测"返回按钮丢、手动刷新才恢复"根因实锤；
  //   vc104/vc106 两轮修复被哑元素致盲的真凶）。渲染类 $() 哑元素防御保持不变
  //   （写哑元素=无害丢弃），只修"结构判断拿 dummy 当真值"这一处错位。
  // ②dispatch 移到重插之后——摘除态下 refresh 不炸但全部写进哑元素（活体 CDP 实测
  //   dispatch 调用时 vcInDom=false 即空转），插回后再拉数据=返回即刷新。
  const vc = _$raw('viewConsole');
  if (v === 'dsh') {
    // vc29 ③（李浩实况：vc19 摘除在实机一直没生效）：**每次进 dsh 强制摘除**（幂等——
    // 已摘则 vc 为 null 直接跳过），不再依赖"上次插回了没有"的状态记忆；
    // 同时叠加 visibility:hidden+height:0+overflow:hidden 内联兜底——就算未来某条路径
    // 把节点弄回文档流，也零占位零渲染（双保险，插回逻辑只恢复可见性）。
    if (vc && vc.parentNode) { __vcConsoleNode = vc; vc.parentNode.removeChild(vc); }
  } else {
    if (!vc && __vcConsoleNode) {
      const vd = $('viewDsh');
      (vd && vd.parentNode) ? vd.parentNode.insertBefore(__vcConsoleNode, vd.nextSibling)
                            : document.body.appendChild(__vcConsoleNode);               // 原位插回
      __vcConsoleNode = null;
      __vcSetHidden(vc0());
    } else if (vc) {
      vc.hidden = false;
      vc.removeAttribute('hidden');
      __vcSetHidden(vc);
    }
  }
  // vc107②：渲染 dispatch（数据链）——移到 viewConsole 插回之后，任何返回路径到此
  // DOM 必在文档流内（refresh 的 autoRefresh 判空与全部元素写入才有真靶）。
  if (v === 'console' && typeof refresh === 'function') { try { refresh(); } catch(e){} }
  if (v === 'bk') { try { bkRefresh(); } catch(e){} }
  if (v === 'tts') { try { ttsPageRefresh(); } catch(e){} }
  window.scrollTo(0, 0);
}
function vc0(){ return _$raw('viewConsole'); }   // vc107②：结构查找用原始 gEBI（哑元素会假真值）
function __vcSetHidden(el){   // vc29 ③：console 可见性统一出口（display 由 body 类+hidden 管，内联只管"若在流里也看不见"）
  if (!el) return;
  if (document.body.classList.contains('view-dsh')) {
    el.style.visibility = 'hidden'; el.style.height = '0'; el.style.overflow = 'hidden';
  } else {
    el.style.visibility = ''; el.style.height = ''; el.style.overflow = '';
  }
}
function navigate(v, push){
  showView(v);
  if(push !== false){
    const url = ({dsh:'/dsh', bk:'/bk', tts:'/tts'})[v] || '/';
    try{ history.pushState({view: v}, '', url); }catch(e){}
  }
}
$('btnBackConsole').onclick = () => { if(history.state && history.state.view === 'dsh') history.back(); else navigate('console'); };
// vc67：独立页返回条（data-back 统一出口）+ 磁贴入口跳转
document.querySelectorAll('.back[data-back="console"]').forEach(b => {
  b.onclick = () => { if(history.state && history.state.view) history.back(); else navigate('console'); };
});
$('btnBkTile').onclick = (e) => { e.preventDefault(); navigate('bk'); };
$('btnTtsTile').onclick = (e) => { e.preventDefault(); navigate('tts'); ttsPageRefresh(); };
window.addEventListener('popstate', (e) => {
  const v = (e.state && e.state.view) || ({'/dsh':'dsh','/bk':'bk','/tts':'tts'}[location.pathname] || 'console');
  showView(v);
  if (v === 'tts') ttsPageRefresh();
});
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
  hosts.forEach(h => {   // vc78 摘除账号设备占位：写死占位条目兜底丢弃，不建签
    if (h && typeof h.name === 'string' && h.name.indexOf('账号设备') === 0) return;
    TABS.push({id:'remote:'+h.url, name:h.name, type:'remote', url:h.url, same:isSameMachine(h.url)});
  });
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
    b.textContent = t.name.replace(/\(3090\)/, '(' + (window.__enginePort || 3090) + ')')
        + (t.type === 'remote' && !t.same ? ' ↗' : ''); // 案Z2①（vc106）：tab 标签端口动态化（SELF_MODE 投影）
    b.onclick = () => tabActivate(t.id);
    // vc20：长按标签→菜单（在外部浏览器打开/取消）。外开 URL=该 tab 的 t.url（面板页
    // 自身即管理页无 token 需求；local tab 未激活时可能为 null，现取 /api/instance_url）。
    // 诊断用途：Chrome 地址栏人肉核对端口/路径（iframe 页面来源争议时的人肉取证工具）。
    let lpTimer = null;
    const startLp = (ev) => { lpTimer = setTimeout(() => { lpTimer = null; tabLongPressMenu(t, b); }, 550); };
    const cancelLp = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } };
    b.addEventListener('touchstart', startLp, {passive:true});
    b.addEventListener('touchend', cancelLp);
    b.addEventListener('touchmove', cancelLp);
    b.addEventListener('touchcancel', cancelLp);
    b.oncontextmenu = (ev) => { ev.preventDefault(); tabLongPressMenu(t, b); };   // 桌面右键等效
    bar.appendChild(b);
  });
  // vc69：控制台"绑定 Remote 账号"说明卡已删（磁贴化）——rhCount 随卡退役，有 null 卫无需改
}
async function tabLongPressMenu(t, btn){
  let url = t.url;
  if (!url && t.type === 'local') {
    try{ const j = await jfetch('/api/instance_url'); url = j.url; t.url = j.url; }catch(e){}
  }
  if (t.type === 'remote' && !t.same) { toast('跨机标签走新开窗口，无需外开'); return; }
  // vc30（李浩 19:28 体验反馈）：三态级联 confirm 要连点取消、交互差——改**一次长按弹
  // 自绘浮层菜单**（四项一次可见一次可选：复制/刷新/浏览器打开/关闭），点外处消失。
  // 选页面内自绘而非壳侧 AlertDialog：链路短（不进深链就能刷新/关）、样式与暗色主题一致、
  // 单实例（重复长按先拆旧层）。
  tabMenuDismiss();
  const ov = document.createElement('div');
  ov.id = 'tabMenu';
  ov.style.cssText = 'position:fixed;inset:0;z-index:98;background:rgba(0,0,0,.45)';
  const menu = document.createElement('div');
  menu.style.cssText = 'position:fixed;left:50%;top:38%;transform:translate(-50%,-50%);' +
    'background:#1a2230;border:1px solid #3a4a5f;border-radius:12px;min-width:230px;' +
    'padding:6px;z-index:99;box-shadow:0 8px 30px rgba(0,0,0,.5)';
  const b64u = btoa(unescape(encodeURIComponent(url)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const mk = (label, fn, accent) => {
    const x = document.createElement('button');
    x.textContent = label;
    x.style.cssText = 'display:block;width:100%;text-align:left;padding:11px 14px;margin:2px 0;' +
      'background:' + (accent ? '#2b3b52' : 'transparent') + ';border:none;border-radius:8px;' +
      'color:#e8eaed;font-size:14px;cursor:pointer';
    x.onclick = (ev) => { ev.stopPropagation(); tabMenuDismiss(); fn(); };
    return x;
  };
  menu.appendChild(mk('📋 复制完整链接', () => {
    location.href = 'aiyayi://open-external?u=' + b64u + '&copy=1';
  }, true));
  menu.appendChild(mk('🔄 刷新页面', async () => {
    if (t.type === 'local') { try{ const j = await jfetch('/api/instance_url'); t.url = j.url; }catch(e){} }
    const f = IFRAMES[t.id];
    if (f && t.url) { f.src = t.url; toast('已刷新：' + t.name); }
    else toast('该标签尚未激活过，点一下标签即可打开');
  }, false));
  menu.appendChild(mk('🌐 浏览器打开', () => {
    location.href = 'aiyayi://open-external?u=' + b64u;
  }, false));
  menu.appendChild(mk('✕ 关闭', () => {}, false));
  ov.appendChild(menu);
  ov.onclick = () => tabMenuDismiss();   // 点外处（遮罩）消失
  document.body.appendChild(ov);
}
function tabMenuDismiss(){
  const old = document.getElementById('tabMenu');
  if (old) old.remove();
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
    // vc20：剪贴板权限委托——iframe 嵌套形态下 3090 聊天页代码块复制按钮无声失败，
    // 顶层页面必须显式授权 clipboard-write/read（Chrome 直开正常/iframe 坏的根因）。
    // vc35：补 microphone——跨源 iframe 的 getUserMedia({audio:true}) 被 permissions
    // policy 拦（CDP 实测 perm=prompt/gum NotAllowedError），仅 APP 侧授权不够。
    f.setAttribute('allow', 'clipboard-write; clipboard-read; microphone');
    $('tabWrap').appendChild(f); IFRAMES[id] = f;
  } else if (t.url) {
    // vc127（2026-12-19「首次打开 DSH 无法新建会话」修复）：iframe 池复用旧地址病根——
    // 引擎重启 token 进程级轮换后，本函数只建缺的 iframe，复用路径从不刷新 src，
    // local iframe 持旧 token 一律 401（API 全拒=新建会话失败），整页 reload 销毁
    // iframe 池才恢复。修法：每次激活现比对 iframe 当前 src 与最新 t.url（dshOpenLocal/
    // tabsInit 现查 instance_url 已刷新 t.url，此处零新增网络请求）；不同才换 src——
    // 旧 token 会话已 401 死，换址打断的是死会话；相同（token 未轮换）零动作，
    // 不打断正常会话。src 读失败/为空=不猜不动作（保持现状）。
    let cur = '';
    try { cur = IFRAMES[id].getAttribute('src') || ''; } catch(e2) { cur = ''; }
    if (cur && cur !== t.url) { IFRAMES[id].src = t.url; toast('DSH 页已换新地址（token 轮换）'); }
  }
  Object.entries(IFRAMES).forEach(([k, f]) => f.classList.toggle('on', k === id));
}
// vc107③（案Z2③ 收口）：__yiyiRefreshTabs 标签页级刷新钩子退役——pull 主手势语义
// 收口为整页 reload（页内导航 vc99 路径；双壳 MainActivity 直接 window.location.reload()，
// 不再探针钩子）。历史账：vc18+ 引入壳层下拉只刷标签；vc106 生产壳 Java 改无条件
// reload 但探针保留、自测壳 Java 漏改（0.4.45 实测"下拉一直标签页刷新"根因）→本批
// 双壳 Java 对齐+页面钩子删除。旧壳+新页组合兼容：旧 Java 探针落空（v=false）→
// 走各自回落 reload 分支，端到端语义仍=整页重载。
rhLoad();
// vc29 ③：初始路由也过一遍可见性兜底（body 初始类=view-console，正常走不到 dsh 分支，
// 但壳层 deep link 直达 /dsh 时 ensure 兜底生效）。
__vcSetHidden(document.getElementById('viewConsole'));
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
let ekTarget = null, ekTimer = null, ekDeployPending = false;
function ekRender(s){
  const p = s.engine || s;
  const selfMode = !!(p.self_mode);
  const ev = p.env_version || null;   // vc54 ②：环境版本对比结果（check 后经 status 透传）
  // vc138（方向病修）：local_newer（本地比账本新）绝不算待部署——按钮不渲染升级流，
  // 状态行走中性行；后端 deploy_pending 已方向感知，这里双保险（旧数据源兜底）。
  ekDeployPending = !!(selfMode && ev && ev.deploy_pending && !ev.local_newer);
  // 案7（李浩 08:50"提示版本信息不全"）：三字段齐——当前版本（package.json 实读）、
  // npm latest（registry 查询）、是否需更新（compare 判定）；数据源=同一套
  // _engine_local_version/_npm_latest_compare（与案3/案5 对齐链同源，不造第三套）。
  const npmUpd = !!(p.npm && p.npm.ok && p.npm.upgrade_pending);
  // vc136（2026-12-25 "更新引擎按钮点不了"排障）：blocked 态摘要行不说谎——
  // 旧文案在此态显「npm 最新 X · 已最新」（upgrade_pending=false 落 else 分支），
  // 与 ekNote 的「可升级被拦」自相矛盾误导（vc129 三 tag 后 blocked 态首次可达：
  // latest=0.4.0-alpha.1，实跑坐实）。真话=有差+被拦+node 差距。
  const npmBlocked = !!(p.npm && p.npm.ok && p.npm.blocked);
  const npmUpdSuffix = npmUpd ? ' · ⬆ 可升级'
      : (npmBlocked ? (' · ⚠ 有新（被拦：需 node ' + (p.npm.engines || '?')
          + '，当前 ' + (p.npm.node || '?') + '）')
         : ' · 已最新');
  $('ekVer').textContent = selfMode ? ('当前 ' + (p.local_now || '未知')
      + ' · npm 最新 ' + (p.npm && p.npm.ok ? (p.npm.latest || '未知') : '查询失败')
      + npmUpdSuffix
      + (ev && ev.upstream ? ' · APK 资产 ' + (ev.upstream.runtime_version || '未知') : ''))
    : ('当前 ' + (p.local_now || '未知') + ' · 最新 ' + (p.latest || '未检查')
      + (npmUpd ? ' · ⬆ 可升级' : ''));
  const rows = [['状态', p.step || p.phase]];
  if(p.updated_to) rows.push(['已更新到', p.updated_to]);
  if(p.error) rows.push(['错误', p.error]);
  // vc100（李浩 12-17）：显示层剥 dsh<版本> 段——只改展示，绝不动账本 env-version.json 的
  //   version 原值（EngineEnsure.versionsAligned 拿原值当子串比 dsh 版本，改原值会毁对齐判定）。
  //   dsh 版本段可带 rc/beta 后缀（如 dsh0.2.2-rc.1）：以 -node/-ubuntu 为环境事实锚点，
  //   把 dsh… 直到锚点前整段剥掉，保留 r15 / node / ubuntu / sha 等环境事实。
  const stripDshVer = v => String(v || '').replace(/dsh[^\s-]*(?:-(?!node|ubuntu)[^\s-]*)*-/g, '');
  if(ev && ev.local) rows.push(['本地 rootfs', stripDshVer(ev.local.rootfs) || '未知']);
  if(ev && ev.upstream) rows.push(['APK 内资产', stripDshVer(ev.upstream.runtime_version) + (ev.upstream.apk_version ? '（APK ' + ev.upstream.apk_version + '）' : '')]);
  if(ev && ev.deploy_pending && !ev.local_newer) rows.push(['⬆ 换代', '检测到新资产待部署（APP 重解包约 3-6 分钟，配置自动迁移）']);
  else if(ev && ev.local_newer) rows.push(['环境版本', '本地（' + (ev.local && ev.local.rootfs || '?') + '）比账本资产（' + (ev.upstream && ev.upstream.runtime_version || '?') + '）新——无需部署']);
  if(p.npm) rows.push(['npm 引擎', p.npm.ok
      ? (p.npm.blocked ? ('最新 ' + p.npm.latest + '（被 node 门槛拦：' + p.npm.blocked + '）')
         : (p.npm.upgrade_pending ? ('可升级 ' + p.npm.local + ' → ' + p.npm.latest) : '已是最新 ' + (p.npm.latest || p.npm.local || '未知')))
      : ('对比失败: ' + (p.npm.error || '未知'))]);
  // vc136：channels 三线现值透出（vc129 后端已透传，前端此前没显）。
  if(p.npm && p.npm.ok && p.npm.channels){
    const ch = p.npm.channels;
    rows.push(['通道线', 'stable ' + (ch.stable || '-') + ' · next ' + (ch.next || '-')
      + ' · alpha ' + (ch.alpha || '-') + (p.npm.blocked ? '（升级按钮保持禁用：先整包升级补 node）' : '')]);
  }
  // vc81 ③d：实包不可读（残骸态）显性化——不再静默"已是最新"
  if(p.npm && p.npm.local_unreadable) rows.push(['⚠ 实包状态', p.npm.local_unreadable]);
  // vc134：gitee 行文案三分——有更新资产（含大小未知不虚报）/基线已是最新/未开通。
  // ★npm 版本与 base 资产版本是两条线，gitee 行只说 base 资产的事，不混 npm。
  if(p.gitee) rows.push(['整包升级源', p.gitee.available
      ? ('有新资产 v' + p.gitee.version + '（' + (p.gitee.size ? (p.gitee.size/1048576).toFixed(1) + ' MB' : '大小未知') + '）待下载部署')
      : (p.gitee.gate === 'same' || p.gitee.gate === 'older'
         ? ('已是最新（已装 ' + (p.env_version && p.env_version.local && p.env_version.local.rootfs ? p.env_version.local.rootfs : p.gitee.version) + '）')
         : '未开通（gitee Release 无 rootfs 资产，等资产上传）')]);
  // vc81 ⑤：预检分组渲染——必需缺=红叉「必需·缺失」；可选缺=灰「可选·未安装」；
  // 已装=「✓ 已安装」；汇总行（label 即文案）原样展示
  if(p.compat) p.compat.forEach(c => {
    if (c.item === 'summary'){ rows.push(['资产体检', c.label]); return; }
    if (c.ok){ rows.push(['✓ 预检', (c.label || c.item) + (c.required ? '' : '（已安装）')]); return; }
    rows.push([c.required ? '✗ 必需·缺失' : '可选·未安装',
               (c.label || c.item) + (c.required ? '（影响升级/启动，需处理）' : '（本机能力形态如此，非故障）')]);
  });
  if(selfMode) rows.push(['更新方式', '引擎=官方 npm registry 轻量升级 · 整包=gitee 资产/APP 重解包（APP 侧执行，面板零参与）']);
  $('ekKv').innerHTML = rows.map(([k,v]) => '<div class="row"><span>'+esc(k)+'</span><b>'+esc(v)+'</b></div>').join('');
  const running = p.phase === 'running';
  // vc125：非 self 链（面板自身跑 npm 升级，后端 _engine_worker 状态机）终态解除 busy——
  // phase 由后端单源给出 done/error 才释放（在途 running 期间 ekBusy 恒 true）。
  // self 链（深链交 APP）的解除点见 upProgressTick 终态行分支。
  if (!selfMode && ekBusy && p.phase && p.phase !== 'running') ekBusyRelease();
  $('btnEkCheck').disabled = running;   // vc54 ②c：self 也开放真对比（本地 vs APP 资产版本）
  // vc56 ①：更新钮就绪=三通道任一有动作（npm 待升级 / gitee 资产在 / rootfs 换代待部署）
  const ekUpReady = selfMode
      ? (!!((p.npm && p.npm.upgrade_pending) || (p.gitee && p.gitee.available) || ekDeployPending))
      : !!(!ekDeployPending && p.latest && p.latest !== p.local_now);
  $('btnEkUpdate').textContent = ekDeployPending ? '更新待部署 · 经 APP 重解包'
      : (selfMode ? (p.npm && p.npm.upgrade_pending ? '升级引擎 · 线上源（经 APP）'
         : (p.gitee && p.gitee.available ? '整包升级 · gitee 资产（经 APP）'
         : (p.npm && p.npm.ok && p.npm.blocked ? '升级被拦 · 待整包补 node'
            : '更新方式（APP 侧）')))
      : '更新引擎');
  // vc125 防并发闸：ekBusy（升级在途）时按钮硬禁——由 ekRender 单点写 disabled，
  // 不靠 onclick 里散置（案N 单写者纪律）；busy 期文案不显示「确认升级？」（禁点态）。
  $('btnEkUpdate').disabled = running || !ekUpReady || ekBusy;
  if (ekBusy) $('btnEkUpdate').textContent = '升级进行中…';
  const ekIdle = p.desc_idle || '';
  // 案Y④（vc103，李浩 18:41"版本不一致但升级钮无法点"）：禁点必须带解释——ekUpReady=false
  // 时把 npm 通道的真实原因显出来（blocked=node 门槛拦/local_unreadable=残骸态/npm.error=
  // 查询失败/无差），不让按钮"死了没解释"。SELF_MODE 路由=aiyayi:// 深链两 APP 均注册、
  // 自测壳 WebView 自拦自执行（升级执行件=自测壳自己），路由可用性已验。
  let ekBlockReason = '';
  if (selfMode && !ekUpReady && !running && !ekDeployPending) {
    const np = p.npm || {};
    if (np.blocked) ekBlockReason = '可升级被拦：' + np.blocked;
    else if (np.local_unreadable) ekBlockReason = np.local_unreadable;
    else if (np.error) ekBlockReason = 'npm 对比失败：' + np.error;
    else if (np.ok && np.local && np.latest && np.local !== np.latest)
      ekBlockReason = '版本有差（' + np.local + ' → ' + np.latest + '）但升级被拒（见上方原因）';
    else if (p.gitee && (p.gitee.gate === 'same' || p.gitee.gate === 'older'))
      ekBlockReason = 'gitee 无更新资产（' + (p.gitee.note || '已是最新') + '）';
    else ekBlockReason = '三通道均无动作（npm 无新版/gitee 无更新资产/环境一致）';
  }
  $('ekNote').textContent = p.error ? ('失败：' + p.error) : (p.phase === 'running' ? '更新进行中：' + (p.step||'') + '…' : (p.phase === 'done' ? '更新完成 ' + (p.updated_to||'') : (selfMode ? (ekDeployPending ? '新资产待部署：点击按钮交给 APP（重解包+迁移+拉起，boot_log 实时围观）' : (ekBlockReason ? ekBlockReason + '（升级经 aiyayi:// 深链交 APP 执行，自测/生产壳均可用）' : (ev && ev.up_to_date ? '环境与 APP 资产版本一致' : (p.desc_idle || '')))) : ekIdle)));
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
    // vc56 ①：self=真对比回执（env_version + npm + gitee 三通道汇总播报）
    if(j.self_mode && j.npm){
      ekTarget = null;
      let msg;
      if(j.npm.upgrade_pending) msg = '引擎可升级：' + j.npm.local + ' → ' + j.npm.latest + '（官方 npm registry 线上源）';
      else if(j.npm.blocked) msg = '引擎最新 ' + j.npm.latest + ' 被拦：' + j.npm.blocked;
      else if(j.deploy_pending) msg = '检测到新资产 ' + j.env_version.upstream.runtime_version + '（APK ' + (j.env_version.upstream.apk_version || '?') + '）待部署';
      else if(j.gitee && j.gitee.available) msg = 'gitee 整包资产 v' + j.gitee.version + ' 待下载部署';
      else if(j.up_to_date === true) msg = '引擎与 APP 资产均已是最新（' + (j.env_version && j.env_version.local ? (j.env_version.local.rootfs || j.npm.local || '未知') : j.npm.local || '未知') + '）';
      else if(j.npm.ok) msg = '当前 ' + (j.npm.local || '未知') + ' · npm 最新 ' + (j.npm.latest || '未知')
        + ' · ' + (j.npm.local && j.npm.latest ? '版本相同，无需更新（rootfs 换代另行「检查更新」资产通道）'
                   : '本地版本读不到（案5 全新装机中/骨架态）——npm latest 供参考');
      else msg = '对比失败：' + (j.npm.error || '未知');
      toast(msg);
      await ekRefresh(); return;
    }
    if(j.self_mode){ toast(j.guidance || '自家引擎随环境版本走（更新经 APP 装机生效）'); await ekRefresh(); return; }
    if(!j.ok){ toast(j.error); ekRender(await jfetch('/api/engine/status')); return; }
    ekTarget = j.up_to_date ? null : j.latest;
    toast(j.up_to_date ? ('已是最新 ' + j.local) : ('可更新：' + j.local + ' → ' + j.latest));
    await ekRefresh();
  }catch(e){ toast('检查失败：' + e.message); }
  $('btnEkCheck').disabled = false;
};
// vc10x（2026-12-18 引擎检查"点升级没反应"）：confirm 在面板 WebView 被静默吞
// （WebChromeClient 未实现 onJsConfirm——vc76 同族病），改 DOM 二次确认：
// 首点把按钮文案变「确认升级？」+ 确认话术写 ekNote，5s 超时/点别处复位，二点=真执行。
let _ekArm = null;
function ekDisarm(){
  if (_ekArm){
    clearTimeout(_ekArm.timer);
    // vc125：busy 期按钮文案由 ekRender 独占「升级进行中…」，迟到 disarm 不得盖回
    // （案N 教训：终态/在途态不可被迟到回调覆盖）。
    if (!ekBusy){ _ekArm.btn.textContent = _ekArm.orig; _ekArm.btn.style.color = ''; }
    const n = $('ekNote'); if (n) n.style.color = '';
    _ekArm = null;
  }
}
function ekArm(msg, exec){
  if (ekBusy){ toast('升级进行中，请等完成再操作（进度见升级卡）'); return; }
  const btn = $('btnEkUpdate');
  if (_ekArm && _ekArm.btn === btn && btn.textContent.indexOf('确认') === 0){
    ekBusy = true;        // vc125：二次确认通过=升级在途起点（业务闸置位，仅此处）
    ekDisarm();           // 复位确认态（busy 期不动按钮文案，交给 ekRender）
    ekRender({});         // 立即走单写点上屏 busy 态（空 status 兜底，按钮态由 ekBusy 决定）
    exec();
    return;
  }
  ekDisarm();
  const orig = btn.textContent;   // 复位文案取改前原值（如「整包升级 · gitee 资产（经 APP）」）
  btn.textContent = '确认升级？';
  btn.style.color = '#e8b339';
  $('ekNote').textContent = msg + '（再点一次「确认升级」执行，30 秒内有效）';
  $('ekNote').style.color = '#e8b339';
  _ekArm = {btn, orig, timer: setTimeout(ekDisarm, 30000)};
}
// 点页面任意处（按钮自身除外）= 立即复位待确认态（与 /bk 同款纪律）
document.addEventListener('click', (e) => {
  if (_ekArm && e.target !== $('btnEkUpdate')) ekDisarm();
}, true);
$('btnEkUpdate').onclick = async () => {
  const p = (await (await fetch('/api/engine/status')).json()).engine;
  // vc54 ②b：self 更新钮真语义——有差=跳 aiyayi://env-upgrade 深链（APP WebView 拦截 →
  // EngineManager.upgradeRootfs 重解包+迁移重放+重拉；浏览器场景系统分发给 APP）。
  // 进度围观：boot_log（APP 侧进度经账本落共享存储）。
  if(p.self_mode){
    // vc56 ①→vc10x 修订：更新钮三通道分流——npm 新版优先（轻量、分钟级）→ gitee 整包
    // → rootfs 换代。★原版 npm.blocked 一票否决在最前 return，把后面 gitee/换代通道
    // 全堵死（实测：npm 有 rc.4 新版但 node 门槛拦、gitee r3 资产在——点升级只见 5s
    // toast 即逝像"没反应"）。改：blocked 只挡 npm 通道，gitee/换代照走（整包升级
    // 正是补新 node 的正道），三通道全无动作时才把 blocked 当真话显出。
    const npm = p.npm, gt = p.gitee;
    if(npm && npm.upgrade_pending && npm.target){
      ekArm('检测到引擎新版 ' + npm.local + ' → ' + npm.target + '（官方 npm registry 线上源，引擎轻量升级，不动 rootfs）。将交给 APP 执行：停引擎 → npm 安装 → 校验版本 → 自动重拉（失败自动回滚）。面板 boot_log 实时围观。', () => {
        location.href = npm.deep_link || ('aiyayi://engine-npm-upgrade?version=' + npm.target);
        toast('已交给 APP：引擎升级进行中（boot_log 围观）');
      });
      return;
    }
    if(gt && gt.available){
      // vc134：版本门后端已判（available=True 才到这）；大小取不到显「大小未知」不虚报。
      ekArm('gitee 整包源有新 rootfs 资产 ' + gt.version + (gt.note ? '（' + gt.note + '）' : '') + '。将交给 APP 执行：下载（' + (gt.size ? (gt.size/1048576).toFixed(1) + ' MB' : '大小未知') + '）→ sha256 校验 → 重解包 → 迁移重放 → 自动拉起。面板 boot_log 实时围观。', () => {
        location.href = 'aiyayi://env-upgrade?source=gitee';
        toast('已交给 APP：整包升级进行中（boot_log 围观）');
      });
      return;
    }
    const ev = p.env_version;
    if(ev && ev.deploy_pending){
      ekArm('检测到新资产 ' + ev.upstream.runtime_version + '（APK ' + (ev.upstream.apk_version || '?') + '）。将交给 APP 执行：重解包新 rootfs（约 3-6 分钟）→ 配置迁移重放（dsh-launch 备份复用）→ 完成自动拉起。面板 boot_log 实时围观。', () => {
        location.href = ev.deep_link || 'aiyayi://env-upgrade';
        toast('已交给 APP：重解包进行中（boot_log 围观）');
      });
      return;
    }
    if(npm && npm.blocked){ toast('npm 通道被 node 门槛拦下：' + npm.blocked + '（gitee 整包升级可带来新 node，当前无可用升级源）'); return; }
    toast('当前无待部署资产：先「检查更新」，或等 APP 升级后再查');
    return;
  }
  if(!p.latest || p.latest === p.local_now){ toast('当前已是最新，无需更新'); return; }
  ekArm((p.desc_confirm || '把引擎从 ' + p.local_now + ' 更新到 ' + p.latest + '？').replace('{from}', p.local_now).replace('{to}', p.latest), async () => {
    try{
      await jfetch('/api/engine/update', {method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({version: p.latest})});
      ekPoll();
    }catch(e){ toast('启动更新失败：' + e.message); }
  });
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
setInterval(() => { if ($('autoRefresh') && $('autoRefresh').checked) refresh(); }, 3000);   // vc19：console 摘出期间 autoRefresh 不在 DOM，判空
// ===== vc129（2026-12-20）：DSH 视图 token 账本对账器（首次进工作区残留修）=====
// 残余病灶：vc127 只在 tabActivate 比对 iframe.src 与 t.url，但两者同源同旧时
// （页面加载早于 APP 重报账本/壳侧探针 40s 首轮+30s 周期未及）比对"相同零动作"，
// iframe 持旧 token 401，用户只能整页刷新。本对账器补页内最后一层：DSH 视图开着时
// 每 5s 现查 /api/instance_url，账本 URL 变化才动作——更新 t.url + 换 local iframe
// src（语义同 dshIframeRefresh：换址打断的是已 401 死会话）。开销=一次 JSON GET/5s
// （ThreadingHTTPServer 不挤单线程），且仅 DSH 视图可见时跑；后端 stale/down 档
// ok:false → jfetch 抛错 → 静默等下一拍（绝不拿旧值乱换）。与 tabActivate/vc127
// 并发安全：都现查现比对，谁先换另一个见相同即零动作。
let vcLedgerUrl = null;   // 上拍看到的账本 URL（变化检测基准）
async function dshTokReconcile(){
  try{
    if ($('viewDsh').hidden) return;                 // 不在 DSH 视图：不跑（控制台零开销）
    const j = await jfetch('/api/instance_url');
    if (!j || !j.ok || !j.url) return;               // 后端 ok:false（stale/down/未就绪）：等下一拍
    if (vcLedgerUrl === j.url) return;               // 账本没变：零动作
    vcLedgerUrl = j.url;                             // 记新地址
    const loc = TABS.find(t => t.id === 'local');
    if (loc) { loc.url = j.url; loc.same = isSameMachine(j.url); }
    const f = IFRAMES['local'];
    if (f) {
      let cur = ''; try { cur = f.getAttribute('src') || ''; } catch(e) { cur = ''; }
      if (cur && cur !== j.url) { f.src = j.url; toast('DSH 页已换新地址（token 轮换）'); }
    }
  }catch(e){ /* 网络/后端抖动：静默等下一拍 */ }
}
setInterval(dshTokReconcile, 30000);   // 20261231 修 C：5s→30s——token 对账无需高频，且每次 instance_url 背后是引擎 10-20s 探测（缓存后也省队列）
$('hintClose').onclick = () => { $('pwaHint').remove(); try{localStorage.setItem('pwaHintClosed','1');}catch(_){}};
try{ if (localStorage.getItem('pwaHintClosed') === '1') $('pwaHint').remove(); }catch(_){}
if ('serviceWorker' in navigator) { navigator.serviceWorker.register('/sw.js').catch(()=>{}); }

// ===== vc58 ④：快修还原（vc57 升级挂死现场：node_modules.vc56-backup 原子还原回 node_modules）=====
// 状态源=引擎检查卡的 npm.rollback（_rollback_state 只读三态）；按钮渲染与点击都在本段。
function vc58RescueRender(){
  try{
    const ekNote0 = document.getElementById('ekNote');       // 引擎检查卡的锚（卡本体无 id）
    const card = ekNote0 && ekNote0.parentElement;           // DSH引擎检查 card
    if(!card || card.querySelector('#vc58Note')) return; // 已渲染过：不重复插
    const note = document.createElement('p');
    note.className = 'note'; note.id = 'vc58Note';
    note.textContent = '快修通道待检（vc57 升级挂死现场备份还原）';
    const btn = document.createElement('button');
    btn.className = 'btn ghost'; btn.id = 'btnVc58Rescue';
    btn.textContent = '快修还原 · 检测中';
    btn.disabled = true;
    card.appendChild(btn); card.appendChild(note);
    btn.onclick = async () => {
      if(!confirm('检测到 vc57 升级挂死现场（引擎包已被挪进备份）。\n将交给 APP：把 node_modules.vc56-backup 原子还原回 node_modules → 重拉引擎（回旧版 rc.1 起活）。\n继续？')) return;
      location.href = 'aiyayi://engine-rollback';
      toast('已交给 APP：快修还原进行中（boot_log 围观）');
    };
  }catch(_){}
}
async function vc58RescueRefresh(){
  vc58RescueRender();
  const btn = document.getElementById('btnVc58Rescue'), note = document.getElementById('vc58Note');
  if(!btn) return;
  let rb = null, err = null;
  try{ const j = await jfetch('/api/engine/check'); rb = j && j.npm && j.npm.rollback ? j.npm.rollback : null; }catch(_){ err = _.message || '未知'; }
  const bkVer = rb && rb.backup_version ? ('（备份版本 ' + rb.backup_version + '）') : '';
  if(rb && rb.rescue){
    btn.disabled = false;
    btn.textContent = '🚑 快修还原 · 交给 APP';
    btn.className = 'btn primary';
    note.textContent = '检测到升级挂死现场：node_modules 缺失、备份在 ' + bkVer + '。点按钮交给 APP 一键还原+重拉（引擎回旧版起活）。';
  } else if(rb && rb.in_place){
    btn.disabled = true;
    btn.textContent = '快修还原 · 无需';
    note.textContent = 'node_modules 在位：无需快修（本通道为 vc57 挂死现场专用，幂等待命）。';
  } else if(err){
    // vc58 组织法#5：状态未知≠不可用——降级分支显式可见，按钮保持可点（APP 侧幂等自判）
    btn.disabled = false;
    btn.textContent = '🚑 快修还原 · 状态未知';
    note.textContent = '快修状态未知（检查失败：' + err + '）。APP 侧幂等自判（备份在就还原，已完整就不动）——需要时仍可点。';
  } else {
    btn.disabled = true;
    btn.textContent = '快修还原 · 不可用';
    note.textContent = '备份与 node_modules 皆缺：快修通道不可用（若引擎已死走整包重解包 aiyayi://env-upgrade）。';
  }
}
vc58RescueRefresh();
setTimeout(vc58RescueRefresh, 5000); // check 有 15s 外呼：回执未到时二次刷兜底

refresh();
rsRestore();   // 件A：页面加载时恢复在途重启的轮询视图

// ===== vc42 配置备份/还原（李浩 12-09 定案「DSH 配合备份还原」）=====
// 备份=当前 DSH 插件+配置导出成迁移包（三样口径，不含凭据）；还原=选包覆盖当前插件/配置（原件自动备份），凭据保原样。
// 旧包轮换：同日只留最新一份。全程 panel python 层执行，需重启引擎才生效。
let bkState = null;
async function bkRefresh(){
  // vc68：控制台 bkCard 已移除（备份操作全在 /bk 独立页）——控制台态只刷磁贴副行，无操作面
  if (!$('bkPackSel')) return;
  try{
    const j = await (await fetch('/api/backup/list')).json();
    bkState = j;
    const sel = $('bkPackSel'), det = $('bkDetail'), badge = $('bkBadge');
    if(!j.ok){ det.textContent = '备份目录不可读：' + (j.error||'?'); return; }
    sel.innerHTML = '';
    (j.packs||[]).forEach(p => {
      const o = document.createElement('option');
      o.value = p.name;
      o.textContent = p.name + ' · ' + (p.bytes/1024).toFixed(0) + 'KB · ' + p.mtime;
      sel.appendChild(o);
    });
    if(j.applying){ badge.textContent = '执行中…'; badge.style.color = '#e8b34b'; }
    else { badge.textContent = (j.packs||[]).length + ' 个包'; badge.style.color = '#8a93a6'; }
    if(j.last && j.last.ok){
      det.style.color = '#3ddc84';
      det.textContent = j.last.note || ('完成：' + (j.last.package || j.last.tar || ''));
    } else if(j.last && !j.last.ok){
      det.style.color = '#ff5c5c';
      det.textContent = '上次失败：' + (j.last.error||'?');
    } else if(!(j.packs||[]).length){
      det.textContent = '备份目录还没有包——点「备份现在」导出第一份。';
    } else if(!j.applying){
      det.style.color = '#8a93a6'; det.textContent = '就绪。选包可还原（覆盖当前配置，原件自动备份）。';
    }
  }catch(e){ $('bkDetail').textContent = '读取失败：' + e.message; }
}
// vc76 反馈堵洞（2026-12-10 诊断：confirm/alert 在 WebView 被静默吞掉=点按钮零反应）：
// 二次确认走面板内 DOM 态（首点变「确认…？」文案，5s 超时/切页/点别处复位），反馈写卡片。
let _bkArm = null;   // {btn, timer}
function bkDisarm(){
  if (_bkArm){
    clearTimeout(_bkArm.timer);
    _bkArm.btn.textContent = _bkArm.orig;
    _bkArm = null;
  }
}
function bkArm(btn, orig, exec){
  if (_bkArm && _bkArm.btn === btn && btn.textContent.indexOf('确认') === 0){
    bkDisarm();           // 第二次点击=真执行
    exec();
    return;
  }
  bkDisarm();             // 点别的按钮=前一只复位
  btn.textContent = '确认' + orig.slice(orig.indexOf(' ')+1) + '？';
  _bkArm = {btn, orig, timer: setTimeout(bkDisarm, 5000)};
}
// 点页面任意处（按钮自身除外）= 立即复位待确认态
document.addEventListener('click', (e) => {
  if (_bkArm && e.target !== _bkArm.btn) bkDisarm();
}, true);
function bkMsg(text, tone){   // 反馈进卡片文本（alert 替代）；tone: ok|err|null
  const det = $('bkDetail');
  det.style.color = tone === 'ok' ? '#3ddc84' : (tone === 'err' ? '#ff5c5c' : '#8a93a6');
  det.textContent = text;
}
$('btnBkBackup').onclick = async () => {
  const b = $('btnBkBackup');
  bkArm(b, '💾 备份现在', async () => {
    b.disabled = true; b.textContent = '备份中…';
    bkMsg('备份中…（后台执行，三样口径不含凭据，落 /sdcard/aiyayi/backup/dsh-config/）');
    try{
      const j = await (await fetch('/api/backup/create', {method:'POST', headers:{'Content-Type':'application/json'}, body:'{}'})).json();
      bkMsg(j.ok ? (j.message || '备份已启动') : ('备份失败：' + (j.error||'?')), j.ok ? 'ok' : 'err');
    }catch(e){ bkMsg('请求失败：' + e.message, 'err'); }
    setTimeout(bkRefresh, 800);
    setTimeout(bkRefresh, 2500);
    b.disabled = false; b.textContent = '💾 备份现在';
  });
};
$('btnBkRestore').onclick = async () => {
  const b = $('btnBkRestore');
  const name = $('bkPackSel').value;
  if(!name){ bkMsg('没有可选的备份包——先「备份现在」或把包放进备份目录', 'err'); return; }
  bkArm(b, '♻ 还原选中包', async () => {
    b.disabled = true; b.textContent = '还原中…';
    bkMsg('还原中…（' + name + '，将覆盖当前配置，原件自动备份，重启引擎后生效）');
    try{
      const j = await (await fetch('/api/backup/restore', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({name})})).json();
      bkMsg(j.ok ? (j.message || '还原已启动') : ('还原失败：' + (j.error||'?')), j.ok ? 'ok' : 'err');
    }catch(e){ bkMsg('请求失败：' + e.message, 'err'); }
    setTimeout(bkRefresh, 800);
    setTimeout(bkRefresh, 3000);
    b.disabled = false; b.textContent = '♻ 还原选中包';
  });
};
// vc66 导出提示词（李浩 13:21 定案）：复制一段自足提示词，粘给任意 DSH 实例的对话，
// 对方按提示词自助导出本面板可导入还原的配置包。内容以现役金本实勘契约为准
// （结构清单=r1 包 17 成员实况；不写死路径/端口，让对方报自己的 DSH_HOME 与端口）。
function bkCopy(text){
  const done = () => toast('提示词已复制，粘贴给目标 DSH 的对话即可');
  if (navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(done, () => bkCopyFallback(text, done));
  } else bkCopyFallback(text, done);
}
function bkCopyFallback(text, done){
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try{ if (document.execCommand('copy')) done(); else alert('复制失败，请长按全选手动复制'); }
  catch(e){ alert('复制失败：' + e.message); }
  document.body.removeChild(ta);
}
$('btnBkPrompt').onclick = () => {
  const L = [];
  L.push('请把你的 DSH 配置导出成一个备份包，步骤如下：');
  L.push('1. 先自报家门（写进报告与包名，不许空）：用 shell 跑 hostname 取主机名；找出你自己的 DSH 引擎端口（看你的启动参数 --port 或运行账本，别猜别写死）；可选让用户给你起个易读名（如"家里机""单位机"）。');
  L.push('2. 定位你自己的 $DSH_HOME（你的主目录下 profiles/ 所在的那一层；别用别家路径）；');
  L.push('3. 在临时目录建打包根目录：aiyayi-mig-pack-<今天YYYYMMDD>-config-<你的特征>（特征=hostname+端口，用户起的名优先）；根目录下建 root/；');
  L.push('4. 把 $DSH_HOME 下这些件拷进 root/（保持相对路径，排除会话历史/记忆库、*.bak-* 与 *.pre-* 备份件；★ 三样口径不含凭据——.credentials.yaml、channel-pack/、dumate-provider/state.json、openai-gateway/ 一律不拷）：');
  L.push('   - profiles/ 下的 cordis.yml、cordis.patch.yml、package.json、pnpm-lock.yaml（web 与 headless 各一份，有啥拷啥）');
  L.push('   ★ profiles/*/package.json 若带 file: 依赖声明，把被引用的本地包源码目录一并拷入（还原机要能重建软链）；');
  L.push('5. 根目录写 README.md：写包日期、来源（hostname+端口）、范围=插件本体+配置+加载配置（不含凭据）、root/ → $DSH_HOME 的覆盖说明；');
  L.push('6. tar -czf 打成 aiyayi-mig-pack-<日期>-config-<特征>.tar.gz（同名已存在就追加 -r1、-r2 递增，绝不覆盖），把包的完整路径和 sha256 报出来；');
  L.push('7. 导出完成后提醒用户：把包传到手机 /sdcard/aiyayi/backup/dsh-config/ 目录，再到娅伊面板控制页「⚙ 配置备份」选包还原（重启引擎生效）。');
  L.push('整个过程只读拷贝，别停引擎、别改现有配置。');
  bkCopy(L.join('\\n'));
};
bkRefresh();
setInterval(bkRefresh, 30000);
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
    def _send_bytes(self, data, ctype, status=200, cache="no-store", extra_headers=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache)
        for _hk, _hv in (extra_headers or {}).items():
            self.send_header(_hk, _hv)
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
        # vc20：部署时间戳（进程启动时脚本 mtime）——孤儿面板/资产重铺排查的显式证据，
        # 控制台页脚可见「svc 起于 + 文件铺于」，装机重开 APP 后旧值=孤儿占口，新值=重铺生效。
        try:
            _dep_stamp = _t.strftime("%m-%d %H:%M", _t.localtime(os.path.getmtime(__file__)))
        except Exception:
            _dep_stamp = "?"
        page = page.replace("__VERSION__", LAUNCHER_VERSION + " · svc " + _svc_start_stamp() + " · 铺 " + _dep_stamp)
        page = page.replace("__PORT__", str(cfg.get("panel_port", DEFAULT_CONFIG["panel_port"])))
        # vc107①（案Z2 时序缺口）：tab 标签端口服务端插值——HTML bootstrap 即持真值，
        # 不再依赖 refresh() 与 tabsInit() 的赛跑（vc106 缺口：tabRender 先跑回落 3090 后
        # 无人重跑）。SELF_ENGINE_PORT env 自适应（vc103 案Y②）：自测壳注入 3092、生产
        # 默认 3090；运行期端口漂移由 refresh 侧就地改写兜底。
        page = page.replace("__AY_ENGINE_PORT__", str(SELF_ENGINE_PORT))
        if SELF_MODE:
            page = page.replace("__FOOTER_EXTRA__",
                "自家环境面板（管理页）· 引擎 %d · 停止/拉起引擎请在 APP 侧操作" % SELF_ENGINE_PORT)
            page = page.replace("__EK_DESC__",
                "引擎在自家环境 rootfs 内 /opt/dsh（本面板管理自家环境 %d），随环境版本走。「检查更新」=本地 rootfs 版本 vs APP 内资产版本真对比；有差 → 「更新待部署」经 APP 重解包部署（aiyayi://env-upgrade，配置自动迁移）。" % SELF_ENGINE_PORT)
            page = page.replace("__REDLINE_NOTE__",
                "红线：自家面板只描述/管理自家环境（%d 引擎/%d 面板）；宿主 308x 账本不掺和。" % (SELF_ENGINE_PORT, SELF_PANEL_PORT))
            page = page.replace("__WD_NOTE__", "（自家面板=自家引擎探活 %d）" % SELF_ENGINE_PORT)
            # vc44 ③：迁移卡在自家页面整个隐藏（迁移=老世界→新世界单程票，SELF 世界无迁移需求；
            # 入口只保留在 APP 迁移页）
            page = page.replace("__MIG_TILE__", "")
            page = page.replace("__TILE_NOTE__", "两入口在 APP 内经原生层完成；浏览器打开时无动作。")
            # vc66：旧迁移 UI 收口——磁贴位已换「配置备份」，legacy 迁移链文案一并下架
            page = page.replace('<a class="legacy" href="aiyayi://migrate">重新迁移（经 APP）</a>', "")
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
        # vc66：迁移磁贴退役（置换=配置备份磁贴，静态 HTML 已就位）——旧入口零残留
        page = page.replace("__MIG_TILE__", "")
        page = page.replace("__TILE_NOTE__", "两入口在 APP 内经原生层完成；浏览器打开时无动作。")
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
            elif path in ("/dsh", "/bk", "/tts"):
                self._send_html(self._render_page())
            elif path == "/api/status":
                self._send_json(api_status())
            elif path == "/api/logs":
                self._send_json(api_logs(urlparse(self.path).query))
            elif path == "/api/instance_url":
                q = parse_qs(urlparse(self.path).query)
                # vc93 治本：默认只读查询（allow_relaunch=False）——前端六处调用点
                # 全部不带参数=走纯查询路径，判 stale/down 只出文案绝不触发重拉。
                # 仅专用后台探活节拍（当前未启用）显式带 ?allow_relaunch=1 才喂自动重拉。
                _allow_rl = (q.get("allow_relaunch", ["0"])[0] == "1")
                self._send_json(api_instance_url(target=q.get("target", [None])[0],
                                                 allow_relaunch=_allow_rl))
            elif path == "/api/migrate/instances":
                self._send_json(api_migrate_instances())
            elif path == "/api/migrate/status":
                self._send_json(api_migrate_status())
            elif path == "/api/backup/list":
                self._send_json(api_bk_list())
            elif path == "/api/migrate/package":
                _send_mig_package(self, parse_qs(urlparse(self.path).query))
            elif path == "/api/boot_log":
                self._send_json(api_boot_log())
            elif path == "/api/import_state":
                self._send_json(api_import_state())   # vc82：本地导入进度（账本读）
            elif path == "/api/plugin/status":
                self._send_json(api_plugin_status())
            elif path == "/api/plugin/check":
                self._send_json(api_plugin_check())
            elif path == "/api/engine/status":
                self._send_json(api_engine_status())
            elif path == "/api/engine/check":
                self._send_json(api_engine_check())
            elif path == "/api/engine/restart/state":
                self._send_json(api_engine_restart_state())   # bug2 修复（2026-12-07）：GET 侧补注册（此前只挂 do_POST，前端 rsPoll GET 永远 404）
            elif path == "/api/env/health":
                self._send_json(api_env_health())
            elif path == "/api/env/version":
                self._send_json(api_env_version())
            elif path == "/api/tts/status":
                self._send_json(api_tts_status())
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
            elif path == "/api/engine/restart/state":
                self._send_json(api_engine_restart_state())
            elif path == "/api/engine/restart":
                self._send_json(api_engine_restart())   # 2026-12-09 修复：签名对齐 def api_engine_restart()（0 参）——vc42 合入时误传 self 致 TypeError
            elif path == "/api/stop":
                self._send_json(api_stop(self))
            elif path == "/api/exec":
                self._send_json(api_exec(self._read_body_json()))
            elif path == "/api/runtime_announce":
                self._send_json(api_runtime_announce(self._read_body_json()))
            elif path == "/api/migrate/run":
                self._send_json(api_migrate_run(self._read_body_json()))
            elif path == "/api/backup/create":
                self._send_json(api_bk_backup(self._read_body_json()))
            elif path == "/api/backup/restore":
                self._send_json(api_bk_restore(self._read_body_json()))
            elif path == "/api/config":
                self._send_json(api_config_post(self._read_body_json()))
            elif path == "/api/plugin/update":
                self._send_json(api_plugin_update(self._read_body_json()))
            elif path == "/api/tts/start":
                # 案6c（李浩 08:43 三连问）：控制页 TTS「启动/修复」钮——本面板 proot
                # 就是常驻 proot（vc52 拓扑：面板 python 常住），在自家进程里拉桥=
                # 桥生命周期跟面板（K60 对照实证形态）。修法取代 --tts-heal 一次性
                # proot 路线（案6b 根因：--kill-on-exit 退出时连带杀掉 nohup 桥，
                # 报成功不办事）。返回前实探 /health（≥1s 等就绪），不实探不报成功。
                self._send_json(api_tts_start())
            elif path == "/api/asr/start":
                # 2026-12-22 免提语音懒拉起：GUI 🎤 按钮探活 8737 失败时经此端点
                # 在 proot 内拉起 asr_server.py（固定命令固定端口，幂等实探）。
                # CORS：引擎 GUI 页（3090/3092）跨源调本面板，回执带 ACAO 才能读到；
                # 端点只执行固定命令，无参数无副作用扩大，* 放行可接受（面板本 owner-only）。
                self._send_bytes(
                    json.dumps(api_asr_start(), ensure_ascii=False).encode("utf-8"),
                    "application/json; charset=utf-8", 200, cache="no-store",
                    extra_headers={"Access-Control-Allow-Origin": "*"})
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


# ======================================================================
# 5.9 晓晓 TTS 桥自举（vc55）：引擎启动链 env -i 直起，不经过 login shell，
#     /etc/profile.d/dsh-app.sh 的自启钩子永远轮不到——拉起闭环收进 run()。
#     幂等判活 + 2 分钟哨兵防抖，语义与 profile.d 钩子一致；非阻塞：
#     任何失败只记一行日志，绝不影响面板启动。
# ======================================================================

TTS_BRIDGE_SCRIPT = "/root/workspace/edge_tts_server_stream.py"
TTS_BRIDGE_OUT = "/root/workspace/edge_tts_server_stream.out"
TTS_BRIDGE_SENTINEL = "/tmp/.ay-last"   # 与 profile.d 钩子共用哨兵


def _tts_bridge_alive():
    """GET /health 短超时探活：200=已在跑；连接失败/异常=未跑。"""
    try:
        with urllib.request.urlopen("http://127.0.0.1:52123/health", timeout=1.5) as r:
            return r.status == 200
    except Exception:
        return False


def _tts_stale_bridge_pids():
    """案6b（新判词）：桥"活着"但 52123 无服务=stale 桥。判据链：
    pid 文件（桥自写 /root/workspace/edge_tts_server_stream.pid）→ 进程存在
    且 cmdline 含 edge_tts_server_stream.py → 但 /health 不通。返回待清 pid 列表。"""
    pids = []
    try:
        with open(PID_PATH, "r", encoding="utf-8") as f:
            pid = int(f.read().strip())
        with open("/proc/%d/cmdline" % pid, "r", "utf-8" if False else "utf-8") as f:
            cmd = f.read()
        if "edge_tts_server_stream.py" in cmd.replace("\x00", " "):
            pids.append(pid)
    except Exception:
        pass
    # 兜底扫：pid 文件丢/换人的 stale 实例（cmdline 直读自家 uid 全可读）
    try:
        for d in os.listdir("/proc"):
            if not d.isdigit() or int(d) == os.getpid():
                continue
            try:
                with open("/proc/%s/cmdline" % d, "r", encoding="utf-8", errors="replace") as f:
                    if "edge_tts_server_stream.py" in f.read().replace("\x00", " "):
                        if int(d) not in pids:
                            pids.append(int(d))
            except Exception:
                continue
    except Exception:
        pass
    return pids


def _tts_heal_bridge():
    """案6b：诊断→清 stale→拉→实探 的完整自愈链（--tts-heal 与 /api/tts/start 共用）。
    返回 dict（与 /api/tts/start 回执同形），纪律=实探通过才 ok:true。"""
    # ① 诊断：/health 通 → 直接成功（幂等快路径）
    if _tts_bridge_alive():
        return {"ok": True, "state": "ok", "already": True,
                "message": "桥已在运行（52123 /health 200）"}
    # ② 清 stale：守卫认为在（哨兵/进程在）但 /health 不通 → 杀旧桥进程再拉
    stale = _tts_stale_bridge_pids()
    killed = 0
    for pid in stale:
        try:
            os.kill(pid, 9)
            killed += 1
        except Exception:
            pass
    if killed:
        time.sleep(0.5)  # 让端口/句柄收口
    # ③ 拉（常驻面板 proot 内：本 python 即常驻进程，桥随面板活=K60 对照形态）
    if not os.path.isfile(TTS_BRIDGE_SCRIPT):
        return {"ok": False, "state": "down", "already": False, "stale_killed": killed,
                "message": "桥脚本缺失: " + TTS_BRIDGE_SCRIPT}
    # vc86 主修：pip 报告接住——缺包/补装失败/复验不过全进 err（K20 教训：兜底打印
    # 被钩子 out= 尾 200 窗切掉=观测黑洞，关键证据必须跟回执走）。
    pip_rep = _tts_pip_fallback() or {}
    with open(TTS_BRIDGE_SENTINEL, "a"):
        os.utime(TTS_BRIDGE_SENTINEL, None)
    outf = open(TTS_BRIDGE_OUT, "a", encoding="utf-8", errors="replace")
    proc = subprocess.Popen(
        ["/usr/local/bin/python3", TTS_BRIDGE_SCRIPT],
        cwd=os.path.dirname(TTS_BRIDGE_SCRIPT),
        stdin=subprocess.DEVNULL,
        stdout=outf,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    outf.close()
    # 案6b 真根因收口②：秒死抓现场——拉起后立刻 WNOHANG 收尸（import 崩溃在 ~100ms
    # 内退出，3s 实探窗口前就能确认死亡并把 traceback 尾带回，6c 修复钮直接显示
    # "缺 attr"这种真话，不再装死 3s）。
    crash_tail = ""
    try:
        pid, status = os.waitpid(proc.pid, os.WNOHANG)
        if pid == proc.pid:  # 已退出（僵尸被收）
            time.sleep(0.4)  # 让 stdout 落盘
            try:
                with open(TTS_BRIDGE_OUT, "r", encoding="utf-8", errors="replace") as f:
                    tail = f.read()[-500:]
                crash_tail = tail
                print("[aiyayi-launcher] TTS 桥秒死（exit=%s）尾: %s"
                      % (status, tail[-160:].replace("\n", " | ")), flush=True)
            except Exception:
                pass
    except (ChildProcessError, OSError):
        pass  # 已被回收/子进程异常——交给实探判
    # ④ 实探（3s×3 窗口；不通=如实报 fail+诊断尾，绝不报成功）
    for i in range(3):
        if crash_tail:
            break  # 秒死实锤：不再等 3s，直接带 traceback 报真话
        time.sleep(1.0)
        if _tts_bridge_alive():
            return {"ok": True, "state": "ok", "already": False, "stale_killed": killed,
                    "message": "桥已拉起并实探通过（52123 /health 200，第 %d 秒）" % (i + 1)}
    tail = ""
    try:
        with open(TTS_BRIDGE_OUT, "r", encoding="utf-8", errors="replace") as f:
            tail = f.read()[-300:]
    except Exception:
        pass
    err = crash_tail or tail
    # vc86 主修：err 必带 pip 补装报告——"缺 attr 报错"与"pip install attrs 执行/复验
    # 结果"在同一回执可见（验收判据）；traceback 尾在前（桥死真话），pip 段在前部。
    _pe = []
    if pip_rep:
        if pip_rep.get("missing"):
            _pe.append("pip探测缺: " + ",".join(pip_rep["missing"]))
        if pip_rep.get("pip_rc") is not None:
            _pe.append("pip_rc=%s" % pip_rep["pip_rc"])
        if pip_rep.get("pip_flags"):
            _pe.append("flags=%s" % pip_rep["pip_flags"])
        if pip_rep.get("recheck_fail"):
            _pe.append("补装后仍缺: " + ",".join(pip_rep["recheck_fail"]))
        if pip_rep.get("pip_tail"):
            _pe.append("pip尾: " + pip_rep["pip_tail"][-160:])
        if pip_rep.get("note"):
            _pe.append(pip_rep["note"])
    if _pe:
        err = ("[pip补装] " + " | ".join(_pe) + " || " + err).strip(" |")
    msg = ("桥秒死（import 崩溃，见 err 尾）" if crash_tail
           else "拉起动作已执行（stale 清理 %d 个）但 3s 实探未通（52123 无 /health 200）" % killed)
    return {"ok": False, "state": "down", "already": False, "stale_killed": killed,
            "message": msg, "err": err, "out_tail": tail}


def api_tts_start():
    """案6c：POST /api/tts/start——控制页「启动/修复」钮（与 --tts-heal 同链）。"""
    try:
        return _tts_heal_bridge()
    except Exception as exc:
        return {"ok": False, "state": "down", "already": False,
                "message": "启动失败: %s: %s" % (exc.__class__.__name__, str(exc)[:120])}
def _tts_pip_fallback():
    """vc85 ⑧：TTS pip 兜底安装（极端缺包场景的保险层）。
    场景：base 镜像的 TTS_SITE_PACKAGES 闭包（vc84 追加①）被损/被清/装了旧裁剪镜像
    ——桥脚本在但 import edge_tts 失败，nohup 拉起即退，哨兵防抖反而把重试也吞掉。
    本层在 bootstrap 拉起前做一次 import 探测：缺包且 pip 可用 → pip 兜底装（钉版
    edge-tts==7.4.2，对齐 dsh-aiyayi 插件 1.31.0 PIP_PIN_VERSION）；离线/装失败只落
    日志不挡启动（下一次 bootstrap 再试，哨兵 2min 天然限频）。零第三方依赖。"""
    py = "/usr/local/bin/python3"
    if not os.path.isfile(py):
        return
    # 案6b 真根因收口（k20-tts-dig 判词 0937）：桥秒死不是缺 edge_tts 本体，
    # 是 aiohttp 的 import attr（ModuleNotFoundError: No module named 'attr'）——
    # 08:41 只补本体不补依赖链，52123 永远起不来。探测链改逐包（本体+依赖组），
    # 缺哪个补哪个；一次拉齐 ['edge-tts','attrs','aiohttp'] 三件。
    _pkgs = ["edge-tts", "attrs", "aiohttp"]
    _imports = {"edge-tts": "edge_tts", "attrs": "attr", "aiohttp": "aiohttp"}
    missing = []
    for _pkg, _mod in _imports.items():
        try:
            chk = subprocess.run([py, "-c", "import " + _mod], capture_output=True, timeout=20)
            if chk.returncode != 0:
                missing.append(_pkg)
        except Exception:
            missing = list(_pkgs)  # 探测都跑不了（python 坏）→ 全量补
            break
    rep = {"missing": missing, "installed": [], "recheck_fail": [], "pip_rc": None,
           "pip_tail": "", "note": ""}
    if not missing:
        rep["note"] = "三件全在（import 探测通过），零动作"
        return rep  # 三件全在：零动作
    try:
        # vc86 热修：PEP 668 externally-managed-environment——K20 实弹 11:52:03 实锤
        # pip 拒装（pip.pypa.io/warnings/venv 指纹），三件全没装进去、08:41 起"已补装"
        # 全是假话。标准解法 --break-system-packages；pip<23.0 不认该标志（unknown
        # option），兼容=两次尝试（带标志失败→无标志重试），rc/stderr 全进报告。
        _pin = ["edge-tts==7.4.2"] if "edge-tts" in missing else []
        _cmd_tail = ["--quiet"] + missing + _pin
        r = subprocess.run([py, "-m", "pip", "install", "--break-system-packages"]
                           + _cmd_tail, capture_output=True, timeout=180)
        rep["pip_flags"] = "--break-system-packages"
        if r.returncode != 0:
            _b = ((r.stderr or b"") + (r.stdout or b"")).decode("utf-8", "replace").strip()
            if "unknown option" in _b or "no such option" in _b:
                rep["note"] = "pip 不认 --break-system-packages（<23 旧 pip），退无标志重试"
                r = subprocess.run([py, "-m", "pip", "install"] + _cmd_tail,
                                   capture_output=True, timeout=180)
                rep["pip_flags"] = "无标志重试"
            elif "externally-managed-environment" in _b:
                rep["note"] = "PEP 668 拒装且无 --break-system-packages 救场（未知环境形态）"
        rep["pip_rc"] = r.returncode
        rep["pip_tail"] = ((r.stderr or b"") + (r.stdout or b"")).decode(
            "utf-8", "replace").strip()[-200:]
        if r.returncode == 0:
            # vc86 主修：rc=0≠import 通——补装后逐包 re-import 复验（K20 教训：
            # pip 跑了但补装链路没拉齐依赖，光看 rc 会装死）。
            for _pkg, _mod in _imports.items():
                try:
                    chk = subprocess.run([py, "-c", "import " + _mod],
                                         capture_output=True, timeout=20)
                    if chk.returncode != 0:
                        rep["recheck_fail"].append(_pkg)
                except Exception:
                    rep["recheck_fail"].append(_pkg)
            rep["installed"] = list(missing)
            if rep["recheck_fail"]:
                # 八批②（vc88）：pip rc=0 但复验仍缺=「已满足」假象（dist-info 在位而
                # 模块文件缺——K20 base 解包不完整实锤：attrs dist-info 在/attr/ 缺，
                # pip 永远 no-op 死循环）。force-reinstall --no-deps 强制重写本体，
                # 不拉依赖链（edge_tts==7.4.2 钉版防漂移）。
                _fpkgs = [p for p, m in _imports.items() if p in rep["recheck_fail"]]
                _fpin = ["edge-tts==7.4.2"] if "edge-tts" in _fpkgs else []
                try:
                    rf = subprocess.run([py, "-m", "pip", "install",
                                         "--break-system-packages", "--force-reinstall",
                                         "--no-deps", "--quiet"] + _fpkgs + _fpin,
                                        capture_output=True, timeout=180)
                    rep["force_rc"] = rf.returncode
                    if rf.returncode != 0:
                        _fb = ((rf.stderr or b"") + (rf.stdout or b"")).decode(
                            "utf-8", "replace").strip()
                        if "unknown option" in _fb or "no such option" in _fb:
                            rf = subprocess.run([py, "-m", "pip", "install",
                                                 "--force-reinstall", "--no-deps",
                                                 "--quiet"] + _fpkgs + _fpin,
                                                capture_output=True, timeout=180)
                            rep["force_rc"] = rf.returncode
                        rep["pip_tail"] = ((rf.stderr or b"") + (rf.stdout or b"")).decode(
                            "utf-8", "replace").strip()[-200:] or rep["pip_tail"]
                except Exception as _fe:
                    rep["force_rc"] = None
                    rep["note"] = "force-reinstall 异常: %s" % _fe
                # force 后二次复验
                rep["recheck_fail"] = []
                for _pkg, _mod in _imports.items():
                    try:
                        chk = subprocess.run([py, "-c", "import " + _mod],
                                             capture_output=True, timeout=20)
                        if chk.returncode != 0:
                            rep["recheck_fail"].append(_pkg)
                    except Exception:
                        rep["recheck_fail"].append(_pkg)
                if rep["recheck_fail"]:
                    print("[aiyayi-launcher] TTS 兜底：force-reinstall 后仍缺（%s）force_rc=%s pip尾: %s"
                          % (",".join(rep["recheck_fail"]), rep.get("force_rc"),
                             rep["pip_tail"][-120:]), flush=True)
                else:
                    print("[aiyayi-launcher] TTS 兜底：rc=0 假满足已 force-reinstall 修复，复验全通（%s）"
                          % " ".join(missing), flush=True)
            else:
                print("[aiyayi-launcher] TTS 兜底：缺依赖已 pip 补装且复验 import 全通（%s）"
                      % " ".join(missing), flush=True)
        else:
            print("[aiyayi-launcher] TTS 兜底：pip 补装失败 rc=%s（离线？）：%s"
                  % (r.returncode, rep["pip_tail"][-160:]), flush=True)
    except Exception as pip_exc:
        rep["note"] = "pip 异常: %s" % pip_exc
        print("[aiyayi-launcher] TTS 兜底异常（不挡启动）: %s" % pip_exc, flush=True)
    return rep


def _tts_bridge_bootstrap():
    """幂等拉起 TTS 桥（127.0.0.1:52123）：已活→跳过；哨兵 2 分钟内→跳过（防抖）；
    否则先过 vc85 ⑧ pip 兜底（极端缺包补装），再后台拉起（独立会话，面板退出不连带）。
    任何失败不挡启动。"""
    try:
        if _tts_bridge_alive():
            return
        try:
            if time.time() - os.stat(TTS_BRIDGE_SENTINEL).st_mtime < 120:
                return
        except OSError:
            pass
        if not os.path.isfile(TTS_BRIDGE_SCRIPT):
            print("[aiyayi-launcher] TTS 桥自举跳过：脚本缺失 %s" % TTS_BRIDGE_SCRIPT, flush=True)
            return
        _tts_pip_fallback()  # vc85 ⑧：极端缺包场景保险层（包在=零动作秒过）
        with open(TTS_BRIDGE_SENTINEL, "a"):
            os.utime(TTS_BRIDGE_SENTINEL, None)
        outf = open(TTS_BRIDGE_OUT, "a", encoding="utf-8", errors="replace")
        subprocess.Popen(
            ["/usr/local/bin/python3", TTS_BRIDGE_SCRIPT],
            cwd=os.path.dirname(TTS_BRIDGE_SCRIPT),
            stdin=subprocess.DEVNULL,
            stdout=outf,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        outf.close()  # 子进程已 dup 描述符，父侧即关不妨碍其写
        print("[aiyayi-launcher] TTS 桥自举：已后台拉起（/health 稍后可用）", flush=True)
    except Exception as _tts_exc:
        print("[aiyayi-launcher] TTS 桥自举失败（不挡启动）: %s" % _tts_exc, flush=True)


# ======================================================================
# 5.11 ASR 服务幂等拉起（2026-12-22 免提语音懒拉起工单）：
#      POST /api/asr/start —— GUI 🎤按钮探活 8737 失败时经此端点在 proot 内拉起
#      asr_server.py。8737 与引擎不同生命周期（引擎重启它即死），浏览器上下文无
#      spawn 能力，而面板 python 常驻 proot 有完整子进程能力——故拉起动作落面板。
#      安全边界：只拉固定命令（脚本固定路径 + 端口固定 8737），不接参数不接任意命令；
#      与 TTS 桥端点同口径（本面板 owner-only，无独立 token 栅栏）。
# ======================================================================

ASR_PORT = 8737
# 2026-12-27 voicepipe 正本归位 dsh-aiyayi 仓（李浩定案）：拉起路径同款优先级——
# env AIYAYI_ASR_SERVER > dsh-aiyayi 仓内/包内 voicepipe/asr_server.py >
# 独立仓 src/voicepipe（旧正本，已冻结为发布衍生，路径保留兜底）。
# 与 lib/voice-ensure.js locateVoiceServer() 同链；旧名 voice-freehands 路径退役。
# 解析在 import 期执行一次，结果仍是绝对路径常量，下游零改动。
def _resolve_asr_script():
    _env = os.environ.get("AIYAYI_ASR_SERVER", "")
    if _env and os.path.isfile(_env):
        return _env
    _here = os.path.dirname(os.path.abspath(__file__))
    _dir = _here
    for _ in range(8):
        if os.path.basename(_dir) == "dsh-aiyayi":
            _p = os.path.join(_dir, "voicepipe", "asr_server.py")
            if os.path.isfile(_p):
                return _p
        _up = os.path.dirname(_dir)
        if _up == _dir:
            break
        _dir = _up
    for _p in ("/sdcard/1/dsh/src/dsh-aiyayi/voicepipe/asr_server.py",
               "/sdcard/1/dsh/src/voicepipe/asr_server.py"):
        if os.path.isfile(_p):
            return _p
    return "/sdcard/1/dsh/src/dsh-aiyayi/voicepipe/asr_server.py"

ASR_SCRIPT = _resolve_asr_script()
ASR_CWD = os.path.dirname(ASR_SCRIPT)
ASR_OUT = os.path.join(ASR_CWD, "server.stdout")   # 既有日志文件，追加不覆盖
ASR_HEAL_SENTINEL = "/tmp/.ay-asr-heal-last"


def _asr_alive(timeout=1.5):
    """GET /health 短超时探活：200=已在跑；连接失败/异常=未跑。"""
    try:
        with urllib.request.urlopen("http://127.0.0.1:%d/health" % ASR_PORT,
                                    timeout=timeout) as r:
            return r.status == 200
    except Exception:
        return False


def _asr_stale_pids():
    """守卫在但 /health 不通：扫 /proc 找 asr_server.py 进程（端口占着没服务）。"""
    pids = []
    try:
        for _pid in os.listdir("/proc"):
            if not _pid.isdigit():
                continue
            try:
                with open("/proc/%s/cmdline" % _pid, "rb") as f:
                    _cmd = f.read().replace(b"\0", b" ").decode("utf-8", "replace")
                if "asr_server.py" in _cmd and "--port" in _cmd:
                    pids.append(int(_pid))
            except OSError:
                pass
    except OSError:
        pass
    return pids


def api_asr_start():
    """POST /api/asr/start：幂等拉起 8737 ASR 服务。
    已活→零动作直接 ok（按钮侧零额外开销的快路径）；没活→后台拉起 + 实探 /health
    （预热约 2s），实探通过才报 ok；秒死抓日志尾带真话。"""
    # ① 幂等快路径：/health 200 → 服务已在跑，零动作
    if _asr_alive():
        return {"ok": True, "state": "ok", "already": True,
                "message": "ASR 服务已在运行（8737 /health 200）"}
    # ② 清 stale：/proc 里有 asr_server.py 进程但 /health 不通（半死占口）→ 杀旧再拉
    stale = _asr_stale_pids()
    killed = 0
    for pid in stale:
        try:
            os.kill(pid, 9)
            killed += 1
        except Exception:
            pass
    if killed:
        time.sleep(0.5)  # 让端口/句柄收口
    # ③ 拉（常驻面板 proot 内：本 python 即常驻进程，独立会话防面板退出连带）
    if not os.path.isfile(ASR_SCRIPT):
        return {"ok": False, "state": "down", "already": False, "stale_killed": killed,
                "message": "ASR 脚本缺失: " + ASR_SCRIPT}
    outf = open(ASR_OUT, "a", encoding="utf-8", errors="replace")
    proc = subprocess.Popen(
        ["/usr/local/bin/python3", ASR_SCRIPT, "--port", str(ASR_PORT)],
        cwd=ASR_CWD,
        stdin=subprocess.DEVNULL,
        stdout=outf,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    outf.close()  # 子进程已 dup 描述符，父侧即关不妨碍其写
    # 秒死抓现场（import/模型加载崩溃 100ms~2s 内退出）：WNOHANG 收尸，日志尾带进回执
    crash_tail = ""
    try:
        pid, status = os.waitpid(proc.pid, os.WNOHANG)
        if pid == proc.pid:
            time.sleep(0.4)
            try:
                with open(ASR_OUT, "r", encoding="utf-8", errors="replace") as f:
                    crash_tail = f.read()[-500:]
                print("[aiyayi-launcher] ASR 秒死（exit=%s）尾: %s"
                      % (status, crash_tail[-160:].replace("\n", " | ")), flush=True)
            except Exception:
                pass
    except (ChildProcessError, OSError):
        pass
    # ④ 实探（最长 ~6s，预热 2s 足够）：不通=如实报 fail，绝不报成功
    for i in range(6):
        if crash_tail:
            break
        time.sleep(1.0)
        if _asr_alive():
            return {"ok": True, "state": "ok", "already": False, "stale_killed": killed,
                    "message": "ASR 已拉起并实探通过（8737 /health 200，第 %d 秒）" % (i + 1)}
    tail = ""
    try:
        with open(ASR_OUT, "r", encoding="utf-8", errors="replace") as f:
            tail = f.read()[-300:]
    except Exception:
        pass
    err = crash_tail or tail
    msg = ("ASR 秒死（启动崩溃，见 err 尾）" if crash_tail
           else "拉起动作已执行（stale 清理 %d 个）但 6s 实探未通（8737 无 /health 200）" % killed)
    return {"ok": False, "state": "down", "already": False, "stale_killed": killed,
            "message": msg, "err": err, "out_tail": tail}


def _asr_bootstrap():
    """幂等拉起 ASR 服务（127.0.0.1:8737）：已活→跳过；哨兵 2 分钟内→跳过（防抖，
    复用 TTS_BRIDGE_SENTINEL 同款防抖口径）；否则经后台线程拉起（start_new_session
    脱面板进程树）。任何失败不挡启动。"""
    try:
        if _asr_alive():
            return
        try:
            if time.time() - os.stat(ASR_HEAL_SENTINEL).st_mtime < 120:
                return
        except OSError:
            pass
        if not os.path.isfile(ASR_SCRIPT):
            print("[aiyayi-launcher] ASR 自举跳过：脚本缺失 %s" % ASR_SCRIPT, flush=True)
            return
        with open(ASR_HEAL_SENTINEL, "a"):
            os.utime(ASR_HEAL_SENTINEL, None)
        threading.Thread(target=_asr_heal_worker, daemon=True).start()
        print("[aiyayi-launcher] ASR 自举：已后台拉起（8737 /health 稍后可用）", flush=True)
    except Exception as _asr_exc:
        print("[aiyayi-launcher] ASR 自举失败（不挡启动）: %s" % _asr_exc, flush=True)


def _asr_heal_worker():
    """后台拉起 worker：api_asr_start 全链结果落日志。"""
    try:
        r = api_asr_start()
        print("[aiyayi-launcher] ASR 自举结果: ok=%s already=%s msg=%s"
              % (r.get("ok"), r.get("already"), r.get("message")), flush=True)
    except Exception as _w:
        print("[aiyayi-launcher] ASR 自举 worker 异常（不挡启动）: %s" % _w, flush=True)


# ======================================================================
# 5.10 edgeTTS 状态端点（2026-12-07 朗读磁贴改造，生产壳口径）：
#      生产面板 proot 与 TTS 脚本不同 proot（脚本在自测侧 /root/workspace）——
#      本端点只做探活+合成试+能力位（谁起都能探），拉起/安装仅自测面板支持
#      （can_repair/can_install 恒 false，SELF_MODE 守卫双保险）。前端只上状态。
# ======================================================================

TTS_BRIDGE_PORT = 52123
TTS_BRIDGE_HEALTH = "http://127.0.0.1:%d/health" % TTS_BRIDGE_PORT
TTS_BRIDGE_TEST_URL = ("http://127.0.0.1:%d/tts?text=" % TTS_BRIDGE_PORT
                       + urllib.parse.quote("测试"))


def _tts_bridge_probe(timeout=2.0):
    """探测 TTS 桥 52123：返回 {"up": bool, "http_code": str|None, "err": str|None}。"""
    try:
        with urllib.request.urlopen(TTS_BRIDGE_HEALTH, timeout=timeout) as r:
            return {"up": r.status == 200, "http_code": str(r.status), "err": None}
    except urllib.error.HTTPError as e:
        return {"up": False, "http_code": str(e.code), "err": str(e)[:80]}
    except Exception as e:
        return {"up": False, "http_code": None, "err": str(e)[:80]}


def api_tts_status():
    """GET /api/tts/status：探活 + 合成试 + 能力位（生产壳：只展示，不可修复/安装）。"""
    probe = _tts_bridge_probe()
    script_ok = os.path.isfile("/root/workspace/edge_tts_server_stream.py")
    res = {"ok": True, "port": TTS_BRIDGE_PORT, "health": probe,
           "script_exists": script_ok, "pid": None,
           "can_repair": True, "can_install": False, "mode": "prod"}  # 案6c：本面板常驻 proot 可修（/api/tts/start）
    if probe["up"]:
        t0 = time.time()
        try:
            with urllib.request.urlopen(TTS_BRIDGE_TEST_URL, timeout=15) as r:
                body = r.read()
                ms = int((time.time() - t0) * 1000)
                mp3 = (len(body) >= 2 and body[0] == 0xFF and (body[1] & 0xE0) == 0xE0) or body[:3] == b"ID3"
                res["synth"] = {"ok": bool(body) and (mp3 or r.status == 200 and body),
                                "bytes": len(body), "ms": ms,
                                "verdict": "正常" if (body and mp3) else ("响应空体" if not body else "响应非 MP3 头")}
        except Exception as e:
            res["synth"] = {"ok": False, "bytes": 0, "ms": int((time.time() - t0) * 1000),
                            "verdict": "合成试失败: " + str(e)[:60]}
        res["state"] = "ok" if res["synth"]["ok"] else "degraded"
        res["message"] = "运行中 · 合成" + (res["synth"]["verdict"])
    else:
        res["synth"] = {"ok": False, "bytes": 0, "ms": 0, "verdict": "未运行"}
        res["state"] = "down"
        res["message"] = "未运行（点控制页「启动/修复」钮，或等 watchdog 钩子自愈——案6b/6c）"
    return res


def run():
    _tts_bridge_bootstrap()
    _asr_bootstrap()
    # node-ensure T1（2026-12-25 vc131/vc135 批）：启动守卫后台线程——守卫脚本落位
    # /opt/dsh-app/（B3 件）+ ensure 幂等跑 + pending 看门狗；零阻塞（daemon），
    # 失败全 log-only。面板主链照常。
    threading.Thread(target=_ay_node_boot, daemon=True).start()
    os.makedirs(LOGS_DIR, exist_ok=True)
    # vc80：备份正位目录随面板启动创建（此前全文无一处创建 BK_ROOT，备份动作必报
    # "备份正位不可用"）。备份属辅助功能，创建失败不阻断面板启动，记日志留痕。
    try:
        os.makedirs(BK_ROOT, exist_ok=True)
    except OSError as e:
        _bk_line("BK_ROOT 创建失败（备份功能将不可用）：%s" % e)
    # vc83：用户存储工作区根第二道保底（APK ensureUserWorkspace 是第一道）。已存在
    # 容忍；失败不阻断面板启动（目录创建归 Workspace registry，APK/面板只保底）。
    try:
        if not os.path.isdir(USER_WS_ROOT):
            os.makedirs(USER_WS_ROOT, exist_ok=True)
            _bk_line("vc83 用户存储工作区根已创建 %s" % USER_WS_ROOT)
    except OSError as e:
        _bk_line("vc83 用户存储工作区根创建失败 %s：%s" % (USER_WS_ROOT, e))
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
    # vc85 ⑦：TTS 桥拉起钩子（APP 侧 PanelWatchdog 副盯 52123 判死后经一次性 proot
    # 调用：python3 launcher.py --tts-heal）。只跑 bootstrap 就退——幂等（桥活着
    # 零动作）、哨兵防抖、脚本存在性检查全在 _tts_bridge_bootstrap 里；不进面板主链。
    if len(sys.argv) > 1 and sys.argv[1] == "--tts-heal":
        # 案6b（新判词版）：诊断→清 stale→拉→实探——实探通过才算成功；
        # 结果打印进 stdout（APP 侧钩子把尾 200 字进 EngineLog，实探证据可溯）。
        _r = _tts_heal_bridge()
        print("[aiyayi-launcher] TTS heal: ok=%s %s" % (_r.get("ok"), _r.get("message")), flush=True)
        if _r.get("out_tail"):
            print("[aiyayi-launcher] TTS heal out_tail: " + _r["out_tail"][-200:], flush=True)
        # 八批②（vc88）：pip 报告紧凑行独立成行放最后（钩子 out= 尾 800 窗必含）——
        # vc86 的 err[-260:] 切片把 [pip补装] 头段切掉（traceback 500 字符占尾），现场
        # 看不到 flags/rc/复验结论，误导判读"无新代码痕迹"（七批教训）。API/修复钮
        # 回执的 err 字段仍是全量。
        _pp = _r.get("pip") or {}
        _pc = "missing=%s rc=%s flags=%s force_rc=%s 复验fail=%s note=%s" % (
            ",".join(_pp.get("missing") or []) or "-",
            _pp.get("pip_rc"), _pp.get("pip_flags"), _pp.get("force_rc"),
            ",".join(_pp.get("recheck_fail") or []) or "-", _pp.get("note") or "-")
        print("[aiyayi-launcher] TTS heal pip报告: " + _pc[:260], flush=True)
        sys.exit(0)
    # 2026-12-22 ASR 自愈钩子（APP 侧 PanelWatchdog 副盯 8737 判死后经一次性 proot
    # 调用：python3 launcher.py --asr-heal）。只跑幂等拉起就退——/health 通则零动作、
    # 哨兵防抖、脚本存在性检查全在 _asr_bootstrap / api_asr_start 里；不进面板主链。
    if len(sys.argv) > 1 and sys.argv[1] == "--asr-heal":
        _r = api_asr_start()
        print("[aiyayi-launcher] ASR heal: ok=%s %s" % (_r.get("ok"), _r.get("message")), flush=True)
        if _r.get("out_tail"):
            print("[aiyayi-launcher] ASR heal out_tail: " + _r["out_tail"][-200:], flush=True)
        sys.exit(0)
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
