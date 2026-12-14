// What a workspace's lock says is in force, as this device reads it: its chain folded (`fold`), or, once the chain
// held holds `moved {root}`, the rules' state of its people's own logs and the statements' bodies this device keeps,
// read with the chain as it moved (rules/src/lock/state4.mbt `state4_moved`, station/test/lock-roster4-model.ts D4 and
// D6, its defaults: what the logs have not said yet of those the chain named, it still says), by this device's clock,
// as a station's `Cloud.locked` gives it (station/src/cloud/state.ts). Pure: what is kept, read and told is the
// caller's (views/lock.ts).
//
// Where the station is stricter than the model it is so here too: "no root" (the root's log not kept here) is
// `waiting`, naming nobody and nothing, never the folded chain's list.
// @ts-ignore: the MoonBit build's JS, untyped
import * as rules from "./rules-frozen.js";
import { type Entry, canonical, entryHash } from "./lock.ts";
import { crypto } from "./personal-lock.ts";
import { type Checked, checkedOf } from "./vault/lock-check.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => (Array.isArray(v) ? v : []);

/// What is folded from the entries, unchecked (the stations check them): who and what is in the lock. Read only: one
/// made of a moved chain is kept and given to every reader (views/lock.ts `inForceOf`).
export type Folded = { readonly members: ReadonlyMap<string, { email: string; role: string }>; readonly devices: ReadonlyMap<string, J>; readonly extraDevices?: readonly J[]; readonly stations: ReadonlyMap<string, string>; readonly disabled: boolean; readonly added: ReadonlyMap<string, number>; readonly persons: ReadonlyMap<string, string> };
/// One being made.
type Making = { members: Map<string, { email: string; role: string }>; devices: Map<string, J>; extraDevices?: J[]; stations: Map<string, string>; disabled: boolean; added: Map<string, number>; persons: Map<string, string> };

export function allFoldedDevices(f: Folded): J[] {
  return f.extraDevices !== undefined && f.extraDevices.length > 0 ? [...f.devices.values(), ...f.extraDevices] : [...f.devices.values()];
}

const none = (): Making => ({ members: new Map(), devices: new Map(), stations: new Map(), disabled: false, added: new Map(), persons: new Map() });

export function fold(entries: readonly Entry[]): Folded {
  const f = none();
  for (const e of entries) {
    const b = (e.body ?? {}) as J;
    switch (e.kind) {
      case "genesis":
        for (const m of arr(b.members)) f.members.set(m.sub, { email: m.email, role: m.role });
        for (const d of arr(b.devices)) f.devices.set(d.id, d);
        for (const s of arr(b.stations)) f.stations.set(s.key, s.name);
        break;
      case "member":
        f.members.set(b.sub, { email: b.email, role: b.role });
        break;
      case "member.remove":
        f.members.delete(b.sub);
        for (const [k, d] of f.devices) if (d.sub === b.sub) f.devices.delete(k);
        f.persons.delete(b.sub);
        break;
      case "person":
        f.persons.set(b.sub, b.person);
        break;
      case "device":
        if (!f.devices.has(b.id)) f.added.set(b.id, e.at);
        f.devices.set(b.id, b);
        break;
      case "device.remove":
        f.devices.delete(b.id);
        break;
      case "station":
        f.stations.set(b.key, b.name);
        break;
      case "station.remove":
        f.stations.delete(b.key);
        break;
      case "disable":
        f.disabled = true;
        break;
    }
  }
  return f;
}

/// The root a chain moved to (the genesis hash of the person log its state is said in from then on), or null: the
/// chain's own `disable` turns it off before anything moved says otherwise, as a station reads it (`Cloud.forceChanged`).
export function movedRoot(entries: readonly Entry[]): string | null {
  let root: string | null = null;
  for (const e of entries) {
    if (e.kind === "disable") return null;
    if (e.kind === "moved" && typeof (e.body as J)?.root === "string") root = (e.body as J).root;
  }
  return root;
}

