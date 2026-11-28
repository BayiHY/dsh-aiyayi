package com.aiyayi.launcher;

import android.content.Context;
import android.os.Environment;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;

/**
 * Where the bridge config (bridge.json) and health status (status.json) live so the proot
 * side can read them. App-specific external dir always works; shared /sdcard locations are
 * best-effort (scoped storage on API 30+ may deny direct writes).
 */
public final class BridgeConfig {
    private BridgeConfig() {}

    /** Best-effort writable candidates, in priority order. */
    public static File primaryDir(Context ctx) {
        File d = ctx.getExternalFilesDir(null);
        if (d == null) d = ctx.getFilesDir();
        if (!d.exists()) d.mkdirs();
        return d;
    }

    /** Writes data to every location that accepts it; returns the list of paths written. */
    public static java.util.List<String> writeAll(Context ctx, String name, String content) {
        java.util.List<String> written = new java.util.ArrayList<>();
        // 1. app-specific external (always writable, visible if the person grants all-files access)
        try {
            File f = new File(primaryDir(ctx), name);
            write(f, content);
            written.add(f.getAbsolutePath());
        } catch (Exception ignore) {}
        // 2. legacy shared dir /sdcard/aiyayi-bridge/ (works pre-API30 or with manage-storage)
        try {
            File dir = new File(Environment.getExternalStorageDirectory(), "aiyayi-bridge");
            if (!dir.exists()) dir.mkdirs();
            File f = new File(dir, name);
            write(f, content);
            written.add(f.getAbsolutePath());
        } catch (Exception ignore) {}
        // 3. Download/DSH-Go (the folder proot demonstrably reads)
        try {
            File dir = new File(Environment.getExternalStoragePublicDirectory(
                    Environment.DIRECTORY_DOWNLOADS), "DSH-Go");
            File f = new File(dir, name);
            write(f, content);
            written.add(f.getAbsolutePath());
        } catch (Exception ignore) {}
        return written;
    }

    private static void write(File f, String content) throws Exception {
        OutputStream out = new FileOutputStream(f);
        try { out.write(content.getBytes("UTF-8")); out.flush(); }
        finally { out.close(); }
    }
}
