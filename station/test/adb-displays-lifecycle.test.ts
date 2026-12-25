// Lifecycle, cancellation, error-handling, and cleanup-await tests for PhoneDisplays (src/adb/displays.ts).
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PhoneDisplays } from "../src/adb/displays.ts";
import { wall } from "../src/ops/fibers.ts";
import { platform } from "../src/platform/index.ts";

const DISPLAYS = `    mBaseDisplayInfo=DisplayInfo{"scrcpy", displayId 2, displayGroupId 1, FLAG_PRESENTATION, real 1080 x 2400, type VIRTUAL, uniqueId "virtual:com.android.shell,2000,scrcpy,1", owner com.android.shell (uid 2000)}`;
const FLINGER = `Display 11529215049899194809 (Virtual display): displayName="scrcpy" uniqueId="virtual:com.android.shell,2000,scrcpy,1"`;

/// A deterministic loopback gate: a child connects to wait until the test calls `release()`.
async function makeGate() {
  const waiting: net.Socket[] = [];
  let onArrive: (() => void) | null = null;
  let arrivedCount = 0;
  const server = net.createServer((c) => {
    arrivedCount++;
    waiting.push(c);
    c.on("error", () => {});
    onArrive?.();
  });
  await new Promise<void>((r) => server.listen({ host: "127.0.0.1", port: 0 }, r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    arrived: () => arrivedCount > 0 ? Promise.resolve() : new Promise<void>((r) => { onArrive = r; }),
    release: () => {
      for (const c of waiting.splice(0)) c.end("GO");
    },
    close: () => {
      for (const c of waiting.splice(0)) c.destroy();
      server.close();
    },
  };
}

/// Writes a Node-based fake adb script supporting deterministic gate pauses on matching commands.
function writeFakeAdb(dir: string, opts: {
  phonePort: number;
  callsFile: string;
  gatePattern?: string;
  gatePort?: number;
}): string {
  const adb = join(dir, "adb");
  const script = [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    'const net = require("node:net");',
    'const args = process.argv.slice(2).join(" ");',
    `fs.appendFileSync(${JSON.stringify(opts.callsFile)}, args + "\\n");`,
    'const waitGate = (port) => new Promise((resolve) => {',
    '  const c = net.connect({ host: "127.0.0.1", port });',
    '  c.on("data", () => {});',
    '  c.once("close", resolve);',
    '  c.once("error", resolve);',
    '});',
    'async function main() {',
    opts.gatePattern && opts.gatePort
      ? `  if (args.includes(${JSON.stringify(opts.gatePattern)})) await waitGate(${opts.gatePort});`
      : "",
    `  if (args.includes("forward tcp:0")) { process.stdout.write("${opts.phonePort}\\n"); return; }`,
    '  if (args.includes("forward --remove")) { return; }',
    '  if (args.includes("ro.build.version.sdk")) { process.stdout.write("34\\n"); return; }',
    '  if (args.includes("wm size")) { process.stdout.write("Physical size: 1080x2400\\n"); return; }',
    '  if (args.includes("wm density")) { process.stdout.write("Physical density: 420\\n"); return; }',
    `  if (args.includes("stat -c")) { process.stdout.write(String(fs.statSync(${JSON.stringify(adb)}).size) + "\\n"); return; }`,
    '  if (args.includes("am stack list")) { process.stdout.write("RootTask id=7 bounds=[0,0][1080,2400] displayId=2 userId=0\\n"); return; }',
    '  if (args.includes("am stack remove")) { return; }',
    `  if (args.includes("dumpsys display")) { process.stdout.write(${JSON.stringify(DISPLAYS + "\n")}); return; }`,
    `  if (args.includes("dumpsys SurfaceFlinger")) { process.stdout.write(${JSON.stringify(FLINGER + "\n")}); return; }`,
    '  if (args.includes("app_process")) {',
    '    process.stdout.write("[server] INFO: New display: 1080x2400/420 (id=2)\\n");',
    '    const hold = net.createServer();',
    '    hold.listen({ host: "127.0.0.1", port: 0 });',
    '    process.on("SIGTERM", () => process.exit(0));',
    '    return;',
    '  }',
    '}',
    'main().catch((e) => { console.error(e); process.exit(1); });',
  ].filter(Boolean).join("\n");
  writeFileSync(adb, `${script}\n`);
  chmodSync(adb, 0o755);
  return adb;
}

async function makePhoneServer() {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((s) => {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
    s.on("error", () => {});
    s.write(Buffer.from([0]));
  });
  await new Promise<void>((r) => server.listen({ host: "127.0.0.1", port: 0 }, r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    close: () => {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}

test("PhoneDisplays.close(grant) awaits in-flight #gone() cleanup started by idle()", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "adb-disp-life-"));
  const calls = join(dir, "calls");
  const phone = await makePhoneServer();
  const gate = await makeGate();
  const adb = writeFakeAdb(dir, { phonePort: phone.port, callsFile: calls, gatePattern: "am stack remove", gatePort: gate.port });
  let usedAt: number | null = Date.now();
  const displays = new PhoneDisplays({ adb: () => adb, file: adb, usedAt: () => usedAt, changed: () => {}, idleMs: 60_000 });

  try {
    await displays.open("g1", "p@x", "chat", 41000, "127.0.0.1:37001");
    assert.equal(displays.has("g1"), true);

    // idle() triggers #gone() asynchronously while grant is no longer live.
    usedAt = null;
    displays.idle();
    await gate.arrived();

    // A concurrent close("g1") must wait for the in-flight am stack remove + forward --remove cleanup.
    let closeSettled = false;
    const closing = displays.close("g1").then(() => { closeSettled = true; });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(closeSettled, false, "close() must not resolve before in-flight cleanup finishes");

    gate.release();
    await closing;
    assert.equal(closeSettled, true);
    const log = readFileSync(calls, "utf8");
    assert.match(log, /am stack remove 7/);
    assert.match(log, new RegExp(`forward --remove tcp:${phone.port}`));
  } finally {
    gate.release();
    displays.closeAll();
    gate.close();
    phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PhoneDisplays.close(grant) during an in-flight open() cancels startup, removes forward, and installs no orphan display", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "adb-disp-life-"));
  const calls = join(dir, "calls");
  const phone = await makePhoneServer();
  const gate = await makeGate();
  const adb = writeFakeAdb(dir, { phonePort: phone.port, callsFile: calls, gatePattern: "dumpsys display", gatePort: gate.port });
  const changed: string[][] = [];
  const displays = new PhoneDisplays({ adb: () => adb, file: adb, usedAt: () => Date.now(), changed: (o) => changed.push([o, ...displays.titles(o)]), idleMs: 60_000 });

  try {
    const opening = displays.open("g1", "p@x", "chat", 41000, "127.0.0.1:37001");
    // Suppress unhandled rejection before our explicit assert.rejects below.
    opening.catch(() => {});
    await gate.arrived();

    const closing = displays.close("g1");
    gate.release();

    await assert.rejects(() => opening, /closed|stopping/i);
    await closing;
    assert.equal(displays.has("g1"), false, "cancelled open() must not leave an orphaned display in #held");
    assert.deepEqual(changed, [], "cancelled open() must not emit bogus changed notifications");
    assert.match(readFileSync(calls, "utf8"), new RegExp(`forward --remove tcp:${phone.port}`), "cancelled open() must remove its adb forward");
  } finally {
    gate.release();
    displays.closeAll();
    gate.close();
    phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PhoneDisplays.open() after closeAll() rejects immediately without calling adb, and closeAll() cancels the idle timer", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "adb-disp-life-"));
  const calls = join(dir, "calls");
  writeFileSync(calls, "");
  const phone = await makePhoneServer();
  const adb = writeFakeAdb(dir, { phonePort: phone.port, callsFile: calls });

  let idleTimerCancelled = false;
  const realAfter = wall.after.bind(wall);
  t.mock.method(wall, "after", ((ms: number, fn: () => void) => {
    const stop = realAfter(ms, fn);
    if (ms === 60_000) {
      return () => {
        idleTimerCancelled = true;
        stop();
      };
    }
    return stop;
  }) as typeof wall.after);

  const displays = new PhoneDisplays({ adb: () => adb, file: adb, usedAt: () => Date.now(), changed: () => {}, idleMs: 60_000 });
  try {
    await displays.open("g1", "p@x", "chat", 41000, "127.0.0.1:37001");
    displays.closeAll();
    assert.equal(idleTimerCancelled, true, "closeAll() must cancel the 60s IDLE_CHECK timer");
    await displays.close("g1");

    const before = readFileSync(calls, "utf8");
    await assert.rejects(() => displays.open("g-after", "p@x", "chat", 41000, "127.0.0.1:37001"), /stopping/);
    assert.equal(readFileSync(calls, "utf8"), before, "open() after closeAll() must not spawn any adb command");
  } finally {
    displays.closeAll();
    phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PhoneDisplays.open() catches async spawn errors on app_process and removes the leaked adb forward", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "adb-disp-life-"));
  const calls = join(dir, "calls");
  const phone = await makePhoneServer();
  const adb = writeFakeAdb(dir, { phonePort: phone.port, callsFile: calls });

  // Return a nonexistent binary on the app_process spawn step so ChildProcess emits async ENOENT 'error'.
  const realRunnable = platform.runnableSoon.bind(platform);
  t.mock.method(platform, "runnableSoon", (async (file: string, args: string[], env: NodeJS.ProcessEnv) => {
    if (args.some((a) => a.includes("app_process"))) {
      return { file: join(dir, "nonexistent-adb-binary"), args: [], windowsVerbatimArguments: false };
    }
    return realRunnable(file, args, env);
  }) as typeof platform.runnableSoon);

  const displays = new PhoneDisplays({ adb: () => adb, file: adb, usedAt: () => Date.now(), changed: () => {}, idleMs: 60_000 });
  try {
    await assert.rejects(() => displays.open("g1", "p@x", "chat", 41000, "127.0.0.1:37001"), /ENOENT|scrcpy ended/);
    assert.equal(displays.has("g1"), false);
    assert.match(readFileSync(calls, "utf8"), new RegExp(`forward --remove tcp:${phone.port}`), "spawn error must clean up adb forward");
  } finally {
    displays.closeAll();
    phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
