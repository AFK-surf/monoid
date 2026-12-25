import { zstdDecompressSync } from "node:zlib";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  decodeHubStream,
  EMPTY_HUB_BODY,
  encodeHubStream,
  FLAG_FIN, FLAG_SSE_PRIO, FLAG_ZSTD,
  HUB_RESET,
  HUB_STREAM_CHUNK_MAX,
  type HubStreamFrame,
} from "../../shared/hub-stream-frame.ts";
import { STILLFAIL } from "../src/cloud/provider.ts";
import { Cloud, writeState } from "../src/cloud/state.ts";
import type { HubClient } from "../src/mesh/hub-client.ts";
import { HubStreamBridge } from "../src/mesh/hub-stream-bridge.ts";
import type { Answer, Request } from "../src/api/request.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const STATION = "a".repeat(64);
const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

function makeCred(privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"], kid: string): string {
  const head = b64u({ alg: "EdDSA", typ: STILLFAIL.credential.types[0], kid });
  const now = Math.floor(Date.now() / 1000);
  const body = b64u({
    iss: STILLFAIL.credential.issuers[0],
    ws: WS,
    device: "dev-1",
    sub: "u-1",
    email: "lin@example.com",
    name: "Lin",
    role: "owner",
    iat: now - 10,
    exp: now + 3600,
    sid: "sid-1",
  });
  const sig = sign(null, Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
  return `${head}.${body}.${sig}`;
}

async function runBridgeCase(answer: Answer | ((request: Request) => Answer), method = "GET", path = "/sessions/s1/files?name=pic.png&thumb=1", continuous: boolean | boolean[] = false): Promise<HubStreamFrame[]> {
  const modes = Array.isArray(continuous) ? continuous : [continuous];
  let pending = modes.length;
  const sse = path === "/events";
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  const kid = "k-1";
  const data = mkdtempSync(join(tmpdir(), "hub-stream-cl-"));
  try {
    writeState(data, {
      origin: "https://app.still.fail",
      station: STATION,
      workspace: WS,
      workspace_name: "Team",
      name: "st",
      relay_url: "https://app.still.fail",
      relay_urls: ["https://app.still.fail"],
      grant_keys: { keys: [{ kid, x: jwk.x }] },
      peers: [],
      revocations: [],
    });
    const cloud = new Cloud(data, false);
    const sent: HubStreamFrame[] = [];
    let onBinary: ((b: Uint8Array) => void) | null = null;
    let onRes!: () => void;
    const resSeen = new Promise<void>((resolve) => { onRes = resolve; });
    const fakeHub = {
      station: STATION,
      onBinaryFrame(fn: (b: Uint8Array) => void) {
        onBinary = fn;
        return () => { onBinary = null; };
      },
      onDisconnected() { return () => {}; },
      sendBinary(bytes: Uint8Array) {
        const f = decodeHubStream(bytes);
        if (f) {
          sent.push(f);
          if (f.kind === "RST" || ((sse ? !!(f.flags & FLAG_FIN) : f.kind === "RES") && --pending === 0)) onRes();
        }
        return true;
      },
    } as unknown as HubClient;
    const bridge = new HubStreamBridge(fakeHub, {
      cloud,
      admin: { handle: async (request: Request) => typeof answer === "function" ? answer(request) : answer } as unknown as ConstructorParameters<typeof HubStreamBridge>[1]["admin"],
      workspaces: () => [WS],
    });
    bridge.start();
    const cred = makeCred(privateKey, kid);
    for (const [index, stream] of modes.entries()) {
      onBinary!(encodeHubStream({
        kind: "OPEN",
        id: index + 1,
        flags: FLAG_FIN | (sse ? FLAG_SSE_PRIO : 0),
        workspace: WS,
        station: STATION,
        meta: {
          method,
          path,
          headers: stream ? [["stillfail-hub-sse", "zstd"]] : [],
          credential: cred,
          sse,
        },
        body: EMPTY_HUB_BODY,
      }));
    }
    await resSeen;
    bridge.stop();
    return sent;
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
}

function headerOf(frame: HubStreamFrame, name: string): string | undefined {
  if (frame.kind !== "RES") return undefined;
  return frame.meta.headers.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
}

test("HubStreamBridge sets content-length on uncompressed whole Buffer responses (small and chunked)", async () => {
  const small = Buffer.alloc(1234, 0xab);
  const smallFrames = await runBridgeCase({ status: 200, headers: { "content-type": "image/jpeg" }, body: small });
  const smallRes = smallFrames.find((f) => f.kind === "RES");
  assert.ok(smallRes, "expected RES frame for small body");
  assert.equal(headerOf(smallRes, "content-length"), "1234");

  const large = Buffer.alloc(HUB_STREAM_CHUNK_MAX + 500, 0xcd);
  const largeFrames = await runBridgeCase({ status: 200, headers: { "content-type": "image/png" }, body: large });
  const largeRes = largeFrames.find((f) => f.kind === "RES");
  assert.ok(largeRes, "expected RES frame for large body");
  assert.equal(headerOf(largeRes, "content-length"), String(large.length));
});

test("HubStreamBridge preserves explicit content-length and omits content-length when content-encoding is present", async () => {
  const explicitFrames = await runBridgeCase({
    status: 200,
    headers: { "content-type": "image/png", "Content-Length": "99" },
    body: Buffer.from("abcd"),
  });
  const explicitRes = explicitFrames.find((f) => f.kind === "RES");
  assert.ok(explicitRes);
  assert.equal(headerOf(explicitRes, "content-length"), "99");

  const encodedFrames = await runBridgeCase({
    status: 200,
    headers: { "content-type": "application/json", "content-encoding": "zstd" },
    body: Buffer.from("compressed"),
  });
  const encodedRes = encodedFrames.find((f) => f.kind === "RES");
  assert.ok(encodedRes);
  assert.equal(headerOf(encodedRes, "content-length"), undefined);
});

test("HubStreamBridge refuses device-proved vault writes as direct-iroh-only and carries their reads", async () => {
  for (const path of ["/admin/api/vault/boxes", "/admin/api/vault/asks", "/admin/api/vault/joins?x=1", "/admin/api/vault/joins/dismiss"]) {
    const frames = await runBridgeCase({ status: 200, headers: {}, body: Buffer.from("{}") }, "PUT", path);
    const rst = frames.find((f) => f.kind === "RST");
    assert.ok(rst && rst.kind === "RST", `PUT ${path} is reset`);
    assert.equal(rst.code, HUB_RESET.UNSUPPORTED, `PUT ${path} asks for direct iroh`);
    assert.ok(!frames.some((f) => f.kind === "RES"), `PUT ${path} is not answered over the Hub`);
  }
  for (const [method, path] of [["GET", "/admin/api/vault/boxes"], ["GET", "/admin/api/vault/asks"], ["GET", "/admin/api/vault/joins"], ["PUT", "/admin/api/vault/vaults"]] as const) {
    const frames = await runBridgeCase({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from("{}") }, method, path);
    assert.ok(frames.some((f) => f.kind === "RES"), `${method} ${path} is answered over the Hub`);
    assert.ok(!frames.some((f) => f.kind === "RST"), `${method} ${path} is not reset`);
  }
});

test("Hub SSE flushes one negotiated frame across events and leaves legacy DATA independent", async () => {
  const chunks = Array.from({ length: 90 }, (_, i) => {
    const event = ["overview-patch", "live", "session"][i % 3]!;
    const key = "chat:example-" + (i % 7);
    const data = event === "live"
      ? { key, type: "step", event: { kind: "delta", id: "text-" + (i % 7), field: "text", text: "Reading the project files " + i, tokens: 6 } }
      : event === "session"
        ? { key, running: true, lastActiveAt: 1700000000000 + i, usage: { input: 1254 + i, output: 82 + i } }
        : { running: 12, profiles: Array.from({ length: 14 }, (_, j) => ({
            id: "profile-" + j, runtime: "codex", available: true, running: (i + j) % 3,
            usage: { used: 10 + j, resetsAt: 1700000000000 + j * 1000 },
          })) };
    return Buffer.from(`event: ${event}\n${event === "live" ? "" : "id: " + i + "\n"}data: ${JSON.stringify(data)}\n\n`);
  });
  const run = async (continuous: boolean) => {
    const body = {
      async *[Symbol.asyncIterator]() { yield* chunks; },
      relay(send: (text: string) => void, ended: () => void) {
        for (const chunk of chunks) send(chunk.toString());
        ended();
      },
    };
    const frames = await runBridgeCase({ status: 200, headers: { "content-type": "text/event-stream" }, body }, "GET", "/events", continuous);
    assert.equal(headerOf(frames[0]!, "stillfail-hub-sse"), continuous ? "zstd" : undefined);
    const data = frames.filter(f => f.kind === "DATA");
    assert.ok(data.at(-1)!.flags & FLAG_FIN);
    if (continuous) {
      assert.ok(data.every(f => !(f.flags & FLAG_ZSTD)));
      assert.ok(data.length >= chunks.length + 1);
      const packed = Buffer.concat(data.map(f => f.body));
      assert.deepEqual(zstdDecompressSync(packed), Buffer.concat(chunks));
      assert.throws(() => zstdDecompressSync(packed.subarray(0, -1)));
    } else {
      assert.ok(data.some(f => f.flags & FLAG_ZSTD));
      assert.deepEqual(Buffer.concat(data.map(f => f.flags & FLAG_ZSTD ? zstdDecompressSync(f.body) : f.body)), Buffer.concat(chunks));
    }
    return frames.reduce((sum, f) => sum + encodeHubStream(f).length, 0);
  };
  const plain = Buffer.concat(chunks).length;
  const legacy = await run(false);
  const stream = await run(true);
  console.log({ plain, legacy, stream });
  assert.ok(stream <= plain / 10 && stream <= legacy * 0.4);
});

test("one Hub broadcast isolates continuous SSE from legacy multicast", async () => {
  const text = 'event: live\ndata: {"type":"clear","key":"one"}\n\n';
  const ends: Array<() => void> = [];
  const frames = await runBridgeCase(({ hubEvents }) => {
    assert.ok(hubEvents);
    const body = {
      async *[Symbol.asyncIterator]() { yield Buffer.from(text); },
      relay(_send: (part: string) => void, ended: () => void) {
        ends.push(ended);
        if (ends.length === 3) {
          hubEvents.send([1, 2, 3], text);
          for (const finish of ends) finish();
        }
      },
    };
    return { status: 200, headers: { "content-type": "text/event-stream" }, body };
  }, "GET", "/events", [false, true, false]);
  const multi = frames.filter(f => f.kind === "MDATA");
  assert.equal(multi.length, 1);
  assert.deepEqual(multi[0]!.targets, [1, 3]);
  assert.equal(Buffer.from(multi[0]!.body).toString(), text);
  const pieces = frames.filter(f => f.kind === "DATA");
  assert.ok(pieces.every(f => !(f.flags & FLAG_ZSTD) && (f.id === 2 || f.body.length === 0)));
  assert.equal(zstdDecompressSync(Buffer.concat(pieces.map(f => f.body))).toString(), text);
  assert.equal(pieces.filter(f => f.flags & FLAG_FIN).length, 3);
});
