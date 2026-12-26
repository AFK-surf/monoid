import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { socketScript } from "../src/previewSocket.ts";

const pionPageScript = readFileSync(new URL("../../pion/app/assets/preview/page.js", import.meta.url), "utf8");

interface SocketCallbacks {
  open(protocol: string): void;
  message(data: string | Uint8Array): void;
  close(code: number, reason: string, failed: boolean): void;
}

interface PreviewWebSocket extends EventTarget {
  url: string;
  readyState: number;
  send(data: unknown): void;
  close(code?: number, reason?: string): void;
}

interface PreviewWebSocketCtor {
  new (url: string, protocols?: string | string[]): PreviewWebSocket;
}

class FakePort {
  other?: FakePort;
  closed = false;
  onmessage?: (event: { data: unknown }) => void;
  #listeners = new Set<(event: { data: unknown; stopImmediatePropagation(): void }) => void>();

  addEventListener(type: string, fn: (event: { data: unknown; stopImmediatePropagation(): void }) => void): void {
    if (type === "message") this.#listeners.add(fn);
  }

  start(): void {}

  close(): void {
    this.closed = true;
  }

  postMessage(data: unknown): void {
    if (this.closed) return;
    // Mimic browser structuredClone rejection on non-cloneable objects (e.g. objects with methods).
    const clone = (value: unknown): unknown => {
      if (value instanceof FakePort || value instanceof Blob || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value;
      if (typeof value === "function") throw new DOMException("Function could not be cloned", "DataCloneError");
      if (value === null || typeof value !== "object") return value;
      if (Array.isArray(value)) return value.map(clone);
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = clone(v);
      return out;
    };
    const cloned = clone(data);
    const target = this.other;
    if (!target || target.closed) return;
    queueMicrotask(() => {
      if (target.closed) return;
      let stopped = false;
      const event = { data: cloned, stopImmediatePropagation() { stopped = true; } };
      for (const fn of [...target.#listeners]) {
        if (stopped) break;
        fn(event);
      }
      if (!stopped) target.onmessage?.({ data: cloned });
    });
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise<void>((done) => setImmediate(done));
  }
}

function makeHarness(opts: {
  script?: "web" | "pion";
  onSend?: (data: string | Uint8Array) => void;
  onClose?: (code: number, reason: string) => void;
} = {}) {
  const sent: Array<string | Uint8Array> = [];
  const closed: Array<{ code: number; reason: string }> = [];
  const opened: SocketCallbacks[] = [];
  const origin = "https://preview.example";
  const pageEvents = new EventTarget();
  const blobs = new Map<string, string>();
  let nextBlob = 0;
  let nextSid = 0;

  const link = (_path: string, _protocols: string[], on: SocketCallbacks) => {
    opened.push(on);
    return {
      send(data: string | Uint8Array) {
        opts.onSend?.(data);
        sent.push(data);
      },
      close(code: number, reason: string) {
        opts.onClose?.(code, reason);
        closed.push({ code, reason });
      },
    };
  };

  let workerScript = "";
  let workerPortToPage: FakePort | null = null;
  let workerSidePort: FakePort | null = null;

  class FakeWorker {
    terminated = 0;
    readonly #listeners = new Set<(event: { data: unknown; stopImmediatePropagation(): void }) => void>();
    constructor(url: string) {
      workerScript = blobs.get(url) ?? "";
      workerSidePort = new FakePort();
      workerPortToPage = new FakePort();
      workerSidePort.other = workerPortToPage;
      workerPortToPage.other = workerSidePort;
    }
    postMessage(data: unknown): void {
      workerPortToPage?.postMessage(data);
    }
    addEventListener(type: string, fn: (event: { data: unknown; stopImmediatePropagation(): void }) => void): void {
      if (type === "message") this.#listeners.add(fn);
    }
    terminate(): void {
      this.terminated++;
    }
  }

  const URLWithBlob = Object.assign(
    function (input: string, base?: string) { return new URL(input, base); } as unknown as typeof URL,
    {
      createObjectURL(blob: Blob): string {
        const id = `blob:${origin}/${++nextBlob}`;
        // Capture synchronous text chunks passed to new Blob([text]).
        blobs.set(id, (blob as unknown as { __text?: string }).__text ?? "");
        return id;
      },
    },
  );

  class SyncReadableBlob extends Blob {
    readonly __text: string;
    constructor(...args: ConstructorParameters<typeof Blob>) {
      super(...args);
      this.__text = (args[0] ?? []).map((p) => (typeof p === "string" ? p : "")).join("");
    }
  }

  class FakeXHR {
    #url = "";
    responseText = "";
    open(_method: string, url: string): void { this.#url = url; }
    send(): void { this.responseText = blobs.get(this.#url) ?? ""; }
  }

  const pageLocation = new URL(`${origin}/app`);
  const win: Record<string, unknown> = {
    WebSocket: class NativeWebSocket {},
    Worker: FakeWorker,
    location: pageLocation,
    crypto: { randomUUID: () => `sid-${++nextSid}` },
  };
  win.top = win;
  if (opts.script === "pion") {
    win.__stillfailLang = "en";
    win.__stillfailBodies = true;
    win.__stillfailMarks = {};
    win.StillFailPreviewNative = {
      open(sid: string) {
        const emit = win.__stillfailSocketEvent as (id: string, kind: string, a?: unknown, b?: unknown, c?: unknown) => void;
        opened.push({
          open: (protocol) => emit(sid, "open", protocol),
          message: (data) => emit(sid, typeof data === "string" ? "text" : "bytes", data),
          close: (code, reason, failed) => emit(sid, "close", code, reason, failed),
        });
      },
      send(_sid: string, data: string) {
        opts.onSend?.(data);
        sent.push(data);
      },
      sendBinary(_sid: string, b64: string) {
        const bytes = new Uint8Array(Buffer.from(b64, "base64"));
        opts.onSend?.(bytes);
        sent.push(bytes);
      },
      close(_sid: string, code: number, reason: string) {
        opts.onClose?.(code, reason);
        closed.push({ code, reason });
      },
    };
  }
  const ctx: Record<string, unknown> = {
    window: win,
    self: win,
    __link: link,
    location: pageLocation,
    navigator: { language: "en" },
    URL: URLWithBlob,
    Blob: SyncReadableBlob,
    DOMException,
    Event,
    EventTarget,
    MessageEvent,
    CloseEvent,
    MessagePort: FakePort,
    MessageChannel: class {
      port1 = new FakePort();
      port2 = new FakePort();
      constructor() {
        this.port1.other = this.port2;
        this.port2.other = this.port1;
      }
    },
    XMLHttpRequest: FakeXHR,
    addEventListener: pageEvents.addEventListener.bind(pageEvents),
  };

  vm.runInNewContext(opts.script === "pion" ? pionPageScript : socketScript("__link"), ctx);
  const WebSocketCtor = win.WebSocket as PreviewWebSocketCtor;

  function openSocket(url = "wss://preview.example/ws"): { ws: PreviewWebSocket; peer: SocketCallbacks } {
    const ws = new WebSocketCtor(url);
    const peer = opened.at(-1)!;
    peer.open("");
    return { ws, peer };
  }

  function startBlobWorker(): { worker: FakeWorker; workerWs: PreviewWebSocketCtor } {
    const WrappedWorker = win.Worker as new (url: string) => FakeWorker;
    const rawUrl = URLWithBlob.createObjectURL(new SyncReadableBlob(["/* user worker */"]));
    const worker = new WrappedWorker(rawUrl);
    const workerSelf = new EventTarget() as EventTarget & { WebSocket?: PreviewWebSocketCtor };
    const workerCtx: Record<string, unknown> = {
      self: workerSelf,
      location: { origin, protocol: "blob:", href: rawUrl },
      navigator: { language: "en" },
      URL,
      Blob: SyncReadableBlob,
      DOMException,
      Event,
      EventTarget,
      MessageEvent,
      CloseEvent,
      MessagePort: FakePort,
    };
    vm.runInNewContext(workerScript, workerCtx);
    workerSidePort!.onmessage = (ev) => {
      const event = Object.assign(new Event("message"), { data: ev.data });
      workerSelf.dispatchEvent(event);
    };
    // Re-deliver any stillfailSockets port through workerSelf's message listener.
    workerSidePort!.addEventListener("message", (ev) => {
      const event = Object.assign(new Event("message"), { data: ev.data });
      workerSelf.dispatchEvent(event);
    });
    return { worker, workerWs: workerSelf.WebSocket! };
  }

  return { WebSocketCtor, sent, closed, opened, openSocket, startBlobWorker, BlobCtor: SyncReadableBlob, ctx };
}

async function withNoUnhandledRejections(fn: () => Promise<void>): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    await fn();
    await flush();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, [], "expected zero unhandled promise rejections");
}

test("rejected Blob.arrayBuffer() does not poison subsequent sends or close()", async () => {
  await withNoUnhandledRejections(async () => {
    const h = makeHarness();
    const { ws } = h.openSocket();
    const badBlob = new h.BlobCtor(["x"]);
    badBlob.arrayBuffer = () => Promise.reject(new Error("unreadable blob"));

    ws.send(badBlob);
    ws.send("after");
    ws.close(1000, "done");
    await flush();

    assert.deepEqual(h.sent, ["after"]);
    assert.deepEqual(h.closed, [{ code: 1000, reason: "done" }]);
  });
});

test("non-Blob/BufferSource values are coerced via String(data) without poisoning sends", async () => {
  await withNoUnhandledRejections(async () => {
    const h = makeHarness();
    const { ws } = h.openSocket();

    ws.send(123);
    ws.send(true);
    ws.send(null);
    ws.send(undefined);
    ws.send({ toString: () => "hi" });
    ws.send([1, 2]);
    ws.send("tail");
    await flush();

    assert.deepEqual(h.sent, ["123", "true", "null", "undefined", "hi", "1,2", "tail"]);
  });
});

test("a throwing _link.send() does not drop later sends or close()", async () => {
  await withNoUnhandledRejections(async () => {
    let calls = 0;
    const h = makeHarness({
      onSend() {
        calls++;
        if (calls === 1) throw new Error("transient link failure");
      },
    });
    const { ws } = h.openSocket();

    ws.send("first");
    ws.send("ok");
    ws.close(1000, "bye");
    await flush();

    assert.deepEqual(h.sent, ["ok"]);
    assert.deepEqual(h.closed, [{ code: 1000, reason: "bye" }]);
  });
});

test("valid string, Blob, TypedArray subview, DataView, ArrayBuffer, and detached buffers send in order", async () => {
  await withNoUnhandledRejections(async () => {
    const h = makeHarness();
    const { ws } = h.openSocket();

    let resolveBlob!: (buf: ArrayBuffer) => void;
    const blobBytes = new Promise<ArrayBuffer>((resolve) => { resolveBlob = resolve; });
    const slowBlob = new h.BlobCtor(["slow"]);
    slowBlob.arrayBuffer = () => blobBytes;

    const backing = new Uint8Array([10, 20, 30, 40, 50]);
    const subview = backing.subarray(1, 4); // [20, 30, 40]
    const dv = new DataView(backing.buffer, 2, 2); // [30, 40]
    const ab = new Uint8Array([7, 8, 9]).buffer;
    const detachedAb = new ArrayBuffer(3);
    structuredClone(detachedAb, { transfer: [detachedAb] });

    ws.send("hello");
    ws.send(slowBlob);
    ws.send(subview);
    ws.send(dv);
    ws.send(ab);
    ws.send(detachedAb);
    ws.send("end");

    // Mutate backing and ab synchronously after send() while slowBlob is still pending.
    backing.fill(99);
    new Uint8Array(ab).fill(88);

    resolveBlob(new Uint8Array([1, 2]).buffer);
    await flush();

    assert.equal(h.sent.length, 7);
    assert.equal(h.sent[0], "hello");
    assert.deepEqual([...(h.sent[1] as Uint8Array)], [1, 2]);
    assert.deepEqual([...(h.sent[2] as Uint8Array)], [20, 30, 40]);
    assert.deepEqual([...(h.sent[3] as Uint8Array)], [30, 40]);
    assert.deepEqual([...(h.sent[4] as Uint8Array)], [7, 8, 9]);
    assert.deepEqual([...(h.sent[5] as Uint8Array)], []);
    assert.equal(h.sent[6], "end");
  });
});

test("blob Worker WebSocket coerces non-Blob/BufferSource sends including undefined and objects", async () => {
  await withNoUnhandledRejections(async () => {
    const h = makeHarness();
    const { workerWs: WorkerWebSocket } = h.startBlobWorker();
    await flush();

    const ws = new WorkerWebSocket("wss://preview.example/worker-ws");
    await flush();
    h.opened.at(-1)!.open("");
    await flush();

    ws.send(123);
    ws.send(undefined);
    ws.send({ toString: () => "from-worker" });
    ws.send("done");
    await flush();

    assert.deepEqual(h.sent, ["123", "undefined", "from-worker", "done"]);
  });
});

for (const script of ["web", "pion"] as const) {
  test(`WorkerSocket (${script}) normalizes relative and http/https URLs and rejects non-ws schemes`, async () => {
    await withNoUnhandledRejections(async () => {
      const h = makeHarness({ script });
      const { workerWs: WorkerWebSocket } = h.startBlobWorker();
      await flush();

      assert.equal(new WorkerWebSocket("/hmr").url, "wss://preview.example/hmr");
      assert.equal(new WorkerWebSocket("http://preview.example/hmr").url, "ws://preview.example/hmr");
      assert.equal(new WorkerWebSocket("https://preview.example/hmr").url, "wss://preview.example/hmr");
      assert.throws(() => new WorkerWebSocket("ftp://preview.example/hmr"), { name: "SyntaxError" });
    });
  });

  test(`dedicated blob Worker terminate (${script}) closes relayed sockets on the page`, async () => {
    await withNoUnhandledRejections(async () => {
      const h = makeHarness({ script });
      const { worker, workerWs: WorkerWebSocket } = h.startBlobWorker();
      await flush();

      new WorkerWebSocket("wss://preview.example/hmr");
      await flush();
      h.opened.at(-1)!.open("");
      await flush();

      worker.terminate();
      await flush();

      assert.equal(worker.terminated, 1);
      assert.deepEqual(h.closed, [{ code: 1001, reason: "" }]);
    });
  });
}
