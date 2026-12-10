// An account pool across workspaces (src/share/pool.ts, src/share/index.ts `handleOutside`): a pool station of one
// workspace lends a subscription's short-lived sign-in to named stations of another, one way, over the mesh's
// `outside` channel as mesh/peer.ts `answerPeerRequest` hands it (a station of another workspace reaches only what
// `reachesOutside` says, and only `OUTSIDE_SHARE_METHODS` cross). All names and accounts are made up.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { checkConfig } from "../src/accounts/check.ts";
import { routeOf, statusOf, statusServer } from "../src/api/status.ts";
import { Cloud } from "../src/cloud/state.ts";
import { Refused } from "../src/mesh/bus.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { PoolHostManaged, Sharing, type SharingDeps } from "../src/share/index.ts";
import { agyToken } from "../src/agents/agy.ts";
import { composeOutside, OUTSIDE_SHARE_METHODS, parsePoolConfig, poolCapped, PoolConfigError, poolHealth, PoolNotKept, quotaSummary } from "../src/share/pool.ts";
import { saveClaudeToken } from "../src/accounts/oauth.ts";
import { chmodSync } from "node:fs";
import { allowedIn } from "../src/sessions/config.ts";
import { routes as accountRoutes } from "../src/api/routes/accounts.ts";
import { given, settle as settleFiles, testClock } from "./hub-fakes.ts";

const A = "a".repeat(64); // the pool station, of workspace "pool-ws"
const C = "c".repeat(64); // a customer station, of workspace "cust-ws", the lease's target
const D = "d".repeat(64); // another station of "cust-ws", not a target
const E = "e".repeat(64); // a station of a third workspace, "other-ws"
const POOL = "pool-ws";
const CUST = "cust-ws";
const OTHER = "other-ws";

const rosters: Record<string, string[]> = { [POOL]: [A], [CUST]: [C, D], [OTHER]: [E] };

/// A station's view of the cloud: its home workspace and its roster alone (a pool machine never joins a customer's).
function cloudFor(station: string): Cloud {
  const home = Object.entries(rosters).find(([, ids]) => ids.includes(station))![0];
  return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
    peersCurrent: true,
    lock: null,
    get state() {
      return { station, workspace: home, workspace_name: home, origin: "https://cloud.example", peers: rosters[home]!.map((id) => ({ id, name: id.slice(0, 4) })), revocations: [], joined: [] } as any;
    },
    listen() {
      return () => {};
    },
  })) as Cloud;
}

type Station = { id: string; data: string; config: ConfigFile; sharing: Sharing; lent: string[]; asked: { to: string; workspace: string | null; request: any }[] };
const all = new Map<string, Station>();
const made: Sharing[] = [];
after(() => Promise.all(made.map((s) => s.close())));

const homeOf = (id: string) => Object.entries(rosters).find(([, ids]) => ids.includes(id))![0];

/// The station transport as mesh/peer.ts has it: a station of the same workspace answered as such (`handle`); one of
/// another only where the asker reaches it (`Outside.reaches`), and there only what crosses (`handleOutside`). An
/// answer's refusal comes back as `Refused`.
async function transport(from: string, to: string, workspace: string | null, request: any): Promise<any> {
  const there = all.get(to);
  if (!there) throw new Error("peer unavailable");
  const ws = workspace ?? homeOf(from);
  const fromIn = rosters[ws]?.includes(from) === true;
  const toIn = rosters[ws]?.includes(to) === true;
  if (!toIn) throw new Error("station is outside this workspace");
  try {
    if (fromIn) return await there.sharing.handle(from, structuredClone(request), ws);
    if (!all.get(from)!.sharing.reachesOutside(to, ws)) throw new Error("that station is of another workspace that shares no chat with this one");
    if (!OUTSIDE_SHARE_METHODS.has(String(request?.method))) throw new Refused("xshare: not a chat request");
    const crossed: (typeof wire)[number] = { from, to, request: structuredClone(request) };
    wire.push(crossed);
    onCrossed(crossed.request);
    try {
      crossed.answer = structuredClone(await there.sharing.handleOutside(from, structuredClone(request), ws));
      await beforeAnswer(crossed);
    } catch (e) {
      crossed.refused = (e as Error).message;
      throw e;
    }
    return crossed.answer;
  } catch (e) {
    if (e instanceof Refused) throw e;
    if ((e as Error).message === "that station is of another workspace that shares no chat with this one" || (e as Error).message === "station is outside this workspace") throw e;
    throw new Refused((e as Error).message);
  }
}

/// What a test does as an answer across workspaces is on its way back (a lease taken back meanwhile).
let beforeAnswer: (crossed: { from: string; to: string; request: any; answer?: any }) => Promise<void> = async () => {};
/// What crossed between workspaces (each request and its answer or refusal), whatever its direction.
const wire: { from: string; to: string; request: any; answer?: any; refused?: string }[] = [];
/// Told of each request as it crosses between workspaces, before it is answered.
let onCrossed: (request: any) => void = () => {};

function station(id: string, profiles: any[] = [], health?: (id: string) => { check: any; quota: any }, extra: Partial<SharingDeps> = {}): Station {
  const data = mkdtempSync(join(tmpdir(), "share-pool-"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles }));
  const config = new ConfigFile(data);
  config.check = checkConfig;
  mkdirSync(join(data, "agent", "skills"), { recursive: true });
  const lent: string[] = [];
  const asked: Station["asked"] = [];
  const sharing = new Sharing({
    data, config, cloud: cloudFor(id),
    ask: async (to, workspace, request) => {
      asked.push({ to, workspace, request: structuredClone(request) });
      return transport(id, to, workspace, request);
    },
    agentHome: () => join(data, "agent"),
    env: {},
    claudeToken: async (p) => (lent.push(p.id), { token: `token-of-${p.id}`, expiresAt: Date.now() + 2 * 3600_000 }),
    codexRenewRunning: async () => false,
    status: async (pid) => ({ check: { state: "ok", detail: `checked ${pid}`, models: null, checkedAt: 1 }, quota: null }),
    changed: () => {},
    ...(health ? { poolHealth: health } : {}),
    ...extra,
  });
  made.push(sharing);
  const s = { id, data, config, sharing, lent, asked };
  all.set(id, s);
  return s;
}

const settle = async (...stations: Station[]) => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
    await Promise.all(stations.map((s) => s.sharing.reconcile()));
  }
  await Promise.all(stations.map((s) => s.sharing.stateWritten()));
  await Promise.all(stations.map((s) => s.sharing.poolWritten()));
};

const SUB = { id: "claude-sub-1", name: "Claude Pro #1", runtime: "claude", access: { kind: "subscription" }, home: "homes/claude-sub-1", env: { SECRET_HOST_VAR: "host-only" } };
const KEY = { id: "deepseek", name: "DeepSeek", access: { kind: "api-provider", provider: "deepseek", key: "sk-made-up-key" }, home: "homes/deepseek", env: {} };
const SERVICE = { id: "colab-1", name: "Colab", access: { kind: "service", service: "colab" }, home: "homes/colab-1", env: {} };
const CODEX = { id: "codex-sub", name: "ChatGPT Plus", runtime: "codex", access: { kind: "subscription" }, home: "homes/codex-sub", env: {} };

const borrowedCopy = (s: Station) => s.config.raw().profiles.find((p: any) => p.share?.borrowed === true);

