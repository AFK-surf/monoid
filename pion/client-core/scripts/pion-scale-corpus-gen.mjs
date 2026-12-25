// The Pion core's scale corpus (`test/pion-scale-gate.test.mjs`, kept by `test/pion-scale-corpus.mjs`) made of the
// Pion core alone: the workspace at the size of the worker thread it runs in (`test/scale/real-size.ts`, its
// `workerData.realSize`), nothing of `client/core-ts`.
//
// - Each run's account database (`<run>.sqlite.br`), as this core leaves it: `core_gate` (`test/real-size-replay.mjs`
//   `Replay`, its in-process SQLite) opens an empty one and is told what the stations and the cloud say as they are
//   first reached, nothing heard before (`seedSteps`); what the device kept that no station says again is written as the
//   device keeps it (`kept`); each way the app asks is subscribed and let go once, the clock brought to when the pages
//   asked and each station's last contact kept then; then it is closed and `VACUUM`ed.
// - What a warm restart is told (`corpus.json.br`, `steps`/`asked`/`at` a run and what more than one says once, `said`),
//   as `test/real-size-replay.mjs` replays it: the streams resumed from where the device heard them last.
//
//   node pion/client-core/scripts/pion-scale-corpus-gen.mjs --to <dir> [--run <name>] [--no-corpus]
//                                                                            (in a worker thread given `realSize`)
//
// `PION_CORE_GATE_BIN`: the `core_gate` it runs (else built once for both runs, `--release`).
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { brotliCompressSync, constants } from "node:zlib";
import { buildCoreGate, Pion } from "../test/scale-rpc-support.mjs";
import { CORPUS_VERSION, Replay } from "../test/real-size-replay.mjs";
import { ASKED, LONG, WINDOWS } from "../test/scale/asked.ts";
import {
  CHANGELOG_DEVICE, CHANGELOG_SEEN, CHAT, CHAT_MESSAGES, MOVES_ASKED, OPENS, PEOPLE, STATIONS, TITLES, UP,
  OUTLINED, changelogFeed, chatPage, devicesSaid, fixture, more, othersPresetsOf, outlinedLog, records, screensOf, transcriptOf,
} from "../test/scale/real-size.ts";
import { MOVE_PAGE, MOVE_SHOWN_MOST, mineFor, moveLimit, worded } from "../test/scale/core.ts";

const q = encodeURIComponent;
/// The runs: the chat opened on its last page, and with its six pages loaded (`LONG`).
const RUNS = { "first-page": false, "six-pages": true };
/// Where the workspace's clock stands as it is made (the TypeScript rig's test clock, `TestTime`'s start), and when the
/// pages asked: a second on, as the rig's ran on making them.
const BASE = Date.UTC(2026, 9, 6, 9, 0, 0);
const ASKED_AT = BASE + 1000;
/// The account's email as the cloud says it to this device (the rig's, `views-rig.ts` `emailOf`).
const EMAIL = "Me@x.com";
/// Where the device heard the chat's station's stream last, and how long its connection's card was shown before the
/// pages were asked.
const HEARD = "a1.300";
const NET_MS = 60000;
/// A station's last contact as its link's memory keeps it (`client/core-ts/src/station/link.ts` `LAST_SEEN`).
const LAST_SEEN = "lastSeen";
/// Every 2 s the connection's card samples its link (`station/topics.ts` `NET_EVERY_MS`).
const NET_EVERY_MS = 2000;

// ── the chat's thread, as its station keeps it ──

const chatThread = () => chatPage(BASE, CHAT_MESSAGES);

/// The fixture's topics, made once a size.
let fixed;
const fixtureOf = () => (fixed ??= fixture(BASE, CHAT_MESSAGES));
/// The rows a station lists in the fixture (`chatRows`).
const listedOf = (station) => fixtureOf().find(([topic]) => topic.topic === "chatRows" && topic.station === station)[1];

/// The chat's thread's summary as its station says it: the threads list's, its `last` as far as its entries go and
/// read to its end, so it opens on its latest page.
function chatSummary() {
  const listed = fixtureOf().find(([topic]) => topic.topic === "threads" && topic.station === CHAT.station)[1];
  const was = listed.find((t) => t.id === CHAT.thread);
  const last = chatThread().last;
  return { ...was, last, read: last, unread: 0 };
}

/// The chat's own row as its station answers the card that peeks at it (`GET /chats?archived=1&session=<key>`).
const peekRow = () => listedOf(CHAT.station).find((r) => r.session === CHAT.keys[0]);

