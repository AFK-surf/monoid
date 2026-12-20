import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { clock, nowSeconds } from "../src/auth.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryOrgs } from "../src/directory/orgs.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectoryStations } from "../src/directory/stations.ts";
import { DirectoryWorkspaces } from "../src/directory/workspaces.ts";
import type { Delivery } from "../src/directory/types.ts";
import type { AccountEvent, OrgAuditEvent } from "../src/types.ts";
import type { Env } from "../src/env.ts";
import { OrgAuditStore } from "../src/org-audit-store.ts";

export function random(seed: number) {
  const int = (n: number) => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor(((t ^ (t >>> 14)) >>> 0) * n / 4294967296);
  };
  return { int, pick: <T>(xs: readonly T[]) => xs[int(xs.length)]! };
}
export type Rng = ReturnType<typeof random>;

function setting(key: string, fallback: number, min = 1) {
  const value = Number(process.env[key] ?? fallback);
  assert(Number.isSafeInteger(value) && value >= min, key);
  return value;
}

// Delete blocks down to single commands, restarting after each successful reduction.
export async function shrink<T>(ops: T[], fails: (xs: T[]) => Promise<boolean>) {
  for (let width = Math.ceil(ops.length / 2); width; width = Math.floor(width / 2)) {
    for (let i = 0; i < ops.length;) {
      const trial = ops.slice(0, i).concat(ops.slice(i + width));
      if (await fails(trial)) {
        ops = trial;
        i = 0;
      } else i += width;
    }
  }
  return ops;
}

export async function property<T>(generate: (r: Rng, i: number) => T, replay: (ops: T[], seed: number) => Promise<void>, runs = 12, steps = 40) {
  const start = setting("ORG_PBT_SEED", 2026, 0);
  const count = setting("ORG_PBT_RUNS", runs);
  const length = setting("ORG_PBT_STEPS", steps);
  for (let seed = start; seed < start + count; seed++) {
    const r = random(seed);
    const ops = Array.from({ length }, (_, i) => generate(r, i));
    try {
      await replay(ops, seed);
    } catch (error) {
      // Keep the same assertion site. An unrelated failure is not a smaller witness.
      const site = (e: unknown) => {
        if (!(e instanceof Error)) return String(e);
        const frame = e.stack?.split("\n").find(l => /at .*org-pbt\.test\.ts/.test(l));
        return e.name + ":" + (frame ?? e.message);
      };
      let last = error;
      const shrunkOps = await shrink(ops, async xs => {
        try { await replay(xs, seed); } catch (e) {
          if (site(e) === site(error)) { last = e; return true; }
        }
        return false;
      });
      throw new Error(JSON.stringify({ seed, originalLen: ops.length, shrunkLen: shrunkOps.length, shrunkOps, error: String(last) }), { cause: last });
    }
  }
}

export function memory() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  const statements = new Map<string, StatementSync>();
  let id = 0;
  const storage = {
    sql: { exec(query: string, ...args: SQLInputValue[]) {
      if (!/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query) && !args.length) {
        sqlite.exec(query);
        return { toArray: () => [] };
      }
      let stmt = statements.get(query);
      if (!stmt) statements.set(query, stmt = sqlite.prepare(query));
      const rows = stmt.all(...args);
      return { toArray: () => rows };
    } },
    transactionSync<T>(f: () => T) {
      const name = "sp_" + ++id;
      sqlite.exec("SAVEPOINT " + name);
      try {
        const result = f();
        sqlite.exec("RELEASE " + name);
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK TO " + name + "; RELEASE " + name);
        throw error;
      }
    },
  } as unknown as DurableObjectStorage;
  return { sqlite, storage };
}

export class Fixture {
  readonly main = memory();
  readonly db = new DirectoryDb({ storage: this.main.storage } as DurableObjectState, {} as Env);
  readonly logs = new Map<string, { store: OrgAuditStore; rows(): OrgAuditEvent[]; close(): void }>();
  readonly tables: string[];
  readonly changed = new Set<string>();
  readonly workspaceLists = new Set<string>();
  readonly revoked = new Set<string>();
  readonly orgs: DirectoryOrgs;
  readonly stations: DirectoryStations;
  alarm: number | null = null;
  now = 1800000000;

