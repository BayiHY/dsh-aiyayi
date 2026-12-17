package com.aiyayi.launcher;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;

/**
 * vc21 ②（李浩 14:52）：启动期防冻结 FGS（one-shot）。
 * 环境修复/拉起链全程顶前台服务伞——HyperOS 对后台 proot 拉起链会冻结/限流，
 * 3090/3091 双探活通过即收回（stopForeground+stopSelf），vc103：300s 超时自停兜底。
 * vc103：持 PARTIAL 唤醒锁覆盖屏幕灭/切后台的 token 捕获段（CPU 不 suspend）。
 * 与 AdbKeepService 分离：5555 保活伞的生命周期不与环境启动链互缠。
 */
public class BootGuardService extends Service {
    private static final String CHANNEL = "boot_guard";
    private static final int NOTIFICATION_ID = 0x4247; // "BG"
    private static final long TIMEOUT_MS = 300_000; // vc103：180s→300s（前置段+token 180s+探活 90s 余量；保留兜底自停，不设永不收）
    // vc111：extended_timeout_ms Intent extra——调用方可传"本次伞超时"（自举链 900_000），
    // 不传=默认 300s。启动链/relaunch/BootJob 均不传，维持原 300s 行为不变。
    private static final String EXTRA_TIMEOUT = "extended_timeout_ms";
    private volatile long mTimeoutMs = TIMEOUT_MS; // 本次伞超时（onStartCommand 每轮重设）
    private volatile boolean mDone = false;
    private Thread mWatch;
    // vc103：启动期 PARTIAL_WAKE_LOCK——屏幕灭/切后台时 CPU 不 suspend，token 捕获 readLine 才能推进
    private android.os.PowerManager.WakeLock mWakeLock;

    /** vc103：持 PARTIAL 唤醒锁（伞在锁在，收伞统一走 onDestroy release）。vc111：锁时长=本次伞超时+30s。 */
    private void acquireWakeLock(long timeoutMs) {
        if (mWakeLock != null) return; // 已持有（重复 start 不叠加）
        try {
            android.os.PowerManager pm = (android.os.PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            mWakeLock = pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "aiyayi-bootguard:keep");
            mWakeLock.setReferenceCounted(false);
            mWakeLock.acquire(timeoutMs + 30_000L); // 带超时 acquire：异常路径漏 release 也有系统兜底
        } catch (Throwable ignore) {}
    }

    /** vc103：释放唤醒锁（isHeld 防重复释放；finish/finishQuiet/onDestroy 三路兜底）。 */
    private void releaseWakeLock() {
        if (mWakeLock != null) {
            try { if (mWakeLock.isHeld()) mWakeLock.release(); } catch (Throwable ignore) {}
            mWakeLock = null;
        }
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // vc111：本次伞超时——传了 extended_timeout_ms 用它（自举链 900s），否则默认 300s。
        // 启动链/relaunch/BootJob 的 Intent 不带此 extra，行为与 vc110 完全一致。
        long requested = TIMEOUT_MS;
        boolean extended = false;
        if (intent != null && intent.hasExtra(EXTRA_TIMEOUT)) {
            try {
                long v = intent.getLongExtra(EXTRA_TIMEOUT, TIMEOUT_MS);
                if (v > TIMEOUT_MS) { requested = v; extended = true; }
            } catch (Throwable ignore) {}
        }
        mTimeoutMs = requested;
        startForegroundCompat();
        acquireWakeLock(mTimeoutMs); // vc111：锁时长随本次伞超时（自举 900s+30s 兜底）
        if (mWatch != null) mWatch.interrupt();   // 重复 start：旧看护让位
        mDone = false;
        final boolean extendedMode = extended;
        mWatch = new Thread(new Runnable() {
            @Override public void run() {
                long deadline = System.currentTimeMillis() + mTimeoutMs;
                // vc111：自举链入口点火时旧引擎可能还活着（3090/3091 双通），若照旧立即
                // finish 会把保活伞秒收。扩展模式下先观察到"双端口至少一个不通"（导入链
                // 早段 EngineManager.stop 会造成），才允许双通收伞；默认模式无此门槛。
                boolean sawDown = !extendedMode;
                try {
                    while (System.currentTimeMillis() < deadline) {
                        if (mDone) return;
                        boolean up = tcpUp(3090) && tcpUp(3091);
                        if (!up) sawDown = true;
                        if (up && sawDown) {
                            finish("环境已就绪（3090/3091 双通）");
                            return;
                        }
                        Thread.sleep(3000);
                    }
                    if (!mDone) finish("启动看护超时（" + (mTimeoutMs / 1000) + "s）——伞已收回，请回 APP 查看日志");
                } catch (InterruptedException ie) {
                    // 被 onStartCommand 重置或服务停止：直接收场
                    finishQuiet();
                }
            }
        }, "aiyayi-bootguard");
        mWatch.start();
        return START_NOT_STICKY;
    }

    /** 探活收口：Main 线程之外由看护线程调用。 */
    private void finish(String msg) {
        mDone = true;
        releaseWakeLock(); // vc103：收伞先放锁
        try {
            android.widget.Toast.makeText(this, msg, android.widget.Toast.LENGTH_SHORT).show();
        } catch (Throwable ignore) {}
        stopSelf();
    }

    private void finishQuiet() {
        mDone = true;
        releaseWakeLock(); // vc103：收伞先放锁
        stopSelf();
    }

    private static boolean tcpUp(int port) {
        try {
            java.net.Socket s = new java.net.Socket();
            s.connect(new java.net.InetSocketAddress("127.0.0.1", port), 1500);
            s.close();
            return true;
        } catch (Exception e) { return false; }
    }

    @Override
    public void onDestroy() {
        mDone = true;
        releaseWakeLock(); // vc103：销毁兜底放锁（超时自停/异常路径都过这里）
        if (mWatch != null) mWatch.interrupt();
        try { stopForeground(true); } catch (Throwable ignore) {}
        super.onDestroy();
    }

    private void startForegroundCompat() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "环境启动看护",
                    NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("环境修复/拉起期间的前台服务伞，防系统冻结");
            nm.createNotificationChannel(ch);
        }
        Intent open = new Intent(this, MainActivity.class);
        android.app.PendingIntent po = android.app.PendingIntent.getActivity(this, 3, open,
                android.app.PendingIntent.FLAG_UPDATE_CURRENT | android.app.PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        Notification n = b.setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle("娅伊自测环境启动中…")
                .setContentText("修复链进行中（防冻结保护，完成自动收回）")
                .setContentIntent(po)
                .setOngoing(true)
                .setProgress(0, 0, true)   // 不确定态进度
                .build();
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIFICATION_ID, n, 1073741824); // SPECIAL_USE（与 manifest 声明一致）
        } else if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, n, 1);          // DATA_SYNC
        } else {
            startForeground(NOTIFICATION_ID, n);
        }
    }
}
