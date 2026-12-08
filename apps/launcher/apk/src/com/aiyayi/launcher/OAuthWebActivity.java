package com.aiyayi.launcher;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.Window;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * In-app WebView for the OAuth authorize page.
 *
 * vc33 浏览器流重写（2026-12-06 官方云前端静态分析，Phase A 报告）：官方云现行登录
 * 交接 = 服务端在 OAuth callback 后 302 回跳 return_to、token 走 URL query（SPA main
 * bundle 的 ?token= 处理器 + ThemeToggle 的 dsh.remote.accountToken 存储坐实）；
 * 旧 localStorage["dsh.remote.accessToken"] 通路已死——官方 SPA 里 Z1 只剩 refresh
 * 流调用，公开页零初次写入。历史版本注记：v0.3.1（qr/status 轮询）→ v0.4.1
 * （localStorage a/r 键）→ v0.5.3/0.5.6（延迟重读+键判定修正），全档案在 git。
 *
 * 收割双通道：
 *   主  URL 收割：任何官方域 URL 的 ?token=（accountToken）即回传
 *       （{"a":null,"r":null,"account":"…"}）；?error=（oauth_failed/oauth_state_invalid/…）
 *       显式回传错误码（oauthError extra）。
 *   兜底 localStorage 三键：accountToken（现行）+ accessToken/refreshToken（遗留），
 *       官方域终态页（qr-complete 或 /app 非 /app/login）落地就 地读，
 *       1s 首读 + 1.5s×2 重读；同 origin 即可读，不再导航 /app（旧导航会撞
 *       SPA 守卫重定向把读循环腰斩）。
 *
 * 入口 URL 由 AccountActivity 决定：providers.startUrl（浏览器流，服务端会话
 * cookie 绑定）优先，scanUrl（旧 qr 流）兜底——本页对两者一视同仁。
 */
public class OAuthWebActivity extends Activity {
    public static final String EXTRA_URL = "url";

