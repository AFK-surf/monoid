import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CmftConnectRuntime, cmftConnectSessionKey } from "../src/comma/cmft.ts";
import { liveClock } from "../src/ops/fibers.ts";
import { hubConfig } from "../src/sessions/config.ts";
import type { DecisionConfig } from "../src/sessions/decision.ts";
import { configure, newSession } from "../src/sessions/lifecycle.ts";
import { TIER_QUESTION } from "../src/sessions/model-tiers.ts";
import { Store } from "../src/store/store.ts";
import { Rig } from "./hub-fakes.ts";

test("lifecycle.configure: same-runtime model switch clears context and contextBefore and restarts process; explicit context applies; effort/profile/same-model preserves", async () => {
  const rig = new Rig({ link: true });
  try {
    rig.raw.profiles = [
      { id: "cx1", runtime: "codex", home: "homes/cx1", model: "gpt-6", models: ["gpt-6", "gpt-7", "gpt-8"] },
      { id: "cx2", runtime: "codex", home: "homes/cx2", model: "gpt-6", models: ["gpt-6", "gpt-7", "gpt-8"] },
    ];
    rig.config = hubConfig(rig.raw, rig.dir);
    const [key] = await newSession(rig.hub, { runtime: "codex", model: "gpt-6", context: 160_000, createdBy: "lin@example.com" });
    rig.store.setSessionContextBefore(key, 120_000);

    const changedCalls: Array<{ force: boolean; switching: boolean }> = [];
    const origChanged = rig.hub.changed.bind(rig.hub);
    rig.hub.changed = async (k: string, force?: boolean, switching?: boolean) => {
      if (k === key) changedCalls.push({ force: Boolean(force), switching: Boolean(switching) });
      return origChanged(k, force, switching);
    };

    // 1) Effort-only change preserves context & contextBefore.
    await configure(rig.hub, key, { effort: "high" });
    assert.equal(rig.store.getSession(key)!.context, 160_000);
    assert.equal(rig.store.getSession(key)!.contextBefore, 120_000);
    assert.equal(changedCalls.at(-1)!.force, false);

    // 2) Profile-only change (same runtime, same model) preserves context & contextBefore.
    await configure(rig.hub, key, { profile: "cx2" });
    assert.equal(rig.store.getSession(key)!.profile, "cx2");
    assert.equal(rig.store.getSession(key)!.context, 160_000);
    assert.equal(rig.store.getSession(key)!.contextBefore, 120_000);

    // 3) Same-model spelling preserves context & contextBefore.
    await configure(rig.hub, key, { model: "GPT-6" });
    assert.equal(rig.store.getSession(key)!.context, 160_000);
    assert.equal(rig.store.getSession(key)!.contextBefore, 120_000);

    // 4) Same-runtime model switch without context clears context & contextBefore and forces process restart.
    await configure(rig.hub, key, { model: "gpt-7" });
    assert.equal(rig.store.getSession(key)!.model, "gpt-7");
    assert.equal(rig.store.getSession(key)!.context, null);
    assert.equal(rig.store.getSession(key)!.contextBefore, null);
    assert.equal(changedCalls.at(-1)!.force, true, "clearing stale context must force process restart");

    // 5) Same-runtime model switch WITH explicit context sets the explicit context.
    await configure(rig.hub, key, { model: "gpt-8", context: 320_000 });
    assert.equal(rig.store.getSession(key)!.model, "gpt-8");
    assert.equal(rig.store.getSession(key)!.context, 320_000);
    assert.equal(rig.store.getSession(key)!.contextBefore, null);
  } finally {
    await rig.close();
  }
});

