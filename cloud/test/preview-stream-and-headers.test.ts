// Preview host service worker (`sw.js`) and outer frame (`frame.html`) lifecycle and header guards:
// premature stream end before headers, HTML socket-tag Content-Type/Content-Encoding/Content-Length handling,
// legacy non-streaming frame end-without-head, subarray transfer safety, and bounded client-owner tracking.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { previewFiles } from "../src/preview.ts";

const origin = "https://preview.example";

class FakePort {
  other?: FakePort;
  onmessage?: (event: { data: unknown }) => void;
  closed = false;
  transfers: ArrayBuffer[][] = [];
  sent: unknown[] = [];

  postMessage(data: unknown, transfer: ArrayBuffer[] = []): void {
    for (const buf of transfer) {
      if (!(buf instanceof ArrayBuffer)) {
        throw new TypeError("transfer list item must be an ArrayBuffer");
      }
    }
    this.sent.push(data);
    this.transfers.push(transfer);
    if (!this.closed && !this.other?.closed) {
      this.other?.onmessage?.({ data });
    }
  }

  close(): void {
    this.closed = true;
  }
}

function startWorker(options?: { clientIds?: string[] }) {
  const swScript = previewFiles()["_stillfail/sw.js"]!;
  let onFetch:
    | ((event: {
        request: Request;
        clientId?: string;
        resultingClientId?: string;
        respondWith(p: Promise<Response>): void;
      }) => void)
    | undefined;
  let onMessage: ((event: { data: unknown }) => void) | undefined;
  const ports: FakePort[] = [];
  const frame = {
    url: origin + "/_stillfail/frame?n=one",
    postMessage(_message: unknown, [port]: FakePort[]) {
      ports.push(port!);
    },
  };
  const ctx: Record<string, unknown> = {
    self: {
      addEventListener(name: string, handler: unknown) {
        if (name === "fetch") onFetch = handler as typeof onFetch;
        if (name === "message") onMessage = handler as typeof onMessage;
      },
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
    MessageChannel: class {
      port1 = new FakePort();
      port2 = new FakePort();
      constructor() {
        this.port1.other = this.port2;
        this.port2.other = this.port1;
      }
    },
  };
  const vmCtx = vm.createContext(ctx);
  vm.runInContext(swScript, vmCtx);
  onMessage?.({ data: { type: "stillfail-preview-frame", nonce: "one" } });
  const dispatch = (
    path: string,
    init?: { mode?: string; method?: string; clientId?: string; resultingClientId?: string; signal?: AbortSignal },
  ) => {
    const req = new Request(origin + path, { method: init?.method ?? "GET", signal: init?.signal });
    const fakeReq = new Proxy(req, {
      get(target, prop, receiver) {
        if (prop === "mode" && init?.mode !== undefined) return init.mode;
        const val = Reflect.get(target, prop, target);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    let response!: Promise<Response>;
    onFetch!({
      request: fakeReq,
      clientId: init?.clientId ?? options?.clientIds?.[0] ?? "c1",
      resultingClientId: init?.resultingClientId ?? "",
      respondWith(p) {
        response = p;
      },
    });
    return {
      response,
      port: () => ports.at(-1)!,
    };
  };
  return { dispatch, ports, ctx: vmCtx };
}

function startFrame(streams = true) {
  const frameScript = previewFiles()["_stillfail/frame.html"]!.match(/<script>([\s\S]*?)<\/script>/)![1]!;
  const outer = new EventTarget();
  const swEvents = new EventTarget();
  const parent = { postMessage() {} };
  const clientPort = new FakePort();
  const framePort = new FakePort();
  clientPort.other = framePort;
  framePort.other = clientPort;

  const sandbox: Record<string, unknown> = {
    window: outer,
    parent,
    location: { search: "?n=one&path=/" },
    URLSearchParams,
    Uint8Array,
    ArrayBuffer,
    crypto: { randomUUID: () => "sock-1" },
    setTimeout,
    setInterval: () => 1,
    navigator: {
      serviceWorker: Object.assign(swEvents, {
        async register() {},
        ready: Promise.resolve({ active: { postMessage() {} } }),
      }),
    },
    document: {
      createElement: () => Object.assign(new EventTarget(), { contentWindow: { location: new URL(origin + "/") } }),
      body: { append() {}, innerHTML: "" },
      querySelector: () => ({ textContent: "" }),
    },
  };
  vm.runInNewContext(frameScript, sandbox);
  outer.dispatchEvent(
    Object.assign(new Event("message"), {
      source: parent,
      data: { type: "stillfail-preview-port", streams },
      ports: [framePort],
    }),
  );
  return { outer, swEvents, clientPort, framePort };
}

test("sw.js resolves 502 instead of hanging when stream ends before response headers", async () => {
  const { dispatch } = startWorker();
  const { response, port } = dispatch("/abrupt");
  await new Promise<void>((done) => setImmediate(done));
  port().postMessage({ end: true });

  let settled = false;
  const result = await Promise.race([
    response.then((r) => {
      settled = true;
      return r;
    }),
    new Promise<null>((resolve) => setImmediate(() => setImmediate(() => resolve(null)))),
  ]);
  assert.equal(settled, true, "expected fetch response to settle on premature end instead of hanging");
  assert.ok(result);
  assert.equal(result.status, 502);
  assert.equal(port().other?.closed, true);
});

test("sw.js removes stale Content-Length and matches case-insensitive Content-Type when injecting socket.js", async () => {
  const { dispatch } = startWorker();
  const html = "<!doctype html><html><head><title>Hi</title></head><body>ok</body></html>";
  const bytes = new TextEncoder().encode(html);
  const { response, port } = dispatch("/page", { mode: "navigate" });
  await new Promise<void>((done) => setImmediate(done));
  port().postMessage({
    head: {
      status: 200,
      headers: [
        ["Content-Type", "Text/HTML; charset=utf-8"],
        ["Content-Length", String(bytes.byteLength)],
      ],
    },
  });
  port().postMessage({ chunk: bytes });
  port().postMessage({ end: true });

  const res = await response;
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes('<script src="/_stillfail/socket.js"></script>'), `expected socket.js tag in body: ${body}`);
  assert.equal(res.headers.get("content-length"), null, "expected stale Content-Length to be removed after tag injection");
});

test("sw.js does not inject socket.js into compressed HTML responses with Content-Encoding", async () => {
  const { dispatch } = startWorker();
  // Simulated gzip-encoded payload bytes (magic header 1f 8b + opaque bytes)
  const gzipBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xaa, 0xbb, 0xcc, 0xdd]);
  const { response, port } = dispatch("/compressed", { mode: "navigate" });
  await new Promise<void>((done) => setImmediate(done));
  port().postMessage({
    head: {
      status: 200,
      headers: [
        ["Content-Type", "text/html; charset=utf-8"],
        ["Content-Encoding", "gzip"],
        ["Content-Length", String(gzipBytes.byteLength)],
      ],
    },
  });
  port().postMessage({ chunk: gzipBytes });
  port().postMessage({ end: true });

  const res = await response;
  assert.equal(res.status, 200);
  const out = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual(out, gzipBytes, "compressed HTML bytes must pass through unmodified");
  assert.equal(res.headers.get("content-length"), String(gzipBytes.byteLength));
});

test("sw.js handles duplicate end/error after stream cancel without throwing from controller", async () => {
  const { dispatch } = startWorker();
  const { response, port } = dispatch("/stream");
  await new Promise<void>((done) => setImmediate(done));
  port().postMessage({ head: { status: 200, headers: [["content-type", "text/plain"]] } });
  const res = await response;
  await res.body!.cancel();
  // Late end/error arriving before port close propagates must not throw.
  port().other!.closed = false;
  assert.doesNotThrow(() => port().postMessage({ end: true }));
  port().other!.closed = false;
  assert.doesNotThrow(() => port().postMessage({ error: "late error" }));
});

test("frame.html legacy non-streaming fallback replies with error instead of throwing on end before head", async () => {
  const { swEvents, clientPort } = startFrame(true);
  const swReply = new FakePort();
  const frameReply = new FakePort();
  swReply.other = frameReply;
  frameReply.other = swReply;

  const heard: unknown[] = [];
  swReply.onmessage = ({ data }) => heard.push(data);

  // Legacy SW sends fetch without streams: true.
  swEvents.dispatchEvent(
    Object.assign(new Event("message"), {
      data: { type: "stillfail-preview-fetch", method: "GET", path: "/legacy", headers: [], body: null },
      ports: [frameReply],
    }),
  );
  const reqId = (clientPort.other!.sent[0] as { id: number }).id;
  assert.doesNotThrow(() => clientPort.postMessage({ id: reqId, end: true }));
  assert.equal(heard.length, 1);
  assert.equal(typeof (heard[0] as { error?: unknown }).error, "string");
});

test("frame.html copies subarray Uint8Array views instead of transferring the full backing ArrayBuffer", async () => {
  const { swEvents, clientPort, outer } = startFrame(true);
  const swReply = new FakePort();
  const frameReply = new FakePort();
  swReply.other = frameReply;
  frameReply.other = swReply;

  const backing = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const slice = backing.subarray(2, 5); // [3, 4, 5], byteOffset=2, byteLength=3 < buffer.byteLength=8

  swEvents.dispatchEvent(
    Object.assign(new Event("message"), {
      data: { type: "stillfail-preview-fetch", streams: true, method: "POST", path: "/slice", headers: [], body: slice },
      ports: [frameReply],
    }),
  );
  const fetchTransfer = clientPort.other!.transfers[0]!;
  assert.equal(fetchTransfer.length, 1);
  assert.notEqual(fetchTransfer[0], backing.buffer, "must not transfer the larger shared backing ArrayBuffer");
  assert.equal(fetchTransfer[0]!.byteLength, 3);

  // Also verify chunk relay from client -> SW copies subarray views.
  const reqId = (clientPort.other!.sent[0] as { id: number }).id;
  const chunkBacking = new Uint8Array([10, 20, 30, 40, 50, 60]);
  const chunkSlice = chunkBacking.subarray(1, 4);
  clientPort.postMessage({ id: reqId, chunk: chunkSlice });
  const chunkTransfer = frameReply.transfers[0]!;
  assert.equal(chunkTransfer.length, 1);
  assert.notEqual(chunkTransfer[0], chunkBacking.buffer, "must not transfer shared backing ArrayBuffer for chunk");
  assert.equal(chunkTransfer[0]!.byteLength, 3);

  // Also verify WebSocket binary send copies subarray views.
  const ws = (outer as unknown as {
    stillfailPreviewSocket: (
      path: string,
      protocols: string[],
      on: { open: () => void; message: () => void; close: () => void },
    ) => { send: (d: string | Uint8Array) => void; close: () => void };
  }).stillfailPreviewSocket("/ws", [], { open() {}, message() {}, close() {} });
  const wsBacking = new Uint8Array([9, 8, 7, 6, 5]);
  const wsSlice = wsBacking.subarray(1, 3);
  ws.send(wsSlice);
  const wsTransfer = clientPort.other!.transfers.at(-1)!;
  assert.equal(wsTransfer.length, 1);
  assert.notEqual(wsTransfer[0], wsBacking.buffer, "must not transfer shared backing ArrayBuffer for socket-send");
  assert.equal(wsTransfer[0]!.byteLength, 2);
});

test("sw.js injects socket.js for Content-Encoding: identity and bounds client owner tracking", async () => {
  const { dispatch, ctx } = startWorker();
  const html = "<html><head></head><body>identity</body></html>";
  const bytes = new TextEncoder().encode(html);
  const { response, port } = dispatch("/identity", { mode: "navigate", clientId: "c-0" });
  await new Promise<void>((done) => setImmediate(done));
  port().postMessage({
    head: {
      status: 200,
      headers: [
        ["content-type", "text/html"],
        ["content-encoding", "identity"],
        ["content-length", String(bytes.byteLength)],
      ],
    },
  });
  port().postMessage({ chunk: bytes });
  port().postMessage({ end: true });
  const res = await response;
  assert.equal(res.headers.get("content-length"), null);
  assert.ok((await res.text()).includes('<script src="/_stillfail/socket.js"></script>'));

  // Simulate 300 distinct iframe navigations and verify owners map stays bounded.
  for (let i = 1; i <= 300; i++) {
    const req = dispatch(`/n/${i}`, { clientId: `c-${i}`, resultingClientId: `r-${i}` });
    await new Promise<void>((done) => setImmediate(done));
    req.port().postMessage({ head: { status: 204, headers: [] } });
    await req.response;
  }
  const size = vm.runInContext("owners.size", ctx) as number;
  assert.ok(size <= 256, `expected owners.size <= 256, got ${size}`);
});
