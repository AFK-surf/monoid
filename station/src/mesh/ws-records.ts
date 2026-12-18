// A workspace's structured records (shared/ws-records.ts: the 远程 page's folders and bookmarks first), kept by every
// full station of it in `<data>/mesh/ws-records.db`, a SQLite file of its own (WAL): apart from `stillfail.db`, so its
// writes never wait on the sessions' and its schema moves on its own. The Pion station opens the same file with the
// same statements (pion/station-host/host_mesh/src/ws_records_store.pion), so a handover either way reads on.
//
// Stations bring each other level row by row (`wsRecords.digest` / `.get` / `.put` over `stillfail/station/1`,
// followRecords; the hub's `records` state where the hub serves it, hub-sync.ts), each keeping the row that wins
// (shared/ws-records.ts `recordWins`), a change here counted by the workspace's `rev` so a device reads only what came
// after what it holds (`GET /ws-records?sinceRev=`) as it is told (`wsRecords`, `{workspace, rev}`).
//
// A station that only runs tasks (a rig) keeps none: no device reaches it.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Cloud } from "../cloud/state.ts";
import { meshDir } from "../cloud/state.ts";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import {
  WS_RECORDS_READ_MOST, type WsRecordRow, type WsRecordWire, isObj, recordFromWire, recordKey, recordOps, recordSeen, recordWins,
} from "../../../shared/ws-records.ts";
import type { PeerCall } from "./bus.ts";
import { peerSyncUnavailable } from "./peer.ts";

