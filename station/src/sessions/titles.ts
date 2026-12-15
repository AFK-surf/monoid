// A chat named by its agent (chat_post's title): the first name at once, a new one when the talk
// has moved on (people said enough since, or a watch started, and it was not changed too often), never over a name
// people gave it.
import type { ThreadRow } from "../store/store.ts";
import type { Hub } from "./hub.ts";

/// How long a title may run.
const LONGEST = 30;
/// Messages people write after a title before it may change.
const SAID_BEFORE_CHANGE = 5;
/// Changes after the first title.
const CHANGES = 2;

/// A title as a chat shows it: one line, spaces collapsed, no closing full stop, at most LONGEST characters.
export function cleanTitle(title: string): string {
  const line = title.split(/\s+/u).filter((w) => w !== "").join(" ");
  const trimmed = line.replace(/[.。]+$/u, "").trimEnd();
  return Array.from(trimmed).slice(0, LONGEST).join("").trimEnd();
}

/// Names `thread` `title` as its agent asked; what came of it, for the agent.
export function nameChat(hub: Hub, thread: ThreadRow, given: string): string {
  const title = cleanTitle(given);
  if (title === "") return "";
  const may = mayName(hub, thread.id, title);
  if (typeof may === "string") return ` Title not changed: ${may}.`;
  if (!may) return "";
  applyTitle(hub, thread.id, title);
  return ` Titled the chat "${title}".`;
}

/// The chat session `key` last heard from, as its address, when it still has no name and nobody is at work in it:
/// neither people nor an agent named it, a person has said something there, and none of its other
/// agents is running, waiting or about to be handed a message.
export function untitledChat(hub: Hub, key: string): string | null {
  const thread = hub.store.latestThread(key)?.thread;
  if (!thread || thread.hiddenAt !== null) return null;
  if ((thread.title !== null && thread.title.trim() !== "") || thread.autoTitle !== null) return null;
  if (hub.store.firstText(thread.id) === null) return null;
  const atWork = hub.store.threadSessions(thread.id).some(({ session }) => {
    if (session === key) return false;
    const last = hub.store.lastTurn(session);
    return hub.processState(session) === "running" || hub.store.hasPending(session) || (last !== null && (last.endedAt === null || last.declared === "waiting"));
  });
  return atWork ? null : `${thread.channel}/${thread.threadTs}`;
}

/// Whether `title` may name the chat now (false: it already does), or why not.
function mayName(hub: Hub, thread: number, title: string): boolean | string {
  const row = hub.store.getThread(thread);
  if (!row) return "the chat is gone";
  if (row.title !== null && row.title.trim() !== "") return "people named this chat";
  const given = hub.store.autoTitle(thread);
  if (given.title === null) return true;
  if (given.title === title) return false;
  if (given.changes >= CHANGES) return "it has been changed as often as it may be";
  // A watch started since: the name may say so at once (job_start's watch), not only once the talk moved on.
  if (hub.store.peopleSaidAfter(thread, given.n, SAID_BEFORE_CHANGE) < SAID_BEFORE_CHANGE && !watchingIn(hub, thread)) {
    return "people have said too little since it was given; change it only when it no longer says what the chat is about";
  }
  return true;
}

/// Whether one of the chat's agents keeps watch (a watch job of its runs).
const watchingIn = (hub: Hub, thread: number) => hub.store.hasActiveWatch(thread);

function applyTitle(hub: Hub, thread: number, title: string) {
  const changed = hub.store.autoTitle(thread).title !== null;
  hub.store.setAutoTitle(thread, title, changed);
}

/// Names the chat of session `child` as its leader asked (chat_configure `title`): only the session that leads it
/// (`parent` of `parentStation`, "" for this station) may, as often as it likes, but never over a name people gave it.
/// What came of it, for the leader's agent; throws where it may not.
export function nameLedChat(hub: Hub, child: string, parentStation: string, parent: string, given: string): string {
  const title = ledTitle(given);
  const opener = hub.store.openerOf(child);
  if (opener === null || opener.led !== true || opener.parentStation !== parentStation || opener.parent !== parent) {
    throw new Error("only the chat that leads it (for: \"me\") can rename it; rename your own chat with chat_post's title");
  }
  const thread = (hub.store.sessionHomeThread(child) ?? hub.store.latestThread(child))?.thread;
  if (!thread) throw new Error(`session ${child} has no conversation yet`);
  if (thread.title !== null && thread.title.trim() !== "") throw new Error("people named this chat; only they can rename it");
  // (not counted against what its own agent may change after: `CHANGES`)
  if (hub.store.autoTitle(thread.id).title !== title) hub.store.setAutoTitle(thread.id, title, false);
  // (a row with no title reads the chat's as it is: chat_configure `for: "me"`'s)
  if (opener.title !== null) hub.store.setOpenedTitle("", child, title);
  return `Titled the chat "${title}".`;
}

/// A title a leader gives its chat (chat_create's at most): one line, spaces collapsed.
export function ledTitle(given: string): string {
  const title = given.split(/\s+/u).filter((w) => w !== "").join(" ");
  if (title === "") throw new Error("title must not be empty");
  if (Array.from(title).length > LED_LONGEST) throw new Error(`title is too long (at most ${LED_LONGEST} characters)`);
  return title;
}

/// How long a title chat_create or a leader gives may run (opened.ts `create`).
const LED_LONGEST = 120;
