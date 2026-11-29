// Collaborative bookmarks and human-only mini-IM routes:
//   GET    /threads/:id/bookmarks
//   GET    /bookmarks/mentions
//   POST   /threads/:id/bookmarks
//   POST   /threads/:id/bookmarks/:bid/comments
//   POST   /threads/:id/bookmarks/:bid/resolve
//   POST   /threads/:id/bookmarks/:bid/read
//   DELETE /threads/:id/bookmarks/:bid
// Mutations push a real-time SSE `bookmarks` event to the workspace (zero polling) and never wake agents.
import { type Answer, type Request, Refused, error, input, ok, segment } from "../request.ts";
import type { Route, Tools } from "../admin.ts";
import type { Store } from "../../store/store.ts";
import { threadSeen } from "../seen.ts";
import {
  addBookmarkComment,
  createBookmark,
  deleteBookmark,
  listThreadBookmarks,
  listWorkspaceMentions,
  markBookmarkRead,
  normalizeMentions,
  setBookmarkResolved,
} from "../../store/bookmarks.ts";

function wholePositive(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? v : null;
}

export const routes = ({ store, events }: Tools): Route[] => {
  const run = async (f: (s: Store) => Answer): Promise<Answer> => {
    if (store === undefined) return error(503, "station starting");
    try {
      return f(store);
    } catch (e) {
      if (e instanceof Refused) return error(e.status, e.message);
      return error(500, (e as Error).message);
    }
  };

  const resolveThread = (s: Store, rawId: string) => {
    const idStr = segment(rawId);
    const n = /^[+-]?\d+$/.test(idStr) ? Number(idStr) : NaN;
    const found = Number.isSafeInteger(n) ? s.getThread(n) : null;
    if (found === null) throw new Refused(404, `unknown thread ${idStr}`);
    return found;
  };

  const notifyWorkspace = (r: Request, threadId: number, bookmarkId: string) => {
    const ws = r.viewer.workspace;
    events?.tell(
      "bookmarks",
      { workspace: ws, thread: threadId, bookmarkId },
      `bookmarks\0${ws}\0${threadId}`,
      { workspace: ws },
    );
  };

  const notifyViewer = (r: Request, threadId: number, bookmarkId: string) => {
    const ws = r.viewer.workspace;
    const to = r.viewer.sub ? { workspace: ws, subs: [r.viewer.sub] } : { workspace: ws };
    events?.tell(
      "bookmarks",
      { workspace: ws, thread: threadId, bookmarkId },
      `bookmarks-read\0${ws}\0${r.viewer.sub || r.viewer.email}\0${threadId}`,
      to,
    );
  };

  return [
    {
      method: "GET",
      pattern: /^\/*threads\/+([^/]+)\/+bookmarks\/?$/,
      handle: (r, [rawId]) =>
        run((s) => {
          const t = resolveThread(s, rawId!);
          const { bookmarks, unreadCount } = listThreadBookmarks(s.db, t.id, r.viewer.email);
          return ok({ thread: t.id, bookmarks, unreadCount });
        }),
    },
    {
      method: "GET",
      pattern: /^\/*bookmarks\/+mentions\/?$/,
      handle: (r) =>
        run((s) => {
          const { mentions, unreadCount } = listWorkspaceMentions(s.db, r.viewer.email, (threadId) => {
            const t = s.getThread(threadId);
            if (t === null || !threadSeen(s, r.viewer, threadId)) return { visible: false, session: "", title: "" };
            const members = s.threadSessions(threadId);
            const session = t.home ?? members[0]?.session ?? "";
            const title = t.title ?? t.autoTitle ?? "";
            return { visible: true, session, title };
          });
          return ok({ mentions, unreadCount });
        }),
    },
    {
      method: "POST",
      pattern: /^\/*threads\/+([^/]+)\/+bookmarks\/?$/,
      handle: (r, [rawId]) =>
        run((s) => {
          const t = resolveThread(s, rawId!);
          const i = input(r);
          const anchorSeq = wholePositive(i.anchorSeq);
          if (anchorSeq === null) throw new Refused(400, "anchorSeq must be a positive integer");
          const bookmark = createBookmark(
            s.db,
            t.id,
            {
              anchorSeq,
              anchorTs: typeof i.anchorTs === "string" ? i.anchorTs : "",
              quote: typeof i.quote === "string" ? i.quote : "",
              title: typeof i.title === "string" ? i.title : "",
              comment: typeof i.comment === "string" ? i.comment : "",
              mentions: normalizeMentions(i.mentions),
            },
            { email: r.viewer.email, name: r.viewer.name },
            s.now(),
          );
          notifyWorkspace(r, t.id, bookmark.id);
          return ok({ bookmark });
        }),
    },
    {
      method: "POST",
      pattern: /^\/*threads\/+([^/]+)\/+bookmarks\/+([^/]+)\/+comments\/?$/,
      handle: (r, [rawId, rawBid]) =>
        run((s) => {
          const t = resolveThread(s, rawId!);
          const bid = segment(rawBid!);
          const i = input(r);
          const text = typeof i.text === "string" ? i.text.trim() : "";
          if (text === "") throw new Refused(400, "comment text is required");
          const bookmark = addBookmarkComment(
            s.db,
            t.id,
            bid,
            text,
            normalizeMentions(i.mentions),
            { email: r.viewer.email, name: r.viewer.name },
            s.now(),
          );
          if (bookmark === null) throw new Refused(404, `unknown bookmark ${bid}`);
          notifyWorkspace(r, t.id, bookmark.id);
          return ok({ bookmark });
        }),
    },
    {
      method: "POST",
      pattern: /^\/*threads\/+([^/]+)\/+bookmarks\/+([^/]+)\/+resolve\/?$/,
      handle: (r, [rawId, rawBid]) =>
        run((s) => {
          const t = resolveThread(s, rawId!);
          const bid = segment(rawBid!);
          const i = input(r);
          const resolved = i.resolved !== false;
          const updated = setBookmarkResolved(s.db, t.id, bid, resolved, { email: r.viewer.email, name: r.viewer.name }, s.now());
          if (!updated) throw new Refused(404, `unknown bookmark ${bid}`);
          notifyWorkspace(r, t.id, bid);
          return ok({ ok: true, id: bid, resolved });
        }),
    },
    {
      method: "POST",
      pattern: /^\/*threads\/+([^/]+)\/+bookmarks\/+([^/]+)\/+read\/?$/,
      handle: (r, [rawId, rawBid]) =>
        run((s) => {
          const t = resolveThread(s, rawId!);
          const bid = segment(rawBid!);
          const updated = markBookmarkRead(s.db, t.id, bid, r.viewer.email, s.now());
          if (!updated) throw new Refused(404, `unknown bookmark ${bid}`);
          notifyViewer(r, t.id, bid);
          return ok({ ok: true, id: bid });
        }),
    },
    {
      method: "DELETE",
      pattern: /^\/*threads\/+([^/]+)\/+bookmarks\/+([^/]+)\/?$/,
      handle: (r, [rawId, rawBid]) =>
        run((s) => {
          const t = resolveThread(s, rawId!);
          const bid = segment(rawBid!);
          const deleted = deleteBookmark(s.db, t.id, bid);
          if (!deleted) throw new Refused(404, `unknown bookmark ${bid}`);
          notifyWorkspace(r, t.id, bid);
          return ok({ ok: true, id: bid });
        }),
    },
  ];
};
