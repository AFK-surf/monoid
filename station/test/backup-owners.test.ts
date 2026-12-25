// Whose each backup target is (replica/backup-config.ts `WorkspaceBackups`): a workspace's chats go to its own targets
// alone, what lay in another's from when every workspace's went to each is brought back whole, and a target others are
// still read from stays readable until then.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { routes } from "../src/api/routes/copies.ts";
import { applyBackupUpdate, buildBackupView, readBackupConfig, settleBackups, stoppedAt } from "../src/replica/backup-config.ts";
import { Cloud, type CloudState, joinedPendingPath, writeState } from "../src/cloud/state.ts";
import { backupStanding } from "../src/replica/backup-standing.ts";
import { deleteRoutes, deleteTargetScope } from "../src/replica/catalog-access.ts";
import { CloudArchive, DAY_MS, HOME_AGAIN_MS } from "../src/replica/cloud-archive.ts";
import { retireStaleLive } from "../src/replica/live-retire-former.ts";
import { cloudAway, cloudHasOf, cloudPinnedWs } from "../src/store/cloud-archive.ts";
import { Store } from "../src/store/store.ts";
import { Bucket, ORIGIN, targetConfig } from "./cloud-archive-fakes.ts";
import { WS, WS2, world } from "./lock-moved-world.ts";

// (nothing listens there: a request that would leave this process fails)
const OLD = { ...targetConfig().backup.s3[0]!, endpoint: "http://127.0.0.1:1" };
const own = (id: string, bucket: string) => ({ ...OLD, id, bucket });
type Raw = Record<string, any>;

const standing = (o: Partial<Parameters<typeof settleBackups>[1]> = {}) =>
  ({ home: "home", joined: ["home", "other"], now: 100, wrote: () => [], holds: () => false, owed: () => false, ...o });
const ids = (raw: Raw, home = "home") => readBackupConfig(raw, home).s3.map((t) => [t.id, t.ws, t.legacy]);

test("a target from before is the home workspace's, and stays its when another becomes the home one", () => {
  const raw: Raw = { backup: { s3: [OLD, { id: "later", kind: "another" }] } };
  assert.deepEqual(ids(raw), [["r2", "home", true]]);
  assert.equal(settleBackups(raw, standing()), true);
  assert.deepEqual(raw.workspaceBackups.owners, { r2: "home", later: "home" });
  assert.equal(settleBackups(raw, standing({ now: 200 })), false, "written once");
  assert.deepEqual(ids(raw, "other"), [["r2", "home", true]]);
  assert.equal(settleBackups(raw, standing({ home: "other" })), false);
  assert.deepEqual(ids(raw, "other"), [["r2", "home", true]]);
});

test("a workspace's own targets are kept where a station from before does not read them, and every save keeps the others'", () => {
  const raw: Raw = { backup: { s3: [OLD] } };
  settleBackups(raw, standing());
  const before = structuredClone(raw);
  const save = (change: unknown, ws: string) => {
    const { backup, workspaceBackups } = applyBackupUpdate(raw, change, ws, "home");
    Object.assign(raw, { backup, workspaceBackups });
  };
  save({ s3: [own("theirs", "second")] }, "other");
  assert.deepEqual(raw.backup.s3, applyBackupUpdate(before, {}, "home", "home").backup.s3, "no target of another workspace there");
  assert.deepEqual(ids(raw), [["r2", "home", true], ["theirs", "other", false]]);
  // (what a station from before writes: `backup` alone, the rest left as it is)
  raw.backup = { ...raw.backup, uploadMbps: 3 };
  assert.deepEqual(ids(raw), [["r2", "home", true], ["theirs", "other", false]]);
  save({ s3: [{ ...OLD, name: "Renamed" }, own("mine", "third")] }, "home");
  assert.deepEqual(new Map(ids(raw).map(([id, ws]) => [id, ws])), new Map([["r2", "home"], ["theirs", "other"], ["mine", "home"]]));
  save({ s3: [] }, "other");
  assert.deepEqual(ids(raw), [["r2", "home", true], ["mine", "home", false]]);
  save({ s3: [] }, "home");
  assert.deepEqual(raw.backup.s3, []);
  assert.equal(raw.workspaceBackups, undefined);
  assert.throws(() => applyBackupUpdate(before, { s3: [own("r2", "second")] }, "other", "home"), /duplicate s3 target id: r2/);
});

