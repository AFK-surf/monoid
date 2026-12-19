import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, chmodSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, watch, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { after, describe, test } from "node:test";
import { AGY_SKILL_BUDGET, AGY_STALL_MS, AgyUnreached, agyUnreached, agyUnopenedLines, AGY_STOP_COMMAND, AGY_STOP_HOOK, AGY_TERMINAL_NOTICE_GRACE_MS, agyExperimentsFailed, agyLogFile, agySkillBytes, agySkills, agySkillsFitted, agyWithOmittedSkills, refreshAgySkillLinks, AGY_CATALOG_RETRY_MS, AGY_FILE_TOKENS, AGY_TOOL_BUDGET, AGY_TOOL_CEILING, AGY_TOOL_WRAP, AgyDriver, AgyNoCatalog, AgyNoExperiments, SESSIONS, AGY_BRING_TRIES, agyAccountFile, agyBringIn, agyHasCustomUpstreamEnv, agyIsConsumerToken, agyRunnerIsProxied, agyVersionSupportsProxy, agyRebase, agyRebased, agyLentFile, agyPlan, agyPlanIn, agyRenew, agySessionPlan, agyTakeBack, agyTokenReady, agyKeychain, goKeyringValue, isUnixSocketListening, probeAgyProxyVersion, readLinuxAgyKeyring, agyBaseModel, agyCatalog, agyConversations, agyEnv, agyHome, agyToken, agyVariant, classifyFailure, geminiDir, noticeFailure, readBoundedRegularFile, type AgyVersionProbeChild } from "../src/agents/agy.ts";
import { stationPionBinary } from "../src/read/mb-reader.ts";
import { mcpSocket, mcpUnixUrl, openAgentsDoor } from "../src/tools/http.ts";
import { REPO_RULES_HOOK } from "../src/agents/repo-rules.ts";
import { ACP_PROXY_MAX_REARMS, ACP_STALL_MS, MCP_SCOPE_HEADER, splitMcpServers } from "../src/agents/acp.ts";
import { STOP_GRACE_MS } from "../src/agents/own-process.ts";
import type { OpenOptions, RuntimeEvent } from "../src/agents/runtime.ts";
import { allLeft } from "../src/agents/runner.ts";
import { runnerId } from "../src/agents/process.ts";
import { billedPerUse, profileRuntimes, vertexKeyFile } from "../src/agents/profiles.ts";
import { Accounts, accountEmailSoon } from "../src/accounts/index.ts";
import { uncheckOutdated } from "../src/accounts/models.ts";
import { accessKinds, checkProfile, loginCommand } from "../src/accounts/profiles.ts";
import { LoginManager, type LoginState, agyCallbackCode } from "../src/accounts/login.ts";
import { fakeBrowser } from "./accounts-fakes.ts";
import { checkQuota } from "../src/accounts/quota.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { readAgentEnvFrom } from "../src/ops/agent-env.ts";
import { Accounts as SessionAccounts } from "../src/sessions/accounts.ts";
import { urgency } from "../src/sessions/pool.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Store } from "../src/store/store.ts";
import { tr } from "../src/ops/i18n.ts";
import { platform } from "../src/platform/index.ts";
import { transcriptPath, readTimeline, isPosting } from "./reference/transcript.ts";
import { callsOf } from "./usage-counter-reference.ts";
import { CHAT_CREATE } from "../src/tools/chat.ts";
import { failureOf, ModelUnsupportedError } from "../src/agents/runtime.ts";
import { hearLines } from "../src/ops/log.ts";
import { cannotStartWords, isNonSessionOpenError } from "../src/sessions/actor.ts";
import { settle, testClock } from "./hub-fakes.ts";
import { CORE, HIDDEN, INDIRECT, McpEndpoint } from "../src/tools/mcp.ts";
import { stationTools } from "./station-tools.ts";

import { closed, data, drivers, ended, fake, fifoClosed, heardDelta, openings, rpc, setup, until, wentDeaf } from "./_agy-helpers.ts";

describe("agy parallel 1", { concurrency: 4 }, () => {
test("a Gemini key runs the Antigravity CLI in its profile's files, with the station's tools and instructions", async () => {
  const { options, events, driver, dump } = setup();
  const session = await driver.open({ ...options, model: "gemini-3.1-pro" }, (e) => events.push(e));
  const started = JSON.parse(readFileSync(dump, "utf8").trim().split("\n")[0]!);
  assert.deepEqual(started.args, ["acp", "--gemini-dir", geminiDir(options.profile.home), "--dangerously-skip-permissions", "--disable-telemetry"]);
  assert.equal(started.key, "gemini-key");
  assert.equal(started.updates, "true", "agy takes only \"true\" to keep its updater off");
  const opened = rpc(dump).find((m) => m.method === "session/new").params;
  assert.equal(opened.mcpServers[0].headers[0].value, "Bearer test-token");
  assert.equal(opened._meta.antigravity.systemPrompt.append, "Use chat_post to answer.");
  assert.equal(rpc(dump).find((m) => m.method === "session/set_model").params.modelId, "gemini-3.1-pro");
  await session.prompt("hello");
  await until(() => ended(events).length === 1);
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "completed" } });
  // What the person said goes as it is: the instructions are the system prompt's.
  assert.equal(rpc(dump).find((m) => m.method === "session/prompt").params.prompt[0].text, "hello");
  const path = transcriptPath("agy", options.profile.home, session.id());
  assert.ok(path);
  const lines = readFileSync(path, "utf8").trim().split("\n").map((s) => JSON.parse(s));
  assert.equal(lines.find((m) => m.type === "assistant").text, "first hello");
  assert.equal(lines.find((m) => m.type === "tool").result, "file contents");
  // The station's tool named as the others name it, from the title the CLI gives an MCP tool's call.
  assert.ok(isPosting(lines.filter((m) => m.type === "tool").at(-1).name));
  assert.ok(readTimeline("agy", path).length > 0);
  // The turn's counts, input apart from the cache's, thoughts with the output; the context it ended with.
  const calls = callsOf("agy", readFileSync(path, "utf8"), false, { model: null, codexId: null });
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0]!.input, calls[0]!.cacheRead, calls[0]!.output, calls[0]!.model, calls[0]!.context, calls[0]!.window], [1200, 200, 300, "gemini-3.1-pro", 5000, 1048576]);
  const id = session.id();
  await session.dispose();
  events.length = 0;
  const resumed = await driver.open({ ...options, resume: id }, (e) => events.push(e));
  assert.equal(resumed.id(), id);
  assert.equal(events.length, 0);
  assert.equal(rpc(dump).filter((m) => m.method === "session/load").at(-1).params._meta.antigravity.systemPrompt.append, "Use chat_post to answer.");
  await resumed.prompt("again");
  await until(() => ended(events).length === 1);
  assert.doesNotMatch(readFileSync(path, "utf8"), /past replay/);
  await resumed.dispose();
});

test("each third-party server an Antigravity session is given is its own MCP server beside stillfail, on session/new and session/load alike", async () => {
  const { options, events, driver, dump } = setup();
  const servers = ["cft=cft", "github", "a b=open loop@st1", "cft=other"];
  const session = await driver.open({ ...options, mcpServers: servers }, (e) => events.push(e));
  const auth = [{ name: "Authorization", value: "Bearer test-token" }];
  const want = [
    { type: "http", name: "stillfail", url: "http://127.0.0.1:12345/mcp/core", headers: auth },
    { type: "http", name: "sf-cft", url: "http://127.0.0.1:12345/mcp/x/cft%3Dcft", headers: auth },
    { type: "http", name: "sf-github", url: "http://127.0.0.1:12345/mcp/x/github", headers: auth },
    { type: "http", name: "sf-a b", url: "http://127.0.0.1:12345/mcp/x/a%20b%3Dopen%20loop%40st1", headers: auth },
  ];
  assert.deepEqual(rpc(dump).find((m) => m.method === "session/new").params.mcpServers, want);
  const id = session.id();
  await session.dispose();
  const resumed = await driver.open({ ...options, mcpServers: servers, resume: id }, (e) => events.push(e));
  assert.deepEqual(rpc(dump).filter((m) => m.method === "session/load").at(-1).params.mcpServers, want);
  await resumed.dispose();
  // A session given no local tools mounts no server but the station's own.
  const bare = await driver.open({ ...options, mcpServers: servers, noLocalTools: true }, (e) => events.push(e));
  assert.deepEqual(rpc(dump).filter((m) => m.method === "session/new").at(-1).params.mcpServers, [want[0]]);
  await bare.dispose();
});

test("over unix:// every mount keeps the socket's URL and names its scope in X-Stillfail-Mcp-Scope", () => {
  const url = "unix:///data/run/mcp.sock";
  const got = splitMcpServers(url, "tok", ["cft=cft", "a b@st1"]);
  const auth = { name: "Authorization", value: "Bearer tok" };
  assert.deepEqual(got, [
    { type: "http", name: "stillfail", url, headers: [auth, { name: MCP_SCOPE_HEADER, value: "core" }] },
    { type: "http", name: "sf-cft", url, headers: [auth, { name: MCP_SCOPE_HEADER, value: "x:cft%3Dcft" }] },
    { type: "http", name: "sf-a b", url, headers: [auth, { name: MCP_SCOPE_HEADER, value: "x:a%20b%40st1" }] },
  ]);
  assert.ok(got.every((m) => m.url.startsWith("unix://")), "no mount falls back to HTTP");
  // (an address already at `/mcp/core` is the same door)
  assert.equal(splitMcpServers("http://127.0.0.1:1/mcp/core", "tok", [])[0].url, "http://127.0.0.1:1/mcp/core");
});

test("a conversation the station kept but its CLI does not is not taken up: failed before anything starts, so the session goes on afresh; one another home of the station keeps is brought in and taken up", async () => {
  const { options, events, driver, dump } = setup({}, { homes: true });
  const session = await driver.open(options, (e) => events.push(e));
  await session.prompt("hello");
  await until(() => ended(events).length === 1);
  const id = session.id();
  await session.dispose();
  // A chat moved here with the station's transcript alone (2026-11-16): its CLI's conversation is under the id of the
  // profile it ran on there, a home beside this one; this profile's own store has none of it.
  const cli = (home: string) => join(geminiDir(home), "antigravity-cli");
  const own = join(agyConversations(options.profile.home), `${id}.db`);
  const db = readFileSync(own, "utf8");
  rmSync(own);
  const started = () => readFileSync(dump, "utf8").trim().split("\n").length;
  const before = started();
  await assert.rejects(driver.open({ ...options, resume: id }, (e) => events.push(e)), /no Antigravity conversation .* in its CLI's store/);
  assert.equal(started(), before, "no process started for it");
  const other = join(data, "homes", `moved-from-${id}`);
  mkdirSync(agyConversations(other), { recursive: true });
  mkdirSync(join(cli(other), "brain", id, "notes"), { recursive: true });
  mkdirSync(join(cli(other), "annotations"), { recursive: true });
  writeFileSync(join(agyConversations(other), `${id}.db`), db);
  writeFileSync(join(agyConversations(other), `${id}.db-wal`), "wal");
  writeFileSync(join(cli(other), "brain", id, "notes", "plan.md"), "plan");
  writeFileSync(join(cli(other), "annotations", `${id}.pbtxt`), "seen");
  events.length = 0;
  const resumed = await driver.open({ ...options, resume: id }, (e) => events.push(e));
  assert.equal(resumed.id(), id);
  assert.equal(readFileSync(own, "utf8"), db);
  assert.equal(readFileSync(`${own}-wal`, "utf8"), "wal");
  assert.equal(readFileSync(join(cli(options.profile.home), "brain", id, "notes", "plan.md"), "utf8"), "plan");
  assert.equal(readFileSync(join(cli(options.profile.home), "annotations", `${id}.pbtxt`), "utf8"), "seen");
  assert.ok(!existsSync(join(agyConversations(other), `${id}.db`)) && !existsSync(join(cli(other), "brain", id)), "brought: kept in this home alone, none left where it came from");
  await resumed.prompt("again");
  await until(() => ended(events).length === 1);
  await resumed.dispose();
});

// A protobuf message of `[field, value]`: a string or a message (an array) length-delimited, a number a varint.
type Proto = [number, string | number | Proto][];
const varint = (n: number): number[] => {
  const out: number[] = [];
  do {
    let x = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) x |= 0x80;
    out.push(x);
  } while (n > 0);
  return out;
};
const proto = (fields: Proto): Buffer =>
  Buffer.concat(fields.map(([f, v]) => {
    if (typeof v === "number") return Buffer.from([...varint(f * 8), ...varint(v)]);
    const b = typeof v === "string" ? Buffer.from(v) : proto(v);
    return Buffer.concat([Buffer.from([...varint(f * 8 + 2), ...varint(b.length)]), b]);
  }));
// What agy 1.5.22 keeps of a conversation's workspace (trajectory_metadata_blob, FB-109), and beside it what must stay.
const OLD_ROOM = "/Users/alice/.stillfail/sessions/chat/c-0123456789/workspace";
const kept = (room: string): Proto => [
  [1, [[1, `file://${room}`], [2, 3]]],
  [3, "a1b2c3"],
  [5, `Command output:\n${room}\nhere.txt`],
  [7, `file://${room}`],
  [8, [[1, `file://${room}/src/main.ts`], [4, 42]]],
];

test("a conversation's kept workspace said under another (FB-109): every field that is the old URI or a path under it, in messages at any depth with their lengths written again; text that only mentions it, and all else, stays", () => {
  const room = "/Users/bob/.stillfail/sessions/chat/c-0123456789/workspace";
  assert.deepEqual(agyRebased(proto(kept(OLD_ROOM)), `file://${OLD_ROOM}`, `file://${room}`), proto([
    [1, [[1, `file://${room}`], [2, 3]]],
    [3, "a1b2c3"],
    [5, `Command output:\n${OLD_ROOM}\nhere.txt`],
    [7, `file://${room}`],
    [8, [[1, `file://${room}/src/main.ts`], [4, 42]]],
  ]));
  // (a longer name than 127 bytes: its length's varint grows a byte, the message holding it too)
  const long = `/Users/bob/${"deep/".repeat(40)}workspace`;
  const rebased = agyRebased(proto(kept(OLD_ROOM)), `file://${OLD_ROOM}`, `file://${long}`);
  assert.deepEqual(rebased, proto(kept(long).map(([f, v]) => (f === 5 ? [f, `Command output:\n${OLD_ROOM}\nhere.txt`] : [f, v])) as Proto));
  assert.equal(agyRebased(proto(kept(OLD_ROOM)), `file://${OLD_ROOM}-other`, `file://${room}`), null, "none is: nothing said");
  assert.equal(agyRebased(proto([[7, `file://${OLD_ROOM}2`]]), `file://${OLD_ROOM}`, `file://${room}`), null, "a sibling directory of the same prefix is not under it");
});

test("a conversation moved here from a station whose data directory is another (FB-109) is opened with the workspace it keeps said as its chat's working directory here, so its run_command runs there; one already there is not written", async () => {
  const { options, events, driver, dump } = setup();
  const session = await driver.open(options, (e) => events.push(e));
  await session.prompt("hello");
  await until(() => ended(events).length === 1);
  const id = session.id();
  await session.dispose();
  // Its CLI's database as it came from the other station: its workspace under alice's home there.
  const file = join(agyConversations(options.profile.home), `${id}.db`);
  rmSync(file);
  const made = new DatabaseSync(file);
  made.exec("CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id)); CREATE TABLE steps (idx integer PRIMARY KEY, step_payload blob)");
  made.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(proto(kept(OLD_ROOM)));
  made.prepare("INSERT INTO steps (idx, step_payload) VALUES (0, ?)").run(proto([[19, [[12, `file://${OLD_ROOM}`]]]]));
  made.close();
  const room = mkdtempSync(join(data, "moved-room-"));
  const read = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return [Buffer.from((db.prepare("SELECT data FROM trajectory_metadata_blob").get() as { data: Uint8Array }).data), Buffer.from((db.prepare("SELECT step_payload FROM steps").get() as { step_payload: Uint8Array }).step_payload)];
    } finally {
      db.close();
    }
  };
  const resumed = await driver.open({ ...options, cwd: room, resume: id }, (e) => events.push(e));
  const here = pathToFileURL(room).href.slice("file://".length);
  const [meta, step] = read();
  assert.deepEqual(meta, proto(kept(here).map(([f, v]) => (f === 5 ? [f, `Command output:\n${OLD_ROOM}\nhere.txt`] : [f, v])) as Proto));
  assert.deepEqual(step, proto([[19, [[12, `file://${OLD_ROOM}`]]]]), "what it did then, as it was");
  assert.equal(rpc(dump).filter((m) => m.method === "session/load").at(-1).params.cwd, room);
  await resumed.dispose();
  // Opened again in the same place: already said so, nothing written.
  assert.equal(await agyRebase(options.profile.home, id, room), false);
  assert.deepEqual(read()[0], meta);
});

test("a conversation that went from one profile to another and back (P1, P2, P1): the home that wrote it last is brought in whole and let go there, what P1 kept of it before gone, its old -wal and -shm too; one P1 wrote last stays as it is", async () => {
  const station = mkdtempSync(join(data, "bring-"));
  const homes = join(station, "homes");
  const id = "conv-1";
  const cli = (name: string) => join(geminiDir(join(homes, name)), "antigravity-cli");
  const put = (name: string, rel: string, text: string, at: number) => {
    const path = join(cli(name), rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    utimesSync(path, at, at);
  };
  // P1 ran it first and kept its database with a -wal and -shm of its own, then P2 took it on and wrote it later (its
  // CLI ended: its -wal checkpointed into the database and gone).
  put("P1", `conversations/${id}.db`, "old db", 1_700_000_000);
  put("P1", `conversations/${id}.db-wal`, "old wal", 1_700_000_000);
  put("P1", `conversations/${id}.db-shm`, "old shm", 1_700_000_000);
  put("P1", `brain/${id}/stale.md`, "deleted since", 1_700_000_000);
  put("P1", `annotations/${id}.pbtxt`, "old seen", 1_700_000_000);
  put("P2", `conversations/${id}.db`, "new db", 1_700_000_100);
  put("P2", `brain/${id}/plan.md`, "plan", 1_700_000_100);
  // (another conversation of P1's is not touched)
  put("P1", "conversations/other.db-wal", "other wal", 1_700_000_000);
  assert.equal(await agyBringIn(join(homes, "P1"), id, station), "P2");
  const conv = join(cli("P1"), "conversations");
  assert.equal(readFileSync(join(conv, `${id}.db`), "utf8"), "new db");
  assert.ok(!existsSync(join(conv, `${id}.db-wal`)), "P1's old -wal is not left beside P2's database");
  assert.ok(!existsSync(join(conv, `${id}.db-shm`)), "nor its -shm");
  assert.deepEqual(readdirSync(conv).sort(), [`${id}.db`, "other.db-wal"], "nothing of the copy left beside it");
  assert.deepEqual(readdirSync(join(cli("P1"), "brain", id)), ["plan.md"], "its brain as P2's, nothing P2 no longer has");
  assert.ok(!existsSync(join(cli("P1"), "annotations", `${id}.pbtxt`)), "nor an annotation P2 has none of");
  assert.equal(readFileSync(join(conv, "other.db-wal"), "utf8"), "other wal");
  assert.ok(!existsSync(join(cli("P2"), "conversations", `${id}.db`)) && !existsSync(join(cli("P2"), "brain", id)), "brought: gone from P2, kept in one home alone");
  assert.equal(await agyBringIn(join(homes, "P1"), id, station), null, "brought: nothing left to bring again");
  // P2 takes it on again and writes on with its -wal: brought with it.
  put("P2", `conversations/${id}.db`, "new db", 1_700_000_200);
  put("P2", `conversations/${id}.db-wal`, "new wal", 1_700_000_200);
  assert.equal(await agyBringIn(join(homes, "P1"), id, station), "P2");
  assert.equal(readFileSync(join(conv, `${id}.db-wal`), "utf8"), "new wal");
  // P1 writes it last: it stays as it is.
  put("P1", `conversations/${id}.db-wal`, "P1 wal", 1_700_000_300);
  assert.equal(await agyBringIn(join(homes, "P1"), id, station), null);
  assert.equal(readFileSync(join(conv, `${id}.db-wal`), "utf8"), "P1 wal");
});

test("a conversation brought in from homes not the station's own (another directory, or no data directory named) is copied and never let go there", async () => {
  const station = mkdtempSync(join(data, "bring-station-"));
  mkdirSync(join(station, "homes"));
  const outside = mkdtempSync(join(data, "bring-outside-"));
  const id = "conv-out";
  const from = join(geminiDir(join(outside, "P2")), "antigravity-cli");
  mkdirSync(join(from, "conversations"), { recursive: true });
  mkdirSync(join(from, "brain", id), { recursive: true });
  writeFileSync(join(from, "conversations", `${id}.db`), "theirs");
  writeFileSync(join(from, "brain", id, "plan.md"), "plan");
  for (const [to, named] of [["P1", station], ["P3", null]] as const) {
    assert.equal(await agyBringIn(join(outside, to), id, named), "P2", `${to}: brought`);
    assert.equal(readFileSync(join(geminiDir(join(outside, to)), "antigravity-cli", "conversations", `${id}.db`), "utf8"), "theirs");
    assert.equal(readFileSync(join(from, "conversations", `${id}.db`), "utf8"), "theirs", `${to}: still where it came from`);
    assert.ok(existsSync(join(from, "brain", id, "plan.md")), `${to}: its brain too`);
    // (the copy goes, so that the next is brought from P2 again: a copy keeps P2's times, which on Linux tie to the
    // nanosecond, and the first by name of homes written as last is taken)
    rmSync(join(outside, to), { recursive: true, force: true });
  }
});

test("a conversation another home's CLI writes while it is copied is put in place only from a copy taken while nothing wrote it; one written each time is not brought, and what was here stays as it was", async () => {
  const station = mkdtempSync(join(data, "bring-busy-"));
  const homes = join(station, "homes");
  const cli = (name: string) => join(geminiDir(join(homes, name)), "antigravity-cli");
  const put = (name: string, rel: string, text: string, at: number) => {
    const path = join(cli(name), rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    utimesSync(path, at, at);
  };
  const id = "conv-busy";
  put("P1", `conversations/${id}.db`, "mine", 1_700_000_000);
  put("P1", `brain/${id}/plan.md`, "my plan", 1_700_000_000);
  put("P2", `conversations/${id}.db`, "theirs", 1_700_000_100);
  put("P2", `brain/${id}/plan.md`, "their plan", 1_700_000_100);
  let writes = 0;
  // P2's CLI writes on as each copy is taken.
  const writing = async () => {
    writes++;
    appendFileSync(join(cli("P2"), "conversations", `${id}.db`), "+");
  };
  await assert.rejects(agyBringIn(join(homes, "P1"), id, station, { copied: writing }), /while it was copied/);
  assert.equal(writes, AGY_BRING_TRIES, "copied again as many times as it may be");
  const conv = join(cli("P1"), "conversations");
  assert.equal(readFileSync(join(conv, `${id}.db`), "utf8"), "mine", "what was here stays as it was");
  assert.equal(readFileSync(join(cli("P1"), "brain", id, "plan.md"), "utf8"), "my plan", "its brain too");
  assert.deepEqual(readdirSync(conv), [`${id}.db`], "no copy left beside it");
  assert.ok(existsSync(join(cli("P2"), "conversations", `${id}.db`)), "nor let go where it came from");
  // Written as the first copy was taken alone: the next copy is put in place, all of what is there now.
  writes = 0;
  const once = async () => {
    if (writes++ === 0) appendFileSync(join(cli("P2"), "conversations", `${id}.db`), "!");
  };
  assert.equal(await agyBringIn(join(homes, "P1"), id, station, { copied: once }), "P2");
  assert.equal(writes, 2);
  assert.equal(readFileSync(join(conv, `${id}.db`), "utf8"), `theirs${"+".repeat(AGY_BRING_TRIES)}!`);
  assert.equal(readFileSync(join(cli("P1"), "brain", id, "plan.md"), "utf8"), "their plan");
  assert.deepEqual(readdirSync(conv), [`${id}.db`]);
});

test("a conversation whose brain is written as it is copied (an agent's background work in its scratch) is copied again and brought in with what was written last; one written each time is not brought, what was here and there staying as it was", async () => {
  const station = mkdtempSync(join(data, "bring-brain-"));
  const homes = join(station, "homes");
  const cli = (name: string) => join(geminiDir(join(homes, name)), "antigravity-cli");
  const id = "conv-brain";
  const dbOf = (name: string) => join(cli(name), "conversations", `${id}.db`);
  const note = (name: string) => join(cli(name), "brain", id, "scratch", "note.md");
  const put = (path: string, text: string, at: number) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    utimesSync(path, at, at);
  };
  put(dbOf("P2"), "theirs", 1_700_000_100);
  put(note("P2"), "before", 1_700_000_100);
  // Written once, as the first copy was taken: the next copy is brought, with what was written last, and P2 lets it go.
  let writes = 0;
  const once = async () => {
    if (writes++ === 0) writeFileSync(note("P2"), "last-write");
  };
  assert.equal(await agyBringIn(join(homes, "P1"), id, station, { copied: once }), "P2");
  assert.equal(writes, 2, "copied again");
  assert.equal(readFileSync(note("P1"), "utf8"), "last-write", "brought with what was written last");
  assert.ok(!existsSync(dbOf("P2")) && !existsSync(join(cli("P2"), "brain", id)), "let go where it came from");
  // P1 writes on and P2 takes it back: what was written last is still there.
  put(dbOf("P1"), "mine", 1_700_000_200);
  assert.equal(await agyBringIn(join(homes, "P2"), id, station), "P1");
  assert.equal(readFileSync(note("P2"), "utf8"), "last-write");
  // Written each time it is copied: not brought, nothing here or there touched.
  put(dbOf("P1"), "P1 again", 1_700_000_300);
  put(note("P1"), "P1 note", 1_700_000_300);
  writes = 0;
  const always = async () => writeFileSync(note("P1"), `write ${++writes}`);
  await assert.rejects(agyBringIn(join(homes, "P2"), id, station, { copied: always }), /while it was copied/);
  assert.equal(writes, AGY_BRING_TRIES);
  assert.equal(readFileSync(dbOf("P2"), "utf8"), "mine", "what was here stays as it was");
  assert.equal(readFileSync(note("P2"), "utf8"), "last-write", "its brain too");
  assert.deepEqual(readdirSync(join(cli("P2"), "conversations")), [`${id}.db`], "no copy left beside it");
  assert.deepEqual(readdirSync(join(cli("P2"), "brain")), [id], "nor beside its brain");
  assert.equal(readFileSync(note("P1"), "utf8"), `write ${AGY_BRING_TRIES}`, "kept where it came from, as written last");
});

test("a conversation taken there and back (P2, P1, P2), its scratch written as it went to P1, comes back with what was written last, its brain small or too large to look through whole", async () => {
  for (const deep of [false, true]) {
    const station = mkdtempSync(join(data, `bring-back-${deep ? "deep" : "small"}-`));
    const homes = join(station, "homes");
    const cli = (name: string) => join(geminiDir(join(homes, name)), "antigravity-cli");
    const id = "conv-back";
    const dbOf = (name: string) => join(cli(name), "conversations", `${id}.db`);
    const scratch = (name: string) => join(cli(name), "brain", id, "scratch");
    const put = (path: string, text: string, at: number) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      utimesSync(path, at, at);
    };
    put(dbOf("P2"), "theirs", 1_700_000_100);
    put(join(scratch("P2"), "note.md"), "before", 1_700_000_100);
    // (a checkout deeper than the brain is looked through)
    if (deep) put(join(scratch("P2"), ...Array.from({ length: 34 }, (_, i) => `d${i}`), "source.ts"), "deep", 1_700_000_100);
    let writes = 0;
    const once = async () => {
      if (writes++ === 0) writeFileSync(join(scratch("P2"), "note.md"), "last-write");
    };
    assert.equal(await agyBringIn(join(homes, "P1"), id, station, { copied: once }), "P2", `${deep}: to P1`);
    put(dbOf("P1"), "P1 wrote on", 1_700_000_200);
    assert.equal(await agyBringIn(join(homes, "P2"), id, station), "P1", `${deep}: back to P2`);
    assert.equal(readFileSync(dbOf("P2"), "utf8"), "P1 wrote on", `${deep}: what P1 wrote on`);
    assert.equal(readFileSync(join(scratch("P2"), "note.md"), "utf8"), "last-write", `${deep}: and what was written last in its scratch`);
  }
});

