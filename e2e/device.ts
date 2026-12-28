// A device of the end-to-end runs that need no app (e2e/locks.ts, e2e/rigs.ts): still.fail's Pion core
// (`core_runtime_e2e_stdio`, e2e/pion-core-driver.ts) in a process of its own, driven from a Node process of its own
// that passes its messages on, signed in with the dev cloud's mock account (`dev.signIn`) and keeping its keys in files
// (core_secure_e2e.c: a sealer that asks no one, though it notes each time it would have asked: `Device.asked`), as a
// person uses the app; or, as a device from before the update to a lock of one's own for everyone, with no sealer at
// all (`{ sealed: false }`: the core then keeps its signing key in a plain file and makes no key of a person's lock); or
// a web page in a desktop browser (`{ page: true }`: keeping no keys of an app and sealing nothing, as the web's; it
// signs nothing, keeps no vault, approves no one). This file run as `device NAME` is that process; imported, it gives
// the run its devices and its checks (PASS or FAIL each, counted).
// Each device keeps its core's record of what its connections do in its data, `record.log`, across its restarts, with
// a line for each request of a station answered (`asked: …`, from the core's trace of them,
// `STILLFAIL_E2E_TRACE_REQUESTS`); a failed run keeps it (scripts/e2e-local.sh `kept`). What a device prints to stderr
// (its core's, its shell's) comes out with its name before each line, `E| …`: the native mesh does not say whose its
// lines are, and the stations' say the same words.
// E2E_SF_SRC, E2E_ORIGIN, E2E_PEER_DATA as peer.ts; E2E_PION_CORE_BIN as pion-core-driver.ts.
import { type ChildProcess, execFileSync, fork } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, watch } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { apply, coreBinary, start } from "./pion-core-driver.ts";

export const src = process.env.E2E_SF_SRC!;
export const origin = process.env.E2E_ORIGIN!;
export const dir = process.env.E2E_PEER_DATA!;

export type J = any;

/// What `p` gives, or nothing once `ms` have gone by (a deadline: a core or a process that would not end).
export const within = <T>(p: Promise<T>, ms: number): Promise<T | undefined> => Promise.race([p, new Promise<undefined>((r) => setTimeout(r, ms))]);
/// `over` once `ms` have gone by, unless what it gives back is called first: a run's or a part's deadline (what it is
/// given before it fails, not what it is expected to take), keeping no process up by itself.
export function deadline(ms: number, over: () => void): () => void {
  const t = setTimeout(over, ms);
  t.unref();
  return () => clearTimeout(t);
}

/// The watch of a directory waited on, kept for the rest of the run and shared by its waits: one stream of the file
/// system's events for the run, not one begun and ended by each wait. It is only as good as the Mac's file events. On
/// one whose fseventsd had been at 100% of a CPU and 15 GB for days (Studio, 2026-11-11) a watch was told of none of
/// eight writes in 12 s, and this run's waits ended by whatever else was told later, or not at all: round 7 failed with
/// what it waited for there, "alice's own lock 16 long, not 16". So a wait looks once more as its time ends
/// (`whenChanged`), and says when that was what saw it.
/// (closed as its last waiter goes: drill 24 kept a recursive watch of each station's whole data directory for the rest
/// of the run, and a move of 2,384 rooms then held this process minutes at a time on their events, past a turn's end)
const watches = new Map<string, { all: Set<() => void>; w: ReturnType<typeof watch> }>();
function watching(d: string, changed: () => void): () => void {
  let told = watches.get(d);
  if (told === undefined) {
    const all = new Set<() => void>();
    const w = watch(d, { recursive: true }, () => {
      for (const f of [...all]) f();
    });
    told = { all, w };
    watches.set(d, told);
    const mine = told;
    // (a watch that fails, its directory gone: the next wait there begins another; those waiting keep their deadlines)
    w.on("error", () => {
      if (watches.get(d) === mine) watches.delete(d);
      w.close();
    });
    w.unref();
  }
  told.all.add(changed);
  const mine = told;
  return () => {
    mine.all.delete(changed);
    if (mine.all.size === 0 && watches.get(d) === mine) {
      watches.delete(d);
      mine.w.close();
    }
  };
}