// ── the station's chat list as it makes it for everyone, and the viewer's marks ──

/// What of a listed row is the viewer's own: not in the row the station makes for everyone.
const VIEWER_FIELDS = new Set(["unread", "mine", "pinned", "hidden", "muted", "answered"]);

/// A row as its station makes it for everyone (`GET /chats?shared=1`) of the viewer `me`: the listed row without the
/// viewer's own, with who said its latest message (`said`) and whose it is (`mineOf`) naming the viewer where it is
/// theirs and not where not.
function sharedOf(row, me) {
  const shared = Object.fromEntries(Object.entries(row).filter(([k]) => !VIEWER_FIELDS.has(k)));
  const last = row.last;
  shared.said = last ? { n: last.seq, authorKind: last.authorKind, author: last.author, other: last.authorKind === "person" ? last.seq - 1 : null } : null;
  const isMe = mineFor(me.email, []);
  const whose = Array.isArray(row.mineOf) ? row.mineOf : [];
  shared.mineOf = row.mine === true ? (whose.some(isMe) ? whose : [me, ...whose]) : whose.filter((p) => !isMe(p));
  return shared;
}

/// The viewer as the fixture's rows name them (a person of theirs whose email is the account's).
function viewerOf() {
  const isMe = mineFor(EMAIL, []);
  for (const row of listedOf(CHAT.station)) for (const p of [row.creator, ...(row.people ?? [])]) if (isMe(p)) return p;
  return { id: EMAIL.toLowerCase(), name: EMAIL, email: EMAIL.toLowerCase(), via: "cloud" };
}

/// The viewer's marks as the station keeps them (`GET /chats?marks=1&own=1`): where they read each chat to and the rows
/// they pinned.
function marksSaid(station) {
  const reads = {};
  for (const row of listedOf(station)) {
    if (typeof row.thread === "number" && row.last) reads[row.thread] = row.unread ? row.last.seq - 1 : row.last.seq;
  }
  const threads = fixtureOf().find(([topic]) => topic.topic === "threads" && topic.station === station)?.[1] ?? [];
  for (const t of threads) if (typeof t.read === "number") reads[t.id] = t.read;
  if (station === CHAT.station) reads[CHAT.thread] = chatSummary().read;
  const pins = {};
  for (const row of listedOf(station)) if (typeof row.pinned === "number") pins[row.id] = row.pinned;
  return { kept: [], hidden: [], muted: [], pins, selves: [], dismissed: [], reads };
}

/// What a station answers GET /git-identities of the person and the workspace's members: set once a day before.
const GIT_IDENTITY = (base, email) => {
  const me = { email, gitName: PEOPLE[0].name, gitEmail: PEOPLE[0].email, updatedAt: base - 86_400_000 };
  return { workspace: "ws", members: [me], me };
};

// ── what the Pion core is told ──

/// The station answers the fixture's topics are (pion/station's routes, as the sync asks them).
function response(topic, body, base) {
  const { url, key, q: words, kind, limit, root, path: at, thread, seq, job, lines } = topic;
  switch (topic.topic) {
    case "linkPreview": return ["/link-preview?url=" + q(url), body];
    case "filePeek": return ["/sessions/" + q(key) + "/peek?path=" + q(at), body];
    case "messagePeek": return ["/threads/" + thread + "/entries?from=" + seq + "&to=" + seq, body];
    case "stationSearch": return ["/search?q=" + q(words) + (kind ? "&kinds=" + q(kind) : "") + "&limit=" + limit, body];
    case "jobLog": return ["/jobs/" + q(job) + "/log?lines=" + lines, body];
    case "drive": return ["/drive/list?root=" + q(root) + "&path=" + q(at), body];
    case "jobs": return ["/jobs?chats=0", body];
    case "archivedRows": return ["/chats?archived=1&page=", { rows: body }];
    case "stationUsage": return ["/usage", body];
    case "stationWorkload": return ["/usage/workload?from=" + topic.from + "&to=" + topic.to + "&stepMs=" + topic.stepMs, body];
    case "presets": return ["/presets", body];
    case "profilePace": return ["/profiles/pace?v=2", body];
    case "stationResources": return ["/resources", body];
    // (GET /threads/:id/letters and …/entries answer `{ last, letters }` and `{ last, entries }`)
    case "letters": {
      const last = Math.max(0, ...body.entries.map((e) => e.n));
      return [
        ["/threads/" + thread + "/letters?from=1&to=" + body.thread.lettersLast, { last: body.thread.lettersLast, letters: body.letters }],
        ["/threads/" + thread + "/entries?from=1&to=" + last, { last, entries: body.entries }],
      ];
    }
    case "session": return ["/sessions/" + q(key) + "?turns=0&jobs=now", body];
    case "stationMove": return moveReplies(topic, base - 1);
    default: return null;
  }
}

