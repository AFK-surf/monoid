// Both cores fed one station, step for step, and what their pages say held the same (stateful parity): the TypeScript
// core (`client/core-ts`, on its tests' station fixture `station-fixture.ts`) and the Pion core (`parity_cli`'s session
// on real SQLite, its station's every request answered by a copy of the same fixture: `stateful_handlers.pion`). Each
// scenario does to both what a page asks, what the station tells on its stream and the clock passing, and compares the
// topics' values whole: a chat's unread line as it opens, is shown and read; a read the station refused and asked again;
// a second agent and a new chat merged into the list; the prefs (language, workspace) and every page after them; the
// stream's cursor as it ends, resumes and goes quiet; another workspace beside. Where the cores are known to say
// something apart, the test says what and why, and holds both to it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { buildPion, nodeSql } from "./parity-b6d2-budgets-support.mjs";
import { setCurrent } from "../../../client/core-ts/src/i18n.ts";
import { MARKS, base, chatsOf, started, stationHost, stationReplies, status, threadView } from "../../../client/core-ts/test/station-fixture.ts";
import { apply as applyOps } from "../../../client/core-ts/src/delta.ts";

// (the TypeScript core's own Effect, from its packages)
const { Effect } = await import(pathToFileURL(createRequire(new URL("../../../client/core-ts/package.json", import.meta.url)).resolve("effect")).href);

const ORIGIN = "https://stillfail.test/admin/api";

/// `parity_cli`, its `sql.*` asks answered by a `node:sqlite` database and its station's requests by a station
/// fixture of the TypeScript core's tests (`stationHost`), as the TypeScript core's are.
class PionCore {
  constructor(bin, sql, station) {
    this.proc = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.sql = sql;
    this.station = station;
    this.buf = "";
    this.waiting = [];
    this.stderr = "";
    this.chain = Promise.resolve();
    this.proc.stderr.on("data", (c) => (this.stderr = (this.stderr + c).slice(-4000)));
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      for (let nl; (nl = this.buf.indexOf("\n")) >= 0; ) {
        const msg = JSON.parse(this.buf.slice(0, nl));
        this.buf = this.buf.slice(nl + 1);
        if ("sqlReq" in msg) this.#sql(msg.sqlReq);
        else if ("stationReq" in msg) this.chain = this.chain.then(() => this.#station(msg.stationReq));
        else this.waiting.shift()?.(msg);
      }
    });
  }
  #reply(o) {
    this.proc.stdin.write(`${JSON.stringify(o)}\n`);
  }
  #sql({ op, args }) {
    try {
      if (op === "sql.open") return this.#reply({ ok: { id: 1 } });
      if (op === "sql.close") return this.#reply({ ok: null });
      if (op === "sql.inTransaction") return this.#reply({ ok: this.sql.raw.isTransaction });
      if (op === "sql.exec") return this.#reply({ ok: (this.sql.exec(args.sql), null) });
      if (op === "sql.run") return this.#reply({ ok: this.sql.run(args.sql, args.params ?? []) });
      if (op === "sql.all") return this.#reply({ ok: this.sql.all(args.sql, args.params ?? []) });
      this.#reply({ err: `unsupported ${op}` });
    } catch (e) {
      this.#reply({ err: String(e?.message ?? e) });
    }
  }
  async #station({ method, path: p, headers, body }) {
    const bytes = Buffer.from(body, "base64");
    // (asked plain: what is compared is what the station says, not how it is packed)
    const req = { method, url: ORIGIN + p, headers: headers.filter(([k]) => k.toLowerCase() !== "accept-encoding"), body: bytes.length > 0 || method !== "GET" ? new Uint8Array(bytes) : null };
    const res = await Effect.runPromise(Effect.result(this.station.host.fetch(req)));
    if (res._tag === "Failure") return this.#reply({ unreached: true });
    const r = res.success;
    this.#reply({ status: r.status, headers: r.headers, body: Buffer.from(r.body).toString("base64") });
  }
  async call(op, args) {
    const resp = await new Promise((resolve) => {
      this.waiting.push(resolve);
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    });
    if ("err" in resp) throw new Error(`${op}: ${resp.err} ${this.stderr}`);
    return resp.ok;
  }
  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

