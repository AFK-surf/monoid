package dev.mbui;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Plain-JVM unit test for {@link CrashBits} (compiled and run directly with {@code javac} + {@code java}, never into
 * the APK): verifies pending-crash bitmask constants, Java/native crash distinction, ANR, foreground OOM vs
 * background reclaim (including IMPORTANCE_FOREGROUND_SERVICE = 125), killed-in-sight, normal exits, process-state
 * app tag formatting/validation, reason names, and structured exit details.
 */
public final class CrashBitsTest {
    private static int failed;

    private static void expect(String what, int got, int want) {
        if (got != want) {
            System.err.println("FAIL " + what + ": " + got + " (expected " + want + ")");
            failed++;
        }
    }

    private static void expectBool(String what, boolean got, boolean want) {
        if (got != want) {
            System.err.println("FAIL " + what + ": " + got + " (expected " + want + ")");
            failed++;
        }
    }

    private static void expectStr(String what, String got, String want) {
        if (got == null ? want != null : !got.equals(want)) {
            System.err.println("FAIL " + what + ": " + got + " (expected " + want + ")");
            failed++;
        }
    }

    private static byte[] utf8(String s) {
        return s.getBytes(StandardCharsets.UTF_8);
    }

    public static void main(String[] args) {
        // pending crash bitmask constants shared with reports.pion's report_crash_pending
        expect("PENDING_CRASH", CrashBits.PENDING_CRASH, 1);
        expect("PENDING_ANR", CrashBits.PENDING_ANR, 2);
        expect("PENDING_MEMORY", CrashBits.PENDING_MEMORY, 4);
        expect("PENDING_JAVA_CRASH", CrashBits.PENDING_JAVA_CRASH, 16);
        expect("PENDING_NATIVE_CRASH", CrashBits.PENDING_NATIVE_CRASH, 32);

        // Java crash vs native crash vs both (regardless of importance)
        expect("pending Java crash fg", CrashBits.pendingCrashBits(CrashBits.REASON_CRASH, 100), 17);
        expect("pending Java crash bg", CrashBits.pendingCrashBits(CrashBits.REASON_CRASH, 400), 17);
        expect("pending native crash fg", CrashBits.pendingCrashBits(CrashBits.REASON_CRASH_NATIVE, 100), 33);
        expect("pending native crash bg", CrashBits.pendingCrashBits(CrashBits.REASON_CRASH_NATIVE, 400), 33);
        int both = CrashBits.pendingCrashBits(CrashBits.REASON_CRASH, 100)
                | CrashBits.pendingCrashBits(CrashBits.REASON_CRASH_NATIVE, 100);
        expect("pending Java and native combined", both, 49);
        int all = both
                | CrashBits.pendingCrashBits(CrashBits.REASON_ANR, 100)
                | CrashBits.pendingCrashBits(CrashBits.REASON_LOW_MEMORY, 100);
        expect("pending Java, native, ANR and OOM combined", all, 55);

        // ANR (regardless of importance)
        expect("pending ANR fg", CrashBits.pendingCrashBits(CrashBits.REASON_ANR, 100), 2);
        expect("pending ANR bg", CrashBits.pendingCrashBits(CrashBits.REASON_ANR, 400), 2);

        // foreground OOM / excessive resource usage / memory limiter vs background reclaim (including 125)
        expect("REASON_MEMORY_LIMITER", CrashBits.REASON_MEMORY_LIMITER, 17);
        for (int r : new int[] {
                CrashBits.REASON_LOW_MEMORY,
                CrashBits.REASON_EXCESSIVE_RESOURCE_USAGE,
                CrashBits.REASON_MEMORY_LIMITER
        }) {
            expectBool("killedInSight memory " + r + " fg", CrashBits.killedInSight(r, 100), true);
            expectBool("killedInSight memory " + r + " visible", CrashBits.killedInSight(r, 200), true);
            expect("pending memory reason " + r + " fg", CrashBits.pendingCrashBits(r, 100), 4);
            expect("pending memory reason " + r + " visible", CrashBits.pendingCrashBits(r, 200), 4);
            for (int imp : new int[] {125, 230, 300, 400, 1000}) {
                expectBool("killedInSight memory " + r + " bg " + imp, CrashBits.killedInSight(r, imp), false);
                expect("pending memory reason " + r + " bg " + imp, CrashBits.pendingCrashBits(r, imp), 0);
            }
        }

        // other killed-in-sight reasons report generic crash bit (1) without Java/native qualifier
        for (int r : new int[] {
                CrashBits.REASON_SIGNALED,
                CrashBits.REASON_INITIALIZATION_FAILURE,
                CrashBits.REASON_DEPENDENCY_DIED,
                CrashBits.REASON_OTHER
        }) {
            expectBool("killedInSight " + r + " fg", CrashBits.killedInSight(r, 100), true);
            expectBool("killedInSight " + r + " visible", CrashBits.killedInSight(r, 200), true);
            expect("pending killed-in-sight " + r + " fg", CrashBits.pendingCrashBits(r, 100), 1);
            expect("pending killed-in-sight " + r + " visible", CrashBits.pendingCrashBits(r, 200), 1);
            for (int imp : new int[] {125, 230, 300, 400}) {
                expectBool("killedInSight " + r + " bg " + imp, CrashBits.killedInSight(r, imp), false);
                expect("pending killed-in-sight " + r + " bg " + imp, CrashBits.pendingCrashBits(r, imp), 0);
            }
        }

        // normal / unknown / future exits produce 0
        for (int r : new int[] {
                CrashBits.REASON_UNKNOWN,
                CrashBits.REASON_EXIT_SELF,
                CrashBits.REASON_PERMISSION_CHANGE,
                CrashBits.REASON_USER_REQUESTED,
                CrashBits.REASON_USER_STOPPED,
                CrashBits.REASON_FREEZER,
                CrashBits.REASON_PACKAGE_STATE_CHANGE,
                CrashBits.REASON_PACKAGE_UPDATED,
                99,
                -1
        }) {
            expectBool("killedInSight non-crash " + r + " fg", CrashBits.killedInSight(r, 100), false);
            expect("pending non-crash " + r + " fg", CrashBits.pendingCrashBits(r, 100), 0);
            expect("pending non-crash " + r + " bg", CrashBits.pendingCrashBits(r, 400), 0);
        }

        // DETAIL_MAX matches Apple/Windows SF_DETAIL_MAX
        expect("DETAIL_MAX", CrashBits.DETAIL_MAX, 480);

        // formatAppTag round-trip into parseAppTag
        expectStr("formatAppTag normal", CrashBits.formatAppTag("0.1.19740", 19740L), "app=0.1.19740(19740)");
        expectStr("formatAppTag version only", CrashBits.formatAppTag("0.1.19740", 0L), "app=0.1.19740");
        expectStr("formatAppTag negative build", CrashBits.formatAppTag("0.1.19740", -7L), "app=0.1.19740");
        expectStr("formatAppTag build only", CrashBits.formatAppTag("", 19740L), "app=(19740)");
        expectStr("formatAppTag null version build only", CrashBits.formatAppTag(null, 19740L), "app=(19740)");
        expectStr("formatAppTag neither", CrashBits.formatAppTag(null, 0L), "");
        expectStr("formatAppTag filtered empty", CrashBits.formatAppTag("- /!@", 0L), "");
        expectStr("formatAppTag strips invalid chars", CrashBits.formatAppTag("0.1.19740-beta+1/用户", 19740L),
                "app=0.1.19740beta1(19740)");
        expectStr("formatAppTag truncates version 24 and build 16",
                CrashBits.formatAppTag("12345678901234567890123456789", 123456789012345678L),
                "app=123456789012345678901234(1234567890123456)");
        byte[] maxTag = utf8(CrashBits.formatAppTag("1" + "a".repeat(39), Long.MAX_VALUE));
        expectBool("formatAppTag max <= 47 bytes", maxTag.length <= 47, true);
        expectStr("parseAppTag accepts formatted max", CrashBits.parseAppTag(maxTag),
                "app=1" + "a".repeat(23) + "(" + Long.toString(Long.MAX_VALUE).substring(0, 16) + ")");

        // parseAppTag valid and rejected inputs
        expectStr("parseAppTag full", CrashBits.parseAppTag(utf8("app=0.1.19740(19740)")), "app=0.1.19740(19740)");
        expectStr("parseAppTag version only", CrashBits.parseAppTag(utf8("app=0.1.19740_rc1")), "app=0.1.19740_rc1");
        expectStr("parseAppTag build only", CrashBits.parseAppTag(utf8("app=(19740)")), "app=(19740)");
        expectStr("parseAppTag alpha build rejected", CrashBits.parseAppTag(utf8("app=1.2.3(dev_4)")), "");
        expectStr("parseAppTag example name dev build rejected",
                CrashBits.parseAppTag(utf8("app=example.name(dev_4)")), "");
        expectStr("parseAppTag alpha-leading version rejected", CrashBits.parseAppTag(utf8("app=a.1.2(1)")), "");
        expectStr("parseAppTag alpha-leading version only rejected", CrashBits.parseAppTag(utf8("app=a.1.2")), "");
        expectStr("parseAppTag mixed build rejected", CrashBits.parseAppTag(utf8("app=0.1.1(12a)")), "");
        expectStr("parseAppTag max alpha-leading rejected",
                CrashBits.parseAppTag(utf8("app=" + "a".repeat(24) + "(1)")), "");
        expectStr("parseAppTag null", CrashBits.parseAppTag(null), "");
        expectStr("parseAppTag empty", CrashBits.parseAppTag(new byte[0]), "");
        expectStr("parseAppTag > 128 bytes", CrashBits.parseAppTag(utf8("app=" + "1".repeat(125))), "");
        expectStr("parseAppTag missing prefix", CrashBits.parseAppTag(utf8("ver=0.1.1(1)")), "");
        expectStr("parseAppTag empty value", CrashBits.parseAppTag(utf8("app=")), "");
        expectStr("parseAppTag empty parens", CrashBits.parseAppTag(utf8("app=()")), "");
        expectStr("parseAppTag empty build parens", CrashBits.parseAppTag(utf8("app=0.1.1()")), "");
        expectStr("parseAppTag unclosed paren", CrashBits.parseAppTag(utf8("app=0.1.1(1")), "");
        expectStr("parseAppTag stray close paren", CrashBits.parseAppTag(utf8("app=0.1.1)")), "");
        expectStr("parseAppTag double parens", CrashBits.parseAppTag(utf8("app=0.1.1(1)(2)")), "");
        expectStr("parseAppTag trailing garbage", CrashBits.parseAppTag(utf8("app=0.1.1(1)x")), "");
        expectStr("parseAppTag trailing newline", CrashBits.parseAppTag(utf8("app=0.1.1(1)\n")), "");
        expectStr("parseAppTag leading space", CrashBits.parseAppTag(utf8(" app=0.1.1(1)")), "");
        expectStr("parseAppTag inner space", CrashBits.parseAppTag(utf8("app=0.1.1 (1)")), "");
        expectStr("parseAppTag hyphen rejected", CrashBits.parseAppTag(utf8("app=0.1.1-beta(1)")), "");
        expectStr("parseAppTag slash injection rejected", CrashBits.parseAppTag(utf8("app=0.1/path(1)")), "");
        expectStr("parseAppTag nul rejected", CrashBits.parseAppTag(utf8("app=0.1.1(1\0)")), "");
        expectStr("parseAppTag non-ASCII rejected", CrashBits.parseAppTag(utf8("app=0.1.1(林)")), "");
        expectStr("parseAppTag version 25 rejected", CrashBits.parseAppTag(utf8("app=" + "1".repeat(25) + "(1)")), "");
        expectStr("parseAppTag build 17 rejected", CrashBits.parseAppTag(utf8("app=1(" + "1".repeat(17) + ")")), "");
        expectStr("parseAppTag invalid raw UTF-8 rejected",
                CrashBits.parseAppTag(new byte[] {'a', 'p', 'p', '=', (byte) 0xFF}), "");
        expectStr("parseAppTag embedded tag rejected", CrashBits.parseAppTag(utf8("reason=anr app=0.1.1(1)")), "");

        // reasonName allowlist
        expectStr("reasonName crash", CrashBits.reasonName(CrashBits.REASON_CRASH), "crash");
        expectStr("reasonName crash_native", CrashBits.reasonName(CrashBits.REASON_CRASH_NATIVE), "crash_native");
        expectStr("reasonName anr", CrashBits.reasonName(CrashBits.REASON_ANR), "anr");
        expectStr("reasonName low_memory", CrashBits.reasonName(CrashBits.REASON_LOW_MEMORY), "low_memory");
        expectStr("reasonName excessive_resource",
                CrashBits.reasonName(CrashBits.REASON_EXCESSIVE_RESOURCE_USAGE), "excessive_resource");
        expectStr("reasonName signaled", CrashBits.reasonName(CrashBits.REASON_SIGNALED), "signaled");
        expectStr("reasonName init_failure",
                CrashBits.reasonName(CrashBits.REASON_INITIALIZATION_FAILURE), "init_failure");
        expectStr("reasonName dependency_died",
                CrashBits.reasonName(CrashBits.REASON_DEPENDENCY_DIED), "dependency_died");
        expectStr("reasonName other", CrashBits.reasonName(CrashBits.REASON_OTHER), "other");
        expectStr("reasonName memory_limiter",
                CrashBits.reasonName(CrashBits.REASON_MEMORY_LIMITER), "memory_limiter");
        expectStr("reasonName unknown", CrashBits.reasonName(CrashBits.REASON_UNKNOWN), "");
        expectStr("reasonName exit_self", CrashBits.reasonName(CrashBits.REASON_EXIT_SELF), "");
        expectStr("reasonName user_requested", CrashBits.reasonName(CrashBits.REASON_USER_REQUESTED), "");
        expectStr("reasonName freezer", CrashBits.reasonName(CrashBits.REASON_FREEZER), "");
        expectStr("reasonName future", CrashBits.reasonName(99), "");

        // formatExitDetail
        byte[] appTag = utf8(CrashBits.formatAppTag("0.1.19740", 19740L));
        expectStr("formatExitDetail native crash full",
                CrashBits.formatExitDetail(CrashBits.REASON_CRASH_NATIVE, 11, 100, 122880L, 262144L, appTag),
                "reason=crash_native sig=11 imp=100 rss_mb=256 pss_mb=120 app=0.1.19740(19740)");
        expectStr("formatExitDetail signaled includes sig",
                CrashBits.formatExitDetail(CrashBits.REASON_SIGNALED, 9, 200, 0L, 0L, appTag),
                "reason=signaled sig=9 imp=200 app=0.1.19740(19740)");
        expectStr("formatExitDetail java crash omits sig",
                CrashBits.formatExitDetail(CrashBits.REASON_CRASH, 1, 100, 1024L, 2048L, appTag),
                "reason=crash imp=100 rss_mb=2 pss_mb=1 app=0.1.19740(19740)");
        expectStr("formatExitDetail anr drops invalid summary",
                CrashBits.formatExitDetail(CrashBits.REASON_ANR, 6, 100, 512L, 0L, utf8("lin@example.com")),
                "reason=anr imp=100 pss_mb=0");
        expectStr("formatExitDetail non-positive fields omitted",
                CrashBits.formatExitDetail(CrashBits.REASON_LOW_MEMORY, 0, 0, 0L, -1L, null),
                "reason=low_memory");
        expectStr("formatExitDetail disallowed reason empty",
                CrashBits.formatExitDetail(CrashBits.REASON_USER_REQUESTED, 0, 100, 1024L, 2048L, appTag),
                "");
        expectStr("formatExitDetail memory_limiter omits sig",
                CrashBits.formatExitDetail(CrashBits.REASON_MEMORY_LIMITER, 9, 100, 102400L, 204800L, appTag),
                "reason=memory_limiter imp=100 rss_mb=200 pss_mb=100 app=0.1.19740(19740)");

        // explicit crash priority over generic killed-in-sight reasons (P2-4)
        expectBool("explicit REASON_CRASH", CrashBits.isExplicitCrashReason(CrashBits.REASON_CRASH), true);
        expectBool("explicit REASON_CRASH_NATIVE",
                CrashBits.isExplicitCrashReason(CrashBits.REASON_CRASH_NATIVE), true);
        for (int r : new int[] {
                CrashBits.REASON_SIGNALED,
                CrashBits.REASON_INITIALIZATION_FAILURE,
                CrashBits.REASON_DEPENDENCY_DIED,
                CrashBits.REASON_OTHER,
                CrashBits.REASON_ANR,
                CrashBits.REASON_LOW_MEMORY,
                CrashBits.REASON_MEMORY_LIMITER
        }) {
            expectBool("non-explicit reason " + r, CrashBits.isExplicitCrashReason(r), false);
        }
        expectBool("older crash replaces newer signaled",
                CrashBits.shouldReplaceCrashDetail(false, 2000L, CrashBits.REASON_CRASH, 1000L), true);
        expectBool("newer signaled does not replace older crash",
                CrashBits.shouldReplaceCrashDetail(true, 1000L, CrashBits.REASON_SIGNALED, 2000L), false);
        expectBool("newer other does not replace older crash_native",
                CrashBits.shouldReplaceCrashDetail(true, 1000L, CrashBits.REASON_OTHER, 3000L), false);
        expectBool("newer crash_native replaces older crash",
                CrashBits.shouldReplaceCrashDetail(true, 1000L, CrashBits.REASON_CRASH_NATIVE, 1500L), true);
        expectBool("older crash does not replace newer crash_native",
                CrashBits.shouldReplaceCrashDetail(true, 1500L, CrashBits.REASON_CRASH, 1200L), false);
        expectBool("newer generic replaces older generic",
                CrashBits.shouldReplaceCrashDetail(false, 1000L, CrashBits.REASON_OTHER, 2000L), true);
        expectBool("older generic does not replace newer generic",
                CrashBits.shouldReplaceCrashDetail(false, 2000L, CrashBits.REASON_SIGNALED, 1000L), false);

        // native panic provenance matching (P1)
        long t0 = 1_700_000_000_000L;
        String appA = "app=0.1.19744(19744)";
        String appB = "app=0.1.19745(19745)";
        CrashBits.NativeExit exitA = new CrashBits.NativeExit(t0 + 500L, appA, "detail-A");
        CrashBits.NativeExit exitB = new CrashBits.NativeExit(t0 + 100L, appB, "detail-B");
        CrashBits.NativeExit exitNoApp = new CrashBits.NativeExit(t0, "", "detail-noapp");
        CrashBits.NativeExit exitNullApp = new CrashBits.NativeExit(t0, null, "detail-nullapp");
        CrashBits.NativeExit exitEarlyOut = new CrashBits.NativeExit(t0 - 2_001L, appA, "detail-early-out");
        CrashBits.NativeExit exitEarlyEdge = new CrashBits.NativeExit(t0 - 2_000L, appA, "detail-early-edge");
        CrashBits.NativeExit exitLateOut = new CrashBits.NativeExit(t0 + 60_001L, appA, "detail-late-out");
        CrashBits.NativeExit exitLateEdge = new CrashBits.NativeExit(t0 + 60_000L, appA, "detail-late-edge");
        CrashBits.NativeExit exitTieNeg = new CrashBits.NativeExit(t0 - 500L, appA, "detail-tie-neg");
        CrashBits.NativeExit exitTiePos = new CrashBits.NativeExit(t0 + 500L, appA, "detail-tie-pos");
        CrashBits.NativeExit exitNear = new CrashBits.NativeExit(t0 + 100L, appA, "detail-near");

        Map<Integer, List<CrashBits.NativeExit>> byPid = new HashMap<>();
        byPid.put(1001, Arrays.asList(exitB, exitA));
        expectStr("match A/B picks A",
                CrashBits.matchNativeExit(byPid, "1001," + t0 + "," + appA), "detail-A");
        byPid.put(1001, Arrays.asList(exitA, exitB));
        expectStr("match B/A order picks A",
                CrashBits.matchNativeExit(byPid, "1001," + t0 + "," + appA), "detail-A");
        byPid.put(1001, Collections.singletonList(exitB));
        expectStr("match B-only rejects A",
                CrashBits.matchNativeExit(byPid, "1001," + t0 + "," + appA), null);
        byPid.put(1001, Arrays.asList(exitNoApp, exitNullApp));
        expectStr("match rejects missing app=",
                CrashBits.matchNativeExit(byPid, "1001," + t0 + "," + appA), null);
        byPid.put(1001, Arrays.asList(exitEarlyOut, exitLateOut));
        expectStr("match rejects out-of-window exits",
                CrashBits.matchNativeExit(byPid, "1001," + t0 + "," + appA), null);
        byPid.put(1001, Collections.singletonList(exitEarlyEdge));
        expectStr("match accepts -2000ms edge",
                CrashBits.matchNativeExit(byPid, "1001," + t0 + "," + appA), "detail-early-edge");
        byPid.put(1001, Collections.singletonList(exitLateEdge));
        expectStr("match accepts +60000ms edge",
                CrashBits.matchNativeExit(byPid, "1001," + t0 + "," + appA), "detail-late-edge");
        byPid.put(1001, Arrays.asList(exitLateEdge, exitNear, exitEarlyEdge));
        expectStr("match picks closest delta",
                CrashBits.matchNativeExit(byPid, "1001," + t0 + "," + appA), "detail-near");
        byPid.put(1001, Arrays.asList(exitTieNeg, exitTiePos));
        expectStr("match tie-break prefers >= mtime (neg then pos)",
                CrashBits.matchNativeExit(byPid, "1001," + t0 + "," + appA), "detail-tie-pos");
        byPid.put(1001, Arrays.asList(exitTiePos, exitTieNeg));
        expectStr("match tie-break prefers >= mtime (pos then neg)",
                CrashBits.matchNativeExit(byPid, "1001," + t0 + "," + appA), "detail-tie-pos");
        byPid.put(1001, Collections.singletonList(new CrashBits.NativeExit(1L, appA, "detail-min")));
        expectStr("match overflow-safe near 1",
                CrashBits.matchNativeExit(byPid, "1001,1," + appA), "detail-min");
        byPid.put(1001, Collections.singletonList(
                new CrashBits.NativeExit(Long.MAX_VALUE - 1L, appA, "detail-max")));
        expectStr("match overflow-safe near Long.MAX_VALUE",
                CrashBits.matchNativeExit(byPid, "1001," + (Long.MAX_VALUE - 1L) + "," + appA), "detail-max");

        byPid.put(1001, Collections.singletonList(exitA));
        for (String badSpec : new String[] {
                "",
                "0",
                "1001," + t0,
                "1001,0," + appA,
                "1001,-5," + appA,
                "0," + t0 + "," + appA,
                "1001," + t0 + ",app=example.name(dev_4)",
                "1001," + t0 + "," + appA + ",extra",
                "abc," + t0 + "," + appA,
                "99999999999999999999," + t0 + "," + appA,
                "1001,99999999999999999999," + appA,
                "1002," + t0 + "," + appA
        }) {
            expectStr("match rejects invalid/unmatched spec: " + badSpec,
                    CrashBits.matchNativeExit(byPid, badSpec), null);
        }

        if (failed > 0) {
            System.err.println("CrashBitsTest: " + failed + " failed");
            System.exit(1);
        }
        System.out.println("CrashBitsTest: OK");
    }
}
