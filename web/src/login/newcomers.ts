// Where a page of still.fail sends someone new instead (client/i18n/newcomers.ts; why: cloud/src/newcomers.ts): the
// sign-in page (Login.tsx) and, before the desktop app is offered, the app's page (start.ts).
import { type KeptIn, PENDING, pending } from "../app/referral.ts";

/** The person goes on to monoid (`next`, its origin): the address there of the same page (`to`, a path of this origin
 *  with its query and fragment). Asked as they press, not before: the referral code this browser keeps then (another
 *  tab may have brought a newer one) goes along and is let go of here, or a second account would claim it again. */
export function takeToMonoid(next: string, to: string, local: KeptIn | null, now: number): string {
  const url = new URL(to, next);
  const code = pending(local, now)?.code;
  if (code !== undefined) {
    url.searchParams.set("ref", code);
    try {
      local?.removeItem(PENDING);
    } catch {
      // Storage refused: kept, and its while runs out.
    }
  }
  return url.href;
}

/** Put on the sign-in page's address by a page that asked already. */
export const ASKED = "&stay=1";

/** Whether the page before the sign-in page (its query `query`) asked already. */
export const asked = (query: string): boolean => new URLSearchParams(query).get("stay") === "1";
