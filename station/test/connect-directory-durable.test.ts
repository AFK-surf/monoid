import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConnectDirectory, DIRECTORY_FILE, type ConnectClaim, sealed } from "../src/connects/directory.ts";
import { writePrivateSoon } from "../src/ops/files.ts";

function claim(id: string, holder: string, epoch: number, opts?: { origin?: string; removed?: boolean }): ConnectClaim {
  return sealed({
    known: { id, origin: opts?.origin ?? "st-origin" },
    workspace: "ws-1",
    kind: "slack",
    fingerprint: "fp-1",
    name: `${id}-e${epoch}`,
    botImage: null,
    team: "Team",
    mode: "multi-session",
    allowlist: [],
    holder,
    epoch,
    removed: opts?.removed ?? false,
  });
}

function readDiskClaims(dir: string): ConnectClaim[] {
  const raw = JSON.parse(readFileSync(join(dir, DIRECTORY_FILE), "utf8")) as { claims: ConnectClaim[] };
  return raw.claims;
}

test("real filesystem: mergeDurable write failure does not clobber concurrent higher-epoch merge", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connect-dir-fs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const file = join(dir, DIRECTORY_FILE);
  mkdirSync(join(file, "blocked"), { recursive: true });

  const cd = new ConnectDirectory(dir);
  const e1 = claim("cl", "st-a", 1);
  const e2 = claim("cl", "st-b", 2);

  const pending = cd.mergeDurable([e1]);
  cd.merge([e2]);
  await pending.catch(() => {});
  await cd.written();

  const kept = cd.get("ws-1", { id: "cl", origin: "st-origin" });
  assert.equal(kept?.epoch, 2, "concurrent higher-epoch merge must survive a failing mergeDurable rollback");
  assert.equal(kept?.holder, "st-b");
});

test("mergeDurable rollback guards concurrent higher-epoch merge and persists surviving updates without rolled-back claims", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connect-dir-rb-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const entered1 = Promise.withResolvers<void>();
  const fail1 = Promise.withResolvers<void>();
  let writes = 0;

  const cd = new ConnectDirectory(dir, async (path, data) => {
    writes += 1;
    if (writes === 1) {
      entered1.resolve();
      await fail1.promise;
      throw new Error("simulated directory write failure");
    }
    await writePrivateSoon(path, data);
  });

  const a1 = claim("a", "st-1", 1);
  const a2 = claim("a", "st-2", 2);
  const b1 = claim("b", "st-1", 1);
  const c1 = claim("c", "st-1", 1);

  const p1 = cd.mergeDurable([a1, c1]);
  await entered1.promise;

  // While p1's write is in flight, concurrent merge() advances `a` to epoch 2 and adds unrelated key `b`.
  cd.merge([a2, b1]);
  assert.equal(cd.get("ws-1", a1.known)?.epoch, 2);
  assert.equal(cd.get("ws-1", b1.known)?.epoch, 1);

  fail1.resolve();
  await assert.rejects(p1, /simulated directory write failure/);
  await cd.written();

  // `c` (unchanged since p1) is rolled back; `a` (advanced to e2) and `b` survive and are persisted without `c`.
  assert.equal(cd.get("ws-1", c1.known), undefined, "uncontested failed claim must roll back");
  assert.equal(cd.get("ws-1", a1.known)?.epoch, 2, "concurrent higher-epoch claim must not be clobbered");
  assert.equal(cd.get("ws-1", a1.known)?.holder, "st-2");
  assert.equal(cd.get("ws-1", b1.known)?.epoch, 1, "unrelated concurrent merge must survive");

  const disk = readDiskClaims(dir);
  const byId = new Map(disk.map((x) => [x.known.id, x]));
  assert.equal(byId.get("c"), undefined, "rolled-back claim must not be written to disk");
  assert.equal(byId.get("a")?.epoch, 2, "surviving higher-epoch claim must be persisted to disk");
  assert.equal(byId.get("b")?.epoch, 1, "surviving unrelated claim must be persisted to disk");
});

