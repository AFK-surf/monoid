import assert from "node:assert/strict";
import { test } from "node:test";
import { holdLanguage } from "../src/i18n.ts";
import { set as setPrefs } from "../src/prefs.ts";
import { parseTopic } from "../src/protocol.ts";
import { rowState } from "../src/present.ts";
import { chatsCard, usageCard } from "../src/views/rail-cards.ts";
import { usageView, type Source } from "../src/views/usage.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;
const agent = (running: boolean): J => ({ key: "a", runtime: "claude", model: "claude-opus-5-5", process: running ? "running" : "cold", pending: 0 });
// A row as the chats' list holds it (views.ts #chats): its `state` said of its agents, made or not; the card is given
// how many of them run.
const row = (...agents: J[]): J => ({ agents, state: rowState(agents) });
const on = (d: number, h: number) => Date.UTC(2026, 9, d, h);
const figures = (card: J) => card.stats.map((s: J) => [s.value, s.label, s.tone ?? ""]);

test("对话's card: how many chats are at work, then those waiting for the viewer, gone wrong, unread, archived today", () => {
  const rows = [row(agent(true)), row(agent(false), agent(true)), row(agent(false))];
  const card = chatsCard(rows.filter((r) => r.state === "run").length, { wait: 2, alert: 1, unread: 3 }, [on(26, 1), on(26, 9), on(25, 20)], on(26, 12), 0);
  assert.equal(card.head, "2 个对话正在运行");
  assert.deepEqual(figures(card), [["2", "等你处理", "amber"], ["1", "出错", "red"], ["3", "未读", ""], ["2", "今天归档", ""]]);
  // each opens the chats it counts: 待处理 lists the first three, the archive those archived
  assert.deepEqual(card.stats.map((s: J) => s.go), ["attention", "attention", "attention", "archive"]);
  // none at work, none wanting anything: said so, nothing coloured
  const quiet = chatsCard([row(agent(false))].filter((r) => r.state === "run").length, null, [], on(26, 12), 0);
  assert.equal(quiet.head, "暂无对话在运行");
  assert.deepEqual(quiet.stats.map((s: J) => s.tone ?? ""), ["", "", "", ""]);
});

test("用量's card: the last 7 days' cost, today's and the input tokens, a bar a day, the models that cost most, 分享卡片", () => {
  const tile = (label: string, value: string) => ({ label, value, sub: "" });
  const model = (title: string, costText: string, shareText: string) => ({ title, costText, shareText });
  const usage = {
    empty: false,
    tiles: [tile("折合费用", "$12"), tile("模型调用", "300 次"), tile("输入 token", "1.2M"), tile("输出 token", "40k")],
    daily: [
      { label: "10/25", cost: 4, costText: "$4", today: false },
      { label: "10/26", cost: 8, costText: "$8", today: true },
    ],
    lists: [{ key: "people", items: [] }, { key: "models", items: [model("Opus 5.5", "$9", "75%"), model("GPT-6", "$2", "17%"), model("Sonnet 5", "$1", "8%"), model("Haiku", "$0", "0%")] }],
  };
  const card = usageCard(usage);
  assert.equal(card.head, "近 7 天折合 $12");
  assert.deepEqual(figures(card), [["$8", "今天", ""], ["1.2M", "输入 token", ""]]);
  assert.deepEqual(card.rows.map((r: J) => [r.name, r.value]), [["Opus 5.5", "$9 · 75%"], ["GPT-6", "$2 · 17%"], ["Sonnet 5", "$1 · 8%"]]);
  assert.deepEqual(card.days, [{ label: "10/25", share: 0.5, today: false }, { label: "10/26", share: 1, today: true }]);
  assert.equal(card.share, true);
  const mineCard = usageCard(usage, true);
  assert.equal(mineCard.head, "个人近 7 天折合 $12");
  // nothing spent: said so, nothing to share
  assert.deepEqual(usageCard({ empty: true }), { head: "近 7 天没有用量", stats: [], rows: [] });
  assert.deepEqual(usageCard({ empty: true }, true), { head: "个人近 7 天没有用量", stats: [], rows: [] });
  const waiting = usageCard({ empty: true, detailsPreparing: true }, true);
  assert.notEqual(waiting.head, "个人近 7 天没有用量");
  assert.deepEqual([waiting.stats, waiting.rows, waiting.share], [[], [], undefined]);
});

