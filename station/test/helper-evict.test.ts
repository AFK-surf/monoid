import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { testClock } from "./hub-fakes.ts";
import {
  HELPER_APP,
  HelperApp,
  evictOrphanHelper,
  helperApp,
  helperProcessMatches,
  parseLockPid,
  waitHelperExit,
} from "../src/helper/app.ts";
import { setStationCloud } from "../src/ops/i18n.ts";

function makeBundle(base: string, code: string, name = HELPER_APP): string {
  const app = join(base, "release", name);
  mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
  mkdirSync(join(app, "Contents/_CodeSignature"), { recursive: true });
  writeFileSync(join(app, "Contents/MacOS/stillfail-helper"), code);
  writeFileSync(join(app, "Contents/Info.plist"), "<plist/>");
  writeFileSync(join(app, "Contents/_CodeSignature/CodeResources"), "signed");
  return app;
}

test("helper eviction pure matchers reject invalid PIDs, status probes, args, and prefix collisions", () => {
  assert.equal(parseLockPid("4321\n"), 4321);
  assert.equal(parseLockPid("0"), 0);
  assert.equal(parseLockPid("1"), 0);
  assert.equal(parseLockPid("-10"), 0);
  assert.equal(parseLockPid("42x"), 0);

  const okExe = "/Users/a b's/still.fail Helper.app/Contents/MacOS/stillfail-helper";
  assert.equal(helperProcessMatches(okExe, okExe, "/Users/a b's", ""), true);
  assert.equal(helperProcessMatches(okExe, `${okExe} --flag`, "/Users/a b's", ""), true);
  assert.equal(helperProcessMatches(okExe, `${okExe} status`, "/Users/a b's", ""), false);
  assert.equal(helperProcessMatches(okExe, `${okExe} status --x`, "/Users/a b's", ""), false);
  assert.equal(helperProcessMatches("/usr/bin/foo", "foo --path=/tmp/foo/stillfail-helper", "/tmp/foo", ""), false);
  assert.equal(helperProcessMatches("/usr/bin/tail", "tail -f ./stillfail-helper", "/tmp/foo", ""), false);
  assert.equal(helperProcessMatches("/tmp/foo2/stillfail-helper", "/tmp/foo2/stillfail-helper", "/tmp/foo", ""), false);
  assert.equal(helperProcessMatches("/tmp/foo/my-stillfail-helper", "/tmp/foo/my-stillfail-helper", "/tmp/foo", ""), false);
  assert.equal(helperProcessMatches("/tmp/foo/stillfail-helper", "/tmp/foo/stillfail-helper2", "/tmp/foo", ""), false);
});

