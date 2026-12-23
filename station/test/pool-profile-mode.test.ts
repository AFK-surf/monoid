// Console-only managed profile isolation mode (`profile_mode: "console_only"`):
// pool config validation/persistence, 403 refusals on member profile/login/pool-host routes,
// pool-borrowed local controls allowed, mesh peer profile isolation & skill preservation,
// hostsOf local-only filtering, pool-to-consumer named vs wildcard lease isolation with
// acceptAutoChats: true, scheduling fallback filtering, and overview projection.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { Accounts } from "../src/accounts/index.ts";
import { checkConfig } from "../src/accounts/check.ts";
import { overview } from "../src/api/overview.ts";
import { isMonoidConsoleVmPure } from "../src/ops/disk.ts";
import { routes as accountRoutes } from "../src/api/routes/accounts.ts";
import { pageRoutes as loginPageRoutes } from "../src/api/routes/logins.ts";
import { Cloud } from "../src/cloud/state.ts";
import { Refused } from "../src/mesh/bus.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { Accounts as SessionAccounts } from "../src/sessions/accounts.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Sharing } from "../src/share/index.ts";
import {
  emptyPool,
  hostRecordMessage,
  hostsOf,
  OUTSIDE_SHARE_METHODS,
  parsePoolConfig,
  PoolConfigError,
  readPoolKept,
  type PoolHostRecord,
} from "../src/share/pool.ts";
import { Store } from "../src/store/store.ts";
import { settle, testClock } from "./hub-fakes.ts";

const GRANT = generateKeyPairSync("ed25519");
const GRANT_KEYS = { keys: [{ ...GRANT.publicKey.export({ format: "jwk" }), kid: "grant-1" }] };
const ORIGIN = "https://cloud.example";

function membership(station: string, ws: string[]): string {
  const now = Math.floor(Date.now() / 1000);
  const b = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const head = b({ alg: "EdDSA", typ: "stillfail-membership+jwt", kid: "grant-1" });
  const body = b({ st: station, ws: [...ws].sort(), iss: "stillfail-cloud", aud: ORIGIN, iat: now, exp: now + 7200 });
  return `${head}.${body}.${edSign(null, Buffer.from(`${head}.${body}`), GRANT.privateKey).toString("base64url")}`;
}

function stationKey() {
  const k = generateKeyPairSync("ed25519");
  return {
    id: Buffer.from(k.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex"),
    sign: (m: string) => edSign(null, Buffer.from(m), k.privateKey).toString("hex"),
  };
}

const KEYS = [stationKey(), stationKey(), stationKey()].sort((a, b) => (a.id < b.id ? -1 : 1));
const POOL_ST = KEYS[0]!.id;
const CUST_ST = KEYS[1]!.id;
const PEER_ST = KEYS[2]!.id;
const signs = new Map(KEYS.map((k) => [k.id, k.sign]));
const POOL_WS = "pool-ws";
const CUST_WS = "cust-ws";
const rosters: Record<string, string[]> = { [POOL_WS]: [POOL_ST], [CUST_WS]: [CUST_ST, PEER_ST] };
const homeOf = (id: string) => Object.entries(rosters).find(([, ids]) => ids.includes(id))![0];

const ownerViewer = {
  sub: "sub-lin",
  email: "lin@example.com",
  name: "Lin",
  role: "owner",
  workspace: CUST_WS,
  device: "dev-1",
  home: true,
};

function cloudFor(station: string, withToken = false): Cloud {
  const home = homeOf(station);
  const token = withToken ? { token: membership(station, [home]), expiresAt: Math.floor(Date.now() / 1000) + 7200 } : null;
  return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
    peersCurrent: true,
    lock: null,
    get state() {
      return {
        station,
        workspace: home,
        workspace_name: home,
        origin: ORIGIN,
        peers: rosters[home]!.map((id) => ({ id, name: id.slice(0, 4) })),
        revocations: [],
        joined: [],
        grant_keys: GRANT_KEYS,
      } as any;
    },
    membershipToken: token,
    listen() {
      return () => {};
    },
  })) as Cloud;
}

type Node = {
  id: string;
  data: string;
  config: ConfigFile;
  sharing: Sharing;
};

