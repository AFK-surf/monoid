import assert from "node:assert/strict";
import test from "node:test";
import {
  conform,
  conformTy,
  defaultOf,
  forgetUnknownWords,
  onUnknownWords,
  shapeKey,
  unknownWords,
} from "../shared/conform.ts";

test("f64 and f32 reject NaN and Infinity to match JSON and Pion shape conformance", () => {
  for (const ty of ["f64", "f32"] as const) {
    assert.deepEqual(conform(ty, 1.5), { ok: 1.5 });
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const res = conform(ty, bad);
      assert.ok("error" in res, `${ty} must reject ${String(bad)}`);
    }
  }
  const dropped: string[] = [];
  const res = conformTy("QuotaMachine", { id: "vm-1", rateHourly: Number.NaN }, "", (path) => dropped.push(path));
  assert.deepEqual(res, { ok: { id: "vm-1", highRam: false, title: "", note: "", usage: "" } });
  assert.deepEqual(dropped, ["rateHourly"]);
});

test("prototype keys do not crash tagged union, INTS, or SHAPES lookups", () => {
  for (const tag of ["toString", "constructor", "valueOf", "__proto__"]) {
    const res = conform("HistoryRow", { kind: tag, content: {} });
    assert.ok("error" in res, `tagged variant ${tag} must return an error`);
    assert.match(res.error, /unknown variant/);
  }
  const inherited = Object.assign(Object.create({ kind: "thought", content: {} }), {});
  assert.deepEqual(conform("HistoryRow", inherited), { error: ".: missing field `kind`" });
  assert.deepEqual(conform("HistoryRow", { kind: "thought", content: undefined }), { error: ".: missing field `content`" });

  assert.throws(() => conform("toString", 1), /no shape toString/);
  assert.equal(defaultOf("toString"), null);
  assert.equal(typeof shapeKey("toString"), "string");
});

test("map conformance preserves own __proto__ keys without mutating prototypes", () => {
  const flat = JSON.parse('{"__proto__":"kept","a":"b"}');
  const flatRes = conform({ map: "String" }, flat);
  assert.ok("ok" in flatRes);
  const outFlat = flatRes.ok as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(outFlat), Object.prototype);
  assert.equal(Object.hasOwn(outFlat, "__proto__"), true);
  assert.equal(outFlat["__proto__"], "kept");
  assert.equal(outFlat["a"], "b");

  const nested = JSON.parse('{"__proto__":{"inner":"v"}}');
  const nestedRes = conform({ map: { map: "String" } }, nested);
  assert.ok("ok" in nestedRes);
  const outNested = nestedRes.ok as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(outNested), Object.prototype);
  assert.equal(Object.hasOwn(outNested, "__proto__"), true);
  assert.deepEqual(outNested["__proto__"], { inner: "v" });
});

test("struct fields with explicit undefined behave like omitted JSON keys", () => {
  const res = conform("QuotaMachine", {
    id: "vm-1",
    highRam: undefined,
    title: undefined,
    note: undefined,
    usage: undefined,
    gpu: undefined,
  });
  assert.deepEqual(res, {
    ok: { id: "vm-1", highRam: false, title: "", note: "", usage: "" },
  });
  const missingReq = conform("QuotaMachine", { id: undefined });
  assert.deepEqual(missingReq, { error: ".: missing field `id`" });
});

test("forgetUnknownWords cancels stale pending unknown-word microtasks", async () => {
  forgetUnknownWords();
  const seen: string[][] = [];
  const stop = onUnknownWords((tys) => seen.push(tys));
  try {
    assert.deepEqual(conform({ opt: "RuntimeKind" }, "future_runtime_x"), { ok: null });
    assert.deepEqual(unknownWords("RuntimeKind"), ["future_runtime_x"]);
    forgetUnknownWords();
    assert.deepEqual(unknownWords("RuntimeKind"), []);
    assert.deepEqual(seen, [["RuntimeKind"]]);
    seen.length = 0;
    await Promise.resolve();
    assert.deepEqual(seen, []);
  } finally {
    stop();
    forgetUnknownWords();
  }
});
