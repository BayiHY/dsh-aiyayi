package com.aiyayi.launcher;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Arrays;
import java.nio.charset.StandardCharsets;

/**
 * VoiceFgsService —— 免提语音二期段2·熄屏常驻收音前台服务（2026-12-21 voice-ph2）。
 *
 * 背景：proot 拿不到 Android 麦（硬约束），收音必须在壳层做。本服务职责面：
 *   原生 AudioRecord 16k 单声道 → 能量 VAD 断句（一期能量兜底口径：RMS 阈值+
 *   噪声底自适应，静音 1.5s 断句，<1.2s 段丢弃，10s 强制收口）
 *   → 段打包 WAV → POST http://127.0.0.1:8737/asr（一期三层闸复用：
 *     TenVAD 段结构复核 / CAM++ 声纹门禁 / SenseVoice 转写）
 *   → POST http://127.0.0.1:8737/deliver（[语音] 前缀在 8737 组装，投主会话）。
 *
 * 壳层零模型依赖：识别/门禁/前缀全在 proot 侧 8737，壳层只管「收音+断句+HTTP」。
 * FGS 骨架照 AdbKeepService（specialUse|dataSync manifest 声明已全局）。
 *
 * 启动：startForegroundService(new Intent(ctx, VoiceFgsService.class))
 * 停止：startForegroundService(... setAction("stop")) 或 stopService。
 *
 * 线程模型：录音线程（daemon）只做读 PCM+帧能量判定+段缓冲；HTTP 上送在主线程
 * handler.post 排队（低频：一段一次，ASR 200ms 级）。唤醒锁 PARTIAL 30min 上限。
 *
 * 段3/段4 预留：VF_WAKE_ENABLE（唤醒词门，未实现）、speaker 字段透传（8737 已支持）。
 */
public class VoiceFgsService extends Service {
    private static final String CHANNEL = "voicefgs";
    private static final int NOTIFICATION_ID = 0x564F; // "VO"
    private static final String TAG = "voicefgs";
    // ★编译表坑（2026-12-21 实测）：android-all-14 编译表的 MediaRecorder$AudioSource
    // 常量池缺 MICROPHONE 字段（只有 DEFAULT），javac 报 "cannot find symbol"。
    // Android 官方 AudioSource.MICROPHONE 自 API 1 起恒为 1（ABI 稳定，无变更记录），
    // 用显式常量绕开编译表缺口，运行时值与系统常量相同。
    private static final int AUDIO_SOURCE_MICROPHONE = 1;

    // ---- 收音参数（一期校准口径）----
    private static final int SAMPLE_RATE = 16000;
    private static final int FRAME_SAMPLES = 320;         // 20ms @16k
    private static final double RMS_ABS_MIN = 0.004;      // ≈-48dB 绝对下限（躺床小音量校准值）
    private static final double NOISE_FLOOR_MULT = 3.0;   // 噪声底自适应：rms >= floor*3 才算语音（防静音线简化口径）
    private static final long SILENCE_MS = 1500;          // 静音 1.5s 断句
    private static final double MIN_SEG_SEC = 1.2;        // 一期口径：<1.2s 段丢弃
    private static final long MAX_SEG_MS = 10000;         // 长段强制收口（一期 10s 强吐口径）
    private static final short[] PREROLL_SILENCE = null;  // 前滚：用预缓冲实现
    private static final int PREROLL_FRAMES = 15;         // 前滚 0.3s（15×20ms）

    private AudioRecord recorder;
    private volatile boolean recording = false;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private PowerManager.WakeLock wakeLock;
    private Thread recThread;

    // 段缓冲状态（recThread 单线程访问，segLock 保护上送侧读取）
    private final Object segLock = new Object();
    private short[] segBuf = new short[0];
    private final java.util.ArrayDeque<short[]> preroll = new java.util.ArrayDeque<>();
    private boolean inSpeech = false;
    private long lastVoiceMs = 0;   // 最后一个语音帧时刻（静音帧不刷新）
    private long segStartMs = 0;
    private double noiseFloorRms = 0.004; // 噪声底估计（EMA，只学非语音帧），初值=绝对下限

