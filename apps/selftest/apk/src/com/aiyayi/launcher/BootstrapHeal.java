package com.aiyayi.launcher;

import android.content.Context;

import java.io.File;
import java.io.FileOutputStream;

/**
 * vc84 base 职责重划配套：导入链收尾自愈件。
 *
 * <p>来历（K20 全链测试 2026-12-13 定案）：base minimal 镜像按新职责重划后只含环境料
 * （运行时骨架 + phone 四件正本 + profile 层骨架），不含引擎版本；导入收尾由 APP 负责
 * ①核引擎版本（骨架态 ≠ npm latest 且联网可达时走既有 npm 升级链）②补写 profile 层
 * cordis.patch.yml 关键声明段（K20 案例：stripped 变体只有两段，缺 dsh-aiyayi-client
 * insert 段/agent-preset-registry/selectedDefault → aiyayi 预设整个缺失）。</p>
 *
 * <p>红线：本类只补"结构性"声明段，绝不生成用户配置段（llm-pi-ai providers /
 * ui-settings-general welcomeNoticeVersion 等账号口径不属 APK 职责）。</p>
 */
final class BootstrapHeal {

    private BootstrapHeal() {}

    /** 引擎 npm 包坐标（版本权威源=/opt/dsh/node_modules/.../dsh/package.json）。 */
    static final String DSH_PKG_PATH = "opt/dsh/node_modules/@deepseek-ai/dsh/package.json";

    /**
     * 读盘上引擎版本。骨架态（未装 node_modules）返回 null——调用方按"latest"口径处理
     * （守卫正装链拉起时会装 package.json 里 ^ 区间的最新版）。
     */
    static String engineVersionOnDisk(File rootfs) {
        try {
            File pkg = new File(rootfs, DSH_PKG_PATH);
            org.json.JSONObject j = new org.json.JSONObject(
                    new String(java.nio.file.Files.readAllBytes(pkg.toPath()), "UTF-8"));
            String v = j.optString("version", null);
            return (v == null || v.isEmpty()) ? null : v;
        } catch (Exception e) {
            return null; // package.json 骨架态/读失败 = 版本未知
        }
    }

    /**
     * 查 npmmirror 的 dsh latest 版本（GET registry 元数据 JSON，dist-tags.latest）。
     * 联网不通/响应异常返回 null——调用方按"不可达"跳过升级（绝不瞎猜版本）。
     * vc135（2026-12-25）：官方发布语义 prerelease（版本号带 -）自动挂 next 不进
     * latest（deepseek-harness scripts/release/families.ts distTagForVersion 实证）
     * → 0.3.0-rc.5 发布两周 latest 仍钉 rc.4，导入链按 latest 永远查不到新版。
     * 修法=latest 之外再探 dist-tags.next/alpha，取比 latest 更新的 prerelease
     * （importTag 纯函数按段比较；对端 404/解析失败只丢该 tag 不报错）。
     * 4s/6s 超时不变；npmmirror dist-tags 与官方实测同步（rc.5/alpha 双源可查）。
     */
    static String npmLatestVersion() {
        // vc135 通道纪律：安装/对齐链只追 stable+next（同线 rc/stable 更新可自动装）；
        // alpha=实验新线（0.4.0-…）绝不自动追——自动把生产引擎换到实验线太激进，
        // alpha 只在面板检查链展示、由人确认后才动。
        String latest = npmLatestVersionTag("latest");
        String next = npmLatestVersionTag("next");
        if (next != null && (latest == null || importTag(next, latest) > 0)) return next;
        return latest;
    }

