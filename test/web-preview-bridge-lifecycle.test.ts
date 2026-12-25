import { test } from "node:test";
import assert from "node:assert/strict";
import { PreviewCache } from "../web/src/previewCache.ts";
import { bridge, type Answer, type Asked } from "../web/src/previewBridge.ts";

const asked = (extra: Partial<Asked> = {}): Asked => ({
  id: 1,
  method: "GET",
  path: "/app.js",
  headers: [],
  body: null,
  ...extra,
});

const answer = (extra: Partial<Answer> = {}): Answer => ({
  status: 200,
  headers: [["content-type", "text/javascript"], ["cache-control", "max-age=60"], ["etag", '"v1"']],
  body: new TextEncoder().encode("export default 1"),
  ...extra,
});

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("duplicate socket sid aborts prior socket, suppresses stale events, and keeps replacement alive", async (t) => {
  const { port1, port2 } = new MessageChannel();
  const sockets: {
    signal: AbortSignal;
    progress: (value: unknown, bytes?: Uint8Array) => void;
    finish: (value: { value: unknown }) => void;
  }[] = [];
  const sends: { socket: string; text: string | undefined }[] = [];
  const firstOpened = Promise.withResolvers<void>();
  const secondOpened = Promise.withResolvers<void>();
  const sendSeen = Promise.withResolvers<void>();

  const stop = bridge(port1, {
    station: "s",
    service: 3000,
    streams: true,
    call: (name, params, _bytes, progress, signal) => {
      if (name === "preview.socket") {
        assert.ok(signal && progress);
        const deferred = Promise.withResolvers<{ value: unknown }>();
        sockets.push({ signal, progress, finish: deferred.resolve });
        if (sockets.length === 1) firstOpened.resolve();
        if (sockets.length === 2) secondOpened.resolve();
        return deferred.promise;
      }
      if (name === "preview.socket.send") {
        const p = params as { socket: string; text?: string };
        sends.push({ socket: p.socket, text: p.text });
        sendSeen.resolve();
        return Promise.resolve({ value: null });
      }
      throw new Error(`unexpected call ${name}`);
    },
  });
  const received: unknown[] = [];
  port2.onmessage = ({ data }) => received.push(data);
  t.after(() => {
    for (const s of sockets) s.finish({ value: { code: 1000, reason: "" } });
    stop();
    port2.close();
  });

  port2.postMessage({ type: "socket", sid: "s1", path: "/ws", protocols: [] });
  await firstOpened.promise;
  port2.postMessage({ type: "socket", sid: "s1", path: "/ws", protocols: [] });
  await secondOpened.promise;

  assert.equal(sockets[0]!.signal.aborted, true, "replaced socket must be aborted");
  assert.equal(sockets[1]!.signal.aborted, false, "replacement socket must stay active");

  // Emit late progress and settle the aborted socket.
  sockets[0]!.progress({ text: "stale-msg" });
  sockets[0]!.finish({ value: { code: 1000, reason: "stale-close" } });
  await flush();

  assert.deepEqual(received, [], "aborted socket must not emit stale messages or close");

  // Replacement socket must still remain registered in `running` and accept sends.
  port2.postMessage({ type: "socket-send", sid: "s1", text: "live-msg" });
  await Promise.race([sendSeen.promise, flush()]);
  assert.deepEqual(sends, [{ socket: "s1", text: "live-msg" }]);

  stop();
  assert.equal(sockets[1]!.signal.aborted, true, "bridge stop must abort replacement socket");
});

test("aborted socket suppresses late progress and close messages on an open bridge", async (t) => {
  const { port1, port2 } = new MessageChannel();
  const opened = Promise.withResolvers<{
    signal: AbortSignal;
    progress: (value: unknown, bytes?: Uint8Array) => void;
    reject: (err: Error) => void;
  }>();
  const closeFailed = Promise.withResolvers<void>();

  const stop = bridge(port1, {
    station: "s",
    service: 3000,
    streams: true,
    call: (name, _params, _bytes, progress, signal) => {
      if (name === "preview.socket") {
        assert.ok(signal && progress);
        const deferred = Promise.withResolvers<{ value: unknown }>();
        opened.resolve({ signal, progress, reject: deferred.reject });
        return deferred.promise;
      }
      if (name === "preview.socket.send") {
        queueMicrotask(() => closeFailed.resolve());
        return Promise.reject(new Error("station offline"));
      }
      throw new Error(`unexpected call ${name}`);
    },
  });
  const received: unknown[] = [];
  port2.onmessage = ({ data }) => received.push(data);
  t.after(() => {
    stop();
    port2.close();
  });

  port2.postMessage({ type: "socket", sid: "s2", path: "/ws", protocols: [] });
  const sock = await opened.promise;

  // Trigger close-send failure, which aborts the socket while the port stays open.
  port2.postMessage({ type: "socket-send", sid: "s2", close: [1000, "bye"] });
  await closeFailed.promise;
  await flush();
  assert.equal(sock.signal.aborted, true);

  sock.progress({ open: { protocol: "late" } });
  sock.progress({ text: "late-text" });
  sock.reject(new Error("aborted"));
  await flush();

  assert.deepEqual(received, [], "aborted socket must not emit late open/message/close events");
});