let dir, bin;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-stateful-"));
  const p = buildPion(dir);
  bin = p.proc.spawnfile;
  p.close();
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const ME = { user: { sub: "s1", email: "a@x.com", name: "" }, workspaces: [{ id: "ws", name: "W", role: "owner" }] };
/// What the station's `/events` stream says first as it opens (station-fixture.ts `stationHost`).
const FIRST = `retry: 3000\n\nevent: made\ndata: ${JSON.stringify({ rows: true, marks: true, shared: true })}\n\n`;

/// One station (`station-fixture.ts`'s `ws/st`, as `answers` and `setup` make it) feeding both cores, each through its
/// own copy, and every step done to both: what the page asks, what the station tells, the clock passing.
class Pair {
  /// `answers`: what each core's station answers (made once for each: a station changes its own as it is written to);
  /// `setup(s, answers)`: anything more of each.
  static async of(name, answersOf, setup, more = []) {
    // (the TypeScript core's words are in one language for the process: each pair starts in Chinese)
    setCurrent("zh");
    const tsAnswers = answersOf();
    const piAnswers = answersOf();
    const p = new Pair();
    p.ts = await started(tsAnswers, 0, undefined, (st) => {
      if (more.length > 0) st.cloud.more = more;
      setup?.(st, tsAnswers);
    });
    p.answers = [tsAnswers, piAnswers];
    p.t0 = p.ts.host.nowMs() - 500;
    p.ui = p.ts.core.connect();
    p.tsValues = new Map();
    p.piValues = new Map();
    p.piFrames = [];
    p.station = stationHost(piAnswers);
    if (more.length > 0) p.station.cloud.more = more;
    setup?.(p.station, piAnswers);
    p.sql = nodeSql(path.join(dir, `${name}.db`));
    p.pi = new PionCore(bin, p.sql, p.station);
    try {
      await p.#begin(more);
    } catch (e) {
      p.close();
      throw e;
    }
    return p;
  }
  async #begin(more) {
    const p = this;
    await p.pi.call("l5real.initPionDb", {});
    await p.pi.call("budget.open", { workspace: "ws", station: "ws/st", email: "a@x.com", sub: "s1", openAccount: true, live: true, startMs: p.t0, online: ["ws/st"], me: { ...ME, workspaces: [...ME.workspaces, ...more.map((w) => ({ id: w.id, name: w.name, role: w.role ?? "member" }))] } });
    // (the workspace as still.fail cloud says it to the TypeScript core: its stations' names, its role)
    const view = await Effect.runPromise(p.station.host.fetch({ method: "GET", url: "https://stillfail.test/v1/workspaces/ws", headers: [], body: null }));
    p.#took(await p.pi.call("budget.cloudWorkspace", { value: { name: "W", ...JSON.parse(Buffer.from(view.body).toString()) }, shortFixtureIds: true }));
    for (const w of more) {
      const other = await Effect.runPromise(p.station.host.fetch({ method: "GET", url: `https://stillfail.test/v1/workspaces/${w.id}`, headers: [], body: null }));
      p.#took(await p.pi.call("budget.cloudWorkspace", { value: { name: w.name, ...JSON.parse(Buffer.from(other.body).toString()) }, shortFixtureIds: true, otherWorkspace: true }));
    }
    p.#took(await p.pi.call("stateful.attach", { station: "ws/st", workspace: "ws", first: FIRST, cloudOrigin: p.ts.host.cloudOrigin(), deviceApp: "", resumes: p.station.gate.resumes, marks: p.station.gate.marks }));
    p.#took(await p.pi.call("budget.advance", { ms: 500 }));
    await p.settle();
    // (as every app says first what it is)
    await p.say({ id: 100, call: "client.device", params: { app: "desktop", build: "0.1.7200", client: "still.fail mbui", locale: "zh-CN" } });
  }
  #took(frames) {
    for (const m of Array.isArray(frames) ? frames : [frames]) {
      if (process.env.DBG && m && ("ok" in m || "error" in m)) console.log("PI-ANS", JSON.stringify(m).slice(0, 300));
      if (!m || typeof m.id !== "number") continue;
      this.piFrames.push(m);
      if ("value" in m) this.piValues.set(m.id, m.value);
      else if ("delta" in m) this.piValues.set(m.id, applyOps(this.piValues.get(m.id), m.delta));
    }
  }
  #tsTook() {
    for (const [, m] of this.ts.host.takeEmitted()) {
      if (process.env.DBG && ("ok" in m || "error" in m)) console.log("TS-ANS", JSON.stringify(m).slice(0, 300));
      if ("value" in m) this.tsValues.set(m.id, m.value);
      else if ("delta" in m) this.tsValues.set(m.id, applyOps(this.tsValues.get(m.id), m.delta));
    }
  }
  /// What the page says, to both (`{id, subscribe}`, `{id, call, params}`).
  async say(msg) {
    this.ts.core.receiveJson(this.ui, JSON.stringify(msg));
    this.#took(await this.pi.call("core.wire", { msg }));
    await this.settle();
  }
  /// An event the station tells on its open stream.
  async tell(name, data, id) {
    this.ts.push(name, data, id);
    this.#took(await this.pi.call("stateful.tell", { station: "ws/st", chunk: `${id !== undefined ? `id: ${id}\n` : ""}event: ${name}\ndata: ${JSON.stringify(data)}\n\n` }));
    await this.settle();
  }
  /// The station's open `/events` stream ends (each core opens it again).
  async end() {
    this.ts.end();
    this.#took(await this.pi.call("stateful.end", { station: "ws/st" }));
    await this.settle();
  }
  /// The `/events` paths each core opened, in order.
  async opened() {
    return [this.ts.streams.map((x) => x.path), await this.pi.call("stateful.paths", { station: "ws/st" })];
  }
  async pass(ms) {
    await this.ts.host.time.pass(ms);
    this.#took(await this.pi.call("budget.advance", { ms }));
    this.#tsTook();
  }
  /// What both did by now (the TypeScript core's `settle`: its coalescing window passed).
  async settle() {
    await this.pass(220);
  }
  values(id) {
    return [this.tsValues.get(id), this.piValues.get(id)];
  }
  asked(re) {
    const of = (h) => h.requests.filter((r) => re.test(`${r.method} ${r.url.replace(ORIGIN, "")}`)).length;
    return [of(this.ts.host), of(this.station.host)];
  }
  close() {
    this.ts.core.close();
    this.pi.close();
    this.sql.close();
  }
}

