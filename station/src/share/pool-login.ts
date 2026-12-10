// Signing a pool station's subscriptions in from its machine's console, with no credential leaving the machine: the
// machine's agent drives the station's own sign-ins (accounts/index.ts `newLogin`, `startLogin`, `dropLogin`;
// accounts/login.ts `submitCode`) on the local status socket (api/status.ts `/v1/pool/logins*`, or a `login` in
// `PUT /v1/pool/config`), and reads back only what a person needs to finish one in their browser (`PoolLoginSnapshot`):
// the public link, the device code, the state, why it failed. Tokens, cookies, a PKCE verifier and the command's output
// stay in the station: a pasted authorization code comes in, is typed into the command and is never kept or said.
//
// - Only a pool station (`role` "pool") signs in this way, and only a subscription it may lend (`POOL_LOGIN_RUNTIMES`):
//   never a copy of another station's (`share.borrowed`), a key, a machine's own login or another runtime.
// - One at a time: another id while one is under way is refused (`pool_login_busy`), one past its deadline ended first.
//   The same id again is the same sign-in (its snapshot, nothing started again); a code is applied once by its
//   sequence (`code_seq`), one at or below `code_seq_applied` never typed in again.
// - What ended is said for POOL_LOGIN_KEPT_MS, then forgotten as it is next read (no timer); a sign-in of a new account
//   ended without making one has its home removed (accounts' own), one cancelled at once (`dropLogin`).
// - The station leaving the pool's role ends the sign-in under way (`configured`).
// Pion: host_sessions `pool_logins.pion`, the same rules and words.

import type { LoginJob, LoginState } from "../accounts/login.ts";
import type { Viewer } from "../mesh/credential.ts";

type Json = any;

export const POOL_LOGIN_RUNTIMES = ["claude", "codex", "agy", "copilot"] as const;
export type PoolLoginRuntime = (typeof POOL_LOGIN_RUNTIMES)[number];
export const isPoolLoginRuntime = (v: unknown): v is PoolLoginRuntime => typeof v === "string" && (POOL_LOGIN_RUNTIMES as readonly string[]).includes(v);

/// What the status socket says of a pool sign-in (DESIGN-CONTRACT §3.1), nothing else.
export type PoolLoginSnapshot = {
  id: string;
  runtime: PoolLoginRuntime;
  /// null while a new account's profile is not made yet; the profile signed in again from the start.
  profile_id: string | null;
  state: LoginState;
  url: string | null;
  user_code: string | null;
  error: string | null;
  started_at: number;
  expires_at: number;
  code_seq_applied: number;
};

/// How long an ended sign-in is still said.
export const POOL_LOGIN_KEPT_MS = 10 * 60_000;
export const POOL_LOGIN_CODE_MOST = 2048;
const ID = /^[0-9A-Za-z_.:-]{1,128}$/;
const PROFILE_ID = /^[0-9A-Za-z_.:@+-]{1,256}$/;
const URL_MOST = 4096;
const USER_CODE_MOST = 64;
const ERROR_MOST = 500;
/// A run this long of a token's characters is no word a person reads: said as REDACTED.
const TOKEN_RUN = 40;
const REDACTED = "[redacted]";

export const POOL_NOT_POOL = "machine is not a pool host";
export const POOL_LOGIN_BUSY = "pool_login_busy";

/// A request refused: its status and what is said (`login`: the sign-in it is about, where there is one).
export class PoolLoginRefused extends Error {
  readonly status: number;
  readonly login: PoolLoginSnapshot | null;
  constructor(status: number, message: string, login: PoolLoginSnapshot | null = null) {
    super(message);
    this.status = status;
    this.login = login;
  }
  body(): Json {
    return this.login === null ? { error: this.message } : { error: this.message, login: this.login };
  }
}

const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const terminal = (s: LoginState) => s === "done" || s === "failed" || s === "cancelled";
const waitingForCode = (s: LoginState | undefined) => s === "needs_code" || s === "needs_project";

/// A link said only where it is one a browser opens over HTTP(S), printable ASCII alone, at most URL_MOST long.
export function saidUrl(u: unknown): string | null {
  if (typeof u !== "string" || u.length > URL_MOST) return null;
  const lower = u.slice(0, 8).toLowerCase();
  const rest = lower.startsWith("https://") ? 8 : lower.startsWith("http://") ? 7 : 0;
  if (rest === 0 || u.length === rest || u[rest] === "/") return null;
  for (let i = 0; i < u.length; i++) {
    const c = u.charCodeAt(i);
    if (c <= 0x20 || c >= 0x7f) return null;
  }
  return u;
}

