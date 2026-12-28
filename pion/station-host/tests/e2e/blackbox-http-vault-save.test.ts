// Black-box HTTP member-door parity tests (Batch 9D): /vault/plain/{saves,grants,denials,described,removed} & locked decision endpoints
// (corresponds to station/test/vault-save.test.ts: POST /vault/plain/{saves,grants,denials,described,removed}
// validate unknown request IDs with 409 vault_refused & bad scope/timeout, POST /vault/{grants,denials,saves,described,removed}
// refuse unsigned decisions in an unlocked workspace, and viewer 403 RBAC) against `stillfail-station-pion`. The rest
// asks as an agent at the agents' door (secret_save, secret_list, secret_describe, secret_delete, secret_cancel) in a
// workspace without security mode, whose vault goes by its members' own locks (vault-personal-lock.test.ts), and decides
// from the members' app devices at the member door: whose a secret is, what waits sealed to whom and what a restart
// forgets, a withdrawal closing its card.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/test/support/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";
import { TAG } from "../../../../station/test/support/vault/crypto.ts";
import { openSaved, person, personalVault, signedBy, writePersonChains } from "./personal-vault-helper.mjs";

setupRetireHarness();

test("blackbox HTTP: /vault/plain/{saves,grants,denials,described,removed} & locked decision routes enforce RBAC, validation & lock gating", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  // The owner's own lock, begun by the app on the device her door comes through.
  const ownerApp = person("u-o", "w1");
  writePersonChains(a.data, [ownerApp]);
  const station = await launch(a.data, a.app, env);
  const eps = [await addon.bind({ secretKey: ownerApp.seed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" }), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(owner.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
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

    // 1. Viewer is refused 403 on all decision POST endpoints.
    for (const ep of ["/vault/plain/saves", "/vault/plain/grants", "/vault/plain/denials", "/vault/grants", "/vault/denials", "/vault/saves"]) {
      assert.equal((await ask(viewer, "POST", ep, { request: "r1" })).status, 403, ep);
    }

    // 2. Plain decision routes reject unknown request IDs and bad scope/timeout with 409 vault_refused.
    for (const ep of ["/vault/plain/saves", "/vault/plain/described", "/vault/plain/removed", "/vault/plain/grants", "/vault/plain/denials"]) {
      const r = await ask(owner, "POST", ep, { request: "no-such-req" });
      assert.equal(r.status, 409, `${ep}: ${r.text}`);
      assert.equal(r.json?.code, "vault_refused");
    }
    const badScope = await ask(owner, "POST", "/vault/plain/grants", { request: "r1", scope: "forever" });
    assert.equal(badScope.status, 409, badScope.text);
    assert.equal(badScope.json?.code, "vault_refused");
    const badTimeout = await ask(owner, "POST", "/vault/plain/grants", { request: "r1", scope: "once", timeout: { kind: "fixed", seconds: 60 } });
    assert.equal(badTimeout.status, 409, badTimeout.text);
    assert.equal(badTimeout.json?.code, "vault_refused");

    // 3. Locked decision routes under personalVaultLock refuse unsigned/unknown decisions with 409 vault_refused.
    for (const ep of ["/vault/grants", "/vault/denials", "/vault/saves", "/vault/described", "/vault/removed"]) {
      const r = await ask(owner, "POST", ep, { request: "r1" });
      assert.equal(r.status, 409, `${ep}: ${r.text}`);
      assert.equal(r.json?.code, "vault_refused");
    }

    // 4. End-to-end without security mode: secret_save -> kept by the owner's app (POST /vault/saves) -> secret_describe ->
    // POST /vault/described -> secret_delete -> POST /vault/removed, each written into her vault by her app first.
    const mcpInfo = await given("mcp.json written", () => readJson(join(a.data, "run", "mcp.json")), station.err);
    const mcpUrl = `http://127.0.0.1:${mcpInfo.port}/mcp`;
    const store = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    const vault = personalVault(store, ownerApp);
    const sess = await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Vault Save Chat" });
    assert.equal(sess.status, 200, sess.text);
    const sKey = sess.json.key as string;
    const token = (store.prepare("SELECT token FROM sessions WHERE key = ?").get(sKey) as { token: string }).token;
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200, `${name} HTTP ${res.status}`);
      const json: any = await res.json();
      assert.ok(!json.error, `${name} JSON-RPC error: ${JSON.stringify(json)}`);
      assert.notEqual(json.result?.isError, true, `${name}: ${JSON.stringify(json.result)}`);
      return String(json.result?.content?.[0]?.text ?? "");
    };
    const waiting = async (id: string) => {
      const r = await ask(owner, "GET", "/vault/requests");
      assert.equal(r.status, 200, r.text);
      const found = (r.json?.requests as any[]).find((x) => x.id === id);
      assert.ok(found, `request ${id} waits for the owner: ${r.text}`);
      return found;
    };
    try {
      const saveOut = await callMcp("secret_save", {
        name: "Staging Token",
        about: "Staging API token for tests",
        reason: "Store staging token for deployment",
        kind: "token",
        value: "tok_fixture_secret_999",
      });
      const saveReqId = /\(request (r_[A-Z0-9]+)\)/.exec(saveOut)?.[1];
      assert.ok(saveReqId, `expected request id in secret_save reply: ${saveOut}`);
      const saveReq = await waiting(saveReqId);
      assert.equal(saveReq.vault, vault.id, "her vault");
      assert.deepEqual(openSaved(ownerApp, saveReq), { value: "tok_fixture_secret_999" });
      const savedItem = vault.put({ id: saveReq.item, name: "Staging Token", about: "Staging API token for tests", fields: openSaved(ownerApp, saveReq) });
      const approveSave = await ask(owner, "POST", "/vault/saves", { request: saveReqId, vault: vault.id });
      assert.equal(approveSave.status, 200, approveSave.text);
      assert.equal((store.prepare("SELECT COUNT(*) AS n FROM vault_plain").get() as { n: number }).n, 0, "nothing in the plain library");

      // secret_describe -> POST /vault/described
      const descOut = await callMcp("secret_describe", { item: savedItem.id, name: "Staging Token v2", about: "Updated token description", reason: "Clarify token scope" });
      const descReqId = /\(request (r_[A-Z0-9]+)\)/.exec(descOut)?.[1];
      assert.ok(descReqId, `expected request id in secret_describe reply: ${descOut}`);
      assert.equal((await waiting(descReqId)).vault, vault.id);
      const early = await ask(owner, "POST", "/vault/described", { request: descReqId });
      assert.equal(early.status, 409, `the item not yet so here: ${early.text}`);
      vault.put({ id: savedItem.id, version: 1, name: "Staging Token v2", about: "Updated token description", fields: savedItem.secret.fields });
      const approveDesc = await ask(owner, "POST", "/vault/described", { request: descReqId });
      assert.equal(approveDesc.status, 200, approveDesc.text);
      const listed = JSON.parse(await callMcp("secret_list", {}));
      assert.deepEqual(listed.secrets.map((x: any) => [x.item, x.name, x.about]), [[savedItem.id, "Staging Token v2", "Updated token description"]]);

      // secret_delete -> POST /vault/removed
      const delOut = await callMcp("secret_delete", { item: savedItem.id, reason: "no longer needed" });
      const delReqId = /\(request (r_[A-Z0-9]+)\)/.exec(delOut)?.[1];
      assert.ok(delReqId, `expected request id in secret_delete reply: ${delOut}`);
      vault.remove(savedItem.id, 2);
      const approveDel = await ask(owner, "POST", "/vault/removed", { request: delReqId });
      assert.equal(approveDel.status, 200, approveDel.text);
      assert.match(await callMcp("secret_list", {}), /^No secrets may be asked for here/);
    } finally {
      store.close();
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

/// A workspace without security mode: its owner (who starts chats) and another member at the member door, each
/// through their app's device, their own locks kept here (their vaults go by them); the agents' door. `apps` given again
/// (a restart) keeps the same people and devices.
async function personalStation(a = stationDir({
  language: "en",
  profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
}), apps = { o: person("u-o", "w1"), b: person("u-b", "w1") }) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  writePersonChains(a.data, [apps.o, apps.b]);
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bind = (seed: Buffer) => addon.bind({ secretKey: seed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bind(apps.o.seed), await bind(apps.b.seed)];
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const at = `127.0.0.1:${port}`;
  const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
  const bob = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-b", email: "bob@example.com" }));
  assert.ok(owner.helloReply.ok && bob.helloReply.ok);
  const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  const store = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  const mcp = await given("mcp.json written", () => readJson(join(a.data, "run", "mcp.json")), station.err);
  /// A chat the owner starts, and its agent's tools (`tool` answers the text or throws with the tool's words).
  const chat = async (title: string) => {
    const made = await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title });
    assert.equal(made.status, 200, made.text);
    const token = (store.prepare("SELECT token FROM sessions WHERE key = ?").get(made.json.key) as { token: string }).token;
    const tool = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${mcp.port}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      const json: any = await res.json();
      if (json.error) throw new Error(String(json.error.message));
      const text = String(json.result?.content?.[0]?.text ?? "");
      if (json.result?.isError) throw new Error(text);
      return text;
    };
    return { key: made.json.key as string, tid: Number(made.json.thread?.id ?? made.json.threadId), tool };
  };
  const pending = async (c: typeof owner) => {
    const r = await ask(c, "GET", "/vault/requests");
    assert.equal(r.status, 200, r.text);
    return (r.json?.requests ?? r.json) as any[];
  };
  const stop = async () => {
    store.close();
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  };
  return { a, apps, station, owner, bob, ask, store, chat, pending, stop };
}

