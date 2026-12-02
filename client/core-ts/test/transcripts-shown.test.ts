// An agent's history (its transcript, GET /sessions/:key/timeline) is never brought onto the device by itself: not as a
// station is read or its stream goes on, not as its summary says it went further, not as a chat of its agent opens.
// It is read while something shows it (its history page, its agent's card, a chat that shows what it said in Slack
// from it), and what was read of it stays. The station's stream tells the live events of the sessions shown alone
// (`spare=1`, `open=<key>`), but while a station's rates are shown. A chat said in long ago with nothing unread is
// not brought by itself either (sync.ts AUTO_SYNC_WINDOW_MS): what is held of it stays, and it is read as it opens.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Core } from "../src/core.ts";
import { AUTO_SYNC_WINDOW_MS } from "../src/station/sync.ts";
import { transcriptOf } from "../src/station/channel-kinds.ts";
import { HostWire } from "../src/station/wire.ts";
import type { FakeHost } from "../src/testing.ts";
import { apply, subscribe, v } from "./helpers.ts";
import { base, entries, session, started, stationHost, stationReplies, status, threadView } from "./station-fixture.ts";

const S = "ws/st";
// deno-lint-ignore no-explicit-any
type J = any;

function threeSessions() {
  const b = base();
  const s1 = { ...session("k1"), transcriptLength: 1 };
  const s2 = { ...session("k2"), transcriptLength: 1 };
  const s3 = { ...session("k3"), transcriptLength: 1 };
  b["GET /sessions"] = [s1, s2, s3];
  b["GET /sessions/k1"] = { session: s1, threads: [], turns: [], jobs: [] };
  b["GET /sessions/k2"] = { session: s2, threads: [], turns: [], jobs: [] };
  b["GET /sessions/k3"] = { session: s3, threads: [], turns: [], jobs: [] };
  for (const k of ["k1", "k2", "k3"]) b[`GET /sessions/${k}/timeline?before=1000000000000000&limit=200&brief=1`] = { start: 0, end: 1, entries: [{ kind: "step", text: `${k}-0` }] };
  return b;
}

/// Every transcript read asked of the station, alone or in a batch, as its path.
const timelines = (host: FakeHost): string[] =>
  host.requests.flatMap((r) => {
    const path = r.url.replace("https://stillfail.test/admin/api", "");
    if (r.method === "POST" && path === "/batch") return (JSON.parse(new TextDecoder().decode(r.body!)).gets as string[]).filter((g) => g.includes("/timeline"));
    return path.includes("/timeline") ? [path] : [];
  });
const streamOf = (s: { streams: { path: string; closed?: boolean }[] }) => s.streams.filter((x) => !x.closed).at(-1)!.path;

test("no_transcript_is_read_as_a_station_is_read_its_sessions_change_or_a_chat_of_its_agent_opens", async () => {
  const s = await started(threeSessions(), 0, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
  });
  const ui = s.core.connect();
  const values = new Map();
  try {
    await s.host.time.pass(2_000, 40);
    // Read whole as its stream opened (the lists, every chat's messages, every agent's detail): no transcript, and
    // its stream names no session to follow.
    assert.deepEqual(timelines(s.host), []);
    assert.ok(streamOf(s).endsWith("&spare=1"), streamOf(s));
    // What its stream tells of a session not shown is not taken; its summary saying it went further reads nothing.
    s.push("live", { key: "k2", type: "timeline", start: 1, entries: [{ kind: "step", text: "k2-dropped" }] });
    s.push("session", { ...session("k2"), transcriptLength: 3 });
    s.push("session", { ...session("k3"), transcriptLength: 3, process: "running" });
    await s.host.time.pass(2_000, 40);
    assert.equal(s.core.inner.data.logSpan("transcript", S, "k2"), null);
    // A still.fail chat of an agent never in Slack, Feishu, Comma or a group opens with its messages alone.
    subscribe(s.core, ui, 1, { topic: "chat", station: S, thread: 7, session: null });
    await s.host.time.pass(2_000, 40);
    apply(s.host, values);
    assert.equal(v(values, 1).messages.length, 3);
    assert.deepEqual(timelines(s.host), []);
    assert.ok(streamOf(s).endsWith("&spare=1"), streamOf(s));
    // A station's rates shown: its stream follows every session (they are every session's), and nothing more is read.
    subscribe(s.core, ui, 2, { topic: "stationRates", station: S });
    await s.host.time.pass(500, 10);
    assert.ok(!streamOf(s).includes("spare=1"), streamOf(s));
    s.core.receive(ui, { kind: "unsubscribe", id: 2, unsubscribe: true });
    await s.host.time.pass(500, 10);
    assert.ok(streamOf(s).includes("spare=1"), streamOf(s));
    assert.deepEqual(timelines(s.host), []);
  } finally {
    s.core.close();
  }
});

