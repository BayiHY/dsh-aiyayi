package com.aiyayi.launcher;

import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONObject;

import java.io.File;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;

/**
 * v0.6.0-alpha vc35：B 批迁移独立原生页（控制台「📦 迁移」磁贴 aiyayi://migrate 进，
 * 同 ADB 页模式——UI 戒律：迁移功能=独立原生页，不许悬浮控件）。
 *
 * 五步交互（李浩定稿）：
 *   ① 检测（自动，进页即扫 3081 /api/migrate/instances；3081 不可达降级=
 *      「未检测到可迁移实例」文案，绝不错报）
 *   ② 实例列表（单选；默认选中=内容最多者，bytes 近似估）
 *   ③ 用户选择 → ④ 点「迁移」→ 授权屏（一次点按，明示读取范围：凭证/插件配置/
 *      模型配置/补丁/账号态；不含会话历史）
 *   ⑤ 全自动迁移：打包（3081 run/status 轮询）→ 传输（包已在 APP external dir=零拷；
 *      缺失走 3081 HTTP 兜底）→ 落位（MigImporter staging+幂等 apply）→ 依赖安装
 *      （标志位+守卫脚本，引擎下次拉起先 pnpm install）
 *   → 完成：[拉起环境] 带家当拉起（EngineManager.start，孤儿接管幂等）。
 *
 * 红线：凭证值零展示（实例列表只显示指纹前16位）；主线程零网络零解包（全 worker 线程）；
 * 不 pm install；不碰 3080/3082/52123。
 */
public class MigrationActivity extends Activity {
    private static final int BG = Color.parseColor("#101623");
    private static final int CARD = Color.parseColor("#182031");
    private static final int FG = Color.parseColor("#E6EAF2");
    private static final int SUB = Color.parseColor("#8A93A6");
    private static final int GREEN = Color.parseColor("#3DDC84");
    private static final int RED = Color.parseColor("#FF5C5C");
    private static final int ACCENT = Color.parseColor("#4C8DFF");
    private static final int WARN = Color.parseColor("#E8B34B");

    // 授权屏清单（口径=产品需求 C 段；不含会话历史）
    private static final String[] AUTH_ITEMS = {
            "登录凭证（.credentials.yaml / keys.env，API 只见指纹不见值）",
            "插件配置（profiles 两 profile 五件：cordis/patch/package/lock/workspace）",
            "模型配置（cordis.patch.yml 内模型路由段）",
            "补丁与 overlay（/etc/dsh-app、/opt/dsh-app 四件+auth/phone）",
            "账号态（channel-pack 三件 / openai-gateway）",
    };
    private static final String NOT_MIGRATED =
            "不含：会话历史 sessions/ · 语音模型 speech-to-text/ · node_modules（现场重装）";

    // 阶段行 key：打包→传输→落位→依赖安装
    private static final String[] PHASES = {"pack", "transfer", "place", "deps"};

    private LinearLayout phaseRows;          // 阶段行容器（进行中才显示）
    private final TextView[] phaseTv = new TextView[4];
    private TextView statusLine;             // 顶部状态行
    private LinearLayout listCard;           // 实例列表容器
    private Button migrateBtn;
    private Button launchBtn;
    private TextView logTail;                // 滚动细分行（进度/结果摘要）
    private TextView debugRaw;               // p7 诊断：扫描原文 + 解析结果（ Sally 定位 3080 漏列）
    private int selected = -1;
    private List<JSONObject> instances = new ArrayList<>();
    private boolean busy = false;
    private boolean hotfixBusy = false;      // vc39 面板热修防重入（导入中再点拒绝）
    // vc40 ⑦：深链 auto_run 二段确认——深链属外部可拉起面（任意 APP 可
    // am start -d aiyayi://panel-hotfix?run=1），改写面板活件必须有真人确认闸
    //（对齐迁移主链授权屏口径：明示将改写哪些件 → 用户点头才动手）。
    private boolean hotfixConfirmPending = false;
    private android.app.AlertDialog hotfixConfirmDialog;
    private Button hotfixBtn;                // vc39 面板热修按钮
    private Button hotfixRestoreBtn;         // vc39 恢复官方版按钮
    private TextView hotfixStatus;           // vc39 热修状态行（对齐 TTS 磁贴：按钮+状态行+日志尾）

    private Handler ui;
    private String panelPort = String.valueOf(PortRegistry.LEGACY_PANEL_FALLBACK); // 自家面板优先（统一口径）

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window w = getWindow();
        if (w != null) { w.setStatusBarColor(BG); w.setNavigationBarColor(BG); }
        ui = new Handler(Looper.getMainLooper());
        panelPort = readPanelPort();

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(BG);
        int pad = dp(16);
        root.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("迁移（老实例 → 本机自带环境）");
        title.setTextColor(FG);
        title.setTextSize(20);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setPadding(0, dp(4), 0, dp(10));
        root.addView(title);

        statusLine = mkSub("");
        root.addView(statusLine);

        // p7 诊断区：扫描原文 + 解析结果（定位 3080 漏列；不敏感，就几行）
        debugRaw = mkSub("调试：等待扫描…");
        debugRaw.setTextSize(10);
        debugRaw.setTextColor(SUB);
        debugRaw.setPadding(0, dp(2), 0, dp(6));
        root.addView(debugRaw);

        listCard = card();
        root.addView(listCard);

        // 阶段行（默认隐藏）
        phaseRows = card();
        phaseRows.setVisibility(View.GONE);
        for (int i = 0; i < PHASES.length; i++) {
            TextView t = mkSub("· " + phaseName(PHASES[i]) + "：待开始");
            t.setTag(PHASES[i]);
            phaseTv[i] = t;
            phaseRows.addView(t);
        }
        root.addView(phaseRows);

        logTail = mkSub("");
        logTail.setPadding(0, dp(8), 0, 0);
        root.addView(logTail);

