// Where someone new to still.fail goes (cloud/src/newcomers.ts, web/src/login/Login.tsx). Apart from brand.ts, which the
// service worker carries whole.

/** monoid's web app in place of each of still.fail's (one cloud's accounts, so an invitation's link is good on both). */
const NEWCOMERS: Record<string, string> = { "https://app.still.fail": "https://app.monoid.build", "https://app.youdid.wtf": "https://app.monoid.zone" };

/** monoid's origin for someone new at `origin`, null where they stay: monoid's own, a self-hosted or a local cloud's. */
export const newcomersGoTo = (origin: string): string | null => NEWCOMERS[origin] ?? null;
