package com.aiyayi.launcher;

import android.content.Context;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileReader;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;

/**
 * 端口身份单一真相源（李浩 2026-12-02 口径："其他和端口相关的显示也不要写死，都从统一口径取"）。
 *
 * 设计：
 *  - ADB 端口=5555（adb 经典 TCP 固定端口，非 DSH 环境端口，集中一处）。
 *  - 面板候选端口=从 panel-port-selftest.json 动态读 + APP 运行约定 fallback（3093 selftest 面板 / 3091 面板 APP）。
 *  - 本环境(self)引擎端口=动态识别：优先问"谁起的面板"——self 面板 /api/status 的
 *    instance.port + self_mode；兜底 APP 自己写的 runtime-url-selftest.json；再兜底
 *    EngineManager.ENGINE_PORT 编译常量。换机器/换端口配置时改一处即可。
 *  - 端口身份表：固定语义端口（3080/3082/3090）集中登记；self 端口动态覆盖成"本环境"。
 *    未登记端口=unknown，绝不猜成"当前"。
 *
 * 只读探活，不写文件、不发敏感数据、不碰迁移执行链。
 */
public final class PortRegistry {
    // ---- adb 经典 TCP 端口（协议固定，非 DSH 环境端口）----
    public static final int ADB_PORT = 5555;
    public static final String ADB_HOST = "127.0.0.1";

    // ---- APP 运行约定 fallback（动态源读不到时才用；集中一处）----
    public static final int SELF_PANEL_FALLBACK = 3093;   // selftest 自家面板（vc53）
    public static final int LEGACY_PANEL_FALLBACK = 3091; // 面板 APP 面板
    public static final int MAIN_ENGINE_FALLBACK = 3090;  // 娅依本体主引擎（生产）

    // ---- 面板端口文件动态源（APP/面板自己写的运行事实）----
    private static final String[] PANEL_PORT_FILES = {
            "/sdcard/1/dsh/panel-port-selftest.json",
            "/storage/emulated/0/1/dsh/panel-port-selftest.json"
    };
    private static final String[] SELF_RUNTIME_FILES = {
            "/sdcard/1/dsh/runtime-url-selftest.json",
            "/storage/emulated/0/1/dsh/runtime-url-selftest.json"
    };

    // self 角色名（唯一特殊标注：UI 据此标"本环境"并跳过作迁移源）。
    // 李浩 2026-12-02 口径：除 self 外不贴任何固定身份标签，扫到谁列谁、非 self 皆可迁移源。
    public static final String ROLE_SELF = "self";
    public static final String ROLE_OTHER = "engine";   // 其它引擎一律这个中性角色，不贴身份标签

    private PortRegistry() {}

    /** 本环境(self)引擎端口——动态识别"谁起的面板取谁作当前"。返回 -1=无法识别。 */
    public static int selfEnginePort(Context ctx) {
        // ① 问 self 面板（动态最权威）：面板 /api/status 的 instance.port + self_mode=true
        for (int p : panelCandidates()) {
            try {
                HttpURLConnection c = (HttpURLConnection)
                        new URL("http://127.0.0.1:" + p + "/api/status").openConnection();
                c.setConnectTimeout(1200);
                c.setReadTimeout(2000);
                int code = c.getResponseCode();
                String body = readAll(code >= 400 ? c.getErrorStream() : c.getInputStream());
                c.disconnect();
                if (code != 200) continue;
                JSONObject st = new JSONObject(body);
                JSONObject inst = st.optJSONObject("instance");
                if (inst != null && inst.optBoolean("self_mode")) {
                    int port = inst.optInt("port", 0);
                    if (port > 1024) return port;   // ★动态取到，直接返回
                }
            } catch (Exception ignore) { }
        }
        // ② APP 自己写的 runtime-url-selftest.json（拉起链写出的 port）
        for (String path : SELF_RUNTIME_FILES) {
            try {
                String s = readFile(path);
                JSONObject o = new JSONObject(s);
                int port = o.optInt("port", 0);
                if (port > 1024) return port;
            } catch (Exception ignore) { }
        }
        // ③ 编译常量兜底（EngineManager 实际拉起端口）
        try { return EngineManager.ENGINE_PORT; } catch (Throwable t) { return -1; }
    }

    /** 面板候选基址（动态端口文件 + fallback），供检测端点遍历——谁 200 用谁。 */
    public static String[] panelBases() {
        List<String> bases = new ArrayList<String>();
        addBase(bases, SELF_PANEL_FALLBACK);   // selftest 自家面板优先
        for (int p : readPanelPorts()) if (p != SELF_PANEL_FALLBACK) addBase(bases, p);
        addBase(bases, LEGACY_PANEL_FALLBACK);
        return bases.toArray(new String[0]);
    }

    private static void addBase(List<String> bases, int port) {
        String b = "http://127.0.0.1:" + port + "/";
        if (!bases.contains(b)) bases.add(b);
    }

    /** 面板候选端口（动态文件优先 + fallback），selfEnginePort 探测用。 */
    private static int[] panelCandidates() {
        List<Integer> ports = new ArrayList<Integer>();
        ports.add(SELF_PANEL_FALLBACK);
        for (int p : readPanelPorts()) if (!ports.contains(p)) ports.add(p);
        int[] out = new int[ports.size()];
        for (int i = 0; i < ports.size(); i++) out[i] = ports.get(i);
        return out;
    }

    private static List<Integer> readPanelPorts() {
        List<Integer> out = new ArrayList<Integer>();
        for (String path : PANEL_PORT_FILES) {
            try {
                JSONObject o = new JSONObject(readFile(path));
                int port = o.optInt("port", 0);
                if (port > 1024) out.add(port);
            } catch (Exception ignore) { }
        }
        return out;
    }

    /**
     * 端口→角色（单一口径，唯一判断=self）：命中动态 self 端口=ROLE_SELF（本环境），
     * 其余一律 ROLE_OTHER（中性"引擎"，不贴 native-official/主引擎等身份标签）。
     * selfPort 由调用方传（避免重复探测）。
     */
    public static String roleOf(String port, int selfPort) {
        if (port == null) return ROLE_OTHER;
        if (selfPort > 1024 && port.equals(String.valueOf(selfPort))) return ROLE_SELF;
        return ROLE_OTHER;
    }

    /** 端口→node_modules 根（单一口径）：3082 旧受管=/opt/dsh2-engine，其余=/opt/dsh。 */
    public static String nodeModulesRootOf(String port) {
        return "3082".equals(port) ? "/opt/dsh2-engine" : "/opt/dsh";
    }

    /** 端口是否迁移源：self 本环境不是源，其余都是（含主引擎 3090）。 */
    public static boolean isMigrationSource(String role) {
        return !ROLE_SELF.equals(role);
    }

    private static String readFile(String path) throws Exception {
        BufferedReader r = new BufferedReader(new FileReader(new File(path)));
        StringBuilder sb = new StringBuilder();
        String line;
        while ((line = r.readLine()) != null) sb.append(line);
        r.close();
        return sb.toString();
    }

    private static String readAll(InputStream in) throws Exception {
        if (in == null) return "";
        java.io.ByteArrayOutputStream b = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
        in.close();
        return b.toString("UTF-8");
    }
}
