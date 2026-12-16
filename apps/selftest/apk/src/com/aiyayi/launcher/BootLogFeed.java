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
    private static SimpleDateFormat fmt =
            new SimpleDateFormat("HH:mm:ss.SSS", Locale.US);

    private BootLogFeed() {}

    // ==================== v0.5.16 写入链根修（终验落第二格：jsonl 两版修复仍零落盘） ====================
    // 【诊断】病灶不在 scrub（修两版没治好）——断点在写入端发起之前：init 静默吞异常
    // （路径错/权限拒都无声）、log() 无 Throwable 兜底（单点异常弄死调用线程）。
    // 三层：①首行无条件先写（链活/没启动当场区分）；②log 全链 catch Throwable 降级
    // 内存流+Log.e；③路径自证（探针文件）+失败改道 app-specific external，面板双源读。

    private static volatile File sinkFile;      // 主落点（Download）或替代落点（app-specific）
    private static volatile boolean sinkIsAppSpecific = false;

    /** vc92：文件写锁——log() 追加/resetSession 清空/init 首行全走它，保证清空与追加
     *  绝不交错（李浩要求：清空要么整文件清、要么不动，不许出现半个 JSON 行）。 */
    private static final Object WRITE_LOCK = new Object();
    /** vc92：上次整文件清空时刻（3s 去重——doRelaunch 与 EngineManager.start 连环调用
     *  resetSession 时只真清一次，避免"cleared"标记连写两行）。 */
    private static volatile long lastTruncateAt = 0;

    public static void init(Context ctx) {
        // ③ 路径自证：Download 先探针（mkdirs+写 probe.txt+删），拒则改道 app-specific
        File dlDir = new File(android.os.Environment
                .getExternalStoragePublicDirectory(
                        android.os.Environment.DIRECTORY_DOWNLOADS), "DSH-Go");
        boolean dlOk = probeWritable(dlDir);
        if (dlOk) {
            sinkFile = new File(dlDir, "boot-log.jsonl");
            sinkIsAppSpecific = false;
        } else {
            File altDir = ctx.getExternalFilesDir(null);
            if (altDir == null) altDir = ctx.getFilesDir();
            if (!altDir.exists()) altDir.mkdirs();
            sinkFile = new File(altDir, "boot-log.jsonl");
            sinkIsAppSpecific = true;
            android.util.Log.e("BootLogFeed",
                    "Download/DSH-Go 探针失败（scoped storage 拒），改道 app-specific："
                            + altDir.getAbsolutePath());
        }
        // ① 首行无条件先写：文件存在=链活只是后续断；不存在=链根本没启动
        synchronized (WRITE_LOCK) {
            try {
                if (!sinkFile.exists()) sinkFile.createNewFile();
                java.io.FileOutputStream o = new java.io.FileOutputStream(sinkFile, true);
                o.write((Json.write(map("t", "init", "phase", "boot",
                        "sink", sinkIsAppSpecific ? "app-specific" : "download",
                        "ts", fmt.format(new Date()))) + "\n").getBytes("UTF-8"));
                o.close();
            } catch (Throwable t) {
                // 首行失败=写入链死，打系统日志（Log.e）绝不静默
                android.util.Log.e("BootLogFeed", "init 首行写入失败 sink="
                        + sinkFile.getAbsolutePath(), t);
            }
        }
    }

    /** vc92：当前主日志落点（toast/取证提示用；init 未跑过返回空串）。 */
    public static String sinkPath() {
        File f = sinkFile;
        return f == null ? "" : f.getAbsolutePath();
    }

    /** 路径写权限探针：mkdirs+写 probe.txt 一行+删。 */
    private static boolean probeWritable(File dir) {
        try {
            if (!dir.exists() && !dir.mkdirs()) return false;
            File probe = new File(dir, "probe.txt");
            java.io.FileOutputStream o = new java.io.FileOutputStream(probe);
            o.write("probe".getBytes("UTF-8"));
            o.close();
            probe.delete();
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    /** 追加一条事件（内存+jsonl 双写；jsonl 写失败只静默——内存是主消费源）。
     *  v0.5.7 合规层【李浩点名，单一闸门】：写入前统一脱敏——token/secret 值只留
     *  前 4 后 3 字符中间 ***。消费端（APP 日志区/面板 /api/boot_log）不做二次脱敏，
     *  流里保证无明文凭据。
     *  v0.5.14【现场实锤】pty 行缓冲后的长行高熵串把旧 scrub 正则打进灾难性回溯，
     *  worker 线程卡死=日志线程停摆+jsonl 零落盘连带。修三层：
     *  ①正则防回溯：先截断 2000 字符再匹配、高熵兜底规则只在 ≤500 短行执行、
     *    Pattern 静态预编译（旧实现每次调用重编译+全行长行跑高熵规则）；
     *  ②看门狗：单行 scrub 计时 >50ms 即熔断（本次放行原文+行内 MASK-FAILED 标记，
     *    并置 scrubDisabled 终止本会话正则——宁可漏脱敏不卡死主流程，权衡记录在案）；
     *  ③jsonl 零落盘=线程卡死连带，①②修后自愈（写入代码本身逐行 close 无疑点）。 */
    private static volatile long lastEventAt = 0; // 静默期心跳判定（UI 层用，不落盘）
    private static volatile boolean scrubDisabled = false; // 熔断标志（看门狗触发）

    // 假设检验已结案（李浩 2026-11-29 拍板旁路→检验完成恢复）：卡死根因=pty 读端停摆
    // （EngineManager token 捕获后读端退出，node 冻死在 write syscall），脱敏平反。
    // vc33 恢复常开：脱敏闸门恢复为安全默认（token/secret 值只留前4后3），
    // 防回溯三层（v0.5.14）保留不变；排障旁路语义仅存于本注释，不再使用。
    static final boolean SCRUB_ENABLED = true;

    private static final java.util.regex.Pattern KV_PAT = java.util.regex.Pattern.compile(
            "((?:token|secret|password|passwd|key|authorization|bearer)[\\s=:]*)([A-Za-z0-9_.\\-]{8,})",
            java.util.regex.Pattern.CASE_INSENSITIVE);
    private static final java.util.regex.Pattern BARE_PAT = java.util.regex.Pattern.compile(
            "(\\b[A-Za-z0-9_\\-]{16,}(?:\\.[A-Za-z0-9_\\-]{16,}){1,2}\\b)"
            + "|(\\b[0-9a-fA-F]{32,}\\b)");

    /** 最后事件时刻（epoch ms）；0=尚无事件。 */
    public static long lastEventAt() { return lastEventAt; }

    // ==================== vc84 ④真实死因透出（K20"no such adb"误导案收口） ====================
    // 抓取原理：log() 是全部死亡证据的漏斗（stdout tailer→RAW / drain→RAW / 退出报告→FAIL）。
    // 拉起失败时死亡现场行（版本闸 disabling…incompatible / ERR_* / exitCode=…）都从这过。
    // 开窗时机=doRelaunch 拉起前；读窗=插页失败路径（读后自动关窗，窗内证据只认本轮）。
    private static volatile boolean lastCauseCatch = false;
    private static volatile String lastDeathCause = "";

    /** vc84：开死亡证据捕获窗（拉起前调；清上一轮死因，只认本轮）。 */
    public static void openDeathCauseCatch() {
        lastCauseCatch = true;
        lastDeathCause = "";
    }

    /** vc84：读本轮死亡现场（读后自动关窗；无证据返回空串）。 */
    public static String takeDeathCause() {
        lastCauseCatch = false;
        return lastDeathCause;
    }

    /** vc84：死亡窗内 RAW/FAIL 行特征捕获（log 主链调用；命中特征才收，防噪声灌爆）。 */
    private static void maybeCatchDeath(String level, String text) {
        if (!lastCauseCatch || text == null) return;
        String t = text.toLowerCase(java.util.Locale.US);
        boolean hit = t.contains("incompatible")            // 版本闸死法：disabling profile plugin row llm: dsh-llm@rc.5 incompatible with dsh@rc.1
                || t.contains("disabling profile plugin")   // 插件禁用行（版本闸前半句独立出现时也收）
                || t.contains("cannot find module")         // ERR_MODULE_NOT_FOUND
                || t.contains("err_")                       // ERR_* 族
                || t.contains("exitcode=")                  // 退出报告行（exitCode=N 存活=Ns）
                || t.contains("exited with code")
                || t.contains("eaddrinuse")
                || t.contains("zod");                       // zod ESM 解析崩族（vc82 已知雷）
        if (hit && lastDeathCause.length() < 800) {
            String cand = text.length() > 400 ? text.substring(0, 400) + "…" : text;
            lastDeathCause = lastDeathCause.isEmpty() ? cand : lastDeathCause + "\n" + cand;
        }
    }

    public static void log(String level, String text) {
        // ② v0.5.16：log 全链 catch Throwable——任何单点异常降级内存流+Log.e 全栈，
        // 绝不许弄死调用线程（两版修 scrub 的教训：真正死掉的是线程本身）。
        try {
            lastEventAt = System.currentTimeMillis();
            long t0 = System.currentTimeMillis();
            maybeCatchDeath(level, text); // vc84：死亡窗内证据捕获（脱敏前后原文口径——死因行无凭据值）
            String safe = scrubDisabled ? text : timedScrub(text);
            if (safe == null) { // 看门狗熔断返回
                safe = "[MASK-FAILED] " + text; // 本行放行原文+标记（安全/可用权衡记录在案）
                scrubDisabled = true;
                safe = safe.length() > 2000 ? safe.substring(0, 2000) + "…" : safe;
            }
            Line l = new Line(fmt.format(new Date()), level, safe);
            synchronized (LOCK) {
                LINES.add(l);
                if (LINES.size() > 500) LINES.remove(0); // 防爆内存
            }
            File sf = sinkFile; // 提到外层：catch 里可引用
            try {
                if (sf != null) {
                    synchronized (WRITE_LOCK) {   // vc92：与 resetSession 清空互斥，绝不半行
                        java.io.FileOutputStream o = new java.io.FileOutputStream(sf, true);
                        String rec = Json.write(map("ts", l.ts, "level", l.level, "text", l.text)) + "\n";
                        o.write(rec.getBytes("UTF-8"));
                        o.close();
                    }
                }
            } catch (Throwable dt) {
                android.util.Log.e("BootLogFeed", "jsonl 写失败（内存流不受影响）sink="
                        + (sf == null ? "null" : sf.getAbsolutePath()), dt);
            }
            long cost = System.currentTimeMillis() - t0;
            if (cost > 50 && !scrubDisabled) { // 看门狗：本行虽完成但超预算，后续熔断
                scrubDisabled = true;
                Line m = new Line(fmt.format(new Date()), "INFO",
                        "[MASK-FAILED] scrub 耗时 " + cost + "ms 超预算 50ms——本会话熔断正则，"
                                + "后续行放行原文（宁可漏脱敏不卡死主流程）");
                synchronized (LOCK) { LINES.add(m); }
            }
        } catch (Throwable fatal) {
            // 全链兜底：脱敏/构造/内存操作任何异常都只降级，绝不向外抛
            android.util.Log.e("BootLogFeed", "log() Throwable（降级内存流）level=" + level, fatal);
            try {
                synchronized (LOCK) {
                    LINES.add(new Line(fmt.format(new Date()), level,
                            text == null ? "" : text.length() > 500
                                    ? text.substring(0, 500) + "…" : text));
                    if (LINES.size() > 500) LINES.remove(0);
                }
            } catch (Throwable ignore) {}
        }
    }

    /** 带熔断计时的一行 scrub；null=超预算熔断（调用方放行原文）。 */
    private static String timedScrub(String text) {
        long t0 = System.currentTimeMillis();
        String r = scrub(text);
        return (System.currentTimeMillis() - t0) > 50 ? null : r;
    }

    /**
     * 脱敏（写入层单闸门）：键值对形态 token=…/token:…（URL query 亦命中），
     * 值保留前 4 后 3 中间 ***。
     * v0.5.14 防回溯：①入参先截断 2000 字符；②高熵兜底只在 ≤500 短行执行（长行上
     * `\b…{16,}(?:\.[…]{16,}){1,2}\b` 类规则在多近似段长行上回溯爆炸）；③Pattern 预编译。
     */
    static String scrub(String s) {
        if (!SCRUB_ENABLED) return s; // 开关常开（vc33 结案恢复）；此分支仅留开关语义不再使用
        if (s == null || s.isEmpty()) return s;
        if (s.length() > 2000) s = s.substring(0, 2000); // 长行截断（回溯代价上限）
        // ① 键值形态（确定性交替字面量，无嵌套量词）
        java.util.regex.Matcher m = KV_PAT.matcher(s);
        StringBuffer sb = new StringBuffer();
        while (m.find()) {
            m.appendReplacement(sb,
                    java.util.regex.Matcher.quoteReplacement(m.group(1) + mask(m.group(2))));
        }
        m.appendTail(sb);
        String out = sb.toString();
        // ② 裸高熵兜底：只跑 ≤500 短行（长行跳过——键值规则已覆盖显式形态）
        if (out.length() <= 500) {
            m = BARE_PAT.matcher(out);
            sb = new StringBuffer();
            while (m.find()) {
                m.appendReplacement(sb, java.util.regex.Matcher.quoteReplacement(mask(m.group(0))));
            }
            m.appendTail(sb);
            out = sb.toString();
        }
        return out;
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

    /** 八批③案A（vc88）：取最近 n 条事件行文本（心跳摘要用；空返空串）。只读不删。 */
    public static String tail(int n) {
        synchronized (LOCK) {
            int k = LINES.size();
            if (k == 0) return "";
            int from = Math.max(0, k - n);
            StringBuilder sb = new StringBuilder();
            for (int i = from; i < k; i++) {
                if (sb.length() > 0) sb.append(" | ");
                sb.append(LINES.get(i).text);
            }
            String s = sb.toString();
            return s.length() > 160 ? s.substring(s.length() - 160) : s;
        }
    }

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

    // ===== vc92：拉起/修复链起点整文件清空重写（李浩 12-16 定，替代 vc91 另建目录方案）=====
    // 清空点定在拉起/修复链起点（doRelaunch / EngineManager.start 全量链开头），
    // 选链上最早、且此刻确认无并发写者的那一点。清空=truncate 重开写模式（0 长度），
    // 不走 append；清空本身写一行 "cleared" 标记（人知道这是新的一轮）。
    // 清空前上一轮若在写：WRITE_LOCK 互斥——要么等写完、要么截断，绝不出现半个 JSON 行。
    public static void clearSink(String reason) {
        File sf = sinkFile;
        if (sf == null) return;
        synchronized (WRITE_LOCK) {
            try {
                // 3s 去重：doRelaunch 与 EngineManager.start 连环调 resetSession 只真清一次
                long now = System.currentTimeMillis();
                if (now - lastTruncateAt < 3000) return;
                lastTruncateAt = now;
                java.io.FileOutputStream o = new java.io.FileOutputStream(sf, false); // truncate
                // vc92：清空标记行用标准 {ts,level,text} 形状（面板 /api/boot_log 与
                // tailFromSink 同款渲染；时间戳精确到秒，含原因）
                String ts = new java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.US)
                        .format(new Date());
                String note = "boot-log cleared at " + ts
                        + ", reason=" + (reason == null ? "" : reason)
                        + "（本轮新日志起点，历史已整文件清空）";
                o.write((Json.write(map("ts", ts, "level", "INFO", "text", note)) + "\n")
                        .getBytes("UTF-8"));
                o.close();
            } catch (Throwable t) {
                android.util.Log.e("BootLogFeed", "clearSink 失败（不挡拉起链）", t);
            }
        }
    }

    /** vc92：从 jsonl 尾部读最近 N 条（拉起页日志区种子/复制内容用）。只读不写、
     *  行级 JSON 解析（坏行降级 RAW，绝不抛）。 */
    public static java.util.List<Line> tailFromSink(int n) {
        java.util.List<Line> out = new ArrayList<>();
        File sf = sinkFile;
        if (sf == null || !sf.isFile()) return out;
        try {
            java.io.RandomAccessFile raf = new java.io.RandomAccessFile(sf, "r");
            long size = raf.length();
            long max = 256 * 1024;   // 只读尾 256KB（够 N 条，别啃 16MB）
            long start = Math.max(0, size - max);
            raf.seek(start);
            byte[] buf = new byte[(int) (size - start)];
            raf.readFully(buf);
            raf.close();
            String[] rawLines = new String(buf, "UTF-8").split("\n");
            java.util.List<String> keep = new ArrayList<>();
            for (int i = rawLines.length - 1; i >= 0 && keep.size() < n; i--) {
                String s = rawLines[i].trim();
                if (!s.isEmpty()) keep.add(0, s);
            }
            for (String s : keep) {
                try {
                    org.json.JSONObject o = new org.json.JSONObject(s);
                    String ts = o.optString("ts", "?");
                    String level = o.optString("level", "INFO");
                    String text = o.optString("text", o.optString("t", s));
                    out.add(new Line(ts, level, text));
                } catch (Exception e) {
                    out.add(new Line("?", "RAW", s.length() > 120 ? s.substring(0, 120) : s));
                }
            }
        } catch (Throwable t) {
            android.util.Log.e("BootLogFeed", "tailFromSink 失败", t);
        }
        return out;
    }

    /** 开新一段拉起日志。
     *  ★vc92（李浩 12-16 定）：清空点=拉起/修复链起点，整文件清空重写（不再 append、
     *  不轮转归档）。内存视图同步清（保留"本次拉起"阅读焦点）。
     *  ★旧口径（已作废）：append 式 + "=== session ===" 分隔行，证据链保留。
     *  现按李浩"每次重启清空重新生成"定案：清空即解决膨胀，不做轮转归档。 */
    public static void resetSession() {
        resetSession("resetSession");
    }

    /** vc92：带原因的 resetSession（清空点留痕）。 */
    public static void resetSession(String reason) {
        synchronized (LOCK) { LINES.clear(); }
        lastEventAt = 0;
        clearSink(reason == null ? "resetSession" : reason);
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

    private static java.util.Map<String, Object> map(Object... kv) {
        java.util.Map<String, Object> m = new java.util.LinkedHashMap<>();
        for (int i = 0; i + 1 < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);
        return m;
    }
}
