// One cloud answering as the other product too (the user, 2026-11-12: still.fail's accounts move into monoid's cloud,
// in the company's Cloudflare account; both apps stay, each its own name). still.fail's hosts stay in still.fail's
// account, where its API Worker forwards what reaches it (FORWARD_TO: `forward`), saying the origin it came to and
// the client's address (and, where asked, its location) under FORWARD_SECRET. This cloud takes such a request as one made on that origin (`served`),
// and answers it as that origin's product: its links on that origin and its test channel's, its name in what it says,
// its Google client. GUESTS lists those origins; a forwarded origin not listed, or a wrong secret, is not taken.
// Tokens and station signatures made on any of them are good on all (compat.ts publicOrigins), as one cloud's.
import type { Env } from "./env";

/** One of GUESTS: the product's origin, its organization console, its test channel, its Google client (else this cloud's). */
export type Guest = { origin: string; org?: string; beta?: string; google_client_id?: string; google_client_secret?: string };

const FORWARDED_ORIGIN = "x-stillfail-forwarded-origin";
const FORWARDED_FOR = "x-stillfail-forwarded-for";
const FORWARDED_COUNTRY = "x-stillfail-forwarded-country";
const FORWARDED_REGION = "x-stillfail-forwarded-region";
const FORWARD_SECRET = "x-stillfail-forward-secret";
const FORWARD_HEADERS = [FORWARDED_ORIGIN, FORWARDED_FOR, FORWARDED_COUNTRY, FORWARDED_REGION, FORWARD_SECRET];

type RequestGeo = { country: string | null; regionCode: string | null };
const geo = new WeakMap<Request, RequestGeo>();

export function requestGeo(request: Request): RequestGeo {
  const preserved = geo.get(request);
  if (preserved) return preserved;
  const cf = (request as { cf?: { country?: unknown; regionCode?: unknown } }).cf;
  return {
    country: typeof cf?.country === "string" ? cf.country : request.headers.get("cf-ipcountry"),
    regionCode: typeof cf?.regionCode === "string" ? cf.regionCode : request.headers.get("cf-region-code"),
  };
}

export function httpsOrigin(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("https://")) return false;
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

/** GUESTS (a JSON list), those with an https origin. */
export function guests(env: Pick<Env, "GUESTS">): Guest[] {
  if (!env.GUESTS) return [];
  try {
    const value = JSON.parse(env.GUESTS) as unknown;
    return (Array.isArray(value) ? value : []).filter((g): g is Guest => typeof g?.origin === "string" && g.origin.startsWith("https://") && (g.org === undefined || httpsOrigin(g.org)));
  } catch {
    return [];
  }
}

/** The guest whose origin, organization console or test channel `origin` is. */
export function guestOf(env: Pick<Env, "GUESTS">, origin: string): Guest | null {
  return guests(env).find((g) => g.origin === origin || g.beta === origin || g.org === origin) ?? null;
}

/** Every guest's public origins, theirs and their test channels': answered as this cloud's own (compat.ts publicOrigins). */
export function guestOrigins(env: Pick<Env, "GUESTS">): string[] {
  return guests(env).flatMap((g) => [g.origin, ...(g.beta ? [g.beta] : [])]);
}

/**
 * `env` as it is for a request on `origin`: a guest's, its origins and Google client in this cloud's place (and this
 * cloud's own among the aliases, so what was made on it is still good), while `RELAY_URL` stays this cloud's own (a
 * moved cloud's relay Worker does not forward, and the Directory's state frames put stations on this cloud's relay:
 * devices asking on the guest's origin must be handed the same relay); another's, as it is.
 */
