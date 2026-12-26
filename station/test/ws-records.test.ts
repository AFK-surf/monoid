// A workspace's records kept by its stations (src/mesh/ws-records.ts, shared/ws-records.ts): written by a member in one
// batch, read back by them (a team's rows and their own alone), the later write winning whatever order two stations
// hear them in, a deletion never brought back by a late write from before, bookmarks refused what must not be kept,
// ranks between ranks, two stations brought level by asking each other and through a hub that keeps records (and none
// through one from before), the routes' refusals, and a plan for the 远程 page made by rules alone.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { applyState } from "../src/cloud/presence.ts";
import { Cloud, writeState } from "../src/cloud/state.ts";
import { HubClient } from "../src/mesh/hub-client.ts";
import { HubSyncBridge, hubWorkspaces } from "../src/mesh/hub-sync.ts";
import { personChainsOf } from "../src/mesh/serve.ts";
import { StationMarks } from "../src/mesh/station-marks.ts";
import { Ways } from "../src/mesh/ways.ts";
import { WS_RECORDS_SCHEMA, WsRecords, answerRecords, followRecords, levelRecords, tellRecords } from "../src/mesh/ws-records.ts";
import { recordsRoute } from "../src/mesh/ws-records-routes.ts";
import {
  RecordRefusal, WS_RECORDS_BATCH_MOST, recordBody, WS_RECORDS_READ_MOST, organizeByRules, organizeCleaned, organizeInput, rankBetween, ranksBetween, recordFromWire, recordWins,
} from "../../shared/ws-records.ts";
import { MockHub, manualTimers, settle } from "./mock-hub.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const A = "a".repeat(64);
const B = "b".repeat(64);
const S = "5".repeat(64);
const OURS = ["https://app.still.fail"];

function kept(me: string) {
  const dir = mkdtempSync(join(tmpdir(), "ws-records-"));
  const records = new WsRecords(join(dir, "ws-records.db"), () => me);
  return { dir, records, close: () => (records.close(), rmSync(dir, { recursive: true, force: true })) };
}

const folder = (id: string, name: string, scope: "team" | "personal" = "personal", rank = "V") => ({ op: "upsert", kind: "remote_folder", scope, id, rank, body: { name } });
const item = (id: string, folderId: string, target: Record<string, unknown>, scope: "team" | "personal" = "personal") =>
  ({ op: "upsert", kind: "remote_item", scope, id, rank: "V", body: { folderId, title: `item ${id}`, target } });

test("the file is made as both stations make it: WAL, version 1, the same statements", () => {
  const s = kept(A);
  assert.equal((s.records.db.prepare("PRAGMA journal_mode").get() as any).journal_mode, "wal");
  assert.equal((s.records.db.prepare("PRAGMA synchronous").get() as any).synchronous, 1);
  assert.equal((s.records.db.prepare("PRAGMA user_version").get() as any).user_version, 1);
  const made = (s.records.db.prepare("SELECT sql FROM sqlite_master WHERE name LIKE 'ws_records%' ORDER BY name").all() as any[]).map((r) => r.sql);
  assert.deepEqual(made, [...WS_RECORDS_SCHEMA].map((x) => x.replace(" IF NOT EXISTS", "")).sort((a, b) => (a.includes("TABLE") ? -1 : b.includes("TABLE") ? 1 : a < b ? -1 : 1)));
  // (opened again: nothing made again)
  const again = new WsRecords(join(s.dir, "ws-records.db"), () => A);
  again.close();
  s.close();
});

test("a member's batch is kept in one go, read back with the team's rows and their own alone, and told", () => {
  const s = kept(A);
  const told: [string, number][] = [];
  const stop = tellRecords(s.records, (event, data: any) => told.push([event, data.rev]));
  const ana = s.records.batch(WS, "ana@x", { ops: [folder("f1", "  Mine "), folder("t1", "Team", "team"), item("i1", "f1", { kind: "screen", station: S, screen: "main" })] });
  assert.equal(ana.rev, 3);
  assert.deepEqual(ana.rows.map((r) => [r.kind, r.scope, r.owner, r.id, r.body]), [
    ["remote_folder", "personal", "ana@x", "f1", { name: "Mine" }],
    ["remote_folder", "team", "", "t1", { name: "Team" }],
    ["remote_item", "personal", "ana@x", "i1", { folderId: "f1", title: "item i1", target: { kind: "screen", station: S, screen: "main" } }],
  ]);
  assert.deepEqual(told, [["wsRecords", 3]], "one tell a batch");
  s.records.batch(WS, "bo@x", { ops: [folder("f2", "Bo's")] });
  const forBo = s.records.read(WS, "bo@x", ["remote_folder", "remote_item"], null);
  assert.deepEqual(forBo.rows.map((r) => r.id).sort(), ["f2", "t1"], "never Ana's own");
  assert.equal(forBo.viewer, "bo@x");
  const forAna = s.records.read(WS, "ana@x", ["remote_item"], null);
  assert.deepEqual(forAna.rows.map((r) => r.id), ["i1"], "of the kinds asked");
  // Changed since a rev: deletions too, still only what they see.
  s.records.batch(WS, "ana@x", { ops: [{ op: "delete", kind: "remote_item", scope: "personal", id: "i1" }] });
  const since = s.records.read(WS, "ana@x", ["remote_folder", "remote_item"], 4);
  assert.deepEqual(since.rows.map((r) => [r.id, r.deletedAt !== undefined]), [["i1", true]]);
  assert.deepEqual(s.records.read(WS, "bo@x", ["remote_item"], 4).rows, [], "Ana's deletion is not Bo's to hear");
  assert.equal(s.records.read("01HOTHER0000000000000000000", "ana@x", ["remote_folder"], null).rows.length, 0, "workspaces apart");
  stop();
  s.close();
});

