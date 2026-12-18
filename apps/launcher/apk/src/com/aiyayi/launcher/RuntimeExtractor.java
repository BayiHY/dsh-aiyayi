package com.aiyayi.launcher;

import org.tukaani.xz.XZInputStream;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * 运行时抽取器（v0.5.0 A 批）：从 DSH-Go base.apk 流式抽取 rootfs tar.xz 与 proot 四件套。
 *
 * 数据流（台账「过渡路线」定版，逻辑对齐 docs/夜班附件-流式抽取校验脚本.py）：
 *   ZipFile.open(rootfs asset) → sha256 逐块核对压缩原始流（manifest.rootfsSha256 锚点，
 *   v0.5.1 修复：v0.5.0-alpha 误量解压流）→ 校验通过 → XZInputStream 解包
 *   → TarInputStream 落位（staging，最后 rename 原子换入）。
 *   ★先校验后落位：sha 不匹配即停即报，绝不把未验证的半截数据写进目标目录。
 *   流量=0（本机读 APK）、条目数≈31603、未压 781.6MB（侦察实测 27.9s 量级，Java 侧略慢属正常）。
 *
 * proot 四件套来自对方 nativeLibraryDir（Android 装包时已把 jniLibs 解到该目录），
 * 校验 manifest.jniLibs 的 sha256 后拷进自家私有目录（可执行位 0755）。
 */
public final class RuntimeExtractor {

    public static final String RUNTIME_DIR = "runtime";        // filesDir/runtime
    public static final String ROOTFS_DIR = "rootfs";          // filesDir/runtime/rootfs
    public static final String VERSION_FILE = "rootfs.version"; // filesDir/runtime/rootfs.version
    public static final String BIN_DIR = "proot-bin";          // filesDir/proot-bin

    /** 进度回调：全部在worker线程调，UI 侧自行 post。 */
    public interface Progress {
        /** phase: verify | extract | proot | done；donePct 0-100；bytes 为已完成字节/条目。 */
        void on(String phase, String detail, long done, long total, int donePct);
    }

    /** vc82：高频进度明细钩（导入账本 1s 节流写用；不进 boot-log——boot-log 仍走
     *  Progress 粗粒度阶段行，两钩分工：Progress=人读事件流，ProgressTick=机器账本）。
     *  verify=压缩流字节；extract=已落位条目数（total=调用方传的 totalEntries，0=未知）。 */
    public interface ProgressTick {
        void tick(String phase, long done, long total, int pct);
    }

    /** 抽取结果。 */
    public static final class Result {
        public boolean ok;
        public String error = "";
        public long entries;       // 落位条目数
        public long bytes;         // v0.5.1：压缩流字节（与 manifest.rootfsBytes 同口径）
        public String version;     // 写入 rootfs.version 的内容（runtimeVersion）
    }

    private RuntimeExtractor() {}

    /** 首跑判定（对齐 DSH-Go RuntimeInstaller 三要素：目录+version 文件）。 */
    public static boolean isInstalled(File filesDir) {
        return new File(filesDir, RUNTIME_DIR + "/" + VERSION_FILE).isFile()
                && new File(filesDir, RUNTIME_DIR + "/" + ROOTFS_DIR).isDirectory();
    }

