// Offline trust snapshot (<data>/rescue/trust.json + .bak), domain-separated rescue identity binding
// (<data>/rescue/node_id signed by station_key), and verified peer rescue cache (<data>/rescue/peers.json).
//
// Synced 1:1 with `pion/station-main/packages/station_cloud/src/rescue_trust.pion` and consumed offline
// by `station/native/rescue` (`stillfail-rescue`).
import { createPublicKey, randomBytes, verify as edVerify } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { StationKey } from "../cloud/key.ts";
import type { Cloud } from "../cloud/state.ts";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { onRelaysChanged, oursOff } from "../mesh/relays.ts";
import { offRelays, sameUrl, type Ways, waysOf, workspaceRelays } from "../mesh/ways.ts";

/// Domain-separated binding prefix signed by the station's `<data>/mesh/secret.key`:
/// `"stillfail-rescue-bind-v1\0" || stationId || rescueId`.
export const RESCUE_BIND_PREFIX = "stillfail-rescue-bind-v1\0";
export const RESCUE_TRUST_VERSION = 1;
export const RESCUE_TRUST_DEBOUNCE_MS = 1000;

// SubjectPublicKeyInfo (SPKI) DER prefix for a raw 32-byte Ed25519 public key.
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

export type RescueWorkspaceTrust = {
  id: string;
  rig: boolean;
  safeMode: boolean;
  allowedPeers: string[];
  relays: string[];
  disabledRelays: string[];
};

export type RescueTrustSnapshot = {
  v: 1;
  updatedAt: number;
  stationId: string;
  workspaces: RescueWorkspaceTrust[];
  oursOff: boolean;
};

export type RescueBinding = {
  rescueId: string;
  rescueBindSig: string;
};

export type RescuePeerEntry = {
  stationId: string;
  name: string;
  rescueId: string;
  rescueBindSig: string;
  relays: string[];
  disabledRelays: string[];
  updatedAt: number;
};

export const rescueDir = (data: string) => join(data, "rescue");
export const rescueNodeIdPath = (data: string) => join(rescueDir(data), "node_id");
export const rescueTrustPath = (data: string) => join(rescueDir(data), "trust.json");
export const rescueTrustBakPath = (data: string) => join(rescueDir(data), "trust.json.bak");
export const rescuePeersPath = (data: string) => join(rescueDir(data), "peers.json");

export function isValidRescueNodeId(raw: unknown): raw is string {
  return typeof raw === "string" && /^[0-9a-f]{64}$/.test(raw);
}

export function isValidHexSig(raw: unknown): raw is string {
  return typeof raw === "string" && /^[0-9a-f]{128}$/.test(raw);
}

export function rescueBindingPayload(stationId: string, rescueId: string): Buffer {
  return Buffer.from(`${RESCUE_BIND_PREFIX}${stationId}${rescueId}`, "utf8");
}

export function signRescueBinding(key: StationKey, rescueId: string): RescueBinding | null {
  if (!isValidRescueNodeId(key.id) || !isValidRescueNodeId(rescueId)) return null;
  const sig = key.sign(`${RESCUE_BIND_PREFIX}${key.id}${rescueId}`);
  return { rescueId, rescueBindSig: sig };
}

export function verifyRescueBinding(stationId: string, rescueId: string, sigHex: string): boolean {
  if (!isValidRescueNodeId(stationId) || !isValidRescueNodeId(rescueId) || !isValidHexSig(sigHex)) return false;
  try {
    const pubDer = Buffer.concat([SPKI_ED25519, Buffer.from(stationId, "hex")]);
    const pubKey = createPublicKey({ key: pubDer, format: "der", type: "spki" });
    return edVerify(null, rescueBindingPayload(stationId, rescueId), pubKey, Buffer.from(sigHex, "hex"));
  } catch {
    return false;
  }
}

/// Lazily reads `<data>/rescue/node_id` (rejecting symlinks and non-64-hex values).
export async function readOwnRescueId(data: string): Promise<string | null> {
  const path = rescueNodeIdPath(data);
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 256) return null;
    const raw = (await readFile(path, "utf8")).trim();
    return isValidRescueNodeId(raw) ? raw : null;
  } catch {
    return null;
  }
}

