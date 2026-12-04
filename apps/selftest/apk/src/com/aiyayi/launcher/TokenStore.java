package com.aiyayi.launcher;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.security.KeyStore;
import java.security.SecureRandom;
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
        try {
            String plain = (accessToken == null ? "" : accessToken)
                    + "\n" + (refreshToken == null ? "" : refreshToken);
            SecretKey k = key();
            byte[] iv = new byte[IV_LEN];
            new SecureRandom().nextBytes(iv);
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, k, new GCMParameterSpec(GCM_TAG_BITS, iv));
            byte[] ct = c.doFinal(plain.getBytes("UTF-8"));
            String enc = hex(iv) + ":" + hex(ct);
            ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit().putString(KEY, enc).apply();
        } catch (Exception ignore) { /* 存储失败下次要重登，不崩 */ }
    }

    /** Returns {accessToken, refreshToken}; null when nothing stored or decrypt fails. */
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
            return null;
        }
    }

    public static synchronized void clear(Context ctx) {
        ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit().remove(KEY).apply();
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
