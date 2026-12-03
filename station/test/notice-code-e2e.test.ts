// A station notice's code end to end: a turn that fails in the `--sessions` actor program (stillfail-pion), its
// notice worded with Node's coded words and posted with `node.notice`, kept in `entries.notice` beside its text, and
// read back by the reader as `noticeCode` (ops/notice-code.ts, readops_views `notice_code_of`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Rig, message, settle } from "./hub-fakes.ts";
import { readersOf } from "./reference.ts";
import { codeProblems } from "./notice-code-check.ts";

const binary = pionBinary();

test("a failed turn's notice goes from the program to entries.notice and comes back from the reader as noticeCode", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const r = new Rig();
  try {
    const m = message();
    await r.accept(m);
    await settle();
    const why = "API Error: Connection dropped (ECONNRESET)";
    r.claude.last().end({ kind: "failed", reason: "model", message: why });
    await settle();
    const thread = r.thread("C1", m.threadTs);
    const notice = r.store.entriesBefore(thread.id, null, 1).at(-1)!;
    const want = { key: "station.notice.modelWhy", args: { why }, failed: true };
    assert.equal(notice.text, r.chat.lastText(), "the text as it was posted");
    assert.deepEqual(notice.noticeCode, want, "kept beside its text");
    assert.deepEqual(codeProblems(notice.noticeCode, notice.text!), []);
    const readers = readersOf(r.dir, binary);
    try {
      const read = JSON.parse(await readers.read("entries", { thread: thread.id, params: [] }, "en"));
      const entry = read.entries.find((e: { n: number }) => e.n === notice.n);
      assert.deepEqual(entry.noticeCode, want, "the reader gives it back as noticeCode");
      const keys = Object.keys(entry);
      assert.equal(keys[keys.indexOf("noticeCode") - 1], "at", "after at, as no run change is said");
    } finally {
      readers.close();
    }
  } finally {
    await r.close();
  }
});
