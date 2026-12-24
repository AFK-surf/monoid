// FB-254: Feishu open_thread_id (omt_...) and optional message_position persisted in threads.links (zero DDL).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { answerCall, RemoteSurface } from "../src/connects/remote.ts";
import { FeishuSurface } from "../src/feishu/surface.ts";
import { FeishuThreads } from "../src/feishu/threads.ts";
import { FeishuClient } from "../src/feishu/web.ts";
import { postFrom } from "../src/sessions/messages.ts";
import { relay } from "../src/sessions/relay.ts";
import { mergeThreadLinks, pickThreadLinks, toThread } from "../src/store/rows.ts";
import { FakeFeishu } from "./feishu-fake.ts";
import { Rig } from "./hub-fakes.ts";

async function feishuRig(o: { threadMode?: boolean; directThreads?: boolean; topicGroup?: boolean } = {}) {
  const fake = await FakeFeishu.start();
  const dir = mkdtempSync(join(tmpdir(), "fstl-"));
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const threads = new FeishuThreads(join(dir, "threads.json"));
  const surface = new FeishuSurface({
    connect: "fs",
    appId: "cli_test",
    appSecret: "s",
    domain: "feishu",
    threads,
    threadMode: o.threadMode,
    directThreads: o.directThreads,
    client: new FeishuClient("cli_test", "s", "feishu", fake.base),
    clock,
  });
  fake.answer("GET /open-apis/im/v1/chats/oc_g", {
    code: 0,
    data: o.topicGroup ? { chat_mode: "topic" } : { chat_mode: "group", group_message_type: "chat" },
  });
  fake.answer("GET /open-apis/im/v1/chats/oc_topic", {
    code: 0,
    data: { chat_mode: "topic" },
  });
  const rig = new Rig();
  rig.edit((raw) => raw.connects.push({ id: "fs", kind: "feishu", feishu: { appId: "cli_test", appSecret: "s" }, bind: { runtime: "claude" } }));
  await rig.hub.shutdown();
  rig.hub = rig.newHub({ chats: (id) => (id === "fs" ? surface : undefined) });
  await surface.refreshIdentity();
  return {
    fake,
    rig,
    surface,
    close: async () => {
      await surface.stop();
      await fake.close();
      await rig.close();
      await Effect.runPromise(Scope.close(scope, Exit.void));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("FB-254: inbound regular thread-mode and topic-group messages persist openThreadId and optional messagePosition", async () => {
  const r = await feishuRig({ threadMode: true });
  try {
    // Regular group with thread_id (omt_reg_1) and numeric message_position (12)
    await r.surface.take(
      {
        header: { event_type: "im.message.receive_v1", event_id: "ev_reg_1" },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_ada" } },
          message: {
            message_id: "om_reg_pos",
            chat_id: "oc_g",
            chat_type: "group",
            root_id: "om_reg_1",
            parent_id: "om_reg_1",
            thread_id: "omt_reg_1",
            message_position: 12,
            create_time: "1700000001000",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 hi" }),
            mentions: [{ key: "@_user_1", name: "Bot", id: { open_id: "ou_bot" } }],
          },
        },
      },
      async (e) => {
        if (e.type === "message") await r.rig.accept(e.message, "fs");
      },
    );
    const regThread = r.rig.store.threadAt("feishu:fs", "oc_g", "om_reg_1");
    assert.ok(regThread, "regular thread-mode message stays keyed by root_id om_reg_1");
    assert.deepEqual(regThread.links, { openThreadId: "omt_reg_1", messagePosition: "12" });

    // Topic group with thread_id (omt_topic_1) and NO message_position (never fabricated)
    await r.surface.take(
      {
        header: { event_type: "im.message.receive_v1", event_id: "ev_topic_1" },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_ada" } },
          message: {
            message_id: "om_top_1",
            chat_id: "oc_topic",
            chat_type: "group",
            root_id: "om_top_1",
            thread_id: "omt_topic_1",
            create_time: "1700000002000",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 topic hi" }),
            mentions: [{ key: "@_user_1", name: "Bot", id: { open_id: "ou_bot" } }],
          },
        },
      },
      async (e) => {
        if (e.type === "message") await r.rig.accept(e.message, "fs");
      },
    );
    const topicThread = r.rig.store.threadAt("feishu:fs", "oc_topic", "omt_topic_1");
    assert.ok(topicThread, "topic group message keyed by omt_topic_1");
    assert.deepEqual(topicThread.links, { openThreadId: "omt_topic_1" });
  } finally {
    await r.close();
  }
});

test("FB-254: first reply creating a topic writes back data.thread_id and message_position without clobbering existing links", async () => {
  const r = await feishuRig({ threadMode: true });
  try {
    // 1. Flat inbound without omt_
    await r.surface.take(
      {
        header: { event_type: "im.message.receive_v1", event_id: "ev_flat_1" },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_ada" } },
          message: {
            message_id: "om_flat_1",
            chat_id: "oc_g",
            chat_type: "group",
            create_time: "1700000003000",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 start" }),
            mentions: [{ key: "@_user_1", name: "Bot", id: { open_id: "ou_bot" } }],
          },
        },
      },
      async (e) => {
        if (e.type === "message") await r.rig.accept(e.message, "fs");
      },
    );
    const thread = r.rig.store.threadAt("feishu:fs", "oc_g", "om_flat_1");
    assert.ok(thread, "flat thread created");
    assert.equal(thread.links, undefined);

    // 2. First reply creates topic and returns data.thread_id + message_position
    r.fake.answer("POST /open-apis/im/v1/messages/om_flat_1/reply", {
      code: 0,
      data: { message_id: "om_reply_1", thread_id: "omt_reply_1", message_position: 5 },
    });
    await postFrom(r.rig.hub, { thread, connect: "fs" }, "agent:a", "Agent", null, "first reply", [], [], true);
    const afterReply = r.rig.store.threadAt("feishu:fs", "oc_g", "om_flat_1");
    assert.deepEqual(afterReply?.links, { openThreadId: "omt_reply_1", messagePosition: "5" });

    // 3. Subsequent empty/missing inbound and Comma {web, app} merge non-destructively
    r.rig.store.setThreadLinks(thread.id, { web: "https://w.example", app: "comma://t1" });
    assert.deepEqual(r.rig.store.threadAt("feishu:fs", "oc_g", "om_flat_1")?.links, {
      web: "https://w.example",
      app: "comma://t1",
      openThreadId: "omt_reply_1",
      messagePosition: "5",
    });

    // Empty/null patch never clears existing values
    r.rig.store.setThreadLinks(thread.id, { openThreadId: "", messagePosition: "" } as any);
    r.rig.store.setThreadLinks(thread.id, null);
    assert.deepEqual(r.rig.store.threadAt("feishu:fs", "oc_g", "om_flat_1")?.links, {
      web: "https://w.example",
      app: "comma://t1",
      openThreadId: "omt_reply_1",
      messagePosition: "5",
    });

    // Feishu follow-up patch preserves Comma web/app
    r.rig.store.setThreadLinks(thread.id, { messagePosition: "9" });
    assert.deepEqual(r.rig.store.threadAt("feishu:fs", "oc_g", "om_flat_1")?.links, {
      web: "https://w.example",
      app: "comma://t1",
      openThreadId: "omt_reply_1",
      messagePosition: "9",
    });
  } finally {
    await r.close();
  }
});

