package com.aiyayi.launcher;

import android.content.Context;

import java.io.File;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;

/**
 * v0.5.7：拉起链滚动日志事件流（李浩定稿"终端风/科技感"）。
 * 单一真源：BootLogFeed 事件列表（内存）+ Download/DSH-Go/boot-log.jsonl（面板侧围观）。
 * 两处消费同一流：APP 拉起插页 + 面板 /api/boot_log。
 * 行结构：[HH:MM:SS.mmm] [级别] 文案；事件类型=stage-begin/stage-ok/stage-fail/raw（真日志混排）。
 */
public final class BootLogFeed {
    /** 单条日志行。 */
    public static final class Line {
        public final String ts;      // [HH:MM:SS.mmm] 已格式化
        public final String level;   // INFO/OK/FAIL/RAW
        public final String text;
        Line(String ts, String level, String text) {
            this.ts = ts; this.level = level; this.text = text;
        }
        /** 渲染行（APP 终端风与面板同款）。 */
        public String render() {
            return "[" + ts + "] [" + level + "] " + text;
        }

        /** 是否 RAW 级（真日志混排行，终端区淡灰显示与绿字事件行区分）。 */
        public boolean isRaw() { return "RAW".equals(level); }
    }

    private static final Object LOCK = new Object();
    private static final List<Line> LINES = new ArrayList<>();
    private static File sinkFile; // 面板侧读的 jsonl
    private static SimpleDateFormat fmt =
            new SimpleDateFormat("HH:mm:ss.SSS", Locale.US);

    private BootLogFeed() {}

    public static void init(Context ctx) {
        try {
            File dir = new File(android.os.Environment
                    .getExternalStoragePublicDirectory(
                            android.os.Environment.DIRECTORY_DOWNLOADS), "DSH-Go");
            if (!dir.exists()) dir.mkdirs();
            sinkFile = new File(dir, "boot-log.jsonl");
            if (!sinkFile.exists()) sinkFile.createNewFile();
        } catch (Exception e) {
            sinkFile = null;
        }
    }

    /** 追加一条事件（内存+jsonl 双写；jsonl 写失败只静默——内存是主消费源）。
     *  v0.5.7 合规层【李浩点名，单一闸门】：写入前统一脱敏——token/secret 值只留
     *  前 4 后 3 字符中间 ***。消费端（APP 日志区/面板 /api/boot_log）不做二次脱敏，
     *  流里保证无明文凭据。 */
    private static volatile long lastEventAt = 0; // 静默期心跳判定（UI 层用，不落盘）

    /** 最后事件时刻（epoch ms）；0=尚无事件。 */
    public static long lastEventAt() { return lastEventAt; }

    public static void log(String level, String text) {
        lastEventAt = System.currentTimeMillis();
        Line l = new Line(fmt.format(new Date()), level, scrub(text));
        synchronized (LOCK) {
            LINES.add(l);
            if (LINES.size() > 500) LINES.remove(0); // 防爆内存
        }
        try {
            if (sinkFile != null) {
                java.io.FileOutputStream o = new java.io.FileOutputStream(sinkFile, true);
                String rec = Json.write(map("ts", l.ts, "level", l.level, "text", l.text)) + "\n";
                o.write(rec.getBytes("UTF-8"));
                o.close();
            }
        } catch (Exception ignore) {}
    }