test("a conversation brought in keeps the links of its brain as they say: one relative to it still reads its file once the home it came from let it go", { skip: process.platform === "win32" && "links need privileges on Windows" }, async () => {
  const station = mkdtempSync(join(data, "bring-links-"));
  const homes = join(station, "homes");
  const cli = (name: string) => join(geminiDir(join(homes, name)), "antigravity-cli");
  const id = "conv-links";
  const scratch = (name: string) => join(cli(name), "brain", id, "scratch");
  mkdirSync(join(cli("P2"), "conversations"), { recursive: true });
  writeFileSync(join(cli("P2"), "conversations", `${id}.db`), "theirs");
  mkdirSync(scratch("P2"), { recursive: true });
  writeFileSync(join(scratch("P2"), "plan.md"), "the plan");
  symlinkSync("plan.md", join(scratch("P2"), "latest"));
  assert.equal(await agyBringIn(join(homes, "P1"), id, station), "P2");
  assert.ok(!existsSync(join(cli("P2"), "brain", id)), "let go where it came from");
  assert.equal(readlinkSync(join(scratch("P1"), "latest")), "plan.md", "the link as it said");
  assert.equal(readFileSync(join(scratch("P1"), "latest"), "utf8"), "the plan", "and it reads its file here");
});

test("bringing a conversation refuses when the destination brain is a symlink to an outside directory, leaving outside files, destination db/annotations, and source untouched with no .bringing leftovers", { skip: process.platform === "win32" && "links need privileges on Windows" }, async () => {
  const station = mkdtempSync(join(data, "bring-dest-symlink-"));
  const homes = join(station, "homes");
  const outside = mkdtempSync(join(data, "bring-outside-brain-"));
  const cli = (name: string) => join(geminiDir(join(homes, name)), "antigravity-cli");
  const id = "conv-dest-link";
  const put = (name: string, rel: string, text: string, at: number) => {
    const path = join(cli(name), rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    utimesSync(path, at, at);
  };
  mkdirSync(join(outside, "scratch"), { recursive: true });
  writeFileSync(join(outside, "outside.txt"), "keep");
  put("P1", `conversations/${id}.db`, "old db", 1_700_000_000);
  put("P1", `annotations/${id}.pbtxt`, "old ann", 1_700_000_000);
  mkdirSync(join(cli("P1"), "brain"), { recursive: true });
  symlinkSync(outside, join(cli("P1"), "brain", id));
  put("P2", `conversations/${id}.db`, "new db", 1_700_000_100);
  put("P2", `annotations/${id}.pbtxt`, "new ann", 1_700_000_100);
  put("P2", `brain/${id}/plan.md`, "plan", 1_700_000_100);
  await assert.rejects(agyBringIn(join(homes, "P1"), id, station), /brain/);
  assert.equal(readFileSync(join(outside, "outside.txt"), "utf8"), "keep", "outside directory file stays untouched");
  assert.ok(!existsSync(join(outside, "plan.md")), "nothing moved into symlink target");
  assert.equal(readFileSync(join(cli("P1"), "conversations", `${id}.db`), "utf8"), "old db", "P1 db untouched");
  assert.equal(readFileSync(join(cli("P1"), "annotations", `${id}.pbtxt`), "utf8"), "old ann", "P1 annotations untouched");
  assert.ok(lstatSync(join(cli("P1"), "brain", id)).isSymbolicLink(), "P1 brain link untouched");
  assert.deepEqual(readdirSync(join(cli("P1"), "conversations")), [`${id}.db`], "no .bringing left beside db");
  assert.deepEqual(readdirSync(join(cli("P1"), "annotations")), [`${id}.pbtxt`], "no .bringing left beside annotations");
  assert.deepEqual(readdirSync(join(cli("P1"), "brain")), [id], "no .bringing left beside brain");
  assert.ok(existsSync(join(cli("P2"), "conversations", `${id}.db`)), "source untouched");
});

test("bringing a conversation refuses where another file system is mounted in the destination brain, or is that brain, leaving what is mounted, the destination's db, annotations and scratch, and the source as they were, with no .bringing left", { skip: (process.platform !== "linux" || process.getuid?.() !== 0) && "mounting a file system needs root on Linux" }, async (t) => {
  for (const whole of [false, true]) {
    const station = mkdtempSync(join(data, `bring-mounted-${whole ? "brain" : "in"}-`));
    const homes = join(station, "homes");
    const cli = (name: string) => join(geminiDir(join(homes, name)), "antigravity-cli");
    const id = "conv-mounted";
    const put = (name: string, rel: string, text: string, at: number) => {
      const path = join(cli(name), rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      utimesSync(path, at, at);
    };
    put("P1", `conversations/${id}.db`, "old db", 1_700_000_000);
    put("P1", `annotations/${id}.pbtxt`, "old ann", 1_700_000_000);
    const brain = join(cli("P1"), "brain", id);
    const mounted = whole ? brain : join(brain, "logs");
    mkdirSync(mounted, { recursive: true });
    put("P2", `conversations/${id}.db`, "new db", 1_700_000_100);
    put("P2", `annotations/${id}.pbtxt`, "new ann", 1_700_000_100);
    put("P2", `brain/${id}/plan.md`, "plan", 1_700_000_100);
    put("P2", `brain/${id}/logs/new.md`, "new log", 1_700_000_100);
    if (spawnSync("mount", ["-t", "tmpfs", "-o", "size=1m", "tmpfs", mounted], { stdio: "ignore" }).status !== 0) {
      t.skip("tmpfs cannot be mounted here");
      return;
    }
    try {
      writeFileSync(join(mounted, "theirs.md"), "theirs");
      put("P1", `brain/${id}/scratch/note.md`, "mine", 1_700_000_000);
      assert.notEqual(lstatSync(mounted).dev, lstatSync(join(cli("P1"), "conversations")).dev);
      await assert.rejects(agyBringIn(join(homes, "P1"), id, station), /file system/);
      assert.equal(readFileSync(join(mounted, "theirs.md"), "utf8"), "theirs", "what is mounted stays");
      assert.ok(!existsSync(join(brain, "plan.md")), "nothing brought into the brain");
      assert.equal(readFileSync(join(brain, "scratch", "note.md"), "utf8"), "mine", "P1 scratch stays");
      assert.equal(readFileSync(join(cli("P1"), "conversations", `${id}.db`), "utf8"), "old db", "P1 db untouched");
      assert.equal(readFileSync(join(cli("P1"), "annotations", `${id}.pbtxt`), "utf8"), "old ann", "P1 annotations untouched");
      assert.deepEqual(readdirSync(join(cli("P1"), "conversations")), [`${id}.db`], "no .bringing left beside db");
      assert.deepEqual(readdirSync(join(cli("P1"), "annotations")), [`${id}.pbtxt`], "no .bringing left beside annotations");
      assert.deepEqual(readdirSync(join(cli("P1"), "brain")), [id], "no .bringing left beside brain");
      assert.equal(readFileSync(join(cli("P2"), "conversations", `${id}.db`), "utf8"), "new db", "source untouched");
      assert.equal(readFileSync(join(cli("P2"), "brain", id, "logs", "new.md"), "utf8"), "new log", "source brain untouched");
    } finally {
      spawnSync("umount", [mounted], { stdio: "ignore" });
    }
  }
});

test("bringing a conversation refuses when the destination brain is too deep to look through whole, leaving existing brain files, db, annotations, scratch, and source untouched with no .bringing leftovers", async () => {
  const station = mkdtempSync(join(data, "bring-deep-"));
  const homes = join(station, "homes");
  const cli = (name: string) => join(geminiDir(join(homes, name)), "antigravity-cli");
  const id = "conv-deep";
  const put = (name: string, rel: string, text: string, at: number) => {
    const path = join(cli(name), rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    utimesSync(path, at, at);
  };
  put("P1", `conversations/${id}.db`, "old db", 1_700_000_000);
  put("P1", `annotations/${id}.pbtxt`, "old ann", 1_700_000_000);
  put("P1", `brain/${id}/scratch/note.md`, "mine", 1_700_000_000);
  put("P1", `brain/${id}/plan.md`, "old plan", 1_700_000_000);
  const deepDir = join(cli("P1"), "brain", id, ...Array.from({ length: 260 }, () => "d"));
  mkdirSync(deepDir, { recursive: true });
  put("P2", `conversations/${id}.db`, "new db", 1_700_000_100);
  put("P2", `annotations/${id}.pbtxt`, "new ann", 1_700_000_100);
  put("P2", `brain/${id}/new.md`, "new plan", 1_700_000_100);
  await assert.rejects(agyBringIn(join(homes, "P1"), id, station), /file system|truncated|looked at/i);
  assert.equal(readFileSync(join(cli("P1"), "brain", id, "plan.md"), "utf8"), "old plan", "P1 plan.md untouched");
  assert.ok(!existsSync(join(cli("P1"), "brain", id, "new.md")), "nothing brought into P1 brain");
  assert.equal(readFileSync(join(cli("P1"), "brain", id, "scratch", "note.md"), "utf8"), "mine", "P1 scratch untouched");
  assert.equal(readFileSync(join(cli("P1"), "conversations", `${id}.db`), "utf8"), "old db", "P1 db untouched");
  assert.equal(readFileSync(join(cli("P1"), "annotations", `${id}.pbtxt`), "utf8"), "old ann", "P1 annotations untouched");
  assert.deepEqual(readdirSync(join(cli("P1"), "conversations")), [`${id}.db`], "no .bringing left beside db");
  assert.deepEqual(readdirSync(join(cli("P1"), "annotations")), [`${id}.pbtxt`], "no .bringing left beside annotations");
  assert.deepEqual(readdirSync(join(cli("P1"), "brain")), [id], "no .bringing left beside brain");
  assert.equal(readFileSync(join(cli("P2"), "conversations", `${id}.db`), "utf8"), "new db", "source db untouched");
  assert.equal(readFileSync(join(cli("P2"), "annotations", `${id}.pbtxt`), "utf8"), "new ann", "source annotations untouched");
  assert.equal(readFileSync(join(cli("P2"), "brain", id, "new.md"), "utf8"), "new plan", "source brain untouched");
});

test("bringing a conversation atomically replaces the destination brain even when an unwritable non-empty subdirectory lives inside it, keeping scratch and never half-deleting", { skip: (process.platform === "win32" || process.getuid?.() === 0) && "non-root POSIX directory permissions required" }, async () => {
  const station = mkdtempSync(join(data, "bring-locked-subdir-"));
  const homes = join(station, "homes");
  const cli = (name: string) => join(geminiDir(join(homes, name)), "antigravity-cli");
  const id = "conv-locked-subdir";
  const put = (name: string, rel: string, text: string, at: number) => {
    const path = join(cli(name), rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    utimesSync(path, at, at);
  };
  put("P1", `conversations/${id}.db`, "old db", 1_700_000_000);
  put("P1", `annotations/${id}.pbtxt`, "old ann", 1_700_000_000);
  put("P1", `brain/${id}/plan.md`, "old plan", 1_700_000_000);
  put("P1", `brain/${id}/scratch/note.md`, "mine", 1_700_000_000);
  put("P1", `brain/${id}/locked/file.txt`, "locked file", 1_700_000_000);
  const lockedDir = join(cli("P1"), "brain", id, "locked");
  put("P2", `conversations/${id}.db`, "new db", 1_700_000_100);
  put("P2", `annotations/${id}.pbtxt`, "new ann", 1_700_000_100);
  put("P2", `brain/${id}/new.md`, "new plan", 1_700_000_100);
  chmodSync(lockedDir, 0o555);
  try {
    assert.equal(await agyBringIn(join(homes, "P1"), id, station), "P2");
    assert.equal(readFileSync(join(cli("P1"), "conversations", `${id}.db`), "utf8"), "new db", "P1 db updated");
    assert.equal(readFileSync(join(cli("P1"), "annotations", `${id}.pbtxt`), "utf8"), "new ann", "P1 annotations updated");
    assert.equal(readFileSync(join(cli("P1"), "brain", id, "new.md"), "utf8"), "new plan", "P1 brain updated");
    assert.equal(readFileSync(join(cli("P1"), "brain", id, "scratch", "note.md"), "utf8"), "mine", "P1 scratch preserved");
    assert.ok(!readdirSync(join(cli("P1"), "conversations")).some((name) => name.includes(".bringing")), "no .bringing left beside db");
    assert.ok(!readdirSync(join(cli("P1"), "annotations")).some((name) => name.includes(".bringing")), "no .bringing left beside annotations");
    assert.ok(!readdirSync(join(cli("P1"), "brain")).some((name) => name.includes(".bringing")), "no .bringing left beside brain");
  } finally {
    const brainRoot = join(cli("P1"), "brain");
    if (existsSync(brainRoot)) {
      for (const entry of readdirSync(brainRoot)) {
        const candidate = join(brainRoot, entry, "locked");
        if (existsSync(candidate)) chmodSync(candidate, 0o700);
      }
    }
  }
});

test("bringing a conversation rolls back completely when moving scratch out of an unwritable destination brain fails, leaving destination and source intact with no .bringing or .replacing leftovers", { skip: (process.platform === "win32" || process.getuid?.() === 0) && "non-root POSIX directory permissions required" }, async () => {
  const station = mkdtempSync(join(data, "bring-locked-brain-"));
  const homes = join(station, "homes");
  const cli = (name: string) => join(geminiDir(join(homes, name)), "antigravity-cli");
  const id = "conv-locked-brain";
  const put = (name: string, rel: string, text: string, at: number) => {
    const path = join(cli(name), rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    utimesSync(path, at, at);
  };
  put("P1", `conversations/${id}.db`, "old db", 1_700_000_000);
  put("P1", `annotations/${id}.pbtxt`, "old ann", 1_700_000_000);
  put("P1", `brain/${id}/plan.md`, "old plan", 1_700_000_000);
  put("P1", `brain/${id}/scratch/note.md`, "mine", 1_700_000_000);
  put("P2", `conversations/${id}.db`, "new db", 1_700_000_100);
  put("P2", `annotations/${id}.pbtxt`, "new ann", 1_700_000_100);
  put("P2", `brain/${id}/new.md`, "new plan", 1_700_000_100);
  const brainDir = join(cli("P1"), "brain", id);
  chmodSync(brainDir, 0o555);
  try {
    await assert.rejects(agyBringIn(join(homes, "P1"), id, station), /EACCES|EPERM|permission/i);
    assert.equal(readFileSync(join(cli("P1"), "brain", id, "plan.md"), "utf8"), "old plan", "P1 plan.md intact");
    assert.equal(readFileSync(join(cli("P1"), "brain", id, "scratch", "note.md"), "utf8"), "mine", "P1 scratch intact");
    assert.equal(readFileSync(join(cli("P1"), "conversations", `${id}.db`), "utf8"), "old db", "P1 db intact");
    assert.equal(readFileSync(join(cli("P1"), "annotations", `${id}.pbtxt`), "utf8"), "old ann", "P1 annotations intact");
    assert.deepEqual(readdirSync(join(cli("P1"), "conversations")), [`${id}.db`], "no .bringing left beside db");
    assert.deepEqual(readdirSync(join(cli("P1"), "annotations")), [`${id}.pbtxt`], "no .bringing left beside annotations");
    assert.deepEqual(readdirSync(join(cli("P1"), "brain")), [id], "no .bringing or .replacing left beside brain");
    assert.equal(readFileSync(join(cli("P2"), "conversations", `${id}.db`), "utf8"), "new db", "P2 db intact");
    assert.equal(readFileSync(join(cli("P2"), "annotations", `${id}.pbtxt`), "utf8"), "new ann", "P2 annotations intact");
    assert.equal(readFileSync(join(cli("P2"), "brain", id, "new.md"), "utf8"), "new plan", "P2 brain intact");
  } finally {
    const brainRoot = join(cli("P1"), "brain");
    if (existsSync(brainRoot)) {
      for (const entry of readdirSync(brainRoot)) {
        chmodSync(join(brainRoot, entry), 0o700);
      }
    }
  }
});

test("bringing a conversation rolls back brain, scratch, annotations, and db together when removing an old annotation fails on a read-only annotations directory", { skip: (process.platform === "win32" || process.getuid?.() === 0) && "non-root POSIX directory permissions required" }, async () => {
  const station = mkdtempSync(join(data, "bring-locked-annotations-"));
  const homes = join(station, "homes");
  const cli = (name: string) => join(geminiDir(join(homes, name)), "antigravity-cli");
  const id = "conv-locked-annotations";
  const put = (name: string, rel: string, text: string, at: number) => {
    const path = join(cli(name), rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    utimesSync(path, at, at);
  };
  put("P1", `conversations/${id}.db`, "old db", 1_700_000_000);
  put("P1", `annotations/${id}.pbtxt`, "old ann", 1_700_000_000);
  put("P1", `brain/${id}/plan.md`, "old plan", 1_700_000_000);
  put("P1", `brain/${id}/scratch/note.md`, "mine", 1_700_000_000);
  put("P2", `conversations/${id}.db`, "new db", 1_700_000_100);
  put("P2", `brain/${id}/plan.md`, "new plan", 1_700_000_100);
  const annDir = join(cli("P1"), "annotations");
  chmodSync(annDir, 0o555);
  try {
    await assert.rejects(agyBringIn(join(homes, "P1"), id, station), /EACCES|EPERM|permission/i);
    assert.equal(readFileSync(join(cli("P1"), "conversations", `${id}.db`), "utf8"), "old db", "P1 db intact");
    assert.equal(readFileSync(join(cli("P1"), "annotations", `${id}.pbtxt`), "utf8"), "old ann", "P1 annotations intact");
    assert.equal(readFileSync(join(cli("P1"), "brain", id, "plan.md"), "utf8"), "old plan", "P1 brain plan.md rolled back");
    assert.equal(readFileSync(join(cli("P1"), "brain", id, "scratch", "note.md"), "utf8"), "mine", "P1 scratch intact");
    assert.equal(readFileSync(join(cli("P2"), "conversations", `${id}.db`), "utf8"), "new db", "P2 db intact");
    assert.equal(readFileSync(join(cli("P2"), "brain", id, "plan.md"), "utf8"), "new plan", "P2 brain intact");
    assert.deepEqual(readdirSync(join(cli("P1"), "conversations")), [`${id}.db`], "no .bringing or .replacing left beside db");
    assert.deepEqual(readdirSync(join(cli("P1"), "annotations")), [`${id}.pbtxt`], "no .bringing or .replacing left beside annotations");
    assert.deepEqual(readdirSync(join(cli("P1"), "brain")), [id], "no .bringing or .replacing left beside brain");
  } finally {
    if (existsSync(annDir)) chmodSync(annDir, 0o700);
  }
});

test("bringing a conversation for the first time refuses when the destination brain parent directory is a symlink to an outside directory, creating no conversations directory or .bringing files", { skip: process.platform === "win32" && "links need privileges on Windows" }, async () => {
  const station = mkdtempSync(join(data, "bring-parent-symlink-"));
  const homes = join(station, "homes");
  const outside = mkdtempSync(join(data, "bring-outside-parent-"));
  const cli = (name: string) => join(geminiDir(join(homes, name)), "antigravity-cli");
  const id = "conv-parent-link";
  const put = (name: string, rel: string, text: string, at: number) => {
    const path = join(cli(name), rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    utimesSync(path, at, at);
  };
  writeFileSync(join(outside, "outside.txt"), "keep");
  mkdirSync(cli("P1"), { recursive: true });
  symlinkSync(outside, join(cli("P1"), "brain"));
  put("P2", `conversations/${id}.db`, "new db", 1_700_000_100);
  put("P2", `annotations/${id}.pbtxt`, "new ann", 1_700_000_100);
  put("P2", `brain/${id}/plan.md`, "plan", 1_700_000_100);
  await assert.rejects(agyBringIn(join(homes, "P1"), id, station), /brain/);
  assert.deepEqual(readdirSync(outside), ["outside.txt"], "outside directory has no added files");
  assert.equal(readFileSync(join(outside, "outside.txt"), "utf8"), "keep", "outside file untouched");
  assert.ok(!existsSync(join(cli("P1"), "conversations")), "no conversations directory created in P1");
  assert.deepEqual(readdirSync(cli("P1")), ["brain"], "no .bringing or other entries created in P1");
  assert.ok(lstatSync(join(cli("P1"), "brain")).isSymbolicLink(), "P1 brain parent link untouched");
  assert.equal(readFileSync(join(cli("P2"), "conversations", `${id}.db`), "utf8"), "new db", "source db untouched");
  assert.equal(readFileSync(join(cli("P2"), "brain", id, "plan.md"), "utf8"), "plan", "source brain untouched");
});

test("bringing a conversation into a custom profile (data = null) refuses when the destination brain parent directory is a symlink to an outside directory, leaving outside files and custom profile untouched with no .bringing leftovers", { skip: process.platform === "win32" && "links need privileges on Windows" }, async () => {
  const customRoot = mkdtempSync(join(data, "bring-custom-"));
  const customHome = join(customRoot, "custom-home");
  const sourceHome = join(customRoot, "source-home");
  const outside = mkdtempSync(join(data, "bring-outside-custom-"));
  const cli = (home: string) => join(geminiDir(home), "antigravity-cli");
  const id = "conv-custom-link";
  const put = (home: string, rel: string, text: string, at: number) => {
    const path = join(cli(home), rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    utimesSync(path, at, at);
  };
  mkdirSync(join(outside, id), { recursive: true });
  writeFileSync(join(outside, "outside.txt"), "keep");
  writeFileSync(join(outside, id, "existing.txt"), "keep leaf");
  put(customHome, `conversations/${id}.db`, "old custom db", 1_700_000_000);
  put(customHome, `annotations/${id}.pbtxt`, "old custom ann", 1_700_000_000);
  symlinkSync(outside, join(cli(customHome), "brain"));
  put(sourceHome, `conversations/${id}.db`, "new source db", 1_700_000_100);
  put(sourceHome, `annotations/${id}.pbtxt`, "new source ann", 1_700_000_100);
  put(sourceHome, `brain/${id}/plan.md`, "plan", 1_700_000_100);
  await assert.rejects(agyBringIn(customHome, id, null), /brain/);
  assert.equal(readFileSync(join(outside, "outside.txt"), "utf8"), "keep", "outside file untouched");
  assert.equal(readFileSync(join(outside, id, "existing.txt"), "utf8"), "keep leaf", "outside leaf untouched");
  assert.ok(!existsSync(join(outside, id, "plan.md")), "nothing moved into outside target");
  assert.equal(readFileSync(join(cli(customHome), "conversations", `${id}.db`), "utf8"), "old custom db", "custom db untouched");
  assert.equal(readFileSync(join(cli(customHome), "annotations", `${id}.pbtxt`), "utf8"), "old custom ann", "custom annotations untouched");
  assert.ok(lstatSync(join(cli(customHome), "brain")).isSymbolicLink(), "custom brain link untouched");
  assert.deepEqual(readdirSync(join(cli(customHome), "conversations")), [`${id}.db`], "no .bringing left beside custom db");
  assert.deepEqual(readdirSync(join(cli(customHome), "annotations")), [`${id}.pbtxt`], "no .bringing left beside custom annotations");
  assert.deepEqual(readdirSync(outside).sort(), [id, "outside.txt"], "no .bringing left inside outside brain target");
  assert.equal(readFileSync(join(cli(sourceHome), "conversations", `${id}.db`), "utf8"), "new source db", "source untouched");
});

test("brought in from SQLite as its CLI left it: a -wal not yet checkpointed opens here with its rows and goes from there; a write left half done (-journal) is rolled back here and stays there", async () => {
  const station = mkdtempSync(join(data, "bring-sqlite-"));
  const homes = join(station, "homes");
  const conv = (name: string) => join(geminiDir(join(homes, name)), "antigravity-cli", "conversations");
  const rows = (file: string) => {
    const db = new DatabaseSync(file);
    try {
      return (db.prepare("SELECT v FROM t ORDER BY v").all() as { v: number }[]).map((r) => r.v);
    } finally {
      db.close();
    }
  };
  const made = mkdtempSync(join(data, "sqlite-made-"));
  // P2's CLI wrote its rows into its -wal and ended before a checkpoint: the database file has no table yet.
  const walId = "conv-wal";
  const w = new DatabaseSync(join(made, "w.db"));
  w.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (v INTEGER); INSERT INTO t VALUES (1), (2), (3);");
  mkdirSync(conv("P2"), { recursive: true });
  for (const s of ["", "-wal"]) writeFileSync(join(conv("P2"), `${walId}.db${s}`), readFileSync(join(made, `w.db${s}`)));
  w.close();
  assert.ok(statSync(join(conv("P2"), `${walId}.db-wal`)).size > 0, "its rows are in its -wal");
  assert.equal(await agyBringIn(join(homes, "P1"), walId, station), "P2");
  assert.deepEqual(rows(join(conv("P1"), `${walId}.db`)), [1, 2, 3], "opened here: every row its -wal held");
  assert.ok(!existsSync(join(conv("P2"), `${walId}.db`)) && !existsSync(join(conv("P2"), `${walId}.db-wal`)), "let go where it came from");
  // P3's CLI was ended in the middle of a write: pages of it in the database, what was there before in its -journal.
  const halfId = "conv-half";
  const j = new DatabaseSync(join(made, "j.db"));
  j.exec("PRAGMA journal_mode=DELETE; CREATE TABLE t (v INTEGER, pad BLOB); INSERT INTO t VALUES (1, NULL), (2, NULL), (3, NULL);");
  j.exec("PRAGMA cache_size=1; BEGIN; WITH RECURSIVE c(x) AS (SELECT 100 UNION ALL SELECT x + 1 FROM c WHERE x < 2100) INSERT INTO t SELECT x, randomblob(1000) FROM c;");
  mkdirSync(conv("P3"), { recursive: true });
  for (const s of ["", "-journal"]) writeFileSync(join(conv("P3"), `${halfId}.db${s}`), readFileSync(join(made, `j.db${s}`)));
  j.exec("ROLLBACK");
  j.close();
  assert.ok(statSync(join(conv("P3"), `${halfId}.db-journal`)).size > 0, "a -journal left by the write");
  assert.equal(await agyBringIn(join(homes, "P1"), halfId, station), "P3");
  assert.deepEqual(rows(join(conv("P1"), `${halfId}.db`)), [1, 2, 3], "opened here: the half-done write rolled back");
  assert.ok(existsSync(join(conv("P3"), `${halfId}.db`)) && existsSync(join(conv("P3"), `${halfId}.db-journal`)), "not shown to be all of it: it stays where it came from");
});

test("a process that could not reach its backend as the machine came up (no models) is opened again after a wait on the clock; the conversation resumed with its model, never refused as an unknown model", async () => {
  const { options, events, driver: first, dump } = setup();
  const session = await first.open(options, (e) => events.push(e));
  const id = session.id();
  await session.dispose();
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  // Its first two openings answer with no models (tokyo-mac-studio-0, 2026-11-16: `models: null`), the third with them.
  const offline = { ...options, profile: { ...options.profile, env: { ...(options.profile.env as Record<string, string>), FAKE_AGY_OFFLINE: "2" } } };
  let opened: Awaited<ReturnType<AgyDriver["open"]>> | null = null;
  let failed: unknown = null;
  const opening = driver.open({ ...offline, resume: id, model: "gemini-3.1-pro" }, (e) => events.push(e)).then((s) => (opened = s), (e) => (failed = e));
  // A wait begun, or the opening over (as it was before: refused at once, "Unknown model ID").
  const waits = async (n: number) => {
    await Promise.race([time.begun(n), opening]);
    assert.equal(failed, null, String(failed));
    assert.equal(opened, null, "not opened before its wait");
    assert.equal(time.asked(), n);
  };
  await waits(1);
  await time.adjust(AGY_CATALOG_RETRY_MS[0]!);
  await waits(2);
  await time.adjust(AGY_CATALOG_RETRY_MS[1]!);
  await opening;
  assert.equal(failed, null, String(failed));
  assert.equal(opened!.id(), id, "the conversation it was resuming");
  assert.equal(readFileSync(dump + ".offline", "utf8"), "3");
  const set = rpc(dump).filter((m) => m.method === "session/set_model");
  assert.deepEqual(set.map((m) => m.params.modelId), ["gemini-3.1-pro"], "the model set only once there were models");
  assert.equal(time.asked(), 2);
  await opened!.dispose();
});

test("the processes of openings that offered no models, ended as it opens again, tell nothing of their end: the session's process opened after them is not taken for closed", async () => {
  const { options } = setup({ FAKE_AGY_OFFLINE: "2" });
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  const told: RuntimeEvent[] = [];
  const opening = driver.open({ ...options, model: "gemini-3.1-pro" }, (e) => told.push(e));
  await Promise.race([time.begun(1), opening]);
  await time.adjust(AGY_CATALOG_RETRY_MS[0]!);
  await Promise.race([time.begun(2), opening]);
  await time.adjust(AGY_CATALOG_RETRY_MS[1]!);
  const session = await opening;
  // (each ended before the next opened, its end handled: `dispose` waits on it)
  assert.deepEqual(told.filter((e) => e.type === "closed"), [], "no `closed` of the two ended (ccvm 2026-11-22: the actor closed the live one)");
  await session.dispose();
});

test("a process that never reaches its backend fails as the network after its waits, not as an unknown model", async () => {
  const { options, events, dump } = setup({ FAKE_AGY_OFFLINE: "100" });
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  let failed: unknown = null;
  const opening = driver.open({ ...options, model: "gemini-3.1-pro" }, (e) => events.push(e)).then(() => assert.fail("opened"), (e) => (failed = e));
  for (const [i, wait] of AGY_CATALOG_RETRY_MS.entries()) {
    // A wait begun, or the opening over (as it was before: refused at once, "Unknown model ID").
    await Promise.race([time.begun(i + 1), opening]);
    assert.equal(time.asked(), i + 1, `waited before opening again: ${String(failed)}`);
    await time.adjust(wait);
  }
  await opening;
  assert.ok(failed instanceof AgyNoCatalog, String(failed));
  assert.ok(!(failed instanceof ModelUnsupportedError), "offline empty catalog must stay AgyNoCatalog, not ModelUnsupportedError");
  assert.equal(readFileSync(dump + ".offline", "utf8"), String(AGY_CATALOG_RETRY_MS.length + 1), "opened once and once again after each wait");
  assert.equal(rpc(dump).filter((m) => m.method === "session/set_model").length, 0, "no model asked of a process that offers none");
  assert.equal(failureOf((failed as Error).message), "network");
  const words = cannotStartWords(failed);
  assert.doesNotMatch(words, /Unknown model ID/);
  // As any failure of the network is said ("connection failed"): the station's words for it, then what was said.
  assert.equal(words.split("\n")[0], cannotStartWords(new Error("connection failed")).split("\n")[0]);
  assert.notEqual(words.split("\n")[0], cannotStartWords(new Error("Unknown model ID: gemini-3.1-pro")).split("\n")[0]);
});

test("an opening that offers no models, its log naming no dial to its model service that failed, is not said as that service not reached: its start goes to a person after its tries", async () => {
  const { options, events } = setup({ FAKE_AGY_OFFLINE: "100" });
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  let failed: unknown = null;
  const opening = driver.open({ ...options, model: "gemini-3.1-pro" }, (e) => events.push(e)).then(() => assert.fail("opened"), (e) => (failed = e));
  for (const [i, wait] of AGY_CATALOG_RETRY_MS.entries()) {
    await Promise.race([time.begun(i + 1), opening]);
    await time.adjust(wait);
  }
  await opening;
  assert.ok(failed instanceof AgyNoCatalog, String(failed));
  assert.notEqual((failed as { unreached?: boolean }).unreached, true, "a key or an endpoint set wrong gives an empty catalog too");
  assert.equal(failureOf((failed as Error).message), "network", "still said in the network's words");
});
});

test("an opening that offers no models logs its startup --log-file error lines before cleaning up stateDir and stays AgyNoCatalog when no googleapis.com dial failed", async () => {
  const { options, events, dump } = setup({ FAKE_AGY_OFFLINE: "100", FAKE_AGY_OFFLINE_LOG: "error" });
  const profile = { ...options.profile, access: { kind: "subscription" as const } };
  mkdirSync(dirname(agyToken(profile.home)), { recursive: true });
  writeFileSync(agyToken(profile.home), JSON.stringify({ token: { access_token: "ya29.consumer" }, auth_method: "consumer" }));
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  const heard: { message: string; fields: Record<string, unknown> }[] = [];
  hearLines((line) => void heard.push({ message: line.message, fields: line.fields as Record<string, unknown> }));
  let failed: unknown = null;
  try {
    const opening = driver.open({ ...options, profile, model: "gemini-3.1-pro" }, (e) => events.push(e)).then(() => assert.fail("opened"), (e) => (failed = e));
    for (const [i, wait] of AGY_CATALOG_RETRY_MS.entries()) {
      await Promise.race([time.begun(i + 1), opening]);
      await time.adjust(wait);
    }
    await opening;
  } finally {
    hearLines(null);
  }
  assert.ok(failed instanceof AgyNoCatalog, String(failed));
  assert.ok(!(failed instanceof AgyUnreached), "non-dial error stays AgyNoCatalog");
  const told = heard.filter((h) => h.message === "a process ended before it opened; its log's last errors");
  assert.ok(told.length >= 1, JSON.stringify(heard.map((h) => h.message)));
  assert.ok((told[0]!.fields.lines as string[]).some((l) => l.includes("HTTP 503 Service Unavailable")), JSON.stringify(told[0]!.fields.lines));
  const starts = readFileSync(dump, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  for (const s of starts) {
    assert.equal(existsSync(s.stateDir), false, "stateDir cleaned up");
  }
});

test("an opening that offers no models upgrades to AgyUnreached when its --log-file recorded a googleapis.com dial failure", async () => {
  const { options, events, dump } = setup({ FAKE_AGY_OFFLINE: "100", FAKE_AGY_OFFLINE_LOG: "unreached" });
  const profile = { ...options.profile, access: { kind: "subscription" as const } };
  mkdirSync(dirname(agyToken(profile.home)), { recursive: true });
  writeFileSync(agyToken(profile.home), JSON.stringify({ token: { access_token: "ya29.consumer" }, auth_method: "consumer" }));
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  const heard: { message: string; fields: Record<string, unknown> }[] = [];
  hearLines((line) => void heard.push({ message: line.message, fields: line.fields as Record<string, unknown> }));
  let failed: unknown = null;
  try {
    const opening = driver.open({ ...options, profile, model: "gemini-3.1-pro" }, (e) => events.push(e)).then(() => assert.fail("opened"), (e) => (failed = e));
    for (const [i, wait] of AGY_CATALOG_RETRY_MS.entries()) {
      await Promise.race([time.begun(i + 1), opening]);
      if (failed !== null) break;
      await time.adjust(wait);
    }
    await opening;
  } finally {
    hearLines(null);
  }
  assert.ok(failed instanceof AgyUnreached, String(failed));
  assert.equal(time.asked(), 0, "upgraded to AgyUnreached without waiting to retry");
  assert.equal((failed as { unreached?: boolean }).unreached, true);
  assert.match((failed as Error).message, /daily-cloudcode-pa\.googleapis\.com/);
  const told = heard.filter((h) => h.message === "a process ended before it opened; its log's last errors");
  assert.ok(told.length >= 1, JSON.stringify(heard.map((h) => h.message)));
  const starts = readFileSync(dump, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(starts.length, 1, "upgraded to AgyUnreached without retrying empty catalog");
  assert.equal(existsSync(starts[0].stateDir), false, "stateDir cleaned up");
});

test("a process whose log says it could not dial its backend as it opens fails its opening at once as the network, never waiting for the station's deadline nor opening again", async () => {
  const { options, dump } = setup({ FAKE_AGY_UNREACHED: "1" });
  const profile = { ...options.profile, access: { kind: "subscription" as const } };
  mkdirSync(dirname(agyToken(profile.home)), { recursive: true });
  writeFileSync(agyToken(profile.home), JSON.stringify({ token: { access_token: "ya29.consumer" }, auth_method: "consumer" }));
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  const heard: { message: string; fields: Record<string, unknown> }[] = [];
  hearLines((line) => void heard.push({ message: line.message, fields: line.fields as Record<string, unknown> }));
  let failed: unknown = null;
  try {
    await driver.open({ ...options, profile, model: "gemini-3.1-pro" }, () => {}).then(() => assert.fail("opened"), (e) => (failed = e));
  } finally {
    hearLines(null);
  }
  assert.ok(failed instanceof AgyUnreached, String(failed));
  assert.equal((failed as { unreached?: boolean }).unreached, true, "said to the program as its model service not reached");
  assert.match((failed as Error).message, /dial tcp: lookup daily-cloudcode-pa\.googleapis\.com: i\/o timeout/);
  assert.equal(failureOf((failed as Error).message), "network");
  assert.equal(isNonSessionOpenError(failed), true, "the conversation it resumes is kept");
  assert.equal(time.asked(), 0, "no wait to open again: a process opened again would wait on the same lookups");
  const starts = readFileSync(dump, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(starts.length, 1, "one process");
  assert.equal(existsSync(starts[0].stateDir), false, "its state directory gone with it");
  // Its log's last errors were said as it went (never a prompt: none was sent).
  const told = heard.find((h) => h.message === "a process ended before it opened; its log's last errors");
  assert.ok(told, JSON.stringify(heard.map((h) => h.message)));
  assert.deepEqual((told!.fields.lines as string[]).map((l) => l.slice(0, 5)), ["E1210", "E1210"]);
});

test("what an Antigravity CLI log says of its backend as it opens: only a dial that failed before a conversation was made, never one to this machine", () => {
  const head = "I1210 17:31:30.818812      51 boot.go:65] Booting backend (overlay=false)";
  const notSignedIn = "E1210 17:31:30.834655      98 errorreport.go:282] error getting token source: You are not logged into Antigravity.";
  const lookup = 'E1210 17:16:40.437252     176 errorreport.go:282] failed to get load code assist response: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": dial tcp: lookup daily-cloudcode-pa.googleapis.com: i/o timeout';
  const refused = 'W1210 17:16:40.437265     176 cache.go:201] Failed to refresh cache in background: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": dial tcp 142.250.66.10:443: connect: connection refused';
  const ownTools = "E1210 17:31:31.000000      51 mcp.go:90] failed to connect: dial tcp 127.0.0.1:40565: connect: connection refused";
  const created = "I1210 17:31:34.274596      51 server.go:1269] Created conversation fc7b1a64-1107-4e87-a62e-eb3d78bfbfc0 (backend=BACKEND_TYPE_UNSPECIFIED)";
  assert.equal(agyUnreached([head, notSignedIn].join("\n")), null, "not signed in yet is no dial");
  assert.match(agyUnreached([head, notSignedIn, lookup].join("\n"))!, /^failed to get load code assist response: .*i\/o timeout$/);
  assert.match(agyUnreached([head, refused].join("\n"))!, /connection refused$/);
  assert.equal(agyUnreached([head, ownTools].join("\n")), null, "the station's own tools are not its backend");
  assert.equal(agyUnreached([head, lookup, created].join("\n")), null, "once a conversation is made it opened");
  assert.equal(agyUnreached(lookup.replace(/^E/, "I")), null, "an error or a warning only");
  assert.deepEqual(agyUnopenedLines([head, notSignedIn, lookup, ""].join("\n")), [notSignedIn, lookup]);
});

test("a dial that failed is its model service not reached only where it names a googleapis.com host: one to a person's MCP server or a proxy never gives an opening up", () => {
  const head = "I1210 17:31:30.818812      51 boot.go:65] Booting backend (overlay=false)";
  const mcp = 'W1210 17:31:31.000000      51 mcp.go:90] failed to connect to MCP server "tracker": Post "https://mcp.example.net/sse": dial tcp 203.0.113.7:443: connect: connection refused';
  const proxy = "E1210 17:31:31.100000      51 transport.go:44] proxyconnect tcp: dial tcp: lookup proxy.example.net: i/o timeout";
  const code = 'E1210 17:16:40.437252     176 errorreport.go:282] failed to get load code assist response: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": dial tcp: lookup daily-cloudcode-pa.googleapis.com: i/o timeout';
  const key = 'W1210 17:16:41.000000     176 client.go:120] Post "https://generativelanguage.googleapis.com/v1beta/models": dial tcp 142.250.66.10:443: connect: connection refused';
  assert.equal(agyUnreached([head, mcp].join("\n")), null, "a person's own MCP server is not its model service");
  assert.equal(agyUnreached([head, proxy].join("\n")), null, "nor a proxy named alone");
  assert.match(agyUnreached([head, mcp, code].join("\n"))!, /daily-cloudcode-pa\.googleapis\.com: i\/o timeout$/);
  assert.match(agyUnreached([head, key].join("\n"))!, /connection refused$/, "an API key's model service too");
});

test("a process that ends by itself before it opened, its log saying it could not dial its model service, fails its opening as such, its log's errors said before its state directory goes", async () => {
  const { options, dump } = setup({ FAKE_AGY_UNREACHED: "exit" });
  const profile = { ...options.profile, access: { kind: "subscription" as const } };
  mkdirSync(dirname(agyToken(profile.home)), { recursive: true });
  writeFileSync(agyToken(profile.home), JSON.stringify({ token: { access_token: "ya29.consumer" }, auth_method: "consumer" }));
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  const heard: { message: string; fields: Record<string, unknown> }[] = [];
  hearLines((line) => void heard.push({ message: line.message, fields: line.fields as Record<string, unknown> }));
  let failed: unknown = null;
  try {
    await driver.open({ ...options, profile, model: "gemini-3.1-pro" }, () => {}).then(() => assert.fail("opened"), (e) => (failed = e));
  } finally {
    hearLines(null);
  }
  assert.ok(failed instanceof AgyUnreached, String(failed));
  assert.equal((failed as { unreached?: boolean }).unreached, true, "said to the program as its model service not reached");
  const starts = readFileSync(dump, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(starts.length, 1, "one process");
  assert.equal(existsSync(starts[0].stateDir), false, "its state directory gone with it");
  const told = heard.filter((h) => h.message === "a process ended before it opened; its log's last errors");
  assert.equal(told.length, 1, JSON.stringify(heard.map((h) => h.message)));
  assert.deepEqual((told[0]!.fields.lines as string[]).map((l) => l.slice(0, 5)), ["E1210", "E1210"]);
});

describe("agy parallel 2", { concurrency: 4 }, () => {
test("an opening given up (node.cancelOpen: timed out, stopped, closed) during its wait to open again ends there at once: no clock moved, no process started again", async () => {
  const { options, events, dump } = setup({ FAKE_AGY_OFFLINE: "100" });
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  const ac = new AbortController();
  let failed: unknown = null;
  const opening = driver.open({ ...options, model: "gemini-3.1-pro", signal: ac.signal }, (e) => events.push(e)).then(() => assert.fail("opened"), (e) => (failed = e));
  await Promise.race([time.begun(1), opening]);
  assert.equal(failed, null, String(failed));
  assert.equal(time.asked(), 1);
  ac.abort("cancelled");
  await opening;
  assert.match(String(failed), /open aborted/);
  assert.equal(readFileSync(dump + ".offline", "utf8"), "1", "no process opened again");
  assert.equal(time.asked(), 1, "no wait begun again");
  // (its clock moved past every wait after: still nothing started)
  await time.adjust(AGY_CATALOG_RETRY_MS.reduce((a, b) => a + b, 0));
  assert.equal(readFileSync(dump + ".offline", "utf8"), "1");
  assert.equal((driver as unknown as { live: Set<unknown> }).live.size, 0, "nothing of it kept");
});

test("an opening given up while its process starts fails at once, its process ended, and never waits to open again", async () => {
  const { options, dump } = setup({ FAKE_AGY_SILENT: "1" });
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  const ac = new AbortController();
  const opening = driver.open({ ...options, signal: ac.signal }, () => {});
  opening.catch(() => {});
  await until(() => existsSync(dump + ".rpc") && rpc(dump).some((m) => m.method === "initialize"));
  const [stuck] = [...(driver as unknown as { live: Set<unknown> }).live] as { runner(): string | undefined }[];
  const runner = stuck!.runner()!;
  ac.abort("cancelled");
  await assert.rejects(opening, /open aborted/);
  assert.equal(time.asked(), 0, "no wait to open again");
  assert.equal((driver as unknown as { live: Set<unknown> }).live.size, 0, "nothing of it kept");
  const { findRunner } = await import("../src/agents/process.ts");
  await until(async () => (await findRunner(data, runner)) === undefined);
  // Given up before it was asked: nothing started at all.
  const { options: before, dump: none } = setup();
  const gone = new AbortController();
  gone.abort("closed");
  await assert.rejects(driver.open({ ...before, signal: gone.signal }, () => {}), /open aborted/);
  assert.equal(existsSync(none), false, "no process started");
});

test("another model between turns is set in the running process; one it does not offer starts it again", async () => {
  const { options, events, driver, dump } = setup();
  const session = await driver.open(options, (e) => events.push(e));
  assert.equal(session.model, "gemini-3.5-flash");
  assert.equal(session.retune!({ ...options, model: "gemini-3.1-pro" }), true);
  assert.equal(session.retune!({ ...options, model: "not-offered" }), false);
  await session.prompt("hi");
  await until(() => ended(events).length === 1);
  assert.deepEqual(rpc(dump).filter((m) => m.method === "session/set_model").map((m) => m.params.modelId), ["gemini-3.1-pro"]);
  await session.dispose();
});

test("cancel, a signed-out account, an expired sign-in and a spent quota", async () => {
  const { options, events, driver } = setup();
  const s = await driver.open(options, (e) => events.push(e));
  assert.equal(await s.steer("idle"), false);
  await s.prompt("hold");
  assert.equal(await s.steer("hold-steer"), true);
  await s.abort();
  await until(() => ended(events).length === 1);
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "aborted" } });
  assert.equal(await s.steer("idle"), false);
  await s.prompt("expired");
  await until(() => ended(events).length === 2);
  assert.equal((ended(events)[1] as any).outcome.reason, "auth");
  await s.prompt("quota");
  await until(() => ended(events).length === 3);
  assert.equal((ended(events)[2] as any).outcome.reason, "rate_limit");
  // 1.5.9 says a spent quota only in words, its turn ended well (2026-11-15): still a limit, so the session moves on.
  await s.prompt("quota-said");
  await until(() => ended(events).length === 4);
  assert.deepEqual(ended(events)[3], { type: "turnEnded", outcome: { kind: "failed", reason: "rate_limit", message: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 56m33s." } });
  // It says so after the turn's calls too, its last words (2026-11-15): still a limit.
  await s.prompt("quota-after-calls");
  await until(() => ended(events).length === 5);
  assert.deepEqual(ended(events)[4], { type: "turnEnded", outcome: { kind: "failed", reason: "rate_limit", message: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 22m58s." } });
  await s.prompt("the quota");
  await until(() => ended(events).length === 6);
  assert.deepEqual(ended(events)[5], { type: "turnEnded", outcome: { kind: "completed" } });
  await s.dispose();
  const signedOut = setup({ FAKE_AGY_SIGNED_OUT: "1" });
  await assert.rejects(signedOut.driver.open(signedOut.options, () => {}), /Authentication required/);
  assert.equal(classifyFailure("Authentication required"), "auth");
  // What the model says of a quota is no notice: not the whole turn, not one line of the CLI's own.
  assert.equal(noticeFailure("Your quota resets in an hour."), null);
  assert.equal(noticeFailure("⚠ Check the quota:\nit is low."), null);
  assert.equal(noticeFailure("Summary:\n⚠ Your quota resets in an hour."), null);
  assert.equal(noticeFailure("⚠ Something else went wrong."), null);
  // Its words for a failure it does not name (a borrowed token run out under it, 2026-11-16): a failed turn, not last words,
  // even when streamed after partial text or a steered prompt.
  assert.equal(noticeFailure("⚠ Agent execution terminated due to error."), "other");
  assert.equal(noticeFailure("partial\n⚠ Agent execution terminated due to error.\n"), "other");
  assert.equal(noticeFailure("⚠ Authentication expired. Please log back in."), "auth");
  // A sign-in lent by another station run out under the process (1.5.9's words): a sign-in's failure, which reopens it.
  assert.equal(noticeFailure('⚠ agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": oauth2: token expired and refresh token is not set'), "auth");
  assert.equal(noticeFailure('partial\n⚠ agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": oauth2: token expired and refresh token is not set\n'), "auth");
  assert.equal(noticeFailure("⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials."), "auth");
  assert.equal(noticeFailure("partial\n⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.\n"), "auth");
  assert.equal(noticeFailure("⚠ agent executor error: unexpected EOF"), "other");
  // Its spent quota after the turn's own words (2026-11-24): a spent account, not the agent's last words.
  assert.equal(noticeFailure("⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 56m33s."), "rate_limit");
  assert.equal(noticeFailure("All 7 lines are still running.\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h46m59s.\n"), "rate_limit");
  // FB-91: third-party model quota reached (single line or after partial output).
  assert.equal(noticeFailure("⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 51h30m25s."), "rate_limit");
  assert.equal(noticeFailure("Checked the build log.\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 51h30m25s.\n"), "rate_limit");
});

// FB-80: `agy acp` stuck in a request upstream (46 minutes on streamGenerateContent at 0% CPU) never read 停止, and its
// turn held the session's queue for good.
const transcriptUsageCount = (home: string, id: string) => {
  const path = transcriptPath("agy", home, id);
  if (path === null || !existsSync(path)) return 0;
  const raw = readFileSync(path, "utf8");
  const lines = raw.endsWith("\n") ? raw.slice(0, -1).split("\n") : raw.split("\n").slice(0, -1);
  let count = 0;
  for (const line of lines) {
    if (line.length === 0) continue;
    try {
      if (JSON.parse(line)?.type === "usage") count++;
    } catch {}
  }
  return count;
};
const keptEnd = (home: string, id: string) => {
  const lines = readFileSync(transcriptPath("agy", home, id)!, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return lines.filter((l) => l.type === "end").at(-1);
};

test("a turn asked to stop whose process never stops it ends aborted, its process ended once STOP_GRACE_MS passes, or at once when asked again (FB-80)", async () => {
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  const { options, events } = setup();
  const s = await driver.open(options, (e) => events.push(e));
  await s.prompt("deaf");
  await until(() => heardDelta(events, "first "));
  await s.abort();
  await settle(5);
  await time.adjust(STOP_GRACE_MS - 1);
  await settle(20);
  assert.deepEqual(ended(events), [], "still given its time to stop");
  assert.equal(closed(events), false);
  await time.adjust(1);
  await until(() => closed(events));
  assert.deepEqual(ended(events), [{ type: "turnEnded", outcome: { kind: "aborted" } }]);
  assert.equal(keptEnd(options.profile.home, s.id()).status, "cancelled");
  await assert.rejects(s.prompt("again"), /closed/);

  // 停止 pressed again: ended at once, no clock moved.
  const again = setup();
  const s2 = await driver.open(again.options, (e) => again.events.push(e));
  await s2.prompt("deaf");
  await until(() => heardDelta(again.events, "first "));
  await s2.abort();
  await s2.abort();
  await until(() => closed(again.events));
  assert.deepEqual(ended(again.events), [{ type: "turnEnded", outcome: { kind: "aborted" } }]);
  assert.equal(keptEnd(again.options.profile.home, s2.id()).status, "cancelled");
});

test("an agy turn with agyFastReset that hears nothing for AGY_STALL_MS with no call open fails as stalled, its process ended; one with a call open may be quiet for longer (FB-80)", async () => {
  assert.equal(ACP_STALL_MS, 15 * 60_000);
  assert.equal(AGY_STALL_MS, 4 * 60_000);
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  // A call open (a long command), taken over across a handover too: quiet for twice as long while open, then ended once
  // the call completes and AGY_STALL_MS passes with nothing else heard.
  const busy = setup({}, { agyFastReset: true });
  const s1 = await driver.open(busy.options, (e) => busy.events.push(e));
  await s1.prompt("deaf-call");
  await until(() => busy.events.some((e) => e.type === "live" && e.event.kind === "start" && e.event.step === "tool"));
  await settle(5);
  await time.adjust(AGY_STALL_MS * 2);
  await settle(20);
  assert.deepEqual(ended(busy.events), []);
  assert.equal(closed(busy.events), false);
  await driver.freeze();
  const snap = s1.snapshot();
  s1.detach();
  await allLeft();
  const next = new AgyDriver({ data, clock: time.clock });
  drivers.push(next);
  const later: RuntimeEvent[] = [];
  const adopted = await next.adopt(busy.options, snap, (e) => later.push(e));
  await settle(5);
  await time.adjust(AGY_STALL_MS * 2);
  await settle(20);
  assert.deepEqual(ended(later), [], "seeded open call still holds off the stall deadline");
  adopted.hostedProc().write(JSON.stringify({ jsonrpc: "2.0", method: "test/finish-call" }));
  await until(() => later.some((e) => e.type === "live" && e.event.kind === "end" && e.event.id === "call:d1"));
  await settle(5);
  await time.adjust(AGY_STALL_MS);
  await until(() => closed(later));
  assert.deepEqual(ended(later), [{ type: "turnEnded", outcome: { kind: "failed", reason: "network", message: `Antigravity CLI heard nothing from its model for ${AGY_STALL_MS / 60_000} minutes with no tool running: its process was ended`, stalled: true } }]);

  // Nothing open: ended once AGY_STALL_MS passes since it heard something last.
  const { options, events } = setup({}, { agyFastReset: true });
  const s = await driver.open(options, (e) => events.push(e));
  await s.prompt("deaf");
  await until(() => heardDelta(events, "first "));
  await settle(5);
  await time.adjust(AGY_STALL_MS - 1);
  await settle(20);
  assert.deepEqual(ended(events), [], "not yet");
  await time.adjust(1);
  await until(() => closed(events));
  assert.deepEqual(ended(events), [{ type: "turnEnded", outcome: { kind: "failed", reason: "network", message: `Antigravity CLI heard nothing from its model for ${AGY_STALL_MS / 60_000} minutes with no tool running: its process was ended`, stalled: true } }]);
  assert.equal(keptEnd(options.profile.home, s.id()).status, "error");
});

test("backgrounded agy tool calls do not disarm the stall watchdog (during turn, across handover, and after steering)", async () => {
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  const expectedStall = {
    type: "turnEnded",
    outcome: {
      kind: "failed",
      reason: "network",
      message: `Antigravity CLI heard nothing from its model for ${AGY_STALL_MS / 60_000} minutes with no tool running: its process was ended`,
      stalled: true,
    },
  };

  // 1. Backgrounded tool call stays in_progress while the model resumes thinking, then stalls silently.
  const bg = setup({}, { agyFastReset: true });
  const s1 = await driver.open(bg.options, (e) => bg.events.push(e));
  await s1.prompt("deaf-bg-call");
  await until(() => heardDelta(bg.events, "continuing after background"));
  await settle(5);
  await time.adjust(AGY_STALL_MS - 1);
  await settle(20);
  assert.deepEqual(ended(bg.events), [], "not stalled before AGY_STALL_MS");
  await time.adjust(1);
  await until(() => closed(bg.events));
  assert.deepEqual(ended(bg.events), [expectedStall], "backgrounded call does not disarm stall deadline");

  // 2. Handover with ONLY a backgrounded call in live.open/live.background still stalls at AGY_STALL_MS.
  const bgHand = setup({}, { agyFastReset: true });
  const s2 = await driver.open(bgHand.options, (e) => bgHand.events.push(e));
  await s2.prompt("deaf-bg-call");
  await until(() => heardDelta(bgHand.events, "continuing after background"));
  await driver.freeze();
  const bgSnap = s2.snapshot();
  assert.deepEqual(bgSnap.live.background, ["call:bg1"], "snapshot preserves live.background");
  s2.detach();
  await allLeft();
  const next1 = new AgyDriver({ data, clock: time.clock });
  drivers.push(next1);
  const bgLater: RuntimeEvent[] = [];
  await next1.adopt(bgHand.options, bgSnap, (e) => bgLater.push(e));
  await settle(5);
  await time.adjust(AGY_STALL_MS);
  await until(() => closed(bgLater));
  assert.deepEqual(ended(bgLater), [expectedStall], "seeded backgrounded call does not disarm stall after handover");

  // 3. Handover with BOTH a backgrounded call (bg1) and a foreground call (d1): holds off while d1 runs,
  //    then stalls at AGY_STALL_MS once d1 finishes even though bg1 remains open.
  const mixed = setup({}, { agyFastReset: true });
  const s3 = await driver.open(mixed.options, (e) => mixed.events.push(e));
  await s3.prompt("deaf-bg-and-fg");
  await until(() => mixed.events.some((e) => e.type === "live" && e.event.kind === "start" && e.event.id === "call:d1"));
  await driver.freeze();
  const mixedSnap = s3.snapshot();
  assert.deepEqual(mixedSnap.live.background, ["call:bg1"], "mixed snapshot marks only bg1 as backgrounded");
  s3.detach();
  await allLeft();
  const next2 = new AgyDriver({ data, clock: time.clock });
  drivers.push(next2);
  const mixedLater: RuntimeEvent[] = [];
  const adoptedMixed = await next2.adopt(mixed.options, mixedSnap, (e) => mixedLater.push(e));
  await settle(5);
  await time.adjust(AGY_STALL_MS * 2);
  await settle(20);
  assert.deepEqual(ended(mixedLater), [], "foreground call d1 still holds off stall deadline");
  adoptedMixed.hostedProc().write(JSON.stringify({ jsonrpc: "2.0", method: "test/finish-call" }));
  await until(() => mixedLater.some((e) => e.type === "live" && e.event.kind === "end" && e.event.id === "call:d1"));
  await settle(5);
  await time.adjust(AGY_STALL_MS);
  await until(() => closed(mixedLater));
  assert.deepEqual(ended(mixedLater), [expectedStall], "finishing foreground call re-arms stall while bg1 remains open");

  // 4. Steering into a turn with an open call (promptTakeover) clears the backgrounded call on superseded prompt answer.
  const steered = setup({}, { agyFastReset: true });
  const s4 = await driver.open(steered.options, (e) => steered.events.push(e));
  await s4.prompt("hold-bg-call");
  await until(() => steered.events.some((e) => e.type === "live" && e.event.kind === "start" && e.event.id === "call:bg1"));
  await settle(5);
  await time.adjust(AGY_STALL_MS * 2);
  await settle(20);
  assert.deepEqual(ended(steered.events), [], "foreground call holds off stall before steering");
  const usageBeforeSteer = transcriptUsageCount(steered.options.profile.home, s4.id());
  assert.equal(await s4.steer("deaf-silent"), true);
  // Wait for fake/agy.mjs's superseded prompt reply (`reply(prev)` -> `AgySession.ignored` -> transcript `usage`
  // record) rather than `phase: "requesting"` (which `acpInject` emits immediately before `fake/agy.mjs` replies),
  // then drain HostedProcess so `AcpSession.#watch` and post-settled `#armStall` have finished.
  await until(() => transcriptUsageCount(steered.options.profile.home, s4.id()) > usageBeforeSteer);
  await s4.hostedProc().drained();
  await settle(5);
  await time.adjust(AGY_STALL_MS - 1);
  await settle(20);
  assert.deepEqual(ended(steered.events), [], "not stalled before AGY_STALL_MS after steering");
  // An empty offset-ack batch (e.g. from an ignored `user_message_chunk` arriving before the prior batch's ack)
  // must not reset the stall watchdog or defer the deadline past AGY_STALL_MS.
  await (s4 as unknown as { heardHosted(h: { to: number; events: unknown[]; lines?: unknown[] }): unknown }).heardHosted({ to: 999_999, events: [], lines: [] });
  await settle(5);
  await time.adjust(1);
  await until(() => closed(steered.events));
  assert.deepEqual(ended(steered.events), [expectedStall], "superseded prompt answer clears backgrounded call and arms stall");
});

test("agy defaults to 15-minute ACP_STALL_MS without auto-reopen or backgrounded-call re-arming when agyFastReset is off", async () => {
  const { Hub } = await import("../src/sessions/hub.ts");
  const { InternalChat } = await import("../src/sessions/internal.ts");
  const { FakeChat, message, settle: hubSettle } = await import("./hub-fakes.ts");
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);

  // 1. Default (agyFastReset absent): survives AGY_STALL_MS, stalls at ACP_STALL_MS (15m) with no stalled flag.
  const def = setup();
  const s1 = await driver.open(def.options, (e) => def.events.push(e));
  await s1.prompt("deaf");
  await until(() => heardDelta(def.events, "first "));
  await settle(5);
  await time.adjust(AGY_STALL_MS);
  await settle(20);
  assert.deepEqual(ended(def.events), [], "default agy must not stall at 4-min AGY_STALL_MS");
  await time.adjust(ACP_STALL_MS - AGY_STALL_MS - 1);
  await settle(20);
  assert.deepEqual(ended(def.events), [], "default agy still alive 1 ms before 15-min ACP_STALL_MS");
  await time.adjust(1);
  await until(() => closed(def.events));
  const out1 = ended(def.events)[0]?.outcome;
  assert.equal(out1?.kind, "failed");
  if (out1?.kind === "failed") {
    assert.equal(out1.reason, "network");
    assert.equal("stalled" in out1, false, "default agy must not set stalled: true");
    assert.equal(out1.silent, true, "default agy stall is left to a person, never tried again by itself");
    assert.match(out1.message, /15 minutes/);
  }

  // 2. Explicit agyFastReset: false + backgrounded call: stays in #calls (does not re-arm stall timer)
  //    and handover preserves fastReset: false.
  const offBg = setup({}, { agyFastReset: false });
  const s2 = await driver.open(offBg.options, (e) => offBg.events.push(e));
  await s2.prompt("deaf-bg-call");
  await until(() => heardDelta(offBg.events, "continuing after background"));
  await settle(5);
  await time.adjust(ACP_STALL_MS * 2);
  await settle(20);
  assert.deepEqual(ended(offBg.events), [], "backgrounded call stays in #calls when agyFastReset is off");
  await driver.freeze();
  const offSnap = s2.snapshot();
  assert.equal((offSnap as { fastReset?: boolean }).fastReset, false, "snapshot preserves fastReset: false");
  s2.detach();
  await allLeft();
  const nextOff = new AgyDriver({ data, clock: time.clock });
  drivers.push(nextOff);
  const offLater: RuntimeEvent[] = [];
  const s2Adopted = await nextOff.adopt(offBg.options, offSnap, (e) => offLater.push(e));
  await settle(5);
  await time.adjust(ACP_STALL_MS * 2);
  await settle(20);
  assert.deepEqual(ended(offLater), [], "handed-over backgrounded call still holds off stall when agyFastReset is off");
  s2Adopted.hostedProc().write(JSON.stringify({ jsonrpc: "2.0", method: "test/finish-bg" }));
  await until(() => offLater.some((e) => e.type === "live" && e.event.kind === "end" && e.event.id === "call:bg1"));
  await settle(5);
  await time.adjust(AGY_STALL_MS);
  await settle(20);
  assert.deepEqual(ended(offLater), [], "after bg1 finishes with agyFastReset off, does not stall at 4m");
  await time.adjust(ACP_STALL_MS - AGY_STALL_MS);
  await until(() => closed(offLater));
  const out2 = ended(offLater)[0]?.outcome;
  assert.equal(out2?.kind, "failed");
  if (out2?.kind === "failed") {
    assert.equal("stalled" in out2, false, "handed-over agyFastReset=false must not auto-reopen");
    assert.match(out2.message, /15 minutes/);
  }

  // 3. Hub with agyFastReset unset does not auto-reopen at 4m and fails directly at 15m after a single open.
  const hubDir = mkdtempSync(join(data, "hub-agy-default-off-"));
  const dump = join(hubDir, "dump");
  const home = join(hubDir, "homes", "ag");
  mkdirSync(home, { recursive: true });
  const cfg = hubConfig(
    {
      askToName: false,
      profiles: [{ id: "ag", runtime: "agy", home, access: { kind: "api-provider", provider: "google", key: "gemini-key" }, env: { PATH: fake, FAKE_DUMP: dump } }],
      connects: [{ id: "cl", bind: { runtime: "agy" } }],
    },
    hubDir,
  );
  const store = Store.open(join(hubDir, "stillfail.db"));
  const chat = new FakeChat("UBOT");
  const hubTime = testClock();
  const hubDriver = new AgyDriver({ data: hubDir, clock: hubTime.clock });
  let openCount = 0;
  const sessions = openings();
  const origOpen = hubDriver.open.bind(hubDriver);
  hubDriver.open = (options, events) => {
    openCount++;
    sessions.opened();
    return origOpen(options, (ev) => {
      if (ev.type === "closed") sessions.closed();
      events(ev);
    });
  };
  const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "cl" ? chat : undefined), drivers: [hubDriver], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat() });
  hub.skillsLinker = async () => "";
  try {
    cfg.maxNudges = 0;
    writeFileSync(dump + ".deaf-silent-times", "1");
    await hub.accept("cl", message({ text: "default-off-check" }));
    await until(() => wentDeaf(dump) === 1);
    await settle(20);
    await hubTime.adjust(AGY_STALL_MS);
    await hubSettle();
    assert.equal(openCount, 1, "default agy must not reopen at AGY_STALL_MS");
    assert.equal(chat.texts().length, 0, "no failure posted at 4m");
    await hubTime.adjust(ACP_STALL_MS - AGY_STALL_MS);
    await until(() => !store.listSessions()[0]!.running && chat.texts().some((t) => t.includes("heard nothing") || t.includes("15 minutes")));
    await hubSettle();
    assert.equal(openCount, 1, "default agy surfaces 15m failure directly without auto-reopen");
  } finally {
    await hub.shutdown();
    await hubDriver.shutdown();
    await sessions.allClosed();
    store.close();
  }
});

test("agyFastReset passive wait after assistant text on a backgrounded call is bounded by ACP_STALL_MS and re-arms on end, thinking, foreground tool, steer, and handover", async () => {
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  const expectedFastStall = {
    type: "turnEnded",
    outcome: {
      kind: "failed",
      reason: "network",
      message: `Antigravity CLI heard nothing from its model for ${AGY_STALL_MS / 60_000} minutes with no tool running: its process was ended`,
      stalled: true,
    },
  };
  const expectedCeilingStall = {
    type: "turnEnded",
    outcome: {
      kind: "failed",
      reason: "network",
      message: `Antigravity CLI heard nothing from its model for ${ACP_STALL_MS / 60_000} minutes while waiting on a backgrounded call: its process was ended`,
      silent: true,
    },
  };

  // 1 & 2. Assistant text after a backgrounded call steps up from 4m to 15m ceiling (and hits 15m if bg call hangs forever).
  const hung = setup({}, { agyFastReset: true });
  const sHung = await driver.open(hung.options, (e) => hung.events.push(e));
  await sHung.prompt("deaf-bg-text");
  await until(() => heardDelta(hung.events, "Waiting for background workflow..."));
  await settle(5);
  await time.adjust(AGY_STALL_MS * 2);
  await settle(20);
  assert.deepEqual(ended(hung.events), [], "passive wait after assistant text is not killed at 4m or 8m");
  await time.adjust(ACP_STALL_MS - AGY_STALL_MS * 2 - 1);
  await settle(20);
  assert.deepEqual(ended(hung.events), [], "passive wait still alive 1 ms before 15m ceiling");
  await time.adjust(1);
  await until(() => closed(hung.events));
  assert.deepEqual(ended(hung.events), [expectedCeilingStall], "hung backgrounded call hits 15-minute ACP_STALL_MS ceiling without auto-reopen");

  // 3. Backgrounded call `end` clears passive wait and re-arms the 4-minute watchdog.
  const onEnd = setup({}, { agyFastReset: true });
  const sEnd = await driver.open(onEnd.options, (e) => onEnd.events.push(e));
  await sEnd.prompt("deaf-bg-text");
  await until(() => heardDelta(onEnd.events, "Waiting for background workflow..."));
  await settle(5);
  await time.adjust(AGY_STALL_MS * 2);
  await settle(20);
  assert.deepEqual(ended(onEnd.events), [], "alive during passive wait before bg1 ends");
  sEnd.hostedProc().write(JSON.stringify({ jsonrpc: "2.0", method: "test/finish-bg" }));
  await until(() => onEnd.events.some((e) => e.type === "live" && e.event.kind === "end" && e.event.id === "call:bg1"));
  await settle(5);
  await time.adjust(AGY_STALL_MS - 1);
  await settle(20);
  assert.deepEqual(ended(onEnd.events), [], "not stalled 1 ms before AGY_STALL_MS after bg1 ends");
  await time.adjust(1);
  await until(() => closed(onEnd.events));
  assert.deepEqual(ended(onEnd.events), [expectedFastStall], "bg1 end re-arms 4m watchdog");

  // 4. New thinking clears passive wait and re-arms the 4-minute watchdog even while bg1 stays open.
  const onThink = setup({}, { agyFastReset: true });
  const sThink = await driver.open(onThink.options, (e) => onThink.events.push(e));
  await sThink.prompt("deaf-bg-text");
  await until(() => heardDelta(onThink.events, "Waiting for background workflow..."));
  await settle(5);
  await time.adjust(AGY_STALL_MS * 2);
  await settle(20);
  assert.deepEqual(ended(onThink.events), [], "alive during passive wait before thinking");
  sThink.hostedProc().write(JSON.stringify({ jsonrpc: "2.0", method: "test/emit-thinking" }));
  await until(() => heardDelta(onThink.events, "resuming thinking"));
  await settle(5);
  await time.adjust(AGY_STALL_MS - 1);
  await settle(20);
  assert.deepEqual(ended(onThink.events), [], "not stalled 1 ms before AGY_STALL_MS after thinking");
  await time.adjust(1);
  await until(() => closed(onThink.events));
  assert.deepEqual(ended(onThink.events), [expectedFastStall], "new thinking re-arms 4m watchdog while bg1 remains open");

  // 5. New foreground tool clears passive wait, holds while open, then re-arms 4m watchdog on completion while bg1 stays open.
  const onFg = setup({}, { agyFastReset: true });
  const sFg = await driver.open(onFg.options, (e) => onFg.events.push(e));
  await sFg.prompt("deaf-bg-text");
  await until(() => heardDelta(onFg.events, "Waiting for background workflow..."));
  await settle(5);
  sFg.hostedProc().write(JSON.stringify({ jsonrpc: "2.0", method: "test/start-fg" }));
  await until(() => onFg.events.some((e) => e.type === "live" && e.event.kind === "start" && e.event.id === "call:fg2"));
  await settle(5);
  await time.adjust(ACP_STALL_MS * 2);
  await settle(20);
  assert.deepEqual(ended(onFg.events), [], "foreground tool fg2 holds off even 30m while open");
  sFg.hostedProc().write(JSON.stringify({ jsonrpc: "2.0", method: "test/finish-fg" }));
  await until(() => onFg.events.some((e) => e.type === "live" && e.event.kind === "end" && e.event.id === "call:fg2"));
  await settle(5);
  await time.adjust(AGY_STALL_MS - 1);
  await settle(20);
  assert.deepEqual(ended(onFg.events), [], "not stalled 1 ms before AGY_STALL_MS after fg2 ends");
  await time.adjust(1);
  await until(() => closed(onFg.events));
  assert.deepEqual(ended(onFg.events), [expectedFastStall], "fg2 completion re-arms 4m watchdog while bg1 remains open");

  // 6. Steer clears passive wait and re-arms the 4-minute watchdog immediately.
  const onSteer = setup({}, { agyFastReset: true });
  const sSteer = await driver.open(onSteer.options, (e) => onSteer.events.push(e));
  await sSteer.prompt("deaf-bg-text");
  await until(() => heardDelta(onSteer.events, "Waiting for background workflow..."));
  await settle(5);
  await time.adjust(AGY_STALL_MS * 2);
  await settle(20);
  assert.deepEqual(ended(onSteer.events), [], "alive during passive wait before steer");
  const usageBeforeSteer = transcriptUsageCount(onSteer.options.profile.home, sSteer.id());
  assert.equal(await sSteer.steer("deaf-silent"), true);
  // Wait for fake/agy.mjs's superseded prompt reply (`reply(prev)` -> `AgySession.ignored` -> transcript `usage`
  // record) rather than `phase: "requesting"` (which `acpInject` emits immediately before `fake/agy.mjs` replies),
  // then drain HostedProcess so `AcpSession.#watch` and post-settled `#armStall` have finished.
  await until(() => transcriptUsageCount(onSteer.options.profile.home, sSteer.id()) > usageBeforeSteer);
  await sSteer.hostedProc().drained();
  await settle(5);
  await time.adjust(AGY_STALL_MS - 1);
  await settle(20);
  assert.deepEqual(ended(onSteer.events), [], "not stalled 1 ms before AGY_STALL_MS after steer");
  await time.adjust(1);
  await until(() => closed(onSteer.events));
  assert.deepEqual(ended(onSteer.events), [expectedFastStall], "steer clears passive wait and re-arms 4m watchdog");

  // 7a. Handover seeding mid-passive-wait preserves fastReset=true + 15m ceiling, then bg1 end re-arms 4m watchdog.
  const hoEnd = setup({}, { agyFastReset: true });
  const sHoEnd = await driver.open(hoEnd.options, (e) => hoEnd.events.push(e));
  await sHoEnd.prompt("deaf-bg-text");
  await until(() => heardDelta(hoEnd.events, "Waiting for background workflow..."));
  await driver.freeze();
  const hoEndSnap = sHoEnd.snapshot();
  assert.equal((hoEndSnap as { fastReset?: boolean }).fastReset, true, "snapshot preserves fastReset: true");
  assert.deepEqual(hoEndSnap.live.background, ["call:bg1"], "snapshot preserves live.background");
  assert.ok(typeof hoEndSnap.live.said === "string" && hoEndSnap.live.said.endsWith("/text"), "snapshot preserves live.said ending in /text");
  sHoEnd.detach();
  await allLeft();
  const nextHoEnd = new AgyDriver({ data, clock: time.clock });
  drivers.push(nextHoEnd);
  const hoEndLater: RuntimeEvent[] = [];
  const adoptedHoEnd = await nextHoEnd.adopt(hoEnd.options, hoEndSnap, (e) => hoEndLater.push(e));
  await settle(5);
  await time.adjust(AGY_STALL_MS * 2);
  await settle(20);
  assert.deepEqual(ended(hoEndLater), [], "handed-over passive wait survives 8m");
  adoptedHoEnd.hostedProc().write(JSON.stringify({ jsonrpc: "2.0", method: "test/finish-bg" }));
  await until(() => hoEndLater.some((e) => e.type === "live" && e.event.kind === "end" && e.event.id === "call:bg1"));
  await settle(5);
  await time.adjust(AGY_STALL_MS);
  await until(() => closed(hoEndLater));
  assert.deepEqual(ended(hoEndLater), [expectedFastStall], "bg1 end after handover re-arms 4m watchdog");

  // 7b. Handover seeding mid-passive-wait with hung bg1 still hits 15-minute ACP_STALL_MS ceiling.
  const hoHung = setup({}, { agyFastReset: true });
  const sHoHung = await driver.open(hoHung.options, (e) => hoHung.events.push(e));
  await sHoHung.prompt("deaf-bg-text");
  await until(() => heardDelta(hoHung.events, "Waiting for background workflow..."));
  await driver.freeze();
  const hoHungSnap = sHoHung.snapshot();
  sHoHung.detach();
  await allLeft();
  const nextHoHung = new AgyDriver({ data, clock: time.clock });
  drivers.push(nextHoHung);
  const hoHungLater: RuntimeEvent[] = [];
  await nextHoHung.adopt(hoHung.options, hoHungSnap, (e) => hoHungLater.push(e));
  await settle(5);
  await time.adjust(ACP_STALL_MS - 1);
  await settle(20);
  assert.deepEqual(ended(hoHungLater), [], "handed-over passive wait still alive 1 ms before 15m ceiling");
  await time.adjust(1);
  await until(() => closed(hoHungLater));
  assert.deepEqual(ended(hoHungLater), [expectedCeilingStall], "handed-over hung bg1 hits 15m ACP_STALL_MS ceiling");

  // 7c. Cross-config handover (true -> false): snapshot fastReset=true must be restored BEFORE #seed() so call:bg1
  //     goes to #bgCalls (15m passive-wait ceiling) instead of #calls (hanging forever).
  const hoT2f = setup({}, { agyFastReset: true });
  const sHoT2f = await driver.open(hoT2f.options, (e) => hoT2f.events.push(e));
  await sHoT2f.prompt("deaf-bg-text");
  await until(() => heardDelta(hoT2f.events, "Waiting for background workflow..."));
  await driver.freeze();
  const hoT2fSnap = sHoT2f.snapshot();
  assert.equal((hoT2fSnap as { fastReset?: boolean }).fastReset, true, "true->false snapshot preserves fastReset: true");
  sHoT2f.detach();
  await allLeft();
  const nextT2f = new AgyDriver({ data, clock: time.clock });
  drivers.push(nextT2f);
  const hoT2fLater: RuntimeEvent[] = [];
  const t2fOpts: OpenOptions = { ...hoT2f.options, profile: { ...hoT2f.options.profile, agyFastReset: false } };
  await nextT2f.adopt(t2fOpts, hoT2fSnap, (e) => hoT2fLater.push(e));
  await settle(5);
  await time.adjust(AGY_STALL_MS * 2);
  await settle(20);
  assert.deepEqual(ended(hoT2fLater), [], "true->false passive wait survives 8m");
  await time.adjust(ACP_STALL_MS - AGY_STALL_MS * 2);
  await until(() => closed(hoT2fLater));
  assert.deepEqual(ended(hoT2fLater), [expectedCeilingStall], "true->false handover cuts off hung bg1 at 15m ACP_STALL_MS ceiling");

  // 7d. Cross-config handover (false -> true): snapshot fastReset=false must be restored BEFORE #seed() so call:bg1
  //     stays in #calls (never enters passive-wait ceiling), and after bg1 ends it still uses 15m without auto-reopen.
  const hoF2t = setup({}, { agyFastReset: false });
  const sHoF2t = await driver.open(hoF2t.options, (e) => hoF2t.events.push(e));
  await sHoF2t.prompt("deaf-bg-text");
  await until(() => heardDelta(hoF2t.events, "Waiting for background workflow..."));
  await driver.freeze();
  const hoF2tSnap = sHoF2t.snapshot();
  assert.equal((hoF2tSnap as { fastReset?: boolean }).fastReset, false, "false->true snapshot preserves fastReset: false");
  sHoF2t.detach();
  await allLeft();
  const nextF2t = new AgyDriver({ data, clock: time.clock });
  drivers.push(nextF2t);
  const hoF2tLater: RuntimeEvent[] = [];
  const f2tOpts: OpenOptions = { ...hoF2t.options, profile: { ...hoF2t.options.profile, agyFastReset: true } };
  const adoptedF2t = await nextF2t.adopt(f2tOpts, hoF2tSnap, (e) => hoF2tLater.push(e));
  await settle(5);
  await time.adjust(ACP_STALL_MS * 2);
  await settle(20);
  assert.deepEqual(ended(hoF2tLater), [], "false->true handover keeps call:bg1 in #calls without arming 15m ceiling");
  adoptedF2t.hostedProc().write(JSON.stringify({ jsonrpc: "2.0", method: "test/finish-bg" }));
  await until(() => hoF2tLater.some((e) => e.type === "live" && e.event.kind === "end" && e.event.id === "call:bg1"));
  await settle(5);
  await time.adjust(AGY_STALL_MS);
  await settle(20);
  assert.deepEqual(ended(hoF2tLater), [], "false->true handover does not use 4m watchdog after bg1 ends");
  await time.adjust(ACP_STALL_MS - AGY_STALL_MS);
  await until(() => closed(hoF2tLater));
  assert.deepEqual(
    ended(hoF2tLater),
    [{ type: "turnEnded", outcome: { kind: "failed", reason: "network", message: "Antigravity CLI heard nothing from its model for 15 minutes with no tool running: its process was ended", silent: true } }],
    "false->true handover stalls at 15m without stalled: true after bg1 ends",
  );
});

test("non-agy ACP session keeps 15-minute stall timeout and omits stalled flag so it surfaces the failure notice immediately", async () => {
  const { AcpDriver, AcpSession } = await import("../src/agents/acp.ts");
  const { driverCapabilities } = await import("../src/agents/runtime.ts");
  const time = testClock();
  class PlainAcpSession extends AcpSession {}
  class PlainAcpDriver extends AcpDriver<PlainAcpSession> {
    runtime(): "devin" {
      return "devin";
    }
    capabilities() {
      return driverCapabilities("devin");
    }
    protected session(_options: OpenOptions, events: (event: RuntimeEvent) => void) {
      return new PlainAcpSession(this, events);
    }
    protected starting(options: OpenOptions) {
      const profileEnv = (options.profile.env as Record<string, string> | undefined) ?? {};
      return {
        command: "agy",
        args: ["acp"],
        env: { ...(process.env as Record<string, string>), ...profileEnv },
      };
    }
  }
  const plainDriver = new PlainAcpDriver(data, undefined, time.clock);
  try {
    const plain = setup();
    const s = await plainDriver.open(plain.options, (e) => plain.events.push(e));
    await s.prompt("deaf");
    await until(() => heardDelta(plain.events, "first "));
    await settle(5);
    await time.adjust(AGY_STALL_MS);
    await settle(20);
    assert.deepEqual(ended(plain.events), [], "non-agy ACP runtime does not stall at AGY_STALL_MS");
    await time.adjust(ACP_STALL_MS - AGY_STALL_MS - 1);
    await settle(20);
    assert.deepEqual(ended(plain.events), [], "still open 1 ms before ACP_STALL_MS");
    await time.adjust(1);
    await until(() => closed(plain.events));
    const endEvents = ended(plain.events);
    assert.equal(endEvents.length, 1);
    const outcome = endEvents[0]!.outcome;
    assert.equal(outcome.kind, "failed");
    assert.equal(outcome.reason, "network");
    assert.equal("stalled" in outcome, false, "non-agy stall must not set stalled: true");
    assert.equal(outcome.kind === "failed" && outcome.silent, true, "left to a person, never tried again by itself");
    assert.match(outcome.message, /15 minutes/);
  } finally {
    await plainDriver.shutdown();
  }
});

test("hub automatically reopens and continues silently stalled agy turns (zero-output, mid-turn, and cap exhaustion)", async () => {
  const { Hub } = await import("../src/sessions/hub.ts");
  const { InternalChat } = await import("../src/sessions/internal.ts");
  const { FakeChat, message, reply, settle: hubSettle } = await import("./hub-fakes.ts");
  const hubDir = mkdtempSync(join(data, "hub-agy-stall-"));
  const dump = join(hubDir, "dump");
  const home = join(hubDir, "homes", "ag");
  mkdirSync(home, { recursive: true });
  const raw = {
    askToName: false,
    profiles: [{ id: "ag", runtime: "agy", home, access: { kind: "api-provider", provider: "google", key: "gemini-key" }, agyFastReset: true, env: { PATH: fake, FAKE_DUMP: dump } }],
    connects: [{ id: "cl", bind: { runtime: "agy" } }],
  };
  const cfg = hubConfig(raw, hubDir);
  const store = Store.open(join(hubDir, "stillfail.db"));
  const chat = new FakeChat("UBOT");
  const time = testClock();
  const driver = new AgyDriver({ data: hubDir, clock: time.clock });
  const sessions = openings();
  let heardFirstChunks = 0;
  // How many waits were begun on the clock as the station heard each "first " chunk: a turn's stall deadline is armed
  // after what it heard (acp.ts `heardHosted`), and moving the clock reaches only a deadline already armed.
  const askedAtFirstChunk: number[] = [];
  const open = driver.open.bind(driver);
  driver.open = (options, events) => {
    sessions.opened();
    return open(options, (event) => {
      if (event.type === "closed") sessions.closed();
      if (event.type === "live" && event.event.kind === "delta" && event.event.text.includes("first ")) {
        heardFirstChunks++;
        askedAtFirstChunk.push(time.asked());
      }
      events(event);
    });
  };
  // The `n`th "first " chunk heard, counted from the test's start, and the stall deadline armed after it on the clock.
  // Counted from the start, not from a count read when the last turn ended: the chunks reach the station apart from
  // the turn's end (sessions_actors), so a chunk of the turn before can come after it.
  const armedAfterChunk = async (n: number) => {
    await until(() => heardFirstChunks >= n);
    assert.equal(heardFirstChunks, n, "no chunk beyond the one waited for");
    await time.begun(askedAtFirstChunk[n - 1]! + 1);
  };
  const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "cl" ? chat : undefined), drivers: [driver], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat() });
  hub.skillsLinker = async () => "";
  try {
    cfg.maxNudges = 0;
    const { GO_ON_AFTER_STALL } = await import("../src/agents/instructions.ts");
    const safeRpc = () => {
      try { return rpc(dump); } catch { return []; }
    };
    const opens = () => safeRpc().filter((m) => m.method === "initialize").length;
    const loads = () => safeRpc().filter((m) => m.method === "session/load").length;
    const prompts = () => safeRpc().filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text as string);

    // 1. Zero-output silent stall: killed at AGY_STALL_MS before any chunk arrives, reopened via session/load, resends original prompt.
    writeFileSync(dump + ".deaf-silent-times", "1");
    const m0 = message({ text: "zero-output-check" });
    await hub.accept("cl", m0);
    await until(() => opens() === 1 && prompts().length === 1 && wentDeaf(dump) === 1);
    await settle(20);
    assert.equal(heardFirstChunks, 0, "no output emitted before zero-output stall");
    await time.adjust(AGY_STALL_MS);
    await until(() => opens() === 2 && prompts().length === 2 && !store.listSessions()[0]!.running);
    await hubSettle();
    assert.equal(loads(), 1);
    assert.equal(prompts().length, 2);
    assert.ok(prompts()[1]!.includes("zero-output-check"), "zero-output stall resends original prompt");
    assert.equal(prompts()[1]!.includes(GO_ON_AFTER_STALL), false, "zero-output stall does not use GO_ON_AFTER_STALL");
    assert.equal(chat.texts().some((t) => t.includes("heard nothing") || t.includes("网络")), false);
    const sid0 = store.listSessions()[0]!.runtimeSessionId!;
    const t0Entries = readFileSync(transcriptPath("agy", home, sid0)!, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(t0Entries.filter((e) => e.type === "user" && String(e.text).includes("zero-output-check")).length, 1, "zero-output resend does not duplicate user line in kept transcript");

    // 2. Mid-turn silent stall after output: killed at AGY_STALL_MS, reopened via session/load, prompted GO_ON_AFTER_STALL.
    // (the resent prompt's answer: chunk 1)
    const promptsMidBefore = prompts().length;
    writeFileSync(dump + ".deaf-times", "1");
    await hub.accept("cl", reply(m0, "2000.1", "<@UBOT> analyze logs", { addressed: true }));
    await armedAfterChunk(2);
    await until(() => wentDeaf(dump) === 2);
    await time.adjust(AGY_STALL_MS);
    await until(() => opens() === 3 && prompts().length >= promptsMidBefore + 2 && !store.listSessions()[0]!.running);
    await hubSettle();
    assert.equal(loads(), 2);
    assert.ok(prompts()[prompts().length - 1]!.includes(GO_ON_AFTER_STALL), "mid-turn stall auto-reopens with GO_ON_AFTER_STALL");
    assert.equal(chat.texts().some((t) => t.includes("heard nothing") || t.includes("网络")), false);

    // 3. Three consecutive silent stalls: auto-retries twice (opens 4 and 5), then fails with network notice on the 3rd.
    // (the GO_ON_AFTER_STALL answer: chunk 3)
    writeFileSync(dump + ".deaf-times", "3");
    await hub.accept("cl", reply(m0, "2000.2", "<@UBOT> keep checking", { addressed: true }));
    await armedAfterChunk(4);
    await until(() => wentDeaf(dump) === 3);
    await time.adjust(AGY_STALL_MS);
    await until(() => opens() === 4);
    await armedAfterChunk(5);
    await until(() => wentDeaf(dump) === 4);
    await time.adjust(AGY_STALL_MS);
    await until(() => opens() === 5);
    await armedAfterChunk(6);
    await until(() => wentDeaf(dump) === 5);
    await time.adjust(AGY_STALL_MS);
    await until(() => !store.listSessions()[0]!.running && chat.texts().some((t) => t.includes("heard nothing") || t.includes("4 minutes")));
    await hubSettle();
    assert.equal(opens(), 5, "exhausted after STALL_RETRY_MOST (2) retries");
  } finally {
    await hub.shutdown();
    await driver.shutdown();
    await sessions.allClosed();
    store.close();
  }
});

test("hub stall recovery ignores agy session/load ghost history replay and still exhausts STALL_RETRY_MOST", async () => {
  const { Hub } = await import("../src/sessions/hub.ts");
  const { InternalChat } = await import("../src/sessions/internal.ts");
  const { FakeChat, message, settle: hubSettle } = await import("./hub-fakes.ts");
  const { GO_ON_AFTER_STALL } = await import("../src/agents/instructions.ts");
  const hubDir = mkdtempSync(join(data, "hub-stall-replay-"));
  const dump = join(hubDir, "dump");
  const home = join(hubDir, "homes", "ag");
  mkdirSync(home, { recursive: true });
  const raw = {
    askToName: false,
    profiles: [
      {
        id: "ag",
        runtime: "agy",
        home,
        access: { kind: "api-provider", provider: "google", key: "gemini-key" },
        agyFastReset: true,
        env: { PATH: fake, FAKE_DUMP: dump, FAKE_AGY_LOAD_REPLAY: "1" },
      },
    ],
    connects: [{ id: "cl", bind: { runtime: "agy" } }],
  };
  const cfg = hubConfig(raw, hubDir);
  const store = Store.open(join(hubDir, "stillfail.db"));
  const chat = new FakeChat("UBOT");
  const time = testClock();
  const driver = new AgyDriver({ data: hubDir, clock: time.clock });
  const sessions = openings();
  const open = driver.open.bind(driver);
  driver.open = (options, events) => {
    sessions.opened();
    return open(options, (event) => {
      if (event.type === "closed") sessions.closed();
      events(event);
    });
  };
  const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "cl" ? chat : undefined), drivers: [driver], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat() });
  hub.skillsLinker = async () => "";
  try {
    cfg.maxNudges = 0;
    const safeRpc = () => {
      try { return rpc(dump); } catch { return []; }
    };
    const opens = () => safeRpc().filter((m) => m.method === "initialize").length;
    const prompts = () => safeRpc().filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text as string);

    // Blackholed upstream (3 consecutive silent stalls) with FAKE_AGY_LOAD_REPLAY=1 replaying a completed ghost tool call on each session/load.
    writeFileSync(dump + ".deaf-silent-times", "3");
    await hub.accept("cl", message({ text: "replay-blackhole-check" }));
    await until(() => opens() === 1 && prompts().length === 1 && wentDeaf(dump) === 1);
    await settle(20);

    // Stall #1 -> reopen #1 (session/load triggers ghost tool replay + loadReplay resend, then stalls silently).
    await time.adjust(AGY_STALL_MS);
    await until(() => opens() === 2 && prompts().length === 3 && wentDeaf(dump) === 2);
    await settle(20);
    assert.ok(prompts()[2]!.includes("replay-blackhole-check"), "reopen #1 after zero-output stall resends original prompt");
    assert.equal(prompts()[2]!.includes(GO_ON_AFTER_STALL), false, "ghost replay does not mark turn_had_output");

    // Stall #2 -> reopen #2 (session/load triggers ghost tool replay + loadReplay resend, then stalls silently).
    await time.adjust(AGY_STALL_MS);
    await until(() => opens() === 3 && prompts().length === 5 && wentDeaf(dump) === 3);
    await settle(20);
    assert.ok(prompts()[4]!.includes("replay-blackhole-check"), "reopen #2 still resends original prompt despite ghost replay");
    assert.equal(prompts()[4]!.includes(GO_ON_AFTER_STALL), false, "ghost replay still does not mark turn_had_output");

    // Stall #3 -> STALL_RETRY_MOST (2) exhausted; posts failure notice instead of reopening forever.
    await time.adjust(AGY_STALL_MS);
    await until(() => !store.listSessions()[0]!.running && chat.texts().some((t) => t.includes("heard nothing") || t.includes("4 minutes")));
    await hubSettle();
    assert.equal(opens(), 3, "blackholed upstream with ghost load replay stops after STALL_RETRY_MOST (2) reopens");
    const sidR = store.listSessions()[0]!.runtimeSessionId!;
    const trEntries = readFileSync(transcriptPath("agy", home, sidR)!, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(trEntries.filter((e) => e.type === "user" && String(e.text).includes("replay-blackhole-check")).length, 1, "zero-output stall resends + ghost replay write only one user line in kept transcript");
  } finally {
    await hub.shutdown();
    await driver.shutdown();
    await sessions.allClosed();
    store.close();
  }
});

test("hub stall recovery does not re-run a real tool that completed within 5s of session/load before stalling", async () => {
  const { Hub } = await import("../src/sessions/hub.ts");
  const { InternalChat } = await import("../src/sessions/internal.ts");
  const { FakeChat, message, settle: hubSettle } = await import("./hub-fakes.ts");
  const { GO_ON_AFTER_STALL } = await import("../src/agents/instructions.ts");
  const hubDir = mkdtempSync(join(data, "hub-stall-realtool-"));
  const dump = join(hubDir, "dump");
  const home = join(hubDir, "homes", "ag");
  mkdirSync(home, { recursive: true });
  const raw = {
    askToName: false,
    profiles: [
      {
        id: "ag",
        runtime: "agy",
        home,
        access: { kind: "api-provider", provider: "google", key: "gemini-key" },
        agyFastReset: true,
        env: { PATH: fake, FAKE_DUMP: dump },
      },
    ],
    connects: [{ id: "cl", bind: { runtime: "agy" } }],
  };
  const cfg = hubConfig(raw, hubDir);
  const store = Store.open(join(hubDir, "stillfail.db"));
  const chat = new FakeChat("UBOT");
  const time = testClock();
  const driver = new AgyDriver({ data: hubDir, clock: time.clock });
  const sessions = openings();
  // How many waits were begun on the clock when the station heard the real tool's end: its stall deadline is armed
  // after that (acp.ts `heardHosted`), and moving the clock reaches only a deadline already armed.
  let askedAtToolEnd: number | null = null;
  const open = driver.open.bind(driver);
  driver.open = (options, events) => {
    sessions.opened();
    return open(options, (event) => {
      if (event.type === "closed") sessions.closed();
      if (event.type === "live" && event.event.kind === "end" && event.event.id === "call:real_t1") askedAtToolEnd = time.asked();
      events(event);
    });
  };
  const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "cl" ? chat : undefined), drivers: [driver], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat() });
  hub.skillsLinker = async () => "";
  try {
    cfg.maxNudges = 0;
    const safeRpc = () => {
      try { return rpc(dump); } catch { return []; }
    };
    const opens = () => safeRpc().filter((m) => m.method === "initialize").length;
    const prompts = () => safeRpc().filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text as string);

    // 1. Initial prompt stalls with zero output; reopened session has NO replay and executes a real tool within <5s before stalling.
    writeFileSync(dump + ".deaf-silent-times", "1");
    writeFileSync(dump + ".tool-then-deaf", "1");
    await hub.accept("cl", message({ text: "append-once-side-effect" }));
    await until(() => opens() === 1 && prompts().length === 1 && wentDeaf(dump) === 1);
    await settle(20);

    // Stall #1 (zero output) -> Reopen #1 resends original prompt; fake executes real tool once (<5s) and stalls.
    await time.adjust(AGY_STALL_MS);
    await until(() => opens() === 2 && prompts().length === 2 && existsSync(dump + ".tool-runs"));
    // The fake writes `.tool-runs` before it says the tool's start and end. Until the station hears the end, the call is
    // open and no stall deadline is armed, so moving the clock then reaches none and the turn waits for good.
    await until(() => askedAtToolEnd !== null && wentDeaf(dump) === 2);
    await time.begun(askedAtToolEnd! + 1);
    assert.ok(prompts()[1]!.includes("append-once-side-effect"), "zero-output stall resends original prompt");

    // Stall #2 (after real fast tool completed) -> Reopen #2 MUST send GO_ON_AFTER_STALL, NOT resend original prompt.
    await time.adjust(AGY_STALL_MS);
    await until(() => opens() === 3 && prompts().length === 3 && !store.listSessions()[0]!.running);
    await hubSettle();
    assert.ok(prompts()[2]!.includes(GO_ON_AFTER_STALL), "after real tool completed within 5s of session/load, next reopen continues with GO_ON_AFTER_STALL");
    assert.equal(prompts()[2]!.includes("append-once-side-effect"), false, "never resends original instruction after a real tool ran");
    const runs = readFileSync(dump + ".tool-runs", "utf8").trim().split("\n").filter(Boolean);
    assert.equal(runs.length, 1, "side-effect tool executed exactly once");
    const sid = store.listSessions()[0]!.runtimeSessionId!;
    const entries = readFileSync(transcriptPath("agy", home, sid)!, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(entries.filter((e) => e.type === "user" && String(e.text).includes("append-once-side-effect")).length, 1, "only one user line in kept transcript");
  } finally {
    await hub.shutdown();
    await driver.shutdown();
    await sessions.allClosed();
    store.close();
  }
});

test("hub stall recovery keeps the user line in the new transcript when session/load is refused for a missing CLI db", async () => {
  const { Hub } = await import("../src/sessions/hub.ts");
  const { InternalChat } = await import("../src/sessions/internal.ts");
  const { FakeChat, message, settle: hubSettle } = await import("./hub-fakes.ts");
  const hubDir = mkdtempSync(join(data, "hub-stall-fresh-"));
  const dump = join(hubDir, "dump");
  const home = join(hubDir, "homes", "ag");
  mkdirSync(home, { recursive: true });
  const raw = {
    askToName: false,
    profiles: [
      {
        id: "ag",
        runtime: "agy",
        home,
        access: { kind: "api-provider", provider: "google", key: "gemini-key" },
        agyFastReset: true,
        env: { PATH: fake, FAKE_DUMP: dump },
      },
    ],
    connects: [{ id: "cl", bind: { runtime: "agy" } }],
  };
  const cfg = hubConfig(raw, hubDir);
  const store = Store.open(join(hubDir, "stillfail.db"));
  const chat = new FakeChat("UBOT");
  const time = testClock();
  const driver = new AgyDriver({ data: hubDir, clock: time.clock });
  const sessions = openings();
  const open = driver.open.bind(driver);
  driver.open = async (options, events) => {
    const s = await open(options, (event) => {
      if (event.type === "closed") sessions.closed();
      events(event);
    });
    sessions.opened();
    return s;
  };
  const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "cl" ? chat : undefined), drivers: [driver], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat() });
  hub.skillsLinker = async () => "";
  try {
    cfg.maxNudges = 0;
    const safeRpc = () => {
      try { return rpc(dump); } catch { return []; }
    };
    const opens = () => safeRpc().filter((m) => m.method === "initialize").length;
    const prompts = () => safeRpc().filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text as string);

    writeFileSync(dump + ".deaf-silent-times", "1");
    await hub.accept("cl", message({ text: "fresh-reopen-keeps-user" }));
    // (taken its marker: past its look for the conversation's db, which the test removes next)
    await until(() => opens() === 1 && prompts().length === 1 && wentDeaf(dump) === 1);
    await settle(20);
    const sid1 = store.listSessions()[0]!.runtimeSessionId!;
    assert.ok(sid1);
    // Remove the CLI store db so agy.ts refuses session/load and the actor falls back to a fresh session/new.
    rmSync(join(agyConversations(home), `${sid1}.db`), { force: true });

    await time.adjust(AGY_STALL_MS);
    await until(() => opens() === 2 && prompts().length === 2 && !store.listSessions()[0]!.running);
    await hubSettle();
    const sid2 = store.listSessions()[0]!.runtimeSessionId!;
    assert.notEqual(sid2, sid1, "refused session/load opens a fresh conversation");
    assert.equal(safeRpc().filter((m) => m.method === "session/load").length, 0, "no session/load attempted when CLI db is absent");
    assert.equal(safeRpc().filter((m) => m.method === "session/new").length, 2, "reopen used session/new");
    assert.ok(prompts()[1]!.includes("fresh-reopen-keeps-user"), "fresh reopen resends original prompt");
    const entries = readFileSync(transcriptPath("agy", home, sid2)!, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(
      entries.filter((e) => e.type === "user" && String(e.text).includes("fresh-reopen-keeps-user")).length,
      1,
      "fresh conversation transcript keeps the person's user line even though actor passed resend: true",
    );
  } finally {
    await hub.shutdown();
    await driver.shutdown();
    await sessions.allClosed();
    store.close();
  }
});

