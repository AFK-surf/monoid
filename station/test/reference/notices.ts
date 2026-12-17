// The TypeScript reads the station answered before its reader moved to the reader, kept for the tests
// to compare the program with; what the station itself still runs of it is station/src/read/notices.ts's.
//
// What the people of a chat hear about while no client of theirs runs: an
// agent's turn ending in one of the station's own chats (done with something said, or blocked), something going wrong
// there (the station says so, ⚠️ first), and a person saying something there. Worked out here, off the main thread,
// from a store change the station saw; the station posts them to still.fail cloud (src/cloud/notify.ts).
import { type Lang, tr as translate } from "../../src/ops/i18n.ts";
import { type EntryRow, type MessageRow, STILLFAIL_SURFACE, type Store, type TurnSummary } from "./store.ts";
import * as store from "./store.ts";
import { apiOf, authorNames, people, titleOf, useNames } from "./views.ts";
import { wall } from "../../src/ops/fibers.ts";
import { STATION_AUTHOR } from "../../src/store/rows.ts";
import { ASKER_BEFORE } from "../../src/store/card-kinds.ts";
import { type Notice } from "../../src/read/notices.ts";

export * from "../../src/read/notices.ts";
export { type Notice };

/// How long a notice's text is kept, in characters (still.fail cloud cuts it shorter).
const TEXT = 400;

/// Upper bound on distinct member-mention emails collected from a single person message for push notices.
export const MAX_MENTION_NOTICES = 20;

function isValidMemberEmail(raw: string): boolean {
  const m = raw.length;
  if (m < 5 || m > 200) return false;
  let at = -1;
  for (let i = 0; i < m; i++) {
    const c = raw.charCodeAt(i);
    if (c <= 32 || c >= 127 || c === 63 || c === 35 || c === 40 || c === 41 || c === 91 || c === 92 || c === 93 || c === 34 || c === 39 || c === 44 || c === 59 || c === 60 || c === 62) return false;
    if (c === 64) {
      if (at >= 0) return false;
      at = i;
    }
  }
  if (at <= 0 || at + 3 > m) return false;
  let hasDot = false;
  let prevDot = false;
  for (let i = at + 1; i < m; i++) {
    if (raw.charCodeAt(i) === 46) {
      if (i === at + 1 || i === m - 1 || prevDot) return false;
      hasDot = true;
      prevDot = true;
    } else prevDot = false;
  }
  return hasDot;
}

