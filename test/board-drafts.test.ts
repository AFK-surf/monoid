import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DraftRefusal,
  GONE_DRAFTS_MOST,
  type KeptDraft,
  draftOf,
  draftTurns,
  draftsLacking,
  isGoneDraft,
  liveDrafts,
  mergeDrafts,
  newerDraft,
} from "../shared/board-drafts.ts";

const makeDraft = (id: string, more: Partial<Record<string, unknown>> = {}): KeptDraft =>
  draftOf({
    id,
    owner: "u1",
    rev: 1,
    at: 100,
    updatedAt: 100,
    title: `task ${id}`,
    station: "ws/s1",
    stationName: "S1",
    files: [],
    ...more,
  });

test("mergeDrafts preserves __proto__ drafts without mutating prototype or dropping the record", () => {
  const protoDraft = makeDraft("__proto__", { title: "first" });
  const merged = mergeDrafts({}, [protoDraft]);
  assert.equal(Object.getPrototypeOf(merged), Object.prototype);
  assert.equal(Object.hasOwn(merged, "__proto__"), true);
  assert.deepEqual(merged["__proto__"], protoDraft);
  assert.deepEqual(JSON.parse(JSON.stringify(merged)), JSON.parse(`{"__proto__":${JSON.stringify(protoDraft)}}`));

  // Updating an existing __proto__ draft to a higher rev keeps own property semantics.
  const protoV2 = makeDraft("__proto__", { rev: 2, updatedAt: 200, title: "second" });
  const updated = mergeDrafts(merged, [protoV2]);
  assert.equal(Object.getPrototypeOf(updated), Object.prototype);
  assert.equal(Object.hasOwn(updated, "__proto__"), true);
  assert.deepEqual(updated["__proto__"], protoV2);

  // Trimming tombstones past GONE_DRAFTS_MOST preserves live __proto__ records intact.
  const tombstones: KeptDraft[] = Array.from({ length: GONE_DRAFTS_MOST + 2 }, (_, i) => ({
    id: `g-${i}`,
    owner: "u1",
    rev: 1,
    gone: true,
    updatedAt: 1000 + i,
  }));
  const trimmed = mergeDrafts(updated, tombstones);
  assert.equal(Object.getPrototypeOf(trimmed), Object.prototype);
  assert.equal(Object.hasOwn(trimmed, "__proto__"), true);
  assert.deepEqual(trimmed["__proto__"], protoV2);
  assert.equal(Object.hasOwn(trimmed, "g-0"), false);
  assert.equal(Object.hasOwn(trimmed, "g-1"), false);
  assert.equal(Object.hasOwn(trimmed, `g-${GONE_DRAFTS_MOST + 1}`), true);
});

test("mergeDrafts ignores inherited prototype entries and preserves Object.prototype property names", () => {
  const inheritedKept: Record<string, KeptDraft> = Object.create({
    "new:board-1": { id: "new:board-1", owner: "u1", rev: 99, gone: true, updatedAt: 9999 },
  });
  const incoming = makeDraft("new:board-1");
  const merged = mergeDrafts(inheritedKept, [incoming]);
  assert.equal(Object.hasOwn(merged, "new:board-1"), true);
  assert.deepEqual(merged["new:board-1"], incoming);

  // Replacing an evicted tombstone with a new tombstone named "toString" must not compare against Object.prototype.toString.
  const fullGone: Record<string, KeptDraft> = {};
  for (let i = 0; i < GONE_DRAFTS_MOST; i++) {
    fullGone[`g-${i}`] = { id: `g-${i}`, owner: "u1", rev: 1, gone: true, updatedAt: 100 + i };
  }
  const toStringGone: KeptDraft = { id: "toString", owner: "u1", rev: 1, gone: true, updatedAt: 999_999 };
  const replaced = mergeDrafts(fullGone, [toStringGone]);
  assert.notEqual(replaced, fullGone);
  assert.equal(Object.hasOwn(replaced, "toString"), true);
  assert.deepEqual(replaced.toString, toStringGone);
  assert.equal(Object.hasOwn(replaced, "g-0"), false);
});

test("draftsLacking ignores inherited prototype entries on said and handles special property names", () => {
  const d1 = makeDraft("new:board-1");
  const said: Record<string, KeptDraft> = Object.create({
    "new:board-1": { id: "new:board-1", owner: "u1", rev: 99, gone: true, updatedAt: 9999 },
  });
  assert.deepEqual(draftsLacking({ "new:board-1": d1 }, said), [d1]);

  const dProto = makeDraft("__proto__");
  const dToString = makeDraft("toString");
  const mine: Record<string, KeptDraft> = { toString: dToString };
  Object.defineProperty(mine, "__proto__", { value: dProto, enumerable: true, writable: true, configurable: true });
  const lacking = draftsLacking(mine, {});
  assert.equal(lacking.length, 2);
  assert.ok(lacking.includes(dProto));
  assert.ok(lacking.includes(dToString));
});

test("draftOf rejects Array file entries and gone checks ignore inherited prototype fields", () => {
  const arrayFile = Object.assign([], { id: "f-1", name: "photo.png", size: 10 });
  assert.throws(
    () =>
      draftOf({
        id: "new:board-1",
        owner: "u1",
        rev: 1,
        at: 100,
        updatedAt: 100,
        title: "hello",
        station: "ws/s1",
        stationName: "S1",
        files: [arrayFile],
      }),
    DraftRefusal,
  );

  const liveWithProtoGone = Object.assign(Object.create({ gone: true }), {
    id: "new:board-2",
    owner: "u1",
    rev: 1,
    at: 100,
    updatedAt: 100,
    title: "live",
    station: "ws/s1",
    stationName: "S1",
    files: [],
  }) as KeptDraft;
  assert.equal(isGoneDraft(liveWithProtoGone), false);
  const normalized = draftOf(liveWithProtoGone);
  assert.equal(isGoneDraft(normalized), false);
  assert.equal((normalized as { title?: string }).title, "live");

  const later = makeDraft("new:board-2", { updatedAt: 200, title: "later" });
  assert.equal(newerDraft(liveWithProtoGone, later), later);
  assert.equal(liveDrafts({ "new:board-2": liveWithProtoGone }).length, 1);

  // draftTurns accounts for multi-byte UTF-8 (emoji + CJK) when splitting batches.
  const heavy = makeDraft("new:board-utf8", { title: "🚀中文".repeat(20) });
  const size = Buffer.byteLength(JSON.stringify(heavy)) + 1;
  const turns = draftTurns([heavy, heavy], 10, size * 2 - 1);
  assert.equal(turns.length, 2);
});
