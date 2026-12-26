// scripts/timers.ts: a line that sets a timer going says which it is with "timer:"; one that says so, or sets none, passes.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { addedLines, gitShowSpec, untold, untoldIn } from "../scripts/timers.ts";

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

test("a whole file is read, and a timer whose lines a change touched is told: one written over lines too", () => {
  const file = "export async function f() {\n  await Effect\n    .sleep(12);\n  const id = setInterval(look, 5_000); // timer: a heartbeat\n}\n";
  // the change added the line `.sleep(12)` alone
  assert.deepEqual(untoldIn(file, new Set([3])), ["2:  await Effect"]);
  // one the change did not touch, or one that says which it is, passes
  assert.deepEqual(untoldIn(file, new Set([1])), []);
  assert.deepEqual(untoldIn(file, new Set([4])), []);
  assert.deepEqual(untoldIn("await Effect // timer: a deadline\n  .sleep(12);\n", new Set([2])), []);
});

test("the lines a unified diff adds, file by file", () => {
  const diff = "diff --git a/station/src/a.ts b/station/src/a.ts\n--- a/station/src/a.ts\n+++ b/station/src/a.ts\n@@ -3,0 +4,2 @@ x\n+a\n+b\n@@ -10 +12 @@\n-c\n+d\ndiff --git a/cloud/src/gone.ts b/cloud/src/gone.ts\n--- a/cloud/src/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-e\n";
  assert.deepEqual([...addedLines(diff)].map(([f, s]) => [f, [...s]]), [["station/src/a.ts", [4, 5, 12]]]);
});

test("gitShowSpec avoids double colon for the index", () => {
  assert.equal(gitShowSpec(":", "station/src/a.ts"), ":station/src/a.ts");
  assert.equal(gitShowSpec("HEAD", "station/src/a.ts"), "HEAD:station/src/a.ts");
});

