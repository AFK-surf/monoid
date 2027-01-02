import { ulid } from "ulid";
import { clock, nowSeconds, type EmailProof, type Identity } from "../auth";
import { publicOrigins } from "../compat";
import { allRelayUrls, MAX_RELAYS, parseRelays, relays, sameUrl, WAY_KINDS, waysOf } from "../relays";
import type { AccountEvent, AddedView, InvitationView, MeView, MemberView, Role, ViewTold, WorkspaceSummary, WorkspaceUiConfig, WorkspaceUiPolicy, WorkspaceView } from "../types";
import { deletingInvariantOk, workspaceMembersWithDeleting } from "./members";
import { activeProvisionKeys } from "./stations";
import type { DirectoryDb, DirectoryHost, DirectorySql } from "./db";
import { capsOf, standardOf, workspaceCapsOf } from "./caps";
import { LIST, MANAGERS, PLANS, ROLES, SHOWN_PICTURE, cleanEmoji, cleanIcon, cleanName, cleanPicture, fail, marks, offOf, viewTold, type AccountCaps, type AlikeView, type ChangedView, type Row, type UiReader, type WorkspaceCaps, parseUiPolicy, policyOfView, resolveUiConfig } from "./types";

const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
function normalizeCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const bare = value.toUpperCase().replace(/[\s-]/g, "");
  return bare.length === 12 && [...bare].every((c) => CODE_ALPHABET.includes(c))
    ? `${bare.slice(0, 4)}-${bare.slice(4, 8)}-${bare.slice(8)}`
    : null;
}

function isAdminEmail(env: { ADMIN_EMAIL?: string }, email: string, sub?: string): boolean {
  return Boolean(env.ADMIN_EMAIL && !(sub?.startsWith("apple_") || sub?.startsWith("pw-")) && email.toLowerCase() === env.ADMIN_EMAIL.toLowerCase());
}

// ── account reads and Apple links, for any db giving SQL ───────────────

/** What scoped identity assertions read of an account: never its email. */
export type IdentityProfile = { blocked: boolean; name: string; picture: string; instanceId?: string };

/** Read-only profile and blocked state for scoped identity assertions (never includes email or mutates rows). */
export function queryIdentityProfile(db: Pick<DirectorySql, "one">, sub: string): IdentityProfile | null {
  const row = db.one(`SELECT blocked, name, ${SHOWN_PICTURE} AS picture, instance_id FROM users WHERE sub = ?`, sub);
  if (!row) return null;
  const instanceId = typeof row.instance_id === "string" && row.instance_id.length > 0 ? row.instance_id : undefined;
  return {
    blocked: Boolean(row.blocked),
    name: String(row.name ?? ""),
    picture: String(row.picture ?? ""),
    ...(instanceId ? { instanceId } : {}),
  };
}

/** Returns `users.instance_id` for `sub`, lazily backfilling a new UUID if the legacy row has none; returns `null` when absent. */
export function ensureUserInstanceId(db: Pick<DirectorySql, "ctx" | "one" | "run">, sub: string): string | null {
  return db.ctx.storage.transactionSync(() => {
    const row = db.one("SELECT instance_id FROM users WHERE sub = ?", sub);
    if (!row) return null;
    if (typeof row.instance_id === "string" && row.instance_id.length > 0) return row.instance_id;
    const id = crypto.randomUUID();
    db.run("UPDATE users SET instance_id = ? WHERE sub = ?", id, sub);
    return id;
  });
}

/** The account a verified Sign in with Apple identity is (`lookupAppleAccount`). */
export type AppleAccount = { status: "linked" | "conflict"; account: { sub: string; email: string; name: string; picture: string } } | { status: "new" };

/**
 * Resolves a verified Sign in with Apple identity:
 * - `linked`: `appleSub` is already linked to a live user row in `apple_identities`.
 * - `conflict`: `appleSub` is new, but an existing non-`pw-` user already holds `email` (caller must require email OTP before linking).
 * - `new`: no existing link or matching email; safe to create a new `apple_` account.
 */
export function lookupAppleAccount(db: Pick<DirectorySql, "one" | "run"> & Pick<DirectoryDb, "lowerEmails">, appleSub: string, email: string): AppleAccount {
  const linked = db.one("SELECT user_sub FROM apple_identities WHERE apple_sub = ?", appleSub);
  if (linked) {
    const user = db.one("SELECT sub, email, name, picture FROM users WHERE sub = ?", linked.user_sub as string);
    if (user) {
      return {
        status: "linked",
        account: { sub: user.sub as string, email: user.email as string, name: user.name as string, picture: user.picture as string },
      };
    }
    // Stale link after user deletion: clean up and fall through.
    db.run("DELETE FROM apple_identities WHERE apple_sub = ?", appleSub);
  }
  db.lowerEmails();
  const existing = db.one(
    "SELECT sub, email, name, picture FROM users WHERE email_lower = ? AND sub NOT LIKE 'pw-%' ORDER BY created_at, rowid LIMIT 1",
    email.toLowerCase(),
  );
  if (existing) {
    return {
      status: "conflict",
      account: { sub: existing.sub as string, email: existing.email as string, name: existing.name as string, picture: existing.picture as string },
    };
  }
  return { status: "new" };
}

/** Records or updates the link from an Apple `sub` to an account `sub`, keeping any previously stored refresh token when a new one is absent. */
export function upsertAppleLink(db: Pick<DirectorySql, "run">, appleSub: string, userSub: string, email: string, refreshToken: string | null): void {
  const now = nowSeconds();
  db.run(
    `INSERT INTO apple_identities (apple_sub, user_sub, email, refresh_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (apple_sub) DO UPDATE SET
       user_sub = excluded.user_sub,
       email = excluded.email,
       refresh_token = COALESCE(excluded.refresh_token, apple_identities.refresh_token),
       updated_at = excluded.updated_at`,
    appleSub,
    userSub,
    email.toLowerCase(),
    refreshToken,
    now,
    now,
  );
}

/** What an account's SQL reads and writes of it take: a transaction, its rows, and its emails lowered. */
type AccountSql = Pick<DirectorySql, "ctx" | "one" | "run"> & Pick<DirectoryDb, "lowerEmails">;

/**
 * The first account signed in with `email` (lowered), never App Store review's (`pw-`) and, for an administrator's
 * email (`isAdmin`), never an unlinked Apple account (`apple_`) shadowing it; undefined for none.
 */