test("when a workspace's chats stopped going to another's target is written once, and not for one with its own", () => {
  const raw: Raw = { backup: { s3: [OLD] } };
  settleBackups(raw, standing({ joined: ["home", "other", "never"], wrote: () => ["home", "other"] }));
  assert.deepEqual([stoppedAt(raw, "home"), stoppedAt(raw, "other"), stoppedAt(raw, "never")], [null, 100, null]);
  assert.equal(settleBackups(raw, standing({ now: 900, wrote: () => ["home", "other"] })), false);
  assert.equal(stoppedAt(raw, "other"), 100);
  const saved = applyBackupUpdate(raw, { s3: [own("theirs", "second")] }, "other", "home");
  assert.equal(stoppedAt(saved, "other"), 100, "a save keeps it, so it is not told again");
  const fresh: Raw = { backup: { s3: [OLD] }, workspaceBackups: { s3: { other: [own("theirs", "second")] } } };
  settleBackups(fresh, standing({ wrote: () => ["home", "other"] }));
  assert.equal(stoppedAt(fresh, "other"), null);
});

test("the targets of a workspace this station left stay while its chats are here or something of others is in them, then go with their keys", () => {
  const raw: Raw = { backup: { s3: [OLD, { id: "brk", kind: "broker" }] }, workspaceBackups: { s3: { left: [own("theirs", "second")] } } };
  settleBackups(raw, standing({ home: "left", joined: ["left", "other"] }));
  const away = { home: "other", joined: ["other"] };
  for (const kept of [{ holds: (ws: string) => ws === "left" }]) {
    settleBackups(raw, standing({ ...away, ...kept }));
    assert.deepEqual(ids(raw, "other").map(([id]) => id), ["r2", "theirs"]);
  }
  settleBackups(raw, standing({ ...away, owed: () => true }));
  assert.deepEqual(ids(raw, "other").map(([id]) => id), ["r2"], "something of another workspace is there yet");
  settleBackups(raw, standing(away));
  assert.deepEqual(raw.backup.s3, [{ id: "brk", kind: "broker" }], "one this build does not read is left alone");
  assert.ok(!JSON.stringify(raw).includes(OLD.encryptionKey));
});

