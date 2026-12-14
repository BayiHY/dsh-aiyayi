package com.aiyayi.launcher;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * vc56 ②【真升级通道】gitee Release 整包源（rootfs 基础包线上源，李浩定案）。
 *
 * 职责：查询 release 资产（aiyayi-rootfs-<版本>.tar.xz + 同名 .sha256 校验件）→
 * 断点续传下载（.part 增量 + Range 头）→ sha256 全文件校验 → 原子 rename 换入。
 * 解包/迁移/重拉归 RuntimeExtractor.bootstrapFromFile 与既有换代链（MainActivity）。
 *
 * 安全口径：
 *   - 仓库=BayiHY/dsh-aiyayi 公开库，API 匿名可查（2026-11-30 实测 200）——APK 内
 *     不嵌任何 token（对外发布物零凭据红线）；私有化后需另走 token 方案（未定案项）。
 *   - .sha256 校验件缺失=拒绝下载（校验锚点必须有，绝不跳过校验落盘）。
 *   - sha 不匹配=删 .part 重来，绝不把未验证数据换入正式位。
 */
public final class GiteeSource {

    public static final String OWNER = "BayiHY";
    public static final String REPO = "dsh-aiyayi";
    static final java.util.regex.Pattern ASSET_RE =
            java.util.regex.Pattern.compile("^(?:aiyayi-rootfs-([0-9][A-Za-z0-9._-]*))\\.(?:tar\\.xz)$"
                            + "|^(rootfs-base-[0-9]{8}(?:-r[0-9]+)?)\\.(?:tar\\.xz)$",
                    java.util.regex.Pattern.CASE_INSENSITIVE);

    private GiteeSource() {}

    /** release 资产（query 结果）。 */
    public static final class Asset {
        public String version;      // 资产名捕获组（aiyayi-rootfs-<这里>.tar.xz）
        public String name;
        public String url;          // browser_download_url
        public String sha256Url;    // 同 release 内 .sha256 校验件（可 null）
        public long size;
    }

    /** 查询结果：ok=true 且 asset=null → 双源均未开通（无资产，真话）；ok=false → 双源查询失败。 */
    public static final class QueryResult {
        public boolean ok;
        public String error = "";
        public Asset asset;
        public String source = "gitee"; // 案M（vc93）：本结果来自哪一源（gitee/gitcode）
    }

    public static final String HOST_PRIMARY = "https://gitee.com";     // 案M：源 1 gitee（首选）
    public static final String HOST_FAILOVER = "https://gitcode.com";  // 案M：源 2 gitcode（OBS 两段式实锤 20261214：API 同构 v5，asset browser_download_url 直连可用）

    /** 查询最新含 rootfs 资产的 release（扫最近 5 个，匿名）——案M 双源容灾：
     *  源 1 gitee 查询失败/无资产 → 源 2 gitcode（API 同构）。结果带 source 字段
     *  供上层上屏"当前源"（真话原则）。 */
    public static QueryResult query() {
        QueryResult q = queryFrom(HOST_PRIMARY, "gitee");
        if (!q.ok || q.asset == null) {
            QueryResult q2 = queryFrom(HOST_FAILOVER, "gitcode");
            if (q2.ok && q2.asset != null) return q2; // 源 2 接管
            if (q.ok) return q; // 双源都无资产：保留源 1 的"未开通"真话
            q.error = q.error + " | 源2(gitcode): " + q2.error;
        }
        return q;
    }

    /** 单源查询（query 的双源容灾分身；host=gitee.com/gitcode.com 同 API 形态）。 */
    private static QueryResult queryFrom(String host, String sourceName) {
        QueryResult q = new QueryResult();
        q.source = sourceName;
        try {
            String body = httpGetText(
                    host + "/api/v5/repos/" + OWNER + "/" + REPO
                            + "/releases?per_page=5", 15_000);
            org.json.JSONArray arr = new org.json.JSONArray(body);
            for (int i = 0; i < arr.length(); i++) {
                org.json.JSONObject rel = arr.getJSONObject(i);
                org.json.JSONArray assets = rel.optJSONArray("assets");
                if (assets == null) continue;
                for (int j = 0; j < assets.length(); j++) {
                    org.json.JSONObject a = assets.getJSONObject(j);
                    String name = a.optString("name", "");
                    java.util.regex.Matcher m = ASSET_RE.matcher(name);
                    if (!m.find()) continue;
                    Asset as = new Asset();
                    // 案H（vc91）：双命名兼容——组1=aiyayi-rootfs-<ver>（旧名），组2=
                    // rootfs-base-<yyyymmdd>[-rN]（新命名，与 /sdcard/aiyayi/base 现役
                    // 包同名）；两捕获组恰有一个非空。version 写 rootfs.version 供换代判定。
                    as.version = m.group(1) != null ? m.group(1) : m.group(2);
                    as.name = name;
                    as.url = a.optString("browser_download_url", "");
                    as.size = a.optLong("size", 0);
                    for (int k = 0; k < assets.length(); k++) {
                        org.json.JSONObject s = assets.getJSONObject(k);
                        if ((name + ".sha256").equals(s.optString("name", ""))) {
                            as.sha256Url = s.optString("browser_download_url", null);
                        }
                    }
                    q.asset = as;
                    q.ok = true;
                    return q;
                }
            }
            q.ok = true; // 查询成功、无资产（源未开通——如实回，不装假源）
            return q;
        } catch (Exception e) {
            q.error = e.getClass().getSimpleName() + ": "
                    + (e.getMessage() == null ? "" : e.getMessage());
            return q;
        }
    }

