// GET /threads/:id/entries of one message with `merged=1` (a link's card): the message as it reads now, its shape the
// log's own; every other page is the log as it was written.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readerBinary } from "../src/read/mb-reader.ts";
import { Store } from "../src/store/store.ts";
import { installLegacyEdits } from "./reference/backfill/legacy-edits-build.ts";
import { readersOf } from "./reference.ts";

const file = (name: string) => JSON.stringify([{ name, path: `/files/${name}`, size: 1 }]);
const quote = (text: string) => JSON.stringify([{ author: "Pat", text, comment: "" }]);

function opened(t: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "entry-merged-"));
  const store = Store.open(join(data, "stillfail.db"));
  const readers = readersOf(data, readerBinary(), 1);
  t.after(() => { readers.close(); store.close(); rmSync(data, { recursive: true, force: true }); });
  const thread = store.openThread("ember", "CHAT", "1", null, null).id;
  const put = store.db.prepare("INSERT INTO entries(thread,n,ts,kind,target,author_kind,author,text,attachments,quotes,at) VALUES (?,?,?,?,?,'person','pat@example.com',?,?,?,?)");
  const say = (n: number, text: string, files: string | null = null, quotes: string | null = null) => void put.run(thread, n, `t${n}`, "message", null, text, files, quotes, n);
  const edit = (n: number, target: number, text: string, files: string | null = null, quotes: string | null = null) => void put.run(thread, n, null, "edit", target, text, files, quotes, n);
  const raw = (params: Record<string, string>) => readers.read("entries", { thread: String(thread), params, viewer: { email: "pat@example.com" } }, "en");
  const one = (n: number, more: Record<string, string> = {}) => raw({ from: String(n), to: String(n), ...more });
  return { store, readers, say, edit, raw, one };
}

test("one message asked merged reads as its latest edit left it, in the shape the log gives", async (t) => {
  const { say, edit, raw, one } = opened(t);
  say(1, "never edited", file("a.txt"), quote("said"));
  say(2, "first");
  say(3, "same words", file("old.txt"), quote("old"));
  say(4, "many");
  edit(5, 2, "second");
  edit(6, 3, "same words", file("new.txt"), quote("new"));
  for (let n = 7; n < 90; n++) edit(n, 4, `many ${n}`);
  const merged = { merged: "1" };

  assert.equal(await one(1, merged), await one(1), "never edited: byte for byte as without it");
  for (const [n, text] of [[2, "second"], [4, "many 89"]] as const) {
    const plain = JSON.parse(await one(n)), now = JSON.parse(await one(n, merged));
    assert.notEqual(plain.entries[0].text, text, "without it: as first said");
    plain.entries[0].text = text;
    assert.deepEqual(now, plain, "its words alone moved: still a message, its number, author and time kept");
  }
  const plain = JSON.parse(await one(3)), now = JSON.parse(await one(3, merged));
  const has = (e: { attachments: { name: string }[]; quotes: { text: string }[] }) => [e.attachments.map((f) => f.name), e.quotes.map((q) => q.text)];
  assert.deepEqual(has(plain.entries[0]), [["old.txt"], ["old"]]);
  // The edit as the log says it is what a client folds in: the same files and quotes.
  const said = JSON.parse(await one(6)).entries[0];
  assert.deepEqual(has(said), [["new.txt"], ["new"]]);
  assert.deepEqual(now, { ...plain, entries: [{ ...plain.entries[0], attachments: said.attachments, quotes: said.quotes }] });

  assert.deepEqual(JSON.parse(await one(500, merged)), { last: 89, entries: [] }, "no such message");
  assert.equal(await one(5, merged), await one(5), "an edit's own number: the edit");
  const pages: Record<string, string>[] = [{ from: "1", to: "4" }, { after: "1", limit: "3" }, { before: "5", limit: "3" }];
  for (const page of pages) {
    assert.equal(await raw({ ...page, merged: "1" }), await raw(page), `${JSON.stringify(page)}: the log as written`);
  }
  for (const value of ["0", "true", ""]) assert.equal(await one(2, { merged: value }), await one(2), `merged=${value}`);
});

test("a merged message whose old edits are not looked up yet is given as first said; any other failure is told", async (t) => {
  const { store, readers, say, edit, one } = opened(t);
  say(1, "original");
  store.db.exec("DROP INDEX entries_edits; DROP INDEX IF EXISTS entries_target");
  edit(2, 1, "previous");
  for (let n = 3; n <= 150; n++) edit(n, n + 10_000, "other");
  installLegacyEdits(store.db);
  let prepared = 0;
  readers.prepareLegacyEdits = async () => { prepared++; throw new Error("the card waited for old edits"); };
  assert.equal(await one(1, { merged: "1" }), await one(1));
  assert.equal(prepared, 0);
  store.db.exec("UPDATE legacy_edit_meta SET version = 99");
  await assert.rejects(one(1, { merged: "1" }), /unsupported version/);
});

test("a merged message reads no more as its chat grows", async (t) => {
  const { store, readers, say, edit, one } = opened(t);
  say(1, "first");
  edit(2, 1, "second");
  const cost = async () => {
    await readers.meterAll({ take: true, cold: true });
    assert.equal(JSON.parse(await one(1, { merged: "1" })).entries[0].text, "second");
    const meters = await readers.meterAll({ take: true }) as { entries: { text: string; steps: number; fullscan: number }[] }[];
    const read = meters.flatMap((m) => m.entries).filter((s) => /\b(entries|merged)\b/i.test(s.text));
    assert.ok(read.some((s) => /\bmerged\b/i.test(s.text)));
    for (const s of read) assert.equal(s.fullscan, 0, s.text);
    return read.reduce((sum, s) => sum + s.steps, 0);
  };
  const fill = (from: number, to: number) => {
    store.db.exec("BEGIN IMMEDIATE");
    for (let n = from; n <= to; n++) say(n, "hello");
    store.db.exec("COMMIT");
  };
  fill(3, 200);
  await one(1);
  const small = await cost();
  fill(201, 5_000);
  assert.ok(await cost() <= small);
});