const requestOf = (said: string) => /\b(r_[A-Za-z0-9]+)\b/.exec(said)?.[1];

test("blackbox HTTP: a secret is kept for the person the agent names who wrote in the chat, else its starter; decided by them alone, in their vault alone", { skip, timeout: 60000 }, async () => {
  const s = await personalStation();
  try {
    const ownerVault = personalVault(s.store, s.apps.o);
    const bobVault = personalVault(s.store, s.apps.b);
    const c = await s.chat("Keys chat");
    await assert.rejects(c.tool("secret_save", { name: "x", about: "x", kind: "token", reason: "keep it", value: "v", person: "bob@example.com" }),
      /^Error: bob@example\.com has not written in this chat: name one of no one has written in it from still\.fail yet: ask them to write in this chat in the still\.fail app, then name them; or leave person out for whoever started it\.$/);
    const said = await s.ask(s.bob, "POST", `/threads/${c.tid}/messages`, { text: "here is where we keep it" });
    assert.ok(said.status < 300, said.text);
    await assert.rejects(c.tool("secret_save", { name: "Kimi key", about: "Kimi API key", kind: "token", reason: "keep it", value: "test-key", person: "carol@example.com" }),
      /^Error: carol@example\.com has not written in this chat: name one of the people who wrote in it from still\.fail: bob@example\.com; or leave person out for whoever started it\.$/);
    await assert.rejects(c.tool("secret_save", { name: "x", kind: "token", reason: "r", value: "v" }), /about is required/);
    assert.deepEqual(await s.pending(s.owner), []);
    assert.deepEqual(await s.pending(s.bob), []);

    // Named: bob's to decide, nobody else's, sealed to his device alone.
    const forBob = await c.tool("secret_save", { name: "Kimi key", about: "Kimi API key", kind: "token", reason: "keep it", value: "test-key", person: "Bob@example.com" });
    const r = requestOf(forBob)!;
    assert.match(forBob, /bob@example\.com/);
    const bobs = await s.pending(s.bob);
    assert.deepEqual(bobs.map((x) => [x.id, x.owner, x.vault, x.status]), [[r, "bob@example.com", bobVault.id, "pending"]]);
    assert.ok(!JSON.stringify(bobs).includes("test-key"), "the secret is never shown waiting");
    assert.deepEqual(openSaved(s.apps.b, bobs[0]), { value: "test-key" });
    assert.equal(openSaved(s.apps.o, bobs[0]), null, "not sealed to the starter");
    assert.deepEqual(await s.pending(s.owner), [], "not the starter's");
    const item = bobVault.put({ id: bobs[0].item, name: "Kimi key", about: "Kimi API key", fields: { value: "test-key" } });
    const notYours = await s.ask(s.owner, "POST", "/vault/saves", { request: r, vault: bobVault.id });
    assert.deepEqual([notYours.status, notYours.json?.code, notYours.json?.error], [409, "vault_refused", "only the person it is kept for decides it"], notYours.text);
    const kept = await s.ask(s.bob, "POST", "/vault/saves", { request: r, vault: bobVault.id });
    assert.equal(kept.status, 200, kept.text);
    // His, listed in the chat only by naming him.
    const listed = async (args: Record<string, unknown>) => JSON.parse(await c.tool("secret_list", args)).secrets.map((x: { name: string }) => x.name);
    assert.match(await c.tool("secret_list", {}), /^No secrets may be asked for here/);
    assert.deepEqual(await listed({ person: "bob@example.com" }), ["Kimi key"]);
    assert.equal(item.id, bobs[0].item);

    // Left out: the chat's starter's, for her vault.
    const out = await c.tool("secret_save", { name: "Other", about: "another", kind: "token", reason: "keep it", value: "other" });
    assert.match(out, /o@example\.com/);
    assert.deepEqual((await s.pending(s.owner)).map((x) => [x.id, x.owner, x.vault]), [[requestOf(out)!, "o@example.com", ownerVault.id]]);
  } finally {
    await s.stop();
  }
});

