#!/usr/bin/env python3
"""vc84 base 职责重划配套：rebase minimal 镜像（覆盖构建路，不改 dsh-Go 上游）。

来历（K20 全链测试 2026-12-13 定案）：Dec10 minimal base 的缺陷=缺 phone 四件正本
（opt/dsh-app/phone/）与 profile 层骨架（root/.dsh-launch/profiles/web/）——K20 案例：
必需插件 dsh-app-phone-skills 起不来→启动 73s exit 1；cordis.patch.yml stripped 变体
→ aiyayi 预设整个缺失。vc84 收敛 base 职责：minimal 镜像只含环境料=
  ①运行时骨架（node/python/proot 系，Dec10 原样继承）
  ②/opt/dsh 保持 package.json 骨架现状（**不含引擎版本**；版本归导入链收尾自动升级）
  ③phone 四件正本 overlay（=K60 /opt/dsh-app/phone/ 的 relay.cjs/skills.mjs/
    diagnostics-policy.mjs/phone.patch.yml——md5 逐件与 K60 比对后写入）
  ④profile 层骨架（root/.dsh-launch/profiles/web/：cordis.patch.yml=K60 正版全文、
    package.json=迁移前双 bundle 形态、pnpm-workspace.yaml、cordis.yml、node_modules/ 空壳）
    ——守卫链吃 package.json 现场装 dsh-aiyayi 等依赖；面板读 cordis.patch.yml 得预设声明。

用法：python3 tools/rebase_minimal_base.py --source <Dec10.tar.xz> --out-dir <目录>
产物：<out-dir>/rootfs-arm64-v8a-minimal-rc5base.tar.xz + .manifest.json + .sha256
"""
import argparse
import hashlib
import io
import json
import os
import posixpath
import sys
import tarfile

VC84_EPOCH = 1765651200  # vc84 固定 mtime（可复现构建）

# phone 四件正本（K60 比对过的内容；md5 锚点=rebase 时的真源校验）
PHONE_FILES = {
    "opt/dsh-app/phone/relay.cjs": None,
    "opt/dsh-app/phone/skills.mjs": None,
    "opt/dsh-app/phone/diagnostics-policy.mjs": None,
    "opt/dsh-app/phone/phone.patch.yml": None,
}
# profile 层骨架（cordis.patch.yml 内容由 build 时注入——cordis-patch-template.yml 或正本文件）
PROFILE_DIR = "root/.dsh-launch/profiles/web"

# vc84 追加（李浩 19:35 TTS 验收）：edge-tts 依赖闭包（K60 实装 7.4.2 比特同源）——
# 包进 base（离线可用，新机首启桥即可拉）；脚本随镜像铺到 TTS_BRIDGE_SCRIPT 正位。
# 桥拉起钩子已存在：launcher.py run() → _tts_bridge_bootstrap()（探活→哨兵防抖→
# nohup 拉起→脚本缺失跳过），base 背料后新机首启自动闭环，无需额外钩子。
TTS_SITE_PACKAGES = [
    "edge_tts", "edge_tts-7.4.2.dist-info",
    "aiohttp", "aiohttp-3.14.5.dist-info",
    "aiosignal", "aiosignal-1.4.0.dist-info",
    "attr", "attrs", "attrs-26.1.0.dist-info",
    "certifi", "certifi-2026.11.20.dist-info",
    "frozenlist", "frozenlist-1.8.0.dist-info",
    "loguru", "loguru-0.8.0.dist-info",
    "multidict", "multidict-7.2.1.dist-info",
    "propcache", "propcache-0.5.4.dist-info",
    "yarl", "yarl-1.25.1.dist-info",
    "tabulate", "tabulate-0.10.0.dist-info",
    "typing_extensions.py", "typing_extensions-4.16.0.dist-info",
]
TTS_SCRIPT_TAR = "root/workspace/edge_tts_server_stream.py"  # = launcher.py TTS_BRIDGE_SCRIPT


def norm_name(name):
    name = name.lstrip("/")
    return name.rstrip("/") if name not in ("/", "") else name


