import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import { CommaStats, PAGE_ROWS, statsWire, taskWireFor, type Page } from "../src/comma/stats.ts";
import { CommaSurface } from "../src/comma/surface.ts";
import { CommaTasks } from "../src/comma/tasks.ts";
import { wall } from "../src/ops/fibers.ts";
import { log } from "../src/ops/log.ts";
import { Rig } from "./hub-fakes.ts";

// Each step answers a real page from IndexSync. Stop on an unexpected request so a broken sender cannot loop forever.
for (const [name, rows, answers, complete] of [
  ["Open Loop", 1, ["lost"], false],
  ["short reset", 1, ["short"], false],
  ["unchanged data", PAGE_ROWS + 1, ["ok", "same"], false],
  ["one rebuild", PAGE_ROWS + 1, ["ok", "lost", "ok", "ok"], true],
  ["repeated rebuild", PAGE_ROWS + 1, ["ok", "lost", "ok", "lost"], false],
  ["rate limits", PAGE_ROWS + 1, ["ok", "lost", "limit", "limit", "ok", "ok"], true],
  ["empty Open Loop", 0, ["lost"], false],
  ["empty copy", 0, ["ok"], true],
] as const) test(`index progress with ${name}`, async (t) => {
  const rig = new Rig();
  const stats = new CommaStats(":memory:", async () => ({ stations: [], unread: [] }), () => () => {});
  const apply = (n: number) => stats.apply([{ usage: { rows: [] }, chats: Array.from({ length: n },
    (_, i) => ({ thread: i + 1, title: "Chat", agents: [] })) }], [], 0);
  apply(rows);
  const surface = new CommaSurface({ connect: "one", server: "http://localhost", token: "one_token_123", name: "one",
    tasks: new CommaTasks(join(rig.dir, "comma-tasks.json")), store: rig.store, models: () => [],
    stats: { stats: stats.stats, tasks: stats.tasks, start: () => {} } });
  const info = log.info;
  const sleep = wall.sleep;
  const notes: unknown[] = [];
  log.info = (at, message, fields) => {
    if (at === "comma" && message === "an index was not sent") notes.push(fields);
    else info(at, message, fields);
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  wall.sleep = async (ms) => { t.mock.timers.tick(ms); };
  try {
    for (const method of ["stats.index", "task.index"] as const) {
      const index = method === "stats.index" ? stats.stats : stats.tasks;
      const socket = new EventEmitter() as WebSocket;
      surface["socket_"] = socket;
      const pages: Page[] = [];
      const held = index.held.bind(index);
      let caughtUp = false;
      index.held = (token, through) => {
        held(token, through);
        caughtUp = through === index.rev();
        socket.emit("close");
      };
      surface["ask"] = async (_, params) => {
        const page = params as Page;
        pages.push(page);
        if (pages.length === 1) return {};
        switch (answers[pages.length - 2]) {
          case "lost": return {};
          case "limit": throw new Error("rate_limited");
          case "short": return { epoch: page.epoch, through: page.through - 1 };
          case "same": return { epoch: page.epoch, through: page.since };
          case "ok": return { epoch: page.epoch, through: page.through };
          default: throw new Error("unexpected request");
        }
      };
      await surface["sendIndex"](socket, method, method === "stats.index" ? statsWire : taskWireFor("one", null));
      index.held = held;
      t.mock.timers.tick(701);
      assert.equal(pages.length, answers.length + 1, method);
      assert.equal(pages[0].reset, false);
      assert.equal(pages[1].reset, true);
      assert.equal(pages[1].through === 0, rows === 0);
      if (answers.length > 1) assert.equal(pages[2].reset, false);
      if (answers.length > 2) assert.equal(pages[3].reset, true);
      assert.equal(caughtUp, complete);
      assert.deepEqual(notes.splice(0), complete ? [] : [{ connect: "one", method, error: "index_not_advanced" }]);
    }
    // Only usage rows age out of Stats. Add one after sending so even an empty copy has a deletion to prune.
    stats.apply([{ usage: { rows: [{ day: "2026-11-02", session: "one", thread: 1, person: "lin@example.com",
      account: "cc", runtime: "example", model: "example", calls: 1, input: 10, output: 5, cost: 0.01 }] },
      chats: [{ thread: 1, title: "Chat", agents: [] }] }], [], 0);
    apply(0);
    for (const index of [stats.stats, stats.tasks]) {
      assert.ok(index.since(0, 1000).some(row => row.removed));
      index.held("other", index.rev());
      assert.ok(!index.since(0, 1000).some(row => row.removed), "a closed reader must not pin tombstones");
    }
  } finally {
    t.mock.timers.reset();
    wall.sleep = sleep;
    log.info = info;
    stats.close();
    await rig.close();
  }
});