const nodes = new Map<string, Node>();
const created: Sharing[] = [];
const tempDirs: string[] = [];

beforeEach(async () => {
  await Promise.all(created.splice(0).map((s) => s.close()));
  nodes.clear();
});

after(async () => {
  await Promise.all(created.splice(0).map((s) => s.close()));
  nodes.clear();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function transport(from: string, to: string, workspace: string | null, request: any): Promise<any> {
  const there = nodes.get(to);
  if (!there) throw new Error("peer unavailable");
  const ws = workspace ?? homeOf(from);
  const fromIn = rosters[ws]?.includes(from) === true;
  const toIn = rosters[ws]?.includes(to) === true;
  if (!toIn) throw new Error("station is outside this workspace");
  try {
    if (fromIn) return await there.sharing.handle(from, structuredClone(request), ws);
    if (!nodes.get(from)!.sharing.reachesOutside(to, ws)) throw new Error("that station is of another workspace that shares no chat with this one");
    if (!OUTSIDE_SHARE_METHODS.has(String(request?.method))) throw new Refused("xshare: not a chat request");
    return structuredClone(await there.sharing.handleOutside(from, structuredClone(request), ws));
  } catch (e) {
    if (e instanceof Refused) throw e;
    throw new Refused((e as Error).message);
  }
}

function makeStation(
  id: string,
  profiles: any[] = [],
  opts: {
    data?: string;
    acceptAutoChats?: boolean;
    withToken?: boolean;
    profileModeChanged?: () => void;
  } = {},
): Node {
  const data = opts.data ?? mkdtempSync(join(tmpdir(), "pool-profile-mode-"));
  if (!opts.data) {
    tempDirs.push(data);
    writeFileSync(join(data, "config.json"), JSON.stringify({
      profiles,
      ...(opts.acceptAutoChats !== undefined ? { acceptAutoChats: opts.acceptAutoChats } : {}),
    }));
  }
  const config = new ConfigFile(data);
  config.check = checkConfig;
  mkdirSync(join(data, "agent", "skills"), { recursive: true });
  const sharing = new Sharing({
    data,
    config,
    cloud: cloudFor(id, opts.withToken === true),
    ask: (to, workspace, request) => transport(id, to, workspace, request),
    agentHome: () => join(data, "agent"),
    sign: (m) => signs.get(id)!(m),
    changed: () => {},
    profileModeChanged: opts.profileModeChanged,
    status: async () => ({ check: { state: "ok", detail: "ok", models: ["claude-sonnet-4"] }, quota: null }),
    claudeToken: async () => ({ token: "sk-ant-oat01-short", expiresAt: Date.now() + 3600_000 }),
    env: {},
    codexRenewRunning: async () => false,
  });
  sharing.start();
  const node: Node = { id, data, config, sharing };
  nodes.set(id, node);
  created.push(sharing);
  return node;
}

function makeRequest(method: string, path: string, body?: unknown) {
  return {
    method,
    path,
    headers: {},
    body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), "utf8"),
    viewer: ownerViewer,
    lang: "en" as const,
  };
}

async function dispatch(routes: ReturnType<typeof accountRoutes>, method: string, path: string, body?: unknown) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.pattern.exec(path);
    if (!m) continue;
    const ans = await r.handle(makeRequest(method, path, body) as any, m.slice(1));
    return { status: ans.status, body: JSON.parse(ans.body.toString("utf8")) };
  }
  throw new Error(`no route matched ${method} ${path}`);
}

