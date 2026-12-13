// The recent chat_list: count and order the chats first, then read details only for those displayed. The count and
// ordering still consider every chat, but need neither each chat's people nor its merged messages.
import type { DatabaseSync } from "node:sqlite";
import { toThread, type Membership, type MessageRow, type SessionRow, type ThreadSummary } from "./rows.ts";

export type ChatListSession = Pick<SessionRow, "key" | "title" | "archivedAt" | "ws" | "runtime" | "model" | "effort" | "running" | "createdBy">;
export type ChatListThread = Pick<ThreadSummary, "thread" | "sessions" | "lastMessage" | "firstText">;
export type RecentChatList = { threads: ChatListThread[]; sessions: ChatListSession[]; total: number };
export type ChatListFilter = { model?: string; createdBy?: string; archived?: boolean; project?: string; offset?: number };

/// A chat with a home belongs there; otherwise it belongs to any of its sessions' workspaces, or the home workspace
/// when it has none. Unknown sessions, and sessions with no workspace, belong to the home workspace too.
const CHAT_FROM = `FROM threads t
  LEFT JOIN sessions h ON h.key = t.home
  LEFT JOIN thread_state s ON s.thread = t.id
  LEFT JOIN entries e ON e.thread = t.id AND e.n = s.said_n AND e.kind = 'message'`;
const CHAT_SCOPE = `?1 IS NULL OR CASE
    WHEN t.home IS NOT NULL THEN COALESCE(h.ws, ?2) = ?1
    WHEN NOT EXISTS (SELECT 1 FROM thread_sessions m WHERE m.thread = t.id) THEN ?2 = ?1
    ELSE EXISTS (SELECT 1 FROM thread_sessions m LEFT JOIN sessions a ON a.key = m.session
                 WHERE m.thread = t.id AND COALESCE(a.ws, ?2) = ?1)
  END`;
const SCOPED_CHATS = `${CHAT_FROM}\n  WHERE ${CHAT_SCOPE}`;
const CHAT_ORDER = "ORDER BY COALESCE(e.at, t.created_at) DESC, COALESCE(e.at, 0) DESC, t.created_at DESC, t.id DESC";
export const RECENT_CHAT_LIST = `SELECT t.id, COUNT(*) OVER () AS total ${SCOPED_CHATS} ${CHAT_ORDER} LIMIT ?3`;
const SEARCH_CHAT_MEMBERS = `(SELECT json_group_array(json_object('session', x.session, 'connect', x.connect, 'joinedAt', x.joined_at,
       'title', x.title, 'archivedAt', x.archived_at, 'ws', x.ws, 'runtime', x.runtime, 'model', x.model, 'effort', x.effort,
       'running', x.running, 'createdBy', x.created_by, 'present', x.present))
     FROM (SELECT m.session, m.connect, m.joined_at, a.title, a.archived_at, a.ws, a.runtime, a.model, a.effort, a.running, a.created_by, a.key IS NOT NULL AS present
       FROM thread_sessions m LEFT JOIN sessions a ON a.key = m.session WHERE m.thread = t.id
       ORDER BY m.joined_at, m.rowid) x) AS members`;
export const SEARCH_CHAT_LIST = `SELECT t.*, e.at AS said_at,
    CASE WHEN e.n IS NULL THEN NULL ELSE COALESCE((SELECT m.text FROM merged m WHERE m.thread = t.id AND m.n = s.said_n), '') END AS said_text,
    (SELECT substr(m.text, 1, 300) FROM merged m WHERE m.thread = t.id AND m.n = s.person_n) AS first_text,
    ${SEARCH_CHAT_MEMBERS}
  ${SCOPED_CHATS} ${CHAT_ORDER}`;
// A reader with an unfinished old edit lookup gets each summary separately through its bounded read.
export const SEARCH_CHAT_LIST_KEYS = `SELECT t.*, e.at AS said_at, ${SEARCH_CHAT_MEMBERS}
  ${SCOPED_CHATS} ${CHAT_ORDER}`;