/// Extracts up to `MAX_MENTION_NOTICES` deduplicated lowercased emails from `[@Name](mailto:email)` mentions,
/// skipping fenced code blocks (` ``` ` and `~~~`, incl. unclosed), inline code spans, image syntax, and backslash-escaped `\[` tokens.
export function memberMentionsIn(text: string, exclude: string | null = null): string[] {
  if (!text.includes("[@")) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const exLower = exclude ? exclude.toLowerCase() : null;
  const scanPlain = (chunk: string, base: number) => {
    let s = 0;
    while (s < chunk.length && out.length < MAX_MENTION_NOTICES) {
      if (chunk[s] === "[" && (base + s === 0 || text[base + s - 1] !== "!")) {
        let bs = 0;
        for (let p = base + s - 1; p >= 0 && text[p] === "\\"; p--) bs++;
        if (bs % 2 === 0 && chunk[s + 1] === "@") {
          const tLim = Math.min(s + 1 + 120, chunk.length);
          let t = s + 2;
          let ok = true;
          while (t < tLim && chunk[t] !== "]") {
            const c = chunk[t];
            if (c === "[" || c === "`" || c === "\n" || c === "\r") { ok = false; break; }
            t++;
          }
          if (ok && t > s + 2 && chunk[t] === "]" && chunk[t + 1] === "(") {
            const q = t + 2;
            if (chunk.slice(q, q + 7).toLowerCase() === "mailto:") {
              const es = q + 7;
              const eLim = Math.min(es + 200, chunk.length);
              let ee = es;
              while (ee < eLim && chunk.charCodeAt(ee) > 32 && chunk[ee] !== ")") ee++;
              if (ee < chunk.length && chunk[ee] === ")") {
                const raw = chunk.slice(es, ee);
                if (isValidMemberEmail(raw)) {
                  const email = raw.toLowerCase();
                  if (email !== exLower && !seen.has(email)) {
                    seen.add(email);
                    out.push(email);
                  }
                  s = ee + 1;
                  continue;
                }
              }
            }
          }
        }
      }
      s++;
    }
  };
  let i = 0;
  let plain = 0;
  const n = text.length;
  while (i < n && out.length < MAX_MENTION_NOTICES) {
    if (i === 0 || text[i - 1] === "\n") {
      let p = i;
      while (p < n && p - i < 3 && text[p] === " ") p++;
      if (p < n && (text[p] === "`" || text[p] === "~")) {
        const ch = text[p]!;
        let flen = 0;
        while (p + flen < n && text[p + flen] === ch) flen++;
        if (flen >= 3) {
          let q = p + flen;
          let infoOk = true;
          while (q < n && text[q] !== "\n") {
            if (ch === "`" && text[q] === "`") { infoOk = false; break; }
            q++;
          }
          if (infoOk) {
            let closed = n;
            if (q < n) {
              let e = q + 1;
              while (e < n) {
                if (e === q + 1 || text[e - 1] === "\n") {
                  let c = e;
                  while (c < n && c - e < 3 && text[c] === " ") c++;
                  let clen = 0;
                  while (c + clen < n && text[c + clen] === ch) clen++;
                  if (clen >= flen) {
                    let r = c + clen;
                    while (r < n && (text[r] === " " || text[r] === "\t")) r++;
                    if (r === n || text[r] === "\n") { closed = r; break; }
                  }
                }
                e++;
              }
            }
            if (i > plain) scanPlain(text.slice(plain, i), plain);
            i = closed;
            plain = closed;
            continue;
          }
        }
      }
    }
    if (text[i] === "`" && (i === 0 || text[i - 1] !== "`")) {
      let ticks = 0;
      while (i + ticks < n && text[i + ticks] === "`") ticks++;
      let e = i + ticks + 1;
      let closed = -1;
      while (e + ticks <= n) {
        if (text[e - 1] === "\n") break;
        if (text[e - 1] !== "`" && text.startsWith("`".repeat(ticks), e) && (e + ticks === n || text[e + ticks] !== "`")) {
          closed = e + ticks;
          break;
        }
        e++;
      }
      if (closed >= 0) {
        if (i > plain) scanPlain(text.slice(plain, i), plain);
        i = closed;
        plain = closed;
        continue;
      }
    }
    i++;
  }
  if (plain < n && out.length < MAX_MENTION_NOTICES) scanPlain(text.slice(plain, n), plain);
  return out;
}

/// What a turn's end is worth telling its chat, and in what words: blocked on something new it asks (`fresh`: see
/// store.blockedAsk), or done having said something there (the chat's last message is the agent's, from this turn). A
/// turn blocked on what was already told, or on nothing that waits for anyone, is told as one that ended done. Any other
/// end says nothing; a failed one, the station's ⚠️ does.
export function turnNotice(turn: TurnSummary, last: MessageRow | null, key: string, file: string, fresh: boolean): [string, string] | null {
  const theirs = last !== null && last.authorKind === "agent" && last.author === key && last.createdAt >= (turn.startedAt as number) ? last : null;
  const text = theirs !== null && theirs.text.trim() !== "" ? theirs.text : null;
  if (turn.declared === "block" && fresh) {
    const need = typeof turn.need === "string" && turn.need.trim() !== "" ? turn.need : null;
    return ["block", need ?? text ?? ""];
  }
  if (turn.outcome === "failed") return null;
  if (turn.declared === "final" || turn.declared === "block") return theirs !== null ? ["done", text ?? file] : null;
  return null;
}

/// The station's word in a chat that something went wrong (⚠️ first, as the session posts it): what went wrong.
export function wentWrong(text: string): string | null {
  // Its first paragraph: what it means; what failed said, under it, is for the chat.
  return text.startsWith("⚠️") ? text.slice("⚠️".length).split("\n\n")[0]!.trim() : null;
}

