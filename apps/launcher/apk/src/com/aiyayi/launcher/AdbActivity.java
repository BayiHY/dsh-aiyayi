package com.aiyayi.launcher;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * v0.5.1：手机调试独立原生页（原 v0.4.3 MainActivity 悬浮 ADB 卡整体迁入——李浩晨间
 * 定稿戒律：壳层悬浮控件全撤，入口改面板控制台页 aiyayi://adb scheme）。
 * 连接策略（v0.5.1）：一键连接 127.0.0.1:5555 第一顺位（2026-11-29 实测 tcpip 模式回环
 * 真通，免疫局域网 IP 漂移），LAN 地址降为手动输入；mDNS/缓存地址链保留。
 * 文案边界（如实，不承诺永活）：MIUI 划卡 force-stop 会杀常驻；5555 保活重启手机失效。
 */
public class AdbActivity extends Activity {
    private static final int BG = Color.parseColor("#101623");
    private static final int CARD = Color.parseColor("#182031");
    private static final int FG = Color.parseColor("#E6EAF2");
    private static final int SUB = Color.parseColor("#8A93A6");
    private static final int GREEN = Color.parseColor("#3DDC84");
    private static final int RED = Color.parseColor("#FF5C5C");
    private static final int ACCENT = Color.parseColor("#4C8DFF");

    private TextView adbStatus;
    private TextView adbPairMsg;
    private android.widget.EditText adbConnInput;
    private android.widget.Switch adbAuto;
    private android.widget.Switch adbKeep5555;
    private Handler uiHandler;
    private Runnable statusTick;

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

        TextView title = new TextView(this);
        title.setText("手机调试（ADB）");
        title.setTextColor(FG);
        title.setTextSize(20);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setPadding(0, dp(4), 0, dp(12));
        root.addView(title);

