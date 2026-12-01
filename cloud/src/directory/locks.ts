import { bodyHash, bodyRefusal, canonical } from "../../../shared/lock.ts";
import { nowSeconds } from "../auth";
import { apply, asEntry, entryHash, genesis, keepLockAt, LockAppendRefused, shortCode, type Entry, type LockEntry, type LockState } from "../lock";
import type { PersonalEntry } from "../personal-lock";
import { relays } from "../relays";
import type { DeviceView, LockHead, LockRequestView, Role } from "../types";
import type { DirectoryDb, DirectoryHost } from "./db";
import { LOCK_REQUEST_TTL_SEC, MANAGERS, fail, sockets } from "./types";

/** Maximum canonical UTF-8 byte length of a single moved-workspace statement body (matches station/src/cloud/lock-bodies.ts). */
const BODY_MOST = 16 * 1024;
/** Maximum bodies accepted in a single POST /lock/bodies request. */
const BODIES_BATCH_MAX = 64;
/** Maximum hashes requested in a single GET /lock/bodies or presence lock_bodies.get. */
const BODIES_QUERY_MAX = 256;
/** Maximum stored statement bodies per workspace. */
const BODIES_PER_WORKSPACE_MAX = 4096;
const HEX64 = /^[0-9a-f]{64}$/;
const CONFLICT_CODES = new Set(["lock_exists", "lock_fork", "lock_does_not_follow"]);
const UTF8 = new TextEncoder();

/** How long a device's `last_seen` may lag behind its last credential (`recordDevice`), in seconds. */
const DEVICE_SEEN_WINDOW = 3600;
/** How many devices `recordDevice` remembers before it forgets them all. */
const DEVICES_SEEN_CAP = 10_000;
type DeviceSeen = { base: string | null; kind: string | null; label: string | null; seen: number };
/** How often the cron's minute writes the devices `recordDevice` holds (flushDevices), in seconds, as keepCounts does. */
const KEEP_DEVICES_INTERVAL = 600;
/** How many devices `recordDevice` holds unwritten before it writes them at once. */
const PENDING_DEVICES_CAP = 500;
type PendingDevice = { workspace: string; sub: string; device: string; base: string | null; kind: string | null; label: string | null; firstSeen: number; lastSeen: number };

// ── the workspace lock (lock.ts): kept and carried, not trusted ─────────────────────────

export class DirectoryLocks {
  #db: DirectoryDb;
  #host: DirectoryHost;
  #lockSeen: Set<string>;
  /**
   * What `devices` says of each device that asked for a credential while this object lives (by workspace, sub and
   * device), so that one asking again within DEVICE_SEEN_WINDOW, saying nothing new, is not written: `last_seen` is
   * only read by the day (`devices`, the last 31 days), and a write on every credential held each answer of this
   * object behind the storage's output gate, a burst of them waiting seconds on each other's (2026-11-24).
   */
  #devicesSeen = new Map<string, DeviceSeen>();
  /**
   * What `recordDevice` has to write to `devices` and has not yet (by the same key as #devicesSeen): written together,
   * in one transaction, by flushDevices, so that a credential writes nothing. A burst of a person's endpoints asking
   * at once (each relay its own device) still waited seconds behind the output gate, one write each (2026-11-24). An
   * object restarted loses at most KEEP_DEVICES_INTERVAL of them, as keepCounts loses its counts: `last_seen` is only
   * read by the day, and a device asks again within the hour.
   */
  #pendingDevices = new Map<string, PendingDevice>();
  /** When flushDevices last wrote (null: not since this object started, or since a move). */
  #lastDevicesKeptAt: number | null = null;

  constructor(db: DirectoryDb, host: DirectoryHost, lockSeen: Set<string>) {
    this.#db = db;
    this.#host = host;
    this.#lockSeen = lockSeen;
  }

  /** The kept chain checked once a workspace while this object lives (#lockState): what it reads after is what checks out. */
  #lockChecked(workspace: string): void {
    if (this.#lockSeen.has(workspace)) return;
    this.#lockSeen.add(workspace);
    this.#lockState(workspace);
  }

