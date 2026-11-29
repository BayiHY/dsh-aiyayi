package com.aiyayi.launcher;

import android.content.Context;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 引擎拉起器（v0.5.0 A 批）：proot 五件套组 argv，把自家第二实例（3090）拉起来。
 *
 * argv 逐项照抄 DSH-Go manifest.launch.argv（52 项，台账 1.1#6 的权威模板）：
 *   proot → binds（/dev /proc /sys /system /apex + empty→selinux + shm→/dev/shm）→ /usr/bin/env -i
 *   → 固定 GUEST_ENV 白名单 → {GUEST_ENV} 扩展位 → /bin/sh -c "echo $$ > pidfile; exec dsh web ..."。
 * 唯一改动（对齐台账 3.2#3/#4 + launcher.py 红线闸门）：
 *   - DSH_HOME=/root/.dsh-launch（独立 home，第二实例隔离）；
 *   - --port 3090（避四服务 3080/3081/3082/52123）；
 *   - --patch /opt/dsh-app/ai.patch.yml（自家 overlay，取代 phone/search/auth/speech 四件）；
 *   - 命令尾带 launcher.py 白名单标记串（闸门放行判据②）。
 * 超时口径（台账 3.2#10）：token 180s 预算 → URL 出现后 90s 端口探测 → 250ms 轮询。
 */
public final class EngineManager {

    public static final int ENGINE_PORT = 3090;
    static final long TOKEN_TIMEOUT_MS = 180_000;
    static final long PORT_PROBE_MS = 90_000;

    /** tokenLine 正则（manifest.launch.tokenLine.regex 原文）。 */
    static final Pattern TOKEN_URL =
            Pattern.compile("^dsh web: (http://127\\.0\\.0\\.1:[0-9]+/)\\?token=([A-Za-z0-9_-]+)");

    private static Process proc;
    private static String token, baseUrl;
    private static volatile boolean running = false;
    private static volatile long pid = -1;
    private static volatile long startedAt = 0;

    // ==================== v0.5.6 案3：proot 僵尸清尸 ====================
    // 【实锤】每次 install 杀环境积 1 个孤儿 libproot（--kill-on-exit 没收口：install 时
    // proot 被 SIGKILL 而非退出链，kill-on-exit 只管自己 fork 的子进程、收不到刀）。
    // 清尸两层：①拉起前扫自家 uid（u0_a387 组）的 libproot 孤儿并 SIGKILL——uid 判别
    // 写死在代码（自家=android.system.Os.myUid() 实时取，绝不硬编码别的应用 uid，
    // DSH-Go 的 u0_a431 组/其他任何组一律不碰）；②--kill-on-exit 链路核查结论见注释。

    /** 拉起前清自家 uid 的孤儿 proot（经 ps 扫描，kill 只对自家 uid 的 libproot）。 */
    private static void reapOrphanProots(Context ctx) {
        try {
            // android.system.Os 无 myUid（API 26 表里没有）——用 Process.myUid()
            int myUid = android.os.Process.myUid();
            Process ps = new ProcessBuilder("ps", "-A").redirectErrorStream(true).start();
            java.io.BufferedReader r = new java.io.BufferedReader(
                    new java.io.InputStreamReader(ps.getInputStream()));
            String line;
            int killed = 0;
            while ((line = r.readLine()) != null) {
                String[] cols = line.trim().split("\\s+");
                // ps -A 列：USER PID PPID ... NAME（8 列起，NAME 在最后一列）
                if (cols.length < 9 || !cols[8].endsWith("libproot.so")) continue;
                int uid;
                try {
                    java.util.regex.Matcher um = java.util.regex.Pattern
                            .compile("u(\\d+)_a(\\d+)").matcher(cols[0]);
                    if (!um.find()) continue;
                    uid = Integer.parseInt(um.group(1)) * 100000
                            + Integer.parseInt(um.group(2)) + 10000;
                } catch (Exception e) { continue; }
                if (uid != myUid) continue; // 红线：只清自家 uid，别家绝不碰
                try {
                    android.system.Os.kill(Integer.parseInt(cols[1]),
                            android.system.OsConstants.SIGKILL);
                    killed++;
                } catch (Exception ignore) {}
            }
            r.close();
            ps.waitFor();
            if (killed > 0) EngineLog.append(ctx, "orphan proot reaped: " + killed
                    + " (uid=" + myUid + ",自家组限定)");
        } catch (Exception e) {
            EngineLog.append(ctx, "proot reap skip: " + e.getClass().getSimpleName());
        }
    }
    // 【断点钉死】v0.5.4 真机"永远拉起中"链：插页「先回主面板」addView 已挂 view 闪退
    // （IllegalStateException）→ 进程死 → start() 线程死在 token 捕获窗 → token 静态字段
    // 随进程蒸发 → 但 proot/node 是孤儿继续活（3090=401 应答）→ APP 重启后 statics 清零、
    // onCreate 判活跳过插页 → token 无处取回，UI 卡死。修：token/startedAt 落 prefs，
    // start() 入口发现"进程活着（3090 可达）但自己没有 token"→ 读盘接管，不再重启。

    private static final String PREFS = "engine";
    private static final String K_TOKEN = "token";
    private static final String K_PID = "pid";

    private static android.content.SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** v0.5.5：探测式接管（不拉起、不阻塞）——引擎活着且盘里有 token 就恢复内存态。
     *  @return 恢复成功（token 已在手）true；否则 false（未拉起/无盘 token）。 */
    public static synchronized boolean tryOrphanTakeover(Context ctx) {
        if (running && token != null && !token.isEmpty()) return true;
        String saved = prefs(ctx).getString(K_TOKEN, "");
        if (saved.isEmpty()) return false;
        boolean portUp = false;
        try {
            java.net.Socket s = new java.net.Socket();
            s.connect(new java.net.InetSocketAddress("127.0.0.1", ENGINE_PORT), 1200);
            s.close();
            portUp = true;
        } catch (Exception ignore) {}
        if (!portUp) return false;
        token = saved;
        baseUrl = "http://127.0.0.1:" + ENGINE_PORT + "/";
        running = true;
        startedAt = System.currentTimeMillis();
        pid = prefs(ctx).getLong(K_PID, -1);
        proc = null;
        EngineLog.append(ctx, "orphan takeover (probe): token restored");
        return true;
    }