test("an account pool lends a subscription across workspaces one way, and takes it back at once", async () => {
  all.clear();
  const pool = station(A, [SUB, KEY, SERVICE], (pid) => (pid === SUB.id
    ? { check: { state: "ok", detail: "", models: null, checkedAt: 1 }, quota: { state: "ok", windows: [{ label: "5h", usedPercent: 42.4, resetsAt: Date.UTC(2026, 11, 10, 5) }], detail: null, checkedAt: 1 } }
    : { check: null, quota: null }));
  const cust = station(C);
  const other = station(D);
  const third = station(E);

  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL, name: "AFK Pool" }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({
    revision: 7, role: "pool",
    leases: [
      { lease_id: "pl_1", profile_id: SUB.id, share_id: null, targets: [{ workspace: CUST, station: C }] },
      { lease_id: "pl_2", profile_id: KEY.id, targets: [{ workspace: CUST, station: C }] },
    ],
  }));
  const share = put.accounts.find((a: any) => a.profile_id === SUB.id).share_id;
  assert.match(share, /^sh-[0-9a-f]{20}$/, "a share id is minted for a lease that names none");
  assert.equal(put.revision, 7);
  assert.equal(put.station, A);
  assert.equal(put.workspace, POOL);
  const keyAccount = put.accounts.find((a: any) => a.profile_id === KEY.id);
  assert.equal(keyAccount.lendable, false, "a key is never lent across workspaces");
  assert.equal(keyAccount.runtime, "deepseek", "a profile with no runtime is said by its provider, never null");
  assert.equal(keyAccount.access_kind, "api-provider");
  const serviceAccount = put.accounts.find((a: any) => a.profile_id === SERVICE.id);
  assert.deepEqual([serviceAccount.runtime, serviceAccount.access_kind, serviceAccount.lendable, serviceAccount.share_id], ["service", "service", false, null], "a service account: a string, never lent");
  assert.match(keyAccount.refusal, /only a subscription/);
  assert.deepEqual(keyAccount.active_targets, []);
  await settle(pool, cust, other, third);

  // ── the consumer has a read-only copy, its host the pool's station, serving its own workspace alone ──
  const copy = borrowedCopy(cust);
  assert.ok(copy, "the target has a copy");
  assert.deepEqual(copy.share, { id: share, borrowed: true, host: A, origin: "pool", hostWorkspace: POOL, poolName: "AFK Pool", workspaces: [CUST] });
  assert.deepEqual(copy.env, {}, "nothing of the host's environment goes out");
  assert.equal(copy.access.key, undefined);
  assert.equal(allowedIn(copy, CUST, CUST), true);
  assert.equal(allowedIn(copy, OTHER, CUST), false);
  assert.equal(cust.config.raw().profiles.length, 1, "the key's lease lent nothing");
  assert.equal(borrowedCopy(other), undefined, "a station of the workspace that is not a target has nothing");
  assert.deepEqual(cust.sharing.profileView(copy, CUST), { id: share, role: "user", host: A, allow: null, reachable: true, pausable: true, origin: "pool", hostWorkspace: POOL, poolName: "AFK Pool" });

  // Every ask names the consumer's workspace (`as`); every notice the pool's (`from`, `pool`).
  assert.ok(cust.asked.filter((a) => a.to === A).every((a) => a.workspace === POOL && a.request.as === CUST), "asked in the pool's workspace, as the customer's");
  const notices = pool.asked.filter((a) => a.to === C);
  assert.ok(notices.length > 0 && notices.every((a) => a.workspace === CUST && a.request.from === POOL && a.request.pool === true));

  // ── a short-lived token is lent ──
  assert.equal((await cust.sharing.lendClaude(copy)).token, "token-of-claude-sub-1");
  const state = await pool.sharing.poolState();
  assert.deepEqual(state.accounts.find((a: any) => a.profile_id === SUB.id), {
    profile_id: SUB.id, share_id: share, runtime: "claude", access_kind: "subscription", label: "Claude Pro #1", email: null, enabled: true, lendable: true, refusal: null,
    health: "ok", check_text: null, quota_summary: { used_pct: 42, reset_at: "2026-12-10T05:00:00.000Z" }, active_targets: [{ workspace: CUST, station: C, told_version: 1 }],
  });
  assert.deepEqual((await cust.sharing.poolState()).borrowed_leases, [{ share_id: share, host: A, host_workspace: POOL, runtime: "claude", reachable: true }]);
  assert.deepEqual((await cust.sharing.poolState()).accounts, [], "a consumer says none of its own accounts");

  // ── what is refused across workspaces ──
  const lend = (as: unknown) => ({ method: "share.lend", id: share, ...(as === undefined ? {} : { as }) });
  await assert.rejects(pool.sharing.handleOutside(D, lend(CUST), POOL), /not for this station/, "a station of the workspace that is no target");
  await assert.rejects(pool.sharing.handleOutside(C, lend(OTHER), POOL), /not for this station/, "a forged `as`");
  await assert.rejects(pool.sharing.handleOutside(C, lend(undefined), POOL), /says the workspace it is for/, "no `as`");
  await assert.rejects(pool.sharing.handleOutside(E, lend(OTHER), POOL), /not for this station/, "a station of a third workspace");
  for (const method of ["share.take", "share.borrow", "share.put", "share.autoChats"]) {
    await assert.rejects(pool.sharing.handleOutside(C, { method, id: share, as: CUST }, POOL), /not answered across workspaces/, method);
  }
  const keyShare = put.accounts.find((a: any) => a.profile_id === KEY.id).share_id;
  await assert.rejects(pool.sharing.handleOutside(C, { method: "share.get", id: keyShare, as: CUST }, POOL), /not for this station/, "a key's share is never handed out");
  // A notice from a pool this station does not keep, or naming another pool's workspace, is refused.
  await assert.rejects(other.sharing.handleOutside(A, { method: "share.changed", id: share, kind: "profile", version: 9, from: POOL, pool: true }, CUST), /takes no account pool's word/);
  await assert.rejects(cust.sharing.handleOutside(A, { method: "share.changed", id: share, kind: "profile", version: 9, from: OTHER, pool: true }, CUST), /takes no account pool's word/);
  await assert.rejects(cust.sharing.handleOutside(A, { method: "share.changed", id: share, kind: "profile", version: 9, from: POOL }, CUST), /says the pool it is of/);
  await assert.rejects(cust.sharing.handleOutside(A, { method: "share.changed", id: "sh-0123456789abcdef0123", kind: "skill", version: 1, from: POOL, pool: true }, CUST), /profiles alone/);
  await assert.rejects(cust.sharing.handleOutside(E, { method: "share.changed", id: share, gone: true, from: POOL, pool: true }, CUST), /takes no account pool's word/, "another station cannot take the copy away");
  assert.ok(borrowedCopy(cust));

  // ── revoked: told gone, the copy and its lent token taken away, every later ask refused ──
  const revoked = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 8, role: "pool", leases: [{ profile_id: SUB.id, share_id: share, targets: [] }] }));
  assert.deepEqual(revoked.accounts.find((a: any) => a.profile_id === SUB.id).active_targets, []);
  await assert.rejects(pool.sharing.handleOutside(C, lend(CUST), POOL), /not for this station/, "refused from the moment it is taken off");
  await assert.rejects(pool.sharing.handleOutside(C, { method: "share.get", id: share, as: CUST }, POOL), /not for this station/);
  await settle(pool, cust);
  assert.equal(borrowedCopy(cust), undefined, "the copy is gone");
  assert.ok(pool.asked.some((a) => a.to === C && a.request.method === "share.changed" && a.request.gone === true && a.request.from === POOL && a.request.pool === true));
  assert.deepEqual((await cust.sharing.poolState()).borrowed_leases, []);
  await assert.rejects(cust.sharing.lendClaude(copy), "nothing lent before is used");
  // A config of an older revision changes nothing.
  const stale = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 3, role: "pool", leases: [{ profile_id: SUB.id, share_id: share, targets: [{ workspace: CUST, station: C }] }] }));
  assert.equal(stale.revision, 8);
  await assert.rejects(pool.sharing.handleOutside(C, lend(CUST), POOL), /not for this station/);
});

test("a gone owed to a target that is away is told once it is back; a pool host no longer trusted drops its copy at once", async () => {
  all.clear();
  const pool = station(A, [CODEX]);
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL, name: "AFK Pool" }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: CODEX.id, share_id: "sh-made0up0share0id1", targets: [{ workspace: CUST, station: C }] }] }));
  assert.equal(put.accounts[0].share_id, "sh-made0up0share0id1", "the console's share id is kept");
  await settle(pool, cust);
  assert.ok(borrowedCopy(cust));

  // Away while taken back: owed, then told as it is back.
  all.delete(C);
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [] }));
  await settle(pool);
  assert.equal(pool.sharing.reachesOutside(C, CUST), true, "still reached, to be told it is gone");
  all.set(C, cust);
  await settle(pool, cust);
  assert.equal(borrowedCopy(cust), undefined);
  assert.equal(pool.sharing.reachesOutside(C, CUST), false, "nothing owed, nothing reached");

  // Lent again, then the consumer's machine no longer trusts the pool: dropped with its lent Codex login, no word needed.
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 3, role: "pool", leases: [{ profile_id: CODEX.id, share_id: "sh-made0up0share0id1", targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  const copy = borrowedCopy(cust);
  assert.ok(copy);
  const auth = join(cust.data, copy.home, "auth.json");
  mkdirSync(join(cust.data, copy.home), { recursive: true });
  writeFileSync(auth, JSON.stringify({ tokens: { access_token: "lent-made-up" } }));
  all.delete(A); // (no word from the pool is needed)
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [] }));
  assert.equal(borrowedCopy(cust), undefined, "dropped at once");
  assert.equal(existsSync(auth), false, "the lent Codex login is purged");
  assert.equal(cust.sharing.reachesOutside(A, POOL), false);
  all.set(A, pool);
});

