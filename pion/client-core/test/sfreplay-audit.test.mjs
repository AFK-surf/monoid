// Real `sfreplay` recording protocol & keyed-delta audit of `pion/client-core`.
// Scans every real recording in `pion/app/e2e/traces/*.trace` and `pion/app/e2e/tapes/*.trace`,
// drives the compiled native `pion/client-core/packages/core_gate sfreplay-rpc` over JSONL RPC, and checks that every
// message parses by `shared/topics.ts`, that each keyed diff rebuilds the next value through both appliers (the
// production `client/delta-apply.ts` and Pion's), that `digest.version` is `shared/digest.ts`'s, and validates
// `pion/client-core/scripts/coverage-ledger.mjs --json`.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { applyKeyed } from "../../../client/delta-apply.ts";
import { version } from "../../../shared/digest.ts";
import { PARAMS } from "../../../shared/ops.ts";
import { TOPICS } from "../../../shared/topics.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");

class GateClient {
  constructor(binPath) {
    this.proc = spawn(binPath, ["sfreplay-rpc"], { stdio: ["pipe", "pipe", "pipe"] });
    this.buf = "";
    this.queue = [];
    this.stderr = "";
    this.proc.stderr.on("data", (d) => {
      this.stderr += d.toString("utf8");
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        const waiter = this.queue.shift();
        if (waiter) {
          try {
            waiter.resolve(JSON.parse(line));
          } catch (e) {
            waiter.reject(new Error(`Bad JSON from core_gate: ${line}\n${e}`));
          }
        }
      }
    });
    this.proc.on("exit", (code) => {
      while (this.queue.length > 0) {
        this.queue.shift().reject(new Error(`core_gate exited with code ${code}: ${this.stderr}`));
      }
    });
  }

  callRaw(op, args) {
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    });
  }

  async call(op, args) {
    const resp = await this.callRaw(op, args);
    if ("err" in resp) throw new Error(`core_gate error on ${op}: ${resp.err}`);
    return resp.ok;
  }

  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

let rpc;
let builtBin = null;

const stats = {
  traceFiles: 0,
  tapeFiles: 0,
  clientMessagesChecked: 0,
  subscribesChecked: 0,
  callsChecked: 0,
  unsubscribesChecked: 0,
  cancelsChecked: 0,
  keyedInitialSnapshotsChecked: 0,
  keyedPairsChecked: 0,
  keyedPairsByTopic: {},
};

let corpus;

before(async () => {
  // (one build shared by what a run takes together, `PION_CORE_GATE_BIN`, else its own)
  if (process.env.PION_CORE_GATE_BIN) builtBin = process.env.PION_CORE_GATE_BIN;
  else {
    builtBin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sfreplay-audit-")), "core_gate");
    execFileSync(pioncBin, ["build", "-o", builtBin, "pion/client-core/packages/core_gate"], {
      cwd: repoRoot,
      stdio: "pipe",
    });
  }
  assert.ok(fs.existsSync(builtBin), "core_gate binary not found after pionc build");
  rpc = new GateClient(builtBin);
  corpus = await loadRealSfreplayCorpus();
  stats.traceFiles = corpus.traceFiles.length;
  stats.tapeFiles = corpus.tapeFiles.length;
});

after(() => {
  if (rpc) rpc.close();
  if (builtBin && builtBin !== process.env.PION_CORE_GATE_BIN) fs.rmSync(path.dirname(builtBin), { recursive: true, force: true });
  console.log("sfreplay audit summary (0 diffs):", stats);
});

/// The keyed spec of a topic by its name, as Pion's `collections.specOf` says it (null: none), asked once a name.
const specs = new Map();
async function specOf(topic) {
  if (!specs.has(topic)) specs.set(topic, await rpc.call("collections.specOf", { topic }));
  return specs.get(topic);
}

