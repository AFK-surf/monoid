// ActivityKit tokens are private to one sign-in session. The registration contains only
// opaque routes, salted-by-workspace digests, phase codes and clocks. Never store a notice.
import type { DirectoryDb } from "./directory/db";

const phases = ["approval", "reply", "attention", "running", "failed", "done", "unavailable"] as const;
type Phase = typeof phases[number];
interface LiveRow {
  id: string;
  number: number;
  phase: Phase;
  since: number;
}
interface AgentState {
  phase: Phase;
  at: number;
  turnOrder?: number;
}
interface Selection extends LiveRow {
  tag: string;
  agents?: Record<string, AgentState>;
  at: number;
  turnOrder?: number;
}
export interface LiveRegistration {
  group: string;
  token: string;
  app: string;
  sandbox: boolean;
  workspace: string;
  revision: number;
  expires: number;
  rows: Selection[];
}
export interface LiveChange {
  to: string[];
  tag: string;
  phase: Phase;
  at: number;
  turnOrder?: number;
}
export interface LivePush {
  token: string;
  app: string;
  sandbox: boolean;
  urgent: boolean;
  aps: {
    timestamp: number;
    event: "update" | "end";
    "content-state": { rows: LiveRow[]; version: number };
    "stale-date"?: number;
    "dismissal-date"?: number;
  };
}

const uuid = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(x);
const millis = (x: unknown, max: number): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0 && x <= max;
const validTurnOrder = (x: unknown): number | undefined => typeof x === "number" && Number.isSafeInteger(x) && x >= 1 ? x : undefined;
const lifetime = 8 * 3600_000;

function preservedTurnOrder(prevPhase: Phase, prevOrder: number | undefined, nextPhase: Phase): number | undefined {
  if (prevOrder === undefined) return undefined;
  // A fresh foreground refresh moving from a turn outcome back to `running` can only reflect a subsequent turn.
  return prevPhase !== "running" && nextPhase === "running" ? prevOrder + 1 : prevOrder;
}

function supersedes(
  curPhase: Phase,
  curAt: number,
  curOrder: number | undefined,
  inPhase: Phase,
  inAt: number,
  inOrder: number | undefined,
): boolean {
  if (curOrder !== undefined) {
    // Once an agent has observed a numbered turnOrder, delayed unnumbered legacy events must not override it.
    if (inOrder === undefined) return false;
    if (inOrder !== curOrder) return inOrder > curOrder;
    // Within one turn, lifecycle moves from `running` to its outcome/request, never back to `running`.
    if (curPhase === "running" && inPhase !== "running") return true;
    if (curPhase !== "running" && inPhase === "running") return false;
    return inAt >= curAt;
  }
  return inAt >= curAt;
}

function batchPreferred(prev: LiveChange, next: LiveChange): boolean {
  const prevOrd = validTurnOrder(prev.turnOrder);
  const nextOrd = validTurnOrder(next.turnOrder);
  if (prevOrd !== undefined && nextOrd === undefined) return false;
  if (prevOrd === undefined && nextOrd !== undefined) return true;
  return supersedes(prev.phase, prev.at, prevOrd, next.phase, next.at, nextOrd);
}

