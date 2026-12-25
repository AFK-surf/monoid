// Append-only `vault_resets` Rule 0 handler for Node station (`PUT /vault/reset`, `GET /vault/resets`)
// and unified accept/merge/cleanup layer shared with `move.vault.put`.
// Aligned 1:1 with Pion `pion/station-host/host_vault/src/vault_reset.pion`.
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { type Device, type LockState, type Member, personFold } from "../../../shared/lock.ts";
import { type Cloud, joinedPendingPath, pendingLockPath, personChainsOf, seenDevicesOf } from "../cloud/state.ts";
import { chainsSameOrSuccessionDescendant, lockOffSafeRoots, personalVaultLock, selectWinningReset, winningResetChain } from "../cloud/vault-lock.ts";
import { type Viewer } from "../mesh/credential.ts";
import { CHAINS_A_PERSON, isRetiredChain, subOf } from "../mesh/person-chains.ts";
import { enqueueCardOutcome, hasCardOutbox, installCardOutbox } from "../store/card-outbox.ts";
import { type Request, type VaultReset, vaultResetHash, vaultResetHistoryOk, vaultResetOk } from "./crypto.ts";
import { PLAIN } from "./plain.ts";
import type { RequestOwners } from "./request-accounts.ts";
import type { VaultStore } from "./store.ts";

const MAX_RESET_EXTRA_CHAINS = 4;
const MAX_RESET_ROWS_PER_SUB = 128;

export type ResetHandlerDeps = {
  db: DatabaseSync;
  vaults: VaultStore;
  cloud: Cloud;
  now: () => number;
  beginReset?: (ws: string, sub: string, targetGen: number) => number;
  endReset?: (ws: string, sub: string, gen: number) => void;
  applyResetCleanup?: (ws: string, sub: string, cancelledRequests: Request[], owners?: RequestOwners) => void;
  /// Whose the requests of a workspace are that do not say their account; none given: nobody's.
  requestOwners?: (ws: string) => RequestOwners;
  tellReset?: (rec: VaultReset, hash: string) => void;
  tellGrantsChanged?: (ws: string) => void;
};

export type ResetResult = {
  status: number;
  body: Record<string, unknown>;
};

export type ResetHeld = {
  version(): number;
  vaults(w: string): any[];
  boxes(w: string): any[];
  resets(w: string): VaultReset[];
  certOk(l: LockState, c: any): boolean;
  resetOk(l: LockState, r: VaultReset): boolean;
};

function lockOfPerson(ws: string, sub: string, genesis: string, p: { devices: { id: string; label: string; sign_key?: string; sign_keys?: string[] }[] }): LockState {
  const members = new Map<string, Member>([[sub, { sub, email: "", role: "member" }]]);
  const devices = new Map<string, Device>();
  const signKeys = new Map<string, string[]>();
  for (const d of p.devices) {
    devices.set(d.id, { id: d.id, sub, kind: "app", label: d.label, ...(d.sign_key ? { sign_key: d.sign_key } : {}), own: true });
    signKeys.set(d.id, Array.isArray(d.sign_keys) ? d.sign_keys : []);
  }
  return {
    ws, seq: 0, head: "", genesis: "", origins: [], rp_id: "", cloud_keys: null,
    members, devices, signKeys, passkeys: new Map(),
    signed: new Set(p.devices.length > 0 ? [sub] : []),
    stations: new Map(), gateways: new Set(), persons: new Map([[sub, genesis]]), disabled: false,
  };
}

function isNoSuchTableError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.toLowerCase().includes("no such table");
}

export type ResetApplyMode = "interactive" | "sync" | "move";

function safeModeStatus(cloud: Cloud, ws: string, allowSafeMode: boolean): { error: ResetResult } | { isSafeMode: boolean } {
  const home = cloud.home();
  const at = ws === home ? null : ws;
  const stId = at === null ? (cloud.state?.workspace ?? "") : at;
  if (stId === "") {
    return { error: { status: 403, body: { code: "vault_not_member", error: "station is not enrolled in this workspace" } } };
  }
  const pendingFile = at === null ? pendingLockPath(cloud.data) : joinedPendingPath(cloud.data, ws);
  const isPending = existsSync(pendingFile) || cloud.pendingLock(ws) !== null || (cloud.state?.rig_due?.includes(ws) ?? false); // sync: rare vault-reset safe-mode gate; fail-closed check for pending lock file on disk
  if (cloud.rigIn(ws) !== null || cloud.membership(ws) === null) {
    return { error: { status: 403, body: { code: "vault_not_member", error: "station is not a full member of this workspace" } } };
  }
  const locked = cloud.locked(at);
  const isSafeMode = isPending || locked !== null;
  if (!allowSafeMode) {
    if (isPending) {
      return { error: { status: 403, body: { code: "vault_safe_mode", error: "personal vault reset is refused while workspace security mode is pending or active" } } };
    }
    if (locked !== null) {
      return {
        error: {
          status: 403,
          body: {
            code: "vault_safe_mode",
            error: locked.waiting
              ? "personal vault reset is refused while workspace security mode is waiting"
              : "personal vault reset is refused while workspace security mode is enabled",
          },
        },
      };
    }
  }
  return { isSafeMode };
}

