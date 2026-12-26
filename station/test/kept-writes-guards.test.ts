import assert from "node:assert/strict";
import { test } from "node:test";
import { KeptWrites } from "../src/api/kept-writes.ts";
import { json } from "../src/api/request.ts";
import { KEPT_SEND_MS, Store } from "../src/store/store.ts";

const NOW = 10_000_000;
const keyOf = (path: string, key = "k1") => ({ viewer: "lin@example.com", workspace: "w", path, key });

test("KeptWrites splits method and path at first space and ignores unrecognized kinds without throwing", async () => {
  const store = Store.open(":memory:");
  try {
    const writes = new KeptWrites(() => store, () => NOW);

    // A connect id with a space is valid in keptWriteKind("POST", "/connects/my bot/slack-app") === "slackApp".
    const spaced = keyOf("POST /connects/my bot/slack-app", "k-space");
    const first = await writes.of(spaced).answered("en", async (kept) => {
      kept.begin();
      return json(500, '{"error":"upstream"}');
    });
    assert.equal(first.status, 500);

    let ranAgain = false;
    const retry = await writes.of(spaced).answered("en", async () => {
      ranAgain = true;
      return json(200, "{}");
    });
    assert.equal(ranAgain, false, "begun spaced connect path must not re-run");
    assert.equal(retry.status, 409);
    const parsed = JSON.parse(String(retry.body));
    assert.equal(parsed.code, "outcome_unknown");
    assert.equal(parsed.errorCode?.key, "station.outcomeUnknown.slackApp");

    // An unrecognized path left in #begun must not throw inside outcomeUnknown(lang, undefined).
    const bogus = keyOf("POST /not/a/kept/write", "k-bogus");
    writes.left(bogus, NOW);
    const res = await writes.of(bogus).answered("en", async () => json(200, '{"ok":true}'));
    assert.equal(res.status, 200);
  } finally {
    store.close();
  }
});

test("KeptWrites clears in-memory #begun on receipt.drop(), receipt.put(), and 4xx refusal drop", async () => {
  const store = Store.open(":memory:");
  try {
    const writes = new KeptWrites(() => store, () => NOW);

    // Case A: driveRemove left in #begun calls kept.drop() -> next retry must see begunBefore === false.
    const rm = keyOf("POST /drive/remove", "k-drop");
    store.beginKeptWrite(rm, NOW);
    writes.left(rm, NOW);

    const seenFlags: boolean[] = [];
    await writes.of(rm).answered("en", async (kept) => {
      seenFlags.push(kept.begunBefore);
      kept.drop();
      return json(400, '{"error":"bad path"}');
    });
    await writes.of(rm).answered("en", async (kept) => {
      seenFlags.push(kept.begunBefore);
      return json(200, "{}");
    });
    assert.deepEqual(seenFlags, [true, false], "receipt.drop() must clear #begun so next retry is fresh");

    // Case B: receipt.put() clears #begun even if write() fails after committing.
    const rmPut = keyOf("POST /drive/remove", "k-put");
    store.beginKeptWrite(rmPut, NOW);
    writes.left(rmPut, NOW);
    await writes.of(rmPut).answered("en", async (kept) => {
      assert.equal(kept.begunBefore, true);
      kept.put(200, '{"ok":true}');
      return json(200, '{"ok":true}');
    });
    let secondBegunBefore = true;
    await writes.of(rmPut).answered("en", async (kept) => {
      secondBegunBefore = kept.begunBefore;
      return json(200, '{"ok":true}');
    });
    assert.equal(secondBegunBefore, false, "receipt.put() must clear #begun");

    // Case C: scheduleRun left in #begun (UNKNOWN is null, so write runs) gets a 4xx refusal -> #begun cleared.
    const sched = keyOf("POST /jobs/j1/trigger", "k-sched");
    store.beginKeptWrite(sched, NOW);
    writes.left(sched, NOW);
    const ref400 = await writes.of(sched).answered("en", async () => json(400, '{"error":"paused"}'));
    assert.equal(ref400.status, 400);
    assert.equal(store.keptWrite(sched), null);

    // If the same slot were somehow re-checked (e.g., via left sweep / begun map), it must be gone.
    let ranAfter400 = false;
    const after400 = await writes.of(sched).answered("en", async () => {
      ranAfter400 = true;
      return json(200, "{}");
    });
    assert.equal(ranAfter400, true);
    assert.equal(after400.status, 200);
  } finally {
    store.close();
  }
});

test("KeptWrites evicts expired #begun entries and does not pin stale entries on backward clock jump", async () => {
  const store = Store.open(":memory:");
  try {
    let now = NOW;
    const writes = new KeptWrites(() => store, () => now);
    const app = keyOf("POST /slack/apps", "k-clock");

    await writes.of(app).answered("en", async (kept) => {
      kept.begin();
      return json(500, '{"error":"boom"}');
    });

    // Step clock backward by 1s: must not stay pinned to stale begun entry.
    now = NOW - 1_000;
    let ranBackward = false;
    const afterBack = await writes.of(app).answered("en", async () => {
      ranBackward = true;
      return json(400, '{"error":"nope"}');
    });
    assert.equal(ranBackward, true, "backward clock jump must not pin stale #begun entry");
    assert.equal(afterBack.status, 400);

    // Expire a begun entry, read it once (evicting it), then step clock slightly back: must stay evicted.
    now = NOW;
    const app2 = keyOf("POST /slack/apps", "k-expire");
    writes.left(app2, NOW);
    now = NOW + KEPT_SEND_MS;
    await writes.of(app2).answered("en", async () => json(400, '{"error":"nope"}'));
    now = NOW + KEPT_SEND_MS - 1_000;
    let ranAfterEvict = false;
    await writes.of(app2).answered("en", async () => {
      ranAfterEvict = true;
      return json(200, "{}");
    });
    assert.equal(ranAfterEvict, true, "expired #begun entry must be evicted on read");
  } finally {
    store.close();
  }
});
