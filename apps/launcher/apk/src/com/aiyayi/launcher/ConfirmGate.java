package com.aiyayi.launcher;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;

/**
 * Lightweight confirmation gate (design doc 4.4 hard line #2): SMS send / dial need one
 * notification action, 10s timeout = deny. Immutable regardless of trust-mode switches.
 */
public final class ConfirmGate {
    public static final int TIMEOUT_MS = 10_000;

    private static final Object LOCK = new Object();
    private static Boolean lastAnswer;
    private static long answerTs;

    private ConfirmGate() {}

    /** Shows a heads-up notification with 允许 / 拒绝 actions; blocks up to 10s. */
    public static boolean ask(Context ctx, String kind, String detail) {
        synchronized (LOCK) {
            lastAnswer = null;
            answerTs = 0;
        }
        NotificationManager nm =
                (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        Intent allow = new Intent("com.aiyayi.yayiselftest.CONFIRM")
                .putExtra("answer", true).putExtra("seq", System.currentTimeMillis());
        Intent deny = new Intent("com.aiyayi.yayiselftest.CONFIRM")
                .putExtra("answer", false).putExtra("seq", System.currentTimeMillis());
        int rc = (int) (System.currentTimeMillis() & 0x7fffffff);
        PendingIntent pa = PendingIntent.getBroadcast(ctx, rc, allow,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent pd = PendingIntent.getBroadcast(ctx, rc + 1, deny,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b;
        if (android.os.Build.VERSION.SDK_INT >= 26) {
            android.app.NotificationChannel ch = new android.app.NotificationChannel(
                    "confirm", "确认请求", NotificationManager.IMPORTANCE_HIGH);
            nm.createNotificationChannel(ch);
            b = new Notification.Builder(ctx, "confirm");
        } else {
            b = new Notification.Builder(ctx);
        }
        Notification n = b.setSmallIcon(android.R.drawable.ic_dialog_alert)
                .setContentTitle("轻确认：" + kind)
                .setContentText(detail)
                .setContentIntent(pa)
                .setAutoCancel(true)
                .addAction(new Notification.Action.Builder(null, "允许", pa).build())
                .addAction(new Notification.Action.Builder(null, "拒绝", pd).build())
                .build();
        nm.notify(0x4149, n);
        long deadline = System.currentTimeMillis() + TIMEOUT_MS;
        synchronized (LOCK) {
            while (lastAnswer == null && System.currentTimeMillis() < deadline) {
                try { LOCK.wait(500); } catch (InterruptedException e) { break; }
            }
            Boolean a = lastAnswer;
            nm.cancel(0x4149);
            return a != null && a;
        }
    }

    /** Called by ConfirmReceiver. */
    public static void answer(boolean ok) {
        synchronized (LOCK) {
            lastAnswer = ok;
            answerTs = System.currentTimeMillis();
            LOCK.notifyAll();
        }
    }
}
