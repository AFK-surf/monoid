// Offline title readings for the composer's @ menu. A separator ends a run of Han characters.
import { pages, phrases, syllables } from "./chat-pinyin-data.ts";

type Reading = { full: string; initials: string; starts: number[] };
const cache = new Map<string, Reading>();
const MOST_TITLES = 2048;

function reading(title: string): Reading {
  const kept = cache.get(title);
  if (kept) return kept;
  let full = "";
  let initials = "";
  const starts: number[] = [];
  const append = (s: string) => {
    starts.push(full.length);
    full += s;
    initials += s[0];
  };
  for (let i = 0; i < title.length; i++) {
    const index = title.charCodeAt(i) - 0x3400;
    if (index >= 0 && index < 0x6c00) {
      const pair = phrases[title.slice(i, i + 2)];
      if (pair) {
        for (const s of pair.split(" ")) append(s);
        i++;
        continue;
      }
      const page = pages[index >> 8]!;
      const at = (index & 255) * 2;
      const s = syllables[(page.charCodeAt(at) - 65) * 32 + page.charCodeAt(at + 1) - 65];
      if (s) {
        append(s);
        continue;
      }
    }
    if (full && !full.endsWith(" ")) {
      full += " ";
      initials += " ";
    }
  }
  const result = { full, initials, starts };
  if (title.length <= 512) {
    if (cache.size >= MOST_TITLES) cache.delete(cache.keys().next().value!);
    cache.set(title, result);
  }
  return result;
}

/** The weakest match required by these words: literal (0), syllable prefix (1), initials (2), or absent (3). */
export function titleMatch(title: unknown, words: readonly string[], pinyin: boolean): number {
  if (words.length === 0) return 0;
  if (typeof title !== "string") return 3;
  const literal = title.toLowerCase();
  let rank = 0;
  for (const word of words) {
    if (literal.includes(word)) continue;
    // non-ui: Han character range for title matching
    if (!pinyin || !/^[a-z]+$/.test(word) || !/[\u3400-\u9fff]/.test(title)) return 3;
    const { full, initials, starts } = reading(title);
    if (starts.some((at) => full.startsWith(word, at))) rank = Math.max(rank, 1);
    else if (word.length >= 2 && initials.includes(word)) rank = 2;
    else return 3;
  }
  return rank;
}
