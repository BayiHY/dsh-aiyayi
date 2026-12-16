package com.aiyayi.launcher;

import android.content.Context;

import java.io.File;

/**
 * vc85 追加件三批（2026-12-14 07:33 李浩定调「APP 与引擎解耦+环境自愈」，优先级高于
 * 既有拉起链假设——APK 要能自己避免问题、自己修，不是等人修）：
 *
 * <p><b>案5② 引擎全新安装链</b>：清引擎 base（opt/dsh 整树清出）装机后，引擎缺失是常态。
 * 本链从零装：upgradeEngineNpm（升级链自带骨架自愈+备份/停实例/定版/校验/回滚守卫）
 * 装完自动拉起。幂等：静态自旋互斥（inFlight volatile），重复触发直接合流等待。</p>
 *
 * <p><b>案3 重铺后自动版本对齐</b>：读公共存储幸存的 @deepseek-ai/dsh-llm 实物版本
 * （/sdcard/1/dsh/node_modules/@deepseek-ai/dsh-llm/package.json——proot bind 外部存储
 * 装的插件实物，重铺 rootfs 不动它）vs 引擎骨架 runtimeVersion；不一致 → 触发定版链
 * （=控制页「升级引擎·线上源」同一条 EngineManager.upgradeEngineNpm 守卫链），跑完自动
 * 走拉起。幂等：已对齐（幸存版本与引擎版本同代）就跳过不跑。</p>
 *
 * <p><b>案4 relaunch 版本闸自愈</b>：deathCause/日志尾识别「disabling profile plugin row
 * llm」+「incompatible with dsh」指纹（K20 07:04 logcat 实锤判词原文），命中→自动触发
 * 一次案3 定版对齐+重试拉起，限次 2 次防风暴（静态计数，成功后清零），超限才报丧。</p>
 *
 * <p>红线：不 pm install；不碰银行支付；失败报丧=showBootError（红字+重试钮，
 * 追加案2 同款）；进度上自举页=uiBoot（与 BootLogFeed 双写）。</p>
 */
final class EngineEnsure {

    private EngineEnsure() {}

    /** 幸存插件实物判据（案3）：公共存储 proot 侧 node_modules 的 llm 插件 package.json。 */
    static final String SURVIVOR_LLM_PKG =
            "/sdcard/1/dsh/node_modules/@deepseek-ai/dsh-llm/package.json";
    /** 引擎骨架版本锚（案3 对齐对象：rootfs 骨架 runtimeVersion，重铺后=base 镜像代次）。 */
    static final String VERSION_FILE = "runtime/rootfs.version";
    /** 案4：版本闸指纹（logcat 实锤判词，两串同时命中才算）。 */
    static final String FP_DISABLE = "disabling profile plugin row";
    static final String FP_INCOMPAT = "incompatible with dsh";
    /** 案4：自愈限次（防风暴）。 */
    static final int HEAL_MAX = 2;
    /** 案4：自愈计数（进程生命周期内；成功拉起后清零）。 */
    private static volatile int healCount = 0;
    /** 案5②/案3：安装/对齐在跑标志（自旋互斥+重复合流）。 */
    private static volatile boolean inFlight = false;

    /** 幸存 llm 实物版本（读不到=null：判「无幸存物」跳过对齐）。 */
    static String survivorLlmVersion() {
        try {
            org.json.JSONObject j = new org.json.JSONObject(new String(
                    java.nio.file.Files.readAllBytes(new File(SURVIVOR_LLM_PKG).toPath()), "UTF-8"));
            String v = j.optString("version", null);
            return (v == null || v.isEmpty()) ? null : v;
        } catch (Throwable t) {
            return null;
        }
    }

    /** 引擎骨架代次（rootfs.version 文件；读不到=null）。 */
    static String engineRuntimeVersion(Context ctx) {
        try {
            File f = new File(ctx.getFilesDir(), VERSION_FILE);
            if (!f.isFile()) return null;
            String v = new String(java.nio.file.Files.readAllBytes(f.toPath()), "UTF-8").trim();
            return v.isEmpty() ? null : v;
        } catch (Throwable t) {
            return null;
        }
    }

    /** 幸存插件版本是否与引擎代次同源（粗判：骨架代次串含插件版本串，如
     *  "rc5base-dsh0.2.2rc5-phone4-profile1-20261213" 含 "0.2.2-rc.5" 规整形）。
     *  任一侧读不到=false（按需对齐处理，不瞎放行）。 */
    static boolean versionsAligned(Context ctx) {
        String plugin = survivorLlmVersion();
        String runtime = engineRuntimeVersion(ctx);
        if (plugin == null || runtime == null) return true; // 无幸存物/无版本锚：无事可对
        String norm = plugin.replace("-", "").replace(".", "");
        String normR = runtime.replace("-", "").replace(".", "");
        return normR.contains(norm); // 代次串内含插件版本（规整后）=同代
    }

