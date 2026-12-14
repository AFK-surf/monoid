// Black-box HTTP member-door parity tests (Batch 9D): /vault/plain/{saves,grants,denials,described,removed} & locked decision endpoints
// (corresponds to station/test/vault-save.test.ts: POST /vault/plain/{saves,grants,denials,described,removed}
// validate unknown request IDs with 409 vault_refused & bad scope/timeout, POST /vault/{grants,denials,saves,described,removed}
// enforce 409 vault_needs_lock in unlocked workspace, and viewer 403 RBAC) against `stillfail-station-pion`. The rest
// asks as an agent at the agents' door (secret_save, secret_list, secret_cancel) in a workspace without security mode
// and decides as members' apps at the member door: whose a secret is, what waits and what a restart forgets, a
// withdrawal. Without security mode an enrolled station keeps what agents ask in each member's own vault, encrypted for
// their devices (`vaultLock`'s members' own locks), never in the plain library.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";
import { personalApp } from "./vault-personal-app.ts";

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

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound()];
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

    // 4. End-to-end without security mode: MCP secret_save -> the owner's app keeps it in their vault (POST /vault/saves)
    //    -> secret_describe -> POST /vault/described -> secret_delete -> POST /vault/removed.
    const app = personalApp("w1", "u-o", eps[0]!.id(), (method, path, body) => ask(owner, method, path, body));
    await app.setUp();
    const mcpInfo = await given("mcp.json written", () => readJson(join(a.data, "run", "mcp.json")), station.err);
    const mcpUrl = `http://127.0.0.1:${mcpInfo.port}/mcp`;
    const sess = await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Vault Save Chat" });
    assert.equal(sess.status, 200, sess.text);
    const sKey = sess.json.key as string;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let token = "";
    try {
      token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(sKey) as { token: string }).token;
    } finally {
      db.close();
    }
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200, `${name} HTTP ${res.status}`);
      const json: any = await res.json();
      assert.ok(!json.error, `${name} JSON-RPC error: ${JSON.stringify(json)}`);
      const text = String(json.result?.content?.[0]?.text ?? "");
      assert.notEqual(json.result?.isError, true, `${name} refused: ${text}`);
      assert.ok(text.length > 0, `${name} said nothing`);
      return text;
    };
    // (none: said in words, secret_list's "No secrets may be asked for here")
    const listed = async () => {
      const said = await callMcp("secret_list", {});
      return said.startsWith("No secrets may be asked for here") ? [] : (JSON.parse(said).secrets as any[]);
    };

    const saveOut = await callMcp("secret_save", {
      name: "Staging Token",
      about: "Staging API token for tests",
      reason: "Store staging token for deployment",
      kind: "token",
      owner: "o@example.com",
      value: "tok_fixture_secret_999",
      notes: "initial note",
    });
    assert.ok(saveOut.length > 0 && !saveOut.toLowerCase().includes("error"), `secret_save failed: ${saveOut}`);

    const saveReqId = /\(request (r_[A-Z0-9]+)\)/.exec(saveOut)?.[1];
    assert.ok(saveReqId, `expected request id in secret_save reply: ${saveOut}`);

    const approveSave = await app.keep(saveReqId);
    assert.equal(approveSave.status, 200, approveSave.text);
    assert.deepEqual(approveSave.fields, { value: "tok_fixture_secret_999" }, "sealed to the owner's device");
    const savedItem = (await listed()).find((x) => x.name === "Staging Token");
    assert.equal(savedItem?.item, approveSave.item, "kept in the owner's vault");
    assert.equal(savedItem?.vault, app.vault);
    assert.equal(((await ask(owner, "GET", "/vault/plain")).json?.items ?? []).length, 0, "nothing in the plain library");

    // secret_describe -> POST /vault/described
    const descOut = await callMcp("secret_describe", { item: savedItem.item, owner: "o@example.com", name: "Staging Token v2", about: "Updated token description", reason: "Clarify token scope", notes: "updated note" });
    const descReqId = /\(request (r_[A-Z0-9]+)\)/.exec(descOut)?.[1];
    assert.ok(descReqId, `expected request id in secret_describe reply: ${descOut}`);
    const approveDesc = await app.describe(descReqId);
    assert.equal(approveDesc.status, 200, approveDesc.text);
    const updatedItem = (await listed()).find((x) => x.item === savedItem.item);
    assert.equal(updatedItem?.name, "Staging Token v2");

    // secret_delete -> POST /vault/removed
    const delOut = await callMcp("secret_delete", { item: savedItem.item, owner: "o@example.com", reason: "no longer needed" });
    const delReqId = /\(request (r_[A-Z0-9]+)\)/.exec(delOut)?.[1];
    assert.ok(delReqId, `expected request id in secret_delete reply: ${delOut}`);
    const approveDel = await app.remove(delReqId);
    assert.equal(approveDel.status, 200, approveDel.text);
    assert.equal((await listed()).some((x) => x.item === savedItem.item), false, "no longer listed");
    const vdb = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const row = vdb.prepare("SELECT json_extract(body,'$.deleted') AS deleted FROM vault_items WHERE vault = ? AND id = ?").get(app.vault, savedItem.item) as { deleted: number } | undefined;
      assert.equal(row?.deleted, 1, "its deleted version kept in the vault");
    } finally {
      vdb.close();
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

/// A workspace without security mode: its owner (who starts chats) and another member at the member door, each with
/// their app's own lock and vault, the agents' door.
async function plainStation(apps = true, a = stationDir({
  language: "en",
  profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
})) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bind = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bind(), await bind()];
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
  const ownerApp = personalApp("w1", "u-o", eps[0]!.id(), (method, path, body) => ask(owner, method, path, body));
  const bobApp = personalApp("w1", "u-b", eps[1]!.id(), (method, path, body) => ask(bob, method, path, body));
  if (apps) {
    await ownerApp.setUp();
    await bobApp.setUp();
  }
  const mcp = await given("mcp.json written", () => readJson(join(a.data, "run", "mcp.json")), station.err);
  /// A chat the owner starts, and its agent's tools (`tool` answers the text or throws with the tool's words).
  const chat = async (title: string) => {
    const made = await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title });
    assert.equal(made.status, 200, made.text);
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(made.json.key) as { token: string }).token;
    db.close();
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
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  };
  return { a, station, owner, bob, ownerApp, bobApp, ask, chat, pending, stop };
}

