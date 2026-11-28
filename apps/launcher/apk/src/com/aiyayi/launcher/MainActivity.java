package com.aiyayi.launcher;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Build;
import android.content.Intent;
import android.os.Bundle;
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
    private static final String PANEL_PREFERRED_PORT = "3081";
    // 面板端口动态化适配：先试首选 3081，失败读 panel-port.json 拿实际端口（launcher 随机回退时写入）。
    private static String panelUrl() {
        // proot 外的 APK 读不到 /root，面板把 panel-port.json 同步写到
        // /sdcard/1/dsh/（共享存储，APK 可读）；读不到或仍是首选端口时走 3081。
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
                if (port > 1024 && port != 3081) return "http://127.0.0.1:" + port + "/";
            } catch (Exception ignore) { }
        }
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
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        mWebView.setWebChromeClient(new android.webkit.WebChromeClient()); // v0.3.3 积压项：console/弹窗等 chrome 行为支持
        mWebView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                android.net.Uri u = req.getUrl();
                if (u != null && "aiyayi".equals(u.getScheme())) {
                    // 面板→原生桥：aiyayi://account 打开原生账号页（绑定 Remote 账号/设备列表）
                    if ("account".equals(u.getHost())) {
                        startActivity(new Intent(MainActivity.this, AccountActivity.class));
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
        // v0.4.1：悬浮「账号」按钮已删——账号入口统一走面板「账号绑定」卡
        // （aiyayi://account scheme → AccountActivity），避免双入口。

        // v0.4.2：悬浮「朗读」按钮——用户要的是 3082 引擎页的朗读开关（WebView 当前可能
        // 停在 3081 面板页），所以经面板 /api/instance_url 拿带 token 的引擎直达地址，
        // 用 Chrome 打开（外链新开，不动壳内 WebView）。样式沿用 v0.3.0 悬浮账号按钮。
        root.addView(ttsBtn(), ttsBtnParams());

        // v0.4.3: ADB 调试卡（用户实测反馈"ADB 配置在 APP 里没实现"）——
        // 状态/配对/连接/自动重连/5555 保活全入口收进这张卡。
        root.addView(buildAdbCard(), adbCardParams());

        // ADB 卡状态行节拍刷新（连接由后台线程建立，快照会变；3s 足够）
        adbUiHandler.postDelayed(adbCardTick = new Runnable() {
            @Override public void run() {
                updateAdbCard();
                adbUiHandler.postDelayed(adbCardTick, 3000);
            }
        }, 3000);

        // v0.2: bring up the resident keep service (FGS) with the panel (design doc 4.2).
        startKeepService();
        requestNotifications();

        // v0.5.0 环境自举：首次启动（无 rootfs）先进自举引导页，用户点按钮才开跑；
        // 已就绪（rootfs.version 在）→ 直接走原 3081 面板加载。
        if (!RuntimeExtractor.isInstalled(getFilesDir())) {
            buildBootstrapHome();
            runProbe();
            return;
        }

        if (savedInstanceState != null) mWebView.restoreState(savedInstanceState);
        else mWebView.loadUrl(panelUrl());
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
                                + (EngineManager.isRunning() ? "\n  引擎：已在运行" : ""), false);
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
                    // 成功 → 切回 WebView 面板态
                    runOnUiThread(new Runnable() {
                        @Override public void run() {
                            switchToPanelAfterBoot();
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

    /** 引擎就绪：恢复 WebView/悬浮件视图；先探 3091 自家面板（2s），可达加载面板，否则直载引擎 token URL。 */
    private void switchToPanelAfterBoot() {
        FrameLayout root = new FrameLayout(this);
        root.addView(mWebView);
        root.addView(mErrorView);
        root.addView(ttsBtn(), ttsBtnParams());
        root.addView(buildAdbCard(), adbCardParams());
        setContentView(root);
        adbUiHandler.postDelayed(adbCardTick = new Runnable() {
            @Override public void run() {
                updateAdbCard();
                adbUiHandler.postDelayed(adbCardTick, 3000);
            }
        }, 3000);
        postBoot("✓ 引擎就绪，打开面板…", 100);
        new Thread(new Runnable() {
            @Override public void run() {
                boolean panelUp = false;
                try {
                    java.net.Socket s = new java.net.Socket();
                    s.connect(new java.net.InetSocketAddress("127.0.0.1", 3091), 2000);
                    s.close();
                    panelUp = true;
                } catch (Exception ignore) {}
                final String url = panelUp ? "http://127.0.0.1:3091/" : EngineManager.panelUrl();
                runOnUiThread(new Runnable() {
                    @Override public void run() { mWebView.loadUrl(url); }
                });
            }
        }, "aiyayi-panel-probe").start();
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

    /** v0.5.0：悬浮「朗读」按钮（onCreate 与自举后共用）。 */
    private Button ttsBtn() {
        Button b = new Button(this);
        b.setText("朗读");
        b.setTextColor(Color.WHITE);
        b.setTextSize(12);
        b.setBackground(square(0xCC4C8DFF, dp(18)));
        b.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { openReadAloud(); }
        });
        return b;
    }

    private FrameLayout.LayoutParams ttsBtnParams() {
        FrameLayout.LayoutParams p = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        p.gravity = Gravity.BOTTOM | Gravity.END;
        p.bottomMargin = dp(24);
        p.rightMargin = dp(16);
        return p;
    }

    private FrameLayout.LayoutParams adbCardParams() {
        FrameLayout.LayoutParams p = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM | Gravity.START);
        p.bottomMargin = dp(24);
        p.leftMargin = dp(16);
        return p;
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density);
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
        msg.setText("请回 DSH-Go 面板（127.0.0.1:3081）点「启动实例」后再打开");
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

    // ---------- v0.4.3 ADB 调试卡 ----------

    private TextView adbStatus;
    private TextView adbPairMsg;
    private android.widget.EditText adbPairInput;
    private android.widget.EditText adbConnInput;
    private android.widget.Switch adbAuto;
    private android.widget.Switch adbKeep5555;
    private Handler adbUiHandler;
    private Runnable adbCardTick;

    /** 卡片 UI：状态行 + 配对行 + 连接行 + 自动重连开关 + 5555 保活开关。
     *  文案边界（如实，不承诺永活）：MIUI 划卡 force-stop 会杀常驻；5555 保活重启手机失效。 */
    private LinearLayout buildAdbCard() {
        adbUiHandler = new Handler(Looper.getMainLooper());
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        android.graphics.drawable.GradientDrawable bg =
                new android.graphics.drawable.GradientDrawable();
        bg.setColor(0xE6182031);
        bg.setCornerRadius(dp(6));
        card.setBackground(bg);
        int p = dp(10);
        card.setPadding(p, p, p, p);

        TextView cap = new TextView(this);
        cap.setText("ADB 调试（本机无线调试）");
        cap.setTextColor(Color.WHITE);
        cap.setTextSize(13);
        cap.setTypeface(Typeface.DEFAULT_BOLD);
        card.addView(cap);

        adbStatus = new TextView(this);
        adbStatus.setTextColor(Color.parseColor("#AAAAAA"));
        adbStatus.setTextSize(11);
        adbStatus.setPadding(0, dp(4), 0, dp(4));
        card.addView(adbStatus);

        // 手动连接地址（可空：空=mDNS/缓存地址自动链；填 IP:端口=直接连）
        adbConnInput = new android.widget.EditText(this);
        adbConnInput.setHint("手动连接 IP:端口（可空）");
        adbConnInput.setTextColor(Color.WHITE);
        adbConnInput.setHintTextColor(Color.parseColor("#666666"));
        adbConnInput.setTextSize(11);
        adbConnInput.setSingleLine(true);
        adbConnInput.setPadding(dp(6), 0, dp(6), 0);
        card.addView(adbConnInput);

        // 配对行：IP:配对端口 + 6 位码（弹窗收两个输入）
        adbPairMsg = new TextView(this);
        adbPairMsg.setTextColor(Color.parseColor("#3DDC84"));
        adbPairMsg.setTextSize(11);
        adbPairMsg.setPadding(0, dp(2), 0, 0);
        adbPairMsg.setVisibility(View.GONE);
        LinearLayout pairRow = new LinearLayout(this);
        pairRow.setOrientation(LinearLayout.HORIZONTAL);
        pairRow.setGravity(Gravity.CENTER_VERTICAL);
        Button pairBtn = new Button(this);
        pairBtn.setText("配对");
        pairBtn.setTextColor(Color.WHITE);
        pairBtn.setTextSize(11);
        pairBtn.setPadding(dp(8), 0, dp(8), 0);
        pairBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { showPairDialog(); }
        });
        Button connBtn = new Button(this);
        connBtn.setText("一键连接");
        connBtn.setTextColor(Color.WHITE);
        connBtn.setTextSize(11);
        connBtn.setPadding(dp(8), 0, dp(8), 0);
        connBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { adbConnectManual(); }
        });
        pairRow.addView(pairBtn);
        pairRow.addView(connBtn);
        card.addView(pairRow);
        card.addView(adbPairMsg);

        // 自动重连开关（默认开；开=enable AdbManager，走 mDNS/缓存地址重连链）
        adbAuto = new android.widget.Switch(this);
        adbAuto.setText("自动重连");
        adbAuto.setTextColor(Color.WHITE);
        adbAuto.setTextSize(11);
        adbAuto.setChecked(getSharedPreferences("adb", MODE_PRIVATE).getBoolean("auto", true));
        adbAuto.setOnCheckedChangeListener(new android.widget.CompoundButton.OnCheckedChangeListener() {
            @Override public void onCheckedChanged(android.widget.CompoundButton b, boolean on) {
                getSharedPreferences("adb", MODE_PRIVATE).edit().putBoolean("auto", on).apply();
                AdbManager m = AdbKeepService.sharedAdb;
                if (m == null) { updateAdbCard(); return; }
                if (on) m.enable(); else m.disable();
                updateAdbCard();
            }
        });
        card.addView(adbAuto);

        // 保活 5555 开关：TLS 已连接时把 adbd 切到经典 TCP 5555（重启手机失效，如实标注）
        adbKeep5555 = new android.widget.Switch(this);
        adbKeep5555.setText("保活模式 tcpip 5555");
        adbKeep5555.setTextColor(Color.WHITE);
        adbKeep5555.setTextSize(11);
        String mode = getSharedPreferences("adb", MODE_PRIVATE).getString("mode", "tls");
        adbKeep5555.setChecked("classic5555".equals(mode));
        adbKeep5555.setOnCheckedChangeListener(new android.widget.CompoundButton.OnCheckedChangeListener() {
            @Override public void onCheckedChanged(android.widget.CompoundButton b, boolean on) {
                handleKeep5555(on);
            }
        });
        card.addView(adbKeep5555);

        TextView foot = new TextView(this);
        foot.setText("5555 保活重启手机失效；MIUI 划卡会停保活，重新打开即可");
        foot.setTextColor(Color.parseColor("#777777"));
        foot.setTextSize(9);
        foot.setPadding(0, dp(2), 0, 0);
        card.addView(foot);

        updateAdbCard();
        return card;
    }

    /** 配对弹窗：地址(IP:配对端口，可只填端口走 mDNS)+6 位码，后台线程跑 pair。 */
    private void showPairDialog() {
        final android.app.AlertDialog dlg = new android.app.AlertDialog.Builder(this).create();
        dlg.setTitle("ADB 配对");
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int p = dp(16);
        box.setPadding(p, dp(8), p, 0);
        final android.widget.EditText addr = new android.widget.EditText(this);
        addr.setHint("手机 IP:配对端口（留空自动发现）");
        addr.setSingleLine(true);
        final android.widget.EditText code = new android.widget.EditText(this);
        code.setHint("6 位配对码");
        code.setSingleLine(true);
        box.addView(addr);
        box.addView(code);
        dlg.setButton(android.app.AlertDialog.BUTTON_POSITIVE, "配对",
                new android.content.DialogInterface.OnClickListener() {
                    @Override public void onClick(android.content.DialogInterface d, int w) {
                        final String a = addr.getText().toString().trim();
                        final String c = code.getText().toString().trim();
                        String host = a;
                        Integer port = null;
                        if (a.contains(":")) {
                            int i = a.lastIndexOf(':');
                            try { port = Integer.valueOf(a.substring(i + 1)); } catch (Exception ig) {}
                            host = a.substring(0, i);
                        } else if (!a.isEmpty()) {
                            try { port = Integer.valueOf(a); host = null; } catch (Exception ig) {}
                        }
                        final Integer fPort = port;
                        final String fHost = host;
                        pairInBackground(fHost, fPort, c);
                    }
                });
        dlg.setButton(android.app.AlertDialog.BUTTON_NEGATIVE, "取消",
                (android.content.DialogInterface.OnClickListener) null);
        dlg.show();
    }

    private void pairInBackground(final String host, final Integer port, final String code) {
        final AdbManager m = AdbKeepService.sharedAdb;
        if (m == null) { setAdbPairMsg("服务未运行：稍候重试", false); return; }
        setAdbPairMsg("配对中…", false);
        new Thread(new Runnable() {
            @Override public void run() {
                final boolean ok = m.pair(code, host, port);
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (ok) {
                            setAdbPairMsg("配对成功，连接中…", false);
                            m.enable();
                            // 5555 保活开着：TLS 连上后立即激活经典 TCP（进入保活分支）
                            if (adbKeep5555 != null && adbKeep5555.isChecked()) {
                                activateTcpip5555(m);
                            }
                            updateAdbCard();
                        } else {
                            AdbManager.Status s = m.status();
                            setAdbPairMsg("配对失败：" + (s.lastError.isEmpty() ? "码或端口不对" : s.lastError), true);
                        }
                    }
                });
            }
        }, "aiyayi-pair").start();
    }

    /** 一键连接：输入框有地址用手动，空则走 mDNS/缓存地址自动链。 */
    private void adbConnectManual() {
        final AdbManager m = AdbKeepService.sharedAdb;
        if (m == null) { setAdbPairMsg("服务未运行：稍候重试", false); return; }
        if (!m.status().paired) { setAdbPairMsg("未配对：先点「配对」", true); return; }
        final String input = adbConnInput == null ? "" : adbConnInput.getText().toString().trim();
        setAdbPairMsg("连接中…", false);
        new Thread(new Runnable() {
            @Override public void run() {
                String host = input;
                int port = 0;
                if (input.contains(":")) {
                    int i = input.lastIndexOf(':');
                    try { port = Integer.parseInt(input.substring(i + 1)); } catch (Exception ig) { port = 0; }
                    host = input.substring(0, i);
                }
                final boolean ok = m.connectOnce(host, port);
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        setAdbPairMsg(ok ? "已连接" : "连接失败，看状态行", false);
                        updateAdbCard();
                    }
                });
            }
        }, "aiyayi-connect").start();
    }

    /** 保活 5555 开关处理：开=记模式+已连接则立即激活；关=回 tls 模式（不断现有连接）。 */
    private void handleKeep5555(boolean on) {
        AdbManager m = AdbKeepService.sharedAdb;
        getSharedPreferences("adb", MODE_PRIVATE).edit()
                .putString("mode", on ? "classic5555" : "tls").apply();
        if (m == null) return;
        if (on) {
            activateTcpip5555(m);
        } else {
            // 关保活：adbd 回 USB/TLS 模式需要 root/USB 才能发 usb:——这里只切本端模式，
            // adbd 侧 5555 监听保持到手机重启；重连走 tls 分支即可。
            setAdbPairMsg("已切回无线调试模式（adbd 5555 监听保留到重启）", false);
        }
    }

    /** 经已连接会话发 tcpip:5555，然后切模式重连到经典 TCP。 */
    private void activateTcpip5555(final AdbManager m) {
        if (!m.status().connected) {
            setAdbPairMsg("5555 保活：需先连接（TLS 或 USB）再激活", true);
            return;
        }
        setAdbPairMsg("正在把 adbd 切到 tcpip 5555…", false);
        new Thread(new Runnable() {
            @Override public void run() {
                final boolean ok = m.tcpipActivate(5555);
                if (ok) {
                    // adbd 重启监听需要一两秒；切模式后经 5555 重连
                    try { Thread.sleep(1500); } catch (InterruptedException e) { return; }
                    getSharedPreferences("adb", MODE_PRIVATE).edit()
                            .putString("mode", "classic5555").apply();
                    m.connectOnce(lastAdbAddr(m), 5555);
                }
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        setAdbPairMsg(ok ? "5555 保活已激活（重启手机失效）" : "激活失败（看状态行）", !ok);
                        updateAdbCard();
                    }
                });
            }
        }, "aiyayi-tcpip").start();
    }

    private String lastAdbAddr(AdbManager m) {
        String a = m.lastAddr();
        return a.isEmpty() ? "192.168.0.106" : a.split(":")[0];
    }

    private void setAdbPairMsg(String s, boolean isErr) {
        if (adbPairMsg == null) return;
        adbPairMsg.setTextColor(isErr ? Color.parseColor("#FF5C5C") : Color.parseColor("#3DDC84"));
        adbPairMsg.setText(s);
        adbPairMsg.setVisibility(View.VISIBLE);
    }

    /** 状态行：读 sharedAdb 实时快照（未配对/已配对未连/已连接 host:port）。 */
    private void updateAdbCard() {
        if (adbStatus == null) return;
        AdbManager m = AdbKeepService.sharedAdb;
        if (m == null) {
            adbStatus.setText("状态：服务未运行（通知栏「断开」或 force-stop 后如此）");
            return;
        }
        AdbManager.Status s = m.status();
        StringBuilder b = new StringBuilder("状态：");
        if (s.connected) b.append("已连接 ").append(s.addr);
        else if (s.paired) b.append("已配对·待连");
        else b.append("未配对");
        Boolean wd = s.wirelessDebugging;
        if (wd != null) b.append(wd ? " · 无线调试开" : " · 无线调试关");
        if (s.lastError != null && !s.lastError.isEmpty()) b.append(" · ").append(s.lastError);
        adbStatus.setText(b.toString());
    }

    private void showError() {
        mErrorView.setVisibility(View.VISIBLE);
    }

    // ---------- v0.4.2 悬浮「朗读」按钮 ----------

    /** 面板 /api/instance_url -> {ok, url(带 token 的引擎地址), token, source}；取 url 字段。 */
    private void openReadAloud() {
        final android.content.Context ctx = this;
        final String panel = panelUrl();
        new Thread(new Runnable() {
            @Override public void run() {
                String url = null;
                java.net.HttpURLConnection conn = null;
                try {
                    conn = (java.net.HttpURLConnection)
                            new java.net.URL(panel + "api/instance_url").openConnection();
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
                        url = o.optString("url", null);
                    }
                } catch (Exception ignore) {
                    // 兜底链②：API 失败用 WebView 当前地址
                } finally {
                    if (conn != null) try { conn.disconnect(); } catch (Exception ignore) {}
                }
                if (url == null || url.isEmpty()) {
                    final String fromApi = url;
                    runOnUiThread(new Runnable() {
                        @Override public void run() {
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
        if (adbUiHandler != null && adbCardTick != null) adbUiHandler.removeCallbacks(adbCardTick);
        if (mWebView != null) mWebView.destroy();
        super.onDestroy();
    }
}
