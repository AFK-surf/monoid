package dev.mbui;

import android.app.Activity;
import android.app.Application;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ProviderInfo;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Bundle;
import dev.invar.Host;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * Going on in monoid with the account still.fail has, on Android: the host's half of sfbase's handover.pion (its head
 * comment says each call and event), asked through stillfail_handover_android.c. Both apps carry it whole; which half
 * runs is which app it is.
 *
 * <p>still.fail keeps what the app gave ({@code handover.give}) for monoid to read ({@link HandoverProvider}), and is
 * asked by {@link HandoverActivity}, which monoid starts for a result. monoid looks ({@code handover.take}), asks through
 * {@link HandoverAsk} and says it is in ({@code handover.done}). Each side looks at whose app the other is
 * ({@link HandoverPeers}) before a word crosses, and the core decides all the rest.
 *
 * <p>What is to be said to the app waits till it runs ({@code handover.ready}) and is in front: the system asks the
 * person only over an activity in front.
 */
final class Handover {
    private Handover() {}

    /** What is said on the {@code handover} channel, JSON in UTF-8. */
    static native void said(byte[] json);

    static final String INTENT = "intent";
    static final String DONE = "done";
    static final String GIVE = "give";
    static final String REQUEST = "request";
    static final String ANSWER = "answer";
    static final String ERROR = "error";

    /** A request or an answer, longer than any is: refused before it is read. */
    static final int MOST = 65536;