  constructor() {
    const noop = () => {};
    initSchema(this.db, { freePlan: noop, stationMembers: noop, stationCapFloor: noop });
    this.tables = this.db.rows("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map(r => String(r.name));
    const host = {
      adminChanged: noop, sendState: noop, resetDevicesSeen: noop,
      changed: (ws: string) => this.changed.add(ws),
      tell: (_subs: Iterable<string>, ...events: AccountEvent[]) => {
        for (const e of events) if (e.type === "org" && e.lists.includes("workspaces")) this.workspaceLists.add(e.id);
      },
      disconnect: noop, notifyStationPeers: noop, gardenRemoved: noop, wakePersonLocks: noop, hubChanged: noop,
      delivered: async () => {}, locked: () => false,
      orgExpiry: async (at: number) => { this.alarm = Math.min(this.alarm ?? Infinity, at); },
      revoke: (ws: string, kind: string, id: string) => this.revoked.add([ws, kind, id].join(":")),
      deliver: (kind: string, org: string, body: Delivery) => {
        if (kind !== "org_audit") return;
        if (!this.logs.has(org)) {
          const { sqlite, storage } = memory();
          const store = new OrgAuditStore(storage);
          const read = sqlite.prepare("SELECT * FROM audit_events ORDER BY rowid");
          this.logs.set(org, { store, rows: () => read.all() as unknown as OrgAuditEvent[], close: () => sqlite.close() });
        }
        this.logs.get(org)!.store.deliver(org, body);
      },
    } as unknown as DirectoryHost;
    this.orgs = new DirectoryOrgs(this.db, host);
    const stations = this.stations = new DirectoryStations(this.db, host);
    const workspaces = new DirectoryWorkspaces(this.db, host);
    host.managedEnrolled = noop;
    host.redeemOrgEnrollment = this.orgs.redeemOrgEnrollment.bind(this.orgs);
    host.orgEnrolled = this.orgs.orgEnrolled.bind(this.orgs);
    host.orgsTold = this.orgs.orgsTold.bind(this.orgs);
    host.rigsGone = stations.rigsGone.bind(stations);
    host.left = stations.left.bind(stations);
    host.stationCap = workspaces.stationCap.bind(workspaces);
    host.removeWorkspace = workspaces.remove.bind(workspaces);
    host.orgWorkspaceDeletedTx = this.orgs.orgWorkspaceDeletedTx.bind(this.orgs);
    host.orgWorkspaceRemoved = this.orgs.orgWorkspaceRemoved.bind(this.orgs);
  }

  // Include every Directory table and the entire physical audit log, even hidden
  // operator events and rows past the first page. SQLite materializes each result.
  capture() {
    const rows = this.tables.map(table => this.db.rows('SELECT * FROM "' + table + '" ORDER BY rowid'));
    const audit = new Map([...this.logs].map(([org, log]) => [org, log.rows()]));
    return { rows, audit };
  }

  async tenant(prefix = "") {
    const users = ["owner", "admin", "hr", "infra", "temp", "lead", "audit", "member", "twin", "away", "guest"].map(x => prefix + x);
    const [owner, admin, hr, infra, temp, lead, audit, member, twin, away, guest] = users;
    const email = (s: string) => (s === twin ? hr : s) + "@example.test";
    for (const sub of users) this.db.run("INSERT INTO users(sub,email,email_lower,created_at) VALUES (?,?,?,?)", sub, email(sub), email(sub).toLowerCase(), nowSeconds());
    const api = this.orgs;
    const org = api.adminCreateOrg("system", { name: "Org", owner_email: email(owner), max_seats: 11, max_workspaces: 4, max_stations: 5, max_rigs: 5 }).id;
    await api.addOrgMembers(owner, org, { emails: users.slice(1,-1).map(email) });
    const team = api.createTeam(owner, org, { name: "Root" }).id;
    const child = api.createTeam(owner, org, { name: "Child", parent_id: team }).id;
    api.createTeam(owner, org, { name: "Other" });
    await api.setTeamMember(owner, org, child, member, true);
    for (const [principal_id, role_id] of [[admin,"org_admin"], [hr,"people_admin"], [infra,"infra_admin"], [temp,"team_admin"], [lead,"team_admin"], [audit,"auditor"]]) {
      const scoped = role_id === "team_admin";
      await api.addBinding(owner, org, { principal_type: "user", principal_id, role_id, scope_type: scoped ? "team" : "org", scope_id: scoped ? team : org, expires_at: principal_id === temp ? this.now + 30 : null });
    }
    await api.updateOrgMember(owner, org, away, { status: "suspended" });
    const role = api.createRole(owner, org, { name: "Custom", permissions: ["people.manage"] }).id;
    const ws = (await api.createOrgWorkspace(owner, org, { name: "One", team_id: child, max_stations: 1 })).id;
    const other = (await api.createOrgWorkspace(owner, org, { name: "Two" })).id;
    const pool = api.createPool(owner, org, { name: "Pool", team_id: team }).id;
    return { org, users, email, owner, admin, hr, infra, temp, lead, audit, member, twin, away, guest, team, child, role, ws, other, pool };
  }

  async enroll(t: Tenant, station: string, pool?: string, workspace?: string) {
    const { token } = await this.orgs.createOrgEnrollment(t.owner, t.org, { name: station, mode: pool ? "compute" : "agent", pool, workspace });
    await this.stations.enroll(token, station, null, false, false, false, "org-oneway");
  }
}
export type Tenant = Awaited<ReturnType<Fixture["tenant"]>>;

export async function fixture(seed: number, run: (f: Fixture) => Promise<void>) {
  const f = new Fixture();
  const old = clock.now, date = Date.now, descriptor = Object.getOwnPropertyDescriptor(crypto, "getRandomValues");
  const rng = random(seed ^ 0xcafe);
  try {
    // ULIDs use Date.now and Web Crypto directly, even with an injected auth clock.
    Date.now = clock.now = () => f.now * 1000;
    Object.defineProperty(crypto, "getRandomValues", { configurable: true, value: (bytes: Uint8Array) => { for (let i = 0; i < bytes.length; i++) bytes[i] = rng.int(256); return bytes; } });
    await run(f);
  } finally {
    if (descriptor) Object.defineProperty(crypto, "getRandomValues", descriptor);
    else Reflect.deleteProperty(crypto, "getRandomValues");
    Date.now = date;
    clock.now = old;
    for (const log of f.logs.values()) log.close();
    f.main.sqlite.close();
  }
}