export function accountByEmail(db: Pick<DirectorySql, "one"> & Pick<DirectoryDb, "lowerEmails">, email: string, isAdmin: (email: string) => boolean) {
  db.lowerEmails();
  return db.one(
    `SELECT sub, name, picture FROM users WHERE email_lower = ? AND sub NOT LIKE 'pw-%'${isAdmin(email) ? " AND sub NOT LIKE 'apple_%'" : ""} ORDER BY created_at, rowid LIMIT 1`,
    email.toLowerCase(),
  );
}

/**
 * Atomically looks up or inserts a minimal `users` row for a scoped identity sign-in (e.g. monoid.link) without
 * calling `upsertUser`, running sign-in hooks, joining added workspaces, or claiming pending rights: matched by email
 * (`accountByEmail`) where `opts.matchEmail`.
 */
export function ensureIdentityAccount(db: AccountSql, identity: Identity, opts: { matchEmail: boolean }, isAdmin: (email: string) => boolean): { sub: string; name: string; picture: string; blocked: boolean } {
  return db.ctx.storage.transactionSync(() => {
    const bySub = db.one(`SELECT sub, name, ${SHOWN_PICTURE} AS picture, blocked FROM users WHERE sub = ?`, identity.sub);
    if (bySub) {
      return {
        sub: String(bySub.sub),
        name: String(bySub.name ?? ""),
        picture: String(bySub.picture ?? ""),
        blocked: Boolean(bySub.blocked),
      };
    }
    if (opts.matchEmail) {
      const matched = accountByEmail(db, identity.email, isAdmin);
      if (matched) {
        const row = db.one(`SELECT sub, name, ${SHOWN_PICTURE} AS picture, blocked FROM users WHERE sub = ?`, String(matched.sub));
        if (row) {
          return {
            sub: String(row.sub),
            name: String(row.name ?? ""),
            picture: String(row.picture ?? ""),
            blocked: Boolean(row.blocked),
          };
        }
      }
    }
    const now = nowSeconds();
    db.run(
      "INSERT INTO users (sub, email, email_lower, name, picture, created_at, last_seen, instance_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      identity.sub,
      identity.email,
      identity.email.toLowerCase(),
      identity.name,
      identity.picture,
      now,
      now,
      crypto.randomUUID(),
    );
    return { sub: identity.sub, name: identity.name, picture: identity.picture, blocked: false };
  });
}

/**
 * The account a federated sign-in (`issuer`, `externalSub`) is, in one transaction: the one linked to it, else the
 * first with its `email` (`accountByEmail`) linked now, else a new one (`externalSub` itself where it is a free
 * `usr_` subject, else `fallback`) linked now. Throws `afk_email_already_linked` where that account is linked to
 * another subject of the issuer, `afk_subject_in_use` where `fallback` is taken.
 */
export function linkFederatedAccount(db: AccountSql, issuer: string, externalSub: string, email: string, fallback: string, isAdmin: (email: string) => boolean) {
  return db.ctx.storage.transactionSync(() => {
    const link = db.one("SELECT u.sub, u.name, u.picture FROM federated_identities f LEFT JOIN users u ON u.sub = f.user_sub WHERE issuer = ? AND external_sub = ?", issuer, externalSub);
    const now = nowSeconds();
    if (link?.sub) {
      db.run("UPDATE federated_identities SET email = ?, updated_at = ? WHERE issuer = ? AND external_sub = ?", email, now, issuer, externalSub);
      return { status: "linked" as const, sub: String(link.sub), name: String(link.name), picture: String(link.picture) };
    }
    if (link) db.run("DELETE FROM federated_identities WHERE issuer = ? AND external_sub = ?", issuer, externalSub);
    const existing = accountByEmail(db, email, isAdmin);
    let sub: string;
    if (existing) {
      sub = String(existing.sub);
      if (db.one("SELECT 1 FROM federated_identities WHERE issuer = ? AND user_sub = ? LIMIT 1", issuer, sub)) throw new Error("afk_email_already_linked");
    } else {
      const occupied = (candidate: string) => db.one("SELECT sub FROM users WHERE sub = ? UNION ALL SELECT user_sub FROM federated_identities WHERE user_sub = ? LIMIT 1", candidate, candidate);
      const direct = /^usr_[A-Za-z0-9_-]{1,120}$/.test(externalSub) && !occupied(externalSub);
      sub = direct ? externalSub : fallback;
      if (!direct && occupied(sub)) throw new Error("afk_subject_in_use");
    }
    db.run("INSERT INTO federated_identities (issuer, external_sub, user_sub, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", issuer, externalSub, sub, email, now, now);
    return existing ? { status: "linked" as const, sub, name: String(existing.name), picture: String(existing.picture) } : { status: "new" as const, sub };
  });
}

// ── workspaces, accounts, sign-in, and view diffs ───────────────────────

export class DirectoryWorkspaces {
  #db: DirectoryDb;
  #host: DirectoryHost;

  constructor(db: DirectoryDb, host: DirectoryHost) {
    this.#db = db;
    this.#host = host;
  }

