// scripts/timers.ts: a line that sets a timer going says which it is with "timer:"; one that says so, or sets none, passes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { untold } from "../scripts/timers.ts";

const POLLS = [
  "const id = setInterval(() => look(), 5_000);",
  "await this.ctx.storage.setAlarm(Date.now() + POLL_MS);",
  "yield* Effect.sleep(Duration.seconds(5));",
  "Stream.tick(\"5 seconds\").pipe(Stream.mapEffect(() => look))",
  "Effect.repeat(look, Schedule.spaced(\"1 minute\"))",
  "Effect.schedule(look, Schedule.windowed(\"1 minute\"))",
  "Schedule.duration(\"5 minutes\")",
  "Schedule.cron(\"*/5 * * * *\")",
  "Effect.forever(look)",
  "const again = () => { look(); setTimeout(again, 60_000); };",
  "wall.every(MINUTE, look)",
  "this.every(this.timing.poll, look)",
];

test("each timer untold is refused", () => {
  for (const line of POLLS) assert.deepEqual(untold([line]), [`1:${line}`], line);
});

test("a timer that says which it is passes", () => {
  for (const line of POLLS) assert.deepEqual(untold([`${line} // timer: a heartbeat`]), [], line);
});

test("what sets no timer passes: a list's every, a word in a name", () => {
  assert.deepEqual(untold(["if (rows.every((r) => r.ok)) return;", "const sleepy = 1;", "type Schedule = string;", "alarmAt(x)"]), []);
});

test("each untold line is numbered from 1 among what was added", () => {
  assert.deepEqual(untold(["const a = 1;", "setInterval(f, 1);"]), ["2:setInterval(f, 1);"]);
});

test("read as code: a space before the arguments is a call, a call in a string or a comment is none", () => {
  for (const line of ["setTimeout (again, 60_000);", "const id = setInterval\t(look, 5_000);", "yield* Effect.sleep (\"5 seconds\");", "this.ctx.storage.setAlarm (at);", "wall.every (MINUTE, look)"]) {
    assert.deepEqual(untold([line]), [`1:${line}`], line);
  }
  for (const line of ['const help = "call setInterval(f, 1) to poll";', "// setTimeout(again, 1) would poll", "const s = `Schedule.spaced(\"1 minute\")`;", "/* Effect.repeat(look) */ const a = 1;"]) {
    assert.deepEqual(untold([line]), [], line);
  }
});
