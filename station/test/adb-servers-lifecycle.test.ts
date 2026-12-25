// Lifecycle cancellation, close guard, and door-teardown tests for GrantServers (src/adb/servers.ts).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { GrantServers, type Server } from "../src/adb/servers.ts";

/// Fake adb that listens on its Unix socket (`ADB_SERVER_SOCKET`) or TCP port and marks when spawned.
function writeFakeAdb(dir: string, name: string, opts: { marker?: string; ignoreSigterm?: boolean; reply?: string } = {}): string {
  const file = join(dir, name);
  const lines = [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    'const net = require("node:net");',
    opts.ignoreSigterm ? 'process.on("SIGTERM", () => {});' : "",
    opts.marker ? `fs.appendFileSync(${JSON.stringify(opts.marker)}, String(process.pid) + "\\n");` : "",
    `const reply = ${JSON.stringify(opts.reply ?? "")};`,
    'const sock = process.env.ADB_SERVER_SOCKET;',
    'const srv = net.createServer((c) => { if (reply) { c.once("data", () => c.end(reply)); c.on("error", () => {}); } else c.destroy(); });',
    'if (sock && sock.startsWith("localfilesystem:")) srv.listen(sock.slice("localfilesystem:".length));',
    'else srv.listen(Number(process.argv[3]), "127.0.0.1");',
  ];
  writeFileSync(file, `${lines.filter(Boolean).join("\n")}\n`, { mode: 0o755 });
  return file;
}

/// Fake adb that reports its PID and socket path to a TCP signal server, then stays alive without listening on its socket.
function writeSilentAdb(dir: string, signalPort: number): string {
  const file = join(dir, "silent-adb");
  const script = [
    `#!${process.execPath}`,
    'const net = require("node:net");',
    'const sock = process.env.ADB_SERVER_SOCKET || "";',
    'const hold = net.createServer();',
    'hold.listen({ host: "127.0.0.1", port: 0 }, () => {',
    `  const c = net.connect(${signalPort}, "127.0.0.1", () => c.end(JSON.stringify({ pid: process.pid, sock })));`,
    '  c.on("error", () => {});',
    '});',
  ].join("\n");
  writeFileSync(file, `${script}\n`, { mode: 0o755 });
  return file;
}

