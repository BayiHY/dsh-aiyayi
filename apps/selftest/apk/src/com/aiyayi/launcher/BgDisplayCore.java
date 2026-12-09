package com.aiyayi.launcher;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.ActivityManager;
import android.app.ActivityOptions;
import android.app.KeyguardManager;
import android.app.PendingIntent;
import android.app.UiAutomation;
import android.content.Context;
import android.content.Intent;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.ImageReader;
import android.os.Binder;
import android.os.Build;
import android.os.IBinder;
import android.os.Looper;
import android.os.Process;
import android.os.SystemClock;
import android.text.InputType;
import android.util.SparseArray;
import android.view.Display;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.io.File;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 勿扰读屏（dsh-Go「不打扰模式」移植）—— shell uid 特权 helper。
 *
 * <b>来源</b>：蓝本 MIT 许可，dsh-Go 仓 phone/background/：PrivilegedDisplayCore.kt
 * （createDisplay/launchPackage/readTree/walk 四个核心函数 740-1514 行）、
 * PrivilegedTreeAccess.kt（自建 UiAutomation 连接 103 行）、BackgroundPolicy.kt（红线）、
 * PrivilegedCommands.kt（app_process 入口方式）。本文件 = 等价 Java 翻译的最小可验集。
 *
 * <b>为什么跑在 shell uid 上</b>：特权来自 shell uid 本身（约 adb），APP 自身不变、
 * 无新权限。拉起方式照抄蓝本 AdbStarter/PrivilegedCommands：
 * <pre>
 *   APK=$(pm path com.aiyayi.yayiselftest | sed 's/package://;s/://')
 *   adb shell "CLASSPATH=$APK exec app_process /system/bin com.aiyayi.yayiselftest.BgDisplayCore create"
 * </pre>
 * 入口类名是 manifest 包名 com.aiyayi.yayiselftest 下的（build.sh 会把
 * com.aiyayi.launcher 源码改写进 dex），源码包名 com.aiyayi.launcher 不影响运行。
 *
 * <b>进程模型（本文件与蓝本最大的结构差异，务必按此验证）</b>：
 * VirtualDisplay 归创建它的进程所有——进程死（binder 死亡）→ 系统自动摘屏。
 * 蓝本里 VD 由常驻 UserService/app_process 引擎持有；这里每条命令是独立 adb shell
 * 进程，所以：
 *   create  = 常驻 holder 进程（建 VD + 写状态文件 + 持 reader 睡眠保活）；
 *             adb 调用要后台化（nohup … &），否则 shell 挂在 stdout EOF。
 *             默认 keep=1800s 自到期防孤儿；--keep 0 = 一直持到 destroy。
 *   launch  = 短进程：PendingIntent 挂目标 Activity 到该屏，轮询确认后退出。
 *   read    = 短进程：per-display UiAutomation 连接读树，输出 screen text 后退出。
 *   destroy = 短进程：kill holder（SIGKILL→系统侧摘屏）+ 删状态文件，无条件幂等。
 *   status  = 短进程：报状态文件内容 + holder 存活 + 该屏是否在系统里。
 * 状态文件：/data/local/tmp/aiyayi-bgdisp.json（displayId/mode/size/pid/createdAt）。
 *
 * <b>验证设计（装机后由派单方执行）</b>——有效判据：
 * ① create OK：stdout "BGDISP CREATE OK displayId=>0"，status 里 holderAlive=true、
 *    displayPresent=true；`dumpsys display | grep aiyayi-bg` 能看到该虚拟屏；
 * ② launch com.aiyayi.yayiselftest/.AccountActivity OK：stdout "BGDISP LAUNCH OK"，
 *    top 落在该 displayId 上（getRunningTasks 按 displayId 过滤确认）；
 * ③ read 输出的元素行含「绑定状态」等账号页控件文本（screen text 格式，tab 分列
 *    序号/角色/label/viewId/flags/bounds）；
 * ④ 实体屏（display 0）零变化：create/launch/read 前后
 *    `dumpsys activity activities | grep topResumedActivity` 与
 *    `dumpsys window | grep mCurrentFocus` 对比，焦点始终在原实体前台；
 *    （OWN_FOCUS flag 的意义正在于此：该屏焦点独立，不抢主屏。）
 *
 * <b>两种屏模式开关（失败预案，装机后实测哪种通报哪种）</b>：
 *   --mode focus（默认）：蓝本原 flag 组合
 *     PUBLIC+OWN_CONTENT_ONLY+SUPPORTS_TOUCH+DESTROY_CONTENT_ON_REMOVAL
 *     +TRUSTED+OWN_FOCUS+STEAL_TOP_FOCUS_DISABLED（反射逐个解析，缺一个即报
 *     displayUnsupported，绝不静默降级——蓝本注释同款）。
 *   --mode public（降级）：同组合去掉 OWN_FOCUS。HyperOS 若拒 OWN_FOCUS
 *     （SecurityException/IllegalArgumentException/flag 无效）时试它：读树可能仍通
 *     （a11y 只要求 trusted + createDisplayContext），焦点交互可能废。
 *
 * <b>红线（照抄 BackgroundPolicy/SensitiveWords，不得弱化）</b>：
 * - isPassword / 密码型 inputType / hint·desc·viewId 命中 secret 词表的节点：
 *   文本一律不输出（密码=完全不显；其它敏感输入=字段名+●●●●●● 掩码）；
 * - 普通文本里的身份证/银行卡号段 redact 掩码（«身份证 ****1234» 式，只留尾 4 位）；
 * - 锁屏（KeyguardManager.isKeyguardLocked）→ mustHandBack：拒绝 read，交还用户；
 * - 银行支付类包名黑名单：launch/read 目标命中即拒绝（与 APK Blacklist 同口径最简版）；
 * - destroy 无条件幂等：无状态文件报 DESTROY EMPTY 也算成功。
 */