test("a borrowed Google account: a process opens on a sign-in lent anew once the one it has runs out soon, and goes on with one that lasts", async () => {
  const { options } = setup();
  const profile = { ...options.profile, access: { kind: "subscription" }, share: { borrowed: true, host: "h", id: "sh" } };
  const signIn = (minutes: number) => JSON.stringify({ token: { access_token: `a${minutes}`, expiry: new Date(Date.now() + minutes * 60_000).toISOString() }, auth_method: "consumer" });
  const writes: number[] = [];
  let lend = 55;
  const driver = new AgyDriver({ data, lent: { borrowed: () => true, write: async (p) => { writes.push(lend); writeFileSync(agyToken(p.home), signIn(lend)); return Date.now() + lend * 60_000; } } });
  drivers.push(driver);
  mkdirSync(join(geminiDir(profile.home), "antigravity-cli"), { recursive: true });
  // 50 minutes left: opened on it, its host not asked.
  writeFileSync(agyToken(profile.home), signIn(50));
  let session = await driver.open({ ...options, profile }, () => {});
  await session.dispose();
  assert.deepEqual(writes, []);
  // 20 left: lent anew first.
  writeFileSync(agyToken(profile.home), signIn(20));
  session = await driver.open({ ...options, profile }, () => {});
  await session.dispose();
  assert.deepEqual(writes, [55]);
  assert.equal(JSON.parse(readFileSync(agyToken(profile.home), "utf8")).token.access_token, "a55");
  // Its host away: 20 left is still enough to start on; 3 is not.
  const away = new AgyDriver({ data, lent: { borrowed: () => true, write: async () => { throw new Error("未能借出"); } } });
  drivers.push(away);
  writeFileSync(agyToken(profile.home), signIn(20));
  session = await away.open({ ...options, profile }, () => {});
  await session.dispose();
  writeFileSync(agyToken(profile.home), signIn(3));
  await assert.rejects(away.open({ ...options, profile }, () => {}), /未能借出/);
});

