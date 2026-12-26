import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { CloudGarden, CloudState } from "../src/cloud/state.ts";
import { readChatFile } from "../src/garden/chat-files.ts";
import {
  MAX_RECORD_BYTES,
  SEGMENT_TARGET_BYTES,
  TRUNCATED_SUFFIX,
  boundRecordSize,
  createAdoptState,
  finalizeAdoptState,
  foldAdoptNdjson,
  frameSegments,
  idempotencyKeyOf,
  monoidChatId,
  monoidEntry,
  monoidLetter,
  monoidLink,
  monoidMeta,
  monoidMetaWireAndHash,
  monoidTurn,
  parseRawPageJson,
  parseRfc3339Ms,
  rfc3339Ms,
  sha256Hex,
  targetKeyOf,
} from "../src/garden/chat-records.ts";
import { GardenChatSync } from "../src/garden/chat-sync.ts";
import { GardenSync, activeGardenBindings, parseCloudGarden } from "../src/garden/index.ts";
import { TURN_SYNC_SEQ_DDL } from "../src/store/schema.ts";
import { installActiveWatches } from "../src/store/watch-jobs.ts";
import { packWorkspace } from "../src/sessions/archive.ts";
import { Store } from "../src/store/store.ts";
import { cloudRestoreInTx } from "../src/store/cloud-archive.ts";
import { dropImport } from "../src/store/handover.ts";
import { settle } from "./hub-fakes.ts";

const TEST_STORE_DDL = `
CREATE TABLE sessions (
  key TEXT PRIMARY KEY,
  ws TEXT,
  runtime TEXT NOT NULL DEFAULT 'claude',
  archived_at INTEGER
);
CREATE TABLE threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  surface TEXT NOT NULL,
  channel TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  title TEXT,
  auto_title TEXT,
  project TEXT,
  tags TEXT,
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  home TEXT,
  default_hidden INTEGER NOT NULL DEFAULT 0,
  cloud_evicted_at INTEGER,
  UNIQUE (surface, channel, thread_ts)
);
CREATE TABLE thread_sessions (
  thread INTEGER NOT NULL,
  session TEXT NOT NULL,
  connect TEXT NOT NULL DEFAULT 'chat',
  joined_at INTEGER NOT NULL,
  left_at INTEGER,
  PRIMARY KEY (thread, session)
);
CREATE INDEX thread_sessions_session ON thread_sessions (session);
CREATE TABLE entries (
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  kind TEXT NOT NULL,
  target INTEGER,
  ts TEXT,
  author_kind TEXT NOT NULL,
  author TEXT NOT NULL,
  text TEXT,
  attachments TEXT,
  card TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (thread, n)
);
CREATE TABLE letters (
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  ts TEXT NOT NULL,
  author_kind TEXT NOT NULL,
  author TEXT NOT NULL,
  text TEXT NOT NULL,
  attachments TEXT,
  at INTEGER NOT NULL,
  letter TEXT NOT NULL,
  PRIMARY KEY (thread, n)
);
CREATE TABLE letter_deliveries (
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  session TEXT NOT NULL,
  delivered_at INTEGER,
  PRIMARY KEY (thread, n, session)
);
CREATE TABLE turns (
  id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'input',
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  outcome TEXT,
  detail TEXT,
  declared TEXT,
  wait_for TEXT,
  need TEXT,
  about_thread INTEGER,
  thread INTEGER
);
CREATE INDEX turns_by_session ON turns (session_key, started_at);
CREATE TABLE runtime_sessions (
  session_key TEXT NOT NULL,
  id TEXT NOT NULL,
  profile TEXT,
  at INTEGER NOT NULL,
  runtime TEXT,
  PRIMARY KEY (session_key, id)
);
CREATE TABLE opened_chats (
  child_station TEXT NOT NULL,
  child TEXT NOT NULL,
  parent_station TEXT NOT NULL,
  parent TEXT NOT NULL,
  key TEXT NOT NULL,
  title TEXT,
  link TEXT,
  state TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (child_station, child)
);
`;

interface MockChat {
  id: string;
  externalChatId: string;
  visibility: string;
  segments: { key: string; body: string }[];
}

interface RecordedRequest {
  method: string;
  path: string;
  auth: string;
  idempotencyKey: string;
  type: string;
  body: string;
}

interface MockGarden {
  origin: string;
  chats: Map<string, MockChat>;
  requests: RecordedRequest[];
  expectedToken: string;
  useBase64Raw: boolean;
  nextStatus: (req: RecordedRequest) => { status: number; body?: string; headers?: Record<string, string> } | null;
  holdCreate?: () => Promise<void>;
  close(): Promise<void>;
}

async function startMockGarden(expectedToken = "tok-good"): Promise<MockGarden> {
  const chats = new Map<string, MockChat>();
  const requests: RecordedRequest[] = [];
  let seq = 0;

  const mock: MockGarden = {
    origin: "",
    chats,
    requests,
    expectedToken,
    useBase64Raw: false,
    nextStatus: () => null,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const rec: RecordedRequest = {
      method: req.method ?? "",
      path: req.url ?? "",
      auth: String(req.headers.authorization ?? ""),
      idempotencyKey: String(req.headers["idempotency-key"] ?? ""),
      type: String(req.headers["content-type"] ?? ""),
      body,
    };
    requests.push(rec);

    const override = mock.nextStatus(rec);
    if (override !== null) {
      res.writeHead(override.status, override.headers ?? { "content-type": "application/json" });
      res.end(override.body ?? "{}");
      return;
    }

    if (rec.auth !== `Bearer ${mock.expectedToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    if (rec.method === "POST" && rec.path === "/api/v1/chats") {
      if (mock.holdCreate) await mock.holdCreate();
      const parsed = JSON.parse(body) as { external_chat_id: string };
      let chat = chats.get(parsed.external_chat_id);
      if (!chat) {
        seq += 1;
        chat = { id: `gc_${seq}`, externalChatId: parsed.external_chat_id, visibility: "private", segments: [] };
        chats.set(parsed.external_chat_id, chat);
      }
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: chat.id, visibility: chat.visibility, segment_count: chat.segments.length }));
      return;
    }

    if (/^\/api\/v1\/chats\/[^/]+\/files(\/missing$|\?)/.test(rec.path)) {
      res.writeHead(rec.method === "PUT" ? 201 : 200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }

    const visMatch = /^\/api\/v1\/chats\/([^/]+)\/visibility$/.exec(rec.path);
    if (rec.method === "POST" && visMatch) {
      const chatId = decodeURIComponent(visMatch[1]!);
      const chat = [...chats.values()].find((c) => c.id === chatId);
      if (!chat) {
        res.writeHead(404);
        res.end();
        return;
      }
      chat.visibility = (JSON.parse(body) as { visibility: string }).visibility;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: chat.id, visibility: chat.visibility }));
      return;
    }

    // Real Garden /raw contract: before_seq and after_seq are PositiveInt (>= 1) and mutually exclusive.
    const rawUrl = new URL(rec.path, "http://127.0.0.1");
    const rawMatch = /^\/api\/v1\/chats\/([^/]+)\/raw$/.exec(rawUrl.pathname);
    if (rec.method === "GET" && rawMatch) {
      const chatId = decodeURIComponent(rawMatch[1]!);
      const chat = [...chats.values()].find((c) => c.id === chatId);
      if (!chat) {
        res.writeHead(404);
        res.end();
        return;
      }
      const beforeRaw = rawUrl.searchParams.get("before_seq");
      const afterRaw = rawUrl.searchParams.get("after_seq");
      const limitRaw = Number(rawUrl.searchParams.get("limit") ?? "100");
      if (beforeRaw !== null && afterRaw !== null) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "before_seq and after_seq are mutually exclusive" }));
        return;
      }
      const parsePos = (v: string | null): number | null => {
        if (v === null) return null;
        if (!/^[1-9]\d*$/.test(v)) return -1;
        return Number(v);
      };
      const beforeSeq = parsePos(beforeRaw);
      const afterSeq = parsePos(afterRaw);
      if (beforeSeq === -1 || afterSeq === -1 || !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 1000) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid pagination params" }));
        return;
      }
      let startIdx = 0;
      let endIdx = chat.segments.length;
      if (beforeSeq !== null) {
        endIdx = Math.min(chat.segments.length, beforeSeq - 1);
        startIdx = Math.max(0, endIdx - limitRaw);
      } else if (afterSeq !== null) {
        startIdx = Math.min(chat.segments.length, afterSeq);
        endIdx = Math.min(chat.segments.length, startIdx + limitRaw);
      } else {
        endIdx = Math.min(chat.segments.length, limitRaw);
      }
      const slice = chat.segments.slice(startIdx, endIdx);
      const ndjson = slice.map((s) => s.body).join("");
      const firstSeq = slice.length > 0 ? startIdx + 1 : null;
      const lastSeq = slice.length > 0 ? endIdx : null;
      const hasMore = afterSeq !== null ? endIdx < chat.segments.length : startIdx > 0;
      const payload = mock.useBase64Raw
        ? { encoding: "base64", raw: Buffer.from(ndjson, "utf8").toString("base64"), first_seq: firstSeq, last_seq: lastSeq, has_more: hasMore }
        : { encoding: "utf-8", raw: ndjson, first_seq: firstSeq, last_seq: lastSeq, has_more: hasMore };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }

    const segMatch = /^\/api\/v1\/chats\/([^/]+)\/segments$/.exec(rec.path);
    if (rec.method === "POST" && segMatch) {
      const chatId = decodeURIComponent(segMatch[1]!);
      const chat = [...chats.values()].find((c) => c.id === chatId);
      if (!chat) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (!chat.segments.some((s) => s.key === rec.idempotencyKey)) {
        chat.segments.push({ key: rec.idempotencyKey, body });
      }
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ segment_count: chat.segments.length }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("expected tcp address");
  mock.origin = `http://127.0.0.1:${addr.port}`;
  return mock;
}

function makeFixture(installTurnSyncSeq = true) {
  const data = mkdtempSync(join(tmpdir(), "stillfail-garden-chat-sync-"));
  const storePath = join(data, "stillfail.db");
  const store = new DatabaseSync(storePath, { timeout: 5000 });
  store.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
  store.exec(TEST_STORE_DDL);
  if (installTurnSyncSeq) store.exec(TURN_SYNC_SEQ_DDL);
  return {
    data,
    storePath,
    store,
    cleanup() {
      try {
        store.close();
      } catch {}
      rmSync(data, { recursive: true, force: true });
    },
  };
}

function makeClock(start = 1_700_000_000_000) {
  let now = start;
  return {
    clock: { now: () => now },
    schedule(_ms: number, _fn: () => void) {
      return () => {};
    },
    advance(ms: number) {
      now += ms;
    },
  };
}

function garden(origin: string, tenant = "acme", handle = "bot", token = "tok-good"): CloudGarden {
  return { origin, tenant_slug: tenant, handle, token };
}

function allRecords(chat: MockChat | undefined): Record<string, unknown>[] {
  if (!chat) return [];
  const out: Record<string, unknown>[] = [];
  for (const seg of chat.segments) {
    for (const line of seg.body.split("\n")) {
      const t = line.trim();
      if (t !== "") out.push(JSON.parse(t) as Record<string, unknown>);
    }
  }
  return out;
}

function baseCloud(overrides: Partial<CloudState> = {}): CloudState {
  return {
    origin: "https://app.still.fail",
    station: "a".repeat(64),
    workspace: "ws-alpha",
    workspace_name: "Alpha",
    name: "Station",
    relay_url: "https://relay.still.fail",
    relay_urls: ["https://relay.still.fail"],
    grant_keys: {},
    peers: [],
    revocations: [],
    ...overrides,
  };
}

test("garden.chat.v1 record encoding matches monoid-garden-spec.pion verbatim", () => {
  assert.equal(monoidChatId("handed:ws1", "chat", "CHAT", "1.2"), "ws1/chat/CHAT/1.2");
  assert.equal(monoidChatId("ws1", "slack:T1", "C9", "3.4"), "ws1/slack:T1/C9/3.4");
  assert.equal(rfc3339Ms(1797266131298), "2026-12-14T16:35:31.298Z");
  assert.equal(rfc3339Ms(5), "1970-01-01T00:00:00.005Z");
  assert.equal(parseRfc3339Ms("2026-12-14T16:35:31.298Z"), 1797266131298);
  assert.equal(parseRfc3339Ms("2026-12-14T18:35:31.298+02:00"), 1797266131298);
  assert.deepEqual(
    monoidEntry(
      { n: 3, kind: "message", author_kind: "agent", author: "chat:c-1", text: "done", at: 0, attachments: '[{"name":"a.png","path":"/u/a.png","size":4}]' },
      ["claude", "u1"],
    ),
    ['{"type":"message","id":"3","at":"1970-01-01T00:00:00.000Z","author":{"kind":"agent","id":"chat:c-1"},"text":"done","attachments":[{"name":"a.png","size":4,"uri":"file:///u/a.png"}],"session":{"runtime":"claude_code","external_session_id":"u1"}}'],
  );
  assert.equal(
    monoidTurn({ id: "t1", session_key: "chat:c-1", declared: "waiting", wait_for: "CI", ended_at: 1000 }, null),
    '{"type":"meta","at":"1970-01-01T00:00:01.000Z","author":{"kind":"agent","id":"chat:c-1"},"status":{"kind":"waiting","text":"CI"}}',
  );
  assert.equal(
    monoidLetter({ n: 4, author_kind: "agent", author: "chat:c-1", text: "hi", at: 0, letter: '{"way":"in","title":"Other"}' }, null, "ws/chat/CHAT/9"),
    '{"type":"message","id":"letter:4","at":"1970-01-01T00:00:00.000Z","author":{"kind":"agent","id":"chat:c-1"},"text":"hi","via":{"kind":"letter","way":"in","peer":{"source":"monoid","external_chat_id":"ws/chat/CHAT/9","title":"Other"}}}',
  );
  assert.deepEqual(
    monoidEntry({ n: 9, kind: "edit", target: 7, author_kind: "station", author: "s", text: null, at: 0 }, null),
    ['{"type":"edit","id":"9","at":"1970-01-01T00:00:00.000Z","author":{"kind":"system","id":"s"},"target":"7","text":null}'],
  );
  assert.equal(
    monoidMeta({ title: null, auto_title: "Auto", project: "Monoid Garden", tags: '["backend"]', archived_at: 5 }, ""),
    '{"type":"meta","labels":["project:Monoid Garden","tag:backend","archived"],"title":"Auto"}',
  );
  assert.equal(
    monoidMeta({ title: "Home", home: "chat:c-1" }, "chat:c-9"),
    '{"type":"meta","labels":[],"title":"Home","key":"chat:c-1","parent":{"source":"monoid","external_chat_id":"chat:c-9"}}',
  );
  assert.ok(monoidLink("chat:c-1", "claude", "u").includes('"runtime":"claude_code"'));
  assert.ok(monoidLink("chat:c-1", "mar", "u").includes('"runtime":"mar"'));
});

test("activeGardenBindings excludes rig and oneway memberships", () => {
  const g = garden("https://monoid.garden");
  const state = baseCloud({
    garden: g,
    joined: [
      { workspace: "ws-ok", workspace_name: "OK", name: "S", peers: [], revocations: [], garden: g },
      { workspace: "ws-oneway", workspace_name: "One", name: "S", peers: [], revocations: [], garden: g, access: "oneway" } as never,
      { workspace: "ws-rig", workspace_name: "Rig", name: "S", peers: [], revocations: [], garden: g, rig: { owner: "u", owner_email: "lin@example.com", owner_name: "Lin", person: "b".repeat(64) } },
    ],
  });
  assert.deepEqual([...activeGardenBindings(state).keys()].sort(), ["ws-alpha", "ws-ok"]);
});

test("1. full backfill (active + archived, PK order), live sync, and permissions", async () => {
  const fx = makeFixture();
  const mock = await startMockGarden();
  const fake = makeClock();
  const sync = new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule });
  try {
    fx.store.exec(`
      INSERT INTO sessions (key, ws, runtime) VALUES ('chat:parent', 'ws-alpha', 'claude'), ('chat:child', 'ws-alpha', 'claude');
      INSERT INTO runtime_sessions (session_key, id, at, runtime) VALUES ('chat:parent', 'rt-p1', 1000, 'claude'), ('chat:child', 'rt-c1', 2000, 'claude');
      INSERT INTO threads (id, surface, channel, thread_ts, title, project, tags, archived_at, created_at, home) VALUES
        (1, 'chat', 'CHAT', '1.0', 'Parent', 'Core', '["sync"]', 9999, 200, 'chat:parent'),
        (2, 'chat', 'CHAT', '2.0', 'Child', NULL, NULL, NULL, 100, 'chat:child');
      INSERT INTO thread_sessions (thread, session, joined_at) VALUES (1, 'chat:parent', 200), (2, 'chat:child', 100);
      INSERT INTO opened_chats (child_station, child, parent_station, parent, key, created_at) VALUES ('', 'chat:child', '', 'chat:parent', 'k1', 100);
      INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (1, 1, 'message', 'person', 'lin@example.com', 'hello', 1000);
      INSERT INTO entries (thread, n, kind, target, author_kind, author, text, at) VALUES (1, 2, 'edit', 1, 'person', 'lin@example.com', 'hello edited', 1100);
      INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (2, 1, 'message', 'agent', 'chat:child', 'working', 2000);
      INSERT INTO letters (thread, n, ts, author_kind, author, text, at, letter)
        VALUES (2, 1, 'l1', 'agent', 'chat:parent', 'please check', 2100, '{"way":"in","title":"Parent","link":"https://example.com/sessions/chat%3Aparent"}');
      INSERT INTO letter_deliveries (thread, n, session) VALUES (2, 1, 'chat:child');
      INSERT INTO turns (id, session_key, started_at, ended_at, declared, need, thread) VALUES ('turn-1', 'chat:child', 2000, 2200, 'need_human', 'approve', 2);
    `);

    sync.syncBindings("ws-alpha", new Map([["ws-alpha", garden(mock.origin)]]));
    await sync.flushNow();

    const creates = mock.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/chats");
    assert.deepEqual(
      creates.map((r) => (JSON.parse(r.body) as { external_chat_id: string }).external_chat_id),
      ["ws-alpha/chat/CHAT/1.0", "ws-alpha/chat/CHAT/2.0"],
    );
    const parentRecs = allRecords(mock.chats.get("ws-alpha/chat/CHAT/1.0"));
    assert.ok(parentRecs.some((r) => r.type === "meta" && r.title === "Parent" && Array.isArray(r.labels) && r.labels.includes("archived")));
    assert.ok(parentRecs.some((r) => r.type === "edit" && r.target === "1" && r.text === "hello edited"));
    const childRecs = allRecords(mock.chats.get("ws-alpha/chat/CHAT/2.0"));
    assert.ok(childRecs.some((r) => r.type === "meta" && (r.parent as { external_chat_id: string })?.external_chat_id === "chat:parent"));
    assert.ok(childRecs.some((r) => r.type === "message" && r.id === "letter:1" && (r.via as { peer: { external_chat_id: string } })?.peer.external_chat_id === "ws-alpha/chat/CHAT/1.0"));

    if (process.platform !== "win32") {
      assert.equal(statSync(join(fx.data, "garden")).mode & 0o777, 0o700);
      assert.equal(statSync(join(fx.data, "garden", "chat-sync.db")).mode & 0o777, 0o600);
    }
    assert.equal(sync.getTarget(targetKeyOf("ws-alpha", mock.origin, "acme", "bot"))?.backfill_done, 1);

    // Chats sent before their pages were known are read again, and each names its own.
    sync.syncBindings("ws-alpha", new Map([["ws-alpha", garden(mock.origin)]]), (ws) => `https://app.example.com/o/${ws}/st-1/`);
    await sync.flushNow();
    assert.deepEqual(
      ["1.0", "2.0"].map((ts) => allRecords(mock.chats.get(`ws-alpha/chat/CHAT/${ts}`)).at(-1)?.url),
      ["https://app.example.com/o/ws-alpha/st-1/chat%3Aparent", "https://app.example.com/o/ws-alpha/st-1/chat%3Achild"],
    );
  } finally {
    await sync.stop();
    await mock.close();
    fx.cleanup();
  }
});

