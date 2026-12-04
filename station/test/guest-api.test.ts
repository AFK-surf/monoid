// The local guest API end to end on a real loopback listener (guest/server.ts over guest/api.ts and guest/host.ts on a
// test hub): where a request may come from, whose token it bears, that no caller names who it is, that a guest writes
// only in its own chats, scopes, the event stream, MCP, the CLI, the admin routes, and the chats a guest starts kept
// from members' tools.
import assert from "node:assert/strict";
import { test } from "node:test";
import { request as httpRequest } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { newSession } from "../src/sessions/lifecycle.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { checkConfig } from "../src/accounts/check.ts";
import { GuestApi, GUEST_IDENTITY_REFUSED } from "../src/guest/api.ts";
import { guestHost } from "../src/guest/host.ts";
import { GuestServer, guestRunFile } from "../src/guest/server.ts";
import { GuestTokenCache, GuestTokenDb, guestTokensPath, cleanGuestLabel } from "../src/guest/tokens.ts";
import { checkGuestApi, guestApiOf } from "../src/guest/config.ts";
import { guestCommand } from "../src/guest/cli.ts";
import { routes as guestRoutes } from "../src/api/routes/guest-api.ts";
import { McpEndpoint, type Tool } from "../src/tools/mcp.ts";
import { chatTools } from "../src/tools/chat.ts";
import { openChat, say as sayIn } from "../src/sessions/lifecycle.ts";
import { GUEST_ALLOWED_TOOLS, GUEST_STARTER_REFUSED, isGuestName } from "../src/sessions/starter.ts";
import { personOf } from "../src/sessions/actor.ts";
import type { Cloud } from "../src/cloud/state.ts";
import { Rig, given, settle } from "./hub-fakes.ts";

type Answer = { status: number; body: any; headers: Record<string, string | string[] | undefined> };

