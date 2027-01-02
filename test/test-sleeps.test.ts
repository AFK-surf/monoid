// scripts/test-sleeps.ts: real waits in the tests are counted by file and held to a list that only falls.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { MAIN_SCOPE_SOURCE, META_TRIGGER_SOURCE, PION_UNIT, PION_UNIT_SOURCE, SCOPE, baseCounts, createTrackedReader, formalCiFiles, isScopedFile, judge, matchesFilter, parseCliArgs, parseDiffBaseMap, sideFiles, waits } from "../scripts/test-sleeps.ts";
import { LISTS, PICKS, collectReachableTests, formalCoverageIssues, orphans, parseSparseRules } from "../scripts/orphan-tests.ts";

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
  const selfTestMatch = checkSh.match(/if \[ \$tests_ran = 0 \] && \{ touches '([^']+)' \|\| \[ "\$sleeps_formal_added" = 1 \]; \}; then\s+parsed "the tests' real waits check's own test"/);
  assert.ok(selfTestMatch, "scripts/check.sh must trigger test/test-sleeps.test.ts");
  assert.equal(new RegExp(selfTestMatch[1]!).test("scripts/check.sh"), true);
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

test("every formal blocking CI test source is covered by SCOPE, sleeps_main or PION_UNIT, and check-base-sparse, while pure side tests stay exempt", () => {
  const root = join(import.meta.dirname, "..");
  const read = (f: string) => readFileSync(join(root, f), "utf8");
  const trackedBuf = execFileSync("git", ["ls-files", "-z"], { cwd: root, maxBuffer: 16 << 20 });
  const tracked = trackedBuf.toString("utf8").split("\0").filter(Boolean);
  const side = sideFiles(read("scripts/side.sh"), tracked);
  const formal = formalCiFiles(read, tracked);
  const sourceExt = /\.(ts|mts|cts|js|mjs|cjs|rs|pion|c)$/;

  // Must explicitly include the three station/side formal CI suites and exclude quarantined suites.
  const requiredFormal = [
    "station/side/claude-token-e2e.ts",
    "station/side/login-peer-e2e.ts",
    "station/side/pion-station-sessions-host-e2e.test.ts",
  ];
  for (const f of requiredFormal) {
    assert.ok(formal.has(f), `formalCiFiles must include ${f}`);
    assert.equal(isScopedFile(f, new Set([f]), formal), true, `${f} must never be exempted by side.sh`);
  }
  assert.equal(formal.has("station/side/multi-workspace-lock-e2e.ts"), false, "quarantined suite must not be treated as blocking CI");

  // Dual-membership case: formal CI tests invoked by scripts/check.sh stay scoped even if side.sh also matches them.
  assert.ok(formal.has("station/test/refusal-catalog.test.ts"), "formalCiFiles must include check.sh test station/test/refusal-catalog.test.ts");
  assert.equal(isScopedFile("station/test/refusal-catalog.test.ts", new Set(["station/test/refusal-catalog.test.ts"]), formal), true, "dual-membership formal CI test must never be exempted by side.sh");

  // Sample package.json `pnpm test` script reachability through shared orphan-tests collector.
  const sampleFiles: Record<string, string> = {
    ".github/workflows/ci.yml": "jobs:\n  test:\n    steps:\n      - run: cd pkg && pnpm test\n",
    "pkg/package.json": JSON.stringify({ scripts: { test: "node --test tests/smoke.test.ts" } }),
    "scripts/side.sh": "node --test pkg/tests/smoke.test.ts\n",
    "scripts/check.sh": "",
    "scripts/pion-station-e2e-gate.mjs": "export const SUITES = [];\n",
    "pion/station-host/tests/ci-tap-suites.json": "{}",
  };
  const sampleTracked = [...Object.keys(sampleFiles), "pkg/tests/smoke.test.ts"];
  const sampleFormal = formalCiFiles((f) => sampleFiles[f], sampleTracked);
  assert.ok(sampleFormal.has("pkg/tests/smoke.test.ts"), "package.json pnpm test reachable test must be in formalCiFiles");
  assert.equal(
    isScopedFile("pkg/tests/smoke.test.ts", sideFiles(sampleFiles["scripts/side.sh"]!, sampleTracked), sampleFormal),
    true,
    "package.json pnpm test reachable test must not be exempted by side.sh",
  );

  // Also ensure every newly added formal CI test script/integration/harness file is returned directly by formalCiFiles(read, tracked)
  // (never exempted by side.sh even if synthetically matched), covered by SCOPE, sleeps_main, sparse checkout, and plan.sh.
  const newlyAddedFormal = [
    "scripts/native-download-test.mjs",
    "pion/station-host/host_mesh/integration/src/main.pion",
    "pion/station-host/host_mesh/integration/src/member_duplex_e2e.pion",
    "pion/station-host/host_mesh/integration/src/presence_tools_it.pion",
    "pion/station-test-harness/packages/station_readops_harness/src/main.pion",
    "pion/station-test-harness/packages/station_test_harness/src/main.pion",
    "pion/station-test-harness/packages/station_test_harness/native/harness_posix.c",
    "pion/app/scripts/cold-start-web.mjs",
    "pion/app/scripts/test-stillfail-web.mjs",
    "pion/app/scripts/test-pdf-web.mjs",
    "pion/app/scripts/trace_test.mjs",
    "pion/station/scripts/smoke-stdio-test.mjs",
    "pion/station/scripts/smoke-stdio.mjs",
  ];
  for (const f of newlyAddedFormal) {
    assert.ok(formal.has(f), `formalCiFiles() itself must include ${f}`);
    assert.equal(isScopedFile(f, new Set([f]), formal), true, `${f} must never be exempted by side.sh`);
  }
  const reachableFormal = new Set<string>(formal);

  const checkSh = read("scripts/check.sh");
  const sleepsMainMatch = checkSh.match(/^sleeps_main='([^']+)'$/m);
  assert.ok(sleepsMainMatch, "sleeps_main defined in scripts/check.sh");
  const sleepsMain = new RegExp(sleepsMainMatch[1]!);
  assert.equal(sleepsMain.test("pion/station-host/tests/ci-tap-suites.json"), true);
  assert.equal(sleepsMain.test("scripts/pion-station-e2e-gate.mjs"), true);
  assert.equal(sleepsMain.test("scripts/windows-checks.ts"), true);
  assert.equal(sleepsMain.test("scripts/check.sh"), true);
  const selfTestMatch = checkSh.match(/if \[ \$tests_ran = 0 \] && \{ touches '([^']+)' \|\| \[ "\$sleeps_formal_added" = 1 \]; \}; then\s+parsed "the tests' real waits check's own test"/);
  assert.ok(selfTestMatch, "test/test-sleeps.test.ts trigger defined in scripts/check.sh");
  const selfTestRe = new RegExp(selfTestMatch[1]!);
  assert.equal(selfTestRe.test("pion/station-host/tests/ci-tap-suites.json"), true);
  assert.equal(selfTestRe.test("scripts/pion-station-e2e-gate.mjs"), true);
  assert.equal(selfTestRe.test("scripts/windows-checks.ts"), true);
  assert.equal(selfTestRe.test("scripts/side.sh"), true);
  assert.equal(selfTestRe.test("scripts/orphan-tests.ts"), true);
  assert.equal(selfTestRe.test("scripts/check.sh"), true);

  const yml = read(".github/workflows/pipeline.yml");
  const sparseMatch = yml.match(/INPUT_SPARSE_CHECKOUT: &check-base-sparse \|\n((?:            .*\n)+)/);
  assert.ok(sparseMatch, "&check-base-sparse found in .github/workflows/pipeline.yml");
  const rules = sparseMatch[1]!.split("\n").map((l) => l.replace(/^            /, "")).join("\n");
  const dir = mkdtempSync(join(tmpdir(), "test-sleeps-formal-sparse-"));
  let selected: Set<string>;
  try {
    const rf = join(dir, "rules");
    writeFileSync(rf, rules);
    selected = new Set(
      execFileSync("git", ["sparse-checkout", "check-rules", "--no-cone", "--rules-file", rf, "-z"], {
        cwd: root,
        input: trackedBuf,
        encoding: "utf8",
        maxBuffer: 16 << 20,
      }).split("\0").filter(Boolean),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Cross-check pure-JS parseSparseRules against git sparse-checkout check-rules across every tracked file.
  const jsSparse = parseSparseRules(yml);
  for (const f of tracked) {
    assert.equal(jsSparse(f), selected.has(f), `parseSparseRules mismatch vs git sparse-checkout for ${f}`);
  }

  for (const f of [...reachableFormal].sort()) {
    if (!sourceExt.test(f)) continue;
    assert.ok(SCOPE.test(f), `SCOPE must cover formal CI test ${f}`);
    assert.equal(isScopedFile(f, side, formal), true, `formal CI test ${f} must not be exempted by side.sh`);
    assert.ok(sleepsMain.test(f) || PION_UNIT.test(f), `sleeps_main or PION_UNIT must trigger for formal CI test ${f}`);
    assert.ok(PION_UNIT.test(f) || selected.has(f), `&check-base-sparse must include formal CI test ${f}`);
  }

  // Replay scripts/plan.sh (PR and merge_group events) per newly added formal CI file to ensure check_linux or check_base runs test-sleeps.
  const fullRange = `${"a".repeat(40)}..${"b".repeat(40)}`;
  for (const ev of ["pull_request", "merge_group"]) {
    for (const f of [...requiredFormal, ...newlyAddedFormal]) {
      const out = execFileSync("bash", ["scripts/plan.sh"], {
        cwd: root,
        input: `${f}\n`,
        encoding: "utf8",
        env: { ...process.env, GITHUB_EVENT_NAME: ev, GITHUB_REF: "refs/heads/feat/x", range: fullRange },
      });
      const kv = Object.fromEntries(out.trim().split("\n").map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i), l.slice(i + 1)];
      }));
      assert.ok(kv.check_linux === "true" || kv.check_base === "true", `plan.sh (${ev}) must run check_linux or check_base for ${f}, got ${JSON.stringify(kv)}`);
    }
  }

  // Pure scripts/side.sh tests stay exempted; e2e/rigs.ts is invoked via e2e-local.sh (comment-only in side.sh) so it stays tracked in allow.json.
  for (const pureSide of [
    "station/side/browser-run.test.ts",
    "e2e/pair.ts",
    "e2e/tasks.ts",
    "pion/station-host/tests/steady/load.test.ts",
  ]) {
    assert.equal(formal.has(pureSide), false, `${pureSide} must not be in formalCiFiles`);
    assert.equal(isScopedFile(pureSide, side, formal), false, `pure side test ${pureSide} must stay exempted`);
  }
  assert.equal(isScopedFile("e2e/rigs.ts", side, formal), true, "e2e/rigs.ts stays tracked (comment-only in side.sh)");
  assert.equal(isScopedFile("e2e/rigs.ts", sideFiles("run e2e/rigs.ts", ["e2e/rigs.ts"]), formal), false, "synthetic side.sh command still exempts e2e/rigs.ts");

  // Adding a single setTimeout or until wait to any newly covered formal CI file fails `raised` even if allow.json is raised.
  const allow = JSON.parse(read("scripts/test-sleeps.allow.json")) as Record<string, number>;
  const addedWait = [
    ["station/side/claude-token-e2e.ts", "\nawait new Promise((r) => setTimeout(r, 10));\n"],
    ["station/side/login-peer-e2e.ts", "\nawait until(async () => true, 'extra');\n"],
    ["station/side/pion-station-sessions-host-e2e.test.ts", "\nawait new Promise((r) => setTimeout(r, 10));\n"],
    ["scripts/native-download-test.mjs", "\nawait new Promise((r) => setTimeout(r, 10));\n"],
    ["pion/station-host/host_mesh/integration/src/presence_tools_it.pion", "\nlet _ = sleep_ms(10)\n"],
    ["pion/app/scripts/cold-start-web.mjs", "\nawait new Promise((r) => setTimeout(r, 10));\n"],
    ["pion/app/scripts/test-stillfail-web.mjs", "\nawait new Promise((r) => setTimeout(r, 10));\n"],
    ["pion/app/scripts/test-pdf-web.mjs", "\nawait new Promise((r) => setTimeout(r, 10));\n"],
    ["pion/app/scripts/trace_test.mjs", "\nawait new Promise((r) => setTimeout(r, 10));\n"],
  ] as const;
  for (const [f, extra] of addedWait) {
    const beforeText = read(f);
    const before = baseCounts([f], () => beforeText);
    const was = before.get(f)!;
    assert.equal(allow[f] ?? 0, was, `allow.json baseline for ${f} must match current AST count`);
    const now = waits(beforeText + extra, f);
    assert.equal(now, was + 1, `extra wait in ${f} must raise count by 1`);
    const res = judge(new Map([[f, now]]), { [f]: now }, before);
    assert.deepEqual(res.off, [], `lockstep allow.json bump hides off for ${f}`);
    assert.deepEqual(res.raised, [{ file: f, now, was }], `judge must reject added wait in ${f}`);
  }

  // Zeroing a file from 1 -> 0 drops its key from lowered without error.
  const zeroed = judge(new Map(), { "a.ts": 1 }, new Map([["a.ts", 0]]));
  assert.deepEqual(zeroed.off, [{ file: "a.ts", now: 0, allowed: 1 }]);
  assert.deepEqual(zeroed.lowered, {});
  assert.deepEqual(zeroed.raised, []);
});

