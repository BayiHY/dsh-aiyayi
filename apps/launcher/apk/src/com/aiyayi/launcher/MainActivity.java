package com.aiyayi.launcher;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Build;
import android.content.Intent;
import android.os.Bundle;
import java.io.File;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.Window;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.view.Gravity;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

public class MainActivity extends Activity {
    // vc42 ④（李浩拍板：APP 全面切断 308x 兜底）：面板地址=自家 3091（旧世界 3081 只在
    // Chrome；APP 壳可达页面零 308x 引用）。
    private static final String PANEL_PREFERRED_PORT = "3091";
    // 面板端口动态化适配：先试首选 3091，失败读 panel-port.json 拿实际端口（launcher 随机回退时写入）。
    private static String panelUrl() {
        // v0.5.1 修（诊断 §3①）：launcher 重启竞态窗口读不到 panel-port.json——原实现
        // 读不到直接回落 3081（可能也是错的）。加重试 3 次×1s；仍读不到才回落 3081。
        for (int attempt = 0; attempt < 3; attempt++) {
            for (String path : new String[]{
                    "/sdcard/1/dsh/panel-port.json",
                    "/storage/emulated/0/1/dsh/panel-port.json"}) {
                try {
                    java.io.BufferedReader r = new java.io.BufferedReader(
                            new java.io.FileReader(path));
                    StringBuilder sb = new StringBuilder();
                    String line;
                    while ((line = r.readLine()) != null) sb.append(line);
                    r.close();
                    org.json.JSONObject o = new org.json.JSONObject(sb.toString());
                    int port = o.optInt("port", 0);
                    if (port > 1024 && port != 3091) return "http://127.0.0.1:" + port + "/";
                } catch (Exception ignore) { }
            }
            if (attempt < 2) {
                try { Thread.sleep(1000); } catch (InterruptedException e) { return fallbackPanel(); }
            }
        }
        return fallbackPanel();
    }

    private static String fallbackPanel() {
        return "http://127.0.0.1:" + PANEL_PREFERRED_PORT + "/";
    }
    private WebView mWebView;
    private LinearLayout mErrorView;
    private boolean mLoadedOnce = false;

    @Override
    @SuppressLint("SetJavaScriptEnabled")
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        AppCtx.init(this); // v0.5.0：GuestSetup 的 asset 拷贝需要应用级 Context
        BootLogFeed.init(this); // v0.5.7：拉起日志事件流（面板 /api/boot_log 共享源）
        installCrashGuard();
        Window w = getWindow();
        if (w != null) {
            w.setStatusBarColor(Color.parseColor("#141414"));
            w.setNavigationBarColor(Color.parseColor("#141414"));
        }

