package com.aiyayi.launcher;

import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import java.util.Map;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * v0.3.0: login (email/password) + device list, console API. Panel style: dark #101623,
 * square corners, compact spacing. All network on plain threads + runOnUiThread.
 */
public class AccountActivity extends Activity {
    private static final int BG = Color.parseColor("#101623");
    private static final int CARD = Color.parseColor("#182031");
    private static final int FG = Color.parseColor("#E6EAF2");
    private static final int SUB = Color.parseColor("#8A93A6");
    private static final int ACCENT = Color.parseColor("#4C8DFF");
    private static final int GREEN = Color.parseColor("#3DDC84");
    private static final int RED = Color.parseColor("#FF5C5C");

    private LinearLayout loginBox;
    private LinearLayout listBox;
    private EditText email;
    private EditText password;
    private TextView loginError;
    private TextView listTitle;
    private LinearLayout deviceContainer;
    private TextView listError;
    private Button logout;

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

        TextView title = new TextView(this);
        title.setText("账号设备");
        title.setTextColor(FG);
        title.setTextSize(20);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setPadding(0, dp(4), 0, dp(12));
        root.addView(title);

        loginBox = buildLogin();
        listBox = buildList();
        root.addView(loginBox);
        root.addView(listBox);
        refreshState();
    }

    // ---------- state switching ----------

    private void refreshState() {
        boolean has = TokenStore.has(this);
        loginBox.setVisibility(has ? View.GONE : View.VISIBLE);
        listBox.setVisibility(has ? View.VISIBLE : View.GONE);
        if (has) loadDevices();
    }

    // ---------- login page ----------

    private LinearLayout buildLogin() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);

        email = new EditText(this);
        email.setHint("邮箱");
        styleInput(email);
        password = new EditText(this);
        password.setHint("密码");
        password.setTransformationMethod(android.text.method.PasswordTransformationMethod.getInstance());
        styleInput(password);

        Button login = new Button(this);
        login.setText("登录");
        login.setTextColor(Color.WHITE);
        login.setBackground(square(ACCENT, dp(4)));
        login.setPadding(0, dp(12), 0, dp(12));
        login.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                doLogin();
            }
        });

        loginError = new TextView(this);
        loginError.setTextColor(RED);
        loginError.setTextSize(13);
        loginError.setPadding(0, dp(8), 0, 0);
        loginError.setVisibility(View.GONE);

        Button oauth = new Button(this);
        oauth.setText("知乎扫码授权登录");
        oauth.setTextColor(FG);
        oauth.setBackground(square(CARD, dp(4)));
        oauth.setPadding(0, dp(12), 0, dp(12));
        oauth.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { startZhihuOauth(); }
        });

        TextView hint = new TextView(this);
        hint.setText("密码登录或知乎授权（dsh.r2049.cn 账号体系）");
        hint.setTextColor(SUB);
        hint.setTextSize(12);
        hint.setPadding(0, dp(10), 0, 0);

        box.addView(email);
        box.addView(spacer(8));
        box.addView(password);
        box.addView(spacer(14));
        box.addView(login);
        box.addView(spacer(8));
        box.addView(oauth);
        box.addView(loginError);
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

    private void doLogin() {
        String em = email.getText().toString().trim();
        String pw = password.getText().toString();
        if (em.isEmpty() || pw.isEmpty()) {
            showLoginError("邮箱和密码都要填");
            return;
        }
        loginError.setVisibility(View.GONE);
        setBusy(true);
        new Thread(new Runnable() {
            @Override public void run() {
                final Map<String, Object> r = ApiClient.login(AccountActivity.this, em, pw);
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        setBusy(false);
                        if (Boolean.TRUE.equals(r.get("ok"))) {
                            refreshState();
                        } else {
                            showLoginError(String.valueOf(r.get("error")));
                        }
                    }
                });
            }
        }, "aiyayi-login").start();
    }

    // ---------- 知乎 OAuth（轮询版，协议考古 2026-11-28）----------

    private String oauthQrId;

    private void startZhihuOauth() {
        showLoginError(null);
        new Thread(new Runnable() {
            @Override public void run() {
                // 1. providers 找知乎的 qrStartUrl
                java.util.List<Object> items = ApiClient.oauthProviders();
                String qrPath = null;
                if (items != null) {
                    for (Object o : items) {
                        if (!(o instanceof Map)) continue;
                        Map<?, ?> it = (Map<?, ?>) o;
                        if ("zhihu".equals(Json.str(it, "id"))) {
                            qrPath = Json.str(it, "qrStartUrl");
                            break;
                        }
                    }
                }
                // 2. qr/start 拿 scanUrl
                final Map<String, Object> start = ApiClient.oauthQrStart(qrPath);
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (!Boolean.TRUE.equals(start.get("ok"))) {
                            showLoginError("OAuth 启动失败: " + start.get("error"));
                            return;
                        }
                        oauthQrId = (String) start.get("qrId");
                        android.content.Intent i = new android.content.Intent(
                                AccountActivity.this, OAuthWebActivity.class);
                        i.putExtra(OAuthWebActivity.EXTRA_URL, (String) start.get("scanUrl"));
                        startActivityForResult(i, 9001);
                    }
                });
            }
        }, "aiyayi-oauth-start").start();
    }

    /** 授权页回来后轮询 qr/status：2.5s 间隔、最多 120s（规格），completed 存 token。 */
    @Override
    protected void onActivityResult(int requestCode, int resultCode, android.content.Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != 9001) return;
        if (resultCode != RESULT_OK || oauthQrId == null) {
            showLoginError("授权未完成（返回或超时）");
            return;
        }
        final String qrId = oauthQrId;
        new Thread(new Runnable() {
            @Override public void run() {
                long deadline = System.currentTimeMillis() + 120_000L;
                while (System.currentTimeMillis() < deadline) {
                    Map<String, Object> st = ApiClient.oauthQrStatus(qrId);
                    String cls = (String) st.get("statusClass");
                    if ("completed".equals(cls)) {
                        String access = (String) st.get("accessToken");
                        String refresh = (String) st.get("refreshToken");
                        if (access != null) {
                            TokenStore.save(AccountActivity.this, access,
                                    refresh == null ? "" : refresh);
                            runOnUiThread(new Runnable() {
                                @Override public void run() { refreshState(); }
                            });
                            return;
                        }
                    }
                    if ("failed".equals(cls)) {
                        final String msg = "授权失败（" + st.get("raw") + "）";
                        runOnUiThread(new Runnable() {
                            @Override public void run() { showLoginError(msg); }
                        });
                        return;
                    }
                    try { Thread.sleep(2500); } catch (InterruptedException e) { return; }
                }
                runOnUiThread(new Runnable() {
                    @Override public void run() { showLoginError("授权轮询超时（120s）"); }
                });
            }
        }, "aiyayi-oauth-poll").start();
    }

    private void showLoginError(String msg) {
        if (msg == null) { loginError.setVisibility(View.GONE); return; }
        loginError.setText(msg);
        loginError.setVisibility(View.VISIBLE);
    }

    private void setBusy(boolean busy) {
        // busy placeholder: login button is disabled by thread single-shot; UI feedback minimal v0.3.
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
        new Thread(new Runnable() {
            @Override public void run() {
                final ApiClient.Result r = ApiClient.devices(AccountActivity.this);
                java.util.List<Map<String, Object>> items = null;
                String parseError = null;
                if (r.ok) {
                    try { items = ApiClient.parseDevices(r.body); }
                    catch (Exception e) { parseError = "响应解析失败: " + e.getMessage(); }
                }
                final java.util.List<Map<String, Object>> fItems = items;
                final String fErr = r.ok ? parseError : r.error;
                runOnUiThread(new Runnable() {
                    @Override public void run() { renderDevices(fItems, fErr); }
                });
            }
        }, "aiyayi-devices").start();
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
            empty.setText("暂无设备");
            empty.setTextColor(SUB);
            empty.setTextSize(13);
            deviceContainer.addView(empty);
            return;
        }
        for (Map<String, Object> d : items) {
            deviceContainer.addView(deviceCard(d));
        }
    }

    /** Device card: name + platform badge + online dot (green=online) + version (spec item 4). */
    private LinearLayout deviceCard(Map<String, Object> d) {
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
}