/// What Maple's GET /move answers (station/src/move/routes.ts moveView), `step` chats on: the asked module's items from
/// `after`, `limit` of them, the others' first page.
function moveRaw(now, to, module, limit, after, step = 0) {
  const MIN = 60_000;
  const keyOf = (station, i) => `k-${STATIONS[station].id}-${i}`;
  const item = (id, label, state, more = {}) => ({ id, label, state, needs: [], ...more });
  const n = (k, there, label, more = () => ({})) => Array.from({ length: k }, (_, i) => item(`i${i}`, label(i), i < there ? "there" : "here", more(i)));
  const T = (i) => TITLES[i % TITLES.length];
  const chats = Array.from({ length: MOVE_SHOWN_MOST + 40 }, (_, i) => {
    const at = 30 + step;
    const label = T(i);
    if (i < at) return item(keyOf(0, i), label, "there");
    if (i === at) return item(keyOf(0, i), label, "moving", { progress: { done: (64 + 40 * step) * 1024 ** 2, total: 412 * 1024 ** 2, unit: "bytes" } });
    if (i < at + 4) return item(keyOf(0, i), label, "stopped", { waitsFor: "accounts i0" });
    if (i < at + 6) return item(keyOf(0, i), label, "failed", { error: `Willow 的磁盘只剩 2.1 GB，这个聊天的文件要 ${3 + i % 4}.4 GB：在 Willow 上腾出空间再试` });
    if (i < at + 8) return item(keyOf(0, i), label, "here", { cannot: "它的工作目录在 station 之外（/Volumes/Work/app）：把目录移进 station 的工作区再迁" });
    return item(keyOf(0, i), label, "here");
  });
  const modules = [
    ["accounts", [], n(6, 3, (i) => `Claude · ${PEOPLE[i % PEOPLE.length].email}`, (i) => (i === 5 ? { cannot: "这台机器自己的登录不迁：在 Willow 上登录它自己的" } : {}))],
    ["chats", ["accounts", "connects", "repos", "vault"], chats],
    ["jobs", ["chats"], n(8, 2, (i) => `dev server · ${T(i)}`)],
    ["connects", ["chats"], n(4, 0, (i) => ["Slack · Acme", "飞书 · 产品群", "Comma · 值班", "Slack · Acme Labs"][i])],
    ["repos", [], n(12, 5, (i) => `github.com/acme/${["app", "station", "web", "infra", "docs", "relay"][i % 6]}${i < 6 ? "" : `-${i}`}`)],
    ["vault", [], n(2, 1, (i) => `${PEOPLE[i].name} 的密钥`)],
    ["settings", [], n(1, 0, () => "归档、自动决策、网络")],
  ];
  return {
    ws: "ws", to,
    modules: modules.map(([id, needs, all]) => {
      const from = id === module && after !== null ? all.findIndex((x) => x.id === after) + 1 : 0;
      const page = all.slice(from, from + limit);
      return { id, needs, done: all.filter((x) => x.state === "there").length, total: all.length, items: page, more: from + limit < all.length ? page.at(-1)?.id ?? null : null };
    }),
    moving: { module: "chats", id: keyOf(0, 30 + step), label: T(30 + step), progress: { done: (64 + 40 * step) * 1024 ** 2, total: 412 * 1024 ** 2, unit: "bytes" } },
    stopped: [1, 2, 3].map((k) => ({ item: `chats ${keyOf(0, 30 + step + k)}`, waitsFor: "accounts i0" })),
    last: { at: now - 5 * MIN, by: PEOPLE[0].email, done: [], refused: [{ item: `chats ${keyOf(0, 40 + step)}`, why: "它要的连接「Slack · Acme」还没迁到 Willow：先迁连接，或用全部迁移" }], stopped: [], resumed: [], failed: null },
  };
}
/// Every page of GET /move the sync asks for the move page `topic` shows (`station/sync.ts` `#move`).
function moveReplies(topic, now, step = 0) {
  const to = topic.to, module = topic.module, limit = moveLimit(topic.limit);
  if (module === "" && to === "") {
    // (its station's page, nothing of it moved: nothing moving, stopped, failed or there, no last turn)
    const raw = moveRaw(now, "willow", "", MOVE_PAGE, null, step);
    const quiet = { ...raw, to: "", moving: null, stopped: [], last: null,
      modules: raw.modules.map((m) => ({ ...m, done: 0, items: m.items.map(({ id, label, needs }) => ({ id, label, state: "here", needs })) })) };
    return [["/move?to=", quiet]];
  }
  if (module === "") return [["/move?to=" + q(to), moveRaw(now, to, "", MOVE_PAGE, null, step)]];
  const out = [];
  let after = null, got = 0;
  for (;;) {
    const page = Math.min(MOVE_PAGE, limit - got);
    const raw = moveRaw(now, to, module, page, after, step);
    out.push(["/move?to=" + q(to) + "&module=" + q(module) + "&limit=" + page + (after === null ? "" : "&after=" + q(after)), raw]);
    const m = raw.modules.find((x) => x.id === module);
    got += m.items.length;
    after = m.more;
    if (after === null || m.items.length === 0 || got >= limit) break;
  }
  return out;
}