test("a personal row is the asker's: the owner is the station's to say, one of another refused", () => {
  const s = kept(A);
  assert.throws(() => s.records.batch(WS, "ana@x", { ops: [{ ...folder("f1", "x"), owner: "bo@x" }] }), (e: any) => e instanceof RecordRefusal && e.code === "station.refused.records.notYours");
  const r = s.records.batch(WS, "ana@x", { ops: [{ ...folder("t9", "x", "team"), owner: "ana@x" }] });
  assert.equal(r.rows[0]!.owner, "", "a team row is no one's");
  s.close();
});

test("bookmarks: a sign-in waiting to end and a terminal's one-time id are never kept; bodies checked whole", () => {
  const s = kept(A);
  const refused = (op: unknown, code: string) =>
    assert.throws(() => s.records.batch(WS, "ana@x", { ops: [op] }), (e: any) => e instanceof RecordRefusal && e.code === `station.refused.records.${code}`, code);
  refused({ ...item("i1", "f1", { kind: "screen", station: S, screen: "main" }), body: { folderId: "f1", title: "x", until_gone: true, target: { kind: "screen", station: S, screen: "m" } } }, "untilGone");
  refused(item("i1", "f1", { kind: "screen", station: S, screen: "main", until_gone: true }, "team"), "untilGone");
  refused(item("i1", "f1", { kind: "terminal", station: S, cwd: "/w", terminal: "term-abc" }, "team"), "termId");
  refused(item("i1", "f1", { kind: "terminal", station: "no/pe", cwd: "/w" }), "badTarget");
  refused(item("i1", "bad id", { kind: "screen", station: S, screen: "m" }), "badFolder");
  refused(folder("f1", "   "), "badName");
  refused(folder("f1", "x".repeat(81)), "badName");
  refused({ ...folder("f1", "x"), body: { name: "x", note: "n".repeat(1001) } }, "badNote");
  refused({ ...folder("f1", "x"), rank: "a-b" }, "badRank");
  refused({ ...folder("f1", "x"), kind: "nope" }, "badKind");
  refused({ ...folder("f1", "x"), scope: "world" }, "badScope");
  refused({ ...folder("bad id", "x") }, "badId");
  assert.throws(() => s.records.batch(WS, "ana@x", { ops: Array.from({ length: WS_RECORDS_BATCH_MOST + 1 }, (_, i) => folder(`f${i}`, "x")) }), (e: any) => e.code === "station.refused.records.tooMany");
  // (nothing of a refused batch kept: checked whole before any is written)
  assert.throws(() => s.records.batch(WS, "ana@x", { ops: [folder("ok", "fine"), folder("bad", "")] }));
  assert.equal(s.records.rev(WS), 0);
  // A bookmark pinned straight under 已固定 keeps empty folderId.
  const pinned = s.records.batch(WS, "ana@x", { ops: [item("i0", "", { kind: "screen", station: S, screen: "m" })] });
  assert.equal(pinned.rows[0]!.body.folderId, "");
  // A terminal bookmark keeps its station and working directory alone.
  const t = s.records.batch(WS, "ana@x", { ops: [item("i2", "f1", { kind: "terminal", station: S, cwd: "/work/app", shell: "zsh" }, "team")] });
  assert.deepEqual(t.rows[0]!.body.target, { kind: "terminal", station: S, cwd: "/work/app" });
  s.close();
});

