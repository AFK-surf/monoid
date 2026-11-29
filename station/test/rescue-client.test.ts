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
import { wall } from "../src/ops/fibers.ts";
import {
  RESCUE_ALPN,
  RESCUE_CONNECT_MAX_MS,
  RESCUE_MAX_TIMEOUT_MS,
  decodeRescueResponse,
  dialRescueOnce,
  encodeRescueRequest,
  executeRescueUpgrade,
  formatRescueToolResult,
  isRescueMutatingAction,
  mergeRescueRelays,
  parseRescueToolArgs,
  rescuePlatformKey,
  resolveRescueTarget,
  splitRescueBudgets,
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
  const upg = parseRescueToolArgs({ action: "upgrade_rescue", allow_downgrade: true, reason: "slow channel rollout" });
  assert.equal(upg.op, "control.upgrade_rescue");
  assert.equal(upg.allowDowngrade, true);
  assert.equal(upg.args.allowDowngrade, true);
  assert.equal(upg.args.reason, "slow channel rollout");
  assert.equal(upg.timeoutMs, 60_000);
  assert.equal(parseRescueToolArgs({ action: "exec", command: "uptime" }).force, false);
  assert.throws(() => parseRescueToolArgs({ action: "exec", command: "uptime", force: true }), /reason is required/);
  assert.equal(parseRescueToolArgs({ action: "exec", command: "uptime", force: true, reason: "primary wedged" }).force, true);

  for (const ro of ["ping", "diag", "file_stat", "file_read", "upgrade_rescue"]) {
    assert.equal(isRescueMutatingAction(ro), false, `${ro} should not require primary down`);
  }
  for (const mut of ["exec", "file_write", "rollback_app", "service", "config_patch", "kill_front"]) {
    assert.equal(isRescueMutatingAction(mut), true, `${mut} should be mutating`);
  }
  assert.equal(rescuePlatformKey("macos", "aarch64"), "darwin-arm64");
  assert.equal(rescuePlatformKey("linux", "x86_64"), "linux-x64");
  assert.equal(rescuePlatformKey("linux", "aarch64"), "linux-arm64");
  assert.equal(rescuePlatformKey("windows", "x86_64"), "win32-x64");
  assert.equal(rescuePlatformKey("freebsd", "x86_64"), null);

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

test("splitRescueBudgets separates connect and exec budgets with RESCUE_CONNECT_MAX_MS and RESCUE_MAX_TIMEOUT_MS caps", () => {
  assert.deepEqual(splitRescueBudgets(100), { connectMs: 500, execMs: 500, maxTotalMs: 1_000 });
  assert.deepEqual(splitRescueBudgets(2_000), { connectMs: 2_000, execMs: 2_000, maxTotalMs: 4_000 });
  assert.deepEqual(splitRescueBudgets(15_000), { connectMs: RESCUE_CONNECT_MAX_MS, execMs: 15_000, maxTotalMs: 25_000 });
  assert.deepEqual(splitRescueBudgets(30_000), { connectMs: RESCUE_CONNECT_MAX_MS, execMs: 30_000, maxTotalMs: 40_000 });
  assert.deepEqual(splitRescueBudgets(RESCUE_MAX_TIMEOUT_MS), {
    connectMs: RESCUE_CONNECT_MAX_MS,
    execMs: RESCUE_MAX_TIMEOUT_MS,
    maxTotalMs: RESCUE_MAX_TIMEOUT_MS,
  });
  assert.deepEqual(splitRescueBudgets(999_999), {
    connectMs: RESCUE_CONNECT_MAX_MS,
    execMs: RESCUE_MAX_TIMEOUT_MS,
    maxTotalMs: RESCUE_MAX_TIMEOUT_MS,
  });
  assert.deepEqual(splitRescueBudgets(Number.NaN), {
    connectMs: RESCUE_CONNECT_MAX_MS,
    execMs: 30_000,
    maxTotalMs: 40_000,
  });
});

test("dialRescueOnce preserves post-connect execution/read budget after a slow cold connect", async () => {
  const respHead = Buffer.from(JSON.stringify({ ok: true, result: { pong: true } }), "utf8");
  const respFrame = Buffer.concat([Buffer.alloc(4), respHead]);
  respFrame.writeUInt32BE(respHead.length, 0);

  const origNow = wall.now;
  const origAfter = wall.after;
  const origWithin = wall.within;
  let fakeNow = 10_000;
  const seenWithin: Array<{ ms: number; why: string }> = [];
  const armedTimers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
  const advanceTo = (target: number) => {
    fakeNow = target;
    for (const t of armedTimers) {
      if (!t.cancelled && t.at <= fakeNow) {
        t.cancelled = true;
        t.fn();
      }
    }
  };
  wall.now = () => fakeNow;
  wall.after = (ms: number, f: () => void) => {
    const entry = { at: fakeNow + Math.max(0, ms), fn: f, cancelled: false };
    armedTimers.push(entry);
    return () => { entry.cancelled = true; };
  };
  wall.within = <A>(ms: number, what: Promise<A>, why: string): Promise<A> => {
    seenWithin.push({ ms, why });
    let stop = () => {};
    const late = new Promise<never>((_, reject) => {
      stop = wall.after(ms, () => reject(new Error(why)));
    });
    return Promise.race([what, late]).finally(stop);
  };

  try {
    // 1. Cold 2 s ping: connect consumes 1_900 ms of its 2_000 ms budget, then read takes 1_500 ms
    //    (total 3_400 ms > 2_000 ms, <= maxTotalMs 4_000 ms) — must succeed with full 2_000 ms read budget.
    let closed = false;
    let readDone = false;
    let releaseConnect!: () => void;
    let releaseRead!: () => void;
    const connectGate = new Promise<void>((r) => { releaseConnect = r; });
    const readGate = new Promise<void>((r) => { releaseRead = r; });
    let readStarted!: () => void;
    const readStartedP = new Promise<void>((r) => { readStarted = r; });

    const slowReadStream: Stream = {
      async read() {
        if (readDone) return null;
        readDone = true;
        readStarted();
        await readGate;
        return respFrame;
      },
      async write() {},
      async finish() {},
      async stopped() { return null; },
      async reset() {},
    };
    const slowConn: Connection = {
      remoteId: () => "aa".repeat(32),
      alpn: () => RESCUE_ALPN,
      via: () => "relay",
      acceptBi: async () => null,
      openBi: async () => slowReadStream,
      close: () => { closed = true; },
      isClosed: () => closed,
      closed: async () => "done",
    };
    const slowConnectEndpoint = {
      connect: async () => {
        await connectGate;
        return slowConn;
      },
    } as unknown as Endpoint;

    const callP = dialRescueOnce(slowConnectEndpoint, { id: "aa".repeat(32) }, { op: "ping", args: {} }, 2_000);
    // Advance clock to 1_900 ms (95% of connect budget) and finish connect.
    advanceTo(11_900);
    releaseConnect();
    await readStartedP;
    // Advance clock by 1_500 ms during read (total 3_400 ms > 2_000 ms original ping timeout) and deliver frame.
    advanceTo(13_400);
    releaseRead();

    const res = await callP;
    assert.equal(res.head.ok, true);
    assert.deepEqual(res.head.result, { pong: true });
    assert.equal(closed, true);
    const readWithin = seenWithin.find((w) => w.why === "rescue stream read timed out");
    assert.equal(readWithin?.ms, 2_000, "stream read must receive the full 2000 ms exec budget");

    // 2. If stream read hangs beyond execMs after connecting, it rejects with stream read timeout and closes conn.
    let hungClosed = false;
    let hungReadStarted!: () => void;
    const hungReadStartedP = new Promise<void>((r) => { hungReadStarted = r; });
    const hungReadStream: Stream = {
      async read() {
        hungReadStarted();
        return new Promise<Buffer | null>(() => {});
      },
      async write() {},
      async finish() {},
      async stopped() { return null; },
      async reset() {},
    };
    const hungReadConn: Connection = {
      remoteId: () => "aa".repeat(32),
      alpn: () => RESCUE_ALPN,
      via: () => "relay",
      acceptBi: async () => null,
      openBi: async () => hungReadStream,
      close: () => { hungClosed = true; },
      isClosed: () => hungClosed,
      closed: async () => "done",
    };
    const fastConnectHungRead = {
      connect: async () => hungReadConn,
    } as unknown as Endpoint;

    fakeNow = 20_000;
    const hungP = dialRescueOnce(fastConnectHungRead, { id: "aa".repeat(32) }, { op: "ping", args: {} }, 2_000);
    await hungReadStartedP;
    advanceTo(22_000);
    await assert.rejects(() => hungP, /stream read timed out/);
    assert.equal(hungClosed, true);
  } finally {
    wall.now = origNow;
    wall.after = origAfter;
    wall.within = origWithin;
  }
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

test("executeRescueUpgrade pings platform, verifies signed rescue.json + sha256, and pushes control.upgrade_rescue", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const rawPub = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url").toString("base64");
  const prevKeys = process.env.STILLFAIL_RELEASE_KEYS;
  process.env.STILLFAIL_RELEASE_KEYS = rawPub;
  try {
    const binBytes = Buffer.from("#!/bin/sh\necho rescue-bin\n");
    const words = {
      kind: "stillfail-rescue-release",
      version: "0.1.12400",
      build: 12400,
      commit: "1234567890abcdef",
      builds: {
        "linux-x64": {
          file: "rescue/stillfail-rescue-0.1.12400-linux-x64",
          sha256: sha256(binBytes),
          size: binBytes.length,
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
    const target = {
      stationId: "aa".repeat(32),
      name: "peer-linux",
      rescueId: "bb".repeat(32),
      addr: { id: "bb".repeat(32) },
    };
    const seenOps: string[] = [];
    let pushedBody: Buffer | undefined;
    const fakeDial = async (_addr: Addr, req: { op: string; args: Record<string, unknown>; body?: Buffer }) => {
      seenOps.push(req.op);
      if (req.op === "ping") {
        return { head: { ok: true, result: { os: "linux", arch: "x86_64", version: "0.1.12100" } }, body: Buffer.alloc(0) };
      }
      if (req.op === "control.upgrade_rescue") {
        pushedBody = req.body;
        assert.equal((req.args.manifest as { version?: string })?.version, "0.1.12400");
        assert.equal(req.args.reason, "rollout");
        return { head: { ok: true, result: { upgraded: true, toVersion: "0.1.12400" } }, body: Buffer.alloc(0) };
      }
      throw new Error(`unexpected op ${req.op}`);
    };
    const fakeFetch = async (url: string) => {
      if (url === "https://app.still.fail/releases/rescue.json") {
        return { status: 200, body: Buffer.from(JSON.stringify(feed)) };
      }
      if (url === "https://app.still.fail/releases/rescue/stillfail-rescue-0.1.12400-linux-x64") {
        return { status: 200, body: binBytes };
      }
      return { status: 404, body: Buffer.alloc(0) };
    };

    const parsed = parseRescueToolArgs({ action: "upgrade_rescue", reason: "rollout" });
    const out = await executeRescueUpgrade(target, parsed, "https://app.still.fail/", fakeDial, fakeFetch);
    assert.deepEqual(seenOps, ["ping", "control.upgrade_rescue"]);
    assert.deepEqual(pushedBody, binBytes);
    assert.equal(out.action, "upgrade_rescue");
    assert.equal((out.result as { upgraded?: boolean }).upgraded, true);

    // Tampered binary hash is rejected before dialing control.upgrade_rescue.
    const badFetch = async (url: string) =>
      url.endsWith("rescue.json")
        ? { status: 200, body: Buffer.from(JSON.stringify(feed)) }
        : { status: 200, body: Buffer.alloc(binBytes.length, 0x41) };
    await assert.rejects(
      () => executeRescueUpgrade(target, parsed, "https://app.still.fail", fakeDial, badFetch),
      /sha256 mismatch/,
    );
  } finally {
    if (prevKeys === undefined) delete process.env.STILLFAIL_RELEASE_KEYS;
    else process.env.STILLFAIL_RELEASE_KEYS = prevKeys;
  }
});
