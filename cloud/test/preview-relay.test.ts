import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { tr } from "../src/i18n.ts";
import { previewFiles } from "../src/preview.ts";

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

function runSwFetch(path: string, mode = "navigate", language = "en") {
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
    navigator: { language },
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

function runFrame(language = "en") {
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
    crypto: { randomUUID: () => `sid-${++nextUuid}` },
    navigator: {
      language,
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

  return { swEvents, clientPort };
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

test("sw settles premature end before head as 502 with localized reopen prompt", async () => {
  for (const [language, lang] of [["en-US", "en"], ["zh-CN", "zh"]] as const) {
    const { sent, response } = runSwFetch("/premature", "navigate", language);
    const port = await sent;
    port.postMessage({ end: true });

    const res = await response;
    assert.equal(res.status, 502);
    assert.equal(await res.text(), tr(lang, "cloud.preview.gone"));
  }
});

test("frame legacy non-streaming reply sends localized reopen prompt when end arrives before head", () => {
  for (const [language, lang] of [["en-US", "en"], ["zh-CN", "zh"]] as const) {
    const { swEvents, clientPort } = runFrame(language);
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
    assert.equal(reply.error, tr(lang, "cloud.preview.gone"));
  }
});
