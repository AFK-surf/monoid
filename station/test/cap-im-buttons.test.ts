// Native interactive buttons (Retry / Switch account) for account concurrency-cap and new-account-protection
// queue notices in Feishu/Lark and Slack: card rendering, callback handling, stale/duplicate/cross-thread guards,
// Hub execution, and cross-station connect.event forwarding.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NameBook } from "../src/connects/names.ts";
import { describe as describeConnect, EVENT, knownOf } from "../src/connects/remote.ts";
import { HUB_PEER } from "../src/mesh/hub-protocol.ts";
import { WorkspaceConnects } from "../src/connects/workspace.ts";
import { capActedCard, capChoiceCard } from "../src/feishu/cards.ts";
import { FeishuSurface } from "../src/feishu/surface.ts";
import { FeishuThreads } from "../src/feishu/threads.ts";
import { FeishuClient } from "../src/feishu/web.ts";
import { stationLang, tr } from "../src/ops/i18n.ts";
import { code, render } from "../src/ops/notice-code.ts";
import { postNotice } from "../src/sessions/actor.ts";
import { CapActionStale, type ChatEvent, isCapActionStale } from "../src/sessions/chat.ts";
import { handedOf } from "../src/store/rows.ts";
import { type SlotCoordinator } from "../src/sessions/hub.ts";
import { newSession } from "../src/sessions/lifecycle.ts";
import { CAP_REASSIGN, CAP_RETRY, capActionOf, capChoiceBlocks } from "../src/slack/cards.ts";
import { SlackSurface } from "../src/slack/surface.ts";
import { SlackClient } from "../src/slack/web.ts";
import { FakeFeishu } from "./feishu-fake.ts";
import { Rig, message, settle, testClock } from "./hub-fakes.ts";
import { FakeSlack } from "./slack-fake.ts";

type Json = any;

const subscription = (id: string, maxConcurrentSessions = 1) => ({
  id,
  name: id,
  runtime: "claude" as const,
  access: { kind: "subscription" as const },
  home: `h/${id}`,
  models: ["opus"],
  maxConcurrentSessions,
});

test("feishu capChoiceCard renders 2 buttons for switch=true and 1 primary button for switch=false", () => {
  const two = capChoiceCard("Queued text", { type: "capChoice", session: "fs:oc_1:om_1", turn: "t-1", switch: true }, "om_1", "zh");
  assert.equal(two.schema, "2.0");
  const buttons2 = two.body.elements.filter((e: Json) => e.tag === "button");
  assert.equal(buttons2.length, 2);
  assert.equal(buttons2[0].type, "default");
  assert.equal(buttons2[0].text.content, tr("zh", "station.cap.retry"));
  assert.deepEqual(buttons2[0].behaviors[0].value, { sf: "cap_action", a: "retry", t: "om_1", k: "fs:oc_1:om_1", tid: "t-1" });
  assert.equal(buttons2[1].type, "primary_filled");
  assert.equal(buttons2[1].text.content, tr("zh", "station.cap.switchAccount"));
  assert.deepEqual(buttons2[1].behaviors[0].value, { sf: "cap_action", a: "reassign", t: "om_1", k: "fs:oc_1:om_1", tid: "t-1" });

  const one = capChoiceCard("Paused text", { type: "capChoice", session: "fs:oc_1:om_1", turn: "t-2", switch: false }, "om_1", "en");
  const buttons1 = one.body.elements.filter((e: Json) => e.tag === "button");
  assert.equal(buttons1.length, 1);
  assert.equal(buttons1[0].type, "primary_filled");
  assert.equal(buttons1[0].text.content, tr("en", "station.cap.retry"));
  assert.deepEqual(buttons1[0].behaviors[0].value, { sf: "cap_action", a: "retry", t: "om_1", k: "fs:oc_1:om_1", tid: "t-2" });

  const acted = capActedCard("Queued text", "Lin", tr("zh", "station.cap.switchAccount"), "zh");
  assert.equal(acted.header.template, "green");
  assert.equal(acted.body.elements.filter((e: Json) => e.tag === "button").length, 0);
  assert.match(acted.body.elements.at(-1).content, /Lin/);
});

