// The real Pion client core against this host over the real mesh (core-station-harness.ts): what a person sees of a
// station of this very build, made by the core of the station's own bytes. Each read a mock of either side passed:
// a station of this build said 版本不兼容 (its `host` reading not the `Host` the cores read), and a new chat refused on
// a station whose one account failed its check.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, constants, openSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";
import { ask, buildCore, coreAndStation, coreSkip, Hub, WS } from "./core-station-harness.ts";

setupRetireHarness();
const off = skip || coreSkip;
let coreBin = "";
before(() => {
  if (!off) coreBin = buildCore();
});

test("the core shows a station of this build online and readable, its machine's meters with it", { skip: off, timeout: 120_000 }, async () => {
  const w = await coreAndStation(coreBin);
  w.core.send({ id: 11, subscribe: { topic: "stations", scope: WS } });
  await w.core.until(11, (v) => Array.isArray(v) && v[0]?.online === true && typeof v[0]?.summary === "string" && v[0].summary.includes("GB"), "the station up, its machine said");
  const row = w.core.view(11)[0];
  assert.deepEqual(row.problems ?? [], [], `nothing wrong with a station of this build: ${JSON.stringify(row)}`);
});

// A station's overview read by the core as its stream opens (`sync.ts` `#first`): a stream opened afresh is told none
// until it changes, and the core's read of it once waited on the stream's own task (the mesh's waits take the task
// they are asked on), its answer never told: the account page waited on for ever.
test("the core reads the overview of a station of this build as its stream opens", { skip: off, timeout: 120_000 }, async () => {
  const w = await coreAndStation(coreBin);
  w.core.send({ id: 11, subscribe: { topic: "overview", station: w.st } });
  await w.core.until(11, (v) => Array.isArray(v?.profiles) && v.claudeTokenSignIn === true, "the station's overview, its accounts and the token sign-in");
});

// Claude Code refusing the account's key, as it says it (`Invalid API key · Please run /login`): the turn ends failed.
const REFUSING = `#!/bin/sh
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"s-refused","model":"default","tools":[],"mcp_servers":[]}'
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":true,"duration_ms":1,"num_turns":1,"session_id":"s-refused","result":"Invalid API key · Please run /login"}'
done
`;

test("an account refusal stops new chats and explains why an existing chat cannot run", { skip: off, timeout: 120_000 }, async () => {
  let refuse = false;
  const w = await coreAndStation(coreBin, REFUSING, { refuseKey: () => refuse });
  w.core.send({ id: 13, subscribe: { topic: "overview", station: w.st } });
  w.core.send({ id: 11, subscribe: { topic: "chats", scope: WS } });
  const account = (state: "ok" | "failed", reason?: string) => w.core.until(13, (v) => {
    const seen = v?.profiles?.[0]?.check;
    return seen?.state === state && seen.reason === reason;
  }, `the core sees the account as ${state}`);
  await account("ok");
  const picked = await w.core.call(20, "newChat.create", { station: w.st, scope: WS, key: "" });
  assert.ok(picked.ok?.key, JSON.stringify(picked));
  refuse = true;
  const checked = await ask(w.door, "POST", "/profiles/p/check", {}, { "stillfail-lang": "en" });
  assert.equal(checked.status, 200, checked.text);
  const check = checked.json.check ?? checked.json;
  assert.equal(check.state, "failed", checked.text);
  assert.equal(check.reason, "auth", checked.text);
  assert.equal(check.detail, "Anthropic refused this key (401)", checked.text);
  await account("failed", "auth");
  const rejected = await w.core.call(22, "newChat.create", { station: w.st, scope: WS, key: "" });
  assert.equal(rejected.error?.code, "invalid_params", JSON.stringify(rejected));
  assert.equal(rejected.error.message, "暂无可用的 Profile，请检查 Profile 或重新登录。");
  const sent = await w.core.call(21, "chat.send", { station: w.st, session: picked.ok.key, text: "the first words" });
  assert.ok(!sent.error, JSON.stringify(sent));
  // (listed as made on the station; its row's preview is whatever came last, the words or the refusal after them, so the
  // words are read off the station once its turn ran)
  await w.core.until(11, (v) => JSON.stringify(v ?? "").includes("chat:c-"), "the new chat listed, made on the station");
  const row = JSON.stringify(w.core.view(11)).match(/"session":"(chat:c-[0-9a-f]+)"/);
  assert.ok(row, JSON.stringify(w.core.view(11)));
  w.core.send({ id: 12, subscribe: { topic: "chat", station: w.st, session: row![1] } });
  // (on its agent, where the person reads the chat: its turn failed, its account the reason)
  await w.core.until(12, (v) => v?.agents?.[0]?.status === "failed" && (v.agents[0].attention ?? []).some((a: any) => a.kind === "account" && /检查失败|check failed/i.test(a.text) && /Anthropic refused this key \(401\)/.test(a.more ?? "")), "the chat says why its turn did not run");
  const listed = await ask(w.door, "GET", "/chats");
  assert.ok(listed.text.includes("the first words"), `the station has the chat: ${listed.text.slice(0, 500)}`);
});

