// In-chat approval requests for enrolling a new station in the workspace (`station_enroll`).
// An agent asks with `station_enroll { name, mode?, reason, person? }`, a system card asks a member in the app,
// and on approval the person's device first preflights `GET /enroll/requests/:id/check`, mints a one-time enrollment
// token via still.fail cloud (pinning the workspace lock head in safe mode, or the personal rig lock for tasks-only
// stations), and posts the resulting commands to `POST /enroll/requests/:id/decide`.
//
// Zero-exposure invariant: this station persists NO token or install command in SQLite, in the card, or in agent
// notices/transcripts. Approved credentials live strictly in memory (`#held`), bound to the requesting session and
// expiring quickly; the agent executes installation commands via `station_enroll { run, command }` where credentials
// are injected via `STILLFAIL_ENROLL_*` environment variables and scrubbed from stdout/stderr.
import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Clock } from "effect";
import { Fibers, wall } from "../ops/fibers.ts";
import { CodedRefusal } from "../ops/notice-code.ts";
import { stationLang, tr } from "../ops/i18n.ts";
import { spawnScrubbed } from "../secret-run/run.ts";
import { postCard, type CardHub } from "../sessions/card-place.ts";
import type { Hub } from "../sessions/hub.ts";
import { INTERNAL_CONNECT } from "../sessions/internal.ts";
import { ensureConversationChat } from "../sessions/lifecycle.ts";
import { starterOf } from "../sessions/starter.ts";
import type { PartCards } from "../sessions/system-cards.ts";
import type { CardOutcomeSaver } from "../store/card-outbox.ts";
import { STILLFAIL_SURFACE, type SessionThread, isSessionLiveHere } from "../store/store.ts";

export type EnrollMode = "full" | "tasks";
export type EnrollStatus = "pending" | "approved" | "denied" | "expired" | "withdrawn";

export type EnrollRequest = {
  id: string;
  ws: string;
  session: string;
  name: string;
  mode: EnrollMode;
  reason: string;
  person: string;
  status: EnrollStatus;
  by: string;
  thread: number | null;
  cardTs: string | null;
  at: number;
  decidedAt: number | null;
};

export type EnrollGrant = {
  name?: string;
  token?: string;
  expiresAt?: string;
  command?: string;
  install?: string;
  installWindows?: string;
  installDocker?: string;
  lock?: boolean;
};

type HeldEnrollGrant = {
  id: string;
  ws: string;
  session: string;
  name: string;
  mode: EnrollMode;
  expiresAtMs: number;
  grant: EnrollGrant;
};

export type EnrollCheckResult =
  | { ok: true; request: EnrollRequest }
  | { ok: false; status: number; message: string; code: string };

const SCHEMA = `CREATE TABLE IF NOT EXISTS enroll_requests (
  id TEXT PRIMARY KEY,
  ws TEXT NOT NULL,
  session TEXT NOT NULL,
  name TEXT NOT NULL,
  mode TEXT NOT NULL,
  reason TEXT NOT NULL,
  person TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  by TEXT NOT NULL DEFAULT '',
  thread INTEGER,
  card_ts TEXT,
  at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS enroll_requests_by_session ON enroll_requests (session, status);
CREATE INDEX IF NOT EXISTS enroll_requests_by_status_at ON enroll_requests (status, at);`;

const PENDING_SECS = 86400;
const GRANT_DEFAULT_MS = 15 * 60_000;
const GRANT_MIN_MS = 60_000;
const GRANT_MAX_MS = 30 * 60_000;
const RUN_DEFAULT_TIMEOUT_SECS = 600;
const RUN_MAX_TIMEOUT_SECS = 3600;
const DUE_PAGE = 64;
const DUE_RETRY_MS = 60_000;
const NAME_MAX = 64;
const REASON_MAX = 400;

export const ENROLL_ENV_VARS = {
  install: "STILLFAIL_ENROLL_INSTALL",
  installWindows: "STILLFAIL_ENROLL_WINDOWS",
  installDocker: "STILLFAIL_ENROLL_DOCKER",
  command: "STILLFAIL_ENROLL_COMMAND",
  token: "STILLFAIL_ENROLL_TOKEN",
} as const;

