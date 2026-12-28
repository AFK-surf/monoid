package dev.mbui;

/**
 * Plain-JVM test of {@link BarTapState} (compiled and run with {@code javac} + {@code java}, never into the APK).
 * Uses independent numeric literals instead of {@link BarTapState}'s constants so accidental window or overflow
 * regressions are caught.
 */
public final class BarTapStateTest {
    private static int failed;

    private static void expect(String what, long got, long want) {
        if (got != want) {
            System.err.println("FAIL " + what + ": " + got + " (expected " + want + ")");
            failed++;
        }
    }

    public static void main(String[] args) {
        long ms = 1_000_000L;

        // 1. Normal 15 ms click returns upNs.
        long clickMs = 5_000L;
        long clickNs = clickMs * ms;
        expect("normal 15ms click", BarTapState.resolveTapNs(clickNs + 15L * ms, clickMs), clickNs);

        // 2. Real 850 ms delayed click (e.g. UI-thread stall while other inputs arrive on main thread) keeps upNs.
        long stallMs = 10_000L;
        long stallNs = stallMs * ms;
        expect("850ms delayed click preserved", BarTapState.resolveTapNs(stallNs + 850_000_000L, stallMs), stallNs);

        // 3. Exact 1000 ms window boundary accepted; 1000 ms + 1 ns rejected.
        long boundaryMs = 30_000L;
        long boundaryNs = boundaryMs * ms;
        expect("exact 1000ms boundary accepted", BarTapState.resolveTapNs(boundaryNs + 1_000_000_000L, boundaryMs), boundaryNs);
        expect("1000ms + 1ns rejected", BarTapState.resolveTapNs(boundaryNs + 1_000_000_001L, boundaryMs), 0L);

        // 4. Non-touch (0, 0), negative (-1, -1), and clock regression (nowNs < upNs) return 0L.
        expect("no touch (0, 0)", BarTapState.resolveTapNs(boundaryNs + 10L * ms, 0, 0), 0L);
        expect("negative (-1, -1)", BarTapState.resolveTapNs(boundaryNs + 10L * ms, -1, -1), 0L);
        expect("negative event ms", BarTapState.resolveTapNs(boundaryNs + 10L * ms, -5L), 0L);
        expect("clock regression", BarTapState.resolveTapNs(boundaryNs - 1L, boundaryMs), 0L);

        // 5. High-bit lo (> 2^31 ms) must not sign-extend during unpacking.
        long highBitLoMs = 3_000_000_000L;
        int highBitHi = 0;
        int highBitLo = -1_294_967_296;
        expect("unpack >2^31 ms", BarTapState.unpackEventMs(highBitHi, highBitLo), highBitLoMs);
        expect("resolve >2^31 ms", BarTapState.resolveTapNs(highBitLoMs * ms + 25L * ms, highBitHi, highBitLo), highBitLoMs * ms);

        // 6. > 2^32 ms round-trips accurately across hi and lo.
        long wideMs = 5_000_000_000L;
        int wideHi = 1;
        int wideLo = 705_032_704;
        expect("unpack >2^32 ms", BarTapState.unpackEventMs(wideHi, wideLo), wideMs);
        expect("resolve >2^32 ms", BarTapState.resolveTapNs(wideMs * ms + 40L * ms, wideHi, wideLo), wideMs * ms);

        // 7. Overflow guard around Long.MAX_VALUE / 1_000_000L (9_223_372_036_854L).
        long maxMs = 9_223_372_036_854L;
        long maxNs = maxMs * ms;
        expect("MAX_EVENT_MS accepted", BarTapState.resolveTapNs(maxNs, maxMs), maxNs);
        expect("MAX_EVENT_MS + 1 rejected without overflow", BarTapState.resolveTapNs(maxNs, maxMs + 1L), 0L);

        if (failed > 0) {
            System.err.println("BarTapStateTest: " + failed + " failed");
            System.exit(1);
        }
        System.out.println("BarTapStateTest: ok");
    }
}
