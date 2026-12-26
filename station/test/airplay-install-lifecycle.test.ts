import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { airplayVenvPython, detectAirPlayEnv, installAirPlayEnv } from "../src/devices/airplay/install.ts";
import { AirPlayError } from "../src/devices/airplay/types.ts";
import { wall } from "../src/ops/fibers.ts";

const POSIX_ONLY = { skip: process.platform === "win32" };

function writeShCommand(binDir: string, name: string, body: string): string {
  const cmdPath = join(binDir, name);
  writeFileSync(cmdPath, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(cmdPath, 0o755);
  return cmdPath;
}

function writeNodeCommand(binDir: string, name: string, jsSource: string): string {
  const scriptPath = join(binDir, `${name}.cjs`);
  writeFileSync(scriptPath, jsSource, "utf8");
  return writeShCommand(binDir, name, `exec "${process.execPath}" "${scriptPath}" "$@"`);
}

function shSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function shWriteVenvPy(venvPy: string, version: string): string {
  const qDir = shSingleQuote(dirname(venvPy));
  const qPy = shSingleQuote(venvPy);
  const qVer = shSingleQuote(version);
  return [
    `/bin/mkdir -p ${qDir}`,
    `/bin/cat > ${qPy} <<'__STUB_EOF__'`,
    "#!/bin/sh",
    `if [ "$1" = "-m" ] && [ "$2" = "pip" ]; then exit 0; fi`,
    `if [ "$1" = "-c" ]; then printf '%s\\n' ${qVer}; exit 0; fi`,
    "exit 1",
    "__STUB_EOF__",
    `/bin/chmod 755 ${qPy}`,
  ].join("\n");
}

async function withPath<T>(newPath: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.PATH;
  process.env.PATH = newPath;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.PATH;
    else process.env.PATH = prev;
  }
}