test("a workspace's managers keep the pools it takes leases from; those the machine's agent keeps are its own", async () => {
  all.clear();
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL, name: "AFK Pool" }] }));
  assert.deepEqual(cust.sharing.poolHosts(CUST), [{ station: A, workspace: POOL, name: "AFK Pool", source: "local" }]);
  await assert.rejects(cust.sharing.deletePoolHost(CUST, A), PoolHostManaged);
  await assert.rejects(cust.sharing.putPoolHost(CUST, { station: A, workspace: POOL, name: "mine" }), PoolHostManaged);
  await assert.rejects(cust.sharing.putPoolHost(CUST, { station: "x", workspace: POOL }), PoolConfigError);
  await assert.rejects(cust.sharing.putPoolHost(CUST, { station: E, workspace: CUST }), /another workspace/);
  const hosts = await cust.sharing.putPoolHost(CUST, { station: E, workspace: OTHER, name: "Team pool" });
  assert.deepEqual(hosts.map((h) => [h.station, h.source]), [[A, "local"], [E, "member"]]);
  assert.equal(cust.sharing.reachesOutside(E, OTHER), true);
  // The machine's agent puts its config again: a member's host stays.
  const state = await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [] }));
  assert.deepEqual(state.trusted_hosts, [], "the state says the agent's own alone");
  assert.deepEqual(cust.sharing.poolHosts(CUST).map((h) => h.source), ["member"]);
  assert.deepEqual(cust.sharing.poolHosts(OTHER), [], "another workspace of the station's sees none of them");
  assert.deepEqual(await cust.sharing.deletePoolHost(CUST, E), []);
  assert.equal(cust.sharing.reachesOutside(E, OTHER), false);
});

test("the pool hosts' routes are a workspace manager's", async () => {
  all.clear();
  const cust = station(C);
  const r = accountRoutes({ accounts: {} as any, sharing: cust.sharing, overview: () => ({}) });
  const call = async (method: string, path: string, role: string, body?: unknown) => {
    const route = r.find((x) => x.method === method && x.pattern.test(path))!;
    const args = path.match(route.pattern)!.slice(1);
    const answer: any = await route.handle({ method, path, viewer: { sub: "u1", email: "lin@example.com", name: "Lin", role, workspace: CUST, device: "d1" }, lang: "en", headers: {}, body: Buffer.from(body === undefined ? "" : JSON.stringify(body)), query: [] } as any, args);
    return { status: answer.status, body: JSON.parse(String(answer.body)) };
  };
  assert.equal((await call("GET", "/pool/hosts", "member")).status, 403);
  assert.equal((await call("PUT", "/pool/hosts", "member", { station: E, workspace: OTHER })).status, 403);
  const added = await call("PUT", "/pool/hosts", "admin", { station: E, workspace: OTHER, name: "Team pool" });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.hosts, [{ station: E, workspace: OTHER, name: "Team pool", source: "member", consumerWorkspace: CUST }]);
  assert.equal((await call("PUT", "/pool/hosts", "owner", { station: "nope", workspace: OTHER })).status, 400);
  assert.equal((await call("GET", "/pool/hosts", "owner")).body.hosts.length, 1);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  assert.equal((await call("DELETE", `/pool/hosts/${A}`, "owner")).status, 409, "the machine's own is not deleted here");
  assert.deepEqual((await call("DELETE", `/pool/hosts/${E}`, "owner")).body.hosts.map((h: any) => h.source), ["local"]);
});

test("a pool config is taken only of its shape: no field it does not name, leases for a pool, hosts for a consumer", () => {
  const ok = parsePoolConfig({
    revision: 3, role: "pool",
    leases: [
      { lease_id: "pl_a", profile_id: "claude-sub-1", targets: [{ workspace: CUST, station: C }] },
      { lease_id: "pl_b", profile_id: "claude-sub-1", share_id: "sh-abc1234567", targets: [{ workspace: CUST, station: C }, { workspace: CUST, station: D }] },
    ],
  });
  assert.deepEqual(ok.leases, [{ lease_id: "pl_a", profile_id: "claude-sub-1", share_id: "sh-abc1234567", targets: [{ workspace: CUST, station: C }, { workspace: CUST, station: D }] }], "a profile's leases are one, targets deduplicated");
  const bad: [unknown, RegExp][] = [
    [null, /JSON object/],
    [{ revision: -1, role: "pool" }, /revision/],
    [{ revision: 1.5, role: "pool" }, /revision/],
    [{ revision: 1, role: "boss" }, /role/],
    [{ revision: 1, role: "pool", token: "x" }, /unknown field token/],
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p", targets: [], refresh_token: "x" }] }, /unknown field refresh_token/],
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p", targets: [{ workspace: CUST, station: C, key: "x" }] }] }, /unknown field key/],
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p", share_id: "nope", targets: [] }] }, /share_id/],
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p", targets: [{ workspace: CUST, station: "C" }] }] }, /64-hex/],
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p", share_id: "sh-abc1234567", targets: [] }, { profile_id: "q", share_id: "sh-abc1234567", targets: [] }] }, /two profiles/],
    [{ revision: 1, role: "consumer", leases: [{ profile_id: "p", targets: [] }] }, /only for a pool/],
    [{ revision: 1, role: "pool", trusted_hosts: [{ station: A, workspace: POOL }] }, /only for a consumer/],
    [{ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL, password: "x" }] }, /unknown field password/],
  ];
  for (const [body, why] of bad) assert.throws(() => parsePoolConfig(body), (e: Error) => e instanceof PoolConfigError && why.test(e.message), JSON.stringify(body));
  assert.equal(poolHealth({ state: "login" }, null), "needs_signin");
  assert.equal(poolHealth({ state: "ok" }, { state: "blocked", windows: [] }), "restricted");
  assert.equal(poolHealth({ state: "ok" }, { state: "ok", windows: [{ usedPercent: 100 }] }), "quota_exhausted");
  assert.equal(poolHealth({ state: "failed" }, null), "error");
  assert.equal(poolHealth(null, null), "unknown");
  assert.equal(quotaSummary(null), null);
});

