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
