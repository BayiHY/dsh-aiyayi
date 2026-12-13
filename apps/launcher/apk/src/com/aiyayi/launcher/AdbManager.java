package com.aiyayi.launcher;

import android.content.Context;
import android.os.Build;
import io.github.muntashirakon.adb.AbsAdbConnectionManager;
import io.github.muntashirakon.adb.android.AdbMdns;
import java.io.File;
import java.io.FileOutputStream;
import java.net.InetAddress;
import java.security.PrivateKey;
import java.security.cert.Certificate;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * ADB connection manager (design doc 4.2/4.5). Ported from dsh-Go bg/AdbStarter.kt discovery
 * and connect parts, minus the privileged engine: after TLS connect we open "shell:" streams
 * directly. Adds the 30s fallback reconnect loop DSH-Go does not have (design doc 4.5 #1).
 */
public class AdbManager {
    /** Status snapshot for status.json and the bridge status verb. */
    public static final class Status {
        public boolean paired;
        public boolean connected;
        public Boolean wirelessDebugging; // null = unknown (API 36+)
        public String lastError = "";
        public long lastAliveTs;
        public String addr = ""; // v0.4.3: 已连接端点 host:port（未连接为空）
    }

    private final Context context;
    private final AdbKeyStore keys;
    private final File pairedFlag;
    private final android.content.SharedPreferences prefs; // "adb"：auto 开关 + 上次成功地址缓存
    private final Object guard = new Object();

    private AdbMdns connectMdns;
    private volatile InetAddress mdnsAddress;
    private volatile int mdnsPort = -1;
    private final AtomicBoolean wantConnection = new AtomicBoolean(false);

    private AbsAdbConnectionManager manager;
    private volatile boolean transportAlive = false;
    private volatile Status lastStatus = new Status();
    private volatile long lastAliveTs = 0;
    private volatile String connectedAddr = "";

    public AdbManager(Context context) {
        this.context = context.getApplicationContext();
        this.keys = new AdbKeyStore(this.context);
        File dir = new File(this.context.getFilesDir(), "phone-adb");
        if (!dir.exists()) dir.mkdirs();
        this.pairedFlag = new File(dir, "paired");
        this.prefs = this.context.getSharedPreferences("adb", Context.MODE_PRIVATE);
        refreshWirelessDebugging();
    }

    private AbsAdbConnectionManager manager() {
        synchronized (guard) {
            if (manager == null) {
                manager = new AbsAdbConnectionManager() {
                    @Override protected PrivateKey getPrivateKey() { return keys.privateKey(); }
                    @Override protected Certificate getCertificate() { return keys.certificate(); }
                    @Override protected String getDeviceName() { return "aiyayi-panel"; }
                };
                manager.setApi(Build.VERSION.SDK_INT);
                // fix5（李浩深夜拍板）：去掉 8s 握手超时——AUTH 握手慢（adbd 忙）时 8 秒不够
                // 会被掐成半死连接（开流必 Stream closed）。握手没完成就等它慢慢完成；
                // 扫描链上唯一保留的整体超时 = MigrationActivity.detect() 的 90s 守护。
            }
            return manager;
        }
    }

    public Status status() {
        Status s = new Status();
        s.paired = pairedFlag.exists();
        s.connected = transportAlive && wantConnection.get();
        s.wirelessDebugging = wirelessDebugging();
        s.lastAliveTs = lastAliveTs;
        s.addr = connectedAddr;
        Status l = lastStatus;
        s.lastError = l == null ? "" : l.lastError;
        return s;
    }

    /** 保活模式：tls=mDNS 无线调试；classic5555=adbd 经典 TCP 5555（重启手机失效）。 */
    public String keepMode() { return prefs.getString("mode", "tls"); }

    private void setKeepMode(String mode) {
        prefs.edit().putString("mode", mode).apply();
    }

    /** 上次成功连接的地址（prefs 缓存，"host:port" 或空）。 */
    public String lastAddr() {
        String h = prefs.getString("lastHost", "");
        int p = prefs.getInt("lastPort", -1);
        return (h.isEmpty() || p <= 0) ? "" : h + ":" + p;
    }

    /** mDNS discovery of _adb-tls-connect._tcp; callback stores the newest endpoint. */
    public synchronized void startDiscovery() {
        if (connectMdns != null) return;
        connectMdns = new AdbMdns(context, AdbMdns.SERVICE_TYPE_TLS_CONNECT,
                new AdbMdns.OnAdbDaemonDiscoveredListener() {
                    @Override public void onPortChanged(InetAddress address, int port) {
                        mdnsAddress = address;
                        mdnsPort = port;
                        // Endpoint changed: rotate the stale one and reconnect now.
                        if (wantConnection.get()) reconnectAsync();
                    }
                });
        connectMdns.start();
    }

    public synchronized void stopDiscovery() {
        if (connectMdns != null) { runQuietly(new Runnable() { @Override public void run() { connectMdns.stop(); } }); connectMdns = null; }
        mdnsAddress = null;
        mdnsPort = -1;
    }

    /** Marks that a persistent connection is wanted; triggers an immediate connect attempt. */
    public void enable() {
        wantConnection.set(true);
        startDiscovery();
        reconnectAsync();
    }

    public void disable() {
        wantConnection.set(false);
        disconnectTransport();
        stopDiscovery();
    }

    public boolean isEnabled() { return wantConnection.get(); }

    public void reconnectAsync() {
        Thread t = new Thread(new Runnable() { @Override public void run() { connectOnce(); } }, "aiyayi-adb-connect");
        t.setDaemon(true);
        t.start();
    }

    /**
     * One connect attempt. v0.4.3 双模式：
     *  - classic5555：直连缓存/手动 host:port（adbd 经典 TCP，无线调试关了也活着）；
     *  - tls（默认）：mDNS 缓存端点 → autoConnect 兜底 → 手动地址兜底。
     *    手动路径不再硬编码 127.0.0.1——本机 adbd 只监听 wlan0（2026-11-28 实测口径），
     *    回环连不上，必须用真实 wlan0 IP。
     */
    public boolean connectOnce(String manualAddr, int manualPort) {
        if (!wantConnection.get()) return false;
        if (!pairedFlag.exists()) {
            lastStatus.lastError = "notPaired";
            return false;
        }
        AbsAdbConnectionManager m = manager();
        try {
            m.disconnect();
        } catch (Exception ignore) {}
        boolean ok = false;
        String usedHost = null;
        int usedPort = -1;
        try {
            if ("classic5555".equals(keepMode())) {
                String[] hp = splitHostPort(manualAddr, manualPort,
                        prefs.getString("lastHost", ""), prefs.getInt("lastPort", 5555));
                usedHost = hp[0];
                usedPort = Integer.parseInt(hp[1]);
                if (usedHost.isEmpty()) {
                    lastStatus.lastError = "noAddress";
                } else {
                    ok = m.connect(usedHost, usedPort);
                }
            } else {
                if (mdnsAddress != null && mdnsPort > 0) {
                    usedHost = mdnsAddress.getHostAddress();
                    usedPort = mdnsPort;
                    ok = m.connect(usedHost, usedPort);
                    if (!ok) {
                        // Port rotated: discard cache and rediscover.
                        mdnsAddress = null;
                        mdnsPort = -1;
                        usedHost = null; usedPort = -1;
                        m.disconnect();
                        ok = m.autoConnect(context, TimeUnit.SECONDS.toMillis(8));
                    }
                } else {
                    ok = m.autoConnect(context, TimeUnit.SECONDS.toMillis(8));
                }
                if (!ok && manualAddr != null && !manualAddr.trim().isEmpty()) {
                    // 手动兜底：真实 IP（不能用回环，adbd 不监听 127.0.0.1）
                    String[] hp = splitHostPort(manualAddr, manualPort, "", -1);
                    String h = hp[0];
                    int p = Integer.parseInt(hp[1]);
                    if (!h.isEmpty() && p > 0) {
                        m.disconnect();
                        ok = m.connect(h, p);
                        if (ok) { usedHost = h; usedPort = p; }
                    }
                }
            }
        } catch (Exception e) {
            ok = false;
            lastStatus.lastError = e.getClass().getSimpleName();
        }
        transportAlive = ok && m.isConnected();
        if (transportAlive) {
            lastAliveTs = System.currentTimeMillis();
            lastStatus.lastError = "";
            connectedAddr = (usedHost != null && usedPort > 0)
                    ? usedHost + ":" + usedPort : "";
            if (!connectedAddr.isEmpty()) {
                prefs.edit().putString("lastHost", usedHost)
                        .putInt("lastPort", usedPort).apply();
            }
        } else {
            connectedAddr = "";
        }
        return transportAlive;
    }

    public boolean connectOnce() { return connectOnce(null, 0); }

    /**
     * selftest-adb：直连经典 TCP 5555（手机原生 adbd），不走 wantConnection/paired 闸门。
     * 用途=迁移页 shell 读原生 /proc/*\/cmdline 发现 3080/3082 等引擎实例。
     * setThrowOnUnauthorised(false)：未授权时 libadb 发公钥请求授权而非直接抛异常。
     * 注意：ro.adb.secure=1 时仍需本 APK 的 adb key 被 adbd 授权；未授权会停在等待授权。
     * 返回是否 m.isConnected()；调用方可用 status().lastError 取原因。
     */
    public boolean connectDirect(String host, int port) {
        AbsAdbConnectionManager m = manager();
        try { m.disconnect(); } catch (Exception ignore) {}
        try {
            m.setThrowOnUnauthorised(false);
            boolean ok = m.connect(host, port);
            transportAlive = ok && m.isConnected();
            if (transportAlive) {
                connectedAddr = host + ":" + port;
                lastAliveTs = System.currentTimeMillis();
                lastStatus.lastError = "";
            } else {
                connectedAddr = "";
                lastStatus.lastError = "connect-false";
            }
            return transportAlive;
        } catch (Exception e) {
            transportAlive = false;
            connectedAddr = "";
            String msg = e.getClass().getSimpleName();
            lastStatus.lastError = msg + (e.getMessage() == null ? "" : ": " + e.getMessage());
            return false;
        }
    }

    /** "host" / "host:port" / (host,port) 归一：显式 port 缺省时用 defPort。 */
    private static String[] splitHostPort(String addr, int port, String fallbackHost, int fallbackPort) {
        String host = addr == null ? "" : addr.trim();
        int p = port;
        if (host.contains(":")) {
            int i = host.lastIndexOf(':');
            try {
                p = Integer.parseInt(host.substring(i + 1));
                host = host.substring(0, i);
            } catch (Exception ignore) { /* 冒号后不是数字：整体当 host */ }
        }
        if (host.isEmpty()) host = fallbackHost == null ? "" : fallbackHost.trim();
        if (p <= 0) p = fallbackPort;
        return new String[]{host, String.valueOf(p)};
    }

    public void disconnectTransport() {
        transportAlive = false;
        try { manager().disconnect(); } catch (Exception ignore) {}
    }

    /**
     * Runs one shell command over a fresh "shell:" stream (design doc 4.2: shell streams
     * directly, no privileged engine). Returns output; throws on failure.
     * fix5（李浩深夜拍板）：timeoutMs 参数保留但**不再设 killer 超时**——超时 killer 主动关流
     * 正是 "IOException: Stream closed" 的直接制造者（AUTH 握手慢时 5s/15s 不够被掐死）。
     * 去掉超时让握手慢慢完成、读循环阻塞到 EOF；整体挂死防护由 MigrationActivity.detect()
     * 的 90s 宽兜底负责（唯一保留的超时）。readLine 天然不丢末尾行（p7 修复保留）。
     */
    public String shell(String command, long timeoutMs) throws Exception {
        AbsAdbConnectionManager m = manager();
        if (!m.isConnected() && !connectOnce()) throw new IllegalStateException("adb not connected: " + lastStatus.lastError);
        io.github.muntashirakon.adb.AdbStream stream = m.openStream("shell:" + command);
        java.io.InputStream in = stream.openInputStream();
        StringBuilder out = new StringBuilder();
        java.io.BufferedReader br = new java.io.BufferedReader(new java.io.InputStreamReader(in, "UTF-8"));
        try {
            String line;
            while ((line = br.readLine()) != null) {
                out.append(line).append('\n');
                if (out.length() > 512 * 1024) break; // exec cap 512KB
            }
        } finally {
            try { br.close(); } catch (Exception ignore) {}
            try { stream.close(); } catch (Exception ignore) {}
        }
        lastAliveTs = System.currentTimeMillis();
        return out.toString();
    }

    /** Pairing with a 6-digit code; host:port 可手动（design doc 4.2 pair flow）。
     *  v0.4.3 修：手动路径原硬编码 127.0.0.1——本机 adbd 只监听 wlan0（2026-11-28 实测），
     *  回环配对永远失败；现在显式传 host:port。 */
    public boolean pair(String code, Integer port) { return pair(code, null, port); }

    /** 配对失败的可读原因（v0.5.3 案3：UI 不再统一猜"码或端口不对"）。 */
    public volatile String pairFailReason = "";

    public boolean pair(String code, String host, Integer port) {
        pairFailReason = "";
        if (code == null || code.isEmpty()) {
            pairFailReason = "empty-code";
            return false;
        }
        if (!code.matches("\\d{6}")) {
            pairFailReason = "bad-code-format";
            return false;
        }
        try {
            Integer target = port;
            InetAddress foundHost = null;
            if (target == null) {
                // Discover the pairing service on demand.
                final Object[] found = new Object[2];
                AdbMdns pairMdns = new AdbMdns(context, AdbMdns.SERVICE_TYPE_TLS_PAIRING,
                        new AdbMdns.OnAdbDaemonDiscoveredListener() {
                            @Override public void onPortChanged(InetAddress address, int p) {
                                synchronized (found) {
                                    found[0] = address;
                                    found[1] = p;
                                    found.notifyAll();
                                }
                            }
                        });
                pairMdns.start();
                long deadline = System.currentTimeMillis() + 15_000;
                synchronized (found) {
                    while ((found[1] == null) && System.currentTimeMillis() < deadline) found.wait(500);
                }
                runQuietly(new Runnable() { @Override public void run() { pairMdns.stop(); } });
                if (found[1] == null) { lastStatus.lastError = "pairingPortMissing"; return false; }
                foundHost = (InetAddress) found[0];
                target = (Integer) found[1];
            }
            String pairHost = host != null && !host.trim().isEmpty() ? host.trim()
                    : (foundHost != null ? foundHost.getHostAddress() : "127.0.0.1");
            // v0.5.3 案3【bytecode 实锤】libadb PairingConnectionCtx.start() 建
            // Socket(host,port) 无连接超时——地址不可达时无限阻塞（"配对中"永不返回）。
            // 包一层守护线程：25s 仍未返回即中断并如实报错。
            final String fHost = pairHost;
            final int fPort = target;
            final String fCode = code;
            final Object[] result = new Object[]{Boolean.FALSE, ""};
            Thread worker = new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        result[0] = manager().pair(fHost, fPort, fCode);
                    } catch (Exception e) {
                        result[1] = e.getClass().getSimpleName()
                                + (e.getMessage() == null ? "" : ": " + e.getMessage());
                    }
                    synchronized (result) { result.notifyAll(); }
                }
            }, "aiyayi-pair-worker");
            worker.setDaemon(true); // vc84：建后 start 前标记（原位=超时分支里对存活线程调，必抛 IllegalThreadStateException 吞真超时报错；提前=语义不变：超时弃线留守即 daemon）
            synchronized (result) {
                worker.start();
                result.wait(25_000L);
                if (worker.isAlive()) {
                    // 阻塞在无超时 socket 上：中断不破 TLS 流，只能弃线留守（daemon 已在建线程时标记）
                    pairFailReason = "pairing-timeout（地址不可达或端口不对："
                            + fHost + ":" + fPort + "）";
                    lastStatus.lastError = pairFailReason;
                    return false;
                }
            }
            boolean ok = Boolean.TRUE.equals(result[0]);
            if (ok) {
                try { new FileOutputStream(pairedFlag).write("ok".getBytes("UTF-8")); } catch (Exception ignore) {}
                try { android.system.Os.chmod(pairedFlag.getPath(), 0600); } catch (Exception ignore) {}
            } else {
                pairFailReason = String.valueOf(result[1]).isEmpty() ? "pairingFailed" : String.valueOf(result[1]);
                lastStatus.lastError = pairFailReason;
            }
            return ok;
        } catch (Exception e) {
            pairFailReason = "pairing:" + e.getClass().getSimpleName();
            lastStatus.lastError = pairFailReason;
            return false;
        }
    }

    /**
     * v0.4.3 保活分支（用户实测点名的永续需求）：经**当前已连接**的 TLS 会话向 adbd 发
     * "tcpip:5555" 服务请求，adbd 转经典 TCP 监听 5555——此后无线调试开关关掉也保持连接。
     * 重启手机失效需重新激活（adbd 恢复 USB 模式），卡片文案如实写此边界。
     */
    public boolean tcpipActivate(int port) {
        try {
            if (!transportAlive) {
                lastStatus.lastError = "notConnected";
                return false;
            }
            io.github.muntashirakon.adb.AdbStream st = manager().openStream("tcpip:" + port);
            // adbd 收到 tcpip: 会回 "restarting in TCP mode port: 5555" 然后关流（重启 adbd）
            byte[] buf = new byte[256];
            try { st.openInputStream().read(buf); } catch (Exception ignore) {}
            try { st.close(); } catch (Exception ignore) {}
            return true;
        } catch (Exception e) {
            lastStatus.lastError = "tcpip:" + e.getClass().getSimpleName();
            return false;
        }
    }

    public void refreshWirelessDebugging() {
        wirelessDbg = null;
        if (Build.VERSION.SDK_INT < 36) {
            try {
                wirelessDbg = android.provider.Settings.Global
                        .getInt(context.getContentResolver(), "adb_wifi_enabled", 0) == 1;
            } catch (Exception ignore) {}
        }
    }

    private volatile Boolean wirelessDbg;

    public Boolean wirelessDebugging() { return wirelessDbg; }

    private static void runQuietly(Runnable r) {
        try { r.run(); } catch (Exception ignore) {}
    }
}
