import { L4ES_SUMMARY_COLUMNS, notifyCloudQuotaSiblings, workspaceL4es } from "./l4es";
import { GARDEN_SUMMARY_COLUMNS, workspaceGarden } from "./garden";
import { ulid } from "ulid";
import { ADMIN_KEY_PREFIX, CODE_TTL_DAYS, decodeAdminKeyScopes, isAdmin, isAllowedAdminAccount, newCode, normalizeCode, parseAdminKeyScopes, redactAuditTarget } from "../admin";
import { b64url, digest, nowSeconds } from "../auth";
import type { AccountEvent, AddedView, BillingEnv, ProvisionKeyView, WorkspaceTransportMode, WorkspaceUiPolicy, AdminAuditEntry, AdminKeyScope, AdminKeyView, AdminList, AdminLocksInventory, AdminPending, AdminUser, AdminWorkspace, Admission, InviteCodeView, RigView, Role, StationView } from "../types";
import { capsOf, standardOf, workspaceCapsOf } from "./caps";
import type { DirectoryDb, DirectoryHost } from "./db";
import { backfillFeedbackChatWorkspace } from "./schema";
import { allReferralSteps } from "./referrals";
import { insertProvisionKey, mintProvisionKey, provisionKeyMade, provisionKeyNote, provisionKeyTerms } from "./stations";
import { workspaceLatestSeen } from "./schema";
import { AUDIT_KEPT, AUDIT_LISTED, HOURS_KEPT, LIST, MOVE_SKIPPED, OPERATOR_KEPT_S, SHOWN_PICTURE, cleanName, emailsOf, fail, limitsOf, type AddedMail, type Attachment, type DirectoryLoad, type Row, type WorkspaceCaps, parseUiConfig, validateUiConfigPatch } from "./types";

const ADMIN_KEYS_MAX = 50;
/** How many moved workspaces adminLocks lists. */
const MOVED_LISTED = 200;
/** Each existing workspace's kept chain's last entry (`l`) with the workspace (`w`): a FROM clause, then WHERE. */
const LOCK_HEADS = `FROM (SELECT workspace, MAX(seq) AS seq FROM lock_entries GROUP BY workspace) h
  JOIN lock_entries l ON l.workspace = h.workspace AND l.seq = h.seq JOIN workspaces w ON w.id = h.workspace WHERE 1`;
/** How often the cron's minute keeps what this object counted (keepCounts), in seconds: the console's read keeps it at once. */
const KEEP_COUNTS_INTERVAL = 600;

// ── operators, audit, cloud move, and admin console ─────────────────────

export class DirectoryAdmin {
  #db: DirectoryDb;
  #host: DirectoryHost;
  #getCounts: () => Map<string, number> | undefined;

  /** When an account was last noted opening the console (noteOperator), by its sub: noted again at most hourly. */
  #operatorsSeen = new Map<string, number>();

  /** The console's lists that changed since this was last told, told once what changed now is done (a burst one event). */
  #adminLists = new Set<AdminList>();

  /** When keepCounts last wrote the counts (null: not since this object started, or since a move). */
  #lastKeptAt: number | null = null;

  constructor(db: DirectoryDb, host: DirectoryHost, getCounts: () => Map<string, number> | undefined) {
    this.#db = db;
    this.#host = host;
    this.#getCounts = getCounts;
  }

  /**
   * Tells the operator's connected devices `event` (their console reads it again): its accounts, found by their email.
   * The cron's, every minute: what this object counted of its requests is kept then too, at most every
   * KEEP_COUNTS_INTERVAL (keepCounts), and the devices that asked for credentials as often (flushDevices). A hint to read again, so not kept in the outbox: one that misses a device is
   * followed by the next minute's (tellEphemeral).
   */
  tellAdmins(event: AccountEvent): void {
    this.keepCounts(false);
    this.#host.flushDevices(false);
    this.#host.tellEphemeral(this.adminSubs(), event);
  }

  /**
   * An account the console answered (api.ts: its `/v1/me` there, and each of its calls): with Cloudflare Access, anyone
   * of the team, not ADMIN_EMAIL's alone. Kept a week from when it was last seen, to be told what the console shows
   * changed (#adminSubs).
   */
  noteOperator(sub: string, email: string): void {
    const now = nowSeconds();
    const seen = this.#operatorsSeen.get(sub) ?? (this.#db.one("SELECT seen_at FROM operators WHERE sub = ?", sub)?.seen_at as number | undefined);
    if (seen !== undefined && now - seen < 3600) return void this.#operatorsSeen.set(sub, seen);
    this.#db.run("INSERT INTO operators (sub, email, seen_at) VALUES (?, ?, ?) ON CONFLICT (sub) DO UPDATE SET email = excluded.email, seen_at = excluded.seen_at", sub, email, now);
    this.#db.run("DELETE FROM operators WHERE seen_at < ?", now - OPERATOR_KEPT_S);
    this.#operatorsSeen.set(sub, now);
  }