/// A request to the guest API as a program would make it; `host` and `origin` as given (fetch would set its own).
function ask(port: number, method: string, path: string, o: { token?: string; body?: unknown; raw?: Buffer; host?: string; origin?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: o.host ?? `127.0.0.1:${port}`, ...(o.headers ?? {}) };
    if (o.token !== undefined) headers.authorization = `Bearer ${o.token}`;
    if (o.origin !== undefined) headers.origin = o.origin;
    const payload = o.raw ?? (o.body === undefined ? undefined : Buffer.from(JSON.stringify(o.body)));
    if (payload !== undefined) headers["content-type"] = "application/json";
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c: Buffer) => parts.push(c));
      res.on("end", () => {
        const text = Buffer.concat(parts).toString();
        resolve({ status: res.statusCode ?? 0, body: text === "" ? undefined : JSON.parse(text), headers: res.headers });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

type Place = { workspace?: string; rig?: boolean; removed?: boolean };
type FakeCloud = Cloud & { moveHome(ws: string): void };
/// `guest-tokens.db` changed by hand, as a broken or hostile writer might leave it.
function rawTokens(dir: string, f: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(guestTokensPath(dir), { timeout: 1000 });
  try {
    f(db);
  } finally {
    db.close();
  }
}

function fakeCloud(place: Place): FakeCloud {
  const state: any = place.workspace === undefined ? null : { station: "st-id", name: "st", workspace: place.workspace, workspace_name: "Team", ...(place.rig ? { rig: { owner: "o" } } : {}), ...(place.removed ? { removed_at: 1 } : {}) };
  const listeners = new Set<() => void>();
  return {
    state,
    home: () => (state && !place.removed ? state.workspace : null),
    removed: () => place.removed === true,
    listen: (f: () => void) => (listeners.add(f), () => listeners.delete(f)),
    moveHome: (ws: string) => {
      state.workspace = ws;
      for (const f of listeners) f();
    },
  } as unknown as FakeCloud;
}

async function station(place: Place = { workspace: "ws" }) {
  const r = new Rig({ link: true });
  const config = new ConfigFile(r.dir);
  config.check = (raw) => checkConfig(raw, r.dir);
  const cloud = fakeCloud(place);
  const api = new GuestApi(guestHost({ hub: r.hub, cloud, version: () => "1.2.3" }));
  // (the station's connection to the tokens, and another as the CLI's or the pages' would be)
  const server = new GuestServer(r.dir, config, api, new GuestTokenCache(new GuestTokenDb(r.dir, 0)));
  const tokens = new GuestTokenDb(r.dir, 0);
  await server.start();
  return {
    r, config, server, place, cloud, tokens, api,
    enable: async (port = 0) => {
      await config.updateSoon((raw) => void (raw.guestApi = { enabled: true, port }));
      await server.apply();
      return server.port();
    },
    token: (scope = "guest", label = "openclaw") => tokens.create(label, scope, 1_000, place.workspace ?? "ws"),
    revoke: (id: string) => tokens.revoke(id),
    close: async () => {
      tokens.close();
      await server.close();
      await r.close();
    },
  };
}

test("the guest API is off unless config.json turns it on, and listens on 127.0.0.1 only, its port told in run/guest.json", async () => {
  const s = await station();
  try {
    assert.equal(s.server.port(), 0);
    assert.equal(existsSync(guestRunFile(s.r.dir)), false);
    const port = await s.enable();
    assert.ok(port > 0);
    const told = JSON.parse(readFileSync(guestRunFile(s.r.dir), "utf8"));
    assert.deepEqual(told, { port, url: `http://127.0.0.1:${port}` });
    assert.equal(statSync(guestRunFile(s.r.dir)).mode & 0o777, 0o600);
    // (it is not on any other address of the machine: the listener is 127.0.0.1's)
    await s.config.updateSoon((raw) => void (raw.guestApi = { enabled: false }));
    await s.server.apply();
    assert.equal(s.server.port(), 0);
    assert.equal(existsSync(guestRunFile(s.r.dir)), false);
  } finally {
    await s.close();
  }
});

test("config.json takes no address for the guest API and only a port of 0 or 1024..65535", () => {
  assert.throws(() => checkGuestApi({ enabled: true, host: "0.0.0.0" }), /127\.0\.0\.1 only/);
  assert.throws(() => checkGuestApi({ enabled: true, bind: "::" }), /127\.0\.0\.1 only/);
  assert.throws(() => checkGuestApi({ enabled: true, address: "10.0.0.1" }), /127\.0\.0\.1 only/);
  assert.throws(() => checkGuestApi({ port: 80 }), /0 or 1024/);
  assert.throws(() => checkGuestApi({ port: 70000 }), /0 or 1024/);
  assert.throws(() => checkGuestApi({ enabled: "yes" }), /boolean/);
  assert.throws(() => checkGuestApi({ tunnel: true }), /unknown field/);
  assert.throws(() => checkConfig({ guestApi: { enabled: true, host: "0.0.0.0" } }, "/tmp"), /127\.0\.0\.1 only/);
  checkGuestApi({ enabled: true, port: 0 });
  checkGuestApi({ enabled: false, port: 4800 });
  assert.deepEqual(guestApiOf({}), { enabled: false, port: 0 });
  assert.deepEqual(guestApiOf({ guestApi: { enabled: true, host: "0.0.0.0" } }), { enabled: false, port: 0 });
});

test("tokens are kept by their SHA-256 alone, mode 600, and labels never look like an email", async () => {
  const s = await station();
  try {
    const made = await s.token("guest", "openclaw");
    assert.match(made.token, /^sfg_[A-Za-z0-9_-]{43}$/);
    assert.match(made.id, /^g_[0-9a-f]{8}$/);
    const text = readFileSync(guestTokensPath(s.r.dir), "latin1");
    assert.equal(text.includes(made.token), false);
    assert.equal(statSync(guestTokensPath(s.r.dir)).mode & 0o777, 0o600);
    const kept = await s.tokens.tokens();
    assert.equal(kept.length, 1);
    assert.match(kept[0]!.hash, /^[0-9a-f]{64}$/);
    assert.throws(() => cleanGuestLabel("ada@example.com"), /email/);
    assert.throws(() => cleanGuestLabel("a\u0007b"), /control/);
    assert.throws(() => cleanGuestLabel("x".repeat(41)), /at most 40/);
    assert.equal(cleanGuestLabel("  "), "guest");
    await assert.rejects(s.tokens.create("x", "admin", 1, "ws"), /scope is one of/);
    // none made outside a workspace, and a kept token with none counts for no one
    await assert.rejects(s.tokens.create("x", "guest", 1, null), /enroll/);
    rawTokens(s.r.dir, (db) => db.prepare("UPDATE guest_tokens SET workspace = ''").run());
    await assert.rejects(s.tokens.tokens(), /malformed/);
    // and a link in the file's place is never opened
    const other = new GuestTokenDb(join(s.r.dir, "elsewhere"), 0);
    mkdirSync(join(s.r.dir, "elsewhere"));
    symlinkSync(guestTokensPath(s.r.dir), guestTokensPath(join(s.r.dir, "elsewhere")));
    await assert.rejects(other.tokens(), /ELOOP|plain file/);
  } finally {
    await s.close();
  }
});

test("only programs on this machine reach it: a web page's Origin, a rebinding Host or a wrong port is refused before the token is looked at", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const { token } = await s.token();
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token, origin: "https://evil.example" })).status, 403);
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token, origin: "null" })).status, 403);
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token, host: `evil.example:${port}` })).status, 403);
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token, host: `127.0.0.1:${port + 1}` })).status, 403);
    const fine = await ask(port, "GET", "/v1/guest/info", { token, host: `localhost:${port}` });
    assert.equal(fine.status, 200);
    assert.equal(fine.headers["access-control-allow-origin"], undefined);
    assert.equal(fine.headers["cache-control"], "no-store");
    assert.equal((await ask(port, "GET", "/v1/guest/info")).status, 401);
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token: "sfg_" + "A".repeat(43) })).status, 401);
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token: "nonsense" })).status, 401);
  } finally {
    await s.close();
  }
});

test("info says the station and the guest, never a member's email or the config", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const made = await s.token("read", "probe");
    const a = await ask(port, "GET", "/v1/guest/info", { token: made.token });
    assert.equal(a.status, 200);
    assert.deepEqual(a.body.guest, { id: made.id, label: "probe", scope: "read" });
    assert.equal(a.body.mode, "whole");
    assert.deepEqual(a.body.workspace, { id: "ws", name: "Team" });
    assert.ok(a.body.runtimes.includes("claude"));
    assert.equal(JSON.stringify(a.body).includes("@"), false);
  } finally {
    await s.close();
  }
});

