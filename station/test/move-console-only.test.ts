// Adversarial tests for:
// 1. console_only target station chat move (Node 1:1 parity with Pion)
// 2. Pion <-> Node Station-hosted routed connector move compatibility (connect.route read/CAS + handover.begin stationConnectors)
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { PeerBus, Refused } from "../src/mesh/bus.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { Store } from "../src/store/store.ts";
import { importRows, newCtx } from "../src/store/handover.ts";
import { Handover } from "../src/replica/handover.ts";
import { Moves, consolePoolProfileForRuntime, consolePoolRuntimes, poolProfileRuntimes } from "../src/move/station.ts";
import { accountsModule } from "../src/move/accounts.ts";
import { chatsModule } from "../src/move/chats.ts";
import { connectsModule } from "../src/move/connects.ts";
import { Scheduler } from "../src/move/scheduler.ts";
import { WorkspaceConnects } from "../src/connects/workspace.ts";
import { knownOf, ROUTE, TAKE } from "../src/connects/remote.ts";
import { stationLang, tr } from "../src/ops/i18n.ts";

type Json = any;
const ST_SRC = "a".repeat(64);
const ST_POOL = "b".repeat(64);
const ST_DEST = "c".repeat(64);
const dirs: string[] = [];
const mkDir = (tag: string) => {
  const d = mkdtempSync(join(tmpdir(), `mco-node-${tag}-`));
  dirs.push(d);
  return d;
};
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function makeMovesTarget(opts: {
  dir: string;
  here: string;
  home: string;
  profiles: Json[];
  consoleOnly: boolean;
  onMachineCheck?: () => void;
}) {
  const store = Store.open(join(opts.dir, "stillfail.db"));
  const fibers = new Fibers("test-mco");
  const moves = new Moves({
    data: opts.dir,
    here: () => opts.here,
    home: () => opts.home,
    roster: () => [
      { id: ST_SRC, name: "Source" },
      { id: opts.here, name: "Pool" },
    ],
    ask: async () => ({}),
    fibers,
    store,
    hub: {
      holdChat: async () => {},
      releaseChat: () => true,
      wakeChat: () => {},
      busy: () => false,
      turnEnded: async () => {},
      drained: async () => {},
      wsOf: () => opts.home,
    },
    connects: null,
    jobs: { up: () => [], stop: async () => {}, start: () => {}, stopNamed: async () => ({}) },
    profiles: () => opts.profiles,
    consoleOnly: () => opts.consoleOnly,
    machineSignedIn: () => {
      opts.onMachineCheck?.();
      return true;
    },
    moveProfile: async () => ({}),
    sessionsIn: () => ({ keys: [], rows: () => [] }) as any,
    reposDir: join(opts.dir, "repos"),
    hold: () => () => {},
  });
  return { store, fibers, moves };
}

test("Node console_only move.accounts filters non-pool and cross-workspace profiles, never calls machineSignedIn, returns consoleOnly: true", async () => {
  const dir = mkDir("accounts");
  let machineChecks = 0;
  const profiles = [
    { id: "local-cc", name: "Local Claude", runtime: "claude", access: { kind: "subscription" } },
    { id: "mach-cc", name: "Machine Claude", runtime: "claude", machine: true },
    { id: "pool-other", name: "Pool Other", runtime: "codex", share: { id: "sh-other", borrowed: true, origin: "pool", workspaces: ["ws-2"] } },
    { id: "pool-dis", name: "Pool Dis", runtime: "codex", disabled: true, share: { id: "sh-dis", borrowed: true, origin: "pool", workspaces: ["ws-1"] } },
    { id: "pool-cc", name: "Pool Claude", runtimes: ["claude"], share: { id: "sh-cc", borrowed: true, origin: "pool", workspaces: ["ws-1"] } },
  ];
  const { store, fibers, moves } = makeMovesTarget({
    dir,
    here: "st-pool",
    home: "ws-1",
    profiles,
    consoleOnly: true,
    onMachineCheck: () => { machineChecks++; },
  });
  try {
    const answer = moves.answers(() => true);
    const res = await answer("st-src", {
      method: "move.accounts",
      accounts: {
        "own:src-cc@st-src": { own: "src-cc@st-src", name: "Lin Claude" },
        "own:src-cx@st-src": { own: "src-cx@st-src", name: "Lin Codex" },
        "own:src-acp@st-src": { own: "src-acp@st-src", name: "Lin ACP" },
        "own:local-cc@st-src": { own: "local-cc@st-src", name: "Same Local Id" },
      },
      runtimes: {
        "own:src-cc@st-src": ["claude"],
        "own:src-cx@st-src": ["codex"],
        "own:src-acp@st-src": ["acp"],
        "own:local-cc@st-src": ["codex"],
      },
      machines: {
        "machine:m-cc": "claude",
        "machine:m-cx": "codex",
        "machine:m-acp": "acp",
      },
    }, "ws-1");

    assert.equal(res.consoleOnly, true);
    assert.equal(res.here["own:src-cc@st-src"], "pool-cc");
    assert.equal(res.hosts["own:src-cc@st-src"], false);
    assert.equal(res.here["own:src-cx@st-src"], null);
    assert.equal(res.here["own:src-acp@st-src"], null);
    assert.equal(res.here["own:local-cc@st-src"], null);
    assert.equal(res.machines["machine:m-cc"], "pool-cc");
    assert.equal(res.machines["machine:m-cx"], undefined);
    assert.equal(res.machines["machine:m-acp"], undefined);
    assert.equal(machineChecks, 0, "machineSignedIn/machineHere must never be called under console_only");
  } finally {
    await moves.close();
    await fibers.close();
    store.close();
  }
});

test("Node accountsModule sends runtimes, sets consoleManaged, keeps usableThere on pool match, and disables canLend", async () => {
  const dir = mkDir("mod");
  const profiles: Record<string, Json> = {
    "p-cc": { id: "p-cc", name: "Lin Claude", runtime: "claude", access: { kind: "subscription" } },
    "p-cx": { id: "p-cx", name: "Lin Codex", runtime: "codex", access: { kind: "subscription" } },
  };
  let seenRuntimes: Record<string, string[]> | undefined;
  let lendCalled = false;
  const mod = accountsModule({
    used: () => new Map([
      ["p-cc", { own: "p-cc@st-src", name: "Lin Claude" }],
      ["p-cx", { own: "p-cx@st-src", name: "Lin Codex" }],
    ]),
    shared: () => false,
    moveProfile: async () => ({}),
    ask: async (_to, req) => {
      seenRuntimes = req.runtimes;
      return {
        here: { "own:p-cc@st-src": "pool-cc", "own:p-cx@st-src": null },
        hosts: { "own:p-cc@st-src": false },
        machines: {},
        consoleOnly: true,
      };
    },
    here: () => "st-src",
    data: dir,
    profile: (id) => profiles[id],
    shareMoves: {
      move: async () => ({ id: "x" }),
      unshare: async () => true,
      lend: async () => {
        lendCalled = true;
        return { share: "s", made: true, widened: false };
      },
      unlend: async () => {},
    },
  });

  const items = await mod.plan("ws-1", "st-pool");
  assert.deepEqual(seenRuntimes, { "own:p-cc@st-src": ["claude"], "own:p-cx@st-src": ["codex"] });
  const cc = items.find((x) => x.id === "own:p-cc@st-src")!;
  const cx = items.find((x) => x.id === "own:p-cx@st-src")!;
  const expectedCannot = tr(stationLang(), "station.refused.profile.consoleManaged");
  assert.equal(cc.cannot, expectedCannot);
  assert.equal(cx.cannot, expectedCannot);
  assert.equal(mod.usableThere?.(cc), true, "pool-matched account stays usableThere");
  assert.equal(mod.usableThere?.(cx), false, "unmatched account is not usableThere");
  assert.equal(mod.canLend?.(cc), false, "canLend false on consoleOnly target");
  assert.equal(mod.canLend?.(cx), false, "canLend false on consoleOnly target even when missing");
  assert.equal(lendCalled, false);
});

test("Node console_only handover.begin fails closed on missing runtime/acp (even with stoppedFor) and importRows unpins", async () => {
  const dir = mkDir("handover");
  const profiles = [
    { id: "pool-cc", name: "Pool CC", runtime: "claude", share: { id: "sh-cc", borrowed: true, origin: "pool", workspaces: ["ws-1"] } },
    { id: "pool-agy", name: "Pool AGY", runtime: "agy", share: { id: "sh-agy", borrowed: true, origin: "pool", workspaces: ["ws-1"] } },
  ];
  const { store, fibers, moves } = makeMovesTarget({
    dir,
    here: ST_POOL,
    home: "ws-1",
    profiles,
    consoleOnly: true,
  });
  try {
    const answer = moves.answers(() => true);
    await assert.rejects(
      () => answer(ST_SRC, {
        method: "handover.begin",
        workspace: "ws-1",
        origin: ST_SRC,
        id: "h-miss",
        keys: ["s-1"],
        dataDir: "/src",
        accounts: { "src-cx": { own: `src-cx@${ST_SRC}`, name: "Src Codex" } },
        accountRuntimes: { "src-cx": ["codex"] },
        stoppedFor: { module: "accounts", id: `own:src-cx@${ST_SRC}`, label: "Src Codex" },
      }, "ws-1"),
      (err: unknown) => err instanceof Refused && /Monoid Console/.test(err.message) && /Codex/.test(err.message),
    );

    await assert.rejects(
      () => answer(ST_SRC, {
        method: "handover.begin",
        workspace: "ws-1",
        origin: ST_SRC,
        id: "h-acp",
        keys: ["s-2"],
        dataDir: "/src",
        accounts: { "src-acp": { own: `src-acp@${ST_SRC}`, name: "Src ACP" } },
        accountRuntimes: { "src-acp": ["acp"] },
        stoppedFor: { module: "accounts", id: `own:src-acp@${ST_SRC}` },
      }, "ws-1"),
      (err: unknown) => err instanceof Refused && /Monoid Console/.test(err.message),
    );

    const ok = await answer(ST_SRC, {
      method: "handover.begin",
      workspace: "ws-1",
      origin: ST_SRC,
      id: "h-ok",
      keys: ["s-ok"],
      dataDir: "/src",
      accounts: { "src-multi": { own: `src-multi@${ST_SRC}`, name: "Src Multi" } },
      accountRuntimes: { "src-multi": ["claude", "agy"] },
    }, "ws-1");
    assert.equal(ok.ok, true);

    // Verify store/handover importRows unpins session and maps runtime_sessions per runtime.
    const ctx = newCtx({
      from: "st-src",
      here: "st-pool",
      fromData: "/src",
      toData: dir,
      connects: {},
      profiles: { "src-multi": "pool-cc" },
      consoleRebound: ["src-multi"],
      consoleRuntimeProfiles: { claude: "pool-cc", agy: "pool-agy" },
      ws: "coming:ws-1",
    });
    const touched = { sessions: new Set<string>(), threads: new Set<number>() };
    importRows(store.db, ctx, "sessions", [{
      key: "s-import",
      title: "Demo",
      ws: "ws-1",
      runtime: "claude",
      profile: "src-multi",
      profile_pinned: 1,
      profiles: JSON.stringify(["src-multi"]),
      workspace: "/src/sessions/own/s-import",
      cwd: null,
      connect: "stillfail",
      scope: "s-import",
      token: "tok-1",
      created_at: 1000,
      last_active_at: 1000,
    }], touched);
    importRows(store.db, ctx, "runtime_sessions", [
      { session_key: "s-import", id: "rs-1", runtime: "claude", profile: "src-multi", at: 1000 },
      { session_key: "s-import", id: "rs-2", runtime: "agy", profile: "src-multi", at: 1000 },
      { session_key: "s-import", id: "rs-3", runtime: "codex", profile: "src-multi", at: 1000 },
    ], touched);
    const sRow = store.db.prepare("SELECT profile, profile_pinned, profiles FROM sessions WHERE key = ?").get("s-import") as any;
    assert.equal(sRow.profile, "pool-cc");
    assert.equal(sRow.profile_pinned, 0);
    assert.equal(sRow.profiles, null);
    const rs1 = store.db.prepare("SELECT profile FROM runtime_sessions WHERE session_key = ? AND id = ?").get("s-import", "rs-1") as any;
    const rs2 = store.db.prepare("SELECT profile FROM runtime_sessions WHERE session_key = ? AND id = ?").get("s-import", "rs-2") as any;
    const rs3 = store.db.prepare("SELECT profile FROM runtime_sessions WHERE session_key = ? AND id = ?").get("s-import", "rs-3") as any;
    assert.equal(rs1.profile, "pool-cc");
    assert.equal(rs2.profile, "pool-agy");
    assert.equal(rs3.profile, null, "unmapped runtime on rebound profile must become NULL, not misbound to pool-cc");
  } finally {
    await moves.close();
    await fibers.close();
    store.close();
  }
});

