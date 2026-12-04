package com.aiyayi.launcher;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.graphics.Bitmap;
import android.os.Build;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * v0.5.2：自家读屏之眼（AccessibilityService），替 DSH-Go 的 PhoneA11yService。
 * 自研口径（许可红线：DSH-Go 是 AGPL——不反编译不读字节码，只按 Android 官方文档自研）。
 *
 * 设计要点：
 * - 按需订阅：事件只听 TYPE_WINDOW_STATE_CHANGED（用于 screenId 轮转与快照失效），
 *   feedbackGeneric、flagDefault——无焦点框/无朗读（蓝圈教训）。
 * - screenId 机制：窗口切换即 screenSeq++（id 形如 "s7"），快照与元素编号只在本屏有效；
 *   tap/type/scroll/collect 收到过期 screenId 即拒（error=stale-screen），对齐插件守则。
 * - 节点树节流：快照缓存 500ms（并发动作共享），事件回调里不做重活（只记 seq）。
 * - 截图：takeScreenshot API 30+，落盘 /sdcard/1/dsh/tmp/last_shot.jpg（proot shot_grab
 *   读取位）；API 26-29 如实报不支持。
 * - 全部动词经 PhoneBridgeServer runVerb 调用，统一进审计日志。
 */
public class AiyayiA11yService extends AccessibilityService {
    private static volatile AiyayiA11yService instance;
    private static volatile int screenSeq = 0;
    private static volatile long snapAt = 0;
    private static volatile List<Map<String, Object>> snapLines = null;
    private static volatile String frontApp = "";
    private static volatile String frontTitle = "";

    /** 桥动词入口：服务活着返回实例，否则 null（动词返回"未启用"提示）。 */
    public static AiyayiA11yService get() { return instance; }

