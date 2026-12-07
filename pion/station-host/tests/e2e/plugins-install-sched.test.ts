// Vertical slice 1 between two Pion stations over real loopback iroh with the workspace's hub on: an owner installs
// the real `sched_vn_affinity` build on A through the member door (`POST /plugins/install`, host_plugins
// `install.pion`), it reaches B by `plugin.*`, and B's `POST /scheduling/explain` runs it (its score in the trace,
// the VN station chosen). Refused: a member who is no owner or admin (403), an epoch read before (409), the same copy
// again (409). A module changed by a byte on B's disk is left out and the explain answers as without it (fail-open);
// its traps quarantine it on B alone, and `POST /plugins/clear-quarantine` lifts that with no epoch spent. Safe mode's
// signatures (403 with nothing kept, an owner's head signed again at the same epoch) are host_plugins' install_test.
// Under scripts/native.ts run (mesh runner), as plugins-hub-sync.test.ts.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { binOf, fresh, given, launch, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { hubPlane } from "./plugins-hub-harness.ts";

setupRetireHarness();

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const WS = "w1";
const ID = "monoid.example.sched-vn-affinity";
const repo = (p: string) => new URL(`../../../../${p}`, import.meta.url);
const wasm = readFileSync(repo("pion/sched/packages/sched_plugin/testdata/sched_vn_affinity.wasm"));
const manifest = readFileSync(repo("pion/plugin_sdk/examples/sched_vn_affinity/manifest.json"), "utf8");

/// The registry at `epoch` with the plugin, as a device outside safe mode makes it (`plugin_registry::canonical_json`).
const registryText = (epoch: number) => JSON.stringify({
  schema: 1, workspace: WS, epoch,
  entries: [{
    id: ID, version: "0.1.0", enabled: true, manifest_json: manifest, manifest_sha256: sha(manifest), wasm_sha256: sha(wasm), wasm_size: wasm.length,
    tier: "Tier1PureWorkspace", granted_caps: JSON.stringify([{ key: "sched.hooks", params: ["filter", "score"] }]),
    installed_by: "u-owner", installed_epoch: epoch, approval_sig: null,
  }],
  head_sig: null,
});

/// What the plugin's conformance case `vn-connect-affinity-picks-vn` decides, asked of a station.
function explainBody() {
  const v = JSON.parse(readFileSync(repo("pion/sched/vectors/plugin_conformance.json"), "utf8"));
  const c = v.cases.find((x: any) => x.name === "vn-connect-affinity-picks-vn");
  const w = v.worlds[c.world];
  return { policy: w.policy, world: w.world, request: c.request, nowMs: c.nowMs };
}

