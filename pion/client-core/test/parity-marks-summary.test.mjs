// Dual-core differential parity test for `workspaceMarks` (`{}` and `{ summary: true }`) between
// Pion (`parity_cli`) and TypeScript (`client/core-ts`), covering alert, wait, done, unsent outbox,
// failsGone, and empty workspaces.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { conform } from "../../../client/core-ts/src/conform.ts";
import { holdLanguage } from "../../../client/core-ts/src/i18n.ts";
import { parseTopic } from "../../../client/core-ts/src/protocol.ts";
import { TOPIC_SHAPES } from "../../../client/core-ts/src/shapes/schema.ts";
import { failureOf } from "../../../client/core-ts/src/views/marks.ts";
import { link, prefs, rows, setup, ui } from "../../../client/core-ts/test/views-rig.ts";
import { buildPion, nodeSql } from "./parity-b6d2-budgets-support.mjs";

holdLanguage();

const EMAIL = "me@x.com";

function baseRow(id, thread, at) {
  return {
    id,
    session: id,
    thread,
    title: `${id} title`,
    agents: [
      {
        key: id,
        connect: "c1",
        profile: "p1",
        runtime: "claude",
        model: "opus",
        effort: null,
        process: "cold",
        pending: 0,
        lastTurn: null,
      },
    ],
    last: null,
    unread: false,
    mine: true,
    lastActiveAt: at,
    connect: null,
    origin: null,
  };
}

function waitingRow(id, thread, seq, at) {
  const r = baseRow(id, thread, at);
  const options = [{ label: "Ship", recommended: true }];
  const message = {
    seq,
    thread,
    ts: `9.${seq}`,
    authorKind: "agent",
    author: id,
    authorName: null,
    text: `${id} ready to ship?`,
    attachments: [],
    quotes: [],
    declared: null,
    createdAt: at,
    editedAt: null,
    options,
  };
  r.decision = { seq, options, card: { type: "options", options, assignee: EMAIL }, message, before: [] };
  r.unread = true;
  return r;
}

function failedRow(id, thread, at, unread, ended = 1) {
  const r = baseRow(id, thread, at);
  r.agents[0].lastTurn = { kind: "message", outcome: "failed", detail: "auth: 401", startedAt: ended, endedAt: ended };
  r.unread = unread;
  return r;
}

function unreadRow(id, thread, at, authorKind) {
  const r = baseRow(id, thread, at);
  r.unread = true;
  r.last = { seq: thread * 10, authorKind };
  return r;
}

function insertChat(sql, station, r, ord) {
  const archived = r.archived ? 1 : 0;
  const unread = r.unread ? 1 : 0;
  const mine = r.mine ? 1 : 0;
  const hasFailed = r.agents?.some((a) => a.lastTurn?.outcome === "failed");
  const hasDecision = r.decision != null;
  const tone = hasFailed ? "alert" : hasDecision ? "wait" : unread ? "done" : null;
  const asks = hasDecision ? 1 : 0;
  sql.run(
    "INSERT INTO chat (station, archived, id, ord, thread, session, last_active, unread, mine, tone, asks, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [station, archived, r.id, ord, r.thread ?? null, r.session ?? r.id, r.lastActiveAt ?? 0, unread, mine, tone, asks, JSON.stringify(r)],
  );
}

let dir = "";
let pion = null;
let sql = null;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "marks-summary-parity-"));
  pion = buildPion(dir);
  sql = nodeSql(path.join(dir, "acct.db"));
  await pion.call(sql, "l5real.initPionDb", {}, false);
});

