// scripts/test-sleeps.ts: real waits in the tests are counted by file and held to a list that only falls.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MAIN_SCOPE_SOURCE, META_TRIGGER_SOURCE, PION_UNIT, PION_UNIT_SOURCE, SCOPE, SOURCE, baseCounts, judge, matchesFilter, parseCliArgs, parseDiffBaseMap, sideFiles, waits } from "../scripts/test-sleeps.ts";
import { LISTS, PICKS, TEST, collectReachable, createTrackedReader, extractSuiteArrayFiles, extractWindowsCheckSpecs, formalCoverageIssues, orphans, parseSparseRules, stripJsComments } from "../scripts/orphan-tests.ts";
import { CHECK_SPECS, checks as windowsChecks } from "../scripts/windows-checks.ts";
// @ts-expect-error untyped .mjs script without a .d.mts file
import { QUARANTINED_SUITES, SUITES } from "../scripts/pion-station-e2e-gate.mjs";

test("each way of waiting on the wall is counted, a comment's and a test clock's not", () => {
  assert.equal(waits("await new Promise((r) => setTimeout(r, 50));"), 1);
  assert.equal(waits("const t = setInterval(f, 10);"), 1);
  assert.equal(waits("await sleep(5);\nawait waitFor(() => ok, 20_000);\nawait until(\"x\", () => ok);"), 3);
  assert.equal(waits("std::thread::sleep(Duration::from_millis(10));\ntokio::time::sleep(d).await;\nthread::sleep(d);", "client/shell/src/tests.rs"), 3);
  assert.equal(waits("let _ = sleep_ms(w, 10)", "pion/x/tests/a.pion"), 1);
  assert.equal(waits("usleep(1000); nanosleep(&ts, NULL);", "pion/x/tests/a.c"), 2);
  assert.equal(waits("// await sleep(5) once\n/**\n * setTimeout( in a doc\n */\nyield* Effect.sleep(\"1 second\");"), 0);
  assert.equal(waits("tokio::time::sleep(d).await; // test-clock: the runtime is paused", "client/shell/src/tests.rs"), 0);
  assert.equal(waits("const asleep = 1; isUntil(x); waitForever;"), 0);
});

