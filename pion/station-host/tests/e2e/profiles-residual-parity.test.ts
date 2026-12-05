// Real-process E2E for Track Parity-6B Slice 2:
// - 11 remaining /profiles/* member routes (CRUD, priorities, machine, pace, fusion, login GET/DELETE, login-browser, move)
// - 6 residual local-admin -> member door routes (GET /host, POST /jobs/:p/stop, GET /search, POST /station/restart, POST /station/cloud-origin, GET /skills)
// - Strict read-only (403), non-manager (403), and cross-workspace isolation
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminCall, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { binOf, fresh, given, launch, plane, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const json = (o: unknown) => Buffer.from(JSON.stringify(o));
const baseProfile = { id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] };

test("Slice 2 parity: 11 /profiles/* member routes and 6 residual member routes with strict permissions", { skip, timeout: 120_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [baseProfile], connects: [] });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const joined = [{ workspace: "w2", workspace_name: "Other", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], revocations: [] }];
  const p = await plane(() => ({ workspace: "w1", workspace_name: "Team", name: "a", peers, grant_keys: grantKeys, joined, workspaces: joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(
    join(a.data, "mesh", "cloud.json"),
    JSON.stringify({ origin: p.origin, station: a.id, relay_url: "", relay_urls: [], revocations: [], workspace: "w1", workspace_name: "Team", name: "a", peers, grant_keys: grantKeys, joined }),
  );
  const sa = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out-s2"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bind = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [epOwner, epMember, epViewer, epW2] = [await bind(), await bind(), await bind(), await bind()];
  const detail = () => sa.err();
  try {
    const pa = await given("A's mesh", () => sa.meshPort(), detail);
    await given("A online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, detail);

    const owner = (await openAdminConn(epOwner, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", epOwner.id(), "owner", { sub: "u_alice", email: "alice@example.com" }))).conn;
    const member = (await openAdminConn(epMember, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", epMember.id(), "member", { sub: "u_bob", email: "bob@example.com" }))).conn;
    const viewer = (await openAdminConn(epViewer, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", epViewer.id(), "viewer", { sub: "u_view", email: "view@example.com" }))).conn;
    const w2Owner = (await openAdminConn(epW2, a.id, `127.0.0.1:${pa}`, signMemberJwt("w2", epW2.id(), "owner", { sub: "u_carol", email: "carol@example.com" }))).conn;

    const call = async (conn: Connection, method: string, path: string, body?: unknown) => {
      const r = await adminCall(conn, method, path, body === undefined ? {} : { "content-type": "application/json" }, body === undefined ? undefined : json(body));
      return { status: r.status, body: r.body, json: (() => { try { return JSON.parse(r.body); } catch { return null; } })() };
    };

    // 1. Remaining /profiles/* member routes
    assert.equal((await call(viewer, "POST", "/profiles", { runtime: "claude", name: "x", access: { kind: "anthropic-api", key: "k" } })).status, 403);
    const created = await call(owner, "POST", "/profiles", { runtime: "claude", name: "Keyed Team", access: { kind: "anthropic-api", key: "sk-ant-test-2" } });
    assert.equal(created.status, 200, created.body);
    const pid = created.json.id as string;
    assert.ok(pid && created.json.overview, created.body);

    assert.equal((await call(viewer, "PUT", `/profiles/${pid}`, { name: "No" })).status, 403);
    const edited = await call(owner, "PUT", `/profiles/${pid}`, { name: "Keyed Updated", priority: 5 });
    assert.equal(edited.status, 200, edited.body);
    assert.equal((await call(owner, "PUT", "/profiles/no-such", { name: "X" })).status, 404);

    assert.equal((await call(viewer, "PUT", "/profiles/priorities", { priorities: { [pid]: 1 } })).status, 403);
    assert.equal((await call(owner, "PUT", "/profiles/priorities", { priorities: { [pid]: 2 } })).status, 200);

    assert.equal((await call(viewer, "POST", "/profiles/machine", { runtime: "claude" })).status, 403);
    assert.equal((await call(owner, "POST", "/profiles/machine", { runtime: "bogus" })).status, 400);
    const mach = await call(owner, "POST", "/profiles/machine", { runtime: "claude" });
    assert.equal(mach.status, 200, mach.body);
    assert.equal(mach.json.id, "machine-claude");
    assert.equal((await call(owner, "POST", "/profiles/machine", { runtime: "claude" })).status, 409);

    const pace = await call(owner, "GET", "/profiles/pace");
    assert.equal(pace.status, 200, pace.body);
    assert.ok(pace.json.accounts && pace.json.speedHours && pace.json.speedQuarters, pace.body);

    const fusion = await call(owner, "GET", `/profiles/${pid}/fusion`);
    assert.equal(fusion.status, 200, fusion.body);
    assert.equal(fusion.json.fusion, null);
    assert.equal((await call(owner, "GET", "/profiles/no-such/fusion")).status, 404);

    const loginGet = await call(owner, "GET", `/profiles/${pid}/login`);
    assert.equal(loginGet.status, 200, loginGet.body);
    assert.equal(loginGet.json.job, null);
    assert.equal((await call(viewer, "DELETE", `/profiles/${pid}/login`)).status, 403);
    assert.equal((await call(owner, "DELETE", `/profiles/${pid}/login`)).status, 200);
    assert.equal((await call(viewer, "POST", `/profiles/${pid}/login-browser`)).status, 403);
    assert.equal((await call(owner, "POST", `/profiles/${pid}/login-browser`)).status, 409);

    assert.equal((await call(member, "POST", `/profiles/${pid}/move`, { station: a.id })).status, 403, "non-manager move 403");
    assert.equal((await call(owner, "POST", `/profiles/${pid}/move`, { station: "not-hex" })).status, 400);
    assert.equal((await call(owner, "POST", "/profiles/no-such/move", { station: a.id })).status, 404);

    assert.equal((await call(viewer, "DELETE", `/profiles/${pid}`)).status, 403);
    assert.equal((await call(owner, "DELETE", `/profiles/${pid}`)).status, 200);
    assert.equal((await call(owner, "DELETE", `/profiles/${pid}`)).status, 404);

    // 2. Residual local-admin -> member door routes + permission & workspace isolation
    const host = await call(owner, "GET", "/host");
    assert.equal(host.status, 200, host.body);
    assert.ok(typeof host.json.hostname === "string" && host.json.cpus >= 1, host.body);

    const skills = await call(owner, "GET", "/skills");
    assert.equal(skills.status, 200, skills.body);

    // Create a w1 session and seed a job on it to verify /search and /jobs/:p/stop workspace isolation.
    const made = await call(owner, "POST", "/sessions", { runtime: "claude", profile: "p", title: "UniqueSearchToken99" });
    assert.equal(made.status, 200, made.body);
    const key = made.json.key as string;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    db.prepare("INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log) VALUES (?, ?, 'bg', 'sleep 60', '/tmp', 'jtok-s2', 'running', ?, '/tmp/none.log')").run("job_w1_s2", key, Date.now());
    db.close();

    const searchW1 = await call(owner, "GET", "/search?q=UniqueSearchToken99");
    assert.equal(searchW1.status, 200, searchW1.body);
    assert.ok(searchW1.body.includes("UniqueSearchToken99"), searchW1.body);
    const searchW2 = await call(w2Owner, "GET", "/search?q=UniqueSearchToken99");
    assert.equal(searchW2.status, 200, searchW2.body);
    assert.ok(!searchW2.body.includes("UniqueSearchToken99"), `w2 must not see w1 chat in /search: ${searchW2.body}`);

    assert.equal((await call(viewer, "POST", "/jobs/job_w1_s2/stop")).status, 403, "viewer stop job 403");
    assert.equal((await call(w2Owner, "POST", "/jobs/job_w1_s2/stop")).status, 404, "w2 cannot stop w1 job");
    assert.equal((await call(owner, "POST", "/jobs/no-such-job/stop")).status, 404);

    assert.equal((await call(viewer, "POST", "/station/restart")).status, 403, "viewer restart 403");
    assert.equal((await call(member, "POST", "/station/restart")).status, 403, "member restart 403");
    assert.equal((await call(w2Owner, "POST", "/station/restart")).status, 403, "joined ws owner restart 403");
    assert.equal((await call(owner, "POST", "/station/restart")).status, 409, "home owner restart without launcher 409");

    assert.equal((await call(viewer, "POST", "/station/cloud-origin", { origin: "https://app.monoid.build" })).status, 403);
    assert.equal((await call(w2Owner, "POST", "/station/cloud-origin", { origin: "https://app.monoid.build" })).status, 403);
    assert.equal((await call(owner, "POST", "/station/cloud-origin", { origin: "https://evil.example" })).status, 400);
  } finally {
    await epOwner.close().catch(() => {});
    await epMember.close().catch(() => {});
    await epViewer.close().catch(() => {});
    await epW2.close().catch(() => {});
    await sa.stop().catch(() => {});
  }
});
