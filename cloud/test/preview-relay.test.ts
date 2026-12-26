import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { previewFiles } from "../src/preview.ts";
import { socketScript } from "../src/previewSocket.ts";

const files = previewFiles();
const swScript = files["_stillfail/sw.js"]!;
const frameScript = files["_stillfail/frame.html"]!.match(/<script>([\s\S]*?)<\/script>/)![1]!;
const origin = "https://preview.example";

class SwPort {
  other?: SwPort;
  onmessage?: (event: { data: unknown }) => void;
  closed = false;

  postMessage(data: unknown): void {
    if (!this.closed && !this.other?.closed) this.other?.onmessage?.({ data });
  }

  close(): void {
    this.closed = true;
  }
}

function runSwFetch(path: string, mode = "navigate") {
  let forward!: (port: SwPort) => void;
  const sent = new Promise<SwPort>((resolve) => { forward = resolve; });
  let onFetch: ((event: {
    request: Request & { mode: string };
    respondWith(p: Promise<Response>): void;
  }) => void) | undefined;
  const frame = {
    url: `${origin}/_stillfail/frame?n=one`,
    postMessage(_message: unknown, [port]: SwPort[]) {
      forward(port!);
    },
  };
  vm.runInNewContext(swScript, {
    self: {
      addEventListener(name: string, handler: typeof onFetch) { if (name === "fetch") onFetch = handler; },
      clients: { matchAll: async () => [frame] },
    },
    location: { origin },
    URL,
    Headers,
    Response,
    ReadableStream,
    TransformStream,
    Blob,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    MessageChannel: class {
      port1 = new SwPort();
      port2 = new SwPort();
      constructor() {
        this.port1.other = this.port2;
        this.port2.other = this.port1;
      }
    },
  });
  const req = new Request(`${origin}${path}`);
  Object.defineProperty(req, "mode", { value: mode });
  let response!: Promise<Response>;
  onFetch!({
    request: req as Request & { mode: string },
    respondWith(p) { response = p; },
  });
  return { sent, response };
}

class TransferPort {
  readonly sent: Array<{ data: unknown; transfer: ArrayBuffer[] }> = [];
  onmessage?: (event: { data: unknown }) => void;

  postMessage(data: unknown, transfer: ArrayBuffer[] = []): void {
    const cloned = structuredClone(data, { transfer });
    this.sent.push({ data: cloned, transfer });
  }
}

function runFrame() {
  const outer = new EventTarget();
  const swEvents = new EventTarget();
  const child = Object.assign(new EventTarget(), {
    contentWindow: { location: new URL(`${origin}/`) },
    contentDocument: { defaultView: new EventTarget() },
  });
  const parent = { postMessage() {} };
  const clientPort = new TransferPort();
  let nextUuid = 0;

  const ctx = vm.createContext({
    window: outer,
    parent,
    location: { search: "?path=/" },
    URLSearchParams,
    Uint8Array,
    ArrayBuffer,
    DataView,
    SharedArrayBuffer,
    crypto: { randomUUID: () => `sid-${++nextUuid}` },
    navigator: {
      serviceWorker: Object.assign(swEvents, {
        async register() {},
        ready: Promise.resolve({ active: { postMessage() {} } }),
      }),
    },
    document: {
      createElement: () => child,
      body: { append() {} },
    },
    setInterval: () => 0,
    setTimeout,
  });
  vm.runInContext(frameScript, ctx);
  outer.dispatchEvent(Object.assign(new Event("message"), {
    source: parent,
    data: { type: "stillfail-preview-port", streams: true },
    ports: [clientPort],
  }));

  const socketFn = (outer as unknown as {
    stillfailPreviewSocket: (
      path: string,
      protocols: string[],
      on: { open(p: string): void; message(d: unknown): void; close(c: number, r: string, f: boolean): void },
    ) => { send(data: unknown): void; close(code?: number, reason?: string): void };
  }).stillfailPreviewSocket;

  return { swEvents, clientPort, socketFn };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise<void>((done) => setImmediate(done));
  }
}

test("sw strips stale content-length on injected HTML and matches uppercase content-type", async () => {
  const html = "<!doctype html><html><head><title>x</title></head><body>ok</body></html>";
  const bytes = new TextEncoder().encode(html);
  const { sent, response } = runSwFetch("/page");
  const port = await sent;
  port.postMessage({
    head: {
      status: 200,
      headers: [
        ["Content-Type", "TEXT/HTML; charset=utf-8"],
        ["Content-Length", String(bytes.byteLength)],
      ],
    },
  });
  port.postMessage({ chunk: bytes });
  port.postMessage({ end: true });

  const res = await response;
  const body = await res.text();
  assert.equal(res.headers.get("content-length"), null);
  assert.ok(body.includes('<script src="/_stillfail/socket.js"></script>'));
});

