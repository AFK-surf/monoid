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
    // 1. Unserved low falls back to served medium (never NULL), and does not stamp _auto_tier="low".
    const w1 = cmftConnectSessionKey("comma-2", "cmft:worker:w1");
    await cmft.dispatch("comma-2", server, "ws-1", { id: "w1-1", thread_key: "cmft:worker:w1", text: "hi" });
    await cmft.tiersSettled();
    assert.equal(jev.asked.length, 1);
    assert.equal(store.getSession(w1)!.runtime, "agy");
    assert.equal(store.getSession(w1)!.model, "gemini-4-hydrogen", "must not invert to NULL");
    const meta1 = JSON.parse(
      (store.db.prepare("SELECT meta_json FROM cloud_channel_sessions WHERE chat_key = ?1").get(w1) as { meta_json: string }).meta_json,
    );
    assert.equal(meta1._auto_tier, "medium", "unserved low must not claim _auto_tier=low");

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