/// The emails of a chat's people: who made it, who said something in it, who started its agents; but `except`.
function emailsOf(s: Store, creator: string | null, said: string[], sessions: string[], except: string | null): string[] {
  const starters = sessions.flatMap((k) => store.getSession(s, k)?.createdBy ?? []);
  const refs = [...(creator === null ? [] : [creator]), ...said, ...starters];
  const not = except?.toLowerCase() ?? null;
  const seen = new Set<string>();
  return people(refs)
    .flatMap((p) => (typeof p.email === "string" ? [p.email.toLowerCase()] : []))
    .filter((e) => e !== not && !seen.has(e) && (seen.add(e), true));
}

/// A notice of a chat: its name and whom to tell, each looked up alone. As lists have the chat, its every message was
/// counted besides (unread, for no one): many pages of a chat of many messages, 3 to 16 s each time on a station short of
/// memory (2026-11-02), every telling after it waiting.
function notice(s: Store, thread: number, seq: number | null, session: string, kind: string, by: string, text: string, except: string | null, only: string | null = null, mentioned: string[] = [], onlyMentioned = false): Notice | null {
  const t = store.getThread(s, thread);
  if (t === null) return null;
  const recipients = onlyMentioned
    ? []
    : only !== null
      ? [only.toLowerCase()]
      : emailsOf(s, t.createdBy, store.threadPeople(s, thread, t.surface), store.threadSessions(s, thread).map((m) => m.session), except);
  const muted = recipients.length > 0 ? store.mutedViewers(s, thread, recipients) : new Set<string>();
  const to: string[] = [];
  const seen = new Set<string>();
  const not = except?.toLowerCase() ?? null;
  for (const raw of mentioned) {
    const email = raw.toLowerCase();
    if (email !== not && !seen.has(email)) {
      seen.add(email);
      to.push(email);
    }
  }
  for (const email of recipients) {
    if (!muted.has(email) && !seen.has(email)) {
      seen.add(email);
      to.push(email);
    }
  }
  if (to.length === 0) return null;
  // Our own chats use their given title or the untitled label, never the first message (core's chatTitle rule).
  const first = t.surface === STILLFAIL_SURFACE ? null : store.firstText(s, thread);
  return { to, kind, session, thread, seq, title: titleOf(t, first, null), by, text: [...text].slice(0, TEXT).join(""), at: wall.now() };
}

/// Whoever started a chat, by their address (null: no one the workspace knows).
function starterOf(createdBy: string | null): string | null {
  if (createdBy === null) return null;
  const email = people([createdBy]).find((p) => typeof p.email === "string")?.email;
  return typeof email === "string" ? email : null;
}

/// Whom what a chat asks now is asked of (its last message, at `n`, the asking one): its card's assignee; for what an
/// agent needs with no card, the person it was answering (card-kinds.ts ASKER_BEFORE); else whoever started it.
function askedOf(s: Store, thread: number, createdBy: string | null, n: number | null): string | null {
  const card = store.pendingCard(s, thread);
  if (card !== null && card !== undefined) {
    const assignee = card[1]?.assignee;
    return typeof assignee === "string" && assignee.includes("@") ? assignee : starterOf(createdBy);
  }
  const asker = n === null ? undefined : store.one(s, ASKER_BEFORE, thread, n) as { author?: unknown } | undefined;
  if (typeof asker?.author === "string" && asker.author.includes("@")) return asker.author;
  return starterOf(createdBy);
}