test("2. memberless Feishu thread never leaks to home workspace; multi-ws isolates strictly", async () => {
  const fx = makeFixture();
  const mockA = await startMockGarden("tok-a");
  const mockB = await startMockGarden("tok-b");
  const fake = makeClock();
  const sync = new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule });
  try {
    fx.store.exec(`
      INSERT INTO sessions (key, ws) VALUES ('s-a', 'ws-alpha'), ('s-b', 'ws-beta');
      INSERT INTO threads (id, surface, channel, thread_ts, created_at, home) VALUES
        (1, 'chat', 'CHAT', 'a1', 100, 's-a'),
        (2, 'chat', 'CHAT', 'b1', 101, 's-b'),
        (3, 'feishu:bot1', 'oc_1', 'om_orphan', 102, NULL);
      INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES
        (1, 1, 'message', 'person', 'lin@example.com', 'alpha', 100),
        (2, 1, 'message', 'person', 'lin@example.com', 'beta', 101),
        (3, 1, 'message', 'person', 'ext_user', 'must-not-leak', 102);
    `);

    sync.syncBindings(
      "ws-alpha",
      new Map([
        ["ws-alpha", garden(mockA.origin, "ta", "ba", "tok-a")],
        ["ws-beta", garden(mockB.origin, "tb", "bb", "tok-b")],
      ]),
    );
    await sync.flushNow();
    assert.deepEqual([...mockA.chats.keys()], ["ws-alpha/chat/CHAT/a1"]);
    assert.deepEqual([...mockB.chats.keys()], ["ws-beta/chat/CHAT/b1"]);
  } finally {
    await sync.stop();
    await mockA.close();
    await mockB.close();
    fx.cleanup();
  }
});

test("3. skips handed/coming/retired and cloud-evicted threads until restored", async () => {
  const fx = makeFixture();
  const mock = await startMockGarden();
  const fake = makeClock();
  const sync = new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule });
  try {
    fx.store.exec(`
      INSERT INTO sessions (key, ws) VALUES ('s-h', 'handed:ws-alpha'), ('s-c', 'coming:ws-alpha'), ('s-r', 'retired:ws-alpha'), ('s-ev', 'ws-alpha');
      INSERT INTO threads (id, surface, channel, thread_ts, created_at, home, cloud_evicted_at) VALUES
        (1, 'chat', 'CHAT', 'h1', 100, 's-h', NULL),
        (2, 'chat', 'CHAT', 'c1', 101, 's-c', NULL),
        (3, 'chat', 'CHAT', 'r1', 102, 's-r', NULL),
        (4, 'chat', 'CHAT', 'ev1', 103, 's-ev', 5000);
      INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES
        (1, 1, 'message', 'person', 'lin@example.com', 'skip', 100),
        (2, 1, 'message', 'person', 'lin@example.com', 'skip', 101),
        (3, 1, 'message', 'person', 'lin@example.com', 'skip', 102),
        (4, 1, 'message', 'person', 'lin@example.com', 'restored', 103);
    `);

    sync.syncBindings("ws-alpha", new Map([["ws-alpha", garden(mock.origin)]]));
    await sync.flushNow();
    assert.equal(mock.chats.size, 0);

    fx.store.exec("UPDATE threads SET cloud_evicted_at = NULL WHERE id = 4");
    sync.markChange({ type: "thread", id: 4, entries: [], quiet: true });
    await sync.flushNow();
    assert.deepEqual([...mock.chats.keys()], ["ws-alpha/chat/CHAT/ev1"]);
  } finally {
    await sync.stop();
    await mock.close();
    fx.cleanup();
  }
});

test("4. real Garden /raw JSON pagination (before_seq=2, after_seq=1, base64) adopts with zero duplicates", async () => {
  const fx = makeFixture();
  const mock = await startMockGarden();
  mock.useBase64Raw = true;
  const fake = makeClock();
  const sync = new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule });
  try {
    fx.store.exec(`
      INSERT INTO sessions (key, ws, runtime) VALUES ('s-1', 'ws-alpha', 'claude');
      INSERT INTO runtime_sessions (session_key, id, at, runtime) VALUES ('s-1', 'rt-1', 100, 'claude');
      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home) VALUES (1, 'chat', 'CHAT', 'adopt-1', 'Adopted', 100, 's-1');
      INSERT INTO thread_sessions (thread, session, joined_at) VALUES (1, 's-1', 100);
      INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES
        (1, 1, 'message', 'person', 'lin@example.com', 'm1', 100),
        (1, 2, 'message', 'agent', 's-1', 'm2', 200),
        (1, 3, 'message', 'person', 'lin@example.com', 'm3-delta', 300);
      INSERT INTO turns (id, session_key, started_at, ended_at, declared, detail, thread)
        VALUES ('t-old', 's-1', 200, 220, 'all_done', 'old', 1), ('t-new', 's-1', 300, 320, 'all_done', 'new', 1);
    `);

    const seg0 = [monoidMeta({ title: "Adopted", home: "s-1" }, ""), monoidLink("s-1", "claude", "rt-1"), ...monoidEntry({ n: 1, kind: "message", author_kind: "person", author: "lin@example.com", text: "m1", at: 100 }, null)].join("\n") + "\n";
    const seg1 = [...monoidEntry({ n: 2, kind: "message", author_kind: "agent", author: "s-1", text: "m2", at: 200 }, ["claude", "rt-1"]), monoidTurn({ id: "t-old", session_key: "s-1", declared: "all_done", detail: "old", ended_at: 220 }, ["claude", "rt-1"])].join("\n") + "\n";
    mock.chats.set("ws-alpha/chat/CHAT/adopt-1", {
      id: "gc_pre",
      externalChatId: "ws-alpha/chat/CHAT/adopt-1",
      visibility: "tenant",
      segments: [{ key: "k0", body: seg0 }, { key: "k1", body: seg1 }],
    });

    sync.syncBindings("ws-alpha", new Map([["ws-alpha", garden(mock.origin)]]));
    await sync.flushNow();

    const rawGets = mock.requests.filter((r) => r.method === "GET" && r.path.includes("/raw?"));
    assert.deepEqual(rawGets.map((r) => r.path), [
      "/api/v1/chats/gc_pre/raw?before_seq=2&limit=1",
      "/api/v1/chats/gc_pre/raw?after_seq=1&limit=100",
    ]);
    assert.equal(mock.chats.get("ws-alpha/chat/CHAT/adopt-1")!.segments.length, 3);
    const delta = mock.chats.get("ws-alpha/chat/CHAT/adopt-1")!.segments[2]!.body.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(delta.some((r) => r.id === "1" || r.id === "2"), false);
    assert.ok(delta.some((r) => r.id === "3" && r.text === "m3-delta"));
    assert.ok(delta.some((r) => r.type === "meta" && (r.status as { text: string })?.text === "new"));
  } finally {
    await sync.stop();
    await mock.close();
    fx.cleanup();
  }
});

