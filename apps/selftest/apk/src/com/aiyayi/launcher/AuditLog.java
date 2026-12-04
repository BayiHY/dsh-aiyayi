package com.aiyayi.launcher;

import android.content.Context;
import android.system.Os;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Date;
import java.util.List;
import java.util.Locale;

/**
 * Audit log (design doc 4.4 hard line #3): every verb call (including denied ones) lands in
 * files/audit/audit-YYYYMMDD-<seq>.jsonl (0600, append-only style). Rotation: daily + 5MB per
 * file; retention 30 days / 50MB total, oldest first. Rotation itself is logged.
 * Line format: {ts, verb, argsDigest, callerSession, decision, exitCode, durationMs}.
 */
public final class AuditLog {
    private static final long MAX_FILE_BYTES = 5L * 1024 * 1024;
    private static final int KEEP_DAYS = 30;
    private static final long KEEP_TOTAL = 50L * 1024 * 1024;

    private static File dir;

    public static synchronized void init(Context ctx) {
        dir = new File(ctx.getFilesDir(), "audit");
        if (!dir.exists()) dir.mkdirs();
        try { Os.chmod(dir.getPath(), 0700); } catch (Exception ignore) {}
    }

    public static synchronized void write(String verb, String args, String callerSession,
                                          String decision, Integer exitCode, long durationMs) {
        if (dir == null) return;
        try {
            String day = new SimpleDateFormat("yyyyMMdd", Locale.US).format(new Date());
            File f = currentFile(day);
            StringBuilder line = new StringBuilder();
            line.append("{\"ts\":").append(System.currentTimeMillis())
                .append(",\"verb\":").append(Json.quoteStr(verb))
                .append(",\"argsSha256\":\"").append(sha256(args)).append('"')
                .append(",\"argsHead\":").append(Json.quoteStr(head(args, 256)))
                .append(",\"callerSession\":").append(Json.quoteStr(callerSession == null ? "" : callerSession))
                .append(",\"decision\":").append(Json.quoteStr(decision)).append(',')
                .append("\"exitCode\":").append(exitCode == null ? "null" : exitCode.toString())
                .append(",\"durationMs\":").append(durationMs).append("}\n");
            FileOutputStream out = new FileOutputStream(f, true);
            try { out.write(line.toString().getBytes("UTF-8")); out.flush(); }
            finally { out.close(); }
            try { Os.chmod(f.getPath(), 0600); } catch (Exception ignore) {}
        } catch (Exception ignore) {
            // Audit must never take the verb down; failures are visible by missing lines only.
        }
    }

    private static File currentFile(String day) throws IOException {
        File f = new File(dir, "audit-" + day + "-1.jsonl");
        int seq = 1;
        while (f.exists() && f.length() >= MAX_FILE_BYTES) {
            // Rotate: find next seq; log the rotation once.
            File next = new File(dir, "audit-" + day + "-" + (seq + 1) + ".jsonl");
            if (!next.exists()) {
                AuditLog.writeInternal("_rotation", day + " seq " + seq + " -> " + (seq + 1));
            }
            seq++;
            f = next;
        }
        enforceRetention();
        return f;
    }

    private static void writeInternal(String verb, String note) {
        try {
            File[] fs = dir.listFiles();
            if (fs == null || fs.length == 0) return;
            Arrays.sort(fs);
            FileOutputStream out = new FileOutputStream(fs[fs.length - 1], true);
            try {
                out.write(("{\"ts\":" + System.currentTimeMillis() + ",\"verb\":\"" + verb
                        + "\",\"note\":\"" + note + "\"}\n").getBytes("UTF-8"));
            } finally { out.close(); }
        } catch (Exception ignore) {}
    }

    private static void enforceRetention() {
        File[] fs = dir.listFiles();
        if (fs == null) return;
        long cutoff = System.currentTimeMillis() - KEEP_DAYS * 24L * 3600 * 1000;
        long total = 0;
        List<File> files = new ArrayList<>(Arrays.asList(fs));
        Collections.sort(files);
        for (File f : files) total += f.length();
        for (File f : files) {
            if (total <= KEEP_TOTAL) break;
            if (f.getName().startsWith("audit-")) {
                long len = f.length();
                if (f.delete()) total -= len;
            }
        }
        for (File f : files) {
            if (f.lastModified() < cutoff && f.getName().startsWith("audit-")) f.delete();
        }
    }

    /** audit.tail(n): last n lines across files (oldest file first, tail of the newest). */
    public static synchronized List<String> tail(int n) {
        List<String> out = new ArrayList<>();
        File[] fs = dir == null ? null : dir.listFiles();
        if (fs == null) return out;
        Arrays.sort(fs);
        for (int i = fs.length - 1; i >= 0 && out.size() < n; i--) {
            try {
                List<String> lines = readLines(fs[i]);
                for (int j = lines.size() - 1; j >= 0 && out.size() < n; j--) out.add(0, lines.get(j));
            } catch (Exception ignore) {}
        }
        return out;
    }

    /** audit.query({verb,decision,limit}): filter over all lines, newest last. */
    public static synchronized List<String> query(String verb, String decision, int limit) {
        List<String> out = new ArrayList<>();
        File[] fs = dir == null ? null : dir.listFiles();
        if (fs == null) return out;
        Arrays.sort(fs);
        for (File f : fs) {
            try {
                for (String line : readLines(f)) {
                    if (verb != null && !line.contains("\"verb\":\"" + verb + "\"")) continue;
                    if (decision != null && !line.contains("\"decision\":\"" + decision + "\"")) continue;
                    out.add(line);
                }
            } catch (Exception ignore) {}
        }
        while (out.size() > limit) out.remove(0);
        return out;
    }

    /** audit.stats(): file count, total bytes, oldest/newest ts. */
    public static synchronized java.util.Map<String, Object> stats() {
        java.util.Map<String, Object> m = new java.util.LinkedHashMap<>();
        File[] fs = dir == null ? null : dir.listFiles();
        long total = 0;
        long oldest = Long.MAX_VALUE;
        long newest = 0;
        int count = 0;
        if (fs != null) {
            for (File f : fs) {
                if (!f.getName().startsWith("audit-")) continue;
                count++;
                total += f.length();
                oldest = Math.min(oldest, f.lastModified());
                newest = Math.max(newest, f.lastModified());
            }
        }
        m.put("files", count);
        m.put("bytes", total);
        m.put("oldestTs", oldest == Long.MAX_VALUE ? null : (long) oldest);
        m.put("newestTs", newest == 0 ? null : (long) newest);
        return m;
    }

    private static List<String> readLines(File f) throws IOException {
        List<String> out = new ArrayList<>();
        java.io.BufferedReader r = new java.io.BufferedReader(
                new java.io.InputStreamReader(new java.io.FileInputStream(f), "UTF-8"));
        try {
            String line;
            while ((line = r.readLine()) != null) out.add(line);
        } finally { r.close(); }
        return out;
    }

    private static String head(String s, int max) {
        if (s == null) return "";
        return s.length() <= max ? s : s.substring(0, max);
    }

    private static String sha256(String s) {
        try {
            MessageDigest d = MessageDigest.getInstance("SHA-256");
            byte[] h = d.digest((s == null ? "" : s).getBytes("UTF-8"));
            StringBuilder b = new StringBuilder();
            for (byte x : h) b.append(String.format("%02x", x));
            return b.toString();
        } catch (Exception e) {
            return "unavailable";
        }
    }
}
