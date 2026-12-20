package tw.dashcam.sensorbridge;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.spec.PKCS8EncodedKeySpec;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;

/**
 * 手機自己產生一張自簽憑證給 wss:// 用（不依賴 BouncyCastle 等第三方套件）。
 * 筆電上的行車記錄器網頁是 HTTPS，瀏覽器不准它連 ws://（混合內容），
 * 所以手機要提供 wss://；使用者第一次在筆電瀏覽器打開 https://手機IP:埠 按「繼續前往」信任這張憑證。
 * 憑證存在 App 私有資料夾，重開不會換，信任一次即可（手機 IP 改變時瀏覽器會要求再信任一次）。
 */
public final class SelfSignedCert {
    private SelfSignedCert() {}

    private static final long VALID_MS = 800L * 24 * 3600 * 1000;

    public static SSLContext load(File dir) throws Exception {
        File keyF = new File(dir, "tls.key"), crtF = new File(dir, "tls.crt");
        PrivateKey key = null;
        X509Certificate cert = null;
        if (keyF.exists() && crtF.exists()) {
            try {
                key = KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(Files.readAllBytes(keyF.toPath())));
                cert = (X509Certificate) CertificateFactory.getInstance("X.509")
                        .generateCertificate(new ByteArrayInputStream(Files.readAllBytes(crtF.toPath())));
                if (cert.getNotAfter().getTime() < System.currentTimeMillis() + 7L * 24 * 3600 * 1000) cert = null;
            } catch (Exception e) { cert = null; }
        }
        if (cert == null) {
            KeyPairGenerator g = KeyPairGenerator.getInstance("RSA");
            g.initialize(2048, new SecureRandom());
            KeyPair kp = g.generateKeyPair();
            byte[] der = build(kp, "Dashcam Sensor Bridge");
            key = kp.getPrivate();
            cert = (X509Certificate) CertificateFactory.getInstance("X.509").generateCertificate(new ByteArrayInputStream(der));
            dir.mkdirs();
            Files.write(keyF.toPath(), key.getEncoded());
            Files.write(crtF.toPath(), der);
        }
        KeyStore ks = KeyStore.getInstance(KeyStore.getDefaultType());
        ks.load(null, null);
        char[] pw = "x".toCharArray();
        ks.setKeyEntry("tls", key, pw, new Certificate[]{cert});
        KeyManagerFactory kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        kmf.init(ks, pw);
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(kmf.getKeyManagers(), null, null);
        return ctx;
    }

    /** 憑證 SHA-256 指紋（顯示給使用者比對用） */
    public static String fingerprint(File dir) {
        try {
            byte[] d = java.security.MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(new File(dir, "tls.crt").toPath()));
            StringBuilder b = new StringBuilder();
            for (int i = 0; i < 6; i++) b.append(String.format(Locale.ROOT, "%02X", d[i])).append(i < 5 ? ":" : "");
            return b.toString();
        } catch (Exception e) { return "?"; }
    }

    // ---------- 最小的 DER 編碼 ----------
    private static byte[] tlv(int tag, byte[]... parts) {
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        for (byte[] p : parts) body.write(p, 0, p.length);
        byte[] v = body.toByteArray();
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        o.write(tag);
        int n = v.length;
        if (n < 128) o.write(n);
        else if (n < 256) { o.write(0x81); o.write(n); }
        else if (n < 65536) { o.write(0x82); o.write(n >> 8); o.write(n & 0xff); }
        else { o.write(0x83); o.write(n >> 16); o.write((n >> 8) & 0xff); o.write(n & 0xff); }
        o.write(v, 0, v.length);
        return o.toByteArray();
    }
    private static byte[] seq(byte[]... p) { return tlv(0x30, p); }
    private static byte[] set(byte[]... p) { return tlv(0x31, p); }
    private static byte[] integer(BigInteger v) { return tlv(0x02, v.toByteArray()); }
    private static byte[] oid(int... arcs) {
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        o.write(arcs[0] * 40 + arcs[1]);
        for (int i = 2; i < arcs.length; i++) {
            int a = arcs[i];
            byte[] tmp = new byte[5];
            int k = 0;
            do { tmp[k++] = (byte) (a & 0x7f); a >>>= 7; } while (a != 0);
            for (int j = k - 1; j >= 0; j--) o.write(tmp[j] | (j > 0 ? 0x80 : 0));
        }
        return tlv(0x06, o.toByteArray());
    }
    private static byte[] utf8(String s) { return tlv(0x0c, s.getBytes(StandardCharsets.UTF_8)); }
    private static byte[] time(Date d) {
        SimpleDateFormat f = new SimpleDateFormat("yyMMddHHmmss'Z'", Locale.ROOT);
        f.setTimeZone(TimeZone.getTimeZone("UTC"));
        return tlv(0x17, f.format(d).getBytes(StandardCharsets.US_ASCII)); // UTCTime（2049 年前有效）
    }

    static byte[] build(KeyPair kp, String cn) throws Exception {
        byte[] algo = seq(oid(1, 2, 840, 113549, 1, 1, 11), new byte[]{0x05, 0x00}); // sha256WithRSAEncryption
        byte[] name = seq(set(seq(oid(2, 5, 4, 3), utf8(cn))));
        long now = System.currentTimeMillis();
        byte[] validity = seq(time(new Date(now - 24L * 3600 * 1000)), time(new Date(now + VALID_MS)));
        BigInteger serial = new BigInteger(63, new SecureRandom()).add(BigInteger.ONE);
        // 延伸欄位：basicConstraints CA:false、keyUsage digitalSignature+keyEncipherment、extKeyUsage serverAuth
        byte[] bc = seq(oid(2, 5, 29, 19), tlv(0x04, seq()));
        byte[] ku = seq(oid(2, 5, 29, 15), new byte[]{0x01, 0x01, (byte) 0xff}, tlv(0x04, new byte[]{0x03, 0x02, 0x05, (byte) 0xa0}));
        byte[] eku = seq(oid(2, 5, 29, 37), tlv(0x04, seq(oid(1, 3, 6, 1, 5, 5, 7, 3, 1))));
        byte[] tbs = seq(
                tlv(0xa0, integer(BigInteger.valueOf(2))),
                integer(serial), algo, name, validity, name,
                kp.getPublic().getEncoded(),
                tlv(0xa3, seq(bc, ku, eku)));
        Signature s = Signature.getInstance("SHA256withRSA");
        s.initSign(kp.getPrivate());
        s.update(tbs);
        byte[] sig = s.sign();
        byte[] bits = new byte[sig.length + 1];
        System.arraycopy(sig, 0, bits, 1, sig.length);
        return seq(tbs, algo, tlv(0x03, bits));
    }
}