export function liveRegistration(input: Record<string, unknown>, now: number): LiveRegistration | null {
  const { workspace, revision } = input;
  if (typeof workspace !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(workspace) ||
      !millis(revision, now + 60_000) || revision < now - lifetime) return null;
  const r = input.registration as Record<string, unknown> | undefined;
  if (!r || !uuid(r.group) || typeof r.app !== "string" || !r.app || r.app.length > 200 ||
      (r.sandbox !== undefined && typeof r.sandbox !== "boolean") ||
      typeof r.token !== "string" || !/^(?:[a-f0-9]{2}){32,256}$/i.test(r.token) ||
      !millis(r.expires, now + lifetime + 60_000) || r.expires <= now ||
      !Array.isArray(r.rows) || r.rows.length > 8) return null;
  const rows: Selection[] = [];
  const claimed = new Set<string>();
  for (const row of r.rows) {
    if (!row || !uuid(row.id) || !Number.isSafeInteger(row.number) || row.number < 1 || row.number > 99999 ||
        !phases.includes(row.phase) || !millis(row.since, now + 60_000) ||
        typeof row.tag !== "string" || !/^[a-f0-9]{64}$/.test(row.tag) ||
        rows.some((prev) => prev.id === row.id || prev.tag === row.tag || prev.number === row.number)) return null;
    const agents: Record<string, AgentState> = {};
    if (row.agents !== undefined) {
      if (!row.agents || typeof row.agents !== "object" || Array.isArray(row.agents) || Object.keys(row.agents).length > 32) return null;
      for (const [tag, phase] of Object.entries(row.agents)) {
        if (!/^[a-f0-9]{64}$/.test(tag) || !phases.includes(phase as Phase)) return null;
        agents[tag] = { phase: phase as Phase, at: revision };
      }
    }
    const tags = Object.keys(agents);
    if ([row.tag, ...tags].some((tag) => claimed.has(tag))) return null;
    for (const tag of [row.tag, ...tags]) claimed.add(tag);
    rows.push({ id: row.id, number: row.number, phase: row.phase, since: row.since, tag: row.tag, at: revision,
      ...(tags.length ? { agents } : {}) });
  }
  return { group: r.group, app: r.app, sandbox: r.sandbox === true, token: r.token.toLowerCase(), workspace,
    revision, expires: Math.min(r.expires, now + lifetime), rows };
}

// Chat IDs survive a handoff. Only globally unique chat keys may match the receiving Station;
// local session names must include the Station. The signed sender and each recipient must both
// be members of this workspace. The app still resolves and authorizes the route on every tap.
export async function activityTag(workspace: string, station: string, session: string): Promise<string> {
  const path = /^chat:c-[0-9a-f]{32}$/.test(session) ? workspace : workspace + "/" + station;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path + "/" + session));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

interface Snapshot extends LiveRegistration {
  timestamp: number;
  // Row numbers are never reused within a group. A completed chat cannot be resurrected by
  // a stale token rotation while another chat is still running.
  highWater: number;
}

function write(db: DirectoryDb, sub: string, sid: string, state: Snapshot): void {
  // An empty selection is a tombstone without a credential. Late registrations cannot reopen it.
  const token = state.rows.length ? state.token : null;
  db.run(`INSERT OR REPLACE INTO activity_push (sub, sid, workspace, expires, token, snapshot)
          VALUES (?, ?, ?, ?, ?, ?)`, sub, sid, state.workspace, state.expires, token,
          JSON.stringify({ ...state, token: token ?? "" }));
}

export function dropActivity(db: DirectoryDb, token: string): void {
  const [saved] = db.rows("SELECT snapshot, sub, sid FROM activity_push WHERE token = ?", token);
  if (!saved) return;
  const state: Snapshot = JSON.parse(saved.snapshot as string);
  write(db, saved.sub as string, saved.sid as string, { ...state, rows: [] });
}

