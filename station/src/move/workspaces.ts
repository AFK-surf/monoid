// One chat moved to another workspace of this same station (move/AGENTS.md, station_move with `workspace`): a station
// in several workspaces (cloud.json `joined`) keeps each one's chats apart (`sessions.ws`), and a person in both may
// want a chat of one in the other. Nothing leaves the station: its rows, files and threads stay where they are; only
// which workspace sees it changes. The chat is held (its turn waited for, its process ended, so the next starts with
// the new workspace's memory, skills and projects), its jobs stopped, switched (store `setChatWs`), what it held of
// the first workspace ended (`left`: grants, browser, tasks elsewhere, forwards), told once as its next turn starts
// (`moved_notes`), let go. It goes back the same way, asked from a chat of the workspace it is in then.
import { Refused } from "../mesh/bus.ts";
import { managesStation } from "../mesh/credential.ts";
import { type Profile, allowedIn } from "../sessions/config.ts";
import { STILLFAIL_CONNECT, STILLFAIL_SURFACE, ownName } from "../store/rows.ts";
import type { Store } from "../store/store.ts";

/// A workspace this station is in, by its id and what its people call it.
export type Place = { id: string; name: string };

export type WorkspaceMovesDeps = {
  store: Pick<Store, "getSession" | "liveOf" | "chatShare" | "sessionThreads" | "setThreadClassification" | "setChatWs" | "setMovedNote">;
  hub: {
    holdChat(key: string, why: string): Promise<void>;
    releaseChat(key: string): boolean;
    busy(key: string): boolean;
    turnEnded(key: string): Promise<void>;
    chatHeld(key: string): string | null;
  };
  /// The station's home workspace (null outside any).
  home: () => string | null;
  /// The workspaces this station holds chats in now (full ones, not those it is a rig of), the home one first.
  workspaces: () => Place[];
  /// The sessions that go with chat `key` (replica/handover.ts `together` of its `chatOf`).
  together: (key: string) => string[];
  /// Whether a chat of `key` is being handed to another station now (replica/handover.ts `moving`).
  handing: (key: string) => boolean;
  profiles: () => Profile[];
  /// Whether workspace `ws` has a project of that name (sessions/projects.ts `isKnownProject`).
  knownProject: (ws: string, name: string) => Promise<boolean>;
  /// The role person `sub` had in workspace `ws` as their last credential here said it (mesh/seen-devices.ts `roles`),
  /// null where none came or they were taken out of it since.
  roleIn: (ws: string, sub: string) => string | null;
  /// The jobs sessions `keys` have running here, and stopping one: what a chat started in one workspace does not go on in
  /// the other (they may hold secrets or sign-ins of the first).
  jobs: { up(keys: readonly string[]): { id: string; name: string }[]; stop(id: string): Promise<void> };
  /// What session `key` holds of the workspace it left ends, once it is the other's: its vault grants and requests, its
  /// browser's context and sign-ins, its tasks on that workspace's other stations, its forwards (as archiving ends them,
  /// its rows and files kept).
  left: (key: string, from: string) => void;
};

/// What a move to another workspace did: the sessions switched, the projects it left behind (no project of that name
/// there), the jobs it stopped (by name).
export type WorkspaceMoved = { keys: string[]; from: Place; to: Place; projectsCleared: string[]; jobsStopped: string[] };

export class WorkspaceMoves {
  readonly #d: WorkspaceMovesDeps;
  /// Chats being moved now: one move at a time each.
  readonly #moving = new Set<string>();

  constructor(d: WorkspaceMovesDeps) {
    this.#d = d;
  }

  /// The workspace this station is in that `v` names (its id, its name, or an id's first 8 or more characters).
  place(v: unknown): Place {
    const s = typeof v === "string" ? v.trim() : "";
    const all = this.#d.workspaces();
    const list = all.map((w) => `${w.name} (${w.id})`).join(", ");
    if (s === "") throw new Refused(`workspace: name one this station is in: ${list}`);
    const found = all.find((w) => w.id === s) ?? all.find((w) => w.name.toLowerCase() === s.toLowerCase()) ?? all.find((w) => s.length >= 8 && w.id.startsWith(s));
    if (found === undefined) throw new Refused(`this station is in no workspace ${s}: it is in ${list}. To move a chat to another station's workspace, it would have to join that workspace first (an owner or admin adds it in the app).`);
    return found;
  }