test("CLI --at : reads staged files from the git index", () => {
  const tmp = mkdtempSync(join(tmpdir(), "timers-test-"));
  const script = fileURLToPath(new URL("../scripts/timers.ts", import.meta.url));
  const file = "station/src/a.ts";
  // Strip inherited GIT_* vars (e.g. GIT_INDEX_FILE / GIT_DIR during pre-commit hooks) so git operates only on `tmp`.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  try {
    mkdirSync(join(tmp, "station/src"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: tmp, env });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: tmp, env });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp, env });

    writeFileSync(join(tmp, file), "export const a = 1;\n");
    execFileSync("git", ["add", file], { cwd: tmp, env });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: tmp, env });

    writeFileSync(join(tmp, file), "export const a = 1;\nsetInterval(() => {}, 5_000);\n");
    execFileSync("git", ["add", file], { cwd: tmp, env });
    const diffUntold = execFileSync("git", ["diff", "--cached", "-U0"], { cwd: tmp, env, encoding: "utf8" });
    const resUntold = spawnSync(process.execPath, [script, "--at", ":"], { cwd: tmp, env, input: diffUntold, encoding: "utf8" });
    assert.equal(resUntold.status, 1);
    assert.match(resUntold.stdout, /station\/src\/a\.ts:2:/);
    assert.doesNotMatch(resUntold.stderr, /fatal:/);

    writeFileSync(join(tmp, file), "export const a = 1;\nsetInterval(() => {}, 5_000); // timer: a heartbeat\n");
    execFileSync("git", ["add", file], { cwd: tmp, env });
    const diffTold = execFileSync("git", ["diff", "--cached", "-U0"], { cwd: tmp, env, encoding: "utf8" });
    const resTold = spawnSync(process.execPath, [script, "--at", ":"], { cwd: tmp, env, input: diffTold, encoding: "utf8" });
    assert.equal(resTold.status, 0);
    assert.equal(resTold.stdout, "");
    assert.doesNotMatch(resTold.stderr, /fatal:/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("addedLines ignores +++ content inside hunks, handles CRLF, quoted paths, and context hunks", () => {
  // An added line starting with `++ ` renders as `+++ ` inside a hunk and must not overwrite the file header.
  const plusPlusDiff = [
    "diff --git a/station/src/a.ts b/station/src/a.ts",
    "--- a/station/src/a.ts",
    "+++ b/station/src/a.ts",
    "@@ -1,0 +2,2 @@",
    "+++ count;",
    "+const x = 1;",
    "@@ -10,0 +13,1 @@",
    "+setInterval(look, 5_000);",
    "",
  ].join("\n");
  assert.deepEqual(
    [...addedLines(plusPlusDiff)].map(([f, s]) => [f, [...s]]),
    [["station/src/a.ts", [2, 3, 13]]],
  );

  // CRLF diffs must still skip deleted files (`+++ /dev/null`) and strip `\r` from paths.
  const crlfDiff = [
    "diff --git a/cloud/src/gone.ts b/cloud/src/gone.ts",
    "--- a/cloud/src/gone.ts",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-old",
    "diff --git a/station/src/b.ts b/station/src/b.ts",
    "--- a/station/src/b.ts",
    "+++ b/station/src/b.ts",
    "@@ -0,0 +1,1 @@",
    "+const ok = 1;",
    "",
  ].join("\r\n");
  assert.deepEqual(
    [...addedLines(crlfDiff)].map(([f, s]) => [f, [...s]]),
    [["station/src/b.ts", [1]]],
  );

  // Context lines in non-`-U0` diffs must not be marked added, and git-quoted paths must be unquoted.
  const contextAndQuoted = [
    'diff --git "a/station/src/caf\\303\\251.ts" "b/station/src/caf\\303\\251.ts"',
    '--- "a/station/src/caf\\303\\251.ts"',
    '+++ "b/station/src/caf\\303\\251.ts"\t2026-12-26',
    "@@ -1,3 +1,4 @@",
    " const a = 1;",
    "+const b = 2;",
    " const c = 3;",
    " const d = 4;",
    "",
  ].join("\n");
  assert.deepEqual(
    [...addedLines(contextAndQuoted)].map(([f, s]) => [f, [...s]]),
    [["station/src/café.ts", [2]]],
  );
});

test("untoldIn requires timer: inside a comment, not in type annotations, object keys, or strings", () => {
  const deceptive = [
    "const timer: ReturnType<typeof setTimeout> = setInterval(look, 5_000);",
    "const box = { timer: setTimeout(look, 1_000) };",
    'setInterval(() => log("timer: tick"), 5_000);',
    "setTimeout(() => log(`// timer: fake`), 1_000);",
  ];
  for (const line of deceptive) {
    assert.deepEqual(untold([line]), [`1:${line}`], line);
  }
  assert.deepEqual(untold(["setInterval(look, 5_000); /* timer: heartbeat */"]), []);
  assert.deepEqual(untoldIn("setInterval(look, 5_000);\r\n", new Set([1])), ["1:setInterval(look, 5_000);"]);
});

test("untoldIn does not let an inner timer comment excuse an undocumented outer timer", () => {
  const nestedUndocumentedOuter = [
    "setInterval(() => {",
    "  setTimeout(retry, 1_000); // timer: retry after failure",
    "}, 5_000);",
    "",
  ].join("\n");
  assert.deepEqual(untoldIn(nestedUndocumentedOuter, new Set([1, 2, 3])), ["1:setInterval(() => {"]);

  const nestedBothDocumented = [
    "setInterval(() => { // timer: heartbeat",
    "  setTimeout(retry, 1_000); // timer: retry after failure",
    "}, 5_000);",
    "",
  ].join("\n");
  assert.deepEqual(untoldIn(nestedBothDocumented, new Set([1, 2, 3])), []);

  const scheduleArgDocumented = [
    "Effect.repeat(",
    "  look,",
    '  Schedule.spaced("1 minute"), // timer: heartbeat',
    ");",
    "",
  ].join("\n");
  assert.deepEqual(untoldIn(scheduleArgDocumented, new Set([1, 2, 3, 4])), []);
});

test("timersIn catches bracket member access and parenthesized timer callees", () => {
  const variants = [
    'globalThis["setInterval"](look, 5_000);',
    'this.ctx.storage["setAlarm"](at);',
    'Effect["sleep"](12);',
    'Schedule["spaced"]("1 minute");',
    'Stream["tick"]("5 seconds");',
    'wall["every"](MINUTE, look);',
    "(setTimeout)(look, 1_000);",
    "(Effect.sleep)(12);",
  ];
  for (const line of variants) {
    assert.deepEqual(untold([line]), [`1:${line}`], line);
    assert.deepEqual(untold([`${line} // timer: a heartbeat`]), [], line);
  }
});

test("CLI refuses missing --at revision or unknown flags with exit code 2", () => {
  const script = fileURLToPath(new URL("../scripts/timers.ts", import.meta.url));
  const missingRev = spawnSync(process.execPath, [script, "--at"], { input: "", encoding: "utf8" });
  assert.equal(missingRev.status, 2);
  const badFlag = spawnSync(process.execPath, [script, "--unknown"], { input: "", encoding: "utf8" });
  assert.equal(badFlag.status, 2);
});