test("slack capChoiceBlocks renders 1 or 2 buttons and falls back to {tid} when value exceeds 2000 bytes", () => {
  const two = capChoiceBlocks("Queued", { type: "capChoice", session: "sl:C1:1.1", turn: "t-1", switch: true }, "en");
  const actions2 = two.find((b: Json) => b.type === "actions");
  assert.ok(actions2);
  assert.equal(actions2.elements.length, 2);
  assert.equal(actions2.elements[0].action_id, CAP_RETRY);
  assert.equal(actions2.elements[0].style, undefined);
  assert.equal(actions2.elements[1].action_id, CAP_REASSIGN);
  assert.equal(actions2.elements[1].style, "primary");
  assert.deepEqual(JSON.parse(actions2.elements[1].value), { k: "sl:C1:1.1", tid: "t-1" });

  const one = capChoiceBlocks("Paused", { type: "capChoice", session: "sl:C1:1.1", turn: "t-2", switch: false }, "en");
  const actions1 = one.find((b: Json) => b.type === "actions");
  assert.equal(actions1.elements.length, 1);
  assert.equal(actions1.elements[0].action_id, CAP_RETRY);
  assert.equal(actions1.elements[0].style, "primary");

  const huge = capChoiceBlocks("Paused", { type: "capChoice", session: "x".repeat(2500), turn: "t-big", switch: false }, "en");
  const hugeBtn = huge.find((b: Json) => b.type === "actions").elements[0];
  assert.ok(hugeBtn.value.length <= 2000);
  assert.deepEqual(JSON.parse(hugeBtn.value), { tid: "t-big" });

  assert.deepEqual(
    capActionOf({ actions: [{ action_id: CAP_REASSIGN, value: JSON.stringify({ k: "s1", tid: "t1" }) }] }),
    { action: "reassign", session: "s1", turn: "t1" },
  );
  assert.deepEqual(
    capActionOf({ actions: [{ action_id: CAP_RETRY, value: JSON.stringify({ tid: "t2" }) }] }),
    { action: "retry", session: "", turn: "t2" },
  );
  assert.equal(capActionOf({ actions: [{ action_id: "sf_answer", value: "{}" }] }), null);
});

