// Regression tests for HTTP device stream abort/truncation cleanup across:
// - memory-socket.ts (`readJsonBody`)
// - airplay/server.ts (`AirPlayControlServer` POST /stream-audio, `sendAirPlayAction`, `sendAirPlayAudio`)
// - android-tv/server.ts (`sendAndroidTvAction`, `fetchAndroidTvScreenshot`)
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { type AddressInfo, createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AirPlayControlServer, sendAirPlayAction, sendAirPlayAudio } from "../src/devices/airplay/server.ts";
import type { AirPlayCredentialStore } from "../src/devices/airplay/credentials.ts";
import type { AirPlayAdapter } from "../src/devices/airplay/types.ts";
import { fetchAndroidTvScreenshot, sendAndroidTvAction } from "../src/devices/android-tv/server.ts";
import { readIncomingText, readJsonBody, streamIncomingToFile } from "../src/devices/memory-socket.ts";

function fakeIncomingMessage(): IncomingMessage & {
  complete: boolean;
  aborted: boolean;
  destroyed: boolean;
  destroy: (err?: Error) => IncomingMessage;
} {
  const ee = new EventEmitter();
  const req = Object.assign(ee, {
    complete: false,
    aborted: false,
    destroyed: false,
    destroy(this: EventEmitter & { destroyed: boolean }, err?: Error) {
      this.destroyed = true;
      if (err) this.emit("error", err);
      this.emit("close");
      return this as unknown as IncomingMessage;
    },
  });
  return req as unknown as IncomingMessage & {
    complete: boolean;
    aborted: boolean;
    destroyed: boolean;
    destroy: (err?: Error) => IncomingMessage;
  };
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function openFdCount(): number | null {
  if (process.platform === "win32") return null;
  const dir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  return existsSync(dir) ? readdirSync(dir).length : null;
}

test("readJsonBody rejects immediately on mid-stream aborted/close without error", async () => {
  // Case 1: aborted + close with complete === false, no error event
  const req1 = fakeIncomingMessage();
  let settled1 = false;
  const p1 = readJsonBody(req1);
  p1.then(() => { settled1 = true; }, () => { settled1 = true; });
  req1.emit("data", Buffer.from('{"action":"status"'));
  req1.aborted = true;
  req1.emit("aborted");
  req1.emit("close");
  await nextTurn();
  assert.equal(settled1, true, "readJsonBody must reject on aborted+close instead of hanging");
  await assert.rejects(p1, /abort/i);

  // Case 2: close alone with complete === false (no aborted or error event)
  const req2 = fakeIncomingMessage();
  let settled2 = false;
  const p2 = readJsonBody(req2);
  p2.then(() => { settled2 = true; }, () => { settled2 = true; });
  req2.emit("data", Buffer.from('{"action":'));
  req2.emit("close");
  await nextTurn();
  assert.equal(settled2, true, "readJsonBody must reject on premature close instead of hanging");
  await assert.rejects(p2, /abort/i);

  // Case 3: normal completion followed by close resolves cleanly
  const req3 = fakeIncomingMessage();
  const p3 = readJsonBody(req3);
  req3.emit("data", Buffer.from('{"action":"status"}'));
  req3.complete = true;
  req3.emit("end");
  req3.emit("close");
  assert.deepEqual(await p3, { action: "status" });
});

test("fetchAndroidTvScreenshot closes WriteStream and unlinks partial PNG before rejecting on signal abort or mid-stream drop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-atv-abort-"));
  const sockets = new Set<Socket>();
  let mode: "hold" | "drop" | "truncated_err" = "hold";

  const srv = createTcpServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.once("data", () => {
      if (mode === "hold") {
        sock.write(
          "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 50000\r\nX-Image-Width: 100\r\nX-Image-Height: 100\r\n\r\n" +
            "P".repeat(2048),
        );
      } else if (mode === "drop") {
        sock.end(
          "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 50000\r\nX-Image-Width: 100\r\nX-Image-Height: 100\r\n\r\n" +
            "P".repeat(2048),
        );
      } else {
        sock.end(
          "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{\"ok\":false",
        );
      }
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;

  try {
    // 1. Caller aborts via AbortSignal mid-PNG stream -> file must already be unlinked when promise rejects
    mode = "hold";
    const dest1 = join(dir, "aborted.png");
    const ac = new AbortController();
    const p1 = fetchAndroidTvScreenshot(port, dest1, ac.signal);
    while (!existsSync(dest1) || statSync(dest1).size === 0) {
      await nextTurn();
    }
    ac.abort();
    await assert.rejects(p1);
    assert.equal(existsSync(dest1), false, "partial screenshot must be unlinked before rejection settles on AbortSignal");

    // 2. Tunnel/server drops mid-PNG stream -> file must already be unlinked when promise rejects
    mode = "drop";
    const dest2 = join(dir, "dropped.png");
    await assert.rejects(fetchAndroidTvScreenshot(port, dest2));
    assert.equal(existsSync(dest2), false, "partial screenshot must be unlinked before rejection settles on mid-stream drop");

    // 3. Truncated non-PNG error reply rejects cleanly instead of hanging
    mode = "truncated_err";
    const dest3 = join(dir, "err.png");
    await assert.rejects(fetchAndroidTvScreenshot(port, dest3));
    assert.equal(existsSync(dest3), false);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sendAirPlayAudio destroys createReadStream and closes FD on abort and early server error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-ap-fd-"));
  const audioPath = join(dir, "large.mp3");
  writeFileSync(audioPath, Buffer.alloc(4 * 1024 * 1024, 0x41));

  const sockets = new Set<Socket>();
  let mode: "pause" | "early413" = "pause";
  const srv = createTcpServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    if (mode === "pause") {
      sock.pause();
    } else {
      sock.once("data", () => {
        const body = JSON.stringify({ ok: false, error: { code: "payload_too_large", message: "too big" } });
        sock.end(
          `HTTP/1.1 413 Payload Too Large\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      });
    }
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;

  try {
    const N = 12;
    const beforeAbort = openFdCount();
    mode = "pause";
    for (let i = 0; i < N; i++) {
      const ac = new AbortController();
      const connected = new Promise<Socket>((resolve) => srv.once("connection", resolve));
      const p = sendAirPlayAudio(port, audioPath, ac.signal);
      const serverSock = await connected;
      ac.abort();
      await assert.rejects(p);
      serverSock.destroy();
      await new Promise<void>((resolve) => (serverSock.closed ? resolve() : serverSock.once("close", resolve)));
    }
    if (beforeAbort !== null) {
      const afterAbort = openFdCount()!;
      assert.ok(
        afterAbort - beforeAbort < 4,
        `sendAirPlayAudio leaked file descriptors across ${N} aborted uploads (before=${beforeAbort}, after=${afterAbort})`,
      );
    }

    const before413 = openFdCount();
    mode = "early413";
    for (let i = 0; i < N; i++) {
      await assert.rejects(sendAirPlayAudio(port, audioPath), /too big/);
    }
    if (before413 !== null) {
      const after413 = openFdCount()!;
      assert.ok(
        after413 - before413 < 4,
        `sendAirPlayAudio leaked file descriptors across ${N} early 413 replies (before=${before413}, after=${after413})`,
      );
    }
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AirPlayControlServer POST /stream-audio cleans up temp file and never invokes adapter on mid-upload disconnect", async () => {
  let controlCalls = 0;
  const fakeAdapter = {
    async control() {
      controlCalls++;
      return { ok: true };
    },
  } as unknown as AirPlayAdapter;
  const fakeCreds = {
    async get() {
      return null;
    },
  } as unknown as AirPlayCredentialStore;

  const server = new AirPlayControlServer(fakeAdapter, fakeCreds);
  const tag = `t${process.pid.toString(36)}x`.slice(0, 8);
  const findTemps = () =>
    readdirSync(tmpdir()).filter((f) => f.startsWith("stillfail-airplay-") && f.endsWith(`.${tag}`));

  try {
    const client = server.open({ id: "d1", ws: "w1", target: "AA:BB:CC:DD:EE:FF", name: "Living Room" });
    client.resume();
    client.write(
      `POST /stream-audio HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100000\r\nX-Filename: clip.${tag}\r\n\r\n` +
        "A".repeat(4096),
    );
    while (findTemps().length === 0) {
      await nextTurn();
    }
    client.destroy();
    while (findTemps().length > 0) {
      await nextTurn();
    }
    assert.deepEqual(findTemps(), [], "aborted POST /stream-audio temp file must be removed");
    assert.equal(controlCalls, 0, "adapter.control must not run for an aborted audio upload");
  } finally {
    server.close();
    for (const f of findTemps()) rmSync(join(tmpdir(), f), { force: true });
  }
});

test("sendAirPlayAction and sendAndroidTvAction reject truncated JSON responses cleanly", async () => {
  const srv = createTcpServer((sock) => {
    sock.once("data", () => {
      sock.end("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 200\r\n\r\n{\"ok\":true,\"result\":");
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;

  try {
    await assert.rejects(sendAirPlayAction(port, "status"));
    await assert.rejects(sendAndroidTvAction(port, "status"));
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("readIncomingText rejects on aborted/premature close without error and resolves complete responses", async () => {
  const res1 = fakeIncomingMessage();
  let settled1 = false;
  const p1 = readIncomingText(res1, "tunnel aborted");
  p1.then(() => { settled1 = true; }, () => { settled1 = true; });
  res1.emit("data", Buffer.from('{"ok":true'));
  res1.aborted = true;
  res1.emit("aborted");
  res1.emit("close");
  await nextTurn();
  assert.equal(settled1, true);
  await assert.rejects(p1, /tunnel aborted/);

  const res2 = fakeIncomingMessage();
  let settled2 = false;
  const p2 = readIncomingText(res2, "tunnel closed");
  p2.then(() => { settled2 = true; }, () => { settled2 = true; });
  res2.emit("close");
  await nextTurn();
  assert.equal(settled2, true);
  await assert.rejects(p2, /tunnel closed/);

  const res3 = fakeIncomingMessage();
  res3.aborted = true;
  await assert.rejects(readIncomingText(res3, "already aborted"), /already aborted/);

  const res4 = fakeIncomingMessage();
  const p4 = readIncomingText(res4, "unused");
  res4.emit("data", Buffer.from("hello "));
  res4.emit("data", Buffer.from("world"));
  res4.complete = true;
  res4.emit("end");
  res4.emit("close");
  assert.equal(await p4, "hello world");
});

test("streamIncomingToFile closes WriteStream and unlinks partial file on abort, close, and size overflow", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-stream-file-"));
  try {
    // 1. Mid-stream aborted + close without error
    const dest1 = join(dir, "aborted.bin");
    const src1 = fakeIncomingMessage();
    const p1 = streamIncomingToFile(src1, dest1, {
      maxBytes: 1024,
      onTooLarge: () => new Error("too large"),
      abortMessage: "upload aborted",
    });
    src1.emit("data", Buffer.from("partial-bytes"));
    while (!existsSync(dest1)) await nextTurn();
    src1.aborted = true;
    src1.emit("aborted");
    src1.emit("close");
    await assert.rejects(p1, /upload aborted/);
    assert.equal(existsSync(dest1), false, "aborted partial file must be unlinked before rejection");

    // 2. Premature close alone (complete === false, no aborted/error)
    const dest2 = join(dir, "closed.bin");
    const src2 = fakeIncomingMessage();
    const p2 = streamIncomingToFile(src2, dest2, {
      maxBytes: 1024,
      onTooLarge: () => new Error("too large"),
      abortMessage: "stream cut",
    });
    src2.emit("data", Buffer.from("half"));
    while (!existsSync(dest2)) await nextTurn();
    src2.emit("close");
    await assert.rejects(p2, /stream cut/);
    assert.equal(existsSync(dest2), false, "closed partial file must be unlinked before rejection");

    // 3. Size overflow destroys source and unlinks file before rejection
    const dest3 = join(dir, "overflow.bin");
    const src3 = fakeIncomingMessage();
    const p3 = streamIncomingToFile(src3, dest3, {
      maxBytes: 4,
      onTooLarge: () => new Error("limit exceeded"),
      abortMessage: "upload aborted",
    });
    src3.emit("data", Buffer.from("12345"));
    await assert.rejects(p3, /limit exceeded/);
    assert.equal(src3.destroyed, true);
    assert.equal(existsSync(dest3), false, "oversized file must be unlinked before rejection");

    // 4. Pre-aborted source rejects without creating file
    const dest4 = join(dir, "pre-aborted.bin");
    const src4 = fakeIncomingMessage();
    src4.aborted = true;
    await assert.rejects(
      streamIncomingToFile(src4, dest4, {
        maxBytes: 1024,
        onTooLarge: () => new Error("too large"),
        abortMessage: "already aborted",
      }),
      /already aborted/,
    );
    assert.equal(existsSync(dest4), false);

    // 5. Normal completion writes full bytes and closes file
    const dest5 = join(dir, "ok.bin");
    const src5 = fakeIncomingMessage();
    const p5 = streamIncomingToFile(src5, dest5, {
      maxBytes: 1024,
      onTooLarge: () => new Error("too large"),
      abortMessage: "upload aborted",
    });
    src5.emit("data", Buffer.from("abc"));
    src5.emit("data", Buffer.from("defgh"));
    src5.complete = true;
    src5.emit("end");
    src5.emit("close");
    assert.equal(await p5, 8);
    assert.equal(statSync(dest5).size, 8);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