test("vertical slice 1: an owner's install on A reaches B and B's scheduler runs it; refusals, fail-open and quarantine", { skip, timeout: 120_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const [a, b] = [stationDir({ language: "en" }), stationDir({ language: "en" })];
  const [pa, pb] = [{ id: a.id, name: "a", ips: [] as string[] }, { id: b.id, name: "b", ips: [] as string[] }];
  const hub = await hubPlane(WS, (id, hubUrl) => ({
    workspace: WS, workspace_name: "Team", name: id.slice(0, 4), relay_url: "", relay_urls: [], revocations: [],
    peers: [pa, pb], grant_keys: grantKeys, hub: { url: hubUrl, workspaces: [WS] },
  }));
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    writeFileSync(join(s.data, "mesh", "cloud.json"), hub.cloud(s.id));
  }
  const env = (n: string) => ({ PATH: binOf(`${n}-reply`), FAKE_OUT: fresh("out"), FAKE_STATION: n, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const [sa, sb] = [await launch(a.data, a.app, env("a")), await launch(b.data, b.app, env("b"))];
  const detail = () => `hub asks=${JSON.stringify(hub.viaHub)}\nA ${sa.err()}\nB ${sb.err()}`;
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const device = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const ports = [await given("A's mesh", () => sa.meshPort(), detail), await given("B's mesh", () => sb.meshPort(), detail)];
    [pa, pb].forEach((p, i) => (p.ips = [`127.0.0.1:${ports[i]}`]));
    await given("the hub welcomed both", () => hub.hubs.size === 2, detail);
    hub.push(a.id, b.id);
    for (const s of [a, b]) await given("its peers' addresses", () => readJson(join(s.data, "mesh", "cloud.json"))?.peers?.every((x: any) => x.ips.length === 1), detail);
    const member = async (station: string, port: number, role: string, sub: string) => {
      const ep = await device();
      const c = await openAdminConn(ep, station, `127.0.0.1:${port}`, signMemberJwt(WS, ep.id(), role, { sub, email: `${sub}@example.com` }));
      assert.ok(c.helloReply.ok, JSON.stringify(c.helloReply));
      return async (method: string, path: string, body?: unknown) => {
        const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
        const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
        const text = r.body.toString("utf8");
        return { status: r.status, text, json: JSON.parse(text || "null") };
      };
    };
    const ownerA = await member(a.id, ports[0]!, "owner", "u-owner");
    const plainA = await member(a.id, ports[0]!, "member", "u-member");
    const ownerB = await member(b.id, ports[1]!, "owner", "u-owner");

    const before = await ownerA("GET", "/plugins");
    assert.equal(before.status, 200, before.text);
    assert.equal(before.json.epoch, 0);
    assert.equal(before.json.headOk, true);
    const install = { registry: registryText(1), blobs: { [sha(wasm)]: wasm.toString("base64") }, expectedEpoch: 0 };
    // ② a member who is no owner or admin
    assert.equal((await plainA("POST", "/plugins/install", install)).status, 403);
    const done = await ownerA("POST", "/plugins/install", install);
    assert.equal(done.status, 200, done.text);
    assert.equal(done.json.epoch, 1);
    // ③ the epoch read before, and the same copy again at the new one: 409, never a silent 200
    assert.equal((await ownerA("POST", "/plugins/install", install)).status, 409);
    assert.equal((await ownerA("POST", "/plugins/install", { ...install, expectedEpoch: 1 })).status, 409);

    // it reaches B over `plugin.*`, and B's scheduler runs it
    const blobOnB = join(b.data, "workspaces", WS, "plugins", "blobs", `${sha(wasm)}.wasm`);
    await given("the install on B", () => { try { return readFileSync(join(b.data, "workspaces", WS, "plugins", "registry.json"), "utf8") === registryText(1); } catch { return false; } }, detail, 40_000);
    const onB = await ownerB("GET", "/plugins");
    assert.deepEqual(onB.json.plugins.map(({ id, state, why }: any) => ({ id, state, why })), [{ id: ID, state: "ready", why: "" }], onB.text);
    assert.deepEqual(onB.json.plugins[0].effectiveCaps, ["sched.hooks"], onB.text);
    assert.equal(onB.json.plugins[0].quarantined, false, onB.text);
    const t0 = performance.now();
    const ex = await ownerB("POST", "/scheduling/explain", explainBody());
    const ms = performance.now() - t0;
    assert.equal(ex.status, 200, ex.text);
    assert.equal(ex.json.decision.selected.targetId, "vn-hcm-1", ex.text);
    assert.ok(ex.text.includes(`"plugin:${ID}/vn-connect-affinity":80`), ex.text);
    console.log(`explain on B with the plugin: ${ms.toFixed(1)} ms over the member door`);

    // ① a byte changed on B's disk: B answers as without the plugin, and its traps quarantine it there alone
    const good = readFileSync(blobOnB);
    const bad = Buffer.from(good);
    bad[bad.length - 1] ^= 1;
    writeFileSync(blobOnB, bad);
    for (let i = 0; i < 3; i++) {
      const open = await ownerB("POST", "/scheduling/explain", explainBody());
      assert.equal(open.status, 200, open.text);
      assert.ok(!open.text.includes('"plugin:'), open.text);
    }
    const quarantined = await given("quarantined on B", async () => {
      const r = await ownerB("GET", "/plugins");
      return r.json.plugins[0].state === "quarantined" ? r : null;
    }, detail);
    assert.equal(quarantined.json.epoch, 1);
    assert.equal((await ownerA("GET", "/plugins")).json.plugins[0].state, "ready", "A's own is untouched");

    // ⑥ the module put right, the quarantine lifted on B alone, no epoch spent
    writeFileSync(blobOnB, good);
    assert.equal((await ownerB("POST", "/plugins/clear-quarantine", { workspace: "w2", id: ID })).status, 403);
    const lifted = await ownerB("POST", "/plugins/clear-quarantine", { workspace: WS, id: ID });
    assert.equal(lifted.status, 200, lifted.text);
    const after = await ownerB("GET", "/plugins");
    assert.equal(after.json.epoch, 1);
    assert.equal(after.json.plugins[0].state, "ready", after.text);
    assert.equal(after.json.registry, registryText(1));
    assert.ok((await ownerB("POST", "/scheduling/explain", explainBody())).text.includes(`"plugin:${ID}/vn-connect-affinity":80`));
  } finally {
    await sa.stop();
    await sb.stop();
  }
});
