import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ScreenRefused } from "../src/screens/hub.ts";
import { LinuxGamepads } from "../src/screens/linux-gamepad.ts";
import { LinuxGstDesktop } from "../src/screens/linux-portal.ts";
import type { Gamepad, ScreenGamepad, ScreenInput } from "../src/screens/source.ts";

const EXISTING_HELPER = fileURLToPath(import.meta.url);
const OPEN_OPTIONS = { maxWidth: 400, maxHeight: 300, codecs: ["jpeg" as const] };

function portalFrame(kind: number, payload: Buffer | object): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload), "utf8");
  const head = Buffer.alloc(5);
  head[0] = kind;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

function padState(overrides: Partial<Gamepad> = {}): Gamepad {
  return { t: "gamepad", index: 0, connected: true, buttons: 0, lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0, ...overrides };
}

type FakeChild = EventEmitter & {
  pid: number | undefined;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kills: (NodeJS.Signals | number | undefined)[];
  kill: (signal?: NodeJS.Signals | number) => boolean;
};

function makeFakeChild(pid: number | null = 4242): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid ?? undefined;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kills = [];
  child.kill = (signal?: NodeJS.Signals | number) => {
    child.kills.push(signal);
    return true;
  };
  return child;
}

function wireReadyPortal(child: FakeChild): void {
  queueMicrotask(() => {
    child.stdout.write(portalFrame(1, { type: "ready", width: 800, height: 600 }));
  });
  let started = false;
  child.stdin.on("data", (chunk: Buffer) => {
    if (!started && chunk.toString("utf8").includes('"op":"start"')) {
      started = true;
      child.stdout.write(portalFrame(1, { type: "picture", width: 400, height: 300 }));
      child.stdout.write(portalFrame(2, Buffer.from([0xff, 0xd8, 0x41, 0xff, 0xd9])));
    }
  });
}

test("PortalProcess.#end closes LinuxGamepads when the portal ends abnormally", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const portalChild = makeFakeChild(1001);
  const padChild = makeFakeChild(1002);
  let spawns = 0;
  const fakeSpawn = ((_cmd: string, args?: readonly string[]) => {
    spawns++;
    if (args?.[1] === EXISTING_HELPER) {
      wireReadyPortal(portalChild);
      return portalChild as unknown as ChildProcessWithoutNullStreams;
    }
    queueMicrotask(() => padChild.stdout.write('{"ready":true}\n'));
    return padChild as unknown as ChildProcessWithoutNullStreams;
  }) as unknown as typeof spawn;

  const desktop = new LinuxGstDesktop({
    changed: () => {},
    env: {},
    helper: EXISTING_HELPER,
    python: "fake-python",
    start: fakeSpawn,
  });

  const view = await desktop.open(OPEN_OPTIONS);
  assert.ok(await view.next());
  await view.input(padState({ buttons: 1 }));
  // Flush microtask so padChild reports ready and transitions LinuxGamepads to uinput.
  await Promise.resolve();
  assert.equal(spawns, 2);

  // Portal exits unexpectedly without view.close().
  portalChild.exitCode = 1;
  portalChild.emit("close", 1, null);
  assert.equal(await view.next(), null);

  // LinuxGamepads must have ended padChild stdin immediately and escalated kill if hung.
  assert.equal(padChild.stdin.writableEnded, true);
  t.mock.timers.tick(2_000);
  assert.equal(padChild.kills.length, 1);

  padChild.exitCode = 0;
  padChild.emit("close", 0, null);
  await desktop.close();
});

test("PortalProcess guards stdout and stderr errors without crashing Node", async () => {
  const portalChild = makeFakeChild(2001);
  const fakeSpawn = (() => {
    wireReadyPortal(portalChild);
    return portalChild as unknown as ChildProcessWithoutNullStreams;
  }) as unknown as typeof spawn;

  const desktop = new LinuxGstDesktop({
    changed: () => {},
    env: {},
    helper: EXISTING_HELPER,
    python: "fake-python",
    start: fakeSpawn,
  });

  const view = await desktop.open(OPEN_OPTIONS);
  assert.ok(await view.next());

  // stderr error must not crash or kill the view.
  assert.doesNotThrow(() => portalChild.stderr.emit("error", new Error("stderr EPIPE")));
  const pending = view.next();

  // stdout error must close the view cleanly instead of throwing uncaught 'error'.
  assert.doesNotThrow(() => portalChild.stdout.emit("error", new Error("stdout ECONNRESET")));
  assert.equal(await pending, null);

  portalChild.exitCode = 1;
  portalChild.emit("close", 1, null);
  await desktop.close();
});

