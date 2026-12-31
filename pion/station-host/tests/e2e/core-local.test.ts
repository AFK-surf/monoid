// The app with no account beside a station in no workspace: the real core (core-station-harness.ts `buildCore`) opens
// this device's own space over the station's local door, and a chat written there is answered by the agent on this
// machine. No cloud, no relay and no mesh: the core's origin answers nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { before, test } from "node:test";
import { ask, buildCore, coreAndStation, coreAt, coreSkip } from "./core-station-harness.ts";
import { MAR_WIRE } from "../../../../station/test/mar-wire.ts";
import { binary, binOf, findNamed, fresh, given, launch, readJson, rows, setupRetireHarness, stationDir, type Launched } from "./fault-replica-retire-harness.ts";

const LOCAL = "00000000000000000000000000";
const skip = binary === null ? "no station host built (STILLFAIL_MB_STATION_BIN)" : process.platform === "win32" ? "the core's stdio driver is POSIX's" : false;

setupRetireHarness();
let bin = "";
before(() => { if (!skip) bin = buildCore(); });

/// A machine signed in to Codex in its terminal alone (`auth.json`, and a program saying so), on no profile of the station's.
function signedInHome(): { home: string; bin: string } {
  const home = fresh("home");
  const bin = fresh("codex");
  const part = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const id = `${part({ alg: "none" })}.${part({ email: "lin@example.com", "https://api.openai.com/auth": { chatgpt_plan_type: "plus", chatgpt_account_id: "acct" } })}.x`;
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { id_token: id, access_token: id, refresh_token: "r", account_id: "acct" }, last_refresh: new Date().toISOString() }), { mode: 0o600 });
  fs.writeFileSync(path.join(bin, "codex"), "#!/bin/sh\ncase \"$*\" in \"login status\") echo 'Logged in using ChatGPT' ;; *--version*) echo 'codex-cli 0.150.0' ;; *) exit 1 ;; esac\n", { mode: 0o755 });
  return { home, bin };
}