        ScrollView scroll = new ScrollView(this);
        scroll.addView(buildCard());
        root.addView(scroll, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));
        setContentView(root);

        uiHandler = new Handler(Looper.getMainLooper());
        statusTick = new Runnable() {
            @Override public void run() {
                updateAdbCard();
                uiHandler.postDelayed(statusTick, 3000);
            }
        };
        uiHandler.post(statusTick);
    }

    @Override
    protected void onDestroy() {
        if (uiHandler != null && statusTick != null) uiHandler.removeCallbacks(statusTick);
        super.onDestroy();
    }

    // ---------- 卡片 UI（v0.4.3 原样迁入 + v0.5.1 连接策略） ----------

    private LinearLayout buildCard() {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(square(CARD, dp(6)));
        int p = dp(12);
        card.setPadding(p, p, p, p);

        TextView cap = new TextView(this);
        cap.setText("本机 ADB（无线调试 / tcpip 5555）");
        cap.setTextColor(FG);
        cap.setTextSize(14);
        cap.setTypeface(Typeface.DEFAULT_BOLD);
        card.addView(cap);

        adbStatus = new TextView(this);
        adbStatus.setTextColor(SUB);
        adbStatus.setTextSize(12);
        adbStatus.setPadding(0, dp(4), 0, dp(4));
        card.addView(adbStatus);

        // 手动连接地址（v0.5.1 降级为手动输入：LAN IP 漂移，回环 5555 才是第一顺位）
        adbConnInput = new android.widget.EditText(this);
        adbConnInput.setHint("手动 LAN 地址 IP:端口（可空，一般不用填）");
        adbConnInput.setTextColor(FG);
        adbConnInput.setHintTextColor(SUB);
        adbConnInput.setTextSize(12);
        adbConnInput.setSingleLine(true);
        card.addView(adbConnInput);

        adbPairMsg = new TextView(this);
        adbPairMsg.setTextColor(GREEN);
        adbPairMsg.setTextSize(12);
        adbPairMsg.setPadding(0, dp(2), 0, 0);
        adbPairMsg.setVisibility(View.GONE);

        // v0.5.3 案3：配对提级为显式主按钮（用户实测没找到它），一键连接放次行
        Button pairBtn = new Button(this);
        pairBtn.setText("① 配对新设备（先点这里）");
        pairBtn.setTextColor(Color.WHITE);
        pairBtn.setTextSize(13);
        pairBtn.setPadding(0, dp(10), 0, dp(10));
        pairBtn.setBackground(square(ACCENT, dp(6)));
        pairBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { showPairDialog(); }
        });
        card.addView(pairBtn);
        Button connBtn = new Button(this);
        connBtn.setText("② 一键连接");
        connBtn.setTextColor(FG);
        connBtn.setTextSize(12);
        connBtn.setPadding(0, dp(8), 0, dp(8));
        connBtn.setBackground(square(CARD, dp(6)));
        connBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { adbConnect(); }
        });
        card.addView(connBtn);
        card.addView(adbPairMsg);

        adbAuto = new android.widget.Switch(this);
        adbAuto.setText("自动重连");
        adbAuto.setTextColor(FG);
        adbAuto.setTextSize(13);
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

        adbKeep5555 = new android.widget.Switch(this);
        adbKeep5555.setText("保活模式 tcpip 5555");
        adbKeep5555.setTextColor(FG);
        adbKeep5555.setTextSize(13);
        String mode = getSharedPreferences("adb", MODE_PRIVATE).getString("mode", "tls");
        adbKeep5555.setChecked("classic5555".equals(mode));
        adbKeep5555.setOnCheckedChangeListener(new android.widget.CompoundButton.OnCheckedChangeListener() {
            @Override public void onCheckedChanged(android.widget.CompoundButton b, boolean on) {
                handleKeep5555(on);
            }
        });
        card.addView(adbKeep5555);

        TextView foot = new TextView(this);
        foot.setText("一键连接先试 127.0.0.1:5555（回环保活，免疫 IP 漂移）；5555 保活重启手机失效；MIUI 划卡会停保活，重新打开即可");
        foot.setTextColor(SUB);
        foot.setTextSize(10);
        foot.setPadding(0, dp(4), 0, 0);
        card.addView(foot);

        // v0.6.0-alpha：测试勿扰屏开关（虚拟屏流水线工作台；默认关，开=造屏常驻）
        android.widget.Switch vdisp = new android.widget.Switch(this);
        vdisp.setText("测试勿扰屏（隐形虚拟屏 · 流水线工作台）");
        vdisp.setTextColor(FG);
        vdisp.setTextSize(12);
        vdisp.setChecked(VirtualScreenManager.isEnabled(this));
        vdisp.setOnCheckedChangeListener(new android.widget.CompoundButton.OnCheckedChangeListener() {
            @Override public void onCheckedChanged(android.widget.CompoundButton b, boolean on) {
                VirtualScreenManager.setEnabled(AdbActivity.this, on);
                setPairMsg(on ? "勿扰屏已开（displayId=" + VirtualScreenManager.get(AdbActivity.this).displayId() + "）"
                              : "勿扰屏已关", !on);
            }
        });
        card.addView(vdisp);

        TextView foot2 = new TextView(this);
        foot2.setText("勿扰屏=无实体呈现的虚拟屏（主屏零占用）；smoke 流水线经 am start --display 在其上跑 U1-U9，断言走 CDP。");
        foot2.setTextColor(SUB);
        foot2.setTextSize(9);
        foot2.setPadding(0, dp(2), 0, 0);
        card.addView(foot2);

        updateAdbCard();
        return card;
    }

    /** 配对弹窗（v0.5.3 案3 重写）：说明文案 + 1 分钟有效期提示 + 空值行内校验。 */
    private void showPairDialog() {
        final android.app.AlertDialog dlg = new android.app.AlertDialog.Builder(this).create();
        dlg.setTitle("ADB 配对");
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int p = dp(16);
        box.setPadding(p, dp(8), p, 0);

        TextView guide = new TextView(this);
        guide.setText("手机上打开 开发者选项 → 无线调试 → 使用配对码配对设备，把显示的 IP、配对端口和 6 位码填到下面（配对码 1 分钟有效，过期重取）。");
        guide.setTextColor(SUB);
        guide.setTextSize(11);
        guide.setPadding(0, 0, 0, dp(6));
        box.addView(guide);

        final android.widget.EditText addr = new android.widget.EditText(this);
        addr.setHint("IP:配对端口（如 192.168.0.106:38123）");
        addr.setSingleLine(true);
        final android.widget.EditText code = new android.widget.EditText(this);
        code.setHint("6 位配对码");
        code.setSingleLine(true);
        final TextView inlineErr = new TextView(this);
        inlineErr.setTextColor(RED);
        inlineErr.setTextSize(11);
        inlineErr.setVisibility(View.GONE);
        box.addView(addr);
        box.addView(code);
        box.addView(inlineErr);
        // v0.5.4 靶心实修【lead 亲读屏+代码对照坐实】：dlg.setView(box) 从 v0.4.3 起就漏调
        // ——弹窗=create() 无 view=标题+按钮+空白区，输入框从未显示过（用户"没有输入码的
        // 地方"即此）。一行补上，两个 EditText 才真正进弹窗视图树。
        dlg.setView(box);
        dlg.setButton(android.app.AlertDialog.BUTTON_POSITIVE, "配对",
                new android.content.DialogInterface.OnClickListener() {
                    @Override public void onClick(android.content.DialogInterface d, int w) {
                        final String a = addr.getText().toString().trim();
                        final String c = code.getText().toString().trim();
                        // 空值/格式行内提示（v0.5.3：不再把空值甩给底层报"码不对"）
                        if (c.isEmpty() || !c.matches("\\d{6}")) {
                            inlineErr.setText("请输入 6 位数字配对码");
                            inlineErr.setVisibility(View.VISIBLE);
                            return;
                        }
                        if (a.isEmpty()) {
                            inlineErr.setText("请填 IP:配对端口（无线调试弹窗里显示的地址）");
                            inlineErr.setVisibility(View.VISIBLE);
                            return;
                        }
                        String host = a;
                        Integer port = null;
                        if (a.contains(":")) {
                            int i = a.lastIndexOf(':');
                            try { port = Integer.valueOf(a.substring(i + 1)); } catch (Exception ig) {}
                            host = a.substring(0, i);
                        } else {
                            inlineErr.setText("地址格式：IP:配对端口（两段都要填）");
                            inlineErr.setVisibility(View.VISIBLE);
                            return;
                        }
                        if (port == null || port <= 0) {
                            inlineErr.setText("端口无效（配对端口与主端口不同，以弹窗显示为准）");
                            inlineErr.setVisibility(View.VISIBLE);
                            return;
                        }
                        inlineErr.setVisibility(View.GONE);
                        pairInBackground(host, port, c);
                    }
                });
        dlg.setButton(android.app.AlertDialog.BUTTON_NEGATIVE, "取消",
                (android.content.DialogInterface.OnClickListener) null);
        dlg.show();
    }

    private void pairInBackground(final String host, final Integer port, final String code) {
        final AdbManager m = AdbKeepService.sharedAdb;
        if (m == null) { setPairMsg("服务未运行：稍候重试", false); return; }
        setPairMsg("配对中…（25 秒内无响应会提示超时）", false);
        new Thread(new Runnable() {
            @Override public void run() {
                final boolean ok = m.pair(code, host, port);
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (ok) {
                            setPairMsg("配对成功，连接中…", false);
                            m.enable();
                            if (adbKeep5555 != null && adbKeep5555.isChecked()) {
                                activateTcpip5555(m);
                            }
                            updateAdbCard();
                        } else {
                            String why = m.pairFailReason == null ? "" : m.pairFailReason;
                            if (why.contains("empty-code")) why = "配对码为空";
                            else if (why.contains("bad-code-format")) why = "配对码须为 6 位数字";
                            setPairMsg("配对失败：" + why, true);
                        }
                    }
                });
            }
        }, "aiyayi-pair").start();
    }

    /** 一键连接（v0.5.1 策略）：① 127.0.0.1:5555 回环（实测真通）→ ② 手动输入 → ③ mDNS/缓存自动链。 */
    private void adbConnect() {
        final AdbManager m = AdbKeepService.sharedAdb;
        if (m == null) { setPairMsg("服务未运行：稍候重试", false); return; }
        if (!m.status().paired) { setPairMsg("未配对：先点「配对」", true); return; }
        final String input = adbConnInput == null ? "" : adbConnInput.getText().toString().trim();
        setPairMsg("连接中…", false);
        new Thread(new Runnable() {
            @Override public void run() {
                boolean ok = m.connectOnce("127.0.0.1", 5555); // ① 回环第一顺位
                if (!ok && !input.isEmpty()) {                 // ② 手动 LAN
                    String host = input;
                    int port = 0;
                    if (input.contains(":")) {
                        int i = input.lastIndexOf(':');
                        try { port = Integer.parseInt(input.substring(i + 1)); } catch (Exception ig) { port = 0; }
                        host = input.substring(0, i);
                    }
                    ok = m.connectOnce(host, port);
                }
                if (!ok) ok = m.connectOnce();                 // ③ 自动链
                final boolean fok = ok;
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        setPairMsg(fok ? "已连接" : "连接失败，看状态行", !fok);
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
            setPairMsg("已切回无线调试模式（adbd 5555 监听保留到重启）", false);
        }
    }

    /** 经已连接会话发 tcpip:5555，然后切模式重连到经典 TCP（回环优先）。 */
    private void activateTcpip5555(final AdbManager m) {
        if (!m.status().connected) {
            setPairMsg("5555 保活：需先连接（TLS 或 USB）再激活", true);
            return;
        }
        setPairMsg("正在把 adbd 切到 tcpip 5555…", false);
        new Thread(new Runnable() {
            @Override public void run() {
                final boolean ok = m.tcpipActivate(5555);
                if (ok) {
                    try { Thread.sleep(1500); } catch (InterruptedException e) { return; }
                    getSharedPreferences("adb", MODE_PRIVATE).edit()
                            .putString("mode", "classic5555").apply();
                    // v0.5.1：回环 5555 第一顺位；缓存地址里有 host 则作后备
                    String cached = m.lastAddr();
                    String host = cached.isEmpty() ? "127.0.0.1" : cached.split(":")[0];
                    boolean re = m.connectOnce("127.0.0.1", 5555);
                    if (!re && !"127.0.0.1".equals(host)) re = m.connectOnce(host, 5555);
                }
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        setPairMsg(ok ? "5555 保活已激活（重启手机失效）" : "激活失败（看状态行）", !ok);
                        updateAdbCard();
                    }
                });
            }
        }, "aiyayi-tcpip").start();
    }

    private void setPairMsg(String s, boolean isErr) {
        if (adbPairMsg == null) return;
        adbPairMsg.setTextColor(isErr ? RED : GREEN);
        adbPairMsg.setText(s);
        adbPairMsg.setVisibility(View.VISIBLE);
    }

    /** 状态行：读 sharedAdb 实时快照（未配对/已配对未连/已连接 host:port）。 */
    private void updateAdbCard() {
        if (adbStatus == null) return;
        AdbManager m = AdbKeepService.sharedAdb;
        if (m == null) {
            adbStatus.setText("状态：服务未运行（通知栏「断开」或划卡后如此）");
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

    // ---------- shared style helpers ----------

    private static android.graphics.drawable.GradientDrawable square(int color, int radiusPx) {
        android.graphics.drawable.GradientDrawable g = new android.graphics.drawable.GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(radiusPx);
        return g;
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density);
    }
}