test("用量's card switched to mine counts only the viewer's own calls across stations and Slack refs", () => {
  const now = Date.UTC(2026, 9, 26, 12);
  const sources: Source[] = [
    {
      address: "ws/s1",
      name: "s1",
      online: true,
      value: {
        ok: {
          since: 0,
          reading: false,
          rows: [
            { day: "2026-10-26", session: "chat:c-1", thread: 1, person: "alice@cue.surf", profile: "p1", runtime: "claude", model: "claude-opus-5-5", calls: 4, input: 100, cacheRead: 400, cacheWrite: 0, output: 50, cost: 10 },
            { day: "2026-10-25", session: "chat:c-2", thread: 2, person: "slack:c1:U_ALICE", profile: "p1", runtime: "agy", model: "gemini-4-neon", calls: 2, input: 200, cacheRead: 300, cacheWrite: 0, output: 40, cost: 6 },
            { day: "2026-10-26", session: "chat:c-3", thread: 3, person: "bob@cue.surf", profile: "p1", runtime: "claude", model: "claude-opus-5-5", calls: 10, input: 1000, cacheRead: 4000, cacheWrite: 0, output: 200, cost: 50 },
          ],
          threads: {
            "1": { title: "A1", surface: "ember", home: "chat:c-1", archived: false },
            "2": { title: "A2", surface: "slack:T1", home: "chat:c-2", archived: false },
            "3": { title: "B1", surface: "ember", home: "chat:c-3", archived: false },
          },
          people: {
            "alice@cue.surf": { id: "alice@cue.surf", name: "Alice", email: "alice@cue.surf", via: "cloud" },
            "slack:c1:U_ALICE": { id: "slack:c1:U_ALICE", name: "Alice", email: "alice@cue.surf", via: "slack" },
            "bob@cue.surf": { id: "bob@cue.surf", name: "Bob", email: "bob@cue.surf", via: "cloud" },
          },
          profiles: { p1: { name: "Team", runtime: "claude" } },
        },
      },
    },
  ];
  const members = [
    { email: "alice@cue.surf", name: "Alice" },
    { email: "bob@cue.surf", name: "Bob" },
  ];
  const me = { id: "alice@cue.surf", email: "alice@cue.surf" };
  const whole = usageCard(usageView(sources, 7, now, 0, me, members), false);
  assert.equal(whole.head, "近 7 天折合 $66.00");
  assert.deepEqual(figures(whole), [["$60.00", "今天", ""], ["6,000", "输入 token", ""]]);

  const mine = usageCard(usageView(sources, 7, now, 0, me, members, { mine: true }), true);
  assert.equal(mine.head, "个人近 7 天折合 $16.00");
  assert.deepEqual(figures(mine), [["$10.00", "今天", ""], ["1,000", "输入 token", ""]]);
  assert.deepEqual(mine.rows, [
    { name: "Opus 5.5", value: "$10.00 · 63%" },
    { name: "Gemini 4 Neon", value: "$6.00 · 38%" },
  ]);

  const noneMine = usageCard(usageView(sources, 7, now, 0, { id: "carol@cue.surf", email: "carol@cue.surf" }, members, { mine: true }), true);
  assert.deepEqual(noneMine, { head: "个人近 7 天没有用量", stats: [], rows: [] });

  assert.deepEqual(parseTopic({ topic: "railCard", scope: "ws", place: "usage", mine: false }), { topic: "railCard", scope: "ws", place: "usage" });
  assert.deepEqual(parseTopic({ topic: "railCard", scope: "ws", place: "usage", mine: true }), { topic: "railCard", scope: "ws", place: "usage", mine: true });

  const held: Record<string, unknown> = {};
  const fakeData: J = {
    get: () => held.device,
    set: (_k: unknown, v: unknown) => { held.device = v; },
  };
  setPrefs(fakeData, { railUsage: "mine" }, false, 1);
  assert.equal((held.device as J).railUsage, "mine");
  assert.throws(() => setPrefs(fakeData, { railUsage: "workspace" }, false, 2));
  setPrefs(fakeData, { railUsage: null }, false, 3);
  assert.equal((held.device as J).railUsage, undefined);
});
