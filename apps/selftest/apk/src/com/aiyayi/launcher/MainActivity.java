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
    private static final String PANEL_PREFERRED_PORT = String.valueOf(PortRegistry.SELF_PANEL_FALLBACK);   // selftest 变体（统一口径）
    // 面板端口动态化适配：先试首选 3091，失败读 panel-port.json 拿实际端口（launcher 随机回退时写入）。
    private static String panelUrl() {
        // v0.5.1 修（诊断 §3①）：launcher 重启竞态窗口读不到 panel-port.json——原实现
        // 读不到直接回落 3081（可能也是错的）。加重试 3 次×1s；仍读不到才回落 3081。
        for (int attempt = 0; attempt < 3; attempt++) {
            for (String path : new String[]{
                    "/sdcard/1/dsh/panel-port-selftest.json",
                    "/storage/emulated/0/1/dsh/panel-port-selftest.json"}) {
                try {
                    java.io.BufferedReader r = new java.io.BufferedReader(
                            new java.io.FileReader(path));
                    StringBuilder sb = new StringBuilder();
                    String line;
                    while ((line = r.readLine()) != null) sb.append(line);
                    r.close();
                    org.json.JSONObject o = new org.json.JSONObject(sb.toString());
                    int port = o.optInt("port", 0);
                    if (port > 1024 && port != PortRegistry.SELF_PANEL_FALLBACK) return "http://127.0.0.1:" + port + "/";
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

    // ---- selftest-adb 改造：迁移入口门禁（5555 不通不让进）----
    /** 后台打 /api/adb5555/status（只探不改），回调主线程决定跳转或弹引导框。
     *  判据与 launcher.py 端点一致：reachable==true 才算通；请求失败=不通。 */
    /** 本地 TCP 探测 127.0.0.1:5555（只建连即关，不发 adb 命令、不改连接状态）。 */
    private static boolean probe5555Local() {
        java.net.Socket s = new java.net.Socket();
        try {
            s.connect(new java.net.InetSocketAddress(PortRegistry.ADB_HOST, PortRegistry.ADB_PORT), 2000);
            return true;
        } catch (Exception e) {
            return false;
        } finally {
            try { s.close(); } catch (Exception ignore) { }
        }
    }

    private void gateMigrateByAdb5555() {
        // 本地 socket 主判据：APP 与手机共享网络栈，5555 TCP 可达性与端点/面板版本无关，
        // 绕开 3091 旧 launcher 的 404 和 3093 端点无 adb 二进制的 probe-failed。
        toast("检测 5555 adb 中…");
        new Thread(new Runnable() {
            @Override public void run() {
                boolean reachable = probe5555Local();
                String err = reachable ? null : "not-device";
                final boolean ok = reachable;
                final String why = err;
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (ok) {
                            startActivity(new Intent(MainActivity.this, MigrationActivity.class));
                        } else {
                            showAdb5555GateDialog(why);
                        }
                    }
                });
            }
        }, "adb5555-gate").start();
    }

    /** 5555 不通引导框：说明原因 + 按钮跳手机调试页（aiyayi://adb），照 YiYiTools adbReady 门禁模式。 */
    private void showAdb5555GateDialog(String why) {
        String msg = "迁移需要先在手机调试中检测 127.0.0.1:5555 adb 可达。\n"
                + "当前检测：" + (why == null || why.isEmpty() ? "未通过" : why)
                + "\n请到「手机调试（ADB）」页确认设备状态后重试。";
        new android.app.AlertDialog.Builder(this)
                .setTitle("5555 adb 未就绪")
                .setMessage(msg)
                .setPositiveButton("去手机调试", new android.content.DialogInterface.OnClickListener() {
                    @Override public void onClick(android.content.DialogInterface d, int w) {
                        try {
                            startActivity(new Intent(MainActivity.this, AdbActivity.class));
                        } catch (Exception e) { toast("打开手机调试页失败：" + e.getMessage()); }
                    }
                })
                .setNegativeButton("返回", null)
                .show();
    }

    private static String readHttpBody(java.io.InputStream in) throws Exception {
        if (in == null) return "";
        java.io.ByteArrayOutputStream b = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
        in.close();
        return b.toString("UTF-8");
    }

    private WebView mWebView;
    private LinearLayout mErrorView;
    private boolean mLoadedOnce = false;
    /** vc35：待补授权的 getUserMedia 请求（onPermissionRequest 触发系统 RECORD_AUDIO
     *  弹窗时挂起；onRequestPermissionsResult 里授予后重新 grant，用毕置空）。 */
    private android.webkit.PermissionRequest pendingMicRequest;

    // ==================== vc12x：鉴权失效自动恢复（壳侧探针+iframe 无感换新 token） ====================
    // 背景（2026-12-19 00:20 ws-autoreload 调查+实弹探测坐实）：引擎 token=launchToken
    // 进程级轮换，引擎重启后 WebView iframe（DSH 工作区）持旧 token URL → 引擎对 API
    // 一律 401 → 用户表现=工作区"无法新建会话"。cookie 是 HttpOnly 主机域
    // （CookieManager 读不到），面板的 dshIframeRefresh 只挂在"面板按钮重启完成"钩子——
    // 壳自动重拉引擎（或引擎自行轮换）后 iframe 永不刷新。本段=壳侧兜底：
    // 周期探针 + onPageFinished 探针，判定失效就向面板主文档注入 JS 换 iframe src。
    // 红线：不改引擎、不改前端上游包、绝不自动重启引擎（重启归既有拉起链）。
    // ★变体无关：端口全用 EngineManager.ENGINE_PORT / GuestSetup.PANEL_PORT 常量，
    //  自测壳（3092/3093）与生产壳（3090/3091）同一份逻辑零拷贝复用。

    /** 探针周期（毫秒）。引擎稳定运行时每 30s 查一次，开销=一次 evaluateJavascript。 */
    private static final long AUTH_PROBE_INTERVAL_MS = 30_000L;
    /** 恢复动作防抖窗：一次恢复后 90s 内不再重复（引擎崩溃重启窗口连报多次的教训，
     *  22:58-23:01 连报 4 次——窗内反复刷 iframe 反而打断"用户在输入框打字"）。 */
    private static final long AUTH_RECOVER_COOLDOWN_MS = 90_000L;
    /** 探针冷启动延迟：onCreate 后先给拉起链/孤儿接管 40s，别在启动窗口乱探。 */
    private static final long AUTH_PROBE_START_DELAY_MS = 40_000L;
    /** 连续"引擎 HTTP 死"判死次数阈值——达阈值暂停探针（引擎没了，刷 iframe 无意义，
     *  等拉起链收口后再探）。避免崩溃窗口每 30s 空转。 */
    private static final int AUTH_ENGINE_DEAD_SKIP = 2;

    private final Handler mAuthProbeHandler = new Handler(Looper.getMainLooper());
    private Runnable mAuthProbeRunnable;
    private volatile long mLastRecoverAt = 0L;
    private volatile int mEngineDeadStreak = 0;
    /** 恢复动作单飞标记：一次恢复在途（JS 已注入未回调）时不叠加第二次。 */
    private volatile boolean mRecoverInFlight = false;

    /** 启动探针心跳（onCreate 尾调用一次；幂等——重复调用不叠加）。 */
    private void startAuthProbe() {
        if (mAuthProbeRunnable != null) return; // 已在跑
        mAuthProbeRunnable = new Runnable() {
            @Override public void run() {
                try { probeAuthStale(false); } catch (Throwable ignore) {}
                mAuthProbeHandler.postDelayed(this, AUTH_PROBE_INTERVAL_MS);
            }
        };
        mAuthProbeHandler.postDelayed(mAuthProbeRunnable, AUTH_PROBE_START_DELAY_MS);
        EngineLog.append(this, "[auth-probe] 探针心跳挂上（" + (AUTH_PROBE_START_DELAY_MS / 1000)
                + "s 后首轮，周期 " + (AUTH_PROBE_INTERVAL_MS / 1000) + "s）");
    }

    /**
     * 探针主判定：壳内存 token（vc128 起走 EngineManager.tokenSnap() 免锁快照）是否比
     * WebView iframe 里的旧。
     * 线程纪律：本方法所有入口（心跳 Runnable/onPageFinished/onResume）都在主线程——
     * 这里只做零阻塞检查，网络探测丢后台线程（NetworkOnMainThreadException 红线），
     * 结果 post 回主线程再 evaluateJavascript（WebView 调用必须主线程）。
     * 判定链（每步都短路，不满足直接返回）：
     *  ①引擎没跑（running=false 或 token 空）→ 返回（拉起链负责，探针不掺和）；
     *  ②在防抖冷却窗内 → 返回；
     *  ③（后台线程）引擎 HTTP 不可达（连"401 门"都没有）→ 计死数，达
     *    AUTH_ENGINE_DEAD_SKIP 暂停到恢复（崩溃窗口静默，不刷 iframe）；
     *  ④WebView 主文档不是面板页 → 返回（iframe 池形态不适用）；
     *  ⑤（主线程）注入 JS 读 iframe.src 的 token 与内存 token 比对：相等=健康（清死数）；
     *    不等=失效 → 换 src。
     * 判据②③⑤合并收口，只在"引擎活+主文档在面板页+token 确实错位"时动作——天然防抖。
     */
    private void probeAuthStale(final boolean fromPageLoad) {
        if (isFinishing() || mWebView == null) return;
        // vc128(ANR锁病修复)：主线程零等待——token 走免锁快照 tokenSnap()、isRunning 走
        // volatile 免锁读（旧 synchronized 版会撞 start() 持锁读 stdout 的锁，冷启窗内
        // 主线程白等数十秒 → Input dispatching 5000ms ANR，21:27 trace 实锤）。
        // 判定顺序对齐简报刀③：isRunning=false（引擎未就绪/拉起中）直接跳过探针，
        // 冷启窗口不白撞锁也不发白探测。
        final String curTok = EngineManager.tokenSnap();
        if (!EngineManager.isRunning()) return;     // ①a 引擎未就绪：探针跳过（拉起链负责）
        if (curTok == null || curTok.isEmpty()) return; // ①b token 未捕获：同样跳过
        long now = System.currentTimeMillis();
        if (now - mLastRecoverAt < AUTH_RECOVER_COOLDOWN_MS) return; // ②冷却窗统一管，页面触发也不例外（防崩溃窗口页面反复加载连刷）
        if (mRecoverInFlight) return;
        // ④主文档必须是面板页（iframe 形态才适用；引擎直载页无 iframe 池）。端口用
        // GuestSetup.PANEL_PORT（变体感知），不写死；getUrl 只在主线程调（入口均主线程）。
        String wvUrl = null;
        try { wvUrl = mWebView.getUrl(); } catch (Throwable ignore) {}
        if (wvUrl == null || !wvUrl.startsWith("http://127.0.0.1:" + GuestSetup.PANEL_PORT)) return; // ④
        // ③网络探测丢后台线程（引擎端口 HTTP 一发，2.5s 预算）
        new Thread(new Runnable() { @Override public void run() {
            boolean reachable = false;
            try {
                java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                        new java.net.URL("http://127.0.0.1:" + EngineManager.ENGINE_PORT + "/").openConnection();
                c.setConnectTimeout(1500); c.setReadTimeout(1500);
                int code = c.getResponseCode();
                c.disconnect();
                reachable = (code > 0);   // 401/200 都算门在听
            } catch (Throwable ignore) {}
            final boolean ok = reachable;
            runOnUiThread(new Runnable() { @Override public void run() {
                if (isFinishing() || mWebView == null) return;
                if (!ok) {  // ③死：计死数静默（崩溃窗口不刷 iframe）
                    mEngineDeadStreak++;
                    if (mEngineDeadStreak == AUTH_ENGINE_DEAD_SKIP) {
                        EngineLog.append(MainActivity.this, "[auth-probe] 引擎 HTTP 连续 " + mEngineDeadStreak
                                + " 轮不可达——探针静默（等拉起链收口）");
                    }
                    return;
                }
                mEngineDeadStreak = 0;
                // ⑤读 iframe token 并比对（JS 在面板主文档上下文执行；iframe.src 是 DOM 属性，
                // 跨源只挡 contentDocument 不挡属性读写）。选择器收窄到「本引擎端口带 token 的
                // iframe」——remote/official 标签的 iframe 不带本引擎 token 参数，绝不被误伤。
                // ★CSS 选择器用单引号串内裸双引号（属性值引号无需转义）；Java 层不写 \\\"
                //  反斜杠——编译期值含字面反斜杠会污染 CSS 选择器（querySelector 抛错）。
                final String js =
                    "(function(){try{" +
                    "var f=document.querySelector('iframe[src*=\"127.0.0.1:" + EngineManager.ENGINE_PORT + "/?token=\"]');" +
                    "if(!f) return 'no-iframe';" +
                    "var s=f.getAttribute('src')||'';" +
                    "var m=s.match(/[?&]token=([A-Za-z0-9_.\\-]+)/);" +
                    "return m?m[1]:'no-token';" +
                    "}catch(e){return 'err:'+e.message}})()";
                try {
                    mWebView.evaluateJavascript(js, new android.webkit.ValueCallback<String>() {
                        @Override public void onReceiveValue(String v) {
                            try {
                                String r = v == null ? "" : v.replaceAll("^\"|\"$", "");
                                if ("no-iframe".equals(r)) return;           // 没开过 DSH 页：无事
                                if (r.startsWith("err:") || "no-token".equals(r)) return; // 读不动：不猜不动作
                                final String iframeTok = r;
                                // vc128(ANR锁病修复)：回调起点一次取本方法局部快照——同一次
                                // 判定内比较/恢复用同一 token 值（旧代码两处 EngineManager.token()
                                // 分离读，token 恰在两读之间轮换时会错判/换错地址）。
                                // 快照读在 WebView 回调线程（主线程）：免锁 tokenSnap()，零阻塞。
                                final String snapTok = EngineManager.tokenSnap();
                                if (snapTok == null || snapTok.isEmpty()) return; // 快照已清（stop/重拉中）：本轮不动作
                                if (iframeTok.equals(snapTok)) { // 健康（iframe 与引擎同 token，用当下内存值复核防竞态）
                                    mEngineDeadStreak = 0;
                                    return;
                                }
                                // 失效坐实：iframe 持旧 token 且引擎新 token 在内存——换 src
                                recoverIframe(snapTok);
                            } catch (Throwable ignore) {}
                        }
                    });
                } catch (Throwable ignore) {}
            } });
        } }, "aiyayi-auth-probe").start();
    }

    /**
     * 恢复动作：向面板主文档注入 JS，把 DSH iframe 的 src 换成带新 token 的引擎 URL。
     * ★不做 viewDsh hidden 门（评估后删）：换 iframe.src 只重载 iframe 自己的文档，
     *  面板控制台 DOM 与用户在面板页的任何输入零触碰；DSH 视图隐藏时换 src=后台预热，
     *  用户切回 DSH 时已是新会话（比等到切回再修少一次白屏）。要保护的输入只有
     *  iframe 内未发送文本——401 态下它反正发不出去（发送必 401），与面板
     *  dshIframeRefresh（重启完成钩子）同语义：换新地址打断的是已死会话。
     * ★防抖：mLastRecoverAt 冷却窗在探针入口②统一判；本方法自身只在
     *  "探针判定失效"后单飞执行（mRecoverInFlight 防叠加）。
     */
    private void recoverIframe(final String newTok) {
        if (mRecoverInFlight) return;
        mRecoverInFlight = true;
        mLastRecoverAt = System.currentTimeMillis();
        final String js =
            "(function(){try{" +
            "var f=document.querySelector('iframe[src*=\"127.0.0.1:" + EngineManager.ENGINE_PORT + "/?token=\"]');" +
            "if(!f) return 'no-iframe';" +
            "f.src='http://127.0.0.1:" + EngineManager.ENGINE_PORT + "/?token=" + newTok + "';" +
            "return 'ok';" +
            "}catch(e){return 'err:'+e.message}})()";
        try {
            mWebView.evaluateJavascript(js, new android.webkit.ValueCallback<String>() {
                @Override public void onReceiveValue(String v) {
                    mRecoverInFlight = false;
                    String r = v == null ? "" : v.replaceAll("^\"|\"$", "");
                    if ("ok".equals(r)) {
                        EngineLog.append(MainActivity.this, "[auth-recover] DSH iframe 已换新 token URL（旧 token 401 错位实证，新 token 前缀 "
                                + newTok.substring(0, Math.min(4, newTok.length())) + "***）");
                        BootLogFeed.ok("[auth-recover] 鉴权失效自动恢复：DSH 页已无感换新地址");
                    } else {
                        // no-iframe（探针→恢复间 iframe 消失）/err：冷却窗已记，90s 后探针再判
                        EngineLog.append(MainActivity.this, "[auth-recover] 恢复未执行（" + r + "）——冷却窗照记");
                    }
                }
            });
        } catch (Throwable t) {
            mRecoverInFlight = false;
            EngineLog.append(this, "[auth-recover] 注入失败: " + t.getClass().getSimpleName());
        }
    }

    // ---- vc61（2026-12-06）：壳层下拉刷新（观察式，零新依赖，不引 androidx）----
    // 手势全程旁观（dispatchTouchEvent 只读不消费、不注入），WebView 滚动行为零劫持：
    // 未到顶的下拉照常滚页面；到顶（scrollY==0，含内容不足一屏）继续下拉超阈值才 reload。
    // 插页/自举页在前台时（ContentView 首子非本壳 root）DOWN 即不武装，只伺服面板层；
    // 触发条件还要 mWebView 真挂在前台层（换层约定的 getParent 摘挂天然兼容，永不越层触发）。
    private static final int PULL_REFRESH_DP = 80;   // 触发阈值（SwipeRefresh 默认 64dp，取稳一点）
    private static final int PULL_CANCEL_DP = 16;    // 触发前上滑取消余量
    private float mPullStartY = 0f;
    private int mPullPointerId = -1;
    private boolean mPullArmed = false;              // DOWN 时壳在前台且页面在顶 → 本轮有资格
    private boolean mPullConsumed = false;           // 本轮已触发（防重复 reload）

    @Override
    public boolean dispatchTouchEvent(android.view.MotionEvent ev) {
        trackPullRefresh(ev);
        return super.dispatchTouchEvent(ev);
    }

    private void trackPullRefresh(android.view.MotionEvent ev) {
        try {
            switch (ev.getActionMasked()) {
                case android.view.MotionEvent.ACTION_DOWN: {
                    // vc19/vc23：对话视图（/dsh）下拉完全不武装——聊天 iframe 内部滚动全交
                    // 页面自己；只在标签页视图（根路径）武装。vc23 取证：SPA pushState 后
                    // WebView.getUrl() 会同步 /dsh；武装判据再加页面就绪态（mLoadedOnce）——
                    // 面板 HTML 未加载完时钩子必不存在，武装了也只能回落 reload（=假触发源）。
                    String du = null;
                    try { du = mWebView == null ? null : mWebView.getUrl(); } catch (Throwable ignore) {}
                    mPullArmed = mWebView != null && panelShellInFront() && mLoadedOnce
                            && (du == null || !du.contains("/dsh"))
                            && mWebView.getScrollY() <= 0;
                    mPullStartY = ev.getY();
                    mPullPointerId = ev.getPointerId(0);
                    mPullConsumed = false;
                    if (mPullArmed) {
                        EngineLog.append(this, "[pull] armed url=" + du
                                + " scrollY=" + mWebView.getScrollY());   // vc23 取证线
                    }
                    break;
                }
                case android.view.MotionEvent.ACTION_MOVE: {
                    if (mPullConsumed || !mPullArmed || mWebView == null) break;
                    int pi = ev.findPointerIndex(mPullPointerId);
                    if (pi < 0) break;
                    float dy = ev.getY(pi) - mPullStartY;
                    float dens = getResources().getDisplayMetrics().density;
                    if (dy > PULL_REFRESH_DP * dens && mWebView.getScrollY() <= 0) {
                        mPullConsumed = true;
                        EngineLog.append(this, "[pull] 触发阈值 dy=" + (int) dy);   // vc23 取证线
                        // vc19：武装时必非 /dsh（DOWN 已判否）——标签页视图走钩子只刷标签，
                        // 引擎页等无钩子页面静默回落整页 reload。
                        // vc107③（案Z2③ 收口，对齐生产壳 vc106/vc107 同款）：pull 主手势=
                        // 整页 reload（页内导航，vc99 路径）——标签页级刷新退役。vc106 只改了
                        // 生产壳 MainActivity、自测壳漏改（0.4.45 实测"下拉一直标签页刷新"
                        // 根因）；本批双壳对齐，钩子探针随页面层一并退役（直接 reload）。
                        EngineLog.append(this, "[pull] 命中阈值→整页 reload");
                        toast("刷新中…");
                        if (mWebView != null) mWebView.evaluateJavascript(
                                "window.location.reload();", null);
                    } else if (dy < -PULL_CANCEL_DP * dens) {
                        mPullArmed = false; // 上滑取消，本轮手势作废（不重武装）
                    }
                    break;
                }
                case android.view.MotionEvent.ACTION_UP:
                case android.view.MotionEvent.ACTION_CANCEL:
                    mPullArmed = false;
                    mPullConsumed = false;
                    mPullPointerId = -1;
                    break;
                default:
                    break;
            }
        } catch (Throwable t) {
            // 手势观察绝不影响触摸链路
        }
    }

    /** 面板壳层是否在前台：ContentView 首子 ViewGroup 里挂着 mWebView（插页/自举页=LinearLayout 整体换层，判否）。 */
    private boolean panelShellInFront() {
        android.view.ViewGroup content = findViewById(android.R.id.content);
        if (content == null || content.getChildCount() == 0 || mWebView == null) return false;
        android.view.View top = content.getChildAt(0);
        return top instanceof android.view.ViewGroup
                && ((android.view.ViewGroup) top).indexOfChild(mWebView) >= 0;
    }

    /** vc18：当前是否停在对话视图（PWA SPA 路由 /dsh，聊天 iframe 所在页）——
     *  下拉刷新作用域判据：/dsh 走标签页钩子（聊天不陪绑），其余视图整页 reload。 */
    private boolean inDshView() {
        try {
            String u = mWebView.getUrl();
            return u != null && u.contains("/dsh");
        } catch (Throwable t) {
            return false;
        }
    }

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
        // vc52 修（2026-12-10 对照试验定位，镜像生产壳 vc75）：熄屏后正在播的 audio 不断，
        // 但 Chromium 把渲染器冻结连带 TTS 队列推进链（哨兵 timer/pump）停摆，下一句不接。
        // 本机实证（2026-12-10）：WebView 沙盒渲染进程在熄屏时被冻结（u0_i9717/i9718
        // SandboxedProcessService 进程存在），setRendererPriorityPolicy 是 Android 暴露给
        // WebView 的唯一渲染器优先级闸口。IMPORTANT + waivedWhenNotVisible=true：
        // 不可见时渲染器仍保活不冻结，音频链（TTS 队列）持续推进。
        // 注：简报原写的 RENDERER_PRIORITY_IMPORTANT_FOR_AUDIO 在 AOSP 不存在
        // （WebView.java 只有 WAIVED/BOUND/IMPORTANT 三值），IMPORTANT 是
        // API 26+ 渲染器最高保活档，本壳 minSdk=26 免版本闸。
        mWebView.setRendererPriorityPolicy(
                WebView.RENDERER_PRIORITY_IMPORTANT, true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        // vc33 修：语音输入前置件——实现 onPermissionRequest（原为裸 WebChromeClient，
        // 网页 getUserMedia({audio:true}) 的 RESOURCE_AUDIO_CAPTURE 请求默认被拒，
        // 网页 voice-input 把失败标成「麦克风权限未开启」）。授权策略：RECORD_AUDIO
        // 已授予 → 只 grant 音频捕获子集；未授予 → deny + 触发一次运行时授权请求
        // （仅用户点语音这个意图明确时机弹系统弹窗；多次拒绝后系统自动静默降级，
        // 不会重复骚扰），网页文案自带「去设置开权限」指引。
        mWebView.setWebChromeClient(new android.webkit.WebChromeClient() {
            @Override
            public void onPermissionRequest(final android.webkit.PermissionRequest request) {
                runOnUiThread(new Runnable() { @Override public void run() {
                    try {
                        // 只放行明确批准的子集：RESOURCE_AUDIO_CAPTURE（RECORD_AUDIO 已授予时）。
                        boolean micOk = checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)
                                == android.content.pm.PackageManager.PERMISSION_GRANTED;
                        java.util.ArrayList<String> ok = new java.util.ArrayList<>();
                        boolean hasAudio = false;
                        for (String r : request.getResources()) {
                            if (android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) hasAudio = true;
                            if (android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r) && micOk) ok.add(r);
                        }
                        if (!ok.isEmpty()) {
                            request.grant(ok.toArray(new String[0]));
                        } else {
                            request.deny();
                            if (!micOk && hasAudio) {
                                // vc35：挂起本次请求——用户在系统弹窗点允许后由
                                // onRequestPermissionsResult 重新 grant（原实现结果
                                // 无人接，弹窗通过后 WebView 层授权永远不落）。
                                try { pendingMicRequest = request; } catch (Throwable ignore) {}
                                requestPermissions(
                                        new String[]{android.Manifest.permission.RECORD_AUDIO}, 9001);
                            }
                        }
                    } catch (Throwable t) {
                        EngineLog.append(MainActivity.this, "perm-req fail: " + t.getClass().getSimpleName());
                        try { request.deny(); } catch (Throwable ignore) {}
                    }
                }});
            }
            // vc10x（2026-12-18 引擎检查"点升级没反应"）：WebChromeClient 缺 onJsConfirm/
            // onJsAlert——window.confirm()/alert() 被静默吞（confirm 返回 false→falsy→
            // onclick return，点升级零反应）。vc76 同族病（当时只把 /bk 改了 DOM 确认，
            // 其余 confirm 调用点还裸着）。补真弹窗实现：AlertDialog 承载，杜绝静默吞。
            @Override
            public boolean onJsConfirm(android.webkit.WebView view, String url,
                                       String message, android.webkit.JsResult result) {
                try {
                    new android.app.AlertDialog.Builder(MainActivity.this)
                            .setMessage(message)
                            .setPositiveButton("确定", (d, w) -> result.confirm())
                            .setNegativeButton("取消", (d, w) -> result.cancel())
                            .setOnCancelListener(d -> result.cancel())
                            .show();
                } catch (Throwable t) {
                    EngineLog.append(MainActivity.this, "onJsConfirm fail: " + t.getClass().getSimpleName());
                    try { result.cancel(); } catch (Throwable ignore) {}
                }
                return true;
            }
            @Override
            public boolean onJsAlert(android.webkit.WebView view, String url,
                                     String message, android.webkit.JsResult result) {
                try {
                    new android.app.AlertDialog.Builder(MainActivity.this)
                            .setMessage(message)
                            .setPositiveButton("确定", (d, w) -> result.confirm())
                            .setOnCancelListener(d -> result.cancel())
                            .show();
                } catch (Throwable t) {
                    EngineLog.append(MainActivity.this, "onJsAlert fail: " + t.getClass().getSimpleName());
                    try { result.cancel(); } catch (Throwable ignore) {}
                }
                return true;
            }
        }); // v0.3.3 积压项：console/弹窗等 chrome 行为支持；vc33 补 getUserMedia 捕获授权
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
                        // selftest-adb 改造：迁移入口门禁——先经 launcher.py /api/adb5555/status
                        // 检测 5555 可达（后台线程，绝不堵 UI），通了才进页；不通弹引导框跳手机调试页。
                        gateMigrateByAdb5555();
                        return true;
                    }
                    if ("panel-hotfix".equals(host)) { // vc39 面板热修：进迁移页；vc42 起 run=1 一步触发摘除（开页不自动跑，能力链保留）
                        Intent hi = new Intent(MainActivity.this, MigrationActivity.class);
                        startActivity(hi);
                        return true;
                    }
                    if ("selftest-tools".equals(host)) { // selftest v0.2：四区工具页（体检/练靶/扳机/沙盒）
                        startActivity(new Intent(MainActivity.this, YiYiToolsActivity.class));
                        return true;
                    }
                    // vc54 ①：engine-start/env-upgrade 深链——路由核 deeplinkRoute 单测覆盖；
                    // 最小拦截不碰正常导航（先例教训）。
                    String act = deeplinkRoute(u.getScheme(), host);
                    if (act != null) {
                        if ("engine-start".equals(act)) {
                            handleEngineStartLink();
                        } else if ("env-upgrade".equals(act)) {
                            handleEnvUpgradeLink(u);
                        } else if ("base-import".equals(act)) { // selftest-v0.4.47：面板 base 卡本地导入
                            handleBaseImportLink();
                        } else if ("engine-npm-upgrade".equals(act)) { // vc56 ①：引擎线上源轻量升级
                            handleEngineNpmUpgradeLink(u);
                        } else if ("engine-rollback".equals(act)) { // vc58 ④：快修还原（vc57 挂死现场）
                            handleEngineRollbackLink();
                        } else if ("open-external".equals(act)) { // vc20：长按标签→外部浏览器打开
                            if ("1".equals(u.getQueryParameter("copy"))) {   // vc26：复制链接分支
                                String cu = decodeExternalUrl(u.getQueryParameter("u"));   // vc27
                                if (cu == null || cu.isEmpty()) toast("复制失败：URL 无法解析");
                                else copyExternalUrl(cu);
                            } else {
                                handleOpenExternal(u);
                            }
                        }
                        return true; // 未知 aiyayi:// 一律吃掉：绝不交给外部浏览器/不触发加载
                    }
                    return true; // 未知 aiyayi://（deeplinkRoute null 不会到这）双保险吃掉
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
                // vc23 取证线：每次主文档加载完成记录 URL——刷新链/console 残留两病取证时
                // 直接对照「当时 WebView 到底加载的是谁」（3093 新资产 or 别的口旧资产）。
                if (url != null && url.startsWith("http://127.0.0.1:")) {
                    EngineLog.append(MainActivity.this, "[page-finished] " + url);
                }
                // vc12x：主文档（面板页）加载完成即探一次——引擎刚轮换完 token、面板页已经
                // 重载的场景，靠页面加载这个天然时机即时恢复，不等 30s 心跳（仍走冷却窗/
                // 判据链，绝不停探也不乱刷）。
                if (url != null && url.startsWith("http://127.0.0.1:" + GuestSetup.PANEL_PORT)) {
                    try { probeAuthStale(true); } catch (Throwable ignore) {}
                }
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
                        // vc37：孤儿接管恢复——落 3093 管理页（不再直载 3092 token 页，
                        // 入口唯一=管理页「进入 DSH」；3093 未起时探测后回落引擎页）。
                        boolean p91 = false;
                        for (int i = 0; i < 8; i++) {
                            if (panelProbe()) { p91 = true; break; }
                            try { Thread.sleep(1500); } catch (InterruptedException ie) { return; }
                        }
                        // vc53 c)：接管路径挂看门狗——APP 重启+引擎接管后，面板 proot 可能是
                        // vc52 冻结案残留的孤儿（startPanel 不会跑=看门狗没挂靠点）。挂上后
                        // 冻结面板（TCP 通但 HTTP 零应答的 lost-wakeup 形态）90s 内被判定重启。
                        // vc92：冷启动接管加载控制页前再验一次引擎 HTTP——panelProbe 循环
                        // 最长 12s，期间 3092 可能冻死；HTTP 不活则停拉起页，绝不 loadUrl 控制页
                        // vc97 修断点（vc96 回归）：引擎 HTTP 不活=引擎没起，此时绝不「停拉起页等死」，
                        // 必须自动点火——否则引擎永远不会被拉起（vc96 的死锁根：等引擎活但没人启动它）。
                        // vc101（李浩 12-17）：去掉 15s 短宽限——引擎真活=秒活走接管；引擎 HTTP
                        // 判死即点火，不再空等十几秒（原 waitEngineHttpGrace 空等既多余又曾卡死不返回）。
                        if (EngineManager.engineHttpAlive()) {
                            // 秒活，正常走接管分支
                        } else {
                            // 引擎判死：直接自动点火（必须自己拉起，不等宽限）
                            runOnUiThread(new Runnable() { @Override public void run() {
                                showEngineDown();
                            } });
                            runOnUiThread(new Runnable() { @Override public void run() {
                                startEngineFlow();
                            } });
                            return;
                        }
                        PanelWatchdog.notePanelUp(MainActivity.this);
                        // vc98：接管分支也统一走就绪闸——vc97 这里在 3093 判活 12s 全败时
                        // 直载 3092 token 页，绕过 3093 判活="没起好就窜"的另一处出口。
                        // 改为 jumpToControlIfReady：双口 HTTP 活才进 3093；未就绪停拉起页轮询；
                        // 3092 单活而 3093 死也绝不回窜 token 页（继续等控制页起来）。
                        runOnUiThread(new Runnable() { @Override public void run() {
                            jumpToControlIfReady(null);
                        } });
                        return;
                    }
                    return; // 端口活但无 token：交给用户在插页/面板处理，别瞎跳
                }
                // vc92：端口活但无 token 的死角——onCreate 尾部会 loadUrl(panelUrl())
                // 预载控制页；此处引擎 HTTP 若不活则不许预载，改停拉起页。
                // vc97 修断点（vc96 回归·主死分支）：引擎 HTTP 不活=引擎没起，必须自己点火
                // （vc96 曾在此空转后 return，点火链被整段跳过=鸡生蛋死锁）。
                // vc101（李浩 12-17）：去掉 15s 短宽限——引擎 HTTP 判死即点火，不等；
                // 引擎真活则落到下面既有链（isRunning/案5/autoGo），由 start() 前后的 60s 长宽限兜。
                if (!EngineManager.engineHttpAlive()) {
                    if (EngineManager.isRunning()) return; // 正在拉：不打扰
                    runOnUiThread(new Runnable() { @Override public void run() {
                        if (!isFinishing()) showEngineDown();
                    } });
                    runOnUiThread(new Runnable() { @Override public void run() {
                        if (!isFinishing()) startEngineFlow();
                    } });
                    return;
                }
                if (EngineManager.isRunning()) return; // 正在拉：不打扰
                // ===== 案5②（引擎解耦·与生产壳同款，3093 面板口径）=====
                final boolean engineInstalled = new File(EngineManager.rootfsDir(MainActivity.this),
                        "opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js").isFile();
                if (!panelProbe()) {
                    new Thread(new Runnable() { @Override public void run() {
                        boolean ok = false;
                        try { ok = EngineManager.startPanelDirect(MainActivity.this); } catch (Throwable ignore) {}
                        EngineLog.append(MainActivity.this, "[案5] 面板预拉（引擎解耦态）: "
                                + (ok ? "ok" : "未确认"));
                    } }, "aiyayi-panel-first").start();
                }
                // 0.4.50 vc83：envUpgrading（导入/换代链在跑）时不另起 ensure 安装链——
                // 导入链收尾自带引擎就位闸（importFinalizeEngineEnsure），并行 ensure
                // 会在解包/proot-bin 重铺窗口撞空（12-15 10:44 双链互踩实锤）。
                if (!engineInstalled && !envUpgrading) {
                    final MainActivity selfCtx = MainActivity.this;
                    runOnUiThread(new Runnable() { @Override public void run() {
                        if (isFinishing()) return;
                        showEngineDown();
                        postBoot("引擎未安装——正在自动安装（npm 最新版）…", 0);
                        new Thread(new Runnable() { @Override public void run() {
                            EngineEnsure.ensure(selfCtx, "engine-missing");
                        } }, "aiyayi-engine-ensure-auto").start();
                    }});
                    return;
                }
                // vc46（李浩 16:26 启动改制令，同生产 vc69）：自动进入=默认态——本壳 vc22 B
                // 起就是 opt-out 默认开，此处语义对齐生产（显式 false=手点模式）。
                boolean autoGo = isFirstLaunchAfterInstall() || autoRelaunchEnabled()
                        || !autoRelaunchExplicitlyOff();
                if (isFirstLaunchAfterInstall()) markAutoRelaunchDone();
                if (autoGo) {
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
        else jumpToControlIfReady(null); // vc98：绝不无条件预载控制页——到点就窜。
        // 严格绑"控制页真就绪"放行：3092+3093 HTTP 双活才进；未就绪持续停拉起页轮询，
        // 就绪了自动进。不拉起时不建拉起页（由引擎检查链负责点火，避免抢引擎管理权）。
        handleDeepLinkIntent(getIntent()); // vc54 ①：冷启动带 aiyayi:// 深链（浏览器兜底跳转）
        startAuthProbe(); // vc12x：鉴权失效自动恢复探针（周期探 iframe token vs 内存 token）
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // vc54 ①：singleTask 热路由——APP 已在前台时浏览器/PWA 兜底深链从 onNewIntent 进
        setIntent(intent);
        handleDeepLinkIntent(intent);
    }

    @Override
    protected void onResume() {
        super.onResume();
        // vc58 ③：envUpgrading 异常自愈——升级线程中途死（进程被杀/线程意外崩）会把
        // envUpgrading 卡 true，之后所有升级/换代入口被「进行中」挡死且永不自愈。
        // 自愈口径（FINDINGS 卡点归纳③）：启动/回前台时核对成功账本
        // /sdcard/1/dsh/engine-npm-upgrade.json 的 ts——升级线程若真在跑，账本 ts 必然
        // 晚于卡死时刻（账本只在成功收尾写）；ts 早于卡死时刻=线程早死了，静默复位。
        if (envUpgrading) {
            long stuckAt = envUpgradingSince;   // 0=老版本卡死（无时间戳），直接复位
            String ts = readNpmLedgerTs();
            boolean ledgerNewer = false;
            if (stuckAt > 0 && ts != null) {
                try {
                    java.text.SimpleDateFormat f = new java.text.SimpleDateFormat(
                            "yyyy-MM-dd HH:mm:ss", java.util.Locale.US);
                    f.setTimeZone(java.util.TimeZone.getTimeZone("Asia/Shanghai"));
                    ledgerNewer = f.parse(ts).getTime() > stuckAt;
                } catch (Exception ignore) {}
            }
            if (!ledgerNewer) {
                envUpgrading = false;
                EngineLog.append(this, "[vc58] envUpgrading 自愈复位（账本 ts="
                        + (ts == null ? "缺失" : ts) + " 未晚于卡死时刻 "
                        + (stuckAt > 0 ? new java.text.SimpleDateFormat("HH:mm:ss",
                                java.util.Locale.US).format(new java.util.Date(stuckAt)) : "无")
                        + "）——vc57 卡死标志清理");
            }
        }
        checkStoragePermGuide(); // fix8：启动/回前台权限自检（首次启动引导+授权回来复检）
        // vc85 追加件（治本·与生产壳同款）：MANAGE_EXTERNAL_STORAGE 从系统设置页授予回来
        // 不走 onRequestPermissionsResult，只有 onResume 能感知——授权后自动重跑探测链，
        // 不再要求用户关 APP 重开。面板态（bootStatus==null）时 runProbe 自带零动作护栏。
        if (!RuntimeExtractor.isInstalled(getFilesDir())) {
            runProbe();
        }
        // 电池豁免刷新修复：refreshBattExemptCard 挪出 isInstalled 守卫——环境装好后
        // (isInstalled=true)回前台同样要复检豁免卡显隐。授权后仍显示的真因是纯刷新缺陷
        // （判据源 isIgnoringBatteryOptimizations 已 adb 坐实返回 true，非判定错误）。
        // 该函数自带 battExemptCard==null 零动作护栏，面板态安全；runProbe 仍留守卫内。
        refreshBattExemptCard();
        // ★vc93 治本配套（dsh-click-enginekill B 条）：stale(401/403) 时面板经桥 open
        // 把 APP 带到前台来"请重报 token"——这条通道的落点就是这里：APP 一回前台就
        // 把当前 token 重新 announce 给面板账本（EngineManager.refreshAnnounce 自带
        // 引擎活+token 在手的守卫，引擎死时零动作）。只重发账本、绝不动引擎进程。
        try { EngineManager.refreshAnnounce(this); } catch (Throwable ignore) {}
        // vc12x：回前台即时探一次——APP 被系统回收/切后台再回时引擎可能已轮换 token，
        // onResume 是比 30s 心跳更快的自然时机（仍走冷却窗/判据链，不乱刷）。
        try { probeAuthStale(false); } catch (Throwable ignore) {}
    }

    // ==================== fix8：存储权限自检引导 ====================

    private boolean permNaggedThisSession = false; // "暂不"后本次会话不再骚扰

    /**
     * fix8（李浩 02:08"apk安装的时候加上自动申请权限的提示"）：
     * 安装器不触发运行时权限，等价实现=启动自检+引导。实测坐实：selftest 无存储权限时
     * proot 内读 /sdcard/1/dsh 报 permission denied，迁移功能依赖 /sdcard 工作区=刚需。
     * ① MANAGE_EXTERNAL_STORAGE（Android 11+ 主战场）：Environment.isExternalStorageManager()
     *    为 false 时弹 AlertDialog，"去授权"直接跳本 APP 的所有文件访问设置页；
     * ② READ/WRITE_EXTERNAL_STORAGE（<Android 11 设备用）：requestPermissions 一并请求；
     * ③ 授权回来 onResume 再查——已授权不弹；点过"暂不"本次会话不再弹。
     */
    private void checkStoragePermGuide() {
        boolean allFilesOk = android.os.Environment.isExternalStorageManager();
        if (allFilesOk) return; // 已授权：什么都不做
        // READ/WRITE（targetSdk 28，<Android 11 才实际弹系统框；11+ 系统静默拒）。
        // 注意：工程无 androidx.core（lib 里只有 androidx-annotation），用框架原生 API
        // （Activity.requestPermissions 自 API 23，minSdk 26 覆盖）。
        try {
            if (android.os.Build.VERSION.SDK_INT < 30
                    && checkSelfPermission(android.Manifest.permission.READ_EXTERNAL_STORAGE)
                        != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                if (storageAuthRequested) {
                    // 案C：42 已发过/在途——不再发 8001 二弹
                } else {
                    storageAuthRequested = true;
                    requestPermissions(new String[]{android.Manifest.permission.READ_EXTERNAL_STORAGE,
                            android.Manifest.permission.WRITE_EXTERNAL_STORAGE}, 8001);
                }
            }
        } catch (Throwable ignore) { /* 个别 ROM 异常不挡主流程（主战场是 MANAGE） */ }
        // MANAGE_EXTERNAL_STORAGE 引导（Android 11+ 才有这个概念）
        // 案C补刀（k20-auth-double 实锤）：manageDialog 单实例（在显不重建）+
        // manageAuthIntentFired 会话级锁（去授权 intent 只发一次）——生命周期重入
        // 叠框双弹的根。
        if (android.os.Build.VERSION.SDK_INT >= 30 && !permNaggedThisSession) {
            if (manageDialog != null && manageDialog.isShowing()) return; // 已在显：不叠框
            manageDialog = new android.app.AlertDialog.Builder(this)
                    .setTitle("需要「所有文件访问」权限")
                    .setMessage("娅伊自测需要「所有文件访问」权限：工作区迁移、读原生 /proc、"
                            + "访问 /sdcard 记忆目录都依赖它。点下方按钮去系统设置授权。")
                    .setPositiveButton("去授权", new android.content.DialogInterface.OnClickListener() {
                        @Override public void onClick(android.content.DialogInterface d, int w) {
                            if (manageAuthIntentFired) return; // 案C补刀：intent 只发一次
                            manageAuthIntentFired = true;
                            try {
                                startActivity(new android.content.Intent(
                                        android.provider.Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                                        android.net.Uri.parse("package:com.aiyayi.yayiselftest")));
                            } catch (Exception e) {
                                // 个别 ROM 不认带 data 的跳法：退到总列表让用户自己找
                                try {
                                    startActivity(new android.content.Intent(
                                            android.provider.Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
                                } catch (Exception ignore2) {}
                            }
                        }
                    })
                    .setNegativeButton("暂不", new android.content.DialogInterface.OnClickListener() {
                        @Override public void onClick(android.content.DialogInterface d, int w) {
                            permNaggedThisSession = true; // 本次会话不再骚扰，下次启动再提示
                        }
                    })
                    .setCancelable(false)
                    .show();
        }
    }

    /** 读 npm 成功账本的 ts 字段（三落点之一 /sdcard 巡检位；读不到 null）。 */
    private String readNpmLedgerTs() {
        try {
            org.json.JSONObject j = new org.json.JSONObject(new String(
                    java.nio.file.Files.readAllBytes(
                            new java.io.File("/sdcard/1/dsh/engine-npm-upgrade-selftest.json").toPath()),
                    "UTF-8"));
            String ts = j.optString("ts", null);
            return (ts == null || ts.isEmpty()) ? null : ts;
        } catch (Exception e) { return null; }
    }

    /** vc54 ①/②：aiyayi:// 深链统一入口（WebView 拦截与浏览器兜底共用同一处理链）。
     *  只认自家 scheme（manifest intent-filter 已限 scheme=aiyayi，此处双保险再筛）。 */
    private void handleDeepLinkIntent(Intent intent) {
        try {
            if (intent == null || intent.getData() == null) return;
            android.net.Uri u = intent.getData();
            String act = deeplinkRoute(u.getScheme(), u.getHost());
            if ("engine-start".equals(act)) handleEngineStartLink();
            else if ("env-upgrade".equals(act)) handleEnvUpgradeLink(u);
            else if ("base-import".equals(act)) handleBaseImportLink(); // selftest-v0.4.47：面板 base 卡本地导入
            else if ("engine-npm-upgrade".equals(act)) handleEngineNpmUpgradeLink(u); // vc56 ①
            else if ("engine-rollback".equals(act)) handleEngineRollbackLink(); // vc58 ④
            else if ("panel-hotfix".equals(act)) { // vc39：面板热修（迁移页）；vc42 起 run=1 一步触发摘除，开页不自动跑
                Intent hi = new Intent(this, MigrationActivity.class);
                startActivity(hi);
            }
            else if ("open-external".equals(act)) { // vc20：外开（vc26 复制分支）
                if ("1".equals(u.getQueryParameter("copy"))) {
                    String cu = decodeExternalUrl(u.getQueryParameter("u"));   // vc27
                    if (cu == null || cu.isEmpty()) toast("复制失败：URL 无法解析");
                    else copyExternalUrl(cu);
                } else handleOpenExternal(u);
            }
            // 其余 host（account/read/adb/migrate）走既有 Activity 入口，不在此重复分发
        } catch (Throwable t) {
            EngineLog.append(this, "[deep-link] 处理异常: " + t.getClass().getSimpleName());
        }
    }

    // ==================== vc54 自测口径：深链路由核（纯函数，零 Android 依赖） ====================
    /** @return "engine-start" | "env-upgrade" | "engine-npm-upgrade" | null
     *  （非 aiyayi scheme/未知 host）。
     *  语义与 WebView 拦截和深链 intent 两入口共用：scheme 必须精确 "aiyayi"
     *  （http/https/content 等一律 null）；host 白名单外=null（调用方吃掉不外放）。 */
    static String deeplinkRoute(String scheme, String host) {
        if (!"aiyayi".equals(scheme)) return null;
        if ("engine-start".equals(host)) return "engine-start";
        if ("env-upgrade".equals(host)) return "env-upgrade";
        if ("base-import".equals(host)) return "base-import"; // selftest-v0.4.47：面板 base 卡本地导入
        if ("engine-npm-upgrade".equals(host)) return "engine-npm-upgrade"; // vc56 ①
        if ("engine-rollback".equals(host)) return "engine-rollback"; // vc58 ④：快修还原通道
        if ("open-external".equals(host)) return "open-external"; // vc20：长按标签外开（Chrome 人肉取证）
        if ("panel-hotfix".equals(host)) return "panel-hotfix"; // vc39：面板热修（迁移页热修区）
        return null;
    }

    // ==================== vc56 ① 自测口径：版本对比核（纯函数，零 Android/IO 依赖） ====================
    /** npm 引擎版本对比核：任一侧解析不了=0（未知不猜）；local < remote → 2（可升级）；
     *  相等/local 更新 → 1（无需升级）。prerelease 语义：无 prerelease > 有（0.2.3 > 0.2.3-rc.1）。 */
    static int compareNpmVersions(String local, String remote) {
        long[] a = parseVer(local), b = parseVer(remote);
        if (a == null || b == null) return 0;
        for (int i = 0; i < 3; i++) {
            if (a[i] != b[i]) return a[i] < b[i] ? 2 : 1;
        }
        long pa = a[3], pb = b[3];
        if (pa == pb) return 1;
        if (pa == 0) return 1;               // local 无 prerelease、remote 有 → local 更新
        if (pb == 0) return 2;               // local 有 prerelease、remote 无 → 可升级
        return pa >= pb ? 1 : 2;             // 数字大者新（rc.5 > rc.1）
    }

    /** "0.2.2-rc.5" → [0,2,2,5]； prerelease 纯数字段取首个数字，非数字段=1；解析不了 → null。 */
    private static long[] parseVer(String v) {
        if (v == null) return null;
        try {
            String s = v.trim().toLowerCase();
            if (s.startsWith("v")) s = s.substring(1);
            String core = s, pre = "";
            int dash = s.indexOf('-');
            if (dash >= 0) { core = s.substring(0, dash); pre = s.substring(dash + 1); }
            String[] parts = core.split("\\.");
            if (parts.length < 1 || parts.length > 3) return null;
            long[] out = new long[4];
            for (int i = 0; i < 3; i++) {
                out[i] = i < parts.length ? Long.parseLong(parts[i].trim()) : 0;
                if (out[i] < 0) return null;
            }
            if (!pre.isEmpty()) {
                java.util.regex.Matcher pm = java.util.regex.Pattern
                        .compile("(\\d+)").matcher(pre);
                out[3] = pm.find() ? Long.parseLong(pm.group(1)) : 1;
            }
            return out;
        } catch (Exception e) { return null; }
    }

    // ==================== vc54 自测口径：换代资产对比核（纯函数，零 Android/IO 依赖） ====================
    /** 引擎换代对比核：双版本齐全且不等 → 待部署；任一侧缺=未知不猜（显式三态）。
     *  与 EngineManager.engineAssetInfo 的组装口径一致（那边只做 IO 探测，判定在这）。 */
    static int compareAssetVersions(String local, String upstream) {
        if (local == null || local.isEmpty() || upstream == null || upstream.isEmpty()) return 0; // 未知
        return local.equals(upstream) ? 1 : 2; // 1=一致 2=待部署
    }

    // ==================== vc54 ①：面板启动引导→直达 APP 拉起链 ====================
    // 真空档①来历（李浩手测 vc53 坐实）：控制页停止引擎后，「启动实例」只回引导文案，
    // 唯一拉起方式=重启 APP 走首拉链（太重）。本批给引导语义装深链出口：面板回执带
    // deep_link=aiyayi://engine-start，WebView 在前台时被 shouldOverrideUrlLoading 拦截
    // 直走 EngineManager.start()（复用既有拉起链，不新造轮子）；APP 不在前台时用户在
    // 浏览器/PWA 里，location.href 由系统分发回 APP（manifest 深链 intent-filter 兜底）。

    /** aiyayi://engine-start 处理：引擎活=回面板即完；死了=走既有拉起链（EngineManager.start）。
     *  红线：拉起动作全在 APP 进程（独立 proot），面板 proot 零参与。 */
    private void handleEngineStartLink() {
        toast("已交给 APP 拉起引擎");
        new Thread(new Runnable() { @Override public void run() {
            // vc120 ①（真机证据 03:3x：第一次重启 3090 以旧 token 401 假活→engineUp() 早退
            // →面板 proot 没被重拉→旧 launcher.py 续命→重启判据仍旧→"完成但进不去"；
            // 第二次走深链拉起链→startPanel 孤儿清理+重拉→新代码生效→好了）。改判据：
            // 引擎 HTTP 活之外再核 runtime-url token（stale=重启窗假活）→ 走拉起链重拉面板。
            boolean tokenOk = "ok".equals(EngineManager.verifyRuntimeTokenProbe());
            if (engineUp() && tokenOk) { // 双活（幂等）：刷新回面板即可
                EngineLog.append(MainActivity.this, "[engine-start] 深链触发但引擎已活（幂等直回面板）");
                // vc98：收口到统一就绪闸——3092+3093 双活才进控制页；面板未起则停拉起页等它起。
                runOnUiThread(new Runnable() { @Override public void run() {
                    jumpToControlIfReady(Boolean.TRUE);
                } });
                return;
            }
            if (EngineManager.isRunning()) return; // 拉起中：不重复点火
            // vc21 ②：深链拉起链同样顶防冻结伞（面板页点的启动也走这）
            try {
                Intent fgs = new Intent(MainActivity.this, BootGuardService.class);
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(fgs);
                else startService(fgs);
            } catch (Throwable t) {
                EngineLog.append(MainActivity.this, "[bootguard] 深链点火失败(不挡拉起链): "
                        + t.getClass().getSimpleName());
            }
            EngineLog.append(MainActivity.this, "[engine-start] 深链触发拉起链（面板控制页引导出口）");
            BootLogFeed.resetSession();
            BootLogFeed.stage("拉起流程开始（面板控制页「启动实例」深链）");
            BootLogFeed.feedFromEngineLog(MainActivity.this);
            try {
                EngineManager.start(MainActivity.this,
                        EngineManager.rootfsDir(MainActivity.this), getFilesDir());
                EngineLog.append(MainActivity.this, "[engine-start] 拉起完成");
                relaunchTickerOn = false;
                runOnUiThread(new Runnable() { @Override public void run() {
                    switchToPanelAfterBoot(null);
                } });
            } catch (final Exception e) {
                relaunchTickerOn = false;
                EngineLog.append(MainActivity.this, "[engine-start] 拉起失败: "
                        + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
                BootLogFeed.fail("深链拉起失败：" + e.getMessage());
                runOnUiThread(new Runnable() { @Override public void run() {
                    showEngineBanner("拉起失败（面板 boot_log 有细节）——可回 APP 插页重试");
                } });
            }
        } }, "aiyayi-engine-start-link").start();
    }

    // ==================== vc58 ④：快修通道 aiyayi://engine-rollback ====================
    // vc57 挂死现场：升级把 node_modules 挪进备份后卡死，引擎 3090 死于
    // ERR_MODULE_NOT_FOUND。本深链=一键把 node_modules.vc56-backup 原子 rename 回
    // node_modules（引擎回 rc.1 起活），成功自动走既有拉起链（reapOrphanProots 收尸
    // 半截 npm proot → EngineManager.start）→ 自动回面板。幂等：备份不在+nm 在=直接拉起。
    private void handleEngineRollbackLink() {
        if (envUpgrading) { toast("换代/升级进行中，稍后再试（boot_log 围观）"); return; }
        toast("已交给 APP：快修还原进行中");
        envUpgrading = true;             // 与升级链同锁：还原窗口内挡升级/换代并发
        envUpgradingSince = System.currentTimeMillis();
        BootLogFeed.resetSession();
        BootLogFeed.stage("快修还原（vc57 挂死现场 node_modules 备份还原）");
        new Thread(new Runnable() { @Override public void run() {
            try {
                boolean ok = EngineManager.rollbackNodeModules(MainActivity.this);
                if (!ok) throw new Exception("备份与 node_modules 皆缺——资产残缺，改走整包重解包（aiyayi://env-upgrade）");
                BootLogFeed.stage("重拉引擎（token 预算 180s）");
                EngineManager.start(MainActivity.this,
                        EngineManager.rootfsDir(MainActivity.this), getFilesDir());
                EngineLog.append(MainActivity.this, "[vc58] 快修还原+重拉完成");
                BootLogFeed.ok("[vc58] 快修还原完成，引擎已重拉（3092 回活）");
                envUpgrading = false;
                runOnUiThread(new Runnable() { @Override public void run() {
                    switchToPanelAfterBoot(null);
                } });
            } catch (final Exception e) {
                envUpgrading = false;
                String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                EngineLog.append(MainActivity.this, "[vc58] 快修还原失败: " + msg);
                BootLogFeed.fail("快修还原失败：" + msg);
                runOnUiThread(new Runnable() { @Override public void run() {
                    showEngineBanner("快修还原失败：" + msg);
                } });
            }
        } }, "aiyayi-engine-rollback").start();
    }

    // ==================== vc56 ①：引擎 npm 线上源轻量升级（真升级通道第一批） ====================
    // 来历（李浩拍板 vc56 方向）：引擎/rootfs 资产可从线上源升级——引擎走 npmmirror 现场装，
    // APK 只当壳和流程编排，解开"引擎版本被 APK 资产捆死"的结构限制。执行件=APP 侧
    // （vc53 定案面板 proot 零引擎动作）：停引擎 → EngineManager.upgradeEngineNpm
    // （node_modules 原子备份→一次性 proot npm install→版本校验→失败自动回滚）→ 重拉
    // → NpmLedger 账本落盘。engines 预检在面板侧 _npm_latest_compare（node 门槛不满足
    // 不出深链）；APP 侧二次确认框兜底（双闸）。

    /** aiyayi://engine-npm-upgrade 处理（先弹确认框——升级是大动作，用户可反悔）。 */
    private void handleEngineNpmUpgradeLink(android.net.Uri u) {
        String target = u == null ? null : u.getQueryParameter("version");
        if (target == null || target.isEmpty()) {
            // 深链缺 version：如实拒绝（不猜版本——版本权威源在面板对比端点）
            toast("升级深链缺 version 参数（先在面板「检查更新」取目标版本）");
            EngineLog.append(this, "[vc56] npm 升级深链缺 version 参数，拒绝");
            return;
        }
        final String t = target;
        if (envUpgrading) { toast("换代/升级进行中（boot_log 围观）"); return; }
        try {
            new android.app.AlertDialog.Builder(this)
                    .setTitle("引擎轻量升级")
                    .setMessage("目标版本 " + t + "（npmmirror 线上源，不动 rootfs）：\n"
                            + "① 停引擎 → node_modules 原子备份\n"
                            + "② 一次性 proot 跑 npm install（手机网络直连镜像）\n"
                            + "③ 版本校验 → 失败自动回滚 → 成功自动重拉\n"
                            + "boot_log 实时围观")
                    .setPositiveButton("开始升级", new android.content.DialogInterface.OnClickListener() {
                        @Override public void onClick(android.content.DialogInterface d, int w) {
                            runEngineNpmUpgradeFlow(t);
                        }
                    })
                    .setNegativeButton("先不了", null)
                    .show();
        } catch (Throwable tt) { // 弹窗失败（非常规窗口态）不挡流程，直接执行
            runEngineNpmUpgradeFlow(t);
        }
    }

    /** 升级执行链（确认框 positive 回调进；进度全走 BootLogFeed→boot_log 围观）。 */
    private void runEngineNpmUpgradeFlow(String target) {
        toast("已交给 APP：引擎升级进行中");
        envUpgrading = true;
        envUpgradingSince = System.currentTimeMillis(); // vc58 ③：自愈判据锚点
        BootLogFeed.resetSession();
        BootLogFeed.stage("引擎 npm 升级开始（vc56 线上源通道）");
        new Thread(new Runnable() { @Override public void run() {
            try {
                // ① 二次预检：目标版本必须比盘上新（compareNpmVersions 纯函数核）
                String local = engineLocalVersionFromRootfs();
                int cmp = compareNpmVersions(local, target);
                if (cmp == 0) throw new Exception("版本对比失败（local=" + local + " target=" + target + "）——版本不合法，拒绝");
                if (cmp == 1) {
                    BootLogFeed.log("INFO", "[vc56] 盘上已是 " + local + "（≥ 目标 " + target + "）：按幂等重装继续（校验版号后照常落账）");
                } else {
                    BootLogFeed.log("INFO", "[vc56] 盘上 " + local + " → 目标 " + target);
                }
                // ② 执行（EngineManager 全链：停→备份→npm→校验→回滚兜底；失败抛异常）
                EngineManager.upgradeEngineNpm(MainActivity.this,
                        EngineManager.rootfsDir(MainActivity.this), target);
                // ③ 重拉引擎（升级链停了引擎；成功后自动回面板）
                BootLogFeed.stage("重拉引擎（token 预算 180s）");
                EngineManager.start(MainActivity.this,
                        EngineManager.rootfsDir(MainActivity.this), getFilesDir());
                EngineLog.append(MainActivity.this, "[vc56] 引擎升级完成 " + target + " · 重拉成功");
                BootLogFeed.ok("[vc56] 引擎升级完成 " + target + "（备份清理+账本已落）");
                envUpgrading = false;
                runOnUiThread(new Runnable() { @Override public void run() {
                    switchToPanelAfterBoot(null);
                } });
            } catch (final Exception e) {
                envUpgrading = false;
                String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                EngineLog.append(MainActivity.this, "[vc56] 引擎升级失败: " + msg);
                BootLogFeed.fail("引擎升级失败：" + msg + "（node_modules 已自动回滚，可重试）");
                runOnUiThread(new Runnable() { @Override public void run() {
                    showEngineBanner("引擎升级失败：" + msg + "（已回滚，可重试）");
                } });
            }
        } }, "aiyayi-engine-npm-upgrade").start();
    }

    /** 盘上引擎版本（rootfs 内 /opt/dsh 实包 package.json；读不到 null）。
     *  vc57 热修：路径 opt/dsh2-engine→opt/dsh——launcher rootfs 引擎实包在 /opt/dsh
     *  （/usr/local/bin/dsh shim + launcher.py SELF_MODE ENGINE_DIR 同口径），
     *  "dsh2-engine" 目录名只属 DSH-Go 资产口径，launcher rootfs 没有它。 */
    private String engineLocalVersionFromRootfs() {
        try {
            File pkg = new File(EngineManager.rootfsDir(this),
                    "opt/dsh/node_modules/@deepseek-ai/dsh/package.json");
            org.json.JSONObject j = new org.json.JSONObject(
                    new String(java.nio.file.Files.readAllBytes(pkg.toPath()), "UTF-8"));
            String v = j.optString("version", null);
            return (v == null || v.isEmpty()) ? null : v;
        } catch (Exception e) { return null; }
    }

    // ==================== vc54 ②：引擎换代重解包（真"检查更新引擎"的 APP 侧执行链） ====================
    // 真空档②来历：vc53 只做了引导文案，真换代流程没实现。李浩拍板=环境包换代非 npm
    // in-place；资产住 DSH-Go APK（RuntimeExtractor 从对方 base.apk 读 rootfs tar.xz）。
    // 本方法=「检测+提示」后的执行件：重解包（RuntimeExtractor.bootstrap 原链：sha256
    // 流式校验→staging→rename 原子）→ 迁移重放（MigImporter/APPLIED_FLAG 幂等重放）→
    // 重拉（EngineManager.start）→ 落 env-upgrade.json 账本（面板 /api/env/version 读它
    // 显示「已部署」）。面板进度围观：boot-log.jsonl 经 /api/boot_log。
    private volatile boolean envUpgrading = false;
    // vc58 ③：升级开始时刻（自愈判据——账本 ts 晚于它=真在跑；早于/缺失=卡死可复位）
    private volatile long envUpgradingSince = 0;

    /** aiyayi://env-upgrade 处理（先弹确认框——换代是大动作，用户可反悔）。
     *  vc56 ②：u 可空（既有调用兼容）——带 ?source=gitee 时走线上整包通道。 */
    private void handleEnvUpgradeLink(android.net.Uri u) {
        final boolean giteeSrc = u != null && "gitee".equals(u.getQueryParameter("source"));
        if (envUpgrading) { toast("换代重解包进行中（boot_log 围观）"); return; }
        try {
            new android.app.AlertDialog.Builder(this)
                    .setTitle(giteeSrc ? "整包升级（gitee 线上源）" : "环境换代")
                    .setMessage(giteeSrc
                            ? "从 gitee Release 下载新 rootfs 资产并部署：\n"
                              + "① 下载（断点续传，约 100+ MB）→ sha256 校验\n"
                              + "② 重解包（旧环境保留在 rootfs.old 可回滚）\n"
                              + "③ 迁移重放 → 完成自动拉起，boot_log 实时围观"
                            : "交给 APP 执行：\n"
                              + "① 重解包新 rootfs（约 3-6 分钟，旧环境保留在 rootfs.old 可回滚）\n"
                              + "② 迁移重放（有 mig_pack 包时配置自动搬回；无包时旧配置留 rootfs.old）\n"
                              + "③ 完成自动拉起，boot_log 实时围观")
                    .setPositiveButton("开始换代", new android.content.DialogInterface.OnClickListener() {
                        @Override public void onClick(android.content.DialogInterface d, int w) {
                            runEnvUpgradeFlow(u);
                        }
                    })
                    .setNegativeButton("先不了", new android.content.DialogInterface.OnClickListener() {
                        @Override public void onClick(android.content.DialogInterface d, int w) {
                            // 0.4.50：取消不进链——busyState 复位（下载自动链先置的
                            // downloading 不能卡灰）；链在跑（envUpgrading）不动状态机。
                            if (!envUpgrading) setState("idle", null);
                        }
                    })
                    .show();
        } catch (Throwable t) { // 弹窗失败（非常规窗口态）不挡流程，直接执行
            runEnvUpgradeFlow(u);
        }
    }

    /** 换代执行链（确认框 positive 回调进；进度全走 BootLogFeed→boot_log 围观）。
     *  vc56 ②：source=gitee 时走 gitee 线上源整包通道（查询→下载断点续传→sha256→
     *  bootstrapFromFile 解包），否则沿 vc54 口径（DSH-Go APK 内资产重解包）。
     *  两通道共用迁移重放/账本/重拉尾链。 */
    private void runEnvUpgradeFlow(android.net.Uri u) {
        final boolean giteeSrc = u != null && "gitee".equals(u.getQueryParameter("source"));
        toast("已交给 APP：重解包进行中");
        envUpgrading = true;
        envUpgradingSince = System.currentTimeMillis(); // vc58 ③：自愈判据锚点
        BootLogFeed.resetSession();
        BootLogFeed.stage("环境换代开始（aiyayi://env-upgrade 深链"
                + (giteeSrc ? " · gitee 整包源）" : "）"));
        new Thread(new Runnable() { @Override public void run() {
            try {
                // ① 上游资产探测（vc56 ②双源：gitee 线上 / DSH-Go APK 内）
                final DshGoLocator.Info dsh;
                final String upVersion, upApkVer;
                if (giteeSrc) {
                    GiteeSource.QueryResult q = GiteeSource.query();
                    if (!q.ok) throw new Exception("release 查询失败：" + q.error);
                    if (q.asset == null) throw new Exception(
                            "整包升级源未开通（Release 无 aiyayi-rootfs-*.tar.xz 资产）——当前支持引擎轻量升级");
                    if (q.asset.sha256Url == null) throw new Exception(
                            "资产缺 .sha256 校验件——拒绝下载（校验锚点必须）");
                    dsh = null;
                    upVersion = q.asset.version;
                    upApkVer = q.source + ":" + q.asset.name;
                    BootLogFeed.log("INFO", "[env-upgrade] release 资产 v" + q.asset.version
                            + "（源=" + q.source + (q.asset.size > 0 ? "，" + (q.asset.size >> 20) + " MB" : "")
                            + "，sha256 校验件在）");
                } else {
                    dsh = DshGoLocator.probe(MainActivity.this);
                    if (!dsh.installed || dsh.rootfsSha256 == null) {
                        throw new Exception(dsh.error == null ? "DSH-Go 未就绪（上游资产不可得）" : dsh.error);
                    }
                    upVersion = dsh.runtimeVersion;
                    upApkVer = dsh.versionName;
                }
                String local = RuntimeExtractor.installedVersion(getFilesDir());
                int cmp = compareAssetVersions(local, upVersion); // 自测口径：对比核同源
                BootLogFeed.log("INFO", "上游 rootfs " + upVersion + "（" + upApkVer
                        + "）· 盘上 " + (local == null ? "未知" : local)
                        + (cmp == 2 ? " · 待部署" : cmp == 1 ? " · 版本一致（按用户指令强制重解包）" : " · 本地版本未知"));
                if (cmp == 0) {
                    BootLogFeed.log("INFO", "本地版本标记缺失：按换新重解包继续（rootfs.old 保留旧环境可回滚）");
                }
                // ② 停引擎（换代前停机——重启后走 .dsh-launch 备份复用+迁移重放，配置不丢）
                boolean wasRunning = EngineManager.isRunning();
                if (wasRunning) {
                    BootLogFeed.stage("停引擎（换代前停机）");
                    EngineManager.stop(MainActivity.this);
                    try { Thread.sleep(1500); } catch (InterruptedException ie) { throw new Exception("换代中断"); }
                }
                // ③ 重解包（RuntimeExtractor 原链：sha256 流式校验 → staging → rename 原子换入）
                RuntimeExtractor.Progress cb = new RuntimeExtractor.Progress() {
                    @Override public void on(String phase, String detail, long done, long total, int pct) {
                        final String line;
                        if ("verify".equals(phase)) line = "①/④ 校验中 " + pct + "%（sha256 流式）";
                        else if ("extract".equals(phase)) line = "②/④ 重解包中 " + pct + "% · " + detail;
                        else if ("proot".equals(phase)) line = "③/④ proot 四件套…" + detail;
                        else line = detail;
                        BootLogFeed.log("INFO", "[env-upgrade] " + line);
                        uiBoot(line, pct); // vc85 追加件：换代/升级段也喂自举页 UI（与生产壳同款）
                    }
                };
                RuntimeExtractor.Result r;
                if (giteeSrc) {
                    // ③a vc56 ② gitee 通道：下载（断点续传）→ sha256 → bootstrapFromFile
                    GiteeSource.QueryResult q = GiteeSource.query(); // 下载前重查（拿最新 url/size）
                    if (!q.ok || q.asset == null || q.asset.sha256Url == null) {
                        throw new Exception("资产重查失败/缺校验件（源=" + q.source + "）："
                                + (q.ok ? "资产消失" : q.error));
                    }
                    BootLogFeed.log("INFO", "[env-upgrade] 下载 " + q.asset.name
                            + "（" + (q.asset.size >> 20) + " MB，断点续传）");
                    String wantSha = GiteeSource.fetchSha256(q.asset.sha256Url);
                    File dlDir = new File(getFilesDir(), "upgrade-dl");
                    File tar = new File(dlDir, q.asset.name);
                    // 案J②（vc93，生产壳 doBaseDownload 进度回调同款移植 v0.4.48）：
                    // 百分比+实时速度+已下/总量上插页（runOnUiThread 线程安全；verify 段
                    // 复用 cb 原有映射）。
                    final long[] lastDone = {0};
                    final long[] lastT = {System.currentTimeMillis()};
                    GiteeSource.download(q.asset, wantSha, tar, new RuntimeExtractor.Progress() {
                        @Override public void on(String phase, String detail, long done, long total, int pct) {
                            final String line;
                            if ("download".equals(phase)) {
                                long now = System.currentTimeMillis();
                                long dt = now - lastT[0];
                                double mbps = dt > 0 ? (done - lastDone[0]) / 1024.0 / 1024.0 / (dt / 1000.0) : 0;
                                lastDone[0] = done; lastT[0] = now;
                                line = String.format("下载中 %d%% · %.1fMB/s · 已下 %.1f/%.1fMB",
                                        pct, mbps, done / 1048576.0, total / 1048576.0);
                            } else {
                                line = phase + " " + detail; // verify 段（校验中→接力导入）
                            }
                            BootLogFeed.log("INFO", "[base] " + line);
                            uiBoot(line, pct); // 案J②：bootBar 进度+bootStatus 文案
                        }
                    });
                    // vc77（生产壳 doBaseDownload manifest 段同款 v0.4.48）：下载落位后
                    // 写同名 manifest.json——scanBasePack 靠它取 rootfsSha256 锚点
                    // （校验口径与手工放包一致；同时拷进 BASE_PACK_DIR 供「本地导入」复扫识别）。
                    try {
                        String base = q.asset.name.substring(0, q.asset.name.length() - 7);
                        File man = new File(dlDir, base + ".manifest.json");
                        org.json.JSONObject m = new org.json.JSONObject();
                        m.put("rootfsSha256", wantSha);
                        m.put("runtimeVersion", q.asset.version);
                        m.put("source", q.source + ":" + q.asset.name);
                        m.put("downloadedAt", new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss",
                                java.util.Locale.US).format(new java.util.Date()));
                        java.io.FileOutputStream fo = new java.io.FileOutputStream(man);
                        fo.write(m.toString(2).getBytes("UTF-8"));
                        fo.close();
                        BootLogFeed.ok("[base] manifest 已写 " + man.getName());
                        // 拷贝三件到 base 目录（幂等覆盖；deep-link 下载通道与手工放置对齐）
                        try {
                            File bdir = new File(BASE_PACK_DIR);
                            if (bdir.isDirectory() || bdir.mkdirs()) {
                                copyFileTo(tar, new File(bdir, q.asset.name));
                                copyFileTo(man, new File(bdir, base + ".manifest.json"));
                                BootLogFeed.ok("[base] 三件已同步 " + BASE_PACK_DIR + "（本地导入可复扫识别）");
                            }
                        } catch (Throwable ct) {
                            BootLogFeed.fail("[base] 三件同步 base 目录失败（不挡导入）："
                                    + ct.getClass().getSimpleName());
                        }
                    } catch (Throwable mt) {
                        BootLogFeed.fail("[base] manifest 写盘失败（不挡导入）：" + mt.getClass().getSimpleName());
                    }
                    r = RuntimeExtractor.bootstrapFromFile(tar, wantSha, q.asset.version,
                            getFilesDir(), cb);
                } else {
                    // ③b vc54 口径：DSH-Go APK 内资产重解包
                    r = RuntimeExtractor.bootstrap(getFilesDir(), dsh, cb);
                }
                if (!r.ok) throw new Exception("重解包失败：" + r.error);
                BootLogFeed.ok("④/④ 重解包完成 entries=" + r.entries + " version=" + r.version);
                // ④ 迁移重放（MigImporter 幂等：APPLIED_FLAG 在=按再迁保护模式重放；无包=跳过）
                File[] pack = MigImporter.locateNewestPack(MainActivity.this);
                if (pack != null) {
                    BootLogFeed.stage("迁移重放（mig_pack 包复用）");
                    try {
                        MigImporter.Result m = MigImporter.importPack(MainActivity.this, pack[0],
                                new org.json.JSONObject(GuestSetup.readSmall(pack[1])),
                                new MigImporter.Progress() {
                                    @Override public void on(String phase, String detail, int pct) {
                                        BootLogFeed.log("INFO", "[env-upgrade] 迁移 " + pct + "% · " + detail);
                                    }
                                });
                        BootLogFeed.ok("迁移重放完成 applied=" + m.membersApplied
                                + " skipped=" + (m.membersSkippedSame + m.membersSkippedNewer)
                                + (m.ok ? "" : "（有拒件，详见迁移日志）"));
                    } catch (Exception me) {
                        // 迁移失败不挡换代（rootfs 已新，拉起链照走；旧配置在 rootfs.old）
                        BootLogFeed.fail("迁移重放异常（不挡换代，拉起继续）: " + me.getMessage());
                    }
                } else {
                    BootLogFeed.log("INFO", "无 mig_pack 包：跳过迁移重放"
                            + "（旧环境完整保留在 rootfs.old，需人工取回；引擎侧账本由拉起链重建）");
                }
                // ⑤ 账本落盘（面板 /api/env/version 上游口径；主落点=rootfs 内 DSH_HOME，
                //    面板 proot 经 panel-ledger bind 读——重解包换了 rootfs，必须在新 rootfs
                //    落位后写；GuestSetup.prepareAll 在拉起链内 ensureDirs 已建目录）
                MainActivity.EnvLedger.writeUpgrade(MainActivity.this,
                        String.valueOf(r.version), upApkVer == null ? "" : upApkVer);
                MainActivity.EnvLedger.write(MainActivity.this,
                        String.valueOf(r.version), upApkVer == null ? "" : upApkVer);
                BootLogFeed.ok("换代资产已部署：" + r.version + "（" + upApkVer + "）");
                // ⑥ 重拉引擎（既有拉起链；成功自动回面板）
                BootLogFeed.stage("重拉引擎（token 预算 180s）");
                // 刀B（0.4.54）：start 段秒表——12-15 12:36 实测 29.8s 黑窗段（1s tick，
                // 本链非清单链，走 bootSecTicker 单行心跳）
                final boolean[] engStarting = {true};
                bootSecTicker("引擎启动中…· ", 1000, engStarting, "aiyayi-start-tick");
                try {
                    EngineManager.start(MainActivity.this,
                            EngineManager.rootfsDir(MainActivity.this), getFilesDir());
                } finally { engStarting[0] = false; }
                EngineLog.append(MainActivity.this, "[env-upgrade] 换代完成 version=" + r.version);
                // start() 内 resetSession 清流（面板围观窗口切到引擎 boot 段）——换代汇总行
                // 在清流后补一条，boot_log 持续可见换代结果
                BootLogFeed.ok("[env-upgrade] 换代完成 " + r.version
                        + "（" + upApkVer + "）· 重解包+迁移重放+重拉全链走完");
                envUpgrading = false;
                setState("idle", null); // 0.4.50：换代链收口恢复三钮（与导入链收口同款）
                runOnUiThread(new Runnable() { @Override public void run() {
                    switchToPanelAfterBoot(null);
                } });
            } catch (final Exception e) {
                envUpgrading = false;
                setState("error", null); // 0.4.50：换代失败恢复三钮（下载钮带重试文案）
                String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                EngineLog.append(MainActivity.this, "[env-upgrade] 换代失败: " + msg);
                BootLogFeed.fail("换代失败：" + msg + "（rootfs.old 保留旧环境，可回滚）");
                runOnUiThread(new Runnable() { @Override public void run() {
                    showEngineBanner("换代失败：" + msg);
                } });
            }
        } }, "aiyayi-env-upgrade").start();
    }

    /** vc54 ②：env-version / env-upgrade 共享账本（面板 /api/env/version 真对比读它）。
     *  落点（vc54 修正：APK 面板 proot 不 bind /sdcard——launcher.py AY_SKIP_SHARED_PORT_FILE
     *  守卫为证，共享位面板读不到；主落点=rootfs 内 DSH_HOME，面板 proot 经 panel-ledger
     *  bind 挂 /root/.dsh-launch 可读；/sdcard 与 app-specific 为人类/adb 可读次落点）：
     *    ① rootfs 内 /root/.dsh-launch/env-version.json（主；注意重解包会换 rootfs——
     *       换代链在重解包后重写本文件，persistToken 每次拉起也补写）
     *    ② /sdcard/1/dsh/env-version.json（次；人类/adb 巡检可读）
     *    ③ app-specific external（备份；scoped storage 兜底）
     *  只含版本号与时间戳，无敏感值。 */
    static final class EnvLedger {

        /** 本地口径账本（env-version.json：version=盘上 rootfs 版本）。 */
        static void write(android.content.Context ctx, String runtimeVersion, String apkVersion) {
            org.json.JSONObject o = new org.json.JSONObject();
            try {
                o.put("version", runtimeVersion == null ? "" : runtimeVersion);
                o.put("apk_version", apkVersion == null ? "" : apkVersion);
                o.put("ts", new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.US)
                        .format(new java.util.Date()));
            } catch (Exception ignore) {}
            writeLedger(ctx, "env-version-selftest.json", o);
        }

        /** 上游口径账本（env-upgrade.json：换代执行后写，upstream_* 字段）。 */
        static void writeUpgrade(android.content.Context ctx, String runtimeVersion, String apkVersion) {
            org.json.JSONObject o = new org.json.JSONObject();
            try {
                o.put("upstream_runtime_version", runtimeVersion == null ? "" : runtimeVersion);
                o.put("upstream_apk_version", apkVersion == null ? "" : apkVersion);
                o.put("ts", new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.US)
                        .format(new java.util.Date()));
            } catch (Exception ignore) {}
            writeLedger(ctx, "env-upgrade-selftest.json", o);
        }

        private static void writeLedger(android.content.Context ctx, String name, org.json.JSONObject o) {
            String data = o.toString() + "\n";
            byte[] b;
            try { b = data.getBytes("UTF-8"); } catch (Exception e) { return; }
            // ① rootfs 内 DSH_HOME（面板 proot 经 panel-ledger bind 挂 /root/.dsh-launch）
            try {
                java.io.File dir = new java.io.File(ctx.getFilesDir(),
                        "runtime/rootfs/root/.dsh-launch");
                if (dir.isDirectory() || dir.mkdirs()) {
                    java.io.FileOutputStream fo = new java.io.FileOutputStream(new java.io.File(dir, name));
                    fo.write(b);
                    fo.close();
                }
            } catch (Throwable ignore) {}
            // ② /sdcard/1/dsh/（人类/adb 巡检；面板 proot 读不到也无妨）
            try {
                java.io.FileOutputStream fo = new java.io.FileOutputStream(
                        new java.io.File("/sdcard/1/dsh/" + name));
                fo.write(b);
                fo.close();
            } catch (Throwable ignore) {}
            // ③ app-specific external（备份）
            try {
                java.io.File ext = ctx.getExternalFilesDir(null);
                if (ext != null) {
                    java.io.FileOutputStream fo = new java.io.FileOutputStream(new java.io.File(ext, name));
                    fo.write(b);
                    fo.close();
                }
            } catch (Throwable ignore) {}
        }
    }

    // ==================== selftest-v0.4.47：base 环境包本地导入（面板 base 卡深链执行件） ====================
    // aiyayi://base-import——面板「从本地环境包导入」钮深链进来。对齐生产壳 vc74/vc85
    // 本地导入链：扫描 /sdcard/aiyayi/base（tar+同名 manifest 对，manifest 必须带
    // rootfsSha256 锚点，no manifest = no trust）→ 确认框 → bootstrapFromFile 原链
    // （sha256 流式校验 → staging → rename 原子 → 守卫 pnpm）→ EnvLedger 落账 → 重拉引擎。
    // 进度：BootLogFeed（面板 boot_log 围观）+ EngineManager.writeBaseLedger（面板
    // #impProg 进度卡数据源，1s 节流）。下载通道不在此：下载=env-upgrade?source=gitee
    // 深链（既有链，断点续传+三件落位），与本链在「导入」处汇合。
    private static final String BASE_PACK_DIR = "/sdcard/aiyayi/base";

    /** base 包候选（生产壳 LocalPackSource 同形：tar+锚点+版本+条目总数+describe）。 */
    private static final class BasePackSource {
        File tar;
        String expectSha256;
        String version;
        String describe;
        long totalEntries;
    }

    /** 扫描 base 目录（生产壳 scanLocalPack 同判据，案P② UNKNOWN 态对齐）：
     *  null=未找到；tar=null+describe=UNKNOWN=扫描异常/目录不可读（不做导入/下载决策）。 */
    private BasePackSource scanBasePack() {
        File dir = new File(BASE_PACK_DIR);
        File[] files;
        try {
            files = dir.listFiles();
        } catch (Throwable t) {
            // 案P②（生产壳 L2271-2277 同款）：扫描异常≠空目录——返回"未知"态，
            // 自动链对未知不决策只挂起等待。
            EngineLog.append(this, "[案P] base 目录扫描异常（" + t.getClass().getSimpleName()
                    + "）——判为未知态，不做导入/下载决策");
            BasePackSource u = new BasePackSource();
            u.describe = "UNKNOWN";
            return u;
        }
        if (files == null) {
            // 案P②：listFiles null（目录不可读，同 SecurityException 等价）=未知态
            BasePackSource u = new BasePackSource();
            u.describe = "UNKNOWN";
            return u;
        }
        for (File f : files) {
            String n = f.getName();
            if (!(n.startsWith("rootfs-") && n.endsWith(".tar.xz"))) continue;
            File man = new File(dir, n.substring(0, n.length() - 7) + ".manifest.json");
            if (!man.isFile()) continue;
            try {
                org.json.JSONObject m = new org.json.JSONObject(GuestSetup.readSmall(man));
                String sha = m.optString("rootfsSha256", null);
                if (sha == null || sha.isEmpty()) continue;   // 无锚点不导入
                BasePackSource s = new BasePackSource();
                s.tar = f;
                s.expectSha256 = sha;
                s.version = m.optString("runtimeVersion", n);
                s.describe = n + " @ " + BASE_PACK_DIR;
                try {
                    org.json.JSONObject e = m.optJSONObject("entries");
                    if (e != null && e.length() > 0) {
                        long t = 0;
                        java.util.Iterator<String> it = e.keys();
                        while (it.hasNext()) t += e.optLong(it.next(), 0);
                        s.totalEntries = t;
                    } else {
                        s.totalEntries = m.optLong("entries", 0);
                    }
                } catch (Exception ignore) { s.totalEntries = 0; }
                return s;
            } catch (Exception e) {
                continue;   // manifest 坏=当没找到（绝不盲解）
            }
        }
        return null;
    }

    /** aiyayi://base-import 处理：扫描→确认框→导入链。 */
    private void handleBaseImportLink() {
        if (envUpgrading) { toast("导入/换代进行中（boot_log 围观）"); return; }
        ensureBasePackDir();
        final BasePackSource src = scanBasePack();
        if (src == null || src.tar == null) {
            toast("未找到本地环境包：把 rootfs-*.tar.xz + 同名 .manifest.json 放到 "
                    + BASE_PACK_DIR + " 再试");
            return;
        }
        new android.app.AlertDialog.Builder(this)
                .setTitle("从本地环境包导入")
                .setMessage("来源：" + src.tar.getAbsolutePath() + "\n"
                        + "版本：" + src.version + "\n大小：" + fmtMb(src.tar.length()) + "\n\n"
                        + "将执行：sha 先验后解 → staging → 原子换入 → 引擎重拉（boot_log 围观）")
                .setPositiveButton("开始导入", new android.content.DialogInterface.OnClickListener() {
                    @Override public void onClick(android.content.DialogInterface d, int w) {
                        runBaseImport(src);
                    }
                })
                .setNegativeButton("先不了", null)
                .show();
    }

    /** vc74（生产壳 startLocalPackImport 同款 v0.4.48）：「从本地环境包导入」点击链：
     *  确认框 → runBaseImport（bootstrapFromFile 与 gitee 整包全链同款）。 */
    private void startLocalPackImport() {
        ensureBasePackDir();
        final BasePackSource src = scanBasePack();
        if (src == null || src.tar == null) {
            setBootStatus("未找到本地环境包。请把 rootfs-*.tar.xz 和同名 "
                    + ".manifest.json 放到 " + BASE_PACK_DIR + " 再试（点「刷新」重扫）。", true);
            return;
        }
        new android.app.AlertDialog.Builder(this)
                .setTitle("从本地环境包导入")
                .setMessage("来源：" + src.tar.getAbsolutePath() + "\n"
                        + "版本：" + src.version + "\n大小：" + fmtMb(src.tar.length()) + "\n\n"
                        + "将执行：sha 先验后解 → staging → 原子换入 → 引擎重拉（boot_log 围观）")
                .setPositiveButton("开始导入", new android.content.DialogInterface.OnClickListener() {
                    @Override public void onClick(android.content.DialogInterface d, int w) {
                        runBaseImport(src);
                    }
                })
                .setNegativeButton("先不了", null)
                .show();
    }

    /** base 目录幂等自建（生产壳 ensureBasePackDir 同款）。 */
    private void ensureBasePackDir() {
        File dir = new File(BASE_PACK_DIR);
        if (dir.isDirectory()) return;
        try { dir.mkdirs(); } catch (Throwable ignore) {}
    }

    // ==================== selftest-v0.4.48（A2+A6+A7）：fresh 自动编排族 ====================
    // 生产壳 probeLocalPackAsync（L1953-2040）/showBasePackGuide（L2030 附近）/refreshLocalPack
    // （L2205-2250）/startBasePackDownload（L2056 附近）同款移植，SELF 适配点仅两处：
    // ①下载动作=env-upgrade?source=gitee 深链（本壳 dex 既有全链）替代生产壳进程内下载线程；
    // ②自动导入走 runBaseImport（上批已移植的同链）。案P 权限门/UNKNOWN 态/案M 源切换真话
    // 全文照抄。既有链（runProbe/startBootstrap）零改动——本族只由 runProbe 尾部一行调度进入。

    /** vc74/vc77（案K vc93 编排体，生产壳 L1953 同款）：base 目录探测+fresh 自动链。
     *  fresh=无已导环境：有包自动导入（跳确认框）、无包自动下载（深链交 APP）→自动导入；
     *  已有环境不碰（防升级用户被自动重导）。案P：权限门——MANAGE_EXTERNAL_STORAGE 未授予
     *  或扫描 UNKNOWN 时不做导入/下载决策（挂起等待授权回调重扫）。 */
    private void probeLocalPackAsync() {
        ensureBasePackDir(); // 案U根治（vc98）：调度扫描前目录必在
        new Thread(new Runnable() { @Override public void run() {
            final BasePackSource src = scanBasePack();
            // vc77：无本地包时探一次线上源可用性（只 query 不下载，给「下载」按钮定显隐）。
            // vc108：q.error 在走兜底层/全灭时都带降级链死因（API 双源→HTML→已知 tag），
            // final 捕获给上屏（fresh 全灭时死因跟着真话一起出去，不静默）。
            boolean online = false;
            String onlineNote = "";
            if (src == null || src.tar == null) {
                GiteeSource.QueryResult q = GiteeSource.query();
                online = q.ok && q.asset != null
                        && q.asset.sha256Url != null && !q.asset.sha256Url.isEmpty();
                onlineNote = q.error == null ? "" : q.error;
            }
            final boolean onlineFinal = online;
            final String onlineNoteFinal = onlineNote;
            runOnUiThread(new Runnable() { @Override public void run() {
                if (localPackBtn == null) return;
                // 案K（vc93，李浩 14:36"首启全自动获取 base"）：fresh 态编排（生产壳同款）。
                final boolean freshAuto = !RuntimeExtractor.isInstalled(getFilesDir());
                // 案P①（vc96，李浩 15:13"首启未授权扫描假空→误判自动下载"）：权限门——
                // MANAGE_EXTERNAL_STORAGE 未授予时不做导入/下载决策（扫描结果被权限状态
                // 污染），挂起等待既有 onResume 授权钩子（授权回来触发重扫→重扫后再进判据）。
                final boolean permOk = android.os.Environment.isExternalStorageManager();
                final boolean unknown = (src != null && "UNKNOWN".equals(src.describe)); // 案P②未知态
                if (freshAuto && (!permOk || unknown)) {
                    setBootStatus(permOk
                        ? "base 目录扫描异常——挂起自动链，点「刷新」重试"
                        : "等待「所有文件访问」授权——授权后自动继续（导入/下载决策在授权前不发起）…", false);
                    if (!permOk) checkStoragePermGuide(); // 引导授权（既有 MANAGE 对话框链）
                    setState("idle", null); // 案P伴生：挂起态三钮恢复（手动授权/刷新可点）
                    return; // 权限门：决策不发起（含下载）
                }
                if (src == null || src.tar == null) {
                    localPackBtn.setEnabled(true);
                    localPackBtn.setText("② 从本地环境包导入…（未找到包）");
                    showBasePackGuide(onlineFinal);
                    if (freshAuto && onlineFinal) {
                        setBootStatus("fresh 环境——自动下载 base 环境包（四层容灾：gitee API→gitcode API→HTML→已知 tag）…", false);
                        setState("downloading", null);
                        startBasePackDownloadSilent(); // 深链交 APP（下载+导入自动接力，见下）
                    } else if (freshAuto) {
                        setBootStatus("fresh 环境——四层源全不可达（" + onlineNoteFinal
                                + "）——等待手动放置或网络恢复（点「刷新」重试）…", true);
                        setState("idle", null); // 0.4.50：源全灭不进链，恢复三钮（此前置灰泄漏）
                    }
                } else {
                    // 0.4.51 vc84 刀1（灰态重绘覆盖修复）：重绘组挪到去重闸之后——此前
                    // probe 回调先无条件重绘钮（文案+enabled+收引导条），自动导入链
                    // （probe→setState(importing)→runBaseImport）的灰态会被晚到的第二条
                    // probe 回调重绘盖掉（三钮复活，案O 防抖漏 UI 面）。现先判 busy：
                    // importing/downloading 在跑则只落一行日志零 UI 动作；error 不算
                    // busy（重试语义保留——error 态允许重绘+重新触发导入）。
                    boolean busyNow;
                    synchronized (BUSY_LOCK) { busyNow = "importing".equals(busyState)
                            || "downloading".equals(busyState); }
                    if (busyNow) {
                        EngineLog.append(MainActivity.this,
                                "[base] probe 回调闸：链在跑（busyState），重绘与再触发全跳（灰态不覆盖）");
                        return;
                    }
                    localPackBtn.setEnabled(true);
                    localPackBtn.setText("② 从本地环境包导入：" + src.tar.getName()
                            + "（" + fmtMb(src.tar.length()) + "）");
                    if (basePackGuide != null) basePackGuide.setVisibility(View.GONE);
                    if (freshAuto) {
                        setBootStatus("检测到本地环境包——自动导入（sha 先验后解）…", false);
                        // 案O伴生（0.4.50 vc83 顺刀）：busyState 提前置 importing——此前
                        // 置态在 runBaseImport 闸段（probe UI 回调之后才进），自动链的
                        // 解包前段按钮没盖住；提前到自动导入决策分支入口即灰。error 态
                        // 解锁不变（runBaseImport 失败路 setState("error") 收口）。
                        // 去重同步前置：onCreate+onResume 双 probe 第二条在此丢弃（同锁
                        // 原子；runBaseImport(statePreset=true) 见前置态不再自弃）。
                        synchronized (BUSY_LOCK) {
                            if ("importing".equals(busyState) || "downloading".equals(busyState)) {
                                EngineLog.append(MainActivity.this,
                                        "[base] 去重闸（probe 前置）：已有链在跑（busyState=" + busyState
                                                + "），自动导入不重复触发");
                                return;
                            }
                            setState("importing", null);
                        }
                        runBaseImport(src, true); // statePreset=分支已置 importing，闸不再自弃
                        return;
                    }
                }
            }});
        }}, "localpack-probe").start();
    }

    /** vc77（生产壳 showBasePackGuide 同款）：base 目录无包时的引导（文案写死绝对路径；
     *  线上源可用时亮「下载」钮，不可用则只给手动引导。案I：文案不再恐吓）。 */
    private void showBasePackGuide(boolean online) {
        if (basePackGuide == null) return;
        basePackGuide.setText("未在 " + BASE_PACK_DIR + " 找到 base 环境包。\n"
                + "① 点下方「下载 base 环境包」（gitee Release：rootfs-base-*.tar.xz + .sha256 + .manifest.json 三件）；\n"
                + "② 或手动把三件放进该目录后点「刷新」导入"
                + (online ? "。" : "。\n（当前线上源不可达——可稍后点「刷新」重试，或先手动放置。）"));
        basePackGuide.setVisibility(View.VISIBLE);
        if (basePackDlBtn != null) {
            basePackDlBtn.setText("下载 base 环境包（gitee Release）");
            basePackDlBtn.setVisibility(View.VISIBLE);
            basePackDlBtn.setEnabled(online); // API 不可达时钮可见但禁点（点了会报真话+指引）
        }
    }

    /** vc77（生产壳 startBasePackDownload 同款）：「下载 base 文件」点击链——确认框后
     *  交 aiyayi://env-upgrade?source=gitee 深链（本壳 APP 侧全链：查询→断点续传→sha256→
     *  解包→迁移→重拉；SELF 适配=替代生产壳进程内下载线程，进度经 boot_log 围观）。 */
    private void startBasePackDownload() {
        ensureBasePackDir();
        new android.app.AlertDialog.Builder(this)
                .setTitle("下载 base 文件")
                .setMessage("将从 gitee Release 下载基础环境包到：\n" + BASE_PACK_DIR + "\n\n"
                        + "下载完成会做 sha256 全文件校验，并写同名 .manifest.json 供导入识别；"
                        + "中断可续传。下载后自动进入导入链。")
                .setPositiveButton("开始下载", new android.content.DialogInterface.OnClickListener() {
                    @Override public void onClick(android.content.DialogInterface d, int w) {
                        startBasePackDownloadSilent();
                    }
                })
                .setNegativeButton("先不了", null)
                .show();
    }

    /** 下载深链单入口（确认框 positive 与 fresh 自动链共用；案O：全程三钮灰态）。
     *  进度围观：boot_log（APP 侧下载段经 BootLogFeed 落盘）。 */
    private void startBasePackDownloadSilent() {
        if (envUpgrading) { toast("任务进行中（boot_log 围观）"); return; }
        setState("downloading", null);
        BootLogFeed.resetSession();
        BootLogFeed.stage("[base] 下载 base 环境包（aiyayi://env-upgrade?source=gitee 深链交 APP 全链）");
        toast("已交给 APP：下载+导入进行中（boot_log 围观）");
        // 深链路由复用 handleEnvUpgradeLink（giteeSrc 全链已含下载校验过自动接力导入）。
        handleEnvUpgradeLink(android.net.Uri.parse("aiyayi://env-upgrade?source=gitee"));
    }

    /** vc85 追加件（生产壳 refreshLocalPack 同款）：导入页「刷新」钮——重跑 base 扫描、
     *  更新按钮文案。防抖+扫描中提示；无新文件时列表原地不动。 */
    private void refreshLocalPack() {
        runOnUiThread(new Runnable() { @Override public void run() {
            if (localPackBtn != null) {
                localPackBtn.setText("扫描中…");
                localPackBtn.setEnabled(false); // 扫描中禁点（防抖）
            }
        }});
        new Thread(new Runnable() { @Override public void run() {
            final BasePackSource src = scanBasePack();
            runOnUiThread(new Runnable() { @Override public void run() {
                if (localPackBtn == null) return;
                if (src == null || src.tar == null) {
                    localPackBtn.setEnabled(true);
                    localPackBtn.setText("② 从本地环境包导入…（未找到包）");
                    showBasePackGuide(false);
                    setBootStatus("扫描完成：base 目录仍无可用包（未找到或 manifest 无锚点）", false);
                } else {
                    localPackBtn.setEnabled(true);
                    localPackBtn.setText("② 从本地环境包导入：" + src.tar.getName()
                            + "（" + fmtMb(src.tar.length()) + "）");
                    if (basePackGuide != null) basePackGuide.setVisibility(View.GONE);
                    setBootStatus("检测到本地环境包——点导入或等自动链", false);
                }
            }});
        }}, "localpack-rescan").start();
    }

    /** 案O（vc94，生产壳 setState 单入口同款）：busyState（idle/downloading/importing/error）
     *  驱动三钮可用态与文案——所有决策/链路统一走本入口（内含 runOnUiThread，
     *  Animators 安全由 UI 线程保证）；授权重扫回调等散点不得越过状态机直接 setEnabled。 */
    private void setState(String st, String localPackText) {
        final String prev;
        synchronized (BUSY_LOCK) { prev = busyState; busyState = st; }
        final boolean busy = "downloading".equals(st) || "importing".equals(st);
        final String dls = "downloading".equals(st)
                ? "① 下载中…（断点续传，完成后自动导入）"
                : ("① 下载 base 环境包（gitee Release）" + ("error".equals(st) ? "——重试点此" : ""));
        runOnUiThread(new Runnable() { @Override public void run() {
            if (localPackBtn != null) {
                localPackBtn.setEnabled(!busy);
                if (localPackText != null) localPackBtn.setText(localPackText);
            }
            if (basePackRefreshBtn != null) basePackRefreshBtn.setEnabled(!busy);
            if (basePackDlBtn != null) { basePackDlBtn.setEnabled(!busy); basePackDlBtn.setText(dls); }
        }});
    }

    /** 导入执行链（生产壳 runLocalPackImport 同链最小版：进度喂 boot_log+账本，
     * 收尾 EnvLedger 落账 + 重拉引擎）。 */
    private void runBaseImport(final BasePackSource src) {
        runBaseImport(src, false);
    }

    /** 0.4.50 vc83（灰态顺刀配套）：带前置置态标记的导入入口。statePreset=true=
     *  调用方（probeLocalPackAsync 自动导入分支）已在分支入口完成置 importing——
     *  本闸不再按 busyState 丢弃（否则把自己刚置的态当"已在跑"自弃，自动链死锁）；
     *  双探针防重由分支入口的同锁去重承担（probe 分支 setState 前先查 busyState，
     *  onCreate+onResume 双 probe 第二条在分支入口即被丢弃）。false=既有语义原样。 */
    private void runBaseImport(final BasePackSource src, final boolean statePreset) {
        if (envUpgrading) { toast("导入进行中（boot_log 围观）"); return; }
        // vc104：导入入口补查——仍未豁免且从未自动弹过→此处弹一次（用户主动点导入=在场
        // 知情，不算打断自动链）；已在自举页弹过/已豁免→静默。同一 battExemptFired 闸。
        bootFireBattExemptionOnce();
        refreshBattExemptCard();
        // vc82 刀②（单链去重闸，BUSY_LOCK 状态机口径）：onCreate+onResume 双 runProbe 会把
        // probeLocalPackAsync 的 fresh 自动链拉两条，双链在 runBaseImport 汇流——第二条在此
        // 丢弃（importing/downloading 都算在跑：下载深链的接力导入同在闸内）。判定+置态同锁
        // 原子，防两条链同时过闸；error 态不算在跑（用户重试语义不受影响）。
        synchronized (BUSY_LOCK) {
            if (!statePreset
                    && ("importing".equals(busyState) || "downloading".equals(busyState))) {
                EngineLog.append(this, "[base] 去重闸：已有导入链在跑（busyState=" + busyState
                        + "），第二条 runBaseImport 入口丢弃");
                return;
            }
            setState("importing", null); // 案O伴生（v0.4.48）：导入全程三钮灰态（状态机单入口）
        }
        toast("已交给 APP：导入解包进行中");
        envUpgrading = true;
        envUpgradingSince = System.currentTimeMillis();
        postBoot("", 0);
        BootLogFeed.resetSession();
        BootLogFeed.stage("本地环境包导入开始（" + src.tar.getName() + " @ " + BASE_PACK_DIR + "）");
        final long packBytes = src.tar.length();
        final long totalEntries = src.totalEntries;
        final long startedTs = System.currentTimeMillis();
        EngineManager.writeBaseLedger(true, "localpack", src.tar.getName(),
                packBytes, totalEntries, startedTs);
        new Thread(new Runnable() { @Override public void run() {
            final long[] lastLedgerMs = {0};
            final boolean[] chkTick = {true}; // 刀B/C：清单心跳旗标（链尾 finally 关）
            try {
                boolean wasRunning = EngineManager.isRunning();
                if (wasRunning) {
                    BootLogFeed.stage("停引擎（导入前停机）");
                    EngineManager.stop(MainActivity.this);
                    try { Thread.sleep(1500); } catch (InterruptedException ie) { throw new Exception("导入中断"); }
                }
                RuntimeExtractor.Progress cb = new RuntimeExtractor.Progress() {
                    @Override public void on(String phase, String detail, long done, long total, int pct) {
                        final String line;
                        if ("verify".equals(phase)) line = "①/③ 校验中（sha256 流式 " + done + "/" + total + " 字节）";
                        else if ("extract".equals(phase)) line = "②/③ 解包中 " + pct + "%（已落位 " + done + " 条）· " + detail;
                        else if ("proot".equals(phase)) line = "③/③ proot 四件套…" + detail + "（" + done + "/4）";
                        else if ("install".equals(phase)) line = "解包完成，导入落位中 · " + detail;
                        else if ("verify2".equals(phase)) line = "导入验收（bin.js / 守卫标志）· " + detail;
                        else line = detail;
                        BootLogFeed.log("INFO", "[localpack] " + line);
                        uiBoot(line, pct);
                    }
                };
                RuntimeExtractor.Result r = RuntimeExtractor.bootstrapFromFile(
                        src.tar, src.expectSha256, src.version, getFilesDir(), cb,
                        totalEntries > 0 ? totalEntries : 0L, new RuntimeExtractor.ProgressTick() {
                            @Override public void tick(String phase, long done, long total, int pct) {
                                long now = System.currentTimeMillis();
                                if (now - lastLedgerMs[0] < 1000) return;
                                lastLedgerMs[0] = now;
                                EngineManager.writeBaseLedger(true, phase, "", done, total, startedTs);
                            }
                        });
                if (!r.ok) throw new Exception("导入解包失败：" + r.error);
                BootLogFeed.ok("③/③ 导入完成 entries=" + r.entries + " version=" + r.version);
                // 刀C（0.4.54）：阶段清单上屏（4 行 pending，当前段 running 后秒表心跳）
                // ——兼刀2 vc85 过渡职责：清单首行即视觉进展，不再用单行过渡文案；
                // 刀D：ticker 兼 watch ①段 node_modules 落盘字节（4s，npm 无百分比回调
                // 的土法近似，label「落盘」不写「下载%」）。
                bootChecklistReset(new String[]{
                        "npm 引擎安装（@deepseek-ai/dsh@latest，下载+解包）",
                        "插件对齐（dsh-aiyayi · 官方源）",
                        "守卫脚本/patch 落位",
                        "引擎启动（3092 探活）"});
                bootChecklistTicker(1000, chkTick, 0, // vc105：4000→1000（同生产壳 vc114 同刀；清单 ticker 每秒更新秒表+落盘字节）
                        new File(EngineManager.rootfsDir(MainActivity.this), "opt/dsh/node_modules"));
                MainActivity.EnvLedger.write(MainActivity.this, String.valueOf(r.version),
                        "localpack:" + src.tar.getName());
                EngineManager.writeBaseLedger(false, "done", "导入完成 " + r.version,
                        1, 1, startedTs);
                // ===== 0.4.50 vc83 引擎就位闸（生产壳 runLocalPackImport→postImportFinalize
                //  引擎段同款最小移植）===== fresh r1 包不带 /opt/dsh（案G：新装机由 APP
                //  引导链 npm 从零装 latest）——裸 start 撞空目录（12-15 10:44 实锤：守卫
                //  hook printf /opt/dsh/package.json 目录不存在→bin.js 缺→引擎 5s 即死）。
                //  bin.js 缺失时先 upgradeEngineNpm 从零装（骨架自愈+定版+版本校验），
                //  装完才 start；bin.js 在位（全量包/已装环境）直过零动作。
                BootLogFeed.stage("第二段：引擎安装（npm 定版链，8 分钟量级，此段无百分比用心跳）");
                importFinalizeEngineEnsure();
                // 生产壳 vc84 ②c 同款：profile 依赖交守卫链现场装（本壳守卫已对齐
                // vc84 版：bin.js 在位跳引擎段不降级）。失败不挡拉起（面板补依赖后重拉）。
                bootChecklistMark(2, "RUN", ""); // 刀C：③ 起
                try {
                    MigImporter.writeFlagAndHook(getFilesDir());
                    bootChecklistDone(2, ".mig-pending 落位"); // 刀C：③ 止=标志落位
                    BootLogFeed.log("INFO", "[vc84] .mig-pending 守卫标志已落（首拉 pnpm 现场装 "
                            + "profile 依赖；引擎 bin.js 在位则守卫跳过引擎段不降级）");
                } catch (Throwable flagT) {
                    bootChecklistFail(2, String.valueOf(flagT.getMessage()) + "（不挡拉起）");
                    BootLogFeed.fail("[vc84] 守卫标志落位失败：" + flagT.getMessage()
                            + "（profile 依赖未装，aiyayi 预设可能缺失——面板补依赖后重拉）");
                }
                BootLogFeed.stage("重拉引擎（token 预算 180s）");
                // 刀C：④ 引擎启动——dsh web 进程起+3092 探活成功=段结束（探活=engineUp
                // 现有 3092 口径；start 内部 token 捕获已含引擎 http alive，探活作旁证锚）
                bootChecklistMark(3, "RUN", "");
                try {
                    EngineManager.start(MainActivity.this,
                            EngineManager.rootfsDir(MainActivity.this), getFilesDir());
                } catch (Exception es) {
                    bootChecklistFail(3, String.valueOf(es.getMessage()));
                    throw es;
                }
                boolean up3092 = false;
                for (int i = 0; i < 3 && !up3092; i++) {
                    up3092 = engineUp();
                    if (!up3092) try { Thread.sleep(500); } catch (InterruptedException ie2) { break; }
                }
                bootChecklistDone(3, up3092 ? "3092 探活 ✓" : "token 已捕获（3092 旁证未通）");
                EngineLog.append(MainActivity.this, "[base] 本地导入完成 version=" + r.version);
                envUpgrading = false;
                setState("idle", null); // 案O伴生：成功恢复三钮（切面板态前）
                runOnUiThread(new Runnable() { @Override public void run() {
                    switchToPanelAfterBoot(null);
                } });
            } catch (final Exception e) {
                envUpgrading = false;
                String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                EngineLog.append(MainActivity.this, "[base] 导入失败: " + msg);
                bootChecklistFailRunning(msg); // 刀C：清单当前段定格失败（红字真话）
                EngineManager.writeBaseLedger(false, "error", msg, 0, 0, startedTs);
                setState("error", null); // 案O伴生：error 态恢复三钮（下载钮带重试文案）
                final long el = (System.currentTimeMillis() - startedTs) / 1000; // 刀B：报丧带耗时
                BootLogFeed.fail("导入失败：" + msg + "（rootfs.old 保留旧环境，可回滚）");
                runOnUiThread(new Runnable() { @Override public void run() {
                    showEngineBanner("导入失败：" + msg + "（已进行 " + el + "s）");
                } });
            } finally {
                chkTick[0] = false; // 刀B/C：链尾停心跳
            }
        } }, "base-import").start();
    }

    /** 0.4.50 vc83：导入收尾引擎就位闸（生产壳 postImportFinalize 引擎段同款最小移植）。
     *  bin.js 在位=零动作（全量包/已装环境直过）；缺失=fresh base 包（案G 不带 /opt/dsh）：
     *  npmmirror 可达 → EngineManager.upgradeEngineNpm 从零装 latest（骨架自愈+定版+
     *  版本校验；失败异常上抛走导入失败路报丧，rootfs 本体已就位可重试）；离线 → 落
     *  /opt/dsh 骨架目录交守卫链（.mig-pending 拉起时 pnpm 现场装，联网后重试补齐），
     *  不空拉。 */
    private void importFinalizeEngineEnsure() throws Exception {
        File rootfs = EngineManager.rootfsDir(MainActivity.this);
        File binJs = new File(rootfs, "opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js");
        if (binJs.isFile()) {
            bootChecklistSkip(0, "引擎已在位（bin.js ✓）"); // 刀C：① 跳过=真话
            EngineManager.clearNpmLineHook(); // vc106
            BootLogFeed.ok("[案5] 引擎在位（bin.js ✓）——跳过安装段");
            // 案G③（0.4.51 vc84）：引擎在位也要过插件对齐——盘上 dsh-aiyayi 可能
            // 落后（base 钉版旧件/镜像滞后旧版），收尾窗口统一兜（幂等，已是latest跳）。
            alignDshAiyayiFinalize(rootfs, null);
            return;
        }
        String latest = null;
        try { latest = BootstrapHeal.npmLatestVersion(); } catch (Throwable ignore) {}
        if (latest == null || latest.isEmpty()) {
            bootChecklistSkip(0, "npm 源不可达·转守卫链"); // 刀C：① 跳过=真话
            EngineManager.clearNpmLineHook(); // vc106
            BootLogFeed.fail("[案5] npmmirror 不可达（离线）——落 /opt/dsh 骨架目录，"
                    + "交守卫链现场装（.mig-pending；联网后重试补齐 bin.js）");
            File eng = new File(rootfs, "opt/dsh");
            if (!eng.isDirectory()) eng.mkdirs();
            File pj = new File(eng, "package.json");
            if (!pj.isFile()) {
                java.io.PrintStream ps = new java.io.PrintStream(new java.io.FileOutputStream(pj));
                ps.print("{\"name\":\"dsh-engine\",\"private\":true,"
                        + "\"dependencies\":{\"@deepseek-ai/dsh\":\"*\"}}");
                ps.close();
            }
            // 案G③：引擎线离线（npmmirror 不可达）不挡插件对齐——alignDshAiyayi
            // 走官方源探测（与引擎线独立），可达即对齐，不可达内部跳过。
            alignDshAiyayiFinalize(rootfs, null);
            return;
        }
        BootLogFeed.stage("[案5] 引擎安装（npm " + latest + "，从零装）——boot_log 围观");
        // 刀B/C（0.4.54，生产壳案A 第二段 vc88 心跳机制延伸）：① 段起=命令起、
        // 段止=进程退；当前行"▶ …· Xs"由清单心跳刷新，D 刀兼刷落盘字节
        bootChecklistMark(0, "RUN", "目标 " + latest);
        installNpmLineHook(); // vc106：解析段实时滚包名+计数
        try {
            EngineManager.upgradeEngineNpm(MainActivity.this, rootfs, latest);
        } catch (Exception e0) {
            bootChecklistFail(0, String.valueOf(e0.getMessage()));
            throw e0;
        }
        bootChecklistFinalBytes(0, new File(rootfs, "opt/dsh/node_modules")); // 刀D：终态体积
        bootChecklistDone(0, "版本校验过");
        EngineManager.clearNpmLineHook(); // vc106
        BootLogFeed.ok("[案5] 引擎安装完成 " + latest + "（版本校验过）");
        // 案G③：引擎定版完成——同收尾窗口过插件对齐（升级链第二段 caseG 失败时兜底）。
        alignDshAiyayiFinalize(rootfs, latest);
    }

    /** 案G③（0.4.51 vc84）收尾插件对齐入口：调 EngineManager.alignDshAiyayi
     *  （target=官方源 latest 优先→回落声明版；失败不挡，真话落 boot-log）。 */
    private void alignDshAiyayiFinalize(File rootfs, String latest) {
        bootChecklistMark(1, "RUN", "官方源探测/落后即升"); // 刀C：② 起
        try {
            BootLogFeed.stage("[案G] 插件对齐（dsh-aiyayi 落后即升，官方 registry）");
            String r = EngineManager.alignDshAiyayi(MainActivity.this, rootfs, latest);
            BootLogFeed.ok("[案G] 插件对齐收口：" + r);
            if (r == null) bootChecklistDone(1, null);
            else if (r.contains("异常") || r.contains("失败")) bootChecklistFail(1, r + "（不挡拉起）");
            else if (r.contains("离线跳过")) bootChecklistSkip(1, "离线");
            else bootChecklistDone(1, r);
        } catch (Throwable t) {
            bootChecklistFail(1, (t.getMessage() == null ? t.getClass().getSimpleName()
                    : t.getMessage()) + "（不挡拉起）");
            BootLogFeed.fail("[案G] 插件对齐异常（不挡拉起）："
                    + (t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage()));
        }
    }

    private void toast(String msg) {
        try { android.widget.Toast.makeText(this, msg, android.widget.Toast.LENGTH_SHORT).show(); }
        catch (Throwable ignore) {}
    }

    /** 3090 引擎可达性（401/200 均算活）。 */
    private static boolean engineUp() {        try {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                    new java.net.URL("http://127.0.0.1:3092/").openConnection();
            // vc142：探活超时 1200→3000ms——引擎 GC/忙时 1.2s 读超时曾致误判死触发
            // 无谓 relaunch（2026-12-31 三连案）；判据不变（401/200=活，超时/拒连=死）。
            c.setConnectTimeout(3000);
            c.setReadTimeout(3000);
            int code = c.getResponseCode();
            c.disconnect();
            return code == 200 || code == 401;
        } catch (Exception e) { return false; }
    }

    // ---- v0.5.6 案2：安装后首启自动重拉（一次性标记，prefs 持久） ----

    private static final String K_AUTOLAUNCH_VER = "autoLaunchDoneVer";
    /** vc47：自动点火钮 tag（autoTapRelaunch 按它命中——文案解耦，生产 69 回炉案同源防）。 */
    private static final String AUTO_TAP_TAG = "vc70.autoTapRelaunch";
    private static final String REAL_CAUSE_TAG = "vc84.realCause"; // vc84：真实死因行 tag（生产壳 L1205 同款）

    /** 本次安装后首启判定：包 versionCode 与标记不一致=新装/升级后首启。 */
    /** vc44 ④：自动拉起开关（默认关）——读 3091 面板 config.json 的 auto_relaunch
     *  键（面板设置区写 /api/config 落盘；APP 侧经 runtime pidfile 同款 rootfs 内路径读）。
     *  读不到/解析失败=关（安全侧）。 */
    private boolean autoRelaunchEnabled() {
        try {
            File f = new File(getFilesDir(),
                    "runtime/rootfs/root/workspace/aiyayi-launcher/config.json");
            if (!f.isFile()) return true;   // vc22 B：默认开（文件都不在=无关闭意愿）
            String s = new String(java.nio.file.Files.readAllBytes(f.toPath()), "UTF-8");
            // vc22 B：默认开（opt-out）——环境死自动拉起默认生效，config 显式 false 才关。
            // 选壳侧翻转而非 rootfs config 写入：一行改动且是权威单点（config 由 launcher
            // 管理会被重写洗掉，壳侧擅自写入的键不稳定）。
            return new org.json.JSONObject(s).optBoolean("auto_relaunch", true);
        } catch (Exception e) { return true; }   // vc22 B：读失败同样按默认开
    }

    /** vc46（对齐生产 vc69）：auto_relaunch 是否被用户显式关掉（写 false=手点模式）。
     *  本壳 vc22 B 起默认开，此函数与 opt-out 语义一致：显式 false 才算关。 */
    private boolean autoRelaunchExplicitlyOff() {
        try {
            File f = new File(getFilesDir(),
                    "runtime/rootfs/root/workspace/aiyayi-launcher/config.json");
            if (!f.isFile()) return false;
            String s = new String(java.nio.file.Files.readAllBytes(f.toPath()), "UTF-8");
            org.json.JSONObject o = new org.json.JSONObject(s);
            return o.has("auto_relaunch") && !o.optBoolean("auto_relaunch", true);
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
        title.setText("娅伊面板正在启动");
        title.setTextColor(Color.WHITE);
        title.setTextSize(20);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setGravity(android.view.Gravity.CENTER);
        page.addView(title);

        TextView msg = new TextView(this);
        msg.setText("正在自动进入（环境未运行时会自动替你拉起，约 30-60 秒）。请稍候，无需操作。"); // vc96：去「点修复环境」引导（李浩 12-16：开 APP 全自动，不甩给用户）
        msg.setTextColor(Color.parseColor("#AAAAAA"));
        msg.setTextSize(13);
        msg.setGravity(android.view.Gravity.CENTER);
        msg.setPadding(0, dp(10), 0, dp(16));
        page.addView(msg);

        // vc96（李浩 12-16）：去掉「修复环境」按钮——开 APP 全自动拉起+自动进 DSH，不甩给用户点。
        // 保留一个 GONE 的占位 Button 作自动点火载体（autoTapRelaunch 按 AUTO_TAP_TAG 命中
        // performClick），doRelaunch 逻辑零改动。正常态用户看不到任何按钮；真故障时错误行
        // （realCause）与日志区照常可见。
        final Button go = new Button(this);
        go.setText("重试");
        go.setTag(AUTO_TAP_TAG);  // vc47：点火器按 tag 命中（文案解耦）
        go.setVisibility(View.GONE); // vc96：去「修复环境」按钮（正常态隐藏）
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
        bootStatusView = st; // vc97：登记 st，供 startEngineFlow 解耦取用（不靠按钮/tag）

        // vc98：环境/控制页就绪状态行——李浩"每次开 APP 先进拉起页看控制页起好没"的
        // 可视化落点。就绪闸 jumpToControlIfReady 每轮刷新本行（启动中…/已就绪）。
        final TextView ready = new TextView(this);
        ready.setTextColor(Color.parseColor("#AAAAAA"));
        ready.setTextSize(13);
        ready.setGravity(android.view.Gravity.CENTER);
        ready.setPadding(0, dp(6), 0, 0);
        ready.setTag(READY_STATUS_TAG);
        ready.setText("⏳ 正在启动环境，等控制页就绪…");
        page.addView(ready);

        // ---- vc99：阶段进度清单（计时行下方；每步三态 ⏳待办/▶进行中/✓完成）----
        // 数据源=BootLogFeed 本轮内存流（resetSession 已在链开头清空，天然只看本轮）；
        // 渲染走 renderStageProgress()，由 refreshTerminal() 的现有 ticker 驱动，零新线程。
        // vc100（治「空白」，李浩 12-17）：进页即刻按 STAGE_DEFS 铺 5 行全 ⏳待办（灰）——
        //   不依赖日志流有内容，绝不出现「有标题没清单」的空白区。此前首次 refreshTerminal
        //   由 500ms ticker 驱动、且流为空时 renderStageProgress 渲染成空串=大白块。
        //   另：本 TextView 高度改【显式 WRAP_CONTENT】——vc99 用默认布局在垂直 LinearLayout 里
        //   有概率被拉伸（android:text 空时占一大块），正是那段空白的物理源之一。
        final TextView stages = new TextView(this);
        stages.setTag(STAGE_PROGRESS_TAG);
        stages.setTypeface(Typeface.MONOSPACE);
        stages.setTextSize(12);
        stages.setGravity(android.view.Gravity.START);
        stages.setPadding(dp(8), dp(6), dp(8), dp(2));
        stages.setTextColor(Color.parseColor("#AAAAAA"));
        stages.setText(buildPendingStageText()); // vc100：一进来就 5 行全 ⏳（非空）
        page.addView(stages, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        // ---- vc84 ④真实死因行（K20"no such adb"误导案收口）：拉起失败时透出引擎
        //      真实死因（boot-log 漏斗捕获的版本闸/ERR_* 行），不再只给笼统 adb 文案。
        //      平时 GONE；失败路径 refreshEngineCause() 填充后可见。（生产壳 L1292-1302 同款移植）
        final TextView realCause = new TextView(this);
        realCause.setTextColor(Color.parseColor("#FFB84C"));
        realCause.setTextSize(12);
        realCause.setTypeface(Typeface.MONOSPACE, Typeface.BOLD); // 等宽加粗（真死因原文行）
        realCause.setGravity(android.view.Gravity.CENTER);
        realCause.setPadding(0, dp(8), 0, 0);
        realCause.setVisibility(View.GONE);
        realCause.setTag(REAL_CAUSE_TAG); // vc70 教训：按 tag 命中（文案解耦）
        page.addView(realCause);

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
                // vc92：用户点「先回主面板」也过引擎 HTTP 硬闸——HTTP 冻死时绝不允许
                // 跳控制页（面板 3093 可能活着但引擎死，跳过去是死环境）。不活则留在
                // 拉起页并 toast 说明。
                // vc98：改为统一就绪闸——不只探 3092，要求控制页真就绪（3092+3093 HTTP
                // 双活）才放行；未就绪停拉起页（持续轮询，就绪自动进），绝不回窜。
                if (!canJumpToPanel()) {
                    setContentView(page);
                    refreshTerminal();
                    toast("引擎 HTTP 未就绪，留在拉起页（不跳控制页）");
                    return;
                }
                jumpToControlIfReady(null);
            }
        });
        page.addView(back);

        go.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { doRelaunch(go, st); }
        });
        // vc91：插页即带「启动日志」区（点修复前可见已有日志，修复中实时滚动）。
        // doRelaunch 的全量链会复用本区（已建则跳过）。
        // vc95：撤掉"拉起页一开页即从 boot-log.jsonl 尾部播种 40 行"的逻辑——
        // 故障修好后，旧会话的 FAIL 行（红色）会默认出现在日志区=噪音。日志区保留，
        // 但只显示本段实时链产生的行，不再带上一轮的残留红字。
        buildTerminalIntoPage(page);
        setContentView(page);
    }

    /** v0.5.6 案2：安装后首启自动重拉入口（插页就位后替用户点一次，链路同一份）。 */
    private void autoTapRelaunch() {
        // vc97（李浩 12-16 解耦令）：启动不再经由任何 UI 按钮 performClick 触发——直接调
        // 纯逻辑入口 startEngineFlow()。此前「启动钩在按钮可见性/可点击性/文案上」是 vc96
        // 断链病根（按钮 GONE 后点火哑火）。现在按钮只是另一个调用者，删掉它也照样能启动。
        startEngineFlow();
    }

    /** vc97（李浩 12-16）：启动引擎的纯逻辑入口——不依赖任何 View 的 visibility/enabled/text/tag。
     *  自动点火（autoTapRelaunch）与「重试」按钮都调它；按钮不参与任何流程判断。
     *  内部从当前 ContentView 顶层取 st（日志区父容器）传给 doRelaunch 刷新用——取不到时传 null
     *  （doRelaunch 已做 null 安全）。 */
    private void startEngineFlow() {
        if (isFinishing()) return;
        // st（拉起页红字进度行）由 showEngineDown 建页时登记到 bootStatusView，这里直接取；
        // 取不到（如面板态）就传 null——doRelaunch 内 st/go 均已 null 安全，启动不依赖 UI。
        doRelaunch(null, bootStatusView);
    }

    /** v0.5.6 案4：拉起链逐级状态文案（三行滚动+耗时标注+超时提示），案1 同链统一入口。 */

    private TextView bootTerm;          // 终端风日志区
    private android.widget.ScrollView bootTermScroll;
    private TextView bootElapsed;       // v0.5.10：顶部常驻读秒行
    private TextView bootStatusView;    // vc97：拉起页红字进度行 st（startEngineFlow 取它传给 doRelaunch 刷新用）
    private long relaunchT0 = 0;        // 读秒起点
    private volatile boolean relaunchTickerOn = false;
    // 顺手项（李浩 2026-11-29 拍板）：手点拉起 120s 异常线自动取证，一次拉起最多触发一次
    private static final int FORENSICS_LINE_MS = 120_000;
    private volatile boolean forensicsDone = false;

    // ---- vc96（李浩 12-16）：开 APP 自动拉起自动进 DSH——宽限期等待+重试探活 ----
    /** 引擎启动窗口宽限期（启动本来要 9-30s，开 APP 瞬间 HTTP 常未就绪，不立即判死）。 */
    private static final long ENGINE_BOOT_GRACE_MS = 60_000L;
    /** vc101：开 APP 两处「判死等 15s 再点火」已去掉；本常量仅供 vc98 双活闸就绪后
     *  进控制页前的引擎 HTTP 复查用（controlReady 已证双活，几乎秒过）。 */
    private static final long ENGINE_MID_GRACE_MS = 15_000L;
    /** vc98（李浩 12-17「好了才自动开」）：控制页进入闸的总宽限——3092+3093 HTTP 双活
     *  才算"控制页真就绪"，双活前持续停拉起页轮询等，绝不提前窜；超本窗仍不活=停错误页。
     *  只探活等待：绝不 stop/kill/restart 引擎。 */
    private static final long CONTROL_READY_GRACE_MS = 120_000L;
    /** vc136（2026-12-27 判死病修）：宽限复查判死前的兜底连测次数与间隔——复查未活时
     *  至少再连测 3 次（间隔 1.5s，满足"≥3 次、间隔 ≥1s"），逐次写 boot-log 取证；
     *  3 连死才走 stayOnBootPage 判死路径。只探活等待，绝不 stop/kill/restart 引擎。 */
    private static final int RECHECK_FAILFLOW_ATTEMPTS = 3;
    private static final long RECHECK_FAILFLOW_INTERVAL_MS = 1_500L;
    /** vc98：就绪闸轮询单飞标记（防 onCreate 尾 + 引擎检查链 + 启动链多头同时 enterPanel）。 */
    private static volatile boolean controlPollInFlight = false;
    /** vc98：拉起页"环境/控制页就绪状态"行（启动中…/已就绪），按 tag 命中防重建后失联。 */
    private static final String READY_STATUS_TAG = "vc98.readyStatus";

    // ==================== vc99：拉起页"阶段进度清单"（数据源=BootLogFeed 本轮内存流） ====================
    // 李浩 12-17：拉起页只有干巴巴计时，看不到"进行到哪一步"。新增 5 步三态清单。
    // 数据源选型：BootLogFeed.snapshotLines()（本轮内存流），不新接 EngineManager 回调——
    //  ①所有 stage()/ok()/fail() 都汇入 BootLogFeed，关键词齐备，无需新增回调管道；
    //  ②resetSession("relaunch") 在拉起链开头清空内存流，"只看本轮"天然成立，绝不播种旧 FAIL 行（vc95 教训）；
    //  ③流内已脱敏（token 前缀打码），无凭据泄漏；
    //  ④复用现有 refreshTerminal() 500ms ticker 刷新，不开新线程。
    private static final String STAGE_PROGRESS_TAG = "vc99.stageProgress";
    // vc102：拉起页「启动日志」标题行 / 计时行 tag——buildTerminalIntoPage 每次进来先按 tag 摘旧实例，
    // 防页重建路径（守卫只认 bootTermScroll）下 hd/bootElapsed 残留叠层（李浩 12-17 实机症状）。
    private static final String BOOT_LOG_HEADER_TAG = "vc102.bootLogHeader";
    private static final String BOOT_ELAPSED_TAG = "vc102.bootElapsed";
    /** 阶段定义：name=展示名；matchDone=完成判据（BootLogFeed 行 text 含其一即 DONE）；
     *  matchRun=进行中判据（含其一即 RUN，优先于 pending）。序号对齐 boot-log 实际阶段。 */
    private static final class StageDef {
        final String name;
        final String[] doneKeys;
        final String[] runKeys;
        StageDef(String name, String[] doneKeys, String[] runKeys) {
            this.name = name; this.doneKeys = doneKeys; this.runKeys = runKeys;
        }
    }
    private static final StageDef[] STAGE_DEFS = {
        new StageDef("清理旧环境", new String[]{"① 前置清扫完成"}, new String[]{"① 前置清扫"}),
        new StageDef("启动面板（3093）", new String[]{"②b 管理页 3093 已就绪", "[panel] 独立面板 proot 已拉起"},
                new String[]{"② proot 拉起", "②b 管理页 3093 未起", "[panel] 独立面板 proot"}),
        new StageDef("获取访问凭证", new String[]{"③ token 捕获完成"}, new String[]{"③ token"}),
        new StageDef("启动引擎（3092）", new String[]{"④ 引擎 HTTP 探活通过"}, new String[]{"④ 引擎 HTTP 探活失败", "引擎 HTTP 未应答"}),
        new StageDef("环境就绪", new String[]{"⑤ 引擎就绪"}, new String[]{}),
    };

    // ==================== vc100：阶段「渐进揭示」状态（治"闪现"） ====================
    // 方案乙（不动 EngineManager、不加回调管道）：日志链常在数秒内把 5 步一次写完，
    // 旧 renderStageProgress 一帧读全部 → 5 步瞬间全绿。改为"揭示游标"追随真相：
    //   真相=按日志判出的连续 DONE 数（stageTrueDone）；显示=stageRevealCount 每 DWELL_MS
    //   只前进一格（0→5），未揭示的行保持 ⏳，正在揭示的那一行显 ▶。
    // 复用 refreshTerminal 的 500ms ticker 推进（ticker 在拉起结束后仍续跑到揭示追平），
    //   zero 新线程、zero 等待轮询引擎。DWELL=420ms → 5 步≈2.1s，人眼可见先后。
    private int stageRevealCount = 0;      // 已揭示（允许显真实态）的行数，单调不减
    private int stageTrueDone = 0;         // 本轮由日志判出的连续 DONE 行数（真相进度）
    private long stageLastAdvanceMs = 0;    // 上次揭示推进时刻（节流锚）
    private boolean stageChainActive = false; // 本次会话是否真跑了全量拉起链（短路由/已就绪时不加停留）
    private static final long STAGE_DWELL_MS = 420L; // 每步最小可见间隔（5 步≈2.1s，人眼可辨）
    private final Handler stageUiHandler = new Handler(Looper.getMainLooper()); // 停留用（纯展示）

    /** vc100：进页即渲染的 5 行全 ⏳待办文案（灰），不依赖日志流——治"空白"。 */
    private CharSequence buildPendingStageText() {
        android.text.SpannableStringBuilder sb = new android.text.SpannableStringBuilder();
        for (int i = 0; i < STAGE_DEFS.length; i++) {
            if (i > 0) sb.append("\n");
            int from = sb.length();
            sb.append("⏳ ").append(STAGE_DEFS[i].name);
            sb.setSpan(new android.text.style.ForegroundColorSpan(Color.parseColor("#777777")),
                    from, sb.length(), android.text.Spannable.SPAN_EXCLUSIVE_EXCLUSIVE);
        }
        return sb;
    }

    /** vc21 ②：电池优化豁免引导（HyperOS 冻结主要来自电池优化）——未豁免时对话框引导
     *  vc103：直达 ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS 授权弹窗（package: 定向），一键即永久豁免；
     *  无对应 Activity 时回退列表页 ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS。
     *  已豁免或拒绝后不再打扰（prefs 记忆）。 */
    private void guideBatteryExemption() {
        try {
            android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
            String pkg = getPackageName();
            final String pkgF = pkg; // vc103：匿名类捕获用 final
            if (pm != null && pm.isIgnoringBatteryOptimizations(pkg)) return;   // 已豁免
            android.content.SharedPreferences p = getSharedPreferences("test", MODE_PRIVATE);
            if (p.getBoolean("battExemptDeclined", false)) return;              // 拒绝过不再打扰
            new android.app.AlertDialog.Builder(this)
                    .setTitle("防冻结设置（建议全开）")
                    .setMessage("启动/修复期间需要后台不被系统冻结，请完成以下几项系统设置：\n"
                            + "① 自启动授权：允许「娅伊自测」自启动；\n"
                            + "② 省电策略：设为「无限制」（本弹窗「去设置」即可直达授权）；\n"
                            + "③ 最近任务下拉加锁：在最近任务列表中下拉本应用卡片加锁，防一键清理。")
                    .setPositiveButton("去设置", new android.content.DialogInterface.OnClickListener() {
                        @Override public void onClick(android.content.DialogInterface d, int w) {
                            // vc103：先试直达授权弹窗（package: 定向），无对应 Activity 回退列表页
                            boolean jumped = false;
                            try {
                                startActivity(new Intent(
                                        android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                        android.net.Uri.parse("package:" + pkgF)));
                                jumped = true;
                            } catch (Throwable t) {
                                EngineLog.append(MainActivity.this, "[batt-exempt] 直达授权失败，回退列表页: "
                                        + t.getClass().getSimpleName());
                            }
                            if (!jumped) {
                                try {
                                    startActivity(new Intent(
                                            android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
                                } catch (Throwable t) {
                                    EngineLog.append(MainActivity.this, "[batt-exempt] 跳转失败: "
                                            + t.getClass().getSimpleName());
                                }
                            }
                        }
                    })
                    .setNegativeButton("暂不", new android.content.DialogInterface.OnClickListener() {
                        @Override public void onClick(android.content.DialogInterface d, int w) {
                            getSharedPreferences("test", MODE_PRIVATE)
                                    .edit().putBoolean("battExemptDeclined", true).apply();
                        }
                    })
                    .show();
        } catch (Throwable t) {
            EngineLog.append(this, "[batt-exempt] 引导失败: " + t.getClass().getSimpleName());
        }
    }

    /** vc104：电池豁免状态判定（PowerManager.isIgnoringBatteryOptimizations(package)）。 */
    private boolean battExemptGranted() {
        try {
            android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null && pm.isIgnoringBatteryOptimizations(getPackageName())) return true;
        } catch (Throwable ignore) {
        }
        return false;
    }

    /** vc103/vc104：电池优化豁免直达弹窗体（启动链 guideBatteryExemption 同款写法复用）——
     *  「去设置」先试 package: 定向授权弹窗，无对应 Activity 回退列表页
     *  ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS；「暂不」记拒绝标记。 */
    private void showBattExemptDialog() {
        try {
            final String pkgF = getPackageName();
            new android.app.AlertDialog.Builder(this)
                    .setTitle("防冻结设置（建议全开）")
                    .setMessage("启动/修复期间需要后台不被系统冻结，请完成以下几项系统设置：\n"
                            + "① 自启动授权：允许本应用自启动；\n"
                            + "② 省电策略：设为「无限制」（本弹窗「去设置」即可直达授权）；\n"
                            + "③ 最近任务下拉加锁：在最近任务列表中下拉本应用卡片加锁，防一键清理。")
                    .setPositiveButton("去设置", new android.content.DialogInterface.OnClickListener() {
                        @Override public void onClick(android.content.DialogInterface d, int w) {
                            boolean jumped = false;
                            try {
                                startActivity(new Intent(
                                        android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                        android.net.Uri.parse("package:" + pkgF)));
                                jumped = true;
                            } catch (Throwable t) {
                                EngineLog.append(MainActivity.this, "[batt-exempt] 直达授权失败，回退列表页: "
                                        + t.getClass().getSimpleName());
                            }
                            if (!jumped) {
                                try {
                                    startActivity(new Intent(
                                            android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
                                } catch (Throwable t) {
                                    EngineLog.append(MainActivity.this, "[batt-exempt] 跳转失败: "
                                        + t.getClass().getSimpleName());
                                }
                            }
                        }
                    })
                    .setNegativeButton("暂不", new android.content.DialogInterface.OnClickListener() {
                        @Override public void onClick(android.content.DialogInterface d, int w) {
                            getSharedPreferences("test", MODE_PRIVATE)
                                    .edit().putBoolean("battExemptDeclined", true).apply();
                        }
                    })
                    .show();
        } catch (Throwable t) {
            EngineLog.append(this, "[batt-exempt] 引导失败: " + t.getClass().getSimpleName());
        }
    }

    /** vc104：自举阶段自动弹一次——未豁免、未拒绝、从未自动弹过才弹；已弹过/拒绝过静默。
     *  自举页出现时与导入入口各调一次；prefs 记 battExemptFired 防骚扰。不阻塞自动链。 */
    private void bootFireBattExemptionOnce() {
        try {
            if (battExemptGranted()) return;
            android.content.SharedPreferences p = getSharedPreferences("test", MODE_PRIVATE);
            if (p.getBoolean("battExemptDeclined", false)) return;
            if (p.getBoolean("battExemptFired", false)) return;
            p.edit().putBoolean("battExemptFired", true).apply();
            showBattExemptDialog();
        } catch (Throwable t) {
            EngineLog.append(this, "[batt-exempt] 自举自动弹失败: " + t.getClass().getSimpleName());
        }
    }

    /** vc104：自举页常驻引导卡刷新——已豁免隐藏，未豁免显示（纯显隐，非阻塞）。 */
    private void refreshBattExemptCard() {
        try {
            if (battExemptCard == null) return;
            battExemptCard.setVisibility(battExemptGranted() ? View.GONE : View.VISIBLE);
        } catch (Throwable ignore) {
        }
    }

    /** vc84 ④：插页真实死因行按 tag 命中（生产壳 L1532-1541 同款移植）。 */
    private TextView findRealCauseView(View page) {
        if (!(page instanceof android.view.ViewGroup)) return null;
        android.view.ViewGroup pg = (android.view.ViewGroup) page;
        for (int i = 0; i < pg.getChildCount(); i++) {
            View c = pg.getChildAt(i);
            if (REAL_CAUSE_TAG.equals(c.getTag()) && c instanceof TextView) return (TextView) c;
        }
        return null;
    }

    /** v0.4.48（A3 伴生）：文件拷贝小工具（下载三件同步 base 目录用；不覆盖语义=直接写）。 */
    private static void copyFileTo(File src, File dst) throws Exception {
        java.io.FileInputStream in = new java.io.FileInputStream(src);
        java.io.FileOutputStream out = new java.io.FileOutputStream(dst);
        byte[] buf = new byte[65536];
        int n;
        try {
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        } finally {
            try { in.close(); } catch (Throwable ignore) {}
            try { out.close(); } catch (Throwable ignore) {}
        }
    }

    private void doRelaunch(final Button go, final TextView st) {
        // vc21 ①/vc23 ②：修复语义——先双口探活（3092 引擎 + 3093 面板），环境其实活着
        //（竞态恢复/误判）就不重跑启动链直接进面板。vc22 后 JS 活了，"活"的口径必须
        // 两个口都通——只查 3092 会漏"引擎活但面板死"的半死形态（vc19/20 两病形态）。
        boolean engUp = engineUp();
        boolean panUp = panelProbe();
        // vc142：二次确认——首探判死后隔 2s 复探引擎，复探活=单次抖动（GC/忙），
        // 不进重拉链；两次都死才走全量修复（2026-12-31 三连无谓 relaunch 的收敛闸）。
        if (!engUp) {
            try { Thread.sleep(2000); } catch (InterruptedException ie) { }
            engUp = engineUp();
            if (engUp) BootLogFeed.log("INFO", "[relaunch] 二次复探引擎转活——首探为单次抖动，不重拉");
        }
        // vc91：按钮执行时把判活结果+走哪条链写进日志区（用户一眼看出按钮有没有真在修）
        EngineLog.append(this, "[relaunch] 修复探活: engine3092(HTTP)=" + engUp + " panel3093(HTTP)=" + panUp);
        BootLogFeed.log("INFO", "[relaunch] 判活：引擎3092(HTTP)=" + (engUp ? "活" : "死")
                + " / 面板3093(HTTP)=" + (panUp ? "活" : "死"));
        if (engUp && panUp) {
            // vc91：双 HTTP 探皆活才走「直接进面板」短路——TCP 假活（LISTEN 在但 HTTP 冻死）
            // 已被面板探/引擎探挡在门外，不会硬跳控制页。
            BootLogFeed.ok("[relaunch] 双口 HTTP 均活——直接进面板（不重跑链）");
            toast("环境已在运行，直接进面板");
            switchToPanelAfterBoot(go);
            return;
        }
        if (engUp && !panUp) {
            // 引擎活、面板死：不重跑引擎启动链（免 30-60s），只重铺+重启面板（startPanel
            // 全链含孤儿清场+部署件重写——幂等，vc53 c 注释坐实）。
            BootLogFeed.stage("[relaunch] 引擎 3092 HTTP 活、面板 3093 HTTP 死——走「面板单修」链（startPanel 全链）");
            toast("引擎在跑，修复面板中…");
            new Thread(new Runnable() { @Override public void run() {
                try {
                    boolean ok = EngineManager.startPanelForWatchdog(MainActivity.this,
                            EngineManager.rootfsDir(MainActivity.this));
                    EngineLog.append(MainActivity.this, "[relaunch] 面板单修: " + (ok ? "ok" : "fail"));
                    final boolean fok = ok;
                    runOnUiThread(new Runnable() { @Override public void run() {
                        if (fok) switchToPanelAfterBoot(go);
                        else { toast("面板修复未就绪，稍后重试"); if (go != null) go.setEnabled(true); }
                    } });
                } catch (final Exception e) {
                    EngineLog.append(MainActivity.this, "[relaunch] 面板单修 FAILED: " + e.getMessage());
                    runOnUiThread(new Runnable() { @Override public void run() {
                        toast("面板修复失败：" + e.getMessage());
                        if (go != null) go.setEnabled(true);
                    } });
                }
            } }, "aiyayi-panel-fix").start();
            return;
        }
        EngineLog.append(this, "[relaunch] 引擎未活（HTTP 无应答），走全量修复链（清孤儿+重铺 assets+重拉+announce）");
        BootLogFeed.fail("[relaunch] 引擎 3092 HTTP 无应答（" + (panUp ? "面板活但引擎冻死/未起" : "引擎面板皆死")
                + "）——走全量重拉链：清孤儿 proot → 重拉引擎 → 捕获 token → announce 重报账本");
        // vc21 ②：启动期防冻结 FGS——修复/拉起链全程顶伞，双探活通过自收（180s 兜底）
        try {
            Intent fgs = new Intent(this, BootGuardService.class);
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(fgs);
            else startService(fgs);
        } catch (Throwable t) {
            EngineLog.append(this, "[bootguard] 点火失败(不挡修复链): " + t.getClass().getSimpleName());
        }
        guideBatteryExemption();   // vc21 ②：HyperOS 冻结豁免引导（一次即可）
        if (go != null) go.setEnabled(false); // vc97：go 可空（自动点火无按钮），null 安全
        if (st != null) st.setVisibility(View.GONE); // 轮播文案退役：终端日志区接管
        // vc92：清空点=全量修复链起点（链上最早、确认无并发写者）；resetSession 内部
        // 走 write lock 整文件 truncate（不产生半行）+ 写 "cleared" 标记；3s 去重。
        BootLogFeed.resetSession("relaunch");
        BootLogFeed.stage("拉起流程开始（自动拉起，无需操作）");
        BootLogFeed.feedFromEngineLog(this); // 上一段真日志尾部 20 行打底
        buildTerminalIntoPage(st != null ? (LinearLayout) st.getParent() : null);
        relaunchT0 = System.currentTimeMillis();
        relaunchTickerOn = true;
        // vc100：本次会话真的跑了全量拉起链——揭示完成后加"正在进入控制页…"停留
        stageChainActive = true;
        stageRevealCount = 0;
        stageTrueDone = 0;
        stageLastAdvanceMs = 0;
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
                    BootLogFeed.openDeathCauseCatch(); // vc84 ④：开死亡证据捕获窗（本轮专属；生产壳 L1473 同款）
                    markEngineLaunchStart(); // vc97：以本次拉起尝试为锚（宽限计时不被重入重置）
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
                    final String cause = BootLogFeed.takeDeathCause(); // vc84：关窗取死因（生产壳 L1484 同款）
                    // 案4（relaunch 版本闸自愈，生产壳 L1488-1506 同款移植）：死因命中
                    // 「disabling profile plugin row」+「incompatible with dsh」双指纹且未超限
                    // （2 次防风暴）→ 合流触发 EngineEnsure 定版对齐+重试拉起。超限/非指纹
                    // → 走原报丧态（realCause 行+钮恢复）。
                    final String deathText = (e.getMessage() == null ? "" : e.getMessage() + "\n")
                            + cause;
                    if (EngineEnsure.versionGateHealEligible(deathText)) {
                        runOnUiThread(new Runnable() { @Override public void run() {
                            refreshTerminal();
                            View pg2 = st != null && st.getParent() instanceof View ? (View) st.getParent() : null;
                            TextView rc2 = findRealCauseView(pg2);
                            if (rc2 != null) {
                                rc2.setText("版本闸拦截（插件与引擎代次错位）——自动定版对齐中（案4，"
                                        + EngineEnsure.healCountForTest() + "/2）…\n" + deathText.trim());
                                rc2.setVisibility(View.VISIBLE);
                            }
                        }});
                        EngineEnsure.ensure(MainActivity.this, "version-gate-heal");
                        return;
                    }
                    runOnUiThread(new Runnable() {
                        @Override public void run() {
                            refreshTerminal(); // 失败行已由 fail() 写入流（红色置顶复述）
                            // vc84 ④：真实死因行上屏（exitCode+引擎最后一行错误）——
                            // 替代"笼统 adb 文案"（生产壳 L1510-1527 同款移植）
                            View pg = st != null && st.getParent() instanceof View ? (View) st.getParent() : null;
                            TextView rc = findRealCauseView(pg);
                            if (rc != null) {
                                String msg = e.getMessage() == null ? "" : e.getMessage();
                                String shown = "";
                                if (msg != null && !msg.isEmpty()) shown += msg + "\n";
                                if (!cause.isEmpty()) shown += cause;
                                if (!shown.isEmpty()) {
                                    rc.setText(shown.trim());
                                    rc.setVisibility(View.VISIBLE);
                                }
                            }
                            if (go != null) go.setEnabled(true);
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
                    new java.net.URL("http://127.0.0.1:3092/").openConnection();
            c.setConnectTimeout(1500);
            c.setReadTimeout(1500);
            code = c.getResponseCode();
            c.disconnect();
        } catch (Throwable t) {
            android.util.Log.e("MainActivity", "forensics curl", t);
        }
        b.append("## ② curl 探活 127.0.0.1:3092\n\nHTTP ").append(code)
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
        b.append("## ⑥ launcher.py / launcher.out（3093 面板静默死案通道）\n```\n");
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
        if (page == null) { // vc97：自动点火无拉起页 st 时，取当前 ContentView 顶层兜底
            android.view.View tv = ((android.view.ViewGroup)
                    findViewById(android.R.id.content)).getChildAt(0);
            page = (tv instanceof LinearLayout) ? (LinearLayout) tv : null;
        }
        if (page == null) return; // 无可挂载容器：不建终端区，启动链本身不依赖它
        // vc100：孤儿守卫——bootTerm 还挂在旧插页上（页重建时旧页被摘下但视图对象仍抱引用）
        // 时先从旧父摘下，否则下面「已在」早退会把新页留在无日志区状态=「启动日志中途消失」
        // 的根因（vc99 实机：就绪路径重建页后标题/日志区双双蒸发）。
        // vc102：判据改判 bootTermScroll（bootTerm 恒挂在 ScrollView 下，判 bootTerm.getParent() 永不为 page
        // = 早退从不生效、每调一次叠一层标题/计时行）。ScrollView 直接挂在 page 上，才是"页已在位"的真判据。
        if (bootTermScroll != null && bootTermScroll.getParent() != null) {
            if (bootTermScroll.getParent() == page) return; // 已在当前页 → 早退，杜绝重复叠层
            // 仍挂在【旧页】（页重建时旧页被摘下但视图对象仍抱引用）→ 从旧父摘掉再重建，
            // 否则早退会把新页留在"无日志区"状态 = 「启动日志中途消失」的根因。
            if (bootTermScroll.getParent() instanceof android.view.ViewGroup) {
                ((android.view.ViewGroup) bootTermScroll.getParent()).removeView(bootTermScroll);
            }
        }
        // vc102：标题行/计时行无"父级判据"可用，按 tag 找旧实例摘掉（同 ready/stages 的 tag 命中范式），
        // 覆盖旧页重建路径的残留。
        for (String t : new String[]{BOOT_LOG_HEADER_TAG, BOOT_ELAPSED_TAG}) {
            View old = findByTag(page, t);
            if (old != null && old.getParent() instanceof android.view.ViewGroup) {
                ((android.view.ViewGroup) old.getParent()).removeView(old);
            }
        }
        bootElapsed = new TextView(this);
        bootElapsed.setTag(BOOT_ELAPSED_TAG);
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
        // vc100：先建「启动日志」标题行再建绿框——旧实现标题插 index4、绿框插 index3，
        // 标题落到绿框【下方】（vc99 实机「启动日志」标题位置怪异的根因之一）。
        LinearLayout hd = new LinearLayout(this);
        hd.setTag(BOOT_LOG_HEADER_TAG); // vc102：按 tag 摘旧实例防叠层
        hd.setOrientation(LinearLayout.HORIZONTAL);
        hd.setGravity(android.view.Gravity.CENTER_VERTICAL);
        TextView hl = new TextView(this);
        hl.setText("启动日志");
        hl.setTextColor(Color.parseColor("#7FE39B"));
        hl.setTextSize(12);
        hl.setTypeface(Typeface.DEFAULT_BOLD);
        hl.setPadding(dp(2), dp(4), dp(4), dp(2));
        hd.addView(hl);
        LinearLayout.LayoutParams hlp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        hlp.bottomMargin = dp(2);
        page.addView(hd, page.getChildCount() - 1, hlp); // 终端区标题（绿框上方）
        bootTermScroll = new android.widget.ScrollView(this);
        bootTermScroll.setVerticalScrollBarEnabled(true);
        bootTerm = new TextView(this);
        bootTerm.setTypeface(android.graphics.Typeface.MONOSPACE);
        bootTerm.setTextSize(10);
        bootTerm.setTextColor(Color.parseColor("#33FF66"));
        bootTerm.setBackgroundColor(Color.parseColor("#0A0F0A"));
        int p = dp(8);
        bootTerm.setPadding(p, p, p, p);
        // vc100：空态占位——绿框绝不裸空（李浩"空白段"观感的另一半来源）
        bootTerm.setText("（等待启动事件…）");
        bootTermScroll.addView(bootTerm);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(180));
        lp.topMargin = dp(8);
        page.addView(bootTermScroll, page.getChildCount() - 1, lp); // 绿框（标题下方、回主页按钮上方）
        refreshTerminal();
    }

    /** 日志区刷新：全量重绘（行数<百，代价可忽略）+失败行红色置顶复述+自动滚底。 */
    private void refreshTerminal() {
        // vc99：阶段进度清单同批刷新（复用本 ticker，零新线程）
        renderStageProgress();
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

    /** vc99/vc100：阶段进度清单渲染（李浩 12-17"拉起页要有阶段进度"）。
     *  vc100 改"渐进揭示"（治"闪现"）：先按日志判真相（连续 DONE 数），再让显示游标
     *  stageRevealCount 每 STAGE_DWELL_MS 只前进一格，未揭示的行保持 ⏳，正在揭示那行显 ▶。
     *  三态：✓完成（淡绿）/ ▶进行中（亮黄加粗）/ ⏳待办（灰）；真失败才对最深行标红（vc95 口径）。
     *  由 refreshTerminal() 现有 ticker 驱动（每 500ms），零新线程；拉起页不在位时零动作。
     *  "只看本轮"天然成立：resetSession("relaunch") 在链开头清空内存流，快照里没有旧轮行。 */
    private void renderStageProgress() {
        View top = ((android.view.ViewGroup) findViewById(android.R.id.content)).getChildAt(0);
        if (!(top instanceof android.view.ViewGroup)) return;
        View v = findByTag((android.view.ViewGroup) top, STAGE_PROGRESS_TAG);
        if (!(v instanceof TextView)) return;
        java.util.List<BootLogFeed.Line> lines = BootLogFeed.snapshotLines();
        // ---- 先按日志判"真相态"：done 命中即 DONE（不降级）；run 命中且前一步已完成即 RUN。
        int[] truth = new int[STAGE_DEFS.length]; // 0=pending 1=run 2=done
        int deepestRun = -1;
        for (int i = 0; i < STAGE_DEFS.length; i++) {
            StageDef d = STAGE_DEFS[i];
            boolean done = false, run = false;
            for (BootLogFeed.Line l : lines) {
                String t = l.text == null ? "" : l.text;
                if (!done && containsAny(t, d.doneKeys)) done = true;
                if (!run && containsAny(t, d.runKeys)) run = true;
            }
            if (done) { truth[i] = 2; deepestRun = i; }
            else if (run && (i == 0 || truth[i - 1] == 2)) { truth[i] = 1; deepestRun = i; }
        }
        // 真失败：本轮流出现"拉起失败"→最深已 RUN 行标失败（其余不动），并立即揭示到底。
        boolean failed = false;
        for (BootLogFeed.Line l : lines) {
            if (l.text != null && l.text.contains("拉起失败")) failed = true;
        }
        // 连续 DONE 前缀长度=真相完成进度
        int trueDone = 0;
        for (int k = 0; k < truth.length; k++) { if (truth[k] == 2) trueDone = k + 1; else break; }
        stageTrueDone = trueDone;
        // ---- 显示游标推进（节流）：每次 tick 最多前进一格，且不超过真相完成数（失败时直接追平）。
        long now = System.currentTimeMillis();
        if (failed) {
            stageRevealCount = STAGE_DEFS.length; // 失败：一次揭示到最深（失败行红），不拖节奏
            stageLastAdvanceMs = now;
        } else if (stageRevealCount < trueDone
                && (stageLastAdvanceMs == 0 || now - stageLastAdvanceMs >= STAGE_DWELL_MS)) {
            stageRevealCount = Math.min(stageRevealCount + 1, trueDone);
            stageLastAdvanceMs = now;
        }
        // ---- 逐行渲染：row < revealCount 显真相；row == revealCount（下一条待揭示）显"进行中"；其余 ⏳
        android.text.SpannableStringBuilder sb = new android.text.SpannableStringBuilder();
        int doneCnt = 0;
        for (int i = 0; i < STAGE_DEFS.length; i++) {
            if (i > 0) sb.append("\n");
            int disp; // 该行显示态 0/1/2/3
            if (failed && i == deepestRun && deepestRun >= 0) {
                disp = 3; // 失败行红
            } else if (i < stageRevealCount) {
                disp = truth[i]; // 已揭示：真态（done=2 / run=1）
            } else if (i == stageRevealCount && stageRevealCount < STAGE_DEFS.length) {
                // 下一条即将/正在揭示：显 ▶ 进行中（黄），让人看到"正在做这一步"
                disp = 1;
            } else {
                disp = 0; // 待办 ⏳
            }
            String head; int color;
            switch (disp) {
                case 2:  head = "✓ "; color = Color.parseColor("#7FE39B"); doneCnt++; break; // 完成=淡绿
                case 1:  head = "▶ "; color = Color.parseColor("#E8B84C"); break;            // 进行中=亮黄
                case 3:  head = "✗ "; color = Color.parseColor("#FF5C5C"); break;            // 真失败=红
                default: head = "⏳ "; color = Color.parseColor("#777777"); break;            // 待办=灰
            }
            String line = head + STAGE_DEFS[i].name;
            if (disp == 3) line += "（失败，详情见日志）";
            int from = sb.length();
            sb.append(line);
            sb.setSpan(new android.text.style.ForegroundColorSpan(color), from, sb.length(),
                    android.text.Spannable.SPAN_EXCLUSIVE_EXCLUSIVE);
            if (disp == 1) sb.setSpan(new android.text.style.StyleSpan(Typeface.BOLD),
                    from, sb.length(), android.text.Spannable.SPAN_EXCLUSIVE_EXCLUSIVE);
        }
        // 全完成（揭示追平全部真实 DONE）：尾部追加就绪标记（淡绿），与 ready 状态行呼应
        if (doneCnt == STAGE_DEFS.length) {
            sb.append("\n");
            int from = sb.length();
            sb.append("✓ 环境就绪，正在进入控制页…");
            sb.setSpan(new android.text.style.ForegroundColorSpan(Color.parseColor("#7FE39B")),
                    from, sb.length(), android.text.Spannable.SPAN_EXCLUSIVE_EXCLUSIVE);
        }
        ((TextView) v).setText(sb);
        // vc100：拉起链已结束（relaunchTickerOn=false）但揭示还没追平真相 → 续跑 ticker 到追平，
        //   让最后几步也能逐个可见地亮起来（不是"链结束即定格"）。纯 UI 重绘，不涉引擎。
        if (!relaunchTickerOn && !failed && stageRevealCount < stageTrueDone
                && bootTerm != null && !isFinishing()) {
            bootTerm.removeCallbacks(stageRevealTick);
            bootTerm.postDelayed(stageRevealTick, STAGE_DWELL_MS);
        }
    }

    /** vc100：链已结束但揭示未追平时，靠它续跑一次重绘（只调 refreshTerminal 推进游标）。 */
    private final Runnable stageRevealTick = new Runnable() {
        @Override public void run() {
            if (isFinishing()) return;
            refreshTerminal();
        }
    };

    /** vc99：text 是否含 keys 任一子串（空 keys=永不命中）。 */
    private static boolean containsAny(String text, String[] keys) {
        if (keys == null) return false;
        for (String k : keys) {
            if (k != null && !k.isEmpty() && text.contains(k)) return true;
        }
        return false;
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
        // 案I（vc92，李浩 14:17"可以把dshgo的内容去掉了"）：过渡路线 A 文案退役——
        // 案5 架构落地后主线=「下载 base 环境包（gitee）/ 从本地环境包导入 / 引擎自动
        // 安装」三条路。（生产壳 L1819-1829 同款文案移植；DSH-Go 直取代码链本壳无依赖，
        // 探测链 startBootstrap 保留不动）
        cap.setText("环境自举");
        cap.setTextColor(Color.WHITE);
        cap.setTextSize(20);
        cap.setTypeface(Typeface.DEFAULT_BOLD);
        page.addView(cap);

        TextView sub = new TextView(this);
        sub.setText("三条路：① 下载 base 环境包（gitee Release，推荐）；\n"
                + "② 从本地环境包导入（/sdcard/aiyayi/base/ 三件套）；\n"
                + "③ 引擎自动安装（环境就绪后 npm 拉 latest，无需手动）。");
        sub.setTextColor(Color.parseColor("#AAAAAA"));
        sub.setTextSize(13);
        sub.setPadding(0, dp(10), 0, dp(16));
        page.addView(sub);

        // vc104：自举页常驻电池豁免引导卡（生产壳 vc113 同款）——未豁免时显示（MIUI 三项：
        // 自启动/省电无限制/最近任务加锁），豁免成功后隐藏；卡上按钮手动再触发直达弹窗。
        // 纯显隐零阻塞，fresh 自动链照常跑；刷新走 refreshBattExemptCard()。
        battExemptCard = new LinearLayout(this);
        battExemptCard.setOrientation(LinearLayout.VERTICAL);
        battExemptCard.setPadding(dp(10), dp(8), dp(10), dp(8));
        battExemptCard.setBackgroundColor(Color.parseColor("#2A2A18"));
        TextView battCap = new TextView(this);
        battCap.setText("⚠ 防冻结设置（自举期间强烈建议）");
        battCap.setTextColor(Color.parseColor("#E8B84C"));
        battCap.setTextSize(13);
        battCap.setTypeface(Typeface.DEFAULT_BOLD);
        battExemptCard.addView(battCap);
        TextView battMsg = new TextView(this);
        battMsg.setText("自举链（下载/解包/npm 安装）长达十几分钟，后台被系统冻结会中断。"
                + "请完成：① 自启动授权；② 省电策略=无限制（点下方按钮直达授权）；"
                + "③ 最近任务下拉本应用卡片加锁。");
        battMsg.setTextColor(Color.parseColor("#CCCCCC"));
        battMsg.setTextSize(11);
        battExemptCard.addView(battMsg);
        battExemptBtn = new Button(this);
        battExemptBtn.setText("去授权（电池豁免）");
        battExemptBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { showBattExemptDialog(); }
        });
        battExemptCard.addView(battExemptBtn, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        battExemptCard.setVisibility(View.GONE); // 初始隐藏；runProbe 起点刷新显隐
        page.addView(battExemptCard, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        bootStatus = new TextView(this);
        bootStatus.setTextColor(Color.parseColor("#DDDDDD"));
        bootStatus.setTextSize(12);
        page.addView(bootStatus);

        bootBar = new android.widget.ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        bootBar.setMax(100);
        bootBar.setProgress(0);
        page.addView(bootBar, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        // 案J①（vc93，李浩 14:35）：下载钮置顶（三路顺序 下载/导入/刷新——生产壳
        // L1834-1844 同款；本壳下载动作=env-upgrade?source=gitee 深链交 APP 全链）。
        basePackDlBtn = new Button(this);
        basePackDlBtn.setText("① 下载 base 环境包（gitee Release）");
        basePackDlBtn.setEnabled(false);
        basePackDlBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { startBasePackDownload(); }
        });
        page.addView(basePackDlBtn, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        // vc74：本地环境包导入（生产壳 L1876-1883 同款）——从 /sdcard/aiyayi/base/
        // 找 rootfs-*.tar.xz + .manifest.json 对，走 bootstrapFromFile 原链。
        localPackBtn = new Button(this);
        localPackBtn.setText("从本地环境包导入…");
        localPackBtn.setEnabled(false);
        localPackBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { startLocalPackImport(); }
        });
        page.addView(localPackBtn, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        // vc77：base 目录无包时的引导行（生产壳 L1886-1893 同款：#E8B84C 12sp GONE）。
        basePackGuide = new TextView(this);
        basePackGuide.setTextColor(Color.parseColor("#E8B84C"));
        basePackGuide.setTextSize(12);
        basePackGuide.setPadding(0, dp(6), 0, 0);
        basePackGuide.setVisibility(View.GONE);
        page.addView(basePackGuide, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        // vc85 追加件：导入页「刷新」钮（生产壳 L1896-1903 同款）——重跑 base 扫描。
        basePackRefreshBtn = new Button(this);
        basePackRefreshBtn.setText("刷新（重新扫描导入目录）");
        basePackRefreshBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { refreshLocalPack(); }
        });
        page.addView(basePackRefreshBtn, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        bootHint = new TextView(this);
        bootHint.setTextColor(Color.parseColor("#777777"));
        bootHint.setTextSize(11);
        page.addView(bootHint);
        return page;
    }

    /** 探测自举环境并刷引导页状态（onCreate 后异步跑）。
     *  0.4.54 刀A（李浩 2026-12-15「去 dshgo 相关逻辑」授权）：原 vc54 DSH-Go 探测段整删
     *  （DshGoLocator.probe 线程 + ✗/△/✓ 三分支 bootStatus/bootHint UI）——探测结果不再进
     *  自举页 UI。base 包探测+fresh 自动链（probeLocalPackAsync，selftest-v0.4.48 A2）为
     *  唯一主线；生产壳同款探测链保留（案I 旁路化口径），本壳不动生产壳线。
     *  DshGoLocator 类保留：runEnvUpgradeFlow（env-upgrade 非 gitee 源）/startBootstrap
     *  （已无调用方）/EngineManager.engineAssetInfo（已无调用方）仍引用，另批清理。 */
    private void runProbe() {
        if (bootStatus == null) return; // 已进入面板态，不需要
        // vc104：自举页出现即刷新豁免引导卡显隐 + 未豁免自动弹一次（prefs 防骚扰）。
        //  自举页是 fresh 态最长链起点，豁免必须在链开跑前拿到；弹窗/卡片零阻塞自动链。
        refreshBattExemptCard();
        bootFireBattExemptionOnce();
        probeLocalPackAsync();          // base 探测+fresh 自动链（唯一主线；DSH-Go 探测段已按刀A 整删）
    }

    /** 「拉起环境」点击链：抽取校验 → 落位 → 拉起 → 进面板。全程后台线程，UI 只收进度。 */
    private void startBootstrap() {
        bootBtn.setEnabled(false);
        setBootHint("");
        setBootStatus("准备中…", false);
        postBoot("", 0); // vc85 追加件：新链起跑先清残留文案/进度，防上次链遗尾被误读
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
                            else if ("install".equals(phase)) line = "解包完成，换代落位中 · " + detail;      // vc85 追加件
                            else if ("verify2".equals(phase)) line = "换代验收（bin.js / 守卫标志）· " + detail; // vc85 追加件（新 cb 回调）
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
        postBoot("重试管理页判活（3093）…", 100);
        new Thread(new Runnable() { @Override public void run() {
            boolean up = false;
            for (int i = 0; i < 20; i++) {   // 重试轮 ≤30s
                if (panelProbe()) { up = true; break; }
                try { Thread.sleep(1500); } catch (InterruptedException ie) { return; }
            }
            final boolean fup = up;
            runOnUiThread(new Runnable() { @Override public void run() {
                // vc92：重试管理页判活成功进面板前也过引擎 HTTP 硬闸——3092 冻死时
                // 面板 3093 活着也没用，跳过去是死环境，停在插页让用户修复。
                // vc98：收口到统一就绪闸（3092+3093 双活才进，未就绪停拉起页）。
                if (fup) {
                    jumpToControlIfReady(Boolean.TRUE);
                } else {
                    showPanelFail(go, "重试仍失败：TCP 127.0.0.1:3093 不通（管理页 python 进程未存活，取证见 ⑥ 通道）");
                }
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

    /** vc42 ③：回落页顶部提示条（WebView 层上叠一条，不打断使用）。
     *  vc15 钉④：带生命周期——单实例（新横幅顶旧的，不叠加）+恢复即收/8s 自收/点一下手动收。 */
    private void showEngineBanner(String msg) {
        try {
            android.view.ViewGroup content = findViewById(android.R.id.content);
            dismissEngineBanner();   // 单实例：新横幅顶掉旧横幅
            android.widget.TextView banner = new android.widget.TextView(this);
            banner.setText(msg + "（点此关闭）");
            banner.setTextColor(Color.WHITE);
            banner.setBackgroundColor(Color.parseColor("#B34C8DFF"));
            banner.setTextSize(12);
            banner.setPadding(dp(12), dp(6), dp(12), dp(6));
            banner.setOnClickListener(new View.OnClickListener() { @Override public void onClick(View v) {
                dismissEngineBanner();   // 手动关
            } });
            android.widget.FrameLayout.LayoutParams lp = new android.widget.FrameLayout.LayoutParams(
                    android.view.ViewGroup.LayoutParams.MATCH_PARENT,
                    android.view.ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP);
            content.addView(banner, lp);
            engineBanner = banner;
            engineBannerShownAt = System.currentTimeMillis();
            content.removeCallbacks(engineBannerTick);
            content.postDelayed(engineBannerTick, 1000);   // 恢复即收/8s 自收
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
        BootLogFeed.ok("引擎已就绪（3092），「进入 DSH」不受影响——管理页问题单独修，不挡用");
    }

    /** vc92 核心闸（vc96 收窄）：引擎 3092 HTTP 真活着才允许跳控制页；未活时只留 INFO 取证行
     *  （不甩红字/不催修复）——等待与重试统一走 waitEngineHttpGrace 宽限期。 */
    private static boolean engineHttpAlive() { return EngineManager.engineHttpAlive(); }

    /** vc92：所有"跳控制页"路径的统一收口。★跳转前置硬闸＝3092 引擎 HTTP 真活；
     *  HTTP 冻死时绝不跳，停在拉起页显示日志+修复按钮（李浩 12-16 实机反馈治本）。
     *  vc91 只探 3093 面板 HTTP——面板 proot 与引擎独立，3092 冻死但 3093 活时照样硬跳，
     *  这就是"修复后还是往控制页冲、没机会看日志"的根因。本闸补上引擎侧 HTTP 校验。
     *  engineHttpAlive 为 static，包内 EngineEnsure 也能直调（见其调用点）。 */
    static boolean canJumpToPanel() {
        boolean eng = EngineManager.engineHttpAlive();
        if (!eng) {
            // vc96：默认态不再甩「请点修复环境」红字——引擎启动窗口内 HTTP 未就绪是正常现象，
            // 真正的等待/重试交给 waitEngineHttpGrace；此处只留一条 INFO 取证行（无红字）。
            BootLogFeed.log("INFO", "[vc97] 引擎 3092 HTTP 暂未就绪（可能在启动窗口内）——重试探活中");
            try { EngineLog.append(AppCtx.get(), "[vc97] engine 3092 HTTP not alive yet (grace-retry pending)"); }
            catch (Throwable ignore) {}
        }
        return eng;
    }

    /** vc96（李浩 12-16）：开 APP 自动拉起自动进 DSH——宽限期等待+重试探活。
     *  引擎启动本来要 9-30s，硬闸立即判死会甩红字停在拉起页（每次开 APP 都误报）。
     *  本方法在 {@code graceMs} 内每 2.5s 重试 engineHttpAlive()，任一次活了立即返回 true
     *  放行进 DSH；全程只写 INFO 进度行、不写 FAIL 红字、不甩「请点修复」。
     *  ★只探活等待：绝不调用任何 stop/kill/restart 引擎动作（本轮红线）。
     *  ★vc136（2026-12-27 判死病修）：宽限计时改为从「本方法被调时刻」起算，不再继承
     *  拉起锚点已流逝的时长——冷启动 16.2s > 15s 宽限时，进门即宽限耗尽、循环体 0 次
     *  执行，退化成单发探针，赶上引擎预热窗就把活引擎判死（vc98 批实锤：boot-log
     *  FAIL 停拉起页且无自动重试）。「全程只等一轮」的防重置语义由 jumpToControlIfReady
     *  总闸的局部 t0 计时继续承担，本复查窗只管本次复查自身的等待。 */
    static boolean waitEngineHttpGrace(final long graceMs) {
        if (EngineManager.engineHttpAlive()) return true;   // 秒活直接过（不刷进度）
        final long t0 = System.currentTimeMillis();   // vc136：复查窗以「本次调用时刻」为锚
        int attempt = 0;
        while (graceElapsedMs(t0) < graceMs) {
            if (EngineManager.engineHttpAlive()) return true;
            attempt++;
            if (attempt == 1 || attempt % 4 == 0) {   // ≤每 10s 一条 INFO 进度，不刷屏
                final long sec = graceElapsedMs(t0) / 1000;
                BootLogFeed.log("INFO", "[vc136] 引擎启动中，等待 HTTP 就绪…（已等待 " + sec + "s / 宽限 "
                        + (graceMs / 1000) + "s）");
            }
            try { Thread.sleep(2500); } catch (InterruptedException e) { return EngineManager.engineHttpAlive(); }
        }
        return EngineManager.engineHttpAlive();   // 宽限期最后一探
    }

    /** vc97：本次拉起尝试的锚点时刻（EngineManager.start 前打点）。vc136 订正：不再作
     *  宽限计时基准（冷启动 16.2s > 15s 复查窗会把等待窗清零→单发探针→误判死），仅留
     *  打点取证；「全程只等一轮」的防重置语义由 jumpToControlIfReady 总闸的局部 t0
     *  计时承担（vc96 症状「已等待 40s → 重置 0s → 永不报 FAIL」属总闸层，由其自身
     *  计时天然免疫）。 */
    private static volatile long engineLaunchAnchorMs = 0;

    /** vc97：拉起尝试打点（start 之前调用）。 */
    static void markEngineLaunchStart() {
        engineLaunchAnchorMs = System.currentTimeMillis();
    }

    /** vc97：宽限期计时锚——vc136 订正：一律从调用时刻起算（旧「有拉起锚点就用锚点」
     *  口径在冷启动超窗时把复查等待清零，见 waitEngineHttpGrace vc136 注）。 */
    private static long graceElapsedMs(long callStartMs) {
        return System.currentTimeMillis() - callStartMs;
    }

    /** vc136（2026-12-27 判死病修）：判死前兜底连测——连测 RECHECK_FAILFLOW_ATTEMPTS 次
     *  （间隔 RECHECK_FAILFLOW_INTERVAL_MS），逐次写 boot-log 取证；任一次活=撤判死。
     *  只探活，绝不 stop/kill/restart 引擎。 */
    private static boolean engineRecheckBailout() {
        for (int i = 1; i <= RECHECK_FAILFLOW_ATTEMPTS; i++) {
            final boolean alive = EngineManager.engineHttpAlive();
            BootLogFeed.log(alive ? "OK" : "INFO", "[vc136] 判死前兜底连测 " + i + "/"
                    + RECHECK_FAILFLOW_ATTEMPTS + "：" + (alive ? "引擎 HTTP 活——撤判死" : "引擎 HTTP 无应答"));
            if (alive) return true;
            if (i < RECHECK_FAILFLOW_ATTEMPTS) {
                try { Thread.sleep(RECHECK_FAILFLOW_INTERVAL_MS); }
                catch (InterruptedException e) { return EngineManager.engineHttpAlive(); }
            }
        }
        return false;
    }

    /** vc98（李浩 12-17）：原 vc97 的拉起链"等待+判活后进控制页"统一收口到就绪闸。
     *  历史实现内部已有 3092 引擎 HTTP 硬闸+3093 判活，但入口分散、放行口径不统一
     *  （onCreate 尾无条件预载、3092 token 页回窜等病根）。现所有"拉起完成"出口一律
     *  委托 jumpToControlIfReady：双口 HTTP 真活才进 3093，未就绪持续停拉起页轮询，
     *  好了才自动开。绝不 stop/kill/restart。 */
    void switchToPanelAfterBoot(final Button go) { // 案5：EngineEnsure 同包调
        postBoot("引擎就绪 ✓ 控制页判活中…", 100);
        jumpToControlIfReady(Boolean.TRUE);
    }

    /** vc92：HTTP 未活时停在拉起页——确保插页在位、日志区可见、修复按钮可用，
     *  不触发任何自动跳转。若当前不在插页态（如从深链路径进入），补建插页。 */
    private void stayOnBootPage(Button go, String reason) {
        relaunchTickerOn = false;   // 取消任何倒计时自动跳（autoTapRelaunch 等的后续心跳）
        BootLogFeed.fail("[vc98] 停在拉起页：" + reason);
        View top = ((android.view.ViewGroup) findViewById(android.R.id.content)).getChildAt(0);
        boolean bootPageUp = top instanceof LinearLayout
                && findByTag((android.view.ViewGroup) top, AUTO_TAP_TAG) != null;
        if (!bootPageUp) {
            showEngineDown();       // 补建拉起页（内含日志区+修复按钮）
        } else {
            // 已在拉起页：确保日志区已建、刷新一次、显示原因
            LinearLayout pg = (LinearLayout) ((android.view.ViewGroup)
                    findViewById(android.R.id.content)).getChildAt(0);
            buildTerminalIntoPage(pg);
            refreshTerminal();
        }
        setReadyStatus("✗ 控制页在 " + (CONTROL_READY_GRACE_MS / 1000) + "s 宽限内未就绪（停拉起页，不跳）", "#FF5C5C");
        toast("引擎 HTTP 未就绪，已停在拉起页（不跳控制页）");
    }

    // ==================== vc98：控制页就绪闸（李浩 12-17「好了才自动开」） ====================
    // 改前病根：开 APP 会「一到点/刚拉起完成」就 loadUrl 控制页（onCreate 尾无条件预载 panelUrl、
    // vc97 在 3093 判活 12s 全败时回窜 3092 token 页），没等控制页真就绪就窜。
    // vc98 统一收口到本闸：放行硬条件=引擎 3092 HTTP 活 && 面板 3093 HTTP 活（engineHttpAlive
    // + panelProbe，均 HTTP 真应答非 TCP 假活）；双活前持续停拉起页每 2s 重轮询，就绪了才
    // enterPanel("http://127.0.0.1:3093/")。超 CONTROL_READY_GRACE_MS 仍不活=停错误页。
    // 全程只探活等待，绝不 stop/kill/restart 引擎。单飞标记 controlPollInFlight 防多头并发进。

    /** vc98：控制页真就绪判据（3092 引擎 HTTP 活 && 3093 面板 HTTP 活）。 */
    private static boolean controlReady() {
        return EngineManager.engineHttpAlive() && panelProbe();
    }

    /** vc98：拉起页「环境/控制页就绪状态」行文案（按 tag 命中当前页面，重建后也能刷到）。 */
    private void setReadyStatus(final String text, final String colorHex) {
        runOnUiThread(new Runnable() { @Override public void run() {
            View top = ((android.view.ViewGroup) findViewById(android.R.id.content)).getChildAt(0);
            if (!(top instanceof android.view.ViewGroup)) return;
            View v = findByTag((android.view.ViewGroup) top, READY_STATUS_TAG);
            if (v instanceof TextView) {
                try { ((TextView) v).setTextColor(Color.parseColor(colorHex)); } catch (Throwable ignore) {}
                ((TextView) v).setText(text);
            }
        } });
    }

    /** vc98：统一控制页进入闸——严格"好了才自动开"。
     *  放行硬条件=控制页真就绪：引擎 3092 HTTP 活 && 面板 3093 HTTP 活（HTTP 真应答，
     *  非 TCP 假活）。双活前持续停拉起页轮询（每 2s 重探，刷新"启动中…（已等待 Ns）"状态行），
     *  就绪了才自动 enterPanel("http://127.0.0.1:3093/")；超 CONTROL_READY_GRACE_MS 仍不活=停错误页。
     *  所有"自动进控制页"出口（onCreate 尾/孤儿接管/拉起链/深链幂等/重试/先回主面板）一律调本方法。
     *  单飞标记 controlPollInFlight 保证不丢头——已在轮询则本调用只补建拉起页，由同一闸门收口进页。
     *  只探活等待：绝不 stop/kill/restart 引擎。 */
    void jumpToControlIfReady(final Boolean ensureBootPage) {
        if (isFinishing()) return;
        if (controlReady()) {
            if (isFinishing()) return;
            enterPanelDelayedForReveal(); // vc100：全绿后留 1.2s 可见停留再进（纯展示，不碰闸）
            return;
        }
        // 未就绪：无论哪个出口来的，都保证拉起页在位（状态行可见），再由闸门统一等。
        ensureBootPage();
        if (controlPollInFlight) return;   // 闸门已在轮询：不重复起，同闸门收口
        controlPollInFlight = true;
        setReadyStatus("⏳ 正在启动环境，等控制页就绪…", "#AAAAAA");
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    long t0 = System.currentTimeMillis();
                    int attempt = 0;
                    while (!isFinishing()) {
                        if (controlReady()) {
                            // 就绪：补一次短 token 等待（沿用 vc97 口径，不挡——等待上限 5s）
                            String tok = EngineManager.token();
                            for (int i = 0; i < 10 && (tok == null || tok.isEmpty()); i++) {
                                try { Thread.sleep(500); } catch (InterruptedException e) { break; }
                                if (isFinishing()) return;
                                tok = EngineManager.token();
                            }
                            if (isFinishing()) return;
                            // vc136：宽限复查未活时，判死前兜底连测（≥3 次、逐次写 boot-log），全死才判死
                            final boolean ok = waitEngineHttpGrace(ENGINE_MID_GRACE_MS) || engineRecheckBailout();
                            if (!ok) {
                                runOnUiThread(new Runnable() { @Override public void run() {
                                    stayOnBootPage(null, "引擎 HTTP 复查宽限耗尽且兜底连测 3 次均无应答——停在拉起页，不跳控制页");
                                } });
                                return;
                            }
                            runOnUiThread(new Runnable() { @Override public void run() {
                                if (!isFinishing()) enterPanelDelayedForReveal();
                            } });
                            return;
                        }
                        long el = System.currentTimeMillis() - t0;
                        attempt++;
                        final long sec = el / 1000;
                        setReadyStatus("⏳ 启动中…等控制页就绪（已等待 " + sec + "s）", "#AAAAAA");
                        if (attempt == 1 || attempt % 5 == 0) {
                            BootLogFeed.log("INFO", "[vc98] 控制页未就绪（引擎3092="
                                    + (EngineManager.engineHttpAlive() ? "活" : "死")
                                    + " 面板3093=" + (panelProbe() ? "活" : "死") + "），继续等待…（" + sec + "s）");
                        }
                        if (el >= CONTROL_READY_GRACE_MS) {
                            runOnUiThread(new Runnable() { @Override public void run() {
                                stayOnBootPage(null, "引擎/面板 HTTP 在 " + (CONTROL_READY_GRACE_MS / 1000)
                                        + "s 宽限内未双双就绪（不跳控制页；本轮不自动重启引擎）");
                            } });
                            return;
                        }
                        try { Thread.sleep(2000); } catch (InterruptedException e) { return; }
                        if (isFinishing()) return;
                    }
                } finally {
                    controlPollInFlight = false;
                }
            }
        }, "aiyayi-control-ready-gate").start();
    }

    /** vc100（李浩 12-17）：5 步全绿 → 进控制页之间留 1.2s 可见停留——让李浩看清
     *  "全绿了/✓ 环境就绪，正在进入控制页…"这个终态，不再一绿就闪进。
     *  ★纯展示停留：只 Handler.postDelayed 延后进页，不动双活闸判据、不阻塞、不新增长轮询、
     *  绝不 stop/kill/restart 引擎。短路由/环境本就活着（未跑全量链）时直接进、不加等待。
     *  全绿揭示未追平时先等揭示追平再留停留，避免"没看清就进"。 */
    private void enterPanelDelayedForReveal() {
        if (isFinishing()) return;
        if (!stageChainActive) { // 没跑全量链（短路由/已就绪）：保持原行为，直接进
            enterPanel("http://127.0.0.1:3093/", true);
            return;
        }
        // 揭示追赶等待：全绿真相已到位但展示游标未追平时，最多再给 STAGE_DWELL_MS * 步数 的短窗
        long pending = (long) (STAGE_DEFS.length - stageRevealCount) * STAGE_DWELL_MS;
        final long delay = Math.max(1200L, Math.min(pending + 1200L, 3200L)); // 1.2s 起，最多 3.2s
        // 停留期间持续刷新清单（让最后一步也逐个可见地亮起），用一次性 runner 而非新 ticker
        final Runnable revealRunner = new Runnable() {
            int ticks = 0;
            final int maxTicks = (int) (delay / STAGE_DWELL_MS) + 1;
            @Override public void run() {
                if (isFinishing()) return;
                refreshTerminal(); // 推进揭示游标 + 重绘"正在进入控制页…"
                if (++ticks < maxTicks) {
                    stageUiHandler.postDelayed(this, STAGE_DWELL_MS);
                } else {
                    enterPanel("http://127.0.0.1:3093/", true);
                }
            }
        };
        stageUiHandler.postDelayed(revealRunner, STAGE_DWELL_MS);
    }

    /** vc98：确保拉起页在位（bootPage 已在位则只补建日志区；不在位则 showEngineDown 建页）。 */
    private void ensureBootPage() {
        runOnUiThread(new Runnable() { @Override public void run() {
            if (isFinishing()) return;
            View top = ((android.view.ViewGroup) findViewById(android.R.id.content)).getChildAt(0);
            boolean bootPageUp = top instanceof LinearLayout
                    && findByTag((android.view.ViewGroup) top, AUTO_TAP_TAG) != null;
            if (bootPageUp) {
                LinearLayout pg = (LinearLayout) top;
                buildTerminalIntoPage(pg);
                refreshTerminal();
            } else {
                showEngineDown();
            }
        } });
    }

    /** 按 tag 深度查找视图（vc92 拉起页形态判定用）。 */
    private static android.view.View findByTag(android.view.ViewGroup root, Object tag) {
        if (root == null) return null;
        for (int i = 0; i < root.getChildCount(); i++) {
            android.view.View c = root.getChildAt(i);
            if (tag.equals(c.getTag())) return c;
            if (c instanceof android.view.ViewGroup) {
                android.view.View r = findByTag((android.view.ViewGroup) c, tag);
                if (r != null) return r;
            }
        }
        return null;
    }

    /** 3093 自家面板可达性（vc91：TCP+HTTP 双探，短超时不卡死）。
     *  vc91 前=纯 TCP：面板 proot 冻死时 LISTEN 在但 HTTP 零应答，TCP 通=假活，
     *  修复按钮被假阳性骗成"直接跳控制页"。改=先 TCP connect 短超时，再 HTTP
     *  GET /api/status 期望 200；任一环节不通即判死，触发重拉链。 */
    private static boolean panelProbe() {
        try {
            java.net.Socket s = new java.net.Socket();
            s.connect(new java.net.InetSocketAddress("127.0.0.1", 3093), 1500);
            s.close();
        } catch (Exception e) { return false; }
        try {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                    new java.net.URL("http://127.0.0.1:3093/api/status").openConnection();
            c.setConnectTimeout(1500);
            c.setReadTimeout(2000);
            int code = c.getResponseCode();
            c.disconnect();
            return code == 200;
        } catch (Exception e) { return false; }
    }

    void showBootError(String err) { // 案5：EngineEnsure 同包调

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

    // ==================== 0.4.54 刀C：引擎安装阶段清单（bootStatus 区 4 行） ====================
    // 状态机：null=pending（灰 ·）→ RUN（亮黄 ▶ + 秒表）→ DONE（绿 ✓+注记）/SKIP（灰 ○+
    // 注记）/FAIL（红 ✗+真话）。静态数组+锁；envUpgrading 闸保证单链不并存。渲染全走
    // runOnUiThread。与刀B 关系：秒表心跳=清单当前行的重渲染；bootSecTicker 单行版供
    // 非清单链（env-upgrade 等），bootChecklistTicker 清单版兼 D 刀落盘字节 watch。
    private static final Object CHK_LOCK = new Object();
    private static final String[] CHK_LABELS = {"", "", "", ""};
    private static final String[] CHK_STATE = {null, null, null, null};
    private static final String[] CHK_NOTE = {"", "", "", ""};
    private static final String[] CHK_FAIL = {"", "", "", ""};
    private static final long[] CHK_T0 = {0L, 0L, 0L, 0L};
    // vc106（生产壳 vc116 同刀）：npm install 段实时滚动行缓冲 + 两段进度锚
    //  （落盘段基准 699MB，超按实际 100%）。
    //  vc129（2026-12-20，生产壳同刀）解析进度动态化：原分母写死 756 实测爆表
    //  （12-19 引擎 install debug log 实测 manifest 791 行/placeDep 738 行，去重 728 包）。
    //  动态口径（分子/分母都从 debug log 现算）：
    //  · 分母 = 已观察到的解析行去重包名数（silly fetch manifest + silly placeDep，
    //    NPM_SEEN_PKGS）——解析段实时增长，reify 出现即定型；
    //  · 分子 = 已完成元数据请求的去重包名数（http fetch GET 的 URL 抽名，NPM_DONE_PKGS；
    //    12-19 实测定型时 done=727 vs seen=728，语义成立）；
    //  · reify 未出现（分母仍在长）→ 双计数"已完成 N / 已发现 M 个依赖"（vc131，
    //    不显示百分比——0.4.95 实弹证实观察集解析段全程增长、分母不定型，
    //    百分比全程"分子追分母"观感跳动）；reify 出现（段末定型，分母=全树已死）
    //    → 真百分比 N/M；兜底 M<=N 或 M=0 → 退纯计数，绝不显示虚假百分比。
    private static final String[] CHK_NPM_TAIL = {"", "", "", "", ""};
    private static final long NPMDISK_BASE = 699L * 1024L * 1024L;
    private static final java.util.HashSet<String> NPM_SEEN_PKGS = new java.util.HashSet<>(); // 解析行观察集（分母源）
    private static final java.util.HashSet<String> NPM_DONE_PKGS = new java.util.HashSet<>(); // 已完成请求集（分子源）
    private static volatile int npmParseCount = 0;                      // 分子快照（render 免锁读）
    private static volatile int npmParseDenom = 0;                      // 分母快照（render 免锁读）
    private static volatile boolean npmReifySeen = false;               // reify 段已开始（分母定型标志，只升不降）
    // vc130（生产壳同刀）分母稳定检测：观察集连续 STABLE_SECONDS 无新增包名 → 视为
    //  分母定型。★vc131 订正：0.4.95 实弹证实解析段观察集持续增长、分母物理上不定型，
    //  解析段百分比已放弃、改双计数——此检测逻辑保留不删（内部状态无害，未来可用），
    //  不再作为进百分比的依据（render 百分比分支只认 reify 实锤）。
    //  npmParseStable 同轮内只升不降（防日志抖动回退）；新一轮 install（观察集收缩）
    //  才重置。lastNewPkgAt=观察集最近一次规模变化时刻，0=尚无。
    private static final long STABLE_SECONDS = 15000L;                  // 观察集无新增毫秒阈值（15s）
    private static volatile long npmLastNewPkgAt = 0L;                  // 最近一次新增包名时间戳（0=无）
    private static volatile boolean npmParseStable = false;             // 分母已定型（同轮只升不降）
    private static int npmLastSeenSize = 0;                             // 上一拍观察集规模（poller 持锁读写）
    private static volatile String npmCurPkg = "";
    private static volatile long npmDiskBytes = 0L;

    /** vc129（生产壳同刀）：从 npm debug log 解析行抽包名——`silly fetch manifest <pkg>@spec`
     *  与 `silly placeDep [node_modules/x] <pkg>@ver OK for:` 两族；取 '@' 前段（scoped
     *  包最后一个 '@' 之前）。抽不出=空串。 */
    private static String extractPkgFromParseLine(String line) {
        String tag;
        int i = line.indexOf("silly fetch manifest ");
        if (i >= 0) tag = "silly fetch manifest ";
        else if ((i = line.indexOf("silly placeDep ")) >= 0) tag = "silly placeDep ";
        else return "";
        String rest = line.substring(i + tag.length()).trim();
        if (tag.endsWith("placeDep ")) rest = rest.split(" OK for:")[0].trim(); // placeDep 甩掉尾缀
        String[] toks = rest.split("\\s+");
        String tok = toks.length > 0 ? toks[toks.length - 1] : ""; // placeDep 取末 token（包名）；manifest 单 token
        int at = tok.lastIndexOf('@');
        String pkg = (at > 0) ? tok.substring(0, at) : tok;
        return pkg.replaceAll("\\s", "");
    }

    /** vc133（生产壳同刀）：reify 段检测——reify 标志行出现即 true（段末定型判据）。
     *  vc129 曾认 reify:loadTrees 为定型标志，但真实安装日志实锤 loadTrees 恰是
     *  解析主段（12-19 大安装：125.8s/168s 总时长，观察集仍在疯涨），一出现就定型
     *  →分母继续涨→分子追分母。剔除之：定型只认 diffTrees 及其后段。 */
    private static boolean lineIsReify(String line) {
        return line.contains("reify:diffTrees") || line.contains("reifyMoves")
                || line.contains("reify:unpack") || (line.contains("reify") && !line.contains("reify:"));
    }

    private void bootChecklistReset(String[] labels) {
        synchronized (CHK_LOCK) {
            for (int i = 0; i < 4; i++) {
                CHK_LABELS[i] = labels[i];
                CHK_STATE[i] = null;
                CHK_NOTE[i] = "";
                CHK_FAIL[i] = "";
                CHK_T0[i] = 0L;
            }
        }
        bootChecklistRender();
    }

    private void bootChecklistMark(int idx, String state, String note) {
        synchronized (CHK_LOCK) {
            CHK_STATE[idx] = state;
            CHK_NOTE[idx] = note == null ? "" : note;
            CHK_T0[idx] = System.currentTimeMillis();
        }
        bootChecklistRender();
    }

    private void bootChecklistDone(int idx, String noteOrNull) {
        synchronized (CHK_LOCK) {
            CHK_STATE[idx] = "DONE";
            if (noteOrNull != null) CHK_NOTE[idx] = noteOrNull;
        }
        bootChecklistRender();
    }

    private void bootChecklistSkip(int idx, String note) {
        synchronized (CHK_LOCK) {
            CHK_STATE[idx] = "SKIP";
            CHK_NOTE[idx] = note == null ? "" : note;
        }
        bootChecklistRender();
    }

    private void bootChecklistFail(int idx, String text) {
        synchronized (CHK_LOCK) {
            CHK_STATE[idx] = "FAIL";
            CHK_FAIL[idx] = text == null ? "" : text;
        }
        bootChecklistRender();
    }

    /** 清单当前段（RUN）定格失败——失败路兜底（真话=失败原因进红字）。 */
    private void bootChecklistFailRunning(String text) {
        synchronized (CHK_LOCK) {
            for (int i = 0; i < 4; i++) {
                if ("RUN".equals(CHK_STATE[i])) {
                    CHK_STATE[i] = "FAIL";
                    CHK_FAIL[i] = text == null ? "" : text;
                }
            }
        }
        bootChecklistRender();
    }

    /** 刀D：段终态报最终体积（node_modules 落盘 MB）。 */
    private void bootChecklistFinalBytes(int idx, File dir) {
        long b = dirSizeQuiet(dir);
        synchronized (CHK_LOCK) {
            CHK_NOTE[idx] = "落盘 " + fmtMb(b);
        }
        bootChecklistRender();
    }

    /** 刀B/C：清单心跳——当前 RUN 行秒表重渲染；watchIdx>=0 时兼刷 D 刀落盘字节
     *  （npm 无下载百分比回调的土法近似）。flag[0]=false 即停（调用链 finally 收）。 */
    /** vc106：安装 npm 逐行钩子（生产壳 vc116 同款）——--loglevel http 每请求一行，
     *  抽包名喂滚动行缓冲（tail 5）+ 解析计数；URL token/查询串零进缓冲。 */
    private void installNpmLineHook() {
        EngineManager.setNpmLineHook(new EngineManager.NpmLineHook() {
            @Override public void onNpmLine(String line) {
                if (line == null) return;
                // 诊断定案（12-19）：镜像回退的 [caseG] echo 也要进界面——原过滤只认
                // "http fetch GET"，npm 解析段前 972 行（silly fetch manifest/http cache/
                // placeDep）全被过滤，滚动区空。放行 [caseG] 行原样喂进 CHK_NPM_TAIL
                // （不走 extractPkgFromUrl），让"镜像查无该版本，回退官方源"这一跳可见。
                if (line.startsWith("[caseG]")) {
                    synchronized (CHK_LOCK) {
                        for (int i = 0; i < CHK_NPM_TAIL.length - 1; i++) CHK_NPM_TAIL[i] = CHK_NPM_TAIL[i + 1];
                        CHK_NPM_TAIL[CHK_NPM_TAIL.length - 1] = line.trim();
                    }
                    bootChecklistRender();
                    return;
                }
                if (!line.contains("http fetch GET")) return;
                // vc129（生产壳同刀）：抽名收敛到 extractPkgFromUrl（URL 分支与原内联逻辑
                // 同口径，减重复）；去重并入完成集（分子）。分母（观察集）由 poller 的
                // manifest/placeDep 行提供；hook 见到的 fetch 行也并入分母，单独工作时仍可计数。
                String pkg = extractPkgFromUrl(line);
                if (pkg.isEmpty()) return;
                synchronized (NPM_SEEN_PKGS) {
                    // vc130（生产壳同刀）：hook 见到的 fetch 行也并入分母——新包名则刷新
                    // lastNewPkgAt（分母仍在动的证据；定型判定统一由 poller 出）。
                    if (NPM_SEEN_PKGS.add(pkg)) npmLastNewPkgAt = System.currentTimeMillis();
                    if (NPM_DONE_PKGS.add(pkg)) npmParseCount = NPM_DONE_PKGS.size(); // 新完成 +1
                    npmParseDenom = NPM_SEEN_PKGS.size();
                }
                npmCurPkg = pkg;
                synchronized (CHK_LOCK) {
                    for (int i = 0; i < CHK_NPM_TAIL.length - 1; i++) CHK_NPM_TAIL[i] = CHK_NPM_TAIL[i + 1];
                    CHK_NPM_TAIL[CHK_NPM_TAIL.length - 1] =
                            "解析 " + pkg; // vc123：去掉行尾计数后缀（与生产壳同刀）
                }
                bootChecklistRender();
            }
        });
    }

    /** vc118（生产壳同刀）：解析段进度改读 npm debug log——真机实证 --loglevel http 行
     *  全走 stderr/文件不进 stdout，stdout 钩子恒 0。取 _logs 最新 debug log 统计 http fetch
     *  行数+抽包名。两处 install 串行，最新 mtime 即当前那条。 */
    private static final File NPM_LOG_DIR = new File("/sdcard/aiyayi/npm-cache/_logs");
    private static void pollNpmParseLog() {
        try {
            if (!NPM_LOG_DIR.isDirectory()) return;
            File[] logs = NPM_LOG_DIR.listFiles((d, n) -> n.endsWith("-debug-0.log"));
            if (logs == null || logs.length == 0) return;
            File latest = null;
            for (File f : logs) {
                if (latest == null || f.lastModified() > latest.lastModified()) latest = f;
            }
            if (latest == null) return;
            // vc129（生产壳同刀）：一趟全量重建——manifest/placeDep 行→观察集（分母）、
            // http fetch GET 行→完成集（分子，URL 抽名复用 extractPkgFromUrl）；reify 行
            // 只记段标志。每拍 clear+addAll（以日志为单一事实源，幂等）。
            java.util.List<String> pkgs = new java.util.ArrayList<>();
            java.util.HashSet<String> seen = new java.util.HashSet<>();
            java.util.HashSet<String> done = new java.util.HashSet<>();
            boolean reify = false;
            try (java.io.BufferedReader br = new java.io.BufferedReader(new java.io.FileReader(latest))) {
                String line;
                while ((line = br.readLine()) != null) {
                    String pkg = extractPkgFromParseLine(line);
                    if (!pkg.isEmpty()) {
                        pkgs.add(pkg);
                        seen.add(pkg);
                        continue;
                    }
                    if (line.contains("http fetch GET")) {
                        String dp = extractPkgFromUrl(line);
                        if (!dp.isEmpty()) done.add(dp);
                        continue;
                    }
                    if (lineIsReify(line)) reify = true;
                }
            }
            // vc129（生产壳同刀）：滚动显示相邻去重（同包 manifest+placeDep/fetch 连发
            // 只显示一条，验收=滚动区不再成对重复）；计数/分母走去重集合。
            String lastShown = null;
            java.util.List<String> shown = new java.util.ArrayList<>();
            for (String p : pkgs) {
                if (!p.equals(lastShown)) { shown.add(p); lastShown = p; }
            }
            synchronized (NPM_SEEN_PKGS) {
                NPM_SEEN_PKGS.clear(); NPM_SEEN_PKGS.addAll(seen);
                NPM_DONE_PKGS.clear(); NPM_DONE_PKGS.addAll(done);
                npmParseDenom = NPM_SEEN_PKGS.size();
                npmParseCount = NPM_DONE_PKGS.size();
                if (reify) npmReifySeen = true;        // reify 出现=解析段定型（标志只升不降）
                // vc130（生产壳同刀）分母稳定检测：观察集非空时，比上一拍新增包名 →
                // 刷新 lastNewPkgAt；此后每拍若无新增且静止满 STABLE_SECONDS → 分母
                // 定型（npmParseStable 同轮只升不降，防日志抖动回退）。与 reify 兜底
                // 取先到；首拍/观察集空/日志不可读 → 不定型，保持纯计数兜底，永不虚报。
                // 观察集收缩=新一轮 install 开跑（log 换新文件）→ 重置定时与定型态。
                if (!seen.isEmpty()) {
                    long nowMs = System.currentTimeMillis();
                    if (seen.size() > npmLastSeenSize) {
                        npmLastNewPkgAt = nowMs;               // 新增包名=分母仍在长
                    } else if (seen.size() < npmLastSeenSize && npmLastNewPkgAt > 0L) {
                        npmLastNewPkgAt = nowMs;               // 新一轮：重置
                        npmParseStable = false;
                    }
                    if (npmLastNewPkgAt > 0L && nowMs - npmLastNewPkgAt >= STABLE_SECONDS) {
                        npmParseStable = true;
                    }
                }
                npmLastSeenSize = seen.size();
            }
            npmCurPkg = shown.isEmpty() ? "" : shown.get(shown.size() - 1);
            synchronized (CHK_LOCK) {
                for (int i = 0; i < CHK_NPM_TAIL.length; i++) {
                    int src = shown.size() - 1 - i;
                    CHK_NPM_TAIL[i] = (src >= 0 ? "解析 " + shown.get(src) : ""); // vc123：去掉计数后缀
                }
            }
        } catch (Throwable ignore) {
        }
    }

    private static String extractPkgFromUrl(String line) {
        // 诊断定案（12-19）B 方案：npm 解析段主体是 `silly fetch manifest <pkg>@<ver>`，
        // 没有 URL；从 "silly fetch manifest " 之后截到 '@' 之前即为包名（scoped 包
        // 形如 @scope/name@ver——取最后一个 '@' 之前）。只放这一种，placeDep 格式不规整不碰。
        int fm = line.indexOf("silly fetch manifest ");
        if (fm >= 0) {
            String rest = line.substring(fm + "silly fetch manifest ".length()).trim();
            int at = rest.lastIndexOf('@');
            String pkg = (at > 0) ? rest.substring(0, at) : rest.split("\\s")[0];
            return pkg.replaceAll("\\s", "");
        }
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("https?://[^\\s]+").matcher(line);
        if (!m.find()) return "";
        try {
            java.net.URI u = new java.net.URI(m.group(0));
            String path = u.getPath();
            if (path == null || !path.startsWith("/")) return "";
            path = path.substring(1);
            int dash = path.indexOf("/-/");
            if (dash > 0) return java.net.URLDecoder.decode(path.substring(0, dash), "UTF-8");
            int q = path.indexOf('?');
            return java.net.URLDecoder.decode((q > 0 ? path.substring(0, q) : path), "UTF-8");
        } catch (Throwable e) {
            return "";
        }
    }

    private void bootChecklistTicker(final long tickMs, final boolean[] flag,
                                     final int watchIdx, final File watchDir) {
        final long t0 = System.currentTimeMillis();
        new Thread(new Runnable() { @Override public void run() {
            while (!Thread.currentThread().isInterrupted() && flag[0]) {
                try { Thread.sleep(tickMs); } catch (InterruptedException ie) { return; }
                if (watchIdx == 0) pollNpmParseLog();
                if (watchIdx >= 0 && watchDir != null) {
                    // vc115 修：原 isDirectory() 门槛自锁——fresh 态 npm 落盘前 node_modules
                    // 目录不存在→整块跳过→"解析依赖中·已等 Xs"永远写不进（李浩 0.6.78 实测
                    // "倒计时正常但没看到解析进展"的根因）。移除门槛：目录不存在=bytes 0=
                    // 正是解析段，走"解析依赖中"；目录出现且有内容才切"落盘 X MB"。
                    synchronized (CHK_LOCK) {
                        if ("RUN".equals(CHK_STATE[watchIdx])) {
                            // vc105：npm 可视化（生产壳 vc114 同刀）——解析依赖段（落盘前）
                            // 显示"解析依赖中·已等 Xs"，首字节落盘切"落盘 X MB"。
                            long bytes = dirSizeQuiet(watchDir);
                            if (watchIdx == 0) npmDiskBytes = bytes;
                            if (bytes > 0) {
                                CHK_NOTE[watchIdx] = "落盘 " + fmtMb(bytes);
                            } else {
                                long sec = (System.currentTimeMillis() - t0) / 1000;
                                CHK_NOTE[watchIdx] = "解析依赖中·已等 " + sec + "s";
                            }
                        }
                    }
                }
                bootChecklistRender();
            }
        }}, "aiyayi-chk-tick").start();
    }

    /** 刀B：单行秒表心跳（非清单链用：env-upgrade/ensure 等）——prefix+Xs 每 tickMs 刷。 */
    Thread bootSecTicker(final String prefix, final long tickMs, final boolean[] flag,
                         final String name) {
        final long t0 = System.currentTimeMillis();
        final Thread hb = new Thread(new Runnable() { @Override public void run() {
            while (!Thread.currentThread().isInterrupted() && flag[0]) {
                try { Thread.sleep(tickMs); } catch (InterruptedException ie) { return; }
                final long sec = (System.currentTimeMillis() - t0) / 1000;
                runOnUiThread(new Runnable() { @Override public void run() {
                    if (bootStatus != null && flag[0]) {
                        bootStatus.setTextColor(Color.parseColor("#7FE39B"));
                        bootStatus.setText(prefix + sec + "s");
                    }
                }});
            }
        }}, name);
        hb.start();
        return hb;
    }

    /** 清单渲染：SpannableStringBuilder 逐行上色（✓ 绿/○ 灰/✗ 红/▶ 亮黄加粗/· pending 灰）。 */
    private void bootChecklistRender() {
        runOnUiThread(new Runnable() { @Override public void run() {
            if (bootStatus == null) return;
            android.text.SpannableStringBuilder sb = new android.text.SpannableStringBuilder();
            synchronized (CHK_LOCK) {
                for (int i = 0; i < 4; i++) {
                    if (i > 0) sb.append("\n");
                    String st = CHK_STATE[i];
                    String head;
                    int color;
                    if ("DONE".equals(st)) { head = "✓ "; color = Color.parseColor("#7FE39B"); }
                    else if ("SKIP".equals(st)) { head = "○ "; color = Color.parseColor("#777777"); }
                    else if ("FAIL".equals(st)) { head = "✗ "; color = Color.parseColor("#FF5C5C"); }
                    else if ("RUN".equals(st)) { head = "▶ "; color = Color.parseColor("#E8B84C"); }
                    else { head = "· "; color = Color.parseColor("#777777"); }
                    String tail;
                    if ("RUN".equals(st)) {
                        long sec = (System.currentTimeMillis() - CHK_T0[i]) / 1000;
                        if (i == 0) {
                            long diskBytes = npmDiskBytes;
                            if (diskBytes > 0) {
                                int pct = (int) Math.min(100, diskBytes * 100L / NPMDISK_BASE);
                                tail = " · 落盘 " + fmtMb(diskBytes) + " / " + fmtMb(NPMDISK_BASE)
                                        + "（" + pct + "%）";
                            } else if (npmParseCount > 0) {
                                // vc131（生产壳同刀）双计数诚实显示（0.4.95/vc130 实弹订正）：
                                //  解析段观察集持续增长、分母物理上不定型（npm idealTree 建完
                                //  才有总数），百分比全程"分子追分母"观感跳动——解析段放弃
                                //  百分比。· reify 未现 → "已完成 N / 已发现 M 个依赖"双真实
                                //  计数（N=完成集 http fetch GET 去重，M=观察集 manifest+
                                //  placeDep 去重），不显示百分比；· reify 已现 → 分母=全树
                                //  已死，保留真百分比 N/M。兜底 M<=N（含 M=0/日志不可读）
                                //  → 退纯计数，绝不虚报。
                                int n = npmParseCount, m = npmParseDenom;
                                // 百分比分支只认 reify 实锤（npmReifySeen=lineIsReify()
                                // 在 poller 的累计打点）；vc130 的 15s 稳定检测保留不删，
                                // 不再作为进百分比的依据。
                                if (npmReifySeen && m > n) {
                                    tail = " · 解析依赖中 " + n + " / " + m
                                            + "（" + (n * 100 / m) + "%，已等 " + sec + "s）";
                                } else {
                                    tail = " · 解析依赖中 · 已完成 " + n + " / 已发现 " + m
                                            + " 个依赖（已等 " + sec + "s）";
                                }
                            } else {
                                // 诊断定案（12-19）A 方案：npm 解析段前 972 行全是
                                // silly fetch manifest/http cache/placeDep（不产 http fetch GET），
                                // 只有秒表在跳、滚动区空。count==0 时明确写"正在解析依赖"。
                                tail = " · 正在解析依赖（已进行 " + sec + "s）";
                            }
                        } else {
                            tail = " · " + sec + "s"
                                    + (CHK_NOTE[i].isEmpty() ? "" : " · " + CHK_NOTE[i]);
                        }
                    } else if ("FAIL".equals(st)) {
                        tail = CHK_FAIL[i].isEmpty() ? "" : "（" + CHK_FAIL[i] + "）";
                    } else {
                        tail = (CHK_NOTE[i] == null || CHK_NOTE[i].isEmpty()) ? ""
                                : "（" + CHK_NOTE[i] + "）";
                    }
                    int from = sb.length();
                    sb.append(head + CHK_LABELS[i] + tail);
                    sb.setSpan(new android.text.style.ForegroundColorSpan(color), from, sb.length(),
                            android.text.Spannable.SPAN_EXCLUSIVE_EXCLUSIVE);
                    if ("RUN".equals(st)) {
                        sb.setSpan(new android.text.style.StyleSpan(android.graphics.Typeface.BOLD),
                                from, sb.length(), android.text.Spannable.SPAN_EXCLUSIVE_EXCLUSIVE);
                    }
                }
                synchronized (CHK_LOCK) {
                    // vc119（李浩 02:56）：解析日志滚动区仅解析段显示——落盘段开始（磁盘
                    // 有字节）后自动隐藏，不一直占屏。解析计数（N/~756）与落盘容量百分比
                    // 不受此影响，始终在行内。
                    boolean inParsePhase = npmDiskBytes == 0L; // 落盘尚未开始=解析段
                    boolean anyTail = false;
                    for (String ln : CHK_NPM_TAIL) { if (ln != null && !ln.isEmpty()) { anyTail = true; break; } }
                    // 诊断定案（12-19）A 方案：RUN 且 count==0（一行日志都还没解析出来）
                    // 也显示一行"正在获取依赖清单…"，滚动区不再是空白。
                    boolean parsePending = inParsePhase && "RUN".equals(CHK_STATE[0]) && npmParseCount == 0;
                    boolean hasTail = inParsePhase && (anyTail || parsePending);
                    if (hasTail) {
                        int fromT = sb.length();
                        sb.append("\n──── 解析日志（实时）────");
                        sb.setSpan(new android.text.style.ForegroundColorSpan(
                                Color.parseColor("#888888")), fromT, sb.length(),
                                android.text.Spannable.SPAN_EXCLUSIVE_EXCLUSIVE);
                        for (String ln : CHK_NPM_TAIL) {
                            if (ln == null || ln.isEmpty()) continue;
                            int f0 = sb.length();
                            sb.append("\n  ").append(ln);
                            sb.setSpan(new android.text.style.ForegroundColorSpan(
                                    Color.parseColor("#9FB4C7")), f0, sb.length(),
                                    android.text.Spannable.SPAN_EXCLUSIVE_EXCLUSIVE);
                        }
                        if (!anyTail && parsePending) {
                            // 滚动区无日志条目但解析仍在进行（npm 解析段日志未落地）——
                            // 显式一行"正在获取依赖清单…"，避免空滚动区只跳秒表。
                            int f0 = sb.length();
                            sb.append("\n  正在获取依赖清单…（已进行 "
                                    + ((System.currentTimeMillis() - CHK_T0[0]) / 1000) + "s）");
                            sb.setSpan(new android.text.style.ForegroundColorSpan(
                                    Color.parseColor("#9FB4C7")), f0, sb.length(),
                                    android.text.Spannable.SPAN_EXCLUSIVE_EXCLUSIVE);
                        }
                    }
                }
            }
            bootStatus.setText(sb);
        }});
    }

    /** 刀D：目录累计字节（安静版：异常按 0/跳过，权限残缺不抛）。 */
    private static long dirSizeQuiet(File dir) {
        long total = 0L;
        try {
            java.util.ArrayDeque<File> stack = new java.util.ArrayDeque<File>();
            stack.push(dir);
            while (!stack.isEmpty()) {
                File cur = stack.pop();
                File[] kids = cur.listFiles();
                if (kids == null) continue;
                for (File k : kids) {
                    if (k.isDirectory()) stack.push(k);
                    else total += k.length();
                }
            }
        } catch (Throwable ignore) {}
        return total;
    }

    /** 案5：EngineEnsure 进度入口（=postBoot 同义；与生产壳 uiBoot 同名对齐）。 */
    void uiBoot(final String s, final int pct) { postBoot(s, pct); }
    /** 案5：EngineEnsure 失败报丧入口（语义别名，同 showBootError）。 */
    void showBootErrorPublic(String err) { showBootError(err); }

    void postBoot(final String s, final int pct) { // 案5：EngineEnsure 同包调
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (bootStatus != null) {
                    bootStatus.setTextColor(Color.parseColor("#7FE39B")); // 案D：进度=淡绿
                    bootStatus.setText(s);
                }
                if (bootBar != null && pct > 0) bootBar.setProgress(pct);
            }
        });
    }

    /** vc85 追加件（导入进度显示链，与生产壳同款）：后台线程喂自举页 UI 的统一口——
     *  uiBoot 落点合并说明：原 private uiBoot（二批加）与本批别名 uiBoot 重复，
     *  保留 postBoot 直调版（本条注释即原实现占位），原方法体已并入上方 postBoot。 */

    // v0.5.0 自举引导页控件引用
    private TextView bootStatus, bootHint;
    private android.widget.ProgressBar bootBar;
    // 案L（vc93，生产壳同款）：bootBtn 退役删除（三路布局接管）——变量保留（showBootError/
    // runProbe 重试文案引用判空零动作；本壳 startBootstrap DSH-Go 直取链保留待后续裁决）。
    private Button bootBtn;
    // selftest-v0.4.48（A1+A4）：三路自举页新钮引用（生产壳 L1946-1948 同名同形）+
    // 案O 状态机字段（busyState/BUSY_LOCK 生产壳 L2184-2186 同款）。
    private Button localPackBtn;
    private Button basePackDlBtn;
    private Button basePackRefreshBtn;
    private TextView basePackGuide;
    private LinearLayout battExemptCard; // vc104：自举页常驻电池豁免引导卡（未豁免显示/豁免后隐藏）
    private Button battExemptBtn;        // vc104：引导卡上手动再触发直达弹窗钮
    private static final Object BUSY_LOCK = new Object();
    private volatile String busyState = "idle";

    // ==================== vc15 钉④：历史横幅生命周期 ====================
    // 原病灶（五钉之一）：showEngineBanner 无消失时机、同屏多次 addView 叠加，
    // 升级失败/拉起失败横幅一直挂在已恢复的页面上。本批修：单实例引用 + 三条
    // 消失时机——①引擎状态恢复即收（1s 轮询 panelProbe/EngineManager.isRunning，
    // 展示满 3s 后才允许恢复收口，保底可读）；②8s 超时自收；③点横幅手动收 +
    // 新横幅顶掉旧横幅（不再叠加）。
    private android.widget.TextView engineBanner;
    private long engineBannerShownAt = 0;
    private final Runnable engineBannerTick = new Runnable() { @Override public void run() {
        android.view.ViewGroup content = findViewById(android.R.id.content);
        if (engineBanner == null || engineBanner.getParent() != content) return; // 已收：停轮
        long elapsed = System.currentTimeMillis() - engineBannerShownAt;
        boolean recovered = false;
        // 恢复信号=EngineManager 内存旗标（纯内存读，UI 线程零阻塞；不在这做 socket 探测）
        try { recovered = EngineManager.isRunning(); } catch (Throwable ignore) {}
        if ((elapsed >= 3000 && recovered) || elapsed >= 8000) { dismissEngineBanner(); return; }
        content.postDelayed(engineBannerTick, 1000);
    } };

    private void dismissEngineBanner() {
        try {
            android.view.ViewGroup content = findViewById(android.R.id.content);
            content.removeCallbacks(engineBannerTick);
            if (engineBanner != null && engineBanner.getParent() == content) {
                content.removeView(engineBanner);
            }
        } catch (Throwable ignore) { }
        engineBanner = null;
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

    /** v0.5.1：首启主动申请 legacy 存储权限（targetSdk 28 运行时权限）——
     *  诊断 §1.5：全新安装授权被清后 EngineLog 的 Download 落点永远失败且无提示。
     *  拒绝也不阻塞主功能（filesDir 主落点照写）。
     *  追加案C（vc88-r1，李浩 13:14 实测首启弹两次授权框）：42（onCreate 首启）
     *  与 8001（onResume 自检）此前各发各的——统一互斥标记，同一次首启只发一次。 */
    private volatile boolean storageAuthRequested = false;
    private android.app.AlertDialog manageDialog = null;          // 案C补刀：MANAGE 引导框单实例
    private volatile boolean manageAuthIntentFired = false;       // 案C补刀：跳设置 intent 会话级只发一次

    private void requestLegacyStorage() {
        try {
            if (Build.VERSION.SDK_INT >= 23) {
                if (storageAuthRequested) return; // 案C：已发过/在途，绝不二弹
                if (checkSelfPermission("android.permission.READ_EXTERNAL_STORAGE")
                        == android.content.pm.PackageManager.PERMISSION_GRANTED
                        && checkSelfPermission("android.permission.WRITE_EXTERNAL_STORAGE")
                        == android.content.pm.PackageManager.PERMISSION_GRANTED) return;
                storageAuthRequested = true;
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
     * 全局崩溃兜底：崩溃摘要写 /sdcard/Download/DSH-Go/aiyayi-selftest-crash.log（proot/用户可读），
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
                                + "/DSH-Go/aiyayi-selftest-crash.log"),
                        new java.io.File(getFilesDir(), "aiyayi-selftest-crash.log"),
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
        msg.setText("面板暂不可达：请回 APP 点「拉起环境」（管理页 3093 随环境拉起）后再打开");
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

    /** vc20：长按标签外开——取 aiyayi://open-external?u=<encoded> 的 URL，Chrome 优先打开；
     *  诊断用途：李浩在 Chrome 地址栏人肉核对端口/路径（iframe 里的页面到底来自谁）。 */
    /** vc26：外开诊断链闭环——剪贴板永远拿得到完整带 token URL（浏览器地址栏被前端洗掉
     *  是正常行为，见 vc25 取证）。PhoneBridgeServer.setPrimaryClip 同款写法。 */
    private void copyExternalUrl(String url) {
        try {
            android.content.ClipboardManager cm = (android.content.ClipboardManager)
                    getSystemService(CLIPBOARD_SERVICE);
            if (cm == null) { toast("剪贴板不可用"); return; }
            cm.setPrimaryClip(android.content.ClipData.newPlainText("aiyayi", url));
            toast("已复制完整 URL");
        } catch (Throwable t) {
            EngineLog.append(this, "[copy-url] 失败: " + t.getClass().getSimpleName());
            toast("复制失败");
        }
    }

    /** vc23 ①：外开 URL 断点取证（李浩实测：弹框 URL 带 token，Chrome 地址栏没带）。
     *  编码链已验保真（encodeURIComponent→Uri.getQueryParameter 无损），弹框与外开是同一
     *  变量；断点在 Chrome 侧——DSH 引擎前端登录消费 token 后把地址栏洗成干净路径，或旧
     *  token 撞 401 被洗。壳侧能做的：①EngineLog 留真凭（Toast 值=Intent 值同源可比对）；
     *  ②HTTP 预检 token 活性，401/403=token 已换代如实报，不把死链丢给 Chrome。 */
    /** vc23 ①：外开 URL 断点取证（李浩实测：弹框 URL 带 token，Chrome 地址栏没带）。
     *  vc27：u= 参数改 base64url 直传（PWA 侧 btoa+urlsafe 替换）——明文 URL 经
     *  WebView/Uri 双层解析存在变形嫌疑（李浩 17:51：Intent 直跳异常、复制粘贴正常），
     *  b64url 字符集零转义零歧义；兼容旧明文形态（含 :// 即视为明文渐进过渡）。 */
    private static String decodeExternalUrl(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        if (raw.contains("://")) return raw;   // 旧明文形态直通
        try {
            byte[] b = android.util.Base64.decode(
                    raw.replace('-', '+').replace('_', '/'),
                    android.util.Base64.URL_SAFE | android.util.Base64.NO_WRAP);
            String s = new String(b, "UTF-8");
            return s.contains("://") ? s : null;   // 解出的必须像 URL，否则视为坏参数
        } catch (Throwable t) {
            return null;
        }
    }

    private void handleOpenExternal(android.net.Uri u) {
        String target = decodeExternalUrl(u.getQueryParameter("u"));   // vc27：b64url 解码
        if (target == null || target.isEmpty()) { toast("外开失败：URL 为空或无法解析"); return; }
        final String url = target;
        EngineLog.append(this, "[open-external] Intent URL(与弹框同源): " + url);
        // token 活性预检（有 token 才检；无 token 的面板页直开）。
        // vc25 取证定案（李浩 17:23 误报疑案根修）：vc24 的 HttpURLConnection 自动跟随
        // 303 重定向——引擎对带 token GET 回 303+Set-Cookie(dsh-auth)，跟随请求不带
        // cookie（无 CookieManager）→ 跟随响应 401 → 被误判「token 已失效」。
        // 实测铁证：303 Location=./ + Set-Cookie dsh-auth → 手动带 cookie 跟随 = 200。
        // 修法=禁止自动跟随（setInstanceFollowRedirects(false)）只判首响应：
        // 2xx/3xx=token 活（303 是有效铁证）；401/403 才是真失效；超时=无法验证放行。
        if (url.contains("token=")) {
            final String furl = url;
            new Thread(new Runnable() { @Override public void run() {
                int code = -1;
                try {
                    java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                            new java.net.URL(furl).openConnection();
                    c.setConnectTimeout(3000);
                    c.setReadTimeout(5000);
                    c.setInstanceFollowRedirects(false);   // vc25：303 是 token 有效铁证，绝不跟随
                    code = c.getResponseCode();
                    c.disconnect();
                } catch (Throwable ignore) {}
                final int fcode = code;
                runOnUiThread(new Runnable() { @Override public void run() {
                    if (fcode == 401 || fcode == 403) {
                        toast("token 已失效：回壳内点一下该标签（拿新地址）再长按外开");
                    } else {
                        // 2xx/3xx（303=有效）/无法验证（超时抖动）都放行：诊断工具不替用户做主
                        toast(furl);   // 长 Toast 展示完整 URL（人眼可核，与 EngineLog 同值）
                        // vc28 ②（李浩 18:06 定案）：两步 Intent——Chrome 首请求若直开面板
                        // 首页 /，token 的 Set-Cookie 还没种上（303 登录流时序）；先静默开
                        // /?token=…（303→种 dsh-auth cookie），300ms 后再开 /（cookie 已在
                        // →200 直出）。用户视角只见最后一屏。无 token URL 直开不走两步。
                        String plain = furl.split("\\?", 2)[0];   // 去 query 的面板首页
                        if (fcode == 303 && plain.startsWith("http://127.0.0.1:3092")) {
                            openExternally(MainActivity.this, furl);   // 第一步：种 cookie
                            new Thread(new Runnable() { @Override public void run() {
                                try { Thread.sleep(300); } catch (InterruptedException ie) { return; }
                                runOnUiThread(new Runnable() { @Override public void run() {
                                    openExternally(MainActivity.this, plain);   // 第二步：cookie 已在
                                } });
                            } }, "aiyayi-open-ext-step2").start();
                        } else {
                            openExternally(MainActivity.this, furl);
                        }
                    }
                } });
            } }, "aiyayi-open-ext-check").start();
            return;
        }
        runOnUiThread(new Runnable() {
            @Override public void run() { toast(url); }
        });
        openExternally(this, url);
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

    /** vc35：系统权限弹窗结果接收——RECORD_AUDIO 允许后对挂起的 getUserMedia 请求
     *  重新 grant AUDIO_CAPTURE（onPermissionRequest 里 deny+requestPermissions 的
     *  闭环后半段）。其余资源/拒绝路径维持 deny 不放行。 */
    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        // vc85 追加件（与生产壳同款·李浩 12-14 06:20 实测）：存储权限授予回来的当场重扫——
        // 此前回调只处理麦克风(9001)，42/8001 的授予结果被丢弃。selftest 壳自举页走
        // DSH-Go 探测（runProbe），这里授权后重跑探测链（刷新按钮同款语义）。
        if (requestCode == 42 || requestCode == 8001) {
            boolean anyGranted = false;
            for (int i = 0; permissions != null && i < permissions.length; i++) {
                if (grantResults != null && grantResults.length > i
                        && grantResults[i] == android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    anyGranted = true;
                }
            }
            if (anyGranted && !RuntimeExtractor.isInstalled(getFilesDir())) {
                EngineLog.append(this, "[vc85] 存储权限授予（requestCode=" + requestCode
                        + "）——自动重跑 DSH-Go 探测");
                runProbe();
            }
            if (requestCode != 9001) return; // 存储线到此为止；麦克风线继续走原逻辑
        }
        if (requestCode != 9001) return;
        final android.webkit.PermissionRequest req = pendingMicRequest;
        pendingMicRequest = null;
        if (req == null) return;
        boolean micGranted = false;
        for (int i = 0; i < permissions.length; i++) {
            if (android.Manifest.permission.RECORD_AUDIO.equals(permissions[i])
                    && grantResults.length > i
                    && grantResults[i] == android.content.pm.PackageManager.PERMISSION_GRANTED) {
                micGranted = true;
            }
        }
        if (!micGranted) return; // 拒绝：维持 onPermissionRequest 的 deny，网页自行降级
        runOnUiThread(new Runnable() { @Override public void run() {
            try { req.grant(new String[]{android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE}); }
            catch (Throwable t) {
                EngineLog.append(MainActivity.this, "perm-grant fail: " + t.getClass().getSimpleName());
            }
        }});
    }

    @Override
    public void onBackPressed() {        if (mWebView != null && mWebView.canGoBack()) mWebView.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        // vc12x：撤探针心跳，防 handler 持有 Activity 泄漏 / 销毁后回调
        if (mAuthProbeRunnable != null) {
            mAuthProbeHandler.removeCallbacks(mAuthProbeRunnable);
            mAuthProbeRunnable = null;
        }
        if (mWebView != null) mWebView.destroy();
        super.onDestroy();
    }
}
