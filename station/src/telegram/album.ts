// Telegram sends each photo, video or file of an album as an update of its own, all with one `media_group_id`, and marks
// no end of the album. The station gives the agent one message for it. Telegram's own queue of updates not yet asked
// past is the buffer: a batch that ends in an album that is not full is not taken, and no offset is kept past its first
// item, so Telegram keeps the whole album; after a short quiet time the station asks again from that offset and gets the
// album with the items that came meanwhile. Nothing is held in memory but `AlbumWait`, so a stop, a crash, a handover or
// a 409 in between loses nothing. These pure functions are the Pion station's too (fixtures/telegram-vectors.json `albums`).
import type { Parsed } from "./surface.ts";

type Json = any;

/// Telegram's most items in an album.
export const MAX_ALBUM_ITEMS = 10;
/// One wait for more items to come.
export const ALBUM_IDLE_MS = 500;
/// The most one album is held, from the first time it is held.
export const ALBUM_MOST_MS = 1500;

/// The group an update's message is of (its `media_group_id`), "" where it is of none. An edit is of none.
export function albumGroup(update: Json): string {
  if (!Number.isSafeInteger(update?.update_id)) return "";
  const msg = update?.message;
  if (typeof msg !== "object" || msg === null) return "";
  const group = msg.media_group_id;
  return typeof group === "string" ? group : "";
}

/// What items of one album have in common: the chat, the topic, the sender and the group. null where the update is not
/// an item of any (what is not a message for the hub, a stranger's, a pairing code, a bot's, an edit, a button).
export function albumKey(group: string, parsed: Parsed): string | null {
  if (group === "" || parsed.type !== "event" || parsed.event.type !== "message") return null;
  const m = parsed.event.message;
  return `${m.channel}\n${m.threadTs}\n${m.user}\n${group}`;
}

/// A run of a batch, `[from, to)`: one update (`album` false) or the items of one album. `closed`: not the end of the
/// batch, or full, so no more items can be waited for.
export type AlbumRun = { from: number; to: number; album: boolean; closed: boolean };

/// The run that starts at `from` in a batch of `len` updates, `keyAt(i)` being the key of update `i` (asked only for what
/// the run needs, so a caller may work it out as it goes).
export function nextAlbumRun(len: number, from: number, keyAt: (i: number) => string | null): AlbumRun {
  const key = keyAt(from);
  if (key === null) return { from, to: from + 1, album: false, closed: true };
  let to = from + 1;
  while (to < len && to - from < MAX_ALBUM_ITEMS && keyAt(to) === key) to += 1;
  return { from, to, album: true, closed: to < len || to - from === MAX_ALBUM_ITEMS };
}

export function albumRuns(keys: readonly (string | null)[]): AlbumRun[] {
  const runs: AlbumRun[] = [];
  for (let at = 0; at < keys.length; ) {
    const run = nextAlbumRun(keys.length, at, (i) => keys[i]!);
    runs.push(run);
    at = run.to;
  }
  return runs;
}

/// `Forwarded from {name}` with the name put in.
export function forwardPrefix(template: string, name: string): string {
  const cut = template.indexOf("{name}");
  return cut < 0 ? template : `${template.slice(0, cut)}${name}${template.slice(cut + 6)}`;
}

/// An album's items as parsed, each with the origin its message was forwarded from ("" for none).
export type AlbumMember = { parsed: Parsed; origin: string };

/// The one message of an album's items, in the order they came: the first item's id and sender, all files (each once),
/// the words of the items (a forward's origin said once as long as it stays the same), for the bot where any item is,
/// and what the first item that answers one answers. One item merges to what its own parse says.
export function mergeAlbum(members: readonly AlbumMember[], forwardedFrom: string): Parsed {
  const items = members.flatMap((m) => (m.parsed.type === "event" && m.parsed.event.type === "message" ? [{ parsed: m.parsed, message: m.parsed.event.message, origin: m.origin }] : []));
  const first = items[0];
  if (first === undefined) return { type: "ignore" };
  const lines: string[] = [];
  const files: NonNullable<typeof first.message.files> = [];
  let last = "";
  let addressed = false;
  let quoted: string | undefined;
  for (const it of items) {
    const prefix = forwardPrefix(forwardedFrom, it.origin);
    const said = it.message.text;
    // (what parse said is the prefix and the words: the words are what is left of it; one that is not so is kept whole)
    const words = it.origin === "" ? said : said === prefix ? "" : said.startsWith(`${prefix}\n`) ? said.slice(prefix.length + 1) : said;
    if (it.origin !== "" && it.origin !== last) lines.push(prefix);
    last = it.origin;
    if (words !== "") lines.push(words);
    for (const f of it.message.files ?? []) if (!files.some((g) => g.id === f.id)) files.push(f);
    if (it.message.addressed) addressed = true;
    if (quoted === undefined) quoted = it.message.quoted;
  }
  const { channel, threadTs, ts, user } = first.message;
  const title = items.map((it) => (it.parsed as Extract<Parsed, { type: "event" }>).title).find((t) => t !== null && t !== "") ?? null;
  return {
    type: "event",
    event: { type: "message", message: { channel, threadTs, ts, user, text: lines.join("\n"), addressed, ...(files.length > 0 ? { files } : {}), ...(quoted !== undefined ? { quoted } : {}) } },
    user: (first.parsed as Extract<Parsed, { type: "event" }>).user,
    title,
  };
}

/// An album at the end of a batch.
export type AlbumOpen = { key: string; first: number; count: number };
/// What is known of an album held: how it was, and since when it has been held.
export type AlbumWait = AlbumOpen & { since: number };

/// How long to wait more for an album at the end of a batch (0: take it now) and what to know of it the next time.
/// `wait` is what was known of the last one held, `now` is in ms. An album that has not grown over a wait, or has been
/// held for `ALBUM_MOST_MS`, is taken.
export function albumStep(wait: AlbumWait | null, open: AlbumOpen, now: number): { ms: number; wait: AlbumWait } {
  const same = wait !== null && wait.key === open.key && wait.first === open.first;
  const since = same ? wait.since : now;
  const next: AlbumWait = { key: open.key, first: open.first, count: open.count, since };
  if (same && open.count <= wait.count) return { ms: 0, wait: next };
  const left = since + ALBUM_MOST_MS - now;
  if (left <= 0) return { ms: 0, wait: next };
  return { ms: Math.min(ALBUM_IDLE_MS, left), wait: next };
}