/// A request on a Unix socket of the status's server, its answer parsed.
function onSocket(path: string, method: string, url: string, body?: string): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath: path, method, path: url, headers: body === undefined ? {} : { "content-type": "application/json" } }, (res) => {
      let text = "";
      res.on("data", (b) => (text += b));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: text.startsWith("{") ? JSON.parse(text) : text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("the local status socket serves the pool's state and takes its config, the status as before", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const time = testClock();
  const fibers = new Fibers("pool-status", time.clock);
  const dir = mkdtempSync(join(tmpdir(), "pool-sock-"));
  const path = join(dir, "status.sock");
  const status = () => statusOf({ version: "0.1.9", cloud: { origin: "https://cloud.example", workspace: POOL, station: A }, reached: true, running: [], processes: new Map(), waiting: [] });
  let side: { state(): Promise<unknown>; put(c: any): Promise<unknown> } | null = null;
  const s = statusServer(status, () => () => {}, fibers, () => side);
  await new Promise<void>((resolve) => s.server.listen(path, resolve));
  try {
    assert.equal(routeOf("PUT", "/v1/pool/config"), "poolConfig");
    assert.equal(routeOf("GET", "/v1/pool/state"), "poolState");
    assert.equal(routeOf("POST", "/v1/pool/config"), null);
    assert.equal((await onSocket(path, "GET", "/v1/pool/state")).status, 503, "while the station starts");
    side = { state: () => pool.sharing.poolState(), put: (c) => pool.sharing.putPoolConfig(c) };
    const none = await onSocket(path, "GET", "/v1/pool/state");
    assert.equal(none.status, 200);
    assert.deepEqual({ ...none.json, accounts: undefined }, { supported: true, consumer_supported: true, revision: 0, role: "none", station: A, workspace: POOL, origin: "https://cloud.example", accounts: undefined, trusted_hosts: [], borrowed_leases: [], error: null });
    assert.equal((await onSocket(path, "PUT", "/v1/pool/config", "{not json")).status, 400);
    const leaky = await onSocket(path, "PUT", "/v1/pool/config", JSON.stringify({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [], access_token: "x" }] }));
    assert.equal(leaky.status, 400);
    assert.match(leaky.json.error, /unknown field access_token/);
    const body = JSON.stringify({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, share_id: null, targets: [{ workspace: CUST, station: C }] }] });
    const first = await onSocket(path, "PUT", "/v1/pool/config", body);
    assert.equal(first.status, 200);
    assert.deepEqual(first.json.accounts[0].active_targets, [{ workspace: CUST, station: C, told_version: null }], "not told yet: null");
    const again = await onSocket(path, "PUT", "/v1/pool/config", body);
    assert.deepEqual(again.json, first.json, "idempotent");
    assert.equal(first.json.accounts[0].share_id, again.json.accounts[0].share_id, "the share id minted is kept");
    assert.doesNotMatch(JSON.stringify(again.json), /token|refresh|sk-/);
    const st = await onSocket(path, "GET", "/v1/status");
    assert.equal(st.status, 200);
    assert.equal(st.json.station, A);
    assert.equal((await onSocket(path, "GET", "/healthz")).status, 200);
  } finally {
    s.close();
    await fibers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("across workspaces the pool's share.* go to the shares, the rest to chats shared, each reached by its own word", async () => {
  const heard: string[] = [];
  let pool: { reachesOutside(t: string, w: string): boolean; handleOutside(p: string, r: any, w?: string): Promise<any> } | null = null;
  const outside = composeOutside({
    xshare: { reaches: (t) => t === "x", outside: async (_p, r: any) => (heard.push(`xshare:${r.method}`), {}) },
    pool: () => pool,
  });
  await outside.handle(C, { method: "session.read" }, CUST);
  await outside.handle(C, { method: "share.take" }, CUST);
  await assert.rejects(outside.handle(C, { method: "share.lend", as: CUST }, POOL), /starting/);
  pool = { reachesOutside: (t) => t === "p", handleOutside: async (_p, r) => (heard.push(`pool:${r.method}`), {}) };
  for (const m of ["share.changed", "share.slots", "share.copilotInvalidate", "share.version", "share.get", "share.lend", "share.status", "share.slotClaim", "share.slotRelease", "share.slotRenew", "share.copilotLease", "share.quotaReset"]) await outside.handle(C, { method: m }, CUST);
  for (const m of ["share.borrow", "share.put", "share.autoChats", "xshare.list"]) await outside.handle(C, { method: m }, CUST);
  assert.deepEqual(heard.filter((h) => h.startsWith("pool:")).length, 12);
  assert.deepEqual(heard.filter((h) => h.startsWith("xshare:")), ["xshare:session.read", "xshare:share.take", "xshare:share.borrow", "xshare:share.put", "xshare:share.autoChats", "xshare:xshare.list"], "never the pool's");
  assert.equal(outside.reaches("x", OTHER), true);
  assert.equal(outside.reaches("p", OTHER), true);
  assert.equal(outside.reaches("q", OTHER), false);
});

/// A made-up JWT whose `exp` is `at` (ms).
const jwt = (at: number, sub = "made-up") => `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(at / 1000), sub })).toString("base64url")}.c2ln`;
const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
// Made-up long-lived secrets kept on the pool machine: none of them may ever leave it.
const SECRETS = ["rt-claude-made-up", "rt-codex-made-up", "1//rt-agy-made-up", "gho_made_up_github_login", "sk-made-up-key", "agy-id-token-made-up", "agy-new-field-made-up"];
const AGY = { id: "agy-sub", name: "Antigravity", runtime: "agy", access: { kind: "subscription" }, home: "homes/agy-sub", env: {} };
const COPILOT = { id: "copilot-sub", name: "Copilot", runtime: "copilot", access: { kind: "subscription" }, home: "homes/copilot-sub", env: { COPILOT_GITHUB_TOKEN: "gho_made_up_github_login" } };

test("only short-lived execution tokens leave a pool station: never a refresh token, a GitHub login or a key", async () => {
  all.clear();
  wire.length = 0;
  const pool = station(A, [SUB, CODEX, AGY, COPILOT, KEY], undefined, {
    copilotExchange: async () => Response.json({ token: "copilot-exec-made-up", expires_at: Math.floor(Date.now() / 1000) + 1200, endpoints: { api: "https://api.githubcopilot.com" } }),
  });
  const cust = station(C);
  const home = (p: { home: string }) => join(pool.data, p.home);
  write(join(home(SUB), ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "token-of-claude-sub-1", refreshToken: "rt-claude-made-up", expiresAt: Date.now() + 8 * 3600_000 } }));
  write(join(home(CODEX), "auth.json"), JSON.stringify({ tokens: { id_token: jwt(Date.now() + 10 * 86_400_000, "lin@example.com"), access_token: jwt(Date.now() + 10 * 86_400_000), refresh_token: "rt-codex-made-up", account_id: "acct-made-up" }, last_refresh: "2026-12-01T00:00:00Z" }));
  write(agyToken(home(AGY)), JSON.stringify({ token: { access_token: "ya29.agy-exec-made-up", token_type: "Bearer", refresh_token: "1//rt-agy-made-up", id_token: "agy-id-token-made-up", expiry: new Date(Date.now() + 55 * 60_000).toISOString() }, auth_method: "consumer", id_token_email: "alice@example.com", future_credential: "agy-new-field-made-up" }));

  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL, name: "AFK Pool" }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({
    revision: 1, role: "pool",
    leases: [SUB, CODEX, AGY, COPILOT, KEY].map((p, i) => ({ lease_id: `pl_${i}`, profile_id: p.id, share_id: null, targets: [{ workspace: CUST, station: C }] })),
  }));
  await settle(pool, cust);
  const copyOf = (p: { id: string }) => {
    const share = put.accounts.find((a: any) => a.profile_id === p.id).share_id;
    return cust.config.raw().profiles.find((x: any) => x.share?.id === share);
  };
  assert.equal(copyOf(KEY), undefined, "a key is never lent");

  // What a consumer gets is a short-lived token to run with, and the rest of the sign-in stays on the pool machine.
  assert.equal((await cust.sharing.lendClaude(copyOf(SUB))).token, "token-of-claude-sub-1");
  await cust.sharing.lendCodex(copyOf(CODEX));
  const codexLent = JSON.parse(readFileSync(join(cust.data, copyOf(CODEX).home, "auth.json"), "utf8"));
  assert.equal(typeof codexLent.tokens.access_token, "string");
  assert.equal(codexLent.tokens.refresh_token, "lent-by-another-station", "Codex's file is given a stand-in, never the pool's refresh token");
  await cust.sharing.lendAgy(copyOf(AGY));
  const agyLent = JSON.parse(readFileSync(agyToken(join(cust.data, copyOf(AGY).home)), "utf8"));
  assert.equal(agyLent.token.access_token, "ya29.agy-exec-made-up");
  assert.equal(agyLent.token.refresh_token, undefined, "no Antigravity CLI refresh token is written where it is lent");
  assert.equal((await cust.sharing.lendCopilot(copyOf(COPILOT))).token, "copilot-exec-made-up", "a Copilot execution token, never the GitHub login");

  // Every request and answer that crossed (`share.get`, `share.lend`, `share.copilotLease`, `share.changed`, …), the
  // pool's state on both sides and the consumer's own files say none of the pool's long-lived secrets.
  const methods = new Set(wire.map((w) => w.request.method));
  for (const m of ["share.get", "share.lend", "share.copilotLease", "share.changed"]) assert.ok(methods.has(m), `${m} crossed`);
  const lends = wire.filter((w) => w.request.method === "share.lend" && w.answer !== undefined).map((w) => w.answer);
  assert.deepEqual(lends.map((l) => l.runtime).sort(), ["agy", "claude", "codex"]);
  for (const l of lends) assert.equal(typeof l.expiresAt, "number", "every lent token runs out");
  // (an Antigravity CLI sign-in goes out made of what is named alone: a field its CLI adds later stays on the pool)
  const agyFile = readFileSync(agyToken(join(cust.data, copyOf(AGY).home)), "utf8");
  for (const secret of SECRETS) assert.ok(!agyFile.includes(secret), `${secret} not in the lent Antigravity CLI sign-in`);
  const said = [JSON.stringify(wire), JSON.stringify(await pool.sharing.poolState()), JSON.stringify(await cust.sharing.poolState()), readFileSync(join(cust.data, "config.json"), "utf8")];
  for (const text of said) {
    for (const secret of SECRETS) assert.ok(!text.includes(secret), `${secret} never leaves the pool machine`);
    assert.doesNotMatch(text, /refresh_?token/i, "no refresh token by any name");
    assert.doesNotMatch(text, /"key"\s*:/, "no key");
  }
  const states = JSON.stringify(await pool.sharing.poolState());
  assert.doesNotMatch(states, /access_?token|copilot-exec|token-of-/i, "the pool's state says no execution token either");
});

