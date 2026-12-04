package com.aiyayi.launcher;

import android.content.Context;
import android.system.Os;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.math.BigInteger;
import java.security.KeyFactory;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.Date;
import javax.security.auth.x500.X500Principal;
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter;
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder;
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder;

/**
 * The adb RSA identity, persisted in files/phone-adb/ (0600). Ported from dsh-Go
 * bg/AdbKeyStore.kt:1-92 (identity reuse so a paired adbd stays paired; rollback of
 * partially-written files; chmod 600 via android.system.Os).
 */
public class AdbKeyStore {
    private static final Object IDENTITY_LOCK = new Object();

    private final File keyFile;
    private final File certFile;
    private volatile Pair cached;

    private static final class Pair {
        final PrivateKey key;
        final Certificate cert;
        Pair(PrivateKey k, Certificate c) { key = k; cert = c; }
    }

    public AdbKeyStore(Context context) {
        File dir = new File(context.getFilesDir(), "phone-adb");
        if (!dir.exists()) dir.mkdirs();
        keyFile = new File(dir, "adbkey.pk8");
        certFile = new File(dir, "adbkey.crt");
    }

    public PrivateKey privateKey() { return load().key; }

    public Certificate certificate() { return load().cert; }

    public boolean exists() {
        return keyFile.isFile() && certFile.isFile();
    }

    private Pair load() {
        Pair p = cached;
        if (p != null) return p;
        synchronized (IDENTITY_LOCK) {
            p = cached;
            if (p != null) return p;
            p = (keyFile.isFile() && certFile.isFile()) ? read() : generate();
            cached = p;
            return p;
        }
    }

    private Pair read() throws RuntimeException {
        try {
            PrivateKey key = KeyFactory.getInstance("RSA")
                    .generatePrivate(new PKCS8EncodedKeySpec(readAll(keyFile)));
            Certificate cert;
            FileInputStream in = new FileInputStream(certFile);
            try {
                cert = CertificateFactory.getInstance("X.509").generateCertificate(in);
            } finally {
                in.close();
            }
            return new Pair(key, cert);
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    private Pair generate() throws RuntimeException {
        try {
            KeyPairGenerator generator = KeyPairGenerator.getInstance("RSA");
            generator.initialize(2048);
            java.security.KeyPair kp = generator.generateKeyPair();
            long now = System.currentTimeMillis();
            X500Principal subject = new X500Principal("CN=aiyayi-panel");
            JcaX509v3CertificateBuilder builder = new JcaX509v3CertificateBuilder(
                    subject,
                    BigInteger.valueOf(now),
                    new Date(now - 60_000L),
                    new Date(now + 30L * 365 * 24 * 3600 * 1000L),
                    subject,
                    kp.getPublic());
            org.bouncycastle.operator.ContentSigner signer =
                    new JcaContentSignerBuilder("SHA256withRSA").build(kp.getPrivate());
            Certificate cert = new JcaX509CertificateConverter().getCertificate(builder.build(signer));
            byte[] keyBytes = kp.getPrivate().getEncoded();
            byte[] certBytes = cert.getEncoded();
            boolean createdKey = false;
            boolean createdCert = false;
            try {
                createdKey = keyFile.createNewFile();
                writeAll(keyFile, keyBytes);
                createdCert = certFile.createNewFile();
                writeAll(certFile, certBytes);
            } catch (Exception e) {
                // A failed write can leave two regular files, which load() would
                // thereafter treat as a complete identity. Roll back only names
                // created by this attempt. (dsh-Go AdbKeyStore.kt:66-74)
                if (createdKey && keyFile.length() == 0) keyFile.delete();
                if (createdCert && certFile.length() == 0) certFile.delete();
                throw e;
            }
            try {
                Os.chmod(keyFile.getPath(), 0600);
                Os.chmod(certFile.getPath(), 0600);
            } catch (Exception ignore) { /* best effort */ }
            return new Pair(kp.getPrivate(), cert);
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    private static byte[] readAll(File f) throws Exception {
        FileInputStream in = new FileInputStream(f);
        try {
            java.io.ByteArrayOutputStream b = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int r;
            while ((r = in.read(buf)) > 0) b.write(buf, 0, r);
            return b.toByteArray();
        } finally {
            in.close();
        }
    }

    private static void writeAll(File f, byte[] data) throws Exception {
        FileOutputStream out = new FileOutputStream(f);
        try {
            out.write(data);
            out.flush();
        } finally {
            out.close();
        }
    }
}
