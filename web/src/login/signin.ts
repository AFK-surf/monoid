// Signing in on the web without the core: this page goes to still.fail cloud's sign-in itself
// (PKCE: GET /v1/auth/google/start, then POST /v1/auth/token with the code it brings back) and leaves the account
// it got for the page that comes next, whose core takes it in as its own (handed.ts, the core's `migrate`), as a page
// before the core handed over the accounts it kept. The cloud is this page's own origin (its /v1 routes).
import { base64url } from "../../../client/base64.ts";
import { hand } from "./handed.ts";
import { takeSelectAccount } from "./select-account.ts";

/** What a sign-in begun here keeps until it comes back (mirrored in localStorage for iOS PWA context resets). */
const PENDING = "stillfail.login";

/** Maximum lifetime for an in-flight OAuth PKCE transaction (ms). */
export const PENDING_TTL_MS = 10 * 60 * 1000;

type Pending = { verifier: string; state: string; returnTo: string; redirectUri: string; createdAt?: number };

let memoryPending: Pending | null = null;

function safeSession(): Storage | null {
  try { return typeof sessionStorage === "undefined" ? null : sessionStorage; } catch { return null; }
}

function safeLocal(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

function readStorage(get: () => Storage | null): string | null {
  try { return get()?.getItem(PENDING) ?? null; } catch { return null; }
}

function writeStorage(get: () => Storage | null, value: string): boolean {
  try {
    const storage = get();
    if (!storage) return false;
    storage.setItem(PENDING, value);
    return true;
  } catch {
    return false;
  }
}

function removeStorage(get: () => Storage | null): void {
  try { get()?.removeItem(PENDING); } catch { /* storage refused */ }
}

function parsePending(raw: string | null): Pending | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw) as Record<string, unknown> | null;
    if (!data || typeof data !== "object") return null;
    const { verifier, state, returnTo: to, redirectUri, createdAt } = data;
    if (typeof verifier !== "string" || typeof state !== "string" || typeof to !== "string" || typeof redirectUri !== "string") return null;
    if (createdAt !== undefined && (typeof createdAt !== "number" || !Number.isFinite(createdAt))) return null;
    return createdAt === undefined ? { verifier, state, returnTo: to, redirectUri } : { verifier, state, returnTo: to, redirectUri, createdAt };
  } catch {
    return null;
  }
}

function isExpired(pending: Pending, now: number): boolean {
  return typeof pending.createdAt === "number" && now - pending.createdAt > PENDING_TTL_MS;
}

function savePending(pending: Pending): void {
  memoryPending = pending;
  const serialized = JSON.stringify(pending);
  writeStorage(safeSession, serialized);
  writeStorage(safeLocal, serialized);
}

function clearPending(matchState?: string): void {
  removeStorage(safeSession);
  if (matchState === undefined || memoryPending?.state === matchState) memoryPending = null;
  if (matchState === undefined) {
    removeStorage(safeLocal);
    return;
  }
  const localRaw = readStorage(safeLocal);
  if (localRaw === null) return;
  const local = parsePending(localRaw);
  if (!local || local.state === matchState || isExpired(local, Date.now())) removeStorage(safeLocal);
}

/** Why a sign-in did not finish: its words' key (web-login.*), or what the cloud said. */
export class SignInError extends Error {
  readonly key: "cancelled" | "failed" | "expired" | "stateMismatch" | "tooManySessions" | "wrongPassword";
  constructor(key: "cancelled" | "failed" | "expired" | "stateMismatch" | "tooManySessions" | "wrongPassword", message = key) {
    super(message);
    this.key = key;
  }
}

const secret = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

async function challenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

/** What this browser signs in as: the app and the browser, as the core names a web device (core-misc.device.web). */
export function deviceName(words: (browser: string, os: string) => string): string {
  const agent = navigator.userAgent;
  const os = /iPhone|iPad/.test(agent) ? "iOS" : agent.includes("Mac OS X") ? "macOS" : agent.includes("Windows") ? "Windows" : agent.includes("Android") ? "Android" : agent.includes("Linux") ? "Linux" : "";
  const browser = agent.includes("Edg/") ? "Edge" : agent.includes("Chrome/") ? "Chrome" : agent.includes("Firefox/") ? "Firefox" : agent.includes("Safari/") ? "Safari" : "";
  return words(browser, os);
}

export { returnTo } from "./return-to.ts";
import { begunAt } from "./return-to.ts";

/** Where the sign-in this tab keeps began (read before `complete`, which lets go of it): where trying again goes. */
export const pendingReturn = (): string => {
  const now = Date.now();
  const candidates: Array<{ raw: string | null; clear: () => void }> = [
    { raw: readStorage(safeSession), clear: () => removeStorage(safeSession) },
    { raw: readStorage(safeLocal), clear: () => removeStorage(safeLocal) },
    { raw: memoryPending ? JSON.stringify(memoryPending) : null, clear: () => { memoryPending = null; } },
  ];
  for (const { raw, clear } of candidates) {
    if (raw === null) continue;
    const parsed = parsePending(raw);
    if (!parsed) continue;
    if (isExpired(parsed, now)) {
      clear();
      continue;
    }
    return begunAt(raw);
  }
  return "/";
};