public final class BgDisplayCore {

    // ---------------------------------------------------------------- 常量

    /** 建屏 flags 蓝本组合（--mode public 去掉 OWN_FOCUS）。 */
    private static final String[] FLAG_NAMES = {
            "PUBLIC", "OWN_CONTENT_ONLY", "SUPPORTS_TOUCH", "DESTROY_CONTENT_ON_REMOVAL",
            "TRUSTED", "OWN_FOCUS", "STEAL_TOP_FOCUS_DISABLED" };
    private static final String PUBLIC_MODE_DROP = "OWN_FOCUS";

    private static final String SCREEN_NAME = "aiyayi-bg";
    private static final int DEFAULT_DPI = 320;
    /** 树遍历预算（蓝本 walk budget 600）。 */
    private static final int NODE_BUDGET = 600;
    /** 单行 label 截断（蓝本 BackgroundTree.LINE_CAP）。 */
    private static final int LINE_CAP = 60;
    /** launch 后等目标上屏（蓝本 4000ms / 120ms 步进）。 */
    private static final int LAUNCH_TIMEOUT_MS = 4000;
    /** UiAutomation 连接超时（蓝本 connectWithTimeout 3000）。 */
    private static final long TREE_CONNECT_TIMEOUT_MS = 3000;
    /** holder 默认自到期秒数（防孤儿）；--keep 0 = 到 destroy 为止。 */
    private static final long DEFAULT_KEEP_SEC = 1800;
    /** 状态文件（shell uid 可写）。 */
    private static final String STATE_PATH = "/data/local/tmp/aiyayi-bgdisp.json";
    /** 标准屏尺寸：短边 720（任务指定）。 */
    private static final int SHORT_SIDE = 720;
    private static final int LONG_SIDE = 1600;

    /** 银行/支付黑名单（与 APK Blacklist 同口径的 shell 侧最简版：精确表+关键词）。 */
    private static final String[] FORBIDDEN_EXACT = {
            "com.eg.android.AlipayGphone", "com.unionpay", "com.tencent.mm" };
    private static final String[] FORBIDDEN_KEYWORDS = { "bank", "wallet", "pay" };

    /** 敏感动作词（蓝本 SensitiveWords.confirm）：命中可点控件 → ⚠ 标记位。 */
    private static final String[] CONFIRM_WORDS = {
            "发送", "发布", "提交", "支付", "付款", "购买", "下单", "转账", "红包",
            "删除", "清空", "卸载", "注销", "退出登录", "授权", "同意", "拨打" };
    /** 敏感输入词（蓝本 SensitiveWords.secret）：命中 → 内容掩码。 */
    private static final String[] SECRET_WORDS = {
            "支付密码", "密码", "验证码", "校验码", "动态码", "安全码",
            "cvv", "cvc", "password", "passcode", "verification code" };
    /** 敏感输入 viewId 词（蓝本 secretIdWords）。 */
    private static final Set<String> SECRET_ID_WORDS = new HashSet<>(Arrays.asList(
            "password", "passwd", "pwd", "passcode", "otp", "cvv", "cvc",
            "smscode", "verifycode", "authcode"));

    private static final Pattern ID_CARD = Pattern.compile("(?<!\\d)\\d{17}[\\dXx](?!\\d)");
    private static final Pattern BANK_CARD = Pattern.compile("(?<!\\d)(?:\\d[ -]?){12,18}\\d(?!\\d)");

    /** 退出码：0 成功 | 2 参数错 | 3 环境不支持 | 4 安全拒绝 | 5 操作失败 | 6 无前台任务 | 7 锁屏交还。 */
    public static void main(String[] args) {
        if (args.length == 0) { usage(); System.exit(2); }
        try {
            // 蓝本 PrivilegedDisplayMain 同款主/副线程分工：主线程 Looper.loop() 伺候
            // UiAutomation/Handler 消息投递（否则 connectWithTimeout 永远等不到消息），
            // 命令逻辑放副线程跑完 System.exit 收场。
            if (Looper.myLooper() == null) Looper.prepareMainLooper();
            final String op = args[0];
            final String[] rest = Arrays.copyOfRange(args, 1, args.length);
            Thread cmd = new Thread(new Runnable() {
                @Override public void run() {
                    int code;
                    try {
                        BgDisplayCore core = new BgDisplayCore();
                        core.ctx = systemContext();
                        if ("create".equals(op)) code = core.cmdCreate(rest);
                        else if ("launch".equals(op)) code = core.cmdLaunch(rest);
                        else if ("read".equals(op)) code = core.cmdRead(rest);
                        else if ("destroy".equals(op)) code = cmdDestroy(rest);
                        else if ("status".equals(op)) code = cmdStatus(rest);
                        else { usage(); code = 2; }
                    } catch (Throwable t) {
                        System.out.println("BGDISP ERR crash " + t.getClass().getSimpleName()
                                + ": " + safeMsg(t));
                        code = 3;
                    }
                    System.exit(code); // 显式退出（holder 线程 sleep 不拖 shell 会话）。
                }
            }, "bgdisp-cmd");
            cmd.start();
            Looper.loop(); // 主线程伺服；System.exit 直接杀进程，不返回。
        } catch (Throwable t) {
            System.out.println("BGDISP ERR crash " + t.getClass().getSimpleName() + ": " + safeMsg(t));
            System.exit(3);
        }
    }