    private static void persistToken(Context ctx) {
        try {
            prefs(ctx).edit()
                    .putString(K_TOKEN, token == null ? "" : token)
                    .putLong(K_PID, pid)
                    .apply();
        } catch (Exception ignore) {}
        writeRuntimeUrlFile(ctx);
        announceRuntimeUrl(ctx); // vc40 ①：自报家门给 3091（账本方案，绕开全部文件权限雷区）
    }

    /**
     * vc40 ①：POST /api/runtime_announce 到 3091（APP 自报家门——token 不经文件权限
     * 雷区，3091 写 proot 内本地账本）。失败静默（3091 未起/网络抖动都不挡拉起链）。
     * EngineManager 判活前缀拉起 3091 后本方法被调（拉起链顺序 引擎→面板→announce，
     * 天然闭环）；3091 若晚于 announce 起来，靠「账本空+TCP 活=unknown 提示重拉」兜底。
     */
    private static void announceRuntimeUrl(Context ctx) {
        try {
            final String tok = token == null ? "" : token;
            if (tok.isEmpty()) return; // 死机 tombstone 不 announce（面板走 unknown/managed 口径）
            Thread t = new Thread(new Runnable() { @Override public void run() {
                try {
                    java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                            new URL("http://127.0.0.1:" + GuestSetup.PANEL_PORT + "/api/runtime_announce")
                                    .openConnection();
                    c.setConnectTimeout(2500);
                    c.setReadTimeout(4000);
                    c.setRequestMethod("POST");
                    c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                    c.setDoOutput(true);
                    java.io.OutputStream o = c.getOutputStream();
                    o.write(("{\"port\":" + ENGINE_PORT + ",\"token\":\"" + tok + "\"}")
                            .getBytes("UTF-8"));
                    o.flush(); o.close();
                    c.getResponseCode(); // 触发发送；响应不关心
                    c.disconnect();
                } catch (Throwable ignore) {}
            } }, "mig-announce");
            t.setDaemon(true);
            t.start();
        } catch (Throwable ignore) {}
    }

    /**
     * vc37：自家环境实时地址落盘（runtime-url.json）——3090 token 行不落任何 proot 可读
     * 日志（前置验证坐实：instance.log 无 3090 行、boot-log.jsonl 不在盘上且 v0.5.8 脱敏
     * 闸门挡明文），token 权威源=EngineManager 内存态，这里落盘供 3081 面板 instance_url
     * 现查。落点双保险：①/sdcard/1/dsh/（proot 可读实证区，同 panel-port.json 惯例；
     * ★proot 读 APP external dir 被 scoped storage 挡——_bp1 实测读向也挡，external 不可作
     * 面板读源）②APP external dir（记录件，proot 读不到但 APP 自看）。主落点写失败静默降级。
     * 引擎停机写 tombstone（running:false，token 空）——面板显示「未拉起」引导。
     */
    static void writeRuntimeUrlFile(Context ctx) {
        try {
            org.json.JSONObject o = new org.json.JSONObject();
            boolean alive = token != null && !token.isEmpty();
            o.put("port", ENGINE_PORT);
            o.put("url", alive ? "http://127.0.0.1:" + ENGINE_PORT + "/?token=" + token
                    : "http://127.0.0.1:" + ENGINE_PORT + "/");
            o.put("token", alive ? token : "");
            o.put("running", alive);
            o.put("ts", System.currentTimeMillis());
            byte[] data = o.toString().getBytes("UTF-8");
            // 主落点：/sdcard/1/dsh/（proot 可读）
            try {
                java.io.FileOutputStream fo = new java.io.FileOutputStream(
                        new File("/sdcard/1/dsh/runtime-url.json"));
                fo.write(data);
                fo.close();
            } catch (Throwable primaryFail) {
                // 次落点：APP external dir（proot 读不到，仅记录）
                try {
                    File ext = ctx.getExternalFilesDir(null);
                    if (ext != null) {
                        java.io.FileOutputStream fo = new java.io.FileOutputStream(
                                new File(ext, "runtime-url.json"));
                        fo.write(data);
                        fo.close();
                    }
                } catch (Throwable ignore) {}
            }
        } catch (Throwable ignore) {}
    }

    private EngineManager() {}

    public static synchronized boolean isRunning() { return running; }
    public static synchronized String token() { return token; }
    public static synchronized String baseUrl() { return baseUrl; }
    public static synchronized long pid() { return pid; }

    /** 引擎就绪后的面板地址（带 token 一次换 cookie；cookie 由引擎落盘跨进程有效）。 */
    public static String panelUrl() {
        return (token == null || token.isEmpty())
                ? "http://127.0.0.1:3091/"
                : "http://127.0.0.1:3090/?token=" + token;
    }