/**
 * Load all real `ClientMessage` records and consecutive keyed-topic snapshots from
 * `pion/app/e2e/traces/*.trace` and `pion/app/e2e/tapes/*.trace`.
 */
async function loadRealSfreplayCorpus() {
  const tracesDir = path.join(repoRoot, "pion/app/e2e/traces");
  const tapesDir = path.join(repoRoot, "pion/app/e2e/tapes");

  const traceFiles = fs.readdirSync(tracesDir).filter((f) => f.endsWith(".trace")).sort();
  const tapeFiles = fs.readdirSync(tapesDir).filter((f) => f.endsWith(".trace")).sort();

  const clientMessages = []; // { source, raw }
  const keyedInitials = []; // { source, topic, value }
  const keyedPairs = []; // { source, topic, prev, next }

  // 1. JSONL full core traces (`out` and `in` frames)
  for (const file of traceFiles) {
    const source = `traces/${file}`;
    const lines = fs.readFileSync(path.join(tracesDir, file), "utf8").split("\n");
    const subTopics = new Map(); // id -> topicName
    const lastVal = new Map(); // id -> snapshot value

    for (const line of lines) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line);
      if (obj.out && typeof obj.out === "object") {
        clientMessages.push({ source, raw: obj.out });
        const parsed = await rpc.call("protocol.parseClientMessage", { raw: obj.out });
        if (!("invalid" in parsed)) {
          if (parsed.kind === "subscribe") {
            subTopics.set(parsed.id, parsed.subscribe.topic);
          } else if (parsed.kind === "unsubscribe") {
            subTopics.delete(parsed.id);
            lastVal.delete(parsed.id);
          }
        }
      }
      if (obj.in && typeof obj.in === "object") {
        const msg = obj.in;
        const topic = subTopics.get(msg.id);
        if (!topic || !(await specOf(topic))) continue;

        if ("value" in msg) {
          if (lastVal.has(msg.id)) {
            keyedPairs.push({ source, topic, prev: lastVal.get(msg.id), next: msg.value });
          } else {
            keyedInitials.push({ source, topic, value: msg.value });
          }
          lastVal.set(msg.id, msg.value);
        } else if ("delta" in msg && lastVal.has(msg.id)) {
          const prev = lastVal.get(msg.id);
          const next = applyKeyed(structuredClone(prev), msg.delta);
          keyedPairs.push({ source, topic, prev, next });
          lastVal.set(msg.id, next);
        }
      }
    }
  }

  // 2. JSON motion tapes (`topics` initial values + `events` set/call updates)
  for (const file of tapeFiles) {
    const source = `tapes/${file}`;
    const tape = JSON.parse(fs.readFileSync(path.join(tapesDir, file), "utf8"));
    let synthId = 1;
    const topicLastVal = new Map(); // topicKey -> value

    for (const entry of tape.topics || []) {
      if (!entry?.topic) continue;
      const rawSub = { id: synthId++, subscribe: entry.topic, keyed: true };
      clientMessages.push({ source, raw: rawSub });
      const parsedTopic = await rpc.call("protocol.parseTopic", { raw: entry.topic });
      if (parsedTopic && (await specOf(parsedTopic.topic)) && "value" in entry) {
        const tk = await rpc.call("protocol.topicKey", { raw: entry.topic });
        keyedInitials.push({ source, topic: parsedTopic.topic, value: entry.value });
        topicLastVal.set(tk, entry.value);
      }
    }

    for (const ev of tape.events || []) {
      if (ev?.set && typeof ev.set === "object") {
        const rawSub = { id: synthId++, subscribe: ev.set, keyed: true };
        clientMessages.push({ source, raw: rawSub });
        const parsedTopic = await rpc.call("protocol.parseTopic", { raw: ev.set });
        if (parsedTopic && (await specOf(parsedTopic.topic)) && "value" in ev) {
          const tk = await rpc.call("protocol.topicKey", { raw: ev.set });
          if (topicLastVal.has(tk)) {
            keyedPairs.push({ source, topic: parsedTopic.topic, prev: topicLastVal.get(tk), next: ev.value });
          } else {
            keyedInitials.push({ source, topic: parsedTopic.topic, value: ev.value });
          }
          topicLastVal.set(tk, ev.value);
        }
      }
      if (typeof ev?.call === "string") {
        const rawCall = { id: synthId++, call: ev.call, params: ev.params ?? null };
        clientMessages.push({ source, raw: rawCall });
      }
    }
  }

  return { traceFiles, tapeFiles, clientMessages, keyedInitials, keyedPairs };
}

