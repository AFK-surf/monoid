// A host of a workspace without security mode (vault/plain.ts, api/routes/vault-requests.ts, vault/tool.ts;
// station/test/vault.test.ts's and vault-plain-read.test.ts's cases over the member door): an agent asks to keep a
// token and to use it, each asked on a card in its chat, kept in the owner's own vault (their own lock, encrypted for
// their app's device: Cloud `vaultLock`'s members' own locks); the owner's app's decision closes the card and tells the
// agent in its session; the owner reads and edits the plain library kept from before (`GET`/`PUT /vault/plain`,
// `/vault/plain/item`, `/vault/plain/lasts`), which no agent asks of any more, and their uses (`GET /vault/uses`); a card
// that stopped waiting is asked again by `secret_reask`; `secret_list` with `other_workspaces` asks the person on a card.
// Under scripts/native.ts run (mesh runner), as ways-told.test.ts.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminCall, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { binOf, fresh, given, launch, plane, readJson, setupRetireHarness, skip, stationDir, toldAgent } from "./fault-replica-retire-harness.ts";
import { personalApp } from "./vault-personal-app.ts";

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

test("without security mode: cards for an agent's asks, decided by their owner's app in their own vault, the agent told; the plain library's items and lasts, and uses, read and edited", { skip, timeout: 90_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [profile], connects: [] });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const p = await plane(() => ({ workspace: "w1", workspace_name: "Team", name: "a", peers, grant_keys: grantKeys }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: a.id, relay_url: "", relay_urls: [], revocations: [], workspace: "w1", workspace_name: "Team", name: "a", peers, grant_keys: grantKeys }));
  const out = fresh("out");
  const sa = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const device = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const other = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const detail = () => sa.err();
  try {
    const pa = await given("A's mesh", () => sa.meshPort(), detail);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, detail);
    const lin = (await openAdminConn(device, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", device.id()))).conn;
    const bob = (await openAdminConn(other, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", other.id(), "member", { sub: "u_bob", email: "bob@example.com" }))).conn;
    const call = async (conn: Connection, method: string, path: string, body?: unknown) => {
      const r = await adminCall(conn, method, path, body === undefined ? {} : { "content-type": "application/json" }, body === undefined ? undefined : json(body));
      return { status: r.status, body: r.body, json: (() => { try { return JSON.parse(r.body); } catch { return null; } })() };
    };
    // (lin's app: their own lock, box key and personal vault)
    const app = personalApp("w1", "user-lin", device.id(), async (method, path, body) => {
      const r = await call(lin, method, path, body);
      return { status: r.status, text: r.body, json: r.json };
    });
    await app.setUp();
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

    // (the owner's device follows the station: each card shown as it is posted and as it stops waiting)
    const stream = await lin.openBi();
    await writeLine(stream, { method: "GET", path: "/admin/api/events", headers: {} });
    await stream.finish();
    const reader = new LineReader(stream);
    assert.equal((await reader.line()).status, 200);
    const events = { text: "" };
    void (async () => { for (;;) { const c = await reader.chunk().catch(() => null); if (c === null) return; events.text += c.toString("utf8"); } })();
    const threadEvents = () => [...events.text.matchAll(/event: thread\ndata: ([^\n]*)\n/g)].map((m) => JSON.parse(m[1]!));

    // 1. A token to keep: its card, decided by its owner, the agent told.
    const saved = await mcpCall(port, token, 1, "secret_save", { name: "GitHub", about: "API calls", kind: "token", reason: "deploys", value: "ghp_secret_1", hosts: ["api.github.com"] });
    assert.equal(saved.isError, undefined, JSON.stringify(saved));
    const saveId = requestOf(saved.content[0].text);
    const saveCard = cardOf(saveId)!;
    assert.ok(saveCard, "a card in the chat");
    const keep = await app.keep(saveId);
    assert.equal(keep.status, 200, keep.text);
    assert.deepEqual(keep.fields, { value: "ghp_secret_1" }, "sealed to lin's device");
    assert.ok(closed(saveCard.thread, saveCard.n), "its card no longer waits");
    await given("its card told to the device as it was posted", () => threadEvents().some((e) => e.id === saveCard.thread && e.entries.some((x: any) => x.n === saveCard.n && x.card?.vault !== undefined)), () => events.text.slice(-800));
    await given("and as it stopped waiting", () => threadEvents().some((e) => e.id === saveCard.thread && e.entries.length === 0), () => events.text.slice(-800));
    assert.match(await given("the agent told it is kept", () => told("Kept: "), detail), /Kept: 「GitHub」 is in lin@example\.com's vault now/);
    assert.equal(inChat("Kept: "), 0, "nothing in its chat");

    // 2. The owner's plain library kept from before (`PUT /vault/plain` alone writes it now): shown without its fields,
    //    one read whole; another's none; what the agent kept is not in it.
    const items0 = await call(lin, "GET", "/vault/plain");
    assert.equal(items0.status, 200, items0.body);
    assert.equal(items0.json.locked, false);
    assert.deepEqual(items0.json.items, [], "nothing the agent asked to keep");
    const old = { id: "i_01J00000000000000000000001", version: 0, at: Math.floor(Date.now() / 1000), kind: "token", name: "GitHub old", notes: "", fields: { value: "ghp_old_1" } };
    const put = await call(lin, "PUT", "/vault/plain", old);
    assert.equal(put.status, 200, put.body);
    const items = await call(lin, "GET", "/vault/plain");
    const item = items.json.items[0];
    assert.equal(item.name, "GitHub old");
    assert.equal(item.fields, undefined, "no fields in the list");
    const whole = await call(lin, "GET", `/vault/plain/item?id=${item.id}`);
    assert.equal(whole.json.item.fields.value, "ghp_old_1");
    assert.equal((await call(bob, "GET", `/vault/plain/item?id=${item.id}`)).status, 404, "another's is none");
    const listedNow = await mcpCall(port, token, 9, "secret_list", {});
    assert.ok(listedNow.content[0].text.includes(keep.item) && !listedNow.content[0].text.includes(item.id), listedNow.content[0].text);

    // 3. The agent asks to use it: a card with how long it may last, granted for an hour, the agent told how to run it.
    const asked = await mcpCall(port, token, 2, "secret_use", { item: "GitHub", reason: "list PRs", command: "gh pr list" });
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
    const already = await mcpCall(port, token, 3, "secret_reask", { request: useId });
    assert.match(already.content[0].text, /is already pending in the chat/);
    const grant = await app.grant(useId, "hour");
    assert.equal(grant.status, 200, grant.text);
    assert.ok(closed(useCard.thread, useCard.n), "the use's card no longer waits");
    assert.match(await given("the agent told it is granted", () => told("Granted: "), detail), new RegExp(`Granted: 「GitHub」, grant ${useId}, until idle for 3600 seconds \\(currently until \\S+\\)\\. Run with secret_run \\{grant: "${useId}"`));
    const reaskAfter = await mcpCall(port, token, 4, "secret_reask", { request: useId });
    assert.equal(reaskAfter.isError, true);
    assert.match(reaskAfter.content[0].text, /no longer pending \(granted\)/);

    // 4. The uses of the owner's vault, theirs alone; none of the plain library.
    const uses = await call(lin, "GET", `/vault/uses?vault=${app.vault}`);
    assert.equal(uses.status, 200, uses.body);
    assert.equal(uses.json.uses.length, 1, uses.body);
    assert.equal(uses.json.uses[0].item, keep.item);
    assert.equal((await call(bob, "GET", `/vault/uses?vault=${app.vault}`)).json.uses.length, 0);
    assert.equal((await call(lin, "GET", "/vault/uses?vault=plain")).json.uses.length, 0);
    assert.deepEqual((await call(lin, "GET", "/vault/cross-uses")).json, { uses: [] });

    // 5. A version of the item and the longest grant, by the owner alone.
    const conflict = await call(lin, "PUT", "/vault/plain", { ...whole.json.item, version: 5 });
    assert.equal(conflict.status, 409, conflict.body);
    assert.equal(conflict.json.code, "vault_conflict");
    const renamed = await call(lin, "PUT", "/vault/plain", { ...whole.json.item, version: whole.json.item.version + 1, name: "GitHub bot", at: whole.json.item.at + 1 });
    assert.equal(renamed.status, 200, renamed.body);
    assert.equal(renamed.json.item.name, "GitHub bot");
    assert.ok(!(await mcpCall(port, token, 10, "secret_list", {})).content[0].text.includes("GitHub bot"), "never offered to agents");
    assert.equal((await call(bob, "PUT", "/vault/plain", { ...whole.json.item, version: whole.json.item.version + 2 })).status, 404);
    assert.equal((await call(lin, "PUT", "/vault/plain/lasts", { lasts: "hour", at: 5 })).status, 200);
    const after = await call(lin, "GET", "/vault/plain");
    assert.deepEqual([after.json.lasts, after.json.lastsAt], ["hour", 5]);

    // 6. secret_list's other workspaces: asked of the person on a card.
    const browse = await mcpCall(port, token, 5, "secret_list", { other_workspaces: true, reason: "the staging key", workspace: "Acme" });
    assert.equal(browse.isError, undefined, JSON.stringify(browse));
    const browseId = requestOf(browse.content[0].text);
    const browseCard = JSON.parse(cardOf(browseId)!.card);
    assert.equal(browseCard.vault.mode, "browse");
    assert.deepEqual(browseCard.vault.browse, { workspace: "Acme" });
    const pending = await call(lin, "GET", "/vault/requests");
    assert.ok(pending.json.requests.some((r: any) => r.id === browseId), "waiting for its owner");
    assert.ok(!(await call(bob, "GET", "/vault/requests")).json.requests.some((r: any) => r.id === browseId), "not another's");
    // (without security mode there is no device of theirs to sign the answer)
    assert.equal((await call(lin, "POST", "/vault/browses", { v: 1, ws: "w1", request: browseId, items: [], at: 1 })).status, 409);
  } finally {
    await device.close();
    await other.close();
    await sa.stop();
  }
});
