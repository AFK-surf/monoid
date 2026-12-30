import assert from "node:assert/strict";
import { test } from "node:test";
import {
  WS_RECORDS_BODY_BYTES,
  WS_RECORDS_DEFAULT_KINDS,
  WS_RECORDS_KINDS,
  parseJsonStrict,
  recordBody,
  recordFromWire,
  recordKinds,
  recordOps,
  RecordRefusal,
  utf8Bytes,
} from "../shared/ws-records.ts";

function errCode(scope: "team" | "personal", raw: unknown): string {
  try {
    recordBody("chat_view", scope, raw);
    return "";
  } catch (e) {
    if (e instanceof RecordRefusal) return e.code;
    throw e;
  }
}

test("chat_view canonical serialization, dedup, field order and {me:true}", () => {
  assert.ok((WS_RECORDS_KINDS as readonly string[]).includes("chat_view"));
  assert.equal(WS_RECORDS_DEFAULT_KINDS.join(","), "remote_folder,remote_item,station_folder,station_item");
  assert.equal(recordKinds("").join(","), "remote_folder,remote_item,station_folder,station_item");
  assert.equal(recordKinds("chat_view").join(","), "chat_view");

  const raw = {
    display: {
      completed: "week",
      empty: false,
      hiddenProps: ["station", "status", "station"],
      reverse: true,
      ordering: "active",
      subGrouping: "status",
      grouping: "person",
      layout: "lanes",
    },
    where: {
      all: [
        { value: ["working", "done", "working"], op: "in", field: "status" },
        { op: "in", field: "person", value: [{ id: "b@example.com" }, { me: true }, { id: "a@example.com" }, { me: true }] },
        { op: "eq", field: "unread", value: true },
        { op: "range", field: "doneAt", value: [100, 200] },
        { op: "isEmpty", field: "tag" },
        { op: "contains", field: "text", value: "  hello  " },
      ],
    },
    name: "  Sprint View  ",
  };
  const expected =
    '{"name":"Sprint View","where":{"all":[{"field":"status","op":"in","value":["done","working"]},{"field":"person","op":"in","value":[{"me":true},{"id":"a@example.com"},{"id":"b@example.com"}]},{"field":"unread","op":"eq","value":true},{"field":"doneAt","op":"range","value":[100,200]},{"field":"tag","op":"isEmpty"},{"field":"text","op":"contains","value":"hello"}]},"display":{"layout":"lanes","grouping":"person","subGrouping":"status","ordering":"active","reverse":true,"hiddenProps":["station","status"],"empty":false,"completed":"week"}}';
  assert.equal(JSON.stringify(recordBody("chat_view", "team", raw)), expected);

  assert.ok(
    recordFromWire({
      kind: "chat_view",
      scope: "team",
      owner: "",
      id: "v1",
      rank: "V",
      bodyJson: expected,
      updatedAt: 10,
      updatedBy: "st1",
      deletedAt: null,
    }),
  );
  assert.equal(
    recordFromWire({
      kind: "chat_view",
      scope: "team",
      owner: "",
      id: "v1",
      rank: "V",
      bodyJson: JSON.stringify(raw),
      updatedAt: 10,
      updatedBy: "st1",
      deletedAt: null,
    }),
    null,
  );
  assert.equal(errCode("team", { name: "All", display: { layout: "list", hiddenProps: [] } }), "station.refused.records.badBody");
  const ops = recordOps(
    { ops: [{ op: "upsert", kind: "chat_view", scope: "team", id: "cv-1", rank: "V", body: { name: "T", display: { layout: "table" } } }] },
    "lin@example.com",
  );
  assert.equal(ops.length, 1);
  assert.equal(ops[0]!.target.owner, "");
  assert.equal(ops[0]!.bodyJson, '{"name":"T","display":{"layout":"table"}}');

  const tomb = recordFromWire({
    kind: "chat_view",
    scope: "team",
    owner: "",
    id: "v1",
    rank: "",
    bodyJson: '{"name":"old"}',
    updatedAt: 12,
    updatedBy: "st1",
    deletedAt: 12,
  });
  assert.equal(tomb?.bodyJson, "{}");
  assert.equal(tomb?.deletedAt, 12);
});

