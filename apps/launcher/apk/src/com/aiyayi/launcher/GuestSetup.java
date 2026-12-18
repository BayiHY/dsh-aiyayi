package com.aiyayi.launcher;

import android.content.Context;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * 客体侧落位供给（v0.5.0 A 批）：rootfs 解包后、引擎拉起前，把「模板里没有、必须另行解决」的
 * 那部分文件写进自家 rootfs（夜班台账 3.1/3.2 缺口清单的 #4/#5/#6/#8 供给侧）。
 *
 * 口径（对齐 DSH-Go GuestSetup「App-owned 路径每次启动可重写，用户路径永不重建」）：
 *   - 每次启动重写：etc/resolv.conf、etc/profile.d/dsh-app.sh、aiyayi-launcher/config.json、
 *     /opt/dsh-app/ai.patch.yml、/var/lib/dsh-app/phone/bridge.json、instance.pid 清理；
 *   - 只缺才写（引擎首启后 engine 会重建/我们不覆盖）：/opt/dsh-app/aiyayi-bridge.mjs、
 *     /opt/dsh-app/auth/siwc/*.mjs、root/.dsh/.credentials.yaml；
 *   - 永不碰：/root 下其余用户文件。
 *
 * 端口红线：引擎 3090 / 面板 3091；四服务 3080/3081/3082/52123 零接触（launcher.py 闸门兜底）。
 *
 * vc83（2026-12-13 李浩工作区流水线单）：①ai.patch.yml 追加 workspace-controller 段
 *   （documentsDirectory=/sdcard/aiyayi/dsh-workspace，拼法经 dump-config-schema 实锤）；
 *   ②ensureUserWorkspace 用户存储保底双建；③migrateLegacyWorkspace 老数据检测档
 *   （全自动搬移=TODO，见该方法注释）。工作区实际落点=<根>/deepseek-harness/default-workspace。
 */
public final class GuestSetup {

    public static final String ENGINE_PORT = "3090";   // selftest 变体
    public static final String PANEL_PORT = "3091";   // selftest 变体
    static final String DSH_HOME = "/root/.dsh-launch";
    /** launcher.py 红线闸门的第二实例白名单标记串（_is_second_instance_cmd 判据②）。 */
    static final String MARK = "aiyayi-launcher/second-instance";

    /**
     * vc83：用户存储侧工作区根（李浩 2026-12-13 定：工作区默认指用户存储，不用 /root/workspace）。
     * 三处消费：writeAiPatch 的 workspace-controller 段、ensureUserWorkspace 双建（APK 侧）、
     * 老数据搬移检测的目标位（launcher.py startup 段同名常量是第二道保底）。
     */
    static final String USER_WS_ROOT = "/sdcard"; // vc116：documentsDirectory=/sdcard（李浩定——默认工作区=/sdcard/deepseek-harness/default-workspace，不再多一层 aiyayi/dsh-workspace）

    private GuestSetup() {}

    /** 全量供给。launcherToken!=null 时写入 .credentials.yaml（B 批迁移）；null 只保骨架。 */
    public static void prepareAll(Context ctx, File rootfs, String launcherToken) throws Exception {
        ensureDirs(rootfs);
        writeResolvConf(rootfs);
        writeProfileD(rootfs);
        deployLauncher(ctx, rootfs);
        writeAiPatch(rootfs);
        ensureCredentials(rootfs, launcherToken);
        writeBridgeConfig(ctx, rootfs);
        healPatchArray(rootfs);      // r6 裁决②：cordis.patch.yml 自愈兜底（拉起前，r5 环境更新后重试即自愈）
        writePluginDevPatch(rootfs); // selftest 裁决③：插件热挂载开发模式（幂等，每次拉起前重写）
        stripRemoteJumpPatch(rootfs); // 2026-12-10 李浩裁决：设备标签卡套娃有害（面板套面板/云端跳不回），摘除不再回填
        verifyPythonLauncher(rootfs); // vc42 ①：python3 路径存在性校验，失败显式报错不静默
        ensureUserWorkspace();       // vc83 ②：/sdcard/aiyayi/dsh-workspace 用户存储保底双建（launcher.py startup 段第二道）
        migrateLegacyWorkspace(rootfs);    // vc83 ③：私有层老工作区数据检测（vc113 订正为 rootfs 相对口径；检测档，只报不动）
        seedWorkspaceEntities(rootfs); // vc113：工作区两实体预置（默认+短路径，rootfs 解包后引擎拉起前）
    }

    /**
     * selftest 裁决③（李浩 12-01 拍板）：插件热挂载开发模式——自测版引擎装载插件不走
     * npm 正装路径，直接挂 /sdcard/1/dsh/src/plugin-dev/ 里的包目录（绝对路径挂载，
     * 先例=/opt/dsh-app/phone/skills.mjs 直接挂文件）。/sdcard 已 bind（EngineManager
     * selftest 变体），客体直读。幂等：cordis.patch.yml 里标记块整段删除后重插。
     * 生产面板无此段、装载路径零影响（此方法只在自测版 build 出的 APK 里存在）。
     */

    /** r6 裁决①辅助：文本级数组格式校验（strip 注释/空行后首字符 '[' 或 '-'）。 */
    static String validatePatchArrayText(String text) {
        for (String line : text.split("\n")) {
            String t = line.trim();
            if (t.isEmpty() || t.startsWith("#")) continue;
            if (t.startsWith("[") || t.startsWith("-")) return null;
            return "首个非注释行以 '" + t.substring(0, Math.min(1, t.length())) + "' 开头";
        }
        return "空内容";
    }

    /**
     * r6 裁决②：自愈兜底——cordis.patch.yml 格式非法（如迁移灌入非数组形态）时，
     * 拉起链 bootstrap 前把它重置为合法空数组模板 []，丢弃非法内容但记录 boot-log。
     * 这样装了旧版（r5）的环境更新 APK 后直接重试拉取即自愈，无需清数据。
     */
    static void healPatchArray(File rootfs) {
        File patchFile = new File(rootfs, "root/.dsh-launch/profiles/web/cordis.patch.yml");
        if (!patchFile.isFile()) return; // 无文件=首轮解包模板还没落，无病可治
        String bad = validatePatchArrayText(readFileQuiet(patchFile));
        if (bad == null) return; // 合法，不动
        String ts = new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss").format(new java.util.Date());
        String tpl = "# Your patch layer for this dsh profile, applied after every bundle layer:\n"
                + "# a top-level YAML array of loader patch entries (id-targeted config\n"
                + "# overrides, disables, and insert lists; `!!js` expressions allowed).\n"
                + "[]\n";
        try {
            // 坏件备份进 rootfs 留诊断（.bad-<ts> 后缀）
            java.io.File bak = new java.io.File(patchFile.getParentFile(),
                    "cordis.patch.yml.bad-" + String.valueOf(System.currentTimeMillis()));
            java.nio.file.Files.copy(patchFile.toPath(), bak.toPath(),
                    java.nio.file.StandardCopyOption.REPLACE_EXISTING);
            java.io.FileOutputStream fo = new java.io.FileOutputStream(patchFile);
            fo.write(tpl.getBytes("UTF-8"));
            fo.close();
            BootLogFeed.fail("[selfheal] cordis.patch.yml 非 top-level array（" + bad
                    + "）已重置为空数组模板；坏件备份 " + bak.getName()
                    + "；插件热挂载/迁移内容需重新落位后重试拉取");
        } catch (Throwable t) {
            BootLogFeed.fail("[selfheal] cordis.patch.yml 重置失败 " + t.getClass().getSimpleName());
        }
    }

