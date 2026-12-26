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
}
interface PhoneSnapshot {
  phase: Phase;
  since: number;
  agents?: Record<string, Phase>;
}
interface Selection extends LiveRow {
  tag: string;
  agents?: Record<string, AgentState>;
  at: number;
  /** The last snapshot this phone itself registered for this row, kept apart from Station merges. */
  phone?: PhoneSnapshot;
  /** Row `since` timestamps this cloud pushed via APNs, distinguished from fresh watch timestamps. */
  pushed?: number[];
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
const lifetime = 8 * 3600_000;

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

const AGENT_PRIORITY = ["approval", "reply", "attention", "running", "failed", "unavailable"] as const;

function phoneSnapshot(row: Selection): PhoneSnapshot {
  if (!row.agents) return { phase: row.phase, since: row.since };
  const agents: Record<string, Phase> = {};
  for (const [tag, agent] of Object.entries(row.agents)) agents[tag] = agent.phase;
  return { phase: row.phase, since: row.since, agents };
}

function samePhoneSnapshot(a: PhoneSnapshot, b: PhoneSnapshot): boolean {
  if (a.phase !== b.phase || a.since !== b.since) return false;
  if (!a.agents || !b.agents) return a.agents === b.agents;
  const keys = Object.keys(a.agents);
  return keys.length === Object.keys(b.agents).length && keys.every((tag) => a.agents![tag] === b.agents![tag]);
}

function combinedPhase(agents: Record<string, AgentState>): Phase {
  const active = Object.values(agents).map((agent) => agent.phase);
  for (const phase of AGENT_PRIORITY) {
    if (active.includes(phase)) return phase;
  }
  return "done";
}

function emitActivityPush(db: DirectoryDb, sub: string, sid: string, state: Snapshot, now: number, urgent: boolean): LivePush {
  const ended = state.rows.every((r) => r.phase === "failed" || r.phase === "done");
  if (!ended) state.rows = state.rows.filter((r) => r.phase !== "done");
  const rows = state.rows.map(({ id, number, phase, since }) => ({ id, number, phase, since }));
  const timestamp = Math.max(Math.floor(now / 1000), state.timestamp + 1);
  const aps: LivePush["aps"] = {
    timestamp,
    event: ended ? "end" : "update",
    "content-state": { rows, version: state.revision },
    ...(ended ? { "dismissal-date": Math.floor(now / 1000) + 60 } : { "stale-date": Math.floor(now / 1000) + 900 }),
  };
  const push: LivePush = { app: state.app, token: state.token, sandbox: state.sandbox, urgent, aps };
  state.timestamp = timestamp;
  if (ended) state.rows = [];
  write(db, sub, sid, state);
  return push;
}

function mergeRow(row: Selection, previous: Selection, old: Snapshot, reg: LiveRegistration): void {
  const incoming = phoneSnapshot(row);
  const lastPhone = previous.phone;
  if (lastPhone !== undefined && samePhoneSnapshot(incoming, lastPhone)) {
    Object.assign(row, previous);
    return;
  }
  if (!lastPhone) {
    if (previous.at > reg.revision) {
      Object.assign(row, previous);
      return;
    }
    if (row.since > 0 && row.since < previous.since && previous.at > old.revision) {
      Object.assign(row, previous);
    } else if (previous.phase === row.phase) {
      row.at = previous.at;
      const rotation = old.token !== reg.token && row.since === previous.since;
      for (const [tag, agent] of Object.entries(row.agents ?? {})) {
        const oldAgent = previous.agents?.[tag];
        if (oldAgent && (rotation || oldAgent.phase === agent.phase)) Object.assign(agent, oldAgent);
      }
    }
    row.phone = incoming;
    if (previous.pushed?.length) row.pushed = [...previous.pushed];
    return;
  }
  if (row.agents && previous.agents) {
    // When `phase === "running"`, chatWatch sets `since` to the earliest running agent's start time,
    // unless iOS backfilled `row.since` from one of our own APNs updates without a fresh watch reading.
    const apnsBackfilled = previous.pushed?.includes(incoming.since) === true;
    const watchSince = incoming.phase === "running" && incoming.since > 0 && !apnsBackfilled ? incoming.since : 0;
    const nextPhoneAgents: Record<string, Phase> = {};
    let accepted = false;
    for (const [tag, agent] of Object.entries(row.agents)) {
      const oldAgent = previous.agents[tag];
      const prevReported = lastPhone.agents?.[tag];
      if (!oldAgent) {
        nextPhoneAgents[tag] = agent.phase;
        accepted = true;
        continue;
      }
      if (oldAgent.at > reg.revision) {
        Object.assign(agent, oldAgent);
        if (prevReported !== undefined) nextPhoneAgents[tag] = prevReported;
        continue;
      }
      nextPhoneAgents[tag] = agent.phase;
      accepted = true;
      if (agent.phase === "running" && watchSince > oldAgent.at) {
        agent.at = Math.min(watchSince, reg.revision);
      } else if (agent.phase === prevReported || oldAgent.phase === agent.phase) {
        Object.assign(agent, oldAgent);
      }
    }
    const mergedPhase = combinedPhase(row.agents);
    row.phase = mergedPhase;
    if (mergedPhase === previous.phase) {
      row.at = previous.at;
      if (incoming.phase !== mergedPhase || !accepted) row.since = previous.since;
    } else {
      row.at = Math.max(previous.at, reg.revision);
      if (incoming.phase !== mergedPhase) row.since = row.at;
    }
    row.phone = accepted ? { phase: incoming.phase, since: incoming.since, agents: nextPhoneAgents } : lastPhone;
    if (previous.pushed?.length) row.pushed = [...previous.pushed];
    return;
  }
  const unsyncedStation = previous.phase !== lastPhone.phase || previous.since !== lastPhone.since;
  if (previous.at > reg.revision || (row.since > 0 && row.since < previous.since && unsyncedStation)) {
    Object.assign(row, previous);
    return;
  }
  if (previous.phase === row.phase) row.at = previous.at;
  row.phone = incoming;
  if (previous.pushed?.length) row.pushed = [...previous.pushed];
}

export interface SaveActivityResult {
  ok: boolean;
  push?: LivePush;
}

export function saveActivity(db: DirectoryDb, sub: string, sid: string, reg: LiveRegistration, now = reg.revision): SaveActivityResult {
  const [saved] = db.rows("SELECT snapshot FROM activity_push WHERE sub = ? AND sid = ?", sub, sid);
  const old: Snapshot | undefined = saved && JSON.parse(saved.snapshot as string);
  if (old && (old.revision >= reg.revision || (old.group === reg.group && !old.rows.length))) return { ok: true };
  if (!reg.rows.length && old && old.group !== reg.group) return { ok: true };
  if (reg.rows.length && !db.rows("SELECT 1 FROM members WHERE workspace = ? AND sub = ?", reg.workspace, sub).length) return { ok: false };
  if (db.rows("SELECT 1 FROM activity_push WHERE token = ? AND (sub <> ? OR sid <> ?)", reg.token, sub, sid).length) return { ok: false };
  const same = old?.group === reg.group;
  let needsPush = false;
  if (same) {
    if (old.workspace !== reg.workspace || old.app !== reg.app) return { ok: false };
    // A token rotation or sibling row change must not overwrite a newer transition from the Station.
    reg.expires = Math.min(old.expires, reg.expires);
    reg.rows = reg.rows.filter((row) => {
      const previous = old.rows.find((r) => r.id === row.id && r.number === row.number);
      if (!previous) {
        if (row.number <= old.highWater) return false;
        row.phone = phoneSnapshot(row);
        return true;
      }
      if (previous.tag !== row.tag) {
        row.phone = phoneSnapshot(row); // a local key moved to a new Station
        return true;
      }
      const incomingPhase = row.phase;
      const wasActive = previous.phase !== "done" && previous.phase !== "failed";
      mergeRow(row, previous, old, reg);
      if (wasActive && (row.phase === "done" || (row.phase === "failed" && incomingPhase !== "failed"))) {
        if (row.phase === "failed") row.pushed = [...new Set([...(row.pushed ?? []), row.since])].slice(-16);
        needsPush = true;
      }
      return true;
    });
  } else {
    for (const row of reg.rows) row.phone = phoneSnapshot(row);
  }
  const highWater = Math.max(same ? old.highWater : 0, ...reg.rows.map((r) => r.number));
  const state: Snapshot = { ...reg, highWater, timestamp: same ? old.timestamp : 0 };
  if (needsPush) {
    return { ok: true, push: emitActivityPush(db, sub, sid, state, now, true) };
  }
  write(db, sub, sid, state);
  return { ok: true };
}

// A Station sends turn events for individual agents. A chat finishes only when its last
// agent finishes. A pending decision stays ahead of concurrent work on another agent.
function aggregate(row: Selection, change: LiveChange): Phase {
  if (!row.agents) return change.phase;
  row.agents[change.tag] = { phase: change.phase, at: change.at };
  return combinedPhase(row.agents);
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
    const pushedRows = new Set<Selection>();
    const ordered = byViewer.get(t.email_lower as string) ?? [];
    for (const change of ordered.sort((a, b) => a.at - b.at)) {
      const row = state.rows.find((r) => r.tag === change.tag || r.agents?.[change.tag] !== undefined);
      // A failed chat can retry on another device while a sibling keeps the group alive.
      if (!row || row.phase === "done") continue;
      // Batches for different agents can arrive out of order. Only a later event for
      // this agent can make its completion obsolete.
      if (change.at < (row.agents?.[change.tag]?.at ?? row.at)) continue;
      const phase = aggregate(row, change);
      row.at = Math.max(row.at, change.at);
      touched = true;
      if (row.phase === phase) continue;
      if (phase !== "running" || row.phase !== "unavailable") urgent = true;
      row.phase = phase;
      row.since = change.at;
      pushedRows.add(row);
      changed = true;
    }
    if (!changed) {
      if (touched) write(db, t.sub as string, t.sid as string, state);
      continue;
    }
    for (const row of pushedRows) {
      row.pushed = [...new Set([...(row.pushed ?? []), row.since])].slice(-16);
    }
    pushes.push(emitActivityPush(db, t.sub as string, t.sid as string, state, now, urgent));
  }
  return pushes;
}
