package com.aiyayi.launcher;

import android.content.Context;

/**
 * v0.5.0：应用级 Context 持有者。GuestSetup 的 asset 拷贝在非 Activity 上下文
 * （启动线程）里也要能拿 assets —— 由 MainActivity.onCreate 首个注入。
 */
public final class AppCtx {
    private static volatile Context app;

    private AppCtx() {}

    public static void init(Context ctx) {
        if (app == null) app = ctx.getApplicationContext();
    }

    public static Context get() {
        if (app == null) throw new IllegalStateException("AppCtx not initialized");
        return app;
    }
}
