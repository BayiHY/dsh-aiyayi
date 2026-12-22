package com.aiyayi.launcher;

import android.content.Context;

import java.io.File;

/**
 * vc53 c)：面板看门狗（proot ptrace 死锁兜底）。
 *
 * 背景（2026-11-30 解剖报告定案）：vc52 独立面板 proot（libproot 5.1.107.102）ptrace
 * 事件循环 lost-wakeup 死锁——单线程 tracer 陷入永不唤醒等待，全部 tracee 跟随停摆，
 * CPU/ctxt 双零推进、内核 accept 层照常代答（CLOSE_WAIT 积压），冻结 40+ 分钟无自愈。
 * 直接扳机=引擎 proot 自退后面板 python 在面板 proot 内 spawn 引擎 node（proot→子进程
 * 再 fork 的 ptrace 事件路径）。
 *
 * 根修分两层（vc53）：
 *   ①b 拓扑拆分（EngineManager.startPanel + launcher.py _self_engine_start）：面板 proot
 *     内 python 只跑 HTTP 管理面，绝不 spawn 引擎 node；引擎归 APP 侧 start() 独立 proot。
 *   ②c 看门狗（本类）：即使①之后仍有未知形态的 proot 挂起/面板 python 静默死，APP 侧
 *     30s 周期 HTTP 探活（复用 vc49 ②口径：TCP connect 会被内核 backlog 代答误判活，
 *     必须真实 HTTP 请求收应答），连续 3 次失败且面板进程仍有活账（proc/cmdline 存在）→
 *     判定"挂起"→重启面板 proot（reapOrphanPanelProcs + startPanel，既有链）。
 *
 * 红线对齐（简报原文）：
 *   - 只探 3091（自家面板口），3080/3081/3082 全程零接触；
 *   - 3090 只读账本（rootfs 内 runtime.pid），不发任何信号、不重启、不杀进程——
 *     引擎的拉起/停止/重启全程归用户与既有 EngineManager 链，面板侧无权重启引擎
 *     是 vc44 ① 既定边界；
 *   - 进程判据=cmdline 含 launcher.py 的进程仍存在（挂起≠进程消失，消失=正常死亡
 *     走既有拉起链，不抢戏）；
 *   - 重启动作=只收自家 uid 且 AY_SELF_MODE=1 的面板进程（reapOrphanPanelProcs 判据），
 *     DSH-Go 3081 宿主面板（别的 uid，environ 不可读）天然豁免，绝不误伤。
 *
 * 挂靠点（EngineManager）：startPanel 拉起确认 → notePanelUp；启动失败/未确认 →
 * notePanelStartFailed。看门狗单线程、可重入、幂等；线程=daemon，随 APP 进程收口
 * （vc52 分层：面板生命周期跟 APP 不跟引擎停机链）。
 *
 * vc54 ③（日志可读化，本类零代码改动）：全部关键判定/动作行本就经 EngineLog.append
 * 走"filesDir+Download+boot-log.jsonl"三落点；vc54 起 EngineLog.append 统一加
 * Log.i("aiyayi-boot", …) logcat 镜像（vc53 定案"logcat 零痕迹抓瞎"的根修在镜像端
 * 统一做，不散落各调用点）——排查口径：adb logcat -s aiyayi-boot 与
 * Download/DSH-Go/engine-boot.log、boot-log.jsonl 双通道可查，内容同源同脱敏。
 */
public final class PanelWatchdog {

    /** 探活周期（简报口径 30s）。 */
    static final long INTERVAL_MS = 30_000L;
    /** 连续失败阈值（简报口径 3 次）→ 约 90s 判死重启。 */
    static final int FAIL_THRESHOLD = 3;
    /** 单次 HTTP 探活超时（对齐 vc49 ②观察线程口径）。 */
    static final int HTTP_TIMEOUT_MS = 1500;
    /** 重启冷却：刚重启过 60s 内不再判死（拉起+3s 存活确认+首探给足窗口）。 */
    static final long RESTART_COOLDOWN_MS = 60_000L;
    /** 自家面板端口（=GuestSetup.PANEL_PORT，静态常量直引避免运行时耦合）。 */
    static final int PANEL_PORT = 3091;   // selftest 变体

