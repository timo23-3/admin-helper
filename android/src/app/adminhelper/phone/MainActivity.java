package app.adminhelper.phone;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Insets;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.SystemClock;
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
import java.io.IOException;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import org.json.JSONArray;
import org.json.JSONObject;

/** One WebView showing the pages bundled in assets/. The pages never touch the network: they ask the bridge below. */
public class MainActivity extends Activity {
    private static final String ORIGIN = "https://app.local/";
    private static final int SCAN = 1, UNLOCK = 2;
    private static final long LOCK_AFTER_MS = 60_000;
    private static final String CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

    private final ExecutorService work = Executors.newFixedThreadPool(3);
    private WebView web;
    private View lock;
    private boolean unlocked, asking, scanning;
    private long leftAt;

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
        web.loadUrl(ORIGIN + "index.html");
    }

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
                return new JSONObject().put("paired", Mac.paired(c)).put("items", o.getJSONArray("items")).put("chats", o.getJSONObject("chats"));
            }
            case "pair": Mac.pair(c, a.getString("link")); return true;
            case "unpair": Mac.unpair(c); return true;
            case "scan": runOnUiThread(() -> { scanning = true; startActivityForResult(new Intent(this, ScanActivity.class), SCAN); }); return true;
            case "get": return Mac.get(c, path(a));
            case "post": return new JSONObject(Mac.call(c, "POST", path(a), a.optJSONObject("body") == null ? "{}" : a.getJSONObject("body").toString()));
            case "add": return Mac.add(c, a.optString("chat"), a.optString("local"), a.optString("title"), a.getString("text"));
            case "drop": Mac.drop(c, a.getString("id")); return true;
            case "sync": Mac.sync(c); return true;
            default: throw new Mac.Refused("unknown: " + name);
        }
    }

    private static String path(JSONObject a) throws Exception {
        String p = a.getString("path");
        if (!p.matches("/v1/chats(/\\w+(/stop|/waiting/\\w+)?)?|/v1/todos(/\\d+(/delete)?)?|/v1/notes(/\\w+(/delete)?)?")) throw new Mac.Refused("not allowed");
        return p;
    }
}
