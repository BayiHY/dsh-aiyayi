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

import java.io.File;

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
    private TextView adb5555CheckStatus;   // selftest-adb：5555 纯检测状态行（只探不改）
    // 外层手动 LAN 输入框已删（李浩 12-02：配对框已有 IP:端口输入，外层冗余）。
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

        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.HORIZONTAL);
        head.setGravity(android.view.Gravity.CENTER_VERTICAL);
        android.widget.Button backBtn = new android.widget.Button(this);
        backBtn.setText("←");
        backBtn.setTextColor(FG);
        backBtn.setBackgroundColor(android.graphics.Color.TRANSPARENT);
        backBtn.setTextSize(20);
        backBtn.setPadding(dp(2), 0, dp(10), 0);
        backBtn.setOnClickListener(v -> finish());   // vc67：页头返回（系统返回键本就 finish，双保险）
        head.addView(backBtn);
        TextView title = new TextView(this);
        title.setText("手机调试（ADB）");
        title.setTextColor(FG);
        title.setTextSize(20);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setPadding(0, dp(4), 0, dp(12));
        head.addView(title, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, android.view.ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(head);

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

        // 外层手动 LAN 输入框已删（李浩 12-02：配对框已有 IP:端口输入，两处重复易困惑）。
        // 一键连接保留 ①127.0.0.1 回环 + ③mDNS/缓存自动链；如需手动地址走配对框。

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

        // selftest-adb：5555 纯检测（只探不改，绝不 connect）——走 launcher.py /api/adb5555/status。
        // APK 自身 exec 不了 adb（设备原生无 /system/bin/adb），必须经面板端点代跑。
        Button check5555Btn = new Button(this);
        check5555Btn.setText("检测 " + PortRegistry.ADB_HOST + ":" + PortRegistry.ADB_PORT + " 能否访问（只探不改）");
        check5555Btn.setTextColor(FG);
        check5555Btn.setTextSize(12);
        check5555Btn.setPadding(0, dp(8), 0, dp(8));
        check5555Btn.setBackground(square(CARD, dp(6)));
        check5555Btn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { checkAdb5555(); }
        });
        card.addView(check5555Btn);
        adb5555CheckStatus = new TextView(this);
        adb5555CheckStatus.setTextColor(SUB);
        adb5555CheckStatus.setTextSize(12);
        adb5555CheckStatus.setPadding(0, dp(2), 0, dp(4));
        adb5555CheckStatus.setText(PortRegistry.ADB_PORT + " 检测：未检测");
        card.addView(adb5555CheckStatus);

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
        // vc85 ⑥：首用引导文案。两个高频卡点讲清：①填的必须是「使用配对码配对设备」
        // 弹窗里的【当场配对端口】（每次点开都变），不是无线调试主页的主端口——
        // 填主口必 timeout（25s 超时坑已修，但这坑本身 90% 是端口填错）；②6 位码
        // 弹窗当着就输，1 分钟过期别攒。
        guide.setText("首次配对三步：\n"
                + "① 手机 开发者选项 → 无线调试 → 点「使用配对码配对设备」，会弹一个新窗口；\n"
                + "② 填【这个新弹窗】里显示的 IP 和配对端口——注意不是无线调试主页那个端口"
                + "（每次点开都会变，填主页端口必失败）；\n"
                + "③ 把同一弹窗里的 6 位码当着填到下面（1 分钟有效，过期点重取再来一遍）。");
        guide.setTextColor(SUB);
        guide.setTextSize(11);
        guide.setPadding(0, 0, 0, dp(6));
        box.addView(guide);

        final android.widget.EditText addr = new android.widget.EditText(this);
        // vc85 ⑥：hint 同步点题「配对端口≠主端口」
        addr.setHint("IP:配对端口（弹窗里那个，如 192.168.0.106:38123）");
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
        // vc18（2026-12-06，李浩报"点配对窗口瞬间消失，成败无线索"）：秒关根因=结果写弹窗
        // 后面主页的 adbPairMsg，弹窗本体点了 POSITIVE 槽即被框架自动 dismiss。重构=弹窗内
        // 自建「配对」按钮（不走 POSITIVE 槽，框架永不自动关窗）+弹窗内结果行；成功回执才
        // 自动关窗（Toast 轻提示），失败/超时留在弹窗显示原因、输入原样保留可改后重试。
        final TextView pairResult = new TextView(this);
        pairResult.setTextColor(SUB);
        pairResult.setTextSize(11);
        pairResult.setVisibility(View.GONE);
        box.addView(pairResult);
        final Button goBtn = new Button(this);
        goBtn.setText("配对");
        goBtn.setTextColor(Color.WHITE);
        goBtn.setTextSize(13);
        goBtn.setPadding(0, dp(10), 0, dp(10));
        goBtn.setBackground(square(ACCENT, dp(6)));
        box.addView(goBtn);
        // v0.5.4 靶心实修【lead 亲读屏+代码对照坐实】：dlg.setView(box) 从 v0.4.3 起就漏调
        // ——弹窗=create() 无 view=标题+按钮+空白区，输入框从未显示过（用户"没有输入码的
        // 地方"即此）。一行补上，两个 EditText 才真正进弹窗视图树。
        dlg.setView(box);
        // vc18：「取消」走框架 NEGATIVE 槽（随时可点，等待期点它=取消等待关窗；后台配对
        // 线程无从真停（TLS 流不可中断），但关窗即用户视角的取消，成功后 dismiss 为幂等空操作）。
        dlg.setButton(android.app.AlertDialog.BUTTON_NEGATIVE, "取消",
                (android.content.DialogInterface.OnClickListener) null);
        dlg.show();
        goBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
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
                pairInBackground(host, port, c, dlg, goBtn, pairResult);
            }
        });
    }

    /** vc18：配对后台线程+弹窗 UI 状态驱动。成功回执→关窗+Toast；失败/超时→留在弹窗显示
     *  原因（输入原样保留可改后重试）。底层 AdbManager.pair 自带 25s 守护超时（bytecode
     *  案3：阻塞在无超时 socket 上，25s 判定按真机实测定，勿随意缩短）。 */
    private void pairInBackground(final String host, final Integer port, final String code,
                                  final android.app.AlertDialog dlg, final Button goBtn,
                                  final TextView pairResult) {
        final AdbManager m = AdbKeepService.sharedAdb;
        if (m == null) { setPairMsg("服务未运行：稍候重试", false); return; }
        // 等待态：按钮置灰+文案变化，防重复点（等待期可随时点「取消」关窗=用户视角取消）
        goBtn.setEnabled(false);
        goBtn.setText("配对中…");
        setPairMsg("配对中…", false);
        new Thread(new Runnable() {
            @Override public void run() {
                final boolean ok = m.pair(code, host, port);
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (ok) {
                            setPairMsg("配对成功，连接中…", false);
                            try { android.widget.Toast.makeText(AdbActivity.this,
                                    "配对成功", android.widget.Toast.LENGTH_SHORT).show(); } catch (Throwable ignore) {}
                            if (dlg.isShowing()) dlg.dismiss(); // 明确成功回执才自动关窗
                            m.enable();
                            if (adbKeep5555 != null && adbKeep5555.isChecked()) {
                                activateTcpip5555(m);
                            }
                            updateAdbCard();
                        } else {
                            goBtn.setEnabled(true);   // 回到可点态：输入原样保留，改完直接重试
                            goBtn.setText("重试配对");
                            String shown = pairFailText(m.pairFailReason);
                            pairResult.setTextColor(RED);
                            pairResult.setText("配对失败：" + shown);
                            pairResult.setVisibility(View.VISIBLE);
                            setPairMsg("配对失败：" + shown, true);
                        }
                    }
                });
            }
        }, "aiyayi-pair").start();
    }

    /** vc18：底层失败原因转人话（连不上/码错/超时三类起 + 底层原始串兜底）。 */
    private static String pairFailText(String why) {
        if (why == null) why = "";
        if (why.contains("empty-code")) return "配对码为空";
        if (why.contains("bad-code-format")) return "配对码须为 6 位数字";
        if (why.contains("pairing-timeout")) return "连不上（超时 25 秒）：地址不可达或端口不对，核对 IP:配对端口与无线调试状态";
        if (why.contains("pairingPortMissing")) return "连不上：未发现配对服务（无线调试没开或不在同一网络）";
        if (why.contains("pairingFailed")) return "配对码不对或已过期（1 分钟有效，重取重试）";
        if (why.contains("UnknownHostException") || why.contains("SocketTimeoutException")
                || why.contains("ConnectException") || why.contains("IOException")
                || why.contains("SSLException")) return "连不上（网络错误）：" + why;
        return why.isEmpty() ? "配对失败（原因未知）" : why;
    }

    /** 一键连接：① 127.0.0.1:5555 回环（实测真通）→ ② mDNS/缓存自动链。
     *  外层手动 LAN 输入框已删（配对框有 IP:端口输入），手动地址需求走配对框。 */
    private void adbConnect() {
        final AdbManager m = AdbKeepService.sharedAdb;
        if (m == null) { setPairMsg("服务未运行：稍候重试", false); return; }
        if (!m.status().paired) { setPairMsg("未配对：先点「配对」", true); return; }
        setPairMsg("连接中…", false);
        new Thread(new Runnable() {
            @Override public void run() {
                boolean ok = m.connectOnce(PortRegistry.ADB_HOST, PortRegistry.ADB_PORT); // ① 回环第一顺位
                if (!ok) ok = m.connectOnce();  // ② mDNS/缓存自动链（手动地址走配对框）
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

    // ---------- selftest-adb：5555 纯检测（只探不改）----------

    /** 检测端点候选基址——统一从 PortRegistry 取（动态端口文件 + APP 约定 fallback），
     *  谁返回 200 用谁，不依赖端口文件是否存在。端口口径单一真相源，不在此写死数字。 */
    private static String[] panelBases() {
        return PortRegistry.panelBases();
    }

    /** 本地 TCP 探测 127.0.0.1:5555（只建连即关，不发 adb 命令、不改连接状态）。
     *  APP 与手机原生共享网络栈，端点/面板版本都影响不到这个判据——作为检测主信号。 */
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

    /** 检测 5555：本地 socket 主判据给真实 ✓通/✗不通；端点仅取补充 detail（失败不影响判定）。 */
    private void checkAdb5555() {
        if (adb5555CheckStatus == null) return;
        adb5555CheckStatus.setTextColor(SUB);
        adb5555CheckStatus.setText(PortRegistry.ADB_PORT + " 检测：检测中…");
        new Thread(new Runnable() {
            @Override public void run() {
                boolean localOk = probe5555Local();     // 主判据
                String detail = "";
                // 端点仅作补充信息（3093/3091 谁 200 用谁，404/无 adb 都不改变主判据）
                for (String base : panelBases()) {
                    try {
                        java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                                new java.net.URL(base + "api/adb5555/status").openConnection();
                        c.setConnectTimeout(1200);
                        c.setReadTimeout(2000);
                        int code = c.getResponseCode();
                        String body = read5555Body(code >= 400 ? c.getErrorStream() : c.getInputStream());
                        c.disconnect();
                        if (code == 200) {
                            org.json.JSONObject o = new org.json.JSONObject(body);
                            detail = o.optString("detail", "");
                            break;
                        }
                    } catch (Exception ignore) { }
                }
                final String v = localOk ? "device" : "not-device";
                final String d = detail;
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (adb5555CheckStatus == null) return;
                        String text;
                        if ("device".equals(v)) {
                            adb5555CheckStatus.setTextColor(GREEN);
                            text = PortRegistry.ADB_PORT + " 检测：✓ 通（device，只探未改连接状态）";
                        } else if ("not-device".equals(v) || "probe-failed".equals(v)) {
                            adb5555CheckStatus.setTextColor(RED);
                            text = PortRegistry.ADB_PORT + " 检测：✗ 不通（" + v + "）"
                                    + (d == null || d.isEmpty() ? "" : " " + safe5555(d));
                        } else {
                            adb5555CheckStatus.setTextColor(RED);
                            text = PortRegistry.ADB_PORT + " 检测：请求失败（端点不可达：" + (d == null ? "" : safe5555(d)) + "）";
                        }
                        adb5555CheckStatus.setText(text);
                    }
                });
            }
        }, "adb5555-check").start();
    }

    private static String read5555Body(java.io.InputStream in) throws Exception {
        if (in == null) return "";
        java.io.ByteArrayOutputStream b = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
        in.close();
        return b.toString("UTF-8");
    }

    private static String safe5555(String s) {
        return s == null ? "" : (s.length() > 80 ? s.substring(0, 80) : s);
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