/// A device code said only where it is a short printable one.
export function saidUserCode(c: unknown): string | null {
  if (typeof c !== "string" || c.length < 1 || c.length > USER_CODE_MOST) return null;
  for (let i = 0; i < c.length; i++) {
    const x = c.charCodeAt(i);
    if (x <= 0x20 || x >= 0x7f) return null;
  }
  return c;
}

const tokenChar = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45 || c === 46 || c === 126 || c === 43 || c === 47 || c === 61 || c === 37;

/// Why a sign-in failed, as said: control characters made spaces, every run of TOKEN_RUN or more of a token's
/// characters said as REDACTED (whatever a command printed of one never goes out), at most ERROR_MOST long.
export function saidError(e: unknown): string | null {
  if (typeof e !== "string" || e === "") return null;
  let out = "";
  let run = "";
  const flush = () => {
    out += run.length >= TOKEN_RUN ? REDACTED : run;
    run = "";
  };
  for (let i = 0; i < e.length; i++) {
    const c = e.charCodeAt(i);
    if (tokenChar(c)) {
      run += e[i];
      continue;
    }
    flush();
    out += c < 0x20 || c === 0x7f ? " " : e[i];
  }
  flush();
  return out.slice(0, ERROR_MOST);
}

const seqOf = (v: unknown, what: string): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new PoolLoginRefused(400, `${what} must be a non-negative integer`);
  return v;
};
const codeOf = (v: unknown): string => {
  if (typeof v !== "string" || v.length < 1 || v.length > POOL_LOGIN_CODE_MOST) throw new PoolLoginRefused(400, `code must be a string of 1 to ${POOL_LOGIN_CODE_MOST} characters`);
  return v;
};
const only = (o: Record<string, unknown>, keys: string[], what: string) => {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new PoolLoginRefused(400, `${what}: unknown field ${k}`);
};

/// A sign-in asked for: a new account of `runtime` (`enterprise`: a company's Google account, the Antigravity CLI's
/// alone), or profile `profile_id` signed in again; with a code to apply at once, by its sequence or not.
export type PoolLoginStart = { id: string; runtime?: PoolLoginRuntime; profile_id?: string; enterprise?: boolean; code?: string; code_seq?: number };
/// A `login` of `PUT /v1/pool/config`: what the console wants of its sign-in, put again as it stands.
export type PoolLoginDirective = PoolLoginStart & { action: "run" | "cancel" };

function startOf(o: Record<string, unknown>, what: string, needSeq: boolean): PoolLoginStart {
  if (typeof o.id !== "string" || !ID.test(o.id)) throw new PoolLoginRefused(400, `${what}: id must be an id of at most 128 characters`);
  const out: PoolLoginStart = { id: o.id };
  const hasRuntime = o.runtime !== undefined && o.runtime !== null;
  const hasProfile = o.profile_id !== undefined && o.profile_id !== null;
  if (hasRuntime === hasProfile) throw new PoolLoginRefused(400, `${what}: give runtime (a new account) or profile_id (one signed in again)`);
  if (hasRuntime) {
    if (!isPoolLoginRuntime(o.runtime)) throw new PoolLoginRefused(400, `${what}: runtime must be one of ${POOL_LOGIN_RUNTIMES.join(", ")}`);
    out.runtime = o.runtime;
  } else {
    if (typeof o.profile_id !== "string" || !PROFILE_ID.test(o.profile_id)) throw new PoolLoginRefused(400, `${what}: profile_id must be a profile id`);
    out.profile_id = o.profile_id;
  }
  if (o.enterprise !== undefined && o.enterprise !== null) {
    if (typeof o.enterprise !== "boolean") throw new PoolLoginRefused(400, `${what}: enterprise must be a boolean`);
    if (o.enterprise && out.runtime !== "agy") throw new PoolLoginRefused(400, `${what}: enterprise is only for a new agy account`);
    if (o.enterprise) out.enterprise = true;
  }
  if (o.code_seq !== undefined && o.code_seq !== null) out.code_seq = seqOf(o.code_seq, `${what}: code_seq`);
  if (o.code !== undefined && o.code !== null) {
    out.code = codeOf(o.code);
    if (needSeq && out.code_seq === undefined) throw new PoolLoginRefused(400, `${what}: a code goes with its code_seq`);
  } else if (out.code_seq !== undefined) throw new PoolLoginRefused(400, `${what}: code_seq goes with a code`);
  return out;
}