    // 统计
    private int segCount = 0;
    private int droppedCount = 0;

    @Override
    public void onCreate() {
        super.onCreate();
        AuditLog.init(this);
        startForegroundCompat();
        acquireWakeLock();
        AuditLog.write(TAG, "created", "", "", null, 0);
        try { BootLogFeed.log("INFO", "[voicefgs] 免提收音 FGS 在岗（START_STICKY）"); } catch (Throwable ignore) {}
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if ("stop".equals(action)) {
            stopRecordingInternal();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!recording) startRecording();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        stopRecordingInternal();
        releaseWakeLock();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    // ---- FGS 通知（照 AdbKeepService 骨架）----
    private void startForegroundCompat() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "免提收音",
                    NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("免提语音二期：熄屏常驻收音，说话投进主会话");
            nm.createNotificationChannel(ch);
        }
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        b.setContentTitle("免提收音中")
         .setContentText("说话即识别，自动投进主会话；通知栏可点停止")
         .setSmallIcon(android.R.drawable.ic_btn_speak_now)
         .setOngoing(true);
        startForeground(NOTIFICATION_ID, b.build());
    }

    private void acquireWakeLock() {
        try {
            wakeLock = ((PowerManager) getSystemService(Context.POWER_SERVICE))
                    .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "VoiceFgs:rec");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire(30 * 60 * 1000L); // 30min 上限防永持；FGS 本身就是保活伞
        } catch (Throwable t) {
            AuditLog.write(TAG, "wakelock-fail", "", t.getMessage(), null, 0);
        }
    }

    private void releaseWakeLock() {
        try { if (wakeLock != null && wakeLock.isHeld()) wakeLock.release(); } catch (Throwable ignore) {}
    }

    // ---- 收音主链 ----
    private void startRecording() {
        try {
            int minBuf = AudioRecord.getMinBufferSize(SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            int buf = Math.max(SAMPLE_RATE * 2, minBuf * 2); // ≥1s
            // ★编译表坑（2026-12-21）：robolectric android-all-14 编译表缺
            // MediaRecorder.AudioSource.MICROPHONE 符号（javac "cannot find symbol"），
            // 用 ABI 常量 1（AudioSource.MICROPHONE 自 API 1 起恒为 1）绕开，运行时值相同。
            recorder = new AudioRecord(AUDIO_SOURCE_MICROPHONE, SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, buf);
            if (recorder.getState() != AudioRecord.STATE_INITIALIZED) {
                throw new IllegalStateException("AudioRecord init failed (mic busy or denied)");
            }
            recorder.startRecording();
            recording = true;
            synchronized (segLock) {
                segBuf = new short[0];
                preroll.clear();
                inSpeech = false;
                segStartMs = 0;
                noiseFloorRms = RMS_ABS_MIN;
            }
            final AudioRecord rec = recorder;
            recThread = new Thread(() -> recLoop(rec), "VoiceFgs-rec");
            recThread.setDaemon(true);
            recThread.start();
            AuditLog.write(TAG, "recording-start buf=" + buf, "", "", null, 0);
        } catch (Throwable t) {
            AuditLog.write(TAG, "rec-fail", "", t.getMessage(), null, 0);
            try { BootLogFeed.log("ERROR", "[voicefgs] 收音启动失败: " + t.getMessage()); } catch (Throwable ignore) {}
            recording = false;
            stopForeground(true);
            stopSelf();
        }
    }

    /** 录音线程主循环：读 PCM → 20ms 帧能量判定 → 段缓冲/断句。 */
    private void recLoop(AudioRecord rec) {
        int bytesPerRead = FRAME_SAMPLES * 2 * 10; // 200ms 一读（10 帧），减线程唤醒频率
        byte[] raw = new byte[bytesPerRead];
        long nowBase = System.currentTimeMillis();
        while (recording && rec.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
            int read = rec.read(raw, 0, raw.length);
            if (read <= 0) continue;
            int n = read / 2; // short 数
            long now = System.currentTimeMillis();
            for (int f = 0; f + FRAME_SAMPLES <= n; f += FRAME_SAMPLES) {
                double sum = 0;
                for (int j = 0; j < FRAME_SAMPLES; j++) {
                    int idx = (f + j) * 2;
                    int lo = raw[idx] & 0xFF;
                    int hi = raw[idx + 1]; // 符号扩展
                    short s = (short) ((hi << 8) | lo);
                    sum += (double) s * s;
                }
                double rms = Math.sqrt(sum / FRAME_SAMPLES);
                short[] frame = new short[FRAME_SAMPLES];
                for (int j = 0; j < FRAME_SAMPLES; j++) {
                    int idx = (f + j) * 2;
                    frame[j] = (short) (((raw[idx + 1]) << 8) | (raw[idx] & 0xFF));
                }
                handleFrame(rms, frame, now);
            }
        }
    }

    /** 能量 VAD 单帧处理（一期能量兜底口径 + 噪声底自适应 + 前滚）。 */
    private void handleFrame(double rms, short[] frame, long now) {
        boolean above = rms >= Math.max(RMS_ABS_MIN, noiseFloorRms * NOISE_FLOOR_MULT);
        if (!above) {
            noiseFloorRms = noiseFloorRms * 0.95 + rms * 0.05; // EMA 只学背景
        }
        synchronized (segLock) {
            if (!inSpeech) {
                preroll.addLast(frame);
                if (preroll.size() > PREROLL_FRAMES) preroll.pollFirst();
                if (above) {
                    inSpeech = true;
                    segStartMs = now;
                    lastVoiceMs = now;
                    segBuf = new short[0];
                    for (short[] f : preroll) { // 前滚 0.3s 防起音截断
                        segBuf = concat(segBuf, f);
                    }
                    preroll.clear();
                    segBuf = concat(segBuf, frame);
                }
                return;
            }
            // inSpeech
            if (above) {
                segBuf = concat(segBuf, frame);
                lastVoiceMs = now;
            } else {
                segBuf = concat(segBuf, frame); // 静音帧也进段（保词间停顿），但 lastVoiceMs 不刷新
            }
            if (now - segStartMs >= MAX_SEG_MS) {
                finalizeSegment(true);
            } else if (now - lastVoiceMs >= SILENCE_MS) {
                finalizeSegment(false);
            }
        }
    }

    private static short[] concat(short[] a, short[] b) {
        short[] out = Arrays.copyOf(a, a.length + b.length);
        System.arraycopy(b, 0, out, a.length, b.length);
        return out;
    }

    /** 断句：短段丢弃；合格段打包 WAV 上送（主线程 handler 排队）。 */
    private void finalizeSegment(boolean forced) {
        short[] seg;
        synchronized (segLock) {
            if (segBuf.length == 0) { inSpeech = false; segStartMs = 0; return; }
            seg = segBuf;
            segBuf = new short[0];
            preroll.clear();
            inSpeech = false;
            segStartMs = 0;
        }
        double durSec = (double) seg.length / SAMPLE_RATE;
        segCount++;
        if (durSec < MIN_SEG_SEC) {
            droppedCount++;
            AuditLog.write(TAG, String.format("drop-short %.2fs #%d", durSec, segCount), "", "", null, 0);
            return;
        }
        final short[] segCopy = seg;
        final boolean isForced = forced;
        handler.post(() -> uploadSegment(segCopy, durSec, isForced));
    }

    /** 主线程上送：/asr 转写 → /deliver 投递（[语音] 前缀在 8737 组装）。 */
    private void uploadSegment(short[] seg, double durSec, boolean forced) {
        try {
            byte[] wav = wavEncode(seg, SAMPLE_RATE);
            String asrResp = httpPost("http://127.0.0.1:8737/asr", wav, "audio/wav");
            String text = extractJsonString(asrResp, "text");
            if (text == null || text.trim().isEmpty()) {
                // 403 tenvad/voice：零痕迹丢弃（一期纪律：被拒段不投不存）
                AuditLog.write(TAG, String.format("asr-reject %.1fs%s #%d", durSec, forced ? " forced" : "", segCount), "", trim(asrResp, 120), null, 0);
                return;
            }
            // ==== 二期段4·目标说话人提取（voice-ph2 2026-12-21）====
            // /asr 已返回 speaker（一期声纹门禁产出，未注册/交流模式时为 null）。
            // 壳层原样透传给 /deliver，由服务端按 VF_TARGET_SPEAKER 决定筛不筛——
            // 筛选策略留在服务端（可零重启改环境变量），壳层只负责如实上报身份。
            String speaker = extractJsonString(asrResp, "speaker");
            String gateScore = extractJsonNumber(asrResp, "gateScore");
            AuditLog.write(TAG, String.format("asr-ok %.1fs #%d spk=%s", durSec, segCount, speaker == null ? "-" : speaker),
                    "", trim(text, 60) + (gateScore != null ? " g=" + gateScore : ""), null, 0);
            // ==== 二期段3·唤醒词 + 插话即停（voice-ph2 2026-12-21）====
            // wake=true 常带：服务端按 VF_WAKE_MODE 决定闸/插话/忽略（off=不启用唤醒词）。
            // 唤醒词命中且 mode=gate_steer 时服务端走 steer（插话打断），壳层无需知道。
            StringBuilder body = new StringBuilder("{\"text\":").append(jsonQuote(text));
            body.append(",\"wake\":true");
            if (speaker != null && !speaker.isEmpty()) {
                body.append(",\"speaker\":").append(jsonQuote(speaker));
            }
            body.append("}");
            String delResp = httpPost("http://127.0.0.1:8737/deliver",
                    body.toString().getBytes(StandardCharsets.UTF_8), "application/json");
            String delMode = extractJsonString(delResp, "mode");
            String delRejected = extractJsonString(delResp, "rejected");
            if (delRejected != null) {
                // 403 wake/speaker：服务端闸拦，零痕迹（不投不存）
                AuditLog.write(TAG, String.format("deliver-reject %s #%d", delRejected, segCount),
                        "", trim(text, 40) + " -> " + trim(delResp, 100), null, 0);
            } else {
                AuditLog.write(TAG, String.format("deliver mode=%s #%d", delMode == null ? "?" : delMode, segCount),
                        "", trim(text, 40) + " -> " + trim(delResp, 100), null, 0);
            }
        } catch (Throwable t) {
            AuditLog.write(TAG, "chain-fail", "", t.getMessage(), null, 0);
        }
    }

    private void stopRecordingInternal() {
        if (!recording) return;
        recording = false;
        try {
            if (recThread != null) recThread.join(1000);
        } catch (Throwable ignore) {}
        try { if (recorder != null) { recorder.stop(); recorder.release(); } } catch (Throwable ignore) {}
        recorder = null;
        // 收尾：未断完的段强制上送
        synchronized (segLock) {
            if (inSpeech && segBuf.length > 0) {
                inSpeech = false;
                short[] seg = segBuf;
                segBuf = new short[0];
                double durSec = (double) seg.length / SAMPLE_RATE;
                if (durSec >= MIN_SEG_SEC) {
                    handler.post(() -> uploadSegment(seg, durSec, true));
                }
            }
        }
        try { stopForeground(true); } catch (Throwable ignore) {}
        AuditLog.write(TAG, "recording-stop segs=" + segCount + " dropped=" + droppedCount, "", "", null, 0);
    }

    // ---- 工具 ----
    private static byte[] wavEncode(short[] pcm, int rate) throws IOException {
        int n = pcm.length;
        ByteArrayOutputStream bos = new ByteArrayOutputStream(44 + n * 2);
        bos.write("RIFF".getBytes(StandardCharsets.US_ASCII));
        writeIntLE(bos, 36 + n * 2);
        bos.write("WAVE".getBytes(StandardCharsets.US_ASCII));
        bos.write("fmt ".getBytes(StandardCharsets.US_ASCII));
        writeIntLE(bos, 16);
        writeShortLE(bos, 1);          // PCM
        writeShortLE(bos, 1);          // mono
        writeIntLE(bos, rate);
        writeIntLE(bos, rate * 2);
        writeShortLE(bos, 2);
        writeShortLE(bos, 16);
        bos.write("data".getBytes(StandardCharsets.US_ASCII));
        writeIntLE(bos, n * 2);
        for (short s : pcm) {
            bos.write(s & 0xFF);
            bos.write((s >> 8) & 0xFF);
        }
        return bos.toByteArray();
    }

    private static void writeIntLE(ByteArrayOutputStream b, int v) {
        b.write(v & 0xFF); b.write((v >> 8) & 0xFF); b.write((v >> 16) & 0xFF); b.write((v >> 24) & 0xFF);
    }
    private static void writeShortLE(ByteArrayOutputStream b, int v) {
        b.write(v & 0xFF); b.write((v >> 8) & 0xFF);
    }

    private static String httpPost(String urlStr, byte[] body, String contentType) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setRequestMethod("POST");
        conn.setRequestProperty("Content-Type", contentType);
        conn.setConnectTimeout(8000);
        conn.setReadTimeout(15000);
        conn.setDoOutput(true);
        try {
            conn.getOutputStream().write(body);
            int code = conn.getResponseCode();
            InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            StringBuilder sb = new StringBuilder();
            if (in != null) {
                byte[] buf = new byte[4096];
                int r;
                while ((r = in.read(buf)) > 0) sb.append(new String(buf, 0, r, StandardCharsets.UTF_8));
                try { in.close(); } catch (IOException ignore) {}
            }
            return "HTTP " + code + " " + sb;
        } finally {
            conn.disconnect();
        }
    }

    /** 从 "HTTP 200 {...}" 响应里抽字符串字段（瘦 JSON 解析，零依赖）。 */
    private static String extractJsonString(String resp, String key) {
        if (resp == null) return null;
        int bodyAt = resp.indexOf('{');
        if (bodyAt < 0) return null;
        String json = resp.substring(bodyAt);
        String k = "\"" + key + "\"";
        int i = json.indexOf(k);
        if (i < 0) return null;
        int c = json.indexOf(':', i + k.length());
        if (c < 0) return null;
        int q1 = json.indexOf('"', c + 1);
        if (q1 < 0) return null;
        StringBuilder out = new StringBuilder();
        for (int p = q1 + 1; p < json.length(); p++) {
            char ch = json.charAt(p);
            if (ch == '\\') {
                p++;
                if (p >= json.length()) break;
                char esc = json.charAt(p);
                if (esc == 'n') out.append('\n');
                else if (esc == 't') out.append('\t');
                else if (esc == 'u') {
                    if (p + 4 < json.length()) {
                        out.append((char) Integer.parseInt(json.substring(p + 1, p + 5), 16));
                        p += 4;
                    }
                } else out.append(esc);
            } else if (ch == '"') {
                return out.toString();
            } else {
                out.append(ch);
            }
        }
        return out.toString();
    }

    /** 抽数字字段（gateScore 等）；非数字返回 null。 */
    private static String extractJsonNumber(String resp, String key) {
        if (resp == null) return null;
        int bodyAt = resp.indexOf('{');
        if (bodyAt < 0) return null;
        String json = resp.substring(bodyAt);
        String k = "\"" + key + "\"";
        int i = json.indexOf(k);
        if (i < 0) return null;
        int c = json.indexOf(':', i + k.length());
        if (c < 0) return null;
        int p = c + 1;
        while (p < json.length() && Character.isWhitespace(json.charAt(p))) p++;
        int start = p;
        while (p < json.length() && (json.charAt(p) == '-' || json.charAt(p) == '+'
                || json.charAt(p) == '.' || Character.isDigit(json.charAt(p)))) p++;
        return p > start ? json.substring(start, p) : null;
    }

    private static String jsonQuote(String s) {
        StringBuilder b = new StringBuilder("\"");
        for (char c : s.toCharArray()) {
            if (c == '"' || c == '\\') { b.append('\\'); b.append(c); }
            else if (c == '\n') b.append("\\n");
            else if (c == '\r') b.append("\\r");
            else if (c == '\t') b.append("\\t");
            else if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
            else b.append(c);
        }
        return b.append('"').toString();
    }

    private static String trim(String s, int max) {
        if (s == null) return null;
        return s.length() <= max ? s : s.substring(0, max);
    }
}
