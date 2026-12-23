// Cancellable runtime install/update/repair/uninstall (`updates.ts` `cancel` + `POST /updates/cancel`),
// verifying child process-group termination, clean idle refresh with no failure error, generation isolation
// against immediate reinstall and concurrent checks, exit-barrier ordering, idempotent idle cancel,
// station/unknown 400 refusals, and RBAC.
// Purely event-driven via a local TCP socket pair per fake npm process group (zero real timers or pauses).
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import type { Request } from "../src/api/request.ts";
import { routes } from "../src/api/routes/updates.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { tr } from "../src/ops/i18n.ts";
import { WINDOWS } from "../src/platform/index.ts";
import { Updates, type UpdatesOptions } from "../src/updates/updates.ts";

delete process.env.STILLFAIL_CONFIG;

const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "stillfail-cancel-")));
function sh(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}
function killExact(pid: number) {
  if (pid <= 0) return;
  try { process.kill(pid, "SIGKILL"); } catch {}
}
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
const turnEventLoop = () => new Promise<void>((r) => setImmediate(() => setImmediate(r)));

interface ProcHandle {
  pid: number;
  prefix?: string;
  oldAlive?: boolean;
  closed: Promise<void>;
  isOpen: () => boolean;
}

async function startSignalServer() {
  const sockets = new Set<Socket>();
  const arrived = new Map<string, ProcHandle>();
  const waiters = new Map<string, Array<(h: ProcHandle) => void>>();

  const server = createServer((socket) => {
    sockets.add(socket);
    let open = true;
    const closeDef = deferred<void>();
    socket.once("close", () => {
      open = false;
      sockets.delete(socket);
      closeDef.resolve();
    });
    socket.on("error", () => {});
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const msg = JSON.parse(line) as { tag: string; role: "parent" | "child"; pid: number; prefix?: string; oldAlive?: boolean };
      const key = `${msg.tag}:${msg.role}`;
      const handle: ProcHandle = {
        pid: msg.pid,
        prefix: msg.prefix,
        oldAlive: msg.oldAlive,
        closed: closeDef.promise,
        isOpen: () => open,
      };
      arrived.set(key, handle);
      const list = waiters.get(key);
      if (list) {
        waiters.delete(key);
        for (const fn of list) fn(handle);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("expected TCP address");

  return {
    port: addr.port,
    ready(tag: string, role: "parent" | "child"): Promise<ProcHandle> {
      const key = `${tag}:${role}`;
      const hit = arrived.get(key);
      if (hit) return Promise.resolve(hit);
      const d = deferred<ProcHandle>();
      const list = waiters.get(key) ?? [];
      list.push(d.resolve);
      waiters.set(key, list);
      return d.promise;
    },
    close() {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}

function writeFakeNpmHelper(dir: string, port: number): string {
  const childHelper = join(dir, "fake-npm-child.cjs");
  writeFileSync(
    childHelper,
    [
      'const { connect } = require("node:net");',
      "const tag = process.argv[2];",
      "const port = Number(process.argv[3]);",
      'const sock = connect(port, "127.0.0.1");',
      'sock.on("error", () => {});',
      'sock.on("connect", () => {',
      '  sock.write(JSON.stringify({ tag, role: "child", pid: process.pid }) + "\\n");',
      "});",
      "process.stdin.resume();",
      "",
    ].join("\n"),
  );
  const helper = join(dir, "fake-npm.cjs");
  writeFileSync(
    helper,
    [
      'const { spawn } = require("node:child_process");',
      'const { mkdirSync, readFileSync } = require("node:fs");',
      'const { connect } = require("node:net");',
      "const tag = process.argv[2];",
      "const port = Number(process.argv[3]);",
      'const prevFile = process.env.STILLFAIL_TEST_PREV_PIDS || "";',
      "const args = process.argv.slice(4);",
      "function isAlive(pid) {",
      "  if (!pid || pid <= 0) return false;",
      "  try { process.kill(pid, 0); } catch { return false; }",
      "  try {",
      '    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");',
      '    const close = stat.lastIndexOf(")");',
      "    if (close !== -1) {",
      '      const st = stat.slice(close + 2).trim()[0];',
      '      if (st === "Z") return false;',
      "    }",
      "  } catch {}",
      "  return true;",
      "}",
      "let oldAlive;",
      "if (prevFile) {",
      "  try {",
      '    const pids = JSON.parse(readFileSync(prevFile, "utf8"));',
      "    oldAlive = pids.some((p) => isAlive(p));",
      "  } catch {",
      "    oldAlive = false;",
      "  }",
      "}",
      "let prefix;",
      'const pi = args.indexOf("--prefix");',
      "if (pi !== -1 && args[pi + 1]) {",
      "  prefix = args[pi + 1];",
      "  mkdirSync(prefix, { recursive: true });",
      "}",
      `spawn(process.execPath, [${JSON.stringify(childHelper)}, tag, String(port)], { stdio: ["pipe", "ignore", "inherit"] });`,
      'const sock = connect(port, "127.0.0.1");',
      'sock.on("error", () => {});',
      'sock.on("connect", () => {',
      '  sock.write(JSON.stringify({ tag, role: "parent", pid: process.pid, prefix, oldAlive }) + "\\n");',
      "});",
      "process.stdin.resume();",
      "",
    ].join("\n"),
  );
  return helper;
}

function writeNpmShim(path: string, helper: string, tag: string, port: number, installOnly = false, prevPidsFile = "") {
  const prevEnv = prevPidsFile ? `STILLFAIL_TEST_PREV_PIDS="${prevPidsFile}" ` : "";
  const body = installOnly
    ? `#!/bin/sh
if [ "$1" = "install" ]; then
  ${prevEnv}exec "${process.execPath}" "${helper}" "${tag}" "${port}" "$@"
fi
exit 0
`
    : `#!/bin/sh
${prevEnv}exec "${process.execPath}" "${helper}" "${tag}" "${port}" "$@"
`;
  sh(path, body);
}

function makeChangeTracker() {
  const events: [string, boolean, boolean][] = [];
  const waiters: Array<() => void> = [];
  return {
    events,
    onChange(k: string, i: boolean, r: boolean) {
      events.push([k, i, r]);
      const next = waiters.splice(0);
      for (const fn of next) fn();
    },
    nextChange(): Promise<void> {
      const d = deferred<void>();
      waiters.push(() => d.resolve());
      return d.promise;
    },
  };
}

function makeWorld(port: number, tag: string, more: Partial<UpdatesOptions> = {}) {
  const dir = temp();
  const node = join(dir, "node");
  const pkg = join(node, "lib/node_modules/@xai-official/grok");
  const helper = writeFakeNpmHelper(dir, port);
  sh(join(pkg, "bin/grok"), "#!/bin/sh\necho 'grok 1.0.62 (1474f9cb)'\n");
  mkdirSync(join(node, "bin"), { recursive: true });
  symlinkSync("../lib/node_modules/@xai-official/grok/bin/grok", join(node, "bin/grok"));
  writeNpmShim(join(node, "bin/npm"), helper, tag, port);
  const app = join(dir, "app");
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "BUILD"), "1300");
  const updates = new Updates({
    app, data: dir, config: new ConfigFile(dir),
    origin: () => "http://127.0.0.1:1",
    registry: "http://127.0.0.1:1",
    devinManifest: "http://127.0.0.1:1",
    agyManifests: "http://127.0.0.1:1",
    env: { PATH: `${join(node, "bin")}:/usr/bin:/bin`, HOME: dir },
    ...more,
  });
  return { dir, node, pkg, helper, updates };
}

describe("cancelling runtime operations", { skip: WINDOWS && "fake commands are shell scripts" }, () => {
  test("cancels in-flight update, kills child process group, clears error, and stays idle", async (t) => {
    const sig = await startSignalServer();
    const tracker = makeChangeTracker();
    const w = makeWorld(sig.port, "run1", { runtimeChanged: (k, i, r) => tracker.onChange(k, i, r) });
    const pids: number[] = [];
    t.after(() => {
      w.updates.close();
      for (const p of pids) killExact(p);
      sig.close();
    });
    await w.updates.check(false);
    const item = () => w.updates.get("zh").find((v) => v.id === "grok")!;
    assert.equal(item().installed, true);
    // Use uninstall which plans npm uninstall -g immediately without needing a live registry.
    await w.updates.uninstall("grok", "zh");
    assert.equal(item().state, "updating");
    const [p1, c1] = await Promise.all([sig.ready("run1", "parent"), sig.ready("run1", "child")]);
    pids.push(p1.pid, c1.pid);
    assert.ok(p1.pid > 0 && c1.pid > 0);
    assert.ok(p1.isOpen() && c1.isOpen(), "both parent and child running before cancel");

    const settled = tracker.nextChange();
    await w.updates.cancel("grok", "zh");
    assert.equal(item().state, "idle");
    assert.equal(item().progress, undefined);
    assert.equal(item().message, undefined);

    await Promise.all([p1.closed, c1.closed, settled]);
    assert.ok(tracker.events.length >= 1);
    assert.equal(item().state, "idle");
    assert.equal(item().installed, true);
    assert.equal(item().message, undefined);
    // Idempotent no-op when already idle.
    await w.updates.cancel("grok", "zh");
    assert.equal(item().state, "idle");
  });

  test("cancelling and immediately restarting does not let the old cancelled task clobber the new run", async (t) => {
    const sig = await startSignalServer();
    const tracker = makeChangeTracker();
    const w = makeWorld(sig.port, "run1", { runtimeChanged: (k, i, r) => tracker.onChange(k, i, r) });
    const pids: number[] = [];
    t.after(() => {
      w.updates.close();
      for (const p of pids) killExact(p);
      sig.close();
    });
    await w.updates.check(false);
    const item = () => w.updates.get("zh").find((v) => v.id === "grok")!;
    await w.updates.uninstall("grok", "zh");
    const [p1, c1] = await Promise.all([sig.ready("run1", "parent"), sig.ready("run1", "child")]);
    pids.push(p1.pid, c1.pid);

    // Replace fake npm so the second run reports under tag "run2" and inspects whether run1 PIDs are still live.
    const prevPidsFile = join(w.dir, "run1.pids");
    writeFileSync(prevPidsFile, JSON.stringify([p1.pid, c1.pid]));
    writeNpmShim(join(w.node, "bin/npm"), w.helper, "run2", sig.port, false, prevPidsFile);
    await w.updates.cancel("grok", "zh");
    await w.updates.uninstall("grok", "zh");
    const [p2, c2] = await Promise.all([sig.ready("run2", "parent"), sig.ready("run2", "child")]);
    pids.push(p2.pid, c2.pid);

    await Promise.all([p1.closed, c1.closed]);
    assert.equal(p2.oldAlive, false, "second run must not start while first process tree is still alive");
    await turnEventLoop();
    assert.equal(item().state, "updating", "old cancelled task must not clear new task");
    assert.ok(p2.isOpen() && c2.isOpen(), "second task process group still running");

    const settled2 = tracker.nextChange();
    await w.updates.cancel("grok", "zh");
    await Promise.all([p2.closed, c2.closed, settled2]);
    assert.equal(item().state, "idle");
  });

  test("three-generation consecutive cancel A -> B -> C preserves exit barrier and clears runtimeExiting", async (t) => {
    const sig = await startSignalServer();
    const tracker = makeChangeTracker();
    const w = makeWorld(sig.port, "genA", { runtimeChanged: (k, i, r) => tracker.onChange(k, i, r) });
    const pids: number[] = [];
    const releaseA = deferred<void>();
    const aEnteredExit = deferred<void>();
    const bExited = deferred<void>();
    t.after(() => {
      releaseA.resolve();
      w.updates.close();
      for (const p of pids) killExact(p);
      sig.close();
    });
    await w.updates.check(false);
    const item = () => w.updates.get("zh").find((v) => v.id === "grok")!;

    type InternalRun = { exit: Promise<void>; done: () => void };
    const u = w.updates as unknown as {
      runtimeExiting: Map<string, Promise<void>>;
      beginRuntime: (kind: string) => { run: InternalRun; prevExit: Promise<void> | null };
      finishRuntimeExit: (kind: string, run: InternalRun) => void;
    };
    const origBegin = u.beginRuntime.bind(w.updates);
    const origFinishExit = u.finishRuntimeExit.bind(w.updates);
    const begun: Array<{ run: InternalRun; prevExit: Promise<void> | null }> = [];
    u.beginRuntime = (kind: string) => {
      const res = origBegin(kind);
      if (kind === "grok") begun.push(res);
      return res;
    };
    u.finishRuntimeExit = (kind: string, run: InternalRun) => {
      if (kind === "grok" && begun[0] && run === begun[0].run) {
        aEnteredExit.resolve();
        void releaseA.promise.then(() => origFinishExit(kind, run));
        return;
      }
      origFinishExit(kind, run);
      if (kind === "grok" && begun[1] && run === begun[1].run) {
        bExited.resolve();
      }
    };

    // Start A and wait for parent + child TCP handles.
    await w.updates.uninstall("grok", "zh");
    const [pA, cA] = await Promise.all([sig.ready("genA", "parent"), sig.ready("genA", "child")]);
    pids.push(pA.pid, cA.pid);
    const runA = begun[0]!.run;

    // Cancel A while keeping runA.exit held on releaseA.
    const prevPidsFile = join(w.dir, "genA.pids");
    writeFileSync(prevPidsFile, JSON.stringify([pA.pid, cA.pid]));
    writeNpmShim(join(w.node, "bin/npm"), w.helper, "genB", sig.port, false, prevPidsFile);
    await w.updates.cancel("grok", "zh");
    await Promise.all([pA.closed, cA.closed, aEnteredExit.promise]);

    // Start B while runA.exit is still pending, then immediately cancel B.
    await w.updates.uninstall("grok", "zh");
    const runB = begun[1]!.run;
    assert.equal(begun[1]!.prevExit, runA.exit, "B must wait on A exit");
    await w.updates.cancel("grok", "zh");
    await bExited.promise;
    await turnEventLoop();
    assert.equal(u.runtimeExiting.get("grok"), runB.exit, "B exiting early must not drop the combined exit barrier");

    // Start C after B exited: C must remain gated on runB.exit (which waits on runA.exit).
    writeNpmShim(join(w.node, "bin/npm"), w.helper, "genC", sig.port, false, prevPidsFile);
    let runCArrived = false;
    const readyCP = sig.ready("genC", "parent").then((h) => {
      runCArrived = true;
      return h;
    });
    await w.updates.uninstall("grok", "zh");
    const runC = begun[2]!.run;
    assert.equal(begun[2]!.prevExit, runB.exit, "C must wait on B combined exit barrier");
    await turnEventLoop();
    assert.equal(runCArrived, false, "C must not spawn before A finishes exiting");
    assert.equal(u.runtimeExiting.get("grok"), runC.exit);

    // Release A: A.exit -> B.exit settle, allowing C to spawn cleanly with oldAlive === false.
    releaseA.resolve();
    const [pC, cC] = await Promise.all([readyCP, sig.ready("genC", "child")]);
    pids.push(pC.pid, cC.pid);
    assert.equal(pC.oldAlive, false, "C must run only after A process tree fully exited");
    assert.equal(item().state, "updating");

    // Cancel C and confirm runtimeExiting drains completely once the chain settles.
    const settledC = tracker.nextChange();
    await w.updates.cancel("grok", "zh");
    await Promise.all([pC.closed, cC.closed, settledC, runC.exit]);
    await turnEventLoop();
    assert.equal(item().state, "idle");
    assert.equal(u.runtimeExiting.size, 0, "runtimeExiting must be empty once chain settles");
  });

  test("cancel arriving during post-command readRuntime refreshes state and notifies callbacks", async (t) => {
    const sig = await startSignalServer();
    const tracker = makeChangeTracker();
    const w = makeWorld(sig.port, "fast", { runtimeChanged: (k, i, r) => tracker.onChange(k, i, r) });
    t.after(() => {
      w.updates.close();
      sig.close();
    });
    await w.updates.check(false);
    const item = () => w.updates.get("zh").find((v) => v.id === "grok")!;
    sh(join(w.node, "bin/npm"), "#!/bin/sh\nexit 0\n");

    const u = w.updates as unknown as {
      readRuntime: (kind: string) => Promise<Record<string, unknown>>;
      autoUpdate: (why: string) => void;
    };
    const origRead = u.readRuntime.bind(w.updates);
    const origAuto = u.autoUpdate.bind(w.updates);
    const enteredRead = deferred<void>();
    const releaseRead = deferred<Record<string, unknown>>();
    const autoFired = deferred<string>();
    const baseSnapshot = await origRead("grok");
    u.readRuntime = async (kind: string) => {
      if (kind === "grok") {
        enteredRead.resolve();
        return await releaseRead.promise;
      }
      return await origRead(kind);
    };
    u.autoUpdate = (why: string) => {
      autoFired.resolve(why);
      origAuto(why);
    };

    await w.updates.uninstall("grok", "zh");
    await enteredRead.promise;
    assert.equal(item().state, "updating", "still updating while inside readRuntime");

    const changed = tracker.nextChange();
    await w.updates.cancel("grok", "zh");
    releaseRead.resolve({ ...baseSnapshot, installed: false, version: null, latest: "1.9.9", at: null });
    await Promise.all([changed, autoFired.promise]);
    assert.equal(item().state, "idle");
    assert.equal(item().installed, false);
    assert.equal(item().latest, "1.9.9");
    assert.equal(item().message, undefined);
    assert.deepEqual(tracker.events[tracker.events.length - 1], ["grok", false, false]);
  });

  test("concurrent check() cannot overwrite fresh state from normal or cancelled completion", async (t) => {
    const sig = await startSignalServer();
    const tracker = makeChangeTracker();
    const w = makeWorld(sig.port, "gen-normal", { runtimeChanged: (k, i, r) => tracker.onChange(k, i, r) });
    t.after(() => {
      w.updates.close();
      sig.close();
    });
    await w.updates.check(false);
    const item = () => w.updates.get("zh").find((v) => v.id === "grok")!;
    sh(join(w.node, "bin/npm"), "#!/bin/sh\nexit 0\n");

    const u = w.updates as unknown as {
      readRuntime: (kind: string) => Promise<Record<string, unknown>>;
    };
    const origRead = u.readRuntime.bind(w.updates);
    const baseSnapshot = await origRead("grok");

    // (a) Normal uninstall completion overlapping a check() that started during the run.
    let phase: "normal-uninstall" | "normal-check" = "normal-uninstall";
    const normalUninstallEntered = deferred<void>();
    const normalUninstallRelease = deferred<Record<string, unknown>>();
    const normalCheckEntered = deferred<void>();
    const normalCheckRelease = deferred<Record<string, unknown>>();
    const cancelUninstallEntered = deferred<void>();
    const cancelUninstallRelease = deferred<Record<string, unknown>>();
    const cancelCheckEntered = deferred<void>();
    const cancelCheckRelease = deferred<Record<string, unknown>>();

    u.readRuntime = async (kind: string) => {
      if (kind !== "grok") return await origRead(kind);
      if (phase === "normal-uninstall") {
        phase = "normal-check";
        normalUninstallEntered.resolve();
        return await normalUninstallRelease.promise;
      }
      normalCheckEntered.resolve();
      return await normalCheckRelease.promise;
    };

    const normalDone = tracker.nextChange();
    await w.updates.uninstall("grok", "zh");
    await normalUninstallEntered.promise;
    // Start check() while uninstall is still active (captures uninstall's gen).
    const normalCheck = w.updates.check(false, true);
    await normalCheckEntered.promise;
    // Commit normal uninstall first (bumps gen and stores installed=false, latest=2.0.0).
    normalUninstallRelease.resolve({ ...baseSnapshot, installed: false, version: null, latest: "2.0.0", at: null });
    await normalDone;
    assert.equal(item().installed, false);
    assert.equal(item().latest, "2.0.0");
    // Now release the stale check() reading (installed=true, latest=1.0.0).
    normalCheckRelease.resolve({ ...baseSnapshot, installed: true, version: "1.0.62", latest: "1.0.0" });
    await normalCheck;
    assert.equal(item().installed, false, "stale check must not overwrite normal completion");
    assert.equal(item().latest, "2.0.0");

    // (b) Cancel completion overlapping a check() that started right after cancel() cleared updating.
    const w2 = makeWorld(sig.port, "gen-cancel", { runtimeChanged: (k, i, r) => tracker.onChange(k, i, r) });
    t.after(() => w2.updates.close());
    await w2.updates.check(false);
    const item2 = () => w2.updates.get("zh").find((v) => v.id === "grok")!;
    sh(join(w2.node, "bin/npm"), "#!/bin/sh\nexit 0\n");
    const u2 = w2.updates as unknown as {
      readRuntime: (kind: string) => Promise<Record<string, unknown>>;
    };
    const origRead2 = u2.readRuntime.bind(w2.updates);
    const baseSnapshot2 = await origRead2("grok");
    let phase2: "cancel-uninstall" | "cancel-check" = "cancel-uninstall";
    u2.readRuntime = async (kind: string) => {
      if (kind !== "grok") return await origRead2(kind);
      if (phase2 === "cancel-uninstall") {
        phase2 = "cancel-check";
        cancelUninstallEntered.resolve();
        return await cancelUninstallRelease.promise;
      }
      cancelCheckEntered.resolve();
      return await cancelCheckRelease.promise;
    };

    const cancelDone = tracker.nextChange();
    await w2.updates.uninstall("grok", "zh");
    await cancelUninstallEntered.promise;
    await w2.updates.cancel("grok", "zh");
    // Start check() right after cancel() bumped gen to cancelGen (captures cancelGen).
    const cancelCheck = w2.updates.check(false, true);
    await cancelCheckEntered.promise;
    // Commit cancelled read (bumps gen past cancelGen and stores installed=false, latest=2.1.0).
    cancelUninstallRelease.resolve({ ...baseSnapshot2, installed: false, version: null, latest: "2.1.0", at: null });
    await cancelDone;
    assert.equal(item2().installed, false);
    assert.equal(item2().latest, "2.1.0");
    // Release stale check() reading (installed=true, latest=1.0.0).
    cancelCheckRelease.resolve({ ...baseSnapshot2, installed: true, version: "1.0.62", latest: "1.0.0" });
    await cancelCheck;
    assert.equal(item2().installed, false, "stale check must not overwrite cancel completion");
    assert.equal(item2().latest, "2.1.0");
  });

  test("cancels in-flight install cleanly without notOnPath error", async (t) => {
    const sig = await startSignalServer();
    const tracker = makeChangeTracker();
    const w = makeWorld(sig.port, "install1", { runtimeChanged: (k, i, r) => tracker.onChange(k, i, r) });
    const pids: number[] = [];
    t.after(() => {
      w.updates.close();
      for (const p of pids) killExact(p);
      sig.close();
    });
    // Start with grok absent so `update("grok")` installs it via npm.
    unlinkSync(join(w.node, "bin/grok"));
    await w.updates.check(false);
    const item = () => w.updates.get("zh").find((v) => v.id === "grok")!;
    assert.equal(item().installed, false);
    await w.updates.update("grok", "zh");
    assert.equal(item().state, "updating");
    const [p1, c1] = await Promise.all([sig.ready("install1", "parent"), sig.ready("install1", "child")]);
    pids.push(p1.pid, c1.pid);

    const settled = tracker.nextChange();
    await w.updates.cancel("grok", "zh");
    await Promise.all([p1.closed, c1.closed, settled]);
    assert.equal(item().state, "idle");
    assert.equal(item().installed, false);
    assert.equal(item().message, undefined);
  });

  test("cancels in-flight codex repair and removes unused repair prefix", async (t) => {
    const sig = await startSignalServer();
    const tracker = makeChangeTracker();
    const dir = temp();
    const bin = join(dir, "bin");
    const original = join(dir, "original", "codex");
    const codex = join(bin, "codex");
    const helper = writeFakeNpmHelper(dir, sig.port);
    sh(original, "#!/bin/sh\necho 'codex-cli 0.166.0'\n");
    mkdirSync(bin, { recursive: true });
    symlinkSync(original, codex);
    const old = realpathSync(codex);
    writeNpmShim(join(bin, "npm"), helper, "repair1", sig.port, true);

    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, "BUILD"), "1300");
    const updates = new Updates({
      app, data: dir, config: new ConfigFile(dir),
      origin: () => "http://127.0.0.1:1",
      registry: "http://127.0.0.1:1",
      devinManifest: "http://127.0.0.1:1",
      agyManifests: "http://127.0.0.1:1",
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir },
      runtimeChanged: (k, i, r) => tracker.onChange(k, i, r),
      codexHostProbe: async (found) => found.real === old ? { binary: old, helper: join(dirname(old), "codex-code-mode-host") } : null,
    });
    const pids: number[] = [];
    t.after(() => {
      updates.close();
      for (const p of pids) killExact(p);
      sig.close();
    });
    await updates.check(false);
    const codexItem = () => updates.get("zh").find((v) => v.id === "codex")!;
    assert.equal(codexItem().repairable, true, "codex fixture must be repairable");
    await updates.repairCodex("zh");
    const [p1, c1] = await Promise.all([sig.ready("repair1", "parent"), sig.ready("repair1", "child")]);
    pids.push(p1.pid, c1.pid);
    const prefix = p1.prefix ?? "";

    const settled = tracker.nextChange();
    await updates.cancel("codex", "zh");
    await Promise.all([p1.closed, c1.closed, settled]);
    assert.equal(codexItem().state, "idle");
    assert.equal(codexItem().message, undefined);
    assert.ok(prefix.length > 0 && prefix.includes("/runtimes/codex/npm-"), `unexpected prefix: ${prefix}`);
    assert.equal(existsSync(prefix), false, "unused repair prefix removed");
  });
});