test("a pool machine keeps its own subscriptions signed in while none is lent, through each login's one renewal", async () => {
  all.clear();
  let release: () => void = () => {};
  let gate: Promise<void> = Promise.resolve();
  const renews: string[] = [];
  const claudeAsks: string[] = [];
  let going = 0;
  let mostAtOnce = 0;
  let renewStarted: () => void = () => {};
  const codexFile = (s: Station) => join(s.data, CODEX.home, "auth.json");
  const codexAuth = (lasts: number) => JSON.stringify({ tokens: { id_token: jwt(Date.now() + lasts), access_token: jwt(Date.now() + lasts), refresh_token: "rt-codex-made-up", account_id: "acct-made-up" } });
  const pool: Station = station(A, [SUB, CODEX, KEY, { ...CODEX, id: "codex-off", home: "homes/codex-off", enabled: false }], undefined, {
    // (the Codex running on it renews it: the one renewal there is, renewOnce)
    codexRenewRunning: async (id) => {
      renews.push(id);
      renewStarted();
      mostAtOnce = Math.max(mostAtOnce, ++going);
      await gate;
      going--;
      write(join(pool.data, id === CODEX.id ? CODEX.home : "homes/codex-off", "auth.json"), codexAuth(10 * 86_400_000));
      return true;
    },
    // (Claude's renewal is claudeOAuthToken's, under its lock, when the token is near its end)
    claudeToken: async (p) => (claudeAsks.push(p.id), { token: "token-of-claude-sub-1", expiresAt: Date.now() + 8 * 3600_000 }),
  });
  const cust = station(C);
  write(codexFile(pool), codexAuth(2 * 3600_000));
  write(join(pool.data, "homes/codex-off", "auth.json"), codexAuth(2 * 3600_000));

  // Not a pool: nothing looked at.
  await pool.sharing.keepPoolSignedIn();
  assert.deepEqual([renews, claudeAsks], [[], []]);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));

  // A pool with no lease at all: every subscription of its own is kept (paused too), renewed only near its end.
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [] }));
  for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
  await pool.sharing.keepPoolSignedIn();
  assert.deepEqual(renews.sort(), ["codex-off", CODEX.id], "each Codex login near its end renewed once");
  assert.ok(claudeAsks.includes(SUB.id), "the Claude login is asked for, renewed there when near its end");
  assert.ok(!claudeAsks.includes(KEY.id) && !renews.includes(KEY.id), "a key is nothing to keep");
  renews.length = 0;
  await pool.sharing.keepPoolSignedIn();
  assert.deepEqual(renews, [], "a login far from its end is left as it is");

  // Lent and near its end: the keep and a consumer's lend go through the one renewal, never two at once.
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: CODEX.id, share_id: null, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  await pool.sharing.keepPoolSignedIn();
  write(codexFile(pool), codexAuth(2 * 3600_000));
  renews.length = 0;
  gate = new Promise((r) => (release = r));
  const copy = borrowedCopy(cust);
  wire.length = 0;
  // (waited for as each happens, not for a count of turns: the lend reads its copy off the disk first)
  const renewing = new Promise<void>((r) => (renewStarted = r));
  const lending = new Promise<void>((r) => (onCrossed = (request) => request?.method === "share.lend" && r()));
  const both = Promise.all([pool.sharing.keepPoolSignedIn(), cust.sharing.lendCodex(copy)]);
  await given(Promise.all([renewing, lending]), "the keep renews while the consumer asks");
  onCrossed = () => {};
  // (the pool reads the copy's file before the lend reaches the renewal under way)
  await settleFiles();
  release();
  await both;
  assert.ok(renews.length >= 1 && renews.every((id) => id === CODEX.id));
  assert.equal(mostAtOnce, 1, "never two renewals of a login at once, whoever asked");

  // The consumer keeps nothing alive of a copy: only its pool does.
  const before = renews.length;
  await cust.sharing.keepPoolSignedIn();
  assert.equal(renews.length, before);
});

test("pool ids are taken as the console makes them, and its state says strings within what the console takes", async () => {
  const ulid = "01JF8ZQ2N3X4Y5Z6A7B8C9D0EF";
  const uuid = "123e4567-e89b-12d3-a456-426614174000";
  const long = "w".repeat(256);
  for (const workspace of [ulid, uuid, "acme.corp:team_1", long]) {
    const ok = parsePoolConfig({ revision: 1, role: "pool", leases: [{ lease_id: `pl_${ulid}`, profile_id: `claude-sub.1@team+${uuid}`, targets: [{ workspace, station: C }] }] });
    assert.equal(ok.leases[0]!.targets[0]!.workspace, workspace);
    assert.equal(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace, consumer_workspace: uuid }] }).trusted_hosts[0]!.workspace, workspace);
  }
  const bad: [unknown, RegExp][] = [
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p", targets: [{ workspace: `${long}w`, station: C }] }] }, /workspace id/],
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p", targets: [{ workspace: "a/b", station: C }] }] }, /workspace id/],
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p".repeat(257), targets: [] }] }, /profile id/],
    [{ revision: 1, role: "pool", leases: [{ lease_id: "pl 1", profile_id: "p", targets: [] }] }, /lease_id/],
    [{ revision: 1, role: "pool", leases: Array.from({ length: 513 }, (_, i) => ({ profile_id: `p${i}`, targets: [] })) }, /at most 512/],
    [{ revision: 1, role: "consumer", trusted_hosts: Array.from({ length: 65 }, () => ({ station: A, workspace: POOL })) }, /at most 64/],
  ];
  for (const [body, why] of bad) assert.throws(() => parsePoolConfig(body), (e: Error) => e instanceof PoolConfigError && why.test(e.message), JSON.stringify(body).slice(0, 80));
  assert.equal(parsePoolConfig({ revision: 1, role: "pool", leases: Array.from({ length: 512 }, (_, i) => ({ profile_id: `p${i}`, targets: [] })) }).leases.length, 512);

  all.clear();
  const pool = station(A, [{ id: "bare", name: "n".repeat(300), home: "homes/bare" }, SUB]);
  const state = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  const bare = state.accounts.find((a: any) => a.profile_id === "bare");
  assert.deepEqual([bare.runtime, bare.access_kind, bare.label.length, bare.lendable], ["", "", 200, false], "never null, never past what the console takes");
  for (const a of state.accounts) {
    assert.equal(typeof a.runtime, "string");
    assert.equal(typeof a.access_kind, "string");
    for (const t of a.active_targets) assert.ok(t.told_version === null || Number.isSafeInteger(t.told_version));
  }
  assert.deepEqual(state.accounts.find((a: any) => a.profile_id === SUB.id).active_targets, [{ workspace: CUST, station: C, told_version: null }], "not told yet: null, never 0");
});

const root = typeof process.getuid === "function" && process.getuid() === 0;