    private WebView web;
    private boolean finished = false;      // 收工防重入（URL 收割/兜底读/返回键三路竞态）
    private int reads = 0;                 // 兜底读计数（1 起，≤3）
    private boolean readScheduled = false; // 兜底读已排程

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
        // v0.3.2：知乎 openapi 可能对 WebView UA 反检测——伪装标准 Chrome
        String ua = android.webkit.WebSettings.getDefaultUserAgent(this);
        ua = ua.replace("; wv)", ")");
        web.getSettings().setUserAgentString(ua);
        OauthDebug.log(this, "ua", ua);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                String u = String.valueOf(req.getUrl());
                OauthDebug.log(OAuthWebActivity.this, "load", u);
                // 浏览器流主通道：回跳 URL 带 token/error 即收割并取消本次导航
                return harvestFromUrl(u);
            }
            @Override public void onReceivedError(WebView v, WebResourceRequest req,
                                                  android.webkit.WebResourceError err) {
                OauthDebug.log(OAuthWebActivity.this, "err",
                        req.getUrl() + " " + err.getDescription());
            }
            @Override public void onPageFinished(WebView v, String u) {
                OauthDebug.log(OAuthWebActivity.this, "finished", String.valueOf(u));
                if (harvestFromUrl(u)) return;
                if (finished) return;
                if (u != null && u.startsWith("https://dsh.r2049.cn/") && isTerminalLanding(u)) {
                    OauthDebug.log(OAuthWebActivity.this, "done", "terminal landing");
                    startFallbackReads(v);
                }
            }
        });
        root.addView(web, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));
        setContentView(root);
        // vc34：加载前落一行最终 URL（与 shouldOverrideUrlLoading 的 load 行对账，
        // file:// 误加载类问题从此行直接可见）
        OauthDebug.log(this, "open", url);
        web.loadUrl(url);
    }

    /** 官方域终态判定：qr-complete（qr 流终点）或 /app 非 /app/login（浏览器流回跳
     *  落点；/app/login 是浏览器流的起点页与 SPA 守卫弹回页，绝不算终态）。 */
    private static boolean isTerminalLanding(String u) {
        return u.contains("/api/v1/auth/oauth/qr-complete")
                || (u.startsWith("https://dsh.r2049.cn/app")
                    && !u.startsWith("https://dsh.r2049.cn/app/login"));
    }

    /** 主通道：官方域 URL 的 ?token=（accountToken）或 ?error=。true=已收工（调用方应取消导航）。 */
    private boolean harvestFromUrl(String u) {
        if (u == null || finished || !u.startsWith("https://dsh.r2049.cn/")) return false;
        Uri uri = Uri.parse(u);
        String token = uri.getQueryParameter("token");
        if (token != null && !token.isEmpty()) {
            // JWT 形态 base64url；白名单外字符剥除防注入（合法 token 不受影响）
            String safe = token.replaceAll("[^A-Za-z0-9._~-]", "");
            OauthDebug.log(this, "harvest-url", "token.len=" + token.length()
                    + (safe.length() == token.length() ? ""
                       : " stripped=" + (token.length() - safe.length())));
            if (!safe.isEmpty()) {
                android.content.Intent out = new android.content.Intent();
                out.putExtra("tokenJson", "{\"a\":null,\"r\":null,\"account\":\"" + safe + "\"}");
                setResult(RESULT_OK, out);
                finishOAuth();
                return true;
            }
        }
        String error = uri.getQueryParameter("error");
        if (error != null && !error.isEmpty()) {
            OauthDebug.log(this, "url-error", error);
            android.content.Intent out = new android.content.Intent();
            out.putExtra("tokenJson", "");
            out.putExtra("oauthError", error);
            setResult(RESULT_OK, out);
            finishOAuth();
            return true;
        }
        return false;
    }

    /** 兜底通道入口：排程首读（延迟 1s 给 SPA 一拍落 storage 的余量）。 */
    private void startFallbackReads(final WebView v) {
        if (finished || readScheduled || reads > 0) return;
        reads = 1;
        readScheduled = true;
        v.postDelayed(new Runnable() { @Override public void run() { readOnce(v); } }, 1000);
    }

    /** 兜底读一次：三键打包回传；空则 1.5s 后重读，三读全空也如实回传。 */
    private void readOnce(final WebView v) {
        if (finished) return;
        readScheduled = false;
        v.evaluateJavascript(
            "(function(){try{var a=localStorage.getItem('dsh.remote.accessToken');"
          + "var r=localStorage.getItem('dsh.remote.refreshToken');"
          + "var c=localStorage.getItem('dsh.remote.accountToken');"
          + "return JSON.stringify({a:a,r:r,account:c});}catch(e){return '{}'}})()",
            new android.webkit.ValueCallback<String>() {
                @Override public void onReceiveValue(String json) {
                    OauthDebug.log(OAuthWebActivity.this, "harvest", "read" + reads + " " + json);
                    boolean has = json != null
                            && (json.contains("\"a\":\"") || json.contains("\"account\":\""));
                    if (has || reads >= 3) {
                        // 拿到 token 或三次读完：回传（无 token 也如实回传，上层报
                        // "授权已完成但令牌未获取"而不是误判过期）
                        android.content.Intent out = new android.content.Intent();
                        out.putExtra("tokenJson", json == null ? "" : json);
                        setResult(RESULT_OK, out);
                        finishOAuth();
                        return;
                    }
                    // localStorage 写入可能在导航完成后仍有时序差——延迟重读
                    reads++;
                    readScheduled = true;
                    v.postDelayed(new Runnable() {
                        @Override public void run() { readOnce(v); }
                    }, 1500);
                }
            });
    }

    private void finishOAuth() {
        finished = true;
        finish();
    }

    @Override
    public void onBackPressed() {
        if (finished) return;
        if (web != null && web.canGoBack()) web.goBack();
        else { setResult(RESULT_CANCELED); finished = true; finish(); }
    }

    @Override
    protected void onDestroy() {
        if (web != null) web.destroy();
        super.onDestroy();
    }
}