/// The longest body taken, in its canonical form (station/src/cloud/lock-bodies.ts BODY_MOST).
export const BODY_MOST = 16 * 1024;
/// How far up its log a commitment is walked to its genesis (station/src/mesh/person-chains.ts CHAIN_MOST).
export const CHAIN_MOST = 1024;

/// A statement's body's hash (what its commitment carries as `h`); null where it has none.
export function bodyHash(body: unknown): string | null {
  // (made once a body's object: a read hashes every body held, `lackedOf`; a value read or kept is never written)
  const memo = typeof body === "object" && body !== null;
  if (memo && bodyHashes.has(body)) return bodyHashes.get(body)!;
  const said: string = rules.body_hash_js(body, crypto);
  const h = said.startsWith("!") ? null : said;
  if (memo) bodyHashes.set(body, h);
  return h;
}
const bodyHashes = new WeakMap<object, string | null>();

/// Workspace `ws`'s tag in the person log of genesis hash `genesis` (what its commitments there carry as `t`).
export const wsTag = (ws: string, genesis: string): string => rules.ws_tag_js(ws, genesis, crypto);

/// Every `ws` entry kept of a log in `logs` (by genesis hash, everything kept of it, its chain and what is aside) that
/// commits to body hash `h`, each with its log from the genesis to it.
function commitsTo(h: string, logs: Iterable<readonly [string, readonly Entry[]]>, hashOf: (e: Entry) => string): { genesis: string; chain: Entry[] }[] {
  const out: { genesis: string; chain: Entry[] }[] = [];
  for (const [genesis, all] of logs) {
    let by: Map<string, Entry> | null = null;
    for (const e of all) {
      if (e.kind !== "ws" || (e.body as J)?.h !== h) continue;
      by ??= new Map(all.map((x) => [hashOf(x), x]));
      const chain: Entry[] = [];
      for (let at: Entry | undefined = e; at !== undefined && chain.length <= CHAIN_MOST; at = at.prev === null ? undefined : by.get(at.prev)) chain.unshift(at);
      if (chain.length > 0 && chain[0]!.prev === null) out.push({ genesis, chain });
    }
  }
  return out;
}

/// Why a keeper of workspace `ws` does not take `body`, or null, with the body's hash where it has one: taken only where
/// an entry kept commits to it under the workspace's tag and its shape is a statement's (rules/src/lock/body.mbt
/// `body_refusal`), BODY_MOST at most. The station's `LockBodies.take` is the same rule (its file reads and writes the
/// station's disk, so it is mirrored here, not shared).
export function bodyRefused(ws: string, body: unknown, logs: Iterable<readonly [string, readonly Entry[]]>, hashOf: (e: Entry) => string): { hash: string | null; why: string | null } {
  let text: string;
  try {
    text = canonical(body);
  } catch {
    return { hash: null, why: "a body is {ws, kind, …, salt}" };
  }
  if (text.length > BODY_MOST) return { hash: null, why: "a body this long is no statement" };
  const h = bodyHash(body);
  if (h === null) return { hash: null, why: "a body is {ws, kind, …, salt}" };
  const commits = commitsTo(h, logs, hashOf);
  // (a succession, which the rules this core reads know nothing of: taken as pion/rules body.pion `body_refusal` takes
  // one, so a return waiting on its body is proved as a station serves it)
  if ((body as J)?.kind === "succeed") return { hash: h, why: succeedRefused(ws, body as J, h, commits) };
  const why: string | null = rules.body_refusal_js(ws, body, commits, crypto);
  return { hash: h, why };
}

