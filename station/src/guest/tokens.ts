// The local guest API's tokens (`<data>/guest-tokens.json`, apart from config.json): each kept only as the SHA-256 of
// what was handed out once (`sfg_<43 base64url chars>`), with an id, a label, a scope and the home workspace it was
// made for (a token counts only while that is still the station's home). A token is never written in the clear. The
// file is read on one descriptor opened with O_NOFOLLOW and checked by fstat (a regular file, 1 MiB at most), and
// written whole (mode 600, atomically). The station's admin routes and `stillfail guest token …`, Node's and Pion's
// alike, change it only under `<data>/guest-tokens.lock` (made with O_CREAT|O_EXCL, `{pid, at}`; one older than 30 s is
// taken over), so a token made and one revoked at once are both kept and a revoked one never comes back. The running
// station reads the file again whenever its stamp changes.
import { constants } from "node:fs";
import { open, readFile, stat, unlink } from "node:fs/promises";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { writePrivateSoon } from "../ops/files.ts";
import { wall } from "../ops/fibers.ts";

export const GUEST_TOKENS_FILE = "guest-tokens.json";
export const GUEST_TOKENS_LOCK = "guest-tokens.lock";
export const guestTokensPath = (data: string) => join(data, GUEST_TOKENS_FILE);
const lockPath = (data: string) => join(data, GUEST_TOKENS_LOCK);

/// What a token may do: `guest` its own chats only; `read` read the home workspace's chats and nothing else (it starts
/// no agent); `workspace` read the home workspace's chats and write only its own. No scope reaches a member's chat to
/// write in it. A token that writes starts agents, which run as the station's OS user (no OS sandbox).
export const GUEST_SCOPES = ["guest", "read", "workspace"] as const;
export type GuestScope = (typeof GUEST_SCOPES)[number];

export type GuestToken = { id: string; label: string; scope: GuestScope; hash: string; createdAt: number; workspace: string };
/// A token as it is shown: never its hash or the token.
export type GuestTokenView = Omit<GuestToken, "hash">;
export type GuestTokens = { version: 1; tokens: GuestToken[] };

/// How many tokens a station keeps, how long a label is, how large the file may be.
export const GUEST_TOKENS_MOST = 64;
export const GUEST_LABEL_MOST = 40;
export const GUEST_TOKENS_FILE_MOST = 1024 * 1024;
/// The lock: waited for this long at most, and taken over once its holder wrote it this long ago.
export const GUEST_LOCK_WAIT_MS = 5_000;
export const GUEST_LOCK_STALE_MS = 30_000;
const TOKEN = /^sfg_[A-Za-z0-9_-]{43}$/;
const ID = /^g_[0-9a-f]{8}$/;
const HASH = /^[0-9a-f]{64}$/;

/// Said when a token that writes is made: what it lets a program on this machine do.
export const GUEST_WRITES_RUN_AS_USER =
  "note: a guest or workspace token starts agents that run as this station's OS user (no OS sandbox): give it only to programs you trust as that user. A read token starts nothing.";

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

/// The file's tokens; anything malformed (a token with no workspace among it) is refused whole: no one gets in.
export function parseGuestTokens(text: string): GuestTokens {
  const raw = JSON.parse(text);
  if (raw === null || typeof raw !== "object" || raw.version !== 1 || !Array.isArray(raw.tokens)) throw new Error("guest-tokens.json: not version 1");
  const tokens: GuestToken[] = [];
  for (const t of raw.tokens) {
    if (t === null || typeof t !== "object" || typeof t.id !== "string" || !ID.test(t.id) || typeof t.hash !== "string" || !HASH.test(t.hash)
      || typeof t.createdAt !== "number" || !Number.isSafeInteger(t.createdAt) || typeof t.workspace !== "string" || t.workspace === "") throw new Error("guest-tokens.json: a malformed token");
    tokens.push({ id: t.id, label: cleanGuestLabel(t.label), scope: guestScopeOf(t.scope), hash: t.hash, createdAt: t.createdAt, workspace: t.workspace });
  }
  return { version: 1, tokens };
}

