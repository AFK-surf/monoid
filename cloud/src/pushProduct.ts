// Which product's app a push registration is, and still.fail's apps kept quiet beside monoid's. One cloud pushes to both
// products' apps (fcm.ts, apns.ts), and someone moving from still.fail to monoid has both for a while.
import { PRODUCTS, STILLFAIL } from "../../client/i18n/brand.ts";
import type { PushRegistration } from "./directory/types";

/** The Firebase project each product's Android apps register with (their `fcm_project_id`, pion/app/android's push.xml), by `Product.id`. */
const FCM_PROJECTS: ReadonlyMap<string, string> = new Map([["stillfail", STILLFAIL.id], ["monoid-build", "monoid"]]);

/** An account+platform pair that has a Monoid registration on file, even if excluded from a truncated target slice. */
export type MovedApp = { kind: "fcm" | "apns"; sub: string };

/**
 * The product (`Product.id`) whose app a registration is, or null where nothing says for sure. What took its token
 * comes first: a push service takes a token for its own app alone, so the credential kept (`app`) proves the app, a
 * registration from before `product` was kept too. Else the origin it registered on.
 */
export function appProduct(device: PushRegistration | { kind: PushRegistration["kind"]; app?: string; product?: string }): string | null {
  if (device.kind === "web") return null;
  const app = device.app;
  if (app !== undefined) {
    const known = device.kind === "fcm" ? FCM_PROJECTS.get(app) : [STILLFAIL, ...PRODUCTS.map((p) => p.product)].find((p) => app.startsWith(`${p.reverse}.`))?.id;
    if (known) return known;
  }
  return device.product ?? null;
}

/**
 * Which of `devices` are still.fail's app where the same account has monoid's on the same platform (`fcm`, `apns`): the
 * person moved to monoid, which tells them, and both apps would say each notice twice. Asked of every registration there
 * is, whatever each shows: monoid resting or muted stays silent, never heard from still.fail instead. Nothing is kept of
 * it: monoid's registration gone (signed out, uninstalled), still.fail's hears the next notice. A browser never is, nor
 * an app not known for sure. Safe-mode requests and dismissals go to still.fail's all the same (they do not ask this).
 */
export function supersededBy(devices: Iterable<PushRegistration>, extra: Iterable<MovedApp> = []): (device: PushRegistration) => boolean {
  const moved = new Set<string>();
  for (const m of extra) moved.add(`${m.kind} ${m.sub}`);
  for (const d of devices) if (d.sub && appProduct(d) === "monoid") moved.add(`${d.kind} ${d.sub}`);
  return (d) => !!d.sub && moved.has(`${d.kind} ${d.sub}`) && appProduct(d) === STILLFAIL.id;
}
