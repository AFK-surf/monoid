// What a viewer marks on chats and sessions, written straight to the store (admin/mod.rs): read positions, names,
// pins, keeping, dismissing, closing a card, widget states. What needs a running session (messages, archiving, stopping)
// is the hub's (routes/hub.ts).
import { FOLDER_BYTES, folderId, userFoldersOf } from "../../../../shared/folder-records.ts";
import { SHARED_FOLDERS_SUB } from "../../../../shared/workspace-settings.ts";
import { EVENT_HEADER } from "../events.ts";
import { checkWrite, members, sessionSeen } from "../seen.ts";
import { type Request, type Answer, codedError, codedRefusal, genericRefusal, segment, ok, Refused, input, saidRefusal, thrownAnswer } from "../request.ts";
import { CodedRefusal } from "../../ops/notice-code.ts";
import type { Route, Tools } from "../admin.ts";
import { STILLFAIL_SURFACE, cardOfEntry } from "../../store/rows.ts";
import type { Store } from "../../store/store.ts";
import { matchCloseCardOption } from "../../store/card-choice.ts";


/// The most a widget's state takes, as JSON; the most of its modelContent the agent
/// is told, in characters.
const WIDGET_STATE_MAX = 16384;
const WIDGET_MODEL_MAX = 4000;


/// A name given by hand (`title`): trimmed, at most 80 characters; none or empty is null.
function title(i: Record<string, unknown>): string | null {
  const t = typeof i.title === "string" ? i.title.trim() : "";
  return t === "" ? null : [...t].slice(0, 80).join("");
}

/// What of a widget's state is for the agent: its modelContent, a string as it is and anything else as JSON, cut.
function widgetModel(state: unknown): string | null {
  if (state === null || typeof state !== "object" || !("modelContent" in state)) return null;
  const model = (state as any).modelContent;
  if (model === null) return null;
  return [...(typeof model === "string" ? model : JSON.stringify(model))].slice(0, WIDGET_MODEL_MAX).join("");
}

/// A whole number from JSON (`as_f64` with no fraction), at least `min`.
function whole(v: unknown, min: number): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= min ? v : null;
}

export function withEvent(answer: Answer, at: string | null): Answer {
  if (at !== null && answer.status >= 200 && answer.status < 300) answer.headers[EVENT_HEADER] = at;
  return answer;
}

function pinFolder(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (!folderId(value)) throw genericRefusal(400, "invalid folder");
  return value;
}