    // ---- vc85 ⑦：TTS 桥副盯（52123）——桥中途死能拉回。 ----
    /** TTS 桥端口（edge-tts 晓晓桥，proot 共享网络栈，APP 侧可达）。 */
    static final int TTS_PORT = 52123;
    /** TTS 桥连续失败阈值：30s 周期 × 3 次 ≈ 90s 判死（对齐面板判死口径）。 */
    static final int TTS_FAIL_THRESHOLD = 3;
    /** TTS 桥拉起冷却：60s 内不重复拉（对齐 RESTART_COOLDOWN_MS，防风暴）。 */
    static final long TTS_HEAL_COOLDOWN_MS = 60_000L;
    /** TTS 桥启动预算：拉起后给 python import + 端口 bind 的窗口（期间失败不累计）。 */
    static final long TTS_STARTUP_WINDOW_MS = 20_000L;
    /** 案6b③：同因连续拉起无效的告警轮数阈值（08:38 起空转 50 分钟教训——不再静默循环）。 */
    static final int TTS_HEAL_ALARM_ROUNDS = 4;
    private static volatile int ttsFails = 0;
    /** 案6b③：同因连续 heal 无效计数（桥恢复成功清零；达阈值转显性告警停自动重拉）。 */
    private static volatile int ttsHealRounds = 0;
    private static volatile long lastTtsHealAt = 0;

    private static volatile Thread wd;
    private static volatile long lastRestartAt = 0;
    private static volatile long lastStartAttemptAt = 0;

    private PanelWatchdog() {}

    // ---- vc53 自测口径：判定核（纯函数，零 Android/IO 依赖）----
    // 看门狗每轮 = probePanel() + panelProcAlive() 的观测结果喂给 decide()，线程循环只执行动作。
    // 判定规则（对齐简报口径）：连续 FAIL_THRESHOLD 次 HTTP 探活失败且面板进程存活
    // （lost-wakeup 形态：挂起≠消失）且不在启动窗/冷却期 → 重启面板 proot；
    // 进程已消失=正常死亡形态（既有拉起链管，重启无对象），只继续观察。

    /** 判定动作。 */
    enum Action { RESET, COUNT, SKIP, RESTART }

    /**
     * 判定核（纯函数，tools/PanelWatchdogSelfTest 单测覆盖）。
     * @param fails 当前连续失败计数（本轮探测前）
     * @param up 本轮 HTTP 探活结果
     * @param procAlive 本轮面板进程存活结果（cmdline 含 launcher.py）
     * @param now 本轮时刻
     * @param lastStart 最近一次面板拉起尝试时刻（notePanelUp/notePanelStartFailed 记账）
     * @param lastRestart 最近一次看门狗重启时刻
     */
    static Action decide(int fails, boolean up, boolean procAlive, long now,
                         long lastStart, long lastRestart) {
        if (up) return Action.RESET; // 任何应答=活；恢复时计数清零
        int next = fails + 1;
        if (next < FAIL_THRESHOLD) return Action.COUNT;
        // 已达阈值：先看窗口/冷却（拉起后 60s 内的失败可能只是 python 还在起，不判死）
        boolean inStartupWindow = now - lastStart < RESTART_COOLDOWN_MS;
        boolean cooling = now - lastRestart < RESTART_COOLDOWN_MS;
        if (inStartupWindow || cooling) return Action.SKIP;
        // 阈值到达且不在窗口：进程存活=挂起形态（简报口径的重启触发条件）；
        // 进程消失=正常死亡，重启无对象，交既有拉起链
        if (!procAlive) return Action.SKIP;
        return Action.RESTART;
    }


    /** 面板拉起确认（startPanel 3s TCP 探测 OK）：启动观察。 */
    public static void notePanelUp(Context ctx) {
        lastStartAttemptAt = System.currentTimeMillis();
        start(ctx);
    }