/// Why a keeper of `ws` does not take the succession `b` of hash `h` (pion/rules body.pion `body_refusal` for a
/// `succeed`): of another workspace, no entry kept committing to it under the workspace's tag, not of its shape, or
/// naming as its `prev` no statement before it in that log. Null where it is taken.
function succeedRefused(ws: string, b: J, h: string, commits: { genesis: string; chain: Entry[] }[]): string | null {
  if (b?.ws !== ws) return "it names no workspace this keeper keeps";
  if (commits.length === 0) return "no entry it keeps commits to it";
  const tagged = commits.filter((x) => (x.chain.at(-1)?.body as J)?.t === wsTag(ws, x.genesis));
  if (tagged.length === 0) return "its entry's tag is not its workspace's in that log";
  const hex = (v: unknown, n: number) => typeof v === "string" && v.length === n && /^[0-9a-f]+$/.test(v);
  const shaped = Object.keys(b).sort().join(",") === "from,kind,prev,salt,successor,ws" && hex(b.from, 64) && hex(b.successor, 64) && b.from !== b.successor && hex(b.salt, 32) && (b.prev === null || hex(b.prev, 64));
  if (!shaped) return "its shape: a succession names the chain it ends and the chain that follows it, two";
  if (b.prev === null) return null;
  for (const x of tagged) {
    const t = wsTag(ws, x.genesis);
    if (x.chain.slice(0, -1).some((e) => e.kind === "ws" && (e.body as J)?.t === t && (e.body as J)?.h === b.prev)) return null;
  }
  return "its prev is not a statement before it in that log";
}

/// The statements of `ws` on the active chain of a log in `chains` whose body is not in `kept`, by the body's hash.
export function lackingOf(ws: string, chains: Iterable<readonly [string, readonly Entry[]]>, kept: (h: string) => boolean): string[] {
  const out = new Set<string>();
  for (const [g, es] of chains) {
    const t = wsTag(ws, g);
    for (const e of es) {
      const b = e.body as J;
      if (e.kind === "ws" && b?.t === t && typeof b.h === "string" && !kept(b.h)) out.add(b.h);
    }
  }
  return [...out];
}

/// What is in force: `chain`, the chain held folded (it moved nowhere, or its own `disable` turned it off); `on` or
/// `off`, the rules' state of the people's logs (`off`: `disabled`, the list as it stands); `waiting`, moved but not
/// said here yet (no `open` or `off` in force, the root's log not kept): nobody and nothing. `settings`: the root's
/// newest `open`'s, where moved and said.
export type Settings = { origins: string[]; rp_id: string; cloud_keys: unknown };
/// `checked`, where moved: the same state as the rules give it for the vaults (vault/lock-check.ts `checkedOf`), as a
/// station's vaults go by it (station/src/cloud/state.ts `Cloud.locked`); `waiting`'s names nobody, as a station's
/// does then.
export type InForce = { said: "chain" | "on" | "off" | "waiting"; root: string | null; f: Folded; settings?: Settings; checked?: Checked };

/// How far ahead of this device's clock a web device's `at` may be and still count (rules/src/lock/state4.mbt
/// `web_skew_secs`, station/src/cloud/state.ts WEB_SKEW).
export const WEB_SKEW = 600;

/// From when until when (unix seconds, `[from, until)`) the state made at `now` of `chains` and the chain held
/// (`entries`) stands by the clock alone: between the nearest web device's `at - WEB_SKEW` or `exp` passed and the
/// nearest to come (of the chain's web devices, which it carries until their `exp`, that), as a station's `forceOf`
/// bounds it. Nothing else the rules' state reads depends on the clock.
export function goodFor(chains: Iterable<readonly Entry[]>, now: number, entries: readonly Entry[] = []): { from: number; until: number } {
  let from = -Infinity, until = Infinity;
  for (const d of fold(entries).devices.values()) {
    const x = Number(d?.kind === "web" ? d.exp : NaN);
    if (!Number.isFinite(x)) continue;
    if (x <= now) from = Math.max(from, x);
    else until = Math.min(until, x);
  }
  for (const es of chains) {
    for (const e of es) {
      if (e.kind !== "web") continue;
      for (const x of [e.at - WEB_SKEW, Number((e.body as J)?.exp)]) {
        if (!Number.isFinite(x)) continue;
        if (x <= now) from = Math.max(from, x);
        else until = Math.min(until, x);
      }
    }
  }
  return { from, until };
}

