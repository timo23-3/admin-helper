package app.adminhelper.phone;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/** HTTPS to the Mac. It trusts exactly one certificate: the one whose fingerprint was in the QR code. */
final class Net {
    static final class Reply {
        final int code;
        final String body;
        Reply(int code, String body) { this.code = code; this.body = body; }
    }

    /** Accepts the pinned certificate and nothing else, so the host name does not need to match anything. */
    static final class Pin implements X509TrustManager {
        private final String want;
        Pin(String fingerprint) { want = fingerprint == null ? "" : fingerprint.toLowerCase(java.util.Locale.ROOT); }

        @Override public void checkServerTrusted(X509Certificate[] chain, String auth) throws CertificateException {
            try {
                StringBuilder s = new StringBuilder();
                for (byte b : MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded())) s.append(String.format("%02x", b));
                if (want.length() == 64 && MessageDigest.isEqual(s.toString().getBytes(StandardCharsets.US_ASCII), want.getBytes(StandardCharsets.US_ASCII))) return;
            } catch (CertificateException e) {
                throw e;
            } catch (Exception e) {
                throw new CertificateException(e);
            }
            throw new CertificateException("This is not the Mac the phone was connected to");
        }
        @Override public void checkClientTrusted(X509Certificate[] chain, String auth) throws CertificateException { throw new CertificateException(); }
        @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
    }

    static Reply call(String host, int port, String fingerprint, String token, String method, String path, String body) throws IOException {
        return call(host, port, fingerprint, token, method, path, body, null);
    }

    /** body is JSON; file (a POST) is sent as it is. At most one of them is set. */
    static Reply call(String host, int port, String fingerprint, String token, String method, String path, String body, File file) throws IOException {
        HttpsURLConnection c = (HttpsURLConnection) new URL("https", host, port, path).openConnection(java.net.Proxy.NO_PROXY);
        try {
            SSLContext tls = SSLContext.getInstance("TLS");
            tls.init(null, new TrustManager[] { new Pin(fingerprint) }, new SecureRandom());
            c.setSSLSocketFactory(tls.getSocketFactory());
        } catch (java.security.GeneralSecurityException e) {
            throw new IOException(e);
        }
        c.setHostnameVerifier((h, s) -> true);  // the pin above already proves who answers
        c.setInstanceFollowRedirects(false);
        c.setUseCaches(false);
        c.setConnectTimeout(3000);
        c.setReadTimeout(file == null ? 20000 : 60000);
        try {
            c.setRequestMethod(method);
            if (token != null) c.setRequestProperty("Authorization", "Bearer " + token);
            if (body != null) {
                byte[] b = body.getBytes(StandardCharsets.UTF_8);
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json");
                c.setFixedLengthStreamingMode(b.length);
                c.getOutputStream().write(b);
            } else if (file != null) {
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/octet-stream");
                c.setFixedLengthStreamingMode(file.length());
                try (InputStream in = new FileInputStream(file)) {
                    OutputStream out = c.getOutputStream();
                    byte[] buf = new byte[65536];
                    for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
                }
            }
            int code = c.getResponseCode();
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            if (in != null) {
                byte[] buf = new byte[16384];
                for (int n; (n = in.read(buf)) > 0; ) {
                    out.write(buf, 0, n);
                    if (out.size() > 32 * 1024 * 1024) throw new IOException("answer too large");
                }
            }
            return new Reply(code, new String(out.toByteArray(), StandardCharsets.UTF_8));
        } finally {
            c.disconnect();
        }
    }

    private Net() { }
}