test("5. 429 pauses target without advancing backfill; crash-saved outbox replays verbatim on restart", async () => {
  const fx = makeFixture();
  const mock = await startMockGarden();
  const fake = makeClock();
  let failMode: "429" | "none" = "429";
  mock.nextStatus = (req) => {
    if (failMode === "429" && req.method === "POST" && req.path.endsWith("/segments")) {
      return { status: 429, headers: { "retry-after": "10" }, body: '{"error":"rate_limited"}' };
    }
    return null;
  };
  const sync1 = new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule });
  try {
    fx.store.exec(`
      INSERT INTO sessions (key, ws) VALUES ('s-1', 'ws-alpha');
      INSERT INTO threads (id, surface, channel, thread_ts, created_at, home) VALUES
        (1, 'chat', 'CHAT', 'p1', 100, 's-1'), (2, 'chat', 'CHAT', 'p2', 101, 's-1');
      INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES
        (1, 1, 'message', 'person', 'lin@example.com', 'first', 100),
        (2, 1, 'message', 'person', 'lin@example.com', 'second-thread', 101);
    `);

    const g = garden(mock.origin);
    sync1.syncBindings("ws-alpha", new Map([["ws-alpha", g]]));
    await sync1.flushNow();

    const tk = targetKeyOf("ws-alpha", mock.origin, "acme", "bot");
    const saved = sync1.getCursor(tk, 1)!;
    assert.ok(saved.pending_key !== "" && saved.next_retry_at > 0);
    assert.equal(saved.retries, 0, "target-level 429 must not increment thread retries");
    assert.equal(sync1.getTarget(tk)?.last_backfill_thread, 0, "429 must not advance backfill");
    assert.equal(mock.chats.has("ws-alpha/chat/CHAT/p2"), false, "thread 2 paused with target");
    await sync1.stop();

    failMode = "none";
    fake.advance(15_000);
    const sync2 = new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule });
    try {
      sync2.syncBindings("ws-alpha", new Map([["ws-alpha", g]]));
      await sync2.flushNow();
      const segPosts = mock.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/chats/gc_1/segments");
      assert.equal(segPosts.length, 2);
      assert.equal(segPosts[0]!.idempotencyKey, segPosts[1]!.idempotencyKey);
      assert.equal(segPosts[0]!.body, segPosts[1]!.body);
      assert.ok(mock.chats.has("ws-alpha/chat/CHAT/p2"));
    } finally {
      await sync2.stop();
    }
  } finally {
    await sync1.stop();
    await mock.close();
    fx.cleanup();
  }
});

test("6. 404 resets watermarks for full re-upload; 401 rotates token without re-backfill", async () => {
  const fx = makeFixture();
  const mock = await startMockGarden("tok-1");
  const fake = makeClock();
  const sync = new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule });
  try {
    fx.store.exec(`
      INSERT INTO sessions (key, ws) VALUES ('s-1', 'ws-alpha');
      INSERT INTO threads (id, surface, channel, thread_ts, created_at, home) VALUES (1, 'chat', 'CHAT', 'r404', 100, 's-1');
      INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (1, 1, 'message', 'person', 'lin@example.com', 'orig', 100);
    `);

    sync.syncBindings("ws-alpha", new Map([["ws-alpha", garden(mock.origin, "acme", "bot", "tok-1")]]));
    await sync.flushNow();
    const tk = targetKeyOf("ws-alpha", mock.origin, "acme", "bot");
    assert.equal(sync.getTarget(tk)?.backfill_done, 1);

    // Remote chat wiped -> returns 404 on next segment POST -> resets watermarks & re-uploads entry 1 + 2.
    mock.chats.clear();
    fx.store.exec("INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (1, 2, 'message', 'person', 'lin@example.com', 'next', 200)");
    sync.markThreadDirty(1);
    await sync.flushNow();
    assert.equal(sync.getCursor(tk, 1)?.entry_n, 0, "404 resets cursor watermarks");

    fake.advance(5_000);
    await sync.flushNow();
    const recs = allRecords(mock.chats.get("ws-alpha/chat/CHAT/r404"));
    assert.ok(recs.some((r) => r.id === "1" && r.text === "orig"));
    assert.ok(recs.some((r) => r.id === "2" && r.text === "next"));

    // Rotate token after 401 -> resumes with same target_key and backfill_done stays 1.
    mock.expectedToken = "tok-2";
    fx.store.exec("INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (1, 3, 'message', 'person', 'lin@example.com', 'after401', 300)");
    sync.markThreadDirty(1);
    await sync.flushNow();
    sync.syncBindings("ws-alpha", new Map([["ws-alpha", garden(mock.origin, "acme", "bot", "tok-2")]]));
    await sync.flushNow();
    assert.equal(sync.getTarget(tk)?.backfill_done, 1);
    assert.ok(allRecords(mock.chats.get("ws-alpha/chat/CHAT/r404")).some((r) => r.id === "3"));
  } finally {
    await sync.stop();
    await mock.close();
    fx.cleanup();
  }
});

test("7. moved cross-station return resets cursor and re-adopts; GardenSync cancels synchronously past slow MCP", async () => {
  const fx = makeFixture();
  const mock = await startMockGarden();
  const fake = makeClock();
  let releaseMcp = () => {};
  let mcpEntered = () => {};
  const mcpEnteredPromise = new Promise<void>((resolve) => { mcpEntered = resolve; });
  let releaseCreate = () => {};
  let createStarted = () => {};
  const startedPromise = new Promise<void>((resolve) => { createStarted = resolve; });
  const slowMcp = {
    setDynamicServer: () => new Promise<void>((resolve) => { releaseMcp = resolve; mcpEntered(); }),
    clearDynamicServer: async () => {},
  };
  const sync = new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule });
  try {
    fx.store.exec(`
      INSERT INTO sessions (key, ws) VALUES ('s-1', 'ws-alpha');
      INSERT INTO threads (id, surface, channel, thread_ts, created_at, home) VALUES (1, 'chat', 'CHAT', 'm1', 100, 's-1');
      INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (1, 1, 'message', 'person', 'lin@example.com', 'from-a', 100);
    `);

    sync.syncBindings("ws-alpha", new Map([["ws-alpha", garden(mock.origin, "t-a", "bot")]]));
    await sync.flushNow();
    // Simulate station B having written entry 2 to Garden while thread was moved away.
    const chat = mock.chats.get("ws-alpha/chat/CHAT/m1")!;
    chat.segments.push({ key: "from-b", body: monoidEntry({ n: 2, kind: "message", author_kind: "person", author: "lin@example.com", text: "from-b", at: 200 }, null).join("\n") + "\n" });
    fx.store.exec("INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (1, 2, 'message', 'person', 'lin@example.com', 'from-b', 200), (1, 3, 'message', 'person', 'lin@example.com', 'back-on-a', 300)");
    sync.markChange({ type: "moved", key: "s-1", station: null, ws: "ws-alpha", thread: 1, there: null });
    await sync.flushNow();
    assert.equal(chat.segments.length, 3, "re-adopted entry 2 and uploaded only entry 3");
    assert.ok(chat.segments[2]!.body.includes('"back-on-a"'));
    assert.equal(chat.segments[2]!.body.includes('"from-b"'), false);

    // Synchronous disconnect cancellation even while slow MCP blocks GardenSync.#chain.
    mock.holdCreate = () => {
      createStarted?.();
      return new Promise<void>((resolve) => { releaseCreate = resolve; });
    };
    const gardenSync = new GardenSync(fx.data, slowMcp, sync);
    const pConnect = gardenSync.sync(baseCloud({ garden: garden(mock.origin, "t-b", "bot") }));
    const inFlight = sync.flushNow();
    await Promise.all([startedPromise, mcpEnteredPromise]);
    // Call disconnect while pConnect is actively blocked inside slowMcp!
    const pDisconnect = gardenSync.sync(baseCloud({ garden: undefined }));
    releaseCreate?.();
    await inFlight;
    releaseMcp?.();
    await pConnect;
    await pDisconnect;
    assert.equal(sync.getCursor(targetKeyOf("ws-alpha", mock.origin, "t-b", "bot"), 1), null);
  } finally {
    releaseCreate?.();
    releaseMcp?.();
    await sync.stop();
    await mock.close();
    fx.cleanup();
  }
});

test("8. 201 entries + done turn preserves chronological barrier ordering", async () => {
  const fx = makeFixture();
  const mock = await startMockGarden();
  const fake = makeClock();
  const sync = new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule });
  try {
    fx.store.exec(`
      INSERT INTO sessions (key, ws) VALUES ('s-1', 'ws-alpha');
      INSERT INTO threads (id, surface, channel, thread_ts, created_at, home) VALUES (1, 'chat', 'CHAT', 'b201', 100, 's-1');
    `);
    const ins = fx.store.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (1, ?, 'message', 'person', 'lin@example.com', ?, ?)");
    for (let i = 1; i <= 201; i++) ins.run(i, `msg-${i}`, 1000 + i);
    fx.store.exec("INSERT INTO turns (id, session_key, started_at, ended_at, declared, detail, thread) VALUES ('t-end', 's-1', 1000, 1300, 'all_done', 'done', 1)");

    sync.syncBindings("ws-alpha", new Map([["ws-alpha", garden(mock.origin)]]));
    await sync.flushNow();

    const recs = allRecords(mock.chats.get("ws-alpha/chat/CHAT/b201"));
    const idx201 = recs.findIndex((r) => r.type === "message" && r.id === "201");
    const idxDone = recs.findIndex((r) => r.type === "meta" && (r.status as { kind: string })?.kind === "done");
    assert.ok(idx201 >= 0 && idxDone > idx201, `entry 201 (${idx201}) must precede done turn (${idxDone})`);
  } finally {
    await sync.stop();
    await mock.close();
    fx.cleanup();
  }
});

test("9. EXPLAIN QUERY PLAN uses turn_sync_seq_thread; empty thread skipped; oversized record truncated", async (t) => {
  const fx = makeFixture();
  const mock = await startMockGarden();
  const fake = makeClock();
  // Garden's own limits, 64 times smaller: a record of 12 MB took seconds, in which the server ended the idle connection.
  const maxRecordBytes = MAX_RECORD_BYTES / 64;
  const sync = new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule, maxRecordBytes, segmentTargetBytes: SEGMENT_TARGET_BYTES / 64 });
  try {
    const plan = fx.store
      .prepare(
        "EXPLAIN QUERY PLAN SELECT s.seq AS sync_seq, t.id, t.session_key, t.declared, t.ended_at, t.need, t.wait_for, t.detail, t.thread, t.about_thread " +
          "FROM turn_sync_seq s JOIN turns t ON t.id = s.turn_id WHERE s.thread_id = ? AND s.seq > ? ORDER BY s.seq ASC LIMIT ?",
      )
      .all(1, 0, 201) as unknown as Array<{ detail: string }>;
    const summary = plan.map((r) => r.detail).join(" | ");
    assert.ok(summary.includes("turn_sync_seq_thread"), summary);
    assert.ok(!/\bSCAN\b/i.test(summary), summary);

    fx.store.exec("INSERT INTO sessions (key, ws) VALUES ('s-empty', 'ws-alpha'); INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home) VALUES (1, 'chat', 'CHAT', 'empty-1', 'Quiet', 100, 's-empty');");
    sync.syncBindings("ws-alpha", new Map([["ws-alpha", garden(mock.origin)]]));
    await sync.flushNow();
    assert.equal(mock.chats.size, 0);

    fx.store.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (1, 1, 'message', 'person', 'lin@example.com', ?, 500)").run("x".repeat(maxRecordBytes + 3_000));
    sync.markThreadDirty(1);
    const stringify = t.mock.method(JSON, "stringify");
    await sync.flushNow();
    const cuts = stringify.mock.calls.filter(({ arguments: [v] }) => String((v as { text?: unknown } | null)?.text).endsWith(TRUNCATED_SUFFIX));
    stringify.mock.restore();
    // (once to know what is beside the text, once to write it; not again for the segment after the chat's own line)
    assert.equal(cuts.length, 2, "the record is cut once");
    const msg = allRecords(mock.chats.get("ws-alpha/chat/CHAT/empty-1")).find((r) => r.type === "message" && r.id === "1")!;
    assert.ok(typeof msg.text === "string" && msg.text.endsWith(TRUNCATED_SUFFIX));
    assert.ok(Buffer.byteLength(JSON.stringify(msg), "utf8") <= maxRecordBytes);

    // Pure helpers sanity.
    const framed = frameSegments([boundRecordSize(JSON.stringify({ type: "message", id: "1", text: "😀".repeat(100) }), 200)], 200, 200);
    assert.ok(Buffer.byteLength(framed[0]!, "utf8") <= 201);
    const parsed = parseRawPageJson('{"encoding":"utf-8","raw":"{\\"type\\":\\"message\\",\\"id\\":\\"7\\"}\\n","first_seq":1,"last_seq":1,"has_more":false}')!;
    const acc = createAdoptState();
    foldAdoptNdjson(acc, parsed.ndjson, parsed.lastSeq);
    assert.equal(finalizeAdoptState(acc, 1).entry_n, 7);
    assert.equal(idempotencyKeyOf("a", "p", 0, 1, 0, 0, 0, 1), `${sha256Hex("monoid-chat-v1:a:p")}:e0-1_l0-0_t0_m1`);
  } finally {
    await sync.stop();
    await mock.close();
    fx.cleanup();
  }
});