    /** 面板拉起失败/未确认（startPanel false 路径）：同样启动观察，把窗口计在途。 */
    public static void notePanelStartFailed(Context ctx) {
        lastStartAttemptAt = System.currentTimeMillis();
        start(ctx);
    }

    /** 预留收口点（vc53 未接线）：仅当面板生命周期改为跟引擎停机链时调用——vc52 分层
     *  口径面板跟 APP 不跟引擎，stop() 停引擎不停面板，看门狗继续盯。 */
    public static void notePanelStop() {
        Thread t = wd;
        wd = null;
        if (t != null) t.interrupt();
    }

    private static synchronized void start(final Context ctx) {
        if (wd != null && wd.isAlive()) return; // 单飞，可重入
        wd = new Thread(new Runnable() { @Override public void run() {
            int fails = 0;
            try { Thread.sleep(INTERVAL_MS); } catch (InterruptedException ie) { return; }
            while (!Thread.currentThread().isInterrupted()) {
                boolean up = probePanel();
                boolean procAlive = panelProcAlive();
                long now = System.currentTimeMillis();
                Action a = decide(fails, up, procAlive, now, lastStartAttemptAt, lastRestartAt);
                switch (a) {
                    case RESET:
                        if (fails >= FAIL_THRESHOLD) {
                            EngineLog.append(ctx, "[panel-wd] 3091 恢复应答（此前连续失败 "
                                    + fails + " 次，未达重启）");
                        }
                        fails = 0;
                        break;
                    case COUNT:
                        fails++;
                        if (fails == 1) {
                            EngineLog.append(ctx, "[panel-wd] 3091 HTTP 探活失败 #1"
                                    + "（进程存活=" + procAlive + "；TCP backlog 代答不计活，"
                                    + "复用 vc49 ② HTTP 口径）");
                        }
                        break;
                    case SKIP:
                        fails++;
                        EngineLog.append(ctx, "[panel-wd] 连续失败 " + fails
                                + " 次但处启动窗/冷却期或进程已消失（进程存活=" + procAlive
                                + "），跳过重启，计数保留");
                        break;
                    case RESTART:
                        EngineLog.append(ctx, "[panel-wd] 判定面板挂起（3091 HTTP 连续 "
                                + (fails + 1) + " 次失败 × " + (INTERVAL_MS / 1000) + "s"
                                + "，进程仍存活=lost-wakeup 形态）→ 重启面板 proot"
                                + "（reapOrphanPanelProcs+startPanel）");
                        restartPanel(ctx);
                        lastRestartAt = System.currentTimeMillis();
                        fails = 0;
                        break;
                }
                watchTtsBridge(ctx); // vc85 ⑦：每轮顺带副盯 TTS 桥（不抢面板看门主责）
                watchAsrBridge(ctx); // 2026-12-22：每轮顺带副盯 ASR 8737（引擎重启自动拉回）
                try { Thread.sleep(INTERVAL_MS); } catch (InterruptedException ie) { return; }
            }
        } }, "panel-watchdog");
        wd.setDaemon(true);
        wd.start();
        EngineLog.append(ctx, "[panel-wd] 看门狗启动（每 " + (INTERVAL_MS / 1000)
                + "s 探 3091 HTTP，连续 " + FAIL_THRESHOLD + " 次失败且进程存活→重启面板 proot"
                + "；vc85 ⑦ 副盯 TTS 桥 " + TTS_PORT + "，连续 " + TTS_FAIL_THRESHOLD
                + " 次失败→触发 rootfs 拉起钩子）");
    }

