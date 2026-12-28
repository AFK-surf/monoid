import assert from "node:assert/strict";
import { test } from "node:test";
import { Told } from "../scripts/helper-tests.ts";

const START = 1_798_169_296;
const look = "StillfailHelperTests.aLook()/StatusTests.swift:15:2";
const suite = "StillfailHelperTests.DeadlinesTests", kept = `${suite}/aSearch(_:)/DeadlinesTests.swift:63:4`;

/** Swift Testing's events of `script`: a test that is there, or what became of one so many seconds after START. */
function told(...script: ([kind: "function" | "suite", id: string] | [kind: string, id: string, at: number])[]) {
  const t = new Told(START * 1000);
  for (const [kind, id, at] of script) {
    if (at === undefined) t.line(JSON.stringify({ kind: "test", payload: { id, isParameterized: false, kind, name: "" }, version: 0 }));
    else t.line(JSON.stringify({ kind: "event", payload: { instant: { absolute: 1, since1970: START + at }, kind, messages: [], testID: id }, version: 0 }));
  }
  return t;
}
const after = (seconds: number) => (START + seconds) * 1000;

test("a test that stands still is named once its time is up, and not before", () => {
  const t = told(["function", look], ["testStarted", look, 5]);
  assert.equal(t.stuck(after(64)), undefined);
  assert.match(t.stuck(after(66))!, /^aLook\(\) has run for 60 s$/);
});

test("each test has its own time, also one of a suite, which lasts as long as all of its tests", () => {
  const t = told(["suite", suite], ["function", kept], ["function", look], ["testStarted", suite, 0],
    ["testStarted", kept, 1], ["testCaseStarted", kept, 1], ["testCaseEnded", kept, 21], ["testEnded", kept, 21], ["testStarted", look, 22]);
  assert.deepEqual(t.ended, [{ name: "DeadlinesTests/aSearch(_:)", seconds: 20 }]);
  assert.equal(t.stuck(after(81)), undefined);
  assert.match(t.stuck(after(83))!, /^aLook\(\)/);
});

test("tests that never begin, or never go on, are said too", () => {
  assert.equal(told().stuck(after(59)), undefined);
  assert.match(told().stuck(after(61))!, /^No test has begun/);
  assert.match(told(["function", look], ["testStarted", look, 1], ["testEnded", look, 2]).stuck(after(63))!, /^No test has begun/);
});
