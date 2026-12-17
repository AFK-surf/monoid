// Targeted tests for CMFT Router no-auto convergence and auto-tier monotonic model fallback (Node parity with Pion).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CmftConnectRuntime, cmftConnectSessionKey } from "../src/comma/cmft.ts";
import { liveClock } from "../src/ops/fibers.ts";
import type { DecisionConfig } from "../src/sessions/decision.ts";
import { TIER_QUESTION } from "../src/sessions/model-tiers.ts";
import { Store } from "../src/store/store.ts";

async function jevServer(tierFor: (state: string) => "low" | "medium" | "high") {
  const asked: string[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    const state = String(body.state ?? "");
    asked.push(state);
    const tier = tierFor(state);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        answers: {
          [TIER_QUESTION]: {
            type: "choice",
            probabilities: {
              high: tier === "high" ? 0.9 : 0.05,
              low: tier === "low" ? 0.9 : 0.05,
              medium: tier === "medium" ? 0.9 : 0.05,
            },
          },
        },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    asked,
    config: (): DecisionConfig => ({
      provider: "jev",
      endpoint: `${base}/systemone`,
      model: "jev-latest",
      apiKey: "",
      sessionHeader: false,
      threshold: 0.85,
    }),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

test("persistent CMFT Router ignores bind.auto and self-heals legacy _auto_tier + auto sig back to explicit bind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-cmft-router-noauto-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const jev = await jevServer(() => "low");
  const auto = {
    decisionModel: "jev-latest",
    tiers: {
      low: { runtime: "agy", model: "gemini-3.8-flash" },
      medium: { runtime: "agy", model: "gemini-4-hydrogen" },
      high: { runtime: "claude", model: "claude-opus-5-5" },
    },
  };
  const fakeHub = {
    config: () => ({
      dataDir: dir,
      connects: [{ id: "comma-2", kind: "comma", enabled: true, bind: { runtime: "agy", model: "gemini-4-hydrogen", auto } }],
      profiles: [
        { id: "p-agy", enabled: true, runtimes: ["agy"], models: ["gemini-4-hydrogen", "gemini-4-neon"], named: [] },
        { id: "p-cc", enabled: true, runtimes: ["claude"], models: ["claude-opus-5-5"], named: [] },
      ],
    }),
    clock: liveClock,
    decisionTransport: () => jev.config(),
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
  try {
    cmft.ensureTables();
    // Seed a legacy Router session stuck with model=null, stale _auto_tier="low", and ["auto",...] sig.
    const routerKey = cmftConnectSessionKey("comma-2", "cmft:router:proj-1");
    store.db
      .prepare(
        "INSERT INTO sessions(key,connect,scope,title,runtime,profile,model,workspace,token,created_at,last_active_at,ws) VALUES(?1,'channel','all','Router','agy','p-agy',NULL,'/w','tok',1,1,'ws-1')",
      )
      .run(routerKey);
    store.db
      .prepare(
        "INSERT INTO cloud_channel_sessions(chat_key,thread_key,outbound_mode,context_rev,system_instructions,session_mcp_json,meta_json,transport,connect_id,updated_at) VALUES(?1,'cmft:router:proj-1','mcp_only',1,'','{}',?2,'connect','comma-2',1)",
      )
      .run(routerKey, JSON.stringify({ _auto_tier: "low", _applied_target_sig: JSON.stringify(["auto", "legacy"]) }));

    await cmft.dispatch("comma-2", server, "ws-1", {
      id: "r1",
      thread_key: "cmft:router:proj-1",
      text: "route this",
      metadata: { role: "router" },
    });
    await cmft.tiersSettled();

    const healed = store.getSession(routerKey)!;
    assert.equal(healed.runtime, "agy");
    assert.equal(healed.model, "gemini-4-hydrogen", "legacy router must self-heal from NULL to bind model");
    const meta = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(routerKey) as { meta_json: string }).meta_json,
    );
    assert.equal(meta._auto_tier, undefined, "stale _auto_tier must be cleared");
    assert.equal(meta._applied_target_sig, JSON.stringify(["agy", "gemini-4-hydrogen", "", []]));
    assert.equal(jev.asked.length, 0, "router must never invoke decision model");

    // Brand-new Router also skips bind.auto completely.
    const router2 = cmftConnectSessionKey("comma-2", "cmft:router:proj-2");
    await cmft.dispatch("comma-2", server, "ws-1", {
      id: "r2",
      thread_key: "cmft:router:proj-2",
      text: "hi",
      metadata: { role: "router" },
    });
    await cmft.tiersSettled();
    assert.equal(store.getSession(router2)!.model, "gemini-4-hydrogen");
    assert.equal(jev.asked.length, 0);
  } finally {
    await cmft.close();
    store.close();
    await jev.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("auto tier with unserved model falls back monotonically to medium/bind instead of model=NULL, and does not oscillate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-cmft-tier-fb-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const jev = await jevServer(() => "low");
  let reopens = 0;
  let tiers: any = {
    low: { runtime: "agy", model: "gemini-3.8-flash" }, // unserved!
    medium: { runtime: "agy", model: "gemini-4-hydrogen" }, // served
    high: { runtime: "agy", model: "gemini-4-neon" }, // served
  };
  const fakeHub = {
    config: () => ({
      dataDir: dir,
      connects: [
        {
          id: "comma-2",
          kind: "comma",
          enabled: true,
          bind: { runtime: "claude", model: "claude-sonnet-5-5" },
          workerBind: { runtime: tiers.medium.runtime, model: tiers.medium.model, auto: { decisionModel: "jev-latest", tiers } },
        },
      ],
      profiles: [
        { id: "p-agy", enabled: true, runtimes: ["agy"], models: ["gemini-4-hydrogen", "gemini-4-neon"], named: [] },
        { id: "p-cc", enabled: true, runtimes: ["claude"], models: ["claude-sonnet-5-5"], named: [] },
      ],
    }),
    clock: liveClock,
    decisionTransport: () => jev.config(),
    workspaces: () => ["ws-1"],
    projectsOn: () => false,
    accounts: { pick: (fits: any[]) => fits[0]! },
    deliver: () => {},
    notifySessionChanged: async () => {
      reopens++;
    },
    unarchiveSession: () => {},
    live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
  } as any;
  const server = "https://salix-staging.comma.surf";
  const cmft = new CmftConnectRuntime({ hub: fakeHub, store, dataDir: dir, sendNotification: () => true, connectServerUrl: () => server });
  cmft.start();
  try {
    // 1. Unserved low falls back to served medium (never NULL), and keeps _auto_tier="low" + auto_fb(medium) sig for recovery.
    const w1 = cmftConnectSessionKey("comma-2", "cmft:worker:w1");
    await cmft.dispatch("comma-2", server, "ws-1", { id: "w1-1", thread_key: "cmft:worker:w1", text: "hi" });
    await cmft.tiersSettled();
    assert.equal(jev.asked.length, 1);
    assert.equal(store.getSession(w1)!.runtime, "agy");
    assert.equal(store.getSession(w1)!.model, "gemini-4-hydrogen", "must not invert to NULL");
    const meta1 = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(w1) as { meta_json: string }).meta_json,
    );
    assert.equal(meta1._auto_tier, "low", "preserves requested _auto_tier=low for future recovery");
    assert.ok(String(meta1._applied_target_sig).startsWith('["auto_fb",'), "records auto_fb sig for fallback");

    // 2. When medium is ALSO unserved, falls back to served connect.bind (claude-sonnet-5-5), never NULL,
    // and subsequent dispatches do not oscillate/reopen.
    tiers = {
      low: { runtime: "agy", model: "gemini-3.8-flash" },
      medium: { runtime: "agy", model: "gemini-3.9-missing" },
      high: { runtime: "agy", model: "gemini-4-neon" },
    };
    const w2 = cmftConnectSessionKey("comma-2", "cmft:worker:w2");
    await cmft.dispatch("comma-2", server, "ws-1", { id: "w2-1", thread_key: "cmft:worker:w2", text: "hi" });
    await cmft.tiersSettled();
    assert.equal(store.getSession(w2)!.runtime, "claude");
    assert.equal(store.getSession(w2)!.model, "claude-sonnet-5-5", "falls back to served bind");
    const meta2 = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(w2) as { meta_json: string }).meta_json,
    );
    assert.ok(String(meta2._applied_target_sig).startsWith('["auto_fb",'), "fallback state recorded as auto_fb sig");

    const beforeReopens = reopens;
    await cmft.dispatch("comma-2", server, "ws-1", { id: "w2-2", thread_key: "cmft:worker:w2", text: "follow up" });
    assert.equal(reopens, beforeReopens, "must not reopen/oscillate on subsequent dispatch");
    assert.equal(store.getSession(w2)!.runtime, "claude");
    assert.equal(store.getSession(w2)!.model, "claude-sonnet-5-5");
  } finally {
    await cmft.close();
    store.close();
    await jev.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pinned profile unserved model triggers fallback and existing Worker with unchanged sig converges without oscillation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-cmft-pinned-fb-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const jev = await jevServer(() => "low");
  let reopens = 0;
  // p-restricted only serves gemini-4-hydrogen; p-other serves gemini-3.8-flash, but tiers are pinned to p-restricted.
  const tiers = {
    low: { runtime: "agy", model: "gemini-3.8-flash", profiles: ["p-restricted"] },
    medium: { runtime: "agy", model: "gemini-4-hydrogen", profiles: ["p-restricted"] },
    high: { runtime: "agy", model: "gemini-4-hydrogen", profiles: ["p-restricted"] },
  };
  let restrictedModels = ["gemini-4-hydrogen"];
  const fakeHub = {
    config: () => ({
      dataDir: dir,
      connects: [
        {
          id: "comma-2",
          kind: "comma",
          enabled: true,
          bind: { runtime: "agy", model: "gemini-4-hydrogen", profiles: ["p-restricted"] },
          workerBind: { runtime: "agy", model: "gemini-4-hydrogen", profiles: ["p-restricted"], auto: { decisionModel: "jev-latest", tiers } },
        },
      ],
      profiles: [
        { id: "p-restricted", enabled: true, runtimes: ["agy"], models: restrictedModels, named: [] },
        { id: "p-other", enabled: true, runtimes: ["agy"], models: ["gemini-3.8-flash", "gemini-4-hydrogen"], named: [] },
      ],
    }),
    clock: liveClock,
    decisionTransport: () => jev.config(),
    workspaces: () => ["ws-1"],
    projectsOn: () => false,
    accounts: { pick: (fits: any[]) => fits[0]! },
    deliver: () => {},
    notifySessionChanged: async () => {
      reopens++;
    },
    unarchiveSession: () => {},
    live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
  } as any;
  const server = "https://salix-staging.comma.surf";
  const cmft = new CmftConnectRuntime({ hub: fakeHub, store, dataDir: dir, sendNotification: () => true, connectServerUrl: () => server });
  cmft.start();
  try {
    // 1. New Worker: low pinned to p-restricted does NOT serve gemini-3.8-flash (even though p-other does),
    // so it falls back to medium on p-restricted instead of picking p-other or NULL.
    const wNew = cmftConnectSessionKey("comma-2", "cmft:worker:pinned-new");
    await cmft.dispatch("comma-2", server, "ws-1", { id: "p-1", thread_key: "cmft:worker:pinned-new", text: "hi" });
    await cmft.tiersSettled();
    assert.equal(store.getSession(wNew)!.profile, "p-restricted");
    assert.equal(store.getSession(wNew)!.model, "gemini-4-hydrogen");

    // 2. Existing Worker with prev_sig === next_sig and stale model=NULL still converges to fallback model.
    const wStale = cmftConnectSessionKey("comma-2", "cmft:worker:pinned-stale");
    const sameSig = JSON.stringify([
      "auto",
      JSON.stringify(["agy", "gemini-3.8-flash", "", ["p-restricted"]]),
      JSON.stringify(["agy", "gemini-4-hydrogen", "", ["p-restricted"]]),
      JSON.stringify(["agy", "gemini-4-hydrogen", "", ["p-restricted"]]),
    ]);
    store.db
      .prepare(
        "INSERT INTO sessions(key,connect,scope,title,runtime,profile,model,profiles,workspace,token,created_at,last_active_at,ws) VALUES(?1,'channel','all','W','agy','p-restricted',NULL,'[\"p-restricted\"]','/w','tok',1,1,'ws-1')",
      )
      .run(wStale);
    store.db
      .prepare(
        "INSERT INTO cloud_channel_sessions(chat_key,thread_key,outbound_mode,context_rev,system_instructions,session_mcp_json,meta_json,transport,connect_id,updated_at) VALUES(?1,'cmft:worker:pinned-stale','mcp_only',1,'','{}',?2,'connect','comma-2',1)",
      )
      .run(wStale, JSON.stringify({ _auto_tier: "low", _applied_target_sig: sameSig }));

    await cmft.dispatch("comma-2", server, "ws-1", { id: "p-2", thread_key: "cmft:worker:pinned-stale", text: "still running" });
    assert.equal(store.getSession(wStale)!.model, "gemini-4-hydrogen", "must converge via auto_fb sig when model goes unserved");
    assert.equal(store.getSession(wStale)!.profile, "p-restricted");
    const expectedFbSig = JSON.stringify([
      "auto_fb",
      sameSig,
      JSON.stringify(["agy", "gemini-4-hydrogen", "", ["p-restricted"]]),
    ]);
    const meta = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(wStale) as { meta_json: string }).meta_json,
    );
    assert.equal(meta._applied_target_sig, expectedFbSig, "fallback state recorded as auto_fb sig");

    // 3. Manual model switch (or accounts.takeAcross) while stably in fallback state must NOT be overwritten.
    store.db.prepare("UPDATE sessions SET model = 'gemini-4-manual' WHERE key = ?1").run(wStale);
    const beforeReopens = reopens;
    await cmft.dispatch("comma-2", server, "ws-1", { id: "p-3", thread_key: "cmft:worker:pinned-stale", text: "keep manual" });
    assert.equal(reopens, beforeReopens, "no reopen when auto_fb sig unchanged");
    assert.equal(store.getSession(wStale)!.model, "gemini-4-manual", "manual model switch preserved in fallback state");

    // 4. Once p-restricted serves gemini-3.8-flash again, next_sig flips back to plain auto and self-heals.
    restrictedModels = ["gemini-3.8-flash", "gemini-4-hydrogen"];
    await cmft.dispatch("comma-2", server, "ws-1", { id: "p-4", thread_key: "cmft:worker:pinned-stale", text: "model back" });
    assert.equal(store.getSession(wStale)!.model, "gemini-3.8-flash", "self-healed back to requested low");
    const metaAfter = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(wStale) as { meta_json: string }).meta_json,
    );
    assert.equal(metaAfter._applied_target_sig, sameSig, "sig flipped back to plain auto");
  } finally {
    await cmft.close();
    store.close();
    await jev.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("first-turn auto-tier end-to-end: Path A (unserved low recovers when served) and Path B (unserved medium -> served low -> offline low)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-cmft-first-turn-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const jev = await jevServer(() => "low");
  let reopens = 0;
  let agyModels = ["gemini-4-hydrogen"];
  let mediumModel = "gemini-4-hydrogen";
  const fakeHub = {
    config: () => ({
      dataDir: dir,
      connects: [
        {
          id: "comma-2",
          kind: "comma",
          enabled: true,
          bind: { runtime: "claude", model: "claude-sonnet-5-5" },
          workerBind: {
            runtime: "agy",
            model: mediumModel,
            auto: {
              decisionModel: "jev-latest",
              tiers: {
                low: { runtime: "agy", model: "gemini-3.8-flash" },
                medium: { runtime: "agy", model: mediumModel },
                high: { runtime: "claude", model: "claude-sonnet-5-5" },
              },
            },
          },
        },
      ],
      profiles: [
        { id: "p-agy", enabled: true, runtimes: ["agy"], models: agyModels, named: [] },
        { id: "p-cc", enabled: true, runtimes: ["claude"], models: ["claude-sonnet-5-5"], named: [] },
      ],
    }),
    clock: liveClock,
    decisionTransport: () => jev.config(),
    workspaces: () => ["ws-1"],
    projectsOn: () => false,
    accounts: { pick: (fits: any[]) => fits[0]! },
    deliver: () => {},
    notifySessionChanged: async () => {
      reopens++;
    },
    unarchiveSession: () => {},
    live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
  } as any;
  const server = "https://salix-staging.comma.surf";
  const cmft = new CmftConnectRuntime({ hub: fakeHub, store, dataDir: dir, sendNotification: () => true, connectServerUrl: () => server });
  cmft.start();
  try {
    // Path A: brand-new Worker -> low unserved -> falls back to medium with _auto_tier="low" + auto_fb(medium) ->
    // low becomes served -> next dispatch auto-recovers to low.
    const keyA = cmftConnectSessionKey("comma-2", "cmft:worker:path-a");
    await cmft.dispatch("comma-2", server, "ws-1", { id: "a-1", thread_key: "cmft:worker:path-a", text: "hi" });
    await cmft.tiersSettled();
    assert.equal(store.getSession(keyA)!.model, "gemini-4-hydrogen");
    const metaA1 = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(keyA) as { meta_json: string }).meta_json,
    );
    assert.equal(metaA1._auto_tier, "low");
    assert.ok(String(metaA1._applied_target_sig).startsWith('["auto_fb",'));

    agyModels = ["gemini-3.8-flash", "gemini-4-hydrogen"];
    await cmft.dispatch("comma-2", server, "ws-1", { id: "a-2", thread_key: "cmft:worker:path-a", text: "low back" });
    assert.equal(store.getSession(keyA)!.model, "gemini-3.8-flash", "Path A must recover to low when served");
    const metaA2 = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(keyA) as { meta_json: string }).meta_json,
    );
    assert.ok(String(metaA2._applied_target_sig).startsWith('["auto",'));

    // Path B: brand-new Worker with unserved medium -> initial falls back to bind + auto_fb(bind) ->
    // async picks low (served) -> lands on low + rewrites sig to plain auto -> manual switch preserved ->
    // low goes offline -> converges back to bind.
    mediumModel = "gemini-4-missing";
    agyModels = ["gemini-3.8-flash"];
    const keyB = cmftConnectSessionKey("comma-2", "cmft:worker:path-b");
    await cmft.dispatch("comma-2", server, "ws-1", { id: "b-1", thread_key: "cmft:worker:path-b", text: "hi" });
    await cmft.tiersSettled();
    assert.equal(store.getSession(keyB)!.runtime, "agy");
    assert.equal(store.getSession(keyB)!.model, "gemini-3.8-flash");
    const metaB1 = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(keyB) as { meta_json: string }).meta_json,
    );
    assert.equal(metaB1._auto_tier, "low");
    assert.ok(String(metaB1._applied_target_sig).startsWith('["auto",'), "Path B must rewrite auto_fb(bind) to plain auto");

    store.db.prepare("UPDATE sessions SET model = 'gemini-4-manual' WHERE key = ?1").run(keyB);
    const reopensBefore = reopens;
    await cmft.dispatch("comma-2", server, "ws-1", { id: "b-2", thread_key: "cmft:worker:path-b", text: "keep manual" });
    assert.equal(reopens, reopensBefore);
    assert.equal(store.getSession(keyB)!.model, "gemini-4-manual", "Path B must preserve manual model change");

    agyModels = ["gemini-4-other"];
    await cmft.dispatch("comma-2", server, "ws-1", { id: "b-3", thread_key: "cmft:worker:path-b", text: "low offline" });
    assert.equal(store.getSession(keyB)!.runtime, "claude");
    assert.equal(store.getSession(keyB)!.model, "claude-sonnet-5-5", "Path B must converge to bind when low goes offline");
  } finally {
    await cmft.close();
    store.close();
    await jev.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("putOnTier clears effort and pinned profile on same-model low tier; bound pool isolated; bind fallback preserves Cue effort; runtime_default stabilizes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-cmft-effort-pool-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const jev = await jevServer(() => "low");
  let reopens = 0;
  let profiles: any[] = [
    { id: "p1", enabled: true, runtimes: ["claude"], models: ["claude-sonnet-5-5"], named: [] },
    { id: "p2", enabled: true, runtimes: ["claude"], models: ["claude-sonnet-5-5", "claude-opus-5-5"], named: [] },
  ];
  let connects: any[] = [
    {
      id: "comma-2",
      kind: "comma",
      enabled: true,
      bind: { runtime: "claude", model: "claude-sonnet-5-5" },
      workerBind: {
        runtime: "claude",
        model: "claude-sonnet-5-5",
        effort: "high",
        profiles: ["p1"],
        auto: {
          decisionModel: "jev-latest",
          tiers: {
            low: { runtime: "claude", model: "claude-sonnet-5-5" },
            medium: { runtime: "claude", model: "claude-sonnet-5-5", effort: "high", profiles: ["p1"] },
            high: { runtime: "claude", model: "claude-opus-5-5" },
          },
        },
      },
    },
  ];
  const fakeHub = {
    config: () => ({ dataDir: dir, connects, profiles }),
    clock: liveClock,
    decisionTransport: () => jev.config(),
    workspaces: () => ["ws-1"],
    projectsOn: () => false,
    accounts: { pick: (fits: any[]) => fits[0]!, modelEfforts: () => ["low", "medium", "high"] },
    deliver: () => {},
    notifySessionChanged: async () => {
      reopens++;
    },
    unarchiveSession: () => {},
    live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
  } as any;
  const server = "https://salix-staging.comma.surf";
  const cmft = new CmftConnectRuntime({ hub: fakeHub, store, dataDir: dir, sendNotification: () => true, connectServerUrl: () => server });
  cmft.start();
  try {
    // 1. Same-model medium (effort=high, pinned p1) -> low (empty effort, no profiles) clears effort, profile_pinned, profiles in SQLite.
    const key1 = cmftConnectSessionKey("comma-2", "cmft:worker:clear-effort");
    await cmft.dispatch("comma-2", server, "ws-1", { id: "ce-1", thread_key: "cmft:worker:clear-effort", text: "hi" });
    await cmft.tiersSettled();
    const raw1 = store.db
      .prepare("SELECT effort, profile_pinned, profiles FROM sessions WHERE key = ?1")
      .get(key1) as { effort: string | null; profile_pinned: number; profiles: string | null };
    assert.equal(raw1.effort, null, "low tier must clear medium effort");
    assert.equal(raw1.profile_pinned, 0, "low tier must clear profile_pinned");
    assert.equal(raw1.profiles, null, "low tier must clear bound profiles");

    // 2. Bound profile pool isolation: bound to p1 (no opus) must NOT escape to p2 (serves opus).
    connects = [
      {
        id: "comma-2",
        kind: "comma",
        enabled: true,
        bind: { runtime: "claude", model: "claude-opus-5-5", profiles: ["p1"] },
      },
    ];
    const keyIso = cmftConnectSessionKey("comma-2", "cmft:router:iso");
    await cmft.dispatch("comma-2", server, "ws-1", { id: "iso-1", thread_key: "cmft:router:iso", text: "hi", metadata: { role: "router" } });
    assert.equal(store.getSession(keyIso)!.profile, "p1", "must stay inside bound pool p1");
    assert.equal(store.getSession(keyIso)!.model, null, "unserved model inside bound pool drops to null rather than escaping pool");

    // 3. Unserved medium + Cue explicit effort="high" falling back to bind preserves effort="high".
    connects = [
      {
        id: "comma-2",
        kind: "comma",
        enabled: true,
        bind: { runtime: "claude", model: "claude-sonnet-5-5" },
        workerBind: {
          runtime: "agy",
          model: "gemini-4-missing",
          auto: {
            decisionModel: "jev-latest",
            tiers: {
              low: { runtime: "agy", model: "gemini-3.8-flash" },
              medium: { runtime: "agy", model: "gemini-4-missing" },
              high: { runtime: "claude", model: "claude-sonnet-5-5" },
            },
          },
        },
      },
    ];
    const keyEff = cmftConnectSessionKey("comma-2", "cmft:worker:cue-effort");
    await cmft.dispatch("comma-2", server, "ws-1", { id: "ef-1", thread_key: "cmft:worker:cue-effort", text: "think hard", effort: "high" });
    await cmft.tiersSettled();
    assert.equal(store.getSession(keyEff)!.runtime, "claude");
    assert.equal(store.getSession(keyEff)!.model, "claude-sonnet-5-5");
    assert.equal(store.getSession(keyEff)!.effort, "high", "bind fallback must preserve Cue explicit effort");

    // 4. runtime_default last-resort: all models unserved -> model=null, auto_fb sig recorded, manual switch preserved.
    profiles = [{ id: "p-agy", enabled: true, runtimes: ["agy"], models: ["gemini-4-other"], named: [] }];
    connects = [
      {
        id: "comma-2",
        kind: "comma",
        enabled: true,
        bind: { runtime: "agy", model: "gemini-4-missing" },
        workerBind: {
          runtime: "agy",
          model: "gemini-4-missing",
          auto: {
            decisionModel: "jev-latest",
            tiers: {
              low: { runtime: "agy", model: "gemini-3.8-flash" },
              medium: { runtime: "agy", model: "gemini-4-missing" },
              high: { runtime: "agy", model: "gemini-4-missing" },
            },
          },
        },
      },
    ];
    const keyRd = cmftConnectSessionKey("comma-2", "cmft:worker:runtime-default");
    await cmft.dispatch("comma-2", server, "ws-1", { id: "rd-1", thread_key: "cmft:worker:runtime-default", text: "hi" });
    await cmft.tiersSettled();
    assert.equal(store.getSession(keyRd)!.runtime, "agy");
    assert.equal(store.getSession(keyRd)!.model, null);
    const metaRd = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(keyRd) as { meta_json: string }).meta_json,
    );
    assert.ok(String(metaRd._applied_target_sig).startsWith('["auto_fb",'), "runtime_default records auto_fb sig");
    store.db.prepare("UPDATE sessions SET model = 'gemini-4-manual' WHERE key = ?1").run(keyRd);
    const reopensBefore = reopens;
    await cmft.dispatch("comma-2", server, "ws-1", { id: "rd-2", thread_key: "cmft:worker:runtime-default", text: "keep manual" });
    assert.equal(reopens, reopensBefore, "runtime_default must not oscillate");
    assert.equal(store.getSession(keyRd)!.model, "gemini-4-manual", "runtime_default preserves manual switch");
  } finally {
    await cmft.close();
    store.close();
    await jev.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("first-turn partial landing preserves _auto_tier: downgraded effort counts as landed; offline bound profile clears sig for retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-cmft-partial-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const jev = await jevServer(() => "low");
  let profiles: any[] = [
    { id: "p-bind", enabled: true, runtimes: ["claude"], models: ["claude-haiku-5-5"], named: [] },
  ];
  let connects: any[] = [
    {
      id: "comma-2",
      kind: "comma",
      enabled: true,
      bind: { runtime: "claude", model: "claude-haiku-5-5" },
      workerBind: {
        runtime: "claude",
        model: "claude-med-missing",
        auto: {
          decisionModel: "jev-latest",
          tiers: {
            low: { runtime: "claude", model: "claude-sonnet-5-5" },
            medium: { runtime: "claude", model: "claude-med-missing" },
            high: { runtime: "claude", model: "claude-opus-missing" },
          },
        },
      },
    },
  ];
  const fakeHub = {
    config: () => ({ dataDir: dir, connects, profiles }),
    clock: liveClock,
    decisionTransport: () => jev.config(),
    workspaces: () => ["ws-1"],
    projectsOn: () => false,
    accounts: {
      pick: (fits: any[]) => fits[0]!,
      modelEfforts: (_rt: string, model: string | null) =>
        model === "claude-haiku-5-5" ? ["low", "medium"] : ["low", "medium", "high"],
    },
    deliver: () => {},
    notifySessionChanged: async () => {},
    unarchiveSession: () => {},
    live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
  } as any;
  const server = "https://salix-staging.comma.surf";
  const cmft = new CmftConnectRuntime({ hub: fakeHub, store, dataDir: dir, sendNotification: () => true, connectServerUrl: () => server });
  cmft.start();
  try {
    // Case 1: Only bind (claude-haiku-5-5, supports only low/medium effort) is served; Cue passes effort="high";
    // first-turn async decides low -> lands on bind with effort=null, _auto_tier="low", _applied_target_sig=auto_fb(...).
    const key1 = cmftConnectSessionKey("comma-2", "cmft:worker:partial-effort");
    await cmft.dispatch("comma-2", server, "ws-1", { id: "pe-1", thread_key: "cmft:worker:partial-effort", text: "hi", effort: "high" });
    await cmft.tiersSettled();
    const row1 = store.db.prepare("SELECT runtime, model, effort FROM sessions WHERE key = ?1").get(key1) as { runtime: string; model: string | null; effort: string | null };
    assert.equal(row1.model, "claude-haiku-5-5");
    assert.equal(row1.effort, null, "unsupported high effort downgraded to NULL");
    const meta1 = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(key1) as { meta_json: string }).meta_json,
    );
    assert.equal(meta1._auto_tier, "low", "Case 1 preserves _auto_tier=low");
    assert.ok(String(meta1._applied_target_sig).startsWith('["auto_fb",'), "Case 1 records auto_fb sig");

    // Restore low (claude-sonnet-5-5 supporting high effort) -> 2nd frame with effort="high" converges to low + effort="high" + sig=auto.
    profiles = [{ id: "p-bind", enabled: true, runtimes: ["claude"], models: ["claude-haiku-5-5", "claude-sonnet-5-5"], named: [] }];
    await cmft.dispatch("comma-2", server, "ws-1", { id: "pe-2", thread_key: "cmft:worker:partial-effort", text: "low back", effort: "high" });
    const row1b = store.db.prepare("SELECT model, effort FROM sessions WHERE key = ?1").get(key1) as { model: string | null; effort: string | null };
    assert.equal(row1b.model, "claude-sonnet-5-5");
    assert.equal(row1b.effort, "high");
    const meta1b = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(key1) as { meta_json: string }).meta_json,
    );
    assert.ok(String(meta1b._applied_target_sig).startsWith('["auto",'));

    // 3rd frame omits effort -> remains on low.
    await cmft.dispatch("comma-2", server, "ws-1", { id: "pe-3", thread_key: "cmft:worker:partial-effort", text: "follow up" });
    assert.equal(store.getSession(key1)!.model, "claude-sonnet-5-5");

    // Case 2: medium/bind unserved, only profile A (default model) online, low bound to [B] (offline);
    // first-turn async decides low -> borrows A (model=null, profile=A, profiles=[B]), writes _auto_tier="low" + sig="".
    profiles = [{ id: "p-a", enabled: true, runtimes: ["agy"], models: ["gemini-other"], named: [] }];
    connects = [
      {
        id: "comma-2",
        kind: "comma",
        enabled: true,
        bind: { runtime: "agy", model: "gemini-bind-missing" },
        workerBind: {
          runtime: "agy",
          model: "gemini-med-missing",
          auto: {
            decisionModel: "jev-latest",
            tiers: {
              low: { runtime: "agy", model: "gemini-low", profiles: ["p-b"] },
              medium: { runtime: "agy", model: "gemini-med-missing" },
              high: { runtime: "agy", model: "gemini-high-missing" },
            },
          },
        },
      },
    ];
    const key2 = cmftConnectSessionKey("comma-2", "cmft:worker:partial-bound");
    await cmft.dispatch("comma-2", server, "ws-1", { id: "pb-1", thread_key: "cmft:worker:partial-bound", text: "hi" });
    await cmft.tiersSettled();
    const row2a = store.db.prepare("SELECT profile, model, profiles FROM sessions WHERE key = ?1").get(key2) as { profile: string; model: string | null; profiles: string | null };
    assert.equal(row2a.profile, "p-a");
    assert.equal(row2a.model, null);
    assert.equal(row2a.profiles, '["p-b"]');
    const meta2a = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(key2) as { meta_json: string }).meta_json,
    );
    assert.equal(meta2a._auto_tier, "low", "Case 2 persists _auto_tier=low");
    assert.equal(meta2a._applied_target_sig, "", "Case 2 clears _applied_target_sig for retry");

    // Enable p-b serving gemini-low -> 2nd frame immediately converges to p-b + gemini-low + sig=auto.
    profiles = [
      { id: "p-a", enabled: true, runtimes: ["agy"], models: ["gemini-other"], named: [] },
      { id: "p-b", enabled: true, runtimes: ["agy"], models: ["gemini-low"], named: [] },
    ];
    await cmft.dispatch("comma-2", server, "ws-1", { id: "pb-2", thread_key: "cmft:worker:partial-bound", text: "b online" });
    const row2b = store.db.prepare("SELECT profile, model FROM sessions WHERE key = ?1").get(key2) as { profile: string; model: string | null };
    assert.equal(row2b.profile, "p-b");
    assert.equal(row2b.model, "gemini-low");
    const meta2b = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(key2) as { meta_json: string }).meta_json,
    );
    assert.equal(meta2b._auto_tier, "low");
    assert.ok(String(meta2b._applied_target_sig).startsWith('["auto",'));

    // Case 3: cross-runtime ACP low tier bound to disabled profile B -> putOnTier catches pick failure,
    // keeps runnable A/null row, persists _auto_tier="low" + sig=""; enabling B converges on next dispatch.
    profiles = [
      { id: "p-a", enabled: true, runtime: "agy", runtimes: ["agy"], models: ["gemini-other"], named: [] },
      { id: "p-acp", enabled: false, runtime: "acp", runtimes: ["acp"], models: ["acp-low"], named: [] },
    ];
    connects = [
      {
        id: "comma-2",
        kind: "comma",
        enabled: true,
        bind: { runtime: "agy", model: "gemini-bind-missing" },
        workerBind: {
          runtime: "agy",
          model: "gemini-med-missing",
          auto: {
            decisionModel: "jev-latest",
            tiers: {
              low: { runtime: "acp", model: "acp-low", profiles: ["p-acp"] },
              medium: { runtime: "agy", model: "gemini-med-missing" },
              high: { runtime: "agy", model: "gemini-high-missing" },
            },
          },
        },
      },
    ];
    const key3 = cmftConnectSessionKey("comma-2", "cmft:worker:partial-acp");
    await cmft.dispatch("comma-2", server, "ws-1", { id: "pa-1", thread_key: "cmft:worker:partial-acp", text: "hi" });
    await cmft.tiersSettled();
    const row3a = store.db.prepare("SELECT runtime, profile, model FROM sessions WHERE key = ?1").get(key3) as { runtime: string; profile: string; model: string | null };
    assert.equal(row3a.runtime, "agy");
    assert.equal(row3a.profile, "p-a");
    assert.equal(row3a.model, null);
    const meta3a = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(key3) as { meta_json: string }).meta_json,
    );
    assert.equal(meta3a._auto_tier, "low", "Case 3 preserves _auto_tier=low despite ACP pick error");
    assert.equal(meta3a._applied_target_sig, "", "Case 3 clears _applied_target_sig for retry");

    profiles = [
      { id: "p-a", enabled: true, runtime: "agy", runtimes: ["agy"], models: ["gemini-other"], named: [] },
      { id: "p-acp", enabled: true, runtime: "acp", runtimes: ["acp"], models: ["acp-low"], named: [] },
    ];
    await cmft.dispatch("comma-2", server, "ws-1", { id: "pa-2", thread_key: "cmft:worker:partial-acp", text: "acp online" });
    const row3b = store.db.prepare("SELECT runtime, profile, model FROM sessions WHERE key = ?1").get(key3) as { runtime: string; profile: string; model: string | null };
    assert.equal(row3b.runtime, "acp");
    assert.equal(row3b.profile, "p-acp");
    assert.equal(row3b.model, "acp-low");
    const meta3b = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(key3) as { meta_json: string }).meta_json,
    );
    assert.equal(meta3b._auto_tier, "low");
    assert.ok(String(meta3b._applied_target_sig).startsWith('["auto",'));
  } finally {
    await cmft.close();
    store.close();
    await jev.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
