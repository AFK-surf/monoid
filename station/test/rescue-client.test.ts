import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keyId, sha256, verifyRescueFeed } from "../../shared/release-signed.ts";
import { StationKey } from "../src/cloud/key.ts";
import { Cloud } from "../src/cloud/state.ts";
import type { Addr, Connection, Endpoint, Stream } from "../src/mesh/endpoint.ts";
import {
  RESCUE_ALPN,
  decodeRescueResponse,
  dialRescueOnce,
  encodeRescueRequest,
  formatRescueToolResult,
  isRescueMutatingAction,
  mergeRescueRelays,
  parseRescueToolArgs,
  resolveRescueTarget,
} from "../src/rescue/client.ts";
import { RescuePeerCache, signRescueBinding } from "../src/rescue/trust.ts";

function makeTempDir(tag: string): string {
  return mkdtempSync(join(tmpdir(), `sf-rescue-client-${tag}-`));
}

test("encodeRescueRequest and decodeRescueResponse match stillfail/rescue/1 binary framing", () => {
  const payload = Buffer.from("hello-binary\x00\xff", "binary");
  const reqFrame = encodeRescueRequest({ op: "file.write", args: { path: "config.json" }, body: payload });
  const headLen = reqFrame.readUInt32BE(0);
  const head = JSON.parse(reqFrame.subarray(4, 4 + headLen).toString("utf8"));
  assert.equal(head.op, "file.write");
  assert.deepEqual(head.args, { path: "config.json" });
  assert.equal(head.bodyLen, payload.length);
  assert.deepEqual(reqFrame.subarray(4 + headLen), payload);

  const respHead = Buffer.from(JSON.stringify({ ok: true, result: { size: 4 }, bodyLen: 4 }), "utf8");
  const respBody = Buffer.from("test", "utf8");
  const rawResp = Buffer.concat([Buffer.alloc(4), respHead, respBody]);
  rawResp.writeUInt32BE(respHead.length, 0);
  const dec = decodeRescueResponse(rawResp);
  assert.equal(dec.head.ok, true);
  assert.deepEqual(dec.head.result, { size: 4 });
  assert.deepEqual(dec.body, respBody);

  // Reject invalid lengths.
  const badZero = Buffer.alloc(4);
  assert.throws(() => decodeRescueResponse(badZero), /invalid rescue response header length/);
});

test("parseRescueToolArgs validates all 10 actions and rejects bad inputs", () => {
  assert.equal(parseRescueToolArgs({ action: "ping" }).op, "ping");
  assert.equal(parseRescueToolArgs({ action: "diag" }).op, "diag");
  assert.equal(parseRescueToolArgs({ action: "rollback_app" }).op, "control.rollback");
  assert.equal(parseRescueToolArgs({ action: "kill_front" }).op, "control.kill_front");
  assert.equal(parseRescueToolArgs({ action: "service", service_action: "restart" }).op, "control.service");
  assert.equal(parseRescueToolArgs({ action: "exec", command: "uptime" }).op, "exec");
  assert.equal(parseRescueToolArgs({ action: "file_stat", path: "config.json" }).op, "file.stat");
  assert.equal(parseRescueToolArgs({ action: "file_read", path: "stillfail.log", offset: 10, max_bytes: 64 }).op, "file.read");
  assert.equal(parseRescueToolArgs({ action: "file_write", path: "config.json", content: "{}" }).body.toString(), "{}");
  assert.equal(parseRescueToolArgs({ action: "config_patch", patch: { engine: "node" } }).op, "control.config_patch");
  assert.equal(parseRescueToolArgs({ action: "exec", command: "uptime" }).force, false);
  assert.throws(() => parseRescueToolArgs({ action: "exec", command: "uptime", force: true }), /reason is required/);
  assert.equal(parseRescueToolArgs({ action: "exec", command: "uptime", force: true, reason: "primary wedged" }).force, true);

  for (const ro of ["ping", "diag", "file_stat", "file_read"]) {
    assert.equal(isRescueMutatingAction(ro), false, `${ro} should be read-only`);
  }
  for (const mut of ["exec", "file_write", "rollback_app", "service", "config_patch", "kill_front"]) {
    assert.equal(isRescueMutatingAction(mut), true, `${mut} should be mutating`);
  }

  assert.throws(() => parseRescueToolArgs({ action: "exec" }), /command is required/);
  assert.throws(() => parseRescueToolArgs({ action: "service", service_action: "bogus" }), /service_action/);
  assert.throws(() => parseRescueToolArgs({ action: "file_write", path: "a" }), /content/);
  assert.throws(() => parseRescueToolArgs({ action: "config_patch", patch: [1, 2] }), /patch object/);
  assert.throws(() => parseRescueToolArgs({ action: "unknown" }), /action must be one of/);
});