/// A station in two workspaces: `ws` (its home one, whose target `r2` was every workspace's) and `other`.
function station(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), "backup-owners-"));
  let store = Store.open(join(dataDir, "stillfail.db"));
  t.after(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const bucket = new Bucket();
  const raw: Raw = { backup: { s3: [OLD] } };
  let now = 3 * DAY_MS;
  /// Whose the target is taken for: any workspace's, as a station from before took it, or (null) as it is written.
  let as: string | null = null;
  let joined = ["ws", "other"];
  const home = () => joined[0]!;
  let disk = { free: 1e12, total: 2e12 };
  let changes = 0;
  const copies = (key: string) => join(dataDir, `${key}.jsonl`);
  const backup = () => {
    const cfg = readBackupConfig(raw, home());
    return as === null ? cfg : { ...cfg, s3: cfg.s3.map((x) => ({ ...x, ws: as })) };
  };
  const start = () => {
    store.cloudDeleteRoutes = () => deleteRoutes(readBackupConfig(raw, home()), ORIGIN, [], home());
    return new CloudArchive({
      store, config: () => ({ dataDir, profiles: [] }), backup, home, joined: () => joined, now: () => now,
      origin: () => ORIGIN, transcriptCopy: copies, client: (x) => bucket.client(x), disk: async () => disk, changed: () => { changes++; },
    });
  };
  let cloud = start();
  let n = 0;
  const add = (ws: string) => {
    const key = `chat-${++n}`;
    const workspace = join(dataDir, "sessions", "thread", key, "workspace");
    mkdirSync(join(workspace, "uploads"), { recursive: true });
    store.db.prepare("INSERT INTO sessions (key,connect,scope,runtime,profile,token,workspace,created_at,last_active_at,archived_at,ws) VALUES (?,'stillfail','thread','claude','p1',?,?,1,2,3,?)")
      .run(key, `token-${key}`, workspace, ws);
    store.db.prepare("INSERT INTO threads (id,surface,channel,thread_ts,created_at) VALUES (?,'stillfail','CHAT',?,1)").run(n, key);
    store.db.prepare("INSERT INTO thread_sessions (thread,session,connect,joined_at) VALUES (?,?,'stillfail',1)").run(n, key);
    const entry = store.db.prepare("INSERT INTO entries (thread,n,kind,ts,author_kind,author,text,at) VALUES (?,?,'message',?,'person','lin@example.com',?,2)");
    for (const i of [1, 2]) entry.run(n, i, `${key}-${i}`, `${key} body ${i}`);
    const history = `${JSON.stringify({ message: key, text: "a small history".repeat(60) })}\n`;
    writeFileSync(copies(key), history);
    const file = join(workspace, "uploads", "shared.txt");
    writeFileSync(file, `of ${key}`);
    return { key, thread: n, history, file };
  };
  return {
    raw, bucket, add, copies, backup,
    get store() { return store; }, get cloud() { return cloud; }, get changes() { return changes; },
    now: () => now, advance: (ms: number) => { now += ms; },
    disk: (free: number) => { disk = { free, total: 1e9 }; }, leave: (ws: string) => { joined = joined.filter((x) => x !== ws); },
    /// What module.ts `settle` does.
    settle: () => settleBackups(raw, backupStanding({ home, joinedWorkspaces: () => joined }, store.db, backup, now)!),
    takenFor: (ws: string | null) => { as = ws; },
    reopen: () => { store.close(); store = Store.open(join(dataDir, "stillfail.db")); cloud = start(); },
  };
}

/// Chats of both workspaces let go to the home one's target by a station from before, then this build taking over.
async function shared(t: TestContext, others: number) {
  const s = station(t);
  const mine = s.add("ws");
  const theirs = Array.from({ length: others }, () => s.add("other"));
  for (const c of [mine, ...theirs]) {
    s.takenFor(c === mine ? "ws" : "other");
    await s.cloud.seal(c.key, "r2");
    assert.ok(await s.cloud.evictNow(c.key));
    assert.ok(!existsSync(c.file) && !existsSync(s.copies(c.key)));
  }
  s.takenFor(null);
  s.reopen();
  return { ...s, get store() { return s.store; }, get cloud() { return s.cloud; }, get changes() { return s.changes; }, mine, theirs };
}

const whole = (s: ReturnType<typeof station>, c: ReturnType<ReturnType<typeof station>["add"]>) => {
  assert.equal(readFileSync(c.file, "utf8"), `of ${c.key}`);
  assert.equal(readFileSync(s.copies(c.key), "utf8"), c.history);
  assert.equal(s.store.db.prepare("SELECT COUNT(*) n FROM entries WHERE thread=?").get(c.thread)!.n, 2);
  assert.ok(!s.store.cloudConversation(c.key).evicted);
};