test("10. R3 regressions: title A->B->A post-adopt, same-ms 201 barrier, >8 unbound dirty, 503 Retry-After 600s, adaptive /raw, memory pressure & outbox reclaim", async () => {
  const fx = makeFixture();
  const mock = await startMockGarden();
  const fake = makeClock();
  let memPressed = true;
  let fail503Once = false;
  mock.nextStatus = (req) => {
    if (fail503Once && req.method === "POST" && req.path.endsWith("/segments")) {
      fail503Once = false;
      return { status: 503, headers: { "retry-after": "600" }, body: '{"error":"overloaded"}' };
    }
    return null;
  };
  const sync = new GardenChatSync(fx.data, {
    storePath: fx.storePath,
    clock: fake.clock,
    schedule: fake.schedule,
    isMemoryPressed: () => memPressed,
    rawAdoptMaxBytes: 512,
  });
  try {
    // Seed 9 threads: 1..8 belong to unlinked ws-other, 9 belongs to linked ws-alpha (tests Astra P1-4).
    fx.store.exec("INSERT INTO sessions (key, ws) VALUES ('s-other', 'ws-other'), ('s-a', 'ws-alpha');");
    for (let i = 1; i <= 8; i++) {
      fx.store.prepare("INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home) VALUES (?, 'chat', 'CHAT', ?, ?, 100, 's-other')").run(i, `o${i}`, `Other${i}`);
      fx.store.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (?, 1, 'message', 'person', 'lin@example.com', 'o', 100)").run(i);
    }
    fx.store.exec(`
      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home) VALUES
        (9, 'chat', 'CHAT', 'ninth', 'A', 100, 's-a'),
        (10, 'chat', 'CHAT', 'samems', 'SameMs', 100, 's-a');
      INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (9, 1, 'message', 'person', 'lin@example.com', 'm1', 100);
    `);
    const ins10 = fx.store.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (10, ?, 'message', 'person', 'lin@example.com', 'x', 1000)");
    for (let i = 1; i <= 201; i++) ins10.run(i);
    fx.store.exec("INSERT INTO turns (id, session_key, started_at, ended_at, declared, detail, thread) VALUES ('t-same', 's-a', 900, 1000, 'all_done', 'done', 10)");

    // Pre-populate thread 9 on Garden with 10 segments (> rawAdoptMaxBytes=512 when fetched together -> forces 100->8->1 shrink)
    // ending with title 'B' after earlier title 'A' so reverting title back to 'A' must produce a new Idempotency-Key (m11).
    const preSegs: { key: string; body: string }[] = [];
    preSegs.push({ key: "k1", body: `${monoidMeta({ title: "A", home: "s-a" }, "")}\n${monoidEntry({ n: 1, kind: "message", author_kind: "person", author: "lin@example.com", text: "m1", at: 100 }, null).join("\n")}\n` });
    for (let s = 2; s <= 9; s++) {
      preSegs.push({ key: `k${s}`, body: `${monoidLink("s-a", "claude", `rt-${"z".repeat(40)}-${s}`)}\n` });
    }
    preSegs.push({ key: "k10", body: `${monoidMeta({ title: "B", home: "s-a" }, "")}\n` });
    mock.chats.set("ws-alpha/chat/CHAT/ninth", {
      id: "gc_9",
      externalChatId: "ws-alpha/chat/CHAT/ninth",
      visibility: "tenant",
      segments: preSegs,
    });

    const gA = garden(mock.origin, "acme", "bot");
    sync.syncBindings("ws-alpha", new Map([["ws-alpha", gA]]));

    // Memory pressure pauses backfill (thread 10 should NOT backfill yet), while live dirty still works!
    await sync.flushNow();
    assert.equal(mock.chats.has("ws-alpha/chat/CHAT/samems"), false, "memory pressure pauses backfill");

    // Queue 8 unbound dirty threads before thread 9: thread 9 must NOT be stranded.
    for (let i = 1; i <= 9; i++) sync.markThreadDirty(i);
    await sync.flushNow();
    const chat9 = mock.chats.get("ws-alpha/chat/CHAT/ninth")!;
    assert.equal(chat9.segments.length, 11, "adaptive /raw adopted 10 segs and reverted title B->A with fresh meta_seq=11");
    assert.ok(chat9.segments[10]!.key.endsWith("_m11"), `expected _m11 key, got ${chat9.segments[10]!.key}`);
    assert.ok(chat9.segments[10]!.body.includes('"title":"A"'));
    const rawPaths = mock.requests.filter((r) => r.method === "GET" && r.path.includes("/raw?")).map((r) => r.path);
    assert.ok(rawPaths.some((p) => p.includes("limit=8")) || rawPaths.some((p) => p.includes("limit=1")), `expected adaptive shrink in ${rawPaths.join(", ")}`);

    // Release memory pressure -> thread 10 backfills with same-ms barrier keeping entry 201 before done!
    memPressed = false;
    await sync.flushNow();
    const recs10 = allRecords(mock.chats.get("ws-alpha/chat/CHAT/samems"));
    const idx201 = recs10.findIndex((r) => r.type === "message" && r.id === "201");
    const idxDone = recs10.findIndex((r) => r.type === "meta" && (r.status as { kind: string })?.kind === "done");
    assert.ok(idx201 >= 0 && idxDone > idx201, `same-ms entry 201 (${idx201}) must precede done (${idxDone})`);

    // 503 with Retry-After: 600 must pause target for full 600s (not clamped to 300s).
    fail503Once = true;
    fx.store.exec("INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (9, 2, 'message', 'person', 'lin@example.com', 'after-503', 2000)");
    sync.markThreadDirty(9);
    await sync.flushNow();
    const countAfter503 = mock.requests.length;
    fake.advance(400_000);
    await sync.flushNow();
    assert.equal(mock.requests.length, countAfter503, "503 Retry-After 600s must still be paused at 400s");
    fake.advance(250_000);
    await sync.flushNow();
    assert.ok(allRecords(chat9).some((r) => r.id === "2" && r.text === "after-503"), "resumed after 600s Retry-After");
  } finally {
    await sync.stop();
    await mock.close();
    fx.cleanup();
  }
});

test("11. inactive target outbox reclamation frees global outbox cap for active targets", async () => {
  const fx = makeFixture();
  const mockA = await startMockGarden("tok-a");
  const mockB = await startMockGarden("tok-b");
  const fake = makeClock();
  mockA.nextStatus = (req) =>
    req.method === "POST" && req.path.endsWith("/segments") ? { status: 503, body: '{"error":"down"}' } : null;
  const sync = new GardenChatSync(fx.data, {
    storePath: fx.storePath,
    clock: fake.clock,
    schedule: fake.schedule,
    outboxMaxBytes: 700,
  });
  try {
    fx.store.exec(`
      INSERT INTO sessions (key, ws) VALUES ('s-a', 'ws-alpha'), ('s-b', 'ws-beta');
      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home) VALUES
        (1, 'chat', 'CHAT', 'a1', 'Alpha', 100, 's-a'),
        (2, 'chat', 'CHAT', 'b1', 'Beta', 100, 's-b');
      INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES
        (1, 1, 'message', 'person', 'lin@example.com', '${"a".repeat(260)}', 100),
        (2, 1, 'message', 'person', 'lin@example.com', '${"b".repeat(260)}', 100);
    `);
    const gA = garden(mockA.origin, "ta", "ba", "tok-a");
    const gB = garden(mockB.origin, "tb", "bb", "tok-b");
    sync.syncBindings("ws-alpha", new Map([["ws-alpha", gA]]));
    await sync.flushNow();
    const tkA = targetKeyOf("ws-alpha", mockA.origin, "ta", "ba");
    assert.ok((sync.getCursor(tkA, 1)?.pending_payload.length ?? 0) > 250, "ws-alpha pinned >250B in outbox on 503");

    // Disconnect ws-alpha and connect ws-beta: reclaiming inactive ws-alpha outbox lets ws-beta sync!
    sync.syncBindings("ws-alpha", new Map([["ws-beta", gB]]));
    await sync.flushNow();
    assert.equal(mockB.chats.size, 1, "ws-beta synced after reclaiming disconnected ws-alpha outbox");
    assert.equal(sync.getCursor(tkA, 1)?.pending_key, "", "disconnected ws-alpha pending row converted to re-adopt marker");
    assert.equal(sync.getCursor(tkA, 1)?.garden_chat_id, "");
  } finally {
    await sync.stop();
    await mockA.close();
    await mockB.close();
    fx.cleanup();
  }
});

