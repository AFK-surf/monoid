// Apple Push Notification service, for the iOS app: APNs' HTTP/2 API, straight from the
// worker, as the team's APNs key (APNS_KEY, its JSON: { keyId, teamId, key: the .p8's PEM, topic? the app's bundle id }).
// The key signs an ES256 JWT, which APNs takes for 20 to 60 minutes: kept for 40.
//
// One cloud serves both products' iOS apps (still.fail's and monoid's), each its own bundle id and maybe its own
// team's key: the others are APNS_KEY_MORE (one key's JSON, or a list), each with its topic. A token is tried with
// the topic it was last sent to, then the others (another app's token is answered DeviceTokenNotForTopic), and the
// topic that took it is kept with its registration (push.ts).
import type { LivePush } from "./liveActivity";
import { importPKCS8, SignJWT } from "jose";
import { errorText, failureWorthTelling, type Outcome, type PushFailed } from "./webpush";

export interface ApnsKey {
  keyId: string;
  teamId: string;
  key: string;
  /** The app the pushes are for (its bundle id). */
  topic: string;
}

const TOPIC = "fail.still.iphone";
const KEEP_S = 40 * 60;
const MAX_CACHED_TOKENS = 32;

/** Extracts a safe APNs error reason identifier (no token/PII) from a JSON error body. */
function apnsReason(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { reason?: unknown };
    if (typeof parsed?.reason === "string" && /^[A-Za-z0-9_]{1,64}$/.test(parsed.reason)) {
      return parsed.reason;
    }
  } catch {}
  return undefined;
}

/** Each key's provider token, keyed by its full signing identity (`keyId`, `teamId`, PEM). */
const cached = new Map<string, { token: Promise<string>; until: number }>();

function tokenCacheKey(key: ApnsKey): string {
  return `${key.keyId}\0${key.teamId}\0${key.key}`;
}

function pruneCachedTokens(now: number): void {
  for (const [cacheKey, entry] of cached) {
    if (entry.until <= now) cached.delete(cacheKey);
  }
  while (cached.size >= MAX_CACHED_TOKENS) {
    const oldest = cached.keys().next().value;
    if (oldest === undefined) break;
    cached.delete(oldest);
  }
}

/** The key in APNS_KEY, or null when it is not one. */
export function apnsKey(json: string | undefined): ApnsKey | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as Partial<ApnsKey> | null;
    if (!value || typeof value !== "object") return null;
    if (
      typeof value.keyId !== "string" || !value.keyId.trim() ||
      typeof value.teamId !== "string" || !value.teamId.trim() ||
      typeof value.key !== "string" || !value.key.trim()
    ) return null;
    return {
      keyId: value.keyId,
      teamId: value.teamId,
      key: value.key,
      topic: typeof value.topic === "string" && value.topic.trim() ? value.topic.trim() : TOPIC,
    };
  } catch {
    return null;
  }
}

/** APNS_KEY, then each of APNS_KEY_MORE (one key's JSON, or a list of them): those that are one, a topic once. */
export function apnsKeys(json: string | undefined, more: string | undefined): ApnsKey[] {
  const all: (ApnsKey | null)[] = [apnsKey(json)];
  if (more) {
    try {
      const value = JSON.parse(more) as unknown;
      for (const one of Array.isArray(value) ? value : [value]) all.push(apnsKey(JSON.stringify(one)));
    } catch {
      // (not JSON: none more)
    }
  }
  const seen = new Set<string>();
  return all.filter((k): k is ApnsKey => k !== null && !seen.has(k.topic) && !!seen.add(k.topic));
}

/** The provider token, made once however many pushes want it at the same time. */
function providerToken(key: ApnsKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const cacheKey = tokenCacheKey(key);
  const kept = cached.get(cacheKey);
  if (kept && kept.until > now) {
    cached.delete(cacheKey);
    cached.set(cacheKey, kept);
    return kept.token;
  }
  cached.delete(cacheKey);
  pruneCachedTokens(now);
  const token = importPKCS8(key.key, "ES256").then((pk) =>
    new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: key.keyId }).setIssuer(key.teamId).setIssuedAt(now).sign(pk),
  );
  cached.set(cacheKey, { token, until: now + KEEP_S });
  token.catch(() => {
    if (cached.get(cacheKey)?.token === token) cached.delete(cacheKey);
  });
  return token;
}

/** The ActivityKit channel has its own token, topic and payload. Never fall back to alert delivery. */
export async function apnsActivity(key: ApnsKey, push: LivePush): Promise<Outcome> {
  const host = push.sandbox ? "api.sandbox.push.apple.com" : "api.push.apple.com";
  const body = JSON.stringify({ aps: push.aps });
  const cacheKey = tokenCacheKey(key);
  const expiration = push.aps["dismissal-date"] ?? push.aps["stale-date"];
  for (let attempt = 0; attempt < 2; attempt++) {
    const jwtPromise = providerToken(key);
    const jwt = await jwtPromise;
    const response = await fetch("https://" + host + "/3/device/" + push.token, {
      method: "POST",
      headers: {
        authorization: "bearer " + jwt,
        "apns-topic": key.topic + ".push-type.liveactivity",
        "apns-push-type": "liveactivity",
        "apns-priority": push.urgent ? "10" : "5",
        ...(typeof expiration === "number" && Number.isFinite(expiration) ? { "apns-expiration": String(expiration) } : {}),
        "content-type": "application/json",
      },
      body,
    });
    if (response.ok) {
      await response.body?.cancel().catch(() => {});
      return "sent";
    }
    const text = await response.text().catch(() => "");
    if (text.includes("ExpiredProviderToken") || text.includes("InvalidProviderToken")) {
      if (cached.get(cacheKey)?.token === jwtPromise) cached.delete(cacheKey);
      if (attempt === 0) continue;
    }
    if (response.status === 410 || text.includes("BadDeviceToken")) return "gone";
    return "failed";
  }
  return "failed";
}

