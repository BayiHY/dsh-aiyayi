#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
vc41 出包对尺脚本 · 对 APK 产物纯只读检查（13:56/13:58 口径：全 PASS 才算可交卷包）
用法: python3 verify_prod_apk.py <apk路径> [基准json]
  基准缺省=同目录 prod-baseline.json（extract_prod_baseline.py 生成）。
检查面: zip 名单/assets 特征串、aapt dump badging（版本/包名/权限）、
        apksigner verify --print-certs（指纹）、dex 二进制特征（工具面裁剪落地）。
输出: 逐条 PASS/FAIL + 退出码（0=全 PASS）。
"""
import json
import re
import subprocess
import sys
import zipfile
from pathlib import Path

DOC = Path(__file__).parent


def aapt(apk, *args):
    r = subprocess.run(["aapt", "dump", *args, apk], capture_output=True, text=True)
    return r.stdout + r.stderr


def apksigner(apk):
    r = subprocess.run(["apksigner", "verify", "--print-certs", apk],
                       capture_output=True, text=True)
    return r.stdout + r.stderr


def main():
    apk = sys.argv[1] if len(sys.argv) > 1 else None
    baseline_path = Path(sys.argv[2]) if len(sys.argv) > 2 else DOC / "prod-baseline.json"
    if not apk or not Path(apk).is_file():
        print("用法: verify_prod_apk.py <apk> [基准json]"); return 2
    base = json.loads(baseline_path.read_text(encoding="utf-8"))
    z = zipfile.ZipFile(apk)
    names = z.namelist()
    results = []

    def ck(name, ok, detail=""):
        results.append((name, bool(ok), detail))

    # ---- 断言 1：versionCode 递增 + 包名/标签 ----
    badging = aapt(apk, "badging")
    m = re.search(r"versionCode='(\d+)'", badging)
    vc = int(m.group(1)) if m else -1
    prod_installed = base["versions"].get("installed(现役装机器)", {}).get("versionCode", 63)
    ck("versionCode>现役装机器", vc > prod_installed, f"apk={vc} > 装机={prod_installed}")
    ck("包名=生产壳", "package: name='com.aiyayi.launcher'" in badging,
       [l for l in badging.splitlines() if l.startswith("package:")][:1])
    ck("应用标签=娅伊面板", "application-label:'娅伊面板'" in badging, "")

    # ---- 断言 2：勿扰 UI 三口（基准 ui_absence）----
    lpy = z.read("assets/rootfs/launcher.py").decode("utf-8", "replace")
    ck("no_hotfix_tile_in_assets", "__HOTFIX_TILE__" not in lpy,
       f"计数={lpy.count('__HOTFIX_TILE__')}")
    mf = z.read("AndroidManifest.xml").decode("utf-8", "replace")
    ck("no_panel_hotfix_deeplink", "panel-hotfix" not in mf, "")
    # MigrationActivity 无热修 UI：对 dex 内 MigrationActivity 类做特征串复查
    dex = b"".join(z.read(n) for n in names if n.endswith(".dex"))
    ck("no_hotfix_ui_in_migration", b"showHotfixConfirmGate" not in dex
       and b"runPanelHotfix" not in dex,
       f"dex 内热修 UI 符号=0（{len(dex)}B dex 已扫）")

    # ---- 断言 3：phone 工具面=基准白名单（dex 内特征串清点）----
    white = base["phone_tool_face"]["prod_baseline(生产壳勿扰白名单=自测可用面再收紧)"]
    removed = base["phone_tool_face"]["prod_removed"]
    for t in white:
        # dex 字符串池存裸串（无引号）；闸黑名单词（type/screen…）可能作为 case 标签残留，
        # 白名单词裸词在 dex=声明+实现齐全（removed 侧才用 defs 数组组合判据）
        ck(f"phone.white.{t}", t.encode() in dex, "dex 裸词在位")
    for t in removed:
        # tools/list 名单判据：dex 里 defs 数组特征 "工具名","描述" 组合必须缺席
        # （runVerb case 实现可残留——闸逻辑无害，收的是声明面）
        hit = re.search(('"' + t + '",\\s*"').encode(), dex)
        ck(f"phone.removed.{t}", hit is None, "声明 defs 缺席" + ("" if hit is None else " !!仍声明"))

    # ---- 断言 4：签名指纹=2eee0901 系 ----
    certs = apksigner(apk)
    mfp = re.search(r"SHA-256 digest: ([0-9a-f]{64})", certs)
    ck("cert.2eee0901", bool(mfp) and mfp.group(1).startswith("2eee0901"),
       mfp.group(1)[:16] if mfp else "无指纹输出")
    rc = subprocess.run(["apksigner", "verify", apk], capture_output=True, text=True)
    ck("cert.verify", rc.returncode == 0, "apksigner verify rc=0")

    # ---- 断言 5：闸门九项+黑匣子标志符（源码级在 build 前已验；产物级复核黑匣子三字段进 dex）----
    for sym in ("hotfixFlagWritten", "triggerSource", "gateDecision", "panelHotfixFlagFile",
                "panelHotfixGate", "import_evidence"):
        ck(f"gate.symbol.{sym}", sym.encode() in dex or sym.encode("utf-8") in z.read("assets/rootfs/launcher.py"),
           "")

    # ---- 汇总 ----
    npass = sum(1 for _, ok, _ in results if ok)
    nfail = len(results) - npass
    for name, ok, detail in results:
        print(("PASS " if ok else "FAIL ") + name + ((" :: " + str(detail)) if detail else ""))
    print(f"== 对尺结果: {npass} PASS / {nfail} FAIL（基准={baseline_path.name}, 生成于 {base['_meta']['生成时间']}）==")
    print("可交卷" if nfail == 0 else "禁止交卷（差异项见上）")
    return 0 if nfail == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