/// What the recordings asked, by Pion's parse: messages per topic name and per call name (the ledger's counts).
const asked = { topics: new Map(), calls: new Map() };
const tally = (m, k) => m.set(k, (m.get(k) || 0) + 1);

/// The same object with its own keys in reverse order (a topic's key is one whatever order its params came in).
const reversed = (o) => Object.fromEntries(Object.entries(o).reverse());

test("1. Real sfreplay ClientMessages: every one parses in Pion core_gate by shared/topics.ts", async () => {
  assert.ok(corpus.traceFiles.length >= 80, `expected >= 80 e2e traces, got ${corpus.traceFiles.length}`);
  assert.ok(corpus.clientMessages.length > 3000, `expected > 3000 ClientMessages, got ${corpus.clientMessages.length}`);

  for (const { source, raw } of corpus.clientMessages) {
    const where = `${source}: ${JSON.stringify(raw)}`;
    const piMsg = await rpc.call("protocol.parseClientMessage", { raw });
    assert.ok(!("invalid" in piMsg), `parseClientMessage refused a recorded message in ${where}: ${piMsg.invalid}`);
    assert.equal(piMsg.id, raw.id, `parseClientMessage id in ${where}`);
    stats.clientMessagesChecked++;

    if (piMsg.kind === "subscribe") {
      stats.subscribesChecked++;
      const topic = piMsg.subscribe;
      assert.ok(Object.hasOwn(TOPICS, topic.topic), `subscribed topic not in shared/topics.ts TOPICS in ${where}`);
      assert.equal(topic.topic, raw.subscribe.topic, `subscribed topic renamed in ${where}`);
      for (const k of Object.keys(topic)) {
        assert.ok(k === "topic" || Object.hasOwn(TOPICS[topic.topic], k), `param ${k} not declared for ${topic.topic} in ${where}`);
      }
      for (const [k, [, how]] of Object.entries(TOPICS[topic.topic])) {
        if (how === "req" || how === "def" || how === "opt") assert.ok(Object.hasOwn(topic, k), `param ${k} (${how}) left out in ${where}`);
      }
      assert.equal(raw.keyed === true ? true : undefined, piMsg.keyed, `keyed in ${where}`);
      tally(asked.topics, topic.topic);

      const piTopic = await rpc.call("protocol.parseTopic", { raw: raw.subscribe });
      assert.deepEqual(piTopic, topic, `parseTopic is not what parseClientMessage subscribed in ${where}`);
      assert.deepEqual(await rpc.call("protocol.parseTopic", { raw: piTopic }), piTopic, `parseTopic not stable in ${where}`);

      const piKey = await rpc.call("protocol.topicKey", { raw: raw.subscribe });
      assert.equal(typeof piKey, "string", `topicKey in ${where}`);
      assert.deepEqual(JSON.parse(piKey), piTopic, `topicKey is not the topic in ${where}`);
      assert.equal(await rpc.call("protocol.topicKey", { raw: reversed(piTopic) }), piKey, `topicKey follows param order in ${where}`);

      const piStation = await rpc.call("protocol.topicStation", { raw: raw.subscribe });
      assert.ok(piStation === null || piStation === piTopic.station, `topicStation is not the topic's station in ${where}`);
      if (piStation !== null) assert.equal(typeof piStation, "string", `topicStation in ${where}`);
      const piIsView = await rpc.call("protocol.isView", { raw: raw.subscribe });
      assert.equal(typeof piIsView, "boolean", `isView in ${where}`);
      assert.ok(!(piIsView && piStation !== null), `a view is no station topic in ${where}`);
    } else if (piMsg.kind === "call") {
      stats.callsChecked++;
      assert.equal(piMsg.call, raw.call, `call renamed in ${where}`);
      assert.deepEqual(piMsg.params, raw.params === undefined ? null : raw.params, `call params in ${where}`);
      tally(asked.calls, piMsg.call);
    } else if (piMsg.kind === "unsubscribe") {
      stats.unsubscribesChecked++;
      assert.equal(piMsg.unsubscribe, raw.unsubscribe, `unsubscribe in ${where}`);
    } else if (piMsg.kind === "cancel") {
      stats.cancelsChecked++;
      assert.equal(piMsg.cancel, raw.cancel, `cancel in ${where}`);
    } else assert.fail(`unknown message kind ${piMsg.kind} in ${where}`);
  }
  assert.equal(
    stats.subscribesChecked + stats.callsChecked + stats.unsubscribesChecked + stats.cancelsChecked,
    corpus.clientMessages.length,
  );
});