/** APNs' collapse id (at most 64 bytes) for a notice's tag: a newer push of the same chat replaces the one shown. */
export async function collapseId(tag: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(tag)));
  return Array.from(digest.subarray(0, 24), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The most bytes APNs takes of an alert's JSON body (its payload): 4 KB. */
export const APNS_MAX_BYTES = 4096;

/**
 * The JSON body of an alert push for `data`, exactly as `apnsPush` sends it, so that what `withCode` measures is what goes
 * out. `mutable-content` sits only beside a station's code: it wakes the app's notification service extension to say
 * the code in the reader's language (without the extension iOS shows the alert as it is).
 */
export function apnsAlertJson(data: Record<string, string>): string {
  // (a notice's own slot, `#urgent` apart from the chat's done and messages, is its collapse id; the chat's notices
  // stay one group in Notification Center by its base tag, `groupTag`)
  const thread = data.groupTag ?? data.tag ?? "";
  return JSON.stringify({
    aps: {
      alert: { title: data.title ?? "", body: data.body ?? "" },
      sound: "default",
      "content-available": 1,
      ...(data.noticeCode ? { "mutable-content": 1 } : {}),
      ...(thread ? { "thread-id": thread } : {}),
    },
    ...data,
  });
}

/**
 * An alert to a device's token (`sandbox`: one of a development build's), its `data` (the notice, every value a
 * string) beside `aps`, where the app reads what a tap opens. `content-available` lets iOS wake the app behind to bring
 * the message onto the device (ios_app.m); an app without that background mode shows the alert alone. The token is gone when APNs says so (410, or a token it
 * does not know); "other" when it is another app's (DeviceTokenNotForTopic).
 */
export async function apnsPush(key: ApnsKey, token: string, sandbox: boolean, data: Record<string, string>, told?: PushFailed, silent = false): Promise<Outcome | "other"> {
  const tag = data.tag ?? "";
  const host = sandbox ? "api.sandbox.push.apple.com" : "api.push.apple.com";
  const collapse = tag && !silent ? await collapseId(tag) : "";
  const cacheKey = tokenCacheKey(key);
  // (`type` "notice": invar's ios_app.m hands the app only a notice's background push, `mb_core_pushed`; the app tells a
  // dismissal by its `seq`, and one from before brings the chat, as for any notice)
  const body = silent
    ? JSON.stringify({ aps: { "content-available": 1 }, type: "notice", workspace: data.workspace, station: data.station, session: data.session, seq: "dismiss" })
    : apnsAlertJson(data);
  for (let attempt = 0; attempt < 2; attempt++) {
    const jwtPromise = providerToken(key);
    const jwt = await jwtPromise;
    const response = await fetch(`https://${host}/3/device/${token}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${jwt}`,
        "apns-topic": key.topic,
        // (a dismissal is a background push: shown nothing, it wakes the app to take the chat's notifications off, ios's
        // stillfail_host_pushed_apple.m; Apple wants priority 5 for one)
        "apns-push-type": silent ? "background" : "alert",
        "apns-priority": silent ? "5" : "10",
        ...(collapse ? { "apns-collapse-id": collapse } : {}),
        "content-type": "application/json",
      },
      body,
    });
    if (response.ok) {
      await response.body?.cancel().catch(() => {});
      return "sent";
    }
    const text = await response.text().catch(() => "");
    if (text.includes("ExpiredProviderToken") || text.includes("InvalidProviderToken")) {
      if (cached.get(cacheKey)?.token === jwtPromise) cached.delete(cacheKey);
      if (attempt === 0) continue;
    }
    if (text.includes("DeviceTokenNotForTopic")) return "other";
    if (response.status === 410 || text.includes("BadDeviceToken")) return "gone";
    console.warn(`apns push: ${response.status} ${text.slice(0, 200)}`);
    const reason = apnsReason(text);
    if (failureWorthTelling(response.status)) told?.({ status: response.status, ...(reason ? { error: reason } : {}) });
    return "failed";
  }
  return "failed";
}

/**
 * `apnsPush` with each of `keys` in turn, the topic it was last sent to (`known`) first, till one takes it: what came
 * of it, and the topic that took it. Gone only when none took it and one said gone.
 */
export async function apnsPushAny(keys: ApnsKey[], token: string, sandbox: boolean, known: string | undefined, data: Record<string, string>, told?: PushFailed, silent = false): Promise<{ outcome: Outcome; app?: string }> {
  const order = [...keys.filter((k) => k.topic === known), ...keys.filter((k) => k.topic !== known)];
  let failed = false, gone = false;
  for (const key of order) {
    // A transport or signing failure for one app must still let the token reach its own app.
    const outcome = await apnsPush(key, token, sandbox, data, told, silent).catch((error) => {
      console.warn(`apns push: ${error}`);
      told?.({ error: errorText(error) });
      return "failed" as const;
    });
    if (outcome === "sent") return { outcome, app: key.topic };
    if (outcome === "failed") failed = true;
    if (outcome === "gone") gone = true;
  }
  if (!failed && !gone && order.length) console.warn("apns push: no app of ours has this token");
  return { outcome: failed ? "failed" : gone ? "gone" : "failed" };
}