    public static String installedVersion(File filesDir) {
        try {
            return new String(java.nio.file.Files.readAllBytes(
                    new File(filesDir, RUNTIME_DIR + "/" + VERSION_FILE).toPath()), "UTF-8").trim();
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * 全量流程：sha256 流式校验 → tar 流式落位（staging→rename）→ proot 四件套落位。
     * 进度：verify 阶段 done=压缩流字节（total=manifest.rootfsBytes），
     *       extract 阶段 done=已落位条目数（total=manifest.entries 总数，若可得）。
     */
    public static Result bootstrap(File filesDir, DshGoLocator.Info dsh, Progress cb) {
        Result r = new Result();
        if (dsh == null || !dsh.installed || dsh.sourceDir == null) {
            r.error = "DSH-Go 未就绪（先探测）";
            return r;
        }
        if (dsh.rootfsAssetName == null || dsh.rootfsSha256 == null) {
            r.error = "对方 manifest 不可用：" + (dsh.error == null ? "未知" : dsh.error);
            return r;
        }
        // 空间预检（红线：≥1.2G 余量才开跑，防解包半途撑爆）
        File files = filesDir;
        long usable = files.getUsableSpace();
        if (usable < 1_200_000_000L) {
            r.error = "存储余量不足 1.2GB（当前 " + (usable >> 20) + "MB），拒绝开跑";
            return r;
        }
        try {
            // ---- 阶段①：流式 sha256 校验（v0.5.1 修复：哈希对象=zip 压缩原始流）----
            // 【坐实 2026-11-29 诊断】v0.5.0-alpha 先过 XZInputStream 再 update，哈希的是解压
            // 后 tar 流；而 manifest.rootfsSha256 锚定 xz 压缩流（实跑：压缩流
            // 155,637,032B/39c974c5…==manifest，解压流 805,877,760B/9c3385f7…≠manifest），
            // 造成"对方包不一致"误报。本版与 docs/夜班附件-流式抽取校验脚本.py 逐行对齐：
            // 先对压缩流 update 完整校验，通过后才建 XZInputStream 解包。
            lastCbEntries = 0; // 进度节流计数器归零（重试场景从 0 重走）
            long t0 = System.currentTimeMillis();
            MessageDigest sha = MessageDigest.getInstance("SHA-256");
            ZipFile zip = new ZipFile(dsh.sourceDir);
            ZipEntry asset = zip.getEntry("assets/runtime/" + dsh.rootfsAssetName);
            if (asset == null) { zip.close(); r.error = "对方 APK 内无 assets/runtime/" + dsh.rootfsAssetName; return r; }
            InputStream raw = zip.getInputStream(asset);
            byte[] buf = new byte[1 << 20];
            long compressed = 0;
            long lastVerifyCb = 0;
            long total = dsh.rootfsBytes > 0 ? dsh.rootfsBytes : asset.getSize();
            int n;
            while ((n = raw.read(buf)) > 0) {
                sha.update(buf, 0, n);
                compressed += n;
                // v0.5.1：verify 进度回调（每 4MB 一次）——v0.5.0 校验期零更新，
                // UI 停"准备中"十几秒才突然失败，用户无从判断卡死还是正常。
                if (cb != null && compressed - lastVerifyCb >= (4L << 20)) {
                    lastVerifyCb = compressed;
                    cb.on("verify", "sha256 流式（压缩流）", compressed, total,
                            total > 0 ? (int) Math.min(99, compressed * 100 / total) : 0);
                }
            }
            raw.close();
            String got = hex(sha.digest());
            if (!got.equalsIgnoreCase(dsh.rootfsSha256)) {
                zip.close();
                r.error = "rootfs sha256 不匹配：expect=" + dsh.rootfsSha256.substring(0, 16)
                        + "… got=" + got.substring(0, 16) + "…（对方包与官方发布物不一致，停）";
                return r;
            }
            if (cb != null) cb.on("verify", "sha256 一致（压缩流锚点）", compressed, compressed, 100);
            zip.close();

            // ---- 阶段②+③（vc56 重构：解包/落位/版本标记/proot 四件套抽为 extractAndInstall
            //      共用件——bootstrapFromFile（vc56 ② gitee 整包通道）同链复用，两源零逻辑分叉）----
            zip = new ZipFile(dsh.sourceDir);
            asset = zip.getEntry("assets/runtime/" + dsh.rootfsAssetName);
            if (asset == null) { zip.close(); r.error = "对方 APK 内无 assets/runtime/" + dsh.rootfsAssetName; return r; }
            XZInputStream xz = new XZInputStream(zip.getInputStream(asset));
            Result out = extractAndInstall(xz, files, dsh,
                    dsh.runtimeVersion == null ? "unknown" : dsh.runtimeVersion, cb, compressed,
                    0L, null, null); // vc85 ③：DSH-Go 直取通道无独立包文件可锚，续传=null（旧语义）
            zip.close();
            return out;
        } catch (Exception e) {
            r.error = e.getClass().getSimpleName() + ": " + (e.getMessage() == null ? "" : e.getMessage());
            return r;
        }
    }

    /**
     * vc56 ②【gitee 整包通道入口】：从线上源下载并校验过的 tar.xz 文件解包安装。
     * sha256 先行校验（锚点=GiteeSource 拉的 .sha256 校验件）；解包→staging→rename→
     * 版本标记→proot 四件套与 bootstrap() 完全同链（extractAndInstall 共用件）。
     * @param version 上游资产版本（写 rootfs.version；gitee 资产名捕获组）
     */
    /** 兼容旧签名（vc81 及此前调用方零改动）：totalEntries=0（extract pct 走 31603 估算）、tick=null。 */
    public static Result bootstrapFromFile(File tarXz, String expectedSha256, String version,
                                           File filesDir, Progress cb) {
        return bootstrapFromFile(tarXz, expectedSha256, version, filesDir, cb, 0L, null);
    }

    /** vc82：全参重载——totalEntries=manifest.entries 总数（extract 真百分比分母），
     *  tick=高频明细钩（verify 每块/extract 每 100 条回调，调用方 1s 节流写账本）。 */
    public static Result bootstrapFromFile(File tarXz, String expectedSha256, String version,
                                           File filesDir, Progress cb,
                                           long totalEntries, ProgressTick tick) {
        Result r = new Result();
        if (tarXz == null || !tarXz.isFile()) {
            r.error = "下载文件不存在：" + tarXz;
            return r;
        }
        // 空间预检（与 bootstrap 同红线：≥1.2G 余量才开跑）
        long usable = filesDir.getUsableSpace();
        if (usable < 1_200_000_000L) {
            r.error = "存储余量不足 1.2GB（当前 " + (usable >> 20) + "MB），拒绝开跑";
            return r;
        }
        try {
            // ---- vc81 ④：阶段① sha256 校验（进度回调——李浩 08:08 报"导入全程无进度"：
            //      本地导入此前 verify 阶段零回调，UI 黑盒到解包才开始动）----
            //      vc82 订正：此前只有起/止两次回调（10-70s 黑盒仍在），改逐块流式——
            //      与 bootstrap()（DSH-Go 直取通道）的每 4MB 回调同款。
            if (expectedSha256 != null && !expectedSha256.isEmpty()) {
                long t0 = System.currentTimeMillis();
                if (cb != null) cb.on("verify", "sha256 流式校验中", 0, tarXz.length(), 0);
                String got = sha256File(tarXz, 4L << 20, tarXz.length(), cb, tick);
                if (!got.equalsIgnoreCase(expectedSha256)) {
                    r.error = "下载文件 sha256 不匹配：expect=" + expectedSha256.substring(0, 16)
                            + "… got=" + got.substring(0, 16) + "…（下载损坏，删文件重试）";
                    return r;
                }
                if (cb != null) cb.on("verify", "sha256 一致（"
                        + (System.currentTimeMillis() - t0) / 1000 + "s）",
                        tarXz.length(), tarXz.length(), 100);
            }
            lastCbEntries = 0; // 进度节流计数器归零（与 bootstrap 同款）
            // vc85 ③：sha256 预算提前留档——本地导入链在此把包哈希算过一遍（verify 段），
            // 复用为 staging 续传身份锚（同包才续传；换包/换版全清重解）。
            String packSha = (expectedSha256 != null && !expectedSha256.isEmpty())
                    ? expectedSha256
                    : sha256File(tarXz); // manifest 缺失的包：现场补算（代价=全包读一遍，换续传能力）
            XZInputStream xz = new XZInputStream(
                    new BufferedInputStream(new FileInputStream(tarXz), 1 << 20));
            return extractAndInstall(xz, filesDir, null,
                    version == null || version.isEmpty() ? "unknown" : version, cb, tarXz.length(),
                    totalEntries, tick, packSha);
        } catch (Exception e) {
            r.error = e.getClass().getSimpleName() + ": " + (e.getMessage() == null ? "" : e.getMessage());
            return r;
        }
    }

    /** 解包/落位/版本标记/proot 四件套（vc56 抽取共用件；xz 与 tar 由本方法收口）。
     *  dsh 可空：gitee 通道无 DSH-Go manifest——四件套走自家 nativeLibraryDir+内置锚点。
     *  vc82：totalEntries=调用方 manifest.entries 总数（0=未知走 31603 估算），
     *        tick=高频明细钩（extract 阶段随 entriesProcessed 逐百条回调）。
     *  vc85 ②：解包后的换代/验收/proot 段加 tick+Progress 边界回调（12-13 K20 实测
     *        extract 完成后账本冻结在 80%、后续阶段实际在跑——阶段切换处续写账本）。
     *  vc85 ③：断点续传——staging 保留（身份锚=packSha256 写 marker），进程死后重启
     *        重新导入同包时跳过已落位条目（size 对尺），不再 rmrf 全清重解。 */
    private static Result extractAndInstall(XZInputStream xz, File files, DshGoLocator.Info dsh,
                                            String version, Progress cb, long compressedBytes,
                                            long totalEntries, ProgressTick tick,
                                            String packSha256) throws Exception {
        Result r = new Result();
        // ---- vc85 追加案1（ETXTBSY 治本·前置清场，12-14 06:34 K20 实锤）：解包前把
        //      自家 uid 名下还活着的 proot 收干净——上一轮 proot 未退干净会握着 rootfs
        //      内文件句柄（libproot.so Text file busy），重导解包写不进。识别思路复用
        //      EngineManager.reapOrphanProots（ps -A 扫 libproot.so，红线=只清自家 uid）。
        reapSelfProots();
        byte[] buf = new byte[1 << 20];
        // ---- 解包（staging 目录先写满，成功后 rootfs.old 删→rename 原子换入）----
        File base = new File(files, RUNTIME_DIR);
        File staging = new File(base, "rootfs.staging");
        File target = new File(base, ROOTFS_DIR);
        File oldDir = new File(base, "rootfs.old");
        long entries = 0;
        org.apache.commons.compress.archivers.tar.TarArchiveInputStream tar = null;
        // ---- vc85 ③：断点续传判定。marker（base 层，不随 staging rename 进 rootfs）
        //      记身份锚=包 sha256；sha 对上且 staging 还在 → 续传模式（保留 staging，
        //      逐条 size 对尺跳过已完成条目）。对不上/无 sha → 全清重解（旧语义）。
        File resumeMarker = new File(base, "rootfs.staging.import.json");
        boolean resume = false;
        try {
            if (resumeMarker.isFile() && staging.isDirectory()
                    && packSha256 != null && !packSha256.isEmpty()) {
                org.json.JSONObject mo = new org.json.JSONObject(
                        new String(java.nio.file.Files.readAllBytes(resumeMarker.toPath()), "UTF-8"));
                resume = packSha256.equalsIgnoreCase(mo.optString("pack_sha256", ""));
            }
        } catch (Throwable ignore) {
            resume = false; // marker 坏=当无 marker，全清重解
        }
        if (resume) {
            // 续传：staging 保留，marker 续用（别重写——started_ts 保留首次开始时刻）
            if (cb != null) cb.on("extract", "断点续传：检测到上次中断的 staging（包 sha 对上），跳过已落位条目继续解包",
                    0, totalEntries, 0);
            if (tick != null) tick.tick("extract", 0, totalEntries, 0);
        } else {
            rmrf(staging);
            rmrf(oldDir);
            staging.mkdirs();
            try {
                org.json.JSONObject mo = new org.json.JSONObject();
                mo.put("pack_sha256", packSha256 == null ? "" : packSha256);
                mo.put("version", version == null ? "" : version);
                mo.put("started_ts", System.currentTimeMillis());
                java.io.PrintStream mp = new java.io.PrintStream(new FileOutputStream(resumeMarker));
                mp.print(mo.toString());
                mp.close();
            } catch (Throwable ignore) { /* marker 写不进=无续传能力，不挡主链 */ }
        }
        try {
            tar = new org.apache.commons.compress.archivers.tar.TarArchiveInputStream(
                    new BufferedInputStream(xz, 1 << 20));
            org.apache.commons.compress.archivers.tar.TarArchiveEntry te;
            while ((te = tar.getNextTarEntry()) != null) {
                File out = new File(staging, te.getName());
                String canon = staging.getCanonicalPath() + File.separator;
                if (!out.getCanonicalPath().startsWith(canon)) {
                    throw new SecurityException("tar 条目越界：" + te.getName());
                }
                if (te.isDirectory()) {
                    out.mkdirs();
                    continue;
                }
                // ---- vc85 ③：续传跳过——同包（marker 锚定）+同路径+同 size=视为已落位。
                //      size 对尺是保守判据：半截文件长度必小于 te.getSize()，对不上就重写；
                //      符号链接比 linkName 全等。跳过的条目照常计入 entries（进度连续）。 ----
                if (resume) {
                    try {
                        if (te.isSymbolicLink()) {
                            if (java.nio.file.Files.isSymbolicLink(out.toPath())
                                    && te.getLinkName().equals(String.valueOf(
                                        java.nio.file.Files.readSymbolicLink(out.toPath())))) {
                                entries++;
                                entriesProcessed(entries, cb, te.getName() + "（续传跳过）", totalEntries, tick);
                                continue;
                            }
                            java.nio.file.Files.deleteIfExists(out.toPath());
                        } else if (out.isFile() && out.length() == te.getSize()) {
                            entries++;
                            entriesProcessed(entries, cb, te.getName() + "（续传跳过）", totalEntries, tick);
                            continue;
                        }
                    } catch (Throwable skipT) {
                        // 对尺异常=当没跳过，重写该条目（FileOutputStream 截断旧内容）
                    }
                }
                File parent = out.getParentFile();
                if (parent != null) parent.mkdirs();
                if (te.isSymbolicLink()) {
                    try {
                        java.nio.file.Files.createSymbolicLink(out.toPath(),
                                java.nio.file.Paths.get(te.getLinkName()));
                    } catch (java.nio.file.FileAlreadyExistsException ignore) {
                        // 已存在（重复条目）：按 DSH-Go TarExtractor 口径跳过
                    }
                    entries++;
                } else {
                    OutputStream o = openOutputRetrying(out);
                    long left = te.getSize();
                    while (left > 0) {
                        int chunk = (int) Math.min(buf.length, left);
                        int rd = tar.read(buf, 0, chunk);
                        if (rd < 0) break;
                        o.write(buf, 0, rd);
                        left -= rd;
                    }
                    o.close();
                    entries++;
                }
                int mode = te.getMode() & 0777;
                if (mode != 0) try { out.setExecutable((mode & 0111) != 0, false); } catch (Exception ignore) {}
                entriesProcessed(entries, cb, te.getName(), totalEntries, tick);
            }
        } finally {
            try { tar.close(); } catch (Exception ignore) {}
            try { xz.close(); } catch (Exception ignore) {}
        }
        // ---- 八批①（vc88）解包完整性校验（staging 上预检，先于换代 rename）：TTS
        //      site-packages 闭包锚点——K20 12:24 实锤「四件套就位进度满」但 attr/ 模块
        //      文件缺失（attrs dist-info 在位→pip 永远"已满足"no-op→heal 死循环）。
        //      锚点=目录级存在性，缺失=解包截断。预检在 staging 上做，失败=抛异常走
        //      导入失败报丧+重试，旧 rootfs 原位不动（不换入半截环境）。 ----
        {
            String[] anchors = {
                    "opt/python/lib/python3.12/site-packages/attr",
                    "opt/python/lib/python3.12/site-packages/attrs",
                    "opt/python/lib/python3.12/site-packages/aiohttp",
                    "opt/python/lib/python3.12/site-packages/edge_tts",
                    "opt/python/lib/python3.12/site-packages/pip"
            };
            java.util.List<String> missingAnchors = new java.util.ArrayList<>();
            for (String a : anchors) {
                File f = new File(staging, a);
                if (!f.isDirectory()) missingAnchors.add(a.substring(a.lastIndexOf('/') + 1));
            }
            if (!missingAnchors.isEmpty()) {
                rmrf(staging);
                try { resumeMarker.delete(); } catch (Throwable ignore) {}
                throw new Exception("[八批①解包完整性校验] TTS 闭包锚点缺失（"
                        + android.text.TextUtils.join(",", missingAnchors)
                        + "）——tar 解包截断/损坏，staging 已清，请重导整包（旧环境未动）");
            }
            BootLogFeed.ok("[swap-verify] 八批① TTS 闭包锚点全在（attr/attrs/aiohttp/edge_tts/pip ✓）");
        }
        // ---- vc85 ②：extract→install 阶段切换，账本续写（此前 extract 后 tick 断供，
        //      账本冻结在 extract 终值、面板进度条假死——12-13 K20 实测病灶）----
        if (cb != null) cb.on("install", "解包完成 " + entries + " 条，换代落位（旧环境保留 rootfs.old 可回滚）",
                entries, totalEntries, 99);
        if (tick != null) tick.tick("install", entries, totalEntries, 99);
        if (target.exists()) {
            // 旧 rootfs 保留为 rootfs.old（home.carry 语义：下次成功启动后由用户清理）
            if (oldDir.exists()) rmrf(oldDir);
            // vc126（2026-12-18「旧环境让位失败」治本，根因=yield-rootcause 22:21）：
            // 原实现仅一句 target.renameTo(oldDir) 布尔检查、零重试、零 errno——解包前
            // reapSelfProots 只清过一次，解包 14s 期间很可能又起了面板 proot 握着 rootfs，
            // rename 那刻必败（21:32 失败、面板 proot 21:26 拉起；12-14 ETXTBSY/12-15
            // rename 三连同族）。修法①：让位前再清场 + 退避重试 3 次（照抄 openOutputRetrying
            // 的 500ms×attempt 模式，退避间隙再清一轮）+ 三次全败才抛，抛前写诊断。
            reapSelfProots();   // 解包后、让位前补一道清场（原只在解包前清一次）
            moveDirRetrying(target, oldDir, "旧环境让位（rootfs→rootfs.old）");
        }
        moveDirRetrying(staging, target, "staging 换入（rootfs.staging→rootfs）");
        java.io.PrintStream vf = new java.io.PrintStream(new FileOutputStream(new File(base, VERSION_FILE)));
        vf.print(version);
        vf.close();
        // vc85 ③：换代成功，续传使命完成——marker 退役（下次导入走全新链）
        try { resumeMarker.delete(); } catch (Throwable ignore) {}
        // ---- vc85 ②：install 段进度续写（换代完成）----
        if (cb != null) cb.on("install", "换代落位完成（" + version + "），验收引擎依赖", entries, totalEntries, 100);
        if (tick != null) tick.tick("install", entries, totalEntries, 100);

        // ---- r8 裁决③换代验收位：bin.js 在位才算换代成功；不在位=照 FAIL 处理并落
        //      .mig-pending 守卫标志（"换代后必然有依赖"成为不变量；22:51 案=换代 rename
        //      成功但依赖缺失，引擎 0s 自退的黑箱从这里关死）----
        File engineBin = new File(target, "opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js");
        if (!engineBin.isFile()) {
            BootLogFeed.fail("[swap-verify] 换代落位完成但引擎依赖缺失（缺 bin.js）——自动落 .mig-pending 守卫标志，"
                    + "下次拉起 innerCmd 前缀将 pnpm install（三级获取链）");
            try {
                MigImporter.writeFlagAndHook(files);
            } catch (Throwable t) {
                BootLogFeed.fail("[swap-verify] 守卫标志落位失败 " + t.getClass().getSimpleName()
                        + " —— 请人工走迁移链重装依赖");
            }
        } else {
            BootLogFeed.ok("[swap-verify] 换代验收通过（bin.js ✓）");
        }
        // 八批①锚点校验已前移至 staging 预检（rename 前），换代后不再重复。
        // ---- vc85 ②：swap-verify→proot 阶段切换，账本续写 ----
        if (tick != null) tick.tick("verify2", entries, totalEntries, 100);
        // vc85 追加件：verify2 此前只走 tick 账本、没走 cb——localpack 导入页 UI（bootStatus/
        // bootBar 订阅 cb）在这里黑洞一段，界面停在上一个阶段（李浩 12-14 06:21"点导入看不到
        // 进度"病灶②）。补 cb 回调（ui 文案由调用方映射）。
        if (cb != null) cb.on("verify2", "换代验收（bin.js / 守卫标志）", entries, totalEntries, 100);

        // ---- proot 四件套（自家 jniLibs 为主源——v0.5.0 起四件套打进自家 APK，
        //      装包时解出到 nativeLibraryDir；DSH-Go nativeLibraryDir 兜底（gitee 通道
        //      无对方信息时仅自家源）。全过 sha256 校验，期望值=DSH-Go manifest.jniLibs
        //      权威口径，缺它时用内置锚点）----
        if (cb != null) cb.on("proot", "落位四件套", 0, 4, 0);
        if (tick != null) tick.tick("proot", 0, 4, 0);
        File bin = new File(files, BIN_DIR);
        bin.mkdirs();
        String[] sos = {"libproot.so", "libproot-loader.so", "libtalloc.so", "libandroid-shmem.so"};
        String[] anchored = {
                "aad737c5b546ee7471f133be90ef20f765aa98a303522557ceed3dff76605085",
                "1da54355333cca3fb6ee10e3b82a24df24fb230c99241ce83809bf9e240609b5",
                "160d39bc0d7ed946f22310d1d6f20addda21b02b0972dffe929fe49951543941",
                "84475798e07c8174dbbfaec70a827fdb02f19ffa69a589380c13e7507fd0e731"};
        org.json.JSONObject jni = (dsh == null || dsh.manifestJson == null) ? null
                : new org.json.JSONObject(dsh.manifestJson).optJSONObject("jniLibs");
        String ownLib = null;
        try { ownLib = AppCtx.get().getApplicationInfo().nativeLibraryDir; } catch (Exception ignore) {}
        for (int i = 0; i < sos.length; i++) {
            String so = sos[i];
            String want = (jni != null && jni.optJSONObject(so) != null)
                    ? jni.optJSONObject(so).optString("sha256", null) : anchored[i];
            File dst = new File(bin, so);
            boolean done = false;
            Exception lastE = null;
            for (String srcDir : new String[]{ownLib, dsh == null ? null : dsh.nativeLibDir}) {
                if (srcDir == null) continue;
                File src = new File(srcDir, so);
                if (!src.isFile()) continue;
                try {
                    String have = sha256File(src);
                    if (!want.equalsIgnoreCase(have)) {
                        throw new Exception(so + " sha256 不匹配（" + srcDir + "）");
                    }
                    copyFile(src, dst);
                    done = true;
                    break;
                } catch (Exception e) { lastE = e; }
            }
            if (!done) {
                throw new Exception("proot 四件套取不到/校验不过：" + so
                        + (lastE == null ? "" : " · " + lastE.getMessage()));
            }
            dst.setExecutable(true, false);
            dst.setReadable(true, false);
            if (cb != null) cb.on("proot", so, i + 1, 4, (i + 1) * 100 / 4);
            if (tick != null) tick.tick("proot", i + 1, 4, (i + 1) * 100 / 4); // vc85 ②：账本续写
        }
        if (cb != null) cb.on("done", "四件套就位", 4, 4, 100);
        if (tick != null) tick.tick("done", 4, 4, 100); // vc85 ②：终态收账本
        r.ok = true;
        r.entries = entries;
        r.bytes = compressedBytes; // 口径=压缩流字节数（xz 文件实长/tar.xz 压缩流同锚点）
        r.version = version;
        return r;
    }

    private static long lastCbEntries = 0;
    /** vc82：extract 进度——totalEntries>0 用真分母（pct 可到 100），
     *  =0 保持 31603 估算口径（capped 99）。tick 随回调同步走（账本节流在调用方）。 */
    private static void entriesProcessed(long entries, Progress cb, String name,
                                         long totalEntries, ProgressTick tick) {
        if (cb == null && tick == null) return;
        if (entries - lastCbEntries < 100 && entries != 1) return; // 节流：每百条回调一次
        lastCbEntries = entries;
        long denom = totalEntries > 0 ? totalEntries : 31603;
        int pct = (int) Math.min(totalEntries > 0 ? 100 : 99, entries * 100 / denom);
        if (cb != null) cb.on("extract", name, entries, denom, pct);
        if (tick != null) tick.tick("extract", entries, denom, pct);
    }

    /** vc82：带流式回调的 sha256（每 done 块回调一次 Progress/Tick——verify 阶段
     *  真百分比；与 bootstrap() 通道 v0.5.1 的每 4MB 回调同款口径）。 */
    private static String sha256File(File f, long cbEvery, long total,
                                     Progress cb, ProgressTick tick) throws Exception {
        MessageDigest sha = MessageDigest.getInstance("SHA-256");
        InputStream in = new FileInputStream(f);
        byte[] b = new byte[1 << 16];
        long done = 0, lastCb = 0;
        int n;
        while ((n = in.read(b)) > 0) {
            sha.update(b, 0, n);
            done += n;
            if (cbEvery > 0 && done - lastCb >= cbEvery) {
                lastCb = done;
                int pct = total > 0 ? (int) Math.min(99, done * 100 / total) : 0;
                if (cb != null) cb.on("verify", "sha256 流式校验中", done, total, pct);
                if (tick != null) tick.tick("verify", done, total, pct);
            }
        }
        in.close();
        return hex(sha.digest());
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

    private static void copyFile(File src, File dst) throws Exception {
        InputStream in = new FileInputStream(src);
        OutputStream o = openOutputRetrying(dst);
        byte[] b = new byte[1 << 16];
        int n;
        while ((n = in.read(b)) > 0) o.write(b, 0, n);
        o.close();
        in.close();
    }

    /** vc85 追加案1②（ETXTBSY 短退避重试）：开文件写撞 Text file busy（文件正被自家
     *  残留 proot 执行/握柄，12-14 06:34 K20 实锤）时退避重试 500ms×3，退避间隙顺手
     *  再收一轮自家 proot；重试仍炸才真抛（报给调用方走失败链）。非 busy 类异常照抛。 */
    private static OutputStream openOutputRetrying(File out) throws Exception {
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
                    reapSelfProots(); // 退避间隙再清一轮（进程退出后句柄才释放）
                    try { Thread.sleep(500L * (attempt + 1)); } catch (InterruptedException ie) {}
                }
            }
        }
        throw (last != null) ? last : new java.io.IOException("open failed: " + out);
    }

