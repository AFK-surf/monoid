// A process lookup that fails is never read as "no such process" or "no children" (child-processes.ts).
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkLauncherSignalMasks,
  GLIBC_BLOCK_ALL_STANDARD_MASK,
  isProcessGoneError,
  isTransientAllSignalsBlocked,
  linuxChildren,
  pgrepChildren,
  procStatusMask,
  psField,
} from "./child-processes.ts";

/// `ps` and `pgrep` as fakes that end as told, first on PATH for the test.
function withFakes(t: { after(f: () => unknown): void }, status: number, out: string, err: string) {
  const dir = mkdtempSync(join(tmpdir(), "child-processes-"));
  for (const name of ["ps", "pgrep"]) {
    writeFileSync(join(dir, name), `#!/bin/sh\nprintf '%s' '${out}'\nprintf '%s' '${err}' >&2\nexit ${status}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
}

test("a ps or pgrep that failed (exit 2, its words on stderr) throws, never answers none", { skip: process.platform === "win32" }, (t) => {
  withFakes(t, 2, "", "ps: something went wrong");
  assert.throws(() => psField(4242, "args"), /failed \(2\)/);
  assert.throws(() => pgrepChildren(4242), /failed \(2\)/);
});

test("exit 1 with nothing said is none", { skip: process.platform === "win32" }, (t) => {
  withFakes(t, 1, "", "");
  assert.equal(psField(4242, "args"), "");
  assert.deepEqual(pgrepChildren(4242), []);
});

test("exit 1 with words on stderr is a failure", { skip: process.platform === "win32" }, (t) => {
  withFakes(t, 1, "", "ps: unknown option");
  assert.throws(() => psField(4242, "args"), /failed \(1\)/);
  assert.throws(() => pgrepChildren(4242), /failed \(1\)/);
});

const errno = (code: string) => Object.assign(new Error(code), { code });

test("ENOENT and ESRCH mean the process is gone; any other error does not", () => {
  for (const code of ["ENOENT", "ESRCH"]) assert.equal(isProcessGoneError(errno(code)), true, code);
  for (const code of ["EACCES", "EPERM", "EIO"]) assert.equal(isProcessGoneError(errno(code)), false, code);
  for (const other of [undefined, null, {}]) assert.equal(isProcessGoneError(other), false, String(other));
});

/// A `/proc` of process 1 with threads 1 and 2: thread 1 started 10 and 11, thread 2 started 20; `fail` makes one path
/// throw the given code instead.
function fakeProc(fail: { path: string; code: string } | null) {
  const files: Record<string, string> = {
    "/proc/1/task/1/children": "10 11 ",
    "/proc/1/task/2/children": "20 ",
    "/proc/10/cmdline": "ten\0a\0",
    "/proc/11/cmdline": "eleven\0",
    "/proc/20/cmdline": "twenty\0",
  };
  const check = (path: string) => { if (fail?.path === path) throw errno(fail.code); };
  return {
    readdirSync: ((path: string) => { check(path); assert.equal(path, "/proc/1/task"); return ["1", "2"]; }) as never,
    readFileSync: ((path: string) => { check(path); const f = files[path]; if (f === undefined) throw errno("ENOENT"); return f; }) as never,
  };
}

test("linuxChildren reads every thread's children", () => {
  assert.deepEqual(linuxChildren(1, fakeProc(null)), [
    { pid: 10, command: "ten a" }, { pid: 11, command: "eleven" }, { pid: 20, command: "twenty" },
  ]);
});

for (const code of ["ENOENT", "ESRCH"]) {
  test(`linuxChildren: ${code} on the task list is a process gone, so none`, () => {
    assert.deepEqual(linuxChildren(1, fakeProc({ path: "/proc/1/task", code })), []);
  });
  test(`linuxChildren: ${code} on a thread's children skips that thread alone`, () => {
    assert.deepEqual(linuxChildren(1, fakeProc({ path: "/proc/1/task/1/children", code })), [{ pid: 20, command: "twenty" }]);
  });
  test(`linuxChildren: ${code} on a child's cmdline skips that child alone`, () => {
    assert.deepEqual(linuxChildren(1, fakeProc({ path: "/proc/11/cmdline", code })), [
      { pid: 10, command: "ten a" }, { pid: 20, command: "twenty" },
    ]);
  });
}

for (const path of ["/proc/1/task", "/proc/1/task/1/children", "/proc/11/cmdline"]) {
  test(`linuxChildren: EACCES on ${path} throws, never answers none`, () => {
    assert.throws(() => linuxChildren(1, fakeProc({ path, code: "EACCES" })), { code: "EACCES" });
  });
}

// SIGHUP(1) | SIGINT(2) | SIGUSR1(10) | SIGUSR2(12) | SIGTERM(15) = 0x4a03 = 18947n
const LAUNCHER_BITS = (1n << 0n) | (1n << 1n) | (1n << 9n) | (1n << 11n) | (1n << 14n);
const statusWithSigBlk = (hex: string) => `Name:\tstation\nSigBlk:\t${hex}\nSigIgn:\t0000000000000000\n`;