  /**
   * A workspace changed: its members (and `also`) are told, with `workspaces`
   * too when what their lists show changed (a name, a role, a count).
   */
  changed(workspace: string, list: boolean, also: Iterable<string> = [], only: "lock" | "requests" | null = null, stations: "all" | "full" | "none" = "all", membershipsChanged = false): ChangedView | null {
    if (stations !== "none") {
      const targets = stations === "full" ? this.#db.fullStationsIn(workspace) : this.#db.stationsIn(workspace);
      for (const station of targets) this.#host.sendState(station);
    }
    if (only !== null) {
      const said = only === "lock" ? { lock: { head: this.#host.lockHead(workspace), locked: this.#host.locked(workspace) } } : { requests: true as const };
      this.#host.tell([...this.#db.members(workspace), ...also], { type: "workspace", id: workspace, ...said });
      return null;
    }
    // Each member is told what changed of the view and of their entry of the list (`#told`), so their devices read
    // neither again: every device of every member read both whole at each change (the locks' end to end, 2026-11-15:
    // of an account's 187 requests in a minute, 49 `/v1/me` and 61 the view). Those whose role changed, or who were not
    // members before, get the view whole as before (what they see of it changed beyond what the others are told), and
    // whoever else is told (`also`: taken out, or invited) the list read again.
    // When `membershipsChanged` is set, managers receive a plain `{ type: "workspace", id }` refresh hint so they read
    // live `station_memberships` with a fresh GET rather than ever pushing peer owners over WebSocket frames.
    // (who is told never hangs on what is told: the members as the Directory has them, whatever `#told` comes to)
    const subs = this.#db.members(workspace);
    const plain: AccountEvent = { type: "workspace", id: workspace };
    const groups = new Map<string, { subs: string[]; events: AccountEvent[] }>();
    let kept: ChangedView | null = null;
    try {
      const told = this.#told(workspace, membershipsChanged);
      kept = told ? { now: told.now, rev: told.rev[1] } : null;
      const roles = new Map((told?.now.members ?? []).map((m) => [m.sub, m.role]));
      const before = new Map((told?.before?.members ?? []).map((m) => [m.sub, m.role]));
      // What the workspace's policy turns off, for each as they are now, before and after: by their role and account.
      const policies = told ? [policyOfView(told.before), policyOfView(told.now)] as const : [null, null] as const;
      const readerOf = (sub: string, manager: boolean): UiReader => ({ manager, sub });
      const into = (key: string, sub: string, events: () => AccountEvent[]) => {
        let group = groups.get(key);
        if (!group) groups.set(key, (group = { subs: [], events: events() }));
        group.subs.push(sub);
      };
      for (const sub of subs) {
        const role = roles.get(sub);
        if (role === undefined || !told) {
          into("plain", sub, () => [...(list ? [LIST] : []), plain]);
          continue;
        }
        const same = told.before !== null && before.get(sub) === role;
        const manager = MANAGERS.includes(role);
        const patch = same && !(membershipsChanged && manager);
        const reader = readerOf(sub, manager);
        const ui = { prev: resolveUiConfig(policies[0], reader), next: resolveUiConfig(policies[1], reader) };
        into(`${role}|${patch}|${JSON.stringify(ui.prev)}|${JSON.stringify(ui.next)}`, sub, () => [...(list ? [{ type: "workspaces", entry: told.entry(role, ui.next) } as AccountEvent] : []), patch ? { type: "workspace", id: workspace, rev: told.rev, ...told.change(manager, ui) } : plain]);
      }
    } catch (error) {
      // What tells a change never fails the request it follows (2026-11-15: a first version answered 500 to an
      // invitation already made): the view as last told let go of and begun again from now, at a version above any
      // before, and every member told plainly, as before there were versions.
      console.warn(`told: ${workspace}'s view as last told not read (${error instanceof Error ? error.message : String(error)}); its members told plainly, told anew from now`);
      groups.clear();
      groups.set("plain", { subs, events: [...(list ? [LIST] : []), plain] });
      kept = this.#toldAnew(workspace);
    }
    const others = [...new Set(also)].filter((sub) => !subs.includes(sub));
    if (others.length > 0) groups.set("others", { subs: others, events: [...(list ? [LIST] : []), plain] });
    for (const { subs: targetSubs, events } of groups.values()) this.#host.tell(targetSubs, ...events);
    return kept;
  }

  /** A workspace's view as last told let go of, and kept again as it is now at a version above the one let go of and
   * this second's thousandths (`#told`); where even that fails, none kept, the next change beginning it. */
  #toldAnew(workspace: string): ChangedView | null {
    try {
      const was = this.#db.one("SELECT rev FROM told WHERE workspace = ?", workspace);
      this.#db.run("DELETE FROM told WHERE workspace = ?", workspace);
      const now = this.#alike(workspace);
      if (!now) return null;
      const rev = Math.max(nowSeconds() * 1000, typeof was?.rev === "number" ? was.rev + 1 : 0);
      this.#db.run("INSERT INTO told (workspace, rev, view) VALUES (?, ?, ?)", workspace, rev, JSON.stringify(now));
      return { now, rev };
    } catch (error) {
      console.warn(`told: ${workspace}'s view not kept anew (${error instanceof Error ? error.message : String(error)})`);
      return null;
    }
  }

  /** Tells managers of other workspaces sharing any station with `workspace` to refresh their `station_memberships` via a fresh GET. */
  notifyStationPeers(workspace: string, skip: Iterable<string> = []): void {
    const skipped = new Set(skip);
    for (const other of this.#db.peerWorkspaces(workspace)) {
      if (!skipped.has(other)) this.changed(other, false, [], null, "none", true);
    }
  }

  /** What a workspace's view says alike to every member: `#view` but the viewer's role, lock requests, and
   * `station_memberships` (which is computed live on GET alone), the managers' parts (invitations, added) of it,
   * `rigs` with none too. */
  #alike(id: string, includeManager = true): AlikeView | null {
    return this.#alikeOf(id, includeManager)?.view ?? null;
  }

  #alikeOf(id: string, includeManager = true): { view: AlikeView } | null {
    const w = this.#db.one("SELECT w.id, w.name, w.created_by, w.created_at, w.relays, w.ways_off, w.emoji, w.icon, w.ui_config FROM workspaces w WHERE w.id = ?", id);
    if (!w) return null;
    return { view: this.#alikeFrom(id, w, includeManager) };
  }