const requestOf = (said: string) => /\b(r_[A-Za-z0-9]+)\b/.exec(said)?.[1];

test("blackbox HTTP: a secret is kept for the person the agent names who wrote in the chat, else its starter; decided by them alone, in their vault alone", { skip, timeout: 60000 }, async () => {
  const s = await plainStation();
  try {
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

    // Named: bob's to decide, nobody else's.
    const forBob = await c.tool("secret_save", { name: "Kimi key", about: "Kimi API key", kind: "token", reason: "keep it", value: "test-key", person: "Bob@example.com" });
    const r = requestOf(forBob)!;
    assert.match(forBob, /bob@example\.com/);
    const bobs = await s.pending(s.bob);
    assert.deepEqual(bobs.map((x) => [x.id, x.owner, x.vault, x.status]), [[r, "bob@example.com", s.bobApp.vault, "pending"]]);
    assert.ok(!JSON.stringify(bobs).includes("test-key"), "the secret is never shown waiting");
    assert.deepEqual(await s.pending(s.owner), [], "not the starter's");
    const notYours = await s.ask(s.owner, "POST", "/vault/saves", { request: r, vault: s.ownerApp.vault });
    assert.equal(notYours.status, 409, notYours.text);
    assert.equal(notYours.json?.code, "vault_refused");
    assert.match(notYours.text, /only the person it is kept for decides it/);
    const kept = await s.bobApp.keep(r);
    assert.equal(kept.status, 200, kept.text);
    assert.deepEqual(kept.fields, { value: "test-key" }, "sealed to bob's device");
    // His, listed in the chat only by naming him.
    // (none: said in words, secret_list's "No secrets may be asked for here")
    const listed = async (args: Record<string, unknown>) => {
      const said = await c.tool("secret_list", args);
      return said.startsWith("No secrets may be asked for here") ? [] : JSON.parse(said).secrets.map((x: { name: string }) => x.name);
    };
    assert.deepEqual(await listed({}), []);
    assert.deepEqual(await listed({ person: "bob@example.com" }), ["Kimi key"]);

    // Left out: the chat's starter's.
    const out = await c.tool("secret_save", { name: "Other", about: "another", kind: "token", reason: "keep it", value: "other" });
    assert.match(out, /o@example\.com/);
    assert.deepEqual((await s.pending(s.owner)).map((x) => [x.id, x.owner]), [[requestOf(out)!, "o@example.com"]]);
  } finally {
    await s.stop();
  }
});