test("a workspace's chats go to its own target alone, and none of another's", async (t) => {
  const s = station(t);
  const [mine, theirs] = [s.add("ws"), s.add("other")];
  assert.deepEqual(await s.cloud.upkeep(s.now()), { sealed: 1, evicted: 0 });
  assert.equal(s.store.cloudReceipts(mine.key).length, 1);
  assert.equal(s.store.cloudReceipts(theirs.key).length, 0);
  assert.deepEqual(cloudPinnedWs(s.store.db, deleteTargetScope(s.backup().s3[0]!)), ["ws"]);
  await assert.rejects(s.cloud.seal(theirs.key, "r2"), /No archive target/);
  assert.equal(await s.cloud.evictNow(theirs.key), false);
  const kept = s.bucket.objects.size;
  s.raw.workspaceBackups = { s3: { other: [own("theirs", "second")] } };
  assert.deepEqual(await s.cloud.upkeep(s.now()), { sealed: 1, evicted: 0 });
  assert.deepEqual(s.store.cloudReceipts(theirs.key).map((r) => r.targetId), ["theirs"]);
  assert.equal(s.bucket.objects.size, kept);
  assert.ok(s.bucket.objectsFor("second").size > 0);
  // A workspace this station left: nothing more goes to its own target, which stays readable.
  const late = s.add("other");
  s.leave("other");
  assert.deepEqual(await s.cloud.upkeep(s.now()), { sealed: 0, evicted: 0 });
  assert.equal(s.store.cloudReceipts(late.key).length, 0);
});

test("what lies in another workspace's target comes back whole, goes on after a failure and a restart, and is counted", async (t) => {
  const s = await shared(t, 3);
  s.cloud.recountAway();
  assert.deepEqual(s.cloud.away("other"), { left: 3 });
  assert.equal(s.cloud.away("ws"), null);
  assert.equal(s.cloud.othersHeld("r2"), 3);
  const view = buildBackupView(readBackupConfig(s.raw, "ws"), [], () => ({ to: 0, at: null, error: null, reason: null }), "ws", (x) => s.cloud.othersHeld(x.id));
  assert.equal(view.s3[0]!.othersHeld, 3);
  assert.ok(s.theirs.every((c) => !JSON.stringify(view).includes(c.key)) && !JSON.stringify(view).includes(`"other"`));
  // Bytes that are not those sealed: nothing of it is taken for back, and the rest of the round goes on.
  const good = new Map(s.bucket.objects);
  for (const [k, v] of good) if (k.includes("/objects/")) s.bucket.objects.set(k, Buffer.from(v.map((b, i) => (i === v.length >> 1 ? b ^ 1 : b))));
  assert.equal((await s.cloud.upkeep(s.now())).returned, undefined);
  assert.deepEqual(s.cloud.away("other"), { left: 3 });
  assert.ok(s.theirs.every((c) => s.store.cloudConversation(c.key).evicted && !existsSync(s.copies(c.key))));
  for (const [k, v] of good) s.bucket.objects.set(k, v);
  assert.equal((await s.cloud.upkeep(s.now())).returned, undefined, "not tried again before its time");
  // One came back, then the station stopped: the next one goes on with the rest.
  await s.cloud.bringBack(s.theirs[0]!.key);
  s.reopen();
  s.cloud.recountAway();
  assert.deepEqual(s.cloud.away("other"), { left: 2 });
  assert.equal((await s.cloud.upkeep(s.now())).returned, 2);
  for (const c of s.theirs) whole(s, c);
  assert.equal(s.cloud.away("other"), null);
  assert.equal(s.cloud.othersHeld("r2"), 0);
  assert.ok(s.store.cloudConversation(s.mine.key).evicted, "the owner's own stay where they are");
  assert.equal((await s.cloud.upkeep(s.now())).returned, undefined);
  // Read by its workspace yet, but let go there no more.
  s.advance(30 * DAY_MS);
  await s.cloud.upkeep(s.now());
  for (const c of s.theirs) whole(s, c);
});

test("nothing comes back to a disk without the room, and how much it lacks is said", async (t) => {
  const s = await shared(t, 2);
  s.disk(0);
  assert.equal((await s.cloud.upkeep(s.now())).returned, undefined);
  const said = s.cloud.away("other")!;
  assert.equal(said.left, 2);
  assert.ok(said.short! > 0);
  assert.ok(s.changes > 0);
  assert.ok(s.theirs.every((c) => !existsSync(s.copies(c.key))));
  s.disk(1e9);
  s.advance(HOME_AGAIN_MS);
  assert.equal((await s.cloud.upkeep(s.now())).returned, 2);
  assert.equal(s.cloud.away("other"), null);
});