  /**
   * The kept chain's state as a station takes it (null: none), what does not check out cut off with everything after
   * it: entries kept before the cloud checked them (until 2026-10-29), which every station refused, and every entry
   * after them with them (a workspace's new devices turned away for days). Its stations and members are told.
   */
  #lockState(workspace: string): LockState | null {
    let state: LockState | null = null;
    for (const r of this.#db.rows("SELECT seq, entry FROM lock_entries WHERE workspace = ? ORDER BY seq", workspace)) {
      try {
        const e = JSON.parse(r.entry as string) as Entry;
        state = state === null ? genesis(e) : apply(state, e, null);
      } catch (error) {
        this.#db.run("DELETE FROM lock_entries WHERE workspace = ? AND seq >= ?", workspace, r.seq);
        console.warn(`lock: ${workspace}'s kept lock cut back before entry ${String(r.seq)}, which no station takes: ${(error as Error).message}`);
        // Not from inside what is being told (a state frame reads the head).
        queueMicrotask(() => this.#host.changed(workspace, false, [], "lock"));
        break;
      }
    }
    return state;
  }

  lockHead(workspace: string): LockHead | null {
    this.#lockChecked(workspace);
    const last = this.#db.one("SELECT seq, hash FROM lock_entries WHERE workspace = ? ORDER BY seq DESC LIMIT 1", workspace);
    if (!last) return null;
    const first = this.#db.one("SELECT hash FROM lock_entries WHERE workspace = ? AND seq = 0", workspace);
    return { seq: last.seq as number, hash: last.hash as string, genesis: (first?.hash as string) ?? "" };
  }

  /** How many devices wait to be confirmed, of those the caller sees (all for owners and admins, their own for others). */
  lockRequestCount(workspace: string, sub: string, role: Role): number {
    return this.#lockRequestRows(workspace, sub, role).length;
  }

