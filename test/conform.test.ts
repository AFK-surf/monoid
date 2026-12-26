import assert from "node:assert/strict";
import test from "node:test";
import { conform, defaultOf, shapeKey } from "../shared/conform.ts";

test("map conformance preserves own __proto__, constructor, and toString keys without mutating prototypes", () => {
  const flat = JSON.parse('{"__proto__":"kept","constructor":"c","toString":"s","a":"b"}');
  const flatRes = conform({ map: "String" }, flat);
  assert.ok("ok" in flatRes);
  const outFlat = flatRes.ok as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(outFlat), Object.prototype);
  assert.equal(Object.hasOwn(outFlat, "__proto__"), true);
  assert.equal(Object.hasOwn(outFlat, "constructor"), true);
  assert.equal(Object.hasOwn(outFlat, "toString"), true);
  assert.equal(outFlat["__proto__"], "kept");
  assert.equal(outFlat["constructor"], "c");
  assert.equal(outFlat["toString"], "s");
  assert.equal(outFlat["a"], "b");

  const nested = JSON.parse('{"__proto__":{"inner":"v"},"constructor":{"x":"y"}}');
  const nestedRes = conform({ map: { map: "String" } }, nested);
  assert.ok("ok" in nestedRes);
  const outNested = nestedRes.ok as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(outNested), Object.prototype);
  assert.equal(Object.hasOwn(outNested, "__proto__"), true);
  assert.deepEqual(outNested["__proto__"], { inner: "v" });
  assert.deepEqual(outNested["constructor"], { x: "y" });
});

test("prototype keys do not crash tagged union, INTS, or SHAPES lookups", () => {
  for (const tag of ["toString", "constructor", "valueOf", "__proto__"]) {
    const res = conform("HistoryRow", { kind: tag, content: {} });
    assert.ok("error" in res, `tagged variant ${tag} must return an error`);
    assert.match(res.error, /unknown variant/);
  }
  const inherited = Object.assign(Object.create({ kind: "thought", content: {} }), {});
  assert.deepEqual(conform("HistoryRow", inherited), { error: ".: missing field `kind`" });
  const inheritedContent = Object.assign(Object.create({ content: {} }), { kind: "thought" });
  assert.deepEqual(conform("HistoryRow", inheritedContent), { error: ".: missing field `content`" });

  assert.throws(() => conform("toString", 1), /no shape toString/);
  assert.equal(defaultOf("toString"), null);
  assert.equal(typeof shapeKey("toString"), "string");
});