test("PortalProcess disarms SIGKILL timer on close or spawn error and guards throwing teardown calls", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  // 1. Spawn error (pid undefined, exitCode/signalCode null) must never invoke kill() or arm a 2s SIGKILL timer.
  {
    const child = makeFakeChild(null);
    const desktop = new LinuxGstDesktop({
      changed: () => {},
      env: {},
      helper: EXISTING_HELPER,
      python: "fake-python",
      start: (() => {
        queueMicrotask(() => child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })));
        return child as unknown as ChildProcessWithoutNullStreams;
      }) as unknown as typeof spawn,
    });
    await assert.rejects(
      desktop.open(OPEN_OPTIONS),
      (e: unknown) => e instanceof ScreenRefused && e.status === 503,
    );
    t.mock.timers.tick(5_000);
    assert.deepEqual(child.kills, []);
    await desktop.close();
  }

  // 2. Normal close followed by clean exit disarms the 2s SIGKILL timer.
  {
    const child = makeFakeChild(3001);
    const desktop = new LinuxGstDesktop({
      changed: () => {},
      env: {},
      helper: EXISTING_HELPER,
      python: "fake-python",
      start: (() => {
        wireReadyPortal(child);
        return child as unknown as ChildProcessWithoutNullStreams;
      }) as unknown as typeof spawn,
    });
    const view = await desktop.open(OPEN_OPTIONS);
    assert.ok(await view.next());
    view.close();
    child.exitCode = 0;
    child.emit("close", 0, null);
    t.mock.timers.tick(5_000);
    assert.deepEqual(child.kills, []);
    await desktop.close();
  }

  // 3. Throwing stdin.end() and throwing SIGKILL do not abort close() or crash at 2s.
  {
    const child = makeFakeChild(3002);
    child.kill = (sig) => {
      child.kills.push(sig);
      throw new Error("ESRCH");
    };
    const desktop = new LinuxGstDesktop({
      changed: () => {},
      env: {},
      helper: EXISTING_HELPER,
      python: "fake-python",
      start: (() => {
        wireReadyPortal(child);
        return child as unknown as ChildProcessWithoutNullStreams;
      }) as unknown as typeof spawn,
    });
    const view = await desktop.open(OPEN_OPTIONS);
    assert.ok(await view.next());
    const pending = view.next();
    (child.stdin as any).end = () => {
      throw new Error("ERR_STREAM_DESTROYED");
    };
    assert.doesNotThrow(() => view.close());
    assert.equal(await pending, null);
    assert.doesNotThrow(() => t.mock.timers.tick(2_000));
    assert.deepEqual(child.kills, ["SIGKILL"]);
    child.exitCode = 0;
    child.emit("close", 0, null);
    await desktop.close();
  }
});

