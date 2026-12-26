import assert from "node:assert/strict";
import test from "node:test";
import { DriveHeld, prepareCoreMessage } from "../web/src/app/drive-held.ts";

const part = (id: number) => ({ call: "drive.upload.part", params: { offset: 0, length: 1, blob: { hostFile: id, size: 3, type: "" } } });
const release = (id: number) => ({ call: "drive.upload.release", params: { blob: { hostFile: id, size: 3, type: "" } } });

test("heldFile returning undefined is treated as missing without caching or staging undefined blobs", () => {
  const d = new DriveHeld();
  const missingLookup = (() => undefined) as unknown as (id: number) => Blob | null;

  const taken = d.take(part(1), missingLookup);
  assert.equal(d.has(1), false, "undefined lookup must not populate DriveHeld cache");
  assert.deepEqual(taken.pickedFiles, []);
  assert.equal("blob" in (taken.message as { params: Record<string, unknown> }).params, false);

  const composed = prepareCoreMessage(
    { id: 2, call: "composer.add", params: { files: [{ id: "f1", blob: { hostFile: 2, size: 5, type: "text/plain" } }] } },
    null,
    d,
    missingLookup,
  ) as { params: { files: { blob?: unknown }[] }; pickedFiles?: unknown };
  assert.equal("pickedFiles" in composed, false, "undefined hostFile must not attach pickedFiles");
  assert.equal("blob" in composed.params.files[0]!, false, "undefined hostFile must strip blob");
});

test("throwing heldFile does not crash drive uploads, releases, or sibling composer attachments", () => {
  const d = new DriveHeld();
  const kept = new Blob(["ok"], { type: "text/plain" });
  const throwingLookup = (id: number): Blob | null => {
    if (id === 10 || id === 20) throw new Error("host lookup failed");
    return id === 21 ? kept : null;
  };

  // Drive upload part with throwing lookup strips blob cleanly instead of crashing send().
  const taken = d.take(part(10), throwingLookup);
  assert.equal(d.has(10), false);
  assert.deepEqual(taken.pickedFiles, []);
  assert.equal("blob" in (taken.message as { params: Record<string, unknown> }).params, false);

  // Release with throwing lookup still succeeds cleanly without throwing.
  assert.doesNotThrow(() => d.take(release(10), throwingLookup));
  assert.equal(d.has(10), false);

  // Composer message with one throwing hostFile and one valid hostFile still stages the valid file.
  const prepared = prepareCoreMessage(
    {
      id: 3,
      call: "composer.add",
      params: {
        files: [
          { id: "bad", blob: { hostFile: 20, size: 2, type: "text/plain" } },
          { id: "good", blob: { hostFile: 21, size: 2, type: "text/plain" } },
        ],
      },
    },
    null,
    d,
    throwingLookup,
  ) as { withBytes: { params: { files: { blob?: unknown }[] } }; pickedFiles: [number, Blob][] };
  assert.equal("blob" in prepared.withBytes.params.files[0]!, false);
  assert.deepEqual(prepared.withBytes.params.files[1]!.blob, { hostFile: 21, size: 2, type: "text/plain" });
  assert.deepEqual(prepared.pickedFiles, [[21, kept]]);
});

test("non-finite hostFile ids never invoke heldFile and strip invalid blobs cleanly", () => {
  const d = new DriveHeld();
  const asked: number[] = [];
  const lookup = (id: number) => {
    asked.push(id);
    return new Blob(["unexpected"]);
  };

  for (const badId of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const p = prepareCoreMessage(part(badId), null, d, lookup) as { params: Record<string, unknown> };
    assert.equal("blob" in p.params, false, `non-finite hostFile ${String(badId)} must strip blob`);

    const c = prepareCoreMessage(
      { id: 4, call: "composer.add", params: { files: [{ id: "x", blob: { hostFile: badId, size: 1, type: "" } }] } },
      null,
      d,
      lookup,
    ) as { params: { files: { blob?: unknown }[] } };
    assert.equal("blob" in c.params.files[0]!, false, `composer.add non-finite hostFile ${String(badId)} must strip blob`);
  }
  assert.deepEqual(asked, [], "non-finite hostFile ids must never call heldFile()");
});

test("DriveHeld.take handles missing params on drive calls without throwing", () => {
  const d = new DriveHeld();
  let calls = 0;
  const lookup = () => {
    calls++;
    return null;
  };

  const taken = d.take({ call: "drive.upload.part" }, lookup);
  assert.deepEqual(taken, { message: { call: "drive.upload.part" }, pickedFiles: [] });

  const rel = d.take({ call: "drive.upload.release" }, lookup);
  assert.deepEqual(rel, { message: { call: "drive.upload.release" }, pickedFiles: [] });
  assert.equal(calls, 0);
});