test("Node connect.route supports read: true, expectedStation CAS, and legacy unconditional routing", async () => {
  const dir = mkDir("route-cas");
  const store = Store.open(join(dir, "stillfail.db"));
  const handlers = new Map<string, (peer: string, req: Json, ws?: string) => Promise<Json>>();
  const bus = {
    on: (prefix: string, fn: any) => { handlers.set(prefix, fn); },
    ask: async () => ({}),
    heard: () => {},
  } as unknown as PeerBus;
  const wc = new WorkspaceConnects({
    data: dir,
    here: () => "st-host",
    home: () => "ws-1",
    stations: () => [{ id: "st-host" }, { id: "st-b" }, { id: "st-c" }],
    bus,
    store,
    config: {
      raw: () => ({
        connects: [{ id: "sl-1", kind: "slack", workspace: "ws-1", mode: "multi-session", enabled: true }],
      }),
      updateSoon: async () => {},
    } as any,
    hub: () => ({ toldBots: new Map() }) as any,
  } as any);
  void wc;

  try {
    const onRoute = handlers.get(ROUTE);
    assert.ok(onRoute, "ROUTE handler registered");
    const known = knownOf("sl-1", "st-host");

    // 1. read: true returns host when no connect_threads row exists, and does not insert one.
    const r0 = await onRoute("st-b", { method: ROUTE, connect: known, channel: "C1", threadTs: "10.1", read: true }, "ws-1");
    assert.deepEqual(r0, { ok: true, found: true, station: "st-host" });
    assert.equal(store.connectThreadStation("sl-1", "C1", "10.1"), null);

    // 2. expectedStation CAS mismatch rejects without modifying route.
    await assert.rejects(
      () => onRoute("st-b", { method: ROUTE, connect: known, channel: "C1", threadTs: "10.1", expectedStation: "st-b", station: "st-c" }, "ws-1"),
      /thread route conflict: expected st-b, owned by st-host/,
    );
    assert.equal(store.connectThreadStation("sl-1", "C1", "10.1"), null);

    // 3. expectedStation CAS match updates route to st-b.
    const r1 = await onRoute("st-b", { method: ROUTE, connect: known, channel: "C1", threadTs: "10.1", expectedStation: "st-host", station: "st-b" }, "ws-1");
    assert.deepEqual(r1, { ok: true });
    assert.equal(store.connectThreadStation("sl-1", "C1", "10.1"), "st-b");

    // 4. read: true returns st-b and does not clear or modify it.
    const r2 = await onRoute("st-b", { method: ROUTE, connect: known, channel: "C1", threadTs: "10.1", read: true }, "ws-1");
    assert.deepEqual(r2, { ok: true, found: true, station: "st-b" });
    assert.equal(store.connectThreadStation("sl-1", "C1", "10.1"), "st-b");

    // 5. expectedStation CAS back to host deletes row.
    const r3 = await onRoute("st-b", { method: ROUTE, connect: known, channel: "C1", threadTs: "10.1", expectedStation: "st-b", station: "st-host" }, "ws-1");
    assert.deepEqual(r3, { ok: true });
    assert.equal(store.connectThreadStation("sl-1", "C1", "10.1"), null);

    // 6. Legacy parameterless route (no read, no expectedStation) updates unconditionally.
    const r4 = await onRoute("st-b", { method: ROUTE, connect: known, channel: "C1", threadTs: "10.1", station: "st-c" }, "ws-1");
    assert.deepEqual(r4, { ok: true });
    assert.equal(store.connectThreadStation("sl-1", "C1", "10.1"), "st-c");

    // 7. Empty-string station parity: "" in DB reads as host, and CAS writing "" deletes row.
    store.setConnectThreadStation("sl-1", "C1", "10.2", "");
    const rEmptyRead = await onRoute("st-b", { method: ROUTE, connect: known, channel: "C1", threadTs: "10.2", read: true }, "ws-1");
    assert.deepEqual(rEmptyRead, { ok: true, found: true, station: "st-host" });
    const rEmptyCas = await onRoute("st-b", { method: ROUTE, connect: known, channel: "C1", threadTs: "10.2", expectedStation: "st-host", station: "" }, "ws-1");
    assert.deepEqual(rEmptyCas, { ok: true });
    assert.equal(store.connectThreadStation("sl-1", "C1", "10.2"), null);
  } finally {
    store.close();
  }
});

test("Node handover.begin validates Station connectors, returns stationConnectors: true, and rejects invalid entries", async () => {
  const dir = mkDir("station-conn");
  const store = Store.open(join(dir, "stillfail.db"));
  const fibers = new Fibers("test-sc");
  const learned: any[] = [];
  const ho = new Handover({
    data: dir,
    here: () => ST_DEST,
    home: () => "ws-1",
    roster: () => [{ id: ST_SRC, name: "Src" }, { id: ST_DEST, name: "Dest" }],
    ask: async () => ({}),
    fibers,
    store,
    hub: {
      holdChat: async () => {},
      releaseChat: () => true,
      wakeChat: () => {},
      busy: () => false,
      turnEnded: async () => {},
      drained: async () => {},
      wsOf: () => "ws-1",
    },
    connects: {
      route: async () => {},
      describedFor: () => null,
      learnOf: (known, station, described) => { learned.push({ known, station, described }); },
      kindOf: (id) => (id === "sl-local" ? { kind: "slack", mode: "multi-session" } : null),
      own: () => ["sl-local", `sl-collide@${ST_SRC}`],
      runsOn: () => null,
    },
    jobs: { of: () => [], stop: async () => {}, start: () => {} },
    accounts: { of: () => null, here: () => null },
    reposDir: join(dir, "repos"),
    told: { run: async (_p: any, _t: any, f: any) => f(), heard: () => ({}), reached: () => {}, close: () => {} } as any,
    hold: () => () => {},
  });
  try {
    const answer = ho.answers(() => true);
    // Valid remote Station-hosted routed connector -> learns and returns stationConnectors: true.
    const res = await answer(ST_SRC, {
      method: "handover.begin",
      workspace: "ws-1",
      origin: ST_SRC,
      id: "h-sc-1",
      keys: ["s-1"],
      dataDir: "/src",
      accounts: {},
      connects: {},
      described: [{
        known: { id: "sl-1", origin: ST_SRC },
        station: ST_SRC,
        described: { kind: "slack", workspace: "ws-1", mode: "multi-session" },
      }],
    }, "ws-1");
    assert.equal(res.ok, true);
    assert.equal(res.stationConnectors, true);
    assert.equal(learned.length, 1);

    // Valid return-to-host (station === here) with valid local kindOf -> accepted without calling learnOf again.
    const resHome = await answer(ST_SRC, {
      method: "handover.begin",
      workspace: "ws-1",
      origin: ST_SRC,
      id: "h-sc-2",
      keys: ["s-2"],
      dataDir: "/src",
      accounts: {},
      connects: {},
      described: [{
        known: { id: "sl-local", origin: ST_DEST },
        station: ST_DEST,
        described: { kind: "slack", workspace: "ws-1", mode: "multi-session" },
      }],
    }, "ws-1");
    assert.equal(resHome.ok, true);
    assert.equal(resHome.stationConnectors, true);
    assert.equal(learned.length, 1);

    // Invalid: single-session rejected.
    await assert.rejects(
      () => answer(ST_SRC, {
        method: "handover.begin",
        workspace: "ws-1",
        origin: ST_SRC,
        id: "h-sc-bad1",
        keys: ["s-3"],
        dataDir: "/src",
        accounts: {},
        connects: {},
        described: [{
          known: { id: "sl-1", origin: ST_SRC },
          station: ST_SRC,
          described: { kind: "slack", workspace: "ws-1", mode: "single-session" },
        }],
      }, "ws-1"),
      (err: unknown) => err instanceof Refused && /Local connector for incoming chat is missing or outside this workspace|Invalid Station connector handover/.test(err.message),
    );

    // Invalid: wrong workspace rejected.
    await assert.rejects(
      () => answer(ST_SRC, {
        method: "handover.begin",
        workspace: "ws-1",
        origin: ST_SRC,
        id: "h-sc-bad2",
        keys: ["s-4"],
        dataDir: "/src",
        accounts: {},
        connects: {},
        described: [{
          known: { id: "sl-1", origin: ST_SRC },
          station: ST_SRC,
          described: { kind: "feishu", workspace: "ws-other", mode: "threads" },
        }],
      }, "ws-1"),
      (err: unknown) => err instanceof Refused && /Local connector for incoming chat is missing or outside this workspace|Invalid Station connector handover/.test(err.message),
    );

    // Invalid: non-routed kind (telegram) rejected.
    await assert.rejects(
      () => answer(ST_SRC, {
        method: "handover.begin",
        workspace: "ws-1",
        origin: ST_SRC,
        id: "h-sc-bad3",
        keys: ["s-5"],
        dataDir: "/src",
        accounts: {},
        connects: {},
        described: [{
          known: { id: "tg-1", origin: ST_SRC },
          station: ST_SRC,
          described: { kind: "telegram", workspace: "ws-1", mode: "threads" },
        }],
      }, "ws-1"),
      (err: unknown) => err instanceof Refused && /Local connector for incoming chat is missing or outside this workspace|Invalid Station connector handover/.test(err.message),
    );

    // Invalid: return-to-host when local connect is missing.
    await assert.rejects(
      () => answer(ST_SRC, {
        method: "handover.begin",
        workspace: "ws-1",
        origin: ST_SRC,
        id: "h-sc-bad4",
        keys: ["s-6"],
        dataDir: "/src",
        accounts: {},
        connects: {},
        described: [{
          known: { id: "sl-missing", origin: ST_DEST },
          station: ST_DEST,
          described: { kind: "slack", workspace: "ws-1", mode: "multi-session" },
        }],
      }, "ws-1"),
      (err: unknown) => err instanceof Refused && /Local connector for incoming chat is missing or outside this workspace|Invalid Station connector handover/.test(err.message),
    );

    // Invalid: remote routed connector whose targetId collides with a local own() connector ID.
    await assert.rejects(
      () => answer(ST_SRC, {
        method: "handover.begin",
        workspace: "ws-1",
        origin: ST_SRC,
        id: "h-sc-bad5",
        keys: ["s-7"],
        dataDir: "/src",
        accounts: {},
        connects: {},
        described: [{
          known: { id: "sl-collide", origin: ST_SRC },
          station: ST_SRC,
          described: { kind: "slack", workspace: "ws-1", mode: "multi-session" },
        }],
      }, "ws-1"),
      (err: unknown) => err instanceof Refused && /local connector already uses/.test(err.message),
    );
  } finally {
    await ho.close();
    await fibers.close();
    store.close();
  }
});