test("the tests in scope, and what scripts/side.sh runs left out", () => {
  for (const f of ["station/test/a.test.ts", "cloud/test/a.test.ts", "test/b.test.ts", "e2e/peer.ts", "pion/station-host/tests/e2e/c.test.ts", "pion/client-core/test/fb241-core-pion-e2e.test.mjs", "pion/station-host/host_connects/tests/src/d.pion", "client/shell/src/tests.rs", "client/shell/src/net.rs"]) assert.ok(SCOPE.test(f), f);
  for (const f of ["station/assets/a.mjs", "cloud/src/a.ts", "station/side/a.test.ts", "vendor/iroh/src/lib.rs", "pion/station-host/host_main/src/a.pion"]) assert.ok(!SCOPE.test(f), f);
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

test("read as code: a call in a string or a comment is none, a space before the arguments is a call", () => {
  // TypeScript, by its parser
  assert.equal(waits('assert.equal(waits("await sleep(5);"), 1);\nconst s = `setTimeout(f, 1)`;'), 0);
  assert.equal(waits("await sleep (5);\nsetTimeout\t(f, 1);\nawait until<string>(look, ok);"), 3);
  assert.equal(waits("x.sleep(5); Effect.sleep(5); await x.waitFor(ok);"), 1);
  // Each syntax must reach the parser even when it is the only call in the file.
  assert.equal(waits("until<string>(look, ok)"), 1);
  for (const file of ["x.ts", "x.js"]) {
    for (const src of ["obj.waitFor?.(ok)", "sleep_ms /* delay */ (1)", "sleep_us // next line\n(2)",
      "until\u0085(ready)", "setInterval\u200b(f, 10)", "// sleep\nw\\u0061itFor(ok)"]) {
      assert.equal(waits(src, file), 1, src);
    }
    assert.equal(waits("const untilNext = 0; const sleep = fn; const f = obj.waitFor;", file), 0);
  }
  // Rust, Pion and C, by their tokens
  assert.equal(waits('let s = "thread::sleep(d)"; // sleep(d)\n/* sleep(d) /* nested */ sleep(d) */\nlet r = r#"sleep(d)"#;', "client/shell/src/tests.rs"), 0);
  assert.equal(waits("std::thread::sleep (d);\nlet c = 'x'; fn f<'a>(x: &'a str) { tokio::time::sleep(d).await }", "client/shell/src/tests.rs"), 2);
  assert.equal(waits('let s = "sleep_ms(w, 1)"\nlet _ = sleep_ms (w, 10) // sleep_ms(w, 1)\n#|sleep_ms(w, 1)', "pion/x/tests/a.pion"), 1);
  assert.equal(waits('printf("usleep(1)"); /* usleep(1) */ usleep (1000);', "pion/x/tests/a.c"), 1);
});

test("against the base, each changed file counted again by this counter: a wait added fails, whatever else changed", () => {
  const counts = new Map([["a.ts", 2], ["b.ts", 1], ["c.ts", 1]]);
  const allow = { "a.ts": 2, "b.ts": 1, "c.ts": 1 };
  // a change (the counter or the lexer among it) that added a wait to a.ts and raised its allowance with it, and a
  // new file c.ts with one; b.ts lost none
  const base = new Map([["a.ts", 1], ["b.ts", 1], ["c.ts", 0]]);
  assert.deepEqual(judge(counts, allow, base).raised, [
    { file: "a.ts", now: 2, was: 1 },
    { file: "c.ts", now: 1, was: 0 },
  ]);
  assert.deepEqual(judge(counts, allow, new Map([["a.ts", 3], ["b.ts", 1], ["c.ts", 1]])).raised, []);
  // no base (`check.sh all`): the counts against the list alone
  assert.deepEqual(judge(counts, allow).raised, []);
  // the base's text counted by this counter: a wait the base had in a string is none there either
  assert.deepEqual(baseCounts(["t.ts", "new.ts"], (f) => (f === "t.ts" ? 'const s = "sleep(1)";\nawait sleep(1);' : undefined)), new Map([["t.ts", 1], ["new.ts", 0]]));
});

test("what scripts/side.sh runs is read from its commands, never its comments", () => {
  const tracked = ["e2e/rigs.ts", "station/test/a.test.ts", "station/test/b.test.ts", "station/test/c.test.ts"];
  const sh = [
    "# station/test/a.test.ts is not the side run's, though this comment names it",
    "  run e2e/rigs.ts   # and station/test/b.test.ts named after a command",
    'echo "#station/test/c.test.ts" # a quoted # is no comment',
  ].join("\n");
  assert.deepEqual([...sideFiles(sh, tracked)].sort(), ["e2e/rigs.ts", "station/test/c.test.ts"]);
});

test("parseDiffBaseMap follows renames (R) to their old path and keeps copies (C) and other statuses on the new path", () => {
  const nul = [
    "M", "a.ts",
    "A", "new.ts",
    "D", "gone.ts",
    "R099", "old/moved.rs", "pion/x/tests/moved.rs",
    "R098", "old/a.rs", "pion/x/tests/a.c",
    "R099", "docs/a.md", "pion/x/tests/a.ts",
    "C100", "old/copied.rs", "pion/x/tests/copied.rs",
    "",
  ].join("\0");
  assert.deepEqual(
    [...parseDiffBaseMap(nul).entries()],
    [
      ["a.ts", "a.ts"],
      ["new.ts", "new.ts"],
      ["gone.ts", "gone.ts"],
      ["pion/x/tests/moved.rs", "old/moved.rs"],
      ["pion/x/tests/a.c", "pion/x/tests/a.c"],
      ["pion/x/tests/a.ts", "pion/x/tests/a.ts"],
      ["pion/x/tests/copied.rs", "pion/x/tests/copied.rs"],
    ],
  );
  const diffMap = parseDiffBaseMap("R099\0old/moved.rs\0pion/x/tests/moved.rs\0");
  const baseFiles = new Map<string, string>([
    ["old/moved.rs", "fn t() { std::thread::sleep(d); }"],
  ]);
  const readBase = (f: string) => baseFiles.get(diffMap.get(f) ?? f);
  const base = baseCounts([...diffMap.keys()], readBase);
  assert.deepEqual(base, new Map([["pion/x/tests/moved.rs", 1]]));
  // Pure rename with unchanged waits passes when allow.json records the migrated baseline.
  const same = judge(new Map([["pion/x/tests/moved.rs", 1]]), { "pion/x/tests/moved.rs": 1 }, base);
  assert.deepEqual(same.off, []);
  assert.deepEqual(same.raised, []);
  // Adding even one wait during rename still fails `raised`, even if allow.json is raised in lockstep.
  const plusOne = judge(new Map([["pion/x/tests/moved.rs", 2]]), { "pion/x/tests/moved.rs": 2 }, base);
  assert.deepEqual(plusOne.off, []);
  assert.deepEqual(plusOne.raised, [{ file: "pion/x/tests/moved.rs", now: 2, was: 1 }]);

  // Bidirectional same-extension Rust rename classifies old text by oldPath, while keying results by newPath.
  const mixedSrc = "fn prod() { std::thread::sleep(d); }\n#[cfg(test)] mod t { fn a() { tokio::time::sleep(d).await; } }";
  // tests.rs (whole-file: 2) -> mixed.rs (cfg(test)-only: 1)
  const t2mMap = parseDiffBaseMap("R099\0client/shell/src/tests.rs\0client/shell/src/mixed.rs\0");
  const t2mBase = baseCounts(
    [...t2mMap.keys()],
    () => mixedSrc,
    (f) => t2mMap.get(f) ?? f,
  );
  assert.deepEqual(t2mBase, new Map([["client/shell/src/mixed.rs", 2]]));
  // mixed.rs (cfg(test)-only: 1) -> tests.rs (whole-file: 2)
  const m2tMap = parseDiffBaseMap("R099\0client/shell/src/mixed.rs\0client/shell/src/tests.rs\0");
  const m2tBase = baseCounts(
    [...m2tMap.keys()],
    () => mixedSrc,
    (f) => m2tMap.get(f) ?? f,
  );
  assert.deepEqual(m2tBase, new Map([["client/shell/src/tests.rs", 1]]));
  assert.deepEqual(
    judge(new Map([["client/shell/src/tests.rs", waits(mixedSrc, "client/shell/src/tests.rs")]]), { "client/shell/src/tests.rs": 2 }, m2tBase).raised,
    [{ file: "client/shell/src/tests.rs", now: 2, was: 1 }],
  );
});

test("pion unit *_test.pion files are in scope and checked inline via check.sh without parser gate", () => {
  const unitFiles = [
    "pion/station-host/host_sessions/src/foo_test.pion",
    "pion/app/packages/sfpages/src/bar_wbtest_test.pion",
    "pion/client-core/packages/sync/src/baz_test.pion",
  ];
  for (const f of unitFiles) {
    assert.ok(SCOPE.test(f), `SCOPE must cover ${f}`);
    assert.equal(waits("let _ = usleep(1000)", f), 1);
    assert.equal(waits("sleep_ms(w, 10)", f), 1);
    assert.equal(waits("sleep(1)", f), 1);
    assert.equal(waits("x.sleep(1)\n// sleep(1)\nsleep(1) // test-clock: fake clock", f), 0);
    assert.equal(waits('extern "C" fn usleep(usec : Int) -> Int\nfn Fake::until(self : Fake) -> Unit {}', f), 0);
    assert.equal(waits("fn until(&self, what: &str) {}", "client/shell/src/tests.rs"), 0);
    const raised = judge(new Map([[f, 1]]), { [f]: 1 }, new Map([[f, 0]])).raised;
    assert.deepEqual(raised, [{ file: f, now: 1, was: 0 }]);
  }
  assert.ok(!SCOPE.test("pion/station-host/host_sessions/src/foo.pion"));
  assert.ok(!SCOPE.test("pion/app/packages/sfpages/src/bar_test.pion.bak"));

  const checkSh = readFileSync(new URL("../scripts/check.sh", import.meta.url), "utf8");
  const mainMatch = checkSh.match(/sleeps_main='([^']+)'/);
  assert.ok(mainMatch, "scripts/check.sh must define sleeps_main for parser_gates");
  const mainTrigger = new RegExp(mainMatch[1]!);
  for (const f of unitFiles) {
    assert.equal(mainTrigger.test(f), false, `sleeps_main must not send ${f} to parsed()`);
  }
  assert.equal(mainTrigger.test("pion/station-host/tests/e2e/c.test.ts"), true);
  assert.equal(mainTrigger.test("client/shell/src/tests.rs"), true);
  assert.match(checkSh, /step --inline "the tests' real waits only fall \(pion unit tests\)" index node scripts\/test-sleeps\.ts --only-pion-unit \$sleeps_base/);
});

test("CLI filter flags (--without-pion-unit, --only-pion-unit) partition scope and reject --write", () => {
  const pionOnly = parseCliArgs(["--only-pion-unit"]);
  assert.equal(pionOnly.onlyPionUnit, true);
  assert.equal(pionOnly.withoutPionUnit, false);
  assert.equal(matchesFilter("pion/app/packages/sfpages/src/bar_test.pion", pionOnly), true);
  assert.equal(matchesFilter("pion/station-host/host_sessions/src/foo_test.pion", pionOnly), true);
  assert.equal(matchesFilter("pion/app/tests/e2e/foo.ts", pionOnly), false);
  assert.equal(matchesFilter("station/test/a.test.ts", pionOnly), false);

  const base = parseCliArgs(["--without-pion-unit"]);
  assert.equal(matchesFilter("pion/app/packages/sfpages/src/bar_test.pion", base), false);
  assert.equal(matchesFilter("pion/station-host/tests/e2e/foo.test.ts", base), true);
  assert.equal(matchesFilter("station/test/a.test.ts", base), true);

  assert.throws(() => parseCliArgs(["--without-pion-unit", "--only-pion-unit"]), /cannot be combined/);
  assert.throws(() => parseCliArgs(["--write", "--without-pion-unit"]), /cannot be combined/);
  assert.throws(() => parseCliArgs(["--write", "--only-pion-unit"]), /cannot be combined/);
  assert.throws(() => parseCliArgs(["--base"]), /requires a git ref/);
  assert.throws(() => parseCliArgs(["--bogus"]), /unknown argument/);
});

test("aliases imported or required from timer modules are counted without matching unrelated delay/pause functions", () => {
  // Named imports across all four module specifiers, including setInterval and string export names.
  assert.equal(waits('import { setTimeout as delay } from "node:timers/promises";\nawait delay(10);'), 1);
  assert.equal(waits('import { setTimeout as pause } from "timers/promises";\nawait pause(20);'), 1);
  assert.equal(waits('import { setInterval as every } from "node:timers";\nevery(10);'), 1);
  assert.equal(waits('import { "setTimeout" as wait } from "timers";\nwait(cb, 10);'), 1);
  // Alias used before its import line (module-scoped hoisting).
  assert.equal(waits('export const run = () => delay(5);\nimport { setTimeout as delay } from "node:timers/promises";'), 1);
  // Default and namespace imports, including property access, bracket access, destructuring, and .promises.
  assert.equal(waits('import timers from "node:timers/promises";\nawait timers.setTimeout(10);\nawait timers["setInterval"](5);'), 2);
  assert.equal(waits('import * as timers from "timers/promises";\nconst { setTimeout: pause } = timers;\nconst d = timers.setTimeout;\nawait pause(1); await d(2); await timers.setTimeout(3);'), 3);
  assert.equal(waits('import * as timers from "node:timers";\nconst { setTimeout: pause } = timers.promises;\nawait pause(1);'), 1);
  // CommonJS require() and dynamic import() forms (including var escaping an if block).
  assert.equal(waits('const { setTimeout: delay } = require("node:timers/promises");\nawait delay(10);', "x.cjs"), 1);
  assert.equal(waits('const { promises: { setTimeout: pause } } = require("node:timers");\nawait pause(10);', "x.js"), 1);
  assert.equal(waits('const d = require("timers/promises").setTimeout;\nawait d(10);', "x.js"), 1);
  assert.equal(waits('async function f() { const { setTimeout: pause } = await import("node:timers/promises"); await pause(10); }', "x.mjs"), 1);
  assert.equal(waits('if (ok) { var { setTimeout: pause } = require("node:timers/promises"); }\npause(10);', "x.js"), 1);
  assert.equal(waits('import timers = require("node:timers/promises");\nawait timers.setTimeout(10);', "x.ts"), 1);
  // Named imports for promises/default re-export the timer namespace.
  assert.equal(waits('import { promises as t } from "node:timers";\nconst { setTimeout: pause } = t;\nawait pause(10);'), 1);
  assert.equal(waits('import { default as t } from "node:timers/promises";\nconst { setTimeout: pause } = t;\nawait pause(10);'), 1);
  // Alias re-binding propagates alias status, while shadowing blocks it.
  assert.equal(waits('import { setTimeout as delay } from "node:timers/promises";\nconst pause = delay;\nawait pause(10);'), 1);
  assert.equal(waits('import { setTimeout as delay } from "node:timers/promises";\nfunction f(delay: () => void) { const pause = delay; pause(); }'), 0);
  // Waits inside destructuring defaults and computed property keys must still be counted.
  assert.equal(waits('const { wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = opts;'), 1);
  assert.equal(waits('const { a = setTimeout(f, 1), b: [c = sleep(5)] } = opts;'), 2);
  assert.equal(waits('const { [await until(ok)]: x } = o;'), 1);
  // test-clock: skips alias calls just like direct calls.
  assert.equal(waits('import { setTimeout as delay } from "node:timers/promises";\nawait delay(10); // test-clock: fake clock\nawait delay(20);'), 1);
  // Non-timer local functions, strings, comments, type-only imports, and setImmediate must NOT be counted.
  assert.equal(waits('function delay(ms: number) { return ms; }\nconst pause = () => 0;\ndelay(10); pause();'), 0);
  assert.equal(waits('const delay = paced();\nassert.equal(delay(0, { a: 80 }), 0);'), 0);
  assert.equal(waits('import type { setTimeout as delay } from "node:timers/promises";\ndelay(1);'), 0);
  assert.equal(waits('import { setImmediate as nextTick } from "node:timers/promises";\nawait nextTick();'), 0);
  assert.equal(waits('import { setTimeout as delay } from "node:timers/promises";\nconst s = "delay(10)"; // delay(20)\nfunction f() { const delay = () => 1; delay(); }\nfunction g(delay: () => void) { delay(); }\nfunction h() { function delay() {} delay(); }\ntry {} catch (delay) { (delay as () => void)(); }\nfor (const delay of xs) { delay(); }\nawait delay(30);'), 1);
  // Adding a timer-alias wait fails --base check even if allow.json is raised in lockstep.
  const before = baseCounts(["a.ts"], () => 'import { setTimeout as delay } from "node:timers/promises";\nawait delay(10);');
  const after = new Map([["a.ts", waits('import { setTimeout as delay } from "node:timers/promises";\nawait delay(10);\nawait delay(20);')]]);
  assert.deepEqual(judge(after, { "a.ts": 2 }, before).raised, [{ file: "a.ts", now: 2, was: 1 }]);
  // A tested pace of that name, called as the replica's own test calls it, is no wait.
  assert.equal(waits('const delay = paced();\nassert.equal(delay(1000, { recentCpu: 50 }), 0);\nassert.equal(delay(1000, { recentCpu: 80 }), 1000);'), 0);
});

test("scripts/check.sh sleeps_main stays aligned with SCOPE including cloud/test/", () => {
  const checkSh = readFileSync(new URL("../scripts/check.sh", import.meta.url), "utf8");
  const m = checkSh.match(/^sleeps_main='([^']+)'$/m);
  assert.ok(m, "sleeps_main found in scripts/check.sh");
  assert.equal(m[1], `${MAIN_SCOPE_SOURCE}|${META_TRIGGER_SOURCE}`, "sleeps_main stays strictly identical to test-sleeps.ts exports");
  const inlineBlock = checkSh.match(/STILLFAIL_TEST_SLEEPS_WITHOUT_PION_UNIT:-}" != 1 \] &&\s+touches '([^']+)' &&/);
  assert.ok(inlineBlock, "inline pion-unit trigger found in scripts/check.sh");
  assert.equal(inlineBlock[1], `${PION_UNIT_SOURCE}|${META_TRIGGER_SOURCE}`, "check.sh inline pion-unit trigger stays strictly identical to test-sleeps.ts exports");
  const sleepsMain = new RegExp(m[1]!);
  for (const f of [
    "station/test/a.test.ts",
    "cloud/test/lifecycle.test.ts",
    "test/b.test.ts",
    "e2e/peer.ts",
    "pion/station-host/tests/e2e/c.test.ts",
    "pion/client-core/test/fb241-core-pion-e2e.test.mjs",
    "pion/client-core/test/scale/asked.ts",
    "client/shell/src/tests.rs",
    "client/shell/src/net.rs",
    "client/shell/src/screen_dgram.rs",
    "client/iroh-wasm/src/lib.rs",
    "client/shell/tests/iroh_transport_contract.rs",
    "libs/mesh-transport/src/lib.rs",
    "libs/mesh-transport/tests/backup_timing_matrix.rs",
    "station/native/mesh/src/lib.rs",
    "station/native/rescue/src/direct.rs",
    "station/native/rescue/tests/direct_dial_security.rs",
    "station/native/screen/src/encode.rs",
    "station/native/screen-linux/src/x11.rs",
  ]) {
    assert.ok(SCOPE.test(f), `SCOPE matches ${f}`);
    assert.ok(sleepsMain.test(f), `sleeps_main matches ${f}`);
  }
  for (const f of [
    "pion/app/native/station_own_test.c",
    "pion/station-host/host_upkeep/native/command_win_test.c",
    "pion/station-main/packages/station_sys/native/station_sys_test.c",
  ]) {
    assert.ok(SCOPE.test(f), `SCOPE matches ${f}`);
    assert.ok(PION_UNIT.test(f), `PION_UNIT matches ${f}`);
    assert.ok(!sleepsMain.test(f), `sleeps_main excludes inline unit test ${f}`);
  }
  for (const f of [
    "station/assets/a.mjs",
    "cloud/src/a.ts",
    "vendor/netwatch/src/lib.rs",
    "vendor/iroh/src/endpoint.rs",
    "pion/station-host/host_main/src/a.pion",
  ]) {
    assert.ok(!SCOPE.test(f), `SCOPE excludes ${f}`);
    assert.ok(!sleepsMain.test(f), `sleeps_main excludes ${f}`);
  }
  const cSide = sideFiles(
    "cc -o out pion/client-core/packages/core_abi/native/core_abi_test.c # pion/app/native/station_own_test.c",
    ["pion/client-core/packages/core_abi/native/core_abi_test.c", "pion/app/native/station_own_test.c"],
  );
  assert.deepEqual([...cSide], ["pion/client-core/packages/core_abi/native/core_abi_test.c"]);
  // sideFiles requires whole shell argument boundaries (allows quotes, `=`, globs, and leading `../`).
  const boundedSide = sideFiles(
    [
      'cc pion/x_test.cpp nested/pion/x_test.c nested/../pion/x_test.c pion/x_test.c.in',
      'run "../pion/station-host/tests/peer_multistation_e2e.mjs" FILE=pion/ok_test.c pion/glob/*.test.ts',
    ].join("\n"),
    [
      "pion/x_test.c",
      "pion/station-host/tests/peer_multistation_e2e.mjs",
      "pion/ok_test.c",
      "pion/glob/a.test.ts",
    ],
  );
  assert.deepEqual(
    [...boundedSide].sort(),
    ["pion/glob/a.test.ts", "pion/ok_test.c", "pion/station-host/tests/peer_multistation_e2e.mjs"],
  );
  // C function definitions are skipped while calls are counted, and Win32 Sleep/SleepEx count as waits.
  assert.equal(waits("static int until(int (*fn)(void)) { return fn(); }\nint main(void) { return until(ok); }", "pion/app/native/a_test.c"), 1);
  assert.equal(waits("Sleep(1000);\nSleepEx(100, 0);\nx.Sleep(1);\n// Sleep(5)", "pion/app/native/b_test.c"), 2);
  // Editing scripts/check.sh alone still runs test/test-sleeps.test.ts, and check.sh disables path quoting.
  const selfTestMatch = checkSh.match(/if \[ \$tests_ran = 0 \] && touches '([^']+)'; then\s+parsed "the tests' real waits check's own test"/);
  assert.ok(selfTestMatch, "scripts/check.sh must trigger test/test-sleeps.test.ts");
  for (const p of ["scripts/check.sh", "scripts/side.sh", "scripts/orphan-tests.ts", "scripts/pion-station-e2e-gate.mjs", "scripts/windows-checks.ts", "pion/station-host/tests/ci-tap-suites.json"]) {
    assert.equal(new RegExp(selfTestMatch[1]!).test(p), true, `self-test trigger must match ${p}`);
  }
  assert.match(checkSh, /git -c core\.quotePath=false diff --name-only "\$range"/);
  assert.match(checkSh, /git -c core\.quotePath=false ls-files/);
  // An unregistered setTimeout/sleep in cloud/test/ is rejected by both allowlist and --base checks.
  const file = "cloud/test/new-wait.test.ts";
  assert.ok(SCOPE.test(file) && sleepsMain.test(file));
  const after = new Map([[file, waits("await new Promise((r) => setTimeout(r, 10));\nawait sleep(5);", file)]]);
  const res = judge(after, {}, baseCounts([file], () => ""));
  assert.deepEqual(res.off, [{ file, now: 2, allowed: undefined }]);
  assert.deepEqual(res.raised, [{ file, now: 2, was: 0 }]);
});