  #alikeFrom(id: string, w: Row, includeManager: boolean): AlikeView {
    const members = this.#db.rows(`
      SELECT m.sub, COALESCE(u.email, '') AS email, COALESCE(u.name, '') AS name, COALESCE(${SHOWN_PICTURE}, '') AS picture, m.role, m.added_at
      FROM members m LEFT JOIN users u ON u.sub = m.sub WHERE m.workspace = ? ORDER BY m.added_at`, id) as unknown as MemberView[];
    const stations = this.#db.stationViews(id).map(({ workspace: _, ...station }) => station);
    const invitations = includeManager ? (this.#db.rows("SELECT id, role, email, created_by, expires_at FROM invitations WHERE workspace = ? AND expires_at > ? ORDER BY expires_at", id, nowSeconds()) as unknown as InvitationView[]) : [];
    const added = includeManager ? (this.#db.rows("SELECT email, role, added_by, added_at FROM added WHERE workspace = ? ORDER BY added_at", id) as unknown as AddedView[]) : [];
    const ownRelays = parseRelays(w.relays);
    const waysOff = parseRelays(w.ways_off);
    const provisionKeys = includeManager ? activeProvisionKeys(this.#db, id) : [];
    return { id, name: w.name as string, ...(provisionKeys.length > 0 ? { provision_keys: provisionKeys } : {}), ...marks(w.emoji, w.icon), created_at: w.created_at as number, members, stations, ...policyField(w.ui_config), rigs: this.#db.rigViews(id), invitations, added, relays: ownRelays, ...(waysOff.length > 0 ? { ways_off: waysOff } : {}), ways: waysOf(this.#db.relays(this.#host.meshRelays()), ownRelays, waysOff), lock: this.#host.lockHead(id), ...(this.#host.locked(id) ? { locked: true } : {}) };
  }

  #told(workspace: string, bump = false): { before: AlikeView | null; now: AlikeView; rev: [number, number]; change: (manager: boolean, ui: { prev: WorkspaceUiConfig | null; next: WorkspaceUiConfig | null }) => ViewTold; entry: (role: Role, ui: WorkspaceUiConfig | null) => WorkspaceSummary } | null {
    const alike = this.#alikeOf(workspace);
    if (!alike) return null;
    const now = alike.view;
    const kept = this.#db.one("SELECT rev, view FROM told WHERE workspace = ?", workspace);
    const before = kept ? (JSON.parse(kept.view as string) as AlikeView) : null;
    const text = JSON.stringify(now);
    const was = kept ? (kept.rev as number) : nowSeconds() * 1000;
    const moved = !kept || kept.view !== text || bump;
    const rev: [number, number] = [was, kept && moved ? was + 1 : was];
    if (moved) this.#db.run("INSERT INTO told (workspace, rev, view) VALUES (?, ?, ?) ON CONFLICT (workspace) DO UPDATE SET rev = excluded.rev, view = excluded.view", workspace, rev[1], text);
    const { members, stations, rigs, ...rest } = now;
    return {
      before,
      now,
      rev,
      change: (manager, ui) => (before === null ? {} : viewTold(before, now, manager, ui)),
      entry: (role, ui) => ({ id: now.id, name: now.name, ...marks(rest.emoji, rest.icon), role, created_at: now.created_at, stations: stations.length, rigs: rigs.length, members: members.length, rev: rev[1], relays: now.relays, ...(now.ways_off ? { ways_off: now.ways_off } : {}), ...(ui ? { ui_config: ui } : {}) }) as WorkspaceSummary,
    };
  }

  /**
   * The account a sign-in that proved it holds `email` (Google's, or a code sent to it: login.ts) is, with the name and
   * picture it has: the one `sub` already is, else the first signed in with that email, so whoever signed up one way and
   * signs in the other is the same account, with its workspaces; null for a new one. App Store review's (`pw-`,
   * password.ts) is nobody's but its own, and an unlinked Apple account (`apple_`) never shadows ADMIN_EMAIL's Google account.
   */
  accountFor(sub: string, email: string): { sub: string; name: string; picture: string } | null {
    const row = this.#db.one("SELECT sub, name, picture FROM users WHERE sub = ?", sub) ?? this.#accountByEmail(email);
    return row ? { sub: row.sub as string, name: row.name as string, picture: row.picture as string } : null;
  }

  /** Read-only profile and blocked state for scoped identity assertions (`queryIdentityProfile`). */
  identityProfile(sub: string): IdentityProfile | null {
    return queryIdentityProfile(this.#db, sub);
  }

  /** `users.instance_id` for `sub`, backfilled when missing (`ensureUserInstanceId`). */
  userInstanceId(sub: string): string | null {
    return ensureUserInstanceId(this.#db, sub);
  }

  /** `ensureIdentityAccount` of this Directory. */
  ensureIdentityUser(identity: Identity, opts: { matchEmail: boolean }): { sub: string; name: string; picture: string; blocked: boolean } {
    return ensureIdentityAccount(this.#db, identity, opts, (email) => isAdminEmail(this.#db.env, email));
  }

  #accountByEmail(email: string) {
    return accountByEmail(this.#db, email, (e) => isAdminEmail(this.#db.env, e));
  }

  /** `linkFederatedAccount` of this Directory. */
  federatedAccount(issuer: string, externalSub: string, email: string, fallback: string) {
    return linkFederatedAccount(this.#db, issuer, externalSub, email, fallback, (e) => isAdminEmail(this.#db.env, e));
  }

  /** A verified Sign in with Apple identity's account (`lookupAppleAccount`). */
  appleAccount(appleSub: string, email: string): AppleAccount {
    return lookupAppleAccount(this.#db, appleSub, email);
  }

  /** Links an Apple `sub` to an account (`upsertAppleLink`). */
  linkApple(appleSub: string, userSub: string, email: string, refreshToken: string | null): void {
    upsertAppleLink(this.#db, appleSub, userSub, email, refreshToken);
  }

  upsertUser(identity: Identity, proof?: EmailProof, expectedInstanceId?: string, onlyOrg?: string): { created: boolean; instanceId: string } {
    const tx = this.#db.ctx.storage.transactionSync(() => {
      const old = this.#db.one("SELECT email, name, picture, instance_id FROM users WHERE sub = ?", identity.sub);
      if (expectedInstanceId !== undefined) {
        const currentInstanceId = typeof old?.instance_id === "string" && old.instance_id.length > 0 ? old.instance_id : undefined;
        if (!old || currentInstanceId !== expectedInstanceId) fail(401, "unauthorized");
      }
      const nextName = identity.name || ((old?.name as string | undefined) ?? "");
      const nextPicture = identity.picture || ((old?.picture as string | undefined) ?? "");
      const nextInstanceId = crypto.randomUUID();
      this.#db.run(
        `INSERT INTO users (sub, email, email_lower, name, picture, created_at, last_seen, instance_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (sub) DO UPDATE SET
           email = excluded.email,
           email_lower = excluded.email_lower,
           name = CASE WHEN excluded.name != '' THEN excluded.name ELSE users.name END,
           picture = CASE WHEN excluded.picture != '' THEN excluded.picture ELSE users.picture END,
           last_seen = excluded.last_seen,
           instance_id = COALESCE(NULLIF(users.instance_id, ''), excluded.instance_id)`,
        identity.sub, identity.email, identity.email.toLowerCase(), identity.name, identity.picture, nowSeconds(), nowSeconds(), nextInstanceId,
      );
      const instanceId = typeof old?.instance_id === "string" && old.instance_id.length > 0 ? old.instance_id : nextInstanceId;
      this.#joinAdded(identity.sub, identity.email);
      this.#takePending(identity.sub, identity.email);
      return { old, nextName, nextPicture, instanceId };
    });
    const { old, nextName, nextPicture, instanceId } = tx;
    if (!old || (old.email === identity.email && old.name === nextName && old.picture === nextPicture)) return { created: !old, instanceId };
    // Members lists show them; invitations they sent show their name; a new email has other invitations.
    const identityChanged = old.email !== identity.email || old.name !== nextName;
    for (const row of this.#db.rows("SELECT workspace, role FROM members WHERE sub = ?", identity.sub)) {
      const ws = row.workspace as string;
      if (old.email !== identity.email) this.#host.forgetMailRetry(ws, old.email as string);
      const ownerChanged = row.role === "owner" && identityChanged;
      this.changed(ws, false, [], null, identityChanged ? "all" : "none", ownerChanged && this.#db.peerWorkspaces(ws).length > 0);
      if (ownerChanged) this.notifyStationPeers(ws);
    }
    const invited = this.#db.rows("SELECT i.email FROM invitations i WHERE i.created_by = ? AND i.expires_at > ?", identity.sub, nowSeconds()).flatMap((r) => this.#db.byEmail(r.email as string));
    this.#host.tell([...invited, ...(old.email === identity.email ? [] : [identity.sub])], LIST);
    return { created: !old, instanceId };
  }

  /**
   * The picture the account put up for itself (kept here: api.ts puts one sent in the bucket), shown instead of its
   * sign-in's wherever that was (`/v1/me`, members lists, the console); signing in again leaves it, as upsertUser
   * changes only the sign-in's. null takes it away, the sign-in's shown again. Its own devices and its workspaces'
   * members hear of it.
   */
  setOwnPicture(sub: string, picture: unknown): { picture: string } {
    const own = picture === null ? null : cleanPicture(picture, publicOrigins(this.#db.env)) ?? fail(400, "invalid_icon");
    this.#db.run("UPDATE users SET own_picture = ? WHERE sub = ?", own, sub);
    for (const row of this.#db.rows("SELECT workspace FROM members WHERE sub = ?", sub)) this.changed(row.workspace as string, false, [], null, "none");
    this.#host.tell([sub], LIST);
    return { picture: own ?? (this.#db.one("SELECT picture FROM users WHERE sub = ?", sub)?.picture as string | undefined) ?? "" };
  }

  /** An account whose email was added to workspaces: a member of each from now on. */
  #joinAdded(sub: string, email: string): void {
    const address = email.toLowerCase();
    const candidates = this.#db.rows("SELECT workspace, role FROM added WHERE email = ?", address).flatMap((row) => {
      const ws = row.workspace as string;
      const current = workspaceMembersWithDeleting(this.#db, ws);
      if (!deletingInvariantOk(this.#db, this.#host, ws, [...current, { sub, role: "member", deleting_at: null }])) return [];
      const signed = this.#host.lockMembers(ws);
      // Under a linear lock, align first join with the signed lock role so stale `added.role` cannot diverge.
      const memberRole: Role = signed === null
        ? (row.role as Role)
        : (signed.get(sub) ?? signed.get(`pending:${address}`) ?? "member");
      return [{ workspace: ws, memberRole }];
    });
    if (candidates.length === 0) return;
    const joined: { workspace: string; memberRole: Role }[] = [];
    const newlyJoined: string[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      for (const entry of candidates) {
        const { workspace: ws, memberRole } = entry;
        const current = workspaceMembersWithDeleting(this.#db, ws);
        if (!deletingInvariantOk(this.#db, this.#host, ws, [...current, { sub, role: "member", deleting_at: null }])) continue;
        joined.push(entry);
        if (!this.#db.one("SELECT 1 AS x FROM members WHERE workspace = ? AND sub = ?", ws, sub)) newlyJoined.push(ws);
        this.#db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, ?, ?) ON CONFLICT (workspace, sub) DO NOTHING", ws, sub, memberRole, nowSeconds());
        this.#db.run("DELETE FROM added WHERE workspace = ? AND email = ?", ws, address);
      }
      if (joined.length > 0) this.#db.run("UPDATE users SET admitted = 'invitation' WHERE sub = ? AND admitted IS NULL", sub);
    });
    for (const { workspace: ws, memberRole } of joined) {
      const ownerJoined = memberRole === "owner";
      this.changed(ws, true, [], null, "all", ownerJoined && this.#db.peerWorkspaces(ws).length > 0);
      if (ownerJoined) this.notifyStationPeers(ws);
    }
    for (const ws of newlyJoined) this.#host.wakePersonLocks(this.#db.stationsIn(ws), [sub]);
  }

  /**
   * A self-hosted cloud's workspace that whoever its OpenID provider (OIDC_ISSUER) signs in joins as a member, or no
   * longer does (selfhost/setup.ts `open_to_sign_in`): a machine's cloud whose provider lets in only its organization's
   * people (monoid's console) lets each of them in, not only the first to sign in. Those already in stay.
   */
  openToSignIn(workspace: string, open: boolean): void {
    this.#db.run("UPDATE workspaces SET sign_in_joins = ? WHERE id = ?", open ? 1 : null, workspace);
  }

  /**
   * Someone the cloud's OpenID provider has just vouched for (login.ts, before their session is made), in each
   * workspace open to its sign-in (openToSignIn), with `role`, the one the provider gives them (OIDC_ROLE_CLAIM; null:
   * it gives none). Not yet in it: added as addMembers adds an email (an invitation to it replaced), as a member
   * where it gives none (an invitation of their own then left for them to accept), so the session's upsertUser makes them one (#joinAdded). In it: their role made the
   * provider's, as setRole makes it, but for its last owner's (the workspace keeps one). Not beyond its seats. Taken
   * out, they are in again as they sign in again: who is in, and as what, is the provider's to say.
   */
  async joinBySignIn(email: string, role: Role | null = null): Promise<void> {
    const address = email.toLowerCase();
    if (role !== null && !ROLES.includes(role)) role = null;
    const open = this.#db.rows("SELECT id, created_by FROM workspaces WHERE sign_in_joins = 1");
    const changed = new Map<string, string[]>();
    this.#db.ctx.storage.transactionSync(() => {
      if (open.length > 0) this.#db.lowerEmails();
      for (const row of open) {
        const workspace = row.id as string;
        const accounts = this.#db.byEmail(address);
        const signed = this.#host.lockMembers(workspace);
        const members = this.#db.rows("SELECT m.sub, m.role FROM members m JOIN users u ON u.sub = m.sub WHERE m.workspace = ? AND u.email_lower = ?", workspace, address);
        if (members.length > 0) {
          if (role === null) continue;
          for (const m of members) {
            if (m.role === role) continue;
            // A linear lock on signs each member's role (directory/members.ts `setRole`): OIDC re-login never overrides it.
            if (signed !== null && signed.get(m.sub as string) !== role) continue;
            const owners = this.#db.one("SELECT COUNT(*) AS n FROM members WHERE workspace = ? AND role = 'owner'", workspace)!.n as number;
            if (m.role === "owner" && owners <= 1) continue;
            const after = workspaceMembersWithDeleting(this.#db, workspace).map((x) => (x.sub === m.sub ? { ...x, role } : x));
            if (!deletingInvariantOk(this.#db, this.#host, workspace, after)) continue;
            this.#db.run("UPDATE members SET role = ? WHERE workspace = ? AND sub = ?", role, workspace, m.sub);
            // (the credentials it holds name its old role, as setRole's)
            this.#host.revoke(workspace, "sub", m.sub as string);
            changed.set(workspace, [...(changed.get(workspace) ?? []), m.sub as string]);
          }
          continue;
        }
        const pendingRole = signed === null
          ? null
          : (accounts.length === 1 && signed.has(accounts[0]!) ? signed.get(accounts[0]!) : signed.get(`pending:${address}`));
        const added = this.#db.one("SELECT role FROM added WHERE workspace = ? AND email = ?", workspace, address);
        if (added) {
          // Updating an existing `added` row adds zero seats, so keep the seat check separate from role updates;
          // under a linear lock, only update to the role signed in the lock.
          if (role === null || added.role === role) continue;
          if (signed !== null && pendingRole !== role) continue;
          this.#db.run("DELETE FROM invitations WHERE workspace = ? AND email = ?", workspace, address);
          this.#db.run("UPDATE added SET role = ? WHERE workspace = ? AND email = ?", role, workspace, address);
          changed.set(workspace, changed.get(workspace) ?? []);
          continue;
        }
        const invited = this.#db.one("SELECT COUNT(*) AS n FROM invitations WHERE workspace = ? AND email = ? AND expires_at > ?", workspace, address, nowSeconds())!.n as number;
        // (without a role of the provider's, an invitation of their own is theirs to accept, with its role)
        if (role === null && invited > 0) continue;
        if (this.seats(workspace, true) - invited >= this.memberCap(workspace)) continue;
        const nextRole: Role = signed === null ? (role ?? "member") : (role !== null && pendingRole === role ? role : "member");
        this.#db.run("DELETE FROM invitations WHERE workspace = ? AND email = ?", workspace, address);
        this.#db.run("INSERT INTO added (workspace, email, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)", workspace, address, nextRole, row.created_by, nowSeconds());
        changed.set(workspace, changed.get(workspace) ?? []);
      }
    });
    for (const [workspace, also] of changed) {
      this.changed(workspace, true, also, null, "all", this.#db.peerWorkspaces(workspace).length > 0);
      this.notifyStationPeers(workspace);
      this.#host.tell(also, LIST);
    }
    if (changed.size > 0) this.#host.tell(this.#db.byEmail(address), LIST);
    if ([...changed.values()].some((also) => also.length > 0)) await this.#host.delivered();
  }

  /** An account signing in with an email the admin gave rights to before it had one: they are its from now on. */
  #takePending(sub: string, email: string): void {
    const row = this.#db.one("SELECT beta, may_create FROM pending WHERE email = ?", email.toLowerCase());
    if (!row) return;
    this.#db.ctx.storage.transactionSync(() => {
      if (row.beta) {
        this.#db.run("UPDATE users SET beta = 1 WHERE sub = ?", sub);
        this.#host.betaTold(sub);
      }
      if (row.may_create) this.#db.run("UPDATE users SET admitted = 'granted' WHERE sub = ? AND (admitted IS NULL OR admitted IN ('invitation', 'free'))", sub);
      this.#db.run("DELETE FROM pending WHERE email = ?", email.toLowerCase());
    });
  }

  me(sub: string): { user: MeView | null; workspaces: WorkspaceSummary[]; classic_rev: number } & ReturnType<typeof relays> {
    const row = this.#db.one(`SELECT sub, email, name, ${SHOWN_PICTURE} AS picture, own_picture, beta, created_at, classic_rev FROM users WHERE sub = ?`, sub);
    const user = row ? { sub: row.sub as string, email: row.email as string, name: row.name as string, picture: row.picture as string, created_at: row.created_at as number, ...(row.own_picture ? { own_picture: true as const } : {}), ...(row.beta ? { beta: true as const } : {}) } : undefined;
    const rows = this.#db.rows(`
      SELECT w.id, w.name, m.role, w.created_at,
        (SELECT COUNT(*) FROM station_members s WHERE s.workspace = w.id AND s.rig IS NULL) AS stations,
        (SELECT COUNT(*) FROM station_members s WHERE s.workspace = w.id AND s.rig = 1) AS rigs,
        (SELECT COUNT(*) FROM members x WHERE x.workspace = w.id) AS members, w.relays, w.ways_off, w.emoji, w.icon, w.ui_config,
        t.rev AS rev
      FROM members m JOIN workspaces w ON w.id = m.workspace LEFT JOIN told t ON t.workspace = w.id WHERE m.sub = ? ORDER BY w.created_at`, sub);
    const workspaces = rows.map(({ rev, relays: wsRelays, ways_off, emoji, icon, ui_config, ...w }) => {
      const ui = resolveUiConfig(parseUiPolicy(ui_config), { manager: MANAGERS.includes(w.role as Role), sub });
      return { ...w, ...(typeof rev === "number" ? { rev } : {}), relays: parseRelays(wsRelays), ...offOf(ways_off), ...marks(emoji, icon), ...(ui ? { ui_config: ui } : {}) };
    }) as unknown as WorkspaceSummary[];
    return {
      user: user ?? null,
      workspaces,
      classic_rev: typeof row?.classic_rev === "number" ? row.classic_rev : 0,
      ...relays(this.#db.relays(this.#host.meshRelays()), true),
    };
  }

  createWorkspace(sub: string, name: string, admin: boolean, code: unknown): WorkspaceView {
    const clean = cleanName(name) ?? fail(400, "invalid_name");
    const made = this.#db.one("SELECT COUNT(*) AS n FROM workspaces WHERE created_by = ? AND max_members IS NULL", sub)!.n as number;
    const caps = this.accountCaps(sub, admin);
    const standard = admin || this.standard(sub);
    const given = typeof code === "string" && code.trim() !== "";
    if (made >= Math.max(caps.workspaces, PLANS.standard.workspaces)) fail(429, "too_many_workspaces");
    const redeem = standard ? null : (!given && made < caps.workspaces ? null : this.#redeemable(code));
    const id = ulid();
    const now = nowSeconds();
    this.#db.ctx.storage.transactionSync(() => {
      let codeBeta = false;
      if (redeem) {
        const codeRow = this.#db.one("SELECT beta FROM invite_codes WHERE code = ?", redeem);
        codeBeta = codeRow?.beta === 1;
      }
      this.#db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, ?, ?, ?)", id, clean, sub, now);
      this.#db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'owner', ?)", id, sub, now);
      if (redeem) {
        this.#db.run("UPDATE invite_codes SET used_by = ?, used_at = ?, workspace = ? WHERE code = ?", sub, now, id, redeem);
        if (codeBeta) {
          this.#db.run("UPDATE users SET beta = 1 WHERE sub = ?", sub);
          this.#host.betaTold(sub);
        }
        this.#db.run("UPDATE users SET admitted = 'code' WHERE sub = ? AND (admitted IS NULL OR admitted IN ('invitation', 'free'))", sub);
      } else if (!standard) {
        this.#db.run("UPDATE users SET admitted = 'free' WHERE sub = ? AND (admitted IS NULL OR admitted = 'invitation')", sub);
      }
    });
    this.#host.tell([sub], LIST);
    return this.view(sub, id);
  }

  standard(sub: string): boolean {
    const row = this.#db.one("SELECT admitted, EXISTS (SELECT 1 FROM members m WHERE m.sub = u.sub) AS member FROM users u WHERE u.sub = ?", sub);
    return row !== undefined && standardOf(row.admitted, Boolean(row.member));
  }

  accountCaps(sub: string, admin: boolean): AccountCaps {
    if (admin) return capsOf(true, false, false);
    const beta = Boolean(this.#db.one("SELECT beta FROM users WHERE sub = ?", sub)?.beta);
    const standard = this.standard(sub);
    return capsOf(false, beta, standard);
  }

  workspaceCaps(workspace: string): WorkspaceCaps {
    const w = this.#db.one("SELECT w.max_members, w.max_stations, u.sub, u.email FROM workspaces w LEFT JOIN users u ON u.sub = w.created_by WHERE w.id = ?", workspace);
    const creator = w && w.sub !== null ? this.accountCaps(w.sub as string, isAdminEmail(this.#db.env, w.email as string, w.sub as string)) : null;
    return workspaceCapsOf(w ?? {}, creator);
  }

  /** How many people a workspace may hold. */
  memberCap(workspace: string): number {
    return this.workspaceCaps(workspace).members;
  }

  /** How many full stations a workspace may hold. */
  stationCap(workspace: string): number {
    return this.workspaceCaps(workspace).stations;
  }

  /** How many rigs a workspace may hold. */
  rigCap(workspace: string): number {
    return this.workspaceCaps(workspace).rigs;
  }

  /** Who a workspace holds or has let in: members, emails added but not signed in yet, and, with `invited`, open invitations. */
  seats(workspace: string, invited = false): number {
    return this.#db.one(`SELECT (SELECT COUNT(*) FROM members WHERE workspace = ?) + (SELECT COUNT(*) FROM added WHERE workspace = ?)
      + (CASE WHEN ? THEN (SELECT COUNT(*) FROM invitations WHERE workspace = ? AND expires_at > ?) ELSE 0 END) AS n`,
      workspace, workspace, invited ? 1 : 0, workspace, nowSeconds())!.n as number;
  }

  /** The stored form of a code that may be redeemed now; fails with why not. */
  #redeemable(value: unknown): string {
    if (typeof value !== "string" || !value.trim()) fail(403, "invite_code_required");
    const code = normalizeCode(value) ?? fail(404, "invite_code_invalid");
    const row = this.#db.one("SELECT expires_at, revoked_at, used_by FROM invite_codes WHERE code = ?", code);
    if (!row || row.revoked_at !== null) fail(404, "invite_code_invalid");
    if (row!.used_by !== null) fail(409, "invite_code_used");
    if ((row!.expires_at as number) <= nowSeconds()) fail(410, "invite_code_expired");
    return code;
  }

  workspace(sub: string, id: string): WorkspaceView {
    return this.view(sub, id, null, true);
  }

  /** A workspace as the caller sees it (what its changes answer with: called within them, it is not counted again).
   * `station_memberships` is computed live from current role and memberships on GET (`includeMemberships = true`)
   * alone and omitted from all mutation responses. */
  view(sub: string, id: string, kept?: ChangedView | null, includeMemberships = false): WorkspaceView {
    const role = this.#db.role(sub, id);
    const manager = MANAGERS.includes(role);
    const memberships = includeMemberships && manager ? this.#db.stationMemberships(id) : undefined;
    const now = kept?.now ?? this.#alike(id, manager)!;
    // (a view kept before policies says `ui_config`; neither it nor the policy is the reader's to see)
    const { rigs, invitations, added, provision_keys, ui_policy: _, ui_config: __, ...alike } = now as AlikeView & { ui_config?: unknown };
    const policy = policyOfView(now);
    const ui = resolveUiConfig(policy, { manager, sub });
    const rev = kept?.rev ?? (this.#db.one("SELECT rev FROM told WHERE workspace = ?", id)?.rev as number | undefined);
    return {
      ...(rev !== undefined ? { rev } : {}),
      ...alike,
      ...(ui ? { ui_config: ui } : {}),
      ...(manager && provision_keys && provision_keys.length > 0 ? { provision_keys } : {}),
      role,
      ...(rigs.length ? { rigs } : {}),
      ...(memberships ? { station_memberships: memberships } : {}),
      invitations: manager ? invitations : [],
      added: manager ? added : [],
      lock_requests: this.#host.lockRequestCount(id, sub, role),
    };
  }

  setRelays(sub: string, id: string, input: unknown): WorkspaceView {
    this.#db.role(sub, id, MANAGERS);
    if (!Array.isArray(input) || input.length > MAX_RELAYS) fail(400, "invalid_relays");
    const currentRelays = this.#db.relays(this.#host.meshRelays());
    // Include temporarily quarantined official relays so custom-relay updates never adopt them or drop their `ways_off` state.
    const allOurs = allRelayUrls(currentRelays).map(sameUrl);
    const insecure = this.#db.env.PUBLIC_ORIGIN.startsWith("http:");
    const list: string[] = [];
    for (const raw of input as unknown[]) {
      const url = typeof raw === "string" && URL.canParse(raw.trim()) ? new URL(raw.trim()) : null;
      if (!url || !(url.protocol === "https:" || (insecure && url.protocol === "http:")) || url.username || url.password || url.search || url.hash) fail(400, "invalid_relay");
      const clean = url!.href.replace(/\/+$/, "");
      if (!allOurs.includes(sameUrl(clean)) && !list.some((u) => sameUrl(u) === sameUrl(clean))) list.push(clean);
    }
    // A relay of its own taken away is no longer among those turned off either; if none of its relays would stay on,
    // still.fail's come back on.
    const off = parseRelays(this.#db.one("SELECT ways_off FROM workspaces WHERE id = ?", id)?.ways_off);
    const ways = waysOf(currentRelays, list, []).map((w) => sameUrl(w.id));
    const filtered = off.filter((o) => o === "ours" || allOurs.includes(sameUrl(o)) || ways.includes(sameUrl(o)));
    const kept = waysOf(currentRelays, list, filtered).some((w) => w.kind === "relay" && w.on)
      ? filtered
      : filtered.filter((o) => o !== "ours" && !allOurs.includes(sameUrl(o)));
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("UPDATE workspaces SET relays = ? WHERE id = ?", list.length ? JSON.stringify(list) : null, id);
      this.#db.run("UPDATE workspaces SET ways_off = ?, ways_at = ?, ways_station = '' WHERE id = ?", kept.length ? JSON.stringify(kept) : null, clock.now(), id);
    });
    return this.view(sub, id, this.changed(id, true));
  }

  /**
   * One way the workspace's devices reach its stations turned on or off (`ways` of its view: a relay, still.fail's or
   * its own, or a kind of way that is no relay; `ours` for all of still.fail's relays): those off are told to its
   * members in `/v1/me` as `ways_off`, and their devices do not go that way to its stations (client/core-ts mesh.ts).
   * A relay stays on: the web app goes through relays alone, and a device that never reached a station yet knows of no
   * other way there.
   */
  setWay(sub: string, id: string, way: unknown, on: unknown): WorkspaceView {
    this.#db.role(sub, id, MANAGERS);
    if (typeof way !== "string" || typeof on !== "boolean") fail(400, "invalid_way");
    const row = this.#db.one("SELECT relays, ways_off FROM workspaces WHERE id = ?", id)!;
    const own = parseRelays(row.relays);
    const nowOff = parseRelays(row.ways_off);
    const currentRelays = this.#db.relays(this.#host.meshRelays());
    const allOurs = allRelayUrls(currentRelays);
    const isOurRelay = (u: string) => allOurs.some((o) => sameUrl(o) === sameUrl(u));
    const valid = (o: string) => o === "ours" || isOurRelay(o) || own.some((u) => sameUrl(u) === sameUrl(o)) || (WAY_KINDS as readonly string[]).includes(o);
    let off: string[];
    if (way === "ours") {
      off = nowOff.filter((o) => valid(o) && o !== "ours" && !isOurRelay(o));
      if (!on) off.push("ours");
    } else {
      const ways = waysOf(currentRelays, own, nowOff);
      const target = ways.find((w) => sameUrl(w.id) === sameUrl(way as string)) ?? fail(400, "invalid_way");
      const targetIsOurs = target.kind === "relay" && !target.own && isOurRelay(target.id);
      if (targetIsOurs && nowOff.includes("ours")) {
        if (on) {
          // Turning one official relay back on while `ours` is off expands `ours` onto the remaining official relays.
          const rest = nowOff.filter((o) => valid(o) && o !== "ours" && !isOurRelay(o));
          off = [...allOurs.filter((u) => sameUrl(u) !== sameUrl(target.id)), ...rest];
        } else {
          // Already covered by `ours`: preserve the sentinel so future official relays stay off too.
          off = nowOff.filter((o) => valid(o) && !isOurRelay(o));
        }
      } else {
        off = nowOff.filter((o) => valid(o) && sameUrl(o) !== sameUrl(target.id));
        if (!on) off.push(target.id);
      }
    }
    if (!waysOf(currentRelays, own, off).some((w) => w.kind === "relay" && w.on)) fail(409, "last_relay");
    this.#db.run("UPDATE workspaces SET ways_off = ?, ways_at = ?, ways_station = '' WHERE id = ?", off.length ? JSON.stringify(off) : null, clock.now(), id);
    return this.view(sub, id, this.changed(id, true));
  }

  /** Fails unless the caller manages the workspace, or owns the named rig, and any named station belongs to it (before a picture it sends is kept: api.ts). */
  manages(sub: string, id: string, station?: string): void {
    if (
      !MANAGERS.includes(this.#db.role(sub, id))
      && (!station || !this.#db.one("SELECT 1 AS x FROM station_members WHERE station = ? AND workspace = ? AND rig = 1 AND enrolled_by = ?", station, id, sub))
    ) {
      fail(403, "forbidden");
    }
    if (station) {
      if (!this.#db.one("SELECT 1 AS x FROM station_members WHERE station = ? AND workspace = ?", station, id)) {
        fail(404, "station_not_found");
      }
    }
  }

  updateWorkspace(sub: string, id: string, input: { name?: unknown; emoji?: unknown; icon?: unknown }): WorkspaceView {
    this.#db.role(sub, id, MANAGERS);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const emoji = input.emoji === undefined ? undefined : input.emoji === null || input.emoji === "" ? null : cleanEmoji(input.emoji) ?? fail(400, "invalid_emoji");
    const icon = input.icon === undefined ? undefined : input.icon === null || input.icon === "" ? null : cleanIcon(input.icon, publicOrigins(this.#db.env)) ?? fail(400, "invalid_icon");
    if (name === undefined && emoji === undefined && icon === undefined) fail(400, "invalid_name");
    if (name !== undefined) this.#db.run("UPDATE workspaces SET name = ? WHERE id = ?", name, id);
    if (emoji !== undefined) this.#db.run("UPDATE workspaces SET emoji = ? WHERE id = ?", emoji, id);
    if (icon !== undefined) this.#db.run("UPDATE workspaces SET icon = ? WHERE id = ?", icon, id);
    const kept = this.changed(id, true, name !== undefined ? this.#db.invitees(id) : [], null, "all", name !== undefined && this.#db.peerWorkspaces(id).length > 0);
    if (name !== undefined) this.notifyStationPeers(id);
    return this.view(sub, id, kept);
  }

  async deleteWorkspace(sub: string, id: string): Promise<void> {
    this.#db.role(sub, id, ["owner"]);
    this.remove(id);
    await this.#host.delivered();
  }

  remove(id: string): void {
    const told = [...this.#db.members(id), ...this.#db.invitees(id)];
    const stations = this.#db.stationsIn(id).map((station) => ({ station, home: this.#db.memberships(station)[0] }));
    this.#db.ctx.storage.transactionSync(() => {
      for (const table of ["members", "activity_push", "invitations", "added", "added_mails", "added_mail_retries", "station_members", "stations_taken_out", "enrollments", "revocations", "lock_entries", "lock_turned_off", "lock_moved_returns", "devices", "lock_requests", "provision_keys", "told"]) this.#db.run(`DELETE FROM ${table} WHERE workspace = ?`, id);
      this.#db.run("DELETE FROM workspaces WHERE id = ?", id);
    });
    this.#host.resetDevicesSeen({ workspace: id });
    this.#host.tell(told, LIST, { type: "workspace", id });
    for (const { station, home } of stations) this.#host.left(station, home!);
  }
}

/** A workspace's kept policy as its alike view keeps it (`ui_policy`): only with something turned off. */
function policyField(raw: unknown): { ui_policy?: WorkspaceUiPolicy } {
  const policy = parseUiPolicy(raw);
  return policy ? { ui_policy: policy } : {};
}
