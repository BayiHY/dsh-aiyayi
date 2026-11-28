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
    }

    private final Context context;
    private final AdbKeyStore keys;
    private final File pairedFlag;
    private final Object guard = new Object();

    private AdbMdns connectMdns;
    private volatile InetAddress mdnsAddress;
    private volatile int mdnsPort = -1;
    private final AtomicBoolean wantConnection = new AtomicBoolean(false);

    private AbsAdbConnectionManager manager;
    private volatile boolean transportAlive = false;
    private volatile Status lastStatus = new Status();
    private volatile long lastAliveTs = 0;

    public AdbManager(Context context) {
        this.context = context.getApplicationContext();
        this.keys = new AdbKeyStore(this.context);
        File dir = new File(this.context.getFilesDir(), "phone-adb");
        if (!dir.exists()) dir.mkdirs();
        this.pairedFlag = new File(dir, "paired");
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
                manager.setTimeout(8, TimeUnit.SECONDS);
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
        Status l = lastStatus;
        s.lastError = l == null ? "" : l.lastError;
        return s;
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

    /** One connect attempt: cached mDNS port first, autoConnect fallback, manual port override. */
    public boolean connectOnce(int manualPort) {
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
        try {
            if (manualPort > 0) {
                ok = m.connect("127.0.0.1", manualPort);
            } else if (mdnsAddress != null && mdnsPort > 0) {
                ok = m.connect(mdnsAddress.getHostAddress(), mdnsPort);
                if (!ok) {
                    // Port rotated: discard cache and rediscover.
                    mdnsAddress = null;
                    mdnsPort = -1;
                    m.disconnect();
                    ok = m.autoConnect(context, TimeUnit.SECONDS.toMillis(8));
                }
            } else {
                ok = m.autoConnect(context, TimeUnit.SECONDS.toMillis(8));
            }
        } catch (Exception e) {
            ok = false;
            lastStatus.lastError = e.getClass().getSimpleName();
        }
        transportAlive = ok && m.isConnected();
        if (transportAlive) {
            lastAliveTs = System.currentTimeMillis();
            lastStatus.lastError = "";
        }
        return transportAlive;
    }

    public boolean connectOnce() { return connectOnce(0); }

    public void disconnectTransport() {
        transportAlive = false;
        try { manager().disconnect(); } catch (Exception ignore) {}
    }

    /**
     * Runs one shell command over a fresh "shell:" stream (design doc 4.2: shell streams
     * directly, no privileged engine). Returns output; throws on failure.
     */
    public String shell(String command, long timeoutMs) throws Exception {
        AbsAdbConnectionManager m = manager();
        if (!m.isConnected() && !connectOnce()) throw new IllegalStateException("adb not connected: " + lastStatus.lastError);
        io.github.muntashirakon.adb.AdbStream stream = m.openStream("shell:" + command);
        StringBuilder out = new StringBuilder();
        java.io.InputStream in = stream.openInputStream();
        long deadline = System.currentTimeMillis() + timeoutMs;
        byte[] buf = new byte[4096];
        try {
            while (System.currentTimeMillis() < deadline) {
                int avail;
                try {
                    avail = in.available();
                } catch (Exception e) { break; }
                if (avail > 0) {
                    int r = in.read(buf, 0, Math.min(avail, buf.length));
                    if (r < 0) break;
                    out.append(new String(buf, 0, r, "UTF-8"));
                    if (out.length() > 512 * 1024) break; // exec cap 512KB
                } else {
                    if (stream.isClosed()) break;
                    Thread.sleep(50);
                }
            }
        } finally {
            try { stream.close(); } catch (Exception ignore) {}
        }
        lastAliveTs = System.currentTimeMillis();
        return out.toString();
    }

    /** Pairing with a 6-digit code; optional manual port (design doc 4.2 pair flow). */
    public boolean pair(String code, Integer port) {
        if (code == null || !code.matches("\\d{6}")) return false;
        try {
            Integer target = port;
            InetAddress host = null;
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
                host = (InetAddress) found[0];
                target = (Integer) found[1];
            }
            boolean ok = manager().pair(host == null ? "127.0.0.1" : host.getHostAddress(), target, code);
            if (ok) {
                try { new FileOutputStream(pairedFlag).write("ok".getBytes("UTF-8")); } catch (Exception ignore) {}
                try { android.system.Os.chmod(pairedFlag.getPath(), 0600); } catch (Exception ignore) {}
            } else {
                lastStatus.lastError = "pairingFailed";
            }
            return ok;
        } catch (Exception e) {
            lastStatus.lastError = "pairing:" + e.getClass().getSimpleName();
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
