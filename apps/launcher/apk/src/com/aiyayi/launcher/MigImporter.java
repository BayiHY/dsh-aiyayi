package com.aiyayi.launcher;

import android.content.Context;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermission;
import java.security.MessageDigest;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.Set;
import java.util.zip.GZIPInputStream;

import org.apache.commons.compress.archivers.tar.TarArchiveEntry;
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream;

/**
 * B 批迁移导入器（vc35）：把 mig_pack.py 产出的迁移包落进自家 rootfs。
 *
 * 数据流（对表 docs/20261129-B批迁移设计输入.md + mig_pack.py v1.0 fixture）：
 *   ① 定位包：APP external dir（getExternalFilesDir(null)）找 aiyayi-mig-pack-*.tar.gz
 *     + 同名 .manifest.json 最新对；缺失/不一致时走 HTTP 兜底（GET 3081
 *     /api/migrate/package?name=…，同机网络栈直连）——adb push 是打包器首选通路，
 *     HTTP 是 APP 侧第二通路，双保险。
 *   ② 校验：包 sha256 == manifest.archive.sha256（+bytes）；逐成员 sha256 在解包流内核对。
 *   ③ 解包映射（staging 先行，全过后原子 apply）：
 *        dsh-home/<rel>   → filesDir/runtime/rootfs/root/.dsh-launch/<rel>
 *        overlay/etc/<abs> → filesDir/runtime/rootfs/etc/<abs>
 *        overlay/opt/<abs> → filesDir/runtime/rootfs/opt/<abs>
 *   ④ 幂等（vc36 双模式）：标记文件 /root/.dsh-launch/.aiyayi-mig-applied 不存在=首迁——
 *      target-newer 件「备份后覆盖」（target 先复制为 <原路径>.pre-mig-bak-<ts> 留 rootfs
 *      内，再包内覆盖；模板解包 mtime 必然新于源，首迁场景拒=拒反）；标记存在=再迁——
 *      维持保护（target-newer 拒绝并记录，防引擎运行后重写的活件被旧包倒灌）。
 *      内容一致件永远 same 跳过。
 *   ⑤ mode 按 manifest 逐文件恢复（凭证 0600 / 其余 0644， Os.chmod）。
 *   ⑥ 依赖安装：落 /root/.dsh-launch/.mig-pending 标志位 + /opt/dsh-app/ay-mig-pnpm.sh
 *     （受守卫脚本），引擎下次拉起时 EngineManager innerCmd 前缀先 pnpm install 再 exec——
 *     不阻塞导入，不新增拉起失败面（pnpm 失败不挡引擎）。
 *
 * 不迁（设计口径）：会话历史 sessions/、语音模型 speech-to-text/、node_modules（现场重装）、
 * .bak/backup 垃圾（打包器已排除）。
 */
public final class MigImporter {

    public static final String ROOTFS = "runtime/rootfs";      // filesDir 相对
    public static final String DSH_HOME_GUEST = ROOTFS + "/root/.dsh-launch";
    static final String STAGING_PREFIX = "mig-staging-";       // filesDir/mig-staging-<ts>
    static final String PNPM_HOOK = "runtime/rootfs/opt/dsh-app/ay-mig-pnpm.sh";
    static final String PNPM_FLAG = "runtime/rootfs/root/.dsh-launch/.mig-pending";
    /**
     * 首迁标记（vc36）：rootfs 内 /root/.dsh-launch/.aiyayi-mig-applied。
     * 选型说明（报告口径）：选 rootfs 内标志文件而非 APP shared_prefs——标记语义属于
     * 「这份 guest 数据是否被迁移写过年」，与 rootfs 生命周期一致（用户清数据/换 rootfs
     * 时标记自然回到"未迁"态，重装 APP 也不会丢语义）；prefs 会在覆盖装时保留，反而可能
     * 让新 rootfs 被误判为"再迁"。文件由导入器写入（成员落位后），不含敏感值。
     */
    static final String APPLIED_FLAG = "runtime/rootfs/root/.dsh-launch/.aiyayi-mig-applied";
    static final String BAK_SUFFIX = ".pre-mig-bak";           // 备份件后缀：原名.pre-mig-bak-<ts>
    // ---- vc41 panel/ 热修族（生产壳对齐自测壳 vc39/vc40 件；路径与自测壳同形，
    //      热修包 manifest 可用 panel_version/VERSION 对尺——本壳闸门只认 launcher.py sha）----
    public static final String PANEL_DIR = "panel";
    static final String PANEL_LAUNCHER = PANEL_DIR + "/launcher.py";
    static final String PANEL_HOTFIX_FLAG = PANEL_DIR + "/.aiyayi-panel-hotfix";
    static final String HOTFIX_BAK_SUFFIX = ".pre-hotfix";     // 热修备份后缀：原名.pre-hotfix-<ts>
    public static final String HOTFIX_PREFIX = "aiyayi-panel-hotfix-";

    /** 进度回调（worker 线程调；phase: transfer|verify|place|deps|done）。 */
    public interface Progress {
        void on(String phase, String detail, int donePct);
    }

    /** 导入结果。 */
    public static final class Result {
        public boolean ok;
        public String error = "";
        public String packageName = "";
        public long membersApplied;      // 落位文件数
        public long membersSkippedNewer; // 目标更新被拒（幂等保护命中；仅再迁模式）
        public long membersSkippedSame;  // 幂等重跑：内容一致跳过
        public long membersFirstOverwrite; // vc36 首迁模式：备份后覆盖件数（target-newer 转 apply）
        public String conflictsDetail = ""; // 被拒清单（前 6 条；仅再迁模式）
        public String firstOverwriteDetail = ""; // vc36 首迁备份覆盖清单（前 6 条）
        public String errorFiles = "";      // sha 不符等坏件（前 6 条）
        public boolean firstMigration;      // 本轮是否首迁模式
        // ---- vc41 面板热修链黑匣子扩展（对齐自测壳 vc40 终态；3090 活腿①=startPanel
        //      assets 覆写 panel 真身，标记/黑匣子/闸门三件配套见本文件与 EngineManager）----
        public String panelAppliedDetail = ""; // panel/ 落位清单（前 6 条）
        public long panelApplied;              // panel/ 件落位数（含在 membersApplied 内）
        public boolean hotfixFlagWritten;      // 热修标记写盘是否成功
        public String hotfixFlagPath = "";     // 热修标记绝对路径（与读点同源对账）
        public String hotfixFlagError = "";    // 写盘失败原因（成功为空）
        public boolean hotfixFlagBefore;       // 标记在本轮导入前是否已在位（再导/首导对账）
        public String hotfixSha256 = "";       // 本轮落位的 panel/launcher.py sha256（前 64 字符）
        public String triggerSource = "other"; // vc40 A2 触发源留痕：deep-link/UI/boot/other
        public String gateDecision = "";       // vc41：startPanel 闸门判定回填（热修路径时非空）
        // ---- 2026-12-16 备份还原范围收窄：包内凭据/运行时件被拒清单（不覆盖现场凭据）----
        public long membersCredRejected;       // 本轮被拒的凭据/运行时件数
        public String credRejectedDetail = ""; // 被拒清单（前 6 条，供黑匣子）
    }

