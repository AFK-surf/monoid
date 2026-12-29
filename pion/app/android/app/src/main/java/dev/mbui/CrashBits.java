package dev.mbui;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

/**
 * Pure-Java classification of Android {@code ApplicationExitInfo} reasons into the bitmask returned by
 * {@link Crashes#pendingCrashMask} and read by {@code report_crash_pending} in {@code reports.pion}, plus sanitized
 * process-state version tags and structured exit detail formatting.
 * Holds no {@code android.*} imports so {@code pion/app/android/test/CrashBitsTest.java} runs directly on a plain JVM;
 * its numbers are the platform's own constants, fixed API.
 */
final class CrashBits {
    private CrashBits() {}

    static final int DETAIL_MAX = 480;
    private static final int STATE_SUMMARY_MAX = 128;
    private static final int APP_VERSION_MAX = 24;
    private static final int APP_BUILD_MAX = 16;
    private static final String APP_PREFIX = "app=";

    // ApplicationExitInfo.REASON_*
    static final int REASON_UNKNOWN = 0;
    static final int REASON_EXIT_SELF = 1;
    static final int REASON_SIGNALED = 2;
    static final int REASON_LOW_MEMORY = 3;
    static final int REASON_CRASH = 4;
    static final int REASON_CRASH_NATIVE = 5;
    static final int REASON_ANR = 6;
    static final int REASON_INITIALIZATION_FAILURE = 7;
    static final int REASON_PERMISSION_CHANGE = 8;
    static final int REASON_EXCESSIVE_RESOURCE_USAGE = 9;
    static final int REASON_USER_REQUESTED = 10;
    static final int REASON_USER_STOPPED = 11;
    static final int REASON_DEPENDENCY_DIED = 12;
    static final int REASON_OTHER = 13;
    static final int REASON_FREEZER = 14; // API 33
    static final int REASON_PACKAGE_STATE_CHANGE = 15; // API 34
    static final int REASON_PACKAGE_UPDATED = 16; // API 34
    static final int REASON_MEMORY_LIMITER = 17; // API 37.2

    static final String NATIVE_CRASH_MATCH_PREFIX = "native_crash_match=";
    static final long PANIC_MATCH_BEFORE_MS = 2_000L;
    static final long PANIC_MATCH_AFTER_MS = 60_000L;

    /** One scanned {@code REASON_CRASH_NATIVE} exit candidate for panic provenance matching. */
    static final class NativeExit {
        final long ts;
        final String appTag;
        final String detail;

        NativeExit(long ts, String appTag, String detail) {
            this.ts = ts;
            this.appTag = appTag;
            this.detail = detail;
        }
    }

    // ActivityManager.RunningAppProcessInfo.IMPORTANCE_*
    static final int IMPORTANCE_FOREGROUND = 100;
    static final int IMPORTANCE_VISIBLE = 200;

    // Bitmask returned by Crashes.pendingCrashMask and read by report_crash_pending in reports.pion.
    static final int PENDING_CRASH = 1;
    static final int PENDING_ANR = 2;
    static final int PENDING_MEMORY = 4;
    static final int PENDING_JAVA_CRASH = 16;
    static final int PENDING_NATIVE_CRASH = 32;

    /**
     * Killed by the system for a reason the person sees as a crash while the app is on screen (killed in the
     * background is how Android works). Must match IMPORTANCE_FOREGROUND (100) or IMPORTANCE_VISIBLE (200) explicitly
     * rather than {@code <= IMPORTANCE_VISIBLE}, because IMPORTANCE_FOREGROUND_SERVICE (125) lies between them and
     * would misreport OEM background kills while a foreground service such as AdbShareService keeps the process alive
     * off-screen.
     */
    static boolean killedInSight(int reason, int importance) {
        if (importance != IMPORTANCE_FOREGROUND && importance != IMPORTANCE_VISIBLE) return false;
        switch (reason) {
            case REASON_LOW_MEMORY:
            case REASON_SIGNALED:
            case REASON_EXCESSIVE_RESOURCE_USAGE:
            case REASON_INITIALIZATION_FAILURE:
            case REASON_DEPENDENCY_DIED:
            case REASON_OTHER:
            case REASON_MEMORY_LIMITER:
                return true;
            default:
                return false;
        }
    }

