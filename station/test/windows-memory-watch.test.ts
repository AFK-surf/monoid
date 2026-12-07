// The memory watch on Windows (jobs/memory.ts, platform/windows.ts): the process table the runner lists
// (`stillfail-runner --ps`), a job's processes found under its runner as its group, and pausing a command (SIGSTOP,
// SIGCONT) through the runner's `--suspend` and `--resume`, as Windows has no such signals. Pure: no process is started.
import assert from "node:assert/strict";
import { test } from "node:test";
import { signalOn, unitsOf } from "../src/jobs/memory.ts";
import { runnerProcessTable } from "../src/platform/windows.ts";

test("the_runner's_table_is_read_each_process_its_own_group", () => {
  const text = JSON.stringify([
    { pid: 4, ppid: 0, bytes: 0, command: "System" },
    { pid: 700, ppid: 600, bytes: 52428800, command: "C:\\Program Files\\still.fail\\stillfail-runner.exe" },
    { pid: 701, ppid: 700, bytes: 42949672960, command: "C:\\Tools\\AssetRipper.exe" },
  ]);
  assert.deepEqual(runnerProcessTable(text), [
    { pid: 4, ppid: 0, pgid: 4, bytes: 0, command: "System" },
    { pid: 700, ppid: 600, pgid: 700, bytes: 52428800, command: "C:\\Program Files\\still.fail\\stillfail-runner.exe" },
    { pid: 701, ppid: 700, pgid: 701, bytes: 42949672960, command: "C:\\Tools\\AssetRipper.exe" },
  ]);
});

test("entries_without_a_pid_parent_or_bytes_are_passed_over", () => {
  const text = JSON.stringify([
    { pid: 0, ppid: 0, bytes: 0, command: "[System Process]" },
    { ppid: 1, bytes: 10, command: "no pid" },
    { pid: 10, bytes: 10, command: "no parent" },
    { pid: 11, ppid: 1, command: "no bytes" },
    { pid: 12, ppid: 1, bytes: -1, command: "negative" },
    { pid: 13, ppid: 1, bytes: 1.5, command: "fraction" },
    { pid: "14", ppid: 1, bytes: 10, command: "a string" },
    null,
    "line",
    { pid: 15, ppid: 1, bytes: 10 },
    { pid: 16, ppid: 1, bytes: 10, command: 7 },
  ]);
  assert.deepEqual(runnerProcessTable(text), [
    { pid: 15, ppid: 1, pgid: 15, bytes: 10, command: "" },
    { pid: 16, ppid: 1, pgid: 16, bytes: 10, command: "" },
  ]);
});

test("what_is_not_an_array_is_no_table", () => {
  for (const text of ["", "not json", "{\"pid\":1}", "null", "[{\"pid\":1,\"ppid\":0,\"bytes\":1,\"command\":\"x\"}"]) {
    assert.equal(runnerProcessTable(text), null, text);
  }
  assert.deepEqual(runnerProcessTable("[]\r\n"), []);
});

test("a_job's_processes_are_found_under_its_runner_and_named_by_their_program", () => {
  const table = runnerProcessTable(JSON.stringify([
    { pid: 500, ppid: 1, bytes: 300 << 20, command: "C:\\Program Files\\still.fail\\node.exe" },
    { pid: 700, ppid: 500, bytes: 2 << 20, command: "C:\\Program Files\\still.fail\\stillfail-runner.exe" },
    { pid: 701, ppid: 700, bytes: 4 << 20, command: "C:\\Program Files\\Git\\usr\\bin\\sh.exe" },
    { pid: 702, ppid: 701, bytes: 40 * 2 ** 30, command: "C:\\Tools\\AssetRipper.exe" },
    { pid: 800, ppid: 500, bytes: 1 << 20, command: "C:\\Program Files\\still.fail\\stillfail-runner.exe" },
    { pid: 801, ppid: 800, bytes: 9 << 20, command: "C:\\Users\\lin\\AppData\\Roaming\\npm\\node_modules\\claude.exe" },
    { pid: 802, ppid: 801, bytes: 6 << 20, command: "C:\\Program Files\\nodejs\\node.exe" },
  ]))!;
  const units = unitsOf(table, [{ id: "j1", session: "s1", pgid: 700, label: "job assets" }], [{ pid: 801, runner: 800, session: "s2" }], 500);
  assert.deepEqual(units.map((u) => ({ key: u.key, session: u.session, pids: [...u.pids].sort(), bytes: u.bytes, label: u.label })), [
    { key: "job:j1", session: "s1", pids: [700, 701, 702], bytes: (2 << 20) + (4 << 20) + 40 * 2 ** 30, label: "job assets" },
    { key: "pid:802", session: "s2", pids: [802], bytes: 6 << 20, label: "command node.exe (pid 802)" },
  ]);
});

test("on_windows_stop_and_continue_go_through_the_runner_other_signals_through_kill", () => {
  const calls: unknown[] = [];
  const signal = signalOn("windows", { kill: (pid, s) => calls.push(["kill", pid, s]), runner: (args) => calls.push(["runner", ...args]) });
  signal(702, "SIGSTOP");
  signal(702, "SIGCONT");
  signal(702, "SIGTERM");
  signal(702, "SIGKILL");
  assert.deepEqual(calls, [["runner", "--suspend", "702"], ["runner", "--resume", "702"], ["kill", 702, "SIGTERM"], ["kill", 702, "SIGKILL"]]);
});

test("elsewhere_every_signal_is_kill's", () => {
  for (const os of ["linux", "macos"]) {
    const calls: unknown[] = [];
    const signal = signalOn(os, { kill: (pid, s) => calls.push([pid, s]), runner: () => assert.fail("no runner off Windows") });
    signal(9, "SIGSTOP");
    signal(9, "SIGCONT");
    assert.deepEqual(calls, [[9, "SIGSTOP"], [9, "SIGCONT"]], os);
  }
});

test("a_signal_that_fails_never_reaches_the_watch", () => {
  const throwing = () => {
    throw new Error("ESRCH");
  };
  const windows = signalOn("windows", { kill: throwing, runner: throwing });
  const linux = signalOn("linux", { kill: throwing, runner: throwing });
  assert.doesNotThrow(() => {
    windows(1, "SIGSTOP");
    windows(1, "SIGKILL");
    linux(1, "SIGSTOP");
  });
});