/// Both cores' values of one subscription the same, `pick` of it where given; and what they are.
function same(pair, id, what, pick = (v) => v) {
  const [t, p] = pair.values(id).map((v) => (v === undefined ? undefined : pick(v)));
  assert.notEqual(t, undefined, `${what}: the TypeScript core said nothing`);
  assert.deepEqual(p, t, `${what}: the Pion core says otherwise`);
  return t;
}

const said = (n, at = n) => ({ thread: 7, n, kind: "message", ts: `${n}.0`, authorKind: "agent", author: "k1", authorName: null, text: `好 ${n}`, at });

test("unreadLine: as the chat opens, as it is shown, read with its end in view, and opened again", async () => {
  const pair = await Pair.of("unread", () => ({
    ...base(),
    "GET /threads": [threadView(7, 3, 1, 2)],
    "GET /threads/7/entries?limit=50": { first: 1, last: 3, entries: [said(1), said(2), said(3)] },
    "PUT /threads/7/read": { n: 3 },
  }));
  try {
    await pair.say({ id: 1, subscribe: { topic: "chat", station: "ws/st", thread: 7 } });
    assert.equal(same(pair, 1, "opened", (v) => v).unreadLine, 2);
    await pair.say({ id: 2, call: "client.focus", params: { visible: true, focused: true, chat: { station: "ws/st", thread: 7, end: false } } });
    same(pair, 1, "shown, its end out of view");
    assert.deepEqual(pair.asked(/^PUT \/threads\/7\/read/), [0, 0]);
    await pair.say({ id: 3, call: "client.focus", params: { chat: { station: "ws/st", thread: 7, end: true } } });
    await pair.say({ id: 4, call: "client.focus", params: { visible: true } });
    assert.equal(same(pair, 1, "its end in view").unreadLine, 2);
    assert.deepEqual(pair.asked(/^PUT \/threads\/7\/read/), [1, 1]);
  } finally {
    pair.close();
  }
});

