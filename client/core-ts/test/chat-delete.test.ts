// A chat deleted from a row whose station is not reached (`chat.delete`, views/calls.ts `chatDelete`): kept here as
// deleted (db/chats.ts `putDeleting`, the `meta` row `chatsDeleting`), gone from every list at once and across a restart
// and the station's lists read again, and asked of the station as its link next comes up (`stationBack`), never on a
// timer. Done there, or refused (its row back, the refusal told as a failed call is), it is kept no more.
// `ws/st` (st-a) and `ws/st2` (st-b), both answering at the same origin, the wire saying which a request is for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { Core } from "../src/core.ts";
import { CoreError } from "../src/error.ts";
import type { HttpRequest } from "../src/host.ts";
import type { StationAddr } from "../src/station/addr.ts";
import { HostWire, type RequestHead, type StationWire } from "../src/station/wire.ts";
import type { FakeHost } from "../src/testing.ts";
import { apply as applyOps } from "../src/delta.ts";
import { answers, apply, call, subscribe, v } from "./helpers.ts";
import { base, chatsOf, started, stationReplies, status } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const AT = "x-test-station";
const A = "ws/st";
const B = "ws/st2";

type Row = { id: string; thread: number; title: string; at: number };
const rowOf = (r: Row) => ({
  id: r.id, session: r.id, thread: r.thread, title: r.title, agents: [],
  last: { seq: 1 }, unread: false, mine: true, lastActiveAt: r.at, connect: null, origin: null,
});

/// The stations as the test has them: what each lists, which are not reached, the requests that fail as not reached
/// (`drop`), what each was sent, and what a station answers a write (`reply`).
type World = {
  rows: Record<string, Row[]>;
  off: Set<string>;
  drop: (station: string, head: RequestHead) => boolean;
  sent: { station: string; method: string; path: string }[];
  /// How often each station's chat list was read.
  reads: Record<string, number>;
  reply: (station: string, method: string, path: string) => unknown;
};

const world = (): World => ({ rows: { st: [], st2: [] }, off: new Set(), drop: () => false, sent: [], reads: { st: 0, st2: 0 }, reply: () => undefined });

const stationOf = (req: HttpRequest) => req.headers.find(([k]) => k === AT)?.[1] ?? "st";

async function rig(w: World, host?: FakeHost) {
  const wire = (h: FakeHost) => {
    const inner = new HostWire(h);
    return {
      request: (station: StationAddr, head: RequestHead, body: Uint8Array) =>
        w.off.has(station.station) || w.drop(station.station, head)
          ? Effect.fail(new CoreError("mesh", "unreached"))
          : inner.request(station, { ...head, headers: [...head.headers, [AT, station.station]] }, body),
    } as StationWire;
  };
  const answer = (x: { host: FakeHost; cloud: { also?: Record<string, unknown> } }) => {
    // (as the cloud lists them each time it is asked: one off said so)
    Object.defineProperty(x.cloud, "also", { get: () => ({ stations: [{ id: "st", name: "st-a", online: !w.off.has("st"), last_seen: null }, { id: "st2", name: "st-b", online: !w.off.has("st2"), last_seen: null }] }) });
    stationReplies(x.host, (req: HttpRequest) => {
      const who = stationOf(req);
      const path = req.url.replace("https://stillfail.test/admin/api", "");
      if (req.method !== "GET" && !path.startsWith("/changed/") && path !== "/batch") w.sent.push({ station: who, method: req.method, path });
      if (req.method === "GET" && path.startsWith("/chats")) w.reads[who] = (w.reads[who] ?? 0) + 1;
      const said = w.reply(who, req.method, path);
      if (said !== undefined) return said;
      const of = chatsOf(w.rows[who]!.map(rowOf));
      if (req.method === "GET" && path.startsWith("/chats?marks=1&")) return of["GET /chats?marks=1"];
      const one = /^\/threads\/(\d+)$/.exec(path);
      if (req.method === "GET" && one) return ((of["GET /threads"] as J[]) ?? []).find((t: J) => t.id === Number(one[1])) ?? status(404, { error: "no such chat" });
      const asked = `${req.method} ${path}`;
      return asked in of ? of[asked] : undefined;
    });
  };
  if (host === undefined) {
    const s = await started(base(), 0, wire, answer);
    return { host: s.host, core: s.core, ui: s.core.connect() };
  }
  // (a core started anew on the same device: its database as the last left it, the stations as they are now)
  const core = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => wire(host) });
  await host.time.pass(500);
  return { host, core, ui: core.connect() };
}

