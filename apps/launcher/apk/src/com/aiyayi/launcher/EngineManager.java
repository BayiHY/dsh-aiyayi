package com.aiyayi.launcher;

import android.content.Context;
import android.content.Intent;
import android.os.Build;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.io.InputStreamReader;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import com.aiyayi.launcher.PanelWatchdog;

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

    public static final int ENGINE_PORT = 3090;   // selftest 变体：错开生产 3090
    static final long TOKEN_TIMEOUT_MS = 180_000;
    static final long PORT_PROBE_MS = 90_000;
    // vc128(ANR锁病修复)：start() 持锁读 stdout 的单行预算与轮询步长——单行最多阻塞 1s，
    // 让 Class 锁每秒空一拍给 token()/isRunning() 免锁读方（新口径主线程已免锁，此为
    // 兜底：start() 持锁期间 tryOrphanTakeover/refreshAnnounce 等锁内调用方不再被无限憋死）。
    static final long STDOUT_READ_BUDGET_MS = 1_000;
    static final long STDOUT_READ_POLL_MS = 100;

    /** tokenLine 正则（manifest.launch.tokenLine.regex 原文）。 */
    static final Pattern TOKEN_URL =
            Pattern.compile("^dsh web: (http://127\\.0\\.0\\.1:[0-9]+/)\\?token=([A-Za-z0-9_-]+)");

    private static Process proc;
    private static String token, baseUrl;
    private static volatile boolean running = false;
    private static volatile long pid = -1;
    private static volatile long startedAt = 0;
    // vc128(ANR锁病修复)：token 原子快照——写侧在持锁路径收尾处 publishTokenSnapshot() 单写者发布，
    // 读方（主线程 probeAuthStale 等）只读快照不进 Class 锁，消除「主线程 token() 等锁 ×
    // start() 持锁 readLine 读 stdout（单行可阻塞数十秒）」死锁对（2026-12-19 ANR trace 实锤，
    // 生产壳 0.6.91 白天同病 ANR×4）。
    private static volatile String tokenSnap = null;

    /** token/快照单点发布：写侧（start 孤儿接管/捕获成功/stop/stopQuietly，全部持锁）收口处调用；
     *  只在持锁上下文调，读侧 tokenSnapshotFresh() 靠 synchronized(this) 与写侧成对。 */
    private static void publishTokenSnapshot() {
        tokenSnap = token;
    }

    /** 主线程免锁 token 读：返回已发布快照。token 尚未捕获或已清= null（读方按"引擎未就绪"处理，
     *  与旧 token() 锁内读到的 null 语义一致，只是可见性放宽到毫秒级）。 */
    public static String tokenSnap() {
        return tokenSnap;
    }

    /** vc128(ANR锁病修复)：stdout 单行读取预算。start() 持 Class 锁读 stdout 的死锁根因是
     *  BufferedReader.readLine() 无界阻塞（引擎 10-20s 冷启窗内一行可憋数十秒，期间
     *  主线程 token()/isRunning() 全部白等 → Input dispatching 5000ms ANR）。改为
     *  「阻塞最多 1s → 无字节则整轮让出（sleep 期间锁仍在本线程持有，但每秒空一拍回循环头重判 running/deadline/中断，绝无无限持锁）→ 轮询累计预算」：start() 总预算语义不变
     *  （TOKEN_TIMEOUT_MS=180s + PORT_PROBE_MS=90s），只是不再单行无限持锁；
     *  本线程靠检查中断位与 running 旗标退出）。行内容缓冲在 s_outLineBuf（start() 单写者
     *  线程独占），跨调用累积——半行永不冒充完整行返回（token URL 行被劈两半会导致正则
     *  双双不中=捕获静默失败），只在收到 '\n' 或 EOF 时整行交出。EOF 双判：read 到 -1，
     *  或读干涸且引擎进程已退出（静默 EOF 兜底——BufferedReader.ready() 探不到 EOF）。
     *  返回约定：null=EOF（进程退出/管道关闭，与旧 readLine 的 null 语义严格一致）
     *  或本线程被中断（让调用方走收尾，绝不停留）；""=本轮无完整行（预算用尽，半行仍缓冲）
     *  或空行——调用方 continue 进下一轮，绝不落入 EOF 处理分支。
     *  行尾 \r 剥离（script pty 行缓冲 \r\n，旧 readLine 同样剥）。 */
    private static String readLineWithBudget(BufferedReader r) throws java.io.IOException {
        long waited = 0;
        while (true) {
            if (Thread.currentThread().isInterrupted()) return null;
            if (!r.ready()) {
                // 静默 EOF 兜底：无字节可读且引擎进程已退出 → 读端不会再有新字节，
                // 交残尾（半行）或 null；进程活着才允许继续等（冷启静默窗走这里）。
                Process p = s_outProc;
                boolean dead = (p == null) || !p.isAlive();
                if (dead && !r.ready()) {
                    String pending = s_outLineBuf.toString();
                    s_outLineBuf.setLength(0);
                    if (s_outLineBuf.capacity() > 64 * 1024) s_outLineBuf.trimToSize(); // vc128：超长残尾后回收峰值容量（static 缓冲防常驻）
                    return pending.length() > 0 ? trimCr(new StringBuilder(pending)) : null;
                }
            }
            if (r.ready()) {
                int c = r.read();
                if (c == -1) {                     // 真 EOF（ready 却读尽）：交残尾
                    String pending = s_outLineBuf.toString();
                    s_outLineBuf.setLength(0);
                    if (s_outLineBuf.capacity() > 64 * 1024) s_outLineBuf.trimToSize(); // vc128：超长残尾后回收峰值容量
                    return pending.length() > 0 ? trimCr(new StringBuilder(pending)) : null;
                }
                if (c == '\n') {                   // 完整行交出（含空行=""）
                    String out = trimCr(s_outLineBuf);
                    s_outLineBuf.setLength(0);
                    if (s_outLineBuf.capacity() > 64 * 1024) s_outLineBuf.trimToSize(); // vc128：超长行后回收峰值容量
                    return out;
                }
                s_outLineBuf.append((char) c);     // 行内不设预算：有界（script pty 4KB 行缓冲）
                continue;
            }
            if (waited >= STDOUT_READ_BUDGET_MS) return ""; // 本轮无完整行：半行仍缓冲，绝不冒充 EOF
            try {
                Thread.sleep(STDOUT_READ_POLL_MS);
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
                return null;
            }
            waited += STDOUT_READ_POLL_MS;
        }
    }

    /** 跨调用行缓冲（start() 的 token 循环线程单写者独占；捕获成功/收尾后不再使用）。 */
    private static final StringBuilder s_outLineBuf = new StringBuilder(256);
    /** start() 内与 proc 同步赋值，供静默 EOF 兜底判进程死活；stop/stopQuietly 后 proc 清引用时本字段随 EOF 语义自然成立。 */
    private static volatile Process s_outProc;

    /** 行尾 \r 剥离（对齐旧 BufferedReader.readLine 行为）。 */
    private static String trimCr(StringBuilder sb) {
        if (sb.length() > 0 && sb.charAt(sb.length() - 1) == '\r') sb.setLength(sb.length() - 1);
        return sb.toString();
    }

    // ==================== v0.5.6 案3：proot 僵尸清尸 ====================
    // 【实锤】每次 install 杀环境积 1 个孤儿 libproot（--kill-on-exit 没收口：install 时
    // proot 被 SIGKILL 而非退出链，kill-on-exit 只管自己 fork 的子进程、收不到刀）。
    // 清尸两层：①拉起前扫自家 uid（u0_a387 组）的 libproot 孤儿并 SIGKILL——uid 判别
    // 写死在代码（自家=android.system.Os.myUid() 实时取，绝不硬编码别的应用 uid，
    // DSH-Go 的 u0_a431 组/其他任何组一律不碰）；②--kill-on-exit 链路核查结论见注释。


    /** r7 裁决②：守卫状态一行可见——.mig-guard-status.json / .mig-pending 三态露日志。 */
    private static void guardStatusLine(File rootfs) {
        File home = new File(rootfs, "root/.dsh-launch");
        File guard = new File(home, ".mig-guard-status.json");
        File flag = new File(home, ".mig-pending");
        String state;
        if (guard.isFile()) state = "守卫已执行（.mig-guard-status.json 在）";
        else if (flag.isFile()) state = "依赖安装守卫待执行（.mig-pending 在，引擎拉起先 pnpm install）";
        else state = "无迁移守卫记录（全新 rootfs 或未走迁移）";
        BootLogFeed.raw("[guard] 依赖安装守卫：" + state);
    }

    /**
     * r8 裁决①③：引擎在位预检——/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js 必须存在。
     * r7 的 rootfs.old 拷回路**判死**（22:51 后实测位置不明、adb 读不到、不再赌）——改走
     * **守卫正装**：缺 bin.js 时自动落 .mig-pending 标志 + 落 /opt/dsh-app/ay-mig-pnpm.sh
     * （MigImporter.writeFlagAndHook 现成函数，脚本内容由代码生成非 assets 拷贝），本次拉起
     * innerCmd 前缀守卫自然触发 pnpm install（面板工程原有正规依赖安装链；pnpm 装完标志自清，
     * 下次拉起直过）。
     * r8 裁决②硬闸：守卫正装也不可用时 throw 中断拉起——缺依赖就不白拉，日志停在 FAIL 行，
     * 省一次"引擎提前退出"的迷惑。
     * @throws Exception 守卫正装不可用（中断拉起链）
     */
    private static void checkEngineBin(Context ctx, File rootfs, File filesDir) throws Exception {
        File binJs = new File(rootfs, "opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js");
        if (binJs.isFile()) { BootLogFeed.ok("[precheck] 引擎在位（bin.js ✓）"); return; }
        // 案5②（引擎解耦）：引擎缺失从「fail+中止风险」改口径为「全新安装前置」——
        // 清引擎 base（案5①）这是常态而非事故。落守卫标志后照常放行拉起
        // （innerCmd 前缀自动 pnpm install；bin.js 在位后守卫脚本自动跳过引擎段）。
        BootLogFeed.log("INFO", "[precheck] 引擎未安装（/opt/dsh 无 bin.js）——按案5②口径走"
                + "全新安装链（.mig-pending → 拉起时 pnpm install 现场装）；面板不受影响");
        // r9 裁决②：守卫报过 ok 后仍缺 bin.js 的取证线索——pnpm 实际把包装哪了
        File root = rootfs;
        File[] nmHits = findDirs(new File(root, "opt/dsh"), "node_modules", 4);
        StringBuilder hint = new StringBuilder("[precheck] node_modules/dsh 线索：");
        int n = 0;
        if (nmHits != null) for (File d : nmHits) {
            if (new File(d, "package.json").isFile() || d.getName().equals("dsh")) {
                hint.append(d.getAbsolutePath().replace(root.getAbsolutePath(), "")).append(' ');
                if (++n >= 3) break;
            }
        }
        if (n == 0) hint.append("（rootfs 内 /opt/dsh 下 4 层内无 dsh 目录——包装别处了或没装）");
        BootLogFeed.raw(hint.toString());
        try {
            // r8 裁决①：复用迁移守卫正装链（写 .mig-pending + ay-mig-pnpm.sh 到 rootfs）
            MigImporter.writeFlagAndHook(rootfs.getParentFile() == null ? filesDir : filesDir);
            BootLogFeed.ok("[precheck] 守卫正装已就位：.mig-pending + ay-mig-pnpm.sh 落位，"
                    + "本次拉起 innerCmd 前缀将自动 pnpm install（三级获取链，装完标志自清）");
        } catch (Throwable t) {
            // r8 裁决②硬闸：正装不可用=中断拉起，别白拉
            BootLogFeed.fail("[precheck] 守卫正装不可用（" + t.getClass().getSimpleName() + ":"
                    + t.getMessage() + "）——拉起中止，请人工核查 rootfs/opt/dsh-app 可写性后重试");
            throw new Exception("engine bin missing and guard install failed: " + t.getMessage());
        }
    }


    /** r9：maxDepth 限定找子目录（守卫假绿灯取证线索用）。 */
    private static File[] findDirs(File base, String name, int maxDepth) {
        java.util.List<File> out = new ArrayList<>();
        scanDirs(base, name, maxDepth, out);
        return out.toArray(new File[0]);
    }
    private static void scanDirs(File d, String name, int depth, java.util.List<File> out) {
        if (d == null || depth < 0 || out.size() > 16) return;
        File[] kids = d.listFiles();
        if (kids == null) return;
        for (File k : kids) {
            if (!k.isDirectory()) continue;
            if (k.getName().equals(name)) { out.add(k); continue; }
            scanDirs(k, name, depth - 1, out);
        }
    }
    private static void copyDir(File src, File dst) throws Exception {
        if (src.isDirectory()) {
            if (!dst.exists() && !dst.mkdirs()) throw new Exception("mkdirs fail " + dst);
            File[] kids = src.listFiles();
            if (kids != null) for (File k : kids) copyDir(k, new File(dst, k.getName()));
        } else {
            java.nio.file.Files.copy(src.toPath(), dst.toPath(),
                    java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private static int countFiles(File d) {
        int n = 0;
        File[] kids = d.listFiles();
        if (kids != null) for (File k : kids) n += k.isDirectory() ? countFiles(k) : 1;
        return n;
    }
    /** 拉起前清自家 uid 的孤儿 proot（经 ps 扫描，kill 只对自家 uid 的 libproot）。 */
    private static void reapOrphanProots(Context ctx) {
        reapOrphanProots(ctx, false);
    }

    /**
     * vc81 ③a：带暂停窗旁路位的清扫。bypassPause=true 仅升级链内部用——
     * 升级暂停窗对拉起链是「保护 npm 升级 proot 不被误杀」，但升级链自己收尸前
     * 恰恰需要清掉*其它*真孤儿（上轮撞窗留下的 proot 残留攥着 node_modules 句柄）；
     * npm 升级 proot 此时还没起（install 在收尸+rename 之后），无误杀窗口。
     */
    private static void reapOrphanProots(Context ctx, boolean bypassPause) {
        // vc58 ①：升级暂停窗内绝不扫杀——npm 升级 proot 也是自家 uid 的"合法现役"，
        // 误杀=vc57 备份挪走后没人装回来。时间窗豁免：宁漏一个真孤儿（下轮拉起再收），
        // 绝不误杀升级现场。（vc81 ③a：升级链收尸前的清扫显式 bypass，见上注。）
        if (!bypassPause && System.currentTimeMillis() < UPGRADE_PAUSE_UNTIL) {
            EngineLog.append(ctx, "[vc58] 孤儿清理跳过（升级暂停窗内）");
            return;
        }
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

    /** vc91：引擎 HTTP 层判活（接管门/重拉判定共用）。任何 HTTP 应答（含 401 门）=活；
     *  TCP 拒连/HTTP 超时=死。口径对齐 launcher.py _engine_http_alive 与 vc49 ②
     *  （TCP connect 在挂起态会被内核 backlog 代答=假活）。短超时 connect 1.2s/
     *  read 1.2s，探活自身不卡死。 */
    static boolean engineHttpAlive() {
        try {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                    new java.net.URL("http://127.0.0.1:" + ENGINE_PORT + "/").openConnection();
            c.setConnectTimeout(1200);
            c.setReadTimeout(1200);
            int code = c.getResponseCode();   // 401/200/303/任何应答=HTTP 栈活
            c.disconnect();
            return code > 0;
        } catch (Exception e) { return false; }
    }

    /** v0.5.5：探测式接管（不拉起、不阻塞）——引擎活着且盘里有 token 就恢复内存态。
     *  @return 恢复成功（token 已在手）true；否则 false（未拉起/无盘 token）。 */
    public static synchronized boolean tryOrphanTakeover(Context ctx) {
        if (running && token != null && !token.isEmpty()) return true;
        String saved = prefs(ctx).getString(K_TOKEN, "");
        if (saved.isEmpty()) return false;
        if (!engineHttpAlive()) return false;   // vc91：HTTP 冻死=不接管，走重拉链
        token = saved;
        baseUrl = "http://127.0.0.1:" + ENGINE_PORT + "/";
        running = true;
        startedAt = System.currentTimeMillis();
        pid = prefs(ctx).getLong(K_PID, -1);
        proc = null;
        publishTokenSnapshot(); // vc128(ANR锁病修复)：快照发布（持锁单写者；探活链后台接管也走这里）
        EngineLog.append(ctx, "orphan takeover (probe): token restored");
        // 2026-12-16（agent-5 根因闭环）：还原链重启引擎后 APP 走孤儿接管恢复 token，
        // 旧链不重发账本→面板账本留旧 token→401 unauthorized。接管成功后立即重发一次。
        announceRuntimeUrl(ctx);
        return true;
    }

    /** 2026-12-16（agent-5 根因闭环）：还原/导入链完成后显式重发账本。引擎活着
     *  （token 在手）→ 直接 announce 刷新面板账本；死了/无 token → 不动（下次
     *  拉起链 persistToken→announceRuntimeUrl 天然闭环）。消灭"还原重启→下次手动
     *  拉起之间"面板持旧 token 窗口（unauthorized 根因）。 */
    public static void refreshAnnounce(Context ctx) {
        if (running && token != null && !token.isEmpty()) announceRuntimeUrl(ctx);
    }

    private static void persistToken(Context ctx) {
        try {
            prefs(ctx).edit()
                    .putString(K_TOKEN, token == null ? "" : token)
                    .putLong(K_PID, pid)
                    .apply();
        } catch (Exception ignore) {}
        writeRuntimeUrlFile(ctx);
        // vc54 ②：env-version 账本同步写（面板 /api/env/version 本地口径镜像——rootfs.version
        // 在宿主 filesDir，proot 读不到宿主私有目录；共享位双落点对齐 panel-port 惯例）。
        try {
            MainActivity.EnvLedger.write(ctx, RuntimeExtractor.installedVersion(
                    ctx.getFilesDir()), ownVersionName(ctx));
        } catch (Throwable ignore) {}
        announceRuntimeUrl(ctx); // vc40 ①：自报家门给 3091（账本方案，绕开全部文件权限雷区）
    }

    /** vc120 ①：读 runtime-url.json 的 token 真发一次 HTTP 核验，返回 "ok"/"stale"/"down"。
     *  读 /sdcard/1/dsh/runtime-url.json（proot 可读主落点）。token 零日志（脱敏闸门兜底）。 */
    static String verifyRuntimeTokenProbe() {
        try {
            File f = new File("/sdcard/1/dsh/runtime-url.json");
            if (!f.isFile()) return "down";
            org.json.JSONObject o = new org.json.JSONObject(
                    new String(java.nio.file.Files.readAllBytes(f.toPath()), "UTF-8"));
            String url = o.optString("url", "");
            if (url.isEmpty() || !url.contains("token=")) return "down";
            java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
            c.setRequestMethod("GET");
            c.setConnectTimeout(2500);
            c.setReadTimeout(3500);
            c.setInstanceFollowRedirects(false);
            try { int code = c.getResponseCode(); c.disconnect();
                return code == 200 ? "ok" : (code == 401 || code == 403 ? "stale" : "ok"); }
            catch (Exception e) { c.disconnect(); return "down"; }
        } catch (Throwable t) { return "down"; }
    }

    /** vc54 ②：自家 APP 版本名（账本 apk_version 口径；读不到返回空串）。 */
    static String ownVersionName(Context ctx) {
        try {
            return ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionName;
        } catch (Exception e) { return ""; }
    }


    // ================= auth-token cap patch 20261227（vc137：封顶热修重放） =================
    // 背景（2026-12-27 实锤）：16:45 生产引擎 npm 升级 alpha.3 把 12-22 打在
    // dsh-host-authentication-token 的本地热修（MAX_PERSISTED_BINDINGS=256 凭证账本封顶）
    // 冲掉——每个无 cookie 的 token 交换=账本+1 条无封顶，签发链 O(n) → 首跳 4.4-5.1s
    //（自测壳带补丁 130-178ms 同机对照）。补丁资产=两壳 APK assets/rootfs/patches/
    // authentication-token-index-alpha3.js（完整已修文件，alpha.3 stock+封顶补丁）。
    // ★引擎升级若改此包（包体漂移）需重新移植——本钩子以 stock md5 闸防误盖新包。

    /** 补丁资产在 APK assets 内的路径（rootfs/ 前缀=aapt 打包保持 assets/rootfs 树）。 */
    static final String AT_PATCH_ASSET = "rootfs/patches/authentication-token-index-alpha3.js";
    /** alpha.3 stock 版 md5（npm 0.4.0-alpha.3 原版，2026-12-27 实测）：命中才覆盖。 */
    static final String AT_STOCK_MD5 = "ca41795f4a15e96f20a051a8de9b4e00";
    /** 补丁后 md5（stock+封顶补丁，覆盖成功复核锚）。 */
    static final String AT_FIXED_MD5 = "b6c56a50dc7fa8105d99f096a0abecbb";
    /** 封顶标识串（幂等快路径判据：文件含它=已带补丁，无论版本）。 */
    static final String AT_CAP_MARKER = "MAX_PERSISTED_BINDINGS";

    /** 入口：rootfs 下 authentication-token 封顶补丁幂等重放。任何异常只 log 不抛
     *  （绝不阻断拉起/升级主链，cred-patch 先例）。调用点：start() 前置段（T1 守卫旁）
     *  + upgradeEngineNpm() 成功段（npm 重装 node_modules 后即补）。 */
    static void replayAuthTokenCapPatchIfNeeded(Context ctx, File rootfs) {
        try {
            if (rootfs == null || !rootfs.isDirectory()) return;
            File target = new File(rootfs,
                    "opt/dsh/node_modules/@deepseek-ai/dsh-host-authentication-token/lib/index.js");
            if (!target.isFile()) return; // 骨架态：npm 未装，下次拉起/升级后再试
            byte[] cur = java.nio.file.Files.readAllBytes(target.toPath());
            String curStr = new String(cur, java.nio.charset.StandardCharsets.UTF_8);
            if (curStr.contains(AT_CAP_MARKER)) { // 幂等快路径：已带补丁
                BootLogFeed.log("INFO", "[vc137] authentication-token cap patch already-ok");
                return;
            }
            String m = cpMd5(target);
            if (!AT_STOCK_MD5.equals(m)) {
                // 非 alpha.3 stock（包体已漂移）：绝不盲盖——拷入的是钉版文件，盖新包=降级
                BootLogFeed.log("INFO", "[vc137] authentication-token cap patch skipped（md5 "
                        + cpShort(m) + " ≠ alpha.3 stock " + AT_STOCK_MD5.substring(0, 8)
                        + "，包体已漂移——需重新移植补丁，本轮不动）");
                return;
            }
            byte[] fix = readAssetBytes(ctx, AT_PATCH_ASSET);
            if (fix == null || fix.length == 0) {
                BootLogFeed.fail("[vc137] authentication-token cap patch 资产缺失（" + AT_PATCH_ASSET
                        + "）——本轮跳过，下次拉起重试（不阻断拉起）");
                return;
            }
            try {
                java.nio.file.Files.copy(target.toPath(),
                        new File(target.getParentFile(), target.getName() + ".bak-20261227").toPath(),
                        java.nio.file.StandardCopyOption.REPLACE_EXISTING); // 覆盖前留底
            } catch (Throwable ignore) {}
            OutputStream o = null;
            try { o = openOutputRetryingLocal(target); o.write(fix); o.flush(); }
            finally { if (o != null) try { o.close(); } catch (Throwable ignore) {} }
            String got = cpMd5(target);
            if (AT_FIXED_MD5.equals(got)) {
                BootLogFeed.ok("[vc137] authentication-token cap patch replayed（md5 复核过）"
                        + "——凭证账本 256 封顶已就位（引擎重启后生效）");
            } else {
                BootLogFeed.fail("[vc137] authentication-token cap patch 覆盖后 md5 复核未过（"
                        + cpShort(got) + "）——保守起见下次拉起重试");
            }
        } catch (Throwable t) {
            BootLogFeed.fail("[vc137] authentication-token cap patch 异常（不阻断主链）："
                    + t.getClass().getSimpleName()
                    + (t.getMessage() == null ? "" : ": " + t.getMessage()));
        }
    }

    /** 读 APK assets 内补丁资产（EngineManager 侧 ctx 直读；读不到返回 null）。 */
    private static byte[] readAssetBytes(Context ctx, String path) {
        try {
            java.io.InputStream is = ctx.getAssets().open(path);
            try { return readStreamAll(is); } finally { try { is.close(); } catch (Throwable ignore) {} }
        } catch (Throwable t) { return null; }
    }

    private static byte[] readStreamAll(java.io.InputStream is) throws Exception {
        java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = is.read(buf)) > 0) bo.write(buf, 0, n);
        return bo.toByteArray();
    }

    /** 本类内嵌退避开文件（Text file busy 重试 3 次，照 RuntimeExtractor.openOutputRetrying
     *  口径；该方法是 RuntimeExtractor 私有，不跨类引）。 */
    private static OutputStream openOutputRetryingLocal(File out) throws Exception {
        java.io.IOException last = null;
        for (int attempt = 0; attempt < 3; attempt++) {
            try {
                return new FileOutputStream(out);
            } catch (java.io.IOException e) {
                String m = e.getMessage() == null ? "" : e.getMessage();
                boolean busy = m.contains("Text file busy") || m.contains("ETXTBSY");
                if (!busy) throw e;
                last = e;
                if (attempt < 2) {
                    try { Thread.sleep(500L * (attempt + 1)); } catch (InterruptedException ie) {}
                }
            }
        }
        throw (last != null) ? last : new java.io.IOException("open failed: " + out);
    }

    // ================= cred-patch 20261222（凭据库修复传导，方案②改良版） =================
    // 修正案背景（2026-12-22 钉死）：rootfs-base 镜像是骨架形态（无 /opt/dsh/node_modules），
    // 引擎库=新用户首启 npm 现装——cred-patch 资产不能随镜像带，改走安装链挂钩落位。

    /** 补丁标记（proot 逻辑路径；盘上={rootfs}/opt/dsh/.cred-patch-20261222）。 */
    static final String CRED_PATCH_FLAG = ".cred-patch-20261222";
    /** 已知漏洞版 md5（2026-12-21 改前原版；命中才覆盖）。 */
    static final String CP_VULN1 = "5b602034e68923296ad2766662a9b284";
    static final String CP_VULN2 = "347067599fc578dd43a6fd5f096b8387";
    /** 修复版 md5（cred-patch-20261222.tar.gz 包内，/opt/dsh 实测同值）。 */
    static final String CP_FIX1 = "da140a1bc2618a5bfefc81c4e2c0f9d1";
    static final String CP_FIX2 = "e664d49883cc5aec4d3f734260d340b2";
    /** 资产直链（gitee 主 + gitcode 备；.sha256 伴随件同目录）。 */
    static final String CP_URL_GITEE =
            "https://gitee.com/BayiHY/dsh-aiyayi/releases/download/base-r4/cred-patch-20261222.tar.gz";
    static final String CP_URL_GITCODE =
            "https://gitcode.com/BayiHY/dsh-aiyayi/releases/download/base-r4/cred-patch-20261222.tar.gz";
    static final String CP_SHA_URL_GITEE =
            "https://gitee.com/BayiHY/dsh-aiyayi/releases/download/base-r4/cred-patch-20261222.tar.gz.sha256";
    static final String CP_SHA_URL_GITCODE =
            "https://gitcode.com/BayiHY/dsh-aiyayi/releases/download/base-r4/cred-patch-20261222.tar.gz.sha256";

    /** 入口：rootfs 下引擎凭据库补丁幂等落位。任何异常只 log 不抛（绝不阻断拉起/升级主链）。 */
    static void applyCredPatchIfNeeded(Context ctx, File rootfs) {
        try {
            if (rootfs == null || !rootfs.isDirectory()) return;
            File engineDir = new File(rootfs, "opt/dsh");
            if (!engineDir.isDirectory()) return; // 骨架态：无 /opt/dsh，等升级链装出后再补
            if (new File(engineDir, CRED_PATCH_FLAG).isFile()) return; // 幂等闸
            File t1 = new File(engineDir,
                    "node_modules/@deepseek-ai/dsh-credentials-local/lib/index.js");
            File t2 = new File(engineDir,
                    "node_modules/@deepseek-ai/dsh-host-authentication-token/lib/index.js");
            // 引擎包都不在位：npm 还没装（首启未装/守卫待执行），下次拉起再试
            if (!t1.isFile() || !t2.isFile()) return;
            String m1 = cpMd5(t1), m2 = cpMd5(t2);
            boolean v1 = CP_VULN1.equals(m1), v2 = CP_VULN2.equals(m2);
            boolean f1 = CP_FIX1.equals(m1), f2 = CP_FIX2.equals(m2);
            if (f1 && f2) { // 已是修复版（如本机人工修过）：只补标记
                if (cpWriteFlag(engineDir)) BootLogFeed.log("INFO",
                        "[cred-patch] 20261222 凭据库已是修复版——补标记，跳过覆盖");
                return;
            }
            if (!v1 && !v2) { // 两目标皆非漏洞版（混态/上游变了）：不覆盖不写标记，真话
                BootLogFeed.log("INFO", "[cred-patch] 20261222 目标文件非已知漏洞版（"
                        + cpShort(m1) + "/" + cpShort(m2) + "）——跳过覆盖（不弄坏新引擎），标记未写");
                return;
            }
            // 至少一个目标=漏洞版：下载补丁包并三态覆盖（v1/f1、v2/f2 逐文件独立判定）
            BootLogFeed.stage("[cred-patch] 20261222 下载凭据库补丁（发现漏洞版 md5 "
                    + (v1 ? "credentials-local" : "") + (v1 && v2 ? "+" : "") + (v2 ? "host-token" : "")
                    + "）");
            File patch = cpDownload(ctx);
            if (patch == null) {
                BootLogFeed.fail("[cred-patch] 20261222 补丁下载失败——本轮跳过，下次拉起重试（不阻断拉起）");
                return;
            }
            int done = 0;
            String[] names = {"node_modules/@deepseek-ai/dsh-credentials-local/lib/index.js",
                              "node_modules/@deepseek-ai/dsh-host-authentication-token/lib/index.js"};
            File[] targets = {t1, t2};
            int hits = 0;
            for (File t : targets) { String m = cpMd5(t); if (CP_VULN1.equals(m) || CP_VULN2.equals(m)) hits++; }
            java.io.ByteArrayOutputStream[] outs = new java.io.ByteArrayOutputStream[2];
            int[] states = new int[2]; // 0=无 1=覆盖 2=跳过
            for (int i = 0; i < 2; i++) {
                String m = cpMd5(targets[i]);
                if (CP_VULN1.equals(m) || CP_VULN2.equals(m)) states[i] = 1;
                else if (CP_FIX1.equals(m) || CP_FIX2.equals(m)) states[i] = 2;
                else {
                    states[i] = 0;
                    BootLogFeed.log("INFO", "[cred-patch] 20261222 " + names[i]
                            + " 非已知版（" + cpShort(m) + "）——跳过该文件");
                }
            }
            cpExtractTo(patch, names, targets, states);
            for (int i = 0; i < 2; i++) {
                if (states[i] == 1) {
                    String got = cpMd5(targets[i]);
                    if ((i == 0 && CP_FIX1.equals(got)) || (i == 1 && CP_FIX2.equals(got))) {
                        done++;
                        BootLogFeed.ok("[cred-patch] 20261222 已覆盖 " + names[i] + "（md5 复核=修复版）");
                    } else {
                        BootLogFeed.fail("[cred-patch] 20261222 覆盖后 md5 复核未过（" + cpShort(got)
                                + "）——保守起见不写标记，下次拉起重试");
                    }
                }
            }
            //noinspection ResultOfMethodCallIgnored
            patch.delete(); // 缓存即抛（下次需要再下，26KB 成本可忽略）
            if (done > 0 && cpWriteFlag(engineDir)) {
                BootLogFeed.ok("[cred-patch] 20261222 完成（覆盖 " + done + " 文件）——账本硬上限 256+写盘自愈已就位（重启后生效）");
            } else if (done == 0) {
                BootLogFeed.fail("[cred-patch] 20261222 本轮零文件覆盖（md5 复核或跳过）——不写标记，下次拉起重试");
            }
        } catch (Throwable t) {
            BootLogFeed.fail("[cred-patch] 20261222 异常（不阻断主链）：" + t.getClass().getSimpleName()
                    + (t.getMessage() == null ? "" : ": " + t.getMessage()));
        }
    }

    /** 下载补丁包到 filesDir 缓存（gitee→gitcode 回退 + .sha256 伴随件校验）。 */
    private static File cpDownload(Context ctx) {
        String[][] pairs = { {CP_URL_GITEE, CP_SHA_URL_GITEE}, {CP_URL_GITCODE, CP_SHA_URL_GITCODE} };
        File cache = new File(ctx.getFilesDir(), "cred-patch-cache");
        if (!cache.isDirectory()) cache.mkdirs();
        File dst = new File(cache, "cred-patch-20261222.tar.gz");
        for (String[] p : pairs) {
            try {
                String want = cpHttpGetText(p[1]); // 先拉 .sha256 伴随件（96B）
                if (want == null) continue;
                want = want.trim().split("\\s+")[0].toLowerCase();
                if (!want.matches("[0-9a-f]{64}")) continue;
                byte[] data = cpHttpGet(p[0]);
                if (data == null || data.length < 1000) continue;
                String got = cpMd5Bytes2Sha(data);
                if (!want.equals(got)) continue; // sha 不匹配=判废，试下一源
                java.io.FileOutputStream fo = new java.io.FileOutputStream(dst);
                fo.write(data);
                fo.close();
                return dst;
            } catch (Throwable ignore) { /* 双源逐个失败静默，外层报"下载失败" */ }
        }
        return null;
    }

    /** 从补丁包抽文件覆盖（Java 侧 GZIP+tar 流式抽条；状态数组控制覆盖/跳过）。 */
    private static void cpExtractTo(File patch, String[] names, File[] targets, int[] states) throws Exception {
        java.util.zip.GZIPInputStream gz = new java.util.zip.GZIPInputStream(
                new java.io.BufferedInputStream(new java.io.FileInputStream(patch), 1 << 16));
        byte[] hbuf = new byte[512];
        int nread;
        while ((nread = cpReadFully(gz, hbuf)) > 0) {
            if (nread < 512) break;
            String name = cpCstr(hbuf, 0, 100);
            String pname = name.startsWith("./") ? name.substring(2) : name;
            while (pname.startsWith("/")) pname = pname.substring(1);
            long size = cpOctal(hbuf, 124, 12);
            int idx = -1;
            for (int i = 0; i < names.length; i++) if (names[i].equals(pname)) idx = i;
            boolean need = idx >= 0 && states[idx] == 1;
            if (!need) {
                long skip = ((size + 511L) / 512L) * 512L;
                if (size > 0 && skip > 0) cpSkipFully(gz, skip);
                continue;
            }
            java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            long left = size;
            while (left > 0) {
                int n = gz.read(buf, 0, (int) Math.min(buf.length, left));
                if (n < 0) break;
                bo.write(buf, 0, n);
                left -= n;
            }
            long skip = ((size + 511L) / 512L) * 512L - size;
            if (skip > 0) cpSkipFully(gz, skip);
            byte[] content = bo.toByteArray();
            // 落位：先写 .credpatch-tmp 同目录再原子 rename（覆盖失败不动原文件）
            File tmp = new File(targets[idx].getParentFile(), targets[idx].getName() + ".credpatch-tmp");
            java.io.FileOutputStream fo = new java.io.FileOutputStream(tmp);
            fo.write(content);
            fo.close();
            if (!tmp.renameTo(targets[idx])) {
                throw new Exception("rename 失败: " + targets[idx].getName());
            }
        }
        gz.close();
    }

    /** 标记写入（原子）。 */
    private static boolean cpWriteFlag(File engineDir) {
        try {
            File f = new File(engineDir, CRED_PATCH_FLAG);
            java.io.FileOutputStream fo = new java.io.FileOutputStream(f);
            fo.write(("cred-patch-20261222 applied " + new java.util.Date() + "\n").getBytes("UTF-8"));
            fo.close();
            return true;
        } catch (Throwable t) { return false; }
    }

    // ---- 小工具（cp 前缀防撞名） ----
    private static String cpShort(String md5) { return md5 == null ? "null" : md5.substring(0, 8) + "…"; }

    private static String cpMd5(File f) throws Exception {
        java.security.MessageDigest md = java.security.MessageDigest.getInstance("MD5");
        java.io.InputStream in = new java.io.BufferedInputStream(new java.io.FileInputStream(f), 1 << 16);
        byte[] b = new byte[1 << 15];
        int n;
        while ((n = in.read(b)) > 0) md.update(b, 0, n);
        in.close();
        return cpHex(md.digest());
    }

    private static String cpMd5Bytes2Sha(byte[] d) throws Exception {
        java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
        md.update(d);
        return cpHex(md.digest());
    }

    private static String cpHex(byte[] h) {
        StringBuilder sb = new StringBuilder(h.length * 2);
        for (byte x : h) sb.append(String.format("%02x", x));
        return sb.toString();
    }

    private static byte[] cpHttpGet(String url) throws Exception {
        java.net.HttpURLConnection c = (java.net.HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(12_000);
        c.setReadTimeout(30_000);
        c.setRequestProperty("User-Agent", "aiyayi-launcher-credpatch");
        int code = c.getResponseCode();
        if (code < 200 || code >= 300) { c.disconnect(); return null; }
        java.io.InputStream in = new java.io.BufferedInputStream(c.getInputStream(), 1 << 16);
        java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
        byte[] b = new byte[1 << 15];
        int n;
        while ((n = in.read(b)) > 0) bo.write(b, 0, n);
        in.close();
        c.disconnect();
        return bo.toByteArray();
    }

    private static String cpHttpGetText(String url) throws Exception {
        byte[] d = cpHttpGet(url);
        return d == null ? null : new String(d, "UTF-8");
    }

    private static int cpReadFully(java.io.InputStream in, byte[] buf) throws java.io.IOException {
        int off = 0;
        while (off < buf.length) {
            int n = in.read(buf, off, buf.length - off);
            if (n < 0) break;
            off += n;
        }
        return off;
    }

    private static void cpSkipFully(java.io.InputStream in, long count) throws java.io.IOException {
        long left = count;
        while (left > 0) {
            long s = in.skip(left);
            if (s <= 0) {
                if (in.read() < 0) break;
                left -= 1;
            } else left -= s;
        }
    }

    private static String cpCstr(byte[] h, int off, int len) {
        int e = off;
        int end = off + len;
        while (e < end && h[e] != 0) e++;
        return new String(h, off, e - off, java.nio.charset.StandardCharsets.US_ASCII);
    }

    private static long cpOctal(byte[] h, int off, int len) {
        long v = 0;
        for (int i = off; i < off + len; i++) {
            byte c = h[i];
            if (c == 0 || c == ' ') continue;
            if (c < '0' || c > '7') break;
            v = (v << 3) + (c - '0');
        }
        return v;
    }
    // ================= cred-patch 段结束 =================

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

    // vc128(ANR锁病修复)：isRunning 改免锁 volatile 读——主线程探针冷启跳过判定用，
    // 不再与 start() 的锁互斥（旧 synchronized 读会在 start() 持锁读 stdout 时白等）。
    public static boolean isRunning() { return running; }
    /** 锁内读 token（写侧/后台线程用；主线程一律走 tokenSnap() 免锁快照）。 */
    public static synchronized String token() { return token; }
    public static synchronized String baseUrl() { return baseUrl; }
    public static synchronized long pid() { return pid; }

    /** 快照是否已与锁内 token 对齐（无待发布变更）。持锁调用：与写侧发布点成对，防后台线程
     *  读到短暂滞后快照（窄缝仅在孤儿接管 in-flight 时出现，读侧几乎必先见 isRunning=false）。 */
    public static synchronized boolean tokenSnapshotFresh() {
        return tokenSnap == token;
    }

    /** 引擎就绪后的面板地址（带 token 一次换 cookie；cookie 由引擎落盘跨进程有效）。 */
    public static String panelUrl() {
        return (token == null || token.isEmpty())
                ? "http://127.0.0.1:3091/"
                : "http://127.0.0.1:3090/?token=" + token;
    }

    /** 拉起引擎（阻塞至 token 捕获 + 端口连通，或超时失败）。回调均在调用线程。 */
    public static synchronized String start(Context ctx, File rootfs, File filesDir) throws Exception {
        if (running) return token;
        // vc81 ②：升级窗独占闸——升级进行中拒绝拉起（撞窗拉起会触发守卫 pnpm 重装
        // 旧版，npm 升级白做=vc79/vc80 诊断实锤故障模式）。UI 禁用是引导、这里是保险。
        if (upgradeActive) {
            String m = upgradeBusyMessage();
            EngineLog.append(ctx, "[vc81] 拉起拒绝（升级窗独占锁在）：" + m);
            BootLogFeed.fail("[vc81] " + m);
            throw new Exception(m);
        }
        // 案5②（引擎解耦·关键放宽）：引擎缺失（/opt/dsh 无 bin.js，清引擎 base 或换代
        // 漏装的常态）不再中断拉起——checkEngineBin 已自带「落守卫标志→本次拉起
        // innerCmd 前缀 pnpm install」的自愈链；拉起链自身就是「从零装」的载体
        // （清引擎 base：npm 按 package.json 区间/守卫三级链现场装 latest）。
        // 面板 proot 与引擎进程无依赖（独立实例，vc52 分层），APK 装上/rootfs 就绪后
        // start 链必须能走完：面板拉起+launcher 部署+token 轮询即使引擎半路自杀，
        // 面板与插页功能照常（引擎失败由拉起链如实报丧）。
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
                publishTokenSnapshot(); // vc128(ANR锁病修复)：快照发布（持锁单写者）
                applyCredPatchIfNeeded(ctx, rootfs); // cred-patch：接管路径也补一刀（幂等，已有标记零成本）
                replayAuthTokenCapPatchIfNeeded(ctx, rootfs); // vc137：接管路径也重放封顶补丁（幂等，already-ok 零成本）
                return token;
            }
            // 端口活着但没存过 token（理论罕见）：如实在日志留痕，继续走正常拉起
            //（proot --kill-on-exit 会顶掉旧实例）
            if (portUp) EngineLog.append(ctx, "engine alive on " + ENGINE_PORT
                    + " but no saved token; relaunching");
        }
        // vc103：全覆盖点火——8 个 start() 调用点一次覆盖（原 MainActivity 2 处前台起点火保留=双保险）。
        // 放这里=只在真要拉起全链时点火（running/孤儿接管已提前 return，无需伞）。
        // 后台线程 startForegroundService 在 Android 12+ 可能抛 ForegroundServiceStartNotAllowedException
        // ——try/catch 吞掉不挡主链；BootGuard onStartCommand 立即 startForeground 满足 5s 限制。
        try {
            Intent bootGuard = new Intent(ctx, BootGuardService.class);
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(bootGuard);
            else ctx.startService(bootGuard);
        } catch (Throwable ignore) {}
        BootLogFeed.resetSession();
        BootLogFeed.stage("① 前置清扫（孤儿 proot / 运行时核对）");
        GuestSetup.prepareAll(ctx, rootfs, null);
        // ---- r7 裁决①：引擎在位预检（bin.js 缺失=换代漏装依赖，直报人话+自动自愈）----
        guardStatusLine(rootfs); // r7 裁决②：守卫状态一行可见（已装/未装/缺失）
        checkEngineBin(ctx, rootfs, filesDir);
        applyCredPatchIfNeeded(ctx, rootfs); // cred-patch 20261222：凭据库修复幂等落位（三态 md5 锚定，骨架态自动跳过）
        replayAuthTokenCapPatchIfNeeded(ctx, rootfs); // vc137：封顶补丁幂等重放（T1 守卫旁，md5 闸防包体漂移误盖）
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
        // selftest 变体（vc58/59 增量参照）：bind 手机存储整层——记忆库/插件热挂载目录
        // /sdcard/1/dsh 客体直读（12-01 台账五刀之②实测口径）。
        bind(argv, "/sdcard");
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
        argv.add("TMPDIR=/sdcard/aiyayi/tmp"); // vc121：引擎 TMPDIR 落用户存储（宿主 /sdcard bind 进 guest，跨重启不丢）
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
        String innerCmd = "mkdir -p /sdcard/aiyayi/tmp 2>/dev/null; echo $$ > /tmp/dsh-web.pid; echo $$ > /root/.dsh-launch/runtime.pid;"
                + " exec /usr/local/bin/dsh web"
                + " --patch /opt/dsh-app/ai.patch.yml"
                + " --host 127.0.0.1 --port " + ENGINE_PORT + " --no-open";
        // vc35 B批迁移：依赖安装守卫前缀（幂等零副作用设计）——
        // /opt/dsh-app/ay-mig-pnpm.sh 由 MigImporter 落位：无 /root/.dsh-launch/.mig-pending
        // 标志位时第一行 exit 0（零输出零等待，vc34 拉起链行为不变）；有标志位=迁移刚落位，
        // 先 pnpm install（成功清标志，失败保留下次拉起重试，绝不挡引擎 exec）。
        // pnpm 可执行性：rootfs 自带 node+corepack，pnpm 缺席时 sh 报 command not found
        // 落日志、标志位保留、引擎照常 exec——与「pnpm 失败不挡引擎」口径一致。
        // vc53②【legacy 兜底链清理】：原前缀段"3091 空闲时拉 launcher.py"整段删除。
        // 来历：vc35 B批引入（vc37 判活拉起、vc38 /dev/tcp 判活根修、vc41 AY_SELF_MODE 注入、
        // vc42 三级 python 探测），vc52 分层后本由 startPanel 独立 proot 承担；vc52 保留作
        // "起不来兜底"——但 vc53 定案：它兜底出来的面板 python 会 spawn 引擎 node（拓扑合并
        // =vc52 死锁扳机），且该链 python 路径写死/日志静默（②b 的 launcher.out 取证痛点）。
        // 面板归 startPanel 管（看门狗 vc53 c) 兜底重启），引擎内不再拉——vc52 注释④的
        // "单点删链风险后置"就此收口。
        innerCmd = "find /root/.dsh-launch -name \"*.lock\" -delete 2>/dev/null; "  // vc48：残留 .lock 清障（幂等零风险，与守卫同款位置）
                // node-ensure 守卫（2026-12-25 vc137/vc135 批）：innerCmd 首位（引擎 exec
                // 之前，此刻引擎必然未跑，热换风险=0）——守卫脚本由 launcher.py 拉起链预落
                // /opt/dsh-app/ay-ensure-node.sh：node 与 done 标记一致→exit 0 秒过；
                // 不符/缺→拉 pending 旗（launcher.py 侧看门狗消费旗子跑完整 ensure）。
                // 守卫任何路径 exit 0 绝不挡引擎 exec；脚本缺席（老面板未落位）静默跳过。
                + "[ -x /opt/dsh-app/ay-ensure-node.sh ] && /opt/dsh-app/ay-ensure-node.sh; "
                + "[ -x /opt/dsh-app/ay-mig-pnpm.sh ] && /opt/dsh-app/ay-mig-pnpm.sh; "
                // 换代修复（与自测壳 0.4.88 同款）：守卫跑完后自证 bin.js——缺就不 exec 引擎
                // （否则 node ERR_MODULE_NOT_FOUND 4s 自退、flag 却在守卫里保留，形成
                // "换代成功但引擎起不来"的黑箱）。标志位保留=下次拉起继续兜底。
                // exit 3 让进程干净退出，不浪费 token 预算等一个注定死掉的引擎。
                + "[ -f /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js ] || { echo '[gate] bin.js absent after guard, skip engine exec (flag kept for retry)' >&2; exit 3; }; "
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
        tokenSnap = null; // vc128(ANR锁病修复)：本轮拉起开局清快照（与旧"token 未捕获=null"语义对齐，防上轮旧值残留）
        MainActivity.markBootStage(2); // vc84 ⑥：三段进度——②引擎 proot spawn
        BootLogFeed.stage("② proot 拉起（五件套 argv）");
        proc = pb.start();
        s_outProc = proc;              // vc128(ANR锁病修复)：静默 EOF 兜底判进程死活用（与 proc 同步）
        s_outLineBuf.setLength(0);     // vc128(ANR锁病修复)：行缓冲本轮清零（防上轮残尾串行）
        BootLogFeed.ok("② proot 进程已起（pid=" + pidOf() + "）");
        startLogTailer(ctx); // v0.5.11：engine-boot.log 实时 tail（拉起链+历史行双保险）
        MainActivity.markBootStage(3); // vc84 ⑥：三段进度——③HTTP+token（token/端口轮询段）
        pid = pidOf();

        // ---- vc42 ①/vc53 ②b：3091 面板就绪确认（startPanel 独立链判据；取证保留）----
        // vc52 起面板由 startPanel 独立 proot 拉起（并行线程），引擎链内不再 spawn 面板
        // （vc53②删 legacy 前缀链）。这里保留 3s 存活确认作"面板没起"的取证通道：
        // launcher.out 尾部 RAW 喂 BootLogFeed（stderr 原文不再吞）；拉起/重启兜底归
        // PanelWatchdog（vc53 c)），本段只报信不动手。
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
                    BootLogFeed.ok("②b 管理页 3091 已就绪（3s 存活确认过，vc53 startPanel 链）");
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

        // ==================== vc52 ①（架构分层第一批）：面板改由 EngineManager 独立直拉 ====================
        // 面板进程生命周期跟 APP（独立 proot 实例，APP 死→proot --kill-on-exit 收口），不再挂在
        // 引擎拉起链里（引擎 pty/script 子进程树带 nohup 面板的旧链路作废——面板 python 曾在
        // 引擎 proot 链下被 MIUI 查杀连坐）。rootfs 外部署件 bind 进 guest：rootfs 内 launcher.py
        // 仍是可执行实体（guest 内路径解析），本体文件在宿主 APP filesDir/panel/ 下=装机即更新
        // （copyAssetIfChanged 逐字对拷 assets，覆盖随 APK 版本走）。账本迁移（panel-ledger/）
        // 拆到 vc52.5；本批 runtime-url.json 照旧落 /sdcard 旧位，双读兼容。
        // 并行拉起（不阻塞 token 捕获链）：面板就绪 ~4s，引擎 boot 可达 150s，串行纯亏。
        final Context fctxP = ctx;
        final File frootfsP = rootfs;
        MainActivity.markBootStage(1); // vc84 ⑥：三段进度——①面板 proot
        Thread panelBoot = new Thread(new Runnable() { @Override public void run() {
            boolean ok = startPanel(fctxP, frootfsP);
            BootLogFeed.log("INFO", "[panel] 独立面板 proot " + (ok ? "已拉起（vc52 分层口径）" : "未确认（引擎内前缀链兜底 + ②b/⑥取证通道）"));
        } }, "aiyayi-panel-proot");
        panelBoot.setDaemon(true);
        panelBoot.start();

        // ---- token 轮询（180s）+ 端口探测（90s），口径照 DshProcess.kt:512/:417 ----
        StringBuilder logTail = new StringBuilder();
        try {
            BufferedReader r = new BufferedReader(new InputStreamReader(proc.getInputStream()));
            Pattern anyUrl = Pattern.compile("dsh web: (http://\\S+\\?token=[A-Za-z0-9_-]+)");
            long deadline = System.currentTimeMillis() + TOKEN_TIMEOUT_MS;
            String line;
            while (running && System.currentTimeMillis() < deadline) {
                // vc128(ANR锁病修复)：readLine 换 readLineWithBudget——单行阻塞≤1s 后让出（锁仍随 start()，但最坏每秒空一拍；治的是无限阻塞持锁），
                // 不再「单行无限阻塞持锁」（ANR 根因）；deadline 兜总预算，语义与旧 180s 轮询一致。
                // 返回 ""=本轮无行/空行 → continue；null 严格=EOF → 进程退出取证分支。
                line = readLineWithBudget(r);
                if ("".equals(line)) continue;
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
                    publishTokenSnapshot(); // vc128(ANR锁病修复)：快照发布（持锁单写者）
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
            // vc120 ① 双保险（李浩 03:3x：重启后 token stale→进 DSH 报"实例获取失败"）：
            // 拉起链收尾对刚落盘的 runtime-url.json 里的 token 真发一次 HTTP 核验——
            // ok=引擎+账本就绪收口；stale/down 记 boot-log 真话，供重启链终判用。
            verifyRuntimeTokenProbe();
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

    /** vc49 keepAlive：FGS（AdbKeepService）侧观察线程挂靠入口——Service onCreate/onStartCommand
     *  调用，确保 obs/drain 随 FGS 存活（APP 切后台主进程被 MIUI 收时 Service 仍驻留，
     *  线程在 Service 上下文重建；23:28 案⑤ 后 2 分钟全灭+drain 无 EOF=线程裸跑主进程被连杀的教训）。 */
    public static void ensureObservers(Context ctx) {
        try {
            if (running) startHangObserver(ctx);
        } catch (Throwable ignore) {}
    }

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
            // ② TCP 3090 Recv-Q（/proc/net/tcp 解析 :0C12，selftest 变体；3090=0C12/3091=0C13）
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
        publishTokenSnapshot(); // vc128(ANR锁病修复)：停机同步清快照（主线程/读方立刻见 null）
        try { prefs(ctx).edit().remove(K_TOKEN).remove(K_PID).apply(); } catch (Exception ignore) {} // v0.5.5 同步清盘
        writeRuntimeUrlFile(ctx); // vc37：停机 tombstone（面板「进入 DSH」引导「先拉起环境」）
        // vc53：这里不停看门狗——vc52 分层口径面板生命周期跟 APP 不跟引擎（面板 proot
        // 仍在服 3091），看门狗继续盯；看门狗线程=daemon，随 APP 进程收口。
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

    // ==================== vc52 ①：独立面板 proot（架构分层第一批） ====================
    // 面板=面板进程生命周期跟 APP 不跟引擎（李浩拍板分层方案）。实现要点：
    //   ①部署件（宿主视角）：<filesDir>/panel/launcher.py + config.json（assets 逐字对拷，
    //     copyAssetIfChanged 同长跳过/不同长覆写——装机即更新，rootfs 快照漂移问题不再波及面板）；
    //   ②proot argv：引擎 argv 减 binds 之外的原样五件套；额外两条文件 bind——
    //     <filesDir>/panel/launcher.py → rootfs 内 /root/workspace/aiyayi-launcher/launcher.py
    //     <filesDir>/panel/config.json  → rootfs 内 /root/workspace/aiyayi-launcher/config.json
    //     （文件 bind 让 guest 内路径照常解析，exec/py_compile 全兼容；bind 覆盖 rootfs 内实体）；
    //   ③env：AY_SELF_MODE=1（主判据）+ DSH_HOME=/root/.dsh-launch（与引擎一致，config 账本在
    //     bind 的 config.json）；python 依赖全在 rootfs 镜像内（proot 视角无宿主干扰，零 PYTHONPATH）；
    //   ④引擎 proot 内的 3091 前缀拉起链保留不拆（proot 网络栈共享、/dev/tcp 探活自然让位，
    //     自撞由端口占用天然互斥）——单点删链风险后置 vc52.5；
    //   ⑤本方法失败绝不抛（面板起不来走既有 ②b/⑥取证通道+引擎内前缀链兜底，不挡引擎）。
    /** vc53 c)：看门狗专用面板重启入口（PanelWatchdog.restartPanel 调）。
     *  与 startPanel 的差别：跳过 ⓪ 孤儿清场与①部署件重写（看门狗重启前已 reap；
     *  部署件由 startPanel 原样执行以免绕过装机更新链——此处直接复用 startPanel 全链，
     *  幂等设计允许重复部署），只包一层"不再嵌套触发看门狗"的语义隔离。 */
    static boolean startPanelForWatchdog(Context ctx, File rootfs) {
        return startPanel(ctx, rootfs);
    }

    /** 案5②（引擎解耦）：面板独立拉起公共入口——MainActivity 引擎解耦启动链用
     *  （面板起来=APP 正常启动，不等引擎）。startPanel 本体私有，此处包装。 */
    public static boolean startPanelDirect(Context ctx) {
        return startPanel(ctx, rootfsDir(ctx));
    }

    /**
     * vc41 ①⑤：面板热修闸门判定（单点核，startPanel 消费；照自测壳 vc40 终态搬运——
     * 3090 图景：panel/ 真身=startPanel 文件 bind 源=运行面板消费件，本闸护的就是它）。
     * 双保险语义（对齐 vc39 注释原意"热修件防被装机更新链冲回 APK 内置版本"）：
     * <ul>
     *   <li>A. 标记在位（MigImporter.panelHotfixActive，与写点同源于
     *       panelHotfixFlagFile 单点路径）→ 跳过覆盖；</li>
     *   <li>B. 标记丢失但落位 panel/launcher.py 内容≠assets 版（sha256 对尺）→
     *       同样跳过——标记写盘静默失败时内容比对兜底；</li>
     *   <li>⑤ 过闸门后三方对尺：落位件 sha vs assets sha vs 热修包 manifest 值，
     *       不符时 boot log 告警（告警能力，不是闸门，失败不挡拉起）。</li>
     * </ul>
     *
     * @return 闸门判定文案；空串=无热修，走 assets 覆盖（装机即更新正常链）。
     */
    static String panelHotfixGate(Context ctx, File panelDir) {
        File dst = new File(panelDir, "launcher.py");
        boolean flagActive = MigImporter.panelHotfixActive(ctx);
        String assetsSha;
        String dstSha;
        try { assetsSha = GuestSetup.assetSha256("rootfs/launcher.py"); }
        catch (Exception e) { assetsSha = ""; }
        try { dstSha = dst.isFile() ? MigImporter.sha256File(dst) : ""; }
        catch (Exception e) { dstSha = ""; }
        // vc82 解冻（真机无进度条根因②，boot-log 实锤：vc81 装机后每次拉起都
        // "vc41 面板热修闸门：落位件≠assets 版（sha 对尺兜底闸）——跳过 assets 覆盖"，
        // 运行面板冻结在 vc80 时代部署件 bda319bd——upProgressTick/upgrade_lock 全部
        // 到不了浏览器）：B 档"标记丢失但内容≠assets 就跳过覆盖"与"装机即更新"根本
        // 冲突——每次正常发版 assets 必变、落位件必≠assets，闸门从此常闭，此后所有
        // 版本的前端增量（含 vc81 进度面板）全被冻结。
        // 新判据：A. 标记在位=真热修在场 → 守（跳过覆盖，原语义+原⑤对尺告警）；
        // B. 标记丢失 → assets 版必胜（正常发版链，sha 差异降级为日志留痕不拦）。
        // 真需要保内容的场景（热修包标记写盘失败）由热修包重放兜底。
        if (!flagActive) {
            if (!dstSha.isEmpty() && !assetsSha.isEmpty() && !dstSha.equalsIgnoreCase(assetsSha)) {
                BootLogFeed.log("INFO", "[vc82] 面板部署件将更新：落位 sha=" + dstSha.substring(0, 8)
                        + " → assets sha=" + assetsSha.substring(0, 8)
                        + "（旧版 vc41 contentDiffers 冻结闸摘除——曾把运行面板冻结在 vc80 时代）");
            }
            return ""; // 无热修标记：assets 版必胜（装机即更新正常链）
        }

        StringBuilder sb = new StringBuilder("标记在位——跳过 assets 覆盖 launcher.py");
        // ⑤ 三方对尺告警（热修包 manifest 若在位）
        try {
            File[] pack = MigImporter.locatePanelHotfixPack(ctx);
            String manifestSha = "";
            if (pack != null) {
                org.json.JSONObject m = new org.json.JSONObject(new String(
                        java.nio.file.Files.readAllBytes(pack[1].toPath()), "UTF-8"));
                org.json.JSONArray farr = m.optJSONArray("files");
                if (farr != null) for (int i = 0; i < farr.length(); i++) {
                    org.json.JSONObject f = farr.getJSONObject(i);
                    if ("panel/launcher.py".equals(f.optString("tar"))) {
                        manifestSha = f.optString("sha256", "");
                        break;
                    }
                }
            }
            if (!manifestSha.isEmpty() && !dstSha.isEmpty()
                    && !dstSha.equalsIgnoreCase(manifestSha)) {
                BootLogFeed.fail("vc41 热修对尺告警：落位 launcher.py sha=" + dstSha.substring(0, 8)
                        + " ≠ 最近热修包 manifest sha=" + manifestSha.substring(0, 8)
                        + "（落位件可能被外力改写或包选错——请核对）");
                sb.append("；⚠落位件≠manifest 值（已告警）");
            } else if (!dstSha.isEmpty()) {
                sb.append("；落位件 sha=").append(dstSha.substring(0, Math.min(8, dstSha.length())));
            }
        } catch (Throwable ignore) { /* 对尺失败不挡拉起（告警能力，不是闸门） */ }
        return sb.toString();
    }

    /**
     * vc41 ④：startPanel 闸门判定落盘 external dir（aiyayi-panel-gate.json，
     * 每次拉起覆盖写）——launcher.py 的 /api/migrate/status 据此回显最近一次
     * 拉起的闸门判定（import_evidence.gate 字段）。失败静默（sidecar 是观测件不是闸门）。
     */
    private static void writePanelGateSidecar(Context ctx, String gateDecision) {
        try {
            File ext = ctx.getExternalFilesDir(null);
            if (ext == null) return;
            org.json.JSONObject o = new org.json.JSONObject();
            o.put("ts", System.currentTimeMillis());
            o.put("gateDecision", gateDecision == null ? "" : gateDecision);
            java.io.FileOutputStream fo = new java.io.FileOutputStream(new File(ext, "aiyayi-panel-gate.json"));
            fo.write(o.toString().getBytes("UTF-8"));
            fo.close();
        } catch (Throwable ignore) { }
    }

    private static boolean startPanel(Context ctx, File rootfs) {
        try {
            File filesDir = ctx.getFilesDir();
            File panelDir = new File(filesDir, "panel");
            panelDir.mkdirs();
            // ⓪ 孤儿面板清场（生命周期跟 APP 的硬杀补丁）：APP 被 MIUI 硬杀时 proot 不会
            // 随父进程死（无 pdeathsig）→ 孤儿面板占 3091，下次拉起会撞口/旧代码续命。
            // 判据=cmdline 含 launcher.py 且 /proc/<pid>/environ 可读且含 AY_SELF_MODE=1
            // （environ 只有同 uid 可读：DSH-Go 的 3081 宿主面板=别的 uid，读不到自然豁免；
            // 引擎 proot 内旧前缀链面板=自家 uid 且带 AY_SELF_MODE=1，一并清=分层收口）。
            reapOrphanPanelProcs(ctx);
            // ① 部署件落位（assets → <filesDir>/panel/，逐字对拷=装机即更新）
            // vc41 面板热修闸门（照自测壳 vc40 终态搬运）：标记在位或落位件 sha≠assets 版
            // → 跳过 assets 覆盖 launcher.py（MigImporter panel/ 族落位的热修件防被装机
            // 更新链冲回 APK 内置版本）；config.json 照常重写（壳层自管件，热修包也不该碰
            // 它）。恢复官方版=MigImporter.clearPanelHotfix（清标记+回灌）或本闸门自行失效
            // （用户清 APP 数据）。T2 时序：闸门判定落 boot log + external sidecar。
            String gate = panelHotfixGate(ctx, panelDir);
            // 2026-12-31 修（闸门 B 挡升级·selftest vc145 同款移植）：APK 升级检测——
            // assets sha 与记账 .last-assets-sha 不同=APK 本体换代，强制覆盖面板活件；
            // 相同才让热修闸门生效（防热修被冲回的原语义保留）。
            String assetsShaNow = "";
            try { assetsShaNow = GuestSetup.assetSha256("rootfs/launcher.py"); }
            catch (Exception ignore) {}
            boolean apkUpgraded = false;
            File shaMarker = new File(panelDir, ".last-assets-sha");
            try {
                String lastSha = shaMarker.isFile()
                        ? new String(java.nio.file.Files.readAllBytes(shaMarker.toPath()), "UTF-8").trim()
                        : "";
                if (!assetsShaNow.isEmpty() && !lastSha.equals(assetsShaNow)) {
                    apkUpgraded = true;
                    if (!lastSha.isEmpty()) {
                        BootLogFeed.ok("APK 升级检测：assets launcher.py sha 变化（"
                                + lastSha.substring(0, 8) + "…→" + assetsShaNow.substring(0, 8)
                                + "…）——强制覆盖面板活件");
                    }
                }
            } catch (Throwable ignore) {}
            if (apkUpgraded || gate.isEmpty()) {
                GuestSetup.copyAssetTo("rootfs/launcher.py", new File(panelDir, "launcher.py"));
                try {
                    java.nio.file.Files.write(shaMarker.toPath(),
                            assetsShaNow.getBytes("UTF-8"));
                } catch (Throwable ignore) {}
                if (apkUpgraded && !gate.isEmpty()) {
                    BootLogFeed.ok("面板热修闸门（" + gate + "）被 APK 升级覆盖令压过——本次以 APK 版为准");
                }
            } else {
                BootLogFeed.ok("vc41 面板热修闸门：" + gate);
            }
            writePanelGateSidecar(ctx, gate); // vc41 ④：闸门判定落 external sidecar，/api/migrate/status 回显
            writePanelConfig(new File(panelDir, "config.json"));
            String filesPath = filesDir.getAbsolutePath();
            String rootfsPath = rootfs.getAbsolutePath();
            // ② guest 内 python 探测（与 GuestSetup.verifyPythonLauncher 同款三级）
            String pyBin = "/opt/python/bin/python3";
            try { pyBin = GuestSetup.verifyPythonLauncher(rootfs); } catch (Exception ignore) {
                if (new File(rootfs, "usr/local/bin/python3").isFile()) pyBin = "/usr/local/bin/python3";
            }
            // ③ argv：五件套 + 关键 binds + env -i 白名单 + /bin/sh -c
            List<String> argv = new ArrayList<>();
            argv.add(filesPath + "/" + RuntimeExtractor.BIN_DIR + "/libproot.so");
            argv.add("--kill-on-exit");     // 面板生命周期跟 APP：APP 进程死=面板 proot 收口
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
        // selftest 变体（vc58/59 增量参照）：bind 手机存储整层——记忆库/插件热挂载目录
        // /sdcard/1/dsh 客体直读（12-01 台账五刀之②实测口径）。
        bind(argv, "/sdcard");
            // vc52 ①核心：rootfs 外部署件文件 bind 进 guest（挂点=launcher.py 传统位）
            bind(argv, panelDir.getAbsolutePath() + "/launcher.py:"
                    + rootfsPath + "/root/workspace/aiyayi-launcher/launcher.py");
            bind(argv, panelDir.getAbsolutePath() + "/config.json:"
                    + rootfsPath + "/root/workspace/aiyayi-launcher/config.json");
            // 账本目录 bind（空目录即可写 guest 视图 /root/.dsh-launch）
            File ledger = new File(panelDir, "panel-ledger");
            ledger.mkdirs();
            bind(argv, ledger.getAbsolutePath() + ":" + rootfsPath + "/root/.dsh-launch");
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
            argv.add("TZ=Asia/Shanghai");
            argv.add("SSH_CONNECTION=1");
            argv.add("AY_SELF_MODE=1");
            // 案6 批后修：launcher.py 双壳同源后端口改 env 自适应（生产壳默认 3091/3090
            // 与文件默认一致，显式注入=同源双壳下端口语义显式化）。
            argv.add("AY_SELF_PANEL_PORT=" + GuestSetup.PANEL_PORT);
            argv.add("AY_SELF_ENGINE_PORT=" + GuestSetup.ENGINE_PORT);
            argv.add("/bin/sh");
            argv.add("-c");
            // vc53【死锁根修·b 拓扑拆分】：面板只管 HTTP，绝不 spawn 引擎。
            // 依据（解剖报告 2026-11-30T01:48Z + 考古）：vc52 现场 proot ptrace 事件循环
            // lost-wakeup 死锁（tracer 15877 全线程停摆→tracee 舰队跟随冻死，40+ 分钟
            // 无自愈），直接扳机=旧引擎 proot 自退后面板 python 经 /api/start(_self_engine_
            // start) 在面板 proot 内 spawn 引擎 node（"proot→子进程再 fork"的 ptrace 事件
            // 路径）。考古结论：①修法 a 判死——libproot 5.1.107.102 --help 全参数实测无一
            // ptrace 开关（机制本体即 ptrace，无参数可绕）；②官方 DSH-Go 已把默认拉起换成
            // libtawcroot.so（seccomp+SIGSYS 路径翻译，无 ptrace；TawcrootLaunch.kt），但其
            // 构建链需 NDK+外部 pinned tawc 归档（runtime/tawcroot/build.py），本环境不可得，
            // vc53 不引入。因此根修落在拓扑：面板 proot 内 python 只跑 launcher.py（HTTP
            // 管理面），引擎只由 APP 侧 startPanel/start() 独立 proot 链拉起；面板 /api/start
            // 的 SELF spawn 链同步拆除（launcher.py vc53 配套改动）。附带收益=拓扑不再合并
            // （3090/3091 各归各 proot，vc52 冻结连带面消除）。
            argv.add("cd /root/workspace/aiyayi-launcher && exec " + pyBin
                    + " launcher.py >> launcher.out 2>&1");
            ProcessBuilder pb = new ProcessBuilder(argv);
            pb.redirectErrorStream(true);
            pb.environment().clear();
            pb.environment().put("PATH", "/system/bin:/system/xbin");
            pb.environment().put("HOME", filesPath);
            pb.environment().put("TMPDIR", new File(filesDir, "proot-tmp").getAbsolutePath());
            pb.environment().put("PROOT_LOADER", filesPath + "/" + RuntimeExtractor.BIN_DIR + "/libproot-loader.so");
            pb.environment().put("PROOT_TMP_DIR", new File(filesDir, "proot-tmp").getAbsolutePath());
            pb.environment().put("PROOT_L2S_DIR", rootfsPath + "/root/.l2s");
            pb.environment().put("LD_LIBRARY_PATH", filesPath + "/" + RuntimeExtractor.BIN_DIR);
            final Process pp = pb.start();
            // 排水线程：stdout 进 EngineLog（launcher.out 同时在 guest 内落盘，双取证）
            final Thread drain = new Thread(new Runnable() { @Override public void run() {
                try {
                    java.io.BufferedReader r = new java.io.BufferedReader(
                            new java.io.InputStreamReader(pp.getInputStream()));
                    String line;
                    while ((line = r.readLine()) != null) EngineLog.append(ctx, "[panel] " + line);
                } catch (Throwable ignore) {}
            } }, "aiyayi-panel-proot-drain");
            drain.setDaemon(true);
            drain.start();
            // 3s 存活确认（对齐 ②b 口径）
            Thread.sleep(3000);
            boolean up = false;
            try {
                java.net.Socket s = new java.net.Socket();
                s.connect(new java.net.InetSocketAddress("127.0.0.1", 3091), 1500);
                s.close();
                up = true;
            } catch (Exception ignore) {}
            EngineLog.append(ctx, "[panel] vc53 独立 proot 拉起 " + (up ? "OK（3s TCP 3091 确认）" : "未确认（3091 不通；②b/⑥通道取证）"));
            // vc53 c)：看门狗生命周期挂钩——拉起确认即启动；未确认也启动（窗口计在途），
            // 启动失败路径（异常 return false 前）已由 catch 块 notePanelStartFailed 收口。
            if (up) PanelWatchdog.notePanelUp(ctx);
            else PanelWatchdog.notePanelStartFailed(ctx);
            return up;
        } catch (Throwable t) {
            EngineLog.append(ctx, "[panel] vc52 独立拉起失败（不挡引擎）: "
                    + t.getClass().getSimpleName() + ": " + t.getMessage());
            PanelWatchdog.notePanelStartFailed(ctx); // vc53 c)：失败路径也让看门狗接管判定
            return false;
        }
    }

    /** vc52 ①：清自家 uid 的孤儿面板 python（判据见 startPanel ⓪；只 SIGTERM，非 3080/非他家）。
     *  vc53 c)：改包内可见——PanelWatchdog.restartPanel 复用同一判据收尸。 */
    static void reapOrphanPanelProcs(Context ctx) {
        int killed = 0;
        try {
            File procDir = new File("/proc");
            String[] pids = procDir.list();
            if (pids == null) return;
            for (String p : pids) {
                if (!p.matches("\\d+")) continue;
                try {
                    byte[] cb = java.nio.file.Files.readAllBytes(new File("/proc/" + p + "/cmdline").toPath());
                    String cmd = new String(cb, "UTF-8");
                    if (!cmd.contains("launcher.py")) continue;
                    byte[] eb;
                    try {
                        eb = java.nio.file.Files.readAllBytes(new File("/proc/" + p + "/environ").toPath());
                    } catch (Throwable perm) {
                        continue; // 非自家 uid（如 DSH-Go 的 3081）读不到 environ=豁免，绝不碰
                    }
                    if (!new String(eb, "UTF-8").contains("AY_SELF_MODE=1")) continue;
                    android.system.Os.kill(Integer.parseInt(p), android.system.OsConstants.SIGTERM);
                    killed++;
                } catch (Throwable ignore) {}
            }
        } catch (Throwable ignore) {}
        if (killed > 0) {
            try { Thread.sleep(500); } catch (InterruptedException ie) { }
            EngineLog.append(ctx, "[panel] 孤儿面板清理: " + killed + " (自家 uid+AY_SELF_MODE 判据)");
        }
    }

    /** vc52 ①：面板 config.json 生成（宿主侧 panel/ 目录；键对齐 GuestSetup.deployLauncher）。 */
    private static void writePanelConfig(File dst) {
        try {
            org.json.JSONObject cfg = new org.json.JSONObject();
            cfg.put("engine_cmd", "");
            cfg.put("instance_port", ENGINE_PORT);
            cfg.put("panel_port", Integer.parseInt(GuestSetup.PANEL_PORT));
            cfg.put("dsh_url", "http://127.0.0.1:" + ENGINE_PORT);
            cfg.put("exec_enabled", false);
            cfg.put("env_whitelist", new org.json.JSONArray(
                    new String[]{"LANG", "PATH", "HOME", "TERM", "TMPDIR", "DSH_HOME"}));
            cfg.put("env", new org.json.JSONObject());
            cfg.put("show_official_tab", false);
            cfg.put("remote_hosts", new org.json.JSONArray());
            GuestSetup.writeFile(dst, cfg.toString() + "\n", false);
        } catch (Exception ignore) {}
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
        publishTokenSnapshot(); // vc128(ANR锁病修复)：失败收尾同步清快照
    }

    public static File rootfsDir(Context ctx) {
        return new File(ctx.getFilesDir(), RuntimeExtractor.RUNTIME_DIR + "/" + RuntimeExtractor.ROOTFS_DIR);
    }

    // ==================== vc56 ①【真升级通道】一次性 proot 执行件 ====================
    // 用途：引擎 npm 升级（node_modules 原子备份→一次性 proot 跑 npm install→版本校验→
    // 失败回滚）与 vc56 ②整包下载文件的 sha256 校验/备份脚本等 rootfs 内动作。
    // 架构依据（vc53 死锁根修结论）：面板 proot 内 python 绝不 spawn 引擎/node；npm 动作
    // 由 APP 侧经独立一次性 proot 执行（拓扑与面板 proot 分离，APP 进程生命周期收口）。
    // 环境口径与 start() 引擎 argv 同款（env -i 白名单+proot 五件套），但用 /bin/sh -c
    // 直接执行（不碰 /usr/local/bin/dsh、不写 pidfile、不占 3090）。
    // 红线自查：目标只指向自家 rootfs 内路径（rootfsDir 下），零宿主写、零 3080/3081/3082。

    /** 一次性 proot 执行结果。 */
    public static final class ProotResult {
        public int exitCode = -1;
        public String output = "";     // stdout+stderr 合流（尾部 8KB）
        public boolean timedOut = false;
    }

    /**
     * vc116：npm install 段逐行回调钩子（李浩要"解析段实时滚包名"）。
     * drain 线程每读一行就调（零开销其他调用：监听器自行过滤非 http fetch 行）。
     * 监听器需线程安全——drain 是后台线程，触发方用 runOnUiThread 落 UI。
     */
    public interface NpmLineHook {
        void onNpmLine(String line);
    }

    private static volatile NpmLineHook s_npmLineHook = null;
    public static void setNpmLineHook(NpmLineHook h) { s_npmLineHook = h; }
    public static void clearNpmLineHook() { s_npmLineHook = null; }

    /**
     * vc85 ⑦：TTS 桥拉起钩子（PanelWatchdog 副盯 52123 判死后调）。
     * 经一次性 proot 跑 rootfs 内 launcher.py --tts-heal（幂等：桥活零动作、哨兵
     * 2min 防抖、缺包走 vc85 ⑧ pip 兜底——全在脚本内）；后台异步不阻塞看门狗线程。
     * 铺位=GuestSetup.deployLauncher 正位 rootfs/root/workspace/aiyayi-launcher/launcher.py。
     * @return 是否成功把钩子命令发出去（不保证桥起来；起来与否由看门狗下轮复探）
     */
    public static boolean runRootfsTtsHeal(Context ctx) {
        try {
            File script = new File(rootfsDir(ctx), "root/workspace/aiyayi-launcher/launcher.py");
            if (!script.isFile()) return false;
            final Context ctxF = ctx;
            final String cmd = "/usr/local/bin/python3 "
                    + "/root/workspace/aiyayi-launcher/launcher.py --tts-heal";
            new Thread(new Runnable() { @Override public void run() {
                try {
                    ProotResult r = runInProot(ctxF, cmd, 60_000L);
                    // vc86 主修：尾 200→800——K20 三轮实测 traceback 尾恰好占满 200 窗，
                    // "TTS 兜底" pip 报告行（在 traceback 之前打印）被切出窗外，
                    // 补装跑没跑/成没成现场不可见=观测黑洞。800 覆盖 heal 链全部打印。
                    String tail = (r.output == null ? "" : r.output.replace("\n", " | "));
                    if (tail.length() > 800) tail = tail.substring(tail.length() - 800);
                    EngineLog.append(ctxF, "[vc85⑦] TTS 拉起钩子 proot rc=" + r.exitCode
                            + (r.timedOut ? " (timeout)" : "") + " out=" + tail);
                } catch (Throwable t) {
                    EngineLog.append(ctxF, "[vc85⑦] TTS 拉起钩子异常: " + t.getClass().getSimpleName());
                }
            } }, "tts-heal").start();
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * 2026-12-22：ASR 服务拉起钩子（PanelWatchdog 副盯 8737 判死后调）。
     * 经一次性 proot 跑 rootfs 内 launcher.py --asr-heal（幂等：/health 通零动作、
     * 哨兵防抖、脚本存在性检查——全在脚本内）；后台异步不阻塞看门狗线程。
     * 铺位=GuestSetup.deployLauncher 正位 rootfs/root/workspace/aiyayi-launcher/launcher.py。
     * @return 是否成功把钩子命令发出去（不保证服务起来；起来与否由看门狗下轮复探）
     */
    public static boolean runRootfsAsrHeal(Context ctx) {
        try {
            File script = new File(rootfsDir(ctx), "root/workspace/aiyayi-launcher/launcher.py");
            if (!script.isFile()) return false;
            final Context ctxF = ctx;
            final String cmd = "/usr/local/bin/python3 "
                    + "/root/workspace/aiyayi-launcher/launcher.py --asr-heal";
            new Thread(new Runnable() { @Override public void run() {
                try {
                    ProotResult r = runInProot(ctxF, cmd, 60_000L);
                    // ASR heal 链打印：幂等命中/拉起结果/秒死日志尾，全部进 EngineLog 可溯。
                    String tail = (r.output == null ? "" : r.output.replace("\n", " | "));
                    if (tail.length() > 800) tail = tail.substring(tail.length() - 800);
                    EngineLog.append(ctxF, "[asr-heal] ASR 拉起钩子 proot rc=" + r.exitCode
                            + (r.timedOut ? " (timeout)" : "") + " out=" + tail);
                } catch (Throwable t) {
                    EngineLog.append(ctxF, "[asr-heal] ASR 拉起钩子异常: " + t.getClass().getSimpleName());
                }
            } }, "asr-heal").start();
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * 在自家 rootfs 的一次性 proot 里执行 shell 命令（阻塞，可超时）。
     * @param timeoutMs 超时毫秒；超时后进程组被销毁（proot --kill-on-exit 收口）
     */
    public static ProotResult runInProot(Context ctx, String shellCmd, long timeoutMs) throws Exception {
        File filesDir = ctx.getFilesDir();
        File rootfs = rootfsDir(ctx);
        File bin = new File(filesDir, RuntimeExtractor.BIN_DIR);
        String nativeLib = bin.getAbsolutePath();
        String rootfsPath = rootfs.getAbsolutePath();
        String tmp = new File(filesDir, "proot-tmp").getAbsolutePath();
        tmpDir(tmp);
        List<String> argv = new ArrayList<>();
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
        // selftest 变体（vc58/59 增量参照）：bind 手机存储整层——记忆库/插件热挂载目录
        // /sdcard/1/dsh 客体直读（12-01 台账五刀之②实测口径）。
        bind(argv, "/sdcard");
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
        argv.add("TZ=Asia/Shanghai");
        argv.add("pnpm_config_registry=https://registry.npmmirror.com/");
        argv.add("UV_USE_IO_URING=0");
        argv.add("NARB_DISABLE_NATIVE_CACHE=1");
        argv.add("NODE_OPTIONS=--dns-result-order=ipv4first");
        argv.add("SSH_CONNECTION=1");
        argv.add("/bin/sh");
        argv.add("-c");
        argv.add(shellCmd);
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
        ProotResult r = new ProotResult();
        Process p = pb.start();
        StringBuilder out = new StringBuilder();
        java.io.BufferedReader br = new java.io.BufferedReader(
                new java.io.InputStreamReader(p.getInputStream()));
        final long deadline = System.currentTimeMillis() + timeoutMs;
        // vc58 ②：超时旗（AtomicBoolean 跨 drain/主线程共享，匿名类只吃 final）
        final java.util.concurrent.atomic.AtomicBoolean timedOutFlag =
                new java.util.concurrent.atomic.AtomicBoolean(false);
        final Process pF = p;
        final java.io.BufferedReader brF = br;
        final StringBuilder outF = out;
        Thread drain = new Thread(new Runnable() { @Override public void run() {
            try {
                String line;
                // vc58 ②：逐行循环内不间断查超时——一旦过 deadline 立即走强杀收尾，
                // 绝不信 readLine()（管道有数据就永远不返回=vc57 静默挂死的同型竞态）。
                while ((line = brF.readLine()) != null) {
                    // vc116：npm install 段逐行回调（实时滚包名）；非 install 调用零开销
                    // （s_npmLineHook 为空即跳，监听器内部再过滤非 http fetch 行）。
                    NpmLineHook hookF = s_npmLineHook;
                    if (hookF != null) {
                        try { hookF.onNpmLine(line); } catch (Throwable ignore) { }
                    }
                    synchronized (outF) {
                        if (outF.length() > 16_000) outF.delete(0, outF.length() - 8_000);
                        outF.append(line).append('\n');
                    }
                    if (!timedOutFlag.get() && System.currentTimeMillis() >= deadline) {
                        finishProotTimeout(ctx, pF, r, deadline);
                        timedOutFlag.set(true);
                    }
                }
            } catch (Throwable ignore) {}
        } }, "vc56-proot-drain");
        drain.setDaemon(true);
        drain.start();
        boolean done = false;
        long nextProgressLog = System.currentTimeMillis() + 30_000;
        while (System.currentTimeMillis() < deadline) {
            try {
                r.exitCode = p.exitValue();
                done = true;
                break;
            } catch (IllegalThreadStateException still) {
                if (System.currentTimeMillis() >= nextProgressLog) { // vc58 ②：挂死必留痕
                    EngineLog.append(ctx, "[vc58] runInProot 进行中已 "
                            + ((System.currentTimeMillis() - deadline + timeoutMs) / 1000)
                            + "s（tail: " + tail(synchronizedOutput(out), 120).replace('\n', ' ') + "）");
                    nextProgressLog = System.currentTimeMillis() + 30_000;
                }
                try { Thread.sleep(300); } catch (InterruptedException ie) { break; }
            }
        }
        if (!done && !timedOutFlag.get()) {
            // vc58 ②：强杀收尾（层层加码）+ join 带时限——绝不无界 waitFor。
            // vc57 静默挂死真身=proot ptrace 冻结时 SIGTERM 杀不动 + waitFor() 无界阻塞，
            // 超时日志没来得及输出线程已永挂。现在：finishProotTimeout 产出日志后才收线程。
            finishProotTimeout(ctx, p, r, deadline);
            timedOutFlag.set(true);
        }
        drain.join(4000);
        synchronized (out) { r.output = out.toString(); }
        return r;
    }

    /** vc58 ②：一次性 proot 超时强杀收尾（层层加码+每步日志，绝不阻塞不抛）。
     *  幂等：r.timedOut 已真=重复调用直接补日志收尾，不重复发信号。 */
    private static void finishProotTimeout(Context ctx, Process p, ProotResult r, long deadline) {
        long waited = System.currentTimeMillis() - (deadline - 1);
        if (!r.timedOut) {
            r.timedOut = true;
            try { p.destroy(); } catch (Exception ignore) {}                       // SIGTERM
        }
        for (int i = 0; i < 5 && procAlive(p); i++) {   // destroy 不保证同步生效，短轮询
            try { Thread.sleep(200); } catch (InterruptedException ie) { break; }
        }
        if (procAlive(p)) { try { p.destroyForcibly(); } catch (Exception ignore) {} } // SIGKILL
        if (procAlive(p)) { // 兜底：反射取 pid 直接 kill -9（ProcessImpl 是隐藏 API，
            // android.jar 无引用——经 getClass() 运行时类反射够得着）
            try {
                java.lang.reflect.Field f = p.getClass().getDeclaredField("pid");
                f.setAccessible(true);
                android.system.Os.kill((int) f.getLong(p), android.system.OsConstants.SIGKILL);
            } catch (Throwable ignore) {}
        }
        EngineLog.append(ctx, "[vc58] runInProot 超时强杀完成（耗时≥" + (waited / 1000)
                + "s，进程" + (procAlive(p) ? "仍存活（孤儿，交给拉起前 reapOrphanProots 收尸）" : "已终止")
                + "）——vc57 挂死修复验证点");
    }

    /** vc58 ②：进程是否仍活着（exitValue 可取=已退出）。 */
    private static boolean procAlive(Process p) {
        try { p.exitValue(); return false; } catch (IllegalThreadStateException alive) { return true; }
    }

    private static String synchronizedOutput(StringBuilder out) {
        synchronized (out) { return out.toString(); }
    }

    // ==================== vc13 fix9：rename 悬案修复四件套帮手 ====================
    // 背景（12-03 15:04 挂账）：三轮升级+一次快修全死在 File.renameTo(node_modules↔
    // .vc56-backup)，报错只有布尔没有 errno——收尸日志根本不存在（"见前置收尸日志"是空话）。
    // 70% 主嫌=java.io renameTo 对 app 私有目录 rootfs/opt/dsh（FUSE/bind 挂载点内）跨挂载
    // 受限或 SELinux 约束；次嫌=EBUSY 句柄占用。本批四刀：①errno 透出 ②升级窗隔离
    // ③退避重试 ④开窗前收尸。只改"换目录"这一条链，不动 npm/停启链。

    /**
     * ①errno 透出：os.rename 直通（同分区原子），失败抛 ErrnoException——
     * errno 数值+错误消息完整带出，不再被 boolean 吞掉。errno 数值表：2=ENOENT
     * （源/目标缺失）、13=EACCES（SELinux/权限）、16=EBUSY、17=EEXIST（目标非空，
     * 跨挂载 rename 的典型报法——由内核把 EXDEV 翻成 EEXIST/ENOTEMPTY）、18=EXDEV
     * （跨文件系统，bind/FUSE 挂载点边界）、39=ENOTEMPTY。
     */
    private static void osRename(File src, File dst) throws Exception {
        try {
            android.system.Os.rename(src.getAbsolutePath(), dst.getAbsolutePath());
        } catch (android.system.ErrnoException e) {
            throw new Exception("rename errno=" + e.errno
                    + " (" + e.getMessage() + ") src=" + src.getAbsolutePath()
                    + " dst=" + dst.getAbsolutePath());
        }
    }

    /**
     * ①+③：rename with errno 透出 + 退避重试（1s/3s/6s/10s，共 5 次尝试）。
     * r11 版只 sleep 1s 重试一次，对"面板 proot 退出句柄释放"窗口不够。EBUSY 类
     * 句柄占用通常在秒级释放，分段退避给足窗口；EEXIST/EXDEV 类挂载边界错误重试
     * 也救不了（恒定失败），靠日志 errno 定性（这正是①的使命）。
     */
    private static void renameWithBackoff(Context ctx, String tag, File src, File dst) throws Exception {
        final long[] BACKOFF_MS = {1000L, 3000L, 6000L, 10000L};
        Exception last = null;
        for (int attempt = 1; attempt <= BACKOFF_MS.length + 1; attempt++) {
            try {
                osRename(src, dst);
                if (attempt > 1) BootLogFeed.log("INFO", "[vc13] " + tag + " rename 第 " + attempt + " 次成功（前次失败已退避重试）");
                return;
            } catch (Exception e) {
                last = e;
                String detail = (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
                if (attempt <= BACKOFF_MS.length) {
                    long wait = BACKOFF_MS[attempt - 1];
                    BootLogFeed.log("WARN", "[vc13] " + tag + " rename 失败（第 " + attempt + "/"
                            + (BACKOFF_MS.length + 1) + " 次）：" + detail + " —— 退避 " + wait + "ms 后重试");
                    try { Thread.sleep(wait); } catch (InterruptedException ie) {
                        Thread.currentThread().interrupt();
                        throw new Exception(tag + " rename 重试被中断：" + detail);
                    }
                }
            }
        }
        throw new Exception(tag + " rename 五连败（1s/3s/6s/10s 退避后仍败）：" + last.getMessage());
    }

    /**
     * ④开窗前收尸：对 node_modules 半残与 .vc56-backup 残留做检查+清理+逐字日志。
     * r11 已有"备份在场→rmrf 清场"，但 rmrf 静默吞错、且不查 nm 半残（既非目录也
     * 非不存在=半残文件/怪形态，rename 目标非空必败）。本函数四种现场全量如实报：
     *   backup无+nm目录=干净（常态）；backup在=上轮失败孤儿，rmrfChecked 清（逐字报错）；
     *   nm半残=报警照走（rename 换入即修复）；双目录同在=最危险（rename 必 EEXIST），
     *   rmrfChecked 备份清场后照走。
     *
     * vc81 ③c【失败语义变更】：残留备份删不掉时不再直接拒绝升级——先试
     * 「换名复用」（rename 成 node_modules.vc56-backup-<ts>，同目录原子 rename
     * 成功率高：23:46:47 实证过），换名后旧备份降级为"陈年底档"，本轮升级照跑；
     * 换名也失败（真的连 rename 都被拒）才抛错拒绝。rmrfChecked 报错但目录实际
     * 消失（exists=false）的形态也放行（Os.unlink 兜底删掉=目的达成）。
     *
     * @return 0=清干净/无残留；1=删不掉但已换名复用（降级放行，语义见上）
     * @throws Exception 删不掉且换名也失败（真拦——万不得已才走这条）
     */
    private static int preUpgradeSweep(Context ctx, File nm, File backup) throws Exception {
        boolean nmDir = nm.isDirectory();
        boolean nmExist = nm.exists();
        boolean bkDir = backup.isDirectory();
        boolean bkExist = backup.exists();
        BootLogFeed.log("INFO", "[vc13] 开窗前收尸检查：node_modules(dir=" + nmDir + ",exist=" + nmExist
                + ") backup(dir=" + bkDir + ",exist=" + bkExist + ")");
        if (nmExist && !nmDir) {
            BootLogFeed.log("WARN", "[vc13] node_modules 半残（存在但非目录=上轮半途残骸）——rename 换入即覆盖，继续");
        }
        if (bkExist) {
            BootLogFeed.stage("[vc13] 残留备份收尸 node_modules.vc56-backup（rmrfChecked 逐字报错）");
            String failDetail = null;
            try {
                RuntimeExtractor.rmrfChecked(backup);
            } catch (Throwable t) {
                // vc81 ③b：rmrfChecked 逐字报错（errno+首个失败路径）——留作换名兜底的判据文案
                failDetail = (t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage());
            }
            if (failDetail == null && !backup.exists()) {
                BootLogFeed.ok("[vc13] 残留备份已清（rmrfChecked 过，932M 级占坑归还）");
                return 0;
            }
            // rmrf 后目录已不在（Os.unlink 兜底删掉）也算清干净——目的达成即放行
            if (!backup.exists()) {
                BootLogFeed.ok("[vc13] 残留备份已清（rmrf 有失败点但目录已不在——Os.unlink 兜底生效）");
                return 0;
            }
            // vc81 ③c：删不掉 → 换名复用（同目录原子 rename；换名成功=本轮升级照跑，
            // 旧备份降级为陈年底档 node_modules.vc56-backup-<ts>）
            String ts = new java.text.SimpleDateFormat("yyyyMMdd-HHmmss", java.util.Locale.US)
                    .format(new java.util.Date());
            File renamed = new File(backup.getParentFile(), backup.getName() + "-" + ts);
            try {
                java.nio.file.Files.move(backup.toPath(), renamed.toPath());
                BootLogFeed.log("WARN", "[vc13] 残留备份删不掉（" + failDetail + "）——已换名复用："
                        + renamed.getName() + "（本轮升级照跑；该旧备份是上轮失败陈档，"
                        + "本轮 npm install 成功后不再清理它，需要可人工取回）");
                EngineLog.append(ctx, "[vc13] 残留备份换名复用成功：" + renamed.getAbsolutePath());
                return 1;
            } catch (Throwable mv) {
                String mvd = (mv.getMessage() == null ? mv.getClass().getSimpleName() : mv.getMessage());
                throw new Exception("[vc13] 残留备份 rmrf 失败（" + failDetail + "）且换名也失败（"
                        + mvd + "）——拒绝继续（真拦：删不掉且换不走）" + backup.getAbsolutePath());
            }
        }
        return 0;
    }

    /**
     * 【第四刀·1.0 独立目录模式最小集④改写件】staging sweep（backport-plan §四判裁）。
     * 原地模式的 preUpgradeSweep 收尸对象是 node_modules.vc56-backup（升级备份占坑）；
     * 独立目录模式（装新目录→验活→切 shim→留旧→清旧，提案原则 c）下形态变了：
     * 上轮失败残局 = staging 目录残留（/opt/dshN-new 半成品 / planb 式 *.bak-* 指针备份）。
     * 纪律不变：逐字报错、如实报残缺形态、失败拒绝继续——只是收尸对象从"备份占坑"
     * 换成"staging 残留"。四件套在独立模式下的去留总表：
     *   ①errno 透出=保留原样（staging→新目录搬移/shim 指针原子换/旧目录清退仍有 rename，
     *     诊断价值不随架构消失，见 osRename()）；
     *   ②退避=降级（EBUSY 主链不再需要——新目录无人持句柄、shim 是小文件；
     *     仅"清退旧目录"可能撞句柄，留一次重试或失败报 errno 人工介入，主链不移植）；
     *   ③隔离=不移植（原则 c 事务里没有"停别人"步骤，独立模式不动活目录）；
     *   ④收尸=本件（staging sweep 改写保留）；升级暂停窗=保留原样（UPGRADE_PAUSE_UNTIL，
     *     独立模式装新目录仍跑 npm install 仍起 proot，reapOrphanProots 误杀风险同在）。
     * 触发时机：1.0 升级事务开窗前调用（对应原地模式的 preUpgradeSweep 位）。
     *
     * @param stagingRoots 候选 staging 残留根（如 /opt/dshN-new、/opt/dshN-new/node_modules 等）
     * @return 实际清掉的残留路径清单（空=干净，常态）
     */
    static java.util.List<String> stagingSweep(Context ctx, File... stagingRoots) {
        java.util.List<String> swept = new java.util.ArrayList<>();
        for (File root : stagingRoots) {
            boolean exist = root.exists();
            boolean dir = root.isDirectory();
            BootLogFeed.log("INFO", "[1.0-staging-sweep] 残留检查：" + root.getAbsolutePath()
                    + "(dir=" + dir + ",exist=" + exist + ")");
            if (!exist) continue;
            if (!dir) {
                // 半残形态：存在但非目录=上轮半途残骸，如实报、删之（文件级残留无递归风险）
                BootLogFeed.log("WARN", "[1.0-staging-sweep] 半残（存在但非目录）——清之");
            }
            try {
                // vc81 ③b：rmrfChecked 逐字报错（errno+失败路径）
                RuntimeExtractor.rmrfChecked(root);
            } catch (Throwable t) {
                throw new IllegalStateException("[1.0-staging-sweep] 收尸失败：" + t.getMessage()
                        + " —— 上轮事务残局，人工处理 " + root.getAbsolutePath());
            }
            if (root.exists()) {
                throw new IllegalStateException("[1.0-staging-sweep] rmrf 后仍在（delete 全静默失败，多见句柄占用/SELinux）"
                        + " —— 拒绝继续 " + root.getAbsolutePath());
            }
            swept.add(root.getAbsolutePath());
            BootLogFeed.ok("[1.0-staging-sweep] 已清：" + root.getAbsolutePath());
        }
        return swept;
    }

    /**
     * ②升级窗隔离：停 3091 面板 proot（自家 uid 同窗句柄的最大嫌疑源）。
     * reapOrphanPanelProcs 判据=cmdline 含 launcher.py 且 environ 含 AY_SELF_MODE=1
     * （只 SIGTERM 自家面板，3081 宿主面板别的 uid 天然豁免）。面板死了看门狗
     * decide() 走"进程消失=SKIP"分支不会中途拉回（PanelWatchdog 现行判定核语义）。
     * 升级窗收口后由 EngineManager.start() 的 panelBoot 并行线程自动带回来。
     */
    /**
     * vc13 ②：升级窗隔离面板 proot。
     * vc82 注：调用点已全部摘除（杀面板=进度卡无渲染载体，真机无进度条根因③）；
     * 方法保留作应急手动件（排障时可从断点/临时调用触发），不再进常规链。
     */
    @SuppressWarnings("unused")
    private static void quarantinePanelForUpgrade(Context ctx) {
        try {
            BootLogFeed.stage("[vc13] 升级窗隔离：停 3091 面板 proot（同 uid 句柄占用嫌疑源）");
            reapOrphanPanelProcs(ctx);
            // 补刀确认：SIGTERM 后最多等 4s 让 proot 收口（含 python 子进程退出）
            long deadline = System.currentTimeMillis() + 4000L;
            while (System.currentTimeMillis() < deadline && panelProcAliveQuick()) {
                try { Thread.sleep(400); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); break; }
            }
            if (panelProcAliveQuick()) {
                // 还活着=SIGTERM 没收口（proot 容忍 SIGTERM 的形态），升级窗强杀
                BootLogFeed.log("WARN", "[vc13] 面板 SIGTERM 4s 未收口，升级窗内强杀（SIGKILL，自家 uid 判据同）");
                forceKillPanelSelfMode();
            } else {
                BootLogFeed.ok("[vc13] 面板 proot 已隔离（引擎重拉时 startPanel 并行链自动带回）");
            }
        } catch (Throwable t) {
            // 隔离失败不挡升级（面板本就不该占 node_modules 句柄，隔离是排嫌疑）——如实报
            BootLogFeed.log("WARN", "[vc13] 面板隔离跳过：" + t.getClass().getSimpleName()
                    + (t.getMessage() == null ? "" : ": " + t.getMessage()));
        }
    }

    /** 面板进程存活快查（reapOrphanPanelProcs 同判据：launcher.py cmdline+AY_SELF_MODE=1）。 */
    private static boolean panelProcAliveQuick() {
        try {
            String[] pids = new File("/proc").list();
            if (pids == null) return false;
            for (String p : pids) {
                if (!p.matches("\\d+")) continue;
                try {
                    byte[] cb = java.nio.file.Files.readAllBytes(new File("/proc/" + p + "/cmdline").toPath());
                    if (!new String(cb, "UTF-8").contains("launcher.py")) continue;
                    byte[] eb;
                    try { eb = java.nio.file.Files.readAllBytes(new File("/proc/" + p + "/environ").toPath()); }
                    catch (Throwable perm) { continue; } // 非自家 uid=豁免（如 3081）
                    if (new String(eb, "UTF-8").contains("AY_SELF_MODE=1")) return true;
                } catch (Throwable ignore) {}
            }
        } catch (Throwable ignore) {}
        return false;
    }

    /** SIGKILL 收尾（panelProcAliveQuick 同判据；只碰自家 AY_SELF_MODE 面板）。 */
    private static void forceKillPanelSelfMode() {
        try {
            String[] pids = new File("/proc").list();
            if (pids == null) return;
            for (String p : pids) {
                if (!p.matches("\\d+")) continue;
                try {
                    byte[] cb = java.nio.file.Files.readAllBytes(new File("/proc/" + p + "/cmdline").toPath());
                    if (!new String(cb, "UTF-8").contains("launcher.py")) continue;
                    byte[] eb;
                    try { eb = java.nio.file.Files.readAllBytes(new File("/proc/" + p + "/environ").toPath()); }
                    catch (Throwable perm) { continue; }
                    if (new String(eb, "UTF-8").contains("AY_SELF_MODE=1")) {
                        android.system.Os.kill(Integer.parseInt(p), android.system.OsConstants.SIGKILL);
                    }
                } catch (Throwable ignore) {}
            }
        } catch (Throwable ignore) {}
    }

    /**
     * vc13 fix9：npm in-place 升级/还原公共链——"四件套换目录"单点实现。
     * 调用前提：升级暂停窗已由外层（upgradeEngineNpm/rollbackNodeModules）开好。
     * 顺序（vc81 ③a 重排，依据 vc80 诊断报告 §五：引擎活着时删 node_modules=句柄占用
     * 头号嫌疑；07:56 实锤引擎已死仍删不掉=另有占用源，proot 孤儿/看门狗链是候选——
     * 故停引擎后再补一轮孤儿清扫）：
     *   ②面板隔离 → ①停引擎（提前——旧序在收尸后） → ⑤reapOrphanProots（新补，
     *     清攥着 node_modules 句柄的 proot 残留；升级暂停窗内本方法自带豁免，
     *     故显式 bypassPause=true 才清得动） → ④收尸 → ①+③ rename（errno+退避）。
     * 任意 rename 失败的异常消息直接含 errno 数值+路径（①的使命：下次再败，
     * 一行日志定罪，不再盲修）。
     *
     * @param forward true=node_modules → .vc56-backup（升级备份向）；false=反向（还原向）
     * @param stopEngineFirst true=换目录前先停引擎（升级备份向）；false=引擎已死不重复停（还原向）
     */
    private static void upgradeInPlace(Context ctx, File nm, File backup,
                                       String tag, boolean forward, boolean stopEngineFirst) throws Exception {
        // ②升级窗隔离（3091 面板 proot=同 uid 句柄最大嫌疑）
        // vc82 摘除：隔离把面板 proot 杀掉，npm install 全程（1-10 分钟）面板不在服——
        // 前端就算拿到锁态+bootlog 也没有渲染载体（真机无进度条根因③）。句柄嫌疑改由
        // 既有三层兜：①引擎先停（本方法下一步）②孤儿清扫③rename 分段退避；
        // 面板 python 绝不 open node_modules 下的文件（launcher.py 全代码无此路径）。
        // 升级收尾 startEngineAndPanel 常态并行链自动带回面板。
        BootLogFeed.log("INFO", "[vc82] 面板 proot 保留在服（vc13 隔离摘除：杀面板=进度卡无渲染载体，句柄风险由停引擎+退避 rename 兜）");
        // ①停引擎提前（vc81 ③a：先杀持句柄的大头，再动目录树）
        if (stopEngineFirst && isRunning()) {
            BootLogFeed.stage("停引擎（npm 升级前置，vc81 提前到收尸之前）");
            stop(ctx);
            try { Thread.sleep(1500); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); }
        }
        // ⑤孤儿清扫（vc81 ③a 新补：升级暂停窗内 reapOrphanProots 自带豁免，
        //   这里显式带 bypassPause 才清得动 npm 升级现场外的真孤儿）
        reapOrphanProots(ctx, true);
        // ④开窗前收尸（残留备份+半残检查，逐字日志）
        preUpgradeSweep(ctx, nm, backup);
        File src = forward ? nm : backup;
        File dst = forward ? backup : nm;
        String desc = forward ? "node_modules → node_modules.vc56-backup（备份向）"
                              : "node_modules.vc56-backup → node_modules（还原向）";
        // ①+③：errno 透出 + 分段退避（1s/3s/6s/10s）
        renameWithBackoff(ctx, tag, src, dst);
        BootLogFeed.ok("[vc13] " + tag + " 换目录完成：" + desc + "（os.rename 原子）");
    }

    /**
     * vc56 ①：引擎 npm in-place 升级（APP 侧执行件——线上源真升级的核心链）。
     * 流程：停引擎 → node_modules 原子 rename 备份 → 一次性 proot 跑 npm install 定版
     * → package.json 版本校验 → 成功重拉/失败自动回滚（备份 rename 回来）。
     * vc57 热修：引擎目录 opt/dsh2-engine→opt/dsh——launcher rootfs 引擎实包在 /opt/dsh
     * （dsh shim + launcher.py SELF_MODE ENGINE_DIR 同口径），不改会死在「引擎目录异常」。
     * @param target 目标版本（x.y.z[-prerelease]）；调用方已做 engines 预检
     * @return 失败时抛异常（消息含 npm 输出尾部，供 boot_log 取证）
     */
    // ==================== vc58 ①：升级暂停窗（孤儿清理豁免） ====================
    // vc57 案：19:27:50 拉起链前置 reapOrphanProots 疑似误杀 npm 升级 proot（时间窗吻合，
    // FINDINGS 嫌疑高未定罪）。修法=动作侧豁免：upgradeEngineNpm 全程开"暂停窗"
    // （20min 兜底 > npm 600s 超时；finally 必关），窗口内 reapOrphanProots 直接跳过。
    // 为什么不用 pid 白名单：npm proot 的 pid 只在升级线程手里，ps 扫描判归属竞态多；
    // 时间窗是全链互斥的粗护栏（升级时本就不该并发拉起，UI 侧另有 envUpgrading 挡）。
    static volatile long UPGRADE_PAUSE_UNTIL = 0L;   // >0=窗口内（epoch ms），0=常态

    // ==================== vc81 ②：升级窗独占锁（拉起闸） ====================
    // 治「升级窗内拉起→守卫重装 rc.1→升级白做」实锤故障模式（vc79 诊断 §一④：
    // 23:47 用户撞窗拉起把 npm 升级打断；vc80 诊断 §一#1 同案复犯）。
    // UI 禁用（面板侧 api_start 闸）是引导、引擎侧本标志拒绝是保险——两层都有。
    // volatile：升级线程写、拉起线程读；finally 必复位（与 UPGRADE_PAUSE_UNTIL 同点）。
    public static volatile boolean upgradeActive = false;

    /** vc81 ②：升级窗内拉起拒绝话术（三处拉起入口共用，文案一致）。 */
    public static String upgradeBusyMessage() {
        return "引擎升级进行中，请勿拉起（npm install 全程约 1-10 分钟）——升级完成后会自动重拉";
    }

    /** 案G③（vc88-r1，李浩 13:27"插件跟引擎一样实时拉取最新"）：dsh-aiyayi 对齐——
     *  盘上 profiles/web 版本 vs npm latest，缺/落后即 proot npm install dsh-aiyayi@latest
     *  （一次性 proot，npmmirror）。离线（latest==null）跳过；失败不挡拉起（守卫链
     *  pnpm install 按 latest 声明兜底）。返回摘要串（落 boot-log）。 */
    public static String alignDshAiyayi(Context ctx, File rootfs, String latest) {
        try {
            if (latest == null) return "离线跳过";
            File pkg = new File(rootfs, "root/.dsh-launch/profiles/web/node_modules/dsh-aiyayi/package.json");
            String local = null;
            try {
                org.json.JSONObject j = new org.json.JSONObject(
                        new String(java.nio.file.Files.readAllBytes(pkg.toPath()), "UTF-8"));
                local = j.optString("version", null);
            } catch (Exception ignore) {}
            boolean need = (local == null)
                    || MainActivity.compareNpmVersions(local, latest) == -1;
            if (!need) return "已是latest(" + local + ")";
            BootLogFeed.stage("[案G] dsh-aiyayi 落后即升（盘上=" + (local == null ? "缺" : local)
                    + " / latest=" + latest + "）");
            // vc112：缓存落用户存储 /sdcard/aiyayi/npm-cache/（清数据/重装后仍在，重装不再重下）。
            // mkdir 用分号不阻断主链；目录首次用前确保存在（npm 不自动建 --cache 父目录）。
            ProotResult r = runInProot(ctx,
                    "mkdir -p /sdcard/aiyayi/npm-cache 2>/dev/null ; "
                            // 插件源对齐+新鲜元数据（12-19 坐实）：--prefer-offline 优先吃 stale
                            // 缓存（packument 冻结 12-18 21:24，官方已 rev120/latest 1.32.7，
                            // 落盘却按缓存 1.32.5）。改法=install 前先 npm view --prefer-online
                            // 取官方 latest，拿到明确版本再 install @<TGT>（无 --prefer-offline）。
                            + "V=$(npm view dsh-aiyayi dist-tags.latest --registry=https://registry.npmjs.org --prefer-online 2>/dev/null)"
                            + " && TGT=${V:-latest} || TGT=latest ; "
                            + "echo '[caseG] resolved dsh-aiyayi target:' \"$TGT\" ; "
                            + "cd /root/.dsh-launch/profiles/web && npm install dsh-aiyayi@\"$TGT\""
                            + " --cache /sdcard/aiyayi/npm-cache/"
                            + " --registry=https://registry.npmjs.org --no-audit --no-fund --timing --loglevel http 2>&1",
                    300_000);
            String got = null;
            try {
                org.json.JSONObject j2 = new org.json.JSONObject(
                        new String(java.nio.file.Files.readAllBytes(pkg.toPath()), "UTF-8"));
                got = j2.optString("version", null);
            } catch (Exception ignore) {}
            BootLogFeed.ok("[案G] dsh-aiyayi 对齐完成 → " + (got == null ? "校验失败(守卫链兜底)" : got));
            return "升→" + (got == null ? "失败(兜底)" : got);
        } catch (Throwable t) {
            BootLogFeed.fail("[案G] dsh-aiyayi 对齐异常（不挡拉起）：" + t.getMessage());
            return "异常(不挡)";
        }
    }

    public static void upgradeEngineNpm(Context ctx, File rootfs, String target) throws Exception {
        File engineDir = new File(rootfs, "opt/dsh");
        File nm = new File(engineDir, "node_modules");
        File backup = new File(engineDir, "node_modules.vc56-backup");
        // 案5②（引擎解耦·全新安装）：清引擎 base 后 /opt/dsh 可能整个不存在——
        // 落最小骨架（package.json）让 npm install 有落位目录；硬闸「rootfs 资产不完整」
        // 改为自愈补建（引擎目录缺失不再是升级/安装前置失败面）。
        if (!engineDir.isDirectory()) {
            //noinspection ResultOfMethodCallIgnored
            engineDir.mkdirs();
            try {
                java.io.PrintStream ps = new java.io.PrintStream(
                        new java.io.FileOutputStream(new File(engineDir, "package.json")));
                ps.print("{\"name\":\"dsh-engine\",\"private\":true,"
                        + "\"dependencies\":{\"@deepseek-ai/dsh\":\"*\"}}");
                ps.close();
            } catch (Throwable ignore) {}
            EngineLog.append(ctx, "[案5] /opt/dsh 缺失（清引擎 base）——已落最小骨架 package.json，npm install 从零装");
        }
        EngineLog.append(ctx, "[vc56] 引擎 npm 升级开始 target=" + target
                + " engineDir=" + engineDir.getAbsolutePath());
        if (!engineDir.isDirectory() || !new File(engineDir, "package.json").isFile()) {
            throw new Exception("引擎目录异常（/opt/dsh 无 package.json）——rootfs 资产不完整，拒绝升级");
        }
        // vc81 ②：升级独占锁开（内存标志挡 APP 侧拉起链 + rootfs 账本挡面板 /api/start）
        upgradeActive = true;
        writeUpgradeLockLedger(ctx, target);
        // vc58 ①：开窗（20min 兜底 > npm 600s 超时；成败 finally 都收窗）
        UPGRADE_PAUSE_UNTIL = System.currentTimeMillis() + 20 * 60_000L;
        EngineLog.append(ctx, "[vc58] 升级暂停窗开启（拉起前孤儿清理豁免，20min 兜底）");
        try {
            // vc81 ③a：四件套顺序重排——停引擎提前到收尸之前（旧序：面板隔离→收尸→停引擎，
            // 引擎活着时删 node_modules=句柄占用头号嫌疑；新序：面板隔离→停引擎→孤儿清扫→收尸→rename）。
            // vc13 ①+③：备份向 rename（errno+退避）在 upgradeInPlace 内部完成。
            // vc84 ②骨架态旁路：base 职责重划后 /opt/dsh 只有 package.json+lock（无 node_modules）
            // ——旧链第一步 rename nm→backup 对缺失源 ENOENT 五连退避（1+3+6+10s）必炸。
            // 骨架态（nm 下无 dsh package.json）跳过备份 rename 直接 npm install 定版；
            // 失败无备份可回滚——rmrf 半残树+落 .mig-pending 守卫标志（下次拉起重试路）。
            boolean skeleton = !new File(nm, "@deepseek-ai/dsh/package.json").isFile();
            if (skeleton) {
                BootLogFeed.log("INFO", "[vc84] 骨架态（/opt/dsh 无 node_modules）——跳过备份 rename，"
                        + "npm install 直接定版（失败清残骸+落守卫标志留重试路）");
                if (isRunning()) {
                    BootLogFeed.stage("停引擎（骨架态安装前置，vc81 口径）");
                    stop(ctx);
                    try { Thread.sleep(1500); } catch (InterruptedException ie) {
                        Thread.currentThread().interrupt();
                    }
                }
                reapOrphanProots(ctx, true);
            } else {
                upgradeInPlace(ctx, nm, backup, "升级备份", true, true);
            }
            // vc112：tgz 显式种子落用户存储 /sdcard/aiyayi/engine-pkgs/（跨设备可传、可保底）。
            // npm pack --pack-destination 直接出包到目标目录（npm 7+ 支持、自动建父目录，
            // 默认包名 deepseek-ai-dsh-<target>.tgz 自带版本号便于识别）。种子是保底非主链：
            // 单独 proot 跑、mkdir 用 && 串联、失败只记日志绝不阻断主安装（主链 npm install 照常）。
            String seedDir = "/sdcard/aiyayi/engine-pkgs";
            String seedFile = "deepseek-ai-dsh-" + target + ".tgz";
            BootLogFeed.stage("下载 tgz 种子 @deepseek-ai/dsh@" + target + " → " + seedDir);
            try {
                ProotResult sr = runInProot(ctx,
                        "mkdir -p " + seedDir
                                + " && cd /opt/dsh && npm pack @deepseek-ai/dsh@" + target
                                + " --pack-destination " + seedDir
                                + " --cache /sdcard/aiyayi/npm-cache/"
                                + " --registry=https://registry.npmmirror.com 2>&1"
                                + " ; ls -l " + seedDir + "/" + seedFile + " 2>&1",
                        300_000);
                EngineLog.append(ctx, "[vc112] tgz 种子下载 exitCode=" + sr.exitCode + " "
                        + "file=" + seedDir + "/" + seedFile + " out=" + tail(sr.output, 300));
                // hotfix（2026-12-25）：旧版只 try/catch 不看 exitCode——npm pack 失败
                // （rc≠0、文件没下成）也报「种子就位」假 OK。真就位=rc==0 且目标文件存在，
                // 否则走失败分支（保底件，绝不阻断主安装）。
                java.io.File seedF = new java.io.File(seedDir, seedFile);
                if (sr.exitCode == 0 && seedF.isFile() && seedF.length() > 0) {
                    BootLogFeed.ok("[vc112] tgz 种子就位 " + seedDir + "/" + seedFile);
                } else {
                    EngineLog.append(ctx, "[vc112] tgz 种子未就位（exitCode=" + sr.exitCode
                            + "，fileExists=" + seedF.isFile() + " size=" + seedF.length()
                            + "）——不阻断主安装，主链 npm install 照常");
                    BootLogFeed.fail("[vc112] tgz 种子未就位（不阻断主安装，主链 npm install 照常）");
                }
            } catch (Throwable t) {
                // 种子是保底，主链照跑；失败只记日志，绝不阻断引擎安装。
                EngineLog.append(ctx, "[vc112] tgz 种子下载失败（不阻断主安装）：" + t.getMessage());
                BootLogFeed.fail("[vc112] tgz 种子下载失败（不阻断主安装，主链 npm install 照常）");
            }
            // ③ 一次性 proot 跑 npm install（定版，npmmirror 源——手机直连国内镜像）
            BootLogFeed.stage("npm install @deepseek-ai/dsh@" + target + "（一次性 proot）");
            // vc112：两条 npm install 共用同一缓存 /sdcard/aiyayi/npm-cache/（@deepseek-ai/dsh
            // 与 dsh-aiyayi 依赖链内容寻址共用同一缓存省空间，且重装/清数据后缓存仍在）。
            // 目录首次用前 mkdir 确保存在（npm 不自动建 --cache 父目录）。
            // 案G②（vc88-r1，李浩 13:27 定调"插件跟引擎一样实时拉取最新"）：同一 npm
            // 会话串行第二段——profiles/web 装/升 dsh-aiyayi@latest（插件与引擎同 latest
            // 同时机一次带出，新机不再吃 base 钉版旧件）。第二段失败不挡引擎定版
            // （守卫链 pnpm install 兜底重试）。
            ProotResult r = runInProot(ctx,
                    "mkdir -p /sdcard/aiyayi/npm-cache 2>/dev/null ; "
                            // 换代修复（与自测壳 0.4.89 同款，12-19 ETARGET 坐实）：引擎段先 npmmirror，
                            // 镜像查无该版本（同步滞后/缺 prerelease）时回退官方 registry.npmjs.org。
                            // 大包仍优先国内镜像，只在镜像装不出时走官方；回退也失败才整体失败。
                            + "(cd /opt/dsh && npm install @deepseek-ai/dsh@" + target
                            + " --cache /sdcard/aiyayi/npm-cache/"
                            + " --registry=https://registry.npmmirror.com --no-audit --no-fund --prefer-offline --timing --loglevel http 2>&1)"
                            + " || (echo '[caseG] 镜像查无该版本（可能同步滞后），回退官方源 registry.npmjs.org 重试' ; "
                            + "cd /opt/dsh && npm install @deepseek-ai/dsh@" + target
                            + " --cache /sdcard/aiyayi/npm-cache/"
                            + " --registry=https://registry.npmjs.org --no-audit --no-fund --timing --loglevel http 2>&1)"
                            + " ; echo '[caseG] profile deps:' ; "
                            // 插件源对齐+新鲜元数据（12-19 坐实）：--prefer-offline 优先吃 stale 缓存。
                            // 改法=先 npm view --prefer-online 取官方 latest，拿到明确版本再 install @<TGT>。
                            + "V=$(npm view dsh-aiyayi dist-tags.latest --registry=https://registry.npmjs.org --prefer-online 2>/dev/null)"
                            + " && TGT=${V:-latest} || TGT=latest ; "
                            + "echo '[caseG] resolved dsh-aiyayi target:' \"$TGT\" ; "
                            + "cd /root/.dsh-launch/profiles/web && npm install dsh-aiyayi@\"$TGT\""
                            + " --cache /sdcard/aiyayi/npm-cache/"
                            + " --registry=https://registry.npmjs.org --no-audit --no-fund --timing --loglevel http 2>&1"
                            + " || echo '[caseG] dsh-aiyayi npm install 失败（守卫链兜底重试）'",
                    600_000);
            if (r.timedOut) throw new Exception("npm install 超时（600s）——网络慢/镜像抖动，已中止");
            // ④ 版本校验（package.json 实读，不信 npm 退出码）
            File pkg = new File(nm, "@deepseek-ai/dsh/package.json");
            String got = null;
            try {
                org.json.JSONObject j = new org.json.JSONObject(
                        new String(java.nio.file.Files.readAllBytes(pkg.toPath()), "UTF-8"));
                got = j.optString("version", null);
            } catch (Exception ignore) {}
            if (!target.equals(got)) {
                throw new Exception("npm install 后版本校验失败：expect=" + target + " got=" + got
                        + "（npm 输出尾: " + tail(r.output, 400) + "）");
            }
            // ⑤ 成功：备份清理 + 账本落盘
            rmrfQuiet(backup);
            NpmLedger.write(ctx, target, null);
            EngineLog.append(ctx, "[vc56] 引擎 npm 升级完成 " + target);
            BootLogFeed.ok("[vc56] 引擎 npm 升级完成 " + target + "（版本校验过）");
            applyCredPatchIfNeeded(ctx, rootfs); // cred-patch 20261222：npm 定版装完即补（幂等，rc.4→修复版）
            replayAuthTokenCapPatchIfNeeded(ctx, rootfs); // vc137：npm 重装必冲本地热修——装完立即重放封顶补丁（stock md5 闸）
        } catch (Exception e) {
            // 回滚：备份 rename 回来（原子、秒级）
            BootLogFeed.fail("[vc56] 升级失败，自动回滚: " + e.getMessage());
            // vc84 骨架态失败路：无备份可回滚——清半残树+落 .mig-pending 守卫标志（下次拉起重试）
            if (!new File(nm, "@deepseek-ai/dsh/package.json").isFile() && !backup.isDirectory()) {
                BootLogFeed.fail("[vc84] 骨架态安装失败——清半残树+落 .mig-pending（下次拉起守卫重试）");
                try { rmrfQuiet(nm); } catch (Throwable ignore) {}
                try { MigImporter.writeFlagAndHook(ctx.getFilesDir()); } catch (Throwable ignore) {}
                throw e;
            }
            if (backup.isDirectory()) {
                try {
                    rollbackSwap(ctx, nm, backup);
                    EngineLog.append(ctx, "[vc56] 已回滚 node_modules（旧版 " + oldVersionFromBackup(ctx) + "）");
                    BootLogFeed.ok("[vc56] 已回滚到旧版引擎（node_modules 原子还原）");
                } catch (Throwable re) {
                    String rd = (re.getMessage() == null ? re.getClass().getSimpleName() : re.getMessage());
                    EngineLog.append(ctx, "[vc56] 回滚 rename 失败！" + rd + " —— 备份在 node_modules.vc56-backup（人工处理）");
                    BootLogFeed.fail("[vc56] 回滚 rename 失败：" + rd + " —— 备份保留在 /opt/dsh/node_modules.vc56-backup");
                }
            }
            throw e;
        } finally {
            UPGRADE_PAUSE_UNTIL = 0L;
            upgradeActive = false; // vc81 ②：独占锁收（成败都收，与暂停窗同点）
            deleteUpgradeLockLedger(ctx);
            EngineLog.append(ctx, "[vc58] 升级暂停窗关闭（孤儿清理恢复常态）");
        }
    }

    // ==================== vc81 ②：升级锁账本（面板拉起闸数据源） ====================
    // 落 rootfs 内 DSH_HOME（面板 proot 经 panel-ledger bind 可读，env-version.json
    // 同区同惯例）。面板 /api/start SELF_MODE 分支读它：active=true 且 mtime 未超时
    // → 拒绝引导拉起。finally 必删；APP 被杀的残账按 25min mtime 超时自愈（20min 窗上限+5min 余量）。
    private static void writeUpgradeLockLedger(Context ctx, String target) {
        try {
            File home = new File(ctx.getFilesDir(), "runtime/rootfs/root/.dsh-launch");
            if (home.isDirectory() || home.mkdirs()) {
                org.json.JSONObject o = new org.json.JSONObject();
                try {
                    o.put("active", true);
                    o.put("kind", "npm-upgrade");
                    o.put("target", target == null ? "" : target);
                    o.put("ts", new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.US)
                            .format(new java.util.Date()));
                } catch (Exception ignore) {}
                java.io.FileOutputStream fo = new java.io.FileOutputStream(new java.io.File(home, "engine-upgrade-active.json"));
                fo.write(o.toString().getBytes("UTF-8"));
                fo.close();
            }
        } catch (Throwable ignore) {} // 账本失败不挡升级（内存标志仍是主闸）
        // vc82：panel-ledger 镜像落点（面板 proot /root/.dsh-launch bind 实位——vc81 ②
        // 只写 rootfs 树面板读不到，upgrade_lock 恒 false=真机升级进度卡永不显示根因①）。
        try {
            File led = panelLedgerDir();
            if (led != null) {
                org.json.JSONObject o = new org.json.JSONObject();
                try {
                    o.put("active", true);
                    o.put("kind", "npm-upgrade");
                    o.put("target", target == null ? "" : target);
                    o.put("ts", System.currentTimeMillis());
                } catch (Exception ignore) {}
                java.io.FileOutputStream fo = new java.io.FileOutputStream(new java.io.File(led, "engine-upgrade-active.json"));
                fo.write(o.toString().getBytes("UTF-8"));
                fo.close();
            }
        } catch (Throwable ignore) {}
    }

    private static void deleteUpgradeLockLedger(Context ctx) {
        try {
            new File(ctx.getFilesDir(), "runtime/rootfs/root/.dsh-launch/engine-upgrade-active.json").delete();
        } catch (Throwable ignore) {}
        // vc82：同步清 panel-ledger 镜像（vc81 ② 只写 rootfs 树、面板 bind 的是 panel-ledger，
        // 升级窗拉起闸在面板侧形同虚设——写读两端正位后两侧同删，防读侧拿到删侧残留）
        try {
            new File(panelLedgerDir(), "engine-upgrade-active.json").delete();
        } catch (Throwable ignore) {}
    }

    // ==================== vc82：进度账本正位（升级锁/导入进度共用面板可见位） ====================
    // 根因（2026-12-13 实锤）：面板 proot 的 /root/.dsh-launch bind 源=filesDir/panel/
    // panel-ledger/（startPanel bind 段），而 vc81 ② 锁账本写 runtime/rootfs/root/
    // .dsh-launch/（rootfs 树）——两个目录毫无交集，面板 /api/status 的 upgrade_lock
    // 恒 false → 前端进度卡永不显示（李浩真机点升级无进度条的根因，boot-log
    // "vc41 面板热修闸门：跳过覆盖" 是另一独立根因，见 panelHotfixGate）。
    // 修法=双写：rootfs 树落点保留（app 侧自读惯例不破），panel-ledger 加镜像——
    // 面板读 bind 位即得，零新权限零新 bind。
    /** panel-ledger 实位（bind 源；AppCtx 未注入时回 null，调用方静默跳过）。 */
    static File panelLedgerDir() {
        try {
            File d = new File(AppCtx.get().getFilesDir(), "panel/panel-ledger");
            return d.isDirectory() || d.mkdirs() ? d : null;
        } catch (Throwable t) {
            return null;
        }
    }

    /** vc82：本地导入进度账本（/api/import_state 数据源）——active=true 进行中，
     *  收尾写 active=false（面板据 started_ts 算总耗时）。panel-ledger 主落点 +
     *  /sdcard/1/dsh/ 巡检位；mtime>30min 由面板侧兜底判残账（APP 被杀场景）。 */
    public static void writeLocalPackLedger(boolean active, String phase, String note,
                                            long done, long total) {
        org.json.JSONObject o = new org.json.JSONObject();
        try {
            o.put("active", active);
            o.put("kind", "localpack");
            o.put("phase", phase == null ? "" : phase);
            o.put("note", note == null ? "" : note);
            o.put("done", done);
            o.put("total", total);
            o.put("ts", System.currentTimeMillis());
            o.put("started_ts", startedTsHolder());
        } catch (Throwable ignore) {}
        String data = o.toString() + "\n";
        File led = panelLedgerDir();
        if (led != null) {
            try {
                java.io.FileOutputStream fo = new java.io.FileOutputStream(new File(led, "localpack-active.json"));
                fo.write(data.getBytes("UTF-8"));
                fo.close();
            } catch (Throwable ignore) {}
        }
        try {
            java.io.FileOutputStream fo = new java.io.FileOutputStream(new File("/sdcard/1/dsh/localpack-active.json"));
            fo.write(data.getBytes("UTF-8"));
            fo.close();
        } catch (Throwable ignore) {}
    }

    /** 导入开始时刻（epoch ms；0=未知——进程重启后账本只剩 mtime 可依）。 */
    private static volatile long localPackStartedTs = 0;
    static long startedTsHolder() { return localPackStartedTs; }
    static void setLocalPackStartedTs(long ts) { localPackStartedTs = ts; }

    /**
     * vc13 fix9：还原向换目录（升级失败回滚用）。与 preUpgradeSweep 的方向性区别：
     * 这里 node_modules 是"目标清位"（半装残骸必须删，rename 到非空目录=EEXIST/ENOTEMPTY
     * 必败——11:20 快修"双目录在场却 rename 失败"的最简解释），backup 是"还原源"绝不动。
     * rmrfChecked 口径：删除失败带路径逐字报错，不静默。
     */
    private static void rollbackSwap(Context ctx, File nm, File backup) throws Exception {
        if (nm.exists()) {
            BootLogFeed.stage("[vc13] 回滚清位：移除半装 node_modules 残骸（rmrfChecked）");
            try {
                // vc81 ③b：rmrfChecked 逐字报错（errno+失败路径），不再"全静默失败"黑洞
                RuntimeExtractor.rmrfChecked(nm);
            } catch (Throwable t) {
                throw new Exception("[vc13] node_modules 清位失败：" + t.getMessage()
                        + " —— " + nm.getAbsolutePath());
            }
            if (nm.exists()) {
                throw new Exception("[vc13] node_modules 清位后仍在（rmrfChecked 已过但目录在场，多见句柄占用/SELinux）——拒绝继续 "
                        + nm.getAbsolutePath());
            }
            BootLogFeed.ok("[vc13] 半装残骸已清位");
        }
        // ①+③：errno 透出 + 分段退避（backup → nm 还原向）
        renameWithBackoff(ctx, "升级回滚", backup, nm);
    }

    /** 旧版本号取证（回滚后写账本用；读不到返回 null）。 */
    private static String oldVersionFromBackup(Context ctx) {
        try {
            File pkg = new File(rootfsDir(ctx), "opt/dsh/node_modules/@deepseek-ai/dsh/package.json");
            org.json.JSONObject j = new org.json.JSONObject(
                    new String(java.nio.file.Files.readAllBytes(pkg.toPath()), "UTF-8"));
            return j.optString("version", null);
        } catch (Exception e) { return null; }
    }

    /**
     * vc58 ④【快修通道】node_modules.vc56-backup 原子还原（vc57 升级挂死现场专用）。
     * 现场：vc57 升级把 node_modules rename 成备份后挂死在 npm install，引擎 3090 死于
     * ERR_MODULE_NOT_FOUND。本方法=把备份 rename 回 node_modules（引擎回 rc.1 起活），
     * APP 自身文件权限直达，零 proot 零宿主干预。幂等三态：备份在=还原；nm 在+备份无=
     * 幂等回 true；双无=rootfs 资产残缺回 false（如实报，不猜）。
     * @param ctx 环境上下文（日志+停引擎）
     * @return true=已还原或本就完整；false=双目录皆无（资产残缺，需走整包重解包）
     */
    public static boolean rollbackNodeModules(Context ctx) {
        File engineDir = new File(rootfsDir(ctx), "opt/dsh");
        File nm = new File(engineDir, "node_modules");
        File backup = new File(engineDir, "node_modules.vc56-backup");
        EngineLog.append(ctx, "[vc58] 快修通道：node_modules 备份还原检查（backup="
                + backup.isDirectory() + ", nm=" + nm.isDirectory() + "）");
        if (!backup.isDirectory()) {
            if (nm.isDirectory()) {
                EngineLog.append(ctx, "[vc58] node_modules 在位，无需还原（幂等）");
                return true;
            }
            EngineLog.append(ctx, "[vc58] 备份与 node_modules 皆缺——资产残缺，需整包重解包（aiyayi://env-upgrade）");
            return false;
        }
        // vc13 fix9：还原向也走四件套链（开暂停窗→面板隔离→停引擎→rmrfChecked 清位→rename；
        // 收尸方向=rollbackSwap：nm 残骸清位、backup 是还原源绝不动）。
        // vc81 ②：快修还原也占独占锁（还原窗内同样不该并发拉起；账本 kind=rollback）。
        upgradeActive = true;
        writeUpgradeLockLedger(ctx, "rollback");
        UPGRADE_PAUSE_UNTIL = System.currentTimeMillis() + 20 * 60_000L;
        EngineLog.append(ctx, "[vc58] 升级暂停窗开启（快修还原向，20min 兜底）");
        try {
            // vc13 ②：快修还原向隔离面板 proot（11:20 快修 rename 失败案同嫌）
            // vc82 摘除（同 upgradeInPlace 口径）：杀面板=升级窗内进度卡无渲染载体；
            // 句柄风险由停引擎+rmrfChecked 逐字报错兜底。
            // 换文件前先停引擎（node 活着时换 lib/bin.js 是事故源；stop 对死引擎幂等）
            if (isRunning()) {
                BootLogFeed.stage("停引擎（快修还原前置）");
                stop(ctx);
                try { Thread.sleep(1500); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
            }
            // vc81 ③a：还原向同样先清孤儿再动目录（npm 升级 proot 此时未起，无误杀窗口）
            reapOrphanProots(ctx, true);
            rollbackSwap(ctx, nm, backup);
        } catch (Exception e) {
            String d = (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
            EngineLog.append(ctx, "[vc58] 还原失败！" + d + " —— 备份保留在 node_modules.vc56-backup");
            BootLogFeed.fail("[vc58] 快修 rename 失败：" + d + " —— 备份仍在 /opt/dsh/node_modules.vc56-backup");
            return false;
        } finally {
            UPGRADE_PAUSE_UNTIL = 0L;
            upgradeActive = false; // vc81 ②：独占锁收（与暂停窗同点）
            deleteUpgradeLockLedger(ctx);
            EngineLog.append(ctx, "[vc58] 升级暂停窗关闭（快修还原向，孤儿清理恢复常态）");
        }
        EngineLog.append(ctx, "[vc58] node_modules 已还原（引擎回旧版起活，账本不动）");
        BootLogFeed.ok("[vc58] 快修完成：node_modules 原子还原（os.rename errno+退避链，回旧版 rc.1）");
        return true;
    }

    private static void rmrfQuiet(File f) {
        try { RuntimeExtractor.rmrf(f); } catch (Throwable ignore) {}
    }

    private static String tail(String s, int n) {
        if (s == null) return "";
        return s.length() <= n ? s : s.substring(s.length() - n);
    }

    // ==================== vc56 ①：npm 升级账本（engine-npm-upgrade.json） ====================
    // 三落点对齐 EnvLedger 惯例（主=rootfs 内 DSH_HOME 经 panel-ledger bind 供面板读，
    // 次=/sdcard 巡检位，备份=app-specific external）。只含版本号与时间戳，无敏感值。
    public static final class NpmLedger {
        static void write(android.content.Context ctx, String engineVersion, String note) {
            org.json.JSONObject o = new org.json.JSONObject();
            try {
                o.put("engine_version", engineVersion == null ? "" : engineVersion);
                o.put("note", note == null ? "" : note);
                o.put("ts", new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.US)
                        .format(new java.util.Date()));
            } catch (Exception ignore) {}
            String data = o.toString() + "\n";
            byte[] b;
            try { b = data.getBytes("UTF-8"); } catch (Exception e) { return; }
            try {
                java.io.File dir = new java.io.File(ctx.getFilesDir(),
                        "runtime/rootfs/root/.dsh-launch");
                if (dir.isDirectory() || dir.mkdirs()) {
                    java.io.FileOutputStream fo = new java.io.FileOutputStream(new java.io.File(dir, "engine-npm-upgrade.json"));
                    fo.write(b);
                    fo.close();
                }
            } catch (Throwable ignore) {}
            try {
                java.io.FileOutputStream fo = new java.io.FileOutputStream(
                        new java.io.File("/sdcard/1/dsh/engine-npm-upgrade-selftest.json"));
                fo.write(b);
                fo.close();
            } catch (Throwable ignore) {}
            try {
                java.io.File ext = ctx.getExternalFilesDir(null);
                if (ext != null) {
                    java.io.FileOutputStream fo = new java.io.FileOutputStream(new java.io.File(ext, "engine-npm-upgrade.json"));
                    fo.write(b);
                    fo.close();
                }
            } catch (Throwable ignore) {}
        }
    }

    // ==================== vc54 ②：引擎换代资产探测（"检查更新引擎"的上游口径） ====================
    // 上游源定案：0.6.x 时代 rootfs 资产住 DSH-Go APK（RuntimeExtractor 从对方 base.apk
    // 读 assets/runtime/*，自家 APK assets 只带面板部署件）——"新资产"=DSH-Go 升级带来
    // 的新 manifest/runtimeVersion。探测=只读对方 base.apk 的 manifest.json（ZipFile，
    // 公开构建物 other 可读，DSH-Go 数据目录零接触=v0.5.0 定案红线）。换代执行链在
    // MainActivity.handleEnvUpgradeLink（RuntimeExtractor 重解包+MigImporter 迁移重放）。

    /** 换代资产探测结果（只读，无动作）。 */
    public static final class AssetInfo {
        public boolean available;       // 上游 manifest 可读
        public String localVersion;     // 盘上 rootfs.version（null=未装/损坏）
        public String upstreamVersion;  // 上游 manifest.runtimeVersion（null=读不到）
        public String upstreamApkVer;   // 上游 APK versionName
        public boolean upgradePending;  // 双版本齐全且不等=待部署
        public String error = "";
    }

    /** 探测换代资产：盘上版本 vs DSH-Go APK 内 manifest 版本（纯只读对比，零动作）。 */
    public static AssetInfo engineAssetInfo(Context ctx) {
        AssetInfo a = new AssetInfo();
        a.localVersion = RuntimeExtractor.installedVersion(ctx.getFilesDir());
        DshGoLocator.Info dsh = DshGoLocator.probe(ctx);
        if (dsh.installed && dsh.runtimeVersion != null) {
            a.available = true;
            a.upstreamVersion = dsh.runtimeVersion;
            a.upstreamApkVer = dsh.versionName;
        } else {
            a.error = dsh.error == null ? "DSH-Go manifest 不可读" : dsh.error;
        }
        a.upgradePending = a.available && a.localVersion != null
                && !a.localVersion.equals(a.upstreamVersion);
        return a;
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
