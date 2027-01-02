package dev.mbui;

import java.util.HashMap;
import java.util.Map;

/** Plain-JVM checks for AdbShare notification text filtering, English fallback, and placeholder substitution. */
public final class AdbShareTextsTest {
    private static final String[] ALL_KEYS = {
        "android-misc.adb.title",
        "android-misc.adb.notify.title",
        "android-misc.adb.notify.chats",
        "android-misc.adb.notify.on",
        "android-misc.adb.notify.idle",
        "android-misc.adb.notify.screen",
        "android-misc.adb.notify.screens",
        "android-misc.adb.stop",
        "android-misc.adb.turnOff",
        "android-misc.adb.pair.channel",
        "android-misc.adb.code",
        "android-misc.adb.pair.ask",
        "android-misc.adb.typeCode",
        "android-misc.adb.enterCode",
        "android-misc.adb.connecting",
        "android-misc.adb.connected",
        "android-misc.adb.connected.left",
        "android-misc.adb.notPaired",
        "android-misc.adb.pair.popped",
        "android-misc.adb.off",
        "android-misc.adb.attaching",
        "android-misc.adb.pairing",
        "android-misc.adb.paired",
        "android-misc.adb.pairFailed",
        "android-misc.adb.shareFailed",
    };

    private int failed;

    private void expect(String name, String got, String want) {
        if (!want.equals(got)) {
            System.err.println("FAIL " + name + ": got " + got + " (expected " + want + ")");
            failed++;
        }
    }

    private void expectBool(String name, boolean got, boolean want) {
        if (got != want) {
            System.err.println("FAIL " + name + ": got " + got + " (expected " + want + ")");
            failed++;
        }
    }

    public static void main(String[] args) {
        new AdbShareTextsTest().run();
        System.out.println("AdbShareTextsTest: ok");
    }

    private void run() {
        Map<String, String> empty = new HashMap<>();
        // Every notification key has a real English fallback before the first adb.texts sync.
        for (String key : ALL_KEYS) {
            String fb = AdbShareTexts.format(empty, key);
            if (fb == null || fb.trim().isEmpty() || fb.equals(key) || fb.startsWith("android-misc.")) {
                System.err.println("FAIL fallback for " + key + ": " + fb);
                failed++;
            }
        }
        expect("fallback on", AdbShareTexts.format(empty, "android-misc.adb.notify.on"), "Debug sharing is on");
        expect("fallback idle", AdbShareTexts.format(empty, "android-misc.adb.notify.idle"), "No chats are using it");
        expect("fallback turnOff", AdbShareTexts.format(empty, "android-misc.adb.turnOff"), "Turn off debug sharing");
        expect("fallback chats", AdbShareTexts.format(empty, "android-misc.adb.notify.chats", "n", "2"), "Debugging shared with 2 chats");

        // Poisoned raw keys or blank strings are rejected on ingest and never leak into rendered text.
        Map<String, String> texts = new HashMap<>();
        expectBool("reject raw key", AdbShareTexts.putUsable(texts, "android-misc.adb.notify.on", "android-misc.adb.notify.on", true), false);
        expectBool("reject foreign key", AdbShareTexts.putUsable(texts, "android-misc.adb.notify.idle", "android-misc.other.key", true), false);
        expectBool("reject blank", AdbShareTexts.putUsable(texts, "android-misc.adb.turnOff", "   ", true), false);
        expectBool("empty after poisoned ingest", texts.isEmpty(), true);

        // Even if a map somehow already holds a raw key, format still falls back cleanly.
        Map<String, String> poisoned = new HashMap<>();
        poisoned.put("android-misc.adb.notify.on", "android-misc.adb.notify.on");
        expect("format guards raw key", AdbShareTexts.format(poisoned, "android-misc.adb.notify.on"), "Debug sharing is on");

        // Localized strings replace fallbacks, preserve placeholders, and respect overwrite flag.
        expectBool("accept zh on", AdbShareTexts.putUsable(texts, "android-misc.adb.notify.on", "\u5171\u4eab\u8c03\u8bd5\u5df2\u5f00\u542f", true), true);
        expectBool("accept zh chats", AdbShareTexts.putUsable(texts, "android-misc.adb.notify.chats", "\u5df2\u5411 {n} \u4e2a\u5bf9\u8bdd\u5171\u4eab\u8c03\u8bd5", true), true);
        expect("zh on", AdbShareTexts.format(texts, "android-misc.adb.notify.on"), "\u5171\u4eab\u8c03\u8bd5\u5df2\u5f00\u542f");
        expect("zh chats", AdbShareTexts.format(texts, "android-misc.adb.notify.chats", "n", "3"), "\u5df2\u5411 3 \u4e2a\u5bf9\u8bdd\u5171\u4eab\u8c03\u8bd5");

        // Restore with overwrite=false keeps live synced values; language switch with overwrite=true replaces them.
        expectBool("no overwrite on restore", AdbShareTexts.putUsable(texts, "android-misc.adb.notify.on", "Debug sharing is on", false), false);
        expect("kept zh", AdbShareTexts.format(texts, "android-misc.adb.notify.on"), "\u5171\u4eab\u8c03\u8bd5\u5df2\u5f00\u542f");
        expectBool("overwrite on lang switch", AdbShareTexts.putUsable(texts, "android-misc.adb.notify.on", "Debug sharing is on", true), true);
        expect("switched en", AdbShareTexts.format(texts, "android-misc.adb.notify.on"), "Debug sharing is on");

        if (failed != 0) throw new AssertionError(failed + " AdbShareTexts checks failed");
    }
}
