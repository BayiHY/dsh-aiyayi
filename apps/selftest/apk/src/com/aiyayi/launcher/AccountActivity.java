package com.aiyayi.launcher;

import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import java.util.Map;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * v0.4.2: 认证只留知乎 OAuth 绑定（v0.3.0 的邮箱口令登录口子已删）。登录区 =
 * 服务器地址输入 + OAuth 按钮（providers 探测到 zhihu 才亮）+ 无 zhihu 提示。
 * Panel style: dark #101623, square corners, compact spacing.
 * All network on plain threads + runOnUiThread.
 */
public class AccountActivity extends Activity {
    private static final int BG = Color.parseColor("#101623");
    private static final int CARD = Color.parseColor("#182031");
    private static final int FG = Color.parseColor("#E6EAF2");
    private static final int SUB = Color.parseColor("#8A93A6");
    private static final int ACCENT = Color.parseColor("#4C8DFF");
    private static final int GREEN = Color.parseColor("#3DDC84");
    private static final int RED = Color.parseColor("#FF5C5C");

    private LinearLayout authBox;
    private LinearLayout listBox;
    private TextView authError;
    private TextView noProviderHint;
    private TextView listTitle;
    private TextView bindStatus;
    private LinearLayout deviceContainer;
    private TextView listError;
    private Button logout;
    private Button oauthBtn;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window w = getWindow();
        if (w != null) {
            w.setStatusBarColor(BG);
            w.setNavigationBarColor(BG);
        }
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(BG);
        int pad = dp(16);
        root.setPadding(pad, pad, pad, pad);
        setContentView(root);