export function asOrigin<E extends Pick<Env, "GUESTS" | "PUBLIC_ORIGIN" | "PUBLIC_ORIGIN_ALIASES" | "CANONICAL_ORIGIN" | "RELAY_URL">>(env: E, origin: string): E {
  const guest = guestOf(env, origin);
  if (!guest) return env;
  const aliases = [env.PUBLIC_ORIGIN, ...(env.PUBLIC_ORIGIN_ALIASES ?? "").split(",")].map((o) => o.trim()).filter((o) => o && o !== guest.origin);
  const served: Partial<Env> = {
    PUBLIC_ORIGIN: guest.origin,
    CANONICAL_ORIGIN: env.CANONICAL_ORIGIN ?? env.PUBLIC_ORIGIN,
    ORG_ORIGIN: guest.org ?? "",
    PUBLIC_ORIGIN_ALIASES: aliases.join(","),
    BETA_ORIGIN: guest.beta ?? "",
    RELAY_URL: env.RELAY_URL || env.PUBLIC_ORIGIN,
    ...(guest.google_client_id && guest.google_client_secret ? { GOOGLE_CLIENT_ID: guest.google_client_id, GOOGLE_CLIENT_SECRET: guest.google_client_secret } : {}),
  };
  return Object.assign(Object.create(env) as E, served);
}

/** Whether `a` and `b` are the same secret, in time that does not tell where they differ. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The origin each request reached this Worker on, before a guest's forwarded origin took its place (`served`). */
const reached = new WeakMap<Request, string>();

/** Notes that `request` reached this Worker on `origin` (index.ts, before `served`). */
export function reachedAt(request: Request, origin: string): void {
  reached.set(request, origin);
}

/** The Worker zone origin `request` arrived on, falling back to `request.url` when unrecorded. */
export function reachedOrigin(request: Request): string {
  return reached.get(request) ?? new URL(request.url).origin;
}

/**
 * The request as it was made: one forwarded by a guest's Worker (its secret right, its origin a guest's) on the
 * origin it came to, from the address it came from; any other as it is, the forwarding headers dropped.
 */
export function served(request: Request, env: Pick<Env, "FORWARD_SECRET" | "GUESTS">): Request {
  if (!FORWARD_HEADERS.some((name) => request.headers.has(name))) return request;
  const said = request.headers.get(FORWARDED_ORIGIN);
  const secret = request.headers.get(FORWARD_SECRET) ?? "";
  const trusted = said !== null && !!env.FORWARD_SECRET && env.FORWARD_SECRET.length >= 32 && same(secret, env.FORWARD_SECRET) && guestOf(env, said) !== null;
  const url = new URL(request.url);
  const target = trusted ? new URL(`${said}${url.pathname}${url.search}`) : url;
  const headers = new Headers(request.headers);
  const from = headers.get(FORWARDED_FOR);
  const forwardedGeo = { country: headers.get(FORWARDED_COUNTRY), regionCode: headers.get(FORWARDED_REGION) };
  for (const name of FORWARD_HEADERS) headers.delete(name);
  if (trusted && from) headers.set("cf-connecting-ip", from);
  const result = new Request(target, { method: request.method, headers, body: request.body, redirect: "manual" });
  // The receiving zone's geo describes the forwarding hop. A guest with no client geo stays unknown.
  geo.set(result, trusted ? forwardedGeo : requestGeo(request));
  return result;
}

/**
 * What a cloud forwards to the one it moved into (FORWARD_TO, under FORWARD_SECRET): the same request there, saying
 * the origin it came to and the client's address, and its location too only where `opts.geo` asks (`requestGeo`); a
 * location the client sent is never passed on. A WebSocket's upgrade goes through as it is.
 */
export function forward(request: Request, env: Pick<Env, "FORWARD_TO" | "FORWARD_SECRET">, opts?: { geo?: boolean }): Promise<Response> {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.set(FORWARDED_ORIGIN, url.origin);
  headers.set(FORWARD_SECRET, env.FORWARD_SECRET ?? "");
  const from = request.headers.get("cf-connecting-ip");
  if (from) headers.set(FORWARDED_FOR, from);
  else headers.delete(FORWARDED_FOR);
  headers.delete(FORWARDED_COUNTRY);
  headers.delete(FORWARDED_REGION);
  if (opts?.geo) {
    const { country, regionCode } = requestGeo(request);
    if (country) headers.set(FORWARDED_COUNTRY, country);
    if (regionCode) headers.set(FORWARDED_REGION, regionCode);
  }
  return fetch(new Request(`${env.FORWARD_TO!.replace(/\/+$/, "")}${url.pathname}${url.search}`, { method: request.method, headers, body: request.body, redirect: "manual" }));
}