/// Reads the file on one descriptor opened without following a link, checked to be a regular file of 1 MiB at most;
/// none there: no tokens.
export async function readGuestTokens(data: string): Promise<GuestTokens> {
  let file;
  try {
    file = await open(guestTokensPath(data), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, tokens: [] };
    throw error;
  }
  try {
    const s = await file.stat();
    if (!s.isFile() || s.size > GUEST_TOKENS_FILE_MOST) throw new Error("guest-tokens.json is not a plain file of 1 MiB at most");
    return parseGuestTokens(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

export const writeGuestTokens = (data: string, tokens: GuestTokens) => writePrivateSoon(guestTokensPath(data), JSON.stringify(tokens, null, 2) + "\n");

/// Runs `f` holding `<data>/guest-tokens.lock` (the protocol Pion's `station_ops/src/guest.pion` keeps too).
export async function withGuestTokensLock<A>(data: string, f: () => Promise<A>): Promise<A> {
  const path = lockPath(data);
  const until = wall.now() + GUEST_LOCK_WAIT_MS;
  for (let wait = 10; ; wait = Math.min(wait * 2, 200)) {
    try {
      const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        await file.writeFile(JSON.stringify({ pid: process.pid, at: wall.now() }));
      } finally {
        await file.close();
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // Its holder gone without letting go (a crash): taken over once it is old.
    let at = Number.NaN;
    try {
      at = Number(JSON.parse(await readFile(path, "utf8")).at);
    } catch {
      at = (await stat(path).catch(() => null))?.mtimeMs ?? Number.NaN;
    }
    if (Number.isFinite(at) && wall.now() - at > GUEST_LOCK_STALE_MS) {
      await unlink(path).catch(() => {});
      continue;
    }
    if (wall.now() > until) throw new Error("guest-tokens.json is being changed by another process: try again in a moment");
    await wall.sleep(wait);
  }
  try {
    return await f();
  } finally {
    await unlink(path).catch(() => {});
  }
}

/// A new token for home workspace `workspace`, kept by its hash, the token itself answered once. `now` the machine's
/// time. None made while the station is in no workspace.
export async function createGuestToken(data: string, label: unknown, scope: unknown, now: number, workspace: string | null): Promise<GuestTokenView & { token: string }> {
  const made = { label: cleanGuestLabel(label), scope: guestScopeOf(scope) };
  if (workspace === null || workspace === "") throw new Error("this station is in no workspace yet: enroll it before making guest tokens");
  return withGuestTokensLock(data, async () => {
    const kept = await readGuestTokens(data);
    if (kept.tokens.length >= GUEST_TOKENS_MOST) throw new Error(`a station keeps at most ${GUEST_TOKENS_MOST} guest tokens: revoke one first`);
    let id: string;
    do id = `g_${randomBytes(4).toString("hex")}`; while (kept.tokens.some((t) => t.id === id));
    const token = `sfg_${randomBytes(32).toString("base64url")}`;
    const row: GuestToken = { id, ...made, hash: hashGuestToken(token), createdAt: now, workspace };
    await writeGuestTokens(data, { version: 1, tokens: [...kept.tokens, row] });
    return { ...guestView(row), token };
  });
}

/// Revokes a token; whether there was one.
export async function revokeGuestToken(data: string, id: string): Promise<boolean> {
  return withGuestTokensLock(data, async () => {
    const kept = await readGuestTokens(data);
    const tokens = kept.tokens.filter((t) => t.id !== id);
    if (tokens.length === kept.tokens.length) return false;
    await writeGuestTokens(data, { version: 1, tokens });
    return true;
  });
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
/// or a push comes, never on a timer). An unreadable or malformed file lets no one in.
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

  /// The token `id` if it still counts for home workspace `home` (null: the station is in none, or was removed).
  async current(id: string, home: string | null): Promise<GuestToken | null> {
    const t = (await this.tokens()).find((x) => x.id === id);
    return t !== undefined && home !== null && t.workspace === home ? t : null;
  }

  async match(authorization: string | undefined, home: string | null): Promise<GuestToken | null> {
    const m = /^Bearer (\S+)$/i.exec(authorization ?? "");
    if (m === null || home === null) return null;
    const t = matchGuestToken(await this.tokens(), m[1]!);
    return t !== null && t.workspace === home ? t : null;
  }
}
