package app.adminhelper.phone;

import android.Manifest;
import android.app.Activity;
import android.app.KeyguardManager;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Insets;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.speech.RecognizerIntent;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import org.json.JSONArray;
import org.json.JSONObject;

/** One WebView showing the pages bundled in assets/. The pages never touch the network: they ask the bridge below. */
public class MainActivity extends Activity {
    private static final String ORIGIN = "https://app.local/";
    private static final int SCAN = 1, UNLOCK = 2, PICK = 3, PHOTO = 4, SPEAK = 5;
    private static final String LINK = "adminhelper://open\\?(chat=\\w{1,40}|note=(scratch|[0-9a-f]{16}))";
    private static final long MAX_FILE = 100L * 1024 * 1024;  // the Mac takes no more
    private static final long LOCK_AFTER_MS = 60_000;
    private static final String CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

    private final ExecutorService work = Executors.newFixedThreadPool(3);
    private WebView web;
    private View lock;
    private boolean unlocked, asking, scanning;
    private long leftAt;
    private Uri photo;  // where the camera app writes
    private String link;  // scanned with the phone's own camera app; the page fetches it with "state"
    private final Map<String, Picked> picked = new ConcurrentHashMap<>();

    /** A file chosen for a message: a copy in the cache, until it is sent or removed. */
    private static final class Picked {
        final String name; final File file;
        Picked(String name, File file) { this.name = name; this.file = file; }
    }

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false);  // no chat text in the app switcher
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(getColor(R.color.bg));
        web = new WebView(this);
        web.setBackgroundColor(Color.TRANSPARENT);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setDomStorageEnabled(true);
        s.setTextZoom(Math.round(100 * getResources().getConfiguration().fontScale));
        web.setWebViewClient(new Pages());
        web.addJavascriptInterface(new Bridge(), "Phone");
        root.addView(web);
        lock = lockView();
        root.addView(lock);
        root.setOnApplyWindowInsetsListener((v, in) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                Insets i = in.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(i.left, i.top, i.right, i.bottom);
                return WindowInsets.CONSUMED;
            }
            v.setPadding(in.getSystemWindowInsetLeft(), in.getSystemWindowInsetTop(), in.getSystemWindowInsetRight(), in.getSystemWindowInsetBottom());
            return in.consumeSystemWindowInsets();
        });
        setContentView(root);
        for (String dir : new String[] { "picked", "photos" }) {  // leftovers of an earlier run
            File[] old = new File(getCacheDir(), dir).listFiles();
            if (old != null) for (File f : old) f.delete();
        }
        if (b == null) open(getIntent());
        web.loadUrl(ORIGIN + "index.html");
    }

    /** A code shown by the Mac for one chat or note. Any app can send such a link, so it only ever opens a screen. */
    private void open(Intent i) {
        if (i == null || i.getData() == null || (i.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        String s = i.getData().toString();
        synchronized (this) { if (s.matches(LINK)) link = s; }
    }

    private synchronized String takeLink() { String s = link; link = null; return s; }

    @Override protected void onNewIntent(Intent i) { super.onNewIntent(i); open(i); if (unlocked) event("resume"); }

    // ---- lock: fingerprint, face or the phone's own PIN

    private View lockView() {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        l.setGravity(Gravity.CENTER);
        l.setBackgroundColor(getColor(R.color.bg));
        l.setClickable(true);
        TextView t = new TextView(this);
        t.setText("Admin Helper is locked");
        t.setTextSize(18);
        t.setTextColor(getColor(R.color.text));
        t.setGravity(Gravity.CENTER);
        t.setPadding(0, 0, 0, 40);
        Button b = new Button(this);
        b.setText("Unlock");
        b.setOnClickListener(v -> askUnlock());
        l.addView(t);
        l.addView(b, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        return l;
    }

    private void setUnlocked(boolean on) {
        unlocked = on;
        asking = false;
        lock.setVisibility(on ? View.GONE : View.VISIBLE);
        web.setVisibility(on ? View.VISIBLE : View.INVISIBLE);
        if (on) event("resume");
    }

    @SuppressWarnings("deprecation")
    private void askUnlock() {
        if (asking) return;
        KeyguardManager km = getSystemService(KeyguardManager.class);
        if (!km.isDeviceSecure()) { setUnlocked(true); return; }  // the phone itself has no lock
        asking = true;
        if (Build.VERSION.SDK_INT < 30) {
            startActivityForResult(km.createConfirmDeviceCredentialIntent("Admin Helper", "Unlock to see your chats"), UNLOCK);
            return;
        }
        new BiometricPrompt.Builder(this).setTitle("Admin Helper").setSubtitle("Unlock to see your chats")
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_WEAK | BiometricManager.Authenticators.DEVICE_CREDENTIAL).build()
                .authenticate(new CancellationSignal(), getMainExecutor(), new BiometricPrompt.AuthenticationCallback() {
                    @Override public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult r) { setUnlocked(true); }
                    @Override public void onAuthenticationError(int code, CharSequence m) { asking = false; }
                });
    }

    @Override protected void onStart() {
        super.onStart();
        boolean fresh = unlocked && (scanning || SystemClock.elapsedRealtime() - leftAt < LOCK_AFTER_MS);
        scanning = false;
        if (fresh) { event("resume"); return; }
        if (asking) return;  // coming back from the PIN screen
        unlocked = false;
        lock.setVisibility(View.VISIBLE);
        web.setVisibility(View.INVISIBLE);
        lock.post(this::askUnlock);
    }

    @Override protected void onStop() {
        super.onStop();
        leftAt = SystemClock.elapsedRealtime();
        event("pause");
    }

    @Override protected void onDestroy() {
        work.shutdown();
        web.destroy();
        super.onDestroy();
    }

    @Override protected void onActivityResult(int req, int res, Intent d) {
        if (req == UNLOCK) { if (res == RESULT_OK) setUnlocked(true); else asking = false; }
        if (req == SCAN && res == RESULT_OK && d != null) js("ahScanned(" + JSONObject.quote(d.getStringExtra("link")) + ")");
        if (req == SPEAK && res == RESULT_OK && d != null) {
            List<String> l = d.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
            if (l != null && !l.isEmpty()) js("ahHeard(" + JSONObject.quote(l.get(0)) + ")");
        }
        if (req == PICK && res == RESULT_OK && d != null) {
            List<Uri> l = new ArrayList<>();
            if (d.getClipData() != null) for (int i = 0; i < d.getClipData().getItemCount(); i++) l.add(d.getClipData().getItemAt(i).getUri());
            else if (d.getData() != null) l.add(d.getData());
            work.execute(() -> take(l));
        }
        if (req == PHOTO && photo != null) {
            File f = Photo.file(this, photo.getLastPathSegment());
            if (res == RESULT_OK && f.length() > 0) add(f.getName(), f); else f.delete();
            photo = null;
        }
    }

    // ---- files for a message

    /** Copy the chosen files, so they can still be sent after Android takes back the permission to read them. */
    private void take(List<Uri> uris) {
        for (Uri u : uris) {
            String name = "file";
            try (Cursor q = getContentResolver().query(u, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
                if (q != null && q.moveToFirst() && q.getString(0) != null) name = q.getString(0);
            } catch (RuntimeException e) { /* keep "file" */ }
            File f = new File(new File(getCacheDir(), "picked"), UUID.randomUUID().toString());
            f.getParentFile().mkdirs();
            try (InputStream in = getContentResolver().openInputStream(u); FileOutputStream out = new FileOutputStream(f)) {
                if (in == null) throw new IOException("no data");
                byte[] buf = new byte[65536];
                long size = 0;
                for (int n; (n = in.read(buf)) > 0; ) {
                    if ((size += n) > MAX_FILE) throw new IOException("Files can have up to 100 MB");
                    out.write(buf, 0, n);
                }
            } catch (IOException | RuntimeException e) {
                f.delete();
                js("ahPickFailed(" + JSONObject.quote(name + ": " + (String.valueOf(e.getMessage()).startsWith("Files") ? e.getMessage() : "can't be read")) + ")");
                continue;
            }
            add(name, f);
        }
    }

    private void add(String name, File f) {
        String key = UUID.randomUUID().toString();
        picked.put(key, new Picked(name, f));
        js("ahPicked(" + JSONObject.quote(key) + "," + JSONObject.quote(name) + "," + f.length() + ")");
    }

    private void unpick(String key) {
        Picked p = picked.remove(key);
        if (p != null) p.file.delete();
    }

    /** Dictation with the phone's own speech input; lang is a tag like "de-DE", or empty for the phone's language. */
    private void speak(String lang) {
        Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        if (!lang.isEmpty()) i.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang);
        try { startActivityForResult(i, SPEAK); } catch (android.content.ActivityNotFoundException e) {
            js("ahPickFailed(" + JSONObject.quote("This phone has no speech input. Use the microphone on your keyboard instead.") + ")");
        }
    }

    private void pick(boolean camera) {
        try {
            if (!camera) {
                startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
                        .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true), PICK);
                return;
            }
            // the app declares the camera (for the QR code), so Android wants it granted for this too
            if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[] { Manifest.permission.CAMERA }, PHOTO);
                return;
            }
            photo = Photo.fresh(this);
            Intent i = new Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, photo)
                    .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            i.setClipData(ClipData.newRawUri(null, photo));
            startActivityForResult(i, PHOTO);
        } catch (android.content.ActivityNotFoundException e) {
            js("ahPickFailed(" + JSONObject.quote(camera ? "No camera app found" : "No app to choose files found") + ")");
        }
    }

    @Override public void onRequestPermissionsResult(int req, String[] p, int[] r) {
        if (req != PHOTO) return;
        if (r.length > 0 && r[0] == PackageManager.PERMISSION_GRANTED) pick(true);
        else js("ahPickFailed(" + JSONObject.quote("The camera is not allowed for this app. You can allow it in Android's settings.") + ")");
    }

    @SuppressWarnings("deprecation")
    @Override public void onBackPressed() {
        if (!unlocked) { moveTaskToBack(true); return; }
        web.evaluateJavascript("window.ahBack ? ahBack() : false", r -> { if (!"true".equals(r)) moveTaskToBack(true); });
    }

    // ---- pages

    private void js(String code) { runOnUiThread(() -> { if (!isDestroyed()) web.evaluateJavascript(code, null); }); }

    private void event(String name) { js("window.ahEvent && ahEvent('" + name + "')"); }

    private final class Pages extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
            Uri u = r.getUrl();
            String s = u.getScheme();
            if (r.hasGesture() && ("https".equals(s) || "http".equals(s) || "mailto".equals(s)) && !"app.local".equals(u.getHost())) {
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (android.content.ActivityNotFoundException e) { /* no app for it */ }
            }
            return true;
        }

        @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
            String u = r.getUrl().toString(), f = u.startsWith(ORIGIN) ? u.substring(ORIGIN.length()) : "";
            if (f.matches("[a-z]+\\.(html|js|css)")) {
                String type = f.endsWith("html") ? "text/html" : f.endsWith("js") ? "text/javascript" : "text/css";
                try {
                    return new WebResourceResponse(type, "utf-8", 200, "OK", Collections.singletonMap("Content-Security-Policy", CSP), getAssets().open(f));
                } catch (IOException e) { /* 404 below */ }
            }
            return new WebResourceResponse("text/plain", "utf-8", 404, "Not found", Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
        }
    }

    /** Called from the page: Phone.call(number, name, JSON arguments); the answer comes back through ahReply(number, …). */
    private final class Bridge {
        @JavascriptInterface public void call(int n, String name, String args) {
            work.execute(() -> {
                JSONObject out = new JSONObject();
                try {
                    try {
                        out.put("ok", run(name, new JSONObject(args)));
                    } catch (Mac.Gone e) {
                        out.put("error", e.getMessage()).put("gone", true);
                    } catch (Mac.Refused e) {
                        out.put("error", e.getMessage());
                    } catch (IOException e) {
                        out.put("error", "Your Mac can't be reached.").put("offline", true).put("why", String.valueOf(e.getMessage()));
                    } catch (Exception e) {
                        out.put("error", String.valueOf(e.getMessage()));
                    }
                } catch (org.json.JSONException e) { return; }
                js("ahReply(" + n + "," + JSONObject.quote(out.toString()) + ")");
            });
        }
    }

    private Object run(String name, JSONObject a) throws Exception {
        android.content.Context c = getApplicationContext();
        switch (name) {
            case "state": {
                JSONObject o = Mac.outbox(c);
                return new JSONObject().put("paired", Mac.paired(c)).put("items", o.getJSONArray("items")).put("chats", o.getJSONObject("chats")).put("link", takeLink());
            }
            case "pair": Mac.pair(c, a.getString("link")); return true;
            case "unpair": Mac.unpair(c); return true;
            case "scan": runOnUiThread(() -> { scanning = true; startActivityForResult(new Intent(this, ScanActivity.class).putExtra("paired", Mac.paired(c)), SCAN); }); return true;
            case "get": return Mac.get(c, path(a));
            case "post": return new JSONObject(Mac.call(c, "POST", path(a), a.optJSONObject("body") == null ? "{}" : a.getJSONObject("body").toString()));
            case "add": return Mac.add(c, a.optString("chat"), a.optString("local"), a.optString("title"), a.getString("text"), a.optJSONArray("files"));
            case "pick": { boolean cam = a.optBoolean("camera"); runOnUiThread(() -> pick(cam)); return true; }
            case "speak": { String l = a.optString("lang"); runOnUiThread(() -> speak(l)); return true; }
            case "unpick": unpick(a.getString("key")); return true;
            case "upload": {
                Picked p = picked.get(a.getString("key"));
                if (p == null) throw new Mac.Refused("This file is gone. Attach it again.");
                return Mac.upload(c, a.getString("kind"), a.getString("id"), p.name, p.file);
            }
            case "copy": {
                String t = a.getString("text");
                runOnUiThread(() -> getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("Admin Helper", t)));
                return true;
            }
            case "drop": Mac.drop(c, a.getString("id")); return true;
            case "sync": Mac.sync(c); return true;
            default: throw new Mac.Refused("unknown: " + name);
        }
    }

    private static String path(JSONObject a) throws Exception {
        String p = a.getString("path");
        if (!p.matches("/v1/chats(/\\w+(/stop|/delete|/schedule|/waiting/\\w+)?)?|/v1/settings|/v1/usage/refresh|/v1/tracker/check|/v1/todos(/\\d+(/delete)?)?|/v1/notes(/\\w+(/delete|/files/\\w+/delete)?)?")) throw new Mac.Refused("not allowed");
        return p;
    }
}