export class Refused extends CodedRefusal {}

type Row = {
  id: string;
  ws: string;
  session: string;
  name: string;
  mode: string;
  reason: string;
  person: string;
  status: string;
  by: string;
  thread: number | null;
  card_ts: string | null;
  at: number;
  decided_at: number | null;
};

const toReq = (row: Row): EnrollRequest => ({
  id: row.id,
  ws: row.ws,
  session: row.session,
  name: row.name,
  mode: row.mode === "tasks" ? "tasks" : "full",
  reason: row.reason,
  person: row.person,
  status: row.status as EnrollStatus,
  by: row.by,
  thread: row.thread,
  cardTs: row.card_ts,
  at: Number(row.at),
  decidedAt: row.decided_at === null ? null : Number(row.decided_at),
});

export type EnrollDeps = {
  db: DatabaseSync;
  cardOutcomes?: CardOutcomeSaver;
  hub: CardHub & {
    internal?: unknown;
    nextTs?: () => string;
    store: CardHub["store"] & {
      getSession(key: string): { archivedAt?: number | null; createdBy?: string | null; ws: string | null; workspace?: string | null } | null;
      starter(session: string): string | null;
      latestThread(session: string): SessionThread | null;
      latestThreadIfReady?(session: string): SessionThread | null | undefined;
      sessionThreadById(session: string, thread: number): SessionThread | null;
      homeChat?(session: string): { id: number; hiddenAt?: number | null } | null;
      manuallyArchived?(thread: number): boolean;
      joinThread?(thread: number, session: string, connect: string): void;
      withdrawCard(agent: string, thread: number, ts: string): boolean;
      restateCard(agent: string, thread: number, ts: string, card: (was: any) => any): boolean;
      subscribe(f: (c: { type: string; key?: string; id?: number; ws?: string | null }) => void): void;
    };
    prepareLatestThreads?: ((sessions: readonly string[], signal?: AbortSignal) => Promise<void>) | null;
    chat(connect: string): { post(where: { channel: string; threadTs: string }, text: string, files: string[]): Promise<string> };
    shared(thread: number, n: number, session: string, text: string): void;
    notify(session: string, text: string): void;
    memberEmailOf?(session: string): string | null;
    clock?: Clock.Clock;
    systemCards?: PartCards;
  };
  now(): number;
  id?(): string;
};

const baseEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (e): e is [string, string] => e[1] !== undefined && !/^(STILLFAIL_|ANTHROPIC_|CLAUDE_|OPENAI_|CODEX_)/.test(e[0]),
    ),
  );

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

async function resolveCwd(workspace: string, sub?: string): Promise<string> {
  let root: string;
  try {
    root = await realpath(resolve(workspace));
  } catch {
    throw new Refused("this chat's workspace directory is unavailable");
  }
  if (!sub || sub.trim() === "") return root;
  const lexical = resolve(root, sub);
  if (!isWithinRoot(root, lexical)) {
    throw new Refused("cwd must stay inside this chat's workspace directory");
  }
  let realTarget: string;
  try {
    realTarget = await realpath(lexical);
  } catch {
    throw new Refused("cwd does not exist inside this chat's workspace directory");
  }
  if (!isWithinRoot(root, realTarget)) {
    throw new Refused("cwd must stay inside this chat's workspace directory");
  }
  return realTarget;
}

const cleanName = (raw: string): string => {
  const s = raw.trim();
  if (s === "") throw new Refused("name is required (proposed station name)");
  if (s.length > NAME_MAX) throw new Refused(`name is too long (at most ${NAME_MAX} characters)`);
  if (/[\r\n\0-\x1f\x7f]/.test(s)) throw new Refused("name must not contain control characters or newlines");
  return s;
};

const cleanReason = (raw: string): string => {
  const s = raw.trim();
  if (s === "") throw new Refused("reason is required (say why this station is being added)");
  if (s.length > REASON_MAX) throw new Refused(`reason is too long (at most ${REASON_MAX} characters)`);
  return s;
};

