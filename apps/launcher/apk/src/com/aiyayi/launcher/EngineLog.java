package com.aiyayi.launcher;

import android.content.Context;
import android.os.Environment;
import java.io.File;
import java.io.FileOutputStream;

/**
 * 自举黑匣子（v0.5.0）：抽取/拉起/探活全程留痕，双落点沿 OauthDebug 模式——
 * App filesDir 必成 + Download/DSH-Go/ 尽力（用户可读、proot 可读）。
 * 值纪律：token/credentials 值绝不写日志（拉起日志里 token 行以 mask 形态出现）。
 */
public final class EngineLog {
    private static final String NAME = "engine-boot.log";

    private EngineLog() {}

    public static void append(Context ctx, String event) {
        StringBuilder b = new StringBuilder();
        b.append("[").append(ts()).append("] ").append(scrub(event)).append('\n');
        byte[] data = b.toString().getBytes();
        try {
            FileOutputStream o = new FileOutputStream(new File(ctx.getFilesDir(), NAME), true);
            try { o.write(data); } finally { o.close(); }
        } catch (Exception ignore) {}
        try {
            File dir = new File(Environment.getExternalStoragePublicDirectory(
                    Environment.DIRECTORY_DOWNLOADS), "DSH-Go");
            if (!dir.exists()) dir.mkdirs();
            FileOutputStream o = new FileOutputStream(new File(dir, NAME), true);
            try { o.write(data); } finally { o.close(); }
        } catch (Exception ignore) {}
    }

    /** 日志脱敏：token= 之后的长串一律打码。 */
    static String scrub(String s) {
        if (s == null) return "";
        return s.replaceAll("(token=)[A-Za-z0-9_-]{8,}", "$1<masked>");
    }

    private static String ts() {
        return new java.text.SimpleDateFormat("MM-dd HH:mm:ss", java.util.Locale.US)
                .format(new java.util.Date());
    }
}
