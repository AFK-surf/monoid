// The local guest API's tokens (`<data>/guest-tokens.db`, apart from config.json): each kept only as the SHA-256 of
// what was handed out once (`sfg_<43 base64url chars>`), with an id, a label, a scope and the home workspace it was
// made for (a token counts only while that is still the station's home). A token is never written in the clear. The
// file is one SQLite table in DELETE journal mode, made 0600 and never opened through a link; Pion's
// `station_main/src/guest_store_os.pion` keeps the same file and table. A token is made (`COUNT` < 64, `INSERT`) and
// revoked (`DELETE`) each in one `BEGIN IMMEDIATE` transaction, so the station's admin routes and `stillfail guest
// token …`, of either engine, never lose one or bring a revoked one back. The running station waits on no other
// process (a busy timeout of 0: a table another is writing is answered as not read now, 503); the CLI waits 5 s.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

export const GUEST_TOKENS_DB = "guest-tokens.db";
export const guestTokensPath = (data: string) => join(data, GUEST_TOKENS_DB);

/// What a token may do: `guest` its own chats only; `read` read the home workspace's chats and nothing else (it starts
/// no agent); `workspace` read the home workspace's chats and write only its own. No scope reaches a member's chat to
/// write in it. A token that writes starts agents, which run as the station's OS user (no OS sandbox).
export const GUEST_SCOPES = ["guest", "read", "workspace"] as const;
export type GuestScope = (typeof GUEST_SCOPES)[number];

export type GuestToken = { id: string; label: string; scope: GuestScope; hash: string; createdAt: number; workspace: string };
/// A token as it is shown: never its hash or the token.
export type GuestTokenView = Omit<GuestToken, "hash">;

/// How many tokens a station keeps, how long a label is.
export const GUEST_TOKENS_MOST = 64;
export const GUEST_LABEL_MOST = 40;
/// How long a write another process holds is waited for: the CLI's (the station's own loop waits on none).
export const GUEST_CLI_BUSY_MS = 5_000;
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

/// Said when another process is writing the tokens and the station's loop would not wait for it.
export const GUEST_TOKENS_BUSY = "guest-tokens.db is being changed by another process: try again in a moment";
export class GuestTokensBusy extends Error {
  constructor() {
    super(GUEST_TOKENS_BUSY);
  }
}
const busy = (error: unknown) => /database is locked|SQLITE_BUSY/i.test((error as Error)?.message ?? "");

const SCHEMA = "CREATE TABLE IF NOT EXISTS guest_tokens (id TEXT PRIMARY KEY, label TEXT NOT NULL, scope TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL, workspace TEXT NOT NULL)";

/// A row as kept; anything malformed (a token with no workspace among them) is refused whole: no one gets in.
function tokenOf(r: Record<string, unknown>): GuestToken {
  const { id, label, scope, hash, created_at: at, workspace } = r;
  if (typeof id !== "string" || !ID.test(id) || typeof hash !== "string" || !HASH.test(hash) || typeof at !== "number" || !Number.isSafeInteger(at)
    || typeof workspace !== "string" || workspace === "") throw new Error("guest-tokens.db: a malformed token");
  return { id, label: cleanGuestLabel(label), scope: guestScopeOf(scope), hash, createdAt: at, workspace };
}

/// `<data>/guest-tokens.db`, one connection opened as it is first needed: the file made 0600 if not there, and found
/// a regular file on a descriptor opened with O_NOFOLLOW, before SQLite opens it. `busyMs`: how long another process's
/// write is waited for (the station: 0).
export class GuestTokenDb {
  readonly data: string;
  readonly busyMs: number;
  #db: DatabaseSync | null = null;
  #opening: Promise<DatabaseSync> | null = null;
  /// This process's own writes: SQLite's data_version changes only for another connection's.
  #own = 0;
  constructor(data: string, busyMs: number) {
    this.data = data;
    this.busyMs = busyMs;
  }

