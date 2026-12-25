// What a rig's person or a chat ended reaches the rig before anything that needs a grant goes there. A revoke or a
// release still queued for a rig (rigs/carry.ts `rig_outbox`) holds what this station sends that rig in that workspace
// until it is brought, and refuses it when it cannot be. With none queued nothing waits and nothing more is sent. The
// two ways to a rig, `peerCall` (tasks, files, syncs, vault runs) and `PeerHttp.stream` (devices and forwarded ports),
// are where it is looked at: as they begin, and once more as their stream opened, before its first byte, since a dial
// takes long enough for a grant to end meanwhile. The Pion station's: host_mesh `rig_gate.pion`.

/// Methods allowed in a rig workspace (explicit allowlist so mixed-mode stations never expose full-station RPCs to rig workspaces).
const RIG_ALLOWED_EXACT: ReadonlySet<string> = new Set([
  "describe", "session.close", "session.size", "vault.run", "vault.capture", "vault.capabilities", "vault.revoke",
]);
export function isRigAllowed(method: string): boolean {
  return RIG_ALLOWED_EXACT.has(method)
    || method.startsWith("rig.")
    || method.startsWith("task.")
    || method.startsWith("file.")
    || method.startsWith("sync.");
}

/// What a station asks of a rig without a grant: how it is and who may use it, what its person signed, and what reads
/// back, stops or clears what a chat of that station ran here (keyed by that station and session: jobs/remote.ts).
export const UNGATED: ReadonlySet<string> = new Set([
  "describe", "task.get", "task.gets", "task.log", "task.list", "task.stop", "task.files", "task.collected", "task.mirrors", "task.clean",
  "file.get", "sync.abort", "sync.changes", "session.close", "session.size", "vault.capabilities", "vault.revoke",
]);

/// Whether a rig answers `method` only under a grant.
export const rigNeedsGrant = (method: unknown): boolean =>
  typeof method === "string" && isRigAllowed(method) && !UNGATED.has(method) && !method.startsWith("rig.");

/// How long what is queued for a rig is waited for before what was asked is refused.
export const RIG_BRING_MS = 15_000;

/// Till when one request may wait for its rig to be told, on the clock of what brings it: set as it first waits and kept
/// over each wait after, so a grant ended again never gives it longer.
export type RigWait = { until: number | null };

/// Said to the agent for what was not sent: why, and what to do.
export const RIG_NOT_BROUGHT = "nothing was sent to that station: a grant on it was ended, and the station has not been told yet. It is told again by itself. Check with station_list that it is online, then ask again; if this chat's own grant ended, ask for a new one with station_use";