    private static void usage() {
        System.out.println("用法: BgDisplayCore create [--mode focus|public] [--keep 秒(0=到destroy)] [--w n --h n]");
        System.out.println("      BgDisplayCore launch <pkg/cls|package> [--display id]");
        System.out.println("      BgDisplayCore read <displayId> [package]");
        System.out.println("      BgDisplayCore destroy | status");
        System.out.println("注: create 需后台化 —— adb shell \"nohup CLASSPATH=$APK exec app_process");
        System.out.println("    /system/bin com.aiyayi.yayiselftest.BgDisplayCore create >log 2>&1 &\"");
    }

    /** 异常消息白名单化：不把屏幕内容/路径带回显（敏感词命中即整体掩码）。 */
    private static String safeMsg(Throwable t) {
        String m = String.valueOf(t.getMessage());
        String low = m.toLowerCase(Locale.ROOT);
        for (String bad : new String[]{"password", "token", "secret", "credential"}) {
            if (low.contains(bad)) return "(masked)";
        }
        return m.length() > 200 ? m.substring(0, 200) : m;
    }

    /** 蓝本 PrivilegedDisplayMain.systemContext 同款。 */
    private static Context systemContext() throws Exception {
        Class<?> at = Class.forName("android.app.ActivityThread");
        Object thread = at.getMethod("systemMain").invoke(null);
        return (Context) at.getMethod("getSystemContext").invoke(thread);
    }

    // ---------------------------------------------------------------- create（holder 进程）

    private int cmdCreate(String[] argv) {
        long keep = DEFAULT_KEEP_SEC;
        for (int i = 0; i < argv.length; i++) {
            String a = argv[i];
            if ("--mode".equals(a) && i + 1 < argv.length) mode = argv[++i];
            else if ("--keep".equals(a) && i + 1 < argv.length) keep = parseLong(argv[++i], DEFAULT_KEEP_SEC);
            else if ("--w".equals(a) && i + 1 < argv.length) width = (int) parseLong(argv[++i], width);
            else if ("--h".equals(a) && i + 1 < argv.length) height = (int) parseLong(argv[++i], height);
            else { System.out.println("BGDISP ERR create badArg " + a); return 2; }
        }
        if (!"focus".equals(mode) && !"public".equals(mode)) {
            System.out.println("BGDISP ERR create badMode " + mode); return 2;
        }
        if (Build.VERSION.SDK_INT < 34) {
            System.out.println("BGDISP ERR create androidTooOld sdk=" + Build.VERSION.SDK_INT
                    + " (OWN_FOCUS/trusted 连接要 34+)"); return 3;
        }
        // 已有活的 holder → 拒绝重复建屏（先 destroy）。
        State st = State.read();
        if (st != null && pidAlive(st.pid)) {
            System.out.println("BGDISP ERR create alreadyActive pid=" + st.pid
                    + " displayId=" + st.displayId + " (先 destroy)");
            return 5;
        }
        DisplayManager dm = ctx.getSystemService(DisplayManager.class);
        // flags 反射逐个解析（蓝本：Every flag must resolve; never silently…）。
        int flags = 0;
        try {
            for (String name : FLAG_NAMES) {
                if ("public".equals(mode) && PUBLIC_MODE_DROP.equals(name)) continue;
                flags |= DisplayManager.class.getDeclaredField("VIRTUAL_DISPLAY_FLAG_" + name).getInt(null);
            }
        } catch (ReflectiveOperationException e) {
            System.out.println("BGDISP ERR create displayUnsupported flagMissing"); return 3;
        }
        // SECURE 故意不申请：受保护内容保持受保护（蓝本注释同款）。
        ImageReader ir = ImageReader.newInstance(width, height, android.graphics.PixelFormat.RGBA_8888, 2);
        try {
            vd = dm.createVirtualDisplay(SCREEN_NAME, width, height, DEFAULT_DPI, ir.getSurface(), flags);
            if (vd == null) { System.out.println("BGDISP ERR create displayUnsupported null"); return 3; }
            int id = vd.getDisplay().getDisplayId();
            if (id <= Display.DEFAULT_DISPLAY || !vd.getDisplay().isValid()) {
                System.out.println("BGDISP ERR create displayUnsupported id=" + id);
                releaseQuiet(); return 3;
            }
            reader = ir;
            String imeNote = "";
            try { setImePolicyHide(id); } catch (Throwable t) { imeNote = " imePolicyHideFail=" + safeMsg(t); }
            State.write(new State(id, mode, width, height, Process.myPid(), now()));
            System.out.println("BGDISP CREATE OK displayId=" + id + " mode=" + mode
                    + " size=" + width + "x" + height + " pid=" + Process.myPid()
                    + " keep=" + keep + " sdk=" + Build.VERSION.SDK_INT + imeNote);
            hold(keep); // 阻塞持屏（shell 侧请后台化本进程）。
            return 0;
        } catch (Throwable t) {
            try { ir.close(); } catch (Throwable ignore) { } // 建屏失败也收 reader（进程即退，双保险）
            releaseQuiet();
            String kind = (t instanceof SecurityException) ? "securityRejected"
                    : (t instanceof IllegalArgumentException) ? "illegalArg(可能=OWN_FOCUS被ROM拒,试--mode public)"
                    : "displayUnsupported";
            System.out.println("BGDISP ERR create " + kind + " mode=" + mode + " detail=" + safeMsg(t));
            return 3;
        }
    }

    /** 持屏循环：到 keep 期或状态文件被摘（destroy/他人清理）即收场。 */
    private void hold(long keepSec) {
        long deadline = keepSec > 0 ? SystemClock.elapsedRealtime() + keepSec * 1000L : Long.MAX_VALUE;
        while (true) {
            if (SystemClock.elapsedRealtime() >= deadline) break;
            State st = State.read();
            if (st == null || st.pid != Process.myPid()) break; // destroy 已处理（幂等收场）
            try { Thread.sleep(30000); } catch (InterruptedException e) { break; }
        }
        State.removeIfMine(Process.myPid());
        releaseQuiet();
        System.out.println("BGDISP CREATE holder-exit pid=" + Process.myPid());
    }

