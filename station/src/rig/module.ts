// A rig on the station transport (a station that only runs tasks, 2026-11-10): what it answers the workspace's stations, and what it tells
// them. Supports both rig-only machines (RigLive) and mixed-mode machines (StationLive, where the station is full in
// some workspaces and tasks-only in others). Every request in a rig workspace passes its allowlist and grants first
// (`guard`); requests in full workspaces bypass the rig guard untouched.
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import { joinWorkspace } from "../cli.ts";
import { reachDevice } from "../devices/connect.ts";
import { DeviceRefused } from "../mesh/peer-http.ts";
import type { Json } from "../store/store.ts";
import { type Cloud, joinedPendingPath, pendingLockPath } from "../cloud/state.ts";
import { pendingLock } from "../cloud/presence.ts";
import { writePrivateSoon } from "../ops/files.ts";
import { BOOTSTRAP_PEER, Refused, type PeerBus } from "../mesh/bus.ts";
import { personChainsOf } from "../mesh/serve.ts";
import { activePersonKeys } from "../../../shared/lock.ts";
import { addRefusal } from "../rigs/adds.ts";
import { UNGATED, isRigAllowed } from "../mesh/rig-gate.ts";
import { Fibers } from "../ops/fibers.ts";
import { stationLang, tr } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import { CommandLog } from "./log.ts";
import { type Ended, Refusal, RigGrants, type RigWs, type Self } from "./grants.ts";

/// A station not told is told again after this, then twice as long each time, a minute apart at most, for an hour.
const AGAIN_MS = 1000;
const AGAIN_MAX_MS = 60_000;
const AGAIN_FOR_MS = 3_600_000;
/// The most lines of the command log a station is given at once.
const LOG_MAX = 200;
/// Maximum age of the last authoritative cloud revocation freshness confirmation before online-mode grants fail closed.
export const REV_FRESH_MS = 300_000;
/// Periodic `rig_revoke.sync` heartbeat interval while the cloud presence socket is open (`<= REV_FRESH_MS / 3`).
export const REV_HEARTBEAT_MS = 60_000;
/// Grace period before stopping running tasks and cutting open device tunnels once freshness expires.
export const REV_STALE_GRACE_MS = 30_000;
/// Minimum interval between peer-triggered `rig_revoke.sync` probes (bounds cloud load under elevated `revSeq`).
export const PEER_REV_CHECK_COOLDOWN_MS = 5_000;
/// Allowed backward wall-clock drift (ms) before a persisted `revCheckedAt` is treated as untrusted/stale.
const REV_CLOCK_DRIFT_MS = 60_000;
const PEER_DENIED_CAP = 256;
const PEER_DENIED_BACKOFF_MS = [5_000, 10_000, 20_000, 40_000, 60_000] as const;
const peerDeniedCooldownMs = (strikes: number): number =>
  PEER_DENIED_BACKOFF_MS[Math.min(Math.max(strikes, 1), PEER_DENIED_BACKOFF_MS.length) - 1]!;
export const revStaleRefusal = (): string => tr(stationLang(), "station.rig.refusedStale");
export const peerRevCheckRefusal = (): string => tr(stationLang(), "station.rig.refusedChecking");

/// Decide the follow-up cloud sync retry `(after, full)` when a matched `rig_revoke.batch` finishes,
/// or `null` when the batch confirms freshness (`!needsFullSync && hasHeadSeq && revSeq >= headSeq`).
export function batchDoneSyncRetry(
  needsFullSync: boolean,
  hasHeadSeq: boolean,
  revSeq: number,
  headSeq: number,
): { after: number; full: boolean } | null {
  if (!needsFullSync && hasHeadSeq && revSeq >= headSeq) return null;
  return needsFullSync ? { after: 0, full: true } : { after: revSeq, full: false };
}

export type RigDeps = {
  data: string;
  cloud: Cloud;
  bus: PeerBus;
  /// Whether a chat (a station's session) has something running here, stopping it, and all that have.
  busy: (workspace: string, station: string, session: string) => boolean;
  stop: (workspace: string, station: string, session: string) => void | Promise<void>;
  running: () => { workspace: string; station: string; session: string }[];
  join?: (token: string, person: string, lock?: string, expectedWorkspace?: string) => Promise<{ workspace: string; workspace_name: string; name: string }>;
  /// The process before this one gone (a launcher's handover; none on a cold start): until then it may still change
  /// the grants (a grant taken back, 免批准 turned on), so this one answers nothing, tells nothing and lets no one in
  /// by them until it has read them again (`RigGrants.reload`).
  beforeServe?: Promise<void>;
  fibers?: Fibers;
  /// How busy this machine is now (jobs/load.ts `Load`, as `describe` says it; bounded by its measure), said to the
  /// stations beside how this rig is (`rig.describe`, `rig.hello`, `rig.changed`) for their members' pages; none: not
  /// measured, and nothing is said of it.
  load?: () => Promise<Json | null>;
};

export class Rig {
  readonly grants: RigGrants;
  readonly commands: CommandLog;
  readonly #d: RigDeps;
  readonly #fibers: Fibers;
  /// The stations not told the last change yet, keyed by `${ws}\0${station}`.
  readonly #untold = new Map<string, { wait: number; until: number; stop: () => void }>();
  #unlisten: (() => void) | null = null;
  #unlistenChains: (() => void) | null = null;
  #known = new Set<string>();
  /// The chats' connections to this rig's devices open now.
  readonly #wired = new Set<{ workspace: string; device: string; station: string; session: string; socket: Duplex }>();
  /// The grants read again once the process before this one is gone (`RigDeps.beforeServe`); none once they are.
  #ready: Promise<void> | null = null;
  #closed = false;
  /// Stopped: what waits for the grants waits no more (and is refused).
  readonly #closing = Promise.withResolvers<void>();
  /// Unique id for this rig process so stations pair it with `grants.rev()` to drop stale out-of-order snapshots.
  readonly #boot = randomBytes(8).toString("hex");
  /// Live cloud presence sender (`stillfail` provider only) and sync retry/timeout state.
  #cloudSend: ((frame: Json) => boolean) | null = null;
  #cloudEverOpened = false;
  #cloudSyncedOnOpen = false;
  #knownRigWs = new Set<string>();
  #needsFullCloudSync = false;
  #activeCloudSync: { after: number; full: boolean; probeGen: number } | null = null;
  #cloudSyncEpoch = 0;
  #unlistenCloudSync: (() => void) | null = null;
  #cloudSyncRetry: { step: number; after: number; full: boolean; cancel: () => void } | null = null;
  #cloudSyncTimeout: { after: number; full: boolean; cancel: () => void } | null = null;
  #cloudRevokeChain: Promise<void> = Promise.resolve();
  /// Revocation freshness heartbeat, deadline, stale grace window, and peer watermark state.
  #revHeartbeat: (() => void) | null = null;
  #freshnessTimer: (() => void) | null = null;
  #staleGrace: (() => void) | null = null;
  #staleSwept = false;
  #peerCheckPending = false;
  #peerMaxRevSeq = 0;
  #peerDemandGen = 0;
  #lastPeerCheckAt = 0;
  #lastCloudConfirmedAt = 0;
  readonly #peerClaimedRevSeq = new Map<string, number>();
  readonly #peerDeniedRevSeq = new Map<string, { seq: number; strikes: number; atMs: number }>();
  #peerCheckTimer: (() => void) | null = null;