  /** The accounts that opened the console in the last week (noteOperator). */
  #operators(): string[] {
    return this.#db.rows("SELECT sub FROM operators WHERE seen_at >= ?", nowSeconds() - OPERATOR_KEPT_S).map((r) => r.sub as string);
  }

  /** Who is told what the console shows: ADMIN_EMAIL's accounts and those that opened it (with Access, its team). */
  adminSubs(): string[] {
    return [...new Set([...this.#db.byEmail(this.#db.env.ADMIN_EMAIL ?? null).filter((sub) => !sub.startsWith("apple_")), ...this.#operators()])];
  }

  /** Whether an account is ADMIN_EMAIL's, which no operator of the console blocks. */
  isAdminAccount(sub: string): boolean {
    const row = this.#db.one("SELECT email FROM users WHERE sub = ?", sub);
    return !!row && isAdmin(this.#db.env, row.email as string, sub);
  }

  /**
   * What the console shows changed: the accounts that opened it told which of its lists to read again (`admin`). Not
   * ADMIN_EMAIL's that did not: no console of theirs is open to read them.
   */
  adminChanged(...lists: AdminList[]): void {
    const first = this.#adminLists.size === 0;
    for (const list of lists) this.#adminLists.add(list);
    if (!first) return;
    queueMicrotask(() => {
      const changed = [...this.#adminLists].sort();
      this.#adminLists.clear();
      const operators = this.#operators();
      if (operators.length > 0 && changed.length > 0) this.#host.tell(operators, { type: "admin", lists: changed });
    });
  }

  // ── moving into another cloud (move.ts) ─────────────────────────────────

  /** Every table but what is of this object's own sockets and counts (MOVE_SKIPPED), row by row. */
  moveExport(): Record<string, Row[]> {
    this.#host.flushDevices(true);
    const tables = this.#db.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%'").map((r) => r.name as string);
    return Object.fromEntries(tables.filter((t) => !MOVE_SKIPPED.has(t)).map((t) => {
      const rows = this.#db.rows(`SELECT * FROM "${t}"`);
      // New directories have no such column. Old directories leave it unused.
      // (and when a workspace's machine was last seen, worked out again where it is taken in: schema.ts
      // workspaceLatestSeen; a cloud from before has no such column)
      if (t === "workspaces") for (const row of rows) {
        delete row.lock_strict;
        delete row.latest_seen;
      }
      // (made again of the email where it is taken in: schema.ts emailLowers; a cloud from before has no such column)
      if (t === "users") for (const row of rows) delete row.email_lower;
      // (made again of the context where it is taken in: schema.ts backfillFeedbackChatWorkspace; a cloud from before has no such column)
      if (t === "feedback") for (const row of rows) delete row.chat_workspace;
      return [t, rows];
    }));
  }

  /** Each of `tables` made what another cloud's moveExport said, in one transaction (its rows taken out first); what
   * a table here does not have of a row's columns refuses the whole. How many rows each now has. */
  async moveImport(tables: Record<string, Row[]>): Promise<Record<string, number>> {
    const here = new Set(this.#db.rows("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name as string));
    const counts = this.#db.ctx.storage.transactionSync(() => {
      const counts: Record<string, number> = {};
      for (const [table, rows] of Object.entries(tables)) {
        if (table === "lock_aside") continue;
        if (MOVE_SKIPPED.has(table) || !here.has(table) || !/^[a-z_]+$/.test(table)) throw new Error(`move: no table ${table}`);
        const columns = new Set(this.#db.rows(`PRAGMA table_info("${table}")`).map((r) => r.name as string));
        this.#db.run(`DELETE FROM "${table}"`);
        for (const row of rows) {
          const names = Object.keys(row).filter((name) => table !== "workspaces" || (name !== "lock_strict" && name !== "latest_seen"));
          if (names.some((n) => !columns.has(n))) throw new Error(`move: ${table} has no column of ${names.join(",")}`);
          this.#db.run(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, ...names.map((n) => row[n] as SqlStorageValue));
        }
        counts[table] = rows.length;
      }
      if ("feedback" in tables) backfillFeedbackChatWorkspace(this.#db);
      return counts;
    });
    this.#host.resetFixesMarked();
    this.#host.resetDevicesSeen();
    this.#host.resetRelays();
    this.#host.resetLocks();
    this.#operatorsSeen.clear();
    this.#lastKeptAt = null;
    const nextActivity = this.#db.one("SELECT MIN(expires) AS at FROM activity_push")?.at;
    if (typeof nextActivity === "number") await this.#host.scheduleAlarm(nextActivity);
    const nextOrgExpiry = this.#db.enterprise.earliestExpiry(this.#db);
    if (typeof nextOrgExpiry === "number") await this.#host.scheduleExpiry(nextOrgExpiry);
    const nextCloudExpiry = this.#host.earliestCloudExpiry?.() ?? null;
    if (typeof nextCloudExpiry === "number") await this.#host.scheduleExpiry(nextCloudExpiry);
    return counts;
  }

  /** The accounts there are (moving each one's object: move.ts). */
  moveAccounts(): string[] {
    return this.#db.rows("SELECT sub FROM users ORDER BY sub").map((r) => r.sub as string);
  }

  // ── what the operators changed (the console's 操作记录) ─────────────────────

  /** Inserts one audit row (and trims to AUDIT_KEPT) inside the caller's SQLite transaction; caller emits `adminChanged("audit")` after commit. */
  recordAuditRow(actor: string, action: string, target = "", detail = ""): { at: number; target: string; detail: string } {
    const at = nowSeconds();
    const cleanTarget = target.slice(0, 200);
    const cleanDetail = detail.slice(0, 200);
    this.#db.run("INSERT INTO admin_audit (id, created_at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?, ?)", ulid(), at, actor, action, cleanTarget, cleanDetail);
    // (in the order they were noted: ids of one second are in no order of their own)
    this.#db.run(`DELETE FROM admin_audit WHERE rowid NOT IN (SELECT rowid FROM admin_audit ORDER BY created_at DESC, rowid DESC LIMIT ${AUDIT_KEPT})`);
    return { at, target: cleanTarget, detail: cleanDetail };
  }

  /** Emits the structured external audit log (with redeemable invite codes redacted) and notifies consoles after commit. */
  emitAudit(actor: string, action: string, target: string, detail: string, at: number): void {
    console.log(JSON.stringify({ kind: "admin_audit", at, actor, action, target: redactAuditTarget(action, target), detail }));
    this.adminChanged("audit");
  }

  /** Notes a change an operator made (api.ts, index.ts): the newest AUDIT_KEPT kept, and also emitted as structured JSON for external log sinks. */
  recordAudit(actor: string, action: string, target = "", detail = ""): void {
    const written = this.recordAuditRow(actor, action, target, detail);
    this.emitAudit(actor, action, written.target, written.detail, written.at);
  }

  /** What an operator's change was to, as the console's record names it: `user:<sub>` its email, `workspace:<id>` its
   * name, `feedback:<id>` FB-<n>; anything else as it is. */
  auditName(ref: string): string {
    const [kind, id] = [ref.slice(0, ref.indexOf(":")), ref.slice(ref.indexOf(":") + 1)];
    if (kind === "user") return (this.#db.one("SELECT email FROM users WHERE sub = ?", id)?.email as string | undefined) ?? id;
    const name = this.#db.enterprise.adminTargetName(kind, id);
    if (name !== null) return name;
    if (kind === "workspace") return (this.#db.one("SELECT name FROM workspaces WHERE id = ?", id)?.name as string | undefined) ?? id;
    if (kind === "feedback") {
      const n = this.#db.one("SELECT number FROM feedback WHERE id = ?", id)?.number;
      return typeof n === "number" ? `FB-${n}` : id;
    }
    return ref;
  }

  /** The operators' changes, newest first. */
  adminAudit(): AdminAuditEntry[] {
    return this.#db.rows(`SELECT id, created_at, actor, action, target, detail FROM admin_audit ORDER BY created_at DESC, rowid DESC LIMIT ${AUDIT_LISTED}`) as unknown as AdminAuditEntry[];
  }

  // ── the admin's console ─────────────────────────────────────────────────
  // The caller has checked that the account is the admin's (admin.ts).

  /** Every account (`subs` null), or those of `subs` (the console's page or one's own page: nothing read of the rest). */
  adminUsers(subs: readonly string[] | null = null): AdminUser[] {
    const scope = (column: string) => (subs === null ? { sql: "", args: [] as string[] } : { sql: ` WHERE ${column} IN (SELECT value FROM json_each(?))`, args: [JSON.stringify(subs)] });
    const memberships = new Map<string, AdminUser["workspaces"]>();
    const mine = scope("m.sub");
    for (const row of this.#db.rows(`SELECT m.sub, w.id, w.name, m.role FROM members m JOIN workspaces w ON w.id = m.workspace${mine.sql} ORDER BY w.created_at`, ...mine.args)) {
      const list = memberships.get(row.sub as string) ?? [];
      list.push({ id: row.id as string, name: row.name as string, role: row.role as Role });
      memberships.set(row.sub as string, list);
    }
    const these = scope("sub");
    const paidPlans = this.#host.activePaidPlans(subs);
    // (one order for the same second: its account's id, as the console's pages order them, directory/admin-pages.ts)
    return this.#db.rows(`SELECT sub, email, name, ${SHOWN_PICTURE} AS picture, created_at, last_seen, admitted, beta, blocked, billing_env FROM users${these.sql} ORDER BY created_at DESC, sub`, ...these.args).map((row) => {
      const sub = row.sub as string;
      const workspaces = memberships.get(sub) ?? [];
      const admin = isAdmin(this.#db.env, row.email as string, sub);
      const admission: Admission | null = admin ? "admin" : (row.admitted as Admission | null) ?? (workspaces.length ? "early" : null);
      // As standard has it, without a query per account.
      const mayCreate = admin || standardOf(row.admitted, workspaces.length > 0);
      const paidPlan = !admin && !row.beta ? (paidPlans.get(sub) ?? null) : null;
      return {
        sub, email: row.email as string, name: row.name as string, picture: row.picture as string,
        created_at: row.created_at as number, last_seen: row.last_seen as number | null, admission, workspaces, beta: Boolean(row.beta),
        // creator: no longer keeps the standard plan by itself (#standard); false so the console lets it be taken back.
        // plan: as accountCaps has it (caps.ts capsOf), the test channel's above team, pro and standard.
        may_create: mayCreate, plan: admin ? "admin" : row.beta ? "beta" : paidPlan ?? (mayCreate ? "standard" : "free"), creator: false, blocked: Boolean(row.blocked),
        billing_env: row.billing_env === "test" || row.billing_env === "live" ? (row.billing_env as BillingEnv) : null,
      };
    });
  }

  /**
   * The admin puts an account on the standard plan, as a code would (`granted`), or back on the free one: `free` if it
   * created a workspace, `invitation` if it is only in others', or, in none, nothing. Its workspaces go with it (#plan);
   * what they hold beyond the free plan stays, only nothing more is let in. Turned off, its referrals raise it no more
   * (`referral_revoked`: the others' steps from them stay, and its stations stay counted); turned on, they count again.
   */
  setMayCreate(sub: string, on: boolean): { sub: string; may_create: boolean } {
    const row = this.#db.one("SELECT email FROM users WHERE sub = ?", sub);
    if (!row) fail(404, "user_not_found");
    this.#db.run("UPDATE users SET referral_revoked = ? WHERE sub = ?", on ? null : 1, sub);
    if (on) this.#db.run("UPDATE users SET admitted = 'granted' WHERE sub = ? AND (admitted IS NULL OR admitted IN ('invitation', 'free'))", sub);
    else {
      const creator = this.#db.one("SELECT 1 AS x FROM workspaces WHERE created_by = ? LIMIT 1", sub);
      const member = this.#db.one("SELECT 1 AS x FROM members WHERE sub = ? LIMIT 1", sub);
      this.#db.run("UPDATE users SET admitted = ? WHERE sub = ?", creator ? "free" : member ? "invitation" : null, sub);
    }
    this.adminChanged("users", "workspaces");
    return { sub, may_create: isAdmin(this.#db.env, row!.email as string, sub) || this.#host.standard(sub) };
  }

  /** The emails the admin gave rights to that nobody has signed in with yet, the latest first. */
  adminPending(): AdminPending[] {
    return this.#db.rows("SELECT email, beta, may_create, added_at FROM pending ORDER BY added_at DESC, rowid").map((row) => ({
      email: row.email as string, beta: Boolean(row.beta), may_create: Boolean(row.may_create), added_at: row.added_at as number,
    }));
  }

  /**
   * The admin gives rights to an email, which needs no one to have signed in with it: the test channel, the standard plan
   * (`beta`, `may_create`; one not given, or null, stays as it was). An account already signed in with it has them at once (`sub`,
   * the first such); otherwise the account that first signs in with it does (#takePending; `sub` null).
   */
  setPending(by: string, email: unknown, beta: boolean | null | undefined, mayCreate: boolean | null | undefined): { email: string; sub: string | null } {
    const address = typeof email === "string" ? email.trim().toLowerCase() : "";
    if (!/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(address)) fail(400, "invalid_email");
    const accounts = this.#db.byEmail(address);
    if (accounts.length > 0) {
      for (const sub of accounts) {
        if (typeof beta === "boolean") this.#host.setBeta(sub, beta);
        if (typeof mayCreate === "boolean") this.#host.setMayCreate(sub, mayCreate);
      }
      return { email: address, sub: accounts[0]! };
    }
    const on = (v: boolean | null | undefined) => (typeof v === "boolean" ? (v ? 1 : 0) : null);
    this.#db.run(`INSERT INTO pending (email, beta, may_create, added_by, added_at) VALUES (?, COALESCE(?, 0), COALESCE(?, 0), ?, ?)
      ON CONFLICT (email) DO UPDATE SET beta = COALESCE(?, beta), may_create = COALESCE(?, may_create)`,
      address, on(beta), on(mayCreate), by, nowSeconds(), on(beta), on(mayCreate));
    this.adminChanged("users");
    return { email: address, sub: null };
  }

  /** Takes back the rights given to an email nobody has signed in with yet. */
  removePending(email: unknown): { ok: true; removed: boolean } {
    const res = this.#db.ctx.storage.sql.exec("DELETE FROM pending WHERE email = ?", typeof email === "string" ? email.trim().toLowerCase() : "");
    const removed = res.rowsWritten > 0;
    if (removed) this.adminChanged("users");
    return { ok: true, removed };
  }

  /** Notes that the admin blocked the account or let it back (the account's own object is what keeps it out). */
  setBlocked(sub: string, on: boolean): void {
    // A blocked account's admin API keys are revoked with it (verifyAdminKey refuses them already): letting it back
    // gives none of them back.
    const revoked = this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("UPDATE users SET blocked = ? WHERE sub = ?", on ? 1 : null, sub);
      return on ? this.revokeAdminKeysOf(sub) : 0;
    });
    this.adminChanged("users", ...(revoked > 0 ? (["keys"] as const) : []));
  }

  /** Revokes every admin API key `sub` made that is not revoked yet (blocked, or the account deleted); how many. */
  revokeAdminKeysOf(sub: string): number {
    return this.#db.rows("UPDATE admin_keys SET revoked_at = ? WHERE created_by = ? AND revoked_at IS NULL RETURNING id", nowSeconds(), sub).length;
  }

  /** Lets an account into the test channel (BETA_ORIGIN), or out of it. */
  setBeta(sub: string, on: boolean): { sub: string; beta: boolean } {
    if (!this.#db.one("SELECT 1 AS x FROM users WHERE sub = ?", sub)) fail(404, "user_not_found");
    this.#db.run("UPDATE users SET beta = ? WHERE sub = ?", on ? 1 : null, sub);
    this.betaTold(sub);
    // Its `/v1/me` says so: its devices read it again (the 测试版 switch of its stations comes or goes at once).
    this.#host.tell([sub], LIST);
    // (its plan is the test channel's while it is let in: what the workspaces it made may hold changes with it)
    this.adminChanged("users", "workspaces");
    return { sub, beta: on };
  }

  /** Whether the account may use the test channel (its object asks once, then is told: #betaTold). */
  isBeta(sub: string): boolean {
    return Boolean(this.#db.one("SELECT beta FROM users WHERE sub = ?", sub)?.beta);
  }

  /** The account's object keeps whether it is let into the test channel (account.ts `live`): it is told it now. */
  betaTold(sub: string): void {
    this.#host.deliver("account", sub, { beta: Boolean(this.#db.one("SELECT beta FROM users WHERE sub = ?", sub)?.beta) }, { always: true });
  }

  /** The operator removes a workspace as its owner would; one made for a company may have no owner signed in yet. */
  async adminDeleteWorkspace(id: string, actor: string): Promise<void> {
    if (!this.#db.one("SELECT 1 AS x FROM workspaces WHERE id = ?", id)) fail(404, "workspace_not_found");
    // (the operator's delete goes past serverless stations: directory/l4es.ts managedGuard)
    this.#host.removeWorkspace(id, true, actor);
    await this.#host.delivered();
  }

  /**
   * The admin makes a workspace for a company (「企业 workspace」): its owners by email, members at once or
   * when they first sign in, and limits of its own, the creator's plan aside. The admin is its creator but not in it.
   * With `provision_key: true` it also gets its first provisioning key (stations.ts), made by the admin in the same
   * transaction, so a console can enroll its machines before any owner signs in. `auditBy` (the operator) is noted in
   * that transaction: `workspace.create` first, then the key as `workspace.provision_key_create` is for a workspace that
   * already exists (never the key itself), both named by the workspace's clean name. With `operator_provision: true`
   * platform operators may make its provisioning keys later without being its owners, until its owners turn that off.
   */
  async adminCreateWorkspace(by: string, input: AdminCreateWorkspaceInput, auditBy: string): Promise<AdminCreatedWorkspace> {
    const name = cleanName(input.name) ?? fail(400, "invalid_name");
    const owners = emailsOf(input.owners);
    const limits = limitsOf(input);
    if (owners.length > limits.members) fail(429, "too_many_members");
    const issue = input.provision_key;
    if (issue !== undefined && issue !== null && typeof issue !== "boolean") fail(400, "invalid_request");
    const given = (v: unknown) => v !== undefined && v !== null;
    if (issue !== true && (given(input.provision_key_name) || given(input.provision_key_days))) fail(400, "invalid_request");
    if (input.operator_provision !== undefined && typeof input.operator_provision !== "boolean") fail(400, "invalid_request");
    const operatorProvision = input.operator_provision === true;
    const now = nowSeconds();
    const terms = issue === true ? provisionKeyTerms(input.provision_key_name ?? "Auto-provisioning", input.provision_key_days, now) : null;
    // (the key and its hash are made before the transaction, which awaits nothing)
    const minted = terms ? await mintProvisionKey() : null;
    const id = ulid();
    let result!: { joined: string[]; joinedSubs: string[]; added: string[]; already: string[] };
    let email = "";
    const notes: { action: string; written: { at: number; target: string; detail: string } }[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("INSERT INTO workspaces (id, name, created_by, created_at, max_members, max_stations, operator_provision) VALUES (?, ?, ?, ?, ?, ?, ?)", id, name, by, now, limits.members, limits.stations, operatorProvision ? 1 : null);
      result = this.#host.addEmailsTx(by, id, "owner", owners);
      notes.push({ action: "workspace.create", written: this.recordAuditRow(auditBy, "workspace.create", name, `${owners.join(", ")}${operatorProvision ? " · operator_provision=on" : ""}`) });
      if (!terms || !minted) return;
      insertProvisionKey(this.#db, id, terms, minted, by, now);
      email = (this.#db.one("SELECT email FROM users WHERE sub = ?", by)?.email as string | undefined) ?? "";
      notes.push({ action: "workspace.provision_key_create", written: this.recordAuditRow(auditBy, "workspace.provision_key_create", name, provisionKeyNote({ id: minted.id, prefix: minted.prefix, name: terms.name, created_at: now, expires_at: terms.expiresAt })) });
    });
    this.#host.notifyEmailsAdded(id, "owner", result.joined, result.joinedSubs);
    this.adminChanged("workspaces", "users");
    for (const { action, written } of notes) this.emitAudit(auditBy, action, written.target, written.detail, written.at);
    const made = { id, joined: result.joined, added: result.added };
    return terms && minted ? { ...made, provision_key: provisionKeyMade(id, terms, minted, by, email, now) } : made;
  }

  /**
   * The admin sets how many people and full stations a workspace may hold (its rigs the shared cap), and optionally
   * explicit platform cloud station limits (`cloud_stations` 0..100 or null, `cloud_station_size` `"standard" | "large"` or null)
   * and encrypted replica storage limits (`storage_gib` 0..100000 or null, `replica_monthly_puts` 0..100000000 or null).
   * `reset` (or members null with no cloud/replica limit fields) gives it back to its creator's plan and clears overrides.
   */
  adminSetLimits(
    workspace: string,
    input: { members?: unknown; stations?: unknown; cloud_stations?: unknown; cloud_station_size?: unknown; storage_gib?: unknown; replica_monthly_puts?: unknown; reset?: unknown },
  ): { members: number; stations: number; cloud_stations?: number | null; cloud_station_size?: "standard" | "large" | null; storage_gib?: number | null; replica_monthly_puts?: number | null; reset?: true } {
    const prev = this.#db.one("SELECT created_by, max_members, max_stations, cloud_stations, cloud_station_size, cloud_stations_expires_at, platform_hub_opt_in, storage_gib, replica_monthly_puts FROM workspaces WHERE id = ?", workspace) ?? fail(404, "workspace_not_found");
    const wasEnterprise = prev.max_members !== null && prev.max_stations !== null;
    const hasCloudCount = input.cloud_stations !== undefined;
    const hasCloudSize = input.cloud_station_size !== undefined;
    const hasStorageGib = input.storage_gib !== undefined;
    const hasReplicaPuts = input.replica_monthly_puts !== undefined;
    const hasAnyOverride = hasCloudCount || hasCloudSize || hasStorageGib || hasReplicaPuts;
    if (input.reset === true || (input.members === null && !hasAnyOverride)) {
      this.#db.run(
        "UPDATE workspaces SET max_members = NULL, max_stations = NULL, cloud_stations = NULL, cloud_station_size = NULL, cloud_stations_expires_at = NULL, cloud_stations_expired_notified_at = NULL, platform_hub_opt_in = NULL, storage_gib = NULL, replica_monthly_puts = NULL WHERE id = ?",
        workspace,
      );
      if (wasEnterprise || prev.cloud_stations !== null || prev.cloud_station_size !== null || prev.cloud_stations_expires_at !== null || prev.platform_hub_opt_in !== null || prev.storage_gib !== null || prev.replica_monthly_puts !== null) {
        this.#host.hubChanged(workspace);
        this.#host.changed(workspace, false, [], null, "none");
      }
      if (prev.cloud_stations !== null) {
        notifyCloudQuotaSiblings(this.#db, this.#host, workspace, (prev.created_by as string | null) ?? null);
      }
      this.adminChanged("workspaces");
      return { members: this.#host.memberCap(workspace), stations: this.#host.stationCap(workspace), reset: true };
    }
    const sets: string[] = [];
    const args: SqlStorageValue[] = [];
    let nextCloud: number | null | undefined;
    let nextCloudSize: "standard" | "large" | null | undefined;
    let nextStorageGib: number | null | undefined;
    let nextReplicaPuts: number | null | undefined;
    let autoClearedSize = false;
    let enterpriseChanged = false;
    let cloudChanged = false;
    let replicaChanged = false;
    if (input.members !== undefined || input.stations !== undefined || !hasAnyOverride) {
      const limits = limitsOf(input);
      sets.push("max_members = ?", "max_stations = ?");
      args.push(limits.members, limits.stations);
      enterpriseChanged = !wasEnterprise;
    }
    if (hasCloudCount) {
      const value = input.cloud_stations === null
        ? null
        : typeof input.cloud_stations === "number" && Number.isInteger(input.cloud_stations) && input.cloud_stations >= 0 && input.cloud_stations <= 100
          ? input.cloud_stations
          : fail(400, "invalid_limits");
      nextCloud = value;
      sets.push("cloud_stations = ?");
      args.push(value);
      cloudChanged = cloudChanged || prev.cloud_stations !== value;
      if ((value === 0 || value === null) && !hasCloudSize) {
        sets.push("cloud_station_size = ?");
        args.push(null);
        nextCloudSize = null;
        autoClearedSize = true;
        cloudChanged = cloudChanged || prev.cloud_station_size !== null;
      }
      if (value === 0 || value === null) {
        sets.push("cloud_stations_expires_at = ?", "cloud_stations_expired_notified_at = ?", "platform_hub_opt_in = ?");
        args.push(null, null, null);
        if (prev.cloud_stations_expires_at !== null || prev.platform_hub_opt_in !== null) cloudChanged = true;
      } else {
        // Explicit positive grant promotes/renews the workspace out of any timed expiry.
        sets.push("cloud_stations_expires_at = ?", "cloud_stations_expired_notified_at = ?");
        args.push(null, null);
        if (prev.cloud_stations_expires_at !== null) cloudChanged = true;
      }
    }
    if (hasCloudSize) {
      const value = input.cloud_station_size === null
        ? null
        : input.cloud_station_size === "standard" || input.cloud_station_size === "large"
          ? input.cloud_station_size
          : fail(400, "invalid_limits");
      nextCloudSize = value;
      sets.push("cloud_station_size = ?");
      args.push(value);
      cloudChanged = cloudChanged || prev.cloud_station_size !== value;
    }
    if (hasStorageGib) {
      const value = input.storage_gib === null
        ? null
        : typeof input.storage_gib === "number" && Number.isInteger(input.storage_gib) && input.storage_gib >= 0 && input.storage_gib <= 100_000
          ? input.storage_gib
          : fail(400, "invalid_limits");
      nextStorageGib = value;
      sets.push("storage_gib = ?");
      args.push(value);
      replicaChanged = replicaChanged || prev.storage_gib !== value;
    }
    if (hasReplicaPuts) {
      const value = input.replica_monthly_puts === null
        ? null
        : typeof input.replica_monthly_puts === "number" && Number.isInteger(input.replica_monthly_puts) && input.replica_monthly_puts >= 0 && input.replica_monthly_puts <= 100_000_000
          ? input.replica_monthly_puts
          : fail(400, "invalid_limits");
      nextReplicaPuts = value;
      sets.push("replica_monthly_puts = ?");
      args.push(value);
      replicaChanged = replicaChanged || prev.replica_monthly_puts !== value;
    }
    const effectiveCloud = hasCloudCount ? nextCloud! : (prev.cloud_stations as number | null);
    const effectiveCloudSize = hasCloudSize ? nextCloudSize! : (autoClearedSize ? null : (prev.cloud_station_size as "standard" | "large" | null));
    if (effectiveCloudSize !== null && (effectiveCloud === null || effectiveCloud === 0)) fail(400, "invalid_limits");
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run(`UPDATE workspaces SET ${sets.join(", ")} WHERE id = ?`, ...args, workspace);
      if (hasCloudCount && typeof nextCloud === "number" && nextCloud > 0) {
        // Cancel unclaimed expiry cleanups only for enrolled stations when an admin renews/promotes the grant;
        // never revive stations already claimed for remote deletion or unenrolled stations whose token was revoked.
        this.#db.run(
          "DELETE FROM platform_l4es_cleanup WHERE reason = 'expired' AND claimed_at IS NULL AND id IN (SELECT id FROM managed_stations WHERE workspace = ? AND pool = 'platform' AND station IS NOT NULL)",
          workspace,
        );
      }
    });
    if (enterpriseChanged || cloudChanged) this.#host.hubChanged(workspace);
    if (enterpriseChanged || cloudChanged || replicaChanged) this.#host.changed(workspace, false, [], null, "none");
    if ((prev.cloud_stations === null) !== (effectiveCloud === null)) {
      notifyCloudQuotaSiblings(this.#db, this.#host, workspace, (prev.created_by as string | null) ?? null);
    }
    this.adminChanged("workspaces");
    return {
      members: this.#host.memberCap(workspace),
      stations: this.#host.stationCap(workspace),
      ...(hasCloudCount ? { cloud_stations: nextCloud! } : {}),
      ...(hasCloudSize ? { cloud_station_size: nextCloudSize! } : {}),
      ...(hasStorageGib ? { storage_gib: nextStorageGib! } : {}),
      ...(hasReplicaPuts ? { replica_monthly_puts: nextReplicaPuts! } : {}),
    };
  }

  /**
   * An enrollment the admin makes without being in the workspace: a station installed for a company, before it is
   * theirs. Only a workspace made for a company (with its own member limit) none of whose owners has signed in yet; from then
   * on its stations are its owners' to add.
   */
  async adminEnrollment(by: string, workspace: string, name: unknown): Promise<{ token: string; expires_at: number }> {
    const w = this.#db.one("SELECT max_members FROM workspaces WHERE id = ?", workspace);
    if (!w) fail(404, "workspace_not_found");
    if (w!.max_members === null || this.#hasOwner(workspace)) fail(409, "not_before_owner");
    return this.#host.enrollment(by, workspace, name);
  }

  #hasOwner(workspace: string): boolean {
    return Boolean(this.#db.one("SELECT 1 AS x FROM members WHERE workspace = ? AND role = 'owner' LIMIT 1", workspace));
  }

  /**
   * The admin makes emails owners of a workspace it is not in (a company whose owner left, or lost their way in):
   * a member made one at once (the credentials it holds name its old role, as setRole's), an account not in it
   * joined, an email nobody signed in with added. Those told by mail as addMembers tells them (api.ts).
   */
  adminAddOwners(by: string, workspace: string, emails: unknown): { joined: string[]; added: string[]; already: string[]; mail: AddedMail } {
    if (!this.#db.one("SELECT 1 AS x FROM workspaces WHERE id = ?", workspace)) fail(404, "workspace_not_found");
    const wanted = emailsOf(emails);
    this.#db.lowerEmails();
    const promoted: string[] = [];
    const promoteSubs: string[] = [];
    const rest: string[] = [];
    for (const email of wanted) {
      const members = this.#db.rows("SELECT m.sub, m.role FROM members m JOIN users u ON u.sub = m.sub WHERE m.workspace = ? AND u.email_lower = ?", workspace, email);
      if (members.length === 0) rest.push(email);
      else {
        const toPromote = members.filter((m) => m.role !== "owner").map((m) => m.sub as string);
        if (toPromote.length > 0) {
          promoted.push(email);
          promoteSubs.push(...toPromote);
        }
      }
    }
    if (promoteSubs.length > 0) {
      // Check enterprise role rules (directory/members.ts `setRole`) and any active linear lock for every account
      // being promoted before modifying member, added, or revocation rows so mixed batches fail atomically.
      for (const sub of promoteSubs) this.#db.enterprise.checkMemberRoleChange(workspace, sub, "owner");
      const signed = this.#host.lockMembers(workspace);
      if (signed !== null && promoteSubs.some((sub) => signed.get(sub) !== "owner")) fail(409, "lock_role_required");
    }
    let addedResult: { joined: string[]; joinedSubs: string[]; added: string[]; already: string[] } = { joined: [], joinedSubs: [], added: [], already: [] };
    this.#db.ctx.storage.transactionSync(() => {
      // Check member cap and insert new owners first so a 429 rolls back before any promotion or revoke runs;
      // promoted and rest are strictly disjoint (existing members vs non-members).
      if (rest.length > 0) addedResult = this.#host.addEmailsTx(by, workspace, "owner", rest);
      for (const sub of promoteSubs) {
        this.#db.run("UPDATE members SET role = 'owner' WHERE workspace = ? AND sub = ?", workspace, sub);
        this.#host.revoke(workspace, "sub", sub);
      }
    });
    const { joined, joinedSubs, added, already } = addedResult;
    if (promoteSubs.length > 0 || rest.length > 0) {
      const ownerChanged = promoteSubs.length > 0 || joinedSubs.length > 0;
      const also = rest.length > 0 ? joined.flatMap((e) => this.#db.byEmail(e)) : [];
      this.#host.changed(workspace, rest.length > 0, also, null, "all", ownerChanged && this.#db.peerWorkspaces(workspace).length > 0);
      if (ownerChanged) this.#host.notifyStationPeers(workspace);
      if (promoteSubs.length > 0) this.#host.tell(promoteSubs, LIST);
      if (joinedSubs.length > 0) this.#host.wakePersonLocks(this.#db.stationsIn(workspace), joinedSubs);
    }
    const owners = wanted.filter((e) => !promoted.includes(e) && !rest.includes(e));
    this.adminChanged("workspaces", "users");
    return { joined: [...promoted, ...joined], added, already: [...owners, ...already], mail: this.#host.toMail(by, workspace, joined, added, [...promoted, ...owners, ...already], true) };
  }

  /** The admin takes back an email added to a workspace that has not signed in yet (one written wrong). */
  adminRemoveAdded(workspace: string, email: unknown): { ok: true } {
    if (typeof email !== "string" || email.trim() === "") fail(400, "invalid_email");
    if (!this.#db.one("SELECT 1 AS x FROM workspaces WHERE id = ?", workspace)) fail(404, "workspace_not_found");
    const address = (email as string).trim().toLowerCase();
    this.#db.run("DELETE FROM added WHERE workspace = ? AND email = ?", workspace, address);
    this.#host.forgetMailRetry(workspace, address);
    this.#host.changed(workspace, true);
    return { ok: true };
  }

  /** The operator turns a workspace's app switches on or off (`validateUiConfigPatch`, a merge of what it has); its
   * members' lists and views are told at once, its stations nothing (they serve none of it). */
  adminSetWorkspaceUiConfig(workspace: string, input: unknown): { id: string; ui_config: WorkspaceUiPolicy | null } {
    const row = this.#db.one(`SELECT ui_config${this.#db.enterprise.hasOrgSchema ? ", org" : ""} FROM workspaces WHERE id = ?`, workspace) ?? fail(404, "workspace_not_found");
    // (an org's workspace shows its members their own chats alone with nothing kept: what is kept is what differs)
    const next = validateUiConfigPatch(input, parseUiConfig(row.ui_config), Boolean(row.org));
    this.#db.run("UPDATE workspaces SET ui_config = ? WHERE id = ?", next ? JSON.stringify(next) : null, workspace);
    this.#host.changed(workspace, true, [], null, "none");
    // (an org's console reads what its workspace keeps: told as the operator changes it)
    if (row.org) this.#db.enterprise.notifyOrgWorkspaces(row.org as string);
    return { id: workspace, ui_config: next };
  }

  /** Toggles a workspace on or off the L4ES compute allowlist from the Admin Console. */
  setWorkspaceL4es(workspace: string, enabled: boolean): { id: string; l4es_enabled: boolean } {
    const ws = this.#db.one("SELECT l4es_enabled FROM workspaces WHERE id = ?", workspace) ?? fail(404, "workspace_not_found");
    const prev = ws.l4es_enabled === 1 ? 1 : null;
    const next = enabled ? 1 : null;
    this.#db.run("UPDATE workspaces SET l4es_enabled = ? WHERE id = ?", next, workspace);
    if (prev !== next) {
      this.#host.changed(workspace, false, [], null, "none");
      this.#host.adminChanged("workspaces");
    }
    return { id: workspace, l4es_enabled: enabled };
  }

  /** Every workspace (`ids` null), or those of `ids` (the console's page, or one's own page: nothing read of the rest). */
  adminWorkspaces(ids: readonly string[] | null = null): AdminWorkspace[] {
    const now = nowSeconds();
    const scope = (column: string, also = false) => (ids === null ? { sql: "", args: [] as string[] } : { sql: ` ${also ? "AND" : "WHERE"} ${column} IN (SELECT value FROM json_each(?))`, args: [JSON.stringify(ids)] });
    const [m, i, a, l, w] = [scope("m.workspace"), scope("i.workspace", true), scope("workspace"), scope("workspace"), scope("w.id")];
    // Three reads for all of them, grouped here: a query per workspace grows with every one made.
    const group = <T>(rows: Row[]): Map<string, T[]> => {
      const by = new Map<string, T[]>();
      for (const { workspace, ...rest } of rows) {
        const list = by.get(workspace as string) ?? [];
        list.push(rest as T);
        by.set(workspace as string, list);
      }
      return by;
    };
    const members = group<AdminWorkspace["members"][number]>(this.#db.rows(`SELECT m.workspace, m.sub, COALESCE(u.email, '') AS email, COALESCE(u.name, '') AS name,
      COALESCE(${SHOWN_PICTURE}, '') AS picture, m.role, m.added_at, u.last_seen FROM members m LEFT JOIN users u ON u.sub = m.sub${m.sql} ORDER BY m.added_at`, ...m.args));
    const stations = group<StationView>(this.#db.stationViews(ids) as unknown as Row[]);
    const rigs = group<RigView>(this.#db.rigViews(ids) as unknown as Row[]);
    const invitations = group<AdminWorkspace["invitations"][number]>(this.#db.rows(`SELECT i.workspace, i.id, i.role, i.email, i.created_by, i.expires_at,
      COALESCE(NULLIF(u.name, ''), u.email, '') AS inviter FROM invitations i LEFT JOIN users u ON u.sub = i.created_by WHERE i.expires_at > ?${i.sql} ORDER BY i.expires_at`, now, ...i.args));
    const added = group<AddedView>(this.#db.rows(`SELECT workspace, email, role, added_by, added_at FROM added${a.sql} ORDER BY added_at`, ...a.args));
    const l4es = new Map(this.#db.rows(`SELECT workspace, ${L4ES_SUMMARY_COLUMNS} FROM workspace_l4es${l.sql}`, ...l.args).map((row) => [row.workspace, workspaceL4es(row)!]));
    const garden = new Map(this.#db.rows(`SELECT workspace, ${GARDEN_SUMMARY_COLUMNS} FROM workspace_garden${l.sql}`, ...l.args).map((row) => [row.workspace, workspaceGarden(row)!]));
    // As workspaceCaps has it, in the same reads.
    const creatorSubs = ids === null ? null : this.#db.rows(`SELECT DISTINCT created_by FROM workspaces w${w.sql}`, ...w.args).map((r) => r.created_by as string);
    const steps = allReferralSteps(this.#db, creatorSubs);
    const paidPlans = this.#host.activePaidPlans(creatorSubs);
    const caps = (w: Row) => {
      if (w.org) return workspaceCapsOf(w, null, { max_seats: w.pool_seats as number, max_stations: w.pool_stations as number, max_rigs: w.pool_rigs as number }, now);
      if (w.sub === null) return workspaceCapsOf(w, null, null, now);
      const admin = isAdmin(this.#db.env, w.email as string, w.sub as string);
      const standard = !admin && standardOf(w.admitted, Boolean(w.member));
      const paidPlan = !admin ? (paidPlans.get(w.sub as string) ?? null) : null;
      return workspaceCapsOf(w, capsOf(admin, !admin && Boolean(w.beta), standard, steps.get(w.sub as string) ?? 0, paidPlan), null, now);
    };
    const rows = this.#db.rows(`SELECT w.id, w.name, w.created_at, w.max_members, w.max_stations, w.cloud_stations, w.cloud_station_size, w.cloud_stations_expires_at, w.platform_hub_opt_in, w.storage_gib, w.replica_monthly_puts, w.hub_enabled, w.transport_mode, w.operator_provision, w.ui_config, u.sub, u.email, u.name AS user_name, ${SHOWN_PICTURE} AS picture, u.admitted, u.beta, u.billing_env,
      EXISTS (SELECT 1 FROM members m WHERE m.sub = u.sub) AS member,
      w.l4es_enabled FROM workspaces w
      LEFT JOIN users u ON u.sub = w.created_by${w.sql} ORDER BY w.created_at DESC, w.id`, ...w.args);
    const extra = this.#db.enterprise.adminWorkspacesEnrich(rows.map((row) => row.id as string));
    for (const row of rows) Object.assign(row, extra.get(row.id as string));
    return rows.map((w) => ({
      id: w.id as string,
      name: w.name as string,
      created_at: w.created_at as number,
      created_by: w.sub === null ? null : { sub: w.sub as string, email: w.email as string, name: w.user_name as string, picture: w.picture as string },
      billing_env: w.sub === null ? null : w.billing_env === "test" || w.billing_env === "live" ? (w.billing_env as BillingEnv) : null,
      members: members.get(w.id as string) ?? [],
      ...(w.org ? { org: { id: w.org as string, name: (w.org_name as string) ?? "" } } : {}),
      stations: stations.get(w.id as string) ?? [],
      invitations: invitations.get(w.id as string) ?? [],
      added: added.get(w.id as string) ?? [],
      // As adminEnrollment has it: one made for a company, none of its owners signed in yet.
      enrollable: w.max_members !== null && !(members.get(w.id as string) ?? []).some((m) => m.role === "owner"),
      // (none said with none, as before there were any)
      ...(rigs.has(w.id as string) ? { rigs: rigs.get(w.id as string)! } : {}),
      hub_enabled: Boolean(w.hub_enabled),
      l4es_enabled: Boolean(w.l4es_enabled),
      ...(w.org ? { transport_mode: (w.transport_mode === "hub_only" ? "hub_only" : "hybrid") as WorkspaceTransportMode } : {}),
      operator_provision: w.operator_provision === 1,
      // (an org's workspace shows its members their own chats alone with nothing kept: its switch said as it stands)
      ...((policy) => (policy ? { ui_config: policy } : {}))(((kept) => (w.org ? { ...kept, chats_mine_only: kept?.chats_mine_only ?? true } : kept))(parseUiConfig(w.ui_config))),
      ...(l4es.has(w.id) ? { l4es: l4es.get(w.id) } : {}),
      ...(garden.has(w.id) ? { garden: garden.get(w.id) } : {}),
      ...(typeof w.cloud_stations === "number" ? { cloud_stations: w.cloud_stations } : {}),
      ...(w.cloud_station_size === "standard" || w.cloud_station_size === "large" ? { cloud_station_size: w.cloud_station_size } : {}),
      ...(typeof w.cloud_stations_expires_at === "number" ? { cloud_stations_expires_at: w.cloud_stations_expires_at } : {}),
      ...(w.platform_hub_opt_in === 1 ? { platform_hub_opt_in: true } : {}),
      ...(typeof w.storage_gib === "number" ? { storage_gib: w.storage_gib } : {}),
      ...(typeof w.replica_monthly_puts === "number" ? { replica_monthly_puts: w.replica_monthly_puts } : {}),
      // What memberCap, stationCap and rigCap refuse by, its creator's referrals counted.
      ...seatsOf(caps(w)),
    }));
  }

  /**
   * How many workspaces' kept lock chains end in `moved`, in `disable` or in anything else (linear), and the moved ones
   * themselves (at most MOVED_LISTED): what deciding how moved chains retire needs. Each chain's head read by its
   * primary key, two aggregates of SQLite's; nothing of a lock's body, nor any member's email, is read out.
   */
  adminLocks(): AdminLocksInventory {
    const now = nowSeconds();
    workspaceLatestSeen(this.#db);
    const since = Math.max(0, now - 7 * 86_400);
    const c = this.#db.one(`SELECT COALESCE(SUM(kind = 'moved'), 0) AS moved, COALESCE(SUM(kind = 'disable'), 0) AS disabled,
      COALESCE(SUM(kind IS NOT 'moved' AND kind IS NOT 'disable'), 0) AS linear,
      COALESCE(SUM(kind = 'moved' AND active), 0) AS active_moved, COALESCE(SUM(kind IS NOT 'moved' AND kind IS NOT 'disable' AND active), 0) AS active_linear
      FROM (SELECT json_extract(l.entry, '$.kind') AS kind, (w.latest_seen > ?) AS active ${LOCK_HEADS})`, since)!;
    const moved = this.#db.rows(`SELECT w.id, w.name, w.latest_seen, json_extract(l.entry, '$.at') AS moved_at,
      (SELECT COUNT(*) FROM members m WHERE m.workspace = w.id) AS members,
      (SELECT COUNT(*) FROM station_members sm WHERE sm.workspace = w.id AND (sm.rig IS NULL OR sm.rig = 1)) AS stations
      ${LOCK_HEADS} AND json_extract(l.entry, '$.kind') = 'moved'
      ORDER BY w.latest_seen DESC, moved_at DESC, w.id ASC LIMIT ${MOVED_LISTED}`);
    return {
      now,
      linear: c.linear as number, moved: c.moved as number, disabled: c.disabled as number,
      active7d_linear: c.active_linear as number, active7d_moved: c.active_moved as number,
      moved_workspaces: moved.map((r) => {
        const seen = (r.latest_seen as number | null) ?? 0;
        const at = r.moved_at;
        return {
          id: r.id as string, name: r.name as string, active7d: seen > since, latest_seen: seen > 0 ? seen : null,
          members: r.members as number, stations: r.stations as number, moved_at: typeof at === "number" ? at : null,
        };
      }),
    };
  }

  /**
   * How loaded this object is, for the console (its 中继 page, relay-load.ts): its calls an hour by what they serve (the
   * last HOURS_KEPT hours, oldest first), the sockets it still holds (those of before their objects, which leave as
   * they reconnect), the objects told what is for their sockets, deliveries waiting to be tried again, and its storage.
   */
  adminLoad(): DirectoryLoad {
    this.keepCounts(true);
    const now = nowSeconds();
    const first = Math.floor(now / 3600) - HOURS_KEPT + 1;
    const families: Record<string, number[]> = {};
    for (const r of this.#db.rows("SELECT hour, family, n FROM hits WHERE hour >= ? ORDER BY hour", first)) {
      (families[r.family as string] ??= new Array<number>(HOURS_KEPT).fill(0))[(r.hour as number) - first] = r.n as number;
    }
    const held = this.#db.ctx.getWebSockets().map((ws) => ws.deserializeAttachment() as Attachment);
    const live = (kind: string) => this.#db.one("SELECT COUNT(*) AS n FROM live WHERE kind = ?", kind)!.n as number;
    return {
      at: now,
      calls: { start: first * 3600, step: 3600, families },
      held: { devices: held.filter((a) => "sub" in a).length, stations: held.filter((a) => "station" in a && !a.dropped).length },
      live: { accounts: live("account"), stations: live("station") },
      waiting: this.#db.one("SELECT COUNT(*) AS n FROM outbox")!.n as number,
      bytes: this.#db.ctx.storage.sql.databaseSize,
    };
  }

  /**
   * The calls counted since it last ran, kept, and the hours past HOURS_KEPT gone: by the console's read (`force`), and
   * by the cron's minute (tellAdmins) once KEEP_COUNTS_INTERVAL passed. Each write holds every answer of this object
   * behind the storage's output gate, so the minute does not write each time: an object restarted (a deploy, an
   * eviction) loses at most KEEP_COUNTS_INTERVAL of counts held in memory.
   */
  keepCounts(force = false): void {
    const counts = this.#getCounts();
    if (!counts?.size) return;
    const now = nowSeconds();
    if (!force && this.#lastKeptAt !== null && now >= this.#lastKeptAt && now - this.#lastKeptAt < KEEP_COUNTS_INTERVAL) return;
    this.#db.ctx.storage.transactionSync(() => {
      for (const [k, n] of counts) {
        const [hour, family] = k.split(" ");
        this.#db.run("INSERT INTO hits (hour, family, n) VALUES (?, ?, ?) ON CONFLICT (hour, family) DO UPDATE SET n = n + excluded.n", Number(hour), family!, n);
      }
      this.#db.run("DELETE FROM hits WHERE hour <= ?", Math.floor(now / 3600) - HOURS_KEPT);
    });
    counts.clear();
    this.#lastKeptAt = now;
  }

  /** Every code, those `usedBy` redeemed (a user's own page), or those of `codes` (the console's page of them). */
  inviteCodes(usedBy: string | null = null, codes: readonly string[] | null = null): InviteCodeView[] {
    const where = usedBy !== null ? " WHERE c.used_by = ?" : codes !== null ? " WHERE c.code IN (SELECT value FROM json_each(?))" : "";
    const args = usedBy !== null ? [usedBy] : codes !== null ? [JSON.stringify(codes)] : [];
    return this.#db.rows(`SELECT c.code, c.note, c.beta, c.cloud_stations, c.cloud_station_size, c.cloud_station_ttl_seconds, c.platform_hub_opt_in, c.created_at, c.expires_at, c.revoked_at, c.used_at, u.sub, u.email, u.name, ${SHOWN_PICTURE} AS picture, w.id, w.name AS workspace_name
      FROM invite_codes c LEFT JOIN users u ON u.sub = c.used_by LEFT JOIN workspaces w ON w.id = c.workspace${where} ORDER BY c.created_at DESC, c.code`, ...args).map((row) => ({
      code: row.code as string,
      note: row.note as string,
      beta: Boolean(row.beta),
      ...(typeof row.cloud_stations === "number" ? { cloud_stations: row.cloud_stations } : {}),
      ...(row.cloud_station_size === "standard" || row.cloud_station_size === "large" ? { cloud_station_size: row.cloud_station_size } : {}),
      ...(typeof row.cloud_station_ttl_seconds === "number" ? { cloud_station_ttl_seconds: row.cloud_station_ttl_seconds } : {}),
      ...(row.platform_hub_opt_in === 1 ? { platform_hub_opt_in: true } : {}),
      created_at: row.created_at as number,
      expires_at: row.expires_at as number,
      revoked_at: row.revoked_at as number | null,
      used_at: row.used_at as number | null,
      used_by: row.sub === null ? null : { sub: row.sub as string, email: row.email as string, name: row.name as string, picture: row.picture as string },
      workspace: row.id === null ? null : { id: row.id as string, name: row.workspace_name as string },
    }));
  }

  /** A code; with `beta`, the account that redeems it is let into the test channel too. Optional timed platform cloud station and Hub opt-in grants apply to the created workspace without setting `beta`. */
  createInviteCode(
    sub: string,
    note: unknown,
    days: unknown,
    beta = false,
    options?: { cloud_stations?: unknown; cloud_station_size?: unknown; cloud_station_ttl_seconds?: unknown; platform_hub_opt_in?: unknown },
  ): InviteCodeView {
    const clean = typeof note === "string" ? note.trim().replace(/\s+/g, " ") : "";
    if (clean.length > 200) fail(400, "invalid_note");
    const ttl = days === undefined ? CODE_TTL_DAYS : Number.isInteger(days) && (days as number) >= 1 && (days as number) <= 365 ? (days as number) : fail(400, "invalid_expiry");
    const rawCloudStations = options?.cloud_stations;
    const cloudStations = rawCloudStations === undefined || rawCloudStations === null
      ? null
      : typeof rawCloudStations === "number" && Number.isInteger(rawCloudStations) && rawCloudStations >= 1 && rawCloudStations <= 100
        ? rawCloudStations
        : fail(400, "invalid_limits");
    const rawCloudSize = options?.cloud_station_size;
    const cloudSize = rawCloudSize === undefined || rawCloudSize === null
      ? null
      : rawCloudSize === "standard" || rawCloudSize === "large"
        ? rawCloudSize
        : fail(400, "invalid_limits");
    if (cloudSize !== null && cloudStations === null) fail(400, "invalid_limits");
    const rawCloudTtl = options?.cloud_station_ttl_seconds;
    const cloudTtl = rawCloudTtl === undefined || rawCloudTtl === null
      ? null
      : typeof rawCloudTtl === "number" && Number.isInteger(rawCloudTtl) && rawCloudTtl >= 1 && rawCloudTtl <= 365 * 24 * 60 * 60
        ? rawCloudTtl
        : fail(400, "invalid_expiry");
    if (cloudTtl !== null && cloudStations === null) fail(400, "invalid_limits");
    const rawPlatformHub = options?.platform_hub_opt_in;
    if (rawPlatformHub !== undefined && rawPlatformHub !== null && typeof rawPlatformHub !== "boolean") fail(400, "invalid_request");
    const platformHubOptIn = rawPlatformHub === true ? 1 : null;
    if (beta && (cloudStations !== null || platformHubOptIn !== null)) fail(400, "invalid_request");
    const code = newCode();
    const now = nowSeconds();
    this.#db.run(
      "INSERT INTO invite_codes (code, note, created_by, created_at, expires_at, beta, cloud_stations, cloud_station_size, cloud_station_ttl_seconds, platform_hub_opt_in) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      code, clean, sub, now, now + ttl * 24 * 60 * 60, beta ? 1 : null, cloudStations, cloudSize, cloudTtl, platformHubOptIn,
    );
    this.adminChanged("invite-codes");
    return this.#host.inviteCodes(null, [code])[0]!;
  }

  /** Stops an unused code from being redeemed; a used one has done its work and stays as it is. */
  revokeInviteCode(value: string): void {
    const code = normalizeCode(value) ?? fail(404, "invite_code_invalid");
    const row = this.#db.one("SELECT used_by FROM invite_codes WHERE code = ?", code);
    if (!row) fail(404, "invite_code_invalid");
    if (row!.used_by !== null) fail(409, "invite_code_used");
    this.#db.run("UPDATE invite_codes SET revoked_at = COALESCE(revoked_at, ?) WHERE code = ?", nowSeconds(), code);
    this.adminChanged("invite-codes");
  }

  // ── admin API keys ──────────────────────────────────────────────────────

  adminKeys(): AdminKeyView[] {
    return this.#db.rows("SELECT id, name, prefix, scopes, created_by, created_by_email, created_at, expires_at, last_used_at, revoked_at FROM admin_keys ORDER BY created_at DESC, id DESC").map((r) => ({
      id: r.id as string,
      name: r.name as string,
      prefix: r.prefix as string,
      scopes: decodeAdminKeyScopes(r.scopes),
      created_by: r.created_by as string,
      created_by_email: r.created_by_email as string,
      created_at: r.created_at as number,
      expires_at: (r.expires_at as number | null) ?? null,
      last_used_at: (r.last_used_at as number | null) ?? null,
      revoked_at: (r.revoked_at as number | null) ?? null,
    }));
  }

  async createAdminKey(sub: string, email: string, name: unknown, days?: unknown, scopes?: unknown): Promise<AdminKeyView & { key: string }> {
    if (!isAllowedAdminAccount(sub)) fail(403, "forbidden");
    const maker = this.#db.one("SELECT blocked FROM users WHERE sub = ?", sub);
    if (!maker || maker.blocked !== null) fail(403, "forbidden");
    const clean = cleanName(name) ?? fail(400, "invalid_name");
    const parsedScopes = parseAdminKeyScopes(scopes) ?? fail(400, "invalid_scopes");
    const now = nowSeconds();
    let expiresAt: number | null = null;
    if (days !== undefined && days !== null) {
      if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 3650) fail(400, "invalid_days");
      expiresAt = now + (days as number) * 24 * 60 * 60;
    }
    if (this.#activeAdminKeys(now) >= ADMIN_KEYS_MAX) fail(409, "too_many_keys");
    const id = `ak_${ulid()}`;
    const raw = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const key = `${ADMIN_KEY_PREFIX}${raw}`;
    const prefix = key.slice(0, 12);
    const keyHash = await digest(key);
    // (maker may have been blocked or deleted, or other keys made, while the hash was made)
    this.#db.ctx.storage.transactionSync(() => {
      const current = this.#db.one("SELECT blocked FROM users WHERE sub = ?", sub);
      if (!current || current.blocked !== null) fail(403, "forbidden");
      if (this.#activeAdminKeys(nowSeconds()) >= ADMIN_KEYS_MAX) fail(409, "too_many_keys");
      this.#db.run(
        "INSERT INTO admin_keys (id, name, prefix, key_hash, scopes, created_by, created_by_email, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, clean, prefix, keyHash, JSON.stringify(parsedScopes), sub, email, now, expiresAt,
      );
    });
    this.#host.adminChanged("keys");
    return { id, name: clean, prefix, scopes: parsedScopes, created_by: sub, created_by_email: email, created_at: now, expires_at: expiresAt, last_used_at: null, revoked_at: null, key };
  }

  #activeAdminKeys(now: number): number {
    return this.#db.one("SELECT COUNT(*) AS n FROM admin_keys WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)", now)!.n as number;
  }

  /** Revokes a key; `revoked` says whether this call did (false: it was already). With `auditBy`, writes the single audit row in the same SQLite transaction. */
  revokeAdminKey(id: unknown, auditBy?: string): { id: string; name: string; prefix: string; revoked: boolean } {
    if (typeof id !== "string" || !id) fail(404, "key_not_found");
    const keyId = id as string;
    const done = this.#db.ctx.storage.transactionSync(() => {
      const row = this.#db.one("SELECT id, name, prefix, revoked_at FROM admin_keys WHERE id = ?", keyId);
      if (!row) fail(404, "key_not_found");
      let revoked = false;
      let written: { at: number; target: string; detail: string } | null = null;
      if (row!.revoked_at === null) {
        const updated = this.#db.rows("UPDATE admin_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING id", nowSeconds(), keyId);
        revoked = updated.length > 0;
        if (revoked && auditBy) {
          written = this.recordAuditRow(auditBy, "key.revoke", row!.name as string, row!.prefix as string);
        }
      }
      return { id: row!.id as string, name: row!.name as string, prefix: row!.prefix as string, revoked, written };
    });
    if (done.revoked) {
      this.#host.adminChanged("keys");
      if (auditBy && done.written) {
        this.emitAudit(auditBy, "key.revoke", done.written.target, done.written.detail, done.written.at);
      }
    }
    return { id: done.id, name: done.name, prefix: done.prefix, revoked: done.revoked };
  }

  /**
   * The working key of this hash: neither revoked nor expired, its maker's account still here, allowed (`!apple_`,
   * `!pw-`) and not blocked. The email is the account's now, never the one noted as the key was made (api.ts
   * `adminKeyApi` asks isAdmin by it).
   */
  verifyAdminKey(keyHash: string): { id: string; name: string; prefix: string; scopes: AdminKeyScope[]; created_by: string; created_by_email: string } | null {
    const now = nowSeconds();
    const row = this.#db.one(
      `SELECT k.id, k.name, k.prefix, k.scopes, k.created_by, u.email AS created_by_email, k.last_used_at FROM admin_keys k JOIN users u ON u.sub = k.created_by
       WHERE k.key_hash = ? AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > ?) AND u.blocked IS NULL`,
      keyHash, now,
    );
    if (!row || !isAllowedAdminAccount(row.created_by as string)) return null;
    const last = row.last_used_at as number | null;
    if (last === null || now - last >= 300) {
      this.#db.run("UPDATE admin_keys SET last_used_at = ? WHERE id = ?", now, row.id);
    }
    return {
      id: row.id as string,
      name: row.name as string,
      prefix: row.prefix as string,
      scopes: decodeAdminKeyScopes(row.scopes),
      created_by: row.created_by as string,
      created_by_email: row.created_by_email as string,
    };
  }
}

/** A workspace's caps as the console lists them. */
function seatsOf(caps: WorkspaceCaps): Pick<AdminWorkspace, "seats" | "station_seats" | "rig_seats" | "plan"> {
  return { seats: caps.members, station_seats: caps.stations, rig_seats: caps.rigs, plan: caps.plan };
}

/** What `POST /v1/admin/workspaces` takes (api.ts): the provisioning key fields only with `provision_key: true`; `operator_provision` a boolean. */
export type AdminCreateWorkspaceInput = {
  name?: unknown;
  owners?: unknown;
  members?: unknown;
  stations?: unknown;
  provision_key?: unknown;
  provision_key_name?: unknown;
  /** Whether platform operators may make its provisioning keys without being its owners (stations.ts). */
  operator_provision?: unknown;
  provision_key_days?: unknown;
};

/** A company's workspace made; `provision_key` only when one was asked for, its key shown this once. */
export type AdminCreatedWorkspace = { id: string; joined: string[]; added: string[]; provision_key?: ProvisionKeyView & { key: string } };
