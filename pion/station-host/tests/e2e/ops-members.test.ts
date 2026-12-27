// Members' routes of the station's own business over the member door, as a Node station answers them
// (api/routes/usage.ts, accounts.ts, links.ts, rigs/module.ts): a session's calls and the workload read from the
// store, a chat's process ended for real, the station's automatic chats and runtimes kept in config.json and acted on, a link's preview never fetched from this machine's network, the
// station put to run tasks only (`rig_pending` in cloud.json). Under scripts/native.ts run (mesh runner), as
// drive-members.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { chmodSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { loadAddon } from "../../../../station/test/support/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip, children } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("members' usage, processes, settings, link previews and mode: Node's answers, acted on for real", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const home = fresh("home");
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, { HOME: home, PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound()];
  const local = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<title>inside</title>"));
  await new Promise<void>((r) => local.listen(0, "127.0.0.1", () => r()));
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id()));
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "user-kai", email: "kai@example.com" }));
    const joined = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "user-ana", email: "ana@example.com" }));
    assert.ok(owner.helloReply.ok && member.helloReply.ok && joined.helloReply.ok);
    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const config = () => JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    const db = () => new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });

    // A chat to own a process and calls.
    const opened = await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "p" });
    assert.equal(opened.status, 200, opened.text);
    const key: string = opened.json.key;
    {
      const d = db();
      d.exec("PRAGMA busy_timeout = 5000");
      for (const [id, at, input] of [["u1", 1000, 10], ["u2", 2000, 20], ["u3", 2000, 30]] as const) {
        d.prepare("INSERT INTO usage (id, at, session, runtime, model, input, cache_read, cache_write, cache_write_long, output) VALUES (?, ?, ?, 'claude', 'claude-opus-5-5', ?, 0, 0, 0, 1)").run(id, at, key, input);
      }
      d.close();
    }

    // A session's calls: latest first, a page at a time by the exact cursor; another workspace's none; cursors checked.
    const page = await ask(member, "GET", `/usage/calls/${encodeURIComponent(key)}?limit=2`);
    assert.equal(page.status, 200, page.text);
    assert.deepEqual(page.json.rows.map((r: any) => [r.id, r.at, r.input]), [["u3", 2000, 30], ["u2", 2000, 20]]);
    assert.ok(page.json.next, "a next page");
    const rest = await ask(member, "GET", `/usage/calls/${encodeURIComponent(key)}/?limit=2&beforeAt=${page.json.next.at}&beforeSeq=${page.json.next.seq}`);
    assert.deepEqual(rest.json.rows.map((r: any) => r.id), ["u1"]);
    assert.deepEqual((await ask(joined, "GET", `/usage/calls/${encodeURIComponent(key)}`)).json, { rows: [], next: null }, "another workspace's chat has none for them");
    assert.deepEqual(await ask(member, "GET", `/usage/calls/${key}?from=1.5`).then((r) => [r.status, r.json.error]), [400, "from must be an integer"]);
    assert.deepEqual(await ask(member, "GET", `/usage/calls/${key}?to=99999999999999999999`).then((r) => [r.status, r.json.error]), [400, "to must be an integer"]);
    assert.deepEqual(await ask(member, "GET", `/usage/calls/${key}?beforeSeq=9223372036854775808`).then((r) => [r.status, r.json.error]), [400, "beforeSeq is out of range"]);
    assert.equal((await ask(member, "GET", `/usage/calls/${key}?limit=inf`)).json.rows.length, 1, "Rust's float syntax: inf is the most, past the reader's bound one");

    // The workload: its window checked as Node checks it, read for the viewer's workspace.
    const q = 900000;
    const from = Math.floor(Date.now() / q) * q - 4 * q;
    const wl = async (query: string) => ask(member, "GET", `/usage/workload?${query}`);
    assert.deepEqual(await wl(`from=${from}`).then((r) => [r.status, r.json.error]), [400, "from, to and stepMs are required"]);
    assert.deepEqual(await wl(`from=${from + 1}&to=${from + q}&stepMs=${q}`).then((r) => [r.status, r.json.error]), [400, "invalid workload window"]);
    assert.deepEqual(await wl(`from=-9223372036854775808&to=9223372036854775800&stepMs=${q}`).then((r) => [r.status, r.json.error]), [400, "invalid workload window"], "a span past the most, never wrapped");
    assert.deepEqual(await wl(`from=${from}&to=${from + 200 * q}&stepMs=${q}`).then((r) => [r.status, r.json.error]), [400, "too many workload buckets"]);
    const load = await wl(`from=${from}&to=${from + 8 * q}&stepMs=${q}`);
    assert.equal(load.status, 200, load.text);
    assert.equal(typeof load.json, "object");

    // A chat's process ended: one whose command line names the chat's own directory, for a member who sees the chat.
    const room = (() => {
      const d = db();
      try { return (d.prepare("SELECT workspace FROM sessions WHERE key = ?").get(key) as { workspace: string }).workspace; } finally { d.close(); }
    })();
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", join(room, "marker")], { stdio: "ignore" });
    children.push(sleeper);
    const gone = new Promise<string | null>((r) => sleeper.on("exit", (_code, signal) => r(signal)));
    const end = (c: typeof owner, pid: number, body: unknown) => ask(c, "POST", `/resources/processes/${pid}/end`, body);
    assert.deepEqual(await end(member, sleeper.pid!, "{").then((r) => [r.status, r.json.error]), [400, "invalid JSON"]);
    assert.deepEqual(await end(member, sleeper.pid!, {}).then((r) => [r.status, r.json.error]), [400, "session required"]);
    assert.deepEqual(await end(joined, sleeper.pid!, { session: key }).then((r) => [r.status, r.json.error]), [404, "no such process"], "another workspace's chat");
    assert.deepEqual(await end(member, process.pid, { session: key }).then((r) => [r.status, r.json.error]), [409, "not a chat's"]);
    assert.deepEqual(await end(member, process.pid, { session: key }).then((r) => r.json.errorCode), { key: "station.refused.usage.processNotChats" });
    assert.deepEqual(await end(member, 2147483646, { session: key }).then((r) => [r.status, r.json.error]), [409, "gone"]);
    assert.deepEqual(await end(member, 2147483646, { session: key }).then((r) => r.json.errorCode), { key: "station.refused.usage.processGone" });
    // (its program as the machine's table names it: Node's main thread's name on Linux)
    const comm = execFileSync("/bin/ps", ["-o", "comm=", "-p", String(sleeper.pid)], { encoding: "utf8" }).trim();
    const ended = await end(member, sleeper.pid!, { session: key });
    assert.equal(ended.status, 200, ended.text);
    assert.deepEqual(ended.json, { pid: sleeper.pid, name: comm.split("/").pop() });
    assert.equal(await gone, "SIGTERM", "ended by SIGTERM");

    // The station's automatic chats: its managers alone, kept in config.json, the overview saying it.
    assert.equal((await ask(member, "PUT", "/auto-chats", { enabled: true })).json.error, "Only workspace managers can change the automatic assignment allowlist");
    assert.equal((await ask(owner, "PUT", "/auto-chats", { enabled: "yes" })).json.error, "Invalid automatic assignment setting");
    const auto = await ask(owner, "PUT", "//auto-chats/", { enabled: true });
    assert.equal(auto.status, 200, auto.text);
    assert.deepEqual(auto.json.autoChats, { enabled: true, canEdit: true });
    assert.equal(config().acceptAutoChats, true);

    // The station's runtimes: turned off and on by its managers, kept in Node's order, a chat on one turned off refused.
    assert.equal((await ask(member, "PUT", "/runtimes", { runtime: "codex", enabled: false })).status, 403);
    assert.equal((await ask(owner, "PUT", "/runtimes", { runtime: "nope", enabled: false })).json.error, "Invalid runtime setting");
    await ask(owner, "PUT", "/runtimes", { runtime: "codex", enabled: false });
    const off = await ask(owner, "PUT", "/runtimes", { runtime: "claude", enabled: false });
    assert.deepEqual(off.json.disabledRuntimes, ["claude", "codex"]);
    assert.deepEqual(config().disabledRuntimes, ["claude", "codex"]);
    const refused = await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "p" });
    assert.equal(refused.status, 400);
    assert.match(refused.text, /Claude Code is turned off on this station/);
    await ask(owner, "PUT", "/runtimes", { runtime: "claude", enabled: true });
    const on = await ask(owner, "PUT", "/runtimes/", { runtime: "codex", enabled: true });
    assert.deepEqual(on.json.disabledRuntimes, []);
    assert.equal("disabledRuntimes" in config(), false, "none left: the key gone, as Node's");
    assert.equal((await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "p" })).status, 200);

    // A link's preview: an http(s) URL alone; this machine's own network never fetched (the local server is never asked).
    let asked = 0;
    local.on("request", () => asked++);
    const localPort = (local.address() as AddressInfo).port;
    assert.deepEqual(await ask(member, "GET", "/link-preview?url=file%3A%2F%2F%2Fetc%2Fpasswd").then((r) => [r.status, r.json.error]), [400, "an http(s) url is required"]);
    assert.deepEqual(await ask(member, "GET", "/link-preview").then((r) => r.status), 400);
    for (const href of [`http://127.0.0.1:${localPort}/`, `http://localhost:${localPort}/x`, `http://[::ffff:7f00:1]:${localPort}/`, `HTTP://0x7f.1:${localPort}/`]) {
      const r = await ask(member, "GET", `/link-preview?url=${encodeURIComponent(href)}`);
      assert.equal(r.status, 200, href);
      assert.deepEqual(r.json, { kind: "none" }, href);
    }
    assert.equal(asked, 0, "nothing of this machine's network was asked");

    // This station to run tasks only in a workspace, asked by a member's device: its person's lock pinned as pending.
    const person = "ab".repeat(32);
    assert.deepEqual(await ask(member, "POST", "/mode", { mode: "full", person }).then((r) => [r.status, r.json.error]), [400, "mode tasks, with its person's own lock"]);
    assert.equal((await ask(member, "POST", "/mode", { mode: "tasks", person: "AB".repeat(32) })).status, 400, "a lock's hash in lower case alone");
    assert.deepEqual((await ask(member, "POST", "/mode", { mode: "tasks", person })).json, { ok: true });
    const pending = readJson(join(a.data, "mesh", "cloud.json"))?.rig_pending?.w1;
    assert.equal(pending?.owner, "user-kai");
    assert.equal(pending?.person, person);
    assert.equal(typeof pending?.at, "number");
  } finally {
    local.close();
    local.closeAllConnections();
    await station.stop();
  }
});