describe("POST /updates/cancel", () => {
  function rig(updates: Updates | null) {
    const table = routes({ updates });
    return async (body: unknown, role: string) => {
      const r: Request = {
        method: "POST", path: "/updates/cancel", query: [], headers: {}, lang: "zh", body: Buffer.from(JSON.stringify(body)),
        viewer: { sub: "s", email: "lin@example.com", name: "Lin", role, workspace: "ws", device: "d" },
      };
      const route = table.find((x) => x.method === "POST" && x.pattern.test("/updates/cancel"))!;
      const a = await route.handle(r, []);
      return [a.status, JSON.parse(String(a.body))] as const;
    };
  }

  test("enforces RBAC, refuses station and unknown ids, and returns 200 idempotently when idle", async (t) => {
    const dir = temp();
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, "BUILD"), "1300");
    const updates = new Updates({ app, data: dir, config: new ConfigFile(dir), origin: () => "http://127.0.0.1:1", registry: "http://127.0.0.1:1", devinManifest: "http://127.0.0.1:1", agyManifests: "http://127.0.0.1:1", env: { PATH: "/nowhere" } });
    t.after(() => updates.close());
    const ask = rig(updates);
    assert.deepEqual(await ask({ id: "claude" }, "member"), [403, { error: tr("zh", "station.admin.updatesManagersOnly") }]);
    assert.deepEqual(await ask({ id: "station" }, "owner"), [400, { error: tr("zh", "station.updates.cannotCancelStation") }]);
    assert.deepEqual(await ask({ id: "bogus" }, "admin"), [400, { error: tr("zh", "station.updates.noSuchItem", { id: "bogus" }) }]);
    const [idleStatus, idleBody] = await ask({ id: "claude" }, "owner");
    assert.equal(idleStatus, 200);
    assert.ok(Array.isArray(idleBody));
    assert.equal((idleBody as Array<{ id: string; state: string }>).find((x) => x.id === "claude")?.state, "idle");
    assert.deepEqual(await rig(null)({ id: "claude" }, "owner"), [404, { error: tr("zh", "station.admin.updatesUnavailable") }]);
  });
});
