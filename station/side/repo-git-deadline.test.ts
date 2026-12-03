// A git command past its deadline ended whole, on real processes and signals, so it runs beside the checks
// (`pnpm test:side`): `git gc` starts `repack` and `pack-objects`, which a kill of git alone leaves running.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, type Socket, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { runRepoGit } from "../src/ops/repo-branches.ts";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("git past its deadline is ended with what it started, and its end is heard", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "repo-git-deadline-"));
  const sockets = new Set<Socket>();
  const server = createServer();
  let gotPid!: (pid: number) => void;
  const pidReady = new Promise<number>((resolve) => { gotPid = resolve; });
  server.on("connection", (socket) => {
    sockets.add(socket);
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { text += chunk; });
    socket.on("end", () => {
      const n = Number(text.trim());
      if (Number.isSafeInteger(n) && n > 1) gotPid(n);
    });
    socket.on("close", () => sockets.delete(socket));
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    execFileSync("git", ["init", "-q", dir]);
    // The child holds Git's stdout. Removing its script also releases it if the test fails.
    // Report the PID over loopback TCP instead of fs.watch(dir), whose FSEvents delivery can drop or stall on macOS.
    writeFileSync(join(dir, "child.cjs"), `const fs = require("node:fs");
const net = require("node:net");
const hold = fs.watch(__filename, () => hold.close());
const sock = net.connect(${port}, "127.0.0.1", () => sock.end(String(process.pid)));
sock.on("error", () => {});
`);
    // Hold the git deadline until its grandchild holds stdout. The signal, the grace period, and both processes are real.
    let expire: (() => void) | undefined;
    t.mock.method(wall, "after", (ms: number, fire: () => void) => {
      assert.equal(ms, 300);
      expire = fire;
      return () => { expire = undefined; };
    }, { times: 1 });
    // Git can forward a signal to its alias shell. The shell waits for a separate child that inherits stdout.
    const alias = 'alias.slow=!f() { "$@" & wait "$!"; }; f';
    const ended = runRepoGit(dir, ["-c", alias, "slow", process.execPath, "child.cjs"], 300, true);
    let pid: number;
    try {
      pid = await wall.within(
        10_000,
        Promise.race([pidReady, ended.then(() => assert.fail("git ended before its child published a PID"))]),
        "git's grandchild did not report its PID",
      );
      assert.ok(Number.isSafeInteger(pid) && pid > 1 && alive(pid), "git's grandchild is running");
      assert.ok(expire, "git armed its deadline");
    } finally {
      expire?.();
    }
    const result = await wall.within(5_000, ended, "git did not close after its deadline");
    assert.equal(result.ok, false);
    // A reparented grandchild can take a moment to be reaped.
    const until = Date.now() + 5_000;
    while (alive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    assert.equal(alive(pid), false, "the grandchild ended with git");
  } finally {
    for (const s of sockets) s.destroy();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
