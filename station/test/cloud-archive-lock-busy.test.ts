import assert from "node:assert/strict";
import { test } from "node:test";
import { readBackupConfig } from "../src/replica/backup-config.ts";
import { catalogWriteLocksHeld, withCatalogWriteLock } from "../src/replica/catalog-access.ts";
import { DAY_MS } from "../src/replica/cloud-archive.ts";
import { archivedSession, onDisk, rig } from "./_cloud-archive-helpers.ts";
import { ORIGIN, targetConfig } from "./cloud-archive-fakes.ts";

const target = readBackupConfig(targetConfig(), "ws").s3[0]!;

test("a try-only catalog writer never joins the queue", async () => {
  await withCatalogWriteLock(target, "ws", ORIGIN, async () => {
    await assert.rejects(withCatalogWriteLock(target, "ws", ORIGIN, async () => assert.fail("entered a held catalog"),
      undefined, { tryOnly: true }), { message: "Backup catalog busy" });
    assert.equal(catalogWriteLocksHeld(), 1);
  });
  assert.equal(catalogWriteLocksHeld(), 0);
});

test("a busy dirty catalog lets ready archives go and retries an unsealed page on the next wake", async t => {
  const { r, cloud, cloudOf, at } = rig();
  t.after(() => r.close());
  const first = await archivedSession(r);
  const archivedAt = r.session(first.key).archivedAt!;
  at(archivedAt + 2 * DAY_MS);
  assert.deepEqual(await cloud.upkeep(archivedAt + 2 * DAY_MS), { sealed: 1, evicted: 0 });
  const due = archivedAt + 16 * DAY_MS;
  at(due);
  await cloud.compact(due, false);
  const next = await archivedSession(r, "1700000001.000100");
  r.store.db.exec("UPDATE cloud_catalog_upkeep SET pending_compaction=1");
  const page = cloudOf({ most: { check: 1, seal: 1, evict: 1 } });
  await withCatalogWriteLock(target, "ws", ORIGIN, async () => {
    await assert.rejects(cloud.compact(due, false), { message: "Backup catalog busy" });
    assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 1 });
    assert.ok(!onDisk(first.transcript) && onDisk(next.transcript));
    assert.deepEqual(await page.upkeep(due), { sealed: 0, evicted: 0 });
  });
  assert.equal((await page.upkeep(due)).sealed, 1, "retry without an empty round to wrap the cursor");
  assert.equal(catalogWriteLocksHeld(), 0);
});
