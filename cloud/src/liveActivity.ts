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
  lastPhase?: Phase;
}
interface Selection extends LiveRow {
  tag: string;
  agents?: Record<string, AgentState>;
  at: number;
  turnOrder?: number;
  lastPhase?: Phase;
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

const phasePriority = ["approval", "reply", "attention", "running", "failed", "unavailable"] as const;

function effectivePhase(phase: Phase, lastPhase?: Phase): Phase {
  return phase === "unavailable" && lastPhase ? lastPhase : phase;
}

function nextLastPhase(prevPhase: Phase, prevLastPhase: Phase | undefined, nextPhase: Phase): Phase | undefined {
  if (nextPhase !== "unavailable") return undefined;
  const eff = effectivePhase(prevPhase, prevLastPhase);
  return eff !== "unavailable" ? eff : undefined;
}

function preservedTurnOrder(
  prevPhase: Phase,
  prevLastPhase: Phase | undefined,
  prevOrder: number | undefined,
  nextPhase: Phase,
): number | undefined {
  if (prevOrder === undefined) return undefined;
  const effPrev = effectivePhase(prevPhase, prevLastPhase);
  // A fresh foreground refresh moving from a turn outcome back to `running` reflects a subsequent turn;
  // transient `running -> unavailable -> running` reconnects to the same turn, whereas
  // `approval/reply/attention/failed/done -> unavailable -> running` still advances past the prior turn.
  if (effPrev !== "running" && effPrev !== "unavailable" && nextPhase === "running") {
    return prevOrder < Number.MAX_SAFE_INTEGER ? prevOrder + 1 : Number.MAX_SAFE_INTEGER;
  }
  return prevOrder;
}

function supersedes(
  curPhase: Phase,
  curLastPhase: Phase | undefined,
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
    const effCur = effectivePhase(curPhase, curLastPhase);
    // Within one turn, lifecycle moves from `running` to its outcome/request (and any active state to `done`),
    // never back from a turn outcome to `running`.
    if (effCur === "running" && inPhase !== "running") return true;
    if (effCur !== "running" && inPhase === "running") return false;
    if (curPhase === "unavailable" && effCur === "running" && inPhase === "running") return true;
    if (effCur !== "done" && inPhase === "done") return true;
    return inAt >= curAt;
  }
  // Without an established `turnOrder`, only events at or after `curAt` may override foreground phase.
  return inAt >= curAt;
}

function canSeedTurnOrder(
  curPhase: Phase,
  curAt: number,
  curOrder: number | undefined,
  rowSince: number,
  inPhase: Phase,
  inAt: number,
  inOrder: number | undefined,
): boolean {
  if (curOrder !== undefined || inOrder === undefined || inAt >= curAt) return false;
  // Separate seeding `turnOrder` from overriding foreground phase: only accept a lagging-clock
  // numbered event when it matches the live foreground phase at or after `row.since`.
  return curPhase !== "done" && inPhase === curPhase && inAt >= rowSince;
}

function previousAgentsOf(row: Selection): Record<string, AgentState> {
  if (row.agents) return row.agents;
  const ord = validTurnOrder(row.turnOrder);
  return {
    [row.tag]: {
      phase: row.phase,
      at: row.at,
      ...(ord !== undefined ? { turnOrder: ord } : {}),
      ...(row.lastPhase ? { lastPhase: row.lastPhase } : {}),
    },
  };
}

function aggregateAgents(agents: Record<string, AgentState>): Phase {
  const active = Object.values(agents).map((agent) => agent.phase);
  for (const phase of phasePriority) {
    if (active.includes(phase)) return phase;
  }
  return "done";
}