test("LinuxGamepads handles synchronous spawn throws, stdout/stderr errors, and oversized startup output", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  // 1. Synchronous spawn throw settles unavailable cleanly instead of wedging in starting mode.
  {
    const seen: ScreenGamepad[] = [];
    const pads = new LinuxGamepads(
      async () => {},
      {},
      false,
      "fake-python",
      "fake-helper.py",
      (() => {
        throw new Error("EACCES");
      }) as unknown as typeof spawn,
    );
    pads.watch((status) => seen.push(status));
    await pads.input(padState());
    assert.ok(seen.some((s) => s.native === false && s.driver === "missing"));
    pads.close();
  }

  // 2. stderr and stdout errors do not crash Node; stdout error settles unavailable and stops child.
  {
    const child = makeFakeChild(4001);
    const seen: ScreenGamepad[] = [];
    const pads = new LinuxGamepads(
      async () => {},
      {},
      false,
      "fake-python",
      "fake-helper.py",
      (() => child as unknown as ChildProcessWithoutNullStreams) as unknown as typeof spawn,
    );
    pads.watch((status) => seen.push(status));
    await pads.input(padState());
    assert.doesNotThrow(() => child.stderr.emit("error", new Error("stderr EPIPE")));
    assert.doesNotThrow(() => child.stdout.emit("error", new Error("stdout EPIPE")));
    assert.ok(seen.some((s) => s.native === false && s.driver === "missing"));
    assert.equal(child.stdin.writableEnded, true);
    child.exitCode = 1;
    child.emit("close", 1, null);
    t.mock.timers.tick(5_000);
    assert.deepEqual(child.kills, []);
    pads.close();
  }

  // 3. Oversized startup stdout (> 4096 bytes with no newline) settles unavailable and stops the helper.
  {
    const child = makeFakeChild(4002);
    const seen: ScreenGamepad[] = [];
    const pads = new LinuxGamepads(
      async () => {},
      {},
      false,
      "fake-python",
      "fake-helper.py",
      (() => child as unknown as ChildProcessWithoutNullStreams) as unknown as typeof spawn,
    );
    pads.watch((status) => seen.push(status));
    await pads.input(padState());
    child.stdout.write(Buffer.alloc(5000, 0x61));
    assert.ok(seen.some((s) => s.native === false && s.driver === "missing"));
    assert.equal(child.stdin.writableEnded, true);
    t.mock.timers.tick(2_000);
    assert.equal(child.kills.length, 1);
    pads.close();
  }
});

test("LinuxGamepads stops child on error payload, guards throwing writes on close, and disarms kill timer on exit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  // 1. Helper reporting {"error": "..."} without exiting gets stopped instead of leaking.
  {
    const child = makeFakeChild(5001);
    const pads = new LinuxGamepads(
      async () => {},
      {},
      false,
      "fake-python",
      "fake-helper.py",
      (() => child as unknown as ChildProcessWithoutNullStreams) as unknown as typeof spawn,
    );
    await pads.input(padState());
    child.stdout.write('{"error":"permission denied"}\n');
    assert.equal(child.stdin.writableEnded, true);
    t.mock.timers.tick(2_000);
    assert.equal(child.kills.length, 1);
    pads.close();
  }

  // 2. Synchronous stdin.write and stdin.end throws during close() do not abort teardown.
  {
    const child = makeFakeChild(5002);
    child.kill = (sig) => {
      child.kills.push(sig);
      throw new Error("ESRCH");
    };
    const posted: ScreenInput[] = [];
    const pads = new LinuxGamepads(
      async (e) => void posted.push(e),
      {},
      false,
      "fake-python",
      "fake-helper.py",
      (() => child as unknown as ChildProcessWithoutNullStreams) as unknown as typeof spawn,
    );
    await pads.input(padState({ buttons: 1 }));
    child.stdout.write('{"ready":true}\n');
    await Promise.resolve();
    (child.stdin as any).write = () => {
      throw new Error("ERR_STREAM_DESTROYED");
    };
    (child.stdin as any).end = () => {
      throw new Error("ERR_STREAM_DESTROYED");
    };
    assert.doesNotThrow(() => pads.close());
    assert.doesNotThrow(() => t.mock.timers.tick(2_000));
    assert.equal(child.kills.length, 1);
  }

  // 3. Clean child exit after close() disarms the 2s fallback kill timer.
  {
    const child = makeFakeChild(5003);
    const pads = new LinuxGamepads(
      async () => {},
      {},
      false,
      "fake-python",
      "fake-helper.py",
      (() => child as unknown as ChildProcessWithoutNullStreams) as unknown as typeof spawn,
    );
    await pads.input(padState({ buttons: 1 }));
    child.stdout.write('{"ready":true}\n');
    await Promise.resolve();
    pads.close();
    child.exitCode = 0;
    child.emit("close", 0, null);
    t.mock.timers.tick(5_000);
    assert.deepEqual(child.kills, []);
  }
});
