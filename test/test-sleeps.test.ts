// scripts/test-sleeps.ts: real waits in the tests are counted by file and held to a list that only falls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SCOPE, judge, sideFiles, waits } from "../scripts/test-sleeps.ts";

test("each way of waiting on the wall is counted, a comment's and a test clock's not", () => {
  assert.equal(waits("await new Promise((r) => setTimeout(r, 50));"), 1);
  assert.equal(waits("const t = setInterval(f, 10);"), 1);
  assert.equal(waits("await sleep(5);\nawait waitFor(() => ok, 20_000);\nawait until(\"x\", () => ok);"), 3);
  assert.equal(waits("std::thread::sleep(Duration::from_millis(10));\ntokio::time::sleep(d).await;\nthread::sleep(d);"), 3);
  assert.equal(waits("let _ = sleep_ms(w, 10)"), 1);
  assert.equal(waits("usleep(1000); nanosleep(&ts, NULL);"), 2);
  assert.equal(waits("// await sleep(5) once\n * setTimeout( in a doc\nyield* Effect.sleep(\"1 second\");"), 0);
  assert.equal(waits("tokio::time::sleep(d).await; // test-clock: the runtime is paused"), 0);
  assert.equal(waits("const asleep = 1; isUntil(x); waitForever;"), 0);
});

test("the tests in scope, and what scripts/side.sh runs left out", () => {
  for (const f of ["station/test/a.test.ts", "test/b.test.ts", "e2e/peer.ts", "pion/station-host/tests/e2e/c.test.ts", "pion/station-host/host_connects/tests/src/d.pion", "client/shell/src/tests.rs"]) assert.ok(SCOPE.test(f), f);
  for (const f of ["station/src/a.ts", "station/side/a.test.ts", "client/shell/src/lib.rs", "pion/station-host/host_main/src/a.pion"]) assert.ok(!SCOPE.test(f), f);
  const side = sideFiles("run e2e/rigs.ts and pion/station-host/tests/steady/*.test.ts", ["e2e/rigs.ts", "e2e/peer.ts", "pion/station-host/tests/steady/load.test.ts", "pion/station-host/tests/e2e/x.test.ts"]);
  assert.deepEqual([...side].sort(), ["e2e/rigs.ts", "pion/station-host/tests/steady/load.test.ts"]);
});

test("the list holds each file at what it has: more, a new file, or less are off; lowering never raises", () => {
  const allow = { "a.ts": 3, "b.ts": 2, "gone.ts": 1 };
  const { off, lowered } = judge(new Map([["a.ts", 3], ["b.ts", 4], ["c.ts", 1]]), allow);
  assert.deepEqual(off, [
    { file: "b.ts", now: 4, allowed: 2 },
    { file: "c.ts", now: 1, allowed: undefined },
    { file: "gone.ts", now: 0, allowed: 1 },
  ]);
  assert.deepEqual(lowered, { "a.ts": 3, "b.ts": 2 });
  assert.deepEqual(judge(new Map([["a.ts", 2]]), { "a.ts": 3 }).off, [{ file: "a.ts", now: 2, allowed: 3 }]);
  assert.deepEqual(judge(new Map([["a.ts", 3]]), { "a.ts": 3 }).off, []);
});

test("the gates' own tests: a string's calls are fixtures there, and counted elsewhere", () => {
  const body = 'assert.equal(waits("await sleep(5);"), 1);\nawait sleep(1);';
  assert.equal(waits(body, true), 1);
  assert.equal(waits(body), 2);
});
