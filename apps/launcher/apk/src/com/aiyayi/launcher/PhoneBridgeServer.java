package com.aiyayi.launcher;

import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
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
        if (!running) {
            AuditLog.write("_bridge", last == null ? "" : last.getMessage(), "", "bind-failed", null, 0);
            return;
        }
        writeEndpoint(name);
        AuditLog.write("_bridge", "listen @" + name, "", "listening", null, 0);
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
        cfg.put("tcpPort", null);
        cfg.put("token", token);
        cfg.put("app", "com.aiyayi.launcher");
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
        synchronized (openLock) {
            for (Closeable c : open) { try { c.close(); } catch (Exception ignore) {} }
            open.clear();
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
            r.put("capabilities", new LinkedHashMap());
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

    private static java.util.List<Map<String, Object>> toolList() {
        String[] verbs = {"probe", "status", "exec", "audit.tail", "audit.query", "audit.stats",
                "apps", "pkg.foreground", "screen.size", "notify", "sms.send", "dial"};
        java.util.ArrayList<Map<String, Object>> out = new java.util.ArrayList<>();
        for (String v : verbs) {
            Map<String, Object> t = new LinkedHashMap<>();
            t.put("name", v);
            t.put("description", "aiyayi panel verb (v1, trust mode)");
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
