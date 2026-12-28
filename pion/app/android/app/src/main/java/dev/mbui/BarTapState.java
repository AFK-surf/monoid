package dev.mbui;

/**
 * Stateless helper that resolves a bar-switch tap timestamp from the input event time (uptime ms, {@code CLOCK_MONOTONIC})
 * carried synchronously by the triggering touch/pointer callback ({@code hostapi::event_time()}).
 *
 * <p>Plain Java with no {@code android.*} imports and no mutable global state so
 * {@code android/test/BarTapStateTest.java} runs directly on a plain JVM.
 */
final class BarTapState {
    /** Maximum delay between a triggering finger lift and the resulting {@code placed} call (1000 ms). */
    static final long TAP_WINDOW_NS = 1_000_000_000L;
    /** Largest event timestamp in ms that converts to {@code long} nanoseconds without overflow. */
    static final long MAX_EVENT_MS = Long.MAX_VALUE / 1_000_000L;

    private BarTapState() {}

    /** Reconstructs a 64-bit event timestamp (ms) from signed 32-bit high and low words without sign-extending {@code lo}. */
    static long unpackEventMs(int hi, int lo) {
        return (((long) hi) << 32) | (lo & 0xFFFFFFFFL);
    }

    /**
     * Converts {@code eventMs} (monotonic uptime ms) to nanoseconds when it is positive, cannot overflow, and lies
     * within {@link #TAP_WINDOW_NS} before or at {@code nowNs}; otherwise returns {@code 0L} (non-touch or expired).
     */
    static long resolveTapNs(long nowNs, long eventMs) {
        if (eventMs <= 0L || eventMs > MAX_EVENT_MS) {
            return 0L;
        }
        long upNs = eventMs * 1_000_000L;
        if (nowNs < upNs || nowNs - upNs > TAP_WINDOW_NS) {
            return 0L;
        }
        return upNs;
    }

    /** Convenience overload unpacking the event timestamp from signed 32-bit {@code hi}/{@code lo} words. */
    static long resolveTapNs(long nowNs, int hi, int lo) {
        return resolveTapNs(nowNs, unpackEventMs(hi, lo));
    }
}