    // ---- vc85 ⑦：TTS 桥副盯（每 30s 一轮，复用看门狗线程，零新线程零新唤醒源）----
    /**
     * TTS 桥 52123 探活与自愈：连续 {@link #TTS_FAIL_THRESHOLD} 次 /health 不通且已过
     * 启动窗/冷却期 → 触发 rootfs 内拉起钩子（launcher.py run() 开头的
     * _tts_bridge_bootstrap 同款幂等语义：经 proot 只跑拉起钩子，桥脚本自身单实例守卫
     * 兜重复）。任何失败只落日志，绝不影响面板看门主链。
     * <p>为什么是"触发钩子"而不是 APP 侧直接 nohup python3：桥脚本/python/site-packages
     * 全在 rootfs 内，APP 侧没有可执行对（python3 是 rootfs 内路径）；且 launcher.py
     * 钩子已带哨兵防抖+脚本存在性检查+start_new_session 脱树，语义现成。</p>
     */
    static void watchTtsBridge(Context ctx) {
        boolean alive = probeTtsBridge();
        if (alive) {
            if (ttsFails >= TTS_FAIL_THRESHOLD) {
                EngineLog.append(ctx, "[panel-wd] TTS 桥 " + TTS_PORT + " 恢复应答（此前连续失败 "
                        + ttsFails + " 次）");
            }
            if (ttsHealRounds > 0) {
                // 案6b③：显性告警解除（此前 N 轮拉起无效，桥活了自动重拉恢复常态）
                EngineLog.append(ctx, "[panel-wd][告警解除] TTS 桥已恢复（此前 " + ttsHealRounds
                        + " 轮拉起无效）——自动重拉恢复常态");
            }
            ttsFails = 0;
            ttsHealRounds = 0;
            return;
        }
        long now = System.currentTimeMillis();
        // 启动窗（刚拉起不久）与冷却期（刚触发过拉起）内的失败不累计，防启动慢被误判
        if (now - lastTtsHealAt < TTS_STARTUP_WINDOW_MS
                || now - lastTtsHealAt < TTS_HEAL_COOLDOWN_MS) return;
        ttsFails++;
        if (ttsFails == 1) {
            EngineLog.append(ctx, "[panel-wd] TTS 桥 " + TTS_PORT + " /health 探活失败 #1");
            return;
        }
        if (ttsFails < TTS_FAIL_THRESHOLD) return;
        EngineLog.append(ctx, "[panel-wd] 判定 TTS 桥死（" + TTS_PORT + " 连续 " + ttsFails
                + " 次失败 × " + (INTERVAL_MS / 1000) + "s）→ 触发 rootfs 拉起钩子"
                + "（launcher.py _tts_heal_bridge 语义：诊断→清 stale→拉→实探）");
        boolean launched = triggerTtsHeal(ctx);
        lastTtsHealAt = System.currentTimeMillis();
        ttsFails = 0;
        ttsHealRounds++;
        EngineLog.append(ctx, "[panel-wd] TTS 桥拉起钩子触发" + (launched ? "完成（20s 启动窗内"
                + "失败不累计，下轮复探" : "失败（python/proot 不可用？下轮冷却后再试）"));
        // 案6b③（08:38 起空转 50 分钟教训）：同因连续 heal 无效 → 显性告警态，不再
        // 静默循环。告警=boot_log FAIL 级一行（面板/取证可见），真因看钩子日志尾
        // （--tts-heal 现在实探回报+秒死 traceback 进 EngineLog）。桥恢复自动解除。
        if (ttsHealRounds >= TTS_HEAL_ALARM_ROUNDS) {
            BootLogFeed.fail("[panel-wd][告警] TTS 桥连续 " + ttsHealRounds
                    + " 轮拉起无效（52123 仍不通）——停自动重拉转人工。真因看 EngineLog "
                    + "[vc85⑦] 行 out= 尾，常见=缺依赖（pip 补 attrs/aiohttp）或脚本异常；"
                    + "修复后桥恢复本告警自动解除");
        }
    }

    /** TTS 桥 /health 真实 HTTP 探活（200=活；超时/拒连=死；复用 vc49 ②口径）。 */
    static boolean probeTtsBridge() {
        try {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                    new java.net.URL("http://127.0.0.1:" + TTS_PORT + "/health").openConnection();
            c.setConnectTimeout(HTTP_TIMEOUT_MS);
            c.setReadTimeout(HTTP_TIMEOUT_MS);
            int code = c.getResponseCode();
            c.disconnect();
            return code == 200;
        } catch (Exception e) {
            return false;
        }
    }

