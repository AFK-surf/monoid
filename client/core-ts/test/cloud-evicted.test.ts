// A chat its station let go to the cloud archive (`"cloudEvicted": true` in its summary, kept in `thread.json`): the
// history, a summary come and the attachment corrections leave it there, asking nothing of it, until it is opened or a
// summary without the mark comes; what is held of it stays as it is (1:1 with Pion `cloud_evicted_test.pion`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readsOf, subscribe } from "./helpers.ts";
import { base, entries, entry, started, threadView, type Answers } from "./station-fixture.ts";

const address = "ws/st";
const asked = (s: Awaited<ReturnType<typeof started>>, prefix: string) =>
  s.host.requests.flatMap((r) => readsOf(r).flatMap((url) => {
    const path = url.split("/admin/api")[1] ?? "";
    return path.startsWith(prefix) ? [path] : [];
  }));
const report = (inlinePreview: string, n = 3) => ({
  ...entry(n, "[page](page.html)"), quotes: [], declared: null, authorKind: "agent", author: "k1",
  attachments: [{ name: "page.html", path: "/w/page.html", size: 3, inlinePreview }],
});
const flush = (s: Awaited<ReturnType<typeof started>>) => s.host.time.pass(1_000, 30);

for (const evicted of [false, true]) {
  test(`history: a listed chat ${evicted ? "let go" : "on the disk"} with nothing held is ${evicted ? "left" : "read"}`, async (t) => {
    const answers: Answers = { ...base(), "GET /threads": [{ ...threadView(7, 3), title: "部署", ...(evicted ? { cloudEvicted: true } : {}) }] };
    const s = await started(answers);
    t.after(() => s.core.close());
    await flush(s);
    const data = s.core.inner.data;
    assert.equal(data.threadCloudEvicted(address, 7), evicted, "the mark kept as listed");
    assert.equal(data.entriesFillBatch(address, [7])[0]?.cloudEvicted, evicted);
    assert.equal(asked(s, "/threads/7/entries").length > 0, !evicted, JSON.stringify(asked(s, "/threads/7")));
  });
}

for (const evicted of [false, true]) {
  test(`summary: a chat held in part said further ${evicted ? "and let go is not read" : "is read"} in the background`, async (t) => {
    const answers = base();
    const s = await started(answers);
    t.after(() => s.core.close());
    await flush(s);
    const held = s.core.inner.data.of(address)!.sql.all("SELECT n FROM entry WHERE station = ? AND thread = 7", [address]).length;
    assert.equal(held, 3);
    answers["GET /threads/7"] = { ...threadView(7, 9), ...(evicted ? { cloudEvicted: true } : {}) };
    answers["GET /threads/7/entries?after=3&limit=50"] = { last: 9, entries: entries(4, 9) };
    s.push("chat-changed", { thread: 7 });
    await flush(s);
    assert.ok(asked(s, "/threads/7").includes("/threads/7"), "the summary read");
    const after = asked(s, "/threads/7/entries?after");
    assert.equal(after.length > 0, !evicted, JSON.stringify(after));
    assert.equal(s.core.inner.data.threadCloudEvicted(address, 7), evicted);
    assert.ok(s.core.inner.data.of(address)!.sql.all("SELECT n FROM entry WHERE station = ? AND thread = 7", [address]).length >= held, "held kept");
  });
}

for (const open of [false, true]) {
  test(`revisions: corrections of a chat let go wait unasked unless it is open (open: ${open}), and read once it is back`, async (t) => {
    const answers: Answers = { ...base(), "GET /threads/7/entries?limit=50": { last: 3, entries: [entry(1, "one"), entry(2, "two"), report("old")] } };
    const s = await started(answers);
    t.after(() => s.core.close());
    await flush(s);
    const db = s.core.inner.data.of(address)!;
    const preview = () => db.sql.all("SELECT json FROM entry_preview WHERE station = ? AND thread = 7 AND n = 3", [address]);
    if (open) subscribe(s.core, s.core.connect(), 1, { topic: "thread", station: address, thread: 7 });
    const page = "GET /threads/7/entries?revisedAfter=0&limit=8";
    answers["GET /threads/7"] = { ...threadView(7, 3), entryRevision: 9, cloudEvicted: true };
    answers[page] = { last: 3, revisedThrough: 9, entries: [report("new")] };
    s.push("chat-changed", { thread: 7 });
    await flush(s);
    const revised = () => asked(s, "/threads/7/entries?revisedAfter");
    assert.equal(revised().length, open ? 1 : 0, JSON.stringify(revised()));
    assert.deepEqual(preview(), [[open ? '{"0":"new"}' : '{"0":"old"}']]);
    if (open) return;
    assert.notEqual(db.stationDoc(address, "memory\nattachmentPending/7"), undefined, "still pending");
    // Back on the disk: its summary without the mark, and the corrections are read.
    answers["GET /threads/7"] = { ...threadView(7, 3), entryRevision: 9 };
    s.push("chat-changed", { thread: 7 });
    await flush(s);
    assert.equal(s.core.inner.data.threadCloudEvicted(address, 7), false);
    assert.equal(revised().length, 1, JSON.stringify(revised()));
    assert.deepEqual(preview(), [['{"0":"new"}']]);
  });
}

test("tally: a chat let go behind is not waited on, nor one naming the word without the mark", async (t) => {
  const s = await started();
  t.after(() => s.core.close());
  await flush(s);
  const db = s.core.inner.data.of(address)!;
  const put = (id: number, json: string) => db.sql.run("INSERT INTO thread (station, id, listed, last, json) VALUES (?, ?, 1, 40, ?)", [address, id, json]);
  put(101, "{}");
  put(102, '{"cloudEvicted":true}');
  put(103, '{"cloudEvicted":false}');
  put(104, '{"title":"cloudEvicted"}');
  assert.deepEqual(s.core.inner.data.threadsBehindBatch(address, [101, 102, 103, 104]), [101, 103, 104]);
  assert.deepEqual([101, 102, 103, 104, 999].map((id) => s.core.inner.data.threadCloudEvicted(address, id)), [false, true, false, false, false]);
});

for (const evicted of [false, true]) {
  test(`history: a chat ${evicted ? "let go while its page is out asks for no page after it" : "on the disk is read on, a page after a page"}`, async (t) => {
    const answers: Answers = {
      ...base(),
      "GET /threads": [{ ...threadView(7, 120), title: "部署" }],
      "GET /threads/7/entries?limit=50": { last: 120, entries: entries(71, 120) },
    };
    let release = () => {};
    const s = await started(answers, 0, undefined, (h) => void (release = h.host.hold("/batch")));
    t.after(() => s.core.close());
    await s.host.time.pass(200, 20);
    const db = s.core.inner.data.of(address)!;
    // (a summary saying it is let go, put while its first page is out: the span that page leaves is held, so the read
    // after it is chosen of that span)
    if (evicted) db.sql.run("UPDATE thread SET json = json_set(json, '$.cloudEvicted', json('true')) WHERE station = ? AND id = 7", [address]);
    release();
    await flush(s);
    const pages = asked(s, "/threads/7/entries");
    assert.ok(pages.includes("/threads/7/entries?limit=50"), JSON.stringify(pages));
    assert.equal(pages.some((p) => p !== "/threads/7/entries?limit=50"), !evicted, JSON.stringify(pages));
    if (evicted) assert.equal(db.sql.all("SELECT COUNT(*) FROM entry WHERE station = ? AND thread = 7", [address])[0]![0], 50, "the page that came is kept");
  });
}