/// `entries` read as they moved, once (rules `carried_js`): kept by their array while it is the same chain, its length
/// and last entry as they were (the `lock` record's entries, the object the database's cache holds until the lock is
/// written; an array pushed onto in place is read again), since nothing follows a `moved` and that reading of 1000
/// members was four fifths of making the state again as a log or a body came (2026-11-15). Another array: read anew.
const carriedKept = new WeakMap<readonly Entry[], { length: number; last: Entry | undefined; handle: unknown }>();
function carriedOf(entries: readonly Entry[]): unknown {
  const was = carriedKept.get(entries);
  if (was !== undefined && was.length === entries.length && was.last === entries[entries.length - 1]) return was.handle;
  const handle: unknown = rules.carried_js(entries, crypto);
  carriedKept.set(entries, { length: entries.length, last: entries[entries.length - 1], handle });
  return handle;
}

/// How often `inForce` was run: what the rules' state costs, counted for test/lock-moved.test.ts (views/lock.ts makes
/// it once while what it is made of stands, `inForceOf`).
export const made: { count: number } = { count: 0 };

/// What workspace `ws` is in force by the chain held (`entries`, its active chain), each person log's active chain
/// kept here (by its genesis hash), the bodies kept and this device's clock (`nowMs`). `name`: a station's name by its
/// key where its chain moved (a `station` body has none; what the workspace's view lists, deciding nothing), else its
/// key's first characters.
export function inForce(ws: string, entries: readonly Entry[], chains: ReadonlyMap<string, readonly Entry[]>, bodies: readonly unknown[], nowMs: number, name: (key: string) => string | undefined = () => undefined, ownSub: string | null = null): InForce {
  made.count++;
  const root = movedRoot(entries);
  if (root === null) return linearOf(ws, entries, chains, Math.floor(nowMs / 1000), ownSub);
  const now = Math.floor(nowMs / 1000);
  const out = rules.state4_carried_js(ws, carriedOf(entries), [...chains.values()], bodies, now, crypto) as J;
  // (a state the rules cannot make of what is kept is none: nobody is listed)
  if ("error" in out || (out.on !== "on" && out.on !== "off")) return { said: "waiting", root, f: none(), checked: checkedOf(rules.state4_js(ws, root, [], [], now, crypto)) };
  const s = out.state as J;
  const f = none();
  f.disabled = out.on === "off";
  for (const [sub, m] of arr(s.members)) f.members.set(sub, { email: String(m?.email ?? ""), role: String(m?.role ?? "") });
  for (const [sub, g] of arr(s.persons)) f.persons.set(sub, g);
  for (const [id, d] of arr(s.devices)) f.devices.set(id, deviceOf(d));
  // Preserve every colliding cross-member device entry in `f.extraDevices`; when `ownSub` is given, also prefer
  // `ownSub`'s own slot in `f.devices` (moving any displaced entry into `f.extraDevices` so nothing is lost).
  const extraDevs: J[] = [];
  for (const row of arr(s.extraDevices)) {
    const d = row?.device;
    if (!d || typeof d.id !== "string") continue;
    const dev = deviceOf(d);
    if (ownSub !== null && d.sub === ownSub) {
      const displaced = f.devices.get(d.id);
      if (displaced !== undefined) extraDevs.push(displaced);
      f.devices.set(d.id, dev);
    } else {
      extraDevs.push(dev);
    }
  }
  if (extraDevs.length > 0) f.extraDevices = extraDevs;
  for (const [key] of arr(s.stations)) f.stations.set(key, name(key) || key.slice(0, 8));
  addedOn(f, chains);
  // (one the chain as it moved still says: when the chain put it on)
  const was = fold(entries);
  for (const [id, d] of f.devices) if (d.by === "chain" && was.added.has(id)) f.added.set(id, was.added.get(id)!);
  return { said: f.disabled ? "off" : "on", root, f, settings: { origins: arr(s.origins).map(String), rp_id: String(s.rp_id ?? ""), cloud_keys: s.cloud_keys ?? null }, checked: checkedOf(out, ownSub) };
}

/// A device of a state the rules made, as `Folded` lists it.
function deviceOf(d: J): J {
  const dev: J = { id: d.id, sub: d.sub, kind: d.kind, label: d.label };
  if (typeof d.sign_key === "string") dev.sign_key = d.sign_key;
  // (one the chain as it moved still says: its person's log never put it on)
  if (d.by === "chain") dev.by = "chain";
  if (typeof d.exp === "number") dev.exp = d.exp;
  return dev;
}