    /** 拉取 .sha256 校验件文本（首 token=hex）。 */
    public static String fetchSha256(String sha256Url) throws Exception {
        String body = httpGetText(sha256Url, 15_000);
        String t = body.trim().split("\\s+")[0].toLowerCase();
        if (!t.matches("[0-9a-f]{64}")) throw new Exception("sha256 校验件格式异常: " + t);
        return t;
    }

    /**
     * 断点续传下载 → sha256 全文件校验 → 原子 rename 换入 dst。
     * .part 语义：中断保留（重试自动续传）；sha 不匹配=删除重来（数据已判废）。
     * @param cb 进度回调（phase=download|verify），可 null
     */
    public static void download(Asset a, String expectedSha256, File dst,
                                RuntimeExtractor.Progress cb) throws Exception {
        if (expectedSha256 == null || expectedSha256.isEmpty()) {
            throw new Exception("校验锚点缺失（expectedSha256 未传）——拒绝下载");
        }
        File dir = dst.getParentFile();
        if (dir != null) dir.mkdirs();
        File part = new File(dir, dst.getName() + ".part");
        long total = a.size;
        long have = part.exists() ? part.length() : 0;
        if (total > 0 && have > total) { part.delete(); have = 0; } // 残留异常：重来
        HttpURLConnection c = (HttpURLConnection) new URL(a.url).openConnection();
        c.setConnectTimeout(15_000);
        c.setReadTimeout(30_000);
        c.setRequestProperty("User-Agent", "aiyayi-launcher-vc56");
        if (have > 0) c.setRequestProperty("Range", "bytes=" + have + "-");
        int code = c.getResponseCode();
        boolean append;
        if (code == 206) append = true;
        else if (code == 200) { append = false; have = 0; } // 服务器不支持续传：从头
        else throw new Exception("下载 HTTP " + code + (have > 0 ? "（续传被拒）" : ""));
        long len = c.getContentLength();
        long grand = total > 0 ? total : (append ? have + Math.max(len, 0) : Math.max(len, 0));
        InputStream in = new BufferedInputStream(c.getInputStream(), 1 << 20);
        OutputStream out = new FileOutputStream(part, append);
        byte[] buf = new byte[1 << 20];
        long done = have, lastCb = 0;
        int n;
        while ((n = in.read(buf)) > 0) {
            out.write(buf, 0, n);
            done += n;
            if (cb != null && done - lastCb >= (4L << 20)) {
                lastCb = done;
                cb.on("download", (have > 0 ? "断点续传（自 " + (have >> 20) + "MB）" : "下载中"),
                        done, grand > 0 ? grand : done,
                        grand > 0 ? (int) Math.min(99, done * 100 / grand) : 0);
            }
        }
        out.close();
        in.close();
        c.disconnect();
        if (grand > 0 && done < grand) {
            throw new Exception("下载不完整 " + done + "/" + grand + "（.part 已保留，重试自动续传）");
        }
        if (cb != null) cb.on("verify", "sha256 全文件校验", 0, 1, 0);
        String got = RuntimeExtractor.sha256File(part);
        if (!got.equalsIgnoreCase(expectedSha256)) {
            part.delete(); // 数据已判废：删 .part，重试从零下载
            throw new Exception("sha256 不匹配：expect=" + expectedSha256.substring(0, 16)
                    + "… got=" + got.substring(0, 16) + "…（.part 已删除，重试重新下载）");
        }
        if (cb != null) cb.on("verify", "sha256 一致", 1, 1, 100);
        if (dst.exists()) dst.delete();
        if (!part.renameTo(dst)) throw new Exception(".part rename 失败：" + part);
    }

    /** 小文本 GET（API/校验件；正文限 1MB 防意外大响应）。 */
    private static String httpGetText(String url, int timeoutMs) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(timeoutMs);
        c.setReadTimeout(timeoutMs);
        c.setRequestProperty("User-Agent", "aiyayi-launcher-vc56");
        int code = c.getResponseCode();
        if (code < 200 || code >= 300) {
            c.disconnect();
            throw new Exception("HTTP " + code + " for " + url);
        }
        InputStream in = new BufferedInputStream(c.getInputStream(), 1 << 16);
        java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
        byte[] b = new byte[1 << 14];
        int n, total = 0;
        while ((n = in.read(b)) > 0) {
            total += n;
            if (total > (1 << 20)) { in.close(); c.disconnect(); throw new Exception("响应超 1MB"); }
            bo.write(b, 0, n);
        }
        in.close();
        c.disconnect();
        return bo.toString("UTF-8");
    }
}
