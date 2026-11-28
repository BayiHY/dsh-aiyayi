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
    private static final String PANEL_URL = "http://127.0.0.1:3081/";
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
        mWebView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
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
                if (!mLoadedOnce && "http://127.0.0.1:3081/".equals(url)) mLoadedOnce = true;
            }
        });

        mErrorView = buildErrorView();
        mErrorView.setVisibility(View.GONE);

        FrameLayout root = new FrameLayout(this);
        root.addView(mWebView);
        root.addView(mErrorView);
        setContentView(root);

        // v0.3: 原生「账号设备」浮层入口（README 记录理由：WebView 内容属于 PWA 侧不可改，
        // scheme 拦截会改 WebView 行为；原生悬浮按钮零侵入、面板逻辑零影响）。
        Button accountBtn = new Button(this);
        accountBtn.setText("账号");
        accountBtn.setTextColor(Color.WHITE);
        accountBtn.setTextSize(12);
        accountBtn.setBackground(square(0xCC4C8DFF, dp(18)));
        FrameLayout.LayoutParams abp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        abp.gravity = Gravity.BOTTOM | Gravity.END;
        abp.bottomMargin = dp(24);
        abp.rightMargin = dp(16);
        accountBtn.setLayoutParams(abp);
        accountBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                startActivity(new Intent(MainActivity.this, AccountActivity.class));
            }
        });
        root.addView(accountBtn);

        // v0.2: bring up the resident keep service (FGS) with the panel (design doc 4.2).
        startKeepService();
        requestNotifications();

        if (savedInstanceState != null) mWebView.restoreState(savedInstanceState);
        else mWebView.loadUrl(PANEL_URL);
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
