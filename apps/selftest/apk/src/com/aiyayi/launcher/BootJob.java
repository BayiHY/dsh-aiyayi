package com.aiyayi.launcher;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Build;

/**
 * One boot opportunity (design doc 4.2 #4). Ported from dsh-Go bg/PrivilegedKeepJob.kt:1-66:
 * BOOT_COMPLETED/MY_PACKAGE_REPLACED -> one-shot job (WIFI constraint when paired) ->
 * startForegroundService the keep service. No periodic job: the FGS itself is the resident.
 */
public class BootJob extends JobService {
    private static final int JOB_ID = 0x41494159; // "AIAY"

    @Override
    public boolean onStartJob(JobParameters params) {
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                try {
                    Context c = getApplicationContext();
                    if (!new java.io.File(c.getFilesDir(), "phone-adb/paired").exists()) return;
                    Intent i = new Intent(c, AdbKeepService.class);
                    if (Build.VERSION.SDK_INT >= 26) {
                        c.startForegroundService(i);
                    } else {
                        c.startService(i);
                    }
                } catch (Exception ignore) {
                } finally {
                    jobFinished(params, false);
                }
            }
        }, "aiyayi-boot");
        t.setDaemon(true);
        t.start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) { return false; }

    /** BOOT_COMPLETED + MY_PACKAGE_REPLACED receiver (PrivilegedKeepJob.kt:43-47). */
    public static class Receiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            String a = intent == null ? null : intent.getAction();
            if (!Intent.ACTION_BOOT_COMPLETED.equals(a)
                    && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(a)) return;
            schedule(context);
        }
    }

    public static void schedule(Context context) {
        try {
            if (!new java.io.File(context.getFilesDir(), "phone-adb/paired").exists()) return;
            JobInfo.Builder job = new JobInfo.Builder(JOB_ID,
                    new ComponentName(context, BootJob.class));
            job.setRequiredNetwork(new NetworkRequest.Builder()
                    .addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build());
            job.setMinimumLatency(2_000L);
            ((JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE))
                    .schedule(job.build());
        } catch (Exception ignore) {}
    }
}