export function saveActivity(db: DirectoryDb, sub: string, sid: string, reg: LiveRegistration): boolean {
  const [saved] = db.rows("SELECT snapshot FROM activity_push WHERE sub = ? AND sid = ?", sub, sid);
  const old: Snapshot | undefined = saved && JSON.parse(saved.snapshot as string);
  if (old && (old.revision >= reg.revision || (old.group === reg.group && !old.rows.length))) return true;
  if (!reg.rows.length && old && old.group !== reg.group) return true;
  if (reg.rows.length && !db.rows("SELECT 1 FROM members WHERE workspace = ? AND sub = ?", reg.workspace, sub).length) return false;
  if (db.rows("SELECT 1 FROM activity_push WHERE token = ? AND (sub <> ? OR sid <> ?)", reg.token, sub, sid).length) return false;
  const same = old?.group === reg.group;
  if (same) {
    if (old.workspace !== reg.workspace || old.app !== reg.app) return false;
    // A token rotation must not overwrite a newer transition from the Station.
    reg.expires = Math.min(old.expires, reg.expires);
    reg.rows = reg.rows.filter((row) => {
      const previous = old.rows.find((r) => r.id === row.id && r.number === row.number);
      if (!previous) return row.number > old.highWater;
      if (previous.tag !== row.tag) return true; // a local key moved to a new Station
      const hasTurnOrder = previous.turnOrder !== undefined || Object.values(previous.agents ?? {}).some((agent) => agent.turnOrder !== undefined);
      const rotation = old.token !== reg.token && (row.since === previous.since || ((previous.at > old.revision || hasTurnOrder) && row.since <= old.revision));
      if (previous.at > reg.revision || (row.since > 0 && row.since < previous.since && previous.at > old.revision) || (rotation && hasTurnOrder)) {
        Object.assign(row, previous);
      } else if (previous.phase === row.phase) {
        row.at = previous.at;
        if (!row.agents && previous.turnOrder !== undefined) row.turnOrder = previous.turnOrder;
        // A token can rotate without a new reading. Some agents may have finished
        // without changing the row, so the phone never saw their completion.
        for (const [tag, agent] of Object.entries(row.agents ?? {})) {
          const oldAgent = previous.agents?.[tag];
          if (oldAgent && (rotation || oldAgent.phase === agent.phase)) Object.assign(agent, oldAgent);
          else if (oldAgent?.turnOrder !== undefined) {
            const kept = preservedTurnOrder(oldAgent.phase, oldAgent.turnOrder, agent.phase);
            if (kept !== undefined) agent.turnOrder = kept;
          }
        }
      } else {
        if (!row.agents && previous.turnOrder !== undefined) {
          const kept = preservedTurnOrder(previous.phase, previous.turnOrder, row.phase);
          if (kept !== undefined) row.turnOrder = kept;
        }
        for (const [tag, agent] of Object.entries(row.agents ?? {})) {
          const oldAgent = previous.agents?.[tag];
          if (oldAgent && (rotation || oldAgent.phase === agent.phase)) Object.assign(agent, oldAgent);
          else if (oldAgent?.turnOrder !== undefined) {
            const kept = preservedTurnOrder(oldAgent.phase, oldAgent.turnOrder, agent.phase);
            if (kept !== undefined) agent.turnOrder = kept;
          }
        }
      }
      return true;
    });
  }
  const highWater = Math.max(same ? old.highWater : 0, ...reg.rows.map((r) => r.number));
  write(db, sub, sid, { ...reg, highWater, timestamp: same ? old.timestamp : 0 });
  return true;
}

// A Station sends turn events for individual agents. A chat finishes only when its last
// agent finishes. A pending decision stays ahead of concurrent work on another agent.
function aggregate(row: Selection, change: LiveChange): Phase {
  const ord = validTurnOrder(change.turnOrder);
  if (!row.agents) {
    if (ord !== undefined) row.turnOrder = ord;
    return change.phase;
  }
  row.agents[change.tag] = { phase: change.phase, at: change.at, ...(ord !== undefined ? { turnOrder: ord } : {}) };
  const active = Object.values(row.agents).map((agent) => agent.phase);
  for (const phase of ["approval", "reply", "attention", "running", "failed", "unavailable"] as const) {
    if (active.includes(phase)) return phase;
  }
  return "done";
}