test("a chat deleted after its workspace stopped backing up is deleted in the other's target too", async (t) => {
  const s = await shared(t, 1);
  const c = s.theirs[0]!;
  await s.cloud.bringBack(c.key);
  s.store.deleteSession(c.key);
  const queued = s.store.cloudDeleteQueueList();
  assert.deepEqual(queued.map((i) => [i.ws, i.targetId]), [["other", "r2"]]);
  assert.ok(cloudHasOf(s.store.db, "other", false), "a deletion waits: the target is not let go");
  assert.equal(await s.cloud.drainDeleteQueue(), 1);
  assert.ok(!cloudHasOf(s.store.db, "other", false));
  assert.ok(cloudHasOf(s.store.db, "ws", true));
});

test("the target others are read from is not removed, moved or signed otherwise until they are back; its owner is told how many", async (t) => {
  const s = await shared(t, 2);
  const route = routes({
    copies: { configChanged() {}, backupView: () => ({ s3: [] }) } as any, retire: {} as any, starts: false, home: () => "ws",
    config: { raw: () => s.raw, updateSoon: async (apply: (raw: Raw) => void) => {
      const next = structuredClone(s.raw);
      apply(next);
      for (const key of Object.keys(s.raw)) delete s.raw[key];
      Object.assign(s.raw, next);
    } } as any,
    cloudStranded: (change, not) => s.store.cloudStranded(change, not),
  }).find((r) => r.method === "PUT" && r.pattern.test("/copies/settings"))!;
  const save = async (s3: unknown[], ws = "ws") => {
    const r = await route.handle({ body: Buffer.from(JSON.stringify({ s3 })), viewer: { workspace: ws, role: "owner" }, lang: "en" } as any, null as any);
    return { status: r.status, code: JSON.parse(r.body.toString()).errorCode };
  };
  const held = (n: number) => ({ status: 409, code: { key: "station.refused.copies.archiveHeldOthers", args: { n } } });
  // (its own chat there first: that one is the owner's to show again)
  assert.equal((await save([])).code.key, "station.refused.copies.archiveHeld");
  await s.cloud.bringBack(s.mine.key);
  const was = structuredClone(s.raw);
  for (const change of [[], [{ ...OLD, bucket: "elsewhere" }], [{ ...OLD, prefix: "elsewhere" }], [{ ...OLD, encryptionKey: "ab".repeat(32) }],
    [{ ...OLD, endpoint: "https://elsewhere.example.com" }], [own("copy", "third")]]) assert.deepEqual(await save(change), held(2));
  // (another key that cannot be shown to read it)
  assert.deepEqual(await save([{ ...OLD, secretAccessKey: "another" }]), { status: 409, code: { key: "station.refused.copies.heldUnreachable", args: { n: 2 } } });
  assert.deepEqual(s.raw, was);
  assert.equal((await save([{ ...OLD, name: "Renamed" }])).status, 200);
  assert.equal((await save([own("theirs", "second")], "other")).status, 200, "another workspace sets its own meanwhile");
  assert.equal((await s.cloud.upkeep(s.now())).returned, 2);
  assert.equal((await save([])).status, 200);
  assert.deepEqual(readBackupConfig(s.raw, "ws").s3.map((x) => x.id), ["theirs"]);
});

test("those that lie in another workspace's target are read by the evicted receipts' index, a page at a time", async (t) => {
  const s = await shared(t, 3);
  const cfg = readBackupConfig(s.raw, "ws");
  const targets = cfg.s3.map((x): [string, string, string] => [x.id, deleteTargetScope(x), x.ws!]);
  assert.equal(cloudAway(s.store.db, targets, [], 2).length, 2);
  assert.equal(cloudAway(s.store.db, targets, s.theirs.slice(1).map((c) => c.key), 10).length, 1);
  assert.deepEqual(cloudAway(s.store.db, [], [], 10), []);
});

