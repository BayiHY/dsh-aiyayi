#!/bin/bash
# =============================================================================
# 娅伊自测 v0.2 双出口构建（完整副本线）
#   APK_VARIANT=selftest  → com.aiyayi.yayiselftest（娅伊自测，预发，默认出口）
#   APK_VARIANT=panel     → com.aiyayi.launcher（娅伊面板，生产发版专用，本轮不跑）
#
# 工具链（apt 补装 + 本地料）：
#   javac21/aapt/apksigner/zipalign/dx = apt
#   android-all-14.jar = robolectric API34 编译表（build-mat/，NotificationChannel 等 API26+ 符号原生可编）
#   framework-res.apk = 装机拉取（res 编译参照）
#   lib/*.jar：xz-1.9 / commons-compress（apt）+ bcprov/bcpkix/bcutil-181（apk-surgery 本地件）
#              + libadb-android/spake2-android/conscrypt-android/androidx-annotation（vc12 ADB 真件，jitpack/maven/aliyun，仓库 lib/）
#   ADB 功能=vc12 真件（v0.2 桩 f8f94ef 已回滚 git de339f1 真版 AdbManager）
# =============================================================================
set -e
set -o pipefail

# vc129/vc133 批（2026-12-25）：.bak 备份件与 __pycache__ 不进包——aapt -A 全目录打包
# 会把同目录 .bak-* 一并带进 assets（0.6.92/0.4.99 两版实锤各 1 件），用 aapt 自带
# 排除模式挡掉；文件本身不动，不删不改。
export ANDROID_AAPT_IGNORE="_*:launcher.py.bak-*:BootstrapHeal.java.bak-*"

PROJ="$(CDPATH= cd "$(dirname "$0")" && pwd)"
BUILD="$PROJ/build"
MAT="$(dirname "$PROJ")/build-mat"
[ -f "$MAT/android-all-14.jar" ] || MAT="/sdcard/1/dsh/tools/build-mat"
AJ="$MAT/android-all-14.jar"
FR="$MAT/framework-res.apk"   # 备用：android-all 判坏时的资源表（现用 android-all 当 -I）
VARIANT="${APK_VARIANT:-selftest}"

# vc42：dx 探测延迟到回退分支（对齐 launcher vc41 版——D8 路线不需要 dx；本 proot
# 无 android-sdk build-tools，有 r8 jar 就走 D8，硬检挪到 USE_D8=0 的分支里才拦）。
TOOL_DX="$(command -v dx || true)"
[ -z "$TOOL_DX" ] && TOOL_DX="/usr/lib/android-sdk/build-tools/debian/dx"
[ -f "$AJ" ] || { echo "[FATAL] 找不到 $AJ（android-all-14 编译表）" >&2; exit 1; }

# p4 修 NoSuchMethodError:metafactory：libadb 的 AbsAdbConnectionManager/AdbConnection 含
# Java8 lambda（invokedynamic），dx 不做 desugar → 运行时找不到 LambdaMetafactory 崩溃。
# D8 默认把 lambda desugar 成匿名类。有 r8 jar 就走 D8，否则回退 dx（旧版能编但 libadb 崩）。
R8JAR="$MAT/r8-8.5.35.jar"
USE_D8=0
if [ -f "$R8JAR" ]; then
  USE_D8=1
  echo "[i] D8 desugaring ON ($R8JAR) —— lambda→匿名类，修 metafactory 崩溃"
else
  echo "[WARN] 无 $R8JAR，回退 dx（libadb lambda 不 desugar，调 libadb 会 NoSuchMethodError）"
fi

# selftest-v0.4.47：签名凭证正位=/sdcard/1/dsh/secrets/aiyayi-selftest.keystore
# （1FDCBADF 系，12-07 报告三方对尺=tools 副本同字节；口令链=SELFTEST_KS_PASS
# 环境变量 → local.properties（构建机侧，绝不进 APK assets/源码/git），缺省停报——
# vc61 教训（launcher 线）=自动生成 key 装机必炸"签名不同"。）
KS="${SELFTEST_KS:-/sdcard/1/dsh/secrets/aiyayi-selftest.keystore}"
KS_ALIAS="${SELFTEST_KS_ALIAS:-yiyiselftest}"
KS_PASS="${SELFTEST_KS_PASS:-}"
if [ -z "$KS_PASS" ] && [ -f "$PROJ/local.properties" ]; then
  KS_PASS=$(grep -oP '^ks\.password=\K.*' "$PROJ/local.properties" | head -1)
