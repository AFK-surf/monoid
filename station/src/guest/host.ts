// The station as the local guest API sees it (guest/api.ts `GuestHost`): the hub's chats of the home workspace, read
// from the store by an index and a limit, and the same lifecycle the pages use (newSession, say, stop, archive), every
// one as the guest its token is.
import type { Hub } from "../sessions/hub.ts";
import { archive, clientSessionKey, newSession, say } from "../sessions/lifecycle.ts";
import { runtimeKind } from "../agents/runtime.ts";
import { STILLFAIL_SURFACE, type EntryRow, type SessionRow, type StoreChange } from "../store/rows.ts";
import type { GuestChange, GuestChat, GuestHost, GuestInfo, GuestMessage, GuestTurnState } from "./api.ts";
import type { Cloud } from "../cloud/state.ts";

export type GuestHostDeps = { hub: Hub; cloud: Cloud; version: () => string };

export function turnState(row: SessionRow, hub: Hub): { state: GuestTurnState; need: string | null; done: string | null } {
  if (row.running) return { state: "working", need: null, done: null };
  const t = hub.store.lastTurn(row.key);
  if (t === null) return { state: "idle", need: null, done: null };
  if (t.outcome === "failed" || t.outcome === "aborted") return { state: "failed", need: null, done: null };
  switch (t.ending) {
    case "all_done": return { state: "all_done", need: null, done: t.detail };
    case "need_help":
    case "need_human": return { state: "need_human", need: t.need, done: null };
    case "waiting": return { state: "waiting", need: null, done: null };
    default: return { state: "idle", need: null, done: null };
  }
}

export const guestMessage = (e: EntryRow): GuestMessage => ({
  seq: e.n, kind: e.kind, author: e.author, text: e.text, at: e.at, ...(e.card !== undefined ? { card: e.card } : {}),
});

export function guestHost({ hub, cloud, version }: GuestHostDeps): GuestHost {
  const store = hub.store;
  const home = () => cloud.home();
  /// A session of workspace `ws` (the token's, which is the home: a session with none is the home's).
  const homeRow = (ws: string, key: string): SessionRow | null => {
    const row = store.getSession(key);
    if (row === null) return null;
    const of = hub.wsOf(row);
    return of === null || of === ws ? row : null;
  };
  const chatOf = (row: SessionRow): GuestChat => ({
    session: row.key, thread: store.homeChat(row.key)?.id ?? null, title: row.title, runtime: row.runtime, model: row.model ?? null,
    ...(({ state, need, done }) => ({ state, need, done }))(turnState(row, hub)),
    running: row.running, archived: row.archivedAt !== null, createdBy: row.createdBy, updatedAt: row.lastActiveAt,
  });
  const defaultRuntime = (): string | null => {
    const p = hub.config().profiles.find((x) => x.enabled !== false && x.runtimes.length > 0);
    return p?.runtimes[0] ?? null;
  };
  /// Creations in flight by their key: a second asking with the same key waits for the first, then finds its chat.
  const making = new Map<string, Promise<unknown>>();
  return {
    home,
    onHomeChange: (listener) => cloud.listen(() => listener()),
    info(): Omit<GuestInfo, "guest"> {
      const s = cloud.state;
      const profiles = hub.config().profiles.filter((p) => p.enabled !== false);
      const processes = hub.processes();
      return {
        version: version(),
        enrolled: !!s?.workspace,
        mode: !s?.workspace ? "unenrolled" : cloud.removed() ? "removed" : s.rig !== undefined ? "rig" : "whole",
        station: { id: s?.station ?? "", name: s?.name ?? "" },
        workspace: s?.workspace && !cloud.removed() ? { id: s.workspace, name: s.workspace_name } : null,
        agents: { busy: hub.running(), warm: [...processes.values()].filter((v) => v === "warm").length, total: processes.size },
        runtimes: [...new Set(profiles.flatMap((p) => p.runtimes))].sort(),
        models: [...new Set(profiles.flatMap((p) => p.models))].sort(),
      };
    },
    writesRefused() {
      const s = cloud.state;
      if (!s?.workspace) return "this station is in no workspace yet: enroll it first";
      if (cloud.removed()) return "this station was removed from its workspace";
      if (s.rig !== undefined) return "this machine is a rig: it runs tasks only, no chats";
      return null;
    },
    chats(ws, by, archived, limit) {
      const keys = by === null ? store.sessionsOfWorkspace(ws, archived, limit) : store.sessionsStartedBy(by, archived, limit);
      return keys.map((k) => homeRow(ws, k)).filter((r): r is SessionRow => r !== null).map(chatOf);
    },
    chat(ws, key) {
      const row = homeRow(ws, key);
      return row === null ? null : chatOf(row);
    },
    messages(ws, key, after, before, limit) {
      if (homeRow(ws, key) === null) return [];
      const thread = store.homeChat(key)?.id;
      if (thread === undefined) return [];
      const entries = after !== null ? store.entriesBetween(thread, after + 1, after + limit) : store.entriesBefore(thread, before, limit);
      return entries.map(guestMessage);
    },
    async create(asked) {
      const runtime = runtimeKind(asked.runtime ?? defaultRuntime() ?? "");
      if (runtime === undefined) throw new Error(asked.runtime === null ? "this station has no runtime to run a chat on" : `unknown runtime ${asked.runtime}`);
      const ws = asked.ws;
      const make = async () => {
        const was = asked.key === null ? null : clientSessionKey(hub, ws, asked.actor, asked.key);
        const existed = was !== null && store.getSession(was) !== null;
        const [session, thread] = await newSession(hub, {
          runtime, model: asked.model, title: asked.title, createdBy: asked.actor, createdBySub: null, clientKey: asked.key, ws,
        });
        return { session, thread: thread.id, created: !existed };
      };
      if (asked.key === null) return make();
      // (one key at a time: two at once would both find no chat, and each say its first message)
      const before = making.get(asked.key) ?? Promise.resolve();
      const run = before.then(make, make);
      const done = run.then(() => {}, () => {});
      making.set(asked.key, done);
      void done.then(() => {
        if (making.get(asked.key!) === done) making.delete(asked.key!);
      });
      return run;
    },
    say(key, actor, text) {
      const thread = store.homeChat(key);
      if (thread === null || thread.surface !== STILLFAIL_SURFACE) throw new Error("this chat has no still.fail chat to write in");
      return say(hub, thread.id, actor, text);
    },
    stop: (key) => hub.stop(key),
    archive: async (key, archived) => archive(hub, key, archived),
    subscribe(listener) {
      return store.subscribe((change: StoreChange) => {
        if (change.type === "session") listener({ type: "session", key: change.key });
        else if (change.type === "thread" && change.entries.length > 0) {
          // Only to the session whose own chat this is (`home`), while it is in it: never what another chat it is in says.
          const own = store.getThread(change.id)?.home ?? null;
          if (own === null || !store.threadSessions(change.id).some((m) => m.session === own && (m.leftAt ?? null) === null)) return;
          const told: GuestChange = { type: "message", key: own, thread: change.id, messages: change.entries.map(guestMessage) };
          listener(told);
        }
      });
    },
  };
}