    /** 2026-12-16 备份还原范围收窄（李浩口径）：还原只含三样——插件本体+插件配置+dsh
     *  加载配置。凭据/运行时件一律不还原、不覆盖现场（治还原覆盖凭据→引擎 token 与面板
     *  账本错位→unauthorized）。判据=相对客位 DSH_HOME 的路径：顶层为凭据正本宿主
     *  (.credentials.yaml / channel-pack / dumate-provider / openai-gateway / credentials)
     *  或路径内带 credentials 段，命中即拒收（staging 已解出的也跳过、绝不触发 apply）。
     *  与 launcher.py 侧 _bk_is_credential_path 同口径双保险（APP 层 + 面板层各一道）。 */
    static boolean isCredentialPath(String rel) {
        if (rel == null) return false;
        String r = rel.replace('\\', '/');
        while (r.startsWith("./")) r = r.substring(2);
        if (r.startsWith("dsh-home/")) r = r.substring("dsh-home/".length());
        int slash = r.indexOf('/');
        String base = slash < 0 ? r : r.substring(0, slash);
        // ★只看首段（凭据正本相对 DSH_HOME 恒在顶层）：不能用 contains("credentials")——
        // 插件本体里 node_modules/dsh-aiyayi-model/src/credentials.js 等是合法源码，
        // 子串判据会误杀插件本体、破坏三样还原。
        return base.equals(".credentials.yaml") || base.equals("channel-pack")
                || base.equals("dumate-provider") || base.equals("openai-gateway")
                || base.equals("credentials") || base.equals(".mig-pending");
    }

    private MigImporter() {}

    // ==================== ① 包定位 ====================

    /** APP external dir 最新包对定位；返回 [tar, manifest] 或 null。 */
    public static File[] locateNewestPack(Context ctx) {
        File ext = ctx.getExternalFilesDir(null);
        if (ext == null) return null;
        File best = null;
        File[] files = ext.listFiles();
        if (files == null) return null;
        for (File f : files) {
            String n = f.getName();
            if (n.startsWith("aiyayi-mig-pack-") && n.endsWith(".tar.gz")) {
                File m = new File(ext, n.substring(0, n.length() - 7) + ".manifest.json");
                if (m.isFile() && (best == null || f.lastModified() > best.lastModified())) best = f;
            }
        }
        if (best == null) return null;
        return new File[]{best, new File(ext, best.getName().substring(0,
                best.getName().length() - 7) + ".manifest.json")};
    }

    /** HTTP 兜底：从 3081 面板拉包/manifest 落 external dir。name 空=先问 status 取最新包名。 */
    public static File[] downloadViaPanel(Context ctx, String panelPort, String name) throws Exception {
        File ext = ctx.getExternalFilesDir(null);
        if (ext == null) throw new Exception("APP external dir 不可用");
        String pkgName = name;
        if (pkgName == null || pkgName.isEmpty()) {
            String st = httpGet("http://127.0.0.1:" + panelPort + "/api/migrate/status");
            pkgName = new JSONObject(st).getJSONObject("state").optString("package", "");
            if (pkgName.isEmpty()) throw new Exception("面板无打包产物（status.package 空）");
            pkgName = pkgName.substring(pkgName.lastIndexOf('/') + 1);
        }
        String base = pkgName.endsWith(".tar.gz") ? pkgName.substring(0, pkgName.length() - 7) : pkgName;
        File tar = new File(ext, base + ".tar.gz");
        File man = new File(ext, base + ".manifest.json");
        httpDownload("http://127.0.0.1:" + panelPort + "/api/migrate/package?name="
                + java.net.URLEncoder.encode(base + ".tar.gz", "UTF-8"), tar);
        httpDownload("http://127.0.0.1:" + panelPort + "/api/migrate/package?name="
                + java.net.URLEncoder.encode(base + ".manifest.json", "UTF-8"), man);
        return new File[]{tar, man};
    }

    /**
     * vc41：面板热修包定位（APP external dir 的 aiyayi-panel-hotfix-*.tar.gz +
     * 同名 .manifest.json 对，manifest hotfix_seq 序号最新者）。
     * 生产壳口径：只吃声明 target_shell=launcher/panel 的包（无声明/selftest 专属=拒，
     * 防自测壳实验包误灌生产壳——hotfixSeqOf 内过滤）。
     * @return [tar, manifest] 或 null。
     */
    public static File[] locatePanelHotfixPack(Context ctx) {
        return locateHotfixPackBy(ctx, HOTFIX_PREFIX, false);
    }

    /** vc40 ⑧共用核：按 manifest 序号选最新热修包。生产壳口径（vc41）：只吃声明
     *  target_shell=launcher/panel 的包（无声明=selftest_only 实验包，拒）；序号同自测壳。
     *  @return [tar, manifest] 或 null；manifest 缺失/坏 JSON 的候选一律跳过（no manifest=no trust）。 */
    static File[] locateHotfixPackBy(Context ctx, String prefix, boolean selftestShell) {
        File ext = ctx.getExternalFilesDir(null);
        if (ext == null) return null;
        File[] files = ext.listFiles();
        if (files == null) return null;
        File best = null;
        int bestSeq = -1;
        for (File f : files) {
            String n = f.getName();
            if (!n.startsWith(prefix) || !n.endsWith(".tar.gz")) continue;
            File m = new File(ext, n.substring(0, n.length() - 7) + ".manifest.json");
            if (!m.isFile()) continue;
            int seq = hotfixSeqOf(m, n);
            if (seq < 0) continue; // 壳不适用
            if (best == null || seq > bestSeq) { best = f; bestSeq = seq; }
        }
        if (best == null) return null;
        return new File[]{best, new File(ext, best.getName().substring(0,
                best.getName().length() - 7) + ".manifest.json")};
    }

    /** vc40 ⑧：候选包的序号提取 + 壳适用过滤（生产壳=只认 launcher/panel 声明包）。
     *  @return 序号（>=0）；壳不适用/manifest 坏 JSON=-1（坏 manifest 不吃文件名兜底——no trust）。 */
    static int hotfixSeqOf(File manifest, String tarName) {
        int seq;
        try {
            JSONObject o = new JSONObject(new String(
                    java.nio.file.Files.readAllBytes(manifest.toPath()), "UTF-8"));
            // 壳适用性（生产壳 vc41 口径）：selftest_only=true 或 target_shell=声明
            // selftest → 拒；声明 launcher/panel → 收；无声明 → 拒（防自测实验包误灌生产壳）
            String shell = o.optString("target_shell", "");
            if (shell.isEmpty()) shell = o.optString("variant", "");
            boolean selfOnly = o.optBoolean("selftest_only", false);
            if (selfOnly) return -1;
            if (!"launcher".equalsIgnoreCase(shell) && !"panel".equalsIgnoreCase(shell)) return -1;
            seq = o.optInt("hotfix_seq", -1);
            if (seq < 0) {
                // 次选：note 内 trial<n>，再文件名内 -trial<n>
                java.util.regex.Matcher mt = java.util.regex.Pattern
                        .compile("trial(\\d+)").matcher(o.optString("note", ""));
                if (mt.find()) seq = Integer.parseInt(mt.group(1));
            }
            if (seq <= 0) {
                java.util.regex.Matcher mf = java.util.regex.Pattern
                        .compile("-trial(\\d+)").matcher(tarName);
                if (mf.find()) seq = Integer.parseInt(mf.group(1));
            }
        } catch (Throwable ignore) {
            return -1; // manifest 坏=不选（no trust，文件名兜底也不给）
        }
        return Math.max(seq, 0);
    }