async function settle(host: FakeHost) {
  for (let i = 0; i < 4; i++) {
    await host.settle();
    await host.time.pass(500);
  }
  await host.settle();
}

/// The test clock moved on (a link tried again as it backs off) until `done`, at most `steps` times.
async function until(host: FakeHost, done: () => boolean, steps = 40) {
  for (let i = 0; i < steps && !done(); i++) {
    await settle(host);
    await host.time.pass(5_000);
  }
  await settle(host);
}

/// What was emitted laid over `values`, as `apply` does (its answers read of `emitted` apart).
function applyEmitted(emitted: [number, unknown][], values: Map<number, unknown>): void {
  for (const [, message] of emitted) {
    const m = message as J;
    if ("value" in m) values.set(m.id, m.value);
    else if ("delta" in m) values.set(m.id, applyOps(values.get(m.id), m.delta));
  }
}

/// The chat list's rows as [station, id].
const listed = (values: Map<number, unknown>, id: number): [string, string][] => (v(values, id)?.days ?? []).flatMap((d: J) => d.items).map((i: J) => [i.station, i.id]);

/// What is kept as deleted, as the account's database has it.
const kept = (core: Core): J => {
  const raw = ((core as J).inner.data.of(A) as J).sql.all("SELECT value FROM meta WHERE key = 'chatsDeleting'")[0]?.[0];
  return typeof raw === "string" ? JSON.parse(raw).map((e: J) => [e[0], e[1]]) : [];
};

const deletes = (w: World) => w.sent.filter((x) => x.method === "DELETE" && x.path.startsWith("/sessions/")).map((x) => [x.station, x.path]);

/// A device that listed st-a's chats s-1 and s-2, started again with st-a off.
async function offline(w: World) {
  w.rows.st = [{ id: "s-1", thread: 7, title: "one", at: 5000 }, { id: "s-2", thread: 8, title: "two", at: 4000 }];
  w.rows.st2 = [{ id: "s-9", thread: 3, title: "elsewhere", at: 3000 }];
  const first = await rig(w);
  const values = new Map<number, unknown>();
  subscribe(first.core, first.ui, 1, { topic: "chats", scope: "ws" });
  await settle(first.host);
  apply(first.host, values);
  assert.deepEqual(listed(values, 1).filter(([st]) => st === A), [[A, "s-1"], [A, "s-2"]]);
  first.core.close();
  w.off.add("st");
  first.host.takeEmitted();
  return first.host;
}

