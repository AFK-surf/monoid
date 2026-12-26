// scripts/reader-skips.ts: a station test skipping for want of the reader goes through station/test/prereq.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readerSkips } from "../scripts/reader-skips.ts";

const n = (body: string) => readerSkips("station/test/x.test.ts", body).length;

test("refused: the skips written by hand on the reader", () => {
  // mb-usage-counter.test.ts, sessions-handover.test.ts, reader-processes.test.ts as they were
  assert.equal(n('const binary = pionBinary();\nconst skip = binary === null && "stillfail-pion is not built here";\ntest("a", { skip }, () => {});'), 1);
  assert.equal(n('const PION = pionBinary();\nconst skip = PION === null ? "no stillfail-pion was given" : false;\ntest("a", { skip: skip || fifos }, () => {});'), 1);
  assert.equal(n('test("a", { skip: pinnedPion() === undefined ? "no Pion reader given" : false }, async () => {});'), 1);
  // mb-agents-*.test.ts as they were
  assert.equal(n('const skip = (process.platform === "win32" && "Windows") || (!sessionsBinaryAvailable() && "no stillfail-pion built");\ntest("a", { skip }, () => {});'), 1);
  // a t.skip under such a condition, and a binary given by the file's const
  assert.equal(n('test("a", (t) => {\n  const bin = nativeReaderBinary();\n  if (bin === null) {\n    t.skip("no reader");\n    return;\n  }\n});'), 1);
  assert.equal(n('test("a", (t) => {\n  if (!harnessBin) t.skip("no harness");\n});'), 1);
  // the full Pion station, by hand
  assert.equal(n('const binary = mbStationBinary();\nconst skip = binary === null ? NO_STATION : false;\ntest("a", { skip }, () => {});'), 1);
  // givenElsewhere is never the reader's
  assert.equal(n('const skip = givenElsewhere(pionBinary(), "no reader");\ntest("a", { skip }, () => {});'), 1);
});

test("passed: through prereq.ts, a platform's skip, a part given elsewhere, a test run on asking", () => {
  assert.equal(n('const binary = pionBinary();\nconst skip = readerSkip(binary, "stillfail-pion is not built here");\ntest("a", { skip }, () => {});'), 0);
  assert.equal(n('test("a", { skip: readerSkip(pinnedPion(), "no Pion reader given") }, async () => {});'), 0);
  assert.equal(n('const skip = (process.platform === "win32" && "Windows") || readerSkip(sessionsBinaryAvailable(), "no stillfail-pion built");\ntest("a", { skip }, () => {});'), 0);
  assert.equal(n('test("a", (t) => {\n  const bin = nativeReaderBinary();\n  if (bin === null) return missing(t, "no reader");\n});'), 0);
  assert.equal(n('const skip = process.platform === "win32" ? "Unix only" : false;\ntest("a", { skip }, () => {});'), 0);
  assert.equal(n('const binary = mbStationBinary();\nconst skip = givenElsewhere(binary, NO_STATION);\ntest("a", { skip }, () => {});'), 0);
  assert.equal(n('const live = process.env.X === "1" && !!binary;\ntest("a", { skip: !live && "not asked" }, () => {}); // opt-in: run by hand'), 0);
  // a name means the const nearest it, not one of the same name elsewhere in the file
  assert.equal(n('test("a", (t) => {\n  const p = process.env.X;\n  if (!ok(p)) t.skip("not asked");\n});\nfunction f() { const p = pionBinary(); }'), 0);
  assert.equal(n('test("a", (t) => {\n  const p = pionBinary();\n  if (!ok(p)) t.skip("no reader");\n});'), 1);
});

test("a test's options by name: read through the const it names, refused where they cannot be read", () => {
  assert.equal(n('const opts = { skip: !pinnedPion() };\ntest("x", opts, f);'), 1);
  assert.equal(n('const binary = pionBinary();\nconst opts = { skip: binary === null && "no reader", timeout: 5 };\nit("x", opts, () => {});'), 1);
  assert.equal(n('const opts = { skip: readerSkip(pinnedPion(), "no reader") };\ntest("x", opts, f);'), 0);
  assert.equal(n('const opts = { timeout: 5_000 };\ntest("x", opts, f);'), 0);
  // options the file does not hold, or a spread of them: not read, refused
  assert.equal(n('function each(opts: TestOptions) {\n  test("x", opts, f);\n}'), 1);
  assert.equal(n('test("x", { ...base, timeout: 5 }, f);'), 1);
  // a test's function in the place of options is none
  assert.equal(n('test("x", async () => {});\nconst f = () => {};\ntest("y", f);'), 0);
});

