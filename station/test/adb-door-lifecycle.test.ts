// Lifecycle, error-handling, and wire-framing tests for the grant adb door (src/adb/door.ts).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { failure, openDoor } from "../src/adb/door.ts";
import { wall } from "../src/ops/fibers.ts";

test("failure() truncates multibyte UTF-8 on codepoint boundaries so the ADB length prefix stays 4 hex digits", () => {
  // 4-byte emoji straddling byte 65535: naive Buffer.subarray(0, 0xffff).toString() turns the cut lead byte into
  // 3-byte U+FFFD, expanding byteLength to 65537 (0x10001, 5 hex digits) and corrupting the ADB FAIL frame.
  const emojiCut = failure(`${"a".repeat(65534)}😀`);
  assert.match(emojiCut, /^FAIL[0-9a-f]{4}/);
  const emojiLen = Number.parseInt(emojiCut.slice(4, 8), 16);
  const emojiBody = emojiCut.slice(8);
  assert.equal(Buffer.byteLength(emojiBody, "utf8"), emojiLen);
  assert.ok(emojiLen <= 0xffff);
  assert.equal(emojiBody, "a".repeat(65534));
  assert.ok(!emojiBody.includes("\uFFFD"));

  // 3-byte CJK character straddling byte 65535: must back off to 65533 bytes (0xfffd), not expand to 0x10000.
  const cjkCut = failure(`a${"你".repeat(21845)}`);
  const cjkLen = Number.parseInt(cjkCut.slice(4, 8), 16);
  const cjkBody = cjkCut.slice(8);
  assert.equal(cjkLen, 65533);
  assert.equal(Buffer.byteLength(cjkBody, "utf8"), 65533);
  assert.ok(!cjkBody.includes("\uFFFD"));

  // 4-byte emoji ending exactly at byte 65535 is preserved whole.
  const exactEmoji = failure(`${"a".repeat(65531)}😀b`);
  const exactLen = Number.parseInt(exactEmoji.slice(4, 8), 16);
  const exactBody = exactEmoji.slice(8);
  assert.equal(exactLen, 0xffff);
  assert.equal(exactBody, `${"a".repeat(65531)}😀`);
});

