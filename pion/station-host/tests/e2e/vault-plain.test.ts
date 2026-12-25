// The vault on a host of a workspace without security mode (vault/plain.ts, api/routes/vault-requests.ts,
// vault/tool.ts; station/test/vault.test.ts's, vault-plain-read.test.ts's and vault-personal-lock.test.ts's cases over
// the member door): its vault goes by its members' own locks (Cloud `vaultLock`), never the plain library. An agent
// asks to keep a token and to use it, each asked on a card in its chat, decided from the owner's app device (sealed to
// it, signed by it); the decision closes the card and tells the agent in its session; a card that stopped waiting is
// asked again by `secret_reask`; the owner's uses are theirs (`GET /vault/uses`); `secret_list` with
// `other_workspaces` asks the person on a card. The plain library its owner still reads and edits there (`GET`/`PUT
// /vault/plain`, `/vault/plain/item`, `/vault/plain/lasts`) is not one agents are given. Under scripts/native.ts run
// (mesh runner), as ways-told.test.ts.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon, type Connection } from "../../../../station/test/support/mesh/endpoint.ts";
import { adminCall, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { binOf, fresh, given, launch, plane, readJson, setupRetireHarness, skip, stationDir, toldAgent } from "./fault-replica-retire-harness.ts";
import { denialFor, grantFor, openSaved, person, personalVault, writePersonChains } from "./personal-vault-helper.mjs";

setupRetireHarness();

function mcpCall(port: number, token: string, id: number, name: string, args: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const req = httpRequest({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(payload) } }, (res) => {
      let out = "";
      res.on("data", (d) => (out += d));
      res.on("end", () => { try { resolve(JSON.parse(out).result); } catch { reject(new Error(out)); } });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

const json = (o: unknown) => Buffer.from(JSON.stringify(o));
const profile = { id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] };

test("a workspace without security mode: an agent's asks decided from its owner's app, her vault's items, never the plain library; the plain library hers to edit", { skip, timeout: 90_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [profile], connects: [] });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const p = await plane(() => ({ workspace: "w1", workspace_name: "Team", name: "a", peers, grant_keys: grantKeys }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: a.id, relay_url: "", relay_urls: [], revocations: [], workspace: "w1", workspace_name: "Team", name: "a", peers, grant_keys: grantKeys }));
  // Lin's own lock, begun by her app (no security mode: her vault goes by it).
  const linApp = person("user-lin", "w1");
  writePersonChains(a.data, [linApp]);
  const out = fresh("out");
  const sa = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  // (her app is this device: the door it comes through is bound with her device's key)
  const device = await addon.bind({ secretKey: linApp.seed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const other = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const detail = () => sa.err();
  const store = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  try {
    const pa = await given("A's mesh", () => sa.meshPort(), detail);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, detail);
    const lin = (await openAdminConn(device, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", device.id()))).conn;
    const bob = (await openAdminConn(other, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", other.id(), "member", { sub: "u_bob", email: "bob@example.com" }))).conn;
    const call = async (conn: Connection, method: string, path: string, body?: unknown) => {
      const r = await adminCall(conn, method, path, body === undefined ? {} : { "content-type": "application/json" }, body === undefined ? undefined : json(body));
      return { status: r.status, body: r.body, json: (() => { try { return JSON.parse(r.body); } catch { return null; } })() };
    };
    // Her vault on, its box certificate kept, as her app writes them.
    const vault = personalVault(store, linApp, { name: "Lin's vault" });
    const made = await call(lin, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Vault" });
    assert.equal(made.status, 200, made.body);
    const key = made.json.key as string;
    const db = () => new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const token = (() => { const d = db(); const t = (d.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string }).token; d.close(); return t; })();
    const port = await given("mcp port", () => readJson(join(a.data, "run", "mcp.json"))?.port ?? readJson(join(a.data, "run", "ports.json"))?.mcp ?? null, detail) as number;
    const cardOf = (request: string) => {
      const d = db();
      const row = d.prepare("SELECT thread, n, ts, card FROM entries WHERE card LIKE ? ORDER BY n DESC LIMIT 1").get(`%${request}%`) as { thread: number; n: number; ts: string; card: string } | undefined;
      d.close();
      return row;
    };
    const closed = (thread: number, n: number) => { const d = db(); const r = d.prepare("SELECT 1 AS x FROM closed_cards WHERE thread = ? AND n = ?").get(thread, n); d.close(); return r !== undefined; };
    // (the agent told as a station notice, secrets.ts `#settle`: hub.notify; never an entry of its chat)
    const told = (starts: string) => toldAgent(out, new RegExp(`^${starts}`));
    const inChat = (starts: string) => { const d = db(); const r = d.prepare("SELECT COUNT(*) AS n FROM entries WHERE author_kind = 'station' AND text LIKE ?").get(`${starts}%`) as { n: number }; d.close(); return r.n; };
    const requestOf = (text: string) => /request (r_[0-9A-Z]+)/.exec(text)![1]!;
    const waiting = async (id: string) => {
      const r = await call(lin, "GET", "/vault/requests");
      assert.equal(r.status, 200, r.body);
      const found = (r.json.requests as any[]).find((x) => x.id === id);
      assert.ok(found, `request ${id} waits for lin: ${r.body}`);
      return found;
    };

    // (the owner's device follows the station: each card shown as it is posted and as it stops waiting)
    const stream = await lin.openBi();
    await writeLine(stream, { method: "GET", path: "/admin/api/events", headers: {} });
    await stream.finish();
    const reader = new LineReader(stream);
    assert.equal((await reader.line()).status, 200);
    const events = { text: "" };
    void (async () => { for (;;) { const c = await reader.chunk().catch(() => null); if (c === null) return; events.text += c.toString("utf8"); } })();
    const threadEvents = () => [...events.text.matchAll(/event: thread\ndata: ([^\n]*)\n/g)].map((m) => JSON.parse(m[1]!));
    const chatChangedEvents = () => [...events.text.matchAll(/event: chat-changed\ndata: ([^\n]*)\n/g)].map((m) => JSON.parse(m[1]!));
    const chatSharedEvents = () => [...events.text.matchAll(/event: chat-shared\ndata: ([^\n]*)\n/g)].map((m) => JSON.parse(m[1]!));

    // 0. Nothing yet: her vault is on, never the plain library's words.
    const empty = await mcpCall(port, token, 1, "secret_list", {});
    assert.match(empty.content[0].text, /^No secrets may be asked for here: .* Their vault is on: secret_save keeps a credential in it once they approve\.$/);
    assert.doesNotMatch(empty.content[0].text, /no security mode/);

    // 1. A token to keep: its card, sealed to her device, kept by her app into her vault, the agent told.
    const saved = await mcpCall(port, token, 2, "secret_save", { name: "GitHub", about: "API calls", kind: "token", reason: "deploys", value: "ghp_secret_1", hosts: ["api.github.com"] });
    assert.equal(saved.isError, undefined, JSON.stringify(saved));
    const saveId = requestOf(saved.content[0].text);
    const saveCard = cardOf(saveId)!;
    assert.ok(saveCard, "a card in the chat");
    const saveReq = await waiting(saveId);
    assert.equal(saveReq.vault, vault.id, "for her vault");
    assert.deepEqual(openSaved(linApp, saveReq), { value: "ghp_secret_1" }, "sealed to her device alone");
    assert.equal((store.prepare("SELECT COUNT(*) AS n FROM vault_plain").get() as { n: number }).n, 0, "nothing in the plain library");
    const item = vault.put({ id: saveReq.item, name: "GitHub", modes: ["proxy"], hosts: ["api.github.com"], about: "API calls", fields: openSaved(linApp, saveReq) });
    await given("its card told to the device as it was posted", () => threadEvents().some((e) => e.id === saveCard.thread && e.entries.some((x: any) => x.n === saveCard.n && x.card?.vault !== undefined)), () => events.text.slice(-800));
    await given("the shared chat waits on the posted card", () => chatSharedEvents().some((e) => e.thread === saveCard.thread && e.card?.seq === saveCard.n), () => events.text.slice(-800));
    const changedBeforeSave = chatChangedEvents().length;
    const sharedBeforeSave = chatSharedEvents().length;
    const keep = await call(lin, "POST", "/vault/saves", { request: saveId, vault: vault.id });
    assert.equal(keep.status, 200, keep.body);
    assert.ok(closed(saveCard.thread, saveCard.n), "its card no longer waits");
    await given("closing the card tells the device its chat changed", () => chatChangedEvents().slice(changedBeforeSave).some((e) => e.thread === saveCard.thread), () => events.text.slice(-800));
    await given("the shared chat no longer waits on the card", () => chatSharedEvents().slice(sharedBeforeSave).some((e) => e.thread === saveCard.thread && e.card == null), () => events.text.slice(-800));
    assert.ok(threadEvents().every((e) => e.entries.length > 0), "thread events carry entries");
    assert.match(await given("the agent told it is kept", () => told("Kept: "), detail), /Kept: 「GitHub」 is in lin@example\.com's vault now/);
    assert.equal(inChat("Kept: "), 0, "nothing in its chat");

    // 2. Listed for the agent from her vault.
    const listed = JSON.parse((await mcpCall(port, token, 3, "secret_list", {})).content[0].text);
    assert.deepEqual(listed.secrets.map((x: any) => [x.item, x.name, x.vaultName, x.scope]), [[item.id, "GitHub", "Lin's vault", "personal"]]);
    assert.equal(listed.vault, "Their vault is on: secret_save keeps a credential in it once they approve.");

    // 3. The agent asks to use it: a card with how long it may last, granted by her device for an hour, the agent told how to run it.
    const asked = await mcpCall(port, token, 4, "secret_use", { item: "GitHub", reason: "list PRs", command: "gh pr list" });
    assert.equal(asked.isError, undefined, JSON.stringify(asked));
    const useId = requestOf(asked.content[0].text);
    const useCard = cardOf(useId)!;
    assert.ok(useCard, "secret_use posts its card");
    const card = JSON.parse(useCard.card);
    assert.deepEqual(card.options.map((o: any) => o.label), ["This time only", "This chat, for 1 hour", "This chat, until archived", "Refuse"]);
    assert.deepEqual(card.options.map((o: any) => o.recommended === true), [false, false, true, false], "the longest the item allows recommended");
    assert.equal(card.assignee, "lin@example.com");
    assert.deepEqual(card.vault.hosts, ["api.github.com"]);

    // A card a message stopped: asked again by secret_reask, the very same request.
    const already = await mcpCall(port, token, 5, "secret_reask", { request: useId });
    assert.match(already.content[0].text, /is already pending in the chat/);
    const useReq = await waiting(useId);
    assert.equal(useReq.vault, vault.id);
    const byBob = await call(bob, "POST", "/vault/grants", grantFor(linApp, useReq, item, { scope: "hour" }));
    assert.deepEqual([byBob.status, byBob.json?.code, byBob.json?.error], [409, "vault_refused", "only the vault's members decide its requests"], "not bob's to decide");
    const grant = await call(lin, "POST", "/vault/grants", grantFor(linApp, useReq, item, { scope: "hour" }));
    assert.equal(grant.status, 200, grant.body);
    assert.ok(closed(useCard.thread, useCard.n), "the use's card no longer waits");
    assert.match(await given("the agent told it is granted", () => told("Granted: "), detail), new RegExp(`Granted: 「GitHub」, grant ${useId}, until idle for 3600 seconds \\(currently until \\S+\\)\\. Run with secret_run \\{grant: "${useId}"`));
    const reaskAfter = await mcpCall(port, token, 6, "secret_reask", { request: useId });
    assert.equal(reaskAfter.isError, true);
    assert.match(reaskAfter.content[0].text, /no longer pending \(granted\)/);
    const held = JSON.parse((await mcpCall(port, token, 7, "secret_list", {})).content[0].text).grants as any[];
    assert.deepEqual(held.map((h) => [h.grant, h.item, h.scope]), [[useId, item.id, "hour"]]);

    // 4. The uses of her vault, hers alone.
    const uses = await call(lin, "GET", `/vault/uses?vault=${vault.id}`);
    assert.equal(uses.status, 200, uses.body);
    assert.equal(uses.json.uses.length, 1, uses.body);
    assert.equal(uses.json.uses[0].item, item.id);
    const bobUses = await call(bob, "GET", `/vault/uses?vault=${vault.id}`);
    assert.equal(bobUses.status, 200, bobUses.body);
    assert.deepEqual(bobUses.json.uses, [], "none of a vault he is not in");
    assert.deepEqual((await call(lin, "GET", "/vault/cross-uses")).json, { uses: [] });

    // 5. A use turned down from her app: refused, the agent told.
    const again = await mcpCall(port, token, 8, "secret_use", { item: "GitHub", reason: "once more", command: "gh pr view" });
    const againId = requestOf(again.content[0].text);
    const denied = await call(lin, "POST", "/vault/denials", denialFor(linApp, await waiting(againId)));
    assert.equal(denied.status, 200, denied.body);
    assert.match(await given("the agent told it is refused", () => told(`The request for 「GitHub」 \\(${againId}\\) was refused`), detail), /was refused/);

    // 6. The plain library: hers to read and edit (a version, the longest grant), another's none; given to no agent.
    const putPlain = await call(lin, "PUT", "/vault/plain", { id: "i_01HPLA1NPLA1NPLA1NPLA1NPLA", version: 0, at: 100, kind: "token", name: "Legacy", notes: "", fields: { value: "legacy_1" } });
    assert.equal(putPlain.status, 200, putPlain.body);
    const items = await call(lin, "GET", "/vault/plain");
    assert.equal(items.status, 200, items.body);
    assert.equal(items.json.locked, false);
    const plainItem = items.json.items[0];
    assert.equal(plainItem.name, "Legacy");
    assert.equal(plainItem.fields, undefined, "no fields in the list");
    const whole = await call(lin, "GET", `/vault/plain/item?id=${plainItem.id}`);
    assert.equal(whole.json.item.fields.value, "legacy_1");
    assert.equal((await call(bob, "GET", `/vault/plain/item?id=${plainItem.id}`)).status, 404, "another's is none");
    const conflict = await call(lin, "PUT", "/vault/plain", { ...whole.json.item, version: 5 });
    assert.equal(conflict.status, 409, conflict.body);
    assert.equal(conflict.json.code, "vault_conflict");
    const renamed = await call(lin, "PUT", "/vault/plain", { ...whole.json.item, version: whole.json.item.version + 1, name: "Legacy bot", at: whole.json.item.at + 1 });
    assert.equal(renamed.status, 200, renamed.body);
    assert.equal(renamed.json.item.name, "Legacy bot");
    assert.equal((await call(bob, "PUT", "/vault/plain", { ...whole.json.item, version: whole.json.item.version + 2 })).status, 404);
    assert.equal((await call(lin, "PUT", "/vault/plain/lasts", { lasts: "hour", at: 5 })).status, 200);
    const after = await call(lin, "GET", "/vault/plain");
    assert.deepEqual([after.json.lasts, after.json.lastsAt], ["hour", 5]);
    const noPlain = await mcpCall(port, token, 9, "secret_use", { item: "Legacy bot", reason: "the old one" });
    assert.equal(noPlain.isError, true, "the plain library is no agent's in a workspace");
    assert.match(noPlain.content[0].text, /No secret named "Legacy bot" may be asked for here/);

    // 7. secret_list's other workspaces: asked of the person on a card; an answer not signed by her device refused.
    const browse = await mcpCall(port, token, 10, "secret_list", { other_workspaces: true, reason: "the staging key", workspace: "Acme" });
    assert.equal(browse.isError, undefined, JSON.stringify(browse));
    const browseId = requestOf(browse.content[0].text);
    const browseCard = JSON.parse(cardOf(browseId)!.card);
    assert.equal(browseCard.vault.mode, "browse");
    assert.deepEqual(browseCard.vault.browse, { workspace: "Acme" });
    const pending = await call(lin, "GET", "/vault/requests");
    assert.ok(pending.json.requests.some((r: any) => r.id === browseId), "waiting for its owner");
    assert.ok(!(await call(bob, "GET", "/vault/requests")).json.requests.some((r: any) => r.id === browseId), "not another's");
    const unsigned = await call(lin, "POST", "/vault/browses", { v: 1, ws: "w1", request: browseId, items: [], at: 1 });
    assert.deepEqual([unsigned.status, unsigned.json?.code], [409, "vault_refused"], unsigned.body);
  } finally {
    store.close();
    await device.close();
    await other.close();
    await sa.stop();
  }
});