/// A session changed: its last turn, if it ended since `since` and is not `ended` (the end already told), told to its
/// chats. Gives the end it saw.
export function turnNotices(s: Store, key: string, since: number, ended: number | null, lang: Lang): { ended: number | null; notices: Notice[] } {
  useNames(s);
  const turn = store.lastTurn(s, key);
  const at = turn?.endedAt;
  if (turn === null || typeof at !== "number" || at < since) return { ended, notices: [] };
  if (at === ended) return { ended, notices: [] };
  // A chat another chat's agent leads (chat_create for me) asks that agent, not its people: they are told nothing.
  if (store.one(s, "SELECT 1 FROM opened_chats WHERE child_station = '' AND child = ? AND led = 1", key) !== undefined) return { ended: at, notices: [] };
  const api = apiOf(s);
  const missing: number[] = [];
  const found: { thread: ReturnType<typeof store.sessionThreads>[number]; last: MessageRow | null }[] = [];
  for (const thread of store.sessionThreads(s, key, STILLFAIL_SURFACE)) {
    if (thread.hiddenAt !== null) continue;
    let last: MessageRow | null;
    try { last = store.lastMessage(s, thread.id); }
    catch (error) {
      if (!(error instanceof store.LastMessageUnavailable)) throw error;
      missing.push(...error.threads);
      continue;
    }
    found.push({ thread, last });
  }
  if (missing.length) throw new store.LastMessageUnavailable([...new Set(missing)]);
  const out: Notice[] = [];
  for (const { thread, last } of found) {
    const fresh = turn.declared === "block" && store.blockedAsk(s, thread.id, key, turn)?.fresh === true;
    const told = turnNotice(turn, last, key, translate(lang, "station.notice.file"), fresh);
    if (told === null) continue;
    const by = authorNames(api, thread.id)("agent", key) ?? "";
    const asked = told[0] === "block" ? askedOf(s, thread.id, thread.createdBy, last?.n ?? null) : null;
    const n = notice(s, thread.id, last?.n ?? null, key, told[0], by, told[1], null, asked);
    if (n !== null) out.push(n);
  }
  return { ended: at, notices: out };
}

/// Entries written in a chat: a person's message (the chat's other people hear it), the station saying something
/// went wrong (everyone does). Workspace membership filtering of `to` happens in cloud's `pushTargets`.
export function saidNotices(s: Store, id: number, entries: EntryRow[], since: number, lang: Lang): Notice[] {
  useNames(s);
  const fresh = entries.filter((e) => e.kind === "message" && e.at >= since);
  const personEntries = fresh.filter((e) => e.authorKind === "person");
  const person = personEntries.at(-1);
  const personMentions = personEntries.flatMap((e) => {
    const mentioned = memberMentionsIn(e.text ?? "", e.author);
    return mentioned.length === 0 ? [] : [{ entry: e, mentioned }];
  });
  const wrong = fresh.filter((e) => e.authorKind === STATION_AUTHOR).flatMap((e) => {
    const what = e.text === null ? null : wentWrong(e.text);
    return what === null ? [] : [{ n: e.n, what }];
  }).at(-1);
  const agentMentions = fresh.filter((e) => e.authorKind === "agent").flatMap((e) => {
    const mentioned = e.text === null ? [] : memberMentionsIn(e.text);
    return mentioned.length === 0 ? [] : [{ entry: e, mentioned }];
  });
  if (person === undefined && wrong === undefined && agentMentions.length === 0) return [];
  const thread = store.getThread(s, id);
  if (thread === null || thread.surface !== STILLFAIL_SURFACE || thread.hiddenAt !== null) return [];
  const session = store.threadSessions(s, id)[0]?.session;
  if (session === undefined) return [];
  const out: Notice[] = [];
  if (person !== undefined) {
    const names = authorNames(apiOf(s), id, translate(lang, "station.author.admin"));
    for (const { entry, mentioned } of personMentions) {
      if (entry.n === person.n) continue;
      const by = names("person", entry.author) ?? entry.author;
      const raw = entry.text ?? "";
      const text = raw.trim() !== "" ? raw : translate(lang, "station.notice.file");
      const n = notice(s, id, entry.n, session, "message", by, text, entry.author, null, mentioned, true);
      if (n !== null) out.push(n);
    }
    const by = names("person", person.author) ?? person.author;
    const raw = person.text ?? "";
    const text = raw.trim() !== "" ? raw : translate(lang, "station.notice.file");
    const n = notice(s, id, person.n, session, "message", by, text, person.author, null, memberMentionsIn(raw, person.author));
    if (n !== null) out.push(n);
  }
  const starter = starterOf(thread.createdBy);
  if (wrong !== undefined && starter !== null) {
    const n = notice(s, id, wrong.n, session, "failed", "", wrong.what, null, starter);
    if (n !== null) out.push(n);
  }
  for (const { entry, mentioned } of agentMentions) {
    const by = authorNames(apiOf(s), id, translate(lang, "station.author.admin"))("agent", entry.author) ?? entry.author;
    const n = notice(s, id, entry.n, session, "message", by, entry.text ?? "", null, null, mentioned, true);
    if (n !== null) out.push(n);
  }
  return out;
}
