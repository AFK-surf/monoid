package dev.mbui;

import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.os.Build;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/** Local failure markers and sanitized exit details for Cloud Trace. */
final class Crashes {
    private Crashes() {}

    private static final String DIR = "crashes";
    /** Where the last report left off in the system's record (its timestamp, ms). */
    private static final String SINCE = "crashes.since";
    /** How far back the first start with this looks: the crashes from before it are what we want to see first. */
    private static final long LOOK_BACK = 7L * 24 * 3600 * 1000;
    /** Whether usage statistics and error reports go out from this device: yes until turned off; this device's only. */
    private static final String REPORTING = "telemetry";
    /** Persisted marker set when MemoryWatch detects a MemoryRunaway, cleared when reported via crash_pending. */
    private static final String MEMORY_RUNAWAY_PENDING = "crashes.memory_runaway_pending";
    /** Ensures pendingCrashMask returns non-zero at most once per process. */
    private static final java.util.concurrent.atomic.AtomicBoolean crashPendingRead = new java.util.concurrent.atomic.AtomicBoolean(false);
    private static final Object detailLock = new Object();
    private static final AtomicReference<String> pendingCrashDetail = new AtomicReference<>(null);
    private static final AtomicReference<Map<Integer, List<CrashBits.NativeExit>>> pendingNativeByPid =
            new AtomicReference<>(null);
    private static final AtomicReference<String> pendingAnrDetail = new AtomicReference<>(null);
    private static final AtomicReference<String> pendingMemoryDetail = new AtomicReference<>(null);