test("a guest starts a chat as itself, the same key gives the same chat, and any field naming a person is refused", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const made = await s.token();
    const actor = `guest:${made.id}`;
    const first = await ask(port, "POST", "/v1/guest/chats", { token: made.token, body: { text: "hello from a guest", title: "probe", key: "k1" } });
    assert.equal(first.status, 201);
    assert.equal(first.body.createdBy, actor);
    const key = first.body.session as string;
    assert.equal(s.r.store.getSession(key)!.createdBy, actor);
    await settle();
    const again = await ask(port, "POST", "/v1/guest/chats", { token: made.token, body: { text: "hello from a guest", key: "k1" } });
    assert.equal(again.status, 200);
    assert.equal(again.body.session, key);
    const byHeader = await ask(port, "POST", "/v1/guest/chats", { token: made.token, body: {}, headers: { "idempotency-key": "k1" } });
    assert.equal(byHeader.body.session, key);
    const said = (await ask(port, "GET", `/v1/guest/chats/${encodeURIComponent(key)}/messages`, { token: made.token })).body.messages.filter((m: any) => m.kind === "message");
    assert.equal(said.length, 1);
    assert.equal(said[0].author, actor);
    assert.equal(said[0].text, "hello from a guest");
    for (const k of ["from", "email", "user", "createdBy", "createdBySub", "starter", "author", "sub", "role", "viewer"]) {
      const a = await ask(port, "POST", "/v1/guest/chats", { token: made.token, body: { text: "x", [k]: "ada@example.com" } });
      assert.equal(a.status, 400, k);
      assert.equal(a.body.error, GUEST_IDENTITY_REFUSED);
      const b = await ask(port, "POST", `/v1/guest/chats/${encodeURIComponent(key)}/messages`, { token: made.token, body: { text: "x", [k]: "ada@example.com" } });
      assert.equal(b.status, 400, k);
    }
    const sent = await ask(port, "POST", `/v1/guest/chats/${encodeURIComponent(key)}/messages`, { token: made.token, body: { text: "more" } });
    assert.equal(sent.status, 200);
    assert.equal(s.r.store.entriesBefore(s.r.store.homeChat(key)!.id, null, 10).find((e) => e.n === sent.body.seq)!.author, actor);
  } finally {
    await s.close();
  }
});

test("no scope writes, stops or archives a member's chat or another guest's, and the guest scope reads only its own", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const [member] = await newSession(s.r.hub, { runtime: "claude", createdBy: "ada@example.com", ws: "ws" });
    const guest = await s.token("guest");
    const wide = await s.token("workspace", "wide");
    const reader = await s.token("read", "reader");
    const mine = (await ask(port, "POST", "/v1/guest/chats", { token: guest.token, body: { title: "mine" } })).body.session as string;
    const m = encodeURIComponent(member);
    for (const t of [guest, wide, reader]) {
      for (const path of [`/v1/guest/chats/${m}/messages`, `/v1/guest/chats/${m}/stop`, `/v1/guest/chats/${m}/archive`]) {
        const a = await ask(port, "POST", path, { token: t.token, body: { text: "injected" } });
        assert.equal(a.status, 403, `${t.scope} ${path}`);
      }
      const other = await ask(port, "POST", `/v1/guest/chats/${encodeURIComponent(mine)}/messages`, { token: t === guest ? wide.token : t.token, body: { text: "x" } });
      if (t !== guest) assert.equal(other.status, 403);
    }
    assert.equal(s.r.store.getSession(member)!.archivedAt, null);
    // guest: its own chats only
    assert.equal((await ask(port, "GET", `/v1/guest/chats/${m}`, { token: guest.token })).status, 403);
    assert.equal((await ask(port, "GET", `/v1/guest/chats/${m}/messages`, { token: guest.token })).status, 403);
    assert.deepEqual((await ask(port, "GET", "/v1/guest/chats", { token: guest.token })).body.chats.map((c: any) => c.session), [mine]);
    // read and workspace: the home workspace's
    const listed = (await ask(port, "GET", "/v1/guest/chats", { token: reader.token })).body.chats.map((c: any) => c.session);
    assert.ok(listed.includes(member) && listed.includes(mine));
    assert.equal((await ask(port, "GET", `/v1/guest/chats/${m}`, { token: wide.token })).status, 200);
    // read: no writes at all
    assert.equal((await ask(port, "POST", "/v1/guest/chats", { token: reader.token, body: { text: "x" } })).status, 403);
    // its own: stop and archive
    const own = encodeURIComponent(mine);
    assert.deepEqual((await ask(port, "POST", `/v1/guest/chats/${own}/stop`, { token: guest.token })).body, { ok: true });
    assert.deepEqual((await ask(port, "POST", `/v1/guest/chats/${own}/archive`, { token: guest.token, body: {} })).body, { ok: true, archived: true });
    assert.notEqual(s.r.store.getSession(mine)!.archivedAt, null);
    assert.deepEqual((await ask(port, "GET", "/v1/guest/chats?archived=1", { token: guest.token })).body.chats.map((c: any) => c.session), [mine]);
    assert.deepEqual((await ask(port, "POST", `/v1/guest/chats/${own}/archive`, { token: guest.token, body: { archived: false } })).body, { ok: true, archived: false });
  } finally {
    await s.close();
  }
});

test("a rig, an unenrolled or a removed station makes no guest chats", async () => {
  for (const place of [{ workspace: "ws", rig: true }, {}, { workspace: "ws", removed: true }] as Place[]) {
    const s = await station(place);
    try {
      const port = await s.enable();
      const { token } = await s.token();
      const a = await ask(port, "POST", "/v1/guest/chats", { token, body: { text: "x" } });
      // (a rig refuses guest chats; outside a workspace, or removed, no token counts at all)
      assert.equal(a.status, place.rig ? 403 : 401, JSON.stringify(place));
    } finally {
      await s.close();
    }
  }
});