after(async () => {
  if (pion) await pion.close();
  if (sql) sql.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test("workspaceMarks summary and full modes match field-for-field between Pion and TypeScript cores", async () => {
  const t = setup();
  const now = t.host.nowMs();

  // Build identical rows for 3 workspaces:
  // - ws: 1 active alert (f1), 1 dismissed alert (f2 via failsGone), 1 wait (k1), 1 done (u1), 1 quiet chat with failed outbox (q1)
  // - wb: 1 done (u2) -> itemTone should be "done"
  // - wc: 0 marked chats -> itemCount: 0, itemTone absent
  const f1 = failedRow("f1", 1, now - 1000, true, 100);
  const f2 = failedRow("f2", 2, now - 2000, false, 200);
  const k1 = waitingRow("k1", 3, 5, now - 1500);
  const u1 = unreadRow("u1", 4, now - 500, "agent");
  const q1 = baseRow("q1", 5, now - 3000);
  const u2 = unreadRow("u2", 12, now - 800, "person");
  const f2Key = failureOf("ws/st", f2);
  const prefsDoc = { workspace: "ws", failsGone: { ws: [f2Key] } };

  // 1. Seed TypeScript Core
  const tsFullUi = ui();
  const tsSumUi = ui();
  t.subscribe(1, parseTopic({ topic: "workspaceMarks" }));
  t.subscribe(2, parseTopic({ topic: "workspaceMarks", summary: true }));
  await t.readAll([[tsFullUi, 1], [tsSumUi, 2]]);
  t.set({ topic: "workspaces" }, [
    {
      workspaces: [
        { id: "ws", name: "Home" },
        { id: "wb", name: "Labs", emoji: "🧪" },
        { id: "wc", name: "Quiet" },
      ],
    },
  ]);
  t.set({ topic: "workspace", workspace: "ws" }, { id: "ws", stations: [{ id: "st", name: "studio", last_seen: null, version: null }] });
  t.set({ topic: "workspace", workspace: "wb" }, { id: "wb", stations: [{ id: "lab", name: "lab", last_seen: null, version: null }] });
  t.set({ topic: "workspace", workspace: "wc" }, { id: "wc", stations: [{ id: "idle", name: "idle", last_seen: null, version: null }] });
  t.set(prefs(), prefsDoc);
  t.set(link("ws/st"), { state: "online" });
  t.set(link("wb/lab"), { state: "online" });
  t.set(link("wc/idle"), { state: "online" });
  // Failed outbox message on q1 (thread 5)
  const outboxEntry = [{ id: "ob-1", text: "unsent draft", state: "failed", at: now - 400, uploads: [] }];
  t.data.putLocal("outbox", "ws/st", "5", outboxEntry);
  t.views.local.load();
  t.set(rows("ws/st"), [f1, f2, k1, u1, q1]);
  t.set(rows("wb/lab"), [u2]);
  t.set(rows("wc/idle"), []);
  await t.readAll([[tsFullUi, 1], [tsSumUi, 2]]);

  // 2. Seed Pion Core SQLite DB identically
  sql.run("INSERT OR REPLACE INTO workspace (id, json) VALUES (?, ?)", [
    "ws",
    JSON.stringify({ id: "ws", name: "Home", stations: [{ id: "st", name: "studio", last_seen: null, version: null }] }),
  ]);
  sql.run("INSERT OR REPLACE INTO workspace (id, json) VALUES (?, ?)", [
    "wb",
    JSON.stringify({ id: "wb", name: "Labs", emoji: "🧪", stations: [{ id: "lab", name: "lab", last_seen: null, version: null }] }),
  ]);
  sql.run("INSERT OR REPLACE INTO workspace (id, json) VALUES (?, ?)", [
    "wc",
    JSON.stringify({ id: "wc", name: "Quiet", stations: [{ id: "idle", name: "idle", last_seen: null, version: null }] }),
  ]);
  sql.run("INSERT OR REPLACE INTO station (address, kind, json) VALUES (?, 'overview', ?)", ["ws/st", JSON.stringify({ id: "st", name: "studio" })]);
  sql.run("INSERT OR REPLACE INTO station (address, kind, json) VALUES (?, 'overview', ?)", ["wb/lab", JSON.stringify({ id: "lab", name: "lab" })]);
  sql.run("INSERT OR REPLACE INTO station (address, kind, json) VALUES (?, 'overview', ?)", ["wc/idle", JSON.stringify({ id: "idle", name: "idle" })]);
  sql.run("INSERT OR REPLACE INTO account_doc (name, json) VALUES ('prefs', ?)", [JSON.stringify(prefsDoc)]);
  [f1, f2, k1, u1, q1].forEach((r, idx) => insertChat(sql, "ws/st", r, idx));
  [u2].forEach((r, idx) => insertChat(sql, "wb/lab", r, idx));
  sql.run("INSERT INTO outbox (station, thread, json) VALUES (?, ?, ?)", ["ws/st", 5, JSON.stringify(outboxEntry)]);

  await pion.call(sql, "budget.open", { workspace: "ws", station: "ws/st", email: EMAIL, sub: "u-me" });
  const sumRes = await pion.call(sql, "core.wire", { msg: { id: 101, subscribe: { topic: "workspaceMarks", summary: true } } });
  const fullRes = await pion.call(sql, "core.wire", { msg: { id: 102, subscribe: { topic: "workspaceMarks" } } });
  const extractVal = (ok) => {
    if (ok && "value" in ok) return ok.value;
    if (ok?.event && "value" in ok.event) return ok.event.value;
    const frames = (ok?.events ?? ok?.frames ?? ok?.out ?? []).map((f) => (typeof f === "string" ? JSON.parse(f) : f));
    return frames.find((f) => "value" in f)?.value;
  };
  const pionSum = extractVal(sumRes.ok);
  const pionFull = extractVal(fullRes.ok);
  assert.ok(pionSum, `expected Pion workspaceMarks summary value, got: ${JSON.stringify(sumRes.ok)}`);
  assert.ok(pionFull, `expected Pion workspaceMarks full value, got: ${JSON.stringify(fullRes.ok)}`);

  // Conform TS outputs with TOPIC_SHAPES.workspaceMarks (matching wire output) and compare field-for-field.
  const conformOk = (v) => {
    const r = conform(TOPIC_SHAPES.workspaceMarks, v);
    assert.ok("ok" in r, `conform failed: ${JSON.stringify(r)}`);
    return r.ok;
  };
  const tsFull = conformOk(tsFullUi.value);
  const tsSum = conformOk(tsSumUi.value);
  assert.deepEqual(conformOk(pionSum), pionSum);
  assert.deepEqual(conformOk(pionFull), pionFull);
  assert.deepEqual(pionFull, tsFull);
  assert.deepEqual(pionSum, tsSum);

  // Explicit assertions on summary fields across all 3 workspaces.
  assert.deepEqual(pionSum.workspaces.ws.items, []);
  assert.equal(pionSum.workspaces.ws.itemCount, 4); // f1 + k1 + u1 + q1(unsent), f2 dismissed by failsGone
  assert.equal(pionSum.workspaces.ws.itemTone, "alert");
  assert.equal(pionFull.workspaces.ws.itemCount, undefined);
  assert.equal(pionFull.workspaces.ws.itemTone, undefined);

  assert.deepEqual(pionSum.workspaces.wb.items, []);
  assert.equal(pionSum.workspaces.wb.itemCount, 1); // u2
  assert.equal(pionSum.workspaces.wb.itemTone, "done");

  assert.deepEqual(pionSum.workspaces.wc.items, []);
  assert.equal(pionSum.workspaces.wc.itemCount, 0);
  assert.equal(pionSum.workspaces.wc.itemTone, undefined);
});