test("a_history_shown_is_read_and_kept_and_no_longer_read_once_closed_then_reopened_from_what_is_kept_and_what_came_since", async () => {
  const answers = threeSessions();
  let end = 3;
  const step = (i: number) => ({ kind: "step", text: `k2-${i}` });
  const s = await started(answers, 0, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
    stationReplies(f.host, (req) => {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/sessions/k2/timeline")) return undefined;
      const after = url.searchParams.get("after");
      const from = after !== null ? Number(after) + 1 : 0;
      return { start: from, end, entries: Array.from({ length: end - from }, (_, i) => step(from + i)) };
    });
  });
  const ui = s.core.connect();
  const k2 = { topic: "history", station: S, key: "k2" };
  const held = () => s.core.inner.data.logCount("transcript", S, "k2", 0, 100);
  try {
    await s.host.time.pass(500, 10);
    // Shown: read at once, its live events followed.
    subscribe(s.core, ui, 1, k2);
    await s.host.time.pass(500, 10);
    assert.equal(held(), 3);
    assert.ok(streamOf(s).includes("spare=1&open=k2"), streamOf(s));
    // Closed: at once (not once the page is let go of, EVICT_AFTER_MS), what its stream or summary says of it reads
    // nothing, and what was read stays.
    s.core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
    await s.host.time.pass(500, 10);
    assert.ok(!streamOf(s).includes("open=k2"), streamOf(s));
    const asked = timelines(s.host).length;
    end = 5;
    s.push("session", { ...session("k2"), transcriptLength: 5 });
    await s.host.time.pass(2_000, 40);
    assert.equal(timelines(s.host).length, asked, JSON.stringify(timelines(s.host).slice(asked)));
    assert.equal(held(), 3, "what was read stays on the device");
    // Shown again: what is held at once, and only what came since is read.
    subscribe(s.core, ui, 2, k2);
    await s.host.time.pass(500, 10);
    assert.deepEqual(timelines(s.host).slice(asked), ["/sessions/k2/timeline?after=2&before=1000000000000000&limit=200&brief=1"]);
    assert.equal(held(), 5);
    assert.ok(streamOf(s).includes("spare=1&open=k2"), streamOf(s));
  } finally {
    s.core.close();
  }
});

