// What is typed in a search, asked of the cloud once typed, and how many rows of a list are shown (store.ts reads a
// list's pages by them).
import { useEffect, useState } from "preact/hooks";

/** `value` once it has not changed for `ms` (what is typed in a search, asked of the cloud once typed); at once where
 * it is emptied or `of` changes (another list: what was typed for the one before is never asked of this). */
export function useSettled<T>(value: T, of: unknown, ms = 200): T {
  const [settled, settle] = useState({ value, of });
  const delay = Number.isFinite(ms) ? Math.max(0, ms) : 200;
  const now = value === "" || !Object.is(settled.of, of) || delay === 0;
  useEffect(() => {
    if (Object.is(settled.value, value) && Object.is(settled.of, of)) return;
    if (now) return void settle({ value, of });
    const timer = setTimeout(() => settle({ value, of }), delay); // timer: burst debouncing (a search being typed)
    return () => clearTimeout(timer);
  }, [value, of, settled, delay, now]);
  return now ? value : settled.value;
}

/**
 * How many rows of a list are shown (`step` more at each ask): `step` again as `of` changes (another list, search, filter
 * or sort), in the same draw, so a list asked anew is never asked as deep as the one before.
 */
export function useRows(of: string, step: number): [number, () => void] {
  const safeStep = Number.isFinite(step) && step >= 1 ? Math.trunc(step) : 1;
  const [shown, setShown] = useState({ of, n: safeStep });
  const n = shown.of === of ? Math.max(shown.n, safeStep) : safeStep;
  // (and kept so: the list asked before, asked again, from its first rows too)
  useEffect(() => {
    if (shown.of !== of || shown.n < safeStep) setShown({ of, n: safeStep });
  }, [of, shown.of, shown.n, safeStep]);
  return [n, () => setShown((prev) => ({ of, n: (prev.of === of ? Math.max(prev.n, safeStep) : safeStep) + safeStep }))];
}