test("a borrowed Google account whose host cannot be asked yet (the mesh not attached) opens at once on a sign-in that lasts long enough, lent anew behind it; one about to run out still waits", async () => {
  const { options } = setup();
  const profile = { ...options.profile, access: { kind: "subscription" }, share: { borrowed: true, host: "h", id: "sh" } };
  const signIn = (minutes: number) => JSON.stringify({ token: { access_token: `a${minutes}`, expiry: new Date(Date.now() + minutes * 60_000).toISOString() }, auth_method: "consumer" });
  // (the host's answer never comes while the mesh is not there)
  let asked = 0;
  let answer: ((ms: number) => void) | null = null;
  const driver = new AgyDriver({ data, lent: { borrowed: () => true, reachable: () => false, write: (p) => {
    asked++;
    return new Promise<number>((resolve) => (answer = (ms) => { writeFileSync(agyToken(p.home), signIn(55)); resolve(ms); }));
  } } });
  drivers.push(driver);
  mkdirSync(join(geminiDir(profile.home), "antigravity-cli"), { recursive: true });
  writeFileSync(agyToken(profile.home), signIn(20));
  const session = await driver.open({ ...options, profile }, () => {});
  assert.equal(asked, 1, "lent anew behind it");
  assert.equal(JSON.parse(readFileSync(agyToken(profile.home), "utf8")).token.access_token, "a20", "opened on the one it had");
  await session.dispose();
  answer!(Date.now() + 55 * 60_000);
  // 3 minutes left: too little to start on, so its opening waits on the host as before.
  writeFileSync(agyToken(profile.home), signIn(3));
  let opened = false;
  const opening = driver.open({ ...options, profile }, () => {}).then((s) => { opened = true; return s; });
  await until(() => asked === 2);
  assert.equal(opened, false, "waits on its host");
  answer!(Date.now() + 55 * 60_000);
  await (await opening).dispose();
});