test("blackbox HTTP: a secret to keep without security mode: waits sealed to its owner's device, kept in their vault once approved (its about too), the chat holding its grant; one sealed to their device waits through a restart", { skip, timeout: 90000 }, async () => {
  const s = await plainStation();
  let second: Awaited<ReturnType<typeof plainStation>> | null = null;
  try {
    const c = await s.chat("Slack chat");
    const about = "家里 UniFi 后台：先在 Studio 上开 8443 转发，再打开 https://127.0.0.1:8443/";
    const r = requestOf(await c.tool("secret_save", { name: "Slack", about, kind: "token", reason: "post", value: "xoxb-1", hosts: ["slack.com"] }))!;
    const [waiting] = await s.pending(s.owner);
    assert.equal(waiting.id, r);
    assert.ok(!JSON.stringify(waiting).includes("xoxb-1"));
    const bobsTry = await s.ask(s.bob, "POST", "/vault/saves", { request: r, vault: s.bobApp.vault });
    assert.equal(bobsTry.status, 409, bobsTry.text);
    const ok = await s.ownerApp.keep(r, { grant: true });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(ok.fields, { value: "xoxb-1" });
    const page = JSON.parse(await c.tool("secret_list", {}));
    const item = (page.secrets as any[]).find((x) => x.name === "Slack");
    assert.equal(item?.item, ok.item, "kept");
    assert.equal(item.vault, s.ownerApp.vault, "in its owner's vault");
    assert.equal(item.about, about);
    assert.deepEqual(item.hosts, ["slack.com"]);
    assert.ok((page.grants as any[]).some((g) => g.grant === r), `the chat holds its grant: ${JSON.stringify(page.grants)}`);
    assert.equal(((await s.ask(s.owner, "GET", "/vault/plain")).json.items as any[]).length, 0, "nothing in the plain library");

    // One waiting through a restart: sealed to their device, it waits on (vault-save.test.ts "a restart forgets one sealed
    // to none; one sealed to a device stays").
    const other = requestOf(await c.tool("secret_save", { name: "Other", about: "x", kind: "token", reason: "x", value: "v" }))!;
    assert.deepEqual((await s.pending(s.owner)).map((x) => x.id), [other]);
    await s.stop();
    // (the same station started again, its members' devices new: their own locks and vaults as kept)
    second = await plainStation(false, s.a);
    assert.deepEqual((await second.pending(second.owner)).map((x) => x.id), [other]);
    const again = await second.chat("After restart");
    assert.ok((JSON.parse(await again.tool("secret_list", {})).secrets as any[]).some((x) => x.name === "Slack"), "what was kept stays");
  } finally {
    if (second) await second.stop();
    else await s.stop();
  }
});

test("blackbox HTTP: a request withdrawn by the agent that asked: gone from its owner's waiting requests, refused again, nothing left to approve", { skip, timeout: 60000 }, async () => {
  const s = await plainStation();
  try {
    const c = await s.chat("Login chat");
    const elsewhere = await s.chat("Another chat");
    const r = requestOf(await c.tool("secret_save", { name: "Office-Host-2 admin login", about: "admin login", kind: "login", reason: "install git", hosts: [] }))!;
    assert.deepEqual((await s.pending(s.owner)).map((x) => x.id), [r]);
    const noSuch = /^Error: No such request in this chat: give the id \(r_…\) secret_list, secret_use, secret_save, secret_describe or secret_delete answered\.$/;
    await assert.rejects(elsewhere.tool("secret_cancel", { request: r }), noSuch);
    await assert.rejects(c.tool("secret_cancel", { request: "r_none" }), noSuch);
    assert.deepEqual((await s.pending(s.owner)).map((x) => x.id), [r], "another chat withdraws nothing");
    assert.equal(await c.tool("secret_cancel", { request: r }), `Withdrew request ${r}: its card is closed and its owner no longer sees it waiting.`);
    assert.deepEqual(await s.pending(s.owner), []);
    await assert.rejects(c.tool("secret_cancel", { request: r }), new RegExp(`^Error: Request ${r} is no longer pending \\(withdrawn\\): nothing to withdraw\\.$`));
    const late = await s.ask(s.owner, "POST", "/vault/saves", { request: r, vault: s.ownerApp.vault });
    assert.equal(late.status, 409, late.text);
    assert.equal(late.json?.code, "vault_refused");
    assert.equal(late.json?.error, "the request is withdrawn");
    assert.ok(!(await c.tool("secret_list", {})).includes("Office-Host-2 admin login"), "nothing kept");
  } finally {
    await s.stop();
  }
});