test("a read the station refused: kept or rolled back, asked again, then told by the station", async () => {
  const unread = () => ({
    ...base(),
    "GET /threads": [threadView(7, 3, 1, 2)],
    "GET /threads/7/entries?limit=50": { first: 1, last: 3, entries: [said(1), said(2), said(3)] },
    "GET /chats?marks=1": { ...MARKS, reads: { "7": 1 } },
  });
  // (each core's station refuses its first read; it takes the next, and says so after)
  const setup = (s, answers) => stationReplies(s.host, (req) => {
    if (req.method !== "PUT" || !req.url.endsWith("/threads/7/read")) return undefined;
    if (!s.refused) {
      s.refused = true;
      return status(500, { error: "busy" });
    }
    answers["GET /threads"] = [threadView(7, 3, 3, 0)];
    answers["GET /chats?marks=1"] = { ...MARKS, reads: { "7": 3 } };
    return { n: 3 };
  });
  const pair = await Pair.of("read-refused", unread, setup);
  try {
    await pair.say({ id: 5, subscribe: { topic: "chats", scope: "ws" } });
    await pair.say({ id: 1, subscribe: { topic: "chat", station: "ws/st", thread: 7 } });
    same(pair, 5, "the list before");
    same(pair, 1, "the chat before");
    await pair.say({ id: 2, call: "client.focus", params: { visible: true, focused: true, chat: { station: "ws/st", thread: 7, end: true } } });
    await pair.pass(1000);
    assert.deepEqual(pair.asked(/^PUT \/threads\/7\/read/), [1, 1]);
    // The one thing the cores say apart while a refused read waits to be asked again: the TypeScript core keeps the
    // thread read as it asked it (station/sync.ts `read`: `putRead` and `#heldReads` before the answer, kept until the
    // station's next summary says otherwise), the Pion core never writes it before a 2xx and takes back what it held
    // (cc_read_recovery.pion `rollback_viewer_mark_read`): its row and its thread are unread again.
    const unreadOf = (v) => v.days[0].items[0].unread;
    assert.deepEqual(pair.values(5).map(unreadOf), [false, true], "the row after a refused read");
    assert.deepEqual(pair.values(1).map((v) => v.thread.unread), [0, 2], "the thread after a refused read");
    same(pair, 5, "the list once the read was refused", (v) => ({ ...v, days: v.days.map((d) => ({ ...d, items: d.items.map((i) => ({ ...i, unread: null })) })) }));
    same(pair, 1, "the chat once the read was refused", (v) => ({ ...v, thread: { ...v.thread, unread: null } }));
    // (the page leaves and comes back: each asks again, the TypeScript core on its retry's time, the Pion core at once)
    await pair.say({ id: 3, call: "client.focus", params: { visible: false } });
    await pair.say({ id: 4, call: "client.focus", params: { visible: true, focused: true, chat: { station: "ws/st", thread: 7, end: true } } });
    await pair.pass(90_000);
    assert.deepEqual(pair.asked(/^PUT \/threads\/7\/read/), [2, 2], "each asked once more, and taken");
    same(pair, 5, "the list read again");
    same(pair, 1, "the chat read again");
    // (the station says it read, as another device of the person's read it)
    await pair.tell("read", { thread: 7, n: 3 });
    same(pair, 5, "the list told read");
    same(pair, 1, "the chat told read");
  } finally {
    pair.close();
  }
});

function pickerStation() {
  const answers = base();
  const model = "gpt-6-astra";
  const profiles = ["p1", "p2"].map((id) => ({
    id, name: id + "@example.com", runtime: "codex", runtimes: ["codex"], models: [model], access: { kind: "subscription" }, check: { state: "ok" },
  }));
  answers["GET /overview"] = { ...answers["GET /overview"], profiles, accountSubsets: true };
  Object.assign(answers["GET /chats?shared=1"][0].agents[0], { runtime: "codex", model });
  const session = { ...answers["GET /sessions"][0], runtime: "codex", model, profile: "p1" };
  answers["GET /sessions"] = [session];
  answers["GET /sessions/k1"].session = session;
  return answers;
}

