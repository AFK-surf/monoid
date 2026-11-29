// Collaborative bookmarks and human-only side discussions stored in SQLite (`thread_bookmarks`,
// `thread_bookmark_comments`, `thread_bookmark_reads`). Completely isolated from `entries` and `deliveries`:
// bookmark mutations never wake agents or enter agent context.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const BOOKMARKS_LIMIT = 200;
export const COMMENTS_LIMIT = 100;
export const MENTIONS_LIMIT = 100;
export const MAX_MENTIONS_PER_ITEM = 20;
export const MAX_QUOTE_CHARS = 400;
export const MAX_TITLE_CHARS = 120;
export const MAX_COMMENT_CHARS = 2000;

export type BookmarkCommentRecord = {
  id: string;
  author: string;
  authorName: string;
  text: string;
  mentions: string[];
  createdAt: number;
};

export type BookmarkRecord = {
  id: string;
  thread: number;
  anchorSeq: number;
  anchorTs: string;
  quote: string;
  title: string;
  createdBy: string;
  createdByName: string;
  createdAt: number;
  updatedAt: number;
  mentions: string[];
  resolved: boolean;
  resolvedBy: string;
  unread: boolean;
  comments: BookmarkCommentRecord[];
};

export type MentionBookmarkRecord = {
  id: string;
  thread: number;
  session: string;
  chatTitle: string;
  anchorSeq: number;
  anchorTs: string;
  quote: string;
  title: string;
  createdBy: string;
  createdByName: string;
  updatedAt: number;
  mentions: string[];
  commentCount: number;
  latestComment: string;
  latestAuthor: string;
  latestAuthorName: string;
  unread: boolean;
  resolved: boolean;
};

function clipChars(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  return [...trimmed].slice(0, max).join("");
}

export function normalizeMentions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim().toLowerCase();
    if (clean === "" || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_MENTIONS_PER_ITEM) break;
  }
  return out;
}

function parseMentions(raw: unknown): string[] {
  if (typeof raw !== "string" || raw === "") return [];
  try {
    return normalizeMentions(JSON.parse(raw));
  } catch {
    return [];
  }
}

function mergeMentions(a: string[], b: string[]): string[] {
  return normalizeMentions([...a, ...b]);
}

function viewerKey(email: string): string {
  return email.trim().toLowerCase();
}

function withTx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
}

function commentsForBookmark(db: DatabaseSync, bookmarkId: string): BookmarkCommentRecord[] {
  const rows = db.prepare(
    `SELECT id, author, author_name, text, mentions, created_at
     FROM thread_bookmark_comments
     WHERE bookmark_id = ?1
     ORDER BY created_at ASC, rowid ASC
     LIMIT ?2`,
  ).all(bookmarkId, COMMENTS_LIMIT) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    author: String(r.author),
    authorName: String(r.author_name ?? ""),
    text: String(r.text),
    mentions: parseMentions(r.mentions),
    createdAt: Number(r.created_at),
  }));
}

function readAtOf(db: DatabaseSync, bookmarkId: string, viewer: string): number | null {
  const row = db.prepare("SELECT read_at FROM thread_bookmark_reads WHERE bookmark_id = ?1 AND viewer = ?2").get(bookmarkId, viewer) as { read_at?: unknown } | undefined;
  return row && typeof row.read_at === "number" ? row.read_at : null;
}

function isUnreadFor(mentions: string[], updatedAt: number, resolved: boolean, readAt: number | null, viewer: string): boolean {
  if (resolved || viewer === "") return false;
  if (!mentions.includes(viewer)) return false;
  return readAt === null || readAt < updatedAt;
}

export function listThreadBookmarks(db: DatabaseSync, threadId: number, viewerEmail: string): { bookmarks: BookmarkRecord[]; unreadCount: number } {
  const viewer = viewerKey(viewerEmail);
  const rows = db.prepare(
    `SELECT id, thread, anchor_seq, anchor_ts, quote, title, created_by, created_by_name, created_at, mentions, resolved_at, resolved_by, updated_at
     FROM thread_bookmarks
     WHERE thread = ?1
     ORDER BY updated_at DESC, rowid DESC
     LIMIT ?2`,
  ).all(threadId, BOOKMARKS_LIMIT) as Record<string, unknown>[];
  let unreadCount = 0;
  const bookmarks: BookmarkRecord[] = rows.map((r) => {
    const id = String(r.id);
    const mentions = parseMentions(r.mentions);
    const updatedAt = Number(r.updated_at);
    const resolved = r.resolved_at !== null && r.resolved_at !== undefined;
    const readAt = viewer === "" ? null : readAtOf(db, id, viewer);
    const unread = isUnreadFor(mentions, updatedAt, resolved, readAt, viewer);
    if (unread) unreadCount += 1;
    return {
      id,
      thread: Number(r.thread),
      anchorSeq: Number(r.anchor_seq),
      anchorTs: String(r.anchor_ts ?? ""),
      quote: String(r.quote ?? ""),
      title: String(r.title ?? ""),
      createdBy: String(r.created_by),
      createdByName: String(r.created_by_name ?? ""),
      createdAt: Number(r.created_at),
      updatedAt,
      mentions,
      resolved,
      resolvedBy: r.resolved_by ? String(r.resolved_by) : "",
      unread,
      comments: commentsForBookmark(db, id),
    };
  });
  return { bookmarks, unreadCount };
}