    /** 拉起引擎（阻塞至 token 捕获 + 端口连通，或超时失败）。回调均在调用线程。 */
    public static synchronized String start(Context ctx, File rootfs, File filesDir) throws Exception {
        if (running) return token;
        // v0.5.5 孤儿接管：proot/node 还活着（3090 可达）但本进程 statics 已清（覆盖装/
        // 闪退重启）——prefs 里有 token 就直接恢复，绝不重复拉起（会撞端口/杀孤儿的坑）。
        {
            String saved = prefs(ctx).getString(K_TOKEN, "");
            boolean portUp = false;
            try {
                java.net.Socket s = new java.net.Socket();
                s.connect(new java.net.InetSocketAddress("127.0.0.1", ENGINE_PORT), 1200);
                s.close();
                portUp = true;
            } catch (Exception ignore) {}
            if (portUp && !saved.isEmpty()) {
                token = saved;
                baseUrl = "http://127.0.0.1:" + ENGINE_PORT + "/";
                running = true;
                startedAt = System.currentTimeMillis();
                pid = prefs(ctx).getLong(K_PID, -1);
                proc = null; // 进程句柄不在本进程：stop 链走 pidfile 兜底（设计内）
                writeRuntimeUrlFile(ctx); // vc37：接管成功同步刷新 runtime-url.json
                EngineLog.append(ctx, "orphan takeover: engine alive on " + ENGINE_PORT
                        + ", token restored from prefs");
                BootLogFeed.resetSession();
                BootLogFeed.ok("孤儿接管：引擎已在 3090 活着，token 从盘上恢复（未重新拉起）");
                return token;
            }
            // 端口活着但没存过 token（理论罕见）：如实在日志留痕，继续走正常拉起
            //（proot --kill-on-exit 会顶掉旧实例）
            if (portUp) EngineLog.append(ctx, "engine alive on " + ENGINE_PORT
                    + " but no saved token; relaunching");
        }
        BootLogFeed.resetSession();
        BootLogFeed.stage("① 前置清扫（孤儿 proot / 运行时核对）");
        GuestSetup.prepareAll(ctx, rootfs, null);
        reapOrphanProots(ctx); // v0.5.6 案3：拉起前清自家 uid 孤儿 proot（3090 撞端口的因）
        BootLogFeed.ok("① 前置清扫完成（" + ((System.currentTimeMillis() - startedAt) / 1000) + "s 内）");

        File bin = new File(filesDir, RuntimeExtractor.BIN_DIR);
        String nativeLib = bin.getAbsolutePath();           // {NATIVE_LIB_DIR}
        String rootfsPath = rootfs.getAbsolutePath();       // {ROOTFS}
        String tmp = new File(filesDir, "proot-tmp").getAbsolutePath(); // {TMP}
        tmpDir(tmp);

        List<String> argv = new ArrayList<>();
        // ---- proot 五件套 + binds（manifest.launch.argv[0..31]）----
        argv.add(nativeLib + "/libproot.so");
        argv.add("--kill-on-exit");
        argv.add("--link2symlink");
        argv.add("--sysvipc");
        argv.add("-L");
        argv.add("-0");
        argv.add("--rootfs=" + rootfsPath);
        argv.add("--cwd=/root");
        bind(argv, "/dev");
        bind(argv, "/dev/urandom:/dev/random");
        bind(argv, "/proc");
        bind(argv, "/proc/self/fd:/dev/fd");
        bind(argv, "/proc/self/fd/0:/dev/stdin");
        bind(argv, "/proc/self/fd/1:/dev/stdout");
        bind(argv, "/proc/self/fd/2:/dev/stderr");
        bind(argv, "/sys");
        bind(argv, rootfsPath + "/var/lib/dsh-app/empty:/sys/fs/selinux");
        bind(argv, rootfsPath + "/var/lib/dsh-app/shm:/dev/shm");
        bind(argv, "/system");
        bind(argv, "/apex");
        // ---- env -i + 固定白名单（argv[32..47]，DSH_HOME 换独立 home）----
        argv.add("/usr/bin/env");
        argv.add("-i");
        argv.add("HOME=/root");
        argv.add("USER=root");
        argv.add("LOGNAME=root");
        argv.add("SHELL=/bin/bash");
        argv.add("PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
        argv.add("LANG=C.UTF-8");
        argv.add("TERM=xterm-256color");
        argv.add("TMPDIR=/tmp");
        argv.add("DSH_HOME=/root/.dsh-launch");
        argv.add("XDG_DATA_DIRS=/usr/local/share:/usr/share:/system");
        argv.add("pnpm_config_registry=https://registry.npmmirror.com/");
        argv.add("UV_USE_IO_URING=0");
        argv.add("NARB_DISABLE_NATIVE_CACHE=1");
        argv.add("NODE_OPTIONS=--dns-result-order=ipv4first");
        // ---- {GUEST_ENV} 扩展位（manifest：standalone element -> zero or more KEY=VALUE；
        //      本批注入 TZ；B 批 credentials 迁移时在此追加 DEEPSEEK_API_KEY）----
        argv.add("TZ=Asia/Shanghai");
        // v0.6.0-alpha/vc33【砍浏览器拉起子进程】：注入非空 SSH_CONNECTION →
        // dsh-launch-environment launchedThroughSsh=true → node 的浏览器拉起（xdg-open/
        // gio 在 Android 下全 ENOENT，报错打印还与 stdout 同 pty 抢缓冲）被源头抑制。
        // 必须放 argv 的 env 白名单层：外层 /usr/bin/env -i 会清空 spawn env，
        // 只写 pb.environment() 穿不进 proot（APP 是 proot 直接父进程，白名单项原样继承）。
        // 引擎源码佐证：dsh-launch-environment/src/index.ts:125-133（env 技巧）+
        // dsh-web-app/src/startup.ts:97-104（--no-open flag，本命令 251 行已带）。
        argv.add("SSH_CONNECTION=1");
        // ---- /bin/sh -c ...（argv[49..51]）----
        argv.add("/bin/sh");
        argv.add("-c");
        // v0.5.13：pty 强制行缓冲——node 对管道是块缓冲（4KB 堵积，pnpm 探活输出全憋着），
        // tailer 无米下锅。外包 util-linux script（rootfs usr/bin/script 实锤在包，67KB）
        // 让 stdout/stderr 变行缓冲，pnpm 子进程继承终端行为每行即出。
        // 原命令含双引号/分号：外包层用单引号包裹+内部单引号转义（'\''）。
        // v0.5.17【pty 副作用根修，证据链：script 起效后 node 自报 URL 即挂起——
        // 3090 LISTEN(owner=launcher)+TCP 通+HTTP 零响应+stdout 静默，头号嫌疑=
        // dsh 检测到真 controlling TTY 走交互分支而非 serve】修=保输出、去控制终端：
        // ①setsid 剥离 controlling terminal（script 仍提供 pty 行缓冲）；
        // ②stdin 重定向 /dev/null（交互分支探测 stdin=tty 判 false）——两层叠加。
        // 判定：3090 出现 HTTP 401/200 应答+RAW 仍成串滚动=成功；仍挂起=TTY 检测更深
        //（TERM//proc fd），如实回报再查。
        String innerCmd = "echo $$ > /tmp/dsh-web.pid; echo $$ > /root/.dsh-launch/runtime.pid;"
                + " exec /usr/local/bin/dsh web"
                + " --patch /opt/dsh-app/ai.patch.yml"
                + " --host 127.0.0.1 --port " + ENGINE_PORT + " --no-open";
        // vc35 B批迁移：依赖安装守卫前缀（幂等零副作用设计）——
        // /opt/dsh-app/ay-mig-pnpm.sh 由 MigImporter 落位：无 /root/.dsh-launch/.mig-pending
        // 标志位时第一行 exit 0（零输出零等待，vc34 拉起链行为不变）；有标志位=迁移刚落位，
        // 先 pnpm install（成功清标志，失败保留下次拉起重试，绝不挡引擎 exec）。
        // pnpm 可执行性：rootfs 自带 node+corepack，pnpm 缺席时 sh 报 command not found
        // 落日志、标志位保留、引擎照常 exec——与「pnpm 失败不挡引擎」口径一致。
        // vc37（优先级第一链）：3091 管理页判活拉起——profile.d 钩子只跑登录 shell，
        // 引擎拉起链不经过它，3091 可能一直死（实测坐实）。
        // vc38（判活误判根修，规格⑤）：判活改 TCP connect 127.0.0.1:3091 端口判——
        // pgrep -f '[l]auncher\.py' 在 proot /proc 共享命名空间下撞宿主 3081 的
        // launcher.py 进程（李浩 3091 装死至今的真根因；宿主进程常驻→判活恒真→永不拉起）。
        // /dev/tcp 设备文件 connect 是 sh 内建零依赖；launcher.pid 记账照写（供 3091 自我描述）。
        // vc41（规格①主判据）：拉起 3091 时显式注入 AY_SELF_MODE=1——launcher.py
        // _detect_self_mode 主判据吃这个 env（次判据 panel_port==3091 兜底），
        // 面板 self 分支（ENGINE_DIR 三元/env_health 自家口径/instance_status 自家账）从此
        // 不靠猜。env 放在 launcher.py 前缀（python 进程继承）。
        // vc42 ①：python 路径不再写死猜——verifyPythonLauncher 校验过哪个在位用哪个
        //（/opt/python/bin/python3 → .12 实体 → /usr/local/bin/python3 三级）。
        String pyBin = "/opt/python/bin/python3";
        try { pyBin = GuestSetup.verifyPythonLauncher(rootfs); } catch (Exception pyMiss) {
            BootLogFeed.fail("② 管理页 python3 缺失（不静默）："
                    + (pyMiss.getMessage() == null ? "" : pyMiss.getMessage()));
        }
        innerCmd = "find /root/.dsh-launch -name \"*.lock\" -delete 2>/dev/null; "  // vc48：残留 .lock 清障（幂等零风险，与守卫同款位置）
                + "[ -x /opt/dsh-app/ay-mig-pnpm.sh ] && /opt/dsh-app/ay-mig-pnpm.sh; "
                + "if [ -f /root/workspace/aiyayi-launcher/launcher.py ]"
                + " && ! (exec 3<>/dev/tcp/127.0.0.1/3091) 2>/dev/null; then"
                + " (cd /root/workspace/aiyayi-launcher"
                + " && AY_SELF_MODE=1 nohup " + pyBin + " launcher.py >> launcher.out 2>&1 &); fi; "
                + innerCmd;
        String escaped = innerCmd.replace("'", "'\\''");
        argv.add("command -v script >/dev/null 2>&1"
                + " && setsid script -qfec '" + escaped + "' /dev/null </dev/null"
                + " || { echo $$ > /tmp/dsh-web.pid; echo $$ > /root/.dsh-launch/runtime.pid; " + innerCmd + "; }"
                + " # aiyayi-launcher/second-instance");

        ProcessBuilder pb = new ProcessBuilder(argv);
        pb.redirectErrorStream(true);
        pb.environment().clear();
        pb.environment().put("PATH", "/system/bin:/system/xbin");
        pb.environment().put("HOME", filesDir.getAbsolutePath());
        pb.environment().put("TMPDIR", tmp);
        pb.environment().put("PROOT_LOADER", nativeLib + "/libproot-loader.so");
        pb.environment().put("PROOT_TMP_DIR", tmp);
        pb.environment().put("PROOT_L2S_DIR", rootfsPath + "/root/.l2s");
        pb.environment().put("LD_LIBRARY_PATH", nativeLib);
        running = true;
        startedAt = System.currentTimeMillis();
        BootLogFeed.stage("② proot 拉起（五件套 argv）");
        proc = pb.start();
        BootLogFeed.ok("② proot 进程已起（pid=" + pidOf() + "）");
        startLogTailer(ctx); // v0.5.11：engine-boot.log 实时 tail（拉起链+历史行双保险）
        pid = pidOf();

        // ---- vc42 ①：3091 拉起分支 3s 存活确认（python 静默死案防线）----
        // proot 起来≠面板 python 起来：launcher.py 拉起分支的 nohup python 若路径错/
        // 崩溃，此前全程静默（nohup 吞 stderr）。这里等 3s 探 3091，没起来就把
        // launcher.out 尾部 RAW 喂 BootLogFeed（stderr 原文不再吞），如实报"面板未起"。
        {
            final Context fctx = ctx;
            Thread mon = new Thread(new Runnable() { @Override public void run() {
                try { Thread.sleep(3000); } catch (InterruptedException ie) { return; }
                boolean up = false;
                try {
                    java.net.Socket s = new java.net.Socket();
                    s.connect(new java.net.InetSocketAddress("127.0.0.1", 3091), 1500);
                    s.close();
                    up = true;
                } catch (Exception ignore) { }
                if (up) {
                    BootLogFeed.ok("②b 管理页 3091 已就绪（3s 存活确认过）");
                    return;
                }
                BootLogFeed.stage("②b 管理页 3091 未起（3s 存活确认失败）——launcher.out 尾部：");
                try {
                    File outF = new File(rootfsDir(fctx), "root/workspace/aiyayi-launcher/launcher.out");
                    if (outF.isFile()) {
                        java.io.RandomAccessFile raf = new java.io.RandomAccessFile(outF, "r");
                        long len = raf.length();
                        raf.seek(Math.max(0, len - 4000));
                        byte[] buf = new byte[4000];
                        int n = raf.read(buf);
                        raf.close();
                        String tail = new String(buf, 0, Math.max(0, n), "UTF-8");
                        for (String ln : tail.split("\n")) {
                            String t2 = ln.trim();
                            if (!t2.isEmpty()) BootLogFeed.raw(t2); // stderr 原文进 RAW（脱敏闸门统一管）
                        }
                    } else {
                        BootLogFeed.raw("launcher.out 不存在（python 可能都没跑起来；路径核验见 GuestSetup.verifyPythonLauncher）");
                    }
                } catch (Throwable t) {
                    BootLogFeed.raw("launcher.out 读取失败: " + t.getClass().getSimpleName());
                }
            } }, "mig-3091-alive");
            mon.setDaemon(true);
            mon.start();
        }

        // ---- token 轮询（180s）+ 端口探测（90s），口径照 DshProcess.kt:512/:417 ----
        StringBuilder logTail = new StringBuilder();
        try {
            BufferedReader r = new BufferedReader(new InputStreamReader(proc.getInputStream()));
            Pattern anyUrl = Pattern.compile("dsh web: (http://\\S+\\?token=[A-Za-z0-9_-]+)");
            long deadline = System.currentTimeMillis() + TOKEN_TIMEOUT_MS;
            String line;
            while (running && System.currentTimeMillis() < deadline) {
                line = r.readLine();
                if (line == null) {
                    // vc46 追加（引擎 15-20s 自杀案取证必做）：退出码+存活时长+RAW 尾巴
                    // 全进 EngineLog/BootLogFeed——没有退出码=没有死因，两连复现不能白死。
                    int exitCode = -999;
                    String exitNote;
                    try { proc.waitFor(); exitCode = proc.exitValue(); } catch (Throwable ignore) {}
                    long aliveMs = System.currentTimeMillis() - startedAt;
                    exitNote = "引擎进程退出：exitCode=" + exitCode
                            + " 存活=" + (aliveMs / 1000) + "s"
                            + " （15-20s 稳定窗嫌疑=环境内自杀/被杀，取证见 engine RAW 尾）";
                    EngineLog.append(ctx, exitNote);
                    BootLogFeed.fail(exitNote);
                    if (logTail.length() > 0) {
                        // stdout 尾 8KB 已在 logTail——RAW 复述最后一段供对表
                        BootLogFeed.raw("---- 引擎 stdout 尾 ----\n" + logTail.toString());
                    }
                    if (exitCode == 0 && aliveMs < 5_000) {
                        throw new Exception("proot 立即退出（exit 0，五秒内）——检查 proot 五件套/argv");
                    }
                    throw new Exception("引擎进程提前退出（stdout 关闭；" + exitNote + "）");
                }
                if (logTail.length() > 24_000) logTail.delete(0, logTail.length() - 8_000);
                logTail.append(line).append('\n');
                // v0.5.11：引擎 stdout 实时进日志流（RAW 级，node 内部输出如实可见——
                // 真日志比心跳更有诊断价值；脱敏闸门在 BootLogFeed.log 内统一管）
                BootLogFeed.raw(line);
                // v0.6.0-alpha/vc34【matcher 双 find 修】：旧写法 `if(!m.find()) m=anyUrl...; if(m.find())`
                // 连续两次 find()——TOKEN_URL 命中后匹配区已推进，第二次 find() 必 false →
                // 捕获块永远进不去 → token 恒 null → 循环卡 readLine 无限挂起（vc31/vc32
                // "卡 RAW"的 APP 侧根因 A 形；java-test/DoubleFindTest 坐实 find#1=true
                // find#2=false）。修=命中判据落 boolean 局部变量，fallback 换新 matcher 重 find。
                Matcher m = TOKEN_URL.matcher(line);
                boolean hit = m.find();
                if (!hit) { m = anyUrl.matcher(line); hit = m.find(); }
                if (hit) {
                    baseUrl = m.group(1);
                    token = m.group(2);
                    // v0.5.7 合规：源头只报长度+4 位前缀，明文不进日志流（脱敏闸门兜底）
                    BootLogFeed.ok("③ token 捕获完成（耗时 "
                            + (System.currentTimeMillis() - startedAt) / 1000 + "s，长度 "
                            + token.length() + "，前缀 " + token.substring(0, Math.min(4, token.length()))
                            + "***）");
                    // v0.6.0-alpha/vc33【pty 排水根修】：本循环的使命到 token 为止，但读端
                    // 绝不能停——script 的 pty slave 缓冲 ~4KB，master 侧无人排水时 node 的
                    // 下一次 stdout 写永久阻塞（write syscall 冻死 event loop：TCP listen
                    // 不 accept / CPU=0 / 日志静默）。移交永续排水线程接管 r（同一 BufferedReader，
                    // 绝不 close），本线程继续端口探测/收尾。
                    handOffDrain(ctx, r);
                    break;
                }
            }
            if (running && token == null) {
                BootLogFeed.fail("③ token 捕获超时（180s 预算用尽）");
                throw new Exception("180s 内未捕获 token URL（超时）");
            }
            // 端口探测 90s（250ms 间隔）；v0.5.11 探测可见化：每 10s 一行探测日志
            //（node 内部黑箱期——pnpm 插件核对/冷探活 npmmirror——实测 5s~150s+ 方差全在此，
            // 探测本身可见化治"看不见内部"）
            long pDeadline = System.currentTimeMillis() + PORT_PROBE_MS;
            boolean up = false;
            long lastProbeLog = System.currentTimeMillis();
            int attempts = 0;
            while (running && System.currentTimeMillis() < pDeadline) {
                java.net.Socket s = new java.net.Socket();
                try {
                    s.connect(new java.net.InetSocketAddress("127.0.0.1", ENGINE_PORT), 1200);
                    up = true;
                    break;
                } catch (Exception ignore) {
                } finally {
                    try { s.close(); } catch (Exception ignore) {}
                }
                attempts++;
                long now = System.currentTimeMillis();
                if (now - lastProbeLog >= 10_000) {
                    BootLogFeed.log("INFO", "端口未应答 (attempt " + attempts
                            + ", " + ((now - pDeadline + PORT_PROBE_MS) / 1000)
                            + "s)——node 内部启动中（插件核对/冷探活，可达 150s）");
                    lastProbeLog = now;
                }
                Thread.sleep(250);
            }
            if (running && !up) {
                BootLogFeed.fail("④ 端口 3090 连通失败（90s 预算，attempts=" + attempts + "）");
                throw new Exception("token 已出但 90s 内端口 3090 未连通");
            }
            BootLogFeed.ok("④ 端口 3090 连通（引擎应答正常，attempts=" + attempts + "）");
            EngineLog.append(ctx, "engine started pid=" + pid + " port=" + ENGINE_PORT
                    + " took=" + (System.currentTimeMillis() - startedAt) + "ms");
            BootLogFeed.ok("⑤ 引擎就绪（总耗时 "
                    + (System.currentTimeMillis() - startedAt) / 1000 + "s，pid=" + pid + "）");
            // v0.5.11：stdout 已实时进流（RAW），成功路径不再重复 feed 尾部 20 行
            stopLogTailer();
            persistToken(ctx); // v0.5.5：token 落盘（进程死后孤儿接管用）
            // 转写给面板：instance.pid（面板状态/进入 DSH）+ instance.log（instance_url 日志解析）
            writeInstanceBookkeeping(ctx, logTail.toString());
            startHangObserver(ctx); // vc47 ②③：挂起梯度采样+消失侦测（黑匣子四形态之二三）
            return token;
        } catch (Exception e) {
            stopLogTailer();
            BootLogFeed.fail("拉起失败：" + e.getMessage());
            BootLogFeed.feedFromEngineLog(ctx);
            EngineLog.append(ctx, "engine start FAILED: " + e.getMessage() + "\n---- log tail ----\n" + logTail);
            stopQuietly();
            throw e;
        }
    }

    /** 转写 instance.pid / instance.log 进 launcher 目录（guest 视角 /root/workspace/aiyayi-launcher/，
     *  宿主视角 rootfs/root/workspace/... —— 同一份文件）。pid 用 guest 写的 /tmp/dsh-web.pid
     *  （proot 无 pid namespace，编号空间与宿主一致，launcher 的 /proc 查找与 kill 都有效）。
     *  值纪律：登记 cmd 是闸门判据用描述串，含标记串与端口、不含 boot-cache 字样、不含 token。 */
    private static void writeInstanceBookkeeping(Context ctx, String logTail) {
        try {
            File rootfs = rootfsDir(ctx);
            File dir = new File(rootfs, "root/workspace/aiyayi-launcher");
            dir.mkdirs();
            long webPid = readPidFile(new File(rootfs, "tmp/dsh-web.pid"));
            JSONObject rec = new JSONObject();
            rec.put("pid", webPid > 0 ? webPid : pid);
            rec.put("port", ENGINE_PORT);
            rec.put("started_at", new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss",
                    java.util.Locale.US).format(new java.util.Date(startedAt)));
            rec.put("cmd", "/usr/local/bin/dsh web --port " + ENGINE_PORT
                    + " --patch /opt/dsh-app/ai.patch.yml # aiyayi-launcher/second-instance");
            GuestSetup.writeFile(new File(dir, "instance.pid"), rec.toString() + "\n", false);
            new File(dir, "logs").mkdirs();
            GuestSetup.writeFile(new File(dir, "logs/instance.log"),
                    EngineLog.scrub(logTail), false);
        } catch (Exception ignore) {}
    }

