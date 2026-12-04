// The local guest API's tokens (`<data>/guest-tokens.json`, apart from config.json): each kept only as the SHA-256 of
// what was handed out once (`sfg_<43 base64url chars>`), with an id, a label and a scope. A token is never written in
// the clear. The file is read with O_NOFOLLOW and written whole (mode 600, atomically), by the station's admin routes
// and by `stillfail guest token …` alike; the running station reads it again whenever its stamp changes, so a token
// made or revoked by either side counts at its next request.
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { writePrivateSoon } from "../ops/files.ts";

export const GUEST_TOKENS_FILE = "guest-tokens.json";
export const guestTokensPath = (data: string) => join(data, GUEST_TOKENS_FILE);

/// What a token may do: `guest` its own chats only; `read` read the home workspace's chats and nothing else; `workspace`
/// read the home workspace's chats and write only its own. No scope reaches a member's chat to write in it.
export const GUEST_SCOPES = ["guest", "read", "workspace"] as const;
export type GuestScope = (typeof GUEST_SCOPES)[number];

export type GuestToken = { id: string; label: string; scope: GuestScope; hash: string; createdAt: number };
/// A token as it is shown: never its hash or the token.
export type GuestTokenView = Omit<GuestToken, "hash">;
export type GuestTokens = { version: 1; tokens: GuestToken[] };

/// How many tokens a station keeps, and how long a label is.
export const GUEST_TOKENS_MOST = 64;
export const GUEST_LABEL_MOST = 40;
const TOKEN = /^sfg_[A-Za-z0-9_-]{43}$/;
const ID = /^g_[0-9a-f]{8}$/;
const HASH = /^[0-9a-f]{64}$/;

export const hashGuestToken = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");
export const guestView = ({ hash: _hash, ...rest }: GuestToken): GuestTokenView => rest;
export const guestActor = (id: string) => `guest:${id}`;

/// A label as kept: trimmed, without control characters, at most `GUEST_LABEL_MOST` characters, never looking like a
/// member's email (no `@`); none: "guest".
export function cleanGuestLabel(given: unknown): string {
  if (given === undefined || given === null) return "guest";
  if (typeof given !== "string") throw new Error("label must be a string");
  const label = given.trim();
  if (/\p{Cc}/u.test(label)) throw new Error("label must not hold control characters");
  if (label.includes("@")) throw new Error("label must not look like an email");
  if ([...label].length > GUEST_LABEL_MOST) throw new Error(`label is at most ${GUEST_LABEL_MOST} characters`);
  return label === "" ? "guest" : label;
}

export function guestScopeOf(given: unknown): GuestScope {
  if (given === undefined || given === null) return "guest";
  if (typeof given !== "string" || !(GUEST_SCOPES as readonly string[]).includes(given)) throw new Error(`scope is one of ${GUEST_SCOPES.join(", ")}`);
  return given as GuestScope;
}

/// The file's tokens; anything malformed is refused whole (a hand-edited file that does not parse lets no one in).
export function parseGuestTokens(text: string): GuestTokens {
  const raw = JSON.parse(text);
  if (raw === null || typeof raw !== "object" || raw.version !== 1 || !Array.isArray(raw.tokens)) throw new Error("guest-tokens.json: not version 1");
  const tokens: GuestToken[] = [];
  for (const t of raw.tokens) {
    if (t === null || typeof t !== "object" || typeof t.id !== "string" || !ID.test(t.id) || typeof t.hash !== "string" || !HASH.test(t.hash)
      || typeof t.createdAt !== "number" || !Number.isSafeInteger(t.createdAt)) throw new Error("guest-tokens.json: a malformed token");
    tokens.push({ id: t.id, label: cleanGuestLabel(t.label), scope: guestScopeOf(t.scope), hash: t.hash, createdAt: t.createdAt });
  }
  return { version: 1, tokens };
}

/// Reads the file without following a link; none there: no tokens.
export async function readGuestTokens(data: string): Promise<GuestTokens> {
  let file;
  try {
    file = await open(guestTokensPath(data), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, tokens: [] };
    throw error;
  }
  try {
    return parseGuestTokens(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

export const writeGuestTokens = (data: string, tokens: GuestTokens) => writePrivateSoon(guestTokensPath(data), JSON.stringify(tokens, null, 2) + "\n");

/// A new token: kept by its hash, the token itself answered once. `now` the machine's time.
export async function createGuestToken(data: string, label: unknown, scope: unknown, now: number): Promise<GuestTokenView & { token: string }> {
  const made = { label: cleanGuestLabel(label), scope: guestScopeOf(scope) };
  const kept = await readGuestTokens(data);
  if (kept.tokens.length >= GUEST_TOKENS_MOST) throw new Error(`a station keeps at most ${GUEST_TOKENS_MOST} guest tokens: revoke one first`);
  let id: string;
  do id = `g_${randomBytes(4).toString("hex")}`; while (kept.tokens.some((t) => t.id === id));
  const token = `sfg_${randomBytes(32).toString("base64url")}`;
  const row: GuestToken = { id, ...made, hash: hashGuestToken(token), createdAt: now };
  await writeGuestTokens(data, { version: 1, tokens: [...kept.tokens, row] });
  return { ...guestView(row), token };
}

/// Revokes a token; whether there was one.
export async function revokeGuestToken(data: string, id: string): Promise<boolean> {
  const kept = await readGuestTokens(data);
  const tokens = kept.tokens.filter((t) => t.id !== id);
  if (tokens.length === kept.tokens.length) return false;
  await writeGuestTokens(data, { version: 1, tokens });
  return true;
}

/// The token a request's bearer is, compared in constant time against every kept hash; null: none.
export function matchGuestToken(tokens: readonly GuestToken[], bearer: string): GuestToken | null {
  if (!TOKEN.test(bearer)) return null;
  const asked = Buffer.from(hashGuestToken(bearer), "hex");
  let found: GuestToken | null = null;
  for (const t of tokens) if (timingSafeEqual(asked, Buffer.from(t.hash, "hex")) && found === null) found = t;
  return found;
}

/// The tokens as the file has them now, read again only when its size, time or inode changed (looked at as a request
/// comes, never on a timer). An unreadable or malformed file lets no one in.
export class GuestTokenCache {
  #stamp = "";
  #tokens: GuestToken[] = [];
  readonly data: string;
  constructor(data: string) {
    this.data = data;
  }

  async tokens(): Promise<GuestToken[]> {
    let now: string;
    try {
      const s = await stat(guestTokensPath(this.data));
      now = `${s.size}:${s.mtimeMs}:${s.ino}`;
    } catch {
      now = "none";
    }
    if (now !== this.#stamp) {
      try {
        this.#tokens = (await readGuestTokens(this.data)).tokens;
      } catch {
        this.#tokens = [];
      }
      this.#stamp = now;
    }
    return this.#tokens;
  }

  async match(authorization: string | undefined): Promise<GuestToken | null> {
    const m = /^Bearer (\S+)$/i.exec(authorization ?? "");
    return m === null ? null : matchGuestToken(await this.tokens(), m[1]!);
  }
}