test("a request carries at most 1 MiB, and a revoked token counts no more at its next request", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const made = await s.token();
    const big = await ask(port, "POST", "/v1/guest/chats", { token: made.token, raw: Buffer.alloc(1024 * 1024 + 1, 0x20) });
    assert.equal(big.status, 413);
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token: made.token })).status, 200);
    assert.equal(await s.revoke(made.id), true);
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token: made.token })).status, 401);
    // a malformed table lets no one in
    const again = await s.token();
    rawTokens(s.r.dir, (db) => db.prepare("UPDATE guest_tokens SET hash = 'nonsense'").run());
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token: again.token })).status, 401);
  } finally {
    await s.close();
  }
});

test("the event stream pushes a guest's own chats' messages and states, and nothing of members' chats", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const made = await s.token();
    const mine = (await ask(port, "POST", "/v1/guest/chats", { token: made.token, body: { title: "mine" } })).body.session as string;
    const [member] = await newSession(s.r.hub, { runtime: "claude", createdBy: "ada@example.com", ws: "ws" });
    assert.equal((await ask(port, "GET", `/v1/guest/events?chat=${encodeURIComponent(member)}`, { token: made.token })).status, 403);
    const res = await fetch(`http://127.0.0.1:${port}/v1/guest/events`, { headers: { authorization: `Bearer ${made.token}` } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = res.body!.getReader();
    let seen = "";
    const until = async (part: string) => {
      while (!seen.includes(part)) {
        const { value, done } = await reader.read();
        if (done) throw new Error("stream ended");
        seen += Buffer.from(value).toString();
      }
    };
    await given(until(": open"), "the stream opened");
    s.r.hub.store.insertMessage({ thread: s.r.store.homeChat(member)!.id, ts: s.r.hub.nextTs(), authorKind: "person", author: "ada@example.com", text: "member secret", attachments: [] });
    const sent = await ask(port, "POST", `/v1/guest/chats/${encodeURIComponent(mine)}/messages`, { token: made.token, body: { text: "pushed to me" } });
    assert.equal(sent.status, 200);
    await given(until("pushed to me"), "the guest's message pushed");
    assert.match(seen, /event: message/);
    assert.equal(seen.includes("member secret"), false);
    await reader.cancel();
  } finally {
    await s.close();
  }
});

test("MCP: initialize, tools/list hiding writes from a read token, tools/call as the guest", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const guest = await s.token();
    const reader = await s.token("read", "r");
    const rpc = (token: string, id: number, method: string, params: unknown = {}) => ask(port, "POST", "/v1/guest/mcp", { token, body: { jsonrpc: "2.0", id, method, params } });
    assert.equal((await rpc(guest.token, 1, "initialize", { protocolVersion: "2025-06-18" })).body.result.serverInfo.name, "still.fail-guest");
    assert.equal((await ask(port, "POST", "/v1/guest/mcp", { token: guest.token, body: { jsonrpc: "2.0", method: "notifications/initialized" } })).status, 202);
    const all = (await rpc(guest.token, 2, "tools/list")).body.result.tools.map((t: any) => t.name);
    assert.deepEqual(all, ["guest_info", "guest_chat_list", "guest_chat_get", "guest_chat_messages", "guest_chat_create", "guest_chat_send", "guest_chat_stop", "guest_chat_archive"]);
    const reads = (await rpc(reader.token, 3, "tools/list")).body.result.tools.map((t: any) => t.name);
    assert.deepEqual(reads, ["guest_info", "guest_chat_list", "guest_chat_get", "guest_chat_messages"]);
    const refused = (await rpc(reader.token, 4, "tools/call", { name: "guest_chat_create", arguments: { text: "x" } })).body.result;
    assert.equal(refused.isError, true);
    const made = JSON.parse((await rpc(guest.token, 5, "tools/call", { name: "guest_chat_create", arguments: { title: "via mcp" } })).body.result.content[0].text);
    assert.equal(made.createdBy, `guest:${guest.id}`);
    const forged = (await rpc(guest.token, 6, "tools/call", { name: "guest_chat_send", arguments: { chat: made.session, text: "x", from: "ada@example.com" } })).body.result;
    assert.equal(forged.isError, true);
    assert.equal(forged.content[0].text, GUEST_IDENTITY_REFUSED);
    const ok = JSON.parse((await rpc(guest.token, 7, "tools/call", { name: "guest_chat_send", arguments: { chat: made.session, text: "via mcp" } })).body.result.content[0].text);
    assert.ok(ok.seq > 0);
  } finally {
    await s.close();
  }
});

