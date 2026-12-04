import assert from "node:assert/strict";
import test from "node:test";
import { retryApi } from "../scripts/ci-time.ts";

test("retryApi retries transient 502/503/504 errors and succeeds", () => {
  const slept: number[] = [];
  let calls = 0;
  const result = retryApi(
    () => {
      calls++;
      if (calls < 3) {
        const err = new Error("Command failed: gh api ...\ngh: Server Error (HTTP 502)\n");
        throw err;
      }
      return { ok: true };
    },
    { sleepMs: (ms) => slept.push(ms) },
  );
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 3);
  assert.deepEqual(slept, [2000, 4000]);
});

test("retryApi does not retry non-transient 404/403 errors", () => {
  const slept: number[] = [];
  let calls = 0;
  assert.throws(
    () =>
      retryApi(
        () => {
          calls++;
          throw new Error("gh: Not Found (HTTP 404)");
        },
        { sleepMs: (ms) => slept.push(ms) },
      ),
    /HTTP 404/,
  );
  assert.equal(calls, 1);
  assert.deepEqual(slept, []);
});

test("retryApi stops after max attempts on persistent 502", () => {
  const slept: number[] = [];
  let calls = 0;
  assert.throws(
    () =>
      retryApi(
        () => {
          calls++;
          throw new Error("gh: Server Error (HTTP 502)");
        },
        { attempts: 3, sleepMs: (ms) => slept.push(ms) },
      ),
    /HTTP 502/,
  );
  assert.equal(calls, 3);
  assert.deepEqual(slept, [2000, 4000]);
});