test("parseDiffBaseMap rejects cross-scope rename quota inheritance from pure side or unscoped paths", () => {
  const side = new Set(["e2e/pair.ts"]);
  const formal = new Set<string>();
  const isBaseScoped = (p: string) => isScopedFile(p, side, formal);
  const nul = [
    "R099", "e2e/pair.ts", "station/test/pair.test.ts",
    "R099", "docs/helper.ts", "station/test/helper.test.ts",
    "R099", "station/test/old.test.ts", "station/test/new.test.ts",
    "R099", "station\\test\\win-old.test.ts", "station\\test\\win-new.test.ts",
  ].join("\0") + "\0";
  const m = parseDiffBaseMap(nul, isBaseScoped);
  assert.equal(m.get("station/test/pair.test.ts"), "station/test/pair.test.ts", "rename from pure side must not inherit waits");
  assert.equal(m.get("station/test/helper.test.ts"), "station/test/helper.test.ts", "rename from unscoped path must not inherit waits");
  assert.equal(m.get("station/test/new.test.ts"), "station/test/old.test.ts", "rename within scope inherits old path");
  assert.equal(m.get("station/test/win-new.test.ts"), "station/test/win-old.test.ts", "windows separators normalize to posix");

  // End-to-end: moving a pure side file into formal scope must count as was=0 even with allow.json raised.
  const root = join(import.meta.dirname, "..");
  const dir = mkdtempSync(join(tmpdir(), "test-sleeps-rename-side-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    execFileSync("mkdir", ["-p", join(dir, "e2e"), join(dir, "station/test"), join(dir, "scripts"), join(dir, "pion/station-host/tests")]);
    writeFileSync(join(dir, "scripts/side.sh"), "run e2e/pair.ts\n");
    writeFileSync(join(dir, "scripts/check.sh"), "");
    writeFileSync(join(dir, "scripts/pion-station-e2e-gate.mjs"), "export const SUITES = [];\n");
    writeFileSync(join(dir, "pion/station-host/tests/ci-tap-suites.json"), "{}");
    writeFileSync(join(dir, "scripts/test-sleeps.allow.json"), "{}\n");
    writeFileSync(join(dir, "e2e/pair.ts"), "await new Promise((r) => setTimeout(r, 1));\n");
    git("add", ".");
    git("commit", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    git("mv", "e2e/pair.ts", "station/test/pair.test.ts");
    writeFileSync(join(dir, "scripts/test-sleeps.allow.json"), JSON.stringify({ "station/test/pair.test.ts": 1 }, null, 2) + "\n");
    git("add", ".");
    git("commit", "-m", "move side into formal");

    let failed = false;
    let output = "";
    try {
      execFileSync("node", [join(root, "scripts/test-sleeps.ts"), "--base", baseSha], { cwd: dir, encoding: "utf8", stdio: "pipe" });
    } catch (err) {
      failed = true;
      output = `${(err as { stdout?: string }).stdout ?? ""}${(err as { stderr?: string }).stderr ?? ""}`;
    }
    assert.equal(failed, true, "cross-scope rename from pure side must fail --base");
    assert.match(output, /station\/test\/pair\.test\.ts: 1 real waits, 0 at /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mode=all with STILLFAIL_SLEEPS_BASE still rejects workflow edit + added wait + lockstep allow.json bump", () => {
  const root = join(import.meta.dirname, "..");
  const checkSh = readFileSync(join(root, "scripts/check.sh"), "utf8");
  const yml = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");
  assert.ok(yml.includes("STILLFAIL_SLEEPS_BASE: ${{ steps.base-inputs.outputs.sleeps_base }}"), "check-base must pass STILLFAIL_SLEEPS_BASE");
  assert.ok(yml.includes('export STILLFAIL_SLEEPS_BASE="$sleeps_base"'), "check-linux must pass STILLFAIL_SLEEPS_BASE");
  assert.equal(
    (yml.match(/git fetch --no-tags --depth=1 origin "\$sleeps_base"/g) ?? []).length,
    2,
    "both check-base and check-linux must fetch missing sleeps_base commit",
  );
  const caseMatch = checkSh.match(/(sleeps_base=""\ncase "\$mode" in[\s\S]*?\nesac)/);
  assert.ok(caseMatch, "sleeps_base case block present in scripts/check.sh");

  const dir = mkdtempSync(join(tmpdir(), "test-sleeps-all-base-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    execFileSync("mkdir", ["-p", join(dir, ".github/workflows"), join(dir, "station/test"), join(dir, "scripts"), join(dir, "pion/station-host/tests")]);
    writeFileSync(join(dir, ".github/workflows/pipeline.yml"), "name: ci\n");
    writeFileSync(join(dir, "scripts/side.sh"), "");
    writeFileSync(join(dir, "scripts/check.sh"), "");
    writeFileSync(join(dir, "scripts/pion-station-e2e-gate.mjs"), "export const SUITES = [];\n");
    writeFileSync(join(dir, "pion/station-host/tests/ci-tap-suites.json"), "{}");
    writeFileSync(join(dir, "scripts/test-sleeps.allow.json"), JSON.stringify({ "station/test/a.test.ts": 1 }, null, 2) + "\n");
    writeFileSync(join(dir, "station/test/a.test.ts"), "await new Promise((r) => setTimeout(r, 1));\n");
    git("add", ".");
    git("commit", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    // Simulate PR widening to mode=all by editing pipeline.yml while adding a wait and raising allow.json in lockstep.
    writeFileSync(join(dir, ".github/workflows/pipeline.yml"), "name: ci\n# edited\n");
    writeFileSync(join(dir, "station/test/a.test.ts"), "await new Promise((r) => setTimeout(r, 1));\nawait new Promise((r) => setTimeout(r, 2));\n");
    writeFileSync(join(dir, "scripts/test-sleeps.allow.json"), JSON.stringify({ "station/test/a.test.ts": 2 }, null, 2) + "\n");
    git("add", ".");
    git("commit", "-m", "sneak wait");

    // 1. Empty STILLFAIL_SLEEPS_BASE keeps full scan allowed.
    const emptyResolved = execFileSync("sh", ["-c", `mode=all\n${caseMatch[1]}\nprintf '%s' "$sleeps_base"`], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, STILLFAIL_SLEEPS_BASE: "" },
    });
    assert.equal(emptyResolved, "", "empty STILLFAIL_SLEEPS_BASE allows full scan");

    // 2. Valid SHA resolves to --base <sha> and rejects sneak wait.
    const resolved = execFileSync("sh", ["-c", `mode=all\n${caseMatch[1]}\nprintf '%s' "$sleeps_base"`], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, STILLFAIL_SLEEPS_BASE: baseSha },
    });
    assert.equal(resolved, `--base ${baseSha}`, "check.sh mode=all must preserve --base from STILLFAIL_SLEEPS_BASE");

    // 3. Invalid or missing explicit STILLFAIL_SLEEPS_BASE fails loudly instead of degrading to empty --base.
    for (const bad of ["not-a-sha", "0".repeat(40)]) {
      let badFailed = false;
      let badErr = "";
      try {
        execFileSync("sh", ["-c", `mode=all\n${caseMatch[1]}\nprintf '%s' "$sleeps_base"`], {
          cwd: dir,
          encoding: "utf8",
          stdio: "pipe",
          env: { ...process.env, STILLFAIL_SLEEPS_BASE: bad },
        });
      } catch (err) {
        badFailed = true;
        badErr = `${(err as { stderr?: string }).stderr ?? ""}`;
      }
      assert.equal(badFailed, true, `invalid/missing STILLFAIL_SLEEPS_BASE=${bad} must fail loudly`);
      assert.match(badErr, /invalid or missing STILLFAIL_SLEEPS_BASE=/);
    }

    let failed = false;
    let output = "";
    try {
      execFileSync("node", [join(root, "scripts/test-sleeps.ts"), "--base", baseSha], { cwd: dir, encoding: "utf8", stdio: "pipe" });
    } catch (err) {
      failed = true;
      output = `${(err as { stdout?: string }).stdout ?? ""}${(err as { stderr?: string }).stderr ?? ""}`;
    }
    assert.equal(failed, true, "test-sleeps.ts --base must reject sneak wait in mode=all");
    assert.match(output, /station\/test\/a\.test\.ts: 2 real waits, 1 at /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createTrackedReader falls back to git index on sparse ENOENT so formalCiFiles matches full checkout", () => {
  const root = join(import.meta.dirname, "..");
  const fullTracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
  const fullRead = (f: string) => readFileSync(join(root, f), "utf8");
  const yml = fullRead(".github/workflows/pipeline.yml");
  const sparseIncludes = parseSparseRules(yml);
  const fullFormal = formalCiFiles(fullRead, fullTracked);

  // Simulate sparse checkout by throwing ENOENT on every sparse-excluded file while serving it from index via git show.
  const readFiles = new Set<string>();
  const recordingFullRead = (f: string) => {
    readFiles.add(f);
    return fullRead(f);
  };
  const recordedFullFormal = formalCiFiles(recordingFullRead, fullTracked);
  const expectedFallbackReads = [...readFiles].filter((f) => !sparseIncludes(f)).length;
  const indexCache = new Map<string, string>();
  let fallbackReads = 0;
  const sparseRead = (f: string): string => {
    if (!sparseIncludes(f)) {
      const cached = indexCache.get(f);
      if (cached !== undefined) return cached;
      fallbackReads++;
      const text = execFileSync("git", ["show", `:${f}`], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
      indexCache.set(f, text);
      return text;
    }
    return fullRead(f);
  };
  const sparseFormal = formalCiFiles(sparseRead, fullTracked);
  assert.equal(fallbackReads, expectedFallbackReads, "fallback reads must equal sparse-excluded dependency files");
  assert.deepEqual([...sparseFormal].sort(), [...fullFormal].sort(), "sparse checkout formalCiFiles must equal full checkout");
  assert.deepEqual([...sparseFormal].sort(), [...recordedFullFormal].sort(), "recording full read must match full formal set");

  // Tiny deterministic fixture: index fallback + in-memory cache reuse (second read skips git show even after index changes).
  const cacheDir = mkdtempSync(join(tmpdir(), "test-sleeps-reader-cache-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: cacheDir, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(cacheDir, "cached.txt"), "v1\n");
    git("add", "cached.txt");
    git("commit", "-m", "v1");
    unlinkSync(join(cacheDir, "cached.txt"));
    const reader = createTrackedReader(cacheDir);
    assert.equal(reader("cached.txt"), "v1\n", "deleted worktree file must fall back to git index");
    const v2Blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: cacheDir, input: "v2\n", encoding: "utf8" }).trim();
    git("update-index", "--cacheinfo", `100644,${v2Blob},cached.txt`);
    assert.equal(reader("cached.txt"), "v1\n", "second read must hit in-memory index cache");
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }

  // Real temp git repo: worktree deletes pion/app/scripts/web-app.sh, which calls steady/load.test.ts in the index.
  const dir = mkdtempSync(join(tmpdir(), "test-sleeps-sparse-index-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    execFileSync("mkdir", ["-p", join(dir, ".github/workflows"), join(dir, "pion/app/scripts"), join(dir, "pion/station-host/tests/steady"), join(dir, "scripts"), join(dir, "pion/station-host/tests")]);
    writeFileSync(join(dir, ".github/workflows/pion-ui.yml"), "jobs:\n  web:\n    steps:\n      - run: bash pion/app/scripts/web-app.sh\n");
    writeFileSync(join(dir, "pion/app/scripts/web-app.sh"), "node --test pion/station-host/tests/steady/load.test.ts\n");
    writeFileSync(join(dir, "pion/station-host/tests/steady/load.test.ts"), "export {};\n");
    writeFileSync(join(dir, "scripts/side.sh"), "node --test pion/station-host/tests/steady/*.test.ts\n");
    writeFileSync(join(dir, "scripts/check.sh"), "");
    writeFileSync(join(dir, "scripts/pion-station-e2e-gate.mjs"), "export const SUITES = [];\n");
    writeFileSync(join(dir, "pion/station-host/tests/ci-tap-suites.json"), "{}");
    git("add", ".");
    git("commit", "-m", "init");

    // Remove web-app.sh from worktree to simulate sparse checkout.
    unlinkSync(join(dir, "pion/app/scripts/web-app.sh"));
    const tracked = git("ls-files", "-z").split("\0").filter(Boolean);
    const reader = createTrackedReader(dir);
    const formal = formalCiFiles(reader, tracked);
    const side = sideFiles(reader("scripts/side.sh"), tracked);
    assert.ok(formal.has("pion/station-host/tests/steady/load.test.ts"), "sparse-excluded script in index must keep load.test.ts in formalCiFiles");
    assert.equal(isScopedFile("pion/station-host/tests/steady/load.test.ts", side, formal), true, "load.test.ts must not be exempted when reached via sparse-excluded index script");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit node --test arguments enter collectFormalCiFiles and formalCoverageIssues regardless of filename pattern", () => {
  const root = join(import.meta.dirname, "..");
  const baseTracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
  const realRead = createTrackedReader(root);
  const extraNonTest = "pion/app/scripts/test-extra-web.mjs";
  const extraTest = "pion/app/scripts/added.test.mjs";
  const tracked = [...baseTracked, extraNonTest, extraTest];
  const patchedRead = (f: string): string => {
    if (f === extraNonTest || f === extraTest) return "import test from 'node:test';\n";
    if (f === ".github/workflows/pion-ui.yml") {
      return `${realRead(f)}\n  extra-node-tests:\n    steps:\n      - run: node --test ${extraNonTest}\n      - run: node --test ${extraTest}\n`;
    }
    return realRead(f);
  };

  const formal = formalCiFiles(patchedRead, tracked);
  assert.ok(formal.has(extraNonTest), `explicit node --test arg ${extraNonTest} must enter collectFormalCiFiles`);
  assert.ok(formal.has(extraTest), `explicit node --test arg ${extraTest} must enter collectFormalCiFiles`);

  const issues = formalCoverageIssues(tracked, patchedRead, { lists: LISTS, picks: PICKS });
  for (const f of [extraNonTest, extraTest]) {
    const fileIssues = issues.filter((i) => i.startsWith(`${f}:`));
    assert.ok(fileIssues.some((i) => i.includes("SCOPE")), `expected SCOPE failure for ${f}, got ${JSON.stringify(fileIssues)}`);
    assert.ok(fileIssues.some((i) => i.includes("sleeps_main")), `expected sleeps_main failure for ${f}, got ${JSON.stringify(fileIssues)}`);
    assert.ok(fileIssues.some((i) => i.includes("skipped by both check_base and check_linux")), `expected plan.sh skip failure for ${f}, got ${JSON.stringify(fileIssues)}`);
    assert.ok(fileIssues.some((i) => i.includes("&check-base-sparse")), `expected sparse failure for ${f}, got ${JSON.stringify(fileIssues)}`);
  }

  // `orphans()` keeps its TEST-regex semantics on `run`: non-`*.test.*` file is not reported as an orphan test.
  const orphanIssues = orphans(
    [extraNonTest, extraTest, ".github/workflows/pion-ui.yml"],
    (f) => f === ".github/workflows/pion-ui.yml" ? "jobs:\n  x:\n    steps:\n      - run: true\n" : "",
    { lists: [], picks: [], without: {} },
  );
  assert.deepEqual(
    orphanIssues.map((i) => i.split(":")[0]),
    [extraTest],
    "orphans() must only track TEST-pattern files in run",
  );
});

test("formalCoverageIssues enforces &check-base-sparse even when linux_excl keeps check_linux enabled", () => {
  const root = join(import.meta.dirname, "..");
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
  const realRead = createTrackedReader(root);
  const patchedRead = (f: string): string => {
    const text = realRead(f);
    if (f === ".github/workflows/pipeline.yml") {
      return text.replace(
        /(INPUT_SPARSE_CHECKOUT: &check-base-sparse \|\n(?:            .*\n)+)/,
        "$1            !/pion/station-host/host_mesh/integration/**\n",
      );
    }
    return text;
  };
  const issues = formalCoverageIssues(tracked, patchedRead, { lists: LISTS, picks: PICKS });
  assert.ok(
    issues.some((i) => i.startsWith("pion/station-host/host_mesh/integration/") && i.includes("&check-base-sparse")),
    `removing host_mesh/integration from &check-base-sparse must fail formalCoverageIssues, got ${JSON.stringify(issues.filter((i) => i.includes("host_mesh/integration")))}`,
  );
});

function populateMinimalPassingCheckRepo(root: string, dir: string, checkSh: string, orphanSrc: string): void {
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  mkdirSync(join(dir, "pion/app/scripts"), { recursive: true });
  mkdirSync(join(dir, "pion/station-host/tests/e2e"), { recursive: true });
  writeFileSync(join(dir, "scripts/plan.sh"), readFileSync(join(root, "scripts/plan.sh")));
  writeFileSync(join(dir, "scripts/check.sh"), checkSh);
  writeFileSync(join(dir, "scripts/orphan-tests.ts"), orphanSrc);
  writeFileSync(join(dir, "scripts/test-sleeps.ts"), readFileSync(join(root, "scripts/test-sleeps.ts")));
  writeFileSync(join(dir, "scripts/lex.ts"), readFileSync(join(root, "scripts/lex.ts")));
  writeFileSync(join(dir, "scripts/agents-paths.ts"), "export {};\n");
  writeFileSync(join(dir, "scripts/front-generation.ts"), "export {};\n");
  writeFileSync(join(dir, "scripts/features-check.ts"), "export {};\n");
  writeFileSync(join(dir, "scripts/station-support-apart.ts"), "export {};\n");
  writeFileSync(join(dir, "scripts/ci-timeouts.py"), "");
  writeFileSync(join(dir, "scripts/ci-needs.py"), "");
  writeFileSync(join(dir, "pion/app/scripts/test_ci_plan_pion_ui.py"), "");
  writeFileSync(join(dir, "test/pipeline-gates.test.ts"), "import { test } from 'node:test'; test('stub', () => {});\n");
  writeFileSync(join(dir, "test/native-missing-plan.test.ts"), "import { test } from 'node:test'; test('stub', () => {});\n");
  writeFileSync(join(dir, "test/g3-gate-plan.test.ts"), "import { test } from 'node:test'; test('stub', () => {});\n");
  writeFileSync(join(dir, "test/pion-station-main-suites.test.ts"), "import { test } from 'node:test'; test('stub', () => {});\n");
  writeFileSync(join(dir, "test/test-sleeps.test.ts"), "import { test } from 'node:test'; test('stub', () => {});\n");
  mkdirSync(join(dir, "cloud/test"), { recursive: true });
  writeFileSync(join(dir, "cloud/test/run.ts"), '".test.ts"\n');
  writeFileSync(join(dir, "pion/station-host/tests/run-node-http-blackbox.mjs"), '"blackbox-http-"\n');
  // Stub workflow referencing the repo's LISTS/PICKS/stub test files so orphan-tests.ts exits 0 in the temp repo.
  writeFileSync(
    join(dir, ".github/workflows/fixture-runners.yml"),
    [
      "jobs:",
      "  fixture:",
      "    steps:",
      "      - run: |",
      "          node pion/station-host/tests/ci-tap-suites.mjs list all",
      "          node scripts/pion-station-e2e-gate.mjs --bin x",
      "          node scripts/windows-checks.ts",
      "          node cloud/test/run.ts",
      "          node pion/station-host/tests/run-node-http-blackbox.mjs",
      "          python3 pion/app/scripts/test_ci_plan_pion_ui.py",
      "          node --test test/native-missing-plan.test.ts test/pipeline-gates.test.ts test/g3-gate-plan.test.ts test/pion-station-main-suites.test.ts test/test-sleeps.test.ts",
      "",
    ].join("\n"),
  );
  writeFileSync(join(dir, "scripts/side.sh"), "node --test pion/station-host/tests/e2e/weixin-worker.test.ts\n");
  // Keep weixin-worker.test.ts out of formal base until promoted, while making base orphan-tests.ts pass via side.yml.
  writeFileSync(
    join(dir, ".github/workflows/side.yml"),
    "jobs:\n  side:\n    steps:\n      - run: sh scripts/side.sh\n",
  );
  writeFileSync(join(dir, "scripts/pion-station-e2e-gate.mjs"), "export const SUITES = [];\n");
  writeFileSync(join(dir, "scripts/windows-checks.ts"), "export const CHECKS = [];\n");
  writeFileSync(join(dir, "pion/station-host/tests/ci-tap-suites.json"), "{}\n");
  writeFileSync(join(dir, "scripts/test-sleeps.allow.json"), "{}\n");
  writeFileSync(join(dir, "pion/station-host/tests/e2e/weixin-worker.test.ts"), "await new Promise((r) => setTimeout(r, 10));\n");
  // Touch empty files for WITHOUT entries so orphan-tests.ts passes cleanly in the temp repo.
  const withoutBlock = orphanSrc.match(/const WITHOUT: Record<string, string> = \{([\s\S]*?)\n\};/);
  if (withoutBlock) {
    for (const m of withoutBlock[1]!.matchAll(/^\s+"([^"]+)":/gm)) {
      const p = join(dir, m[1]!);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, "");
    }
  }
  writeFileSync(join(dir, ".gitignore"), "node_modules\n.test-bin\n");
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  const shimDir = join(dir, ".test-bin");
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(join(shimDir, "pnpm"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(shimDir, "pnpm"), 0o755);
}

test("workflow-only edit promoting a side.sh test to formal triggers plan.sh check_linux, while comment-only edits pass plan-inline-guards", () => {
  const root = join(import.meta.dirname, "..");
  const checkSh = readFileSync(join(root, "scripts/check.sh"), "utf8");
  const orphanSrc = readFileSync(join(root, "scripts/orphan-tests.ts"), "utf8");
  const sleepsMain = new RegExp(checkSh.match(/^sleeps_main='([^']+)'$/m)![1]!);
  const inlinePion = new RegExp(checkSh.match(/STILLFAIL_TEST_SLEEPS_WITHOUT_PION_UNIT:-}" != 1 \] &&\s+touches '([^']+)' &&/)![1]!);
  const selfTest = new RegExp(checkSh.match(/if \[ \$tests_ran = 0 \] && \{ touches '([^']+)' \|\| \[ "\$sleeps_formal_added" = 1 \]; \}; then\s+parsed "the tests' real waits check's own test"/)![1]!);
  assert.doesNotMatch(checkSh, /sleeps_wf_trigger|sleeps_wf_active/, "hardcoded standalone workflow trigger must be removed");
  assert.match(checkSh, /if \[ -z "\$\{STILLFAIL_NO_PREP:-\}" \] && \[ "\$delegate" != true \] && \[ -n "\$sleeps_base" \] && ! touches "\$sleeps_main" &&/);
  assert.match(checkSh, /if touches "\$sleeps_main" \|\| \[ "\$sleeps_formal_added" = 1 \]; then/);

  const standaloneWfs = [
    ".github/workflows/pion-ui.yml",
    ".github/workflows/pion-station.yml",
    ".github/workflows/pion-station-main.yml",
  ];
  for (const wf of standaloneWfs) {
    assert.equal(sleepsMain.test(wf), false, `sleeps_main must not unconditionally match ${wf}`);
    assert.equal(inlinePion.test(wf), false, `inline pion-unit trigger must not unconditionally match ${wf}`);
    assert.equal(selfTest.test(wf), false, `test-sleeps.test.ts trigger must not unconditionally match ${wf}`);
  }

  const dir = mkdtempSync(join(tmpdir(), "test-sleeps-wf-promote-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    populateMinimalPassingCheckRepo(root, dir, checkSh, orphanSrc);
    for (const wf of standaloneWfs) {
      writeFileSync(join(dir, wf), "jobs:\n  e2e:\n    steps:\n      - run: true\n");
    }
    // Keep weixin-worker.test.ts in base formal? No: mark it in WITHOUT? We check baseSha..headSha with check.sh.
    git("add", ".");
    git("commit", "--quiet", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    const runPlan = (wf: string, headSha: string, ev: string) => {
      const out = execFileSync("bash", ["scripts/plan.sh"], {
        cwd: dir,
        input: `${wf}\n`,
        encoding: "utf8",
        env: { ...process.env, GITHUB_EVENT_NAME: ev, GITHUB_REF: "refs/heads/feat/x", range: `${baseSha}..${headSha}` },
      });
      return Object.fromEntries(out.trim().split("\n").map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i), l.slice(i + 1)];
      }));
    };

    // Control: comment-only edits across all 3 standalone workflows x PR/MQ keep check_linux=false and exit 0 under STILLFAIL_NO_PREP=1.
    for (const wf of standaloneWfs) {
      git("checkout", "--quiet", baseSha, "--", ".github/workflows");
      writeFileSync(join(dir, wf), "jobs:\n  e2e:\n    steps:\n      # comment only\n      - run: true\n");
      git("add", wf);
      git("commit", "--quiet", "-m", `comment only ${wf}`);
      const commentSha = git("rev-parse", "HEAD");
      for (const ev of ["pull_request", "merge_group"]) {
        const kv = runPlan(wf, commentSha, ev);
        assert.equal(kv.check_linux, "false", `comment-only ${wf} (${ev}) must keep check_linux=false`);
        assert.equal(kv.check_base, "false", `comment-only ${wf} (${ev}) must keep check_base=false`);
        const inlineRes = spawnSync("sh", ["scripts/check.sh", "full", `${baseSha}..${commentSha}`], {
          cwd: dir,
          encoding: "utf8",
          env: { ...process.env, STILLFAIL_NO_PREP: "1", STILLFAIL_CHECK_PART: "ts", GITHUB_EVENT_NAME: ev },
        });
        const inlineOut = `${inlineRes.stdout ?? ""}${inlineRes.stderr ?? ""}`;
        // Assert genuine exit 0 (ignoring only if orphan-tests flags the temp repo's weixin-worker.test.ts).
        if (inlineRes.status !== 0) {
          assert.fail(`STILLFAIL_NO_PREP=1 check.sh full failed (${inlineRes.status}) for ${wf} (${ev}):\n${inlineOut}`);
        }
        assert.doesNotMatch(inlineOut, /cannot run parser gate in plan/);
        assert.doesNotMatch(inlineOut, /the tests' real waits/);
      }
    }

    // Promoting weixin-worker.test.ts in workflow alone sets check_linux=true and fails real check.sh full.
    git("checkout", "--quiet", baseSha, "--", ".github/workflows");
    writeFileSync(
      join(dir, ".github/workflows/pion-station-main.yml"),
      "jobs:\n  e2e:\n    steps:\n      - run: node --test pion/station-host/tests/e2e/weixin-worker.test.ts\n",
    );
    git("add", ".github/workflows/pion-station-main.yml");
    git("commit", "--quiet", "-m", "promote weixin-worker");
    const promoteSha = git("rev-parse", "HEAD");
    for (const ev of ["pull_request", "merge_group"]) {
      const kv = runPlan(".github/workflows/pion-station-main.yml", promoteSha, ev);
      assert.equal(kv.check_linux, "true", `workflow-only formal promotion (${ev}) must set check_linux=true`);
    }
    const checkRes = spawnSync("sh", ["scripts/check.sh", "full", `${baseSha}..${promoteSha}`], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: `${join(dir, ".test-bin")}:${process.env.PATH ?? ""}`, STILLFAIL_CHECK_PART: "ts", GITHUB_EVENT_NAME: "pull_request" },
    });
    const checkOut = `${checkRes.stdout ?? ""}${checkRes.stderr ?? ""}`;
    assert.notEqual(checkRes.status, 0, "real check.sh full must fail on newly promoted side test with unlisted waits");
    assert.match(checkOut, /the tests' real waits only fall/);
    assert.match(checkOut, /pion\/station-host\/tests\/e2e\/weixin-worker\.test\.ts: 1 real waits/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("package.json-only promotion triggers --formal-added, plan.sh check_linux, and real check.sh test-sleeps gate", () => {
  const root = join(import.meta.dirname, "..");
  const checkSh = readFileSync(join(root, "scripts/check.sh"), "utf8");
  const orphanSrc = readFileSync(join(root, "scripts/orphan-tests.ts"), "utf8");
  const dir = mkdtempSync(join(tmpdir(), "test-sleeps-pkg-promote-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    populateMinimalPassingCheckRepo(root, dir, checkSh, orphanSrc);
    mkdirSync(join(dir, "pkg"), { recursive: true });
    writeFileSync(join(dir, ".github/workflows/ci.yml"), "jobs:\n  t:\n    steps:\n      - run: pnpm --dir pkg test\n");
    writeFileSync(join(dir, "pkg/package.json"), JSON.stringify({ scripts: { test: "true" } }, null, 2) + "\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    writeFileSync(
      join(dir, "pkg/package.json"),
      JSON.stringify({ scripts: { test: "node --test ../pion/station-host/tests/e2e/weixin-worker.test.ts" } }, null, 2) + "\n",
    );
    git("add", "pkg/package.json");
    git("commit", "--quiet", "-m", "promote via package.json");
    const headSha = git("rev-parse", "HEAD");

    const added = execFileSync("node", ["scripts/orphan-tests.ts", "--formal-added", baseSha], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
    assert.equal(added, "pion/station-host/tests/e2e/weixin-worker.test.ts");

    for (const ev of ["pull_request", "merge_group"]) {
      const out = execFileSync("bash", ["scripts/plan.sh"], {
        cwd: dir,
        input: "pkg/package.json\n",
        encoding: "utf8",
        env: { ...process.env, GITHUB_EVENT_NAME: ev, GITHUB_REF: "refs/heads/feat/x", range: `${baseSha}..${headSha}` },
      });
      const kv = Object.fromEntries(out.trim().split("\n").map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i), l.slice(i + 1)];
      }));
      assert.equal(kv.check_linux, "true", `package.json promotion (${ev}) must set check_linux=true`);
    }

    const checkRes = spawnSync("sh", ["scripts/check.sh", "full", `${baseSha}..${headSha}`], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: `${join(dir, ".test-bin")}:${process.env.PATH ?? ""}`, STILLFAIL_CHECK_PART: "ts", GITHUB_EVENT_NAME: "pull_request" },
    });
    const checkOut = `${checkRes.stdout ?? ""}${checkRes.stderr ?? ""}`;
    assert.notEqual(checkRes.status, 0, "real check.sh full must fail on package.json-promoted test with unlisted waits");
    assert.match(checkOut, /the tests' real waits only fall/);
    assert.match(checkOut, /pion\/station-host\/tests\/e2e\/weixin-worker\.test\.ts: 1 real waits/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every LISTS entry matches META_TRIGGER_SOURCE and sleeps_main, and editing scripts/windows-checks.ts triggers check_linux and fails test-sleeps", () => {
  const root = join(import.meta.dirname, "..");
  const checkSh = readFileSync(join(root, "scripts/check.sh"), "utf8");
  const sleepsMain = new RegExp(checkSh.match(/^sleeps_main='([^']+)'$/m)![1]!);
  const metaTrigger = new RegExp(META_TRIGGER_SOURCE);
  for (const listFile of LISTS) {
    assert.equal(metaTrigger.test(listFile), true, `META_TRIGGER_SOURCE must match LISTS entry ${listFile}`);
    assert.equal(sleepsMain.test(listFile), true, `sleeps_main must match LISTS entry ${listFile}`);
  }

  const dir = mkdtempSync(join(tmpdir(), "test-sleeps-windows-list-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    execFileSync("mkdir", ["-p", join(dir, ".github/workflows"), join(dir, "scripts"), join(dir, "pion/station-host/tests/e2e")]);
    writeFileSync(join(dir, "scripts/plan.sh"), readFileSync(join(root, "scripts/plan.sh")));
    writeFileSync(join(dir, "scripts/check.sh"), checkSh);
    writeFileSync(join(dir, "scripts/orphan-tests.ts"), readFileSync(join(root, "scripts/orphan-tests.ts")));
    writeFileSync(join(dir, "scripts/side.sh"), "node --test pion/station-host/tests/e2e/weixin-worker.test.ts\n");
    writeFileSync(join(dir, "scripts/pion-station-e2e-gate.mjs"), "export const SUITES = [];\n");
    writeFileSync(join(dir, "scripts/windows-checks.ts"), "export const CHECKS = [];\n");
    writeFileSync(join(dir, "pion/station-host/tests/ci-tap-suites.json"), "{}\n");
    writeFileSync(join(dir, "scripts/test-sleeps.allow.json"), "{}\n");
    writeFileSync(join(dir, ".github/workflows/win.yml"), "jobs:\n  w:\n    steps:\n      - run: node scripts/windows-checks.ts\n");
    writeFileSync(join(dir, "pion/station-host/tests/e2e/weixin-worker.test.ts"), "await new Promise((r) => setTimeout(r, 10));\n");
    git("add", ".");
    git("commit", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    writeFileSync(join(dir, "scripts/windows-checks.ts"), "export const CHECKS = [String.raw`node --test pion/station-host/tests/e2e/weixin-worker.test.ts`];\n");
    git("add", "scripts/windows-checks.ts");
    git("commit", "-m", "add weixin-worker to windows-checks");
    const headSha = git("rev-parse", "HEAD");

    const out = execFileSync("bash", ["scripts/plan.sh"], {
      cwd: dir,
      input: "scripts/windows-checks.ts\n",
      encoding: "utf8",
      env: { ...process.env, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/heads/feat/x", range: `${baseSha}..${headSha}` },
    });
    const kv = Object.fromEntries(out.trim().split("\n").map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i), l.slice(i + 1)];
    }));
    assert.equal(kv.check_linux, "true", "editing scripts/windows-checks.ts must keep check_linux=true");

    let failed = false;
    let output = "";
    try {
      execFileSync("node", [join(root, "scripts/test-sleeps.ts"), "--base", baseSha], { cwd: dir, encoding: "utf8", stdio: "pipe" });
    } catch (err) {
      failed = true;
      output = `${(err as { stdout?: string }).stdout ?? ""}${(err as { stderr?: string }).stderr ?? ""}`;
    }
    assert.equal(failed, true, "test-sleeps.ts --base must reject unlisted wait promoted via scripts/windows-checks.ts");
    assert.match(output, /pion\/station-host\/tests\/e2e\/weixin-worker\.test\.ts: 1 real waits/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractExplicitNodeTests handles direct/wrapped invocations, real check.sh heredocs, and rejects echo/printf", () => {
  const root = join(import.meta.dirname, "..");
  const target = "scripts/test-extra.mjs";
  const tracked = [target, "e2e/pair.ts", ".github/workflows/ci.yml", "scripts/check.sh", "scripts/side.sh", "scripts/pion-station-e2e-gate.mjs", "pion/station-host/tests/ci-tap-suites.json"];
  for (const [label, cmd] of [
    ["direct", `node --test ${target}`],
    ["native.ts wrapper", `node scripts/native.ts run cli -- node --test ${target}`],
    ["timeout wrapper", `timeout 60 node --test ${target}`],
    ["env wrapper", `env FOO=1 node --test ${target}`],
    ["step wrapper", `step --inline "extra" index node --test ${target}`],
    ["parsed wrapper", `parsed "extra" index node --test ${target}`],
    ["with-timeout.sh wrapper", `bash scripts/with-timeout.sh 30 node --test ${target}`],
  ] as const) {
    const files: Record<string, string> = {
      ".github/workflows/ci.yml": `jobs:\n  test:\n    steps:\n      - run: ${cmd}\n`,
      "scripts/check.sh": "",
      "scripts/side.sh": "",
      "scripts/pion-station-e2e-gate.mjs": "export const SUITES = [];\n",
      "pion/station-host/tests/ci-tap-suites.json": "{}",
      [target]: "export {};\n",
    };
    const formal = formalCiFiles((f) => files[f], tracked);
    assert.ok(formal.has(target), `${label}: ${target} must enter formalCiFiles`);
  }

  // Negative cases: arguments to echo/printf must never be treated as node --test invocations.
  for (const [label, cmd] of [
    ["echo", "echo node --test e2e/pair.ts"],
    ["printf", "printf '%s\\n' \"node --test e2e/pair.ts\""],
    ["native echo", "node scripts/native.ts run cli -- echo node --test e2e/pair.ts"],
  ] as const) {
    const files: Record<string, string> = {
      ".github/workflows/ci.yml": `jobs:\n  test:\n    steps:\n      - run: ${cmd}\n`,
      "scripts/check.sh": "",
      "scripts/side.sh": "",
      "scripts/pion-station-e2e-gate.mjs": "export const SUITES = [];\n",
      "pion/station-host/tests/ci-tap-suites.json": "{}",
      "e2e/pair.ts": "export {};\n",
    };
    const formal = formalCiFiles((f) => files[f], tracked);
    assert.equal(formal.has("e2e/pair.ts"), false, `${label}: must not enter formalCiFiles`);
  }

  // Real scripts/check.sh (with the <<'TS' heredoc containing "iroh's") must not swallow subsequent node --test invocations.
  const baseTracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
  const realRead = createTrackedReader(root);
  const checkSh = realRead("scripts/check.sh");
  assert.match(checkSh, /iroh's/, "real check.sh fixture must retain the apostrophe inside <<'TS' heredoc");
  const realFormal = formalCiFiles(realRead, baseTracked);
  assert.ok(realFormal.has("test/stillfail-admin-wrapper.test.ts"), "real check.sh line 1536 must be parsed past <<'TS' heredoc");
  const injectedTracked = [...baseTracked, target];
  const injectedRead = (f: string): string => {
    if (f === target) return "export {};\n";
    if (f === "scripts/check.sh") {
      return checkSh.replace(
        "step \"stillfail admin wrapper test\" node scripts/native.ts run cli -- node --test test/stillfail-admin-wrapper.test.ts",
        `step "stillfail admin wrapper test" node scripts/native.ts run cli -- node --test test/stillfail-admin-wrapper.test.ts ${target}`,
      );
    }
    return realRead(f);
  };
  const injectedFormal = formalCiFiles(injectedRead, injectedTracked);
  assert.ok(injectedFormal.has(target), `injected ${target} after <<'TS' heredoc in real check.sh must enter formalCiFiles`);
  const injectedIssues = formalCoverageIssues(injectedTracked, injectedRead, { lists: LISTS, picks: PICKS });
  assert.ok(
    injectedIssues.some((i) => i.startsWith(`${target}:`) && i.includes("SCOPE")),
    `expected SCOPE coverage error for ${target}, got ${JSON.stringify(injectedIssues.filter((i) => i.startsWith(`${target}:`)))}`,
  );
});

test("R7: if/while/until conditions, bash <<'SH' heredocs, G3 ./side normalization, and echo/printf run filtering", () => {
  const root = join(import.meta.dirname, "..");
  const baseTracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
  const realRead = createTrackedReader(root);
  const checkSh = realRead("scripts/check.sh");

  // 1. P1-1: direct vs `if ! node --test` vs `bash <<'SH'` heredoc in pion-ui.yml.
  const extraWeb = "pion/app/scripts/test-extra-web.mjs";
  const webTracked = [...baseTracked, extraWeb];
  for (const [label, runBlock] of [
    ["direct", `      - run: node --test ${extraWeb}\n`],
    ["if condition", `      - run: |\n          if ! node --test ${extraWeb}; then exit 1; fi\n`],
    ["while condition", `      - run: |\n          while node --test ${extraWeb}; do break; done\n`],
    ["until condition", `      - run: |\n          until node --test ${extraWeb}; do break; done\n`],
    ["bash heredoc", `      - run: |\n          bash -euo pipefail <<'SH'\n          node --test ${extraWeb}\n          SH\n`],
  ] as const) {
    const patchedRead = (f: string): string => {
      if (f === extraWeb) return "export {};\n";
      if (f === ".github/workflows/pion-ui.yml") return `${realRead(f)}\n  extra-r7:\n    steps:\n${runBlock}`;
      return realRead(f);
    };
    const formal = formalCiFiles(patchedRead, webTracked);
    assert.ok(formal.has(extraWeb), `${label}: ${extraWeb} must enter formalCiFiles`);
    const issues = formalCoverageIssues(webTracked, patchedRead, { lists: LISTS, picks: PICKS }).filter((i) => i.startsWith(`${extraWeb}:`));
    assert.ok(issues.some((i) => i.includes("SCOPE")), `${label}: expected SCOPE failure for ${extraWeb}, got ${JSON.stringify(issues)}`);
  }

  // Temp git repo confirms `--formal-added` catches both `if ! node --test` and `bash <<'SH'`.
  const dir = mkdtempSync(join(tmpdir(), "test-sleeps-r7-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "pion/app/scripts"), { recursive: true });
    mkdirSync(join(dir, "pion/station-host/tests/e2e"), { recursive: true });
    writeFileSync(join(dir, "scripts/orphan-tests.ts"), readFileSync(join(root, "scripts/orphan-tests.ts")));
    writeFileSync(join(dir, "scripts/check.sh"), "");
    writeFileSync(join(dir, "scripts/side.sh"), "");
    writeFileSync(join(dir, "scripts/pion-station-e2e-gate.mjs"), "export const SUITES = [];\n");
    writeFileSync(join(dir, "scripts/windows-checks.ts"), "export const CHECKS = [];\n");
    writeFileSync(join(dir, "pion/station-host/tests/ci-tap-suites.json"), "{}\n");
    writeFileSync(join(dir, extraWeb), "export {};\n");
    writeFileSync(join(dir, "pion/station-host/tests/e2e/weixin-worker.test.ts"), "export {};\n");
    writeFileSync(join(dir, ".github/workflows/pion-ui.yml"), "jobs:\n  web:\n    steps:\n      - run: true\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    for (const [label, step] of [
      ["if condition", `if ! node --test ${extraWeb}; then exit 1; fi`],
      ["bash heredoc", `bash <<'SH'\n          node --test ${extraWeb}\n          SH`],
    ] as const) {
      writeFileSync(join(dir, ".github/workflows/pion-ui.yml"), `jobs:\n  web:\n    steps:\n      - run: |\n          ${step}\n`);
      const added = execFileSync("node", ["scripts/orphan-tests.ts", "--formal-added", baseSha], { cwd: dir, encoding: "utf8" }).trim();
      assert.equal(added, extraWeb, `${label}: --formal-added must report ${extraWeb}`);
    }

    // 3. P2-3: echo/printf mentioning a standard *.test.ts name must stay out of run, explicitTests, and --formal-added.
    const stdTest = "pion/station-host/tests/e2e/weixin-worker.test.ts";
    writeFileSync(
      join(dir, ".github/workflows/pion-ui.yml"),
      [
        "jobs:",
        "  web:",
        "    steps:",
        "      - run: |",
        `          echo node --test ${stdTest}`,
        `          printf '%s\\n' "node --test ${stdTest}"`,
        "",
      ].join("\n"),
    );
    const echoAdded = execFileSync("node", ["scripts/orphan-tests.ts", "--formal-added", baseSha], { cwd: dir, encoding: "utf8" }).trim();
    assert.equal(echoAdded, "", "echo/printf of a standard *.test.ts file must not trigger --formal-added");
    const echoTracked = [stdTest, ".github/workflows/pion-ui.yml", "scripts/check.sh", "scripts/side.sh", "scripts/pion-station-e2e-gate.mjs", "scripts/windows-checks.ts", "pion/station-host/tests/ci-tap-suites.json"];
    const echoRead = createTrackedReader(dir);
    const reached = collectReachableTests(echoTracked, echoRead, { lists: LISTS, picks: PICKS });
    assert.equal(reached.run.has(stdTest), false, "echo/printf must not add standard *.test.ts to run");
    assert.equal(reached.explicitTests.has(stdTest), false, "echo/printf must not add standard *.test.ts to explicitTests");
    assert.equal(formalCiFiles(echoRead, echoTracked).has(stdTest), false, "echo/printf must not add standard *.test.ts to formalCiFiles");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. P1-2: G3 line in real scripts/check.sh treats `./side/test-extra.ts` and `side/test-extra.ts` identically.
  const g3Extra = "station/side/test-extra.ts";
  const g3Tracked = [...baseTracked, g3Extra];
  const g3Results: string[][] = [];
  for (const arg of ["./side/test-extra.ts", "side/test-extra.ts"]) {
    const patchedRead = (f: string): string => {
      if (f === g3Extra) return "export {};\n";
      if (f === "scripts/check.sh") {
        return checkSh.replace(
          "--test-timeout=15000 side/pion-station-sessions-host-e2e.test.ts",
          `--test-timeout=15000 side/pion-station-sessions-host-e2e.test.ts ${arg}`,
        );
      }
      return realRead(f);
    };
    const formal = formalCiFiles(patchedRead, g3Tracked);
    assert.ok(formal.has(g3Extra), `G3 arg ${arg} must normalize to ${g3Extra} in formalCiFiles`);
    const issues = formalCoverageIssues(g3Tracked, patchedRead, { lists: LISTS, picks: PICKS }).filter((i) => i.startsWith(`${g3Extra}:`));
    assert.ok(issues.length > 0, `G3 arg ${arg} must trigger coverage error for ${g3Extra}`);
    g3Results.push(issues);
  }
  assert.deepEqual(g3Results[0], g3Results[1], "./side/test-extra.ts and side/test-extra.ts must produce identical coverage issues");
});