    /** 触发 rootfs 内 TTS 拉起钩子：一次性 proot 跑 launcher.py 的 bootstrap 入口。
     *  实现走 EngineManager 既有"proot 执行 rootfs 内命令"通道（同款 python 路径与
     *  env -i 口径）；失败静默返回 false，交下轮冷却重试。 */
    static boolean triggerTtsHeal(Context ctx) {
        try {
            return EngineManager.runRootfsTtsHeal(ctx);
        } catch (Throwable t) {
            return false;
        }
    }

    // ---- 2026-12-22：ASR 服务副盯（8737）——引擎重启后 ASR 自动拉回。 ----
    /** ASR 服务端口（voice-freehands 免提语音，proot 共享网络栈，APP 侧可达）。 */
    static final int ASR_PORT = 8737;
    /** ASR 连续失败阈值：30s 周期 × 3 次 ≈ 90s 判死（对齐 TTS 桥口径）。 */
    static final int ASR_FAIL_THRESHOLD = 3;
    /** ASR 拉起冷却：60s 内不重复拉（对齐 TTS_HEAL_COOLDOWN_MS，防风暴）。 */
    static final long ASR_HEAL_COOLDOWN_MS = 60_000L;
    /** ASR 启动预算：拉起后给 python import + 模型加载的窗口（期间失败不累计）。 */
    static final long ASR_STARTUP_WINDOW_MS = 30_000L;
    /** 同因连续拉起无效的告警轮数阈值（对齐 TTS_HEAL_ALARM_ROUNDS）。 */
    static final int ASR_HEAL_ALARM_ROUNDS = 4;
    private static volatile int asrFails = 0;
    private static volatile int asrHealRounds = 0;
    private static volatile long lastAsrHealAt = 0;

    /** ASR 8737 副盯：每轮跟 watchTtsBridge 同款判定——连续 3 次 /health 失败且已过
     *  冷却 → 触发 rootfs 拉起钩子（launcher.py --asr-heal 幂等语义）。任何失败只落
     *  日志，绝不影响面板看门主链。 */
    static void watchAsrBridge(Context ctx) {
        boolean alive = probeAsrBridge();
        if (alive) {
            if (asrFails >= ASR_FAIL_THRESHOLD) {
                EngineLog.append(ctx, "[panel-wd] ASR " + ASR_PORT + " 恢复应答（此前连续失败 "
                        + asrFails + " 次）");
            }
            if (asrHealRounds > 0) {
                EngineLog.append(ctx, "[panel-wd][告警解除] ASR 已恢复（此前 " + asrHealRounds
                        + " 轮拉起无效）——自动重拉恢复常态");
            }
            asrFails = 0;
            asrHealRounds = 0;
            return;
        }
        long now = System.currentTimeMillis();
        if (now - lastAsrHealAt < ASR_STARTUP_WINDOW_MS
                || now - lastAsrHealAt < ASR_HEAL_COOLDOWN_MS) return;
        asrFails++;
        if (asrFails == 1) {
            EngineLog.append(ctx, "[panel-wd] ASR " + ASR_PORT + " /health 探活失败 #1");
            return;
        }
        if (asrFails < ASR_FAIL_THRESHOLD) return;
        EngineLog.append(ctx, "[panel-wd] 判定 ASR 死（" + ASR_PORT + " 连续 " + asrFails
                + " 次失败 × " + (INTERVAL_MS / 1000) + "s）→ 触发 rootfs 拉起钩子"
                + "（launcher.py --asr-heal：诊断→清 stale→拉→实探）");
        boolean launched = triggerAsrHeal(ctx);
        lastAsrHealAt = System.currentTimeMillis();
        asrFails = 0;
        asrHealRounds++;
        EngineLog.append(ctx, "[panel-wd] ASR 拉起钩子触发" + (launched ? "完成（30s 启动窗内"
                + "失败不累计，下轮复探" : "失败（python/proot 不可用？下轮冷却后再试）"));
        if (asrHealRounds >= ASR_HEAL_ALARM_ROUNDS) {
            BootLogFeed.fail("[panel-wd][告警] ASR 连续 " + asrHealRounds
                    + " 轮拉起无效（8737 仍不通）——停自动重拉转人工。真因看 EngineLog "
                    + "[asr-heal] 行 out= 尾（脚本/模型加载异常）；修复后恢复本告警自动解除");
        }
    }

