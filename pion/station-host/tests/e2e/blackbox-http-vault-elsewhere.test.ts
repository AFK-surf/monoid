// Black-box parity of station/test/vault-elsewhere.test.ts against two `stillfail-station-pion` stations of one
// workspace (cedar, where the chat is, and orchard) on loopback iroh: a vault's secret used on another station
// (secrets.ts `heard`). A grant asked for orchard runs its commands there, in the chat's directory on it, the value in
// its variable and hidden in what comes back, and nowhere else; a grant for cedar is not taken to orchard; a timed
// grant on a station not reached says so (never that it needs an update) and runs again once it is back; a secret to
// keep read on orchard comes back to be kept, never shown, one whose command fails there says so with the value
// hidden. The member decides each card on the member door. Before them, the plain library's workspace isolation.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminCall, adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip, pair } from "./fault-replica-retire-harness.ts";

const TOKEN = "tok-elsewhere-0123456789abcdef";

function mcpCall(port: number, token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const req = httpRequest({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(payload) } }, (res) => {
      let out = "";
      res.on("data", (d) => (out += d));
      res.on("end", () => {
        try {
          const r = JSON.parse(out).result;
          resolve({ text: (r?.content ?? []).map((c: any) => c.text ?? "").join("\n"), isError: r?.isError === true });
        } catch { reject(new Error(out)); }
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

const profile = { id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] };

/// cedar and orchard in w1 (orchard's environment `orchardEnv`), bob a member on cedar's member door with a chat there.
async function stations(orchardEnv: Record<string, string> = {}) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const two = await pair(["cedar", "orchard"], [{ language: "zh", profiles: [profile], connects: [] }, { language: "zh", profiles: [profile], connects: [] }], [{}, orchardEnv], [false, false], grantKeys);
  const [cedar] = two.stations;
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const bob = (await openAdminConn(ep, two.a.id, `127.0.0.1:${cedar.meshPort()}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u_bob", email: "bob@x.com" }))).conn;
  const call = async (conn: Connection, method: string, path: string, body?: unknown) => {
    const r = await adminCall(conn, method, path, body === undefined ? {} : { "content-type": "application/json" }, body === undefined ? undefined : Buffer.from(JSON.stringify(body)));
    return { status: r.status, body: r.body, json: (() => { try { return JSON.parse(r.body); } catch { return null; } })() };
  };
  const made = await call(bob, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Router" });
  assert.equal(made.status, 200, made.body);
  const key = made.json.key as string;
  const db = new DatabaseSync(join(two.a.data, "stillfail.db"), { timeout: 5000 });
  const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string }).token;
  const workspace = (db.prepare("SELECT workspace FROM sessions WHERE key = ?").get(key) as { workspace: string }).workspace;
  const mcp = (name: string, args: Record<string, unknown>) => mcpCall(two.stations[0].door, token, name, args);
  const cardOf = (request: string) => db.prepare("SELECT text, card FROM entries WHERE card LIKE ? ORDER BY n DESC LIMIT 1").get(`%${request}%`) as { text: string; card: string } | undefined;
  const told = (like: string) => (db.prepare("SELECT text FROM entries WHERE author_kind = 'station' AND text LIKE ? ORDER BY n DESC LIMIT 1").get(like) as { text: string } | undefined)?.text;
  const requestOf = (text: string) => /request (r_[0-9A-Z]+)/.exec(text)?.[1] ?? assert.fail(`no request in: ${text}`);
  const pending = async () => (await call(bob, "GET", "/vault/requests")).json.requests as any[];
  /// bob's token kept on cedar's plain library.
  const keepToken = async () => {
    const saved = await mcp("secret_save", { name: "Router", about: "the router", kind: "token", reason: "keep", value: TOKEN, env: "ROUTER_TOKEN" });
    assert.equal(saved.isError, false, saved.text);
    const kept = await call(bob, "POST", "/vault/plain/saves", { request: requestOf(saved.text) });
    assert.equal(kept.status, 200, kept.body);
  };
  /// A use asked (`args`), granted for an hour by bob (`timed`: one an idle hour ends): its request.
  const granted = async (args: Record<string, unknown>, timed = false) => {
    const asked = await mcp("secret_use", { item: "Router", reason: "read the router's counters", ...args });
    assert.equal(asked.isError, false, asked.text);
    const id = requestOf(asked.text);
    const grant = await call(bob, "POST", "/vault/plain/grants", { request: id, scope: "hour", ...(timed ? { timeout: { kind: "idle", seconds: 3600 } } : {}) });
    assert.equal(grant.status, 200, grant.body);
    return id;
  };
  const close = async () => {
    db.close();
    await ep.close();
    for (const s of two.stations) await s.stop().catch(() => {});
  };
  return { two, bob, call, key, db, workspace, mcp, cardOf, told, requestOf, pending, keepToken, granted, close };
}

/// The two-station tests' stations in the order the tests run (orchard's environment for each), each pair with its own
/// directories, plane and kernel-given ports. A test's pair is begun no later than the test before it starts, so coming
/// up (about two thirds of such a test) overlaps the test before instead of following it; two pairs at most at once.
const pairs: Record<string, string>[] = [{}, {}, {}, { TOKEN_ON_ORCHARD: TOKEN }];
const begun: ReturnType<typeof stations>[] = [];
const begin = (i: number) => {
  if (i >= pairs.length || begun[i] !== undefined) return;
  begun[i] = stations(pairs[i]);
  begun[i]!.catch(() => {});
};
const taken: boolean[] = [];
/// Test `i`'s stations, then its own to close; the next test's begun beside them.
const stationsOf = (i: number) => {
  begin(i);
  begin(i + 1);
  taken[i] = true;
  return begun[i]!;
};
// A pair begun for a test that never ran (a name pattern left it out, the file was cut short) is closed here: who
// begins it closes it. Registered before the harness's own after(), which runs later (after() runs in order) and kills
// what is left and removes the directories: a pair still coming up finishes while its plane and directories stand.
after(async () => {
  for (const [i, s] of begun.entries()) if (s !== undefined && !taken[i]) await s.then((t) => t.close(), () => {});
});
setupRetireHarness();

test("blackbox: a grant asked for another station runs its commands there, in the chat's directory, the value hidden; nowhere else", { skip, timeout: 120_000 }, async () => {
  const s = await stationsOf(0);
  try {
    await s.keepToken();
    const none = await s.mcp("secret_use", { item: "Router", reason: "x", station: "mini" });
    assert.equal(none.isError, true);
    assert.match(none.text, /no station mini/);

    const asked = await s.mcp("secret_use", { item: "Router", reason: "read the router's counters", command: "curl …", station: "orchard" });
    assert.equal(asked.isError, false, asked.text);
    const id = s.requestOf(asked.text);
    const waiting = (await s.pending()).find((r) => r.id === id);
    assert.deepEqual(waiting?.runOn, { id: s.two.b.id, name: "orchard" });
    const card = s.cardOf(id)!;
    assert.ok(card.text.includes("curl …"), card.text);
    assert.equal(JSON.parse(card.card).assignee, "bob@x.com");
    assert.equal((await s.call(s.bob, "POST", "/vault/plain/grants", { request: id, scope: "hour" })).status, 200);
    assert.match(await given("the agent told it is granted", () => s.told(`Granted: %${id}%`), s.two.stations[0].err), new RegExp(`Run with secret_run \\{grant: "${id}"`));

    // Run there: in the chat's directory on orchard, the value in its variable, hidden in what comes back.
    const out = await s.mcp("secret_run", { grant: id, command: 'pwd; echo "token=$ROUTER_TOKEN"' });
    assert.equal(out.isError, false, out.text);
    assert.match(out.text, /^exit code 0/);
    const there = realpathSync(s.two.b.data);
    const room = /^(\/\S+)$/m.exec(out.text)?.[1] ?? assert.fail(out.text);
    assert.ok(room.startsWith(there + "/"), `ran in orchard's ${there}: ${out.text}`);
    assert.ok(!room.startsWith(realpathSync(s.two.a.data)), "never on cedar");
    assert.ok(out.text.includes("token=[已隐藏]") && !out.text.includes(TOKEN), out.text);
    // A directory under it (the tool's `cwd`, under the chat's directory here: the same under it there); never above it.
    mkdirSync(join(s.workspace, "logs"), { recursive: true });
    const sub = await s.mcp("secret_run", { grant: id, command: "pwd", cwd: "logs" });
    assert.equal(sub.isError, false, sub.text);
    assert.ok(sub.text.includes(`\n${join(room, "logs")}`), sub.text);
    const above = await s.mcp("secret_run", { grant: id, command: "pwd", cwd: "../x" });
    assert.equal(above.isError, true);
    assert.doesNotMatch(above.text, /exit code/);
    assert.match(above.text, /\bsession'?s? (directory|workspace)\b/, above.text);
    // Named the same station, or not at all; not this one.
    const same = await s.mcp("secret_run", { grant: id, command: "true", station: "ORCHARD" });
    assert.match(same.text, /^exit code 0/, same.text);
    const here = await s.mcp("secret_run", { grant: id, command: "true", station: "cedar" });
    assert.equal(here.isError, true);
    assert.match(here.text, /for commands on orchard/);

    // A grant for this station is not taken elsewhere.
    const mine = await s.granted({ reason: "here" });
    const elsewhere = await s.mcp("secret_run", { grant: mine, command: "true", station: "orchard" });
    assert.equal(elsewhere.isError, true);
    assert.match(elsewhere.text, /ask again with secret_use \{station: "orchard"\}/);
    const local = await s.mcp("secret_run", { grant: mine, command: "pwd" });
    assert.match(local.text, /^exit code 0/, local.text);
    assert.ok(local.text.includes(realpathSync(s.workspace)), `a local grant runs in the chat's own directory on cedar: ${local.text}`);
  } finally {
    await s.close();
  }
});

// secrets.ts says where a use asked for another station runs: on its card (`vault.station` and its words,
// station.vault.card.runOn: 运行在：<station>) and, once granted, to the agent ("Its commands run on <station>").
test("blackbox: the card of a use asked for another station says where its commands run", { skip, timeout: 120_000 }, async () => {
  const s = await stationsOf(1);
  try {
    await s.keepToken();
    const asked = await s.mcp("secret_use", { item: "Router", reason: "read the router's counters", command: "curl …", station: "orchard" });
    assert.equal(asked.isError, false, asked.text);
    const id = s.requestOf(asked.text);
    const card = s.cardOf(id)!;
    assert.equal(JSON.parse(card.card).vault.station, "orchard", card.card);
    assert.match(card.text, /运行在：orchard/);
    // And the agent told, once granted, where its commands run.
    assert.equal((await s.call(s.bob, "POST", "/vault/plain/grants", { request: id, scope: "hour" })).status, 200);
    assert.match(await given("the agent told it is granted", () => s.told(`Granted: %${id}%`), s.two.stations[0].err), /Its commands run on orchard/);
  } finally {
    await s.close();
  }
});

test("blackbox: a timed grant on a station not reached says so, never that it needs an update, and runs once it is back", { skip, timeout: 120_000 }, async () => {
  const s = await stationsOf(2);
  try {
    await s.keepToken();
    const id = await s.granted({ command: "true", station: "orchard" }, true);
    const run = () => s.mcp("secret_run", { grant: id, command: "true" });
    assert.match((await run()).text, /^exit code 0/);
    // orchard gone.
    await s.two.stations[1].stop();
    const gone = await run();
    assert.equal(gone.isError, true);
    assert.match(gone.text, /orchard could not be reached/);
    assert.doesNotMatch(gone.text, /update/);
    // orchard back.
    await s.two.start(1);
    const back = await given("orchard reached again", async () => { const r = await run(); return /^exit code 0/.test(r.text) ? r : null; }, s.two.stations[0].err, 60_000);
    assert.match(back.text, /^exit code 0/);
  } finally {
    await s.close();
  }
});

test("blackbox: a secret to keep read on another station: its command runs there; the value comes back to be kept, never shown", { skip, timeout: 120_000 }, async () => {
  const s = await stationsOf(3);
  try {
    const asked = await s.mcp("secret_save", { name: "1Password item", about: "an item", kind: "token", reason: "keep it", command: 'printf "%s" "$TOKEN_ON_ORCHARD"', station: "orchard" });
    assert.equal(asked.isError, false, asked.text);
    const id = s.requestOf(asked.text);
    const r = await given("the request waiting", async () => (await s.pending()).find((x) => x.id === id), s.two.stations[0].err);
    assert.deepEqual(r.runOn, { id: s.two.b.id, name: "orchard" });
    assert.equal(JSON.parse(s.cardOf(id)!.card).vault.station, "orchard");
    assert.ok(!JSON.stringify(r).includes(TOKEN));
    assert.ok(!JSON.stringify(s.cardOf(id)).includes(TOKEN));
    const kept = await s.call(s.bob, "POST", "/vault/plain/saves", { request: id });
    assert.equal(kept.status, 200, kept.body);
    const items = (await s.call(s.bob, "GET", "/vault/plain")).json.items as any[];
    const item = items.find((i) => i.name === "1Password item");
    const whole = await s.call(s.bob, "GET", `/vault/plain/item?id=${item.id}`);
    assert.equal(whole.json.item.fields.value, TOKEN);
    // One whose command fails there says so, the value hidden.
    const bad = await s.mcp("secret_save", { name: "Bad", about: "bad", kind: "token", reason: "x", command: `printf '${TOKEN}'; echo "oops ${TOKEN}" >&2; exit 2`, station: "orchard" });
    assert.equal(bad.isError, true, bad.text);
    assert.match(bad.text, /exit code 2/);
    assert.ok(bad.text.includes("oops [已隐藏]") && !bad.text.includes(TOKEN), bad.text);
    const value = await s.mcp("secret_save", { name: "V", about: "v", kind: "token", reason: "x", value: "v", station: "orchard" });
    assert.equal(value.isError, true);
    assert.match(value.text, /give command/);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: /vault/plain isolates secrets strictly between w1 and w2 workspaces", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const w1 = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const w2 = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1.helloReply.ok && w2.helloReply.ok);

    const ask = async (c: typeof w1, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. Save a plain secret in w1 (optimistic concurrency requires version: 0 on create; wrong version returns 409).
    const itemId = "i_01J00000000000000000000009";
    const nowSec = Math.floor(Date.now() / 1000);
    const conflict = await ask(w1, "PUT", "/vault/plain", {
      id: itemId,
      version: 3,
      at: nowSec,
      kind: "token",
      name: "w1-only-secret",
      notes: "",
      fields: { value: "top-secret-w1" },
    });
    assert.equal(conflict.status, 409, conflict.text);
    assert.equal(conflict.json?.code, "vault_conflict");

    const putW1 = await ask(w1, "PUT", "/vault/plain", {
      id: itemId,
      version: 0,
      at: nowSec,
      kind: "token",
      name: "w1-only-secret",
      notes: "",
      fields: { value: "top-secret-w1" },
    });
    assert.equal(putW1.status, 200, putW1.text);

    // 2. w1 sees w1-only-secret in GET /vault/plain and GET /vault/plain/item; w2 sees neither.
    const listW1 = await ask(w1, "GET", "/vault/plain");
    assert.equal(listW1.status, 200, listW1.text);
    assert.ok(listW1.text.includes(itemId), listW1.text);

    const listW2 = await ask(w2, "GET", "/vault/plain");
    assert.equal(listW2.status, 200, listW2.text);
    assert.ok(!listW2.text.includes(itemId), `w2 /vault/plain leaked w1 secret: ${listW2.text}`);

    const itemW2 = await ask(w2, "GET", `/vault/plain/item?id=${encodeURIComponent(itemId)}`);
    assert.equal(itemW2.status, 404, `w2 must get 404 for w1 plain item: ${itemW2.text}`);

    // 3. w2 attempting to overwrite/delete w1's item id does not affect w1's secret.
    await ask(w2, "PUT", "/vault/plain", { id: itemId, version: 1, at: nowSec, deleted: true });
    const listW1After = await ask(w1, "GET", "/vault/plain");
    assert.equal(listW1After.status, 200, listW1After.text);
    assert.ok(listW1After.text.includes(itemId), `w2 delete must not affect w1: ${listW1After.text}`);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // Part 2: secret_use + secret_run executes locally with secret scrubbing and fails closed when remote station is requested.
  {
    const { grantKeys: gk2, signMemberJwt: sign2 } = makeGrantKeysAndSigner();
    const a2 = stationDir({
      language: "en",
      profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    });
    const peers2 = [{ id: a2.id, name: "alpha", ips: [] as string[] }];
    const membership2 = { workspace: "w1", workspace_name: "Home", name: "alpha", peers: peers2, grant_keys: gk2, joined: [] };
    const p2 = await plane(() => ({ ...membership2, workspaces: [] }));
    mkdirSync(join(a2.data, "mesh"), { recursive: true });
    writeFileSync(join(a2.data, "mesh", "cloud.json"), JSON.stringify({ ...membership2, station: a2.id, origin: p2.origin, revocations: [] }));

    const bin = binOf("vault-elsewhere");
    const stA = await launch(a2.data, a2.app, { PATH: bin, FAKE_OUT: fresh("out-a"), FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    const epA = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    const a = a2;
    const signMemberJwt = sign2;
    try {
    const portA = await given("mesh A listening", () => stA.meshPort(), stA.err);
    await given("A online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, stA.err);
    const mcpA = await given("mcp A", () => readJson(join(a.data, "run", "mcp.json")), stA.err);

    const ownerA = await openAdminConn(epA, a.id, `127.0.0.1:${portA}`, signMemberJwt("w1", epA.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(ownerA.helloReply.ok);

    const askA = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(ownerA.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const sA = await askA("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Vault Run Scrub" });
    assert.equal(sA.status, 200, sA.text);
    const dbA = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let tokenA = "";
    try {
      tokenA = (dbA.prepare("SELECT token FROM sessions WHERE key = ?").get(sA.json.key as string) as { token: string }).token;
    } finally {
      dbA.close();
    }
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${mcpA.port}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokenA}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      const json: any = await res.json();
      return String(json.result?.content?.[0]?.text ?? JSON.stringify(json));
    };

    const saveOut = await callMcp("secret_save", {
      name: "remote-token",
      about: "Token for scrubbed secret_run",
      reason: "Save token for vault run test",
      kind: "token",
      owner: "o@example.com",
      value: "SUPER_SECRET_REMOTE_TOKEN_98765",
    });
    const saveReqId = /\(request (r_[A-Z0-9]+)\)/.exec(saveOut)?.[1];
    assert.ok(saveReqId, `expected save request id: ${saveOut}`);
    assert.equal((await askA("POST", "/vault/plain/saves", { request: saveReqId })).status, 200);
    const plainList = await askA("GET", "/vault/plain");
    const itemId = (plainList.json?.items ?? []).find((x: any) => x.name === "remote-token")?.id as string;
    assert.ok(itemId, `expected saved remote-token: ${plainList.text}`);

    // 1. Requesting remote station fails closed rather than running locally.
    const remoteRefused = await callMcp("secret_use", {
      item: itemId, owner: "o@example.com", mode: "env", env: "REMOTE_TOK",
      station: "beta", reason: "run command on peer beta",
    });
    assert.match(remoteRefused, /another station|station/i, remoteRefused);

    // 2. Local secret_use -> POST /vault/plain/grants -> secret_run injects env var and scrubs secret from stdout.
    const useOut = await callMcp("secret_use", {
      item: itemId, owner: "o@example.com", mode: "env", env: "REMOTE_TOK",
      reason: "run local scrubbed command",
    });
    const reqId = /\(request (r_[A-Z0-9]+)\)/.exec(useOut)?.[1];
    assert.ok(reqId, `expected request id from secret_use: ${useOut}`);

    const grant = await askA("POST", "/vault/plain/grants", { request: reqId, scope: "once" });
    assert.equal(grant.status, 200, grant.text);
    const grantId = (grant.json?.grant?.id ?? grant.json?.id ?? reqId) as string;

    const runOut = await callMcp("secret_run", {
      grant: grantId,
      env: "REMOTE_TOK",
      command: "printf 'ran_len=%d val=%s\\n' \"${#REMOTE_TOK}\" \"$REMOTE_TOK\"",
    });
    assert.ok(runOut.includes("ran_len=31"), runOut);
    assert.ok(!runOut.includes("SUPER_SECRET_REMOTE_TOKEN_98765"), `secret_run must scrub secret value from output: ${runOut}`);
    } finally {
      await epA.close();
      await stA.stop();
    }
  }
});