test("a_chat_deleted_while_its_station_is_off_is_gone_at_once_and_across_a_restart_and_is_deleted_there_as_its_link_comes_up", async () => {
  const w = world();
  const host = await offline(w);
  const s = await rig(w, host);
  const values = new Map<number, unknown>();
  subscribe(s.core, s.ui, 1, { topic: "chats", scope: "ws" });
  subscribe(s.core, s.ui, 2, { topic: "search", scope: "ws", query: "" });
  await settle(host);
  apply(host, values);
  assert.deepEqual(listed(values, 1).filter(([st]) => st === A), [[A, "s-1"], [A, "s-2"]], "listed from what is kept, st-a off");
  call(s.core, s.ui, 10, "chat.delete", { station: A, session: "s-1" });
  await settle(host);
  const emitted = host.takeEmitted();
  assert.deepEqual(answers(emitted, 10), { id: 10, ok: { waiting: true } }, "answered as waiting for its station");
  applyEmitted(emitted, values);
  assert.deepEqual(listed(values, 1).filter(([st]) => st === A), [[A, "s-2"]], "gone from the list at once");
  assert.ok(!JSON.stringify(v(values, 2) ?? null).includes("\"s-1\""), "gone from what search lists");
  assert.deepEqual(kept(s.core), [[A, "s-1"]], "kept in the database before anything was sent");
  assert.deepEqual(deletes(w), [], "nothing sent while st-a is off");
  s.core.close();

  // Started again, st-a still off: still gone, still kept.
  const again = await rig(w, host);
  const after = new Map<number, unknown>();
  subscribe(again.core, again.ui, 1, { topic: "chats", scope: "ws" });
  await settle(host);
  apply(host, after);
  assert.deepEqual(listed(after, 1).filter(([st]) => st === A), [[A, "s-2"]], "gone across a restart");
  assert.deepEqual(kept(again.core), [[A, "s-1"]]);

  // st-a comes back, still listing it (its lists read as its link opens): not listed again; the DELETE goes on the link
  // coming up, and once done nothing is kept.
  w.reply = (station, method, path) => {
    if (station !== "st" || method !== "DELETE" || path !== "/sessions/s-1") return undefined;
    w.rows.st = w.rows.st.filter((r) => r.id !== "s-1");
    return { ok: true };
  };
  w.off.delete("st");
  await until(host, () => deletes(w).length > 0 && kept(again.core).length === 0);
  apply(host, after);
  assert.deepEqual(deletes(w), [["st", "/sessions/s-1"]], "sent once, as the link came up");
  assert.deepEqual(kept(again.core), [], "kept no more once its station deleted it");
  await settle(host);
  apply(host, after);
  assert.deepEqual(listed(after, 1).filter(([st]) => st === A), [[A, "s-2"]], "never listed again");
  again.core.close();
});

test("a_chat_deleted_while_its_station_is_off_is_not_listed_again_as_its_lists_are_read_until_the_delete_goes", async () => {
  const w = world();
  const host = await offline(w);
  const s = await rig(w, host);
  const values = new Map<number, unknown>();
  subscribe(s.core, s.ui, 1, { topic: "chats", scope: "ws" });
  await settle(host);
  call(s.core, s.ui, 10, "chat.delete", { station: A, session: "s-1" });
  await settle(host);
  // st-a reached again for its lists, its DELETE not (the link between going as it was sent): kept, not listed.
  let dropping = true;
  let dropped = 0;
  w.drop = (station, head) => {
    const drop = dropping && station === "st" && head.method === "DELETE";
    if (drop) dropped++;
    return drop;
  };
  const readBefore = w.reads.st!;
  w.off.delete("st");
  await until(host, () => dropped > 0 && w.reads.st! > readBefore);
  await until(host, () => false, 4);
  apply(host, values);
  assert.ok(dropped > 0, "its DELETE tried as the link came up");
  assert.ok(w.reads.st! > readBefore, "its lists read again, still listing it");
  assert.deepEqual(listed(values, 1).filter(([st]) => st === A), [[A, "s-2"]], "its station's lists read again: still not listed");
  assert.deepEqual(kept(s.core), [[A, "s-1"]], "not reached: still kept");
  // The link goes down and comes up again: the DELETE goes then, and nothing is kept.
  dropping = false;
  w.off.add("st");
  await until(host, () => false, 8);
  w.off.delete("st");
  await until(host, () => kept(s.core).length === 0);
  assert.deepEqual(kept(s.core), [], "deleted as the link came up again");
  assert.ok(w.sent.some((x) => x.station === "st" && x.method === "DELETE" && x.path === "/sessions/s-1"));
  s.core.close();
});