    /** vc41：热修标记路径单点拼（读写同源对账——vc39 法医单 ②教训：
     *  路径语义只此一处定义，写/读/清三方全走本方法）。 */
    public static File panelHotfixFlagFile(Context ctx) {
        return new File(ctx.getFilesDir(), PANEL_HOTFIX_FLAG);
    }

    /** vc41：热修标记是否存在（startPanel 闸门读 + 触发口状态行读）。 */
    public static boolean panelHotfixActive(Context ctx) {
        return panelHotfixFlagFile(ctx).isFile();
    }

    /** vc41：清除热修标记 + 立即用 APK 内置 assets 回灌部署件（恢复官方版；
     *  由触发口在 stopPanel 后、startPanel 前调用——先停面板再回灌，bind 释放后
     *  文件可写。标记路径走 panelHotfixFlagFile 单点。
     *  @return null=成功；否则错误描述。 */
    public static String clearPanelHotfix(Context ctx) {
        try {
            File flag = panelHotfixFlagFile(ctx);
            if (flag.isFile()) flag.delete();
            File dst = new File(ctx.getFilesDir(), PANEL_LAUNCHER);
            GuestSetup.copyAssetTo("rootfs/launcher.py", dst);
            return null;
        } catch (Throwable t) {
            return t.getClass().getSimpleName()
                    + (t.getMessage() == null ? "" : (": " + t.getMessage()));
        }
    }

    // ==================== ② 校验 ====================

    /** 总包校验：sha256+bytes 对 manifest.archive；manifest 基本字段在位。 */
    static void verifyArchive(File tar, JSONObject manifest) throws Exception {
        JSONObject arc = manifest.optJSONObject("archive");
        if (arc == null) throw new Exception("manifest 缺 archive 段");
        String want = arc.optString("sha256", "");
        long wantBytes = arc.optLong("bytes", -1);
        if (want.length() != 64) throw new Exception("manifest.archive.sha256 非法");
        if (wantBytes >= 0 && tar.length() != wantBytes)
            throw new Exception("包大小不符：实 " + tar.length() + "B manifest 记 " + wantBytes + "B");
        String got = sha256File(tar);
        if (!got.equalsIgnoreCase(want))
            throw new Exception("包 sha256 不符：expect=" + want.substring(0, 16) + "… got="
                    + got.substring(0, 16) + "…（传输损坏或串包，拒绝导入）");
    }

    // ==================== ③④⑤ 解包+幂等落位 ====================

    /**
     * 全量导入：verify → staging 解包（流内逐成员 sha 核对）→ 冲突预检 → apply（tmp+rename）。
     * 任一环节失败抛异常（staging 留存供诊断，目标目录零污染）。
     */
    /** 标准入口（迁移主链等既有调用）：vc40 A2 triggerSource 默认 boot（随 APP
     *  启动/页面链跑、无显式触发语义的调用都归 boot）。 */
    public static Result importPack(Context ctx, File tar, JSONObject manifest, Progress cb) {
        return importPack(ctx, tar, manifest, cb, "boot");
    }

