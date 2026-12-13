// node --test pion/app/scripts/waitfor.test.mjs: --present and --exists modes of waitfor.mjs.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const WAITFOR = join(dirname(fileURLToPath(import.meta.url)), "waitfor.mjs");

function runWaitfor(args) {
  return spawnSync(process.execPath, [WAITFOR, ...args], { encoding: "utf8" });
}

function spawnWaitfor(args) {
  const child = spawn(process.execPath, [WAITFOR, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, done };
}

test("--present exits 0 immediately for a pre-existing zero-byte file", () => {
  const dir = mkdtempSync(join(tmpdir(), "waitfor-test-"));
  try {
    const lock = join(dir, ".core.lock");
    writeFileSync(lock, "");
    const res = runWaitfor(["--deadline", "5", "--present", lock]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), lock);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--present wakes via fs.watch when a zero-byte file is created asynchronously", async () => {
  const dir = mkdtempSync(join(tmpdir(), "waitfor-test-"));
  try {
    const lock = join(dir, ".core.lock");
    const { done } = spawnWaitfor(["--deadline", "5", "--present", lock]);
    const timer = setTimeout(() => writeFileSync(lock, ""), 100);
    try {
      const res = await done;
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stdout.trim(), lock);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--present exits 2 after a short deadline when the file is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "waitfor-test-"));
  try {
    const missing = join(dir, "never-created.lock");
    const res = runWaitfor(["--deadline", "0.3", "--present", missing]);
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /waitfor: no /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--exists ignores a zero-byte file and exits 0 only after non-empty content is written", async () => {
  const dir = mkdtempSync(join(tmpdir(), "waitfor-test-"));
  try {
    const mark = join(dir, "mark");
    writeFileSync(mark, "");
    const timedOut = runWaitfor(["--deadline", "0.3", "--exists", mark]);
    assert.equal(timedOut.status, 2, timedOut.stderr);

    const { done } = spawnWaitfor(["--deadline", "5", "--exists", mark]);
    const timer = setTimeout(() => writeFileSync(mark, "ready\n"), 100);
    try {
      const res = await done;
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stdout.trim(), mark);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