test("12. /raw timeout shrinks persisted adopt limit, single-seg oversize quarantines only that thread, and shared-session turns index is O(N)", async () => {
  const fx = makeFixture();
  const mock = await startMockGarden();
  const fake = makeClock();
  let failBigRawOnce = true;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (failBigRawOnce && url.includes("/raw?after_seq=1&limit=100")) {
      failBigRawOnce = false;
      throw new DOMException("timed out", "TimeoutError");
    }
    return globalThis.fetch(input, init);
  };
  const sync = new GardenChatSync(fx.data, {
    storePath: fx.storePath,
    clock: fake.clock,
    schedule: fake.schedule,
    fetchImpl,
    rawAdoptMaxBytes: 900,
  });
  try {
    // Seed 1) thread 1 with 3 remote segments (first /raw limit=100 times out -> retry MUST use limit=8),
    // 2) thread 2 with a single remote segment > 900B (quarantined 413 without pausing target),
    // 3) threads 3..12 sharing one session 's-shared' with 1 turn each (indexed once via thread_turn_refs).
    fx.store.exec("INSERT INTO sessions (key, ws) VALUES ('s-adopt', 'ws-alpha'), ('s-huge', 'ws-alpha'), ('s-shared', 'ws-alpha')");
    fx.store.exec(`
      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home) VALUES
        (1, 'chat', 'CHAT', 'timeout-adopt', 'Timeout Adopt', 100, 's-adopt'),
        (2, 'chat', 'CHAT', 'huge-seg', 'Huge Seg', 110, 's-huge');
      INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES
        (1, 1, 'message', 'person', 'lin@example.com', 'e1', 100),
        (1, 2, 'message', 'person', 'lin@example.com', 'e2', 200),
        (2, 1, 'message', 'person', 'lin@example.com', 'h1', 110);
    `);
    for (let i = 3; i <= 12; i++) {
      fx.store.prepare("INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home) VALUES (?, 'chat', 'CHAT', ?, 'Shared', ?, 's-shared')").run(i, `sh-${i}`, 200 + i);
      fx.store.prepare("INSERT INTO turns (id, session_key, started_at, ended_at, declared, detail, thread) VALUES (?, 's-shared', ?, ?, 'all_done', 'ok', ?)").run(`turn-${i}`, 200 + i * 10, 205 + i * 10, i);
    }

    // Pre-populate thread 1 (3 small segs) and thread 2 (1 huge 1200B seg).
    mock.chats.set("ws-alpha/chat/CHAT/timeout-adopt", {
      id: "chat-timeout-adopt",
      externalChatId: "ws-alpha/chat/CHAT/timeout-adopt",
      visibility: "tenant",
      segments: [
        { key: "s1", body: `${JSON.stringify({ type: "meta", labels: [], title: "Timeout Adopt", key: "s-adopt" })}\n` },
        { key: "s2", body: `${JSON.stringify({ type: "message", id: "1", at: "1970-01-01T00:00:00.100Z", author: { kind: "human", id: "lin@example.com" }, text: "e1" })}\n` },
        { key: "s3", body: `${JSON.stringify({ type: "meta", at: "1970-01-01T00:00:00.150Z", status: { kind: "done", text: "ok" } })}\n` },
      ],
    });
    mock.chats.set("ws-alpha/chat/CHAT/huge-seg", {
      id: "chat-huge-seg",
      externalChatId: "ws-alpha/chat/CHAT/huge-seg",
      visibility: "tenant",
      segments: [
        { key: "h1", body: `${JSON.stringify({ type: "message", id: "1", at: "1970-01-01T00:00:00.110Z", author: { kind: "human", id: "lin@example.com" }, text: "Z".repeat(1200) })}\n` },
      ],
    });

    const gA = garden(mock.origin);
    const tk = targetKeyOf("ws-alpha", mock.origin, "acme", "bot");
    sync.syncBindings("ws-alpha", new Map([["ws-alpha", gA]]));

    // First flush hits timeout on thread 1 (/raw after_seq=1&limit=100) and pauses target.
    await sync.flushNow();
    fake.advance(5_000);
    await sync.flushNow();

    // Thread 1 resumed with shrunk limit=8 and uploaded only entry 2; thread 2 was quarantined (413) WITHOUT blocking threads 3..12!
    const rawPaths1 = mock.requests.filter((r) => r.method === "GET" && r.path.includes("chat-timeout-adopt/raw?")).map((r) => r.path);
    assert.ok(rawPaths1.some((p) => p.includes("after_seq=1&limit=8")), `timeout must persist shrunk limit=8, saw: ${rawPaths1.join(", ")}`);
    assert.equal(mock.chats.get("ws-alpha/chat/CHAT/timeout-adopt")!.segments.length, 4, "thread 1 adopted & appended entry 2");
    assert.equal(sync.getCursor(tk, 2)?.retries, 1, "single-seg oversize quarantined thread 2");
    for (let i = 3; i <= 12; i++) {
      assert.ok(mock.chats.has(`ws-alpha/chat/CHAT/sh-${i}`), `sibling thread ${i} synced despite thread 2 quarantine`);
    }

    // Verify backdated turn (ended_at=15 < prior max ended_at=325) on new thread 13 + moved invalidation on thread 12.
    fx.store.exec(`
      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home) VALUES (13, 'chat', 'CHAT', 'sh-13', 'Backdated', 10, 's-shared');
      INSERT INTO turns (id, session_key, started_at, ended_at, declared, detail, thread) VALUES
        ('turn-backdated', 's-shared', 10, 15, 'all_done', 'backdated', 13),
        ('turn-moved-12', 's-shared', 490, 500, 'all_done', 'after-move', 12);
    `);
    sync.markThreadDirty(13);
    sync.markChange({ type: "moved", key: "s-shared", station: null, ws: null, thread: 12, there: null });
    await sync.flushNow();
    const t13Recs = allRecords(mock.chats.get("ws-alpha/chat/CHAT/sh-13"));
    assert.ok(t13Recs.some((r) => r.type === "meta" && (r.status as { text?: string })?.text === "backdated"), "rowid scan catches backdated turn");
    const t12Recs = allRecords(mock.chats.get("ws-alpha/chat/CHAT/sh-12"));
    assert.ok(t12Recs.some((r) => r.type === "meta" && (r.status as { text?: string })?.text === "after-move"), "moved re-indexed and synced new turn");
  } finally {
    await sync.stop();
    await mock.close();
    fx.cleanup();
  }
});

