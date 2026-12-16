import assert from "node:assert/strict";
import { test } from "node:test";
import { PREVIOUS_FAILURE_NOTICE, Store } from "../src/store/store.ts";
import { Rig, message, reply, settle, testClock } from "./hub-fakes.ts";

test("shared thread chatter and three refill retries produce one quota notice and one changed failure", async () => {
  const time = testClock();
  const rig = new Rig({ clock: time.clock });
  try {
    const root = message();
    await rig.accept(root);
    await settle();
    const key = rig.claude.last().options.route;
    const tid = rig.thread(root.channel, root.threadTs).id;
    const prompts = () => rig.claude.sessions.flatMap((s) => s.prompts).length;
    const spent = { kind: "failed", reason: "rate_limit", message: "usage limit reached" } as const;
    const hour = 3_600_000;
    rig.hub.accounts.setHealth(() => ({}));
    rig.claude.last().end(spent);
    await settle();
    const first = rig.store.lastTurn(key)!.about;
    assert.ok(first && first.seq > 0);
    let seq = 0;
    const incoming = async (text: string, bot = false) => {
      await rig.accept(reply(root, `2000.${++seq}`, text, { user: bot ? "UOTHERBOT" : "U2", fromBot: bot }));
      await settle();
    };
    await incoming(":吃瓜:");
    await incoming("<@UOTHERBOT> 你来");
    await incoming("view session\u2063", true);
    await incoming("working on it", true);
    let entries = rig.store.entriesBefore(tid, null, 32);
    assert.equal(entries.filter((e) => e.text === "view session\u2063").length, 0);
    assert.deepEqual(entries.filter((e) => e.n > first.seq).map((e) => e.text), [":吃瓜:", "<@UOTHERBOT> 你来", "working on it"]);
    assert.equal(entries.find((e) => e.text === "working on it")?.fromBot, true);
    for (const entry of entries.filter((e) => e.n > first.seq)) {
      assert.equal(rig.store.wasDelivered(tid, entry.n, key), false);
    }
    assert.equal(prompts(), 1);
    for (let i = 0; i < 3; i++) {
      await time.adjust(24 * hour);
      await settle();
      assert.equal(prompts(), i + 2);
      rig.claude.last().end(spent);
      await settle();
      assert.deepEqual(rig.store.lastTurn(key)!.about, first);
    }
    await rig.hub.retryFailed(key, tid, first.seq);
    await settle();
    const expired = { kind: "failed", reason: "other", message: "the host's login has expired" } as const;
    rig.claude.last().end(expired);
    await settle();
    await incoming("still working", true);
    assert.equal(prompts(), 5);
    entries = rig.store.entriesBefore(tid, null, 32);
    const notices = entries.filter((e) => e.authorKind === "station");
    assert.deepEqual(notices.map((e) => e.noticeCode?.key), ["station.notice.rateLimit", "station.notice.failedWhy"]);
    assert.equal(rig.chat.texts().filter((s) => s.includes("额度已用完")).length, 1);
    assert.equal(rig.chat.texts().filter((s) => s.includes("the host's login has expired")).length, 1);
    const loginNotice = rig.store.lastTurn(key)!.about!;
    await rig.hub.retryFailed(key, tid, loginNotice.seq);
    await settle();
    assert.equal(prompts(), 6);
    rig.claude.last().end(expired);
    await settle();
    assert.deepEqual(rig.store.lastTurn(key)!.about, loginNotice);
    assert.equal(rig.chat.texts().filter((s) => s.includes("the host's login has expired")).length, 1);
    await incoming("try again");
    assert.equal(prompts(), 7);
    rig.claude.last().end(spent);
    await settle();
    await incoming("-stop");
    const stop = rig.store.messageNumberAt(tid, `2000.${seq}`)!;
    assert.ok(stop > loginNotice.seq);
    assert.equal(rig.store.wasDelivered(tid, stop, key), true, "the thread command reached the waiting session");
  } finally {
    await rig.close();
  }
});

test("a single-session connect without required mentions wakes for a person after a quota failure", async () => {
  const rig = new Rig({ teamRequireMention: false, clock: testClock().clock });
  try {
    const root = message();
    await rig.accept(root, "team");
    await settle();
    const prompts = () => rig.claude.sessions.flatMap((s) => s.prompts);
    rig.claude.last().end({ kind: "failed", reason: "rate_limit", message: "usage limit reached" });
    await settle();
    await rig.accept(reply(root, "2000.1", "bot reply", { fromBot: true, user: "UOTHERBOT" }), "team");
    await settle();
    assert.equal(prompts().length, 1);
    await rig.accept(reply(root, "2000.2", "please retry"), "team");
    await settle();
    assert.equal(prompts().length, 2);
    assert.match(prompts()[1]!, /please retry/);
  } finally {
    await rig.close();
  }
});

test("finding the previous failure uses the session turn index and the entry primary key", () => {
  const store = Store.open(":memory:");
  try {
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${PREVIOUS_FAILURE_NOTICE}`).all("session", "turn", 1)
      .map((row) => row.detail).join("\n");
    assert.match(plan, /SEARCH turns USING INDEX turns_by_session /);
    assert.match(plan, /SEARCH e USING (?:INDEX .*|PRIMARY KEY) \(thread=\? AND n=\?\)/);
    assert.doesNotMatch(plan, /TEMP B-TREE|SCAN (turns|e)\b/);
  } finally {
    store.close();
  }
});