const cleanMode = (raw: unknown): EnrollMode => {
  if (raw === undefined || raw === null || raw === "" || raw === "full") return "full";
  if (raw === "tasks") return "tasks";
  throw new Refused('mode must be "full" or "tasks"');
};

function populatedEnrollEnv(grant: EnrollGrant): Record<string, string> {
  const env: Record<string, string> = {};
  if (grant.install?.trim()) env[ENROLL_ENV_VARS.install] = grant.install;
  if (grant.installWindows?.trim()) env[ENROLL_ENV_VARS.installWindows] = grant.installWindows;
  if (grant.installDocker?.trim()) env[ENROLL_ENV_VARS.installDocker] = grant.installDocker;
  if (grant.command?.trim()) env[ENROLL_ENV_VARS.command] = grant.command;
  if (grant.token?.trim()) env[ENROLL_ENV_VARS.token] = grant.token;
  return env;
}

function hiddenFromGrant(grant: EnrollGrant): string[] {
  const seen = new Set<string>();
  const add = (v: string | undefined) => {
    const s = v?.trim();
    if (s && s.length >= 4) seen.add(s);
  };
  add(grant.token);
  add(grant.install);
  add(grant.installWindows);
  add(grant.installDocker);
  add(grant.command);
  // Also redact any embedded token substrings from install commands when token wasn't sent separately.
  for (const cmd of [grant.install, grant.installWindows, grant.installDocker, grant.command]) {
    if (!cmd) continue;
    for (const m of cmd.matchAll(/(?:--token\s+|enroll\s+|ENROLL_TOKEN=)['"]?([A-Za-z0-9._~:/+=-]{8,})['"]?/g)) {
      add(m[1]);
    }
  }
  return [...seen];
}

function grantExpiryMs(nowMs: number, expiresAt?: string): number {
  if (expiresAt) {
    const parsed = Date.parse(expiresAt);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      const delta = parsed - nowMs;
      return nowMs + Math.min(GRANT_MAX_MS, Math.max(GRANT_MIN_MS, delta));
    }
  }
  return nowMs + GRANT_DEFAULT_MS;
}

export function approvedNotice(r: EnrollRequest, grant: EnrollGrant, proposedName?: string): string {
  const stationName = (grant.name ?? "").trim() || r.name;
  const renamed = proposedName !== undefined && proposedName !== stationName ? ` (renamed from "${proposedName}")` : "";
  const kind = r.mode === "tasks" ? "tasks-only station" : "full station";
  const by = r.by ? ` by ${r.by}` : "";
  const vars = Object.keys(populatedEnrollEnv(grant));
  const lines: string[] = [
    `Station enrollment request ${r.id} for ${kind} "${stationName}"${renamed} was approved${by}.`,
  ];
  if (grant.expiresAt) lines.push(`One-time token expires at: ${grant.expiresAt}`);
  lines.push(
    `The one-time enrollment credentials are held in station memory only (never placed in chat or model context) under grant ${r.id}. Available environment variables inside station_enroll { run: "${r.id}", command: "..." }: ${vars.join(", ")}.`,
  );
  lines.push(
    `Execute the installation by calling station_enroll { run: "${r.id}", command: "..." } (for example, passing $STILLFAIL_ENROLL_INSTALL or $STILLFAIL_ENROLL_TOKEN to your remote shell/SSH command). All enrollment credentials are automatically redacted from stdout/stderr. Call station_enroll { cancel: "${r.id}" } to revoke the grant early once done.`,
  );
  if (grant.lock) {
    lines.push("Note: this workspace is in safe mode; the install command includes the workspace lock head pin. After installation, verify with station_list that the new station appears online and protected (or ask an owner/admin to admit it in Settings -> Security if needed).");
  } else {
    lines.push("After installation completes, verify with station_list that the new station is online in this workspace.");
  }
  return lines.join("\n\n");
}

export function deniedNotice(r: EnrollRequest): string {
  const kind = r.mode === "tasks" ? "tasks-only station" : "full station";
  const by = r.by ? ` by ${r.by}` : "";
  return `Station enrollment request ${r.id} for ${kind} "${r.name}" was denied${by}.`;
}

export function expiredNotice(r: EnrollRequest): string {
  const kind = r.mode === "tasks" ? "tasks-only station" : "full station";
  return `Station enrollment request ${r.id} for ${kind} "${r.name}" expired after 24 hours without a decision. Ask again with station_enroll if it is still needed.`;
}

export function pendingSaid(r: EnrollRequest, existing = false): string {
  return JSON.stringify({
    request: r.id,
    status: "pending",
    ...(existing ? { existing: true } : {}),
    name: r.name,
    mode: r.mode,
    reason: r.reason,
    ...(r.person ? { person: r.person } : {}),
    hint: existing
      ? "An approval card for this station is already pending. End your turn with kind=need_human to wait for approval, or cancel it first."
      : `Approval card posted. End your turn with kind=need_human so the member can approve in the still.fail app; once approved you will be woken with grant id ${r.id} to run your install command via station_enroll { run, command } (credentials stay in station memory as $STILLFAIL_ENROLL_*).`,
  });
}

export class EnrollRequests {
  readonly #d: EnrollDeps;
  readonly #fibers: Fibers | null;
  readonly #held = new Map<string, HeldEnrollGrant>();
  readonly #running = new Map<string, Set<() => void>>();
  #due: { at: number; cancel: () => void } | null = null;
  #sweeping = false;

  constructor(d: EnrollDeps) {
    this.#d = d;
    d.db.exec(SCHEMA);
    d.hub.store.subscribe((c) => {
      if ((c.type === "sessionRemoved" || c.type === "session" || c.type === "moved") && typeof c.key === "string" && this.#gone(c.key)) {
        this.#evictSessionGrants(c.key);
        for (const r of this.#pendingOf(c.key)) {
          this.#settle(r, "withdrawn", "", false);
        }
      }
    });
    this.#fibers = d.hub.clock === undefined ? null : new Fibers("enroll requests", d.hub.clock);
    d.hub.systemCards?.holds("enroll", (card) => {
      const r = this.get(card.request.id);
      return r !== null && r.status === "pending";
    });
    if (d.hub.systemCards) d.hub.systemCards.onStart(() => this.#letGo());
    else this.#arm();
  }

  async close(): Promise<void> {
    this.#due = null;
    for (const id of [...this.#running.keys()]) this.#abortRunning(id);
    this.#held.clear();
    await this.#fibers?.close();
  }

  #abortRunning(id: string): void {
    const set = this.#running.get(id);
    if (!set) return;
    for (const stop of [...set]) stop();
  }

  #evictSessionGrants(session: string): void {
    for (const [id, g] of this.#held) {
      if (g.session === session) {
        this.#held.delete(id);
        this.#abortRunning(id);
      }
    }
  }

  #sweepHeld(): void {
    const now = this.#d.now();
    for (const [id, g] of this.#held) {
      if (now >= g.expiresAtMs || this.#gone(g.session)) {
        this.#held.delete(id);
        this.#abortRunning(id);
      }
    }
  }

  hasActiveGrant(id: string): boolean {
    this.#sweepHeld();
    return this.#held.has(id);
  }

  #secs(): number {
    return Math.floor(this.#d.now() / 1000);
  }

  #gone(session: string): boolean {
    return !isSessionLiveHere(this.#d.hub.store, session);
  }

  #save(r: EnrollRequest): void {
    this.#d.db
      .prepare(
        `INSERT INTO enroll_requests (id, ws, session, name, mode, reason, person, status, by, thread, card_ts, at, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, status = excluded.status, by = excluded.by, thread = excluded.thread, card_ts = excluded.card_ts, decided_at = excluded.decided_at`,
      )
      .run(r.id, r.ws, r.session, r.name, r.mode, r.reason, r.person, r.status, r.by, r.thread, r.cardTs, r.at, r.decidedAt);
  }

  get(id: string): EnrollRequest | null {
    const row = this.#d.db.prepare("SELECT * FROM enroll_requests WHERE id = ?").get(id) as Row | undefined;
    return row === undefined ? null : toReq(row);
  }

  #pendingOf(session: string): EnrollRequest[] {
    const rows = this.#d.db.prepare("SELECT * FROM enroll_requests WHERE session = ? AND status = 'pending'").all(session) as Row[];
    return rows.map(toReq);
  }

  #arm(retry = 0): void {
    if (this.#fibers === null || this.#sweeping || this.#d.hub.systemCards?.started === false) return;
    const row = this.#d.db.prepare("SELECT at FROM enroll_requests WHERE status = 'pending' ORDER BY at LIMIT 1").get() as { at: number } | undefined;
    const at = row === undefined ? null : Math.max((Number(row.at) + PENDING_SECS) * 1000, this.#d.now() + retry);
    if (this.#due !== null && this.#due.at === at) return;
    this.#due?.cancel();
    this.#due = null;
    if (at === null) return;
    const cancel = this.#fibers.after(at - this.#d.now(), () => {
      this.#due = null;
      this.#letGo();
    });
    this.#due = { at, cancel };
  }

  #letGo(): void {
    let failed = false;
    this.#sweeping = true;
    try {
      this.#sweepHeld();
      for (;;) {
        const rows = this.#d.db
          .prepare("SELECT * FROM enroll_requests WHERE status = 'pending' AND at <= ? ORDER BY at LIMIT ?")
          .all(this.#secs() - PENDING_SECS, DUE_PAGE) as Row[];
        let gone = 0;
        for (const row of rows) {
          try {
            const r = toReq(row);
            this.#settle(r, "expired", "", true);
            gone++;
          } catch {
            failed = true;
          }
        }
        if (rows.length < DUE_PAGE || gone === 0) break;
      }
    } finally {
      this.#sweeping = false;
    }
    this.#arm(failed ? DUE_RETRY_MS : 0);
  }

  #live(r: EnrollRequest): boolean {
    if (r.status !== "pending") return false;
    if (this.#secs() - r.at >= PENDING_SECS) {
      this.#settle(r, "expired", "", true);
      return false;
    }
    return true;
  }

  async ask(
    session: string,
    ws: string,
    rawName: string,
    rawMode: unknown,
    rawReason: string,
    rawPerson: string | undefined,
    signal?: AbortSignal,
  ): Promise<EnrollRequest> {
    const { request } = await this.askWithStatus(session, ws, rawName, rawMode, rawReason, rawPerson, signal);
    return request;
  }

  async askWithStatus(
    session: string,
    ws: string,
    rawName: string,
    rawMode: unknown,
    rawReason: string,
    rawPerson: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ request: EnrollRequest; existing: boolean }> {
    signal?.throwIfAborted();
    if (this.#gone(session)) throw new Refused("this chat is archived or gone");
    const name = cleanName(rawName);
    const mode = cleanMode(rawMode);
    const reason = cleanReason(rawReason);

    for (const existing of this.#pendingOf(session)) {
      if (existing.name.toLowerCase() === name.toLowerCase() && existing.mode === mode && this.#live(existing)) {
        return { request: existing, existing: true };
      }
    }

    // For mode="full", leave person empty unless explicitly specified so any workspace owner/admin can approve
    // even when the chat was started by a regular member (avoids ManagersOnly / NotAssignee deadlock).
    // For mode="tasks", bind to the specified person or default to the chat starter.
    const explicitPerson = (rawPerson ?? "").trim().toLowerCase();
    const person = mode === "full"
      ? explicitPerson
      : (explicitPerson || (starterOf(this.#d.hub, session) ?? "").trim().toLowerCase());

    let thread: SessionThread | null;
    const prepare = this.#d.hub.prepareLatestThreads;
    const ready = this.#d.hub.store.latestThreadIfReady;
    if (prepare && ready) {
      if (ready.call(this.#d.hub.store, session) === undefined) {
        await prepare([session], signal);
        signal?.throwIfAborted();
        if (this.#gone(session)) throw new Refused("this chat is archived or gone");
        return this.askWithStatus(session, ws, rawName, rawMode, rawReason, rawPerson, signal);
      }
      thread = ready.call(this.#d.hub.store, session) ?? null;
    } else {
      thread = this.#d.hub.store.latestThread(session);
    }
    if (thread === null) throw new Refused("this session has no chat to ask in");

    const r: EnrollRequest = {
      id: this.#d.id?.() ?? `en_${randomBytes(12).toString("hex")}`,
      ws,
      session,
      name,
      mode,
      reason,
      person,
      status: "pending",
      by: "",
      thread: null,
      cardTs: null,
      at: this.#secs(),
      decidedAt: null,
    };
    this.#save(r);
    this.#arm();

    const posted = await this.#post(session, thread, r, signal);
    if (posted.ts !== null) {
      const current = this.get(r.id);
      if (current !== null && current.status === "pending") {
        current.thread = posted.thread;
        current.cardTs = posted.ts;
        this.#save(current);
        r.thread = posted.thread;
        r.cardTs = posted.ts;
      }
    }
    return { request: this.get(r.id) ?? r, existing: false };
  }

  cancel(session: string, id: string): string {
    const r = this.get(id);
    if (r === null || r.session !== session) throw new Refused(`no such station enrollment request ${id}`);
    if (r.status === "pending") {
      this.#settle(r, "withdrawn", "", false);
      return JSON.stringify({ request: r.id, status: "withdrawn" });
    }
    if (this.#held.delete(r.id)) {
      this.#abortRunning(r.id);
      return JSON.stringify({ request: r.id, status: "revoked" });
    }
    throw new Refused(`enrollment request is already ${r.status}`);
  }

  #checkDecision(
    id: string,
    workspace: string,
    viewer: { sub: string; email?: string; role: string },
  ): EnrollCheckResult {
    const r = this.get(id);
    if (r === null || r.ws !== workspace) {
      return { ok: false, status: 404, message: "no such station enrollment request", code: "station.refused.enroll.gone" };
    }
    if (!this.#live(r)) {
      return { ok: false, status: 422, message: "station enrollment request is no longer pending", code: "station.refused.enroll.gone" };
    }
    if (this.#gone(r.session)) {
      this.#settle(r, "withdrawn", "", false);
      return { ok: false, status: 422, message: "this chat is archived", code: "station.refused.enroll.gone" };
    }
    if (viewer.role === "viewer") {
      return { ok: false, status: 403, message: "viewers cannot approve adding a station", code: "station.refused.enroll.viewersCannot" };
    }
    if (r.mode === "full" && viewer.role !== "owner" && viewer.role !== "admin") {
      return { ok: false, status: 403, message: "only workspace owners and admins can approve adding a full station", code: "station.refused.enroll.managersOnly" };
    }
    if (r.person !== "") {
      const viewerEmail = (viewer.email ?? "").trim().toLowerCase();
      if (viewerEmail === "" || viewerEmail !== r.person.trim().toLowerCase()) {
        return { ok: false, status: 403, message: "only the named member can decide this enrollment request", code: "station.refused.enroll.notAssignee" };
      }
    }
    return { ok: true, request: r };
  }

  check(
    id: string,
    workspace: string,
    viewer: { sub: string; email?: string; role: string },
  ): EnrollCheckResult {
    return this.#checkDecision(id, workspace, viewer);
  }

  decide(
    id: string,
    workspace: string,
    viewer: { sub: string; email?: string; role: string },
    allow: boolean,
    grant?: EnrollGrant,
  ): EnrollCheckResult {
    const checked = this.#checkDecision(id, workspace, viewer);
    if (!checked.ok) return checked;
    const r = checked.request;
    const by = (viewer.email || viewer.sub || "").trim();
    if (!allow) {
      this.#settle(r, "denied", by, true);
      return { ok: true, request: this.get(r.id) ?? r };
    }
    const envVars = grant ? populatedEnrollEnv(grant) : {};
    if (Object.keys(envVars).length === 0 || grant === undefined) {
      return { ok: false, status: 400, message: "approved enrollment requires token or install command", code: "station.refused.badRequest" };
    }
    const proposedName = r.name;
    let finalName = r.name;
    if (grant.name !== undefined) {
      try {
        finalName = cleanName(grant.name);
      } catch (e) {
        return {
          ok: false,
          status: 400,
          message: e instanceof Error ? e.message : "invalid station name",
          code: "station.refused.badRequest",
        };
      }
    }
    const finalGrant: EnrollGrant = { ...grant, name: finalName };
    r.name = finalName;
    this.#held.set(r.id, {
      id: r.id,
      ws: r.ws,
      session: r.session,
      name: finalName,
      mode: r.mode,
      expiresAtMs: grantExpiryMs(this.#d.now(), finalGrant.expiresAt),
      grant: finalGrant,
    });
    this.#settle(r, "approved", by, true, finalGrant, proposedName);
    return { ok: true, request: this.get(r.id) ?? r };
  }

  async run(
    session: string,
    ws: string,
    id: string,
    command: string,
    cwd: string | undefined,
    timeoutSecs: number | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) throw new Refused("station enrollment command cancelled");
    if (this.#gone(session)) throw new Refused("this chat is archived or gone");
    const cmd = command.trim();
    if (cmd === "") throw new Refused("command is required when run is given");
    this.#sweepHeld();
    const held = this.#held.get(id);
    if (held === undefined || held.session !== session || held.ws !== ws) {
      const r = this.get(id);
      if (r !== null && r.session === session && r.ws === ws && r.status === "approved") {
        throw new Refused(`station enrollment grant ${id} has expired or was cleared (station restarts clear in-memory grants); ask again with station_enroll`);
      }
      throw new Refused(`no active station enrollment grant ${id} for this chat`);
    }
    const remainingMs = held.expiresAtMs - this.#d.now();
    if (remainingMs <= 0) {
      this.#held.delete(id);
      throw new Refused(`station enrollment grant ${id} has expired; ask again with station_enroll`);
    }
    const workspaceDir = this.#d.hub.store.getSession(session)?.workspace ?? null;
    if (!workspaceDir) throw new Refused("this chat has no workspace directory");
    const resolvedCwd = await resolveCwd(workspaceDir, cwd);
    const secs = timeoutSecs === undefined
      ? RUN_DEFAULT_TIMEOUT_SECS
      : Math.max(1, Math.min(RUN_MAX_TIMEOUT_SECS, Math.floor(timeoutSecs)));
    const env = { ...baseEnv(), ...populatedEnrollEnv(held.grant) };
    const hidden = hiddenFromGrant(held.grant);

    const isActive = (): boolean => {
      const cur = this.#held.get(id);
      return cur !== undefined && cur.session === session && cur.ws === ws && this.#d.now() < cur.expiresAtMs && !this.#gone(session);
    };

    const runAbort = new AbortController();
    const stopRun = () => runAbort.abort();
    let set = this.#running.get(id);
    if (!set) {
      set = new Set();
      this.#running.set(id, set);
    }
    set.add(stopRun);
    if (signal) {
      if (signal.aborted) stopRun();
      else signal.addEventListener("abort", stopRun, { once: true });
    }
    const cancelExpiry = wall.after(remainingMs, () => {
      const cur = this.#held.get(id);
      if (cur !== undefined && this.#d.now() >= cur.expiresAtMs) {
        this.#held.delete(id);
      }
      stopRun();
    });

    let ran;
    try {
      ran = await spawnScrubbed(
        { command: cmd, cwd: resolvedCwd, timeoutMs: secs * 1000 },
        env,
        hidden,
        { signal: runAbort.signal, active: isActive },
      );
    } finally {
      cancelExpiry();
      signal?.removeEventListener("abort", stopRun);
      set.delete(stopRun);
      if (set.size === 0) this.#running.delete(id);
    }

    if (signal?.aborted) {
      throw new Refused("station enrollment command cancelled");
    }
    if (!isActive() && runAbort.signal.aborted) {
      throw new Refused(`station enrollment grant ${id} expired or was revoked during execution`);
    }
    return JSON.stringify({
      grant: id,
      exitCode: ran.code,
      ...(ran.signal ? { signal: ran.signal } : {}),
      ...(ran.timedOut ? { timedOut: true } : {}),
      ...(ran.cut ? { truncated: true } : {}),
      output: ran.output,
    });
  }

  #appCardThread(session: string, decider: string | undefined): SessionThread | null {
    const hub = this.#d.hub;
    if (!hub.internal) return null;
    if (this.#gone(session)) return null;
    const row = hub.store.getSession(session);
    if (row === null) return null;
    const creator = row.createdBy || decider?.trim().toLowerCase() || "";
    const home = ensureConversationChat(hub as unknown as Hub, session, creator, null);
    if (home.hiddenAt != null || hub.store.manuallyArchived?.(home.id)) return null;
    const joined = hub.store.sessionThreadById(session, home.id);
    if (joined !== null) return joined;
    hub.store.joinThread?.(home.id, session, INTERNAL_CONNECT);
    return { connect: INTERNAL_CONNECT, thread: home };
  }

  async #post(session: string, thread: SessionThread, r: EnrollRequest, signal?: AbortSignal): Promise<{ thread: number; ts: string | null }> {
    const lang = stationLang();
    const text = tr(lang, r.mode === "tasks" ? "station.enroll.ask.tasks" : "station.enroll.ask.full", {
      name: r.name,
      reason: r.reason,
    });
    const card: Record<string, unknown> = {
      type: "options",
      options: [],
      ...(r.person ? { assignee: r.person } : {}),
      enroll: {
        request: r.id,
        ws: r.ws,
        name: r.name,
        mode: r.mode,
        reason: r.reason,
        ...(r.person ? { person: r.person } : {}),
      },
    };
    if (thread.thread.surface === STILLFAIL_SURFACE) {
      const ts = await postCard(this.#d.hub, session, thread, text, card, null, undefined, signal);
      return { thread: thread.thread.id, ts };
    }
    await postCard(this.#d.hub, session, thread, text, null, null, undefined, signal);
    if (this.get(r.id)?.status !== "pending") return { thread: thread.thread.id, ts: null };
    const appThread = this.#appCardThread(session, r.person);
    if (appThread === null) return { thread: thread.thread.id, ts: null };
    const ts = await postCard(this.#d.hub, session, appThread, text, card, null, undefined, signal);
    return { thread: appThread.thread.id, ts };
  }

  #settle(r: EnrollRequest, status: EnrollStatus, by: string, notify: boolean, grant?: EnrollGrant, proposedName?: string): void {
    if (r.status !== "pending") return;
    r.status = status;
    r.by = by;
    r.decidedAt = this.#secs();
    const outcome: Record<string, unknown> = {
      status,
      ...(by ? { by } : {}),
      ...(status === "approved" ? { name: r.name } : {}),
    };
    if (r.thread !== null && r.cardTs !== null && this.#d.cardOutcomes) {
      this.#d.cardOutcomes.save({ thread: r.thread, ts: r.cardTs, agent: r.session, field: "enroll", close: true, outcome }, () => this.#save(r));
    } else {
      this.#save(r);
      if (r.thread !== null && r.cardTs !== null) {
        this.#d.hub.store.withdrawCard(r.session, r.thread, r.cardTs);
        this.#d.hub.store.restateCard(r.session, r.thread, r.cardTs, (card) => ({ ...card, enroll: { ...card?.enroll, outcome } }));
      }
    }
    if (notify && !this.#d.hub.systemCards?.quiet) {
      try {
        const msg =
          status === "approved" && grant !== undefined
            ? approvedNotice(r, grant, proposedName)
            : status === "denied"
              ? deniedNotice(r)
              : expiredNotice(r);
        this.#d.hub.notify(r.session, msg);
      } catch {
        // Session gone.
      }
    }
    this.#arm();
  }
}