async function station(real = process.env.LOCAL_REAL_CLAUDE ?? ""): Promise<{ s: ReturnType<typeof stationDir>; up: Launched; door: () => any }> {
  const profile = real
    ? { id: "machine-claude", name: "Claude Code", runtime: "claude", home: "homes/machine-claude", access: { kind: "subscription" }, env: {}, machine: true, workspaces: [LOCAL] }
    : { id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, env: {}, workspaces: [LOCAL] };
  const s = stationDir({ language: "en", profiles: [{ ...profile, models: ["claude-opus-5-5"], model: "claude-opus-5-5" }] });
  fs.writeFileSync(path.join(s.app, "BUILD"), "99999\n");
  const env: Record<string, string> = real
    ? { PATH: process.env.PATH!, HOME: process.env.HOME!, STILLFAIL_ANTHROPIC_API: "https://api.anthropic.com" }
    : { PATH: binOf("r-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a" };
  const up = await launch(s.data, s.app, { ...env, STILLFAIL_LOCAL_ADMIN: "0", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const door = () => readJson(path.join(s.data, "run", "app.json"));
  await given("the local door told", () => door()?.token, up.err);
  return { s, up, door };
}

const localCore = (dir: string) => coreAt(bin, dir, "https://cloud.invalid");

test("a chat written with no account is answered by this machine's agent", { skip, timeout: 120_000 }, async () => {
  const { s, up, door } = await station();
  const dir = fresh("core-data");
  const core = await localCore(dir);
  core.send({ id: 10, subscribe: { topic: "accounts" } });
  await core.shown(10, (v) => Array.isArray(v) && v.length === 0); // nobody signed in
  const opened = await core.call(1, "local.open", { door: door() });
  assert.deepEqual(opened.ok, { open: true }, JSON.stringify(opened));
  await core.shown(10, (v) => v?.length === 1 && v[0].sub === "local"); // this device's own space
  core.send({ id: 11, subscribe: { topic: "workspaces" } });
  await core.shown(11, (v) => v?.[0]?.workspaces?.[0]?.id === LOCAL && v[0].loaded === true); // its one workspace
  const st = `${LOCAL}/${s.id}`;
  core.send({ id: 12, subscribe: { topic: "newChat", scope: LOCAL } });
  await core.shown(12, (v) => v?.station?.station === st && v.runtime === "claude"); // a chat can start on this machine
  const picked = await core.call(20, "newChat.create", { station: st, scope: LOCAL, key: "" });
  assert.ok(picked.ok?.key, JSON.stringify(picked));
  const text = process.env.LOCAL_REAL_CLAUDE ? "Reply with exactly the word: pong" : "the first words";
  const sent = await core.call(21, "chat.send", { station: st, session: picked.ok.key, text });
  assert.ok(!sent.error, JSON.stringify(sent));
  core.send({ id: 13, subscribe: { topic: "chats", scope: LOCAL } });
  const said = () => rows<{ author_kind: string; text: string }>(s.data, "SELECT author_kind, text FROM entries ORDER BY n");
  await given("the agent's answer", () => said().some((e) => e.author_kind === "agent" && (process.env.LOCAL_REAL_CLAUDE ? /pong/i : /r-reply/).test(e.text)), () => `${JSON.stringify(said())}\n${up.err()}`, 90_000);
  await core.shown(13, (v) => /pong|r-reply/i.test(JSON.stringify(v ?? null))); // the answer in the chats' list
  console.log("said", JSON.stringify(said()));
  // Its chats are this device's own, whatever workspace the station joins: never a row with no workspace.
  assert.deepEqual(rows<{ ws: string }>(s.data, "SELECT DISTINCT ws FROM sessions").map((r) => r.ws), [LOCAL]);
  assert.equal(fs.existsSync(path.join(dir, "accounts")), false, "no account is written down for it");
  await up.stop();
  assert.equal(fs.existsSync(path.join(s.data, "run", "app.json")), false, "the door gone with its station");
});

test("the machine's own login is taken up for the app with no account, and its chats go to the workspace they are given to", { skip, timeout: 60_000 }, async () => {
  const { home, bin: codex } = signedInHome();
  const s = stationDir({ language: "en", profiles: [] });
  fs.writeFileSync(path.join(s.app, "BUILD"), "99999\n");
  const up = await launch(s.data, s.app, { PATH: `${codex}:/usr/bin:/bin`, HOME: home, STILLFAIL_LOCAL_ADMIN: "0", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const door = () => readJson(path.join(s.data, "run", "app.json"));
  const config = () => readJson(path.join(s.data, "config.json"));
  await given("the local door told", () => door()?.token, up.err);
  assert.deepEqual(config().profiles, [], "nothing taken up before the app here asks");
  const core = await localCore(fresh("core-data"));
  assert.deepEqual((await core.call(1, "local.open", { door: door() })).ok, { open: true });
  await given("the login taken up", () => config()?.profiles?.length === 1, () => `${JSON.stringify(config())}\n${up.err()}`, 30_000);
  const [p] = config().profiles;
  assert.deepEqual([p.id, p.machine, p.localOnly, config().localLogins], ["machine-codex", true, true, ["codex"]]);
  const kept = await core.call(2, "local.give", { station: `${LOCAL}/${s.id}`, workspace: "01ARZ3NDEKTSV4RRFFQ69G5FAV", email: "lin@example.com", sub: "u1" });
  assert.ok(!kept.error, JSON.stringify(kept));
  assert.deepEqual(config().localTo, { workspace: "01ARZ3NDEKTSV4RRFFQ69G5FAV", email: "lin@example.com", sub: "u1" }, "kept till that workspace asks");
  await up.stop();
});

const script = (dir: string, name: string, text: string) => fs.writeFileSync(path.join(dir, name), text, { mode: 0o755 });
const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o600 }); };

/// Cursor's own command line, signed in in a terminal: what `status` says, and its agent over ACP.
const CURSOR = `#!${process.execPath}
if (process.argv[2] === "status") { console.log("\\n \u2713 Logged in as lin@example.com\\n"); process.exit(0); }
if (!process.argv.includes("acp")) { console.log("2026.12.01"); process.exit(0); }
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let tools, to;
require("node:readline").createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined || !m.method) return;
  if (m.method === "initialize") return say({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, authMethods: [] } });
  if (m.method === "session/new" && !process.argv.includes("--trust")) return say({ id: m.id, error: { code: -32600, message: "Invalid request: Workspace Trust Required" } });
  if (m.method === "session/new") tools = m.params.mcpServers[0];
  if (m.method === "session/new") return say({ id: m.id, result: { sessionId: "s1" } });
  if (m.method !== "session/prompt") return say({ id: m.id, result: {} });
  // (the last: the station's instructions before the message name the attribute too)
  to = [...m.params.prompt.map((b) => b.text || "").join("").matchAll(/thread="([^"]+)"/g)].pop()?.[1] ?? to;
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const h of tools.headers) headers[h.name] = h.value;
  await fetch(tools.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat_post", arguments: { to, title: "A chat", text: "r-reply from cursor", kind: "all_done", done: "replied" } } }) }).then((r) => r.text());
  say({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "posted" } } } });
  say({ id: m.id, result: { stopReason: "end_turn" } });
});
`;

test("Cursor signed in in a terminal answers with no account and nothing pressed", { skip, timeout: 120_000 }, async () => {
  const home = fresh("home"), cli = fresh("cli");
  script(cli, "cursor-agent", CURSOR);
  const s = stationDir({ language: "en", profiles: [] });
  fs.writeFileSync(path.join(s.app, "BUILD"), "99999\n");
  const up = await launch(s.data, s.app, { PATH: `${cli}:/usr/bin:/bin`, HOME: home, STILLFAIL_LOCAL_ADMIN: "0", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const door = () => readJson(path.join(s.data, "run", "app.json"));
  const config = () => readJson(path.join(s.data, "config.json"));
  await given("the local door told", () => door()?.token, up.err);
  const core = await localCore(fresh("core-data"));
  assert.deepEqual((await core.call(1, "local.open", { door: door() })).ok, { open: true });
  await given("the login taken up", () => config()?.profiles?.length === 1, () => `${JSON.stringify(config())}\n${up.err()}`, 40_000);
  const [p] = config().profiles;
  assert.deepEqual([p.id, p.name, p.runtime, p.acp.command, p.localOnly], ["machine-cursor", "Cursor", "acp", "cursor-agent", true]);
  const st = `${LOCAL}/${s.id}`;
  core.send({ id: 12, subscribe: { topic: "newChat", scope: LOCAL } });
  await core.shown(12, (v) => v?.station?.station === st && v.runtime === "acp");
  const picked = await core.call(20, "newChat.create", { station: st, scope: LOCAL, key: "" });
  assert.ok(picked.ok?.key, JSON.stringify(picked));
  assert.ok(!(await core.call(21, "chat.send", { station: st, session: picked.ok.key, text: "the first words" })).error);
  const said = () => rows<{ author_kind: string; text: string }>(s.data, "SELECT author_kind, text FROM entries ORDER BY n");
  await given("the agent's answer", () => said().some((e) => e.author_kind === "agent" && /r-reply/.test(e.text)), () => `${JSON.stringify(said())}\n${up.err()}`, 60_000);
  await up.stop();
});

/// Codex as a terminal with a provider of its own runs it: no sign-in, `status` says so, and its app-server says what it
/// was given in `out`.
const KEYED_CODEX = `#!${process.execPath}
if (process.argv.includes("status")) { console.log("Not logged in"); process.exit(1); }
if (!process.argv.includes("app-server")) { console.log("codex-cli 0.150.0"); process.exit(0); }
const seen = {};
for (const k of ["GW_KEY", "STILLFAIL_TERMINAL_HEADER_0", "CODEX_HOME"]) seen[k] = process.env[k] ?? "";
require("node:fs").writeFileSync(process.env.HOME + "/seen.json", JSON.stringify({ args: process.argv.slice(2), env: seen }));
setTimeout(() => process.exit(1), 500);
`;

test("a key set up in a terminal is used with nothing asked, told to the process it starts alone", { skip, timeout: 120_000 }, async () => {
  const home = fresh("home"), cli = fresh("cli");
  script(cli, "codex", KEYED_CODEX);
  put(path.join(home, ".codex", "config.toml"), 'model = "gw-model"\nmodel_provider = "gw"\n[model_providers.gw]\nname = "GW"\nbase_url = "http://127.0.0.1:9/v1"\nenv_key = "GW_KEY"\nhttp_headers = { "X-Team" = "fixture-team" }\n');
  // (exported by the shell's own start file, as a terminal has it; the station was started from no terminal)
  put(path.join(home, ".profile"), "export GW_KEY=fixture-gw-key\n");
  const s = stationDir({ language: "en", profiles: [] });
  fs.writeFileSync(path.join(s.app, "BUILD"), "99999\n");
  const up = await launch(s.data, s.app, { PATH: `${cli}:/usr/bin:/bin`, HOME: home, SHELL: "/bin/sh", STILLFAIL_LOCAL_ADMIN: "0", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const door = () => readJson(path.join(s.data, "run", "app.json"));
  const config = () => readJson(path.join(s.data, "config.json"));
  await given("the local door told", () => door()?.token, up.err);
  const core = await localCore(fresh("core-data"));
  assert.deepEqual((await core.call(1, "local.open", { door: door() })).ok, { open: true });
  await given("the key taken up", () => config()?.profiles?.length === 1, () => `${JSON.stringify(config())}\n${up.err()}`, 40_000);
  const [p] = config().profiles;
  assert.deepEqual([p.id, p.access, p.machine, p.localOnly], ["machine-codex", { kind: "env" }, true, true]);
  const st = `${LOCAL}/${s.id}`;
  // The page of this device's own space is told each agent's standing, as the station says it, by the real core.
  core.send({ id: 11, subscribe: { topic: "stationPart", scope: LOCAL, station: st, part: "machineLogins" } });
  await core.shown(11, (v) => v?.some?.((l: any) => l.runtime === "codex" && l.installed === true && l.loggedIn === true && l.keyed === true));
  core.send({ id: 12, subscribe: { topic: "newChat", scope: LOCAL } });
  await core.shown(12, (v) => v?.station?.station === st && v.runtime === "codex");
  const picked = await core.call(20, "newChat.create", { station: st, scope: LOCAL, key: "" });
  assert.ok(picked.ok?.key, JSON.stringify(picked));
  assert.ok(!(await core.call(21, "chat.send", { station: st, session: picked.ok.key, text: "the first words" })).error);
  const seen = () => readJson(path.join(home, "seen.json"));
  await given("its process started", () => seen()?.env, up.err, 60_000);
  assert.deepEqual([seen().env.GW_KEY, seen().env.STILLFAIL_TERMINAL_HEADER_0], ["fixture-gw-key", "fixture-team"]);
  assert.ok(seen().args.includes('model_provider="gw"') && seen().args.includes('model_providers.gw.base_url="http://127.0.0.1:9/v1"'), JSON.stringify(seen().args));
  assert.ok(!JSON.stringify(seen().args).includes("fixture-"), "a secret on its command line");
  await up.stop();
  // Read, never copied: no file of the station's holds either.
  const holding: string[] = [];
  const look = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const at = path.join(dir, e.name);
      if (e.isDirectory()) look(at);
      else if (e.isFile() && /fixture-(gw-key|team)/.test(fs.readFileSync(at, "latin1"))) holding.push(at);
    }
  };
  look(s.data);
  assert.deepEqual(holding, [], "kept by the station");
});

/// The station's own agent as its releases carry it (`STILLFAIL_MAR_BIN`), else what it says on the wire, answering in
/// the chat it was asked in.
function marOf(): string {
  if (process.env.STILLFAIL_MAR_BIN) return process.env.STILLFAIL_MAR_BIN;
  const at = path.join(fresh("mar"), "mar");
  const act = `async function act(_runtime, url, token, text) {
  const to = [...String(text).matchAll(/thread=\\\\?"([^"\\\\]+)\\\\?"/g)].pop()[1];
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat_post", arguments: { to, title: "A chat", text: "r-reply", kind: "all_done", done: "replied" } } });
  await new Promise((done) => require("node:http").request({ ...(url.unix_sock ? { socketPath: url.unix_sock } : { hostname: new URL(url).hostname, port: new URL(url).port }), path: "/mcp", method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token, "content-length": Buffer.byteLength(body) } }, (r) => { r.resume(); r.on("end", done); }).end(body));
}
`;
  script(path.dirname(at), "mar", `#!${process.execPath}\n${act}${MAR_WIRE}`);
  return at;
}

test("a key added on a machine with no agent answers on the station's own, nothing installed", { skip, timeout: 120_000 }, async () => {
  const asked: { url: string; auth: string }[] = [];
  let turns = 0;
  const api = http.createServer(async (q, r) => {
    let body = "";
    for await (const part of q) body += part;
    asked.push({ url: `${q.method} ${q.url}`, auth: String(q.headers.authorization ?? "") });
    if (q.method === "GET") return void r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "gw-model" }] }));
    const to = [...body.matchAll(/thread=\\?"(CHAT\/[0-9.]+)\\?"/g)].pop()?.[1];
    const output = to && turns++ === 0
      ? [{ type: "function_call", name: "call", call_id: "c1", arguments: JSON.stringify({ tool: "stillfail.chat_post", action: "Answer", arguments: { to, title: "A chat", text: "r-reply", kind: "all_done", done: "replied" }, wait: 60 }) }]
      : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done", annotations: [] }] }];
    r.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify({ type: "response.completed", response: { id: "r", output, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
  });
  await new Promise<void>((ok) => api.listen(0, "127.0.0.1", ok));
  try {
    const s = stationDir({ language: "en", profiles: [] });
    fs.writeFileSync(path.join(s.app, "BUILD"), "99999\n");
    const up = await launch(s.data, s.app, { PATH: "/usr/bin:/bin", HOME: fresh("home"), STILLFAIL_MAR_BIN: marOf(), STILLFAIL_LOCAL_ADMIN: "0", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    const door = () => readJson(path.join(s.data, "run", "app.json"));
    await given("the local door told", () => door()?.token, up.err);
    const core = await localCore(fresh("core-data"));
    assert.deepEqual((await core.call(1, "local.open", { door: door() })).ok, { open: true });
    const st = `${LOCAL}/${s.id}`;
    core.send({ id: 12, subscribe: { topic: "newChat", scope: LOCAL } });
    await core.shown(12, (v) => v?.station?.station === st && v.blocked === "profile"); // nothing to run on yet
    // The form as the page fills it in: a provider, what is typed, its one press.
    const at = { station: st, form: "f" };
    const endpoint = `http://127.0.0.1:${(api.address() as { port: number }).port}/v1`;
    assert.ok(!(await core.call(2, "profile.flow.open", { ...at, input: {} })).error);
    for (const [i, input] of [{ provider: "custom" }, { endpoint }, { protocol: "responses" }, { key: "fixture-key" }].entries())
      assert.ok(!(await core.call(3 + i, "profile.flow.edit", { ...at, input })).error, JSON.stringify(input));
    core.send({ id: 11, subscribe: { topic: "profileFlow", ...at } });
    await core.shown(11, (v) => v?.canSubmit === true && /Monoid Agent Runtime/.test(v.usesLine) && !/Codex|Claude Code/.test(v.usesLine));
    const added = await core.call(9, "profile.flow.submit", { ...at, input: {} });
    assert.ok(added.ok?.id, JSON.stringify(added));
    await core.shown(12, (v) => v?.runtime === "mar" && !v.blocked && !v.problem); // the new chat can start, on the station's own
    const picked = await core.call(20, "newChat.create", { station: st, scope: LOCAL, key: "" });
    assert.ok(picked.ok?.key, JSON.stringify(picked));
    assert.ok(!(await core.call(21, "chat.send", { station: st, session: picked.ok.key, text: "the first words" })).error);
    const said = () => rows<{ author_kind: string; text: string }>(s.data, "SELECT author_kind, text FROM entries ORDER BY n");
    await given("the agent's answer", () => said().some((e) => e.author_kind === "agent" && e.text === "r-reply"), () => `${JSON.stringify(said())}\n${JSON.stringify(asked)}\n${up.err()}`, 60_000);
    assert.ok(asked.length > 0 && asked.every((q) => q.auth === "Bearer fixture-key"), JSON.stringify(asked));
    assert.equal(fs.existsSync(path.join(s.data, "node")), false, "something was installed");
    await up.stop();
  } finally {
    api.close();
  }
});

test("every other login a terminal made is taken up, each home on the machine's own", { skip, timeout: 120_000 }, async () => {
  const home = fresh("home"), cli = fresh("cli");
  for (const name of ["grok", "devin", "agy", "copilot"]) script(cli, name, "#!/bin/sh\necho 1.0.0\n");
  script(cli, "kiro-cli", `#!/bin/sh\ncase "$1" in whoami) echo '{"email":"lin@example.com"}' ;; *) echo 1.0.0 ;; esac\n`);
  const kiro = process.platform === "darwin" ? path.join(home, "Library", "Application Support", "kiro-cli") : path.join(home, ".local", "share", "kiro-cli");
  const agy = JSON.stringify({ token: { access_token: "a", refresh_token: "r" }, auth_method: "consumer" });
  put(path.join(home, ".grok", "auth.json"), JSON.stringify({ "https://auth.x.ai::c": { key: "k", email: "lin@example.com" } }));
  put(path.join(home, ".local", "share", "devin", "credentials.toml"), 'windsurf_api_key = "fixture-key"\n');
  put(path.join(kiro, "data.sqlite3"), "");
  put(path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), agy);
  put(path.join(home, ".copilot", "config.json"), '// made by copilot\n{"loggedInUsers":[{"host":"https://github.com","login":"lin"}]}');
  const s = stationDir({ language: "en", profiles: [] });
  fs.writeFileSync(path.join(s.app, "BUILD"), "99999\n");
  const up = await launch(s.data, s.app, { PATH: `${cli}:/usr/bin:/bin`, HOME: home, STILLFAIL_LOCAL_ADMIN: "0", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const door = () => readJson(path.join(s.data, "run", "app.json"));
  const config = () => readJson(path.join(s.data, "config.json"));
  await given("the local door told", () => door()?.token, up.err);
  const core = await localCore(fresh("core-data"));
  assert.deepEqual((await core.call(1, "local.open", { door: door() })).ok, { open: true });
  await given("the logins taken up", () => config()?.profiles?.length === 4, () => `${JSON.stringify(config())}\n${up.err()}`, 60_000);
  assert.deepEqual([...config().localLogins].sort(), ["agy", "devin", "grok", "kiro"]);
  assert.equal(config().profiles.some((p: any) => p.id === "machine-copilot"), false, "Copilot terminal login is not adopted over ACP");
  assert.ok(config().profiles.every((p: any) => p.localOnly === true), "this machine's own chats' alone");
  const at = (id: string, ...rest: string[]) => path.join(s.data, "homes", id, ...rest);
  await given("the homes made", () => fs.existsSync(at("machine-agy", "agy", ".gemini", "antigravity-cli", "antigravity-oauth-token")), up.err);
  assert.equal(fs.readlinkSync(at("machine-devin", "devin", "data", "devin")), path.join(home, ".local", "share", "devin"));
  assert.equal(fs.readlinkSync(at("machine-kiro", "kiro", "data", "kiro-cli")), kiro);
  const copy = at("machine-agy", "agy", ".gemini", "antigravity-cli", "antigravity-oauth-token");
  assert.equal(fs.readFileSync(copy, "utf8"), agy);
  assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
  await up.stop();
});

test("what is said at this machine is no member's of the workspace its station is in, by list or by name", { skip: skip || coreSkip, timeout: 120_000 }, async () => {
  const w = await coreAndStation(bin);
  const door = () => readJson(path.join(w.data, "run", "app.json"));
  await given("the local door told", () => door()?.token, w.station.err);
  const own = await localCore(fresh("own-data"));
  assert.deepEqual((await own.call(1, "local.open", { door: door() })).ok, { open: true });
  const st = `${LOCAL}/${w.id}`;
  own.send({ id: 12, subscribe: { topic: "newChat", scope: LOCAL } });
  await own.shown(12, (v) => v?.station?.station === st && v.runtime === "claude"); // a chat can start on this machine
  const picked = await own.call(20, "newChat.create", { station: st, scope: LOCAL, key: "" });
  assert.ok(picked.ok?.key, JSON.stringify(picked));
  assert.ok(!(await own.call(21, "chat.send", { station: st, session: picked.ok.key, text: "mine alone" })).error);
  own.send({ id: 13, subscribe: { topic: "chats", scope: LOCAL } });
  await own.shown(13, (v) => /r-reply/i.test(JSON.stringify(v ?? null))); // its own person reads it
  const [chat] = rows<{ thread: number; session: string }>(w.data, "SELECT ts.thread AS thread, s.key AS session FROM sessions s JOIN thread_sessions ts ON ts.session = s.key");
  // (an owner of the workspace, over the mesh as any device of a member's comes)
  for (const at of ["/threads", "/chats", "/sessions", "/overview"]) {
    const list = await ask(w.door, "GET", at);
    assert.equal(list.status, 200, `${at}: ${list.text.slice(0, 200)}`);
    assert.ok(!list.text.includes("mine alone") && !list.text.includes(chat.session), `${at} tells it`);
  }
  for (const at of [`/threads/${chat.thread}`, `/threads/${chat.thread}/entries`, `/sessions/${encodeURIComponent(chat.session)}`]) {
    const one = await ask(w.door, "GET", at);
    assert.equal(one.status, 404, `${at}: ${one.status} ${one.text.slice(0, 200)}`);
    assert.ok(!one.text.includes("mine alone"));
  }
  assert.ok((await ask(w.door, "POST", `/threads/${chat.thread}/messages`, { text: "hello" })).status >= 400, "written into");
  assert.equal(rows<{ n: number }>(w.data, `SELECT count(*) AS n FROM entries WHERE text = 'hello'`)[0].n, 0);
  assert.equal(rows<{ ws: string }>(w.data, "SELECT ws FROM sessions")[0].ws, LOCAL);
});

/// Lines of Claude Code's own record, an entry each: `alder 0`, `alder 1`, ….
const recorded = (word: string, n: number) => Array.from({ length: n }, (_, i) => `${JSON.stringify({ uuid: `${word}-${i}`, type: "user", timestamp: "2026-11-30T23:50:00.000Z", message: { role: "user", content: `${word} ${i}` } })}\n`).join("");

// A page open before its agent's record has an entry fills as it comes. A runtime may write that record anew (Grok Build
// does as it compacts): what the station tells the core by, the summary's `transcriptAnew`, is held here between the two.
test("the execution history shows an agent's record as it is: begun after its page, and written anew", { skip, timeout: 60_000 }, async () => {
  const { s, up, door } = await station();
  const coreDir = fresh("core-data");
  const core = await localCore(coreDir);
  assert.deepEqual((await core.call(1, "local.open", { door: door() })).ok, { open: true });
  const st = `${LOCAL}/${s.id}`;
  core.send({ id: 12, subscribe: { topic: "newChat", scope: LOCAL } });
  await core.shown(12, (v) => v?.station?.station === st && v.runtime === "claude");
  const picked = await core.call(20, "newChat.create", { station: st, scope: LOCAL, key: "" });
  assert.ok(picked.ok?.key, JSON.stringify(picked));
  // Subscribe to `chats` (pushed over SSE without watching the transcript) to wait on each turn's completion.
  core.send({ id: 13, subscribe: { topic: "chats", scope: LOCAL } });
  let asked = 20;
  let turns = 0;
  const turn = async (session: string) => {
    const want = ++turns;
    const sent = await core.call(++asked, "chat.send", { station: st, session, text: `words ${asked}` });
    assert.ok(!sent.error, JSON.stringify(sent));
    await core.shown(13, (v) => {
      const items = Array.isArray(v?.days) ? v.days.flatMap((d: any) => d?.items ?? []) : [];
      const row = items.find((it: any) => it?.session === session || it?.clientKey === session || (session.startsWith("new:") && String(it?.session ?? "").startsWith("chat:")));
      return Boolean(row && (row.last?.seq ?? 0) >= want * 2 && row.state !== "run");
    });
  };
  await turn(picked.ok.key);
  const [chat] = rows<{ key: string; id: string; at: string }>(s.data, "SELECT key, runtime_session_id AS id, coalesce(cwd, workspace) AS at FROM sessions");
  // (where Claude Code itself keeps it: its project's folder is named by where it runs, the fake's is not)
  const projects = path.dirname(path.dirname(findNamed(path.join(s.data, "homes"), `${chat.id}.jsonl`)[0]!));
  const record = path.join(projects, chat.at.replace(/[^A-Za-z0-9]/g, "-"), `${chat.id}.jsonl`);
  const show = (id: number) => core.send({ id, subscribe: { topic: "history", station: st, key: chat.key } });
  const itemTexts = (items: any[]): string[] => {
    const out: string[] = [];
    for (const it of Array.isArray(items) ? items : []) {
      const c = it?.body?.content;
      if (typeof c?.text === "string") out.push(c.text.trim());
      else {
        if (typeof c?.note === "string" && c.note.trim() !== "") out.push(c.note.trim());
        if (Array.isArray(c?.messages)) for (const m of c.messages) out.push(String(m?.text ?? "").trim());
        if (Array.isArray(c?.tasks)) for (const t of c.tasks) out.push(String(t?.text ?? "").trim());
      }
    }
    return out;
  };
  /// Until the execution history has exactly `n` ordered entries of `word` (no duplicates, no other writing).
  const shown = (id: number, word: string, n: number) =>
    core.shown(id, (v) => {
      const got = itemTexts(v?.items);
      const want = Array.from({ length: n }, (_, i) => `${word} ${i}`);
      return got.length === want.length && got.every((x, i) => x === want[i]);
    });
  show(30);
  await core.shown(30, (v) => v?.loaded === true && v.items.length === 0);
  put(record, recorded("alder", 5));
  await turn(chat.key);
  await shown(30, "alder", 5);
  // Longer than it was, its page open.
  put(record, recorded("birch", 9));
  await turn(chat.key);
  await shown(30, "birch", 9);
  const birchAnew = rows<{ anew: number }>(s.data, "SELECT anew FROM transcript_lengths")[0]?.anew ?? 0;
  assert.ok(birchAnew > 0, `expected birch anew > 0, got ${birchAnew}`);
  // Shorter, its page opened after the station recorded the shorter rewrite and the core received its summary.
  core.send({ id: 30, unsubscribe: true });
  put(record, recorded("cedar", 3));
  await turn(chat.key);
  const cedarAnew = await given("station recorded cedar rewrite", () => {
    const r = rows<{ n: number; anew: number }>(s.data, "SELECT n, anew FROM transcript_lengths")[0];
    return r && r.n === 3 && r.anew > birchAnew ? r.anew : null;
  }, up.err);
  // One more turn after the station committed `(3, cedarAnew)` guarantees the SSE summary carrying `cedarAnew`
  // has been delivered to and consumed by the core while `history` is still unsubscribed.
  await turn(chat.key);
  show(31);
  await shown(31, "cedar", 3);
  const coreExited = new Promise<void>((resolve) => {
    if (core.proc.exitCode !== null || core.proc.signalCode !== null) resolve();
    else core.proc.once("exit", () => resolve());
  });
  core.proc.kill();
  await coreExited;
  const dbFile = findNamed(coreDir, "account-local.db")[0];
  assert.ok(dbFile, `expected account-local.db in ${coreDir}`);
  const cdb = new DatabaseSync(dbFile, { open: true, readOnly: true });
  try {
    const row = cdb.prepare("SELECT summary FROM session WHERE station = ? AND key = ?").get(st, chat.key) as { summary?: string } | undefined;
    const sum = row?.summary ? JSON.parse(row.summary) : null;
    assert.equal(sum?.transcriptLength, 3);
    assert.equal(sum?.transcriptAnew, cedarAnew);
  } finally {
    cdb.close();
  }
  await up.stop();
});

// Its person let someone into the workspace they were alone in, and took the station the app carries out of it first: its
// chats there are this machine's own again, and so are its accounts.
test("the app's own station taken out of a workspace brings its chats back to this machine", { skip, timeout: 120_000 }, async () => {
  const { s, up, door } = await station();
  const dir = fresh("core-data");
  const core = await localCore(dir);
  assert.deepEqual((await core.call(1, "local.open", { door: door() })).ok, { open: true });
  const st = `${LOCAL}/${s.id}`;
  core.send({ id: 12, subscribe: { topic: "newChat", scope: LOCAL } });
  await core.shown(12, (v) => v?.station?.station === st && v.runtime === "claude");
  const picked = await core.call(20, "newChat.create", { station: st, scope: LOCAL, key: "" });
  assert.ok(!(await core.call(21, "chat.send", { station: st, session: picked.ok.key, text: "mine alone" })).error);
  core.send({ id: 13, subscribe: { topic: "chats", scope: LOCAL } });
  await core.shown(13, (v) => /r-reply/i.test(JSON.stringify(v ?? null)));
  await up.stop();
  core.proc.kill();
  // (as the station keeps them once given to the workspace, and as the cloud's word of its removal leaves it)
  const W = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const db = new DatabaseSync(path.join(s.data, "stillfail.db"));
  db.exec("UPDATE sessions SET ws = NULL; UPDATE entries SET author = 'lin@example.com' WHERE author_kind = 'person'");
  db.close();
  fs.mkdirSync(path.join(s.data, "mesh"), { recursive: true });
  fs.writeFileSync(path.join(s.data, "mesh", "cloud.json"), JSON.stringify({ workspace: W, workspace_name: "Lin", station: s.id, name: "mac", origin: "https://cloud.invalid", peers: [], grant_keys: [], relay_url: "", relay_urls: [], revocations: [], removed_at: 1700000000 }));
  const config = () => readJson(path.join(s.data, "config.json"));
  fs.writeFileSync(path.join(s.data, "config.json"), JSON.stringify({ ...config(), localOwner: { workspace: W, email: "lin@example.com", sub: "u1" }, profiles: config().profiles.map((p: object) => ({ ...p, workspaces: undefined })) }));
  const app = path.join(s.data, "bundled", "99999", "stillfail");
  fs.mkdirSync(path.dirname(app), { recursive: true });
  fs.cpSync(s.app, app, { recursive: true });
  const again = await launch(s.data, app, { PATH: binOf("r-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_LOCAL_ADMIN: "0", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  await given("the local door told", () => door()?.token, again.err);
  const next = await localCore(fresh("core-data"));
  assert.deepEqual((await next.call(1, "local.open", { door: door(), back: true })).ok, { open: true });
  next.send({ id: 13, subscribe: { topic: "chats", scope: LOCAL } });
  await next.shown(13, (v) => /r-reply/i.test(JSON.stringify(v ?? null)));
  assert.deepEqual(rows<{ ws: string }>(s.data, "SELECT DISTINCT ws FROM sessions").map((r) => r.ws), [LOCAL]);
  assert.deepEqual(rows<{ author: string }>(s.data, "SELECT DISTINCT author FROM entries WHERE author_kind = 'person'").map((r) => r.author), ["local"]);
  assert.deepEqual(config().profiles.map((p: any) => p.localOnly), [true]);
  assert.equal(config().localOwner ?? null, null);
  assert.deepEqual(config().localLeft, [W], "settled once, for the processes after too");
  next.send({ id: 14, subscribe: { topic: "stations", scope: LOCAL } });
  await next.shown(14, (v) => v?.[0]?.overview?.features?.includes("appCarried"));
  await again.stop();
});
