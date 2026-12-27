package dev.mbui;

import java.util.Arrays;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Regression checks for watched-chat notification text. */
public final class LiveWatchTextTest {
    private int failed;

    private void expect(String name, String got, String want) {
        if (!want.equals(got)) {
            System.err.println("FAIL " + name + ": " + got + " (expected " + want + ")");
            failed++;
        }
    }

    public static void main(String[] args) {
        // Desktop reference only. On Android call check(LiveWatchGraphemes::atOrBefore).
        Pattern grapheme = Pattern.compile("\\X");
        new LiveWatchTextTest().check((text, limit) -> {
            Matcher clusters = grapheme.matcher(text);
            int end = 0;
            while (clusters.find() && clusters.end() <= limit) end = clusters.end();
            return end;
        });
        System.out.println("LiveWatchTextTest: ok");
    }

    void check(LiveWatchSnapshot.GraphemeBoundary boundary) {
        LiveWatchSnapshot projection = new LiveWatchSnapshot(boundary);
        // The flag starts at code point 119. The first half alone is not the country shown in the message.
        String lead = "On Friday we will ship the updated app to the selected markets after the last review. "
                + "The first region on the list is ";
        String message = lead + "🇯🇵 followed by 🇨🇦.";
        String title = "Release 👩‍💻";
        LiveWatchSnapshot.WatchSnap snap = new LiveWatchSnapshot.WatchSnap(
                true, true, true, true, title, "", "", "", "", message, false, 2, 0, "", "");
        LiveWatchSnapshot.CardModel card = projection.build(
                new LiveWatchSnapshot.Target("work/station", "chat", "", 1), snap, 0, 1, true,
                Map.of("android-misc.liveWatch.newMessage", "{text}"));
        expect("title", card.title, title);
        expect("collapsed flag", card.body, lead + "…");
        expect("expanded flag", card.bigText, message);

        char[] letters = new char[318];
        Arrays.fill(letters, 'a');
        String prefix = new String(letters, 0, 118);
        expect("combining accent", projection.clip(prefix + "e\u0301nd", 120), prefix + "…");
        expect("skin tone", projection.clip(prefix + "👍🏽 ok", 120), prefix + "…");
        expect("joined emoji", projection.clip(prefix + "👩‍💻 ok", 120), prefix + "…");
        expect("whole emoji", projection.clip(prefix + "😀 ok", 120), prefix + "😀…");
        expect("exact fit", projection.clip(prefix + "e\u0301", 120), prefix + "e\u0301");
        expect("multiline", projection.clip("  first\nsecond\rthird  ", 120), "first second third");
        String expandedPrefix = new String(letters);
        expect("expanded limit", projection.clip(expandedPrefix + "e\u0301nd", 320), expandedPrefix + "…");

        String fit = new String(letters, 0, 117) + "🇯🇵";
        expect("cluster at limit", projection.clip(fit + " ok", 120), fit + "…");
        char[] marks = new char[119];
        Arrays.fill(marks, '\u0301');
        expect("oversize first cluster", projection.clip("e" + new String(marks) + "x", 120), "…");
        if (failed != 0) throw new AssertionError(failed + " text checks failed");
    }
}
