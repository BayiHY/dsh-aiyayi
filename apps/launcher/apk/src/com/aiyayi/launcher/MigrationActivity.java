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
    private int selected = -1;
    private List<JSONObject> instances = new ArrayList<>();
    private boolean busy = false;

    private Handler ui;
    private String panelPort = "3091"; // vc42 ④：自家面板优先（3081 是旧世界，APP 内零可达）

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
        migrateBtn.setEnabled(false);
        migrateBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { showAuthSheet(); }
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

        setContentView(page);
        detect();
    }

    // ==================== ① 检测 ====================

    private void detect() {
        status("检测本机已有 DSH 实例…");
        listCard.removeAllViews();
        new Thread(new Runnable() { @Override public void run() {
            String body = null;
            String err = null;
            for (int attempt = 0; attempt < 2 && body == null; attempt++) {
                try {
                    body = httpGet("http://127.0.0.1:" + panelPort + "/api/migrate/instances", 4000);
                } catch (Exception e) { err = e.getMessage(); }
                if (body == null) try { Thread.sleep(800); } catch (InterruptedException ie) { return; }
            }
            final String fbody = body;
            final String ferr = err;
            ui.post(new Runnable() { @Override public void run() { renderInstances(fbody, ferr); } });
        } }, "mig-detect").start();
    }

    private void renderInstances(String body, String err) {
        if (body == null) {
            // 降级口径：3081 不可达=如实显示未检测到，绝不错报
            status("未检测到可迁移实例（管理面板不可达：" + safe(err) + "）", RED);
            return;
        }
        try {
            JSONObject o = new JSONObject(body);
            if (!o.optBoolean("ok")) {
                status("检测失败：" + o.optString("error", "未知"), RED);
                return;
            }
            instances.clear();
            org.json.JSONArray arr = o.optJSONArray("instances");
            long best = -1;
            for (int i = 0; i < (arr == null ? 0 : arr.length()); i++) {
                JSONObject inst = arr.getJSONObject(i);
                if (!inst.optBoolean("exists")) continue;
                instances.add(inst);
                if (inst.optLong("bytes", 0) > best) { best = inst.optLong("bytes", 0); selected = i; }
            }
            if (instances.isEmpty()) {
                status("未检测到可迁移实例（/root 下无 .dsh* 目录）", SUB);
                return;
            }
            buildList();
            // r10：迁移源语义标注（自测版=从生产面板导入）
            String sem = o.optString("source_semantics", "");
            status("检测到 " + instances.size() + " 个可导入实例" + (sem.isEmpty() ? "" : "（" + sem + "）")
                    + "，已默认选中内容最多者；确认后点「迁移」", GREEN);
        } catch (Exception e) {
            status("解析失败：" + e.getClass().getSimpleName(), RED);
        }
    }

    private void buildList() {
        listCard.removeAllViews();
        TextView cap = new TextView(this);
        cap.setText("选择要迁移的实例");
        cap.setTextColor(FG); cap.setTextSize(14); cap.setTypeface(Typeface.DEFAULT_BOLD);
        listCard.addView(cap);
        for (int i = 0; i < instances.size(); i++) {
            JSONObject in = instances.get(i);
            final int idx = i;
            StringBuilder line = new StringBuilder();
            String home = in.optString("home", "?");
            line.append(home.endsWith(".dsh2") || home.endsWith(".dsh") ? home.substring(home.lastIndexOf('/')) : home);
            line.append("  ·  ").append(fmtBytes(in.optLong("bytes", 0)));
            line.append("  ·  插件 ").append(in.optInt("plugins", 0));
            line.append("  ·  配置 ").append(in.optInt("config_files", 0));
            org.json.JSONArray ports = in.optJSONArray("engine_ports");
            if (ports != null && ports.length() > 0) {
                try { line.append("  ·  端口 ").append(ports.join(",")); } catch (Exception ignore) {}
            } else {
                line.append("  ·  引擎未运行"); // vc36：空列表=归属不到端口，如实显示（vc35 误显示 3080）
            }
            String fp = in.optString("credentials_fingerprint", null);
            if (fp != null) line.append("\n凭证指纹 ").append(fp).append("…（值零读取）");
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

    private void showAuthSheet() {
        if (busy || selected < 0 || selected >= instances.size()) return;
        JSONObject inst = instances.get(selected);
        LinearLayout sheet = new LinearLayout(this);
        sheet.setOrientation(LinearLayout.VERTICAL);
        sheet.setBackgroundColor(CARD);
        int p = dp(16);
        sheet.setPadding(p, p, p, p);

        TextView h = new TextView(this);
        h.setText("授权迁移");
        h.setTextColor(FG); h.setTextSize(16); h.setTypeface(Typeface.DEFAULT_BOLD);
        sheet.addView(h);

        TextView src = mkSub("来源：" + inst.optString("home", "?"));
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

        TextView note = mkSub("凭证值全程不经 API 展示/落日志（只见指纹）；打包在管理面板（3093）侧完成，"
                + "传输只在本机内存通道（APP external dir / 127.0.0.1）。");
        sheet.addView(note);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        Button cancel = btn("取消", SUB);
        cancel.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { ((android.view.ViewGroup) sheet.getParent()).removeView(sheet); }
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
        phase("pack", "run", "触发管理面板打包（mig_pack pack）");
        final MigrationActivity self = this;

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
                if (port > 1024 && port != 3093) return String.valueOf(port);
            } catch (Exception ignore) { }
        }
        return "3093";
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
