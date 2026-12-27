package dev.mbui;

import android.icu.text.BreakIterator;

final class LiveWatchGraphemes {
    private LiveWatchGraphemes() {}

    static int atOrBefore(String text, int limit) {
        BreakIterator chars = BreakIterator.getCharacterInstance();
        chars.setText(text);
        // preceding() is strictly before the offset, even when the grapheme fits exactly.
        return chars.isBoundary(limit) ? limit : Math.max(0, chars.preceding(limit));
    }
}
