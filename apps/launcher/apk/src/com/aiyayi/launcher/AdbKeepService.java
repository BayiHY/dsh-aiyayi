package com.aiyayi.launcher;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;

import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

/**
 * The single resident FGS (design doc 4.1/4.2): ADB connection host + bridge host.
 * Ported from dsh-Go runtime/DshService.kt:40-70/190-210 (specialUse FGS + notification) and
 * bg/PrivilegedKeepState.kt:74 (5s failure backoff), plus the 30s fallback reconnect loop
 * DSH-Go lacks (design doc 4.5 #1) and a 60s probe heartbeat (4.5 #2).
 */
public class AdbKeepService extends Service {
    private static final String CHANNEL = "keep";
    private static final int NOTIFICATION_ID = 0x414B;
    private static final long FALLBACK_INTERVAL_MS = 30_000;
    private static final long PROBE_INTERVAL_MS = 60_000;
    private static final long FAIL_BACKOFF_MS = 5_000;

    private AdbManager adb;
    private PhoneBridgeServer bridge;
    /** 进程内共享句柄：AccountActivity 的 ADB 绑定卡直接读写（同进程，服务活着即非空）。 */
    public static volatile AdbManager sharedAdb;
    private PowerManager.WakeLock wakeLock;
    private Handler handler;
    private Runnable fallbackLoop;
    private ConnectivityManager.NetworkCallback netCallback;

    @Override
    public void onCreate() {
        super.onCreate();
        AuditLog.init(this);
        adb = new AdbManager(this);
        sharedAdb = adb;
        bridge = new PhoneBridgeServer(this, adb);
        handler = new Handler(Looper.getMainLooper());
        startForegroundCompat();
        acquireWakeLock();
        try { EngineManager.ensureObservers(this); } catch (Throwable ignore) {} // vc49：FGS 挂靠 obs 线程（引擎活着时观察线程随 Service 驻留）
        bridge.start();
        // v0.4.3 修（11-28 19:19 设计缺口）：原来只在已配对时才起循环——未配对手机
        // status.json 永不落盘，proot 读不到健康度。现在无条件起循环（循环内自判
        // notPaired 只写状态不重试连接），配对与否都有心跳状态文件。
        startFallbackLoop();
        bridge.writeStatus();
        registerNetworkCallback();
        AuditLog.write("_service", "created", "", "started", null, 0);
        // vc49 ④：FGS 在岗进黑匣子流（MIUI 杀进程前后对照锚点；obs/drain 线程挂在进程
        // 生死上——FGS START_STICKY+startForeground 是它们唯一的保活伞）。
        try { BootLogFeed.log("INFO", "[keepalive] FGS AdbKeepService 在岗（START_STICKY，obs/drain 线程保活伞）"); } catch (Throwable ignore) {}
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if ("pair".equals(action)) {
            String code = intent.getStringExtra("code");
            Integer port = intent.getIntExtra("port", -1);
            boolean ok = adb.pair(code, port >= 0 ? port : null);
            // Pairing done: bring the connection up and start keeping it.
            if (ok) {
                adb.enable();
                startFallbackLoop();
            }
            bridge.writeStatus();
        } else if ("disconnect".equals(action)) {
            // The notification "断开" action: stop keeping the connection (user-visible control).
            adb.disable();
            stopFallbackLoop();
            bridge.writeStatus();
        } else if ("status".equals(action)) {
            bridge.writeStatus();
        }
        return START_STICKY; // DshService.kt:67
    }