test("Node console_only derives real pool profile runtimes (codex->mar, anthropic-api, api-provider) and rejects service/mar profiles", () => {
  const pCodex = { id: "pool-cx", runtime: "codex", access: { kind: "subscription" }, share: { id: "sh-cx", borrowed: true, origin: "pool", workspaces: ["ws-1"] } };
  const pAnt = { id: "pool-ant", access: { kind: "anthropic-api", key: "sk-ant-test" }, share: { id: "sh-ant", borrowed: true, origin: "pool", workspaces: ["ws-1"] } };
  const pOr = { id: "pool-or", access: { kind: "api-provider", provider: "openrouter", key: "sk-or-test" }, share: { id: "sh-or", borrowed: true, origin: "pool", workspaces: ["ws-1"] } };
  const pSvc = { id: "pool-svc", runtime: "claude", access: { kind: "service" }, share: { id: "sh-svc", borrowed: true, origin: "pool", workspaces: ["ws-1"] } };
  const pMar = { id: "pool-mar", runtime: "mar", access: { kind: "subscription" }, share: { id: "sh-mar", borrowed: true, origin: "pool", workspaces: ["ws-1"] } };

  assert.equal(consolePoolProfileForRuntime([pCodex], "ws-1", "ws-1", "mar"), "pool-cx");
  assert.equal(consolePoolProfileForRuntime([pAnt], "ws-1", "ws-1", "claude"), "pool-ant");
  assert.equal(consolePoolProfileForRuntime([pAnt], "ws-1", "ws-1", "dsh"), "pool-ant");
  assert.equal(consolePoolProfileForRuntime([pAnt], "ws-1", "ws-1", "pi"), "pool-ant");
  assert.equal(consolePoolProfileForRuntime([pAnt], "ws-1", "ws-1", "mar"), "pool-ant");
  assert.equal(consolePoolProfileForRuntime([pOr], "ws-1", "ws-1", "dsh"), "pool-or");
  assert.deepEqual(poolProfileRuntimes(pSvc), []);
  assert.deepEqual(poolProfileRuntimes(pMar), []);
  assert.equal(consolePoolProfileForRuntime([pSvc, pMar], "ws-1", "ws-1", "claude"), null);
  assert.equal(consolePoolProfileForRuntime([pSvc, pMar], "ws-1", "ws-1", "mar"), null);
  const rts = consolePoolRuntimes([pCodex, pAnt, pSvc, pMar], "ws-1", "ws-1");
  for (const rt of ["codex", "claude", "dsh", "pi", "mar"]) assert.ok(rts.includes(rt), `expected ${rt} in consolePoolRuntimes`);
});

test("Node console_only rejects cross-station a.own ID collision on both move.accounts and handover.begin", async () => {
  const dir = mkDir("own-collide");
  const profiles = [
    { id: "pool-cc", name: "Pool CC", runtime: "claude", access: { kind: "subscription" }, share: { id: "sh-cc", borrowed: true, origin: "pool", workspaces: ["ws-1"] } },
  ];
  const { store, fibers, moves } = makeMovesTarget({
    dir,
    here: ST_POOL,
    home: "ws-1",
    profiles,
    consoleOnly: true,
  });
  try {
    const answer = moves.answers(() => true);
    const ma = await answer(ST_SRC, {
      method: "move.accounts",
      accounts: {
        [`own:pool-cc@${ST_SRC}`]: { own: `pool-cc@${ST_SRC}`, name: "Src Codex Same Id" },
        [`own:pool-cc-acp@${ST_SRC}`]: { own: `pool-cc@${ST_SRC}`, name: "Src ACP Same Id" },
      },
      runtimes: {
        [`own:pool-cc@${ST_SRC}`]: ["codex"],
        [`own:pool-cc-acp@${ST_SRC}`]: ["acp"],
      },
      machines: {},
    }, "ws-1");
    assert.equal(ma.here[`own:pool-cc@${ST_SRC}`], null, "cross-station codex must not collide with target pool-cc");
    assert.equal(ma.here[`own:pool-cc-acp@${ST_SRC}`], null, "cross-station acp must not collide with target pool-cc");
    assert.deepEqual(ma.consolePoolRuntimes, ["claude"]);

    await assert.rejects(
      () => answer(ST_SRC, {
        method: "handover.begin",
        workspace: "ws-1",
        origin: ST_SRC,
        id: "h-col-cx",
        keys: ["s-cx"],
        dataDir: "/src",
        accounts: { "pool-cc": { own: `pool-cc@${ST_SRC}`, name: "Src Codex" } },
        accountRuntimes: { "pool-cc": ["codex"] },
      }, "ws-1"),
      (err: unknown) => err instanceof Refused && /Monoid Console/.test(err.message) && /Codex/.test(err.message),
    );
    await assert.rejects(
      () => answer(ST_SRC, {
        method: "handover.begin",
        workspace: "ws-1",
        origin: ST_SRC,
        id: "h-col-acp",
        keys: ["s-acp"],
        dataDir: "/src",
        accounts: { "pool-cc": { own: `pool-cc@${ST_SRC}`, name: "Src ACP" } },
        accountRuntimes: { "pool-cc": ["acp"] },
      }, "ws-1"),
      (err: unknown) => err instanceof Refused && /Monoid Console/.test(err.message),
    );
  } finally {
    await moves.close();
    await fibers.close();
    store.close();
  }
});

test("Node scheduler.move on console_only target refuses missing runtime with no orArrive, rejects arriveStopped, and allows matching chat on multi-runtime profile", async () => {
  const dir = mkDir("sched-console");
  const store = Store.open(join(dir, "stillfail.db"));
  const pAnt = { id: "p-ant", name: "Lin Anthropic", access: { kind: "anthropic-api", key: "sk-ant-test" } };
  const sClaude: any = { key: "c-cc", title: "Claude Chat", ws: "ws-1", runtime: "claude", profile: "p-ant", profilePinned: false, workspace: join(dir, "sessions/own/c-cc"), connect: "stillfail", lastActiveAt: 1000, archivedAt: null };
  const sDsh: any = { key: "c-dsh", title: "DSH Chat", ws: "ws-1", runtime: "dsh", profile: "p-ant", profilePinned: false, workspace: join(dir, "sessions/own/c-dsh"), connect: "stillfail", lastActiveAt: 1000, archivedAt: null };
  const rowsByKey = new Map<string, any>([["c-cc", sClaude], ["c-dsh", sDsh]]);
  const movedChats: string[] = [];

  const acctMod = accountsModule({
    used: () => new Map([["p-ant", { own: `p-ant@${ST_SRC}`, name: "Lin Anthropic" }]]),
    usedRuntimes: () => new Map([["p-ant", ["claude", "dsh"]]]),
    shared: () => false,
    moveProfile: async () => ({}),
    ask: async () => ({
      here: { [`own:p-ant@${ST_SRC}`]: null },
      hosts: {},
      machines: {},
      consoleOnly: true,
      consolePoolRuntimes: ["claude"],
    }),
    here: () => ST_SRC,
    data: dir,
    profile: (id) => (id === "p-ant" ? pAnt : undefined),
  });

  const fakeReads = {
    pages: async function* () {
      yield {
        keys: ["c-cc", "c-dsh"],
        rows: () => [sClaude, sDsh],
        session: (k: string) => rowsByKey.get(k) ?? null,
      };
    },
    worktrees: async () => [],
  } as any;

  const chatMod = chatsModule({
    store,
    handover: {
      together: (k: string) => [k],
      accountsOf: () => new Map([["p-ant", { own: `p-ant@${ST_SRC}`, name: "Lin Anthropic" }]]),
      pastLeft: () => [],
      linkedRooms: async () => new Set<string>(),
      check: () => null,
      comingIn: () => [],
      canPause: () => false,
      pause: () => {},
      paused: () => false,
      resume: () => {},
      switching: () => false,
      movingHeld: () => false,
      abandon: () => {},
      outOf: () => null,
      comingFrom: () => null,
      handOver: async (k: string) => { movedChats.push(k); },
      arrived: async () => true,
    } as any,
    hub: { holdChat: async () => {}, releaseChat: () => true, busy: () => false },
    jobs: { keep: async () => {}, startKept: async () => {} },
    ask: async (_to, req) => (req.method === "move.chats.live" ? { live: [], name: "Pool" } : {}),
    here: () => ST_SRC,
    kindOf: () => null,
    vaultsOf: () => new Map(),
    reads: () => fakeReads,
    consolePoolTarget: (ws, to, reads) => acctMod.consolePoolTarget(ws, to, reads),
  });

  const emptyMod = (id: string) => ({
    id,
    needs: [],
    plan: async () => [],
    move: async () => {},
    back: async () => {},
    state: () => ({ state: "here" as const }),
  });

  const sched = new Scheduler({
    data: dir,
    modules: [acctMod, chatMod, emptyMod("connects"), emptyMod("repos"), emptyMod("vault")],
    now: () => 1000,
    tellArrived: async () => {},
  });

  try {
    // 1. Missing runtime (dsh): refused cleanly with consolePoolMissing and NO orArrive hint.
    const r1 = await sched.move("ws-1", ST_POOL, { module: "chats", item: "c-dsh", withNeeds: true });
    assert.equal(r1.done.length, 0);
    assert.equal(r1.refused.length, 1);
    assert.match(r1.refused[0]!.why, /Monoid Console/);
    assert.doesNotMatch(r1.refused[0]!.why, /arriveStopped/i, "must NOT suggest dead-end arriveStopped");

    // 2. arriveStopped: true ALSO lands cleanly in refused (not stopped/moved).
    const r2 = await sched.move("ws-1", ST_POOL, { module: "chats", item: "c-dsh", withNeeds: true, arriveStopped: true });
    assert.equal(r2.done.length, 0);
    assert.equal(r2.stopped.length, 0);
    assert.equal(r2.refused.length, 1);
    assert.match(r2.refused[0]!.why, /Monoid Console/);

    // 3. Matching runtime (claude) on the SAME multi-runtime source profile moves cleanly!
    const r3 = await sched.move("ws-1", ST_POOL, { module: "chats", item: "c-cc", withNeeds: true });
    assert.equal(r3.refused.length, 0);
    assert.equal(r3.done.length, 1);
    assert.deepEqual(movedChats, ["c-cc"]);
  } finally {
    store.close();
  }
});