    /** 逐 tag 取 npmmirror 包元数据的 version（tag 不可达返回 null，不抛）。 */
    private static String npmLatestVersionTag(String tag) {
        java.net.HttpURLConnection c = null;
        try {
            c = (java.net.HttpURLConnection)
                    new java.net.URL("https://registry.npmmirror.com/@deepseek-ai%2Fdsh/" + tag)
                            .openConnection();
            c.setConnectTimeout(4000);
            c.setReadTimeout(6000);
            c.setRequestProperty("User-Agent", "aiyayi-launcher");
            int code = c.getResponseCode();
            if (code != 200) return null;
            java.io.BufferedReader r = new java.io.BufferedReader(
                    new java.io.InputStreamReader(c.getInputStream(), "UTF-8"));
            StringBuilder b = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) b.append(line);
            r.close();
            org.json.JSONObject j = new org.json.JSONObject(b.toString());
            String v = j.optString("version", null);
            return (v == null || v.isEmpty()) ? null : v;
        } catch (Throwable t) {
            return null;
        } finally {
            if (c != null) try { c.disconnect(); } catch (Throwable ignore) {}
        }
    }

    /** semver 严格序（纯函数，无 IO）：>0 新 / 0 等 / <0 旧；解析不了=0（不猜）。
     *  主版本→次→修订逐段比；core 相等时无 prerelease > 有；均有则逐段比
     *  （数字段数值序，字符串段字典序，数字<字符串；段多者大）。 */
    static int importTag(String a, String b) {
        if (a == null || b == null) return 0;
        String ca = a.trim().replaceFirst("^[vV]", "");
        String cb = b.trim().replaceFirst("^[vV]", "");
        String pa = "", pb = "";
        int ia = ca.indexOf('-'), ib = cb.indexOf('-');
        if (ia >= 0) { pa = ca.substring(ia + 1); ca = ca.substring(0, ia); }
        if (ib >= 0) { pb = cb.substring(ib + 1); cb = cb.substring(0, ib); }
        String[] xa = ca.split("\\."), xb = cb.split("\\.");
        for (int i = 0; i < 3; i++) {
            long va = num(xa, i), vb = num(xb, i);
            if (va != vb) return va > vb ? 1 : -1;
        }
        if (pa.isEmpty() && pb.isEmpty()) return 0;
        if (pa.isEmpty()) return 1;
        if (pb.isEmpty()) return -1;
        String[] ta = pa.split("\\."), tb = pb.split("\\.");
        int n = Math.max(ta.length, tb.length);
        for (int i = 0; i < n; i++) {
            boolean na = i < ta.length, nb = i < tb.length;
            if (!na && !nb) return 0;
            if (!na) return -1;
            if (!nb) return 1;
            boolean da = ta[i].matches("\\d+"), db = tb[i].matches("\\d+");
            if (da && db) {
                long va = Long.parseLong(ta[i]), vb = Long.parseLong(tb[i]);
                if (va != vb) return va > vb ? 1 : -1;
            } else if (da) {
                return -1;
            } else if (db) {
                return 1;
            } else {
                int cc = ta[i].compareTo(tb[i]);
                if (cc != 0) return cc > 0 ? 1 : -1;
            }
        }
        return 0;
    }

    private static long num(String[] arr, int i) {
        if (i >= arr.length) return 0;
        try { return Long.parseLong(arr[i]); } catch (NumberFormatException e) { return 0; }
    }

    /**
     * 0.4.51 vc84（刀3c 配套）：查官方 npm registry 的 dsh-aiyayi latest 版本
     * （插件线专用——latest 标签解析必须查官方源：npmmirror 元数据滞后会把
     * latest 解析到旧版，12-15 1.31.1 旧版突进实弹案）。GET registry 元数据 JSON。
     * 联网不通/响应异常返回 null——调用方按"不可达"处理（回落声明版参数）。
     */
    static String npmLatestVersionOfficial() {
        java.net.HttpURLConnection c = null;
        try {
            c = (java.net.HttpURLConnection)
                    new java.net.URL("https://registry.npmjs.org/dsh-aiyayi/latest")
                            .openConnection();
            c.setConnectTimeout(4000);
            c.setReadTimeout(6000);
            c.setRequestProperty("User-Agent", "aiyayi-selftest");
            int code = c.getResponseCode();
            if (code != 200) return null;
            java.io.BufferedReader r = new java.io.BufferedReader(
                    new java.io.InputStreamReader(c.getInputStream(), "UTF-8"));
            StringBuilder b = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) b.append(line);
            r.close();
            org.json.JSONObject j = new org.json.JSONObject(b.toString());
            String v = j.optString("version", null);
            return (v == null || v.isEmpty()) ? null : v;
        } catch (Throwable t) {
            return null;
        } finally {
            if (c != null) try { c.disconnect(); } catch (Throwable ignore) {}
        }
    }

    /** profile 层 web 工程 package.json（守卫 pnpm install 的依赖正本）。 */
    static final String PROFILE_PKG = "root/.dsh-launch/profiles/web/package.json";

    /**
     * vc84 ②b：profile 依赖补写——web-t 实载实验实锤：cordis.patch.yml 的 insert 段
     * （dsh-aiyayi-client）只是声明，预设要真正出现，profile 依赖里必须有 dsh-aiyayi 包
     * （守卫 pnpm install 现场装；K20 案发现场=stripped 变体缺段+空 deps 双断链）。
     * 盘上 package.json dependencies 缺 dsh-aiyayi 时补上（幂等；npm 语义=有值就装）。
     * 0.4.51 vc84 刀3b（案G 声明去钉版）：声明写 latest 活水——钉版会把守卫链锁死在
     * 写死版本（npm 上发新版它不知道，12-15 1.31.1 旧版突进实弹案）；r1 包内声明
     * 同为 latest，口径一致。
     *
     * @return 补写说明；null=无需补写
     */
    static String ensureProfileDependency(File rootfs) {
        File pkg = new File(rootfs, PROFILE_PKG);
        try {
            if (!pkg.isFile()) return null; // profile 骨架都没建：不越权造（base 镜像/守卫链职责）
            String text = new String(java.nio.file.Files.readAllBytes(pkg.toPath()), "UTF-8");
            org.json.JSONObject j = new org.json.JSONObject(text);
            org.json.JSONObject deps = j.optJSONObject("dependencies");
            if (deps != null && deps.length() > 0 && deps.has("dsh-aiyayi")) return null; // 幂等
            if (deps == null) {
                deps = new org.json.JSONObject();
                j.put("dependencies", deps);
            }
            deps.put("dsh-aiyayi", "latest");
            // bundles 同步登记（dsh.profile.bundles 数组；已含则跳过）
            org.json.JSONObject dshObj = j.optJSONObject("dsh");
            if (dshObj != null) {
                org.json.JSONObject prof = dshObj.optJSONObject("profile");
                org.json.JSONArray bundles = prof == null ? null : prof.optJSONArray("bundles");
                boolean has = false;
                if (bundles != null) for (int i = 0; i < bundles.length(); i++) {
                    if ("dsh-aiyayi".equals(bundles.opt(i))) { has = true; break; }
                }
                if (!has && prof != null) {
                    if (bundles == null) prof.put("bundles", new org.json.JSONArray());
                    prof.getJSONArray("bundles").put("dsh-aiyayi");
                }
            }
            java.nio.file.Files.write(pkg.toPath(),
                    j.toString(2).getBytes("UTF-8"));
            return "dependencies.dsh-aiyayi=latest 已补写（守卫链现场装）";
        } catch (Throwable t) {
            return "依赖补写异常 " + t.getClass().getSimpleName() + ": " + t.getMessage();
        }
    }

    /**
     * profile 层 cordis.patch.yml 关键段自愈：缺"结构段"时从 APK assets 模板补写
     * （append 到顶层 YAML 数组尾部；模板自身=合法 patch 数组，三重验证见交卷）。
     *
     * <p>判据：按段判缺——agent-default-model / agent-preset-registry /
     * dsh-aiyayi-client 三者任一缺失即补（幂等：全在则零写盘）。模板里 5 段一次全补
     * （缺失即说明该机从没长全过，补齐优于逐段拼）；agent-default-model 段自带
     * "provider: scnet" 行（K60 正版口径）——scnet 未配 key 时引擎按无源处理，不炸。</p>
     *
     * @return 补写说明（boot-log 用）；null=无需补写（全段在位）
     */
    static String ensureCordisPatchSections(File rootfs) {
        File patch = new File(rootfs, "root/.dsh-launch/profiles/web/cordis.patch.yml");
        String need = "";
        try {
            String text = patch.isFile()
                    ? new String(java.nio.file.Files.readAllBytes(patch.toPath()), "UTF-8")
                    : "";
            if (!text.contains("agent-default-model")) need += " agent-default-model";
            if (!text.contains("agent-preset-registry")) need += " agent-preset-registry";
            if (!text.contains("dsh-aiyayi-client")) need += " dsh-aiyayi-client";
            if (need.isEmpty()) return null; // 全在：幂等零写盘
            String tpl = readAssetText("rootfs/bootstrap/cordis-patch-template.yml");
            if (tpl == null || tpl.isEmpty()) {
                return "模板缺失（assets/rootfs/bootstrap/cordis-patch-template.yml）——跳过补写";
            }
            // append 前补一行空行（盘上文件以注释行结尾时也保持数组元素边界清晰）
            StringBuilder out = new StringBuilder();
            out.append(text);
            if (text.length() > 0 && !text.endsWith("\n")) out.append('\n');
            if (!text.trim().isEmpty()) out.append('\n');
            out.append("# [vc84] 导入链收尾自动补写（缺段：").append(need.trim()).append("；模板=K60 正版段落结构）\n");
            out.append(tpl);
            File parent = patch.getParentFile();
            if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
                return "目录创建失败：" + parent.getAbsolutePath();
            }
            FileOutputStream fo = new FileOutputStream(patch, false); // 整写（已含原文本）
            fo.write(out.toString().getBytes("UTF-8"));
            fo.close();
            try { patch.setLastModified(System.currentTimeMillis()); } catch (Throwable ignore) {}
            return "补写段：" + need.trim();
        } catch (Throwable t) {
            return "补写异常 " + t.getClass().getSimpleName() + ": " + t.getMessage();
        }
    }

    /** 读 APK assets 小文件（模板/正本件）。 */
    static String readAssetText(String assetPath) {
        try {
            java.io.InputStream is = AppCtx.get().getAssets().open(assetPath);
            java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) > 0) bo.write(buf, 0, n);
            is.close();
            return new String(bo.toByteArray(), "UTF-8");
            // 读失败（缺件）返回 null，调用方如实跳过
        } catch (Throwable t) {
            return null;
        }
    }
}