test("13. R5 regressions: foreign turns.thread isolation, tail-delete rowid reuse, card-answer update, NTP backjump, crash-restart home promotion, and multi-target fairness", async () => {
  const fx = makeFixture();
  const mockA = await startMockGarden("tok-a");
  const mockB = await startMockGarden("tok-b");
  const fake = makeClock();
  const sync = new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule });
  try {
    fx.store.exec(`
      INSERT INTO sessions (key, ws) VALUES ('s-a', 'ws-alpha'), ('s-b', 'ws-beta');
      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home) VALUES
        (1, 'chat', 'CHAT', 'a1', 'Alpha1', 100, 's-a'),
        (2, 'chat', 'CHAT', 'b1', 'Beta1', 100, 's-b');
      -- Astra P0-1: stale foreign turns.thread=2 on s-a must attribute to thread 1 and NEVER leak into ws-beta thread 2!
      INSERT INTO turns (id, session_key, started_at, ended_at, declared, detail, thread)
        VALUES ('t-foreign', 's-a', 100, 110, 'all_done', 'secret-a', 2);
      INSERT INTO entries (thread, n, kind, author_kind, author, text, at)
        VALUES (2, 1, 'message', 'person', 'lin@example.com', 'beta-msg', 100);
    `);

    const gA = garden(mockA.origin, "ta", "ba", "tok-a");
    const gB = garden(mockB.origin, "tb", "bb", "tok-b");
    sync.syncBindings("ws-alpha", new Map([["ws-alpha", gA], ["ws-beta", gB]]));
    await sync.flushNow();

    assert.ok(
      allRecords(mockA.chats.get("ws-alpha/chat/CHAT/a1")).some((r) => (r.status as { text?: string })?.text === "secret-a"),
      "verified owner thread 1 received t-foreign",
    );
    assert.equal(
      allRecords(mockB.chats.get("ws-beta/chat/CHAT/b1")).some((r) => (r.status as { text?: string })?.text === "secret-a"),
      false,
      "ws-beta thread 2 must NEVER receive foreign s-a turn",
    );

    // Astra P1-1 / Fable P1: tail DELETE + INSERT reusing SQLite rowid is caught by turn_sync_seq AUTOINCREMENT.
    fx.store.exec(`
      DELETE FROM turns WHERE id = 't-foreign';
      INSERT INTO turns (id, session_key, started_at, ended_at, declared, need, thread)
        VALUES ('t-reused', 's-a', 200, 210, 'need_human', 'pick-opt', 1);
    `);
    sync.markThreadDirty(1);
    await sync.flushNow();
    assert.ok(
      allRecords(mockA.chats.get("ws-alpha/chat/CHAT/a1")).some((r) => (r.status as { text?: string })?.text === "pick-opt"),
      "tail delete + rowid reuse synced cleanly",
    );

    // Astra P1-2: card-answer in-place UPDATE (same id & ended_at) + NTP backward clock jump on same thread.
    fx.store.exec(`
      UPDATE turns SET declared = 'final', need = NULL, detail = 'card-answered' WHERE id = 't-reused';
      INSERT INTO turns (id, session_key, started_at, ended_at, declared, detail, thread)
        VALUES ('t-ntp-back', 's-a', 140, 150, 'all_done', 'ntp-back', 1);
    `);
    sync.markThreadDirty(1);
    await sync.flushNow();
    const recsA1 = allRecords(mockA.chats.get("ws-alpha/chat/CHAT/a1"));
    assert.ok(recsA1.some((r) => (r.status as { kind?: string; text?: string })?.kind === "done" && (r.status as { text?: string })?.text === "card-answered"), "card-answer in-place update synced");
    assert.ok(recsA1.some((r) => (r.status as { text?: string })?.text === "ntp-back"), "same-thread NTP backward clock jump synced");

    // Astra P1-4: multi-target backfill round-robin interleaves ws-alpha & ws-beta instead of starving ws-beta.
    for (let i = 10; i <= 13; i++) {
      fx.store.prepare("INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home) VALUES (?, 'chat', 'CHAT', ?, 'A', ?, 's-a')").run(i, `rr-a-${i}`, 300 + i);
      fx.store.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (?, 1, 'message', 'person', 'lin@example.com', 'a', ?)").run(i, 300 + i);
    }
    for (let i = 20; i <= 21; i++) {
      fx.store.prepare("INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home) VALUES (?, 'chat', 'CHAT', ?, 'B', ?, 's-b')").run(i, `rr-b-${i}`, 300 + i);
      fx.store.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (?, 1, 'message', 'person', 'lin@example.com', 'b', ?)").run(i, 300 + i);
    }
    const order: string[] = [];
    const origA = mockA.nextStatus;
    const origB = mockB.nextStatus;
    mockA.nextStatus = (req) => { if (req.method === "POST" && req.path === "/api/v1/chats") order.push("A"); return origA(req); };
    mockB.nextStatus = (req) => { if (req.method === "POST" && req.path === "/api/v1/chats") order.push("B"); return origB(req); };
    sync.syncBindings("ws-alpha", new Map());
    sync.syncBindings("ws-alpha", new Map([["ws-alpha", gA], ["ws-beta", gB]]));
    await sync.flushNow();
    const firstB = order.indexOf("B");
    const lastA = order.lastIndexOf("A");
    assert.ok(firstB >= 0 && lastA > firstB, `ws-beta must interleave before ws-alpha finishes all threads, saw order=${order.join(",")}`);
  } finally {
    await sync.stop();
    await mockA.close();
    await mockB.close();
    fx.cleanup();
  }

  // R6+R7 (Astra P0 + P1-3): first-boot promote pins NULL sessions; late explicit enroll overrides raced promote!
  const storeDir = mkdtempSync(join(tmpdir(), "stillfail-home-reconcile-"));
  const dbPath = join(storeDir, "stillfail.db");
  try {
    const s1 = Store.open(dbPath);
    s1.insertSession({
      key: "chat:legacy-home",
      connect: "chat",
      runtime: "claude",
      profile: "p",
      workspace: "/tmp",
      token: "t-1",
      createdAt: 100,
      lastActiveAt: 100,
    });
    // First-boot with NO `station_home_ws` row yet, seeing `promote ws-a -> ws-b`: pins legacy NULL session to ws-a!
    assert.equal(s1.reconcileHomeWorkspace("ws-b", "ws-a", "promote"), true);
    assert.equal(s1.sessionWs("chat:legacy-home"), "ws-a", "first-boot promote pins old ws-a NULL session to ws-a");
    s1.close();

    // Re-open, insert a ws-b NULL session, simulate raced presence `promote ws-b -> ws-c`, then late explicit `enroll ws-b -> ws-c`:
    const s2 = Store.open(dbPath);
    s2.insertSession({
      key: "chat:ws-b-sess",
      connect: "chat",
      runtime: "claude",
      profile: "p",
      workspace: "/tmp",
      token: "t-2",
      createdAt: 200,
      lastActiveAt: 200,
    });
    assert.equal(s2.reconcileHomeWorkspace("ws-c", "ws-b", "promote"), true);
    assert.equal(s2.sessionWs("chat:ws-b-sess"), "ws-b", "raced presence promote pinned ws-b session to ws-b");
    assert.equal(s2.reconcileHomeWorkspace("ws-c", "ws-b", "enroll"), true);
    assert.equal(s2.sessionWs("chat:ws-b-sess"), null, "late explicit enroll overrides raced promote so ws-b session follows ws-c");
    assert.equal(s2.sessionWs("chat:legacy-home"), "ws-a", "pinned ws-a session stays in ws-a");
    assert.equal(s2.reconcileHomeWorkspace("ws-c", "ws-b", "enroll"), false, "repeat enroll is idempotent");

    // R8 (Astra P0): showChat during un-reconciled promote keeps incoming new-home chat explicit, NEVER NULL under old home!
    s2.insertSession({
      key: "chat:in-d",
      connect: "chat",
      runtime: "claude",
      profile: "p",
      workspace: "/tmp",
      token: "t-3",
      createdAt: 300,
      lastActiveAt: 300,
      ws: "coming:ws-d",
    });
    // Persisted home is still `ws-c` while mesh reports `ws-d`: showChat MUST keep explicit `ws-d`!
    s2.showChat(["chat:in-d"], "ws-d", "ws-d", true);
    assert.equal(s2.sessionWs("chat:in-d"), "ws-d", "showChat uses persisted station_home_ws, not un-reconciled mesh home");
    // R8 (Astra P1-3): reconcileHomeWorkspace is atomic in `#tx` — aborting mid-transition rolls back sessions.ws AND station_home_ws!
    s2.db.exec("CREATE TRIGGER abort_home_upd BEFORE UPDATE ON station_home_ws BEGIN SELECT RAISE(ABORT, 'disk-full'); END;");
    assert.throws(() => s2.reconcileHomeWorkspace("ws-d", "ws-c", "promote"), /disk-full/);
    assert.equal(s2.sessionWs("chat:ws-b-sess"), null, "rolled-back reconcileHomeWorkspace left sessions.ws untouched");
    s2.db.exec("DROP TRIGGER abort_home_upd;");
    assert.equal(s2.reconcileHomeWorkspace("ws-d", "ws-c", "promote"), true);
    assert.equal(s2.sessionWs("chat:ws-b-sess"), "ws-c", "old ws-c session pinned to ws-c");
    assert.equal(s2.sessionWs("chat:in-d"), "ws-d", "incoming ws-d session stayed in ws-d");
    s2.close();
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test("14. R6 regressions: cloud-archive eviction/restore stability, content-verified prefix adopt, and resumable multi-page adopt with 429 resume + interleaving", async () => {
  const fx = makeFixture();
  const mockA = await startMockGarden("tok-a");
  const mockB = await startMockGarden("tok-b");
  const fake = makeClock();
  let failSecondRawPage = true;
  const order: string[] = [];
  const origA = mockA.nextStatus;
  const origB = mockB.nextStatus;
  mockA.nextStatus = (req) => {
    if (req.method === "GET" && req.path.includes("chat-adopt-resumable/raw?")) {
      order.push(`A:${req.path.split("?")[1]}`);
      if (failSecondRawPage && req.path.includes("after_seq=1")) {
        failSecondRawPage = false;
        return { status: 429, body: '{"error":"rate limit"}', headers: { "retry-after": "2" } };
      }
    }
    return origA(req);
  };
  mockB.nextStatus = (req) => {
    if (req.method === "POST" && req.path.endsWith("/segments")) order.push("B:seg");
    return origB(req);
  };

  const sync = new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule });
  try {
    fx.store.exec(`
      INSERT INTO sessions (key, ws) VALUES ('s-a', 'ws-alpha'), ('s-b', 'ws-beta'), ('s-late', 'ws-alpha');
      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home) VALUES
        (1, 'chat', 'CHAT', 'evict-restore', 'EvictRestore', 100, 's-a'),
        (2, 'chat', 'CHAT', 'card-adopt', 'CardAdopt', 100, 's-a'),
        (3, 'chat', 'CHAT', 'resumable', 'Resumable', 100, 's-a'),
        (4, 'chat', 'CHAT', 'beta-live', 'BetaLive', 100, 's-b');
      INSERT INTO turns (id, session_key, started_at, ended_at, declared, detail, thread) VALUES
        ('t-evict-1', 's-a', 100, 110, 'all_done', 'first', 1),
        ('t-evict-2', 's-a', 120, 130, 'all_done', 'latest', 1),
        ('t-card', 's-a', 200, 210, 'final', 'answered', 2);
      INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES
        (3, 1, 'message', 'person', 'lin@example.com', 'm1', 100),
        (3, 2, 'message', 'person', 'lin@example.com', 'm2', 200),
        (4, 1, 'message', 'person', 'lin@example.com', 'b1', 100);
      -- Orphan turn inserted before thread 5 exists, then rebound via INSERT OR IGNORE INTO threads.
      INSERT INTO turns (id, session_key, started_at, ended_at, declared, detail)
        VALUES ('t-orphan', 's-late', 300, 310, 'all_done', 'late-bound');
      INSERT OR IGNORE INTO threads (id, surface, channel, thread_ts, title, created_at, home)
        VALUES (5, 'chat', 'CHAT', 'late', 'Late', 300, 's-late');
    `);

    // Pre-populate thread 2 with OLDER need_human status at ended_at=210 (local DB has updated 'final'/'answered' at same ended_at=210).
    mockA.chats.set("ws-alpha/chat/CHAT/card-adopt", {
      id: "chat-card-adopt",
      externalChatId: "ws-alpha/chat/CHAT/card-adopt",
      visibility: "tenant",
      segments: [
        { key: "s1", body: `${JSON.stringify({ type: "meta", labels: [], title: "CardAdopt", key: "s-a" })}\n` },
        { key: "s2", body: `${JSON.stringify({ type: "meta", at: "1970-01-01T00:00:00.210Z", author: { kind: "agent", id: "s-a" }, status: { kind: "need_human", text: "pick" } })}\n` },
      ],
    });
    // Pre-populate thread 3 with 2 segments so adopt takes 2 pages (before_seq=2 then after_seq=1).
    mockA.chats.set("ws-alpha/chat/CHAT/resumable", {
      id: "chat-adopt-resumable",
      externalChatId: "ws-alpha/chat/CHAT/resumable",
      visibility: "tenant",
      segments: [
        { key: "r1", body: `${JSON.stringify({ type: "meta", labels: [], title: "Resumable", key: "s-a" })}\n` },
        { key: "r2", body: `${JSON.stringify({ type: "message", id: "1", at: "1970-01-01T00:00:00.100Z", author: { kind: "human", id: "lin@example.com" }, text: "m1" })}\n` },
      ],
    });

    const gA = garden(mockA.origin, "ta", "ba", "tok-a");
    const gB = garden(mockB.origin, "tb", "bb", "tok-b");
    sync.syncBindings("ws-alpha", new Map([["ws-alpha", gA], ["ws-beta", gB]]));
    await sync.flushNow();

    // Thread 3 hit 429 on page 2 (`after_seq=1`) -> target A paused, target B still finished!
    assert.ok(order.includes("B:seg"), `target B must proceed while target A is paused on mid-adopt 429, order=${order.join(",")}`);

    // Advance past 2s Retry-After -> target A MUST resume at `after_seq=1` WITHOUT re-fetching `before_seq=2`!
    fake.advance(3_000);
    await sync.flushNow();
    assert.equal(order.filter((x) => x.startsWith("A:before_seq=2")).length, 1, `adopt must resume from page 2 after 429, not restart from page 1: ${order.join(",")}`);
    assert.equal(mockA.chats.get("ws-alpha/chat/CHAT/resumable")!.segments.length, 3, "thread 3 appended m2 after resumed adopt");

    // Thread 2 content-verified prefix adopt MUST have re-emitted the unpushed 'done'/'answered' revision!
    const cardRecs = allRecords(mockA.chats.get("ws-alpha/chat/CHAT/card-adopt"));
    assert.ok(cardRecs.some((r) => (r.status as { kind?: string; text?: string })?.kind === "done" && (r.status as { text?: string })?.text === "answered"), "content-verified adopt re-emits unpushed card-answer revision");

    // Thread 5 orphan turn rebound via INSERT OR IGNORE INTO threads was synced!
    const lateRecs = allRecords(mockA.chats.get("ws-alpha/chat/CHAT/late"));
    assert.ok(lateRecs.some((r) => (r.status as { text?: string })?.text === "late-bound"), "INSERT OR IGNORE INTO threads rebound orphan turn");

    // Fable P1: Cloud-archive eviction (`DELETE FROM turns`) + restore (`INSERT OR IGNORE INTO turns`) + no-op UPDATE
    // MUST allocate zero new turn_sync_seq rows and emit ZERO new segments on thread 1!
    const segCountBeforeEvict = mockA.chats.get("ws-alpha/chat/CHAT/evict-restore")!.segments.length;
    fx.store.exec(`
      DELETE FROM turns WHERE id IN ('t-evict-1', 't-evict-2');
      INSERT OR IGNORE INTO turns (id, session_key, started_at, ended_at, declared, detail, thread) VALUES
        ('t-evict-1', 's-a', 100, 110, 'all_done', 'first', 1),
        ('t-evict-2', 's-a', 120, 130, 'all_done', 'latest', 1);
      UPDATE turns SET detail = 'latest' WHERE id = 't-evict-2';
    `);
    sync.markThreadDirty(1);
    await sync.flushNow();
    assert.equal(
      mockA.chats.get("ws-alpha/chat/CHAT/evict-restore")!.segments.length,
      segCountBeforeEvict,
      "eviction + restore + no-op UPDATE must NOT replay historical turns or regress Garden status",
    );

    // R8 (Astra P1-2): EXPLAIN QUERY PLAN verifies `turn_sync_seq_hist` (zero SCAN, zero TEMP B-TREE) AND
    // pre-bind cloudRestoreInTx (before lazy backfill!) replays older turns chronologically BEFORE kept done turn!
    const histPlan = fx.store
      .prepare(
        "EXPLAIN QUERY PLAN SELECT s.seq AS sync_seq, t.id FROM turn_sync_seq s JOIN turns t ON t.id = s.turn_id " +
          "WHERE s.thread_id = ? AND (s.ended_at, s.turn_id) > (?, ?) AND s.seq <= ? ORDER BY s.ended_at ASC, s.turn_id ASC LIMIT ?",
      )
      .all(1, 0, "", 100, 201) as unknown as Array<{ detail: string }>;
    const histPlanStr = histPlan.map((r) => r.detail).join(" | ");
    assert.ok(histPlanStr.includes("turn_sync_seq_hist"), histPlanStr);
    assert.ok(!/\bSCAN\b/i.test(histPlanStr) && !/TEMP B-TREE/i.test(histPlanStr), histPlanStr);

    // Build a separate pre-bind DB: seed t-pre-done BEFORE DDL, install DDL without backfill, restore t-pre-wait
    // (gets high live trigger seq), THEN bind Garden -> lazy backfill gives t-pre-done low rowid seq -> Garden STILL gets old-wait BEFORE final-done!
    const fxPre = makeFixture(false);
    const mockPre = await startMockGarden("tok-pre");
    const scheduledTimers: Array<{ due: number; fn: () => void; cancelled: boolean }> = [];
    const timerSchedule = (ms: number, fn: () => void) => {
      const entry = { due: fake.clock.now() + ms, fn, cancelled: false };
      scheduledTimers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    };
    const fireDueTimers = async () => {
      const now = fake.clock.now();
      let fired = 0;
      for (const entry of [...scheduledTimers]) {
        if (entry.cancelled || entry.due > now) continue;
        entry.cancelled = true;
        fired += 1;
        entry.fn();
      }
      assert.ok(fired > 0, "expected at least one due timer callback to fire");
      // Wait for all pending async filesystem requests (`fs/promises.access` + `mkdir`) started by `#onTimer()`.
      await settle();
    };
    let syncPre = new GardenChatSync(fxPre.data, { storePath: fxPre.storePath, clock: fake.clock, schedule: timerSchedule });
    try {
      fxPre.store.exec(`
        CREATE TABLE IF NOT EXISTS pending_cards (thread INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (thread, n));
        CREATE TABLE IF NOT EXISTS pending_system_cards (thread INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (thread, n));
        INSERT INTO sessions (key, ws) VALUES ('s-a', 'ws-alpha');
        INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home, cloud_evicted_at)
          VALUES (6, 'chat', 'CHAT', 'pre-upg-evict', 'PreUpg', 100, 's-a', 500);
        INSERT INTO turns (id, session_key, started_at, ended_at, declared, detail, thread)
          VALUES ('t-pre-done', 's-a', 290, 300, 'all_done', 'final-done', 6);
      `);
      fxPre.store.exec(TURN_SYNC_SEQ_DDL);
      const restored = cloudRestoreInTx(fxPre.store, [6], [
        { t: "turns", r: { id: "t-pre-wait", session_key: "s-a", kind: "user", started_at: 90, ended_at: 100, declared: "waiting", wait_for: "old-wait", thread: 6 } },
      ]);
      assert.equal(restored, 1, "restored pre-bind evicted turn before backfill");
      fxPre.store.exec("UPDATE threads SET cloud_evicted_at = NULL WHERE id = 6");
      const gPre = garden(mockPre.origin, "tp", "bp", "tok-pre");
      const tkPre = targetKeyOf("ws-alpha", mockPre.origin, "tp", "bp");
      syncPre.syncBindings("ws-alpha", new Map([["ws-alpha", gPre]]));
      await syncPre.flushNow();
      const preRecs = allRecords(mockPre.chats.get("ws-alpha/chat/CHAT/pre-upg-evict")).filter(
        (r) => r.type === "meta" && r.status !== undefined,
      );
      assert.equal(preRecs.length, 2, "pre-bind restored thread emits both turns");
      assert.equal((preRecs[0].status as { text?: string })?.text, "old-wait", "older restored turn emitted FIRST");
      assert.equal((preRecs[1].status as { text?: string })?.text, "final-done", "kept done turn emitted LAST");

      // R8/R9 (Astra P1-1): A->B->A moved invalidation while ws-alpha is UNBOUND must clear on-disk cursor
      // via the REAL `#onTimer()` callback (NO direct `flushNow()`!), make ZERO HTTP requests while unbound,
      // and survive a full instance stop/restart before rebinding!
      const chatPre = mockPre.chats.get("ws-alpha/chat/CHAT/pre-upg-evict")!;
      syncPre.syncBindings("ws-alpha", new Map());
      chatPre.segments.push({ key: "b-seg-1", body: `${JSON.stringify({ type: "message", id: "1", at: "1970-01-01T00:00:00.400Z", author: { kind: "human", id: "lin@example.com" }, text: "from-B-1" })}\n` });
      chatPre.segments.push({ key: "b-seg-2", body: `${JSON.stringify({ type: "message", id: "2", at: "1970-01-01T00:00:00.500Z", author: { kind: "human", id: "lin@example.com" }, text: "from-B-2" })}\n` });
      fxPre.store.exec(
        "INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES " +
          "(6, 1, 'message', 'person', 'lin@example.com', 'from-B-1', 400), " +
          "(6, 2, 'message', 'person', 'lin@example.com', 'from-B-2', 500)",
      );
      const reqCountWhileUnbound = mockPre.requests.length;
      syncPre.markChange({ type: "moved", key: "s-a", station: null, ws: null, thread: null, there: null });
      await fireDueTimers();
      assert.equal(mockPre.requests.length, reqCountWhileUnbound, "ZERO HTTP requests while unbound");
      // Inspect on-disk `chat-sync.db` directly BEFORE stopping/restarting!
      const checkDb = new DatabaseSync(join(fxPre.data, "garden", "chat-sync.db"), { readOnly: true });
      try {
        const row = checkDb
          .prepare("SELECT garden_chat_id FROM thread_cursors WHERE target_key = ? AND thread_id = 6")
          .get(tkPre) as { garden_chat_id: string } | undefined;
        assert.equal(row?.garden_chat_id, "", "real #onTimer cleared on-disk garden_chat_id while unbound");
      } finally {
        checkDb.close();
      }
      // Destroy instance completely (simulates station restart losing in-memory `#movedSessions`), then rebind on fresh instance!
      await syncPre.stop();
      const segsBeforeRebind = chatPre.segments.length;
      syncPre = new GardenChatSync(fxPre.data, { storePath: fxPre.storePath, clock: fake.clock, schedule: timerSchedule });
      syncPre.syncBindings("ws-alpha", new Map([["ws-alpha", gPre]]));
      await syncPre.flushNow();
      assert.equal(chatPre.segments.length, segsBeforeRebind, "rebound fresh instance after restart re-adopted B's entries with ZERO duplicate segment");
      assert.equal(syncPre.getCursor(tkPre, 6)?.entry_n, 2, "rebound fresh instance adopted entry_n=2");
    } finally {
      await syncPre.stop();
      await mockPre.close();
      fxPre.cleanup();
    }

    // R7 (Astra P1-1): handover rollback (`dropImport`) cleans `turn_sync_seq` so retry into a new thread_id succeeds!
    fx.store.exec(`
      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home)
        VALUES (7, 'chat', 'CHAT', 'ho-1', 'HO1', 100, 's-a');
      INSERT INTO turns (id, session_key, started_at, ended_at, declared, detail, thread)
        VALUES ('t-ho', 's-a', 400, 410, 'all_done', 'ho-ok', 7);
    `);
    dropImport(fx.store, {
      threads: { 7: { id: 7, fresh: true } },
      made: { entries: [], letters: [], members: [], sessions: [], rows: { turns: [{ id: "t-ho" }] } },
    } as any);
    fx.store.exec(`
      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home)
        VALUES (8, 'chat', 'CHAT', 'ho-retry', 'HO2', 100, 's-a');
      INSERT INTO turns (id, session_key, started_at, ended_at, declared, detail, thread)
        VALUES ('t-ho', 's-a', 400, 410, 'all_done', 'ho-ok', 8);
    `);
    sync.markThreadDirty(8);
    await sync.flushNow();
    const hoRecs = allRecords(mockA.chats.get("ws-alpha/chat/CHAT/ho-retry"));
    assert.ok(hoRecs.some((r) => (r.status as { text?: string })?.text === "ho-ok"), "rolled-back & re-imported turn synced under new thread id 8");
  } finally {
    await sync.stop();
    await mockA.close();
    await mockB.close();
    fx.cleanup();
  }
});