    /** 优雅停机（manifest.launch.stop 语义）：SIGTERM→pidfile pid，兜底 SIGQUIT→proot。
     *  v0.6.0-alpha/vc33：排水线程同场收尾（running=false 先行→readLine 会被 interrupt 兜底）。 */
    // ==================== vc47 ②③：挂起梯度采样 + 进程消失侦测 ====================
    // 背景：引擎偶发失联家族四形态（①干净退出=退出码通道已备 ②挂起=HTTP 零应答
    // 但 LISTEN 在 ③延迟全灭 ④??）。⑤就绪 30s 后每 10s 一轮梯度采样（全采纪律：
    // 一把 shell 完成多值并采，不分步——今晚现场流失教训制度化），挂起发生时梯度自动在案。
    private static volatile Thread hangObs;

    private static void startHangObserver(final Context ctx) {
        if (hangObs != null && hangObs.isAlive()) return;
        BootLogFeed.log("INFO", "[obs] 观察线程启动（30s 后每 10s 梯度采样；①②③黑匣子在岗）");
        hangObs = new Thread(new Runnable() { @Override public void run() {
            try { Thread.sleep(30_000); } catch (InterruptedException ie) { return; }
            boolean lastAlive = true;
            while (running) {
                long obsAt = System.currentTimeMillis();
                boolean alive = false;
                String how = "http";
                try {
                    // vc49 ②：挂起侦测探活改 HTTP——TCP connect 在挂起态仍成功（内核 backlog
                    // 代答）=alive 误判根因；真实 HTTP 请求收 401/任何应答=活，超时/拒连=死。
                    java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                            new java.net.URL("http://127.0.0.1:" + ENGINE_PORT + "/").openConnection();
                    c.setConnectTimeout(1500);
                    c.setReadTimeout(1500);
                    int code = c.getResponseCode();   // 401/200/任何 HTTP 应答都算活
                    c.disconnect();
                    alive = (code > 0);
                } catch (Exception tcpOrTimeout) {
                    alive = false;
                }
                if (lastAlive && !alive) {
                    // ③进程消失侦测：上轮活→本轮死（时差+EOF 归因线索）
                    EngineLog.append(ctx, "[obs] 引擎消失事件：observeAt=" + obsAt
                            + " 距上轮存活<" + 10_000 + "ms（③延迟全灭形态候选）");
                    BootLogFeed.fail("[obs] 引擎消失（观察线程 " + obsAt + "）——梯度采样见上一轮");
                }
                lastAlive = alive;
                if (alive) {
                    String snap = grabGradientSnapshot();
                    if (snap != null) {
                        EngineLog.append(ctx, "[obs] " + snap);
                        BootLogFeed.log("INFO", "[obs] " + snap); // vc48：梯度行进 jsonl（数据采到流错地方的修正）
                    }
                }
                try { Thread.sleep(10_000); } catch (InterruptedException ie) { return; }
            }
        } }, "engine-hang-observer");
        hangObs.setDaemon(true);
        hangObs.start();
    }

