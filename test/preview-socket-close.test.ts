import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { socketScript } from "../cloud/src/previewSocket.ts";

type On = { open(protocol: string): void; close(code: number, reason: string, failed: boolean): void };
type Sent = ["send", string | number[]] | ["close", number, string];

async function page(native: boolean) {
  const calls: Sent[] = [];
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let on!: On;
  const send = (data: string | Uint8Array) => { calls.push(["send", typeof data === "string" ? data : [...data]]); };
  const close = (code: number, reason: string) => { calls.push(["close", code, reason]); closed.resolve(); };
  const sandbox = {
    URL, EventTarget, Event, MessageEvent, CloseEvent, DOMException, Blob, ArrayBuffer, Uint8Array,
    crypto, btoa, atob, location: new URL("https://service.example/page"), navigator: { language: "en" },
    WebSocket, addEventListener() {},
    // Only sockets are under test; the native page's separate body and annotation bridges are already installed.
    __stillfailBodies: true, __stillfailMarks: true, __stillfailLang: "en",
    link: (_path: string, _protocols: string[], callbacks: On) => {
      on = callbacks;
      started.resolve();
      return { send, close };
    },
    StillFailPreviewNative: {
      open(id: string) {
        on = {
          open: (protocol) => context.__stillfailSocketEvent(id, "open", protocol),
          close: (code, reason, failed) => context.__stillfailSocketEvent(id, "close", code, reason, failed),
        };
        started.resolve();
      },
      send: (_id: string, text: string) => send(text),
      sendBinary: (_id: string, bytes: string) => send(new Uint8Array(Buffer.from(bytes, "base64"))),
      close: (_id: string, code: number, reason: string) => close(code, reason),
    },
  };
  const context = Object.assign(sandbox, {
    window: sandbox, self: sandbox, top: sandbox,
    __stillfailSocketEvent: null as unknown as (id: string, kind: string, ...args: unknown[]) => void,
  });
  const script = native
    ? await readFile(new URL("../pion/app/assets/preview/page.js", import.meta.url), "utf8")
    : socketScript("globalThis.link");
  runInNewContext(script, context);
  const socket = new context.WebSocket("wss://service.example/socket");
  await started.promise;
  return { socket, on, calls, closed: closed.promise };
}