test("FB-254: toThread/parseThreadLinks preserves whitelisted keys and strips unknown keys", () => {
  const row = toThread({
    id: 1,
    surface: "feishu:fs",
    channel: "oc_g",
    thread_ts: "om_1",
    title: null,
    auto_title: null,
    created_by: null,
    created_at: 1,
    home: null,
    hidden_at: null,
    hidden_by: null,
    shown_at: null,
    links: JSON.stringify({ web: "https://w", app: "comma://t", openThreadId: "omt_1", messagePosition: "0", extra: 1 }),
  });
  assert.deepEqual(row.links, { web: "https://w", app: "comma://t", openThreadId: "omt_1", messagePosition: "0" });

  const empty = toThread({
    id: 2,
    surface: "feishu:fs",
    channel: "oc_g",
    thread_ts: "om_2",
    title: null,
    auto_title: null,
    created_by: null,
    created_at: 1,
    home: null,
    hidden_at: null,
    hidden_by: null,
    shown_at: null,
    links: JSON.stringify({ openThreadId: "", messagePosition: "", extra: 1 }),
  });
  assert.equal(empty.links, undefined);
});

test("FB-254 R2 [P1-1]: flat group and flat DM never persist sub-topic omt_ or messagePosition on inbound, replyTo outbound, or begin", async () => {
  const r = await feishuRig({ threadMode: false, directThreads: false });
  try {
    await r.surface.take(
      {
        header: { event_type: "im.message.receive_v1", event_id: "ev_flat_sub_1" },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_ada" } },
          message: {
            message_id: "om_flat_start",
            chat_id: "oc_g",
            chat_type: "group",
            thread_id: "omt_sub_1",
            message_position: 8,
            create_time: "1700000010000",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 hi flat" }),
            mentions: [{ key: "@_user_1", name: "Bot", id: { open_id: "ou_bot" } }],
          },
        },
      },
      async (e) => {
        if (e.type === "message") await r.rig.accept(e.message, "fs");
      },
    );
    const flatThread = r.rig.store.threadAt("feishu:fs", "oc_g", "om_flat_start");
    assert.ok(flatThread);
    assert.equal(flatThread.links, undefined, "flat inbound must not store sub-topic links");

    r.fake.answer("POST /open-apis/im/v1/messages/om_sub_target/reply", {
      code: 0,
      data: { message_id: "om_flat_rep", thread_id: "omt_sub_2", message_position: 4 },
    });
    const out = await r.surface.postWithMeta(
      { channel: "oc_g", threadTs: "om_flat_start", replyTo: "om_sub_target" },
      "reply to sub",
      [],
    );
    assert.equal(out.ts, "om_flat_rep");
    assert.equal(out.links, undefined, "flat outbound with replyTo must not return sub-topic links");
    await postFrom(r.rig.hub, { thread: flatThread, connect: "fs" }, "agent:a", "Agent", null, "reply flat", [], [], true);
    assert.equal(r.rig.store.threadAt("feishu:fs", "oc_g", "om_flat_start")?.links, undefined, "flat thread links stay undefined");

    r.fake.answer("POST /open-apis/im/v1/messages", (seen: any) =>
      seen.body.receive_id === "ou_ada"
        ? { code: 0, data: { message_id: "om_dm_flat", chat_id: "oc_dm", thread_id: "omt_dm_sub", message_position: 1 } }
        : { code: 0, data: { message_id: "om_g_flat", thread_id: "omt_g_sub", message_position: 2 } },
    );
    const gBegun = await r.surface.begin("oc_g", "flat begin");
    assert.equal(gBegun.links, undefined, "flat group begin must not return sub-topic links");
    const dmBegun = await r.surface.begin("ou_ada", "flat dm begin");
    assert.equal(dmBegun.links, undefined, "flat DM begin must not return sub-topic links");
  } finally {
    await r.close();
  }
});

