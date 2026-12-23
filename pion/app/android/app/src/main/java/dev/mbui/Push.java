package dev.mbui;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.os.SystemClock;

import com.google.firebase.FirebaseApp;
import com.google.firebase.FirebaseOptions;
import com.google.firebase.messaging.FirebaseMessaging;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import org.json.JSONObject;

import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * Pushes, as still.fail's Android app has them: Firebase Cloud Messaging, set up by hand from the app's
 * resources rather than google-services.json. Each product's resource overlay names its Firebase project and its
 * stable and beta apps (still.fail's in res/values/push.xml, monoid's in src/monoid/res/values/push.xml). Other
 * packages have no Firebase app, so their pushes stay off and only local notices are shown. The device's token goes to Invar's host (dev.invar.Notices.token),
 * which the app registers as the core's {@code notify} says (src/sfapp/notices.mbt push_sync: {@code push.register},
 * a new token registered again). The app also sends the notification channel's name in its language ({@code push.texts}
 * via {@code dev.invar.Natives}), kept here for pushes that arrive while the app's frames are stopped.
 */
final class Push {
    private Push() {}

    private static final String PREFS = "push";
    private static final String K_CHANNEL = "channel";
    private static final String CHANNEL_KEY = "android-misc.notify.channel";
    private static final String CHANNEL_FALLBACK = "Messages";
    private static volatile String channel = null;