/// Lazily reads `<data>/rescue/node_id` and signs the domain-separated binding with `key`.
export async function readOwnRescueBinding(data: string, key: StationKey): Promise<RescueBinding | null> {
  const rescueId = await readOwnRescueId(data);
  if (rescueId === null) return null;
  return signRescueBinding(key, rescueId);
}

function dedupeUrls(urls: string[]): string[] {
  const out: string[] = [];
  for (const u of urls) {
    if (typeof u !== "string" || u.length === 0) continue;
    const norm = sameUrl(u);
    if (!out.some((x) => sameUrl(x) === norm)) out.push(u);
  }
  return out;
}

/// Computes the offline trust snapshot matching `station/native/rescue/src/trust.rs`.
/// Returns `null` when `cloud.state === null` and `!cloud.removed()` (e.g. startup before
/// `cloud.json` is loaded) or `selfStationId` is not a valid 64-hex key, so callers skip writing
/// instead of replacing a valid snapshot with an empty one.
/// On `cloud.removed()`, returns a valid `v: 1` snapshot carrying `selfStationId` and
/// `workspaces: []` so `stillfail-rescue` accepts primary `trust.json` and never falls back to `.bak`.
export function buildTrustSnapshot(
  cloud: Cloud,
  selfStationId: string,
  nowMs: number,
  ways: Ways = waysOf(cloud),
): RescueTrustSnapshot | null {
  if (!isValidRescueNodeId(selfStationId)) return null;
  if (cloud.removed()) {
    return {
      v: RESCUE_TRUST_VERSION,
      updatedAt: nowMs,
      stationId: selfStationId,
      workspaces: [],
      oursOff: false,
    };
  }
  const st = cloud.state;
  if (st === null) return null;
  const workspaces: RescueWorkspaceTrust[] = [];
  for (const m of cloud.memberships()) {
    const rig = cloud.rigIn(m.workspace) !== null;
    const safeMode = cloud.locked(m.workspace) !== null;
    const unprotected = new Set(
      cloud.unprotected(m.workspace).map((p: any) => (typeof p?.id === "string" ? p.id : "")),
    );
    const allowedPeers: string[] = [];
    if (!rig) {
      for (const p of m.peers ?? []) {
        const pid = typeof p?.id === "string" ? p.id : "";
        if (isValidRescueNodeId(pid) && pid !== selfStationId && !unprotected.has(pid) && !allowedPeers.includes(pid)) {
          allowedPeers.push(pid);
        }
      }
    }
    const relays = dedupeUrls(workspaceRelays(ways, m.workspace));
    const disabledRelays = dedupeUrls(offRelays(ways, m.workspace));
    workspaces.push({
      id: m.workspace,
      rig,
      safeMode,
      allowedPeers,
      relays,
      disabledRelays,
    });
  }
  return {
    v: RESCUE_TRUST_VERSION,
    updatedAt: nowMs,
    stationId: selfStationId,
    workspaces,
    oursOff: oursOff(cloud, ways),
  };
}

export function isValidTrustSnapshot(raw: unknown): raw is RescueTrustSnapshot {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  if (o.v !== RESCUE_TRUST_VERSION) return false;
  if (typeof o.updatedAt !== "number" || !Number.isFinite(o.updatedAt)) return false;
  if (!isValidRescueNodeId(o.stationId)) return false;
  if (!Array.isArray(o.workspaces)) return false;
  if (typeof o.oursOff !== "boolean") return false;
  for (const ws of o.workspaces) {
    if (ws === null || typeof ws !== "object" || Array.isArray(ws)) return false;
    const w = ws as Record<string, unknown>;
    if (typeof w.id !== "string" || w.id.length === 0 || typeof w.rig !== "boolean" || typeof w.safeMode !== "boolean") return false;
    if (!Array.isArray(w.allowedPeers) || !Array.isArray(w.relays) || !Array.isArray(w.disabledRelays)) return false;
    for (const p of w.allowedPeers) {
      if (!isValidRescueNodeId(p)) return false;
    }
  }
  return true;
}