    @Override
    public void onDestroy() {
        stopFallbackLoop();
        unregisterNetworkCallback();
        sharedAdb = null;
        releaseWakeLock();
        if (bridge != null) bridge.stop();
        if (adb != null) adb.disable();
        AuditLog.write("_service", "destroyed", "", "stopped", null, 0);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    // ---- fallback reconnect loop (design doc 4.5 #1: 30-60s check; DSH-Go lacks it) ----

    private void startFallbackLoop() {
        if (fallbackLoop != null) return;
        fallbackLoop = new Runnable() {
            private long nextAttempt = 0;
            @Override public void run() {
                try {
                    long now = System.currentTimeMillis();
                    boolean alive = adb.status().connected;
                    if (!alive && adb.isEnabled() && adb.status().paired && now >= nextAttempt) {
                        // v0.4.3：enable() 由配对/卡片触发，循环只负责已启用者的重连
                        //（connectOnce 模式分支内选 tls mDNS 或 classic5555 缓存地址）
                        boolean ok = adb.connectOnce();
                        // 5s backoff after failure (PrivilegedKeepState.kt:74), else 30s cadence.
                        nextAttempt = now + (ok ? FALLBACK_INTERVAL_MS : FAIL_BACKOFF_MS);
                    }
                    if (bridge != null) bridge.writeStatus();
                } catch (Exception ignore) {
                } finally {
                    handler.postDelayed(this, FALLBACK_INTERVAL_MS);
                }
            }
        };
        handler.post(fallbackLoop);
    }

    private void stopFallbackLoop() {
        if (fallbackLoop != null) {
            handler.removeCallbacks(fallbackLoop);
            fallbackLoop = null;
        }
    }

    // ---- WiFi network callback (BackgroundControl.kt:1141-1157 pattern) ----

    private void registerNetworkCallback() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            netCallback = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network network) {
                    if (adb.isEnabled()) adb.reconnectAsync();
                }
            };
            cm.registerNetworkCallback(
                    new NetworkRequest.Builder()
                            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                            .addTransportType(NetworkCapabilities.TRANSPORT_ETHERNET)
                            .build(),
                    netCallback);
        } catch (Exception ignore) {}
    }

    private void unregisterNetworkCallback() {
        if (netCallback != null) {
            try {
                ((ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE))
                        .unregisterNetworkCallback(netCallback);
            } catch (Exception ignore) {}
            netCallback = null;
        }
    }

    // ---- foreground notification (DshService.kt:148/155 pattern) ----

    private void startForegroundCompat() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "ADB 保持",
                    NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("维持本机 ADB 连接并提供工具接口");
            nm.createNotificationChannel(ch);
        }
        Intent disconnect = new Intent(this, AdbKeepService.class).setAction("disconnect");
        PendingIntent pd = PendingIntent.getService(this, 1, disconnect,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent open = new Intent(this, MainActivity.class);
        PendingIntent po = PendingIntent.getActivity(this, 2, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        Notification n = b.setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
                .setContentTitle("娅伊面板运行中")
                .setContentText("ADB 保持 + 工具桥（点断开可停止）")
                .setContentIntent(po)
                .setOngoing(true)
                .addAction(new Notification.Action.Builder(null, "断开", pd).build())
                .build();
        if (Build.VERSION.SDK_INT >= 34) {
            // FOREGROUND_SERVICE_TYPE_SPECIAL_USE = 1<<30 (API 34)。
            // 必须与 manifest foregroundServiceType 声明一致：API 29+ 会校验
            // "传入 type ⊆ manifest 声明"，v0.2 因未声明而崩溃（装机实测）。
            startForeground(NOTIFICATION_ID, n, 1073741824); // SPECIAL_USE
        } else if (Build.VERSION.SDK_INT >= 29) {
            // FOREGROUND_SERVICE_TYPE_DATA_SYNC = 1（API 29 起，manifest 已声明 dataSync）
            startForeground(NOTIFICATION_ID, n, 1);
        } else {
            startForeground(NOTIFICATION_ID, n);
        }
    }

    // ---- wake lock (DshService.kt:200-203 pattern) ----

    private void acquireWakeLock() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "aiyayi-panel:keep");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire();
        } catch (Exception ignore) {}
    }

    private void releaseWakeLock() {
        if (wakeLock != null) {
            try { if (wakeLock.isHeld()) wakeLock.release(); } catch (Exception ignore) {}
            wakeLock = null;
        }
    }
}