// Count and page the same narrow keys in one snapshot. An empty page still has the count row.
// The outer join must restore the order, including the final tie breaker.
const PAGE_ORDER = "ORDER BY p.stamp DESC, p.said DESC, p.created_at DESC, p.id DESC";
const SEARCH_CHAT_PAGE = `WITH scoped AS MATERIALIZED (
  SELECT t.id, COALESCE(e.at, t.created_at) AS stamp, COALESCE(e.at, 0) AS said, t.created_at
  ${CHAT_FROM}
  WHERE (${CHAT_SCOPE})
    AND (?3 IS NULL OR (CASE WHEN typeof(t.project) = 'text' THEN t.project ELSE '' END) = ?3)
    AND (?4 IS NULL OR (t.hidden_at IS NOT NULL OR
      (h.archived_at IS NOT NULL AND EXISTS (
        SELECT 1 FROM thread_sessions m WHERE m.thread = t.id AND m.session = t.home))) = ?4)
), page AS MATERIALIZED (
  SELECT p.* FROM scoped p ${PAGE_ORDER} LIMIT ?5 OFFSET ?6
)
SELECT c.page_total, t.*, ${SEARCH_CHAT_MEMBERS}
FROM (SELECT COUNT(*) AS page_total FROM scoped) c
LEFT JOIN page p ON TRUE
LEFT JOIN threads t ON t.id = p.id
${PAGE_ORDER}`;
const SEARCH_CHAT_TEXTS_BATCH = `SELECT CAST(j.value AS INTEGER) AS id,
    CASE WHEN e.n IS NULL THEN NULL ELSE COALESCE((SELECT m.text FROM merged m WHERE m.thread = s.thread AND m.n = s.said_n), '') END AS said_text,
    (SELECT substr(m.text, 1, 300) FROM merged m WHERE m.thread = s.thread AND m.n = s.person_n) AS first_text
  FROM json_each(?) j
  LEFT JOIN thread_state s ON s.thread = CAST(j.value AS INTEGER)
  LEFT JOIN entries e ON e.thread = s.thread AND e.n = s.said_n AND e.kind = 'message'`;
const SEARCH_CHAT_FIRST_TEXT = "SELECT substr(m.text, 1, 300) AS t FROM thread_state s JOIN merged m ON m.thread = s.thread AND m.n = s.person_n WHERE s.thread = ?";
const SEARCH_TEXT_BATCH_SIZE = 500;

export function recentChatIds(db: DatabaseSync, ws: string | null, home: string | null, limit: number): { ids: number[]; total: number } {
  if (limit === 0) return { ids: [], total: 0 };
  const rows = db.prepare(RECENT_CHAT_LIST).all(ws, home, limit) as { id: number; total: number }[];
  return { ids: rows.map((r) => r.id), total: rows[0]?.total ?? 0 };
}

type SearchMember = {
  session: string; connect: string; joinedAt: number; title: string | null; archivedAt: number | null; ws: string | null;
  runtime: string | null; model: string | null; effort: string | null; running: number | null; createdBy: string | null; present: number;
};
type SearchSummary = { saidText: string | null; firstText: string | null };

export function matchesChatFilter(
  thread: { hiddenAt: number | null; home: string | null; createdBy: string | null; project?: string | null },
  members: readonly { session: string; archivedAt: number | null; model: string | null; createdBy: string | null }[],
  filter?: ChatListFilter,
): boolean {
  if (!filter) return true;
  if (filter.archived !== undefined) {
    const archived = thread.hiddenAt !== null || (thread.home !== null && members.some((m) => m.session === thread.home && m.archivedAt !== null));
    if (filter.archived !== archived) return false;
  }
  if (filter.project !== undefined) {
    const cur = thread.project ?? null;
    if (filter.project === "") {
      if (cur !== null && cur !== "") return false;
    } else if (cur !== filter.project) {
      return false;
    }
  }
  if (filter.model) {
    const want = filter.model.toLowerCase();
    if (!members.some((m) => (m.model ?? "").toLowerCase().includes(want))) return false;
  }
  if (filter.createdBy) {
    const want = filter.createdBy.toLowerCase();
    const creators = [thread.createdBy, ...members.map((m) => m.createdBy)].filter((c): c is string => c !== null && c !== "");
    if (!creators.some((c) => c.toLowerCase().includes(want))) return false;
  }
  return true;
}

// Leave coercions and text / member matching to the original JS path.
function pageStatement(db: DatabaseSync, limit: number, filter?: ChatListFilter) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500 ||
    (filter !== undefined && (filter === null || typeof filter !== "object" || Array.isArray(filter))) ||
    filter?.model !== undefined || filter?.createdBy !== undefined ||
    (filter?.offset !== undefined && (!Number.isInteger(filter.offset) || filter.offset < 0 || filter.offset > 0x7fffffff)) ||
    (filter?.archived !== undefined && typeof filter.archived !== "boolean") ||
    (filter?.project !== undefined && (typeof filter.project !== "string" || !filter.project.isWellFormed()))) return null;
  try {
    return db.prepare(SEARCH_CHAT_PAGE);
  } catch (error) {
    // Only the two columns introduced by the page predicate may be missing on an old database.
    if (error instanceof Error && (error as { errcode?: number }).errcode === 1 &&
      (error.message === "no such column: t.project" || error.message === "no such column: t.hidden_at")) return null;
    throw error;
  }
}