test("cmft dispatch: runtime or model switch clears context and contextBefore; effort-only and profile-only changes preserve them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-cmft-ctx-clear-"));
  const store = Store.open(join(dir, "stillfail.db"));
  let currentBind: Record<string, unknown> = { runtime: "agy", model: "gemini-4-hydrogen", effort: "high" };
  const fakeHub = {
    config: () => ({
      dataDir: dir,
      connects: [{ id: "comma-ctx", kind: "comma", enabled: true, bind: currentBind }],
      profiles: [
        { id: "p-agy-1", enabled: true, runtimes: ["agy"], models: ["gemini-4-hydrogen", "gemini-4-neon"], named: [] },
        { id: "p-agy-2", enabled: true, runtimes: ["agy"], models: ["gemini-4-hydrogen", "gemini-4-neon"], named: [] },
        { id: "p-cc", enabled: true, runtimes: ["claude"], models: ["claude-opus-5-5"], named: [] },
      ],
    }),
    clock: liveClock,
    decisionTransport: () => null,
    workspaces: () => ["ws-1"],
    projectsOn: () => false,
    accounts: { pick: (fits: any[]) => fits[0]! },
    deliver: () => {},
    notifySessionChanged: async () => {},
    unarchiveSession: () => {},
    live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
  } as any;
  const server = "https://comma.example.com";
  const cmft = new CmftConnectRuntime({ hub: fakeHub, store, dataDir: dir, sendNotification: () => true, connectServerUrl: () => server });
  cmft.start();
  try {
    cmft.ensureTables();
    const key = cmftConnectSessionKey("comma-ctx", "cmft:router:ctx-1");
    store.db
      .prepare(
        "INSERT INTO sessions(key,connect,scope,title,runtime,profile,model,effort,context,context_before,workspace,token,created_at,last_active_at,ws) VALUES(?1,'channel','all','Router','agy','p-agy-1','gemini-4-hydrogen','low',160000,120000,'/w','tok',1,1,'ws-1')",
      )
      .run(key);
    store.db
      .prepare(
        "INSERT INTO cloud_channel_sessions(chat_key,thread_key,outbound_mode,context_rev,system_instructions,session_mcp_json,meta_json,transport,connect_id,updated_at) VALUES(?1,'cmft:router:ctx-1','mcp_only',1,'','{}','{}','connect','comma-ctx',1)",
      )
      .run(key);

    // 1) Effort-only convergence keeps context & contextBefore.
    await cmft.dispatch("comma-ctx", server, "ws-1", { id: "m1", thread_key: "cmft:router:ctx-1", text: "hi", metadata: { role: "router" } });
    assert.equal(store.getSession(key)!.effort, "high");
    assert.equal(store.getSession(key)!.context, 160_000);
    assert.equal(store.getSession(key)!.contextBefore, 120_000);

    // 2) Profile-only convergence (same runtime, same model) keeps context & contextBefore.
    currentBind = { runtime: "agy", model: "gemini-4-hydrogen", effort: "high", profiles: ["p-agy-2"] };
    await cmft.dispatch("comma-ctx", server, "ws-1", { id: "m2", thread_key: "cmft:router:ctx-1", text: "hi 2", metadata: { role: "router" } });
    assert.equal(store.getSession(key)!.profile, "p-agy-2");
    assert.equal(store.getSession(key)!.context, 160_000);
    assert.equal(store.getSession(key)!.contextBefore, 120_000);

    // 3) Same-runtime, same-profile model switch clears context & contextBefore.
    currentBind = { runtime: "agy", model: "gemini-4-neon", effort: "high", profiles: ["p-agy-2"] };
    await cmft.dispatch("comma-ctx", server, "ws-1", { id: "m3", thread_key: "cmft:router:ctx-1", text: "hi 3", metadata: { role: "router" } });
    assert.equal(store.getSession(key)!.model, "gemini-4-neon");
    assert.equal(store.getSession(key)!.context, null);
    assert.equal(store.getSession(key)!.contextBefore, null);

    // 4) Same-runtime model + profile switch (setSessionRuntime branch) clears context & contextBefore.
    store.setSessionContext(key, 180_000);
    store.setSessionContextBefore(key, 140_000);
    currentBind = { runtime: "agy", model: "gemini-4-hydrogen", effort: "medium", profiles: ["p-agy-1"] };
    await cmft.dispatch("comma-ctx", server, "ws-1", { id: "m4", thread_key: "cmft:router:ctx-1", text: "hi 4", metadata: { role: "router" } });
    assert.equal(store.getSession(key)!.profile, "p-agy-1");
    assert.equal(store.getSession(key)!.model, "gemini-4-hydrogen");
    assert.equal(store.getSession(key)!.context, null);
    assert.equal(store.getSession(key)!.contextBefore, null);

    // 5) Runtime switch clears context & contextBefore.
    store.setSessionContext(key, 180_000);
    store.setSessionContextBefore(key, 140_000);
    currentBind = { runtime: "claude", model: "claude-opus-5-5" };
    await cmft.dispatch("comma-ctx", server, "ws-1", { id: "m5", thread_key: "cmft:router:ctx-1", text: "hi 5", metadata: { role: "router" } });
    assert.equal(store.getSession(key)!.runtime, "claude");
    assert.equal(store.getSession(key)!.model, "claude-opus-5-5");
    assert.equal(store.getSession(key)!.context, null);
    assert.equal(store.getSession(key)!.contextBefore, null);
  } finally {
    await cmft.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cmft auto-tier: switching model or runtime clears context and contextBefore; unchanged model/runtime preserves them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-cmft-tier-ctx-"));
  const store = Store.open(join(dir, "stillfail.db"));
  let nextTier: "low" | "medium" | "high" = "low";
  let onDecision: (() => void) | null = null;
  const server = createServer(async (req: IncomingMessage, res) => {
    for await (const _ of req) { /* drain */ }
    onDecision?.();
    const tier = nextTier;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        answers: {
          [TIER_QUESTION]: {
            type: "choice",
            probabilities: {
              low: tier === "low" ? 0.9 : 0.05,
              medium: tier === "medium" ? 0.9 : 0.05,
              high: tier === "high" ? 0.9 : 0.05,
            },
          },
        },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const decisionCfg: DecisionConfig = {
    provider: "jev",
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/systemone`,
    model: "jev-latest",
    apiKey: "",
    sessionHeader: false,
    threshold: 0.85,
  };
  let lowTier: Record<string, unknown> = { runtime: "agy", model: "gemini-4-neon", effort: "high" };
  const fakeHub = {
    config: () => ({
      dataDir: dir,
      connects: [
        {
          id: "comma-auto",
          kind: "comma",
          enabled: true,
          bind: {
            runtime: "agy",
            model: "gemini-4-hydrogen",
            effort: "low",
            auto: {
              decisionModel: "jev-latest",
              tiers: {
                low: lowTier,
                medium: { runtime: "agy", model: "gemini-4-hydrogen", effort: "low" },
                high: { runtime: "claude", model: "claude-opus-5-5" },
              },
            },
          },
        },
      ],
      profiles: [
        { id: "p-agy", enabled: true, runtimes: ["agy"], models: ["gemini-4-hydrogen", "gemini-4-neon"], named: [] },
        { id: "p-cc", enabled: true, runtimes: ["claude"], models: ["claude-opus-5-5"], named: [] },
      ],
    }),
    clock: liveClock,
    decisionTransport: () => decisionCfg,
    workspaces: () => ["ws-1"],
    projectsOn: () => false,
    accounts: { pick: (fits: any[]) => fits[0]! },
    deliver: () => {},
    notifySessionChanged: async () => {},
    unarchiveSession: () => {},
    live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
  } as any;
  const cmftUrl = "https://comma.example.com";
  const cmft = new CmftConnectRuntime({ hub: fakeHub, store, dataDir: dir, sendNotification: () => true, connectServerUrl: () => cmftUrl });
  cmft.start();
  try {
    cmft.ensureTables();

    // 1) Auto-tier switches model on same runtime -> clears context & contextBefore.
    const kModel = cmftConnectSessionKey("comma-auto", "cmft:worker:tier-model");
    nextTier = "low";
    lowTier = { runtime: "agy", model: "gemini-4-neon", effort: "high" };
    onDecision = () => {
      store.setSessionContext(kModel, 160_000);
      store.setSessionContextBefore(kModel, 120_000);
    };
    await cmft.dispatch("comma-auto", cmftUrl, "ws-1", { id: "t1", thread_key: "cmft:worker:tier-model", text: "switch model" });
    await cmft.tiersSettled();
    assert.equal(store.getSession(kModel)!.model, "gemini-4-neon");
    assert.equal(store.getSession(kModel)!.context, null);
    assert.equal(store.getSession(kModel)!.contextBefore, null);

    // 2) Auto-tier switches runtime -> clears context & contextBefore.
    const kRt = cmftConnectSessionKey("comma-auto", "cmft:worker:tier-rt");
    nextTier = "high";
    onDecision = () => {
      store.setSessionContext(kRt, 160_000);
      store.setSessionContextBefore(kRt, 120_000);
    };
    await cmft.dispatch("comma-auto", cmftUrl, "ws-1", { id: "t2", thread_key: "cmft:worker:tier-rt", text: "switch runtime" });
    await cmft.tiersSettled();
    assert.equal(store.getSession(kRt)!.runtime, "claude");
    assert.equal(store.getSession(kRt)!.model, "claude-opus-5-5");
    assert.equal(store.getSession(kRt)!.context, null);
    assert.equal(store.getSession(kRt)!.contextBefore, null);

    // 3) Auto-tier keeps same runtime & same model (only effort changes) -> preserves context & contextBefore.
    const kSame = cmftConnectSessionKey("comma-auto", "cmft:worker:tier-same");
    nextTier = "low";
    lowTier = { runtime: "agy", model: "gemini-4-hydrogen", effort: "high" };
    onDecision = () => {
      store.setSessionContext(kSame, 160_000);
      store.setSessionContextBefore(kSame, 120_000);
    };
    await cmft.dispatch("comma-auto", cmftUrl, "ws-1", { id: "t3", thread_key: "cmft:worker:tier-same", text: "effort only" });
    await cmft.tiersSettled();
    assert.equal(store.getSession(kSame)!.runtime, "agy");
    assert.equal(store.getSession(kSame)!.model, "gemini-4-hydrogen");
    assert.equal(store.getSession(kSame)!.effort, "high");
    assert.equal(store.getSession(kSame)!.context, 160_000);
    assert.equal(store.getSession(kSame)!.contextBefore, 120_000);
  } finally {
    await cmft.close();
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