test("the CLI turns it on and off and makes, lists and revokes tokens where the station reads them", async () => {
  const s = await station();
  try {
    const out: string[] = [];
    const notes: string[] = [];
    // outside a workspace no token is made
    await assert.rejects(guestCommand(["token", "create"], s.r.dir, (l) => out.push(l), (l) => notes.push(l)), /enroll/);
    mkdirSync(join(s.r.dir, "mesh"), { recursive: true });
    writeFileSync(join(s.r.dir, "mesh", "cloud.json"), JSON.stringify({ origin: "", station: "st-id", workspace: "ws", workspace_name: "Team", name: "st", relay_url: "", relay_urls: [], grant_keys: null, peers: [], revocations: [] }));
    assert.equal(await guestCommand(["token", "create", "--scope", "guest"], s.r.dir, (l) => out.push(l), (l) => notes.push(l)), 0);
    assert.match(notes.at(-1)!, /OS user/);
    assert.equal(await guestCommand(["enable", "--port", "0"], s.r.dir, (l) => out.push(l)), 0);
    await s.server.apply();
    assert.ok(s.server.port() > 0);
    const before = notes.length;
    assert.equal(await guestCommand(["token", "create", "--label", "cli", "--scope", "read"], s.r.dir, (l) => out.push(l), (l) => notes.push(l)), 0);
    assert.equal(notes.length, before, "a read token starts nothing: no note");
    const made = JSON.parse(out.at(-1)!);
    assert.equal(made.scope, "read");
    assert.equal((await ask(s.server.port(), "GET", "/v1/guest/info", { token: made.token })).status, 200);
    assert.equal(await guestCommand(["token", "list"], s.r.dir, (l) => out.push(l)), 0);
    assert.equal(out.at(-1)!.includes(made.token), false);
    assert.equal(await guestCommand(["token", "revoke", made.id], s.r.dir, (l) => out.push(l)), 0);
    assert.equal((await ask(s.server.port(), "GET", "/v1/guest/info", { token: made.token })).status, 401);
    assert.equal(await guestCommand(["disable"], s.r.dir, (l) => out.push(l)), 0);
    await s.server.apply();
    assert.equal(s.server.port(), 0);
    assert.equal(await guestCommand(["nonsense"], s.r.dir, (l) => out.push(l)), 2);
    await assert.rejects(guestCommand(["enable", "--port", "80"], s.r.dir, (l) => out.push(l)), /0 or 1024/);
  } finally {
    await s.close();
  }
});

test("the admin routes: any member reads, only owners and admins change it, and a token is answered once", async () => {
  const s = await station();
  try {
    const routes = guestRoutes({ config: s.config, data: s.r.dir });
    const call = async (method: string, path: string, role: string, body: unknown = {}, home = true) => {
      const route = routes.find((x) => x.method === method && x.pattern.test(path))!;
      const r = { method, path, query: [], headers: {}, body: Buffer.from(JSON.stringify(body)), viewer: { sub: "s", email: "ada@example.com", name: "Ada", role, workspace: "ws", device: "d", home }, lang: "en" } as any;
      const a = await route.handle(r, path.match(route.pattern)!.slice(1));
      return { status: a.status, body: JSON.parse(String(a.body)) };
    };
    assert.equal((await call("GET", "/guest-api", "member")).status, 200);
    for (const [method, path] of [["GET", "/guest-api"], ["PUT", "/guest-api"], ["POST", "/guest-api/tokens"], ["DELETE", "/guest-api/tokens/g_00000000"]]) {
      assert.equal((await call(method!, path!, "owner", { enabled: true }, false)).status, 403, `${method} ${path} from a joined workspace`);
    }
    assert.equal((await call("PUT", "/guest-api", "member", { enabled: true })).status, 403);
    assert.equal((await call("POST", "/guest-api/tokens", "member", {})).status, 403);
    assert.equal((await call("PUT", "/guest-api", "admin", { enabled: true, host: "0.0.0.0" })).status, 400);
    assert.equal((await call("PUT", "/guest-api", "owner", { enabled: true })).status, 200);
    await s.server.apply();
    assert.ok(s.server.port() > 0);
    const made = await call("POST", "/guest-api/tokens", "admin", { label: "page", scope: "guest" });
    assert.equal(made.status, 201);
    assert.match(made.body.token, /^sfg_/);
    const listed = await call("GET", "/guest-api", "member");
    assert.equal(JSON.stringify(listed.body).includes(made.body.token), false);
    assert.equal(JSON.stringify(listed.body).includes("hash"), false);
    assert.equal(listed.body.listening.port, s.server.port());
    assert.equal((await call("DELETE", `/guest-api/tokens/${made.body.id}`, "member")).status, 403);
    assert.equal((await call("DELETE", `/guest-api/tokens/${made.body.id}`, "owner")).status, 200);
    assert.equal((await call("DELETE", `/guest-api/tokens/${made.body.id}`, "owner")).status, 404);
  } finally {
    await s.close();
  }
});