    /** vc47 ②：梯度采样一把 shell（全采纪律）：wchan 摘要+Recv-Q+STAT 摘要。 */
    private static String grabGradientSnapshot() {
        try {
            StringBuilder sb = new StringBuilder("梯度采样 ");
            // ① 各线程 wchan 计数去重（/proc/<pid>/task/*/wchan）
            File td = new File("/proc/" + pid + "/task");
            File[] th = td.listFiles();
            if (th != null) {
                java.util.Map<String, Integer> wc = new java.util.LinkedHashMap<>();
                for (File t : th) {
                    try {
                        byte[] b = java.nio.file.Files.readAllBytes(new File(t, "wchan").toPath());
                        String w = new String(b, "UTF-8").trim();
                        if (w.isEmpty()) w = "0";
                        Integer cur = wc.get(w);
                        wc.put(w, cur == null ? 1 : cur + 1);
                    } catch (Throwable ignore) { }
                }
                sb.append("wchan{");
                boolean first = true;
                for (java.util.Map.Entry<String, Integer> e : wc.entrySet()) {
                    if (!first) sb.append(',');
                    sb.append(e.getKey()).append(':').append(e.getValue());
                    first = false;
                }
                sb.append("} ");
            }
            // ② TCP 3090 Recv-Q（/proc/net/tcp 解析 :0C12）
            try {
                for (String line : java.nio.file.Files.readAllLines(new File("/proc/net/tcp").toPath())) {
                    String[] f = line.trim().split("\\s+");
                    if (f.length > 4 && f[1].endsWith(":0C12")) {
                        sb.append("RecvQ=").append(f[2]).append(' ');
                        break;
                    }
                }
            } catch (Throwable ignore) { }
            // ③ 进程链 STAT 一行
            try {
                byte[] b = java.nio.file.Files.readAllBytes(
                        new File("/proc/" + pid + "/stat").toPath());
                String st = new String(b, "UTF-8");
                int p1 = st.lastIndexOf(')');
                if (p1 > 0 && st.length() > p1 + 2) sb.append("STAT=").append(st.charAt(p1 + 2));
            } catch (Throwable ignore) { }
            return sb.toString();
        } catch (Throwable t) {
            return null;
        }
    }