    /** ASR /health 真实 HTTP 探活（200=活；超时/拒连=死；同 probeTtsBridge 口径）。 */
    static boolean probeAsrBridge() {
        try {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                    new java.net.URL("http://127.0.0.1:" + ASR_PORT + "/health").openConnection();
            c.setConnectTimeout(HTTP_TIMEOUT_MS);
            c.setReadTimeout(HTTP_TIMEOUT_MS);
            int code = c.getResponseCode();
            c.disconnect();
            return code == 200;
        } catch (Exception e) {
            return false;
        }
    }

    /** 触发 rootfs 内 ASR 拉起钩子：一次性 proot 跑 launcher.py --asr-heal（幂等）。 */
    static boolean triggerAsrHeal(Context ctx) {
        try {
            return EngineManager.runRootfsAsrHeal(ctx);
        } catch (Throwable t) {
            return false;
        }
    }

    /** 真实 HTTP 探活（vc49 ②口径）：任何 HTTP 应答（含 401）=活；超时/拒连=死。
     *  @return true=面板活。 */
    static boolean probePanel() {
        try {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                    new java.net.URL("http://127.0.0.1:" + PANEL_PORT + "/").openConnection();
            c.setConnectTimeout(HTTP_TIMEOUT_MS);
            c.setReadTimeout(HTTP_TIMEOUT_MS);
            int code = c.getResponseCode(); // 401/200/任何 HTTP 应答都算活
            c.disconnect();
            return code > 0;
        } catch (Exception e) {
            return false;
        }
    }

    /** 面板进程存活判据（挂起≠消失）：cmdline 含 launcher.py 且自家 uid（environ 可读
     *  且含 AY_SELF_MODE=1——与 reapOrphanPanelProcs 同判据；environ 只有同 uid 可读，
     *  DSH-Go 的 3081 宿主面板进程天然豁免，绝不误判）。只读 /proc，不发信号。 */
    static boolean panelProcAlive() {
        try {
            File procDir = new File("/proc");
            String[] pids = procDir.list();
            if (pids == null) return false;
            for (String p : pids) {
                if (!p.matches("\\d+")) continue;
                try {
                    byte[] cb = java.nio.file.Files.readAllBytes(
                            new File("/proc/" + p + "/cmdline").toPath());
                    if (!new String(cb, "UTF-8").contains("launcher.py")) continue;
                    byte[] eb;
                    try {
                        eb = java.nio.file.Files.readAllBytes(
                                new File("/proc/" + p + "/environ").toPath());
                    } catch (Throwable perm) {
                        continue; // 非自家 uid：读不到 environ=豁免（他家面板不算我们的活账）
                    }
                    if (new String(eb, "UTF-8").contains("AY_SELF_MODE=1")) return true;
                } catch (Throwable ignore) { }
            }
        } catch (Throwable ignore) { }
        return false;
    }