function checkBatchLinksToTip(sorted: VaultReset[]): string | null {
  const hashes: string[] = [];
  const byHash = new Map<string, { gen: number; prev: string }>();
  for (const it of sorted) {
    let h: string;
    try {
      h = vaultResetHash(it);
    } catch (e) {
      return e instanceof Error ? e.message : "invalid vault reset record";
    }
    hashes.push(h);
    byHash.set(h, { gen: it?.gen ?? 0, prev: typeof it?.prev === "string" ? it.prev : "" });
  }
  if (sorted.length <= 1) return null;
  const tipIdx = sorted.length - 1;
  const tipGen = sorted[tipIdx]?.gen ?? 0;
  const tipHash = hashes[tipIdx]!;
  const reachable = new Set<string>();
  let curH = tipHash;
  for (let steps = 0; curH !== "" && steps <= sorted.length; steps++) {
    reachable.add(curH);
    const node = byHash.get(curH);
    if (node !== undefined && node.gen > 1 && node.prev !== "") curH = node.prev;
    else break;
  }
  for (let i = 0; i < tipIdx; i++) {
    const g = sorted[i]?.gen ?? 0;
    if (g >= tipGen || !reachable.has(hashes[i]!)) {
      return "vault reset chain contains records that do not link strictly into the tip";
    }
  }
  return null;
}

export function currentResetState(
  d: Pick<ResetHandlerDeps, "vaults" | "cloud">,
  ws: string,
  sub: string,
  held: ResetHeld,
): { gen: number; prev: string; from: string; safeRoot?: string; winner: VaultReset | null; winnerHash: string; resets: VaultReset[] } {
  const resets = d.vaults.resets(ws, sub);
  const { hasReset, winner } = selectWinningReset(ws, sub, resets);
  const home = d.cloud.home();
  const at = ws === home ? null : ws;
  const stId = at === null ? (d.cloud.state?.workspace ?? "") : at;
  const safeRoots = stId ? lockOffSafeRoots(d.cloud.lockOff(at), stId) : new Map<string, string>();
  const safeRoot = safeRoots.get(sub) ?? "";
  if (hasReset) {
    if (winner === null) return { gen: 0, prev: "", from: "", ...(safeRoot ? { safeRoot } : {}), winner: null, winnerHash: "", resets };
    const hash = safeHashOf(winner) ?? "";
    const pl = d.cloud.vaultLock(ws, held);
    const sel = pl?.persons.get(sub) || safeRoot || winner.to;
    return { gen: winner.gen, prev: hash, from: sel, ...(safeRoot ? { safeRoot } : {}), winner, winnerHash: hash, resets };
  }
  const pl = d.cloud.vaultLock(ws, held);
  return { gen: 0, prev: "", from: pl?.persons.get(sub) ?? "", ...(safeRoot ? { safeRoot } : {}), winner: null, winnerHash: "", resets };
}

type PreparedReset = {
  rec: VaultReset;
  hash: string;
  alreadyExists: boolean;
};

type SummaryRow = { rec: VaultReset; hash: string };

function safeHashOf(rec: VaultReset): string | null {
  try {
    return vaultResetHash(rec);
  } catch {
    return null;
  }
}