/// The 31 readings, two seconds apart from `from`, the connection's sampler makes the fixture's 30 samples of
/// (`real-size.ts` `netOf`): each one's round trip the sample's, its bytes on by the sample's rates for two seconds, 40
/// packets sent each with the sample's lost; the last the fixture's reading itself.
function timedReadings(sampled, last, from) {
  const n = sampled.samples.length;
  const readings = [];
  let rx = last.rxBytes, tx = last.txBytes, todayRx = last.today[0], todayTx = last.today[1], sent = last.packets.sent, lost = last.packets.lost;
  readings.push({ at: from + n * 2000, reading: last });
  for (let k = n - 1; k >= 0; k--) {
    const s = sampled.samples[k];
    rx -= 2 * s.rxBps; tx -= 2 * s.txBps; todayRx -= 2 * s.rxBps; todayTx -= 2 * s.txBps; sent -= s.sent; lost -= s.lost;
    const rtt = k === 0 ? s.rttMs : sampled.samples[k - 1].rttMs;
    readings.push({ at: from + k * 2000, reading: { ...last, rttMs: rtt, rxBytes: rx, txBytes: tx, today: [todayRx, todayTx], packets: { ...last.packets, sent, lost } } });
  }
  readings.sort((a, b) => a.at - b.at);
  for (let k = 0; k < n; k++) readings[k + 1].reading = { ...readings[k + 1].reading, rttMs: sampled.samples[k].rttMs };
  return readings;
}

/// The link's reading as the mesh gives it (`mesh.ts` `net`), of what the fixture's sampled `net` was read from.
function meshNet(sampled) {
  return {
    path: sampled.path, relay: sampled.relay, rttMs: sampled.rttMs, rxBytes: sampled.rxBytes, txBytes: sampled.txBytes,
    packets: { path: sampled.path, sent: sampled.samples.reduce((n, s) => n + s.sent, 0), lost: sampled.samples.reduce((n, s) => n + s.lost, 0) },
    measured: sampled.measured && { measuring: sampled.measured.measuring, relays: sampled.measured.relays.map((r) => [r.relay, r.rttMs]), moved: sampled.measured.moved },
    today: [sampled.todayRxBytes, sampled.todayTxBytes], lan: sampled.lan,
  };
}