test("an_agents_card_asks_its_latest_page_once_however_far_what_is_held_is_behind_and_its_history_then_fills_what_is_between", async () => {
  const answers = threeSessions();
  const far = { ...session("k2"), transcriptLength: 5001 };
  answers["GET /sessions"] = [far];
  answers["GET /sessions/k2"] = { session: far, threads: [], turns: [], jobs: [] };
  const step = (i: number) => ({ kind: "step", text: `k2-${i}` });
  const s = await started(answers, 0, undefined, (f) => {
    stationReplies(f.host, (req) => {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/sessions/k2/timeline")) return undefined;
      const q = (k: string) => url.searchParams.get(k);
      const end = Math.min(Number(q("before") ?? 5001), 5001);
      // (a stretch asked whole `from`..`to`; else what comes after `after`, or the page before `before`)
      const from = q("from") !== null ? Number(q("from")) : q("after") !== null ? Number(q("after")) + 1 : Math.max(0, end - 200);
      const to = q("to") !== null ? Number(q("to")) + 1 : q("after") !== null ? Math.min(from + 200, end) : end;
      return { start: from, end: 5001, entries: Array.from({ length: Math.max(0, to - from) }, (_, i) => step(from + i)) };
    });
  });
  const ui = s.core.connect();
  try {
    await s.host.time.pass(500, 10);
    // What a history once read: its first 101 steps.
    s.core.inner.data.putItems("transcript", S, "k2", Array.from({ length: 101 }, (_, i) => [i, step(i)] as [number, unknown]));
    const asked = timelines(s.host).length;
    // Its card: its latest page alone, nothing between.
    subscribe(s.core, ui, 1, { topic: "agentCard", station: S, key: "k2" });
    await s.host.time.pass(2_000, 40);
    assert.deepEqual(timelines(s.host).slice(asked), ["/sessions/k2/timeline?before=1000000000000000&limit=200&brief=1"]);
    // Its history: what is between is brought.
    subscribe(s.core, ui, 2, { topic: "history", station: S, key: "k2" });
    await s.host.time.pass(5_000, 200);
    assert.ok(timelines(s.host).length > asked + 1);
    assert.equal(s.core.inner.data.logCount("transcript", S, "k2", 0, 5000), 5001);
  } finally {
    s.core.close();
  }
});

test("a_session_said_at_work_is_what_a_message_sent_to_it_waited_for_though_its_live_events_are_not_told", async () => {
  const s = await started(threeSessions());
  const live: string[] = [];
  s.core.inner.sendTrace.onLive = (_station: string, session: string) => void live.push(session);
  try {
    await s.host.time.pass(500, 10);
    s.push("session", { ...session("k2"), process: "warm" });
    await s.host.time.pass(500, 10);
    assert.deepEqual(live, []);
    s.push("session", { ...session("k2"), process: "running", running: true });
    await s.host.time.pass(500, 10);
    assert.deepEqual(live, ["k2"]);
  } finally {
    s.core.close();
  }
});

test("a_chat_of_an_agent_in_slack_reads_its_history_and_one_never_there_does_not", async () => {
  const answers = threeSessions();
  // k1's chat 7; k2 is also in a Slack thread, which shows what it said there in its own still.fail chat 8.
  const slack = { ...threadView(9, 1), surface: "slack:T1", channel: "C1", threadTs: "100.0", sessions: [{ thread: 9, session: "k2", connect: "slack1", joinedAt: 1 }] };
  const chat8 = { ...threadView(8, 2), sessions: [{ thread: 8, session: "k2", connect: "ember", joinedAt: 1 }] };
  answers["GET /threads"] = [threadView(7, 3), chat8, slack];
  answers["GET /threads/8/entries?limit=50"] = { last: 2, entries: entries(1, 2).map((e) => ({ ...e, thread: 8 })) };
  answers["GET /threads/9/entries?limit=50"] = { last: 1, entries: entries(1, 1).map((e) => ({ ...e, thread: 9 })) };
  answers["GET /sessions/k2"] = { session: { ...session("k2"), transcriptLength: 1 }, threadIds: [8, 9], turns: [], jobs: [] };
  const s = await started(answers);
  const ui = s.core.connect();
  try {
    await s.host.time.pass(2_000, 40);
    assert.deepEqual(timelines(s.host), []);
    // k1's chat: k1 was never elsewhere.
    subscribe(s.core, ui, 1, { topic: "chat", station: S, thread: 7, session: null });
    await s.host.time.pass(2_000, 40);
    assert.deepEqual(timelines(s.host), []);
    // k2's chat: its history is read for what it said in Slack (views.ts `#heardElsewhere`).
    subscribe(s.core, ui, 2, { topic: "chat", station: S, thread: 8, session: null });
    await s.host.time.pass(2_000, 40);
    assert.deepEqual(timelines(s.host), ["/sessions/k2/timeline?before=1000000000000000&limit=200&brief=1"]);
    assert.ok(streamOf(s).includes("open=k2"), streamOf(s));
  } finally {
    s.core.close();
  }
});

