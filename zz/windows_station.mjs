// The station host started as Windows' launcher starts it (run_windows.rs `spawn`): its channel a named pipe the launcher
// serves (`--launcher-pipe`), the launcher's own ports told as its (`--launcher-ports`). And what the tests that start
// it so (windows_*.mjs) share.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** `<dir>/<name>.exe`, made of `source` by .NET Framework's own C# compiler, on every Windows. */
export function program(dir, name, source) {
  const [from, exe] = [join(dir, `${name}.cs`), join(dir, `${name}.exe`)];
  writeFileSync(from, source);
  execFileSync(join(process.env.WINDIR, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"), ["/nologo", `/out:${exe}`, from], { stdio: "inherit" });
  return exe;
}

/** `run` in a minute at most: a station that hangs fails its case alone. It is given the signal of that minute's end. */
export function within(run, ms = 60000) {
  const late = AbortSignal.timeout(ms);
  return Promise.race([run(late), new Promise((_, no) => late.addEventListener("abort", () => no(new Error(`not in ${ms / 1000} s`))))]);
}

/** Every process there is, by its pid: the one that started it and its program's path, as `stillfail-runner --ps` lists them. */
export const processes = (runner) => new Map(JSON.parse(execFileSync(runner, ["--ps"], { encoding: "utf8", maxBuffer: 1 << 24, timeout: 20000 })).map((p) => [p.pid, p]));

/** Back once no process of `pids` is there, or its case is over, as `late` says (each look starts a process of its own). */
export async function gone(runner, pids, late) {
  while (pids.some((pid) => processes(runner).has(pid))) await again(late);
}
/** Ends those of `pids` that still run, and is back once all are over. (PowerShell takes 20 s to start on ARM64.) */
export async function end(runner, pids, late) {
  // (one that ends by itself meanwhile refuses it)
  for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch {}
  await gone(runner, pids, late);
}
/** Lets the rest go on before another look, unless its case is over. */
export async function again(late) {
  await new Promise((go) => setImmediate(go));
  late.throwIfAborted();
}

/** What Task Scheduler registers: `command`, run by hand only, as the person `user` (a SID) signed in, unelevated. */
export function taskXml({ user, command, args, cwd }) {
  const text = (value) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Principals><Principal id="Author"><UserId>${text(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries></Settings>
  <Actions Context="Author"><Exec><Command>${text(command)}</Command><Arguments>${text(args)}</Arguments><WorkingDirectory>${text(cwd)}</WorkingDirectory></Exec></Actions>
</Task>
`;
}

const TASK = "--in-task";
/**
 * This program's arguments, once it runs in a scheduled task of the person signed in, as the installer's task runs the
 * station (install-windows.ts); and what it calls as it has passed. Started otherwise, it starts itself in such a task,
 * says what that said, and ends as it did.
 */
export async function inTask() {
  const [script, ...args] = process.argv.slice(1);
  const at = args.indexOf(TASK);
  if (at >= 0) {
    const starter = connect(args[at + 1]);
    await once(starter, "connect");
    starter.write(`${process.pid} `);
    return { args: args.slice(0, at), passed: () => new Promise((told) => starter.end("passed", told)) };
  }
  const name = `stillfail-test-${process.pid}`;
  const dir = mkdtempSync(join(tmpdir(), "in-task-"));
  const [log, xml, pipe] = [join(dir, "log"), join(dir, "task.xml"), `\\\\.\\pipe\\${name}`];
  const served = async (at) => {
    const server = createServer().listen(at);
    await once(server, "listening");
    return server;
  };
  const connected = once(await served(pipe), "connection");
  // (cmd opens it once it has closed the log, which can be read whole and removed from then on)
  const ended = once(await served(`${pipe}-ended`), "connection");
  const line = [process.execPath, script, ...args, TASK, pipe].map((a) => `"${a}"`).join(" ");
  const command = `/d /s /c "${line} > "${log}" 2>&1 & echo ended>${pipe}-ended"`;
  // (Windows' own, by their path: Git's bash has a whoami too, which knows no SID)
  const sys32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  // (not PowerShell: on ARM64 its ScheduledTasks module takes half a minute to load, each time)
  const schtasks = (...args) => execFileSync(join(sys32, "schtasks.exe"), args, { stdio: "inherit" });
  let [result, created, started] = ["", false, false];
  try {
    const [user] = execFileSync(join(sys32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }).match(/S-1-[\d-]+/);
    writeFileSync(xml, "\ufeff" + taskXml({ user, command: "cmd.exe", args: command, cwd: process.cwd() }), "utf16le");
    schtasks("/Create", "/TN", name, "/XML", xml, "/F");
    created = true;
    schtasks("/Run", "/TN", name);
    started = true;
    const early = ended.then(() => { throw new Error("the test ended before it connected"); });
    const [socket] = await within(() => Promise.race([connected, early]));
    // (less than the checks that run it are given, so what it said is told and the task taken away)
    await within(async () => { for await (const chunk of socket) result += chunk; }, 150000);
  } finally {
    const [pid, end] = result.split(" ");
    if (pid && end !== "passed") try { execFileSync(join(sys32, "taskkill.exe"), ["/PID", pid, "/T", "/F"], { stdio: "inherit" }); } catch {}
    // (each whatever the others did, and none in place of an error above: one that fails fails the test)
    for (const undo of [
      () => started && within(() => ended, result.endsWith(" passed") ? 60000 : 5000),
      () => existsSync(log) && console.log(readFileSync(log, "utf8")),
      () => created && schtasks("/Delete", "/TN", name, "/F"),
      () => rmSync(dir, { recursive: true, force: true }),
    ]) {
      try { await undo(); } catch (e) {
        result = "";
        console.log(`windows_station: ${e.message}`);
      }
    }
  }
  process.exit(result.endsWith(" passed") ? 0 : 1);
}

// (one count for all launchers of a process: a pipe's name is taken for as long as it is served)
let n = 0;

/** What starts stations of `binary`, each in no job of its own as the launcher's are, and ends those left with `close`. */
export function launcher(binary) {
  const active = new Set();
  const servers = [];
  return {
    /** A launcher's end of the channel: the pipe it serves, the one connection the station opens, its lines. */
    async start(data, ports, env = {}) {
      const name = `\\\\.\\pipe\\stillfail-host-test-${process.pid}-${++n}`;
      const server = createServer();
      servers.push(server);
      server.listen(name);
      await once(server, "listening");
      const connected = once(server, "connection");
      const child = spawn(binary, ["run", "--app", data, "--data", data, "--launcher-pipe", name, "--launcher-ports", ports.join(","), "--launcher-carries"], {
        env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_SCREEN_SVC: join(data, "missing-screen-service.exe"), ...env },
        stdio: ["ignore", "ignore", "inherit"],
        // (Node puts any other in a job of its own)
        detached: true,
      });
      const ended = once(child, "exit");
      active.add({ child, ended });
      const [socket] = await Promise.race([connected, ended.then(([code]) => { throw new Error(`a station ended (${code}) before opening its pipe`); })]);
      // (one that is killed cuts it)
      socket.on("error", () => {});
      const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
      return {
        child,
        ended,
        send(message) { socket.write(JSON.stringify(message) + "\n"); },
        async next(key) {
          for (;;) {
            const { value, done } = await lines.next();
            if (done) break;
            const message = JSON.parse(value);
            if (Object.hasOwn(message, key)) return message;
          }
          throw new Error(`a station's channel ended before ${key}`);
        },
      };
    },
    async close() {
      for (const { child, ended } of active) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await ended;
      }
      for (const s of servers) s.close();
    },
  };
}