/** Sends the browser to still.fail cloud's sign-in, which brings it back to /auth/callback; asking which account
 * after a sign-out or for another account (select-account.ts, or this page's `?prompt=select_account`). */
export async function begin(to: string, name: string): Promise<void> {
  const select = takeSelectAccount() || new URLSearchParams(location.search).get("prompt") === "select_account";
  const pending: Pending = {
    verifier: secret(),
    state: secret(),
    returnTo: to,
    redirectUri: `${location.origin}/auth/callback`,
    createdAt: Date.now(),
  };
  savePending(pending);
  const query = new URLSearchParams({
    state: pending.state, code_challenge: await challenge(pending.verifier), code_challenge_method: "S256",
    redirect_uri: pending.redirectUri, name,
  });
  const rawOrg = new URLSearchParams(location.search).get("org");
  if (rawOrg && /^org_[0-9A-HJKMNP-TV-Z]{26}$/.test(rawOrg)) query.set("org", rawOrg);
  if (select) query.set("prompt", "select_account");
  location.assign(`/v1/auth/google/start?${query}`);
}

/** Finishes a sign-in on /auth/callback (`query`, its search): the account handed on; where to go next. */
export async function complete(query: string): Promise<string> {
  const params = new URLSearchParams(query);
  const error = params.get("error");
  const callbackState = params.get("state");
  if (error) {
    clearPending(callbackState ?? undefined);
    throw new SignInError(error === "login_cancelled" ? "cancelled" : "failed");
  }
  const now = Date.now();
  let matched: Pending | null = null;
  let expiredMatch = false;
  const inspect = (raw: string | null, clear: () => void) => {
    if (raw === null) return;
    const parsed = parsePending(raw);
    if (!parsed) {
      clear();
      return;
    }
    if (isExpired(parsed, now)) {
      clear();
      if (callbackState !== null && parsed.state === callbackState) expiredMatch = true;
      return;
    }
    if (!matched && callbackState !== null && parsed.state === callbackState) matched = parsed;
  };
  inspect(readStorage(safeSession), () => removeStorage(safeSession));
  inspect(readStorage(safeLocal), () => removeStorage(safeLocal));
  if (memoryPending) {
    if (isExpired(memoryPending, now)) {
      if (callbackState !== null && memoryPending.state === callbackState) expiredMatch = true;
      memoryPending = null;
    } else if (!matched && callbackState !== null && memoryPending.state === callbackState) {
      matched = memoryPending;
    }
  }
  if (!matched) {
    if (expiredMatch) {
      clearPending(callbackState ?? undefined);
      throw new SignInError("expired");
    }
    clearPending();
    throw new SignInError("stateMismatch");
  }
  // Keep PENDING while /v1/auth/token is still in flight so reloading on a slow response retries cleanly
  // instead of immediately failing with stateMismatch; consume it once the cloud responds.
  const answer = await fetch("/v1/auth/token", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: params.get("code"), code_verifier: matched.verifier, redirect_uri: matched.redirectUri }),
  });
  clearPending(matched.state);
  const said = await answer.json().catch(() => null);
  if (!answer.ok && said?.error === "too_many_sessions") throw new SignInError("tooManySessions");
  const handed = handTokens(answer.ok ? said : null);
  if (handed === "invalid") throw new SignInError("expired");
  if (handed === "storage") throw new SignInError("failed");
  return matched.returnTo;
}

/** Signs in with an email and a password (the accounts still.fail cloud set up for it), the account handed on. */
export async function password(email: string, password: string, name: string): Promise<void> {
  const answer = await fetch("/v1/auth/password", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password, name }),
  });
  if (answer.status === 401) throw new SignInError("wrongPassword");
  const tokens = answer.ok ? await answer.json().catch(() => null) : null;
  if (handTokens(tokens) !== "ok") throw new SignInError("failed");
}

/** The account the cloud's tokens say, handed on; distinguishes invalid tokens from blocked browser storage. */
function handTokens(tokens: unknown): "ok" | "invalid" | "storage" {
  const { access_token, refresh_token, subject, email, name, expires_at } = (tokens ?? {}) as Record<string, unknown>;
  if (typeof access_token !== "string" || typeof refresh_token !== "string" || typeof subject !== "string" || typeof email !== "string" || typeof expires_at !== "number") return "invalid";
  return hand({ sub: subject, email, name: typeof name === "string" ? name : "", picture: "", access: access_token, refresh: refresh_token, accessExpires: expires_at }) ? "ok" : "storage";
}