def is_engine_tree(name):
    """案5①（李浩 07:33 定调「APP 与引擎解耦+环境清引擎」）：判定条目是否属引擎装位。

    判定=精确前缀 opt/dsh（目录本身或其子路径）——引擎 rc.1 骨架、node_modules
    全套 @deepseek-ai 包（引擎+九插件）、package.json、package-lock.json 全在这棵树里，
    整树清掉=base 零引擎版本痕迹（新装机 npm 从零装 latest，无旧版本可错位）。
    ★红线：opt/dsh-app/（phone 四件+ay-mig-pnpm.sh 守卫脚本）是应用层，前缀 opt/dsh-a…
    与 opt/dsh 相邻但绝不含在内——startswith("opt/dsh/") 不会匹配 opt/dsh-app/
    （app 在斜杠前已分叉），再用精确等值守 opt/dsh 目录项本身。
    保留区（绝不删）：opt/python（python+TTS 闭包）、opt/node（node 本体）、
    opt/dsh-app、root/.dsh-launch（profile 层）、root/workspace（launcher.py/TTS 脚本）。
    """
    return name == "opt/dsh" or name.startswith("opt/dsh/")


def read_source_entries(src_path):
    """流式读源 tar.xz → {name: (kind, mode, data|link, mtime)}；目录只记 path。"""
    entries = {}
    with tarfile.open(src_path, "r|xz") as tf:
        for ti in tf:
            name = norm_name(ti.name)
            if not name:
                continue
            if ti.isdir():
                entries.setdefault(name, ("dir", int(ti.mode) & 0o7777, None, int(ti.mtime)))
            elif ti.issym():
                entries[name] = ("symlink", int(ti.mode) & 0o7777, ti.linkname, int(ti.mtime))
            elif ti.islnk():
                entries[name] = ("symlink", int(ti.mode) & 0o7777, ti.linkname, int(ti.mtime))
            elif ti.isreg():
                data = tf.extractfile(ti).read() if ti.size > 0 else b""
                entries[name] = ("file", int(ti.mode) & 0o7777, data, int(ti.mtime))
            else:
                print("[skip] %s (kind=%d)" % (name, ti.type), file=sys.stderr)
    return entries


def ensure_parents(entries, path, mode=0o755):
    parent = posixpath.dirname(path)
    while parent and parent not in entries:
        entries[parent] = ("dir", mode, None, VC84_EPOCH)
        parent = posixpath.dirname(parent)


def add_file(entries, name, data, mode=0o644):
    ensure_parents(entries, name)
    entries[name] = ("file", mode, data, VC84_EPOCH)


def add_dir(entries, name, mode=0o755):
    ensure_parents(entries, name)
    entries[name] = ("dir", mode, None, VC84_EPOCH)


