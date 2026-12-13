package dev.mbui;

/**
 * dev.mbui.ExitReasons on a plain JVM (pion/app/scripts/check-android-java.py compiles and runs it beside the app's
 * file, never into the APK): every reason Android gives, each crash and outside signal, in sight and behind.
 */
public final class ExitReasonsTest {
    private static int failed;

    private static void expect(String what, int got, int want) {
        if (got != want) {
            System.err.println("FAIL " + what + ": " + got + " (expected " + want + ")");
            failed++;
        }
    }

    private static int of(int reason) {
        return ExitReasons.classifyExitInfo(reason, 0, ExitReasons.IMPORTANCE_FOREGROUND);
    }

    public static void main(String[] args) {
        final int u = ExitReasons.UNKNOWN, c = ExitReasons.CLEAN, x = ExitReasons.CRASH;
        // a crash, an ANR, a start that failed: a crash, wherever the app was
        for (int r : new int[] {4, 5, 6, 7}) {
            expect("reason " + r + " in front", of(r), x);
            expect("reason " + r + " behind", ExitReasons.classifyExitInfo(r, 0, 400), x);
        }
        // swiped away, force-stopped, ended itself, the system's own reasons: clean
        for (int r : new int[] {1, 8, 10, 11, 12, 13, 14, 15, 16}) expect("reason " + r, of(r), c);
        // killed by a signal: the crash signals a crash, the outside ones clean, any other unknown
        for (int s : new int[] {4, 5, 6, 7, 8, 11, 31}) expect("signal " + s, ExitReasons.classifyExitInfo(2, s, 100), x);
        for (int s : new int[] {1, 2, 9, 15}) expect("signal " + s, ExitReasons.classifyExitInfo(2, s, 100), c);
        for (int s : new int[] {0, 3, 10, 12, 13, 14, 17, 19, 30, 64}) {
            expect("signal " + s, ExitReasons.classifyExitInfo(2, s, 100), u);
        }
        // out of memory or over its resources: unknown in sight (counted), clean behind
        for (int r : new int[] {3, 9}) {
            expect("reason " + r + " foreground", ExitReasons.classifyExitInfo(r, 0, 100), u);
            expect("reason " + r + " visible", ExitReasons.classifyExitInfo(r, 0, 200), u);
            for (int imp : new int[] {125, 230, 300, 325, 350, 400, 1000}) {
                expect("reason " + r + " importance " + imp, ExitReasons.classifyExitInfo(r, 0, imp), c);
            }
        }
        // none given, or one newer than this: unknown
        for (int r : new int[] {0, 17, 99, -1}) expect("reason " + r, of(r), u);
        // the numbers the switch reads (core_mode_switch.h's core_mode_prev_exit)
        expect("UNKNOWN", u, 0);
        expect("CLEAN", c, 1);
        expect("CRASH", x, 2);
        if (failed > 0) {
            System.err.println("ExitReasonsTest: " + failed + " failed");
            System.exit(1);
        }
        System.out.println("ExitReasonsTest: all cases passed");
    }
}