test("duplicate streamed request id aborts prior call and keeps replacement cancellable", async (t) => {
  const { port1, port2 } = new MessageChannel();
  const calls: { signal: AbortSignal; resolve: (v: { value: unknown }) => void }[] = [];
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();

  const stop = bridge(port1, {
    station: "s",
    service: 3000,
    streams: true,
    call: (_name, _params, _bytes, _progress, signal) => {
      assert.ok(signal);
      const d = Promise.withResolvers<{ value: unknown }>();
      calls.push({ signal, resolve: d.resolve });
      if (calls.length === 1) first.resolve();
      if (calls.length === 2) second.resolve();
      return d.promise;
    },
  });
  t.after(() => {
    for (const c of calls) c.resolve({ value: null });
    stop();
    port2.close();
  });

  port2.postMessage(asked({ id: 7, path: "/first.js" }));
  await first.promise;
  port2.postMessage(asked({ id: 7, path: "/second.js" }));
  await second.promise;

  assert.equal(calls[0]!.signal.aborted, true, "replaced streamed request must be aborted");
  assert.equal(calls[1]!.signal.aborted, false);

  // Settle the replaced call; its finally must not remove the live replacement from running.
  calls[0]!.resolve({ value: null });
  await flush();

  port2.postMessage({ type: "cancel", id: 7 });
  await flush();
  assert.equal(calls[1]!.signal.aborted, true, "cancel must still abort the replacement request");
});

test("whole() requests support cancel abort and do not detach shared backing buffers on transfer", async (t) => {
  // 1. Non-streaming cancel aborts the in-flight core call.
  const ch1 = new MessageChannel();
  const started = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<{ value: unknown; bytes?: Uint8Array }>();
  const stop1 = bridge(ch1.port1, {
    station: "s",
    service: 3000,
    streams: false,
    call: (_name, _params, _bytes, _progress, signal) => {
      if (signal) started.resolve(signal);
      return release.promise;
    },
  });
  t.after(() => {
    release.resolve({ value: { status: 200, headers: [] }, bytes: new Uint8Array() });
    stop1();
    ch1.port2.close();
  });

  ch1.port2.postMessage(asked({ id: 10 }));
  const sig = await Promise.race([started.promise, flush().then(() => null)]);
  assert.notEqual(sig, null, "whole() must pass an AbortSignal to call()");
  assert.equal(sig!.aborted, false);
  ch1.port2.postMessage({ type: "cancel", id: 10 });
  await flush();
  assert.equal(sig!.aborted, true, "cancel must abort an in-flight whole() request");

  // 2. serve() returning a subarray view must not detach the caller's backing ArrayBuffer.
  const ch2 = new MessageChannel();
  const backing = new Uint8Array([10, 20, 30, 40, 50, 60]);
  const slice = backing.subarray(2, 4);
  const stop2 = bridge(ch2.port1, {
    station: "s",
    service: 3000,
    streams: false,
    call: () => { throw new Error("should use serve"); },
    serve: () => async () => ({ status: 200, headers: [["content-type", "application/octet-stream"]], body: slice }),
  });
  t.after(() => {
    stop2();
    ch2.port2.close();
  });

  const got = await new Promise<{ status: number; body: Uint8Array }>((resolve) => {
    ch2.port2.onmessage = ({ data }) => resolve(data);
    ch2.port2.postMessage(asked({ id: 11 }));
  });
  assert.equal(got.status, 200);
  assert.deepEqual([...got.body], [30, 40]);
  assert.equal(backing.byteLength, 6, "transferring a subarray view must not detach the shared backing buffer");
});

