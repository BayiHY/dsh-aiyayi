package com.aiyayi.launcher;

import android.content.Context;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * Payment/banking package blacklist (design doc 4.4 hard line #1): any verb touching a
 * blacklisted package is denied regardless of mode or switches. Built-in list is additive
 * only in-factory; user additions stored in prefs and merged at check time.
 */
public final class Blacklist {
    private static final String PREF = "blacklist";
    private static final String KEY_EXTRA = "extra_packages";

    /** Built-in factory list: payment + major CN banks (design doc 4.4, built-in list). */
    private static final String[] BUILTIN = {
            "com.eg.android.AlipayGphone",            // 支付宝
            "com.unionpay",                            // 云闪付
            "com.google.android.apps.walletnfcrel",    // Google Wallet
            "com.chinamworld.main",                    // 建设银行
            "com.icbc",                                // 工商银行
            "com.cmb.pb",                              // 招商银行
            "com.android.bankabc",                     // 农业银行
            "com.chinamworld.bocmbci",                 // 中国银行
            "com.chinamworld.bocmbci.wallet",          // 中行钱包
            "com.mobile363.app",                       // 交通银行
            "com.android.bank",                        // 通用银行占位
            "cn.gov.pbc",                              // 人民银行（防误触）
            "com.psbc",                                // 邮储银行
            "com.citic.bank.mobile",                   // 中信银行
            "com.ecitic.bank.mobile",                  // 中信银行另一包名
            "com.spdb.software.bank",                  // 浦发银行
            "com.cmbc.cc.app",                         // 民生银行
            "com.cebbank.mobile.cbb",                  // 光大银行
            "com.hxb.mobile.android",                  // 华夏银行
    };

    private Blacklist() {}

    /** User-added packages (SharedPreferences). Built-in entries cannot be removed. */
    public static List<String> extras(Context ctx) {
        String raw = ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE)
                .getString(KEY_EXTRA, "");
        List<String> out = new ArrayList<>();
        if (raw != null && !raw.isEmpty()) {
            for (String s : raw.split(",")) {
                if (!s.trim().isEmpty()) out.add(s.trim());
            }
        }
        return out;
    }

    public static boolean addExtra(Context ctx, String pkg) {
        if (pkg == null || !pkg.matches("[A-Za-z0-9_]+(\\.[A-Za-z0-9_]+)+")) return false;
        if (isBuiltin(pkg)) return true; // already covered
        List<String> cur = extras(ctx);
        if (cur.contains(pkg)) return true;
        cur.add(pkg);
        ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit()
                .putString(KEY_EXTRA, join(cur)).apply();
        return true;
    }

    public static boolean removeExtra(Context ctx, String pkg) {
        if (isBuiltin(pkg)) return false; // built-in is not removable
        List<String> cur = extras(ctx);
        if (!cur.remove(pkg)) return false;
        ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit()
                .putString(KEY_EXTRA, join(cur)).apply();
        return true;
    }

    public static boolean isBuiltin(String pkg) {
        return Arrays.asList(BUILTIN).contains(pkg);
    }

    public static boolean contains(Context ctx, String pkg) {
        return pkg != null && (isBuiltin(pkg) || extras(ctx).contains(pkg));
    }

    /**
     * Best-effort package extraction from free-form shell text (design doc 4.4):
     * matches [a-z0-9_]+(\.[a-z0-9_]+){2,} and reports any blacklisted hit. Honest label:
     * this is best-effort precheck, the strong guarantee is structured-verb parsing + audit.
     */
    public static String firstHitInText(Context ctx, String text) {
        if (text == null) return null;
        java.util.regex.Matcher m =
                java.util.regex.Pattern.compile("[A-Za-z0-9_]+(\\.[A-Za-z0-9_]+){2,}").matcher(text);
        while (m.find()) {
            String cand = m.group().toLowerCase();
            if (contains(ctx, cand)) return cand;
        }
        return null;
    }

    private static String join(List<String> l) {
        StringBuilder b = new StringBuilder();
        for (String s : l) {
            if (b.length() > 0) b.append(',');
            b.append(s);
        }
        return b.toString();
    }
}