    public static synchronized void stop(Context ctx) {
        running = false;
        if (hangObs != null) hangObs.interrupt(); // vc47：观察线程随 stop 收尾
        stopDrain(); // vc33：读端显式收尾（与引擎进程同生命周期）
        // 1) pidfile pid（dsh web 本体，SIGTERM=引擎优雅退出）
        long p = readPidFile(new File(rootfsDir(ctx), "tmp/dsh-web.pid"));
        new File(rootfsDir(ctx), "root/.dsh-launch/runtime.pid").delete(); // vc38：自家 pidfile 同步清账（3091 活性判据不读死账）
        if (p > 0) { try { android.system.Os.kill((int) p, android.system.OsConstants.SIGTERM); } catch (Exception ignore) {} }
        // 2) proot 本体 SIGQUIT（proot 忽略 SIGTERM，manifest.launch.stop.fallback 口径）
        if (proc != null) {
            try { android.system.Os.kill((int) pidValue(), android.system.OsConstants.SIGQUIT); } catch (Exception ignore) {}
            try { proc.destroy(); } catch (Exception ignore) {}
        }
        token = null; baseUrl = null;
        try { prefs(ctx).edit().remove(K_TOKEN).remove(K_PID).apply(); } catch (Exception ignore) {} // v0.5.5 同步清盘
        writeRuntimeUrlFile(ctx); // vc37：停机 tombstone（面板「进入 DSH」引导「先拉起环境」）
        EngineLog.append(ctx, "engine stopped");
    }

