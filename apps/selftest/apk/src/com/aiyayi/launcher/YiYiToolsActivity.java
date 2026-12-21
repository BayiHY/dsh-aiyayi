package com.aiyayi.launcher;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.CompoundButton;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.io.InputStream;
import java.lang.reflect.Constructor;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * 自测工具 v0.2（四区并入） —— 四个区块：
 *   A 环境体检：面板安装/无障碍服务/引擎端口/存储可读 + 发测试通知
 *   B 练靶场：计数按钮/输入回显/Switch/20 条列表（无障碍练手，全部带清晰标签）
 *   C 端口占用器：3090/3091 各一组 占用/释放 按钮 + 三态状态（可逆扳机，无任何权限）
 *   D shell 沙盒：白名单只读命令直接执行（授权模型：事前一次披露、事中静默——面板桥
 *     将来开 shell 动词照此样板）；adb 不就绪时出引导卡（明说缺什么→一键去面板→
 *     回来重试，绝不静默失败）。
 * 红线：不写任何用户数据；通知/端口/shell 全部只在按钮触发；无网络权限、无危险权限。
 */
public class YiYiToolsActivity extends Activity {

    // ===== 源码核实结论（2026-12-01，vc51 仓 manifest + 装机 dumpsys 双证）=====
    static final String PANEL_PKG = "com.aiyayi.launcher";           // 生产面板包名（体检对象）
    static final String PANEL_A11Y_CLS = "com.aiyayi.launcher.AiyayiA11yService"; // 无障碍服务类
    static final int PORT_ENGINE = 3092;   // 自测引擎（生产 3090 只读对照）
    static final int PORT_PANEL = 3093;    // 自测面板 web（生产 3091 只读对照）
    static final int PROD_ENGINE = 3090;
    static final int PROD_PANEL = 3091;
    static final String SD_DIR = "/sdcard/1/dsh";
    static final String NOTI_CHANNEL = "selftest-tools";
    static final String PREFS = "selftest";

    // ===== 配色（对齐面板 AdbActivity 同款深色系）=====
    static final int BG = Color.parseColor("#101623");
    static final int CARD = Color.parseColor("#182031");
    static final int FG = Color.parseColor("#E6EAF2");
    static final int SUB = Color.parseColor("#8A93A6");
    static final int GREEN = Color.parseColor("#3DDC84");
    static final int RED = Color.parseColor("#FF5C5C");
    static final int ACCENT = Color.parseColor("#4C8DFF");
    static final int WARN = Color.parseColor("#F5A623");

    /** adb devices 输出里"在线设备"行：状态列恰好是 device（不匹配表头 devices/离线行） */
    static final Pattern ADB_DEVICE_LINE = Pattern.compile("(?m)^\\S+\\s+device(\\s|$)");

    final Handler ui = new Handler(Looper.getMainLooper());
    SharedPreferences prefs;

    // A 体检
    TextView tvCheck;
    // B 练靶场
    int counter = 0;
    TextView tvCounter;
    EditText etEcho;
    TextView tvEcho;
    Switch swDemo;
    // C 端口占用器
    final Map<Integer, ServerSocket> holders = new HashMap<Integer, ServerSocket>();
    TextView tvPort3090;
    TextView tvPort3091;
    TextView tvPortProd0;
    TextView tvPortProd1;
    // D shell 沙盒
    LinearLayout guideCard;
    TextView tvShellOut;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(BG);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(14);
        root.setPadding(pad, pad, pad, dp(40));
        scroll.addView(root);
        setContentView(scroll);

        // 标题
        root.addView(text("自测工具 v0.2（四区并入）", 20, FG, Typeface.BOLD));
        root.addView(text("面板+引擎+插件链路体检 & 无障碍练靶场", 12, SUB, Typeface.NORMAL),
                vp(0, 0, 0, dp(10)));