test("sw skips socket tag injection on compressed HTML and non-text/html subtypes", async () => {
  const gzipBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]);
  const compressed = runSwFetch("/compressed");
  const port1 = await compressed.sent;
  port1.postMessage({
    head: {
      status: 200,
      headers: [
        ["Content-Type", "text/html; charset=utf-8"],
        ["Content-Encoding", "gzip"],
        ["Content-Length", String(gzipBytes.byteLength)],
      ],
    },
  });
  port1.postMessage({ chunk: gzipBytes });
  port1.postMessage({ end: true });

  const res1 = await compressed.response;
  assert.equal(res1.headers.get("content-length"), String(gzipBytes.byteLength));
  assert.deepEqual(new Uint8Array(await res1.arrayBuffer()), gzipBytes);

  const otherBytes = new TextEncoder().encode("<head></head>");
  const other = runSwFetch("/other");
  const port2 = await other.sent;
  port2.postMessage({
    head: {
      status: 200,
      headers: [
        ["Content-Type", "text/html-sandboxed"],
        ["Content-Length", String(otherBytes.byteLength)],
      ],
    },
  });
  port2.postMessage({ chunk: otherBytes });
  port2.postMessage({ end: true });

  const res2 = await other.response;
  assert.equal(res2.headers.get("content-length"), String(otherBytes.byteLength));
  assert.equal(await res2.text(), "<head></head>");
});

test("sw settles premature end before head as 502 instead of hanging", async () => {
  const { sent, response } = runSwFetch("/premature", "cors");
  const port = await sent;
  port.postMessage({ end: true });

  const res = await response;
  assert.equal(res.status, 502);
});

test("frame legacy non-streaming reply sends error when end arrives before head", () => {
  const { swEvents, clientPort } = runFrame();
  const replyPort = new TransferPort();
  swEvents.dispatchEvent(Object.assign(new Event("message"), {
    data: { type: "stillfail-preview-fetch", streams: false, method: "GET", path: "/legacy", headers: [], body: null },
    ports: [replyPort],
  }));
  const reqId = (clientPort.sent[0]!.data as { id: number }).id;

  assert.doesNotThrow(() => {
    clientPort.onmessage!({ data: { id: reqId, end: true } });
  });
  const reply = replyPort.sent[0]!.data as { id: number; error?: string };
  assert.equal(reply.id, reqId);
  assert.equal(typeof reply.error, "string");
});

test("frame transfers only sliced bytes for subarrays and handles SharedArrayBuffer views", () => {
  const { swEvents, clientPort, socketFn } = runFrame();

  // 1. stillfailPreviewSocket.send with subarray and SharedArrayBuffer
  const sock = socketFn("/ws", [], { open() {}, message() {}, close() {} });
  const backing = new Uint8Array([10, 20, 30, 40, 50]);
  const sub = backing.subarray(1, 4);
  sock.send(sub);
  assert.equal(backing.byteLength, 5, "backing buffer must stay attached");
  const sentSub = (clientPort.sent.at(-1)!.data as { binary: Uint8Array }).binary;
  assert.deepEqual([...sentSub], [20, 30, 40]);
  assert.equal(sentSub.buffer.byteLength, 3);

  const sab = new SharedArrayBuffer(4);
  new Uint8Array(sab).set([7, 8, 9, 10]);
  sock.send(new Uint8Array(sab, 1, 2));
  const sentSab = (clientPort.sent.at(-1)!.data as { binary: Uint8Array }).binary;
  assert.deepEqual([...sentSab], [8, 9]);

  // 2. fetch request body subarray + fromClient chunk subarray
  const replyPort = new TransferPort();
  const reqBacking = new Uint8Array([1, 2, 3, 4, 5]);
  swEvents.dispatchEvent(Object.assign(new Event("message"), {
    data: {
      type: "stillfail-preview-fetch",
      streams: true,
      method: "POST",
      path: "/upload",
      headers: [],
      body: reqBacking.subarray(2, 4),
    },
    ports: [replyPort],
  }));
  assert.equal(reqBacking.byteLength, 5);
  const postedReq = clientPort.sent.at(-1)!.data as { id: number; body: Uint8Array };
  assert.deepEqual([...postedReq.body], [3, 4]);
  assert.equal(postedReq.body.buffer.byteLength, 2);

  const chunkBacking = new Uint8Array([11, 22, 33, 44]);
  clientPort.onmessage!({ data: { id: postedReq.id, chunk: chunkBacking.subarray(1, 3) } });
  assert.equal(chunkBacking.byteLength, 4);
  const forwardedChunk = (replyPort.sent.at(-1)!.data as { chunk: Uint8Array }).chunk;
  assert.deepEqual([...forwardedChunk], [22, 33]);
  assert.equal(forwardedChunk.buffer.byteLength, 2);
});

