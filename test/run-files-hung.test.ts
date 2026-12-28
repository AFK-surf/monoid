import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// A station test file that hangs is asked where (SIGUSR2, scripts/check.sh) and names the test running, however it is run
// (station/test/setup-env.mjs). It says that none runs only where none does: said of a test that hung, it sent people to
// the file's hooks (check-station 159788127512).
const skip = process.platform === "win32" ? "the station's suite runs on Linux and macOS" : false;
const files = ["test/a.test.ts", "test/b.test.ts"];
const none = "no test running: a hook, or what its tests left open";
for (const [how, args, prefix] of [
  ["a process of its own", [files[0]!], ""],
  ["a batch of one", ["./test/run-files.mjs", "--batch", "timing.json", files[0]!], ""],
  ["a batch of several", ["./test/run-files.mjs", "--batch", "timing.json", ...files], `${files[0]} > file > `],
] as const) test(`a hung station test file names the test running: ${how}`, { skip }, (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "hung-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ["test", "said"]) mkdirSync(join(cwd, dir));
  for (const f of ["run-files.mjs", "setup-env.mjs", "left-running.ts", "pion-pinned.ts"]) copyFileSync(join("station/test", f), join(cwd, "test", f));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  // (each asks its own process, as check.sh does, and goes on once that was answered)
  writeFileSync(join(cwd, files[0]!), `
    import { renameSync } from "node:fs";
    import { createServer } from "node:net";
    import { after, test } from "node:test";
    const ask = async (at: string) => {
      const heard = new Promise((done) => process.once("SIGUSR2", done));
      const open = createServer().listen(0, "127.0.0.1"); // (what hangs keeps its process; a signal waited for does not)
      process.kill(process.pid, "SIGUSR2");
      await heard;
      open.close();
      renameSync("said/" + process.pid, "said/" + at);
    };
    test("first", () => ask("test"));
    test("second", async (t) => {
      await t.test("inner", () => ask("inner"));
      await ask("outer");
    });
    after(() => ask("after"));
  `);
  writeFileSync(join(cwd, files[1]!), 'import { test } from "node:test"; test("other", () => {});');
  const run = spawnSync(process.execPath, ["--import", "./test/setup-env.mjs", ...args], {
    cwd, encoding: "utf8", env: { PATH: process.env.PATH, TMPDIR: cwd, STILLFAIL_TEST_HUNG: join(cwd, "said") },
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const said = (at: string) => readFileSync(join(cwd, "said", at), "utf8").split("\n").slice(1).filter((l) => /test/.test(l)).map((l) => l.trim().replace(/ \d+ s$/, ""));
  assert.deepEqual(said("test"), [`test "${prefix}first" running`]);
  assert.ok(said("inner").includes(`test "${prefix}second > inner" running`), said("inner").join());
  assert.deepEqual(said("outer"), [`test "${prefix}second" running`]);
  assert.equal(said("after").includes(none), prefix === "", said("after").join());
});
