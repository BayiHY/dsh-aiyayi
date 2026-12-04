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
        // v0.3.2：知乎 openapi 可能对 WebView UA 反检测——伪装标准 Chrome
        String ua = android.webkit.WebSettings.getDefaultUserAgent(this);
        ua = ua.replace("; wv)", ")");
        web.getSettings().setUserAgentString(ua);
        OauthDebug.log(this, "ua", ua);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                // v0.3.2 排障：记录每个放行的 URL（回调形状待实测）
                OauthDebug.log(OAuthWebActivity.this, "load", String.valueOf(req.getUrl()));
                return false; // 知乎页内跳转全部放行
            }
            @Override public void onReceivedError(WebView v, WebResourceRequest req,
                                                  android.webkit.WebResourceError err) {
                OauthDebug.log(OAuthWebActivity.this, "err",
                        req.getUrl() + " " + err.getDescription());
            }
            @Override public void onPageFinished(WebView v, String u) {
                OauthDebug.log(OAuthWebActivity.this, "finished", String.valueOf(u));
                // v0.3.3 收工判定放宽：回调 URL 实测带 /api/v1/auth/oauth/callback?code=…
                // （旧条件 !contains("/oauth/") 把它挡住=永远不收工）。只要落回官方域即收工，
                // 结果交给轮询方判。
                if (u != null && u.startsWith("https://dsh.r2049.cn/")) {
                    OauthDebug.log(OAuthWebActivity.this, "done", "console domain reached");
                    harvestTokenAndFinish(u);
                }
            }
        });
        root.addView(web, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));
        setContentView(root);
        web.loadUrl(url);
    }

    /**
     * v0.4.1 排障定论（协议考古 2026-11-29）：qr/status 对 APP 不可用（fresh qrId 也回
     * expired；网页版 chunk 根本不引用该端点）。官方网页流=callback 后 token 存在
     * /app 页 localStorage["dsh.remote.accessToken"]（camelCase 实锤）。授权落回官方域后
     * 先跳 /app 触发交接，再 evaluateJavascript 读 localStorage 回传；读不到（时序/路径
     * 差异）退回旧行为只回 RESULT_OK。
     */
    private void harvestTokenAndFinish(String landingUrl) {
        // 只在"授权回调完成"场景接管（qr-complete 或 /app 落地）；/oauth/ 中间页不收
        final WebView w = web;
        if (w == null) { setResult(RESULT_OK); finish(); return; }
        final boolean interactiveEnd = landingUrl.contains("/api/v1/auth/oauth/qr-complete")
                || landingUrl.startsWith("https://dsh.r2049.cn/app");
        if (!interactiveEnd) { setResult(RESULT_OK); finish(); return; }
        // 先导航到 /app（token 交接页），加载完成后再读
        w.loadUrl("https://dsh.r2049.cn/app");
        w.setWebViewClient(new WebViewClient() {
            private int reads = 0;
            private void readOnce(final WebView v) {
                v.evaluateJavascript(
                    "(function(){try{var a=localStorage.getItem('dsh.remote.accessToken');"
                  + "var r=localStorage.getItem('dsh.remote.refreshToken');"
                  + "return JSON.stringify({a:a,r:r});}catch(e){return '{}'}})()",
                    new android.webkit.ValueCallback<String>() {
                        @Override public void onReceiveValue(String json) {
                            OauthDebug.log(OAuthWebActivity.this, "harvest", "read" + reads + " " + json);
                            // v0.5.6【smoke U8 实锤】harvest 脚本键名是 a/r（camelCase localStorage
                            // 键读出的值直接打包），has 判定同步改 a/r 键——旧判定永不命中，
                            // 三读全空才回传（其实第一读就有），上层也因键名不匹配扔掉成功收割。
                            boolean has = json != null && json.contains("\"a\":\"");
                            if (has || reads >= 3) {
                                // 拿到 token 或三次读完：回传（无 token 也如实回传，
                                // 上层报"授权完成但令牌未获取"而不是误判过期）
                                android.content.Intent out = new android.content.Intent();
                                out.putExtra("tokenJson", json == null ? "" : json);
                                setResult(RESULT_OK, out);
                                finish();
                                return;
                            }
                            // v0.5.3 案2：localStorage 写入可能在导航完成后仍有时序差
                            //（前端 SPA 异步落 storage）——延迟 1.5s 二次/三次读
                            reads++;
                            v.postDelayed(new Runnable() {
                                @Override public void run() { readOnce(v); }
                            }, 1500);
                        }
                    });
            }
            @Override public void onPageFinished(WebView v, String u2) {
                if (reads > 0) return; // 已在重读循环
                reads = 1;
                v.postDelayed(new Runnable() {
                    @Override public void run() { readOnce(v); }
                }, 1000); // 首读也延迟 1s：给 SPA 一拍落 storage 的余量
            }
        });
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
