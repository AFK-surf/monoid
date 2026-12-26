// A station's database at a size of a real one, for the scale gate: chats (each a session in a thread of its own),
// what was said in them and the turns their agents took, some of them archived. The rows are the ones a station writes
// for these, put into a store as a station made it (../store/fresh.ts), whose triggers keep the rows beside them. Made
// of times counted from `T0` and of indexes alone: the same rows every run.
//
// A size is how many of each: `chats` (all within the last `DAYS` days of `T0`, so a 31-day window holds them all),
// the share of them archived, the entries of each chat and the turns of each chat's session, spread evenly. A random
// token of `archive_last_meta` makes two makings' files differ by those bytes alone: what reads them is the same.
import { insert, openStore } from "../store/fresh.ts";

/// The moment the fixture's "now" stands at as it is finished.
export const T0 = 1_800_000_000_000;
/// How far back its chats go.
export const DAYS = 30;
const DAY = 86_400_000;
export const SCALE_WS = "01SCALE0000000000000000000";

export type ScaleSize = { chats: number; archived: number; entries: number; turns: number };
/// The sizes the gate measures: a size, and three times it, the real large station's (some 1,500 chats in a month
/// and 12,000 turns: the one `outflowChats` was read on, 2026-12-10), and ten times it for the daily run.
export const SIZES = {
  one: { chats: 500, archived: 0.9, entries: 10, turns: 8 },
  three: { chats: 1500, archived: 0.9, entries: 10, turns: 8 },
  ten: { chats: 5000, archived: 0.9, entries: 10, turns: 8 },
} as const satisfies Record<string, ScaleSize>;

const WORDS = ["好的，我先跑一遍测试再合。", "Looks good to me, merging after CI.", "需要你确认一下这个改动的范围。", "Rebased onto main; two conflicts fixed.", "测试全绿，等待评审。"];

/// The model an agent spoke by, as its message keeps it: this one named none.
const IDENTITY = '{"model":null,"effort":null,"runtime":"claude"}';

/// Makes the store at `path` at `size` and leaves it closed, its log written into it.
export function makeScaleStore(path: string, size: ScaleSize): void {
  const start = T0 - DAYS * DAY;
  const db = openStore(path, start);
  // (a test's database made once: no write waits for the disk, whatever the machine's other work makes it take)
  db.exec("PRAGMA synchronous = OFF; BEGIN IMMEDIATE");
  const said = db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at, agent_identity) VALUES (?, ?, 'message', ?, ?, ?, ?, ?, ?)");
  const began = db.prepare("INSERT INTO turns (id, session_key, kind, started_at, profile, person, thread) VALUES (?, ?, 'message', ?, 'cc', 'pat@example.com', ?)");
  const ended = db.prepare("UPDATE turns SET ended_at = ?, outcome = 'ok', declared = ? WHERE id = ?");
  const step = Math.floor((DAYS * DAY) / Math.max(1, size.chats));
  const archivedEvery = size.archived > 0 ? 1 / size.archived : Infinity;
  for (let i = 0; i < size.chats; i++) {
    let at = start + i * step;
    const key = `k-${i}`;
    insert(db, "sessions", { key, connect: "cl", scope: "thread", title: `Chat ${i}`, created_by: "pat@example.com", runtime: "claude", profile: "cc", workspace: `/w/${i}`, token: key, created_at: at, last_active_at: at, told_notes: 0, tui: 0, ws: SCALE_WS });
    insert(db, "threads", { surface: "chat", channel: `CHAT${i}`, thread_ts: `${1_700_000_000 + i}.000100`, title: `Chat ${i}`, created_by: "pat@example.com", created_at: at, home: SCALE_WS });
    const thread = (db.prepare("SELECT id FROM threads WHERE channel = ?").get(`CHAT${i}`) as { id: number }).id;
    insert(db, "thread_sessions", { thread, session: key, connect: "cl", joined_at: at });
    // (the chat's turns and what was said in it, one after another within its step of the month)
    const per = Math.max(1, Math.floor(step / (size.entries + size.turns + 2)));
    for (let e = 0; e < size.entries; e++) {
      at += per;
      const person = e % 2 === 0;
      said.run(thread, e + 1, `${1_700_000_000 + i}.${String(200 + e).padStart(6, "0")}`, person ? "person" : "agent", person ? "pat@example.com" : key, WORDS[(i + e) % WORDS.length]!, at, person ? null : IDENTITY);
    }
    for (let t = 0; t < size.turns; t++) {
      at += per;
      began.run(`t-${i}-${t}`, key, at, thread);
      at += 1;
      ended.run(at, t === size.turns - 1 && i % 7 === 0 ? "need_human" : "final", `t-${i}-${t}`);
    }
    // (archived evenly through the month: the share asked of them)
    if (archivedEvery !== Infinity && Math.floor((i + 1) / archivedEvery) > Math.floor(i / archivedEvery)) {
      db.prepare("UPDATE sessions SET archived_at = ?, archived_by = 'pat@example.com' WHERE key = ?").run(at, key);
      db.prepare("UPDATE threads SET hidden_at = ?, hidden_by = 'pat@example.com' WHERE id = ?").run(at, thread);
    }
  }
  db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
}
