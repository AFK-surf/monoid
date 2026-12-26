// Member HTTP routes for chat classification (project & tags), inline project-creation proposal resolution,
// and workspace-shared project metadata (`PROJECTS.jsonl`).
// None of these write routes are in `OWN_MARKS`, so `admin.ts` automatically rejects read-only members (403).
import { join } from "node:path";
import type { Route, Tools } from "../admin.ts";
import { type Answer, type Request, Refused, codedError, error, json, param, refusedAnswer, segment } from "../request.ts";
import { elsewhere } from "../seen.ts";
import { errorCodeOf } from "../../ops/notice-code.ts";
import {
  applyProposalInfoSync,
  checkProposalInfoApplied,
  ensureProjectRegistered,
  normalizeNote,
  normalizeRefs,
  pruneAppliedOpIds,
  readProjectsInfoLenient,
  stripInternalProjectInfo,
  updateProjectInfo,
} from "../../projects/info.ts";
import { normalizeProject, normalizeTags } from "../../store/rows.ts";
import { renameOrMergeProject } from "../../sessions/projects.ts";
import type { Cloud } from "../../cloud/state.ts";
import { organizeInputOf } from "../../projects/organize.ts";
import { OrganizeError, planOrganize } from "../../sessions/organize.ts";

const BODY_MOST = 256 * 1024;

function parseBody(r: Request): Record<string, unknown> | null {
  if (r.body.length > BODY_MOST) return null;
  try {
    const parsed = JSON.parse(r.body.toString("utf8") || "{}");
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function agentHomeOf(tools: Tools): string | null {
  const fromHub = tools.agents?.hub.config().agentHome;
  if (typeof fromHub === "string" && fromHub !== "") return fromHub;
  if (typeof tools.data === "string" && tools.data !== "") return join(tools.data, "agent");
  return null;
}

function validateNoteArg(raw: unknown): { ok: true; value: string | null | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: raw };
  if (typeof raw !== "string") return { ok: false, error: "note must be a string or null" };
  return { ok: true, value: raw };
}

function validateRefsArg(raw: unknown): { ok: true; value: string[] | null | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: raw };
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) {
    return { ok: false, error: "refs must be an array of strings or null" };
  }
  return { ok: true, value: raw as string[] };
}

/// `icon` as given: none leaves the folder's, "" or null clears it, a string sets it (checked as it is kept).
function validateIconArg(raw: unknown): { ok: true; value: string | null | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: raw };
  if (typeof raw !== "string") return { ok: false, error: "icon must be a string" };
  return { ok: true, value: raw };
}

/// At most this many chats in one `POST /threads/batch-classify`.
export const BATCH_CLASSIFY_MOST = 500;

/// A chat classified by a batch: its project and tags as given, and whether agents may move it after (`locked`:
/// as given, else locked unless put back in no folder, `project` "").
type BatchItem = { thread: number; project?: string | null; tags?: string[] | null; locked: boolean; expectProject?: string };

/// The items of a batch classification, each checked as PUT /threads/:id/classification checks its body: one refused
/// is answered on its own (`error`), the rest done; the whole refused (a string) only where `items` is not a list of
/// at most `BATCH_CLASSIFY_MOST` objects with a thread each.
export function batchItems(raw: unknown): (BatchItem | { thread: number; error: string })[] | string {
  if (!Array.isArray(raw)) return "items must be an array";
  if (raw.length > BATCH_CLASSIFY_MOST) return `at most ${BATCH_CLASSIFY_MOST} items are allowed`;
  const out: (BatchItem | { thread: number; error: string })[] = [];
  for (const x of raw) {
    if (x === null || typeof x !== "object" || Array.isArray(x)) return "each item must be an object";
    const o = x as Record<string, unknown>;
    if (typeof o.thread !== "number" || !Number.isSafeInteger(o.thread) || o.thread <= 0) return "each item's thread must be a positive integer";
    const thread = o.thread;
    if ("locked" in o && o.locked !== undefined && typeof o.locked !== "boolean") {
      out.push({ thread, error: "locked must be a boolean" });
      continue;
    }
    if ("expectProject" in o && o.expectProject !== undefined && typeof o.expectProject !== "string") {
      out.push({ thread, error: "expectProject must be a string" });
      continue;
    }
    const item: BatchItem = { thread, locked: true, ...(typeof o.expectProject === "string" ? { expectProject: o.expectProject } : {}) };
    try {
      if ("project" in o && o.project !== undefined) {
        if (o.project !== null && typeof o.project !== "string") throw new Error("project must be a string or null");
        item.project = o.project === null ? null : normalizeProject(o.project);
      }
      if ("tags" in o && o.tags !== undefined) {
        if (o.tags !== null && !Array.isArray(o.tags)) throw new Error("tags must be an array of strings or null");
        item.tags = o.tags === null ? null : normalizeTags(o.tags, true);
      }
    } catch (e) {
      out.push({ thread, error: (e as Error).message });
      continue;
    }
    item.locked = typeof o.locked === "boolean" ? o.locked : item.project !== "";
    out.push(item);
  }
  return out;
}