test("overlapping mergeDurable calls serialize so a later write failure does not roll back an already-persisted claim", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connect-dir-ser-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const entered1 = Promise.withResolvers<void>();
  const release1 = Promise.withResolvers<void>();
  let writes = 0;

  const cd = new ConnectDirectory(dir, async (path, data) => {
    writes += 1;
    if (writes === 1) {
      entered1.resolve();
      await release1.promise;
      await writePrivateSoon(path, data);
      return;
    }
    throw new Error("disk full on second write");
  });

  const a1 = claim("a", "st-1", 1);
  const b1 = claim("b", "st-2", 1);

  const p1 = cd.mergeDurable([a1]);
  assert.equal(cd.writing(), true, "writing() must be true immediately after mergeDurable enqueues");
  await entered1.promise;

  // Enqueue second durable merge while first is still writing to disk.
  const p2 = cd.mergeDurable([b1]);
  assert.equal(cd.writing(), true);

  release1.resolve();
  const won1 = await p1;
  assert.equal(won1.length, 1);
  await assert.rejects(p2, /disk full on second write/);
  await cd.written();

  assert.equal(cd.writing(), false);
  assert.equal(cd.get("ws-1", a1.known)?.holder, "st-1", "already-persisted first claim must remain in memory");
  assert.equal(cd.get("ws-1", b1.known), undefined, "failed second claim must roll back");
  assert.equal(cd.version, 1, "version must reflect only the succeeded durable write");

  const disk = readDiskClaims(dir);
  assert.deepEqual(disk.map((x) => x.known.id), ["a"], "disk and memory must agree");
});

test("failing fire-and-forget merge write does not poison a queued mergeDurable, and writing/written drain the queue", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connect-dir-queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const entered1 = Promise.withResolvers<void>();
  const release1 = Promise.withResolvers<void>();
  const entered2 = Promise.withResolvers<void>();
  const release2 = Promise.withResolvers<void>();
  let writes = 0;

  const cd = new ConnectDirectory(dir, async (path, data) => {
    writes += 1;
    if (writes === 1) {
      entered1.resolve();
      await release1.promise;
      throw new Error("transient write error on fire-and-forget merge");
    }
    if (writes === 2) {
      entered2.resolve();
      await release2.promise;
    }
    await writePrivateSoon(path, data);
  });

  const x1 = claim("x", "st-1", 1);
  const y1 = claim("y", "st-2", 1);

  cd.merge([x1]);
  assert.equal(cd.writing(), true);
  await entered1.promise;

  const p2 = cd.mergeDurable([y1]);
  let writtenDone = false;
  const flushed = cd.written().then(() => { writtenDone = true; });

  // First fire-and-forget write fails; queued mergeDurable must still run its own write and succeed.
  release1.resolve();
  await entered2.promise;
  assert.equal(writtenDone, false, "written() must wait for queued mergeDurable");
  assert.equal(cd.writing(), true);

  release2.resolve();
  const won = await p2;
  assert.equal(won.length, 1);
  assert.equal(won[0]?.known.id, "y");

  await flushed;
  assert.equal(writtenDone, true);
  assert.equal(cd.writing(), false);

  const disk = readDiskClaims(dir);
  assert.deepEqual(disk.map((x) => x.known.id).sort(), ["x", "y"]);
});

test("mergeDurable rolls back same-key multi-claim batches cleanly when uncontested and succeeds on retry", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connect-dir-batch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let failOnce = true;
  const cd = new ConnectDirectory(dir, async (path, data) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("transient failure");
    }
    await writePrivateSoon(path, data);
  });

  const e0 = claim("dup", "st-0", 1);
  const e1 = claim("dup", "st-1", 2);
  const e2 = claim("dup", "st-2", 3);

  // Seed e0 cleanly by turning off failOnce first, then fail on the [e1, e2] batch.
  failOnce = false;
  await cd.mergeDurable([e0]);
  assert.equal(cd.version, 1);

  failOnce = true;
  await assert.rejects(cd.mergeDurable([e1, e2]), /transient failure/);
  assert.equal(cd.get("ws-1", e0.known)?.epoch, 1, "rollback must restore e0 even when batch advanced key twice");
  assert.equal(cd.version, 1, "failed durable merge must not bump version");

  const won = await cd.mergeDurable([e2]);
  assert.equal(won.length, 1);
  assert.equal(cd.get("ws-1", e0.known)?.epoch, 3);
  assert.equal(cd.version, 2);
  assert.equal(new ConnectDirectory(dir).get("ws-1", e0.known)?.epoch, 3);
});