export function listWorkspaceMentions(
  db: DatabaseSync,
  viewerEmail: string,
  threadVisible: (threadId: number) => { visible: boolean; session: string; title: string },
): { mentions: MentionBookmarkRecord[]; unreadCount: number } {
  const viewer = viewerKey(viewerEmail);
  if (viewer === "") return { mentions: [], unreadCount: 0 };
  const rows = db.prepare(
    `SELECT id, thread, anchor_seq, anchor_ts, quote, title, created_by, created_by_name, created_at, mentions, resolved_at, updated_at
     FROM thread_bookmarks
     ORDER BY updated_at DESC, rowid DESC
     LIMIT ?1`,
  ).all(MENTIONS_LIMIT * 3) as Record<string, unknown>[];
  const out: MentionBookmarkRecord[] = [];
  let unreadCount = 0;
  for (const r of rows) {
    if (out.length >= MENTIONS_LIMIT) break;
    const mentions = parseMentions(r.mentions);
    if (!mentions.includes(viewer)) continue;
    const threadId = Number(r.thread);
    const info = threadVisible(threadId);
    if (!info.visible) continue;
    const id = String(r.id);
    const updatedAt = Number(r.updated_at);
    const resolved = r.resolved_at !== null && r.resolved_at !== undefined;
    const readAt = readAtOf(db, id, viewer);
    const unread = isUnreadFor(mentions, updatedAt, resolved, readAt, viewer);
    if (unread) unreadCount += 1;
    const countRow = db.prepare("SELECT COUNT(*) AS c FROM thread_bookmark_comments WHERE bookmark_id = ?1").get(id) as { c?: unknown } | undefined;
    const latest = db.prepare(
      `SELECT author, author_name, text FROM thread_bookmark_comments
       WHERE bookmark_id = ?1
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    ).get(id) as Record<string, unknown> | undefined;
    out.push({
      id,
      thread: threadId,
      session: info.session,
      chatTitle: info.title,
      anchorSeq: Number(r.anchor_seq),
      anchorTs: String(r.anchor_ts ?? ""),
      quote: String(r.quote ?? ""),
      title: String(r.title ?? ""),
      createdBy: String(r.created_by),
      createdByName: String(r.created_by_name ?? ""),
      updatedAt,
      mentions,
      commentCount: Number(countRow?.c ?? 0),
      latestComment: latest ? String(latest.text ?? "") : "",
      latestAuthor: latest ? String(latest.author ?? "") : String(r.created_by),
      latestAuthorName: latest ? String(latest.author_name ?? "") : String(r.created_by_name ?? ""),
      unread,
      resolved,
    });
  }
  return { mentions: out, unreadCount };
}

export type CreateBookmarkInput = {
  anchorSeq: number;
  anchorTs?: string;
  quote?: string;
  title?: string;
  comment?: string;
  mentions?: string[];
};

export function createBookmark(
  db: DatabaseSync,
  threadId: number,
  input: CreateBookmarkInput,
  author: { email: string; name: string },
  now: number,
): BookmarkRecord {
  const id = `bm_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const quote = clipChars(input.quote ?? "", MAX_QUOTE_CHARS);
  const title = clipChars(input.title ?? "", MAX_TITLE_CHARS) || clipChars(quote, 40);
  const anchorTs = clipChars(input.anchorTs ?? "", 120);
  const commentText = clipChars(input.comment ?? "", MAX_COMMENT_CHARS);
  const mentions = normalizeMentions(input.mentions ?? []);
  const creator = viewerKey(author.email);
  const creatorName = clipChars(author.name || author.email, 80);

  return withTx(db, () => {
    db.prepare(
      `INSERT INTO thread_bookmarks
        (id, thread, anchor_seq, anchor_ts, quote, title, created_by, created_by_name, created_at, mentions, resolved_at, resolved_by, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, NULL, ?9)`,
    ).run(id, threadId, input.anchorSeq, anchorTs, quote, title, creator, creatorName, now, JSON.stringify(mentions));

    const comments: BookmarkCommentRecord[] = [];
    if (commentText !== "") {
      const cid = `bmc_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      db.prepare(
        `INSERT INTO thread_bookmark_comments (id, bookmark_id, thread, author, author_name, text, mentions, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      ).run(cid, id, threadId, creator, creatorName, commentText, JSON.stringify(mentions), now);
      comments.push({ id: cid, author: creator, authorName: creatorName, text: commentText, mentions, createdAt: now });
    }

    if (creator !== "") {
      db.prepare(
        `INSERT INTO thread_bookmark_reads (bookmark_id, viewer, read_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (bookmark_id, viewer) DO UPDATE SET read_at = excluded.read_at`,
      ).run(id, creator, now);
    }

    return {
      id,
      thread: threadId,
      anchorSeq: input.anchorSeq,
      anchorTs,
      quote,
      title,
      createdBy: creator,
      createdByName: creatorName,
      createdAt: now,
      updatedAt: now,
      mentions,
      resolved: false,
      resolvedBy: "",
      unread: false,
      comments,
    };
  });
}

export function addBookmarkComment(
  db: DatabaseSync,
  threadId: number,
  bookmarkId: string,
  text: string,
  mentionsInput: string[],
  author: { email: string; name: string },
  now: number,
): BookmarkRecord | null {
  const cleanText = clipChars(text, MAX_COMMENT_CHARS);
  const newMentions = normalizeMentions(mentionsInput);
  const who = viewerKey(author.email);
  const whoName = clipChars(author.name || author.email, 80);

  return withTx(db, () => {
    const existing = db.prepare("SELECT * FROM thread_bookmarks WHERE id = ?1 AND thread = ?2").get(bookmarkId, threadId) as Record<string, unknown> | undefined;
    if (!existing) return null;
    const mergedMentions = mergeMentions(parseMentions(existing.mentions), newMentions);
    const cid = `bmc_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    db.prepare(
      `INSERT INTO thread_bookmark_comments (id, bookmark_id, thread, author, author_name, text, mentions, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    ).run(cid, bookmarkId, threadId, who, whoName, cleanText, JSON.stringify(newMentions), now);
    db.prepare(
      "UPDATE thread_bookmarks SET mentions = ?1, updated_at = ?2 WHERE id = ?3 AND thread = ?4",
    ).run(JSON.stringify(mergedMentions), now, bookmarkId, threadId);
    if (who !== "") {
      db.prepare(
        `INSERT INTO thread_bookmark_reads (bookmark_id, viewer, read_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (bookmark_id, viewer) DO UPDATE SET read_at = excluded.read_at`,
      ).run(bookmarkId, who, now);
    }
    const resolved = existing.resolved_at !== null && existing.resolved_at !== undefined;
    return {
      id: bookmarkId,
      thread: threadId,
      anchorSeq: Number(existing.anchor_seq),
      anchorTs: String(existing.anchor_ts ?? ""),
      quote: String(existing.quote ?? ""),
      title: String(existing.title ?? ""),
      createdBy: String(existing.created_by),
      createdByName: String(existing.created_by_name ?? ""),
      createdAt: Number(existing.created_at),
      updatedAt: now,
      mentions: mergedMentions,
      resolved,
      resolvedBy: existing.resolved_by ? String(existing.resolved_by) : "",
      unread: false,
      comments: commentsForBookmark(db, bookmarkId),
    };
  });
}

export function setBookmarkResolved(
  db: DatabaseSync,
  threadId: number,
  bookmarkId: string,
  resolved: boolean,
  viewer: { email: string; name: string },
  now: number,
): boolean {
  const who = viewerKey(viewer.email);
  return withTx(db, () => {
    const existing = db.prepare("SELECT id FROM thread_bookmarks WHERE id = ?1 AND thread = ?2").get(bookmarkId, threadId);
    if (!existing) return false;
    db.prepare(
      "UPDATE thread_bookmarks SET resolved_at = ?1, resolved_by = ?2, updated_at = ?3 WHERE id = ?4 AND thread = ?5",
    ).run(resolved ? now : null, resolved ? who : null, now, bookmarkId, threadId);
    if (who !== "") {
      db.prepare(
        `INSERT INTO thread_bookmark_reads (bookmark_id, viewer, read_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (bookmark_id, viewer) DO UPDATE SET read_at = excluded.read_at`,
      ).run(bookmarkId, who, now);
    }
    return true;
  });
}

export function markBookmarkRead(db: DatabaseSync, threadId: number, bookmarkId: string, viewerEmail: string, now: number): boolean {
  const who = viewerKey(viewerEmail);
  if (who === "") return false;
  return withTx(db, () => {
    const existing = db.prepare("SELECT id FROM thread_bookmarks WHERE id = ?1 AND thread = ?2").get(bookmarkId, threadId);
    if (!existing) return false;
    db.prepare(
      `INSERT INTO thread_bookmark_reads (bookmark_id, viewer, read_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (bookmark_id, viewer) DO UPDATE SET read_at = excluded.read_at`,
    ).run(bookmarkId, who, now);
    return true;
  });
}

export function deleteBookmark(db: DatabaseSync, threadId: number, bookmarkId: string): boolean {
  return withTx(db, () => {
    const existing = db.prepare("SELECT id FROM thread_bookmarks WHERE id = ?1 AND thread = ?2").get(bookmarkId, threadId);
    if (!existing) return false;
    db.prepare("DELETE FROM thread_bookmark_comments WHERE bookmark_id = ?1").run(bookmarkId);
    db.prepare("DELETE FROM thread_bookmark_reads WHERE bookmark_id = ?1").run(bookmarkId);
    db.prepare("DELETE FROM thread_bookmarks WHERE id = ?1 AND thread = ?2").run(bookmarkId, threadId);
    return true;
  });
}
