// What the client core asks of a station's changed rows (POST /changed/<list>) is what the station reads: the core sends
// `{ held }`, each held row's digest by its id, and reads `{ order, rows }`. The station's half runs in Pion
// (reader_serve_test.pion): `changed_read` takes `{ held }`, refuses `{ digests }` with 400 and a body over
// 1,000,000 bytes with 413. Here both sources are held to the one shape.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const source = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

test("the core sends { held } and reads { order, rows }, as the station's changed_read takes and answers", () => {
  const core = source("pion/client-core/packages/sync/src/sync_scheduler.pion");
  assert.ok(core.includes('("held", base_codec::json_obj(digests))'), "sync_scheduler.pion sends { held }");
  assert.ok(core.includes('json_get(j, "order")') && core.includes('json_get(j, "rows")'), "sync_scheduler.pion parses { order, rows }");

  const door = source("pion/station/packages/reader_serve/src/proto.pion");
  const reads = door.slice(door.indexOf("pub fn changed_read("));
  assert.ok(reads.startsWith("pub fn changed_read("), "proto.pion has changed_read");
  const end = reads.indexOf("\n}\n");
  assert.ok(end > 0, "changed_read's closing brace");
  const body = reads.slice(0, end);
  assert.ok(body.includes('json_get_last(obj, "held")'), "changed_read reads { held }");
  assert.ok(body.includes("Route::Refuse(400,") && body.includes("body.length() > 1000000") && body.includes("Route::Refuse(413,"), "changed_read refuses what is not { held }, and too much");

  const answer = source("pion/station/packages/readops_core/src/changed.pion");
  assert.ok(answer.includes('("order", base_codec::json_arr(order))') && answer.includes('("rows", base_codec::json_arr(out))'), "changed.pion answers { order, rows }");
});
