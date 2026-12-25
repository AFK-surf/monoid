package dev.mbui;

/** Plain-JVM test of {@link HandoverPeers} (compiled and run with {@code javac} + {@code java}, never into the APK). */
public final class HandoverPeersTest {
    private static int failed;

    private static void expect(String what, Object got, Object want) {
        if (!got.equals(want)) {
            System.err.println("FAIL " + what + ": " + got + " (expected " + want + ")");
            failed++;
        }
    }

    public static void main(String[] args) {
        byte[] ours = {1, 2, 3};
        byte[] second = {4, 5};
        byte[] other = {1, 2, 4};
        String still = "fail.still.android";
        String monoid = "build.monoid.android";
        expect("beside still.fail", HandoverPeers.beside(still), monoid);
        expect("beside monoid", HandoverPeers.beside(monoid), still);
        expect("beside the beta", HandoverPeers.beside(still + ".beta"), monoid + ".beta");
        expect("beside monoid's beta", HandoverPeers.beside(monoid + ".beta"), still + ".beta");
        for (String none : new String[] {"", "fail.still.mbui", still + ".dev", "com.example"}) {
            expect("none beside " + none, HandoverPeers.beside(none), "");
        }
        expect("monoid", HandoverPeers.is(still, new byte[][] {ours}, monoid, new byte[][] {ours}), true);
        expect("still.fail", HandoverPeers.is(monoid, new byte[][] {ours}, still, new byte[][] {ours}), true);
        // (an impostor under the very name)
        expect("signed by another", HandoverPeers.is(still, new byte[][] {ours}, monoid, new byte[][] {other}), false);
        expect("signed by another too", HandoverPeers.is(still, new byte[][] {ours}, monoid, new byte[][] {ours, other}), false);
        expect("our certificate twice", HandoverPeers.is(still, new byte[][] {ours, second}, monoid, new byte[][] {ours, ours}), false);
        expect("both, in another order", HandoverPeers.is(still, new byte[][] {ours, second}, monoid, new byte[][] {second, ours}), true);
        // (our own signature under another name, the other channel's app, this app itself)
        expect("another name", HandoverPeers.is(still, new byte[][] {ours}, "build.monoid.androi", new byte[][] {ours}), false);
        expect("the other channel", HandoverPeers.is(still, new byte[][] {ours}, monoid + ".beta", new byte[][] {ours}), false);
        expect("itself", HandoverPeers.is(still, new byte[][] {ours}, still, new byte[][] {ours}), false);
        expect("no name", HandoverPeers.is(still, new byte[][] {ours}, null, new byte[][] {ours}), false);
        expect("a build beside none", HandoverPeers.is("com.example", new byte[][] {ours}, "", new byte[][] {ours}), false);
        // (certificates that could not be read)
        expect("none of theirs", HandoverPeers.is(still, new byte[][] {ours}, monoid, null), false);
        expect("none of ours", HandoverPeers.is(still, new byte[0][], monoid, new byte[0][]), false);
        expect("an empty one", HandoverPeers.is(still, new byte[][] {{}}, monoid, new byte[][] {{}}), false);
        if (failed > 0) System.exit(1);
        System.out.println("HandoverPeersTest: ok");
    }
}