test("a_slack_agents_page_reads_its_own_history_alone", async () => {
  const answers = base();
  const others = Array.from({ length: 20 }, (_, i) => `o${i}`);
  answers["GET /sessions"] = [...others.map((k) => ({ ...session(k), lastActiveAt: 1000 })), session("k1")];
  for (const k of others) answers[`GET /sessions/${k}`] = { session: session(k), threads: [], turns: [], jobs: [] };
  answers["GET /threads"] = [];
  answers["GET /chats?shared=1"] = [];
  const prompt = `<message via="slack" connect="c1" you="Bot (<@UB>)" thread="C1/100.0" from="Ann (U1)" ts="100.0">\nhello there\n</message>`;
  answers["GET /sessions/k1/timeline?before=1000000000000000&limit=200&brief=1"] = { start: 0, end: 1, entries: [{ at: "2026-11-11T08:00:00.000Z", kind: "user", text: prompt }] };
  const s = await started(answers);
  try {
    const ui = s.core.connect();
    const values = new Map();
    subscribe(s.core, ui, 2, { topic: "chat", station: S, session: "k1" });
    await s.host.time.pass(2_000, 40);
    apply(s.host, values);
    assert.deepEqual(v(values, 2)?.elsewhere?.map((e: J) => e.text), ["hello there"]);
    assert.deepEqual(timelines(s.host), ["/sessions/k1/timeline?before=1000000000000000&limit=200&brief=1"], "none of the other agents' histories");
  } finally {
    s.core.close();
  }
});

/// A station whose times are now's: one chat said in lately, one long ago with something unread, one long ago read.
async function stationOfDays() {
  const answers: J = base();
  const s = stationHost(answers);
  const now = s.host.nowMs();
  const DAY = 86_400_000;
  const at = (id: number, days: number, unread = 0) => {
    const t = threadView(id, 2, 2 - unread, unread);
    return { ...t, createdAt: now - days * DAY, lastMessage: { ...t.lastMessage, createdAt: now - days * DAY } };
  };
  const lately = { ...session("k1"), lastActiveAt: now - DAY };
  const old = { ...session("k2"), lastActiveAt: now - 40 * DAY };
  Object.assign(answers, {
    "GET /sessions": [lately, old],
    "GET /sessions/k1": { session: lately, threads: [], turns: [], jobs: [] },
    "GET /sessions/k2": { session: old, threads: [], turns: [], jobs: [] },
    "GET /threads": [at(1, 1), at(2, 30, 1), at(3, 30)],
  });
  for (const id of [1, 2, 3]) answers[`GET /threads/${id}/entries?limit=50`] = { last: 2, entries: entries(1, 2).map((e) => ({ ...e, thread: id })) };
  const core = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => new HostWire(s.host) });
  await s.host.time.pass(2_000, 40);
  return { ...s, core };
}