    /** vc40 A2 对齐：触发源留痕重载——triggerSource ∈ {deep-link, UI, boot, other}，
     *  原样进黑匣子 result JSON 的 triggerSource 字段（谁在触发导入一眼可查）。 */
    public static Result importPack(Context ctx, File tar, JSONObject manifest, Progress cb,
                                    String triggerSource) {
        Result r = new Result();
        r.packageName = tar.getName();
        if (triggerSource != null && !triggerSource.isEmpty()) r.triggerSource = triggerSource;
        File filesDir = ctx.getFilesDir();
        File rootfs = new File(filesDir, ROOTFS);
        File home = new File(filesDir, DSH_HOME_GUEST);
        if (!new File(rootfs, "root").isDirectory() || !EngineManager.rootfsDir(ctx).isDirectory()) {
            r.error = "自家 rootfs 未就绪（先拉起环境一次完成自举）";
            return r;
        }
        if (!home.isDirectory()) { // 极早期 rootfs（引擎从未拉起）：建骨架（GuestSetup 拉起链会重建）
            home.mkdirs();
        }
        File staging = new File(filesDir, STAGING_PREFIX + System.currentTimeMillis());
        try {
            if (cb != null) cb.on("verify", "总包 sha256", 5);
            verifyArchive(tar, manifest);
            org.json.JSONArray farr = manifest.optJSONArray("files");
            if (farr == null || farr.length() == 0) throw new Exception("manifest 缺 files 段");
            java.util.Map<String, JSONObject> expect = new java.util.HashMap<>();
            for (int i = 0; i < farr.length(); i++) {
                JSONObject f = farr.getJSONObject(i);
                expect.put(f.getString("tar"), f);
            }
            // ---- vc36 首迁判定：标记不存在=首迁（target-newer 件备份后覆盖）----
            File appliedFlag = new File(filesDir, APPLIED_FLAG);
            final boolean first = !appliedFlag.isFile();
            r.firstMigration = first;

            // ---- 解包进 staging（流内逐成员 sha256）----
            if (cb != null) cb.on("verify", "逐成员 sha256", 10);
            InputStream rawIn = new FileInputStream(tar);
            GZIPInputStream gz = new GZIPInputStream(rawIn, 1 << 16);
            TarArchiveInputStream tis = new TarArchiveInputStream(gz);
            long seen = 0;
            int total = expect.size();
            byte[] buf = new byte[1 << 16];
            for (TarArchiveEntry te; (te = tis.getNextTarEntry()) != null; ) {
                if (!te.isFile()) continue; // 目录条目：apply 时 mkdirs 兜
                String name = te.getName();
                if (name.contains("..") || name.startsWith("/"))
                    throw new SecurityException("tar 条目越界: " + name);
                JSONObject ef = expect.get(name);
                if (ef == null) throw new SecurityException("manifest 外条目: " + name);
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                File out = new File(staging, name);
                File parent = out.getParentFile();
                if (parent != null) parent.mkdirs();
                OutputStream o = new FileOutputStream(out);
                long left = te.getSize();
                long written = 0;
                while (left > 0) {
                    int chunk = (int) Math.min(buf.length, left);
                    int rd = tis.read(buf, 0, chunk);
                    if (rd < 0) break;
                    md.update(buf, 0, rd);
                    o.write(buf, 0, rd);
                    written += rd;
                    left -= rd;
                }
                o.close();
                if (written != ef.getLong("size"))
                    throw new Exception("成员 size 不符: " + name);
                String hex = hex(md.digest());
                if (!hex.equalsIgnoreCase(ef.getString("sha256")))
                    throw new Exception("成员 sha256 不符: " + name);
                seen++;
                if (cb != null && seen % 40 == 0)
                    cb.on("verify", "逐成员 sha256 " + seen + "/" + total,
                            10 + (int) (seen * 30L / Math.max(1, total)));
            }
            tis.close();
            if (seen != total)
                throw new Exception("成员数 " + seen + " != manifest " + total);

            // ---- 冲突预检 + apply（tmp→rename；幂等；vc36 双模式）----
            if (cb != null) cb.on("place", first ? "落位（首迁模式）" : "落位（幂等比对）", 45);
            java.util.List<String> conflicts = new java.util.ArrayList<>();
            java.util.List<String> firstOver = new java.util.ArrayList<>();
            java.util.List<String> errs = new java.util.ArrayList<>();
            java.util.List<String> conflictsAll = new java.util.ArrayList<>();
            java.util.List<String> firstOverAll = new java.util.ArrayList<>();
            java.util.List<String> errsAll = new java.util.ArrayList<>();
            // ---- vc41 panel/ 热修族盘点（对齐自测壳 vc39：纯 panel 包=跳过依赖钩子/首迁标记）----
            boolean hasNonPanel = false;
            for (String n : expect.keySet()) {
                if (!n.startsWith(PANEL_DIR + "/")) { hasNonPanel = true; break; }
            }
            java.util.List<String> panelLines = new java.util.ArrayList<>();
            java.util.List<String> panelLinesAll = new java.util.ArrayList<>();
            final int[] panelAppliedCount = {0}; // panel/ 实际落位件数（备份动作不计）
            // ---- vc44 ⑥：host 插件补装（改 staging 副本，随 apply 落位）----
            String harnessNote = patchHarnessRemote(staging, "0.6.8");
            if (harnessNote != null && errsAll != null) errsAll.add("[harness] " + harnessNote);

            java.util.List<String> mtimeLines = new java.util.ArrayList<>();
            java.util.List<String> credRejectedLines = new java.util.ArrayList<>();
            long ts = System.currentTimeMillis();
            int done = 0;
            for (String name : new java.util.TreeSet<>(expect.keySet())) {
                // 2026-12-16 范围收窄：凭据/运行时件拒收——解包已在 staging，但绝不落位、
                // 不覆盖现场凭据（治还原覆盖 .credentials.yaml → token 错位 unauthorized）。
                if (isCredentialPath(name)) {
                    r.membersCredRejected++;
                    if (credRejectedLines.size() < 6) credRejectedLines.add(name);
                    continue;
                }
                JSONObject ef = expect.get(name);
                File src = new File(staging, name);
                File dst = mapTarget(filesDir, name);
                if (dst == null) { errs.add(name + " (未知布局段)"); errsAll.add(name + " (未知布局段)"); done++; continue; }
                try {
                    boolean isPanel = name.startsWith(PANEL_DIR + "/");
                    String decision = decide(dst, src, ef);
                    if ("same".equals(decision)) {
                        r.membersSkippedSame++;
                    } else if ("target-newer".equals(decision)) {
                        long dstM = dst.lastModified();
                        long srcM = ef.optLong("mtime_ns", 0) / 1_000_000L;
                        mtimeLines.add(name + " target_mtime=" + dstM + " src_mtime=" + srcM
                                + " delta_ms=" + (dstM - srcM));
                        // vc39 对齐：panel/ 热修件不走首迁备份覆盖——面板活件任何场景被旧版本
                        // 倒灌都是回归（panel 件的"新"语义与 rootfs 模板解包 mtime 无关）。
                        if (first && !isPanel) {
                            // vc36 首迁：备份后覆盖（模板解包时刻的 mtime 必然新于源，
                            // 首迁场景 target-newer 系统性误判——备份保底后用包内版本）
                            File bak = new File(dst.getParentFile(),
                                    dst.getName() + BAK_SUFFIX + "-" + ts);
                            copyFile(dst, bak);
                            chmod(bak, (int) parseMode(ef.optString("mode", "644")));
                            applyOne(dst, src, (int) parseMode(ef.optString("mode", "644")));
                            r.membersFirstOverwrite++;
                            firstOverAll.add(name);
                            if (firstOver.size() < 6) firstOver.add(name);
                        } else {
                            r.membersSkippedNewer++;
                            conflictsAll.add(name);
                            if (conflicts.size() < 6) conflicts.add(name);
                        }
                    } else {
                        // vc41：panel/ 件 apply 前备份 <原名>.pre-hotfix-<ts>（一键回滚可用；
                        // 备份随源 mode 落盘，失败不阻断——备份只是保险不是闸门）。
                        if (isPanel && dst.isFile()) {
                            try {
                                File bak = new File(dst.getParentFile(),
                                        dst.getName() + HOTFIX_BAK_SUFFIX + "-" + ts);
                                copyFile(dst, bak);
                                chmod(bak, (int) parseMode(ef.optString("mode", "644")));
                                panelLinesAll.add("backup:" + bak.getName());
                            } catch (Exception ignore) { }
                        }
                        applyOne(dst, src, (int) parseMode(ef.optString("mode", "644")));
                        r.membersApplied++;
                        if (isPanel) {
                            panelAppliedCount[0]++;
                            panelLinesAll.add(name);
                            if (panelLines.size() < 6) panelLines.add(name);
                            // vc40 ⑤ 对齐：落位 panel/launcher.py 的 sha256 进黑匣子
                            //（startPanel 侧据此与 manifest/assets 对尺）
                            if (PANEL_LAUNCHER.equals(name)) {
                                try { r.hotfixSha256 = sha256File(dst); }
                                catch (Exception is) { r.hotfixSha256 = "sha-err:" + is.getClass().getSimpleName(); }
                            }
                        }
                    }
                } catch (Exception e) {
                    String line = name + " (" + e.getMessage() + ")";
                    errsAll.add(line);
                    if (errs.size() < 6) errs.add(line);
                }
                done++;
                if (cb != null && done % 40 == 0)
                    cb.on("place", "落位 " + done + "/" + total,
                            45 + (int) (done * 45L / Math.max(1, total)));
            }
            r.conflictsDetail = join(conflicts);
            r.firstOverwriteDetail = join(firstOver);
            r.errorFiles = join(errs);
            r.credRejectedDetail = join(credRejectedLines);

            // ---- vc36 结果落盘（APP external dir；失败静默不影响导入）----
            // vc40 ④ 对齐：热修标记写盘挪到 writeResultFile 之前——黑匣子必须携带 flag
            // 写盘结果（vc39 教训：写点在黑匣子之后且异常全吞，flag 失败永久不可见）。
            String pkgSha = "";
            try { pkgSha = MigImporter.sha256File(tar); } catch (Exception ignore) { }

            // ---- vc41：panel/ 件有落位 → 写热修标记（startPanel 见此跳过 assets 覆盖）----
            r.hotfixFlagBefore = MigImporter.panelHotfixActive(ctx);
            if (!panelLinesAll.isEmpty()) {
                try {
                    File hf = panelHotfixFlagFile(ctx); // 路径单点（读点同源）
                    File hp = hf.getParentFile();
                    if (hp != null) hp.mkdirs();
                    java.io.FileOutputStream fo = new java.io.FileOutputStream(hf);
                    fo.write(("panel-hotfix-at=" + ts + "\npackage=" + tar.getName() + "\n")
                            .getBytes("UTF-8"));
                    fo.close();
                    chmod(hf, 0644);
                    r.hotfixFlagWritten = hf.isFile();
                    r.hotfixFlagPath = hf.getAbsolutePath();
                    if (!r.hotfixFlagWritten)
                        r.hotfixFlagError = "写入后 isFile()=false（不可解，需宿主侧核文件系统）";
                    if (r.hotfixFlagWritten)
                        BootLogFeed.ok("vc41 面板热修标记写盘 ok：" + hf.getAbsolutePath()
                                + "（T1 时序：标记先行，闸门在下次拉起判定）");
                } catch (Exception fe) {
                    // 不吞——落 BootLogFeed.fail（boot log 可见）+ 黑匣子带原因
                    r.hotfixFlagError = fe.getClass().getSimpleName()
                            + (fe.getMessage() == null ? "" : (": " + fe.getMessage()));
                    try { BootLogFeed.fail("vc41 面板热修标记写盘失败：" + r.hotfixFlagError
                            + " —— 下次面板拉起将被 assets 回灌（热修失效风险）"); } catch (Throwable ignore2) {}
                }
            }
            r.panelAppliedDetail = join(panelLines);
            r.panelApplied = panelAppliedCount[0];

            writeResultFile(ctx, r, conflictsAll, firstOverAll, errsAll, mtimeLines,
                    panelLinesAll, pkgSha);

            // ---- 首迁标记（成员落位成功后写；再迁模式幂等重写）----
            // vc39 对齐：纯 panel/ 热修包不动迁移首迁标记（语义=面板件更新，不是 guest 家当迁移）
            if (hasNonPanel) try {
                File fp = appliedFlag.getParentFile();
                if (fp != null) fp.mkdirs();
                java.io.FileOutputStream fo = new java.io.FileOutputStream(appliedFlag);
                fo.write(("applied-at=" + ts + "\npackage=" + tar.getName() + "\n")
                        .getBytes("UTF-8"));
                fo.close();
                chmod(appliedFlag, 0644);
            } catch (Exception ignore) { /* 标记写失败不阻断（下次仍按首迁，安全侧） */ }

            // ---- ⑥ 依赖安装标志位 + 守卫脚本（引擎下次拉起先 pnpm install）----
            // vc39 对齐：纯 panel/ 热修包跳过依赖钩子（面板件不需要 pnpm；写 .mig-pending
            // 会让下次引擎拉起白跑一遍 install 链）。
            if (cb != null) cb.on("deps", hasNonPanel ? "落依赖安装标志位" : "纯面板热修：跳过依赖钩子", 92);
            if (hasNonPanel) writeFlagAndHook(filesDir);

            rmrf(staging); // 成功才清 staging；失败路径留存诊断
            // ---- vc40 ⑨ 对齐：staging 历史清扫（本次已成功落位 → mig-staging-* 老废料一并收）----
            try {
                File[] kids = filesDir.listFiles();
                if (kids != null) for (File k : kids) {
                    String kn = k.getName();
                    if (k.isDirectory() && kn.startsWith(STAGING_PREFIX)
                            && !k.getAbsolutePath().equals(staging.getAbsolutePath()))
                        rmrfQuiet(k);
                }
            } catch (Throwable ignore) { /* 清扫失败不影响导入结果 */ }

            // ---- r6 裁决①：cordis.patch.yml 数组格式预校验（迁移写入后把关）----
            // 破坏 top-level array 格式的迁移落位（如包内该文件是非数组形态）会让
            // dsh-app-boot overlay 解析器硬拒（parsePatchList 必须数组）→ 引擎 exitCode=1。
            String patchCheck = validatePatchArray(new File(home, "profiles/web/cordis.patch.yml"));
            if (patchCheck != null) {
                // 非法=拒绝接受迁移结果（保留文件供诊断，但置 FAILED 口径让上层如实报）
                r.errorFiles = join(errsAll) + (errsAll.isEmpty() ? "" : "; ")
                        + "[patch-yaml] cordis.patch.yml 非 top-level array（引擎将拒载）：" + patchCheck;
                BootLogFeed.fail("迁移落位的 cordis.patch.yml 格式非法：" + patchCheck
                        + " —— 引擎拉起将被解析器拒绝；r6 自愈兜底可在拉起前重置");
            }
            if (cb != null) cb.on("done", "导入完成", 100);
            r.ok = true;
            // 2026-12-16（agent-5 根因闭环）：导入完成后若引擎已在运行（token 在手），
            // 立即重发账本刷新面板 runtime-url——治"还原/导入链自行重启引擎→token 轮换
            // →账本留旧值→进 DSH unauthorized"。引擎未起则不动（下次拉起链 start 成功
            // 路径 persistToken→announceRuntimeUrl 天然闭环）。
            try { EngineManager.refreshAnnounce(ctx); } catch (Throwable ignore) {}
            return r;
        } catch (Exception e) {
            r.error = e.getClass().getSimpleName() + ": " + (e.getMessage() == null ? "" : e.getMessage());
            // vc36：失败也落盘（结果文件=排查唯一黑匣子）
            writeResultFile(ctx, r, new java.util.ArrayList<String>(),
                    new java.util.ArrayList<String>(),
                    new java.util.ArrayList<String>(),
                    new java.util.ArrayList<String>(),
                    new java.util.ArrayList<String>(), "");
            rmrfQuiet(staging);
            return r;
        }
    }