/// When each device of a person's log `f` binds its person by was put on: the `at` of the entry of that log that put it
/// on last.
function addedOn(f: Making, chains: ReadonlyMap<string, readonly Entry[]>): void {
  for (const g of new Set(f.persons.values())) {
    const at = new Map<string, number>();
    const ids = new Map<string, string>();
    for (const e of chains.get(g) ?? []) {
      const b = (e.body ?? {}) as J;
      const d = e.kind === "genesis" ? b.device : b;
      if (e.kind === "genesis" || e.kind === "device") {
        if (typeof d?.id !== "string") continue;
        if (!ids.has(d.key)) at.set(d.id, e.at);
        ids.set(d.key, d.id);
      } else if (e.kind === "device.remove") {
        const id = ids.get(b.key);
        ids.delete(b.key);
        if (id !== undefined) at.delete(id);
      } else if (e.kind === "web") {
        if (!at.has(b.id)) at.set(b.id, e.at);
      } else if (e.kind === "web.remove") at.delete(b.id);
    }
    for (const [id, t] of at) if (f.persons.get(f.devices.get(id)?.sub) === g) f.added.set(id, t);
  }
}

/// `entries` folded by the rules (`fold_held_js`: `{state, rules}` or `{error}`), kept by their array while it is the
/// same chain, its length and last entry as they were (as `carriedOf` keeps a moved one): a member's log one entry
/// longer reads the chain held, unchanged, again, and checks none of its signatures again.
const heldKept = new WeakMap<readonly Entry[], { length: number; last: Entry | undefined; out: J }>();
function heldOf(entries: readonly Entry[]): J {
  const was = heldKept.get(entries);
  if (was !== undefined && was.length === entries.length && was.last === entries[entries.length - 1]) return was.out;
  const out = rules.fold_held_js(entries, null, crypto) as J;
  heldKept.set(entries, { length: entries.length, last: entries[entries.length - 1], out });
  return out;
}

/// The settings a chain says, checked as the rules fold it (its genesis's, then each owner's `cloud_keys` and `settings`
/// after it): null where it does not fold.
export function chainSettings(entries: readonly Entry[]): Settings | null {
  const out = heldOf(entries);
  if ("error" in out) return null;
  return { origins: arr(out.state.origins).map(String), rp_id: String(out.state.rp_id ?? ""), cloud_keys: out.state.cloud_keys ?? null };
}

/// A chain that moved nowhere, as the stations read it (station/src/cloud/state.ts `linearOf`, rules/src/lock/linear.mbt
/// `resolve_linear_persons`): folded, and where it binds members to their own logs (`person`, as the rules hold the
/// bindings: a later one signed by a device their log no longer has counts for nothing), each bound member's devices as
/// the rules give them: the app devices their log held here (`chains`) says at `now`, none of the chain's copies; the
/// web pages it approves; and those the chain names that an app device on their log put on (or put on before they were
/// bound), none their log took off. One whose log is not held here has no app device listed until it comes. A member
/// bound to none keeps what the chain says of them, as folded. `checked`: that state as the rules give it for the vaults
/// (vault/lock-check.ts `checkedOf`), as a station's vaults go by it. A chain that binds nobody, is turned off or does not
/// check out: folded alone, as before.
function linearOf(ws: string, entries: readonly Entry[], chains: ReadonlyMap<string, readonly Entry[]>, now: number, ownSub: string | null): InForce {
  const folded = fold(entries);
  if (folded.disabled || folded.persons.size === 0) return { said: "chain", root: null, f: folded };
  const held = heldOf(entries);
  if ("error" in held) return { said: "chain", root: null, f: folded };
  const out = rules.linear_js(held.rules, entries, [...chains.values()], now, crypto) as J;
  if ("error" in out) return { said: "chain", root: null, f: folded };
  const persons = new Map<string, string>(arr(out.state.persons) as [string, string][]);
  // (bound as the rules hold it, and anyone the fold binds: the chain's own devices of either go by the rules alone)
  const bound = (sub: unknown) => typeof sub === "string" && folded.members.has(sub) && (persons.has(sub) || folded.persons.has(sub));
  const f: Making = { ...none(), members: new Map(folded.members), stations: new Map(folded.stations), persons };
  for (const [id, d] of folded.devices) {
    if (bound(d?.sub)) continue;
    f.devices.set(id, d);
    if (folded.added.has(id)) f.added.set(id, folded.added.get(id)!);
  }
  const extra: J[] = [];
  const put = (d: J) => {
    if (!bound(d?.sub) || typeof d.id !== "string") return;
    const dev = deviceOf(d);
    const had = f.devices.get(d.id);
    if (had === undefined) f.devices.set(d.id, dev);
    else if (ownSub !== null && d.sub === ownSub && had.sub !== ownSub) {
      extra.push(had);
      f.devices.set(d.id, dev);
    } else extra.push(dev);
  };
  for (const [, d] of arr(out.state.devices)) put(d);
  for (const row of arr(out.state.extraDevices)) put(row?.device);
  if (extra.length > 0) f.extraDevices = extra;
  // (one of the chain's own kept for them: when the chain put it on)
  for (const [id, d] of f.devices) if (bound(d?.sub) && !f.added.has(id) && folded.added.has(id) && folded.devices.get(id)?.sub === d.sub) f.added.set(id, folded.added.get(id)!);
  addedOn(f, chains);
  return { said: "chain", root: null, f, checked: checkedOf(out, ownSub) };
}

