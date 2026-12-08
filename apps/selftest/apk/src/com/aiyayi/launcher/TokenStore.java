package com.aiyayi.launcher;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Token storage: Android Keystore AES-256-GCM. Access/refresh tokens are stored encrypted
 * under prefs key "tokens.v1" as "iv:ct" hex. No EncryptedSharedPreferences dependency
 * (manual equivalent, one file fewer).
 */
public final class TokenStore {
    private static final String KS = "AndroidKeyStore";
    private static final String ALIAS = "aiyayi_panel_token";
    private static final String PREF = "account";
    private static final String KEY = "tokens.v1";
    /** vc33：token 种类标记（同 PREF）。"account"=官方浏览器流 URL 交接的 accountToken
     *  （走 /api/v1/account/devices）；"device"或缺省=旧 device accessToken（走
     *  /api/v1/devices 兼容）。存储结构不变，仅多一个 pref 键。 */
    private static final String KIND = "tokens.kind";
    private static final int GCM_TAG_BITS = 128;
    private static final int IV_LEN = 12;

    private TokenStore() {}

    private static SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance(KS);
        ks.load(null);
        SecretKey existing = (SecretKey) ks.getKey(ALIAS, null);
        if (existing != null) return existing;
        KeyGenerator gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KS);
        gen.init(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return gen.generateKey();
    }

    public static synchronized void save(Context ctx, String accessToken, String refreshToken) {
        save(ctx, accessToken, refreshToken, "device");
    }

    /** vc33：带种类保存。kind="account"（浏览器流 URL 交接）或 "device"（遗留）。
     *  vc37【根因修复，vc36 实测实锤】：save 的加密链异常曾静默吞（catch ignore）——
     *  实测 login 日志打了、state-refresh has=false，唯一代码级解释=Keystore/Cipher
     *  抛异常 putString 根本没执行（load 侧同理解密失败也返回 null）。本版：
     *  ①异常落 OauthDebug（带阶段名）；②key()/Cipher 失败自愈一次（删 alias 重建）；
     *  ③返回写入成败，调用方可对账。 */
    public static boolean save(Context ctx, String accessToken, String refreshToken, String kind) {
        try {
            String enc = encrypt(accessToken, refreshToken);
            android.content.SharedPreferences.Editor ed =
                    ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit();
            ed.putString(KEY, enc);
            ed.putString(KIND, kind == null ? "device" : kind);
            ed.apply();
            return true;
        } catch (Exception e) {
            // vc37：第一次失败→删 alias 重建 key 再试一次（AndroidKeyStore 偶发态）
            try {
                resetKey();
                String enc = encrypt(accessToken, refreshToken);
                android.content.SharedPreferences.Editor ed =
                        ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit();
                ed.putString(KEY, enc);
                ed.putString(KIND, kind == null ? "device" : kind);
                ed.apply();
                OauthDebug.log(ctx, "ts-save-retry", "ok after resetKey");
                return true;
            } catch (Exception e2) {
                OauthDebug.log(ctx, "ts-save-fail",
                        e2.getClass().getSimpleName() + " " + e2.getMessage()
                                + " (first: " + e.getClass().getSimpleName() + ")");
                return false;
            }
        }
    }

    /**
     * 加密纯函数：token 对 \n 分隔后 AES/GCM 加密。
     * vc38【真凶修复，vc37 实测实锤 ts-save-fail InvalidAlgorithmParameterException
     * "Caller-provided IV not permitted"】：Android API 31+ 的 AndroidKeyStore 禁止
     * caller-provided IV（K60 Android 16 必踩）——改为标准写法：init 不传 IV，
     * Keystore 自己出（GCM 必随机）；密文布局取 c.getIV() 回显，存储格式仍 iv:ct hex
     * （旧格式兼容：读侧 iv 永远取自存储前缀，写侧布局变化不影响旧数据读——旧数据
     * 由 caller IV 加密，读侧算法相同，只要 key 还在就解得开；key 缺失走既有
     * ts-load-fail 路径清库重登）。
     */
    private static String encrypt(String accessToken, String refreshToken) throws Exception {
        String plain = (accessToken == null ? "" : accessToken)
                + "\n" + (refreshToken == null ? "" : refreshToken);
        SecretKey k = key();
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        // vc38：init 不带任何 IV 参数（spec/rand 都不要）——Keystore 自己生成随机 IV
        c.init(Cipher.ENCRYPT_MODE, k);
        byte[] ct = c.doFinal(plain.getBytes("UTF-8"));
        byte[] iv = c.getIV();
        if (iv == null || iv.length != IV_LEN) throw new IllegalStateException(
                "keystore iv absent or wrong len: " + (iv == null ? -1 : iv.length));
        return hex(iv) + ":" + hex(ct);
    }

    /** vc37：删 alias 强制重建（自愈路径专用）。 */
    private static void resetKey() throws Exception {
        KeyStore ks = KeyStore.getInstance(KS);
        ks.load(null);
        if (ks.containsAlias(ALIAS)) ks.deleteEntry(ALIAS);
    }

    /** vc33：当前 token 种类（"account"/"device"）；无 token 返回 null。 */
    public static String kind(Context ctx) {
        if (load(ctx) == null) return null;
        String k = ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).getString(KIND, null);
        return k == null ? "device" : k;
    }

    /** Returns {accessToken, refreshToken}; null when nothing stored or decrypt fails.
     *  vc37：解密链异常不再静默——落 OauthDebug（load-fail），与 save 侧同一对账面。 */
    public static String[] load(Context ctx) {
        try {
            String enc = ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).getString(KEY, null);
            if (enc == null) return null;
            int sep = enc.indexOf(':');
            if (sep <= 0) return null;
            byte[] iv = unhex(enc.substring(0, sep));
            byte[] ct = unhex(enc.substring(sep + 1));
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(GCM_TAG_BITS, iv));
            String plain = new String(c.doFinal(ct), "UTF-8");
            int nl = plain.indexOf('\n');
            if (nl < 0) return null;
            return new String[]{plain.substring(0, nl), plain.substring(nl + 1)};
        } catch (Exception e) {
            try {
                OauthDebug.log(ctx, "ts-load-fail",
                        e.getClass().getSimpleName() + " " + e.getMessage());
            } catch (Throwable ignore) {}
            return null;
        }
    }

    public static synchronized void clear(Context ctx) {
        android.content.SharedPreferences.Editor ed =
                ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit();
        ed.remove(KEY);
        ed.remove(KIND);
        ed.apply();
    }

    public static boolean has(Context ctx) {
        return load(ctx) != null;
    }

    private static String hex(byte[] b) {
        StringBuilder s = new StringBuilder();
        for (byte x : b) s.append(String.format("%02x", x));
        return s.toString();
    }

    private static byte[] unhex(String s) {
        byte[] out = new byte[s.length() / 2];
        for (int i = 0; i < out.length; i++)
            out[i] = (byte) Integer.parseInt(s.substring(i * 2, i * 2 + 2), 16);
        return out;
    }
}