        // 返回控制台行（2026-12-07 反馈：绑定页缺回控制页入口）——放最顶、先于标题；
        // 手势返回（back 手势/系统返回键）本来就能回，这里给显式可见出口。语义同
        // MigrationActivity 的「返回」钮（finish() 回壳 WebView，栈里上一页就是面板）。
        Button backBtn = new Button(this);
        backBtn.setText("‹ 返回控制台");
        backBtn.setTextColor(SUB);
        backBtn.setBackground(square(Color.TRANSPARENT, dp(4)));
        backBtn.setTextSize(13);
        backBtn.setPadding(dp(8), dp(8), dp(8), dp(8));
        backBtn.setGravity(Gravity.START);
        backBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { finish(); }
        });
        root.addView(backBtn);

        TextView title = new TextView(this);
        title.setText("账号设备");
        title.setTextColor(FG);
        title.setTextSize(20);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setPadding(0, dp(4), 0, dp(12));
        root.addView(title);

        authBox = buildAuth();
        listBox = buildList();
        root.addView(authBox);
        root.addView(listBox);
        refreshState();
    }

    // ---------- state switching ----------

    @Override
    protected void onResume() {
        super.onResume();
        // 反馈①防御：授权回来若停在未绑定态但 token 已在（任何来源），onResume 补判切换视图
        // vc36 ②-取证：每次 onResume 落一行视图态，对账"绑定成功仍停授权页"现象
        if (TokenStore.has(this) && authBox.getVisibility() == View.VISIBLE) {
            OauthDebug.log(this, "onresume-refresh",
                    "has=true authBox=VISIBLE -> refreshState");
            refreshState();
        }
    }

    private void refreshState() {
        boolean has = TokenStore.has(this);
        authBox.setVisibility(has ? View.GONE : View.VISIBLE);
        listBox.setVisibility(has ? View.VISIBLE : View.GONE);
        if (has) { updateBindStatus(); loadDevices(); }
        else probeProviders(null);
    }

    /** 绑定状态行（反馈③）：token 存在即"已绑定"，挂服务器地址；一行展示，不展开新功能。 */
    private void updateBindStatus() {
        String server = ServerStore.get(this);
        bindStatus.setText("绑定状态：已绑定（知乎 OAuth · " + server + "）");
    }

    /** providers 探测：当前 server 支持的登录方式（v0.4.0 P1 规格 2）。 */
    private void probeProviders(String overrideUrl) {
        final String url = overrideUrl != null ? overrideUrl.trim() : ServerStore.get(this);
        new Thread(new Runnable() {
            @Override public void run() {
                java.util.List<Object> items = null;
                try { items = ApiClient.oauthProviders(AccountActivity.this); }
                catch (Exception e) {
                    OauthDebug.log(AccountActivity.this, "providers-err",
                            url + " " + e.getClass().getSimpleName());
                }
                boolean hasZhihu = false;
                if (items != null) {
                    for (Object o : items) {
                        if (o instanceof Map && "zhihu".equals(Json.str((Map<?, ?>) o, "id"))) {
                            hasZhihu = true; break;
                        }
                    }
                }
                final boolean f = hasZhihu;
                OauthDebug.log(AccountActivity.this, "providers", url + " zhihu=" + f);
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        // v0.4.2：无 zhihu 不再回退邮箱密码表单——只亮提示，登录路只有知乎授权一条
                        oauthBtn.setVisibility(f ? View.VISIBLE : View.GONE);
                        noProviderHint.setVisibility(f ? View.GONE : View.VISIBLE);
                    }
                });
            }
        }, "aiyayi-probe-providers").start();
    }

    // ---------- auth page ----------

    private LinearLayout buildAuth() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);

        final EditText server = new EditText(this);
        server.setHint("服务器地址（默认官方 dsh.r2049.cn，可改自建）");
        styleInput(server);
        server.setText(ServerStore.get(this));
        server.setMaxLines(1);
        server.setOnFocusChangeListener(new View.OnFocusChangeListener() {
            @Override public void onFocusChange(View v, boolean hasFocus) {
                if (!hasFocus) {
                    String old = ServerStore.get(AccountActivity.this);
                    ServerStore.set(AccountActivity.this, server.getText().toString());
                    if (!old.equals(ServerStore.get(AccountActivity.this))) {
                        // 换 server 已清 token：回到未绑定态并刷新可用登录方式
                        refreshState();
                        probeProviders(server.getText().toString());
                    }
                }
            }
        });

        oauthBtn = new Button(this);
        Button oauth = oauthBtn;
        oauth.setVisibility(View.GONE); // providers 探测到 zhihu 才显示
        oauth.setText("知乎授权登录");
        oauth.setTextColor(FG);
        oauth.setBackground(square(CARD, dp(4)));
        oauth.setPadding(0, dp(12), 0, dp(12));
        oauth.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { startZhihuOauth(); }
        });

        noProviderHint = new TextView(this);
        noProviderHint.setText("此服务器未开放知乎登录，无法绑定（未开放 OAuth 时不再提供密码登录）");
        noProviderHint.setTextColor(SUB);
        noProviderHint.setTextSize(13);
        noProviderHint.setPadding(0, dp(8), 0, 0);
        noProviderHint.setVisibility(View.GONE);

        authError = new TextView(this);
        authError.setTextColor(RED);
        authError.setTextSize(13);
        authError.setPadding(0, dp(8), 0, 0);
        authError.setVisibility(View.GONE);

        TextView hint = new TextView(this);
        hint.setText("通过知乎授权绑定 dsh.r2049.cn 账号（完成后自动返回）");
        hint.setTextColor(SUB);
        hint.setTextSize(12);
        hint.setPadding(0, dp(10), 0, 0);

        box.addView(server);
        box.addView(spacer(14));
        box.addView(oauth);
        box.addView(noProviderHint);
        box.addView(authError);
        box.addView(hint);
        return box;
    }

    private void styleInput(EditText e) {
        e.setTextColor(FG);
        e.setHintTextColor(SUB);
        e.setBackground(square(CARD, dp(4)));
        e.setPadding(dp(12), dp(12), dp(12), dp(12));
        e.setTextSize(14);
        e.setMaxLines(1);
    }

    // ---------- 知乎 OAuth（轮询版，协议考古 2026-11-28）----------

    private String oauthQrId;
    private volatile boolean oauthPollRun = false; // v0.3.3：轮询可中断，防 completed 后旧轮询残留

    private void startZhihuOauth() {
        showAuthError(null);
        new Thread(new Runnable() {
            @Override public void run() {
                // vc33 浏览器流：providers.startUrl 整页跳转（服务端 callback 302 回
                // ?token=，URL 收割）；拿不到 startUrl 兜底 qr/start 授权流。
                final Map<String, Object> start = new java.util.LinkedHashMap<>();
                String startUrl = ApiClient.oauthStartUrl(AccountActivity.this);
                if (startUrl != null) {
                    start.put("ok", true);
                    start.put("scanUrl", startUrl);
                    OauthDebug.log(AccountActivity.this, "oauth-mode", "browser-flow startUrl");
                } else {
                    Map<String, Object> qr = ApiClient.oauthQrStart(AccountActivity.this,
                            qrPathForZhihu());
                    start.putAll(qr);
                    OauthDebug.log(AccountActivity.this, "oauth-mode", "qr-flow fallback");
                }
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (!Boolean.TRUE.equals(start.get("ok"))) {
                            showAuthError("授权启动失败: " + start.get("error"));
                            return;
                        }
                        oauthQrId = (String) start.get("qrId"); // 浏览器流无 qrId，null 合法
                        android.content.Intent i = new android.content.Intent(
                                AccountActivity.this, OAuthWebActivity.class);
                        i.putExtra(OAuthWebActivity.EXTRA_URL, (String) start.get("scanUrl"));
                        startActivityForResult(i, 9001);
                    }
                });
            }
        }, "aiyayi-oauth-start").start();
    }

    /** providers 里 zhihu 的 qrStartUrl（qr 兜底流用）；null 走 ApiClient 缺省路径。 */
    private String qrPathForZhihu() {
        try {
            java.util.List<Object> items = ApiClient.oauthProviders(this);
            if (items != null) {
                for (Object o : items) {
                    if (!(o instanceof Map)) continue;
                    Map<?, ?> it = (Map<?, ?>) o;
                    if ("zhihu".equals(Json.str(it, "id"))) return Json.str(it, "qrStartUrl");
                }
            }
        } catch (Exception ignore) {}
        return null;
    }

    /** 授权页回来后轮询 qr/status：2.5s 间隔、最多 120s；expired 自动重启 qr 流程（v0.3.2）。 */
    @Override
    protected void onActivityResult(int requestCode, int resultCode, android.content.Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != 9001) return;
        OauthDebug.log(this, "webback", "resultCode=" + resultCode);
        if (resultCode != RESULT_OK) {
            showAuthError("授权未完成（返回或超时）");
            return;
        }
        // v0.4.1 主通路：OAuthWebActivity 从官方页收割 token（qr/status 已证
        // 不可用——fresh qrId 也回 expired，网页版也不消费该端点）。
        // vc33：tokenJson 兼容三键——"account"（现行官方 URL 交接的 accountToken）+
        // "a"/"r"（localStorage 遗留键）。URL 通道回传 {"a":null,"r":null,"account":"…"}。
        String tokenJson = data == null ? null : data.getStringExtra("tokenJson");
        String oauthError = data == null ? null : data.getStringExtra("oauthError");
        if (tokenJson != null && (tokenJson.contains("\"a\":\"")
                || tokenJson.contains("\"account\":\""))) {
            try {
                Object o = Json.parse(tokenJson);
                Map<?, ?> m = o instanceof Map ? (Map<?, ?>) o : new java.util.LinkedHashMap<>();
                String access = Json.str(m, "account");
                if (access == null || access.isEmpty()) access = Json.str(m, "a");
                String refresh = Json.str(m, "r");
                if (access != null && !access.isEmpty()) {
                    // vc33：URL 交接的 accountToken 与 localStorage 遗留 a/r 键分别标记，
                    // 设备列表按 kind 选端点。vc37：save 返回值对账（曾静默失败致
                    // state-refresh has=false——Keystore 链异常被吞）。
                    boolean fromUrl = Json.str(m, "account") != null;
                    boolean saved = TokenStore.save(this, access, refresh == null ? "" : refresh,
                            fromUrl ? "account" : "device");
                    OauthDebug.log(this, "login", "harvested"
                            + (fromUrl ? " from callback URL" : " from localStorage")
                            + " saved=" + saved);
                    syncRemoteHostToPanel(access); // vc44 ⑧：面板展示闭环（remote_hosts sync）
                    // vc36 ①：成功可见反馈——授权页回来零反馈的体感问题（视图切换太安静）
                    android.widget.Toast.makeText(this,
                            "已绑定，进入我的设备", android.widget.Toast.LENGTH_SHORT).show();
                    refreshState();
                    // vc36 ②-取证：视图切换链对账——has 应为 true；若 UI 仍停在授权
                    // 按钮页，此行可判 refreshState 是否执行/TokenStore 是否已可读
                    OauthDebug.log(this, "state-refresh",
                            "has=" + TokenStore.has(this) + " kind=" + TokenStore.kind(this));
                    return;
                }
            } catch (Exception e) {
                OauthDebug.log(this, "harvest-parse-fail", tokenJson);
            }
        }
        // vc33：浏览器流显式错误（?error=oauth_failed 等）如实显示，不再走过期文案
        if (oauthError != null && !oauthError.isEmpty()) {
            showAuthError("授权被服务端拒绝（" + oauthError + "），请重试");
            return;
        }
        // v0.5.3 案2：授权页回传 RESULT_OK=已落到官方终态页——
        // 此时就算没拿到 token 也绝不判"二维码过期"（harvest 空是读取时机问题，不是码过期）。
        // vc33：浏览器流无 qrId 同样适用（走到这里必是 RESULT_OK——CANCELED 已在顶部
        // 早退），统一诚实文案，不再按 qrId 分叉。
        if (resultCode == RESULT_OK) {
            showAuthError("授权已完成，但令牌未获取到（请在 dsh.r2049.cn 网页端确认登录后重试；日志已记录）");
            return;
        }
        // 以下理论不可达（CANCELED 早退+RESULT_OK 上两分支全收）；qr/status 轮询
        // 端点 2026-11-29 已证对 APP 恒回 expired，保留只为不连带改签名。
        if (oauthQrId == null) {
            showAuthError("授权未完成，请重试");
            return;
        }
        pollOauth(oauthQrId, false);
    }

    private void pollOauth(final String qrId, final boolean allowRestart) {
        // v0.3.3: allowRestart 已废弃（自动重启=循环根因，已移除）；参数保留防连带改签名。
        if (oauthPollRun) return; // 已有轮询在跑：completed 后不再叠加
        oauthPollRun = true;
        new Thread(new Runnable() {
            @Override public void run() {
                long deadline = System.currentTimeMillis() + 120_000L;
                while (System.currentTimeMillis() < deadline && oauthPollRun) {
                    Map<String, Object> st = ApiClient.oauthQrStatus(qrId, AccountActivity.this);
                    String cls = (String) st.get("statusClass");
                    OauthDebug.log(AccountActivity.this, "poll", "cls=" + cls + " raw=" + st.get("raw"));
                    if ("completed".equals(cls)) {
                        String access = (String) st.get("accessToken");
                        String refresh = (String) st.get("refreshToken");
                        if (access != null) {
                            TokenStore.save(AccountActivity.this, access,
                                    refresh == null ? "" : refresh);
                            OauthDebug.log(AccountActivity.this, "login", "oauth token saved");
                            oauthPollRun = false; // v0.3.3：拿到 token 立即停轮询
                            runOnUiThread(new Runnable() {
                                @Override public void run() { refreshState(); }
                            });
                            return;
                        }
                        // completed 但没解析出 token：字段名不匹配，日志有原文，别再等
                        OauthDebug.log(AccountActivity.this, "parse-fail",
                                "completed 无 token 字段——按日志校准解析器");
                        final String msg = "授权成功但 token 字段未识别（日志已记录，待校准）";
                        runOnUiThread(new Runnable() {
                            @Override public void run() { showAuthError(msg); }
                        });
                        return;
                    }
                    if ("failed".equals(cls)) {
                        // v0.3.3 循环修复：expired 绝不自动拉起授权页（v0.3.2 的 auto-restart
                        // 就是"授权完→回登录页→又被跳回知乎页"循环的根因）——只提示手动重试。
                        if ("expired".equals(st.get("raw"))) {
                            OauthDebug.log(AccountActivity.this, "expired", "prompt manual retry only");
                            runOnUiThread(new Runnable() {
                                @Override public void run() {
                                    showAuthError("授权已过期，请点「知乎授权登录」重试");
                                }
                            });
                            return;
                        }
                        final String msg = "授权失败（" + st.get("raw") + "）";
                        runOnUiThread(new Runnable() {
                            @Override public void run() { showAuthError(msg); }
                        });
                        return;
                    }
                    try { Thread.sleep(2500); } catch (InterruptedException e) { return; }
                }
                runOnUiThread(new Runnable() {
                    @Override public void run() { showAuthError("授权轮询超时（120s）"); }
                });
            }
        }, "aiyayi-oauth-poll").start();
    }

    private void showAuthError(String msg) {
        if (msg == null) { authError.setVisibility(View.GONE); return; }
        authError.setText(msg);
        authError.setVisibility(View.VISIBLE);
    }

    // ---------- device list page ----------

    private LinearLayout buildList() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);

        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.HORIZONTAL);
        head.setGravity(Gravity.CENTER_VERTICAL);

        listTitle = new TextView(this);
        listTitle.setText("我的设备");
        listTitle.setTextColor(FG);
        listTitle.setTextSize(16);
        listTitle.setTypeface(Typeface.DEFAULT_BOLD);
        listTitle.setLayoutParams(new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        logout = new Button(this);
        logout.setText("退出登录");
        logout.setTextColor(SUB);
        logout.setBackground(square(Color.TRANSPARENT, dp(4)));
        logout.setTextSize(12);
        logout.setPadding(dp(8), 0, dp(8), 0);
        logout.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                TokenStore.clear(AccountActivity.this);
                refreshState();
            }
        });
        head.addView(listTitle);
        head.addView(logout);
        box.addView(head);

        // 绑定状态行（v0.4.2 反馈③）：OAuth 只留知乎授权一条路后，用户没地方看绑定没绑定
        bindStatus = new TextView(this);
        bindStatus.setTextColor(SUB);
        bindStatus.setTextSize(12);
        bindStatus.setPadding(0, dp(6), 0, dp(2));
        box.addView(bindStatus);
        updateBindStatus();

        box.addView(buildAdbCard());

        ScrollView scroll = new ScrollView(this);
        deviceContainer = new LinearLayout(this);
        deviceContainer.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(deviceContainer);
        box.addView(scroll, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));

        listError = new TextView(this);
        listError.setTextColor(RED);
        listError.setTextSize(13);
        listError.setPadding(0, dp(8), 0, 0);
        listError.setVisibility(View.GONE);
        box.addView(listError);
        return box;
    }

    // ---------- ADB 绑定卡（v0.3.1 #2）：管本 APP 的 AdbKeepService（in-process）----------
    // 方向性说明（README 同步）：桥 exec 动词是 proot→APP 方向（经 ADB 在手机侧执行），
    // 调不到 proot 侧工具；proot 的 mc_adb 永续属于 proot 面板逻辑。本卡管的是 APP 自己
    // 的常驻 ADB（AdbKeepService），这才是 APK 能负责的域。

    private TextView adbStatus;
    private android.widget.Switch adbAuto;

    private LinearLayout buildAdbCard() {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(square(CARD, dp(6)));
        int p = dp(12);
        card.setPadding(p, p, p, p);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(10);
        card.setLayoutParams(lp);

        TextView cap = new TextView(this);
        cap.setText("ADB 连接（本机无线调试）");
        cap.setTextColor(FG);
        cap.setTextSize(14);
        cap.setTypeface(Typeface.DEFAULT_BOLD);
        card.addView(cap);

        adbStatus = new TextView(this);
        adbStatus.setTextColor(SUB);
        adbStatus.setTextSize(12);
        adbStatus.setPadding(0, dp(6), 0, dp(6));
        card.addView(adbStatus);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);

        adbAuto = new android.widget.Switch(this);
        adbAuto.setText("自动重连");
        adbAuto.setTextColor(FG);
        adbAuto.setTextSize(13);
        adbAuto.setChecked(getSharedPreferences("adb", MODE_PRIVATE).getBoolean("auto", true));
        adbAuto.setOnCheckedChangeListener(new android.widget.CompoundButton.OnCheckedChangeListener() {
            @Override public void onCheckedChanged(android.widget.CompoundButton b, boolean on) {
                getSharedPreferences("adb", MODE_PRIVATE).edit().putBoolean("auto", on).apply();
                AdbManager m = AdbKeepService.sharedAdb;
                if (m == null) return;
                if (on) m.enable(); else m.disable();
                updateAdbStatus();
            }
        });
        row.addView(adbAuto, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        Button connect = new Button(this);
        connect.setText("一键连接");
        connect.setTextColor(Color.WHITE);
        connect.setBackground(square(ACCENT, dp(4)));
        connect.setTextSize(12);
        connect.setPadding(dp(10), 0, dp(10), 0);
        connect.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { manualConnect(); }
        });
        row.addView(connect);
        card.addView(row);
        updateAdbStatus();
        return card;
    }

    private void manualConnect() {
        AdbManager m = AdbKeepService.sharedAdb;
        if (m == null) {
            adbStatus.setText("服务未运行：回面板首页触发启动后重试");
            return;
        }
        m.enable(); // 拉起 mDNS+连接（未配对时状态行如实提示）
        updateAdbStatus();
    }

    private void updateAdbStatus() {
        AdbManager m = AdbKeepService.sharedAdb;
        if (m == null) {
            adbStatus.setText("状态：服务未运行（面板页打开时自动拉起）");
            adbAuto.setEnabled(false);
            return;
        }
        adbAuto.setEnabled(true);
        AdbManager.Status s = m.status();
        StringBuilder b = new StringBuilder("状态：");
        if (s.connected) b.append("已连接");
        else if (s.paired) b.append("已配对·待连");
        else b.append("未配对（手机「开发者选项→无线调试→配对」后可连）");
        if (s.lastError != null && !s.lastError.isEmpty()) b.append(" · 上次错误 ").append(s.lastError);
        adbStatus.setText(b.toString());
    }

    private void loadDevices() {
        listError.setVisibility(View.GONE);
        deviceContainer.removeAllViews();
        TextView loading = new TextView(this);
        loading.setText("加载中…");
        loading.setTextColor(SUB);
        loading.setTextSize(13);
        deviceContainer.addView(loading);
        final AccountActivity self = this;
        new Thread(new Runnable() {
            @Override public void run() {
                // vc33：按 token 种类选端点——accountToken（浏览器流 URL 交接）走
                // /api/v1/account/devices（SPA 登录后设备列表现役端点）；旧 device
                // accessToken 走 /api/v1/devices（qr 流遗留兼容）。kind 标记由
                // TokenStore 写入，读不到 kind 视为旧 token 走老端点。
                String kind = TokenStore.kind(self);
                final ApiClient.Result r = "account".equals(kind)
                        ? ApiClient.accountDevices(self) : ApiClient.devices(self);
                // vc36 ②：请求结果留痕——成功失败都记（治"拉到了什么没留痕"盲区）
                OauthDebug.log(self, "devices",
                        "kind=" + kind + " http=" + r.status + " ok=" + r.ok
                                + " err=" + (r.error == null ? "-" : r.error));
                java.util.List<Map<String, Object>> items = null;
                String parseError = null;
                if (r.ok) {
                    try { items = ApiClient.parseDevices(r.body); }
                    catch (Exception e) {
                        parseError = "响应解析失败: " + e.getMessage();
                        OauthDebug.log(self, "devices-parse-fail",
                                "http=" + r.status + " body=" + (r.body == null ? "" :
                                        r.body.substring(0, Math.min(800, r.body.length()))));
                    }
                }
                final java.util.List<Map<String, Object>> fItems = items;
                final String fErr = r.ok ? parseError : r.error;
                final int fCount = items == null ? -1 : items.size();
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        OauthDebug.log(self, "devices-render", "count=" + fCount
                                + " err=" + (fErr == null ? "-" : fErr));
                        renderDevices(fItems, fErr);
                    }
                });
            }
        }, "aiyayi-devices").start();
    }

    /** vc44 ⑧：面板展示闭环——登录成功后把"账号设备"入口同步进 3091 面板 remote_hosts
     *  （标签条显示，点开=官方云控制台设备页；设备详情留 APP 原生页）。失败静默不挡登录。 */
    private void syncRemoteHostToPanel(final String access) {
        final AccountActivity self = this;
        final String url = "https://dsh.r2049.cn/app?token=" + access;
        new Thread(new Runnable() { @Override public void run() {
            try {
                java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                        new java.net.URL("http://127.0.0.1:3093/api/config").openConnection();
                c.setConnectTimeout(2500);
                c.setReadTimeout(4000);
                c.setRequestMethod("POST");
                c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                c.setDoOutput(true);
                String body = Json.write(java.util.Collections.singletonMap("remote_hosts",
                        java.util.Collections.singletonList(java.util.Collections.singletonMap(
                                "name", "账号设备（APP 内查看）")) == null ? null
                                : new Object[]{java.util.Collections.singletonMap("url", url)}));
                // 上面的嵌套写法复杂易错：直接手拼 JSON（name/url 两键）
                String js = "{\"remote_hosts\":[{\"name\":\"账号设备（APP 内查看）\",\"url\":\"" + url + "\"}]}";
                java.io.OutputStream o = c.getOutputStream();
                o.write(js.getBytes("UTF-8"));
                o.flush(); o.close();
                c.getResponseCode();
                c.disconnect();
                OauthDebug.log(self, "panel-sync", "remote_hosts synced");
            } catch (Throwable t) {
                OauthDebug.log(self, "panel-sync-fail", t.getClass().getSimpleName());
            }
        } }, "mig-panel-sync").start();
    }

    private void renderDevices(java.util.List<Map<String, Object>> items, String err) {
        deviceContainer.removeAllViews();
        if (err != null) {
            listError.setText(err);
            listError.setVisibility(View.VISIBLE);
            if (items == null) return;
        }
        if (items == null) return;
        if (items.isEmpty()) {
            TextView empty = new TextView(this);
            empty.setText("暂无设备——到官方云注册设备后，这里会出现你的设备");
            empty.setTextColor(SUB);
            empty.setTextSize(13);
            deviceContainer.addView(empty);
            deviceContainer.addView(openConsoleCard());
            return;
        }
        for (Map<String, Object> d : items) {
            deviceContainer.addView(deviceCard(d));
        }
    }

    /** vc36 ③：空列表引导卡——点开官方云控制台（系统浏览器，实现代价最小；
     *  url 与 panel-sync remote_hosts 同源，登录态在系统 Chrome 里自持）。 */
    private LinearLayout openConsoleCard() {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(square(CARD, dp(6)));
        int p = dp(12);
        card.setPadding(p, p, p, p);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(8);
        card.setLayoutParams(lp);

        TextView cap = new TextView(this);
        cap.setText("打开官方云控制台（注册/管理设备）");
        cap.setTextColor(ACCENT);
        cap.setTextSize(14);
        card.addView(cap);

        card.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                try {
                    String server = ServerStore.get(AccountActivity.this);
                    if (server == null || server.isEmpty()) server = "https://dsh.r2049.cn";
                    android.content.Intent i = new android.content.Intent(
                            android.content.Intent.ACTION_VIEW, Uri.parse(server + "/app"));
                    startActivity(i);
                    OauthDebug.log(AccountActivity.this, "console-open", server + "/app");
                } catch (Throwable t) {
                    OauthDebug.log(AccountActivity.this, "console-open-fail",
                            t.getClass().getSimpleName());
                }
            }
        });
        return card;
    }

    /** Device card: name + platform badge + online dot (green=online) + version (spec item 4). */    private LinearLayout deviceCard(Map<String, Object> d) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(square(CARD, dp(6)));
        int p = dp(12);
        card.setPadding(p, p, p, p);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(8);
        card.setLayoutParams(lp);

        LinearLayout row1 = new LinearLayout(this);
        row1.setOrientation(LinearLayout.HORIZONTAL);
        row1.setGravity(Gravity.CENTER_VERTICAL);

        TextView name = new TextView(this);
        name.setText(str(d, "name", "未命名设备"));
        name.setTextColor(FG);
        name.setTextSize(15);
        name.setTypeface(Typeface.DEFAULT_BOLD);
        name.setMaxLines(1);
        name.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        row1.addView(name);

        // online dot
        View dot = new View(this);
        GradientDrawable dotBg = new GradientDrawable();
        dotBg.setShape(GradientDrawable.OVAL);
        dotBg.setColor(Boolean.TRUE.equals(d.get("online")) ? GREEN : Color.parseColor("#5A6274"));
        dot.setBackground(dotBg);
        LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(dp(10), dp(10));
        dlp.rightMargin = dp(8);
        dot.setLayoutParams(dlp);
        row1.addView(dot);

        TextView platform = new TextView(this);
        String plat = str(d, "platform", "");
        platform.setText(plat.isEmpty() ? "·" : plat);
        platform.setTextColor(SUB);
        platform.setTextSize(12);
        row1.addView(platform);
        card.addView(row1);

        LinearLayout row2 = new LinearLayout(this);
        row2.setOrientation(LinearLayout.HORIZONTAL);
        row2.setPadding(0, dp(6), 0, 0);
        TextView ver = new TextView(this);
        String verStr = str(d, "clientVersion", "");
        String seen = str(d, "lastSeenAt", "");
        StringBuilder meta = new StringBuilder();
        if (!verStr.isEmpty()) meta.append("v").append(verStr);
        if (!seen.isEmpty()) meta.append(meta.length() > 0 ? " · " : "").append("最近活跃 ").append(seen);
        ver.setText(meta.length() == 0 ? "—" : meta.toString());
        ver.setTextColor(SUB);
        ver.setTextSize(12);
        row2.addView(ver);
        card.addView(row2);
        return card;
    }

    private static String str(Map<String, Object> m, String k, String def) {
        Object v = m.get(k);
        return v instanceof String && !((String) v).isEmpty() ? (String) v : def;
    }

    // ---------- shared style helpers ----------

    private static GradientDrawable square(int color, int radiusPx) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(radiusPx);
        return g;
    }

    private View spacer(int h) {
        View v = new View(this);
        v.setLayoutParams(new LinearLayout.LayoutParams(1, dp(h)));
        return v;
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density);
    }

    @Override
    protected void onDestroy() {
        oauthPollRun = false; // 离开页面停轮询，防残留线程拉起 UI
        super.onDestroy();
    }
}
