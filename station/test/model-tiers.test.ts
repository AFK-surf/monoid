// A connect's automatic run (sessions/model-tiers.ts): a new conversation's first message asked of a decision model
// for its tier, over Jev's own probabilities and a chat model's logprobs, once, failing open to `medium`.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { decideMany, type DecisionConfig } from "../src/sessions/decision.ts";
import { chooseTier, TIER_DECISION_MS, TIER_EVIDENCE_UNITS, TIER_QUESTION, tierEvidence, tierQuestion } from "../src/sessions/model-tiers.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectEdits } from "../src/api/routes/connects.ts";
import { CmftConnectRuntime, cmftConnectSessionKey } from "../src/comma/cmft.ts";
import { liveClock } from "../src/ops/fibers.ts";
import { Store } from "../src/store/store.ts";
import { overview } from "../src/api/overview.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Rig, reply, say, settle, testClock } from "./hub-fakes.ts";

type Asked = { url: string; body: any };

/// A decision provider on loopback answering each request with `answer(asked)` (null: never answers).
async function provider(answer: (asked: Asked) => { status: number; body: unknown } | null) {
  const asked: Asked[] = [];
  const held: (() => void)[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const a = { url: req.url ?? "", body: JSON.parse(text) };
    asked.push(a);
    const out = answer(a);
    if (out === null) {
      held.push(() => res.destroy());
      return;
    }
    res.writeHead(out.status, { "content-type": "application/json" });
    res.end(JSON.stringify(out.body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    asked,
    jev: (): DecisionConfig => ({ provider: "jev", endpoint: `${base}/systemone`, model: "jev-latest", apiKey: "", sessionHeader: false, threshold: 0.85 }),
    chat: (): DecisionConfig => ({ provider: "chat_logprobs", endpoint: `${base}/chat/completions`, model: "qwen-flash", apiKey: "k", sessionHeader: false, threshold: 0.85 }),
    close: () => {
      for (const h of held.splice(0)) h();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const jevAnswer = (tier: string) => ({ answers: { [TIER_QUESTION]: { type: "choice", probabilities: { high: tier === "high" ? 0.9 : 0.05, low: tier === "low" ? 0.9 : 0.05, medium: tier === "medium" ? 0.9 : 0.05 } } } });
// Criteria in the order the question gives them: high A, low B, medium C.
const letterOf: Record<string, string> = { high: "A", low: "B", medium: "C" };
const logprobsAnswer = (tier: string) => ({
  choices: [{ logprobs: { content: [{ top_logprobs: ["A", "B", "C"].map((token) => ({ token, logprob: Math.log(token === letterOf[tier] ? 0.96 : 0.02) })) }] } }],
});

for (const tier of ["low", "medium", "high"] as const) {
  test(`Jev's probabilities route a message to ${tier} in one request of its questions`, async () => {
    const p = await provider(() => ({ status: 200, body: jevAnswer(tier) }));
    try {
      const answers = await decideMany(p.jev(), [[TIER_QUESTION, tierQuestion()]], tierEvidence("untrusted words"));
      assert.equal(answers[TIER_QUESTION]!.selected, tier);
      assert.equal(p.asked.length, 1);
      assert.equal(p.asked[0]!.url, "/systemone");
      assert.deepEqual(Object.keys(p.asked[0]!.body.questions), [TIER_QUESTION]);
      assert.ok(!p.asked[0]!.body.questions[TIER_QUESTION].instructions.includes("untrusted words"), "evidence stays out of the instructions");
      assert.ok(String(p.asked[0]!.body.state).includes("untrusted words"));
    } finally {
      await p.close();
    }
  });

  test(`a chat model's logprobs route a message to ${tier}`, async () => {
    const p = await provider(() => ({ status: 200, body: logprobsAnswer(tier) }));
    try {
      const answers = await decideMany(p.chat(), [[TIER_QUESTION, tierQuestion()]], tierEvidence("untrusted words"));
      assert.equal(answers[TIER_QUESTION]!.selected, tier);
      assert.equal(p.asked[0]!.url, "/chat/completions");
      assert.equal(p.asked[0]!.body.max_completion_tokens, 1);
      assert.ok(!p.asked[0]!.body.messages[0].content.includes("untrusted words"));
    } finally {
      await p.close();
    }
  });
}

test("several questions go to Jev in one request and to a chat model one request each", async () => {
  const other = { instructions: "Is it a greeting?", criteria: [["no", "Not a greeting."], ["yes", "A greeting."]] as [string, string][] };
  const jev = await provider((a) => ({
    status: 200,
    body: { answers: { ...jevAnswer("low").answers, other: { type: "choice", probabilities: { no: 0.1, yes: 0.9 } } }, model: a.body.model },
  }));
  const chat = await provider((a) => ({ status: 200, body: a.body.messages[0].content.includes("greeting") ? { choices: [{ logprobs: { content: [{ top_logprobs: [{ token: "A", logprob: Math.log(0.1) }, { token: "B", logprob: Math.log(0.9) }] }] } }] } : logprobsAnswer("low") }));
  try {
    const one = await decideMany(jev.jev(), [[TIER_QUESTION, tierQuestion()], ["other", other]], { message: "hi" });
    assert.equal(jev.asked.length, 1);
    assert.deepEqual(Object.keys(jev.asked[0]!.body.questions).sort(), ["other", TIER_QUESTION].sort());
    assert.equal(one[TIER_QUESTION]!.selected, "low");
    assert.equal(one.other!.selected, "yes");
    const two = await decideMany(chat.chat(), [[TIER_QUESTION, tierQuestion()], ["other", other]], { message: "hi" });
    assert.equal(chat.asked.length, 2);
    assert.equal(two[TIER_QUESTION]!.selected, "low");
    assert.equal(two.other!.selected, "yes");
  } finally {
    await jev.close();
    await chat.close();
  }
});

test("a long first message is shown cut, and says so", () => {
  const long = "x".repeat(TIER_EVIDENCE_UNITS + 10);
  const e = tierEvidence(long);
  assert.equal(e.message.length, TIER_EVIDENCE_UNITS);
  assert.equal(e.cut, true);
  assert.deepEqual(tierEvidence("short"), { message: "short" });
});

test("no decision model, an error or a wrong answer starts the session on medium", async () => {
  const time = testClock();
  assert.deepEqual(await chooseTier("hi", undefined, time.clock), { tier: "medium", decided: false, why: "no decision model" });
  const failed = await chooseTier("hi", async () => { throw new Error("decision provider HTTP 500"); }, time.clock);
  assert.equal(failed.tier, "medium");
  assert.equal(failed.decided, false);
  const wrong = await chooseTier("hi", async () => ({}), time.clock);
  assert.equal(wrong.tier, "medium");
  assert.equal(wrong.decided, false);
});

test("a decision model that does not answer in time starts the session on medium at TIER_DECISION_MS", async () => {
  const time = testClock();
  let done = false;
  const choice = chooseTier("hi", () => new Promise(() => {}), time.clock).then((c) => {
    done = true;
    return c;
  });
  await time.begun(1);
  await time.adjust(TIER_DECISION_MS - 1);
  await settle();
  assert.equal(done, false, "it waits its bound");
  await time.adjust(1);
  const c = await choice;
  assert.equal(c.tier, "medium");
  assert.equal(c.decided, false);
});

// ── a connect's new conversations ──

const tiers = {
  low: { runtime: "codex", model: "gpt-mini" },
  medium: { runtime: "claude", model: "sonnet" },
  high: { runtime: "claude", model: "opus", effort: "high" },
};

function autoRig() {
  const rig = new Rig();
  rig.edit((raw) => {
    raw.connects[0].bind = { runtime: "claude", model: "sonnet", auto: { decisionModel: "jev-latest", tiers } };
  });
  return rig;
}

for (const provided of ["jev", "chat"] as const) {
  test(`a new conversation runs on its first message's tier (${provided}), asked once and kept as it goes on`, async () => {
    const p = await provider((a) => ({ status: 200, body: provided === "jev" ? jevAnswer(String(a.body.state).includes("design") ? "high" : "low") : logprobsAnswer(a.body.messages[1].content.includes("design") ? "high" : "low") }));
    const rig = autoRig();
    rig.hub.decisionTransport = () => (provided === "jev" ? p.jev() : p.chat());
    try {
      const first = say("<@UBOT> design the whole storage layer again");
      await rig.accept(first);
      await settle();
      const key = rig.claude.last().options.route;
      assert.equal(rig.session(key).runtime, "claude");
      assert.equal(rig.session(key).model, "opus");
      assert.equal(rig.session(key).effort, "high");
      assert.equal(p.asked.length, 1);
      // What follows goes on where it started, the decision not asked again.
      await rig.accept(reply(first, "2000.000200", "<@UBOT> thanks, hi"));
      await settle();
      assert.equal(rig.session(key).model, "opus");
      assert.equal(p.asked.length, 1);
      // Another conversation is its own.
      await rig.accept(say("<@UBOT> hi"));
      await settle();
      const low = rig.codex.last().options.route;
      assert.equal(rig.session(low).runtime, "codex");
      assert.equal(rig.session(low).model, "gpt-mini");
      assert.equal(p.asked.length, 2);
    } finally {
      await p.close();
    }
  });
}

test("a model the message names wins over the automatic run, which is not asked", async () => {
  const p = await provider(() => ({ status: 200, body: jevAnswer("high") }));
  const rig = autoRig();
  rig.hub.decisionTransport = () => p.jev();
  try {
    await rig.accept(say("<@UBOT> design it", { model: { runtime: "codex", model: null } }));
    await settle();
    const key = rig.codex.last().options.route;
    assert.equal(rig.session(key).runtime, "codex");
    assert.equal(p.asked.length, 0);
  } finally {
    await p.close();
  }
});

test("a decision provider that fails starts the conversation on medium, its message delivered", async () => {
  const p = await provider(() => ({ status: 500, body: {} }));
  const rig = autoRig();
  rig.hub.decisionTransport = () => p.jev();
  try {
    await rig.accept(say("<@UBOT> design it"));
    await settle();
    const key = rig.claude.last().options.route;
    assert.equal(rig.session(key).model, "sonnet");
    assert.equal(p.asked.length, 1);
  } finally {
    await p.close();
  }
});

test("with no decision model usable the conversation starts on medium without asking", async () => {
  const rig = autoRig();
  await rig.accept(say("<@UBOT> design it"));
  await settle();
  const key = rig.claude.last().options.route;
  assert.equal(rig.session(key).model, "sonnet");
});

// ── PUT /connects/:id and the overview ──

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

test("PUT /connects/:id takes an automatic run of a verified decision model, its medium what older stations read", async () => {
  const rig = new Rig();
  const e = edits(rig, ["jev-latest"]);
  const saved = () => rig.raw.connects.find((c: any) => c.id === "cl");
  await assert.rejects(() => e.putConnect(req, "cl", { bind: { auto: { decisionModel: "other", tiers } } }), (x: any) => x?.status === 400, "a decision model the station has not verified");
  await assert.rejects(() => edits(rig, []).putConnect(req, "cl", { bind: { auto: { decisionModel: "jev-latest", tiers } } }), (x: any) => x?.status === 400, "none verified now");
  await assert.rejects(() => e.putConnect(req, "cl", { bind: { auto: { decisionModel: "jev-latest", tiers: { low: tiers.low, medium: tiers.medium } } } }), (x: any) => x?.status === 400, "every tier");
  await assert.rejects(() => e.putConnect(req, "cl", { bind: { auto: { decisionModel: "jev-latest", tiers: { ...tiers, low: { model: "x" } } } } }), "a tier names its runtime");
  await assert.rejects(() => e.putConnect(req, "cl", { bind: { auto: { decisionModel: "jev-latest", tiers: { ...tiers, high: { runtime: "nope" } } } } }));
  await assert.rejects(() => e.putConnect(req, "cl", { bind: { auto: { decisionModel: "jev-latest", tiers: { ...tiers, high: { runtime: "claude", profile: "cx" } } } } }), "each tier checked as a bind is");
  assert.equal(saved().bind.auto, undefined, "nothing refused is kept");

  const ov: any = await e.putConnect(req, "cl", { bind: { runtime: "codex", model: "ignored", auto: { decisionModel: "jev-latest", tiers } } });
  assert.deepEqual(saved().bind, { runtime: "claude", model: "sonnet", auto: { decisionModel: "jev-latest", tiers } });
  assert.equal(ov.connectAutoTiers, true);
  const shown = ov.connects.find((c: any) => c.id === "cl").bind;
  assert.equal(shown.model, "sonnet");
  assert.equal(shown.auto.decisionModel, "jev-latest");
  assert.equal(shown.auto.tiers.high.model, "opus");
  assert.equal(shown.auto.tiers.high.effort, "high");
  assert.equal(hubConfig(rig.raw, rig.dir).connects.find((c) => c.id === "cl")!.bind.auto!.tiers.low.runtime, "codex");

  // An app from before changing its model or anything else keeps the automatic run, its medium what it set.
  await e.putConnect(req, "cl", { enabled: false });
  assert.deepEqual(saved().bind.auto.tiers, tiers);
  await e.putConnect(req, "cl", { bind: { model: "haiku" } });
  assert.equal(saved().bind.model, "haiku");
  assert.deepEqual(saved().bind.auto.tiers.medium, { runtime: "claude", model: "haiku" });
  assert.deepEqual(saved().bind.auto.tiers.high, tiers.high);

  // A decision model named alone keeps the tiers it had.
  await e.putConnect(req, "cl", { bind: { auto: { decisionModel: "jev-latest" } } });
  assert.deepEqual(saved().bind.auto.tiers.high, tiers.high);

  // Cleared by null: as it ran before.
  await e.putConnect(req, "cl", { bind: { auto: null } });
  assert.equal(saved().bind.auto, undefined);
  assert.equal(saved().bind.model, "haiku");

  // Turned on by naming its decision model alone: every tier the run it had.
  await e.putConnect(req, "cl", { bind: { auto: { decisionModel: "jev-latest" } } });
  const was = { runtime: "claude", model: "haiku" };
  assert.deepEqual(saved().bind, { ...was, auto: { decisionModel: "jev-latest", tiers: { low: was, medium: was, high: was } } });
});

test("a Comma connect's Workers take an automatic run of their own; another kind takes no workerBind", async () => {
  const rig = new Rig();
  const e = edits(rig, ["jev-latest"]);
  await e.putConnect(req, "cm", { kind: "comma", bind: { runtime: "claude", model: "opus" } });
  await e.putConnect(req, "cm", { workerBind: { auto: { decisionModel: "jev-latest", tiers } } });
  const saved = rig.raw.connects.find((c: any) => c.id === "cm");
  assert.equal(saved.bind.auto, undefined);
  assert.deepEqual(saved.workerBind, { runtime: "claude", model: "sonnet", auto: { decisionModel: "jev-latest", tiers } });
  assert.equal(hubConfig(rig.raw, rig.dir).connects.find((c) => c.id === "cm")!.workerBind!.auto!.tiers.high.model, "opus");
  await assert.rejects(() => e.putConnect(req, "cl", { workerBind: { auto: { decisionModel: "jev-latest", tiers } } }), (x: any) => x?.status === 400);
  // Workers with no run of their own turned on: every tier the Router's run.
  await e.putConnect(req, "cm", { workerBind: null });
  await e.putConnect(req, "cm", { workerBind: { auto: { decisionModel: "jev-latest" } } });
  const router = { runtime: "claude", model: "opus" };
  assert.deepEqual(rig.raw.connects.find((c: any) => c.id === "cm").workerBind, { ...router, auto: { decisionModel: "jev-latest", tiers: { low: router, medium: router, high: router } } });
});

test("config.json from before, or an automatic run not whole, reads as the connect's own run", () => {
  const raw = {
    profiles: [{ id: "cc", runtime: "claude", home: "homes/cc" }],
    connects: [
      { id: "a", bind: { runtime: "claude", model: "opus" } },
      { id: "b", bind: { runtime: "claude", model: "opus", auto: { decisionModel: "jev-latest", tiers: { low: { runtime: "claude" } } } } },
      { id: "c", bind: { runtime: "claude", model: "opus", auto: { tiers } } },
    ],
  };
  const cs = hubConfig(raw, "/nonexistent-tiers").connects;
  for (const c of cs) {
    assert.equal(c.bind.auto, undefined);
    assert.equal(c.bind.model, "opus");
  }
});

// ── a Comma connect's CMFT dispatches (comma/cmft.ts) ──

test("a CMFT session's tier is asked once of its first message, kept after, a Cue model winning and a changed run reapplied unasked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-cmft-tiers-"));
  const store = Store.open(join(dir, "stillfail.db"));
  let failing = false;
  const p = await provider((a) => (failing ? { status: 500, body: {} } : { status: 200, body: jevAnswer(String(a.body.state).includes("design") ? "high" : "low") }));
  let auto: any = {
    decisionModel: "jev-latest",
    tiers: {
      low: { runtime: "codex", model: "gpt-6.2-sol", profiles: ["prof-codex"] },
      medium: { runtime: "claude", model: "claude-sonnet-5-5", profiles: ["prof-claude"] },
      high: { runtime: "claude", model: "claude-opus-5-5", effort: "high", profiles: ["prof-claude"] },
    },
  };
  const fakeHub = {
    config: () => ({
      dataDir: dir,
      connects: [{ id: "comma-t", kind: "comma", enabled: true, bind: { ...auto.tiers.medium, auto } }],
      profiles: [
        { id: "prof-claude", enabled: true, runtimes: ["claude"], models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2"], named: [] },
        { id: "prof-codex", enabled: true, runtimes: ["codex"], models: ["gpt-6.2-sol"], named: [] },
      ],
    }),
    clock: liveClock,
    decisionTransport: () => p.jev(),
    workspaces: () => ["ws-1"],
    projectsOn: () => false,
    accounts: { pick: (fits: any[]) => fits[0]! },
    deliver: (thread: number, n: number) => store.db.prepare("UPDATE deliveries SET delivered_at = ?1 WHERE thread = ?2 AND n = ?3").run(store.now(), thread, n),
    notifySessionChanged: async () => {},
    unarchiveSession: () => {},
    live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
  } as any;
  const server = "https://salix-staging.comma.surf";
  const cmft = new CmftConnectRuntime({ hub: fakeHub, store, dataDir: dir, sendNotification: () => true, connectServerUrl: () => server });
  cmft.start();
  const run = (key: string) => {
    const s = store.getSession(key)!;
    return [s.runtime, s.model, s.effort];
  };
  try {
    const hard = cmftConnectSessionKey("comma-t", "t-hard");
    await cmft.dispatch("comma-t", server, "ws-1", { id: "m1", thread_key: "t-hard", text: "design the billing system" });
    assert.deepEqual(run(hard), ["claude", "claude-opus-5-5", "high"]);
    assert.equal(p.asked.length, 1);
    await cmft.dispatch("comma-t", server, "ws-1", { id: "m2", thread_key: "t-hard", text: "hi again" });
    assert.deepEqual(run(hard), ["claude", "claude-opus-5-5", "high"], "it goes on where it started");
    assert.equal(p.asked.length, 1, "asked once");

    const easy = cmftConnectSessionKey("comma-t", "t-easy");
    await cmft.dispatch("comma-t", server, "ws-1", { id: "m3", thread_key: "t-easy", text: "hi" });
    assert.deepEqual(run(easy), ["codex", "gpt-6.2-sol", null]);

    // A model Cue names wins, the decision not asked.
    const named = cmftConnectSessionKey("comma-t", "t-named");
    await cmft.dispatch("comma-t", server, "ws-1", { id: "m4", thread_key: "t-named", text: "design it", runtime: "claude", model: "claude-fable-5-2" });
    assert.deepEqual(run(named).slice(0, 2), ["claude", "claude-fable-5-2"]);
    assert.equal(p.asked.length, 2);

    // A decision that fails starts it on medium.
    failing = true;
    const failed = cmftConnectSessionKey("comma-t", "t-failed");
    await cmft.dispatch("comma-t", server, "ws-1", { id: "m5", thread_key: "t-failed", text: "design it" });
    assert.deepEqual(run(failed), ["claude", "claude-sonnet-5-5", null]);

    // The run of the tier a session took changed: it goes there on its next dispatch, nothing asked again.
    const asked = p.asked.length;
    auto = { ...auto, tiers: { ...auto.tiers, high: { runtime: "claude", model: "claude-fable-5-2", profiles: ["prof-claude"] } } };
    await cmft.dispatch("comma-t", server, "ws-1", { id: "m6", thread_key: "t-hard", text: "go on" });
    assert.deepEqual(run(hard).slice(0, 2), ["claude", "claude-fable-5-2"]);
    await cmft.dispatch("comma-t", server, "ws-1", { id: "m7", thread_key: "t-easy", text: "go on" });
    assert.deepEqual(run(easy), ["codex", "gpt-6.2-sol", null], "a low session stays low");
    assert.equal(p.asked.length, asked);
  } finally {
    await cmft.close();
    store.close();
    await p.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