/// `POST /v1/pool/logins`'s body, or why not.
export function parsePoolLoginStart(body: unknown): PoolLoginStart {
  if (!isObject(body)) throw new PoolLoginRefused(400, "a pool login is a JSON object");
  only(body, ["id", "runtime", "profile_id", "enterprise", "code", "code_seq"], "pool login");
  return startOf(body, "pool login", false);
}

/// `POST /v1/pool/logins/:id/code`'s body, or why not.
export function parsePoolLoginCode(body: unknown): { code: string; seq?: number } {
  if (!isObject(body)) throw new PoolLoginRefused(400, "a pool login's code is a JSON object");
  only(body, ["code", "seq"], "pool login code");
  const code = codeOf(body.code);
  return body.seq === undefined || body.seq === null ? { code } : { code, seq: seqOf(body.seq, "seq") };
}

/// A config's `login`, or why not (share/pool.ts `parsePoolConfig` words it as a PoolConfigError).
export function parsePoolLoginDirective(v: unknown): PoolLoginDirective {
  if (!isObject(v)) throw new PoolLoginRefused(400, "login must be an object");
  only(v, ["id", "action", "runtime", "profile_id", "enterprise", "code", "code_seq"], "login");
  if (v.action === "cancel") {
    if (typeof v.id !== "string" || !ID.test(v.id)) throw new PoolLoginRefused(400, "login: id must be an id of at most 128 characters");
    return { id: v.id, action: "cancel" };
  }
  if (v.action !== "run") throw new PoolLoginRefused(400, "login: action must be run or cancel");
  return { ...startOf(v, "login", true), action: "run" };
}

/// What the pool's sign-ins are made of: whether this station is a pool now, its clock, its profiles as config.json
/// has them, and the accounts' sign-ins (accounts/index.ts, by the id each runs under: a new account's `login-…`, a
/// profile's own id).
export type PoolLoginDeps = {
  isPool(): boolean;
  now(): number;
  profile(id: string): Json | undefined;
  newLogin(input: Record<string, unknown>): Promise<{ id: string; job: LoginJob }>;
  startLogin(profile: string): Promise<LoginJob>;
  dropLogin(key: string): Promise<void>;
  cancel(key: string): void;
  job(key: string): LoginJob | null;
  pending(key: string): { created: string | null; error: string | null } | null;
  submitCode(key: string, code: string): Promise<LoginJob>;
};

/// The one sign-in kept: the console's id for it, the accounts' (`key`), a new account's or not (`fresh`), the codes
/// applied, why the last one was not taken (`codeError`), and what was said once it ended (`ended`, from `endedAt`).
type Entry = {
  id: string;
  runtime: PoolLoginRuntime;
  key: string;
  profile: string | null;
  fresh: boolean;
  startedAt: number;
  expiresAt: number;
  applied: number;
  codeError: string | null;
  ended: PoolLoginSnapshot | null;
  endedAt: number | null;
};

/// What the accounts refused of a sign-in, said as a refusal of the pool's (its status where it has one).
async function started<T>(asked: Promise<T>): Promise<T> {
  try {
    return await asked;
  } catch (e) {
    const status = typeof (e as { status?: unknown }).status === "number" ? (e as { status: number }).status : 500;
    throw new PoolLoginRefused(status, saidError((e as Error).message) ?? "the sign-in did not start");
  }
}

/// The account a pool sign-in is made under (accounts/index.ts `save`'s `by`): the machine's agent, on its socket.
export const POOL_LOGIN_VIEWER: Viewer = { sub: "monoid-machine", email: "monoid-machine@localhost", name: "Monoid Machine", role: "owner", workspace: "", device: "status.sock" };

export class PoolLogins {
  #entry: Entry | null = null;
  #turn: Promise<unknown> = Promise.resolve();
  private readonly deps: PoolLoginDeps;
  constructor(deps: PoolLoginDeps) {
    this.deps = deps;
  }