        mWebView = new WebView(this);
        mWebView.setLayoutParams(new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        WebSettings s = mWebView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        // v0.5.1 修（诊断 §3③）：iframe 嵌 3082 登录态 cookie 立不住=「DSH 界面无法正常
        // 显示」高概率根因。第三方 cookie + JS + DOM 存储一次配齐（v0.5.0 已有 dom/js，
        // 这里补 cookie 与 hasCookie 确认）。
        android.webkit.CookieManager cm = android.webkit.CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(mWebView, true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        mWebView.setWebChromeClient(new android.webkit.WebChromeClient()); // v0.3.3 积压项：console/弹窗等 chrome 行为支持
        // v0.6.0-alpha：CDP 断言通道——WebContents 远程调试开关（prefs "test/cdp"，
        // 与勿扰屏开关同域；release 不默认开）。chrome devtools 经 localabstract
        // webview_<pid> socket 读副屏 WebView DOM+截图。
        if (getSharedPreferences("test", MODE_PRIVATE).getBoolean("cdp", false)
                || VirtualScreenManager.isEnabled(this)) {
            try {
                android.webkit.WebView.setWebContentsDebuggingEnabled(true);
                EngineLog.append(this, "cdp debug enabled (test switch)");
            } catch (Throwable t) {
                EngineLog.append(this, "cdp enable fail: " + t.getClass().getSimpleName());
            }
        }
        mWebView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                android.net.Uri u = req.getUrl();
                if (u != null && "aiyayi".equals(u.getScheme())) {
                    String host = u.getHost();
                    // 面板→原生桥（v0.5.1：朗读/手机调试入口移入面板控制台页，壳层回归纯净）
                    if ("account".equals(host)) {
                        startActivity(new Intent(MainActivity.this, AccountActivity.class));
                        return true;
                    }
                    if ("read".equals(host)) { // 朗读：instance_url→Chrome（原悬浮钮逻辑）
                        openReadAloud();
                        return true;
                    }
                    if ("adb".equals(host)) { // 手机调试：独立原生页
                        startActivity(new Intent(MainActivity.this, AdbActivity.class));
                        return true;
                    }
                    if ("migrate".equals(host)) { // vc35 B批迁移：独立原生页（控制台磁贴进）
                        startActivity(new Intent(MainActivity.this, MigrationActivity.class));
                        return true;
                    }
                }
                return false; // 面板所有跳转都在壳内打开
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req,
                                        android.webkit.WebResourceError err) {
                // 主文档失败才切错误页，子资源失败忽略
                if (req.isForMainFrame()) showError();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (!mLoadedOnce && url != null && url.startsWith("http://127.0.0.1:")) mLoadedOnce = true;
            }
        });

        mErrorView = buildErrorView();
        mErrorView.setVisibility(View.GONE);

        FrameLayout root = new FrameLayout(this);
        root.addView(mWebView);
        root.addView(mErrorView);
        setContentView(root);
        // v0.5.1 UI 整改（李浩晨间定稿戒律）：悬浮控件全撤（v0.4.2「朗读」钮/v0.4.3「ADB」卡
        // 已删）——朗读入口移面板控制台页（aiyayi://read），ADB 入口=aiyayi://adb 独立原生页。
        // 壳层回归纯净 WebView。

        // v0.2: bring up the resident keep service (FGS) with the panel (design doc 4.2).
        startKeepService();
        requestNotifications();
        requestLegacyStorage(); // v0.5.1：首启主动要存储权限（EngineLog/黑匣子 Download 落点）

        // v0.5.0 环境自举：首次启动（无 rootfs）先进自举引导页，用户点按钮才开跑；
        // 已就绪（rootfs.version 在）→ 检查引擎活性：3090 没跑（覆盖装/杀进程后常态）
        // 给「拉起环境」明显插页（v0.5.4：不自动拉，用户点按钮才开跑）。
        if (!RuntimeExtractor.isInstalled(getFilesDir())) {
            buildBootstrapHome();
            runProbe();
            return;
        }
        new Thread(new Runnable() {
            @Override public void run() {
                boolean up = engineUp();
                if (up) {
                    // v0.5.5：孤儿接管场景——引擎活着、token 已落盘：直接载 3090 token 页，
                    // 不进插页也不空载 3081 面板（那不是自家环境的主页）。
                    String t = EngineManager.token();
                    for (int i = 0; i < 10 && (t == null || t.isEmpty()); i++) {
                        EngineManager.tryOrphanTakeover(MainActivity.this);
                        try { Thread.sleep(500); } catch (InterruptedException e) { return; }
                        t = EngineManager.token();
                    }
                    if (t != null && !t.isEmpty()) {
                        // vc37：孤儿接管恢复——落 3091 管理页（不再直载 3090 token 页，
                        // 入口唯一=管理页「进入 DSH」；3091 未起时探测后回落引擎页）。
                        boolean p91 = false;
                        for (int i = 0; i < 8; i++) {
                            if (panelProbe()) { p91 = true; break; }
                            try { Thread.sleep(1500); } catch (InterruptedException ie) { return; }
                        }
                        final String u = p91 ? "http://127.0.0.1:3091/"
                                : "http://127.0.0.1:3090/?token=" + t;
                        runOnUiThread(new Runnable() {
                            @Override public void run() { mWebView.loadUrl(u); }
                        });
                        return;
                    }
                    return; // 端口活但无 token：交给用户在插页/面板处理，别瞎跳
                }
                if (EngineManager.isRunning()) return; // 正在拉：不打扰
                // v0.5.6 案2 三态判：环境死 + rootfs 完整 + 本次安装后首启 → 自动拉起一次
                //（李浩预期"重装 APP 引擎自动恢复"；只对本机自举环境，绝不滥用到别处）
                if (isFirstLaunchAfterInstall()) {
                    markAutoRelaunchDone();
                    runOnUiThread(new Runnable() {
                        @Override public void run() { if (!isFinishing()) showEngineDown(); }
                    });
                    // 插页就位后直接替用户点一次（带进度提示，等效一键但留取消余地）
                    runOnUiThread(new Runnable() {
                        @Override public void run() { autoTapRelaunch(); }
                    });
                    return;
                }
                // vc44 ④：首启自动拉起一次性用完后，非首启场景走用户开关（默认关）——
                // 开=环境死时也自动替用户点（autoTapRelaunch），关=插页等用户手点。
                // 开关本体在 3091 控制页设置区（launcher.py PAGE，经 /api/config 落盘，
                // APP 侧读 config 同款 panel-port.json 目录文件）。
                if (autoRelaunchEnabled()) {
                    runOnUiThread(new Runnable() {
                        @Override public void run() { if (!isFinishing()) showEngineDown(); }
                    });
                    runOnUiThread(new Runnable() {
                        @Override public void run() { autoTapRelaunch(); }
                    });
                    return;
                }
                runOnUiThread(new Runnable() {
                    @Override public void run() { if (!isFinishing()) showEngineDown(); }
                });
            }
        }, "aiyayi-engine-check").start();

        if (savedInstanceState != null) mWebView.restoreState(savedInstanceState);
        else mWebView.loadUrl(panelUrl());
    }

    /** 3090 引擎可达性（401/200 均算活）。 */
    private static boolean engineUp() {
        try {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                    new java.net.URL("http://127.0.0.1:3090/").openConnection();
            c.setConnectTimeout(1200);
            c.setReadTimeout(1200);
            int code = c.getResponseCode();
            c.disconnect();
            return code == 200 || code == 401;
        } catch (Exception e) { return false; }
    }

    // ---- v0.5.6 案2：安装后首启自动重拉（一次性标记，prefs 持久） ----

    private static final String K_AUTOLAUNCH_VER = "autoLaunchDoneVer";

    /** 本次安装后首启判定：包 versionCode 与标记不一致=新装/升级后首启。 */
    /** vc44 ④：自动拉起开关（默认关）——读 3091 面板 config.json 的 auto_relaunch
     *  键（面板设置区写 /api/config 落盘；APP 侧经 runtime pidfile 同款 rootfs 内路径读）。
     *  读不到/解析失败=关（安全侧）。 */
    private boolean autoRelaunchEnabled() {
        try {
            File f = new File(getFilesDir(),
                    "runtime/rootfs/root/workspace/aiyayi-launcher/config.json");
            if (!f.isFile()) return false;
            String s = new String(java.nio.file.Files.readAllBytes(f.toPath()), "UTF-8");
            return new org.json.JSONObject(s).optBoolean("auto_relaunch", false);
        } catch (Exception e) { return false; }
    }

    private boolean isFirstLaunchAfterInstall() {
        try {
            android.content.SharedPreferences p = getSharedPreferences("engine", MODE_PRIVATE);
            android.content.pm.PackageInfo pi = getPackageManager()
                    .getPackageInfo(getPackageName(), 0);
            return p.getInt(K_AUTOLAUNCH_VER, -1) != pi.versionCode;
        } catch (Exception e) { return false; }
    }

    private void markAutoRelaunchDone() {
        try {
            android.content.pm.PackageInfo pi = getPackageManager()
                    .getPackageInfo(getPackageName(), 0);
            getSharedPreferences("engine", MODE_PRIVATE).edit()
                    .putInt(K_AUTOLAUNCH_VER, pi.versionCode).apply();
        } catch (Exception ignore) {}
    }

    /** v0.5.4：环境未运行插页（运行时就位，只差拉起——明显按钮，不自动拉）。 */
    private void showEngineDown() {
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setGravity(android.view.Gravity.CENTER);
        page.setBackgroundColor(Color.parseColor("#141414"));
        int p = dp(24);
        page.setPadding(p, p, p, p);

        TextView title = new TextView(this);
        title.setText("自家环境未运行");
        title.setTextColor(Color.WHITE);
        title.setTextSize(20);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setGravity(android.view.Gravity.CENTER);
        page.addView(title);

        TextView msg = new TextView(this);
        msg.setText("引擎（127.0.0.1:3090）没在跑——覆盖安装或杀进程后需要重新拉起。\n运行时已就位（流量 0），约 30-60 秒，完成后自动进面板。");
        msg.setTextColor(Color.parseColor("#AAAAAA"));
        msg.setTextSize(13);
        msg.setGravity(android.view.Gravity.CENTER);
        msg.setPadding(0, dp(10), 0, dp(16));
        page.addView(msg);

        final Button go = new Button(this);
        go.setText("拉起环境");
        go.setTextColor(Color.WHITE);
        go.setTextSize(15);
        go.setPadding(0, dp(12), 0, dp(12));
        page.addView(go, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        final TextView st = new TextView(this);
        st.setTextColor(Color.parseColor("#FF5C5C"));
        st.setTextSize(12);
        st.setGravity(android.view.Gravity.CENTER);
        st.setPadding(0, dp(10), 0, 0);
        page.addView(st);

        Button back = new Button(this);
        back.setText("先回主面板");
        back.setTextColor(Color.parseColor("#AAAAAA"));
        back.setTextSize(12);
        back.setBackgroundColor(Color.TRANSPARENT);
        back.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                // v0.5.5 案1 闪退实修：原实现 new FrameLayout 后 addView(mWebView)——插页
                // 已 setContentView 挂过 mWebView，再挂=IllegalStateException
                // "child already has a parent" 进程崩（还连带杀死 token 捕获窗线程=案2断点）。
                // 正确姿势：ContentView 换层=把旧 ContentView 整体摘下换新，WebView 不重复挂。
                android.view.ViewGroup content = findViewById(android.R.id.content);
                android.view.View cur = content.getChildAt(0);
                FrameLayout root = new FrameLayout(MainActivity.this);
                if (cur != mWebView && cur != mErrorView && cur != null) {
                    // 插页在位：先摘插页（它没有复用价值，直接丢弃）
                    content.removeView(cur);
                }
                // WebView/ErrorView 仍挂在某个旧 FrameLayout 里：先从旧父摘下再挂新层
                if (mWebView.getParent() instanceof android.view.ViewGroup) {
                    ((android.view.ViewGroup) mWebView.getParent()).removeView(mWebView);
                }
                if (mErrorView.getParent() instanceof android.view.ViewGroup) {
                    ((android.view.ViewGroup) mErrorView.getParent()).removeView(mErrorView);
                }
                root.addView(mWebView);
                root.addView(mErrorView);
                setContentView(root);
                mWebView.loadUrl(panelUrl());
            }
        });
        page.addView(back);

        go.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { doRelaunch(go, st); }
        });
        setContentView(page);
    }

    /** v0.5.6 案2：安装后首启自动重拉入口（插页就位后替用户点一次，链路同一份）。 */
    private void autoTapRelaunch() {
        // 找到插页上的两个控件直接触发（showEngineDown 刚 setContentView，控件已就绪）
        try {
            android.view.ViewGroup content = findViewById(android.R.id.content);
            android.view.View top = content.getChildAt(0);
            if (top instanceof LinearLayout) {
                LinearLayout pg = (LinearLayout) top;
                // 拉起按钮=第一个 Button（构建顺序：go 在 back 前）
                for (int i = 0; i < pg.getChildCount(); i++) {
                    android.view.View c = pg.getChildAt(i);
                    if (c instanceof Button && "拉起环境".equals(((Button) c).getText().toString())) {
                        c.performClick();
                        return;
                    }
                }
            }
        } catch (Exception ignore) {}
    }

    /** v0.5.6 案4：拉起链逐级状态文案（三行滚动+耗时标注+超时提示），案1 同链统一入口。 */

    private TextView bootTerm;          // 终端风日志区
    private android.widget.ScrollView bootTermScroll;
    private TextView bootElapsed;       // v0.5.10：顶部常驻读秒行
    private long relaunchT0 = 0;        // 读秒起点
    private volatile boolean relaunchTickerOn = false;
    // 顺手项（李浩 2026-11-29 拍板）：手点拉起 120s 异常线自动取证，一次拉起最多触发一次
    private static final int FORENSICS_LINE_MS = 120_000;
    private volatile boolean forensicsDone = false;

    private void doRelaunch(final Button go, final TextView st) {
        go.setEnabled(false);
        st.setVisibility(View.GONE); // 轮播文案退役：终端日志区接管
        BootLogFeed.resetSession();
        BootLogFeed.stage("拉起流程开始（用户点击「拉起环境」）");
        BootLogFeed.feedFromEngineLog(this); // 上一段真日志尾部 20 行打底
        buildTerminalIntoPage((LinearLayout) st.getParent());
        relaunchT0 = System.currentTimeMillis();
        relaunchTickerOn = true;
        forensicsDone = false; // 每次拉起重置（一次拉起最多取证一次）
        final Runnable ticker = new Runnable() {
            @Override public void run() {
                refreshTerminal();
                // v0.5.10：读秒常驻行（完成时定格——relaunchTickerOn=false 后不再刷新）
                if (bootElapsed != null) {
                    bootElapsed.setText("已用时 " + (System.currentTimeMillis() - relaunchT0) / 1000 + "s");
                }
                if (!isFinishing() && relaunchTickerOn) {
                    bootTerm.postDelayed(this, 500);
                }
            }
        };
        bootTerm.post(ticker);
        // 顺手项：120s 异常线自动取证线程（复用 smoke_test.sh 五通道口径，取证失败只 Log.e 不干扰拉起链）
        new Thread(new Runnable() { @Override public void run() {
            try {
                long deadline = System.currentTimeMillis() + FORENSICS_LINE_MS;
                while (System.currentTimeMillis() < deadline) {
                    Thread.sleep(2000);
                    if (!relaunchTickerOn) return; // 拉起链已结束（成功/失败）→ 不取证
                    if (isFinishing()) return;
                }
                if (!relaunchTickerOn || forensicsDone) return;
                forensicsDone = true;
                dumpForensics();
            } catch (InterruptedException ie) {
                return; // 正常取消
            } catch (Throwable t) {
                android.util.Log.e("MainActivity", "forensics thread error", t);
            }
        } }, "aiyayi-forensics").start();
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    EngineManager.start(MainActivity.this,
                            EngineManager.rootfsDir(MainActivity.this), getFilesDir());
                    EngineLog.append(MainActivity.this, "relaunch ok (engine-down page)");
                    relaunchTickerOn = false;
                    runOnUiThread(new Runnable() {
                        @Override public void run() { switchToPanelAfterBoot(go); }
                    });
                } catch (final Exception e) {
                    relaunchTickerOn = false;
                    EngineLog.append(MainActivity.this, "relaunch FAILED: " + e.getMessage());
                    runOnUiThread(new Runnable() {
                        @Override public void run() {
                            refreshTerminal(); // 失败行已由 fail() 写入流（红色置顶复述）
                            go.setEnabled(true);
                        }
                    });
                }
            }
        }, "aiyayi-relaunch").start();
    }

    /** 顺手项（李浩 2026-11-29 拍板）：手点拉起 120s 异常线自动取证——复用 tools/smoke_test.sh
     *  五通道口径（进程链/curl 3090 探活/boot-log.jsonl 尾/engine-boot.log 尾/logcat 尾 100 行），
     *  落 smoke-forensics-*.md。双落点兜底：Download/DSH-Go 优先，拒则 app-specific
     *  external（照 BootLogFeed.init 模式）；取证失败只 Log.e，绝不干扰拉起链。 */
    private void dumpForensics() {
        StringBuilder b = new StringBuilder();
        b.append("# 手点拉起 120s 异常线自动取证（smoke_test.sh 五通道口径）\n\n");
        b.append("- 时间: ").append(new java.text.SimpleDateFormat(
                "yyyy-MM-dd HH:mm:ss", java.util.Locale.US).format(new java.util.Date())).append('\n');
        b.append("- 判定: 拉起链已超 120s 未结束（relaunchTickerOn 仍 true）\n\n");
        // ① 进程链（libproot/node 是否存活）
        b.append("## ① 进程链（ps -A）\n```\n");
        b.append(shOut(new String[]{"/system/bin/ps", "-A", "-o", "PID,USER,ARGS"}));
        b.append("\n```\n");
        // ② curl 3090 探活（HTTP 状态码；-1=异常/连不上）
        int code = -1;
        try {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                    new java.net.URL("http://127.0.0.1:3090/").openConnection();
            c.setConnectTimeout(1500);
            c.setReadTimeout(1500);
            code = c.getResponseCode();
            c.disconnect();
        } catch (Throwable t) {
            android.util.Log.e("MainActivity", "forensics curl", t);
        }
        b.append("## ② curl 探活 127.0.0.1:3090\n\nHTTP ").append(code)
                .append(code > 0 ? "（引擎有应答）" : "（引擎无应答/连不上）").append("\n\n");
        // ③ boot-log.jsonl 尾 5 行（双落点同查）
        b.append("## ③ boot-log.jsonl 尾 5 行\n### Download\n```\n");
        b.append(tailFile(new java.io.File(android.os.Environment
                .getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS),
                "DSH-Go/boot-log.jsonl"), 5));
        b.append("\n```\n### app-specific\n```\n");
        b.append(tailFile(new java.io.File(getExternalFilesDir(null), "boot-log.jsonl"), 5));
        b.append("\n```\n");
        // ④ engine-boot.log 尾 20 行
        b.append("## ④ engine-boot.log 尾 20 行（Download 落点）\n```\n");
        b.append(tailFile(new java.io.File(android.os.Environment
                .getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS),
                "DSH-Go/engine-boot.log"), 20));
        b.append("\n```\n");
        // ⑤ logcat 尾 100 行
        b.append("## ⑤ logcat 尾 100 行\n```\n");
        b.append(shOut(new String[]{"/system/bin/logcat", "-v", "time", "-d", "-t", "100"}));
        b.append("\n```\n");
        // ⑥ vc42 ①：launcher.py 存在性+size+launcher.out 尾 30 行（3091 静默死案取证通道）
        b.append("## ⑥ launcher.py / launcher.out（3091 面板静默死案通道）\n```\n");
        java.io.File lp = new java.io.File(getFilesDir(),
                "runtime/rootfs/root/workspace/aiyayi-launcher/launcher.py");
        if (lp.isFile()) {
            b.append("launcher.py EXISTS size=").append(lp.length()).append("B mtime=")
                    .append(new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss",
                            java.util.Locale.US).format(new java.util.Date(lp.lastModified())))
                    .append("\n");
        } else {
            b.append("launcher.py 不存在（路径=").append(lp.getAbsolutePath()).append("）\n");
        }
        java.io.File lo = new java.io.File(getFilesDir(),
                "runtime/rootfs/root/workspace/aiyayi-launcher/launcher.out");
        if (lo.isFile()) {
            b.append("launcher.out size=").append(lo.length()).append("B 尾 30 行：\n");
            b.append(tailFile(lo, 30));
        } else {
            b.append("launcher.out 不存在（python 可能没跑起来）\n");
        }
        b.append("\n```\n");
        String body = b.toString();
        String stamp = new java.text.SimpleDateFormat("yyyyMMdd-HHmmss", java.util.Locale.US)
                .format(new java.util.Date());
        boolean dlOk = false;
        try {
            java.io.File dir = new java.io.File(android.os.Environment
                    .getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS),
                    "DSH-Go");
            if (!dir.exists()) dir.mkdirs();
            java.io.File out = new java.io.File(dir, "smoke-forensics-manual-" + stamp + ".md");
            java.io.FileOutputStream o = new java.io.FileOutputStream(out);
            o.write(body.getBytes("UTF-8"));
            o.close();
            dlOk = true;
            BootLogFeed.log("INFO", "[取证] 120s 异常线触发，取证档案: " + out.getName());
        } catch (Throwable t) {
            android.util.Log.e("MainActivity", "forensics download 写失败", t);
        }
        if (!dlOk) {
            try {
                java.io.File out = new java.io.File(getExternalFilesDir(null),
                        "smoke-forensics-manual-" + stamp + ".md");
                java.io.FileOutputStream o = new java.io.FileOutputStream(out);
                o.write(body.getBytes("UTF-8"));
                o.close();
                BootLogFeed.log("INFO", "[取证] 120s 异常线触发（Download 写失败改道 app-specific）: "
                        + out.getAbsolutePath());
            } catch (Throwable t) {
                android.util.Log.e("MainActivity", "forensics app-specific 也写失败", t);
            }
        }
    }

    /** 外部命令短输出（ps/logcat），失败返回提示串。 */
    private static String shOut(String[] cmd) {
        try {
            Process p = Runtime.getRuntime().exec(cmd);
            java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
            java.io.InputStream in = p.getInputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            in.close();
            p.waitFor();
            return bos.toString("UTF-8");
        } catch (Throwable t) {
            return "(执行失败: " + t + ")";
        }
    }

    /** 文本文件尾 N 行（取证用，尾 16KB 窗口），读不到返回提示串。 */
    private static String tailFile(java.io.File f, int n) {
        try {
            if (!f.isFile()) return "(文件不存在)";
            java.io.RandomAccessFile raf = new java.io.RandomAccessFile(f, "r");
            long size = raf.length();
            long start = Math.max(0, size - 16384);
            raf.seek(start);
            byte[] buf = new byte[(int) (size - start)];
            raf.readFully(buf);
            raf.close();
            String[] lines = new String(buf, "UTF-8").split("\n");
            StringBuilder sb = new StringBuilder();
            int from = Math.max(0, lines.length - n);
            for (int i = from; i < lines.length; i++) sb.append(lines[i]).append('\n');
            return sb.toString();
        } catch (Throwable t) {
            return "(读取失败: " + t + ")";
        }
    }

    /** v0.5.7：把终端风日志区插进插页（st 位置），深底/等宽/绿字，可上滑自动滚底。 */
    private void buildTerminalIntoPage(LinearLayout page) {
        if (bootTerm != null && bootTerm.getParent() != null) return; // 已在
        bootElapsed = new TextView(this);
        bootElapsed.setTypeface(android.graphics.Typeface.MONOSPACE);
        bootElapsed.setTextSize(11);
        bootElapsed.setTextColor(Color.parseColor("#7FE39B")); // 淡绿（淡色系）
        bootElapsed.setBackgroundColor(Color.parseColor("#0A0F0A"));
        bootElapsed.setPadding(dp(8), dp(4), dp(8), dp(2));
        bootElapsed.setText("已用时 0s");
        LinearLayout.LayoutParams ep = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        ep.bottomMargin = 0;
        page.addView(bootElapsed, page.getChildCount() - 1, ep); // 终端区上方
        bootTermScroll = new android.widget.ScrollView(this);
        bootTermScroll.setVerticalScrollBarEnabled(true);
        bootTerm = new TextView(this);
        bootTerm.setTypeface(android.graphics.Typeface.MONOSPACE);
        bootTerm.setTextSize(10);
        bootTerm.setTextColor(Color.parseColor("#33FF66"));
        bootTerm.setBackgroundColor(Color.parseColor("#0A0F0A"));
        int p = dp(8);
        bootTerm.setPadding(p, p, p, p);
        bootTermScroll.addView(bootTerm);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(180));
        lp.topMargin = dp(8);
        page.addView(bootTermScroll, 3, lp); // 插在状态行原位置附近（go 之后）
        refreshTerminal();
    }

    /** 日志区刷新：全量重绘（行数<百，代价可忽略）+失败行红色置顶复述+自动滚底。 */
    private void refreshTerminal() {
        if (bootTerm == null) return;
        // v0.5.15 修【李浩目击颜色漂移】：旧实现用 plain.indexOf("\n", idx) 搜行界——
        // 行 text 内部含换行（pty 多行拼接必然出现）时一个逻辑行吃多个物理 \n，
        // 颜色映射逐行错位（灰→全绿漂移即此）。重写：
        // ①每行渲染前剥内部换行（保证 1 逻辑行=1 物理 \n）；②行对象绑定颜色
        //（按 level 取色，不存着色字符串）；③全量重建 Spannable，按精确行区间
        // setSpan（不再 indexOf 搜索），心跳/失败头也入色表。
        java.util.List<BootLogFeed.Line> lines = BootLogFeed.snapshotLines();

        // 组装渲染行列表（每项=text+color，一一对应）
        java.util.List<Object[]> rows = new java.util.ArrayList<>(); // {text, color}
        int green = Color.parseColor("#33FF66");
        int gray  = Color.parseColor("#9AA49B");
        int red   = Color.parseColor("#FF5C5C");
        int dim   = Color.parseColor("#6FAF86"); // 心跳/头行淡绿
        String lastFailText = null;
        for (BootLogFeed.Line l : lines) {
            String text = l.render().replace('\n', ' ').replace('\r', ' '); // 剥内部换行
            int color = l.isRaw() ? gray : "FAIL".equals(l.level) ? red : green;
            rows.add(new Object[]{text, color});
            if ("FAIL".equals(l.level)) lastFailText = text;
        }
        // 心跳行（UI 层渲染，不进持久流）
        long last = BootLogFeed.lastEventAt();
        String heartbeat = null;
        if (last > 0 && relaunchTickerOn) {
            long silence = System.currentTimeMillis() - last;
            if (silence > 5000) {
                heartbeat = "[+" + (silence / 1000) + "s] 等待中…（无新事件；node 冷探活可达 150s，属正常）";
            }
        }
        // 组装最终文本：[失败置顶头] + [心跳行] + 事件行们
        StringBuilder plain = new StringBuilder();
        java.util.List<Integer> rowColor = new java.util.ArrayList<>();
        if (lastFailText != null) {
            plain.append(lastFailText).append('\n');
            rowColor.add(red);
            plain.append("↑ 最近失败（详情见下方时序）").append('\n');
            rowColor.add(dim);
            plain.append('\n');
            rowColor.add(dim);
        }
        if (heartbeat != null) {
            plain.append(heartbeat).append('\n');
            rowColor.add(dim);
        }
        for (Object[] r : rows) {
            plain.append((String) r[0]).append('\n');
            rowColor.add((Integer) r[1]);
        }
        // 全量重建 Spannable：行起始/结束区间精确记录（行数=色数恒等），逐行 setSpan
        android.text.SpannableString sp = new android.text.SpannableString(plain.toString());
        int idx = 0;
        for (int color : rowColor) {
            int nl = plain.indexOf("\n", idx);
            if (nl < 0) nl = plain.length();
            if (nl > idx) {
                sp.setSpan(new android.text.style.ForegroundColorSpan(color),
                        idx, nl, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            }
            idx = nl + 1;
        }
        bootTerm.setText(sp);
        bootTermScroll.post(new Runnable() {
            @Override public void run() { bootTermScroll.fullScroll(android.view.View.FOCUS_DOWN); }
        });
    }

    /** 自举引导页（v0.5.0）：检测 DSH-Go → 展示状态 → 用户主动点「拉起环境」才开跑（绝不静默自动）。 */
    private void buildBootstrapHome() {
        setContentView(buildBootstrapView());
    }

    private LinearLayout buildBootstrapView() {
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setBackgroundColor(Color.parseColor("#141414"));
        int p = dp(20);
        page.setPadding(p, dp(48), p, dp(20));

        TextView cap = new TextView(this);
        cap.setText("环境自举（过渡路线 A）");
        cap.setTextColor(Color.WHITE);
        cap.setTextSize(20);
        cap.setTypeface(Typeface.DEFAULT_BOLD);
        page.addView(cap);

        TextView sub = new TextView(this);
        sub.setText("首次使用：从本机已装的 DSH-Go 直取运行时，拉起娅伊自己的全套环境。\n流量 0（全程本机读取），预计首次耗时 2-5 分钟。");
        sub.setTextColor(Color.parseColor("#AAAAAA"));
        sub.setTextSize(13);
        sub.setPadding(0, dp(10), 0, dp(16));
        page.addView(sub);

        bootStatus = new TextView(this);
        bootStatus.setTextColor(Color.parseColor("#DDDDDD"));
        bootStatus.setTextSize(12);
        page.addView(bootStatus);

        bootBar = new android.widget.ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        bootBar.setMax(100);
        bootBar.setProgress(0);
        page.addView(bootBar, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        bootBtn = new Button(this);
        bootBtn.setText("拉起环境");
        bootBtn.setEnabled(false);
        bootBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { startBootstrap(); }
        });
        page.addView(bootBtn, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        bootHint = new TextView(this);
        bootHint.setTextColor(Color.parseColor("#777777"));
        bootHint.setTextSize(11);
        page.addView(bootHint);
        return page;
    }

    /** 探测 DSH-Go 并刷引导页状态（onCreate 后异步跑）。 */
    private void runProbe() {
        if (bootStatus == null) return; // 已进入面板态，不需要
        setBootStatus("正在检测 DSH-Go…", false);
        new Thread(new Runnable() {
            @Override public void run() {
                final DshGoLocator.Info info = DshGoLocator.probe(MainActivity.this);
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (bootStatus == null) return;
                        if (!info.installed) {
                            setBootStatus("✗ " + (info.error == null ? "未检测到 DSH-Go" : info.error), true);
                            setBootHint("兜底：先用 ADB 卡连上后，用 adb 把 DSH-Go 的 base.apk 拷到可读位置再试；"
                                    + "或等 v0.5.x 的下载路线（引擎现场下载）。");
                            return;
                        }
                        if (info.rootfsSha256 == null) {
                            setBootStatus("△ 已找到 DSH-Go " + (info.versionName == null ? "" : info.versionName)
                                    + "，但 manifest 读不出（" + info.error + "）", true);
                            setBootHint("对方版本可能过旧，升级 DSH-Go 后再试。");
                            return;
                        }
                        setBootStatus("✓ DSH-Go " + (info.versionName == null ? "" : info.versionName)
                                + "\n  rootfs " + fmtMb(info.rootfsBytes) + "（解压约 780MB）\n  校验锚点已就绪"
                                + (EngineManager.isRunning() ? "\n  引擎：已在运行" : "")
                                + "\n  桥接：B 批接入（当前状态行仅提示，不作阻塞判据）", false);
                        bootBtn.setEnabled(true);
                        setBootHint("点「拉起环境」开始：先校验 sha256（约 10-20 秒），再解包落位（约 3-6 分钟），"
                                + "然后自动拉起引擎。全程不要锁屏。");
                    }
                });
            }
        }, "aiyayi-probe").start();
    }

    /** 「拉起环境」点击链：抽取校验 → 落位 → 拉起 → 进面板。全程后台线程，UI 只收进度。 */
    private void startBootstrap() {
        bootBtn.setEnabled(false);
        setBootHint("");
        setBootStatus("准备中…", false);
        final DshGoLocator.Info dsh = DshGoLocator.probe(this);
        new Thread(new Runnable() {
            @Override public void run() {
                String fail = null;
                try {
                    if (!dsh.installed || dsh.rootfsSha256 == null) {
                        throw new Exception(dsh.error == null ? "DSH-Go 未就绪" : dsh.error);
                    }
                    EngineLog.append(MainActivity.this, "bootstrap start (user tap), dsh-go " + dsh.versionName);
                    RuntimeExtractor.Progress cb = new RuntimeExtractor.Progress() {
                        @Override public void on(String phase, String detail, long done, long total, int pct) {
                            final String line;
                            if ("verify".equals(phase)) line = "①/③ 校验中 " + pct + "%（sha256 流式）";
                            else if ("extract".equals(phase)) line = "②/③ 解包中 " + pct + "% · " + detail;
                            else if ("proot".equals(phase)) line = "③/③ proot 四件套…" + detail;
                            else line = detail;
                            runOnUiThread(new Runnable() {
                                @Override public void run() {
                                    if (bootStatus != null) bootStatus.setText(line);
                                    if (bootBar != null) bootBar.setProgress(pct);
                                }
                            });
                        }
                    };
                    RuntimeExtractor.Result r = RuntimeExtractor.bootstrap(getFilesDir(), dsh, cb);
                    if (!r.ok) throw new Exception(r.error);
                    EngineLog.append(MainActivity.this, "extract ok entries=" + r.entries
                            + " bytes=" + r.bytes + " version=" + r.version);
                    postBoot("③/③ 拉起引擎（token 预算 180s）…", 0);
                    EngineManager.start(MainActivity.this, EngineManager.rootfsDir(MainActivity.this), getFilesDir());
                    // 成功 → 切回 WebView 面板态（首启自动拉起路径：无 go 钮，判活失败走
                    // 插页文案+重试钮由 showPanelFail 内部建——传 null）
                    runOnUiThread(new Runnable() {
                        @Override public void run() {
                            switchToPanelAfterBoot(null);
                        }
                    });
                    return;
                } catch (final Exception e) {
                    fail = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                    EngineLog.append(MainActivity.this, "bootstrap FAILED: " + fail);
                }
                final String err = fail;
                runOnUiThread(new Runnable() {
                    @Override public void run() { showBootError(err); }
                });
            }
        }, "aiyayi-bootstrap").start();
    }

    /** 引擎就绪：恢复 WebView 视图（v0.5.1：悬浮控件全撤，纯净 WebView）；先探 3091 自家面板（2s），可达加载面板，否则直载引擎 token URL。 */
    /** vc42 状态机重跑入口（60s 判活失败后「重试」按钮）：重跑 3091 判活链。 */
    private void retryPanelProbe(final Button go) {
        postBoot("重试管理页判活（3091）…", 100);
        new Thread(new Runnable() { @Override public void run() {
            boolean up = false;
            for (int i = 0; i < 20; i++) {   // 重试轮 ≤30s
                if (panelProbe()) { up = true; break; }
                try { Thread.sleep(1500); } catch (InterruptedException ie) { return; }
            }
            final boolean fup = up;
            runOnUiThread(new Runnable() { @Override public void run() {
                if (fup) enterPanel("http://127.0.0.1:3091/", true);
                else showPanelFail(go, "重试仍失败：TCP 127.0.0.1:3091 不通（管理页 python 进程未存活，取证见 ⑥ 通道）");
            } });
        } }, "aiyayi-panel-retry").start();
    }

    /** vc42 ②③：换层进面板（url 参数化）+就绪/提示文案。 */
    private void enterPanel(String url, boolean isPanel) {
        android.view.ViewGroup content = findViewById(android.R.id.content);
        android.view.View cur = content.getChildAt(0);
        if (cur != null && cur != mWebView && cur != mErrorView
                && cur.getParent() == content) content.removeView(cur);
        if (mWebView.getParent() instanceof android.view.ViewGroup) {
            ((android.view.ViewGroup) mWebView.getParent()).removeView(mWebView);
        }
        if (mErrorView.getParent() instanceof android.view.ViewGroup) {
            ((android.view.ViewGroup) mErrorView.getParent()).removeView(mErrorView);
        }
        FrameLayout root = new FrameLayout(this);
        root.addView(mWebView);
        root.addView(mErrorView);
        setContentView(root);
        mWebView.loadUrl(url);
        if (!isPanel) showEngineBanner("管理页未就绪，已进入引擎界面（管理页修复中）");
    }

    /** vc42 ③：回落页顶部提示条（WebView 层上叠一条，不打断使用）。 */
    private void showEngineBanner(String msg) {
        try {
            android.view.ViewGroup content = findViewById(android.R.id.content);
            android.widget.TextView banner = new android.widget.TextView(this);
            banner.setText(msg);
            banner.setTextColor(Color.WHITE);
            banner.setBackgroundColor(Color.parseColor("#B34C8DFF"));
            banner.setTextSize(12);
            banner.setPadding(dp(12), dp(6), dp(12), dp(6));
            android.widget.FrameLayout.LayoutParams lp = new android.widget.FrameLayout.LayoutParams(
                    android.view.ViewGroup.LayoutParams.MATCH_PARENT,
                    android.view.ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP);
            content.addView(banner, lp);
        } catch (Throwable ignore) { }
    }

    /** vc42 ②：判活失败停在插页——红字+原因+重试钮（不静默回落）。 */
    private void showPanelFail(final Button go, String reason) {
        relaunchTickerOn = false;
        BootLogFeed.fail("管理页（控制页）拉起失败：" + reason);
        if (bootStatus != null) {
            bootStatus.setText("✗ 管理页（控制页）拉起失败");
            bootStatus.setTextColor(Color.parseColor("#FF5C5C"));
        }
        if (go != null) {
            go.setEnabled(true);
            go.setText("重试管理页判活");
            go.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) { retryPanelProbe(go); }
            });
        }
        // 平行说明行（终端区上方）：引擎就绪不受影响
        BootLogFeed.ok("引擎已就绪（3090），「进入 DSH」不受影响——管理页问题单独修，不挡用");
    }

    private void switchToPanelAfterBoot(final Button go) {
        // v0.5.5 案1 同修：安全换层（WebView 可能挂在插页/旧层下，先摘后挂）
        // vc42 状态机重排（李浩拍板）：判活中=插页"拉起中（已用时 Ns）"；60s 失败=停插页
        // 红字+重试钮（不静默回落——原回落 3090 方案作废）；成功=正常跳 3091 控制页。
        // 引擎与管理页生命周期分开汇报、失败显式化。
        postBoot("引擎就绪 ✓ 管理页判活中…", 100);
        new Thread(new Runnable() {
            @Override public void run() {
                String t = EngineManager.token();
                for (int i = 0; i < 10 && (t == null || t.isEmpty()); i++) {
                    try { Thread.sleep(500); } catch (InterruptedException e) { return; }
                    t = EngineManager.token();
                }
                final String engineUrl = (t == null || t.isEmpty())
                        ? "http://127.0.0.1:3090/" : "http://127.0.0.1:3090/?token=" + t;
                boolean p91 = false;
                long t0 = System.currentTimeMillis();
                for (int i = 0; i < 40; i++) {   // ≤60s：3091 判活轮询（插页心跳照跳）
                    if (panelProbe()) { p91 = true; break; }
                    try { Thread.sleep(1500); } catch (InterruptedException e) { return; }
                    final long sec = (System.currentTimeMillis() - t0) / 1000;
                    runOnUiThread(new Runnable() { @Override public void run() {
                        if (bootStatus != null) bootStatus.setText("拉起中…（管理页判活已用时 " + sec + "s）");
                    } });
                }
                if (p91) {
                    runOnUiThread(new Runnable() { @Override public void run() {
                        enterPanel("http://127.0.0.1:3091/", true);
                    } });
                } else {
                    runOnUiThread(new Runnable() { @Override public void run() {
                        showPanelFail(go, "TCP 127.0.0.1:3091 不通（60s 判活超时；python 进程未存活——"
                                + "取证看⑥通道 launcher.out 尾部）");
                    } });
                }
            }
        }, "aiyayi-engine-load").start();
    }

    /** 3091 自家面板可达性（2s 探测）。 */
    private static boolean panelProbe() {
        try {
            java.net.Socket s = new java.net.Socket();
            s.connect(new java.net.InetSocketAddress("127.0.0.1", 3091), 2000);
            s.close();
            return true;
        } catch (Exception e) { return false; }
    }

    private void showBootError(String err) {
        bootBar.setProgress(0);
        setBootStatus("✗ 自举失败：" + err, true);
        setBootHint("日志：Download/DSH-Go/engine-boot.log。修正后点「拉起环境」重试；"
                + "失败会话不扣进度，重新跑会从校验重新来。");
        bootBtn.setEnabled(true);
        bootBtn.setText("重试");
    }

    private void setBootStatus(String s, boolean isErr) {
        if (bootStatus == null) return;
        bootStatus.setTextColor(Color.parseColor(isErr ? "#FF5C5C" : "#DDDDDD"));
        bootStatus.setText(s);
    }

    private void setBootHint(String s) {
        if (bootHint == null) return;
        bootHint.setText(s == null ? "" : s);
    }

    private static String fmtMb(long bytes) {
        return (bytes >> 20) + "MB";
    }

    private void postBoot(final String s, final int pct) {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (bootStatus != null) bootStatus.setText(s);
                if (bootBar != null && pct > 0) bootBar.setProgress(pct);
            }
        });
    }

    // v0.5.0 自举引导页控件引用
    private TextView bootStatus, bootHint;
    private android.widget.ProgressBar bootBar;
    private Button bootBtn;

    private static android.graphics.drawable.GradientDrawable square(int color, float radiusPx) {
        android.graphics.drawable.GradientDrawable g = new android.graphics.drawable.GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(radiusPx);
        return g;
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density);
    }

    /** v0.5.1：首启主动申请 legacy 存储权限（targetSdk 28 运行时权限）——
     *  诊断 §1.5：全新安装授权被清后 EngineLog 的 Download 落点永远失败且无提示。
     *  拒绝也不阻塞主功能（filesDir 主落点照写）。 */
    private void requestLegacyStorage() {
        try {
            if (Build.VERSION.SDK_INT >= 23) {
                requestPermissions(new String[]{
                        "android.permission.READ_EXTERNAL_STORAGE",
                        "android.permission.WRITE_EXTERNAL_STORAGE"}, 42);
            }
        } catch (Exception ignore) {}
    }

    private void startKeepService() {
        try {
            Intent i = new Intent(this, AdbKeepService.class);
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(i);
            else startService(i);
        } catch (Exception ignore) {}
    }

    private void requestNotifications() {
        if (Build.VERSION.SDK_INT >= 33) {
            try {
                requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 41);
            } catch (Exception ignore) {}
        }
    }

    /**
     * 全局崩溃兜底：崩溃摘要写 /sdcard/Download/DSH-Go/aiyayi-crash.log（proot/用户可读），
     * 外部存储不可写则退 App filesDir。写完仍走系统默认处理（照常弹窗/崩溃上报）。
     */
    private void installCrashGuard() {
        final Thread.UncaughtExceptionHandler system =
                Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler(new Thread.UncaughtExceptionHandler() {
            @Override public void uncaughtException(Thread t, Throwable e) {
                try {
                    StringBuilder b = new StringBuilder();
                    b.append("=== crash ").append(new java.util.Date().toString())
                     .append(" thread=").append(t.getName()).append('\n');
                    b.append(e.getClass().getName()).append(": ")
                     .append(e.getMessage() == null ? "" : e.getMessage()).append('\n');
                    java.io.StringWriter sw = new java.io.StringWriter();
                    e.printStackTrace(new java.io.PrintWriter(sw));
                    b.append(sw.toString()).append('\n');
                    byte[] data = b.toString().getBytes("UTF-8");
                    java.io.File[] candidates = {
                        new java.io.File(android.os.Environment
                                .getExternalStoragePublicDirectory(
                                    android.os.Environment.DIRECTORY_DOWNLOADS)
                                + "/DSH-Go/aiyayi-crash.log"),
                        new java.io.File(getFilesDir(), "aiyayi-crash.log"),
                    };
                    for (java.io.File f : candidates) {
                        try {
                            if (f.getParentFile() != null) f.getParentFile().mkdirs();
                            java.io.FileOutputStream o = new java.io.FileOutputStream(f, true);
                            try { o.write(data); } finally { o.close(); }
                            break;
                        } catch (Exception inner) { /* try next */ }
                    }
                } catch (Exception ignore) { /* 兜底不能二次崩 */ }
                if (system != null) system.uncaughtException(t, e);
            }
        });
    }

    private LinearLayout buildErrorView() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(android.view.Gravity.CENTER);
        box.setBackgroundColor(Color.parseColor("#141414"));

        TextView title = new TextView(this);
        title.setText("引擎实例未运行");
        title.setTextColor(Color.WHITE);
        title.setTextSize(22);
        LinearLayout.LayoutParams tp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        tp.bottomMargin = (int) (12 * getResources().getDisplayMetrics().density);
        title.setLayoutParams(tp);

        TextView msg = new TextView(this);
        msg.setText("面板暂不可达：请回 APP 点「拉起环境」（管理页 3091 随环境拉起）后再打开");
        msg.setTextColor(Color.parseColor("#AAAAAA"));
        msg.setTextSize(14);

        Button retry = new Button(this);
        retry.setText("重试");
        retry.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                mErrorView.setVisibility(View.GONE);
                mWebView.reload();
            }
        });

        box.addView(title);
        box.addView(msg);
        box.addView(retry);
        return box;
    }


    private void showError() {
        mErrorView.setVisibility(View.VISIBLE);
    }

    // ---------- v0.5.1 「朗读」外跳（v0.5.3 案1：带 target=runtime，要的是新环境 3090）----------

    /** 面板 /api/instance_url?target=runtime -> {ok, url(带 token 的 3090 地址)} 或 ok=false（新环境未拉起）；
     *  失败兜底：WebView 当前地址 → panelUrl()。 */
    private void openReadAloud() {
        final android.content.Context ctx = this;
        final String panel = panelUrl();
        new Thread(new Runnable() {
            @Override public void run() {
                String url = null;
                String apiErr = null;
                java.net.HttpURLConnection conn = null;
                try {
                    conn = (java.net.HttpURLConnection)
                            new java.net.URL(panel + "api/instance_url?target=runtime").openConnection();
                    conn.setConnectTimeout(4000);
                    conn.setReadTimeout(6000);
                    int code = conn.getResponseCode();
                    java.io.InputStream in = code >= 400
                            ? conn.getErrorStream() : conn.getInputStream();
                    StringBuilder sb = new StringBuilder();
                    byte[] buf = new byte[4096];
                    int n;
                    while (in != null && (n = in.read(buf)) > 0) sb.append(new String(buf, 0, n, "UTF-8"));
                    if (in != null) in.close();
                    if (code >= 200 && code < 300) {
                        org.json.JSONObject o = new org.json.JSONObject(sb.toString());
                        if (o.optBoolean("ok")) url = o.optString("url", null);
                        else apiErr = o.optString("error", "新环境未拉起");
                    }
                } catch (Exception e) {
                    apiErr = e.getClass().getSimpleName();
                } finally {
                    if (conn != null) try { conn.disconnect(); } catch (Exception ignore) {}
                }
                final String apiError = apiErr;
                if (url == null || url.isEmpty()) {
                    final String fromApi = url;
                    runOnUiThread(new Runnable() {
                        @Override public void run() {
                            // 新环境未拉起：如实转告（不再悄悄开 45973——那是选错门的老 bug）
                            if (apiError != null) {
                                android.widget.Toast.makeText(ctx,
                                        "朗读：新环境未拉起（" + apiError + "）",
                                        android.widget.Toast.LENGTH_LONG).show();
                                return;
                            }
                            // 兜底链②：API 失败用 WebView 当前地址（WebView 方法须在 UI 线程调）
                            String u = fromApi;
                            try { if (u == null || u.isEmpty()) u = mWebView.getUrl(); } catch (Exception ignore) {}
                            openExternally(ctx,
                                    (u == null || u.isEmpty()) ? panel : u);
                        }
                    });
                    return;
                }
                final String target = url;
                runOnUiThread(new Runnable() {
                    @Override public void run() { openExternally(ctx, target); }
                });
            }
        }, "aiyayi-open-tts").start();
    }

    /** Chrome 优先打开；没装 Chrome 去掉 setPackage 走系统选择器。 */
    private void openExternally(android.content.Context ctx, String url) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url));
            i.setPackage("com.android.chrome");
            startActivity(i);
        } catch (Exception e) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url)));
            } catch (Exception ignore) { /* 连浏览器都没有：放弃，无提示（按钮可再点） */ }
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        mWebView.saveState(outState);
    }

    @Override
    public void onBackPressed() {
        if (mWebView != null && mWebView.canGoBack()) mWebView.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (mWebView != null) mWebView.destroy();
        super.onDestroy();
    }
}
