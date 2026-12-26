// The account's socket begun as the page starts (app.tsx `show`), so it is open before the console's lists are read
// where it can be: let go of once the console follows its own, or wherever none will (no words, no accounts, another
// build's tab, nobody to show, the page gone).
import { follow } from "./store.ts";

let early: (() => void) | null = null;
let earlySub: string | null = null;

/** Begins following `sub` now (one account signed in). */
export function followEarly(sub: string): void {
  if (!sub) {
    letEarlyGo();
    return;
  }
  if (early !== null && earlySub === sub) return;
  letEarlyGo();
  earlySub = sub;
  try {
    early = follow(sub);
  } catch (e) {
    earlySub = null;
    throw e;
  }
}

/** The socket begun as the page started, let go of (a console's own follows on). */
export function letEarlyGo(): void {
  const stop = early;
  early = null;
  earlySub = null;
  stop?.();
}

/** Whether a console will follow the account (else the early socket goes). */
export const consoleFollows = (page: { words: boolean; retired: boolean; unreadable: boolean; account: unknown }): boolean =>
  page.words && !page.retired && !page.unreadable && Boolean(page.account);