test("garden chat watches: encoding, semantic hash, silent lifecycle, watch-only chat, adopt, multi-chat, fallback and fail-closed", async () => {
  // 1. Pure encoding: field order, empty name fallback, process/schedule kinds, RFC3339 ms UTC, watches at end of meta
  const metaWithWatches = monoidMeta(
    { title: "Ops", home: "chat:c-1" },
    "chat:parent",
    [
      { id: "job-1", participant_id: "chat:c-1", name: "CI", kind: "process", started_at: 1000 },
      { id: "job-skip", participant_id: "\0", name: "Skip", kind: "process", started_at: 1500 },
      { id: "job-2", participant_id: "chat:c-1", name: "", kind: "schedule", started_at: 2000 },
    ],
  );
  assert.equal(
    metaWithWatches,
    '{"type":"meta","labels":[],"title":"Ops","key":"chat:c-1","parent":{"source":"monoid","external_chat_id":"chat:parent"},"watches":[{"id":"job-1","participant_id":"chat:c-1","name":"CI","kind":"process","started_at":"1970-01-01T00:00:01.000Z"},{"id":"job-2","participant_id":"chat:c-1","name":"job-2","kind":"schedule","started_at":"1970-01-01T00:00:02.000Z"}]}',
  );

  // 2. Semantic hash compatibility: empty watches keeps old meta hash, while wire line explicitly emits "watches":[]
  const baseMeta = monoidMeta({ title: "Ops", home: "chat:c-1" }, "");
  const emptyWireAndHash = monoidMetaWireAndHash({ title: "Ops", home: "chat:c-1" }, "", []);
  assert.equal(emptyWireAndHash.hash, sha256Hex(baseMeta), "empty watches preserves pre-watches semantic hash");
  assert.equal(emptyWireAndHash.line, '{"type":"meta","labels":[],"title":"Ops","key":"chat:c-1","watches":[]}');

  // Non-empty watches must not double-encode started_at!
  const nonEmptyWireAndHash = monoidMetaWireAndHash({ title: "Ops", home: "chat:c-1" }, "", [
    { id: "job-1", participant_id: "chat:c-1", name: "CI", kind: "process", started_at: 1000 },
  ]);
  assert.equal(
    nonEmptyWireAndHash.line,
    '{"type":"meta","labels":[],"title":"Ops","key":"chat:c-1","watches":[{"id":"job-1","participant_id":"chat:c-1","name":"CI","kind":"process","started_at":"1970-01-01T00:00:01.000Z"}]}',
  );
  assert.equal(nonEmptyWireAndHash.hash, sha256Hex(nonEmptyWireAndHash.line));

  // A chat's page: named beside its key, part of the hash, and adopted as it was sent.
  const pageBase = "https://app.example.com/o/ws-a/st-1/";
  const page = monoidMetaWireAndHash({ title: "Ops", home: "chat:c-1" }, "", [], undefined, pageBase);
  assert.equal(page.line, '{"type":"meta","labels":[],"title":"Ops","key":"chat:c-1","url":"https://app.example.com/o/ws-a/st-1/chat%3Ac-1","watches":[]}');
  assert.notEqual(page.hash, emptyWireAndHash.hash, "a chat sent without its page is sent again");
  const accPage = createAdoptState();
  foldAdoptNdjson(accPage, `${page.line}\n`, 1);
  assert.equal(accPage.meta_hash, page.hash);
  assert.ok(!("url" in JSON.parse(monoidMeta({ title: "Ops" }, "", undefined, pageBase))), "a chat with no session has no page");

  // 3. Adopt fold semantics: old watch-free meta, explicit "watches":[], non-empty watches, and omitted watches after non-empty
  const accOld = createAdoptState();
  foldAdoptNdjson(accOld, `${baseMeta}\n`, 1);
  assert.equal(accOld.meta_hash, emptyWireAndHash.hash, "adopt old watch-free meta matches empty semantic hash");

  const accCleared = createAdoptState();
  foldAdoptNdjson(accCleared, `${nonEmptyWireAndHash.line}\n${emptyWireAndHash.line}\n`, 2);
  assert.equal(accCleared.meta_hash, emptyWireAndHash.hash, "adopt explicit watches:[] matches empty semantic hash");

  const accPreserved = createAdoptState();
  foldAdoptNdjson(accPreserved, `${nonEmptyWireAndHash.line}\n${baseMeta}\n`, 2);
  assert.equal(accPreserved.meta_hash, nonEmptyWireAndHash.hash, "adopt preserves prior non-empty watches when subsequent meta omits watches");

  // 4. End-to-end sync with jobs + active_watch_jobs + left_at
  const fx = makeFixture();
  const mock = await startMockGarden();
  const fake = makeClock(1_700_000_000_000);
  const g = garden(mock.origin);
  let sync = new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule });
  try {
    fx.store.exec(`
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        name TEXT NOT NULL,
        command TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        token TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        log TEXT NOT NULL DEFAULT '',
        watch INTEGER NOT NULL DEFAULT 0,
        kind TEXT,
        paused INTEGER NOT NULL DEFAULT 0,
        run_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX jobs_by_session ON jobs (session_key);
      CREATE INDEX jobs_state ON jobs (state);
    `);
    installActiveWatches(fx.store);
    fx.store.exec(`

      INSERT INTO sessions (key, ws) VALUES
        ('s-old', 'ws-alpha'),
        ('s-watch-only', 'ws-alpha'),
        ('s-empty', 'ws-alpha'),
        ('s-shared', 'ws-alpha'),
        ('s-left', 'ws-alpha'),
        ('s-handed', 'handed:ws-alpha'),
        ('s-evicted', 'ws-alpha');

      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home)
        VALUES (1, 'chat', 'CHAT', 'old-free', 'Old Free', 100, 's-old');
      INSERT INTO thread_sessions (thread, session, joined_at) VALUES (1, 's-old', 100);
      INSERT INTO entries (thread, n, kind, author_kind, author, text, at)
        VALUES (1, 1, 'message', 'person', 'lin@example.com', 'hello', 100);

      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home)
        VALUES (2, 'chat', 'CHAT', 'watch-only', 'Watch Only', 100, 's-watch-only');
      INSERT INTO thread_sessions (thread, session, joined_at) VALUES (2, 's-watch-only', 100);
      INSERT INTO jobs (id, session_key, name, token, state, started_at, watch, kind)
        VALUES ('w-only-1', 's-watch-only', 'Deploy Watch', 'tok-w1', 'running', 1000, 1, NULL);

      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home)
        VALUES (3, 'chat', 'CHAT', 'truly-empty', 'Empty', 100, 's-empty');
      INSERT INTO thread_sessions (thread, session, joined_at) VALUES (3, 's-empty', 100);

      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home)
        VALUES (4, 'chat', 'CHAT', 'multi-1', 'Multi 1', 100, 's-shared');
      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home)
        VALUES (5, 'chat', 'CHAT', 'multi-2', 'Multi 2', 100, 's-shared');
      INSERT INTO thread_sessions (thread, session, joined_at, left_at) VALUES (4, 's-shared', 100, NULL), (4, 's-left', 100, 500), (5, 's-shared', 100, NULL);
      INSERT INTO jobs (id, session_key, name, token, state, started_at, watch, kind)
        VALUES ('w-left', 's-left', 'Left Watch', 'tok-left', 'running', 1000, 1, NULL);
      INSERT INTO jobs (id, session_key, name, token, state, started_at, watch, kind)
        VALUES ('w-shared', 's-shared', 'Shared Watch', 'tok-shared', 'running', 2000, 1, 'schedule');

      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home)
        VALUES (6, 'chat', 'CHAT', 'handed-w', 'Handed', 100, 's-handed');
      INSERT INTO thread_sessions (thread, session, joined_at) VALUES (6, 's-handed', 100);
      INSERT INTO jobs (id, session_key, name, token, state, started_at, watch, kind)
        VALUES ('w-handed', 's-handed', 'Handed', 'tok-handed', 'running', 1000, 1, NULL);

      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home, cloud_evicted_at)
        VALUES (7, 'chat', 'CHAT', 'evicted-w', 'Evicted', 100, 's-evicted', 999);
      INSERT INTO thread_sessions (thread, session, joined_at) VALUES (7, 's-evicted', 100);
      INSERT INTO jobs (id, session_key, name, token, state, started_at, watch, kind)
        VALUES ('w-evicted', 's-evicted', 'Evicted', 'tok-evicted', 'running', 1000, 1, NULL);
    `);

    const oldMeta = monoidMeta({ title: "Old Free", home: "s-old" }, "");
    const oldSeg = [oldMeta, ...monoidEntry({ n: 1, kind: "message", author_kind: "person", author: "lin@example.com", text: "hello", at: 100 }, null)].join("\n") + "\n";
    mock.chats.set("ws-alpha/chat/CHAT/old-free", { id: "g-old-free", externalChatId: "ws-alpha/chat/CHAT/old-free", visibility: "tenant", segments: [{ key: "old-k1", body: oldSeg }] });

    sync.syncBindings("ws-alpha", new Map([["ws-alpha", g]]));
    await sync.flushNow();

    assert.equal(mock.chats.get("ws-alpha/chat/CHAT/old-free")?.segments.length, 1, "old watch-free chat must NOT be re-uploaded");
    const wOnlyRecs = allRecords(mock.chats.get("ws-alpha/chat/CHAT/watch-only"));
    assert.equal(wOnlyRecs.length, 1);
    assert.deepEqual(wOnlyRecs[0]?.watches, [
      { id: "w-only-1", participant_id: "s-watch-only", name: "Deploy Watch", kind: "process", started_at: "1970-01-01T00:00:01.000Z" },
    ]);
    assert.equal(mock.chats.has("ws-alpha/chat/CHAT/truly-empty"), false, "truly empty chat must not export");
    assert.equal(mock.chats.has("ws-alpha/chat/CHAT/handed-w"), false, "handed chat must not export");
    assert.equal(mock.chats.has("ws-alpha/chat/CHAT/evicted-w"), false, "evicted chat must not export");
    const m1Recs = allRecords(mock.chats.get("ws-alpha/chat/CHAT/multi-1"));
    const m2Recs = allRecords(mock.chats.get("ws-alpha/chat/CHAT/multi-2"));
    assert.deepEqual(m1Recs[0]?.watches, [
      { id: "w-shared", participant_id: "s-shared", name: "Shared Watch", kind: "schedule", started_at: "1970-01-01T00:00:02.000Z" },
    ]);
    assert.deepEqual(m2Recs[0]?.watches, m1Recs[0]?.watches);

    // Silent lifecycle: non-watch & run_count no-ops emit nothing
    const segsBeforeNoop = mock.chats.get("ws-alpha/chat/CHAT/watch-only")!.segments.length;
    fx.store.exec(`
      INSERT INTO jobs (id, session_key, name, token, state, started_at, watch) VALUES ('bg-1', 's-watch-only', 'BG', 'tok-bg', 'running', 3000, 0);
      UPDATE jobs SET run_count = 5 WHERE id = 'w-only-1';
    `);
    sync.markChange({ type: "session", key: "s-watch-only" });
    await sync.flushNow();
    assert.equal(mock.chats.get("ws-alpha/chat/CHAT/watch-only")!.segments.length, segsBeforeNoop, "no-op / non-watch updates must not emit segments");

    // Same-name second watch with different id -> both present, sorted by id
    fx.store.exec(`
      INSERT INTO jobs (id, session_key, name, token, state, started_at, watch, kind)
        VALUES ('w-only-0', 's-watch-only', 'Deploy Watch', 'tok-w0', 'running', 4000, 1, 'schedule');
    `);
    sync.markChange({ type: "session", key: "s-watch-only" });
    await sync.flushNow();
    const afterAdd = allRecords(mock.chats.get("ws-alpha/chat/CHAT/watch-only"));
    assert.deepEqual(afterAdd[afterAdd.length - 1]?.watches, [
      { id: "w-only-0", participant_id: "s-watch-only", name: "Deploy Watch", kind: "schedule", started_at: "1970-01-01T00:00:04.000Z" },
      { id: "w-only-1", participant_id: "s-watch-only", name: "Deploy Watch", kind: "process", started_at: "1970-01-01T00:00:01.000Z" },
    ]);

    // Pause schedule watch & stop last process watch -> emits explicit "watches":[]
    fx.store.exec(`
      UPDATE jobs SET state = 'paused', watch = 0, paused = 1 WHERE id = 'w-only-0';
      UPDATE jobs SET state = 'stopped' WHERE id = 'w-only-1';
    `);
    sync.markChange({ type: "session", key: "s-watch-only" });
    await sync.flushNow();
    const afterClear = allRecords(mock.chats.get("ws-alpha/chat/CHAT/watch-only"));
    assert.deepEqual(afterClear[afterClear.length - 1]?.watches, [], "stopping last watch must emit explicit empty array []");

    // Restart reconciliation: watch dies while station is down -> fresh GardenChatSync backfills and clears it
    await sync.stop();
    fx.store.exec(`UPDATE jobs SET state = 'stopped' WHERE id = 'w-shared';`);
    sync = new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule });
    sync.syncBindings("ws-alpha", new Map([["ws-alpha", g]]));
    await sync.flushNow();
    const m1AfterRestart = allRecords(mock.chats.get("ws-alpha/chat/CHAT/multi-1"));
    const m2AfterRestart = allRecords(mock.chats.get("ws-alpha/chat/CHAT/multi-2"));
    assert.deepEqual(m1AfterRestart[m1AfterRestart.length - 1]?.watches, [], "restart clears dead watch on multi-1");
    assert.deepEqual(m2AfterRestart[m2AfterRestart.length - 1]?.watches, [], "restart clears dead watch on multi-2");
    assert.equal(mock.chats.get("ws-alpha/chat/CHAT/old-free")?.segments.length, 1);

    // 5. Old schema fallback (no active_watch_jobs table, no jobs.kind, no thread_sessions.left_at) + fail-closed on DB read error
    const fxOld = makeFixture();
    const syncOld = new GardenChatSync(fxOld.data, { storePath: fxOld.storePath, clock: fake.clock, schedule: fake.schedule });
    try {
      fxOld.store.exec(`
        DROP TABLE thread_sessions;
        CREATE TABLE thread_sessions (
          thread INTEGER NOT NULL,
          session TEXT NOT NULL,
          connect TEXT NOT NULL DEFAULT '',
          joined_at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (thread, session)
        );
        CREATE TABLE jobs (
          id TEXT PRIMARY KEY,
          session_key TEXT NOT NULL,
          name TEXT NOT NULL,
          token TEXT NOT NULL UNIQUE,
          state TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          watch INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX jobs_by_session ON jobs (session_key);
        INSERT INTO sessions (key, ws) VALUES ('s-legacy', 'ws-alpha');
        INSERT INTO threads (id, surface, channel, thread_ts, title, created_at, home)
          VALUES (1, 'chat', 'CHAT', 'legacy-w', 'Legacy', 100, 's-legacy');
        INSERT INTO jobs (id, session_key, name, token, state, started_at, watch)
          VALUES ('j-leg-1', 's-legacy', '', 'tok-leg', 'running', 5000, 1);
      `);
      syncOld.syncBindings("ws-alpha", new Map([["ws-alpha", g]]));
      await syncOld.flushNow();
      const legRecs = allRecords(mock.chats.get("ws-alpha/chat/CHAT/legacy-w"));
      assert.deepEqual(legRecs[0]?.watches, [
        { id: "j-leg-1", participant_id: "s-legacy", name: "j-leg-1", kind: "process", started_at: "1970-01-01T00:00:05.000Z" },
      ]);
      const segsBeforeDrop = mock.chats.get("ws-alpha/chat/CHAT/legacy-w")!.segments.length;
      fxOld.store.exec("DROP TABLE jobs;");
      syncOld.markThreadDirty(1);
      await syncOld.flushNow();
      assert.equal(mock.chats.get("ws-alpha/chat/CHAT/legacy-w")!.segments.length, segsBeforeDrop, "DB read error must not be treated as empty watches");
    } finally {
      await syncOld.stop();
      fxOld.cleanup();
    }
  } finally {
    await sync.stop();
    await mock.close();
    fx.cleanup();
  }
});

