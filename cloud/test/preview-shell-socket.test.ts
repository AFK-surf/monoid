import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { previewFiles } from "../src/preview.ts";

const frameScript = previewFiles()["_stillfail/frame.html"]!.match(/<script>([\s\S]*?)<\/script>/)![1]!;

type PostedMessage = {
  type?: string;
  sid?: string;
  text?: string;
  binary?: Uint8Array;
  close?: [number, string];
};

type PreviewSocketHandle = {
  send(data: string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer): void;
  close(code?: number, reason?: string): void;
};

type PreviewSocketFactory = (
  path: string,
  protocols: string[],
  on: {
    open(protocol: string): void;
    message(data: string | Uint8Array): void;
    close(code: number, reason: string, failed: boolean): void;
  },
) => PreviewSocketHandle;

function mountPreviewFrame() {
  const outer = new EventTarget() as EventTarget & {
    stillfailPreviewSocket?: PreviewSocketFactory;
  };
  const posted: PostedMessage[] = [];
  const port = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    postMessage(message: unknown, transfer?: NonNullable<Parameters<typeof structuredClone>[1]>["transfer"]) {
      // Real HTML structured-clone transfer: detaches transferred ArrayBuffers and throws DataCloneError on SharedArrayBuffer.
      const cloned = structuredClone(message, transfer ? { transfer } : undefined) as PostedMessage;
      posted.push(cloned);
    },
  };
  const parent = { postMessage() {} };
  let idSeq = 0;
  vm.runInNewContext(frameScript, {
    window: outer,
    parent,
    location: { search: "?path=/" },
    URLSearchParams,
    crypto: { randomUUID: () => `sid-${++idSeq}` },
    navigator: {
      serviceWorker: {
        addEventListener() {},
        async register() {},
        ready: Promise.resolve({ active: { postMessage() {} } }),
      },
    },
    document: {
      createElement: () => Object.assign(new EventTarget(), {
        contentWindow: { location: new URL("https://preview.example/") },
        contentDocument: null,
      }),
      body: { append() {} },
    },
    setInterval() {},
    setTimeout,
  });
  outer.dispatchEvent(Object.assign(new Event("message"), {
    source: parent,
    data: { type: "stillfail-preview-port", streams: true },
    ports: [port],
  }));
  assert.equal(typeof outer.stillfailPreviewSocket, "function");
  const socket = outer.stillfailPreviewSocket!("/ws", [], {
    open() {},
    message() {},
    close() {},
  });
  return { socket, posted };
}

test("stillfailPreviewSocket.send copies reusable buffers and subarray slices without detaching the caller buffer", () => {
  const { socket, posted } = mountPreviewFrame();

  const reusable = new Uint8Array([1, 2, 3, 4]);
  socket.send(reusable);
  assert.equal(reusable.buffer.byteLength, 4);
  assert.deepEqual([...reusable], [1, 2, 3, 4]);

  // Mutate and reuse the same buffer on a second send.
  reusable.set([9, 8, 7, 6]);
  socket.send(reusable);
  assert.equal(reusable.buffer.byteLength, 4);

  // Two consecutive subarray slices of one shared slab must neither detach the slab nor transfer extra bytes.
  const slab = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
  const firstSlice = slab.subarray(1, 4);
  const secondSlice = slab.subarray(4, 7);
  socket.send(firstSlice);
  assert.equal(slab.buffer.byteLength, 8);
  socket.send(secondSlice);
  assert.equal(slab.buffer.byteLength, 8);

  const binaries = posted.filter((m) => m.type === "socket-send" && m.binary !== undefined).map((m) => m.binary!);
  assert.equal(binaries.length, 4);
  assert.deepEqual(binaries.map((b) => [...b]), [
    [1, 2, 3, 4],
    [9, 8, 7, 6],
    [20, 30, 40],
    [50, 60, 70],
  ]);
  for (const bin of binaries) {
    assert.equal(bin.byteOffset, 0);
    assert.equal(bin.buffer.byteLength, bin.byteLength);
  }
});

test("stillfailPreviewSocket.send copies SharedArrayBuffer-backed views into a transferable ArrayBuffer", () => {
  const { socket, posted } = mountPreviewFrame();

  const sab = new SharedArrayBuffer(8);
  const full = new Uint8Array(sab);
  full.set([11, 22, 33, 44, 55, 66, 77, 88]);
  const slice = new Uint8Array(sab, 2, 4);
  const dataView = new DataView(sab, 4, 3);
  const crossRealm = vm.runInNewContext("new Uint8Array([90, 91, 92])") as Uint8Array;

  socket.send(slice);
  socket.send(dataView);
  socket.send(crossRealm);
  socket.send("hello");

  assert.equal(crossRealm.buffer.byteLength, 3);
  const sends = posted.filter((m) => m.type === "socket-send");
  assert.equal(sends.length, 4);
  assert.ok(sends[0]!.binary instanceof Uint8Array);
  assert.ok(sends[0]!.binary.buffer instanceof ArrayBuffer);
  assert.equal(sends[0]!.binary.byteOffset, 0);
  assert.equal(sends[0]!.binary.buffer.byteLength, 4);
  assert.deepEqual([...sends[0]!.binary], [33, 44, 55, 66]);

  assert.ok(sends[1]!.binary instanceof Uint8Array);
  assert.ok(sends[1]!.binary.buffer instanceof ArrayBuffer);
  assert.equal(sends[1]!.binary.byteOffset, 0);
  assert.equal(sends[1]!.binary.buffer.byteLength, 3);
  assert.deepEqual([...sends[1]!.binary], [55, 66, 77]);

  assert.ok(sends[2]!.binary instanceof Uint8Array);
  assert.ok(sends[2]!.binary.buffer instanceof ArrayBuffer);
  assert.equal(sends[2]!.binary.byteOffset, 0);
  assert.equal(sends[2]!.binary.buffer.byteLength, 3);
  assert.deepEqual([...sends[2]!.binary], [90, 91, 92]);

  assert.equal(sends[3]!.text, "hello");
});