fi
if [ -z "$KS_PASS" ]; then
  echo "[FATAL] 签名口令不可得：设 SELFTEST_KS_PASS 环境变量，或写 $PROJ/local.properties（ks.password=…，构建机侧文件，勿入 git）" >&2
  exit 1
fi
if [ ! -f "$KS" ]; then
  echo "[FATAL] 签名钥不存在：$KS（v0.4.47 起默认指 /sdcard/1/dsh/secrets/ 正位；缺钥停报，绝不自动生成——自动生成的 key 装机必炸'签名不同'，vc61 教训）" >&2
  exit 1
fi

# ---- 变体校验（manifest 已参数化为 selftest 值；panel 出口=发布时手工改回，此处只校验）----
PKG=$(grep -o 'android:package="[^"]*"\|package="[^"]*"' "$PROJ/AndroidManifest.xml" | head -1 | sed 's/.*="\([^"]*\)"/\1/')
if [ "$VARIANT" = "selftest" ] && [ "$PKG" != "com.aiyayi.yayiselftest" ]; then
  echo "[FATAL] VARIANT=selftest 但 manifest package=$PKG——变体不一致，停" >&2; exit 1
fi

rm -rf "$BUILD"
mkdir -p "$BUILD/classes" "$BUILD/gen" "$BUILD/lib-staging"

# ---- 系统 jar 目录探测（2026-12-21 voice-ph2：本 proot /usr/share/java 不存在，
#       buildtoolchain 正本包里有备料；环境脚本已挂 BTC_HOME 时优先用缓存）----
SYSJAR="/usr/share/java"
[ -f "$SYSJAR/xz-1.9.jar" ] || {
  for _c in "${BTC_HOME:-}/usr/share/java" "/sdcard/1/dsh/tools/buildtoolchain/package/usr/share/java"; do
    [ -n "$_c" ] && [ -f "$_c/xz-1.9.jar" ] && { SYSJAR="$_c"; break; }
  done
}
echo "[i] 系统 jar 目录: $SYSJAR"

# ---- lib 依赖集齐（apt 三件 + bc 三件；vc42：bc 走 apt /usr/share/java 实位——
#      /root/.dsh/apk-surgery 是旧世界路径，本 proot 无此目录；对齐 launcher vc41 版）----
for j in "$SYSJAR/xz-1.9.jar" "$SYSJAR/commons-compress-1.25.0.jar" \
         "$SYSJAR/bcprov.jar" "$SYSJAR/bcpkix.jar" "$SYSJAR/bcutil.jar" \
         "$PROJ/lib/libadb-android-3.1.1.jar" "$PROJ/lib/spake2-android-2.2.1.jar" \
         "$PROJ/lib/conscrypt-android-2.5.2.jar" "$PROJ/lib/androidx-annotation-1.9.1.jar"; do
  [ -f "$j" ] || { echo "[FATAL] 缺依赖 jar：$j" >&2; exit 1; }
  LIBCP="$LIBCP:$j"
done
LIBCP="${LIBCP#:}"

# r5 fix（root cause=NoClassDefFoundError third-party jars missing from dex）：
# dx 多输入合流（jar 空格分隔）；xz-1.9 带 META-INF/versions/9/module-info.class dx 不认，
# 重打包剔除后进 dex。bc 三件用 apk-surgery jdk15to18 变体本就无 module-info。
XZ_DEX_JAR="$BUILD/lib-staging/xz-1.9-nomodule.jar"
SYSJAR="$SYSJAR" python3 - "$XZ_DEX_JAR" <<'PYXZ'
import zipfile, sys
import os
src = zipfile.ZipFile(os.path.join(os.environ["SYSJAR"], "xz-1.9.jar"))
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as out:
    for n in src.namelist():
        if n.startswith("META-INF/versions/"):
            continue
        out.writestr(n, src.read(n))
PYXZ
DX_LIBS="$XZ_DEX_JAR $SYSJAR/commons-compress-1.25.0.jar $SYSJAR/bcprov.jar $SYSJAR/bcpkix.jar $SYSJAR/bcutil.jar $PROJ/lib/libadb-android-3.1.1.jar $PROJ/lib/spake2-android-2.2.1.jar $PROJ/lib/conscrypt-android-2.5.2.jar $PROJ/lib/androidx-annotation-1.9.1.jar"