test("the later write wins whatever order two stations hear them, and a deletion is never brought back", () => {
  const a = kept(A);
  const b = kept(B);
  const row = (at: number, by: string, name: string, deletedAt: number | null = null) =>
    ({ kind: "remote_folder", scope: "team", owner: "", id: "t1", rank: "V", bodyJson: deletedAt === null ? JSON.stringify({ name }) : "{}", updatedAt: at, updatedBy: by, deletedAt });
  const one = row(100, A, "one");
  const two = row(100, B, "two");
  const old = row(90, B, "old");
  assert.equal(a.records.merge(WS, [one, two, old]), 2);
  assert.equal(b.records.merge(WS, [old, two, one]), 2);
  for (const s of [a, b]) assert.deepEqual(s.records.read(WS, "x", ["remote_folder"], null).rows.map((r) => r.body.name), ["two"], "as new, the greater station");
  assert.equal(a.records.merge(WS, [two]), 0, "the same again changes nothing");
  // A deletion here, then a late write from before it arrives.
  const del = a.records.batch(WS, "x", { ops: [{ op: "delete", kind: "remote_folder", scope: "team", id: "t1" }] }).rows[0]!;
  assert.ok(del.deletedAt! >= 101 && del.updatedAt === del.deletedAt);
  assert.equal(a.records.merge(WS, [row(100, "f".repeat(64), "late")]), 0);
  assert.deepEqual(a.records.read(WS, "x", ["remote_folder"], null).rows, []);
  assert.equal(recordWins({ updatedAt: 5, updatedBy: "b" }, { updatedAt: 5, updatedBy: "a" }), true);
  assert.equal(recordWins({ updatedAt: 5, updatedBy: "a" }, { updatedAt: 5, updatedBy: "a" }), false);
  // A malformed row from a peer, or a bookmark it should never have kept, is none.
  assert.equal(recordFromWire({ ...row(5, A, "x"), bodyJson: "{" }), null);
  assert.equal(recordFromWire({ ...row(5, A, "x"), scope: "team", owner: "ana" }), null);
  assert.equal(recordFromWire({ kind: "remote_item", scope: "team", owner: "", id: "i", rank: "", bodyJson: JSON.stringify({ folderId: "f", title: "t", target: { kind: "screen", station: S, screen: "m", until_gone: true } }), updatedAt: 5, updatedBy: A, deletedAt: null }), null);
  a.close();
  b.close();
});

test("a local write is the newest whatever this machine's clock says", () => {
  const s = kept(A);
  s.records.merge(WS, [{ kind: "remote_folder", scope: "team", owner: "", id: "t1", rank: "", bodyJson: JSON.stringify({ name: "future" }), updatedAt: 9e12, updatedBy: B, deletedAt: null }]);
  const r = s.records.batch(WS, "x", { ops: [folder("t1", "now", "team")] }).rows[0]!;
  assert.equal(r.updatedAt, 9e12 + 1);
  assert.equal(r.body.name, "now");
  s.close();
});

test("ranks: one between any two, in order, never ending in 0; two the same give one after", () => {
  const first = rankBetween(null, null);
  assert.equal(first, "V");
  let prev = first;
  for (let i = 0; i < 300; i++) {
    const next = rankBetween(prev, null);
    assert.ok(next > prev && !next.endsWith("0"), `${next} after ${prev}`);
    prev = next;
  }
  let hi = "V";
  for (let i = 0; i < 50; i++) {
    const lo = rankBetween(null, hi);
    assert.ok(lo < hi && lo !== "" && !lo.endsWith("0"));
    hi = lo;
  }
  const between = rankBetween("a", "b");
  assert.ok("a" < between && between < "b");
  const tie = rankBetween("k", "k");
  assert.ok(tie > "k");
  assert.ok(rankBetween("k", "c") > "k", "out of order: after the first");
  const many = ranksBetween("A", "B", 25);
  assert.equal(many.length, 25);
  for (let i = 0; i < many.length; i++) assert.ok((i === 0 ? "A" : many[i - 1]!) < many[i]! && many[i]! < "B");
  assert.ok(Math.max(...many.map((r) => r.length)) <= 4, "spread, not one after another");
});

/// A transport to `other`'s records, as a peer of the workspace asks.
const callTo = (other: WsRecords, asked: string[] = []) => async (_peer: string, ws: string | null, request: any) => {
  asked.push(request.method);
  return answerRecords(other, JSON.parse(JSON.stringify(request)), ws ?? WS);
};

test("two stations brought level by asking: each one's newer rows taken by the other, deletions too", async () => {
  const a = kept(A);
  const b = kept(B);
  a.records.batch(WS, "ana@x", { ops: [folder("f1", "A's"), folder("t1", "A team", "team")] });
  b.records.batch(WS, "bo@x", { ops: [folder("t1", "B team", "team"), folder("f2", "B's")] });
  const asked: string[] = [];
  await levelRecords(a.records, callTo(b.records, asked), B, WS, true);
  assert.deepEqual(asked, ["wsRecords.digest", "wsRecords.get", "wsRecords.put"]);
  for (const s of [a, b]) assert.deepEqual(s.records.digest(WS), a.records.digest(WS));
  assert.equal(a.records.read(WS, "bo@x", ["remote_folder"], null).rows.find((r) => r.id === "f2")!.owner, "bo@x", "Bo's own row kept as his");
  b.records.batch(WS, "ana@x", { ops: [{ op: "delete", kind: "remote_folder", scope: "personal", id: "f1" }] });
  await levelRecords(a.records, callTo(b.records), B, WS, true);
  assert.equal(a.records.read(WS, "ana@x", ["remote_folder"], null).rows.some((r) => r.id === "f1"), false);
  const again: string[] = [];
  await levelRecords(a.records, callTo(b.records, again), B, WS, true);
  assert.deepEqual(again, ["wsRecords.digest"], "level: nothing asked or given");
  a.close();
  b.close();
});

