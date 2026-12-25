import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { HelperView, TO_HELPER, helperMessage } from "../src/screens/desktop.ts";
import { ScreenRefused } from "../src/screens/hub.ts";
import { LinuxNativeDesktop } from "../src/screens/linux-native.ts";
import { MacInput } from "../src/screens/mac-input.ts";
import { WindowsDesktop, childPipe } from "../src/screens/win-desktop.ts";

function makePipe(options: { writeThrows?: () => boolean; destroyThrows?: () => boolean } = {}) {
  const ee = new EventEmitter();
  const written: Buffer[] = [];
  let destroyed = 0;
  return {
    write(data: Buffer) {
      if (options.writeThrows?.()) throw new Error("EPIPE");
      written.push(data);
    },
    destroy() {
      destroyed++;
      if (options.destroyThrows?.()) throw new Error("EBADF");
    },
    on(ev: string, fn: (...args: any[]) => void) {
      ee.on(ev, fn);
    },
    emitData(buf: Buffer) {
      ee.emit("data", buf);
    },
    written,
    get destroyed() {
      return destroyed;
    },
  };
}

function makeFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: () => boolean;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => true;
  return child;
}

test("HelperView.close completes teardown when release write or socket.destroy throws", async () => {
  // 1. Release input write throws synchronously during close().
  {
    const pipe = makePipe({ writeThrows: () => true });
    let gone = 0;
    const input = { ops: () => [], release: () => [{ op: "key", code: 0, down: false }] };
    const view = new HelperView("h264", pipe, () => gone++, input, "Test", true);
    pipe.emitData(helperMessage(1, Buffer.from(JSON.stringify({ width: 1280, height: 720, audio: true }))));
    await view.ready;

    assert.doesNotThrow(() => view.close());
    await view.ended;
    assert.equal(pipe.destroyed, 1);
    assert.equal(gone, 1);

    // Idempotent on second close.
    assert.doesNotThrow(() => view.close());
    assert.equal(gone, 1);
  }

  // 2. socket.destroy() throws synchronously during close().
  {
    let failWrite = false;
    let failDestroy = false;
    const pipe = makePipe({ writeThrows: () => failWrite, destroyThrows: () => failDestroy });
    let gone = 0;
    const view = new HelperView("h264", pipe, () => gone++, new MacInput(), "Test", true);
    pipe.emitData(helperMessage(1, Buffer.from(JSON.stringify({ width: 1280, height: 720, audio: true }))));
    await view.ready;

    const pendingFrame = view.next();
    const pendingAudio = view.nextAudio();

    failWrite = true;
    failDestroy = true;
    assert.doesNotThrow(() => view.close());

    assert.equal(await pendingFrame, null);
    assert.equal(await pendingAudio, null);
    await view.ended;
    assert.equal(pipe.destroyed, 1);
    assert.equal(gone, 1);
  }
});

test("HelperView.#send catches synchronous socket.write throws without poisoning next or nextAudio", async () => {
  {
    let failWrite = false;
    const pipe = makePipe({ writeThrows: () => failWrite });
    let gone = 0;
    const view = new HelperView("h264", pipe, () => gone++, new MacInput(), "Test", true);
    pipe.emitData(helperMessage(1, Buffer.from(JSON.stringify({ width: 640, height: 360, audio: true }))));
    await view.ready;

    failWrite = true;
    assert.equal(await view.next(), null);
    await view.ended;
    assert.equal(pipe.destroyed, 1);
    assert.equal(gone, 1);
  }

  {
    let failWrite = false;
    const pipe = makePipe({ writeThrows: () => failWrite });
    let gone = 0;
    const view = new HelperView("h264", pipe, () => gone++, new MacInput(), "Test", true);
    pipe.emitData(helperMessage(1, Buffer.from(JSON.stringify({ width: 640, height: 360, audio: true }))));
    await view.ready;

    failWrite = true;
    assert.equal(await view.nextAudio(), null);
    assert.equal(await view.nextAudio(), null);
    await view.ended;
    assert.equal(pipe.destroyed, 1);
    assert.equal(gone, 1);
  }
});