/// What the Pion core is told for a run, in order, up to the app asking its topics (`asked`, subscribed with these ids):
/// `resumed`, its streams resumed from where the device heard them last (a warm restart, what the gate replays); else
/// each station reached the first time, its lists and overview read afresh, the stations down now (`reach`: every
/// station) reached as they last were before they went (what makes the account's database).
function steps(long, { resumed = true, reach = UP } = {}) {
  const out = [];
  const call = (op, args) => out.push({ op, args });
  const wire = (msg) => call("core.wire", { msg });
  const rows = [...fixtureOf(), ...more(BASE)].filter(([topic]) => !(topic.topic === "letters" && topic.things === true));
  const accountRecords = records(BASE);
  const me = accountRecords.find(([table, key]) => table === "me" && key === "s1")[2];
  if (resumed) call("sql.run", { sql: "INSERT OR REPLACE INTO workspace_pref (workspace, key, json) VALUES (?, ?, ?)", params: ["ws", "heard:" + CHAT.station, JSON.stringify(HEARD)] });
  call("budget.open", { workspace: "ws", station: "ws/maple", email: EMAIL, sub: me.user.sub, openAccount: true, live: true, startMs: BASE + 1 - NET_MS, randomSeed: 13, online: reach, me });
  call("budget.cloudWorkspace", { value: rows.find(([topic]) => topic.topic === "workspace" && topic.workspace === "ws")[1], shortFixtureIds: true });
  call("budget.changelog", { fixtureClock: true, record: { seen: CHANGELOG_SEEN, feed: changelogFeed(BASE) } });
  wire({ id: 9000, call: "client.device", params: CHANGELOG_DEVICE });
  // (this device's own prefs as its app set them: its chats' side-panel tabs, `prefs.set`)
  const prefs = rows.find(([topic]) => topic.topic === "prefs")?.[1];
  if (prefs) wire({ id: 9001, call: "prefs.set", params: prefs });
  const summary = chatSummary();
  const viewer = viewerOf();
  for (const [index, station] of reach.entries()) {
    const input = rows.filter(([topic]) => topic.station === station);
    const replies = input.flatMap(([topic, body]) => { const r = response(topic, body, BASE + 1); return r === null ? [] : Array.isArray(r[0]) ? r : [r]; });
    // (read afresh, its overview as it says it: a warm restart reads it of what the device kept)
    if (!resumed) for (const [topic, body] of input) if (topic.topic === "overview") replies.push(["/overview", body]);
    // (a search asked again as what the station holds changed, `again=1`: answered as it was)
    for (const [topic, body] of input) {
      if (topic.topic === "stationSearch") replies.push([response(topic, body, BASE + 1)[0] + "&again=1", body]);
    }
    // (its lists whole (`/threads`, `/sessions`), a thread's summary and its entries by number, as the station answers a
    // chat opened; the chat's thread's summary `chatSummary`)
    for (const [topic, body] of input) {
      const list = topic.topic === "threads" && station === CHAT.station ? body.map((t) => (t.id === CHAT.thread ? summary : t)) : body;
      if (topic.topic === "threads" || topic.topic === "sessions") replies.push(["/" + topic.topic, list]);
      if (topic.topic === "threads") for (const t of list) replies.push(["/threads/" + t.id, t]);
    }
    // (an agent's detail names its threads as their summaries: the chat's thread's the same `chatSummary`)
    for (const r of replies) {
      if (r[0].startsWith("/sessions/") && Array.isArray(r[1]?.threads)) r[1] = { ...r[1], threads: r[1].threads.map((t) => (t.id === CHAT.thread && station === CHAT.station ? summary : t)) };
    }
    // (all of a thread's entries the station keeps: its page's, and those the letters topic holds of it from its first;
    // the chat's thread whole)
    const kept = new Map();
    for (const [topic, body] of input) {
      if (topic.topic !== "thread" && topic.topic !== "letters") continue;
      const t = kept.get(topic.thread) ?? { byN: new Map(), last: 0 };
      for (const e of body.entries ?? []) t.byN.set(e.n, e);
      t.last = Math.max(t.last, topic.topic === "thread" ? body.last ?? 0 : 0, ...(body.entries ?? []).map((e) => e.n));
      kept.set(topic.thread, t);
    }
    if (station === CHAT.station) {
      const whole = chatThread();
      const t = kept.get(CHAT.thread) ?? { byN: new Map(), last: 0 };
      for (const e of whole.entries) t.byN.set(e.n, e);
      t.last = Math.max(t.last, whole.last);
      kept.set(CHAT.thread, t);
    }
    const threads = [...kept].map(([thread, t]) => ({ thread: String(thread), entries: [...t.byN.keys()].sort((a, b) => a - b).map((n) => t.byN.get(n)), last: t.last }));
    if (station === "ws/maple") replies.push(["/screens", screensOf(BASE)], ["/terminals", { terminals: [], outdated: false }]);
    // (the chat peeked at, as its station answers its card)
    if (station === CHAT.station) replies.push(["/chats?archived=1&session=" + q(CHAT.keys[0]), { rows: [peekRow()] }]);
    // (its chat list as it makes it for everyone and the viewer's marks, as the sync reads them as its link opens)
    replies.push(["/chats?shared=1", listedOf(station).map((row) => sharedOf(row, viewer))], ["/chats?marks=1&own=1", marksSaid(station)]);
    replies.push(["/devices", devicesSaid(BASE, index)]);
    // (the person's Git identity in the workspace as each station keeps it: set once a day before, the same on each)
    replies.push(["/git-identities", GIT_IDENTITY(BASE, EMAIL)]);
    const memberships = accountRecords.find(([table, key]) => table === "memberships" && key === station)?.[2];
    if (memberships) replies.push(["/workspaces", memberships]);
    replies.push(["/presets/others", { records: station === "ws/maple" ? othersPresetsOf(BASE) : [] }]);
    const sampled = input.find(([topic]) => topic.topic === "net")?.[1];
    const net = sampled && meshNet(sampled);
    const way = input.find(([topic]) => topic.topic === "way")?.[1];
    // (resumed from where the device heard it last, so its lists are not read afresh: `stillfail-resumed`, its head; the
    // running sessions' rates its snapshot opens with: `stillfail-live-rates`, `live` `{type: "rate"}`)
    const stream = station === CHAT.station ? {
      headers: [{ name: "stillfail-live-rates", value: "1" }, ...(resumed ? [{ name: "stillfail-resumed", value: "1" }] : []), { name: "stillfail-head", value: HEARD }],
      first: Array.from({ length: 20 }, (_, i) => `event: live\ndata: ${JSON.stringify({ key: `live-${i}`, type: "rate", tokensPerSecond: 10 + i })}\n\n`).join(""),
    } : undefined;
    const netReadings = sampled ? timedReadings(sampled, net, BASE + 1 - NET_MS) : undefined;
    // (what still.fail uses of the chat's station's machine, asked as events while shown: `sync.ts` `resourcesWatch`)
    const streams = station === CHAT.station ? [{ path: "/resources", event: "resources" }] : undefined;
    call("budget.stationReplies", { station, workspace: "ws", replies: replies.map(([p, body]) => ({ path: p, body })), net, way, stream, threads, netReadings, streams });
  }
  for (const [topic, body] of rows) {
    if (topic.topic === "link" && body.state === "offline") call("budget.link", { station: topic.station, state: body.state });
  }
  // (its connection's card shown over the minute its figures were read, then the pages asked)
  wire({ id: 5000, subscribe: { topic: "stationNet", station: CHAT.station }, keyed: true });
  call("budget.advance", { ms: NET_MS });
  const asked = [];
  let id = 1;
  for (const [name, subscribe] of Object.entries(ASKED)) {
    if (LONG.has(name) !== long) continue;
    if (WINDOWS[name]) {
      const { topic, ...params } = subscribe;
      wire({ id: 1000 + id, call: "chats.window", params: { ...params, rows: WINDOWS[name] } });
    }
    wire({ id, subscribe, keyed: true });
    asked.push({ name, id, subscribe });
    id++;
  }
  for (const [topic, body] of rows) {
    // (the chat's thread is held whole as the core starts: nothing of it is told again as said now)
    if (!UP.includes(topic.station) || !["host", "live", "presets", "letters", "jobs"].includes(topic.topic)) continue;
    if (topic.topic === "live") {
      const key = topic.key;
      for (const data of [
        { key, type: "timeline", start: body.first, entries: body.timeline, usage: body.usage },
        { key, type: "steps", steps: body.steps, phase: { phase: body.phase.phase, elapsedMs: BASE + 1 - body.phase.since } },
        { key, type: "work", tasks: body.tasks.map((task) => ({ ...task, elapsedMs: BASE + 1 - task.since })), plan: body.plan },
      ]) call("budget.stationEvent", { station: topic.station, event: "live", body: data });
      continue;
    }
    if (topic.topic === "jobs") { call("budget.stationJobs", { station: topic.station, body }); continue; }
    // (the station tells a thread's letters as `{ id, letters }`)
    const data = topic.topic === "letters" ? { id: topic.thread, letters: body.letters } : body;
    call("budget.stationEvent", { station: topic.station, event: topic.topic, body: data });
  }
  call("budget.advance", { ms: 199 });
  // (each up station's rows as its notices were told them: its list as the station lists it, each row's latest message
  // one on from before)
  for (const station of UP) {
    call("budget.noticesChanged", { station, rows: noticed(station).map((row) => ({
      id: row.id,
      before: { ...row, last: row.last ? { ...row.last, seq: row.last.seq - 1 } : null, card: undefined, decision: undefined },
      after: row,
    })) });
  }
  call("budget.advance", { ms: 100 });
  if (long) {
    // (the chat's station's screens shown beside it: a station's screens are read only while something shows them)
    wire({ id: 6999, subscribe: { topic: "screens", station: CHAT.station }, keyed: true });
    call("budget.advance", { ms: 100 });
    // (six pages: the chat gone back to five pages before its latest, the app's `chat.older` each)
    for (let i = 0; i < 5; i++) {
      wire({ id: 7000 + i, call: "chat.older", params: { station: CHAT.station, thread: CHAT.thread } });
      call("budget.advance", { ms: 100 });
    }
  }
  return { steps: out, asked };
}