    private static long pidValue() {
        try {
            java.lang.reflect.Field f = proc.getClass().getDeclaredField("pid");
            f.setAccessible(true);
            return f.getLong(proc);
        } catch (Exception e) {
            return pid;
        }
    }

    private static long readPidFile(File f) {
        try {
            String s = new String(java.nio.file.Files.readAllBytes(f.toPath()), "UTF-8").trim();
            return Long.parseLong(s.split("\\s+")[0]);
        } catch (Exception e) { return -1; }
    }

    private static long pidOf() {
        // proot 是 argv[0]：Process.pid 无公开 API（API 26 无 Process.pid()），
        // 反射拿；拿不到靠 stop 链的 pidfile 兜底。
        return pidValue();
    }


    // ==================== v0.5.11：engine-boot.log 实时 tail ====================
    // 【李浩问"node 内部的日志能拉出来么"——能】①stdout 逐行喂（v0.5.11 已做，redirectErrorStream
    // 合流含 stderr）；②本 tailer 对 EngineLog 落盘文件实时 tail（拉起链+历史行双保险），
    // 文件轮转/暂缺重试（1s 间隔），偏移超文件长自动回末尾。RAW 级进流过 scrub 闸门，
    // 终端区淡灰显示与绿字事件行视觉区分。

    private static volatile Thread logTailer;

