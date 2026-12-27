package dev.mbui;

import android.app.Activity;
import android.app.ActivityManager;
import android.app.Application;
import android.content.Intent;
import android.os.Bundle;

/**
 * still.fail's process, before its activity (Invar's MainActivity, the host's): what still.fail's Android app sets
 * going in its MainActivity.onCreate. A crash's exception kept (Crashes), the core started where the process is
 * started for the app's activity (coreAhead), the native heap watched (MemoryWatch), the bar's switches timed from the
 * finger lifted (BarTiming), 共享调试's native calls put (AdbShare), the push token asked for (Push).
 */
public final class StillfailApp extends Application {
    static StillfailApp app;

    @Override
    public void onCreate() {
        super.onCreate();
        app = this;
        Reports.restoreLastWorkspace(this);
        Reports.restoreLastListQuery(this);
        Crashes.install(this);
        coreAhead();
        MemoryWatch.start(this);
        BarTiming.start(this);
        // 共享调试's native calls for the app (adb.phone, adb.open, adb.switch, adb.start: AdbShare.java)
        AdbShare.install(this);
        // Watched chat live notification (watch.state, watch.set, watch.texts: LiveWatch.java)
        LiveWatch.install(this);
        // The push channel's name in the app's language (push.texts: Push.java)
        Push.install(this);
        // a video's player reading its parts of the core itself, past the app's (GL) thread (NativeViews.Direct)
        NativeViews.setDirect(AdbCore::read);
        // FCM's token for the app to register as the core says (Push.java; none where this package has no Firebase app),
        // asked off the main thread: Firebase's set-up (its options read from resources, FirebaseApp and its components
        // made, FirebaseMessaging's instance) kept the activity from being made. Push.init is synchronized, so Push.Service
        // setting it up at the same time finds it made.
        Thread push = new Thread(() -> Push.start(this), "stillfail-push-init");
        push.setDaemon(true);
        push.start();
    }

    private static boolean coreStarted;
    private static int mainStarted = 0;
    private static final java.util.concurrent.atomic.AtomicInteger hostUiState =
        new java.util.concurrent.atomic.AtomicInteger(0);
    private static final java.util.concurrent.ExecutorService focusSync =
        java.util.concurrent.Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, "core-focus-sync");
            t.setDaemon(true);
            return t;
        });

    private static void syncHostVisible() {
        hostUiState.set(1 | (mainStarted > 0 ? 2 : 0));
        focusSync.execute(() -> {
            boolean vis = (hostUiState.get() & 2) != 0;
            try {
                CoreHost.setHostVisible(vis);
            } catch (UnsatisfiedLinkError ignored) {
            }
        });
    }

    /**
     * The core started on a thread of its own as the process starts for the app's activity, not as the app's MoonBit
     * starts on the drawing thread once the window's surface is made: its engine, its script read out of the APK, its
     * database opened and its first answers ready while the system makes the activity and lays the window out, none of
     * it on the drawing thread. The app takes it as its own as it starts (as one a push started: android_core.c
     * mb_core_start), unless the run gives the app another still.fail cloud or channel than the build's (its manifest's
     * dev.invar.env, which this one was given: the test hooks' env), which has the app start its own. A process started
     * for anything else (a push, a service, the accessibility service) starts one as its activity is made, if it is.
     */
    private void coreAhead() {
        ActivityManager.RunningAppProcessInfo me = new ActivityManager.RunningAppProcessInfo();
        ActivityManager.getMyMemoryState(me);
        Host.log("process started at importance " + me.importance);
        if (me.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND) startAheadHidden(this);
        registerActivityLifecycleCallbacks(new ActivityLifecycleCallbacks() {
            // (after its onCreate: the environment it sets is there; onActivityCreated is told inside its super.onCreate)
            @Override
            public void onActivityPostCreated(Activity a, Bundle saved) {
                if (a instanceof MainActivity) startAhead(a);
            }

            // After process death Android restores the original launch intent, even though Notices.from
            // cleared the activity's copy. Drop that tap inside super.onCreate, before Invar reads it again.
            // Fresh taps on this singleTask activity still arrive through onNewIntent.
            @Override public void onActivityCreated(Activity a, Bundle saved) {
                if (saved == null || a.getClass() != MainActivity.class) return;
                Intent intent = a.getIntent();
                if (intent == null) return;
                intent.removeExtra(Notices.OPENS);
                if (Intent.ACTION_VIEW.equals(intent.getAction())
                        && ("https".equals(intent.getScheme()) || "http".equals(intent.getScheme()))) {
                    intent.setData(null);
                }
            }
            @Override public void onActivityStarted(Activity a) {
                if (a instanceof MainActivity) { mainStarted++; syncHostVisible(); }
            }
            @Override public void onActivityResumed(Activity a) {}
            @Override public void onActivityPaused(Activity a) {}
            @Override public void onActivityStopped(Activity a) {
                if (a instanceof MainActivity) { if (mainStarted > 0) mainStarted--; syncHostVisible(); }
            }
            @Override public void onActivitySaveInstanceState(Activity a, Bundle out) {}
            @Override public void onActivityDestroyed(Activity a) {
                if (a instanceof MainActivity) syncHostVisible();
            }
        });
    }

    /** (also for the chats' grants the phone was lent for as the process went: AdbShare.install) */
    static void startAhead(android.content.Context c) {
        startAhead(c, false);
    }

    /** Background core start with no activity shown: queues hidden focus on first start without overriding a live core. */
    static void startAheadHidden(android.content.Context c) {
        startAhead(c, true);
    }

    private static void startAhead(android.content.Context c, boolean hidden) {
        if (coreStarted) return;
        coreStarted = true;
        String cloud = Push.cloud(c);
        boolean beta = Push.beta(c);
        new Thread(() -> {
            long t = android.os.SystemClock.uptimeMillis();
            boolean on;
            try {
                on = hidden ? CoreHost.startAloneHidden(cloud, beta) : CoreHost.startAlone(cloud, beta);
            } catch (UnsatisfiedLinkError e) {
                // (a build with no core of its own: sffix's, the made-up chats the measuring runs draw)
                Host.log("core ahead: none in this build: " + e.getMessage());
                return;
            }
            Host.log("core ahead: " + (on ? "started" : "not started") + " in "
                    + (android.os.SystemClock.uptimeMillis() - t) + " ms, "
                    + (t - android.os.Process.getStartUptimeMillis()) + " ms after the process started");
            // (共享调试's switch and watched-chat live notification followed from now)
            new android.os.Handler(android.os.Looper.getMainLooper()).post(() -> {
                android.content.Context appCtx = c.getApplicationContext();
                AdbShare.coreStarted(appCtx);
                LiveWatch.coreStarted(appCtx);
            });
        }, "core-ahead").start();
    }
}
