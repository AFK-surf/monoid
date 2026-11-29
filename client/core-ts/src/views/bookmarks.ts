// Collaborative bookmarks views (`chatBookmarks` {station, thread} and `workspaceBookmarks` {scope}).
// Subscribed only when the user turns on the experimental `bookmarks` switch: fetches on subscription
// and refreshes on real-time SSE `bookmarks` events or local bookmark operations (zero polling).
import { Effect } from "effect";
import type { Inner } from "../core.ts";
import type { Owner } from "../core/routing.ts";
import type { Topic } from "../protocol.ts";
import { Marks } from "../reactive.ts";
import { StationAddr } from "../station/addr.ts";
import type { Value } from "../store.ts";
import { Priority } from "../sync/scheduler.ts";
import { arr as arrU, get, isObject } from "../util.ts";
import { ofAddress } from "../workspace.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];

function stationsOf(inner: Inner, ws: string): { id: string; name: string; address: string }[] {
  return arr(get(inner.data.shared({ topic: "workspace", workspace: ws }), "stations")).flatMap((s: J) => {
    const id = typeof get(s, "id") === "string" ? (s.id as string) : "";
    if (id === "") return [];
    const name = typeof get(s, "name") === "string" && (s.name as string) !== "" ? (s.name as string) : id;
    return [{ id, name, address: `${ws}/${id}` }];
  });
}

const reached = (inner: Inner, address: string) =>
  inner.provider.kind === "stillfail" && inner.stations.link(address) !== undefined && inner.stations.reachable(address);

const ask = (inner: Inner, address: string, path: string) =>
  inner.stations.requests.call(inner.stations.link(address)?.addr ?? StationAddr.parse(address), "GET", path, null, { quiet: true });

export class BookmarkViews implements Owner {
  readonly #inner: Inner;
  readonly #marks = new Marks();
  /// Cached per-thread bookmark responses keyed by `${station}\0${thread}`.
  readonly #threads = new Map<string, { thread: number; bookmarks: J[]; unreadCount: number }>();
  /// Cached per-station mention lists keyed by `${station}`.
  readonly #stationMentions = new Map<string, { mentions: J[]; unreadCount: number }>();

  constructor(inner: Inner) {
    this.#inner = inner;
  }

  owns(topic: Topic): boolean {
    return topic.topic === "chatBookmarks" || topic.topic === "workspaceBookmarks";
  }

  start(topic: Topic): void {
    if (topic.topic === "chatBookmarks") {
      const station = String(topic.station ?? "");
      const thread = Number(topic.thread ?? 0);
      if (station !== "" && thread > 0) this.#scheduleThread(station, thread, Priority.focused);
    } else if (topic.topic === "workspaceBookmarks") {
      const ws = String(topic.scope ?? "");
      if (ws !== "") this.#scheduleWorkspace(ws, Priority.focused);
    }
  }

  compute(topic: Topic): Value | undefined {
    if (topic.topic === "chatBookmarks") {
      const station = String(topic.station ?? "");
      const thread = Number(topic.thread ?? 0);
      const key = `${station}\0${thread}`;
      this.#marks.read(`thread:${key}`);
      const held = this.#threads.get(key);
      if (held !== undefined) return { ok: held };
      return { ok: { thread, bookmarks: [], unreadCount: 0 } };
    }
    const ws = String(topic.scope ?? "");
    this.#marks.read(`ws:${ws}`);
    const stations = stationsOf(this.#inner, ws);
    const merged: J[] = [];
    let unreadCount = 0;
    for (const s of stations) {
      const held = this.#stationMentions.get(s.address);
      if (held === undefined) continue;
      for (const m of held.mentions) {
        if (!isObject(m)) continue;
        merged.push({ ...m, station: s.address, stationName: s.name });
        if (m.unread === true) unreadCount += 1;
      }
    }
    merged.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
    return { ok: { mentions: merged, unreadCount } };
  }

  #scheduleThread(station: string, thread: number, priority: number): void {
    if (!reached(this.#inner, station)) return;
    this.#inner.scheduler.enqueue(
      station,
      `chatBookmarks/${station}/${thread}`,
      priority,
      Effect.ignore(this.fetchThread(station, thread)),
    );
  }

  #scheduleStationMentions(station: string, priority: number): void {
    if (!reached(this.#inner, station)) return;
    this.#inner.scheduler.enqueue(
      station,
      `workspaceBookmarks/${station}`,
      priority,
      Effect.ignore(this.fetchStationMentions(station)),
    );
  }

  #scheduleWorkspace(ws: string, priority: number): void {
    for (const s of stationsOf(this.#inner, ws)) {
      this.#scheduleStationMentions(s.address, priority);
    }
  }

  fetchThread(station: string, thread: number): Effect.Effect<void, unknown> {
    const self = this;
    return Effect.gen(function* () {
      if (!reached(self.#inner, station)) return;
      const got = yield* Effect.orElseSucceed(ask(self.#inner, station, `/threads/${thread}/bookmarks`), () => null);
      if (!isObject(got)) return;
      const key = `${station}\0${thread}`;
      self.#threads.set(key, {
        thread,
        bookmarks: arr(got.bookmarks),
        unreadCount: typeof got.unreadCount === "number" ? got.unreadCount : 0,
      });
      self.#marks.touch(`thread:${key}`);
    });
  }

  fetchStationMentions(station: string): Effect.Effect<void, unknown> {
    const self = this;
    return Effect.gen(function* () {
      if (!reached(self.#inner, station)) return;
      const got = yield* Effect.orElseSucceed(ask(self.#inner, station, "/bookmarks/mentions"), () => null);
      if (!isObject(got)) return;
      self.#stationMentions.set(station, {
        mentions: arr(got.mentions),
        unreadCount: typeof got.unreadCount === "number" ? got.unreadCount : 0,
      });
      self.#marks.touch(`ws:${ofAddress(station)}`);
    });
  }

  onEvent(station: string, data: unknown): void {
    const ws = ofAddress(station);
    const thread = typeof get(data, "thread") === "number" ? (get(data, "thread") as number) : 0;
    if (thread > 0 && this.#inner.store.inUse({ topic: "chatBookmarks", station, thread })) {
      this.#scheduleThread(station, thread, Priority.background);
    }
    if (ws !== "" && this.#inner.store.inUse({ topic: "workspaceBookmarks", scope: ws })) {
      this.#scheduleStationMentions(station, Priority.background);
    }
  }

  onLocalEffect(station: string, thread: number): void {
    if (thread > 0) this.#scheduleThread(station, thread, Priority.focused);
    this.#scheduleStationMentions(station, Priority.focused);
  }
}

export function install(inner: Inner): BookmarkViews {
  const views = new BookmarkViews(inner);
  inner.router.owners.push(views);
  inner.stations.also.push({
    read: (address) => {
      const ws = ofAddress(address);
      if (ws !== "" && inner.store.inUse({ topic: "workspaceBookmarks", scope: ws })) {
        return Effect.ignore(views.fetchStationMentions(address));
      }
      return Effect.void;
    },
    event: (address, name, data) => {
      if (name === "bookmarks") views.onEvent(address, data);
    },
  });
  return views;
}