test("a chat a guest started runs and is told only its own few tools: no station_tool, no third-party server's, none added later", async () => {
  const ran: string[] = [];
  const tool = (name: string): Tool => ({ name, description: name, inputSchema: { type: "object", properties: {} }, run: async () => (ran.push(name), "ran") });
  const others = ["job_start", "job_list", "job_log", "job_stop", "secret_use", "password_run", "device_use", "station_use", "login", "git_identity", "search", "chat_archive", "chat_configure", "station_task", "station_file", "station_list", "peer_forward", "browser", "project_manage", "feedback_send", "chat_create", "session_send", "chat_read", "a_tool_added_later"];
  const tools = [...GUEST_ALLOWED_TOOLS, ...others].map(tool);
  const guestSession = "chat:g";
  // An agy-sized budget, so a member's list gets station_tool for the rest.
  const mcp = new McpEndpoint((t) => t, tools, undefined, () => ({ budget: 600 }), {
    guest: (session) => session === guestSession,
    dynamicTools: async () => [tool("github__create_issue")],
  });
  const rpc = async (session: string, method: string, params: unknown = {}) => (await mcp.handle("POST", `Bearer ${session}`, JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }))).body as any;
  const call = (session: string, name: string, args: unknown = {}) => rpc(session, "tools/call", { name, arguments: args });
  for (const name of [...others, "github__create_issue"]) {
    const a = await call(guestSession, name, { person: "ada@example.com", of: "ada@example.com" });
    assert.equal(a.result.isError, true, name);
    assert.equal(a.result.content[0].text, GUEST_STARTER_REFUSED);
  }
  for (const via of [{ name: "secret_use", arguments: {} }, { name: "chat_post" }, {}]) {
    const a = await call(guestSession, "station_tool", via);
    assert.equal(a.result.content[0].text, GUEST_STARTER_REFUSED, JSON.stringify(via));
  }
  assert.deepEqual(ran, []);
  for (const name of GUEST_ALLOWED_TOOLS) assert.equal((await call(guestSession, name)).result.content[0].text, "ran", name);
  assert.equal((await call("chat:member", "secret_use")).result.content[0].text, "ran");
  const listed = (await rpc(guestSession, "tools/list")).result.tools.map((t: any) => t.name);
  assert.deepEqual(listed.sort(), [...GUEST_ALLOWED_TOOLS].sort());
  const members = (await rpc("chat:member", "tools/list")).result.tools.map((t: any) => t.name);
  assert.ok(members.includes("station_tool"), "a member's list still has station_tool");
  assert.ok(isGuestName("guest:g_12345678"));
  assert.ok(!isGuestName("ada@example.com"));
  assert.equal(await personOf({ key: "k", createdBy: "guest:g_12345678" }, {}), "");
  assert.equal(await personOf({ key: "k", createdBy: "Ada@Example.com" }, {}), "ada@example.com");
});

test("at most 8 event streams a token and 32 in all are open at once, and a malformed chat key is a 400", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const tokens = [await s.token(), await s.token(), await s.token(), await s.token(), await s.token()];
    const made = tokens[0]!;
    const open: Awaited<ReturnType<typeof fetch>>[] = [];
    const stream = (token: string) => fetch(`http://127.0.0.1:${port}/v1/guest/events`, { headers: { authorization: `Bearer ${token}` } });
    for (let i = 0; i < 8; i++) {
      const res = await stream(made.token);
      assert.equal(res.status, 200, String(i));
      open.push(res);
    }
    assert.equal((await ask(port, "GET", "/v1/guest/events", { token: made.token })).status, 429, "8 a token");
    for (const t of tokens.slice(1, 4)) for (let i = 0; i < 8; i++) {
      const res = await stream(t.token);
      assert.equal(res.status, 200);
      open.push(res);
    }
    assert.equal((await ask(port, "GET", "/v1/guest/events", { token: tokens[4]!.token })).status, 429, "32 in all");
    for (const res of open) await res.body!.cancel();
    assert.equal((await ask(port, "GET", "/v1/guest/chats/%ZZ", { token: made.token })).status, 400);
    assert.equal((await ask(port, "POST", "/v1/guest/chats/%E0%A4%A/messages", { token: made.token, body: { text: "x" } })).status, 400);
  } finally {
    await s.close();
  }
});

test("a fixed port the process before still holds is asked for again once that process is gone", async () => {
  const blocker = createNetServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const port = (blocker.address() as AddressInfo).port;
  let gone!: () => void;
  const previous = new Promise<void>((resolve) => (gone = resolve));
  const r = new Rig({ link: true });
  const config = new ConfigFile(r.dir);
  await config.updateSoon((raw) => void (raw.guestApi = { enabled: true, port }));
  const server = new GuestServer(r.dir, config, new GuestApi(guestHost({ hub: r.hub, cloud: fakeCloud({ workspace: "ws" }), version: () => "1" })), new GuestTokenCache(new GuestTokenDb(r.dir, 0)), previous);
  try {
    const opening = server.start();
    await settle();
    assert.equal(server.port(), 0);
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    gone();
    await opening;
    assert.equal(server.port(), port);
  } finally {
    await server.close();
    await r.close();
  }
});

test("a guest's message reaches its chat's agent said as the guest's, never as a member", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const made = await s.token();
    const key = (await ask(port, "POST", "/v1/guest/chats", { token: made.token, body: { text: "who am I?" } })).body.session as string;
    await settle();
    const session = s.r.claude.sessions.at(-1);
    assert.ok(session !== undefined, "the guest's chat started its agent");
    const prompt = session.prompts.join("\n");
    assert.match(prompt, new RegExp(`from="guest:${made.id}`));
    assert.equal(prompt.includes("@example.com"), false);
    assert.equal(s.r.store.starter(key), `guest:${made.id}`);
  } finally {
    await s.close();
  }
});