    /** vc53 c)：面板进程强收（冻结态专用）。SIGTERM 对 ptrace-stop 的 tracee 不可达
     *  （tracer 死锁收不到事件、无法转发），proot 本体又忽略 SIGTERM（manifest stop
     *  fallback 口径）——升级链：SIGTERM（非冻结态优雅退）→ 800ms → 存活 SIGKILL；
     *  面板 libproot（cmdline 含 libproot.so + panel/launcher.py bind 标记=面板 proot
     *  独有，引擎 proot 的 cmdline vc53 起已不含 launcher.py）直接 SIGKILL。
     *  红线：自家 uid 判据同 reapOrphanPanelProcs（environ 可读+AY_SELF_MODE=1）；
     *  引擎 proot/DSH-Go 全家绝不误伤。 */
    static void killPanelProcs() {
        // 第一击：SIGTERM（对非冻结面板=优雅退出，走 --kill-on-exit 正常收口）
        sweepPanelPids(false);
        try { Thread.sleep(800); } catch (InterruptedException ie) { }
        // 第二击：SIGKILL 幸存面板 python（冻结态 SIGTERM 收不到，只能硬收）
        sweepPanelPids(true);
        // 第三击：面板 libproot 本体 SIGKILL（proot 忽略 SIGTERM；tracer 死锁时
        // --kill-on-exit 链路同样收不到刀，SIGKILL tracer 后 tracee 脱管续跑→
        // 已被前两击清掉，残者由下一轮 sweep 兜底）
        try {
            File procDir = new File("/proc");
            String[] pids = procDir.list();
            if (pids != null) {
                for (String p : pids) {
                    if (!p.matches("\\d+")) continue;
                    try {
                        byte[] cb = java.nio.file.Files.readAllBytes(
                                new File("/proc/" + p + "/cmdline").toPath());
                        String cmd = new String(cb, "UTF-8");
                        if (!cmd.contains("libproot.so")) continue;
                        if (!cmd.contains("panel/launcher.py")) continue; // 面板 proot 独有 bind 源标记
                        android.system.Os.kill(Integer.parseInt(p),
                                android.system.OsConstants.SIGKILL);
                    } catch (Throwable ignore) { }
                }
            }
        } catch (Throwable ignore) { }
        try { Thread.sleep(500); } catch (InterruptedException ie) { }
    }

    /** 面板 python 扫杀一轮（term=false 用 SIGKILL）。判据=reapOrphanPanelProcs 同款。 */
    private static void sweepPanelPids(boolean hard) {
        try {
            File procDir = new File("/proc");
            String[] pids = procDir.list();
            if (pids == null) return;
            for (String p : pids) {
                if (!p.matches("\\d+")) continue;
                try {
                    byte[] cb = java.nio.file.Files.readAllBytes(
                            new File("/proc/" + p + "/cmdline").toPath());
                    if (!new String(cb, "UTF-8").contains("launcher.py")) continue;
                    byte[] eb;
                    try {
                        eb = java.nio.file.Files.readAllBytes(
                                new File("/proc/" + p + "/environ").toPath());
                    } catch (Throwable perm) {
                        continue; // 非自家 uid=绝不碰
                    }
                    if (!new String(eb, "UTF-8").contains("AY_SELF_MODE=1")) continue;
                    android.system.Os.kill(Integer.parseInt(p), hard
                            ? android.system.OsConstants.SIGKILL
                            : android.system.OsConstants.SIGTERM);
                } catch (Throwable ignore) { }
            }
        } catch (Throwable ignore) { }
    }

    /** 重启动作：先强收冻结面板（SIGTERM→SIGKILL 升级链+面板 proot 本体），再走 vc52
     *  既有链 startPanel 拉新（其内置 reapOrphanPanelProcs 作残者兜底）。同步调用
     *  （看门狗线程内），失败只记日志。 */
    static void restartPanel(Context ctx) {
        try {
            killPanelProcs();
            File rootfs = EngineManager.rootfsDir(ctx); // vc53：复用权威 rootfs 路径（RuntimeExtractor 常量）
            boolean ok = EngineManager.startPanelForWatchdog(ctx, rootfs);
            EngineLog.append(ctx, "[panel-wd] 面板重启 " + (ok ? "完成（3091 3s 探测 OK）"
                    : "未确认（3091 不通；下一轮探活继续盯）"));
        } catch (Throwable t) {
            EngineLog.append(ctx, "[panel-wd] 面板重启异常: " + t.getClass().getSimpleName()
                    + (t.getMessage() == null ? "" : (": " + t.getMessage())));
        }
    }
}