// Apply one signed batch synchronously in the directory object. Concurrent Stations therefore
// can't lose each other's rows. One snapshot per changed device, with a strictly newer APNs clock.
export function activityPushes(db: DirectoryDb, station: string, workspace: string, changes: LiveChange[], now: number): LivePush[] {
  if (!changes.length || !db.memberships(station).includes(workspace)) return [];
  if (!db.rows("SELECT 1 FROM activity_push WHERE workspace = ? AND expires > ? AND token IS NOT NULL LIMIT 1", workspace, now).length) return [];
  db.lowerEmails();
  const byViewer = new Map<string, LiveChange[]>();
  for (const change of changes) {
    if (!millis(change.at, now + 60_000)) continue;
    for (const to of change.to) {
      const key = to.toLowerCase();
      const list = byViewer.get(key) ?? [];
      list.push(change);
      byViewer.set(key, list);
    }
  }
  const targets = db.rows(
    `SELECT a.sub, a.sid, a.snapshot, u.email_lower FROM activity_push a
     JOIN members m ON m.workspace = a.workspace AND m.sub = a.sub JOIN users u ON u.sub = a.sub
     WHERE a.workspace = ? AND a.expires > ? AND a.token IS NOT NULL
       AND u.email_lower IN (SELECT value FROM json_each(?)) LIMIT 200`,
    workspace, now, JSON.stringify([...byViewer.keys()]),
  );
  const pushes: LivePush[] = [];
  for (const t of targets) {
    const state: Snapshot = JSON.parse(t.snapshot as string);
    let changed = false, urgent = false, touched = false;
    const ordered = byViewer.get(t.email_lower as string) ?? [];
    const winners = new Map<string, LiveChange>();
    for (const change of ordered) {
      const row = state.rows.find((r) => r.tag === change.tag || r.agents?.[change.tag] !== undefined);
      // A failed chat can retry on another device while a sibling keeps the group alive.
      if (!row || row.phase === "done") continue;
      const cur = row.agents?.[change.tag];
      const curPhase = cur ? cur.phase : row.phase;
      const curAt = cur ? cur.at : row.at;
      const curOrder = validTurnOrder(cur ? cur.turnOrder : row.turnOrder);
      const inOrder = validTurnOrder(change.turnOrder);
      // Batches for different agents can arrive out of order. Only a newer event for
      // this agent (by per-agent turnOrder when present, else wall clock) supersedes it.
      if (!supersedes(curPhase, curAt, curOrder, change.phase, change.at, inOrder)) continue;
      const prev = winners.get(change.tag);
      if (!prev || batchPreferred(prev, change)) winners.set(change.tag, change);
    }
    for (const change of [...winners.values()].sort((a, b) => a.at - b.at)) {
      const row = state.rows.find((r) => r.tag === change.tag || r.agents?.[change.tag] !== undefined);
      if (!row || row.phase === "done") continue;
      const phase = aggregate(row, change);
      row.at = Math.max(row.at, change.at);
      touched = true;
      if (row.phase === phase) continue;
      if (phase !== "running" || row.phase !== "unavailable") urgent = true;
      row.phase = phase;
      row.since = change.at;
      changed = true;
    }
    if (!changed) {
      if (touched) write(db, t.sub as string, t.sid as string, state);
      continue;
    }
    const ended = state.rows.every((r) => r.phase === "failed" || r.phase === "done");
    if (!ended) state.rows = state.rows.filter((r) => r.phase !== "done");
    const rows = state.rows.map(({ id, number, phase, since }) => ({ id, number, phase, since }));
    const timestamp = Math.max(Math.floor(now / 1000), state.timestamp + 1);
    const aps: LivePush["aps"] = { timestamp, event: ended ? "end" : "update", "content-state": { rows, version: state.revision },
      ...(ended ? { "dismissal-date": Math.floor(now / 1000) + 60 } : { "stale-date": Math.floor(now / 1000) + 900 }) };
    pushes.push({ app: state.app, token: state.token, sandbox: state.sandbox, urgent, aps });
    state.timestamp = timestamp;
    if (ended) state.rows = [];
    write(db, t.sub as string, t.sid as string, state);
  }
  return pushes;
}