export function routes(tools: Tools, cloud?: Cloud, syncProposalInfo = applyProposalInfoSync): Route[] {
  const homeWs = () => cloud?.home() ?? tools.agents?.cloud?.home() ?? null;
  const viewerWs = (r: Request): string | null => r.viewer.workspace || homeWs();
  const notifyProjectsChanged = (ws: string | null) => {
    tools.events?.projectsChanged(ws);
    tools.agents?.hub.invalidateProjectsCache(ws);
  };
  // Serialize resolve -> PROJECTS.jsonl sync -> markProposalInfoSynced per `(thread, entry)` so concurrent
  // resolve requests on the same proposal can never interleave DB replacement with stale sync completion.
  const proposalLocks = new Map<string, Promise<void>>();
  const withProposalLock = async <T>(lockKey: string, fn: () => Promise<T>): Promise<T> => {
    const prev = proposalLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    const tail = prev.then(() => next);
    proposalLocks.set(lockKey, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (proposalLocks.get(lockKey) === tail) proposalLocks.delete(lockKey);
    }
  };

  /// PUT /projects/info (a folder's prompt edited, or let go of with `delete`) and POST (made only where there is none).
  const writeInfo = async (r: Request, create: boolean): Promise<Answer> => {
    const agentHome = agentHomeOf(tools);
    if (agentHome === null) return error(503, "station agent home is not configured");
    const body = parseBody(r);
    if (body === null) return error(r.body.length > BODY_MOST ? 413 : 400, r.body.length > BODY_MOST ? "request too large" : "invalid JSON body");
    if (typeof body.name !== "string") return error(400, "provide name (single project update)");
    const noteCheck = validateNoteArg(body.note);
    if (!noteCheck.ok) return error(400, noteCheck.error);
    const refsCheck = validateRefsArg(body.refs);
    if (!refsCheck.ok) return error(400, refsCheck.error);
    const iconCheck = validateIconArg(body.icon);
    if (!iconCheck.ok) return error(400, iconCheck.error);
    const ws = viewerWs(r);
    const now = tools.store?.now() ?? 0;
    const keepOpIds = tools.store?.listPendingRenameInfoOpIds(ws ?? homeWs() ?? "");
    try {
      const { doc, exists } = await updateProjectInfo(agentHome, ws, homeWs(), {
        name: body.name,
        ...(noteCheck.value !== undefined ? { note: noteCheck.value } : {}),
        ...(refsCheck.value !== undefined ? { refs: refsCheck.value } : {}),
        ...(iconCheck.value !== undefined ? { icon: iconCheck.value } : {}),
        ...(!create && body.delete === true ? { delete: true } : {}),
        ...(create ? { createOnly: true } : {}),
        now,
        ...(keepOpIds !== undefined ? { keepOpIds } : {}),
      });
      // (a folder asked made that is there already keeps its prompt: said so, nothing written)
      if (exists === true) return json(409, JSON.stringify({ error: `project ${normalizeProject(body.name)} already exists`, code: "project_already_exists", alreadyExists: true }));
      notifyProjectsChanged(ws);
      // (made: when it was written, what a later `DELETE … ifUpdatedAt` lets go of it only as)
      const madeAt = create ? doc.projects[normalizeProject(body.name)]?.updatedAt : undefined;
      return json(200, JSON.stringify(create ? { ok: true, created: true, ...(madeAt !== undefined ? { updatedAt: madeAt } : {}), ...stripInternalProjectInfo(doc) } : stripInternalProjectInfo(doc)));
    } catch (e) {
      const msg = (e as Error).message;
      const status = /corrupt|invalid PROJECTS\.jsonl|exceeds/i.test(msg) ? 500 : 400;
      return error(status, msg, errorCodeOf(e));
    }
  };
  return [
    {
      method: "POST",
      pattern: /^\/threads\/([^/]+)\/proposals\/([^/]+)\/resolve$/,
      handle: async (r: Request, [rawThread, rawEntry]: string[]): Promise<Answer> => {
        if (!tools.store) return error(503, "station store is not ready");
        if (!/^\d+$/.test(rawThread!) || !/^\d+$/.test(rawEntry!)) return error(400, "thread and entry must be positive integers");
        const threadId = Number(rawThread);
        const entryN = Number(rawEntry);
        if (!Number.isSafeInteger(threadId) || threadId <= 0 || !Number.isSafeInteger(entryN) || entryN <= 0) {
          return error(400, "thread and entry must be positive integers");
        }
        const body = parseBody(r);
        if (body === null) return error(r.body.length > BODY_MOST ? 413 : 400, r.body.length > BODY_MOST ? "request too large" : "invalid JSON body");
        const action = body.action;
        if (action !== "accept" && action !== "reassign" && action !== "dismiss") {
          return error(400, 'action must be "accept", "reassign" or "dismiss"');
        }
        if (body.name !== undefined && typeof body.name !== "string") return error(400, "name must be a string");
        if (body.target !== undefined && typeof body.target !== "string") return error(400, "target must be a string");
        const noteCheck = validateNoteArg(body.note);
        if (!noteCheck.ok) return error(400, noteCheck.error);
        const refsCheck = validateRefsArg(body.refs);
        if (!refsCheck.ok) return error(400, refsCheck.error);
        const name = body.name as string | undefined;
        const target = body.target as string | undefined;
        // Distinguish omitted (`undefined` -> inherit proposal's value) from explicit clear (`null` / "" / []).
        let normalizedNote: string | null | undefined;
        let normalizedRefs: string[] | null | undefined;
        try {
          if ("note" in body && body.note !== undefined) {
            if (body.note === null) {
              normalizedNote = null;
            } else {
              normalizedNote = normalizeNote(body.note, true) ?? null;
            }
          }
          if ("refs" in body && body.refs !== undefined) {
            if (body.refs === null) {
              normalizedRefs = null;
            } else {
              normalizedRefs = normalizeRefs(body.refs, true) ?? null;
            }
          }
        } catch (e) {
          return error(400, (e as Error).message, errorCodeOf(e));
        }
        const markCross = body.markCross === true;
        const resolvedBy = r.viewer.email || r.viewer.sub || "member";

        const agentHome = agentHomeOf(tools);
        if (action === "accept" && agentHome === null) {
          return error(503, "agent home is not configured");
        }

        return withProposalLock(`${threadId}:${entryN}`, async () => {
          const ws = viewerWs(r);
          // Crash-recovery reconciliation: if a previous `accept` persisted its receipt `opId` in `PROJECTS.jsonl`
          // before a crash/restart left `info_synced = 0` in SQLite, verify against `PROJECTS.jsonl` BEFORE allowing
          // any follow-up decision to replace or dismiss it. If `agentHome` is missing or `PROJECTS.jsonl` cannot be
          // read right now, return a retryable 503 instead of guessing `false` and overwriting an on-disk registration.
          const unsynced = tools.store!.getUnsyncedAcceptOutcome(threadId, entryN);
          if (unsynced !== null) {
            if (agentHome === null) {
              const ans = error(503, "agent home is not configured; cannot verify pending project registration");
              ans.noCache = true;
              return ans;
            }
            let receiptState: "applied" | "absent" | "uncertain";
            try {
              receiptState = await checkProposalInfoApplied(agentHome, ws, homeWs(), unsynced.opId);
            } catch (e) {
              const ans = error(503, `cannot verify pending project registration: ${(e as Error).message}`);
              ans.noCache = true;
              return ans;
            }
            if (receiptState === "applied") {
              const marked = tools.store!.markProposalInfoSynced(threadId, entryN, {
                status: "accepted",
                project: unsynced.project,
                resolvedAt: unsynced.resolvedAt,
                opId: unsynced.opId,
              });
              if (marked) {
                const keepOpIds = tools.store!.listPendingRenameInfoOpIds(ws ?? homeWs() ?? "");
                await pruneAppliedOpIds(agentHome, ws, homeWs(), [unsynced.opId], keepOpIds).catch(() => {});
              }
            } else if (receiptState === "uncertain") {
              const sameIntent = tools.store!.isSameUnsyncedAcceptIntent(threadId, entryN, {
                action,
                ...(name !== undefined ? { name } : {}),
                ...(normalizedNote !== undefined ? { note: normalizedNote } : {}),
                ...(normalizedRefs !== undefined ? { refs: normalizedRefs } : {}),
              });
              if (!sameIntent) {
                const ans = error(503, "PROJECTS.jsonl contains unparseable lines; cannot verify pending project registration before replacing it");
                ans.noCache = true;
                return ans;
              }
            }
          }

          let res;
          try {
            res = tools.store!.resolveProposal(threadId, entryN, {
              action,
              ...(name !== undefined ? { name } : {}),
              ...(target !== undefined ? { target } : {}),
              ...(normalizedNote !== undefined ? { note: normalizedNote } : {}),
              ...(normalizedRefs !== undefined ? { refs: normalizedRefs } : {}),
              markCross,
              resolvedBy,
            });
          } catch (e) {
            const msg = (e as Error).message;
            const status = /^unknown (thread|entry)|has no project proposal/.test(msg) ? 404 : 400;
            return error(status, msg, errorCodeOf(e));
          }

          // Persist project registration/metadata into shared PROJECTS.jsonl atomically inside file lock
          // using DB-recorded intent (`proposal_outcomes.info_note`, `info_refs`, `info_synced`, `info_op_id`).
          // On file write failure after DB commit, keep `info_synced = 0` and return 200 with `infoError`
          // (matching PUT /classification) so retries can reconcile without losing the DB decision.
          let infoError: string | undefined;
          if (res.infoSync.needed) {
            const targetProject = res.proposal.resolvedProject;
            if (targetProject !== undefined && targetProject !== "") {
              if (agentHome === null) {
                infoError = "agent home is not configured";
              } else {
                try {
                  const resolvedAt = typeof res.proposal.resolvedAt === "number" ? res.proposal.resolvedAt : tools.store!.now();
                  const synced = await syncProposalInfo(agentHome, ws, homeWs(), {
                    name: targetProject,
                    ...(res.infoSync.note !== undefined ? { note: res.infoSync.note } : {}),
                    ...(res.infoSync.refs !== undefined ? { refs: res.infoSync.refs } : {}),
                    resolvedAt,
                    isReplay: res.alreadyResolved,
                    ...(res.infoSync.opId !== undefined ? { opId: res.infoSync.opId } : {}),
                  });
                  if (synced.changed) notifyProjectsChanged(ws);
                  const marked = tools.store!.markProposalInfoSynced(threadId, entryN, {
                    status: res.proposal.status,
                    project: targetProject,
                    ...(typeof res.proposal.resolvedAt === "number" ? { resolvedAt: res.proposal.resolvedAt } : {}),
                    ...(res.infoSync.opId !== undefined ? { opId: res.infoSync.opId } : {}),
                  });
                  if (!marked) {
                    const curEntry = tools.store!.getEntry(threadId, entryN);
                    const curThread = tools.store!.getThread(threadId);
                    if (curEntry?.proposal !== undefined && curThread !== null) {
                      res = { ...res, proposal: curEntry.proposal, thread: curThread, alreadyResolved: true };
                    }
                  } else if (res.infoSync.opId !== undefined) {
                    const keepOpIds = tools.store!.listPendingRenameInfoOpIds(ws ?? homeWs() ?? "");
                    await pruneAppliedOpIds(agentHome, ws, homeWs(), [res.infoSync.opId], keepOpIds).catch(() => {});
                  }
                } catch (e) {
                  infoError = (e as Error).message;
                }
              }
            }
          }

          const clientProposal =
            infoError !== undefined && res.proposal.status === "accepted"
              ? { ...res.proposal, status: "pending" as const }
              : res.proposal;
          const answer = json(200, JSON.stringify({
            proposal: clientProposal,
            thread: res.thread,
            alreadyResolved: res.alreadyResolved,
            ...(infoError !== undefined ? { infoError } : {}),
          }));
          if (infoError !== undefined) answer.noCache = true;
          return answer;
        });
      },
    },
    {
      method: "PUT",
      pattern: /^\/threads\/([^/]+)\/classification$/,
      handle: async (r: Request, [rawThread]: string[]): Promise<Answer> => {
        if (!tools.store) return error(503, "station store is not ready");
        if (!/^\d+$/.test(rawThread!)) return error(400, "thread must be a positive integer");
        const body = parseBody(r);
        if (body === null) return error(r.body.length > BODY_MOST ? 413 : 400, r.body.length > BODY_MOST ? "request too large" : "invalid JSON body");

        const change: { project?: string | null; tags?: string[] | null; lock: boolean; force: boolean } = { lock: true, force: true };
        try {
          if ("project" in body) {
            if (body.project !== null && typeof body.project !== "string") return error(400, "project must be a string or null");
            change.project = body.project === null ? null : normalizeProject(body.project);
          }
          if ("tags" in body) {
            if (body.tags !== null && !Array.isArray(body.tags)) return error(400, "tags must be an array of strings or null");
            change.tags = body.tags === null ? null : normalizeTags(body.tags, true);
          }
        } catch (e) {
          return error(400, (e as Error).message, errorCodeOf(e));
        }

        let res;
        try {
          res = tools.store.setThreadClassification(Number(rawThread), change);
        } catch (e) {
          const msg = (e as Error).message;
          return error(msg.startsWith("unknown thread") ? 404 : 400, msg, errorCodeOf(e));
        }

        let infoError: string | undefined;
        if (typeof change.project === "string" && change.project !== "") {
          const agentHome = agentHomeOf(tools);
          if (agentHome !== null) {
            const ws = viewerWs(r);
            try {
              const reg = await ensureProjectRegistered(agentHome, ws, homeWs(), {
                name: change.project,
                now: tools.store.now(),
                keepOpIds: tools.store.listPendingRenameInfoOpIds(ws ?? homeWs() ?? ""),
              });
              if (reg.changed) notifyProjectsChanged(ws);
            } catch (e) {
              infoError = (e as Error).message;
            }
          }
        }

        const answer = json(200, JSON.stringify({ thread: res.thread, changed: res.changed, ...(infoError !== undefined ? { infoError } : {}) }));
        if (infoError !== undefined) answer.noCache = true;
        return answer;
      },
    },
    {
      // Many chats classified at once by a person (the app's one-step tidy, a drag of several): each as
      // PUT /threads/:id/classification, all in one transaction, the projects named registered in PROJECTS.jsonl.
      method: "POST",
      pattern: /^\/threads\/batch-classify$/,
      handle: async (r: Request): Promise<Answer> => {
        if (!tools.store) return error(503, "station store is not ready");
        const body = parseBody(r);
        if (body === null) return error(r.body.length > BODY_MOST ? 413 : 400, r.body.length > BODY_MOST ? "request too large" : "invalid JSON body");
        const parsed = batchItems(body.items);
        if (typeof parsed === "string") return error(400, parsed);
        // (each chat as PUT /threads/:id/classification takes it: one of another workspace, or handed to another
        // station, is none here and never written)
        const store = tools.store;
        const checked = parsed.map((item) => {
          if ("error" in item) return item;
          const why = elsewhere(store, `/threads/${item.thread}/classification`, r.viewer);
          return why === null ? item : { thread: item.thread, error: why };
        });
        const valid = checked.filter((item): item is BatchItem => !("error" in item));
        const done = valid.length === 0 ? [] : store.setThreadsClassification(valid);
        let next = 0;
        const answers = checked.map((item) => ("error" in item ? { thread: item.thread, ok: false, error: item.error } : done[next++]!));
        const appliedItems = done.filter((d) => d.ok).map((d) => ({ thread: d.thread, project: d.project ?? "", locked: d.locked === true, prevProject: d.prevProject ?? "", prevLocked: d.prevLocked === true }));
        const named = [...new Set(valid.filter((v, i) => typeof v.project === "string" && v.project !== "" && done[i]!.ok).map((v) => v.project as string))];
        let infoError: string | undefined;
        const agentHome = agentHomeOf(tools);
        if (named.length > 0 && agentHome !== null) {
          const ws = viewerWs(r);
          let changed = false;
          const keepOpIds = tools.store.listPendingRenameInfoOpIds(ws ?? homeWs() ?? "");
          for (const name of named) {
            try {
              const reg = await ensureProjectRegistered(agentHome, ws, homeWs(), { name, now: tools.store.now(), keepOpIds });
              changed ||= reg.changed;
            } catch (e) {
              infoError ??= (e as Error).message;
            }
          }
          if (changed) notifyProjectsChanged(ws);
        }
        const answer = json(200, JSON.stringify({ results: answers.map((a) => ({ thread: a.thread, ok: a.ok, ...("changed" in a ? { changed: a.changed } : {}), ...(a.error !== undefined ? { error: a.error } : {}), ...("skipped" in a && a.skipped === true ? { skipped: true } : {}), ...("projectRev" in a && a.projectRev !== undefined ? { projectRev: a.projectRev } : {}) })), appliedItems, ...(infoError !== undefined ? { infoError } : {}) }));
        if (infoError !== undefined) answer.noCache = true;
        return answer;
      },
    },
    {
      // The one-step tidy's plan: which chats go to which folder and which new folders to make, asked of a model
      // (sessions/organize.ts) and kept only as far as it names what was asked (projects/organize.ts).
      method: "POST",
      pattern: /^\/(?:projects|folders)\/organize-plan$/,
      handle: async (r: Request): Promise<Answer> => {
        const hub = tools.agents?.hub;
        if (!hub) return error(503, "station hub is not ready");
        const body = parseBody(r);
        if (body === null) return error(r.body.length > BODY_MOST ? 413 : 400, r.body.length > BODY_MOST ? "request too large" : "invalid JSON body");
        const input = organizeInputOf(body, r.path === "/folders/organize-plan");
        if (typeof input === "string") return error(400, input);
        try {
          const plan = await planOrganize(hub, viewerWs(r), r.viewer, input, undefined, r.signal);
          return json(200, JSON.stringify(plan));
        } catch (e) {
          if (e instanceof OrganizeError) {
            const answer = error(e.status, e.message, errorCodeOf(e));
            answer.noCache = true;
            return answer;
          }
          return error(500, (e as Error).message);
        }
      },
    },
    {
      method: "GET",
      pattern: /^\/projects\/info$/,
      handle: async (r: Request): Promise<Answer> => {
        const agentHome = agentHomeOf(tools);
        if (agentHome === null) return json(200, JSON.stringify({ projects: {} }));
        try {
          const { projects, corruptLines } = await readProjectsInfoLenient(agentHome, viewerWs(r), homeWs());
          return json(200, JSON.stringify({ projects, ...(corruptLines > 0 ? { corruptLines } : {}) }));
        } catch (e) {
          return error(500, (e as Error).message);
        }
      },
    },
    {
      method: "PUT",
      pattern: /^\/projects\/info$/,
      handle: (r: Request): Promise<Answer> => writeInfo(r, false),
    },
    {
      // A folder made only where there is none (the one-step tidy's, a folder made by name): one kept already keeps its
      // prompt (409 `project_already_exists`). Its own route, so that a station from before refuses it (404) rather
      // than write over a prompt with what PUT's edit leaves out.
      method: "POST",
      pattern: /^\/projects\/info$/,
      handle: (r: Request): Promise<Answer> => writeInfo(r, true),
    },
    {
      // A folder taken out of PROJECTS.jsonl (as PUT /projects/info with `delete`), but with `onlyIfEmpty` (the query's
      // or the body's) only while no chat of the workspace, archived or not, is in it.
      method: "DELETE",
      pattern: /^\/projects\/([^/]+)$/,
      handle: async (r: Request, [raw]: string[]): Promise<Answer> => {
        const agentHome = agentHomeOf(tools);
        if (agentHome === null) return error(503, "station agent home is not configured");
        const body = r.body.length === 0 ? {} : parseBody(r);
        if (body === null) return error(r.body.length > BODY_MOST ? 413 : 400, r.body.length > BODY_MOST ? "request too large" : "invalid JSON body");
        const onlyIfEmpty = param(r, "onlyIfEmpty") === "true" || body.onlyIfEmpty === true;
        // (`ifUpdatedAt`: let go of only as it was then, never one edited since, as by another device)
        const inQuery = param(r, "ifUpdatedAt");
        const ifUpdatedAt = inQuery !== undefined ? (inQuery.trim() !== "" ? Number(inQuery) : NaN)
          : body.ifUpdatedAt === undefined ? undefined : typeof body.ifUpdatedAt === "number" ? body.ifUpdatedAt : NaN;
        if (ifUpdatedAt !== undefined && !Number.isFinite(ifUpdatedAt)) return error(400, "ifUpdatedAt must be a number");
        const ws = viewerWs(r);
        let name: string;
        try {
          name = normalizeProject(segment(raw!));
        } catch (e) {
          return error(400, (e as Error).message, errorCodeOf(e));
        }
        if (name === "") return codedError(400, "project name is required", "station.refused.project.nameNeeded");
        // (any chat of the workspace in it, archived ones too: one unarchived later would come back to none)
        if (onlyIfEmpty && tools.store?.hasLocalProject(ws ?? "", name, homeWs()) === true) {
          return json(409, JSON.stringify({ error: `project ${name} still has chats`, code: "project_not_empty", notEmpty: true }));
        }
        const keepOpIds = tools.store?.listPendingRenameInfoOpIds(ws ?? homeWs() ?? "");
        try {
          const store = tools.store;
          const { doc, modified, notEmpty } = await updateProjectInfo(agentHome, ws, homeWs(), {
            name,
            delete: true,
            ...(ifUpdatedAt !== undefined ? { ifUpdatedAt } : {}),
            // (asked again as its file is put in place: a chat put in it meanwhile, as by a batch, keeps it)
            ...(onlyIfEmpty && store !== undefined ? { checkBeforeDelete: () => !store.hasLocalProject(ws ?? "", name, homeWs()) } : {}),
            now: tools.store?.now() ?? 0,
            ...(keepOpIds !== undefined ? { keepOpIds } : {}),
          });
          if (notEmpty === true) return json(409, JSON.stringify({ error: `project ${name} still has chats`, code: "project_not_empty", notEmpty: true }));
          if (modified === true) return json(409, JSON.stringify({ error: `project ${name} was modified`, code: "project_modified", modified: true }));
          notifyProjectsChanged(ws);
          return json(200, JSON.stringify(stripInternalProjectInfo(doc)));
        } catch (e) {
          const msg = (e as Error).message;
          return error(/corrupt|invalid PROJECTS\.jsonl|exceeds/i.test(msg) ? 500 : 400, msg, errorCodeOf(e));
        }
      },
    },
    {
      method: "POST",
      pattern: /^\/projects\/(rename|merge)$/,
      handle: async (r: Request, [action]: string[]): Promise<Answer> => {
        const hub = tools.agents?.hub;
        if (!hub) return error(503, "station hub is not ready");
        const ws = viewerWs(r);
        if (ws === null || ws === "") return error(400, "workspace is required");
        if (hub.isRigIn(ws)) return codedError(403, "a rig does not manage workspace projects", "station.refused.rig.tasksOnly");
        if (hub.quietIn(ws)) return error(409, "this station is retiring from this workspace");
        const body = parseBody(r);
        if (body === null) return error(r.body.length > BODY_MOST ? 413 : 400, r.body.length > BODY_MOST ? "request too large" : "invalid JSON body");
        if (typeof body.from !== "string" || typeof body.to !== "string") {
          return error(400, "from and to must be strings");
        }
        const rawKey = Object.entries(r.headers ?? {}).find(([k]) => k.toLowerCase() === "idempotency-key")?.[1]?.trim() || "";
        const opKey = rawKey !== "" ? `${r.viewer.sub || r.viewer.email || ""}\0${action}\0${rawKey}` : undefined;
        try {
          const res = await renameOrMergeProject(hub, ws, action as "rename" | "merge", body.from, body.to, { checkKnown: true, skipPrivate: false, ...(opKey ? { opKey } : {}) });
          const answer = json(200, JSON.stringify(res));
          if (
            res.infoError !== undefined ||
            res.rosterError !== undefined ||
            res.peers.some((p) => p.status !== "ok" && p.status !== "rig")
          ) {
            answer.noCache = true;
          }
          return answer;
        } catch (e) {
          if (e instanceof Refused) {
            return refusedAnswer(e);
          }
          return error(500, (e as Error).message);
        }
      },
    },
    {
      method: "POST",
      pattern: /^\/tags\/(rename|delete)$/,
      handle: async (r: Request, [action]: string[]): Promise<Answer> => {
        if (!tools.store) return error(503, "station store is not ready");
        const body = parseBody(r);
        if (body === null) return error(r.body.length > BODY_MOST ? 413 : 400, r.body.length > BODY_MOST ? "request too large" : "invalid JSON body");
        if (body.workspace !== undefined && body.workspace !== null && typeof body.workspace !== "string") {
          return error(400, "workspace must be a string");
        }
        const bodyWs = typeof body.workspace === "string" ? body.workspace.trim() : "";
        if (bodyWs !== "" && r.viewer.workspace && bodyWs !== r.viewer.workspace) {
          return error(403, "workspace mismatch");
        }
        const ws = r.viewer.workspace || (bodyWs !== "" ? bodyWs : null) || homeWs();
        const hub = tools.agents?.hub;
        if (hub && ws !== null && ws !== "") {
          if (hub.isRigIn(ws)) return codedError(403, "a rig does not manage workspace tags", "station.refused.rig.tasksOnly");
          if (hub.quietIn(ws)) return error(409, "this station is retiring from this workspace");
        }
        if (typeof body.from !== "string") return error(400, "from must be a string");
        let from: string;
        let to: string | null = null;
        try {
          const normFrom = normalizeTags([body.from], true);
          if (normFrom.length === 0) return error(400, "from tag is required");
          from = normFrom[0]!;
          if (action === "rename") {
            if (typeof body.to !== "string") return error(400, "to must be a string");
            const normTo = normalizeTags([body.to], true);
            if (normTo.length === 0) return error(400, "to tag is required");
            to = normTo[0]!;
            if (to === from) return error(400, "from and to tags must differ");
          }
        } catch (e) {
          return error(400, (e as Error).message, errorCodeOf(e));
        }
        try {
          const res = tools.store.renameOrDeleteTagInWorkspace(ws, homeWs(), from, to, { viewerHome: r.viewer.home !== false });
          return json(200, JSON.stringify(res));
        } catch (e) {
          return error(500, (e as Error).message);
        }
      },
    },
  ];
}