function station(id: string, hub?: MockHub, roster = [A, B]) {
  const data = mkdtempSync(join(tmpdir(), "ws-records-st-"));
  writeState(data, { origin: OURS[0]!, station: id, workspace: WS, workspace_name: "Team", name: id.slice(0, 1), relay_url: OURS[0]!, relay_urls: OURS, grant_keys: { keys: [] }, peers: [], revocations: [] });
  const cloud = new Cloud(data, false);
  applyState(cloud, JSON.stringify({ type: "state", workspace: WS, workspace_name: "Team", name: id.slice(0, 1), origin: OURS[0], relay_url: OURS[0], relay_urls: OURS, peers: roster.map((id) => ({ id, name: id.slice(0, 1) })), revocations: [] }));
  const records = new WsRecords(join(data, "ws-records.db"), () => id);
  const timers = manualTimers();
  let client: HubClient | null = null;
  let bridge: HubSyncBridge | null = null;
  if (hub !== undefined) {
    client = new HubClient({ url: "ws://127.0.0.1/v1/hub/ws", station: id, workspaces: () => hubWorkspaces(cloud), cursorPath: null, dial: hub.dial, after: timers.after });
    bridge = new HubSyncBridge(client, { cloud, chains: personChainsOf(cloud), ways: new Ways(cloud, join(data, "ways.json")), marks: new StationMarks(cloud, join(data, "marks.json")), records, after: timers.after, describe: async () => ({}) });
  }
  return { id, data, cloud, records, client, bridge, timers, close: () => (bridge?.stop(), client?.stop(), records.close(), rmSync(data, { recursive: true, force: true })) };
}