    /** Invar's notice channel (dev.invar.Notices.CHANNEL), whose name the app's language gives. */
    private static final String CHANNEL_ID = "messages";
    /** Renames the channel off the app's thread: the system call is a Binder one. */
    private static final ExecutorService renamer = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "push-channel");
        t.setDaemon(true);
        return t;
    });

    /** Whether {@code v} is a real channel name: not blank, not an untranslated catalog key. */
    private static boolean usable(String v) {
        return v != null && !v.trim().isEmpty() && !v.startsWith("android-misc.");
    }

    /** Registers {@code push.texts}, which the app calls with the channel's name in its language. */
    static void install(Context c) {
        final Context app = c.getApplicationContext();
        Natives.put("push.texts", (params, reply) -> {
            try {
                JSONObject o = new JSONObject(params);
                String v = o.isNull(CHANNEL_KEY) ? "" : o.optString(CHANNEL_KEY, "");
                if (usable(v)) {
                    channel = v;
                    app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(K_CHANNEL, v).apply();
                    rename(app, v);
                }
                reply.ok("{}");
            } catch (Exception e) {
                reply.fail(String.valueOf(e));
            }
        });
    }

    /**
     * Gives a channel Invar already made the new name: Invar makes it only when it is missing, so one made in
     * another language keeps that name. Re-creating a channel changes its name alone, never the person's settings
     * for it. A channel not made yet is left for Invar.
     */
    private static void rename(Context app, String name) {
        try {
            renamer.execute(() -> {
                try {
                    NotificationManager m = app.getSystemService(NotificationManager.class);
                    if (m == null) return;
                    NotificationChannel existing = m.getNotificationChannel(CHANNEL_ID);
                    if (existing == null || name.contentEquals(existing.getName())) return;
                    m.createNotificationChannel(new NotificationChannel(CHANNEL_ID, name, NotificationManager.IMPORTANCE_HIGH));
                } catch (RuntimeException e) {
                    Host.log("push: channel rename failed: " + e);
                }
            });
        } catch (RuntimeException e) {
            Host.log("push: channel rename not run: " + e);
        }
    }

    /** The channel's name to show: the app's last words, kept, else English. */
    static String channelName(Context c) {
        String v = channel;
        if (usable(v)) return v;
        v = c.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(K_CHANNEL, null);
        if (!usable(v)) return CHANNEL_FALLBACK;
        channel = v;
        return v;
    }

    /** The Firebase app of this package, from its product's resources: "" where none is registered. */
    private static String appId(Context c) {
        switch (c.getPackageName()) {
            case "fail.still.android":
            case "build.monoid.android": return c.getString(R.string.fcm_stable_app_id);
            case "fail.still.android.beta":
            case "build.monoid.android.beta": return c.getString(R.string.fcm_beta_app_id);
            default: return "";
        }
    }

    /** Firebase for this process, once; false when this package has no Firebase app. */
    static synchronized boolean init(Context context) {
        Context c = context.getApplicationContext();
        String app = appId(c);
        if (app.isEmpty()) return false;
        if (FirebaseApp.getApps(c).isEmpty()) {
            FirebaseOptions options = new FirebaseOptions.Builder()
                    .setProjectId(c.getString(R.string.fcm_project_id))
                    .setApplicationId(app)
                    .setApiKey(c.getString(R.string.fcm_api_key))
                    .setGcmSenderId(c.getString(R.string.fcm_sender_id))
                    .build();
            FirebaseApp.initializeApp(c, options);
        }
        return true;
    }

    /**
     * The device's token, asked for as the app starts (StillfailApp): given to Invar's host once FCM has it. Unlike the
     * Kotlin app (Push.sync asks only when the core wants pushes), the token is made whether or not they are on: the
     * app's MoonBit side reads it ({@code push_token}) and registers it only when the core's {@code notify} says so.
     */
    static void start(Context context) {
        if (!init(context)) return;
        FirebaseMessaging.getInstance().getToken().addOnCompleteListener(t -> {
            if (t.isSuccessful() && t.getResult() != null) {
                Host.log("push: a token");
                Notices.token(t.getResult());
            } else {
                // (what FCM says is the outermost; why is a cause or two in)
                for (Throwable e = t.getException(); e != null; e = e.getCause()) Host.log("push: no token: " + e);
            }
        });
    }

    /** How long a push keeps the app running to bring what it is about (FCM gives a high-priority message some 10 s). */
    private static final long BRING_MS = 8_000;
    /** How long the core is given to say whether a push is shown (PushService.shown). */
    private static final long SHOWN_MS = 5_000;
    /** How long a new token is given to be registered (PushService.onNewToken). */
    private static final long REGISTER_MS = 30_000;
    /** The id invar's Notices shows every notification with, beside its tag (Notices.ID). */
    private static final int NOTICE_ID = 1;
    /** When a push last woke the core while the app was off screen (elapsedRealtime; 0 none). */
    private static long woke;

    /** The core's answer to {@code call} (AdbCore: the app's client, ids of its own), null if it failed or took past `ms`. */
    private static Object ask(String call, JSONObject params, long ms) {
        if (ms <= 0) return null;
        CountDownLatch done = new CountDownLatch(1);
        Object[] got = {null};
        Runnable cancel = AdbCore.callCancelable(call, params, new AdbCore.Answer() {
            @Override
            public void ok(Object value) {
                got[0] = value == null ? JSONObject.NULL : value;
                done.countDown();
            }

            @Override
            public void error(String why) {
                Host.log("push: " + call + ": " + why);
                done.countDown();
            }
        });
        boolean completed = false;
        try {
            completed = done.await(ms, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        if (!completed) cancel.run();
        return got[0];
    }

    /**
     * What the app's environment says of `key`, as its activity sets it (MainActivity: the process's own, else the
     * defaults its manifest's dev.invar.env says): "" none. A push's process may have no activity yet. The process's own
     * is read each time (the activity sets it as it is made); the manifest's is read once a process (manifestEnv).
     */
    static String env(Context c, String key) {
        String v = System.getenv(key);
        if (v != null && !v.isEmpty()) return v;
        for (String kv : manifestEnv(c)) {
            int at = kv.indexOf('=');
            if (at > 0 && kv.substring(0, at).equals(key)) return kv.substring(at + 1);
        }
        return "";
    }

    /** The manifest's dev.invar.env (an APK of before: dev.mbui.env), its `k=v` parts: read once (PackageManager's a call to the system each time). */
    private static volatile String[] manifestEnv;

    private static String[] manifestEnv(Context c) {
        String[] got = manifestEnv;
        if (got != null) return got;
        synchronized (Push.class) {
            if (manifestEnv != null) return manifestEnv;
            got = new String[0];
            try {
                android.os.Bundle meta = c.getPackageManager()
                        .getApplicationInfo(c.getPackageName(), android.content.pm.PackageManager.GET_META_DATA).metaData;
                String defaults = meta == null ? null : meta.getString("dev.invar.env");
                if (defaults == null && meta != null) defaults = meta.getString("dev.mbui.env");
                if (defaults != null) got = defaults.split(";");
            } catch (Exception e) {
                // (not kept: asked again next time)
                Host.log("push: " + e);
                return got;
            }
            manifestEnv = got;
            return got;
        }
    }

    /** still.fail cloud, as the app's core is given it (sfcore start: STILLFAIL_APP_CLOUD, else still.fail's own). */
    static String cloud(Context c) {
        String v = env(c, "STILLFAIL_APP_CLOUD");
        return v.isEmpty() ? "https://app.still.fail" : v;
    }

    /** Whether the app's core is a beta's (sfcore start: STILLFAIL_APP_BETA=1, the beta app's build and still.fail preview's). */
    static boolean beta(Context c) {
        return env(c, "STILLFAIL_APP_BETA").equals("1");
    }

    /**
     * FCM's side, on its own thread, with the core: the app's where it runs, else one started for
     * it (StillFailCore.start there; CoreHost.startAlone), stopped once done unless the app has taken it meanwhile. A
     * new token is registered; a push is shown unless the core says not ({@code notice.pushed}: notifications off, a
     * page in view, its workspace or its kind off; the title as the core says it, a workspace's name before one of a
     * workspace the viewer is not in), then what it is about brought onto the device
     * ({@code notice.bring}) while FCM lets the app run.
     */
    public static final class Service extends FirebaseMessagingService {
        @Override
        public void onCreate() {
            Crashes.install(getApplicationContext());
            init(this);
            super.onCreate();
        }

        @Override
        public void onNewToken(String token) {
            // (for the app as it next looks; registered here too, as the app's frames stop while it is behind: with
            // notifications off the core takes none)
            Notices.token(token);
            long lease = CoreHost.acquireAlone(cloud(this), beta(this));
            if (lease == 0) return;
            try {
                JSONObject p = new JSONObject().put("kind", "fcm").put("token", token);
                ask("push.register", p, REGISTER_MS);
            } catch (Exception e) {
                Host.log("push: " + e);
            } finally {
                CoreHost.releaseAlone(lease);
            }
        }

        @Override
        public void onMessageReceived(RemoteMessage message) {
            Map<String, String> data = message.getData();
            // A chat read on another device (cloud/src/push.ts `dismiss`): both of its notifications taken off, the
            // core not woken; nothing shown.
            if ("dismiss".equals(data.get("type"))) {
                dismiss(this, data.get("tag"), data.get("urgentTag"));
                return;
            }
            String tag = data.get("tag"), url = data.get("url");
            if (!"notice".equals(data.get("type")) || tag == null || url == null) return;
            long receivedAt = System.currentTimeMillis();
            long monoStart = SystemClock.elapsedRealtime();
            long lease = CoreHost.acquireAlone(cloud(this), beta(this));
            long coreAcquireMs = Math.max(0L, SystemClock.elapsedRealtime() - monoStart);
            boolean core = lease != 0;
            long at = -1L;
            String atRaw = data.get("at");
            if (atRaw != null && !atRaw.isEmpty()) {
                try {
                    at = Long.parseLong(atRaw);
                } catch (NumberFormatException ignored) {
                }
            }
            try {
                String title = data.get("title");
                JSONObject said = shown(core, data.get("workspace"), data.get("kind"), title, data.get("noticeCode"), at, receivedAt, coreAcquireMs);
                boolean show = said.optBoolean("show");
                Host.log("push: " + tag + (show ? " shown" : " not shown"));
                if (!show) return;
                String seq = data.get("seq");
                if (said.opt("title") instanceof String) title = said.optString("title");
                String body = data.get("body");
                // (the station's own words in the app's language, where the core could say them; else the cloud's text)
                if (said.opt("body") instanceof String && !said.optString("body").isEmpty()) body = said.optString("body");
                // (the channel named as the app names it, in the app's language: push.texts)
                Notices.show(this, channelName(this), tag, title == null ? "" : title, body == null ? "" : body,
                        url + "\n" + (seq == null ? "" : seq));
                if (core) bring(data.get("workspace"), data.get("station"), data.get("session"), seq);
            } finally {
                if (core) CoreHost.releaseAlone(lease);
            }
        }

        /**
         * Takes a chat's notifications off by their tags (its done and messages', its waits' and failures' `#urgent`),
         * as invar's Notices shows them: `notify(tag, 1, …)`.
         */
        static void dismiss(Context c, String tag, String urgentTag) {
            NotificationManager m = c.getSystemService(NotificationManager.class);
            if (m == null) return;
            if (tag != null && !tag.isEmpty()) m.cancel(tag, NOTICE_ID);
            if (urgentTag != null && !urgentTag.isEmpty()) m.cancel(urgentTag, NOTICE_ID);
            Host.log("push: dismissed " + tag);
        }

        /**
         * The core's say ({@code show}, the {@code title} to show and, for a station's own notice whose code the core
         * can say, the {@code body}), or (it not answering) shown unless the app is in front, which shows its own.
         */
        private static JSONObject shown(boolean core, String workspace, String kind, String title, String noticeCode, long at, long receivedAt, long coreAcquireMs) {
            if (core) {
                JSONObject p = new JSONObject();
                try {
                    if (workspace != null) p.put("workspace", workspace);
                    if (kind != null) p.put("kind", kind);
                    if (title != null) p.put("title", title);
                    if (noticeCode != null && !noticeCode.isEmpty()) p.put("noticeCode", noticeCode);
                    if (at >= 0L) p.put("at", at);
                    if (receivedAt > 0L) p.put("received_at", receivedAt);
                    if (coreAcquireMs >= 0L) p.put("core_acquire_ms", coreAcquireMs);
                    p.put("provider", "fcm");
                } catch (Exception ignored) {
                }
                Object a = ask("notice.pushed", p, SHOWN_MS);
                if (a instanceof JSONObject && ((JSONObject) a).opt("show") instanceof Boolean) return (JSONObject) a;
            }
            Host.log("push: the core did not say; shown unless the app is in front");
            JSONObject said = new JSONObject();
            try {
                said.put("show", !Host.isResumed());
            } catch (Exception ignored) {
            }
            return said;
        }

        /**
         * What the push is about, onto the device (`notice.bring`): tapped, its chat opens on it instead of waiting for
         * the station to be reached again. The app off screen was likely frozen, its connections gone with nothing
         * said: the core is told how long it was away first (`client.wake`, as when the app comes back: MainActivity's
         * hiddenAt), since it went or since the push before woke it. Back on screen, it is still as long away as it was.
         */
        private static void bring(String workspace, String station, String session, String seq) {
            if (workspace == null || station == null || session == null) return;
            long start = SystemClock.elapsedRealtime();
            try {
                String target = workspace + "/" + station;
                long hidden = MainActivity.hiddenAt();
                if (hidden != 0) {
                    long since = Math.max(hidden, woke != 0 ? woke : hidden);
                    woke = start;
                    ask("client.wake", new JSONObject().put("away", Math.max(0, start - since)).put("station", target), BRING_MS);
                }
                JSONObject b = new JSONObject().put("station", target).put("session", session).put("provider", "fcm");
                if (seq != null) {
                    try {
                        b.put("seq", Long.parseLong(seq));
                    } catch (NumberFormatException ignored) {
                    }
                }
                ask("notice.bring", b, BRING_MS - (SystemClock.elapsedRealtime() - start));
            } catch (Exception e) {
                Host.log("push: " + e);
            }
        }
    }
}
