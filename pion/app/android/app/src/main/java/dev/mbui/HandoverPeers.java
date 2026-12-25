package dev.mbui;

import java.util.Arrays;

/**
 * Whose app may take part in going on in monoid with still.fail's account ({@link Handover}): the other product's app of
 * this one's channel, by its exact package, signed by the very certificates this app is. Plain Java, tested off a phone
 * (android/test/HandoverPeersTest.java).
 */
final class HandoverPeers {
    private HandoverPeers() {}

    private static final String[][] PAIRS = {
        {"fail.still.android", "build.monoid.android"},
        {"fail.still.android.beta", "build.monoid.android.beta"},
    };

    /** The other product's package beside {@code pkg}, "" where it has none (a preview, a debug build). */
    static String beside(String pkg) {
        for (String[] p : PAIRS) {
            if (p[0].equals(pkg)) return p[1];
            if (p[1].equals(pkg)) return p[0];
        }
        return "";
    }

    /**
     * Whether {@code who}, signed by {@code theirs}, is that app of {@code me}, signed by {@code mine}: the same
     * certificates, all of them, in whatever order. None on either side is nobody.
     */
    static boolean is(String me, byte[][] mine, String who, byte[][] theirs) {
        if (who == null || who.isEmpty() || !who.equals(beside(me))) return false;
        if (mine == null || theirs == null || mine.length == 0 || mine.length != theirs.length) return false;
        boolean[] met = new boolean[theirs.length];
        for (byte[] m : mine) {
            int at = -1;
            for (int i = 0; i < theirs.length && at < 0; i++) {
                if (!met[i] && m != null && m.length > 0 && Arrays.equals(m, theirs[i])) at = i;
            }
            if (at < 0) return false;
            met[at] = true;
        }
        return true;
    }
}