    private static final ThreadPoolExecutor telemetryExecutor = new ThreadPoolExecutor(
            1, 1, 0L, TimeUnit.MILLISECONDS, new ArrayBlockingQueue<>(128),
            new ThreadFactory() {
                @Override
                public Thread newThread(Runnable r) {
                    Thread t = new Thread(() -> {
                        try {
                            android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND);
                        } catch (RuntimeException ignored) {
                        }
                        r.run();
                    }, "stillfail-telemetry");
                    t.setDaemon(true);
                    t.setPriority(Thread.MIN_PRIORITY);
                    return t;
                }
            },
            new ThreadPoolExecutor.DiscardPolicy());

    static void runTelemetry(Runnable r) {
        telemetryExecutor.execute(r);
    }

    private static volatile Boolean cachedReporting;
    private static volatile String cachedAppTag;

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("stillfail", Context.MODE_PRIVATE);
    }

    /** Cached sanitized {@code app=<ver>(<build>)} tag for process state summaries and native panic metadata. */
    static String currentAppTag(Context context) {
        String cached = cachedAppTag;
        if (cached != null) return cached;
        if (context == null) return "";
        try {
            PackageInfo pi = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            String tag = CrashBits.formatAppTag(pi.versionName, pi.getLongVersionCode());
            cachedAppTag = tag;
            return tag;
        } catch (Throwable ignored) {
            return "";
        }
    }

    /** Keeps a Java crash marker in the app's files before the system's handler ends the process. */
    static void install(Context context) {
        Thread.UncaughtExceptionHandler before = Thread.getDefaultUncaughtExceptionHandler();
        if (!(before instanceof Keeper)) {
            Thread.setDefaultUncaughtExceptionHandler(new Keeper(new File(context.getFilesDir(), DIR), before));
        }
        Context app = context.getApplicationContext();
        runTelemetry(() -> {
            reporting(app);
            stampProcessStateSummary(app);
        });
    }

    private static void stampProcessStateSummary(Context context) {
        if (Build.VERSION.SDK_INT < 30 || context == null) return;
        try {
            String tag = currentAppTag(context);
            if (tag.isEmpty()) return;
            ActivityManager am = context.getSystemService(ActivityManager.class);
            if (am != null) am.setProcessStateSummary(tag.getBytes(StandardCharsets.UTF_8));
        } catch (Throwable ignored) {
        }
    }

    private static final class Keeper implements Thread.UncaughtExceptionHandler {
        final File dir;
        final Thread.UncaughtExceptionHandler next;

        Keeper(File dir, Thread.UncaughtExceptionHandler next) {
            this.dir = dir;
            this.next = next;
        }

        @Override
        public void uncaughtException(Thread thread, Throwable e) {
            try {
                dir.mkdirs();
                if (!Boolean.FALSE.equals(cachedReporting)) {
                    // One marker is enough. No stack, message or thread name needs to survive.
                    new File(dir, "java-crash").createNewFile();
                }
            } catch (Throwable ignored) {
            }
            if (next != null) next.uncaughtException(thread, e);
        }
    }

    /** Remember crossing the native heap limit until the next launch. */
    static void memoryRunaway(Context context) {
        if (reporting(context)) {
            prefs(context).edit().putBoolean(MEMORY_RUNAWAY_PENDING, true).apply();
        }
    }

    /**
     * Failure classes since the previous scan. Only the core sends them, subject to its reporting switch.
     * bit 0 (1) = crash / native crash, bit 1 (2) = ANR / watchdog hang, bit 2 (4) = MemoryRunaway / OOM kill;
     * bits 4 (16) and 5 (32) qualify bit 0 as Java and/or native crashes.
     */
    static int pendingCrashMask(Context context) {
        if (!reporting(context)) return 0;
        if (!crashPendingRead.compareAndSet(false, true)) return 0;
        int mask = 0;
        SharedPreferences p = prefs(context);
        if (p.getBoolean(MEMORY_RUNAWAY_PENDING, false)) {
            mask |= CrashBits.PENDING_MEMORY;
            p.edit().remove(MEMORY_RUNAWAY_PENDING).apply();
        }
        long now = System.currentTimeMillis();
        long since = p.getLong(SINCE, now - LOOK_BACK);
        File dir = new File(context.getFilesDir(), DIR);
        File[] files = dir.listFiles();
        if (files != null) {
            for (File f : files) {
                String n = f.getName();
                if (n.equals("java-crash")) {
                    if (f.lastModified() > since) mask |= CrashBits.PENDING_CRASH | CrashBits.PENDING_JAVA_CRASH;
                    f.delete();
                    continue;
                }
                // Older releases kept timestamped crash records. (`pion-panic.txt` is a Pion panic's words, which the
                // native side keeps, counts and reads as its detail: stillfail_reports_android.c.)
                if (!n.endsWith(".json")) continue;
                try {
                    long at = Long.parseLong(n.substring(0, n.length() - 5));
                    if (at > since) {
                        mask |= CrashBits.PENDING_CRASH | CrashBits.PENDING_JAVA_CRASH;
                    }
                    f.delete();
                } catch (NumberFormatException ignored) {
                    // Leave unrelated files untouched.
                }
            }
        }
        String crashDetail = null;
        long crashTs = Long.MIN_VALUE;
        boolean crashExplicit = false;
        Map<Integer, List<CrashBits.NativeExit>> nativeByPid = null;
        String anrDetail = null;
        long anrTs = Long.MIN_VALUE;
        String memoryDetail = null;
        long memoryTs = Long.MIN_VALUE;
        try {
            ActivityManager am = context.getSystemService(ActivityManager.class);
            if (am != null) {
                List<ApplicationExitInfo> exits = am.getHistoricalProcessExitReasons(context.getPackageName(), 0, 0);
                if (exits != null) {
                    for (ApplicationExitInfo exit : exits) {
                        long ts = exit.getTimestamp();
                        if (ts <= since) continue;
                        int reason = exit.getReason();
                        int importance = exit.getImportance();
                        int bits = CrashBits.pendingCrashBits(reason, importance);
                        if (bits == 0) continue;
                        mask |= bits;
                        byte[] summary = null;
                        boolean summaryLoaded = false;
                        String detail = null;
                        if ((bits & CrashBits.PENDING_CRASH) != 0
                                && CrashBits.shouldReplaceCrashDetail(crashExplicit, crashTs, reason, ts)) {
                            summary = stateSummary(exit);
                            summaryLoaded = true;
                            detail = formatExit(exit, reason, importance, summary);
                            if (!detail.isEmpty()) {
                                crashDetail = detail;
                                crashTs = ts;
                                crashExplicit = CrashBits.isExplicitCrashReason(reason);
                            }
                        }
                        if (reason == CrashBits.REASON_CRASH_NATIVE) {
                            int pid = exit.getPid();
                            if (pid > 0) {
                                if (!summaryLoaded) {
                                    summary = stateSummary(exit);
                                    summaryLoaded = true;
                                }
                                if (detail == null) {
                                    detail = formatExit(exit, reason, importance, summary);
                                }
                                if (!detail.isEmpty()) {
                                    if (nativeByPid == null) nativeByPid = new HashMap<>();
                                    List<CrashBits.NativeExit> cands = nativeByPid.get(pid);
                                    if (cands == null) {
                                        cands = new ArrayList<>();
                                        nativeByPid.put(pid, cands);
                                    }
                                    cands.add(new CrashBits.NativeExit(ts, CrashBits.parseAppTag(summary), detail));
                                }
                            }
                        }
                        if ((bits & CrashBits.PENDING_ANR) != 0 && ts > anrTs) {
                            if (detail == null) {
                                if (!summaryLoaded) {
                                    summary = stateSummary(exit);
                                    summaryLoaded = true;
                                }
                                detail = formatExit(exit, reason, importance, summary);
                            }
                            if (!detail.isEmpty()) {
                                anrDetail = detail;
                                anrTs = ts;
                            }
                        }
                        if ((bits & CrashBits.PENDING_MEMORY) != 0 && ts > memoryTs) {
                            if (detail == null) {
                                if (!summaryLoaded) {
                                    summary = stateSummary(exit);
                                }
                                detail = formatExit(exit, reason, importance, summary);
                            }
                            if (!detail.isEmpty()) {
                                memoryDetail = detail;
                                memoryTs = ts;
                            }
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }
        // Check reporting again before publishing scanned details so a concurrent opt-out drops them cleanly.
        if (!reporting(context)) {
            clearPendingDetails();
            return 0;
        }
        synchronized (detailLock) {
            if (Boolean.FALSE.equals(cachedReporting)) {
                clearPendingDetailsLocked();
                return 0;
            }
            pendingCrashDetail.set(crashDetail);
            pendingNativeByPid.set(nativeByPid);
            pendingAnrDetail.set(anrDetail);
            pendingMemoryDetail.set(memoryDetail);
        }
        p.edit().putLong(SINCE, now).apply();
        return mask;
    }

    private static void clearPendingDetailsLocked() {
        pendingCrashDetail.set(null);
        pendingNativeByPid.set(null);
        pendingAnrDetail.set(null);
        pendingMemoryDetail.set(null);
    }

    private static void clearPendingDetails() {
        synchronized (detailLock) {
            clearPendingDetailsLocked();
        }
    }

    private static byte[] stateSummary(ApplicationExitInfo exit) {
        try {
            return exit.getProcessStateSummary();
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String formatExit(ApplicationExitInfo exit, int reason, int importance, byte[] summary) {
        return CrashBits.formatExitDetail(
                reason, exit.getStatus(), importance, exit.getPss(), exit.getRss(), summary);
    }

    static String takePendingDetail(Context context, String what) {
        if (what == null) return null;
        if (context != null && !reporting(context)) {
            clearPendingDetails();
            return null;
        }
        synchronized (detailLock) {
            if (Boolean.FALSE.equals(cachedReporting)) {
                clearPendingDetailsLocked();
                return null;
            }
            if (what.startsWith(CrashBits.NATIVE_CRASH_MATCH_PREFIX)) {
                pendingCrashDetail.set(null);
                Map<Integer, List<CrashBits.NativeExit>> byPid = pendingNativeByPid.getAndSet(null);
                return CrashBits.matchNativeExit(
                        byPid, what.substring(CrashBits.NATIVE_CRASH_MATCH_PREFIX.length()));
            }
            switch (what) {
                case "native_crash":
                    pendingNativeByPid.set(null);
                    return pendingCrashDetail.getAndSet(null);
                case "watchdog_hang":
                    return pendingAnrDetail.getAndSet(null);
                case "memory_runaway":
                    return pendingMemoryDetail.getAndSet(null);
                default:
                    return null;
            }
        }
    }

    static boolean reporting(Context context) {
        Boolean v = cachedReporting;
        if (v != null) return v;
        boolean on = prefs(context).getBoolean(REPORTING, true);
        synchronized (detailLock) {
            if (cachedReporting == null) {
                cachedReporting = on;
            }
            return cachedReporting;
        }
    }

    /** Turned on or off on this device (the settings' 「发送使用统计和错误报告」: src/sfapp/settings/home.mbt). */
    static void setReporting(Context context, boolean on) {
        synchronized (detailLock) {
            cachedReporting = on;
            if (!on) {
                clearPendingDetailsLocked();
            }
        }
        prefs(context).edit().putBoolean(REPORTING, on).remove(MEMORY_RUNAWAY_PENDING)
                .putLong(SINCE, System.currentTimeMillis()).apply();
    }
}
