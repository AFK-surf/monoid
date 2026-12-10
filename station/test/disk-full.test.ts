// A full disk (ENOSPC) refuses the station's writes: the station goes on without what it could not write, and never
// ends. Twice a full disk ended a station: a presence frame whose cloud.json rename failed (thrown out of the socket's
// message event), and the next process's status socket whose rename failed (a defect that failed its layer). Each
// failure is made here by the file system's own functions, swapped for ones that refuse as a full disk does (the
// station imports them by name; `syncBuiltinESMExports` passes the swap on).
import assert from "node:assert/strict";
import fsModule, { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { Clock, Duration, Effect, Exit, Fiber, Layer, Scope, Stream, SubscriptionRef } from "effect";
import { TestClock } from "effect/testing";
import { entryHash, type Entry } from "../../shared/lock.ts";
import { StatusLive, statusSocket } from "../src/api/status.ts";
import { enroll } from "../src/cli.ts";
import { loadKey } from "../src/cloud/key.ts";
import { makeControlPlane } from "../src/cloud/plane.ts";
import * as presenceTs from "../src/cloud/presence.ts";
import { Cloud, joinedLockPath, lockPath, meshDir, writeState } from "../src/cloud/state.ts";
import { mcpPortFile, rememberedMcpPort, tellInRun } from "../src/ops/files.ts";
import { hearLines, type Line } from "../src/ops/log.ts";
import { platform } from "../src/platform/index.ts";
import { AgentsSide, ControlPlane, MeshNative, Paths, Store } from "../src/services.ts";
import { Store as StoreImpl } from "../src/store/store.ts";
import { mcpSocket, openAgentsDoor } from "../src/tools/http.ts";
import { McpEndpoint } from "../src/tools/mcp.ts";
import { FakeControlPlane } from "./fake-control-plane.ts";
import { key as simKey, signed as simSigned } from "./lock-world-sim.ts";

/// cloud.json (state.ts `statePath`).
const statePath = (data: string) => join(meshDir(data), "cloud.json");

const readdirOf = (dir: string) => (existsSync(dir) ? fsModule.readdirSync(dir) : []);

/// Once `what` holds of the station's cloud state, looked at again as it changes (no timer).
const whenCloud = (cloud: Cloud, what: () => boolean) =>
  new Promise<void>((resolve) => {
    if (what()) return resolve();
    const off = cloud.listen(() => {
      if (!what()) return;
      off();
      resolve();
    });
  });

/// The error a full disk gives, as Node gives it.
const enospc = (syscall: string, path: string, dest?: string) =>
  Object.assign(new Error(`ENOSPC: no space left on device, ${syscall} '${path}'${dest ? ` -> '${dest}'` : ""}`), { code: "ENOSPC", errno: -28, syscall, path, ...(dest ? { dest } : {}) });

/// `name` of node:fs (`sync`) or node:fs/promises refusing as a full disk does for the paths `refuses` picks, until
/// what is given back is called.
function full(name: string, refuses: (path: string, dest?: string) => boolean, promises = false): () => void {
  const where = (promises ? fsModule.promises : fsModule) as any;
  const real = where[name];
  where[name] = (path: any, ...rest: any[]) => {
    const dest = typeof rest[0] === "string" ? rest[0] : undefined;
    if (typeof path === "string" && refuses(path, dest)) {
      const e = enospc(name.replace(/Sync$/, ""), path, dest);
      if (promises) return Promise.reject(e);
      throw e;
    }
    return real(path, ...rest);
  };
  syncBuiltinESMExports();
  return () => {
    where[name] = real;
    syncBuiltinESMExports();
  };
}

/// The log's lines while `f` runs.
async function heard<T>(f: (lines: Line[]) => Promise<T>): Promise<T> {
  const lines: Line[] = [];
  hearLines((l) => void lines.push(l));
  try {
    return await f(lines);
  } finally {
    hearLines(null);
  }
}

/// The status socket's layer with what it asks for given and nothing more.
function statusLayer(data: string) {
  const store = StoreImpl.open(":memory:");
  const listen = () => () => {};
  return {
    store,
    layer: StatusLive.pipe(
      Layer.provide(Layer.succeed(Paths)({ data } as any)),
      Layer.provide(Layer.succeed(Store)(store as any)),
      Layer.provide(Layer.succeed(ControlPlane)({ state: { state: null, reached: false, listen } } as any)),
      Layer.provide(Layer.succeed(AgentsSide)({ current: null } as any)),
      Layer.provide(Layer.succeed(MeshNative)({} as any)),
    ),
  };
}

for (const step of ["rename", "chmod"] as const) {
  test(`a status socket whose ${step} a full disk refuses is not had, and the station's layer is made all the same`, { skip: !platform.hasUnixSockets && "no Unix sockets here" }, async () => {
    const data = mkdtempSync(join("/tmp", "sf-status-"));
    const path = statusSocket(data);
    const restore = full(step, (p) => basename(p).startsWith("status.sock"), true);
    const { store, layer } = statusLayer(data);
    try {
      await heard(async (lines) => {
        const built = await Effect.runPromise(Effect.exit(Effect.scoped(Layer.build(layer))) as Effect.Effect<Exit.Exit<unknown, unknown>>);
        assert.equal(built._tag, "Success", `the layer is made (no defect): ${Exit.isFailure(built) ? String(built.cause) : ""}`);
        const warned = lines.find((l) => l.level === "WARN" && l.message === "the local status's socket is not had");
        assert.ok(warned, "said as a warning");
        assert.equal(warned!.fields?.code, "ENOSPC");
        assert.equal(warned!.fields?.path, path);
      });
      assert.equal(existsSync(path), false, "no status socket");
      assert.deepEqual(readdirOf(join(data, "run")), [], "nothing of this process's left beside it");
    } finally {
      restore();
      store.close();
      rmSync(data, { recursive: true, force: true });
    }
  });
}

test("a status socket the disk lets be is had as before", { skip: !platform.hasUnixSockets && "no Unix sockets here" }, async () => {
  const data = mkdtempSync(join("/tmp", "sf-status-"));
  const { store, layer } = statusLayer(data);
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* Layer.build(layer);
      assert.equal(lstatSync(statusSocket(data)).isSocket(), true);
      assert.equal(lstatSync(statusSocket(data)).mode & 0o777, 0o600);
    })) as Effect.Effect<void>);
  } finally {
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("an agents' MCP socket whose rename a full disk refuses is not had; the door opens on its port all the same", { skip: !platform.hasUnixSockets && "no Unix sockets here" }, async () => {
  const dir = mkdtempSync(join("/tmp", "sf-mcp-"));
  const sockPath = mcpSocket(dir);
  const restore = full("rename", (p) => basename(p).startsWith("mcp.sock"), true);
  try {
    await heard(async (lines) => {
      const mcp = new McpEndpoint(() => undefined, []);
      const door = await openAgentsDoor({ port: 0 }, mcp, () => ({ status: 404, body: undefined }), () => null, () => [], () => ({ status: 404, body: undefined }), sockPath);
      try {
        assert.equal(door.unixSocket, null, "no Unix socket: agents are told the HTTP loopback address");
        assert.deepEqual(await (await fetch(`http://127.0.0.1:${door.port}/health`)).json(), { ok: true });
        const warned = lines.find((l) => l.level === "WARN" && l.message === "the agents' Unix MCP socket is not had");
        assert.match(String(warned?.fields?.error), /ENOSPC/);
      } finally {
        await door.close(0);
      }
    });
    assert.equal(existsSync(sockPath), false);
    assert.deepEqual(readdirOf(join(dir, "run")).filter((n) => n.startsWith("mcp.sock")), []);
  } finally {
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

/// A TestClock whose sleeps are said as they begin (presence-conflict.test.ts's).
function testClock() {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const begun: number[] = [];
  let heardSleep: (() => void) | null = null;
  const wrapped: Clock.Clock = {
    ...clock,
    sleep: (d) =>
      Effect.suspend(() => {
        begun.push(Duration.toMillis(d));
        heardSleep?.();
        return clock.sleep(d);
      }),
  };
  let seen = 0;
  const asleep = async (ms: number, what: string) => {
    while (seen === begun.length) await new Promise<void>((r) => (heardSleep = r));
    heardSleep = null;
    assert.equal(begun[seen++], ms, what);
  };
  return { clock: wrapped, asleep, adjust: (ms: number) => Effect.runPromise(clock.adjust(ms)), close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

test("a presence frame whose cloud.json a full disk refuses is not taken, ends nothing, and is taken as the plane says it again on the next socket", async (t) => {
  const fake = new FakeControlPlane({ provider: "stillfail" });
  const origin = await fake.start();
  const data = mkdtempSync(join(tmpdir(), "sf-presence-full-"));
  const quiet = console.log;
  console.log = () => {};
  try {
    await enroll(data, origin, "tok", "stillfail");
  } finally {
    console.log = quiet;
  }
  const state = new Cloud(data);
  const key = loadKey(data);
  const up = Effect.runSync(SubscriptionRef.make(true));
  const { spec } = makeControlPlane({ state, changes: Stream.never, key, up });
  const time = testClock();
  // Whatever escapes a socket's event: the process would end on it (main.ts says it as `uncaught exception`).
  const escaped: unknown[] = [];
  const monitor = (error: unknown) => void escaped.push(error);
  process.on("uncaughtExceptionMonitor", monitor);
  const lines: Line[] = [];
  hearLines((l) => void lines.push(l));
  const fiber = Effect.runFork(presenceTs.presence({ cloud: { state, changes: Stream.never }, key, up, spec, every: () => () => {} }).pipe(Effect.provideService(Clock.Clock, time.clock)));
  let restore = () => {};
  t.after(async () => {
    restore();
    hearLines(null);
    process.off("uncaughtExceptionMonitor", monitor);
    await Effect.runPromise(Fiber.interrupt(fiber));
    await time.close();
    state.close();
    await fake.close();
    rmSync(data, { recursive: true, force: true });
  });
  const onDisk = () => JSON.parse(readFileSync(statePath(data), "utf8"));
  // The first socket's state frame, taken and written.
  await fake.when(() => fake.sockets.length === 1);
  await whenCloud(state, () => state.state?.peers?.length === 1);
  const keysBefore = structuredClone(state.state!.grant_keys);
  const revocationsBefore = structuredClone(state.state!.revocations);

  // The plane rotates the workspace's grant key and revokes a device: what credentials are checked with.
  const rotated = { keys: [{ ...fake.grant.jwk, kid: "k2" }] };
  const revoked = [{ kind: "device", id: "d1", at: 1 }];
  const base = fake.state.bind(fake);
  fake.state = (station: string) => ({ ...base(station), grant_keys: rotated, revocations: revoked });
  restore = full("renameSync", (_from, dest) => dest === statePath(data));
  fake.push(key.id);
  // The station ends the socket that brought what it could not write.
  await fake.when(() => fake.sockets[0]!.readyState === fake.sockets[0]!.CLOSED);
  assert.deepEqual(escaped, [], "nothing thrown out of the socket's events");
  assert.deepEqual(state.state!.grant_keys, keysBefore, "the grant keys are those on disk, not the frame's");
  assert.deepEqual(state.state!.revocations, revocationsBefore, "the revocations are those on disk, not the frame's");
  assert.deepEqual(onDisk().grant_keys, keysBefore);
  const said = lines.find((l) => l.level === "ERROR" && l.at === "presence");
  assert.ok(said, "said as an error");
  assert.equal(said!.fields?.code, "ENOSPC");
  assert.equal(said!.fields?.dest, statePath(data));
  assert.match(String(said!.fields?.path), /cloud\.json\.\d+\.\d+\.tmp$/);
  assert.deepEqual(readdirOf(meshDir(data)).filter((n) => n.endsWith(".tmp")), [], "no half-written file left");

  // The disk has room again; the next socket after the backoff: the plane's state frame again, taken and written.
  restore();
  restore = () => {};
  await time.asleep(1000, "the backoff after the socket ended");
  await time.adjust(1000);
  await fake.when(() => fake.sockets.length === 2);
  await whenCloud(state, () => state.state?.grant_keys?.keys?.[0]?.kid === "k2");
  assert.deepEqual(state.state!.revocations, revoked);
  assert.deepEqual(onDisk().grant_keys, rotated);
  assert.deepEqual(onDisk().revocations, revoked);
  assert.deepEqual(escaped, []);
});

function genesis(ws: string, station: string, n: number): Entry {
  const k = simKey(n);
  return simSigned({
    v: 1, ws, seq: 0, prev: null, at: 1_800_000_000, kind: "genesis",
    body: {
      owner: "s1", origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: { keys: [] },
      members: [{ sub: "s1", email: "a@example.test", role: "owner" }],
      devices: [{ id: "11".repeat(32), sub: "s1", kind: "app", label: "mac", sign_key: k.id }],
      passkeys: [], stations: [{ key: station, name: "box" }], gateways: [],
    },
  }, k);
}

test("a joined workspace's lock taking over as the home one, a rename refused half way, is put back whole", () => {
  const data = mkdtempSync(join(tmpdir(), "sf-succeed-full-"));
  try {
    mkdirSync(meshDir(data), { recursive: true });
    const station = loadKey(data).id;
    writeState(data, {
      origin: "https://stillfail.test", station, workspace: "ws_home", workspace_name: "Home", name: "box", relay_url: "",
      relay_urls: [], grant_keys: null, peers: [], revocations: [],
      joined: [{ workspace: "ws_join", workspace_name: "Join", name: "box", peers: [], revocations: [] }],
    } as any);
    const cloud = new Cloud(data, false);
    const home = genesis("ws_home", station, 9201);
    const join_ = genesis("ws_join", station, 9202);
    cloud.takeLock([home], null);
    cloud.takeLock([join_], "ws_join");
    const before = { home: readFileSync(lockPath(data), "utf8"), joined: readFileSync(joinedLockPath(data, "ws_join"), "utf8") };
    // The home lock moves aside; the joined one, renamed into its place, is refused.
    const restore = full("renameSync", (from) => from === joinedLockPath(data, "ws_join"));
    try {
      assert.throws(() => cloud.succeed("ws_join", true), /ENOSPC/);
    } finally {
      restore();
    }
    assert.equal(readFileSync(lockPath(data), "utf8"), before.home, "the home lock is in its place again");
    assert.equal(readFileSync(joinedLockPath(data, "ws_join"), "utf8"), before.joined, "the joined lock is where it was");
    assert.equal(existsSync(joinedLockPath(data, "ws_home")), false, "nothing of the home lock left among the joined");
    assert.equal(cloud.chain()?.state?.genesis, entryHash(home), "this process goes by the home lock still");
    // Taken again once the disk has room: done whole.
    assert.equal(cloud.succeed("ws_join", true), true);
    assert.equal(cloud.chain()?.state?.genesis, entryHash(join_));
    assert.equal(readFileSync(joinedLockPath(data, "ws_home"), "utf8"), before.home, "the old home's lock kept among the joined");
    cloud.close();
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("a file under run/ an event writes, refused by a full disk, is given back and never thrown", () => {
  const data = mkdtempSync(join(tmpdir(), "sf-run-full-"));
  try {
    const path = join(data, "run", "ports.json");
    const refused = tellInRun(path, "{}\n", (p) => {
      throw enospc("open", p);
    });
    assert.equal((refused as NodeJS.ErrnoException | null)?.code, "ENOSPC");
    assert.equal(tellInRun(path, `{"admin":4760}\n`), null);
    assert.equal(readFileSync(path, "utf8"), `{"admin":4760}\n`);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("the agents' door's port, refused by a full disk as run/mcp.json is written, is given back; the port remembered before stays whole", () => {
  const data = mkdtempSync(join(tmpdir(), "sf-mcpjson-full-"));
  try {
    assert.equal(tellInRun(mcpPortFile(data), `{"port":4750}\n`), null);
    // (refused as it opens, as a full disk refuses a new block: what was there is read as before; one cut after the
    // truncate leaves none remembered, and the next start takes the usual port: portsToTry)
    const restore = full("writeFileSync", (p) => p === mcpPortFile(data));
    let refused: Error | null;
    try {
      refused = tellInRun(mcpPortFile(data), `{"port":4751}\n`);
    } finally {
      restore();
    }
    assert.equal((refused as NodeJS.ErrnoException | null)?.code, "ENOSPC");
    assert.equal(rememberedMcpPort(data), 4750, "the port written before is still the one remembered");
    assert.equal(tellInRun(mcpPortFile(data), `{"port":4751}\n`), null, "written once the disk has room");
    assert.equal(rememberedMcpPort(data), 4751);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});
