#!/usr/bin/env python3
"""重启 asr_server（精确 cmdline 匹配，绝不误杀自己/别的进程）"""
import os, signal, time, subprocess, sys, json, urllib.request

MATCH = "asr_server.py --port 8737"
# 2026-12-27 根因修复：原硬编码 "/sdcard/1/dsh/src/voice-freehands"（服务已迁 voicepipe
# 后仍指旧树）——重启=杀新拉旧，正是"哨兵把 8737 从旧树拉回"的直接根因。
# 改为脚本所在目录（=正本树 voicepipe），与 asr_server 同生同位。
DIR = os.path.dirname(os.path.abspath(__file__))
killed = []
for p in os.listdir("/proc"):
    if not p.isdigit() or int(p) == os.getpid():
        continue
    try:
        with open(f"/proc/{p}/cmdline", "rb") as f:
            cl = f.read().replace(b"\0", b" ").decode("utf-8", "replace").strip()
    except OSError:
        continue
    # 宽前缀匹配（2026-12-23 修前缀雷）：python3 解释器形态多样——裸 python3 /
    # /usr/local/bin/python3（面板 /api/asr/start 拉起的正是此形态）/ /opt/python/bin/python3
    # 都在跑同一服务。改为"argv[0] 是 python 解释器 且 argv 里恰好是脚本路径+--port 8737"。
    # argv 逐段判定（而非子串）天然排除 bash 包装壳与 python -c 内嵌代码（那段是 argv[1]，
    # 不是 asr_server.py 路径）。
    argv = [a.strip() for a in cl.split(" ") if a.strip()]
    is_py = bool(argv) and (os.path.basename(argv[0]).startswith("python"))
    has_target = (3 <= len(argv) <= 5) and any(a.endswith("/asr_server.py") or a == "asr_server.py" for a in argv[:2]) \
        and "--port" in argv and "8737" in argv
    if is_py and has_target:
        try:
            os.kill(int(p), signal.SIGTERM)
            killed.append(p)
        except OSError:
            pass
if killed:
    time.sleep(1.5)
print("killed:", killed)

subprocess.Popen(
    ["python3", "asr_server.py", "--port", "8737"],
    cwd=DIR,
    stdout=open(os.path.join(DIR, "server.stdout"), "ab"),
    stderr=subprocess.STDOUT,
    start_new_session=True,
)
time.sleep(4)
for _ in range(10):
    try:
        j = json.load(urllib.request.urlopen("http://127.0.0.1:8737/health", timeout=3))
        print("health:", j)
        sys.exit(0)
    except Exception:
        time.sleep(1)
print("FAIL: service not up")
sys.exit(1)
