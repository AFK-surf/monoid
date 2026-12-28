// station/test/support/mesh/door.ts: how the door of a test's own server ends a connection. The streams and the
// connection are the test's own, each step taken as the test says.
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { test } from "node:test";
import { door } from "../station/test/support/mesh/door.ts";
import type { Connection, Stream } from "../station/test/support/mesh/endpoint.ts";

/// A connection whose control stream carries `lines` and then its end, and what is done on it, in order.
function other(...lines: unknown[]) {
  const did: string[] = [];
  const acked = Promise.withResolvers<void>();
  const over = Promise.withResolvers<string>();
  const given: (Buffer | null)[] = [...lines.map((line) => Buffer.from(`${JSON.stringify(line)}\n`)), null];
  const control = {
    read: async () => given.shift() ?? null,
    write: async (bytes: Buffer) => void did.push(bytes.toString().trim()),
    finish: async () => void did.push("finish"),
    stopped: () => acked.promise,
    reset: async () => void did.push("reset"),
  } as Stream;
  const streams = [control];
  const conn = {
    acceptBi: async () => streams.shift() ?? (await over.promise, null),
    closed: () => over.promise,
    close: (code: number, reason: string) => { did.push(`close ${code} ${reason}`); over.resolve(reason); },
  } as unknown as Connection;
  return { conn, did, acked, over };
}

const refuse = () => ({ refused: { line: { error: "no" }, code: 7, reason: "refused" } });

test("a refused connection its other end keeps is closed with the refusal's code, once it has the whole line and not before", async () => {
  const { conn, did, acked } = other({ hello: 1 });
  const served = door(conn, refuse);
  await turn();
  assert.deepEqual(did, ['{"error":"no"}', "finish"], "the line is still going");
  acked.resolve();
  await served;
  assert.deepEqual(did, ['{"error":"no"}', "finish", "close 7 refused"]);
});

test("a refused connection its other end closes, or whose line fails, is over", async () => {
  const closed = other({ hello: 1 });
  const served = door(closed.conn, refuse);
  closed.over.resolve("gone");
  await served;
  const failed = other({ hello: 1 });
  failed.acked.reject(new Error("connection lost"));
  await door(failed.conn, refuse);
  assert.equal(failed.did.at(-1), "close 7 refused");
});

test("the control stream is answered to its end, and ended then", async () => {
  const { conn, did, over } = other({ hello: 1 }, { again: 2 });
  const served = door(conn, () => ({ line: { ok: true }, renew: (line) => ({ renewed: line.again }), answer: async () => {} }));
  await turn();
  assert.deepEqual(did, ['{"ok":true}', '{"renewed":2}', "finish"]);
  over.resolve("gone");
  await served;
});