// A chat open on the device while its turn runs, the turn then ending: the device is told it ended (the host's `session`
// event, events.ts `flush`). The turn is held until the chat shows it running, so the order is the same each time:
// a host that tells no `session` left the agent "running" for good on the device.
/// Hold the FIFO with O_RDWR|O_NONBLOCK so releasing never blocks the event loop if the reader exits early.
function createReleaseGate(fifoPath: string) {
  execFileSync("mkfifo", [fifoPath]);
  const fd = openSync(fifoPath, constants.O_RDWR | constants.O_NONBLOCK);
  let closed = false;
  return {
    release() {
      if (closed) throw new Error("release gate already closed");
      writeSync(fd, "go\n");
    },
    close() {
      if (closed) return;
      closed = true;
      closeSync(fd);
    },
  };
}

test("a chat open while its turn runs is told as the turn ends", { skip: off, timeout: 120_000 }, async () => {
  const gatePath = join(fresh("gate"), "go");
  const gate = createReleaseGate(gatePath);
  try {
    const held = REFUSING.replace(`*) continue ;; esac\n`, `*) continue ;; esac\n  read -r _ < '${gatePath}'\n`);
    const w = await coreAndStation(coreBin, held);
    w.core.send({ id: 11, subscribe: { topic: "chats", scope: WS } });
    await w.core.until(11, (v) => v?.glyph?.online === 1, "the station linked");
    const picked = await w.core.call(20, "newChat.create", { station: w.st, scope: WS, key: "" });
    assert.ok(picked.ok?.key, JSON.stringify(picked));
    const sent = await w.core.call(21, "chat.send", { station: w.st, session: picked.ok.key, text: "the first words" });
    assert.ok(!sent.error, JSON.stringify(sent));
    await w.core.until(11, (v) => JSON.stringify(v ?? "").includes("chat:c-"), "the new chat listed");
    const row = JSON.stringify(w.core.view(11)).match(/"session":"(chat:c-[0-9a-f]+)"/);
    w.core.send({ id: 12, subscribe: { topic: "chat", station: w.st, session: row![1] } });
    await w.core.until(12, (v) => v?.agents?.[0]?.status === "running", "the chat shows its turn running");
    // (the turn let go: Claude Code answers, refusing the account's key)
    gate.release();
    await w.core.until(12, (v) => v?.agents?.[0]?.status === "failed" && v.agents[0].session?.running !== true, "the chat told its turn ended");
  } finally {
    gate.close();
  }
});