test("chat_view team forbids private folder while personal allows it", () => {
  const cases = [
    { name: "F", where: { field: "folder", op: "in", value: ["inbox"] }, display: { layout: "list" } },
    { name: "F", where: { all: [{ field: "folder", op: "isEmpty" }] }, display: { layout: "list" } },
    { name: "F", display: { layout: "lanes", grouping: "folder" } },
    { name: "F", display: { layout: "lanes", subGrouping: "folder" } },
  ];
  for (const c of cases) {
    assert.equal(errCode("team", c), "station.refused.records.privateFolder");
    assert.equal(errCode("personal", c), "");
  }
  assert.equal(
    recordFromWire({
      kind: "chat_view",
      scope: "team",
      owner: "",
      id: "v1",
      rank: "",
      bodyJson: JSON.stringify(cases[2]),
      updatedAt: 10,
      updatedBy: "st1",
      deletedAt: null,
    }),
    null,
  );
});

test("chat_view rejects unknown keys, bad enums, wrong types, empty sets, depth, range and >4096B", () => {
  const badCases: unknown[] = [
    { name: "x", display: { layout: "list" }, draft: true },
    { name: "x", display: { layout: "list", extra: 1 } },
    { name: "x", where: { field: "status", op: "in", value: ["done"], extra: 1 }, display: { layout: "list" } },
    { name: "x", where: { all: [], extra: 1 }, display: { layout: "list" } },
    { name: "x", where: { all: [] }, display: { layout: "list" } },
    { name: "x", where: { field: "status", op: "in", value: [] }, display: { layout: "list" } },
    { name: "x", where: { field: "status", op: "in", value: ["bogus"] }, display: { layout: "list" } },
    { name: "x", where: { field: "person", op: "in", value: [{ me: false }] }, display: { layout: "list" } },
    { name: "x", where: { field: "person", op: "in", value: [{ id: "a", me: true }] }, display: { layout: "list" } },
    { name: "x", where: { field: "tag", op: "isEmpty", value: true }, display: { layout: "list" } },
    { name: "x", where: { field: "unread", op: "eq", value: "true" }, display: { layout: "list" } },
    { name: "x", where: { field: "created", op: "range", value: [200, 100] }, display: { layout: "list" } },
    { name: "x", where: { field: "created", op: "range", value: [100, 100] }, display: { layout: "list" } },
    { name: "x", where: { field: "created", op: "range", value: [1.5, 200] }, display: { layout: "list" } },
    { name: "x", where: { field: "text", op: "contains", value: "   " }, display: { layout: "list" } },
    { name: "x", display: { layout: "grid" } },
    { name: "x", display: { layout: "list", completed: "year" } },
    { name: "x", display: { layout: "list", reverse: "yes" } },
    { name: "   ", display: { layout: "list" } },
  ];
  for (const c of badCases) assert.notEqual(errCode("team", c), "", JSON.stringify(c));

  let d8: Record<string, unknown> = { field: "unread", op: "eq", value: true };
  for (let i = 0; i < 7; i++) d8 = { all: [d8] };
  assert.equal(errCode("team", { name: "d8", where: d8, display: { layout: "list" } }), "");
  assert.equal(errCode("team", { name: "d9", where: { all: [d8] }, display: { layout: "list" } }), "station.refused.records.badBody");

  const ids = Array.from({ length: 45 }, (_, i) => `s${i}_`.padEnd(95, "a"));
  const big = { name: "Big", where: { field: "station", op: "in", value: ids }, display: { layout: "list" } };
  assert.ok(utf8Bytes(JSON.stringify(big)) > WS_RECORDS_BODY_BYTES);
  assert.equal(errCode("team", big), "station.refused.records.bodyTooLarge");

  const tags = Array.from({ length: 15 }, (_, i) => `t${i}_`.padEnd(100, "中"));
  const bigUtf8 = { name: "UTF8", where: { field: "tag", op: "in", value: tags }, display: { layout: "list" } };
  assert.ok(utf8Bytes(JSON.stringify(bigUtf8)) > WS_RECORDS_BODY_BYTES);
  assert.equal(errCode("team", bigUtf8), "station.refused.records.bodyTooLarge");
});