/// What `ok` gives, looked at again as each of `dirs` changes (the file system's events, as scripts/waitfor.mjs waits:
/// a station's database and the lock chains it keeps), or an error saying `what` by `ms`. Looked at once more at `ms`:
/// what holds by then is not failed for no change having been seen of it, and the run says that it was so.
/// Calls `said` with how long this process's loop was held each time a once-a-second tick comes over a second late.
export function heldProbe(said: (ms: number) => void): void {
  let last = Date.now();
  setInterval(() => {
    const now = Date.now();
    if (now - last > 2000) said(now - last - 1000);
    last = now;
  }, 1000).unref();
}

/// (`every`: looked at again that often besides, where a file event may be missed: drill 23 saw a move's turn end 215
/// and 268 s after the station wrote it, by the next event in that directory)
export function whenChanged<T>(dirs: string[], ok: () => T | undefined | null | false, ms: number, what: () => string, every?: number): Promise<T> {
  return new Promise((resolve, reject) => {
    let done = false;
    const stops: (() => void)[] = [];
    const end = () => {
      done = true;
      clearTimeout(deadline);
      if (again !== undefined) clearInterval(again);
      for (const stop of stops) stop();
    };
    const again = every === undefined ? undefined : setInterval(() => void look(), every);
    const look = (): boolean => {
      if (done) return false;
      const got = ok();
      if (got) (end(), resolve(got));
      return !!got;
    };
    const deadline = setTimeout(() => {
      if (look()) log(`  (seen only as its ${ms} ms ended: no change of ${dirs.join(", ")} was told for it; are this Mac's file events late or lost?)`);
      else if (!done) (end(), reject(new Error(what())));
    }, ms);
    // (a directory not there yet, as A's `move/` before any move wrote it: not watched, looked at every second instead)
    try {
      let missing = false;
      for (const d of dirs) {
        if (existsSync(d)) stops.push(watching(d, () => void look()));
        else missing = true;
      }
      if (missing && every === undefined) {
        const slow = setInterval(() => void look(), 1000);
        stops.push(() => clearInterval(slow));
      }
      look();
    } catch (error) {
      end();
      reject(error);
    }
  });
}

/// Where a device notes each time its sealer was asked with the person present (`Device.asked`), in its data.
const askedFile = (data: string) => join(data, "asked.log");

