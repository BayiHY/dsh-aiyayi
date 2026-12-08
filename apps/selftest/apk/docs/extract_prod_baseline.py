#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
vc41 出包对尺基准提取器 · 2026-12-08
用法: python3 extract_prod_baseline.py [--out prod-baseline.json]

作用（13:58 澄清口径）: 基准不手写，从两壳源码实况自动提取——
  ① phone 工具白名单: 读自测壳 PhoneBridgeServer.toolList() 声明名单，
     减去其 runVerb READ_ONLY 闸黑名单（声明-闸=实况可用面）；
  ② 勿扰 UI 缺席断言: 热修磁贴/深链/迁移卡三口在生产壳 assets+manifest+UI 源里必须为 0；
  ③ 版本序列: 读两壳 AndroidManifest.xml 各自 versionCode/versionName 现役；
  ④ 闸门九项存在性: 生产壳源码 grep 九项标志符（panelHotfixFlagFile/panelHotfixGate/
     assetSha256/import_evidence/triggerSource/hotfixFlag/…）。

产出: JSON 基准清单（出包对尺脚本的判据输入）。
纪律: 自测壳=正本。生产壳若有临时更新必须当日回流自测（保自测≥生产）。
"""
import json
import re
import sys
from pathlib import Path

REPO = Path("/sdcard/1/dsh/src/dsh-aiyayi")
SELFTEST = REPO / "apps/selftest/apk"
PROD = REPO / "apps/launcher/apk"


def read(p: Path) -> str:
    return p.read_text(encoding="utf-8", errors="replace")


def selftest_phone_tools():
    """自测壳声明工具名单（toolList defs 的 name 列）"""
    src = read(SELFTEST / "src/com/aiyayi/launcher/PhoneBridgeServer.java")
    tl = src.split("private static java.util.List<Map<String, Object>> toolList()", 1)[-1]
    block = tl.split("String[][] defs = {", 1)[-1].split("};", 1)[0]
    names = re.findall(r'\{"([a-z_0-9.]+)",', block)
    return names


def selftest_readonly_denied():
    """自测壳 runVerb READ_ONLY 闸黑名单（注入类动词）"""
    src = read(SELFTEST / "src/com/aiyayi/launcher/PhoneBridgeServer.java")
    m = re.search(r'READ_ONLY 政策闸.*?if \((.*?)\)\s*\{\s*decision = "denied-readonly-policy"',
                  src, re.S)
    if not m:
        return []
    cond = m.group(1)
    return re.findall(r'"([a-z_]+)"\.equals\(name\)', cond)


def manifest_versions(apk_dir: Path):
    src = read(apk_dir / "AndroidManifest.xml")
    vc = re.search(r'android:versionCode="(\d+)"', src)
    vn = re.search(r'android:versionName="([^"]+)"', src)
    pkg = re.search(r'package="([^"]+)"', src)
    return {"package": pkg.group(1), "versionCode": int(vc.group(1)),
            "versionName": vn.group(1)}


def ui_absence_asserts():
    """生产壳三口勿扰缺席的 grep 判据（出包对尺脚本对 APK 产物复查同款）"""
    return [
        {"assert": "no_hotfix_tile_in_assets",
         "detail": "生产壳 assets/rootfs/launcher.py 无 __HOTFIX_TILE__ 渲染段",
         "probe": "assets/rootfs/launcher.py 内 '__HOTFIX_TILE__' 计数 == 0"},
        {"assert": "no_panel_hotfix_deeplink",
         "detail": "生产壳 AndroidManifest.xml 无 aiyayi://panel-hotfix 深链注册",
         "probe": "AndroidManifest.xml 内 'panel-hotfix' 计数 == 0"},
        {"assert": "no_hotfix_ui_in_migration",
         "detail": "生产壳 MigrationActivity 无热修卡/确认闸 UI",
         "probe": "MigrationActivity.java 内 'hotfix|Hotfix' 计数 == 0"},
    ]


def gate_nine_symbols():
    """闸门九项+黑匣子三字段 在生产壳源码的标志符（存在性断言）"""
    return [
        {"item": "① 闸门双保险", "file": "EngineManager.java", "symbols": ["panelHotfixGate", "落位件≠assets 版"]},
        {"item": "② copyAssetTo 长+sha 双判据", "file": "GuestSetup.java", "symbols": ["assetSha256", "equalsIgnoreCase(assetSha)"]},
        {"item": "③ 标记读写同源", "file": "MigImporter.java", "symbols": ["panelHotfixFlagFile", "panelHotfixActive", "clearPanelHotfix"]},
        {"item": "④ 黑匣子时序+字段", "file": "MigImporter.java", "symbols": ["hotfixFlagWritten", "hotfixFlagPath", "hotfixFlagError", "hotfixFlagBefore", "hotfix_sha256", "triggerSource", "gateDecision", "panel_all"]},
        {"item": "⑤ 三方对尺告警", "file": "EngineManager.java", "symbols": ["manifestSha", "热修对尺告警"]},
        {"item": "⑥ panel/ 豁免 target-newer", "file": "MigImporter.java", "symbols": ["isPanelMember"]},
        {"item": "⑦ panel/ 映射族", "file": "MigImporter.java", "symbols": ["PANEL_DIR", "PANEL_LAUNCHER", "PANEL_HOTFIX_FLAG"]},
        {"item": "⑧ 选包序号+壳适用", "file": "MigImporter.java", "symbols": ["hotfixSeqOf", "locatePanelHotfixPack", "HOTFIX_PREFIX"]},
        {"item": "⑨ staging 历史清扫", "file": "MigImporter.java", "symbols": ["STAGING_PREFIX", "rmrfQuiet(k)"]},
        {"item": "④消费端 import_evidence", "file": "assets/rootfs/launcher.py", "symbols": ["_mig_last_import_evidence", "import_evidence", "aiyayi-panel-gate"]},
    ]


def main():
    out_path = sys.argv[sys.argv.index("--out") + 1] if "--out" in sys.argv else \
        str(Path(__file__).parent / "prod-baseline.json")

    declared = selftest_phone_tools()
    denied = selftest_readonly_denied()
    usable = [t for t in declared if t not in denied]
    own_verbs = ["probe", "status", "exec", "audit.tail", "audit.query", "audit.stats"]

    st_mf = manifest_versions(SELFTEST)
    prod_mf = manifest_versions(PROD)

    baseline = {
        "_meta": {
            "generator": "extract_prod_baseline.py（本文件；改判定先改提取器再重生成，勿手编 JSON）",
            "正本": "自测壳 apps/selftest/apk 源码实况（李浩 2026-12-08 13:58 口径：基准=自测壳提取，不手写静态清单）",
            "单向同步规则": "生产壳若有临时更新（热修/手工补丁），必须当日回流自测壳源码并标注来源，保自测≥生产；回流动作进出包 checklist",
            "生成时间": __import__("time").strftime("%Y-%m-%d %H:%M %z"),
        },
        "phone_tool_face": {
            "source": "apps/selftest/apk/src/com/aiyayi/launcher/PhoneBridgeServer.java",
            "declared(自测壳声明)": declared,
            "readonly_denied(自测壳闸黑名单)": denied,
            "usable(声明-闸=自测壳实况可用)": usable,
            "prod_baseline(生产壳勿扰白名单=自测可用面再收紧)": [
                # 生产壳摘除清单（13:47 定调：操作类全摘，比自测壳实况更紧）：
                #  - 自测壳闸黑名单五件 type/scroll/key/tap_xy/collect（声明层直接不声明）
                #  - tap（坐标手势注入=实体屏触点；自测壳可点，生产壳不点）
                #  - android_shell/open/clipboard/handoff（生产壳本体无 adb 消费场景/操作面）
                "screen", "apps", "intent", "notify", "diagnostics", "calendar_list", "shadow_display",
            ],
            "prod_removed": sorted(set(declared) - set(
                ["screen", "apps", "intent", "notify", "diagnostics", "calendar_list", "shadow_display"])),
            "own_verbs(自有动词并行)": own_verbs,
        },
        "ui_absence(勿扰 UI 三口)": ui_absence_asserts(),
        "versions": {
            "selftest(正本现役)": st_mf,
            "prod(制品现役)": prod_mf,
            "rule": "两壳各自序列递增；生产出包 versionCode 必须 > 装机现役（本单 64）",
        },
        "gate_nine(闸门九项+黑匣子标志符)": gate_nine_symbols(),
    }
    Path(out_path).write_text(json.dumps(baseline, ensure_ascii=False, indent=2),
                              encoding="utf-8")
    print(f"[ok] 基准清单已生成: {out_path}")
    print(f"  自测壳声明 {len(declared)} 工具；闸黑名单 {denied}")
    print(f"  自测壳实况可用 {len(usable)}: {usable}")
    print(f"  生产壳白名单: {baseline['phone_tool_face']['prod_baseline(生产壳勿扰白名单=自测可用面再收紧)']}")
    print(f"  生产壳摘除: {baseline['phone_tool_face']['prod_removed']}")


if __name__ == "__main__":
    main()
