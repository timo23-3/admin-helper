package app.adminhelper.phone;

import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.net.Uri;
import android.os.Build;

import java.io.File;
import java.io.IOException;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

import org.json.JSONArray;
import org.json.JSONObject;

/** Everything the phone knows and does: the pairing, the messages still on the phone (outbox), the last known chats. */
final class Mac {
    static final class Gone extends IOException { Gone() { super("This phone is not connected to the Mac any more. Connect it again."); } }
    static final class Refused extends IOException { Refused(String s) { super(s); } }

    private static final int JOB_REGULAR = 2;
    private static final int CACHED_CHATS = 40;
    private static final Object SYNC = new Object();

    static boolean paired(Context c) {
        try { return Store.load(c, Store.PAIRING).has("token"); } catch (Exception e) { return false; }
    }

    static void pair(Context c, String link) throws Exception {
        Uri u = Uri.parse(link.trim());
        if (!"adminhelper".equals(u.getScheme()) || !"pair".equals(u.getHost())) throw new Refused("That is not an Admin Helper code.");
        String host = u.getQueryParameter("h"), fp = u.getQueryParameter("f"), code = u.getQueryParameter("c"), port = u.getQueryParameter("p");
        if (host == null || !host.matches("[0-9.]{7,15}") || fp == null || !fp.matches("[0-9a-fA-F]{64}") || code == null || port == null || !port.matches("[0-9]{2,5}"))
            throw new Refused("This code is incomplete. Show a new one on the Mac.");
        Net.Reply r = Net.call(host, Integer.parseInt(port), fp, null, "POST", "/v1/pair",
                new JSONObject().put("code", code).put("name", (Build.MANUFACTURER + " " + Build.MODEL).trim()).toString());
        if (r.code != 200) throw new Refused(error(r));
        Store.save(c, Store.PAIRING, new JSONObject().put("host", host).put("port", Integer.parseInt(port)).put("fp", fp)
                .put("token", new JSONObject(r.body).getString("token")));
        sync(c);
    }

    private static String error(Net.Reply r) {
        try { return new JSONObject(r.body).getString("error"); } catch (Exception e) { return "The Mac answered with error " + r.code; }
    }

    /** One authorised request. 401 means this phone was disconnected on the Mac. */
    static String call(Context c, String method, String path, String body) throws Exception { return call(c, method, path, body, null); }

    /** Send one picked file to a chat (its upload folder) or a note on the Mac (kind: chats, notes). Returns the Mac's answer. */
    static JSONObject upload(Context c, String kind, String id, String name, File file) throws Exception {
        if (!kind.matches("chats|notes") || !id.matches("\\w+")) throw new Refused("not allowed");
        return new JSONObject(call(c, "POST", "/v1/" + kind + "/" + id + "/upload?name=" + Uri.encode(name), null, file));
    }

    private static String call(Context c, String method, String path, String body, File file) throws Exception {
        JSONObject p = Store.load(c, Store.PAIRING);
        if (!p.has("token")) throw new Gone();
        String host = p.getString("host"), fp = p.getString("fp"), token = p.getString("token");
        int port = p.getInt("port");
        Net.Reply r;
        try {
            r = Net.call(host, port, fp, token, method, path, body, file);
        } catch (IOException e) {  // off, elsewhere, or it has a new address. Asking twice is safe: every message has an id
            Finder.Found f = Finder.find(c, fp);
            if (f == null || (f.host.equals(host) && f.port == port)) throw e;
            r = Net.call(f.host, f.port, fp, token, method, path, body, file);  // only the pinned Mac gets past the handshake
            synchronized (Store.LOCK) {
                JSONObject now = Store.load(c, Store.PAIRING);
                if (token.equals(now.optString("token"))) Store.save(c, Store.PAIRING, now.put("host", f.host).put("port", f.port));
            }
        }
        if (r.code == 401) { Store.delete(c, Store.PAIRING); throw new Gone(); }
        if (r.code != 200) throw new Refused(error(r));
        return r.body;
    }

    static void unpair(Context c) {
        try { call(c, "POST", "/v1/unpair", "{}"); } catch (Exception e) { /* the Mac can also remove it in Settings */ }
        Store.delete(c, Store.PAIRING);
        Store.delete(c, Store.CACHE);
    }

    // ---- chats (last known state is kept for when the Mac is off)

    static JSONObject get(Context c, String path) throws Exception {
        JSONObject out = new JSONObject();
        try {
            JSONObject d = new JSONObject(call(c, "GET", path, null));
            long now = System.currentTimeMillis();
            synchronized (Store.LOCK) {
                JSONObject cache = cache(c);
                cache.put(path, new JSONObject().put("at", now).put("data", d));
                trim(cache);
                Store.save(c, Store.CACHE, cache);
            }
            return out.put("data", d).put("at", now).put("online", true);
        } catch (Gone | Refused e) {
            throw e;
        } catch (IOException e) {
            JSONObject x = cache(c).optJSONObject(path);
            out.put("online", false).put("why", String.valueOf(e.getMessage()));
            return x == null ? out : out.put("data", x.get("data")).put("at", x.getLong("at"));
        }
    }