export const routes = ({ read, store, cardChoice, events }: Tools): Route[] => {
  const marked = (answer: Answer) => withEvent(answer, events?.eventHead() ?? null);
  /// Answered by the store, its refusals as `{error}`; 503 while there is no store (a station starting).
  const write = async (f: (s: Store) => Promise<Answer> | Answer): Promise<Answer> => {
    if (store === undefined) return codedError(503, "station starting", "station.refused.station.starting");
    try {
      return await f(store);
    } catch (e) {
      if (!(e instanceof Refused) && e instanceof CodedRefusal && e.errorCode?.key === "station.refused.readOnly") {
        return codedError(403, e.message, "station.refused.readOnly");
      }
      return thrownAnswer(e, 500);
    }
  };
  const session = (s: Store, key: string) => {
    if (s.getSession(key) === null) throw codedRefusal(404, `unknown session ${key}`, "station.refused.chat.gone");
  };
  const thread = (s: Store, id: string) => {
    const n = /^[+-]?\d+$/.test(id) ? Number(id) : NaN;
    const found = Number.isSafeInteger(n) ? s.getThread(n) : null;
    if (found === null) throw codedRefusal(404, `unknown thread ${id}`, "station.refused.chat.gone");
    return found;
  };
  const threadView = (r: Request, id: number) => read(r, "thread", { id: String(id), viewer: r.viewer, lang: r.lang });

  return [
    {
      method: "POST",
      pattern: /^\/*sessions\/+([^/]+)\/+title(?:\/.*)?$/,
      handle: (r, [k]) =>
        write(async (s) => {
          const i = input(r);
          const key = segment(k!);
          session(s, key);
          const name = title(i);
          const anchor = s.conversationOf(key);
          s.setTitle(anchor, name);
          // Once the session has a chat of its own, the list names it by that chat: the chat takes the name too.
          const home = s.homeChat(anchor);
          if (home !== null) s.setThreadTitle(home.id, name);
          return withEvent(ok({ ok: true }), await events?.whenSharedFlushed() ?? null);
        }),
    },
    {
      method: "PUT",
      pattern: /^\/*sessions\/+([^/]+)\/+widget-state(?:\/.*)?$/,
      handle: (r, [k]) =>
        write((s) => {
          const i = input(r);
          const key = segment(k!);
          session(s, key);
          const path = i.path === undefined || i.path === null ? "" : typeof i.path === "string" ? i.path : JSON.stringify(i.path);
          if (path === "") throw new Refused(400, "path is required");
          const state = i.state === undefined ? null : i.state;
          const text = JSON.stringify(state);
          if (Buffer.byteLength(text) > WIDGET_STATE_MAX) throw new Refused(400, `widget state is over ${WIDGET_STATE_MAX} bytes`);
          s.putWidgetState(key, path, text, widgetModel(state));
          return ok({ ok: true });
        }),
    },
    {
      method: "POST", pattern: /^\/folders\/migrate-from-projects$/,
      handle: r => write(s => {
        const { workspace, home, email, sub, role } = r.viewer;
        if (!sub) throw genericRefusal(403, "folders are a person's own");
        const shared = s.sharedFolders(workspace);
        if (shared && role === "viewer") throw codedRefusal(403, "read-only members cannot change this station", "station.refused.readOnly");
        const body = input(r);
        const { singleMember = false, extraSessions: manualSessions = body.manualSessions ?? [] } = body;
        if (typeof singleMember !== "boolean" || !Array.isArray(manualSessions) || manualSessions.length > 10000 ||
            manualSessions.some(k => typeof k !== "string" || !k)) throw genericRefusal(400, "invalid folder migration");
        return marked(ok(s.migrateFolders(workspace, home !== false, sub, email, singleMember, manualSessions, key => sessionSeen(s, r.viewer, key), shared)));
      }),
    },
    ...["GET", "PUT"].map((method): Route => ({
      method, pattern: /^\/folders$/,
      handle: r => write(s => {
        const { workspace, sub, email, role } = r.viewer;
        if (!sub) throw genericRefusal(403, "folders are a person's own");
        const shared = s.sharedFolders(workspace);
        if (method === "GET") return ok(s.userFolders(workspace, shared ? SHARED_FOLDERS_SUB : sub));
        if (shared && role === "viewer") throw codedRefusal(403, "read-only members cannot change this station", "station.refused.readOnly");
        let result;
        const raw = input(r, FOLDER_BYTES);
        try {
          result = s.putUserFolders(workspace, sub, email, userFoldersOf(raw), r.viewer.home !== false, shared);
        } catch (e) {
          if (e instanceof RangeError) throw genericRefusal(413, "request too large");
          if (e instanceof Error && e.message === "invalid folder record") throw genericRefusal(400, e.message);
          throw e;
        }
        if (result.changed) {
          if (shared) events?.tell("folders", { workspace }, `folders\0${workspace}\0${SHARED_FOLDERS_SUB}`, { workspace });
          else events?.tell("folders", { workspace }, `folders\0${workspace}\0${sub}`, { workspace, subs: [sub] });
        }
        return marked(ok(result.doc));
      }),
    })),
    {
      method: "POST", pattern: /^\/sessions\/batch-pin$/,
      handle: r => write(s => {
        const items = input(r).items;
        if (!Array.isArray(items) || items.length > 200) throw genericRefusal(400, "invalid pins");
        return marked(ok(s.batchPin(r.viewer.email, items.map(item => {
          if (typeof item?.session !== "string" || typeof item.pinned !== "boolean" ||
              (item.expectPinned !== undefined && typeof item.expectPinned !== "boolean")) throw genericRefusal(400, "invalid pin");
          if (!sessionSeen(s,r.viewer,item.session)) throw codedRefusal(404, "unknown session", "station.refused.chat.gone");
          session(s, item.session);
          return { session: item.session, pinned: item.pinned, folder: pinFolder(item.folder),
            expectPinned: item.expectPinned, expectFolder: item.expectFolder === undefined ? undefined : pinFolder(item.expectFolder) };
        }), { ws: r.viewer.workspace, readOnly: r.viewer.role === "viewer" })));
      }),
    },
    // A chat kept at the top of the viewer's list (PUT), or let go: by its item's id, its session's key.
    ...["PUT", "DELETE"].map(
      (method): Route => ({
        method,
        pattern: /^\/*sessions\/+([^/]+)\/+pin(?:\/.*)?$/,
        handle: (r, [k]) =>
          write((s) => {
            const key = segment(k!);
            session(s, key);
            const anchor = s.conversationOf(key);
            const pinned = method === "PUT";
            const folder = pinned ? pinFolder(input(r).folder) : null;
            s.setPin(r.viewer.email, key, pinned, folder, { ws: r.viewer.workspace, readOnly: r.viewer.role === "viewer" });
            return marked(ok({ session: anchor, pinned, ...(pinned ? { folder } : {}) }));
          }),
      }),
    ),
    // A chat the viewer kept (PUT …/keep, below) let go.
    {
      method: "DELETE",
      pattern: /^\/*threads\/+([^/]+)\/+keep(?:\/.*)?$/,
      handle: (r, [rawId]) =>
        write((s) => {
          const t = thread(s, segment(rawId!));
          s.unkeepChat(r.viewer.email, t.id);
          return marked(ok({ kept: false }));
        }),
    },
    {
      method: "PUT",
      pattern: /^\/*threads\/+([^/]+)\/+(read|hidden|muted|title|keep|dismissed|closed-card)(?:\/.*)?$/,
      handle: (r, [rawId, action]) =>
        write(async (s) => {
          const t = thread(s, segment(rawId!));
          const viewer = r.viewer.email;
          switch (action) {
            case "hidden": {
              const hidden = input(r).hidden;
              if (typeof hidden !== "boolean") throw genericRefusal(400, "hidden must be a boolean");
              s.setChatHidden(viewer, t.id, hidden);
              return marked(ok({ hidden }));
            }
            case "muted": {
              const muted = input(r).muted;
              if (typeof muted !== "boolean") throw genericRefusal(400, "muted must be a boolean");
              s.setChatMuted(viewer, t.id, muted);
              return marked(ok({ muted }));
            }
            case "read": {
              const n = whole(input(r).n, 0);
              if (n === null) throw saidRefusal(r.lang, 400, "station.admin.badN");
              return ok({ viewer, thread: t.id, n: s.setRead(viewer, t.id, n) });
            }
            // A chat named by hand; no name (or an empty one) names it by its first message again.
            case "title": {
              if (t.surface !== STILLFAIL_SURFACE) throw saidRefusal(r.lang, 400, "station.admin.renameOnlyStillfail");
              s.setThreadTitle(t.id, title(input(r)));
              const [answer, at] = await Promise.all([threadView(r, t.id), events?.whenSharedFlushed()]);
              return withEvent(answer, at ?? null);
            }
            case "keep":
              s.keepChat(viewer, t.id);
              return marked(ok({ kept: true }));
            // A card (or a need) the viewer will not take up (its post's entry `n`): off their list, on every device of
            // theirs; still pending for everyone else.
            case "dismissed": {
              const n = whole(input(r).n, 1);
              if (n === null) throw saidRefusal(r.lang, 400, "station.admin.badN");
              const asked = s.entriesBetween(t.id, n, n)[0];
              if (asked === undefined || (cardOfEntry(asked) === undefined && asked.authorKind !== "agent")) {
                throw saidRefusal(r.lang, 404, "station.admin.nothingWaiting");
              }
              s.dismiss(viewer, t.id, n);
              return marked(ok({ dismissed: { thread: t.id, n } }));
            }
            // End this question without sending a message or starting an agent turn.
            default: {
              const i = input(r);
              const n = typeof i.n === "number" && Number.isSafeInteger(i.n) && i.n > 0 ? i.n : null;
              if (n === null) throw saidRefusal(r.lang, 400, "station.admin.badN");
              // (the chosen option's label, its id, or both: card-choice.ts says which decides)
              const option = typeof i.option === "string" ? i.option.trim() : "";
              const optionId = typeof i.optionId === "string" ? i.optionId.trim() : "";
              if (option === "" && optionId === "") throw saidRefusal(r.lang, 400, "station.admin.badOption");
              // (a part's own card, a station's retirement's: who may choose on it is the part's to say, as this member)
              const asked = s.entriesBetween(t.id, n, n)[0];
              const card = asked === undefined ? undefined : cardOfEntry(asked);
              const own = card === undefined || card === null ? undefined : cardChoice?.(card);
              const at = { thread: t.id, n, ts: asked?.ts ?? null };
              const why = own?.may(r.viewer, card, at) ?? null;
              if (why !== null) throw typeof why === "string" ? new Refused(403, why) : new Refused(403, why.message, { errorCode: why.errorCode });
              checkWrite(s, members(s, r.viewer, t.id));
              const closed = s.closeCardWithResult(viewer, t.id, n, option, r.lang, optionId || undefined);
              if (closed === "rejected") throw saidRefusal(r.lang, 409, "station.admin.waitChanged");
              if (closed === "closed") {
                // (the part is told the card's own label and only an id the card gives that option, never the words a
                // device showed it in: an id asked for on a card from before ids decides nothing)
                const matched = card !== undefined && card !== null ? matchCloseCardOption(card, option, optionId || undefined) : null;
                own?.chosen(r.viewer, card, matched?.label ?? option, at, matched?.id);
              }
              s.setRead(viewer, t.id, n);
              return withEvent(ok({ closedCard: { thread: t.id, n } }), await events?.whenSharedFlushed() ?? null);
            }
          }
        }),
    },
  ];
};