test("2. Real sfreplay consecutive keyed snapshots: Pion diffKeyed rebuilt by client/delta-apply.ts and Pion applyKeyed, digest.version as shared/digest.ts", async () => {
  assert.ok(corpus.keyedPairs.length > 500, `expected > 500 real keyed snapshot pairs, got ${corpus.keyedPairs.length}`);

  // Every keyed topic seen in sfreplay has a spec of the topics' table
  const seenKeyedTopics = new Set([
    ...corpus.keyedInitials.map((x) => x.topic),
    ...corpus.keyedPairs.map((x) => x.topic),
  ]);
  for (const topic of seenKeyedTopics) {
    assert.ok(Object.hasOwn(TOPICS, topic), `keyed topic ${topic} not in shared/topics.ts`);
    const piSpec = await specOf(topic);
    assert.ok(piSpec && typeof piSpec === "object", `specOf ${topic}`);
  }

  // Verify digest.version on initial keyed snapshots: Pion's is shared/digest.ts's, and the same each time
  for (const { source, topic, value } of corpus.keyedInitials) {
    const piVer = await rpc.call("digest.version", { value });
    assert.equal(piVer, version(value), `initial digest.version mismatch on ${source} topic=${topic}`);
    assert.equal(await rpc.call("digest.version", { value: structuredClone(value) }), piVer, `digest.version not deterministic on ${source} topic=${topic}`);
    stats.keyedInitialSnapshotsChecked++;
  }

  // Verify diffKeyed + both appliers + digest.version on every consecutive snapshot pair
  for (const { source, topic, prev, next } of corpus.keyedPairs) {
    const piOps = await rpc.call("collections.diffKeyed", { old: prev, next, topic });
    assert.ok(Array.isArray(piOps), `diffKeyed on ${source} topic=${topic}`);

    const before = JSON.stringify(prev);
    const tsApplied = applyKeyed(structuredClone(prev), piOps);
    assert.deepEqual(tsApplied, next, `client/delta-apply.ts applyKeyed did not rebuild next on ${source} topic=${topic}`);
    const piApplied = await rpc.call("collections.applyKeyed", { value: prev, ops: piOps });
    assert.deepEqual(piApplied, next, `Pion applyKeyed did not rebuild next on ${source} topic=${topic}`);
    assert.equal(JSON.stringify(prev), before, `prev changed on ${source} topic=${topic}`);

    const piVer = await rpc.call("digest.version", { value: next });
    assert.equal(piVer, version(next), `digest.version mismatch on ${source} topic=${topic}`);
    assert.equal(await rpc.call("digest.version", { value: piApplied }), piVer, `digest.version of the rebuilt value on ${source} topic=${topic}`);
    if (piOps.length > 0) {
      assert.ok(piVer.length > 0, `empty digest.version on ${source} topic=${topic}`);
      assert.notEqual(await rpc.call("digest.version", { value: prev }), piVer, `a changed value kept its version on ${source} topic=${topic}`);
    } else {
      assert.equal(await rpc.call("digest.version", { value: prev }), piVer, `no diff, yet versions differ on ${source} topic=${topic}`);
    }

    stats.keyedPairsChecked++;
    stats.keyedPairsByTopic[topic] = (stats.keyedPairsByTopic[topic] || 0) + 1;
  }
});