test("FeishuSurface posts capChoice interactive card and handles ok, stale, duplicate, and error callbacks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-fb168-feishu-"));
  const t = testClock();
  const fake = await FakeFeishu.start();
  const surface = new FeishuSurface({
    connect: "fs",
    appId: "cli_1",
    appSecret: "sec_1",
    domain: "feishu",
    threads: new FeishuThreads(join(dir, "threads.json")),
    book: new NameBook(join(dir, "names.json")),
    client: new FeishuClient("cli_1", "sec_1", "feishu", fake.base),
    clock: t.clock,
  });
  const events: ChatEvent[] = [];
  let mode: "ok" | "stale" | "err" = "ok";
  try {
    await surface.start(async (ev) => {
      events.push(ev);
      if (mode === "stale") throw new CapActionStale();
      if (mode === "err") throw new Error("network down");
    });
    await fake.until("connected", () => surface.socket().connected);
    const msgId = await surface.post(
      { channel: "oc_1", threadTs: "om_root" },
      "Queued notice",
      [],
      { type: "capChoice", session: "fs:oc_1:om_root", turn: "t-1", switch: true },
    );
    const posted = fake.calls("POST", "/open-apis/im/v1/messages").at(-1)!;
    assert.equal(posted.body.msg_type, "interactive");
    const parsedCard = JSON.parse(posted.body.content);
    assert.equal(parsedCard.body.elements.filter((e: Json) => e.tag === "button").length, 2);

    const trigger = async (eventId: string, action: "retry" | "reassign", targetMsgId: string, turn = "t-1") => {
      const frameId = fake.event(
        "card.action.trigger",
        {
          operator: { open_id: "ou_lin" },
          context: { open_chat_id: "oc_1", open_message_id: targetMsgId },
          action: { value: { sf: "cap_action", a: action, t: "om_root", k: "fs:oc_1:om_root", tid: turn } },
        },
        eventId,
      );
      await fake.until(`ack ${eventId}`, () => fake.ack(frameId) !== undefined);
      const ack = fake.ack(frameId)!;
      assert.equal(ack.code, 200);
      return JSON.parse(Buffer.from(ack.data, "base64").toString("utf8"));
    };

    // 1. Error preserves buttons and returns error toast.
    mode = "err";
    const errResp = await trigger("ev-err", "reassign", msgId);
    assert.equal(errResp.toast.type, "error");
    assert.equal(errResp.card, undefined);
    assert.equal(events.length, 1);

    // 2. Success returns success toast + green replacement card with no buttons.
    mode = "ok";
    const okResp = await trigger("ev-ok", "reassign", msgId);
    assert.equal(okResp.toast.type, "success");
    assert.equal(okResp.card.type, "raw");
    assert.equal(okResp.card.data.header.template, "green");
    assert.equal(okResp.card.data.body.elements.filter((e: Json) => e.tag === "button").length, 0);
    assert.equal(events.length, 2);
    assert.deepEqual(events[1], {
      type: "capAction",
      channel: "oc_1",
      threadTs: "om_root",
      ts: msgId,
      user: "ou_lin",
      action: "reassign",
      session: "fs:oc_1:om_root",
      turn: "t-1",
    });

    // 3. Duplicate click on already-acted card returns stale info toast without calling handler again.
    const dupResp = await trigger("ev-dup", "retry", msgId);
    assert.equal(dupResp.toast.type, "info");
    assert.equal(dupResp.toast.content, tr(stationLang(), "station.cap.stale"));
    assert.equal(dupResp.card.data.header.template, "grey");
    assert.equal(events.length, 2);

    // 4. Stale from owning station on a fresh card returns info toast + grey replacement card.
    const msgId2 = await surface.post(
      { channel: "oc_1", threadTs: "om_root" },
      "Queued notice 2",
      [],
      { type: "capChoice", session: "fs:oc_1:om_root", turn: "t-2", switch: false },
    );
    mode = "stale";
    const staleResp = await trigger("ev-stale", "retry", msgId2, "t-2");
    assert.equal(staleResp.toast.type, "info");
    assert.equal(staleResp.toast.content, tr(stationLang(), "station.cap.stale"));
    assert.equal(staleResp.card.data.header.template, "grey");
    assert.equal(staleResp.card.data.body.elements.filter((e: Json) => e.tag === "button").length, 0);
  } finally {
    await surface.stop();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SlackSurface posts capChoice Block Kit card and handles ok, stale, and error block_actions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-fb168-slack-"));
  const t = testClock();
  const fake = await FakeSlack.start();
  const surface = new SlackSurface({
    appToken: "xapp-1",
    botToken: "xoxb-1",
    client: new SlackClient(fake.base),
    book: new NameBook(join(dir, "names.json")),
    clock: t.clock,
  });
  const events: ChatEvent[] = [];
  let mode: "ok" | "stale" | "err" = "ok";
  try {
    await surface.start(async (ev) => {
      events.push(ev);
      if (mode === "stale") throw new CapActionStale();
      if (mode === "err") throw new Error("peer offline");
    });
    await fake.until("socket", () => fake.sockets.length > 0);
    const ts1 = await surface.post(
      { channel: "C1", threadTs: "100.1" },
      "Queued in Slack",
      [],
      { type: "capChoice", session: "sl:C1:100.1", turn: "t-1", switch: true },
    );
    const posted1 = fake.calls("chat.postMessage").at(-1)!;
    const blocks1 = JSON.parse(posted1.params.blocks!);
    const actionsBlock = blocks1.find((b: Json) => b.type === "actions");
    assert.ok(actionsBlock);
    assert.equal(actionsBlock.elements.length, 2);

    // 1. Error posts ephemeral and leaves buttons intact (no chat.update).
    mode = "err";
    const updatesBeforeErr = fake.calls("chat.update").length;
    const ephBeforeErr = fake.calls("chat.postEphemeral").length;
    fake.send({
      envelope_id: "env-err",
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: "U1" },
        channel: { id: "C1" },
        message: { ts: ts1, thread_ts: "100.1", text: "Queued in Slack", blocks: blocks1 },
        actions: [{ action_id: CAP_REASSIGN, value: JSON.stringify({ k: "sl:C1:100.1", tid: "t-1" }) }],
      },
    });
    await fake.until("err ephemeral", () => fake.calls("chat.postEphemeral").length > ephBeforeErr);
    assert.equal(fake.calls("chat.update").length, updatesBeforeErr);
    assert.equal(fake.calls("chat.postEphemeral").at(-1)?.params.text, tr(stationLang(), "station.slack.answerUnconfirmed"));

    // 2. Success removes actions and adds ✓ context block.
    mode = "ok";
    fake.send({
      envelope_id: "env-ok",
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: "U1" },
        channel: { id: "C1" },
        message: { ts: ts1, thread_ts: "100.1", text: "Queued in Slack", blocks: blocks1 },
        actions: [{ action_id: CAP_REASSIGN, value: JSON.stringify({ k: "sl:C1:100.1", tid: "t-1" }) }],
      },
    });
    await fake.until("ok update", () => fake.calls("chat.update").length > updatesBeforeErr);
    const updatedOk = JSON.parse(fake.calls("chat.update").at(-1)!.params.blocks!);
    assert.equal(updatedOk.some((b: Json) => b.type === "actions"), false);
    assert.ok(updatedOk.at(-1).type === "context" && updatedOk.at(-1).elements[0].text.startsWith("✓ "));

    // 3. Stale posts ephemeral and updates card to remove actions with stale context.
    const ts2 = await surface.post(
      { channel: "C1", threadTs: "100.1" },
      "Queued in Slack 2",
      [],
      { type: "capChoice", session: "sl:C1:100.1", turn: "t-2", switch: false },
    );
    const blocks2 = JSON.parse(fake.calls("chat.postMessage").at(-1)!.params.blocks!);
    mode = "stale";
    const updatesBeforeStale = fake.calls("chat.update").length;
    fake.send({
      envelope_id: "env-stale",
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: "U1" },
        channel: { id: "C1" },
        message: { ts: ts2, thread_ts: "100.1", text: "Queued in Slack 2", blocks: blocks2 },
        actions: [{ action_id: CAP_RETRY, value: JSON.stringify({ k: "sl:C1:100.1", tid: "t-2" }) }],
      },
    });
    await fake.until("stale update", () => fake.calls("chat.update").length > updatesBeforeStale);
    assert.equal(fake.calls("chat.postEphemeral").at(-1)?.params.text, tr(stationLang(), "station.cap.stale"));
    const updatedStale = JSON.parse(fake.calls("chat.update").at(-1)!.params.blocks!);
    assert.equal(updatedStale.some((b: Json) => b.type === "actions"), false);
    assert.equal(updatedStale.at(-1).elements[0].text, tr(stationLang(), "station.cap.stale"));
  } finally {
    await surface.stop();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("postNotice attaches capChoice card only for feishu/lark/slack with cards=true and keeps entries.card NULL", async () => {
  const r = new Rig({ link: true });
  try {
    await r.accept(message());
    await settle();
    const key = r.claude.last().options.route;
    const choiceNotice = code("station.notice.accountCapChoice", { profile: "a", active: 1, cap: 1 });
    const pausedNotice = code("station.notice.accountCapPaused", { profile: "a", active: 1, cap: 1 });

    // Slack with cards=true -> attaches capChoice card with switch=true / switch=false.
    Object.assign(r.chat, { platform: () => "slack", cards: true, sessionLink: undefined });
    await postNotice(r.hub.deps, key, render(choiceNotice), "a", "claude", undefined, undefined, choiceNotice, "turn-1");
    assert.deepEqual(r.chat.carried.at(-1), { type: "capChoice", session: key, turn: "turn-1", switch: true });
    await postNotice(r.hub.deps, key, render(pausedNotice), "a", "claude", undefined, undefined, pausedNotice, "turn-2");
    assert.deepEqual(r.chat.carried.at(-1), { type: "capChoice", session: key, turn: "turn-2", switch: false });

    // Feishu with cards=true -> attaches capChoice card and uses markdown session link.
    Object.assign(r.chat, { platform: () => "feishu", cards: true, sessionLink: () => null });
    await postNotice(r.hub.deps, key, render(choiceNotice), "a", "claude", undefined, undefined, choiceNotice, "turn-3");
    assert.deepEqual(r.chat.carried.at(-1), { type: "capChoice", session: key, turn: "turn-3", switch: true });
    assert.match(r.chat.lastText(), new RegExp(`\\[${tr(stationLang(), "station.slack.viewSession")}\\]\\(`));

    // Telegram with cards=true -> does NOT attach capChoice card.
    Object.assign(r.chat, { platform: () => "telegram", cards: true });
    await postNotice(r.hub.deps, key, render(choiceNotice), "a", "claude", undefined, undefined, choiceNotice, "turn-4");
    assert.equal(r.chat.carried.at(-1), null);

    // Internal chat -> entries.card stays null.
    const [internal, thread] = await newSession(r.hub, { runtime: "claude", createdBy: "lin@example.com" });
    await postNotice(r.hub.deps, internal, render(choiceNotice), "a", "claude", undefined, undefined, choiceNotice, "turn-5");
    const entry = r.store.entriesAfter(thread.id, 0).at(-1)!;
    assert.equal(entry.card ?? null, null);
    assert.deepEqual(entry.noticeCode, choiceNotice);
  } finally {
    await r.close();
  }
});

test("Hub.receive capAction executes reassign and retry, rejects stale/duplicate/cross-thread forged session", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock, link: true });
  const counts = new Map<string, number>();
  const slots = new Set<string>();
  const coord: SlotCoordinator = {
    remoteActive: (id) => counts.get(id) ?? 0,
    needsRemoteSlot: () => false,
    claimBorrowedSlot: async () => ({ ok: true }),
    adoptBorrowedSlot: (_, key) => { slots.add(key); },
    hasBorrowedSlot: (key) => slots.has(key),
    releaseBorrowedSlot: (key) => { slots.delete(key); },
    localActiveChanged: () => {},
  };
  try {
    r.edit((raw) => { raw.profiles = [subscription("a", 1)]; });
    r.hub.setSlotCoordinator(coord);
    Object.assign(r.chat, { platform: () => "slack", cards: true });

    // Start session 1 on profile "a" so it has context.
    await r.accept(message({ threadTs: "7001.1", ts: "7001.1", text: "first" }));
    await settle();
    const agent1 = r.claude.last();
    const key1 = agent1.options.route;
    await r.call(key1, "chat_post", { to: "C1/7001.1", text: "ok", kind: "all_done", done: "completed first turn" });
    agent1.complete();
    await settle();
    assert.equal(r.session(key1).profile, "a");

    // Queue key1 on "a" while "b" is available -> emits accountCapChoice with capChoice card.
    counts.set("a", 1);
    r.edit((raw) => { raw.profiles.push(subscription("b", 1)); });
    await r.accept(message({ threadTs: "7001.1", ts: "7001.2", text: "second" }));
    await settle();

    const turn1 = r.store.latestTurn(key1)!;
    assert.equal(turn1.summary.outcome, "failed");
    assert.equal(turn1.summary.detail, "other: session_cap");
    assert.deepEqual(r.chat.carried.at(-1), { type: "capChoice", session: key1, turn: turn1.id, switch: true });

    // Cross-thread forged session must be rejected as stale with zero side effects.
    await assert.rejects(
      () => r.hub.receive("cl", { type: "capAction", channel: "C1", threadTs: "7002.1", ts: "m1", user: "U1", action: "reassign", session: key1, turn: turn1.id }),
      (e) => isCapActionStale(e),
    );
    assert.equal(r.session(key1).profile, "a");

    // Wrong turn id must be rejected as stale.
    await assert.rejects(
      () => r.hub.receive("cl", { type: "capAction", channel: "C1", threadTs: "7001.1", ts: "m1", user: "U1", action: "reassign", session: key1, turn: "wrong-turn" }),
      (e) => isCapActionStale(e),
    );

    // Valid reassign switches key1 to "b".
    await r.hub.receive("cl", { type: "capAction", channel: "C1", threadTs: "7001.1", ts: "m1", user: "U1", action: "reassign", session: key1, turn: turn1.id });
    // Immediate duplicate click must be rejected as stale.
    await assert.rejects(
      () => r.hub.receive("cl", { type: "capAction", channel: "C1", threadTs: "7001.1", ts: "m1", user: "U1", action: "reassign", session: key1, turn: turn1.id }),
      (e) => isCapActionStale(e),
    );
    await settle();
    assert.equal(r.session(key1).profile, "b");

    // Now test retry (jump queue) on a paused session without alternatives.
    const agent1b = r.claude.last();
    await r.call(key1, "chat_post", { to: "C1/7001.1", text: "ok b", kind: "all_done", done: "completed second turn on b" });
    agent1b.complete();
    await settle();
    counts.set("b", 1);
    await r.accept(message({ threadTs: "7001.1", ts: "7001.3", text: "third" }));
    await settle();
    const turn2 = r.store.latestTurn(key1)!;
    assert.equal(turn2.summary.detail, "other: session_cap");
    assert.deepEqual(r.chat.carried.at(-1), { type: "capChoice", session: key1, turn: turn2.id, switch: false });
    // Reassign on a *Paused notice (switch=false) must be rejected as stale.
    await assert.rejects(
      () => r.hub.receive("cl", { type: "capAction", channel: "C1", threadTs: "7001.1", ts: "m2", user: "U1", action: "reassign", session: key1, turn: turn2.id }),
      (e) => isCapActionStale(e),
    );
    // Retry jumps the queue on "b".
    await r.hub.receive("cl", { type: "capAction", channel: "C1", threadTs: "7001.1", ts: "m2", user: "U1", action: "retry", session: key1, turn: turn2.id });
    await settle();
    assert.equal(r.store.hasPending(key1), false);
    assert.equal(r.store.capAdmitted(key1), "b");
    // Reassign when pending deliveries are already cleared must be rejected as stale (matching Pion cap_choice_current).
    counts.set("a", 0);
    counts.set("b", 1);
    await r.accept(message({ threadTs: "7004.1", ts: "7004.1", text: "first 4" }));
    await settle();
    const agent4 = r.claude.last();
    const key4 = agent4.options.route;
    assert.equal(r.session(key4).profile, "a");
    await r.call(key4, "chat_post", { to: "C1/7004.1", text: "ok 4", kind: "all_done", done: "completed turn 4" });
    agent4.complete();
    await settle();
    counts.set("a", 1);
    counts.set("b", 0);
    await r.accept(message({ threadTs: "7004.1", ts: "7004.2", text: "second 4" }));
    await settle();
    const turn4 = r.store.latestTurn(key4)!;
    assert.equal(turn4.summary.detail, "other: session_cap");
    const pending4 = r.store.pendingMessages(key4);
    r.store.markDelivered(key4, pending4.map(handedOf));
    assert.equal(r.store.hasPending(key4), false);
    await assert.rejects(
      () => r.hub.receive("cl", { type: "capAction", channel: "C1", threadTs: "7004.1", ts: "m4", user: "U1", action: "reassign", session: key4, turn: turn4.id }),
      (e) => isCapActionStale(e),
    );
    assert.equal(r.session(key4).profile, "a");
  } finally {
    await r.close();
  }
});