  /// What a workspace (null: the home one's) is called here.
  #placeOf(ws: string | null): Place {
    const id = ws ?? this.#d.home() ?? "";
    return this.#d.workspaces().find((w) => w.id === id) ?? { id, name: id };
  }

  /// Session `key`'s workspace here, the home one's named by its id (undefined: no such session in sight here).
  #wsOf(key: string): string | undefined {
    const row = this.#d.store.getSession(key);
    if (row === null || this.#d.store.liveOf([key]).length === 0) return undefined;
    return row.ws ?? this.#d.home() ?? undefined;
  }

  /// Why chat `key` cannot go from workspace `from` to `to` now, in words saying what to do (null: it can).
  /// `held`: asked by the move itself once it holds the chat (its own hold and its own move are no reason).
  check(key: string, from: string, to: string, held = false): string | null {
    const row = this.#d.store.getSession(key);
    if (row === null) return `no chat ${key} on this station: name one by its session key (chat_list lists them)`;
    const at = this.#wsOf(key);
    if (at === undefined) return `chat ${key} is not this station's own now (handed to another station, coming here, or left over from a retirement): move it from the station it is on`;
    if (at !== from) return `chat ${key} is in workspace ${this.#placeOf(at).name}, not ${this.#placeOf(from).name}: ask from a chat in its workspace`;
    if (from === to) return `chat ${key} is in workspace ${this.#placeOf(to).name} already`;
    if (!this.#d.workspaces().some((w) => w.id === to)) return `this station is not in workspace ${to} (or only runs tasks there): name one it holds chats in`;
    if (!held && this.#moving.has(key)) return `chat ${key} is moving to another workspace already: wait for that to end`;
    const home = this.#d.home();
    for (const k of this.#d.together(key)) {
      const s = this.#d.store.getSession(k);
      if (s === null) continue;
      // (a Slack, Feishu or Comma chat is its connect's workspace's: what its platform says goes there)
      if (ownName(s.connect) !== STILLFAIL_CONNECT) return `chat ${k} came through connect ${s.connect}: its workspace is that connect's, so it cannot move to another one. Open a still.fail chat in ${this.#placeOf(to).name} instead (chat_create from a chat there), pointing it at this chat's files.`;
      if (this.#d.handing(k) || (!held && this.#d.hub.chatHeld(k) !== null)) return `chat ${k} is being moved to another station, or is stopped waiting for something moved away: try again once that ended (station_move status)`;
      if (this.#d.store.chatShare(k) !== null) return `chat ${k} is shared with other workspaces: stop sharing it first (the chat's share menu in the app), then move it`;
      const profile = this.#d.profiles().find((p) => p.id === s.profile);
      if (profile !== undefined && !allowedIn(profile, to === home ? null : to, home)) {
        return `chat ${k} runs on account ${profile.name ?? profile.id}, which workspace ${this.#placeOf(to).name} may not use: switch the chat to an account allowed there first (chat_configure), or an owner or admin of the station allows that account in ${this.#placeOf(to).name}`;
      }
    }
    return null;
  }

  /// Why person `viewer`, pressing a card in a chat of workspace `viewer.workspace`, may not confirm a chat's move
  /// from workspace `from` to `to` (null: they may), as a catalog key and its values. Leaving `from` is confirmed by a
  /// credential of `from` itself (the one they press with, owner or admin); the role their last credential in `to` said
  /// here only decides whether `to` may take it.
  mayConfirm(viewer: { role: string; workspace: string | null; sub: string }, from: string, to: string): { key: string; vars?: Record<string, string> } | null {
    if ((viewer.workspace ?? this.#d.home()) !== from) return { key: "station.move.askGone" };
    if (!managesStation(viewer)) return { key: "station.move.ws.ownersOnly" };
    const role = viewer.sub === "" ? null : this.#d.roleIn(to, viewer.sub);
    if (role !== "owner" && role !== "admin") return { key: "station.move.ws.adminThere", vars: { ws: this.#placeOf(to).name } };
    return null;
  }

  /// Moves chat `key` (and those going with it) from workspace `from` to `to`, `by` whom: its turn waited for, held,
  /// switched, told, let go.
  async move(key: string, from: string, to: string, by: string): Promise<WorkspaceMoved> {
    const why = this.check(key, from, to);
    if (why !== null) throw new Refused(why);
    const keys = this.#d.together(key);
    const was = this.#placeOf(from);
    const now = this.#placeOf(to);
    for (const k of keys) this.#moving.add(k);
    try {
      // (projects are each workspace's: one the other has not is left behind, found before the chat is held)
      const threads = keys.flatMap((k) => this.#d.store.sessionThreads(k)).filter((t) => t.thread.surface === STILLFAIL_SURFACE && t.thread.home !== null && keys.includes(t.thread.home)).map((t) => t.thread);
      const cleared: { id: number; project: string }[] = [];
      for (const t of new Map(threads.map((t) => [t.id, t])).values()) {
        if (t.project !== undefined && t.project !== "" && !(await this.#d.knownProject(to, t.project))) cleared.push({ id: t.id, project: t.project });
      }
      for (const k of keys) while (this.#d.hub.busy(k)) await this.#d.hub.turnEnded(k);
      for (const k of keys) await this.#d.hub.holdChat(k, `moving to workspace ${now.name}`);
      try {
        const again = this.check(key, from, to, true);
        if (again !== null) throw new Refused(again);
        // (nothing started in the first goes on in the other: its jobs stop before it is the other's)
        const jobs = this.#d.jobs.up(keys);
        for (const j of jobs) await this.#d.jobs.stop(j.id);
        for (const c of cleared) this.#d.store.setThreadClassification(c.id, { project: null, force: true });
        const home = this.#d.home();
        const moved = this.#d.store.setChatWs(keys, to === home ? null : to);
        for (const k of moved) this.#d.left(k, from);
        const stopped = [...new Set(jobs.map((j) => j.name))];
        const note = movedNote(was, now, by, cleared.map((c) => c.project), stopped);
        for (const k of moved) this.#d.store.setMovedNote(k, note);
        return { keys: moved, from: was, to: now, projectsCleared: [...new Set(cleared.map((c) => c.project))], jobsStopped: stopped };
      } finally {
        for (const k of keys) this.#d.hub.releaseChat(k);
      }
    } finally {
      for (const k of keys) this.#moving.delete(k);
    }
  }
}

/// What a chat moved to another workspace is told once, as its next turn starts.
export function movedNote(from: Place, to: Place, by: string, projects: string[], jobs: string[] = []): string {
  const stopped = jobs.length > 0 ? ` Its jobs (${jobs.join(", ")}) were stopped as it left ${from.name}: start again those still needed (job_start).` : "";
  const left = projects.length > 0 ? ` Its project (${[...new Set(projects)].join(", ")}) is none of ${to.name}'s, so the chat has none now: pick one of ${to.name}'s with chat_configure if one fits.` : "";
  return `[still.fail: ${by || "a person"} moved this chat from workspace ${from.name} to workspace ${to.name}, on this same station.] ` +
    `Its files and history are where they were; the people who see it now are ${to.name}'s, not ${from.name}'s. ` +
    `From now on its memory (MEMORY.md), team skills, projects, the chats chat_list shows and the stations station_list shows are ${to.name}'s. ` +
    `Secrets granted to it in ${from.name} ended, and its browser was closed with its sign-ins: ask for them again (secret_use, sign_in) where needed. Its tasks on ${from.name}'s other stations were stopped.${stopped}${left}`;
}
