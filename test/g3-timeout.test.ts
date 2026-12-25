import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/g3-timeout.mjs", import.meta.url));

test("g3-timeout passes through exit status and stdout", () => {
  const r = spawnSync(
    process.execPath,
    [script, "5000", "--", process.execPath, "-e", "console.log('ok-g3')"],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "ok-g3");

  const fail = spawnSync(
    process.execPath,
    [script, "5000", "--", process.execPath, "-e", "process.exit(7)"],
    { encoding: "utf8" },
  );
  assert.equal(fail.status, 7, fail.stderr);
});

test("g3-timeout requests SIGUSR2 dump and stops a hung child group with code 124", () => {
  const dir = mkdtempSync(join(tmpdir(), "g3-timeout-test-"));
  try {
    const hung = join(dir, "sample.test.mjs");
    const env = { ...process.env, STILLFAIL_TEST_HUNG: dir };
    const code = [
      "import { writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "const report = join(process.env.STILLFAIL_TEST_HUNG, String(process.pid));",
      // (its file made and still empty, as the watchdog may find it between the two: no report yet)
      "writeFileSync(report, '');",
      "process.on('SIGUSR2', () => {",
      "  writeFileSync(report, 'stuck-at-demo\\n');",
      "});",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const r = spawnSync(
      process.execPath,
      [script, "800", "--", process.execPath, "--input-type=module", "-e", code, hung],
      { encoding: "utf8", env, timeout: 10_000 },
    );
    assert.equal(r.status, 124, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.match(r.stderr, /\[g3-timeout\] exceeded 800ms/);
    assert.match(r.stderr, /stuck-at-demo/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