async function writeAtomicPrivate(path: string, bytes: Buffer): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);
  const tmp = join(dir, `.rescue-${randomBytes(8).toString("hex")}.tmp`);
  try {
    const fh = await open(tmp, "wx", 0o600);
    try {
      await fh.writeFile(bytes);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/// Atomically writes `<data>/rescue/trust.json` (`0600`) inside `<data>/rescue/` (`0700`).
/// Rotates the previous `trust.json` to `trust.json.bak` ONLY if the previous file is a
/// non-symlink containing a valid `v: 1` snapshot (never overwrites a valid `.bak` with corrupt data).
/// When `snap.workspaces` is empty (station removed/revoked), writes `snap` to BOTH `trust.json`
/// and `trust.json.bak` so a subsequent corruption of primary cannot resurrect revoked peers from `.bak`.
export async function writeTrustSnapshot(data: string, snap: RescueTrustSnapshot): Promise<void> {
  const dir = rescueDir(data);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);

  const primary = rescueTrustPath(data);
  const bak = rescueTrustBakPath(data);
  const nextBytes = Buffer.from(`${JSON.stringify(snap, null, 2)}\n`, "utf8");

  if (snap.workspaces.length === 0) {
    await writeAtomicPrivate(primary, nextBytes);
    await writeAtomicPrivate(bak, nextBytes);
    return;
  }

  try {
    const st = await lstat(primary);
    if (st.isFile() && !st.isSymbolicLink() && st.size <= 4 * 1024 * 1024) {
      const prevBytes = await readFile(primary);
      const parsed: unknown = JSON.parse(prevBytes.toString("utf8"));
      if (isValidTrustSnapshot(parsed)) {
        await writeAtomicPrivate(bak, prevBytes);
      }
    }
  } catch {
    // Missing or unreadable/corrupt primary: intentionally do not overwrite `.bak`.
  }

  await writeAtomicPrivate(primary, nextBytes);
}

/// Debounced synchronizer keeping `<data>/rescue/trust.json` aligned with `Cloud` and `Ways`.
export class RescueTrustSync {
  private readonly data: string;
  private readonly cloud: Cloud;
  private readonly selfStationId: string;
  private readonly debounceMs: number;
  private stopListening: (() => void) | null = null;
  private cancelTimer: (() => void) | null = null;
  private writing: Promise<void> | null = null;
  private pending = false;
  private closed = false;

  constructor(data: string, cloud: Cloud, selfStationId: string, debounceMs = RESCUE_TRUST_DEBOUNCE_MS) {
    this.data = data;
    this.cloud = cloud;
    this.selfStationId = selfStationId;
    this.debounceMs = debounceMs;
  }

  start(): void {
    if (this.closed || this.stopListening !== null) return;
    this.stopListening = onRelaysChanged(this.cloud, () => {
      if (this.cloud.removed()) {
        if (this.cancelTimer !== null) {
          this.cancelTimer();
          this.cancelTimer = null;
        }
        void this.writeNow();
      } else {
        this.schedule();
      }
    });
    void this.writeNow();
  }

  schedule(): void {
    if (this.closed) return;
    if (this.cancelTimer !== null) {
      this.cancelTimer();
      this.cancelTimer = null;
    }
    // timer: debounce trust.json writes on bursty cloud/ways updates
    this.cancelTimer = wall.after(this.debounceMs, () => {
      this.cancelTimer = null;
      void this.writeNow();
    });
  }

  async writeNow(): Promise<void> {
    if (this.writing !== null) {
      this.pending = true;
      await this.writing;
      return;
    }
    const task = (async () => {
      do {
        this.pending = false;
        const snap = buildTrustSnapshot(this.cloud, this.selfStationId, wall.now());
        if (snap === null) continue;
        try {
          await writeTrustSnapshot(this.data, snap);
        } catch (err) {
          log.warn("rescue", "failed to write rescue trust.json", { error: String(err) });
        }
      } while (this.pending);
    })();
    this.writing = task;
    try {
      await task;
    } finally {
      if (this.writing === task) this.writing = null;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.stopListening !== null) {
      this.stopListening();
      this.stopListening = null;
    }
    const hadPendingTimer = this.cancelTimer !== null;
    if (this.cancelTimer !== null) {
      this.cancelTimer();
      this.cancelTimer = null;
    }
    if (hadPendingTimer) {
      await this.writeNow();
    } else if (this.writing !== null) {
      await this.writing.catch(() => undefined);
    }
  }
}

/// Offline cache of cryptographically verified peer `rescueId` bindings (`<data>/rescue/peers.json`).
export class RescuePeerCache {
  private readonly data: string;
  private readonly entries = new Map<string, RescuePeerEntry>();
  private loading: Promise<void> | null = null;
  private saving: Promise<void> | null = null;
  private dirty = false;

  constructor(data: string) {
    this.data = data;
  }

  async load(): Promise<void> {
    if (this.loading !== null) return this.loading;
    this.loading = (async () => {
      const path = rescuePeersPath(this.data);
      try {
        const st = await lstat(path);
        if (!st.isFile() || st.isSymbolicLink() || st.size > 4 * 1024 * 1024) return;
        const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
        if (parsed === null || typeof parsed !== "object" || !Array.isArray((parsed as any).peers)) return;
        for (const raw of (parsed as any).peers) {
          if (raw === null || typeof raw !== "object") continue;
          const stationId = raw.stationId;
          const rescueId = raw.rescueId;
          const rescueBindSig = raw.rescueBindSig;
          if (!verifyRescueBinding(stationId, rescueId, rescueBindSig)) continue;
          this.entries.set(stationId, {
            stationId,
            name: typeof raw.name === "string" ? raw.name : stationId,
            rescueId,
            rescueBindSig,
            relays: Array.isArray(raw.relays) ? raw.relays.filter((u: unknown): u is string => typeof u === "string") : [],
            disabledRelays: Array.isArray(raw.disabledRelays) ? raw.disabledRelays.filter((u: unknown): u is string => typeof u === "string") : [],
            updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
          });
        }
      } catch {
        // Missing or invalid peers.json: start empty.
      }
    })();
    return this.loading;
  }

  get(stationId: string): RescuePeerEntry | null {
    return this.entries.get(stationId) ?? null;
  }

  list(): RescuePeerEntry[] {
    return [...this.entries.values()];
  }

  /// Records a peer's `{ rescueId, rescueBindSig }` from its `describe` payload ONLY after
  /// verifying the domain-separated Ed25519 signature against `stationId`.
  async recordFromDescribe(
    stationId: string,
    name: string,
    described: unknown,
    relays: string[],
    disabledRelays: string[],
    nowMs = wall.now(),
  ): Promise<boolean> {
    if (described === null || typeof described !== "object") return false;
    const d = described as Record<string, unknown>;
    const rescueId = d.rescueId;
    const rescueBindSig = d.rescueBindSig;
    if (typeof rescueId !== "string" || typeof rescueBindSig !== "string") return false;
    if (!verifyRescueBinding(stationId, rescueId, rescueBindSig)) {
      log.warn("rescue", "refused unverified rescueId binding from peer describe", { stationId });
      return false;
    }
    await this.load();
    const prev = this.entries.get(stationId);
    const next: RescuePeerEntry = {
      stationId,
      name: name || stationId,
      rescueId,
      rescueBindSig,
      relays: dedupeUrls(relays),
      disabledRelays: dedupeUrls(disabledRelays),
      updatedAt: nowMs,
    };
    const unchanged =
      prev !== undefined &&
      prev.name === next.name &&
      prev.rescueId === next.rescueId &&
      prev.rescueBindSig === next.rescueBindSig &&
      JSON.stringify(prev.relays) === JSON.stringify(next.relays) &&
      JSON.stringify(prev.disabledRelays) === JSON.stringify(next.disabledRelays);
    this.entries.set(stationId, next);
    if (!unchanged) {
      await this.persist();
    }
    return true;
  }

  private async persist(): Promise<void> {
    if (this.saving !== null) {
      this.dirty = true;
      await this.saving;
      return;
    }
    const task = (async () => {
      do {
        this.dirty = false;
        const body = JSON.stringify({ v: 1, peers: [...this.entries.values()] }, null, 2) + "\n";
        try {
          await writeAtomicPrivate(rescuePeersPath(this.data), Buffer.from(body, "utf8"));
        } catch (err) {
          log.warn("rescue", "failed to persist rescue peers.json", { error: String(err) });
        }
      } while (this.dirty);
    })();
    this.saving = task;
    try {
      await task;
    } finally {
      if (this.saving === task) this.saving = null;
    }
  }
}
