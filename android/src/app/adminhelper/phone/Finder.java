package app.adminhelper.phone;

import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.SystemClock;

import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/** Finds the Mac on the local network by Bonjour, for when its address has changed. What it finds is only a hint:
 *  the certificate check in Net decides whether it really is the Mac. */
final class Finder {
    static final class Found {
        final String host;
        final int port;
        Found(String host, int port) { this.host = host; this.port = port; }
    }

    private static final String TYPE = "_adminhelper._tcp";
    private static final long PAUSE = 20_000;
    private static long last = -PAUSE;

    /** Looks for up to 4 seconds, at most every 20 seconds. */
    static synchronized Found find(Context c, String fp) {
        if (SystemClock.elapsedRealtime() - last < PAUSE) return null;
        NsdManager nsd = c.getSystemService(NsdManager.class);
        if (nsd == null) return null;
        String name = "Admin Helper " + fp.substring(0, 8).toLowerCase(java.util.Locale.ROOT);
        AtomicReference<Found> out = new AtomicReference<>();
        CountDownLatch done = new CountDownLatch(1);
        NsdManager.DiscoveryListener l = new NsdManager.DiscoveryListener() {
            @Override public void onServiceFound(NsdServiceInfo s) {
                // after a clash Bonjour appends " (2)"
                if (s.getServiceName() == null || !s.getServiceName().startsWith(name)) return;
                try {
                    nsd.resolveService(s, new NsdManager.ResolveListener() {
                        @Override public void onServiceResolved(NsdServiceInfo r) {
                            byte[] a = r.getAttributes().get("a");
                            String host = a == null ? "" : new String(a, StandardCharsets.US_ASCII);
                            if (!host.matches("[0-9.]{7,15}")) return;
                            out.set(new Found(host, r.getPort()));
                            done.countDown();
                        }
                        @Override public void onResolveFailed(NsdServiceInfo r, int error) { }
                    });
                } catch (RuntimeException e) { /* another lookup is running */ }
            }
            @Override public void onServiceLost(NsdServiceInfo s) { }
            @Override public void onDiscoveryStarted(String t) { }
            @Override public void onDiscoveryStopped(String t) { }
            @Override public void onStartDiscoveryFailed(String t, int error) { done.countDown(); }
            @Override public void onStopDiscoveryFailed(String t, int error) { }
        };
        try {
            nsd.discoverServices(TYPE, NsdManager.PROTOCOL_DNS_SD, l);
        } catch (RuntimeException e) {
            return null;
        }
        try { done.await(4, TimeUnit.SECONDS); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        try { nsd.stopServiceDiscovery(l); } catch (RuntimeException e) { /* it never started */ }
        last = SystemClock.elapsedRealtime();
        return out.get();
    }

    private Finder() { }
}
