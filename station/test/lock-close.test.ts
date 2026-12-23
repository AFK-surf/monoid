import assert from "node:assert/strict";
import { test } from "node:test";
import { expectLockClose } from "./lock-close.ts";

function removal() {
  let time = 100;
  const close = Promise.withResolvers<string>();
  const post = Promise.withResolvers<[number, string]>();
  const conn = {
    closed: () => close.promise,
    closeReason: () => ({ kind: "application", reason: "lock_unconfirmed" }),
  };
  const result = expectLockClose(conn, "removal", () => post.promise, { now: () => time });
  return { close, post, result, at: (ms: number) => { time = 100 + ms; } };
}

test("a close at 4999 ms passes even if the POST reply arrives after 5000 ms", async () => {
  const r = removal();
  r.at(4999);
  r.close.resolve("removed");
  await r.close.promise;
  r.at(5628);
  r.post.resolve([200, "ok"]);
  assert.equal(await r.result, "ok");
});

test("a close at 5000 ms fails even if the POST reply arrived first", async () => {
  const r = removal();
  r.at(12);
  r.post.resolve([200, "ok"]);
  await r.post.promise;
  r.at(5000);
  r.close.resolve("removed");
  await assert.rejects(r.result, /"closeMs":5000,"postMs":12,"closeReason":.*lock_unconfirmed/);
});

test("a failed POST does not leave a later close rejection unhandled", async () => {
  const r = removal();
  const error = new Error("POST failed");
  r.post.reject(error);
  await assert.rejects(r.result, { cause: error });
  r.close.reject(new Error("connection failed"));
});

test("a close after the POST still uses the start of the request", async () => {
  const r = removal();
  r.at(10);
  r.post.resolve([200, "ok"]);
  await r.post.promise;
  r.at(4999);
  r.close.resolve("removed");
  assert.equal(await r.result, "ok");
});