test("steering mid-turn injects a prompt, completes once on the steered prompt, and keeps both prompts' usage", async () => {
  const { options, events, driver } = setup();
  const s = await driver.open({ ...options, model: "gemini-3.1-pro" }, (e) => events.push(e));
  await s.prompt("hold");
  await until(() => events.some((e) => e.type === "live" && e.event.kind === "delta" && e.event.text === "first "));
  assert.equal(await s.steer("follow up"), true);
  await until(() => ended(events).length === 1);
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "completed" } });
  const path = transcriptPath("agy", options.profile.home, s.id())!;
  const entries = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(entries.filter((e) => e.type === "assistant").at(-1)?.text, "first follow up");
  assert.equal(entries.some((e) => e.type === "user" && e.text === "follow up"), true);
  const calls = callsOf("agy", readFileSync(path, "utf8"), false, { model: null, codexId: null });
  assert.equal(calls.length, 2);
  assert.deepEqual([calls[0]!.input, calls[0]!.output, calls[0]!.model], [500, 10, "gemini-3.1-pro"]);
  assert.deepEqual([calls[1]!.input, calls[1]!.cacheRead, calls[1]!.output, calls[1]!.model], [1200, 200, 300, "gemini-3.1-pro"]);
  await s.dispose();
});

test("models are read without a turn, the station's tools or a transcript", async () => {
  const { options, driver, dump } = setup();
  assert.deepEqual(await driver.models(options.profile), ["gemini-3.5-flash", "gemini-3.1-pro"]);
  const calls = rpc(dump);
  assert.deepEqual(calls.find((c) => c.method === "session/new").params.mcpServers, []);
  assert.equal(calls.some((c) => c.method === "session/prompt" || c.method === "session/set_model"), false);
  assert.equal(readFileSync(dump, "utf8").includes(options.mcpToken), false);
});