  constructor(deps: RigDeps) {
    this.#d = deps;
    this.#fibers = deps.fibers ?? new Fibers("rig");
    const { cloud, bus } = deps;
    this.commands = new CommandLog(join(deps.data, "rig", "commands.log"));
    this.grants = new RigGrants({
      path: join(deps.data, "rig", "grants.json"),
      selfFor: (workspace) => this.selfFor(workspace),
      workspaces: () => this.workspaces(),
      busy: (workspace, station, session) => deps.busy(workspace, station, session),
      stop: (workspace, station, session) => deps.stop(workspace, station, session),
      running: () => deps.running(),
      ended: (ended) => this.#tell(ended.workspace, ended.station, { ended }),
      changed: (workspace) => this.#tellAll(workspace),
      cut: (workspace, device, station, session) => this.#cut(workspace, device, station, session),
      verifyAdd: (workspace, signed) => {
        const self = this.selfFor(workspace);
        if (self === null) return false;
        const w = workspace === deps.cloud.home() ? null : workspace;
        if (deps.cloud.waiting(w)) return null;
        const lock = deps.cloud.locked(w)?.state ?? null;
        if (lock === null) return null;
        const chains = personChainsOf(deps.cloud);
        const personKeys = (genesis: string, sub: string): Set<string> => activePersonKeys(chains.kept(genesis), sub);
        const rigInfo = { id: self.id, name: "", owner: self.owner, owner_email: "", owner_name: "" };
        return addRefusal(signed, workspace, rigInfo, lock, personKeys, Math.floor(this.#fibers.now() / 1000)) === null;
      },
      ...(deps.beforeServe !== undefined ? { held: true } : {}),
      fibers: this.#fibers,
    });
    this.#unlistenChains = personChainsOf(cloud).listen((genesis) => this.#syncPersonChain(genesis));
    this.#needsFullCloudSync = this.grants.revSeq() > 0;
    this.#unlistenCloudSync = cloud.listen(() => this.#onRigWorkspacesChanged());
    cloud.rigRevokeReceiver = {
      onOpen: (send) => this.#onCloudOpen(send),
      onClose: () => this.#onCloudClose(),
      onFrame: (frame, send) => this.#onCloudRevokeFrame(frame, send),
    };
    if (typeof cloud.presenceSend === "function") this.#onCloudOpen(cloud.presenceSend);
    if (deps.beforeServe !== undefined) {
      const ready = Promise.race([deps.beforeServe, this.#closing.promise])
        .catch((error) => log.warn("rig", "the process before this one was not waited for", { error: (error as Error).message }))
        .then(() => (this.#closed ? undefined : this.grants.reload()))
        .then(() => {
          if (!this.#closed) {
            this.#syncPersonChain();
            if (this.grants.revSeq() > 0) this.#needsFullCloudSync = true;
            this.#maybeSyncCloudRevokes();
            this.#armHeartbeat();
            this.#armFreshnessTimers();
          }
        })
        .catch((error) => log.warn("rig", "the rig's grants were not read again", { error: (error as Error).message }))
        .finally(() => {
          if (this.#ready === ready) this.#ready = null;
        });
      this.#ready = ready;
    } else {
      this.#syncPersonChain();
      this.#armFreshnessTimers();
    }
    bus.guarded((workspace, peer, request) => {
      // (a full workspace's request is not the rig's to hold)
      if (this.#ready !== null && this.#d.cloud.rigIn(workspace) !== null) return this.#ready.then(() => this.#guard(workspace, peer, request));
      this.#guard(workspace, peer, request);
    });
    bus.on("rig.", async (peer, request, workspace) => {
      if (this.#ready !== null) await this.#ready;
      this.#holds();
      return this.#heard(peer, request, workspace ?? "");
    });
    bus.whenAttached(() => {
      if (this.#ready === null) this.#attached();
      else void this.#ready.then(() => {
        if (!this.#closed) this.#attached();
      });
    });
  }

  /// Align `RigGrants`' persisted personal-lock chains with the station's `PersonChains` (mesh/cloud sync, startup,
  /// handover reload, and workspace changes) so a synced retirement or device removal revokes live rig grants at once.
  #syncPersonChain(genesis?: string): void {
    if (this.#closed || this.grants.held()) return;
    const chains = personChainsOf(this.#d.cloud);
    for (const w of this.workspaces()) {
      if (genesis !== undefined && w.person !== genesis) continue;
      const kept = chains.kept(w.person);
      if (kept === null || kept.length === 0) continue;
      try {
        this.grants.takeChain(w.workspace, kept);
      } catch (error) {
        log.warn("rig", "the station's personal lock chain did not reconcile into rig grants", {
          workspace: w.workspace,
          person: w.person.slice(0, 12),
          error: (error as Error).message,
        });
      }
    }
  }

  /// Once grants hold (`ready`): every station told how this rig is, and told again as the workspaces change.
  #attached(): void {
    const cloud = this.#d.cloud;
    this.#syncPersonChain();
    this.#tellAll(null, true);
    let prevRigWs = new Set(cloud.rigMemberships().map((m) => m.workspace));
    const waitedByWs = new Map<string, boolean>();
    const pinnedByWs = new Map<string, boolean>();
    for (const ws of prevRigWs) {
      const w = ws === cloud.home() ? null : ws;
      waitedByWs.set(ws, cloud.waiting(w));
      pinnedByWs.set(ws, cloud.chain(w) !== null);
    }
    this.#unlisten = cloud.listen(() => {
      const nowRigWs = new Set(cloud.rigMemberships().map((m) => m.workspace));
      for (const ws of prevRigWs) {
        if (!nowRigWs.has(ws)) {
          this.grants.clearWorkspace(ws);
          for (const w of [...this.#wired]) {
            if (w.workspace !== ws) continue;
            this.#wired.delete(w);
            w.socket.destroy();
          }
          waitedByWs.delete(ws);
          pinnedByWs.delete(ws);
        }
      }
      let addedRigWs = false;
      for (const ws of nowRigWs) {
        if (!prevRigWs.has(ws)) addedRigWs = true;
        const w = ws === cloud.home() ? null : ws;
        const wasWaiting = waitedByWs.get(ws) ?? false;
        const nowWaiting = cloud.waiting(w);
        const wasPinned = pinnedByWs.get(ws) ?? false;
        const nowPinned = cloud.chain(w) !== null;
        waitedByWs.set(ws, nowWaiting);
        pinnedByWs.set(ws, nowPinned);
        this.grants.promotePendingAdd(ws);
        const becameReady = (wasWaiting && !nowWaiting) || (!wasPinned && nowPinned && !nowWaiting);
        this.#tellAll(ws, true, !becameReady);
      }
      this.#syncPersonChain();
      // Clean up any #untold / #known entries for workspaces no longer rig.
      this.#pruneUntold();
      prevRigWs = nowRigWs;
    });
  }

  #syncKnownRigWorkspaces(): boolean {
    const nowRigWs = new Set(this.#d.cloud.rigMemberships().map((m) => m.workspace));
    let added = false;
    for (const ws of nowRigWs) {
      if (!this.#knownRigWs.has(ws)) added = true;
    }
    this.#knownRigWs = nowRigWs;
    if (added) this.#needsFullCloudSync = true;
    return added;
  }

  #fullCloudSyncPending(): boolean {
    return (
      (this.#activeCloudSync?.full === true && this.#cloudSyncTimeout !== null) ||
      this.#cloudSyncRetry?.full === true
    );
  }

  #onRigWorkspacesChanged(): void {
    if (this.#closed) return;
    const added = this.#syncKnownRigWorkspaces();
    if (added) {
      this.#cloudSyncedOnOpen = false;
      this.#sendCloudSync(0, this.#needsFullCloudSync);
      this.#armHeartbeat();
      this.#armFreshnessTimers();
    } else if (this.#knownRigWs.size > 0 && !this.#cloudSyncedOnOpen) {
      this.#maybeSyncCloudRevokes();
      this.#armHeartbeat();
      this.#armFreshnessTimers();
    } else if (this.#knownRigWs.size === 0) {
      this.#clearFreshnessTimers();
    }
  }

  #onCloudOpen(send: (frame: Json) => boolean): void {
    this.#cloudSend = send;
    this.#cloudEverOpened = true;
    this.#cloudSyncedOnOpen = false;
    this.#activeCloudSync = null;
    this.#cloudSyncEpoch += 1;
    this.#clearCloudSyncTimers();
    this.#syncKnownRigWorkspaces();
    this.#maybeSyncCloudRevokes();
    this.#armHeartbeat();
    this.#armFreshnessTimers();
  }

  #onCloudClose(): void {
    this.#cloudSend = null;
    this.#cloudSyncedOnOpen = false;
    this.#activeCloudSync = null;
    this.#cloudSyncEpoch += 1;
    this.#clearCloudSyncTimers();
    this.#revHeartbeat?.();
    this.#revHeartbeat = null;
    this.#clearPeerCheckPending();
    if (!this.#closed && !this.grants.held() && this.#freshnessActive() && this.#hasOnlineEnforcedWorkspace() && !this.#isRevFresh(this.#fibers.now())) {
      this.#enterStaleGrace(true);
    }
  }

  /// Whether cloud revocation freshness enforcement applies to this rig (`stillfail` cloud only; never Comma or
  /// synthetic offline-only tests without an origin/cloud presence connection).
  #freshnessActive(): boolean {
    const s = this.#d.cloud.state;
    if (s === null) return this.grants.revCheckedAt() > 0;
    if (s.provider !== undefined && s.provider !== "stillfail") return false;
    return (typeof s.origin === "string" && s.origin !== "") || this.#cloudEverOpened || this.grants.revCheckedAt() > 0;
  }

  #isRevFresh(now: number): boolean {
    const checkedAt = this.grants.revCheckedAt();
    return checkedAt > 0 && now >= checkedAt - REV_CLOCK_DRIFT_MS && now - checkedAt < REV_FRESH_MS;
  }

  #hasOnlineEnforcedWorkspace(): boolean {
    for (const w of this.workspaces()) {
      if (!this.grants.offline(w.workspace) && !this.grants.open(w.workspace)) return true;
    }
    return false;
  }

  #clearFreshnessTimers(): void {
    this.#revHeartbeat?.();
    this.#revHeartbeat = null;
    this.#freshnessTimer?.();
    this.#freshnessTimer = null;
    this.#staleGrace?.();
    this.#staleGrace = null;
    this.#peerCheckTimer?.();
    this.#peerCheckTimer = null;
  }

  #armHeartbeat(): void {
    this.#revHeartbeat?.();
    this.#revHeartbeat = null;
    if (this.#closed || this.#cloudSend === null || this.grants.held() || this.workspaces().length === 0) return;
    // timer: periodic rig_revoke.sync heartbeat every 60s while cloud presence socket is open
    const cancel = this.#fibers.after(REV_HEARTBEAT_MS, () => {
      if (this.#revHeartbeat !== cancel) return;
      this.#revHeartbeat = null;
      if (this.#closed || this.#cloudSend === null || this.grants.held() || this.workspaces().length === 0) return;
      if (this.#needsFullCloudSync) {
        if (!this.#fullCloudSyncPending()) this.#sendCloudSync(0, true);
      } else if (this.#activeCloudSync === null && this.#cloudSyncRetry === null) {
        this.#sendCloudSync(this.grants.revSeq(), false);
      }
      this.#armHeartbeat();
    });
    this.#revHeartbeat = cancel;
  }

  #armFreshnessTimers(): void {
    this.#freshnessTimer?.();
    this.#freshnessTimer = null;
    if (this.#closed || this.grants.held() || !this.#freshnessActive() || !this.#hasOnlineEnforcedWorkspace()) {
      this.#staleGrace?.();
      this.#staleGrace = null;
      this.#staleSwept = false;
      return;
    }
    const now = this.#fibers.now();
    if (this.#isRevFresh(now)) {
      this.#staleGrace?.();
      this.#staleGrace = null;
      this.#staleSwept = false;
      const wait = Math.max(1, this.grants.revCheckedAt() + REV_FRESH_MS - now);
      // timer: fire when T_fresh (300s) revocation freshness window expires
      const cancel = this.#fibers.after(wait, () => {
        if (this.#freshnessTimer !== cancel) return;
        this.#freshnessTimer = null;
        this.#onFreshnessExpired();
      });
      this.#freshnessTimer = cancel;
    } else if (!this.#staleSwept) {
      this.#enterStaleGrace();
    }
  }

  #onFreshnessExpired(): void {
    if (this.#closed || this.grants.held() || !this.#freshnessActive() || !this.#hasOnlineEnforcedWorkspace()) return;
    if (this.#isRevFresh(this.#fibers.now())) {
      this.#armFreshnessTimers();
      return;
    }
    this.#enterStaleGrace();
  }

  #enterStaleGrace(forceArm = false): void {
    if (this.#staleGrace !== null || this.#staleSwept) return;
    if (this.#closed || this.grants.held() || !this.#freshnessActive() || !this.#hasOnlineEnforcedWorkspace()) return;
    // Only arm the 30s stop/cut grace once disconnected or a cloud sync check failed/timed out;
    // while connected with no sync in flight or backoff retry pending, fire a sync first and let its 15s timeout arm grace.
    if (!forceArm && this.#cloudSend !== null) {
      if (this.#activeCloudSync === null && this.#cloudSyncRetry === null) this.#maybeSyncCloudRevokes();
      if (this.#activeCloudSync !== null) return;
    }
    // timer: 30s grace window before stopping running tasks and cutting open device tunnels when stale
    const cancel = this.#fibers.after(REV_STALE_GRACE_MS, () => {
      if (this.#staleGrace !== cancel) return;
      this.#staleGrace = null;
      this.#enforceStaleCut();
    });
    this.#staleGrace = cancel;
  }

  #enforceStaleCut(): void {
    if (this.#closed || this.grants.held() || !this.#freshnessActive()) return;
    if (this.#isRevFresh(this.#fibers.now())) {
      this.#armFreshnessTimers();
      return;
    }
    this.#staleSwept = true;
    for (const r of this.#d.running()) {
      if (this.selfFor(r.workspace) === null) continue;
      if (this.grants.offline(r.workspace) || this.grants.open(r.workspace)) continue;
      void this.#d.stop(r.workspace, r.station, r.session);
    }
    for (const w of [...this.#wired]) {
      if (this.selfFor(w.workspace) === null) continue;
      if (this.grants.offline(w.workspace) || this.grants.open(w.workspace) || this.grants.deviceOpen(w.workspace, w.device)) continue;
      this.#wired.delete(w);
      w.socket.destroy();
    }
  }

  #markRevFresh(now: number, forcePersist = false): void {
    this.grants.noteRevCheckedAt(now, forcePersist);
    this.#staleSwept = false;
    this.#staleGrace?.();
    this.#staleGrace = null;
    this.#armFreshnessTimers();
  }

  #clearPeerCheckPending(): void {
    this.#peerCheckPending = false;
    this.#peerMaxRevSeq = this.grants.revSeq();
    this.#peerClaimedRevSeq.clear();
    this.#peerCheckTimer?.();
    this.#peerCheckTimer = null;
  }

  #recordDeniedPeers(headSeq: number, now: number): void {
    for (const [peer, claimed] of this.#peerClaimedRevSeq) {
      if (claimed <= headSeq) continue;
      const prev = this.#peerDeniedRevSeq.get(peer);
      if (prev === undefined && this.#peerDeniedRevSeq.size >= PEER_DENIED_CAP) {
        const oldest = this.#peerDeniedRevSeq.keys().next().value;
        if (oldest !== undefined) this.#peerDeniedRevSeq.delete(oldest);
      }
      const nextSeq = prev !== undefined ? Math.max(prev.seq, claimed) : claimed;
      const nextStrikes = prev !== undefined ? Math.min(prev.strikes + 1, PEER_DENIED_BACKOFF_MS.length) : 1;
      this.#peerDeniedRevSeq.set(peer, { seq: nextSeq, strikes: nextStrikes, atMs: now });
    }
  }

  #maybeTriggerPeerRevCheck(): void {
    if (this.#closed || this.#cloudSend === null || this.grants.held()) return;
    if (this.#activeCloudSync !== null || this.#cloudSyncRetry !== null) return;
    const now = this.#fibers.now();
    const elapsed = now - this.#lastPeerCheckAt;
    if (this.#lastPeerCheckAt > 0 && elapsed >= 0 && elapsed < PEER_REV_CHECK_COOLDOWN_MS) {
      if (this.#peerCheckTimer === null) {
        const wait = Math.max(1, PEER_REV_CHECK_COOLDOWN_MS - elapsed);
        // timer: cooldown backoff (5s) before sending peer-triggered rig_revoke.sync to cloud
        const cancel = this.#fibers.after(wait, () => {
          if (this.#peerCheckTimer !== cancel) return;
          this.#peerCheckTimer = null;
          if (this.#peerCheckPending) this.#maybeTriggerPeerRevCheck();
        });
        this.#peerCheckTimer = cancel;
      }
      return;
    }
    this.#peerCheckTimer?.();
    this.#peerCheckTimer = null;
    this.#lastPeerCheckAt = now;
    if (this.#needsFullCloudSync) {
      if (!this.#fullCloudSyncPending()) this.#sendCloudSync(0, true);
    } else {
      this.#sendCloudSync(this.grants.revSeq(), false);
    }
  }

  #notePeerRevSeq(workspace: string, peer: string, request: Json): void {
    if (!this.#freshnessActive() || this.#cloudSend === null || this.grants.offline(workspace) || this.grants.open(workspace)) return;
    const peerRevSeq =
      typeof request?.revSeq === "number" && Number.isSafeInteger(request.revSeq) && request.revSeq > 0
        ? request.revSeq
        : 0;
    if (peerRevSeq <= this.grants.revSeq()) return;
    const now = this.#fibers.now();
    const denied = this.#peerDeniedRevSeq.get(peer);
    if (denied !== undefined) {
      if (peerRevSeq <= denied.seq) return;
      const cd = peerDeniedCooldownMs(denied.strikes);
      if (now >= denied.atMs && now - denied.atMs < cd) {
        return;
      }
    }
    const prevClaim = this.#peerClaimedRevSeq.get(peer) ?? 0;
    if (peerRevSeq > prevClaim) this.#peerClaimedRevSeq.set(peer, peerRevSeq);
    if (!this.#peerCheckPending || peerRevSeq > this.#peerMaxRevSeq) {
      if (peerRevSeq > this.#peerMaxRevSeq) this.#peerMaxRevSeq = peerRevSeq;
      this.#peerDemandGen += 1;
      this.#peerCheckPending = true;
    }
    this.#maybeTriggerPeerRevCheck();
  }

  #freshnessRefusal(workspace: string): string | null {
    if (!this.#freshnessActive() || this.grants.offline(workspace)) return null;
    const now = this.#fibers.now();
    if (!this.#isRevFresh(now)) {
      this.#enterStaleGrace();
      return revStaleRefusal();
    }
    if (this.#peerCheckPending) {
      this.#maybeTriggerPeerRevCheck();
      return peerRevCheckRefusal();
    }
    return null;
  }

  #clearCloudSyncTimers(): void {
    this.#cloudSyncRetry?.cancel();
    this.#cloudSyncRetry = null;
    this.#cloudSyncTimeout?.cancel();
    this.#cloudSyncTimeout = null;
  }

  #scheduleCloudSyncRetry(after: number, full: boolean): void {
    if (this.#closed || this.#cloudSend === null || this.grants.held() || this.workspaces().length === 0) return;
    if (this.#needsFullCloudSync && !full) {
      if (this.#fullCloudSyncPending()) return;
      after = 0;
      full = true;
    }
    const targetAfter = Number.isSafeInteger(after) && after >= 0 ? after : 0;
    const prevStep = this.#cloudSyncRetry?.step ?? 0;
    this.#cloudSyncRetry?.cancel();
    const retryMs = [5_000, 10_000, 20_000, 40_000, 60_000] as const;
    const delay = retryMs[Math.min(prevStep, retryMs.length - 1)]!;
    const nextStep = Math.min(prevStep + 1, retryMs.length - 1);
    const entry = {
      step: nextStep,
      after: targetAfter,
      full,
      // timer: retry cloud revocation mailbox sync with backoff after send/IO/timeout failure
      cancel: this.#fibers.after(delay, () => {
        if (this.#cloudSyncRetry !== entry) return;
        this.#cloudSyncRetry = null;
        this.#sendCloudSync(targetAfter, full);
      }),
    };
    this.#cloudSyncRetry = entry;
  }

  #sendCloudSync(after: number, full: boolean): void {
    if (this.#closed || this.#cloudSend === null || this.grants.held() || this.workspaces().length === 0) return;
    if (this.#needsFullCloudSync && !full) {
      if (this.#fullCloudSyncPending()) return;
      after = 0;
      full = true;
    }
    this.#cloudSyncRetry?.cancel();
    this.#cloudSyncRetry = null;
    this.#cloudSyncTimeout?.cancel();
    this.#cloudSyncTimeout = null;
    this.#cloudSyncEpoch += 1;
    const safeAfter = Number.isSafeInteger(after) && after >= 0 ? after : 0;
    const probeGen = this.#peerDemandGen;
    if (!this.#cloudSend({ type: "rig_revoke.sync", after: safeAfter })) {
      this.#activeCloudSync = null;
      this.#scheduleCloudSyncRetry(safeAfter, full);
      if (!this.#isRevFresh(this.#fibers.now())) this.#enterStaleGrace(true);
      return;
    }
    this.#activeCloudSync = { after: safeAfter, full, probeGen };
    this.#cloudSyncedOnOpen = true;
    const timeoutEntry = {
      after: safeAfter,
      full,
      // timer: retry rig_revoke.sync if no rig_revoke.batch arrives within 15s
      cancel: this.#fibers.after(15_000, () => {
        if (this.#cloudSyncTimeout !== timeoutEntry) return;
        this.#cloudSyncTimeout = null;
        this.#activeCloudSync = null;
        this.#scheduleCloudSyncRetry(safeAfter, full);
        if (!this.#isRevFresh(this.#fibers.now())) this.#enterStaleGrace(true);
      }),
    };
    this.#cloudSyncTimeout = timeoutEntry;
  }

  #maybeSyncCloudRevokes(): void {
    if (this.#closed || this.#cloudSend === null || this.grants.held() || this.workspaces().length === 0) return;
    if (this.#needsFullCloudSync) this.#sendCloudSync(0, true);
    else this.#sendCloudSync(this.grants.revSeq(), false);
  }

  /// Resolves once all queued inbound cloud revocation frames have finished applying and persisting.
  cloudRevokeSettled(): Promise<void> {
    return this.#cloudRevokeChain;
  }

  #applyCloudRevokeEntry(workspace: string, signed: unknown, chain: unknown): "applied" | "unregistered" | "io_failed" {
    if (this.selfFor(workspace) === null) return "unregistered";
    try {
      this.grants.revoke(workspace, signed, chain ?? null, false);
      return "applied";
    } catch (error) {
      if (error instanceof Refusal) {
        log.warn("rig", "cloud revocation mailbox entry refused", { workspace, error: error.message });
        return "applied";
      }
      log.warn("rig", "cloud revocation mailbox entry failed to persist", { workspace, error: (error as Error).message });
      return "io_failed";
    }
  }

  #onCloudRevokeFrame(frame: Json, send: (frame: Json) => boolean): void {
    if (this.#closed) return;
    this.#cloudRevokeChain = this.#cloudRevokeChain
      .then(() => this.#handleCloudRevokeFrame(frame, send))
      .catch((error) => {
        log.warn("rig", "cloud revocation mailbox handler failed", { error: (error as Error).message });
      });
  }

  async #handleCloudRevokeFrame(frame: Json, _send: (frame: Json) => boolean): Promise<void> {
    if (this.#closed || this.grants.held()) return;
    const type = frame?.type;
    if (type === "rig_revoke") {
      const seq = frame.seq;
      const ws = frame.workspace;
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0 || typeof ws !== "string" || ws === "") return;
      const applied = this.#applyCloudRevokeEntry(ws, frame.signed, frame.chain);
      if (applied === "unregistered") return;
      if (applied === "io_failed") {
        this.#scheduleCloudSyncRetry(this.grants.revSeq(), false);
        return;
      }
      const cur = this.grants.revSeq();
      if (seq === cur + 1) {
        if (!(await this.grants.saveAndAdvanceRevSeq(seq))) {
          this.#scheduleCloudSyncRetry(cur, false);
          return;
        }
        this.#peerDeniedRevSeq.clear();
        const headOk = typeof frame.head_seq !== "number" || !Number.isSafeInteger(frame.head_seq) || this.grants.revSeq() >= frame.head_seq;
        if (!this.#needsFullCloudSync && headOk) {
          const now = this.#fibers.now();
          this.#lastCloudConfirmedAt = now;
          this.#markRevFresh(now);
          if (this.grants.revSeq() >= this.#peerMaxRevSeq) this.#clearPeerCheckPending();
        }
      } else {
        if (!(await this.grants.saveNow())) {
          this.#scheduleCloudSyncRetry(cur, false);
          return;
        }
        if (seq > cur + 1) {
          this.#sendCloudSync(cur, false);
        }
      }
      return;
    }
    if (type === "rig_revoke.batch") {
      const after = typeof frame.after === "number" && Number.isSafeInteger(frame.after) && frame.after >= 0 ? frame.after : 0;
      const hasHeadSeq = typeof frame.head_seq === "number" && Number.isSafeInteger(frame.head_seq) && frame.head_seq >= 0;
      const headSeq = hasHeadSeq ? (frame.head_seq as number) : 0;
      const more = frame.more === true;
      const active = this.#activeCloudSync;
      const matchesExpected = active !== null && active.after === after;
      const batchIsFull = matchesExpected && active.full;
      const batchProbeGen = matchesExpected ? active.probeGen : 0;
      const epoch = this.#cloudSyncEpoch;
      if (matchesExpected) {
        this.#activeCloudSync = null;
        this.#cloudSyncTimeout?.cancel();
        this.#cloudSyncTimeout = null;
        this.#cloudSyncRetry?.cancel();
        this.#cloudSyncRetry = null;
      }
      const rawEntries = Array.isArray(frame.entries) ? frame.entries : [];
      const entries = [...rawEntries].filter(
        (e): e is Json => e !== null && typeof e === "object" && typeof e.seq === "number" && Number.isSafeInteger(e.seq) && e.seq > 0 && typeof e.workspace === "string" && e.workspace !== "",
      );
      entries.sort((a, b) => (a.seq as number) - (b.seq as number));
      let lastSeq = after;
      let ioFailed = false;
      let appliedAny = false;
      for (const entry of entries) {
        const res = this.#applyCloudRevokeEntry(entry.workspace as string, entry.signed, entry.chain);
        if (res === "io_failed") {
          ioFailed = true;
          break;
        }
        if (res === "applied") appliedAny = true;
        if ((entry.seq as number) > lastSeq) lastSeq = entry.seq as number;
      }
      if (ioFailed) {
        let retryFrom = after;
        const ok = appliedAny
          ? await this.grants.saveAndAdvanceRevSeq(lastSeq > this.grants.revSeq() ? lastSeq : undefined)
          : (lastSeq > this.grants.revSeq() ? await this.grants.advanceRevSeq(lastSeq) : true);
        if (ok) retryFrom = lastSeq;
        if (this.#cloudSyncEpoch === epoch) {
          this.#scheduleCloudSyncRetry(retryFrom, batchIsFull);
          if (matchesExpected && !this.#isRevFresh(this.#fibers.now())) this.#enterStaleGrace(true);
        }
        return;
      }
      if (more) {
        const nextSeq = lastSeq > this.grants.revSeq() ? lastSeq : undefined;
        const ok = appliedAny
          ? await this.grants.saveAndAdvanceRevSeq(nextSeq)
          : (nextSeq !== undefined ? await this.grants.advanceRevSeq(nextSeq) : true);
        if (!ok) {
          if (this.#cloudSyncEpoch === epoch) {
            this.#scheduleCloudSyncRetry(after, batchIsFull);
            if (matchesExpected && !this.#isRevFresh(this.#fibers.now())) this.#enterStaleGrace(true);
          }
          return;
        }
        if (matchesExpected && this.#cloudSyncEpoch === epoch) {
          if (lastSeq > after) {
            this.#sendCloudSync(lastSeq, batchIsFull);
          } else {
            this.#scheduleCloudSyncRetry(after, batchIsFull);
            if (!this.#isRevFresh(this.#fibers.now())) this.#enterStaleGrace(true);
          }
        }
        return;
      }
      const prevSeq = this.grants.revSeq();
      const target = Math.max(lastSeq, headSeq);
      const nextSeq = target > prevSeq ? target : undefined;
      const ok = appliedAny
        ? await this.grants.saveAndAdvanceRevSeq(nextSeq)
        : (nextSeq !== undefined ? await this.grants.advanceRevSeq(nextSeq) : true);
      if (!ok) {
        if (this.#cloudSyncEpoch === epoch) {
          this.#scheduleCloudSyncRetry(after, batchIsFull);
          if (matchesExpected && !this.#isRevFresh(this.#fibers.now())) this.#enterStaleGrace(true);
        }
        return;
      }
      if (this.grants.revSeq() > prevSeq || (matchesExpected && hasHeadSeq && headSeq > prevSeq)) {
        this.#peerDeniedRevSeq.clear();
      }
      if (batchIsFull && this.#cloudSyncEpoch === epoch) {
        this.#needsFullCloudSync = false;
      }
      if (matchesExpected && this.#cloudSyncEpoch === epoch) {
        const retry = batchDoneSyncRetry(this.#needsFullCloudSync, hasHeadSeq, this.grants.revSeq(), headSeq);
        if (retry === null) {
          const now = this.#fibers.now();
          this.#lastCloudConfirmedAt = now;
          this.#markRevFresh(now, false);
          if (this.#peerCheckPending) {
            if (this.grants.revSeq() >= this.#peerMaxRevSeq || batchProbeGen >= this.#peerDemandGen) {
              this.#recordDeniedPeers(headSeq, now);
              this.#clearPeerCheckPending();
            } else {
              this.#maybeTriggerPeerRevCheck();
            }
          }
        } else {
          this.#scheduleCloudSyncRetry(retry.after, retry.full);
          if (!this.#isRevFresh(this.#fibers.now())) this.#enterStaleGrace(true);
        }
      }
    }
  }

  /// Once the grants hold: at once on a cold start, after the process before this one is gone and they are read again
  /// on a handover.
  ready(): Promise<void> {
    return this.#ready ?? Promise.resolve();
  }

  /// What this machine is in `workspace`, if it is a rig there.
  selfFor(workspace: string): RigWs | null {
    const s = this.#d.cloud.state;
    const rig = this.#d.cloud.rigIn(workspace);
    if (s === null || rig === null || !workspace || this.#d.cloud.removed()) return null;
    return { id: s.station, workspace, owner: rig.owner, person: rig.person };
  }

  /// All rig workspaces this machine currently participates in.
  workspaces(): RigWs[] {
    const s = this.#d.cloud.state;
    if (s === null || this.#d.cloud.removed()) return [];
    return this.#d.cloud.rigMemberships().map((m) => ({ id: s.station, workspace: m.workspace, owner: m.rig.owner, person: m.rig.person }));
  }

  /// The first rig workspace (for legacy single-workspace callers).
  self(): Self | null {
    return this.workspaces()[0] ?? null;
  }

  /// What `describe` says besides a station's own in `workspace`: rig metadata when this station is a rig in `workspace`,
  /// or `{}` when it is a whole station in `workspace`.
  described(workspace?: string): Json {
    const ws = workspace || this.#d.cloud.home() || "";
    const rig = this.#d.cloud.rigIn(ws);
    if (rig === null) return {};
    const view = this.grants.view(ws);
    return {
      sessions: false, messages: false, reads: false, chats: false,
      boot: this.#boot, rev: this.grants.rev(), revSeq: this.grants.revSeq(),
      rig: view === null ? null : { ...view, owner_email: rig.owner_email, owner_name: rig.owner_name, ...(this.grants.proof(ws) !== null ? { proof: true } : {}) },
    };
  }

  /// A connection to device `id` here for a chat (`session` of station `peer` in `workspace`).
  async device(peer: string, workspace: string, session: string, id: string, probe: boolean): Promise<Duplex | null> {
    if (this.#ready !== null) await this.#ready;
    if (this.grants.held()) throw new DeviceRefused(503, "the rig is stopping");
    const why = this.grants.deviceRefusal(workspace, peer, session, id, false);
    if (why !== null) throw new DeviceRefused(/no such device/.test(why) ? 404 : 403, why);
    if (!this.grants.open(workspace) && !this.grants.deviceOpen(workspace, id)) {
      const freshWhy = this.#freshnessRefusal(workspace);
      if (freshWhy !== null) throw new DeviceRefused(503, freshWhy);
    }
    if (!probe) {
      const touchWhy = this.grants.deviceRefusal(workspace, peer, session, id, true);
      if (touchWhy !== null) throw new DeviceRefused(/no such device/.test(touchWhy) ? 404 : 403, touchWhy);
    }
    if (probe) return null;
    const d = this.grants.devices(workspace).find((x) => x.id === id);
    if (d === undefined) throw new DeviceRefused(404, "no such device on this rig");
    const socket = await reachDevice(d);
    const wire = { workspace, device: id, station: peer, session, socket };
    this.#wired.add(wire);
    socket.once("close", () => this.#wired.delete(wire));
    this.commands.add({ at: this.#fibers.now(), workspace, station: peer, session, key: id, name: d.name, command: `${d.kind} ${d.target}`, kind: "device" });
    return socket;
  }

  #cut(workspace: string, device: string, station: string | null, session: string | null): void {
    for (const w of [...this.#wired]) {
      if (w.workspace !== workspace || w.device !== device || (station !== null && w.station !== station) || (session !== null && w.session !== session)) continue;
      if (this.selfFor(workspace) !== null && this.grants.deviceRefusal(workspace, w.station, w.session, device, false) === null) continue;
      this.#wired.delete(w);
      w.socket.destroy();
    }
  }

  /// Why a station in `workspace` may not reach this rig's services now (mesh/peer-http.ts), or null.
  stationRefusal(peer: string, workspace: string): string | null {
    // (asked at once: the grants not read again yet let no one in by what may be out of date)
    if (this.grants.held()) return "the rig is starting";
    const why = this.grants.stationRefusal(workspace, peer, false);
    if (why !== null) return why;
    if (!this.grants.open(workspace)) {
      const freshWhy = this.#freshnessRefusal(workspace);
      if (freshWhy !== null) return freshWhy;
    }
    return this.grants.stationRefusal(workspace, peer, true);
  }

  /// The grants never read again (stopped before the process before this one was gone): nothing is answered by them.
  #holds(): void {
    if (this.grants.held()) throw new Refused("this rig is stopping: ask again once it is back");
  }

  #guard(workspace: string, peer: string, request: Json): void {
    // Full workspace: not guarded by rig.
    if (this.#d.cloud.rigIn(workspace) === null) return;
    this.#holds();
    const method = typeof request?.method === "string" ? request.method : "";
    if (!isRigAllowed(method)) throw new Refused(`a rig does not answer ${method}`);
    if (UNGATED.has(method) || method.startsWith("rig.")) return;
    const session = typeof request?.session === "string" ? request.session : "";
    if (session === "") throw new Refused("a rig runs only what a chat asks of it (no session named)");
    if (!this.grants.open(workspace)) {
      const grantWhy = this.grants.refusal(workspace, peer, session, false);
      if (grantWhy !== null) throw new Refused(grantWhy);
      this.#notePeerRevSeq(workspace, peer, request);
      const freshWhy = this.#freshnessRefusal(workspace);
      if (freshWhy !== null) throw new Refused(freshWhy);
    }
    const why = this.grants.refusal(workspace, peer, session, true);
    if (why !== null) throw new Refused(why);
    if (method === "task.prepare" && typeof request?.spec?.command === "string") {
      this.commands.add({ at: this.#fibers.now(), workspace, station: peer, session, key: String(request.key ?? ""), name: String(request.spec.name ?? ""), command: request.spec.command, kind: "task" });
    } else if ((method === "vault.run" || method === "vault.capture") && typeof request?.command === "string") {
      this.commands.add({ at: this.#fibers.now(), workspace, station: peer, session, key: String(request.id ?? ""), name: "", command: request.command, kind: "secret" });
    }
  }

  async #added(ws: string, lock: string | null): Promise<Json> {
    const cloud = this.#d.cloud;
    if (lock !== null) {
      const isHome = ws === cloud.home();
      if (isHome) {
        if (cloud.chain(null) === null && pendingLock(this.#d.data) === null) {
          await writePrivateSoon(pendingLockPath(this.#d.data), JSON.stringify({ hash: lock }));
          cloud.lockNamed();
        }
      } else {
        if (cloud.chain(ws) === null && cloud.pendingLock(ws) === null) {
          const path = joinedPendingPath(this.#d.data, ws);
          mkdirSync(dirname(path), { recursive: true }); // sync: once when a joined rig workspace names its first pending lock
          await writePrivateSoon(path, JSON.stringify({ hash: lock }));
          cloud.lockNamed();
        }
      }
    }
    return { ok: true };
  }

  #heard(peer: string, request: Json, workspace: string): Json {
    const method = typeof request?.method === "string" ? request.method : "";
    const self = this.selfFor(workspace);
    if (self === null) throw new Refused("this rig is of another workspace");
    try {
      switch (method) {
        case "rig.describe":
          return this.#withLoad(this.described(workspace));
        case "rig.grant":
          return { ...this.grants.grant(workspace, peer, request.signed, request.chain), boot: this.#boot, rev: this.grants.rev(), revSeq: this.grants.revSeq() };
        case "rig.revoke":
          this.grants.revoke(workspace, request.signed, request.chain);
          return { ok: true };
        case "rig.release":
          return { released: this.grants.release(workspace, peer, String(request.request ?? "")) };
        case "rig.settings": {
          const wasOffline = this.grants.offline(workspace);
          const wasOpen = this.grants.open(workspace);
          this.grants.settings(workspace, request.signed, request.chain);
          if (wasOffline !== this.grants.offline(workspace) || wasOpen !== this.grants.open(workspace)) {
            if ((wasOffline && !this.grants.offline(workspace)) || (wasOpen && !this.grants.open(workspace))) {
              this.#staleSwept = false;
            }
            this.#armFreshnessTimers();
          }
          return { ok: true };
        }
        case "rig.device":
          this.grants.device(workspace, request.signed, request.chain);
          return { ok: true };
        case "rig.added":
          return this.#added(workspace, this.grants.added(workspace, request.signed, request.pin, request.chain, Boolean(request?.[BOOTSTRAP_PEER])).lock);
        case "rig.full": {
          const s = this.grants.full(workspace, request.signed, request.chain);
          this.#d.cloud.update((st) => {
            st.full_pending = { ...(st.full_pending ?? {}), [workspace]: { at: s.body.at } };
          });
          return { ok: true };
        }
        case "rig.join": {
          const s = this.grants.join(workspace, request.signed, request.chain);
          const runJoin = this.#d.join
            ? this.#d.join(s.body.token, self.person, s.body.lock, s.body.ws)
            : joinWorkspace(this.#d.data, s.body.token, s.body.lock, { cloud: this.#d.cloud, rig: self.person, expectedWorkspace: s.body.ws });
          return runJoin.then((joined) => {
            if (joined.workspace !== s.body.ws) throw new Refused(`enrollment token is for workspace ${joined.workspace}, not ${s.body.ws}`);
            this.#d.cloud.reload(true);
            return { ok: true, workspace: joined.workspace, workspace_name: joined.workspace_name, name: joined.name };
          });
        }
        case "rig.proof":
          return { add: this.grants.proof(workspace) };
        case "rig.log": {
          const limit = Number.isSafeInteger(request.limit) ? Math.min(Math.max(1, request.limit), LOG_MAX) : 50;
          const singleRig = this.workspaces().length === 1;
          return this.commands.last(limit, workspace, singleRig).then((commands) => ({ commands: commands as unknown as Json }));
        }
        default:
          throw new Refused(`unknown method ${method}`);
      }
    } catch (error) {
      if (error instanceof Refusal) throw new Refused(error.message);
      throw error;
    }
  }

  #stations(workspace: string): string[] {
    const self = this.selfFor(workspace);
    if (self === null) return [];
    return (this.#d.cloud.membership(workspace)?.peers ?? []).flatMap((p) => (typeof p?.id === "string" && p.id !== self.id ? [p.id as string] : []));
  }

  #pruneUntold(): void {
    const active = new Set<string>();
    for (const m of this.#d.cloud.rigMemberships()) {
      for (const station of this.#stations(m.workspace)) active.add(`${m.workspace}\0${station}`);
    }
    for (const [k, waiting] of this.#untold) {
      if (!active.has(k)) {
        waiting.stop();
        this.#untold.delete(k);
      }
    }
    for (const k of [...this.#known]) {
      if (!active.has(k)) this.#known.delete(k);
    }
  }

  /// Every station in `workspace` (or all rig workspaces when null) told how this rig is now.
  #tellAll(workspace: string | null = null, hello = false, fresh = false): void {
    const targets = workspace === null ? this.#d.cloud.rigMemberships().map((m) => m.workspace) : [workspace];
    for (const ws of targets) {
      const stations = this.#stations(ws);
      for (const [k, waiting] of this.#untold) {
        if (k.startsWith(`${ws}\0`) && !stations.includes(k.slice(ws.length + 1))) {
          waiting.stop();
          this.#untold.delete(k);
        }
      }
      for (const k of [...this.#known]) {
        if (k.startsWith(`${ws}\0`) && !stations.includes(k.slice(ws.length + 1))) this.#known.delete(k);
      }
      for (const station of stations) {
        const k = `${ws}\0${station}`;
        if (!fresh || !this.#known.has(k)) this.#tell(ws, station, {}, hello);
        this.#known.add(k);
      }
    }
  }

  /// What `rig.describe` answers: how this rig is, and how busy its machine is now where that is measured.
  async #withLoad(described: Json): Promise<Json> {
    const load = await this.#load();
    return load === null || Object.keys(described).length === 0 ? described : { ...described, load };
  }

  /// How busy this machine is now (`RigDeps.load`): an object, or none (not measured, failed, or not one).
  async #load(): Promise<Json | null> {
    if (this.#d.load === undefined) return null;
    const load = await this.#d.load().catch(() => null);
    return load !== null && typeof load === "object" && !Array.isArray(load) ? load : null;
  }

  #tell(workspace: string, station: string, more: { ended?: Ended }, hello = false): void {
    const self = this.selfFor(workspace);
    if (self === null || !this.#stations(workspace).includes(station)) return;
    const k = `${workspace}\0${station}`;
    this.#untold.get(k)?.stop();
    this.#untold.delete(k);
    // With its load, measured first (bounded by its measure): how the rig is is read after it, so a tell sent later
    // says a `rev` no older than one sent before, which the station orders by (rigs/module.ts `RigSnapshotOrder`).
    if (this.#d.load !== undefined) {
      void this.#load().then((load) => {
        if (!this.#closed) this.#send(workspace, station, k, load, more, hello);
      });
      return;
    }
    this.#send(workspace, station, k, null, more, hello);
  }

  #send(workspace: string, station: string, k: string, load: Json | null, more: { ended?: Ended }, hello: boolean): void {
    // (measured meanwhile: stopped, no longer a rig there, or the station gone from it, nothing is told; a tell begun
    // meanwhile for the same station may have left a retry, stopped here so one waits at most)
    if (this.#closed || this.selfFor(workspace) === null || !this.#stations(workspace).includes(station)) return;
    this.#untold.get(k)?.stop();
    this.#untold.delete(k);
    const request = { method: hello ? "rig.hello" : "rig.changed", workspace, ...this.described(workspace), ...(load !== null ? { load } : {}), ...more } as Json;
    const attempt = (wait: number, until: number) => {
      void this.#d.bus.ask(station, request).catch((error) => {
        if (error instanceof Refused || this.#fibers.now() >= until) return;
        const entry = { wait: Math.min(wait * 2, AGAIN_MAX_MS), until, stop: () => {} };
        entry.stop = this.#fibers.after(wait, () => {
          if (this.#untold.get(k) !== entry) return;
          this.#untold.delete(k);
          const again = { ...request, ...this.described(workspace) } as Json;
          Object.assign(request, again);
          attempt(entry.wait, until);
        });
        this.#untold.set(k, entry);
        log.info("rig", "a station was not told of this rig; told again later", { workspace, station: station.slice(0, 12), error: (error as Error).message });
      });
    };
    attempt(AGAIN_MS, this.#fibers.now() + AGAIN_FOR_MS);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#closing.resolve();
    this.#cloudSend = null;
    this.#cloudSyncedOnOpen = false;
    this.#clearCloudSyncTimers();
    this.#clearFreshnessTimers();
    this.#d.cloud.rigRevokeReceiver = null;
    await this.#cloudRevokeChain;
    this.#unlisten?.();
    this.#unlistenCloudSync?.();
    this.#unlistenChains?.();
    for (const waiting of this.#untold.values()) waiting.stop();
    for (const w of this.#wired) w.socket.destroy();
    this.#wired.clear();
    this.#untold.clear();
    await this.grants.close();
    await this.grants.written();
    await this.commands.written();
    if (this.#d.fibers === undefined) await this.#fibers.close();
  }
}