    private static void startLogTailer(final Context ctx) {
        if (logTailer != null && logTailer.isAlive()) return;
        logTailer = new Thread(new Runnable() {
            @Override public void run() {
                long offset = -1; // -1=首次定位到文件末尾（不回灌历史）
                java.io.File f = new File(ctx.getFilesDir(), "engine-boot.log");
                int miss = 0;
                while (running && miss < 10) {
                    try {
                        if (!f.isFile()) { miss++; Thread.sleep(1000); continue; }
                        long len = f.length();
                        if (offset < 0 || offset > len) offset = len; // 首挂/轮转回末尾
                        if (len > offset) {
                            java.io.RandomAccessFile raf = new java.io.RandomAccessFile(f, "r");
                            raf.seek(offset);
                            byte[] buf = new byte[(int) (len - offset)];
                            raf.readFully(buf);
                            raf.close();
                            offset = len;
                            for (String ln : new String(buf, "UTF-8").split("\n")) {
                                if (!ln.trim().isEmpty()) BootLogFeed.raw(ln);
                            }
                        }
                        miss = 0;
                    } catch (InterruptedException e) { return; }
                    catch (Exception e) { miss++; }
                    try { Thread.sleep(500); } catch (InterruptedException e) { return; }
                }
            }
        }, "aiyayi-boot-tailer");
        logTailer.setDaemon(true);
        logTailer.start();
    }

    private static void stopLogTailer() {
        Thread t = logTailer;
        logTailer = null;
        if (t != null) t.interrupt();
    }

    // ==================== v0.6.0-alpha/vc33：永续排水线程（pty 读端根修） ====================
    // 【定罪】v0.5.11 起 token 捕获循环 break（原 :306）后 proc.getInputStream() 无人读：
    // script 的 pty slave 缓冲 ~4KB 写满后 node 的下一次 stdout 写永久阻塞在 write syscall
    // → event loop 冻死（TCP listen 不 accept / CPU=0 / 日志静默）。vc32 卡死=此根因
    // （脱敏平反：SCRUB_ENABLED 旁路与卡死无关，假设检验已结案）。
    // 【修法】读端与引擎进程同生命周期：token 捕获成功后把 BufferedReader 移交本线程继续读，
    // 逐行 BootLogFeed.raw（内存流自带 500 行上限；boot-log.jsonl 持续落盘；UI 终端区/
    // 面板 /api/boot_log 想看再拉——读端与 UI 展示解耦，无背压依赖）。退出条件：stdout
    // 关闭（proot 链退出）或 stop()/stopQuietly() 显式收尾。绝不 close 读端（close 即断流）。
    private static volatile Thread drainThread;

    /** token 捕获后移交读端（在 start() 的 token 循环线程上调用，r 由本线程独占移交）。 */
    private static void handOffDrain(final Context ctx, final BufferedReader r) {
        if (drainThread != null && drainThread.isAlive()) return; // 理论不达：start() 串行
        final Thread t = new Thread(new Runnable() {
            @Override public void run() {
                BootLogFeed.log("INFO", "[drain] 永续排水接管 stdout（读端与引擎同生命周期）");
                try {
                    String line;
                    while (running && (line = r.readLine()) != null) {
                        BootLogFeed.raw(line);
                    }
                } catch (Throwable t2) {
                    if (running) BootLogFeed.log("INFO", "[drain] 排水读异常收尾: "
                            + t2.getClass().getSimpleName());
                }
                if (running) {
                    // stdout 关闭=proot 链已退出（非 stop 主动收尾）：状态落地防"假运行"
                    BootLogFeed.log("INFO", "[drain] 引擎 stdout 已关闭（进程退出），排水线程收尾");
                    EngineLog.append(ctx, "engine stdout closed (drain end)");
                    running = false;
                }
            }
        }, "aiyayi-engine-drain");
        t.setDaemon(true);
        drainThread = t;
        t.start();
    }

    /** 显式收尾：清引用+best-effort interrupt（真退出靠进程死→管道 EOF，interrupt 只是兜底）。 */
    private static void stopDrain() {
        Thread t = drainThread;
        drainThread = null;
        if (t != null) t.interrupt();
    }

    private static void stopQuietly() {
        running = false;
        stopDrain(); // vc33：读端显式收尾（与引擎进程同生命周期）
        if (proc != null) {
            try { android.system.Os.kill((int) pidValue(), android.system.OsConstants.SIGQUIT); } catch (Exception ignore) {}
            try { proc.destroy(); } catch (Exception ignore) {}
        }
        proc = null; pid = -1; token = null; baseUrl = null;
    }

    public static File rootfsDir(Context ctx) {
        return new File(ctx.getFilesDir(), RuntimeExtractor.RUNTIME_DIR + "/" + RuntimeExtractor.ROOTFS_DIR);
    }

    private static void bind(List<String> argv, String spec) {
        argv.add("-b");
        argv.add(spec);
    }

    private static void tmpDir(String path) {
        File d = new File(path);
        d.mkdirs();
        try { d.setExecutable(true, false); d.setWritable(true, false); } catch (Exception ignore) {}
    }
}
