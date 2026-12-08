package com.aiyayi.launcher;

import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Minimal HTTPS client for the console API (base = ServerStore 可配置).
 * Endpoints (probed 2026-11-28, camelCase envelope, error = {error:{code,message,requestId}}):
 *   GET  /api/v1/auth/oauth/providers -> {items:[{id,displayName,startUrl,qrStartUrl}]}
 *   POST /api/v1/auth/oauth/qr/start?provider=zhihu -> {qrId, scanUrl}
 *   GET  /api/v1/devices  Authorization: Bearer <accessToken> -> {items:[{deviceId,name,
 *     platform,online,clientVersion,lastSeenAt}]}
 *   GET  /api/v1/account/devices  Authorization: Bearer <accountToken>  (vc33, SPA 现役)
 * 401 triggers one refresh-token retry (v0.3 single retry, spec item 3).
 * v0.4.2：邮箱口令登录端点 /api/v1/auth/login 已删——认证只走知乎 OAuth 扫码绑定。
 * vc33：OAuth 交接改浏览器流 URL 收割（?token=，官方现行协议），localStorage 三键兜底。
 */
public final class ApiClient {
    /** v0.4.0 P1：BASE 改为按配置取（ServerStore）；无 Context 静态调用处传 BASE(ctx)。 */
    @Deprecated public static final String BASE = "https://dsh.r2049.cn";

    public static String BASE(Context ctx) { return ctx == null ? BASE : ServerStore.get(ctx); }
    private static final int CONNECT_MS = 10_000;
    private static final int READ_MS = 20_000;

    private ApiClient() {}

    /** Result of one call; ok=false carries the best error message we can build. */
    public static final class Result {
        public boolean ok;
        public int status;
        public String body;
        public String error; // user-displayable

        static Result ok(int status, String body) {
            Result r = new Result();
            r.ok = true; r.status = status; r.body = body;
            return r;
        }
        static Result fail(int status, String body, String msg) {
            Result r = new Result();
            r.ok = false; r.status = status; r.body = body; r.error = msg;
            return r;
        }
    }

    /** GET {server}/api/v1/devices with auto-refresh on 401 (single retry). */
    public static Result devices(Context ctx) {
        String[] tok = TokenStore.load(ctx);
        if (tok == null) return Result.fail(0, null, "未登录");
        Result r = request("GET", BASE(ctx) + "/api/v1/devices", null, tok[0], null);
        if (!r.ok && r.status == 401 && tok[1] != null && !tok[1].isEmpty()) {
            // Single refresh retry (v0.3). Refresh endpoint shape not yet probed with real
            // credentials; standard JSON {refreshToken}. On failure surface the 401.
            Map<String, Object> rb = new LinkedHashMap<>();
            rb.put("refreshToken", tok[1]);
            Result rr = request("POST", BASE(ctx) + "/api/v1/auth/refresh",
                    Json.write(rb), null, null);
            if (rr.ok) {
                try {
                    Map<?, ?> m = (Map<?, ?>) Json.parse(rr.body);
                    Object box = m.containsKey("data") ? m.get("data") : m;
                    Map<?, ?> t = box instanceof Map ? (Map<?, ?>) box : m;
                    String access = firstString(t, "accessToken", "access_token", "access-token");
                    String refresh = firstString(t, "refreshToken", "refresh_token", "refresh-token");
                    if (access != null && !access.isEmpty()) {
                        TokenStore.save(ctx, access, refresh == null ? tok[1] : refresh);
                        // v0.4.2 修：换过 server 后 BASE 常量已过时，重试必须仍用配置的 BASE(ctx)
                        r = request("GET", BASE(ctx) + "/api/v1/devices", null, access, null);
                    }
                } catch (Exception ignore) { /* keep first 401 */ }
            }
        }
        return r;
    }

    /**
     * vc33（2026-12-06 官方云前端静态分析）：GET {server}/api/v1/account/devices，
     * Bearer accountToken（SPA 登录后设备列表现役端点，ThemeToggle `BI` 坐实）。
     * 无 refresh 逻辑——accountToken 是 OAuth 换发的长效 token，401 直接如实上抛。
     */
    public static Result accountDevices(Context ctx) {
        String[] tok = TokenStore.load(ctx);
        if (tok == null) return Result.fail(0, null, "未登录");
        return request("GET", BASE(ctx) + "/api/v1/account/devices", null, tok[0], null);
    }