test("followRecords: five peers finish out of order with one digest each", async (t) => {
  const peers = [..."bcdef"].map((c) => c.repeat(64));
  const a = station(A, undefined, [A, ...peers]);
  const asked: string[] = [];
  const replies = new Map<string, () => void>();
  const stop = followRecords(a.records, a.cloud, async (peer, _ws, request: any) => {
    asked.push(peer + ":" + request.method);
    await new Promise<void>((resolve) => replies.set(peer, resolve));
    return { rows: [] };
  }, a.timers.after);
  t.after(() => { stop(); a.close(); });
  for (const index of [2, 0, 4, 1, 3]) {
    const reply = replies.get(peers[index]!);
    assert.ok(reply);
    reply();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(asked.sort(), peers.map((peer) => peer + ":wsRecords.digest"));
});

test("followRecords: a write during a digest needs one more sync", async (t) => {
  const a = station(A);
  const b = kept(B);
  const asked: string[] = [];
  const first = Promise.withResolvers<void>();
  const stop = followRecords(a.records, a.cloud, async (peer, ws, request) => {
    if (asked.length === 0) {
      asked.push((request as any).method);
      await first.promise;
      return { rows: [] };
    }
    return callTo(b.records, asked)(peer, ws, request);
  }, a.timers.after);
  t.after(() => { stop(); a.close(); b.close(); });
  a.records.batch(WS, "ana@x", { ops: [folder("t1", "Team", "team")] });
  assert.deepEqual(asked, ["wsRecords.digest"]);
  first.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(asked, ["wsRecords.digest", "wsRecords.put", "wsRecords.digest"]);
  assert.deepEqual(b.records.digest(WS), a.records.digest(WS));
});

test("followRecords: a change here brings each peer level, one offline tried again after a backoff, one from before let be", async () => {
  const a = station(A);
  const b = station(B);
  let down = true;
  const asked: string[] = [];
  const call = async (peer: string, ws: string | null, request: any) => {
    if (down) throw new Error("unreached");
    return callTo(b.records, asked)(peer, ws, request);
  };
  const stop = followRecords(a.records, a.cloud, call, a.timers.after);
  a.records.batch(WS, "ana@x", { ops: [folder("t1", "Team", "team")] });
  await new Promise((r) => setImmediate(r));
  assert.equal(b.records.rev(WS), 0, "offline");
  down = false;
  a.timers.fire();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(b.records.digest(WS), a.records.digest(WS), "brought level as the retry came");
  stop();
  for (const s of [a, b]) s.close();
  // A station from before, or of another workspace, refuses for good: nothing tried again until rows change.
  for (const refusal of [
    "unknown method wsRecords.digest",
    "session and task key are required (at most 256 / 128 bytes)",
    "unknown wsRecords method",
    "unsupported peer method wsRecords.digest",
    "wsRecords.digest is not open to other workspaces: only reading and writing in the chats shared with them",
  ]) {
    const c = station(A);
    let tries = 0;
    const stopC = followRecords(c.records, c.cloud, async () => (tries++, Promise.reject(new Error(refusal))), c.timers.after);
    await new Promise((r) => setImmediate(r));
    c.timers.fire();
    await new Promise((r) => setImmediate(r));
    assert.equal(tries, 1, refusal);
    stopC();
    c.close();
  }
});

test("through a hub that keeps records: one station's batch reaches the other by the hub's state alone", async () => {
  const hub = new MockHub();
  hub.records = true;
  const a = station(A, hub);
  const b = station(B, hub);
  for (const s of [a, b]) {
    s.bridge!.start();
    s.client!.start();
  }
  await settle(hub);
  assert.equal(a.client!.carriesRecords(WS), true);
  a.records.batch(WS, "ana@x", { ops: [folder("t1", "Team", "team"), folder("f1", "Mine")] });
  await settle(hub);
  assert.deepEqual(b.records.digest(WS), a.records.digest(WS));
  assert.equal(a.bridge!.mirror.puts.get("records"), 2, "one state.put a row");
  a.records.batch(WS, "lin@example.com", { ops: stationRows("team", 1) });
  await settle(hub);
  assert.deepEqual(b.records.digest(WS), a.records.digest(WS));
  assert.equal(b.records.read(WS, "lin@example.com", ["station_item"], null).rows.length, 1);
  b.records.batch(WS, "bo@x", { ops: [{ op: "delete", kind: "remote_folder", scope: "team", id: "t1" }] });
  await settle(hub);
  assert.deepEqual(a.records.read(WS, "ana@x", ["remote_folder"], null).rows.map((r) => r.id), ["f1"]);
  for (const s of [a, b]) s.close();
});

test("through a hub from before: no records state asked of it, the stations left to ask each other", async () => {
  const hub = new MockHub();
  const a = station(A, hub);
  a.bridge!.start();
  a.client!.start();
  await settle(hub);
  assert.equal(a.client!.connected(), true);
  assert.equal(a.client!.carriesRecords(WS), false);
  a.records.batch(WS, "ana@x", { ops: [folder("t1", "Team", "team")] });
  await settle(hub);
  assert.equal(a.bridge!.mirror.puts.get("records") ?? 0, 0);
  assert.equal(a.bridge!.mirror.knows(WS), true, "the rest of its state read as before");
  a.close();
});

test("routes: read-only refused writes, a bad batch said with its code, the rest answered", () => {
  const s = kept(A);
  const viewer = (role: string) => ({ sub: "S1", email: "Ana@X", role, workspace: WS });
  const body = (v: unknown) => Buffer.from(JSON.stringify(v));
  assert.equal(recordsRoute(s.records, "GET", "/sessions", [], Buffer.alloc(0), viewer("member"), WS), null);
  const [status, said] = recordsRoute(s.records, "POST", "/ws-records/batch", [], body({ ops: [folder("f1", "Mine")] }), viewer("member"), WS) as [number, any];
  assert.equal(status, 200);
  assert.equal(said.rows[0].owner, "ana@x", "the email, lowercased");
  assert.deepEqual(recordsRoute(s.records, "POST", "/ws-records/batch", [], body({ ops: [] }), viewer("viewer"), WS)![0], 403);
  assert.equal((recordsRoute(s.records, "POST", "/ws-records/batch", [], body({ ops: [folder("f1", "")] }), viewer("member"), WS)![1] as any).code, "station.refused.records.badName");
  const [, read] = recordsRoute(s.records, "GET", "/ws-records", [["kinds", "remote_folder"], ["sinceRev", "0"]], Buffer.alloc(0), viewer("viewer"), WS) as [number, any];
  assert.equal(read.rows.length, 1);
  assert.equal(recordsRoute(s.records, "GET", "/ws-records", [["sinceRev", "x"]], Buffer.alloc(0), viewer("viewer"), WS)![0], 400);
  const [, plan] = recordsRoute(s.records, "POST", "/ws-records/organize-remote", [], body({ folders: [], items: [{ key: "k", title: "t", station: S, targetKind: "screen" }] }), viewer("member"), WS) as [number, any];
  assert.equal(plan.newFolders.length, 1);
  s.close();
});

test("organizing by rules: into personal folders named as the items, else one new personal folder a station; a team one only beside", () => {
  const input = organizeInput({
    folders: [{ id: "p1", scope: "personal", name: "Studio" }, { id: "t1", scope: "team", name: "build-box" }, { id: "bad", scope: "world", name: "x" }],
    items: [
      { key: "1", title: "Desk", station: S, stationName: "Studio", targetKind: "screen", screen: "main" },
      { key: "2", title: "Shell", station: A, stationName: "build-box", targetKind: "terminal", cwd: "/w/app" },
      { key: "3", title: "Shell 2", station: A, stationName: "build-box", targetKind: "terminal", cwd: "/w/lib" },
      { key: "4", title: "Desk", station: B, targetKind: "screen" },
      { key: "4", title: "dup", station: B, targetKind: "screen" },
      { key: "5", title: "Mixed", station: B, targetKind: "terminal", cwd: "/x" },
    ],
  });
  assert.equal(input.folders.length, 2);
  assert.equal(input.items.length, 5);
  const plan = organizeByRules(input);
  assert.deepEqual(plan, {
    newFolders: [{ tempId: "new-1", scope: "personal", name: "build-box 终端" }, { tempId: "new-2", scope: "personal", name: `机器 ${B.slice(0, 6)}` }],
    moves: [
      { key: "1", folderId: "p1" },
      { key: "2", newFolderTempId: "new-1", teamFolderId: "t1" },
      { key: "3", newFolderTempId: "new-1", teamFolderId: "t1" },
      { key: "4", newFolderTempId: "new-2" },
      { key: "5", newFolderTempId: "new-2" },
    ],
  });
  assert.deepEqual(organizeByRules({ ...input, lang: "en" }).newFolders.map((f) => f.name), ["build-box Terminals", `Station ${B.slice(0, 6)}`]);
  assert.deepEqual(organizeByRules(input), plan, "the same each time");
  // Another's plan, kept only as far as it holds.
  const cleaned = organizeCleaned({ newFolders: [{ tempId: "x", scope: "team", name: "T" }], moves: [{ key: "1", folderId: "t1" }, { key: "nope", folderId: "p1" }, { key: "2", newFolderTempId: "x" }, { key: "3", folderId: "zzz" }] }, input);
  assert.deepEqual(cleaned, { newFolders: [{ tempId: "x", scope: "personal", name: "T" }], moves: [{ key: "1", teamFolderId: "t1" }, { key: "2", newFolderTempId: "x" }] });
});

test("organizing: clips long names before deduplicating and never splits UTF-16 surrogate pairs", () => {
  const noLoneSurrogate = (s: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

  // 1. Long stationName (75 chars) + " Terminals" clips to 80 chars: two stations share one new folder, and re-running reuses it.
  const long75 = "m".repeat(75);
  const twoLong = organizeByRules(organizeInput({
    lang: "en",
    folders: [],
    items: [
      { key: "k1", title: "sh1", station: A, stationName: long75, targetKind: "terminal", cwd: "/a" },
      { key: "k2", title: "sh2", station: B, stationName: long75, targetKind: "terminal", cwd: "/b" },
    ],
  }));
  assert.equal(twoLong.newFolders.length, 1, "two stations with the same 75-char name must share one new folder");
  assert.equal(twoLong.newFolders[0]!.name, `${long75} Term`);
  assert.deepEqual(twoLong.moves.map((m) => m.newFolderTempId), ["new-1", "new-1"]);

  const rerun = organizeByRules(organizeInput({
    lang: "en",
    folders: [{ id: "f-long", scope: "personal", name: twoLong.newFolders[0]!.name }],
    items: [{ key: "k1", title: "sh1", station: A, stationName: long75, targetKind: "terminal", cwd: "/a" }],
  }));
  assert.equal(rerun.newFolders.length, 0, "re-running organizeByRules must reuse the existing clipped 80-char folder");
  assert.deepEqual(rerun.moves, [{ key: "k1", folderId: "f-long" }]);

  // 2. 79-char stationName + " Desktops" clips at the space (index 79) and trims cleanly to match recordBody.
  const long79 = "d".repeat(79);
  const spaceClip = organizeByRules(organizeInput({
    lang: "en",
    folders: [],
    items: [{ key: "k3", title: "desk", station: A, stationName: long79, targetKind: "screen", screen: "main" }],
  }));
  assert.equal(spaceClip.newFolders.length, 1);
  assert.equal(spaceClip.newFolders[0]!.name, long79);
  assert.equal(recordBody("remote_folder", "personal", { name: spaceClip.newFolders[0]!.name }).name, spaceClip.newFolders[0]!.name);

  // 3. Surrogate pairs (emoji) straddling truncation boundaries stay intact across organizeInput, organizeByRules, and organizeCleaned,
  // and trailing spaces exposed by clipping are trimmed cleanly.
  const emojiAt80 = "a".repeat(79) + "🚀";
  const emojiAt160 = "b".repeat(159) + "🚀";
  const emojiAt1000 = "c".repeat(999) + "🚀";
  const spaceAfterClip = `${long79} extra`;
  const parsed = organizeInput({
    lang: "en",
    folders: [
      { id: "f1", scope: "personal", name: emojiAt80 },
      { id: "f2", scope: "personal", name: spaceAfterClip },
    ],
    items: [{ key: "e1", title: emojiAt160, station: A, stationName: emojiAt80, targetKind: "screen", screen: "main" }],
  });
  assert.equal(parsed.folders[0]!.name, "a".repeat(79));
  assert.equal(parsed.folders[1]!.name, long79);
  assert.equal(parsed.items[0]!.title, "b".repeat(159));
  assert.equal(parsed.items[0]!.stationName, "a".repeat(79));
  assert.ok(noLoneSurrogate(parsed.folders[0]!.name) && noLoneSurrogate(parsed.items[0]!.title) && noLoneSurrogate(parsed.items[0]!.stationName!));

  const emojiPlan = organizeByRules({
    lang: "en",
    folders: [],
    items: [{ key: "e2", title: "desk", station: A, stationName: "a".repeat(78) + "🚀", targetKind: "screen", screen: "main" }],
  });
  assert.equal(emojiPlan.newFolders[0]!.name, "a".repeat(78) + "🚀");
  assert.ok(noLoneSurrogate(emojiPlan.newFolders[0]!.name));

  const cleaned = organizeCleaned(
    {
      newFolders: [
        { tempId: "t1", scope: "personal", name: emojiAt80, note: emojiAt1000 },
        { tempId: "t2", scope: "personal", name: spaceAfterClip },
      ],
      moves: [{ key: "e1", newFolderTempId: "t1" }],
    },
    parsed,
  )!;
  assert.equal(cleaned.newFolders[0]!.name, "a".repeat(79));
  assert.equal(cleaned.newFolders[0]!.note, "c".repeat(999));
  assert.equal(cleaned.newFolders[1]!.name, long79);
  assert.ok(noLoneSurrogate(cleaned.newFolders[0]!.name) && noLoneSurrogate(cleaned.newFolders[0]!.note!));
});

test("one file, two engines: a row written through another connection is read and merged as kept", () => {
  const s = kept(A);
  assert.equal(s.records.rev(WS), 0, "the file made as it is first read");
  const other = new DatabaseSync(join(s.dir, "ws-records.db"), { timeout: 5000 });
  other.prepare("INSERT INTO ws_records (ws, kind, scope, owner, id, rank, body_json, updated_at, updated_by, rev, deleted_at) VALUES (?, 'remote_folder', 'team', '', 't1', 'V', ?, 5, ?, 1, NULL)").run(WS, JSON.stringify({ name: "Theirs" }), B);
  other.close();
  assert.equal(s.records.rev(WS), 1);
  assert.equal(s.records.batch(WS, "x", { ops: [folder("t2", "Ours", "team")] }).rev, 2, "counted on from what the other wrote");
  s.close();
});

test("a page of changes cut at the limit says its last row's rev, so nothing past it is skipped", () => {
  const s = kept(A);
  const rows = Array.from({ length: 5001 }, (_, i) => ({ kind: "remote_folder", scope: "team", owner: "", id: `t${i}`, rank: "", bodyJson: JSON.stringify({ name: `n${i}` }), updatedAt: 10 + i, updatedBy: B, deletedAt: null }));
  assert.equal(s.records.merge(WS, rows), 5001);
  const page = s.records.read(WS, "x", ["remote_folder"], 0);
  assert.equal(page.rows.length, 5000);
  assert.equal(page.rev, 5000, "the page's last, not the workspace's 5001");
  const rest = s.records.read(WS, "x", ["remote_folder"], page.rev);
  assert.deepEqual([rest.rev, rest.rows.map((r) => r.id)], [5001, ["t5000"]]);
  // A station id as tests and fixtures say one.
  const t = s.records.batch(WS, "x", { ops: [item("i9", "f1", { kind: "screen", station: "st1", screen: "m" })] });
  assert.equal((t.rows[0]!.body.target as { station: string }).station, "st1");
  s.close();
});

test("two stations brought level past what one answer carries (200 KiB): asked and given a part at a time till all are", async () => {
  const a = kept(A);
  const b = kept(B);
  const big = (station: string, prefix: string) => Array.from({ length: 400 }, (_, i) => ({
    kind: "remote_item", scope: "team", owner: "", id: `${prefix}${i}`, rank: "", updatedAt: 10 + i, updatedBy: station, deletedAt: null,
    bodyJson: JSON.stringify({ folderId: "f1", title: `item ${i}`, target: { kind: "terminal", station: S, cwd: `/w/${"x".repeat(1000)}/${i}` } }),
  }));
  assert.equal(a.records.merge(WS, big(A, "a")), 400);
  assert.equal(b.records.merge(WS, big(B, "b")), 400);
  const asked: string[] = [];
  await levelRecords(a.records, callTo(b.records, asked), B, WS, true);
  assert.ok(asked.filter((m) => m === "wsRecords.get").length >= 2, `asked in parts: ${asked.join(",")}`);
  assert.ok(asked.filter((m) => m === "wsRecords.put").length >= 2, `given in parts: ${asked.join(",")}`);
  assert.equal(a.records.digest(WS).length, 800);
  assert.deepEqual(b.records.digest(WS), a.records.digest(WS));
  a.close();
  b.close();
});

test("a file that cannot be opened is refused its reads and writes alone: made lazily, the mesh's syncs go on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-records-bad-"));
  // (its directory a file: nothing can be made there)
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(dir, "mesh"), "");
  const records = new WsRecords(join(dir, "mesh", "ws-records.db"), () => A);
  assert.throws(() => records.rev(WS));
  const s = station(B);
  const stop = followRecords(records, s.cloud, async () => ({}), s.timers.after);
  stop();
  s.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a page cut at its limit says more, of changes its last row's rev, whatever of it the asker may see; the rest says none", () => {
  const s = kept(A);
  const put = s.records.db.prepare("INSERT INTO ws_records (ws, kind, scope, owner, id, rank, body_json, updated_at, updated_by, rev, deleted_at) VALUES (?, 'remote_folder', ?, ?, ?, 'V', '{\"name\":\"n\"}', 5, 'zz', ?, NULL)");
  // (a page's worth of another member's own rows, then two of the team's)
  for (let i = 0; i < WS_RECORDS_READ_MOST; i++) put.run(WS, "personal", "bo@x", `b${i}`, i + 1);
  put.run(WS, "team", "", "t1", WS_RECORDS_READ_MOST + 1);
  put.run(WS, "team", "", "t2", WS_RECORDS_READ_MOST + 2);
  const first = s.records.read(WS, "ana@x", ["remote_folder"], 0);
  assert.deepEqual([first.rows.length, first.more, first.rev], [0, true, WS_RECORDS_READ_MOST], "none seen, more, its last rev");
  const rest = s.records.read(WS, "ana@x", ["remote_folder"], first.rev);
  assert.deepEqual([rest.rows.map((r) => r.id).sort(), rest.more], [["t1", "t2"], false], "the rest, more: false");
  assert.equal(s.records.read(WS, "bo@x", ["remote_folder"], null).more, true, "a first read cut says more");
  s.close();
});