test("a chat's files go to its Garden chat after its words, and why one cannot", async () => {
  // The same chat stands in host_upkeep's garden_chat_files_test.pion.
  const fx = makeFixture();
  const mock = await startMockGarden();
  const fake = makeClock();
  const make = () => new GardenChatSync(fx.data, { storePath: fx.storePath, clock: fake.clock, schedule: fake.schedule });
  let sync = make();
  try {
    const uploads = join(fx.data, "sessions", "s1", "workspace", "uploads");
    mkdirSync(uploads, { recursive: true });
    const at = (name: string) => join(uploads, name);
    writeFileSync(at("1-plan.txt"), "plan");
    writeFileSync(at("2-fetched.txt"), "fetched");
    writeFileSync(at("3-refused.txt"), "refused");
    writeFileSync(at("4-letter.txt"), "letter");
    const config = join(fx.data, "config.json");
    writeFileSync(config, "secret");
    symlinkSync(config, at("5-link.txt"));
    const files = (...given: [string, string, number?][]) => JSON.stringify(given.map(([name, path, size]) => ({ name, path, size: size ?? 4 })));
    fx.store.exec(`
      INSERT INTO sessions (key, ws) VALUES ('chat:s1', 'ws-alpha');
      INSERT INTO threads (id, surface, channel, thread_ts, title, created_at) VALUES (1, 'chat', 'CHAT', '1.0', 'Files', 100);
      INSERT INTO thread_sessions (thread, session, joined_at) VALUES (1, 'chat:s1', 100);
    `);
    const entry = fx.store.prepare("INSERT INTO entries (thread, n, kind, target, author_kind, author, text, attachments, at) VALUES (1, ?, ?, ?, 'person', 'lin@example.com', ?, ?, ?)");
    entry.run(1, "message", null, "see the plan", files(["plan.txt", at("1-plan.txt")], ["gone.txt", at("0-gone.txt")]), 1000);
    entry.run(2, "message", null, "others", files(["refused.txt", at("3-refused.txt")], ["link.txt", at("5-link.txt")], ["config.json", config], ["big.bin", at("6-big.bin"), 60 * 1024 * 1024]), 1100);
    // A platform's file fetched later: an edit that says every file of the message.
    entry.run(3, "edit", 1, "see the plan", files(["plan.txt", at("1-plan.txt")], ["fetched.txt", at("2-fetched.txt")]), 1200);
    entry.run(4, "edit", 1, "see the new plan", "[]", 1300);
    fx.store
      .prepare("INSERT INTO letters (thread, n, ts, author_kind, author, text, attachments, at, letter) VALUES (1, 1, 'l1', 'agent', 'chat:s1', 'here', ?, 1400, '{\"way\":\"out\"}')")
      .run(files(["letter.txt", at("4-letter.txt")]));

    const uri = (path: string) => `file://${path}`;
    const missing = (path: string, why = "gone") => ({ uri: uri(path), missing: why });
    /** What Garden was told of each file: the bytes put, else why there are none. */
    const told = () =>
      mock.requests.flatMap((r) => (r.path.endsWith("/files/missing") ? [JSON.parse(r.body)] : r.method === "PUT" ? [r.body] : []));
    let busy = true;
    mock.nextStatus = (r) => {
      if (r.body === "refused") return { status: 422 };
      if (r.body !== "fetched" || !busy) return null;
      busy = false;
      return { status: 503 };
    };
    sync.syncBindings("ws-alpha", new Map([["ws-alpha", { ...garden(mock.origin), files: true as const }]]));
    await sync.flushNow();
    const first = ["plan", missing(at("0-gone.txt")), "refused", missing(at("5-link.txt")), missing(config), missing(at("6-big.bin"), "too_large"), "fetched"];
    assert.deepEqual(told(), first, "one file after another until the target waits");
    const chat = mock.chats.get("ws-alpha/chat/CHAT/1.0")!;
    const said = (name: string, path: string) => ({ name, size: 4, uri: uri(path) });
    const recs = allRecords(chat).filter((r) => r.type !== "meta");
    assert.equal(recs.length, 5, "the words wait for no file");
    assert.deepEqual(recs[0]!.attachments, [said("plan.txt", at("1-plan.txt")), said("gone.txt", at("0-gone.txt"))]);
    assert.equal(recs[3]!.attachments, undefined);

    fake.advance(600_000);
    await sync.flushNow();
    assert.deepEqual(told(), [...first, "fetched", "letter"], "goes on where it waited");
    const put = mock.requests.find((r) => r.body === "letter")!;
    const url = new URL(put.path, "http://127.0.0.1");
    assert.equal(url.pathname, `/api/v1/chats/${chat.id}/files`);
    assert.deepEqual(Object.fromEntries(url.searchParams), { uri: uri(at("4-letter.txt")), content_type: "text/plain; charset=utf-8" });
    const target = targetKeyOf("ws-alpha", mock.origin, garden(mock.origin).tenant_slug, garden(mock.origin).handle);
    const cursor = sync.getCursor(target, 1)!;
    assert.deepEqual([cursor.file_entry_n, cursor.file_letter_n], [4, 1], "every row passed");

    // A chat synced by a station from before, which kept no marks of its files: they go, its words do not again.
    await sync.stop();
    const state = new DatabaseSync(join(fx.data, "garden", "chat-sync.db"));
    state.exec("ALTER TABLE thread_cursors DROP COLUMN file_entry_n; ALTER TABLE thread_cursors DROP COLUMN file_letter_n;");
    state.close();
    const words = chat.segments.length;
    mock.requests.length = 0;
    sync = make();
    sync.syncBindings("ws-alpha", new Map([["ws-alpha", { ...garden(mock.origin), files: true as const }]]));
    await sync.flushNow();
    assert.deepEqual(told(), [...first, "letter"]);
    assert.equal(chat.segments.length, words);

    // A Garden that takes no files yet stops them alone.
    mock.nextStatus = (r) => (r.path.includes("/files") ? { status: 404 } : null);
    mock.requests.length = 0;
    entry.run(5, "message", null, "one more", files(["plan.txt", at("1-plan.txt")], ["letter.txt", at("4-letter.txt")]), 1500);
    sync.markThreadDirty(1);
    await sync.flushNow();
    entry.run(6, "message", null, "and on", null, 1600);
    sync.markThreadDirty(1);
    await sync.flushNow();
    assert.deepEqual(told(), ["plan"]);
    assert.equal(chat.segments.length, words + 2);
  } finally {
    await sync.stop();
    await mock.close();
    fx.cleanup();
  }
});

test("a file packed away with its archived workspace is read out of the archive", async () => {
  const fx = makeFixture();
  try {
    const room = join(fx.data, "sessions", "chat", "c-old");
    const path = join(room, "workspace", "uploads", "1-old.txt");
    mkdirSync(join(room, "workspace", "uploads"), { recursive: true });
    writeFileSync(path, "packed");
    await packWorkspace(room);
    rmSync(join(room, "workspace"), { recursive: true, force: true });
    const file = { name: "old.txt", path, size: 6 };
    assert.deepEqual(await readChatFile(fx.data, file), { bytes: new Uint8Array(Buffer.from("packed")) });
    assert.equal(await readChatFile(fx.data, { ...file, path: `${path}.not` }), "gone");
  } finally {
    fx.cleanup();
  }
});