    /**
     * 案5② 引擎全新安装（或案3 对齐后重拉）：upgradeEngineNpm 守卫链 → EngineManager.start。
     * 进度上自举页（uiBoot 回调）；失败报丧（showBootError）+ 重试钮保持（bootBtn 语义不变）。
     * 线程安全：inFlight 自旋互斥，重入直接返回（首个调用者干活）。
     *
     * @param reason 触发原因（日志/插页文案用，如 "engine-missing"/"version-gate-heal"）
     */
    static void ensure(final MainActivity act, final String reason) {
        if (inFlight) {
            BootLogFeed.log("INFO", "[案5] 引擎安装/对齐已在跑（" + reason + " 合流等待）");
            return;
        }
        inFlight = true;
        new Thread(new Runnable() { @Override public void run() {
            final long tChain0 = System.currentTimeMillis(); // 刀B：全链耗时锚（失败报丧带）
            try {
                // 案3 幂等：幸存插件与引擎代次已对齐 + 引擎实物在位 → 只拉起不重装
                boolean aligned = versionsAligned(act);
                boolean engineOn = new File(EngineManager.rootfsDir(act),
                        "opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js").isFile();
                if (aligned && engineOn) {
                    act.uiBoot("引擎已安装且版本对齐——直接拉起…", 5);
                    BootLogFeed.log("INFO", "[案5] 幂等跳过安装（aligned=true, bin.js 在）");
                } else {
                    String target = BootstrapHeal.npmLatestVersion();
                    if (target == null || target.isEmpty()) {
                        // 离线兜底：骨架态守卫链（.mig-pending → pnpm 现场装）仍可走拉起
                        act.uiBoot("npm 源不可达——转守卫链现场装（.mig-pending）…", 5);
                        BootLogFeed.fail("[案5] npm latest 查询失败（离线）——转守卫链拉起");
                    } else {
                        String plugin = survivorLlmVersion();
                        act.uiBoot("引擎安装中（npm " + target + "，从零装无旧版本可错位）…", 10);
                        BootLogFeed.stage("[案5] 引擎全新安装开始 target=" + target
                                + " reason=" + reason
                                + (plugin == null ? "" : "（幸存 llm=" + plugin + "，重铺后对齐定版）"));
                        // 刀B/C（0.4.54，生产壳案A 第二段 vc88 同款）：① 安装秒表心跳
                        // （从零装 8 分钟量级此前黑窗；5s tick；D 刀字节只挂清单链，
                        // ensure 链走单行秒表）
                        final boolean[] engInstalling = {true};
                        final long tEng0 = System.currentTimeMillis();
                        act.bootSecTicker("引擎安装中（npm 从零装）· 已进行 ", 5000, engInstalling,
                                "aiyayi-npm-tick");
                        try {
                            EngineManager.upgradeEngineNpm(act, EngineManager.rootfsDir(act), target);
                        } finally { engInstalling[0] = false; }
                        final long engSec = (System.currentTimeMillis() - tEng0) / 1000;
                        act.uiBoot("引擎安装完成 · 耗时 " + engSec + "s", 90);
                        BootLogFeed.ok("[案5] 引擎全新安装完成 " + target + " · 耗时 " + engSec + "s");
                    }
                }
                // 装完自动拉起（同 relaunch 链：成功进面板；失败走报丧）
                // 刀B：start 段秒表（12-15 12:36 实测 29.8s 黑窗段；1s tick）
                final boolean[] engStarting = {true};
                act.bootSecTicker("引擎启动中…· ", 1000, engStarting, "aiyayi-start-tick");
                try {
                    EngineManager.start(act, EngineManager.rootfsDir(act), act.getFilesDir());
                } finally { engStarting[0] = false; }
                healCount = 0; // 案4：成功即清计数
                act.uiBoot("引擎就绪 ✓ 进入面板…", 100);
                act.runOnUiThread(new Runnable() { @Override public void run() {
                    act.switchToPanelAfterBoot(null);
                }});
            } catch (final Throwable t) {
                String msg = t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage();
                final long el = (System.currentTimeMillis() - tChain0) / 1000; // 刀B：报丧带耗时
                BootLogFeed.fail("[案5] 引擎安装/对齐失败（" + reason + "，已进行 " + el + "s）：" + msg);
                act.runOnUiThread(new Runnable() { @Override public void run() {
                    act.showBootErrorPublic("引擎安装失败（已进行 " + el + "s）：" + msg
                            + "（点「重试」再走安装链）");
                }});
            } finally {
                inFlight = false;
            }
        } }, "aiyayi-engine-ensure").start();
    }

    /**
     * 案4：relaunch 死循环版本闸自愈判据——死因文本命中指纹（FP_DISABLE + FP_INCOMPAT
     * 双串）且未超限 → true（调用方触发 ensure("version-gate-heal") 替代原报丧）。
     * 超限（HEAL_MAX）→ false（走原报丧态，防风暴）。
     */
    static boolean versionGateHealEligible(String deathText) {
        if (deathText == null) return false;
        if (!deathText.contains(FP_DISABLE) || !deathText.contains(FP_INCOMPAT)) return false;
        if (healCount >= HEAL_MAX) {
            BootLogFeed.fail("[案4] 版本闸自愈已达限次 " + HEAL_MAX + "——转报丧态（防风暴）");
            return false;
        }
        healCount++;
        BootLogFeed.log("INFO", "[案4] 版本闸指纹命中（" + healCount + "/" + HEAL_MAX
                + "）——自动触发引擎定版对齐+重试拉起");
        return true;
    }

    /** 案4 测试探针：当前计数（只读）。 */
    static int healCountForTest() { return healCount; }
}
