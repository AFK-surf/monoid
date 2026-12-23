import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = (file: string) => readFileSync(new URL(`../web/src/core/${file}.ts`, import.meta.url), "utf8");

// Load the decoder without starting a worker or taking its Web Lock.
const decoder = source("worker").match(/^function unwrap\([^]*?^}/m)![0];
const unwrap = runInNewContext(stripTypeScriptTypes(decoder) + "\nunwrap", { Uint8Array });

test("the worker keeps the page timestamp separate from bytes, files and the core payload", () => {
  const withBytes = { id: 1, subscribe: "chat" };
  const bytes = Uint8Array.of(1), pickedFiles = [[7, new Blob()]];
  assert.deepEqual([...unwrap({ withBytes, sentAt: 1010.5 })], [withBytes, undefined, undefined, 1010.5]);
  assert.deepEqual([...unwrap({ withBytes, bytes, pickedFiles, sentAt: 1010.5 })], [withBytes, bytes, pickedFiles, 1010.5]);
  assert.deepEqual([...unwrap({ withBytes, bytes })], [withBytes, bytes, undefined, undefined]);
  assert.deepEqual([...unwrap({ withBytes, sentAt: NaN })], [withBytes, undefined, undefined, undefined]);
  assert.deepEqual([...unwrap(withBytes)], [withBytes, undefined, undefined, undefined]);
});

test("the worker counts queue time from core startup for earlier page messages", () => {
  const withBytes = { id: 1 }, bytes = Uint8Array.of(1), pickedFiles = [[7, new Blob()]];
  for (const [sentAt, bornAt, expected] of [
    [10, 20, 20], [20, 20, 20], [21.5, 20, 21.5], [10, 0, 10], [undefined, 20, undefined], [NaN, 20, undefined],
  ] as const) {
    const message = { withBytes, bytes, pickedFiles, ...(sentAt === undefined ? {} : { sentAt }) };
    const decoded = unwrap(message, bornAt);
    assert.equal(decoded[0], withBytes);
    assert.equal(decoded[1], bytes);
    assert.equal(decoded[2], pickedFiles);
    assert.equal(decoded[3], expected);
  }
});

test("the host counts time before worker dispatch and clears the wait after each send", async () => {
  let now = 60.5;
  const host = source("pion-host").replace(/^import .*$/gm, "").replaceAll("export ", "");
  const instantiate = runInNewContext(stripTypeScriptTypes(host) + "\ninstantiatePionCore", {
    TextEncoder, TextDecoder, WebAssembly, pionCapabilities: () => ({}),
    Date: { now: () => 1260 }, performance: { now: () => now },
  });
  const pion_rt = {} as { mb_core_taken_wait_ms(): bigint };
  const empty = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
  const { enqueueSend } = await instantiate(empty, () => ({ imports: { pion_rt }, bindExports() {} }), undefined, () => ({}));
  for (const [sentAt, expected] of [
    [1010, 255n], [undefined, 5n], [NaN, 5n], [Infinity, 5n], [-Infinity, 5n], [2000, 5n],
  ] as const) {
    const take = enqueueSend(sentAt);
    now += 5;
    await take(async () => assert.equal(pion_rt.mb_core_taken_wait_ms(), expected));
    assert.equal(pion_rt.mb_core_taken_wait_ms(), 0n);
  }
  for (const fail of [() => { throw new Error("send failed"); }, () => Promise.reject(new Error("send failed"))]) {
    const take = enqueueSend(1010);
    await assert.rejects(take(() => {
      assert.equal(pion_rt.mb_core_taken_wait_ms(), 250n);
      return fail();
    }), /send failed/);
    assert.equal(pion_rt.mb_core_taken_wait_ms(), 0n);
  }
});