export function zeroLeakCleanupInTx(
  db: DatabaseSync,
  ws: string,
  sub: string,
  owners: RequestOwners | null,
  win: VaultReset,
  winHash: string,
  nowMs: number,
): Request[] {
  const nowS = Math.floor(nowMs / 1000);
  const cancelledRequests: Request[] = [];
  db.prepare(
    "INSERT INTO vault_audit (ws, at, request, vault, item, session, kind, detail) VALUES (?, ?, '', '', '', '', 'vault-reset', ?)",
  ).run(ws, nowS, JSON.stringify({ sub, gen: win.gen, from: win.from, to: win.to, device: win.device, hash: winHash }));

  const personalVaultIds = new Set<string>();
  const vrows = db.prepare("SELECT id, body FROM vaults WHERE ws = ?").all(ws) as { id: string; body: string }[];
  for (const vr of vrows) {
    try {
      const vb = JSON.parse(vr.body) as { owner?: string; scope?: string };
      if (vb.owner === sub && vb.scope !== "workspace") personalVaultIds.add(vr.id);
    } catch { /* ignore */ }
  }

  const hasEntries = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='entries'").get() !== undefined;
  const pendingRows = db.prepare("SELECT id, session, body FROM vault_requests WHERE ws = ? AND status = 'pending'").all(ws) as {
    id: string;
    session: string;
    body: string;
  }[];
  const updateReq = db.prepare("UPDATE vault_requests SET status = 'withdrawn', body = ? WHERE ws = ? AND id = ? AND status = 'pending'");
  const readCard = hasEntries
    ? db.prepare("SELECT thread, card_ts FROM vault_requests WHERE ws = ? AND id = ?")
    : null;
  for (const rr of pendingRows) {
    let reqObj: Request & { resetReason?: string };
    try { reqObj = JSON.parse(rr.body) as Request & { resetReason?: string }; } catch { continue; }
    // (a vault its members share keeps its own: only what is one person's to decide goes with their vault)
    const personal = reqObj.vault !== PLAIN && (Boolean(reqObj.save) || reqObj.browse !== undefined || reqObj.cross !== undefined);
    const theirs = personal && (reqObj.ownerSub ? reqObj.ownerSub === sub : owners?.owns(reqObj, sub) === true);
    if (personalVaultIds.has(reqObj.vault) || theirs) {
      reqObj.status = "withdrawn";
      reqObj.resetReason = "vault_reset";
      const updated = updateReq.run(JSON.stringify(reqObj), ws, rr.id).changes;
      if (Number(updated) > 0) {
        if (readCard !== null) {
          const card = readCard.get(ws, rr.id) as { thread: number | null; card_ts: string | null } | undefined;
          if (card !== undefined && card.thread !== null && card.card_ts !== null && card.card_ts !== "") {
            if (!hasCardOutbox(db)) installCardOutbox(db);
            const reqSession = typeof reqObj.session === "string" && reqObj.session !== "" ? reqObj.session : rr.session;
            const cardRow = db.prepare(
              "SELECT n FROM entries WHERE thread = ? AND ts = ? AND kind = 'message' AND author_kind = 'agent' AND author = ? AND card IS NOT NULL",
            ).get(card.thread, card.card_ts, reqSession) as { n: number } | undefined;
            if (cardRow !== undefined) {
              db.prepare(
                "INSERT OR IGNORE INTO closed_cards(thread, n, viewer, at) VALUES(?, ?, ?, ?)",
              ).run(card.thread, cardRow.n, reqSession, nowMs);
            }
            enqueueCardOutcome(db, {
              thread: card.thread,
              ts: card.card_ts,
              agent: reqSession,
              field: "vault",
              close: true,
              outcome: { status: "withdrawn" },
            });
          }
        }
        cancelledRequests.push(reqObj);
      }
    }
  }

  db.prepare("DELETE FROM vault_joins WHERE ws = ? AND sub = ?").run(ws, sub);
  for (const vid of personalVaultIds) {
    db.prepare("DELETE FROM vault_renewals WHERE ws = ? AND item IN (SELECT id FROM vault_items WHERE ws = ? AND vault = ?)").run(ws, ws, vid);
    db.prepare("INSERT INTO vault_mine_ended (ws, vault, item) VALUES (?, ?, '')").run(ws, vid);
    db.prepare("DELETE FROM vault_ask_signers WHERE ws = ? AND vault = ?").run(ws, vid);
  }
  return cancelledRequests;
}

function collectCarriedChains(obj: Record<string, unknown>, primaryTo: string): Map<string, unknown[]> {
  const out = new Map<string, unknown[]>();
  if (obj.chains !== null && typeof obj.chains === "object" && !Array.isArray(obj.chains)) {
    for (const [k, v] of Object.entries(obj.chains as Record<string, unknown>)) {
      if (Array.isArray(v) && v.length > 0) out.set(k, v);
    }
  }
  if (Array.isArray(obj.toChain) && obj.toChain.length > 0 && primaryTo !== "" && !out.has(primaryTo)) {
    out.set(primaryTo, obj.toChain);
  }
  return out;
}

function snapshotChainsOf(
  pc: { every(): [string, unknown[]][] },
  stagedChains: Map<string, { chain: unknown[] }>,
): [string, unknown[]][] {
  const out: [string, unknown[]][] = [];
  const seenRoots = new Set<string>();
  for (const [g, cs] of pc.every()) {
    const staged = stagedChains.get(g);
    out.push([g, staged ? staged.chain : cs]);
    seenRoots.add(g);
  }
  for (const [g, staged] of stagedChains) {
    if (!seenRoots.has(g)) out.push([g, staged.chain]);
  }
  return out;
}