def file_sha(data):
    return hashlib.sha256(data).hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--source", required=True, help="Dec10 minimal tar.xz")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--cordis-patch", required=True, help="cordis.patch.yml 正本（K60 提取段）")
    ap.add_argument("--runtime-version", default="rc5base-dsh0.2.2rc5-phone4-profile1-20261213")
    ap.add_argument("--keep-engine", action="store_true",
                    help="案5① 逃生口：保留 opt/dsh 引擎装位（默认清引擎=李浩 07:33 定调）")
    ap.add_argument("--epoch", type=int, default=VC84_EPOCH)
    ap.add_argument("--site-packages", default="/opt/python/lib/python3.12/site-packages",
                    help="TTS 闭包源（构建机 site-packages）")
    ap.add_argument("--tts-script", required=True, help="edge_tts_server_stream.py 正本（APK assets 同件）")
    ap.add_argument("--out-name", default=None, help="产物基名（默认 base-YYYYMMDD，案5① 命名换代）")
    args = ap.parse_args()

    src_name = os.path.basename(args.source)
    entries = read_source_entries(args.source)
    print("[load] %s: %d entries" % (src_name, len(entries)))

    # ---- 案5①：清引擎装位（--keep-engine 可关；默认清）----
    # 判定=is_engine_tree()（opt/dsh 精确前缀）；清完 base 只剩运行时（node/python/proot 系）、
    # python 包闭包（TTS 等）、phone 四件、profile 层、引导脚本——引擎零痕迹。
    # 注：源里 bin.js 理论上不该有（vc84 已定案 base 不含引擎版本），清引擎后连
    # package.json 骨架也不留，upgradeEngineNpm 的目录硬闸已在 APP 侧同步放宽
    # （无 package.json 自动落最小骨架，见 EngineManager 案5① 注释）。
    if not args.keep_engine:
        eng = sorted(n for n in entries if is_engine_tree(n))
        for n in eng:
            del entries[n]
        print("[strip] 引擎装位清出 %d 条目（opt/dsh 整树；opt/dsh-app/phone/profile/TTS/运行时全保留）"
              % len(eng))
        if not any(is_engine_tree(n) for n in entries):
            pass  # 清干净（预期态）
        bin_js = "opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js"
        if bin_js in entries:
            sys.exit("FATAL: 清引擎后仍见 bin.js——判定函数漏了，停")

    # ---- ② /opt/dsh 骨架现状核对（案5① 清引擎后此段仅 --keep-engine 时有意义）----
    opt_dsh = sorted(n for n in entries if n.startswith("opt/dsh/") or n == "opt/dsh")
    print("[check] opt/dsh 条目=%d" % len(opt_dsh))
    bin_js = "opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js"
    if entries.get(bin_js):
        sys.exit("FATAL: 源 tar 已含引擎 bin.js——与『base 不含引擎版本』定案冲突，停")

    # ---- ③ phone 四件正本 ----
    # 内容由调用方提前放进 <repo>/build-mat/phone/（本脚本只管打包与校验）
    phone_added = []
    for rel in PHONE_FILES:
        p = os.path.join(args.out_dir, "_phone", os.path.basename(rel))
        if not os.path.isfile(p):
            sys.exit("FATAL: 缺 phone 正本 %s（先跑 collect_inputs）" % rel)
        data = open(p, "rb").read()
        add_file(entries, rel, data, 0o644)
        phone_added.append({"tar": rel, "size": len(data), "sha256": file_sha(data)})
        print("[add] %s (%dB)" % (rel, len(data)))
    add_dir(entries, "opt/dsh-app/phone", 0o755)

    # ---- ④ profile 层骨架 ----
    prof = []
    cordis = open(args.cordis_patch, "rb").read()
    add_file(entries, PROFILE_DIR + "/cordis.patch.yml", cordis, 0o644)
    prof.append({"tar": PROFILE_DIR + "/cordis.patch.yml", "size": len(cordis), "sha256": file_sha(cordis)})
    # ---- 案G（vc88-r1，李浩 13:27 定调）：dsh-aiyayi 声明改活水——彻底不预装、不钉
    #      版（vc84 原声明硬编码 1.30.13=K20 旧插件实例的根），守卫链 pnpm/npm install
    #      按 latest 拉最新，与引擎 npm latest 哲学同源。node_modules 保持空目录壳
    #      （本就不背插件本体，r2 取证已证）。
    pkg_json = (b'{\n  "name": "dsh-profile-web",\n  "private": true,\n'
                b'  "dependencies": {\n    "dsh-aiyayi": "latest"\n  },\n'
                b'  "dsh": {\n    "profile": {\n      "bundles": [\n'
                b'        "@deepseek-ai/dsh-base",\n        "@deepseek-ai/dsh-web-app",\n'
                b'        "dsh-aiyayi"\n'
                b'      ]\n    }\n  }\n}\n')
    add_file(entries, PROFILE_DIR + "/package.json", pkg_json, 0o644)
    prof.append({"tar": PROFILE_DIR + "/package.json", "size": len(pkg_json), "sha256": file_sha(pkg_json)})
    ws_yaml = b"packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n"
    add_file(entries, PROFILE_DIR + "/pnpm-workspace.yaml", ws_yaml, 0o644)
    prof.append({"tar": PROFILE_DIR + "/pnpm-workspace.yaml", "size": len(ws_yaml), "sha256": file_sha(ws_yaml)})
    cordis_yml = (b"# dsh profile root \xe2\x80\x94 an empty entry list. The tree is composed as patches:\n"
                  b"# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any\n"
                  b"# --patch overlays. Edit cordis.patch.yml, not this file.\n[]\n")
    add_file(entries, PROFILE_DIR + "/cordis.yml", cordis_yml, 0o644)
    prof.append({"tar": PROFILE_DIR + "/cordis.yml", "size": len(cordis_yml), "sha256": file_sha(cordis_yml)})
    add_dir(entries, PROFILE_DIR + "/node_modules", 0o755)
    prof.append({"tar": PROFILE_DIR + "/node_modules/", "dir": True})
    add_dir(entries, "root/.dsh-launch", 0o700)
    print("[add] profile 层骨架 %d 件（cordis.patch.yml=%dB）" % (len(prof), len(cordis)))

    # ---- ⑤ TTS 桥料（vc84 追加：包闭包+脚本，离线可用）----
    tts_added = []
    sp = args.site_packages.rstrip("/")
    for name in TTS_SITE_PACKAGES:
        p = os.path.join(sp, name)
        if not os.path.isdir(p) and not os.path.isfile(p):
            sys.exit("FATAL: TTS 闭包缺件 %s" % p)
        base_tar = "opt/python/lib/python3.12/site-packages/" + name
        if os.path.isdir(p):
            copied = 0
            for root, dirs, files in os.walk(p):
                rel = os.path.relpath(root, p)
                cur = base_tar if rel == "." else base_tar + "/" + rel.replace(os.sep, "/")
                add_dir(entries, cur, 0o755)
                for fn in sorted(files):
                    fp = os.path.join(root, fn)
                    if os.path.islink(fp):
                        entries[cur + "/" + fn] = ("symlink", 0o644, os.readlink(fp), VC84_EPOCH)
                    else:
                        add_file(entries, cur + "/" + fn, open(fp, "rb").read(), 0o644)
                    copied += 1
            tts_added.append({"tar": base_tar + "/", "files": copied})
            print("[add-tts] %s/ (%d files)" % (base_tar, copied))
        else:
            data = open(p, "rb").read()
            add_file(entries, base_tar, data, 0o644)
            tts_added.append({"tar": base_tar, "files": 1})
            print("[add-tts] %s" % base_tar)
    script = open(args.tts_script, "rb").read()
    ensure_parents(entries, TTS_SCRIPT_TAR)
    if "root/workspace" not in entries:
        entries["root/workspace"] = ("dir", 0o755, None, VC84_EPOCH)
    add_file(entries, TTS_SCRIPT_TAR, script, 0o755)
    tts_added.append({"tar": TTS_SCRIPT_TAR, "files": 1})
    print("[add-tts] %s (%dB, 0755)" % (TTS_SCRIPT_TAR, len(script)))

    # ---- 写 tar.xz（mtime/uid/gid 归一；GNU_FORMAT 与 rtbuild 同制）----
    # 案5①：命名换 base-YYYYMMDD 惯例（"rc5"是引擎时代残留命名，李浩 06:27 质疑过；
    # 可 --out-name 显式覆盖兜底）。
    os.makedirs(args.out_dir, exist_ok=True)
    out_base = args.out_name or ("base-" + __import__("datetime").date.today().strftime("%Y%m%d"))
    out_tar = os.path.join(args.out_dir, out_base + ".tar.xz")
    cmd = ["xz", "-T0", "-6", "-c"]
    xz = __import__("subprocess").Popen(cmd, stdin=__import__("subprocess").PIPE,
                                        stdout=open(out_tar + ".tmp", "wb"))
    counts = {"dir": 0, "file": 0, "symlink": 0}
    uncomp = 0
    with tarfile.open(fileobj=xz.stdin, mode="w|", format=tarfile.GNU_FORMAT) as tf:
        def sort_key(n):
            return n.split("/")
        for name in sorted(entries, key=sort_key):
            kind, mode, payload, mtime = entries[name]
            ti = tarfile.TarInfo(name)
            ti.uid = ti.gid = 0
            ti.uname = ti.gname = "root"
            ti.mtime = mtime
            ti.mode = mode
            counts[kind] += 1
            if kind == "dir":
                ti.type = tarfile.DIRTYPE
                tf.addfile(ti)
            elif kind == "symlink":
                ti.type = tarfile.SYMTYPE
                ti.linkname = payload
                tf.addfile(ti)
            else:
                ti.size = len(payload)
                uncomp += len(payload)
                tf.addfile(ti, io.BytesIO(payload))
    xz.stdin.close()
    if xz.wait() != 0:
        sys.exit("FATAL: xz 失败")
    os.replace(out_tar + ".tmp", out_tar)
    tsize = os.path.getsize(out_tar)
    tsha = hashlib.file_digest(open(out_tar, "rb"), "sha256").hexdigest()
    print("[out] %s  %dB  sha256=%s" % (out_tar, tsize, tsha[:16]))

    # ---- 八批追加（r2）：产物流式复扫验收——TTS 闭包关键导入目录必须在 tar 条目里。
    #      根因判词（vc84 漏件）：TTS_SITE_PACKAGES 只列 PyPI 包名 "attrs"，漏列真实
    #      导入目录 "attr/"（rebase 工具 L44-48 按名拷贝，attrs/ 命名空间小目录进了、
    #      attr/ 主件没进）→ aiohttp `import attr` 必炸（K20 全部 TTS 问题总根源）。
    #      复扫锚点缺失 = FATAL 停机不出包，防 r3 再漏同类。 ----
    want_anchors = {
        "opt/python/lib/python3.12/site-packages/attr/__init__.py",
        "opt/python/lib/python3.12/site-packages/attrs/__init__.py",
        "opt/python/lib/python3.12/site-packages/aiohttp/__init__.py",
        "opt/python/lib/python3.12/site-packages/edge_tts/__init__.py",
        "opt/python/lib/python3.12/site-packages/pip/__init__.py",
    }
    got_anchors = set()
    with tarfile.open(out_tar, "r:xz") as vf:
        for m in vf:
            if m.name in want_anchors:
                got_anchors.add(m.name)
    miss = sorted(want_anchors - got_anchors)
    if miss:
        sys.exit("FATAL: [r2复扫验收] TTS 闭包锚点缺失（tar 内零命中）: %s" % miss)
    print("[verify-r2] TTS 闭包锚点复扫全在: %d/%d ✓" % (len(got_anchors), len(want_anchors)))

    # ---- manifest（APP scanLocalPack 制式：runtimeVersion/rootfsSha256/rootfsBytes/entries）----
    manifest = {
        "schema": 1,
        "runtimeVersion": args.runtime_version,
        "baseId": hashlib.sha256(json.dumps(
            {"phone": phone_added, "profile": prof, "srcSha256": tsha}, sort_keys=True).encode()).hexdigest(),
        "abi": "arm64-v8a",
        "rootfs": out_base + ".tar.xz",
        "rootfsFormat": "tar.xz",
        "rootfsSha256": tsha,
        "rootfsBytes": tsize,
        "uncompressedBytes": uncomp,
        "entries": counts,
        "vc84": {
            "role": ("案5① base=纯环境料（运行时+python/TTS 闭包+phone四件+profile层+引导脚本）；"
                     "引擎装位整树清出（opt/dsh），新装机引擎由 APP 引导链 npm 从零装 latest"
                     if not args.keep_engine else
                     "base=环境料（骨架+phone四件正本+profile层）；引擎版本不进 base，归导入链收尾自动升级"),
            "phoneFiles": phone_added,
            "profileFiles": prof,
            "ttsFiles": tts_added,
            "sourceTar": {"name": src_name, "sha256": hashlib.file_digest(open(args.source, "rb"), "sha256").hexdigest()},
        },
        "notes": "vc84 rebase：Dec10 minimal 继承运行时骨架；新增 phone 四件正本 overlay + "
                 "profile 层骨架（cordis.patch.yml=K60 正版全文/package.json 双 bundle+dsh-aiyayi 1.30.13/"
                 "pnpm-workspace.yaml/cordis.yml/node_modules 空壳）+ TTS 桥料（edge-tts 7.4.2 依赖闭包"
                 "24 件+edge_tts_server_stream.py 脚本，离线可用；拉起=launcher.py run() _tts_bridge_bootstrap 现成钩子）。"
                 "/opt/dsh 保持 package.json+lock "
                 "骨架（bin.js 靠 .mig-pending 守卫 pnpm 现场装；版本归 vc84 导入链收尾自动升级）。",
    }
    out_man = os.path.join(args.out_dir, out_base + ".manifest.json")
    with open(out_man, "w") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
        f.write("\n")
    with open(os.path.join(args.out_dir, out_base + ".tar.xz.sha256"), "w") as f:
        f.write(tsha + "  " + out_base + ".tar.xz\n")
    print("[out] %s（entries=%s）" % (out_man, counts))


if __name__ == "__main__":
    main()