        ScrollView scroll = new ScrollView(this);
        LinearLayout inner = new LinearLayout(this);
        inner.setOrientation(LinearLayout.VERTICAL);
        inner.addView(root);
        scroll.addView(inner);

        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setBackgroundColor(BG);
        page.setPadding(pad, pad, pad, pad);
        page.addView(new TextView(this)); // spacer 顶层占位（title 在 root 里，此处补布局兼容）
        page.removeViewAt(0);
        page.addView(scroll, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));

        migrateBtn = btn("迁移", ACCENT);
        migrateBtn.setEnabled(true); // fix7：不再依赖扫描——无实例走本地包模式
        migrateBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { onMigrateClicked(); }
        });
        LinearLayout btnRow = new LinearLayout(this);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);
        btnRow.addView(migrateBtn, row(1f));
        launchBtn = btn("拉起环境", GREEN);
        launchBtn.setEnabled(false);
        launchBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { launchEngine(); }
        });
        btnRow.addView(launchBtn, row(1f));
        page.addView(btnRow);

        Button back = btn("返回", SUB);
        back.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { finish(); }
        });
        page.addView(back);

        // ==================== vc39 面板热修区（2026-12-07 面板热修常态化，李浩拍板） ====================
        // 对齐 TTS 磁贴先例（commit 0fad9a3）交互口径：按钮 + 状态行 + 日志尾。
        // 主口=本页按钮；副口=aiyayi://panel-hotfix 深链（两口共用 runPanelHotfix 一条链）。
        LinearLayout hotfixCard = new LinearLayout(this);
        hotfixCard.setOrientation(LinearLayout.VERTICAL);
        hotfixCard.setBackgroundColor(CARD);
        int hp = dp(12);
        hotfixCard.setPadding(hp, hp, hp, hp);
        TextView hTitle = mkSub("面板热修（launcher.py / 图标 → 免重编 APK）");
        hTitle.setTextColor(FG); hTitle.setTextSize(15); hTitle.setTypeface(Typeface.DEFAULT_BOLD);
        hotfixCard.addView(hTitle);
        hotfixStatus = mkSub("");
        hotfixCard.addView(hotfixStatus);
        LinearLayout hotfixRow = new LinearLayout(this);
        hotfixRow.setOrientation(LinearLayout.HORIZONTAL);
        hotfixBtn = btn("面板热修（导入热修包）", ACCENT);
        hotfixRestoreBtn = btn("恢复官方版", WARN);
        hotfixBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { onPanelHotfixClicked(); }
        });
        hotfixRestoreBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { onPanelHotfixRestoreClicked(); }
        });
        hotfixRow.addView(hotfixBtn, row(1f));
        hotfixRow.addView(hotfixRestoreBtn, row(1f));
        hotfixCard.addView(hotfixRow);
        page.addView(hotfixCard);
        refreshHotfixState();

        // vc39：aiyayi://panel-hotfix?run=1 深链直达=开页后弹确认闸（vc40 ⑦：深链属
        // 外部可拉起面，改写面板活件必须真人点头；按钮主口不弹此闸——按钮本身就是
        // 确认动作）。确认后才跑导入（runPanelHotfix）。
        if ("1".equals(getIntent() == null ? null : getIntent().getStringExtra("auto_run"))) {
            hotfixStatus.post(new Runnable() { @Override public void run() {
                if (!hotfixBusy) showHotfixConfirmGate("deep-link");
            }});
        }

        setContentView(page);
        detect();
    }

    // ==================== ① 检测 ====================

    // ==================== ① 检测（APK 自带 libadb 直连手机原生 adbd，shell 读 /proc）====================

    // adb shell 命令：只输出 node bin.js web 引擎进程的 PID + 端口 + 是否 ai.patch。
    // 末尾哨兵 __AY_PROC_EOF__：shell() 读取循环可能漏掉最后一行（3080 稳定排在末尾），
    // 有哨兵即证明命令跑完且末尾已读到；detect 见到哨兵才采信，否则重试一次。
    private static final String ADB_EOF = "__AY_PROC_EOF__";
    private static final String ADB_PROC_CMD =
            "for p in /proc/[0-9]*; do c=$(tr '\\0' ' ' < $p/cmdline 2>/dev/null); "
            + "case \"$c\" in /opt/node/bin/node*lib/bin.js*web*--port*) "
            + "echo \"$p: $(echo \"$c\" | grep -o -- '--port [0-9]*' | head -1) "
            + "$(echo \"$c\" | grep -o 'ai.patch' | head -1)\";; esac; done 2>/dev/null; "
            + "echo " + ADB_EOF;

    /** 用 APK 自带 libadb 连手机原生 127.0.0.1:5555，shell 读 /proc/*\/cmdline 发现引擎实例。
     *  3090/3092 自家引擎 proot 内可读但 3080/3082 原生进程只有 adbd 视角能读——所以走 adb。 */
    private void detect() {
        status("经 adb 检测本机 DSH 实例（读原生 /proc/cmdline，只探不改）…");
        listCard.removeAllViews();
        // fix6（李浩 00:12 拍板"90秒的时限也去掉"）：全链彻底无超时——connect 无超时、
        // echo 试探无超时、shell 无超时、整体无兜底。扫描线程想跑多久跑多久，握手/读流
        // 自然完成或自然失败，没有任何主动杀流的地方。代价（已拍板认）：连接永远建不起
        // 来时页面停在"等待扫描…"——这正是实验要的形态。
        new Thread(new Runnable() { @Override public void run() {
            try {
                // 单次扫描不足以采信：adbd 提前关流会截掉末行（3080 恒排末尾）。
                // 固定扫两次按端口取并集；串行、间隔 300ms 给 adbd 喘息。
                String[] r1 = scanOnce();
                try { Thread.sleep(300); } catch (InterruptedException ie) { /* 继续第二次 */ }
                String[] r2 = scanOnce();
                final String out1 = r1[0], fail1 = r1[1];
                final String out2 = r2[0], fail2 = r2[1];

                if (out1 == null && out2 == null) {
                    // 两次都失败：debugRaw 回填现场，状态行走错误分支（无"超时"失败类型）
                    ui.post(new Runnable() { @Override public void run() {
                        debugRaw.setText(scanBlock(1, null, fail1) + "\n" + scanBlock(2, null, fail2));
                    } });
                    final boolean connFail = (fail1 != null && fail1.startsWith("connect"))
                            && (fail2 != null && fail2.startsWith("connect"));
                    final String why = (fail2 != null ? fail2 : fail1);
                    ui.post(new Runnable() { @Override public void run() {
                        status("adb 读实例失败：" + safe(why)
                                + (connFail ? "（需先在手机调试页配对/授权 adb）" : ""), RED);
                    } });
                    return;
                }
                // 动态识别本环境端口（谁起的面板取谁），传给解析器做 self 标注
                final int selfPort = PortRegistry.selfEnginePort(MigrationActivity.this);
                // 两次结果按端口去重合并（并集）：同端口取首个，单次独有/单次失败剩一次的也收进。
                final org.json.JSONArray merged =
                        mergeByPort(parseAdbProcOutput(out1, selfPort),
                                    parseAdbProcOutput(out2, selfPort));
                // p7 诊断接线：成功失败都回填——摘要行 + 两次原文（失败的那次标异常原文）
                final int rawLines = countDataLines(out1) + countDataLines(out2);
                final String portsSeen = joinedPorts(merged);
                final String fullOut = scanBlock(1, out1, fail1) + "\n" + scanBlock(2, out2, fail2);
                ui.post(new Runnable() { @Override public void run() {
                    debugRaw.setText("扫描原文 " + rawLines + " 行（两次取并集）/ 解析 "
                            + merged.length() + " 个实例（端口: " + portsSeen + "）\n" + fullOut);
                } });
                ui.post(new Runnable() { @Override public void run() { renderInstances(merged, null); } });
            } catch (Throwable t) {
                final String why = t.getClass().getSimpleName()
                        + (t.getMessage() == null ? "" : ": " + t.getMessage());
                ui.post(new Runnable() { @Override public void run() {
                    debugRaw.setText("detect 异常：" + safe(why));
                    status("adb 读实例失败：" + safe(why), RED);
                }});
            }
        } }, "mig-detect-adb").start();
    }

    /**
     * 一次完整扫描——fix5（李浩深夜拍板）：
     *   ① 全链去超时：AdbManager.setTimeout(8s) 已删、shell killer 已删（超时 killer 主动关流
     *      正是 IOException: Stream closed 的直接制造者）；试探/正式 shell 的 ms 参数仅是形参，
     *      内部已无 killer，阻塞到 EOF 为止。整体挂死防护=detect() 的 90s 宽兜底（唯一保留超时）。
     *   ② 优先复用 AdbKeepService 那条 adbConnect()/fallbackLoop 建立的活连接（22:47:36
     *      status.json connected:true 证明它通）：sharedAdb 判活只信 echo 试探（试探不带超时）；
     *      半死时用 connectOnce() 整体重建（保活路径，实测能建起连接）——它内部会 disconnect 旧的。
     *   ③ connectOnce 不可用（未配对/未启用）才退回 connectDirect 全新直连循环。
     * 返回 {原文, null} 或 {null, 错误摘要}；内部吞掉一切异常，不向上抛。
     */
    private String[] scanOnce() {
        // ① 优先复用保活连接：echo 试探判活（不带超时，握手慢慢完成）
        AdbManager shared = AdbKeepService.sharedAdb;
        if (shared != null) {
            try {
                String probe = shared.shell("echo ok", 0);
                if (probe != null && probe.contains("ok")) {
                    String out = shared.shell(ADB_PROC_CMD, 0);
                    if (out == null || !out.contains(ADB_EOF)) {
                        out = shared.shell(ADB_PROC_CMD, 0);  // 哨兵缺失：同一活连接重试一次
                    }
                    return new String[]{out, null};
                }
                // 试探没回 ok（半死/未连）：connectOnce 整体重建——保活路径，22:47 实证通；
                // wantConnection=false 或未配对时它直接返回 false，走 ③ 兜底
            } catch (Throwable ignore) { /* 半死：重建（不断开它，connectOnce 内部自己 disconnect） */ }
            try {
                if (shared.connectOnce() && shared.shell("echo ok", 0) != null
                        && shared.shell("echo ok", 0).contains("ok")) {
                    String out = shared.shell(ADB_PROC_CMD, 0);
                    if (out == null || !out.contains(ADB_EOF)) {
                        out = shared.shell(ADB_PROC_CMD, 0);
                    }
                    return new String[]{out, null};
                }
            } catch (Throwable ignore2) { /* 重建也死：走 ③ 兜底 */ }
        }
        // ② connectOnce 不可用（未配对/未启用/重建失败）：connectDirect 全新直连循环
        String lastErr = "?";
        for (int attempt = 1; attempt <= 3; attempt++) {
            if (attempt > 1) { try { Thread.sleep(500); } catch (InterruptedException ie) { /* 继续 */ } }
            AdbManager adb = new AdbManager(this);
            try {
                boolean ok = adb.connectDirect(PortRegistry.ADB_HOST, PortRegistry.ADB_PORT);
                if (!ok) {
                    lastErr = "connect#" + attempt + ":" + adb.status().lastError;
                    continue;
                }
                // AUTH 握手确认：轻量试探流（无超时，慢慢等）；半死连接在这里暴露，重建重试
                String probe = adb.shell("echo ok", 0);
                if (probe == null || !probe.contains("ok")) {
                    lastErr = "probe#" + attempt + ":auth-not-ready";
                    continue;
                }
                String out = adb.shell(ADB_PROC_CMD, 0);
                if (out == null || !out.contains(ADB_EOF)) {
                    out = adb.shell(ADB_PROC_CMD, 0);  // 哨兵缺失：同一活连接重试一次
                }
                return new String[]{out, null};
            } catch (Throwable t) {
                lastErr = "attempt#" + attempt + ":" + t.getClass().getSimpleName()
                        + (t.getMessage() == null ? "" : ": " + t.getMessage());
            } finally {
                // 每次尝试结束拆掉本次 transport——绝不把半死连接带进下一次尝试
                try { adb.disconnectTransport(); } catch (Exception ignore) {}
            }
        }
        return new String[]{null, lastErr};
    }

    /** 诊断原文块：成功=标记行+原文；失败=第 N 次扫描失败+异常原文（成功失败都回填 debugRaw）。 */
    private static String scanBlock(int n, String out, String err) {
        if (out != null) return "—— 第 " + n + " 次扫描 ——\n" + out;
        return "—— 第 " + n + " 次扫描失败：" + (err == null ? "?" : err);
    }

    /** 解析 adb shell 输出：每行 "/proc/20592: --port 3080 " → JSONObject(port,pid,role,node_modules_root,exists)。
     *  角色/本环境标识/node_modules 根全从 PortRegistry 单一口径取，selfPort 动态注入。 */
    private static org.json.JSONArray parseAdbProcOutput(String out, int selfPort) {
        org.json.JSONArray arr = new org.json.JSONArray();
        if (out == null) return arr;
        java.util.Set<String> seen = new java.util.HashSet<>();
        for (String line : out.split("\\r?\\n")) {
            line = line.trim();
            if (!line.startsWith("/proc/")) continue;
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            String pid = line.substring("/proc/".length(), colon).trim();
            if (!pid.matches("\\d+")) continue;
            String rest = line.substring(colon + 1).trim();
            java.util.regex.Matcher pm = java.util.regex.Pattern
                    .compile("--port\\s+(\\d+)").matcher(rest);
            if (!pm.find()) continue;
            String port = pm.group(1);
            if (!seen.add(port)) continue;   // 同端口多进程只取首个（PID 层去重）
            boolean aiPatch = rest.contains("ai.patch");
            String role = PortRegistry.roleOf(port, selfPort);  // 单一口径：动态 self + 固定语义表
            JSONObject o = new JSONObject();
            try {
                o.put("port", port);
                o.put("pid", Integer.parseInt(pid));
                o.put("role", role);
                o.put("exists", true);
                o.put("port_ai_patch", aiPatch);
                o.put("data_source", "adb-shell:/proc/cmdline");
                o.put("node_modules_root", PortRegistry.nodeModulesRootOf(port));
                o.put("is_self", PortRegistry.ROLE_SELF.equals(role));
            } catch (Exception ignore) {}
            arr.put(o);
        }
        return arr;
    }

    /** 两次扫描按端口取并集：同端口只保留首次出现的实例，某次独有的端口也收进。
     *  目的=单次 adbd 提前关流截掉末行（3080）时，另一次抓到即可补上。 */
    private static org.json.JSONArray mergeByPort(org.json.JSONArray a, org.json.JSONArray b) {
        org.json.JSONArray merged = new org.json.JSONArray();
        java.util.Set<String> seen = new java.util.HashSet<>();
        org.json.JSONArray[] both = {a, b};
        for (org.json.JSONArray src : both) {
            if (src == null) continue;
            for (int i = 0; i < src.length(); i++) {
                try {
                    JSONObject o = src.getJSONObject(i);
                    String port = o.optString("port", "");
                    if (port.isEmpty() || !seen.add(port)) continue;  // 按端口去重
                    merged.put(o);
                } catch (Exception ignore) {}
            }
        }
        return merged;
    }

    /** 数一次扫描原文里的真实数据行（/proc/ 开头），用于诊断摘要（哨兵/空行不计）。 */
    private static int countDataLines(String out) {
        if (out == null) return 0;
        int n = 0;
        for (String line : out.split("\\r?\\n")) {
            if (line.trim().startsWith("/proc/")) n++;
        }
        return n;
    }

    /** 把解析出的端口拼成 "3080,3081,3090" 形式，用于诊断摘要行。 */
    private static String joinedPorts(org.json.JSONArray arr) {
        StringBuilder sb = new StringBuilder();
        if (arr == null) return "";
        for (int i = 0; i < arr.length(); i++) {
            try {
                String p = arr.getJSONObject(i).optString("port", "");
                if (p.isEmpty()) continue;
                if (sb.length() > 0) sb.append(",");
                sb.append(p);
            } catch (Exception ignore) {}
        }
        return sb.toString();
    }

    private void renderInstances(org.json.JSONArray arr, String err) {
        instances.clear();
        int pick = -1;
        try {
            for (int i = 0; i < (arr == null ? 0 : arr.length()); i++) {
                JSONObject inst = arr.getJSONObject(i);
                if (!inst.optBoolean("exists")) continue;
                instances.add(inst);
                // self 本环境列出来但默认不选它作迁移源（统一口径：非源=self）
                String role = inst.optString("role", "");
                if (PortRegistry.isMigrationSource(role) && pick < 0) pick = i;
            }
        } catch (Exception e) {
            status("解析失败：" + e.getClass().getSimpleName(), RED);
            return;
        }
        selected = pick;
        if (instances.isEmpty()) {
            status("未检测到可迁移实例（adb /proc/cmdline 无 node 引擎进程）"
                    + (err == null ? "" : "：" + safe(err)), SUB);
            return;
        }
        buildList();
        status("检测到 " + instances.size() + " 个实例（实时进程身份：端口/PID/补丁集；"
                + "私有目录字段 adb 读不到，不冒充完整卡片）"
                + (selected >= 0 ? "，已默认选中首个可迁移实例" : "（仅本环境，无迁移源）")
                + "；确认后点「迁移」", GREEN);
    }

    private void buildList() {
        listCard.removeAllViews();
        TextView cap = new TextView(this);
        cap.setText("选择要迁移的实例");
        cap.setTextColor(FG); cap.setTextSize(14); cap.setTypeface(Typeface.DEFAULT_BOLD);
        listCard.addView(cap);
        // selftest-adb：明确口径——只展示 adb shell 实时读到的进程身份，私有目录字段读不到不冒充。
        TextView srcNote = new TextView(this);
        srcNote.setText("实时进程身份（adb shell 读原生 /proc/cmdline）：端口·PID·角色·补丁佐证；"
                + "私有目录 bytes/插件/配置凭证 adb 无权限，不展示");
        srcNote.setTextColor(WARN); srcNote.setTextSize(10);
        srcNote.setPadding(0, dp(2), 0, dp(6));
        listCard.addView(srcNote);
        for (int i = 0; i < instances.size(); i++) {
            JSONObject in = instances.get(i);
            final int idx = i;
            StringBuilder line = new StringBuilder();
            String home = in.optString("home", "");
            String role = in.optString("role", "");
            String port = in.optString("port", "");
            // 实时字段优先展示：端口 + PID + 角色
            if (!port.isEmpty()) line.append("端口 ").append(port);
            else if (!home.isEmpty()) line.append(home.endsWith(".dsh2") || home.endsWith(".dsh")
                    ? home.substring(home.lastIndexOf('/')) : home);
            else line.append("?");
            if (in.has("pid")) line.append("  ·  PID ").append(in.optInt("pid"));
            if (!role.isEmpty()) line.append("  ·  ").append(roleLabel(role));
            if (PortRegistry.ROLE_SELF.equals(role)) line.append("（★本环境·非迁移源）");
            if (in.has("port_ai_patch")) {
                line.append(in.optBoolean("port_ai_patch") ? "\n  AI 引擎(ai.patch)" : "\n  面板/桥类(无 ai.patch)");
            }
            String root = in.optString("node_modules_root", "");
            if (!root.isEmpty()) line.append("\n  node_modules: ").append(root);
            String ds = in.optString("data_source", "");
            if (!ds.isEmpty()) line.append("\n  来源: ").append(ds);
            TextView row = new TextView(this);
            row.setText(line.toString());
            row.setTextSize(13);
            row.setPadding(dp(10), dp(10), dp(10), dp(10));
            row.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) { selected = idx; paintSelection(); }
            });
            row.setTag("inst-" + i);
            listCard.addView(row);
        }
        paintSelection();
        migrateBtn.setEnabled(true);
    }

    /** 角色中文显示（单一口径：只区分 self，其余中性"引擎"，不贴固定身份标签）。 */
    private static String roleLabel(String role) {
        if (PortRegistry.ROLE_SELF.equals(role)) return "本环境/self";
        return "引擎";
    }

    private void paintSelection() {
        for (int i = 0; i < instances.size(); i++) {
            View row = listCard.findViewWithTag("inst-" + i);
            if (row instanceof TextView) {
                boolean sel = (i == selected);
                ((TextView) row).setTextColor(sel ? ACCENT : FG);
                ((TextView) row).setTypeface(null, sel ? Typeface.BOLD : Typeface.NORMAL);
                row.setBackgroundColor(sel ? Color.parseColor("#22304a") : CARD);
            }
        }
    }

    // ==================== ④ 授权屏（一次点按） ====================

    /**
     * fix7：迁移入口分流——列表有选中实例走实例模式（照旧）；
     * 列表空/扫描挂死走**本地包模式**（授权屏文案注明，startMigration 分支导入）。
     */
    // ==================== vc39 面板热修（主口=本页按钮，副口=aiyayi://panel-hotfix） ====================

    /** 热修状态行刷新：包在位情况 + 标记态（对齐 TTS 磁贴状态行口径）。 */
    private void refreshHotfixState() {
        try {
            File[] pack = MigImporter.locatePanelHotfixPack(this);
            boolean active = MigImporter.panelHotfixActive(this);
            String s;
            if (pack != null) {
                s = "热修包在位：" + pack[0].getName()
                        + (active ? "（热修已生效中）" : "（待导入）");
            } else {
                s = "无热修包（放 aiyayi-panel-hotfix-*.tar.gz + .manifest.json 到 APP 目录）"
                        + (active ? "｜热修已生效中" : "");
            }
            hotfixStatus.setText(s);
            hotfixStatus.setTextColor(active ? GREEN : SUB);
        } catch (Throwable t) {
            hotfixStatus.setText("热修状态读取失败：" + t.getClass().getSimpleName());
            hotfixStatus.setTextColor(RED);
        }
    }

    private void onPanelHotfixClicked() {
        if (hotfixBusy) { status("面板热修进行中，忽略重复点击", WARN); return; }
        // vc40 ⑦：按钮主口=用户亲手点，本身就是确认，直接跑（触发源记 UI）。
        runPanelHotfix("UI");
    }

    /** vc40 ⑦：深链 auto_run 的确认闸（对齐迁移主链授权屏口径）——明示将改写的
     *  panel/ 件，用户点「确认导入」才真跑；取消=只开页不动面板。深链是外部可拉起
     *  面（任意 APP am start 可达），改写活件必须有真人点头这道闸。 */
    private void showHotfixConfirmGate(final String triggerSource) {
        if (hotfixConfirmPending) return; // 防重复弹
        hotfixConfirmPending = true;
        // 预读包成分给确认文案（读失败也照弹——闸门不依赖预览成功）
        String preview;
        try {
            File[] pack = MigImporter.locatePanelHotfixPack(this);
            if (pack == null) {
                preview = "未找到热修包（需 aiyayi-panel-hotfix-*.tar.gz + 同名 .manifest.json）";
            } else {
                org.json.JSONObject m = new org.json.JSONObject(new String(
                        java.nio.file.Files.readAllBytes(pack[1].toPath()), "UTF-8"));
                StringBuilder names = new StringBuilder();
                org.json.JSONArray farr = m.optJSONArray("files");
                if (farr != null) for (int i = 0; i < farr.length(); i++) {
                    String n = farr.getJSONObject(i).optString("tar", "");
                    if (n.startsWith("panel/")) names.append(names.length() == 0 ? "" : "、").append(n);
                }
                preview = "包：" + pack[0].getName()
                        + (names.length() == 0 ? "\n（无 panel/ 成员，导入会被拒）"
                                               : "\n将改写：" + names);
            }
        } catch (Throwable t) {
            preview = "包成分预读失败：" + t.getClass().getSimpleName() + "（导入时仍会全面校验）";
        }
        final String msg = "深链触发的面板热修需确认（触发源=" + triggerSource + "）。\n"
                + preview + "\n\n导入会改写面板部署件并自动重启面板，确认执行？";
        hotfixConfirmDialog = new android.app.AlertDialog.Builder(this)
                .setTitle("面板热修确认")
                .setMessage(msg)
                .setPositiveButton("确认导入", new android.content.DialogInterface.OnClickListener() {
                    @Override public void onClick(android.content.DialogInterface d, int w) {
                        hotfixConfirmPending = false;
                        runPanelHotfix("deep-link");
                    }
                })
                .setNegativeButton("取消", new android.content.DialogInterface.OnClickListener() {
                    @Override public void onClick(android.content.DialogInterface d, int w) {
                        hotfixConfirmPending = false;
                        hotfixStatus.setText("深链热修已取消（未导入；可手点按钮执行）");
                        hotfixStatus.setTextColor(SUB);
                        log("深链热修确认闸：用户取消", WARN);
                    }
                })
                .setOnCancelListener(new android.content.DialogInterface.OnCancelListener() {
                    @Override public void onCancel(android.content.DialogInterface d) {
                        hotfixConfirmPending = false;
                    }
                })
                .show();
    }

    /** 深链入口（aiyayi://panel-hotfix）：MainActivity 冷启/热路由调。
     *  APP 未在前台时：系统分发 intent 进 MainActivity（onCreate/onNewIntent 深链兜底），
     *  由 MainActivity 分发；本方法只在前台路由命中时被调。 */
    static void startForHotfix(android.content.Context ctx) {
        android.content.Intent it = new android.content.Intent(ctx, MigrationActivity.class);
        if (!(ctx instanceof android.app.Activity)) {
            it.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
        }
        ctx.startActivity(it);
    }

    /** 热修主链（worker 线程）：定位包 → MigImporter.importPack（panel/
     *  族映射+全套安全语义） → 状态回报 → 停面板 → startPanel 重启（新 launcher.py
     *  bind 生效；startPanel 内置热修闸门保住热修件不被 assets 回灌）。
     *  防重入：hotfixBusy 原子闸（按钮与深链两口共用）。
     *  vc40 A2/⑦：triggerSource 进黑匣子（deep-link/UI/other）——07:10 两条非本人
     *  触发的 skippedSame 现场悬案，下次一眼看清谁在触发。 */
    private void runPanelHotfix(String triggerSource) {
        hotfixBusy = true;
        hotfixBtn.setEnabled(false);
        hotfixStatus.setText("热修：定位包…");
        hotfixStatus.setTextColor(ACCENT);
        final MigrationActivity self = this;
        new Thread(new Runnable() { @Override public void run() {
            boolean okFlag = false;
            try {
                final File[] pack = MigImporter.locatePanelHotfixPack(self);
                ui.post(new Runnable() { @Override public void run() {
                    if (pack == null) {
                        hotfixStatus.setText("未找到热修包：需 aiyayi-panel-hotfix-*.tar.gz"
                                + " + 同名 .manifest.json 在 APP external dir");
                        hotfixStatus.setTextColor(RED);
                    }
                }});
                if (pack == null) return;

                org.json.JSONObject manifest =
                        new org.json.JSONObject(new String(
                                java.nio.file.Files.readAllBytes(pack[1].toPath()), "UTF-8"));
                // panel/ 成分预览（授权屏口径：明示将改写哪些面板件）
                java.util.List<String> panelNames = new ArrayList<>();
                org.json.JSONArray farr = manifest.optJSONArray("files");
                if (farr != null) for (int i = 0; i < farr.length(); i++) {
                    String n = farr.getJSONObject(i).optString("tar", "");
                    if (n.startsWith("panel/")) panelNames.add(n);
                }
                if (panelNames.isEmpty()) {
                    ui.post(new Runnable() { @Override public void run() {
                        hotfixStatus.setText("包内无 panel/ 成员（不是面板热修包，拒绝）");
                        hotfixStatus.setTextColor(RED);
                    }});
                    return;
                }
                final String preview = "热修导入：" + panelNames.size() + " 件 → "
                        + joinTail(panelNames);
                ui.post(new Runnable() { @Override public void run() {
                    hotfixStatus.setText(preview);
                }});

                // 导入（总包 sha256 + 逐成员 sha256 + staging + 幂等 + mode 全保留）
                MigImporter.Progress cb = new MigImporter.Progress() {
                    @Override public void on(String phase, String detail, int pct) {
                        if ("place".equals(phase) || "verify".equals(phase)) {
                            final String d = detail;
                            ui.post(new Runnable() { @Override public void run() {
                                hotfixStatus.setText("热修：" + d);
                            }});
                        }
                    }
                };
                final MigImporter.Result r = MigImporter.importPack(
                        self, pack[0], manifest, cb, triggerSource);
                okFlag = r.ok && r.panelApplied > 0;
                final String msg;
                if (r.ok && r.panelApplied > 0) {
                    msg = "热修落位 " + r.panelApplied + " 件 ✓ "
                            + (r.panelAppliedDetail.isEmpty() ? "" : "（" + r.panelAppliedDetail + "）")
                            + "——重启面板生效";
                } else if (r.ok) {
                    msg = "包无 panel/ 件落位（same/被拒计数见日志尾）";
                } else {
                    msg = "热修失败：" + r.error + (r.errorFiles.isEmpty() ? "" : "｜" + r.errorFiles);
                }
                final boolean logRed = !r.ok;
                ui.post(new Runnable() { @Override public void run() {
                    hotfixStatus.setText(msg);
                    hotfixStatus.setTextColor(logRed ? RED : GREEN);
                    log(msg, logRed ? RED : GREEN);
                }});

                // 成功 → 既有重启链生效（PanelWatchdog.restartPanel 同款：kill→startPanel，
                // startPanel 热修闸门保住热修件）
                if (okFlag) {
                    ui.post(new Runnable() { @Override public void run() {
                        hotfixStatus.setText("热修已落位，正在重启面板…");
                    }});
                    PanelWatchdog.restartPanel(self);
                    ui.post(new Runnable() { @Override public void run() {
                        hotfixStatus.setText("热修已落位 ✓ 面板已重启（新 launcher.py 生效；"
                                + "「恢复官方版」可随时还原）");
                        hotfixStatus.setTextColor(GREEN);
                        refreshHotfixState();
                    }});
                }
            } catch (Throwable t) {
                final String em = "热修异常：" + t.getClass().getSimpleName()
                        + (t.getMessage() == null ? "" : (": " + t.getMessage()));
                ui.post(new Runnable() { @Override public void run() {
                    hotfixStatus.setText(em);
                    hotfixStatus.setTextColor(RED);
                    log(em, RED);
                }});
            } finally {
                hotfixBusy = false;
                ui.post(new Runnable() { @Override public void run() {
                    hotfixBtn.setEnabled(true);
                    refreshHotfixState();
                }});
            }
        }}).start();
    }

    private void onPanelHotfixRestoreClicked() {
        if (hotfixBusy) { status("面板热修进行中，忽略重复点击", WARN); return; }
        hotfixBusy = true;
        hotfixBtn.setEnabled(false);
        hotfixRestoreBtn.setEnabled(false);
        final MigrationActivity self = this;
        new Thread(new Runnable() { @Override public void run() {
            try {
                ui.post(new Runnable() { @Override public void run() {
                    hotfixStatus.setText("恢复官方版：停面板 → assets 回灌 → 重启…");
                    hotfixStatus.setTextColor(ACCENT);
                }});
                PanelWatchdog.killPanelProcs(); // 先停面板：bind 释放后部署件可写
                final String err = MigImporter.clearPanelHotfix(self); // 清标记+回灌 assets
                PanelWatchdog.restartPanel(self);                       // 再拉起（官方版生效）
                final String msg = err == null
                        ? "已恢复 APK 内置官方版面板 ✓"
                        : "恢复失败：" + err + "（面板已重启；assets 将在下次拉起回灌）";
                ui.post(new Runnable() { @Override public void run() {
                    hotfixStatus.setText(msg);
                    hotfixStatus.setTextColor(err == null ? GREEN : RED);
                    log(msg, err == null ? GREEN : RED);
                    refreshHotfixState();
                }});
            } catch (Throwable t) {
                final String em = "恢复异常：" + t.getClass().getSimpleName();
                ui.post(new Runnable() { @Override public void run() {
                    hotfixStatus.setText(em); hotfixStatus.setTextColor(RED); log(em, RED);
                }});
            } finally {
                hotfixBusy = false;
                ui.post(new Runnable() { @Override public void run() {
                    hotfixBtn.setEnabled(true);
                    hotfixRestoreBtn.setEnabled(true);
                }});
            }
        }}).start();
    }

    /** 面板热修预览用：前 3 件 + 省略。 */
    private static String joinTail(List<String> names) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < names.size() && i < 3; i++) {
            if (i > 0) sb.append(", ");
            sb.append(names.get(i));
        }
        if (names.size() > 3) sb.append(" 等 ").append(names.size()).append(" 件");
        return sb.toString();
    }

    private void onMigrateClicked() {
        if (busy) return;
        if (selected >= 0 && selected < instances.size()) {
            showAuthSheet();   // 实例模式：照旧
        } else {
            showAuthSheet(null);  // 本地包模式：无实例也放行
        }
    }

    private void showAuthSheet() {
        showAuthSheet(instances.get(selected));
    }

    private void showAuthSheet(JSONObject inst) {
        busy = true;
        boolean localPackMode = (inst == null);
        LinearLayout sheet = new LinearLayout(this);
        sheet.setOrientation(LinearLayout.VERTICAL);
        sheet.setBackgroundColor(CARD);
        int p = dp(16);
        sheet.setPadding(p, p, p, p);

        TextView h = new TextView(this);
        h.setText("授权迁移");
        h.setTextColor(FG); h.setTextSize(16); h.setTypeface(Typeface.DEFAULT_BOLD);
        sheet.addView(h);

        TextView src = mkSub(localPackMode
                ? "来源：实例扫描不可用（adb 扫描后台进行中/未出结果），将从本地迁移包导入"
                + "（aiyayi-mig-pack-最新包对）"
                : ("来源：" + inst.optString("home", "?")));
        sheet.addView(src);

        TextView cap = mkSub("将读取以下内容（只读源侧，打包后落入本机自带环境）：");
        cap.setTextColor(WARN);
        sheet.addView(cap);
        for (String item : AUTH_ITEMS) {
            TextView t = mkSub("· " + item);
            sheet.addView(t);
        }
        TextView notIn = mkSub(NOT_MIGRATED);
        sheet.addView(notIn);

        TextView note = mkSub(localPackMode
                ? "本地包模式：直接用 APP external dir 里最新的 aiyayi-mig-pack-*.tar.gz"
                + " + .manifest.json（MigImporter 校验+staging+幂等 apply）。"
                : ("凭证值全程不经 API 展示/落日志（只见指纹）；打包在管理面板（3093）侧完成，"
                + "传输只在本机内存通道（APP external dir / 127.0.0.1）。"));
        sheet.addView(note);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        Button cancel = btn("取消", SUB);
        cancel.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                ((android.view.ViewGroup) sheet.getParent()).removeView(sheet);
                busy = false;  // fix7：取消解锁
            }
        });
        row.addView(cancel, row(1f));
        Button go = btn("授权并开始迁移", GREEN);
        go.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                ((android.view.ViewGroup) sheet.getParent()).removeView(sheet);
                startMigration();
            }
        });
        row.addView(go, row(1f));
        sheet.addView(row);

        android.app.Dialog dlg = new android.app.Dialog(this);
        dlg.setContentView(sheet);
        dlg.getWindow().setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(BG));
        dlg.show();
    }

    // ==================== ⑤ 全自动迁移 ====================

    private void startMigration() {
        busy = true;
        migrateBtn.setEnabled(false);
        migrateBtn.setText("迁移"); // vc36：重跑入口统一文案（完成态改过「重新迁移」）
        phaseRows.setVisibility(View.VISIBLE);
        final MigrationActivity self = this;

        // fix7：无实例选中=本地包模式——跳过 3081 打包链，直接 locateNewestPack 本地导入。
        if (selected < 0 || selected >= instances.size()) {
            phase("pack", "run", "实例扫描不可用：本地包模式（aiyayi-mig-pack-最新对）");
            new Thread(new Runnable() { @Override public void run() {
                try {
                    File[] pair = MigImporter.locateNewestPack(self);
                    if (pair == null) {
                        ui.post(new Runnable() { @Override public void run() {
                            failAt("pack", "本地无迁移包（external dir 无 aiyayi-mig-pack-*.tar.gz"
                                    + " + .manifest.json 对）");
                        }});
                        return;
                    }
                    final File tar = pair[0];
                    JSONObject manifest;
                    try {
                        manifest = new JSONObject(readSmall(pair[1]));
                    } catch (Exception me) {
                        final String why = me.getClass().getSimpleName() + " " + safe(me.getMessage());
                        ui.post(new Runnable() { @Override public void run() {
                            failAt("pack", "manifest 解析失败：" + why);
                        }});
                        return;
                    }
                    final long pkBytes = tar.length();
                    final String pkgName = tar.getName();
                    ui.post(new Runnable() { @Override public void run() {
                        phase("pack", "ok", "本地包就绪 " + pkgName + " (" + fmtBytes(pkBytes) + ")");
                        phase("transfer", "ok", "传输就绪（包已在 APP external dir=零拷）");
                    } });
                    MigImporter.Progress cb = new MigImporter.Progress() {
                        @Override public void on(String ph2, String detail, int pct) {
                            ui.post(new Runnable() { @Override public void run() {
                                phase("place", "run", detail + "  " + pct + "%");
                            } });
                        }
                    };
                    MigImporter.Result r = MigImporter.importPack(self, tar, manifest, cb);
                    lastResult = r;
                    if (!r.ok) {
                        failAt("place", "落位失败：" + r.error);
                        return;
                    }
                    final MigImporter.Result fr = r;
                    ui.post(new Runnable() { @Override public void run() {
                        phase("place", "ok", "落位完成：" + (fr.firstMigration ? "首迁模式 · " : "再迁模式 · ")
                                + "新写 " + fr.membersApplied
                                + " · 一致跳过 " + fr.membersSkippedSame
                                + (fr.firstMigration
                                    ? " · 首迁覆盖 " + fr.membersFirstOverwrite
                                    : " · 目标更新拒 " + fr.membersSkippedNewer));
                        if (fr.firstMigration && fr.membersFirstOverwrite > 0)
                            log("首迁覆盖（原件已备份 *.pre-mig-bak-<ts>）：" + fr.firstOverwriteDetail, WARN);
                        if (!fr.firstMigration && fr.membersSkippedNewer > 0)
                            log("幂等保护命中（目标比包内新，未覆盖）：" + fr.conflictsDetail, WARN);
                        if (!fr.errorFiles.isEmpty()) log("坏件（未落位）：" + fr.errorFiles, RED);
                        refreshDepsLine();
                        finishOk();
                    } });
                } catch (final Exception e) {
                    ui.post(new Runnable() { @Override public void run() {
                        failAt("pack", "本地包导入异常：" + e.getClass().getSimpleName()
                                + " " + safe(e.getMessage()));
                    }});
                }
            } }, "mig-localpack").start();
            return;
        }

        phase("pack", "run", "触发管理面板打包（mig_pack pack）");

        new Thread(new Runnable() { @Override public void run() {
            try {
                // ---- 阶段① 打包：POST run → 轮询 status 至 done/error ----
                String runResp = httpPost("http://127.0.0.1:" + panelPort + "/api/migrate/run", "{}", 8000);
                JSONObject run = new JSONObject(runResp);
                if (!run.optBoolean("ok") && !run.optBoolean("busy")) {
                    failPack("打包触发失败：" + run.optString("error", "?"));
                    return;
                }
                long deadline = System.currentTimeMillis() + 330_000L;
                String lastStep = "";
                final String[] statusPkg = new String[]{""};   // status 报的包名（basename，传输阶段精确对表防陈旧包）
                while (System.currentTimeMillis() < deadline) {
                    Thread.sleep(1200);
                    JSONObject st = new JSONObject(httpGet(
                            "http://127.0.0.1:" + panelPort + "/api/migrate/status", 6000))
                            .getJSONObject("state");
                    String ph = st.optString("phase", "idle");
                    String step = st.optString("step", "");
                    if (!step.equals(lastStep)) {
                        lastStep = step;
                        phase("pack", "run", "打包：" + step);
                    }
                    if ("done".equals(ph)) {
                        statusPkg[0] = st.optString("package", "");
                        if (statusPkg[0].contains("/"))
                            statusPkg[0] = statusPkg[0].substring(statusPkg[0].lastIndexOf('/') + 1);
                        final String sha = st.optString("package_sha256", "");
                        final long pkBytes = st.optLong("package_bytes", 0);
                        ui.post(new Runnable() { @Override public void run() { phase("pack", "ok", "打包完成 " + fmtBytes(pkBytes)
                                + "  sha " + (sha.length() > 12 ? sha.substring(0, 12) : sha) + "…"); } });
                        break;
                    }
                    if ("error".equals(ph)) {
                        failPack("打包失败：" + st.optString("error", "?"));
                        return;
                    }
                }
                // ---- 阶段② 传输：external dir 有 status 同名包=零拷；否则 HTTP 兜底拉 ----
                ui.post(new Runnable() { @Override public void run() { phase("transfer", "run", "传输：检查 APP external dir…"); } });
                File tar = null;
                JSONObject manifest = null;
                File[] pair = MigImporter.locateNewestPack(self);
                if (pair != null && !statusPkg[0].isEmpty()
                        && !statusPkg[0].equals(pair[0].getName())) {
                    pair = null; // external dir 的"最新包"不是本次产物 → 走兜底
                }
                if (pair != null) {
                    try {
                        manifest = new JSONObject(readSmall(pair[1]));
                        tar = pair[0];
                    } catch (Exception ignore) { pair = null; }
                }
                if (tar == null || manifest == null) {
                    ui.post(new Runnable() { @Override public void run() { phase("transfer", "run", "external dir 无同名包，走管理面板 HTTP 兜底…"); } });
                    pair = MigImporter.downloadViaPanel(self, panelPort,
                            statusPkg[0].isEmpty() ? null : statusPkg[0]);
                    tar = pair[0];
                    manifest = new JSONObject(readSmall(pair[1]));
                }
                final File fTar = tar;
                final JSONObject fMan = manifest;
                ui.post(new Runnable() { @Override public void run() { phase("transfer", "ok", "传输就绪：" + fTar.getName()
                        + " (" + fmtBytes(fTar.length()) + ")"); } });

                // ---- 阶段③ 落位：MigImporter（校验+staging+幂等 apply）----
                MigImporter.Progress cb = new MigImporter.Progress() {
                    @Override public void on(String ph2, String detail, int pct) {
                        ui.post(new Runnable() { @Override public void run() { phase("place", "run", detail + "  " + pct + "%"); } });
                    }
                };
                MigImporter.Result r = MigImporter.importPack(self, fTar, fMan, cb);
                lastResult = r; // vc37 第4条：重启生效卡判定用
                if (!r.ok) {
                    failAt("place", "落位失败：" + r.error);
                    return;
                }
                final MigImporter.Result fr = r;
                ui.post(new Runnable() { @Override public void run() {
                    phase("place", "ok", "落位完成：" + (fr.firstMigration ? "首迁模式 · " : "再迁模式 · ")
                            + "新写 " + fr.membersApplied
                            + " · 一致跳过 " + fr.membersSkippedSame
                            + (fr.firstMigration
                                ? " · 首迁覆盖 " + fr.membersFirstOverwrite
                                : " · 目标更新拒 " + fr.membersSkippedNewer));
                    if (fr.firstMigration && fr.membersFirstOverwrite > 0)
                        log("首迁覆盖（原件已备份 *.pre-mig-bak-<ts>）：" + fr.firstOverwriteDetail, WARN);
                    if (!fr.firstMigration && fr.membersSkippedNewer > 0)
                        log("幂等保护命中（目标比包内新，未覆盖）：" + fr.conflictsDetail, WARN);
                    if (!fr.errorFiles.isEmpty()) log("坏件（未落位）：" + fr.errorFiles, RED);
                    // vc36：依赖安装阶段行读守卫状态文件（真实判定），无状态=待引擎拉起执行
                    refreshDepsLine();
                    finishOk();
                } });
            } catch (final Exception e) {
                ui.post(new Runnable() { @Override public void run() { failAt("pack", "迁移异常：" + e.getClass().getSimpleName()
                        + " " + safe(e.getMessage())); } });
            }
        } }, "mig-run").start();
    }

    private void failPack(final String msg) {
        ui.post(new Runnable() { @Override public void run() { failAt("pack", msg); } });
    }

    private void failAt(final String phaseKey, final String msg) {
        busy = false;
        phase(phaseKey, "fail", msg);
        status("迁移失败（见阶段行）", RED);
        log(msg, RED);
        if ("pack".equals(phaseKey) || "transfer".equals(phaseKey)) {
            // 打包/传输失败可重试：重新亮「迁移」钮
            migrateBtn.setEnabled(true);
        }
    }

    private void finishOk() {
        busy = false;
        status("✅ 迁移完成。点「拉起环境」带家当启动", GREEN);
        launchBtn.setEnabled(true);
        // vc37：完成态允许重跑——「迁移」钮改「重新迁移」（重进页面语义：重跑检测+
        // 状态清零），不再卡死在完成态；重跑走同一 startMigration（幂等设计）。
        migrateBtn.setText("重新迁移");
        migrateBtn.setEnabled(true);
        // vc37 第4条：引擎已在跑（孤儿接管会复用不重启）→ 落位配置要重启才吃进，
        // 提供确认动作（不自动重启——3082 活会话教训，掌控节奏归用户）。
        maybeShowRestartCard();
    }

    private TextView restartLine;

    /** vc37 第4条：引擎在跑且本轮有实际落位 → 显示「重启引擎使配置生效」确认卡。 */
    private void maybeShowRestartCard() {
        if (lastResult == null || lastResult.ok == false) return;
        long placed = lastResult.membersApplied + lastResult.membersFirstOverwrite;
        if (placed <= 0) return; // 纯幂等重跑零落位：无需重启
        new Thread(new Runnable() { @Override public void run() {
            final boolean up = engineUpProbe();
            if (!up) return; // 引擎没跑：拉起链自己会带新配置，无需提示
            ui.post(new Runnable() { @Override public void run() { addRestartCard(); } });
        } }, "mig-restart-check").start();
    }

    private void addRestartCard() {
        if (restartLine != null) return; // 已在
        restartLine = mkSub("⚠ 引擎正在运行：本轮落位的接线配置（cordis.patch.yml 等）需重启引擎才生效。");
        restartLine.setTextColor(WARN);
        // 插在阶段行之后（列表卡之下）：find phaseRows 的父容器位置
        LinearLayout page = (LinearLayout) phaseRows.getParent();
        int idx = 0;
        for (int i = 0; i < page.getChildCount(); i++) {
            if (page.getChildAt(i) == phaseRows) { idx = i + 1; break; }
        }
        page.addView(restartLine, idx);
        Button rb = btn("重启引擎使配置生效（会断开当前引擎会话）", RED);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.setMargins(0, dp(4), 0, dp(4));
        rb.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { confirmRestart(); }
        });
        page.addView(rb, idx + 1, lp);
    }

    private void confirmRestart() {
        // 一次确认：明示断会话（3082 活会话教训迁到 3090 同样的坑）
        android.app.Dialog dlg = new android.app.Dialog(this);
        LinearLayout sheet = new LinearLayout(this);
        sheet.setOrientation(LinearLayout.VERTICAL);
        sheet.setBackgroundColor(CARD);
        int p = dp(16);
        sheet.setPadding(p, p, p, p);
        TextView h = new TextView(this);
        h.setText("重启引擎？");
        h.setTextColor(FG); h.setTextSize(16); h.setTypeface(Typeface.DEFAULT_BOLD);
        sheet.addView(h);
        TextView msg = mkSub("将停止当前自家环境引擎（3092）并重新拉起：\n"
                + "· 引擎会话会断开（未保存的对话内容请先保存）\n"
                + "· 重启后迁移落位的配置（插件接线/模型路由）才会生效\n"
                + "· pnpm 依赖守卫会在拉起链里自动重跑");
        msg.setTextColor(WARN);
        sheet.addView(msg);
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        Button cancel = btn("取消", SUB);
        cancel.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { dlg.dismiss(); }
        });
        row.addView(cancel, row(1f));
        Button go = btn("停止并重新拉起", RED);
        go.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                dlg.dismiss();
                doRestartEngine();
            }
        });
        row.addView(go, row(1f));
        sheet.addView(row);
        dlg.setContentView(sheet);
        dlg.getWindow().setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(BG));
        dlg.show();
    }

    private MigImporter.Result lastResult; // finishOk 前由调用方赋值

    private void doRestartEngine() {
        busy = true;
        if (restartLine != null) { ((android.view.ViewGroup) restartLine.getParent()).removeView(restartLine); restartLine = null; }
        status("正在停止引擎（3092）…", SUB);
        new Thread(new Runnable() { @Override public void run() {
            EngineManager.stop(self());
            ui.post(new Runnable() { @Override public void run() {
                status("引擎已停。点「拉起环境」重新启动（配置即生效）", GREEN);
                launchBtn.setEnabled(true);
                busy = false;
            } });
        } }, "mig-restart").start();
    }

    private MigrationActivity self() { return this; }

    /** 3090 探活（HTTP 401/200 均算活）。 */
    private static boolean engineUpProbe() {
        try {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                    new URL("http://127.0.0.1:3092/").openConnection();
            c.setConnectTimeout(1500);
            c.setReadTimeout(1500);
            int code = c.getResponseCode();
            c.disconnect();
            return code == 200 || code == 401;
        } catch (Exception e) { return false; }
    }

    /**
     * vc36：依赖安装阶段行读守卫状态文件（.mig-guard-status.json，rootfs 内——
     * APP 侧经 filesDir 直读，proot/3081 不可达故读它的是 APP 不是 3081）。
     * 无文件=守卫未跑过（待引擎拉起执行）；文件内容=phase/pnpm_path/install/fail。
     */
    private void refreshDepsLine() {
        phase("deps", "run", "依赖安装：标志位已落，待引擎拉起执行守卫");
        final MigrationActivity self = this;
        new Thread(new Runnable() { @Override public void run() {
            // 拉起链守卫执行窗口给几秒（拉起后守卫秒级完成/失败）
            for (int i = 0; i < 10; i++) {
                try { Thread.sleep(1500); } catch (InterruptedException ie) { return; }
                String st = readGuardStatus(self);
                if (st != null) {
                    final String s = st;
                    ui.post(new Runnable() { @Override public void run() { paintDeps(s); } });
                    return;
                }
            }
            ui.post(new Runnable() { @Override public void run() {
                phase("deps", "run", "依赖安装：守卫未执行（引擎未拉起；拉起后自动跑，状态文件落 DSH_HOME/.mig-guard-status.json）");
            } });
        } }, "mig-guard-watch").start();
    }

    private void paintDeps(String st) {
        try {
            JSONObject o = new JSONObject(st);
            String install = o.optString("install", "?");
            String path = o.optString("pnpm_path", "?");
            String fail = o.optString("fail", "");
            if ("success".equals(install)) {
                phase("deps", "ok", "依赖安装成功（pnpm 获取路径：" + path + "）");
            } else {
                phase("deps", "fail", "依赖安装失败（pnpm 路径：" + path
                        + (fail.isEmpty() ? "" : "；原因：" + fail) + "）——标志位保留，下次拉起重试");
            }
        } catch (Exception e) {
            phase("deps", "fail", "依赖安装：状态文件解析失败（" + safe(e.getMessage()) + "）");
        }
    }

    private static String readGuardStatus(Context ctx) {
        try {
            File f = new File(ctx.getFilesDir(),
                    "runtime/rootfs/root/.dsh-launch/.mig-guard-status.json");
            if (!f.isFile()) return null;
            byte[] b = java.nio.file.Files.readAllBytes(f.toPath());
            return new String(b, "UTF-8");
        } catch (Exception e) {
            return null;
        }
    }

    // ==================== 完成回调拉起 ====================

    private void launchEngine() {
        launchBtn.setEnabled(false);
        status("拉起环境（先 pnpm install 守卫，再起引擎）…", SUB);
        final MigrationActivity self = this;
        new Thread(new Runnable() { @Override public void run() {
            try {
                EngineManager.start(self,
                        EngineManager.rootfsDir(self), self.getFilesDir());
                ui.post(new Runnable() { @Override public void run() {
                    // vc37（李浩拍板）：拉起完成停留迁移页，就绪态显示「进入管理页」——
                    // 目标=3091 自家环境管理页（管理/进引擎两层分明，入口唯一）。
                    status("✅ 环境已拉起（3092）——迁移的家当已生效", GREEN);
                    showReadyEntry();
                } });
            } catch (final Exception e) {
                ui.post(new Runnable() { @Override public void run() {
                    status("拉起失败：" + safe(e.getMessage()), RED);
                    launchBtn.setEnabled(true);
                } });
            }
        } }, "mig-launch").start();
    }

    private Button readyBtn;

    /** vc37：拉起成功后的就绪态——「进入管理页（3093）」按钮（finish 回主壳载 3091）。 */
    private void showReadyEntry() {
        if (readyBtn != null) return;
        readyBtn = btn("进入管理页（3093）", GREEN);
        readyBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { goReadyPanel(); }
        });
        LinearLayout page = (LinearLayout) phaseRows.getParent();
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.setMargins(0, dp(6), 0, dp(4));
        page.addView(readyBtn, 0, lp); // 置顶显眼位
        // 3091 判活（profile.d 钩子可能慢于引擎）：活之前按钮等待态
        readyBtn.setEnabled(false);
        readyBtn.setText("等待管理页就绪（3093）…");
        new Thread(new Runnable() { @Override public void run() {
            for (int i = 0; i < 40; i++) {   // ≤60s
                try {
                    java.net.Socket s = new java.net.Socket();
                    s.connect(new java.net.InetSocketAddress("127.0.0.1", 3093), 1200);
                    s.close();
                    ui.post(new Runnable() { @Override public void run() {
                        if (readyBtn != null) {
                            readyBtn.setEnabled(true);
                            readyBtn.setText("进入管理页（3093）");
                        }
                    } });
                    return;
                } catch (Exception e) { /* 未起继续等 */ }
                try { Thread.sleep(1500); } catch (InterruptedException ie) { return; }
            }
            ui.post(new Runnable() { @Override public void run() {
                if (readyBtn != null) readyBtn.setText("管理页未起（可稍后再试）");
            } });
        } }, "mig-p91-wait").start();
    }

    /** 进入管理页=结束迁移页回主壳（主壳回前台按 vc37 逻辑载 3091）。 */
    private void goReadyPanel() {
        finish();
    }

    // ==================== UI 小件 ====================

    private void status(String s) { status(s, SUB); }

    private void status(String s, int color) {
        statusLine.setText(s);
        statusLine.setTextColor(color);
    }

    private void phase(String key, String state, String detail) {
        for (TextView t : phaseTv) {
            if (key.equals(t.getTag())) {
                String mark = "run".equals(state) ? "▸" : "ok".equals(state) ? "✓" : "✗";
                int color = "ok".equals(state) ? GREEN : "fail".equals(state) ? RED : ACCENT;
                t.setText(mark + " " + phaseName(key) + "：" + detail);
                t.setTextColor(color);
            }
        }
        if ("fail".equals(state)) log(detail, RED);
    }

    private void log(String s, int color) {
        logTail.setText(s);
        logTail.setTextColor(color);
    }

    private String phaseName(String k) {
        if ("pack".equals(k)) return "打包";
        if ("transfer".equals(k)) return "传输";
        if ("place".equals(k)) return "落位";
        if ("deps".equals(k)) return "依赖安装";
        return k;
    }

    private String readPanelPort() {
        for (String path : new String[]{"/sdcard/1/dsh/panel-port-selftest.json",
                "/storage/emulated/0/1/dsh/panel-port-selftest.json"}) {
            try {
                String s = new String(java.nio.file.Files.readAllBytes(
                        new File(path).toPath()), "UTF-8");
                int port = new JSONObject(s).optInt("port", 0);
                if (port > 1024 && port != PortRegistry.SELF_PANEL_FALLBACK) return String.valueOf(port);
            } catch (Exception ignore) { }
        }
        return String.valueOf(PortRegistry.SELF_PANEL_FALLBACK);
    }

    private static String fmtBytes(long b) {
        if (b >= 1 << 20) return String.valueOf(b >> 20) + "MB";
        if (b >= 1 << 10) return String.valueOf(b >> 10) + "KB";
        return String.valueOf(b) + "B";
    }

    private static String safe(String s) { return s == null ? "" : (s.length() > 120 ? s.substring(0, 120) : s); }

    private String readSmall(File f) throws Exception {
        return new String(java.nio.file.Files.readAllBytes(f.toPath()), "UTF-8");
    }

    // ==================== HTTP（面板本地 API） ====================

    private static String httpGet(String url, int timeoutMs) throws Exception {
        java.net.HttpURLConnection c = (java.net.HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(Math.min(timeoutMs, 5000));
        c.setReadTimeout(timeoutMs);
        int code = c.getResponseCode();
        String body = readStream(code >= 400 ? c.getErrorStream() : c.getInputStream());
        c.disconnect();
        if (code >= 400) throw new Exception("HTTP " + code + ": " + safe(body));
        return body;
    }

    private static String httpPost(String url, String json, int timeoutMs) throws Exception {
        java.net.HttpURLConnection c = (java.net.HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(Math.min(timeoutMs, 5000));
        c.setReadTimeout(timeoutMs);
        c.setRequestMethod("POST");
        c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        c.setDoOutput(true);
        java.io.OutputStream o = c.getOutputStream();
        o.write(json.getBytes("UTF-8"));
        o.flush(); o.close();
        int code = c.getResponseCode();
        String body = readStream(code >= 400 ? c.getErrorStream() : c.getInputStream());
        c.disconnect();
        if (code >= 400) throw new Exception("HTTP " + code + ": " + safe(body));
        return body;
    }

    private static String readStream(java.io.InputStream in) throws Exception {
        if (in == null) return "";
        java.io.ByteArrayOutputStream b = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
        in.close();
        return b.toString("UTF-8");
    }

    // ==================== 控件工厂（AdbActivity 同款） ====================

    private LinearLayout card() {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        c.setBackgroundColor(CARD);
        int p = dp(12);
        c.setPadding(p, p, p, p);
        return c;
    }

    private TextView mkSub(String s) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextColor(SUB);
        t.setTextSize(12);
        t.setPadding(0, dp(2), 0, dp(2));
        return t;
    }

    private Button btn(String label, int color) {
        Button b = new Button(this);
        b.setText(label);
        b.setTextColor(color);
        b.setTextSize(14);
        b.setAllCaps(false);
        b.setBackgroundColor(Color.parseColor("#22304a"));
        return b;
    }

    private LinearLayout.LayoutParams row(float weight) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT, weight);
        lp.setMargins(dp(4), dp(6), dp(4), dp(6));
        return lp;
    }

    private int dp(int v) { return (int) (v * getResources().getDisplayMetrics().density); }
}