/// The owner's own chat deleted, then the owner's workspace left; what is in its target of `other` lets go of its Live copy.
async function ownerLeaves(s: Awaited<ReturnType<typeof shared>>) {
  s.settle();
  s.store.deleteSession(s.mine.key);
  assert.equal(await s.cloud.drainDeleteQueue(), 1);
  s.leave("ws");
  s.settle();
}
async function cleared(s: Awaited<ReturnType<typeof shared>>) {
  const target = s.backup().s3.find((x) => x.id === "r2")!;
  const scope = deleteTargetScope(target);
  s.settle();
  assert.equal(s.backup().s3.find((x) => x.id === "r2")?.ws, "ws", "a Live copy of another's may be there yet");
  await retireStaleLive(s.bucket.s3Client(target, s.now), s.store, "other", ORIGIN, [], s.backup);
  assert.ok(s.store.cloudForget("r2", scope, "other"));
  s.settle();
  assert.ok(!s.backup().s3.some((x) => x.id === "r2"));
  assert.ok(!JSON.stringify(s.raw).includes(OLD.bucket), "its keys and place went too");
}

test("a target whose workspace left keeps a chat that is back here deletable there, then goes", async (t) => {
  const s = await shared(t, 1);
  const c = s.theirs[0]!;
  await s.cloud.bringBack(c.key);
  assert.equal(s.cloud.othersHeld("r2"), 0);
  await ownerLeaves(s);
  assert.deepEqual(s.backup().s3.map((x) => [x.id, x.ws]), [["r2", "ws"]], "its archive there can be deleted by nothing else");
  assert.ok(!s.store.cloudForget("r2", deleteTargetScope(s.backup().s3[0]!), "other"), "not forgotten with an archive there");
  s.store.deleteSession(c.key);
  s.settle();
  assert.deepEqual(s.backup().s3.map((x) => x.id), ["r2"]);
  assert.equal(await s.cloud.drainDeleteQueue(), 1);
  assert.deepEqual(s.store.cloudDeleteQueueList(), []);
  await cleared(s);
});

test("a deletion waiting as the target's workspace leaves goes through there, then the target goes", async (t) => {
  const s = await shared(t, 1);
  const c = s.theirs[0]!;
  await s.cloud.bringBack(c.key);
  s.settle();
  s.store.deleteSession(s.mine.key);
  assert.equal(await s.cloud.drainDeleteQueue(), 1);
  s.store.deleteSession(c.key);
  s.leave("ws");
  s.settle();
  assert.deepEqual(s.backup().s3.map((x) => x.id), ["r2"]);
  assert.equal(await s.cloud.drainDeleteQueue(), 1);
  assert.deepEqual(s.store.cloudDeleteQueueList(), []);
  await cleared(s);
});

test("a chat let go to its workspace's own target too is not held by the other's, which stays until its copy there is deleted", async (t) => {
  const s = await shared(t, 1);
  const c = s.theirs[0]!;
  await s.cloud.bringBack(c.key);
  s.raw.workspaceBackups = { ...s.raw.workspaceBackups, s3: { other: [own("theirs", "second")] } };
  await s.cloud.seal(c.key, "theirs");
  assert.ok(await s.cloud.evictNow(c.key));
  assert.deepEqual(s.store.cloudReceipts(c.key).map((r) => r.targetId).sort(), ["r2", "theirs"]);
  s.cloud.recountAway();
  assert.equal(s.cloud.othersHeld("r2"), 0);
  await ownerLeaves(s);
  assert.deepEqual(s.backup().s3.map((x) => x.id).sort(), ["r2", "theirs"]);
  s.store.deleteSession(c.key);
  while (await s.cloud.drainDeleteQueue() > 0);
  assert.deepEqual(s.store.cloudDeleteQueueList(), []);
  await cleared(s);
  assert.deepEqual(s.backup().s3.map((x) => x.id), ["theirs"]);
});

test("a workspace with its own target in the same place keeps none of the one that left", async (t) => {
  const s = await shared(t, 0);
  s.raw.workspaceBackups = { s3: { other: [{ ...OLD, id: "theirs" }] } };
  const c = s.add("other");
  await s.cloud.seal(c.key, "theirs");
  await ownerLeaves(s);
  assert.deepEqual(s.backup().s3.map((x) => x.id), ["theirs"]);
});

