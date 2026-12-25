// Shared helpers and fixtures for cloud/test/install*.test.ts.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { installScript } from "../src/install.ts";

// Clear host station-targeting variables at module load so direct `tsx --test` runs bypassing test/run.ts
// cannot aim installer tests at the station running them.
for (const key of [
  "STILLFAIL_DATA",
  "STILLFAIL_ENROLL_TOKEN",
  "STILLFAIL_ENROLL_TOKEN_FILE",
  "STILLFAIL_ORIGIN",
  "STILLFAIL_CHANNEL",
  "STILLFAIL_RELEASE_SHA256",
  "STILLFAIL_NODE_SHA256",
  "STILLFAIL_RELEASE_BUILD",
  "STILLFAIL_ARCHIVE",
  "STILLFAIL_INSTALLER_HANDED",
  "STILLFAIL_INSTALL_LANG",
  "STILLFAIL_CONTAINER",
  "STILLFAIL_NO_RESCUE",
  "STILLFAIL_NO_DRAIN",
]) {
  delete process.env[key];
}

export const sha256Of = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/// A running station as ps tells it, answering a handover (SIGUSR2) as `took` says: its new release taken over (the
/// launcher the same process, run/station.json saying it started anew) or failed (run/handoff-failed).
export function running(m: ReturnType<typeof machine>, data: string, took: boolean): number {
  const fake = join(m.root, "stillfail-station");
  const listening = join(m.root, "listening");
  rmSync(listening, { force: true });
  const run = join(data, "run");
  writeFileSync(
    fake,
    `#!/bin/sh
n=0
say() { printf '{"pid": %s, "startedAt": %s, "handoff": 1, "drain": 1, "renew": 1}' $$ "$1" > "${run}/station.json"; }
took() { n=$((n + 1)); say $((1700000000000 + n)); }
failed() { echo "the new release did not start" > "${run}/handoff-failed"; }
mkdir -p "${run}"
say 1700000000000
trap ${took ? "took" : "failed"} USR2
touch "${listening}"
while :; do sleep 0.2; done
`,
    { mode: 0o755 },
  );
  // Not this process's child (the installer runs while this waits, so none is reaped here).
  const pid = Number(execFileSync("sh", ["-c", `"${fake}" --data "${data}" </dev/null >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }));
  while (!existsSync(listening)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  return pid;
}

/**
 * Runs the installer on a machine made up in a temporary directory: its HOME, a release of a stand-in command (it says
 * what it was asked), and launchctl, curl and uname that say what they were asked (a Mac, whatever runs the test).
 * `os` "linux" or "wsl" makes it a Linux (x64) instead, with a systemd for the user (`systemd`) or none; "wsl" is
 * Windows' Linux (its kernel says microsoft) with Windows' cmd.exe and wslpath, its drive C: in <root>/c.
 */
export function machine(os: "mac" | "linux" | "wsl" = "mac", systemd = true, base = tmpdir()) {
  const root = mkdtempSync(join(base, "install-test-"));
  const home = join(root, "home");
  const stub = join(root, "stub");
  const release = join(root, "release", "stillfail");
  mkdirSync(home, { recursive: true });
  mkdirSync(stub);
  mkdirSync(join(release, "bin"), { recursive: true });
  writeFileSync(join(release, "bin", "stillfail"), '#!/bin/sh\necho "${STILLFAIL_DATA:+data=$STILLFAIL_DATA }stillfail $*" >> "$HOME/said"\necho "$0" >> "$HOME/ran"\n[ ! -f "$HOME/refuse" ] || exit "$(cat "$HOME/refuse")"\n', { mode: 0o755 });
  symlinkSync("stillfail", join(release, "bin", "ember"));
  writeFileSync(join(release, "VERSION"), "new\n");
  execFileSync("tar", ["-czf", join(root, "release.tar.gz"), "-C", join(root, "release"), "stillfail"]);
  const tool = (name: string, body: string) => writeFileSync(join(stub, name), `#!/bin/sh\necho "${name} $*" >> "$HOME/said"\n${body}`, { mode: 0o755 });
  tool("launchctl", '[ "$1" = print ] && exit 1\nexit 0\n');
  tool("curl", `while [ $# -gt 0 ]; do [ "$1" = -o ] && cp "${join(root, "release.tar.gz")}" "$2"; shift; done\n`);
  if (os === "mac") tool("uname", '[ "$1" = -m ] && echo arm64 || echo Darwin\n');
  else tool("uname", '[ "$1" = -m ] && echo x86_64 || echo Linux\n');
  const osrelease = join(root, "osrelease");
  const sysEtc = join(root, "etc-systemd-system");
  const sysRun = join(root, "run-systemd-system");
  const sysLib = join(root, "usr-lib-systemd-system");
  if (os !== "mac" && systemd) mkdirSync(sysRun, { recursive: true });
  writeFileSync(osrelease, os === "wsl" ? "6.6.87.2-microsoft-standard-WSL2\n" : "6.8.0-45-generic\n");
  tool("systemctl", systemd ? "exit 0\n" : "exit 1\n");
  tool("loginctl", "exit 0\n");
  if (os === "wsl") {
    mkdirSync(join(root, "c/Users/kim/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup"), { recursive: true });
    tool("cmd.exe", 'case "$*" in *APPDATA*) printf \'%s\\r\\n\' \'C:\\Users\\kim\\AppData\\Roaming\' ;; esac\n');
    tool("wslpath", `case $1 in
  -u) printf '%s\\n' "$2" | sed -e 's#^C:#${root}/c#' -e 's#\\\\#/#g' ;;
  -w) printf '%s\\n' "$2" | sed -e 's#^${root}/c#C:#' -e 's#/#\\\\#g' ;;
esac
`);
    tool("pgrep", "exit 1\n");
  }
  const own = { HOME: home, PATH: `${stub}:/usr/bin:/bin:/usr/sbin:/sbin`, STILLFAIL_START_WAIT: "0" };
  /** The installer run at a terminal (util-linux's script), `input` typed at it, with the same environment as `run`. */
  const typed = (input: string, installer: string) => {
    const file = join(root, "typed.sh");
    writeFileSync(file, installer);
    const done = spawnSync("/usr/bin/script", ["-qec", `sh ${file} < /dev/null`, "/dev/null"], { input, env: { ...own } as unknown as NodeJS.ProcessEnv, encoding: "utf8" });
    return { status: done.status, out: done.stdout + done.stderr, said: existsSync(join(home, "said")) ? readFileSync(join(home, "said"), "utf8") : "" };
  };
  const run = (args: string[] = [], env: Record<string, string> = {}, installer = installScript("https://app.still.fail")) => {
    const script = installer
      .replaceAll("/proc/sys/kernel/osrelease", osrelease)
      .replaceAll("/etc/systemd/system", sysEtc)
      .replaceAll("/run/systemd/system", sysRun)
      .replaceAll("/usr/lib/systemd/system", sysLib);
    const done = spawnSync("sh", ["-c", script, "sh", ...args], {
      // Only these: not the caller's (an agent's STILLFAIL_DATA would aim it at the real station).
      // Pure mock-stub tests disable the post-start `startedAt` wait (`STILLFAIL_START_WAIT=0`);
      // health-gate tests override `STILLFAIL_START_WAIT` to a positive value to exercise the production gate.
      env: { ...own, ...env } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    return { status: done.status, out: done.stdout + done.stderr, said: existsSync(join(home, "said")) ? readFileSync(join(home, "said"), "utf8") : "" };
  };
  return { root, home, sysEtc, sysRun, sysLib, run, typed, done: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * The station `machine()` installed taken away by the repository's own command (bin/stillfail, put in place of the
 * release's stand-in): run as the person would (~/.local/bin/stillfail), with the machine's own stand-ins and Node on
 * its PATH. Asynchronous, so a test's Helper on its socket can answer meanwhile.
 */
export function uninstall(m: ReturnType<typeof machine>, args: string[], env: Record<string, string> = {}): Promise<{ status: number | null; out: string; said: string }> {
  const app = join(m.home, ".stillfail", "app", "bin", "stillfail");
  if (existsSync(app)) writeFileSync(app, readFileSync(join(import.meta.dirname, "..", "..", "bin", "stillfail")), { mode: 0o755 });
  const command = existsSync(join(m.home, ".local", "bin", "stillfail")) ? join(m.home, ".local", "bin", "stillfail") : app;
  return new Promise((resolve) => {
    let out = "";
    const child = spawn("sh", [command, ...args], {
      env: { HOME: m.home, PATH: `${join(m.root, "stub")}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, ...env } as unknown as NodeJS.ProcessEnv,
    });
    child.stdout.on("data", (d: Buffer) => (out += d));
    child.stderr.on("data", (d: Buffer) => (out += d));
    child.on("close", (status: number | null) => resolve({ status, out, said: existsSync(join(m.home, "said")) ? readFileSync(join(m.home, "said"), "utf8") : "" }));
  });
}

/** A launcher's stand-in running `data` (its command line names it, as the launcher's does), its pid as it says it. */
export function launcher(data: string) {
  const child = spawn("sh", ["-c", "while :; do sleep 1; done", "stillfail-station", "run", "--data", data], { stdio: "ignore", env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv });
  mkdirSync(join(data, "run"), { recursive: true });
  writeFileSync(join(data, "run", "station.json"), JSON.stringify({ pid: child.pid, version: "0.1.4321" }));
  return { child };
}

/**
 * A machine's station installed and its data made up (a database, a session's files, a socket of its run), its
 * launchctl and systemctl saying what they were asked, the service started writing Node's word (run/health.json, now)
 * where `starts`, as a station that runs from its data does.
 */
export async function moving(os: "mac" | "linux", starts = true) {
  const m = machine(os, true, "/tmp");
  assert.equal(m.run(["tok"]).status, 0);
  const data = join(m.home, ".stillfail");
  mkdirSync(join(data, "sessions", "chat", "c-1", "workspace"), { recursive: true });
  writeFileSync(join(data, "stillfail.db"), "the chats");
  writeFileSync(join(data, "sessions", "chat", "c-1", "workspace", "notes.md"), "kept");
  mkdirSync(join(data, "run"), { recursive: true });
  const sock = createServer();
  await new Promise<void>((r) => sock.listen(join(data, "run", "s.sock"), r));
  sock.close();
  const healthy = starts ? `printf '{"pid":1,"updatedAt":%s}\\n' "$(( $(date +%s) * 1000 + 1000 ))" > "$HOME/.stillfail/run/health.json"\n` : "";
  for (const [name, start] of [["launchctl", "bootstrap"], ["systemctl", "start"]]) {
    writeFileSync(join(m.root, "stub", name), `#!/bin/sh\necho "${name} $*" >> "$HOME/said"\n[ "$1" = print ] && exit 1\ncase "$*" in *${start}*) mkdir -p "$HOME/.stillfail/run"; ${healthy || ":"} ;; esac\nexit 0\n`, { mode: 0o755 });
  }
  return { m, data };
}

/**
 * still.fail's station and monoid's beside it on one machine, each installed by its cloud's installer and each with
 * data of its own (a database saying whose), the repository's bin/stillfail in both releases; launchctl and systemctl
 * saying what they were asked, the service a start names writing Node's word (run/health.json, now) in its own data.
 */
export async function both(os: "mac" | "linux") {
  const m = machine(os, true, "/tmp");
  assert.equal(m.run(["tok"]).status, 0);
  // (a second station beside still.fail's is made only where its data is named: monoid's installer goes on with the first)
  assert.equal(m.run(["tok"], { STILLFAIL_DATA: join(m.home, ".monoid") }, installScript("https://app.monoid.build")).status, 0);
  for (const product of ["stillfail", "monoid"]) {
    const data = join(m.home, `.${product}`);
    writeFileSync(join(data, "stillfail.db"), `${product}'s chats`);
    writeFileSync(join(data, "app", "bin", "stillfail"), readFileSync(join(import.meta.dirname, "..", "..", "bin", "stillfail")), { mode: 0o755 });
  }
  const healthy = `mkdir -p "$d/run"; printf '{"pid":1,"updatedAt":%s}\\n' "$(( $(date +%s) * 1000 + 1000 ))" > "$d/run/health.json"`;
  for (const [name, start] of [["launchctl", "bootstrap"], ["systemctl", "start"]]) {
    writeFileSync(join(m.root, "stub", name), `#!/bin/sh\necho "${name} $*" >> "$HOME/said"\n[ "$1" = print ] && exit 1\ncase "$*" in *${start}*monoid*) d=$HOME/.monoid; ${healthy} ;; *${start}*) d=$HOME/.stillfail; ${healthy} ;; esac\nexit 0\n`, { mode: 0o755 });
  }
  return m;
}

/** `command` (a path) run with `args` as the person would, the machine's stand-ins and Node on its PATH. */
export function cli(m: ReturnType<typeof machine>, command: string, args: string[], env: Record<string, string> = {}): Promise<{ status: number | null; out: string; said: string }> {
  return new Promise((resolve) => {
    let out = "";
    const child = spawn("sh", [command, ...args], {
      env: { HOME: m.home, PATH: `${join(m.root, "stub")}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, ...env } as unknown as NodeJS.ProcessEnv,
    });
    child.stdout.on("data", (d: Buffer) => (out += d));
    child.stderr.on("data", (d: Buffer) => (out += d));
    child.on("close", (status: number | null) => resolve({ status, out, said: existsSync(join(m.home, "said")) ? readFileSync(join(m.home, "said"), "utf8") : "" }));
  });
}

/** The service files of `os` under `m`'s home: launchd's plist or systemd's unit, by product. */
export function services(m: ReturnType<typeof machine>, os: "mac" | "linux") {
  const at = (product: "stillfail" | "monoid") =>
    os === "mac"
      ? join(m.home, "Library", "LaunchAgents", `${product === "stillfail" ? "fail.still" : "build.monoid"}.station.plist`)
      : join(m.home, ".config", "systemd", "user", `${product}-station.service`);
  return { stillfail: at("stillfail"), monoid: at("monoid") };
}

// These shells run outside Node. Wait for the state the next installer needs.
export function waitForFixture(ready: () => boolean, message: string) {
  const end = Date.now() + 3000;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!ready()) {
    assert.ok(Date.now() < end, message);
    Atomics.wait(pause, 0, 0, 10);
  }
}

export function pidFrom(file: string) {
  const pid = Number(readFileSync(file, "utf8").trim());
  assert.ok(Number.isSafeInteger(pid) && pid > 0, file);
  return pid;
}

export function exited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw err;
  }
}

// With STILLFAIL_START_WAIT=0 the first nohup can still open the script we are about to replace.
export function finishFirstStart(data: string) {
  const file = join(data, "stillfail.pid");
  const pid = pidFrom(file);
  waitForFixture(() => exited(pid), "first nohup did not exit");
  rmSync(file);
}

// A synchronous installer blocks Node from reaping its children. Let init reap the old
// station so the installer can observe its exit with kill -0.
export function startOldStation(data: string, exe: string, ...args: string[]) {
  const pid = Number(execFileSync("sh", ["-c", '"$@" </dev/null >/dev/null 2>&1 & echo $!', "sh", exe, ...args], {
    env: { ...process.env, STILLFAIL_DATA: data },
    encoding: "utf8",
  }).trim());
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  return pid;
}

export function stopFixture(target: string | number) {
  if (typeof target === "string" && !existsSync(target)) return;
  const pid = typeof target === "number" ? target : pidFrom(target);
  try {
    process.kill(pid, "SIGTERM");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
    throw err;
  }
  waitForFixture(() => exited(pid), `fixture ${pid} did not exit`);
}

// Only the shell holds the lock. Reap its sleep when the test stops the shell.
export const holdLock = `sleep 15 9>&- &
child=$!
trap 'kill "$child"; wait "$child"; exit 0' TERM`;