test("a_chat_whose_station_refuses_its_delete_comes_back_and_the_refusal_is_told", async () => {
  const w = world();
  const host = await offline(w);
  const s = await rig(w, host);
  const values = new Map<number, unknown>();
  subscribe(s.core, s.ui, 1, { topic: "chats", scope: "ws" });
  subscribe(s.core, s.ui, 2, { topic: "doing" });
  await settle(host);
  call(s.core, s.ui, 10, "chat.delete", { station: A, session: "s-1" });
  await settle(host);
  apply(host, values);
  assert.deepEqual(listed(values, 1).filter(([st]) => st === A), [[A, "s-2"]]);
  w.reply = (station, method, path) => (station === "st" && method === "DELETE" && path === "/sessions/s-1" ? status(403, { error: "not yours to delete" }) : undefined);
  w.off.delete("st");
  let failed: J = null;
  await until(host, () => {
    apply(host, values);
    failed = ((v(values, 2)?.doing ?? []) as J[]).find((d) => d.call === "chat.delete" && d.stage === "failed") ?? failed;
    return failed !== null && kept(s.core).length === 0;
  });
  assert.ok(failed !== null, "the refusal told as a failed call is");
  assert.equal(failed.params.station, A);
  assert.equal(failed.params.session, "s-1");
  assert.match(String(failed.error), /not yours to delete/);
  assert.deepEqual(kept(s.core), [], "kept no more once refused");
  await settle(host);
  apply(host, values);
  assert.deepEqual(listed(values, 1).filter(([st]) => st === A), [[A, "s-1"], [A, "s-2"]], "its row back");
  s.core.close();
});

test("a_chat_deleted_while_its_station_is_up_goes_at_once_and_its_row_with_it", async () => {
  const w = world();
  w.rows.st = [{ id: "s-1", thread: 7, title: "one", at: 5000 }, { id: "s-2", thread: 8, title: "two", at: 4000 }];
  w.reply = (station, method, path) => {
    if (station === "st" && method === "DELETE" && path === "/sessions/s-1") {
      w.rows.st = w.rows.st.filter((r) => r.id !== "s-1");
      return { ok: true };
    }
    return undefined;
  };
  const s = await rig(w);
  const values = new Map<number, unknown>();
  subscribe(s.core, s.ui, 1, { topic: "chats", scope: "ws" });
  await settle(s.host);
  apply(s.host, values);
  assert.deepEqual(listed(values, 1).filter(([st]) => st === A), [[A, "s-1"], [A, "s-2"]]);
  call(s.core, s.ui, 10, "chat.delete", { station: A, session: "s-1" });
  await settle(s.host);
  const emitted = s.host.takeEmitted();
  assert.ok(answers(emitted, 10) && "ok" in answers(emitted, 10)!, JSON.stringify(answers(emitted, 10)));
  applyEmitted(emitted, values);
  assert.deepEqual(deletes(w), [["st", "/sessions/s-1"]], "sent at once");
  assert.deepEqual(kept(s.core), [], "nothing left kept");
  assert.deepEqual(listed(values, 1).filter(([st]) => st === A), [[A, "s-2"]]);
  s.core.close();
});

test("a_station_gone_from_the_workspace_takes_what_was_deleted_of_it_here", async () => {
  const w = world();
  const host = await offline(w);
  const s = await rig(w, host);
  await settle(host);
  call(s.core, s.ui, 10, "chat.delete", { station: A, session: "s-1" });
  call(s.core, s.ui, 11, "chat.delete", { station: A, session: "s-2" });
  await settle(host);
  assert.deepEqual(kept(s.core), [[A, "s-1"], [A, "s-2"]]);
  const data = (s.core as J).inner.data;
  data.of(A).forgetStation(A);
  await settle(host);
  assert.deepEqual(kept(s.core), [], "forgotten with its station");
  assert.deepEqual(data.deleting(A), []);
  s.core.close();
  // and so after a restart too: nothing sent to it, were it reached
  const again = await rig(w, host);
  w.off.delete("st");
  await until(host, () => false, 6);
  assert.deepEqual(deletes(w), []);
  again.core.close();
});
