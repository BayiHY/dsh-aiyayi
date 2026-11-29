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
 */
public final class GuestSetup {

    public static final String ENGINE_PORT = "3090";
    public static final String PANEL_PORT = "3091";
    static final String DSH_HOME = "/root/.dsh-launch";
    /** launcher.py 红线闸门的第二实例白名单标记串（_is_second_instance_cmd 判据②）。 */
    static final String MARK = "aiyayi-launcher/second-instance";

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
        verifyPythonLauncher(rootfs); // vc42 ①：python3 路径存在性校验，失败显式报错不静默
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
        b.append("  [ -f /root/workspace/aiyayi-launcher/launcher.py ] && ! (exec 3<>/dev/tcp/127.0.0.1/3091) 2>/dev/null && ( cd /root/workspace/aiyayi-launcher && nohup /opt/python/bin/python3 launcher.py >> launcher.out 2>&1 & )\n");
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
                + "# B 批将在此追加 aiyayi-bridge / 伙伴预设的 insert 行（见台账 3.2#6）。\n"
                + "- id: plugin-manager\n"
                + "  config:\n"
                + "    fallbackRegistries:\n"
                + "      - https://registry.npmmirror.com/\n"
                + "      - https://registry.npmjs.org/\n";
        writeFile(new File(rootfs, "opt/dsh-app/ai.patch.yml"), yml, false);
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
        Context ctx = AppCtx.get();
        InputStream in = ctx.getAssets().open(assetName);
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        in.close();
        byte[] data = bos.toByteArray();
        if (dst.isFile() && dst.length() == data.length) return;
        File p = dst.getParentFile();
        if (p != null) p.mkdirs();
        OutputStream o = new FileOutputStream(dst);
        o.write(data);
        o.close();
        try { dst.setExecutable(true, false); } catch (Exception ignore) {}
    }
}