  /// One request at a time: two ids asked at once never both start.
  #serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.#turn.then(f, f);
    this.#turn = run.catch(() => {});
    return run;
  }

  /// The sign-in said now, null for none (`GET /v1/pool/state`'s `login`): one ended longer than POOL_LOGIN_KEPT_MS
  /// ago forgotten.
  said(): PoolLoginSnapshot | null {
    const e = this.#entry;
    if (e === null) return null;
    const s = this.#snapshot(e);
    if (e.endedAt !== null && this.deps.now() - e.endedAt > POOL_LOGIN_KEPT_MS) {
      this.#entry = null;
      return null;
    }
    return s;
  }

  /// `GET /v1/pool/logins/:id`.
  get(id: string): PoolLoginSnapshot {
    this.#pool();
    const s = this.said();
    if (s === null || s.id !== id) throw new PoolLoginRefused(404, `no pool login ${id}`);
    return s;
  }

  /// `POST /v1/pool/logins`.
  start(asked: PoolLoginStart): Promise<PoolLoginSnapshot> {
    return this.#serial(async () => {
      this.#pool();
      await this.#begin(asked);
      if (asked.code !== undefined) await this.#code(asked.id, asked.code, asked.code_seq, true);
      return this.get(asked.id);
    });
  }

  /// `POST /v1/pool/logins/:id/code`.
  code(id: string, code: string, seq?: number): Promise<PoolLoginSnapshot> {
    return this.#serial(async () => {
      this.#pool();
      this.get(id);
      await this.#code(id, code, seq, true);
      return this.get(id);
    });
  }

  /// `DELETE /v1/pool/logins/:id`: ended and its home removed; one not known, or ended already, is answered the same.
  cancel(id: string): Promise<PoolLoginSnapshot | null> {
    return this.#serial(async () => {
      this.#pool();
      return this.#cancel(id);
    });
  }

  /// A config put (`PUT /v1/pool/config`, once taken): the station out of the pool's role ends what is under way; then
  /// its `login`, which is never refused as a request is: what it cannot do is said as that sign-in failed, a busy
  /// station by the one under way.
  configured(login: PoolLoginDirective | undefined): Promise<void> {
    return this.#serial(async () => {
      const e = this.#entry;
      if (!this.deps.isPool()) {
        if (e !== null && e.ended === null) await this.#cancel(e.id);
        if (login !== undefined && login.action === "run" && this.said()?.id !== login.id) this.#refused(login, POOL_NOT_POOL);
        return;
      }
      if (login === undefined) return;
      if (login.action === "cancel") {
        await this.#cancel(login.id);
        return;
      }
      try {
        await this.#begin(login);
      } catch (err) {
        if (!(err instanceof PoolLoginRefused)) throw err;
        if (err.message !== POOL_LOGIN_BUSY) this.#refused(login, err.message);
        return;
      }
      if (login.code !== undefined && login.code_seq !== undefined) await this.#code(login.id, login.code, login.code_seq, false);
    });
  }

  /// Every sign-in ended, the station closing.
  async close(): Promise<void> {
    const e = this.#entry;
    if (e !== null && e.ended === null) await this.#cancel(e.id).catch(() => {});
  }

  /// Whether this station is a pool now: off one every request is refused (409).
  isPool(): boolean {
    return this.deps.isPool();
  }

  #pool() {
    if (!this.deps.isPool()) throw new PoolLoginRefused(409, POOL_NOT_POOL);
  }

  /// `asked` started, unless it is the one kept (whatever its state): another under way refuses it, one past its
  /// deadline ended first.
  async #begin(asked: PoolLoginStart): Promise<void> {
    const had = this.#entry;
    if (had !== null && had.id === asked.id) return;
    const now = this.said();
    if (had !== null && now !== null && !terminal(now.state)) {
      if (now.expires_at > this.deps.now()) throw new PoolLoginRefused(409, POOL_LOGIN_BUSY, now);
      await this.#cancel(had.id);
    }
    if (asked.profile_id !== undefined) {
      const p = this.deps.profile(asked.profile_id);
      if (!isObject(p)) throw new PoolLoginRefused(404, `unknown profile ${asked.profile_id}`);
      if (isObject(p.share) && p.share.borrowed === true) throw new PoolLoginRefused(409, "a profile borrowed from another station is signed in where it is kept");
      if (!isObject(p.access) || p.access.kind !== "subscription") throw new PoolLoginRefused(409, "only a subscription is signed in for the pool");
      if (p.machine === true) throw new PoolLoginRefused(409, "the machine's own login is signed in on the machine");
      if (!isPoolLoginRuntime(p.runtime)) throw new PoolLoginRefused(409, `only ${POOL_LOGIN_RUNTIMES.join(", ")} subscriptions are signed in for the pool`);
      const job = await started(this.deps.startLogin(asked.profile_id));
      this.#entry = { id: asked.id, runtime: p.runtime, key: asked.profile_id, profile: asked.profile_id, fresh: false, startedAt: job.startedAt, expiresAt: job.expiresAt, applied: 0, codeError: null, ended: null, endedAt: null };
    } else {
      const runtime = asked.runtime!;
      const { id: key, job } = await started(this.deps.newLogin(asked.enterprise === true ? { access: "agy-enterprise" } : { runtime }));
      this.#entry = { id: asked.id, runtime, key, profile: null, fresh: true, startedAt: job.startedAt, expiresAt: job.expiresAt, applied: 0, codeError: null, ended: null, endedAt: null };
    }
    this.#snapshot(this.#entry!);
  }

  /// A code typed in once: one at or below the sequence applied never again; without one, the next. One the sign-in is
  /// not waiting for is refused (`asked`) or kept until it is (a config's). One the sign-in would not take counts as
  /// applied, why said in the snapshot, the sign-in waiting for the next.
  async #code(id: string, code: string, seq: number | undefined, asked: boolean): Promise<void> {
    const e = this.#entry;
    if (e === null || e.id !== id) throw new PoolLoginRefused(404, `no pool login ${id}`);
    if (seq !== undefined && seq <= e.applied) return;
    const job = e.ended === null ? this.deps.job(e.key) : null;
    if (!waitingForCode(job?.state)) {
      if (asked) throw new PoolLoginRefused(409, "the pool login is not waiting for a code", this.#snapshot(e));
      return;
    }
    e.applied = seq ?? e.applied + 1;
    try {
      await this.deps.submitCode(e.key, code);
      e.codeError = null;
    } catch (err) {
      e.codeError = saidError((err as Error).message) ?? "the code was not taken";
      if (asked) throw new PoolLoginRefused(400, e.codeError, this.#snapshot(e));
    }
  }

  async #cancel(id: string): Promise<PoolLoginSnapshot | null> {
    const e = this.#entry;
    if (e === null || e.id !== id) return null;
    const before = this.#snapshot(e);
    if (e.ended === null) {
      if (e.fresh) await this.deps.dropLogin(e.key);
      else this.deps.cancel(e.key);
      e.ended = { ...before, state: "cancelled", url: null, user_code: null, error: null };
      e.endedAt = this.deps.now();
    } else if (e.fresh && e.ended.profile_id === null) await this.deps.dropLogin(e.key);
    return e.ended;
  }

  /// What a config's sign-in that could not start says: failed, why, in place of one that ended (never of one under way).
  #refused(login: PoolLoginDirective, why: string) {
    const e = this.#entry;
    if (e !== null && e.ended === null) return;
    const now = this.deps.now();
    const p = login.profile_id === undefined ? undefined : this.deps.profile(login.profile_id);
    // (a profile of no runtime lent here said as Claude's: the field is never empty, the failure says why)
    const runtime: PoolLoginRuntime = login.runtime ?? (isPoolLoginRuntime(p?.runtime) ? p.runtime : "claude");
    const ended: PoolLoginSnapshot = { id: login.id, runtime, profile_id: login.profile_id ?? null, state: "failed", url: null, user_code: null, error: saidError(why), started_at: now, expires_at: now, code_seq_applied: 0 };
    this.#entry = { id: login.id, runtime, key: "", profile: login.profile_id ?? null, fresh: false, startedAt: now, expiresAt: now, applied: 0, codeError: null, ended, endedAt: now };
  }

  /// What sign-in `e` says now, kept as it was once it ended: a new account's is `verifying` until its profile is made,
  /// failed where it could not be.
  #snapshot(e: Entry): PoolLoginSnapshot {
    if (e.ended !== null) return { ...e.ended, code_seq_applied: e.applied };
    const job = this.deps.job(e.key);
    let state: LoginState;
    let profile = e.profile;
    let error: string | null = null;
    if (job === null) {
      state = "failed";
      error = "the sign-in is no longer on this station";
    } else {
      state = job.state;
      error = saidError(job.error) ?? (waitingForCode(job.state) ? e.codeError : null);
      if (e.fresh && job.state === "done") {
        const made = this.deps.pending(e.key);
        if (made?.error) {
          state = "failed";
          error = saidError(made.error);
        } else if (made?.created) profile = made.created;
        else if (made === null) {
          state = "failed";
          error = "the sign-in is no longer on this station";
        } else state = "verifying";
      }
    }
    const live = state !== "done" && state !== "failed" && state !== "cancelled";
    // (a link and a device code only while the person has something to do with them)
    const asks = state === "needs_code" || state === "needs_project" || state === "needs_approval";
    const s: PoolLoginSnapshot = {
      id: e.id,
      runtime: e.runtime,
      profile_id: profile,
      state,
      url: asks ? saidUrl(job?.url) : null,
      user_code: asks ? saidUserCode(job?.userCode) : null,
      error,
      started_at: job?.startedAt ?? e.startedAt,
      expires_at: job?.expiresAt ?? e.expiresAt,
      code_seq_applied: e.applied,
    };
    if (!live) {
      e.ended = s;
      e.endedAt = this.deps.now();
    }
    return s;
  }
}