test("evictOrphanHelper handles symlink locks, dead PIDs, 2500ms SIGTERM, and re-verified SIGKILL on TestClock", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "helper-evict-unit-")));
  const dir = join(base, "helper");
  mkdirSync(dir, { recursive: true });
  try {
    // Real symlink helper.lock is rejected as "still-held".
    const realTarget = join(base, "real.lock");
    writeFileSync(realTarget, "300\n");
    symlinkSync(realTarget, join(dir, "helper.lock"));
    const symResult = await evictOrphanHelper(dir, { os: "macos" });
    assert.equal(symResult, "still-held");
    assert.equal(await evictOrphanHelper(dir, { os: "linux" }), "clear");

    // Dead PID returns "clear" with zero ps calls.
    let psCalls = 0;
    const deadResult = await evictOrphanHelper("/tmp/foo", {
      os: "macos",
      readLock: async () => ({ state: "ok", text: "200\n" }),
      isLive: () => false,
      psComm: async () => (psCalls++, "/tmp/foo/stillfail-helper"),
      psCmd: async () => (psCalls++, "/tmp/foo/stillfail-helper"),
    });
    assert.equal(deadResult, "clear");
    assert.equal(psCalls, 0);

    // Reused PID (live non-helper) is not signaled and returns "clear".
    const reusedSigs: string[] = [];
    const reusedResult = await evictOrphanHelper("/tmp/foo", {
      os: "macos",
      realDir: "/tmp/foo",
      selfPid: 999,
      readLock: async () => ({ state: "ok", text: "201\n" }),
      isLive: () => true,
      psComm: async () => "/usr/bin/python3",
      psCmd: async () => "/usr/bin/python3 worker.py",
      sendSignal: (pid, sig) => (reusedSigs.push(`${pid}:${sig}`), true),
    });
    assert.equal(reusedResult, "clear");
    assert.deepEqual(reusedSigs, []);

    // ps failure while PID is still live returns "still-held" (unknown), never "clear".
    const unknownLiveSigs: string[] = [];
    const unknownLiveResult = await evictOrphanHelper("/tmp/foo", {
      os: "macos",
      realDir: "/tmp/foo",
      selfPid: 999,
      readLock: async () => ({ state: "ok", text: "202\n" }),
      isLive: () => true,
      psComm: async () => null,
      psCmd: async () => "/tmp/foo/stillfail-helper",
      sendSignal: (pid, sig) => (unknownLiveSigs.push(`${pid}:${sig}`), true),
    });
    assert.equal(unknownLiveResult, "still-held");
    assert.deepEqual(unknownLiveSigs, []);

    // ps failure after PID already exited returns "clear".
    const unknownDeadResult = await evictOrphanHelper("/tmp/foo", {
      os: "macos",
      realDir: "/tmp/foo",
      selfPid: 999,
      readLock: async () => ({ state: "ok", text: "203\n" }),
      isLive: () => false,
      psComm: async () => null,
      psCmd: async () => null,
    });
    assert.equal(unknownDeadResult, "clear");

    // Ignored SIGTERM waits 2500 ms, re-checks ownership, escalates to SIGKILL, waits 500 ms.
    const time = testClock();
    let ownedChecks = 0;
    const sigs: string[] = [];
    let live = true;
    const evictPromise = evictOrphanHelper("/tmp/foo", {
      os: "macos",
      realDir: "/tmp/foo",
      selfPid: 999,
      readLock: async () => ({ state: "ok", text: "301\n" }),
      isLive: () => live,
      psComm: async () => "/tmp/foo/still.fail Helper.app/Contents/MacOS/stillfail-helper",
      psCmd: async () => {
        ownedChecks++;
        return "/tmp/foo/still.fail Helper.app/Contents/MacOS/stillfail-helper";
      },
      sendSignal: (pid, sig) => {
        sigs.push(`${pid}:${sig}`);
        if (sig === "SIGKILL") live = false;
        return true;
      },
      clock: time.clock,
    });
    for (let i = 0; i < 105 && live; i++) {
      await time.begun(i + 1);
      await time.adjust(25);
    }
    assert.equal(await evictPromise, "clear");
    assert.equal(ownedChecks, 2);
    assert.deepEqual(sigs, ["301:SIGTERM", "301:SIGKILL"]);

    // Identity changed before SIGKILL -> refuses SIGKILL and returns "clear".
    const time2 = testClock();
    let owned2 = 0;
    const sigs2: string[] = [];
    let done2 = false;
    const p2 = evictOrphanHelper("/tmp/foo", {
      os: "macos",
      realDir: "/tmp/foo",
      selfPid: 999,
      readLock: async () => ({ state: "ok", text: "302\n" }),
      isLive: () => true,
      psComm: async () => (owned2 === 0 ? "/tmp/foo/stillfail-helper" : "/usr/bin/safari"),
      psCmd: async () => (owned2++, owned2 === 1 ? "/tmp/foo/stillfail-helper" : "/usr/bin/safari"),
      sendSignal: (pid, sig) => (sigs2.push(`${pid}:${sig}`), true),
      clock: time2.clock,
    }).finally(() => {
      done2 = true;
    });
    for (let i = 0; i < 105 && !done2; i++) {
      await time2.begun(i + 1);
      await time2.adjust(25);
    }
    assert.equal(await p2, "clear");
    assert.deepEqual(sigs2, ["302:SIGTERM"]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("HelperApp respects still-held lock, connected hello busy, #pendingRestart, and quit() cancellation", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "helper-evict-app-")));
  const dir = join(base, "helper");
  mkdirSync(dir, { recursive: true });
  const sock = join(dir, "helper.sock");
  const token = "tok123";
  writeFileSync(join(dir, "token"), token, { mode: 0o600 });
  const appV1 = makeBundle(base, "v1");

  try {
    // 1) "still-held" from evict blocks rm(socket) and launch.
    writeFileSync(sock, "live");
    let launched1 = 0;
    const h1 = new HelperApp({
      app: appV1,
      dir,
      evict: async () => "still-held",
      launch: async () => {
        launched1++;
      },
    });
    await assert.rejects(() => h1.ensure(), /still holding its lock/);
    assert.equal(launched1, 0);
    assert.equal(existsSync(sock), true);

    // 1b) Default evictOrphanHelper with ps failure on live lock PID blocks rm(socket) and launch.
    const psFailDir = join(base, "helper-ps-fail");
    mkdirSync(psFailDir, { recursive: true });
    const psFailSock = join(psFailDir, "helper.sock");
    writeFileSync(psFailSock, "live");
    writeFileSync(join(psFailDir, "token"), token, { mode: 0o600 });
    writeFileSync(join(psFailDir, "helper.lock"), "202\n");
    let launched1b = 0;
    const h1b = new HelperApp({
      app: appV1,
      dir: psFailDir,
      evict: () =>
        evictOrphanHelper(psFailDir, {
          os: "macos",
          realDir: psFailDir,
          selfPid: 999,
          isLive: () => true,
          psComm: async () => null,
          psCmd: async () => null,
        }),
      launch: async () => {
        launched1b++;
      },
    });
    await assert.rejects(() => h1b.ensure(), /still holding its lock/);
    assert.equal(launched1b, 0);
    assert.equal(existsSync(psFailSock), true);

    // 2) Connected hello returning error/close is treated as "busy": no evict, no rm, no launch.
    rmSync(sock, { force: true });
    let evicted2 = 0;
    let launched2 = 0;
    const busyServer = net.createServer((conn) => {
      conn.on("error", () => {});
      conn.once("data", () => conn.end(`${JSON.stringify({ error: "busy right now" })}\n`));
    });
    await new Promise<void>((r) => busyServer.listen(sock, r));
    const h2 = new HelperApp({
      app: appV1,
      dir,
      evict: async () => {
        evicted2++;
        return "clear";
      },
      launch: async () => {
        launched2++;
      },
    });
    await assert.rejects(() => h2.ensure(), /busy right now/);
    assert.equal(evicted2, 0);
    assert.equal(launched2, 0);
    assert.equal(existsSync(sock), true);
    busyServer.close();

    // 3) #pendingRestart survives failed launch and triggers quit + waitExit + launch on next HelloUp.
    let serverPid = 5555;
    let serverUp = true;
    const events: string[] = [];
    const openServer = async (pid: number) => {
      serverPid = pid;
      serverUp = true;
      rmSync(sock, { force: true });
      const srv = net.createServer((conn) => {
        conn.on("error", () => {});
        let carry = "";
        conn.setEncoding("utf8");
        conn.on("data", (chunk: string) => {
          carry += chunk;
          const at = carry.indexOf("\n");
          if (at < 0) return;
          const ask = JSON.parse(carry.slice(0, at));
          const end = (v: unknown) => conn.end(`${JSON.stringify(v)}\n`);
          if (ask.op === "hello") return serverUp ? end({ ok: true, pid: serverPid }) : conn.destroy();
          if (ask.op === "watch") return void conn.write(`${JSON.stringify({ ok: true })}\n`);
          if (ask.op === "quit") {
            events.push(`quit:${serverPid}`);
            end({ ok: true });
            srv.close();
          }
        });
      });
      await new Promise<void>((r) => srv.listen(sock, r));
      return srv;
    };
    const appV2 = makeBundle(base, "v2");
    mkdirSync(join(dir, HELPER_APP, "Contents/MacOS"), { recursive: true });
    mkdirSync(join(dir, HELPER_APP, "Contents/_CodeSignature"), { recursive: true });
    writeFileSync(join(dir, HELPER_APP, "Contents/MacOS/stillfail-helper"), "v1");
    writeFileSync(join(dir, HELPER_APP, "Contents/Info.plist"), "<plist/>");
    writeFileSync(join(dir, HELPER_APP, "Contents/_CodeSignature/CodeResources"), "signed");
    rmSync(sock, { force: true });

    let launchAttempts = 0;
    let activeSrv: net.Server | null = null;
    const h3 = new HelperApp({
      app: appV2,
      dir,
      waitExit: async (pid) => {
        events.push(`waitExit:${pid}`);
      },
      evict: async () => {
        events.push("evict");
        return "clear";
      },
      launch: async (a, env) => {
        launchAttempts++;
        events.push(`launch:${launchAttempts}`);
        if (launchAttempts === 1) throw new Error("transient launch failure");
        activeSrv = await openServer(6666);
        assert.equal(dirname(a), dir);
        assert.equal(env.STILLFAIL_HELPER_SOCKET, sock);
      },
    });
    // First ensure(): installed(replaced=true), hello down, launch fails -> #pendingRestart stays true.
    await assert.rejects(() => h3.ensure(), /transient launch failure/);
    assert.deepEqual(events, ["evict", "launch:1"]);
    // Old helper reappears -> next ensure() still quits 5555, waits, evicts, and launches v2.
    activeSrv = await openServer(5555);
    await h3.ensure();
    assert.deepEqual(events, ["evict", "launch:1", "quit:5555", "waitExit:5555", "evict", "launch:2"]);
    await h3.quit();
    activeSrv?.close();

    // 4) Default waitHelperExit ignores FakeHelper fake pid 100 immediately.
    let psCalls = 0;
    await waitHelperExit(100, dir, {
      os: "macos",
      readLock: async () => ({ state: "missing" }),
      psComm: async () => (psCalls++, "/tmp/other/stillfail-helper"),
    });
    assert.equal(psCalls, 0);

    // 5) quit() waits for #starting and aborts back() without restarting.
    const time = testClock();
    let launchCalls5 = 0;
    const h5 = new HelperApp({
      app: appV1,
      dir,
      clock: time.clock,
      evict: async () => "clear",
      launch: async () => {
        launchCalls5++;
      },
    });
    const ensureP = h5.ensure();
    await time.begun(1);
    const quitP = h5.quit();
    await time.adjust(100);
    await assert.rejects(() => ensureP, /stopping/);
    await quitP;
    assert.equal(launchCalls5, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the Helper is the station's product's: monoid's installs monoid Helper in still.fail Helper's place", async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "helper-named-")));
  t.after(() => {
    setStationCloud(null);
    rmSync(base, { recursive: true, force: true });
  });
  const release = join(base, "release");
  const dir = join(base, "helper");
  makeBundle(base, "code");
  setStationCloud("https://app.monoid.build");
  // A release from before there was one a product: its only one.
  assert.equal(helperApp({}, release)!(), join(release, HELPER_APP));
  makeBundle(base, "code", "monoid Helper.app");
  setStationCloud(null);
  const events: string[] = [];
  const servers: net.Server[] = [];
  const answering = async (socket: string) => {
    const pid = 5000 + servers.length;
    const srv = net.createServer((s) => {
      s.on("error", () => {});
      s.on("data", (d) => {
        const op = JSON.parse(d.toString().split("\n")[0]!).op;
        if (op === "quit") events.push(`quit:${pid}`);
        s.write(`${JSON.stringify({ ok: true, pid })}\n`);
        if (op !== "watch") s.end();
      });
    });
    servers.push(srv);
    await new Promise<void>((done) => srv.listen(socket, done));
  };
  let fail = false;
  const station = () => new HelperApp({
    app: helperApp({}, release)!,
    dir,
    evict: async () => "clear",
    waitExit: async (pid) => void events.push(`exit:${pid}`),
    launch: async (app, env) => {
      events.push(app);
      if (fail) throw new Error("no one is signed in");
      await answering(env.STILLFAIL_HELPER_SOCKET!);
    },
  });
  const before = station();
  await before.ensure();
  assert.deepEqual(events, [join(dir, HELPER_APP)]);
  // What a person keeps beside it, a copy of it under another name too, is theirs.
  cpSync(join(dir, HELPER_APP), join(dir, "Backup.app"), { recursive: true });
  // In monoid's cloud since: the other one asked to quit, but the station ends before its own is up.
  setStationCloud("https://app.monoid.build");
  fail = true;
  await assert.rejects(before.ensure(), /no one is signed in/);
  assert.ok(existsSync(join(dir, HELPER_APP)));
  await answering(join(dir, "helper.sock"));
  // The next station still finds the other one, so what answers is not taken for its own.
  fail = false;
  events.length = 0;
  const helper = station();
  await helper.ensure();
  assert.deepEqual(events, ["quit:5001", "exit:5001", join(dir, "monoid Helper.app")]);
  assert.ok(!existsSync(join(dir, HELPER_APP)) && existsSync(join(dir, "monoid Helper.app")));
  assert.ok(existsSync(join(dir, "Backup.app")));
  await helper.ensure();
  assert.equal(events.length, 3);
  await helper.quit();
  await before.quit();
  for (const srv of servers) srv.close();
});