/// The rows of an up station's list its notices are told: as the device keeps them as its station lists them, in the
/// viewer's words (`worded`).
function noticed(station) {
  return listedOf(station).map(worded);
}

/// A run's steps, each said alike in more than one run kept once: `{op, ref}`, its args in `said` by their digest.
function saidOnce(runs) {
  const said = new Map();
  for (const run of Object.values(runs)) {
    for (const step of run.steps) said.set(JSON.stringify(step.args), (said.get(JSON.stringify(step.args)) ?? 0) + 1);
  }
  const refs = {};
  for (const run of Object.values(runs)) {
    run.steps = run.steps.map(({ op, args }) => {
      const text = JSON.stringify(args);
      if (said.get(text) < 2 || text.length < 1024) return { op, args };
      const ref = createHash("sha256").update(text).digest("hex").slice(0, 16);
      refs[ref] = args;
      return { op, ref };
    });
  }
  return refs;
}

/// What the warm restart is told, each run: its steps, the ways the app asks and when.
export function corpusOf() {
  const runs = {};
  for (const [run, long] of Object.entries(RUNS)) {
    const { steps: s, asked } = steps(long);
    runs[run] = { steps: s, asked, at: ASKED_AT };
  }
  const said = saidOnce(runs);
  return { version: CORPUS_VERSION, runs, said };
}

