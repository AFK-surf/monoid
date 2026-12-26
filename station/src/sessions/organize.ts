// The one-step tidy's model asked (`POST /projects/organize-plan`, projects/organize.ts): a workspace's decision model's
// chat completions first (decision.ts, as a new chat's tier is asked: an API key, a router, a model server), then the
// helpers a chat's Poke asks (selection-intent.ts `pickCandidates`, completions before a subscription's text-only CLI
// process), each answer kept only as far as `sanitizePlan` takes it. Its chats' own sessions here choose those helpers'
// accounts, else the workspace's latest. The Pion twin is host_sessions/src/projects_organize_job.pion.
import { randomUUID } from "node:crypto";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { CodedRefusal, code } from "../ops/notice-code.ts";
import { ORGANIZE_INSTRUCTIONS, organizeModelInput, sanitizePlan, type OrganizeInput, type OrganizePlan } from "../projects/organize.ts";
import { type InWorkspace, type SessionRow, sees } from "../store/rows.ts";
import type { Hub } from "./hub.ts";
import { AttemptFailure, askCandidate, candidateKey, type Candidate, type HelperHeld, pickCandidates } from "./selection-intent.ts";
import { completeTitle, type TitleCompletion } from "./title-completion.ts";

/// The whole plan's time, a completion's, a helper's process's, and how many helpers are tried.
export const ORGANIZE_TIMEOUT_MS = 45_000;
export const ORGANIZE_COMPLETION_MS = 20_000;
export const ORGANIZE_HELPER_MS = 30_000;
const ORGANIZE_ATTEMPTS = 5;
/// The sessions whose accounts the helpers are chosen among.
const ORGANIZE_MEMBERS = 8;
const ORGANIZE_MAX_TOKENS = 8192;
/// What of a helper's words is read at most (the plan's, longer than a Poke's reply).
const ORGANIZE_REPLY_MOST = 32_768;

/// `noOrganizeModel`: no model this station may ask (503); `organizeFailed`: none answered with a plan in time (502).
export class OrganizeError extends CodedRefusal {
  readonly status: number;
  constructor(problem: "noOrganizeModel" | "organizeFailed") {
    super(problem === "noOrganizeModel" ? "no model on this station can plan folders" : "no model answered with a folder plan", {
      errorCode: code(`station.refused.project.${problem}`),
    });
    this.status = problem === "noOrganizeModel" ? 503 : 502;
  }
}

/// The sessions here of the chats asked (this station's) the viewer sees, else their workspace's latest live ones:
/// never another workspace's, whose accounts are not theirs to ask.
export function organizeMembers(hub: Hub, ws: string | null, viewer: InWorkspace, input: OrganizeInput): SessionRow[] {
  const me = hub.station() ?? "";
  const out: SessionRow[] = [];
  const seen = new Set<string>();
  const add = (row: SessionRow | null) => {
    if (row === null || row.archivedAt !== null || seen.has(row.key) || out.length >= ORGANIZE_MEMBERS || !sees(viewer, row.ws)) return;
    seen.add(row.key);
    out.push(row);
  };
  for (const c of input.chats) {
    if (out.length >= ORGANIZE_MEMBERS) break;
    if (c.station !== me) continue;
    for (const m of hub.store.threadSessions(c.thread)) add(hub.store.getSession(m.session));
  }
  if (out.length > 0) return out;
  const home = hub.homeWorkspace();
  for (const row of hub.store.latestLiveSessions(50)) if ((row.ws ?? home) === (ws ?? home)) add(row);
  return out;
}

/// The decision model's chat completions for workspace `ws` (hub.ts `firstDecisionModel`, `decisionTransport`), where
/// it speaks them: none for a Jev decision model (no completions there) or none verified.
export function decisionCompletion(hub: Hub, ws: string | null): TitleCompletion | null {
  const model = hub.firstDecisionModel(ws);
  if (model === undefined) return null;
  const config = hub.decisionTransport(model, ws);
  if (config === undefined || config.provider !== "chat_logprobs") return null;
  return { endpoint: config.endpoint, key: config.apiKey, model: config.model, headers: config.sessionHeader ? { "x-opencode-session": randomUUID() } : {} };
}

/// Completions first (a second or two where a process takes ten), then CLI helpers interleaved by runtime so multiple
/// failing profiles of one runtime do not exhaust `ORGANIZE_ATTEMPTS` before another healthy runtime is tried.
export function orderOrganizeCandidates(helpers: Candidate[]): Candidate[] {
  const out: Candidate[] = [];
  const buckets = new Map<string, Candidate[]>();
  for (const c of helpers) {
    if (c.runtime === "api") {
      out.push(c);
      continue;
    }
    let list = buckets.get(c.runtime);
    if (list === undefined) {
      list = [];
      buckets.set(c.runtime, list);
    }
    list.push(c);
  }
  const lists = [...buckets.values()];
  for (let round = 0; ; round += 1) {
    let added = false;
    for (const list of lists) {
      if (round < list.length) {
        out.push(list[round]!);
        added = true;
      }
    }
    if (!added) break;
  }
  return out;
}