test("FB-254 R2 [P2-1]: begin in thread mode captures openThreadId and messagePosition from follow-up /reply chunk", async () => {
  const r = await feishuRig({ threadMode: true });
  try {
    r.fake.answer("POST /open-apis/im/v1/messages", { code: 0, data: { message_id: "om_b1" } });
    r.fake.answer("POST /open-apis/im/v1/messages/om_b1/reply", {
      code: 0,
      data: { message_id: "om_b2", thread_id: "omt_b_second", message_position: 2 },
    });
    const begun = await r.surface.begin("oc_g", `${"甲".repeat(6000)}\n\n乙`);
    assert.deepEqual(begun.thread, { channel: "oc_g", threadTs: "om_b1" });
    assert.deepEqual(begun.links, { openThreadId: "omt_b_second", messagePosition: "2" });

    // R3 [P2-1]: chunk 0 carries message_position without thread_id; chunk 1 supplies thread_id without message_position
    r.fake.answer("POST /open-apis/im/v1/messages", { code: 0, data: { message_id: "om_p1", message_position: 9 } });
    r.fake.answer("POST /open-apis/im/v1/messages/om_p1/reply", {
      code: 0,
      data: { message_id: "om_p2", thread_id: "omt_p2" },
    });
    const paired = await r.surface.begin("oc_g", `${"乙".repeat(6000)}\n\n丙`);
    assert.deepEqual(paired.links, { openThreadId: "omt_p2" });
  } finally {
    await r.close();
  }
});