// A Hub socket whose upstream died while its downstream still drips (asymmetric half-dead): what the core asks meanwhile
// goes up into nothing. The core, its Hub probes shortened as `HubClientPool::set_timeouts` takes them from the build
// (its request deadline left at 30 s, so a slow core still sends the read up the socket: live-contract-hub.mjs
// `HALF_DEAD`), must find the socket out by its unanswered probes (the drips never standing in for an answer) and
// carry the read on the real P2P link to this host, answered as the station answers it, well inside a bound, never its
// 30 s deadline.
test("a half-dead Hub socket is found out and the read asked meanwhile is answered by the station over P2P within a bounded wall clock", { skip: off, timeout: 120_000 }, async () => {
  const hub = new Hub();
  const w = await coreAndStation(coreBin, undefined, { hub, env: { STILLFAIL_E2E_HUB_PING_MS: "400", STILLFAIL_E2E_HUB_GRACE_MS: "400" } });
  w.core.send({ id: 11, subscribe: { topic: "stations", scope: WS } });
  await w.core.until(11, (v) => Array.isArray(v) && v[0]?.online === true, "the station up");
  await hub.until(() => hub.conns.some((c) => c.pings >= 1 && !c.closed), "a Hub socket up, its probes answered");
  // (what the station answers this read when the Hub carries none of it: the P2P link's answer)
  const peek = { station: w.st, key: "s-none", path: "notes.md" };
  const before = await w.core.call(20, "file.peek", peek);
  await hub.until(() => hub.conns.some((c) => c.opens >= 1), "the read offered to the Hub first");

  // (it dies in two steps, `Hub.halfDead`: its OPENs swallowed while its probes are still answered, so the read's OPEN
  // must go up it; then, from that OPEN on (`deadAt`), its probes unanswered too. Dying at once raced the read's OPEN
  // against the keepalive closing the socket, which a slow core lost, its read sent up the replacement socket)
  const bad = hub.conns.find((c) => !c.closed)!;
  hub.halfDead(bad, "/peek");
  // (its time taken as it settles, not after the socket closed)
  const asked = Date.now();
  let settledAt = 0;
  const read = w.core.call(21, "file.peek", peek).then((m) => { settledAt = Date.now(); hub.changed(); return m; });
  // (told at once, never waited out, where the read's OPEN can no longer come up this socket: it closed first, or the
  // read settled first. Only what was seen is told: the cause may be this process stalling, or the core routing the read
  // elsewhere)
  await hub.until(() => bad.halfDead || bad.closed || settledAt > 0, "the read's OPEN sent up the socket while its probes were still answered", 5000);
  assert.ok(bad.halfDead, `the read's OPEN had not come up conn #${bad.no} when ${bad.closed ? "it closed" : "the read settled"}: ${JSON.stringify(hub.conns.map(({ socket, ...c }) => c))}`);
  await hub.until(() => bad.closed, "the half-dead socket closed by the core", 5000);
  const answered = await read;
  const took = settledAt - asked;
  // (at least one drip came after a probe that went unanswered, and the socket was still closed within the bound: the
  // drips did not stand in for an answer. Counted as caused, never by how often a timer fired)
  assert.ok(bad.deadDrips >= 1 && bad.deadPings >= 1, `probes went up unanswered while the Hub kept dripping: ${JSON.stringify({ deadDrips: bad.deadDrips, deadPings: bad.deadPings })}`);
  assert.ok(bad.closedAt - bad.deadAt < 5000, `the half-dead socket found out in ${bad.closedAt - bad.deadAt} ms`);
  assert.ok(took < 5000, `the read asked while half-dead answered in ${took} ms: ${JSON.stringify(answered)}`);
  // (the station's own answer, as over P2P before: never a Hub deadline, never the device's own failure)
  const said = (m: any) => JSON.stringify(m.ok ?? m.error?.code);
  assert.ok(said(before) !== undefined, `the read over P2P before said something: ${JSON.stringify(before)}`);
  assert.equal(said(answered), said(before), `the read answered as the station answers it: ${JSON.stringify(answered)} (before: ${JSON.stringify(before)})`);
  assert.ok(!["hub_timeout", "host", "timeout"].includes(answered.error?.code), JSON.stringify(answered));
});