const stationRows = (scope: "team" | "personal", n: number) => [
  { op: "upsert", kind: "station_folder", scope, id: "sf", rank: "V", body: { icon: " 🚀 ", name: " GPU ", note: " fast " } },
  ...Array.from({ length: n }, (_, i) => ({ op: "upsert", kind: "station_item", scope, id: `i${i}`, rank: "W", body: { station: `exec-${i}`, folderId: "sf" } })),
];

test("station records have canonical bodies and UTF-16 limits shared with Pion", () => {
  for (const [kind, body, bodyJson] of [
    ["station_folder", { icon: " 🚀 ", name: " GPU ", note: " fast " }, '{"name":"GPU","note":"fast","icon":"🚀"}'],
    ["station_item", { station: "exec-0", folderId: "sf" }, '{"folderId":"sf","station":"exec-0"}'],
  ] as const) {
    assert.equal(JSON.stringify(recordBody(kind, "team", body)), bodyJson);
    const wire = { kind, scope: "team", owner: "", id: "t1", rank: "V", bodyJson, updatedAt: 5, updatedBy: "a", deletedAt: null };
    assert.deepEqual(recordFromWire(wire), wire);
    assert.equal(recordFromWire({ ...wire, bodyJson: JSON.stringify(body) }), null);
  }
  assert.deepEqual(recordBody("station_folder", "team", { name: "a", icon: " ", note: "" }), { name: "a" });
  for (const [key, n] of [["name", 80], ["note", 200], ["icon", 32]] as const) {
    const text = "🚀".repeat(n / 2);
    assert.equal(recordBody("station_folder", "team", { name: "a", [key]: text })[key], text);
    for (const value of [text + "x", 1, null]) {
      assert.throws(() => recordBody("station_folder", "team", { name: "a", [key]: value }), { code: "station.refused.records.badBody" });
    }
  }
  for (const key of ["folderId", "station"]) for (const value of ["", "ws/st", "a".repeat(129), null]) {
    assert.throws(() => recordBody("station_item", "personal", { station: "a", folderId: "sf", [key]: value }), { code: "station.refused.records.badBody" });
  }
});

