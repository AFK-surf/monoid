// Only the test bundler imports this entry. Production exports no fixture routes.
import { DirectoryDb, rowsRead, stationViewsQuery } from "../src/directory/db";
import { initSchema } from "../src/directory/schema";
import { membershipFrame } from "../src/grants";
import { DurableObject } from "cloudflare:workers";
import type { RefreshOutcome } from "../src/account";
import productionWorker, { CoreDirectory, createCloudWorker, Account as ProductionAccount, Directory as ProductionDirectory, LoginAttempt as ProductionLoginAttempt, LoginLimiter as ProductionLoginLimiter, Pairing as ProductionPairing, ServiceStatus as ProductionServiceStatus, Station as ProductionStation } from "../src/index";
import { resetAfkCacheForTests } from "../src/afk";
import { clock, signToken, nowSeconds, reply, readJson } from "../src/auth";
import { testMovedPolicy } from "../src/directory/locks";
import { DirectoryError, sockets, type Delivery } from "../src/directory";
import type { Role, WorkspaceView } from "../src/types";
import { forgetEdgeChangelog, serveChangelog } from "../src/changelog";
import { pushStationMissedSchedule } from "../src/push";
import type { Env } from "../src/env";
import type { MailMessage } from "../src/mail";
// Generation-scoped isolation for reusing one workerd/Miniflare instance across sequential test harnesses
// within a single test file process (test/harness.ts). Empty `testGen` leaves standalone harnesses untouched.
const DO_BINDINGS = [
  "ACCOUNTS", "LOGINS", "LOGIN_LIMITS", "DIRECTORY",
  "SERVICE_STATUS", "STATIONS", "PAIRINGS", "RELAY", "RELAY_BUDGET",
] as const;
let testGen = "";
let envOverrides: Record<string, unknown> | null = null;
let envDeletions: Set<string> | null = null;