test("a Claude token from claude setup-token is never lent to an account pool, nor any sign-in lasting longer than its provider's", async () => {
  all.clear();
  let lasts = 2 * 3600_000;
  const pool = station(A, [SUB], undefined, { claudeToken: async (p) => ({ token: `token-of-${p.id}`, expiresAt: Date.now() + lasts }) });
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  // A real sign-in: lent.
  mkdirSync(join(pool.data, SUB.home), { recursive: true });
  writeFileSync(join(pool.data, SUB.home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "token-of-claude-sub-1", refreshToken: "rt-made-up", expiresAt: Date.now() + 8 * 3600_000, scopes: ["user:inference", "user:profile"] } }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  const share = put.accounts[0].share_id;
  await settle(pool, cust);
  assert.equal((await pool.sharing.handleOutside(C, { method: "share.lend", id: share, as: CUST }, POOL)).token, "token-of-claude-sub-1");
  // Lasting longer than Claude's own sign-in would (whatever let it through): refused as it goes out.
  lasts = 30 * 86_400_000;
  await assert.rejects(pool.sharing.handleOutside(C, { method: "share.lend", id: share, as: CUST }, POOL), /lasting longer than its provider's own/);
  lasts = 2 * 3600_000;
  // The same profile signed in by `claude setup-token` (as the station keeps one: a year long, no refresh token).
  await saveClaudeToken(join(pool.data, SUB.home), "sk-ant-oat01-made-up-setup-token-000000", Date.now());
  const state = await pool.sharing.poolState();
  assert.deepEqual([state.accounts[0].lendable, state.accounts[0].refusal], [false, "a Claude token from claude setup-token is good for a year and is not lent to an account pool"], "refused as it is taken in");
  assert.deepEqual(state.accounts[0].active_targets, []);
  await assert.rejects(pool.sharing.handleOutside(C, { method: "share.lend", id: share, as: CUST }, POOL), /not for this station/, "and as it would go out");
  await settle(pool, cust);
  assert.equal(borrowedCopy(cust), undefined, "the target's copy is taken back");
});

test("a profile lent by a selector is not lent to an account pool", async () => {
  all.clear();
  const pool = station(A, [{ ...SUB, share: { id: "sh-selector000001", allow: null, selector: { labels: { team: "a" } } } }]);
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  assert.deepEqual([put.accounts[0].lendable, put.accounts[0].refusal], [false, "a profile lent by a selector is not lent to an account pool"]);
});

test("one consumer station of two workspaces borrows from one pool for each apart, and a lease taken back for one keeps the other", async () => {
  all.clear();
  const CUST2 = "cust-two";
  rosters[CUST2] = [C];
  try {
    const pool = station(A, [SUB, { ...CODEX }]);
    write(join(pool.data, CODEX.home, "auth.json"), JSON.stringify({ tokens: { id_token: jwt(Date.now() + 5 * 86_400_000), access_token: jwt(Date.now() + 5 * 86_400_000), refresh_token: "rt-made-up", account_id: "acct" } }));
    const cust = station(C);
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }, { station: A, workspace: POOL, consumer_workspace: CUST2 }] }));
    const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [
      { profile_id: SUB.id, targets: [{ workspace: CUST, station: C }, { workspace: CUST2, station: C }] },
      { profile_id: CODEX.id, targets: [{ workspace: CUST2, station: C }] },
    ] }));
    const shareOf = (id: string) => put.accounts.find((a: any) => a.profile_id === id).share_id;
    await settle(pool, cust);
    const copyOf = (id: string) => cust.config.raw().profiles.find((p: any) => p.share?.id === shareOf(id));
    assert.deepEqual(copyOf(SUB.id).share.workspaces, [CUST, CUST2], "one copy, serving both");
    assert.deepEqual(copyOf(CODEX.id).share.workspaces, [CUST2]);
    // The Codex lease is the second workspace's alone: asked as that one, not as the first workspace a copy of the pool had.
    wire.length = 0;
    await cust.sharing.lendCodex(copyOf(CODEX.id));
    assert.ok(wire.some((w) => w.request.method === "share.lend" && w.request.as === CUST2 && w.answer !== undefined));
    // Taken back for the first workspace only: the copy stays, serving the second, and is lent there.
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [
      { profile_id: SUB.id, share_id: shareOf(SUB.id), targets: [{ workspace: CUST2, station: C }] },
      { profile_id: CODEX.id, share_id: shareOf(CODEX.id), targets: [{ workspace: CUST2, station: C }] },
    ] }));
    await settle(pool, cust);
    assert.deepEqual(copyOf(SUB.id)?.share.workspaces, [CUST2], "kept for the workspace it is still lent to");
    assert.equal((await cust.sharing.lendClaude(copyOf(SUB.id))).token, "token-of-claude-sub-1");
    await assert.rejects(pool.sharing.handleOutside(C, { method: "share.lend", id: shareOf(SUB.id), as: CUST }, POOL), /not for this station/);
    // No longer trusted for the second workspace: what it borrowed for it alone is taken away.
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
    assert.equal(copyOf(CODEX.id), undefined);
    assert.equal(copyOf(SUB.id), undefined);
  } finally {
    delete rosters[CUST2];
  }
});

test("a pool's share never takes the place of a profile of the consumer's own going by the same share", async () => {
  all.clear();
  const S = "sh-0123456789abcdef0123";
  const pool = station(A, [SUB]);
  const cust = station(C, [{ id: "mine", name: "Mine", runtime: "claude", access: { kind: "subscription" }, home: "homes/mine", share: { id: S, allow: null }, env: {} }]);
  write(join(cust.data, "homes/mine", ".credentials.json"), "{\"claudeAiOauth\":{\"accessToken\":\"customer-own\"}}");
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, share_id: S, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  const mine = cust.config.raw().profiles.find((p: any) => p.id === "mine");
  assert.deepEqual([mine.home, mine.share], ["homes/mine", { id: S, allow: null }], "untouched");
  assert.equal(cust.config.raw().profiles.length, 1, "no copy over it");
  assert.equal(readFileSync(join(cust.data, "homes/mine", ".credentials.json"), "utf8").includes("customer-own"), true);
  assert.deepEqual(put.accounts[0].active_targets, [{ workspace: CUST, station: C, told_version: null }]);
  assert.deepEqual((await pool.sharing.poolState()).accounts[0].active_targets[0].told_version, null, "never counted as lent");
  // Taken back: the consumer's own is left as it is.
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [] }));
  await settle(pool, cust);
  assert.ok(existsSync(join(cust.data, "homes/mine", ".credentials.json")));
  assert.ok(cust.config.raw().profiles.some((p: any) => p.id === "mine"));
});

test("a target is counted as having a lease only once its copy is in place", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  wire.length = 0;
  // The consumer never gets the profile (its fetch lost on the way): the copy is not placed, and the pool does not count it.
  beforeAnswer = async (crossed) => {
    if (crossed.request.method === "share.get") throw new Error("peer unavailable");
  };
  try {
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
    await settle(pool, cust);
    assert.equal(borrowedCopy(cust), undefined);
    assert.equal((await pool.sharing.poolState()).accounts[0].active_targets[0].told_version, null, "not lent while not in place");
    assert.ok(wire.some((w) => w.request.method === "share.changed" && w.refused !== undefined), "the target refused the notice it could not act on");
  } finally {
    beforeAnswer = async () => {};
  }
  await pool.sharing.reconcile();
  await settle(pool, cust);
  assert.ok(borrowedCopy(cust));
  assert.equal((await pool.sharing.poolState()).accounts[0].active_targets[0].told_version, 1, "counted once in place");
});

test("a pool config not written is not said taken, and what it takes away stands", { skip: root ? "root writes through a read-only directory" : false }, async () => {
  all.clear();
  const pool = station(A, [SUB, { ...SUB, id: "claude-sub-2", home: "homes/claude-sub-2" }]);
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }, { workspace: CUST, station: D }] }] }));
  const share = put.accounts.find((a: any) => a.profile_id === SUB.id).share_id;
  await pool.sharing.poolWritten();
  const dir = join(pool.data, "share");
  chmodSync(dir, 0o500);
  try {
    // Taking D off, lending to E: not written. D is refused at once; E is not lent; the revision stands at 1.
    await assert.rejects(pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [
      { profile_id: SUB.id, share_id: share, targets: [{ workspace: CUST, station: C }] },
      { profile_id: "claude-sub-2", targets: [{ workspace: OTHER, station: E }] },
    ] })), PoolNotKept);
    const state = await pool.sharing.poolState();
    assert.equal(state.revision, 1, "not said taken");
    assert.deepEqual(state.accounts.find((a: any) => a.profile_id === SUB.id).active_targets.map((t: any) => t.station), [C]);
    assert.deepEqual(state.accounts.find((a: any) => a.profile_id === "claude-sub-2").active_targets, [], "nothing new lent");
    await assert.rejects(pool.sharing.handleOutside(D, { method: "share.get", id: share, as: CUST }, POOL), /not for this station/);
    assert.equal(pool.sharing.reachesOutside(E, OTHER), false);
  } finally {
    chmodSync(dir, 0o700);
  }
  // Put again once it can be kept: taken.
  assert.equal((await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, share_id: share, targets: [{ workspace: CUST, station: C }] }] }))).revision, 2);
});

test("what one target says it was refused never marks the pool's account for every target", async () => {
  all.clear();
  const asked: [string, boolean, string | undefined][] = [];
  const pool = station(A, [SUB], undefined, { status: async (pid, recheck, restricted) => (asked.push([pid, recheck === true, restricted]), { check: { state: "ok" }, quota: null }) });
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  await pool.sharing.handleOutside(C, { method: "share.status", id: put.accounts[0].share_id, as: CUST, recheck: true, restricted: "This organization has been disabled." }, POOL);
  assert.deepEqual(asked, [[SUB.id, true, undefined]], "checked again by the pool itself, the target's word not taken");
});