export { steps, BASE, ASKED_AT, LAST_SEEN, OPENS, RUNS, NET_EVERY_MS };

if (process.argv[2] === "--to" && process.argv[3]) {
  const to = process.argv[3];
  let onlyRun = null;
  let writeCorpus = true;
  for (let i = 4; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === "--run" && process.argv[i + 1]) onlyRun = process.argv[++i];
    else if (arg === "--no-corpus") writeCorpus = false;
    else {
      console.error("usage: pion-scale-corpus-gen.mjs --to <dir> [--run <name>] [--no-corpus]");
      process.exit(2);
    }
  }
  if (onlyRun !== null && !Object.hasOwn(RUNS, onlyRun)) {
    console.error(`unknown run: ${onlyRun} (expected one of ${Object.keys(RUNS).join(", ")})`);
    process.exit(2);
  }
  fs.mkdirSync(to, { recursive: true });
  const pack = (bytes) => brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 1 } });
  if (writeCorpus) {
    const corpus = corpusOf();
    fs.writeFileSync(path.join(to, "corpus.json.br"), pack(Buffer.from(JSON.stringify(corpus))));
  }
  if (process.env.PION_SCALE_SEEDLESS !== "1") {
    const entries = onlyRun === null ? Object.entries(RUNS) : [[onlyRun, RUNS[onlyRun]]];
    for (const [run, long] of entries) fs.writeFileSync(path.join(to, `${run}.sqlite.br`), pack(await seedOf(run, long)));
  }
}

/// What the device kept that no station says again as it is reached (`records`): written where the TypeScript core's
/// `Data.put` keeps each (`client/core-ts/src/data.ts` `#recordAt`): the account's own (`me`) in `account_doc`, a
/// workspace's in `workspace_pref` by its key; what it keeps of the device alone (`lockPending`) nowhere here.
function keptRows() {
  const out = [];
  const pref = (ws, key, value) => out.push({ sql: "INSERT OR REPLACE INTO workspace_pref (workspace, key, json) VALUES (?, ?, ?)", params: [ws, key, JSON.stringify(value)] });
  const wsOf = (address) => address.slice(0, address.indexOf("/"));
  for (const [table, key, value] of records(BASE)) {
    if (table === "me") continue;
    if (table === "choice" && key.startsWith("ws:")) {
      const at = key.indexOf(":", 3);
      pref(at < 0 ? key.slice(3) : key.slice(3, at), `choice:${at < 0 ? "" : key.slice(at + 1)}`, value);
    } else if (table === "vaultItems") pref(wsOf(key), `vaultItems:${key.slice(wsOf(key).length + 1)}`, value);
    else if (table === "memberships") pref(wsOf(key), `memberships:${key}`, value);
    else if (["lock", "presetRecords", "boardDrafts", "wsRecords", "gitIdentityPrefs", "vault"].includes(table)) pref(key, table, value);
    else if (table !== "lockPending") throw new Error(`a record of ${table}: kept where?`);
  }
  return out;
}