test("WorkspaceConnects forwards capAction over connect.event and propagates stale status", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-fb168-ws-"));
  const asked: Json[] = [];
  let reply: Json = { ok: true, status: "ok" };
  const received: ChatEvent[] = [];
  let receiveMode: "ok" | "stale" = "ok";
  let movedStation: string | null = null;
  const handlers = new Map<string, (peer: string, req: Json, ws?: string) => Promise<Json>>();
  const wc = new WorkspaceConnects({
    here: () => "st-a",
    home: () => "ws1",
    data: dir,
    config: { raw: () => ({ connects: [{ id: "sl", kind: "slack", workspace: "ws1", mode: "multi-session", station: "st-b", bind: { runtime: "claude" } }] }) },
    stations: () => [{ id: "st-a" }, { id: "st-b" }, { id: "st-c" }],
    entries: () => [{ id: "sl", kind: "slack", workspace: "ws1", mode: "multi-session", station: "st-b", bind: { runtime: "claude" } }],
    own: () => ({
      botUserId: () => "UBOT",
      botName: () => "Bot",
      platform: () => "slack",
      workspace: () => "T1",
      cards: true,
      loginCards: true,
      post: async () => "1.1",
    }),
    hub: () => ({
      config: () => ({ connects: [{ id: "sl", kind: "slack", workspace: "ws1", mode: "multi-session", station: "st-b", slack: {}, bind: { runtime: "claude" } }] }),
      chatOf: () => ({
        botUserId: () => "UBOT",
        botName: () => "Bot",
        platform: () => "slack",
        workspace: () => "T1",
        cards: true,
        loginCards: true,
        post: async () => "1.1",
      }),
      quietIn: () => false,
      movedTo: () => movedStation,
      receive: async (_id: string, ev: ChatEvent) => {
        received.push(ev);
        if (receiveMode === "stale") throw new CapActionStale();
      },
    }) as Json,
    store: {
      connectThreadStation: () => "st-b",
      setConnectThreadStation: () => {},
      dropConnectThreadStation: () => {},
    } as Json,
    bus: {
      on: (method: string, fn: any) => { handlers.set(method, fn); },
      ask: async (_station: string, req: Json) => {
        asked.push(req);
        return reply;
      },
    } as Json,
  } as Json);

  try {
    const capEv: ChatEvent = {
      type: "capAction",
      channel: "C1",
      threadTs: "10.1",
      ts: "10.2",
      user: "U1",
      action: "retry",
      session: "sl:C1:10.1",
      turn: "t-1",
    };

    // Outbound forward: status="ok" resolves.
    reply = { ok: true, status: "ok" };
    await wc.receive("sl", capEv);
    assert.equal(asked.at(-1)?.method, EVENT);
    assert.deepEqual(asked.at(-1)?.event, capEv);

    // Outbound forward: status="stale" throws CapActionStale.
    reply = { ok: true, status: "stale" };
    await assert.rejects(() => wc.receive("sl", capEv), (e) => isCapActionStale(e));

    // Inbound taken on owning station via registered EVENT handler: returns { ok: true, status: "ok" | "stale" }.
    const described = describeConnect(
      { id: "sl", kind: "slack", workspace: "ws1", mode: "multi-session", slack: {}, bind: { runtime: "claude" } } as Json,
      "ws1",
      { botUserId: () => "UBOT", botName: () => "Bot", platform: () => "slack", workspace: () => "T1", cards: true, post: async () => "1.1" },
    );
    const onEvent = handlers.get(EVENT)!;
    assert.ok(onEvent);

    receiveMode = "ok";
    const ansOk = await onEvent("st-b", { method: EVENT, workspace: "ws1", connect: knownOf("sl", "st-b"), described, event: capEv }, "ws1");
    assert.deepEqual(ansOk, { ok: true, status: "ok" });

    receiveMode = "stale";
    const ansStale = await onEvent("st-b", { method: EVENT, workspace: "ws1", connect: knownOf("sl", "st-b"), described, event: capEv }, "ws1");
    assert.deepEqual(ansStale, { ok: true, status: "stale" });

    // Hub relay: when a Hub-connected chat was handed over to another station (`st-c`), `stale` must propagate back.
    movedStation = "st-c";
    reply = { ok: true, status: "stale" };
    const hubAnsStale = await onEvent(HUB_PEER, { method: EVENT, workspace: "ws1", connect: "hubconn@hub", described, event: capEv }, "ws1");
    assert.deepEqual(hubAnsStale, { ok: true, status: "stale" });
    reply = { ok: true, status: "ok" };
    const hubAnsOk = await onEvent(HUB_PEER, { method: EVENT, workspace: "ws1", connect: "hubconn@hub", described, event: capEv }, "ws1");
    assert.deepEqual(hubAnsOk, { ok: true, status: "ok" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