test("non-TS call prefilter keeps line splices, comments, raw idents, and avoids non-calls", () => {
  assert.equal(waits("sleep\\\n(10);", "pion/app/native/a_test.c"), 1);
  assert.equal(waits("sleep /* wait */ (10);", "pion/app/native/a_test.c"), 1);
  assert.equal(waits("sleep // wait\n(10);", "pion/app/native/a_test.pion"), 1);
  assert.equal(waits("r#sleep(d);", "client/shell/src/tests.rs"), 1);
  assert.equal(waits("SleepEx (10, 0);", "pion/app/native/a_test.c"), 1);
  assert.equal(waits("foo_sleep(10); let until_ok = true; // until", "pion/app/native/a_test.pion"), 0);
  assert.equal(waits("fn a() { let until = 1; assert(until == 1); }", "pion/app/native/a_test.pion"), 0);
});

test("first-party Rust production files scan only #[cfg(test)] / #[cfg(all(test, ...))] items", () => {
  const prod = "client/shell/src/net.rs";
  // Production waits outside #[cfg(test)] are ignored.
  assert.equal(waits("fn prod() { std::thread::sleep(d); tokio::time::sleep(d).await; }", prod), 0);
  // Pseudo #[cfg(test)] in comments, strings, or raw strings never triggers scanning.
  assert.equal(
    waits(
      [
        "// #[cfg(test)]",
        "/* #[cfg(test)] */",
        'let a = "#[cfg(test)] mod s { std::thread::sleep(d); }";',
        'let b = r#"#[cfg(test)] mod r { tokio::time::sleep(d).await; }"#;',
        "fn after() { std::thread::sleep(d); }",
      ].join("\n"),
      prod,
    ),
    0,
  );
  // Non-test-only cfg predicates are ignored.
  assert.equal(
    waits(
      [
        "#[cfg(not(test))] fn a() { std::thread::sleep(d); }",
        "#[cfg(any(test, unix))] fn b() { std::thread::sleep(d); }",
        "#[cfg(all(not(test), unix))] fn c() { std::thread::sleep(d); }",
        "#[cfg_attr(test, allow(dead_code))] fn d() { std::thread::sleep(d); }",
      ].join("\n"),
      prod,
    ),
    0,
  );
  // Real #[cfg(test)] items tested individually so false positives and false negatives cannot cancel.
  assert.equal(waits("fn prod_before() { std::thread::sleep(d); }", prod), 0);
  assert.equal(
    waits(
      [
        "#[cfg(test)]",
        "mod tests {",
        "    fn sleep() {}",
        "    fn one() {",
        "        std::thread::sleep(d);",
        "        tokio::time::sleep(d).await; // test-clock: paused",
        "    }",
        "}",
      ].join("\n"),
      prod,
    ),
    1,
  );
  assert.equal(waits("#[cfg(test)]\n#[allow(dead_code)]\nmod t { fn two() { tokio::time::sleep(d); } }", prod), 1);
  assert.equal(
    waits(
      [
        "#[cfg(all(test, unix))]",
        "async fn foo<T>(x: T)",
        "where",
        "    T: Send,",
        "    T: Sync,",
        "{",
        "    tokio::time::sleep(d).await;",
        "}",
        "fn prod_after() { tokio::time::sleep(d).await; }",
      ].join("\n"),
      prod,
    ),
    1,
  );
  assert.equal(waits("#[cfg(all(unix, test))] const SLEEP_ITEM: u32 = 1;\nfn prod() { std::thread::sleep(d); }", prod), 0);
  // Macro invocation blocks end at their matching `}` without swallowing following production functions.
  assert.equal(
    waits(
      [
        "#[cfg(test)]",
        "thread_local! { static X: std::cell::Cell<u32> = const { std::cell::Cell::new(0) }; }",
        "fn prod() { std::thread::sleep(d); }",
      ].join("\n"),
      prod,
    ),
    0,
  );
  assert.equal(
    waits(
      [
        "#[cfg(test)]",
        "thread_local! { static X: () = { std::thread::sleep(d); }; }",
        "fn prod() { std::thread::sleep(d); }",
      ].join("\n"),
      prod,
    ),
    1,
  );
  assert.equal(
    waits(
      [
        "#[cfg(test)]",
        "foo::bar! { static X: () = { std::thread::sleep(d); }; }",
        "fn prod() { std::thread::sleep(d); }",
      ].join("\n"),
      prod,
    ),
    1,
  );
  assert.equal(waits("#[cfg(test)] foo!(std::thread::sleep(d));\nfn prod() { std::thread::sleep(d); }", prod), 1);
  assert.equal(waits("#[cfg(test)] foo![std::thread::sleep(d)];\nfn prod() { std::thread::sleep(d); }", prod), 1);
  // Statements and const/static items scan past generic commas and block initializers to the top-level `;`.
  assert.equal(
    waits(
      "#[cfg(test)] let _: Result<(), ()> = { std::thread::sleep(d); Ok(()) };\nfn prod() { std::thread::sleep(d); }",
      prod,
    ),
    1,
  );
  assert.equal(
    waits(
      "#[cfg(test)] const X: Result<(), ()> = { std::thread::sleep(d); Ok(()) };\nfn prod() { std::thread::sleep(d); }",
      prod,
    ),
    1,
  );
  // Comparison `<` in let statements never swallows `;`, and const-generic or condition blocks do not end the item early.
  assert.equal(waits("#[cfg(test)] let b = x < 1;\nfn prod() { std::thread::sleep(d); }", prod), 0);
  assert.equal(
    waits("#[cfg(test)] if { cond() } { std::thread::sleep(d); }\nfn prod() { std::thread::sleep(d); }", prod),
    1,
  );
  assert.equal(
    waits("#[cfg(test)] if a < b { std::thread::sleep(d); }\nfn prod() { std::thread::sleep(d); }", prod),
    1,
  );
  assert.equal(
    waits("#[cfg(test)] fn f() -> Arr<{ 1 }> { std::thread::sleep(d); }\nfn prod() { std::thread::sleep(d); }", prod),
    1,
  );
  // Nested generics inside a control-flow turbofish and standalone blocks following if/else bodies.
  assert.equal(
    waits("#[cfg(test)] if Result::<Option<u8>, ()>::Ok(None).is_ok() { std::thread::sleep(d); }", prod),
    1,
  );
  assert.equal(waits("#[cfg(test)] if flag { return; }\n{ std::thread::sleep(d); }", prod), 0);
  assert.equal(
    waits("#[cfg(test)] if { cond() } { std::thread::sleep(d); }\n{ std::thread::sleep(d); }", prod),
    1,
  );
  assert.equal(
    waits("#[cfg(test)] if let Some(x) = { get() } { std::thread::sleep(d); }\n{ std::thread::sleep(d); }", prod),
    1,
  );
  assert.equal(
    waits("#[cfg(test)] if flag { return; } else if { cond() } { std::thread::sleep(d); }\n{ std::thread::sleep(d); }", prod),
    1,
  );
  // Pattern destructuring blocks, closed turbofish generics, comparison `>`, let-chains, and else-if-let.
  assert.equal(
    waits("#[cfg(test)] if let InputOp::Paste { .. } = op { std::thread::sleep(d); }\n{ std::thread::sleep(d); }", prod),
    1,
  );
  assert.equal(
    waits("#[cfg(test)] for Point { x, .. } in points { std::thread::sleep(d); }\n{ std::thread::sleep(d); }", prod),
    1,
  );
  assert.equal(
    waits("#[cfg(test)] if value == None::<u8> { return; }\nstd::thread::sleep(d);", prod),
    0,
  );
  assert.equal(
    waits("#[cfg(test)] if a > { b() } { std::thread::sleep(d); }\n{ std::thread::sleep(d); }", prod),
    1,
  );
  assert.equal(
    waits("#[cfg(test)] if let S { a } = x && let T { b } = y { std::thread::sleep(d); }\n{ std::thread::sleep(d); }", prod),
    1,
  );
  assert.equal(
    waits("#[cfg(test)] if flag { return; } else if let InputOp::Paste { .. } = op { std::thread::sleep(d); }\n{ std::thread::sleep(d); }", prod),
    1,
  );
  // Const generic blocks inside control-flow turbofish and generic path patterns before `=`.
  assert.equal(
    waits("#[cfg(test)] if a::<u8, { 1 + 1 }>() > { b() } { std::thread::sleep(d); }\n{ std::thread::sleep(d); }", prod),
    1,
  );
  assert.equal(
    waits("#[cfg(test)] if let None::<u8> = value { return; }\nstd::thread::sleep(d);", prod),
    0,
  );
  // Parameter / field attributes balance generics and stop at `,` without bleeding into production code.
  assert.equal(
    waits(
      [
        "fn with_param(a: i32, #[cfg(test)] parked: Option<()>) {",
        "    std::thread::sleep(d);",
        "}",
        "struct S { #[cfg(test)] flag: bool, x: u8 }",
        "impl S { fn run(&self) { tokio::time::sleep(d).await; } }",
      ].join("\n"),
      prod,
    ),
    0,
  );
  assert.equal(
    waits(
      [
        "struct G {",
        "    #[cfg(test)] f: Result<(), ()>,",
        "    prod_next: (),",
        "}",
        "impl G { fn run(&self) { std::thread::sleep(d); } }",
      ].join("\n"),
      prod,
    ),
    0,
  );
  assert.equal(
    waits(
      [
        "struct G2 {",
        "    #[cfg(test)] f: Arr<{ std::thread::sleep(d) }, ()>,",
        "    prod_next: (),",
        "}",
        "impl G2 { fn run(&self) { std::thread::sleep(d); } }",
      ].join("\n"),
      prod,
    ),
    1,
  );
  // Inline #[cfg(test)] if/else scans both branches and stops before subsequent production code.
  assert.equal(
    waits(
      [
        "fn paced(flag: bool) {",
        "    #[cfg(test)]",
        "    if flag {",
        "        tokio::time::sleep(d).await;",
        "    } else {",
        "        std::thread::sleep(d);",
        "    }",
        "    tokio::time::sleep(d).await;",
        "}",
      ].join("\n"),
      prod,
    ),
    2,
  );
  // Pure test Rust files still scan the whole file without #[cfg(test)].
  assert.equal(waits("fn helper() { std::thread::sleep(d); }", "client/shell/src/tests.rs"), 1);
  assert.equal(waits("fn helper() { std::thread::sleep(d); }", "client/shell/tests/a.rs"), 1);
});