/// The person logs held (`chains`, by genesis) with the owner's log carried beside a succession (`movedReturn.log`) for
/// this once, never kept: one of a genesis none held has is added; one that goes on from the chain held of its genesis
/// (each entry held the same, more after) is read in its place; any other (shorter, or parting from the one held: a
/// cloud hiding a later `off`, `device.remove` or `chain.retire`) changes nothing (shared/lock.ts `chainsWithLog`).
export function withLog(chains: ReadonlyMap<string, readonly Entry[]>, log: unknown): Map<string, readonly Entry[]> {
  const out = new Map(chains);
  if (!Array.isArray(log) || log.length === 0) return out;
  const given = log as Entry[];
  if (given.some((e) => e === null || typeof e !== "object" || Array.isArray(e))) return out;
  const g = entryHash(given[0]!);
  const kept = out.get(g);
  if (kept === undefined) out.set(g, given);
  else if (given.length > kept.length && kept.every((e, i) => entryHash(e) === entryHash(given[i]!))) out.set(g, given);
  return out;
}

/// Whether `b` has the shape of a statement the rules this core reads take (pion/rules body.pion `body_why`, which they
/// do not export: asked through their `body_refusal` with a commitment to it made here, whose only refusal left is its
/// shape's).
function statementShape(b: J): boolean {
  const h = bodyHash(b);
  if (h === null || typeof b?.ws !== "string") return false;
  const g = "00".repeat(32);
  const t = wsTag(b.ws, g);
  const chain = [{ kind: "genesis", body: {} }, ...(typeof b.prev === "string" ? [{ kind: "ws", body: { t, h: b.prev } }] : []), { kind: "ws", body: { t, h } }];
  const why: string | null = rules.body_refusal_js(b.ws, b, [{ genesis: g, chain }], crypto);
  return why === null || !why.startsWith("its shape");
}

/// A succession's body as one carried apart from its log (the cloud's `movedReturn`): `{ws, kind: "succeed", from,
/// successor, prev, salt}` and nothing else (pion/rules/packages/lock/src/body.pion `body_why`, shared/lock.ts
/// `succeedBodyOk`), of `ws`, from `from` to `successor`.
export function succeedBodyOk(body: unknown, ws: string, from: string, successor: string): boolean {
  const hex = (v: unknown, n: number) => typeof v === "string" && v.length === n && /^[0-9a-f]+$/.test(v);
  if (body === null || typeof body !== "object" || Array.isArray(body)) return false;
  const b = body as J;
  return Object.keys(b).sort().join(",") === "from,kind,prev,salt,successor,ws" && b.kind === "succeed" && b.ws === ws
    && b.from === from && b.successor === successor && hex(b.from, 64) && hex(b.successor, 64) && b.from !== b.successor
    && hex(b.salt, 32) && (b.prev === null || hex(b.prev, 64));
}