test("openDoor().close() closes pending clients and skips backend connect when admit resolves after close", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "adb-door-life-"));
  const path = join(dir, "s");
  let backendConnections = 0;
  const backend = net.createServer((c) => {
    backendConnections++;
    c.end("OKAY");
  });
  await new Promise<void>((r) => backend.listen(path, r));

  let resolveAdmit!: (why: string | null) => void;
  let markAdmitStarted!: () => void;
  const admitStarted = new Promise<void>((r) => { markAdmitStarted = r; });
  const door = await openDoor("g", path, async () => [], () => {
    markAdmitStarted();
    return new Promise<string | null>((r) => { resolveAdmit = r; });
  });

  const client = net.connect({ host: "127.0.0.1", port: door.port });
  const clientClosed = new Promise<void>((r) => client.once("close", () => r()));
  client.on("error", () => {});

  try {
    await admitStarted;
    door.close();
    resolveAdmit(null);
    await clientClosed;
    // Allow any queued backend connect microtasks to settle.
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(backendConnections, 0, "backend must never be contacted after door.close()");
  } finally {
    client.destroy();
    door.close();
    backend.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("openDoor().close() tears down active relayed client and backend sockets", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "adb-door-life-"));
  const path = join(dir, "s");
  let resolveBackendClosed!: () => void;
  const backendClosed = new Promise<void>((r) => { resolveBackendClosed = r; });
  const backend = net.createServer((c) => {
    c.on("data", (buf) => {
      if (buf.toString() === "PING") c.write("READY");
    });
    c.once("close", () => resolveBackendClosed());
    c.on("error", () => {});
  });
  await new Promise<void>((r) => backend.listen(path, r));

  const door = await openDoor("g", path, async () => [], async () => null);
  const client = net.connect({ host: "127.0.0.1", port: door.port });
  const clientClosed = new Promise<void>((r) => client.once("close", () => r()));
  client.on("error", () => {});

  try {
    await new Promise<void>((resolve, reject) => {
      client.once("connect", () => client.write("PING"));
      client.on("data", (buf) => {
        if (buf.toString() === "READY") resolve();
        else reject(new Error(`unexpected reply: ${buf.toString()}`));
      });
      client.once("error", reject);
    });

    door.close();
    await Promise.all([clientClosed, backendClosed]);
  } finally {
    client.destroy();
    door.close();
    backend.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("openDoor() destroys the backend socket and skips refuse timer when client closes mid-connect", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "adb-door-life-"));
  const path = join(dir, "s");

  class FakeBackendSocket extends EventEmitter {
    destroyed = false;
    destroy() {
      if (this.destroyed) return this;
      this.destroyed = true;
      this.emit("close");
      return this;
    }
    pipe<T>(dest: T): T { return dest; }
  }

  let fakeBackend: FakeBackendSocket | null = null;
  let markConnecting!: () => void;
  const connecting = new Promise<void>((r) => { markConnecting = r; });

  const realConnect = net.connect.bind(net);
  t.mock.method(net, "connect", ((...args: unknown[]) => {
    const first = args[0] as { path?: string } | undefined;
    if (first && typeof first === "object" && first.path === path) {
      fakeBackend = new FakeBackendSocket();
      markConnecting();
      return fakeBackend as unknown as net.Socket;
    }
    return (realConnect as (...a: unknown[]) => net.Socket)(...args);
  }) as typeof net.connect);

  let acceptedSocket: net.Socket | null = null;
  let serverSideClosed!: () => void;
  const acceptedClosed = new Promise<void>((r) => { serverSideClosed = r; });
  const realCreateServer = net.createServer.bind(net);
  t.mock.method(net, "createServer", ((...args: unknown[]) => {
    const srv = (realCreateServer as (...a: unknown[]) => net.Server)(...args);
    srv.on("connection", (sock) => {
      acceptedSocket = sock;
      sock.once("close", () => serverSideClosed());
    });
    return srv;
  }) as typeof net.createServer);

  let scheduledRefuseTimers = 0;
  const realAfter = wall.after.bind(wall);
  t.mock.method(wall, "after", ((ms: number, fn: () => void) => {
    scheduledRefuseTimers++;
    return realAfter(ms, fn);
  }) as typeof wall.after);

  const door = await openDoor("g", path, async () => [], async () => null);
  const client = realConnect({ host: "127.0.0.1", port: door.port });
  client.on("error", () => {});

  try {
    await connecting;
    assert.ok(fakeBackend !== null);
    assert.ok(acceptedSocket !== null);
    // Client drops while net.connect(socketPath) is still pending.
    client.destroy();
    (acceptedSocket as net.Socket).destroy();
    await acceptedClosed;

    // Backend must be destroyed immediately when the client closes (not leaked until/after connect).
    assert.equal((fakeBackend as FakeBackendSocket).destroyed, true, "backend socket must be destroyed when client closes mid-connect");
    // Late error after client disconnect must not schedule a leaked refuse() timer.
    (fakeBackend as FakeBackendSocket).emit("error", new Error("ENOENT"));
    assert.equal(scheduledRefuseTimers, 0, "refuse() must not schedule a timer for an already-destroyed client socket");
  } finally {
    client.destroy();
    door.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("openDoor() keeps an error listener on the listening server after startup", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "adb-door-life-"));
  let captured: net.Server | null = null;
  const realCreateServer = net.createServer.bind(net);
  t.mock.method(net, "createServer", ((...args: unknown[]) => {
    captured = (realCreateServer as (...a: unknown[]) => net.Server)(...args);
    return captured;
  }) as typeof net.createServer);

  const door = await openDoor("g", join(dir, "s"), async () => [], async () => null);
  try {
    assert.ok(captured !== null);
    assert.ok((captured as net.Server).listenerCount("error") >= 1, "listening door server must keep an error listener");
    assert.doesNotThrow(() => (captured as net.Server).emit("error", Object.assign(new Error("EMFILE"), { code: "EMFILE" })));
  } finally {
    door.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