test("3. coverage-ledger.mjs --json produces complete real denominator statistics", () => {
  const ledgerScript = path.join(repoRoot, "pion/client-core/scripts/coverage-ledger.mjs");
  const rawJson = execFileSync(process.execPath, [ledgerScript, "--json"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const ledger = JSON.parse(rawJson);

  // Exact structural & denominator assertions
  assert.equal(ledger.topicsTotal, Object.keys(TOPICS).length);
  assert.equal(ledger.topicsReal + ledger.topicsStaticStub + ledger.topicsMissing, ledger.topicsTotal);
  assert.ok(ledger.topicsReal > 0, "topicsReal should be > 0");
  // (`core_runtime` answers no protocol topic with a static placeholder any more: `releases` is the core's own count)
  assert.equal(ledger.topicsStaticStub, 0, "topicsStaticStub should be 0 (no core_runtime static shims left)");
  assert.deepEqual(ledger.topicsShadowedByRuntimeStub, [], "no protocol topic shadowed by a runtime stub");
  assert.ok(ledger.topicsMissing > 0, "topicsMissing should be > 0");
  assert.ok(Array.isArray(ledger.topicsShadowedByRuntimeStub), "topicsShadowedByRuntimeStub must be an array");
  for (const t of ledger.topics) {
    if (t.shadowedByRuntimeIntercept) {
      assert.equal(t.status, "static-stub", `runtime-shadowed topic ${t.name} must not be classified as real`);
    }
  }
  for (const o of ledger.ops) {
    if (o.shadowedByRuntimeIntercept) {
      assert.equal(o.status, "stub", `runtime-shadowed op ${o.name} must not be classified as real`);
    }
  }
  assert.ok(Array.isArray(ledger.callsShadowedByRuntimeStub), "callsShadowedByRuntimeStub must be an array");
  assert.ok(Array.isArray(ledger.extraPionCallsNotInOpsOrReplays), "extraPionCallsNotInOpsOrReplays must be an array");

  assert.equal(ledger.opsTotal, Object.keys(PARAMS).length);
  assert.equal(ledger.opsReal + ledger.opsStub + ledger.opsMissing, ledger.opsTotal);
  assert.equal(ledger.opsMissing, 0, "every operation is answered");

  assert.equal(ledger.replaysTotal, corpus.traceFiles.length + corpus.tapeFiles.length);
  assert.ok(ledger.replaysTotal >= 80, `replaysTotal should be >= 80, got ${ledger.replaysTotal}`);
  assert.equal(ledger.replayClientMessagesChecked, corpus.clientMessages.length);
  // the ledger's own reading of the recordings asks what Pion's parse of them does, message for message
  const byName = (rows) => Object.fromEntries(rows.map((r) => [r.name, r.messageCount]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const sorted = (m) => Object.fromEntries([...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.deepEqual(byName(ledger.replayTopics), sorted(asked.topics), "the ledger's topics are Pion's parse of the recordings");
  assert.deepEqual(byName(ledger.replayCalls), sorted(asked.calls), "the ledger's calls are Pion's parse of the recordings");
  // (every topic a recording asks is answered now: none missing, as every one the native app asks)
  assert.ok(Array.isArray(ledger.missingTopicsTop30));
  assert.deepEqual(ledger.missingTopicsTop30.map((t) => t.name), [], "no topic a recording asks is missing");
  assert.equal(ledger.nativeTopicsMissing, 0, "every topic the native app asks is answered");
  assert.ok(Array.isArray(ledger.missingCallsTop30));
  // The sole exemption is a source internal to the TypeScript core.
  for (const t of ledger.topics) {
    if (t.status !== "missing") assert.equal(t.exempt, null, `${t.name} answered: exempt from nothing`);
    else {
      assert.equal(t.exempt, "core_ts_internal_source", t.name);
      assert.equal(t.replayCount, 0, `${t.name} is asked by a recording`);
      assert.ok(!ledger.uiSubscribedTopics.includes(t.name), t.name);
    }
  }
  for (const o of ledger.ops) assert.equal(o.exempt, null, o.name);
  // calls routed by a predicate (`name ==`, a `match` arm's alternatives, a prefix with its handler's actions) count
  const real = new Set(ledger.replayCalls.filter((c) => c.status === "real").map((c) => c.name));
  for (const c of ["paste.info", "ref.at", "ref.pasted", "reader.book", "chat.tabs.clear", "commands.find", "drive.check", "lock.pair", "lock.pairCode", "pick.save"]) {
    if (ledger.replayCalls.some((r) => r.name === c)) assert.ok(real.has(c), `${c} is answered here`);
  }
  // the app's own subscriptions were read: never a tree moved away read as an app that subscribes to nothing
  assert.ok(Array.isArray(ledger.uiSubscribedTopics) && ledger.uiSubscribedTopics.length > 50, `the app's subscriptions read: ${ledger.uiSubscribedTopics?.length}`);
  for (const t of ["chats", "chat", "stationMove", "chatPeek"]) assert.ok(ledger.uiSubscribedTopics.includes(t), `${t} is subscribed to by the app`);
  assert.equal(ledger.nativeTopicsTotal, ledger.topicsTotal - ledger.topicsCoreTsInternal);
  assert.equal(ledger.nativeOpsTotal, ledger.opsTotal);
  assert.equal(ledger.nativeOpsMissing, 0, "every native operation is answered");
  assert.ok(ledger.milestones?.targets?.p80 && ledger.milestones?.targets?.p95 && ledger.milestones?.targets?.p100);

  console.log(
    "Coverage Ledger Summary:",
    JSON.stringify(
      {
        topicsTotal: ledger.topicsTotal,
        topicsReal: ledger.topicsReal,
        topicsStaticStub: ledger.topicsStaticStub,
        topicsMissing: ledger.topicsMissing,
        opsTotal: ledger.opsTotal,
        opsReal: ledger.opsReal,
        opsStub: ledger.opsStub,
        opsMissing: ledger.opsMissing,
        replaysTotal: ledger.replaysTotal,
        replayTracesCount: ledger.replayTracesCount,
        replayTapesCount: ledger.replayTapesCount,
        replayFlowsCount: ledger.replayFlowsCount,
        replayClientMessagesChecked: ledger.replayClientMessagesChecked,
        replayTopicsUnique: ledger.replayTopicsUnique,
        replayTopicsReal: ledger.replayTopicsReal,
        replayTopicsStaticStub: ledger.replayTopicsStaticStub,
        replayTopicsMissing: ledger.replayTopicsMissing,
        replayCallsUnique: ledger.replayCallsUnique,
        replayCallsReal: ledger.replayCallsReal,
        replayCallsStub: ledger.replayCallsStub,
        replayCallsMissing: ledger.replayCallsMissing,
        milestones: {
          currentlyCoveredReplays: ledger.milestones.currentlyCoveredReplays,
          p80Items: ledger.milestones.targets.p80.itemsRequiredCount,
          p95Items: ledger.milestones.targets.p95.itemsRequiredCount,
          p100Items: ledger.milestones.targets.p100.itemsRequiredCount,
        },
      },
      null,
      2,
    ),
  );
});
