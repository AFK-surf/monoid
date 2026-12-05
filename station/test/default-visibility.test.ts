// Whether a connect's new conversations show in the lists (sessions/visibility.ts): `threads.default_hidden` and a
// viewer's own showing (`shown_chats`), `defaultVisibility` checked as a connect is put, a new conversation hidden by
// `hide` or by a decision model's `listed` answered with its tier in one request, failing open to shown, and shown
// again for everyone as it asks a person.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DecisionConfig } from "../src/sessions/decision.ts";
import { decideMany } from "../src/sessions/decision.ts";
import { TIER_DECISION_MS, TIER_QUESTION } from "../src/sessions/model-tiers.ts";
import { chooseNew, LISTED_QUESTION, visibilityOf } from "../src/sessions/visibility.ts";
import { connectEdits } from "../src/api/routes/connects.ts";
import { overview } from "../src/api/overview.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { CmftConnectRuntime, cmftConnectSessionKey } from "../src/comma/cmft.ts";
import { liveClock } from "../src/ops/fibers.ts";
import { Store, newMessage } from "../src/store/store.ts";
import { Rig, say, settle, testClock } from "./hub-fakes.ts";

type Asked = { url: string; body: any };

async function provider(answer: (asked: Asked) => { status: number; body: unknown }) {
  const asked: Asked[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const a = { url: req.url ?? "", body: JSON.parse(text) };
    asked.push(a);
    const out = answer(a);
    res.writeHead(out.status, { "content-type": "application/json" });
    res.end(JSON.stringify(out.body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    asked,
    jev: (): DecisionConfig => ({ provider: "jev", endpoint: `${base}/systemone`, model: "jev-latest", apiKey: "", sessionHeader: false, threshold: 0.85 }),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const choice = (picked: string, others: string[]) => ({ type: "choice", probabilities: Object.fromEntries([[picked, 0.9], ...others.map((o) => [o, 0.1 / others.length])]) });
/// Jev's answer: `listed` hide for a message saying "nightly", show otherwise; `tier` high for "design", low otherwise.
const jevAnswer = (a: Asked) => {
  const state = String(a.body.state);
  const answers: Record<string, unknown> = {};
  if (a.body.questions[TIER_QUESTION]) answers[TIER_QUESTION] = state.includes("design") ? choice("high", ["low", "medium"]) : choice("low", ["high", "medium"]);
  if (a.body.questions[LISTED_QUESTION]) answers[LISTED_QUESTION] = state.includes("nightly") ? choice("hide", ["show"]) : choice("show", ["hide"]);
  return { status: 200, body: { answers } };
};

async function waitUntil(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 100_000 && !ready(); i++) await new Promise((done) => setImmediate(done));
  assert.ok(ready(), "never came");
}

// ── the store ──

function storeRig() {
  const store = Store.open(":memory:", null);
  store.insertSession({ key: "s1", connect: "c1", runtime: "claude", profile: "cc", workspace: "/w/s1", token: "t", createdAt: 1, lastActiveAt: 1 });
  const chat = store.openThread("slack", "C1", "1.1", null, null);
  store.joinThread(chat.id, "s1", "c1");
  store.insertMessage(newMessage(chat.id, "1.2", "person", "a@x", "nightly report"));
  return { store, chat };
}

test("a chat hidden by its connect is out of every list but for one who shows it; one hidden by hand stays hidden", () => {
  const { store, chat } = storeRig();
  const changes: any[] = [];
  store.subscribe((c) => changes.push(c));
  assert.equal(store.chatHiddenFor("a@x", chat.id), false);
  assert.equal(store.setDefaultHidden(chat.id, true), true);
  assert.equal(store.setDefaultHidden(chat.id, true), false, "already so: nothing");
  assert.deepEqual(changes.filter((c) => c.type === "thread"), [{ type: "thread", id: chat.id, entries: [] }], "told as its chat changed");
  assert.equal(store.getThread(chat.id)!.hiddenAt, null, "never archived");
  assert.equal(store.chatHiddenFor("a@x", chat.id), true);
  assert.equal(store.chatHiddenFor("b@x", chat.id), true);
  // a viewer showing it: theirs alone
  store.setChatHidden("a@x", chat.id, false);
  assert.equal(store.chatHiddenFor("a@x", chat.id), false);
  assert.equal(store.chatHiddenFor("b@x", chat.id), true);
  // hiding it again by hand drops the showing
  store.setChatHidden("a@x", chat.id, true);
  assert.equal(store.chatHiddenFor("a@x", chat.id), true);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM shown_chats").get()!.n, 0);
  // a chat shown by default hidden by hand stays hidden for that one even as its connect shows it again
  store.setDefaultHidden(chat.id, false);
  assert.equal(store.chatHiddenFor("a@x", chat.id), true);
  assert.equal(store.chatHiddenFor("b@x", chat.id), false);
  // showing a chat its connect did not hide keeps no mark
  store.setChatHidden("b@x", chat.id, false);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM shown_chats").get()!.n, 0);
});

test("a card posted in a hidden chat, or a turn ending asking a person, shows it again for everyone", () => {
  const { store, chat } = storeRig();
  store.setDefaultHidden(chat.id, true);
  assert.equal(store.asksPerson(chat.id), false);
  store.insertMessage({ ...newMessage(chat.id, "1.3", "agent", "s1", "deploy?"), card: { type: "options", options: [{ label: "yes" }, { label: "no" }] } });
  assert.equal(store.chatHiddenFor("b@x", chat.id), false, "the card shows it (default_hidden_asked)");
  assert.equal(store.asksPerson(chat.id), true);

  const other = storeRig();
  other.store.setDefaultHidden(other.chat.id, true);
  const changes: any[] = [];
  other.store.subscribe((c) => changes.push(c));
  other.store.surfaceAsked("s1");
  assert.equal(other.store.chatHiddenFor("b@x", other.chat.id), false);
  assert.deepEqual(changes, [{ type: "thread", id: other.chat.id, entries: [] }]);
  other.store.surfaceAsked("s1");
  assert.equal(changes.length, 1, "shown already: nothing told");
});

test("a thread removed with its session takes its showing marks with it", () => {
  const { store, chat } = storeRig();
  store.setDefaultHidden(chat.id, true);
  store.setChatHidden("a@x", chat.id, false);
  store.deleteSession("s1");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM shown_chats").get()!.n, 0);
});

// ── the decision ──

test("tier and listing go to Jev in one request; a Router's always shown", async () => {
  const p = await provider(jevAnswer);
  try {
    const ask = (q: any, s: unknown) => decideMany(p.jev(), q, s, TIER_DECISION_MS);
    const both = await chooseNew("the nightly design sync", { tier: true, visibility: "auto" }, ask, liveClock);
    assert.equal(p.asked.length, 1, "one request");
    assert.deepEqual(Object.keys(p.asked[0]!.body.questions).sort(), [LISTED_QUESTION, TIER_QUESTION]);
    assert.equal(both.tier!.tier, "high");
    assert.equal(both.hidden, true);
    const listed = await chooseNew("please review my change", { tier: false, visibility: "auto" }, ask, liveClock);
    assert.deepEqual(Object.keys(p.asked[1]!.body.questions), [LISTED_QUESTION]);
    assert.equal(listed.hidden, false);
    assert.equal(listed.tier, undefined);
    // `hide` asks nothing
    assert.equal((await chooseNew("x", { tier: false, visibility: "hide" }, ask, liveClock)).hidden, true);
    assert.equal(p.asked.length, 2);
  } finally {
    await p.close();
  }
  assert.equal(visibilityOf({ kind: "comma", defaultVisibility: "hide" }, false), "show", "a Comma Router");
  assert.equal(visibilityOf({ kind: "comma", defaultVisibility: "hide" }, true), "hide", "its Worker");
  assert.equal(visibilityOf({ kind: "slack" }, false), "show", "none said");
});

test("no model, an error or no answer in time leaves it shown, its tier medium", async () => {
  assert.equal((await chooseNew("nightly", { tier: true, visibility: "auto" }, undefined, liveClock)).hidden, false);
  const failing = await chooseNew("nightly", { tier: true, visibility: "auto" }, async () => {
    throw new Error("boom");
  }, liveClock);
  assert.equal(failing.hidden, false);
  assert.equal(failing.tier!.tier, "medium");
  const time = testClock();
  let done = false;
  const late = chooseNew("nightly", { tier: false, visibility: "auto" }, () => new Promise(() => {}), time.clock).then((c) => {
    done = true;
    return c;
  });
  await time.begun(1);
  await time.adjust(TIER_DECISION_MS);
  const c = await late;
  assert.equal(done, true);
  assert.equal(c.hidden, false);
  assert.equal(c.listed!.decided, false);
});

// ── PUT /connects/:id ──

function edits(rig: Rig, decisionModels: string[]) {
  return connectEdits({
    config: { raw: () => rig.raw, updateSoon: async (f: (r: any) => void) => { f(rig.raw); rig.edit(() => {}); } } as never,
    data: rig.dir,
    hub: () => rig.hub,
    decisionModels: () => decisionModels.map((id) => ({ id })),
    overview: (v, lang) => overview({ store: rig.store, hub: rig.hub, cloud: { state: null, membership: () => null, reached: true } as never, config: () => rig.raw }, v, lang),
    entry: () => undefined,
  });
}
const viewer = { sub: "u1", email: "lin@example.com", name: "Lin", role: "owner" as const, workspace: "ws", home: true, device: "d1" };
const req = { viewer, lang: "en" as const, path: "/connects/cl" } as never;

test("PUT /connects/:id takes show, hide and auto (auto only with a verified decision model), kept as an app from before edits", async () => {
  const rig = new Rig();
  const saved = () => rig.raw.connects.find((c: any) => c.id === "cl");
  const none = edits(rig, []);
  await assert.rejects(() => none.putConnect(req, "cl", { defaultVisibility: "sometimes" }), (x: any) => x?.status === 400);
  await assert.rejects(() => none.putConnect(req, "cl", { defaultVisibility: "auto" }), (x: any) => x?.status === 400 && /decision model/.test(x.message));
  assert.equal(saved().defaultVisibility, undefined);
  let ov: any = await none.putConnect(req, "cl", { defaultVisibility: "hide" });
  assert.equal(saved().defaultVisibility, "hide");
  assert.equal(ov.connects.find((c: any) => c.id === "cl").defaultVisibility, "hide");
  await none.putConnect(req, "cl", { enabled: false });
  assert.equal(saved().defaultVisibility, "hide", "kept when not given");
  await edits(rig, ["jev-latest"]).putConnect(req, "cl", { defaultVisibility: "auto" });
  assert.equal(saved().defaultVisibility, "auto");
  assert.equal(hubConfig(rig.raw, rig.dir).connects.find((c) => c.id === "cl")!.defaultVisibility, "auto");
  // the decision model gone: the rest still edits, and it goes back to show or hide
  await none.putConnect(req, "cl", { enabled: true });
  assert.equal(saved().defaultVisibility, "auto");
  await none.putConnect(req, "cl", { defaultVisibility: "show" });
  assert.equal("defaultVisibility" in saved(), false, "show is written as none, what a station from before reads");
  ov = await none.putConnect(req, "cl", { defaultVisibility: null });
  assert.equal(ov.connects.find((c: any) => c.id === "cl").defaultVisibility, "show");
});

// ── a connect's new conversations ──

function visibleRig(visibility: "hide" | "auto", auto = false) {
  const rig = new Rig();
  rig.edit((raw) => {
    raw.connects[0].defaultVisibility = visibility;
    if (auto) {
      const tiers = { low: { runtime: "codex", model: "gpt-mini" }, medium: { runtime: "claude", model: "sonnet" }, high: { runtime: "claude", model: "opus", effort: "high" } };
      raw.connects[0].bind = { runtime: "claude", model: "sonnet", auto: { decisionModel: "jev-latest", tiers } };
    }
  });
  return rig;
}
const hiddenOf = (rig: Rig, key: string) => rig.store.sessionThreads(key).map((t) => rig.store.chatHiddenFor("lin@example.com", t.thread.id));

test("a hide connect's new conversation runs and is out of the lists", async () => {
  const rig = visibleRig("hide");
  await rig.accept(say("<@UBOT> nightly report"));
  await settle();
  const key = rig.claude.last().options.route;
  assert.deepEqual(hiddenOf(rig, key), [true]);
});

test("an auto connect with tiers asks tier and listing in one request; hidden as decided, shown on no answer", async () => {
  const p = await provider(jevAnswer);
  const rig = visibleRig("auto", true);
  rig.hub.decisionTransport = () => p.jev();
  try {
    await rig.accept(say("<@UBOT> nightly design check"));
    await settle();
    const key = rig.claude.last().options.route;
    assert.equal(p.asked.length, 1);
    assert.deepEqual(Object.keys(p.asked[0]!.body.questions).sort(), [LISTED_QUESTION, TIER_QUESTION]);
    assert.equal(rig.session(key).model, "opus");
    assert.deepEqual(hiddenOf(rig, key), [true]);
    await rig.accept(say("<@UBOT> design it please"));
    await settle();
    assert.deepEqual(hiddenOf(rig, rig.claude.last().options.route), [false]);
  } finally {
    await p.close();
  }
});

test("an auto connect without tiers decides its listing after the conversation started, its first message not held", async () => {
  const p = await provider(jevAnswer);
  const rig = visibleRig("auto");
  rig.hub.firstDecisionModel = () => "jev-latest";
  rig.hub.decisionTransport = () => p.jev();
  try {
    await rig.accept(say("<@UBOT> nightly report"));
    await settle();
    const key = rig.claude.last().options.route;
    await waitUntil(() => hiddenOf(rig, key)[0] === true);
    assert.deepEqual(Object.keys(p.asked[0]!.body.questions), [LISTED_QUESTION]);
    // a turn ending asking a person shows it again
    rig.store.surfaceAsked(key);
    assert.deepEqual(hiddenOf(rig, key), [false]);
  } finally {
    await p.close();
  }
});

// ── a Comma connect ──

test("a Comma connect's hide keeps its Workers' new chats out of the lists, never its Router's", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-cmft-visibility-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const bind = { runtime: "claude", model: "claude-sonnet-5-5", profiles: ["prof-claude"] };
  const fakeHub = {
    config: () => ({ dataDir: dir, connects: [{ id: "comma-v", kind: "comma", enabled: true, bind, defaultVisibility: "hide" }], profiles: [{ id: "prof-claude", enabled: true, runtimes: ["claude"], models: ["claude-sonnet-5-5"], named: [] }] }),
    clock: liveClock,
    workspaces: () => ["ws-1"],
    projectsOn: () => false,
    accounts: { pick: (fits: any[]) => fits[0]! },
    deliver: () => {},
    notifySessionChanged: async () => {},
    unarchiveSession: () => {},
    live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
  } as any;
  const server = "https://salix-staging.comma.surf";
  const cmft = new CmftConnectRuntime({ hub: fakeHub, store, dataDir: dir, sendNotification: () => true, connectServerUrl: () => server });
  cmft.start();
  const hidden = (key: string) => store.sessionThreads(key).map((t) => store.chatHiddenFor("lin@example.com", t.thread.id));
  await cmft.dispatch("comma-v", server, "ws-1", { id: "w1", thread_key: "cmft:worker:t1", text: "nightly sync", metadata: { role: "worker" } });
  await cmft.dispatch("comma-v", server, "ws-1", { id: "r1", thread_key: "cmft:router:t1", text: "hello" });
  assert.deepEqual(hidden(cmftConnectSessionKey("comma-v", "cmft:worker:t1")), [true]);
  assert.deepEqual(hidden(cmftConnectSessionKey("comma-v", "cmft:router:t1")), [false]);
});