for (const native of [false, true]) {
  const host = native ? "native page" : "web page";
  test(`${host}: close follows every accepted text and binary message`, async () => {
    const h = await page(native);
    h.on.open("");
    h.socket.send("save");
    h.socket.send(new Uint8Array([1, 2, 3]));
    h.socket.send("saved");
    h.socket.close(1000, "done");
    h.socket.close(1001, "ignored");
    h.socket.send("too late");
    assert.equal(h.socket.readyState, WebSocket.CLOSING);
    assert.deepEqual(h.calls, [], "accepted messages precede the close frame");
    await h.closed;
    assert.deepEqual(h.calls, [["send", "save"], ["send", [1, 2, 3]], ["send", "saved"], ["close", 1000, "done"]]);
  });

  test(`${host}: close waits for a Blob already being read`, async () => {
    const h = await page(native);
    const reading = Promise.withResolvers<void>();
    const bytes = Promise.withResolvers<ArrayBuffer>();
    class HeldBlob extends Blob {
      override arrayBuffer(): Promise<ArrayBuffer> { reading.resolve(); return bytes.promise; }
    }
    h.on.open("");
    h.socket.send(new HeldBlob());
    await reading.promise;
    h.socket.send("after blob");
    h.socket.close(1000, "done");
    assert.deepEqual(h.calls, []);
    bytes.resolve(new Uint8Array([4, 5]).buffer);
    await h.closed;
    assert.deepEqual(h.calls, [["send", [4, 5]], ["send", "after blob"], ["close", 1000, "done"]]);
  });

  test(`${host}: closing while connecting still cancels the connection`, async () => {
    const h = await page(native);
    assert.throws(() => h.socket.send("not open"), { name: "InvalidStateError" });
    h.socket.close(1000, "cancel");
    h.on.open("late");
    await h.closed;
    assert.equal(h.socket.readyState, WebSocket.CLOSING);
    assert.deepEqual(h.calls, [["close", 1000, "cancel"]]);
  });

  test(`${host}: a peer close during a Blob read cancels the queued work`, async () => {
    const h = await page(native);
    const reading = Promise.withResolvers<void>();
    const bytes = Promise.withResolvers<ArrayBuffer>();
    class HeldBlob extends Blob {
      override arrayBuffer(): Promise<ArrayBuffer> { reading.resolve(); return bytes.promise; }
    }
    h.on.open("");
    h.socket.send(new HeldBlob());
    await reading.promise;
    h.socket.send("after blob");
    h.socket.close();
    h.on.close(1006, "lost", true);
    bytes.resolve(new Uint8Array([4, 5]).buffer);
    // The peer has already closed; wait for this socket's accepted work to finish discarding its bytes.
    await (h.socket as WebSocket & { _sending: Promise<void> })._sending;
    assert.equal(h.socket.readyState, WebSocket.CLOSED);
    assert.deepEqual(h.calls, []);
  });

  test(`${host}: a failed Blob read does not prevent the requested close`, async () => {
    const h = await page(native);
    const reading = Promise.withResolvers<void>();
    const bytes = Promise.withResolvers<ArrayBuffer>();
    class HeldBlob extends Blob {
      override arrayBuffer(): Promise<ArrayBuffer> { reading.resolve(); return bytes.promise; }
    }
    h.on.open("");
    h.socket.send(new HeldBlob());
    await reading.promise;
    h.socket.close(1000, "done");
    bytes.reject(new Error("file no longer readable"));
    await h.closed;
    assert.deepEqual(h.calls, [["close", 1000, "done"]]);
  });

  test(`${host}: blob WorkerSocket normalizes http/https URLs, rejects non-ws schemes, and closes on terminate`, async () => {
    class FakePort {
      other?: FakePort;
      closed = false;
      onmessage?: (event: { data: unknown }) => void;
      #listeners = new Set<(event: { data: unknown; stopImmediatePropagation(): void }) => void>();
      addEventListener(type: string, fn: (event: { data: unknown; stopImmediatePropagation(): void }) => void): void {
        if (type === "message") this.#listeners.add(fn);
      }
      start(): void {}
      close(): void { this.closed = true; }
      postMessage(data: unknown): void {
        if (this.closed) return;
        const target = this.other;
        if (!target || target.closed) return;
        queueMicrotask(() => {
          if (target.closed) return;
          let stopped = false;
          const event = { data, stopImmediatePropagation() { stopped = true; } };
          for (const fn of [...target.#listeners]) {
            if (stopped) break;
            fn(event);
          }
          if (!stopped) target.onmessage?.({ data });
        });
      }
    }
    const flush = async () => {
      for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
    };
    const origin = "https://service.example";
    const blobs = new Map<string, string>();
    let nextBlob = 0;
    const opened: On[] = [];
    const closed: Array<{ code: number; reason: string }> = [];
    let workerScript = "";
    let workerPortToPage: FakePort | null = null;
    let workerSidePort: FakePort | null = null;
    class FakeWorker {
      terminated = 0;
      constructor(url: string) {
        workerScript = blobs.get(url) ?? "";
        workerSidePort = new FakePort();
        workerPortToPage = new FakePort();
        workerSidePort.other = workerPortToPage;
        workerPortToPage.other = workerSidePort;
      }
      postMessage(data: unknown): void { workerPortToPage?.postMessage(data); }
      terminate(): void { this.terminated++; }
    }
    class SyncBlob extends Blob {
      readonly __text: string;
      constructor(...args: ConstructorParameters<typeof Blob>) {
        super(...args);
        this.__text = (args[0] ?? []).map((p) => (typeof p === "string" ? p : "")).join("");
      }
    }
    const URLWithBlob = Object.assign(
      function (input: string, base?: string) { return new URL(input, base); } as unknown as typeof URL,
      {
        createObjectURL(blob: Blob): string {
          const id = `blob:${origin}/${++nextBlob}`;
          blobs.set(id, (blob as unknown as { __text?: string }).__text ?? "");
          return id;
        },
      },
    );
    class FakeXHR {
      #url = "";
      responseText = "";
      open(_method: string, url: string): void { this.#url = url; }
      send(): void { this.responseText = blobs.get(this.#url) ?? ""; }
    }
    const sandbox = {
      URL: URLWithBlob, EventTarget, Event, MessageEvent, CloseEvent, DOMException, Blob: SyncBlob, ArrayBuffer, Uint8Array,
      crypto, btoa, atob, location: new URL(`${origin}/page`), navigator: { language: "en" },
      WebSocket, Worker: FakeWorker, XMLHttpRequest: FakeXHR, MessagePort: FakePort,
      MessageChannel: class {
        port1 = new FakePort();
        port2 = new FakePort();
        constructor() { this.port1.other = this.port2; this.port2.other = this.port1; }
      },
      addEventListener() {},
      __stillfailBodies: true, __stillfailMarks: true, __stillfailLang: "en",
      link: (_path: string, _protocols: string[], callbacks: On) => {
        opened.push(callbacks);
        return { send() {}, close: (code: number, reason: string) => { closed.push({ code, reason }); } };
      },
      StillFailPreviewNative: {
        open(id: string) {
          opened.push({
            open: (protocol) => context.__stillfailSocketEvent(id, "open", protocol),
            close: (code, reason, failed) => context.__stillfailSocketEvent(id, "close", code, reason, failed),
          });
        },
        send() {},
        sendBinary() {},
        close: (_id: string, code: number, reason: string) => { closed.push({ code, reason }); },
      },
    };
    const context = Object.assign(sandbox, {
      window: sandbox, self: sandbox, top: sandbox,
      __stillfailSocketEvent: null as unknown as (id: string, kind: string, ...args: unknown[]) => void,
    });
    const script = native
      ? await readFile(new URL("../pion/app/assets/preview/page.js", import.meta.url), "utf8")
      : socketScript("globalThis.link");
    runInNewContext(script, context);

    const rawUrl = URLWithBlob.createObjectURL(new SyncBlob(["/* worker */"]));
    const worker = new (context.Worker as unknown as new (url: string) => FakeWorker)(rawUrl);
    const workerSelf = new EventTarget() as EventTarget & { WebSocket?: new (url: string) => { url: string } };
    runInNewContext(workerScript, {
      self: workerSelf, location: { origin, protocol: "blob:", href: rawUrl }, navigator: { language: "en" },
      URL, Blob: SyncBlob, DOMException, Event, EventTarget, MessageEvent, CloseEvent, MessagePort: FakePort,
    });
    workerSidePort!.addEventListener("message", (ev) => {
      workerSelf.dispatchEvent(Object.assign(new Event("message"), { data: ev.data }));
    });
    await flush();

    const WorkerWS = workerSelf.WebSocket!;
    assert.equal(new WorkerWS("/hmr").url, "wss://service.example/hmr");
    assert.equal(new WorkerWS("http://service.example/hmr").url, "ws://service.example/hmr");
    assert.equal(new WorkerWS("https://service.example/hmr").url, "wss://service.example/hmr");
    assert.throws(() => new WorkerWS("ftp://service.example/hmr"), { name: "SyntaxError" });
    await flush();
    for (const cb of opened) cb.open("");
    await flush();

    worker.terminate();
    await flush();
    assert.equal(worker.terminated, 1);
    assert.equal(closed.length, 3);
    assert.deepEqual(closed, [
      { code: 1001, reason: "" },
      { code: 1001, reason: "" },
      { code: 1001, reason: "" },
    ]);
  });
}