test("a place cleared of what a workspace left there takes and gives back its archives again, set up there anew", async (t) => {
  const s = await shared(t, 1);
  const c = s.theirs[0]!;
  await s.cloud.bringBack(c.key);
  await ownerLeaves(s);
  s.store.deleteSession(c.key);
  assert.equal(await s.cloud.drainDeleteQueue(), 1);
  await cleared(s);
  assert.ok(!cloudPinnedWs(s.store.db, deleteTargetScope(readBackupConfig({ backup: { s3: [OLD] } }, "ws").s3[0]!)).includes("other"), "nothing is kept of what it had there");
  s.raw.workspaceBackups = { s3: { other: [{ ...OLD, id: "again" }] } };
  const next = s.add("other");
  assert.equal((await s.cloud.upkeep(s.now())).sealed, 1);
  assert.deepEqual(s.store.cloudReceipts(next.key).map((r) => r.targetId), ["again"]);
  assert.ok(await s.cloud.evictNow(next.key));
  assert.ok(!existsSync(next.file) && !existsSync(s.copies(next.key)));
  await s.cloud.bringBack(next.key);
  whole(s, next);
});

/// A station as cloud.json says, its home `WS` and joined to `WS2`, which it takes no members of now for `why`.
function leavingOut(t: TestContext, why: "home" | "pending" | "unpinned") {
  const dataDir = mkdtempSync(join(tmpdir(), "backup-left-out-"));
  const store = Store.open(join(dataDir, "stillfail.db"));
  t.after(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const w = world();
  const says = (o: Partial<CloudState>) => {
    writeState(dataDir, {
      origin: "https://app.still.fail", station: w.stations[0]!.hex, workspace: WS, workspace_name: "Home", name: "s0", relay_url: "", relay_urls: [],
      grant_keys: { keys: [] }, peers: [], revocations: [],
      joined: [{ workspace: WS2, workspace_name: "Other", name: "s0", peers: [], revocations: [], ...(why === "unpinned" ? { locked: true as const } : {}) }], ...o,
    });
    const cloud = new Cloud(dataDir, false);
    if (why === "home") cloud.takeLock([w.first]);
    return cloud;
  };
  if (why === "pending") {
    mkdirSync(join(joinedPendingPath(dataDir, WS2), ".."), { recursive: true });
    writeFileSync(joinedPendingPath(dataDir, WS2), JSON.stringify({ hash: "ab".repeat(32) }));
  }
  const raw: Raw = { backup: { s3: [OLD] }, workspaceBackups: { owners: { r2: WS }, s3: { [WS2]: [own("theirs", "second")] } } };
  const settle = (cloud: Cloud) => {
    const standing = backupStanding(cloud, store.db, () => readBackupConfig(raw, cloud.home()), 100);
    return standing !== null && settleBackups(raw, standing);
  };
  return { raw, says, settle };
}

for (const why of ["home", "pending", "unpinned"] as const) test(`a workspace whose members are not taken for now (${why}) keeps its target and keys, which go once it is left`, (t) => {
  const s = leavingOut(t, why);
  const before = structuredClone(s.raw);
  const cloud = s.says({});
  assert.equal(cloud.leftOut(WS2), why);
  assert.deepEqual(cloud.fullMemberships().map((m) => m.workspace), [WS], "nothing is written there meanwhile");
  assert.equal(s.settle(cloud), false);
  assert.deepEqual(s.raw, before, "nor is it said to have stopped");
  // (a station whose removal was said is told nothing of what it is in)
  const removed = s.says({ joined: [], removed_at: 1 });
  assert.deepEqual(removed.joinedWorkspaces(), []);
  assert.equal(s.settle(removed), false);
  assert.deepEqual(s.raw, before);
  assert.equal(s.settle(s.says({ joined: [] })), true);
  assert.deepEqual(ids(s.raw, WS).map(([id]) => id), ["r2"]);
  assert.ok(!JSON.stringify(s.raw).includes("second"), "its keys and place went too");
});