test("a session picker leaves an unknown account selection alone when saving effort", async () => {
  const pair = await Pair.of("session-save", () => {
    const answers = pickerStation();
    answers["GET /sessions"] = status(503, {});
    answers["GET /sessions/k1"] = status(503, {});
    answers["POST /sessions/k1/settings"] = { ok: true };
    return answers;
  });
  try {
    await pair.tell("overview", pair.answers[0]["GET /overview"]);
    const params = { station: "ws/st", of: "session:k1" };
    await pair.say({ id: 1, subscribe: { topic: "pick", ...params } });
    await pair.say({ id: 2, call: "pick.save", params: { ...params, effort: "medium" } });
    const writes = [pair.ts, pair.station].map(({ host }) => host.requests
      .filter((r) => r.method === "POST" && r.url.endsWith("/sessions/k1/settings"))
      .map((r) => JSON.parse(new TextDecoder().decode(r.body))));
    assert.deepEqual(writes, [[{ model: "gpt-6-astra", effort: "medium" }], [{ model: "gpt-6-astra", effort: "medium" }]]);
  } finally {
    pair.close();
  }
});

test("the open session picker follows the current account and a later pin", async () => {
  const pair = await Pair.of("session-pick", pickerStation);
  const selection = (v) => ({ current: v.accounts.find((a) => a.current)?.id, pinned: v.draft.profile, repick: v.repick });
  try {
    await pair.say({ id: 1, subscribe: { topic: "session", station: "ws/st", key: "k1" } });
    await pair.say({ id: 2, subscribe: { topic: "pick", station: "ws/st", of: "session:k1" } });
    await pair.tell("overview", pair.answers[0]["GET /overview"]);
    const auto = same(pair, 2, "automatic allocation", selection);
    assert.equal(auto.current, "p1");
    assert.ok(auto.repick);
    await pair.tell("session", { ...pair.answers[0]["GET /sessions"][0], profile: "p2", profilePinned: true });
    assert.deepEqual(same(pair, 2, "pinned account", selection), { current: "p2", pinned: "p2", repick: undefined });
  } finally {
    pair.close();
  }
});

test("a second agent joins a chat and a new chat comes: sessions and threads merged into the list", async () => {
  const pair = await Pair.of("merge", base);
  try {
    await pair.say({ id: 5, subscribe: { topic: "chats", scope: "ws" } });
    await pair.say({ id: 1, subscribe: { topic: "chat", station: "ws/st", thread: 7 } });
    same(pair, 5, "the list before");
    const now = chatsOf([
      { thread: 7, title: "部署", agents: [{ key: "k1" }, { key: "k2", process: "warm" }], lastActiveAt: 9, last: { seq: 3 } },
      { thread: 9, title: "登录", agents: [{ key: "k3" }], lastActiveAt: 10, last: { seq: 1, text: "修一下登录" }, unread: true },
    ]);
    for (const answers of pair.answers) Object.assign(answers, now, { "GET /threads/9/entries?limit=50": { first: 1, last: 1, entries: [{ ...said(1, 10), thread: 9 }] } });
    await pair.tell("session", now["GET /sessions"][1]);
    same(pair, 5, "a session alone");
    await pair.tell("thread", { id: 7, sessions: now["GET /threads"][0].sessions });
    await pair.tell("chat-shared", now["GET /chats?shared=1"][0]);
    same(pair, 5, "bound to its thread");
    same(pair, 1, "its chat");
    await pair.tell("session", now["GET /sessions"][2]);
    await pair.tell("thread", { id: 9, entries: [{ ...said(1, 10), thread: 9 }] });
    await pair.tell("chat-shared", now["GET /chats?shared=1"][1]);
    await pair.pass(2000);
    same(pair, 5, "a new chat with its first message");
  } finally {
    pair.close();
  }
});

