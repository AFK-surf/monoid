// Bounded local-cache fallback snapshot for `copies.handoff`: reads at most the last 60 cached entries (plus any
// pending outbox messages, title, and agent metadata) of `(originStation, thread)` from SQLite so the target station
// can still continue the chat when no station backup holds it or the local cache is newer.
import type { Inner } from "../core.ts";
import { isObject } from "../util.ts";
import { ofAddress } from "../workspace.ts";

export const HANDOFF_FALLBACK_ENTRIES = 60;
export const HANDOFF_FALLBACK_TEXT = 4_000;
export const HANDOFF_FALLBACK_BYTES = 128 * 1024;
export const HANDOFF_FALLBACK_SESSIONS = 20;
export const HANDOFF_FALLBACK_FILES = 10;

export type HandoffFallbackEntry = {
  n: number;
  kind: "message" | "edit";
  target: number | null;
  author_kind: "person" | "agent";
  author: string;
  text: string;
  cut: boolean;
  at: number;
  files: string[];
};

export type HandoffFallbackSession = {
  key: string;
  runtime: string | null;
  model: string | null;
  title: string | null;
  cwd: string | null;
  workspace: string | null;
  left_at: number | null;
};

export type HandoffFallback = {
  title: string | null;
  made: number;
  earlier: number;
  entries: HandoffFallbackEntry[];
  sessions: HandoffFallbackSession[];
};

function utf8Bytes(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

function cutText(s: string, most: number): [string, boolean] {
  return s.length > most ? [s.slice(0, most), true] : [s, false];
}

function attachmentNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= HANDOFF_FALLBACK_FILES) break;
    let name: string | null = null;
    if (typeof item === "string") name = item;
    else if (isObject(item) && typeof item.name === "string") name = item.name;
    else if (isObject(item) && typeof item.filename === "string") name = item.filename;
    if (name !== null && name.length > 0) out.push(name.slice(0, 300));
  }
  return out;
}

function nonEmptyStr(v: unknown, most: number): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  if (trimmed === "") return null;
  return trimmed.length > most ? trimmed.slice(0, most) : trimmed;
}

/// Build a bounded cached-chat fallback for `POST /copies/handoff`, or null if nothing of that chat is cached locally.
export function buildHandoffFallback(inner: Inner, targetStation: string, origin: string, thread: number): HandoffFallback | null {
  if (!Number.isInteger(thread) || thread <= 0 || origin === "") return null;
  const ws = ofAddress(targetStation);
  const originAddr = origin.includes("/") ? origin : ws !== "" ? `${ws}/${origin}` : origin;
  const threadRow = inner.data.thread(originAddr, thread);
  const chatRow = inner.data.chatOfThread(originAddr, thread);

  let title: string | null = null;
  if (isObject(threadRow)) {
    title = nonEmptyStr(threadRow.title, 1_000) ?? nonEmptyStr(threadRow.autoTitle, 1_000) ?? nonEmptyStr(threadRow.auto_title, 1_000);
  }
  if (title === null && isObject(chatRow)) {
    title = nonEmptyStr(chatRow.title, 1_000) ?? nonEmptyStr(chatRow.autoTitle, 1_000);
  }

  const rawEntries: HandoffFallbackEntry[] = [];
  let earlier = 0;
  let maxN = 0;

  const ends = inner.data.logEnds("entry", originAddr, String(thread));
  if (ends !== null && ends.max > 0) {
    const descNums = inner.data.numbersBelow(originAddr, thread, ends.max, HANDOFF_FALLBACK_ENTRIES);
    if (descNums.length > 0) {
      const minN = descNums[descNums.length - 1]!;
      if (ends.min < minN) earlier = 1;
      const range = inner.data.logRange("entry", originAddr, String(thread), minN, ends.max);
      for (let i = descNums.length - 1; i >= 0; i--) {
        const n = descNums[i]!;
        const entry = range.get(n);
        if (!isObject(entry)) continue;
        const kind = entry.kind === "edit" ? "edit" : "message";
        const target = typeof entry.target === "number" && Number.isInteger(entry.target) ? entry.target : null;
        const authorKind = entry.authorKind === "agent" || entry.author_kind === "agent" ? "agent" : "person";
        const authorRaw = typeof entry.authorName === "string" && entry.authorName !== ""
          ? entry.authorName
          : typeof entry.author === "string" ? entry.author : "";
        const [author] = cutText(authorRaw, 400);
        const [text, cutByLen] = cutText(typeof entry.text === "string" ? entry.text : "", HANDOFF_FALLBACK_TEXT);
        const at = typeof entry.at === "number" && Number.isFinite(entry.at) && entry.at > 0 ? Math.trunc(entry.at) : 0;
        const files = attachmentNames(entry.attachments ?? entry.files);
        if (n > maxN) maxN = n;
        rawEntries.push({ n, kind, target, author_kind: authorKind, author, text, cut: cutByLen, at, files });
      }
    }
  }

  // Include unsent local outbox messages (typed while the origin station was offline/stalled).
  const outbox = inner.views?.local.outbox(originAddr, thread) ?? [];
  let nextN = maxN;
  for (const m of outbox) {
    if (!isObject(m) || m.state === "sent") continue;
    const rawText = typeof m.text === "string" ? m.text : "";
    const files = attachmentNames(m.attachments);
    if (rawText.trim() === "" && files.length === 0) continue;
    const [text, cutByLen] = cutText(rawText, HANDOFF_FALLBACK_TEXT);
    const at = typeof m.createdAt === "number" && Number.isFinite(m.createdAt) && m.createdAt > 0 ? Math.trunc(m.createdAt) : 0;
    nextN += 1;
    rawEntries.push({ n: nextN, kind: "message", target: null, author_kind: "person", author: "", text, cut: cutByLen, at, files });
  }

  const droppedByCount = Math.max(0, rawEntries.length - HANDOFF_FALLBACK_ENTRIES);
  const tail = droppedByCount > 0 ? rawEntries.slice(-HANDOFF_FALLBACK_ENTRIES) : rawEntries;
  const keptRev: HandoffFallbackEntry[] = [];
  let usedBytes = 0;
  let droppedByBytes = 0;
  for (let i = tail.length - 1; i >= 0; i--) {
    const e = tail[i]!;
    const size = utf8Bytes(e.text) + utf8Bytes(e.author) + 64;
    if (keptRev.length > 0 && usedBytes + size > HANDOFF_FALLBACK_BYTES) {
      droppedByBytes += i + 1;
      break;
    }
    usedBytes += size;
    keptRev.push(e);
  }
  const entries = keptRev.reverse();

  const sessions: HandoffFallbackSession[] = [];
  if (isObject(chatRow) && Array.isArray(chatRow.agents)) {
    for (const a of chatRow.agents) {
      if (sessions.length >= HANDOFF_FALLBACK_SESSIONS) break;
      if (!isObject(a)) continue;
      const key = nonEmptyStr(a.key ?? a.session, 200) ?? "";
      const runtime = nonEmptyStr(a.runtime, 40);
      const model = nonEmptyStr(a.model, 200);
      if (key === "" && runtime === null && model === null) continue;
      sessions.push({
        key,
        runtime,
        model,
        title: nonEmptyStr(a.title, 1_000),
        cwd: nonEmptyStr(a.cwd, 2_000),
        workspace: nonEmptyStr(a.workspace, 2_000),
        left_at: null,
      });
    }
  }

  if (entries.length === 0 && title === null) return null;
  let made = 0;
  for (const e of entries) if (e.at > made) made = e.at;
  earlier += droppedByCount + droppedByBytes;
  return { title, made, earlier, entries, sessions };
}