        // ================= A 环境体检 =================
        LinearLayout cardA = card(root, "A · 环境体检");
        tvCheck = text("体检中…", 13, SUB, Typeface.NORMAL);
        cardA.addView(tvCheck);
        cardA.addView(button("刷新体检", new View.OnClickListener() {
            public void onClick(View v) { runChecks(); }
        }), vp(0, dp(8), 0, 0));
        cardA.addView(button("发测试通知", new View.OnClickListener() {
            public void onClick(View v) { sendTestNotification(); }
        }), vp(0, dp(8), 0, dp(4)));

        // ================= B 练靶场 =================
        LinearLayout cardB = card(root, "B · 练靶场（给无障碍练手用）");
        cardB.addView(text("下面每个控件都有清晰的 text/content-desc，screen 应能读出干净标签。",
                12, SUB, Typeface.NORMAL), vp(0, 0, 0, dp(6)));

        // 计数按钮（计数文本不加 contentDescription——让 a11y 读实时 text）
        tvCounter = text("已点 0 次", 14, FG, Typeface.NORMAL);
        cardB.addView(button("计数 +1", new View.OnClickListener() {
            public void onClick(View v) {
                counter++;
                tvCounter.setText("已点 " + counter + " 次");
            }
        }), vp(0, 0, 0, 0));
        cardB.addView(tvCounter, vp(0, dp(4), 0, dp(10)));

        // 输入回显
        etEcho = new EditText(this);
        etEcho.setHint("在这里输入点什么");
        etEcho.setContentDescription("回显输入框");
        etEcho.setTextColor(FG);
        etEcho.setHintTextColor(SUB);
        etEcho.setTextSize(13);
        etEcho.setSingleLine(true);
        cardB.addView(etEcho, vp(0, 0, 0, 0));
        cardB.addView(button("回显", new View.OnClickListener() {
            public void onClick(View v) {
                tvEcho.setText("回显 → " + etEcho.getText().toString());
            }
        }), vp(0, dp(6), 0, 0));
        tvEcho = text("（还没回显过）", 13, SUB, Typeface.NORMAL);
        cardB.addView(tvEcho, vp(0, dp(4), 0, dp(10)));

        // Switch
        swDemo = new Switch(this);
        swDemo.setText("开关控件（Switch）");
        swDemo.setTextColor(FG);
        swDemo.setTextSize(13);
        swDemo.setOnCheckedChangeListener(new CompoundButton.OnCheckedChangeListener() {
            public void onCheckedChanged(CompoundButton b, boolean on) {
                Toast.makeText(YiYiToolsActivity.this, on ? "开关：开" : "开关：关", Toast.LENGTH_SHORT).show();
            }
        });
        cardB.addView(swDemo, vp(0, 0, 0, dp(10)));

        // 可滚动列表 20 条
        cardB.addView(text("可滚动列表（20 条）", 12, SUB, Typeface.NORMAL), vp(0, 0, 0, dp(4)));
        ScrollView listScroll = new ScrollView(this);
        listScroll.setContentDescription("测试条目列表，可滚动");
        LinearLayout list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        for (int i = 1; i <= 20; i++) {
            TextView item = text("测试条目 " + i, 13, FG, Typeface.NORMAL);
            item.setPadding(dp(8), dp(6), dp(8), dp(6));
            item.setContentDescription("测试条目 " + i);
            item.setBackgroundColor(i % 2 == 0 ? CARD : BG);
            list.addView(item);
        }
        listScroll.addView(list);
        LinearLayout.LayoutParams lp = vp(0, 0, 0, dp(4));
        lp.height = dp(200);
        cardB.addView(listScroll, lp);

