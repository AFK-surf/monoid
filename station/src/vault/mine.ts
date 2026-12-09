// Which chats may take a grant their owner approved for all the chats they start on this station (`mine`; Pion
// host_vault mine_chat.pion `own_chat`), as it is given and each time it is used: the owner's own chats, and the chats
// their agents open or write to from those, never one another person or another station had a hand in.
import { type StarterHub, isPlatformName, starterOf } from "../sessions/starter.ts";

/// What `ownChat` reads of this station's chats.
export type ChatsHub = StarterHub & {
  store: StarterHub["store"] & {
    getSession(key: string): unknown;
    participants(session: string | null): Map<string, string[]>;
    openerOf(child: string): { parentStation: string; parent: string } | null;
    agentAuthors(session: string, most: number): string[] | null;
    movedHere(key: string): boolean;
    ledChildren(parent: string, most: number): { childStation: string; child: string }[];
  };
};

/// The most other sessions a chat's agent may have heard from (letters, an opener's first message), and the most chats
/// it leads, and still be its owner's own: past it, not (a bounded read).
export const AUTHORS_MOST = 8;
/// How many chats away `ownChat` follows openers and writers; past it, not the owner's own.
const DEPTH = 4;

/// Whether `session` is a chat its `owner` (an email) alone had a hand in here: a session of this station, neither moved
/// here from another nor opened at another station's asking; started by them (an email, not a platform's name); written
/// in by no other person; opened by, written to by and told of by (a chat it leads, whose turns' ends it hears) no
/// session but one that is the owner's own so too (of this station), or one already on the way here (`path`).
export function ownChat(hub: ChatsHub, session: string, owner: string, path: string[] = []): boolean {
  if (path.length >= DEPTH || path.includes(session) || hub.store.getSession(session) === null || hub.store.movedHere(session)) return false;
  const starter = starterOf(hub, session);
  if (starter === null || starter !== owner || isPlatformName(starter) || !starter.includes("@")) return false;
  const on = [...path, session];
  const theirs = (other: string) => path.includes(other) || ownChat(hub, other, owner, on);
  // (opened at another station's asking, or its opener handed elsewhere since: `parentStation` is that station)
  const opener = hub.store.openerOf(session);
  if (opener !== null && (opener.parentStation !== "" || !theirs(opener.parent))) return false;
  const people = hub.store.participants(session).get(session) ?? [];
  if (!people.every((p) => p.toLowerCase() === owner)) return false;
  // (none while store/agent-writers.ts is still being copied on an older store, or the chat is in too many threads)
  const authors = hub.store.agentAuthors(session, AUTHORS_MOST + 1);
  if (authors === null || authors.length > AUTHORS_MOST || !authors.every(theirs)) return false;
  const children = hub.store.ledChildren(session, AUTHORS_MOST + 1);
  return children.length <= AUTHORS_MOST && children.every((c) => c.childStation === "" && theirs(c.child));
}