function wrapNamespace<T extends object>(ns: T, gen: string): T {
  if (!gen || !ns) return ns;
  const prefix = `${gen}:`;
  return new Proxy(ns, {
    get(target, prop, receiver) {
      if (prop === "idFromName") {
        return (name: string) => (target as unknown as DurableObjectNamespace).idFromName(prefix + name);
      }
      if (prop === "getByName") {
        return (name: string, ...args: unknown[]) =>
          (target as unknown as { getByName(name: string, ...args: unknown[]): unknown }).getByName(prefix + name, ...args);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function wrapBucket(bucket: R2Bucket, gen: string): R2Bucket {
  if (!gen || !bucket) return bucket;
  const prefix = `${gen}/`;
  const strip = (key: string) => (key.startsWith(prefix) ? key.slice(prefix.length) : key);
  const wrapObj = <O extends R2Object>(obj: O): O =>
    new Proxy(obj, {
      get(target, prop, receiver) {
        if (prop === "key") return strip(target.key);
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return new Proxy(bucket, {
    get(target, prop, receiver) {
      if (prop === "get") {
        return async (key: string, options?: R2GetOptions) => {
          const obj = await target.get(prefix + key, options);
          return obj ? wrapObj(obj) : null;
        };
      }
      if (prop === "head") {
        return async (key: string) => {
          const obj = await target.head(prefix + key);
          return obj ? wrapObj(obj) : null;
        };
      }
      if (prop === "put") {
        return async (key: string, value: Parameters<R2Bucket["put"]>[1], options?: R2PutOptions) => {
          const obj = await target.put(prefix + key, value, options);
          return obj ? wrapObj(obj) : null;
        };
      }
      if (prop === "delete") {
        return (keys: string | string[]) => target.delete(Array.isArray(keys) ? keys.map((k) => prefix + k) : prefix + keys);
      }
      if (prop === "list") {
        return async (options?: R2ListOptions) => {
          const listed = await target.list({ ...options, prefix: prefix + (options?.prefix ?? "") });
          return {
            ...listed,
            objects: listed.objects.map(wrapObj),
            delimitedPrefixes: listed.delimitedPrefixes.map(strip),
          };
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function isolatedEnv<E extends Env>(env: E): E {
  if (!testGen && !envOverrides && !envDeletions) return env;
  const out = { ...env } as Record<string, unknown>;
  if (envDeletions) {
    for (const key of envDeletions) delete out[key];
  }
  if (envOverrides) {
    for (const [key, value] of Object.entries(envOverrides)) out[key] = value;
  }
  if (testGen) {
    for (const binding of DO_BINDINGS) {
      if (out[binding]) out[binding] = wrapNamespace(out[binding] as object, testGen);
    }
    if (out.RELEASES) out.RELEASES = wrapBucket(out.RELEASES as R2Bucket, testGen);
  }
  return out as E;
}

export class LoginLimiter extends ProductionLoginLimiter {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, isolatedEnv(env));
  }
}

/** Calls to an object that fail as Cloudflare's do when it moved the object, or says it is overloaded. */
class Losing {
  #asked = 0;
  #losing = 0;
  #kind: "lost" | "overloaded" | "type_error" = "lost";
  /** The next `times` calls fail. */
  lose(times: number, overloaded = false, kind?: "lost" | "overloaded" | "type_error") {
    this.#losing = times;
    this.#kind = kind ?? (overloaded ? "overloaded" : "lost");
    this.#asked = 0;
  }
  /** How often it was called since `lose`. */
  askedSince() {
    return this.#asked;
  }
  call() {
    this.#asked++;
    if (this.#losing === 0) return;
    this.#losing--;
    if (this.#kind === "overloaded") throw Object.assign(new Error("Durable Object is overloaded. Too many requests queued."), { overloaded: true, retryable: true });
    if (this.#kind === "type_error") throw new TypeError('The RPC receiver does not implement the method "verifyHubLoad".');
    throw new Error("Network connection lost.");
  }
}

export class Pairing extends ProductionPairing {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, isolatedEnv(env));
  }
  #alarmGate: Promise<void> | null = null;
  #letAlarm: (() => void) | null = null;
  #alarmHeld: Promise<void> | null = null;
  #markAlarmHeld: (() => void) | null = null;
  #failAlarmOnce = false;
  #tellGate: Promise<void> | null = null;
  #letTell: (() => void) | null = null;
  #tellHeld: Promise<void> | null = null;
  #markTellHeld: (() => void) | null = null;
  #failTells = 0;
  /** Holds the next `scheduleAlarm` call before it reaches storage until `letAlarm()`. */
  holdNextAlarm() {
    this.#alarmGate = new Promise<void>((resolve) => (this.#letAlarm = resolve));
    this.#alarmHeld = new Promise<void>((resolve) => (this.#markAlarmHeld = resolve));
  }
  alarmHeld() {
    return this.#alarmHeld ?? Promise.resolve();
  }
  letAlarm() {
    this.#letAlarm?.();
    this.#letAlarm = null;
  }
  /** Rejects the next `scheduleAlarm` call once. */
  failNextAlarm() {
    this.#failAlarmOnce = true;
  }
  /** Holds the next `tell` call before delivery until `letTell()`. */
  holdNextTell() {
    this.#tellGate = new Promise<void>((resolve) => (this.#letTell = resolve));
    this.#tellHeld = new Promise<void>((resolve) => (this.#markTellHeld = resolve));
  }
  tellHeld() {
    return this.#tellHeld ?? Promise.resolve();
  }
  letTell() {
    this.#letTell?.();
    this.#letTell = null;
  }
  /** Rejects the next `times` `tell` calls. */
  failNextTell(times = 1) {
    this.#failTells = times;
  }
  getAlarm() {
    return this.ctx.storage.getAlarm();
  }
  #logged: Record<string, string | number | undefined>[] = [];
  /** What it put in the log so far. */
  logged() {
    return this.#logged;
  }
  protected override log(fields: Record<string, string | number | undefined>): void {
    this.#logged.push(fields);
  }
  /** Its deadline come: the clock is the test's to move. */
  async rings() {
    await this.ctx.storage.deleteAlarm();
    return this.alarm();
  }
  /** Runs `rings()` inside the DO and returns the thrown error message, or null when it resolved. */
  async ringsCatching(): Promise<string | null> {
    try {
      await this.rings();
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  protected override async tell(sub: string, frame: string): Promise<void> {
    if (this.#failTells > 0) {
      this.#failTells--;
      throw new Error("tell_failed");
    }
    const gate = this.#tellGate;
    if (gate) {
      this.#tellGate = null;
      this.#markTellHeld?.();
      this.#markTellHeld = null;
      await gate;
    }
    await super.tell(sub, frame);
  }
  protected override async scheduleAlarm(atMs: number): Promise<void> {
    if (this.#failAlarmOnce) {
      this.#failAlarmOnce = false;
      throw new Error("alarm_failed");
    }
    const gate = this.#alarmGate;
    if (gate) {
      this.#alarmGate = null;
      this.#markAlarmHeld?.();
      this.#markAlarmHeld = null;
      await gate;
    }
    await super.scheduleAlarm(atMs);
  }
}

// The moment the tests run at (harness.ts NOW_MS), unless they run on the machine's time (dev.ts). The Worker and its
// objects share this isolate, and so the clock.
declare const TEST_NOW_MS: number | null;
/** How far the clock has been put forward (`/__test/later`), in ms. */
let later = 0;
if (TEST_NOW_MS !== null) clock.now = () => TEST_NOW_MS + later;
testMovedPolicy.isAllowed = (env) => (env as { ALLOW_MOVED_FOR_TESTS?: string } | null)?.ALLOW_MOVED_FOR_TESTS === "1";

/**
 * With TEST_MAIL (harness.ts `mail`), signing in with an email is offered, its codes (and the API's mails to people
 * added to a workspace) sent to https://mail.test/send,
 * where the harness keeps them, instead of through Cloudflare Email Service; an answer other than 200 is the error the
 * binding throws, its body the error's code.
 */
const withTestMail = <E extends Env & { TEST_MAIL?: string }>(env: E): E => {
  if (!env.TEST_MAIL) return env;
  const send = async (message: MailMessage) => {
    const answer = await fetch("https://mail.test/send", { method: "POST", body: JSON.stringify(message) });
    if (!answer.ok) throw Object.assign(new Error("not sent"), { code: await answer.text() });
    return { messageId: crypto.randomUUID() };
  };
  return { ...env, EMAIL: { send }, EMAIL_FROM: "noreply@relay.example" };
};
export class LoginAttempt extends ProductionLoginAttempt {
  constructor(ctx: DurableObjectState, env: Env & { TEST_MAIL?: string }) {
    super(ctx, withTestMail(isolatedEnv(env)));
  }
  /** The attempt as it is kept; put back as it was (an object ended before it wrote what it did), or gone (its alarm). */
  stored() {
    return this.ctx.storage.kv.get<object>("attempt");
  }
  put(attempt: object) {
    this.ctx.storage.kv.put("attempt", attempt);
  }
  forget() {
    this.ctx.storage.kv.delete("attempt");
  }
}

/** Once a socket's close has been handled (since the last time this said so), on whichever object held it. */
class Leaving {
  #waiting = new Map<string, () => void>();
  #done = new Set<string>();
  closed(key: string) {
    this.#done.add(key);
    this.#waiting.get(key)?.();
  }
  async left(key: string) {
    if (!this.#done.has(key)) await new Promise<void>((resolve) => this.#waiting.set(key, resolve));
    this.#done.delete(key);
  }
}

/**
 * What a socket said that is not answered yet, on the object that holds it. The runtime starts a message's handler
 * before it reads the socket's next one, so one said before a ping is counted here by the ping's pong.
 */
class Saying {
  #open = new Set<Promise<void>>();
  through(handled: Promise<void>): Promise<void> {
    this.#open.add(handled);
    const over = () => void this.#open.delete(handled);
    handled.then(over, over);
    return handled;
  }
  async answered(): Promise<void> {
    while (this.#open.size > 0) await Promise.allSettled([...this.#open]);
  }
}

export class OpenDirectory extends CoreDirectory {
  sqlRows(query: string): Record<string, SqlStorageValue>[] {
    return this.ctx.storage.sql.exec<Record<string, SqlStorageValue>>(query).toArray();
  }
  override settled() {
    return super.settled();
  }
}

export class Directory extends ProductionDirectory {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, isolatedEnv(env));
  }
  #losing = new Losing();
  /** The next calls of `isStation` fail. */
  lose(times: number, overloaded?: boolean) {
    this.#losing.lose(times, overloaded);
  }
  askedSince() {
    return this.#losing.askedSince();
  }
  override isStation(station: string): boolean {
    this.#losing.call();
    return super.isStation(station);
  }
  #stationStateFails = 0;
  /** The next `times` calls of `stationState` throw a non-retryable error. */
  failStationState(times: number) {
    this.#stationStateFails = times;
  }
  override stationState(station: string): string | null {
    if (this.#stationStateFails > 0) {
      this.#stationStateFails--;
      throw new Error("stationState failed (test)");
    }
    return super.stationState(station);
  }
  #readLosing = new Losing();
  /** The next calls of `workspace`, `credentialDevice` and `me` fail. */
  loseRead(times: number, overloaded?: boolean) {
    this.#readLosing.lose(times, overloaded);
  }
  loseReadTypeError(times = 1) {
    this.#readLosing.lose(times, false, "type_error");
  }
  readAskedSince() {
    return this.#readLosing.askedSince();
  }
  override workspace(...args: Parameters<ProductionDirectory["workspace"]>) {
    this.#readLosing.call();
    return super.workspace(...args);
  }
  #lateCredential = new LateOpening();
  #undatedCredentials = false;
  /** The next credential's answer, once decided here, held back from the Worker that signs it until `letCredential()`. */
  holdCredential() {
    this.#lateCredential = new LateOpening();
    this.#lateCredential.hold();
  }
  credentialHeld() {
    return this.#lateCredential.held();
  }
  letCredential() {
    this.#lateCredential.go();
  }
  /** Credentials' answers without their date from now on, as a Directory from before `issued_at` gives them. */
  dateNoCredential() {
    this.#undatedCredentials = true;
  }
  override credentialDevice(...args: Parameters<ProductionDirectory["credentialDevice"]>) {
    this.#readLosing.call();
    const answer = super.credentialDevice(...args);
    if (this.#undatedCredentials) delete (answer as { issued_at?: number }).issued_at;
    // (over RPC an answer may as well be a promise of itself)
    return this.#lateCredential.through(Promise.resolve(answer)) as unknown as typeof answer;
  }
  override me(...args: Parameters<ProductionDirectory["me"]>) {
    this.#readLosing.call();
    return super.me(...args);
  }
  /** A statement of a test's own run on this object's tables. */
  sqlRun(query: string, ...bindings: SqlStorageValue[]): null {
    this.ctx.storage.sql.exec(query, ...bindings);
    return null;
  }
  /** Test helper: runs a batch of SQL statements in a single transaction/RPC. */
  sqlBatch(statements: [string, ...SqlStorageValue[]][]): null {
    this.ctx.storage.transactionSync(() => {
      for (const [query, ...bindings] of statements) this.ctx.storage.sql.exec(query, ...bindings);
    });
    return null;
  }
  /** A query of a test's own on this object's tables, its rows. */
  sqlRows(query: string, ...bindings: SqlStorageValue[]): Record<string, SqlStorageValue>[] {
    return this.ctx.storage.sql.exec<Record<string, SqlStorageValue>>(query, ...bindings).toArray();
  }
  /** Test-only helpers replacing stripped /v1/admin/* mutations for core tests. */
  setMayCreate(sub: string, on: boolean) {
    this.ctx.storage.sql.exec("UPDATE users SET admitted = ? WHERE sub = ?", on ? "granted" : "free", sub);
    return { sub, may_create: on };
  }
  createInviteCode(note = "", beta = false): { code: string } {
    const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    const bare = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
    const code = `${bare.slice(0, 4)}-${bare.slice(4, 8)}-${bare.slice(8)}`;
    const now = nowSeconds();
    this.ctx.storage.sql.exec(
      "INSERT INTO invite_codes (code, note, created_by, created_at, expires_at, beta) VALUES (?, ?, 'test', ?, ?, ?)",
      code, note, now, now + 30 * 86_400, beta ? 1 : null,
    );
    return { code };
  }
  setWorkspaceLimits(workspace: string, limits: { members?: number | null; stations?: number | null }) {
    this.ctx.storage.sql.exec(
      "UPDATE workspaces SET max_members = ?, max_stations = ? WHERE id = ?",
      limits.members ?? null, limits.stations ?? null, workspace,
    );
  }
  /** Test-only load summary replacing stripped ProductionDirectory.adminLoad for sockets.test.ts. */
  adminLoad() {
    const sql = this.ctx.storage.sql;
    const socketsList = this.ctx.getWebSockets();
    let devices = 0, stations = 0;
    for (const ws of socketsList) {
      const att = ws.deserializeAttachment() as { sub?: string; station?: string } | null;
      if (att?.station) stations++;
      else if (att?.sub) devices++;
    }
    const live = {
      accounts: Number(sql.exec("SELECT COUNT(*) AS n FROM live WHERE kind = 'account'").one().n),
      stations: Number(sql.exec("SELECT COUNT(*) AS n FROM live WHERE kind = 'station'").one().n),
    };
    const waiting = Number(sql.exec("SELECT COUNT(*) AS n FROM outbox").one().n);
    return { held: { devices, stations }, live, waiting, bytes: 0 };
  }
  /** What SQLite says refusing a statement of a test's own (null: it ran), as its checks refuse what may not be kept. */
  sqlRefusal(query: string, ...bindings: SqlStorageValue[]): string | null {
    try {
      this.ctx.storage.sql.exec(query, ...bindings).toArray();
      return null;
    } catch (error) {
      return String(error);
    }
  }
  /** The rows `call` (one of this object's own, by name) took of SQLite. */
  rowsOf(call: string, ...args: unknown[]): number | string {
    const before = rowsRead.n;
    try {
      (this as unknown as Record<string, (...a: unknown[]) => unknown>)[call]!(...args);
    } catch (error) {
      return String(error);
    }
    return rowsRead.n - before;
  }
  /** The reads `call` (one of this object's own, by name) made of SQLite. */
  queriesOf(call: string, ...args: unknown[]): number | string {
    const before = rowsRead.queries;
    try {
      (this as unknown as Record<string, (...a: unknown[]) => unknown>)[call]!(...args);
    } catch (error) {
      return String(error);
    }
    return rowsRead.queries - before;
  }
  /**
   * What `call` (one of this object's own, by name) answers, and the rows SQLite read for each statement it ran, until
   * what it told others got there. The count is the cursors' own: a table walked whole counts whole, however little of
   * it came back.
   */
  async readsOf(call: string, ...args: unknown[]): Promise<{ answer: unknown; reads: { sql: string; rows: number }[] }> {
    const sql = this.ctx.storage.sql;
    const ran: { sql: string; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] = [];
    const exec = sql.exec;
    Object.defineProperty(sql, "exec", {
      configurable: true,
      value: (query: string, ...bindings: SqlStorageValue[]) => {
        const cursor = exec.call(sql, query, ...bindings);
        ran.push({ sql: query, cursor });
        return cursor;
      },
    });
    try {
      const answer = await (this as unknown as Record<string, (...a: unknown[]) => unknown>)[call]!(...args);
      await this.settled();
      return { answer, reads: ran.map(({ sql, cursor }) => ({ sql, rows: cursor.rowsRead })) };
    } finally {
      delete (sql as { exec?: unknown }).exec;
    }
  }
  /** This object started again on what it keeps, as after an eviction, and what it does as it starts done. */
  async startAgain(): Promise<void> {
    new ProductionDirectory(this.ctx, this.env);
    await this.ctx.blockConcurrencyWhile(async () => {});
  }
  /** This object ended, as by a deploy: the next call (by a new stub) starts another on what it keeps. */
  evict(): void {
    this.ctx.abort("test-evict");
  }
  /** The alarm gone off, as the platform has it go off (none is set until something sets one): what failed, and when the
   * next is set for. With `unset`, setting one fails, saying that. */
  async ring(unset?: string): Promise<{ failed: string | null; next: number | null }> {
    const { storage } = this.ctx;
    await storage.deleteAlarm();
    if (unset) storage.setAlarm = () => Promise.reject(new Error(unset));
    try {
      return { failed: await this.alarm().then(() => null, String), next: await storage.getAlarm() };
    } finally {
      delete (storage as { setAlarm?: unknown }).setAlarm;
    }
  }
  /** SQLite's plan of DirectoryDb `stationViews` of `workspaces`, as it reads them. */
  stationViewsPlan(workspaces: string[]): string[] {
    const [sql, args] = stationViewsQuery(workspaces);
    return this.queryPlan(sql, ...args);
  }
  /** SQLite's plan of `query` (EXPLAIN QUERY PLAN), its lines. */
  queryPlan(query: string, ...bindings: SqlStorageValue[]): string[] {
    return this.ctx.storage.sql.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...bindings).toArray().map((r) => r.detail);
  }
  /** A workspace's lock chain as kept from before (a chain that moved while the cloud still took `moved`): its rows put as they were. */
  plantLock(workspace: string, rows: { seq: number; hash: string; entry: string }[]) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM lock_entries WHERE workspace = ?", workspace);
      for (const r of rows) this.ctx.storage.sql.exec("INSERT INTO lock_entries (workspace, seq, hash, entry) VALUES (?, ?, ?, ?)", workspace, r.seq, r.hash, r.entry);
    });
  }
  /** Run the startup migration over a directory with the old lock storage. */
  migrateOldLock() {
    const db = new DirectoryDb(this.ctx, this.env);
    db.run("ALTER TABLE workspaces ADD COLUMN lock_strict INTEGER");
    db.run("CREATE TABLE lock_aside (workspace TEXT, hash TEXT, entry TEXT)");
    db.run("INSERT INTO lock_aside VALUES ('ws', 'hash', '{}')");
    initSchema(db, {
      freePlan: () => this.migrateFreePlan(),
      stationMembers: () => this.migrateStationMembers(),
      stationCapFloor: () => this.migrateStationCapFloor(),
    });
    return db.rows("SELECT name FROM sqlite_master WHERE name = 'lock_aside'");
  }
  /** A member left while the Directory still kept their unused rig enrollment tokens. */
  leaveWithRigTokenFromBefore(workspace: string, sub: string) {
    this.ctx.storage.sql.exec("DELETE FROM members WHERE workspace = ? AND sub = ?", workspace, sub);
  }
  /** The presence alarm's check, as if it ran at `ms` (the sockets held here, while rolled back). */
  sweepAt(ms: number) {
    return this.sweep(ms);
  }
  /** When the Directory's alarm is set to go off (ms), or null. */
  alarmAt() {
    return this.ctx.storage.getAlarm();
  }
  #saying = new Saying();
  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.#saying.through(super.webSocketMessage(ws, message));
  }
  #leaving = new Leaving();
  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    await super.webSocketClose(ws, code);
    const { station } = ws.deserializeAttachment() as { station?: string };
    if (station) this.#leaving.closed(station);
  }
  /** Once a socket of the station held here has closed and its close been handled. */
  left(station: string) {
    return this.#leaving.left(station);
  }
  /**
   * Everything a station said on its socket, here or on its object, is answered (an answer takes its object a call
   * to the Directory, and may be a change the Directory then tells), and every delivery under way has got there or
   * failed.
   */
  override async settled() {
    await this.#saying.answered();
    const holding = this.ctx.storage.sql.exec("SELECT key FROM live WHERE kind = 'station'").toArray();
    await Promise.all(holding.map((row) => (this.env.STATIONS.getByName(row.key as string) as unknown as { answered(): Promise<void> }).answered()));
    return super.settled();
  }
  /** Deliveries to these objects (`kind key`) fail, as if the network between them broke; none given, none do. */
  #failing = new Set<string>();
  failTo(...targets: string[]) {
    this.#failing = new Set(targets);
  }
  #holdingTarget: string | null = null;
  #lateSend = new LateOpening();
  #sentWaiting = new Map<string, ((said: { live: boolean }) => void)[]>();
  #sentResults = new Map<string, { live: boolean }>();
  #committed = new Map<string, number>();
  #commitWaiters = new Map<string, { target: number; resolve: () => void }[]>();
  #noteCommitted(key: string) {
    const n = (this.#committed.get(key) ?? 0) + 1;
    this.#committed.set(key, n);
    const waiters = this.#commitWaiters.get(key);
    if (!waiters) return;
    const left: { target: number; resolve: () => void }[] = [];
    for (const w of waiters) {
      if (n >= w.target) w.resolve();
      else left.push(w);
    }
    if (left.length > 0) this.#commitWaiters.set(key, left);
    else this.#commitWaiters.delete(key);
  }
  commitCount(key: string): number {
    return this.#committed.get(key) ?? 0;
  }
  waitCommitted(key: string, target: number): Promise<void> {
    if ((this.#committed.get(key) ?? 0) >= target) return Promise.resolve();
    return new Promise((resolve) => {
      const list = this.#commitWaiters.get(key) ?? [];
      list.push({ target, resolve });
      this.#commitWaiters.set(key, list);
    });
  }
  override removeStation(sub: string, workspace: string, station: string): Promise<WorkspaceView> {
    const p = super.removeStation(sub, workspace, station);
    if (!this.ctx.storage.sql.exec("SELECT 1 FROM station_members WHERE station = ? AND workspace = ?", station, workspace).toArray().length) {
      this.#noteCommitted(`removeStation:${workspace}:${station}`);
    }
    return p;
  }
  override setRole(sub: string, workspace: string, target: string, role: Role): Promise<WorkspaceView> {
    const p = super.setRole(sub, workspace, target, role);
    const row = this.ctx.storage.sql.exec("SELECT role FROM members WHERE workspace = ? AND sub = ?", workspace, target).toArray()[0];
    if (row?.role === role) {
      this.#noteCommitted(`setRole:${workspace}:${target}:${role}`);
    }
    return p;
  }
  holdSend(target: string) {
    this.#holdingTarget = target;
    this.#lateSend.hold();
  }
  sendHeld() {
    return this.#lateSend.held();
  }
  letSend() {
    this.#holdingTarget = null;
    this.#lateSend.go();
  }
  #lateRevoke = new LateOpening();
  #revokingSub: string | null = null;
  #revokeWasBlocked: boolean | null = null;
  #upsertDuringRevoke = false;
  holdRevokeSessions() {
    this.#lateRevoke = new LateOpening();
    this.#lateRevoke.hold();
    this.#revokingSub = null;
    this.#revokeWasBlocked = null;
    this.#upsertDuringRevoke = false;
  }
  #revokeSessionsCalls = 0;
  revokeSessionsCalls() {
    return this.#revokeSessionsCalls;
  }
  revokeSessionsHeld() {
    return this.#lateRevoke.held();
  }
  letRevokeSessions() {
    this.#lateRevoke.go();
  }
  revokeRaceInfo() {
    return {
      wasBlocked: this.#revokeWasBlocked,
      upsertDuringRevoke: this.#upsertDuringRevoke,
    };
  }
  override async revokeSessions(sub: string, sids: string[] | null): Promise<void> {
    this.#revokeSessionsCalls++;
    const id = this.env.ACCOUNTS.idFromName(sub).toString();
    this.#revokingSub = sub;
    this.#revokeWasBlocked = (accountBlocking.get(id) ?? 0) > 0;
    try {
      await this.#lateRevoke.through(super.revokeSessions(sub, sids));
    } finally {
      if (this.#revokingSub === sub) this.#revokingSub = null;
    }
  }
  override upsertUser(
    identity: Parameters<ProductionDirectory["upsertUser"]>[0],
    proof?: Parameters<ProductionDirectory["upsertUser"]>[1],
    expectedInstanceId?: Parameters<ProductionDirectory["upsertUser"]>[2],
    onlyOrg?: Parameters<ProductionDirectory["upsertUser"]>[3],
  ): { created: boolean; instanceId: string } {
    if (this.#revokingSub === identity.sub) this.#upsertDuringRevoke = true;
    return super.upsertUser(identity, proof, expectedInstanceId, onlyOrg);
  }
  watchSend(target: string) {
    this.#sentResults.delete(target);
  }
  sent(target: string): Promise<{ live: boolean }> {
    const got = this.#sentResults.get(target);
    if (got) {
      this.#sentResults.delete(target);
      return Promise.resolve(got);
    }
    return new Promise<{ live: boolean }>((resolve) => {
      const list = this.#sentWaiting.get(target) ?? [];
      list.push(resolve);
      this.#sentWaiting.set(target, list);
    });
  }
  override send(kind: "account" | "station", key: string, body: Delivery) {
    const target = `${kind} ${key}`;
    if (this.#failing.has(target)) return Promise.reject(new Error("network down (test)"));
    const answer = super.send(kind, key, body).then((said) => {
      const waiters = this.#sentWaiting.get(target);
      if (waiters?.length) {
        this.#sentWaiting.delete(target);
        for (const w of waiters) w(said);
      } else {
        this.#sentResults.set(target, said);
      }
      return said;
    });
    return this.#holdingTarget === target ? this.#lateSend.through(answer) : answer;
  }
  /** How many socket openings the Directory has noted (an account's `seen`, a station's `stationConnected`). */
  openings(): number {
    return this.ctx.storage.kv.get<number>("opened") ?? 0;
  }
  /** A device's row as `devices` keeps it (null: none written). */
  storedDeviceRow(workspace: string, sub: string, device: string): { base: string | null; kind: string | null; label: string | null; first_seen: number; last_seen: number } | null {
    const row = this.ctx.storage.sql.exec("SELECT base, kind, label, first_seen, last_seen FROM devices WHERE workspace = ? AND sub = ? AND device = ?", workspace, sub, device).toArray()[0];
    return (row as { base: string | null; kind: string | null; label: string | null; first_seen: number; last_seen: number } | undefined) ?? null;
  }
  /** How many rows `devices` keeps, in all. */
  storedDevices(): number {
    return this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM devices").one().n as number;
  }
  /** How many devices `recordDevice` holds unwritten. */
  pendingDevices(): number {
    return this.pendingDevicesCount();
  }
  /** The devices `recordDevice` holds written now (`force`), or as the cron's minute would. */
  flushDevicesNow(force = true): void {
    this.flushDevices(force);
  }
  /** When an account or a station was last seen, and a station's version. */
  seenOf(kind: "account" | "station", id: string): { last_seen: number | null; version?: string | null } | null {
    const query = kind === "account" ? "SELECT last_seen FROM users WHERE sub = ?" : "SELECT last_seen, version FROM stations WHERE id = ?";
    return (this.ctx.storage.sql.exec(query, id).toArray()[0] as { last_seen: number | null; version?: string | null } | undefined) ?? null;
  }
  /** What waits to be tried again: how many deliveries, to whom. */
  waiting() {
    return this.ctx.storage.sql.exec("SELECT kind, key, tries FROM outbox ORDER BY id").toArray();
  }
  /** The alarm the retries set, gone off now (the test's clock is far ahead of the machine's, so it never goes off by itself). */
  async retry() {
    this.ctx.storage.sql.exec("UPDATE outbox SET next_at = 0");
    await this.alarm();
    await this.settled();
  }
  /** What the constructor does as a deploy that moves the sockets to their objects starts it. */
  handOffNow() {
    this.handOff();
  }
  /** A code whose time is up. */
  expireInviteCode(code: string) {
    this.ctx.storage.sql.exec("UPDATE invite_codes SET expires_at = ? WHERE code = ?", nowSeconds(), code);
  }

  /** `n` keys asked of this object at once (each awaits its hash between its count and its insert): the outcomes' codes. */
  async provisionKeysAtOnce(sub: string, workspace: string, n: number): Promise<string[]> {
    const made = await Promise.allSettled(Array.from({ length: n }, (_, i) => this.createProvisionKey(sub, workspace, `at once ${i}`)));
    return made.map((m) => (m.status === "fulfilled" ? "made" : (m.reason as Error).message));
  }
  /** Starts `createProvisionKey`, then blocks `sub` before `await digest` resolves. */
  async raceCreateProvisionKeyWithBlock(sub: string, workspace: string): Promise<string> {
    const pending = this.createProvisionKey(sub, workspace, "In-Flight Provision", undefined);
    this.setBlocked(sub, true);
    try {
      await pending;
      return "made";
    } catch (error) {
      return (error as Error).message;
    }
  }
  /** Clears `users.instance_id` to simulate a legacy pre-migration account row. */
  clearUserInstanceId(sub: string): void {
    this.ctx.storage.sql.exec("UPDATE users SET instance_id = NULL WHERE sub = ?", sub);
  }
  /** Updates `users.deleting_lease_at` directly to simulate an expired 60s delete lease in fencing-token tests. */
  setUserDeleteLeaseAt(sub: string, leaseAt: number): void {
    this.ctx.storage.sql.exec("UPDATE users SET deleting_lease_at = ? WHERE sub = ?", leaseAt, sub);
  }
  /** Reads `users.deleting_at`, `deleting_token`, and `deleting_lease_at` directly for delete-lease regression tests. */
  userDeleteState(sub: string): { deleting_at: number | null; deleting_token: string | null; deleting_lease_at: number | null } | null {
    const row = this.ctx.storage.sql
      .exec("SELECT deleting_at, deleting_token, deleting_lease_at FROM users WHERE sub = ?", sub)
      .toArray()[0] as { deleting_at: number | null; deleting_token: string | null; deleting_lease_at: number | null } | undefined;
    return row ?? null;
  }
  /** Reads `deleting_at` directly for delete-lock regression tests. */
  userDeletingAt(sub: string): number | null {
    const row = this.ctx.storage.sql.exec("SELECT deleting_at FROM users WHERE sub = ?", sub).toArray()[0] as { deleting_at: number | null } | undefined;
    return row ? row.deleting_at : null;
  }
  /** Inserts an additional `users` row (e.g. second login provider sharing an email) for multi-sub seat-cap tests. */
  seedUserRow(sub: string, email: string, name: string): void {
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO users (sub, email, name, picture, created_at) VALUES (?, ?, ?, '', ?)",
      sub, email, name, nowSeconds(),
    );
  }
  #verifyProvisionKeyCalls = 0;
  override verifyProvisionKey(keyHash: string) {
    this.#verifyProvisionKeyCalls++;
    return super.verifyProvisionKey(keyHash);
  }
  keyVerifyCounts() {
    return { provision: this.#verifyProvisionKeyCalls };
  }
  resetKeyVerifyCounts() {
    this.#verifyProvisionKeyCalls = 0;
  }
  expireProvisionKey(id: string) {
    this.ctx.storage.sql.exec("UPDATE provision_keys SET expires_at = ? WHERE id = ?", nowSeconds() - 1, id);
  }
  resetProvisionKeysMigration() {
    this.ctx.storage.sql.exec("DELETE FROM migrations WHERE name = 'provision_keys_workspace_level'");
  }
  /** `n` stations more listed in a workspace (none of them a machine), to reach its limit without enrolling each. */
  fillStations(workspace: string, n: number) {
    for (let i = 0; i < n; i++) this.ctx.storage.sql.exec("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES (?, ?, ?, ?, ?)", workspace, String(i).padStart(64, "f"), `filler ${i}`, nowSeconds(), "test");
  }
  /** `n` rigs more listed in a workspace (none of them a machine), to reach its rig limit without enrolling each. */
  fillRigs(workspace: string, n: number, by = "test") {
    for (let i = 0; i < n; i++) this.ctx.storage.sql.exec("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES (?, ?, ?, ?, ?, 1)", workspace, String(i).padStart(64, "e"), `filler-rig ${i}`, nowSeconds(), by);
  }
  /** A member-mail reservation made `secs` ago, against the fixed test clock. */
  ageAddedMail(workspace: string, email: string, secs: number) {
    this.ctx.storage.sql.exec("UPDATE added_mails SET at = ? WHERE workspace = ? AND email = ?", nowSeconds() - secs, workspace, email);
  }
  /** Advance this test Worker's shared clock without waiting for wall time. */
  advanceClock(secs: number) {
    const now = clock.now() + secs * 1000;
    clock.now = () => now;
    return nowSeconds();
  }
  /** A device's request to be confirmed into a workspace's lock, made `secs` ago. */
  ageLockRequest(workspace: string, base: string, secs: number) {
    this.ctx.storage.sql.exec("UPDATE lock_requests SET created_at = ? WHERE workspace = ? AND base = ?", nowSeconds() - secs, workspace, base);
  }
  /** A workspace's lock kept as `entries`, unchecked, as the cloud kept them before it checked them (none read yet). */
  keepLockUnchecked(workspace: string, entries: { seq: number; entry: unknown; hash: string }[]) {
    this.ctx.storage.sql.exec("DELETE FROM lock_entries WHERE workspace = ?", workspace);
    for (const e of entries) this.ctx.storage.sql.exec("INSERT INTO lock_entries (workspace, seq, hash, entry) VALUES (?, ?, ?, ?)", workspace, e.seq, e.hash, JSON.stringify(e.entry));
    this.lockSeen.delete(workspace);
  }
  /** A workspace's view as last told (directory.ts `#told`) kept as `view`, written as it is, and its version. */
  keepTold(workspace: string, view: string, rev: number) {
    this.ctx.storage.sql.exec("INSERT INTO told (workspace, rev, view) VALUES (?, ?, ?) ON CONFLICT (workspace) DO UPDATE SET rev = excluded.rev, view = excluded.view", workspace, rev, view);
  }
  /** A workspace's view as last told and its version; null with none kept. */
  toldOf(workspace: string): { rev: number; view: string } | null {
    const row = this.ctx.storage.sql.exec("SELECT rev, view FROM told WHERE workspace = ?", workspace).toArray()[0];
    return row ? { rev: row.rev as number, view: row.view as string } : null;
  }
  /** An account as members were before invite codes: in a workspace, admitted by nothing on record. */
  forgetAdmission(sub: string) {
    this.ctx.storage.sql.exec("UPDATE users SET admitted = NULL WHERE sub = ?", sub);
  }
  /** An account that created its workspaces before the free plan, admitted as `admitted` then; the plan's change runs again. */
  /** A company's station limit as the console wrote it while every workspace shared one cap; the floor's migration runs again. */
  beforeStationCapFloor(workspace: string, stations: number) {
    this.ctx.storage.sql.exec("UPDATE workspaces SET max_stations = ? WHERE id = ?", stations, workspace);
    this.ctx.storage.sql.exec("DELETE FROM migrations WHERE name = 'station-cap-floor'");
    this.migrateStationCapFloor();
  }
  /** The migrations as a restart runs them (each done once). */
  restartMigrations() {
    this.migrateFreePlan();
    this.migrateStationCapFloor();
  }
  beforeFreePlan(sub: string, admitted: string | null) {
    this.ctx.storage.sql.exec("UPDATE users SET admitted = ? WHERE sub = ?", admitted, sub);
    this.ctx.storage.sql.exec("DELETE FROM migrations WHERE name = 'free-plan'");
    this.migrateFreePlan();
  }
  /**
   * The stations as they were kept before a station could be in several workspaces: one table, a row each (with
   * `marks`, the emoji and icon it gained later; without, as a table older than them), each station in the one
   * workspace it is in now. The split runs again, twice (the second time finds nothing to do). What `stations` holds
   * after it.
   */
  unsplitStations(marks = true): string[] {
    const sql = this.ctx.storage.sql;
    const rows = sql.exec("SELECT m.workspace, m.station AS id, m.name, m.emoji, m.icon, m.enrolled_at, m.enrolled_by, s.last_seen, s.version FROM station_members m JOIN stations s ON s.id = m.station ORDER BY m.enrolled_at, m.rowid").toArray();
    this.ctx.storage.transactionSync(() => {
      sql.exec("DROP TABLE stations");
      sql.exec("DELETE FROM station_members");
      sql.exec(`CREATE TABLE stations (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, name TEXT NOT NULL, enrolled_at INTEGER NOT NULL, enrolled_by TEXT NOT NULL, last_seen INTEGER, version TEXT${marks ? ", emoji TEXT, icon TEXT" : ""})`);
      for (const r of rows) {
        sql.exec(`INSERT INTO stations (id, workspace, name, enrolled_at, enrolled_by, last_seen, version${marks ? ", emoji, icon" : ""}) VALUES (?, ?, ?, ?, ?, ?, ?${marks ? ", ?, ?" : ""})`,
          r.id, r.workspace, r.name, r.enrolled_at, r.enrolled_by, r.last_seen, r.version, ...(marks ? [r.emoji, r.icon] : []));
      }
    });
    this.migrateStationMembers();
    this.migrateStationMembers();
    return sql.exec("PRAGMA table_info(stations)").toArray().map((r) => r.name as string);
  }
  /**
   * `users` made-up accounts over the last four months, about one in three with a workspace of up to five people and
   * up to three stations (none ever connects), some invitations and codes: what the admin's console looks like once
   * many people use still.fail (dev.ts, SEED). Seeded by `seed`, so each run makes the same.
   */
  seedPeople(users: number, seed = 7) {
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)]!;
    const now = nowSeconds();
    const day = 86400;
    const names = ["王一凡", "Alice Chen", "陈晨", "Bob Lee", "李雷", "Mia Zhang", "张伟", "Leo Park", "刘洋", "Nina Wu", "赵敏", "Omar Ali", "周杰", "Ivy Lin", "吴昊", "Sam Ho", "韩梅梅", "Tom Xu", "孙悦", "Zoe Ma"];
    const domains = ["gmail.com", "acme.io", "qq.com", "proton.me", "163.com"];
    const teams = ["产品", "设计", "增长", "研发", "运营", "Infra", "Data", "AI Lab", "客服", "市场"];
    const sql = this.ctx.storage.sql;
    const subs: { sub: string; created: number }[] = [];
    this.ctx.storage.transactionSync(() => {
      for (let i = 0; i < users; i++) {
        const sub = `seed-${i}`;
        const name = names[i % names.length]!;
        // More people lately than at first.
        const created = now - Math.floor(random() * random() * 120 * day);
        const seen = random() < 0.06 ? null : Math.min(now, created + Math.floor(random() * (now - created)));
        const local = /[a-z]/i.test(name) ? name.toLowerCase().replace(" ", ".") : "user";
        sql.exec("INSERT OR IGNORE INTO users (sub, email, name, picture, created_at, last_seen, beta) VALUES (?, ?, ?, '', ?, ?, ?)",
          sub, `${local}${i}@${pick(domains)}`, name, created, seen, random() < 0.04 ? 1 : null);
        subs.push({ sub, created });
      }
      for (let i = 0; i < Math.floor(users / 3); i++) {
        const owner = pick(subs);
        const id = `seedws${String(i).padStart(4, "0")}`;
        const created = owner.created + Math.floor(random() * 3 * day);
        sql.exec("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, ?, ?, ?)", id, `${teams[i % teams.length]}${i >= teams.length ? ` ${Math.floor(i / teams.length)}` : ""}`, owner.sub, created);
        sql.exec("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'owner', ?)", id, owner.sub, created);
        sql.exec("UPDATE users SET admitted = ? WHERE sub = ? AND admitted IS NULL", pick(["code", "code", "granted"]), owner.sub);
        for (let k = Math.floor(random() * 5); k > 0; k--) {
          const member = pick(subs).sub;
          sql.exec("INSERT OR IGNORE INTO members (workspace, sub, role, added_at) VALUES (?, ?, ?, ?)", id, member, random() < 0.2 ? "admin" : "member", created + day);
          sql.exec("UPDATE users SET admitted = 'invitation' WHERE sub = ? AND admitted IS NULL", member);
        }
        for (let k = Math.floor(random() * 4); k > 0; k--) {
          const seen = random() < 0.12 ? null : now - Math.floor(random() * random() * random() * 40 * day);
          const station = `${"0".repeat(56)}${String(i * 4 + k).padStart(8, "0")}`;
          sql.exec("INSERT INTO stations (id, last_seen, version) VALUES (?, ?, ?)", station, seen, pick(["0.1.1212", "0.1.1212", "0.1.1212", "0.1.1190", "0.1.1104"]));
          sql.exec("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES (?, ?, ?, ?, ?)",
            id, station, `${pick(["cedar", "willow", "dev-box", "nas", "mbp"])}${k > 1 ? `-${k}` : ""}`, created, owner.sub);
        }
        if (random() < 0.15) {
          sql.exec("INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES (?, ?, ?, 'member', ?, ?, ?)",
            `seedinv${i}`, id, `seed-hash-${i}`, `friend${i}@gmail.com`, owner.sub, now + 3 * day);
        }
      }
      for (let i = 0; i < Math.floor(users / 20); i++) {
        const created = now - Math.floor(random() * 60 * day);
        sql.exec("INSERT INTO invite_codes (code, note, created_by, created_at, expires_at, revoked_at) VALUES (?, ?, 'seed', ?, ?, ?)",
          `SEED-${String(1000 + i).slice(-4)}-${pick(["ABCD", "EFGH", "JKMN", "PQRS"])}`, pick(["", "", "内测群", "朋友", "展会", "Twitter 抽奖"]), created, created + pick([7, 14, 30]) * day, random() < 0.1 ? created + day : null);
      }
    });
  }
}

/**
 * A socket's opening whose answer from the Directory is late: the Directory has counted it, the object has not heard
 * so yet. `hold` before it opens, `held` once the answer waits here, `go` lets it through.
 */
class LateOpening {
  #gate: Promise<void> | null = null;
  #go: (() => void) | null = null;
  #arrived: (() => void) | null = null;
  #here = new Promise<void>((resolve) => (this.#arrived = resolve));
  hold() {
    this.#gate = new Promise<void>((resolve) => (this.#go = resolve));
  }
  held() {
    return this.#here;
  }
  go() {
    this.#go?.();
    this.#gate = null;
  }
  async through<T>(answer: Promise<T>): Promise<T> {
    const value = await answer;
    if (this.#gate) {
      this.#arrived?.();
      await this.#gate;
    }
    return value;
  }
}

/** Where the sockets open (directory.ts `sockets`), as a deploy of DIRECTORY_SOCKETS sets it, for the whole isolate. */
function socketsAt(where: "objects" | "primary") {
  sockets.where = () => where;
}

export class Station extends ProductionStation {
  #alarmGate: Promise<void> | null = null;
  #letAlarm: (() => void) | null = null;
  #alarmHeld: Promise<void> | null = null;
  #markAlarmHeld: (() => void) | null = null;
  #failAlarm = false;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, isolatedEnv(env));
    const origSetAlarm = ctx.storage.setAlarm.bind(ctx.storage);
    ctx.storage.setAlarm = (async (scheduledTime: number | Date, options?: DurableObjectSetAlarmOptions) => {
      const gate = this.#alarmGate;
      if (gate !== null) {
        this.#alarmGate = null;
        this.#markAlarmHeld?.();
        await gate;
        if (this.#failAlarm) {
          this.#failAlarm = false;
          throw new Error("station setAlarm failed (test)");
        }
      }
      return origSetAlarm(scheduledTime, options);
    }) as DurableObjectStorage["setAlarm"];
  }
  holdNextAlarm() {
    this.#failAlarm = false;
    this.#alarmGate = new Promise<void>((resolve) => (this.#letAlarm = resolve));
    this.#alarmHeld = new Promise<void>((resolve) => (this.#markAlarmHeld = resolve));
  }
  alarmHeld() {
    return this.#alarmHeld ?? Promise.resolve();
  }
  letAlarm(fail = false) {
    this.#failAlarm = fail;
    this.#letAlarm?.();
    this.#letAlarm = null;
  }
  getAlarm() {
    return this.ctx.storage.getAlarm();
  }
  deleteAlarm() {
    return this.ctx.storage.deleteAlarm();
  }
  #losing = new Losing();
  /** The next calls of `isStation` fail. */
  lose(times: number, overloaded?: boolean) {
    this.#losing.lose(times, overloaded);
  }
  askedSince() {
    return this.#losing.askedSince();
  }
  override async isStation(station: string): Promise<boolean> {
    this.#losing.call();
    return super.isStation(station);
  }
  #connectLosing = new Losing();
  /** The next calls of `fetch` (station presence socket opening) fail. */
  loseConnect(times: number, overloaded?: boolean) {
    this.#connectLosing.lose(times, overloaded);
  }
  connectAskedSince() {
    return this.#connectLosing.askedSince();
  }
  override async fetch(request: Request): Promise<Response> {
    this.#connectLosing.call();
    return super.fetch(request);
  }
  /** The presence alarm's check, as if it ran at `ms`. */
  sweepAt(ms: number) {
    return this.sweep(ms);
  }
  #leaving = new Leaving();
  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    await super.webSocketClose(ws, code);
    this.#leaving.closed("socket");
  }
  /** Once its socket has closed and its close been handled. */
  left() {
    return this.#leaving.left("socket");
  }
  #saying = new Saying();
  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.#saying.through(super.webSocketMessage(ws, message));
  }
  /** Once everything its socket said, that got here, is answered (the Directory's `settled` asks). */
  answered() {
    return this.#saying.answered();
  }
  /** What the constructor does as a deploy that rolls the sockets back starts it. */
  handBackNow() {
    this.handBack();
  }
  #late = new LateOpening();
  holdOpening() {
    this.#late.hold();
  }
  #onlineLate = new LateOpening();
  holdOnline() {
    this.#onlineLate.hold();
  }
  letOnline() {
    this.#onlineLate.go();
  }
  override async isOnline(): Promise<boolean> {
    return this.#onlineLate.through(super.isOnline());
  }
  openingHeld() {
    return this.#late.held();
  }
  letOpen() {
    this.#late.go();
  }
  protected override connected(station: string, version: string | null, caps = "") {
    return this.#late.through(super.connected(station, version, caps));
  }
  #lateState = new LateOpening();
  /** Its state read as a socket replaces one still open (`state`), held: `holdState`, `stateHeld`, `letState` as above. */
  holdState() {
    this.#lateState.hold();
  }
  stateHeld() {
    return this.#lateState.held();
  }
  letState() {
    this.#lateState.go();
  }
  protected override state(station: string) {
    return this.#lateState.through(super.state(station));
  }
  #lateRelayToken = new LateOpening();
  #failRelayToken = false;
  #relayTokenHolds: { gate: Promise<void>; go: () => void; arrived: () => void; here: Promise<void>; taken: boolean }[] = [];
  /** Holds signing of the initial `relay_token` frame during socket opening until `letRelayToken`. */
  holdRelayToken() {
    this.#lateRelayToken.hold();
  }
  relayTokenHeld() {
    return this.#lateRelayToken.held();
  }
  letRelayToken(fail = false) {
    this.#failRelayToken = fail;
    this.#lateRelayToken.go();
  }
  /** Holds the next single `relayToken` call without blocking subsequent concurrent openings. */
  holdOneRelayToken(): number {
    let go!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    const here = new Promise<void>((resolve) => (arrived = resolve));
    this.#relayTokenHolds.push({ gate, go, arrived, here, taken: false });
    return this.#relayTokenHolds.length - 1;
  }
  relayTokenOneHeld(index: number) {
    return this.#relayTokenHolds[index]!.here;
  }
  letRelayTokenOne(index: number) {
    this.#relayTokenHolds[index]!.go();
  }
  protected override async relayToken(station: string) {
    const slot = this.#relayTokenHolds.find((h) => !h.taken);
    if (slot) {
      slot.taken = true;
      const token = await super.relayToken(station);
      slot.arrived();
      await slot.gate;
      return token;
    }
    const token = await this.#lateRelayToken.through(super.relayToken(station));
    if (this.#failRelayToken) {
      this.#failRelayToken = false;
      throw new Error("relay token failed (test)");
    }
    return token;
  }
  // How its membership tokens are signed (membership.ts): the next `n` failing, or the next held until let go.
  #signFails = 0;
  #signHeld: Promise<void> | null = null;
  #signGo: (() => void) | null = null;
  #signArrived: (() => void) | null = null;
  #signHere: Promise<void> | null = null;
  protected override signMembership = async (env: Parameters<typeof membershipFrame>[0], aud: string, station: string, ws: string[]) => {
    if (this.#signFails > 0) {
      this.#signFails--;
      throw new Error("signing failed");
    }
    const held = this.#signHeld;
    if (held !== null) {
      this.#signHeld = null;
      this.#signArrived?.();
      await held;
    }
    return membershipFrame(env, aud, station, ws);
  };
  failMembership(n: number) {
    this.#signFails = n;
  }
  holdMembership() {
    this.#signHeld = new Promise<void>((resolve) => (this.#signGo = resolve));
    this.#signHere = new Promise<void>((resolve) => (this.#signArrived = resolve));
  }
  membershipHeld() {
    return this.#signHere;
  }
  letMembership() {
    this.#signGo?.();
  }
  /** Its sockets as a station's from before membership tokens: none given, none asked for. */
  forgetMembership() {
    for (const ws of this.ctx.getWebSockets()) {
      const { member: _m, memberWant: _w, ...rest } = ws.deserializeAttachment() as { member?: unknown; memberWant?: unknown };
      ws.serializeAttachment(rest);
    }
  }
  /** Batch-calls the real `rigRevokePut` in one DO RPC so cap tests do not pay 512 serial Miniflare RPC roundtrips. */
  seedRigRevokes(entries: Parameters<ProductionStation["rigRevokePut"]>[0][]) {
    return entries.map((e) => this.rigRevokePut(e));
  }
}

/** Active `Account` `blockConcurrencyWhile` depth by Durable Object id string (read by `Directory` in race tests). */
const accountBlocking = new Map<string, number>();

export class Account extends ProductionAccount {
  #refreshOutcomes: RefreshOutcome[] = [];
  /** What became of its refreshes so far, as `onRefreshOutcome` was told (refresh-outcome.test.ts). */
  refreshOutcomes() {
    return this.#refreshOutcomes;
  }
  /** Puts `ended` in its store as one moved in from elsewhere might hold it. */
  setEnded(ended: unknown): void {
    const data = this.ctx.storage.kv.get<Record<string, unknown>>("account")!;
    data.ended = ended;
    this.ctx.storage.kv.put("account", data);
  }
  protected override onRefreshOutcome(response: Response, outcome: RefreshOutcome): Response {
    this.#refreshOutcomes.push(outcome);
    return super.onRefreshOutcome(response, outcome);
  }
  storedProof() {
    return Object.hasOwn(this.ctx.storage.kv.get<object>("account")!, "proof");
  }
  /** Strips `instanceId` from stored account state to simulate a legacy pre-migration Account DO. */
  clearAccountInstanceId(): void {
    const data = this.ctx.storage.kv.get<Record<string, unknown>>("account");
    if (!data) return;
    delete data.instanceId;
    this.ctx.storage.kv.put("account", data);
  }
  /** When this account's session alarm is set to go off (ms), or null. */
  alarmAt() {
    return this.ctx.storage.getAlarm();
  }

  constructor(ctx: DurableObjectState, env: Env) {
    const id = ctx.id.toString();
    const block = ctx.blockConcurrencyWhile.bind(ctx);
    Object.defineProperty(ctx, "blockConcurrencyWhile", {
      configurable: true,
      value: <T>(callback: () => Promise<T>): Promise<T> =>
        block(async () => {
          accountBlocking.set(id, (accountBlocking.get(id) ?? 0) + 1);
          try {
            return await callback();
          } finally {
            const left = (accountBlocking.get(id) ?? 1) - 1;
            if (left <= 0) accountBlocking.delete(id);
            else accountBlocking.set(id, left);
          }
        }),
    });
    super(ctx, isolatedEnv(env));
  }
  #losing = new Losing();
  #liveLate = false;
  #liveLateAdvanceMs = 0;
  /** The next calls of `signedIn` and `live` fail: before, or (`late`) after `live` ran (as an answer lost after charging), optionally advancing the test clock before failing. */
  lose(times: number, overloaded?: boolean, late = false, advanceMs = 0) {
    this.#losing.lose(times, overloaded);
    this.#liveLate = late;
    this.#liveLateAdvanceMs = advanceMs;
  }
  askedSince() {
    return this.#losing.askedSince();
  }
  override async live(...args: Parameters<ProductionAccount["live"]>) {
    if (!this.#liveLate) this.#losing.call();
    const answer = await super.live(...args);
    if (this.#liveLate) {
      if (this.#liveLateAdvanceMs > 0) {
        later += this.#liveLateAdvanceMs;
        this.#liveLateAdvanceMs = 0;
      }
      this.#losing.call();
    }
    return answer;
  }
  override signedIn(claims: { sub: string; sid: string }): boolean {
    this.#losing.call();
    return super.signedIn(claims);
  }
  async spendQuota(claims: Parameters<ProductionAccount["live"]>[0], times: number) {
    let ok = 0;
    for (let i = 0; i < times; i++) {
      if ((await super.live(claims, false, false)) === true) ok++;
    }
    return ok;
  }
  #personLockLosing = new Losing();
  losePersonLock(times: number, overloaded = false) {
    this.#personLockLosing.lose(times, overloaded);
  }
  personLockAskedSince() {
    return this.#personLockLosing.askedSince();
  }
  override personalLockState(root?: string, genesis?: string, after?: number) {
    this.#personLockLosing.call();
    return super.personalLockState(root, genesis, after);
  }
  #eventsLosing = new Losing();
  /** The next calls of `fetch` (device events socket opening) fail. */
  loseEvents(times: number, overloaded?: boolean) {
    this.#eventsLosing.lose(times, overloaded);
  }
  eventsAskedSince() {
    return this.#eventsLosing.askedSince();
  }
  #authLosing = new Losing();
  #authLate = false;
  /** The next calls of `refresh` and `logout` fail: before they do anything, or (`late`) once they did it, as an answer lost. */
  loseAuth(times: number, overloaded?: boolean, late = false) {
    this.#authLosing.lose(times, overloaded);
    this.#authLate = late;
  }
  authAskedSince() {
    return this.#authLosing.askedSince();
  }
  override async refresh(token: string, requestId: string): Promise<Response> {
    if (!this.#authLate) this.#authLosing.call();
    const answer = await super.refresh(token, requestId);
    if (this.#authLate) this.#authLosing.call();
    return answer;
  }
  override async logout(token: string, all: boolean): Promise<Response> {
    if (!this.#authLate) this.#authLosing.call();
    const answer = await super.logout(token, all);
    if (this.#authLate) this.#authLosing.call();
    return answer;
  }
  /** What the constructor does as a deploy that rolls the sockets back starts it. */
  handBackNow() {
    this.handBack();
  }
  #late = new LateOpening();
  holdOpening() {
    this.#late.hold();
  }
  openingHeld() {
    return this.#late.held();
  }
  letOpen() {
    this.#late.go();
  }
  #openedLosing = new Losing();
  /** The next calls of `opened` (`Directory.seen` during `/v1/events`, after `charge`) fail. */
  loseOpened(times: number, overloaded?: boolean) {
    this.#openedLosing.lose(times, overloaded);
  }
  openedAskedSince() {
    return this.#openedLosing.askedSince();
  }
  protected override opened(sub: string) {
    this.#openedLosing.call();
    return this.#late.through(super.opened(sub));
  }
  /** Events sockets asked for so far, and those waiting for a count of them (`asked`). */
  #asked = 0;
  #askedWaiting: { n: number; resolve: () => void }[] = [];
  /** Once `n` events sockets have been asked of this object (each reaches the Directory's noting, or its answer, as it is asked). */
  asked(n: number): Promise<void> {
    return this.#asked >= n ? Promise.resolve() : new Promise<void>((resolve) => this.#askedWaiting.push({ n, resolve }));
  }
  override fetch(request: Request) {
    if (new URL(request.url).pathname === "/events") {
      this.#eventsLosing.call();
      this.#asked++;
      for (const w of this.#askedWaiting.filter((w) => w.n <= this.#asked)) w.resolve();
      this.#askedWaiting = this.#askedWaiting.filter((w) => w.n > this.#asked);
    }
    return super.fetch(request);
  }
  expire(id: string, kind: "idle" | "absolute") {
    const account = this.ctx.storage.kv.get<any>("account");
    const session = account.sessions.find((s: any) => s.id === id);
    if (kind === "idle") session.idle = nowSeconds();
    else session.expires = nowSeconds();
    this.ctx.storage.kv.put("account", account);
  }
  /** The session alarm, run by the test after it expires a session. */
  sweepSessions() {
    return this.alarm();
  }
  /** Moves the session's last rotation `seconds` into the past (past its retry window, say). */
  age(id: string, seconds: number) {
    const account = this.ctx.storage.kv.get<any>("account");
    const session = account.sessions.find((s: any) => s.id === id);
    if (session.retry) session.retry.until -= seconds;
    if (session.rotated !== undefined) session.rotated -= seconds;
    this.ctx.storage.kv.put("account", account);
  }
  /** As if the session was signed in `seconds` earlier than it was. */
  signedInEarlier(id: string, seconds: number) {
    const account = this.ctx.storage.kv.get<any>("account");
    const session = account.sessions.find((s: any) => s.id === id);
    session.created -= seconds;
    session.expires -= seconds;
    this.ctx.storage.kv.put("account", account);
  }
  statistics() {
    return {
      quota: this.quotaOf("quota"),
      credentialQuota: this.quotaOf("quota-credential"),
      /** What of the minutes' counts is stored (nothing: `charge` counts in memory). */
      stored: { quota: this.ctx.storage.kv.get("quota"), lock: this.ctx.storage.kv.get("quota-lock"), credential: this.ctx.storage.kv.get("quota-credential") },
      account: this.ctx.storage.kv.get<any>("account")?.sessions.map((s: any) => ({
        id: s.id,
        generation: s.generation,
        expires: s.expires,
        idle: s.idle,
      })),
    };
  }
}

/** The releases bucket's calls the next of which fail, by method (as R2's do for a moment), and those asked since set. */
let bucketFails: Record<string, number> | null = null;
let bucketCalls: string[] = [];
function withFailingBucket(env: Env): Env {
  const bucket = env.RELEASES;
  const fails = bucketFails;
  if (!bucket || !fails) return env;
  const call = <A extends unknown[], T>(name: string, run: (...args: A) => Promise<T>) => async (...args: A): Promise<T> => {
    bucketCalls.push(`${name} ${typeof args[0] === "string" ? args[0] : ""}`.trim());
    if ((fails[name] ?? 0) > 0) {
      fails[name]!--;
      throw new Error(`${name}: We encountered an internal connectivity issue. Please try again. (10001)`);
    }
    return run(...args);
  };
  const RELEASES = {
    head: call("head", (key: string) => bucket.head(key)),
    get: call("get", (key: string, options?: R2GetOptions) => bucket.get(key, options)),
    put: call("put", (key: string, value: ArrayBuffer | Uint8Array | ReadableStream, options?: R2PutOptions) => bucket.put(key, value, options)),
    list: call("list", (options?: R2ListOptions) => bucket.list(options)),
  } as unknown as R2Bucket;
  return { ...env, RELEASES };
}

function withDynamicFailingBucket(env: Env): Env {
  const bucket = env.RELEASES;
  if (!bucket) return env;
  const call = <A extends unknown[], T>(name: string, run: (...args: A) => Promise<T>) => async (...args: A): Promise<T> => {
    const fails = bucketFails;
    if (fails) {
      bucketCalls.push(`${name} ${typeof args[0] === "string" ? args[0] : ""}`.trim());
      if ((fails[name] ?? 0) > 0) {
        fails[name]!--;
        throw new Error(`${name}: We encountered an internal connectivity issue. Please try again. (10001)`);
      }
    }
    return run(...args);
  };
  const RELEASES = {
    head: call("head", (key: string) => bucket.head(key)),
    get: call("get", (key: string, options?: R2GetOptions) => bucket.get(key, options)),
    put: call("put", (key: string, value: ArrayBuffer | Uint8Array | ReadableStream, options?: R2PutOptions) => bucket.put(key, value, options)),
    list: call("list", (options?: R2ListOptions) => bucket.list(options)),
  } as unknown as R2Bucket;
  return { ...env, RELEASES };
}

const statusLosing = new Losing();
let changelogStats = { calls: 0, notModified: 0, full: 0 };
/** ServiceStatus `changelogFixes` asked, since `/__test/fixes-asked` last said. */
let fixesAsked = 0;

/**
 * What the Worker left running after its answers (`waitUntil`: what this place keeps of the changelog, spans), for a
 * test to wait on (`/__test/cold-changelog`), never a while: Miniflare answers before it is done.
 */
const after = new Set<Promise<unknown>>();
function waitedOn(ctx: ExecutionContext): ExecutionContext {
  return new Proxy(ctx, {
    get(target, key) {
      if (key !== "waitUntil") return Reflect.get(target, key, target);
      return (promise: Promise<unknown>) => {
        const tracked = promise.finally(() => after.delete(tracked));
        after.add(tracked);
        target.waitUntil(tracked);
      };
    },
  });
}
async function waited(): Promise<void> {
  while (after.size) await Promise.allSettled([...after]);
}

export class ServiceStatus extends ProductionServiceStatus {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, withDynamicFailingBucket(isolatedEnv(env)));
  }
  override invalidateChangelog(): void {
    statusLosing.call();
    return super.invalidateChangelog();
  }
  override async changelogResponse(
    channel: Parameters<ProductionServiceStatus["changelogResponse"]>[0],
    upstream: string | null,
    ttlSeconds: number,
    ifNoneMatch?: string | null,
  ) {
    statusLosing.call();
    const result = await super.changelogResponse(channel, upstream, ttlSeconds, ifNoneMatch);
    changelogStats.calls++;
    if (result.ok && "notModified" in result && result.notModified) changelogStats.notModified++;
    else if (result.ok) changelogStats.full++;
    return result;
  }
  override warmChangelog(channel: Parameters<ProductionServiceStatus["warmChangelog"]>[0], upstream: string | null, ttlSeconds: number) {
    statusLosing.call();
    return super.warmChangelog(channel, upstream, ttlSeconds);
  }
  override changelogFixes(ttlSeconds: number) {
    fixesAsked++;
    statusLosing.call();
    return super.changelogFixes(ttlSeconds);
  }
  override releasedVersions(channel: Parameters<ProductionServiceStatus["releasedVersions"]>[0], upstream: string | null, ttlSeconds: number) {
    statusLosing.call();
    return super.releasedVersions(channel, upstream, ttlSeconds);
  }
  settled(): Promise<void> {
    return this.settleChangelog();
  }
}

const cachedDefaultUrls = new Set<string>();
const defaultCache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
if (defaultCache) {
  const origPut = defaultCache.put.bind(defaultCache);
  defaultCache.put = (request: RequestInfo | URL, response: Response) => {
    cachedDefaultUrls.add(typeof request === "string" ? request : request instanceof URL ? request.href : request.url);
    return origPut(request, response);
  };
}

const openWorker = createCloudWorker();
const ssoWorker = createCloudWorker();
export default {
  async fetch(request: Request, env: Env & { TEST_OPEN_CORE?: string; TEST_SSO_ENABLED?: string }, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/__test/reset") {
      const body = (await readJson(request)) as { gen?: string; env?: Record<string, unknown>; clear?: string[] };
      await waited();
      testGen = body.gen ?? "";
      envOverrides = body.env ?? null;
      envDeletions = body.clear ? new Set(body.clear) : null;
      later = 0;
      if (TEST_NOW_MS !== null) clock.now = () => TEST_NOW_MS + later;
      offline = false;
      movingOverride = null;
      loseRefreshResponse = false;
      capturedLogs.length = 0;
      googleCut = false;
      googleFetchesCut = 0;
      deviceRequests.length = 0;
      bucketFails = null;
      bucketCalls = [];
      statusLosing.lose(0);
      accountBlocking.clear();
      changelogStats = { calls: 0, notModified: 0, full: 0 };
      fixesAsked = 0;
      socketsAt("objects");
      forgetEdgeChangelog();
      resetAfkCacheForTests();
      if (defaultCache && cachedDefaultUrls.size > 0) {
        const urls = [...cachedDefaultUrls];
        cachedDefaultUrls.clear();
        await Promise.all(urls.map((u) => defaultCache.delete(u)));
      }
      return reply({ ok: true });
    }
    env = withFailingBucket(withTestMail(isolatedEnv(env)));
    const worker = env.TEST_OPEN_CORE ? openWorker : env.TEST_SSO_ENABLED === "1" ? ssoWorker : productionWorker;
    ctx = waitedOn(ctx);
    if (path === "/__test/block-account" && request.method === "POST") {
      const body = (await readJson(request)) as { sub: string; blocked: boolean };
      const dir = env.DIRECTORY.getByName("primary");
      const answer = await env.ACCOUNTS.getByName(body.sub).administer(body.blocked);
      if (answer.ok) {
        const data = await answer.json().catch(() => ({ blocked: body.blocked }));
        await dir.setBlocked(body.sub, body.blocked);
        return reply(data, answer.status);
      }
      if (answer.status === 404 && (await dir.identityProfile(body.sub))) {
        await answer.body?.cancel().catch(() => {});
        await dir.setBlocked(body.sub, body.blocked);
        return reply({ blocked: body.blocked });
      }
      const errBody = await answer.text().catch(() => "");
      return new Response(errBody, { status: answer.status, headers: { "content-type": answer.headers.get("content-type") ?? "application/json" } });
    }
    if (path === "/__test/bucket") {
      // The next calls of the releases bucket fail, as many of each method as said; answers those asked since last set.
      const calls = bucketCalls;
      bucketFails = (await readJson(request)) as Record<string, number>;
      bucketCalls = [];
      return reply({ calls });
    }
    if (path === "/__test/lose-status") {
      const { times, overloaded } = (await readJson(request)) as { times?: number; overloaded?: boolean };
      statusLosing.lose(Number(times ?? 0), Boolean(overloaded));
      return reply({ armed: Number(times ?? 0) });
    }
    if (path === "/__test/cold-changelog") {
      // A request answered by an isolate that has not kept the changelog (what this place keeps stays, once put).
      await waited();
      forgetEdgeChangelog();
      return reply({ ok: true });
    }
    if (path === "/__test/serve-changelog") {
      // serveChangelog called as the API's route calls it, its `waitUntil` held here and what this place keeps held
      // until it has answered: { status, etag, notes (its span's, not taken off as index.ts does), waits, puts while
      // answering, then the puts once let go with their cache-control }.
      const { headers, cold } = (await readJson(request)) as { headers?: Record<string, string>; cold?: boolean };
      if (cold) forgetEdgeChangelog();
      const cache = (globalThis as unknown as { caches: { default: Cache } }).caches.default;
      const put = cache.put;
      const puts: { url: string; cacheControl: string | null }[] = [];
      let letGo!: () => void;
      const gate = new Promise<void>((resolve) => (letGo = resolve));
      cache.put = async (key: RequestInfo | URL, value: Response) => {
        puts.push({ url: String(key instanceof Request ? key.url : key), cacheControl: value.headers.get("cache-control") });
        await gate;
        return put.call(cache, key, value);
      };
      try {
        const waits: Promise<unknown>[] = [];
        const answer = await serveChangelog(new Request(`${new URL(request.url).origin}/v1/changelog`, { headers }), env, { waitUntil: (promise) => void waits.push(promise) });
        const answered = { status: answer.status, etag: answer.headers.get("etag"), cacheControl: answer.headers.get("cache-control"), notes: null, waits: waits.length, putsWhileAnswering: puts.length };
        await answer.body?.cancel();
        letGo();
        await Promise.all(waits);
        return reply({ ...answered, puts });
      } finally {
        letGo();
        cache.put = put;
      }
    }
    if (path === "/__test/waited") {
      await waited();
      return reply({ ok: true });
    }
    if (path === "/__test/fixes-asked") {
      const asked = fixesAsked;
      fixesAsked = 0;
      return reply({ asked });
    }
    if (path === "/__test/changelog-stats") {
      const stats = changelogStats;
      changelogStats = { calls: 0, notModified: 0, full: 0 };
      return reply(stats);
    }
    if (path === "/__test/status-settled") {
      await (env.SERVICE_STATUS.getByName("primary") as unknown as { settled(): Promise<void> }).settled();
      return reply({ ok: true });
    }
    if (path === "/__test/devices") return reply(deviceRequests);
    if (path === "/__test/push-missed-schedule") {
      const { station, dueGen } = (await readJson(request)) as { station: string; dueGen: number };
      const outcome = await pushStationMissedSchedule(env, station, dueGen, () => true);
      return reply({ outcome });
    }
    if (path === "/__test/sockets") {
      const { where } = (await readJson(request)) as { where: "objects" | "primary" };
      socketsAt(where);
      return reply({ where });
    }
    if (path === "/__test/later") {
      // This Worker's clock (and its objects'), put forward by `seconds`; the relay's Worker keeps its own.
      later += Number((await readJson(request)).seconds) * 1000;
      return reply({ now: nowSeconds() });
    }
    if (path === "/__test/cut-google") {
      // Google Cloud's Telemetry API not reached (the fetch itself throws, which an outbound service cannot do), or again; answers the fetches cut so far.
      googleCut = Boolean((await readJson(request)).cut);
      return reply({ fetches: googleFetchesCut });
    }
    if (path === "/__test/offline") {
      offline = !offline;
      return reply({ offline });
    }
    if (path === "/__test/moving") {
      const { moving } = (await readJson(request)) as { moving: boolean };
      movingOverride = Boolean(moving);
      return reply({ moving: movingOverride });
    }
    if (path === "/__test/logs") {
      return reply({ logs: capturedLogs.splice(0) });
    }
    if (movingOverride !== null) {
      env = { ...env, MOVING: movingOverride ? "1" : undefined };
    }
    if (path === "/__test/lose-refresh-response") {
      loseRefreshResponse = true;
      return reply({ armed: true });
    }
    if (path === "/v1/auth/refresh" && loseRefreshResponse) {
      loseRefreshResponse = false;
      const response = await worker.fetch(request, env, ctx);
      return response.ok ? reply({ error: "lost_response" }, 503) : response;
    }
    if (offline && path.startsWith("/v1/auth/")) return reply({ error: "unavailable" }, 503);
    if (path === "/__test/access") {
      const body = await readJson(request);
      return reply({
        token: await signToken(
          env,
          "access",
          {
            sub: body.sub,
            sid: body.sid,
            email: "test@example.test",
          },
          nowSeconds() + Number(body.seconds),
        ),
      });
    }
    if (path === "/v1/auth/device" && request.method === "POST") {
      const response = await worker.fetch(request, env, ctx);
      if (response.ok) {
        deviceRequests.push(((await response.clone().json()) as { verification_uri: string }).verification_uri);
        if (deviceRequests.length > 8) deviceRequests.shift();
      }
      return response;
    }
    return worker.fetch(request, env, ctx);
  },
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    return productionWorker.scheduled(controller, withFailingBucket(withTestMail(isolatedEnv(env))), waitedOn(ctx));
  },
};
let offline = false;
let movingOverride: boolean | null = null;
let loseRefreshResponse = false;

const capturedLogs: { level: "log" | "warn"; text: string }[] = [];
const origLog = console.log;
const origWarn = console.warn;
console.log = (...args: unknown[]) => {
  if (capturedLogs.length < 500) capturedLogs.push({ level: "log", text: args.map(String).join(" ") });
  origLog(...args);
};
console.warn = (...args: unknown[]) => {
  if (capturedLogs.length < 500) capturedLogs.push({ level: "warn", text: args.map(String).join(" ") });
  origWarn(...args);
};

let googleCut = false;
let googleFetchesCut = 0;
const networkFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  if (googleCut && String(input instanceof Request ? input.url : input).startsWith("https://telemetry.googleapis.com/")) {
    googleFetchesCut++;
    return Promise.reject(new Error("Network connection lost."));
  }
  return networkFetch(input as RequestInfo, init);
}) as typeof fetch;

const deviceRequests: string[] = [];