    /** 蓝本 setImePolicyHide：DISPLAY_IME_POLICY_HIDE==2（隐藏 API 反射）。 */
    private void setImePolicyHide(int displayId) throws Exception {
        IBinder binder = (IBinder) Class.forName("android.os.ServiceManager")
                .getMethod("getService", String.class).invoke(null, "window");
        Object wm = Class.forName("android.view.IWindowManager$Stub")
                .getMethod("asInterface", IBinder.class).invoke(null, binder);
        wm.getClass().getMethod("setDisplayImePolicy", int.class, int.class)
                .invoke(wm, displayId, 2);
    }

    // ---------------------------------------------------------------- launch

    private int cmdLaunch(String[] argv) {
        String target = null;
        Integer displayId = null;
        for (int i = 0; i < argv.length; i++) {
            String a = argv[i];
            if ("--display".equals(a) && i + 1 < argv.length) displayId = (int) parseLong(argv[++i], -1);
            else if (target == null) target = a;
            else { System.out.println("BGDISP ERR launch badArg " + a); return 2; }
        }
        if (target == null) { usage(); return 2; }
        State st = State.read();
        if (displayId == null || displayId < 0) {
            if (st == null || !pidAlive(st.pid)) {
                System.out.println("BGDISP ERR launch noHolderState (先 create)"); return 5;
            }
            displayId = st.displayId;
        }
        // 红线：银行支付黑名单（目标包名与 component 前缀都过）。
        String pkgGuess = target.contains("/") ? target.substring(0, target.indexOf('/')) : target;
        if (isForbidden(pkgGuess)) { System.out.println("BGDISP ERR launch forbiddenTarget"); return 4; }
        try {
            Display d = resolveDisplay(displayId);
            if (d == null) { System.out.println("BGDISP ERR launch displayMissing id=" + displayId); return 5; }
            Intent intent = buildLaunchIntent(target);
            if (intent == null) { System.out.println("BGDISP ERR launch notLaunchable " + target); return 5; }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_MULTIPLE_TASK);
            // 蓝本 launchPackage：shell 不是 AMS 挂靠进程 → PendingIntent 绕
            // Context.startActivity 的 caller 检查（createDisplayContext + options 带 displayId）。
            ActivityOptions opts = ActivityOptions.makeBasic();
            opts.setLaunchDisplayId(displayId);
            PendingIntent pending = null;
            try {
                pending = PendingIntent.getActivity(ctx.createDisplayContext(d), displayId, intent,
                        PendingIntent.FLAG_ONE_SHOT | PendingIntent.FLAG_IMMUTABLE);
                pending.send(ctx, 0, null, null, null, null, opts.toBundle());
            } catch (SecurityException e) {
                System.out.println("BGDISP ERR launch launchDenied " + safeMsg(e)); return 4;
            } catch (PendingIntent.CanceledException e) {
                System.out.println("BGDISP ERR launch launchCancelled"); return 5;
            } finally {
                if (pending != null) try { pending.cancel(); } catch (Throwable ignore) { }
            }
            // 等目标上屏（蓝本 4000ms/120ms 轮询 getRunningTasks 按 displayId 过滤）。
            long deadline = SystemClock.uptimeMillis() + LAUNCH_TIMEOUT_MS;
            String wantPkg = intent.getComponent() != null
                    ? intent.getComponent().getPackageName() : pkgGuess;
            while (true) {
                String top = topPackageOnDisplay(displayId);
                if (top != null && top.equals(wantPkg)) break;
                if (SystemClock.uptimeMillis() >= deadline) {
                    System.out.println(top != null
                            ? "BGDISP ERR launch targetLeftDisplay top=" + top
                            : "BGDISP ERR launch launchUnconfirmed");
                    return 5;
                }
                try { Thread.sleep(120); } catch (InterruptedException ignore) { }
            }
            System.out.println("BGDISP LAUNCH OK displayId=" + displayId + " top="
                    + intent.getComponent());
            return 0;
        } catch (Throwable t) {
            System.out.println("BGDISP ERR launch " + t.getClass().getSimpleName() + " " + safeMsg(t));
            return 5;
        }
    }

    private Intent buildLaunchIntent(String target) {
        try {
            if (target.contains("/")) {
                int slash = target.indexOf('/');
                String pkg = target.substring(0, slash);
                String cls = target.substring(slash + 1);
                if (cls.startsWith(".")) cls = pkg + cls;
                Intent i = new Intent().setClassName(pkg, cls);
                if (ctx.getPackageManager().resolveActivity(i, 0) == null) return null;
                return i;
            }
            Intent i = ctx.getPackageManager().getLaunchIntentForPackage(target);
            if (i == null) return null;
            i.setPackage(target);
            return i;
        } catch (Throwable t) { return null; }
    }

    // ---------------------------------------------------------------- read

    private int cmdRead(String[] argv) {
        Integer displayId = null;
        String wantPkg = null;
        for (int i = 0; i < argv.length; i++) {
            String a = argv[i];
            if ("--mode".equals(a) && i + 1 < argv.length) mode = argv[++i];
            else if (displayId == null) displayId = (int) parseLong(a, -1);
            else if (wantPkg == null) wantPkg = a;
            else { System.out.println("BGDISP ERR read badArg " + a); return 2; }
        }
        if (displayId == null || displayId < 0) { usage(); return 2; }
        try {
            Display d = resolveDisplay(displayId);
            if (d == null) { System.out.println("BGDISP ERR read displayMissing id=" + displayId); return 5; }
            // 红线①：锁屏必须交还（BackgroundPolicy.mustHandBack：secure || locked）。
            KeyguardManager km = (KeyguardManager) ctx.getSystemService(Context.KEYGUARD_SERVICE);
            if (km != null && km.isKeyguardLocked()) {
                System.out.println("BGDISP ERR read secureLocked mustHandBack=1");
                return 7;
            }
            String fg = topPackageOnDisplay(displayId);
            if (fg == null) { System.out.println("BGDISP ERR read noForegroundTask id=" + displayId); return 6; }
            // 红线②：银行支付黑名单。
            if (isForbidden(fg)) { System.out.println("BGDISP ERR read forbiddenTarget pkg=" + fg); return 4; }
            String pkg = fg;
            if (wantPkg != null && !wantPkg.equals(fg)) {
                System.out.println("BGDISP ERR read displayTargetChanged fg=" + fg + " want=" + wantPkg);
                return 5;
            }
            TreeRead read = readTree(d, displayId, pkg);
            if (read == null) return 5; // readTree 已打印具体错误
            // screen text：头行 + 元素行（tab 分列：序号/角色/label/viewId/flags/bounds）。
            System.out.println("#screen display=" + displayId + " pkg=" + pkg + " mode=" + mode
                    + " elements=" + read.elements.size() + " complete=" + read.complete
                    + " hasSecret=" + read.hasSecrets + " visited=" + read.visited);
            int n = 1;
            for (BgNode e : read.elements) {
                System.out.println(n + "\t" + e.role + "\t" + e.label + "\t" + nz(e.viewId)
                        + "\t" + e.flags + "\t[" + e.bounds.left + "," + e.bounds.top
                        + "][" + e.bounds.right + "," + e.bounds.bottom + "]");
                n++;
            }
            System.out.println("BGDISP READ OK displayId=" + displayId + " pkg=" + pkg
                    + " elements=" + read.elements.size());
            return 0;
        } catch (Throwable t) {
            System.out.println("BGDISP ERR read " + t.getClass().getSimpleName() + " " + safeMsg(t));
            return 5;
        }
    }

    // ---------------------------------------------------------------- tree（蓝本 readTree/walk 等价）

    private static final class BgNode {
        final String role, label, viewId;
        final int flags;
        final Rect bounds;
        BgNode(String role, String label, String viewId, int flags, Rect bounds) {
            this.role = role; this.label = label; this.viewId = viewId; this.flags = flags; this.bounds = bounds;
        }
    }

    private static final class TreeRead {
        final List<BgNode> elements = new ArrayList<>();
        boolean complete = true;
        boolean hasSecrets = false;
        int visited = 0;
    }

    /** 一次性 UiAutomation 事务（蓝本 PrivilegedTreeAccess.TreeConnection 等价）。 */
    private TreeRead readTree(Display d, int displayId, String pkg) {
        TreeConnection conn = null;
        try {
            conn = new TreeConnection(pkg);
            Object automation = conn.open(d);
            try {
                try { UiAutomation.class.getMethod("clearCache").invoke(automation); } catch (Throwable ignore) { }
                @SuppressWarnings("unchecked")
                SparseArray<List<AccessibilityWindowInfo>> all =
                        (SparseArray<List<AccessibilityWindowInfo>>) UiAutomation.class
                                .getMethod("getWindowsOnAllDisplays").invoke(automation);
                if (all == null) { System.out.println("BGDISP ERR read treeUnavailable(all=null)"); return null; }
                List<AccessibilityWindowInfo> displayWindows = all.get(displayId);
                if (displayWindows == null) displayWindows = new ArrayList<>();
                List<AccessibilityWindowInfo> windows = new ArrayList<>();
                for (AccessibilityWindowInfo w : displayWindows) {
                    if (w.getType() == AccessibilityWindowInfo.TYPE_APPLICATION) windows.add(w);
                }
                int selected = -1;
                for (int i = 0; i < windows.size(); i++) {
                    AccessibilityNodeInfo r = windows.get(i).getRoot();
                    CharSequence p = r == null ? null : r.getPackageName();
                    if (pkg.equals(p == null ? null : p.toString())) { selected = i; break; }
                }
                if (selected < 0) {
                    System.out.println("BGDISP ERR read treeUnavailable noWindowFor=" + pkg
                            + " appWindows=" + windows.size()
                            + " displayWindows=" + displayWindows.size());
                    return null;
                }
                TreeRead tree = new TreeRead();
                AccessibilityNodeInfo root = windows.get(selected).getRoot();
                try { walk(root, tree, 0); } finally { if (root != null) root.recycle(); }
                return tree;
            } finally {
                conn.closeQuietly(automation);
            }
        } catch (Throwable t) {
            boolean timeout = t instanceof java.util.concurrent.TimeoutException
                    || (t instanceof InvocationTargetException
                        && t.getCause() instanceof java.util.concurrent.TimeoutException);
            System.out.println("BGDISP ERR read " + (timeout ? "treeConnectTimeout" : "treeUnavailable")
                    + " " + t.getClass().getSimpleName() + " " + safeMsg(t));
            return null;
        }
    }

    /** 树遍历（蓝本 walk 等价）：预算 600，只收可见 + (可交互或有文本) 节点。 */
    private void walk(AccessibilityNodeInfo node, TreeRead tree, int indent) {
        if (node == null) { tree.complete = false; return; }
        if (tree.visited >= NODE_BUDGET) { tree.complete = false; return; }
        tree.visited++;
        boolean password = node.isPassword() || secretInput(node);
        String best = bestText(node);
        boolean secret = password || isSecretField(node);
        if (node.isVisibleToUser() && secret) tree.hasSecrets = true;
        boolean actionable = node.isClickable() || node.isLongClickable() || node.isEditable()
                || node.isCheckable() || node.isScrollable();
        if (node.isVisibleToUser() && (actionable || !best.isEmpty())) {
            Rect rect = new Rect();
            node.getBoundsInScreen(rect);
            tree.elements.add(toElement(node, best, rect, password, secret));
        }
        int childIndent = node.isScrollable() ? indent + 1 : indent;
        for (int i = 0; i < node.getChildCount(); i++) {
            if (tree.visited >= NODE_BUDGET) { tree.complete = false; break; }
            AccessibilityNodeInfo child = node.getChild(i);
            try { walk(child, tree, childIndent); } finally { if (child != null) child.recycle(); }
        }
    }

    private BgNode toElement(AccessibilityNodeInfo node, String best, Rect rect, boolean password, boolean secret) {
        String cls = node.getClassName() == null ? "" : node.getClassName().toString();
        String role = roleOf(node, cls);
        String hint = nz(node.getHintText());
        String desc = nz(node.getContentDescription());
        boolean filled = !node.isShowingHintText() && !isBlank(node.getText());
        // 红线③（蓝本 BackgroundTree.label）：密码=不显；其它敏感=字段名+掩码。
        String label;
        if (password) label = "";
        else if (secret) {
            String name = desc.isEmpty() ? hint : desc;
            label = cap(filled ? (name + " ●●●●●●").trim() : name);
        } else {
            label = redact(cap(best));
        }
        int flags = 0;
        if (node.isPassword()) flags |= 1;
        if (secret) flags |= 2;
        if (node.isEditable()) flags |= 4;
        if (node.isClickable()) flags |= 8;
        if (node.isLongClickable()) flags |= 16;
        if (node.isScrollable()) flags |= 32;
        if (node.isFocused()) flags |= 64;
        // 红线④：可点且命中敏感动作词 → 标记位 128（SensitiveWords.confirmHit 口径）。
        if (node.isClickable() && confirmHit(label)) flags |= 128;
        return new BgNode(role, label, node.getViewIdResourceName(), flags, rect);
    }

    private String roleOf(AccessibilityNodeInfo node, String cls) {
        if (node.isEditable()) return "输入框";
        if (cls.endsWith("Switch") || cls.contains("Switch")) return "开关";
        if (node.isCheckable()) return "勾选框";
        if (cls.contains("Button") || (node.isClickable() && node.getText() != null)) return "按钮";
        if (cls.contains("ImageView") && node.isClickable()) return "图片";
        if (cls.contains("RecyclerView") || cls.contains("ListView")) return "列表";
        if (node.isClickable()) return "按钮";
        return "文本";
    }

    private String bestText(AccessibilityNodeInfo node) {
        if (!isBlank(node.getText())) return node.getText().toString();
        if (!isBlank(node.getContentDescription())) return node.getContentDescription().toString();
        if (node.isEditable() && !isBlank(node.getHintText())) return node.getHintText().toString();
        return "";
    }

    /** 密码型 inputType（蓝本 secretInput）。 */
    private boolean secretInput(AccessibilityNodeInfo node) {
        int klass = node.getInputType() & InputType.TYPE_MASK_CLASS;
        int variation = node.getInputType() & InputType.TYPE_MASK_VARIATION;
        return (klass == InputType.TYPE_CLASS_TEXT && (variation == InputType.TYPE_TEXT_VARIATION_PASSWORD
                || variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
                || variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD))
                || (klass == InputType.TYPE_CLASS_NUMBER && variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD);
    }

    /** hint/desc/viewId 命中敏感词表（蓝本 SensitiveWords.secretHit 简版）。 */
    private boolean isSecretField(AccessibilityNodeInfo node) {
        String hint = nz(node.getHintText()).toLowerCase(Locale.ROOT);
        String desc = nz(node.getContentDescription()).toLowerCase(Locale.ROOT);
        for (String w : SECRET_WORDS) if (hint.contains(w) || desc.contains(w)) return true;
        String id = nz(node.getViewIdResourceName());
        if (!id.isEmpty()) for (String w : idWords(id)) if (SECRET_ID_WORDS.contains(w)) return true;
        return false;
    }

    /** 敏感动作词命中（蓝本 confirmHit 口径：≤24 字符或以词开头/结尾才算）。 */
    private boolean confirmHit(String label) {
        String text = label == null ? "" : label.trim();
        if (text.isEmpty()) return false;
        for (String w : CONFIRM_WORDS) {
            if (!text.contains(w)) continue;
            if (text.length() <= 24 || text.startsWith(w) || text.endsWith(w)) return true;
        }
        return false;
    }

    /** viewId 尾段拆词（蓝本 SensitiveWords.idWords：分隔符/驼峰 + 相邻拼接）。 */
    private static List<String> idWords(String viewId) {
        List<String> out = new ArrayList<>();
        if (viewId == null || viewId.isEmpty()) return out;
        String tail = viewId;
        int i = tail.lastIndexOf(":id/");
        if (i >= 0) tail = tail.substring(i + 4);
        else { int s = tail.lastIndexOf('/'); if (s >= 0) tail = tail.substring(s + 1); }
        StringBuilder cur = new StringBuilder();
        List<String> words = new ArrayList<>();
        for (int c = 0; c < tail.length(); c++) {
            char ch = tail.charAt(c);
            if (!Character.isLetterOrDigit(ch)) flushWord(cur, words);
            else if (Character.isUpperCase(ch) && c > 0 && Character.isLowerCase(tail.charAt(c - 1))) {
                flushWord(cur, words); cur.append(Character.toLowerCase(ch));
            } else cur.append(Character.toLowerCase(ch));
        }
        flushWord(cur, words);
        out.addAll(words);
        for (int k = 0; k + 1 < words.size(); k++) out.add(words.get(k) + words.get(k + 1));
        return out;
    }

    private static void flushWord(StringBuilder cur, List<String> words) {
        if (cur.length() > 0) { words.add(cur.toString()); cur.setLength(0); }
    }

    /** 身份证/银行卡掩码（蓝本 BackgroundTree.redact）：只留尾 4 位。 */
    private static String redact(String text) {
        Matcher m = ID_CARD.matcher(text);
        StringBuilder out = new StringBuilder();
        while (m.find()) {
            String tail = m.group().replaceAll("[^0-9Xx]", "");
            m.appendReplacement(out, "«身份证 ****" + tail.substring(tail.length() - 4) + "»");
        }
        m.appendTail(out);
        text = out.toString();
        m = BANK_CARD.matcher(text);
        out = new StringBuilder();
        while (m.find()) {
            String digits = m.group().replaceAll("[^0-9]", "");
            m.appendReplacement(out, "«银行卡 ****" + digits.substring(digits.length() - 4) + "»");
        }
        m.appendTail(out);
        return out.toString();
    }

    private static String cap(String text) {
        String clean = text.replace('\n', ' ').trim();
        return clean.length() <= LINE_CAP ? clean : clean.substring(0, LINE_CAP - 1) + "…";
    }

    private static boolean isBlank(CharSequence s) {
        return s == null || s.toString().trim().isEmpty();
    }
    private static String nz(CharSequence s) { return s == null ? "" : s.toString(); }

    // ---------------------------------------------------------------- UiAutomation 连接（蓝本 TreeConnection 等价）

    private final class TreeConnection {
        private final String target;
        private final Binder token = new Binder();
        private Object manager;
        private Method unregisterMethod;
        private Object registeredClient;
        private boolean registered = false;

        TreeConnection(String target) { this.target = target; }

        Object open(Display display) throws Exception {
            if (Build.VERSION.SDK_INT < 34) throw new IllegalStateException("textConnectionUnavailable");
            Class<?> clientType = Class.forName("android.accessibilityservice.IAccessibilityServiceClient");
            Class<?> managerType = Class.forName("android.view.accessibility.IAccessibilityManager");
            manager = Class.forName("android.view.accessibility.IAccessibilityManager$Stub")
                    .getMethod("asInterface", IBinder.class).invoke(null,
                            Class.forName("android.os.ServiceManager")
                                    .getMethod("getService", String.class)
                                    .invoke(null, Context.ACCESSIBILITY_SERVICE));
            unregisterMethod = managerType.getMethod("unregisterUiTestAutomationService", clientType);
            Class<?> connectionType = Class.forName("android.app.IUiAutomationConnection");
            Object connection = Proxy.newProxyInstance(connectionType.getClassLoader(),
                    new Class[]{connectionType}, new InvocationHandler() {
                        @Override public Object invoke(Object proxy, Method method, Object[] args) throws Throwable {
                            String name = method.getName();
                            if ("asBinder".equals(name)) return token;
                            // 让 UiAutomation 走到正常 init/timeout 态（蓝本注释同款）。
                            if ("connect".equals(name)) {
                                try { register(args != null && args.length > 0 ? args[0] : null); }
                                catch (Throwable ignore) { }
                                return null;
                            }
                            if ("disconnect".equals(name)) { unregister(); return null; }
                            if ("toString".equals(name)) return "AiyayiBgTreeConnection";
                            if ("hashCode".equals(name)) return System.identityHashCode(proxy);
                            if ("equals".equals(name)) return proxy == (args != null && args.length > 0 ? args[0] : null);
                            throw new UnsupportedOperationException("node only");
                        }
                    });
            // per-display 连接的关键：displayContext 进 UiAutomation（蓝本同款）。
            Context dctx = ctx.createDisplayContext(display);
            Object automation = UiAutomation.class
                    .getConstructor(Context.class, connectionType).newInstance(dctx, connection);
            UiAutomation.class.getMethod("connectWithTimeout", int.class, long.class)
                    .invoke(automation, UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES,
                            TREE_CONNECT_TIMEOUT_MS);
            return automation;
        }

        private void register(Object client) throws Exception {
            AccessibilityServiceInfo info = new AccessibilityServiceInfo();
            info.packageNames = new String[]{target};
            info.eventTypes = AccessibilityEvent.TYPES_ALL_MASK;
            info.feedbackType = AccessibilityServiceInfo.FEEDBACK_GENERIC;
            info.flags = AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
                    | AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
                    | AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS;
            AccessibilityServiceInfo.class.getMethod("setCapabilities", int.class).invoke(info,
                    AccessibilityServiceInfo.CAPABILITY_CAN_RETRIEVE_WINDOW_CONTENT);
            int uid = ctx.getApplicationInfo() != null ? ctx.getApplicationInfo().uid : Process.myUid();
            int userId = (Integer) Class.forName("android.os.UserHandle")
                    .getMethod("getUserId", int.class).invoke(null, uid);
            Method registerMethod = manager.getClass().getMethod("registerUiTestAutomationService",
                    IBinder.class, Class.forName("android.accessibilityservice.IAccessibilityServiceClient"),
                    AccessibilityServiceInfo.class, int.class, int.class);
            registerMethod.invoke(manager, token, client, info, userId,
                    UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
            registeredClient = client;
            registered = true;
        }

        private void unregister() {
            if (!registered || registeredClient == null) return;
            try { unregisterMethod.invoke(manager, registeredClient); } catch (Throwable ignore) { }
            registered = false;
            registeredClient = null;
        }

        void closeQuietly(Object automation) {
            try { unregister(); } catch (Throwable ignore) { }
            if (automation != null) {
                try { UiAutomation.class.getMethod("disconnect").invoke(automation); }
                catch (Throwable ignore) { }
            }
        }
    }

    // ---------------------------------------------------------------- destroy / status / 查询工具

    /** 无条件幂等收场：kill holder（进程死→系统摘屏）+ 删状态文件。 */
    private static int cmdDestroy(String[] argv) {
        State st = State.read();
        if (st == null) { System.out.println("BGDISP DESTROY EMPTY (no state)"); return 0; }
        String note = "";
        if (st.pid != Process.myPid() && pidAlive(st.pid)) {
            try {
                Process.killProcess(st.pid); // SIGKILL：binder 死亡 → DMS 自动 release VD
                note = " killed";
                try { Thread.sleep(500); } catch (InterruptedException ignore) { }
            } catch (Throwable t) { note = " killFail=" + t.getClass().getSimpleName(); }
        }
        State.remove();
        System.out.println("BGDISP DESTROY OK displayId=" + st.displayId + " pid=" + st.pid + note);
        return 0;
    }

    private static int cmdStatus(String[] argv) {
        State st = State.read();
        if (st == null) { System.out.println("BGDISP STATUS none"); return 0; }
        boolean alive = pidAlive(st.pid);
        boolean present = false;
        try {
            if (Looper.myLooper() == null) Looper.prepareMainLooper();
            Context c = systemContext();
            DisplayManager dm = c.getSystemService(DisplayManager.class);
            for (Display d : dm.getDisplays()) if (d.getDisplayId() == st.displayId) present = true;
        } catch (Throwable ignore) { }
        System.out.println("BGDISP STATUS displayId=" + st.displayId + " mode=" + st.mode
                + " size=" + st.w + "x" + st.h + " pid=" + st.pid
                + " holderAlive=" + alive + " displayPresent=" + present
                + " createdAt=" + st.createdAt);
        return 0;
    }

    private Display resolveDisplay(int displayId) {
        DisplayManager dm = ctx.getSystemService(DisplayManager.class);
        for (Display d : dm.getDisplays()) if (d.getDisplayId() == displayId) return d;
        return null;
    }

    /** 指定屏的栈顶任务包名（getRunningTasks 按 displayId 过滤；无任务返回 null）。 */
    private String topPackageOnDisplay(int displayId) {
        try {
            ActivityManager am = (ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
            for (ActivityManager.RunningTaskInfo task : am.getRunningTasks(50)) {
                if (task.displayId == displayId && task.topActivity != null) {
                    return task.topActivity.getPackageName();
                }
            }
        } catch (Throwable ignore) { }
        return null;
    }

    /** 黑名单：true=禁止（精确表 + 关键词 contains）。 */
    private static boolean isForbidden(String pkg) {
        String lower = pkg == null ? "" : pkg.toLowerCase(Locale.ROOT);
        for (String bad : FORBIDDEN_EXACT) if (lower.equals(bad)) return true;
        for (String kw : FORBIDDEN_KEYWORDS) if (lower.contains(kw)) return true;
        return false;
    }

    private static boolean pidAlive(int pid) {
        if (pid <= 0) return false;
        return new File("/proc/" + pid).exists();
    }

    private static long parseLong(String s, long def) {
        try { return Long.parseLong(s.trim()); } catch (Exception e) { return def; }
    }

    private static String now() {
        return String.valueOf(System.currentTimeMillis());
    }

    private void releaseQuiet() {
        try { if (vd != null) vd.release(); } catch (Throwable ignore) { }
        try { if (reader != null) reader.close(); } catch (Throwable ignore) { }
        vd = null; reader = null;
    }

    // ---------------------------------------------------------------- 状态文件

    private static final class State {
        final int displayId, w, h, pid;
        final String mode, createdAt;
        State(int displayId, String mode, int w, int h, int pid, String createdAt) {
            this.displayId = displayId; this.mode = mode; this.w = w; this.h = h;
            this.pid = pid; this.createdAt = createdAt;
        }
        static State read() {
            try {
                String s = new String(Files.readAllBytes(new File(STATE_PATH).toPath()),
                        StandardCharsets.UTF_8).trim();
                if (s.isEmpty()) return null;
                return new State(
                        (int) field(s, "displayId"), str(s, "mode"),
                        (int) field(s, "w"), (int) field(s, "h"),
                        (int) field(s, "pid"), str(s, "createdAt"));
            } catch (Throwable t) { return null; }
        }
        static void write(State st) {
            try {
                String json = "{\"displayId\":" + st.displayId + ",\"mode\":\"" + st.mode
                        + "\",\"w\":" + st.w + ",\"h\":" + st.h + ",\"pid\":" + st.pid
                        + ",\"createdAt\":\"" + st.createdAt + "\"}";
                File f = new File(STATE_PATH);
                File tmp = new File(STATE_PATH + ".tmp");
                Files.write(tmp.toPath(), json.getBytes(StandardCharsets.UTF_8));
                if (!tmp.renameTo(f)) throw new IllegalStateException("renameFail");
            } catch (Throwable t) {
                System.out.println("BGDISP ERR stateWriteFail " + t.getClass().getSimpleName());
            }
        }
        static void remove() { try { new File(STATE_PATH).delete(); } catch (Throwable ignore) { } }
        static void removeIfMine(int pid) {
            State st = read();
            if (st != null && st.pid == pid) remove();
        }
        private static long field(String json, String key) {
            Matcher m = Pattern.compile("\"" + key + "\":\\s*(-?\\d+)").matcher(json);
            return m.find() ? Long.parseLong(m.group(1)) : -1;
        }
        private static String str(String json, String key) {
            Matcher m = Pattern.compile("\"" + key + "\":\\s*\"([^\"]*)\"").matcher(json);
            return m.find() ? m.group(1) : "";
        }
    }

    private Context ctx;
    private String mode = "focus";
    private VirtualDisplay vd;
    private ImageReader reader;
    private int width = SHORT_SIDE, height = LONG_SIDE;
}