test("Node move.accounts sends workspace and filters dual-workspace pool accounts symmetrically", async () => {
  const dir = mkDir("dual-ws");
  const profiles = [
    { id: "pool-a-cc", name: "Pool A Claude", runtime: "claude", access: { kind: "subscription" }, share: { id: "sh-a", borrowed: true, origin: "pool", workspaces: ["ws-a"] } },
    { id: "pool-b-cx", name: "Pool B Codex", runtime: "codex", access: { kind: "subscription" }, share: { id: "sh-b", borrowed: true, origin: "pool", workspaces: ["ws-b"] } },
  ];
  const { store, fibers, moves } = makeMovesTarget({
    dir,
    here: ST_POOL,
    home: "ws-a",
    profiles,
    consoleOnly: true,
  });
  try {
    const answer = moves.answers(() => true);
    const seenWorkspaces: string[] = [];
    const srcProfiles: Record<string, Json> = {
      "p-cc": { id: "p-cc", name: "Src Claude", runtime: "claude", access: { kind: "subscription" } },
      "p-cx": { id: "p-cx", name: "Src Codex", runtime: "codex", access: { kind: "subscription" } },
    };
    const acctMod = accountsModule({
      used: () => new Map([
        ["p-cc", { own: `p-cc@${ST_SRC}`, name: "Src Claude" }],
        ["p-cx", { own: `p-cx@${ST_SRC}`, name: "Src Codex" }],
      ]),
      shared: () => false,
      moveProfile: async () => ({}),
      ask: async (_to, req) => {
        seenWorkspaces.push(String(req.workspace ?? ""));
        return await answer(ST_SRC, req, req.workspace);
      },
      here: () => ST_SRC,
      data: dir,
      profile: (id) => srcProfiles[id],
    });

    await acctMod.plan("ws-b", ST_POOL);
    const poolB = acctMod.consolePoolTarget("ws-b", ST_POOL);
    assert.ok(poolB?.runtimes?.has("codex"), "ws-b allows codex");
    assert.ok(!poolB?.runtimes?.has("claude"), "ws-b refuses claude");

    await acctMod.plan("ws-a", ST_POOL);
    const poolA = acctMod.consolePoolTarget("ws-a", ST_POOL);
    assert.ok(poolA?.runtimes?.has("claude"), "ws-a allows claude");
    assert.ok(!poolA?.runtimes?.has("codex"), "ws-a refuses codex");

    assert.deepEqual(seenWorkspaces, ["ws-b", "ws-a"], "move.accounts must explicitly carry workspace");
  } finally {
    await moves.close();
    await fibers.close();
    store.close();
  }
});

test("Node concurrent Scheduler.plan calls keep per-plan accountsModule snapshots isolated", async () => {
  const dir = mkDir("concurrent-plan");
  const store = Store.open(join(dir, "stillfail.db"));
  const ST_B = "d".repeat(64);
  const ST_C = "e".repeat(64);
  const pCx = { id: "p-cx", name: "Lin Codex", runtime: "codex", access: { kind: "subscription" } };
  const sCx: any = { key: "c-cx", title: "Codex Chat", ws: "ws-1", runtime: "codex", profile: "p-cx", profilePinned: false, workspace: join(dir, "sessions/own/c-cx"), connect: "stillfail", lastActiveAt: 1000, archivedAt: null };
  const makeReads = () => ({
    load: async () => {},
    loaded: () => [],
    pages: async function* () {
      yield { keys: ["c-cx"], rows: () => [sCx], session: (k: string) => (k === "c-cx" ? sCx : null) };
    },
    worktrees: async () => [],
  }) as any;

  let releaseB!: () => void;
  const bGate = new Promise<void>((r) => {
    releaseB = r;
  });
  const acctMod = accountsModule({
    used: () => new Map([["p-cx", { own: `p-cx@${ST_SRC}`, name: "Lin Codex" }]]),
    usedRuntimes: () => new Map([["p-cx", ["codex"]]]),
    shared: () => false,
    moveProfile: async () => ({}),
    ask: async (to) => {
      if (to === ST_B) {
        await bGate;
        return { here: { [`own:p-cx@${ST_SRC}`]: null }, hosts: {}, machines: {}, consoleOnly: true, consolePoolRuntimes: ["claude"] };
      }
      releaseB();
      return { here: { [`own:p-cx@${ST_SRC}`]: "pool-cx" }, hosts: { [`own:p-cx@${ST_SRC}`]: false }, machines: {}, consoleOnly: true, consolePoolRuntimes: ["codex"] };
    },
    here: () => ST_SRC,
    data: dir,
    profile: (id) => (id === "p-cx" ? pCx : undefined),
    shareMoves: { move: async () => ({ id: "x" }), unshare: async () => true, lend: async () => ({ share: "s", made: true, widened: false }), unlend: async () => {} },
  });

  const chatMod = chatsModule({
    store,
    handover: {
      together: (k: string) => [k],
      accountsOf: () => new Map([["p-cx", { own: `p-cx@${ST_SRC}`, name: "Lin Codex" }]]),
      pastLeft: () => [],
      linkedRooms: async () => new Set<string>(),
      check: () => null,
      comingIn: () => [],
      canPause: () => false,
      pause: () => {},
      paused: () => false,
      resume: () => {},
      switching: () => false,
      movingHeld: () => false,
      abandon: () => {},
      outOf: () => null,
      comingFrom: () => null,
      handOver: async () => {},
      arrived: async () => true,
    } as any,
    hub: { holdChat: async () => {}, releaseChat: () => true, busy: () => false },
    jobs: { keep: async () => {}, startKept: async () => {} },
    ask: async (_to, req) => (req.method === "move.chats.live" ? { live: [], name: "Peer" } : {}),
    here: () => ST_SRC,
    kindOf: () => null,
    vaultsOf: () => new Map(),
    reads: () => makeReads(),
    consolePoolTarget: (ws, to, reads) => acctMod.consolePoolTarget(ws, to, reads),
  });
  const emptyMod = (id: string) => ({ id, needs: [], plan: async () => [], move: async () => {}, back: async () => {}, state: () => ({ state: "here" as const }) });
  const sched = new Scheduler({
    data: dir,
    modules: [acctMod, chatMod, emptyMod("connects"), emptyMod("repos"), emptyMod("vault")],
    reads: () => makeReads(),
    now: () => 1000,
    tellArrived: async () => {},
  });
  try {
    const [planB, planC] = await Promise.all([sched.plan("ws-1", ST_B), sched.plan("ws-1", ST_C)]);
    const chatB = planB.items.find((x) => x.module === "chats" && x.id === "c-cx")!;
    const chatC = planC.items.find((x) => x.module === "chats" && x.id === "c-cx")!;
    const acctItem = planB.items.find((x) => x.module === "accounts")!;
    assert.match(chatB.cannot ?? "", /Monoid Console/, "B plan must keep consolePoolMissing");
    assert.deepEqual(chatB.needs, [], "B plan must have empty account needs");
    assert.equal(acctMod.canLend?.(acctItem, { ws: "ws-1", to: ST_B }), false, "B canLend must stay false");
    assert.equal(chatC.cannot, undefined, "C plan must allow codex chat");
  } finally {
    store.close();
  }
});