/// Plans the folders of `input` for workspace `ws`.
export async function planOrganize(
  hub: Hub,
  ws: string | null,
  viewer: InWorkspace,
  input: OrganizeInput,
  /// Deadlines' timer (tests give one they fire by hand).
  after: (ms: number, f: () => void) => () => void = wall.after,
  callerSignal?: AbortSignal,
): Promise<OrganizePlan> {
  const completion = decisionCompletion(hub, ws);
  const candidates = orderOrganizeCandidates(pickCandidates(hub, organizeMembers(hub, ws, viewer, input), null));
  if (completion === null && candidates.length === 0) throw new OrganizeError("noOrganizeModel");
  const modelInput = organizeModelInput(input);
  let closed = false;
  const whole = new AbortController();
  const held: HelperHeld = { agent: null, closed: () => closed };
  const releaseHeld = () => {
    const ending = held.agent;
    held.agent = null;
    if (ending !== null) void ending.dispose().catch(() => {});
  };
  const onCallerAbort = () => whole.abort();
  if (callerSignal?.aborted) whole.abort();
  else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  const stopWhole = whole.signal.aborted ? () => {} : after(ORGANIZE_TIMEOUT_MS, () => whole.abort());
  // One attempt within `ms` and the whole's time: its plan, or null where it gave none (said why).
  const attempt = async (what: string, ms: number, ask: (signal: AbortSignal) => Promise<string>): Promise<OrganizePlan | null> => {
    if (whole.signal.aborted) throw new AttemptFailure("timeout", "the attempt's time ran out", true, false);
    const own = new AbortController();
    const stop = after(ms, () => own.abort());
    const signal = AbortSignal.any([whole.signal, own.signal]);
    let onAbort: (() => void) | undefined;
    try {
      const late = new Promise<never>((_, reject) => {
        onAbort = () => reject(new AttemptFailure("timeout", "the attempt's time ran out", true, false));
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
      late.catch(() => {});
      const plan = sanitizePlan(await Promise.race([Promise.resolve().then(() => ask(signal)), late]), input);
      if (plan === null) log.warn("organize", "a folder plan's answer held no plan", { what });
      return plan;
    } finally {
      stop();
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
      own.abort();
      releaseHeld();
    }
  };
  try {
    if (completion !== null && !whole.signal.aborted) {
      try {
        const plan = await attempt("decision", ORGANIZE_COMPLETION_MS, (signal) => completeTitle(completion, ORGANIZE_INSTRUCTIONS, modelInput, signal, ORGANIZE_MAX_TOKENS));
        if (plan !== null) return plan;
      } catch (error) {
        log.warn("organize", "the decision model gave no folder plan", { model: completion.model, error: String((error as Error).message ?? error).slice(0, 300) });
      }
    }
    const failedProfiles = new Set<string>();
    const tried = new Set<string>();
    let attempts = 0;
    for (const c of candidates) {
      if (whole.signal.aborted || attempts >= ORGANIZE_ATTEMPTS) break;
      const key = candidateKey(c);
      if (tried.has(key) || failedProfiles.has(c.profile.id)) continue;
      tried.add(key);
      attempts += 1;
      try {
        const ms = c.runtime === "api" ? ORGANIZE_COMPLETION_MS : ORGANIZE_HELPER_MS;
        const plan = await attempt(c.runtime, ms, (signal) => askCandidate(hub, c as Candidate, "organize", ORGANIZE_INSTRUCTIONS, modelInput, signal, ORGANIZE_MAX_TOKENS, held, ORGANIZE_REPLY_MOST));
        if (plan !== null) return plan;
      } catch (error) {
        const failure = error instanceof AttemptFailure ? error : null;
        log.warn("organize", "a folder plan's helper failed", { runtime: c.runtime, profile: c.profile.id, model: c.model ?? "", reason: failure?.reason ?? "other", error: String((error as Error)?.message ?? error).slice(0, 300) });
        if (failure?.skipProfile) failedProfiles.add(c.profile.id);
      }
    }
    throw new OrganizeError("organizeFailed");
  } finally {
    closed = true;
    stopWhole();
    callerSignal?.removeEventListener("abort", onCallerAbort);
    whole.abort();
    releaseHeld();
  }
}
