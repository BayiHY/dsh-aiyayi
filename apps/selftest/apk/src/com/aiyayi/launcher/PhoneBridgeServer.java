package com.aiyayi.launcher;

import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Process;
import android.system.Os;
import android.system.OsConstants;
import java.io.Closeable;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Semaphore;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * The local bridge (design doc 4.3). Ported from dsh-Go phone/PhoneBridge.kt:51-156/269-277
 * and phone/McpServer.kt:34-110: abstract namespace socket (proot passes abstract addresses
 * through untranslated), per-launch random name, token hello with constant-time compare,
 * SO_PEERCRED same-uid gate, MCP over newline-delimited JSON-RPC.
 *
 * Trust mode (design doc 4.4, user-decided 2026-11-28): read/write/exec verbs run without
 * confirmation by factory default. The three hard lines are enforced here regardless:
 * blacklist deny, SMS/dial confirm, full audit.
 */
public class PhoneBridgeServer {
    static final int MAX_CONNECTIONS = 8;      // PhoneBridge.kt:72
    static final int HELLO_TIMEOUT_MS = 10_000; // PhoneBridge.kt:73
    static final int MAX_LINE = 4 * 1024 * 1024; // PhoneBridge.kt:74
    static final int EXEC_MAX_CMD = 2 * 1024;    // v1 exec cap: 2KB command
    static final int EXEC_MAX_OUT = 64 * 1024;   // v1 exec cap: 64KB output
    static final long EXEC_TIMEOUT_MS = 60_000;  // v1 exec cap: 60s

    private final Context context;
    private final AdbManager adb;
    private volatile LocalServerSocket server;
    private volatile java.net.ServerSocket tcpServer;   // TCP 回退监听（跨 uid proot 读路）
    private volatile int tcpPort = 0;                   // 0=无 TCP 口
    private volatile String token;
    private volatile boolean running = false;
    private final Object openLock = new Object();
    private final HashSet<Closeable> open = new HashSet<>();
    private final Semaphore execSlots = new Semaphore(1); // exec concurrency = 1
    private final AtomicInteger authed = new AtomicInteger();

    public PhoneBridgeServer(Context context, AdbManager adb) {
        this.context = context.getApplicationContext();
        this.adb = adb;
    }

    public synchronized void start() {
        stop();
        token = hex(32);
        String name = "aiyayi.bridge." + hex(8);
        Exception last = null;
        for (int attempt = 0; attempt < 3; attempt++) {
            try {
                server = new LocalServerSocket(name);
                running = true;
                break;
            } catch (Exception e) { last = e; }
        }
        // TCP 回退监听（2026-12-03）：跨 APP abstract socket 会被 SELinux 拦（生产引擎
        // proot uid=10387 连自测桥 uid=10396 的 abstract 端点实测 EACCES，对照生产壳桥
        // 同 uid 可连）。仿 DSH-Go PhoneBridge.withTcp：加 127.0.0.1 随机口监听，
        // bridge.json 带上 tcpPort，跨 uid 的 proot 侧走 TCP 读屏。token 握手照旧。
        try {
            // Android ART 对 v4 地址默认建 dual-stack v6 socket（netstat 显示 ::ffff:127.0.0.1），
            // 实测该形态的 loopback 口 v4 connect 全超时（对照：python AF_INET 的 3081/3093 全通）。
            // 强制 IPv4-only 栈后再 bind（必须在第一个 socket 创建前设）。
            System.setProperty("java.net.preferIPv4Stack", "true");
            tcpServer = new java.net.ServerSocket(0, 8, java.net.InetAddress.getByName("127.0.0.1"));
            tcpPort = tcpServer.getLocalPort();
            Thread tt = new Thread(new Runnable() { @Override public void run() { acceptTcpLoop(); } }, "aiyayi-bridge-accept-tcp");
            tt.setDaemon(true);
            tt.start();
        } catch (Exception e) {
            tcpServer = null; tcpPort = 0;
            AuditLog.write("_bridge", e.getClass().getSimpleName(), "", "tcp-bind-failed", null, 0);
        }
        if (!running) {
            AuditLog.write("_bridge", last == null ? "" : last.getMessage(), "", "bind-failed", null, 0);
            return;
        }
        writeEndpoint(name);
        AuditLog.write("_bridge", "listen @" + name + (tcpPort > 0 ? " tcp:" + tcpPort : ""), "", "listening", null, 0);
        Thread t = new Thread(new Runnable() { @Override public void run() { acceptLoop(); } }, "aiyayi-bridge-accept");
        t.setDaemon(true);
        t.start();
    }

    /** Writes bridge.json (endpoint + token) to proot-readable locations. */
    private void writeEndpoint(String name) {
        Map<String, Object> cfg = new LinkedHashMap<>();
        cfg.put("dshPhone", 1);
        cfg.put("v", 1);
        cfg.put("socket", "@" + name);
        cfg.put("tcpPort", tcpPort > 0 ? Integer.valueOf(tcpPort) : null); // TCP 回退口（跨 uid proot 读路）
        cfg.put("token", token);
        cfg.put("app", "com.aiyayi.yayiselftest"); // selftest 变体
        List<String> written = BridgeConfig.writeAll(context, "bridge.json", Json.write(cfg) + "\n");
        AuditLog.write("_bridge", "bridge.json -> " + written, "", "published", null, 0);
    }

    /** Health status file for proot-side checks (design doc 4.5 #3). */
    public void writeStatus() {
        AdbManager.Status s = adb.status();
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ts", System.currentTimeMillis());
        m.put("connected", s.connected);
        m.put("paired", s.paired);
        m.put("wirelessDebugging", s.wirelessDebugging);
        m.put("lastError", s.lastError);
        m.put("lastAliveTs", s.lastAliveTs);
        m.put("addr", s.addr); // v0.4.3：已连接端点 host:port（未配对/未连接也照常落盘）
        m.put("bridgeRunning", running);
        BridgeConfig.writeAll(context, "status.json", Json.write(m) + "\n");
    }

    public synchronized void stop() {
        running = false;
        LocalServerSocket s = server;
        server = null;
        if (s != null) {
            try { Os.shutdown(s.getFileDescriptor(), OsConstants.SHUT_RDWR); } catch (Exception ignore) {}
            try { s.close(); } catch (Exception ignore) {}
        }
        java.net.ServerSocket ts = tcpServer;
        tcpServer = null; tcpPort = 0;
        if (ts != null) { try { ts.close(); } catch (Exception ignore) {} }
        synchronized (openLock) {
            for (Closeable c : open) { try { c.close(); } catch (Exception ignore) {} }
            open.clear();
        }
    }