    /** One HTTP call; error message prefers the API's error.message (envelope verified). */
    private static Result request(String method, String url, String jsonBody,
                                  String bearer, String contentType) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(CONNECT_MS);
            conn.setReadTimeout(READ_MS);
            conn.setRequestMethod(method);
            conn.setRequestProperty("Accept", "application/json");
            if (bearer != null) conn.setRequestProperty("Authorization", "Bearer " + bearer);
            if (jsonBody != null) {
                conn.setRequestProperty("Content-Type",
                        contentType == null ? "application/json; charset=utf-8" : contentType);
                conn.setDoOutput(true);
                OutputStream out = conn.getOutputStream();
                out.write(jsonBody.getBytes(StandardCharsets.UTF_8));
                out.flush();
                out.close();
            }
            int status = conn.getResponseCode();
            InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String body = in == null ? "" : readAll(in);
            if (status >= 200 && status < 300) return Result.ok(status, body);
            String msg = extractErrorMessage(body);
            if (msg == null) msg = "HTTP " + status;
            return Result.fail(status, body, msg);
        } catch (Exception e) {
            return Result.fail(0, null, "网络错误: " + e.getClass().getSimpleName()
                    + (e.getMessage() == null ? "" : " " + e.getMessage()));
        } finally {
            if (conn != null) try { conn.disconnect(); } catch (Exception ignore) {}
        }
    }

    /** Pull error.message / error.code out of the verified envelope; null when absent. */
    private static String extractErrorMessage(String body) {
        if (body == null || body.isEmpty()) return null;
        try {
            Map<?, ?> m = (Map<?, ?>) Json.parse(body);
            Object err = m.get("error");
            if (err instanceof Map) {
                Map<?, ?> e = (Map<?, ?>) err;
                String msg = Json.str((Map<?, ?>) e, "message");
                String code = Json.str((Map<?, ?>) e, "code");
                if (msg != null) return code == null ? msg : code + ": " + msg;
            }
        } catch (Exception ignore) {}
        return null;
    }


    // ================= OAuth (v0.3.1, 轮询版) =================
    // 协议考古 2026-11-28（失败/探测取证，无凭据未真调）：
    //   GET  /api/v1/auth/oauth/providers -> {items:[{id,displayName,startUrl,qrStartUrl}]} (200 实锤)
    //   POST /api/v1/auth/oauth/qr/start?provider=zhihu -> {qrId, scanUrl, expiresIn, provider} (200 实锤)
    //   GET  scanUrl -> 303 知乎授权页（state JWT 内含 qr_id；WebView 跟随即可）
    //   GET  /api/v1/auth/oauth/qr/status?qrId=... -> {status:"expired"} (200 实锤；
    //        completed 形态待真实授权实测，字段名容忍解析)
    // 注：直连 GET /api/v1/auth/oauth/start 是 303（浏览器流程用 cookie 绑定会话），
    //     APP 轮询版统一走 qr/start（qrId 无需 cookie 即可轮询）。

    /** GET providers -> items 原样返回（解析失败返回 null）。 */
    public static java.util.List<Object> oauthProviders(Context ctx) {
        Result r = request("GET", BASE(ctx) + "/api/v1/auth/oauth/providers", null, null, null);
        if (!r.ok) return null;
        try {
            Map<?, ?> m = (Map<?, ?>) Json.parse(r.body);
            Object items = m.get("items");
            if (items instanceof java.util.List) return (java.util.List<Object>) items;
        } catch (Exception ignore) {}
        return null;
    }

    /**
     * vc33 浏览器流入口：从 providers 的 zhihu 项取 startUrl（整页跳转的浏览器流，
     * 服务端 callback 后 302 回 ?token=）。拿不到 startUrl 时返回 null，调用方
     * 兜底走 qr/start 扫码流（本 APP 内结果一视同仁由 OAuthWebActivity 收割）。
     *
     * vc34 修复（装机实锤：providers.startUrl 返回相对路径 /api/v1/auth/oauth/start，
     * 原样透传被 WebView 当 file:// 加载报 net::ERR_FILE_NOT_FOUND）：非 http(s)
     * 开头一律按配置 BASE 绝对化——"/x" 直接拼，"x" 补 "/"，query 原样保留。
     * 返回值保证是可加载的绝对 URL（或 null）。
     */
    public static String oauthStartUrl(Context ctx) {
        java.util.List<Object> items = oauthProviders(ctx);
        String raw = null;
        if (items != null) {
            for (Object o : items) {
                if (!(o instanceof Map)) continue;
                Map<?, ?> it = (Map<?, ?>) o;
                if ("zhihu".equals(Json.str(it, "id"))) {
                    raw = Json.str(it, "startUrl");
                    if (raw != null && !raw.isEmpty()) break;
                }
            }
        }
        if (raw == null || raw.isEmpty()) return null;
        if (raw.startsWith("http://") || raw.startsWith("https://")) return raw;
        String base = BASE(ctx);
        if (base == null || base.isEmpty()) base = "https://dsh.r2049.cn";
        return base + (raw.startsWith("/") ? raw : "/" + raw);
    }

    /** POST qr/start -> {qrId, scanUrl} 或 error。qrStartPath 用 providers 返回的相对路径。 */
    public static Map<String, Object> oauthQrStart(Context ctx, String qrStartPath) {
        String path = qrStartPath == null ? "/api/v1/auth/oauth/qr/start" : qrStartPath;
        Result r = request("POST", BASE(ctx) + path, "{}", null, "application/json; charset=utf-8");
        if (!r.ok) return map("ok", false, "error", r.error);
        try {
            Map<?, ?> m = (Map<?, ?>) Json.parse(r.body);
            String qrId = firstString(m, "qrId", "qr_id", "id", "sessionId", "session");
            String scanUrl = firstString(m, "scanUrl", "scan_url", "url", "authorizeUrl");
            if (qrId == null || scanUrl == null) {
                return map("ok", false, "error", "qr/start 响应缺 qrId/scanUrl，raw=" + head(r.body, 200));
            }
            return map("ok", true, "qrId", qrId, "scanUrl", scanUrl);
        } catch (Exception e) {
            return map("ok", false, "error", "qr/start 解析失败: " + e.getMessage());
        }
    }

    /** GET qr/status -> {raw, statusClass, accessToken?, refreshToken?}。
     *  statusClass: completed / failed / waiting（未知词按 waiting 处理，诚实标注是猜测容忍）。 */
    public static Map<String, Object> oauthQrStatus(String qrId, android.content.Context debugCtx) {
        Result r = request("GET", BASE(debugCtx) + "/api/v1/auth/oauth/qr/status?qrId=" + urlEncode(qrId),
                null, null, null);
        // v0.3.2 排障：全响应原文落盘（completed 形态待真实授权校准）
        OauthDebug.log(debugCtx, "qrStatus", "http=" + r.status + " body=" + head(r.body, 800));
        if (!r.ok) return map("ok", false, "error", r.error, "statusClass", "waiting");
        try {
            Map<?, ?> m = (Map<?, ?>) Json.parse(r.body);
            String st = firstString(m, "status", "state").toLowerCase();
            Object box = m.containsKey("data") ? m.get("data") : m;
            Map<?, ?> t = box instanceof Map ? (Map<?, ?>) box : m;
            String access = firstString(t, "accessToken", "access_token");
            String refresh = firstString(t, "refreshToken", "refresh_token");
            String cls;
            if (st.contains("complet") || st.contains("success") || st.contains("ok")
                    || st.contains("authoriz") || access != null) cls = "completed";
            else if (st.contains("expir") || st.contains("fail") || st.contains("error")
                    || st.contains("denied") || st.contains("cancel")) cls = "failed";
            else cls = "waiting";
            Map<String, Object> out = map("ok", true, "statusClass", cls, "raw", st);
            if (access != null) out.put("accessToken", access);
            if (refresh != null) out.put("refreshToken", refresh);
            return out;
        } catch (Exception e) {
            return map("ok", false, "error", "status 解析失败: " + e.getMessage(), "statusClass", "waiting");
        }
    }

    private static String urlEncode(String s) {
        try { return java.net.URLEncoder.encode(s, "UTF-8"); }
        catch (Exception e) { return s == null ? "" : s; }
    }

    /** Device list parser; field names per spec, tolerating envelope variations. */
    public static java.util.List<Map<String, Object>> parseDevices(String body) throws Exception {
        java.util.List<Map<String, Object>> out = new java.util.ArrayList<>();
        Map<?, ?> m = (Map<?, ?>) Json.parse(body);
        Object box = m.containsKey("data") ? m.get("data") : m;
        Map<?, ?> d = box instanceof Map ? (Map<?, ?>) box : m;
        Object items = d.containsKey("items") ? d.get("items")
                : d.containsKey("devices") ? d.get("devices") : null;
        if (!(items instanceof java.util.List)) return out;
        for (Object o : (java.util.List<?>) items) {
            if (!(o instanceof Map)) continue;
            Map<?, ?> it = (Map<?, ?>) o;
            Map<String, Object> card = new LinkedHashMap<>();
            card.put("deviceId", firstString(it, "deviceId", "device_id", "id"));
            card.put("name", firstString(it, "name", "deviceName", "display_name"));
            card.put("platform", firstString(it, "platform", "os", "type"));
            card.put("online", it.get("online") instanceof Boolean ? it.get("online")
                    : Boolean.parseBoolean(String.valueOf(it.get("online"))));
            card.put("clientVersion", firstString(it, "clientVersion", "client_version", "version"));
            card.put("lastSeenAt", firstString(it, "lastSeenAt", "last_seen_at", "lastSeen"));
            out.add(card);
        }
        return out;
    }

    private static String firstString(Map<?, ?> m, String... keys) {
        for (String k : keys) {
            String v = Json.str(m, k);
            if (v != null) return v;
        }
        return null;
    }

    private static String readAll(InputStream in) throws Exception {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int r;
        while ((r = in.read(buf)) > 0) b.write(buf, 0, r);
        in.close();
        return b.toString("UTF-8");
    }

    private static String head(String s, int n) {
        if (s == null) return "";
        return s.length() <= n ? s : s.substring(0, n);
    }

    private static Map<String, Object> map(Object... kv) {
        Map<String, Object> m = new LinkedHashMap<>();
        for (int i = 0; i + 1 < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);
        return m;
    }
}