    /** 包内路径 → rootfs 内目标（null=未知布局段）。 */
    static File mapTarget(File filesDir, String tarName) {
        if (tarName.startsWith("dsh-home/"))
            return new File(filesDir, DSH_HOME_GUEST + "/" + tarName.substring("dsh-home/".length()));
        if (tarName.startsWith("overlay/etc/"))
            return new File(filesDir, ROOTFS + "/etc/" + tarName.substring("overlay/etc/".length()));
        if (tarName.startsWith("overlay/opt/"))
            return new File(filesDir, ROOTFS + "/opt/" + tarName.substring("overlay/opt/".length()));
        // ---- vc41 panel/ 热修族（对齐自测壳 vc39 映射表；config.json/panel-ledger 等
        //      壳层自管件仍拒收——见 EngineManager.startPanel：config.json 由壳层重写）----
        if (tarName.startsWith(PANEL_DIR + "/")) {
            // launcher.py：宿主侧部署件（startPanel 文件 bind 挂点，面板重启链直接消费）
            if (tarName.equals(PANEL_LAUNCHER))
                return new File(filesDir, PANEL_LAUNCHER);
            // VERSION：面板侧人读版本号（随热修包分发；本壳闸门对尺只认 sha，VERSION 仅落位展示）
            if (tarName.equals(PANEL_DIR + "/VERSION"))
                return new File(filesDir, PANEL_DIR + "/VERSION");
            return null; // icons/ 与其余：本壳面板无此布局，不收（无此布局=未知布局段）
        }
        return null;
    }