    /** 当前 screenId（"s"+seq）。 */
    public static String currentScreenId() { return "s" + screenSeq; }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
        screenSeq++;
        EngineLog.append(this, "a11y service connected, screenId=" + currentScreenId());
    }

    @Override
    public boolean onUnbind(android.content.Intent intent) {
        if (instance == this) instance = null;
        EngineLog.append(this, "a11y service unbound");
        return super.onUnbind(intent);
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent e) {
        // 只记轮转信号，不做重活（蓝圈教训：事件里干重活拖整机交互）
        if (e.getEventType() != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return;
        CharSequence pkg = e.getPackageName();
        CharSequence cls = e.getClassName();
        boolean changed = false;
        if (pkg != null && !pkg.toString().equals(frontApp)) { frontApp = pkg.toString(); changed = true; }
        if (cls != null) frontTitle = cls.toString();
        if (changed) {
            screenSeq++;
            snapLines = null; // 快照随窗口失效
        }
    }

    @Override
    public void onInterrupt() { /* 无 interrupt 态动作 */ }

    // ==================== 读屏 ====================

    /** 屏幕元素快照（缓存 500ms）。行结构 {id, text, cls, clickable, editable, bounds, vid?}。 */
    public synchronized List<Map<String, Object>> snapshot() {
        long now = System.currentTimeMillis();
        if (snapLines != null && now - snapAt < 500) return snapLines;
        AccessibilityNodeInfo root = getRootInActiveWindow();
        List<Map<String, Object>> lines = new ArrayList<>();
        if (root != null) {
            ArrayDeque<AccessibilityNodeInfo> q = new ArrayDeque<>();
            q.add(root);
            int id = 0;
            int guard = 0;
            while (!q.isEmpty() && guard++ < 4000) {
                AccessibilityNodeInfo n = q.poll();
                if (n == null) continue;
                Map<String, Object> row = new LinkedHashMap<>();
                CharSequence text = n.getText();
                CharSequence desc = n.getContentDescription();
                String t = text != null ? text.toString() : (desc != null ? desc.toString() : "");
                row.put("id", id++);
                row.put("text", t);
                CharSequence cls = n.getClassName();
                row.put("cls", cls == null ? "" : cls.toString());
                row.put("clickable", n.isClickable());
                row.put("editable", n.isEditable());
                android.graphics.Rect r = new android.graphics.Rect();
                n.getBoundsInScreen(r);
                row.put("bounds", r.left + "," + r.top + "," + r.right + "," + r.bottom);
                String vid = n.getViewIdResourceName();
                if (vid != null) row.put("vid", vid);
                if (!t.isEmpty() || n.isClickable() || n.isEditable() || n.isScrollable()) lines.add(row);
                for (int i = 0; i < n.getChildCount(); i++) q.add(n.getChild(i));
            }
        }
        snapLines = lines;
        snapAt = now;
        return lines;
    }

    /** 按元素 id 找缓存节点对应的节点引用（重查实时树按 bounds+text 匹配）。 */
    private AccessibilityNodeInfo nodeById(int id) {
        List<Map<String, Object>> lines = snapshot();
        if (id < 0 || id >= lines.size()) return null;
        Map<String, Object> row = lines.get(id);
        String[] b = String.valueOf(row.get("bounds")).split(",");
        if (b.length != 4) return null;
        android.graphics.Rect want = new android.graphics.Rect(
                Integer.parseInt(b[0]), Integer.parseInt(b[1]),
                Integer.parseInt(b[2]), Integer.parseInt(b[3]));
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return null;
        ArrayDeque<AccessibilityNodeInfo> q = new ArrayDeque<>();
        q.add(root);
        int guard = 0;
        while (!q.isEmpty() && guard++ < 4000) {
            AccessibilityNodeInfo n = q.poll();
            if (n == null) continue;
            android.graphics.Rect r = new android.graphics.Rect();
            n.getBoundsInScreen(r);
            if (r.equals(want)) return n;
            for (int i = 0; i < n.getChildCount(); i++) q.add(n.getChild(i));
        }
        return null;
    }

    /** READ_ONLY 政策开关（2026-12-03 李浩拍板）：注入原语在此层闸死（纵深防御第二道，
     *  第一道在 PhoneBridgeServer.runVerb 动词闸）。false=手势/按键注入一律拒绝。 */
    public static final boolean READ_ONLY = true;

    /** 坐标点击/长按/滑动（dispatchGesture；API 24+，minSdk 26 无忧）。
     *  vc15 钉①：READ_ONLY 不再一刀切禁 gestureTap——tap 动词改「坐标优先」：
     *  对快照 bounds 中心 dispatchGesture（真实触点，WebView 必响应），
     *  ACTION_CLICK 降为兜底。手势注入仅由 tap 动词链路调用，type/scroll/key/collect
     *  照旧拒绝（READ_ONLY 的「勿扰=只看不动手」语义收窄为「除 tap 单点外不注入」，
     *  2026-12-03 vc15 批定性：tap ok:true 静默落空是语义洞，修法=真点。 */
    public boolean gestureTap(int x, int y, long ms) {
        if (READ_ONLY) return false; // 撤抢屏能力：手势注入禁用
        GestureDescription.Builder b = new GestureDescription.Builder();
        android.graphics.Path p = new android.graphics.Path();
        p.moveTo(x, y);
        b.addStroke(new GestureDescription.StrokeDescription(p, 0, Math.max(1, ms)));
        return dispatchGesture(b.build(), null, null);
    }

    /** vc15 钉①：tap 专用手势点击（绕开 READ_ONLY 闸——只此一条路，其余注入原语照旧禁）。
     *  坐标取自快照 bounds 中心，gestureDispatch 对 WebView 是真实触点事件。 */
    private boolean tapGesture(int x, int y, long ms) {
        GestureDescription.Builder b = new GestureDescription.Builder();
        android.graphics.Path p = new android.graphics.Path();
        p.moveTo(x, y);
        b.addStroke(new GestureDescription.StrokeDescription(p, 0, Math.max(1, ms)));
        return dispatchGesture(b.build(), null, null);
    }

    public boolean gestureSwipe(int x1, int y1, int x2, int y2, int ms) {
        if (READ_ONLY) return false; // 撤抢屏能力：手势注入禁用
        GestureDescription.Builder b = new GestureDescription.Builder();
        android.graphics.Path p = new android.graphics.Path();
        p.moveTo(x1, y1);
        p.lineTo(x2, y2);
        b.addStroke(new GestureDescription.StrokeDescription(p, 0, Math.max(50, ms)));
        return dispatchGesture(b.build(), null, null);
    }

    // ==================== 动词实现（PhoneBridgeServer 调用） ====================

    /** screen：读屏快照。image=true 时截图落 /sdcard/1/dsh/tmp/last_shot.jpg（API 30+）。 */
    public Map<String, Object> screen(boolean detail, boolean image) {
        Map<String, Object> out = map("ok", true, "screenId", currentScreenId());
        out.put("frontApp", frontApp);
        out.put("screenTitle", frontTitle);
        List<Map<String, Object>> lines = snapshot();
        if (!detail) {
            // 缺省行：只留 id/text（对齐"每行一个元素"的轻口径）
            List<Map<String, Object>> slim = new ArrayList<>();
            for (Map<String, Object> r : lines) {
                Map<String, Object> s = new LinkedHashMap<>();
                s.put("id", r.get("id"));
                s.put("text", r.get("text"));
                if (Boolean.TRUE.equals(r.get("clickable"))) s.put("clickable", true);
                slim.add(s);
            }
            lines = slim;
        }
        out.put("lines", lines);
        StringBuilder head = new StringBuilder();
        for (int i = 0; i < lines.size() && head.length() < 400; i++) {
            String t = String.valueOf(lines.get(i).get("text"));
            if (!t.isEmpty()) head.append(t).append(" | ");
        }
        out.put("screenTextHead", head.toString());
        if (image) out.putAll(screenshot());
        return out;
    }

    /** 截图（API 30+；落 proot shot_grab 的读取位）。 */
    private Map<String, Object> screenshot() {
        Map<String, Object> r = new LinkedHashMap<>();
        if (Build.VERSION.SDK_INT < 30) {
            r.put("image", map("ok", false,
                    "error", "screenshot needs API 30+ (this device " + Build.VERSION.SDK_INT + ")"));
            return r;
        }
        try {
            final Object[] box = new Object[2];
            java.util.concurrent.CountDownLatch latch = new java.util.concurrent.CountDownLatch(1);
            android.os.CancellationSignal cancel = new android.os.CancellationSignal();
            takeScreenshot(3_000, new java.util.concurrent.Executor() {
                        @Override public void execute(Runnable cmd) { cmd.run(); }
                    }, new TakeScreenshotCallback() {
                        @Override public void onSuccess(ScreenshotResult res) {
                            try {
                                Bitmap bmp = Bitmap.wrapHardwareBuffer(
                                        res.getHardwareBuffer(), res.getColorSpace());
                                box[0] = bmp;
                            } catch (Exception e) { box[1] = e; }
                            latch.countDown();
                        }
                        @Override public void onFailure(int code) { box[1] = "screenshot fail " + code; latch.countDown(); }
                    });
            latch.await(5, java.util.concurrent.TimeUnit.SECONDS);
            if (box[0] instanceof Bitmap) {
                Bitmap hw = (Bitmap) box[0];
                Bitmap soft = hw.copy(Bitmap.Config.ARGB_8888, false);
                java.io.File dir = new java.io.File("/sdcard/1/dsh/tmp");
                if (!dir.exists()) dir.mkdirs();
                java.io.File f = new java.io.File(dir, "last_shot-selftest.jpg");   // selftest 变体
                java.io.FileOutputStream o = new java.io.FileOutputStream(f);
                soft.compress(Bitmap.CompressFormat.JPEG, 80, o);
                o.close();
                r.put("image", map("ok", true, "path", f.getAbsolutePath(),
                        "width", soft.getWidth(), "height", soft.getHeight()));
                return r;
            }
            r.put("image", map("ok", false, "error", String.valueOf(box[1])));
        } catch (Exception e) {
            r.put("image", map("ok", false, "error", e.getClass().getSimpleName()));
        }
        return r;
    }

    /** tap：vc15 钉①坐标优先——对快照 bounds 中心 dispatchGesture（真实触点，
     *  WebView 必响应）；ACTION_CLICK 降为兜底。返回体带 how 字段分诊：
     *  "gesture@x,y"=坐标手势 / "node-click"=无障碍节点点击 / 失败带 error。 */
    public Map<String, Object> tap(String screenId, int id, boolean longPress) {
        Map<String, Object> stale = checkScreen(screenId);
        if (stale != null) return stale;
        List<Map<String, Object>> lines = snapshot();
        String how = null;
        int gx = -1, gy = -1;
        if (id >= 0 && id < lines.size()) {
            String[] b = String.valueOf(lines.get(id).get("bounds")).split(",");
            if (b.length == 4) {
                try {
                    gx = (Integer.parseInt(b[0]) + Integer.parseInt(b[2])) / 2;
                    gy = (Integer.parseInt(b[1]) + Integer.parseInt(b[3])) / 2;
                } catch (NumberFormatException nfe) { gx = gy = -1; }
            }
        }
        boolean ok = false;
        if (gx >= 0 && gy >= 0) {                     // ① 坐标优先
            ok = tapGesture(gx, gy, longPress ? 600 : 60);
            if (ok) how = "gesture@" + gx + "," + gy;
        }
        if (!ok) {                                    // ② ACTION_CLICK 兜底（实时树重查）
            AccessibilityNodeInfo n = nodeById(id);
            if (n != null) {
                ok = n.performAction(longPress
                        ? AccessibilityNodeInfo.ACTION_LONG_CLICK
                        : AccessibilityNodeInfo.ACTION_CLICK);
                if (ok) how = "node-click";
            }
        }
        screenSeq++; snapLines = null; // 动作后界面可能变化：轮转+失效快照
        Map<String, Object> out = map("ok", ok, "screenId", currentScreenId(),
                "how", how == null ? "none" : how);
        if (!ok) out.put("error", "tap 未生效（坐标手势与节点点击皆未命中）");
        return out;
    }

    /** type：节点 ACTION_SET_TEXT（API 33+ 且支持时 submit 走 ACTION_IME_ENTER）。 */
    public Map<String, Object> type(String screenId, int id, String text, boolean submit) {
        if (READ_ONLY) return map("ok", false, "error", "READ_ONLY 模式：type 已撤");
        Map<String, Object> stale = checkScreen(screenId);
        if (stale != null) return stale;
        AccessibilityNodeInfo n = nodeById(id);
        if (n == null) return map("ok", false, "error", "节点不在屏（id 越界或树已变）");
        android.os.Bundle args = new android.os.Bundle();
        args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
        boolean ok = n.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
        String note = null;
        if (ok && submit && Build.VERSION.SDK_INT >= 33) {
            try {
                java.lang.reflect.Method m = AccessibilityNodeInfo.class
                        .getMethod("performAction", int.class, android.os.Bundle.class);
                int imeEnter = AccessibilityNodeInfo.class.getField("ACTION_IME_ENTER").getInt(null);
                ok = (Boolean) m.invoke(n, imeEnter, new android.os.Bundle());
            } catch (Exception e) { note = "submit 不支持（" + e.getClass().getSimpleName() + "）"; }
        } else if (ok && submit) {
            note = "submit 参数在本 API 级别无 IME-ENTER 动作，未回车";
        }
        screenSeq++; snapLines = null;
        return map("ok", ok, "screenId", currentScreenId(), "note", note,
                "error", ok ? null : "SET_TEXT 未生效（节点不可编辑？）");
    }

    /** scroll：节点滚动动作优先，坐标 swipe 兜底。 */
    public Map<String, Object> scroll(String screenId, Integer listId, String direction) {
        if (READ_ONLY) return map("ok", false, "error", "READ_ONLY 模式：scroll 已撤");
        Map<String, Object> stale = checkScreen(screenId);
        if (stale != null) return stale;
        boolean ok = false;
        boolean horizontal = "left".equals(direction) || "right".equals(direction);
        AccessibilityNodeInfo n = (!horizontal && listId != null) ? nodeById(listId) : findScrollable();
        if (n != null && !horizontal) {
            // 横向滚动动作常量跨版本不稳，横向一律手势（视觉与用户预期一致）
            int action;
            if ("up".equals(direction)) action = AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD;
            else action = AccessibilityNodeInfo.ACTION_SCROLL_FORWARD;
            ok = n.performAction(action);
        }
        if (!ok) {
            android.graphics.Rect r = displayBounds();
            int cx = r.width() / 2;
            int pad = r.height() / 5;
            if ("up".equals(direction)) ok = gestureSwipe(cx, r.height() / 3, cx, r.height() / 3 + pad * 2, 250);
            else if ("down".equals(direction)) ok = gestureSwipe(cx, r.height() / 3 + pad * 2, cx, r.height() / 3, 250);
            else if ("left".equals(direction)) ok = gestureSwipe(r.width() / 3 + pad, cx, r.width() / 3 - pad, cx, 250);
            else ok = gestureSwipe(r.width() / 3 - pad, cx, r.width() / 3 + pad, cx, 250);
        }
        screenSeq++; snapLines = null;
        return map("ok", ok, "screenId", currentScreenId(), "direction", direction);
    }

    private AccessibilityNodeInfo findScrollable() {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return null;
        ArrayDeque<AccessibilityNodeInfo> q = new ArrayDeque<>();
        q.add(root);
        int guard = 0;
        while (!q.isEmpty() && guard++ < 2000) {
            AccessibilityNodeInfo n = q.poll();
            if (n == null) continue;
            if (n.isScrollable()) return n;
            for (int i = 0; i < n.getChildCount(); i++) q.add(n.getChild(i));
        }
        return null;
    }

    private android.graphics.Rect displayBounds() {
        android.graphics.Rect r = new android.graphics.Rect();
        android.view.Display d = getDisplay();
        if (d != null) d.getRectSize(r);
        if (r.isEmpty()) r.set(0, 0, 1080, 2400);
        return r;
    }

    /** key：back/home/recents/notifications → 全局动作。 */
    public Map<String, Object> key(String which) {
        if (READ_ONLY) return map("ok", false, "error", "READ_ONLY 模式：key 已撤");
        Integer action = null;
        if ("back".equals(which)) action = GLOBAL_ACTION_BACK;
        else if ("home".equals(which)) action = GLOBAL_ACTION_HOME;
        else if ("recents".equals(which)) action = GLOBAL_ACTION_RECENTS;
        else if ("notifications".equals(which)) action = GLOBAL_ACTION_NOTIFICATIONS;
        if (action == null) return map("ok", false, "error", "未知按键 " + which);
        boolean ok = performGlobalAction(action);
        screenSeq++; snapLines = null;
        return map("ok", ok, "key", which, "screenId", currentScreenId());
    }

    /** collect：滚动收集文本行（去重；until 命中即停；max_pages 上限）。 */
    public Map<String, Object> collect(String screenId, Integer listId, int maxPages, String until) {
        if (READ_ONLY) return map("ok", false, "error", "READ_ONLY 模式：collect 已撤（滚动收集依赖注入滚动）");
        Map<String, Object> stale = checkScreen(screenId);
        if (stale != null) return stale;
        java.util.LinkedHashSet<String> seen = new java.util.LinkedHashSet<>();
        List<Map<String, Object>> outRows = new ArrayList<>();
        int pages = 0;
        int cap = Math.max(1, Math.min(30, maxPages == 0 ? 10 : maxPages));
        while (pages < cap) {
            List<Map<String, Object>> lines = snapshot();
            for (Map<String, Object> r : lines) {
                String t = String.valueOf(r.get("text"));
                if (t.isEmpty() || !seen.add(t)) continue;
                Map<String, Object> row = new LinkedHashMap<>();
                row.put("id", r.get("id"));
                row.put("text", t);
                outRows.add(row);
            }
            if (until != null && !until.isEmpty()) {
                for (String s : seen) {
                    if (s.contains(until)) {
                        return map("ok", true, "count", outRows.size(), "lines", outRows,
                                "pages", pages, "stoppedBy", until, "screenId", currentScreenId());
                    }
                }
            }
            if (pages + 1 >= cap) break;
            Map<String, Object> sr = scroll(screenId, listId, "down");
            if (!Boolean.TRUE.equals(sr.get("ok"))) break;
            pages++;
        }
        return map("ok", true, "count", outRows.size(), "lines", outRows, "pages", pages,
                "screenId", currentScreenId());
    }

    /** screenId 校验：不匹配即拒（元素编号只在本屏有效）。 */
    private static Map<String, Object> checkScreen(String screenId) {
        if (screenId == null || screenId.isEmpty()) return null; // 省略=接受当前屏
        if (!screenId.equals(currentScreenId())) {
            return map("ok", false, "error", "stale-screen（元素编号只在本屏有效）",
                    "screen", currentScreenId());
        }
        return null;
    }

    private static Map<String, Object> map(Object... kv) {
        Map<String, Object> m = new LinkedHashMap<>();
        for (int i = 0; i + 1 < kv.length; i += 2) if (kv[i + 1] != null) m.put((String) kv[i], kv[i + 1]);
        return m;
    }
}