/// The account's database of a run as this core leaves it, `VACUUM`ed: made of an empty one, the stations reached the
/// first time (`steps` not `resumed`), what the device kept written as it keeps it, each way the app asks (both runs')
/// subscribed and let go once at `ASKED_AT`, and each up station's last contact then.
async function seedOf(run, long) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-scale-seed-"));
  const pion = new Pion(buildCoreGate());
  const file = path.join(dir, "seed.sqlite");
  const rp = new Replay(pion, file);
  try {
    const { steps: cold } = steps(long, { resumed: false, reach: STATIONS.map((st) => `ws/${st.id}`) });
    const opened = cold.findIndex((s) => s.op === "budget.open");
    await rp.steps(cold.slice(0, opened + 1));
    for (const args of keptRows()) await rp.step({ op: "sql.run", args });
    // (the chat of four weeks, and the chat whole, held on the device: their entries as their station told them)
    const outlined = outlinedLog(BASE).map(([, e]) => e);
    await rp.step({ op: "budget.entries", args: { station: OUTLINED.station, thread: OUTLINED.thread, last: outlined.length, entries: outlined } });
    const whole = chatThread();
    await rp.step({ op: "budget.entries", args: { station: CHAT.station, thread: CHAT.thread, last: whole.last, entries: whole.entries } });
    await rp.steps(cold.slice(opened + 1));
    // (the archive as the device last showed it: what holds each station's archived chats)
    await rp.wire({ id: 2999, subscribe: ASKED.archive, keyed: true });
    await rp.drained();
    await rp.wire({ id: 2999, unsubscribe: true });
    await rp.advanceTo(ASKED_AT);
    // (every way the app asks, both runs': the device showed every page before, whichever the run opens now, each shown
    // till what it read was in, then let go)
    const ways = Object.entries(ASKED);
    for (const [i, [name, subscribe]] of ways.entries()) {
      if (WINDOWS[name]) {
        const { topic, ...params } = subscribe;
        await rp.wire({ id: 4000 + i, call: "chats.window", params: { ...params, rows: WINDOWS[name] } });
      }
      await rp.wire({ id: 3000 + i, subscribe, keyed: true });
    }
    // (till what they read is in: each station's usage read takes its place in turn as the one before it ends)
    for (let i = 0, quiet = 0; quiet < 3 && i < 200; i++) quiet = (await rp.drained()).length === 0 ? quiet + 1 : 0;
    for (const i of ways.keys()) await rp.wire({ id: 3000 + i, unsubscribe: true });
    // (what the chat's agent said in the Slack thread it posts to too, read of its transcript as the chat showed it,
    // `transcriptOf`: told as its station tells a transcript written anew from there, so kept with what it says of Slack)
    await rp.step({ op: "budget.stationEvent", args: { station: CHAT.station, event: "live", body: { key: CHAT.keys[0], type: "timeline", start: 1, entries: transcriptOf(BASE).map(([, e]) => e) } } });
    // (what the app's wake writes as it ends: the Markdown read and the listed rows made, `md_kept` and `chat_row`)
    await rp.drained();
    await rp.step({ op: "budget.flushKept", args: {} });
    // (each up station last reached as the pages asked it what they show, kept as a link's memory is kept)
    for (const station of UP) {
      await rp.step({ op: "sql.run", args: { sql: "INSERT OR REPLACE INTO station (address, kind, json, confirmed, made) VALUES (?, ?, ?, NULL, NULL)", params: [station, `memory\n${LAST_SEEN}`, JSON.stringify(Math.floor(ASKED_AT / 1000))] } });
    }
    await rp.drained();
    if (process.env.PION_SCALE_SEED_MISSES === "1") process.stderr.write(`${run} unanswered: ${JSON.stringify((await pion.call(null, "budget.unanswered", {})).ok)}\n`);
    await rp.step({ op: "budget.close", args: {} });
  } finally {
    rp.close();
    pion.close();
  }
  try {
    const db = new DatabaseSync(file);
    try {
      db.exec("VACUUM");
    } finally {
      db.close();
    }
    return fs.readFileSync(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