test("members' updates: settings kept as Node keeps them, a runtime installed and removed the way it was, refusals in their words", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en" });
  // (installed by the installer: <data>/app is the release it runs, so it is updated from here)
  symlinkSync(a.app, join(a.data, "app"));
  // A fake npm the station's PATH finds: it installs DeepSeek Harness into a global prefix and removes it from there.
  const tools = fresh("tools");
  const prefix = fresh("prefix");
  writeFileSync(join(tools, "npm"), `#!/bin/sh
set -e
pkg="${prefix}/lib/node_modules/@deepseek-ai/dsh"
case "$1" in
  install) /bin/mkdir -p "$pkg/bin"; printf '#!/bin/sh\\necho "dsh 1.2.3"\\n' > "$pkg/bin/dsh"; /bin/chmod +x "$pkg/bin/dsh"; /bin/ln -sf "$pkg/bin/dsh" "${tools}/dsh"; echo "==> Installing dsh"; echo "$@" > "${tools}/npm-asked" ;;
  uninstall) /bin/rm -rf "$pkg" "${tools}/dsh"; echo "$@" > "${tools}/npm-asked" ;;
esac
`);
  chmodSync(join(tools, "npm"), 0o755);
  // The registry the station reads the latest from, as npm is told to use (`npm_config_registry`).
  const registry = createServer((req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: req.url?.includes("dsh") ? "1.2.3" : "9.9.9" })));
  await new Promise<void>((r) => registry.listen(0, "127.0.0.1", () => r()));
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys };
  const p = await plane(() => membership);
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, {
    PATH: `${tools}:${binOf("a-reply")}`, FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    npm_config_registry: `http://127.0.0.1:${(registry.address() as AddressInfo).port}`,
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id()));
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "user-kai", email: "kai@example.com" }));
    const ask = async (c: typeof owner, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, "POST", path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const line = (lines: any[], id: string) => lines.find((l) => l.id === id);
    const config = () => JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));

    assert.deepEqual(await ask(member, "/updates/check").then((r) => [r.status, r.json.error]), [403, "Only workspace owners or admins can update the station and runtimes"]);
    const checked = await ask(owner, "/updates/check");
    assert.equal(checked.status, 200, checked.text);
    const st = line(checked.json, "station");
    assert.equal(st.version, "0.1.9400");
    assert.equal(st.channel, "stable");
    assert.equal(st.auto, false);
    assert.equal(st.updatable, true, "installed by the installer, in a workspace");
    const dsh = line(checked.json, "dsh");
    assert.deepEqual([dsh.installed, dsh.latest, dsh.updatable, dsh.state], [false, "1.2.3", true, "idle"], "not installed: npm installs it");
    assert.ok(typeof st.checkedAt === "number");

    // The channel, updating by itself and its wait conditions, kept in config.json as Node keeps them.
    assert.deepEqual(await ask(owner, "/updates/channel", { channel: "nightly" }).then((r) => [r.status, r.json.error]), [400, "channel must be stable or beta"]);
    assert.equal(line((await ask(owner, "/updates/channel", { channel: "beta" })).json, "station").channel, "beta");
    assert.equal(config().updateChannel, "beta");
    assert.deepEqual(await ask(owner, "/updates/auto", { on: "yes" }).then((r) => [r.status, r.json.error]), [400, "on must be true or false"]);
    assert.equal(line((await ask(owner, "/updates/auto", { on: true })).json, "station").auto, true);
    assert.equal(config().autoUpdate, true);
    assert.deepEqual(await ask(owner, "/updates/wait", { wait: "#12" }).then((r) => [r.status, r.json.error]), [400, "wait: string[] or null"]);
    assert.match((await ask(owner, "/updates/wait", { wait: ["soon"] })).json.error, /^invalid wait condition: soon/);
    const waiting = await ask(owner, "/updates/wait", { wait: ["#12", "FB-7"] });
    assert.deepEqual(line(waiting.json, "station").autoWhen, ["#12", "FB-7"]);
    assert.equal(config().autoUpdate, false);
    assert.deepEqual(config().autoUpdateWhen.wait, [{ kind: "pr", value: 12 }, { kind: "fix", value: 7 }]);
    assert.equal(config().autoUpdateWhen.restoreAuto, true);
    await ask(owner, "/updates/wait", { wait: null });
    assert.equal(config().autoUpdateWhen, undefined);
    assert.equal(config().autoUpdate, true, "cleared: updating by itself as it was");

    // Refusals before anything runs.
    assert.deepEqual(await ask(owner, "/updates", { id: "nope" }).then((r) => [r.status, r.json.error]), [400, "No item nope"]);
    assert.deepEqual(await ask(owner, "/updates", { id: "codex", to: "0.1.1" }).then((r) => [r.status, r.json.error]), [400, "Only the station can go back to an earlier release"]);
    assert.equal((await ask(owner, "/updates", { id: "station", to: 5 })).json.error, "to must be a version, such as 0.1.9980");
    assert.equal((await ask(owner, "/updates", { id: "claude", repair: true })).json.error, "This Codex installation cannot be repaired here; check its status again");
    assert.equal((await ask(owner, "/updates/uninstall", { id: "dsh" })).json.error, "DeepSeek Harness isn't installed on this station");

    // A runtime installed by npm, followed to its end, then removed by the same npm from the same prefix.
    assert.equal((await ask(owner, "/updates", { id: "dsh" })).status, 200);
    const installed = await given("installed", async () => {
      const l = line((await ask(owner, "/updates/check")).json, "dsh");
      return l.state !== "updating" ? l : null;
    }, station.err);
    assert.deepEqual([installed.state, installed.installed, installed.version, installed.latest, installed.newer, installed.uninstallable, installed.message], ["idle", true, "1.2.3", "1.2.3", false, true, undefined]);
    assert.equal(readFileSync(join(tools, "npm-asked"), "utf8").trim(), "install -g @deepseek-ai/dsh@latest");
    assert.equal((await ask(owner, "/updates/uninstall", { id: "dsh" })).status, 200);
    const removed = await given("removed", async () => {
      const l = line((await ask(owner, "/updates/check")).json, "dsh");
      return l.state !== "updating" ? l : null;
    }, station.err);
    assert.deepEqual([removed.state, removed.installed, removed.message], ["idle", false, undefined]);
    assert.equal(readFileSync(join(tools, "npm-asked"), "utf8").trim(), `uninstall -g @deepseek-ai/dsh --prefix ${realpathSync(prefix)}`);
  } finally {
    registry.close();
    registry.closeAllConnections();
    await station.stop();
  }
});