test("PreviewCache and bridge handle non-ByteString headers in requests and responses without throwing or hanging", async (t) => {
  // 1. Response carrying UTF-8 header value does not throw inside PreviewCache or drop head in bridge.
  const ch1 = new MessageChannel();
  const stop1 = bridge(ch1.port1, {
    station: "s",
    service: 3000,
    streams: true,
    call: async (_name, _params, _bytes, progress) => {
      progress!({
        head: {
          status: 200,
          headers: [
            ["content-type", "text/javascript"],
            ["cache-control", "max-age=600"],
            ["content-disposition", 'inline; filename="报告.js"'],
          ],
        },
      });
      progress!({ chunk: true }, new TextEncoder().encode("ok"));
      return { value: null };
    },
  });
  t.after(() => {
    stop1();
    ch1.port2.close();
  });

  const resp1 = await new Promise<{ head: { status: number } | undefined; body: string; ended: boolean; error?: string }>((resolve) => {
    let head: { status: number } | undefined;
    let body = "";
    ch1.port2.onmessage = ({ data }) => {
      if (data.head) head = data.head;
      if (data.chunk) body += new TextDecoder().decode(data.chunk);
      if (data.end) resolve({ head, body, ended: true });
      if (data.error) resolve({ head, body, ended: false, error: data.error });
    };
    ch1.port2.postMessage(asked({ id: 20 }));
  });
  assert.equal(resp1.error, undefined, `unexpected error: ${resp1.error}`);
  assert.equal(resp1.ended, true);
  assert.equal(resp1.head?.status, 200, "head must still be delivered when response carries non-ByteString headers");
  assert.equal(resp1.body, "ok");

  // 2. Request carrying non-ByteString header does not throw synchronously in PreviewCache or port.onmessage.
  const direct = new PreviewCache().prepare(asked({ id: 21, headers: [["x-label", "测试"]] }));
  assert.deepEqual(direct.headers, [["x-label", "测试"]]);

  const ch2 = new MessageChannel();
  let forwardedHeaders: [string, string][] = [];
  const stop2 = bridge(ch2.port1, {
    station: "s",
    service: 3000,
    streams: true,
    call: async (_name, params, _bytes, progress) => {
      forwardedHeaders = (params as { headers: [string, string][] }).headers;
      progress!({ head: { status: 200, headers: [["content-type", "text/plain"]] } });
      progress!({ chunk: true }, new TextEncoder().encode("hi"));
      return { value: null };
    },
  });
  t.after(() => {
    stop2();
    ch2.port2.close();
  });

  const resp2 = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    let status = 0;
    let body = "";
    ch2.port2.onmessage = ({ data }) => {
      if (data.head) status = data.head.status;
      if (data.chunk) body += new TextDecoder().decode(data.chunk);
      if (data.error) reject(new Error(data.error));
      if (data.end) resolve({ status, body });
    };
    ch2.port2.postMessage(asked({ id: 21, headers: [["x-label", "测试"]] }));
  });
  assert.deepEqual(resp2, { status: 200, body: "hi" });
  assert.deepEqual(forwardedHeaders, [["x-label", "测试"]]);
});

test("PreviewCache 304 revalidation drops stale Age and Date and preserves repeated 304 headers", () => {
  const cache = new PreviewCache();
  const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toUTCString();
  // Initial response is already expired via Age > max-age and an old Date, but has an ETag validator.
  cache.prepare(asked()).save(answer({
    headers: [
      ["content-type", "text/javascript"],
      ["cache-control", "max-age=60"],
      ["age", "61"],
      ["date", twoHoursAgo],
      ["etag", '"v1"'],
    ],
  }));

  const pending = cache.prepare(asked());
  assert.equal(pending.fresh, undefined, "expired initial entry must revalidate");
  assert.equal(new Headers(pending.headers).get("if-none-match"), '"v1"');

  // Origin returns 304 with a fresh max-age, repeated Vary headers, and no Age/Date.
  const restored = pending.revalidated({
    status: 304,
    headers: [
      ["cache-control", "max-age=600"],
      ["vary", "Accept-Encoding"],
      ["vary", "Origin"],
    ],
  })!;
  assert.equal(restored.status, 200);
  const restoredHeaders = new Headers(restored.headers);
  assert.equal(restoredHeaders.has("age"), false, "stale Age must not survive 304 revalidation");
  assert.equal(restoredHeaders.has("date"), false, "stale Date must not survive 304 revalidation");
  assert.equal(restoredHeaders.get("vary"), "Accept-Encoding, Origin", "repeated 304 headers must be preserved");

  pending.save(restored);
  assert.ok(cache.prepare(asked()).fresh, "revalidated entry with fresh max-age must be fresh");
});
