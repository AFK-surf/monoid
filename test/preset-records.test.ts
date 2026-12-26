import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GONE_KEPT,
  type KeptRecord,
  RecordRefusal,
  canonical,
  goneKept,
  isGone,
  mergeStars,
  modelOf,
  newerRecord,
  recordOf,
  recordsKept,
  starsOf,
} from "../shared/preset-records.ts";

test("starsOf preserves __proto__ key without mutating prototype and rejects Array entries", () => {
  const raw = JSON.parse('{"__proto__":{"on":true,"rev":2,"at":100},"opus":{"on":true,"rev":1,"at":50}}');
  const stars = starsOf(raw);
  assert.equal(Object.getPrototypeOf(stars), Object.prototype);
  assert.equal(Object.hasOwn(stars, "__proto__"), true);
  assert.deepEqual(Object.keys(stars).sort(), ["__proto__", "opus"]);
  assert.deepEqual(stars["__proto__"], { on: true, rev: 2, at: 100 });
  assert.deepEqual(stars.opus, { on: true, rev: 1, at: 50 });
  assert.deepEqual(JSON.parse(JSON.stringify(stars)), raw);

  const arrayStar = Object.assign([], { on: true, rev: 1, at: 10 });
  assert.throws(() => starsOf({ bad: arrayStar }), RecordRefusal);
});

test("mergeStars preserves __proto__ and Object.prototype property names without prototype bleed", () => {
  const given = JSON.parse(
    '{"__proto__":{"on":true,"rev":1,"at":100},"toString":{"on":true,"rev":1,"at":200},"constructor":{"on":false,"rev":2,"at":300}}',
  );
  const first = mergeStars({}, given);
  assert.equal(Object.getPrototypeOf(first), Object.prototype);
  assert.equal(Object.hasOwn(first, "__proto__"), true);
  assert.deepEqual(Object.keys(first), ["__proto__", "constructor", "toString"]);
  assert.deepEqual(first["__proto__"], { on: true, rev: 1, at: 100 });
  assert.deepEqual(first.toString, { on: true, rev: 1, at: 200 });
  assert.deepEqual(first.constructor, { on: false, rev: 2, at: 300 });

  // Keeping an existing __proto__ star when given is empty must not drop it or mutate prototype.
  const keptOnly = mergeStars(first, {});
  assert.equal(Object.getPrototypeOf(keptOnly), Object.prototype);
  assert.equal(Object.hasOwn(keptOnly, "__proto__"), true);
  assert.deepEqual(keptOnly["__proto__"], { on: true, rev: 1, at: 100 });

  // Merging a newer __proto__ star replaces the older one while preserving own property semantics.
  const updated = mergeStars(first, JSON.parse('{"__proto__":{"on":false,"rev":2,"at":150}}'));
  assert.equal(Object.getPrototypeOf(updated), Object.prototype);
  assert.equal(Object.hasOwn(updated, "__proto__"), true);
  assert.deepEqual(updated["__proto__"], { on: false, rev: 2, at: 150 });
});

test("recordsKept preserves __proto__ preset records when trimming tombstones past GONE_KEPT", () => {
  const records: Record<string, KeptRecord> = {};
  for (let i = 0; i < GONE_KEPT + 2; i++) {
    records[`g-${i}`] = { id: `g-${i}`, owner: "u1", rev: 1, gone: true, updatedAt: 100 + i };
  }
  const liveProto: KeptRecord = {
    id: "__proto__",
    name: "Proto preset",
    dirs: [],
    instructions: "",
    createdBy: "u1@example.com",
    createdAt: 1,
    updatedAt: 5000,
    owner: "u1",
    rev: 1,
    home: "s1",
  };
  Object.defineProperty(records, "__proto__", { value: liveProto, enumerable: true, writable: true, configurable: true });

  const trimmed = recordsKept(records);
  assert.equal(Object.getPrototypeOf(trimmed), Object.prototype);
  assert.equal(Object.hasOwn(trimmed, "__proto__"), true);
  assert.deepEqual(trimmed["__proto__"], liveProto);
  assert.equal(Object.hasOwn(trimmed, "g-0"), false);
  assert.equal(Object.hasOwn(trimmed, "g-1"), false);
  assert.equal(Object.hasOwn(trimmed, `g-${GONE_KEPT + 1}`), true);

  // Also verify goneKept preserves input order and caps per owner cleanly.
  const tombstones = Array.from({ length: GONE_KEPT + 3 }, (_, i) => ({
    id: `t-${i}`,
    owner: "u1",
    rev: 1,
    gone: true as const,
    updatedAt: 1000 + i,
  }));
  const kept = goneKept(tombstones);
  assert.equal(kept.length, GONE_KEPT);
  assert.equal(kept[0]!.id, "t-3");
  assert.equal(kept[kept.length - 1]!.id, `t-${GONE_KEPT + 2}`);
});

test("canonical produces valid JSON for sparse arrays and omits symbol properties like JSON.stringify", () => {
  assert.equal(canonical(new Array(2)), "[null,null]");
  // eslint-disable-next-line no-sparse-arrays
  const sparse = [1, , 3];
  assert.equal(canonical(sparse), "[1,null,3]");
  assert.deepEqual(JSON.parse(canonical(sparse)), [1, null, 3]);

  assert.equal(canonical({ b: Symbol("skip"), a: 1, c: undefined, d: () => 1 }), '{"a":1}');
  assert.equal(canonical([1, Symbol("skip"), undefined, () => 1]), "[1,null,null,null]");
});

test("modelOf and recordOf reject Array inputs and gone checks ignore inherited prototype fields", () => {
  assert.equal(modelOf(Object.assign([], { model: "opus" })), undefined);

  const arrayDir = Object.assign([], { path: "/repo", station: "ws/s1", repo: null });
  assert.throws(
    () =>
      recordOf({
        id: "p1",
        owner: "u1",
        rev: 1,
        updatedAt: 100,
        name: "Work",
        dirs: [arrayDir],
        instructions: "",
        home: "s1",
      }),
    RecordRefusal,
  );

  const liveWithProtoGone = Object.assign(Object.create({ gone: true }), {
    id: "p1",
    name: "Live",
    dirs: [],
    instructions: "",
    createdBy: "",
    createdAt: 0,
    updatedAt: 100,
    owner: "u1",
    rev: 1,
    home: "s1",
  }) as KeptRecord;
  assert.equal(isGone(liveWithProtoGone), false);
  const normalized = recordOf(liveWithProtoGone);
  assert.equal(isGone(normalized), false);
  assert.equal((normalized as { name?: string }).name, "Live");

  const later = { rev: 1, updatedAt: 200 };
  assert.equal(newerRecord(liveWithProtoGone, later), later);
});