function batchPreferred(prev: LiveChange, next: LiveChange): boolean {
  const prevOrd = validTurnOrder(prev.turnOrder);
  const nextOrd = validTurnOrder(next.turnOrder);
  if (prevOrd !== undefined && nextOrd === undefined) return false;
  if (prevOrd === undefined && nextOrd !== undefined) return true;
  return supersedes(prev.phase, undefined, prev.at, prevOrd, next.phase, next.at, nextOrd);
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
      const prevAgents = previousAgentsOf(previous);
      const tokenRotated = old.token !== reg.token;
      if (row.agents) {
        delete row.turnOrder;
        delete row.lastPhase;
        const incomingAgents = Object.entries(row.agents).map(([tag, agent]) => [tag, { ...agent }] as const);
        const incomingActive = incomingAgents.some(([, agent]) => agent.phase !== "done");
        let allKeptPrevious = true;
        for (const [tag, agent] of Object.entries(row.agents)) {
          const oldAgent = prevAgents[tag];
          if (!oldAgent) {
            allKeptPrevious = false;
            continue;
          }
          const oldOrd = validTurnOrder(oldAgent.turnOrder);
          const agentRotation =
            tokenRotated &&
            (row.since === previous.since || ((oldAgent.at > old.revision || oldOrd !== undefined) && row.since <= old.revision));
          const agentKeepPrevious =
            oldAgent.at > reg.revision ||
            (row.since > 0 && row.since < previous.since && oldAgent.at > old.revision) ||
            (agentRotation && oldOrd !== undefined);
          // Stale client-side `unavailable` must never overwrite a fresh active reconnect on rotation.
          const staleUnavailable = oldAgent.phase === "unavailable" && agent.phase !== "unavailable" && oldAgent.at <= reg.revision;
          if (!staleUnavailable && (agentKeepPrevious || agentRotation || oldAgent.phase === agent.phase)) {
            agent.phase = oldAgent.phase;
            agent.at = oldAgent.at;
            if (oldOrd !== undefined) agent.turnOrder = oldOrd;
            if (oldAgent.lastPhase) agent.lastPhase = oldAgent.lastPhase;
            if (!agentKeepPrevious) allKeptPrevious = false;
          } else {
            allKeptPrevious = false;
            const lp = nextLastPhase(oldAgent.phase, oldAgent.lastPhase, agent.phase);
            if (lp) agent.lastPhase = lp;
            if (oldOrd !== undefined) {
              const kept = preservedTurnOrder(oldAgent.phase, oldAgent.lastPhase, oldOrd, agent.phase);
              if (kept !== undefined) agent.turnOrder = kept;
            }
          }
        }
        row.phase = aggregateAgents(row.agents);
        if (incomingActive && row.phase === "done") {
          allKeptPrevious = false;
          for (const [tag, inc] of incomingAgents) {
            if (inc.phase === "done") continue;
            const oldAgent = prevAgents[tag];
            const oldOrd = validTurnOrder(oldAgent?.turnOrder);
            const kept = oldAgent ? preservedTurnOrder(oldAgent.phase, oldAgent.lastPhase, oldOrd, inc.phase) : undefined;
            const lp = oldAgent ? nextLastPhase(oldAgent.phase, oldAgent.lastPhase, inc.phase) : undefined;
            row.agents[tag] = {
              phase: inc.phase,
              at: inc.at,
              ...(kept !== undefined ? { turnOrder: kept } : {}),
              ...(lp ? { lastPhase: lp } : {}),
            };
          }
          row.phase = aggregateAgents(row.agents);
        }
        row.at = Math.max(...Object.values(row.agents).map((agent) => agent.at));
        if (allKeptPrevious && row.phase === previous.phase) row.since = previous.since;
      } else {
        const oldAgent = prevAgents[row.tag];
        const oldOrd = validTurnOrder(oldAgent?.turnOrder);
        if (oldAgent) {
          const agentRotation =
            tokenRotated &&
            (row.since === previous.since || ((oldAgent.at > old.revision || oldOrd !== undefined) && row.since <= old.revision));
          const agentKeepPrevious =
            oldAgent.at > reg.revision ||
            (row.since > 0 && row.since < previous.since && oldAgent.at > old.revision) ||
            (agentRotation && oldOrd !== undefined);
          // Never wedge a live single-agent row at `done`, and never let stale `unavailable` block a fresh reconnect.
          const wouldWedgeDone = oldAgent.phase === "done" && row.phase !== "done";
          const staleUnavailable = oldAgent.phase === "unavailable" && row.phase !== "unavailable" && oldAgent.at <= reg.revision;
          if (!wouldWedgeDone && !staleUnavailable && (agentKeepPrevious || agentRotation || oldAgent.phase === row.phase)) {
            row.phase = oldAgent.phase;
            row.at = oldAgent.at;
            if (agentKeepPrevious && row.phase === previous.phase) row.since = previous.since;
            if (oldOrd !== undefined) row.turnOrder = oldOrd;
            if (oldAgent.lastPhase) row.lastPhase = oldAgent.lastPhase;
          } else {
            const lp = nextLastPhase(oldAgent.phase, oldAgent.lastPhase, row.phase);
            if (lp) row.lastPhase = lp;
            else delete row.lastPhase;
            if (oldOrd !== undefined) {
              const kept = preservedTurnOrder(oldAgent.phase, oldAgent.lastPhase, oldOrd, row.phase);
              if (kept !== undefined) row.turnOrder = kept;
            }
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
    const byRow = new Map<Selection, LiveChange[]>();
    for (const change of ordered) {
      const row = state.rows.find((r) => r.tag === change.tag || r.agents?.[change.tag] !== undefined);
      // A failed chat can retry on another device while a sibling keeps the group alive.
      if (!row || row.phase === "done") continue;
      const list = byRow.get(row) ?? [];
      list.push(change);
      byRow.set(row, list);
    }
    for (const [row, rowChanges] of byRow) {
      if (!row.agents) {
        const curOrder = validTurnOrder(row.turnOrder);
        const hasNumbered = curOrder !== undefined || rowChanges.some((c) => validTurnOrder(c.turnOrder) !== undefined);
        if (!hasNumbered) {
          for (const change of [...rowChanges].sort((a, b) => a.at - b.at)) {
            if (row.phase === "done") break;
            if (change.at < row.at) continue;
            row.at = Math.max(row.at, change.at);
            touched = true;
            if (row.phase === change.phase) continue;
            if (change.phase !== "running" || row.phase !== "unavailable") urgent = true;
            row.phase = change.phase;
            row.since = change.at;
            changed = true;
          }
          continue;
        }
        // Filter to events eligible to supersede or seed `turnOrder`, then pick the batch winner.
        const eligible = rowChanges.filter((c) => {
          const ord = validTurnOrder(c.turnOrder);
          return (
            supersedes(row.phase, row.lastPhase, row.at, curOrder, c.phase, c.at, ord) ||
            canSeedTurnOrder(row.phase, row.at, curOrder, row.since, c.phase, c.at, ord)
          );
        });
        if (!eligible.length) continue;
        let winner = eligible[0]!;
        for (let i = 1; i < eligible.length; i++) {
          if (batchPreferred(winner, eligible[i]!)) winner = eligible[i]!;
        }
        const inOrder = validTurnOrder(winner.turnOrder);
        const canOverride = supersedes(row.phase, row.lastPhase, row.at, curOrder, winner.phase, winner.at, inOrder);
        if (!canOverride) {
          // Lagging-clock `turnOrder` seed only: bind `turnOrder` without rolling back `phase`, `at`, or `since`.
          if (inOrder !== undefined) {
            row.turnOrder = inOrder;
            touched = true;
          }
          continue;
        }
        if (inOrder !== undefined) {
          row.turnOrder = inOrder;
          row.at = winner.at;
        } else {
          row.at = Math.max(row.at, winner.at);
        }
        const lp = nextLastPhase(row.phase, row.lastPhase, winner.phase);
        if (lp) row.lastPhase = lp;
        else delete row.lastPhase;
        touched = true;
        if (row.phase === winner.phase) continue;
        if (winner.phase !== "running" || row.phase !== "unavailable") urgent = true;
        row.phase = winner.phase;
        row.since = winner.at;
        changed = true;
        continue;
      }
      // Pure-legacy multi-agent row + pure-legacy batch: preserve main's exact step-by-step sorted semantics.
      const rowHasNumbered =
        Object.values(row.agents).some((agent) => validTurnOrder(agent.turnOrder) !== undefined) ||
        rowChanges.some((c) => validTurnOrder(c.turnOrder) !== undefined);
      if (!rowHasNumbered) {
        for (const change of [...rowChanges].sort((a, b) => a.at - b.at)) {
          if (row.phase === "done") break;
          const cur = row.agents[change.tag];
          if (!cur || change.at < cur.at) continue;
          row.agents[change.tag] = { phase: change.phase, at: change.at };
          row.at = Math.max(...Object.values(row.agents).map((agent) => agent.at));
          touched = true;
          const phase = aggregateAgents(row.agents);
          if (row.phase === phase) continue;
          if (phase !== "running" || row.phase !== "unavailable") urgent = true;
          row.phase = phase;
          row.since = change.at;
          changed = true;
        }
        continue;
      }
      // Multi-agent row with numbered turnOrder: apply all winning per-agent updates in the batch before
      // recomputing aggregate phase so one agent finishing cannot prematurely end the row and skip a sibling resuming.
      const byAgent = new Map<string, LiveChange[]>();
      for (const change of rowChanges) {
        if (row.agents[change.tag] === undefined) continue;
        const list = byAgent.get(change.tag) ?? [];
        list.push(change);
        byAgent.set(change.tag, list);
      }
      let rowTouched = false;
      let latestAt = -1;
      for (const [tag, agentChanges] of byAgent) {
        const cur = row.agents[tag]!;
        const curOrder = validTurnOrder(cur.turnOrder);
        const hasNumbered = curOrder !== undefined || agentChanges.some((c) => validTurnOrder(c.turnOrder) !== undefined);
        if (!hasNumbered) {
          for (const change of [...agentChanges].sort((a, b) => a.at - b.at)) {
            if (change.at < row.agents[tag]!.at) continue;
            row.agents[tag] = { phase: change.phase, at: change.at };
            rowTouched = true;
            latestAt = Math.max(latestAt, change.at);
          }
          continue;
        }
        const eligible = agentChanges.filter((c) => {
          const ord = validTurnOrder(c.turnOrder);
          return (
            supersedes(cur.phase, cur.lastPhase, cur.at, curOrder, c.phase, c.at, ord) ||
            canSeedTurnOrder(cur.phase, cur.at, curOrder, row.since, c.phase, c.at, ord)
          );
        });
        if (!eligible.length) continue;
        let winner = eligible[0]!;
        for (let i = 1; i < eligible.length; i++) {
          if (batchPreferred(winner, eligible[i]!)) winner = eligible[i]!;
        }
        const inOrder = validTurnOrder(winner.turnOrder);
        const canOverride = supersedes(cur.phase, cur.lastPhase, cur.at, curOrder, winner.phase, winner.at, inOrder);
        if (!canOverride) {
          if (inOrder !== undefined) {
            row.agents[tag] = { ...cur, turnOrder: inOrder };
            rowTouched = true;
          }
          continue;
        }
        const lp = nextLastPhase(cur.phase, cur.lastPhase, winner.phase);
        row.agents[tag] = {
          phase: winner.phase,
          at: winner.at,
          ...(inOrder !== undefined ? { turnOrder: inOrder } : {}),
          ...(lp ? { lastPhase: lp } : {}),
        };
        rowTouched = true;
        latestAt = Math.max(latestAt, winner.at);
      }
      if (!rowTouched) continue;
      row.at = Math.max(...Object.values(row.agents).map((agent) => agent.at));
      touched = true;
      const phase = aggregateAgents(row.agents);
      if (row.phase === phase) continue;
      if (phase !== "running" || row.phase !== "unavailable") urgent = true;
      row.phase = phase;
      row.since = latestAt >= 0 ? latestAt : row.since;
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