test("HelperView.rate and HelperView.bounds ignore non-finite values instead of sending corrupt frames", async () => {
  const pipe = makePipe();
  const view = new HelperView("h264", pipe, () => {});
  pipe.emitData(helperMessage(1, Buffer.from(JSON.stringify({ width: 1280, height: 720 }))));
  await view.ready;

  assert.doesNotThrow(() => view.rate(Number.NaN));
  assert.doesNotThrow(() => view.rate(Number.POSITIVE_INFINITY));
  assert.doesNotThrow(() => view.rate(Number.NEGATIVE_INFINITY));
  assert.doesNotThrow(() => view.bounds(Number.NaN, 720));
  assert.doesNotThrow(() => view.bounds(1280, Number.POSITIVE_INFINITY));
  assert.equal(pipe.written.length, 0);

  view.rate(2_000_000);
  view.bounds(1280, 720);
  assert.equal(pipe.written.length, 2);
  assert.equal(pipe.written[0]![0], TO_HELPER.rate);
  assert.equal(pipe.written[0]!.readUInt32BE(5), 2_000_000);
  assert.equal(pipe.written[1]![0], TO_HELPER.bounds);
  assert.deepEqual(JSON.parse(pipe.written[1]!.subarray(5).toString("utf8")), { maxWidth: 1280, maxHeight: 720 });
  view.close();
});

test("HelperView closes cleanly on invalid-dimension or oversized case 2 config frames", async () => {
  const badConfigs: Buffer[] = [
    (() => {
      const b = Buffer.alloc(8);
      b.writeUInt32BE(0, 0);
      b.writeUInt32BE(720, 4);
      return b;
    })(),
    (() => {
      const b = Buffer.alloc(8);
      b.writeUInt32BE(20_000, 0);
      b.writeUInt32BE(1080, 4);
      return b;
    })(),
    (() => {
      const b = Buffer.alloc(65_537);
      b.writeUInt32BE(1280, 0);
      b.writeUInt32BE(720, 4);
      return b;
    })(),
  ];

  for (const cfg of badConfigs) {
    const pipe = makePipe();
    let gone = 0;
    const view = new HelperView("h264", pipe, () => gone++);
    pipe.emitData(helperMessage(1, Buffer.from(JSON.stringify({ width: 1280, height: 720 }))));
    await view.ready;
    const pending = view.next();
    pipe.emitData(helperMessage(2, cfg));
    assert.equal(await pending, null);
    assert.equal(pipe.destroyed, 1);
    assert.equal(gone, 1);
  }
});

test("childPipe handles stdout error, disarms kill timer on close or spawn error, and guards throwing streams", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  // 1. child.stdout error emits pipe close cleanly instead of crashing Node, and never schedules kill.
  {
    const child = makeFakeChild();
    let kills = 0;
    child.kill = () => {
      kills++;
      return true;
    };
    const pipe = childPipe(child as unknown as ChildProcess);
    let closes = 0;
    pipe.on("close", () => {
      closes++;
      pipe.destroy();
    });
    assert.doesNotThrow(() => child.stdout.emit("error", new Error("EPIPE")));
    assert.equal(closes, 1);
    t.mock.timers.tick(5_000);
    assert.equal(kills, 0);
  }

  // 2. Spawn error leaves exitCode/signalCode null; HelperView-style destroy() on close must not call kill() 2s later.
  {
    const child = makeFakeChild();
    let kills = 0;
    child.kill = () => {
      kills++;
      return true;
    };
    const pipe = childPipe(child as unknown as ChildProcess);
    let closes = 0;
    pipe.on("close", () => {
      closes++;
      pipe.destroy();
    });
    child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    assert.equal(closes, 1);
    t.mock.timers.tick(5_000);
    assert.equal(kills, 0);
  }

  // 3. Clean child exit after destroy() disarms the 2s kill timer; repeated destroy() is idempotent.
  {
    const child = makeFakeChild();
    let kills = 0;
    child.kill = () => {
      kills++;
      return true;
    };
    const pipe = childPipe(child as unknown as ChildProcess);
    pipe.destroy();
    pipe.destroy();
    child.exitCode = 0;
    child.emit("close", 0, null);
    t.mock.timers.tick(5_000);
    assert.equal(kills, 0);
  }

  // 4. Hung child after destroy() triggers kill() once at 2s; throwing kill() does not crash.
  {
    const child = makeFakeChild();
    let kills = 0;
    child.kill = () => {
      kills++;
      throw new Error("ESRCH");
    };
    const pipe = childPipe(child as unknown as ChildProcess);
    pipe.destroy();
    pipe.destroy();
    assert.doesNotThrow(() => t.mock.timers.tick(2_000));
    assert.equal(kills, 1);
  }

  // 5. Synchronous throw from stdin.write closes pipe cleanly; throwing stdin.end does not abort destroy().
  {
    const child = makeFakeChild();
    let kills = 0;
    child.kill = () => {
      kills++;
      return true;
    };
    (child.stdin as any).write = () => {
      throw new Error("ERR_STREAM_DESTROYED");
    };
    (child.stdin as any).end = () => {
      throw new Error("ERR_STREAM_DESTROYED");
    };
    const pipe = childPipe(child as unknown as ChildProcess);
    let closes = 0;
    pipe.on("close", () => closes++);
    assert.equal(pipe.write(Buffer.from("hi")), false);
    assert.equal(closes, 1);
    assert.doesNotThrow(() => pipe.destroy());
    t.mock.timers.tick(2_000);
    assert.equal(kills, 0);
  }
});

