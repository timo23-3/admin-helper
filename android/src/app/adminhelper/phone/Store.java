package app.adminhelper.phone;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

import org.json.JSONObject;

/** Small JSON files in the app's private folder, encrypted with a key that never leaves the phone's Keystore. */
final class Store {
    static final String PAIRING = "pairing", OUTBOX = "outbox", CACHE = "cache";
    private static final String KEY = "adminhelper";
    static final Object LOCK = new Object();

    private static SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        SecretKey k = (SecretKey) ks.getKey(KEY, null);
        if (k != null) return k;
        KeyGenerator g = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        g.init(new KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build());
        return g.generateKey();
    }

    private static File file(Context c, String name) { return new File(c.getFilesDir(), name + ".bin"); }

    /** The stored object, or an empty one if there is none. Throws if it exists but can't be read. */
    static JSONObject load(Context c, String name) throws Exception {
        synchronized (LOCK) {
            File f = file(c, name);
            if (!f.exists()) return new JSONObject();
            byte[] b = Files.readAllBytes(f.toPath());
            Cipher x = Cipher.getInstance("AES/GCM/NoPadding");
            x.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, b, 0, 12));
            return new JSONObject(new String(x.doFinal(b, 12, b.length - 12), StandardCharsets.UTF_8));
        }
    }

    static void save(Context c, String name, JSONObject o) throws Exception {
        synchronized (LOCK) {
            Cipher x = Cipher.getInstance("AES/GCM/NoPadding");
            x.init(Cipher.ENCRYPT_MODE, key());
            byte[] iv = x.getIV(), b = x.doFinal(o.toString().getBytes(StandardCharsets.UTF_8));
            File tmp = new File(c.getFilesDir(), name + ".tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(iv);
                out.write(b);
                out.getFD().sync();
            }
            if (!tmp.renameTo(file(c, name))) throw new java.io.IOException("could not save " + name);
        }
    }

    static void delete(Context c, String name) {
        synchronized (LOCK) { file(c, name).delete(); }
    }

    private Store() { }
}