test("procStatusMask parses hex fields and rejects missing or malformed values", () => {
  assert.equal(procStatusMask(statusWithSigBlk("0000000000004a03"), "SigBlk"), 0x4a03n);
  assert.equal(procStatusMask(statusWithSigBlk("fffffffe7ffbfeff"), "SigBlk"), 0xfffffffe7ffbfeffn);
  assert.throws(() => procStatusMask("Name:\tstation\n", "SigBlk"), /missing or malformed SigBlk/);
  assert.throws(() => procStatusMask("SigBlk:\tnot-hex\n", "SigBlk"), /missing or malformed SigBlk/);
});

test("isTransientAllSignalsBlocked matches glibc __libc_signal_block_all mask alone", () => {
  assert.equal(GLIBC_BLOCK_ALL_STANDARD_MASK, 0x7ffbfeffn);
  assert.equal(isTransientAllSignalsBlocked(0xfffffffe7ffbfeffn), true);
  assert.equal(isTransientAllSignalsBlocked(0x000000007ffbfeffn), true);
  assert.equal(isTransientAllSignalsBlocked(0x0000000000004a03n), false);
  assert.equal(isTransientAllSignalsBlocked(0x0000000000004002n), false);
  assert.equal(isTransientAllSignalsBlocked(0n), false);
});

test("checkLauncherSignalMasks returns empty deferred list when no thread blocks launcher signals", async () => {
  const statuses: Record<string, string> = {
    "100": statusWithSigBlk("0000000000001000"), // SIGPIPE only
    "101": statusWithSigBlk("0000000000000000"),
  };
  const deferred = await checkLauncherSignalMasks(100, ["100", "101"], LAUNCHER_BITS, async (t) => statuses[t]!, {
    allowTransientAllBlocked: true,
  });
  assert.deepEqual(deferred, []);
});

test("checkLauncherSignalMasks fails immediately on partial launcher signal masks even when transient deferral is enabled", async () => {
  for (const hex of ["0000000000004002", "0000000000004a03"]) {
    await assert.rejects(
      () => checkLauncherSignalMasks(100, ["100", "101"], LAUNCHER_BITS, async (t) => statusWithSigBlk(t === "101" ? hex : "0000000000000000"), {
        allowTransientAllBlocked: true,
      }),
      { name: "AssertionError", message: /thread 101 blocks no launcher signal/ },
    );
  }
});

test("checkLauncherSignalMasks defers glibc block-all window and passes once the thread restores its mask", async () => {
  let round = 0;
  const readTask = async (task: string) => {
    if (task === "101" && round === 0) return statusWithSigBlk("fffffffe7ffbfeff");
    return statusWithSigBlk("0000000000000000");
  };
  const deferred = await checkLauncherSignalMasks(100, ["100", "101"], LAUNCHER_BITS, readTask, {
    allowTransientAllBlocked: true,
  });
  assert.deepEqual(deferred, ["101"]);
  round = 1;
  assert.deepEqual(
    await checkLauncherSignalMasks(100, deferred, LAUNCHER_BITS, readTask, { allowTransientAllBlocked: false }),
    [],
  );
});

for (const code of ["ENOENT", "ESRCH"]) {
  test(`checkLauncherSignalMasks: deferred non-main thread exiting with ${code} on recheck passes`, async () => {
    let round = 0;
    const readTask = async (task: string) => {
      if (task === "101" && round === 0) return statusWithSigBlk("fffffffe7ffbfeff");
      if (task === "101") throw errno(code);
      return statusWithSigBlk("0000000000000000");
    };
    const deferred = await checkLauncherSignalMasks(100, ["100", "101"], LAUNCHER_BITS, readTask, {
      allowTransientAllBlocked: true,
    });
    assert.deepEqual(deferred, ["101"]);
    round = 1;
    assert.deepEqual(
      await checkLauncherSignalMasks(100, deferred, LAUNCHER_BITS, readTask, { allowTransientAllBlocked: false }),
      [],
    );
  });

  test(`checkLauncherSignalMasks: main thread disappearing with ${code} still throws`, async () => {
    await assert.rejects(
      () => checkLauncherSignalMasks(100, ["100"], LAUNCHER_BITS, async () => { throw errno(code); }, {
        allowTransientAllBlocked: true,
      }),
      { code },
    );
  });
}

test("checkLauncherSignalMasks fails on final check when a thread persistently blocks all signals", async () => {
  const readTask = async () => statusWithSigBlk("fffffffe7ffbfeff");
  const deferred = await checkLauncherSignalMasks(100, ["100", "101"], LAUNCHER_BITS, readTask, {
    allowTransientAllBlocked: true,
  });
  assert.deepEqual(deferred, ["100", "101"]);
  await assert.rejects(
    () => checkLauncherSignalMasks(100, deferred, LAUNCHER_BITS, readTask, { allowTransientAllBlocked: false }),
    { name: "AssertionError", message: /thread 100 blocks no launcher signal/ },
  );
});