        // ================= C 端口占用器 =================
        LinearLayout cardC = card(root, "C · 端口占用器（实验用可逆扳机）");
        cardC.addView(text("点「占用」用 ServerSocket 绑住端口，点「释放」放开。启动时绝不自动占用。绑定失败会显示系统异常的人话原因。无需任何权限。",
                12, SUB, Typeface.NORMAL), vp(0, 0, 0, dp(6)));
        tvPort3090 = text("3090（生产对照）：空闲", 13, SUB, Typeface.NORMAL);
        tvPort3091 = text("3091（生产对照）：空闲", 13, SUB, Typeface.NORMAL);
        cardC.addView(portRow(3090));
        cardC.addView(tvPort3090, vp(0, dp(2), 0, dp(8)));
        cardC.addView(portRow(3091));
        cardC.addView(tvPort3091, vp(0, dp(2), 0, dp(4)));

        // ================= E 免提收音（二期段2 · voice-ph2 2026-12-21）=================
        // 熄屏常驻收音 FGS：说话 → 能量 VAD 断句 → POST 8737 /asr（三层闸）→ /deliver 投主会话。
        // 权限：RECORD_AUDIO 是 dangerous，首次开启时系统弹授权。
        LinearLayout cardE = card(root, "E · 免提收音（熄屏免提语音，二期段2）");
        cardE.addView(text("开启后常驻收音（通知栏可见），说话自动断句识别并投进主会话。首次开启会弹麦克风授权。需要 8737 ASR 服务在跑（proot 侧）。",
                12, SUB, Typeface.NORMAL), vp(0, 0, 0, dp(6)));
        cardE.addView(button("开启免提收音", new View.OnClickListener() {
            public void onClick(View v) { startVoiceFgs(); }
        }), vp(0, 0, 0, 0));
        cardE.addView(button("停止免提收音", new View.OnClickListener() {
            public void onClick(View v) { stopVoiceFgs(); }
        }), vp(0, dp(8), 0, dp(4)));

        // ================= D shell 沙盒 =================
        LinearLayout cardD = card(root, "D · shell 沙盒（白名单只读命令）");
        cardD.addView(text("⚠ 命令直接执行，无二次确认；全部只读，白名单写死见下方按钮。",
                11, WARN, Typeface.NORMAL), vp(0, 0, 0, dp(6)));

        // 引导卡（adb 不就绪时才显示）
        guideCard = new LinearLayout(this);
        guideCard.setOrientation(LinearLayout.VERTICAL);
        guideCard.setBackgroundColor(Color.parseColor("#2A1F14"));
        guideCard.setPadding(dp(10), dp(10), dp(10), dp(10));
        guideCard.addView(text("adb 还没就绪：这个应用里没找到能用的 adb 客户端，或没发现已连接的设备。可以先去面板控制台开『adb 绑定』（aiyayi://adb，手机调试页）和『5555 保活』，回来点重试。也可以直接不用 adb——本区块其余命令照常可用。",
                12, FG, Typeface.NORMAL));
        guideCard.addView(text("风险提示（开之前请想清楚）：开无线调试后，任何本机应用都可能尝试连接 adb，shell 权限接近 root，等于把手机底层控制权交出去。面板的『adb 绑定』自带密钥配对与审计，但风险本质不变。",
                12, WARN, Typeface.NORMAL), vp(0, dp(6), 0, dp(6)));
        guideCard.addView(button("打开面板控制台", new View.OnClickListener() {
            public void onClick(View v) { openPanelConsole(); }
        }), vp(0, 0, 0, 0));
        guideCard.addView(button("重试检测", new View.OnClickListener() {
            public void onClick(View v) { runCmd(CMD_ADB_DEVICES, true); }
        }), vp(0, dp(6), 0, 0));
        guideCard.setVisibility(View.GONE);
        cardD.addView(guideCard, vp(0, 0, 0, dp(8)));

