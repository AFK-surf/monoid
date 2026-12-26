import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { socketScript, withSocketTag } from "../src/previewSocket.ts";

interface SocketCallbacks {
  open(protocol: string): void;
  message(data: string | Uint8Array): void;
  close(code: number, reason: string, failed: boolean): void;
}

interface PreviewWebSocket extends EventTarget {
  url: string;
  protocol: string;
  readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send(data: unknown): void;
  close(code?: number, reason?: string): void;
}

interface PreviewWebSocketCtor {
  new (url: string, protocols?: string | string[]): PreviewWebSocket;
}

class FakePort {
  other?: FakePort;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  closed = false;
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

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise<void>((done) => setImmediate(done));
  }
}

async function collectBytes(chunks: Uint8Array[]): Promise<Uint8Array> {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const reader = withSocketTag(stream).getReader();
  const out: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of out) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

async function transformStrings(chunks: string[]): Promise<string> {
  const enc = new TextEncoder();
  const bytes = await collectBytes(chunks.map((c) => enc.encode(c)));
  return new TextDecoder().decode(bytes);
}

function makeHarness(opts: {
  syncBehavior?: "open" | "close";
  xhrStatus?: number;
} = {}) {
  const sent: Array<string | Uint8Array> = [];
  const closed: Array<{ code: number; reason: string }> = [];
  const opened: SocketCallbacks[] = [];
  const reported: unknown[] = [];
  const nativeWorkerUrls: string[] = [];
  const origin = "https://preview.example";
  const pageEvents = new EventTarget();
  const blobs = new Map<string, string>();
  let nextBlob = 0;

  const link = (_path: string, _protocols: string[], on: SocketCallbacks) => {
    opened.push(on);
    const handle = {
      send(data: string | Uint8Array) {
        sent.push(data);
      },
      close(code: number, reason: string) {
        closed.push({ code, reason });
      },
    };
    if (opts.syncBehavior === "open") on.open("sync-proto");
    else if (opts.syncBehavior === "close") on.close(1006, "sync-down", true);
    return handle;
  };

  let workerScript = "";
  let workerPortToPage: FakePort | null = null;
  let workerSidePort: FakePort | null = null;
  let terminated = 0;

  class FakeWorker {
    constructor(url: string) {
      nativeWorkerUrls.push(url);
      workerScript = blobs.get(url) ?? "";
      workerSidePort = new FakePort();
      workerPortToPage = new FakePort();
      workerSidePort.other = workerPortToPage;
      workerPortToPage.other = workerSidePort;
    }
    postMessage(data: unknown): void {
      workerPortToPage?.postMessage(data);
    }
    terminate(): void {
      terminated++;
    }
  }

  const URLWithBlob = Object.assign(
    function (input: string, base?: string) { return new URL(input, base); },
    {
      createObjectURL(blob: Blob): string {
        const id = `blob:${origin}/${++nextBlob}`;
        const parts = (blob as unknown as { __parts?: string[] }).__parts ?? [];
        blobs.set(id, parts.join(""));
        return id;
      },
      revokeObjectURL(url: string): void {
        blobs.delete(url);
      },
    },
  );

  class FakeBlob extends Blob {
    readonly __parts: string[];
    constructor(parts: Array<string | Uint8Array> = [], options?: { type?: string }) {
      super(parts, options);
      this.__parts = parts.map((p) => String(p));
    }
  }

  class FakeXHR {
    #url = "";
    status = opts.xhrStatus ?? 200;
    responseText = "";
    open(_method: string, url: string): void { this.#url = url; }
    send(): void { this.responseText = blobs.get(this.#url) ?? ""; }
  }

  class FakeMessageChannel {
    port1 = new FakePort();
    port2 = new FakePort();
    constructor() {
      this.port1.other = this.port2;
      this.port2.other = this.port1;
    }
  }

  class FakeNativeWebSocket {
    readonly url: string;
    constructor(url: string) { this.url = url; }
  }

  const ctx: Record<string, unknown> = {
    URL: URLWithBlob,
    Blob: FakeBlob,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Event,
    MessageEvent,
    CloseEvent,
    EventTarget,
    DOMException,
    MessagePort: FakePort,
    MessageChannel: FakeMessageChannel,
    XMLHttpRequest: FakeXHR,
    Worker: FakeWorker,
    SharedWorker: undefined,
    WebSocket: FakeNativeWebSocket,
    location: { href: `${origin}/`, host: "preview.example", origin, protocol: "https:" },
    navigator: { language: "en" },
    reportError: (err: unknown) => { reported.push(err); },
    addEventListener: pageEvents.addEventListener.bind(pageEvents),
    __link: link,
  };
  ctx.window = ctx;
  ctx.self = ctx;

  vm.runInNewContext(socketScript("__link"), ctx);

  function startBlobWorker(): {
    worker: FakeWorker & { terminate(): void };
    workerWs: PreviewWebSocketCtor;
    workerReported: unknown[];
    deliverToWorker: (data: unknown) => void;
  } {
    const srcUrl = URLWithBlob.createObjectURL(new FakeBlob(["// worker body"]));
    const WorkerCtor = ctx.Worker as new (url: string) => FakeWorker & { terminate(): void };
    const worker = new WorkerCtor(srcUrl);
    const workerReported: unknown[] = [];
    const workerCtx: Record<string, unknown> = {
      URL,
      Blob,
      Uint8Array,
      ArrayBuffer,
      DataView,
      Event,
      MessageEvent,
      CloseEvent,
      EventTarget,
      DOMException,
      MessagePort: FakePort,
      WebSocket: FakeNativeWebSocket,
      location: { href: `blob:${origin}/worker-1`, origin, protocol: "blob:" },
      navigator: { language: "en" },
      reportError: (err: unknown) => { workerReported.push(err); },
      addEventListener: (type: string, fn: (event: { data: unknown; stopImmediatePropagation(): void }) => void) => {
        workerSidePort!.addEventListener(type, fn);
      },
    };
    workerCtx.self = workerCtx;
    vm.runInNewContext(workerScript, workerCtx);
    return {
      worker,
      workerWs: workerCtx.WebSocket as PreviewWebSocketCtor,
      workerReported,
      deliverToWorker: (data: unknown) => { workerPortToPage!.postMessage(data); },
    };
  }

  return {
    PreviewWebSocket: ctx.WebSocket as PreviewWebSocketCtor,
    WorkerCtor: ctx.Worker as new (url: string) => FakeWorker,
    URLWithBlob,
    FakeBlob,
    pageEvents,
    sent,
    closed,
    opened,
    reported,
    nativeWorkerUrls,
    get terminated() { return terminated; },
    startBlobWorker,
  };
}

test("withSocketTag skips HTML comments, handles quoted > in attributes, waits for split <head>, and preserves UTF-8 BOM", async () => {
  const tag = '<script src="/_stillfail/socket.js"></script>';

  // 1. Leading HTML comment containing <head> must not trap the injected script tag inside the comment.
  const commented = await transformStrings([
    "<!-- <head> template comment -->\n<!doctype html><html><head><title>App</title></head><body>ok</body></html>",
  ]);
  assert.equal(
    commented,
    `<!-- <head> template comment -->\n<!doctype html><html><head>${tag}<title>App</title></head><body>ok</body></html>`,
  );

  // 2. Quoted '>' inside opening <html ...> or <head ...> attributes must not split the opening tag.
  const quoted = await transformStrings([
    `<!doctype html><html data-x="a>b"><head data-y='1>2'><title>App</title></head></html>`,
  ]);
  assert.equal(
    quoted,
    `<!doctype html><html data-x="a>b"><head data-y='1>2'>${tag}<title>App</title></head></html>`,
  );

  // 3. Streaming chunk split between <html> and <head> must wait for <head> rather than injecting before <head>.
  const splitHead = await transformStrings([
    '<!doctype html><html lang="en"><he',
    'ad><meta charset="utf-8"></head><body>hi</body></html>',
  ]);
  assert.equal(
    splitHead,
    `<!doctype html><html lang="en"><head>${tag}<meta charset="utf-8"></head><body>hi</body></html>`,
  );

  // 4. Headerless page with <script> containing "<head>" injects before the page's script.
  const scriptFirst = await transformStrings([
    '<!doctype html><script>const s = "<head>";</script><div>ok</div>',
  ]);
  assert.equal(
    scriptFirst,
    `<!doctype html>${tag}<script>const s = "<head>";</script><div>ok</div>`,
  );

  // 5. Headerless <html><body> streaming page flushes immediately on <body> without waiting for EOF or 4 KB.
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const openStream = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
  const reader = withSocketTag(openStream).getReader();
  ctrl.enqueue(new TextEncoder().encode("<html><body>live"));
  let out = "";
  while (!out.includes("live")) {
    const { done, value } = await reader.read();
    assert.equal(done, false);
    out += new TextDecoder().decode(value);
  }
  assert.equal(out, `<html>${tag}<body>live`);
  ctrl.close();
  assert.equal((await reader.read()).done, true);

  // 6. Headerless UTF-8 BOM fragment keeps BOM at byte 0.
  const body = new TextEncoder().encode("<div>hi</div>");
  const withBom = new Uint8Array(3 + body.length);
  withBom.set([0xef, 0xbb, 0xbf], 0);
  withBom.set(body, 3);
  const bomOut = await collectBytes([withBom]);
  assert.deepEqual([...bomOut.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(new TextDecoder().decode(bomOut.subarray(3)), `${tag}<div>hi</div>`);
});

test("throwing onerror/onopen handlers still deliver addEventListener listeners and close events", async () => {
  const h = makeHarness();
  const ws = new h.PreviewWebSocket("wss://preview.example/ws");
  const events: string[] = [];
  const openErr = new Error("onopen boom");
  const errorErr = new Error("onerror boom");

  ws.onopen = () => {
    events.push("onopen");
    throw openErr;
  };
  ws.addEventListener("open", () => { events.push("listener:open"); });
  ws.onerror = () => {
    events.push("onerror");
    throw errorErr;
  };
  ws.addEventListener("error", () => { events.push("listener:error"); });
  ws.onclose = () => { events.push("onclose"); };
  ws.addEventListener("close", () => { events.push("listener:close"); });

  h.opened[0]!.open("chat");
  h.opened[0]!.close(1006, "dropped", true);

  assert.deepEqual(events, ["onopen", "listener:open", "onerror", "listener:error", "onclose", "listener:close"]);
  assert.deepEqual(h.reported, [openErr, errorErr]);

  // Same guarantee for WorkerSocket when onerror throws on failed close.
  const { workerWs: WorkerWebSocket, workerReported } = h.startBlobWorker();
  await flush();
  const wws = new WorkerWebSocket("wss://preview.example/worker-ws");
  await flush();
  const wEvents: string[] = [];
  const wErr = new Error("worker onerror boom");
  wws.onerror = () => {
    wEvents.push("onerror");
    throw wErr;
  };
  wws.addEventListener("error", () => { wEvents.push("listener:error"); });
  wws.onclose = () => { wEvents.push("onclose"); };
  wws.addEventListener("close", () => { wEvents.push("listener:close"); });

  h.opened.at(-1)!.close(1006, "worker dropped", true);
  await flush();

  assert.deepEqual(wEvents, ["onerror", "listener:error", "onclose", "listener:close"]);
  assert.deepEqual(workerReported, [wErr]);
});

test("synchronous link open/close does not leak live sockets or stall blob Worker sockets", async () => {
  // Synchronous close: pagehide must not visit an already-closed socket, and blob Worker receives close.
  const hClose = makeHarness({ syncBehavior: "close" });
  const ws = new hClose.PreviewWebSocket("wss://preview.example/ws");
  assert.equal(ws.readyState, 3);
  let closeCallsOnPagehide = 0;
  const origClose = ws.close.bind(ws);
  ws.close = (code?: number, reason?: string) => {
    closeCallsOnPagehide++;
    origClose(code, reason);
  };
  hClose.pageEvents.dispatchEvent(new Event("pagehide"));
  assert.equal(closeCallsOnPagehide, 0);
  assert.equal(hClose.closed.length, 0);

  const { workerWs: WorkerWsClose } = hClose.startBlobWorker();
  await flush();
  const wwsClose = new WorkerWsClose("wss://preview.example/sync-close");
  let wCloseCode = 0;
  wwsClose.onclose = (ev) => { wCloseCode = ev.code; };
  await flush();
  assert.equal(wwsClose.readyState, 3);
  assert.equal(wCloseCode, 1006);

  // Synchronous open: blob Worker receives open + protocol instead of staying CONNECTING.
  const hOpen = makeHarness({ syncBehavior: "open" });
  const { workerWs: WorkerWsOpen } = hOpen.startBlobWorker();
  await flush();
  const wwsOpen = new WorkerWsOpen("wss://preview.example/sync-open");
  let openedFired = false;
  wwsOpen.onopen = () => { openedFired = true; };
  await flush();
  assert.equal(wwsOpen.readyState, 1);
  assert.equal(wwsOpen.protocol, "sync-proto");
  assert.equal(openedFired, true);
});

test("terminating a blob Worker closes relayed PreviewSockets and non-2xx blob XHR falls back to Native", async () => {
  const h = makeHarness();
  const { worker, workerWs: WorkerWebSocket } = h.startBlobWorker();
  await flush();

  const ws = new WorkerWebSocket("wss://preview.example/live");
  await flush();
  h.opened.at(-1)!.open("");
  await flush();
  assert.equal(ws.readyState, 1);

  worker.terminate();
  await flush();
  assert.equal(h.terminated, 1);
  assert.deepEqual(h.closed, [{ code: 1001, reason: "" }]);

  // Non-2xx blob XHR falls back to Native Worker with the original URL instead of launching an empty shimmed worker.
  const h404 = makeHarness({ xhrStatus: 404 });
  const revokedUrl = "blob:https://preview.example/revoked";
  new h404.WorkerCtor(revokedUrl);
  assert.deepEqual(h404.nativeWorkerUrls, [revokedUrl]);
});

test("WorkerSocket normalizes http/https and relative URLs, rejects non-ws schemes, and ignores duplicate handshakes", async () => {
  const h = makeHarness();
  const { workerWs: WorkerWebSocket, deliverToWorker } = h.startBlobWorker();
  await flush();

  const rel = new WorkerWebSocket("/hmr");
  assert.equal(rel.url, "wss://preview.example/hmr");
  const httpsWs = new WorkerWebSocket("https://preview.example/live");
  assert.equal(httpsWs.url, "wss://preview.example/live");

  assert.throws(
    () => new WorkerWebSocket("ftp://preview.example/bad"),
    (err: unknown) => err instanceof DOMException && err.name === "SyntaxError",
  );

  await flush();
  h.opened[0]!.open("hmr");
  await flush();
  assert.equal(rel.readyState, 1);

  // Duplicate handshake port must not replace the active relay or orphan existing sockets.
  const strayPort = new FakePort();
  deliverToWorker({ stillfailSockets: strayPort });
  await flush();

  rel.send("ping");
  await flush();
  assert.deepEqual(h.sent, ["ping"]);
});
