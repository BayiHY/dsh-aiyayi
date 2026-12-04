package com.aiyayi.launcher;

import android.content.Context;
import android.os.Environment;
import java.io.File;
import java.io.FileOutputStream;

/**
 * OAuth 调试日志（v0.3.2 排障专用）：qr/status 全响应原文 + WebView 每个 URL 事件，
 * 双落点（App filesDir 必成 + Download/DSH-Go 尽力），用户失败后把日志发回来按真相校准。
 */
public final class OauthDebug {
    private static final String NAME = "oauth-debug.log";

    private OauthDebug() {}

    public static void log(Context ctx, String event, String detail) {
        StringBuilder b = new StringBuilder();
        b.append("[").append(ts()).append("] ").append(event);
        if (detail != null && !detail.isEmpty()) b.append(" ").append(detail);
        b.append('\n');
        byte[] data = b.toString().getBytes();
        // 落点 1：App filesDir（必成）
        try {
            FileOutputStream o = new FileOutputStream(new File(ctx.getFilesDir(), NAME), true);
            try { o.write(data); } finally { o.close(); }
        } catch (Exception ignore) {}
        // 落点 2：Download/DSH-Go（proot/用户可读，尽力）
        try {
            File dir = new File(Environment.getExternalStoragePublicDirectory(
                    Environment.DIRECTORY_DOWNLOADS), "DSH-Go");
            if (!dir.exists()) dir.mkdirs();
            FileOutputStream o = new FileOutputStream(new File(dir, NAME), true);
            try { o.write(data); } finally { o.close(); }
        } catch (Exception ignore) {}
    }

    private static String ts() {
        return String.valueOf(System.currentTimeMillis());
    }
}