  async #conn(): Promise<DatabaseSync> {
    if (this.#db !== null) return this.#db;
    this.#opening ??= (async () => {
      const path = guestTokensPath(this.data);
      const file = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        if (!(await file.stat()).isFile()) throw new Error("guest-tokens.db is not a plain file");
        await file.chmod(0o600);
      } finally {
        await file.close();
      }
      const db = new DatabaseSync(path, { timeout: this.busyMs });
      try {
        db.exec("PRAGMA journal_mode = DELETE");
        db.exec(SCHEMA);
      } catch (error) {
        db.close();
        throw busy(error) ? new GuestTokensBusy() : error;
      }
      return db;
    })().finally(() => {
      this.#opening = null;
    });
    this.#db = await this.#opening;
    return this.#db;
  }

  #read<A>(f: () => A): A {
    try {
      return f();
    } catch (error) {
      throw busy(error) ? new GuestTokensBusy() : error;
    }
  }

  /// Every kept token (a malformed table: an error).
  async tokens(): Promise<GuestToken[]> {
    const db = await this.#conn();
    return this.#read(() => db.prepare("SELECT id, label, scope, hash, created_at, workspace FROM guest_tokens ORDER BY created_at, id LIMIT 256").all()).map(tokenOf);
  }

  /// What changes whenever a process changed the tokens.
  async stamp(): Promise<string> {
    const db = await this.#conn();
    const v = this.#read(() => db.prepare("PRAGMA data_version").get())?.data_version;
    return `${v}:${this.#own}`;
  }

  async #write<A>(f: (db: DatabaseSync) => A): Promise<A> {
    const db = await this.#conn();
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      throw busy(error) ? new GuestTokensBusy() : error;
    }
    try {
      const out = f(db);
      db.exec("COMMIT");
      this.#own++;
      return out;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw busy(error) ? new GuestTokensBusy() : error;
    }
  }

  /// A new token for home workspace `workspace`, kept by its hash, the token itself answered once. `now` the
  /// machine's time. None made while the station is in no workspace.
  async create(label: unknown, scope: unknown, now: number, workspace: string | null): Promise<GuestTokenView & { token: string }> {
    const made = { label: cleanGuestLabel(label), scope: guestScopeOf(scope) };
    if (workspace === null || workspace === "") throw new Error("this station is in no workspace yet: enroll it before making guest tokens");
    const token = `sfg_${randomBytes(32).toString("base64url")}`;
    for (let i = 0; i < 8; i++) {
      const row: GuestToken = { id: `g_${randomBytes(4).toString("hex")}`, ...made, hash: hashGuestToken(token), createdAt: now, workspace };
      const kept = await this.#write((db) => {
        const n = Number(db.prepare("SELECT COUNT(*) AS n FROM guest_tokens").get()?.n ?? 0);
        if (n >= GUEST_TOKENS_MOST) throw new Error(`a station keeps at most ${GUEST_TOKENS_MOST} guest tokens: revoke one first`);
        if (db.prepare("SELECT 1 AS one FROM guest_tokens WHERE id = ?").get(row.id) !== undefined) return false;
        db.prepare("INSERT INTO guest_tokens (id, label, scope, hash, created_at, workspace) VALUES (?, ?, ?, ?, ?, ?)").run(row.id, row.label, row.scope, row.hash, row.createdAt, row.workspace);
        return true;
      });
      if (kept) return { ...guestView(row), token };
    }
    throw new Error("no free guest token id: try again");
  }

  /// Revokes a token; whether there was one.
  revoke(id: string): Promise<boolean> {
    return this.#write((db) => Number(db.prepare("DELETE FROM guest_tokens WHERE id = ?").run(id).changes) > 0);
  }

  close(): void {
    this.#db?.close();
    this.#db = null;
  }
}

/// The token a request's bearer is, compared in constant time against every kept hash; null: none.
export function matchGuestToken(tokens: readonly GuestToken[], bearer: string): GuestToken | null {
  if (!TOKEN.test(bearer)) return null;
  const asked = Buffer.from(hashGuestToken(bearer), "hex");
  let found: GuestToken | null = null;
  for (const t of tokens) if (timingSafeEqual(asked, Buffer.from(t.hash, "hex")) && found === null) found = t;
  return found;
}

/// The tokens as `guest-tokens.db` has them now, read again only when its stamp changed (looked at as a request or a
/// push comes, never on a timer). A malformed table lets no one in; one another process is writing now throws
/// `GuestTokensBusy` (a request is answered 503, a stream kept until the next look).
export class GuestTokenCache {
  #stamp = "";
  #tokens: GuestToken[] = [];
  readonly db: GuestTokenDb;
  constructor(db: GuestTokenDb) {
    this.db = db;
  }

  async tokens(): Promise<GuestToken[]> {
    const now = await this.db.stamp();
    if (now !== this.#stamp) {
      try {
        this.#tokens = await this.db.tokens();
      } catch (error) {
        if (error instanceof GuestTokensBusy) throw error;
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