test("prefs: the language and the workspace set, and every page after them", async () => {
  const pair = await Pair.of("prefs", base);
  try {
    await pair.say({ id: 6, subscribe: { topic: "prefs" } });
    await pair.say({ id: 1, subscribe: { topic: "chat", station: "ws/st", thread: 7 } });
    await pair.say({ id: 5, subscribe: { topic: "chats", scope: "ws" } });
    // The one thing the cores say apart of the prefs: where none is kept, the Pion core says the workspace it runs in
    // (`prefs_view.pion` `default_workspace`, which `core_runtime` holds the account's mounted workspace to), the
    // TypeScript core none (`prefs.ts` `shown`: as kept).
    assert.deepEqual(pair.values(6).map((v) => v.workspace), [undefined, "ws"]);
    same(pair, 6, "the device's prefs", (v) => ({ ...v, workspace: v.workspace === "ws" ? undefined : v.workspace }));
    for (const [i, params] of [{ workspace: "ws" }, { otherWorkspaces: true }, { language: "en" }, { language: "ja" }, { language: "zh" }].entries()) {
      // (the TypeScript core's tests hold its words' language, `helpers.ts` `holdLanguage`: here it follows the prefs
      // as `prefs.ts` `followLang` has it follow them in the app)
      if (params.language) setCurrent(params.language);
      await pair.say({ id: 20 + i, call: "prefs.set", params });
      const said = JSON.stringify(params);
      same(pair, 6, `prefs after ${said}`);
      // (the pages say it at once. What the cores keep worded beside a record, a list's rows and a message's times, is
      // worded again as the core's language follows the prefs, which the TypeScript core's tests hold: compared where
      // the language does not change)
      const unworded = (v) => ({ ...v, messages: v.messages.map((m) => ({ ...m, time: null })), thread: { ...v.thread, lastMessage: null, time: null } });
      const kept = !params.language || params.language === "zh";
      same(pair, 1, `the chat after ${said}`, kept ? (v) => v : unworded);
      await pair.pass(60_000);
      same(pair, 1, `the chat a minute after ${said}`, kept ? (v) => v : unworded);
      if (kept) same(pair, 5, `the list a minute after ${said}`);
    }
  } finally {
    pair.close();
  }
});

test("the stream's cursor: told where the log is, resumed from the last event, and what it says after", async () => {
  const pair = await Pair.of("cursor", () => ({ ...base(), "GET /threads/7/entries?limit=50": { first: 1, last: 3, entries: [said(1), said(2), said(3)] } }), (s) => {
    s.gate.marks = true;
    s.gate.resumes = true;
  });
  try {
    await pair.say({ id: 1, subscribe: { topic: "chat", station: "ws/st", thread: 7 } });
    await pair.say({ id: 5, subscribe: { topic: "chats", scope: "ws" } });
    await pair.tell("thread", { id: 7, entries: [said(4, 4)] }, "abcdef.4");
    same(pair, 1, "told a message");
    // (a stream told an event and ended: each opens it again from that event)
    await pair.end();
    await pair.pass(5000);
    const [tsPaths, piPaths] = await pair.opened();
    const since = (p) => /since=([^&]*)/.exec(p)?.[1] ?? null;
    assert.deepEqual(piPaths.map(since), tsPaths.map(since), `the cursors each stream was opened from: ${JSON.stringify([tsPaths, piPaths])}`);
    assert.equal(since(tsPaths.at(-1)), "abcdef.4");
    await pair.tell("thread", { id: 7, entries: [said(5, 5)] }, "abcdef.5");
    same(pair, 1, "told a message on the resumed stream");
    await pair.tell("read", { thread: 7, n: 5 }, "abcdef.6");
    same(pair, 1, "told on the resumed stream");
    same(pair, 5, "the list after it");
    // (ended once more: from the newest)
    await pair.end();
    await pair.pass(5000);
    const [tsAgain, piAgain] = await pair.opened();
    assert.deepEqual(piAgain.map(since), tsAgain.map(since));
    assert.equal(since(tsAgain.at(-1)), "abcdef.6");
    // (a stream that says nothing for long is let go and opened again, from where it was)
    await pair.pass(120_000);
    const [tsQuiet, piQuiet] = await pair.opened();
    assert.deepEqual(piQuiet.map(since), tsQuiet.map(since), `after a quiet stream: ${JSON.stringify([tsQuiet, piQuiet])}`);
    same(pair, 1, "the chat after a quiet stream");
  } finally {
    pair.close();
  }
});

// (the account's workspaces as the cloud says them reach each core by its own way here, the TypeScript core's from its
// cloud's answers and the Pion core's as the rig hands them over: what the pages of each workspace say is compared)
test("another workspace beside: what each says stays its own, as the one in view moves", async () => {
  const pair = await Pair.of("workspaces", base, undefined, [{ id: "w2", name: "Lab", role: "member" }]);
  try {
    await pair.say({ id: 5, subscribe: { topic: "chats", scope: "ws" } });
    await pair.say({ id: 8, subscribe: { topic: "chats", scope: "w2" } });
    await pair.say({ id: 9, subscribe: { topic: "workspaceMarks" } });
    same(pair, 5, "the first's list");
    same(pair, 8, "the other's list: none of the first's chats");
    assert.deepEqual(pair.values(8).map((v) => v.days.length), [0, 0]);
    same(pair, 9, "the marks of each");
    await pair.tell("thread", { id: 7, entries: [said(4, 4)] });
    for (const [i, ws] of ["w2", "ws"].entries()) {
      await pair.say({ id: 30 + i, call: "prefs.set", params: { workspace: ws } });
      await pair.pass(2000);
      same(pair, 5, `the first's list, ${ws} in view`);
      same(pair, 8, `the other's list, ${ws} in view`);
      same(pair, 9, `the marks, ${ws} in view`);
    }
  } finally {
    pair.close();
  }
});