test("320 stations move across scopes, dissolve and return in one batch each", async (t) => {
  const a = kept(A);
  const b = kept(B);
  t.after(() => { a.close(); b.close(); });
  const who = "lin@example.com";
  const team = stationRows("team", 320);
  const mine = stationRows("personal", 320);
  const remove = (rows: typeof team) => rows.map(({ kind, scope, id }) => ({ op: "delete", kind, scope, id }));
  const read = (viewer: string) => a.records.read(WS, viewer, ["station_folder", "station_item"], null).rows;
  a.records.batch(WS, who, { ops: team });
  await levelRecords(a.records, callTo(b.records), B, WS, true);
  assert.equal(read("sam@example.com").length, 321);
  const move = [...remove(team), ...mine];
  assert.throws(() => a.records.batch(WS, who, { ops: [...move, { ...mine[0], body: { name: " " } }] }));
  assert.equal(read("sam@example.com").length, 321);
  assert.equal(a.records.batch(WS, who, { ops: move }).rows.length, 642);
  assert.equal(read("sam@example.com").length, 0);
  assert.equal(read(who).length, 321);
  a.records.batch(WS, who, { ops: remove(mine) });
  await levelRecords(a.records, callTo(b.records), B, WS, true);
  assert.equal(read(who).length, 0);
  assert.deepEqual(b.records.digest(WS), a.records.digest(WS));
  a.records.batch(WS, who, { ops: mine });
  assert.equal(read(who).length, 321);
});