test("a lease taken back while a sign-in was on its way leaves nothing of it where it was lent", async () => {
  all.clear();
  const pool = station(A, [CODEX, SUB]);
  write(join(pool.data, CODEX.home, "auth.json"), JSON.stringify({ tokens: { id_token: jwt(Date.now() + 5 * 86_400_000), access_token: jwt(Date.now() + 5 * 86_400_000), refresh_token: "rt-made-up", account_id: "acct" } }));
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: CODEX.id, targets: [{ workspace: CUST, station: C }] }, { profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  const codex = cust.config.raw().profiles.find((p: any) => p.runtime === "codex");
  const claude = cust.config.raw().profiles.find((p: any) => p.runtime === "claude");
  const auth = join(cust.data, codex.home, "auth.json");
  // As the answer comes back, the consumer stops trusting the pool (its copies taken away first).
  beforeAnswer = async (crossed) => {
    if (crossed.request.method !== "share.lend") return;
    beforeAnswer = async () => {};
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [] }));
  };
  try {
    await assert.rejects(cust.sharing.lendCodex(codex));
    assert.equal(existsSync(auth), false, "no Codex login written back");
  } finally {
    beforeAnswer = async () => {};
  }
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 3, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  await settle(pool, cust);
  const again = cust.config.raw().profiles.find((p: any) => p.runtime === "claude");
  beforeAnswer = async (crossed) => {
    if (crossed.request.method !== "share.lend") return;
    beforeAnswer = async () => {};
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 4, role: "consumer", trusted_hosts: [] }));
  };
  try {
    await assert.rejects(cust.sharing.lendClaude(again ?? claude));
  } finally {
    beforeAnswer = async () => {};
  }
});

test("the pool's state says at most 512 of each list, lent and lendable ones first", () => {
  const xs = Array.from({ length: 600 }, (_, i) => ({ i, active_targets: i === 599 ? [{}] : [], lendable: i % 2 === 1 }));
  const kept = poolCapped(xs, (a) => (a.active_targets.length > 0 ? 0 : a.lendable ? 1 : 2));
  assert.equal(kept.length, 512);
  assert.ok(kept.some((a) => a.i === 599), "the lent one kept");
  assert.equal(kept.filter((a) => a.lendable).length, 300, "every lendable one kept");
  assert.deepEqual(kept.map((a) => a.i), [...kept.map((a) => a.i)].sort((a, b) => a - b), "in their order");
  assert.equal(poolCapped([1, 2, 3], () => 0).length, 3);
});

test("a pool host not answering stays unreachable though it is in no roster here", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  all.delete(A);
  await assert.rejects(cust.sharing.lendClaude(borrowedCopy(cust)));
  await cust.sharing.reconcile();
  await cust.sharing.stateWritten();
  assert.equal((await cust.sharing.poolState()).borrowed_leases[0].reachable, false, "not shown as reached");
  all.set(A, pool);
});

test("a gone owed to a target is told as soon as the target is heard from again, not after the retries", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  all.delete(C);
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, share_id: put.accounts[0].share_id, targets: [] }] }));
  await settle(pool);
  assert.equal(pool.sharing.reachesOutside(C, CUST), true, "owed while away");
  all.set(C, cust);
  wire.length = 0;
  // Only the target speaks (it woke up): the pool tells it at once.
  await assert.rejects(pool.sharing.handleOutside(C, { method: "share.version", id: put.accounts[0].share_id, as: CUST }, POOL), /not for this station/);
  await pool.sharing.poolTold();
  assert.equal(pool.sharing.reachesOutside(C, CUST), false, "told and no longer owed");
  assert.equal(borrowedCopy(cust), undefined);
});

test("the consumer's state says a borrowed lease only once its copy is in place", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  beforeAnswer = async (crossed) => {
    if (crossed.request.method === "share.get") throw new Error("peer unavailable");
  };
  try {
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
    await settle(pool, cust);
    assert.deepEqual((await cust.sharing.poolState()).borrowed_leases, [], "nothing said of a copy not in place");
  } finally {
    beforeAnswer = async () => {};
  }
  await pool.sharing.reconcile();
  await settle(pool, cust);
  assert.deepEqual((await cust.sharing.poolState()).borrowed_leases.map((l: any) => l.runtime), ["claude"]);
});

test("taken back for one workspace, a pool's copy stops serving it here at once, the pool reached or not", async () => {
  all.clear();
  const CUST2 = "cust-two";
  rosters[CUST2] = [C];
  try {
    const pool = station(A, [SUB]);
    const cust = station(C);
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }, { station: A, workspace: POOL, consumer_workspace: CUST2 }] }));
    const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }, { workspace: CUST2, station: C }] }] }));
    const share = put.accounts[0].share_id;
    await settle(pool, cust);
    // Slots held as each workspace: a renewal as one and the lease taken back for it leave the other's.
    await pool.sharing.handleOutside(C, { method: "share.slotClaim", id: share, session: "s-one", as: CUST }, POOL);
    await pool.sharing.handleOutside(C, { method: "share.slotClaim", id: share, session: "s-two", as: CUST2 }, POOL);
    await pool.sharing.handleOutside(C, { method: "share.slotRenew", active: [{ id: share, session: "s-one" }], as: CUST }, POOL);
    const held = () => [...(pool.sharing as any).hostedSlots.values()].map((e: any) => `${e.session}:${e.as}`).sort();
    assert.deepEqual(held(), ["s-one:cust-ws", "s-two:cust-two"]);
    // The copy can no longer be fetched again (its pool away for that): the workspace is still taken off here first.
    beforeAnswer = async (crossed) => {
      if (crossed.request.method === "share.get") throw new Error("peer unavailable");
    };
    try {
      await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, share_id: share, targets: [{ workspace: CUST2, station: C }] }] }));
      await settle(pool, cust);
      const copy = cust.config.raw().profiles.find((p: any) => p.share?.id === share);
      assert.deepEqual(copy.share.workspaces, [CUST2], "kept narrowed on disk before the gone was answered");
      assert.equal(allowedIn(copy, CUST, CUST), false);
      assert.deepEqual(JSON.parse(readFileSync(join(cust.data, "config.json"), "utf8")).profiles.find((p: any) => p.share?.id === share).share.workspaces, [CUST2]);
    } finally {
      beforeAnswer = async () => {};
    }
    assert.deepEqual(held(), ["s-two:cust-two"], "the lease kept keeps its slot");
  } finally {
    delete rosters[CUST2];
  }
});

test("pool config puts and the pool's writes go one at a time: an older one that waited never goes over a newer", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const lease = (rev: number, targets: any[]) => parsePoolConfig({ revision: rev, role: "pool", leases: [{ profile_id: SUB.id, share_id: "sh-serial00000001", targets }] });
  await Promise.all([pool.sharing.putPoolConfig(lease(5, [{ workspace: CUST, station: C }])), pool.sharing.putPoolConfig(lease(4, [{ workspace: CUST, station: D }]))]);
  await pool.sharing.poolWritten();
  const state = await pool.sharing.poolState();
  assert.equal(state.revision, 5);
  assert.deepEqual(state.accounts[0].active_targets.map((t: any) => t.station), [C]);
  const kept = JSON.parse(readFileSync(join(pool.data, "share", "pool.json"), "utf8"));
  assert.equal(kept.revision, 5, "what is written is the newer");
});

test("a member's pool host taken off but not written fails, and is no longer trusted meanwhile", { skip: root ? "root writes through a read-only directory" : false }, async () => {
  all.clear();
  const cust = station(C);
  await cust.sharing.putPoolHost(CUST, { station: E, workspace: OTHER, name: "Team pool" });
  await cust.sharing.poolWritten();
  const dir = join(cust.data, "share");
  chmodSync(dir, 0o500);
  try {
    await assert.rejects(cust.sharing.deletePoolHost(CUST, E), PoolNotKept);
    assert.deepEqual(cust.sharing.poolHosts(CUST), [], "no longer trusted");
    await assert.rejects(cust.sharing.putPoolHost(CUST, { station: A, workspace: POOL }), PoolNotKept);
    assert.deepEqual(cust.sharing.poolHosts(CUST), [], "one not written is not trusted");
  } finally {
    chmodSync(dir, 0o700);
  }
});

test("a gone refused for now (the target starting) stays owed and is told again", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  const real = cust.sharing.handleOutside.bind(cust.sharing);
  cust.sharing.handleOutside = async () => {
    throw new Error("station is starting");
  };
  try {
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, share_id: put.accounts[0].share_id, targets: [] }] }));
    await pool.sharing.poolTold();
    assert.equal(pool.sharing.reachesOutside(C, CUST), true, "still owed");
  } finally {
    cust.sharing.handleOutside = real;
  }
  await settle(pool, cust);
  assert.equal(pool.sharing.reachesOutside(C, CUST), false);
  assert.equal(borrowedCopy(cust), undefined);
});