test("the Antigravity catalog reports the plan and groups thinking levels by model", async () => {
  const { options, events, driver, dump } = setup({ FAKE_AGY_SUBSCRIPTION: "1", FAKE_AGY_TIER: "g1-ultra-lite-tier" });
  const cat = await driver.catalog(options.profile);
  assert.deepEqual(cat, {
    models: ["gemini-4-carbon", "claude-opus-5-5", "gpt-oss-120b", "gemini-pro-orchestrator"],
    efforts: {
      "gemini-4-carbon": ["low", "medium", "high"],
      "claude-opus-5-5": ["low", "medium", "high"],
      "gpt-oss-120b": [],
      "gemini-pro-orchestrator": [],
    },
    defaults: { "gemini-4-carbon": "high", "claude-opus-5-5": "medium" },
    plan: "Ultra 5x",
  });
  const medCat = agyCatalog(
    ["gemini-4-carbon-low", "gemini-4-carbon-medium", "gemini-4-carbon-high", "claude-opus-5-5-low", "claude-opus-5-5-high"],
    "gemini-4-carbon-medium",
  );
  assert.deepEqual(medCat.defaults, { "gemini-4-carbon": "medium", "claude-opus-5-5": "high" });
  assert.equal(agyVariant("gemini-4-carbon", undefined, ["gemini-4-carbon-low", "gemini-4-carbon-medium", "gemini-4-carbon-high"], "gemini-4-carbon-medium"), "gemini-4-carbon-medium");
  assert.equal(agyVariant("claude-opus-5-5", undefined, ["claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high"], "gemini-4-carbon-medium"), "claude-opus-5-5-medium");
  assert.equal(agyVariant("claude-opus-5-5", undefined, ["claude-opus-5-5-low", "claude-opus-5-5-high"], "gemini-4-carbon-medium"), "claude-opus-5-5-high");
  assert.deepEqual(agyBaseModel("claude-opus-5-5-medium"), { model: "claude-opus-5-5", effort: "medium" });
  assert.equal(agyVariant("gpt-oss-120b", undefined, ["gpt-oss-120b-medium"]), "gpt-oss-120b-medium");

  const session = await driver.open({ ...options, model: "gemini-4-carbon", effort: "medium" }, (e) => events.push(e));
  assert.equal(session.model, "gemini-4-carbon");
  assert.equal(session.currentModelId, "gemini-4-carbon-medium");
  assert.equal(session.retune!({ ...options, model: "gemini-4-carbon" }), true, "default effort returns to the CLI's defaultModelId");
  assert.equal(session.currentModelId, "gemini-4-carbon-high");
  assert.equal(session.retune!({ ...options, model: "gpt-oss-120b" }), true);
  await session.prompt("hi");
  await until(() => ended(events).length === 1);
  assert.deepEqual(
    rpc(dump).filter((m) => m.method === "session/set_model").map((m) => m.params.modelId),
    ["gemini-4-carbon-medium", "gemini-4-carbon-high", "gpt-oss-120b-medium"],
  );
  await session.dispose();

  const cfg = hubConfig(
    { profiles: [{ id: "ag", name: "AGY", runtime: "agy", home: "/h", access: { kind: "subscription" } }] },
    "/x",
    () => cat.models,
  );
  const p = cfg.profiles[0]!;
  assert.equal(p.models.includes("gemini-4-carbon"), true);
  const { spelling } = await import("../src/sessions/config.ts");
  assert.equal(spelling(p, "gemini-4-carbon-high"), "gemini-4-carbon");
  const { availableEfforts } = await import("../src/sessions/pool.ts");
  assert.deepEqual(availableEfforts("agy", "gemini-4-carbon-high", { agy: cat.efforts }), ["low", "medium", "high"]);
  const legacySessions = new Map<string, any>([
    ["s-legacy", { key: "s-legacy", runtime: "agy", profile: "ag", profilePinned: false, model: "gemini-4-carbon-high", effort: null }],
  ]);
  const legacyPool = new SessionAccounts({
    config: () => cfg,
    store: {
      getSession: (k: string) => legacySessions.get(k),
      setSessionProfile: () => {},
      lastTurn: () => ({ endedAt: 1000 }),
      recentlyCompacted: () => false,
      capAdmitted: () => null,
      compactionsReady: () => false,
      lastContexts: () => [],
      compactionPoints: () => new Map(),
    } as never,
    running: () => [],
    clock: { currentTimeMillisUnsafe: () => 2000 } as never,
  });
  legacyPool.setHealth(() => ({
    check: { state: "ok", detail: "ok", models: cat.models, modelEfforts: { agy: cat.efforts }, checkedAt: 1500 },
  }));
  const patched = legacyPool.change("s-legacy", { effort: "low" }, "en");
  assert.equal(patched.effort, "low");
});