  /**
   * The devices waiting to be confirmed that the caller sees, oldest first: not past their time, and of one person's
   * devices with the same kind and name (the same browser on the same computer, its storage cleared; an app installed
   * again) only the latest.
   */
  #lockRequestRows(workspace: string, sub: string, role: Role): Record<string, unknown>[] {
    const rows = this.#db.rows(
      `SELECT r.base, r.sub, COALESCE(u.email, '') AS email, r.request, r.created_at FROM lock_requests r LEFT JOIN users u ON u.sub = r.sub
        WHERE r.workspace = ? AND (? OR r.sub = ?) AND r.created_at > ? ORDER BY r.created_at DESC, r.rowid DESC`,
      workspace, MANAGERS.includes(role) ? 1 : 0, sub, nowSeconds() - LOCK_REQUEST_TTL_SEC,
    );
    const seen = new Set<string>();
    return rows.filter((r) => {
      const { kind, label } = JSON.parse(r.request as string) as { kind: string; label: string };
      if (!label) return true;
      const same = JSON.stringify([r.sub, kind, label]);
      if (seen.has(same)) return false;
      seen.add(same);
      return true;
    }).reverse();
  }

  /** Whether a workspace is locked: it has a chain, not turned off. */
  locked(workspace: string): boolean {
    this.#lockChecked(workspace);
    const last = this.#db.one("SELECT entry FROM lock_entries WHERE workspace = ? ORDER BY seq DESC LIMIT 1", workspace);
    return last !== undefined && (JSON.parse(last.entry as string) as LockEntry).kind !== "disable";
  }

  /** Whether a workspace's chain moved to its people's logs (`moved {root}`, its last entry for good): whether it is on
   * is said there, never here, and `#locked` stays true. */
  moved(workspace: string): boolean {
    this.#lockChecked(workspace);
    const last = this.#db.one("SELECT entry FROM lock_entries WHERE workspace = ? ORDER BY seq DESC LIMIT 1", workspace);
    return last !== undefined && (JSON.parse(last.entry as string) as LockEntry).kind === "moved";
  }

  /** The entries after `after` of a chain of the workspace's turned off (its genesis' hash), none if none is kept. */
  lockTurnedOff(workspace: string, genesis: string, after: number): unknown[] {
    return this.#db.rows("SELECT entry FROM lock_turned_off WHERE workspace = ? AND genesis = ? AND seq > ? ORDER BY seq", workspace, genesis, after).map((r) => JSON.parse(r.entry as string));
  }

  lockAfter(workspace: string, after: number): unknown[] {
    this.#lockChecked(workspace);
    return this.#db.rows("SELECT entry FROM lock_entries WHERE workspace = ? AND seq > ? ORDER BY seq", workspace, after).map((r) => JSON.parse(r.entry as string));
  }

  /** The lock's head and its entries after `after`, for any member. */
  lock(sub: string, workspace: string, after: number): { head: LockHead | null; entries: unknown[] } {
    this.#db.role(sub, workspace);
    return { head: this.lockHead(workspace), entries: this.lockAfter(workspace, after) };
  }

  /**
   * Entries that follow the kept chain (those it has are skipped; one that disagrees is refused, with the rest). A
   * genesis starts a chain where there is none, or where the last one was turned off. Stations and members' devices
   * bring them; each is checked as a station checks it (signed by whom it may be), and one a station would refuse is
   * refused here, with the rest: kept, it would leave every entry after it refused at the stations. `fork`: what
   * another keeper took (a station of the lock, a device saying `keep`), kept by the rules' fork choice among all kept
   * (lock.ts `keepLockAt`): the chain gone by (`lock_entries`, what every reader reads) is their active chain, the rest
   * kept beside it (`lock_aside`, none in a record from before).
   */
  async appendLockInternal(workspace: string, raw: unknown, fork = false): Promise<LockHead | null> {
    const entries = (Array.isArray(raw) ? raw : []).map(asEntry);
    if (entries.length === 0 || entries.length > 256 || entries.some((e) => e === null || e.ws !== workspace)) fail(400, "invalid_lock_entries");
    // Nothing else runs on this object between the reads and the writes below (no await between them), so they are
    // one step. What is refused throws before anything is written.
    this.#lockChecked(workspace);
    const parse = (r: Record<string, unknown>) => JSON.parse(r.entry as string) as LockEntry;
    const kept = {
      entries: this.#db.rows("SELECT entry FROM lock_entries WHERE workspace = ? ORDER BY seq", workspace).map(parse),
      aside: this.#db.rows("SELECT entry FROM lock_aside WHERE workspace = ? ORDER BY rowid", workspace).map(parse),
    };
    let plan: ReturnType<typeof keepLockAt>;
    try {
      plan = keepLockAt(kept, entries as LockEntry[], nowSeconds(), fork);
    } catch (e) {
      if (e instanceof LockAppendRefused) fail(e.status, e.code);
      throw e;
    }
    const { restart, changed, moved, kept: now } = plan!;
    if (changed) {
      this.#db.ctx.storage.transactionSync(() => {
        if (restart) {
          // A chain turned off, kept for the stations that missed its end (lockTurnedOff).
          const genesisHash = this.#db.one("SELECT hash FROM lock_entries WHERE workspace = ? AND seq = 0", workspace)?.hash;
          if (typeof genesisHash === "string") this.#db.run("INSERT OR IGNORE INTO lock_turned_off (workspace, genesis, seq, entry) SELECT workspace, ?, seq, entry FROM lock_entries WHERE workspace = ?", genesisHash, workspace);
        }
        // (from where the chain now parts from the one kept: a branch that won replaces it from there)
        const hashes = kept.entries.map(entryHash);
        let from = 0;
        while (!restart && from < now.entries.length && from < hashes.length && entryHash(now.entries[from]!) === hashes[from]) from++;
        this.#db.run("DELETE FROM lock_entries WHERE workspace = ? AND seq >= ?", workspace, from);
        for (const e of now.entries.slice(from)) this.#db.run("INSERT INTO lock_entries (workspace, seq, hash, entry) VALUES (?, ?, ?, ?)", workspace, e.seq, entryHash(e), JSON.stringify(e));
        const aside = new Set(now.aside.map(entryHash));
        const had = new Set(kept.aside.map(entryHash));
        for (const h of had) if (!aside.has(h)) this.#db.run("DELETE FROM lock_aside WHERE workspace = ? AND hash = ?", workspace, h);
        for (const e of now.aside) if (!had.has(entryHash(e))) this.#db.run("INSERT INTO lock_aside (workspace, hash, entry) VALUES (?, ?, ?)", workspace, entryHash(e), JSON.stringify(e));
      });
      // (its lock alone moved on: said in the event, so the members' devices need not ask for the workspace again)
      if (moved) this.#host.changed(workspace, false, [], "lock");
    }
    return this.lockHead(workspace);
  }

  /**
   * A member's device coordinates workspace lock entries via linear CAS (`keep=false` default; `keep=true` legacy compat).
   * On 409 CAS conflicts (`lock_exists`, `lock_fork`, `lock_does_not_follow`), returns `{ refused, status, head, entries }`
   * so callers can verify locally and re-sign on top of the latest head in one round-trip.
   */
  async appendLock(
    sub: string,
    workspace: string,
    entries: unknown,
    keep = false,
  ): Promise<{ head: LockHead | null } | { refused: string; status: number; head: LockHead | null; entries: any[] }> {
    this.#db.role(sub, workspace);
    try {
      return { head: await this.appendLockInternal(workspace, entries, keep) };
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (CONFLICT_CODES.has(code)) {
        return { refused: code, status: 409, head: this.lockHead(workspace), entries: this.lockAfter(workspace, -1) };
      }
      throw error;
    }
  }

  /** Hash-committed moved-workspace statement bodies stored for `workspace` (optionally filtered by `hashes`). */
  lockBodiesForWorkspace(workspace: string, hashes?: string[]): unknown[] {
    if (hashes !== undefined) {
      const clean = [...new Set(hashes.filter((h) => HEX64.test(h)))].slice(0, BODIES_QUERY_MAX);
      if (clean.length === 0) return [];
      const placeholders = clean.map(() => "?").join(", ");
      return this.#db
        .rows(`SELECT body FROM lock_bodies WHERE workspace = ? AND hash IN (${placeholders}) ORDER BY rowid`, workspace, ...clean)
        .map((r) => JSON.parse(r.body as string));
    }
    return this.#db
      .rows("SELECT body FROM lock_bodies WHERE workspace = ? ORDER BY rowid", workspace)
      .map((r) => JSON.parse(r.body as string));
  }

  /** Reads committed statement bodies for a workspace member. */
  lockBodies(sub: string, workspace: string, hashes?: string[]): { bodies: unknown[] } {
    this.#db.role(sub, workspace);
    return { bodies: this.lockBodiesForWorkspace(workspace, hashes) };
  }

  /** Returns up to 8 valid member subs of `workspace` (always including `sub`) whose personal chains may commit bodies. */
  workspaceMemberSubs(sub: string, workspace: string, requested?: unknown): string[] {
    this.#db.role(sub, workspace);
    const out = [sub];
    if (!Array.isArray(requested)) return out;
    const members = new Set(this.#db.members(workspace));
    for (const candidate of requested) {
      if (typeof candidate !== "string" || candidate === sub || !members.has(candidate) || out.includes(candidate)) continue;
      out.push(candidate);
      if (out.length >= 8) break;
    }
    return out;
  }

  /**
   * Stores hash-committed moved-workspace statement bodies verified via `rules` (`bodyRefusal`) against member personal
   * chains fetched from `Account` DOs. Bodies are strictly scoped to `workspace` and pushed to workspace members and
   * stations once persisted.
   */
  putLockBodies(
    sub: string,
    workspace: string,
    rawBodies: unknown,
    chains: { sub: string; entries: PersonalEntry[] }[],
  ): { taken: number; hashes: string[]; refused: { hash: string | null; why: string }[] } {
    this.#db.role(sub, workspace);
    const list = Array.isArray(rawBodies) ? rawBodies : null;
    if (list === null || list.length === 0 || list.length > BODIES_BATCH_MAX) {
      fail(400, "invalid_lock_body");
    }
    const bodies = list!;
    const members = new Set(this.#db.members(workspace));
    const commitsByHash = new Map<string, { sub: string; genesis: string; chain: Entry[] }[]>();
    for (const item of chains) {
      if (!members.has(item.sub) || !Array.isArray(item.entries) || item.entries.length === 0) continue;
      let genesisHash: string;
      try {
        genesisHash = entryHash(item.entries[0] as unknown as LockEntry);
      } catch {
        continue;
      }
      const typed = item.entries as unknown as Entry[];
      for (const e of typed) {
        if (e.kind !== "ws" || typeof e.body?.h !== "string") continue;
        const list = commitsByHash.get(e.body.h) ?? [];
        list.push({ sub: item.sub, genesis: genesisHash, chain: typed });
        commitsByHash.set(e.body.h, list);
      }
    }

    const existing = new Set(
      this.#db.rows("SELECT hash FROM lock_bodies WHERE workspace = ?", workspace).map((r) => r.hash as string),
    );
    const refused: { hash: string | null; why: string }[] = [];
    const toInsert: { hash: string; sub: string; text: string }[] = [];
    const seenInBatch = new Set<string>();

    for (const b of bodies) {
      let text: string;
      try {
        text = canonical(b);
      } catch {
        refused.push({ hash: null, why: "a body is {ws, kind, …, salt}" });
        continue;
      }
      if (UTF8.encode(text).byteLength > BODY_MOST) {
        refused.push({ hash: null, why: "a body this long is no statement" });
        continue;
      }
      const h = bodyHash(b);
      if (h === null) {
        refused.push({ hash: null, why: "a body is {ws, kind, …, salt}" });
        continue;
      }
      if (existing.has(h) || seenInBatch.has(h)) continue;
      const commits = commitsByHash.get(h) ?? [];
      const why = bodyRefusal(workspace, b, commits.map((c) => ({ genesis: c.genesis, chain: c.chain })));
      if (why !== null) {
        refused.push({ hash: h, why });
        continue;
      }
      if (existing.size + toInsert.length >= BODIES_PER_WORKSPACE_MAX) {
        refused.push({ hash: h, why: "too many bodies kept for this workspace" });
        continue;
      }
      seenInBatch.add(h);
      toInsert.push({ hash: h, sub: commits[0]!.sub, text });
    }

    if (toInsert.length > 0) {
      this.#db.ctx.storage.transactionSync(() => {
        for (const item of toInsert) {
          this.#db.run(
            "INSERT OR IGNORE INTO lock_bodies (workspace, hash, sub, body) VALUES (?, ?, ?, ?)",
            workspace,
            item.hash,
            item.sub,
            item.text,
          );
        }
      });
      const hashes = toInsert.map((i) => i.hash);
      this.#host.tell(this.#db.members(workspace), { type: "lock_bodies", workspace, hashes });
      this.#host.tellWorkspaceStations(workspace, { type: "lock_bodies", workspace, hashes });
    }
    return { taken: toInsert.length, hashes: toInsert.map((i) => i.hash), refused };
  }

  /**
   * Records a personal lock head update for `sub` and notifies every station in every workspace `sub` belongs to
   * (plus any primary-mode `/v1/events` sockets for `sub`).
   */
  personalLockChanged(sub: string, head: LockHead | null): void {
    if (head === null) {
      this.#db.run("DELETE FROM person_lock_heads WHERE sub = ?", sub);
    } else {
      this.#db.run(
        "INSERT INTO person_lock_heads (sub, genesis, seq, hash) VALUES (?, ?, ?, ?) ON CONFLICT (sub) DO UPDATE SET genesis = excluded.genesis, seq = excluded.seq, hash = excluded.hash",
        sub,
        head.genesis,
        head.seq,
        head.hash,
      );
    }
    if (sockets.where(this.#db.env) === "primary") {
      this.#host.sendPrimaryAccount(sub, { type: "personal_lock", head });
    }
    const stations = this.#db
      .rows(
        "SELECT DISTINCT s.station FROM station_members s JOIN members m ON m.workspace = s.workspace WHERE m.sub = ?",
        sub,
      )
      .map((r) => r.station as string);
    if (stations.length === 0) return;
    const frame = JSON.stringify({ type: "person_lock", sub, head });
    for (const station of stations) {
      this.#host.deliver("station", station, { frames: [frame] });
      for (const ws of this.#host.presence(station)) {
        try {
          ws.send(frame);
        } catch {
          // Closing already; station syncs on reconnect.
        }
      }
    }
  }

  /** Indexed personal lock heads for members of `workspace`, plus members with no indexed row yet (pre-Wave-1 fallback). */
  personLockHeads(workspace: string): { heads: Record<string, LockHead>; missing: string[] } {
    const members = this.#db.members(workspace);
    const heads: Record<string, LockHead> = {};
    const indexed = new Set<string>();
    for (const r of this.#db.rows(
      "SELECT p.sub, p.genesis, p.seq, p.hash FROM person_lock_heads p JOIN members m ON m.sub = p.sub WHERE m.workspace = ?",
      workspace,
    )) {
      const sub = r.sub as string;
      indexed.add(sub);
      heads[sub] = { genesis: r.genesis as string, seq: r.seq as number, hash: r.hash as string };
    }
    const missing = members.filter((m) => !indexed.has(m));
    return { heads, missing };
  }

  /** Whether `station` is enrolled in a workspace (or specifically `workspace`) where `sub` is a member. */
  stationSeesSub(station: string, sub: string, workspace?: string): boolean {
    if (workspace !== undefined) {
      return !!this.#db.one(
        "SELECT 1 AS x FROM station_members s JOIN members m ON m.workspace = s.workspace WHERE s.station = ? AND s.workspace = ? AND m.sub = ?",
        station,
        workspace,
        sub,
      );
    }
    return !!this.#db.one(
      "SELECT 1 AS x FROM station_members s JOIN members m ON m.workspace = s.workspace WHERE s.station = ? AND m.sub = ?",
      station,
      sub,
    );
  }

  /** The owner lets the kept lock go (its signers lost: each station is reset on its own machine). */
  clearLock(sub: string, workspace: string): void {
    this.#db.role(sub, workspace, ["owner"]);
    this.#db.run("DELETE FROM lock_entries WHERE workspace = ?", workspace);
    this.#db.run("DELETE FROM lock_aside WHERE workspace = ?", workspace);
    // Tell lock-only: `appendLockInternal` updates no `told` row, so a full view diff sees `lock: null` against a stale
    // pre-lock `told` view and emits a no-op rev, leaving clients' cached `lock` stale.
    this.#host.changed(workspace, false, [], "lock");
  }

  /** A device asked for a credential: kept for the owner to check when the lock is turned on, written later
   * (flushDevices). The relays it is told with the credential. */
  recordDevice(sub: string, workspace: string, device: string, said: { base?: string; kind?: string; label?: string }): ReturnType<typeof relays> {
    const now = nowSeconds();
    const key = `${workspace}\n${sub}\n${device}`;
    const pending = this.#pendingDevices.get(key);
    // (what waits to be written is read before what is kept: #devicesSeen may have forgotten it)
    const prev = this.#devicesSeen.get(key) ?? (pending ? { base: pending.base, kind: pending.kind, label: pending.label, seen: pending.lastSeen } : this.#deviceKept(workspace, sub, device));
    const next = { base: said.base ?? prev?.base ?? null, kind: said.kind ?? prev?.kind ?? null, label: said.label ?? prev?.label ?? null };
    const same = prev !== undefined && prev.base === next.base && prev.kind === next.kind && prev.label === next.label;
    if (same && now >= prev.seen && now - prev.seen < DEVICE_SEEN_WINDOW) {
      this.#noteDeviceSeen(key, prev);
    } else {
      this.#pendingDevices.set(key, { workspace, sub, device, ...next, firstSeen: pending?.firstSeen ?? now, lastSeen: now });
      this.#noteDeviceSeen(key, { ...next, seen: now });
      if (this.#pendingDevices.size >= PENDING_DEVICES_CAP) this.flushDevices(true);
    }
    return relays(this.#db.relays(this.#host.meshRelays()), true);
  }

  /**
   * The devices `recordDevice` holds written, in one transaction: by what reads them (`devices`, a move's export,
   * `force`), and by the cron's minute (tellAdmins) once KEEP_DEVICES_INTERVAL passed. Forgotten only once written.
   */
  flushDevices(force = false): void {
    if (this.#pendingDevices.size === 0) return;
    const now = nowSeconds();
    if (!force && this.#lastDevicesKeptAt !== null && now >= this.#lastDevicesKeptAt && now - this.#lastDevicesKeptAt < KEEP_DEVICES_INTERVAL) return;
    this.#db.ctx.storage.transactionSync(() => {
      for (const d of this.#pendingDevices.values()) {
        this.#db.run(
          `INSERT INTO devices (workspace, sub, device, base, kind, label, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (workspace, sub, device) DO UPDATE SET base = COALESCE(excluded.base, base), kind = COALESCE(excluded.kind, kind), label = COALESCE(excluded.label, label), last_seen = excluded.last_seen`,
          d.workspace, d.sub, d.device, d.base, d.kind, d.label, d.firstSeen, d.lastSeen,
        );
      }
    });
    this.#pendingDevices.clear();
    this.#lastDevicesKeptAt = now;
  }

  /** How many devices wait to be written (the tests'). */
  pendingDevicesCount(): number {
    return this.#pendingDevices.size;
  }

  /** What `devices` keeps of a device, as `recordDevice` remembers it. */
  #deviceKept(workspace: string, sub: string, device: string): DeviceSeen | undefined {
    const row = this.#db.one("SELECT base, kind, label, last_seen FROM devices WHERE workspace = ? AND sub = ? AND device = ?", workspace, sub, device);
    if (!row) return undefined;
    return { base: (row.base as string | null) ?? null, kind: (row.kind as string | null) ?? null, label: (row.label as string | null) ?? null, seen: row.last_seen as number };
  }

  #noteDeviceSeen(key: string, seen: DeviceSeen): void {
    if (!this.#devicesSeen.has(key) && this.#devicesSeen.size >= DEVICES_SEEN_CAP) this.#devicesSeen.clear();
    this.#devicesSeen.set(key, seen);
  }

  /**
   * What `recordDevice` remembers and holds unwritten forgotten: of one workspace (gone), of one account (deleted), or
   * all (`devices` replaced by a move), so nothing written later brings back a row taken out.
   */
  resetDevicesSeen(of?: { workspace: string } | { sub: string }): void {
    if (of === undefined) {
      this.#devicesSeen.clear();
      this.#pendingDevices.clear();
      this.#lastDevicesKeptAt = null;
      return;
    }
    const gone = "workspace" in of ? (key: string) => key.startsWith(`${of.workspace}\n`) : (key: string) => key.split("\n")[1] === of.sub;
    for (const map of [this.#devicesSeen, this.#pendingDevices]) for (const key of map.keys()) if (gone(key)) map.delete(key);
  }

  /** The devices that asked for credentials in the workspace in the last 31 days: its owners and admins see everyone's
   * (what turning the lock on lists, when each was last used), a member their own. */
  devices(sub: string, workspace: string): { devices: DeviceView[] } {
    const manages = MANAGERS.includes(this.#db.role(sub, workspace));
    this.flushDevices(true);
    const devices = this.#db.rows(
      `SELECT d.sub, COALESCE(u.email, '') AS email, d.device, d.base, d.kind, d.label, d.first_seen, d.last_seen FROM devices d LEFT JOIN users u ON u.sub = d.sub
        WHERE d.workspace = ? AND d.last_seen >= ? AND d.sub IN (SELECT sub FROM members WHERE workspace = ?) AND (? OR d.sub = ?) ORDER BY d.sub, d.last_seen DESC`,
      workspace, nowSeconds() - 31 * 86400, workspace, manages ? 1 : 0, sub,
    ) as unknown as DeviceView[];
    return { devices };
  }

  /** A member's new device asks to be confirmed into the lock: its owners and admins, and the member's other devices, are told. */
  async requestLock(sub: string, workspace: string, input: Record<string, unknown>): Promise<LockRequestView> {
    this.#db.role(sub, workspace);
    const base = typeof input.base === "string" && /^[0-9a-f]{64}$/.test(input.base) ? input.base : fail(400, "invalid_device");
    const kind = input.kind === "app" || input.kind === "web" ? input.kind : fail(400, "invalid_kind");
    const label = typeof input.label === "string" ? input.label.slice(0, 120) : "";
    const sign_key = typeof input.sign_key === "string" && input.sign_key.length <= 200 ? input.sign_key : null;
    const endpoints = Array.isArray(input.endpoints) ? input.endpoints.filter((e): e is string => typeof e === "string" && /^[0-9a-f]{64}$/.test(e)).slice(0, 16) : [];
    const code = await shortCode(base);
    const request = { kind, label, sign_key, endpoints };
    // Asked again, it waits anew; those past their time, and the person's others it now stands for (the same kind and
    // name: see #lockRequestRows), go.
    this.#db.run("DELETE FROM lock_requests WHERE workspace = ? AND created_at <= ?", workspace, nowSeconds() - LOCK_REQUEST_TTL_SEC);
    if (label) {
      this.#db.run("DELETE FROM lock_requests WHERE workspace = ? AND sub = ? AND base != ? AND json_extract(request, '$.kind') = ? AND json_extract(request, '$.label') = ?", workspace, sub, base, kind, label);
    }
    this.#db.run(
      "INSERT INTO lock_requests (workspace, base, sub, request, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (workspace, base) DO UPDATE SET sub = excluded.sub, request = excluded.request, created_at = excluded.created_at",
      workspace, base, sub, JSON.stringify(request), nowSeconds(),
    );
    // (its requests alone changed: said in the event, so a device of today, which shows none, asks for nothing)
    this.#host.changed(workspace, false, [], "requests");
    return { base, sub, email: (this.#db.one("SELECT email FROM users WHERE sub = ?", sub)?.email as string) ?? "", ...request, code, created_at: nowSeconds() };
  }

  /** Devices waiting to be confirmed: all of them for owners and admins, a member's own for a member. */
  async lockRequests(sub: string, workspace: string): Promise<{ requests: LockRequestView[] }> {
    const rows = this.#lockRequestRows(workspace, sub, this.#db.role(sub, workspace));
    const requests = await Promise.all(rows.map(async (r) => ({ base: r.base as string, sub: r.sub as string, email: r.email as string, ...(JSON.parse(r.request as string) as { kind: string; label: string; sign_key: string | null; endpoints: string[] }), code: await shortCode(r.base as string), created_at: r.created_at as number })));
    return { requests };
  }

  /** A request answered (confirmed or turned down): gone from the list. Its member's own, or an owner's or admin's. */
  dropLockRequest(sub: string, workspace: string, base: string): void {
    const role = this.#db.role(sub, workspace);
    const row = this.#db.one("SELECT sub FROM lock_requests WHERE workspace = ? AND base = ?", workspace, base);
    if (!row) return;
    if (row.sub !== sub && !MANAGERS.includes(role)) fail(403, "forbidden");
    this.#db.run("DELETE FROM lock_requests WHERE workspace = ? AND base = ?", workspace, base);
    // (its requests alone changed: said in the event, so a device of today, which shows none, asks for nothing)
    this.#host.changed(workspace, false, [], "requests");
  }
}