test("the archive review is gone: its routes are unknown, an app from before still saves archiving, and host_15m workload flush works end-to-end", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", autoArchiveReviewed: true, automaticDecisions: { completion: { enabled: true, model: "decider-mini" } } });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys };
  const p = await plane(() => membership);
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const station = await launch(a.data, a.app, {
    PATH: `${binOf("a-reply")}:${process.env.PATH ?? ""}`, FAKE_OUT: fresh("out"), FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_TEST_HOST: "1",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);

    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id()));
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "user-kai", email: "kai@example.com" }));
    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. The archive review's routes are gone for everyone, managers too.
    for (const c of [member, owner]) {
      assert.equal((await ask(c, "POST", "/automatic-decisions/refresh")).status, 404);
      assert.equal((await ask(c, "PUT", "/automatic-decisions", { completion: { enabled: false, model: null } })).status, 404);
      assert.equal((await ask(c, "PUT", "/automatic-decisions/policy", { policy: "x", options: [] })).status, 404);
      assert.equal((await ask(c, "POST", "/automatic-decisions/review")).status, 404);
    }

    // 2. A config.json from before (automaticDecisions, autoArchiveReviewed) starts as any other; the overview says no
    // automaticDecisions and archiving's reviewed as false, which apps from before require.
    const ov = await ask(owner, "GET", "/overview");
    assert.equal(ov.status, 200, ov.text);
    assert.equal(ov.json?.automaticDecisions, undefined);
    assert.equal(ov.json?.archiving?.reviewed, false);

    // 3. PUT /archiving as an app from before sends it (`reviewed` with it) saves the days and lets the old mark go.
    const saved = await ask(owner, "PUT", "/archiving", { days: 2, slackDays: 5, reviewed: true });
    assert.equal(saved.status, 200, saved.text);
    const raw = readJson(join(a.data, "config.json"));
    assert.deepEqual([raw.autoArchiveDays, raw.slackArchiveDays, "autoArchiveReviewed" in raw], [2, 5, false]);

    // 4. GET /usage/workload flushes host_15m and returns real host workload buckets.
    const q = 900_000;
    const from = Math.floor(Date.now() / q) * q - q;
    const wl = await ask(owner, "GET", `/usage/workload?from=${from}&to=${from + 2 * q}&stepMs=${q}`);
    assert.equal(wl.status, 200, wl.text);
    assert.ok(Array.isArray(wl.json?.buckets), wl.text);
  } finally {
    await station.stop();
  }
});