    /** vc126（2026-12-18「旧环境让位失败」治本）：目录重命名退避重试 + 失败降级。
     *  ★实证校准（adb-recon 22:43）：21:32 让位失败时握 rootfs 的并非 selftest proot
     *  （selftest 当时无 proot 在跑，活着的是生产壳 uid10442 的 proot），嫌疑转向 selftest
     *  主进程或非 proot 占用/目录残留态。故本轮不硬杀主进程（危险、会把自身搞崩）——
     *  清场只做安全的一档：reapSelfProots 杀自家 uid 的 libproot.so 孤儿；占不到的进程
     *  靠下面②退避等待其自行退出 + ③cp 降级兜底 + ④诊断上屏。
     *  ①让位前 reapSelfProots 再清一轮（保留）。
     *  ②rename 退避重试 3 次（照抄 openOutputRetrying：500ms×attempt，间隙再 reap）。
     *  ③三次全败降级 cp -a from to && rmrf(from)——cp 读文件不占目录 rename 语义，
     *    绕过 EBUSY/ENOTEMPTY，保住"旧环境 rootfs.old 可回滚"。
     *  ④每轮重试 + 最终失败前写诊断（.pid/存活进程/rootfs.old 残留）到 boot log。 */
    private static void moveDirRetrying(File from, File to, String what) throws Exception {
        boolean ok = false;
        String lastReason = null;
        int attemptUsed = 0;
        for (int attempt = 0; attempt < 3; attempt++) {
            attemptUsed = attempt + 1;
            try {
                // ATOMIC_MOVE 保持原 File.renameTo 的纯 rename 语义（不做 copy+delete 降级
                // ——目录级 copy+delete 会破坏 rootfs 内部结构/句柄语义，那是终极降级才用的）。
                java.nio.file.Files.move(from.toPath(), to.toPath(),
                        java.nio.file.StandardCopyOption.ATOMIC_MOVE);
                ok = true;
                break;
            } catch (java.nio.file.FileSystemException fe) {
                // errno 真话：busy/ETXTBSY=进程占用，ENOTEMPTY=目录非空，EACCES=权限/SELinux
                lastReason = fe.getReason();
            } catch (java.io.IOException e) {
                lastReason = (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
            }
            // ④每轮失败写诊断（含"谁握着"线索），为下次一眼判断留证
            BootLogFeed.log("WARN", "[vc126] " + what + " 第 " + attemptUsed + "/3 次失败（"
                    + (lastReason == null ? "无原因" : lastReason) + "）" + rootfsHoldDiag(from, to));
            if (attempt < 2) {
                reapSelfProots();   // ②间隙再清一轮（只杀 libproot 孤儿，见顶部实证说明）
                try { Thread.sleep(500L * (attempt + 1)); } catch (InterruptedException ie) {}
            }
        }
        if (ok) {
            if (attemptUsed > 1) BootLogFeed.ok("[vc126] " + what + " 第 " + attemptUsed + " 次重试达成");
            return;
        }
        // ③三次全败→降级 cp -a + rmrf，绕过 rename 占用，保 rootfs.old 可回滚
        BootLogFeed.log("WARN", "[vc126] " + what + " 三次全败，降级 cp -a + rmrf（慢但绕开占用）" + rootfsHoldDiag(from, to));
        try {
            if (to.exists()) rmrf(to);
            Process cp = new ProcessBuilder("cp", "-a", from.getAbsolutePath(), to.getAbsolutePath())
                    .redirectErrorStream(true).start();
            byte[] buf = new byte[8192];
            java.io.InputStream ein = cp.getInputStream();
            while (ein.read(buf) > 0) {}   // 排空避免阻塞
            int rc = cp.waitFor();
            if (rc != 0) throw new Exception("cp -a 退出码 " + rc);
            if (!to.isDirectory()) throw new Exception("cp -a 后目标目录未生成");
            rmrf(from);
            BootLogFeed.ok("[vc126] " + what + " 降级成功（cp -a + rmrf，旧环境已入 " + to.getName() + " 可回滚）");
            return;
        } catch (Exception de) {
            BootLogFeed.fail("[vc126] " + what + " 降级也失败：" + de.getMessage()
                    + "；诊断=" + rootfsHoldDiag(from, to));
            throw new Exception("旧环境让位失败：" + what + "（rename 三次=" + lastReason
                    + "；cp 降级=" + de.getMessage() + "），rootfs.old 未动、新 rootfs 未换入，可安全重试导入");
        }
    }

    /** vc126 诊断串：rootfs 内 .pid 标记、可疑存活进程（ps 扫路径/proot）、目标残留。
     *  只观察不动作——占用判据上屏，不在这里做危险清理。 */
    private static String rootfsHoldDiag(File from, File to) {
        StringBuilder d = new StringBuilder();
        try {
            File pidFile = new File(from, ".pid");
            d.append(" · .pid=").append(pidFile.isFile() ? "存在" : "无");
        } catch (Throwable ignore) {}
        try {
            Process ps = new ProcessBuilder("ps", "-A").redirectErrorStream(true).start();
            java.io.BufferedReader rd = new java.io.BufferedReader(new java.io.InputStreamReader(ps.getInputStream()));
            String line;
            int n = 0;
            while ((line = rd.readLine()) != null && n < 12) {
                if (line.contains(from.getName()) || line.contains("libproot.so")) {
                    String[] c = line.trim().split("\\s+");
                    d.append(" · pid=").append(c.length > 1 ? c[1] : "?").append("/").append(c[0]);
                    n++;
                }
            }
            rd.close();
            ps.waitFor();
        } catch (Throwable ignore) {}
        d.append(" · ").append(to.getName()).append("残留=").append(to.exists() ? "存在" : "无");
        return d.toString();
    }

    /** vc85 追加案1①（前置清场）：SIGKILL 自家 uid 的孤儿 proot——上一轮未退干净的
     *  proot 握着 rootfs 文件句柄会让重导解包撞 ETXTBSY。识别复用
     *  EngineManager.reapOrphanProots 的 uid 口径（ps -A 扫 libproot.so，
     *  uN_aM → uid；红线：只清自家 uid，别家绝不碰）。清场失败不挡主流程——
     *  还有②开文件重试兜底。 */
    static void reapSelfProots() {
        try {
            int myUid = android.os.Process.myUid();
            Process ps = new ProcessBuilder("ps", "-A").redirectErrorStream(true).start();
            java.io.BufferedReader rd = new java.io.BufferedReader(
                    new java.io.InputStreamReader(ps.getInputStream()));
            String line;
            int killed = 0;
            while ((line = rd.readLine()) != null) {
                String[] cols = line.trim().split("\\s+");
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
            rd.close();
            ps.waitFor();
            if (killed > 0) BootLogFeed.log("INFO", "[vc85] 导入前置清场：SIGKILL 自家残留 proot "
                    + killed + " 个（uid=" + myUid + "，防 ETXTBSY）");
        } catch (Throwable ignore) { /* 清场失败不挡主流程：②开文件重试兜底 */ }
    }

    /**
     * 深删结果（vc81 ③b）：rmrf 不再全静默——失败路径逐个记录，供 rmrfChecked/收尸链
     * 逐字报错用（delete 全静默是 07:51/07:56 升级两连败的取证黑洞，诊断报告 §五）。
     */
    public static final class RmrfReport {
        public final java.util.List<String> failures = new java.util.ArrayList<>();
        public boolean ok() { return failures.isEmpty(); }
    }

    /**
     * 深删（vc81 ③b：带失败清单）。①逐 child 递归（删得掉就删，绝不再整体静默）；
     * ②File.delete 返回 false 时用 android.system.Os.unlink 取 errno（EACCES/EBUSY/EPERM
     * 直接透出——Java 层无 errno，Os 层 ErrnoException 有）；③单点失败不中断整树
     * （能删多少删多少），失败路径原样带回调用方定夺。
     * ★行为兼容注：旧版 rmrf 永不抛错；本版同样不抛（异常全部吞进 failures），
     * 调用方想强校验用 rmrfChecked。
     */
    public static RmrfReport rmrfReport(File f) {
        RmrfReport rep = new RmrfReport();
        rmrfInto(f, rep);
        return rep;
    }

    private static void rmrfInto(File f, RmrfReport rep) {
        if (f == null || !f.exists()) return;
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) rmrfInto(k, rep);
        if (f.delete()) return;
        // File.delete 失败：Os.unlink 取 errno 逐字记录（路径+真实原因）
        String why;
        try {
            android.system.Os.unlink(f.getAbsolutePath());
            why = null; // Os 层删掉了（Java 层误报或竞态）——不算失败
        } catch (android.system.ErrnoException ee) {
            why = "errno=" + ee.errno + "(" + errnoName(ee.errno) + ") "
                    + ee.getMessage();
        } catch (Throwable t) {
            why = t.getClass().getSimpleName() + ": " + t.getMessage();
        }
        if (why != null) {
            if (rep.failures.size() < 8) { // 只记前 8 个，防 932M 树刷爆日志
                rep.failures.add(f.getAbsolutePath() + " —— " + why);
            } else if (rep.failures.size() == 8) {
                rep.failures.add("…（后续失败省略）");
            }
        }
    }

    /** OsConstants errno 数值 → 可读名（只覆盖常见项，未知回数值）。 */
    private static String errnoName(int e) {
        if (e == android.system.OsConstants.EACCES) return "EACCES";
        if (e == android.system.OsConstants.EBUSY) return "EBUSY";
        if (e == android.system.OsConstants.EPERM) return "EPERM";
        if (e == android.system.OsConstants.ENOENT) return "ENOENT";
        if (e == android.system.OsConstants.EISDIR) return "EISDIR";
        if (e == android.system.OsConstants.ENOTEMPTY) return "ENOTEMPTY";
        if (e == android.system.OsConstants.EIO) return "EIO";
        return String.valueOf(e);
    }

    /** 旧口径兼容入口（永不抛错）；新代码建议 rmrfReport/rmrfChecked。 */
    public static void rmrf(File f) {
        rmrfReport(f);
    }

    /**
     * vc81 ③b：rmrf 强校验——删完仍存在（或失败清单非空）就抛逐字错误。
     * 替代旧「rmrf()+exists() 二连」静默黑洞：错误消息带第一个失败路径+errno。
     */
    public static void rmrfChecked(File f) throws Exception {
        RmrfReport rep = rmrfReport(f);
        boolean still = f != null && f.exists();
        if (!still && rep.ok()) return;
        StringBuilder sb = new StringBuilder();
        if (still) sb.append("删后仍在");
        if (!rep.ok()) {
            if (sb.length() > 0) sb.append("；");
            sb.append("失败 ").append(rep.failures.size()).append(" 处，首个: ")
              .append(rep.failures.get(0));
        }
        throw new Exception(sb.toString());
    }

    private static String hex(byte[] d) {
        StringBuilder s = new StringBuilder(d.length * 2);
        for (byte b : d) s.append(Character.forDigit((b >> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
        return s.toString();
    }
}