async function makeWorkerHarness() {
  const closed: Array<{ code: number; reason: string }> = [];
  const opened: Array<{ open(p: string): void; close(c: number, r: string, f: boolean): void }> = [];
  const blobs = new Map<string, string>();
  let nextBlob = 0;

  class RelayPort {
    other?: RelayPort;
    closed = false;
    onmessage?: (event: { data: unknown }) => void;
    #listeners = new Set<(event: { data: unknown; stopImmediatePropagation(): void }) => void>();
    addEventListener(type: string, fn: (event: { data: unknown; stopImmediatePropagation(): void }) => void) {
      if (type === "message") this.#listeners.add(fn);
    }
    start() {}
    close() { this.closed = true; }
    postMessage(data: unknown) {
      if (this.closed || !this.other || this.other.closed) return;
      const target = this.other;
      queueMicrotask(() => {
        if (target.closed) return;
        let stopped = false;
        const ev = { data, stopImmediatePropagation() { stopped = true; } };
        for (const fn of [...target.#listeners]) {
          if (stopped) break;
          fn(ev);
        }
        if (!stopped) target.onmessage?.({ data });
      });
    }
  }

  let workerScript = "";
  let workerSidePort: RelayPort | null = null;
  let workerPortToPage: RelayPort | null = null;
  let terminated = 0;

  class FakeWorker {
    constructor(url: string) {
      workerScript = blobs.get(url) ?? "";
      workerSidePort = new RelayPort();
      workerPortToPage = new RelayPort();
      workerSidePort.other = workerPortToPage;
      workerPortToPage.other = workerSidePort;
    }
    postMessage(data: unknown) { workerPortToPage?.postMessage(data); }
    terminate() { terminated++; }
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
    open(_m: string, url: string) { this.#url = url; }
    send() { this.responseText = blobs.get(this.#url) ?? ""; }
  }

  const pageEvents = new EventTarget();
  const win: Record<string, unknown> = {
    WebSocket: class NativeWs {},
    Worker: FakeWorker,
    location: new URL(`${origin}/app`),
    addEventListener: pageEvents.addEventListener.bind(pageEvents),
  };
  const ctx = vm.createContext({
    window: win,
    self: win,
    location: win.location,
    URL: URLWithBlob,
    Blob: SyncBlob,
    XMLHttpRequest: FakeXHR,
    Event,
    MessageEvent,
    CloseEvent: class CloseEvent extends Event {
      code: number;
      reason: string;
      wasClean: boolean;
      constructor(type: string, init: { code?: number; reason?: string; wasClean?: boolean } = {}) {
        super(type);
        this.code = init.code ?? 1000;
        this.reason = init.reason ?? "";
        this.wasClean = init.wasClean ?? true;
      }
    },
    DOMException,
    EventTarget,
    MessageChannel: class {
      port1 = new RelayPort();
      port2 = new RelayPort();
      constructor() {
        this.port1.other = this.port2;
        this.port2.other = this.port1;
      }
    },
    addEventListener: pageEvents.addEventListener.bind(pageEvents),
    __link: (_path: string, _protocols: string[], on: { open(p: string): void; close(c: number, r: string, f: boolean): void }) => {
      opened.push(on);
      return {
        send() {},
        close(code: number, reason: string) { closed.push({ code, reason }); },
      };
    },
  });
  vm.runInContext(socketScript("__link"), ctx);

  const srcUrl = URLWithBlob.createObjectURL(new SyncBlob(["// worker"]));
  const WorkerCtor = win.Worker as unknown as { new (u: string): { terminate(): void } };
  const worker = new WorkerCtor(srcUrl);

  const workerEvents = new EventTarget();
  const workerSelf: Record<string, unknown> = {
    WebSocket: class NativeWorkerWs {},
    location: { protocol: "blob:", origin, href: `blob:${origin}/w` },
    addEventListener: workerEvents.addEventListener.bind(workerEvents),
    dispatchEvent: workerEvents.dispatchEvent.bind(workerEvents),
  };
  const workerCtx = vm.createContext({
    self: workerSelf,
    location: workerSelf.location,
    navigator: { language: "en" },
    URL,
    Blob: SyncBlob,
    Event,
    MessageEvent,
    CloseEvent: ctx.CloseEvent,
    DOMException,
    EventTarget,
    MessagePort: RelayPort,
  });
  vm.runInContext(workerScript, workerCtx);
  workerSidePort!.addEventListener("message", (ev) => {
    const event = Object.assign(new Event("message"), { data: ev.data });
    workerEvents.dispatchEvent(event);
  });
  await flush();

  const WorkerWs = workerSelf.WebSocket as unknown as { new (u: string): { url: string; readyState: number } };
  return { worker, WorkerWs, opened, closed, terminated: () => terminated };
}

test("WorkerSocket normalizes relative and http URLs and rejects non-ws schemes", async () => {
  const { WorkerWs } = await makeWorkerHarness();
  const rel = new WorkerWs("/hmr");
  assert.equal(rel.url, "wss://preview.example/hmr");
  assert.throws(() => new WorkerWs("ftp://preview.example/hmr"), { name: "SyntaxError" });
});

test("dedicated blob Worker terminate closes relayed sockets on the page", async () => {
  const { worker, WorkerWs, opened, closed, terminated } = await makeWorkerHarness();
  new WorkerWs("wss://preview.example/hmr");
  await flush();

  opened[0]!.open("");
  await flush();
  worker.terminate();
  await flush();

  assert.equal(terminated(), 1);
  assert.deepEqual(closed, [{ code: 1001, reason: "" }]);
});