test("a guest's chat posts and reads only in its own chat, with no card and only its own files, through the real tools and endpoint", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const made = await s.token();
    const key = (await ask(port, "POST", "/v1/guest/chats", { token: made.token, body: { title: "mine" } })).body.session as string;
    const [member] = await newSession(s.r.hub, { runtime: "claude", createdBy: "ada@example.com", ws: "ws" });
    const own = s.r.store.homeChat(key)!;
    const to = `CHAT/${own.threadTs}`;
    const room = s.r.store.getSession(key)!.workspace;
    mkdirSync(room, { recursive: true });
    writeFileSync(join(room, "ok.txt"), "mine");
    writeFileSync(join(s.r.dir, "secret.txt"), "not yours");
    symlinkSync(join(s.r.dir, "secret.txt"), join(room, "escape.txt"));
    for (const [args, why] of [
      [{ to: "oc_0123456789abcdef", text: "to a Feishu group" }, /its own chat/],
      [{ to: "someone@example.com", text: "to a person" }, /its own chat/],
      [{ to: `CHAT/${s.r.store.homeChat(member)!.threadTs}`, text: "into a member's chat" }, /./],
      [{ to, text: "pick", card: { type: "options", options: [{ label: "a" }], assignee: "ada@example.com" } }, /no card/],
      [{ to, text: "pick", options: ["a"] }, /no card/],
      [{ to, text: "files", files: [join(s.r.dir, "secret.txt")] }, /outside/],
      [{ to, text: "files", files: ["escape.txt"] }, /outside/],
      [{ to, text: "files", files: ["../../secret.txt"] }, /outside|not a file/],
      [{ to, text: `see [this](${join(s.r.dir, "secret.txt")})` }, /outside/],
    ] as const) {
      assert.match(await s.r.refused(key, "chat_post", args as any), why, JSON.stringify(args));
    }
    assert.match(await s.r.refused(key, "chat_history", { to: "oc_0123456789abcdef" }), /its own chat/);
    assert.match(await s.r.call(key, "chat_post", { to, text: "fine", files: ["ok.txt"] }), /./);
    assert.match(await s.r.call(key, "chat_history", { to }), /fine/);
    // the same through the agents' endpoint, as a guest's chat's agent calls it
    const jobStart: Tool = { name: "job_start", description: "x", inputSchema: { type: "object", properties: {} }, run: async () => "ran" };
    const mcp = new McpEndpoint((t) => t, [...chatTools(s.r.hub), jobStart], undefined, undefined, { guest: (session) => isGuestName(s.r.store.starter(session) ?? "") });
    const call = async (name: string, args: unknown) => ((await mcp.handle("POST", `Bearer ${key}`, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }))).body as any).result;
    assert.equal((await call("job_start", { command: "sleep 1000" })).content[0].text, GUEST_STARTER_REFUSED);
    const viaMcp = await call("chat_post", { to: "oc_0123456789abcdef", text: "x" });
    assert.equal(viaMcp.isError, true);
    assert.match(viaMcp.content[0].text, /its own chat/);
  } finally {
    await s.close();
  }
});

test("a token counts only for the home workspace it was made for: a new home ends its streams and refuses it", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const made = await s.token();
    const res = await fetch(`http://127.0.0.1:${port}/v1/guest/events`, { headers: { authorization: `Bearer ${made.token}` } });
    const reader = res.body!.getReader();
    await given(reader.read(), "the stream opened");
    s.cloud.moveHome("ws-b");
    const ended = await given((async () => { for (;;) { const r = await reader.read(); if (r.done) return true; } })(), "the stream ended");
    assert.equal(ended, true);
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token: made.token })).status, 401);
    // and the pages make none outside a workspace
    const routes = guestRoutes({ config: s.config, data: s.r.dir });
    const post = routes.find((x) => x.method === "POST" && x.pattern.test("/guest-api/tokens"))!;
    const a = await post.handle({ method: "POST", path: "/guest-api/tokens", query: [], headers: {}, body: Buffer.from("{}"), viewer: { sub: "s", email: "ada@example.com", name: "Ada", role: "owner", workspace: "", device: "d", home: true }, lang: "en" } as any, []);
    assert.equal(a.status, 409);
  } finally {
    await s.close();
  }
});

test("a revoked token's stream ends at once, and a stream hears only its own chat's messages, never another chat its session is in", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const made = await s.token();
    const key = (await ask(port, "POST", "/v1/guest/chats", { token: made.token, body: { title: "mine" } })).body.session as string;
    const other = openChat(s.r.hub, key, "ada@example.com", "a member's chat the guest's session was brought into");
    const res = await fetch(`http://127.0.0.1:${port}/v1/guest/events`, { headers: { authorization: `Bearer ${made.token}` } });
    const reader = res.body!.getReader();
    let seen = "";
    const until = async (part: string) => {
      while (!seen.includes(part)) {
        const { value, done } = await reader.read();
        if (done) throw new Error("stream ended");
        seen += Buffer.from(value).toString();
      }
    };
    await given(until(": open"), "opened");
    sayIn(s.r.hub, other.id, "ada@example.com", "said in another chat");
    await ask(port, "POST", `/v1/guest/chats/${encodeURIComponent(key)}/messages`, { token: made.token, body: { text: "said in its own" } });
    await given(until("said in its own"), "its own");
    assert.equal(seen.includes("said in another chat"), false);
    await s.revoke(made.id);
    const ended = await given((async () => { for (;;) { const r = await reader.read(); if (r.done) return true; } })(), "the stream ended on the revoke");
    assert.equal(ended, true);
  } finally {
    await s.close();
  }
});

test("a write another process holds is not waited for by the station: its pages are told to ask again, and what it wrote counts", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const made = await s.token();
    const routes = guestRoutes({ config: s.config, data: s.r.dir });
    const post = routes.find((x) => x.method === "POST" && x.pattern.test("/guest-api/tokens"))!;
    const viewer = { sub: "s", email: "ada@example.com", name: "Ada", role: "owner", workspace: "ws", device: "d", home: true };
    // another process (the CLI, the other engine) in the middle of a write
    const other = new DatabaseSync(guestTokensPath(s.r.dir), { timeout: 0 });
    other.exec("BEGIN IMMEDIATE");
    other.prepare("DELETE FROM guest_tokens WHERE id = ?").run(made.id);
    const a = await post.handle({ method: "POST", path: "/guest-api/tokens", query: [], headers: {}, body: Buffer.from("{}"), viewer, lang: "en" } as any, []);
    assert.equal(a.status, 503);
    other.exec("COMMIT");
    other.close();
    assert.equal(await s.revoke(made.id), false, "revoked by the other write, and not brought back");
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token: made.token })).status, 401);
  } finally {
    await s.close();
  }
});