// A device: this file run as `device NAME again|new sealed|plain|page`, its core's messages passed to and from the
// parent as they are.
if (process.argv[2] === "device") {
  const data = join(dir, process.argv[3]);
  // (its record: what its links do, the core's lines; and each request of a station answered, its core's own trace)
  const record = join(data, "record.log");
  // (`again`: the same device started anew, its data and what it sealed kept)
  if (process.argv[4] !== "again") rmSync(data, { recursive: true, force: true });
  mkdirSync(join(data, "core"), { recursive: true });
  const kind = (process.argv[5] ?? "sealed") as "sealed" | "plain" | "page";
  const { bin } = coreBinary();
  appendFileSync(record, `${new Date().toISOString()} pion-core: ${bin} (${kind}, ${process.argv[4]})\n`);
  // (its stderr: each request of a station answered, as its core traces it (`__E2E_REQ__`), noted in its record and
  // told the driver (`Device.answered`, `moveSaid`); every other line passed on)
  const traced = (line: string) => {
    if (!line.startsWith("__E2E_REQ__ ")) return void process.stderr.write(`${line}\n`);
    try {
      const ev = JSON.parse(line.slice(12));
      const st = String(ev.station ?? "");
      const method = String(ev.method ?? "");
      const p = String(ev.path ?? "");
      const status = typeof ev.status === "number" ? ev.status : null;
      const ms = Number(ev.ms ?? 0);
      appendFileSync(record, `asked: ${new Date().toISOString().slice(11, 23)} ${st.slice(0, 8)} ${method} ${p} -> answered${status !== null ? ` ${status}` : ""} in ${ms} ms\n`);
      if (process.connected) process.send!({ answered: { station: st, method, path: p, ms, status, headNull: ev.headNull === true } });
      if (Array.isArray(ev.stopped) && process.connected) process.send!({ moveSaid: { station: st, path: p, stopped: ev.stopped } });
    } catch {}
  };
  // (`plain`: a device from before, whose host seals nothing; `page`: a web page's host, no app's keys and nothing
  // sealed. The core offers `lock.handOver` to this driver, as no app's host does; with E2E_HANDOVER=call a chain is
  // not handed over by itself as it is from HAND_OVER_FROM, e2e/locks-moved.ts, nor by a device that holds it
  // (`holds`, E2E_DEVICE_HOLDS=1), as no app's host does)
  const core = start(join(data, "core"), origin, (_c, json) => {
    if (process.connected) process.send!(json);
  }, undefined, {
    mode: kind,
    askedLog: kind === "sealed" ? askedFile(data) : "",
    env: { STILLFAIL_E2E_HANDOVER_AUTO: process.env.E2E_HANDOVER === "call" || process.env.E2E_DEVICE_HOLDS === "1" ? "0" : "1", STILLFAIL_E2E_TRACE_REQUESTS: "1" },
    stderr: traced,
    exited: (code, sig) => {
      process.stderr.write(`pion-core exited unexpectedly (code=${code}, signal=${sig})\n`);
      process.exit(code && code !== 0 ? code : 1);
    },
  });
  const client = core.connect();
  // (how long this process's own loop was held, where over a second: drill 24 saw a turn's end minutes late and could not
  // tell whose loop it was)
  heldProbe((ms) => appendFileSync(record, `${new Date().toISOString()} held: this device's process did nothing else for ${ms} ms\n`));
  process.on("message", (m: J) => {
    if (m === "close") {
      void within(core.close(), 5000).then(() => process.exit(0));
      return;
    }
    if (typeof m === "string") core.receive(client, m);
  });
  // (the driver gone without closing it, as when it fell: this device does not stay behind, its core with it)
  process.on("disconnect", () => {
    if (core.child.exitCode === null && core.child.signalCode === null) core.child.kill("SIGKILL");
    process.exit(0);
  });
  await new Promise(() => {});
}
const t0 = Date.now();
export const log = (s: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
let failed = 0;
/// How many checks failed so far.
export const failures = (): number => failed;
export const pass = (what: string) => log(`PASS ${what}`);
export const fail = (what: string, why: unknown) => {
  failed++;
  log(`FAIL ${what}: ${why instanceof Error ? why.message : String(why)}`.slice(0, 3000));
};
/// A device the dev cloud would not sign in (its sign-in limit, the cloud down): every round after it that needs that
/// device would fail one by one, for minutes, each naming something else; the run ends at once instead, saying why.
export class SignInFailed extends Error {}
export async function check(what: string, body: () => Promise<unknown>): Promise<boolean> {
  try {
    await body();
    pass(what);
    return true;
  } catch (e) {
    fail(what, e);
    if (e instanceof SignInFailed) throw new SignInFailed(`stopped: a device not signed in (${e.message})`);
    return false;
  }
}

type StationAnswer = { station: string; method: string; path: string; at: number; ms?: number; status: number | null; headNull: boolean };

export class Device {
  child: ChildProcess;
  next = 1;
  pending = new Map<number, (m: J) => void>();
  topics = new Map<number, { value: J; error: J; changed: () => void }>();
  name: string;
  /// Whose device: the dev cloud's mock account (alice, or bob) and, once signed in, its subject.
  user: string;
  sub = "";
  /// The last six characters of the access token it was signed in with: how the dev cloud's log (LOG_REQUESTS,
  /// cloud/test/dev.ts) names its requests, so a run can count an account's requests a minute.
  tokenTail = "";
  /// Whether its host seals what it keeps (an app of today); false: an app from before, with no sealer.
  sealed: boolean;
  /// A web page's, not an app's (no keys of an app, nothing sealed).
  page: boolean;
  /// The release it says it is (`client.device`'s `build`, `0.1.<n>`, said with each request to a station, which keeps
  /// the highest a device of a lock said: station/src/mesh/device-builds.ts); none: `0.1.0`, a build from the sources,
  /// taken as one that takes a moved workspace (client/core-ts src/lock-handover.ts `ableBuild`). A release under the
  /// stations' OLDEST_CORE (station/src/api/oldest.ts) is told to update (426) before anything else, so no build says a
  /// release under MOVED_FROM_BUILD any more: a chain is held unmoved by `holds`.
  build: string | undefined;
  /// Whether its core hands no chain over by itself, as every app's host (HAND_OVER_FROM is none, views/lock.ts
  /// `handsOver`): a workspace whose owners' devices all hold stays as before a move, as every real workspace does.
  /// Taken as its core starts (`restart` after a change).
  holds: boolean;
  /// Each request of its core's to a station whose answer it read to its end (`watchRequests`), across its restarts,
  /// as this driver heard of it (`at`: its clock then); and the waits for one (`answered`).
  answers: StationAnswer[] = [];
  /// Each GET /move its core asked and read to its end, as its station answered it: what that station says is stopped
  /// (`stopped`, its scheduler's, each item in the station's own form), heard at `at`, asked at `asked`. One answered
  /// 304 (what its core holds of that page still stands, its ETag's) says again what the page said last.
  moves: { station: string; path: string; at: number; asked: number; stopped: { item: J; waitsFor: J }[] }[] = [];
  #heard = new Set<() => void>();
  constructor(name: string, user = "alice", opts: { sealed?: boolean; page?: boolean; build?: string; holds?: boolean } = {}) {
    this.name = name;
    this.user = user;
    this.page = opts.page ?? false;
    this.build = opts.build;
    this.holds = opts.holds ?? false;
    this.sealed = !this.page && (opts.sealed ?? true);
    this.child = this.#fork(false);
  }
  #fork(again: boolean): ChildProcess {
    // (the core's program built here once, before any device's process asks for it, which then all take it from the
    // environment: E2E_PION_CORE_BIN, pion-core-driver.ts)
    coreBinary();
    const kind = this.page ? "page" : this.sealed ? "sealed" : "plain";
    const child = fork(fileURLToPath(import.meta.url), ["device", this.name, again ? "again" : "new", kind], { stdio: ["ignore", "inherit", "pipe", "ipc"], env: { ...process.env, E2E_DEVICE_HOLDS: this.holds ? "1" : "0" } });
    // (its core's messages are its JSON; what watchRequests tells, an object)
    child.on("message", (m: J) => {
      if (typeof m === "string") return this.#got(JSON.parse(m));
      if (m?.answered) {
        const at = Date.now();
        this.answers.push({ ...m.answered, at });
        const held = m.answered.status === 304 ? this.moves.findLast((x) => x.station === m.answered.station && x.path === m.answered.path) : undefined;
        if (held !== undefined) this.moves.push({ ...held, at, asked: at - m.answered.ms });
        for (const f of [...this.#heard]) f();
      }
      if (m?.moveSaid) {
        // (asked when: the answer of the same request, told just before, less how long it took)
        const a = this.answers.findLast((x) => x.station === m.moveSaid.station && x.path === m.moveSaid.path);
        const at = Date.now();
        this.moves.push({ ...m.moveSaid, at, asked: a?.ms === undefined ? at : a.at - a.ms });
        for (const f of [...this.#heard]) f();
      }
    });
    // Its stderr a line at a time, named; a line not yet ended waits for its end, or for the stream's. The pipe never
    // keeps the driver up (`close` waits for it to end instead).
    const err = child.stderr!;
    (err as Socket).unref();
    err.setEncoding("utf8");
    let partial = "";
    err.on("data", (chunk: string) => {
      const lines = (partial + chunk).split("\n");
      partial = lines.pop()!;
      for (const line of lines) process.stderr.write(`${this.name}| ${line}\n`);
    });
    err.on("end", () => {
      if (partial !== "") process.stderr.write(`${this.name}| ${partial}\n`);
      partial = "";
    });
    return child;
  }
  /// What it says it is (`client.device`, prefs.ts `device`): a desktop app, or a web page in a desktop browser.
  #about(): J {
    return this.page
      ? { client: "still.fail e2e", app: "web", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36" }
      : { client: "still.fail e2e", app: "desktop", model: this.name, ...(this.build === undefined ? {} : { build: this.build }) };
  }
  /// The app quit and started again: the same data, a core anew (what it was subscribed to forgotten). `sealed: true`
  /// on a device from before: the app updated, its host sealing now; left out, as it was.
  async restart(opts: { sealed?: boolean } = {}): Promise<void> {
    await this.close();
    this.pending.clear();
    this.topics.clear();
    if (opts.sealed !== undefined) this.sealed = opts.sealed;
    this.child = this.#fork(true);
    await this.call("client.device", this.#about());
  }
  /// How many times its sealer was asked with the person present since the device was new: a value (or batch of values
  /// in one prompt, `getMany`) sealed for their presence read (`get` with `user`), or the person asked to say yes
  /// (`ask`). None while it had no sealer.
  asked(): number {
    return this.askedWhat().length;
  }
  /// What its sealer was asked from the `from`th time on (`asked`), a line each: when, what (`get <key>`, `get <k1,k2>`,
  /// `ask`), the reason the core gave.
  askedWhat(from = 0): string[] {
    const at = askedFile(join(dir, this.name));
    return (existsSync(at) ? readFileSync(at, "utf8").split("\n").filter((l) => l !== "") : []).slice(from);
  }
  #send(m: J) {
    // (a device closed while a wait on it was still counting, one of two a step raced: nothing is there to be told
    // the wait is over, and sending to it would be an error of the driver's own)
    if (!this.child.connected) return;
    this.child.send(JSON.stringify(m));
  }
  #got(m: J) {
    if (m.fatal) {
      console.error(`${this.name}: core fatal:`, m.fatal);
      process.exit(3);
    }
    const t = this.topics.get(m.id);
    if (t && "value" in m) t.value = m.value;
    else if (t && "delta" in m) t.value = apply(t.value, m.delta);
    else if (t && "error" in m) t.error = m.error;
    else if (this.pending.has(m.id)) {
      this.pending.get(m.id)!(m);
      this.pending.delete(m.id);
      return;
    }
    t?.changed();
  }
  call(name: string, params?: J): Promise<J> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, (m) => ("error" in m ? reject(new Error(`${this.name} ${name}: ${JSON.stringify(m.error)}`)) : resolve(m.ok)));
      this.#send(params === undefined ? { id, call: name } : { id, call: name, params });
    });
  }
  /// The topic's value once `ok` gives something (or the time is up: what it was, in the error).
  /// `stop`: an error the topic gives that says what is waited for cannot come (a chat its station says it has not):
  /// the wait ends at once with it, rather than at `ms`.
  until<T>(topic: J, ok: (v: J) => T | undefined | null | false, ms = 60_000, stop?: (error: J) => boolean): Promise<T> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const entry = { value: undefined as J, error: undefined as J, changed: () => {} };
      const end = () => {
        this.topics.delete(id);
        this.#send({ id, unsubscribe: true });
      };
      const timer = setTimeout(() => {
        end();
        reject(new Error(`${this.name} timed out on ${JSON.stringify(topic)}: ${JSON.stringify(entry.value ?? entry.error)?.slice(0, 2500)}`));
      }, ms);
      entry.changed = () => {
        if (entry.value === undefined) {
          if (entry.error !== undefined && stop?.(entry.error)) {
            clearTimeout(timer);
            end();
            reject(new Error(`${this.name} told it cannot come on ${JSON.stringify(topic)}: ${JSON.stringify(entry.error)?.slice(0, 600)}`));
          }
          return;
        }
        const got = ok(entry.value);
        if (got) {
          clearTimeout(timer);
          end();
          resolve(got);
        }
      };
      this.topics.set(id, entry);
      this.#send({ id, subscribe: topic });
    });
  }
  /// A standing subscription to `topic`: every value it is given, kept with this driver's clock (`values`), until
  /// `stop`. One subscription all along, so what it shows between two looks is not missed, and no look of the driver's
  /// asks the core anything more (subscribing to a topic may read again what it shows: the `lock` topic does).
  watch(topic: J): { values: { at: number; value: J }[]; stop: () => void } {
    const id = this.next++;
    const values: { at: number; value: J }[] = [];
    const entry = { value: undefined as J, error: undefined as J, changed: () => {} };
    entry.changed = () => {
      if (entry.value !== undefined) values.push({ at: Date.now(), value: structuredClone(entry.value) });
    };
    this.topics.set(id, entry);
    this.#send({ id, subscribe: topic });
    return {
      values,
      stop: () => {
        if (!this.topics.delete(id)) return;
        this.#send({ id, unsubscribe: true });
      },
    };
  }
  async signIn(): Promise<{ workspace: string; station: string }> {
    await this.call("client.device", this.#about());
    // (the dev cloud's sign-in, asked by the core: one over the account's requests a minute is a finding, not tried
    // again)
    try {
      await this.call("dev.signIn", { user: this.user });
    } catch (e) {
      throw new SignInFailed(`${this.name} dev sign-in: ${e instanceof Error ? e.message : String(e)}`.slice(0, 400));
    }
    try {
      const raw = JSON.parse(readFileSync(join(dir, this.name, "core", "accounts"), "utf8"));
      const first = Array.isArray(raw) ? raw[0] : null;
      if (typeof first?.access === "string") this.tokenTail = first.access.slice(-6);
    } catch {}
    const accounts = await this.until({ topic: "accounts" }, (v) => (Array.isArray(v) && v.length > 0 ? v : undefined));
    this.sub = accounts[0].sub;
    const workspace = await this.until({ topic: "workspaces" }, (v) => {
      for (const a of v ?? []) for (const w of a.workspaces ?? []) if (w.name === "Dev") return w.id as string;
      return undefined;
    });
    const station = await this.until({ topic: "workspace", workspace }, (v) => {
      const st = (v?.stations ?? [])[0];
      return st ? `${workspace}/${st.id}` : undefined;
    }, 120_000);
    return { workspace, station };
  }
  /// How a station stands for this device (the first of the workspace's, or the one of `id`): its link's state and
  /// message as its page has them (the `station` topic's `link`), and `cause` lock while it is down for a security
  /// mode (its `blocked`). The chats topic's station rows said these till #5382 left them what the list's rows read.
  async stationState(workspace: string, ok: (s: J) => boolean, ms = 60_000, id?: string): Promise<J> {
    const station = await this.until({ topic: "stations", scope: workspace }, (v) => {
      const s = (v ?? []).find((s: J) => id === undefined || s.id === id);
      return s ? (s.station as string) : undefined;
    }, ms);
    return this.until({ topic: "station", scope: workspace, station }, (v) => {
      if (!v?.link) return undefined;
      const s: J = { station, state: v.link.state, message: v.link.message, ...(v.link.old ? { old: v.link.old } : {}), ...(v.blocked ? { cause: "lock", blocked: v.blocked } : {}) };
      return ok(s) ? s : undefined;
    }, ms);
  }
  /// The first request of its core's to station `station` whose path (less `/admin/api`) begins with `path`, answered
  /// and read to its end since `since` (this driver's clock), as soon as it is (or an error by `ms` saying those there
  /// were): what a read of the station that ends in it has been given, its core's own handling of it to follow.
  /// `begunSince`: one asked since `since` as well (its answer's time less how long it took), not one asked before and
  /// answered after (a link that answered across a station's restart proves nothing of the link to the new process).
  answered(station: string, path: string, since: number, ms = 60_000, begunSince = false): Promise<StationAnswer> {
    const find = () => this.answers.find((a) => a.at >= since && (!begunSince || a.at - (a.ms ?? Infinity) >= since) && a.station === station && a.path.replace(/^\/admin\/api/, "").startsWith(path));
    return new Promise((resolve, reject) => {
      const look = () => {
        const a = find();
        if (!a) return;
        clearTimeout(timer);
        this.#heard.delete(look);
        resolve(a);
      };
      const timer = setTimeout(() => {
        this.#heard.delete(look);
        const seen = this.answers.filter((a) => a.at >= since).map((a) => `${a.station.slice(0, 8)} ${a.method} ${a.path}`);
        reject(new Error(`${this.name}: no ${path} of ${station.slice(0, 8)} answered in ${ms} ms; answered since: ${seen.join(", ").slice(0, 2000) || "none"}`));
      }, ms);
      this.#heard.add(look);
      look();
    });
  }
  /// The first GET /move of `station` asked since `since` and answered (`moves`), or the time is up.
  moveSaid(station: string, since: number, ms = 60_000): Promise<Device["moves"][number]> {
    return new Promise((resolve, reject) => {
      const look = () => {
        const m = this.moves.find((x) => x.asked >= since && x.station === station);
        if (!m) return;
        clearTimeout(timer);
        this.#heard.delete(look);
        resolve(m);
      };
      const timer = setTimeout(() => {
        this.#heard.delete(look);
        reject(new Error(`${this.name}: no GET /move of ${station.slice(0, 8)} asked since ${new Date(since).toISOString().slice(11, 23)} answered in ${ms} ms`));
      }, ms);
      this.#heard.add(look);
      look();
    });
  }
  personal(ok: (p: J) => boolean, ms = 60_000): Promise<J> {
    return this.until({ topic: "adbShare" }, (v) => {
      const p = (v?.personal ?? []).find((x: J) => x.sub === this.sub);
      return p && ok(p) ? p : undefined;
    }, ms);
  }
  lock(workspace: string, ok: (l: J) => boolean, ms = 60_000): Promise<J> {
    return this.until({ topic: "lock", workspace }, (v) => (v && ok(v) ? v : undefined), ms);
  }
  close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return Promise.resolve();
    const child = this.child;
    // (`close`, not `exit`: its stderr read to the end, so what it said last is written before the run goes on)
    const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    child.send("close");
    return within(exited, 5000).then(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });
  }
}

/// A check the run cannot go on without.
export const must = async (what: string, body: () => Promise<unknown>) => {
  if (!(await check(what, body))) throw new Error(`stopped at: ${what}`);
};

/// scripts/e2e-local.sh's words said from a run (freeze, thaw, second-station …): what it printed, and its last line logged.
export const stationSays = (what: string, ...more: string[]): string => execFileSync("scripts/e2e-local.sh", [what, ...more], { encoding: "utf8", env: { ...process.env, HOME: process.env.E2E_HOME ?? process.env.HOME } });
export const stationDo = (what: string, ...more: string[]) => log(`  station: ${stationSays(what, ...more).trim().split("\n").pop()}`);