async function startGateServer(onExtraConnection?: (socket: net.Socket) => void): Promise<{
  port: number;
  nextConnection: () => Promise<{ socket: net.Socket; firstData: Promise<string>; closed: Promise<void> }>;
  close: () => Promise<void>;
}> {
  const sockets = new Set<net.Socket>();
  const waiters: Array<(entry: { socket: net.Socket; firstData: Promise<string>; closed: Promise<void> }) => void> = [];
  const backlog: Array<{ socket: net.Socket; firstData: Promise<string>; closed: Promise<void> }> = [];
  const server = net.createServer((socket) => {
    sockets.add(socket);
    const firstData = new Promise<string>((resolve) => {
      socket.once("data", (buf) => resolve(buf.toString("utf8")));
    });
    const closed = new Promise<void>((resolve) => {
      socket.once("close", () => {
        sockets.delete(socket);
        resolve();
      });
    });
    const entry = { socket, firstData, closed };
    const waiter = waiters.shift();
    if (waiter) waiter(entry);
    else if (onExtraConnection) onExtraConnection(socket);
    else backlog.push(entry);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  server.unref();
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    port: addr.port,
    nextConnection: () => {
      const existing = backlog.shift();
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => waiters.push(resolve));
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("detectAirPlayEnv() returns the interpreter that actually has pyatv, not an earlier candidate without it", POSIX_ONLY, async () => {
  const root = mkdtempSync(join(tmpdir(), "airplay-install-detect-"));
  const binDir = join(root, "bin");
  const dataDir = join(root, "data");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  try {
    const py3Path = writeShCommand(
      binDir,
      "python3",
      `case "$2" in
  *sys.executable*) printf '%s\\n' ${shSingleQuote(join(binDir, "python3"))}; exit 0 ;;
  *) printf "ModuleNotFoundError: No module named 'pyatv'\\n" >&2; exit 1 ;;
esac`,
    );
    const pyPath = writeShCommand(
      binDir,
      "python",
      `case "$2" in
  *sys.executable*) printf '%s\\n' ${shSingleQuote(join(binDir, "python"))}; exit 0 ;;
  *pyatv*) printf '0.16.1\\n'; exit 0 ;;
  *) exit 1 ;;
esac`,
    );

    const status = await withPath(binDir, () => detectAirPlayEnv(dataDir));
    assert.notEqual(status.python, py3Path);
    assert.deepEqual(status, { ready: true, python: pyPath, pyatvVersion: "0.16.1" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detectAirPlayEnv() preserves multi-byte UTF-8 paths split across stdout chunks", POSIX_ONLY, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "airplay-install-utf8-"));
  const binDir = join(root, "bin");
  const unicodeDir = join(root, "目录-测试");
  const dataDir = join(root, "data");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(unicodeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const gate = await startGateServer();
  t.after(() => gate.close());
  try {
    const realPyPath = writeShCommand(
      unicodeDir,
      "py-real",
      `case "$2" in
  *pyatv*) printf '0.16.3\\n'; exit 0 ;;
  *) exit 1 ;;
esac`,
    );
    // Split a 3-byte UTF-8 CJK character across two pipe writes synchronized over TCP.
    writeNodeCommand(
      binDir,
      "python3",
      `
const net = require("node:net");
const code = process.argv[3] || "";
if (code.includes("sys.executable")) {
  const raw = Buffer.from(${JSON.stringify(realPyPath)} + "\\n", "utf8");
  const splitAt = raw.indexOf(0xe7) + 1;
  process.stdout.write(raw.subarray(0, splitAt), () => {
    const sock = net.connect(${gate.port}, "127.0.0.1", () => sock.write("part1"));
    sock.once("error", () => process.exit(1));
    sock.once("close", () => process.exit(1));
    sock.once("data", () => {
      process.stdout.write(raw.subarray(splitAt), () => {
        sock.end();
        process.exit(0);
      });
    });
  });
} else {
  process.exit(1);
}
`,
    );

    const detectPromise = withPath(binDir, () => detectAirPlayEnv(dataDir));
    const conn = await gate.nextConnection();
    assert.equal(await conn.firstData, "part1");
    conn.socket.write("go");
    const status = await detectPromise;
    assert.equal(status.python?.includes("\uFFFD"), false);
    assert.deepEqual(status, { ready: true, python: realPyPath, pyatvVersion: "0.16.3" });
  } finally {
    await gate.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("installAirPlayEnv() kills a SIGTERM-ignoring process group on timeout and releases the single-flight lock", POSIX_ONLY, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "airplay-install-timeout-"));
  const binDir = join(root, "bin");
  const dataDir = join(root, "data");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const gate = await startGateServer();
  const modeFile = join(root, "mode.txt");
  writeFileSync(modeFile, "hang", "utf8");

  const timer = { trigger: null as (() => void) | null };
  t.mock.method(wall, "after", (_ms: number, fn: () => void) => {
    timer.trigger = fn;
    return () => {
      if (timer.trigger === fn) timer.trigger = null;
    };
  });

  const spawnedPids: number[] = [];
  t.after(async () => {
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await gate.close();
  });

  try {
    const venvPy = airplayVenvPython(dataDir);
    const hangScript = join(root, "hang-uv.cjs");
    writeFileSync(
      hangScript,
      `
const net = require("node:net");
const { spawn } = require("node:child_process");
process.on("SIGTERM", () => {});
const grandchild = spawn(process.execPath, [
  "-e",
  'const net=require("node:net"); process.on("SIGTERM",()=>{}); const c=net.connect(' + ${gate.port} + ',"127.0.0.1",()=>c.write("grandchild:"+process.pid)); c.on("error",()=>{});',
], { stdio: ["ignore", 1, 2] });
const c = net.connect(${gate.port}, "127.0.0.1", () => c.write("child:" + process.pid));
c.on("error", () => {});
grandchild.on("exit", () => {});
`,
      "utf8",
    );

    writeShCommand(
      binDir,
      "uv",
      `case "$1" in
  --version) printf 'uv 0.5.0\\n'; exit 0 ;;
  pip) exit 0 ;;
  venv)
    read -r mode < ${shSingleQuote(modeFile)}
    if [ "$mode" = "hang" ]; then
      exec "${process.execPath}" ${shSingleQuote(hangScript)}
    fi
    ${shWriteVenvPy(venvPy, "0.16.2")}
    exit 0
    ;;
  *) exit 1 ;;
esac`,
    );

    const first = withPath(binDir, () => installAirPlayEnv(dataDir, { timeoutMs: 5000 }));
    const c1 = await gate.nextConnection();
    const c2 = await gate.nextConnection();
    const tags = [await c1.firstData, await c2.firstData].sort();
    for (const tag of tags) {
      const pid = Number(tag.split(":")[1]);
      if (Number.isInteger(pid) && pid > 0) spawnedPids.push(pid);
    }
    assert.match(tags[0]!, /^child:\d+$/);
    assert.match(tags[1]!, /^grandchild:\d+$/);
    assert.ok(timer.trigger !== null);
    timer.trigger();

    await assert.rejects(first, (err: unknown) => err instanceof AirPlayError && err.code === "install_timeout");
    // Killing the process group terminates both child and grandchild, closing both TCP connections immediately.
    await Promise.all([c1.closed, c2.closed]);

    // Single-flight entry was released, so a retry succeeds cleanly.
    writeFileSync(modeFile, "ok", "utf8");
    const retry = await withPath(binDir, () => installAirPlayEnv(dataDir, { timeoutMs: 5000 }));
    assert.deepEqual(retry, { ok: true, pyatvVersion: "0.16.2", python: venvPy });
  } finally {
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await gate.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("installAirPlayEnv() deduplicates concurrent calls with unnormalized dataDir paths", POSIX_ONLY, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "airplay-install-dedup-"));
  const binDir = join(root, "bin");
  const dataDir = join(root, "data");
  const countFile = join(root, "venv-count.txt");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(countFile, "0", "utf8");

  let released = false;
  const heldExtra: net.Socket[] = [];
  const gate = await startGateServer((sock) => {
    if (released) sock.write("continue");
    else heldExtra.push(sock);
  });
  t.after(() => gate.close());

  try {
    const venvPy = airplayVenvPython(dataDir);
    const gateScript = join(root, "gate-venv.cjs");
    writeFileSync(
      gateScript,
      `
const fs = require("node:fs");
const net = require("node:net");
const countFile = ${JSON.stringify(countFile)};
const n = Number(fs.readFileSync(countFile, "utf8").trim()) + 1;
fs.writeFileSync(countFile, String(n), "utf8");
const sock = net.connect(${gate.port}, "127.0.0.1", () => sock.write("venv:" + n));
sock.once("error", () => process.exit(1));
sock.once("close", () => process.exit(0));
sock.once("data", () => {
  sock.end();
  process.exit(0);
});
`,
      "utf8",
    );

    writeShCommand(
      binDir,
      "uv",
      `case "$1" in
  --version) printf 'uv 0.5.0\\n'; exit 0 ;;
  pip) exit 0 ;;
  venv)
    "${process.execPath}" ${shSingleQuote(gateScript)} || exit 1
    ${shWriteVenvPy(venvPy, "0.16.4")}
    exit 0
    ;;
  *) exit 1 ;;
esac`,
    );

    const resultsPromise = withPath(binDir, () =>
      Promise.all([
        installAirPlayEnv(dataDir, { timeoutMs: 3000 }),
        installAirPlayEnv(`${dataDir}/`, { timeoutMs: 3000 }),
        installAirPlayEnv(`${dataDir}/./`, { timeoutMs: 3000 }),
      ]),
    );
    const conn = await gate.nextConnection();
    assert.equal(await conn.firstData, "venv:1");
    released = true;
    conn.socket.write("continue");
    for (const extra of heldExtra) extra.write("continue");

    const results = await resultsPromise;
    assert.equal(readFileSync(countFile, "utf8").trim(), "1");
    for (const r of results) {
      assert.deepEqual(r, { ok: true, pyatvVersion: "0.16.4", python: venvPy });
    }
  } finally {
    await gate.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("installAirPlayEnv() wraps missing python spawn errors as install_failed and falls back when uv --version times out", POSIX_ONLY, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "airplay-install-fallback-"));
  const emptyBin = join(root, "empty-bin");
  const fallbackBin = join(root, "fallback-bin");
  const dataA = join(root, "data-a");
  const dataB = join(root, "data-b");
  mkdirSync(emptyBin, { recursive: true });
  mkdirSync(fallbackBin, { recursive: true });
  mkdirSync(dataA, { recursive: true });
  mkdirSync(dataB, { recursive: true });
  const gate = await startGateServer();

  const timer = { trigger: null as (() => void) | null };
  t.mock.method(wall, "after", (_ms: number, fn: () => void) => {
    timer.trigger = fn;
    return () => {
      if (timer.trigger === fn) timer.trigger = null;
    };
  });

  const spawnedPids: number[] = [];
  t.after(async () => {
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await gate.close();
  });

  try {
    // Subcase A: neither uv nor python3 exists -> AirPlayError("install_failed"), not raw ENOENT.
    await assert.rejects(
      withPath(emptyBin, () => installAirPlayEnv(dataA, { timeoutMs: 3000 })),
      (err: unknown) => err instanceof AirPlayError && err.code === "install_failed",
    );

    // Subcase B: uv --version hangs and times out -> falls back to python3 -m venv and succeeds.
    const venvPyB = airplayVenvPython(dataB);
    writeNodeCommand(
      fallbackBin,
      "uv",
      `
const net = require("node:net");
process.on("SIGTERM", () => {});
const sock = net.connect(${gate.port}, "127.0.0.1", () => sock.write("uv-probe:" + process.pid));
sock.on("error", () => {});
`,
    );
    writeShCommand(
      fallbackBin,
      "python3",
      `if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then
  ${shWriteVenvPy(venvPyB, "0.16.5")}
  exit 0
fi
exit 1`,
    );

    const fallbackPromise = withPath(fallbackBin, () => installAirPlayEnv(dataB, { timeoutMs: 3000 }));
    const uvConn = await gate.nextConnection();
    const uvTag = await uvConn.firstData;
    assert.match(uvTag, /^uv-probe:\d+$/);
    const uvPid = Number(uvTag.split(":")[1]);
    if (Number.isInteger(uvPid) && uvPid > 0) spawnedPids.push(uvPid);
    assert.ok(timer.trigger !== null);
    timer.trigger();

    const res = await fallbackPromise;
    await uvConn.closed;
    assert.deepEqual(res, { ok: true, pyatvVersion: "0.16.5", python: venvPyB });
  } finally {
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await gate.close();
    rmSync(root, { recursive: true, force: true });
  }
});