    /**
     * 脱敏（写入层单闸门）：键值对形态 token=…/token:…/token=…（URL query 亦命中），
     * 值保留前 4 后 3 中间 ***；纯 JWT/长 hex 串（≥16 字符的高熵段）整段按同规则截断。
     * EngineLog.scrub 的 token=<masked> 形态已在源头打码，此处对剩余形态兜底。
     */
    static String scrub(String s) {
        if (s == null || s.isEmpty()) return s;
        String out = s;
        // ① 键值形态：token/secret/key 后跟值（=: 两种分隔，URL 与一般文本通吃）
        java.util.regex.Pattern kv = java.util.regex.Pattern.compile(
                "((?:token|secret|password|passwd|key|authorization|bearer)[\\s=:]*)([A-Za-z0-9_.\\-]{8,})",
                java.util.regex.Pattern.CASE_INSENSITIVE);
        java.util.regex.Matcher m = kv.matcher(out);
        StringBuffer sb = new StringBuffer();
        while (m.find()) {
            m.appendReplacement(sb,
                    java.util.regex.Matcher.quoteReplacement(m.group(1) + mask(m.group(2))));
        }
        m.appendTail(sb);
        out = sb.toString();
        // ② 裸高熵串兜底：JWT 三段式 / ≥32 位连续 hex / ≥16 位 base64 段（Basic auth 值形态）
        java.util.regex.Pattern bare = java.util.regex.Pattern.compile(
                "(\\b[A-Za-z0-9_\\-]{16,}(?:\\.[A-Za-z0-9_\\-]{16,}){1,2}\\b)"
                + "|(\\b[0-9a-fA-F]{32,}\\b)"
                + "|(\\b[A-Za-z0-9+/]{16,}={0,2}\\b)");
        m = bare.matcher(out);
        sb = new StringBuffer();
        while (m.find()) {
            m.appendReplacement(sb, java.util.regex.Matcher.quoteReplacement(mask(m.group(0))));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    /** 前 4 后 3 中间 ***（不足 8 字符整段 ***）。 */
    static String mask(String v) {
        if (v == null) return v;
        if (v.length() < 8) return "***";
        return v.substring(0, 4) + "***" + v.substring(v.length() - 3);
    }

    // ---- 便捷级别 ----
    public static void stage(String name) { log("INFO", name + " …"); }
    public static void ok(String text) { log("OK", text); }
    public static void fail(String text) { log("FAIL", text); }
    public static void raw(String text) { log("RAW", text); }

    /** 全量快照（渲染行）。 */
    public static List<String> snapshot() {
        synchronized (LOCK) {
            List<String> out = new ArrayList<>(LINES.size());
            for (Line l : LINES) out.add(l.render());
            return out;
        }
    }

    /** 结构化快照（RAW 分色用）。 */
    public static java.util.List<Line> snapshotLines() {
        synchronized (LOCK) {
            return new java.util.ArrayList<>(LINES);
        }
    }

    /** 面板侧 JSON 形状（[{ts,level,text},…]）。 */
    public static String json() {
        synchronized (LOCK) {
            StringBuilder sb = new StringBuilder("[");
            boolean first = true;
            for (Line l : LINES) {
                if (!first) sb.append(',');
                first = false;
                sb.append(Json.write(map("ts", l.ts, "level", l.level, "text", l.text)));
            }
            return sb.append(']').toString();
        }
    }

    /** 引擎 boot 真日志尾部 20 行流入（raw 级混排）。 */
    public static void feedFromEngineLog(Context ctx) {
        try {
            File f = new File(ctx.getFilesDir(), "engine-boot.log");
            if (!f.isFile()) return;
            java.io.RandomAccessFile raf = new java.io.RandomAccessFile(f, "r");
            long size = raf.length();
            long start = Math.max(0, size - 8_192);
            raf.seek(start);
            byte[] buf = new byte[(int) (size - start)];
            raf.readFully(buf);
            raf.close();
            String[] lines = new String(buf, "UTF-8").split("\n");
            int from = Math.max(0, lines.length - 20);
            log("INFO", "---- engine-boot.log 尾部 20 行（真日志混排）----");
            for (int i = from; i < lines.length; i++) {
                String t = lines[i].trim();
                if (!t.isEmpty()) raw(t);
            }
        } catch (Exception ignore) {}
    }

    /** 开新一段拉起日志（清空上一段，保持"本次拉起"的阅读焦点）。 */
    public static void resetSession() {
        synchronized (LOCK) { LINES.clear(); }
        lastEventAt = 0;
        try {
            if (sinkFile != null) sinkFile.delete();
            init(null); // 重建空文件（ctx 可空：只用 sinkFile 路径）
        } catch (Exception ignore) {}
    }

    private static java.util.Map<String, Object> map(Object... kv) {
        java.util.Map<String, Object> m = new java.util.LinkedHashMap<>();
        for (int i = 0; i + 1 < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);
        return m;
    }
}