test("blackbox HTTP: a secret to keep without security mode before the vault is on: waits sealed to nothing, sealed to the device as its certificate comes, kept by its app (its about too); one sealed waits through a restart", { skip, timeout: 90000 }, async () => {
  const s = await personalStation();
  let second: Awaited<ReturnType<typeof personalStation>> | null = null;
  try {
    const c = await s.chat("Slack chat");
    // Her vault not on yet: said so, never the plain library.
    assert.match(await c.tool("secret_list", {}), /Their vault is not turned on: secret_save's card offers them to turn it on in the still\.fail app, then keeps the credential\.$/);
    const about = "家里 UniFi 后台：先在 Studio 上开 8443 转发，再打开 https://127.0.0.1:8443/";
    const r = requestOf(await c.tool("secret_save", { name: "Slack", about, kind: "token", reason: "post", value: "xoxb-1", hosts: ["slack.com"] }))!;
    const [waiting] = await s.pending(s.owner);
    assert.equal(waiting.id, r);
    assert.equal(waiting.vault, "", "no vault of hers yet");
    assert.deepEqual(waiting.sealed, [], "sealed to nothing yet");
    assert.ok(!JSON.stringify(waiting).includes("xoxb-1"));
    assert.equal((s.store.prepare("SELECT COUNT(*) AS n FROM vault_plain").get() as { n: number }).n, 0, "nothing in the plain library");
    // Her app turns her vault on: its box certificate comes, the request is sealed to it.
    const now = Math.floor(Date.now() / 1000);
    const boxed = await s.ask(s.owner, "PUT", "/vault/boxes", s.apps.o.cert(now));
    assert.equal(boxed.status, 200, boxed.text);
    const sealed = await given("sealed to her device", async () => { const [w] = await s.pending(s.owner); return openSaved(s.apps.o, w); }, s.station.err);
    assert.deepEqual(sealed, { value: "xoxb-1" });
    const vault = personalVault(s.store, s.apps.o, { at: now });
    vault.put({ id: waiting.item, name: "Slack", modes: ["proxy"], hosts: ["slack.com"], about, fields: sealed });
    const bobsTry = await s.ask(s.bob, "POST", "/vault/saves", { request: r, vault: vault.id });
    assert.deepEqual([bobsTry.status, bobsTry.json?.code, bobsTry.json?.error], [409, "vault_refused", "only the person it is kept for decides it"], bobsTry.text);
    const ok = await s.ask(s.owner, "POST", "/vault/saves", { request: r, vault: vault.id });
    assert.equal(ok.status, 200, ok.text);
    const list = JSON.parse(await c.tool("secret_list", {})).secrets;
    assert.equal(list.find((x: any) => x.name === "Slack")?.about, about);

    // One waiting through a restart: sealed to her device, it still waits for her app (the plain library's, its value
    // in memory alone, did not).
    const other = requestOf(await c.tool("secret_save", { name: "Other", about: "x", kind: "token", reason: "x", value: "v" }))!;
    assert.deepEqual((await s.pending(s.owner)).map((x) => x.id), [other]);
    await s.stop();
    second = await personalStation(s.a, s.apps);
    const after = await second.pending(second.owner);
    assert.deepEqual(after.map((x) => x.id), [other]);
    assert.deepEqual(openSaved(s.apps.o, after[0]), { value: "v" }, "still hers to keep");
    assert.ok(JSON.parse(await (await second.chat("After")).tool("secret_list", {})).secrets.some((x: any) => x.name === "Slack"), "what was kept stays");
  } finally {
    if (second) await second.stop();
    else await s.stop();
  }
});

test("blackbox HTTP: a request withdrawn by the agent that asked: gone from its owner's waiting requests, its card closed, refused again, nothing left to approve", { skip, timeout: 60000 }, async () => {
  const s = await personalStation();
  try {
    const vault = personalVault(s.store, s.apps.o);
    const c = await s.chat("Login chat");
    const elsewhere = await s.chat("Another chat");
    const r = requestOf(await c.tool("secret_save", { name: "Office-Host-2 admin login", about: "admin login", kind: "login", reason: "install git", hosts: [] }))!;
    assert.deepEqual((await s.pending(s.owner)).map((x) => x.id), [r]);
    const card = () => s.store.prepare("SELECT thread, n FROM entries WHERE card LIKE ? ORDER BY n DESC LIMIT 1").get(`%${r}%`) as { thread: number; n: number } | undefined;
    const closed = (at: { thread: number; n: number }) => s.store.prepare("SELECT 1 AS x FROM closed_cards WHERE thread = ? AND n = ?").get(at.thread, at.n) !== undefined;
    const posted = card()!;
    assert.ok(posted && !closed(posted), "its card waits");
    const noSuch = /^Error: No such request in this chat: give the id \(r_…\) secret_list, secret_use, secret_save, secret_describe or secret_delete answered\.$/;
    await assert.rejects(elsewhere.tool("secret_cancel", { request: r }), noSuch);
    await assert.rejects(c.tool("secret_cancel", { request: "r_none" }), noSuch);
    assert.deepEqual((await s.pending(s.owner)).map((x) => x.id), [r], "another chat withdraws nothing");
    assert.equal(await c.tool("secret_cancel", { request: r }), `Withdrew request ${r}: its card is closed and its owner no longer sees it waiting.`);
    assert.deepEqual(await s.pending(s.owner), []);
    // Withdrawn in the store and in what its card reads, its card closed at once.
    const row = s.store.prepare("SELECT status, json_extract(body, '$.status') AS said FROM vault_requests WHERE id = ?").get(r) as { status: string; said: string };
    assert.deepEqual([row.status, row.said], ["withdrawn", "withdrawn"]);
    assert.ok(closed(posted), "its card closed");
    await assert.rejects(c.tool("secret_cancel", { request: r }), new RegExp(`^Error: Request ${r} is no longer pending \\(withdrawn\\): nothing to withdraw\\.$`));
    const late = await s.ask(s.owner, "POST", "/vault/saves", { request: r, vault: vault.id });
    assert.equal(late.status, 409, late.text);
    assert.equal(late.json?.code, "vault_refused");
    const lateDeny = await s.ask(s.owner, "POST", "/vault/denials", signedBy({ v: 1, ws: "w1", request: r, at: Math.floor(Date.now() / 1000) }, TAG.deny, s.apps.o.signer));
    assert.deepEqual([lateDeny.status, lateDeny.json?.code, lateDeny.json?.error], [409, "vault_refused", "request ended"], "nothing left to refuse");
  } finally {
    await s.stop();
  }
});

test("blackbox HTTP: a secret a command here prints and a file here holds: sealed to their person unseen, the command on the request; a command that fails keeps nothing", { skip, timeout: 60000 }, async () => {
  const s = await personalStation();
  const dir = mkdtempSync(join(tmpdir(), "vault-save-here-"));
  try {
    personalVault(s.store, s.apps.o);
    const c = await s.chat("Command chat");
    const command = "printf 'sk-%s\\n' printed";
    const said = await c.tool("secret_save", { name: "Printed", about: "a token", kind: "token", reason: "keep it", command });
    assert.doesNotMatch(said, /sk-printed/);
    const [printed] = await s.pending(s.owner);
    assert.equal(printed.id, requestOf(said));
    assert.equal(printed.command, command);
    assert.deepEqual(openSaved(s.apps.o, printed), { value: "sk-printed" });

    writeFileSync(join(dir, "account.json"), "{}\n");
    const file = requestOf(await c.tool("secret_save", { name: "Account", about: "a key", kind: "file", reason: "keep it", path: join(dir, "account.json") }))!;
    const kept = (await s.pending(s.owner)).find((x) => x.id === file)!;
    assert.deepEqual(openSaved(s.apps.o, kept), { filename: "account.json", content: "e30K" });

    await assert.rejects(c.tool("secret_save", { name: "Bad", about: "a token", kind: "token", reason: "keep it", command: "printf sk-failed; exit 3" }), (e: Error) => /exit code 3/.test(e.message) && !e.message.includes("sk-failed"));
    assert.equal((await s.pending(s.owner)).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await s.stop();
  }
});
