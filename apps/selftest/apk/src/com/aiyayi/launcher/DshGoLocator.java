package com.aiyayi.launcher;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;

import org.json.JSONObject;

import java.io.InputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * DSH-Go 定位器（v0.5.0 A 批）：探测本机是否装有 DSH-Go，并取回直取过渡路线需要的三样东西：
 *   ① sourceDir —— 对方 base.apk（公开构建物，other 可读；本批只读它，DSH-Go 数据目录零接触）；
 *   ② nativeLibraryDir —— 对方 jniLibs 解出的 proot 四件套目录（libproot/libproot-loader/libtalloc/libandroid-shmem）；
 *   ③ 对方 assets/runtime/manifest.json —— rootfs asset 文件名 + rootfsSha256 锚点（不写死文件名，读 manifest 适配）。
 *
 * 包可见性：Android 11+ 查询对方包名需 manifest <queries> 声明（v0.5.0 已加）。
 * 查询不到（未装/不可见）时本类返回 installed=false，UI 提示走 ADB 卡通道兜底。
 */
public final class DshGoLocator {

    public static final String PACKAGE = "io.github.ccch1mneyyy.dsh_app";
    static final String MANIFEST_ASSET = "assets/runtime/manifest.json";

    /** 探测结果（全部字段只读直出，无逻辑）。 */
    public static final class Info {
        public boolean installed;
        public String sourceDir;        // 对方 base.apk 绝对路径
        public String nativeLibDir;     // 对方 jniLibs 目录（proot 四件套所在）
        public String versionName;      // 对方版本（显示用）
        public String manifestJson;     // 对方 assets/runtime/manifest.json 原文（null=读不到）
        public String rootfsAssetName;  // manifest.rootfs（如 rootfs-arm64-v8a.tar.xz）
        public String rootfsSha256;     // manifest.rootfsSha256（xz 流锚点）
        public long rootfsBytes;        // manifest.rootfsBytes（压缩流字节数）
        public String runtimeVersion;   // manifest.runtimeVersion（rootfs.version 标记内容）
        public String error;            // 探测失败原因（installed=false 时给 UI）
    }

    private DshGoLocator() {}

    /** 主入口：探测 DSH-Go 并尽力读对方 manifest（manifest 读失败不挡「已安装」判定）。 */
    public static Info probe(Context ctx) {
        Info info = new Info();
        PackageManager pm = ctx.getPackageManager();
        ApplicationInfo ai;
        try {
            ai = pm.getApplicationInfo(PACKAGE, 0);
        } catch (Exception e) {
            info.installed = false;
            info.error = "未检测到 DSH-Go（" + PACKAGE + " 查询不到：未安装或包可见性受限）";
            return info;
        }
        info.installed = true;
        info.sourceDir = ai.sourceDir;
        info.nativeLibDir = ai.nativeLibraryDir;
        try {
            info.versionName = pm.getPackageInfo(PACKAGE, 0).versionName;
        } catch (Exception ignore) {}
        readManifest(info);
        return info;
    }

    /** 从对方 base.apk 读 assets/runtime/manifest.json（ZipFile 只读；失败置 error 不抛）。 */
    private static void readManifest(Info info) {
        ZipFile zip = null;
        try {
            zip = new ZipFile(info.sourceDir);
            ZipEntry e = zip.getEntry(MANIFEST_ASSET);
            if (e == null) { info.error = "对方 APK 内无 " + MANIFEST_ASSET + "（版本可能过旧）"; return; }
            InputStream in = zip.getInputStream(e);
            StringBuilder sb = new StringBuilder();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) sb.append(new String(buf, 0, n, "UTF-8"));
            in.close();
            info.manifestJson = sb.toString();
            JSONObject m = new JSONObject(info.manifestJson);
            info.rootfsAssetName = m.optString("rootfs", null);
            info.rootfsSha256 = m.optString("rootfsSha256", null);
            info.rootfsBytes = m.optLong("rootfsBytes", 0);
            info.runtimeVersion = m.optString("runtimeVersion", null);
            if (info.rootfsAssetName == null || info.rootfsSha256 == null) {
                info.error = "对方 manifest.json 缺 rootfs/rootfsSha256 键";
            }
        } catch (Exception e) {
            info.error = "读对方 manifest 失败：" + e.getClass().getSimpleName();
        } finally {
            if (zip != null) try { zip.close(); } catch (Exception ignore) {}
        }
    }
}
