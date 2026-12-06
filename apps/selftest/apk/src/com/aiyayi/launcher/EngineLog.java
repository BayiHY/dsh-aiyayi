package com.aiyayi.launcher;

import android.content.Context;
import android.os.Environment;
import java.io.File;
import java.io.FileOutputStream;

/**
 * 自举黑匣子（v0.5.0/v0.5.1）：抽取/拉起/探活全程留痕。
 * v0.5.1 修（诊断报告 §1.5）：0.5.0 全新安装后存储授权被清 → Download 落点永远失败，
 * 原实现把它静默吞掉、filesDir 那份又是私有目录读不到=日志不可达。反序：filesDir 为主
 * 落点（必成），Download 尽力；Download 写失败本身记一条进 filesDir（不再静默）。
 * 值纪律：token/credentials 值绝不写日志（拉起日志里 token 行以 mask 形态出现）。
 */
public final class EngineLog {
    private static final String NAME = "engine-boot-selftest.log";   // selftest 变体：与生产错开

    private EngineLog() {}

    public static void append(Context ctx, String event) {
        StringBuilder b = new StringBuilder();
        b.append("[").append(ts()).append("] ").append(scrub(event)).append('\n');
        String line = b.toString();
        byte[] data = line.getBytes();
        // vc54 ③：EngineLog→logcat 全量镜像（看门狗日志可读化——vc53 定案 PanelWatchdog
        // 在跑但 logcat 零痕迹，李浩排查抓瞎）。看门狗/面板拉起/引擎拉起全部关键行都走本
        // 方法，此处一处加镜全链亮：adb logcat -s aiyayi-boot。logcat 写失败静默
        // （unbuffered 落盘三通道不受影响；App 上下文外调用时 Log 也可用，无前置条件）。
        try { android.util.Log.i("aiyayi-boot", line.trim()); } catch (Throwable ignore) {}
        // vc54 ②：EngineLog→rootfs 内 proot 可读镜像（launcher-wd.log；app 账本方案对齐
        // runtime_announce 惯例——proot 读不到宿主 filesDir/Download，看门狗/拉起/换代
        // 关键行想在面板 boot_log 围观就须落 rootfs 内。面板 /api/boot_log 优先读
        // BootLogFeed jsonl（Download/app-specific），读不到才读本镜像=面板侧兜底源）。
        try {
            File rf = new File(ctx.getFilesDir(),
                    "runtime/rootfs/root/.dsh-launch/launcher-wd.log");
            File rd = rf.getParentFile();
            if (rd != null && (rd.isDirectory() || rd.mkdirs())) {
                // 512KB 轮转（obs 梯度行 ~10s/条会持续涨；超限整删重来——黑匣子保最近窗口）
                if (rf.length() > 512 * 1024) rf.delete();
                FileOutputStream ro = new FileOutputStream(rf, true);
                try { ro.write(data); } finally { ro.close(); }
            }
        } catch (Throwable ignore) {}
        // vc22 A：用户存储日志（/sdcard/1/dsh/logs/yayiselftest/yyyymmdd.log，按天滚动）
        // ——vc58 起存储已 bind，壳进程直接写 /sdcard 路径；写前 mkdirs，失败静默
        // （多通道兜底设计，此处只是新增一路）。
        try {
            java.text.SimpleDateFormat df = new java.text.SimpleDateFormat("yyyyMMdd",
                    java.util.Locale.US);
            File dir = new File("/sdcard/1/dsh/logs/yayiselftest");
            if (dir.isDirectory() || dir.mkdirs()) {
                File f = new File(dir, "shell-" + df.format(new java.util.Date()) + ".log");
                FileOutputStream so = new FileOutputStream(f, true);
                try { so.write(data); } finally { so.close(); }
            }
        } catch (Throwable ignore) {}
        // vc49 ③：EngineLog→jsonl 全量镜像（filesDir engine-boot.log adb 读不到，
        // 23:28 案梯度数据流失教训——obs/消失/exitCode 等关键事件双写保险）。
        // vc49 ③：EngineLog→jsonl 全量镜像（防 filesDir 单点丢失；23:28 案梯度数据
        // 流失教训——obs/消失/exitCode 等关键事件双写保险；脱敏已在 scrub 出口做过）。
        try { BootLogFeed.raw(scrub(event)); } catch (Throwable ignore) {}
        boolean filesOk = false;
        try {
            FileOutputStream o = new FileOutputStream(new File(ctx.getFilesDir(), NAME), true);
            try { o.write(data); } finally { o.close(); }
            filesOk = true;
        } catch (Exception ignore) {}
        // Download 尽力落点（用户/proot 可读）：失败记进 filesDir（含原因类别，不静默）
        String dlErr = null;
        try {
            File dir = new File(Environment.getExternalStoragePublicDirectory(
                    Environment.DIRECTORY_DOWNLOADS), "DSH-Go");
            if (!dir.exists()) dir.mkdirs();
            FileOutputStream o = new FileOutputStream(new File(dir, NAME), true);
            try { o.write(data); } finally { o.close(); }
        } catch (Exception e) {
            dlErr = e.getClass().getSimpleName();
        }
        if (!filesOk || dlErr != null) {
            try {
                String note = "[" + ts() + "] [engine-log] filesDir=" + (filesOk ? "ok" : "FAIL")
                        + " download=" + (dlErr == null ? "ok" : "FAIL(" + dlErr + ")"
                        + "（多见=存储权限未授，首启弹窗授权后恢复）") + '\n';
                FileOutputStream o = new FileOutputStream(new File(ctx.getFilesDir(), NAME), true);
                try { o.write(note.getBytes()); } finally { o.close(); }
            } catch (Exception ignore) {}
        }
    }

    /** 日志脱敏：token= 之后的长串一律打码。
     *  假设检验已结案：卡死根因=pty 读端停摆（EngineManager token 捕获后读端退出），
     *  脱敏平反，恢复常开（vc33）。旁路语义仅存于本注释，不再使用。 */
    static final boolean SCRUB_ENABLED = true;

    static String scrub(String s) {
        if (!SCRUB_ENABLED) return (s == null) ? "" : s; // 开关常开（vc33 结案恢复）；此分支仅留开关语义不再使用
        if (s == null) return "";
        return s.replaceAll("(token=)[A-Za-z0-9_-]{8,}", "$1<masked>");
    }

    private static String ts() {
        return new java.text.SimpleDateFormat("MM-dd HH:mm:ss", java.util.Locale.US)
                .format(new java.util.Date());
    }
}
