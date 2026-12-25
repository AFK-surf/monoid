// The station host started as Windows' launcher starts it (run_windows.rs `spawn`): its channel a named pipe the launcher
// serves (`--launcher-pipe`), the launcher's own ports told as its (`--launcher-ports`). For windows_lifecycle.mjs and
// windows_turns.mjs.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";

// (one count for all launchers of a process: a pipe's name is taken for as long as it is served)
let n = 0;

/** What starts stations of `binary`, and ends those left with `close`. */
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