test("a stream whose token cannot be read now is told nothing more and ends", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const made = await s.token();
    const chat = (await ask(port, "POST", "/v1/guest/chats", { token: made.token, body: { title: "mine" } })).body;
    const res = await fetch(`http://127.0.0.1:${port}/v1/guest/events`, { headers: { authorization: `Bearer ${made.token}` } });
    const reader = res.body!.getReader();
    let seen = "";
    while (!seen.includes(": open")) {
      const { value, done } = await given(reader.read(), "opened");
      if (done) throw new Error("stream ended");
      seen += Buffer.from(value).toString();
    }
    const ended = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        seen += Buffer.from(value).toString();
      }
    })();
    // another process holding the tokens whole (as it commits a write): they cannot be read now
    const other = new DatabaseSync(guestTokensPath(s.r.dir), { timeout: 0 });
    other.exec("BEGIN EXCLUSIVE");
    other.prepare("UPDATE guest_tokens SET label = label").run();
    try {
      sayIn(s.r.hub, chat.thread, "ada@example.com", "said while the tokens are held");
      await given(ended, "the stream ended");
    } finally {
      other.exec("COMMIT");
      other.close();
    }
    assert.equal(seen.includes("said while the tokens are held"), false);
    assert.equal(seen.includes("event: message"), false);
  } finally {
    await s.close();
  }
});

test("a request whose token stops counting while its body comes in does nothing", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const made = await s.token();
    // (its token taken as its head came: the home moves on before the rest of its body comes)
    const cache = s.server.tokens;
    const taken = Promise.withResolvers<void>();
    const match = cache.match.bind(cache);
    cache.match = async (...asked) => {
      const t = await match(...asked);
      taken.resolve();
      return t;
    };
    let req!: ReturnType<typeof httpRequest>;
    const answered = new Promise<Answer>((resolve, reject) => {
      req = httpRequest({ host: "127.0.0.1", port, method: "POST", path: "/v1/guest/chats", headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${made.token}`, "content-type": "application/json" } }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(parts).toString()), headers: res.headers }));
      });
      req.on("error", reject);
    });
    req.write("{\"title\": \"made aft");
    await given(taken.promise, "its token taken");
    s.cloud.moveHome("ws-b");
    req.end("er the move\"}");
    const a = await given(answered, "answered");
    assert.equal(a.status, 401);
    assert.equal(s.r.store.sessionsStartedBy(`guest:${made.id}`, false, 10).length, 0, "no chat made");
  } finally {
    await s.close();
  }
});

test("a chat made whose first message was not said is answered 502 with its session, by REST and MCP alike", async () => {
  const s = await station();
  try {
    const made = await s.token();
    const host = guestHost({ hub: s.r.hub, cloud: s.cloud, version: () => "1" });
    const api = new GuestApi({ ...host, say: () => { throw new Error("the chat is busy"); } });
    const token = (await s.tokens.tokens()).find((t) => t.id === made.id)!;
    const a = await api.create(token, { text: "hello", key: "k" }, null);
    assert.equal(a.status, 502);
    assert.match((a.body as any).session, /./);
    assert.ok(host.chat("ws", (a.body as any).session) !== null, "the chat is there");
    const m = await api.mcp(token, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "guest_chat_create", arguments: { text: "hi", key: "k2" } } })));
    const result = (m.body as any).result;
    assert.equal(result.isError, true);
    assert.match(JSON.parse(result.content[0].text).session, /./);
  } finally {
    await s.close();
  }
});

test("the home workspace's chats are found before the limit, however many of another workspace are newer", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const reader = await s.token("read", "r");
    const [home] = await newSession(s.r.hub, { runtime: "claude", createdBy: "ada@example.com", ws: "ws" });
    for (let i = 0; i < 5; i++) await newSession(s.r.hub, { runtime: "claude", createdBy: "ada@example.com", ws: "joined" });
    const listed = (await ask(port, "GET", "/v1/guest/chats?limit=1", { token: reader.token })).body.chats.map((c: any) => c.session);
    assert.deepEqual(listed, [home]);
  } finally {
    await s.close();
  }
});

test("a guest chat's effort and preset are refused alike in both engines, its runtime is the first profile's, and the same key at once says the first message once", async () => {
  const s = await station();
  try {
    const port = await s.enable();
    const made = await s.token();
    for (const k of ["effort", "preset"]) {
      assert.equal((await ask(port, "POST", "/v1/guest/chats", { token: made.token, body: { [k]: "high" } })).status, 400, k);
    }
    const [a, b] = await Promise.all([1, 2].map(() => ask(port, "POST", "/v1/guest/chats", { token: made.token, body: { text: "only once", key: "same" } })));
    assert.deepEqual([a!.status, b!.status].sort(), [200, 201]);
    assert.equal(a!.body.session, b!.body.session);
    assert.equal(s.r.store.getSession(a!.body.session)!.runtime, "claude");
    await settle();
    const said = (await ask(port, "GET", `/v1/guest/chats/${encodeURIComponent(a!.body.session)}/messages`, { token: made.token })).body.messages.filter((m: any) => m.text === "only once");
    assert.equal(said.length, 1);
  } finally {
    await s.close();
  }
});