test("the_sync_brings_by_itself_the_chats_said_in_lately_and_those_with_something_unread_their_messages_before_any_agents_detail", async () => {
  assert.equal(AUTO_SYNC_WINDOW_MS, 14 * 86_400_000);
  const s = await stationOfDays();
  try {
    const gets = s.host.requests.filter((r) => r.method === "POST" && r.url.endsWith("/admin/api/batch")).flatMap((r) => JSON.parse(new TextDecoder().decode(r.body!)).gets as string[]);
    // Chat 1 (said in yesterday) and chat 2 (unread, a month ago), then k1's detail (at work yesterday); not chat 3
    // (read, a month ago) nor k2's (at rest for 40 days).
    assert.deepEqual(gets, ["/threads/1/entries?limit=50", "/threads/2/entries?limit=50", "/sessions/k1?turns=0&jobs=now"]);
    const data = s.core.inner.data;
    assert.deepEqual([1, 2, 3].map((id) => data.logNumbers("entry", S, String(id)).length), [2, 2, 0]);
    // Caught up: nothing is said to be still to come for the chat not brought.
    assert.equal(s.core.inner.stations.link(S)?.catching ?? null, null);
    assert.deepEqual(data.threadsBehind(S, s.core.inner.stations.autoSince()), []);
    // Chat 3 opened: read then, whole, and kept; its agent's detail too.
    const ui = s.core.connect();
    subscribe(s.core, ui, 1, { topic: "thread", station: S, thread: 3 });
    subscribe(s.core, ui, 2, { topic: "session", station: S, key: "k2" });
    await s.host.time.pass(2_000, 40);
    assert.deepEqual(data.logNumbers("entry", S, "3"), [1, 2]);
    assert.ok(data.get({ topic: "session", station: S, key: "k2" }) !== undefined);
  } finally {
    s.core.close();
  }
});

for (const [name, keep, replacement] of [
  ["replaces two items without changing the length", 1, ["new middle", "new last"]],
  ["cuts the last item", 2, []],
  ["cuts the whole transcript", 0, []],
] as const) {
  test(`opening a history after the station ${name} while it was not shown`, async () => {
    const original = ["first", "old middle", "old last"];
    const steps = (texts: readonly string[]) => texts.map((text) => ({ kind: "step", text }));
    let timeline = steps(original);
    let reads = 0;
    const s = await started(threeSessions(), 0, undefined, (f) => {
      f.gate.marks = true;
      f.gate.resumes = true;
      stationReplies(f.host, (req) => {
        const url = new URL(req.url);
        if (!url.pathname.endsWith("/sessions/k2/timeline")) return undefined;
        reads++;
        const after = url.searchParams.get("after");
        const from = after !== null ? Number(after) + 1 : Number(url.searchParams.get("from") ?? 0);
        return { start: from, end: timeline.length, entries: timeline.slice(from) };
      });
    });
    const ui = s.core.connect();
    const held = () => [...s.core.inner.data.logRange("transcript", S, "k2", 0, 2).values()];
    try {
      // Its history shown: read, and kept.
      subscribe(s.core, ui, 3, { topic: "history", station: S, key: "k2" });
      await s.host.time.pass(500, 10);
      assert.deepEqual(held(), steps(original));
      s.core.inner.data.raiseTranscript(S, "k2", original.length);
      const pending = s.core.inner.stations.channels.batched(transcriptOf(S, "k2"));
      assert.ok(pending);
      assert.match(pending.path, /after=2/);
      // Its history no longer shown (its card let go): what the station tells of it is not taken.
      s.core.receive(ui, { kind: "unsubscribe", id: 3, unsubscribe: true });
      await s.host.time.pass(500, 10);
      const before = reads;
      timeline = steps([...original.slice(0, keep), ...replacement]);
      s.push("live", { key: "k2", type: "timeline", start: keep, entries: steps(replacement) });
      await s.host.time.pass(500, 10);
      assert.equal(reads, before, "spared transcripts do not make a network request");
      const cached = held();
      assert.deepEqual(cached, steps(original.slice(0, cached.length)), "new items wait until open");
      subscribe(s.core, ui, 2, { topic: "history", station: S, key: "k2" });
      await s.host.time.pass(2_000, 40);
      assert.deepEqual(held(), timeline);
      pending.took({ _tag: "Success", success: { start: 3, end: 4, entries: steps(["outdated reply"]) } });
      assert.deepEqual([...s.core.inner.data.logRange("transcript", S, "k2", 0, 3).values()], timeline);
    } finally {
      s.core.close();
    }
  });
}

