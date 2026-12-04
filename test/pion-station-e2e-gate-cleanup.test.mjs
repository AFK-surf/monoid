import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDirSafe, runSubprocess } from "../scripts/pion-station-e2e-gate.mjs";

test("removeDirSafe passes maxRetries/retryDelay and removes a real directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "pe2e-rm-test-"));
  mkdirSync(join(dir, "nested"), { recursive: true });
  writeFileSync(join(dir, "nested", "file.txt"), "hello");

  const calls = [];
  const res = removeDirSafe(dir, {
    maxRetries: 7,
    retryDelay: 25,
    rm: (target, opts) => {
      calls.push({ target, opts });
      assert.equal(opts.recursive, true);
      assert.equal(opts.force, true);
      assert.equal(opts.maxRetries, 7);
      assert.equal(opts.retryDelay, 25);
    },
  });
  assert.deepEqual(res, { ok: true });
  assert.equal(calls.length, 1);

  const realRes = removeDirSafe(dir);
  assert.deepEqual(realRes, { ok: true });
  assert.equal(existsSync(dir), false);
});

test("removeDirSafe catches persistent ENOTEMPTY instead of throwing", () => {
  const res = removeDirSafe("/tmp/fake-pe2e-dir", {
    rm: () => {
      const err = new Error("ENOTEMPTY, Directory not empty: '/tmp/fake-pe2e-dir'");
      err.code = "ENOTEMPTY";
      throw err;
    },
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /ENOTEMPTY/);
});

test("runSubprocess waits for killed process-group grandchildren before returning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe2e-pg-test-"));
  const activePids = new Set();
  const childScript = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    const { join } = require("node:path");
    const dir = process.argv[1];
    const writer = spawn(process.execPath, ["-e", \`
      const { writeFileSync } = require("node:fs");
      const { join } = require("node:path");
      let n = 0;
      setInterval(() => {
        try { writeFileSync(join(process.argv[1], "tick-" + (n++ % 4)), "x"); } catch {}
      }, 5);
    \`, dir], { stdio: "ignore" });
    writer.unref();
    setTimeout(() => {
      writeFileSync(join(dir, "ready"), String(writer.pid));
      process.exit(0);
    }, 60);
  `;

  try {
    const res = await runSubprocess({
      cmd: process.execPath,
      args: ["-e", childScript, dir],
      cwd: dir,
      env: process.env,
      timeoutSec: 15,
      activePids,
    });
    assert.equal(res.code, 0);
    assert.equal(res.timedOut, false);
    assert.equal(activePids.size, 0);

    // Immediately removing the directory right after runSubprocess resolves must succeed
    // with zero surviving writer recreating files inside it.
    const rmRes = removeDirSafe(dir, { maxRetries: 0, retryDelay: 0 });
    assert.deepEqual(rmRes, { ok: true });
    assert.equal(existsSync(dir), false);
  } finally {
    removeDirSafe(dir);
  }
});
