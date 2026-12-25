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
 * vc108（2026-12-15）：API 全灭 HTML 兜底层。深夜实测（K20 fresh 首启）：gitee API 403
 * （IP 级限流，连无关 repo 的 API 也 403）+ gitcode API 429（共享账号小时配额）→ API 全灭，
 * 但 gitee releases HTML 页与 CDN 资产直链全 200（限流只打 API 层）。query() 升四层链：
 *   ① gitee API（原逻辑）→ ② gitcode API（案M，原逻辑）→
 *   ③ releases HTML 轻解析（正则提取 download 链里的 tag+资产名，防御性：解析不了=明确报错降级）
 *   → ④ 已知 tag 直链探测（KNOWN_TAGS 候选组，最后兜底；资产名/tag 发新版时维护）。
 * 降级链真话：各层失败原因顺序拼进 error（成功走兜底层时 error 也带降级链，供上屏）；
 * source 标记命中层（gitee/gitcode/gitee-html/gitee-tag）。下载与校验口径零改动
 * （sha256 全文件校验、Range 断点续传、200 从头下兜底全照旧）。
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

    /** 查询结果：ok=true 且 asset=null → 全部各层均无资产（真话）；ok=false → 全层失败，
     *  error 含逐层死因降级链（四层：gitee API→gitcode API→HTML→已知 tag）。 */
    public static final class QueryResult {
        public boolean ok;
        public String error = "";
        public Asset asset;
        public String source = "gitee"; // 案M（vc93）：本结果来自哪一源（gitee/gitcode）
    }

    public static final String HOST_PRIMARY = "https://gitee.com";     // 案M：源 1 gitee（首选）
    public static final String HOST_FAILOVER = "https://gitcode.com";  // 案M：源 2 gitcode（OBS 两段式实锤 20261214：API 同构 v5，asset browser_download_url 直连可用）

    /** vc108 HTML 兜底层：releases 列表页（API 限流时不限，实测 200；2026-12-15 深夜）。 */
    public static final String RELEASES_PAGE_URL =
            HOST_PRIMARY + "/" + OWNER + "/" + REPO + "/releases";
    /** vc108 直链模板：gitee 网页资产下载链（HTML 页实勘形态，实测 200 不受 API 限流影响）。 */
    public static final String DOWNLOAD_URL_FMT =
            HOST_PRIMARY + "/" + OWNER + "/" + REPO + "/releases/download/%s/%s";
    /** vc108 第④层：已知 tag|资产名 维护表（发新版 rootfs 时追加一行；全部试败=真报错）。
     *  资产名带日期无法从 tag 推断，必须随发版维护；HEAD 探测 200 才采用，绝不装假资产。 */
    static final String[] KNOWN_TAGS = { "base-r5|rootfs-base-20261226-r1.tar.xz" }; // 12-26：升 base-r5（20261226 r1，sha 923b3422…，node v26.15.1 固化+libatomic 兜底）
    /** vc108 .sha256 伴随件名构造（HTML/直链两路同法：资产名+".sha256"）。 */
    static String shaName(String assetName) { return assetName + ".sha256"; }

    /** 查询最新含 rootfs 资产的 release（匿名）——案M 双源容灾 + vc108 四层兜底链：
     *  层① gitee API → 层② gitcode API（API 同构）→ 层③ gitee releases HTML 轻解析 →
     *  层④ 已知 tag 直链探测。上层（MainActivity）拿到的仍是 QueryResult/Asset，
     *  调用点零改动；结果带 source 字段供上层上屏"当前源"（真话原则）；走兜底层时
     *  error 保留前面各层失败原因串（不静默，供上屏降级链）。 */
    public static QueryResult query() {
        // vc117：默认路径改直链优先（零 API，彻底免限频）——李浩定"问路走 API 会被限、
        // 走路（直链）不被限"。gitee 匿名 API 403 / gitcode 429 是限频层，资产直链 CDN 全 200。
        // 直链层=双源 HEAD 探测（gitee 主 + gitcode 备），KNOWN_TAGS 维护表驱动，命中即返回。
        QueryResult qd = queryFromDirectLinks();
        if (qd.ok && qd.asset != null) {
            return qd; // 直链层命中，零 API 调用，结束
        }
        // 直链层全败：降级到原四层（API→API→HTML→已知 tag 单源直链），只作兜底
        // 层① + 层②：现有 API 双源（原逻辑不动）
        QueryResult q = queryFrom(HOST_PRIMARY, "gitee");
        if (!q.ok || q.asset == null) {
            QueryResult q2 = queryFrom(HOST_FAILOVER, "gitcode");
            if (q2.ok && q2.asset != null) return q2; // 源 2 接管
            String apiErr = q.ok
                    ? ("API 双源无资产（源1 gitee 无 rootfs 资产 | 源2 gitcode: "
                       + (q2.ok ? "无 rootfs 资产" : q2.error) + "）")
                    : ("API 双源不可达（源1 gitee: " + q.error
                       + " | 源2 gitcode: " + (q2.ok ? "无资产" : q2.error) + "）");
            // 层③：releases HTML 轻解析（API 限流时页面仍 200——2026-12-15 深夜实测兜底场）
            QueryResult qh = queryFromReleasesHtml();
            if (qh.ok && qh.asset != null) {
                qh.error = apiErr + " → HTML 兜底层接管"; // 降级链真话：前两层为何降级
                return qh;
            }
            String htmlErr = qh.ok ? "HTML 页无 rootfs 资产" : qh.error;
            // 层④：已知 tag 直链探测（HTML 也败的最后兜底）
            QueryResult qt = queryFromKnownTags();
            if (qt.ok && qt.asset != null) {
                qt.error = apiErr + " → HTML 兜底失败（" + htmlErr + "）→ 已知 tag 直链接管";
                return qt;
            }
            // 全灭：给结论带全链真话（各层死因顺序），不静默
            QueryResult fail = new QueryResult();
            fail.ok = false;
            fail.error = apiErr + " | HTML 兜底: " + htmlErr
                    + " | 已知 tag 直链: " + (qt.ok ? "候选 tag 无资产" : qt.error)
                    + "——请检查网络或手动放置 base 包";
            return fail;
        }
        return q;
    }

    /** vc108 HTML 资产下载链提取正则：/releases/download/&lt;tag&gt;/&lt;资产名&gt;
     *  （2026-12-15 gitee releases 页实勘形态；tag 名 [^"/]+，资产名 [^"/?#]+）。
     *  第一组=tag、第二组=文件名。 */
    private static final java.util.regex.Pattern DL_HREF_RE =
            java.util.regex.Pattern.compile(
                    "/" + OWNER + "/" + REPO + "/releases/download/([^\"/]+)/([^\"/?#]+)",
                    java.util.regex.Pattern.CASE_INSENSITIVE);

    /** vc108 层③：releases HTML 轻解析——正则提取页面上资产 download 链拿 tag+资产名，
     *  构造确定性直链（.sha256 同法）。防御性：页面结构变了/没有匹配资产=明确报错，
     *  绝不崩、绝不静默。选组口径=优先带 .sha256 伴随件链接的 tag（佐证资产三件套齐全）；
     *  伴随件未出现在页面也选（sha256Url 按同构直链构造，fetchSha256 时真验证，
     *  404 会被下载链按校验锚点缺失真报错——不装假锚点）。 */
    private static QueryResult queryFromReleasesHtml() {
        QueryResult q = new QueryResult();
        q.source = "gitee-html";
        try {
            String html = httpGetText(RELEASES_PAGE_URL, 15_000);
            if (html == null || html.length() < 200) {
                q.error = "HTML 页异常（" + (html == null ? "null" : html.length() + "B") + "）";
                return q;
            }
            java.util.LinkedHashMap<String, String> byTag =
                    new java.util.LinkedHashMap<>();  // tag → 首个匹配资产名（页序=最新序）
            java.util.HashSet<String> pageNames = new java.util.HashSet<>(); // 页面出现过的文件名
            java.util.regex.Matcher m = DL_HREF_RE.matcher(html);
            while (m.find()) {
                String tag = m.group(1);
                String name = m.group(2);
                pageNames.add(name); // 伴随件（.sha256/.manifest.json）也记——三件套齐全判据要用
                if (!ASSET_RE.matcher(name).find()) continue; // 主资产只认 rootfs 资产
                if (!byTag.containsKey(tag)) byTag.put(tag, name);
            }
            if (byTag.isEmpty()) {
                q.error = "HTML 解析成功但无 rootfs-base-*/aiyayi-rootfs-* 资产链接"
                        + "（页面结构或资产变动）";
                return q;
            }
            String pickTag = null, pickName = null;
            for (java.util.Map.Entry<String, String> e : byTag.entrySet()) {
                if (pickTag == null) { pickTag = e.getKey(); pickName = e.getValue(); }
                if (pageNames.contains(shaName(e.getValue()))) { // 优先三件套齐全的组
                    pickTag = e.getKey(); pickName = e.getValue(); break;
                }
            }
            q.ok = true;
            q.asset = buildAsset(pickTag, pickName);
            if (!pageNames.contains(shaName(pickName))) {
                q.error = "HTML 层：.sha256 伴随件未在页面出现，已按同构直链构造"
                        + "（fetchSha256 时真验证，404 按红线拒下载）";
            }
            return q;
        } catch (Exception e) {
            q.error = "HTML 兜底解析失败 " + e.getClass().getSimpleName() + ": "
                    + (e.getMessage() == null ? "" : e.getMessage());
            return q;
        }
    }

    /** vc117：直链优先层（零 API）——KNOWN_TAGS × 双 host（gitee 主 + gitcode 备）HEAD
     *  探测 tar 资产。命中即返回（source 标 gitee-direct / gitcode-direct 供上屏真话）。
     *  资产直链 CDN 不受 API 限频；.sha256 伴随件同构造（下载后校验口径零改动）。
     *  逐项失败原因收集进 error（不静默）；全败由 query() 降级到原四层兜底。 */
    private static QueryResult queryFromDirectLinks() {
        StringBuilder errs = new StringBuilder();
        String[][] hosts = { { HOST_PRIMARY, "gitee-direct" }, { HOST_FAILOVER, "gitcode-direct" } };
        for (String[] h : hosts) {
            String host = h[0], srcName = h[1];
            for (String spec : KNOWN_TAGS) {
                int sep = spec.indexOf('|');
                String tag = sep > 0 ? spec.substring(0, sep) : spec;
                String assetName = sep > 0 ? spec.substring(sep + 1) : null;
                try {
                    Asset as = buildAssetOn(host, tag, assetName);
                    java.net.HttpURLConnection c =
                            (java.net.HttpURLConnection) new java.net.URL(as.url).openConnection();
                    c.setRequestMethod("HEAD");
                    c.setConnectTimeout(12_000);
                    c.setReadTimeout(12_000);
                    c.setRequestProperty("User-Agent", "aiyayi-launcher-vc117");
                    int code = c.getResponseCode();
                    long len = c.getContentLengthLong();
                    c.disconnect();
                    if (code == 200) {
                        QueryResult q = new QueryResult();
                        q.ok = true;
                        q.source = srcName;
                        q.asset = as;
                        q.asset.size = len > 0 ? len : 0;
                        return q;
                    }
                    if (errs.length() > 0) errs.append("；");
                    errs.append(srcName).append("/").append(tag).append("→HTTP ").append(code);
                } catch (Exception e) {
                    if (errs.length() > 0) errs.append("；");
                    errs.append(srcName).append("/").append(tag).append("→")
                            .append(e.getClass().getSimpleName());
                }
            }
        }
        QueryResult fail = new QueryResult();
        fail.ok = false;
        fail.source = "direct";
        fail.error = errs.length() > 0 ? errs.toString() : "直链表为空";
        return fail;
    }

    /** vc108 层④：已知 tag 直链探测——KNOWN_TAGS 逐条（tag|资产名）HEAD 探测 tar 资产，
     *  200 即命中。纯构造（确定性 URL），无 HTML 依赖；逐条失败原因收集进最终 error（不静默）。 */
    private static QueryResult queryFromKnownTags() {
        StringBuilder errs = new StringBuilder();
        for (String spec : KNOWN_TAGS) {
            int sep = spec.indexOf('|');
            String tag = sep > 0 ? spec.substring(0, sep) : spec;
            String assetName = sep > 0 ? spec.substring(sep + 1) : null;
            try {
                Asset as = buildAsset(tag, assetName);
                // 探测 tar 主件：HEAD 只看响应码+Content-Length（72MB 大件不能 GET 整件）
                java.net.HttpURLConnection c =
                        (java.net.HttpURLConnection) new java.net.URL(as.url).openConnection();
                c.setRequestMethod("HEAD");
                c.setConnectTimeout(15_000);
                c.setReadTimeout(15_000);
                c.setRequestProperty("User-Agent", "aiyayi-launcher-vc108");
                int code = c.getResponseCode();
                long len = c.getContentLengthLong();
                c.disconnect();
                if (code == 200) {
                    QueryResult q = new QueryResult();
                    q.ok = true;
                    q.source = "gitee-tag";
                    q.asset = as;
                    q.asset.size = len > 0 ? len : 0;
                    return q;
                }
                if (errs.length() > 0) errs.append("；");
                errs.append(tag).append("→HTTP ").append(code);
            } catch (Exception e) {
                if (errs.length() > 0) errs.append("；");
                errs.append(tag).append("→").append(e.getClass().getSimpleName())
                        .append(": ").append(e.getMessage() == null ? "" : e.getMessage());
            }
        }
        QueryResult fail = new QueryResult();
        fail.ok = false;
        fail.source = "gitee-tag";
        fail.error = errs.length() > 0 ? errs.toString() : "候选 tag 表为空";
        return fail;
    }

    /** vc108 直链资产构造：tag+资产名 → DOWNLOAD_URL_FMT（gitee 网页 download 链同构）。
     *  资产名/版本对齐 ASSET_RE 双命名口径；.sha256 伴随件=资产名+".sha256" 同法构造。 */
    private static Asset buildAsset(String tag, String assetName) throws Exception {
        return buildAssetOn(HOST_PRIMARY, tag, assetName);
    }

    /** vc117：指定 host 的直链资产构造（gitee 主 / gitcode 备 同路径形态）。 */
    private static Asset buildAssetOn(String host, String tag, String assetName) throws Exception {
        if (assetName == null || assetName.isEmpty()) {
            // 层④表条目没带资产名：无推断依据（资产名带日期不可从 tag 推）——明确报错不猜
            throw new Exception("KNOWN_TAGS 条目缺资产名（格式 tag|资产名）：" + tag);
        }
        java.util.regex.Matcher m = ASSET_RE.matcher(assetName);
        if (!m.find()) throw new Exception("构造资产名不过 ASSET_RE：" + assetName);
        Asset as = new Asset();
        as.version = m.group(1) != null ? m.group(1) : m.group(2);
        as.name = assetName;
        String fmt = host + "/" + OWNER + "/" + REPO + "/releases/download/%s/%s";
        as.url = String.format(fmt, tag, assetName);
        as.sha256Url = String.format(fmt, tag, shaName(assetName));
        return as;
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