test("dialRescueOnce uses RESCUE_ALPN, fires givenUp on timeout, and always closes connection", async () => {
  let seenAlpn = "";
  let closed = false;
  let wrote = Buffer.alloc(0);

  const respHead = Buffer.from(JSON.stringify({ ok: true, result: { version: "0.1.0", uptimeSec: 42 } }), "utf8");
  const respFrame = Buffer.concat([Buffer.alloc(4), respHead]);
  respFrame.writeUInt32BE(respHead.length, 0);
  let readDone = false;

  const fakeStream: Stream = {
    async read() {
      if (readDone) return null;
      readDone = true;
      return respFrame;
    },
    async write(b) {
      wrote = Buffer.concat([wrote, b]);
    },
    async finish() {},
    async stopped() { return null; },
    async reset() {},
  };
  const fakeConn: Connection = {
    remoteId: () => "aa".repeat(32),
    alpn: () => RESCUE_ALPN,
    via: () => "relay",
    acceptBi: async () => null,
    openBi: async () => fakeStream,
    close: () => { closed = true; },
    isClosed: () => closed,
    closed: async () => "done",
  };
  const fakeEndpoint = {
    connect: async (_addr: Addr, alpn: Buffer) => {
      seenAlpn = alpn.toString("utf8");
      return fakeConn;
    },
  } as unknown as Endpoint;

  const res = await dialRescueOnce(fakeEndpoint, { id: "aa".repeat(32) }, { op: "ping", args: {} }, 2000);
  assert.equal(seenAlpn, "stillfail/rescue/1");
  assert.equal(closed, true);
  assert.equal(res.head.ok, true);
  assert.deepEqual(res.head.result, { version: "0.1.0", uptimeSec: 42 });
  assert.ok(wrote.length > 4);

  // Timeout triggers givenUp cleanly.
  let gaveUp = false;
  const hungEndpoint = {
    connect: async (_addr: Addr, _alpn: Buffer, _add?: Buffer[], givenUp?: Promise<void>) => {
      void givenUp?.then(() => { gaveUp = true; });
      return new Promise<Connection>(() => {});
    },
  } as unknown as Endpoint;
  await assert.rejects(
    () => dialRescueOnce(hungEndpoint, { id: "aa".repeat(32) }, { op: "ping", args: {} }, 500),
    /timed out/,
  );
  assert.equal(gaveUp, true);
});