# ---- 0.5 变体一致性校验（防包名改写复发：manifest package vs 源码 package 声明）----
# v0.2.0-alpha 首装秒崩根因=manifest package 改了但 33 个 .java 的 package 声明还是
# com.aiyayi.launcher → dex 类在旧包名下、manifest 相对名解析到新包名 → ClassNotFoundException。
# 对策=编译前把 src 改写进 build 临时目录（package 声明+目录结构同步搬），不改仓库源文件。
MANIFEST_PKG=$(grep -o 'package="[^"]*"' "$PROJ/AndroidManifest.xml" | head -1 | sed 's/.*="\([^"]*\)"/\1/')
SRC_PKG=$(head -1 "$PROJ/src/com/aiyayi/launcher/MainActivity.java" 2>/dev/null | grep -o 'package [a-z.]*;' | sed 's/package //;s/;//')
echo "[i] manifest package=$MANIFEST_PKG / 源码 package=$SRC_PKG"
SRC_PREFIX="com/aiyayi/launcher"
NEW_PKG_DIR=$(echo "$MANIFEST_PKG" | tr '.' '/')
rm -rf "$BUILD/src-rewritten"
mkdir -p "$BUILD/src-rewritten"
cp -a "$PROJ/src/." "$BUILD/src-rewritten/"
if [ "$MANIFEST_PKG" != "$SRC_PKG" ]; then
  echo "[i] 包名改写：$SRC_PKG → $MANIFEST_PKG（build 临时目录，仓库源不动）"
  find "$BUILD/src-rewritten" -name '*.java' | while read -r f; do
    sed -i "s/^package ${SRC_PKG};/package ${MANIFEST_PKG};/" "$f"
  done
  # 资源引用 R.java 由 aapt 按 manifest 包名生成，源码里显式 import R 的行若有旧包名也要改写
  find "$BUILD/src-rewritten" -name '*.java' | while read -r f; do
    sed -i "s/import ${SRC_PKG}\.R;/import ${MANIFEST_PKG}.R;/" "$f"
  done
  # 显式 import 旧包自家类（同包免 import 之外残留的，如 EngineManager→PanelWatchdog）一并改写
  find "$BUILD/src-rewritten" -name '*.java' | while read -r f; do
    sed -i "s/^import ${SRC_PKG}\./import ${MANIFEST_PKG}./" "$f"
  done
  # 目录结构同步搬（package 声明必须与目录一致）
  mkdir -p "$BUILD/src-final/$(dirname "$NEW_PKG_DIR")"
  mv "$BUILD/src-rewritten/$SRC_PREFIX" "$BUILD/src-final/$NEW_PKG_DIR"
else
  mkdir -p "$BUILD/src-final"
  mv "$BUILD/src-rewritten" "$BUILD/src-final/src"
fi
# 一致性断言：改写后 package 声明必须全部等于 manifest 包名（set -e 安全写法）
BAD=""
set +e
BAD=$(find "$BUILD/src-final" -name "*.java" -exec grep -h "^package " {} + 2>/dev/null | sort -u | grep -v "package ${MANIFEST_PKG};" | grep -v '^$' | head -3)
GREP_RC=$?
set -e
if [ -n "$BAD" ]; then echo "[FATAL] 仍有 package 声明与 manifest 不一致：" >&2; echo "$BAD" >&2; exit 1; fi
echo "[ok] 包名一致性校验通过"

# ---- 1. R.java（aapt 生成，包名从 manifest 读）----
aapt package -f -m -M "$PROJ/AndroidManifest.xml" -S "$PROJ/res" \
  -I "$AJ" -J "$BUILD/gen" 2>&1 | grep -v '^$' || true
RJAVA=$(find "$BUILD/gen" -name 'R.java')
[ -n "$RJAVA" ] && echo "[ok] R.java generated"

# ---- 2. javac（bootclasspath=android-all-14；classpath=lib + gen R）----
find "$BUILD/src-final" -name '*.java' > "$BUILD/sources.txt"
[ -n "$RJAVA" ] && echo "$RJAVA" >> "$BUILD/sources.txt"
javac -source 1.8 -target 1.8 -nowarn -encoding UTF-8 \
  -classpath "$LIBCP:$AJ" \
  -d "$BUILD/classes" \
  @"$BUILD/sources.txt" > "$BUILD/javac.log" 2>&1 || { grep -E 'error|错误' "$BUILD/javac.log" | head -40; exit 1; }
