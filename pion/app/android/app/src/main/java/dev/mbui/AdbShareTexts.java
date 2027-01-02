package dev.mbui;

import java.util.Map;

/**
 * Pure-Java localized text resolution and English fallbacks for 共享调试 notifications (AdbShare.java).
 * Holds no {@code android.*} imports so {@code android/test/AdbShareTextsTest.java} runs directly on a plain JVM.
 */
final class AdbShareTexts {
    private AdbShareTexts() {}

    /** Whether {@code value} is a real localized string: not blank, not an untranslated catalog key. */
    static boolean usable(String key, String value) {
        if (value == null) return false;
        String trimmed = value.trim();
        if (trimmed.isEmpty()) return false;
        if (key != null && trimmed.equals(key)) return false;
        return !trimmed.startsWith("android-misc.");
    }

    /** Stores {@code value} for {@code key} when usable, returning whether {@code texts} changed. */
    static boolean putUsable(Map<String, String> texts, String key, String value, boolean overwrite) {
        if (key == null || key.isEmpty() || !usable(key, value)) return false;
        if (!overwrite && texts.containsKey(key)) return false;
        String prev = texts.put(key, value);
        return !value.equals(prev);
    }

    /** Formats {@code key} from {@code texts}, falling back to English before the first sync, never raw keys. */
    static String format(Map<String, String> texts, String key, String... vars) {
        String s = texts == null ? null : texts.get(key);
        if (!usable(key, s)) s = fallback(key);
        for (int i = 0; i + 1 < vars.length; i += 2) {
            s = s.replace("{" + vars[i] + "}", vars[i + 1]);
        }
        return s;
    }

    /** English fallback for before the app's first {@code adb.texts} sync (matches client/i18n/catalog/en/android-misc.json). */
    static String fallback(String key) {
        if (key == null) return "";
        switch (key) {
            case "android-misc.adb.title": return "Debug sharing";
            case "android-misc.adb.notify.title": return "Sharing debugging with {name}";
            case "android-misc.adb.notify.chats": return "Debugging shared with {n} chats";
            case "android-misc.adb.notify.on": return "Debug sharing is on";
            case "android-misc.adb.notify.idle": return "No chats are using it";
            case "android-misc.adb.notify.screen": return "\u201c{title}\u201d is using a virtual screen in the background";
            case "android-misc.adb.notify.screens": return "{n} chats are using virtual screens in the background";
            case "android-misc.adb.stop": return "Stop";
            case "android-misc.adb.turnOff": return "Turn off debug sharing";
            case "android-misc.adb.pair.channel": return "Pairing code";
            case "android-misc.adb.code": return "6-digit pairing code";
            case "android-misc.adb.pair.ask": return "Pairing code";
            case "android-misc.adb.typeCode": return "Enter the 6-digit code from the pairing dialog, without leaving Settings";
            case "android-misc.adb.enterCode": return "Enter code";
            case "android-misc.adb.connecting": return "Connecting to station";
            case "android-misc.adb.connected": return "Agents can use adb";
            case "android-misc.adb.connected.left": return "Agents can use adb \u00b7 {n} min left";
            case "android-misc.adb.notPaired": return "Not paired: in Wireless debugging, tap \u201cPair device with pairing code\u201d";
            case "android-misc.adb.pair.popped": return "Enter the 6-digit code from the pairing dialog in the notification";
            case "android-misc.adb.off": return "Wireless debugging is off";
            case "android-misc.adb.attaching": return "Connecting adb";
            case "android-misc.adb.pairing": return "Pairing";
            case "android-misc.adb.paired": return "Paired";
            case "android-misc.adb.pairFailed": return "Couldn't pair: {error}";
            case "android-misc.adb.shareFailed": return "Couldn't share: {error}";
            default: return key;
        }
    }
}