for (const crashed of [false, true]) {
  test(`taking up a running session ${crashed ? "after a crash" : "from a handover"} keeps its turn, configured model and catalog`, async () => {
    const { options, events, driver } = setup();
    const configured = { ...options, model: "gemini-3.1-pro" };
    const s = await driver.open(configured, (e) => events.push(e));
    await s.prompt("hold");
    await until(() => events.some((e) => e.type === "live" && e.event.kind === "delta" && e.event.text === "first "));
    if (!crashed) await driver.freeze();
    const snapshot = crashed ? null : s.snapshot();
    s.detach();
    await allLeft();
    const next = new AgyDriver({ data });
    drivers.push(next);
    const later: RuntimeEvent[] = [];
    let taking = 0;
    const adoptOpts = { ...(crashed ? { ...configured, mcpUrl: "" } : configured), taking: () => void taking++ };
    // (after a crash, taken up before the station's door opened: no address of its tools known)
    const adopted = await next.adopt(adoptOpts, snapshot, (e) => later.push(e));
    assert.ok(taking >= (crashed ? 4 : 2), `expected takeover progress reports (crashed=${crashed}), got ${taking}`);
    assert.equal(adopted.mcpUrl(), crashed ? null : configured.mcpUrl);
    assert.equal(adopted.model, "gemini-3.1-pro");
    await adopted.abort();
    await until(() => ended(later).length === 1);
    assert.equal(ended(events).length, 0);
    await adopted.prompt("after");
    await until(() => ended(later).length === 2);
    const path = transcriptPath("agy", options.profile.home, adopted.id())!;
    const calls = callsOf("agy", readFileSync(path, "utf8"), false, { model: null, codexId: null });
    assert.equal(calls.at(-1)?.model, "gemini-3.1-pro");
    assert.equal(adopted.retune!({ ...options, model: "not-offered" }), false);
    assert.equal(adopted.retune!({ ...options, model: "gemini-3.5-flash" }), true);
    await adopted.dispose();
  });

  test(`taking up an idle process ${crashed ? "after a crash" : "from a handover"} refuses one whose CLI database is gone, and brings one another home keeps`, async () => {
    const { options, events, driver } = setup();
    const s = await driver.open(options, (e) => events.push(e));
    await s.prompt("hello");
    await until(() => ended(events).length === 1);
    const id = s.id();
    const runner = s.runner()!;
    const own = join(agyConversations(options.profile.home), `${id}.db`);
    const db = readFileSync(own, "utf8");
    rmSync(own);
    if (!crashed) await driver.freeze();
    const snapshot = crashed ? null : s.snapshot();
    s.detach();
    await allLeft();
    const next = new AgyDriver({ data });
    drivers.push(next);
    if (!crashed) {
      // Handover: refused before attaching, leaving the runner unowned for hub `endOrphans`, or brought in when another home has it.
      await assert.rejects(next.adopt({ ...options, resume: id }, snapshot, () => {}), /no Antigravity conversation .* in its CLI's store/);
      assert.equal(next.ownedRunners().size, 0);
      const other = join(dirname(options.profile.home), `other-home-${id}`);
      mkdirSync(agyConversations(other), { recursive: true });
      writeFileSync(join(agyConversations(other), `${id}.db`), db);
      const later: RuntimeEvent[] = [];
      const adopted = await next.adopt({ ...options, resume: id }, snapshot, (e) => later.push(e));
      assert.equal(readFileSync(own, "utf8"), db);
      await adopted.prompt("again");
      await until(() => ended(later).length === 1);
      assert.deepEqual(ended(later)[0], { type: "turnEnded", outcome: { kind: "completed" } });
      await adopted.dispose();
    } else {
      // Crash with no resume id: replay learns the conversation id, then disposes the broken runner when its `.db` is gone.
      const { findRunner } = await import("../src/agents/process.ts");
      await assert.rejects(next.adopt(options, null, () => {}), /no Antigravity conversation .* in its CLI's store/);
      assert.equal(next.ownedRunners().size, 0);
      assert.equal(await findRunner(data, runner), undefined, "broken runner disposed on crash replay");
    }
  });
}

test("a process whose station went before it was open (initialize never answered) is not taken up after a crash", async () => {
  const { options, driver, dump } = setup({ FAKE_AGY_SILENT: "1" });
  const opening = driver.open(options, () => {});
  opening.catch(() => {});
  await until(() => existsSync(dump + ".rpc") && rpc(dump).some((m) => m.method === "initialize"));
  const [stuck] = [...(driver as unknown as { live: Set<unknown> }).live] as { runner(): string | undefined }[];
  const runner = stuck!.runner()!;
  driver.detach();
  await allLeft();
  const next = new AgyDriver({ data });
  drivers.push(next);
  // (refused before it is held: the hub's `endOrphans` ends its runner, and the session opens again the usual way)
  await assert.rejects(next.adopt(options, null, () => {}), new RegExp(`agy process for ${options.key} had not opened a session`));
  assert.equal(next.ownedRunners().size, 0);
  const { endRunner, findRunner } = await import("../src/agents/process.ts");
  assert.notEqual(await findRunner(data, runner), undefined);
  await endRunner(data, runner, "test");
  (stuck as unknown as { waiting: { failAll(e: Error): void } }).waiting.failAll(new Error("ended"));
  await assert.rejects(opening, /ended/);
});

test("a warm Antigravity session whose CLI lacks its trajectory recovers across handover and on a live prompt without an error notice", async () => {
  const { Hub } = await import("../src/sessions/hub.ts");
  const { InternalChat } = await import("../src/sessions/internal.ts");
  const { FakeChat, message, reply, settle } = await import("./hub-fakes.ts");
  const { findRunner } = await import("../src/agents/process.ts");
  const hubDir = mkdtempSync(join(data, "hub-agy-"));
  const dump = join(hubDir, "dump");
  const home = join(hubDir, "homes", "ag");
  const raw = {
    askToName: false,
    profiles: [{ id: "ag", runtime: "agy", home, access: { kind: "api-provider", provider: "google", key: "gemini-key" }, env: { PATH: fake, FAKE_DUMP: dump } }],
    connects: [{ id: "cl", bind: { runtime: "agy" } }],
  };
  const cfg = hubConfig(raw, hubDir);
  const store = Store.open(join(hubDir, "stillfail.db"));
  const chat = new FakeChat("UBOT");
  const makeHub = (drv: AgyDriver) => {
    const h = new Hub({ config: () => cfg, store, chats: (id) => (id === "cl" ? chat : undefined), drivers: [drv], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat() });
    h.skillsLinker = async () => "";
    return h;
  };
  const d1 = new AgyDriver({ data: hubDir });
  let completed = 0;
  const open = d1.open.bind(d1);
  d1.open = (options, events) => open(options, (event) => {
    if (event.type === "turnEnded") completed++;
    events(event);
  });
  let hub = makeHub(d1);
  let d2: AgyDriver | null = null;
  try {
    // 1. Turn 1 opens a warm agy process and ends; fake/agy does not call chat_state, so maxNudges=0 lets it settle idle.
    cfg.maxNudges = 0;
    const m1 = message({ text: "first ask" });
    await hub.accept("cl", m1);
    // The runtime id is saved before begin_turn sets running. Wait for the first turn's end before deleting its DB.
    // settle() drains actor work, but the fake process can still be waiting to read its prompt.
    await until(() => completed >= 1 && store.listSessions().length === 1 && !store.listSessions()[0]!.running && store.listSessions()[0]!.runtimeSessionId !== null);
    await settle();
    const key = store.listSessions()[0]!.key;
    const id1 = store.getSession(key)!.runtimeSessionId!;
    const runner1 = [...d1.ownedRunners()][0]!;
    assert.ok(await findRunner(hubDir, runner1));

    // 2. Its CLI `.db` is absent (as for a chat moved before #6608 whose warm process answered `session/load` on 0.1.9512).
    //    Across a station handover, `takeUp` refuses the warm process, `endOrphans` ends its runner, and the next turn
    //    starts a new conversation that reads back instead of failing with `trajectory not found`.
    rmSync(join(agyConversations(home), `${id1}.db`));
    await hub.handOver();
    await d1.shutdown();
    d2 = new AgyDriver({ data: hubDir });
    hub = makeHub(d2);
    await hub.takeUp();
    await until(async () => (await findRunner(hubDir, runner1)) === undefined);
    assert.equal(d2.ownedRunners().size, 0);

    await hub.accept("cl", reply(m1, "2000.2", "<@UBOT> make it simpler", { addressed: true }));
    // (the turn's prompt as the CLI took it, and the turn over: a session not running with no runtime id yet, as takeUp
    // left it, is so before the turn begins, and the dump read then held only the first ask: main 6a896dd6's
    // check-station (1), 43815915481)
    // (a line the fake is still writing is not one yet)
    // (its prompt in the new conversation, as it reopened: until then the one the warm process failed on is the last,
    // and the session can be seen with its new id between the two: PR #6679's check-station (5), 43859167177)
    const prompted = (words: string) => {
      try {
        return rpc(dump).some((m) => m.method === "session/prompt" && /Your earlier conversation could not be restored: this is a new one\./.test(String(m.params.prompt[0].text)) && String(m.params.prompt[0].text).includes(words));
      } catch {
        return false;
      }
    };
    await until(() => {
      const s = store.getSession(key)!;
      return prompted("make it simpler") && !s.running && s.runtimeSessionId !== null && s.runtimeSessionId !== id1;
    });
    await settle();
    const id2 = store.getSession(key)!.runtimeSessionId!;
    assert.notEqual(id2, id1);
    assert.equal(chat.texts().some((t) => t.includes("trajectory not found")), false, `unexpected error notice: ${chat.texts().join("\n")}`);
    const promptsAfterHandover = rpc(dump).filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text as string);
    assert.match(promptsAfterHandover.at(-1)!, /Your earlier conversation could not be restored: this is a new one\..*make it simpler/s);

    // 3. Even without a station restart, if a warm `agy` process loses its trajectory (including a corrupt `.db` file still
    //    on disk that fails `session/prompt` with `trajectory not found`), the actor ends the broken process, marks that id
    //    lost in the driver, and reopens once in a new conversation with the person's message and zero error notice.
    writeFileSync(join(agyConversations(home), `${id2}.db`), "corrupt");
    await hub.accept("cl", reply(m1, "2000.3", "<@UBOT> and shorter", { addressed: true }));
    await until(() => {
      const s = store.getSession(key)!;
      return prompted("and shorter") && !s.running && s.runtimeSessionId !== null && s.runtimeSessionId !== id2;
    });
    await settle();
    const id3 = store.getSession(key)!.runtimeSessionId!;
    assert.notEqual(id3, id2);
    assert.equal(chat.texts().some((t) => t.includes("trajectory not found")), false, `unexpected error notice: ${chat.texts().join("\n")}`);
    const promptsAfterLiveLoss = rpc(dump).filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text as string);
    assert.match(promptsAfterLiveLoss.at(-1)!, /Your earlier conversation could not be restored: this is a new one\..*and shorter/s);
  } finally {
    await hub.shutdown();
    await d1.shutdown();
    if (d2) await d2.shutdown();
    store.close();
  }
});

test("a warm process on a borrowed sign-in that runs out too soon for a turn is opened again on one lent anew before the turn", async () => {
  const { Hub } = await import("../src/sessions/hub.ts");
  const { InternalChat } = await import("../src/sessions/internal.ts");
  const { FakeChat, message, reply, settle } = await import("./hub-fakes.ts");
  const hubDir = mkdtempSync(join(data, "hub-agy-lent-"));
  const dump = join(hubDir, "dump");
  const home = join(hubDir, "homes", "ag");
  const raw = {
    askToName: false,
    profiles: [{ id: "ag", runtime: "agy", home, access: { kind: "api-provider", provider: "google", key: "gemini-key" }, env: { PATH: fake, FAKE_DUMP: dump } }],
    connects: [{ id: "cl", bind: { runtime: "agy" } }],
  };
  const cfg = hubConfig(raw, hubDir);
  const store = Store.open(join(hubDir, "stillfail.db"));
  const chat = new FakeChat("UBOT");
  const signIn = (minutes: number) => JSON.stringify({ token: { access_token: `a${minutes}`, expiry: new Date(Date.now() + minutes * 60_000).toISOString() }, auth_method: "consumer" });
  // Its host away at first: the process opens on the 20 minutes the sign-in has left, enough to start on.
  let hostAway = true;
  const lends: number[] = [];
  const driver = new AgyDriver({
    data: hubDir,
    lent: {
      borrowed: () => true,
      write: async (p) => {
        if (hostAway) throw new Error("host away");
        lends.push(55);
        writeFileSync(agyToken(p.home), signIn(55));
        return Date.now() + 55 * 60_000;
      },
    },
  });
  let completed = 0;
  const open = driver.open.bind(driver);
  driver.open = (options, events) => open(options, (event) => {
    if (event.type === "turnEnded") completed++;
    events(event);
  });
  mkdirSync(join(geminiDir(home), "antigravity-cli"), { recursive: true });
  writeFileSync(agyToken(home), signIn(20));
  const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "cl" ? chat : undefined), drivers: [driver], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat() });
  hub.skillsLinker = async () => "";
  try {
    cfg.maxNudges = 0;
    const m1 = message({ text: "first ask" });
    await hub.accept("cl", m1);
    await until(() => completed >= 1 && store.listSessions().length === 1 && !store.listSessions()[0]!.running && store.listSessions()[0]!.runtimeSessionId !== null);
    await settle();
    const key = store.listSessions()[0]!.key;
    const id = store.getSession(key)!.runtimeSessionId!;
    const safeRpc = () => {
      try {
        return rpc(dump);
      } catch {
        return [];
      }
    };
    const opens = () => safeRpc().filter((m) => m.method === "initialize").length;
    const prompts = () => safeRpc().filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text as string);
    assert.equal(opens(), 1);
    assert.deepEqual(lends, []);

    // The next turn: the process's token has under AGY_LENT_RENEW_MS left, so it is ended and the conversation opened
    // again in a new process, on a sign-in lent anew, the person's words its prompt.
    hostAway = false;
    await hub.accept("cl", reply(m1, "2000.2", "<@UBOT> make it simpler", { addressed: true }));
    await until(() => completed >= 2 && !store.getSession(key)!.running && prompts().some((p) => /make it simpler/.test(p)));
    await settle();
    assert.deepEqual(lends, [55]);
    assert.equal(opens(), 2);
    assert.equal(store.getSession(key)!.runtimeSessionId, id);
    assert.equal(rpc(dump).filter((m) => m.method === "session/load").length, 1);

    // One that lasts: the same process takes the turn after.
    await hub.accept("cl", reply(m1, "2000.3", "<@UBOT> and shorter", { addressed: true }));
    await until(() => completed >= 3 && !store.getSession(key)!.running && prompts().some((p) => /and shorter/.test(p)));
    await settle();
    assert.equal(opens(), 2);
    assert.deepEqual(lends, [55]);

    // A borrowed sign-in that runs out under an in-flight turn on 1.5.8 (partial text followed by AGY_TERMINATED):
    // answered as `auth`, so `auth_retry` ends the expired process, lends anew, resumes via `session/load`, and
    // continues once with `GO_ON_AFTER_AUTH` without posting a failure notice.
    const { GO_ON_AFTER_AUTH } = await import("../src/agents/instructions.ts");
    const live = [...(driver as any).live][0];
    const postsBefore = chat.texts().length;
    const completedBefore = completed;
    await hub.accept("cl", reply(m1, "2000.4", "<@UBOT> hold-turn", { addressed: true }));
    await until(() => live.busy());
    live.signInUntil = Date.now() - 60_000;
    writeFileSync(agyToken(home), signIn(-1));
    await hub.accept("cl", reply(m1, "2000.5", "<@UBOT> expire-mid-turn", { addressed: true }));
    await until(() => completed >= completedBefore + 2 && !store.getSession(key)!.running && opens() === 3 && prompts().some((p) => p.includes(GO_ON_AFTER_AUTH)));
    await settle();
    assert.deepEqual(lends, [55, 55]);
    assert.equal(store.getSession(key)!.runtimeSessionId, id);
    assert.equal(rpc(dump).filter((m) => m.method === "session/load").length, 2);
    assert.equal(chat.texts().some((t) => t.includes("terminated due to error") || t.includes("模型服务出错") || t.includes("认证失败")), false);
    assert.equal(chat.texts().length, postsBefore + 1);

    // A long-running task crossing a SECOND hourly borrowed-token expiry inside an `auth_retry` turn:
    // Turn 1 expires -> `auth_retry` opens process #4 -> after running past AGY_LENT_MIN_RUN_MS its borrowed token
    // also expires (`⚠ UNAUTHENTICATED (code 401):`) -> reopens process #5 on a newly lent token instead of failing.
    const live2 = [...(driver as any).live][0];
    const postsBeforeLong = chat.texts().length;
    const completedBeforeLong = completed;
    writeFileSync(dump + ".hold-auth-retry", "1");
    await hub.accept("cl", reply(m1, "2000.6", "<@UBOT> hold-turn", { addressed: true }));
    await until(() => live2.busy());
    live2.signInOpenedAt = Date.now() - 55 * 60_000;
    live2.signInUntil = Date.now() - 60_000;
    writeFileSync(agyToken(home), signIn(-1));
    await hub.accept("cl", reply(m1, "2000.7", "<@UBOT> unauth-mid-turn", { addressed: true }));
    // The fake consumes the marker once it holds the `auth_retry` prompt; `busy()` alone is set before it reads it.
    await until(() => opens() === 4 && !existsSync(dump + ".hold-auth-retry") && [...(driver as any).live].some((s) => s !== live2 && s.busy()));
    const live3 = [...(driver as any).live].find((s) => s !== live2)!;
    // Simulate the `auth_retry` turn running for 55 min until its newly lent token also expires.
    live3.signInOpenedAt = Date.now() - 55 * 60_000;
    live3.signInUntil = Date.now() - 60_000;
    writeFileSync(agyToken(home), signIn(-1));
    await hub.accept("cl", reply(m1, "2000.8", "<@UBOT> unauth-mid-turn", { addressed: true }));
    // (`running` is false between process #4's end and process #5's `begin_turn`, `opens()` 5 already: the turns
    // ended are what says process #5's has run)
    await until(() => completed >= completedBeforeLong + 3 && !store.getSession(key)!.running && opens() === 5);
    await settle();
    assert.deepEqual(lends, [55, 55, 55, 55]);
    assert.equal(store.getSession(key)!.runtimeSessionId, id);
    assert.equal(rpc(dump).filter((m) => m.method === "session/load").length, 4);
    assert.equal(chat.texts().some((t) => t.includes("UNAUTHENTICATED") || t.includes("认证失败") || t.includes("Sign-in failed")), false);
    assert.equal(chat.texts().length, postsBeforeLong + 1);

    // Negative guard: if an `auth_retry` turn fails with 401 right after reopening (before its fresh borrowed token
    // expires / before AGY_LENT_MIN_RUN_MS), it does NOT loop — it stops and posts the auth failure notice.
    const live4 = [...(driver as any).live][0];
    writeFileSync(dump + ".hold-auth-retry", "1");
    await hub.accept("cl", reply(m1, "2000.9", "<@UBOT> hold-turn", { addressed: true }));
    await until(() => live4.busy());
    live4.signInOpenedAt = Date.now() - 55 * 60_000;
    live4.signInUntil = Date.now() - 60_000;
    writeFileSync(agyToken(home), signIn(-1));
    await hub.accept("cl", reply(m1, "2000.10", "<@UBOT> unauth-mid-turn", { addressed: true }));
    await until(() => opens() === 6 && !existsSync(dump + ".hold-auth-retry") && [...(driver as any).live].some((s) => s !== live4 && s.busy()));
    // Do NOT expire live5's fresh token: an immediate 401 must stop instead of retrying again.
    await hub.accept("cl", reply(m1, "2000.11", "<@UBOT> unauth-mid-turn", { addressed: true }));
    await until(() => !store.getSession(key)!.running && chat.texts().some((t) => t.includes("UNAUTHENTICATED")));
    await settle();
    assert.equal(opens(), 6);
    assert.deepEqual(lends, [55, 55, 55, 55, 55]);
  } finally {
    await hub.shutdown();
    await driver.shutdown();
    store.close();
  }
});

test("a long-running passive nudge turn on a borrowed Antigravity sign-in reopens on expiry without posting an auth failure", async () => {
  const { Hub } = await import("../src/sessions/hub.ts");
  const { InternalChat } = await import("../src/sessions/internal.ts");
  const { GO_ON_AFTER_AUTH } = await import("../src/agents/instructions.ts");
  const { FakeChat, message, reply, settle } = await import("./hub-fakes.ts");
  const hubDir = mkdtempSync(join(data, "hub-agy-passive-lent-"));
  const dump = join(hubDir, "dump");
  const home = join(hubDir, "homes", "ag");
  const raw = {
    askToName: false,
    profiles: [{ id: "ag", runtime: "agy", home, access: { kind: "api-provider", provider: "google", key: "gemini-key" }, env: { PATH: fake, FAKE_DUMP: dump } }],
    connects: [{ id: "cl", bind: { runtime: "agy" } }],
  };
  const cfg = hubConfig(raw, hubDir);
  const store = Store.open(join(hubDir, "stillfail.db"));
  const chat = new FakeChat("UBOT");
  const signIn = (minutes: number) => JSON.stringify({ token: { access_token: `a${minutes}`, expiry: new Date(Date.now() + minutes * 60_000).toISOString() }, auth_method: "consumer" });
  const lends: number[] = [];
  const driver = new AgyDriver({
    data: hubDir,
    lent: {
      borrowed: () => true,
      write: async (p) => {
        lends.push(55);
        writeFileSync(agyToken(p.home), signIn(55));
        return Date.now() + 55 * 60_000;
      },
    },
  });
  let completed = 0;
  const open = driver.open.bind(driver);
  driver.open = (options, events) => open(options, (event) => {
    if (event.type === "turnEnded") completed++;
    events(event);
  });
  mkdirSync(join(geminiDir(home), "antigravity-cli"), { recursive: true });
  writeFileSync(agyToken(home), signIn(55));
  const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "cl" ? chat : undefined), drivers: [driver], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat() });
  hub.skillsLinker = async () => "";
  try {
    cfg.maxNudges = 1;
    writeFileSync(dump + ".hold-nudge", "1");
    const m1 = message({ text: "first ask" });
    await hub.accept("cl", m1);
    await until(() => store.listSessions().length === 1 && !existsSync(dump + ".hold-nudge") && [...(driver as any).live].some((s) => s.busy()));
    const key = store.listSessions()[0]!.key;
    await until(() => store.lastTurn(key)?.kind === "nudge");
    const safeRpc = () => {
      try {
        return rpc(dump);
      } catch {
        return [];
      }
    };
    const opens = () => safeRpc().filter((m) => m.method === "initialize").length;
    const prompts = () => safeRpc().filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text as string);
    assert.equal(opens(), 1);

    // Passive nudge turn runs past AGY_LENT_MIN_RUN_MS and hits borrowed token expiry:
    // must reopen with a fresh lent token and continue instead of posting an auth failure notice.
    const live1 = [...(driver as any).live][0];
    live1.signInOpenedAt = Date.now() - 55 * 60_000;
    live1.signInUntil = Date.now() - 60_000;
    writeFileSync(agyToken(home), signIn(-1));
    cfg.maxNudges = 0;
    await hub.accept("cl", reply(m1, "2000.2", "<@UBOT> oauth2-expired-mid-turn", { addressed: true }));
    await until(() => opens() === 2 && !store.getSession(key)!.running && prompts().some((p) => p.includes(GO_ON_AFTER_AUTH)));
    await settle();
    assert.deepEqual(lends, [55]);
    assert.equal(safeRpc().filter((m) => m.method === "session/load").length, 1);
    assert.equal(chat.texts().some((t) => t.includes("token expired") || t.includes("认证失败") || t.includes("Sign-in failed")), false);

    // Negative guard: a passive nudge turn on a freshly opened process (borrowed token not expired)
    // still stops without auto-retrying on auth failure (FB-39).
    cfg.maxNudges = 1;
    writeFileSync(dump + ".hold-nudge", "1");
    await hub.accept("cl", reply(m1, "2000.3", "<@UBOT> second ask", { addressed: true }));
    await until(() => !existsSync(dump + ".hold-nudge") && [...(driver as any).live].some((s) => s.busy()) && store.lastTurn(key)?.kind === "nudge");
    cfg.maxNudges = 0;
    await hub.accept("cl", reply(m1, "2000.4", "<@UBOT> oauth2-expired-mid-turn", { addressed: true }));
    await until(() => !store.getSession(key)!.running && chat.texts().some((t) => t.includes("token expired")));
    await settle();
    assert.equal(opens(), 2);
    assert.deepEqual(lends, [55]);
  } finally {
    await hub.shutdown();
    await driver.shutdown();
    store.close();
  }
});
});

