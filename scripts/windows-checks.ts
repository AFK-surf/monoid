// Schedule the longer checks first, including the two downloads for the tree test. The four compilers share the same
// slots as the other checks.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

type Check = readonly [name: string, script: string];
export type CheckSpec =
  | { name: string; files: readonly string[]; cwd?: string; command: string }
  | { name: string; files: readonly string[]; cwd?: string; prefix?: string; nodeArgs?: readonly string[]; testArgs?: readonly string[] };
export const CHECK_SPECS: readonly CheckSpec[] = [
  {
    name: "Admin wrappers",
    files: ["test/stillfail-admin-wrapper.test.ts"],
    prefix: "node scripts/native.ts run cli --",
  },
  {
    name: "Installer diagnostics",
    files: ["cloud/test/install-windows.test.ts"],
    prefix: String.raw`STILLFAIL_TEST_PION_BIN="$(cygpath -w "$(node scripts/native.ts file station-pion win32-x64)")" STILLFAIL_TEST_PION_ARCH=x64`,
    testArgs: [String.raw`--test-name-pattern='the Windows installer reports the new process|Extract-ZipMember and Expand-ZipFast|searches no modules|a home with other than ASCII|TurnsRun|zero-Node'`],
  },
  {
    name: "Windows station move",
    files: ["cloud/test/install-move-windows.test.ts"],
  },
  {
    name: "Two installers at once",
    files: ["cloud/test/install-windows-waiting.test.ts"],
  },
  {
    name: "Agent tree",
    files: ["pion/station-host/host_runtime/native/tree_win_test.c"],
    command: String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
# (with std/proc's own spawn, of the revision the workspace links)
rev=$(sed -n 's/^[[:space:]]*\([0-9a-f]\{40\}\)[[:space:]]*$/\1/p' pion/station/TOOLCHAIN | head -n 1); test -n "$rev"
mkdir -p "$RUNNER_TEMP/std-proc"
curl -fsSL --retry 3 -o "$RUNNER_TEMP/std-proc/pion_ioerr.h" "https://raw.githubusercontent.com/AFK-surf/pion/$rev/std/ioerr/csrc/pion_ioerr.h" &
header=$!
curl -fsSL --retry 3 -o "$RUNNER_TEMP/std-proc/proc_win.c" "https://raw.githubusercontent.com/AFK-surf/pion/$rev/std/proc/csrc/proc_win.c" &
source_pid=$!
failed=0
wait "$header" || failed=1
wait "$source_pid" || failed=1
test "$failed" = 0
"$cc" -std=c11 -O1 -I"$RUNNER_TEMP/std-proc" -o "$RUNNER_TEMP/tree_win_test.exe" $FILES -lws2_32 -ladvapi32
"$RUNNER_TEMP/tree_win_test.exe"`,
  },
  {
    name: "Station lifecycle",
    files: ["pion/station-host/tests/windows_lifecycle.mjs"],
    command: String.raw`node $FILES "$(cygpath -w "$(node scripts/native.ts file station-pion win32-x64)")"`,
  },
  {
    name: "Background jobs",
    files: ["pion/station-host/tests/windows_jobs.mjs"],
    command: String.raw`node $FILES "$(cygpath -w "$(node scripts/native.ts file station-pion win32-x64)")" "$(cygpath -w "$(node scripts/native.ts file runner win32-x64)")"`,
  },
  {
    name: "Turns as the station goes",
    files: ["pion/station-host/tests/windows_turns.mjs"],
    command: String.raw`node $FILES "$(cygpath -w "$(node scripts/native.ts file station-pion win32-x64)")" "$(cygpath -w "$(node scripts/native.ts file runner win32-x64)")"`,
  },
  {
    name: "Terminals",
    files: ["pion/station-host/tests/windows_terminal.mjs"],
    command: String.raw`node $FILES "$(cygpath -w "$(node scripts/native.ts file station-pion win32-x64)")" "$(cygpath -w "$(node scripts/native.ts file runner win32-x64)")" "$(cygpath -w "$(node scripts/native.ts file mesh win32-x64)")"`,
  },
  {
    name: "Model server",
    files: ["pion/station-host/tests/windows_model_server.mjs"],
    command: String.raw`node $FILES "$(cygpath -w "$(node scripts/native.ts file station-pion win32-x64)")" "$(cygpath -w "$(node scripts/native.ts file runner win32-x64)")"`,
  },
  {
    name: "Runner",
    cwd: "station",
    files: ["station/test/runner-windows.test.ts"],
    prefix: "cd station && node ../scripts/native.ts run runner pion-reader --",
    nodeArgs: ["--import", "./test/setup-env.mjs"],
  },
  {
    name: "Identity",
    files: ["pion/station-host/host_main/native/identity_win_test.c"],
    command: String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/identity_win_test.exe" $FILES -lws2_32 -ladvapi32 -lbcrypt
"$RUNNER_TEMP/identity_win_test.exe"`,
  },
  {
    name: "Job CLI",
    cwd: "station",
    files: ["station/test/job-cli.test.ts"],
    prefix: "cd station && node ../scripts/native.ts run cli --",
    nodeArgs: ["--import", "./test/setup-env.mjs"],
  },
  {
    name: "Command lookup",
    files: ["pion/station-host/host_upkeep/native/command_win_test.c"],
    command: String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/command_win_test.exe" $FILES -lws2_32
"$RUNNER_TEMP/command_win_test.exe"`,
  },
  {
    name: "Shared wake",
    files: ["pion/station-host/host_native/native/net_wake_win_test.c"],
    command: String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/net_wake_win_test.exe" $FILES -lws2_32 -lbcrypt
"$RUNNER_TEMP/net_wake_win_test.exe"`,
  },
  {
    name: "Runner connection",
    files: ["pion/station-host/host_sessions/native/runner_socket_win_test.c"],
    command: String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/runner_socket_win_test.exe" $FILES -lws2_32 -ladvapi32
"$RUNNER_TEMP/runner_socket_win_test.exe"`,
  },
  {
    name: "Memory watch",
    files: ["pion/station-host/host_upkeep/native/memory_watch_win_test.c"],
    command: String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
# The shared memory's directories watched (ReadDirectoryChangesW told through a socket pair), under a Chinese name.
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/memory_watch_win_test.exe" $FILES -lws2_32 -ladvapi32
"$RUNNER_TEMP/memory_watch_win_test.exe"`,
  },
  {
    name: "Runner's pid",
    files: ["pion/station-host/host_upkeep/native/runner_proc_win_test.c"],
    command: String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/runner_proc_win_test.exe" $FILES
"$RUNNER_TEMP/runner_proc_win_test.exe"`,
  },
  {
    name: "Private writes",
    files: ["pion/station-host/host_upkeep/native/share_files_win_test.c"],
    command: String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/share_files_win_test.exe" $FILES -lws2_32
"$RUNNER_TEMP/share_files_win_test.exe"`,
  },
  {
    name: "Connects' own files",
    files: ["pion/station-host/host_connects/native/drive_write_win_test.c"],
    command: String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/drive_write_win_test.exe" $FILES -ladvapi32 -lbcrypt -lntdll
"$RUNNER_TEMP/drive_write_win_test.exe"`,
  },
  {
    name: "Reader",
    files: [],
    command: String.raw`out=$("$(node scripts/native.ts file pion-reader win32-x64)" --version)
echo "$out"
echo "$out" | grep -q 'modes:'
echo "$out" | grep -q 'target=win32-x64'`,
  },
];

export const checks: Check[] = CHECK_SPECS.map((spec) => {
  for (const f of spec.files) {
    if (/\s/.test(f)) throw new Error(`CHECK_SPECS ${JSON.stringify(spec.name)}: file path must not contain whitespace: ${JSON.stringify(f)}`);
  }
  const renderedFiles = spec.files.map((f) => (spec.cwd ? posix.relative(spec.cwd, f) : f));
  if ("command" in spec) {
    return [spec.name, spec.command.replace("$FILES", () => renderedFiles.join(" "))];
  }
  if (spec.files.length === 0) {
    throw new Error(`CHECK_SPECS ${JSON.stringify(spec.name)}: node --test entry requires non-empty files`);
  }
  return [
    spec.name,
    [spec.prefix, "node", ...(spec.nodeArgs ?? []), "--test", ...(spec.testArgs ?? []), ...renderedFiles].filter(Boolean).join(" "),
  ];
});

// A file per process keeps stdout and stderr together and drains even a large failing test's log.
export async function runChecks(bash: string, root: string, jobs: Check[], timeout = 180_000, log = console.log) {
  const pending = jobs.values();
  const summary: string[] = [];
  let failed = false;
  async function worker() {
    for (const [name, script] of pending) {
      const dir = mkdtempSync(join(root, "w-"));
      const path = join(dir, "output.log");
      const fd = openSync(path, "w");
      const start = performance.now();
      const child = spawn(bash, ["-eo", "pipefail", "-c", script], {
        env: { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir, RUNNER_TEMP: dir },
        stdio: ["ignore", fd, fd],
      });
      closeSync(fd);
      let error = "";
      const timer = setTimeout(() => {
        error = "timed out";
        // Git Bash may be waiting for a compiler or a test with children of its own.
        if (process.platform === "win32" && child.pid) {
          const r = spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { timeout: 10_000 });
          if (r.status === 0) return;
          error += ": " + (r.error?.message ?? r.stderr);
        }
        child.kill("SIGKILL");
      }, timeout);
      child.on("error", e => { error = e.message; });
      const status = await new Promise<number | NodeJS.Signals | null>(resolve => {
        child.once("close", (code, signal) => resolve(signal ?? code));
      });
      clearTimeout(timer);
      failed ||= !!error || status !== 0;
      const result = error || (typeof status === "string" ? status : "exit " + status);
      const line = `${name} (${Math.round(performance.now() - start)} ms, ${result})`;
      summary.push(line);
      log(`::group::${line}\n${readFileSync(path, "utf8")}\n::endgroup::`);
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  log(summary.join("\n"));
  return failed ? 1 : 0;
}

if (import.meta.main) process.exitCode = await runChecks(process.argv[2]!, process.env.RUNNER_TEMP!, checks);