test("pipeline check-base sparse checkout includes every tracked MAIN_SCOPE_SOURCE file without binary fixtures", () => {
  const root = join(import.meta.dirname, "..");
  const yml = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");
  const m = yml.match(/INPUT_SPARSE_CHECKOUT: &check-base-sparse \|\n((?:            .*\n)+)/);
  assert.ok(m, "&check-base-sparse found in .github/workflows/pipeline.yml");
  const rules = m[1]!.split("\n").map((l) => l.replace(/^            /, "")).join("\n");
  const dir = mkdtempSync(join(tmpdir(), "test-sleeps-sparse-"));
  try {
    const rf = join(dir, "rules");
    writeFileSync(rf, rules);
    const trackedBuf = execFileSync("git", ["ls-files", "-z"], { cwd: root, maxBuffer: 16 << 20 });
    const tracked = trackedBuf.toString("utf8").split("\0").filter(Boolean);
    const selected = new Set(
      execFileSync("git", ["sparse-checkout", "check-rules", "--no-cone", "--rules-file", rf, "-z"], {
        cwd: root,
        input: trackedBuf,
        encoding: "utf8",
        maxBuffer: 16 << 20,
      }).split("\0").filter(Boolean),
    );
    const mainScope = new RegExp(MAIN_SCOPE_SOURCE);
    const sourceExt = /\.(ts|mts|cts|js|mjs|cjs|rs|pion|c)$/;
    const missing = tracked.filter((f) => mainScope.test(f) && sourceExt.test(f) && !PION_UNIT.test(f) && !selected.has(f));
    assert.deepEqual(missing, [], "every tracked MAIN_SCOPE_SOURCE non-unit file must be checked out in check-base");
    const binaryFixtures = [...selected].filter((f) => /^pion\/client-core\/test\/.*\.(sqlite\.gz|json\.gz|json\.br)$/.test(f));
    assert.deepEqual(binaryFixtures, [], "binary fixtures under pion/client-core/test/ must stay excluded from check-base");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseDiffBaseMap rejects cross-scope rename quota inheritance from pure side or unscoped paths", () => {
  const isBaseScoped = (oldPath: string) => SCOPE.test(oldPath) && SOURCE.test(oldPath) && oldPath !== "e2e/pair.ts";
  const nul = [
    "R099", "e2e/pair.ts", "e2e/moved-pair.ts",
    "R099", "station/side/cursor-e2e.ts", "station/test/cursor-e2e.ts",
    "R099", "station/test/old.test.ts", "station/test/new.test.ts",
    "",
  ].join("\0");
  assert.deepEqual(
    [...parseDiffBaseMap(nul, isBaseScoped).entries()],
    [
      ["e2e/moved-pair.ts", "e2e/moved-pair.ts"],
      ["station/test/cursor-e2e.ts", "station/test/cursor-e2e.ts"],
      ["station/test/new.test.ts", "station/test/old.test.ts"],
    ],
  );
});

test("formalCoverageIssues enforces all 5 invariants with 0 real-repo issues, and catches promotions & sparse/plan gaps", () => {
  const root = join(import.meta.dirname, "..");
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
  const read = createTrackedReader(root);
  assert.deepEqual(formalCoverageIssues(tracked, read, { lists: LISTS, picks: PICKS }), []);

  const side = sideFiles(read("scripts/side.sh"), tracked);
  assert.equal(side.has("station/side/pion-station-sessions-host-e2e.test.ts"), false);
  assert.equal(side.has("station/side/pion-station-cli-e2e.test.ts"), true);
  assert.equal(side.has("pion/station-host/tests/e2e/weixin-worker.test.ts"), true);

  // Promoting side.sh's weixin-worker.test.ts via workflow / synthetic CHECK_SPECS / package.json / printf|xargs triggers invariant #1.
  const target = "pion/station-host/tests/e2e/weixin-worker.test.ts";
  const withWindowsFixture = (entries: string, suffix = "") => (f: string) => f === "scripts/windows-checks.ts"
    ? `export const CHECK_SPECS = [\n${entries}\n];\n${suffix}`
    : read(f);
  for (const [label, patch] of [
    ["pion-station-main.yml", (f: string, s: string) => f === ".github/workflows/pion-station-main.yml" ? `${s}\n  p:\n    steps:\n      - run: node --test ${target}\n` : s],
    ["windows-checks.ts", (f: string, s: string) => f === "scripts/windows-checks.ts" ? `export const CHECK_SPECS = [\n  { name: "Extra", files: ["${target}"] },\n];\n` : s],
    ["package.json", (f: string, s: string) => f === "package.json" ? s.replace('"test": "node scripts/native.ts run cli -- node test/run-files.mjs \\"test/**/*.test.ts\\""', `"test": "node --test ${target}"`) : s],
    ["printf | xargs", (f: string, s: string) => f === ".github/workflows/pion-ui.yml" ? `${s}\n  p:\n    steps:\n      - run: printf '%s\\n' ${target} | xargs node --test\n` : s],
  ] as const) {
    const issues = formalCoverageIssues(tracked, (f) => patch(f, read(f)), { lists: LISTS, picks: PICKS });
    assert.ok(issues.some((i) => i.startsWith(`${target}:`) && i.includes("scripts/side.sh")), `${label}: must flag side.sh overlap, got ${JSON.stringify(issues)}`);
  }

  // Synthetic CHECK_SPECS fixtures (independent of real file formatting): quoted | in testArgs, glob files, whitespace/zero-match, --test bypass, positional testArgs, and --test-reporter option.
  const sideExtraTest = "station/side/extra.test.ts";
  const winRawNonTest = "station/side/test-extra.ts";
  const readWith = (extra: Record<string, string>, entries: string, suffix = "") => (f: string) => {
    if (f in extra) return extra[f]!;
    return withWindowsFixture(entries, suffix)(f);
  };
  const winPipeRead = readWith(
    { [winRawNonTest]: "export {};\n" },
    `  { name: "Pipe", files: ["cloud/test/install-windows.test.ts", "${winRawNonTest}"], testArgs: [String.raw\`--test-name-pattern='a|TurnsRun|zero-Node'\`] },`,
  );
  assert.equal(
    collectReachable([...tracked, winRawNonTest], winPipeRead, { lists: LISTS, picks: PICKS }, { formalOnly: true, extraKnown: side }).run.has(winRawNonTest),
    true,
    "structured CHECK_SPECS with quoted | must capture non-TEST entry in files",
  );
  const winPipeIssues = formalCoverageIssues([...tracked, winRawNonTest], winPipeRead, { lists: LISTS, picks: PICKS });
  for (const needle of ["SCOPE", "sleeps_main"]) {
    assert.ok(winPipeIssues.some((i) => i.startsWith(`${winRawNonTest}:`) && i.includes(needle)), `CHECK_SPECS quoted | must flag ${needle}: ${JSON.stringify(winPipeIssues)}`);
  }
  const winGlobIssues = formalCoverageIssues(
    [...tracked, winRawNonTest],
    readWith({ [winRawNonTest]: "export {};\n" }, `  { name: "Glob", files: ["station/side/test-*.ts"] },`),
    { lists: LISTS, picks: PICKS },
  );
  for (const needle of ["SCOPE", "sleeps_main"]) {
    assert.ok(winGlobIssues.some((i) => i.startsWith(`${winRawNonTest}:`) && i.includes(needle)), `CHECK_SPECS glob files must flag ${needle}: ${JSON.stringify(winGlobIssues)}`);
  }
  const winCmdTestIssues = formalCoverageIssues(
    tracked,
    withWindowsFixture(`  { name: "Bypass", files: ["cloud/test/install-windows.test.ts"], command: "node --test $FILES ${winRawNonTest}" },`),
    { lists: LISTS, picks: PICKS },
  );
  assert.ok(winCmdTestIssues.some((i) => i.includes("scripts/windows-checks.ts") && i.includes("command must not invoke --test directly")), `command with --test must fail: ${JSON.stringify(winCmdTestIssues)}`);
  const winPositionalIssues = formalCoverageIssues(
    tracked,
    withWindowsFixture(`  { name: "Pos", files: ["cloud/test/install-windows.test.ts"], testArgs: ["${winRawNonTest}"] },`),
    { lists: LISTS, picks: PICKS },
  );
  assert.ok(winPositionalIssues.some((i) => i.includes("scripts/windows-checks.ts") && i.includes("node --test args must not contain positional paths")), `positional testArgs must fail: ${JSON.stringify(winPositionalIssues)}`);
  const winSpaceIssues = formalCoverageIssues(
    tracked,
    withWindowsFixture(`  { name: "Space", files: ["a.test.ts b.ts"] },`),
    { lists: LISTS, picks: PICKS },
  );
  assert.ok(winSpaceIssues.some((i) => i.includes("files entry must not contain whitespace")), `whitespace in files must fail: ${JSON.stringify(winSpaceIssues)}`);
  const winMissingIssues = formalCoverageIssues(
    tracked,
    withWindowsFixture(`  { name: "Missing", files: ["station/side/does-not-exist.ts"] },`),
    { lists: LISTS, picks: PICKS },
  );
  assert.ok(winMissingIssues.some((i) => i.includes("matches no tracked file")), `zero-match files entry must fail: ${JSON.stringify(winMissingIssues)}`);
  const winEmptyNodeTestIssues = formalCoverageIssues(
    tracked,
    withWindowsFixture(`  { name: "Side", cwd: "station/side", prefix: "cd station/side &&", files: [] },`),
    { lists: LISTS, picks: PICKS },
  );
  assert.ok(winEmptyNodeTestIssues.some((i) => i.includes("node --test entry requires non-empty files")), `structured node --test with empty files must fail: ${JSON.stringify(winEmptyNodeTestIssues)}`);
  assert.deepEqual(
    formalCoverageIssues(tracked, withWindowsFixture(`  { name: "CmdEmpty", files: [], command: "echo ok" },`), { lists: LISTS, picks: PICKS }),
    [],
    "command entry with empty files remains valid",
  );
  const winRelGlobRead = withWindowsFixture(`  { name: "RelGlob", files: ["./cloud/test/install-move-windows*.ts"] },`);
  assert.equal(
    collectReachable(tracked, winRelGlobRead, { lists: LISTS, picks: PICKS }, { formalOnly: true, extraKnown: side }).run.has("cloud/test/install-move-windows.test.ts"),
    true,
    "normalized ./ glob must match cloud/test/install-move-windows.test.ts",
  );
  assert.deepEqual(formalCoverageIssues(tracked, winRelGlobRead, { lists: LISTS, picks: PICKS }), []);
  const reporterPath = "scripts/reporter.mjs";
  const winReporterRead = readWith(
    { [reporterPath]: "export {};\n" },
    `  { name: "Rep", files: ["cloud/test/install-windows-waiting.test.ts"], testArgs: ["--test-reporter", "./scripts/reporter.mjs"] },`,
  );
  assert.equal(
    collectReachable([...tracked, reporterPath], winReporterRead, { lists: LISTS, picks: PICKS }, { formalOnly: true, extraKnown: side }).run.has(reporterPath),
    false,
    "--test-reporter option value must not be treated as a formal test file",
  );
  assert.deepEqual(formalCoverageIssues([...tracked, reporterPath], winReporterRead, { lists: LISTS, picks: PICKS }), []);
  const winOutsideIssues = formalCoverageIssues(
    tracked,
    withWindowsFixture(`  { name: "Ok", files: ["cloud/test/install-windows.test.ts"] },`, `const _unused = String.raw\`node --test ${target}\`;\n`),
    { lists: LISTS, picks: PICKS },
  );
  assert.deepEqual(winOutsideIssues, [], "constant outside CHECK_SPECS must not be treated as a spec entry");
  const winBadIssues = formalCoverageIssues(
    tracked,
    withWindowsFixture(`  { name: "Bad", files: ["cloud/test/install-windows.test.ts"], command: dynamicCmd },`),
    { lists: LISTS, picks: PICKS },
  );
  assert.ok(winBadIssues.some((i) => i.includes("scripts/windows-checks.ts") && i.includes("unrecognized entry in CHECK_SPECS")), `non-literal CHECK_SPECS entry must fail: ${JSON.stringify(winBadIssues)}`);
  const winGuardIssues = formalCoverageIssues(
    tracked,
    withWindowsFixture(`  { name: "Guard", files: ["pion/station-host/tests/windows_lifecycle.mjs"], command: "test -f cloud/src/install-windows.ts && node $FILES" },`),
    { lists: LISTS, picks: PICKS },
  );
  assert.deepEqual(winGuardIssues, [], "non-test file guard `test -f cloud/src/install-windows.ts &&` must not be flagged");

  // Runtime exports must stay 1:1 with static array extraction, and spread/duplicate `file` keys must fail.
  const expectedWinSpecs = CHECK_SPECS.map((s) => {
    if ("command" in s) return { files: [...s.files], command: s.command };
    const out: { files: string[]; prefix?: string; nodeArgs?: string[]; testArgs?: string[] } = { files: [...s.files] };
    if (s.prefix !== undefined) out.prefix = s.prefix;
    if (s.nodeArgs !== undefined) out.nodeArgs = [...s.nodeArgs];
    if (s.testArgs !== undefined) out.testArgs = [...s.testArgs];
    return out;
  });
  assert.deepEqual(
    extractWindowsCheckSpecs(stripJsComments(read("scripts/windows-checks.ts"))),
    { specs: expectedWinSpecs, unrecognized: 0, issues: [] },
  );
  assert.equal(windowsChecks.length, CHECK_SPECS.length);
  for (let i = 0; i < CHECK_SPECS.length; i++) {
    const spec = CHECK_SPECS[i]!;
    assert.equal(windowsChecks[i]![0], spec.name);
    for (const f of spec.files) {
      const shown = spec.cwd ? f.slice(spec.cwd.length + 1) : f;
      assert.ok(windowsChecks[i]![1].includes(shown), `derived checks[${i}] must include ${shown}`);
    }
  }
  assert.deepEqual(
    extractSuiteArrayFiles(stripJsComments(read("scripts/pion-station-e2e-gate.mjs")), "SUITES"),
    { files: (SUITES as readonly { file: string }[]).map((s) => s.file), unrecognized: 0 },
  );
  assert.deepEqual(
    extractSuiteArrayFiles(stripJsComments(read("scripts/pion-station-e2e-gate.mjs")), "QUARANTINED_SUITES"),
    { files: (QUARANTINED_SUITES as readonly { file: string }[]).map((s) => s.file), unrecognized: 0 },
  );
  assert.ok(extractSuiteArrayFiles('export const SUITES = [{ file: "a.test.ts", ...{ file: "station/side/extra.test.ts" } }];', "SUITES").unrecognized >= 1);
  assert.ok(extractSuiteArrayFiles('export const SUITES = [{ file: "a.test.ts", "file": "station/side/extra.test.ts" }];', "SUITES").unrecognized >= 1);

  // P1-1: explicit LISTS entries (non-TEST name and JSON quoted key) and known side files (including .c) are caught in formalOnly.
  const gateExtra = "station/side/test-extra.ts";
  const gateExtraIssues = formalCoverageIssues([...tracked, gateExtra], (f) => {
    if (f === gateExtra) return "export {};\n";
    if (f === "scripts/pion-station-e2e-gate.mjs") {
      return read(f).replace(
        "export const SUITES = [",
        'export const SUITES = [\n  { id: "extra", kind: "node-test", file: "station/side/test-extra.ts", timeoutSec: 30, minTests: 1 },',
      );
    }
    return read(f);
  }, { lists: LISTS, picks: PICKS });
  for (const needle of ["SCOPE", "sleeps_main"]) {
    assert.ok(gateExtraIssues.some((i) => i.startsWith(`${gateExtra}:`) && i.includes(needle)), `SUITES extra must flag ${needle}: ${JSON.stringify(gateExtraIssues)}`);
  }
  const gateQuotedIssues = formalCoverageIssues([...tracked, sideExtraTest], (f) => {
    if (f === sideExtraTest) return "export {};\n";
    if (f === "scripts/pion-station-e2e-gate.mjs") {
      return read(f).replace(
        "export const SUITES = [",
        `export const SUITES = [\n  { "id": "extra", "kind": "node-test", "file": "${sideExtraTest}", "timeoutSec": 30, "minTests": 1 },`,
      );
    }
    return read(f);
  }, { lists: LISTS, picks: PICKS });
  for (const needle of ["SCOPE", "sleeps_main"]) {
    assert.ok(gateQuotedIssues.some((i) => i.startsWith(`${sideExtraTest}:`) && i.includes(needle)), `SUITES quoted file key must flag ${needle}: ${JSON.stringify(gateQuotedIssues)}`);
  }

  const injectCheckLinux = (cmd: string) => (f: string) => f === ".github/workflows/pipeline.yml"
    ? read(f).replace("      - name: Full check (ts)\n", `      - run: ${cmd}\n      - name: Full check (ts)\n`)
    : read(f);
  const pairIssues = formalCoverageIssues(tracked, injectCheckLinux("bash scripts/e2e-local.sh run-all e2e/pair.ts"), { lists: LISTS, picks: PICKS });
  assert.ok(pairIssues.some((i) => i.startsWith("e2e/pair.ts:") && i.includes("scripts/side.sh")), `e2e/pair.ts must flag side.sh overlap: ${JSON.stringify(pairIssues)}`);
  const cSideFile = "pion/client-core/packages/core_abi/native/core_abi_test.c";
  const cSideIssues = formalCoverageIssues(tracked, injectCheckLinux(`cc ${cSideFile}`), { lists: LISTS, picks: PICKS });
  assert.ok(cSideIssues.some((i) => i.startsWith(`${cSideFile}:`) && i.includes("scripts/side.sh")), `.c side file must flag side.sh overlap: ${JSON.stringify(cSideIssues)}`);

  // P1-2: direct invocation of scripts/side.sh from a formal blocking job fails immediately.
  const sideCallIssues = formalCoverageIssues(tracked, injectCheckLinux("sh scripts/side.sh station-pion"), { lists: LISTS, picks: PICKS });
  assert.ok(sideCallIssues.some((i) => i.includes("formal CI invokes side-only scripts/side.sh")), `direct side.sh call must fail: ${JSON.stringify(sideCallIssues)}`);
  assert.ok(sideCallIssues.some((i) => i.startsWith(`${target}:`) && i.includes("scripts/side.sh")), `direct side.sh call must also flag promoted tests: ${JSON.stringify(sideCallIssues)}`);

  // New pion/app/scripts/test-extra-web.mjs matches TEST/SCOPE/sleeps_main/plan.sh/sparse across direct, if !, bash <<'SH', and single-quoted YAML.
  const extraWeb = "pion/app/scripts/test-extra-web.mjs";
  assert.equal(TEST.test(extraWeb), true);
  assert.equal(SCOPE.test(extraWeb), true);
  const checkSh = read("scripts/check.sh");
  const sleepsMain = new RegExp(/^sleeps_main='([^']+)'$/m.exec(checkSh)![1]!);
  assert.equal(sleepsMain.test(extraWeb), true);
  assert.equal(parseSparseRules(read(".github/workflows/pipeline.yml"))(extraWeb), true);
  for (const [label, step] of [
    ["direct", `      - run: node --test ${extraWeb}`],
    ["if !", `      - run: |\n          if ! node --test ${extraWeb}; then exit 1; fi`],
    ["bash heredoc", `      - run: |\n          bash -euo pipefail <<'SH'\n          node --test ${extraWeb}\n          SH`],
    ["single-quoted", `      - run: 'node --test ${extraWeb}'`],
  ] as const) {
    const patchedRead = (f: string) => f === extraWeb ? "export {};\n" : f === ".github/workflows/pion-ui.yml" ? `${read(f)}\n  extra:\n    steps:\n${step}\n` : read(f);
    assert.equal(
      collectReachable([...tracked, extraWeb], patchedRead, { lists: LISTS, picks: PICKS }, { formalOnly: true, extraKnown: side }).run.has(extraWeb),
      true,
      `${label}: ${extraWeb} must be in formalOnly reachable set`,
    );
    assert.deepEqual(formalCoverageIssues([...tracked, extraWeb], patchedRead, { lists: LISTS, picks: PICKS }), [], `${label}: ${extraWeb} must be covered`);
  }

  // G3 ./side/test-extra.ts and side/pion-station-*.test.ts are caught if added without SCOPE/side removal.
  const g3Extra = "station/side/test-extra.ts";
  const g3Issues = formalCoverageIssues([...tracked, g3Extra], (f) => {
    if (f === g3Extra) return "";
    if (f === "scripts/check.sh") return read(f).replace("--test-timeout=15000 side/pion-station-sessions-host-e2e.test.ts", "--test-timeout=15000 side/pion-station-sessions-host-e2e.test.ts ./side/test-extra.ts");
    return read(f);
  }, { lists: LISTS, picks: PICKS });
  assert.ok(g3Issues.some((i) => i.startsWith(`${g3Extra}:`) && i.includes("SCOPE")), `G3 ./side/test-extra.ts must be flagged: ${JSON.stringify(g3Issues)}`);
  const g3GlobIssues = formalCoverageIssues(tracked, (f) => f === "scripts/check.sh"
    ? read(f).replace("--test-timeout=15000 side/pion-station-sessions-host-e2e.test.ts", "--test-timeout=15000 side/pion-station-*.test.ts")
    : read(f), { lists: LISTS, picks: PICKS });
  assert.ok(g3GlobIssues.some((i) => i.includes("pion-station-cli-e2e.test.ts") && i.includes("scripts/side.sh")), `G3 glob must flag side.sh overlap: ${JSON.stringify(g3GlobIssues)}`);

  // Removing host_mesh/integration from &check-base-sparse triggers invariant #5.
  const sparseIssues = formalCoverageIssues(tracked, (f) => f === ".github/workflows/pipeline.yml"
    ? read(f).replace(/(INPUT_SPARSE_CHECKOUT: &check-base-sparse \|\n(?:            .*\n)+)/, "$1            !/pion/station-host/host_mesh/integration/**\n")
    : read(f), { lists: LISTS, picks: PICKS });
  assert.ok(sparseIssues.some((i) => i.startsWith("pion/station-host/host_mesh/integration/") && i.includes("&check-base-sparse")));

  // Removing scripts/windows-checks.ts from sleeps_main fails LISTS mechanical guard.
  const listIssues = formalCoverageIssues(tracked, (f) => f === "scripts/check.sh" ? read(f).replace("|windows-checks\\.ts", "") : read(f), { lists: LISTS, picks: PICKS });
  assert.ok(listIssues.some((i) => i.includes("scripts/windows-checks.ts") && i.includes("sleeps_main")));

  // Removing a file from scripts/side.sh makes it non-exempt and unallowlisted, and judge() rejects any unlisted wait without a base.
  const sideWithoutWeixin = sideFiles(read("scripts/side.sh").replace("pion/station-host/tests/e2e/weixin-worker.test.ts", "true"), tracked);
  assert.equal(sideWithoutWeixin.has(target), false);
  const allow = JSON.parse(read("scripts/test-sleeps.allow.json")) as Record<string, number>;
  assert.equal(allow[target], undefined);
  const sampleCount = waits("setTimeout(() => {}, 10);\n", target);
  assert.equal(sampleCount, 1);
  assert.deepEqual(
    judge(new Map([[target, sampleCount]]), allow).off.filter((o) => o.file === target),
    [{ file: target, now: 1, allowed: undefined }],
  );
  assert.equal(orphans([extraWeb], () => "", { lists: [], picks: [], without: {} }).length, 1);
});