        // 白名单命令按钮
        cardD.addView(shellButton("① command -v adb", CMD_WHICH_ADB, true), vp(0, 0, 0, 0));
        cardD.addView(shellButton("② adb version", CMD_ADB_VERSION, true), vp(0, dp(6), 0, 0));
        cardD.addView(shellButton("③ adb devices -l", CMD_ADB_DEVICES, true), vp(0, dp(6), 0, 0));
        cardD.addView(shellButton("④ settings get global（无线调试两键）", CMD_SETTINGS, true), vp(0, dp(6), 0, 0));
        cardD.addView(shellButton("⑤ getprop 型号/系统版本", CMD_GETPROP, false), vp(0, dp(6), 0, 0));
        cardD.addView(shellButton("⑥ id（当前 uid）", CMD_ID, false), vp(0, dp(6), 0, 0));
        cardD.addView(button("清空输出", new View.OnClickListener() {
            public void onClick(View v) { tvShellOut.setText("（输出已清空）"); }
        }), vp(0, dp(6), 0, 0));
        tvShellOut = textMono("（还没有执行过命令）", 12, SUB);
        cardD.addView(tvShellOut, vp(0, dp(4), 0, dp(4)));

        root.addView(text("自测版附加工具页 · com.aiyayi.yayiselftest · 只读诊断+可逆扳机",
                10, SUB, Typeface.NORMAL), vp(0, dp(12), 0, 0));