    /**
     * 2026-12-10 李浩裁决：aiyayi-remote-jump 设备标签卡定性为套娃有害，摘除不再回填。
     * 原 vc71 声明固化器改为清理器：本机 3092 实报「面板/本页/跨机」入口——
     * ①「‹ 面板」返回钮（order 51）在 DSH 页里开娅伊面板=面板套面板，再点「进入 DSH」
     * 标签套标签；②3093 /api/remote/devices 清单混入云端账号页（dsh.r2049.cn/app，
     * same:false）→「跨机」标签 window.open 云端管理页回不来；③与 3090 家机 GUI 互跳
     * 的既有面板侧标签条职责重叠、双入口漂移。设计意图（remote-devices-jump 方案
     * §4.2 一期 + Q3 §4.3 PanelBackRow）是好的，但形态错了：只摘不修，正确形态
     * （面板侧单向跳 DSH，DSH 侧零回跳钮）留给后续重设计。保留 resolveEntryFile
     * （writePluginDevPatch 仍用）。摘除走行级判定而非整段跳过：标记块内可能住着
     * 别人的活配置（2026-12-10 实证：selftest-remote-jump 标记块内被并发写入
     * ds-harness-remote 整段配置），只摘 remote-jump 专属行（标记线/块内旧自述注释/
     * 其 insert 块/散落 name 行），其余行原样保留；摘完 validatePatchArrayText 拒带病落盘。
     */
    static void stripRemoteJumpPatch(File rootfs) {
        try {
            File patchFile = new File(rootfs, "root/.dsh-launch/profiles/web/cordis.patch.yml");
            if (!patchFile.isFile()) return; // 无文件=首轮解包还没落，无病可治
            StringBuilder sb = new StringBuilder();
            java.io.BufferedReader r = new java.io.BufferedReader(new java.io.FileReader(patchFile));
            String line; boolean inRegion = false;
            String pendingInsert = null; // 未决 "- insert:" 序头：等首个 item 判定归属再落笔
            while ((line = r.readLine()) != null) {
                String t = line.trim();
                if ("# == panel-remote-jump BEGIN ==".equals(t) || "# == selftest-remote-jump BEGIN ==".equals(t)) {
                    if (pendingInsert != null) { sb.append(pendingInsert).append('\n'); pendingInsert = null; }
                    inRegion = true; continue;
                }
                if ("# == panel-remote-jump END ==".equals(t) || "# == selftest-remote-jump END ==".equals(t)) {
                    inRegion = false; continue;
                }
                if (inRegion && t.startsWith("#") && !t.contains("stripped")) continue; // 块内旧自述注释随块摘
                if (t.startsWith("- insert:")) {
                    if (pendingInsert != null) sb.append(pendingInsert).append('\n'); // 相邻双序头（异常态）先落前一个
                    pendingInsert = line;
                    continue;
                }
                if (t.startsWith("- id: aiyayi-remote-jump")) {
                    pendingInsert = null; // 该 insert 块属于 remote-jump：连同待定序头整块摘除
                    sb.append("# [stripped 2026-12-10] aiyayi-remote-jump 套娃摘除（裁决见 GuestSetup.stripRemoteJumpPatch javadoc）\n");
                    continue;
                }
                if (pendingInsert != null) { sb.append(pendingInsert).append('\n'); pendingInsert = null; }
                if (t.contains("aiyayi-remote-jump") && t.startsWith("name:")) {
                    continue; // 散落的 remote-jump name 行（保险位，正常应已被整块摘除）
                }
                sb.append(line).append('\n');
            }
            if (pendingInsert != null) sb.append(pendingInsert).append('\n');
            r.close();
            String check = validatePatchArrayText(sb.toString());
            if (check != null) {
                android.util.Log.i("GuestSetup", "remote-jump strip ABORT：摘后非数组格式 - " + check);
                return; // 拒绝写入（保留原文件），绝不带病落盘
            }
            File parent = patchFile.getParentFile();
            if (parent != null && (parent.isDirectory() || parent.mkdirs())) {
                java.io.FileOutputStream fo = new java.io.FileOutputStream(patchFile);
                fo.write(sb.toString().getBytes("UTF-8"));
                fo.close();
            }
            android.util.Log.i("GuestSetup", "remote-jump patch stripped (suspect rows removed)");
        } catch (Throwable t) {
            android.util.Log.i("GuestSetup", "remote-jump strip FAIL " + t.getClass().getSimpleName());
        }
    }