test("STILLFAIL_SLEEPS_BASE in check.sh mode=all validates commit and rejects lockstep wait raises, while workflow comments pass STILLFAIL_NO_PREP=1", () => {
  const root = join(import.meta.dirname, "..");
  const dir = mkdtempSync(join(tmpdir(), "test-sleeps-mode-all-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(join(dir, "scripts/check.sh"), readFileSync(join(root, "scripts/check.sh")));
    writeFileSync(join(dir, "scripts/test-sleeps.ts"), readFileSync(join(root, "scripts/test-sleeps.ts")));
    writeFileSync(join(dir, "scripts/lex.ts"), readFileSync(join(root, "scripts/lex.ts")));
    writeFileSync(join(dir, "scripts/agents-paths.ts"), "export {};\n");
    writeFileSync(join(dir, "scripts/orphan-tests.ts"), "export {};\n");
    writeFileSync(join(dir, "scripts/front-generation.ts"), "export {};\n");
    writeFileSync(join(dir, "scripts/features-check.ts"), "export {};\n");
    writeFileSync(join(dir, "scripts/station-support-apart.ts"), "export {};\n");
    writeFileSync(join(dir, "scripts/ci-timeouts.py"), "");
    writeFileSync(join(dir, "scripts/ci-needs.py"), "");
    mkdirSync(join(dir, "pion/app/scripts"), { recursive: true });
    writeFileSync(join(dir, "pion/app/scripts/test_ci_plan_pion_ui.py"), "");
    writeFileSync(join(dir, "test/pipeline-gates.test.ts"), "export {};\n");
    writeFileSync(join(dir, "test/native-missing-plan.test.ts"), "export {};\n");
    writeFileSync(join(dir, "test/g3-gate-plan.test.ts"), "export {};\n");
    writeFileSync(join(dir, "test/pion-station-main-suites.test.ts"), "export {};\n");
    writeFileSync(join(dir, "scripts/side.sh"), "");
    writeFileSync(join(dir, "scripts/test-sleeps.allow.json"), JSON.stringify({ "test/a.test.ts": 1 }, null, 2) + "\n");
    writeFileSync(join(dir, "test/a.test.ts"), "setTimeout(() => {}, 10);\n");
    for (const wf of ["pion-ui.yml", "pion-station.yml", "pion-station-main.yml"]) {
      writeFileSync(join(dir, ".github/workflows", wf), "jobs:\n  e:\n    steps:\n      - run: true\n");
    }
    git("add", ".");
    git("commit", "--quiet", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    // 1. Invalid/missing STILLFAIL_SLEEPS_BASE fails loudly instead of silently dropping --base.
    const bad = spawnSync("sh", ["scripts/check.sh", "all"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, STILLFAIL_CHECK_PART: "ts", STILLFAIL_SLEEPS_BASE: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" },
    });
    assert.notEqual(bad.status, 0);
    assert.match(`${bad.stdout}${bad.stderr}`, /STILLFAIL_SLEEPS_BASE .* is not an available commit/);

    // 2. Comment-only edits across 3 standalone workflows exit 0 under STILLFAIL_NO_PREP=1 check.sh full.
    for (const wf of ["pion-ui.yml", "pion-station.yml", "pion-station-main.yml"]) {
      writeFileSync(join(dir, ".github/workflows", wf), "jobs:\n  e:\n    steps:\n      # comment\n      - run: true\n");
      git("add", `.github/workflows/${wf}`);
      git("commit", "--quiet", "-m", `comment ${wf}`);
      const headSha = git("rev-parse", "HEAD");
      const res = spawnSync("sh", ["scripts/check.sh", "full", `${baseSha}..${headSha}`], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, STILLFAIL_NO_PREP: "1", STILLFAIL_CHECK_PART: "ts" },
      });
      assert.equal(res.status, 0, `${wf} STILLFAIL_NO_PREP=1 check.sh full failed (${res.status}):\n${res.stdout}${res.stderr}`);
      assert.doesNotMatch(`${res.stdout}${res.stderr}`, /cannot run parser gate in plan/, `${wf} must not trigger parser gate under STILLFAIL_NO_PREP=1`);
      assert.doesNotMatch(`${res.stdout}${res.stderr}`, /the tests' real waits/, `${wf} must not run test-sleeps under STILLFAIL_NO_PREP=1`);
    }

    // 3. Valid STILLFAIL_SLEEPS_BASE in real `sh scripts/check.sh all` rejects workflow edit + added wait + lockstep allow.json bump.
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
    const fakeBin = mkdtempSync(join(tmpdir(), "test-sleeps-bin-"));
    try {
      const fakePnpm = join(fakeBin, "pnpm");
      writeFileSync(fakePnpm, "#!/bin/sh\nexit 0\n");
      chmodSync(fakePnpm, 0o755);
      writeFileSync(join(dir, "test/a.test.ts"), "setTimeout(() => {}, 10);\nsetTimeout(() => {}, 20);\n");
      writeFileSync(join(dir, "scripts/test-sleeps.allow.json"), JSON.stringify({ "test/a.test.ts": 2 }, null, 2) + "\n");
      git("add", "test/a.test.ts", "scripts/test-sleeps.allow.json");
      git("commit", "--quiet", "-m", "raise wait");
      const raised = spawnSync("sh", ["scripts/check.sh", "all"], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, STILLFAIL_CHECK_PART: "ts", STILLFAIL_SLEEPS_BASE: baseSha },
      });
      assert.notEqual(raised.status, 0);
      assert.match(`${raised.stdout}${raised.stderr}`, /test\/a\.test\.ts: 2 real waits, 1 at/);
    } finally {
      rmSync(fakeBin, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