test("which profiles run it, and none of the machine's Google accounts", (t) => {
  const { options } = setup();
  assert.deepEqual(accessKinds("agy"), ["subscription", "api-provider", "env"]);
  assert.ok(profileRuntimes({ id: "g", runtime: "dsh", home: "", access: { kind: "api-provider", provider: "google", key: "k" } }).includes("agy"));
  assert.ok(!profileRuntimes({ id: "x", runtime: "dsh", home: "", access: { kind: "api-provider", provider: "xai", key: "k" } }).includes("agy"));
  assert.ok(CHAT_CREATE.inputSchema.properties.runtime.enum.includes("agy"));
  const saved = { GEMINI_API_KEY: process.env.GEMINI_API_KEY, GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS };
  process.env.GEMINI_API_KEY = "machine-key";
  process.env.GOOGLE_APPLICATION_CREDENTIALS = "/machine/adc.json";
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  const env = agyEnv(options);
  assert.equal(env.GEMINI_API_KEY, "gemini-key");
  assert.equal(env.ANTIGRAVITY_GEMINI_DIR, geminiDir(options.profile.home));
  assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
  const own = agyEnv({ ...options, profile: { ...options.profile, access: { kind: "env" }, env: {} } });
  assert.equal(own.GEMINI_API_KEY, undefined);
  // The most context it runs with (sessions/context-cap.ts) is where it compacts, over what the profile says.
  assert.equal(env.AGY_CLI_AUTO_COMPACT_OVERRIDE, undefined);
  const capped = agyEnv({ ...options, context: 400_000, profile: { ...options.profile, env: { ...(options.profile.env ?? {}), AGY_CLI_AUTO_COMPACT_OVERRIDE: "90%" } } });
  assert.equal(capped.AGY_CLI_AUTO_COMPACT_OVERRIDE, "400000");
});

describe("agy parallel 3", { concurrency: 4 }, () => {
test("a Google account: signed in in its terminal interface (the way chosen, Google's page relayed, the code pasted back), in the profile's files; then checked, and its sessions run on it", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  const home = join(data, "google");
  const dump = join(data, "google-dump");
  const env = { ...process.env, PATH: fake, FAKE_DUMP: dump, AGY_UNIFIED_LOGIN: "1", GEMINI_API_KEY: "machine-key", SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22" } as Record<string, string>;
  const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env);
  const wait = async (state: LoginState) => until(() => logins.get("g")?.state === state);
  const check = () => checkProfile({ runtime: "agy", kind: "subscription", key: "", via: {}, home, env, machine: false, lang: "en" });
  try {
    assert.equal((await check()).state, "login");
    await logins.start({ id: "g", runtime: "agy", home }, "en");
    await wait("needs_code");
    assert.match(logins.get("g")!.url ?? "", /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?.*redirect_uri=https%3A%2F%2Fantigravity\.google%2Foauth-callback/);
    const run = JSON.parse(readFileSync(dump, "utf8").trim().split("\n").at(-1)!);
    assert.equal(run.unifiedLogin, "0");
    // Its HOME an empty directory of its own (its sign-in copied into the profile's agy/ once done), its sign-in kept in a
    // file there (AGY_FILE_TOKENS), its question to the terminal answered; none of the machine's keys.
    assert.deepEqual([run.args, run.home, run.remote, run.key, run.fileTokens, run.forceFileTokens], [[], run.home, null, null, AGY_FILE_TOKENS.SSH_CLIENT, AGY_FILE_TOKENS.AGY_CLI_FORCE_FILE_TOKEN_STORAGE]);
    assert.equal(run.updates, "true");
    // (its run and its manager's mark: one before it, or another manager's with the same run, is not taken for it)
    const g1 = join(data, "run", "agy-login", "g-1-");
    assert.ok(run.home.startsWith(g1) && /^[0-9a-f]{8}$/.test(run.home.slice(g1.length)), run.home);
    assert.match(readFileSync(dump + ".terminal", "utf8"), /\\u001b\[\?1;2c/);
    await logins.submitCode("g", " 4/0Ab-code ", "en");
    await wait("done");
    assert.equal(JSON.parse(readFileSync(agyToken(home), "utf8")).token.access_token, "ya29.4/0Ab-code");
    assert.equal(JSON.parse(readFileSync(agyAccountFile(home), "utf8")).email, "someone@gmail.com");
    assert.equal(agyToken(home), join(geminiDir(home), "antigravity-cli", "antigravity-oauth-token"));
    const signedIn = await check();
    assert.equal(signedIn.state, "ok");
    assert.match(signedIn.detail ?? "", /someone@gmail\.com/);
  } finally {
    await logins.close();
  }
  // A subscription profile's sessions are given no key: the sign-in in its files is what they run on.
  const { options, driver } = setup();
  const signed = { ...options, profile: { ...options.profile, home, access: { kind: "subscription" } } };
  assert.equal(agyEnv(signed).GEMINI_API_KEY, undefined);
  assert.equal(agyEnv({ ...signed, profile: { ...signed.profile, env: { AGY_UNIFIED_LOGIN: "1" } } }).AGY_UNIFIED_LOGIN, "1");
  const s = await driver.open(signed, () => {});
  await s.dispose();
});

test("older agy querying DA2 before DA1: DA2 is answered alone first, then DA1 once asked", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  const home = join(data, "google-da2-first");
  const dump = join(data, "google-da2-first-dump");
  const env = { ...process.env, PATH: fake, FAKE_DUMP: dump, FAKE_AGY_DA2_FIRST: "1" } as Record<string, string>;
  const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env);
  const wait = (state: LoginState) =>
    new Promise<void>((resolve, reject) => {
      const check = () => {
        const cur = logins.get("g-da2");
        if (cur?.state === state) { off(); resolve(); }
        else if (cur?.state === "failed" && state !== "failed") { off(); reject(new Error(cur.error ?? "login failed")); }
      };
      const off = logins.changes(() => check());
      check();
    });
  try {
    await logins.start({ id: "g-da2", runtime: "agy", home }, "en");
    await wait("needs_code");
    const replies = readFileSync(dump + ".terminal", "utf8").trim().split("\n").map((l) => JSON.parse(l) as string);
    assert.equal(replies.length, 2);
    assert.ok(replies[0].includes("\u001b[>0;276;0c"), `expected DA2 answer in first reply: ${JSON.stringify(replies[0])}`);
    assert.ok(!replies[0].includes("\u001b[?1;2c"), `DA1 must not be sent before asked: ${JSON.stringify(replies[0])}`);
    assert.ok(replies[1].includes("\u001b[?1;2c"), `expected DA1 answer in second reply: ${JSON.stringify(replies[1])}`);
    await logins.submitCode("g-da2", "4/0Ab-da2", "en");
    await wait("done");
    assert.equal(JSON.parse(readFileSync(agyToken(home), "utf8")).token.access_token, "ya29.4/0Ab-da2");
  } finally {
    await logins.close();
  }
});

test("a company's Google account: signed in by Google Cloud's way, its licence chosen, not done on its first file with only a token", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  const home = join(data, "company");
  const dump = join(data, "company-dump");
  const env = { ...process.env, PATH: fake, FAKE_DUMP: dump, AGY_UNIFIED_LOGIN: "1", FAKE_AGY_LICENSES: "1" } as Record<string, string>;
  const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env);
  const wait = async (state: LoginState) => until(() => logins.get("c")?.state === state);
  try {
    await logins.start({ id: "c", runtime: "agy", home, enterprise: true }, "en");
    await wait("needs_code");
    assert.match(logins.get("c")!.url ?? "", /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);
    const run = JSON.parse(readFileSync(dump, "utf8").trim().split("\n").at(-1)!);
    assert.equal(run.unifiedLogin, "0");
    await logins.submitCode("c", "4/0Ab-company", "en");
    await wait("done");
    // Its second way (the arrow down, then Enter), Continue with Google Cloud, the code, then its licence.
    const keys = readFileSync(dump + ".keys", "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(keys.map((k) => [k.step, k.down]), [["menu", true], ["cloud", false], ["gcp-code", false], ["license", false]]);
    // Done only once the licence was written: the sign-in stopped on the file with only its token would be signed out.
    const file = JSON.parse(readFileSync(agyToken(home), "utf8"));
    assert.deepEqual([file.project_id, file.user_tier, file.auth_method], ["company-project", "gcp-ge-ultra-tier", "gcp"]);
    assert.equal(JSON.parse(readFileSync(agyAccountFile(home), "utf8")).email, "someone@company.com");
    const checked = await checkProfile({ runtime: "agy", kind: "subscription", key: "", via: {}, home, env, machine: false, lang: "en" });
    assert.deepEqual([checked.state, checked.plan], ["ok", "Enterprise Ultra"]);
    // A file with only its token (the licence never chosen) is signed out, as `agy` takes it.
    writeFileSync(agyToken(home), JSON.stringify({ token: { access_token: "ya29.x" }, auth_method: "gcp", id_token_email: "someone@company.com" }));
    assert.equal((await checkProfile({ runtime: "agy", kind: "subscription", key: "", via: {}, home, env, machine: false, lang: "en" })).state, "login");
  } finally {
    await logins.close();
  }
});

test("a company's Google account with no licence: Pay As You Go chosen, its Google Cloud project asked of the person; one refused ends the sign-in saying why", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  const home = join(data, "paygo");
  const dump = join(data, "paygo-dump");
  const env = { ...process.env, PATH: fake, FAKE_DUMP: dump } as Record<string, string>;
  const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env);
  const wait = async (state: LoginState) => until(() => logins.get("p")?.state === state);
  try {
    await logins.start({ id: "p", runtime: "agy", home, enterprise: true }, "en");
    await wait("needs_code");
    await logins.submitCode("p", "4/0Ab-paygo", "en");
    await wait("needs_project");
    await assert.rejects(logins.submitCode("p", "  ", "en"), new RegExp(tr("en", "station.login.emptyCode")));
    await logins.submitCode("p", "bad-project", "en");
    await wait("failed");
    assert.match(logins.get("p")!.error ?? "", /Permission denied on project bad-project/);

    await logins.start({ id: "p", runtime: "agy", home, enterprise: true }, "en");
    await wait("needs_code");
    await logins.submitCode("p", "4/0Ab-paygo", "en");
    await wait("needs_project");
    await logins.submitCode("p", " my-project ", "en");
    await wait("done");
    const file = JSON.parse(readFileSync(agyToken(home), "utf8"));
    assert.deepEqual([file.project_id, file.auth_method, file.token.access_token], ["my-project", "gcp", "ya29.4/0Ab-paygo"]);
    const keys = readFileSync(dump + ".keys", "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(keys.slice(-4).map((k) => [k.step, k.down]), [["cloud", false], ["gcp-code", false], ["billing", true], ["project", false]]);
    // A company's account on no tier is Enterprise.
    const checked = await checkProfile({ runtime: "agy", kind: "subscription", key: "", via: {}, home, env, machine: false, lang: "en" });
    assert.deepEqual([checked.state, checked.plan], ["ok", "Enterprise"]);
  } finally {
    await logins.close();
  }
});

// agy 1.5.14 asks how to pay before it looks for licences, and asks a project's region (FB-62).
const agy14 = (name: string, extra: Record<string, string> = {}) => {
  const dump = join(data, `${name}-dump`);
  const env = { ...process.env, PATH: fake, FAKE_DUMP: dump, FAKE_AGY_VERSION: "1.5.14", ...extra } as Record<string, string>;
  const keys = () => readFileSync(dump + ".keys", "utf8").trim().split("\n").map((l) => JSON.parse(l)).map((k) => (k.esc ? [k.step, "esc"] : [k.step, k.down]));
  return { home: join(data, name), env, keys };
};

test("agy 1.5.14, a company's Google account: Subscriptions chosen first, then its licence", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  const { home, env, keys } = agy14("company14", { FAKE_AGY_LICENSES: "1" });
  const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env);
  const wait = async (state: LoginState) => until(() => logins.get("c14")?.state === state);
  try {
    await logins.start({ id: "c14", runtime: "agy", home, enterprise: true }, "en");
    await wait("needs_code");
    await logins.submitCode("c14", "4/0Ab-company", "en");
    await wait("done");
    assert.deepEqual(keys(), [["menu", true], ["cloud", false], ["gcp-code", false], ["billing14", false], ["license", false]]);
    const file = JSON.parse(readFileSync(agyToken(home), "utf8"));
    assert.deepEqual([file.project_id, file.user_tier], ["company-project", "gcp-ge-ultra-tier"]);
  } finally {
    await logins.close();
  }
});

test("agy 1.5.14, a company's Google account with no licence listed: the project asked, its region (global) chosen, its licence assigned there", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  const { home, env, keys } = agy14("assign14", { FAKE_AGY_SELF_ASSIGN: "1" });
  const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env);
  const wait = async (state: LoginState) => until(() => logins.get("a14")?.state === state);
  try {
    await logins.start({ id: "a14", runtime: "agy", home, enterprise: true }, "en");
    await wait("needs_code");
    await logins.submitCode("a14", "4/0Ab-assign", "en");
    await wait("needs_project");
    await logins.submitCode("a14", " my-project ", "en");
    await wait("done");
    assert.deepEqual(keys().slice(-3), [["billing14", false], ["project-sub", false], ["region", false]]);
    const file = JSON.parse(readFileSync(agyToken(home), "utf8"));
    assert.deepEqual([file.project_id, file.region, file.user_tier], ["my-project", "global", "gcp-ge-standard-tier"]);
  } finally {
    await logins.close();
  }
});

test("agy 1.5.14, no licence to be had for the project: back to how to pay, Pay As You Go, the same project typed again", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  const { home, env, keys } = agy14("paygo14");
  const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env);
  const wait = async (state: LoginState) => until(() => logins.get("p14")?.state === state);
  try {
    await logins.start({ id: "p14", runtime: "agy", home, enterprise: true }, "en");
    await wait("needs_code");
    await logins.submitCode("p14", "4/0Ab-paygo14", "en");
    await wait("needs_project");
    await logins.submitCode("p14", "my-project", "en");
    await wait("done");
    assert.deepEqual(keys().slice(3), [
      ["billing14", false], ["project-sub", false], ["region", false], ["assign", "esc"], ["project-sub", "esc"],
      ["billing14", true], ["project-pay", false], ["region", false],
    ]);
    const file = JSON.parse(readFileSync(agyToken(home), "utf8"));
    assert.deepEqual([file.project_id, file.region, file.auth_method, file.user_tier], ["my-project", "global", "gcp", undefined]);
  } finally {
    await logins.close();
  }
});

test("agy 1.5.14, stale Subscriptions redraws during billing switch or Pay As You Go project prompt do not consume Pay As You Go's region or fail sign-in", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  for (const mode of ["region", "all"] as const) {
    const id = `p14-stale-${mode}`;
    const { home, env, keys } = agy14(id, { FAKE_AGY_STALE_REDRAW: mode });
    const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env);
    const wait = async (state: LoginState) => until(() => logins.get(id)?.state === state);
    try {
      await logins.start({ id, runtime: "agy", home, enterprise: true }, "en");
      await wait("needs_code");
      await logins.submitCode(id, "4/0Ab-paygo14-stale", "en");
      await wait("needs_project");
      await logins.submitCode(id, "my-project", "en");
      await wait("done");
      assert.deepEqual(keys().slice(3), [
        ["billing14", false], ["project-sub", false], ["region", false], ["assign", "esc"], ["project-sub", "esc"],
        ["billing14", true], ["project-pay", false], ["region", false],
      ]);
      const file = JSON.parse(readFileSync(agyToken(home), "utf8"));
      assert.deepEqual([file.project_id, file.region, file.auth_method, file.user_tier], ["my-project", "global", "gcp", undefined]);
    } finally {
      await logins.close();
    }
  }
});

test("agy stopped after its code: what it shows is said, not the code blamed; a code it never took still is", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  const { home, env } = agy14("stuck14", { FAKE_AGY_STUCK: "1" });
  const time = testClock();
  const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env, time.clock);
  // (its clock moved on a little as each look is taken, as the sign-in's own waits are on it)
  const ticking = (f: () => boolean) => until(async () => (await time.adjust(50), f()));
  const wait = async (id: string, state: LoginState) => ticking(() => logins.get(id)?.state === state);
  // (each 1 s step waits for look()'s async readFile/CloseReq on libuv to settle before advancing TestClock again;
  // capped at 100 s so it crosses AGY_WAIT_MS = 90 s without ever approaching the 15-minute login TIMEOUT_MS)
  const pastWait = async (id: string) => {
    await settle(5);
    for (let i = 0; i < 100 && logins.get(id)?.state === "verifying"; i++) {
      await time.adjust(1000);
      await settle(5);
    }
  };
  try {
    await logins.start({ id: "s14", runtime: "agy", home, enterprise: true }, "en");
    await wait("s14", "needs_code");
    await logins.submitCode("s14", "4/0Ab-stuck", "en");
    await wait("s14", "needs_project");
    await logins.submitCode("s14", "my-project", "en");
    await ticking(() => existsSync(join(data, "stuck14-dump.keys"))
      && readFileSync(join(data, "stuck14-dump.keys"), "utf8").includes('"step":"region"')
      && String((logins as any).jobs.get("s14")?.output ?? "").includes("Setting up your project"));
    await pastWait("s14");
    assert.equal(logins.get("s14")?.state, "failed");
    const error = logins.get("s14")!.error ?? "";
    assert.notEqual(error, tr("en", "station.login.agyCodeRefused"));
    assert.match(error, /Setting up your project/);
    assert.match(error, /^agy took the code but didn't finish setting up/);

    await logins.start({ id: "b14", runtime: "agy", home: join(data, "bad14"), enterprise: true }, "en");
    await wait("b14", "needs_code");
    await logins.submitCode("b14", "bad", "en");
    await pastWait("b14");
    assert.equal(logins.get("b14")?.error, tr("en", "station.login.agyCodeRefused"));
  } finally {
    await logins.close();
  }
});

test("a sign-in's HOME is its manager's own: one another manager (a station before a restart) left with the same run, signed in, is not taken up, and goes", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  const left = join(data, "run", "agy-login");
  for (const name of ["x14-1", "x14-1-deadbeef"]) {
    mkdirSync(join(left, name, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(join(left, name, ".gemini", "antigravity-cli", "antigravity-oauth-token"), JSON.stringify({ token: { access_token: "ya29.left" }, auth_method: "oauth" }));
  }
  const env = { ...process.env, PATH: fake, FAKE_DUMP: join(data, "x14-dump") } as Record<string, string>;
  const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env);
  try {
    await logins.start({ id: "x14", runtime: "agy", home: join(data, "x14") }, "en");
    // (on a HOME with a sign-in in it `agy` asks nothing: it would never get to its link)
    await until(() => logins.get("x14")?.state === "needs_code");
    assert.deepEqual(readdirSync(left).filter((n) => n.startsWith("x14-") && (n === "x14-1" || n === "x14-1-deadbeef")), []);
  } finally {
    await logins.close();
  }
});
});

test("a company's Google account through the accounts: made a profile that remembers it, signed in again the same way; its plan as `agy` says it", { skip: process.platform === "win32" && "no terminal to sign in in" }, async (t) => {
  const dir = join(data, "company-accounts");
  mkdirSync(dir, { recursive: true });
  const dump = join(dir, "dump");
  const saved = { PATH: process.env.PATH, FAKE_DUMP: process.env.FAKE_DUMP, FAKE_AGY_LICENSES: process.env.FAKE_AGY_LICENSES };
  Object.assign(process.env, { PATH: fake, FAKE_DUMP: dump, FAKE_AGY_LICENSES: "1" });
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  const store = Store.open(":memory:", null);
  const config = new ConfigFile(dir);
  let plan: string | undefined = "Enterprise Plus";
  const accounts = new Accounts({
    data: dir,
    store,
    config,
    machine: null,
    checkOnStart: false,
    loginCommands: { claude: "claude", codex: "codex", agy: "agy" },
    check: (req, lang) => checkProfile({ ...req, env: {}, machine: false, lang }),
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0 }),
    agy: () => ({ models: async () => ["gemini-3.5-flash"], catalog: async () => ({ models: ["gemini-3.5-flash"], efforts: {}, defaults: {}, ...(plan !== undefined ? { plan } : {}) }) }),
  });
  const viewer = { email: "owner@company.com" } as never;
  accounts.start();
  try {
    const { id } = await accounts.newLogin({ access: "agy-enterprise" }, viewer, "en");
    await until(() => accounts.logins.get(id)?.state === "needs_code");
    await accounts.logins.submitCode(id, "4/0Ab-made", "en");
    await until(() => (config.raw().profiles ?? []).length === 1);
    const made = config.raw().profiles[0];
    assert.deepEqual([made.runtime, made.access, made.name], ["agy", { kind: "subscription", enterprise: true }, "someone@company.com"]);
    // Its plan: as `agy` said it; where it says none, its sign-in's.
    assert.equal((await accounts.check(made.id, "en")).plan, "Enterprise Plus");
    plan = undefined;
    assert.equal((await accounts.check(made.id, "en")).plan, "Enterprise Ultra");
    // Signed in again: Google Cloud's way, without being told.
    await accounts.startLogin(made.id, viewer, "en");
    await until(() => accounts.logins.get(made.id)?.state === "needs_code");
    const keys = readFileSync(dump + ".keys", "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(keys.slice(-2).map((k) => [k.step, k.down]), [["menu", true], ["cloud", false]]);
    accounts.logins.cancel(made.id);
  } finally {
    await accounts.close();
    store.close();
  }
});

/// A sign-in as `agy` keeps it, in a profile's agy/ (as a sign-in before left it).