    /**
     * 幂等决策：missing=落位 / same=内容一致跳过 / target-newer=目标更新拒绝 / apply=源更新覆盖。
     * 内容一致判定：目标存在且长度+sha256 与 manifest 一致 → same（真幂等，不看时间戳）。
     * 时间戳判定兜底：目标 lastModified 比源 mtime（manifest, ms）新 → target-newer。
     *
     * <p>vc40 ⑥ 对齐：panel/ 件豁免 target-newer 拒绝——回灌残留（曾中途被 assets 覆写回
     * APK 版）的落位件 mtime 必然新于包内 mtime，时间戳兜底会把"该热修"误判成
     * "目标更新拒绝"→ 再导热修包卡死。panel/ 件跳过时间戳兜底，只认内容（same/apply）；
     * 倒灌防护仍由 startPanel 闸门（vc41 ①）承担，双闸各司其职。</p>
     */
    static String decide(File dst, File src, JSONObject ef) throws Exception {
        if (!dst.isFile()) return "apply";
        if (dst.length() == ef.getLong("size")
                && sha256File(dst).equalsIgnoreCase(ef.getString("sha256"))) return "same";
        boolean isPanelMember = ef.optString("tar", "").startsWith(PANEL_DIR + "/");
        if (!isPanelMember) {
            long srcMs = ef.optLong("mtime_ns", 0) / 1_000_000L;
            if (srcMs > 0 && dst.lastModified() > srcMs + 1500) return "target-newer";
        }
        return "apply";
    }

    /** 单文件落位：tmp 写 + rename 原子换入 + mode 恢复。 */
    static void applyOne(File dst, File src, int mode) throws Exception {
        File parent = dst.getParentFile();
        if (parent != null) parent.mkdirs();
        File tmp = new File(parent, "." + dst.getName() + ".migtmp");
        copyFile(src, tmp);
        if (tmp.exists() && dst.exists()) dst.delete(); // rename 前清位（同 FS 内 rename 原子）
        if (!tmp.renameTo(dst)) {
            // 跨设备/目标占用兜底：直接拷
            copyFile(src, dst);
            tmp.delete();
        }
        chmod(dst, mode);
    }

    static long parseMode(String octal) {
        try {
            String s = octal.trim();
            if (s.startsWith("0o")) s = s.substring(2);
            return Long.parseLong(s, 8);
        } catch (Exception e) {
            return 0644;
        }
    }

    static void chmod(File f, int mode) {
        try { android.system.Os.chmod(f.getAbsolutePath(), mode); } catch (Throwable t) {
            try { Files.setPosixFilePermissions(f.toPath(), perms(mode)); } catch (Throwable ignore) {}
        }
    }

    static Set<PosixFilePermission> perms(int mode) {
        Set<PosixFilePermission> s = new HashSet<>();
        if ((mode & 0400) != 0) s.add(PosixFilePermission.OWNER_READ);
        if ((mode & 0200) != 0) s.add(PosixFilePermission.OWNER_WRITE);
        if ((mode & 0100) != 0) s.add(PosixFilePermission.OWNER_EXECUTE);
        if ((mode & 0040) != 0) s.add(PosixFilePermission.GROUP_READ);
        if ((mode & 0020) != 0) s.add(PosixFilePermission.GROUP_WRITE);
        if ((mode & 0010) != 0) s.add(PosixFilePermission.GROUP_EXECUTE);
        if ((mode & 0004) != 0) s.add(PosixFilePermission.OTHERS_READ);
        if ((mode & 0002) != 0) s.add(PosixFilePermission.OTHERS_WRITE);
        if ((mode & 0001) != 0) s.add(PosixFilePermission.OTHERS_EXECUTE);
        return s;
    }

    /** 依赖安装标志位 + 守卫脚本（幂等重写）。vc36：三级 pnpm 获取链+状态文件。 */
    /**
     * r6 裁决①：cordis.patch.yml top-level array 预校验。
     * @return null=合法（strip 注释/空行后首字符必须 '['）；否则返回违规描述。
     */
    static String validatePatchArray(File f) {
        if (!f.isFile()) return null; // 不存在=引擎用默认层，不在此管
        try {
            java.io.BufferedReader r = new java.io.BufferedReader(new java.io.FileReader(f));
            String line;
            while ((line = r.readLine()) != null) {
                String t = line.trim();
                if (t.isEmpty() || t.startsWith("#")) continue;
                r.close();
                if (t.startsWith("[")) return null;
                if (t.startsWith("-")) return null; // YAML 数组另一形态（- item 顶格）同样合法
                return "strip 注释后首个非空行以 '" + t.substring(0, Math.min(1, t.length()))
                        + "' 开头（应为 '[' 或 '-'），实为映射/其他：" + t.substring(0, Math.min(40, t.length()));
            }
            r.close();
            return "文件无有效内容（空/全注释）";
        } catch (Exception e) {
            return "读取失败 " + e.getClass().getSimpleName();
        }
    }