/// The linear chain `next` follows the moved chain `old` of workspace `ws` (pion/rules/packages/lock/src/state4.pion
/// `moved_return_ok`, each of its steps here, since the rules this core reads know no `succeed`): `old` folds to a
/// moved state of `ws` not turned off; `next` folds from another genesis to a linear state of `ws`, neither moved nor
/// turned off; read with the logs `chains` and `bodies` at `nowMs` the moved workspace is on; and a `succeed` body from
/// the one genesis to the other is committed, under the workspace's tag, on the active chain of a log that holds, is not
/// retired and is the one its person's effective admit names as an owner now (the state's `persons` and `members`), its
/// `prev` none or a statement kept whose own goes back whole (a succession is a leaf beside the statements: never
/// another's `prev`, so the rules this core reads make the same of every other statement). `next`'s fold, or why not.
export function movedReturnOk(ws: string, old: readonly Entry[], next: readonly Entry[], chains: ReadonlyMap<string, readonly Entry[]>, bodies: readonly unknown[], nowMs: number): { state: J } | { refusal: string } {
  const now = Math.floor(nowMs / 1000);
  if (old.length === 0 || next.length === 0) return { refusal: "no chain" };
  const o = heldOf(old);
  if ("error" in o || o.state.ws !== ws || movedRoot(old) === null || o.state.disabled === true) return { refusal: "the chain it leaves is not this workspace's moved chain" };
  const n = rules.fold_held_js(next, null, crypto) as J;
  const from = entryHash(old[0]!), to = entryHash(next[0]!);
  if ("error" in n || n.state.ws !== ws || to === from || movedRoot(next) !== null || n.state.moved !== undefined || n.state.disabled === true) return { refusal: "the chain that follows is not a new linear chain of this workspace" };
  const all = [...chains.values()];
  const s4 = rules.state4_carried_js(ws, carriedOf(old), all, bodies, now, crypto) as J;
  if ("error" in s4 || s4.on !== "on" || s4.state?.disabled === true) return { refusal: "the moved workspace is not on" };
  const members = new Map<string, J>(arr(s4.state.members) as [string, J][]);
  const persons = new Map<string, string>(arr(s4.state.persons) as [string, string][]);
  const byHash = new Map<string, unknown>();
  for (const b of bodies) {
    const h = bodyHash(b);
    if (h !== null) byHash.set(h, b);
  }
  const succession = (b: unknown) => succeedBodyOk(b, ws, from, to);
  // (a succession is a leaf beside the statements, pion/rules roster.pion `whole`: its `prev` none or a statement kept,
  // that one's none or another kept, and so on; kept is a body of a statement's shape, never a succession)
  const whole = (b: J): boolean => {
    let p: unknown = b?.prev;
    for (let n = 0; n < 10_000; n++) {
      if (p === null || p === undefined) return true;
      if (typeof p !== "string") return false;
      const q = byHash.get(p) as J;
      if (q === undefined || q?.kind === "succeed" || !statementShape(q)) return false;
      p = q.prev;
    }
    return true;
  };
  for (const [h, b] of byHash) {
    if (!succession(b) || !whole(b)) continue;
    for (const [g, chain] of chains) {
      const t = wsTag(ws, g);
      const at = chain.findIndex((e, i) => i > 0 && e.kind === "ws" && (e.body as J)?.t === t && (e.body as J)?.h === h);
      if (at < 0) continue;
      const sub = (chain[0]?.body as J)?.sub;
      if (typeof sub !== "string") continue;
      const p = rules.person_fold_js(chain, sub, crypto) as J;
      if ("error" in p || p.retired === true) continue;
      if (persons.get(sub) === g && members.get(sub)?.role === "owner") return { state: n.state };
    }
  }
  return { refusal: "no owner said this chain follows the moved one" };
}