test("a skip key written as a string or a computed literal is a skip", () => {
  assert.equal(n('test("x", { "skip": !pinnedPion() }, f);'), 1);
  assert.equal(n("test(\"x\", { 'skip': pinnedPion() === undefined }, f);"), 1);
  assert.equal(n('test("x", { ["skip"]: !pinnedPion() }, f);'), 1);
  assert.equal(n('const opts = { "skip": binary === null };\nconst binary = pionBinary();\ntest("x", opts, f);'), 1);
  assert.equal(n('helper({ "skip": !pinnedPion() });'), 1);
  assert.equal(n('test("x", { "skip": readerSkip(pinnedPion(), "no reader") }, f);'), 0);
});

test("t.skip under else, nested if, short-circuit, ternary, and bracket calls is checked", () => {
  assert.equal(n('test("a", (t) => {\n  const bin = nativeReaderBinary();\n  if (bin) { run(bin); } else { t.skip("no reader"); }\n});'), 1);
  assert.equal(n('test("a", (t) => {\n  const bin = nativeReaderBinary();\n  if (bin === null) {\n    if (process.platform !== "win32") t.skip("no reader");\n  }\n});'), 1);
  assert.equal(n('test("a", (t) => {\n  const bin = nativeReaderBinary();\n  !bin && t.skip("no reader");\n});'), 1);
  assert.equal(n('test("a", (t) => {\n  const bin = nativeReaderBinary();\n  bin === null ? t.skip("no reader") : run(bin);\n});'), 1);
  assert.equal(n('test("a", (t) => {\n  const bin = nativeReaderBinary();\n  if (bin === null) t["skip"]("no reader");\n});'), 1);
});

test("combining readerSkip/givenElsewhere or a comment with a hand-written skip still fails", () => {
  assert.equal(n('const a = pionBinary();\nconst skip = readerSkip(a, "no a") || (pinnedPion() === undefined && "no b");\ntest("x", { skip }, () => {});'), 1);
  assert.equal(n('const station = mbStationBinary();\nconst reader = pionBinary();\nconst skip = givenElsewhere(station, "no station") || (reader === null && "no reader");\ntest("x", { skip }, () => {});'), 1);
  assert.equal(n('const skip = /* readerSkip() */ (pionBinary() === null && "no reader");\ntest("x", { skip }, () => {});'), 1);
  assert.equal(n('const skip = readerSkip(pionBinary(), "no reader") || givenElsewhere(mbStationBinary(), "no station");\ntest("x", { skip }, () => {});'), 0);
});

test("opt-in must be a real comment, not text inside a string literal", () => {
  assert.equal(n('test("a", { skip: !pionBinary() && "see // opt-in: docs" }, () => {});'), 1);
  assert.equal(n('test("a", { skip: !pionBinary() && "not asked" }, () => {}); // opt-in: manual run'), 0);
});

test("shadowed variables and property names do not resolve to outer reader consts", () => {
  assert.equal(n('const bin = pionBinary();\ntest("a", (t) => {\n  let bin = getFlag();\n  if (bin === null) t.skip("flag off");\n});'), 0);
  assert.equal(n('const bin = pionBinary();\nfunction run(bin: string | null) {\n  test("a", (t) => {\n    if (bin === null) t.skip("arg off");\n  });\n}'), 0);
  assert.equal(n('const x = pionBinary();\ntest("a", (t) => {\n  if (cfg.x === null) t.skip("cfg off");\n});'), 0);
});

test("parenthesized or type-asserted test options objects are unwrapped and checked", () => {
  assert.equal(n('test("x", { skip: readerSkip(pinnedPion(), "no reader") } as TestOptions, () => {});'), 0);
  assert.equal(n('test("x", ({ skip: readerSkip(pinnedPion(), "no reader") }), () => {});'), 0);
  assert.equal(n('test("x", ({ skip: !pinnedPion() }), () => {});'), 1);
  assert.equal(n('test("x", { skip: !pinnedPion() } as TestOptions, () => {});'), 1);
  const hits = readerSkips("station/test/x.test.ts", 'test("x", { skip: !pinnedPion() } as TestOptions, () => {});');
  assert.equal(hits.length, 1);
  assert.match(hits[0]!.text, /^skip:/);
});