    /**
     * Pending failure bits contributed by one {@code ApplicationExitInfo} entry, ORed across all exits since the last
     * scan by {@code Crashes.pendingCrashMask}.
     */
    static int pendingCrashBits(int reason, int importance) {
        if (reason == REASON_CRASH) {
            return PENDING_CRASH | PENDING_JAVA_CRASH;
        }
        if (reason == REASON_CRASH_NATIVE) {
            return PENDING_CRASH | PENDING_NATIVE_CRASH;
        }
        if (reason == REASON_ANR) {
            return PENDING_ANR;
        }
        if (killedInSight(reason, importance)) {
            if (reason == REASON_LOW_MEMORY
                    || reason == REASON_EXCESSIVE_RESOURCE_USAGE
                    || reason == REASON_MEMORY_LIMITER) {
                return PENDING_MEMORY;
            }
            return PENDING_CRASH;
        }
        return 0;
    }

    /** Explicit Java or native crash exits take precedence over generic killed-in-sight reasons. */
    static boolean isExplicitCrashReason(int reason) {
        return reason == REASON_CRASH || reason == REASON_CRASH_NATIVE;
    }

    static boolean shouldReplaceCrashDetail(boolean curExplicit, long curTs, int candReason, long candTs) {
        boolean candExplicit = isExplicitCrashReason(candReason);
        if (curExplicit && !candExplicit) return false;
        if (!curExplicit && candExplicit) return true;
        return candTs > curTs;
    }

    private static boolean isDigit(char c) {
        return c >= '0' && c <= '9';
    }

    private static boolean allDigits(String s) {
        for (int i = 0; i < s.length(); i++) {
            if (!isDigit(s.charAt(i))) return false;
        }
        return true;
    }

    private static boolean isAppChar(char c) {
        return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '_';
    }

    private static boolean allAppChars(String s) {
        for (int i = 0; i < s.length(); i++) {
            if (!isAppChar(s.charAt(i))) return false;
        }
        return true;
    }

    private static String filterAppToken(String raw, int max) {
        if (raw == null || raw.isEmpty() || max <= 0) return "";
        StringBuilder sb = new StringBuilder(Math.min(raw.length(), max));
        for (int i = 0; i < raw.length() && sb.length() < max; i++) {
            char c = raw.charAt(i);
            if (isAppChar(c)) sb.append(c);
        }
        return sb.toString();
    }

    /** Formats {@code app=<ver>(<build>)} (or either side alone) using only {@code [A-Za-z0-9._]}. */
    static String formatAppTag(String versionName, long versionCode) {
        String v = filterAppToken(versionName, APP_VERSION_MAX);
        String b = versionCode > 0 ? filterAppToken(Long.toString(versionCode), APP_BUILD_MAX) : "";
        if (v.isEmpty() && b.isEmpty()) return "";
        if (b.isEmpty()) return APP_PREFIX + v;
        return APP_PREFIX + v + "(" + b + ")";
    }

    /** Strictly validates a persisted process-state summary tag, rejecting untrusted or malformed bytes. */
    static String parseAppTag(byte[] summary) {
        if (summary == null || summary.length == 0 || summary.length > STATE_SUMMARY_MAX) return "";
        String s = new String(summary, StandardCharsets.UTF_8);
        if (s.length() != summary.length || !s.startsWith(APP_PREFIX)) return "";
        String rest = s.substring(APP_PREFIX.length());
        if (rest.isEmpty()) return "";
        int open = rest.indexOf('(');
        if (open < 0) {
            return (rest.length() <= APP_VERSION_MAX && isDigit(rest.charAt(0)) && allAppChars(rest)) ? s : "";
        }
        if (!rest.endsWith(")")) return "";
        String ver = rest.substring(0, open);
        String bld = rest.substring(open + 1, rest.length() - 1);
        if (ver.length() > APP_VERSION_MAX || bld.isEmpty() || bld.length() > APP_BUILD_MAX) return "";
        if (!ver.isEmpty() && (!isDigit(ver.charAt(0)) || !allAppChars(ver))) return "";
        return allDigits(bld) ? s : "";
    }

    private static int parsePositiveInt(String raw) {
        long val = parsePositiveLong(raw);
        return (val > 0 && val <= Integer.MAX_VALUE) ? (int) val : -1;
    }

