package com.aiyayi.launcher;

import android.content.Context;

import java.io.File;

/**
 * vc84 ③导入中断恢复：账本尸体检测件（SwipeUpClean 杀 APP 案收口，K20 17:12 案例）。
 *
 * <p>背景：localpack 导入链开始写 localpack-active.json 账本（active=true），收尾 finally
 * 写 active=false（done/fail 定格）。用户上滑清后台（SwipeUpClean）杀 APP 后 finally 不执行
 * → 账本定格 active=true+phase 中段值 = 尸体。旧逻辑只在面板 /api/import_state 侧按
 * mtime>30min 兜底判残账，APP 侧无感知——用户不知道上次导入没走完。</p>
 *
 * <p>本件职责：APP 冷启动（进入引导页前）检测账本尸体 → 清理+落状态行+boot-log 一行，
 * 自举页据此提示"上次导入中断，可重新导入"。</p>
 *
 * <p>判据（vc84 李浩定）：账本 active=true && startTs>0 && (now-startTs)>10min → 尸体
 * （正常 localpack 导入约 2-5 分钟，10 分钟= definitively dead；APP 被杀时 mtime 冻结在
 * 死亡时刻，startTs 是开始时刻——两差即存活时长）。startTs=0（旧版无此字段）退回 mtime
 * >30min 口径。</p>
 */
final class ImportResumer {

    private ImportResumer() {}

    /** 活体阈值（ms）：账本 started_ts 距今超过它=尸体。 */
    static final long ALIVE_MS = 10 * 60_000L;
    /** 旧版无 started_ts 字段时的 mtime 兜底阈值（对齐面板侧 30min 惯例）。 */
    static final long MTIME_MS = 30 * 60_000L;

    /**
     * 冷启动检测：账本 phase!=done 的尸体 → 清理+提示行。
     *
     * @return 提示行（尸体被清时非空，自举页直接展示）；null=账本健康/无账本
     */
    static String checkAndClean(Context ctx) {
        File f = new File("/sdcard/1/dsh/localpack-active.json");
        try {
            if (!f.isFile()) return null;
            String raw = new String(java.nio.file.Files.readAllBytes(f.toPath()), "UTF-8");
            org.json.JSONObject o = new org.json.JSONObject(raw.trim());
            boolean active = o.optBoolean("active", false);
            String phase = o.optString("phase", "");
            long startTs = o.optLong("started_ts", 0);
            if (!active || "done".equals(phase)) return null; // 健康：进行中(真在跑)/已收尾
            // ---- 尸体判定 ----
            long now = System.currentTimeMillis();
            long mAge = now - f.lastModified();
            boolean corpse = (startTs > 0) ? (now - startTs > ALIVE_MS) : (mAge > MTIME_MS);
            // 进行中但很新（<阈值）：可能是真在导入（另一 APP 实例）——不判死不清理
            if (!corpse) return null;
            // ---- 清理+留痕 ----
            EngineManager.writeLocalPackLedger(false, "interrupted",
                    "vc84 冷启动检测：上次导入中断尸体已清理", 0, 0);
            try { EngineLog.append(ctx, "[vc84] 导入中断尸体清理：phase=" + phase
                    + " startTs=" + startTs + " mtimeAge=" + (mAge / 60000) + "min"); } catch (Throwable ignore) {}
            try {
                BootLogFeed.raw("[vc84] 上次导入中断已检测到（phase=" + phase + "）——账本已复位，可重新导入");
            } catch (Throwable ignore) {}
            return "上次导入中断（中断于 " + phase + " 阶段）——账本已复位，可重新导入";
        } catch (Throwable t) {
            // 账本坏（半写 JSON）：同判尸体，静默清掉别挡启动
            try {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            } catch (Throwable ignore) {}
            return "上次导入账本损坏——已清理，可重新导入";
        }
    }
}