test("FB-254 R2 [P1-2]: RemoteSurface/answerCall post+begin round-trip (new and legacy peer) and relay target/origin writeback", async () => {
  const r = await feishuRig({ threadMode: true });
  const uploads = mkdtempSync(join(tmpdir(), "fstl-up-"));
  try {
    const described: any = {
      kind: "feishu",
      workspace: "ws",
      mode: "routed",
      requireMention: true,
      bind: { runtime: "claude" },
      botUserId: "ou_bot",
      botName: "Bot",
      identity: null,
      platform: "feishu",
      team: "t1",
      cards: true,
      loginCards: false,
      mention: ["<at id=", "></at>"],
      link: null,
      has: ["begin", "places", "peopleIn"],
      beginPost: true,
    };
    const fakeLocal: any = {
      postWithMeta: async () => ({ ts: "om_peer_p1", links: { openThreadId: "  omt_peer_p1  ", messagePosition: 7, extra: 1 } }),
      post: async () => "om_peer_p1",
      begin: async () => ({ thread: { channel: "oc_topic", threadTs: "omt_peer_b1" }, ts: "om_peer_b1", joined: true, links: { openThreadId: " omt_peer_b1 ", messagePosition: "3", extra: true } }),
    };
    const handler = answerCall(() => fakeLocal, uploads);
    const known = { id: "fs", origin: "st-a" };
    const remote = new RemoteSurface("fs", known, "st-a", described, (_st, req) => handler("st-b", req, "ws"), null);
    const pRes = await remote.postWithMeta({ channel: "oc_topic", threadTs: "omt_peer_p1" }, "hi", []);
    assert.deepEqual(pRes, { ts: "om_peer_p1", links: { openThreadId: "omt_peer_p1", messagePosition: "7" } });
    const bRes = await remote.begin("oc_topic", "start");
    assert.deepEqual(bRes, { thread: { channel: "oc_topic", threadTs: "omt_peer_b1" }, ts: "om_peer_b1", joined: true, links: { openThreadId: "omt_peer_b1", messagePosition: "3" } });

    // Legacy peer returning no links stays backward compatible
    const legacy = new RemoteSurface(
      "fs",
      known,
      "st-a",
      described,
      async (_st, req) => (req.op === "post" ? { result: "om_old_p" } : { result: { thread: { channel: "oc_g", threadTs: "om_old_b" }, ts: "om_old_b" } }),
      null,
    );
    assert.deepEqual(await legacy.postWithMeta({ channel: "oc_g", threadTs: "om_old_b" }, "hi", []), { ts: "om_old_p" });
    assert.deepEqual(await legacy.begin("oc_g", "hi"), { thread: { channel: "oc_g", threadTs: "om_old_b" }, ts: "om_old_b" });

    // Relay target + origin writeback through station/src/sessions/relay.ts
    await r.surface.take(
      {
        header: { event_type: "im.message.receive_v1", event_id: "ev_relay_orig" },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_ada" } },
          message: {
            message_id: "om_orig_1",
            chat_id: "oc_g",
            chat_type: "group",
            create_time: "1700000020000",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 relay me" }),
            mentions: [{ key: "@_user_1", name: "Bot", id: { open_id: "ou_bot" } }],
          },
        },
      },
      async (e) => {
        if (e.type === "message") await r.rig.accept(e.message, "fs");
      },
    );
    const origin = r.rig.store.threadAt("feishu:fs", "oc_g", "om_orig_1")!;
    assert.equal(origin.links, undefined);
    r.fake.answer("GET /open-apis/im/v1/chats", { code: 0, data: { items: [{ chat_id: "oc_topic", name: "Topic" }], has_more: false } });
    r.fake.answer("POST /open-apis/im/v1/messages", { code: 0, data: { message_id: "om_tgt_1", thread_id: "omt_tgt_1", message_position: 1 } });
    r.fake.answer("POST /open-apis/im/v1/messages/om_orig_1/reply", { code: 0, data: { message_id: "om_orig_notice", thread_id: "omt_orig_1", message_position: 6 } });
    const relayed = await relay(r.rig.hub, origin, { name: "Ada", email: "ada@example.com" }, { connect: "fs", channel: "oc_topic" }, "please check");
    const target = r.rig.store.threadAt("feishu:fs", "oc_topic", "omt_tgt_1")!;
    assert.equal(target.id, relayed.thread);
    assert.deepEqual(target.links, { openThreadId: "omt_tgt_1", messagePosition: "1" });
    assert.deepEqual(r.rig.store.threadAt("feishu:fs", "oc_g", "om_orig_1")?.links, { openThreadId: "omt_orig_1", messagePosition: "6" });
  } finally {
    await r.close();
    rmSync(uploads, { recursive: true, force: true });
  }
});

test("FB-254 R2 [P2-2/P2-3]: mergeThreadLinks clears stale messagePosition on openThreadId change and canonicalizes trim/numeric inputs", () => {
  assert.deepEqual(pickThreadLinks({ openThreadId: "  omt_trim  ", messagePosition: 12, extra: 1 }), { openThreadId: "omt_trim", messagePosition: "12" });
  assert.equal(pickThreadLinks({ openThreadId: "   ", messagePosition: -1 }), null);
  assert.equal(pickThreadLinks({ messagePosition: 1.5 } as any), null);

  const prev = JSON.stringify({ web: "https://w.example", openThreadId: "omt_1", messagePosition: "5" });
  // Changing openThreadId without messagePosition drops stale "5"
  assert.deepEqual(JSON.parse(mergeThreadLinks(prev, { openThreadId: "  omt_2  " })!), { web: "https://w.example", openThreadId: "omt_2" });
  // Same openThreadId preserves existing messagePosition
  assert.deepEqual(JSON.parse(mergeThreadLinks(prev, { openThreadId: "omt_1" })!), { web: "https://w.example", openThreadId: "omt_1", messagePosition: "5" });
  // New openThreadId with numeric messagePosition sets normalized string
  assert.deepEqual(JSON.parse(mergeThreadLinks(prev, { openThreadId: "omt_2", messagePosition: 8 } as any)!), { web: "https://w.example", openThreadId: "omt_2", messagePosition: "8" });
  // Blank/invalid patch never clears valid existing values
  assert.deepEqual(JSON.parse(mergeThreadLinks(prev, { openThreadId: "   ", messagePosition: -1 } as any)!), { web: "https://w.example", openThreadId: "omt_1", messagePosition: "5" });
});