    private static long parsePositiveLong(String raw) {
        if (raw == null || raw.isEmpty()) return -1L;
        long val = 0L;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (!isDigit(c)) return -1L;
            int d = c - '0';
            if (val > (Long.MAX_VALUE - d) / 10L) return -1L;
            val = val * 10L + d;
        }
        return val > 0L ? val : -1L;
    }

    /**
     * Matches a {@code <pid>,<panicMtimeMs>,<panicAppTag>} query against scanned {@code REASON_CRASH_NATIVE}
     * exits, requiring exact PID, exact non-empty app tag, and timestamp within
     * {@code [panicMtimeMs - 2000, panicMtimeMs + 60000]}. Breaks ties toward {@code ts >= panicMtimeMs}.
     */
    static String matchNativeExit(Map<Integer, List<NativeExit>> byPid, String spec) {
        if (byPid == null || spec == null || spec.isEmpty()) return null;
        int c1 = spec.indexOf(',');
        if (c1 <= 0) return null;
        int c2 = spec.indexOf(',', c1 + 1);
        if (c2 <= c1 + 1 || c2 + 1 >= spec.length()) return null;
        if (spec.indexOf(',', c2 + 1) >= 0) return null;
        int pid = parsePositiveInt(spec.substring(0, c1));
        long panicMtimeMs = parsePositiveLong(spec.substring(c1 + 1, c2));
        String panicAppTag = parseAppTag(spec.substring(c2 + 1).getBytes(StandardCharsets.UTF_8));
        if (pid <= 0 || panicMtimeMs <= 0L || panicAppTag.isEmpty()) return null;
        List<NativeExit> cands = byPid.get(pid);
        if (cands == null || cands.isEmpty()) return null;
        long minTs = panicMtimeMs > PANIC_MATCH_BEFORE_MS ? panicMtimeMs - PANIC_MATCH_BEFORE_MS : 0L;
        long maxTs = panicMtimeMs <= Long.MAX_VALUE - PANIC_MATCH_AFTER_MS
                ? panicMtimeMs + PANIC_MATCH_AFTER_MS : Long.MAX_VALUE;
        String best = null;
        long bestDelta = Long.MAX_VALUE;
        long bestTs = Long.MIN_VALUE;
        for (NativeExit cand : cands) {
            if (cand == null || cand.ts < minTs || cand.ts > maxTs) continue;
            if (cand.appTag == null || cand.appTag.isEmpty() || !cand.appTag.equals(panicAppTag)) continue;
            if (cand.detail == null || cand.detail.isEmpty()) continue;
            long delta = cand.ts >= panicMtimeMs ? cand.ts - panicMtimeMs : panicMtimeMs - cand.ts;
            boolean better = best == null
                    || delta < bestDelta
                    || (delta == bestDelta && cand.ts >= panicMtimeMs && bestTs < panicMtimeMs);
            if (better) {
                best = cand.detail;
                bestDelta = delta;
                bestTs = cand.ts;
            }
        }
        return best;
    }

    /** Allowlisted telemetry token for an {@code ApplicationExitInfo.REASON_*} constant. */
    static String reasonName(int reason) {
        switch (reason) {
            case REASON_CRASH:
                return "crash";
            case REASON_CRASH_NATIVE:
                return "crash_native";
            case REASON_ANR:
                return "anr";
            case REASON_LOW_MEMORY:
                return "low_memory";
            case REASON_EXCESSIVE_RESOURCE_USAGE:
                return "excessive_resource";
            case REASON_SIGNALED:
                return "signaled";
            case REASON_INITIALIZATION_FAILURE:
                return "init_failure";
            case REASON_DEPENDENCY_DIED:
                return "dependency_died";
            case REASON_OTHER:
                return "other";
            case REASON_MEMORY_LIMITER:
                return "memory_limiter";
            default:
                return "";
        }
    }

    /**
     * Builds a sanitized, bounded exit detail without reading {@code ApplicationExitInfo.getDescription()}.
     */
    static String formatExitDetail(
            int reason, int status, int importance, long pssKb, long rssKb, byte[] stateSummary) {
        String name = reasonName(reason);
        if (name.isEmpty()) return "";
        StringBuilder sb = new StringBuilder(96);
        sb.append("reason=").append(name);
        if ((reason == REASON_CRASH_NATIVE || reason == REASON_SIGNALED) && status > 0) {
            sb.append(" sig=").append(status);
        }
        if (importance > 0) {
            sb.append(" imp=").append(importance);
        }
        if (rssKb > 0) {
            sb.append(" rss_mb=").append(rssKb / 1024L);
        }
        if (pssKb > 0) {
            sb.append(" pss_mb=").append(pssKb / 1024L);
        }
        String app = parseAppTag(stateSummary);
        if (!app.isEmpty()) {
            sb.append(' ').append(app);
        }
        return sb.length() > DETAIL_MAX ? sb.substring(0, DETAIL_MAX) : sb.toString();
    }
}