// (the jobs' chats as each core finds them, `data.ts` `chatOfJob`, `cc_job_chats.pion`: a job's session a chat's id,
// listed or archived; a chat's own session; a sub-agent's, among a chat's agents alone; one no chat has; one that is an
// archived chat's id and a listed chat's session at once, where the listed one comes first; a job that names its chat)
test("jobs' chats: by a chat's id listed or archived, its session, a sub-agent's, none, and a listed one before an archived one", async () => {
  const startedAt = 1;
  const job = (id, session, more = {}) => ({ id, session, name: `job ${id}`, command: `run ${id}`, state: "running", port: null, startedAt, notices: [], ...more });
  const jobs = [
    job("j-id", "c-a"),
    job("j-session", "k-a"),
    job("j-sub", "k-sub"),
    job("j-archived", "c-arch"),
    job("j-none", "nope"),
    job("j-both", "c-x"),
    job("j-chat", "k-other", { chat: { id: "c-a", title: "部署", archived: false } }),
  ];
  const answers = () => {
    const listed = chatsOf([
      { thread: 7, title: "部署", agents: [{ key: "k-a" }], lastActiveAt: 7, last: { seq: 3 } },
      { thread: 8, title: "子代理", agents: [{ key: "k-b" }, { key: "k-sub" }], lastActiveAt: 8, last: { seq: 1 }, mine: false },
      { thread: 9, title: "同名", agents: [{ key: "c-x" }], lastActiveAt: 9, last: { seq: 1 } },
    ]);
    // (a chat's id apart from its session: the first one's)
    listed["GET /chats?shared=1"][0].id = "c-a";
    const archivedRow = (id, session, title, at) => ({ id, session, thread: null, title, agents: [{ key: session, runtime: "claude", model: null, effort: null, process: "cold", pending: 0, lastTurn: null }], last: null, lastActiveAt: at, archived: { at, by: "manual", alone: false } });
    return {
      ...base(),
      ...listed,
      "GET /chats?archived=1": [archivedRow("c-arch", "k-arch", "旧的", 5), archivedRow("c-x", "k-x", "旧的同名", 4)],
      "GET /jobs": jobs,
    };
  };
  const pair = await Pair.of("jobs-chats", answers, (s) => {
    // (two members: whose a job is comes of its chat, `mine`)
    s.cloud.also = { members: [{ id: "s1", email: "a@x.com", name: "A", role: "owner" }, { id: "s2", email: "b@x.com", name: "B", role: "member" }] };
  });
  try {
    await pair.pi.call("budget.stationJobs", { station: "ws/st", body: jobs });
    await pair.say({ id: 2, subscribe: { topic: "archive", scope: "ws" } });
    await pair.say({ id: 5, subscribe: { topic: "longJobs", scope: "ws", every: true } });
    await pair.say({ id: 6, subscribe: { topic: "fleet", scope: "ws" } });
    await pair.say({ id: 7, subscribe: { topic: "chatJobs", station: "ws/st", thread: 7 } });
    await pair.pass(2000);
    const chatsOfJobs = same(pair, 5, "the long jobs and their chats", (v) => v);
    same(pair, 6, "the fleet");
    same(pair, 7, "a chat's jobs");
    assert.ok(JSON.stringify(chatsOfJobs).includes("c-arch"), `the archived chat is named: ${JSON.stringify(chatsOfJobs).slice(0, 600)}`);
    // (a job told again as it is held changes nothing; one moved is told)
    await pair.tell("job", jobs[0]);
    same(pair, 5, "a job told again as held");
    await pair.tell("job", { ...jobs[2], name: "job j-sub moved" });
    same(pair, 5, "a job moved");
    same(pair, 6, "the fleet after a job moved");
  } finally {
    pair.close();
  }
});