function callerActiveOnChainOrDescendant(
  ws: string,
  sub: string,
  deviceFilter: string,
  targetRoot: string,
  targetRetired: boolean,
  targetDevices: readonly { id: string }[],
  allChains: readonly [string, unknown[]][],
): boolean {
  if (deviceFilter === "") return false;
  if (!targetRetired && targetDevices.some((dev) => dev.id === deviceFilter)) return true;
  for (const [g, ch] of allChains) {
    if (g === targetRoot || ch.length === 0) continue;
    const first = ch[0] as { ws?: unknown } | undefined;
    if (typeof first?.ws !== "string" || first.ws !== `person:${sub}`) continue;
    let dp: { retired?: boolean; devices: { id: string }[] };
    try {
      dp = personFold(ch, sub) as unknown as { retired?: boolean; devices: { id: string }[] };
    } catch {
      continue;
    }
    if (dp.retired === true || isRetiredChain(ch)) continue;
    if (!dp.devices.some((dev) => dev.id === deviceFilter)) continue;
    if (chainsSameOrSuccessionDescendant(ws, sub, allChains, targetRoot, g)) return true;
  }
  return false;
}

export function applyResetBatch(
  d: ResetHandlerDeps,
  ws: string,
  sub: string,
  deviceFilter: string,
  rawItems: VaultReset[],
  carriedChains: Map<string, unknown[]>,
  mode: ResetApplyMode,
  held: ResetHeld,
): ResetResult {
  if (!ws || !sub) {
    return { status: 403, body: { code: "vault_not_member", error: "member identity required" } };
  }
  const safeCheck = safeModeStatus(d.cloud, ws, mode === "move");
  if ("error" in safeCheck) return safeCheck.error;
  const isSafeMode = safeCheck.isSafeMode;
  if (rawItems.length === 0) {
    return { status: 400, body: { code: "vault_invalid", error: "missing vault reset record" } };
  }

  const sorted = [...rawItems].sort((a, b) => (a?.gen ?? 0) - (b?.gen ?? 0));
  if (mode === "interactive" || mode === "sync") {
    const linkErr = checkBatchLinksToTip(sorted);
    if (linkErr !== null) {
      return { status: 400, body: { code: "vault_invalid", error: linkErr } };
    }
  }
  let preResets: VaultReset[];
  try {
    preResets = d.vaults.resets(ws, sub);
  } catch (e) {
    if (isNoSuchTableError(e)) preResets = [];
    else return { status: 500, body: { code: "vault_error", error: e instanceof Error ? e.message : String(e) } };
  }
  const { hasReset: preHasReset, chain: preWinChain } = winningResetChain(ws, sub, preResets);
  const preWin = preWinChain.at(-1) ?? null;
  const preWinGen = preWin?.gen ?? 0;
  const preWinHash = preWin ? safeHashOf(preWin) ?? "" : "";
  const home = d.cloud.home();
  const at = ws === home ? null : ws;
  const stId = at === null ? (d.cloud.state?.workspace ?? "") : at;
  const safeRoot = (stId ? lockOffSafeRoots(d.cloud.lockOff(at), stId).get(sub) : undefined) ?? "";

  const existingByHash = new Map<string, SummaryRow>();
  for (const r of preResets) {
    const h = safeHashOf(r);
    if (h !== null) existingByHash.set(h, { rec: r, hash: h });
  }

  // Compute current root BEFORE persisting any new `toChain` (prevents Rule 3 self-conflict — P0-2).
  const preState = currentResetState(d, ws, sub, held);
  const pc = personChainsOf(d.cloud);
  const stagedChains = new Map<string, { chain: unknown[]; commit: () => void }>();
  const prepared: PreparedReset[] = [];

  for (let idx = 0; idx < sorted.length; idx++) {
    const rec = sorted[idx]!;
    const isTip = idx === sorted.length - 1;
    const isPrimary = mode === "interactive" && isTip;
    const isSyncTip = mode === "sync" && isTip;
    if (!rec || typeof rec !== "object" || rec.ws !== ws || rec.sub !== sub) {
      return { status: 403, body: { code: "vault_not_self", error: "a vault reset must be signed by and for the requesting member in this workspace" } };
    }
    if (!Number.isSafeInteger(rec.gen) || rec.gen < 1 || typeof rec.to !== "string" || rec.to === "" || typeof rec.device !== "string" || rec.device === "") {
      return { status: 400, body: { code: "vault_invalid", error: "invalid vault reset record" } };
    }
    if (rec.from !== "" && rec.from === rec.to) {
      return { status: 400, body: { code: "vault_invalid", error: "vault reset from and to roots cannot be identical" } };
    }
    let recHash: string;
    try {
      recHash = vaultResetHash(rec);
    } catch (e) {
      return { status: 400, body: { code: "vault_invalid", error: e instanceof Error ? e.message : "invalid vault reset record" } };
    }

    // R3 P0-A: Exact `(ws, sub, gen, hash)` already stored -> idempotent 200 ONLY when tip matches actual winner.
    const ex = existingByHash.get(recHash);
    if (ex !== undefined && ex.rec.gen === rec.gen) {
      if (isPrimary) {
        if (recHash === preWinHash) {
          return {
            status: 200,
            body: {
              ok: true,
              idempotent: true,
              winnerChanged: false,
              winner: preWin,
              winnerHash: preWinHash,
              hash: preWinHash,
              reset: rec,
              accepted: 0,
              resetsAccepted: 0,
              serves: ["vault-reset"],
              cancelled: [],
            },
          };
        }
        return {
          status: 409,
          body: {
            code: "vault_reset_conflict",
            error: "vault reset is superseded by the current winner",
            ...preState,
          },
        };
      }
      prepared.push({ rec, hash: recHash, alreadyExists: true });
      continue;
    }

    // R3 P0-A: Direct HTTP `interactive` `PUT /vault/reset` requires authenticated device to match `rec.device` on tip.
    if (isPrimary && deviceFilter !== "" && rec.device !== deviceFilter) {
      return { status: 403, body: { code: "vault_not_device", error: "a vault reset must be sent from the signing device" } };
    }

    // P0-2: Merge carried `toChain` with already-kept chain preserving `aside` and revocations, without mutating disk yet.
    const carried = carriedChains.get(rec.to) ?? null;
    let mergedChain: unknown[];
    const alreadyStaged = stagedChains.get(rec.to);
    if (alreadyStaged !== undefined) {
      if (carried !== null && carried.length > 0) {
        const reMerged = pc.prepareResetChain(rec.to, sub, [...alreadyStaged.chain, ...carried], ws, CHAINS_A_PERSON + MAX_RESET_EXTRA_CHAINS);
        if (!reMerged.ok) return { status: 400, body: { code: "vault_invalid", error: reMerged.error } };
        mergedChain = reMerged.chain;
        stagedChains.set(rec.to, { chain: reMerged.chain, commit: reMerged.commit });
      } else {
        mergedChain = alreadyStaged.chain;
      }
    } else {
      const resChain = pc.prepareResetChain(rec.to, sub, carried, ws, CHAINS_A_PERSON + MAX_RESET_EXTRA_CHAINS);
      if (!resChain.ok) return { status: 400, body: { code: "vault_invalid", error: resChain.error } };
      mergedChain = resChain.chain;
      stagedChains.set(rec.to, { chain: resChain.chain, commit: resChain.commit });
    }

    let pf: { genesis: string; retired?: boolean; devices: { id: string; label: string; sign_key?: string; sign_keys?: string[] }[] };
    try {
      pf = personFold(mergedChain, sub) as unknown as typeof pf;
    } catch (e) {
      return { status: 400, body: { code: "vault_invalid", error: `invalid target personal lock chain: ${e instanceof Error ? e.message : String(e)}` } };
    }
    if (pf.genesis !== rec.to) {
      return { status: 400, body: { code: "vault_invalid", error: "target personal lock chain genesis does not match reset.to" } };
    }

    // R3 P0-A / R4 P1-2:
    // - `interactive` tip: `!pf.retired` and `vaultResetOk == null` (active device).
    // - `sync` tip: `vaultResetHistoryOk == null`, and EITHER tip signer active on non-retired `to`,
    //   OR authenticated caller device active on non-retired `to` or a verified non-retired succession descendant.
    // - ancestors / `move`: `vaultResetHistoryOk == null`.
    const targetRetired = pf.retired === true || isRetiredChain(mergedChain);
    if (isPrimary) {
      if (targetRetired) {
        return { status: 400, body: { code: "vault_invalid", error: "target personal lock chain is retired" } };
      }
      const toLock = lockOfPerson(ws, sub, rec.to, pf);
      const why = vaultResetOk(toLock, rec);
      if (why !== null) return { status: 400, body: { code: "vault_invalid", error: why } };
    } else if (isSyncTip) {
      const why = vaultResetHistoryOk(ws, sub, mergedChain, rec);
      if (why !== null) return { status: 400, body: { code: "vault_invalid", error: why } };
      const toLock = lockOfPerson(ws, sub, rec.to, pf);
      const tipSignerActive = !targetRetired && vaultResetOk(toLock, rec) === null;
      let callerActive = false;
      if (!tipSignerActive) {
        const checkStaged = new Map(stagedChains);
        const extraPrepared = new Map<string, { chain: unknown[]; commit: () => void }>();
        for (const [cg, cEntries] of carriedChains) {
          if (cg === rec.to || checkStaged.has(cg) || !Array.isArray(cEntries) || cEntries.length === 0) continue;
          if (subOf(cEntries) !== sub) continue;
          const prep = pc.prepareResetChain(cg, sub, cEntries, ws, CHAINS_A_PERSON + MAX_RESET_EXTRA_CHAINS);
          if (!prep.ok) continue;
          checkStaged.set(cg, { chain: prep.chain, commit: prep.commit });
          extraPrepared.set(cg, { chain: prep.chain, commit: prep.commit });
        }
        const snap = snapshotChainsOf(pc, checkStaged);
        callerActive = callerActiveOnChainOrDescendant(ws, sub, deviceFilter, rec.to, targetRetired, pf.devices, snap);
        if (callerActive) {
          for (const [cg, entry] of extraPrepared) {
            if (chainsSameOrSuccessionDescendant(ws, sub, snap, rec.to, cg)) {
              stagedChains.set(cg, entry);
            }
          }
        }
      }
      if (!tipSignerActive && !callerActive) {
        return { status: 400, body: { code: "vault_invalid", error: "sync vault reset tip requires active signing device or caller device on active target/descendant chain" } };
      }
    } else {
      const why = vaultResetHistoryOk(ws, sub, mergedChain, rec);
      if (why !== null) return { status: 400, body: { code: "vault_invalid", error: why } };
    }

    // P1-1 / R5 Opus P1-2: Enforce strict `prev` linkage only; `from` is display/revert metadata
    // (cryptographic authority comes from `to` chain signatures, `from != to`, safe-mode 403 gate,
    // and Rule 0 `safe_root` lock selection).
    if (rec.gen === 1) {
      if (rec.prev !== "") {
        return { status: 400, body: { code: "vault_invalid", error: "gen=1 vault reset must have empty prev" } };
      }
    } else {
      if (rec.prev === "") {
        return { status: 400, body: { code: "vault_invalid", error: "gen>1 vault reset must reference parent hash in prev" } };
      }
      const parent = existingByHash.get(rec.prev);
      if (parent === undefined || parent.rec.gen + 1 !== rec.gen) {
        return {
          status: 409,
          body: {
            code: "vault_reset_conflict",
            error: "parent vault reset record is missing; send full chain",
            ...preState,
          },
        };
      }
    }

    // R3 P0-A / R4 P2-1: Interactive tip must advance past current winner AND link directly to `preWinHash`.
    if (isPrimary && (rec.gen <= preWinGen || (preWinGen > 0 && rec.prev !== preWinHash))) {
      return {
        status: 409,
        body: {
          code: "vault_reset_conflict",
          error: preWinGen > 0 && rec.prev !== preWinHash
            ? "vault reset prev does not match the station's current winner"
            : "vault reset does not advance past the station's current generation",
          ...preState,
        },
      };
    }

    existingByHash.set(recHash, { rec, hash: recHash });
    prepared.push({ rec, hash: recHash, alreadyExists: false });
  }

  const newItems = prepared.filter((p) => !p.alreadyExists);
  if (newItems.length === 0) {
    const last = prepared[prepared.length - 1]!;
    return {
      status: 200,
      body: {
        ok: true,
        idempotent: true,
        winnerChanged: false,
        winner: preWin,
        winnerHash: preWinHash,
        hash: preWinHash || last.hash,
        reset: last.rec,
        accepted: 0,
        resetsAccepted: 0,
        serves: ["vault-reset"],
        cancelled: [],
      },
    };
  }
  if (preResets.length + newItems.length > MAX_RESET_ROWS_PER_SUB) {
    return { status: 429, body: { code: "vault_reset_limit", error: "too many vault reset records stored for this member" } };
  }

  // R6/R7: Preflight Rule 0 lock selection using in-memory `stagedChains` BEFORE persisting any new chain
  // to disk so a 409 rejection never consumes `CHAINS_A_PERSON` quota or mutates `person-chains.json`.
  const tipBeforeCommit = prepared[prepared.length - 1]!;
  if (mode === "interactive" && !isSafeMode && !tipBeforeCommit.alreadyExists) {
    const candidateSubResets = [...preResets, ...newItems.map((p) => p.rec)];
    const { winner: candWin } = selectWinningReset(ws, sub, candidateSubResets);
    if (candWin !== null) {
      const safeRoots = stId ? lockOffSafeRoots(d.cloud.lockOff(at), stId) : new Map<string, string>();
      const candAllResets = [...held.resets(ws), ...newItems.map((p) => p.rec)];
      const candHeld: ResetHeld = {
        version: () => -1,
        vaults: (w) => held.vaults(w),
        boxes: (w) => held.boxes(w),
        resets: (w) => (w === ws ? candAllResets : held.resets(w)),
        certOk: (l, c) => held.certOk(l, c),
        resetOk: (l, r) => held.resetOk(l, r),
      };
      const candChains = {
        version: () => -1,
        every: () => snapshotChainsOf(pc, stagedChains),
        ...(pc.heardIn ? {
          heardIn: (w: string) => {
            const merged = new Map<string, unknown[]>();
            for (const [g, cs] of pc.heardIn!(w)) merged.set(g, stagedChains.get(g)?.chain ?? cs);
            for (const [g, s] of stagedChains) if (!merged.has(g)) merged.set(g, s.chain);
            return [...merged.entries()];
          },
        } : {}),
      };
      const candLock = personalVaultLock({}, ws, { chains: candChains, members: seenDevicesOf(d.cloud) }, candHeld, safeRoots);
      if (!candLock.persons.get(sub)) {
        return {
          status: 409,
          body: {
            code: "vault_reset_conflict",
            error: "vault reset conflicted with a concurrent update",
            ...preState,
          },
        };
      }
    }
  }

  // Persist merged chains before DB commit so a crash right after commit still has every `to_root` on disk.
  for (const staged of stagedChains.values()) {
    staged.commit();
  }

  const maxBatchGen = Math.max(preWinGen, ...prepared.map((p) => p.rec.gen));
  const prevMemGen = !isSafeMode && d.beginReset ? d.beginReset(ws, sub, maxBatchGen) : 0;
  let cancelledRequests: Request[] = [];
  let conflict: { gen: number; prev: string; from: string; winner: VaultReset | null; winnerHash: string; resets: VaultReset[] } | null = null;
  let insertedCount = 0;
  let winnerChanged = false;
  let finalWin: VaultReset | null = null;
  let finalWinHash = "";
  const nowMs = d.now();

  const owners = isSafeMode ? null : (d.requestOwners?.(ws) ?? null);
  d.db.exec("BEGIN IMMEDIATE");
  try {
    const curResets = d.vaults.resets(ws, sub);
    const { winner: curWin } = selectWinningReset(ws, sub, curResets);
    const curWinGen = curWin?.gen ?? 0;
    const curWinHash = curWin ? safeHashOf(curWin) ?? "" : "";
    const tip = prepared[prepared.length - 1]!;
    if (mode === "interactive" && !tip.alreadyExists && (tip.rec.gen <= curWinGen || (curWinGen > 0 && tip.rec.prev !== curWinHash))) {
      d.db.exec("ROLLBACK");
      conflict = currentResetState(d, ws, sub, held);
    } else {
      const insertStmt = d.db.prepare(
        "INSERT OR IGNORE INTO vault_resets (ws, sub, gen, hash, prev, from_root, to_root, device, at, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const p of newItems) {
        const res = insertStmt.run(ws, sub, p.rec.gen, p.hash, p.rec.prev, p.rec.from, p.rec.to, p.rec.device, p.rec.at, JSON.stringify(p.rec));
        if (Number(res.changes) > 0) insertedCount++;
      }
      const afterResets = d.vaults.resets(ws, sub);
      const { winner: afterWin } = selectWinningReset(ws, sub, afterResets);
      if (afterWin !== null) {
        finalWin = afterWin;
        finalWinHash = safeHashOf(afterWin) ?? "";
        if (finalWinHash !== curWinHash) {
          winnerChanged = true;
          // While workspace safe mode is active, the workspace lock is sole authority; `station_move`
          // importing historical `vault_resets` must not revoke live safe-mode grants/requests.
          // If safe mode is later disabled and a historically imported reset's `from` happens to
          // match `safe_root` so it takes effect, any pending requests left from safe mode are
          // cleaned up by the next reset.
          if (!isSafeMode) {
            cancelledRequests = zeroLeakCleanupInTx(d.db, ws, sub, owners, afterWin, finalWinHash, nowMs);
          }
        }
      }
      d.db.exec("COMMIT");
    }
  } catch (e) {
    try { d.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    if (!isSafeMode) d.endReset?.(ws, sub, prevMemGen);
    return { status: 500, body: { code: "vault_error", error: e instanceof Error ? e.message : String(e) } };
  }

  if (conflict !== null) {
    if (!isSafeMode) d.endReset?.(ws, sub, prevMemGen);
    return {
      status: 409,
      body: { code: "vault_reset_conflict", error: "vault reset conflicted with a concurrent update", ...conflict },
    };
  }

  d.vaults.noteResetWritten();
  if (winnerChanged && finalWin !== null && !isSafeMode) {
    d.endReset?.(ws, sub, Math.max(prevMemGen, finalWin.gen));
    d.applyResetCleanup?.(ws, sub, cancelledRequests, owners ?? undefined);
    d.tellGrantsChanged?.(ws);
    d.tellReset?.(finalWin, finalWinHash);
  } else if (!isSafeMode) {
    d.endReset?.(ws, sub, prevMemGen);
  }

  const last = prepared[prepared.length - 1]!;
  return {
    status: 200,
    body: {
      ok: true,
      idempotent: insertedCount === 0,
      winnerChanged,
      winner: finalWin,
      winnerHash: finalWinHash,
      hash: finalWinHash || last.hash,
      reset: last.rec,
      accepted: insertedCount,
      resetsAccepted: insertedCount,
      serves: ["vault-reset"],
      cancelled: cancelledRequests.map((r) => r.id),
    },
  };
}

export function handlePutVaultReset(
  d: ResetHandlerDeps,
  viewer: Viewer,
  rawBody: unknown,
  held: ResetHeld,
): ResetResult {
  const obj = rawBody !== null && typeof rawBody === "object" ? (rawBody as Record<string, unknown>) : {};
  const mode: ResetApplyMode = obj.mode === "sync" ? "sync" : "interactive";
  const hasChain = Array.isArray(obj.chain) && obj.chain.length > 0;
  let items: VaultReset[] = [];
  let primaryTo = "";
  let explicitResetHash = "";
  if (hasChain) {
    items = [...(obj.chain as VaultReset[])];
    if (obj.reset !== null && typeof obj.reset === "object") {
      const rb = obj.reset as VaultReset;
      primaryTo = typeof rb.to === "string" ? rb.to : "";
      explicitResetHash = safeHashOf(rb) ?? "";
      if (explicitResetHash === "" || !items.some((it) => safeHashOf(it) === explicitResetHash)) {
        items.push(rb);
      }
    }
    if (mode === "interactive" && explicitResetHash !== "") {
      const sortedCheck = [...items].sort((a, b) => (a?.gen ?? 0) - (b?.gen ?? 0));
      const tipHash = safeHashOf(sortedCheck[sortedCheck.length - 1]!) ?? "";
      if (tipHash !== explicitResetHash) {
        return { status: 400, body: { code: "vault_invalid", error: "interactive vault reset must be the highest-generation tip of chain" } };
      }
    }
  } else {
    const rb = (obj.reset !== null && typeof obj.reset === "object" ? obj.reset : obj) as VaultReset;
    primaryTo = typeof rb?.to === "string" ? rb.to : "";
    items = [rb];
  }
  const carriedChains = collectCarriedChains(obj, primaryTo);
  return applyResetBatch(
    d,
    viewer.workspace,
    viewer.sub,
    viewer.device ?? "",
    items,
    carriedChains,
    mode,
    held,
  );
}

export type ResetLiveCleanup = Pick<ResetHandlerDeps, "beginReset" | "endReset" | "applyResetCleanup" | "requestOwners">;

const LIVE_CLEANUP = new WeakMap<DatabaseSync, ResetLiveCleanup>();

/// Lets `VaultLive` register its in-memory reset guards so `move.vault.put` shares the exact same cleanup path.
export function registerResetLiveCleanup(db: DatabaseSync, hooks: ResetLiveCleanup): void {
  LIVE_CLEANUP.set(db, hooks);
}

// Reusable acceptance entry point for `move.vault.put` (P0-4).
export function applyResetEntriesForMove(
  d: ResetHandlerDeps,
  ws: string,
  ownerSub: string,
  resets: VaultReset[],
  resetChains: Map<string, unknown[]>,
  held: ResetHeld,
): { ok: true; accepted: number } | { ok: false; error: string } {
  if (resets.length === 0) return { ok: true, accepted: 0 };
  const live = LIVE_CLEANUP.get(d.db);
  const eff: ResetHandlerDeps = live !== undefined
    ? {
        ...d,
        beginReset: d.beginReset ?? live.beginReset,
        endReset: d.endReset ?? live.endReset,
        applyResetCleanup: d.applyResetCleanup ?? live.applyResetCleanup,
        requestOwners: d.requestOwners ?? live.requestOwners,
      }
    : d;
  const res = applyResetBatch(eff, ws, ownerSub, "", resets, resetChains, "move", held);
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, error: `move vault resets rejected (${res.status}): ${JSON.stringify(res.body)}` };
  }
  return { ok: true, accepted: typeof res.body.resetsAccepted === "number" ? res.body.resetsAccepted : 0 };
}

export function isSubOfChain(chain: unknown[]): string | null {
  return subOf(chain);
}
