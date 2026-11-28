package com.aiyayi.launcher;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.view.Window;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * v0.3.1: in-app WebView for the OAuth authorize page (QR flow scanUrl → 303 → zhihu
 * authorize). Result is fetched by AccountActivity's poll loop against qr/status; this
 * activity only renders the third-party page and auto-finishes when the console callback
 * page appears (any URL under dsh.r2049.cn after authorization means the roundtrip ended).
 */
public class OAuthWebActivity extends Activity {
    public static final String EXTRA_URL = "url";

    private WebView web;

    @Override
    @SuppressLint("SetJavaScriptEnabled")
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window w = getWindow();
        if (w != null) { w.setStatusBarColor(Color.parseColor("#101623")); }
        String url = getIntent() == null ? null : getIntent().getStringExtra(EXTRA_URL);
        if (url == null || url.isEmpty()) { finish(); return; }

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#101623"));

        TextView bar = new TextView(this);
        bar.setText("知乎授权 · 完成后自动返回");
        bar.setTextColor(Color.parseColor("#8A93A6"));
        bar.setTextSize(12);
        int p = (int) (12 * getResources().getDisplayMetrics().density);
        bar.setPadding(p, p, p, p);
        root.addView(bar);

        web = new WebView(this);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                return false; // 知乎页内跳转全部放行
            }
            @Override public void onPageFinished(WebView v, String u) {
                // 回调落在控制台域名（授权完成或失败页）→ 收工，由轮询方取结果
                if (u != null && u.startsWith("https://dsh.r2049.cn/")
                        && !u.contains("/api/v1/auth/oauth/")) {
                    setResult(RESULT_OK);
                    finish();
                }
            }
        });
        root.addView(web, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));
        setContentView(root);
        web.loadUrl(url);
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else { setResult(RESULT_CANCELED); finish(); }
    }

    @Override
    protected void onDestroy() {
        if (web != null) web.destroy();
        super.onDestroy();
    }
}