test("chat_view sorts supplementary plane before U+E000 matching Pion cmp_utf16", () => {
  const bmpHi = "\uE000";
  const emoji = "\u{1F600}";
  const raw = { name: "U", where: { field: "tag", op: "in", value: [bmpHi, emoji] }, display: { layout: "list" } };
  assert.equal(
    JSON.stringify(recordBody("chat_view", "team", raw)),
    `{"name":"U","where":{"field":"tag","op":"in","value":["${emoji}","${bmpHi}"]},"display":{"layout":"list"}}`,
  );
});

test("chat_view P0-1 team+empty owner, P1-12 duplicate keys, P2-1 lone surrogates", () => {
  const badOps: unknown[] = [
    { ops: [{ op: "upsert", kind: "chat_view", scope: "personal", id: "cv-p", body: { name: "P", display: { layout: "list" } } }] },
    { ops: [{ op: "delete", kind: "chat_view", scope: "personal", id: "cv-p" }] },
    { ops: [{ op: "upsert", kind: "chat_view", scope: "team", owner: "lin@example.com", id: "cv-o", body: { name: "O", display: { layout: "list" } } }] },
    { ops: [{ op: "delete", kind: "chat_view", scope: "team", owner: "lin@example.com", id: "cv-o" }] },
  ];
  for (const op of badOps) assert.throws(() => recordOps(op, "lin@example.com"), RecordRefusal);
  assert.equal(recordOps({ ops: [{ op: "delete", kind: "chat_view", scope: "team", owner: "", id: "cv-d" }] }, "lin@example.com").length, 1);

  for (const w of [
    { kind: "chat_view", scope: "personal", owner: "lin@example.com", id: "v1", rank: "", bodyJson: '{"name":"P","display":{"layout":"list"}}', updatedAt: 10, updatedBy: "st1", deletedAt: null },
    { kind: "chat_view", scope: "personal", owner: "lin@example.com", id: "v1", rank: "", bodyJson: "{}", updatedAt: 11, updatedBy: "st1", deletedAt: 11 },
    { kind: "chat_view", scope: "team", owner: "lin@example.com", id: "v1", rank: "", bodyJson: "{}", updatedAt: 11, updatedBy: "st1", deletedAt: 11 },
  ]) {
    assert.equal(recordFromWire(w), null);
  }

  for (const dr of [
    '{"name":"a","name":"b","display":{"layout":"list"}}',
    '{"name":"a","n\\u0061me":"b","display":{"layout":"list"}}',
    '{"name":"a","where":{"field":"status","field":"tag","op":"isEmpty"},"display":{"layout":"list"}}',
    '{"name":"a","display":{"layout":"list","layout":"lanes"}}',
    '{"name":"a","where":{"field":"person","op":"in","value":[{"me":true,"me":true}]},"display":{"layout":"list"}}',
  ]) {
    assert.throws(() => parseJsonStrict(dr), SyntaxError);
    assert.equal(recordFromWire({ kind: "chat_view", scope: "team", owner: "", id: "v1", rank: "", bodyJson: dr, updatedAt: 10, updatedBy: "st1", deletedAt: null }), null);
  }

  for (const ls of ['{"name":"\\ud800","display":{"layout":"list"}}', '{"name":"\\udc00","display":{"layout":"list"}}', '{"name":"\\ud800a","display":{"layout":"list"}}']) {
    assert.throws(() => parseJsonStrict(ls), SyntaxError);
    assert.equal(recordFromWire({ kind: "chat_view", scope: "team", owner: "", id: "v1", rank: "", bodyJson: ls, updatedAt: 10, updatedBy: "st1", deletedAt: null }), null);
  }
  assert.throws(() => recordBody("chat_view", "team", { name: "\ud800", display: { layout: "list" } }), RecordRefusal);
  assert.deepEqual(parseJsonStrict('{"name":"\\ud83d\\ude00","display":{"layout":"list"}}'), { name: "😀", display: { layout: "list" } });
});