    static void writeFlagAndHook(File filesDir) throws Exception {
        File flag = new File(filesDir, PNPM_FLAG);
        File parent = flag.getParentFile();
        if (parent != null) parent.mkdirs();
        FileOutputStream fo = new FileOutputStream(flag);
        fo.write("pnpm-install-pending\n".getBytes("UTF-8"));
        fo.close();
        chmod(flag, 0644);
        File hook = new File(filesDir, PNPM_HOOK);
        File hp = hook.getParentFile();
        if (hp != null) hp.mkdirs();
        // vc36 三级获取链：①直接 pnpm ②corepack pnpm ③corepack enable 后 pnpm；
        // 每级失败原因进日志；全程写 DSH_HOME/.mig-guard-status.json
        // （phase/pnpm获取路径/install结果/失败原因）——迁移页"依赖安装"阶段行读它。
        String sh = "#!/bin/sh\n"
                + "# vc35 B批迁移：迁移包落位后的依赖安装守卫（EngineManager innerCmd 前缀调用）。\n"
                + "# vc36：三级 pnpm 获取链（直接pnpm / corepack pnpm / corepack enable）+\n"
                + "# 状态文件 DSH_HOME/.mig-guard-status.json（每次执行覆盖写）。\n"
                + "LOG=/tmp/ay-mig-pnpm.log\n"
                + "ST=/root/.dsh-launch/.mig-guard-status.json\n"
                + "FLAG=/root/.dsh-launch/.mig-pending\n"
                + "[ -f \"$FLAG\" ] || exit 0\n"
                + "wr() { printf '{\"ts\":\"%s\",\"phase\":\"%s\",\"pnpm_path\":\"%s\",\"install\":\"%s\",\"fail\":\"%s\"}\\n' "
                + "\"$(date -u '+%Y-%m-%dT%H:%M:%SZ')\" \"$1\" \"$2\" \"$3\" \"$4\" > \"$ST.tmp\" 2>/dev/null "
                + "&& mv \"$ST.tmp\" \"$ST\" 2>/dev/null; }\n"
                + "wr running none pending -\n"
                + "echo '[mig] pnpm install (migrated deps)' >> \"$LOG\" 2>/dev/null\n"
                + "PNPM=\"\"; WHY=\"\"\n"
                + "if command -v pnpm >/dev/null 2>&1; then\n"
                + "  PNPM=\"pnpm\"\n"
                + "else\n"
                + "  WHY=\"no pnpm in PATH\"\n"
                + "  if command -v corepack >/dev/null 2>&1; then\n"
                + "    if corepack pnpm --version >/dev/null 2>&1; then\n"
                + "      PNPM=\"corepack pnpm\"\n"
                + "    else\n"
                + "      echo \"[mig] tier2 corepack pnpm failed:\" $(corepack pnpm --version 2>&1 | tail -1) >> \"$LOG\" 2>/dev/null\n"
                + "      if corepack enable >> \"$LOG\" 2>&1 && command -v pnpm >/dev/null 2>&1; then\n"
                + "        PNPM=\"pnpm\"\n"
                + "      else\n"
                + "        WHY=\"corepack pnpm failed and corepack enable did not yield pnpm\"\n"
                + "      fi\n"
                + "    fi\n"
                + "  else\n"
                + "    WHY=\"$WHY; no corepack either\"\n"
                + "  fi\n"
                + "fi\n"
                + "if [ -n \"$PNPM\" ]; then\n"
                + "  # r9（第七场定案）：面板依赖照旧 + 引擎包必须落 /opt/dsh——原脚本只装 profiles/web 却报 ok 是假绿灯（r7 案实证）。\n"
                + "  # vc80：panel 段 cd 前先判目录——minimal rootfs 包内无 profiles/web（dsh-launch 条目 0），\n"
                + "  # cd 必败且曾把整个守卫拖 ~55s（boot-log 实证）。目录缺失说明面板 web 依赖还没铺，\n"
                + "  # panel 段无从谈起，记 skip 不算 failed；守卫核心语义（/opt/dsh 引擎依赖正装 +\n"
                + "  # bin.js 自证清标志）不受影响——该装的引擎包照装，不跳过。\n"
                + "  if [ ! -d /root/.dsh-launch/profiles/web ]; then\n"
                + "    echo '[mig] panel dir absent (minimal rootfs), skip panel deps' >> \"$LOG\" 2>/dev/null\n"
                + "  elif (cd /root/.dsh-launch/profiles/web && $PNPM install --registry=https://registry.npmjs.org >> \"$LOG\" 2>&1); then\n"
                + "    echo '[mig] panel deps ok' >> \"$LOG\" 2>/dev/null\n"
                + "  else\n"
                + "    wr done \"$PNPM\" failed \"panel pnpm install exited nonzero (see LOG)\"\n"
                + "    echo '[mig] panel pnpm install FAILED (flag kept, retry next launch)'\n"
                + "  fi\n"
                + "  # 引擎包正装：/opt/dsh 无清单时引最小壳（引擎根依赖），有清单直接 install。\n"
                + "  # vc84：bin.js 已在位时跳过引擎段——防降级（base 骨架钉 rc.1，导入收尾可能已\n"
                + "  # npm install 到 rc.5；pnpm 不读 package-lock.json，无条件 install 会按钉版装回 rc.1）。\n"
                + "  if [ -f /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js ]; then\n"
                + "    echo '[mig] engine deps already ok (bin.js present), skip engine install' >> \"$LOG\" 2>/dev/null\n"
                + "  else\n"
                + "    [ -d /opt/dsh ] || mkdir -p /opt/dsh\n"
                + "    if [ ! -f /opt/dsh/package.json ]; then\n"
                + "      printf '{\"name\":\"dsh-engine-root\",\"private\":true,\"dependencies\":{\"@deepseek-ai/dsh\":\"latest\"}}\\n' > /opt/dsh/package.json 2>>\"$LOG\"\n"
                + "    fi\n"
                + "    if (cd /opt/dsh && $PNPM install >> \"$LOG\" 2>&1); then\n"
                + "      echo '[mig] engine deps ok' >> \"$LOG\" 2>/dev/null\n"
                + "    else\n"
                + "      echo '[mig] engine pnpm install FAILED (see LOG)' >> \"$LOG\" 2>/dev/null\n"
                + "      # 换代修复（与自测壳同款）：pnpm 装失败兜底 npm 从零装（12-04 案5 已验证救援路径，\n"
                + "      # 落最小骨架 package.json 已备，rootfs 自带 node+npm；不再只留 flag 重试放任引擎带空 /opt/dsh 启动。\n"
                + "      if command -v npm >/dev/null 2>&1; then\n"
                + "        echo '[mig] engine pnpm failed, fallback npm install (rescue precedent)' >> \"$LOG\" 2>/dev/null\n"
                + "        if (cd /opt/dsh && npm install >> \"$LOG\" 2>&1); then\n"
                + "          echo '[mig] engine npm fallback install ok' >> \"$LOG\" 2>/dev/null\n"
                + "        else\n"
                + "          echo '[mig] engine npm fallback install FAILED (flag kept)' >> \"$LOG\" 2>/dev/null\n"
                + "        fi\n"
                + "      else\n"
                + "        echo '[mig] engine npm absent too, no fallback (flag kept)' >> \"$LOG\" 2>/dev/null\n"
                + "      fi\n"
                + "    fi\n"
                + "  fi\n"
                + "  # r9 裁决①自证：bin.js 真在位才许 ok 清标志；否则 FAIL+路径线索，标志保留重试。\n"
                + "  if [ -f /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js ]; then\n"
                + "    rm -f \"$FLAG\"\n"
                + "    wr done \"$PNPM\" success -\n"
                + "    echo '[mig] pnpm install ok (bin.js verified)'\n"
                + "  else\n"
                + "    FOUND=$(find /opt/dsh /root -maxdepth 6 -type d -name 'dsh' -path '*node_modules*' 2>/dev/null | head -3 | tr '\\n' ' ')\n"
                + "    wr done \"$PNPM\" failed \"bin.js still missing; find: ${FOUND:-none}\"\n"
                + "    echo \"[mig] pnpm install FAILED: bin.js still missing (flag kept, retry next launch)\"\n"
                + "    echo \"[mig] node_modules/dsh paths found: ${FOUND:-none}\"\n"
                + "  fi\n"
                + "else\n"
                + "  wr done none failed \"$WHY\"\n"
                + "  echo \"[mig] pnpm unavailable: $WHY (flag kept, retry next launch)\"\n"
                + "fi\n"
                + "exit 0\n";
        FileOutputStream ho = new FileOutputStream(hook);
        ho.write(sh.getBytes("UTF-8"));
        ho.close();
        chmod(hook, 0755);
    }

