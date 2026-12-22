import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { A, B, WS, stillfailChat, world } from "./move-world.ts";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("pause a 500 MB chat between packs, keep verified blobs, then send only changed files at the switch", async (t) => {
  const w = world(undefined, { packMost: { files: 1 } });
  const a = w.get(A);
  const b = w.get(B);
  const { key } = await stillfailChat(a);
  const room = a.rig.session(key).workspace;
  const hashes = new Map<string, string>();
  const sizes = new Map<string, number>();
  for (let i = 0; i < 50; i++) {
    const bytes = Buffer.alloc(10_000_000, i + 1);
    const path = `block-${i}.bin`;
    const digest = sha(bytes);
    hashes.set(digest, path);
    sizes.set(digest, bytes.length);
    writeFileSync(join(room, path), bytes);
  }
  const paused = Promise.withResolvers<string>();
  let count = 0;
  b.answered = (request, answer) => {
    if (request.method === "handover.put" && hashes.has(request.name) && ++count === 25) {
      void a.ask("POST", "/move/pause", {}, "admin").then((r) => {
        if (r.status !== 200) paused.reject(new Error(JSON.stringify(r)));
        else paused.resolve(request.name);
      });
    }
    return answer;
  };
  const start = performance.now();
  const run = a.moves.scheduler.move(WS, B, { module: "chats", item: key });
  const hash = await Promise.race([paused.promise, run.then((out) => { throw new Error(JSON.stringify(out)); })]);
  try {
    assert.deepEqual(await a.ask("POST", "/move/pause", {}), { status: 200, body: { ok: true, paused: true } });
    const view = await a.ask("GET", "/move", null, "owner", [["to", B]]);
    assert.equal(view.body.moving.paused, true);
    const page = await a.ask("GET", "/move", null, "owner", [["to", B], ["module", "chats"]]);
    const row = page.body.modules.find((m: { id: string }) => m.id === "chats").items.find((x: { id: string }) => x.id === key);
    assert.equal(row.paused, true);
    assert.deepEqual(row.progress, page.body.moving.progress);
    const before = a.moves.movingChats(WS)[0]!;
    assert.ok(before.paused && !before.held && before.progress && before.progress.done > 0);
    const requests = () => w.heard.filter((h) => h.method.startsWith("handover."));
    const frozen = requests().length;
    const staged = join(b.rig.dir, "replica", "handover", "in", a.moves.handover.outOf(key)!.id, "files", hash);
    assert.equal(sha(readFileSync(staged)), hash);
    assert.equal(a.rig.hub.chatHeld(key), null);
    assert.equal(a.rig.store.handedTo(key), null);
    assert.equal(b.rig.store.getSession(key), null);
    writeFileSync(join(room, hashes.get(hash)!), "changed while paused");
    writeFileSync(join(room, "added"), "new file");
    const deleted = requests().find((r) => r.name && hashes.has(r.name) && r.name !== hash)!.name!;
    rmSync(join(room, hashes.get(deleted)!));
    await a.ask("GET", "/move", null, "owner", [["to", B]]);
    assert.deepEqual(a.moves.movingChats(WS)[0]?.progress, before.progress);
    assert.equal(requests().length, frozen);
    assert.ok(!requests().some((r) => r.method === "handover.drop"));
    assert.equal(sha(readFileSync(staged)), hash);
    assert.deepEqual(await a.ask("POST", "/move/resume", {}), { status: 200, body: { ok: true, paused: false } });
    const result = await run;
    assert.equal(result.failed, null, JSON.stringify(result));
    await w.quiet();
    const there = b.rig.session(key).workspace;
    for (const [digest, path] of hashes) {
      assert.equal(requests().filter((r) => r.method === "handover.put" && r.name === digest).length, 1, path);
      if (digest === deleted) assert.ok(!existsSync(join(there, path)));
      else assert.equal(sha(readFileSync(join(there, path))), digest === hash ? sha(Buffer.from("changed while paused")) : digest, path);
    }
    assert.equal(sha(readFileSync(join(there, "added"))), sha(Buffer.from("new file")));
    // One file per put. Count its logical bytes by digest, before and after the first placement.
    const sent = requests();
    const placed = sent.findIndex((r) => r.method === "handover.place");
    assert.ok(placed >= 0);
    const unchangedBytes = (batch: typeof sent) => batch.reduce((sum, r) =>
      r.method === "handover.put" && r.name && r.name !== hash && r.name !== deleted
        ? sum + (sizes.get(r.name) ?? 0) : sum, 0);
    const unchanged = unchangedBytes(sent.slice(0, placed));
    const skipped = unchanged - unchangedBytes(sent.slice(placed + 1));
    assert.ok(unchanged > 0);
    const original = [...sizes.values()].reduce((sum, size) => sum + size, 0);
    t.diagnostic(`${original} original bytes, 0 bytes while paused, ${skipped} unchanged bytes skipped on pass two (${100 * skipped / unchanged}%), ${hashes.size} SHA-256 matches, ${Math.round(performance.now() - start)} ms`);
  } finally {
    if (a.moves.scheduler.paused()) a.moves.scheduler.stopTurn(null);
  }
});

for (const action of ["stop", "close", "switch"]) {
  test(`chat file pause: ${action}, manager access and wakeup`, async () => {
    const w = world();
    const a = w.get(A);
    const b = w.get(B);
    const { key } = await stillfailChat(a);
    for (const path of ["/move/pause", "/move/resume"]) {
      assert.equal((await a.ask("POST", path, {}, "member")).status, 403);
      assert.equal((await a.ask("POST", path, {})).status, 409);
    }
    const reply = Promise.withResolvers<number>();
    a.onFail = (step) => {
      if (step !== (action === "switch" ? "held" : "files")) return;
      a.onFail = null;
      void a.ask("POST", "/move/pause", {}).then((r) => reply.resolve(r.status));
    };
    const run = a.moves.scheduler.move(WS, B, { module: "chats", item: key });
    const status = await Promise.race([reply.promise, run.then((r) => { throw new Error(JSON.stringify(r)); })]);
    if (action === "switch") {
      assert.equal(status, 409);
      assert.equal((await run).failed, null);
      return;
    }
    assert.equal(status, 200);
    const id = a.moves.handover.outOf(key)!.id;
    if (action === "close") await a.moves.close();
    else assert.equal((await a.ask("POST", "/move/stop", {})).status, 200);
    await run;
    assert.equal(a.moves.scheduler.paused(), false);
    assert.equal(a.rig.store.handedTo(key), null);
    assert.equal(a.rig.hub.chatHeld(key), null);
    if (action === "stop") {
      await w.quiet();
      assert.ok(w.heard.some((r) => r.method === "handover.drop"));
      assert.ok(!existsSync(join(b.rig.dir, "replica", "handover", "in", id)));
      assert.equal(b.rig.store.getSession(key), null);
    }
  });
}
