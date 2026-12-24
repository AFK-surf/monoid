// Where a page of still.fail sends someone new instead (client/i18n/newcomers.ts; why: cloud/src/newcomers.ts): the
// sign-in page (Login.tsx) and, before the desktop app is offered, the app's page (start.ts).
import { newcomersGoTo } from "../../../client/i18n/newcomers.ts";
import { type KeptIn, PENDING, pending } from "../app/referral.ts";

/** The same page (`to`, a path of this origin with its query and fragment) on monoid, null where nobody is sent on.
 *  The referral code this browser came with goes along: its claim is made where they sign in (referral.ts). */
export function onMonoid(origin: string, to: string, local: KeptIn | null, now: number): string | null {
  const next = newcomersGoTo(origin);
  if (next === null) return null;
  const url = new URL(to, next);
  const code = pending(local, now)?.code;
  if (code !== undefined) url.searchParams.set("ref", code);
  return url.href;
}

/** The person goes on to `url` (onMonoid's): the code it carries is that page's now, not kept here to be claimed again by
 *  another account. */
export function goOn(url: string, local: KeptIn | null, go: (url: string) => void): void {
  try {
    if (new URL(url).searchParams.has("ref")) local?.removeItem(PENDING);
  } catch {
    // Storage refused: nothing kept to let go of.
  }
  go(url);
}

/** Put on the sign-in page's address by a page that asked already. */
export const ASKED = "&stay=1";

/** Whether the page before the sign-in page (its query `query`) asked already. */
export const asked = (query: string): boolean => new URLSearchParams(query).get("stay") === "1";