    /** TCP 回退 accept 循环：与 abstract 同一握手（token hello）+ 同一 serve 逻辑。
     *  不做 uid 闸（TCP 无 PEERCRED；token 即全部信任边界，照 PhoneBridge.kt acceptTcp 口径）。 */
    private void acceptTcpLoop() {
        while (running) {
            java.net.Socket sock;
            try {
                sock = tcpServer.accept();
            } catch (Exception e) {
                if (running) sleepQuiet(200);
                return;
            }
            if (!running) { try { sock.close(); } catch (Exception ignore) {} return; }
            Thread t = new Thread(new Runnable() {
                @Override public void run() { serveTcp(sock, token); }
            }, "aiyayi-bridge-tcp-conn");
            t.setDaemon(true);
            t.start();
        }
    }

    private void serveTcp(java.net.Socket sock, String tok) {
        synchronized (openLock) { open.add(sock); }
        try {
            sock.setSoTimeout(HELLO_TIMEOUT_MS);
            InputStream in = sock.getInputStream();
            OutputStream out = sock.getOutputStream();
            String hello = readLine(in, MAX_LINE);
            if (!helloOk(hello, tok)) {
                AuditLog.write("_bridge", "bad hello(tcp)", "", "denied-token", null, 0);
                try { sock.close(); } catch (Exception ignore) {}
                return;
            }
            authed.incrementAndGet();
            sock.setSoTimeout(0);
            out.write((Json.write(map("ok", true, "server", "aiyayi-panel", "rev", 1)) + "\n").getBytes("UTF-8"));
            out.flush();
            while (running) {
                String line = readLine(in, MAX_LINE);
                if (line == null) break;
                String reply = dispatch(line);
                if (reply != null) {
                    out.write((reply + "\n").getBytes("UTF-8"));
                    out.flush();
                }
            }
        } catch (Exception e) {
            AuditLog.write("_bridge", e.getClass().getSimpleName(), "", "conn-error-tcp", null, 0);
        } finally {
            synchronized (openLock) { open.remove(sock); }
            try { sock.close(); } catch (Exception ignore) {}
        }
    }

    public boolean isRunning() { return running; }

    private void acceptLoop() {
        while (running) {
            LocalSocket sock;
            try {
                sock = server.accept();
            } catch (Exception e) {
                if (running) sleepQuiet(200);
                return;
            }
            if (!running) { closeQuiet(sock); return; }
            // SO_PEERCRED same-uid gate (PhoneBridge.kt:150-152): anything inside our own
            // rootfs shares our uid and passes by design; other apps are refused.
            int uid;
            try { uid = sock.getPeerCredentials().getUid(); }
            catch (Exception e) { uid = -1; }
            if (uid != Process.myUid()) {
                AuditLog.write("_bridge", "uid=" + uid, "", "denied-uid", null, 0);
                closeQuiet(sock);
                continue;
            }
            Thread t = new Thread(new Runnable() {
                @Override public void run() { serve(sock, token); }
            }, "aiyayi-bridge-conn");
            t.setDaemon(true);
            t.start();
        }
    }

    private void serve(LocalSocket sock, String tok) {
        synchronized (openLock) { open.add(sock); }
        try {
            sock.setSoTimeout(HELLO_TIMEOUT_MS);
            InputStream in = sock.getInputStream();
            OutputStream out = sock.getOutputStream();
            String hello = readLine(in, MAX_LINE);
            if (!helloOk(hello, tok)) {
                AuditLog.write("_bridge", "bad hello", "", "denied-token", null, 0);
                closeQuiet(sock);
                return;
            }
            authed.incrementAndGet();
            sock.setSoTimeout(0);
            out.write((Json.write(map("ok", true, "server", "aiyayi-panel", "rev", 1)) + "\n").getBytes("UTF-8"));
            out.flush();
            while (running) {
                String line = readLine(in, MAX_LINE);
                if (line == null) break;
                String reply = dispatch(line);
                if (reply != null) {
                    out.write((reply + "\n").getBytes("UTF-8"));
                    out.flush();
                }
            }
        } catch (Exception e) {
            AuditLog.write("_bridge", e.getClass().getSimpleName(), "", "conn-error", null, 0);
        } finally {
            synchronized (openLock) { open.remove(sock); }
            closeQuiet(sock);
        }
    }

    /** MCP-style dispatch (McpServer.kt:34-110): initialize/ping/tools/list/tools/call. */
    private String dispatch(String line) {
        if (line == null || line.trim().isEmpty()) return null;
        Map<?, ?> msg;
        try {
            Object o = Json.parse(line);
            msg = o instanceof Map ? (Map<?, ?>) o : null;
        } catch (Exception e) {
            return err(null, -32700, "Parse error");
        }
        if (msg == null) return err(null, -32600, "Invalid Request");
        boolean hasId = msg.containsKey("id");
        Object id = msg.get("id");
        String method = (String) msg.get("method");
        if (method == null) return null; // response/notification: ignore
        if (!hasId) return null;
        Map<?, ?> params = msg.get("params") instanceof Map ? (Map<?, ?>) msg.get("params") : new LinkedHashMap<>();
        if ("initialize".equals(method)) {
            Map<String, Object> r = new LinkedHashMap<>();
            r.put("protocolVersion", "2024-11-05");
            Map<String, Object> info = new LinkedHashMap<>();
            info.put("name", "aiyayi-panel");
            info.put("version", "0.2");
            r.put("serverInfo", info);
            // vc58/59 bridge fix ①（port from vc58/59, evidence: 12-01 02:33 台账 + dsh-mcp-client
            // lib/index.js L1344 `getServerCapabilities()?.tools !== void 0` 才发 tools/list）：
            // 空 capabilities → mcp-client 静默注册 0 工具。必须声明 tools 能力位。
            Map<String, Object> toolsCap = new LinkedHashMap<>();
            toolsCap.put("listChanged", false);
            Map<String, Object> caps = new LinkedHashMap<>();
            caps.put("tools", toolsCap);
            r.put("capabilities", caps);
            return result(id, r);
        }
        if ("ping".equals(method)) return result(id, new LinkedHashMap());
        if ("tools/list".equals(method)) return result(id, map("tools", toolList()));
        if ("tools/call".equals(method)) {
            String name = Json.str((Map<?, ?>) params, "name");
            if (name == null) return err(id, -32602, "tools/call needs a name");
            Map<?, ?> args = params.get("arguments") instanceof Map
                    ? (Map<?, ?>) params.get("arguments") : new LinkedHashMap();
            return runVerb(id, name, args);
        }
        return err(id, -32601, "Method not found");
    }