test("WindowsDesktop and LinuxNativeDesktop guard probe stdin/stdout errors and close view if initial write throws", async () => {
  // 1. WindowsDesktop.#ask handles stdin EPIPE during end() and stdout error without crashing Node.
  {
    let call = 0;
    const desktop = new WindowsDesktop({
      binary: "stillfail-screen.exe",
      changed: () => {},
      start: () => {
        const child = makeFakeChild();
        call++;
        if (call === 1) {
          const origEnd = child.stdin.end.bind(child.stdin);
          (child.stdin as any).end = () => {
            child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
            return origEnd();
          };
          queueMicrotask(() => {
            child.stdout.write(JSON.stringify({ display: { width: 1920, height: 1080 }, capture: true }) + "\n");
            child.stdout.end();
            child.exitCode = 0;
            child.emit("close", 0, null);
          });
        } else {
          queueMicrotask(() => {
            child.stdout.emit("error", new Error("read ECONNRESET"));
          });
        }
        return child as unknown as ChildProcess;
      },
    });
    await desktop.refresh(true);
    assert.deepEqual(desktop.size(), { width: 1920, height: 1080 });
    await desktop.refresh(true);
    await desktop.close();
  }

  // 2. WindowsDesktop.#start closes HelperView (ending stdin) when initial stdin.write throws synchronously.
  {
    let ended = false;
    let call = 0;
    const desktop = new WindowsDesktop({
      binary: "stillfail-screen.exe",
      changed: () => {},
      start: (_bin, args) => {
        const child = makeFakeChild();
        call++;
        if (args[0] === "status") {
          queueMicrotask(() => {
            child.stdout.write(JSON.stringify({ display: { width: 1920, height: 1080 }, capture: true }) + "\n");
            child.stdout.end();
            child.exitCode = 0;
            child.emit("close", 0, null);
          });
        } else {
          (child.stdin as any).write = () => {
            throw new Error("EPIPE on start");
          };
          (child.stdin as any).end = () => {
            ended = true;
            return child.stdin;
          };
        }
        return child as unknown as ChildProcess;
      },
    });
    await assert.rejects(
      desktop.open({ maxWidth: 1280, maxHeight: 720, codecs: ["h264"] }),
      (e: unknown) => e instanceof ScreenRefused && e.status === 503 && /EPIPE on start/.test(e.message),
    );
    assert.equal(call, 2);
    assert.equal(ended, true);
    await desktop.close();
  }

  // 3. LinuxNativeDesktop.#askStatus handles stdin EPIPE / stdout error and #start closes view on write throw.
  {
    let statusCalls = 0;
    let viewStdinEnded = false;
    const desktop = new LinuxNativeDesktop({
      binary: "/fake/stillfail-screen-linux",
      env: { DISPLAY: ":99" },
      changed: () => {},
      start: (_bin, args) => {
        const child = makeFakeChild();
        if (args[0] === "status") {
          statusCalls++;
          if (statusCalls === 1) {
            const origEnd = child.stdin.end.bind(child.stdin);
            (child.stdin as any).end = () => {
              child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
              return origEnd();
            };
            queueMicrotask(() => {
              child.stdout.write(
                JSON.stringify({ ok: true, backend: "x11", display: { id: 0, width: 1920, height: 1080 }, capture: true, codecs: ["h264", "jpeg"] }) + "\n",
              );
              child.stdout.end();
              child.exitCode = 0;
              child.emit("close", 0, null);
            });
          } else {
            queueMicrotask(() => {
              child.stdout.emit("error", new Error("read ECONNRESET"));
            });
          }
        } else {
          (child.stdin as any).write = () => {
            throw new Error("EPIPE on linux view start");
          };
          (child.stdin as any).end = () => {
            viewStdinEnded = true;
            return child.stdin;
          };
        }
        return child as unknown as ChildProcess;
      },
    });
    await desktop.refresh(true);
    assert.equal(desktop.available(), true);
    await assert.rejects(
      desktop.open({ maxWidth: 1280, maxHeight: 720, codecs: ["h264"] }),
      (e: unknown) => e instanceof ScreenRefused && e.status === 503 && /EPIPE on linux view start/.test(e.message),
    );
    assert.equal(viewStdinEnded, true);
    await desktop.refresh(true);
    assert.equal(desktop.available(), false);
    await desktop.close();
  }
});
