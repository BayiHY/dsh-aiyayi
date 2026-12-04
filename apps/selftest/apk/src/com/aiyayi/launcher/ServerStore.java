package com.aiyayi.launcher;

import android.content.Context;

/**
 * Server URL 配置（v0.4.0 P1）：默认官方 dsh.r2049.cn，可改自建 relay（apps/server）。
 * 各服务器独立登录态：换 server 即清 token（对齐 DSH-Go relay_login_sheet 交互）。
 */
public final class ServerStore {
    public static final String DEFAULT = "https://dsh.r2049.cn";
    private static final String PREF = "account";

    private ServerStore() {}

    public static String get(Context ctx) {
        String s = ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE)
                .getString("serverUrl", DEFAULT);
        if (s == null || s.trim().isEmpty()) return DEFAULT;
        s = s.trim();
        if (!s.startsWith("http")) return DEFAULT;
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    public static void set(Context ctx, String url) {
        String cur = get(ctx);
        String next = (url == null || url.trim().isEmpty()) ? DEFAULT : url.trim();
        if (!next.startsWith("http")) next = DEFAULT;
        while (next.endsWith("/")) next = next.substring(0, next.length() - 1);
        if (!cur.equals(next)) {
            TokenStore.clear(ctx); // 换 server=清登录态（独立 token 域）
            OauthDebug.log(ctx, "server", "changed " + cur + " -> " + next + " (tokens cleared)");
        }
        ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit().putString("serverUrl", next).apply();
    }
}
