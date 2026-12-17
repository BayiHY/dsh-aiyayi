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
 * 3092/3093 双探活通过即收回（stopForeground+stopSelf），vc103：300s 超时自停兜底。
 * vc103：持 PARTIAL 唤醒锁覆盖屏幕灭/切后台的 token 捕获段（CPU 不 suspend）。
 * 与 AdbKeepService 分离：5555 保活伞的生命周期不与环境启动链互缠。
 */
public class BootGuardService extends Service {
    private static final String CHANNEL = "boot_guard";
    private static final int NOTIFICATION_ID = 0x4247; // "BG"
    private static final long TIMEOUT_MS = 300_000; // vc103：180s→300s（前置段+token 180s+探活 90s 余量；保留兜底自停，不设永不收）
    private volatile boolean mDone = false;
    private Thread mWatch;
    // vc103：启动期 PARTIAL_WAKE_LOCK——屏幕灭/切后台时 CPU 不 suspend，token 捕获 readLine 才能推进
    private android.os.PowerManager.WakeLock mWakeLock;

    /** vc103：持 PARTIAL 唤醒锁（伞在锁在，收伞统一走 onDestroy release）。 */
    private void acquireWakeLock() {
        if (mWakeLock != null) return; // 已持有（重复 start 不叠加）
        try {
            android.os.PowerManager pm = (android.os.PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            mWakeLock = pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "aiyayi-bootguard:keep");
            mWakeLock.setReferenceCounted(false);
            mWakeLock.acquire(TIMEOUT_MS + 30_000L); // 带超时 acquire：异常路径漏 release 也有系统兜底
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
        startForegroundCompat();
        acquireWakeLock(); // vc103：伞起锁起
        if (mWatch != null) mWatch.interrupt();   // 重复 start：旧看护让位
        mDone = false;
        mWatch = new Thread(new Runnable() {
            @Override public void run() {
                long deadline = System.currentTimeMillis() + TIMEOUT_MS;
                try {
                    while (System.currentTimeMillis() < deadline) {
                        if (mDone) return;
                        if (httpUp(3092) && httpUp(3093)) {
                            finish("环境已就绪（3092/3093 HTTP 双通）");
                            return;
                        }
                        Thread.sleep(3000);
                    }
                    if (!mDone) finish("启动看护超时（300s）——伞已收回，请回 APP 查看日志");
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

    /** vc92：探活从纯 TCP 升级为 HTTP——TCP LISTEN 在但 HTTP 冻死（do_wait 挂起）时
     *  TCP 通=假活，伞会提前收掉、启动链误判就绪。HTTP 任何应答（含 401 门）=活。 */
    private static boolean httpUp(int port) {
        try {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                    new java.net.URL("http://127.0.0.1:" + port + "/").openConnection();
            c.setConnectTimeout(1500);
            c.setReadTimeout(1500);
            int code = c.getResponseCode();
            c.disconnect();
            return code > 0;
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
