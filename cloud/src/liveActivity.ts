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
  since?: number;
  turnOrder?: number;
  lastPhase?: Phase;
  regPhase?: Phase;
}
interface Selection extends LiveRow {
  tag: string;
  agents?: Record<string, AgentState>;
  at: number;
  agentSince?: number;
  turnOrder?: number;
  lastPhase?: Phase;
  regPhase?: Phase;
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

function phaseStage(phase: Phase): number {
  if (phase === "running") return 0;
  if (phase === "unavailable") return 1;
  if (phase === "failed") return 3;
  if (phase === "done") return 4;
  return 2;
}

function effectivePhase(phase: Phase, lastPhase?: Phase): Phase {
  return phase === "unavailable" && lastPhase ? lastPhase : phase;
}

function nextLastPhase(prevPhase: Phase, prevLastPhase: Phase | undefined, nextPhase: Phase): Phase | undefined {
  if (nextPhase !== "unavailable") return undefined;
  const eff = effectivePhase(prevPhase, prevLastPhase);
  return eff !== "unavailable" ? eff : undefined;
}

function isNewTurnTransition(
  prevPhase: Phase,
  prevLastPhase: Phase | undefined,
  nextPhase: Phase,
): boolean {
  const effPrev = effectivePhase(prevPhase, prevLastPhase);
  // Leaving terminal `done` (or `failed`) to a new active turn phase (directly or via `unavailable`) starts a new turn.
  if (effPrev === "done") {
    return nextPhase !== "done" && nextPhase !== "unavailable";
  }
  if (effPrev === "failed") {
    return nextPhase !== "failed" && nextPhase !== "done" && nextPhase !== "unavailable";
  }
  // Moving from a turn outcome/request back to `running` reflects a subsequent turn;
  // transient `running -> unavailable -> running` stays on the same turn.
  return effPrev !== "running" && effPrev !== "unavailable" && nextPhase === "running";
}

function preservedTurnOrder(
  prevPhase: Phase,
  prevLastPhase: Phase | undefined,
  prevOrder: number | undefined,
  nextPhase: Phase,
): number | undefined {
  if (prevOrder === undefined) return undefined;
  if (isNewTurnTransition(prevPhase, prevLastPhase, nextPhase)) {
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
    // Once a turn reaches terminal `done`, no same-turn event may resurrect or rewrite it;
    // only a strictly higher `turnOrder` starts a new turn (or reconnecting `unavailable` back to `done`).
    if (effCur === "done") return curPhase === "unavailable" && inPhase === "done";
    // Similarly, once a turn reaches terminal `failed`, delayed same-turn requests/running cannot resurrect it.
    if (effCur === "failed") return inPhase === "done" || (curPhase === "unavailable" && inPhase === "failed");
    // Within one turn, lifecycle moves from `running` to its outcome/request and any active state to `failed`/`done`,
    // never back from a turn outcome to `running`.
    if (effCur === "running" && inPhase !== "running") return true;
    if (effCur !== "running" && inPhase === "running") return false;
    if (curPhase === "unavailable" && inPhase === effCur) return true;
    if (inPhase === "done" || inPhase === "failed") return true;
    return inAt >= curAt;
  }
  // Without an established `turnOrder`, only events at or after `curAt` may override foreground phase.
  return inAt >= curAt;
}

function canSeedTurnOrder(
  cur: AgentState,
  fallbackSince: number,
  inPhase: Phase,
  inAt: number,
  inOrder: number | undefined,
): boolean {
  if (validTurnOrder(cur.turnOrder) !== undefined || inOrder === undefined || inAt >= cur.at) return false;
  const agentSince = cur.since ?? fallbackSince;
  // Separate seeding `turnOrder` from overriding foreground phase: only accept a lagging-clock
  // numbered event when it matches this agent's live foreground phase at or after its own `since`.
  return cur.phase !== "done" && inPhase === cur.phase && inAt >= agentSince;
}

function singleAgentOf(row: Selection): AgentState {
  const ord = validTurnOrder(row.turnOrder);
  return {
    phase: row.phase,
    at: row.at,
    since: row.agentSince ?? row.since,
    ...(ord !== undefined ? { turnOrder: ord } : {}),
    ...(row.lastPhase ? { lastPhase: row.lastPhase } : {}),
    ...(row.regPhase ? { regPhase: row.regPhase } : {}),
  };
}

function previousAgentsOf(row: Selection): Record<string, AgentState> {
  if (row.agents) {
    const out: Record<string, AgentState> = {};
    for (const [tag, agent] of Object.entries(row.agents)) {
      const ord = validTurnOrder(agent.turnOrder);
      out[tag] = {
        phase: agent.phase,
        at: agent.at,
        since: agent.since ?? row.since,
        ...(ord !== undefined ? { turnOrder: ord } : {}),
        ...(agent.lastPhase ? { lastPhase: agent.lastPhase } : {}),
        ...(agent.regPhase ? { regPhase: agent.regPhase } : {}),
      };
    }
    return out;
  }
  return { [row.tag]: singleAgentOf(row) };
}

function aggregateAgents(agents: Record<string, AgentState>): Phase {
  const active = Object.values(agents).map((agent) => agent.phase);
  for (const phase of phasePriority) {
    if (active.includes(phase)) return phase;
  }
  return "done";
}

function applyNumberedAgentBatch(
  cur: AgentState,
  fallbackSince: number,
  agentChanges: LiveChange[],
): { next: AgentState; touched: boolean; appliedAt?: number } {
  const working: AgentState = { ...cur, since: cur.since ?? fallbackSince };
  let touched = false;
  let appliedAt: number | undefined;

  const numbered: LiveChange[] = [];
  const unnumbered: LiveChange[] = [];
  for (const c of agentChanges) {
    if (validTurnOrder(c.turnOrder) !== undefined) numbered.push(c);
    else unnumbered.push(c);
  }

  // Step 1: Seed `turnOrder` from the highest eligible lagging-clock event matching this agent's foreground phase.
  if (validTurnOrder(working.turnOrder) === undefined && numbered.length) {
    let maxSeed: number | undefined;
    for (const c of numbered) {
      const ord = validTurnOrder(c.turnOrder)!;
      if (canSeedTurnOrder(working, fallbackSince, c.phase, c.at, ord)) {
        if (maxSeed === undefined || ord > maxSeed) maxSeed = ord;
      }
    }
    if (maxSeed !== undefined) {
      working.turnOrder = maxSeed;
      touched = true;
    }
  }

  // Step 2: Evaluate all numbered events in canonical (turnOrder, phaseStage, at, phase) order so
  // batch evaluation is order-independent and matches sequential delivery.
  numbered.sort((a, b) => {
    const ordDiff = validTurnOrder(a.turnOrder)! - validTurnOrder(b.turnOrder)!;
    if (ordDiff !== 0) return ordDiff;
    const stageDiff = phaseStage(a.phase) - phaseStage(b.phase);
    if (stageDiff !== 0) return stageDiff;
    if (a.at !== b.at) return a.at - b.at;
    return phases.indexOf(a.phase) - phases.indexOf(b.phase);
  });
  for (const c of numbered) {
    const ord = validTurnOrder(c.turnOrder)!;
    const prevOrd = validTurnOrder(working.turnOrder);
    if (!supersedes(working.phase, working.lastPhase, working.at, prevOrd, c.phase, c.at, ord)) continue;
    const prevPhase = working.phase;
    const lp = nextLastPhase(working.phase, working.lastPhase, c.phase);
    if (c.phase !== prevPhase || (prevOrd !== undefined && ord > prevOrd)) {
      working.since = c.at;
    }
    working.phase = c.phase;
    working.at = c.at;
    working.turnOrder = ord;
    if (lp) working.lastPhase = lp;
    else delete working.lastPhase;
    touched = true;
    appliedAt = c.at;
  }

  // Step 3: Only apply unnumbered legacy events if this agent still has no established `turnOrder`.
  if (validTurnOrder(working.turnOrder) === undefined && unnumbered.length) {
    unnumbered.sort((a, b) => a.at - b.at);
    for (const c of unnumbered) {
      if (c.at < working.at) continue;
      if (c.phase !== working.phase) working.since = c.at;
      working.phase = c.phase;
      working.at = Math.max(working.at, c.at);
      delete working.lastPhase;
      touched = true;
      appliedAt = c.at;
    }
  }

  return { next: working, touched, appliedAt };
}

function mergeRegisteredAgent(
  oldAgent: AgentState | undefined,
  incomingPhase: Phase,
  incomingSince: number,
  regRevision: number,
  oldRevision: number,
  previousRowPhase: Phase,
  previousRowSince: number,
  incomingRowPhase: Phase,
  incomingRowSince: number,
  tokenRotated: boolean,
  isSingleAgent: boolean,
): { agent: AgentState; keptPrevious: boolean } {
  if (!oldAgent) {
    return {
      agent: { phase: incomingPhase, at: regRevision, since: incomingSince, regPhase: incomingPhase },
      keptPrevious: false,
    };
  }
  const oldOrd = validTurnOrder(oldAgent.turnOrder);
  const oldAgentSince = oldAgent.since ?? previousRowSince;
  // Station pushed a newer transition than this registration (ahead of reg.revision, or with a
  // newer row-level `since` after `oldRevision` than the phone's stale snapshot).
  const stationNewer =
    oldAgent.at > regRevision ||
    (incomingRowSince > 0 && incomingRowSince < previousRowSince && oldAgent.at > oldRevision);
  // Pure token rotation without a new reading:
  // 1. Row-level phase and since unchanged (matches main's rotation rule for hidden per-agent completions).
  // 2. Clock-rolled-back Station transition: Station updated a numbered agent with at < oldRevision,
  //    and the phone is rotating while re-sending its own prior registered phase & stale since <= oldRevision.
  const sameRowRotation =
    tokenRotated && previousRowPhase === incomingRowPhase && incomingRowSince === previousRowSince;
  const clockRollbackRotation =
    tokenRotated &&
    oldOrd !== undefined &&
    oldAgent.at < oldRevision &&
    incomingRowSince <= oldRevision &&
    oldAgent.regPhase !== undefined &&
    incomingPhase === oldAgent.regPhase;
  // Never wedge a live single-agent row at `done`, and never let stale `unavailable` block a fresh reconnect.
  const wouldWedgeDone = isSingleAgent && oldAgent.phase === "done" && incomingPhase !== "done";
  const staleUnavailable =
    oldAgent.phase === "unavailable" && incomingPhase !== "unavailable" && oldAgent.at <= regRevision;

  if (!wouldWedgeDone && !staleUnavailable && (stationNewer || sameRowRotation || clockRollbackRotation || oldAgent.phase === incomingPhase)) {
    const keptPrevious = stationNewer || clockRollbackRotation;
    return {
      agent: {
        phase: oldAgent.phase,
        at: oldAgent.at,
        since: isSingleAgent && !keptPrevious ? Math.max(oldAgentSince, incomingSince) : oldAgentSince,
        ...(oldOrd !== undefined ? { turnOrder: oldOrd } : {}),
        ...(oldAgent.lastPhase ? { lastPhase: oldAgent.lastPhase } : {}),
        regPhase: keptPrevious ? (oldAgent.regPhase ?? incomingPhase) : incomingPhase,
      },
      keptPrevious,
    };
  }

  const lp = nextLastPhase(oldAgent.phase, oldAgent.lastPhase, incomingPhase);
  const kept = preservedTurnOrder(oldAgent.phase, oldAgent.lastPhase, oldOrd, incomingPhase);
  const newTurn = isNewTurnTransition(oldAgent.phase, oldAgent.lastPhase, incomingPhase);
  // On a new turn transition (e.g. done -> running/approval/reply/attention, or approval -> running),
  // advance this agent's seeding floor past oldAgent.at / oldRevision so ancient events from before
  // the prior turn cannot false-seed this agent even when a sibling keeps row.since old.
  const nextSince = newTurn
    ? Math.max(oldAgentSince, incomingSince, Math.min(regRevision, Math.max(oldAgent.at, oldRevision) + 1))
    : isSingleAgent
      ? Math.max(oldAgentSince, incomingSince)
      : oldAgentSince;

  return {
    agent: {
      phase: incomingPhase,
      at: regRevision,
      since: nextSince,
      ...(kept !== undefined ? { turnOrder: kept } : {}),
      ...(lp ? { lastPhase: lp } : {}),
      regPhase: incomingPhase,
    },
    keptPrevious: false,
  };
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
        agents[tag] = { phase: phase as Phase, at: revision, since: row.since, regPhase: phase as Phase };
      }
    }
    const tags = Object.keys(agents);
    if ([row.tag, ...tags].some((tag) => claimed.has(tag))) return null;
    for (const tag of [row.tag, ...tags]) claimed.add(tag);
    rows.push({ id: row.id, number: row.number, phase: row.phase, since: row.since, tag: row.tag, at: revision,
      ...(tags.length ? { agents } : { agentSince: row.since, regPhase: row.phase }) });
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
      const incomingRowPhase = row.phase;
      const incomingRowSince = row.since;
      if (row.agents) {
        delete row.turnOrder;
        delete row.lastPhase;
        delete row.agentSince;
        delete row.regPhase;
        const incomingAgents = Object.entries(row.agents).map(([tag, agent]) => [tag, { ...agent }] as const);
        const incomingActive = incomingAgents.some(([, agent]) => agent.phase !== "done");
        let allKeptPrevious = true;
        for (const [tag, agent] of incomingAgents) {
          const merged = mergeRegisteredAgent(
            prevAgents[tag],
            agent.phase,
            incomingRowSince,
            reg.revision,
            old.revision,
            previous.phase,
            previous.since,
            incomingRowPhase,
            incomingRowSince,
            tokenRotated,
            false,
          );
          row.agents[tag] = merged.agent;
          if (!merged.keptPrevious) allKeptPrevious = false;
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
            const newTurn = oldAgent ? isNewTurnTransition(oldAgent.phase, oldAgent.lastPhase, inc.phase) : false;
            const oldAgentSince = oldAgent?.since ?? previous.since;
            const nextSince = oldAgent && newTurn
              ? Math.max(oldAgentSince, incomingRowSince, Math.min(reg.revision, Math.max(oldAgent.at, old.revision) + 1))
              : incomingRowSince;
            row.agents[tag] = {
              phase: inc.phase,
              at: reg.revision,
              since: nextSince,
              ...(kept !== undefined ? { turnOrder: kept } : {}),
              ...(lp ? { lastPhase: lp } : {}),
              regPhase: inc.phase,
            };
          }
          row.phase = aggregateAgents(row.agents);
        }
        row.at = Math.max(...Object.values(row.agents).map((agent) => agent.at));
        if (allKeptPrevious && row.phase === previous.phase) row.since = previous.since;
      } else {
        const merged = mergeRegisteredAgent(
          prevAgents[row.tag],
          row.phase,
          incomingRowSince,
          reg.revision,
          old.revision,
          previous.phase,
          previous.since,
          incomingRowPhase,
          incomingRowSince,
          tokenRotated,
          true,
        );
        row.phase = merged.agent.phase;
        row.at = merged.agent.at;
        row.agentSince = merged.agent.since;
        row.regPhase = merged.agent.regPhase;
        if (merged.keptPrevious && row.phase === previous.phase) row.since = previous.since;
        if (merged.agent.turnOrder !== undefined) row.turnOrder = merged.agent.turnOrder;
        else delete row.turnOrder;
        if (merged.agent.lastPhase) row.lastPhase = merged.agent.lastPhase;
        else delete row.lastPhase;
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
            row.agentSince = change.at;
            changed = true;
          }
          continue;
        }
        const res = applyNumberedAgentBatch(singleAgentOf(row), row.since, rowChanges);
        if (!res.touched) continue;
        row.at = res.next.at;
        row.agentSince = res.next.since;
        if (res.next.turnOrder !== undefined) row.turnOrder = res.next.turnOrder;
        else delete row.turnOrder;
        if (res.next.lastPhase) row.lastPhase = res.next.lastPhase;
        else delete row.lastPhase;
        touched = true;
        if (row.phase === res.next.phase) continue;
        if (res.next.phase !== "running" || row.phase !== "unavailable") urgent = true;
        row.phase = res.next.phase;
        row.since = res.appliedAt ?? res.next.since ?? row.since;
        changed = true;
        continue;
      }
      // Pure-unnumbered batch targeting only unnumbered agents: preserve main's exact step-by-step sorted semantics
      // even when another untouched sibling on the same row already carries a `turnOrder`.
      const batchTouchesNumbered = rowChanges.some(
        (c) => validTurnOrder(c.turnOrder) !== undefined || validTurnOrder(row.agents![c.tag]?.turnOrder) !== undefined,
      );
      if (!batchTouchesNumbered) {
        for (const change of [...rowChanges].sort((a, b) => a.at - b.at)) {
          if (row.phase === "done") break;
          const cur = row.agents[change.tag];
          if (!cur || change.at < cur.at) continue;
          row.agents[change.tag] = {
            phase: change.phase,
            at: change.at,
            since: change.phase === cur.phase ? (cur.since ?? row.since) : change.at,
            ...(cur.regPhase ? { regPhase: cur.regPhase } : {}),
          };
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
      // Numbered multi-agent batch: converge every affected agent via the shared per-agent rule before
      // recomputing aggregate phase so one agent finishing cannot cut off a sibling resuming in the same batch.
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
        const res = applyNumberedAgentBatch(row.agents[tag]!, row.since, agentChanges);
        if (!res.touched) continue;
        row.agents[tag] = res.next;
        rowTouched = true;
        if (res.appliedAt !== undefined) latestAt = Math.max(latestAt, res.appliedAt);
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