// A session's steps keep coming while its transcript is not taken here (spared on cellular while its stream follows
// every session, as with stationRates in use; or let go for room). What is held stays where it was, so the steps that
// ended were never let go: its history, opened, showed a column of 正在思考… under 已到会话开头 and none of its entries.
test("steps_ended_while_a_transcript_is_not_taken_are_let_go_and_its_history_shows_them_only_once_it_holds_where_they_go_on_from", async () => {
  const answers = threeSessions();
  let reads = 0;
  let answering = false;
  const s = await started(answers, 0, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
    stationReplies(f.host, (req) => {
      const path = req.url.replace("https://stillfail.test/admin/api", "");
      if (!path.startsWith("/sessions/k2/timeline")) return undefined;
      // Its reads fail till it answers: it is read again while shown.
      reads++;
      if (!answering) return status(502, { error: "坏了" });
      return { start: 0, end: 22, entries: Array.from({ length: 22 }, (_, i) => ({ kind: "step", text: `k2-${i}` })) };
    });
  });
  const ui = s.core.connect();
  const k2 = { topic: "live", station: S, key: "k2" };
  const view = () => s.core.inner.stations.link(S)?.lives.get("k2");
  const live = () => (s.core.inner.stationTopics.compute(k2) as any).ok;
  try {
    await s.host.time.pass(500, 10);
    // stationRates: its stream follows every session, k2's steps too, while k2's transcript is spared.
    subscribe(s.core, ui, 12, { topic: "stationRates", station: S });
    await s.host.time.pass(500, 10);
    assert.ok(!s.streams.at(-1)!.path.includes("spare=1"), s.streams.at(-1)!.path);
    const push = (m: unknown) => s.push("live", { key: "k2", ...(m as object) });
    push({ type: "timeline", start: 1, entries: [], usage: {} });
    push({ type: "steps", steps: [], phase: null });
    // Ten model calls, each thinking and then a call, as the station tells them; their entries are not taken here.
    for (let i = 0; i < 10; i++) {
      push({ type: "step", event: { kind: "start", id: `said:${i}/thinking`, step: "thinking" } });
      push({ type: "step", event: { kind: "end", id: `said:${i}/thinking` } });
      push({ type: "step", event: { kind: "start", id: `call:${i}`, step: "tool", tool: "Bash", input: "ls" } });
      push({ type: "step", event: { kind: "end", id: `call:${i}` } });
      push({ type: "timeline", start: 1 + 2 * i, entries: [{ kind: "step", text: `t${i}` }, { kind: "step", text: `c${i}` }], usage: {} });
    }
    push({ type: "step", event: { kind: "start", id: "said:10/thinking", step: "thinking" } });
    push({ type: "step", event: { kind: "phase", phase: "requesting" } });
    await s.host.time.pass(500, 10);
    assert.ok((s.core.inner.data.logSpan("transcript", S, "k2")?.max ?? 0) < 1, "its entries are not taken while spared");
    assert.deepEqual(view()?.steps.map((st: any) => st.id), ["said:10/thinking"], "what ended is let go: its entries come with the read that shows them");

    // Opened, its latest entries' read fails: what is held is behind where the steps go on from, so none is shown, and
    // nothing says it is all there is.
    subscribe(s.core, ui, 13, k2);
    await s.host.time.pass(200, 10);
    let x = live();
    assert.ok(reads >= 1);
    assert.deepEqual([x.loaded, x.steps, x.failed], [false, [], "坏了"]);
    assert.ok(x.timeline.length < 2, "none of what came while spared is held");
    assert.equal(x.phase, null, "nothing goes on from nothing held");

    // Read again: what is held reaches where its stream said it goes, and the step in flight goes on after it.
    answering = true;
    await s.host.time.pass(60_000, 500);
    x = live();
    assert.equal(x.loaded, true);
    assert.equal(x.timeline.length, 22);
    assert.deepEqual(x.steps.map((st: any) => st.id), ["said:10/thinking"]);
  } finally {
    s.core.close();
  }
});