    static String readFileQuiet(File f) {
        try {
            java.io.BufferedReader r = new java.io.BufferedReader(new java.io.FileReader(f));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) sb.append(line).append('\n');
            r.close();
            return sb.toString();
        } catch (Exception e) { return ""; }
    }

    /**
     * vc50-diag 修复：把包目录解析成引擎可 import 的精确入口文件绝对路径。DSH loader 走原生
     * ESM resolver，patch insert 的 name 写目录形会 ERR_UNSUPPORTED_DIR_IMPORT 导入炸
     * （2026-12-09 3092 vc50-diag 实证，四行目录形 name 全军覆没）。解析顺序：
     * package.json.main → exports["."]（取字符串或 keys 最短子路径）→
     * index.js / lib/index.js / index.mjs / lib/index.mjs 兜底；全落空返回 null，
     * 调用方留注释占位不写坏行。
     */
    static String resolveEntryFile(File pkgDir) {
        try {
            File m = new File(pkgDir, "package.json");
            if (!m.isFile()) return null;
            String raw = readFileQuiet(m);
            if (raw.isEmpty()) return null;
            org.json.JSONObject pkg = new org.json.JSONObject(raw);
            String main = pkg.optString("main", null);
            if (main != null && !main.isEmpty() && new File(pkgDir, main).isFile())
                return new File(pkgDir, main).getAbsolutePath();
            if (pkg.has("exports")) {
                Object ex = pkg.get("exports");
                String rel = null;
                if (ex instanceof String) {
                    String s = (String) ex;
                    if (new File(pkgDir, s).isFile()) rel = s;
                } else if (ex instanceof org.json.JSONObject) {
                    org.json.JSONObject obj = (org.json.JSONObject) ex;
                    String dot = obj.optString(".", null);
                    if (dot != null && new File(pkgDir, dot).isFile()) {
                        rel = dot;
                    } else {
                        java.util.Iterator<String> it = obj.keys();
                        while (it.hasNext()) {
                            String v = obj.optString(it.next(), null);
                            if (v != null && new File(pkgDir, v).isFile()
                                    && (rel == null || v.length() < rel.length())) rel = v;
                        }
                    }
                }
                if (rel != null) return new File(pkgDir, rel).getAbsolutePath();
            }
            for (String cand : new String[]{"index.js", "lib/index.js", "index.mjs", "lib/index.mjs"})
                if (new File(pkgDir, cand).isFile()) return new File(pkgDir, cand).getAbsolutePath();
        } catch (Throwable t) { /* 解析失败按 null 处理 */ }
        return null;
    }
    static void writePluginDevPatch(File rootfs) {
        try {
            File patchFile = new File(rootfs, "root/.dsh-launch/profiles/web/cordis.patch.yml");
            final String MARK_BEGIN = "# == selftest-plugin-dev BEGIN ==\n";
            final String MARK_END = "# == selftest-plugin-dev END ==\n";
            StringBuilder sb = new StringBuilder();
            if (patchFile.isFile()) {
                java.io.BufferedReader r = new java.io.BufferedReader(new java.io.FileReader(patchFile));
                String line; boolean skipping = false;
                while ((line = r.readLine()) != null) {
                    if (MARK_BEGIN.trim().equals(line.trim())) { skipping = true; continue; }
                    if (MARK_END.trim().equals(line.trim())) { skipping = false; continue; }
                    if (!skipping) sb.append(line).append('\n');
                }
                r.close();
            }
            File devDir = new File("/sdcard/1/dsh/src/plugin-dev");
            StringBuilder blk = new StringBuilder();
            blk.append(MARK_BEGIN);
            blk.append("# selftest 插件热挂载开发模式（裁决③）：改 /sdcard/1/dsh/src/plugin-dev/<pkg>/\n");
            blk.append("# 里代码 → 重启自测版引擎生效；验证后同步回 /root/workspace/dsh-aiyayi 发版。\n");
            if (devDir.isDirectory()) {
                File[] pkgs = devDir.listFiles();
                int n = 0;
                if (pkgs != null) for (File pk : pkgs) {
                    if (!pk.isDirectory() || !new File(pk, "package.json").isFile()) continue;
                    String entry = resolveEntryFile(pk); // vc50-diag：必须入口文件形，目录形 ERR_UNSUPPORTED_DIR_IMPORT
                    if (entry == null) continue;
                    n++;
                    blk.append("- insert:\n");
                    blk.append("  - id: selftest-dev-").append(pk.getName()).append("\n");
                    blk.append("    name: '").append(entry).append("'\n");
                }
                if (n == 0) blk.append("# （plugin-dev 目录暂无可解析出入口文件的包目录）\n");
            } else {
                blk.append("# （/sdcard/1/dsh/src/plugin-dev 不存在——建目录放包后重启生效）\n");
            }
            blk.append(MARK_END);
            sb.append(blk);
            // r6 裁决①：写前校验拼装结果仍是 top-level array（strip 注释后首字符 '[' 或 '-'）
            String check = validatePatchArrayText(sb.toString());
            if (check != null) {
                android.util.Log.i("GuestSetup", "plugin-dev patch ABORT：拼装结果非数组格式 - " + check);
                return; // 拒绝写入（保留原文件），绝不带病落盘
            }
            File parent = patchFile.getParentFile();
            if (parent != null && (parent.isDirectory() || parent.mkdirs())) {
                java.io.FileOutputStream fo = new java.io.FileOutputStream(patchFile);
                fo.write(sb.toString().getBytes("UTF-8"));
                fo.close();
            }
            android.util.Log.i("GuestSetup", "plugin-dev patch written: " + (devDir.isDirectory() ? "dir ok" : "dir missing"));
        } catch (Throwable t) {
            android.util.Log.i("GuestSetup", "plugin-dev patch FAIL " + t.getClass().getSimpleName());
        }
    }

    /**
     * vc42 ①：3091 静默死案头号嫌疑=python3 路径——rootfs 内 /opt/python/bin/python3
     * 必须在位（python3.12 实体+python3 符号链，宿主对照实锤两者都该在）。缺任一=显式
     * 抛错进拉起链（BootLogFeed FAIL 行）不再静默；3091 判活分支改用校验过的路径。
     * 返回实际可用的 python3 绝对路径（供判活分支引用，别再写死猜）。
     */
    static String verifyPythonLauncher(File rootfs) throws Exception {
        File opt = new File(rootfs, "opt/python/bin/python3");
        File optReal = new File(rootfs, "opt/python/bin/python3.12");
        File usrLocal = new File(rootfs, "usr/local/bin/python3");
        if (opt.isFile()) return "/opt/python/bin/python3";          // 模板正主
        if (optReal.isFile()) return "/opt/python/bin/python3.12";   // 实体直用
        if (usrLocal.isFile()) return "/usr/local/bin/python3";      // 备选链
        throw new Exception("rootfs 内找不到 python3（查过 /opt/python/bin/python3、"
                + "python3.12、/usr/local/bin/python3）——3091 管理页拉起会静默失败，停止拉起链请核对 rootfs 模板");
    }

    // ---- ① 目录（对齐 rtbuild.py:1082-1097 清单）----

    static void ensureDirs(File rootfs) {
        mkdirs(new File(rootfs, "root/.dsh"), 0700);
        mkdirs(new File(rootfs, "root/workspace"), 0755);
        mkdirs(new File(rootfs, "root/workspace/aiyayi-launcher"), 0755);
        mkdirs(new File(rootfs, "var/lib/dsh-app"), 0755);
        mkdirs(new File(rootfs, "var/lib/dsh-app/shm"), 01777);
        mkdirs(new File(rootfs, "var/lib/dsh-app/empty"), 0755);
        mkdirs(new File(rootfs, "var/lib/dsh-app/phone"), 0755);
        mkdirs(new File(rootfs, "tmp"), 01777);
        mkdirs(new File(rootfs, "etc/dsh-app"), 0755);
        mkdirs(new File(rootfs, "opt/dsh-app/auth/siwc"), 0755);
        mkdirs(new File(rootfs, "opt/dsh-app/phone"), 0755);
    }

    private static void mkdirs(File d, int mode) {
        d.mkdirs();
        try { java.nio.file.Files.setPosixFilePermissions(d.toPath(), perms(mode)); } catch (Exception ignore) {}
    }

    private static java.util.Set<java.nio.file.attribute.PosixFilePermission> perms(int mode) {
        java.util.Set<java.nio.file.attribute.PosixFilePermission> s = new java.util.HashSet<>();
        if ((mode & 0400) != 0) s.add(java.nio.file.attribute.PosixFilePermission.OWNER_READ);
        if ((mode & 0200) != 0) s.add(java.nio.file.attribute.PosixFilePermission.OWNER_WRITE);
        if ((mode & 0100) != 0) s.add(java.nio.file.attribute.PosixFilePermission.OWNER_EXECUTE);
        if ((mode & 0040) != 0) s.add(java.nio.file.attribute.PosixFilePermission.GROUP_READ);
        if ((mode & 0020) != 0) s.add(java.nio.file.attribute.PosixFilePermission.GROUP_WRITE);
        if ((mode & 0010) != 0) s.add(java.nio.file.attribute.PosixFilePermission.GROUP_EXECUTE);
        if ((mode & 0004) != 0) s.add(java.nio.file.attribute.PosixFilePermission.OTHERS_READ);
        if ((mode & 0002) != 0) s.add(java.nio.file.attribute.PosixFilePermission.OTHERS_WRITE);
        if ((mode & 0001) != 0) s.add(java.nio.file.attribute.PosixFilePermission.OTHERS_EXECUTE);
        return s;
    }

    // ---- ② resolv.conf（GuestSetup.kt:225-243 语义：Android DNS 写入 glibc 读取位）----

    static void writeResolvConf(File rootfs) {
        StringBuilder b = new StringBuilder();
        String d1 = System.getProperty("net.dns1");
        String d2 = System.getProperty("net.dns2");
        int added = 0;
        for (String d : new String[]{d1, d2}) {
            if (d != null && d.matches("[0-9a-fA-F.:]+") && added < 2) {
                b.append("nameserver ").append(d).append('\n');
                added++;
            }
        }
        if (added == 0) b.append("nameserver 223.5.5.5\nnameserver 119.29.29.29\n"); // GuestSetup FALLBACK_DNS
        writeFile(new File(rootfs, "etc/resolv.conf"), b.toString(), false);
        writeFile(new File(rootfs, "etc/hosts"),
                "127.0.0.1\tlocalhost\n::1\tlocalhost\n", false);
        writeFile(new File(rootfs, "etc/timezone"), "Asia/Shanghai\n", false);
    }

    // ---- ③ profile.d：基础段照抄模板 + aiyayi 钩子（台账 3.1：增补段必须保）----

    static void writeProfileD(File rootfs) {
        StringBuilder b = new StringBuilder();
        b.append("# dsh-app guest defaults (login shells). The launcher passes the same values via env -i.\n");
        b.append("export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n");
        b.append("export HOME=\"${HOME:-/root}\"\n");
        b.append("export LANG=\"${LANG:-C.UTF-8}\"\n");
        b.append("export TERM=\"${TERM:-xterm-256color}\"\n");
        b.append("export TMPDIR=\"${TMPDIR:-/tmp}\"\n");
        b.append("export DSH_HOME=\"" + DSH_HOME + "\"\n");
        b.append("export XDG_DATA_DIRS=\"${XDG_DATA_DIRS-/usr/local/share:/usr/share:/system}\"\n");
        b.append("export pnpm_config_registry=\"${pnpm_config_registry:-https://registry.npmmirror.com/}\"\n");
        b.append("\n");
        b.append("# === aiyayi 自启动钩子（APK v0.5.0 每次 start 重写）：幂等判活，AY_LAST 防自唤醒风暴 ===\n");
        b.append("if [ ! -f /tmp/.ay-last ] || [ -n \"$(find /tmp/.ay-last -mmin +2 2>/dev/null)\" ]; then\n");
        b.append("  touch /tmp/.ay-last\n");
        // vc53②【legacy 兜底链清理】：原"3091 空闲时拉 launcher.py"钩子整段删除——
        // 面板归 EngineManager.startPanel 独立 proot 管（vc52 分层定案），引擎内/登录 shell
        // 再拉面板=拓扑合并（vc52 ptrace 死锁扳机的伴生路径，且该链 python 路径写死、
        // nohup 吞 stderr）。TTS 桥钩子与面板无关，保留原判据。
        b.append("  [ -f /root/workspace/edge_tts_server_stream.py ] && ! pgrep -f '[e]dge_tts_server_stream' >/dev/null && ( cd /root/workspace && nohup /usr/local/bin/python3 /root/workspace/edge_tts_server_stream.py >> edge_tts_server_stream.out 2>&1 & )\n");
        b.append("fi\n");
        writeFile(new File(rootfs, "etc/profile.d/dsh-app.sh"), b.toString(), false);
        // TTS 桥脚本：每次启动同步（10KB 级，幂等）
        try {
            copyAssetIfChanged(rootfs, "rootfs/edge_tts_server_stream.py",
                    new File(rootfs, "root/workspace/edge_tts_server_stream.py"));
        } catch (Exception ignore) {}
    }

    // ---- ④ launcher.py 部署 + config.json（3091/3090，红线闸门标记串在命令尾）----

    static void deployLauncher(Context ctx, File rootfs) throws Exception {
        File dir = new File(rootfs, "root/workspace/aiyayi-launcher");
        dir.mkdirs();
        copyAssetIfChanged(rootfs, "rootfs/launcher.py", new File(dir, "launcher.py"));
        copyAssetIfChanged(rootfs, "rootfs/launcher-patch.py", new File(dir, "launcher-patch.py"));

        String engineCmd = "export DSH_HOME=" + DSH_HOME + "; export TZ=Asia/Shanghai;"
                + " export NODE_OPTIONS=--dns-result-order=ipv4first;"
                + " mkdir -p /sdcard/aiyayi/tmp; export TMPDIR=/sdcard/aiyayi/tmp;"
                + " exec /usr/local/bin/dsh web"
                + " --patch /opt/dsh-app/ai.patch.yml"
                + " --host 127.0.0.1 --port " + ENGINE_PORT + " --no-open # " + MARK;
        JSONObject cfg = new JSONObject();
        cfg.put("engine_cmd", engineCmd);
        cfg.put("instance_port", Integer.parseInt(ENGINE_PORT));
        cfg.put("panel_port", Integer.parseInt(PANEL_PORT));
        cfg.put("dsh_url", "http://127.0.0.1:" + ENGINE_PORT);
        cfg.put("exec_enabled", false);
        cfg.put("env_whitelist", new org.json.JSONArray(
                new String[]{"LANG", "PATH", "HOME", "TERM", "TMPDIR", "DSH_HOME"}));
        cfg.put("env", new JSONObject());
        cfg.put("show_official_tab", false);
        cfg.put("remote_hosts", new org.json.JSONArray());
        writeFile(new File(dir, "config.json"), cfg.toString() + "\n", true);
        // 面板端口提示（可选读，缺席走 3091 首选）
        writeFile(new File(dir, "launcher.port"), PANEL_PORT + "\n", false);
        // 上个实例的 pidfile 清理（防 launcher 误判自撞）
        new File(dir, "instance.pid").delete();
    }

    // ---- ⑤ ai.patch.yml（overlay：registry 兜底。A 批不挂 aiyayi-bridge：该 mjs 依赖
    //      @deepseek-ai/dsh-siwc-middleware 的 import map 槽位，模板 rootfs 无此映射——
    //      挂了必炸引擎启动。B 批决策 import map 供给后再接 insert 行）----

    static void writeAiPatch(File rootfs) {
        String yml = "# dsh-app: aiyayi 第二实例 overlay（APK v0.5.0 每次 start 重写，手改不存活）\n"
                + "# A 批 = 纯 registry 兜底（plugin-manager fallbackRegistries），保持引擎插件面默认。\n"
                + "# vc83 追加 workspace-controller 段：工作区默认落用户存储 /sdcard/aiyayi/dsh-workspace。\n"
                + "#   拼法实锤（2026-12-13，不许改形状前先复验）：①dsh web --dump-config-schema\n"
                + "#   $defs/patch/allOf[125] id const=workspace-controller → config86 键\n"
                + "#   documentsDirectory（string，顶层）；②default-directory.ts:21-28 只要求绝对路径；\n"
                + "#   ③default-workspace.ts DEFAULT_WORKSPACE_DIRECTORY=default-workspace，\n"
                + "#   实际落点=<documentsDirectory>/deepseek-harness/default-workspace。\n"
                + "- id: plugin-manager\n"
                + "  config:\n"
                + "    fallbackRegistries:\n"
                + "      - https://registry.npmmirror.com/\n"
                + "      - https://registry.npmjs.org/\n"
                + "- id: workspace-controller\n"
                + "  config:\n"
                + "    documentsDirectory: " + USER_WS_ROOT + "\n";
        writeFile(new File(rootfs, "opt/dsh-app/ai.patch.yml"), yml, false);
    }

    // ---- vc83 ②：用户存储侧工作区根保底双建（launcher.py startup 段同款是第二道）。
    //      李浩测试要求 /sdcard/aiyayi 由引导自动生成——java.io.File.mkdirs 自带逐级创建，
    //      aiyayi 中间级不预存也能长出来。已存在容忍（幂等）；失败不阻断拉起链（工作区
    //      目录创建归 Workspace registry"owns directory creation"，APK 只保底），记 boot-log。 */
    static void ensureUserWorkspace() {
        File ws = new File(USER_WS_ROOT);
        if (ws.isDirectory()) return;
        boolean ok = ws.mkdirs();
        if (ok) BootLogFeed.ok("[vc83] 用户存储工作区根已创建 " + USER_WS_ROOT);
        else BootLogFeed.fail("[vc83] 用户存储工作区根创建失败 " + USER_WS_ROOT
                + "（isDirectory=" + ws.isDirectory() + "；storage 权限/挂载态自查，不阻断拉起链）");
    }

    /**
     * vc83 ③（李浩双向规则第二向·检测档）：私有层（/root/.dsh-launch）里已有工作区
     * 登记/会话库时打 boot-log 提示并保留原位，不自动搬移。选档理由：全自动搬移要同时
     * 处理 workspace.json 路径改写、storage root 键切指（storage-json/session-persistence-jsonl
     * 的 config.root，schema 实锤有此键）、搬移窗口内引擎侧写入的一致性——本期 K20 是
     * 全新装（无老数据），检测档不碰验收路径，全自动搬移列为下期 TODO。老数据原位不动
     * 意味着升级老机后引擎照旧走老位，不丢数据；boot-log 留排查入口。
     */
    static void migrateLegacyWorkspace(File rootfs) {
        try {
            // vc113 订正（21:14 根因评估）：原 storagesDir()/DSH_HOME 皆宿主绝对路径
            // /root/.dsh-launch——APK 是 proot 外宿主进程，不是引擎读的那份，检测对象
            // 形同虚设（宿主位永远 isFile=false，检测永不触发）。改 rootfs 相对路径，
            // 检测对象与引擎读取位一致。只订正口径，检测档语义（只报不动）不变。
            File wsJson = new File(rootfs, "root/.dsh-launch/storages/workspace.json");
            File sessDir = new File(rootfs, "root/.dsh-launch/sessions");
            boolean hasWs = wsJson.isFile();
            boolean hasSess = sessDir.isDirectory() && sessDir.list() != null && sessDir.list().length > 0;
            if (hasWs || hasSess) {
                BootLogFeed.raw("[vc83] 检测到私有层工作区/会话数据（workspace.json=" + hasWs
                        + "，sessions/=" + hasSess + "）——本期保留原位不自动搬移；"
                        + "新工作区默认指 " + USER_WS_ROOT + "；全自动搬移=TODO（下期：workspace.json 路径改写"
                        + "+storage root 键切指+复制校验原子序）");
            }
        } catch (Throwable t) {
            BootLogFeed.fail("[vc83] 老工作区数据检测异常 " + t.getClass().getSimpleName());
        }
    }

    /** 私有层 storages 目录（workspace.json 所在，host 侧绝对路径——APK 是 proot 外的宿主，直读私有层）。 */
    static File storagesDir() {
        return new File(DSH_HOME, "storages");
    }

    /** vc113：工作区两实体预置（李浩 2026-12-17 定案）——引擎拉起前直写私有层 workspace.json，
     *  预置两个工作区实体：①默认工作区（defaultWorkspaceId 指向，引擎拼的深路径
     *  /sdcard/aiyayi/dsh-workspace/deepseek-harness/default-workspace）②预制短路径工作区
     *  /sdcard/aiyayi/workspace/。两目录先 mkdirs（path 须为已存在目录的 realpath）。
     *  老机 defaultWorkspaceId 已有值时不重写：只补预制短路径实体、不碰已有登记；文件存在
     *  但解析失败/结构不对→不覆盖，记日志退出（宁缺勿炸）。JSON 结构严格照引擎
     *  dsh-workspace registry schema（unit/global/tables.workspaces），过 validateStoredState
     *  闸门（order.size==table.size、path/session 唯一、workspaceIds 全在 table）。 */
    static final String WS_DEFAULT_ID = "8e1f2a3b-1111-4111-8111-000000000001";
    static final String WS_SHORT_ID  = "8e1f2a3b-2222-4222-8222-000000000002";

    static void seedWorkspaceEntities(File rootfs) {
        try {
            // vc113 修（21:14 根因）：原用 storagesDir()=宿主绝对路径 /root/.dsh-launch/storages
            // ——APK 是 proot 外的宿主进程，那不是引擎读的那份；引擎在 proot 里读的 DSH_HOME
            // 对应根文件系统 rootfs/root/.dsh-launch。改 rootfs 相对路径（与 writeAiPatch/
            // deployLauncher 同口径），写入失败不再静默（boot-log 落真话）。
            File wsJson = new File(rootfs, "root/.dsh-launch/storages/workspace.json");
            File defDir = new File(USER_WS_ROOT, "deepseek-harness/default-workspace"); // vc116：USER_WS_ROOT=/sdcard → 默认工作区=/sdcard/deepseek-harness/default-workspace
            File shortDir = new File("/sdcard/aiyayi/workspace");
            defDir.mkdirs();   // 两目录先在位（path 须为已存在目录的 realpath）
            shortDir.mkdirs();
            final String ts = isoNowUtc();
            // vc115 修（22:06 根因）：不能用 getCanonicalPath()——宿主侧 /sdcard 是 symlink
            // （-> /storage/self/primary），canonicalize 会解析成 /storage/emulated/0/...，
            // 而引擎在 proot 内 realpath(/sdcard/...) 得字面 /sdcard/...，两者字符串不等，
            // attachSession 校验 "its cwd resolves to" 抛错 → 预置工作区能显示但建会话失败。
            // 改保字面路径（与引擎 proot 内 realpath 视角一致）。口径绑定当前 proot bind 结构
            // （/sdcard 已 bind）；若 bind 结构变，此处需跟着改。
            String defPath = defDir.getPath();
            String shortPath = shortDir.getPath();

            // vc120 ②（李浩 03:3x 取证：首拉那轮 boot-log 无任何 seed 行，无法定位走了哪条）：
            // 入口快照提到分支之前——不管文件在不在、走哪条分支，先落一行实况。
            // 双通道：BootLogFeed（UI 流）+ 直接 append boot-log.jsonl（防 UI 通道未就绪）。
            {
                String st = "[vc120] seed 入口：wsJson=" + (wsJson.isFile()
                        ? ("在 " + wsJson.length() + "B") : "不存在")
                        + ", defDir=" + (defDir.isDirectory() ? "在" : "无")
                        + ", shortDir=" + (shortDir.isDirectory() ? "在" : "无")
                        + ", defPath=" + defPath + ", shortPath=" + shortPath
                        + ", USER_WS_ROOT=" + USER_WS_ROOT;
                BootLogFeed.raw(st);
                appendBootLogRaw(rootfs, st);
            }

            if (!wsJson.isFile()) {
                // 新装干净态：写全两实体 + defaultWorkspaceId（引擎 initializeDefault 见
                // defaultWorkspaceId 有值即早返回，不再自行 bootstrap）
                JSONObject root = new JSONObject();
                JSONObject unit = new JSONObject();
                unit.put("name", "workspace");
                unit.put("version", 2);
                root.put("unit", unit);
                root.put("global", freshGlobal(defPath, shortPath, ts));
                root.put("tables", freshTables(defPath, shortPath, ts));
                atomicWriteJson(wsJson, root);
                BootLogFeed.ok("[vc113] 工作区两实体预置完成（默认+短路径，2 entities）→ " + wsJson
                        + "（引擎读取位=rootfs/root/.dsh-launch/storages/）");
                appendBootLogRaw(rootfs, "[vc120] seed 分支=新装干净态：写入 2 entities（"
                        + wsJson.length() + "B）defaultWorkspaceId=" + WS_DEFAULT_ID);
                return;
            }

            // 文件存在：解析失败/结构不对→不覆盖，记日志退出（宁缺勿炸）
            JSONObject root;
            try {
                root = new JSONObject(readSmall(wsJson));
            } catch (Throwable t) {
                BootLogFeed.fail("[vc113] workspace.json 解析失败，不覆盖退出: "
                        + t.getClass().getSimpleName());
                return;
            }
            JSONObject global = root.optJSONObject("global");
            if (global == null) {
                BootLogFeed.fail("[vc113] workspace.json 缺 global，不覆盖退出");
                return;
            }
            // vc118：残局判定前快照（李浩复现取证用）——读到什么就报什么，零猜测
            try {
                String dw = global.optString("defaultWorkspaceId", "(空)");
                java.util.Iterator<String> it = root.optJSONObject("tables") == null ? null
                        : (root.optJSONObject("tables").optJSONObject("workspaces") == null ? null
                        : root.optJSONObject("tables").optJSONObject("workspaces").keys());
                StringBuilder snap = new StringBuilder("[vc118] seed 入口快照: defaultWorkspaceId=" + dw
                        + ", workspaceIds=" + global.optJSONArray("workspaceIds"));
                if (it != null) {
                    while (it.hasNext()) {
                        String id = it.next();
                        JSONObject rec = root.optJSONObject("tables").optJSONObject("workspaces").optJSONObject(id);
                        if (rec != null) snap.append(" | ").append(id.substring(0, 8)).append("→")
                                .append(rec.optString("path", "(无path)"));
                    }
                }
                BootLogFeed.raw(snap.toString());
            } catch (Throwable ignore) {}

            // vc116 修（22:55 取证：0.6.78 时代残局病）——原"短路径已在→静默 return"把
            // 旧残局当已预置跳过：旧实体 path 可能是 0.6.78 canonicalPath 写的 /storage 形式
            // （attachSession 校验不过=建不了会话），或缺 defaultWorkspaceId。改残局形态识别：
            // 逐实体核对 path 是否等于期望字面值，不等就修正+写 boot-log 真话，绝不静默。
            boolean shortIdIn = hasWsId(global, WS_SHORT_ID);
            JSONObject shortRec = wsTableRecord(root, WS_SHORT_ID);
            if (shortIdIn && shortRec != null && shortPath.equals(recPath(shortRec))) {
                // 真已预置（id 在且 path 对）：核对默认实体 path+defaultWorkspaceId 后收口
                boolean touched = false;
                String defIdNow = global.optString("defaultWorkspaceId", "");
                if (defIdNow.isEmpty()) {
                    ensureWsEntity(root, global, WS_DEFAULT_ID, defPath, "默认工作区", ts);
                    global.put("defaultWorkspaceId", WS_DEFAULT_ID);
                    touched = true;
                } else if (!defIdNow.equals(WS_DEFAULT_ID)) {
                    JSONObject defRec = wsTableRecord(root, defIdNow);
                    if (defRec != null && !defPath.equals(recPath(defRec))) {
                        // 默认实体 path 是旧口径（/storage 形式等）→ 修正为字面期望值
                        defRec.put("path", defPath);
                        touched = true;
                        BootLogFeed.ok("[vc116] 默认工作区 path 修正 → " + defPath);
                    }
                }
                if (!touched) BootLogFeed.raw("[vc116] 工作区两实体已预置且 path 正确（幂等跳过）");
                return;
            }
            if (shortIdIn || shortRec != null) {
                // 残局形态：短路径实体在但 path 是旧口径（/storage 形式等）→ 修正为字面期望值
                if (shortRec != null) {
                    shortRec.put("path", shortPath);
                    BootLogFeed.ok("[vc116] 短路径工作区 path 修正（旧口径残局）→ " + shortPath);
                }
                if (global.optString("defaultWorkspaceId", "").isEmpty()) {
                    ensureWsEntity(root, global, WS_DEFAULT_ID, defPath, "默认工作区", ts);
                    global.put("defaultWorkspaceId", WS_DEFAULT_ID);
                } else {
                    String defIdNow = global.optString("defaultWorkspaceId", "");
                    JSONObject defRec = wsTableRecord(root, defIdNow);
                    if (defRec != null && !defPath.equals(recPath(defRec))) {
                        defRec.put("path", defPath);
                        BootLogFeed.ok("[vc116] 默认工作区 path 修正 → " + defPath);
                    }
                }
                atomicWriteJson(wsJson, root);
                BootLogFeed.ok("[vc116] 工作区残局修正完成（path 字面口径）→ " + wsJson);
                return;
            }
            // 老机 defaultWorkspaceId 已有值：只补预制短路径实体，不碰已有登记
            // （默认实体本机已有；新装无 defaultWorkspaceId 的中间态也在此补默认+短路径）
            if (global.optString("defaultWorkspaceId", "").isEmpty()) {
                ensureWsEntity(root, global, WS_DEFAULT_ID, defPath, "默认工作区", ts);
                global.put("defaultWorkspaceId", WS_DEFAULT_ID);
            }
            ensureWsEntity(root, global, WS_SHORT_ID, shortPath, "娅伊工作区", ts);
            atomicWriteJson(wsJson, root);
            BootLogFeed.ok("[vc113] 工作区预置补全（默认/短路径）→ " + wsJson);
        } catch (Throwable t) {
            BootLogFeed.fail("[vc113] 工作区预置异常（不挡拉起）: " + t.getClass().getSimpleName()
                    + " 目标=" + (rootfs != null
                        ? new File(rootfs, "root/.dsh-launch/storages/workspace.json").getAbsolutePath()
                        : "rootfs=null"));
        }
    }


    /** vc120 ②：直接 append boot-log.jsonl 的落盘兜底（UI 通道未就绪/被清时仍留证）。 */
    private static void appendBootLogRaw(File rootfs, String text) {
        try {
            File f = new File("/sdcard/Download/DSH-Go/boot-log.jsonl");
            File d = f.getParentFile();
            if (d != null && !d.isDirectory()) d.mkdirs();
            org.json.JSONObject o = new org.json.JSONObject();
            o.put("ts", new java.text.SimpleDateFormat("HH:mm:ss.SSS", java.util.Locale.US)
                    .format(new java.util.Date()));
            o.put("level", "RAW");
            o.put("text", text);
            java.io.FileOutputStream fo = new java.io.FileOutputStream(f, true);
            fo.write((o.toString() + "\n").getBytes("UTF-8"));
            fo.close();
        } catch (Throwable ignore) {}
    }

    /** 新装态 global（initialized:true + 默认+短路径顺序 + 空归档/置顶集）。 */
    private static JSONObject freshGlobal(String defPath, String shortPath, String ts) throws Exception {
        JSONObject g = new JSONObject();
        g.put("initialized", true);
        g.put("defaultWorkspaceId", WS_DEFAULT_ID);
        org.json.JSONArray ids = new org.json.JSONArray();
        ids.put(WS_DEFAULT_ID);
        ids.put(WS_SHORT_ID);
        g.put("workspaceIds", ids);
        g.put("archivedSessionIds", new org.json.JSONArray());
        g.put("pinnedSessionIds", new org.json.JSONArray());
        return g;
    }

    /** 新装态 tables.workspaces（两实体各一条记录，sessionIds 空）。 */
    private static JSONObject freshTables(String defPath, String shortPath, String ts) throws Exception {
        JSONObject tables = new JSONObject();
        JSONObject ws = new JSONObject();
        ws.put(WS_DEFAULT_ID, wsRecord(defPath, "默认工作区", ts));
        ws.put(WS_SHORT_ID, wsRecord(shortPath, "娅伊工作区", ts));
        tables.put("workspaces", ws);
        return tables;
    }

    /** 一条工作区记录（path/title/sessionIds/createdAt/updatedAt，ISO-8601 时间戳）。 */
    private static JSONObject wsRecord(String path, String title, String ts) throws Exception {
        JSONObject r = new JSONObject();
        r.put("path", path);
        r.put("title", title);
        r.put("sessionIds", new org.json.JSONArray());
        r.put("createdAt", ts);
        r.put("updatedAt", ts);
        return r;
    }

    /** 幂等补一条工作区实体：tables.workspaces + workspaceIds 顺序都加（校验闸门两处都要在）。 */
    private static void ensureWsEntity(JSONObject root, JSONObject global, String id,
                                      String path, String title, String ts) throws Exception {
        JSONObject tables = root.optJSONObject("tables");
        if (tables == null) { tables = new JSONObject(); root.put("tables", tables); }
        JSONObject wsTable = tables.optJSONObject("workspaces");
        if (wsTable == null) { wsTable = new JSONObject(); tables.put("workspaces", wsTable); }
        if (!wsTable.has(id)) wsTable.put(id, wsRecord(path, title, ts));
        org.json.JSONArray ids = global.optJSONArray("workspaceIds");
        if (ids == null) { ids = new org.json.JSONArray(); global.put("workspaceIds", ids); }
        if (!hasWsId(global, id)) ids.put(id);
    }

    /** vc116：按 id 取 tables.workspaces 里的记录对象（无则 null）。 */
    private static JSONObject wsTableRecord(JSONObject root, String id) throws Exception {
        JSONObject tables = root.optJSONObject("tables");
        if (tables == null) return null;
        JSONObject wsTable = tables.optJSONObject("workspaces");
        if (wsTable == null) return null;
        return wsTable.optJSONObject(id);
    }

    /** vc116：取记录 path 字段（null 安全）。 */
    private static String recPath(JSONObject rec) {
        return rec == null ? null : rec.optString("path", "");
    }

    private static boolean hasWsId(JSONObject global, String id) throws Exception {
        org.json.JSONArray ids = global.optJSONArray("workspaceIds");
        if (ids == null) return false;
        for (int i = 0; i < ids.length(); i++) {
            if (id.equals(ids.optString(i))) return true;
        }
        return false;
    }

    private static boolean hasWsPath(JSONObject root, String path) throws Exception {
        JSONObject tables = root.optJSONObject("tables");
        if (tables == null) return false;
        JSONObject wsTable = tables.optJSONObject("workspaces");
        if (wsTable == null) return false;
        for (java.util.Iterator<String> it = wsTable.keys(); it.hasNext(); ) {
            JSONObject rec = wsTable.optJSONObject(it.next());
            if (rec != null && path.equals(rec.optString("path", ""))) return true;
        }
        return false;
    }

    /** ISO-8601 UTC 时间戳（yyyy-MM-dd'T'HH:mm:ss.SSS'Z'，引擎记录口径）。 */
    private static String isoNowUtc() {
        return new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
                java.util.Locale.US).format(new java.util.Date());
    }

    /** 原子写 JSON（先写 .tmp 再 rename，避免半截文件被引擎读到）。 */
    private static void atomicWriteJson(File f, JSONObject obj) throws Exception {
        File parent = f.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
            throw new Exception("workspace.json 父目录不可建: " + parent.getAbsolutePath());
        }
        File tmp = new File(f.getParentFile(), f.getName() + ".tmp");
        FileOutputStream o = new FileOutputStream(tmp);
        o.write(obj.toString(2).getBytes("UTF-8"));
        o.close();
        if (!tmp.renameTo(f)) {
            // vc113 修：rename 失败不静默，抛给外层 catch 落 boot-log 真话
            throw new Exception("workspace.json 原子 rename 失败: tmp=" + tmp.getAbsolutePath());
        }
    }

    // ---- ⑥ 桥件部署：A 批不部署（auth/bridge 源在 DSH-Go 侧，挂载依赖 import map 槽位，
    //      留 B 批决策）。/opt/dsh-app/auth/siwc/ 目录已建空，供 B 批落件。----

    // ---- ⑦ credentials 骨架（0600；值不写代码，迁移走 B 批）----

    static void ensureCredentials(File rootfs, String launcherToken) {
        File f = new File(rootfs, "root/.dsh/.credentials.yaml");
        if (f.isFile()) return;
        String yaml = "version: 1\nrefs: {}\n";
        if (launcherToken != null && !launcherToken.isEmpty()) {
            yaml = "version: 1\nrefs: {DEEPSEEK_API_KEY: \"" + launcherToken + "\"}\n";
        }
        writeFile(f, yaml, true);
    }

    // ---- ⑧ bridge.json：读 APK 侧现役 bridge.json（PhoneBridgeServer 写的，键名 socket），
    //      转写成 DSH-Go 活件形状（relay.cjs 读 abstract/tcpPort/token —— 2026-11-29 读 live
    //      relay.cjs 坐实）写进 guest 视图。socket=@name → abstract=name（去掉 @）。----

    static void writeBridgeConfig(Context ctx, File rootfs) {
        String socket = null, token = null;
        for (String path : BridgeConfig.locations(ctx, "bridge.json")) {
            try {
                JSONObject o = new JSONObject(readSmall(new File(path)));
                String s = o.optString("socket", "");
                if (s.startsWith("@")) {
                    socket = s.substring(1);
                    token = o.optString("token", null);
                    break;
                }
            } catch (Exception ignore) { /* 试下一个落点 */ }
        }
        if (socket == null) return; // 无现役桥：跳过（phone 工具降级，引擎照常起）
        try {
            JSONObject b = new JSONObject();
            b.put("v", 1);
            b.put("abstract", socket);
            b.put("tcpPort", JSONObject.NULL);
            if (token != null) b.put("token", token);
            writeFile(new File(rootfs, "var/lib/dsh-app/phone/bridge.json"), b.toString() + "\n", true);
        } catch (Exception ignore) {}
    }

    // ---- 工具 ----

    static String readSmall(File f) throws Exception {
        InputStream in = new FileInputStream(f);
        StringBuilder sb = new StringBuilder();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) > 0) sb.append(new String(buf, 0, n, "UTF-8"));
        in.close();
        return sb.toString();
    }

    static void writeFile(File f, String content, boolean privateMode) {
        try {
            File p = f.getParentFile();
            if (p != null) p.mkdirs();
            OutputStream o = new FileOutputStream(f);
            o.write(content.getBytes("UTF-8"));
            o.close();
            if (privateMode) {
                try {
                    java.nio.file.Files.setPosixFilePermissions(f.toPath(), perms(0600));
                } catch (Exception ignore) {}
            }
        } catch (Exception ignore) {}
    }

    /** assets → guest 路径拷贝；目标已存在且同长则跳过（幂等省 IO）。 */
    private static void copyAssetIfChanged(File rootfs, String assetName, File dst) throws Exception {
        copyAssetTo(assetName, dst);
    }

    /** vc41 ⑤：读 assets 件 sha256（闸门对尺用；读失败抛给调用方。自测壳 vc40 同款）。 */
    static String assetSha256(String assetName) throws Exception {
        Context ctx = AppCtx.get();
        InputStream in = ctx.getAssets().open(assetName);
        java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
        in.close();
        StringBuilder sb = new StringBuilder(64);
        for (byte b : md.digest())
            sb.append(Character.forDigit((b >> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
        return sb.toString();
    }

    /** vc52 ①：assets → 宿主任意路径逐字对拷。
     *  vc41 ②（vc39 施工单 D 项顺手件）：回灌判据升级为「长度+sha256」双一致 → 跳过
     *  （真幂等）——vc52 的"同长跳过"名不副实（同长不同内容照样回灌），assets 字节本就
     *  整读进内存，加 sha 代价小。deployLauncher 每次引擎启动经此写 rootfs 实体位
     *  （launcher.py/launcher-patch.py），此处堵死"长度巧合相同"的漏判。 */
    static void copyAssetTo(String assetName, File dst) throws Exception {
        Context ctx = AppCtx.get();
        InputStream in = ctx.getAssets().open(assetName);
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        in.close();
        byte[] data = bos.toByteArray();
        if (dst.isFile() && dst.length() == data.length) {
            String dstSha = MigImporter.sha256File(dst);
            String assetSha = assetSha256(assetName);
            if (dstSha.equalsIgnoreCase(assetSha)) return; // 内容一致：真幂等跳过
        }
        File p = dst.getParentFile();
        if (p != null) p.mkdirs();
        OutputStream o = new FileOutputStream(dst);
        o.write(data);
        o.close();
        try { dst.setExecutable(true, false); } catch (Exception ignore) {}
    }
}
