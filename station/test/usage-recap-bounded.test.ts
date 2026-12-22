import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Store } from "../src/store/store.ts";
import { Readers } from "../src/read/pool.ts";

test("usageRecap reads bounded [from, to) index range, handles >500 sessions chunked, and isolates viewers", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "station-usage-recap-bounded-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "stillfail.db");
  const store = Store.open(dbPath);

  const at2026 = Date.UTC(2026, 5, 15, 12, 0, 0);
  const at2025 = Date.UTC(2025, 5, 15, 12, 0, 0);
  const at2024 = Date.UTC(2024, 5, 15, 12, 0, 0);

  // Seed 520 sessions owned by lin@example.com (>500 SQL chunk boundary) with system:auto usage in 2026.
  store.db.exec("BEGIN");
  for (let i = 0; i < 520; i++) {
    const key = `lin-s-${i}`;
    store.insertSession({
      key,
      connect: "ember",
      runtime: "claude",
      profile: "cc",
      workspace: `/w/${key}`,
      token: key,
      createdAt: at2026,
      lastActiveAt: at2026,
      createdBy: "lin@example.com",
      ws: null,
    });
  }
  store.insertSession({
    key: "pat-s-0",
    connect: "ember",
    runtime: "claude",
    profile: "cc",
    workspace: "/w/pat-s-0",
    token: "pat-s-0",
    createdAt: at2026,
    lastActiveAt: at2026,
    createdBy: "pat@example.com",
    ws: null,
  });
  store.db.exec("COMMIT");

  const linThread = store.openThreadOf("ember", "CHAT", "2026.1", "Recap 2026 Thread", "lin@example.com", "lin-s-0");
  const patThread = store.openThreadOf("ember", "CHAT", "2026.2", "Pat Private Thread", "pat@example.com", "pat-s-0");

  for (let i = 0; i < 520; i++) {
    store.recordUsage(`/lin-${i}.jsonl`, { session: `lin-s-${i}`, offset: 1, model: null }, "claude", [[
      {
        id: `u-lin-${i}`,
        at: at2026 + i * 1000,
        model: "claude-opus-5-5",
        subagent: false,
        fast: false,
        input: 1000,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWriteLong: 0,
        output: 500,
        calls: 1,
        context: null,
        window: null,
      },
      { turn: null, person: "system:auto", thread: i === 0 ? linThread.id : null, profile: "cc" },
    ]]);
  }
  // Cross-year noise in 2024 and 2025 for lin@example.com (must be excluded from 2026 recap).
  const noiseCalls: unknown[] = [];
  for (let i = 0; i < 400; i++) {
    noiseCalls.push([
      {
        id: `u-noise-${i}`,
        at: (i % 2 === 0 ? at2025 : at2024) + i * 1000,
        model: "claude-opus-5-5",
        subagent: false,
        fast: false,
        input: 50_000,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWriteLong: 0,
        output: 10_000,
        calls: 5,
        context: null,
        window: null,
      },
      { turn: null, person: "lin@example.com", thread: linThread.id, profile: "cc" },
    ]);
  }
  store.recordUsage("/lin-noise.jsonl", { session: "lin-s-0", offset: 400, model: null }, "claude", noiseCalls as never);

  // Pat's 2026 usage (must stay isolated from lin).
  store.recordUsage("/pat-0.jsonl", { session: "pat-s-0", offset: 1, model: null }, "claude", [[
    {
      id: "u-pat-0",
      at: at2026,
      model: "claude-sonnet-5-5",
      subagent: false,
      fast: false,
      input: 2000,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWriteLong: 0,
      output: 1000,
      calls: 7,
      context: null,
      window: null,
    },
    { turn: null, person: "pat@example.com", thread: patThread.id, profile: "cc" },
  ]]);
  store.close();

  const readers = new Readers(dir, 1);
  t.after(() => readers.close());

  const linRaw = await readers.read("usageRecap", {
    year: "2026",
    tz: "0",
    reading: false,
    lang: "en",
    viewer: { sub: "u-lin", email: "lin@example.com", name: "Lin", role: "member", workspace: "ws1", home: true },
  }, "en");
  const linBody = JSON.parse(linRaw);
  assert.equal(linBody.year, 2026);
  assert.equal(linBody.total.calls, 520, "lin must see all 520 chunked 2026 system:auto sessions and 0 cross-year/pat calls");
  assert.equal(linBody.chats.length, 1);
  assert.equal(linBody.chats[0].title, "Recap 2026 Thread");

  const patRaw = await readers.read("usageRecap", {
    year: "2026",
    tz: "0",
    reading: false,
    lang: "en",
    viewer: { sub: "u-pat", email: "pat@example.com", name: "Pat", role: "member", workspace: "ws1", home: true },
  }, "en");
  const patBody = JSON.parse(patRaw);
  assert.equal(patBody.total.calls, 7, "pat must see only pat's 2026 calls");
  assert.equal(patBody.chats.length, 1);
  assert.equal(patBody.chats[0].title, "Pat Private Thread");
});