function readReply(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = net.connect({ host: "127.0.0.1", port }, () => c.write("PING"));
    const chunks: Buffer[] = [];
    c.on("data", (b) => chunks.push(b));
    c.once("error", reject);
    c.once("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

test("GrantServers.stop() cancels an in-flight async adb lookup before spawning any child process", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "adb-srv-life-"));
  const marker = join(dir, "spawned.log");
  const adb = writeFakeAdb(dir, "adb", { marker });
  const started: Server[] = [];

  let calls = 0;
  let resolveAdb!: (bin: string | null) => void;
  let markCalled!: () => void;
  const called = new Promise<void>((r) => { markCalled = r; });

  const servers = new GrantServers(() => {
    calls++;
    if (calls === 1) return null; // constructor warmup probe
    markCalled();
    return new Promise<string | null>((r) => { resolveAdb = r; });
  }, null, async () => null);

  try {
    const ensuring = servers.ensure("g1");
    await called;
    const stopping = servers.stop("g1");
    resolveAdb(adb);
    const result = await ensuring;
    if (result) started.push(result);
    await stopping;

    assert.equal(result, null, "stopped ensure() must resolve to null");
    assert.deepEqual(servers.ids(), []);
    assert.equal(existsSync(marker), false, "cancelled start must never spawn adb");
  } finally {
    for (const s of started) s.child.kill("SIGKILL");
    await servers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GrantServers.stop() aborts readiness probing immediately, kills the child, and removes its socket dir", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "adb-srv-life-"));
  const spawnedPids: number[] = [];
  let resolveReport!: (info: { pid: number; sock: string }) => void;
  const reported = new Promise<{ pid: number; sock: string }>((r) => { resolveReport = r; });

  const signalServer = net.createServer((c) => {
    const chunks: Buffer[] = [];
    c.on("data", (b) => chunks.push(b));
    c.once("end", () => {
      const info = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { pid: number; sock: string };
      spawnedPids.push(info.pid);
      resolveReport(info);
    });
  });
  await new Promise<void>((r) => signalServer.listen({ host: "127.0.0.1", port: 0 }, r));
  const signalPort = (signalServer.address() as net.AddressInfo).port;
  const silentAdb = writeSilentAdb(dir, signalPort);
  const servers = new GrantServers(() => silentAdb, null, async () => null);

  try {
    const ensuring = servers.ensure("g1");
    const info = await reported;
    const sockDir = dirname(info.sock.slice("localfilesystem:".length));
    assert.equal(existsSync(sockDir), true);

    await servers.stop("g1");
    assert.equal(await ensuring, null, "cancelled startup must resolve to null immediately");
    assert.deepEqual(servers.ids(), []);
    assert.equal(existsSync(sockDir), false, "cancelled startup must remove its private socket directory");
  } finally {
    await servers.close();
    signalServer.close();
    for (const pid of spawnedPids) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GrantServers.stop() closes the grant door immediately even if the adb child ignores SIGTERM", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "adb-srv-life-"));
  const adb = writeFakeAdb(dir, "trap-adb", { ignoreSigterm: true, reply: "OKAY" });
  const servers = new GrantServers(() => adb, null, async () => null);
  let server: Server | null = null;

  try {
    server = await servers.ensure("g1");
    assert.ok(server !== null);
    assert.equal(await readReply(server.port), "OKAY");

    await servers.stop("g1");
    // Child ignores SIGTERM and is still alive, yet the door port must already be closed.
    await assert.rejects(() => readReply(server!.port), /ECONNREFUSED|ECONNRESET|ERR_SOCKET/);
  } finally {
    if (server) server.child.kill("SIGKILL");
    await servers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GrantServers.ensure() after close() returns null without spawning any child process", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "adb-srv-life-"));
  const marker = join(dir, "after-close.log");
  const adb = writeFakeAdb(dir, "adb", { marker });
  const servers = new GrantServers(() => adb, null, async () => null);
  let late: Server | null = null;

  try {
    await servers.close();
    late = await servers.ensure("g-after");
    assert.equal(late, null, "ensure() after close() must return null");
    assert.deepEqual(servers.ids(), []);
    assert.equal(existsSync(marker), false, "ensure() after close() must not spawn adb");
  } finally {
    if (late) late.child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GrantServers.ensure() after stop() on the same grant id cancels only the old start and runs the new one", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "adb-srv-life-"));
  const adb = writeFakeAdb(dir, "adb", { reply: "OKAY" });
  const started: Server[] = [];

  let call = 0;
  let resolveFirst!: (bin: string | null) => void;
  let markFirstCalled!: () => void;
  const firstCalled = new Promise<void>((r) => { markFirstCalled = r; });

  const servers = new GrantServers(() => {
    call++;
    if (call === 1) return null; // constructor warmup probe
    if (call === 2) {
      markFirstCalled();
      return new Promise<string | null>((r) => { resolveFirst = r; });
    }
    return adb;
  }, null, async () => null);

  try {
    const first = servers.ensure("g1");
    await firstCalled;
    const stopping = servers.stop("g1");
    const second = servers.ensure("g1");
    resolveFirst(adb);

    const [s1, s2] = await Promise.all([first, second]);
    if (s1) started.push(s1);
    if (s2) started.push(s2);
    await stopping;

    assert.equal(s1, null, "first stopped ensure() must resolve to null");
    assert.ok(s2 !== null, "replacement ensure() must succeed");
    assert.deepEqual(servers.ids(), ["g1"]);
    assert.equal(await readReply(s2.port), "OKAY");
  } finally {
    await servers.close();
    for (const s of started) s.child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
