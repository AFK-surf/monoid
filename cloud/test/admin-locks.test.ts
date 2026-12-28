// GET /v1/admin/locks: how many workspaces' kept locks end linear, moved or turned off, and the moved ones listed.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { entryHash, signedBytes, type Entry } from "../../shared/lock.ts";
import type { PersonalEntry } from "../src/personal-lock.ts";
import type { AdminLocksInventory } from "../src/types.ts";
import { harness } from "./harness.ts";
import { signer } from "./lock-signer.ts";

const DAY = 86_400;

function personalGenesis(sub: string): PersonalEntry {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = `ed25519:${publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex")}`;
  const e = { v: 1 as const, ws: `person:${sub}`, seq: 0, prev: null, at: 1000, kind: "genesis", body: { sub, device: { key, id: "ab".repeat(32), label: "Mac" } } };
  const hash = entryHash(e as unknown as Entry);
  return { ...e, sig: { key, alg: "Ed25519", sig: sign(null, signedBytes(hash), privateKey).toString("hex") } };
}

test("admin locks inventory counts each existing workspace's lock head and lists the moved ones", async () => {
  const h = await harness({ allowMoved: true });
  try {
    const aliceTok = await h.login("alice");
    const alice = h.as(aliceTok);
    const admin = h.as(aliceTok, "admin");
    const dir = await h.object("DIRECTORY", "primary");
    const inventory = async () => {
      const res = await admin("GET", "/v1/admin/locks");
      assert.equal(res.status, 200);
      return (await res.json()) as AdminLocksInventory;
    };

    const empty = await inventory();
    assert.equal(empty.now, h.now());
    assert.deepEqual({ ...empty, now: 0 }, { now: 0, linear: 0, moved: 0, disabled: 0, active7d_linear: 0, active7d_moved: 0, moved_workspaces: [] });

    const make = async (name: string) => ((await (await alice("POST", "/v1/workspaces", { name })).json()) as { id: string }).id;
    const owner = signer("alice");
    const post = async (ws: string, entries: unknown[]) => assert.equal((await alice("POST", `/v1/workspaces/${ws}/lock`, { entries, cas: true })).status, 200, ws);
    const pGen = personalGenesis(aliceTok.subject);
    assert.equal((await alice("POST", "/v1/me/personal-lock", { entries: [pGen], cas: true })).status, 200);
    const root = entryHash(pGen as unknown as Entry);

    // Linear: one active (a machine seen now), one idle (seen eight days ago).
    const linearActive = await make("Linear active");
    const g1 = await owner.genesis(linearActive);
    await post(linearActive, [g1, await owner.entry(linearActive, g1, "member", { sub: "bob", email: "bob@example.test", role: "member" })]);
    const linearIdle = await make("Linear idle");
    await post(linearIdle, [await owner.genesis(linearIdle)]);
    // Turned off.
    const disabled = await make("Disabled");
    const g3 = await owner.genesis(disabled);
    await post(disabled, [g3, await owner.entry(disabled, g3, "disable", {})]);
    // Moved: active, idle with two machines (one a rig) and two members, never seen.
    const moved = async (name: string) => {
      const ws = await make(name);
      const g = await owner.genesis(ws);
      await post(ws, [g]);
      await post(ws, [await owner.entry(ws, g, "moved", { root })]);
      return ws;
    };
    const movedActive = await moved("Moved active");
    const movedIdle = await moved("Moved idle");
    const movedUnseen = await moved("Moved unseen");
    // No lock at all: counted nowhere.
    await make("Unlocked");
    // A chain kept for a workspace that is gone: counted nowhere.
    const ghost = (await dir.sqlRows("SELECT entry, hash FROM lock_entries WHERE workspace = ? ORDER BY seq", movedActive)) as { entry: string; hash: string }[];
    await dir.plantLock("ghost-workspace", ghost.map((r, seq) => ({ seq, hash: r.hash, entry: r.entry })));

    const machine = async (ws: string, station: string, seen: number, rig: number | null = null) => {
      await dir.sqlRun("INSERT INTO stations (id, last_seen, version) VALUES (?, ?, NULL)", station, seen);
      await dir.sqlRun("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES (?, ?, ?, ?, ?, ?)", ws, station, station, h.now(), aliceTok.subject, rig);
    };
    await machine(linearActive, "st-la", h.now());
    await machine(linearIdle, "st-li", h.now() - 8 * DAY);
    await machine(movedActive, "st-ma", h.now() - 3600);
    await machine(movedIdle, "st-mi", h.now() - 8 * DAY);
    await machine(movedIdle, "st-mi-rig", h.now() - 9 * DAY, 1);
    await dir.sqlRun("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, 'bob', 'member', ?)", movedIdle, h.now());

    const seen = await inventory();
    assert.deepEqual({ ...seen, moved_workspaces: [] }, { now: h.now(), linear: 2, moved: 3, disabled: 1, active7d_linear: 1, active7d_moved: 1, moved_workspaces: [] });
    assert.deepEqual(seen.moved_workspaces, [
      { id: movedActive, name: "Moved active", active7d: true, latest_seen: h.now() - 3600, members: 1, stations: 1, moved_at: 1000 },
      { id: movedIdle, name: "Moved idle", active7d: false, latest_seen: h.now() - 8 * DAY, members: 2, stations: 2, moved_at: 1000 },
      { id: movedUnseen, name: "Moved unseen", active7d: false, latest_seen: null, members: 1, stations: 0, moved_at: 1000 },
    ]);
    assert.ok(!JSON.stringify(seen).includes("@"), "no email is said");

    // Two never seen, tied on when they moved: by id.
    const later = await moved("Moved later");
    const listed = (await inventory()).moved_workspaces.map((w) => w.id);
    assert.deepEqual(listed, [movedActive, movedIdle, ...[movedUnseen, later].sort()]);
  } finally {
    await h.close();
  }
});

test("admin locks inventory is read scope's, refused to other keys and hidden from everyone else", async () => {
  const h = await harness();
  try {
    const aliceTok = await h.login("alice");
    const aliceAdmin = h.as(aliceTok, "admin");
    const key = async (scopes: string[]) => ((await (await aliceAdmin("POST", "/v1/admin/keys", { name: scopes.join(","), scopes })).json()) as { key: string }).key;
    const withKey = async (scopes: string[]) =>
      h.fetch("/v1/admin/locks", { headers: { authorization: `Bearer ${await key(scopes)}`, "cf-connecting-ip": "203.0.113.20" } });

    assert.equal((await withKey(["read"])).status, 200);
    const refused = await withKey(["feedback"]);
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: "insufficient_scope", required: "read" });
    assert.equal((await h.as(await h.login("bob"), "admin")("GET", "/v1/admin/locks")).status, 404);
    assert.equal((await h.as(aliceTok)("GET", "/v1/admin/locks")).status, 404);
  } finally {
    await h.close();
  }
});
