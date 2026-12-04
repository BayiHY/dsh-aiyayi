package com.aiyayi.launcher;

import android.app.Presentation;
import android.content.Context;
import android.hardware.display.DisplayManager;
import android.os.Bundle;
import android.view.Display;
import android.view.Gravity;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * v0.6.0-alpha：APP 原生隐形附屏（流水线勿扰工作台）——跳过 overlay 第一段走正路。
 *
 * VirtualDisplay 无实体呈现=彻底隐形（FLAG_PRIVATE：只本 APP 可见，对用户零感知，
 * 区别于 overlay 半透明窗）；屏上挂 Presentation 载体（挂 WebView 渲染面板内容，
 * 供 smoke 经 CDP 读 DOM+截图断言）。
 *
 * 生命周期：测试开关控制（SharedPreferences "test/vdisplay"）——开→造屏常驻，
 * 关→release。主屏零占用（李浩零感知）。
 */
public class VirtualScreenManager {
    private static final String SCREEN_NAME = "aiyayi-test";
    private static volatile VirtualScreenManager instance;
    private final Context ctx;
    private DisplayManager dm;
    private Display vdisplay;
    private android.hardware.display.VirtualDisplay vd;
    private PresentationHolder holder;
    private volatile boolean active = false;

    private VirtualScreenManager(Context ctx) {
        this.ctx = ctx.getApplicationContext();
        this.dm = (DisplayManager) this.ctx.getSystemService(Context.DISPLAY_SERVICE);
    }

    public static synchronized VirtualScreenManager get(Context ctx) {
        if (instance == null) instance = new VirtualScreenManager(ctx);
        return instance;
    }

    /** 测试开关状态（prefs "test/vdisplay"）。 */
    public static boolean isEnabled(Context ctx) {
        return ctx.getSharedPreferences("test", Context.MODE_PRIVATE)
                .getBoolean("vdisplay", false);
    }

    public static void setEnabled(Context ctx, boolean on) {
        ctx.getSharedPreferences("test", Context.MODE_PRIVATE)
                .edit().putBoolean("vdisplay", on).apply();
        if (on) get(ctx).create(); else get(ctx).release();
    }

    /** 造屏常驻（幂等）。 */
    public synchronized void create() {
        if (active) return;
        try {
            vd = dm.createVirtualDisplay(SCREEN_NAME,
                    1080, 1920, 160, // 密度 dpi 与主屏对齐（CDP 截图坐标一致性）
                    null, // Surface：无实体呈现（SURFACE_TYPE_VIRTUAL 由框架内部处理）
                    0x00000004 // VIRTUAL_DISPLAY_FLAG_PRIVATE（API 33 符号不在旧表，数值直传）
                            | DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY);
            if (vd == null) throw new IllegalStateException("createVirtualDisplay 返回 null");
            vdisplay = vd.getDisplay();
            holder = new PresentationHolder(ctx, vdisplay);
            try { holder.show(); } catch (Exception e) {
                EngineLog.append(ctx, "vdisplay holder show fail: " + e.getMessage());
            }
            active = true;
            EngineLog.append(ctx, "vdisplay created: id=" + vd.getDisplay().getDisplayId()
                    + " " + 1080 + "x" + 1920);
        } catch (Throwable t) {
            EngineLog.append(ctx, "vdisplay create FAILED: " + t.getClass().getSimpleName()
                    + " " + t.getMessage());
            release();
        }
    }

    /** 摘屏（幂等）。 */
    public synchronized void release() {
        try {
            if (holder != null) { try { holder.dismiss(); } catch (Exception ignore) {} holder = null; }
            if (vd != null) { try { vd.release(); } catch (Exception ignore) {} vd = null; }
            vdisplay = null;
            EngineLog.append(ctx, "vdisplay released");
        } finally {
            active = false;
        }
    }

    public boolean isActive() { return active; }
    public int displayId() { return vdisplay == null ? -1 : vdisplay.getDisplayId(); }

    /** 屏上载体：Presentation（对应虚拟 Display 的轻量对话框宿主），挂 WebView。 */
    private static class PresentationHolder extends Presentation {
        final WebView web;
        PresentationHolder(Context outerContext, Display display) {
            super(outerContext, display);
            LinearLayout page = new LinearLayout(outerContext);
            page.setOrientation(LinearLayout.VERTICAL);
            page.setBackgroundColor(0xFF101623);
            TextView cap = new TextView(outerContext);
            cap.setText("进入 DSH（勿扰附屏 · v0.6.0-alpha）");
            cap.setTextColor(0xFFE6EAF2);
            cap.setTextSize(16);
            page.addView(cap, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            web = new WebView(outerContext);
            android.webkit.WebSettings s = web.getSettings();
            s.setJavaScriptEnabled(true);
            s.setDomStorageEnabled(true);
            web.setWebViewClient(new android.webkit.WebViewClient());
            web.loadUrl("http://127.0.0.1:3091/"); // vc42 ④：APP 内零 308x（副屏测试也指自家面板）
            page.addView(web, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
            setContentView(page);
            getWindow().setGravity(Gravity.CENTER);
        }

        @Override protected void onStart() { super.onStart(); }
        @Override protected void onStop() { super.onStop(); }
    }
}