    /** vc44 ⑥：host 插件补装——对包内副本 dsh-home/profiles/web/package.json 补
     *  ds-harness-remote@0.6.8 依赖（跟 .dsh2 版本对齐），守卫 pnpm 链导入后自动装。
     *  rootfs 内 .dsh-launch 是迁移落位的活文件，补依赖=改包内副本（applyOne 落位自然生效）
     *  + 每次导入都补（幂等；rootfs 整包换代不清 .dsh-launch=home.carry 语义，不丢）。
     *  @return 补装动作说明（进结果日志；null=无该文件/已存在）。 */
    static String patchHarnessRemote(File stagingRoot, String version) {
        File pj = new File(stagingRoot, "dsh-home/profiles/web/package.json");
        if (!pj.isFile()) return null;
        try {
            String s = new String(java.nio.file.Files.readAllBytes(pj.toPath()), "UTF-8");
            org.json.JSONObject o = new org.json.JSONObject(s);
            org.json.JSONObject deps = o.optJSONObject("dependencies");
            if (deps == null) { deps = new org.json.JSONObject(); o.put("dependencies", deps); }
            if (deps.has("ds-harness-remote")) return "已存在（跳过）";
            deps.put("ds-harness-remote", version);
            java.io.FileOutputStream fo = new java.io.FileOutputStream(pj);
            fo.write(o.toString(2).getBytes("UTF-8"));
            fo.close();
            return "已补 ds-harness-remote@" + version + "（守卫 pnpm 链将安装）";
        } catch (Throwable t) {
            return "补装失败: " + t.getClass().getSimpleName();
        }
    }

    /**
     * vc36 结果落盘：每次导入结束（成功或失败）把完整结果写到
     * APP external dir / aiyayi-mig-result-<ts>.json —— 计数+全量清单（非 UI 截断版）+
     * 冲突/覆盖件的 mtime 对比，排查不再抓瞎。失败静默（不影响导入结果）。
     */
    static void writeResultFile(Context ctx, Result r, java.util.List<String> conflictsAll,
                                java.util.List<String> firstOverAll, java.util.List<String> errsAll,
                                java.util.List<String> mtimeLines,
                                java.util.List<String> panelLinesAll, String pkgSha) {
        try {
            File ext = ctx.getExternalFilesDir(null);
            if (ext == null) return;
            java.util.Map<String, Object> doc = new java.util.LinkedHashMap<>();
            doc.put("ts", System.currentTimeMillis());
            doc.put("package", r.packageName);
            doc.put("package_sha256", pkgSha == null ? "" : pkgSha);
            doc.put("ok", r.ok);
            doc.put("error", r.error);
            doc.put("mode", r.firstMigration ? "first-migration" : "re-migration");
            java.util.Map<String, Object> counts = new java.util.LinkedHashMap<>();
            counts.put("applied", r.membersApplied);
            counts.put("skippedSame", r.membersSkippedSame);
            counts.put("firstOverwrite", r.membersFirstOverwrite);
            counts.put("rejectedTargetNewer", r.membersSkippedNewer);
            doc.put("counts", counts);
            doc.put("conflicts_all", conflictsAll);
            doc.put("first_overwrite_all", firstOverAll);
            doc.put("errors_all", errsAll);
            doc.put("mtime_compare", mtimeLines);
            doc.put("panel_all", panelLinesAll);   // vc41：panel/ 热修族全量动作（落位+备份）
            // ---- vc41：热修标记写盘结果 + 触发源 + 落位件 sha 进黑匣子 ----
            java.util.Map<String, Object> hflag = new java.util.LinkedHashMap<>();
            hflag.put("written", r.hotfixFlagWritten);
            hflag.put("path", r.hotfixFlagPath);
            hflag.put("error", r.hotfixFlagError);
            hflag.put("before", r.hotfixFlagBefore);
            doc.put("hotfixFlag", hflag);
            doc.put("gateDecision", r.gateDecision);   // startPanel 闸门判定回填（纯 panel 导入=空）
            doc.put("hotfix_sha256", r.hotfixSha256);  // 落位 panel/launcher.py 的 sha256
            doc.put("triggerSource", r.triggerSource); // vc40 A2 对齐：deep-link/UI/boot/other
            // vc41 注：gateDecision 回填属"导入后同链可回写"场景；闸门判定正本在
            // external dir/aiyayi-panel-gate.json（startPanel 每拉起覆盖写，消费见
            // launcher.py /api/migrate/status import_evidence）。字段向后兼容，旧读方不炸。
            File out = new File(ext, "aiyayi-mig-result-" + System.currentTimeMillis() + ".json");
            FileOutputStream fo = new FileOutputStream(out);
            fo.write(Json.write(doc).getBytes("UTF-8"));
            fo.close();
        } catch (Throwable ignore) { }
    }

    // ==================== 工具 ====================

    static String httpGet(String url) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(3000);
        c.setReadTimeout(8000);
        int code = c.getResponseCode();
        InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
        String body = readAll(in);
        c.disconnect();
        if (code >= 400) throw new Exception("HTTP " + code + ": " + body.substring(0, Math.min(160, body.length())));
        return body;
    }

    static void httpDownload(String url, File dst) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(4000);
        c.setReadTimeout(30000);
        int code = c.getResponseCode();
        if (code >= 400) {
            String b = readAll(code >= 400 ? c.getErrorStream() : c.getInputStream());
            c.disconnect();
            throw new Exception("HTTP " + code + ": " + b.substring(0, Math.min(160, b.length())));
        }
        InputStream in = c.getInputStream();
        OutputStream o = new FileOutputStream(dst);
        byte[] buf = new byte[1 << 16];
        int n;
        while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
        o.close();
        in.close();
        c.disconnect();
    }

    static String readAll(InputStream in) throws Exception {
        java.io.ByteArrayOutputStream b = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while (in != null && (n = in.read(buf)) > 0) b.write(buf, 0, n);
        if (in != null) in.close();
        return b.toString("UTF-8");
    }

    public static String sha256File(File f) throws Exception {
        MessageDigest sha = MessageDigest.getInstance("SHA-256");
        InputStream in = new FileInputStream(f);
        byte[] b = new byte[1 << 16];
        int n;
        while ((n = in.read(b)) > 0) sha.update(b, 0, n);
        in.close();
        return hex(sha.digest());
    }

    static void copyFile(File src, File dst) throws Exception {
        InputStream in = new FileInputStream(src);
        OutputStream o = new FileOutputStream(dst);
        byte[] b = new byte[1 << 16];
        int n;
        while ((n = in.read(b)) > 0) o.write(b, 0, n);
        o.close();
        in.close();
        try { dst.setLastModified(src.lastModified()); } catch (Exception ignore) {}
    }

    static String join(java.util.List<String> l) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < l.size(); i++) {
            if (i > 0) sb.append("; ");
            sb.append(l.get(i));
        }
        return sb.toString();
    }

    static String hex(byte[] d) {
        StringBuilder s = new StringBuilder(d.length * 2);
        for (byte b : d)
            s.append(Character.forDigit((b >> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
        return s.toString();
    }

    static void rmrf(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) rmrf(k);
        f.delete();
    }

    static void rmrfQuiet(File f) {
        try { rmrf(f); } catch (Throwable ignore) {}
    }
}