describe("profile_mode: console_only", () => {
  test("parsePoolConfig validation, pool.json restart persistence, and poolState reporting", async () => {
    // Default / null -> standard
    assert.equal(parsePoolConfig({ revision: 1, role: "none", leases: [], trusted_hosts: [] }).profile_mode, undefined);
    assert.equal(parsePoolConfig({ revision: 1, role: "none", profile_mode: null, leases: [], trusted_hosts: [] }).profile_mode, undefined);
    assert.equal(parsePoolConfig({ revision: 1, role: "consumer", profile_mode: "standard", leases: [], trusted_hosts: [] }).profile_mode, "standard");

    // role: none and consumer both allow console_only
    assert.equal(parsePoolConfig({ revision: 1, role: "none", profile_mode: "console_only", leases: [], trusted_hosts: [] }).profile_mode, "console_only");
    assert.equal(parsePoolConfig({ revision: 1, role: "consumer", profile_mode: "console_only", leases: [], trusted_hosts: [] }).profile_mode, "console_only");

    // Invalid value -> 400
    assert.throws(
      () => parsePoolConfig({ revision: 1, role: "consumer", profile_mode: "strict", leases: [], trusted_hosts: [] }),
      PoolConfigError,
    );
    // role: pool + console_only -> 400
    assert.throws(
      () => parsePoolConfig({ revision: 1, role: "pool", profile_mode: "console_only", leases: [], trusted_hosts: [] }),
      PoolConfigError,
    );

    // Old pool.json without profile_mode reads as "standard"
    assert.equal(readPoolKept({ revision: 1, role: "consumer" }).profile_mode, "standard");

    // Persist in pool.json and reload across restart
    const st = makeStation(CUST_ST);
    const s0 = await st.sharing.poolState();
    assert.equal(s0.profile_mode_supported, true);
    assert.equal(s0.profile_mode, "standard");

    const s1 = await st.sharing.putPoolConfig(parsePoolConfig({
      revision: 1,
      role: "none",
      profile_mode: "console_only",
      leases: [],
      trusted_hosts: [],
    }));
    assert.equal(s1.profile_mode_supported, true);
    assert.equal(s1.profile_mode, "console_only");

    // Cold restart on same data dir: immediately console_only
    await st.sharing.close();
    const restarted = makeStation(CUST_ST, [], { data: st.data });
    assert.equal(restarted.sharing.profileMode(), "console_only");
    const s2 = await restarted.sharing.poolState();
    assert.equal(s2.profile_mode_supported, true);
    assert.equal(s2.profile_mode, "console_only");
  });

  test("refuses member profile/login/share/move/pool-host routes with 403 consoleManaged while allowing pool-borrowed local controls", async () => {
    const shareId = "sh-00112233445566778899";
    const poolProfile = {
      id: "pool-claude-1",
      name: "Pool Claude",
      runtime: "claude",
      access: { kind: "subscription" },
      home: "homes/pool-claude-1",
      env: {},
      models: ["claude-opus-4", "claude-sonnet-4", "claude-haiku-4"],
      backgroundOnMessage: true,
      claudeArtifacts: false,
      contextDefault: 400_000,
      maxConcurrentSessions: 5,
      share: {
        id: shareId,
        borrowed: true,
        host: POOL_ST,
        origin: "pool",
        hostWorkspace: POOL_WS,
        workspaces: [CUST_WS],
      },
    };
    const localProfile = {
      id: "local-claude-1",
      name: "Local Claude",
      runtime: "claude",
      access: { kind: "anthropic-api", key: "sk-ant-api03-test" },
      home: "homes/local-claude-1",
      env: {},
    };

    const st = makeStation(CUST_ST, [poolProfile, localProfile]);
    await st.sharing.putPoolConfig(parsePoolConfig({
      revision: 1,
      role: "consumer",
      profile_mode: "console_only",
      leases: [],
      trusted_hosts: [{ station: POOL_ST, workspace: POOL_WS, name: "Pool" }],
    }));

    const store = Store.open(":memory:", null);
    store.setProfileCheck(poolProfile.id, { state: "ok", detail: "ok", models: ["claude-opus-4", "claude-sonnet-4", "claude-haiku-4"], checkedAt: 1000 });
    const accounts = new Accounts({
      data: st.data,
      store,
      config: st.config,
      machine: null,
      checkOnStart: false,
      quota: null,
      workspaces: () => [CUST_WS],
      shared: {
        status: async () => ({ check: null, quota: null }),
        view: (p, ws) => st.sharing.profileView(p, ws),
        isConsoleOnly: () => st.sharing.isConsoleOnly(),
      },
    });
    const routes = accountRoutes({ accounts, sharing: st.sharing, overview: () => ({ ok: true }) });

    const refusedRoutes: [string, string, unknown?][] = [
      ["POST", "/profiles", { runtime: "claude", access: { kind: "key", key: "sk-ant-test" } }],
      ["POST", "/logins", { runtime: "claude" }],
      ["POST", "/profiles/claude-token", { token: "sk-ant-oat01-test" }],
      ["POST", "/profiles/machine", { runtime: "claude" }],
      ["DELETE", `/profiles/${poolProfile.id}`],
      ["DELETE", `/profiles/${localProfile.id}`],
      ["POST", `/profiles/${poolProfile.id}/login`],
      ["POST", `/profiles/${poolProfile.id}/login-token`, { token: "sk-ant-oat01-test" }],
      ["POST", `/profiles/${poolProfile.id}/login-code`, { code: "123456" }],
      ["DELETE", `/profiles/${poolProfile.id}/login`],
      ["POST", `/profiles/${poolProfile.id}/share`, { on: true }],
      ["POST", `/profiles/${poolProfile.id}/move`, { station: PEER_ST }],
      ["PUT", "/pool/hosts", { station: POOL_ST, workspace: POOL_WS, name: "Pool" }],
      ["DELETE", `/pool/hosts/${POOL_ST}`],
      ["PUT", "/profiles/priorities", { [localProfile.id]: 1 }],
      ["POST", "/logins/login-1234/code", { code: "123456" }],
      ["DELETE", "/logins/login-1234"],
      // PUT on non-pool profile refused
      ["PUT", `/profiles/${localProfile.id}`, { enabled: false }],
      // PUT on nonexistent profile refused
      ["PUT", "/profiles/does-not-exist", { enabled: false }],
    ];

    for (const [method, path, body] of refusedRoutes) {
      const res = await dispatch(routes, method, path, body);
      assert.equal(res.status, 403, `expected 403 for ${method} ${path}, got ${res.status}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body?.errorCode?.key, "station.refused.profile.consoleManaged", `expected consoleManaged errorCode for ${method} ${path}`);
    }

    // Login browser routes also return 403 consoleManaged
    const pRoutes = loginPageRoutes(() => undefined, () => accounts);
    for (const path of [`/profiles/${poolProfile.id}/login-browser`, "/logins/login-1234/browser"]) {
      const res = await dispatch(pRoutes, "POST", path);
      assert.equal(res.status, 403, `expected 403 for POST ${path}, got ${res.status}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body?.errorCode?.key, "station.refused.profile.consoleManaged");
    }

    // Pool-borrowed profile local controls remain allowed: pause, resume, local settings
    const paused = await dispatch(routes, "PUT", `/profiles/${poolProfile.id}`, { enabled: false });
    assert.equal(paused.status, 200, JSON.stringify(paused.body));
    assert.equal(accounts.profiles().find((p) => p.id === poolProfile.id)?.enabled, false);

    const resumed = await dispatch(routes, "PUT", `/profiles/${poolProfile.id}`, { enabled: true });
    assert.equal(resumed.status, 200);
    assert.equal(accounts.profiles().find((p) => p.id === poolProfile.id)?.enabled, true);

    const tuned = await dispatch(routes, "PUT", `/profiles/${poolProfile.id}`, {
      disableModels: ["claude-haiku-4"],
      contextDefault: 200_000,
      maxConcurrentSessions: 3,
      backgroundOnMessage: false,
    });
    assert.equal(tuned.status, 200, JSON.stringify(tuned.body));
    const updated = accounts.profiles().find((p) => p.id === poolProfile.id)!;
    assert.equal(updated.contextDefault, 200_000);
    assert.equal(updated.maxConcurrentSessions, 3);
    assert.equal(updated.backgroundOnMessage, false);
    assert.ok(!updated.models.includes("claude-haiku-4"));

    // Scheduling fallback: hubConfig & SessionAccounts only expose pool-borrowed profile
    assert.deepEqual(accounts.profiles().map((p) => p.id), [poolProfile.id]);
    const directCfg = hubConfig(st.config.raw(), st.data, () => null, () => null, true);
    assert.deepEqual(directCfg.profiles.map((p) => p.id), [poolProfile.id]);
    assert.equal(directCfg.profileMode, "console_only");

    // SessionAccounts.allows belt-and-suspenders check even with manually constructed config
    const fakeCfg = hubConfig(st.config.raw(), st.data, () => null, () => null, false);
    fakeCfg.profileMode = "console_only";
    const sa = new SessionAccounts({
      store,
      config: () => fakeCfg,
      clock: testClock().clock,
      running: () => [],
    });
    const rawPool = fakeCfg.profiles.find((p) => p.id === poolProfile.id)!;
    const rawLocal = fakeCfg.profiles.find((p) => p.id === localProfile.id)!;
    assert.equal(sa.allows("s1", rawPool), true);
    assert.equal(sa.allows("s1", rawLocal), false);

    await accounts.close();
    store.close();
  });

  test("mesh share.changed refuses peer profiles with Ok({heard:true, refused:'console_only'}), allows skills & gone:true, refuses share.take*/borrow* and outbound profile share", async () => {
    const ownShareId = "sh-aaaa111122223333";
    const skillShareId = "sh-bbbb111122223333";
    const peerShareId = "sh-cccc111122223333";

    const cust = makeStation(CUST_ST, [
      {
        id: "own-sub",
        name: "Own Sub",
        runtime: "claude",
        access: { kind: "subscription" },
        home: "homes/own-sub",
        env: {},
        share: { id: ownShareId, allow: null },
      },
    ]);
    // Write a shared skill so we verify skills stay unaffected
    mkdirSync(join(cust.data, "agent", "skills", "team-skill"), { recursive: true });
    writeFileSync(join(cust.data, "agent", "skills", "team-skill", "SKILL.md"), "---\nname: team-skill\ndescription: test\n---\nhello\n");
    cust.config.update((raw: any) => {
      raw.sharedSkills = { "team-skill": { id: skillShareId, allow: null } };
    });

    // Receive a peer profile BEFORE switching to console_only to test gone:true cleanup and transition cleanup
    const peerBorrowedId = "sh-dddd111122223333";
    await cust.sharing.handle(PEER_ST, {
      method: "share.changed",
      id: peerBorrowedId,
      kind: "profile",
      name: "Peer Before",
      version: 1,
      allow: null,
    }, CUST_WS);

    // Switch to console_only
    await cust.sharing.putPoolConfig(parsePoolConfig({
      revision: 1,
      role: "none",
      profile_mode: "console_only",
      leases: [],
      trusted_hosts: [],
    }));

    // Existing peer-borrowed profile should have been dropped on transition
    await settle();
    const stateAfterSwitch = JSON.parse(readFileSync(join(cust.data, "share", "state.json"), "utf8"));
    assert.equal(stateAfterSwitch.borrowed[peerBorrowedId], undefined);

    // New peer share.changed for profile -> Ok({ heard: true, refused: "console_only" }) and not persisted
    const ans = await cust.sharing.handle(PEER_ST, {
      method: "share.changed",
      id: peerShareId,
      kind: "profile",
      name: "Peer Claude",
      version: 1,
      allow: null,
    }, CUST_WS);
    assert.deepEqual(ans, { heard: true, refused: "console_only" });
    await settle();
    const stateNow = JSON.parse(readFileSync(join(cust.data, "share", "state.json"), "utf8"));
    assert.equal(stateNow.borrowed[peerShareId], undefined);

    // Peer share.changed with gone: true -> allowed (Ok({ heard: true }))
    const goneAns = await cust.sharing.handle(PEER_ST, {
      method: "share.changed",
      id: peerShareId,
      kind: "profile",
      gone: true,
    }, CUST_WS);
    assert.deepEqual(goneAns, { heard: true });

    // Peer share.changed for skill -> accepted normally (no refused)
    const skillPeerId = "sh-eeee111122223333";
    const skillAns = await cust.sharing.handle(PEER_ST, {
      method: "share.changed",
      id: skillPeerId,
      kind: "skill",
      name: "peer-skill",
      version: 1,
      allow: null,
    }, CUST_WS);
    assert.equal(skillAns.heard, true);
    assert.equal(skillAns.refused, undefined);

    // Peer trying to smuggle kind: "profile" under an existing skill share id -> refused
    const smuggleAns = await cust.sharing.handle(PEER_ST, {
      method: "share.changed",
      id: skillPeerId,
      kind: "profile",
      name: "Smuggled Profile",
      version: 2,
      allow: null,
    }, CUST_WS);
    assert.deepEqual(smuggleAns, { heard: true, refused: "console_only" });

    // share.take* and share.borrow* rejected
    for (const method of ["share.take", "share.takeModelPolicy", "share.takeSelector", "share.takeSelectorModelPolicy", "share.borrow", "share.borrowModelPolicy"]) {
      await assert.rejects(
        () => cust.sharing.handle(PEER_ST, { method, id: peerShareId, profile: {} }, CUST_WS),
        /managed by Monoid Console/,
      );
    }

    // Outbound profile share.version / share.get / share.lend / share.slotClaim refused
    for (const method of ["share.version", "share.get", "share.lend", "share.slotClaim"]) {
      await assert.rejects(
        () => cust.sharing.handle(PEER_ST, { method, id: ownShareId }, CUST_WS),
        /does not share/,
      );
    }

    // Outbound skill share.version still works!
    const skillVer = await cust.sharing.handle(PEER_ST, { method: "share.version", id: skillShareId }, CUST_WS);
    assert.equal(typeof skillVer.version, "number");
  });

  test("hostsOf ignores consoles and member records in console_only mode", () => {
    const mkRec = (station: string, ws: string, name: string): PoolHostRecord => {
      const base = { at: 1000, station: PEER_ST, hosts: [{ station, workspace: ws, name }] };
      return { ...base, sig: signs.get(PEER_ST)!(hostRecordMessage(CUST_WS, "member", "", base)) };
    };
    const pool = {
      ...emptyPool(),
      role: "consumer" as const,
      profile_mode: "console_only" as const,
      local: [{ station: POOL_ST, workspace: POOL_WS, name: "Local Pool", source: "local" as const }],
      records: {
        [CUST_WS]: {
          consoles: { default: mkRec("1".repeat(64), "other-pool-ws", "Console Pool") },
          member: mkRec("2".repeat(64), "member-pool-ws", "Member Pool"),
        },
      },
    };
    const onlyLocal = hostsOf(pool, CUST_WS);
    assert.deepEqual(onlyLocal.map((h) => h.station), [POOL_ST]);

    const standardAll = hostsOf({ ...pool, profile_mode: "standard" }, CUST_WS);
    assert.equal(standardAll.length, 3);
  });

  test("real pool <-> consumer: console_only with acceptAutoChats: true receives ONLY named lease and rejects wildcard leases", async () => {
    const namedShare = "sh-1111111111111111";
    const wildAllShare = "sh-2222222222222222";
    const wildWlShare = "sh-3333333333333333";

    const poolNode = makeStation(POOL_ST, [
      { id: "p-named", name: "Named Claude", runtime: "claude", access: { kind: "subscription" }, home: "homes/p-named", env: {} },
      { id: "p-wild-all", name: "Wildcard All Claude", runtime: "claude", access: { kind: "subscription" }, home: "homes/p-wild-all", env: {} },
      { id: "p-wild-wl", name: "Wildcard Whitelist Claude", runtime: "claude", access: { kind: "subscription" }, home: "homes/p-wild-wl", env: {} },
    ]);
    const custNode = makeStation(CUST_ST, [], { acceptAutoChats: true, withToken: true });

    // Configure pool with 1 named lease + 2 wildcard leases (all & whitelist)
    await poolNode.sharing.putPoolConfig(parsePoolConfig({
      revision: 1,
      role: "pool",
      leases: [
        { profile_id: "p-named", share_id: namedShare, targets: [{ workspace: CUST_WS, station: CUST_ST }] },
        { profile_id: "p-wild-all", share_id: wildAllShare, targets: [{ workspace: CUST_WS, station: "*", scope: "all" }] },
        { profile_id: "p-wild-wl", share_id: wildWlShare, targets: [{ workspace: CUST_WS, station: "*", scope: "whitelist" }] },
      ],
      trusted_hosts: [],
    }));

    // Configure consumer as console_only with acceptAutoChats: true and local trusted_hosts -> POOL_ST
    await custNode.sharing.putPoolConfig(parsePoolConfig({
      revision: 1,
      role: "consumer",
      profile_mode: "console_only",
      leases: [],
      trusted_hosts: [{ station: POOL_ST, workspace: POOL_WS, name: "Pool" }],
    }));

    // Wait for consumer to receive the named lease
    for (let i = 0; i < 20; i++) {
      await settle();
      const ps = (custNode.config.raw().profiles ?? []) as any[];
      if (ps.some((p) => p?.share?.id === namedShare && p?.share?.origin === "pool")) break;
    }

    // Verify ONLY the named lease was received (neither wildcard all nor wildcard whitelist!)
    const receivedIds = ((custNode.config.raw().profiles ?? []) as any[]).map((p) => p?.share?.id);
    assert.deepEqual(receivedIds, [namedShare]);

    // Verify pool did not record custNode in heard
    const poolFile = JSON.parse(readFileSync(join(poolNode.data, "share", "pool.json"), "utf8"));
    assert.equal(poolFile.heard?.[CUST_WS]?.[CUST_ST], undefined);
  });

  test("real pool <-> consumer: transitioning from standard to console_only fires profileModeChanged and drops previously received wildcard leases", async () => {
    const namedShare = "sh-4444111111111111";
    const wildAllShare = "sh-5555222222222222";
    let modeChanges = 0;

    const poolNode = makeStation(POOL_ST, [
      { id: "p-named", name: "Named Claude", runtime: "claude", access: { kind: "subscription" }, home: "homes/p-named", env: {} },
      { id: "p-wild-all", name: "Wildcard All Claude", runtime: "claude", access: { kind: "subscription" }, home: "homes/p-wild-all", env: {} },
    ]);
    const custNode = makeStation(CUST_ST, [], {
      acceptAutoChats: true,
      withToken: true,
      profileModeChanged: () => { modeChanges++; },
    });

    await poolNode.sharing.putPoolConfig(parsePoolConfig({
      revision: 1,
      role: "pool",
      leases: [
        { profile_id: "p-named", share_id: namedShare, targets: [{ workspace: CUST_WS, station: CUST_ST }] },
        { profile_id: "p-wild-all", share_id: wildAllShare, targets: [{ workspace: CUST_WS, station: "*", scope: "all" }] },
      ],
      trusted_hosts: [],
    }));

    // Start in standard mode -> receives both named + wildcard leases and pool records custNode in heard
    await custNode.sharing.putPoolConfig(parsePoolConfig({
      revision: 1,
      role: "consumer",
      profile_mode: "standard",
      leases: [],
      trusted_hosts: [{ station: POOL_ST, workspace: POOL_WS, name: "Pool" }],
      workspace_trusted_hosts: [{ station: POOL_ST, workspace: POOL_WS, name: "Pool" }],
    }));
    assert.equal(modeChanges, 0);

    for (let i = 0; i < 20; i++) {
      await settle();
      const ps = (custNode.config.raw().profiles ?? []) as any[];
      if (ps.some((p) => p?.share?.id === namedShare) && ps.some((p) => p?.share?.id === wildAllShare)) break;
    }
    const beforeIds = ((custNode.config.raw().profiles ?? []) as any[]).map((p) => p?.share?.id).sort();
    assert.deepEqual(beforeIds, [namedShare, wildAllShare]);

    // Switch to console_only -> triggers profileModeChanged AND unproved share.list clears wildcard lease
    await custNode.sharing.putPoolConfig(parsePoolConfig({
      revision: 2,
      role: "consumer",
      profile_mode: "console_only",
      leases: [],
      trusted_hosts: [{ station: POOL_ST, workspace: POOL_WS, name: "Pool" }],
    }));
    assert.equal(modeChanges, 1);

    for (let i = 0; i < 25; i++) {
      await settle();
      const ps = (custNode.config.raw().profiles ?? []) as any[];
      if (ps.length === 1 && ps[0]?.share?.id === namedShare) break;
    }
    const afterIds = ((custNode.config.raw().profiles ?? []) as any[]).map((p) => p?.share?.id);
    assert.deepEqual(afterIds, [namedShare]);

    // Pool forgot custNode from heard
    const poolFile = JSON.parse(readFileSync(join(poolNode.data, "share", "pool.json"), "utf8"));
    assert.equal(poolFile.heard?.[CUST_WS]?.[CUST_ST], undefined);
  });

  test("GET /overview emits profileMode: 'console_only' and machineLogins: [], omits profileMode in standard mode", async () => {
    const st = makeStation(CUST_ST);
    const store = Store.open(":memory:", null);
    const fakeHub: any = {
      workspaces: () => [CUST_WS],
      running: () => [],
      anyRunning: () => false,
      config: () => hubConfig(st.config.raw(), st.data),
      accounts: {
        activeCounts: () => new Map(),
        spentUntil: () => null,
      },
      sessions: () => [],
      processes: () => new Map(),
    };
    const fakeAccounts: any = {
      isConsoleOnly: () => st.sharing.isConsoleOnly(),
      machineLogins: () => (st.sharing.isConsoleOnly() ? [] : [{ runtime: "claude", loggedIn: true, email: "lin@example.com", usable: true }]),
      profilesView: () => [],
      loginsView: () => [],
      apiProviders: () => [],
      profileServices: () => [],
    };
    const cloud = cloudFor(CUST_ST);

    // Standard mode (no console pool config, not console VM): profileMode & consoleManaged omitted, machineLogins present
    const stdView: any = await overview({
      store,
      hub: fakeHub,
      cloud,
      config: () => st.config.raw(),
      accounts: fakeAccounts,
      profileMode: () => st.sharing.profileMode(),
      hasConsolePoolConfig: () => st.sharing.hasConsolePoolConfig(),
      isConsoleVm: () => false,
    }, ownerViewer, "en");
    assert.equal("profileMode" in stdView, false);
    assert.equal("consoleManaged" in stdView, false);
    assert.equal(stdView.machineLogins.length, 1);

    // Console-managed standard mode (PUT /v1/pool/config revision >= 1, profile_mode: "standard"):
    // consoleManaged = true, profileMode omitted
    await st.sharing.putPoolConfig(parsePoolConfig({
      revision: 1,
      role: "consumer",
      profile_mode: "standard",
      leases: [],
      trusted_hosts: [],
    }));
    const consoleStdView: any = await overview({
      store,
      hub: fakeHub,
      cloud,
      config: () => st.config.raw(),
      accounts: fakeAccounts,
      profileMode: () => st.sharing.profileMode(),
      hasConsolePoolConfig: () => st.sharing.hasConsolePoolConfig(),
      isConsoleVm: () => false,
    }, ownerViewer, "en");
    assert.equal("profileMode" in consoleStdView, false);
    assert.equal(consoleStdView.consoleManaged, true);

    // Console-only mode: profileMode = "console_only", consoleManaged = true, machineLogins = []
    await st.sharing.putPoolConfig(parsePoolConfig({
      revision: 2,
      role: "none",
      profile_mode: "console_only",
      leases: [],
      trusted_hosts: [],
    }));
    const lockedView: any = await overview({
      store,
      hub: fakeHub,
      cloud,
      config: () => st.config.raw(),
      accounts: fakeAccounts,
      profileMode: () => st.sharing.profileMode(),
      hasConsolePoolConfig: () => st.sharing.hasConsolePoolConfig(),
      isConsoleVm: () => false,
    }, ownerViewer, "en");
    assert.equal(lockedView.profileMode, "console_only");
    assert.equal(lockedView.consoleManaged, true);
    assert.deepEqual(lockedView.machineLogins, []);

    // Pure VM detector coverage
    assert.equal(isMonoidConsoleVmPure({ isLinux: true, procCmdline: "BOOT_IMAGE=/vmlinuz monoid.vm=station quiet", monoidSystemRegularFile: true, realData: "/data/station" }), true);
    assert.equal(isMonoidConsoleVmPure({ isLinux: true, procCmdline: "monoid.vm=station", monoidSystemRegularFile: true, realData: "/data/station/sessions/chat/c-1/workspace" }), false);
    assert.equal(isMonoidConsoleVmPure({ isLinux: true, procCmdline: "monoid.vm=station", monoidSystemRegularFile: true, realData: "/data/station/remote/task-1" }), false);
    assert.equal(isMonoidConsoleVmPure({ isLinux: false, procCmdline: "monoid.vm=station", monoidSystemRegularFile: true, realData: "/data/station" }), false);
    assert.equal(isMonoidConsoleVmPure({ isLinux: true, procCmdline: "root=/dev/vda quiet", monoidSystemRegularFile: true, realData: "/data/station" }), false);

    store.close();
  });
});