/// Search needs the titles and latest words of every chat in scope, but not its people, unread count or letters. Keep
/// only matched chats for the page, and count the rest without sending all of their details back to the hub.
export function searchChats(db: DatabaseSync, ws: string | null, home: string | null, limit: number, query: string,
  last: (id: number) => MessageRow | null, summary?: (id: number) => SearchSummary, filter?: ChatListFilter): RecentChatList {
  if (limit === 0) return { threads: [], sessions: [], total: 0 };
  const offset = typeof filter?.offset === "number" && Number.isFinite(filter.offset) && filter.offset > 0 ? Math.trunc(filter.offset) : 0;
  const hasFilter = filter !== undefined && (filter.archived !== undefined || filter.project !== undefined || Boolean(filter.model) || Boolean(filter.createdBy));
  const needTextsInSql = summary === undefined && query !== "" && !hasFilter;
  const useBatchTexts = summary === undefined && query !== "" && hasFilter;
  const threads: ChatListThread[] = [];
  const sessions = new Map<string, ChatListSession>();
  let total = 0;
  const candidates: { row: Record<string, unknown>; thread: ReturnType<typeof toThread>; members: SearchMember[] }[] = [];
  const page = query === "" ? pageStatement(db, limit, filter) : null;
  const rows = page
    ? page.iterate(ws, home, filter?.project ?? null, filter?.archived === undefined ? null : Number(filter.archived), limit, offset)
    : db.prepare(needTextsInSql ? SEARCH_CHAT_LIST : SEARCH_CHAT_LIST_KEYS).iterate(ws, home);
  for (const row of rows) {
    if (page) {
      total = row.page_total as number;
      if (row.id === null) continue;
    }
    const thread = toThread(row);
    const members = JSON.parse(row.members as string) as SearchMember[];
    if (!page && !matchesChatFilter(thread, members, filter)) continue;
    candidates.push({ row, thread, members });
  }
  const batchTexts = new Map<number, SearchSummary>();
  if (useBatchTexts && candidates.length > 0) {
    const stmt = db.prepare(SEARCH_CHAT_TEXTS_BATCH);
    for (let start = 0; start < candidates.length; start += SEARCH_TEXT_BATCH_SIZE) {
      const ids = candidates.slice(start, start + SEARCH_TEXT_BATCH_SIZE).map((c) => String(c.thread.id));
      for (const r of stmt.all(JSON.stringify(ids)) as { id: number; said_text: string | null; first_text: string | null }[]) {
        batchTexts.set(r.id, { saidText: r.said_text, firstText: r.first_text });
      }
    }
  }
  let firstTextStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  for (const { row, thread, members } of candidates) {
    let firstText: string | null = null;
    if (query !== "") {
      const found = summary ? summary(thread.id) : useBatchTexts ? (batchTexts.get(thread.id) ?? { saidText: null, firstText: null }) : undefined;
      firstText = found === undefined ? row.first_text as string | null : found.firstText;
      const titles = [thread.title, thread.autoTitle, firstText, ...members.map((m) => m.title ?? null)].filter((x): x is string => x !== null);
      const saidText = found === undefined ? row.said_text : found.saidText;
      const haystack = `${titles.join(" ")} ${saidText ?? ""} ${members.map((m) => m.session).join(" ")}`.toLowerCase();
      if (!haystack.includes(query)) continue;
    }
    if (!page) total++;
    if (page || (total > offset && threads.length < limit)) {
      if (query === "" && thread.title === null && thread.autoTitle === null) {
        if (summary) firstText = summary(thread.id).firstText;
        else {
          firstTextStmt ??= db.prepare(SEARCH_CHAT_FIRST_TEXT);
          firstText = (firstTextStmt.get(thread.id) as { t: string | null } | undefined)?.t ?? null;
        }
      }
      for (const m of members) {
        if (m.present) {
          sessions.set(m.session, {
            key: m.session, title: m.title, archivedAt: m.archivedAt, ws: m.ws,
            runtime: m.runtime ?? "", model: m.model, effort: m.effort, running: Boolean(m.running), createdBy: m.createdBy,
          });
        }
      }
      threads.push({ thread, sessions: members.map((m): Membership => ({ thread: thread.id, session: m.session, connect: m.connect, joinedAt: m.joinedAt })), lastMessage: last(thread.id), firstText });
    }
  }
  return { threads, sessions: [...sessions.values()], total };
}