test("multi-account recap counts each signed-in member of a shared station once", { skip: off, timeout: 120_000 }, async () => {
  let step = "coreAndStation";
  let w: Awaited<ReturnType<typeof coreAndStation>> | null = null;
  const onHang = () => {
    let detail = "";
    try {
      const msgs = (w?.core.messages ?? []).slice(-25).map((m) => JSON.stringify(m).slice(0, 240));
      detail = "  detail: " + [
        `step=${step}`,
        `cloud.reqs (${w?.cloud.reqs.length ?? 0}):\n${(w?.cloud.reqs ?? []).join("\n")}`,
        `view(11)=${JSON.stringify(w?.core.view(11))}`,
        `view(12)=${JSON.stringify(w?.core.view(12))}`,
        `core.messages (${w?.core.messages.length ?? 0}, last 25):\n${msgs.join("\n")}`,
        `core.stderr:\n${(w?.core.stderr ?? "").slice(-1024)}`,
        `station.stderr:\n${(w?.station.err() ?? "").slice(-1024)}`,
      ].join("\n").replace(/\n/g, "\n    ") + "\n";
    } catch (e) {
      detail = `  detail error: ${e instanceof Error ? e.message : String(e)}\n`;
    }
    try {
      const dir = process.env.STILLFAIL_TEST_HUNG;
      // setup-env.mjs writes the test and handles first.
      if (dir) appendFileSync(join(dir, String(process.pid)), detail);
      else process.stderr.write(detail);
    } catch { /* best-effort hang diagnostic */ }
  };
  process.on("SIGUSR2", onHang);
  try {
    w = await coreAndStation(coreBin, undefined, { secondAccount: true });
    step = "post-sessions";
    const chat = await ask(w.door, "POST", "/sessions", { runtime: "claude", profile: "p", model: "claude-opus-5-5", title: "Recap" });
    assert.equal(chat.status, 200, chat.text);
    const { key, thread } = chat.json;
    // Only Lin and Kai are signed in. Different counts expose a missing or reused identity.
    step = "insert-usage";
    const db = new DatabaseSync(join(w.data, "stillfail.db"), { timeout: 5000 });
    try {
      const insert = db.prepare(`
        INSERT INTO usage (id, at, session, turn, thread, person, profile, runtime, model, subagent, fast, input, cache_read, cache_write, cache_write_long, output, calls, context, context_window)
        VALUES (?, ?, ?, ?, ?, ?, 'p', 'claude', 'claude-opus-5-5', 0, 0, 1200, 0, 0, 0, 400, ?, 1000, 200000)
      `);
      for (const [person, calls] of [["lin", 3], ["kai", 7], ["pat", 19]] as const) {
        insert.run("usage-" + person, Date.UTC(2026, 5, 15, 12), key, "turn-" + person, typeof thread === "number" ? thread : thread?.id ?? null, person + "@example.com", calls);
      }
    } finally {
      db.close();
    }
    step = "wait-stations";
    w.core.send({ id: 11, subscribe: { topic: "stations", scope: WS } });
    await w.core.shown(11, (v) => v?.[0]?.online === true);
    step = "wait-calls-10";
    w.core.send({ id: 12, subscribe: { topic: "usageRecap", scope: WS, year: 2026 } });
    const calls = (n: number) => w!.core.shown(12, (v) => parseInt(v?.callsText, 10) === n && !v.reading && !v.partial);
    await calls(10);
    assert.equal(w.core.view(12).activeDays, 1);
    step = "signOut";
    const out = await w.core.call(13, "auth.signOut", { account: "user-kai" });
    assert.ok(!out.error, JSON.stringify(out));
    step = "wait-calls-3";
    await calls(3);
  } finally {
    process.off("SIGUSR2", onHang);
  }
});