test("Node console_only handover.begin blocks deleted active nowhere accounts and validates sessionRuntimes; runtime_sessions conflict clears on rebound", async () => {
  const dir = mkDir("gone-active");
  const profiles = [
    { id: "pool-cc", name: "Pool CC", runtime: "claude", access: { kind: "subscription" }, share: { id: "sh-cc", borrowed: true, origin: "pool", workspaces: ["ws-1"] } },
  ];
  const { store, fibers, moves } = makeMovesTarget({ dir, here: ST_POOL, home: "ws-1", profiles, consoleOnly: true });
  try {
    const answer = moves.answers(() => true);
    await assert.rejects(
      () => answer(ST_SRC, {
        method: "handover.begin",
        workspace: "ws-1",
        origin: ST_SRC,
        id: "h-gone-miss",
        keys: ["s-1"],
        dataDir: "/src",
        accounts: { gone: { name: "gone" } },
        nowhere: ["gone"],
        activeAccounts: ["gone"],
        accountRuntimes: { gone: ["codex"] },
      }, "ws-1"),
      (err: unknown) => err instanceof Refused && /Monoid Console/.test(err.message) && /Codex/.test(err.message),
    );
    await assert.rejects(
      () => answer(ST_SRC, {
        method: "handover.begin",
        workspace: "ws-1",
        origin: ST_SRC,
        id: "h-legacy-acp",
        keys: ["s-2"],
        dataDir: "/src",
        accounts: { gone: { name: "gone" } },
        nowhere: ["gone"],
        accountRuntimes: { gone: ["acp"] },
      }, "ws-1"),
      (err: unknown) => err instanceof Refused && /Monoid Console/.test(err.message),
    );
    await assert.rejects(
      () => answer(ST_SRC, {
        method: "handover.begin",
        workspace: "ws-1",
        origin: ST_SRC,
        id: "h-empty-prof-acp",
        keys: ["s-3"],
        dataDir: "/src",
        accounts: {},
        sessionRuntimes: ["acp"],
      }, "ws-1"),
      (err: unknown) => err instanceof Refused && /Monoid Console/.test(err.message),
    );
    const okGone = await answer(ST_SRC, {
      method: "handover.begin",
      workspace: "ws-1",
      origin: ST_SRC,
      id: "h-gone-ok",
      keys: ["s-4"],
      dataDir: "/src",
      accounts: { gone: { name: "gone" }, hist: { name: "hist" } },
      nowhere: ["gone", "hist"],
      activeAccounts: ["gone"],
      accountRuntimes: { gone: ["claude"] },
      sessionRuntimes: ["claude"],
    }, "ws-1");
    assert.equal(okGone.ok, true);

    // runtime_sessions conflict update: explicit clear on rebound unmapped runtime vs preserve on non-rebound NULL.
    const ctx = newCtx({
      from: ST_SRC,
      here: ST_POOL,
      fromData: "/src",
      toData: dir,
      connects: {},
      profiles: { "src-multi": "pool-cc" },
      consoleRebound: ["src-multi"],
      consoleRuntimeProfiles: { claude: "pool-cc" },
      ws: "coming:ws-1",
    });
    const touched = { sessions: new Set<string>(), threads: new Set<number>() };
    store.db.prepare("INSERT INTO sessions (key, title, ws, runtime, profile, workspace, connect, scope, token, created_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("s-conf", "Conf", "ws-1", "claude", "pool-cc", "/tmp/w", "stillfail", "s-conf", "tok", 1000, 1000);
    store.db.prepare("INSERT INTO runtime_sessions (session_key, id, runtime, profile, at) VALUES (?, ?, ?, ?, ?)").run("s-conf", "rs-clear", "codex", "previous-cx", 1000);
    store.db.prepare("INSERT INTO runtime_sessions (session_key, id, runtime, profile, at) VALUES (?, ?, ?, ?, ?)").run("s-conf", "rs-keep", "codex", "previous-cx", 1000);
    importRows(store.db, ctx, "runtime_sessions", [
      { session_key: "s-conf", id: "rs-clear", runtime: "codex", profile: "src-multi", at: 2000 },
      { session_key: "s-conf", id: "rs-keep", runtime: "codex", profile: null, at: 2000 },
    ], touched);
    const rsClear = store.db.prepare("SELECT profile FROM runtime_sessions WHERE session_key = ? AND id = ?").get("s-conf", "rs-clear") as any;
    const rsKeep = store.db.prepare("SELECT profile FROM runtime_sessions WHERE session_key = ? AND id = ?").get("s-conf", "rs-keep") as any;
    assert.equal(rsClear.profile, null, "rebound unmapped runtime conflict must clear stale profile to NULL");
    assert.equal(rsKeep.profile, "previous-cx", "non-rebound NULL conflict must preserve previous-cx");
  } finally {
    await moves.close();
    await fibers.close();
    store.close();
  }
});

test("Node handover.begin return-to-host verifies ownIn(ws) and accountsModule omits third-station double-borrowed profiles under consoleOnly", async () => {
  const dir = mkDir("ownin-third");
  const store = Store.open(join(dir, "stillfail.db"));
  const fibers = new Fibers("test-ownin");
  const ho = new Handover({
    data: dir,
    here: () => ST_DEST,
    home: () => "ws-1",
    roster: () => [{ id: ST_SRC, name: "Src" }, { id: ST_DEST, name: "Dest" }],
    ask: async () => ({}),
    fibers,
    store,
    hub: { holdChat: async () => {}, releaseChat: () => true, wakeChat: () => {}, busy: () => false, turnEnded: async () => {}, drained: async () => {}, wsOf: () => "ws-1" },
    connects: {
      route: async () => {},
      describedFor: () => null,
      learnOf: () => {},
      kindOf: (id) => (id === "sl-ws1" || id === "sl-other-ws" || id === "sl-remote-cache" ? { kind: "slack", mode: "multi-session" } : null),
      own: () => ["sl-ws1", "sl-other-ws"],
      ownIn: (ws) => (ws === "ws-1" ? [{ id: "sl-ws1", name: "WS1 Slack", kind: "slack", mode: "multi-session" }] : [{ id: "sl-other-ws", name: "Other WS Slack", kind: "slack", mode: "multi-session" }]),
      runsOn: () => null,
    },
    jobs: { of: () => [], stop: async () => {}, start: () => {} },
    accounts: { of: () => null, here: () => null },
    reposDir: join(dir, "repos"),
    told: { run: async (_p: any, _t: any, f: any) => f(), heard: () => ({}), reached: () => {}, close: () => {} } as any,
    hold: () => () => {},
  });
  try {
    const answer = ho.answers(() => true);
    // In-workspace routed return-to-host succeeds.
    const okHome = await answer(ST_SRC, {
      method: "handover.begin",
      workspace: "ws-1",
      origin: ST_SRC,
      id: "h-ownin-ok",
      keys: ["s-1"],
      dataDir: "/src",
      accounts: {},
      connects: {},
      described: [{ known: { id: "sl-ws1", origin: ST_DEST }, station: ST_DEST, described: { kind: "slack", workspace: "ws-1", mode: "multi-session" } }],
    }, "ws-1");
    assert.equal(okHome.stationConnectors, true);

    // Local connector moved to another workspace is rejected.
    await assert.rejects(
      () => answer(ST_SRC, {
        method: "handover.begin",
        workspace: "ws-1",
        origin: ST_SRC,
        id: "h-ownin-other",
        keys: ["s-2"],
        dataDir: "/src",
        accounts: {},
        connects: {},
        described: [{ known: { id: "sl-other-ws", origin: ST_DEST }, station: ST_DEST, described: { kind: "slack", workspace: "ws-1", mode: "multi-session" } }],
      }, "ws-1"),
      (err: unknown) => err instanceof Refused && /missing or outside this workspace/.test(err.message),
    );

    // Remote-only cached connector (not in ownIn) is rejected.
    await assert.rejects(
      () => answer(ST_SRC, {
        method: "handover.begin",
        workspace: "ws-1",
        origin: ST_SRC,
        id: "h-ownin-cache",
        keys: ["s-3"],
        dataDir: "/src",
        accounts: {},
        connects: {},
        described: [{ known: { id: "sl-remote-cache", origin: ST_DEST }, station: ST_DEST, described: { kind: "slack", workspace: "ws-1", mode: "multi-session" } }],
      }, "ws-1"),
      (err: unknown) => err instanceof Refused && /missing or outside this workspace/.test(err.message),
    );

    // Non-routed stoppedFor connect return-to-host still allowed.
    const okStopped = await answer(ST_SRC, {
      method: "handover.begin",
      workspace: "ws-1",
      origin: ST_SRC,
      id: "h-ownin-stop",
      keys: ["s-4"],
      dataDir: "/src",
      accounts: {},
      connects: {},
      stoppedFor: { module: "connects", id: `tg-1@${ST_DEST}` },
      described: [{ known: { id: "tg-1", origin: ST_DEST }, station: ST_DEST, described: { kind: "telegram", workspace: "ws-1", mode: "threads" } }],
    }, "ws-1");
    assert.equal(okStopped.ok, true);

    // Third-station double-borrowed profile omitted via `neither` even under consoleOnly.
    const mod = accountsModule({
      used: () => new Map([["p-3rd", { share: "sh-3rd", name: "Shared 3rd" }]]),
      shared: () => true,
      moveProfile: async () => ({}),
      ask: async () => ({ here: { "share:sh-3rd": "pool-3rd" }, hosts: { "share:sh-3rd": false }, machines: {}, consoleOnly: true, consolePoolRuntimes: ["claude"] }),
      here: () => ST_SRC,
      data: dir,
      profile: () => ({ id: "p-3rd", runtime: "claude", share: { id: "sh-3rd", borrowed: true, host: "st-third" } }),
    });
    const items = await mod.plan("ws-1", ST_POOL);
    assert.equal(items.length, 0, "third-station double-borrowed profile must be omitted via neither under consoleOnly");
  } finally {
    await ho.close();
    await fibers.close();
    store.close();
  }
});

test("Node scheduler.move refuses console_only chat with zero dependency/stop/handover side effects while explicit connect and all:true still move", async () => {
  const dir = mkDir("zero-side-effects");
  const store = Store.open(join(dir, "stillfail.db"));
  const pCx = { id: "p-cx", name: "Lin Codex", runtime: "codex", access: { kind: "subscription" } };
  const sCx = { key: "c-cx", ws: "ws-1", profile: "p-cx", runtime: "codex", title: "Codex Chat", connect: "sl-single", thread: "sl-single/T1", archivedAt: null } as any;
  const makeReads = () => ({
    load: async () => {},
    loaded: () => [],
    pages: async function* () {
      yield { keys: ["c-cx"], rows: () => [sCx], session: (k: string) => (k === "c-cx" ? sCx : null) };
    },
    worktrees: async () => [],
  }) as any;

  const calls = { stop: 0, connMove: 0, connBack: 0, vaultMove: 0, lend: 0, handover: 0 };
  const acctMod = accountsModule({
    used: () => new Map([["p-cx", { own: `p-cx@${ST_SRC}`, name: "Lin Codex" }]]),
    usedRuntimes: () => new Map([["p-cx", ["codex"]]]),
    shared: () => false,
    moveProfile: async () => ({}),
    ask: async () => ({ here: { [`own:p-cx@${ST_SRC}`]: null }, hosts: {}, machines: {}, consoleOnly: true, consolePoolRuntimes: ["claude"] }),
    here: () => ST_SRC,
    data: dir,
    profile: (id) => (id === "p-cx" ? pCx : undefined),
    shareMoves: {
      move: async () => ({ id: "x" }),
      unshare: async () => true,
      lend: async () => {
        calls.lend++;
        return { share: "s", made: true, widened: false };
      },
      unlend: async () => {},
    },
  });
  const connMod = {
    id: "connects",
    needs: [],
    plan: async () => [{ module: "connects", id: `sl-single@${ST_SRC}`, label: "Single Slack", needs: [] }],
    move: async () => { calls.connMove++; },
    back: async () => { calls.connBack++; },
    state: () => ({ state: "here" as const }),
  };
  const vaultMod = {
    id: "vault",
    needs: [],
    plan: async () => [{ module: "vault", id: "lin@example.com", label: "Lin Vault", needs: [] }],
    move: async () => { calls.vaultMove++; },
    back: async () => {},
    state: () => ({ state: "here" as const }),
  };
  const chatMod = chatsModule({
    store,
    handover: {
      together: (k: string) => [k],
      accountsOf: () => new Map([["p-cx", { own: `p-cx@${ST_SRC}`, name: "Lin Codex" }]]),
      pastLeft: () => [],
      linkedRooms: async () => new Set<string>(),
      check: () => null,
      comingIn: () => [],
      canPause: () => false,
      pause: () => {},
      paused: () => false,
      resume: () => {},
      switching: () => false,
      movingHeld: () => false,
      abandon: () => {},
      outOf: () => null,
      comingFrom: () => null,
      handOver: async () => { calls.handover++; },
      arrived: async () => true,
    } as any,
    hub: { holdChat: async () => {}, releaseChat: () => true, busy: () => false },
    jobs: { keep: async () => {}, startKept: async () => {} },
    ask: async (_to, req) => (req.method === "move.chats.live" ? { live: [], name: "Pool" } : {}),
    here: () => ST_SRC,
    kindOf: () => ({ id: `sl-single@${ST_SRC}`, kind: "slack", mode: "single-session" }),
    vaultsOf: () => new Map([["c-cx", ["lin@example.com"]]]),
    reads: () => makeReads(),
    consolePoolTarget: (ws, to, reads) => acctMod.consolePoolTarget(ws, to, reads),
  });
  const origStop = chatMod.stop;
  chatMod.stop = async (item, waitsFor) => {
    calls.stop++;
    if (origStop !== undefined) await origStop(item, waitsFor);
  };
  const emptyMod = (id: string) => ({ id, needs: [], plan: async () => [], move: async () => {}, back: async () => {}, state: () => ({ state: "here" as const }) });
  const sched = new Scheduler({
    data: dir,
    modules: [acctMod, chatMod, connMod, emptyMod("repos"), vaultMod],
    reads: () => makeReads(),
    now: () => 1000,
    tellArrived: async () => {},
  });
  try {
    const plan = await sched.plan("ws-1", ST_POOL);
    const plannedChat = plan.items.find((x) => x.module === "chats" && x.id === "c-cx")!;
    assert.ok(plannedChat.needs.some((n) => n.module === "connects" && n.id === `sl-single@${ST_SRC}`), "plan must include real connect need");
    assert.ok(plannedChat.needs.some((n) => n.module === "vault" && n.id === "lin@example.com"), "plan must include real vault need");
    assert.match(plannedChat.cannot ?? "", /Monoid Console/, "plan must mark consolePoolMissing");
    for (const arriveStopped of [false, true]) {
      const out = await sched.move("ws-1", ST_POOL, { module: "chats", item: "c-cx", withNeeds: true, arriveStopped });
      assert.equal(out.done.length, 0, `arriveStopped=${arriveStopped}: done must be empty`);
      assert.equal(out.stopped.length, 0, `arriveStopped=${arriveStopped}: stopped must be empty`);
      assert.equal(out.returned, undefined, `arriveStopped=${arriveStopped}: returned must be undefined`);
      assert.equal(out.failed, null, `arriveStopped=${arriveStopped}: failed must be null`);
      assert.equal(out.refused.length, 1, `arriveStopped=${arriveStopped}: refused must have 1 chat`);
      assert.match(out.refused[0]!.why, /Monoid Console/);
      assert.match(out.refused[0]!.why, /Codex/);
      assert.deepEqual(calls, { stop: 0, connMove: 0, connBack: 0, vaultMove: 0, lend: 0, handover: 0 }, `arriveStopped=${arriveStopped}: zero side effects`);
    }
    // Explicit connector move still moves connector.
    const outConn = await sched.move("ws-1", ST_POOL, { module: "connects", item: `sl-single@${ST_SRC}` });
    assert.equal(outConn.failed, null);
    assert.equal(calls.connMove, 1, "explicit connector move must still run");
    // Whole-station move (`all: true`) still moves connector while refusing the chat.
    const outAll = await sched.move("ws-1", ST_POOL, { all: true });
    assert.equal(outAll.failed, null);
    assert.equal(calls.connMove, 2, "all:true must still move connector");
    assert.equal(calls.handover, 0, "all:true must not handover refused chat");
  } finally {
    store.close();
  }
});

test("Node zero-local-accounts ACP/Codex chat probes move.accounts and refuses cleanly on console_only target", async () => {
  const dir = mkDir("zero-accounts");
  const store = Store.open(join(dir, "stillfail.db"));
  const sAcp = { key: "c-acp", ws: "ws-1", profile: "", runtime: "acp", title: "ACP Chat", thread: null, archivedAt: null } as any;
  const page = { keys: ["c-acp"], rows: () => [sAcp], session: (k: string) => (k === "c-acp" ? sAcp : null) };
  const makeReads = () => ({
    load: async () => {},
    loaded: () => [page],
    pages: async function* () { yield page; },
    worktrees: async () => [],
  }) as any;

  let moveAccountsCalls = 0;
  let handoverCalls = 0;
  const acctMod = accountsModule({
    used: () => new Map(),
    usedRuntimes: () => new Map(),
    hasActiveRuntimes: () => true,
    shared: () => false,
    moveProfile: async () => ({}),
    ask: async (_to, req) => {
      if (req.method === "move.accounts") moveAccountsCalls++;
      return { here: {}, hosts: {}, machines: {}, consoleOnly: true, consolePoolRuntimes: ["claude"] };
    },
    here: () => ST_SRC,
    data: dir,
    profile: () => undefined,
  });
  const chatMod = chatsModule({
    store,
    handover: {
      together: (k: string) => [k],
      accountsOf: () => new Map(),
      pastLeft: () => [],
      linkedRooms: async () => new Set<string>(),
      check: () => null,
      comingIn: () => [],
      canPause: () => false,
      pause: () => {},
      paused: () => false,
      resume: () => {},
      switching: () => false,
      movingHeld: () => false,
      abandon: () => {},
      outOf: () => null,
      comingFrom: () => null,
      handOver: async () => { handoverCalls++; },
      arrived: async () => true,
    } as any,
    hub: { holdChat: async () => {}, releaseChat: () => true, busy: () => false },
    jobs: { keep: async () => {}, startKept: async () => {} },
    ask: async (_to, req) => (req.method === "move.chats.live" ? { live: [], name: "Pool" } : {}),
    here: () => ST_SRC,
    kindOf: () => null,
    vaultsOf: () => new Map(),
    reads: () => makeReads(),
    consolePoolTarget: (ws, to, reads) => acctMod.consolePoolTarget(ws, to, reads),
  });
  const emptyMod = (id: string) => ({ id, needs: [], plan: async () => [], move: async () => {}, back: async () => {}, state: () => ({ state: "here" as const }) });
  const sched = new Scheduler({
    data: dir,
    modules: [acctMod, chatMod, emptyMod("connects"), emptyMod("repos"), emptyMod("vault")],
    reads: () => makeReads(),
    now: () => 1000,
    tellArrived: async () => {},
  });
  try {
    const plan = await sched.plan("ws-1", ST_POOL);
    assert.equal(moveAccountsCalls, 1, "move.accounts must be probed even with zero local accounts");
    const chat = plan.items.find((x) => x.module === "chats" && x.id === "c-acp")!;
    assert.match(chat.cannot ?? "", /Monoid Console/, "zero-account ACP chat must be marked consolePoolMissing");
    const out = await sched.move("ws-1", ST_POOL, { module: "chats", item: "c-acp", withNeeds: true });
    assert.equal(out.failed, null);
    assert.equal(out.refused.length, 1);
    assert.match(out.refused[0]!.why, /Monoid Console/);
    assert.equal(handoverCalls, 0);
  } finally {
    store.close();
  }
});

test("Node move.accounts Refused fails closed for empty/deleted-no-history profile chats with zero side effects while legacy peer allows", async () => {
  const dir = mkDir("probe-err-unasked");
  const store = Store.open(join(dir, "stillfail.db"));
  const sEmpty = { key: "c-empty", ws: "ws-1", profile: "", runtime: "codex", title: "Empty Profile Chat", connect: "sl-single", thread: "sl-single/T1", archivedAt: null } as any;
  const sGone = { key: "c-gone", ws: "ws-1", profile: "gone", runtime: "codex", title: "Gone Profile Chat", connect: "sl-single", thread: "sl-single/T2", archivedAt: null } as any;
  const rows = [sEmpty, sGone];
  const page = {
    keys: ["c-empty", "c-gone"],
    rows: () => rows,
    session: (k: string) => rows.find((r) => r.key === k) ?? null,
  };
  const makeReads = () => ({
    load: async () => {},
    loaded: () => [page],
    pages: async function* () { yield page; },
    worktrees: async () => [],
  }) as any;

  let failAccounts = true;
  const calls = { stop: 0, connMove: 0, connBack: 0, vaultMove: 0, lend: 0, handover: 0 };
  const acctMod = accountsModule({
    used: () => new Map([["gone", null]]),
    usedRuntimes: () => new Map([["gone", ["codex"]]]),
    hasActiveRuntimes: () => true,
    shared: () => false,
    moveProfile: async () => ({}),
    ask: async (_to, req) => {
      if (req.method === "move.accounts") {
        if (failAccounts) throw new Refused("peer accounts refused");
        return { here: {}, hosts: {}, machines: {} };
      }
      return {};
    },
    here: () => ST_SRC,
    data: dir,
    profile: () => undefined,
    shareMoves: {
      move: async () => ({ id: "x" }),
      unshare: async () => true,
      lend: async () => {
        calls.lend++;
        return { share: "s", made: true, widened: false };
      },
      unlend: async () => {},
    },
  });
  const connMod = {
    id: "connects",
    needs: [],
    plan: async () => [{ module: "connects", id: `sl-single@${ST_SRC}`, label: "Single Slack", needs: [] }],
    move: async () => { calls.connMove++; },
    back: async () => { calls.connBack++; },
    state: () => ({ state: "here" as const }),
  };
  const vaultMod = {
    id: "vault",
    needs: [],
    plan: async () => [{ module: "vault", id: "lin@example.com", label: "Lin Vault", needs: [] }],
    move: async () => { calls.vaultMove++; },
    back: async () => {},
    state: () => ({ state: "here" as const }),
  };
  const chatMod = chatsModule({
    store,
    handover: {
      together: (k: string) => [k],
      accountsOf: (ks: string[]) => (ks.includes("c-gone") ? new Map([["gone", null]]) : new Map()),
      pastLeft: () => [],
      linkedRooms: async () => new Set<string>(),
      check: () => null,
      comingIn: () => [],
      canPause: () => false,
      pause: () => {},
      paused: () => false,
      resume: () => {},
      switching: () => false,
      movingHeld: () => false,
      abandon: () => {},
      outOf: () => null,
      comingFrom: () => null,
      handOver: async () => { calls.handover++; },
      arrived: async () => true,
    } as any,
    hub: { holdChat: async () => {}, releaseChat: () => true, busy: () => false },
    jobs: { keep: async () => {}, startKept: async () => {} },
    ask: async (_to, req) => (req.method === "move.chats.live" ? { live: [], name: "Peer" } : {}),
    here: () => ST_SRC,
    kindOf: () => ({ id: `sl-single@${ST_SRC}`, kind: "slack", mode: "single-session" }),
    vaultsOf: () => new Map([["c-empty", ["lin@example.com"]], ["c-gone", ["lin@example.com"]]]),
    reads: () => makeReads(),
    consolePoolTarget: (ws, to, reads) => acctMod.consolePoolTarget(ws, to, reads),
    accountsProbeError: (ws, to, reads) => acctMod.accountsProbeError(ws, to, reads),
  });
  const origStop = chatMod.stop;
  chatMod.stop = async (item, waitsFor) => {
    calls.stop++;
    if (origStop !== undefined) await origStop(item, waitsFor);
  };
  const emptyMod = (id: string) => ({ id, needs: [], plan: async () => [], move: async () => {}, back: async () => {}, state: () => ({ state: "here" as const }) });
  const sched = new Scheduler({
    data: dir,
    modules: [acctMod, chatMod, connMod, emptyMod("repos"), vaultMod],
    reads: () => makeReads(),
    now: () => 1000,
    tellArrived: async () => {},
  });
  try {
    const errPlan = await sched.plan("ws-1", ST_POOL);
    for (const key of ["c-empty", "c-gone"]) {
      const chat = errPlan.items.find((x) => x.module === "chats" && x.id === key)!;
      assert.ok(chat.needs.some((n) => n.module === "connects" && n.id === `sl-single@${ST_SRC}`), `${key} plan must keep connect need`);
      assert.ok(chat.needs.some((n) => n.module === "vault" && n.id === "lin@example.com"), `${key} plan must keep vault need`);
      assert.ok(typeof chat.cannot === "string" && chat.cannot.length > 0, `${key} plan must set cannot on move.accounts failure`);
      assert.equal(chat.again, true, `${key} plan must mark again=true`);
      for (const arriveStopped of [false, true]) {
        const out = await sched.move("ws-1", ST_POOL, { module: "chats", item: key, withNeeds: true, arriveStopped });
        assert.equal(out.failed, null, `${key} arriveStopped=${arriveStopped}: failed must be null`);
        assert.deepEqual(out.done, [], `${key} arriveStopped=${arriveStopped}: done must be empty`);
        assert.deepEqual(out.stopped, [], `${key} arriveStopped=${arriveStopped}: stopped must be empty`);
        assert.equal(out.refused.length, 1, `${key} arriveStopped=${arriveStopped}: refused must have 1 chat`);
        assert.deepEqual(calls, { stop: 0, connMove: 0, connBack: 0, vaultMove: 0, lend: 0, handover: 0 }, `${key} arriveStopped=${arriveStopped}: zero side effects`);
      }
    }
    // Control group: legacy peer answering { here: {}, hosts: {}, machines: {} } (no consoleOnly) must NOT refuse.
    failAccounts = false;
    const legacyPlan = await sched.plan("ws-1", ST_POOL);
    const legacyEmpty = legacyPlan.items.find((x) => x.module === "chats" && x.id === "c-empty")!;
    assert.equal(legacyEmpty.cannot, undefined, "legacy peer without consoleOnly must not refuse empty-profile chat");
  } finally {
    store.close();
  }
});

function makeConnectsHarness(opts: {
  station: string;
  other: string;
  peers?: string[];
  rawConfig: Json;
  isConsoleOnly?: boolean;
  ask: (to: string, req: Json) => Promise<Json>;
}) {
  const dir = mkDir(`wc-${opts.station.slice(0, 6)}`);
  const store = Store.open(join(dir, "stillfail.db"));
  const handlers = new Map<string, (from: string, req: Json, ws?: string) => Promise<Json>>();
  const bus = {
    ask: opts.ask,
    on: (method: string, inbox: (from: string, req: Json, ws?: string) => Promise<Json>) => {
      handlers.set(method, inbox);
    },
  };
  let raw = structuredClone(opts.rawConfig);
  const config = {
    raw: () => raw,
    updateSoon: async (f: (r: Json) => void) => {
      f(raw);
    },
  };
  const wc = new WorkspaceConnects({
    data: dir,
    hub: () => ({ config: () => ({ connects: [] }), chatOf: () => undefined }) as any,
    store,
    config,
    here: () => opts.station,
    home: () => "ws-1",
    stations: () => [{ id: opts.station }, ...(opts.peers ?? [opts.other]).map((id) => ({ id }))],
    bus: bus as any,
    names: () => null,
    isConsoleOnly: opts.isConsoleOnly !== undefined ? () => opts.isConsoleOnly! : undefined,
  });
  return { dir, store, wc, handlers, getRaw: () => raw };
}

test("Node bound connect protection: 8/8 matrix (all vs single x bind.profile vs bind.profiles x with/without service account) + fallback probe + controls", async () => {
  const mkEmptyReads = () => ({
    load: async () => {},
    loaded: () => [],
    pages: async function* () {},
    worktrees: async () => [],
  }) as any;

  for (const wireOptionalCallbacks of [true, false]) {
    for (const mode of ["all", "single"] as const) {
      for (const bindKind of ["profile", "profiles"] as const) {
        for (const withSvc of [false, true]) {
          let takeCalls = 0;
          const srcRaw = {
            profiles: [
              { id: "p-1", name: "Lin Codex", runtime: "codex", access: { kind: "subscription" } },
              ...(withSvc ? [{ id: "p-svc", name: "Colab Svc", access: { kind: "service" } }] : []),
            ],
            connects: [
              {
                id: "sl-bound",
                name: "Bound Slack",
                kind: "slack",
                workspace: "ws-1",
                slack: { botToken: "xoxb-1", appToken: "xapp-1" },
                bind: bindKind === "profile" ? { profile: "p-1" } : { profiles: ["p-1"] },
              },
            ],
          };
          const dstRaw = {
            profiles: [{ id: "p-1", name: "Pool Claude", runtime: "claude", share: { borrowed: true, origin: "pool" } }],
            connects: [],
          };
          const dst = makeConnectsHarness({
            station: ST_POOL,
            other: ST_SRC,
            rawConfig: dstRaw,
            isConsoleOnly: true,
            ask: async () => ({ ok: true }),
          });
          const askSrc = async (to: string, req: Json): Promise<Json> => {
            if (req.method === "move.accounts") {
              return { here: {}, hosts: {}, machines: {}, consoleOnly: true, consolePoolRuntimes: ["claude"] };
            }
            if (req.method === TAKE) {
              takeCalls++;
              return await dst.handlers.get(TAKE)!(ST_SRC, req, req.workspace);
            }
            return { ok: true };
          };
          const src = makeConnectsHarness({
            station: ST_SRC,
            other: ST_POOL,
            rawConfig: srcRaw,
            ask: askSrc,
          });
          try {
            const acctMod = accountsModule({
              used: () => {
                const m = new Map<string, any>();
                if (withSvc) m.set("p-svc", { own: `p-svc@${ST_SRC}`, name: "Colab Svc" });
                return m;
              },
              hasBoundConnects: (ws) => src.wc.ownKinds(ws).some((c) => (c.boundProfiles?.length ?? 0) > 0),
              shared: () => false,
              moveProfile: async () => ({}),
              ask: askSrc,
              here: () => ST_SRC,
              data: src.dir,
              profile: (id) => src.getRaw().profiles.find((p: Json) => p.id === id),
            });
            const connMod = connectsModule({
              own: (ws) => src.wc.ownKinds(ws),
              ...(wireOptionalCallbacks
                ? {
                    accountsProbed: (ws, to, reads) => acctMod.accountsProbed(ws, to, reads),
                    consoleOnly: (ws, to, reads) => acctMod.consolePoolTarget(ws, to, reads) !== null,
                    accountsProbeError: (ws, to, reads) => acctMod.accountsProbeError(ws, to, reads),
                  }
                : {}),
              chatsOf: async () => [],
              runsOn: (id) => src.wc.runsOn(id),
              kindOf: (id) => src.wc.kindOf(id),
              move: async (id, to, awaiting) => void (await src.wc.move(id, to, null, stationLang(), ST_SRC, awaiting)),
              ask: askSrc,
              here: () => ST_SRC,
            });
            const emptyMod = (id: string) => ({ id, needs: [], plan: async () => [], move: async () => {}, back: async () => {}, state: () => ({ state: "here" as const }) });
            const sched = new Scheduler({
              data: src.dir,
              modules: [acctMod, emptyMod("chats"), connMod],
              reads: () => mkEmptyReads(),
              now: () => 1000,
              tellArrived: async () => {},
            });
            const sel = mode === "all" ? { all: true as const } : { module: "connects", item: `sl-bound@${ST_SRC}` };
            const out = await sched.move("ws-1", ST_POOL, sel);
            const label = `wire=${wireOptionalCallbacks} mode=${mode} bind=${bindKind} svc=${withSvc}`;
            assert.equal(out.failed, null, `${label}: failed must be null`);
            assert.equal(takeCalls, 0, `${label}: 0 connect.take calls`);
            assert.ok(
              out.refused.some((r) => r.item.module === "connects" && r.item.id === `sl-bound@${ST_SRC}` && /Monoid Console/.test(r.why)),
              `${label}: sl-bound must be refused with consoleManaged`,
            );
            assert.equal(src.getRaw().connects.length, 1, `${label}: source connect must remain untouched`);
            assert.equal(dst.getRaw().connects.length, 0, `${label}: target must not take connect`);
          } finally {
            src.store.close();
            dst.store.close();
          }
        }
      }
    }
  }

  // move.accounts Refused -> unanswered + again:true + 0 connect.take
  {
    let takeCalls = 0;
    const src = makeConnectsHarness({
      station: ST_SRC,
      other: ST_POOL,
      rawConfig: {
        profiles: [],
        connects: [{ id: "sl-bound", name: "Bound Slack", kind: "slack", workspace: "ws-1", slack: { botToken: "xoxb-1", appToken: "xapp-1" }, bind: { profile: "p-1" } }],
      },
      ask: async (_to, req) => {
        if (req.method === "move.accounts") throw new Refused("peer refused");
        if (req.method === TAKE) takeCalls++;
        return { ok: true };
      },
    });
    try {
      const connMod = connectsModule({
        own: (ws) => src.wc.ownKinds(ws),
        chatsOf: async () => [],
        runsOn: (id) => src.wc.runsOn(id),
        kindOf: (id) => src.wc.kindOf(id),
        move: async (id, to, awaiting) => void (await src.wc.move(id, to, null, stationLang(), ST_SRC, awaiting)),
        ask: async (_to, req) => {
          if (req.method === "move.accounts") throw new Refused("peer refused");
          return { ok: true };
        },
        here: () => ST_SRC,
      });
      const plan = await connMod.plan("ws-1", ST_POOL);
      assert.equal(plan.length, 1);
      assert.equal(plan[0]!.again, true);
      assert.ok(typeof plan[0]!.cannot === "string" && plan[0]!.cannot.length > 0);
      assert.equal(takeCalls, 0);
    } finally {
      src.store.close();
    }
  }

  // Control: unbound routed connect moves cleanly to console_only; bound connect moves cleanly to normal station
  for (const scenario of ["unbound-to-console", "bound-to-normal"] as const) {
    let takeCalls = 0;
    const isConsole = scenario === "unbound-to-console";
    const dst = makeConnectsHarness({
      station: ST_POOL,
      other: ST_SRC,
      rawConfig: { profiles: [], connects: [] },
      isConsoleOnly: isConsole,
      ask: async () => ({ ok: true }),
    });
    const askSrc = async (_to: string, req: Json): Promise<Json> => {
      if (req.method === "move.accounts") {
        return isConsole ? { here: {}, hosts: {}, machines: {}, consoleOnly: true } : { here: {}, hosts: {}, machines: {} };
      }
      if (req.method === TAKE) {
        takeCalls++;
        return await dst.handlers.get(TAKE)!(ST_SRC, req, req.workspace);
      }
      return { ok: true };
    };
    const src = makeConnectsHarness({
      station: ST_SRC,
      other: ST_POOL,
      rawConfig: {
        profiles: [{ id: "p-1", runtime: "codex" }],
        connects: [
          {
            id: "sl-ok",
            name: "OK Slack",
            kind: "slack",
            workspace: "ws-1",
            slack: { botToken: "xoxb-ok", appToken: "xapp-ok" },
            ...(isConsole ? {} : { bind: { profile: "p-1" } }),
          },
        ],
      },
      ask: askSrc,
    });
    try {
      await src.wc.move("sl-ok", ST_POOL, null, stationLang(), ST_SRC, []);
      assert.equal(takeCalls, 1, `${scenario}: must call connect.take once`);
      assert.equal(src.getRaw().connects.length, 0, `${scenario}: source entry removed after move`);
      assert.equal(dst.getRaw().connects.length, 1, `${scenario}: target entry added after move`);
    } finally {
      src.store.close();
      dst.store.close();
    }
  }
});

test("Node WorkspaceConnects.move and #take enforce console_only and unconfirmed target binding guards", async () => {
  // Direct WorkspaceConnects.move refuses console_only and probe failure with 0 connect.take
  for (const failMode of ["consoleOnly", "unanswered"] as const) {
    let takeCalls = 0;
    const src = makeConnectsHarness({
      station: ST_SRC,
      other: ST_POOL,
      rawConfig: {
        profiles: [{ id: "p-1", runtime: "codex" }],
        connects: [{ id: "sl-b", name: "Bound", kind: "slack", workspace: "ws-1", slack: { botToken: "xoxb-b", appToken: "xapp-b" }, bind: { profile: "p-1" } }],
      },
      ask: async (_to, req) => {
        if (req.method === "move.accounts") {
          if (failMode === "unanswered") throw new Error("network down");
          return { consoleOnly: true };
        }
        if (req.method === TAKE) takeCalls++;
        return { ok: true };
      },
    });
    try {
      await assert.rejects(
        () => src.wc.move("sl-b", ST_POOL, null, stationLang(), ST_SRC, []),
        (err: any) => {
          if (failMode === "consoleOnly") return err?.status === 403 && /Monoid Console/.test(String(err?.message));
          return err?.status === 502;
        },
      );
      assert.equal(takeCalls, 0);
      assert.equal(src.getRaw().connects.length, 1);
    } finally {
      src.store.close();
    }
  }

  // Direct WorkspaceConnects #take rejects all 4 binding shapes under isConsoleOnly and profileMode while allowing unbound
  const boundShapes: [string, Json][] = [
    ["sl-bp", { bind: { profile: "p-1" } }],
    ["sl-bps", { bind: { profiles: ["p-1"] } }],
    ["sl-tier", { bind: { auto: { tiers: { high: { profile: "p-1" } } } } }],
    ["sl-wb", { workerBind: { profiles: ["p-1"] } }],
  ];
  for (const viaConfig of [false, true]) {
    const dst = makeConnectsHarness({
      station: ST_POOL,
      other: ST_SRC,
      rawConfig: { ...(viaConfig ? { profileMode: "console_only" } : {}), profiles: [{ id: "p-1", runtime: "claude" }], connects: [] },
      isConsoleOnly: !viaConfig,
      ask: async () => ({ ok: true }),
    });
    try {
      const takeHandler = dst.handlers.get(TAKE)!;
      for (const [id, extra] of boundShapes) {
        await assert.rejects(
          () =>
            takeHandler(
              ST_SRC,
              {
                method: TAKE,
                workspace: "ws-1",
                connect: knownOf(id, ST_SRC),
                entry: { id, name: id, kind: "slack", workspace: "ws-1", slack: { botToken: "xoxb-t", appToken: "xapp-t" }, ...extra },
                threads: [],
                transferId: "tr-1",
              },
              "ws-1",
            ),
          (err: any) => err?.status === 403 && /Monoid Console/.test(String(err?.message)),
        );
      }
      assert.equal(dst.getRaw().connects.length, 0, "refused #take must leave connects empty");
      const ok = await takeHandler(
        ST_SRC,
        {
          method: TAKE,
          workspace: "ws-1",
          connect: knownOf("sl-free", ST_SRC),
          entry: { id: "sl-free", name: "Free", kind: "slack", workspace: "ws-1", slack: { botToken: "xoxb-f", appToken: "xapp-f" } },
          threads: [],
          transferId: "tr-2",
        },
        "ws-1",
      );
      assert.equal(ok.ok, true);
      assert.equal(dst.getRaw().connects.length, 1);
    } finally {
      dst.store.close();
    }
  }
});

test("Node WorkspaceConnects.move: concurrent 3-station race reserves asking before probe, and probe failures release asking cleanly for retry", async () => {
  // 1. Deterministic 3-station concurrent move race (A -> B vs A -> C)
  const ST_A = "aaaa1111aaaa1111";
  const ST_B = "bbbb2222bbbb2222";
  const ST_C = "cccc3333cccc3333";
  const probeGate = Promise.withResolvers<void>();
  const takeGate = Promise.withResolvers<void>();
  let probeB = 0;
  let probeC = 0;
  let takeB = 0;
  let takeC = 0;

  const stB = makeConnectsHarness({
    station: ST_B,
    other: ST_A,
    peers: [ST_A, ST_C],
    rawConfig: { profiles: [{ id: "p-1", runtime: "codex" }], connects: [] },
    ask: async () => ({ ok: true }),
  });
  const stC = makeConnectsHarness({
    station: ST_C,
    other: ST_A,
    peers: [ST_A, ST_B],
    rawConfig: { profiles: [{ id: "p-1", runtime: "codex" }], connects: [] },
    ask: async () => ({ ok: true }),
  });
  const stA = makeConnectsHarness({
    station: ST_A,
    other: ST_B,
    peers: [ST_B, ST_C],
    rawConfig: {
      profiles: [{ id: "p-1", runtime: "codex" }],
      connects: [{ id: "sl", name: "Bound Slack", kind: "slack", workspace: "ws-1", slack: { botToken: "xoxb-1", appToken: "xapp-1" }, bind: { profile: "p-1" } }],
    },
    ask: async (to, req) => {
      if (req.method === "move.accounts") {
        if (to === ST_B) {
          probeB++;
          await probeGate.promise;
          return { here: {}, hosts: {}, machines: {} };
        }
        if (to === ST_C) {
          probeC++;
          return { here: {}, hosts: {}, machines: {} };
        }
      }
      if (req.method === TAKE) {
        if (to === ST_B) {
          takeB++;
          await takeGate.promise;
          return await stB.handlers.get(TAKE)!(ST_A, req, "ws-1");
        }
        if (to === ST_C) {
          takeC++;
          return await stC.handlers.get(TAKE)!(ST_A, req, "ws-1");
        }
      }
      return { ok: true };
    },
  });
  try {
    const moveB = stA.wc.move("sl", ST_B, null, stationLang(), ST_A, []);
    const moveC = stA.wc.move("sl", ST_C, null, stationLang(), ST_A, []);
    await assert.rejects(
      () => moveC,
      (err: any) => err?.status === 409 && /moving already/.test(String(err?.message)),
    );
    probeGate.resolve();
    takeGate.resolve();
    await moveB;
    assert.equal(probeB, 1);
    assert.equal(probeC, 0);
    assert.equal(takeB, 1);
    assert.equal(takeC, 0);
    assert.deepEqual([stA.getRaw().connects.length, stB.getRaw().connects.length, stC.getRaw().connects.length], [0, 1, 0]);
  } finally {
    stA.store.close();
    stB.store.close();
    stC.store.close();
  }

  // 2. Probe refusal (403 consoleOnly) and probe failure (502 network/Refused) release asking cleanly for subsequent retry
  for (const mode of ["consoleOnly", "networkErr"] as const) {
    let failedOnce = false;
    let takeCalls = 0;
    const src = makeConnectsHarness({
      station: ST_A,
      other: ST_B,
      peers: [ST_B, ST_C],
      rawConfig: {
        profiles: [{ id: "p-1", runtime: "codex" }],
        connects: [{ id: "sl", name: "Bound Slack", kind: "slack", workspace: "ws-1", slack: { botToken: "xoxb-1", appToken: "xapp-1" }, bind: { profile: "p-1" } }],
      },
      ask: async (to, req) => {
        if (req.method === "move.accounts") {
          if (to === ST_B) {
            failedOnce = true;
            if (mode === "consoleOnly") return { here: {}, hosts: {}, machines: {}, consoleOnly: true };
            throw new Refused("peer down");
          }
          return { here: {}, hosts: {}, machines: {} };
        }
        if (req.method === TAKE) {
          takeCalls++;
          return { ok: true };
        }
        return { ok: true };
      },
    });
    try {
      await assert.rejects(
        () => src.wc.move("sl", ST_B, null, stationLang(), ST_A, []),
        (err: any) => (mode === "consoleOnly" ? err?.status === 403 && /Monoid Console/.test(String(err?.message)) : err?.status === 502),
      );
      assert.equal(failedOnce, true);
      assert.equal(takeCalls, 0);
      assert.equal(src.getRaw().connects.length, 1);
      // Retry move to normal target ST_C must succeed (asking was released)
      await src.wc.move("sl", ST_C, null, stationLang(), ST_A, []);
      assert.equal(takeCalls, 1);
      assert.equal(src.getRaw().connects.length, 0);
    } finally {
      src.store.close();
    }
  }
});