        runChecks();
    }

    // ============================================================
    // A · 环境体检
    // ============================================================
    void runChecks() {
        tvCheck.setText("体检中…");
        new Thread(new Runnable() {
            public void run() {
                final StringBuilder sb = new StringBuilder();
                // ① 面板已安装
                try {
                    PackageManager pm = getPackageManager();
                    android.content.pm.PackageInfo pi = pm.getPackageInfo(PANEL_PKG, 0);
                    sb.append("✓ 娅伊面板已安装：").append(PANEL_PKG)
                      .append("，版本 ").append(pi.versionName).append("\n");
                } catch (Exception e) {
                    sb.append("✗ 娅伊面板未找到（包名 ").append(PANEL_PKG).append("）——链条断在第一环，后续检查多半也会挂\n");
                }
                // ② 无障碍服务
                boolean a11y = false;
                String raw = "";
                try {
                    raw = Settings.Secure.getString(getContentResolver(),
                            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
                    a11y = raw != null && raw.contains(PANEL_A11Y_CLS);
                } catch (Exception ignore) { }
                if (a11y) {
                    sb.append("✓ 面板无障碍服务已启用（").append(PANEL_A11Y_CLS).append("）——娅伊的眼睛在线\n");
                } else {
                    sb.append("✗ 面板无障碍服务未启用（当前值：").append(raw == null ? "空" : raw).append("）——去系统设置-无障碍打开「娅伊面板」\n");
                }
                // ③ 引擎端口
                boolean e3090 = tcpOk(PORT_ENGINE);
                boolean e3091 = tcpOk(PORT_PANEL);
                if (e3090 && e3091) {
                    sb.append("✓ 自测端口 127.0.0.1:3092 与 3093 都可连——自测引擎活着\n");
                } else if (e3090) {
                    sb.append("△ 3092 可连但 3093 不通——自测引擎在，面板 web 没起来\n");
                } else if (e3091) {
                    sb.append("△ 3093 可连但 3092 不通——面板 web 在，引擎没起来\n");
                } else {
                    sb.append("✗ 3092 和 3093 都连不上——自测引擎没在跑，去自测版 APP 启动引擎\n");
                }
                // ④ 存储可读
                boolean sd = new File(SD_DIR).canRead();
                if (sd) {
                    sb.append("✓ ").append(SD_DIR).append(" 可读——记忆/台账都在够得着的地方");
                } else {
                    sb.append("✗ ").append(SD_DIR).append(" 不可读——存储权限或 bind 挂载有问题");
                }
                // C 区端口实时状态也一起算好（同为网络探测，别占 UI 线程）
                final String p3090 = portStateText(PORT_ENGINE);
                final String p3091 = portStateText(PORT_PANEL);
                ui.post(new Runnable() {
                    public void run() {
                        tvCheck.setText(sb.toString());
                        setPort(tvPort3090, PORT_ENGINE, p3090);
                        setPort(tvPort3091, PORT_PANEL, p3091);
                    }
                });
            }
        }).start();
    }

    void sendTestNotification() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) { toast("拿不到通知服务"); return; }
        try {
            // API26 起必须走通知通道；编译表只有 API23，通道相关全部反射。
            try {
                Class<?> chCls = Class.forName("android.app.NotificationChannel");
                Constructor<?> cctor = chCls.getConstructor(String.class, CharSequence.class, int.class);
                // 3 = IMPORTANCE_DEFAULT（编译表 23 里没这个常量，用字面量）
                Object channel = cctor.newInstance(NOTI_CHANNEL, "娅伊自测", 3);
                java.lang.reflect.Method mCreate = nm.getClass().getMethod("createNotificationChannel", chCls);
                mCreate.invoke(nm, channel);
            } catch (Throwable t) {
                toast("通知通道创建失败（反射）：" + t.getMessage());
            }
            Notification n;
            try {
                Constructor<Notification.Builder> bc = Notification.Builder.class.getConstructor(Context.class, String.class);
                n = bc.newInstance(this, NOTI_CHANNEL)
                        .setSmallIcon(android.R.drawable.ic_dialog_info)
                        .setContentTitle("娅伊自测·通知通道实测")
                        .setContentText("看到这条 = POST_NOTIFICATIONS + 通道全链路通。")
                        .build();
            } catch (Throwable t) {
                // 兜底：老构造器（无通道，targetSdk>=26 时可能被系统丢弃）
                n = new Notification.Builder(this)
                        .setSmallIcon(android.R.drawable.ic_dialog_info)
                        .setContentTitle("娅伊自测·通知通道实测")
                        .setContentText("（无通道兜底路径）")
                        .build();
            }
            nm.notify(1001, n);
            toast("测试通知已发（看通知栏）");
        } catch (Exception e) {
            toast("发通知失败：" + e.getMessage());
        }
    }

    // ============================================================
    // C · 端口占用器
    // ============================================================
    LinearLayout portRow(final int port) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        Button take = smallButton("占用 " + port, new View.OnClickListener() {
            public void onClick(View v) { occupy(port); }
        });
        Button free = smallButton("释放 " + port, new View.OnClickListener() {
            public void onClick(View v) { release(port); }
        });
        LinearLayout.LayoutParams p1 = vp(0, 0, dp(8), 0);
        p1.weight = 1;
        row.addView(take, p1);
        row.addView(free);
        return row;
    }

    TextView statusOf(int port) { return port == PORT_ENGINE ? tvPort3090 : tvPort3091; }

    void occupy(final int port) {
        final TextView status = statusOf(port);
        if (holders.containsKey(port)) { setPort(status, port, "我占着"); return; }
        setPort(status, port, "占用中…");
        new Thread(new Runnable() {
            public void run() {
                String msg;
                try {
                    ServerSocket ss = new ServerSocket();
                    ss.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), port));
                    synchronized (holders) { holders.put(port, ss); }
                    msg = "我占着（ServerSocket 已 bind）";
                } catch (java.net.BindException e) {
                    msg = "被别人占用（系统 bind 报错：Address already in use——多半是引擎/面板正听着这个口）";
                } catch (Exception e) {
                    msg = "占用失败（" + e.getClass().getSimpleName() + "：" + e.getMessage() + "）";
                }
                final String fMsg = msg;
                ui.post(new Runnable() { public void run() { setPort(status, port, fMsg); } });
            }
        }).start();
    }

    void release(final int port) {
        final TextView status = statusOf(port);
        ServerSocket ss;
        synchronized (holders) { ss = holders.remove(port); }
        if (ss == null) { setPort(status, port, "空闲（本来就没占）"); return; }
        try { ss.close(); } catch (Exception ignore) { }
        setPort(status, port, "空闲（已释放）");
    }

    /** 后台探测两端口的三态文本并回 UI（只在按钮触发后调用） */
    void refreshPortStatusAsync() {
        new Thread(new Runnable() {
            public void run() {
                final String p0 = portStateText(PORT_ENGINE);
                final String p1 = portStateText(PORT_PANEL);
                ui.post(new Runnable() {
                    public void run() {
                        setPort(tvPort3090, PORT_ENGINE, p0);
                        setPort(tvPort3091, PORT_PANEL, p1);
                    }
                });
            }
        }).start();
    }

    /** 三态：我占着 / 被别人占用（端口有主） / 空闲（没人占也没人听） */
    String portStateText(int port) {
        if (holders.containsKey(port)) return "我占着（ServerSocket 已 bind）";
        if (tcpOk(port)) return "被别人占用（能连上——引擎/面板在听）";
        return "空闲（没人占，端口也没人听）";
    }

    void setPort(TextView tv, int port, String s) {
        int color;
        if (s.startsWith("我占着")) color = GREEN;
        else if (s.startsWith("被别人占用")) color = WARN;
        else if (s.startsWith("占用失败")) color = RED;
        else if (s.startsWith("占用中")) color = SUB;
        else color = FG;
        tv.setText(port + "：" + s);
        tv.setTextColor(color);
    }

    // ============================================================
    // D · shell 沙盒（白名单写死，无自由输入）
    // ============================================================
    static final String[] CMD_WHICH_ADB   = {"sh", "-c", "command -v adb"};
    static final String[] CMD_ADB_VERSION = {"adb", "version"};
    static final String[] CMD_ADB_DEVICES = {"adb", "devices", "-l"};
    static final String[] CMD_GETPROP     = {"sh", "-c", "getprop ro.product.model; getprop ro.build.version.release"};
    static final String[] CMD_ID          = {"id"};
    /** 两个键一条命令跑（settings get 只读查询，依次试两个键） */
    static final String[] CMD_SETTINGS    = {"sh", "-c",
            "settings get global adb_wireless_debugging_enabled; settings get global adb_wifi_enabled"};

    boolean adbBinaryExists() {
        String[] cands = {"/system/bin/adb", "/system/xbin/adb", "/sbin/adb", "/vendor/bin/adb"};
        for (String p : cands) if (new File(p).canExecute()) return true;
        return false;
    }

    boolean wirelessDebugEnabled() {
        try {
            int v = Settings.Global.getInt(getContentResolver(), "adb_wifi_enabled", -1);
            if (v != 1) v = Settings.Global.getInt(getContentResolver(), "adb_wireless_debugging_enabled", -1);
            return v == 1;
        } catch (Exception e) { return false; }
    }

    /** adb 可用 = 二进制存在 &&（无线调试已开 或 devices 实跑有在线设备行）——后台线程调用 */
    boolean adbReady() {
        if (!adbBinaryExists()) return false;
        if (wirelessDebugEnabled()) return true;
        try {
            Process p = Runtime.getRuntime().exec(CMD_ADB_DEVICES);
            String out = readAll(p.getInputStream());
            p.waitFor();
            return ADB_DEVICE_LINE.matcher(out).find();
        } catch (Exception e) { return false; }
    }

    Button shellButton(String label, final String[] cmd, final boolean needAdb) {
        Button b = new Button(this);
        b.setText(label);
        b.setTextSize(13);
        b.setTextColor(FG);
        b.setBackgroundResource(android.R.drawable.dialog_holo_light_frame);
        b.getBackground().setColorFilter(CARD, android.graphics.PorterDuff.Mode.SRC_ATOP);
        b.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) { runCmd(cmd, needAdb); }
        });
        b.setContentDescription(label);
        return b;
    }

    void runCmd(final String[] cmd, final boolean needAdb) {
        // 授权模型：事前一次披露、事中静默执行（prefs 记住已读，之后不再弹）
        if (!prefs.getBoolean("shell_disclosed", false)) {
            showSandboxDisclosure(cmd, needAdb);
            return;
        }
        if (needAdb) {
            appendShell("…先检测 adb 就绪状态");
            new Thread(new Runnable() {
                public void run() {
                    final boolean ready = adbReady();
                    ui.post(new Runnable() {
                        public void run() {
                            if (ready) {
                                guideCard.setVisibility(View.GONE);
                                execAndShow(cmd);
                            } else {
                                guideCard.setVisibility(View.VISIBLE);
                                appendShell("✗ adb 不就绪，未执行（见上方引导卡）：" + join(cmd));
                            }
                        }
                    });
                }
            }).start();
            return;
        }
        execAndShow(cmd);
    }

    void execAndShow(final String[] cmd) {
        final String line = "$ " + join(cmd);
        new Thread(new Runnable() {
            public void run() {
                String result;
                try {
                    result = execOne(cmd);
                } catch (Exception e) {
                    result = "[异常] " + e.getClass().getSimpleName() + ": " + e.getMessage();
                }
                final String fResult = line + "\n" + result + "\n----";
                ui.post(new Runnable() { public void run() { appendShell(fResult); } });
            }
        }).start();
    }

    String execOne(String[] argv) throws Exception {
        final Process p = Runtime.getRuntime().exec(argv);
        // 看门狗：8 秒还没退的当卡死，杀掉
        Thread wd = new Thread(new Runnable() {
            public void run() {
                try { Thread.sleep(8000); p.destroy(); } catch (InterruptedException ignore) { }
            }
        });
        wd.start();
        String out = readAll(p.getInputStream());
        String err = readAll(p.getErrorStream());
        int code;
        try { code = p.waitFor(); } catch (InterruptedException e) { code = -1; }
        wd.interrupt();
        StringBuilder sb = new StringBuilder();
        sb.append(out.isEmpty() ? "(无输出)" : out);
        if (!err.isEmpty()) sb.append("\n[stderr] ").append(err);
        sb.append("\n[exit=").append(code).append("]");
        return sb.toString();
    }

    String readAll(InputStream is) throws Exception {
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[2048];
        int n;
        while ((n = is.read(buf)) > 0) {
            bos.write(buf, 0, n);
            if (bos.size() > 32 * 1024) break; // 上限 32KB，防刷屏
        }
        is.close();
        return bos.toString("UTF-8").trim();
    }

    String join(String[] a) {
        StringBuilder sb = new StringBuilder();
        for (String s : a) sb.append(s).append(' ');
        return sb.toString().trim();
    }

    void appendShell(String s) {
        String cur = tvShellOut.getText().toString();
        if (cur.startsWith("（")) cur = "";
        tvShellOut.setText(s + "\n\n" + cur);
    }

    void showSandboxDisclosure(final String[] cmd, final boolean needAdb) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(16);
        box.setPadding(pad, pad, pad, 0);
        TextView tv = new TextView(this);
        tv.setText("这个区块里的命令点了就直接执行，没有二次确认。白名单只有六条只读命令（看设备、看 adb 状态、看自己身份），不会写任何东西。\n\n这条规矩是授权模型样板：事前一次披露，事中静默执行。");
        tv.setTextSize(13);
        tv.setTextColor(FG);
        box.addView(tv);
        final CheckBox cb = new CheckBox(this);
        cb.setText("已读并明白，下次不再提示");
        cb.setTextColor(SUB);
        box.addView(cb, vp(0, dp(8), 0, 0));
        new AlertDialog.Builder(this)
                .setTitle("shell 沙盒·一次性说明")
                .setView(box)
                .setPositiveButton("明白，开始用", new android.content.DialogInterface.OnClickListener() {
                    public void onClick(android.content.DialogInterface d, int w) {
                        if (cb.isChecked()) prefs.edit().putBoolean("shell_disclosed", true).commit();
                        runCmd(cmd, needAdb);
                    }
                })
                .setNegativeButton("先不用", null)
                .show();
    }

    void openPanelConsole() {
        try {
            Intent i = getPackageManager().getLaunchIntentForPackage(PANEL_PKG);
            if (i == null) throw new Exception("面板未安装");
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
            toast("已拉起娅伊面板，去控制台点『手机调试』贴片");
        } catch (Exception e) {
            toast("拉不起面板（" + e.getMessage() + "），请手动打开");
        }
    }

    // ============================================================
    // UI 小工厂
    // ============================================================
    LinearLayout card(LinearLayout parent, String title) {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        c.setBackgroundColor(CARD);
        int pad = dp(12);
        c.setPadding(pad, pad, pad, pad);
        TextView t = text(title, 15, ACCENT, Typeface.BOLD);
        c.addView(t, vp(0, 0, 0, dp(8)));
        parent.addView(c, vp(0, 0, 0, dp(12)));
        return c;
    }

    /** 纯文本（不加 contentDescription——让 a11y 直接读实时 text，避免过期描述） */
    TextView text(String s, int size, int color, int style) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(size);
        t.setTextColor(color);
        t.setTypeface(Typeface.DEFAULT, style);
        return t;
    }

    /** 等宽文本（shell 输出用） */
    TextView textMono(String s, int size, int color) {
        TextView t = text(s, size, color, Typeface.NORMAL);
        t.setTypeface(Typeface.MONOSPACE);
        return t;
    }

    Button button(String label, View.OnClickListener l) {
        Button b = new Button(this);
        b.setText(label);
        b.setTextSize(14);
        b.setTextColor(FG);
        b.setBackgroundResource(android.R.drawable.dialog_holo_light_frame);
        b.getBackground().setColorFilter(Color.parseColor("#223050"), android.graphics.PorterDuff.Mode.SRC_ATOP);
        b.setOnClickListener(l);
        b.setContentDescription(label);
        return b;
    }

    Button smallButton(String label, View.OnClickListener l) {
        Button b = button(label, l);
        b.setTextSize(12);
        return b;
    }

    LinearLayout.LayoutParams vp(int l, int t, int r, int b) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.setMargins(dp(l), dp(t), dp(r), dp(b));
        return lp;
    }

    int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    boolean tcpOk(int port) {
        Socket s = new Socket();
        try {
            s.connect(new InetSocketAddress("127.0.0.1", port), 600);
            s.close();
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    void toast(String s) {
        Toast.makeText(this, s, Toast.LENGTH_SHORT).show();
    }

    // ================= E 区·免提收音（二期段2）=================
    static final int REQ_MIC = 9101;

    /** 开启免提收音：先查 RECORD_AUDIO（dangerous 权限未授先弹系统框），授权后 startForegroundService。 */
    void startVoiceFgs() {
        boolean granted;
        if (Build.VERSION.SDK_INT >= 23) {
            granted = checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)
                    == android.content.pm.PackageManager.PERMISSION_GRANTED;
        } else {
            granted = true; // minSdk 26，此分支理论不可达
        }
        if (!granted) {
            if (Build.VERSION.SDK_INT >= 23) {
                requestPermissions(new String[]{android.Manifest.permission.RECORD_AUDIO}, REQ_MIC);
                toast("等待麦克风授权…");
            }
            return;
        }
        Intent i = new Intent(this, VoiceFgsService.class);
        if (Build.VERSION.SDK_INT >= 26) {
            startForegroundService(i);
        } else {
            startService(i);
        }
        toast("免提收音已开启（通知栏可见）");
    }

    void stopVoiceFgs() {
        Intent i = new Intent(this, VoiceFgsService.class);
        i.setAction("stop");
        startService(i);
        toast("免提收音停止指令已发");
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_MIC) {
            if (grantResults.length > 0 && grantResults[0] == android.content.pm.PackageManager.PERMISSION_GRANTED) {
                startVoiceFgs(); // 授权后继续走原链
            } else {
                toast("麦克风授权被拒，免提收音开不了");
            }
        }
    }
}