echo "[ok] javac ($(find "$BUILD/classes" -name '*.class' | wc -l) classes)"

# ---- 2.5 manifest 相对名组件解析自检（11 组件+1 action 必须在新包 dex 里）----
CLS_DIR="$BUILD/classes/$(echo "$MANIFEST_PKG" | tr '.' '/')"
for comp in MainActivity AdbKeepService 'BootJob$Receiver' OAuthWebActivity AccountActivity \
            AdbActivity MigrationActivity YiYiToolsActivity AiyayiA11yService ConfirmReceiver; do
  # 内部类（$Receiver）按外部类文件检查
  OUTER=$(echo "$comp" | sed 's/\$.*//')
  if [ ! -f "$CLS_DIR/${OUTER}.class" ]; then
    echo "[FATAL] manifest 组件 $comp 在新包类目录不存在：$CLS_DIR/${OUTER}.class" >&2; exit 1
  fi
done
ls "$CLS_DIR" | grep -q 'BootJob' && echo "[ok] BootJob 内部类已编译（$(ls "$CLS_DIR" | grep -c BootJob) 个 BootJob*）"
echo "[ok] 10 个 manifest 组件类在 $MANIFEST_PKG 包下全部存在（+action CONFIRM 已随 manifest 编译）"

# ---- 3. dx（多输入合流：自家 classes + 全部依赖 jar，防 NoClassDefFoundError）
#   --multi-dex 只收目录/归档输出 → 先出到 build/dexout/ 再搬回 BUILD 根
rm -rf "$BUILD/dexout"; mkdir -p "$BUILD/dexout"
if [ "$USE_D8" = "1" ]; then
  # D8：Java8 lambda 默认 desugar成匿名类；--min-api 26。--lib 给 android.jar 作 bootclasspath。
  # D8 不收目录输入（Unsupported source file type）——自家 classes 先打 jar。
  (cd "$BUILD/classes" && jar cf "$BUILD/classes.jar" .)
  java -cp "$R8JAR" com.android.tools.r8.D8 --min-api 26 --lib "$AJ" \
    --output "$BUILD/dexout" "$BUILD/classes.jar" $DX_LIBS \
    > "$BUILD/d8.log" 2>&1 || { tail -30 "$BUILD/d8.log"; exit 1; }
  echo "[ok] d8 desugared"
else
  [ -x "$TOOL_DX" ] || { echo "[FATAL] 无 r8 jar 且找不到 dx——两路都断，停" >&2; exit 1; }
  "$TOOL_DX" --dex --min-sdk-version 26 --multi-dex --output="$BUILD/dexout" \
    "$BUILD/classes" $DX_LIBS > "$BUILD/dx.log" 2>&1 || { tail -20 "$BUILD/dx.log"; exit 1; }
fi
mv "$BUILD/dexout"/classes*.dex "$BUILD/"
echo "[ok] dex ($(ls "$BUILD"/classes*.dex | wc -l) dex, $(du -ck "$BUILD"/classes*.dex | tail -1 | cut -f1)KB)"

# ---- 3.5 dex 三族类定义自检（r5 写死防复发：缺族=FATAL，第三方类没进 dex 运行即崩）----
for fam in "org/tukaani/xz" "org/apache/commons" "org/bouncycastle" "io/github/muntashirakon" "org/conscrypt"; do
  HEX=$(python3 -c "print('$fam'.encode().hex())")
  FOUND=""
  for d in "$BUILD"/classes*.dex; do
    if python3 -c "
import sys
data = open(sys.argv[1],'rb').read()
sys.exit(0 if bytes.fromhex('$HEX') in data else 1)" "$d" 2>/dev/null; then FOUND="$d"; break; fi
  done
  [ -n "$FOUND" ] || { echo "[FATAL] dex 里找不到 $fam 类定义（第三方 jar 没进 dex，运行必崩 NoClassDefFoundError）" >&2; exit 1; }
  echo "[ok] dex 含 $fam 类定义（$FOUND）"
done

