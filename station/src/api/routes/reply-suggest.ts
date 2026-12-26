// Whether a person is offered reply suggestions in chats, carried by their devices across workspaces as progress.ts is.
// GET /reply-suggest gives the asker's own (`replySuggest`, null before any); PUT /reply-suggest `{replySuggest}` keeps
// the newer of what is kept and what their device brings and answers it. A change is told to that person's devices alone
// (`replySuggest`, `{workspace}`). `told` says they chose it having read what is sent for suggestions: on without it is
// not on.
import { type Answer, type Request, error, genericError, json } from "../request.ts";
import type { Route } from "../admin.ts";
import { log } from "../../ops/log.ts";

export type ReplySuggestPref = { enabled: boolean; rev: number; at: number; told?: true };
export type ReplySuggestKept = { replySuggestPrefs(ws: string, sub: string): string | null; putReplySuggestPrefs(ws: string, sub: string, json: string): void };

const BODY_MOST = 4096;

function safeCount(v: unknown, least: number): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= least ? v : null;
}

function replySuggestOf(raw: unknown): ReplySuggestPref | string {
  if (!raw || typeof raw !== "object") return "replySuggest: {enabled, rev, at}";
  const r = raw as Record<string, unknown>;
  if (typeof r.enabled !== "boolean") return "replySuggest: enabled is a boolean";
  const rev = safeCount(r.rev, 1);
  const at = safeCount(r.at, 0);
  if (rev === null || at === null) return "replySuggest: rev and at are whole numbers";
  return { enabled: r.enabled, rev, at, ...(r.told === true ? { told: true as const } : {}) };
}

function newerReplySuggest(a: ReplySuggestPref, b: ReplySuggestPref): ReplySuggestPref {
  if (a.rev !== b.rev) return a.rev > b.rev ? a : b;
  if (a.at !== b.at) return a.at > b.at ? a : b;
  if (a.enabled !== b.enabled) return !a.enabled ? a : b;
  // (one choice, a station from before `told` having kept it without)
  return b.told ? b : a;
}

export function routes({ kept, told }: { kept: ReplySuggestKept; told?: (ws: string, sub: string) => void }): Route[] {
  const read = (ws: string, sub: string): ReplySuggestPref | null => {
    const text = kept.replySuggestPrefs(ws, sub);
    if (text === null) return null;
    try {
      const parsed = replySuggestOf(JSON.parse(text));
      if (typeof parsed === "string") {
        log.warn("reply-suggest", "reply suggest preference does not read; taken as not set", { error: parsed });
        return null;
      }
      return parsed;
    } catch (e) {
      log.warn("reply-suggest", "reply suggest preference does not read; taken as not set", { error: (e as Error).message });
      return null;
    }
  };
  return [
    {
      method: "GET",
      pattern: /^\/reply-suggest$/,
      handle: async (r: Request): Promise<Answer> => {
        if (!r.viewer.sub) return error(403, "reply suggestion settings are a person's own");
        return json(200, JSON.stringify({ replySuggest: read(r.viewer.workspace, r.viewer.sub) }));
      },
    },
    {
      method: "PUT",
      pattern: /^\/reply-suggest$/,
      handle: async (r: Request): Promise<Answer> => {
        if (!r.viewer.sub) return error(403, "reply suggestion settings are a person's own");
        if (r.body.length > BODY_MOST) return genericError(413, "request too large");
        let given: ReplySuggestPref;
        try {
          const parsed = replySuggestOf((JSON.parse(r.body.toString("utf8") || "{}") as { replySuggest?: unknown } | null)?.replySuggest);
          if (typeof parsed === "string") return error(400, parsed);
          given = parsed;
        } catch {
          return genericError(400, "invalid JSON");
        }
        const { workspace: ws, sub } = r.viewer;
        const was = read(ws, sub);
        const now = was === null ? given : newerReplySuggest(was, given);
        if (was === null || was.enabled !== now.enabled || was.rev !== now.rev || was.at !== now.at || was.told !== now.told) {
          kept.putReplySuggestPrefs(ws, sub, JSON.stringify(now));
          told?.(ws, sub);
        }
        return json(200, JSON.stringify({ replySuggest: now }));
      },
    },
  ];
}