test("resolveRescueTarget enforces workspace boundary, refuses self/rig, and verifies cached Ed25519 binding", async () => {
  const dir = makeTempDir("resolve");
  try {
    const selfKey = new StationKey(Buffer.alloc(32, 0x11));
    const peerKey = new StationKey(Buffer.alloc(32, 0x22));
    const rigKey = new StationKey(Buffer.alloc(32, 0x33));
    const peerRescueId = "ab".repeat(32);

    mkdirSync(join(dir, "mesh"), { recursive: true });
    writeFileSync(
      join(dir, "mesh", "cloud.json"),
      JSON.stringify({
        origin: "https://app.still.fail",
        station: selfKey.id,
        workspace: "ws-1",
        workspace_name: "Team",
        name: "self-host",
        relay_url: "https://r-live.example",
        relay_urls: ["https://r-live.example"],
        grant_keys: {},
        peers: [
          { id: selfKey.id, name: "self-host" },
          { id: peerKey.id, name: "peer-host" },
        ],
        rigs: [{ id: rigKey.id, name: "rig-box", owner: "u1", owner_email: "a@b.c", owner_name: "A" }],
        revocations: [],
      }),
    );

    const cloud = new Cloud(dir, false);
    const cache = new RescuePeerCache(dir);

    // Fails closed before peer rescueId is cached.
    await assert.rejects(
      () => resolveRescueTarget(cloud, cache, "ws-1", "peer-host", () => ({ relays: [], disabledRelays: [] })),
      /no verified rescueId cached/,
    );

    // Record valid binding in cache.
    const binding = signRescueBinding(peerKey, peerRescueId)!;
    await cache.recordFromDescribe(peerKey.id, "peer-host", binding, ["https://r-cached.example"], ["https://r-off.example"], 1000);

    // Refuses self, rig, and foreign workspace.
    await assert.rejects(() => resolveRescueTarget(cloud, cache, "ws-1", "self-host", () => ({ relays: [], disabledRelays: [] })), /itself/);
    await assert.rejects(() => resolveRescueTarget(cloud, cache, "ws-1", "rig-box", () => ({ relays: [], disabledRelays: [] })), /rigs/);
    await assert.rejects(() => resolveRescueTarget(cloud, cache, "ws-other", "peer-host", () => ({ relays: [], disabledRelays: [] })), /workspace/);

    // Succeeds for authorized workspace peer and merges live + cached relays (excluding disabled).
    const target = await resolveRescueTarget(cloud, cache, "ws-1", "peer-host", () => ({
      relays: ["https://r-live.example", "https://r-off.example"],
      disabledRelays: [],
    }));
    assert.equal(target.stationId, peerKey.id);
    assert.equal(target.rescueId, peerRescueId);
    assert.deepEqual(target.addr.relays, ["https://r-live.example", "https://r-cached.example"]);
    assert.deepEqual(target.addr.disabledRelays, ["https://r-off.example"]);

    const formatted = formatRescueToolResult(
      "file_read",
      target,
      {
        head: { ok: true, result: { size: 5 }, bodyLen: 5 },
        body: Buffer.from("hello", "utf8"),
      },
      { force: true, reason: "primary db locked" },
    );
    assert.equal(formatted.content, "hello");
    assert.equal(formatted.bytes, 5);
    assert.equal(formatted.force, true);
    assert.equal(formatted.reason, "primary db locked");
    assert.throws(() => parseRescueToolArgs({ action: "exec", command: "uptime", force: true }), /reason is required/);
    const forced = parseRescueToolArgs({ action: "exec", command: "uptime", force: true, reason: "  primary stuck  " });
    assert.equal(forced.force, true);
    assert.equal(forced.reason, "primary stuck");
    assert.equal(forced.args.reason, "primary stuck");
    assert.deepEqual(mergeRescueRelays(["https://a/"], [], ["https://a"], []).relays, ["https://a/"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verifyRescueFeed verifies Ed25519-signed rescue.json slow-channel manifests and rejects tampering", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const rawPub = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url").toString("base64");
  const trusted = new Map([[keyId(rawPub), rawPub]]);
  const words = {
    kind: "stillfail-rescue-release",
    version: "0.1.12345",
    build: 12345,
    commit: "abcdef0123456789",
    builds: {
      "linux-x64": {
        file: "rescue/stillfail-rescue-0.1.12345-linux-x64",
        sha256: sha256(Buffer.from("rescue-bin")),
        size: 10,
      },
    },
  };
  const payload = Buffer.from(JSON.stringify(words));
  const feed = {
    version: words.version,
    build: words.build,
    commit: words.commit,
    release: payload.toString("base64"),
    signature: sign(null, payload, privateKey).toString("base64"),
    key: keyId(rawPub),
  };
  const verified = verifyRescueFeed(feed, trusted);
  assert.equal(verified.version, "0.1.12345");
  assert.equal(verified.builds["linux-x64"]?.size, 10);

  assert.throws(() => verifyRescueFeed({ ...feed, version: "0.1.99999" }, trusted), /version/);
  assert.throws(() => verifyRescueFeed(feed, new Map()), /key/);
});
