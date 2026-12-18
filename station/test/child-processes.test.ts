// A process lookup that fails is never read as "no such process" or "no children" (child-processes.ts).
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isProcessGoneError, linuxChildren, pgrepChildren, psField } from "./child-processes.ts";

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
