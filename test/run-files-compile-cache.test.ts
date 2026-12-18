import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// The station's test runner gives its files one Node compile cache for the run (station/test/run-files.mjs): a
// module a file before compiled is taken from it, one changed since is compiled again, errors keep their own file and
// line, a cache the caller names is the one used, and nothing is left in the scratch once the run ends.
test("a change to the station's test runner alone runs the station's suite", () => {
  const plan = execFileSync("bash", ["scripts/plan.sh"], { input: "station/test/run-files.mjs\n", encoding: "utf8" });
  assert.match(plan, /^station_tests=true$/m);
});

const skip = process.platform === "win32" ? "the station's suite runs on Linux and macOS" : false;
test("station files share one compile cache for the run; changes and errors stay the source's", { skip }, t => {
  const root = mkdtempSync(join(tmpdir(), "compile-cache-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "station");
  for (const dir of ["station/src", "station/test", "tmp"]) mkdirSync(join(root, dir), { recursive: true });
  for (const f of ["run-files.mjs", "setup-env.mjs", "left-running.ts", "pion-pinned.ts"]) {
    copyFileSync(join("station/test", f), join(cwd, "test", f));
  }
  const write = (file: string, text: string) => writeFileSync(join(cwd, file), text);
  write("package.json", '{"type":"module"}');
  for (const name of ["same", "changed"]) write("src/" + name + ".ts", "export const value: number = 1;\nexport const stack = new Error().stack;");
  // (files one at a time: the first's process has written the cache, at its exit, as the second begins)
  write("test/a-first.test.ts", `
    import assert from "node:assert/strict";
    import { getCompileCacheDir } from "node:module";
    import { test } from "node:test";
    test("first", async () => {
      assert.ok(getCompileCacheDir(), "a compile cache");
      assert.ok(!getCompileCacheDir().startsWith(process.env.STILLFAIL_TEST_TMP), "beside the scratch, not in it");
      const same = await import("../src/same.ts");
      assert.equal(same.value, 1);
      assert.ok(same.stack.includes("/src/same.ts:2:"), same.stack);
      console.log("cache", getCompileCacheDir());
    });
  `);
  write("test/b-second.test.ts", `
    import assert from "node:assert/strict";
    import { readdirSync, writeFileSync } from "node:fs";
    import { getCompileCacheDir } from "node:module";
    import { test } from "node:test";
    test("second", async () => {
      assert.ok(readdirSync(getCompileCacheDir(), { recursive: true }).length > 0, "what the first compiled is there");
      const same = await import("../src/same.ts");
      assert.equal(same.value, 1);
      assert.ok(same.stack.includes("/src/same.ts:2:"), same.stack);
      writeFileSync("src/changed.ts", "export const value: number = 2;");
      assert.equal((await import("../src/changed.ts")).value, 2);
    });
  `);
  const run = (files: string[], env: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, ["./test/run-files.mjs", ...files], {
      cwd, encoding: "utf8",
      env: { PATH: process.env.PATH, TMPDIR: join(root, "tmp"), STILLFAIL_TEST_TMP_BASE: join(root, "tmp"), STILLFAIL_NODE_TEST_JOBS: "1", ...env },
    });
    assert.ifError(result.error);
    assert.deepEqual(readdirSync(join(root, "tmp")), [], "the run's scratch and cache are gone");
    return { status: result.status, log: result.stdout + result.stderr };
  };
  // Two files register tests in the same helper. Large weights make even short tests appear in the timing report.
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts/station-slice.sh"), "test/one.test.ts:600 test/two.test.ts:600");
  write("test/helper.ts", 'import { test } from "node:test"; test("shared", () => {});');
  const entries = ["test/one.test.ts", "test/two.test.ts"];
  for (const file of entries) write(file, 'import "./helper.ts";');
  const timing = run(entries, { STILLFAIL_NODE_TEST_JOBS: "2", STILLFAIL_TEST_TIMING: "1" });
  assert.equal(timing.status, 0, timing.log);
  assert.match(timing.log, /\[timing\] station all: 2 files,/);
  for (const file of entries) assert.ok(timing.log.includes(file + ":"), timing.log);
  assert.doesNotMatch(timing.log, /helper\.ts:/);
  // (the second file changes changed.ts: a later run starts from it as written)
  const ok = run(["test/a-first.test.ts", "test/b-second.test.ts"]);
  assert.equal(ok.status, 0, ok.log);
  write("src/changed.ts", "export const value: number = 1;\nexport const stack = new Error().stack;");
  const own = join(root, "own-cache");
  const kept = run(["test/a-first.test.ts", "test/b-second.test.ts"], { NODE_COMPILE_CACHE: own });
  assert.equal(kept.status, 0, kept.log);
  assert.ok(kept.log.includes("cache " + own), kept.log);
  assert.ok(readdirSync(own, { recursive: true }).length > 0, "the caller's cache is kept");
  write("src/broken.ts", "const n: number = 1;\nconst bad: number = ;");
  write("src/throws.ts", 'import assert from "node:assert/strict";\nconst n: number = 1;\nassert.equal(n, 2);');
  write("test/syntax.test.ts", 'import "../src/broken.ts";');
  write("test/fail.test.ts", 'import "../src/same.ts";\nawait import("../src/throws.ts");');
  for (let i = 0; i < 2; i++) {
    const bad = run(["test/syntax.test.ts", "test/fail.test.ts"], { NODE_COMPILE_CACHE: own });
    assert.equal(bad.status, 1, bad.log);
    assert.match(bad.log, /broken\.ts:2\b/);
    assert.match(bad.log, /ERR_INVALID_TYPESCRIPT_SYNTAX/);
    assert.match(bad.log, /throws\.ts:3\b/);
    assert.match(bad.log, /ERR_ASSERTION/);
  }
});
