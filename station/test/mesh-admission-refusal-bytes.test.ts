// A hello's refusal (serve.ts `refusalOf`) as its bytes: its words, its code (`errorCode`) and the lock's fields in one
// order, which the Pion station's admission sends byte for byte (pion/station-main/packages/station_mesh/src/
// station_mesh_test.pion "a hello's refusal is Node's, byte for byte").
import assert from "node:assert/strict";
import { test } from "node:test";
import { LockRefusal } from "../../shared/lock.ts";
import { NOT_GIVEN, NOT_GIVEN_CODE, type Cloud } from "../src/cloud/state.ts";
import { refusalOf } from "../src/mesh/serve.ts";
import { code } from "../src/ops/notice-code.ts";

/// A station whose home workspace's lock goes to entry 3 (`lockHead`), nothing else asked of it with no credential.
const cloud = { home: () => null, chain: () => ({ state: { seq: 3, head: "h3", genesis: "g0" } }) } as unknown as Cloud;

test("a lock's refusal: its words, its code, then the lock's own fields", () => {
  const e = new LockRefusal("this device goes by its person's own lock in this workspace, and it brought none", code("station.refused.lock.needsPersonLock"));
  assert.equal(
    JSON.stringify(refusalOf(cloud, {}, "dev", e)),
    `{"error":"this device goes by its person's own lock in this workspace, and it brought none","errorCode":{"key":"station.refused.lock.needsPersonLock"},"code":"lock_unconfirmed","lock":{"seq":3,"hash":"h3","genesis":"g0"}}`,
  );
});

test("a station waiting for its workspace's settings: lock_station, waiting", () => {
  assert.equal(
    JSON.stringify(refusalOf(cloud, {}, "dev", new LockRefusal(NOT_GIVEN, NOT_GIVEN_CODE))),
    JSON.stringify({ error: NOT_GIVEN, errorCode: { key: "station.refused.lock.notGiven" }, code: "lock_station", why: "waiting" }),
  );
});

test("a credential's own refusal: its words with the generic code of 401", () => {
  assert.equal(
    JSON.stringify(refusalOf(cloud, {}, "dev", new Error("credential expired"))),
    `{"error":"credential expired","errorCode":{"key":"station.refused.forbidden","args":{"status":401}}}`,
  );
});