    /** Runs one verb with the three hard lines enforced. */
    private String runVerb(Object id, String name, Map<?, ?> args) {
        long verbStart = System.currentTimeMillis();
        String caller = Json.str((Map<?, ?>) args, "callerSession");
        if (caller == null) caller = "";
        String decision = "allowed";
        Integer exitCode = null;
        Map<String, Object> payload = new LinkedHashMap<>();
        try {
            // ============ READ_ONLY 政策闸（2026-12-03 李浩拍板：撤抢屏操作能力） ============
            // 撤的：type/scroll/key/tap_xy/collect（手势/按键注入=会操纵实体屏前台，
            //   与「勿扰=只看不动手」冲突；操作一律走纯后端：面板 HTTP API/深链/勿扰屏）。
            // 留的：screen（读屏快照，含可选截图）——我们与 lead 一起看。
            // vc15 钉①：tap 从拒绝名单移出——修「ok:true 静默落空」语义洞：A11yService.tap
            //   改坐标优先（快照 bounds 中心 gestureTap=真实触点）+ACTION_CLICK 兜底，
            //   注入面收敛到「单点 bounds 中心」一处（type/scroll/key/tap_xy 仍在拒绝名单）。
            // dial/sms.send 本就有 ConfirmGate 用户确认在前，维持原语义（等于仍需真人点头）。
            if ("type".equals(name) || "scroll".equals(name)
                    || "key".equals(name) || "tap_xy".equals(name) || "collect".equals(name)) {
                decision = "denied-readonly-policy";
                payload.put("ok", false);
                payload.put("error", "READ_ONLY 模式：注入类动词已撤（2026-12-03 拍板）。"
                        + "读屏用 screen；操作走纯后端（HTTP API/aiyayi:// 深链/勿扰屏）");
                AuditLog.write(name, argsString(args), caller, decision, exitCode,
                        System.currentTimeMillis() - verbStart);
                return result(id, payload);
            }
            switch (name) {
                case "probe":
                    payload.put("ok", true);
                    payload.put("rev", 1);
                    payload.put("ts", System.currentTimeMillis());
                    break;
                case "status": {
                    AdbManager.Status s = adb.status();
                    payload.put("paired", s.paired);
                    payload.put("connected", s.connected);
                    payload.put("wirelessDebugging", s.wirelessDebugging);
                    payload.put("lastError", s.lastError);
                    payload.put("bridgeRunning", running);
                    payload.put("execQueue", execSlots.availablePermits() == 0);
                    break;
                }
                case "exec": {
                    String cmd = Json.str((Map<?, ?>) args, "cmd");
                    if (cmd == null || cmd.isEmpty()) { decision = "denied-args"; break; }
                    if (cmd.length() > EXEC_MAX_CMD) { decision = "denied-limit"; break; }
                    String hit = Blacklist.firstHitInText(context, cmd);
                    if (hit != null) { decision = "denied-blacklist:" + hit; break; }
                    if (!adb.status().connected) { decision = "denied-not-connected"; break; }
                    boolean got = false;
                    try { execSlots.acquire(); got = true; } catch (InterruptedException e) { /* fall */ }
                    if (!got) { decision = "denied-busy"; break; }
                    try {
                        String out = adb.shell(cmd, EXEC_TIMEOUT_MS);
                        if (out.length() > EXEC_MAX_OUT) out = out.substring(0, EXEC_MAX_OUT);
                        payload.put("output", out);
                        exitCode = 0;
                    } catch (Exception e) {
                        decision = "error";
                        payload.put("error", e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
                    } finally {
                        execSlots.release();
                    }
                    break;
                }
                case "audit.tail": {
                    int n = clamp(Json.intOf((Map<?, ?>) args, "n"), 1, 500);
                    List<String> lines = AuditLog.tail(n);
                    payload.put("lines", lines);
                    break;
                }
                case "audit.query": {
                    Map<?, ?> a = args;
                    int limit = clamp(Json.intOf((Map<?, ?>) a, "limit"), 1, 500);
                    payload.put("lines", AuditLog.query(Json.str((Map<?, ?>) a, "verb"),
                            Json.str((Map<?, ?>) a, "decision"), limit));
                    break;
                }
                case "audit.stats":
                    payload.putAll(AuditLog.stats());
                    break;
                case "apps": {
                    if (!adb.status().connected) { decision = "denied-not-connected"; break; }
                    String out = adb.shell("pm list packages -3", 15_000);
                    java.util.ArrayList<String> pkgs = new java.util.ArrayList<>();
                    for (String l : out.split("\n")) {
                        l = l.trim();
                        if (l.startsWith("package:")) pkgs.add(l.substring(8));
                    }
                    payload.put("packages", pkgs);
                    break;
                }
                case "pkg.foreground": {
                    if (!adb.status().connected) { decision = "denied-not-connected"; break; }
                    String out = adb.shell("dumpsys activity activities | grep -E 'topResumedActivity|mResumedActivity' | head -2", 15_000);
                    payload.put("output", out.trim());
                    break;
                }
                case "screen.size": {
                    if (!adb.status().connected) { decision = "denied-not-connected"; break; }
                    payload.put("output", adb.shell("wm size", 15_000).trim());
                    break;
                }
                case "notify": {
                    String title = Json.str((Map<?, ?>) args, "title");
                    String text = Json.str((Map<?, ?>) args, "text");
                    postNotification(title == null ? "娅伊面板" : title, text == null ? "" : text);
                    payload.put("ok", true);
                    break;
                }
                // ==================== v0.5.2 mcp__phone__* 对表：非无障碍系 ====================
                case "open": {
                    String app = Json.str((Map<?, ?>) args, "app");
                    String url = Json.str((Map<?, ?>) args, "url");
                    try {
                        Intent i;
                        if (url != null && !url.isEmpty()) {
                            i = new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url));
                        } else if (app != null && !app.isEmpty()) {
                            i = context.getPackageManager().getLaunchIntentForPackage(
                                    app.contains(".") ? app : guessPackage(app));
                            if (i == null) { decision = "error"; payload.put("error", "找不到应用 " + app); break; }
                        } else { decision = "denied-args"; break; }
                        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        context.startActivity(i);
                        payload.put("ok", true);
                    } catch (Exception e) {
                        decision = "error"; payload.put("error", e.getClass().getSimpleName());
                    }
                    break;
                }
                case "intent": {
                    payload.putAll(handleIntent(args));
                    if (!payload.containsKey("ok") && !payload.containsKey("error")) decision = "denied-args";
                    else if (payload.containsKey("error")) decision = "error";
                    break;
                }
                case "sms.send": {
                    // Hard line #2: lightweight confirm, 10s timeout = deny, cannot be switched off.
                    String to = Json.str((Map<?, ?>) args, "to");
                    String text = Json.str((Map<?, ?>) args, "text");
                    if (to == null || text == null) { decision = "denied-args"; break; }
                    decision = ConfirmGate.ask(context, "SMS 发送", to + " : " + text)
                            ? "allowed" : "denied-confirm-timeout";
                    if ("allowed".equals(decision)) {
                        adb.shell("service call isms 7 s16 \"" + to + "\" s16 \"" + text.replace("\"", "'") + "\" s16 null s16 null", 15_000);
                        payload.put("ok", true);
                        payload.put("note", "sent via isms transaction; verify on device");
                    }
                    break;
                }
                case "dial": {
                    String number = Json.str((Map<?, ?>) args, "number");
                    if (number == null) { decision = "denied-args"; break; }
                    decision = ConfirmGate.ask(context, "拨号", number)
                            ? "allowed" : "denied-confirm-timeout";
                    if ("allowed".equals(decision)) {
                        adb.shell("am start -a android.intent.action.CALL -d tel:" + number, 15_000);
                        payload.put("ok", true);
                    }
                    break;
                }
                // ==================== v0.5.2 mcp__phone__* 对表动词 ====================
                case "screen": {
                    AiyayiA11yService a = AiyayiA11yService.get();
                    if (a == null) { decision = "denied-a11y-off";
                        payload.put("error", "无障碍服务未启用（设置→无障碍→娅伊面板）"); break; }
                    payload.putAll(a.screen(
                            Boolean.parseBoolean(String.valueOf(args.get("detail"))),
                            Boolean.parseBoolean(String.valueOf(args.get("image")))));
                    break;
                }
                // vc15 钉①：tap 语义洞修复——坐标优先+how 字段（实现全在 AiyayiA11yService.tap）
            case "tap": {
                    AiyayiA11yService a = AiyayiA11yService.get();
                    if (a == null) { decision = "denied-a11y-off";
                        payload.put("error", "无障碍服务未启用"); break; }
                    Integer eid = Json.intOf((Map<?, ?>) args, "id");
                    if (eid == null) { decision = "denied-args"; break; }
                    payload.putAll(a.tap(Json.str((Map<?, ?>) args, "screen"),
                            eid, Boolean.parseBoolean(String.valueOf(args.get("long")))));
                    break;
                }
                case "type": {
                    AiyayiA11yService a = AiyayiA11yService.get();
                    if (a == null) { decision = "denied-a11y-off";
                        payload.put("error", "无障碍服务未启用"); break; }
                    Integer eid = Json.intOf((Map<?, ?>) args, "id");
                    String text = Json.str((Map<?, ?>) args, "text");
                    if (eid == null || text == null) { decision = "denied-args"; break; }
                    payload.putAll(a.type(Json.str((Map<?, ?>) args, "screen"), eid, text,
                            Boolean.parseBoolean(String.valueOf(args.get("submit")))));
                    break;
                }
                case "scroll": {
                    AiyayiA11yService a = AiyayiA11yService.get();
                    if (a == null) { decision = "denied-a11y-off";
                        payload.put("error", "无障碍服务未启用"); break; }
                    String dir = Json.str((Map<?, ?>) args, "direction");
                    if (dir == null) { decision = "denied-args"; break; }
                    payload.putAll(a.scroll(Json.str((Map<?, ?>) args, "screen"),
                            Json.intOf((Map<?, ?>) args, "id"), dir));
                    break;
                }
                case "key": {
                    AiyayiA11yService a = AiyayiA11yService.get();
                    if (a == null) { decision = "denied-a11y-off";
                        payload.put("error", "无障碍服务未启用"); break; }
                    String k = Json.str((Map<?, ?>) args, "key");
                    if (k == null) { decision = "denied-args"; break; }
                    payload.putAll(a.key(k));
                    break;
                }
                case "collect": {
                    AiyayiA11yService a = AiyayiA11yService.get();
                    if (a == null) { decision = "denied-a11y-off";
                        payload.put("error", "无障碍服务未启用"); break; }
                    Integer listId = Json.intOf((Map<?, ?>) args, "list");
                    if (listId == null) { decision = "denied-args"; break; }
                    Integer mp = Json.intOf((Map<?, ?>) args, "max_pages");
                    payload.putAll(a.collect(Json.str((Map<?, ?>) args, "screen"), listId,
                            mp == null ? 10 : mp, Json.str((Map<?, ?>) args, "until")));
                    break;
                }
                case "tap_xy": {
                    AiyayiA11yService a = AiyayiA11yService.get();
                    if (a == null) { decision = "denied-a11y-off";
                        payload.put("error", "无障碍服务未启用"); break; }
                    Integer x = Json.intOf((Map<?, ?>) args, "x");
                    Integer y = Json.intOf((Map<?, ?>) args, "y");
                    if (x == null || y == null) { decision = "denied-args"; break; }
                    String action = Json.str((Map<?, ?>) args, "action");
                    boolean ok;
                    if ("swipe".equals(action)) {
                        Integer x2 = Json.intOf((Map<?, ?>) args, "x2");
                        Integer y2 = Json.intOf((Map<?, ?>) args, "y2");
                        Integer dur = Json.intOf((Map<?, ?>) args, "duration_ms");
                        ok = x2 != null && y2 != null
                                && a.gestureSwipe(x, y, x2, y2, dur == null ? 400 : dur);
                    } else if ("long".equals(action)) {
                        ok = a.gestureTap(x, y, 600);
                    } else {
                        ok = a.gestureTap(x, y, 60);
                    }
                    payload.put("ok", ok);
                    payload.put("x", x); payload.put("y", y);
                    if (!ok) payload.put("error", "手势未生效");
                    break;
                }
                case "handoff": {
                    // 敏感步骤交还用户：发一条显眼通知（用户拿起手机即见）
                    String reason = Json.str((Map<?, ?>) args, "reason");
                    postNotification("需要你接手", reason == null ? "请到手机上查看" : reason);
                    payload.put("ok", true);
                    payload.put("note", "已通知用户接手，等待其完成");
                    break;
                }
                case "clipboard": {
                    Boolean get = args.get("get") instanceof Boolean ? (Boolean) args.get("get") : null;
                    String set = Json.str((Map<?, ?>) args, "set");
                    android.content.ClipboardManager cm = (android.content.ClipboardManager)
                            context.getSystemService(Context.CLIPBOARD_SERVICE);
                    if (Boolean.TRUE.equals(get)) {
                        android.content.ClipData c = cm.getPrimaryClip();
                        String v = c != null && c.getItemCount() > 0 && c.getItemAt(0).getText() != null
                                ? c.getItemAt(0).getText().toString() : "";
                        payload.put("text", v);
                    } else if (set != null) {
                        cm.setPrimaryClip(android.content.ClipData.newPlainText("aiyayi", set));
                        payload.put("ok", true);
                    } else { decision = "denied-args"; }
                    break;
                }
                case "notify2": { // 内部转发（mcp notify 已在上面自有 case 处理，形状一致）
                    break;
                }
                case "calendar_list": {
                    payload.put("ok", false);
                    payload.put("error", "calendar_list 待后续批（B 批计划：日历只读）");
                    break;
                }
                case "shadow_display": {
                    // 影子屏开关（vc14，SHADOWBTN 侦察报告 §四 路线 A）：系统级 overlay_display_devices
                    // 模拟辅助显示（MIUI 半透明悬浮小窗），与 VirtualScreenManager 勿扰屏两套机制，勿混。
                    // 常规动词路径：settings put/get 走 AdbManager.shell，无 ConfirmGate（非支付/发送/删除类）。
                    // 注意与 exec 通道（trust 直通）无关——exec 通道本轮不动、只留档。
                    String mode = Json.str((Map<?, ?>) args, "mode");
                    if (mode == null || mode.isEmpty()) mode = "query"; // 无参=查询态
                    final String KEY = "overlay_display_devices";
                    if (!"on".equals(mode) && !"off".equals(mode) && !"query".equals(mode)) {
                        decision = "denied-args";
                        payload.put("ok", false);
                        payload.put("error", "mode 仅支持 on/off/query（缺省= query）");
                        break;
                    }
                    if (!adb.status().connected) {
                        // APP 自带 adb 栈未连（侦察 19:59 实测态）：同步连一把（wantConnection 闸
                        // 内，不绕包名白名单）；连不上如实返回，不静默。
                        decision = "denied-not-connected";
                        boolean c = adb.connectOnce();
                        if (!c) {
                            payload.put("ok", false);
                            payload.put("error", "APP 自带 adb 未连接（请到面板 ADB 页连上）: "
                                    + adb.status().lastError);
                            break;
                        }
                        decision = "allowed";
                    }
                    String before = adb.shell("settings get global " + KEY, 15_000).trim();
                    String after = before;
                    boolean changed = false;
                    String did;
                    if ("query".equals(mode)) {
                        did = "查询影子屏（settings get global " + KEY + "），未改动";
                    } else if ("on".equals(mode)) {
                        if (!before.isEmpty() && !"null".equals(before)) {
                            // 幂等（简报口径）：get 已非空则不重复写，也避免覆写别人的 overlay 值
                            did = "影子屏已在（" + before + "），未重复写入";
                        } else {
                            String raw = adb.shell(
                                    "settings put global " + KEY + " 1280x720/160", 15_000);
                            after = adb.shell("settings get global " + KEY, 15_000).trim();
                            changed = true;
                            did = "已执行 settings put global " + KEY
                                    + "=1280x720/160（开影子屏：1280x720/160 模拟辅助显示）";
                            payload.put("raw", raw);
                        }
                    } else { // off
                        if (before.isEmpty() || "null".equals(before)) {
                            // 幂等：已无影子屏，不重复清
                            did = "已无影子屏（" + KEY + " 为空），无需清空";
                        } else {
                            String raw = adb.shell(
                                    "settings put global " + KEY + " \"\"", 15_000);
                            after = adb.shell("settings get global " + KEY, 15_000).trim();
                            changed = true;
                            did = "已执行 settings put global " + KEY
                                    + "=\"\"（关影子屏：清空 overlay_display_devices）";
                            payload.put("raw", raw);
                        }
                    }
                    payload.put("ok", true);
                    payload.put("mode", mode);
                    payload.put("before", before);
                    payload.put("after", after);
                    payload.put("changed", changed);
                    payload.put("did", did);
                    break;
                }
                case "android_shell": {
                    // vc14 补接线（SHADOWBTN 侦察 §二：tools/list 广播了 16 全功能动词但路由漏
                    // case，→ denied-unknown-verb）。转发 AdbManager.shell，与既有动词同确认策略：
                    // 照 exec 分支走 Blacklist 硬线，无 ConfirmGate（trust mode 口径，非支付/发送类）。
                    String cmd = Json.str((Map<?, ?>) args, "command");
                    if (cmd == null || cmd.isEmpty()) { decision = "denied-args"; break; }
                    String hit = Blacklist.firstHitInText(context, cmd);
                    if (hit != null) { decision = "denied-blacklist:" + hit; break; }
                    if (!adb.status().connected) { decision = "denied-not-connected"; break; }
                    boolean got = false;
                    try { execSlots.acquire(); got = true; } catch (InterruptedException e) { /* fall */ }
                    if (!got) { decision = "denied-busy"; break; }
                    try {
                        Integer to = Json.intOf((Map<?, ?>) args, "timeout_ms");
                        long timeout = to == null ? EXEC_TIMEOUT_MS
                                : Math.max(1000, Math.min(300_000, to));
                        String out = adb.shell(cmd, timeout);
                        if (out.length() > EXEC_MAX_OUT) out = out.substring(0, EXEC_MAX_OUT);
                        payload.put("output", out);
                        exitCode = 0;
                    } catch (Exception e) {
                        decision = "error";
                        payload.put("error", e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
                    } finally {
                        execSlots.release();
                    }
                    break;
                }
                case "diagnostics": {
                    payload.put("ok", false);
                    payload.put("error", "diagnostics 待后续批（本 APP 无对应白名单段）");
                    break;
                }
                default:
                    decision = "denied-unknown-verb";
            }
        } catch (Exception e) {
            decision = "error:" + e.getClass().getSimpleName();
            payload.put("error", e.getMessage() == null ? decision : e.getMessage());
        }
        long dur = System.currentTimeMillis() - verbStart;
        AuditLog.write(name, argsString(args), caller, decision, exitCode, dur);
        Map<String, Object> content = new LinkedHashMap<>();
        content.put("decision", decision);
        content.putAll(payload);
        java.util.ArrayList<Map<String, Object>> arr = new java.util.ArrayList<>();
        Map<String, Object> textBlock = new LinkedHashMap<>();
        textBlock.put("type", "text");
        textBlock.put("text", Json.write(content));
        arr.add(textBlock);
        Map<String, Object> r = new LinkedHashMap<>();
        r.put("content", arr);
        return result(id, r);
    }