    private static JSONObject cache(Context c) {
        try { return Store.load(c, Store.CACHE); } catch (Exception e) { return new JSONObject(); }
    }

    private static void trim(JSONObject cache) throws Exception {
        while (cache.length() > CACHED_CHATS + 5) {
            String old = null;
            long at = Long.MAX_VALUE;
            for (java.util.Iterator<String> i = cache.keys(); i.hasNext(); ) {
                String k = i.next();
                long t = cache.getJSONObject(k).optLong("at");
                if (!k.equals("/v1/chats") && !k.equals("/v1/todos") && !k.equals("/v1/notes") && !k.equals("/v1/notes/scratch") && !k.equals("/v1/settings") && t < at) { at = t; old = k; }
            }
            if (old == null) return;
            cache.remove(old);
        }
    }

    // ---- outbox: {items: [{id, chat | local, text, at, title?, files?, error?}], chats: {local: chat id on the Mac}}

    static JSONObject outbox(Context c) throws Exception {
        JSONObject o = Store.load(c, Store.OUTBOX);
        if (!o.has("items")) o.put("items", new JSONArray());
        if (!o.has("chats")) o.put("chats", new JSONObject());
        return o;
    }

    static String add(Context c, String chat, String local, String title, String text, JSONArray files) throws Exception {
        String id = UUID.randomUUID().toString();
        synchronized (Store.LOCK) {
            JSONObject o = outbox(c), it = new JSONObject().put("id", id).put("text", text).put("title", title).put("at", System.currentTimeMillis());
            if (files != null && files.length() > 0) it.put("files", files);  // names on the Mac, they are uploaded already
            if (chat != null && !chat.isEmpty()) it.put("chat", chat); else it.put("local", local);
            o.getJSONArray("items").put(it);
            Store.save(c, Store.OUTBOX, o);
        }
        schedule(c);
        return id;
    }

    static void drop(Context c, String id) throws Exception {
        synchronized (SYNC) {  // not while it is being handed over
            synchronized (Store.LOCK) {
                JSONObject o = outbox(c);
                o.put("items", without(o.getJSONArray("items"), id));
                Store.save(c, Store.OUTBOX, o);
            }
        }
        schedule(c);
    }

    private static JSONArray without(JSONArray a, String id) throws Exception {
        JSONArray b = new JSONArray();
        for (int i = 0; i < a.length(); i++) if (!a.getJSONObject(i).getString("id").equals(id)) b.put(a.get(i));
        return b;
    }

    /** Hand the waiting messages to the Mac. Each keeps its id, so a lost answer can't send one twice. */
    static void sync(Context c) throws Exception {
        synchronized (SYNC) {
            JSONArray items = outbox(c).getJSONArray("items"), send = new JSONArray();
            for (int i = 0; i < items.length() && send.length() < 50; i++) {
                JSONObject it = items.getJSONObject(i);
                if (it.has("error")) continue;
                JSONObject x = new JSONObject().put("id", it.getString("id")).put("text", it.getString("text"));
                if (it.has("files")) x.put("files", it.getJSONArray("files"));
                send.put(it.has("chat") ? x.put("chat", it.getString("chat")) : x.put("local", it.getString("local")));
            }
            if (send.length() > 0) {
                JSONArray res = new JSONObject(call(c, "POST", "/v1/outbox", new JSONObject().put("items", send).toString())).getJSONArray("results");
                Map<String, JSONObject> by = new HashMap<>();
                for (int i = 0; i < res.length(); i++) by.put(res.getJSONObject(i).optString("id"), res.getJSONObject(i));
                synchronized (Store.LOCK) {
                    JSONObject o = outbox(c);
                    JSONArray now = o.getJSONArray("items"), keep = new JSONArray();
                    for (int i = 0; i < now.length(); i++) {
                        JSONObject it = now.getJSONObject(i), r = by.get(it.getString("id"));
                        if (r != null && r.has("chat")) {
                            if (it.has("local")) o.getJSONObject("chats").put(it.getString("local"), r.getString("chat"));
                        } else {
                            if (r != null) it.put("error", r.optString("error", "not accepted"));
                            keep.put(it);
                        }
                    }
                    Store.save(c, Store.OUTBOX, o.put("items", keep));
                }
            }
        }
        schedule(c);
    }

    static boolean waiting(Context c) {
        try {
            JSONArray a = outbox(c).getJSONArray("items");
            for (int i = 0; i < a.length(); i++) if (!a.getJSONObject(i).has("error")) return true;
        } catch (Exception e) { /* unreadable: nothing to send */ }
        return false;
    }

    /** While something waits on the phone, Android tries in the background about every 15 minutes, on Wi-Fi only. */
    static void schedule(Context c) {
        JobScheduler js = c.getSystemService(JobScheduler.class);
        if (!paired(c) || !waiting(c)) { js.cancel(JOB_REGULAR); return; }
        ComponentName me = new ComponentName(c, SyncJob.class);
        if (js.getPendingJob(JOB_REGULAR) == null)
            js.schedule(new JobInfo.Builder(JOB_REGULAR, me).setRequiredNetworkType(JobInfo.NETWORK_TYPE_UNMETERED).setPeriodic(15 * 60 * 1000L).setPersisted(true).build());
    }

    private Mac() { }
}
