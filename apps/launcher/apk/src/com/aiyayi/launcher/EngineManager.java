package com.aiyayi.launcher;

import android.content.Context;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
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
        String innerCmd = "echo $$ > /tmp/dsh-web.pid; exec /usr/local/bin/dsh web"
                + " --patch /opt/dsh-app/ai.patch.yml"
                + " --host 127.0.0.1 --port " + ENGINE_PORT + " --no-open";
        String escaped = innerCmd.replace("'", "'\\''");
        argv.add("command -v script >/dev/null 2>&1"
                + " && setsid script -qfec '" + escaped + "' /dev/null </dev/null"
                + " || { echo $$ > /tmp/dsh-web.pid; " + innerCmd + "; }"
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
                    if (proc.waitFor() == 0 && System.currentTimeMillis() - startedAt < 5_000) {
                        throw new Exception("proot 立即退出（exit 0，五秒内）——检查 proot 五件套/argv");
                    }
                    throw new Exception("引擎进程提前退出（stdout 关闭）");
                }
                if (logTail.length() > 24_000) logTail.delete(0, logTail.length() - 8_000);
                logTail.append(line).append('\n');
                // v0.5.11：引擎 stdout 实时进日志流（RAW 级，node 内部输出如实可见——
                // 真日志比心跳更有诊断价值；脱敏闸门在 BootLogFeed.log 内统一管）
                BootLogFeed.raw(line);
                Matcher m = TOKEN_URL.matcher(line);
                if (!m.find()) m = anyUrl.matcher(line);
                if (m.find()) {
                    baseUrl = m.group(1);
                    token = m.group(2);
                    // v0.5.7 合规：源头只报长度+4 位前缀，明文不进日志流（脱敏闸门兜底）
                    BootLogFeed.ok("③ token 捕获完成（耗时 "
                            + (System.currentTimeMillis() - startedAt) / 1000 + "s，长度 "
                            + token.length() + "，前缀 " + token.substring(0, Math.min(4, token.length()))
                            + "***）");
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

    /** 优雅停机（manifest.launch.stop 语义）：SIGTERM→pidfile pid，兜底 SIGQUIT→proot。 */
    public static synchronized void stop(Context ctx) {
        running = false;
        // 1) pidfile pid（dsh web 本体，SIGTERM=引擎优雅退出）
        long p = readPidFile(new File(rootfsDir(ctx), "tmp/dsh-web.pid"));
        if (p > 0) { try { android.system.Os.kill((int) p, android.system.OsConstants.SIGTERM); } catch (Exception ignore) {} }
        // 2) proot 本体 SIGQUIT（proot 忽略 SIGTERM，manifest.launch.stop.fallback 口径）
        if (proc != null) {
            try { android.system.Os.kill((int) pidValue(), android.system.OsConstants.SIGQUIT); } catch (Exception ignore) {}
            try { proc.destroy(); } catch (Exception ignore) {}
        }
        token = null; baseUrl = null;
        try { prefs(ctx).edit().remove(K_TOKEN).remove(K_PID).apply(); } catch (Exception ignore) {} // v0.5.5 同步清盘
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

    private static void stopQuietly() {
        running = false;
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