    private static int clamp(Integer v, int min, int max) {
        if (v == null) return min;
        return Math.max(min, Math.min(max, v));
    }

    /** app 名 → 包名猜测（"settings"→com.android.settings 等；精确包名直接过）。 */
    private static String guessPackage(String name) {
        if ("settings".equalsIgnoreCase(name)) return "com.android.settings";
        return name; // 原样再试（getLaunchIntentForPackage 自己判失败）
    }

    /** intent 动词：8 类事务的系统意图直发（协议对表 mcp__phone__intent）。 */
    private Map<String, Object> handleIntent(Map<?, ?> a) {
        Map<String, Object> out = new LinkedHashMap<>();
        try {
            String kind = Json.str(a, "kind");
            android.content.Intent i = null;
            if ("alarm".equals(kind)) {
                Integer h = Json.intOf(a, "hour"), m = Json.intOf(a, "minute");
                if (h == null || m == null) { out.put("error", "alarm 需要 hour/minute"); return out; }
                i = new Intent(android.provider.AlarmClock.ACTION_SET_ALARM)
                        .putExtra(android.provider.AlarmClock.EXTRA_HOUR, h)
                        .putExtra(android.provider.AlarmClock.EXTRA_MINUTES, m)
                        .putExtra(android.provider.AlarmClock.EXTRA_SKIP_UI, true);
                String msg = Json.str(a, "message");
                if (msg != null) i.putExtra(android.provider.AlarmClock.EXTRA_MESSAGE, msg);
                List<?> days = a.get("days") instanceof List ? (List<?>) a.get("days") : null;
                if (days != null && !days.isEmpty()) {
                    java.util.ArrayList<Integer> conv = new java.util.ArrayList<>();
                    for (Object d : days) conv.add((int) Double.parseDouble(String.valueOf(d)) - 1);
                    i.putExtra(android.provider.AlarmClock.EXTRA_DAYS, conv);
                }
            } else if ("timer".equals(kind)) {
                Integer sec = Json.intOf(a, "seconds");
                if (sec == null) { out.put("error", "timer 需要 seconds"); return out; }
                i = new Intent(android.provider.AlarmClock.ACTION_SET_TIMER)
                        .putExtra(android.provider.AlarmClock.EXTRA_LENGTH, sec)
                        .putExtra(android.provider.AlarmClock.EXTRA_SKIP_UI, true);
                String msg = Json.str(a, "message");
                if (msg != null) i.putExtra(android.provider.AlarmClock.EXTRA_MESSAGE, msg);
            } else if ("dial".equals(kind)) {
                String num = Json.str(a, "number");
                if (num == null) { out.put("error", "dial 需要 number"); return out; }
                i = new Intent(Intent.ACTION_DIAL, android.net.Uri.parse("tel:" + num));
            } else if ("sms_draft".equals(kind)) {
                String num = Json.str(a, "number");
                String text = Json.str(a, "text");
                i = new Intent(Intent.ACTION_SENDTO, android.net.Uri.parse("smsto:"
                        + (num == null ? "" : num)))
                        .putExtra("sms_body", text == null ? "" : text);
            } else if ("share".equals(kind)) {
                String text = Json.str(a, "text");
                if (text == null) { out.put("error", "share 需要 text"); return out; }
                i = new Intent(Intent.ACTION_SEND)
                        .setType("text/plain")
                        .putExtra(Intent.EXTRA_TEXT, text);
                String app = Json.str(a, "app");
                if (app != null) i.setPackage(app.contains(".") ? app : guessPackage(app));
                else i = Intent.createChooser(i, "分享");
            } else if ("navigate".equals(kind)) {
                String dest = Json.str(a, "destination");
                Double lat = a.get("lat") instanceof Number ? ((Number) a.get("lat")).doubleValue() : null;
                Double lng = a.get("lng") instanceof Number ? ((Number) a.get("lng")).doubleValue() : null;
                String geo = (lat != null && lng != null)
                        ? "geo:" + lat + "," + lng : "geo:0,0?q=" + java.net.URLEncoder.encode(
                                dest == null ? "" : dest, "UTF-8");
                String map = Json.str(a, "map");
                i = new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(geo));
                if ("amap".equals(map)) i.setPackage("com.autonavi.minimap");
                else if ("baidu".equals(map)) i.setPackage("com.baidu.BaiduMap");
            } else if ("settings".equals(kind)) {
                String page = Json.str(a, "page");
                String act = "android.settings." + ("app_notifications".equals(page)
                        ? "APP_NOTIFICATION_SETTINGS" : page == null ? "SETTINGS"
                        : page.toUpperCase(java.util.Locale.US) + "_SETTINGS");
                i = new Intent(act);
                String app = Json.str(a, "app");
                if (app != null && app.contains(".")) i.putExtra("android.provider.extra.APP_PACKAGE", app);
            } else if ("calendar".equals(kind)) {
                // 日历写入走 CalendarContract 内容器（begin/end/all_day/title/location/description）
                String title = Json.str(a, "title");
                if (title == null) { out.put("error", "calendar 需要 title"); return out; }
                String begin = Json.str(a, "begin");
                long start = parseTime(begin);
                if (start < 0) { out.put("error", "calendar begin 格式无法解析"); return out; }
                long end = parseTime(Json.str(a, "end"));
                if (end < 0) end = start + 3600_000L;
                boolean allDay = Boolean.parseBoolean(String.valueOf(a.get("all_day")));
                android.content.ContentValues cv = new android.content.ContentValues();
                cv.put(android.provider.CalendarContract.Events.CALENDAR_ID, 1);
                cv.put(android.provider.CalendarContract.Events.TITLE, title);
                cv.put(android.provider.CalendarContract.Events.DTSTART, start);
                cv.put(android.provider.CalendarContract.Events.DTEND, end);
                cv.put(android.provider.CalendarContract.Events.ALL_DAY, allDay ? 1 : 0);
                cv.put(android.provider.CalendarContract.Events.EVENT_TIMEZONE,
                        java.util.TimeZone.getDefault().getID());
                String loc = Json.str(a, "location");
                if (loc != null) cv.put(android.provider.CalendarContract.Events.EVENT_LOCATION, loc);
                String desc = Json.str(a, "description");
                if (desc != null) cv.put(android.provider.CalendarContract.Events.DESCRIPTION, desc);
                try {
                    context.getContentResolver().insert(
                            android.provider.CalendarContract.Events.CONTENT_URI, cv);
                    out.put("ok", true);
                    out.put("note", "已写入系统日历");
                } catch (Exception e) {
                    // 无日历权限时退 intent 草稿（不静默失败）
                    i = new Intent(Intent.ACTION_INSERT)
                            .setData(android.provider.CalendarContract.Events.CONTENT_URI)
                            .putExtra(android.provider.CalendarContract.Events.TITLE, title)
                            .putExtra(android.provider.CalendarContract.Events.EVENT_LOCATION, loc);
                    context.startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                    out.put("ok", true);
                    out.put("note", "直写被拒（无日历权限），已转日历编辑页草稿");
                }
                return out;
            } else {
                out.put("error", "未知事务类型 " + kind);
                return out;
            }
            if (i != null) {
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(i);
                out.put("ok", true);
                out.put("kind", kind);
            }
        } catch (Exception e) {
            out.put("error", e.getClass().getSimpleName()
                    + (e.getMessage() == null ? "" : ": " + e.getMessage()));
        }
        return out;
    }

    /** "2026-10-24T19:00"（本地时区）/"2026-10-24"（全天）→ epoch ms；解析失败 -1。 */
    private static long parseTime(String s) {
        if (s == null || s.isEmpty()) return -1;
        try {
            if (s.length() == 10) {
                return new java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.US)
                        .parse(s).getTime();
            }
            return new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm", java.util.Locale.US)
                    .parse(s).getTime();
        } catch (Exception e) { return -1; }
    }

    private static String argsString(Map<?, ?> args) {
        try { return Json.write(args); } catch (Exception e) { return "?"; }
    }

    private void postNotification(String title, String text) {
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        Notification.Builder b;
        if (android.os.Build.VERSION.SDK_INT >= 26) {
            android.app.NotificationChannel ch = new android.app.NotificationChannel(
                    "bridge", "娅伊面板", NotificationManager.IMPORTANCE_DEFAULT);
            nm.createNotificationChannel(ch);
            b = new Notification.Builder(context, "bridge");
        } else b = new Notification.Builder(context);
        nm.notify(0x5241, b.setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle(title).setContentText(text).build());
    }

    /** MCP 工具清单（v0.5.2）：与插件 aiyayi-phone 面对的 mcp__phone__* 16 工具逐一对表
     *  （协议来源=活桥黑盒 tools/list 捕获，存档 /tmp/bridge_tools_full.json）——
     *  名称/参数/枚举值一致，proot 侧 mcp__phone__* 零改动换桥。
     *  保留 v1 自有动词（probe/status/exec/audit.*）并行，老客户端不断。 */
    private static java.util.List<Map<String, Object>> toolList() {
        String[][] defs = {
            // name, description 摘要, properties JSON
            {"android_shell", "本机 Android sh 命令（每条原生确认）",
             "{\"command\":{\"type\":\"string\"},\"timeout_ms\":{\"type\":\"integer\"}}", "[\"command\"]"},
            {"apps", "列出本机应用（名称·包名）", "{\"query\":{\"type\":\"string\"}}", "[]"},
            {"open", "打开应用或链接（app/url 二选一）",
             "{\"app\":{\"type\":\"string\"},\"url\":{\"type\":\"string\"},\"background\":{\"type\":\"boolean\"}}", "[]"},
            {"intent", "系统意图事务：alarm/timer/calendar/dial/sms_draft/share/navigate/settings",
             "{\"kind\":{\"type\":\"string\",\"enum\":[\"alarm\",\"timer\",\"calendar\",\"dial\",\"sms_draft\",\"share\",\"navigate\",\"settings\"]},"
            +"\"hour\":{\"type\":\"integer\"},\"minute\":{\"type\":\"integer\"},\"days\":{\"type\":\"array\",\"items\":{\"type\":\"integer\"}},"
            +"\"seconds\":{\"type\":\"integer\"},\"message\":{\"type\":\"string\"},\"title\":{\"type\":\"string\"},"
            +"\"begin\":{\"type\":\"string\"},\"end\":{\"type\":\"string\"},\"all_day\":{\"type\":\"boolean\"},"
            +"\"location\":{\"type\":\"string\"},\"description\":{\"type\":\"string\"},\"number\":{\"type\":\"string\"},"
            +"\"text\":{\"type\":\"string\"},\"app\":{\"type\":\"string\"},\"destination\":{\"type\":\"string\"},"
            +"\"lat\":{\"type\":\"number\"},\"lng\":{\"type\":\"number\"},\"mode\":{\"type\":\"string\",\"enum\":[\"drive\",\"transit\",\"walk\",\"ride\"]},"
            +"\"map\":{\"type\":\"string\",\"enum\":[\"amap\",\"baidu\"]},"
            +"\"page\":{\"type\":\"string\",\"enum\":[\"home\",\"wifi\",\"bluetooth\",\"mobile_network\",\"airplane\",\"display\",\"sound\",\"battery\",\"location\",\"date\",\"language\",\"storage\",\"nfc\",\"app_notifications\"]}}",
             "[\"kind\"]"},
            {"notify", "系统通知", "{\"title\":{\"type\":\"string\"},\"text\":{\"type\":\"string\"}}", "[\"title\",\"text\"]"},
            {"clipboard", "读写剪贴板", "{\"set\":{\"type\":\"string\"},\"get\":{\"type\":\"boolean\"}}", "[]"},
            {"screen", "读当前屏幕（元素行+截图可选）",
             "{\"detail\":{\"type\":\"boolean\"},\"image\":{\"type\":\"boolean\"},\"background\":{\"type\":\"boolean\"}}", "[]"},
            {"collect", "自动滚动收集列表条目（按文字去重）",
             "{\"screen\":{\"type\":\"string\"},\"list\":{\"type\":\"integer\"},\"max_pages\":{\"type\":\"integer\"},\"until\":{\"type\":\"string\"}}",
             "[\"screen\",\"list\"]"},
            {"tap", "点元素（坐标优先：对快照 bounds 中心真实触点，ACTION_CLICK 兜底；返回 how 字段分诊）",
             "{\"screen\":{\"type\":\"string\"},\"id\":{\"type\":\"integer\"},\"long\":{\"type\":\"boolean\"}}", "[\"screen\",\"id\"]"},
            {"type", "输入框输入文字（替换原内容）",
             "{\"screen\":{\"type\":\"string\"},\"id\":{\"type\":\"integer\"},\"text\":{\"type\":\"string\"},\"submit\":{\"type\":\"boolean\"}}",
             "[\"screen\",\"id\",\"text\"]"},
            {"scroll", "滚动列表", "{\"screen\":{\"type\":\"string\"},\"id\":{\"type\":\"integer\"},\"direction\":{\"type\":\"string\",\"enum\":[\"up\",\"down\",\"left\",\"right\"]}}",
             "[\"screen\",\"direction\"]"},
            {"key", "系统键", "{\"key\":{\"type\":\"string\",\"enum\":[\"back\",\"home\",\"recents\",\"notifications\"]},\"screen\":{\"type\":\"string\"}}", "[\"key\"]"},
            {"tap_xy", "按最近截图坐标操作（元素找不到时用）",
             "{\"observation\":{\"type\":\"string\"},\"x\":{\"type\":\"integer\"},\"y\":{\"type\":\"integer\"},\"action\":{\"type\":\"string\",\"enum\":[\"tap\",\"long\",\"swipe\"]},"
            +"\"x2\":{\"type\":\"integer\"},\"y2\":{\"type\":\"integer\"},\"duration_ms\":{\"type\":\"integer\"}}",
             "[\"observation\",\"x\",\"y\"]"},
            {"handoff", "把手机交给用户完成敏感步骤",
             "{\"reason\":{\"type\":\"string\"}}", "[\"reason\"]"},
            {"diagnostics", "白名单诊断段读取", "{\"section\":{\"type\":\"string\",\"enum\":[\"summary\",\"evidence\",\"appErrors\",\"engine\",\"failure\",\"voice\"]},\"refresh\":{\"type\":\"boolean\"}}", "[]"},
            {"calendar_list", "读 Android 日历日程（最多31天/50条）", "{\"start_date\":{\"type\":\"string\"},\"end_date\":{\"type\":\"string\"}}", "[\"start_date\",\"end_date\"]"},
            {"shadow_display", "开关/查询影子屏（overlay_display_devices 模拟辅助显示，MIUI 半透明悬浮小窗）",
             "{\"mode\":{\"type\":\"string\",\"enum\":[\"on\",\"off\",\"query\"]}}", "[\"mode\"]"},
        };
        java.util.ArrayList<Map<String, Object>> out = new java.util.ArrayList<>();
        for (String[] d : defs) {
            Map<String, Object> t = new LinkedHashMap<>();
            t.put("name", d[0]);
            t.put("description", d[1]);
            // vc58/59 bridge fix ②（port from vc58/59, evidence: 12-01 02:33 台账 + dsh-tools
            // json-schema.js assertSupportedJsonSchema 子集：仅 type/oneOf/properties/required/
            // additionalProperties/items/enum/const + 注解，且根必须 object）：
            // 扁平 properties map → 包成 {"type":"object","properties":…,"required":[…]}。
            try {
                Map<String, Object> schema = new LinkedHashMap<>();
                schema.put("type", "object");
                schema.put("properties", Json.parse(d[2]));
                try {
                    Object req = Json.parse(d[3]);
                    if (req instanceof java.util.List && !((java.util.List<?>) req).isEmpty()) {
                        schema.put("required", req);
                    }
                } catch (Exception ignore) {}
                t.put("inputSchema", schema);
            } catch (Exception ignore) {}
            out.add(t);
        }
        // 自有动词补充列出（老客户端对表用）。
        // vc58/59 bridge fix ②延伸：自有动词也必须有合规 inputSchema（object-root），
        // 否则 mcp-client 注册会整批被 assertSupportedJsonSchema 拒（12-01 02:33 病根②）。
        // 无参动词 schema = {"type":"object","properties":{}}（exec 带 callerSession 可选参）。
        Map<String, Object> emptyProps = new LinkedHashMap<>();
        Map<String, Object> emptyObj = new LinkedHashMap<>();
        emptyObj.put("type", "object");
        emptyObj.put("properties", emptyProps);
        Map<String, Object> execProps = new LinkedHashMap<>();
        execProps.put("callerSession", java.util.Collections.singletonMap("type", "string"));
        Map<String, Object> execObj = new LinkedHashMap<>();
        execObj.put("type", "object");
        execObj.put("properties", execProps);
        String[] own = {"probe", "status", "exec", "audit.tail", "audit.query", "audit.stats"};
        for (String v : own) {
            Map<String, Object> t = new LinkedHashMap<>();
            t.put("name", v);
            t.put("description", "aiyayi panel own verb (v1, trust mode)");
            t.put("inputSchema", "exec".equals(v) ? execObj : emptyObj);
            out.add(t);
        }
        return out;
    }

    // ---- framing helpers (PhoneBridge.kt:269-300) ----

    static boolean helloOk(String line, String tok) {
        if (line == null) return false;
        try {
            Object o = Json.parse(line);
            if (!(o instanceof Map)) return false;
            String got = Json.str((Map<?, ?>) o, "token");
            if (got == null) return false;
            return MessageDigest.isEqual(got.getBytes("UTF-8"), tok.getBytes("UTF-8"));
        } catch (Exception e) { return false; }
    }

    static String readLine(InputStream in, int max) throws java.io.IOException {
        java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
        while (true) {
            int b = in.read();
            if (b < 0) return buf.size() == 0 ? null : buf.toString("UTF-8");
            if (b == '\n') {
                String s = buf.toString("UTF-8");
                return s.endsWith("\r") ? s.substring(0, s.length() - 1) : s;
            }
            if (buf.size() >= max) throw new java.io.IOException("line too long");
            buf.write(b);
        }
    }

    static String hex(int bytes) {
        SecureRandom r = new SecureRandom();
        byte[] b = new byte[bytes];
        r.nextBytes(b);
        StringBuilder s = new StringBuilder();
        for (byte x : b) s.append(String.format("%02x", x));
        return s.toString();
    }

    static String result(Object id, Object data) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("jsonrpc", "2.0");
        m.put("id", id);
        m.put("result", data);
        return Json.write(m);
    }

    static String err(Object id, int code, String message) {
        Map<String, Object> e = new LinkedHashMap<>();
        e.put("code", code);
        e.put("message", message);
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("jsonrpc", "2.0");
        m.put("id", id);
        m.put("error", e);
        return Json.write(m);
    }

    static Map<String, Object> map(Object... kv) {
        Map<String, Object> m = new LinkedHashMap<>();
        for (int i = 0; i + 1 < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);
        return m;
    }

    static void closeQuiet(Closeable c) { try { c.close(); } catch (Exception ignore) {} }

    static void sleepQuiet(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }
}