/// The statements that make the file, the same text on both stations.
export const WS_RECORDS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ws_records (
  ws TEXT NOT NULL,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  owner TEXT NOT NULL,
  id TEXT NOT NULL,
  rank TEXT NOT NULL DEFAULT '',
  body_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  rev INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (ws, kind, scope, owner, id)
) WITHOUT ROWID`,
  "CREATE INDEX IF NOT EXISTS ws_records_ws_rev ON ws_records(ws, rev)",
  "CREATE INDEX IF NOT EXISTS ws_records_ws_lookup ON ws_records(ws, kind, scope, owner, deleted_at, rank)",
];
export const WS_RECORDS_VERSION = 1;

type Raw = { kind: string; scope: string; owner: string; id: string; rank: string; body_json: string; updated_at: number; updated_by: string; rev: number; deleted_at: number | null };

const wireOf = (r: Raw): WsRecordWire => ({
  kind: r.kind, scope: r.scope as WsRecordWire["scope"], owner: r.owner, id: r.id, rank: r.rank, bodyJson: r.body_json,
  updatedAt: Number(r.updated_at), updatedBy: r.updated_by, deletedAt: r.deleted_at === null ? null : Number(r.deleted_at),
});

/// A row as a device is given it: its body an object.
export function rowOf(w: WsRecordWire): WsRecordRow {
  let body: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(w.bodyJson);
    if (isObj(parsed)) body = parsed;
  } catch {}
  return { kind: w.kind, scope: w.scope, owner: w.owner, id: w.id, rank: w.rank, body, updatedAt: w.updatedAt, updatedBy: w.updatedBy, ...(w.deletedAt !== null ? { deletedAt: w.deletedAt } : {}) };
}

/// One digest line: `[kind, scope, owner, id, updatedAt, updatedBy, deleted]`.
export type DigestLine = [string, string, string, string, number, string, boolean];

export class WsRecords {
  readonly #path: string;
  #db: DatabaseSync | null = null;
  readonly #me: () => string;
  readonly #told = new Set<(ws: string, rev: number) => void>();

  /// Nothing is opened yet: the file is opened (its directory made) as it is first read or written, so a station whose
  /// file cannot be opened is refused that and nothing else (the mesh starts as ever).
  constructor(path: string, me: () => string) {
    this.#path = path;
    this.#me = me;
  }

  /// The file, open.
  get db(): DatabaseSync {
    if (this.#db !== null) return this.#db;
    mkdirSync(dirname(this.#path), { recursive: true }); // sync: once, as the file is first used
    const db = new DatabaseSync(this.#path, { timeout: 5000 }); // sync: once, as the file is first used
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      db.exec("PRAGMA busy_timeout = 5000");
      const version = Number((db.prepare("PRAGMA user_version").get() as any)?.user_version ?? 0);
      if (version < WS_RECORDS_VERSION) {
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const s of WS_RECORDS_SCHEMA) db.exec(s);
          db.exec(`PRAGMA user_version = ${WS_RECORDS_VERSION}`);
          db.exec("COMMIT");
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      }
    } catch (e) {
      db.close();
      throw e;
    }
    this.#db = db;
    return db;
  }

  close(): void {
    this.#db?.close();
    this.#db = null;
  }

  /// Told each time rows of a workspace changed here, with its new rev.
  listen(f: (ws: string, rev: number) => void): () => void {
    this.#told.add(f);
    return () => void this.#told.delete(f);
  }

  #tell(ws: string, rev: number): void {
    for (const f of [...this.#told]) {
      try {
        f(ws, rev);
      } catch (e) {
        log.warn("mesh", "a ws-records listener failed", { error: (e as Error).message });
      }
    }
  }

  /// The workspace's rev: what the last change here was counted.
  rev(ws: string): number {
    return Number((this.db.prepare("SELECT MAX(rev) AS rev FROM ws_records WHERE ws = ?").get(ws) as any)?.rev ?? 0);
  }

  #get(ws: string, kind: string, scope: string, owner: string, id: string): Raw | null {
    return (this.db.prepare("SELECT kind, scope, owner, id, rank, body_json, updated_at, updated_by, rev, deleted_at FROM ws_records WHERE ws = ? AND kind = ? AND scope = ? AND owner = ? AND id = ?").get(ws, kind, scope, owner, id) as Raw | undefined) ?? null;
  }

  #put(ws: string, w: WsRecordWire, rev: number): void {
    this.db.prepare(
      "INSERT INTO ws_records (ws, kind, scope, owner, id, rank, body_json, updated_at, updated_by, rev, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (ws, kind, scope, owner, id) DO UPDATE SET rank = excluded.rank, body_json = excluded.body_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by, rev = excluded.rev, deleted_at = excluded.deleted_at",
    ).run(ws, w.kind, w.scope, w.owner, w.id, w.rank, w.bodyJson, w.updatedAt, w.updatedBy, rev, w.deletedAt);
  }

  #tx<T>(f: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = f();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw e;
    }
  }

  /// Rows another station gave, each kept where it wins (one transaction): how many changed.
  merge(ws: string, rows: unknown[]): number {
    const taken: WsRecordWire[] = [];
    for (const raw of rows) {
      const w = recordFromWire(raw);
      if (w !== null) taken.push(w);
    }
    if (taken.length === 0) return 0;
    const [changed, rev] = this.#tx(() => {
      let rev = this.rev(ws);
      let changed = 0;
      for (const w of taken) {
        const cur = this.#get(ws, w.kind, w.scope, w.owner, w.id);
        if (cur !== null && !recordWins(w, { updatedAt: Number(cur.updated_at), updatedBy: cur.updated_by })) continue;
        this.#put(ws, w, ++rev);
        changed++;
      }
      return [changed, rev] as const;
    });
    if (changed > 0) this.#tell(ws, rev);
    return changed;
  }

  /// A member's batch (`POST /ws-records/batch`), checked whole first (shared/ws-records.ts `recordOps`), written in one
  /// transaction, each row made the newest whatever this machine's clock says: the rows as kept now.
  batch(ws: string, owner: string, body: unknown): { rev: number; rows: WsRecordRow[] } {
    const ops = recordOps(body, owner);
    const me = this.#me();
    const now = wall.now();
    const [rows, rev] = this.#tx(() => {
      let rev = this.rev(ws);
      const out: WsRecordWire[] = [];
      for (const op of ops) {
        const { kind, scope, owner: o, id } = op.target;
        const cur = this.#get(ws, kind, scope, o, id);
        const floor = cur === null ? 0 : Number(cur.updated_at) + 1;
        const at = Math.max(now, floor);
        const w: WsRecordWire = op.bodyJson === null
          ? { kind, scope, owner: o, id, rank: "", bodyJson: "{}", updatedAt: at, updatedBy: me, deletedAt: at }
          : { kind, scope, owner: o, id, rank: op.rank, bodyJson: op.bodyJson, updatedAt: at, updatedBy: me, deletedAt: null };
        this.#put(ws, w, ++rev);
        out.push(w);
      }
      return [out, rev] as const;
    });
    if (rows.length > 0) this.#tell(ws, rev);
    return { rev, rows: rows.map(rowOf) };
  }

  /// What a person reads of `ws` (`GET /ws-records`): the team's rows and their own, of `kinds`; live ones, or with
  /// `sinceRev` every one changed after it (deletions too). Bounded by WS_RECORDS_READ_MOST rows read (one more asked
  /// to know whether there are): a page cut there says `more`, and of changes its last row's rev, read on from it,
  /// whatever of it the person may see (a page of others' own rows says none of them, and more all the same); the last
  /// page says `more: false`, so a core tells a station that says it apart from one from before that says neither.
  read(ws: string, viewer: string, kinds: string[], sinceRev: number | null): { rev: number; viewer: string; rows: WsRecordRow[]; more: boolean } {
    let rev = this.rev(ws);
    const rows: WsRecordRow[] = [];
    let more = false;
    if (kinds.length > 0) {
      const marks = kinds.map(() => "?").join(", ");
      const asked = WS_RECORDS_READ_MOST + 1;
      let raws = (sinceRev === null
        ? this.db.prepare(`SELECT kind, scope, owner, id, rank, body_json, updated_at, updated_by, rev, deleted_at FROM ws_records WHERE ws = ? AND kind IN (${marks}) AND ((scope = 'team' AND owner = '') OR (scope = 'personal' AND owner = ?)) AND deleted_at IS NULL ORDER BY kind, scope, rank, id LIMIT ${asked}`).all(ws, ...kinds, viewer)
        : this.db.prepare(`SELECT kind, scope, owner, id, rank, body_json, updated_at, updated_by, rev, deleted_at FROM ws_records WHERE ws = ? AND rev > ? ORDER BY rev LIMIT ${asked}`).all(ws, sinceRev)) as Raw[];
      if (raws.length > WS_RECORDS_READ_MOST) {
        more = true;
        raws = raws.slice(0, WS_RECORDS_READ_MOST);
        // (a page of changes cut at the limit: read on from its last, never from the workspace's rev, or what is past it is never read)
        if (sinceRev !== null) rev = Number(raws[raws.length - 1]!.rev);
      }
      for (const r of raws) {
        if (!kinds.includes(r.kind) || !recordSeen(r, viewer)) continue;
        rows.push(rowOf(wireOf(r)));
      }
    }
    return { rev, viewer, rows, more };
  }

  /// Every row of `ws` said in short (`wsRecords.digest`): what another station compares with what it keeps.
  digest(ws: string): DigestLine[] {
    return (this.db.prepare(`SELECT kind, scope, owner, id, updated_at, updated_by, deleted_at FROM ws_records WHERE ws = ? ORDER BY kind, scope, owner, id LIMIT ${WS_RECORDS_READ_MOST * 4}`).all(ws) as Raw[])
      .map((r) => [r.kind, r.scope, r.owner, r.id, Number(r.updated_at), r.updated_by, r.deleted_at !== null]);
  }

  /// The rows of `ws` asked by key (`wsRecords.get`), as kept; at most 200 KiB of them.
  rows(ws: string, keys: unknown[]): WsRecordWire[] {
    const out: WsRecordWire[] = [];
    let bytes = 0;
    for (const k of keys.slice(0, WS_RECORDS_READ_MOST)) {
      if (!Array.isArray(k) || k.length !== 4 || !k.every((p) => typeof p === "string")) continue;
      const r = this.#get(ws, k[0], k[1], k[2], k[3]);
      if (r === null) continue;
      bytes += r.body_json.length + 256;
      if (bytes > 200 * 1024) break;
      out.push(wireOf(r));
    }
    return out;
  }

  /// Every row of `ws` as kept (the hub's mirror compares them), bounded.
  all(ws: string): WsRecordWire[] {
    return (this.db.prepare(`SELECT kind, scope, owner, id, rank, body_json, updated_at, updated_by, rev, deleted_at FROM ws_records WHERE ws = ? ORDER BY kind, scope, owner, id LIMIT ${WS_RECORDS_READ_MOST * 4}`).all(ws) as Raw[]).map(wireOf);
  }
}

const kept = new WeakMap<Cloud, WsRecords>();
/// The records this station keeps (one file for its data directory).
export function wsRecordsOf(cloud: Cloud): WsRecords {
  let r = kept.get(cloud);
  if (r === undefined) kept.set(cloud, (r = new WsRecords(join(meshDir(cloud.data), "ws-records.db"), () => cloud.state?.station ?? "")));
  return r;
}

// ── between the workspace's stations ──

/// A peer's `wsRecords.*` request in `workspace` (the transport checked the peer is a full station of it).
export function answerRecords(records: WsRecords, request: any, workspace: string): unknown {
  switch (request?.method) {
    case "wsRecords.digest":
      return { rows: records.digest(workspace) };
    case "wsRecords.get":
      return { rows: records.rows(workspace, Array.isArray(request?.keys) ? request.keys : []) };
    case "wsRecords.put": {
      const rows = Array.isArray(request?.rows) ? request.rows.slice(0, WS_RECORDS_READ_MOST) : [];
      return { changed: records.merge(workspace, rows) };
    }
  }
  throw new Error("unknown wsRecords method");
}

/// Of two digests, the keys whose row in `a` wins over `b`'s.
export function newerKeys(a: DigestLine[], b: DigestLine[]): [string, string, string, string][] {
  const theirs = new Map<string, DigestLine>();
  for (const l of b) theirs.set(recordKey(l[0], l[1], l[2], l[3]), l);
  const out: [string, string, string, string][] = [];
  for (const l of a) {
    const t = theirs.get(recordKey(l[0], l[1], l[2], l[3]));
    if (t === undefined || recordWins({ updatedAt: l[4], updatedBy: l[5] }, { updatedAt: t[4], updatedBy: t[5] })) out.push([l[0], l[1], l[2], l[3]]);
  }
  return out;
}

const digestOf = (raw: unknown): DigestLine[] =>
  (Array.isArray(raw) ? raw : []).filter((l): l is DigestLine =>
    Array.isArray(l) && l.length === 7 && typeof l[0] === "string" && typeof l[1] === "string" && typeof l[2] === "string" && typeof l[3] === "string" && Number.isSafeInteger(l[4]) && typeof l[5] === "string" && typeof l[6] === "boolean");

/// Brings one peer and this station level in `ws`: its newer rows taken, this station's newer ones given. Returns the
/// rev it was brought level at.
export async function levelRecords(records: WsRecords, call: PeerCall, peer: string, ws: string, home: boolean): Promise<number> {
  const at = records.rev(ws);
  const w = home ? null : ws;
  const got: any = await call(peer, w, { method: "wsRecords.digest" });
  const theirs = digestOf(got?.rows);
  const mine = records.digest(ws);
  // (a peer gives at most 200 KiB of rows an answer: what it gave is taken off what is wanted and the rest asked again,
  // till none is left or an answer brings none of them)
  let want = newerKeys(theirs, mine);
  while (want.length > 0) {
    const got: any = await call(peer, w, { method: "wsRecords.get", keys: want.slice(0, 500) });
    const rows: unknown[] = Array.isArray(got?.rows) ? got.rows : [];
    records.merge(ws, rows);
    const came = new Set(rows.flatMap((r) => {
      const x = recordFromWire(r);
      return x === null ? [] : [recordKey(x.kind, x.scope, x.owner, x.id)];
    }));
    const left = want.filter((k) => !came.has(recordKey(k[0], k[1], k[2], k[3])));
    if (left.length === want.length) break;
    want = left;
  }
  // (and given as many as 200 KiB at a time, the same way)
  let give = newerKeys(mine, theirs);
  while (give.length > 0) {
    const rows = records.rows(ws, give.slice(0, 500));
    if (rows.length === 0) break;
    await call(peer, w, { method: "wsRecords.put", rows });
    const went = new Set(rows.map((r) => recordKey(r.kind, r.scope, r.owner, r.id)));
    give = give.filter((k) => !went.has(recordKey(k[0], k[1], k[2], k[3])));
  }
  return at;
}

const RETRY_MS = 5_000;
const RETRY_MOST_MS = 10 * 60_000;
/// A station from before the records, or one refusing them: nothing to bring level with it.
const before = (e: unknown) => peerSyncUnavailable(e, true);

/// Whenever rows change here, or a roster comes, each full station of the workspace is brought level with this one;
/// one that could not be is tried again with a backoff (as station-marks.ts `followMarks`). `skipWorkspace`: where the
/// hub keeps them level instead (hub-sync.ts, a hub that serves `records`).
export function followRecords(records: WsRecords, cloud: Cloud, call: PeerCall, after: (ms: number, f: () => void) => () => void = wall.after, skipWorkspace?: (workspace: string) => boolean, watchHub?: (f: () => void) => () => void): () => void {
  const levelAt = new Map<string, number>();
  const going = new Map<string, number>();
  const again = new Set<string>();
  const retries = new Map<string, { wait: number; due: boolean; cancel: () => void }>();
  let stopped = false;
  let unread = false;
  const bring = (peer: string, ws: string, home: boolean) => {
    const key = `${ws}|${peer}`;
    let at: number;
    try {
      at = records.rev(ws);
    } catch (e) {
      // (the file not opened here: nothing to bring level, said once; the mesh goes on)
      if (!unread) log.warn("mesh", "the workspace's records could not be read", { error: (e as Error).message });
      unread = true;
      return;
    }
    const retry = retries.get(key);
    const sentAt = going.get(key);
    if (sentAt !== undefined) {
      if (sentAt !== at) again.add(key);
      return;
    }
    if (levelAt.get(key) === at || (retry !== undefined && !retry.due)) return;
    going.set(key, at);
    levelRecords(records, call, peer, ws, home).then(
      (synced) => {
        // (what came from the peer moved the rev on: the peer has it, so it is level at that)
        levelAt.set(key, synced === at ? records.rev(ws) : synced);
        retries.delete(key);
      },
      (e) => {
        again.delete(key);
        if (before(e)) {
          levelAt.set(key, at);
          retries.delete(key);
          return;
        }
        log.info("mesh", "a station's records were not brought level", { peer: peer.slice(0, 12), workspace: ws, error: (e as Error).message });
        if (stopped) return;
        const wait = retry === undefined ? RETRY_MS : Math.min(retry.wait * 2, RETRY_MOST_MS);
        const next = { wait, due: false, cancel: () => {} };
        next.cancel = after(wait, () => { // timer: a retry after a failure, with a backoff
          next.due = true;
          look();
        });
        retries.set(key, next);
      },
    ).finally(() => {
      going.delete(key);
      if (again.delete(key)) levelAt.delete(key);
      if (!stopped) look();
    });
  };
  const look = () => {
    const st = cloud.state;
    if (stopped || !st || !cloud.peersCurrent || st.rig !== undefined) return;
    for (const m of cloud.fullMemberships()) {
      if (skipWorkspace?.(m.workspace)) continue;
      for (const p of m.peers) if (typeof p?.id === "string" && p.id !== st.station && p.rig === undefined) bring(p.id, m.workspace, m.home);
    }
  };
  look();
  const unlistenCloud = cloud.listen(look);
  const unlistenRecords = records.listen(() => look());
  const unlistenHub = watchHub?.(() => {
    levelAt.clear();
    again.clear();
    look();
  });
  return () => {
    stopped = true;
    unlistenCloud();
    unlistenRecords();
    unlistenHub?.();
    for (const r of retries.values()) r.cancel();
    retries.clear();
  };
}

// ── to the members' devices ──

export type Tell = (event: string, data: unknown, of: string, to: { workspace: string }) => void;

/// Tells each change of a workspace's rows to its devices (`wsRecords`, `{workspace, rev}`): they read
/// `GET /ws-records?sinceRev=` again.
export function tellRecords(records: WsRecords, tell: Tell): () => void {
  return records.listen((ws, rev) => tell("wsRecords", { workspace: ws, rev }, `wsRecords\0${ws}`, { workspace: ws }));
}