test("a pool's copy never takes the id or home of a profile here that is no copy", async () => {
  all.clear();
  const S = "sh-0123456789abcdef9999";
  const pool = station(A, [SUB]);
  const cust = station(C, [{ id: `pool-${S}`, name: "Mine", runtime: "claude", access: { kind: "subscription" }, home: `homes/pool-${S}`, env: {} }]);
  write(join(cust.data, `homes/pool-${S}`, ".credentials.json"), "{\"claudeAiOauth\":{\"accessToken\":\"customer-own\"}}");
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, share_id: S, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  const copy = borrowedCopy(cust);
  assert.deepEqual([copy.id, copy.home], [`pool-${S}-2`, `homes/pool-${S}-2`]);
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [] }));
  await settle(pool, cust);
  assert.equal(borrowedCopy(cust), undefined);
  assert.ok(readFileSync(join(cust.data, `homes/pool-${S}`, ".credentials.json"), "utf8").includes("customer-own"), "the customer's own login untouched");
});

test("a session's slot on a pool's copy is held as the workspace its chat is in, from the borrower's own claim", async () => {
  all.clear();
  const CUST2 = "cust-two";
  rosters[CUST2] = [C];
  try {
    const pool = station(A, [SUB]);
    const cust = station(C);
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }, { station: A, workspace: POOL, consumer_workspace: CUST2 }] }));
    const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }, { workspace: CUST2, station: C }] }] }));
    const share = put.accounts[0].share_id;
    await settle(pool, cust);
    const copy = borrowedCopy(cust);
    // The second workspace's session claims first: held as that workspace, not the copy's first.
    assert.equal((await cust.sharing.claimBorrowedSlot(copy, "s-b", false, CUST2)).ok, true);
    assert.equal((await cust.sharing.claimBorrowedSlot(copy, "s-a", false, null)).ok, true, "a chat of the home workspace");
    const held = () => [...(pool.sharing as any).hostedSlots.values()].map((e: any) => `${e.session}:${e.as}`).sort();
    assert.deepEqual(held(), ["s-a:cust-ws", "s-b:cust-two"]);
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, share_id: share, targets: [{ workspace: CUST2, station: C }] }] }));
    assert.deepEqual(held(), ["s-b:cust-two"], "taken back for the first: the second's session keeps its slot");
    cust.sharing.releaseBorrowedSlot("s-b");
    for (let i = 0; i < 50 && held().length > 0; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(held(), [], "let go as the workspace it was held as");
  } finally {
    delete rosters[CUST2];
  }
});

test("a copy taken back whose config.json cannot be written is never said taken away, and is told again", { skip: root ? "root writes through a read-only directory" : false }, async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  chmodSync(cust.data, 0o500);
  try {
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, share_id: put.accounts[0].share_id, targets: [] }] }));
    await pool.sharing.poolTold();
    assert.equal(pool.sharing.reachesOutside(C, CUST), true, "still owed: the consumer could not take it away");
    await pool.sharing.reconcile();
    await pool.sharing.poolTold();
    assert.equal(pool.sharing.reachesOutside(C, CUST), true, "and not on a second try either while it cannot");
  } finally {
    chmodSync(cust.data, 0o700);
  }
  await pool.sharing.reconcile();
  await pool.sharing.poolTold();
  assert.equal(pool.sharing.reachesOutside(C, CUST), false);
  assert.equal(JSON.parse(readFileSync(join(cust.data, "config.json"), "utf8")).profiles.some((p: any) => p.share?.origin === "pool"), false, "gone on disk");
});

test("a pool's copy never takes a directory a profile here has, however its home is written", async () => {
  all.clear();
  const S = "sh-0123456789abcdef7777";
  const pool = station(A, [SUB]);
  const cust = station(C);
  // (a profile of another id whose home is the same directory, written rooted)
  const mine = { id: "mine", name: "Mine", runtime: "claude", access: { kind: "subscription" }, home: join(cust.data, "homes", `pool-${S}`), env: {} };
  writeFileSync(join(cust.data, "config.json"), JSON.stringify({ profiles: [mine] }));
  cust.config.raw();
  write(join(mine.home, ".credentials.json"), "{\"claudeAiOauth\":{\"accessToken\":\"customer-own\"}}");
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, share_id: S, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  const copy = borrowedCopy(cust);
  assert.ok(copy);
  assert.notEqual(join(cust.data, copy.home), mine.home);
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [] }));
  await settle(pool, cust);
  assert.ok(readFileSync(join(mine.home, ".credentials.json"), "utf8").includes("customer-own"));
});

test("a slot held as a workspace taken back is let go of, never renewed as another; one not written stays known to serve until it is", { skip: root ? "root writes through a read-only directory" : false }, async () => {
  all.clear();
  const CUST2 = "cust-two";
  rosters[CUST2] = [C];
  try {
    const pool = station(A, [SUB]);
    const cust = station(C);
    const both = [{ station: A, workspace: POOL }, { station: A, workspace: POOL, consumer_workspace: CUST2 }];
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: both }));
    const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }, { workspace: CUST2, station: C }] }] }));
    const share = put.accounts[0].share_id;
    await settle(pool, cust);
    const copy = borrowedCopy(cust);
    await cust.sharing.claimBorrowedSlot(copy, "s-a", false, null);
    await cust.sharing.claimBorrowedSlot(copy, "s-b", false, CUST2);
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, share_id: share, targets: [{ workspace: CUST2, station: C }] }] }));
    await settle(pool, cust);
    assert.equal(cust.sharing.hasBorrowedSlot("s-a"), false, "let go of here with its workspace's lease");
    await (cust.sharing as any).renewAllBorrowedSlots();
    const held = () => [...(pool.sharing as any).hostedSlots.values()].map((e: any) => `${e.session}:${e.as}`).sort();
    assert.deepEqual(held(), ["s-b:cust-two"], "never renewed as the other workspace");

    // The consumer stops trusting the pool for the second workspace while it cannot write config.json: not taken as done.
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 3, role: "pool", leases: [{ profile_id: SUB.id, share_id: share, targets: [{ workspace: CUST, station: C }, { workspace: CUST2, station: C }] }] }));
    await settle(pool, cust);
    assert.deepEqual(borrowedCopy(cust).share.workspaces, [CUST2, CUST]);
    chmodSync(cust.data, 0o500);
    try {
      await assert.rejects(cust.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [both[0]!] })));
      const onDisk = JSON.parse(readFileSync(join(cust.data, "config.json"), "utf8")).profiles.find((p: any) => p.share?.id === share);
      assert.deepEqual(onDisk.share.workspaces, [CUST2, CUST], "the file still says both");
      assert.deepEqual((cust.sharing as any).readState().borrowed[share].ases, [CUST2, CUST], "and so does what is kept, to be tried again");
    } finally {
      chmodSync(cust.data, 0o700);
    }
    await cust.sharing.reconcile();
    const now = JSON.parse(readFileSync(join(cust.data, "config.json"), "utf8")).profiles.find((p: any) => p.share?.id === share);
    assert.deepEqual(now.share.workspaces, [CUST], "narrowed once it can be written");
  } finally {
    delete rosters[CUST2];
  }
});

test("two workspaces' gones heard at once take the copy away whole, neither writing back what the other took", async () => {
  all.clear();
  const CUST2 = "cust-two";
  rosters[CUST2] = [C];
  try {
    const pool = station(A, [SUB]);
    const cust = station(C);
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }, { station: A, workspace: POOL, consumer_workspace: CUST2 }] }));
    const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }, { workspace: CUST2, station: C }] }] }));
    const share = put.accounts[0].share_id;
    await settle(pool, cust);
    assert.deepEqual(borrowedCopy(cust).share.workspaces, [CUST, CUST2]);
    const gone = { method: "share.changed", id: share, gone: true, from: POOL, pool: true };
    await Promise.all([cust.sharing.handleOutside(A, { ...gone }, CUST), cust.sharing.handleOutside(A, { ...gone }, CUST2)]);
    assert.equal(borrowedCopy(cust), undefined, "the copy is gone");
    assert.equal((cust.sharing as any).readState().borrowed[share], undefined, "and so is what is kept of it");
    assert.equal(JSON.parse(readFileSync(join(cust.data, "config.json"), "utf8")).profiles.some((p: any) => p.share?.id === share), false, "on disk too");
  } finally {
    delete rosters[CUST2];
  }
});
