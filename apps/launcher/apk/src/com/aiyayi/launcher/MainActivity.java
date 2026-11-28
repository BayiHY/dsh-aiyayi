package com.aiyayi.launcher;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.os.Build;
import android.content.Intent;
import android.os.Bundle;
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
        Button ttsBtn = new Button(this);
        ttsBtn.setText("朗读");
        ttsBtn.setTextColor(Color.WHITE);
        ttsBtn.setTextSize(12);
        ttsBtn.setBackground(square(0xCC4C8DFF, dp(18)));
        FrameLayout.LayoutParams tbp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        tbp.gravity = Gravity.BOTTOM | Gravity.END;
        tbp.bottomMargin = dp(24);
        tbp.rightMargin = dp(16);
        ttsBtn.setLayoutParams(tbp);
        ttsBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { openReadAloud(); }
        });
        root.addView(ttsBtn);

        // v0.2: bring up the resident keep service (FGS) with the panel (design doc 4.2).
        startKeepService();
        requestNotifications();

        if (savedInstanceState != null) mWebView.restoreState(savedInstanceState);
        else mWebView.loadUrl(panelUrl());
    }

    private static android.graphics.drawable.GradientDrawable square(int color, float radiusPx) {
        android.graphics.drawable.GradientDrawable g = new android.graphics.drawable.GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(radiusPx);
        return g;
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
        if (mWebView != null) mWebView.destroy();
        super.onDestroy();
    }
}
