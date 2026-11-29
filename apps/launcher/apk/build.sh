#!/bin/bash
# =============================================================================
# 娅伊面板 APK 编译一条龙（v0.1 WebView 壳 / v0.2 壳+ADB 模块通用）
# =============================================================================
# 签名密钥：tools/aiyayi-debug.keystore，storepass/keypass = aiyayi2026，alias = aiyayi
# （自签 debug 密钥，仅本工程使用；绝不与 DSH-Go 任何密钥混淆）
#
# 工具链（2026-11-28 走通的路径）：
#   java17/javac/keytool = 环境预装（Ubuntu 24.04 proot）
#   aapt/aapt2 = 预装；apksigner/zipalign/dx = apt 安装
#   （apksigner 31.0.2-1ubuntu1 / zipalign 10.0.0+r36 / dalvik-exchange 10.0.0+r36-4，
#     dx 在 /usr/lib/android-sdk/build-tools/debian/dx）
#   android.jar(api-33) = tools/android.jar，
#     来源 Sable/android-platforms，ghfast.top 镜像（ghproxy.net 慢，aliyun maven 无此包）
#
# v0.2 扩展口：lib/*.jar（AAR 解包出的 classes.jar 与依赖 jar）自动进 classpath；
#   jniLibs/<abi>/*.so 自动打进 APK 的 lib/ 路径。
# =============================================================================
set -e
set -o pipefail   # 管道里 dx/javac 失败必须立刻炸，不许被 grep 吞掉带病出货

PROJ=/root/workspace/aiyayi-launcher-apk
TOOL_DX=/usr/lib/android-sdk/build-tools/debian/dx
BUILD=$PROJ/build
# 版本自动取 manifest 的 versionName（可被环境变量 VERSION 覆盖）
VERSION=${VERSION:-$(grep -o 'android:versionName="[^"]*"' "$PROJ/AndroidManifest.xml" | head -1 | sed 's/.*="\([^"]*\)"/\1/')}

rm -rf "$BUILD"
mkdir -p "$BUILD/classes" "$BUILD/gen"

# ---- 0. multi-dex 判定：lib 存在即开（v0.2 带 bcprov 全量，方法数必超 64K）----
MULTIDEX_ARGS=""
if ls "$PROJ"/lib/*.jar >/dev/null 2>&1; then
  MULTIDEX_ARGS="--multi-dex"
fi

# ---- 1. 编译 java（classpath = android.jar + lib/*.jar 冒号拼接，多段 -classpath 会互相覆盖）----
LIBCP=""
for j in "$PROJ"/lib/*.jar; do
  [ -e "$j" ] || continue
  LIBCP="$LIBCP:$j"
done
javac -source 1.8 -target 1.8 -nowarn \
  -bootclasspath "$PROJ/tools/android.jar" \
  ${LIBCP:+-classpath "${LIBCP#:}"} \
  -d "$BUILD/classes" \
  $(find "$PROJ/src" -name '*.java') 2>&1
echo "[ok] javac"

# ---- 2. dex（输入=自研 classes + 全部 lib/*.jar——漏掉 lib 会 NoClassDefFoundError）----
DX_INPUTS="$BUILD/classes"
for j in "$PROJ"/lib/*.jar; do
  [ -e "$j" ] || continue
  DX_INPUTS="$DX_INPUTS $j"
done
"$TOOL_DX" --dex --min-sdk-version 26 $MULTIDEX_ARGS --output="$BUILD" $DX_INPUTS 2>&1 | grep -vE '^$|warning' || true
ls "$BUILD"/classes*.dex >/dev/null 2>&1 && echo "[ok] dx ($(ls "$BUILD"/classes*.dex | wc -l) dex, $(du -ck "$BUILD"/classes*.dex | tail -1 | cut -f1)KB)"

# ---- 2.5 vc40：workspace vs assets launcher.py 快照一致性比对（防"修复没进包"再犯——
#      vc39 的 urllib 修复就因 APK 内 assets 是旧快照而漏装）----
WS_PY=/root/workspace/aiyayi-launcher/launcher.py
AS_PY=$PROJ/assets/rootfs/launcher.py
if [ -f "$WS_PY" ] && [ -f "$AS_PY" ]; then
  WS_MD=$(md5sum "$WS_PY" | cut -d" " -f1)
  AS_MD=$(md5sum "$AS_PY" | cut -d" " -f1)
  if [ "$WS_MD" != "$AS_MD" ]; then
    echo "[FATAL] launcher.py 快照漂移：workspace=$WS_MD assets=$AS_MD——先 cp -p 同步再打包（vc39 教训）" >&2
    exit 1
  fi
  echo "[ok] launcher.py 快照一致 ($WS_MD)"
fi

# ---- 3. 资源+manifest+assets 打包（v0.5.0：-A assets 带上 rootfs/launcher.py 等自举物料）----
aapt package -f -m -M "$PROJ/AndroidManifest.xml" -S "$PROJ/res" \
  -A "$PROJ/assets" \
  -I "$PROJ/tools/android-34.jar" -I "$PROJ/tools/android.jar" -F "$BUILD/unsigned.apk" -J "$BUILD/gen" 2>&1
echo "[ok] aapt package (assets: $(find "$PROJ/assets" -type f | wc -l) files)"

# ---- 4. 放入 classes.dex（多 dex 全部塞入）----
for dexfile in "$BUILD"/classes*.dex; do
  (cd "$BUILD" && aapt add unsigned.apk "$(basename "$dexfile")")
done
echo "[ok] dex in apk"

# ---- 5. jniLibs（v0.2 用）：staging 成 lib/<abi>/ 布局再打入 ----
if ls "$PROJ"/jniLibs/*/*.so >/dev/null 2>&1; then
  mkdir -p "$BUILD/jni/lib"
  (cd "$PROJ/jniLibs" && find . -name '*.so' | while read -r so; do
     mkdir -p "$BUILD/jni/lib/$(dirname "$so")"
     cp "$so" "$BUILD/jni/lib/$so"
   done)
  (cd "$BUILD/jni" && find lib -name '*.so' | while read -r so; do
     aapt add "$BUILD/unsigned.apk" "$so"
   done)
  echo "[ok] jniLibs in apk ($(find "$BUILD/jni/lib" -name '*.so' | wc -l) files)"
fi

# ---- 6. zipalign ----
zipalign -f 4 "$BUILD/unsigned.apk" "$BUILD/aligned.apk"
echo "[ok] zipalign"

# ---- 7. 签名 ----
apksigner sign --ks "$PROJ/tools/aiyayi-debug.keystore" \
  --ks-key-alias aiyayi --ks-pass pass:aiyayi2026 --key-pass pass:aiyayi2026 \
  --out "$BUILD/$VERSION.apk" "$BUILD/aligned.apk" 2>&1
echo "[ok] sign -> $BUILD/$VERSION.apk"

# ---- 8. 自验 ----
apksigner verify "$BUILD/$VERSION.apk" && echo "[ok] apksigner verify"
aapt dump badging "$BUILD/$VERSION.apk" | grep -E "^package|application-label|application-icon" | head -5
echo "[done] $BUILD/$VERSION.apk ($(stat -c%s "$BUILD/$VERSION.apk") bytes)"