# ---- 4. 资源+manifest 打包（assets 带 rootfs 引导件）----
# vc42：.bak 工作备份不进包（assets 旁的手工备份件；aapt ignore 追加 *.bak-* 模式，
# 默认 _* 只挡 __pycache__ 类；两壳同防——20261209 批实测 .bak 会被整目录 -A 收进包）。
export ANDROID_AAPT_IGNORE="_*:launcher.py.bak-*:BootstrapHeal.java.bak-*"
aapt package -f -M "$PROJ/AndroidManifest.xml" -S "$PROJ/res" -A "$PROJ/assets" \
  -I "$AJ" -F "$BUILD/unsigned.apk" 2>&1 | grep -v '^$' || true
echo "[ok] aapt package (assets: $(find "$PROJ/assets" -type f ! -name "*.bak-*" | wc -l) files)"

# ---- 4.5 native 库入包（vc12 ADB 真件：conscrypt/spake2 jni；aapt 按 argv 路径存条目，需同名 staging）----
STAGE="$BUILD/apkstage/lib/arm64-v8a"
mkdir -p "$STAGE"
cp "$PROJ"/jniLibs/arm64-v8a/*.so "$STAGE/"
for so in "$STAGE"/*.so; do
  (cd "$BUILD/apkstage" && aapt add "$BUILD/unsigned.apk" "lib/arm64-v8a/$(basename "$so")") >/dev/null
done
echo "[ok] jniLibs 入包 ($(ls "$STAGE"/*.so | wc -l) so, $(du -ck "$STAGE"/*.so | tail -1 | cut -f1)KB)"

# ---- 5. dex 入包（多 dex 全塞）----
for dexfile in "$BUILD"/classes*.dex; do
  (cd "$BUILD" && aapt add unsigned.apk "$(basename "$dexfile")") >/dev/null
done
echo "[ok] dex in apk ($(ls "$BUILD"/classes*.dex | wc -l))"

# ---- 6. zipalign ----
zipalign -f 4 "$BUILD/unsigned.apk" "$BUILD/aligned.apk"
echo "[ok] zipalign"

# ---- 7. 签名 ----
VERSION=$(grep -o 'android:versionName="[^"]*"' "$PROJ/AndroidManifest.xml" | head -1 | sed 's/.*="\([^"]*\)"/\1/')
OUT="$BUILD/${VARIANT}-$VERSION.apk"
apksigner sign --ks "$KS" --ks-key-alias "$KS_ALIAS" \
  --ks-pass "pass:$KS_PASS" --key-pass "pass:$KS_PASS" \
  --out "$OUT" "$BUILD/aligned.apk" 2>&1
echo "[ok] sign -> $OUT"

# ---- 8. 自验 ----
apksigner verify "$OUT" && echo "[ok] apksigner verify"
aapt dump badging "$OUT" | grep -E "^package|application-label" | head -3

# ---- 9. 发布位落位（双壳按 VARIANT 分目录；PUBLISH=0 只编译不拷）----
PUBLISH="${PUBLISH:-1}"
if [ "$PUBLISH" = "0" ]; then
  echo "[skip publish] PUBLISH=0"
else
  case "$VARIANT" in
    panel)    DEST="/sdcard/aiyayi/prod" ;;
    selftest) DEST="/sdcard/aiyayi/selftest" ;;
    *) echo "[FATAL] 未知 VARIANT=$VARIANT，不拷发布位" >&2; exit 1 ;;
  esac
  mkdir -p "$DEST"
  TGT="$DEST/$(basename "$OUT")"
  # 旧同名包轮换：glob 锚定 $TGT 全名，只匹配本系列 .old-*（绝不碰别家）；先清旧的，
  # 再把现役同名包改 .old-<日期> 留底，只留最新一份
  for f in "$TGT".old-*; do
    if [ -e "$f" ]; then rm -f "$f"; fi
  done
  if [ -f "$TGT" ]; then
    mv -f "$TGT" "$TGT.old-$(date +%Y%m%d)"
  fi
  cp -f "$OUT" "$TGT"
  [ -f "$OUT.idsig" ] && cp -f "$OUT.idsig" "$TGT.idsig"
  echo "[publish] $TGT ($(md5sum "$TGT" | cut -d" " -f1))"
fi

echo "[done] $OUT ($(stat -c%s "$OUT") bytes)"