    private static final ExecutorService away = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "handover");
        t.setDaemon(true);
        return t;
    });

    private static final ArrayDeque<String> waiting = new ArrayDeque<>();
    private static boolean ready;
    private static boolean watching;
    private static String doneSaid = "";
    /** still.fail's: the requests asked of the app this run, the activities waiting for their answers, by key. */
    private static final HashSet<String> asked = new HashSet<>();
    private static final HashMap<String, HandoverActivity> open = new HashMap<>();
    /** ... and an answer whose activity the system took down: given as it is made again. */
    private static final HashMap<String, Intent> answered = new HashMap<>();

    // ── the app's calls ──

    /** {@code handover.can}: whether this build has the other product beside it. */
    static boolean can() {
        return !HandoverPeers.beside(StillfailApp.app.getPackageName()).isEmpty();
    }

    static void tell(byte[] name, byte[] utf8) {
        String arg = new String(utf8, StandardCharsets.UTF_8);
        switch (new String(name, StandardCharsets.UTF_8)) {
            case "handover.ready":
                synchronized (Handover.class) {
                    ready = true;
                }
                watch();
                Host.mainHandler().post(Handover::flush);
                break;
            case "handover.give":
                give(arg);
                break;
            case "handover.answer":
                Host.mainHandler().post(() -> answer(arg));
                break;
            case "handover.take":
                away.execute(Handover::take);
                break;
            case "handover.ask":
                Host.mainHandler().post(() -> ask(arg));
                break;
            case "handover.done":
                away.execute(() -> done(arg));
                break;
            default:
        }
    }

    // ── what is said to the app ──

    private static void say(String event, String... fields) {
        try {
            JSONObject o = new JSONObject().put("event", event);
            for (int i = 0; i + 1 < fields.length; i += 2) o.put(fields[i], fields[i + 1]);
            synchronized (Handover.class) {
                waiting.add(o.toString());
            }
        } catch (org.json.JSONException ignored) {
            return;
        }
        watch();
        Host.mainHandler().post(Handover::flush);
    }

    /** On the main thread: what waited handed on, in turn, once the app runs and is in front. */
    private static void flush() {
        while (true) {
            String next;
            synchronized (Handover.class) {
                if (!ready || Host.activity() == null || !Host.isResumed()) return;
                next = waiting.poll();
            }
            if (next == null) break;
            said(next.getBytes(StandardCharsets.UTF_8));
        }
        // (monoid is in: kept till the app has let go of the request, which may be a run later)
        String id = kept().getString(DONE, "");
        synchronized (Handover.class) {
            if (id.isEmpty() || id.equals(doneSaid)) return;
            doneSaid = id;
        }
        say(DONE, "id", id);
    }

    /** The app coming to the front, watched from the first thing that waits for it. */
    private static synchronized void watch() {
        if (watching) return;
        watching = true;
        StillfailApp.app.registerActivityLifecycleCallbacks(new Application.ActivityLifecycleCallbacks() {
            // (after the activity's own, by which the host knows it is in front)
            @Override public void onActivityResumed(Activity a) { Host.mainHandler().post(Handover::flush); }
            @Override public void onActivityCreated(Activity a, Bundle b) {}
            @Override public void onActivityStarted(Activity a) {}
            @Override public void onActivityPaused(Activity a) {}
            @Override public void onActivityStopped(Activity a) {}
            @Override public void onActivitySaveInstanceState(Activity a, Bundle b) {}
            @Override public void onActivityDestroyed(Activity a) {}
        });
    }

    // ── whose app ──

    /** Whether the installed app {@code who} is the other product's, signed as this one. */
    static boolean isPeer(Context c, String who) {
        String me = c.getPackageName();
        if (who == null || !who.equals(HandoverPeers.beside(me))) return false;
        return HandoverPeers.is(me, signers(c, me), who, signers(c, who));
    }

    private static byte[][] signers(Context c, String pkg) {
        try {
            PackageInfo p = c.getPackageManager().getPackageInfo(pkg, PackageManager.GET_SIGNING_CERTIFICATES);
            Signature[] all = p.signingInfo == null ? null : p.signingInfo.getApkContentsSigners();
            if (all == null) return null;
            byte[][] out = new byte[all.length][];
            for (int i = 0; i < all.length; i++) out[i] = all[i].toByteArray();
            return out;
        } catch (PackageManager.NameNotFoundException e) {
            return null;
        }
    }

    // ── still.fail ──

    /** (the app's own directory, never backed up: allowBackup is off) */
    private static SharedPreferences kept() {
        return StillfailApp.app.getSharedPreferences("handover", Context.MODE_PRIVATE);
    }

    private static void give(String text) {
        SharedPreferences.Editor e = kept().edit();
        if (text.isEmpty()) {
            e.remove(GIVE).remove(DONE);
        } else {
            e.putString(GIVE, text);
        }
        // (read back from memory at once, by the provider too: one process)
        e.apply();
        // (the app knows what it gave now: that it is over is said again, which it could not take before)
        synchronized (Handover.class) {
            doneSaid = "";
        }
        Host.mainHandler().post(Handover::flush);
    }

    static String given() {
        return kept().getString(GIVE, "");
    }

    /** monoid said request {@code id} is over; it may have started this process to say it, with no app to hear. */
    static void doneHeard(String id) {
        if (id == null || id.isEmpty() || id.length() > 64 || given().isEmpty()) return;
        kept().edit().putString(DONE, id).commit();
        Host.mainHandler().post(Handover::flush);
        watch();
    }

    /** {@code a} was made for the request of {@code key}: asked of the app once, whatever turned or was made again. */
    static void opened(HandoverActivity a, String key, String request) {
        Intent said = answered.remove(key);
        if (said != null) {
            a.end(said);
            return;
        }
        open.put(key, a);
        if (asked.add(key)) {
            say(REQUEST, "key", key, REQUEST, request);
            a.startActivity(new Intent(a, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION));
        }
    }

    static void closed(HandoverActivity a, String key, boolean over) {
        if (open.get(key) == a) open.remove(key);
        if (over) answered.remove(key);
    }

    private static void answer(String arg) {
        String key;
        Intent said = new Intent();
        try {
            JSONObject o = new JSONObject(arg);
            key = o.optString("key");
            if (o.has(ANSWER)) said.putExtra(ANSWER, o.getString(ANSWER));
            else said.putExtra(ERROR, o.optString(ERROR));
        } catch (org.json.JSONException e) {
            return;
        }
        if (!asked.contains(key)) return;
        HandoverActivity a = open.remove(key);
        if (a == null) {
            answered.put(key, said);
            return;
        }
        a.end(said);
        // (back to monoid, whose task this app was opened over)
        if (Host.isResumed() && Host.activity() != null) Host.activity().moveTaskToBack(true);
    }

    // ── monoid ──

    /** still.fail's provider, where the app that has it is still.fail's: another may take the name where it is not here. */
    private static Uri provider(Context c) {
        String who = HandoverPeers.beside(c.getPackageName());
        if (who.isEmpty()) return null;
        String authority = who + ".handover";
        ProviderInfo p = c.getPackageManager().resolveContentProvider(authority, 0);
        if (p == null || !who.equals(p.packageName) || !isPeer(c, who)) return null;
        return Uri.parse("content://" + authority);
    }

    private static Bundle call(String method, String arg) {
        Context c = StillfailApp.app;
        try {
            Uri at = provider(c);
            return at == null ? null : c.getContentResolver().call(at, method, arg, null);
        } catch (RuntimeException e) {
            // (gone or stopped meanwhile: none, as where it is not here)
            return null;
        }
    }

    private static void take() {
        Bundle b = call(INTENT, null);
        String text = b == null ? null : b.getString(GIVE);
        if (text == null || text.isEmpty() || text.length() > MOST) return;
        try {
            String intent = new JSONObject(text).optString(INTENT);
            if (!intent.isEmpty()) say(INTENT, INTENT, intent);
        } catch (org.json.JSONException ignored) {
        }
    }

    private static void ask(String arg) {
        String request;
        try {
            request = new JSONObject(arg).getString(REQUEST);
        } catch (org.json.JSONException e) {
            return;
        }
        Activity a = Host.activity();
        if (a == null) {
            failed("handover_no_answer");
            return;
        }
        a.startActivity(new Intent(a, HandoverAsk.class).putExtra(REQUEST, request).addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION));
    }

    static void failed(String why) {
        say("failed", "why", why);
    }

    static void answerCame(String answer) {
        say(ANSWER, ANSWER, answer);
    }

    private static void done(String arg) {
        try {
            call(DONE, new JSONObject(arg).getString("id"));
        } catch (org.json.JSONException ignored) {
        }
    }
}
