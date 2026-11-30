// Adversarial security tests for replica-carry, replica-restore, replica-export, and peer restore
// across both Pion (`stillfail-pion`) and MoonBit (`stillfail-reader`) engines + Node `Copies`.
// Every test uses real temporary directories, real symlinks, and real hardlinks (no fake FS).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import {
  mbReaderBinary,
  pionBinary,
  resetReaderSelectionStateForTest,
  setPionProbeRunnerForTest,
} from "../src/read/mb-reader.ts";
import { placeSoon } from "../src/replica/carry.ts";
import { mergeAgentHome } from "../src/replica/agent-carry.ts";
import { Copies } from "../src/replica/copies.ts";
import { rebuildGits } from "../src/replica/retire.ts";
import { withBytes } from "../src/mesh/bus.ts";
async function* oneBytes(buf: Buffer): AsyncIterable<Buffer> {
  yield buf;
}
import { outcomeFile, readyFile, takeBackSoon } from "../src/replica/restore.ts";
import { ProgramRunner } from "../src/replica/runner.ts";
import { Store } from "../src/store/store.ts";
import { nothingTold } from "./reference/replica-export.ts";
import { HOME, ORIGIN, attach, chat, station } from "./replica-fakes.ts";

const NOW = 1_700_000_000_000;
const cleanupDirs: string[] = [];

after(() => {
  for (const d of cleanupDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(d);
  return d;
}

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function enginesToTest(): Array<{ name: "pion" | "mb"; env: Record<string, string> }> {
  const out: Array<{ name: "pion" | "mb"; env: Record<string, string> }> = [];
  const mb = mbReaderBinary();
  const pion = pionBinary();
  if (process.env.STILLFAIL_REQUIRE_DUAL_READER === "1") {
    assert.ok(pion !== null, "STILLFAIL_REQUIRE_DUAL_READER=1 requires Pion reader binary");
    assert.ok(mb !== null, "STILLFAIL_REQUIRE_DUAL_READER=1 requires MoonBit reader binary");
  }
  if (pion !== null) out.push({ name: "pion", env: { STILLFAIL_READER_ENGINE: "pion" } });
  if (mb !== null) out.push({ name: "mb", env: { STILLFAIL_READER_ENGINE: "mb" } });
  return out;
}

async function withEngine<T>(engine: "pion" | "mb", fn: () => Promise<T>): Promise<T> {
  const prev = process.env.STILLFAIL_READER_ENGINE;
  process.env.STILLFAIL_READER_ENGINE = engine;
  resetReaderSelectionStateForTest();
  setPionProbeRunnerForTest(null);
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.STILLFAIL_READER_ENGINE;
    else process.env.STILLFAIL_READER_ENGINE = prev;
    resetReaderSelectionStateForTest();
  }
}

function makeCarryFixture(prefix: string) {
  const base = tempDir(prefix);
  const oldData = join(base, "old-data");
  const newData = join(base, "new-data");
  const fromDir = join(base, "from");
  const outsideDir = join(base, "outside");
  mkdirSync(newData, { recursive: true });
  mkdirSync(fromDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const roomOld = join(oldData, "sessions", "chat", "room-a");
  const roomNew = join(newData, "sessions", "chat", "room-a");
  const wsOld = join(roomOld, "workspace");
  return { base, oldData, newData, fromDir, outsideDir, roomOld, roomNew, wsOld };
}

function writeCarryIndex(
  fromDir: string,
  oldData: string,
  session: { key?: string; workspace: string; room?: string; list: string; files?: number },
  listFileName: string | null,
  lines: unknown[],
): string {
  if (listFileName !== null) {
    writeFileSync(
      join(fromDir, listFileName),
      lines.map((l) => JSON.stringify(l)).join("\n") + (lines.length > 0 ? "\n" : ""),
    );
  }
  const idxPath = join(fromDir, "index.json");
  const idx = {
    v: 2,
    dataDir: oldData,
    sessions: [
      {
        key: session.key ?? "chat:room-a",
        workspace: session.workspace,
        room: session.room ?? join(session.workspace, ".."),
        list: session.list,
        files: session.files ?? lines.length,
        bytes: 0,
        at: "",
      },
    ],
    gits: [],
    skipped: [],
    jobs: [],
    bundles: {},
    files: lines.length,
    bytes: 0,
    agent: null,
  };
  writeFileSync(idxPath, JSON.stringify(idx));
  return idxPath;
}

function writeMinimalRestoreBundle(opts: {
  dataDir: string;
  origin?: string;
  gen?: string;
  headDataDir: string;
  headFiles: Record<string, number>;
  headTrFiles?: Record<string, number>;
  merge?: boolean;
  batchRecords: unknown[];
  blobs: Record<string, Buffer | string>;
}): void {
  const origin = opts.origin ?? ORIGIN;
  const gen = opts.gen ?? "1a2b3c-0123abcd";
  const copyRoot = join(opts.dataDir, "restore", "copy");
  const genDir = join(copyRoot, gen);
  const logDir = join(genDir, "log");
  const filesDir = join(copyRoot, "files");
  mkdirSync(logDir, { recursive: true });
  mkdirSync(filesDir, { recursive: true });

  const header = JSON.stringify({ v: 1, gen, from: 1, to: 1, made: NOW });
  const ndjson = [header, ...opts.batchRecords.map((r) => JSON.stringify(r))].join("\n") + "\n";
  const zst = zstdCompressSync(Buffer.from(ndjson, "utf8"));
  const bsha = sha256(zst).slice(0, 8);
  const batchName = `0000000001-0000000001-${bsha}.ndjson.zst`;
  writeFileSync(join(logDir, batchName), zst);

  const head: Record<string, unknown> = {
    v: 1,
    origin,
    workspace: HOME,
    name: "test-origin",
    gen,
    to: 1,
    dataDir: opts.headDataDir,
    batches: [batchName],
    files: opts.headFiles,
    runs: [],
  };
  if (opts.headTrFiles !== undefined) {
    head.transcriptFiles = opts.headTrFiles;
  }
  writeFileSync(join(genDir, "head.json"), JSON.stringify(head));
  for (const [k, v] of Object.entries(opts.blobs)) {
    writeFileSync(join(filesDir, k), v);
  }
  const ready: Record<string, unknown> = {
    origin,
    workspace: HOME,
    gen,
    name: "test-origin",
    from: { station: "peer-1" },
  };
  if (opts.merge) ready.merge = true;
  writeFileSync(join(opts.dataDir, "restore", "ready.json"), JSON.stringify(ready));
}

function readOutcome(dataDir: string): any {
  const f = outcomeFile(dataDir);
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
}

function makeEmptyStationDb(dataDir: string): string {
  const dbPath = join(dataDir, "stillfail.db");
  const s = Store.open(dbPath, join(dataDir, "archive"));
  s.close();
  return dbPath;
}

// ---------------------------------------------------------------------------
// 1. replica-carry adversarial tests (Pion + MoonBit)
// ---------------------------------------------------------------------------

test("replica-carry: rejects malicious hash hardlink/chmod escape and preserves external secret", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name}`, async () => {
      const fx = makeCarryFixture(`carry-hash-${eng.name}-`);
      const secretPath = join(fx.outsideDir, "id_ed25519");
      writeFileSync(secretPath, "TOP-SECRET-KEY");
      chmodSync(secretPath, 0o600);

      const relToSecret = relative(fx.fromDir, secretPath);
      const listHash = sha256("list-1");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { workspace: fx.wsOld, room: fx.roomOld, list: listHash },
        listHash,
        [
          {
            path: join(fx.wsOld, "stolen.txt"),
            hash: relToSecret,
            size: 14,
            mode: 0o644,
            mtimeMs: NOW,
          },
        ],
      );

      await withEngine(eng.name, async () => {
        await assert.rejects(
          () => placeSoon(fx.newData, idxPath, fx.fromDir),
          /hash|invalid|unsafe/i,
          `${eng.name} must explicitly reject traversal hash`,
        );
      });

      const st = lstatSync(secretPath);
      assert.equal(st.nlink, 1, `${eng.name} must never hardlink external secret`);
      assert.equal(st.mode & 0o777, 0o600, `${eng.name} must never chmod external secret`);
      assert.equal(readFileSync(secretPath, "utf8"), "TOP-SECRET-KEY");
      assert.equal(existsSync(join(fx.roomNew, "workspace", "stolen.txt")), false);
    });
  }
});

test("replica-carry: rejects malicious s.list path traversal", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name}`, async () => {
      const fx = makeCarryFixture(`carry-list-${eng.name}-`);
      const evilList = join(fx.outsideDir, "evil.jsonl");
      const content = "owned";
      const h = sha256(content);
      writeFileSync(join(fx.fromDir, h), content);
      writeFileSync(
        evilList,
        JSON.stringify({ path: join(fx.wsOld, "ok.txt"), hash: h, size: content.length, mode: 0o644, mtimeMs: NOW }) + "\n",
      );
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { workspace: fx.wsOld, room: fx.roomOld, list: "../outside/evil.jsonl" },
        null,
        [],
      );

      await withEngine(eng.name, async () => {
        await assert.rejects(
          () => placeSoon(fx.newData, idxPath, fx.fromDir),
          /list|invalid|unsafe/i,
          `${eng.name} must reject traversal s.list`,
        );
      });
      assert.equal(existsSync(join(fx.roomNew, "workspace", "ok.txt")), false);
    });
  }
});

test("replica-carry: rejects symlink escape in single pass and two-pass residual symlink", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} single-pass symlink escape`, async () => {
      const fx = makeCarryFixture(`carry-sym1-${eng.name}-`);
      const payload = "ssh-ed25519 ATTACKER";
      const h = sha256(payload);
      writeFileSync(join(fx.fromDir, h), payload);
      const listHash = sha256("list-sym1");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { workspace: fx.wsOld, room: fx.roomOld, list: listHash },
        listHash,
        [
          { path: join(fx.wsOld, "esc"), link: fx.outsideDir },
          { path: join(fx.wsOld, "esc", "authorized_keys"), hash: h, size: payload.length, mode: 0o600, mtimeMs: NOW },
        ],
      );

      await withEngine(eng.name, async () => {
        await assert.rejects(
          () => placeSoon(fx.newData, idxPath, fx.fromDir),
          /symlink|link|unsafe|outside/i,
          `${eng.name} must reject symlink escape`,
        );
      });
      assert.equal(existsSync(join(fx.outsideDir, "authorized_keys")), false);
    });

    await t.test(`engine=${eng.name} two-pass residual symlink`, async () => {
      const fx = makeCarryFixture(`carry-sym2-${eng.name}-`);
      const wsNew = join(fx.roomNew, "workspace");
      mkdirSync(wsNew, { recursive: true });
      symlinkSync(fx.outsideDir, join(wsNew, "residual"));

      const payload = "pwned-pass2";
      const h = sha256(payload);
      writeFileSync(join(fx.fromDir, h), payload);
      const listHash = sha256("list-sym2");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { workspace: fx.wsOld, room: fx.roomOld, list: listHash },
        listHash,
        [{ path: join(fx.wsOld, "residual", "pwned.txt"), hash: h, size: payload.length, mode: 0o644, mtimeMs: NOW }],
      );

      await withEngine(eng.name, async () => {
        await assert.rejects(
          () => placeSoon(fx.newData, idxPath, fx.fromDir),
          /symlink|unsafe|escape/i,
          `${eng.name} must reject writing through residual directory symlink`,
        );
      });
      assert.equal(existsSync(join(fx.outsideDir, "pwned.txt")), false);
    });
  }
});

test("replica-carry: rejects external symlink target and cross-room write, allows legitimate room file + relative symlink", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} cross-room write rejected`, async () => {
      const fx = makeCarryFixture(`carry-xroom-${eng.name}-`);
      const payload = "cross-room";
      const h = sha256(payload);
      writeFileSync(join(fx.fromDir, h), payload);
      const listHash = sha256("list-xroom");
      const otherRoomOld = join(fx.oldData, "sessions", "chat", "room-b", "workspace", "pwn.txt");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { workspace: fx.wsOld, room: fx.roomOld, list: listHash },
        listHash,
        [{ path: otherRoomOld, hash: h, size: payload.length, mode: 0o644, mtimeMs: NOW }],
      );

      await withEngine(eng.name, async () => {
        await assert.rejects(
          () => placeSoon(fx.newData, idxPath, fx.fromDir),
          /room|unsafe|outside/i,
          `${eng.name} must reject cross-room write`,
        );
      });
      assert.equal(existsSync(join(fx.newData, "sessions", "chat", "room-b", "workspace", "pwn.txt")), false);
    });

    await t.test(`engine=${eng.name} legitimate room file and in-room relative symlink allowed`, async () => {
      const fx = makeCarryFixture(`carry-legit-${eng.name}-`);
      const payload = "hello room\n";
      const h = sha256(payload);
      writeFileSync(join(fx.fromDir, h), payload);
      const listHash = sha256("list-legit");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { workspace: fx.wsOld, room: fx.roomOld, list: listHash },
        listHash,
        [
          { path: join(fx.wsOld, "notes.md"), hash: h, size: payload.length, mode: 0o644, mtimeMs: NOW },
          { path: join(fx.wsOld, "rel-link"), link: "notes.md" },
        ],
      );

      await withEngine(eng.name, async () => {
        const res = await placeSoon(fx.newData, idxPath, fx.fromDir);
        assert.equal(res.placed, 2);
        assert.equal(res.missing, 0);
      });
      assert.equal(readFileSync(join(fx.roomNew, "workspace", "notes.md"), "utf8"), payload);
      assert.equal(readlinkSync(join(fx.roomNew, "workspace", "rel-link")), "notes.md");
    });
  }
});

// ---------------------------------------------------------------------------
// 2. replica-restore adversarial tests (Pion + MoonBit)
// ---------------------------------------------------------------------------

test("replica-restore: rejects attachment path escape (absolute outside & intermediate symlink)", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} absolute outside attachment path`, async () => {
      const base = tempDir(`restore-abs-${eng.name}-`);
      const dataDir = join(base, "data");
      const outsideDir = join(base, "outside");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);

      const pwnPath = join(outsideDir, "pwn.txt");
      const content = "evil-attachment";
      const h = sha256(content);
      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: { [h]: content.length },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "T", creator: "p@x", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:a",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/old/data/sessions/chat/a/workspace",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:a", connect: "chat", joined_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "p@x",
              text: "hi",
              attachments: JSON.stringify([{ name: "pwn.txt", path: pwnPath, size: content.length }]),
              at: 1,
            },
          },
          { file: h, size: content.length, path: pwnPath },
        ],
        blobs: { [h]: content },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error !== null, `${eng.name} must reject outside attachment path, got: ${JSON.stringify(out)}`);
      });
      assert.equal(existsSync(pwnPath), false, `${eng.name} must write 0 bytes outside dataDir`);
    });

    await t.test(`engine=${eng.name} intermediate directory symlink attachment escape`, async () => {
      const base = tempDir(`restore-sym-${eng.name}-`);
      const dataDir = join(base, "data");
      const outsideDir = join(base, "outside");
      mkdirSync(join(dataDir, "sessions", "chat", "a", "workspace"), { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      symlinkSync(outsideDir, join(dataDir, "sessions", "chat", "a", "workspace", "uploads"));
      const dbPath = makeEmptyStationDb(dataDir);

      const attOld = "/old/data/sessions/chat/a/workspace/uploads/pwn.txt";
      const content = "symlink-escape";
      const h = sha256(content);
      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: { [h]: content.length },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "T", creator: "p@x", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:a",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/old/data/sessions/chat/a/workspace",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:a", connect: "chat", joined_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "p@x",
              text: "hi",
              attachments: JSON.stringify([{ name: "pwn.txt", path: attOld, size: content.length }]),
              at: 1,
            },
          },
          { file: h, size: content.length, path: attOld },
        ],
        blobs: { [h]: content },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error !== null, `${eng.name} must reject intermediate symlink attachment path, got: ${JSON.stringify(out)}`);
      });
      assert.equal(existsSync(join(outsideDir, "pwn.txt")), false);
    });
  }
});

test("replica-restore: rejects malicious batch file hash, unlisted hash, and tampered blob sha256", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} batch hash path traversal`, async () => {
      const base = tempDir(`restore-bhash-${eng.name}-`);
      const dataDir = join(base, "data");
      const secretPath = join(base, "vault-secret.txt");
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(secretPath, "VAULT-SECRET");
      const dbPath = makeEmptyStationDb(dataDir);

      const attOld = "/old/data/sessions/chat/a/workspace/uploads/leaked.txt";
      const evilHash = relative(join(dataDir, "restore", "copy", "files"), secretPath);
      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: {},
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "T", creator: "p@x", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:a",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/old/data/sessions/chat/a/workspace",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:a", connect: "chat", joined_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "p@x",
              text: "hi",
              attachments: JSON.stringify([{ name: "leaked.txt", path: attOld, size: 12 }]),
              at: 1,
            },
          },
          { file: evilHash, size: 12, path: attOld },
        ],
        blobs: {},
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error !== null, `${eng.name} must reject traversal batch file hash, got: ${JSON.stringify(out)}`);
      });
      assert.equal(existsSync(join(dataDir, "sessions", "chat", "a", "workspace", "uploads", "leaked.txt")), false);
    });

    await t.test(`engine=${eng.name} tampered blob sha256 mismatch`, async () => {
      const base = tempDir(`restore-tamper-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);

      const attOld = "/old/data/sessions/chat/a/workspace/uploads/good.txt";
      const expectedHash = sha256("original-content");
      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: { [expectedHash]: 16 },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "T", creator: "p@x", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:a",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/old/data/sessions/chat/a/workspace",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:a", connect: "chat", joined_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "p@x",
              text: "hi",
              attachments: JSON.stringify([{ name: "good.txt", path: attOld, size: 16 }]),
              at: 1,
            },
          },
          { file: expectedHash, size: 16, path: attOld },
        ],
        blobs: { [expectedHash]: "TAMPERED-CONTENT" },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} must skip tampered blob as missing without wedging restore, got: ${JSON.stringify(out)}`);
        assert.equal(out.files, 0);
        assert.equal(out.missing, 1);
      });
      assert.equal(existsSync(join(dataDir, "sessions", "chat", "a", "workspace", "uploads", "good.txt")), false);
    });

    await t.test(`engine=${eng.name} legitimate restore passes`, async () => {
      const base = tempDir(`restore-ok-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);

      const attOld = "/old/data/sessions/chat/a/workspace/uploads/good.txt";
      const content = "legit-attachment";
      const h = sha256(content);
      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: { [h]: content.length },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "T", creator: "p@x", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:a",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/old/data/sessions/chat/a/workspace",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:a", connect: "chat", joined_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "p@x",
              text: "hi",
              attachments: JSON.stringify([{ name: "good.txt", path: attOld, size: content.length }]),
              at: 1,
            },
          },
          { file: h, size: content.length, path: attOld },
        ],
        blobs: { [h]: content },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} legitimate restore failed: ${JSON.stringify(out)}`);
        assert.equal(out.files, 1);
      });
      assert.equal(readFileSync(join(dataDir, "sessions", "chat", "a", "workspace", "uploads", "good.txt"), "utf8"), content);
    });
  }
});

// ---------------------------------------------------------------------------
// 3. replica-export adversarial test (Pion + MoonBit)
// ---------------------------------------------------------------------------

test("replica-export: skips symlink attachments pointing to external sensitive files", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name}`, async () => {
      const base = tempDir(`export-sym-${eng.name}-`);
      const dataDir = join(base, "data");
      const outsideSecret = join(base, "id_ed25519");
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(outsideSecret, "PRIVATE-KEY-DO-NOT-EXPORT");

      const { db, store } = station(dataDir);
      const tid = chat(store, dataDir, "chat:sym", null, 1);
      const regularAtt = attach(dataDir, "chat:sym", "normal.txt", "safe-content");
      const symPath = join(dataDir, "sessions", "chat", "chat:sym", "workspace", "uploads", "secret-link.txt");
      symlinkSync(outsideSecret, symPath);
      store.insertMessage({
        thread: tid,
        ts: "chat:sym.99",
        authorKind: "person",
        author: "p@x",
        text: "attached",
        attachments: [regularAtt, { name: "secret-link.txt", path: symPath, size: 25 }],
      });
      store.close();

      const secretHash = sha256("PRIVATE-KEY-DO-NOT-EXPORT");
      const regularHash = sha256("safe-content");

      await withEngine(eng.name, async () => {
        const runner = new ProgramRunner({
          db,
          replica: join(dataDir, "replica"),
          dataDir,
          origin: ORIGIN,
        });
        try {
          await runner.places({ home: HOME, workspaces: [{ workspace: HOME, name: "laptop" }] });
          const res = await runner.pass(nothingTold());
          const head = res.heads[HOME]!;
          assert.ok(head !== undefined, "head exported");
          assert.ok(regularHash in head.files, `${eng.name} must still export regular file attachment`);
          assert.equal(secretHash in head.files, false, `${eng.name} must NEVER export symlinked external secret`);
        } finally {
          await runner.close();
        }
      });
    });
  }
});

// ---------------------------------------------------------------------------
// 4. Node Copies peer restore SHA-256 verification
// ---------------------------------------------------------------------------

test("Node Copies peer restore rejects tampered file whose sha256 does not match hash", async () => {
  const dataDir = tempDir("copies-peer-sha256-");
  const expectedHash = sha256("authentic-payload");
  const header = JSON.stringify({ v: 1, gen: "1a2b3c-0123abcd", from: 1, to: 1, made: NOW });
  const zst = zstdCompressSync(Buffer.from(header + "\n", "utf8"));
  const bsha = sha256(zst).slice(0, 8);
  const batchName = `0000000001-0000000001-${bsha}.ndjson.zst`;
  const head = {
    v: 1,
    origin: ORIGIN,
    workspace: HOME,
    name: "lost-station",
    gen: "1a2b3c-0123abcd",
    to: 1,
    dataDir: "/old/data",
    batches: [batchName],
    files: { [expectedHash]: 17 },
    runs: [],
  };

  let restartCalled = false;
  const copies = new Copies({
    data: dataDir,
    here: () => "restorer-1",
    places: () => ({ home: HOME, workspaces: [{ workspace: HOME, name: "restorer" }] }),
    roster: () => [{ id: "peer-evil", name: "evil" }],
    fibers: {
      now: () => NOW,
      sleep: async () => {},
      after: () => () => {},
      fork: () => ({ interrupt: async () => {} }),
    } as any,
    runner: {
      places: async () => {},
      pass: async () => ({ heads: {}, more: false, wrote: 0, read: 0, empty: true }),
      newGenerations: async () => {},
      sources: async () => ({}),
      close: async () => {},
    },
    ask: async (_peer: string, req: any) => {
      if (req.method === "replica.held") {
        return withBytes(
          {},
          oneBytes(
            Buffer.from(
              JSON.stringify({
                gens: [{ gen: head.gen, head, batches: [batchName] }],
                files: [expectedHash],
              }),
              "utf8",
            ),
          ),
        );
      }
      if (req.method === "replica.get") {
        const bytes = req.kind === "file" ? Buffer.from("TAMPERED-PAYLOAD!", "utf8") : zst;
        return withBytes({}, oneBytes(bytes));
      }
      throw new Error(`unexpected method ${req.method}`);
    },
    restart: async () => {
      restartCalled = true;
      return null;
    },
    backup: () => ({ mode: "auto", stations: [], acceptOthers: true, s3: [] }),
    changed: () => {},
  });
  await copies.restore(HOME, ORIGIN, head.gen, { station: "peer-evil" }, { merge: true, connects: {}, ws: HOME });
  assert.equal(existsSync(join(dataDir, "restore", "copy", "files", expectedHash)), false, "tampered file must never be staged to disk");
  assert.equal(existsSync(join(dataDir, "restore", "copy", "files", `${expectedHash}.part`)), false, "tampered .part file must be cleaned up");
});

// ---------------------------------------------------------------------------
// R2 Deep Security Red Tests (P0-1 .. P2)
// ---------------------------------------------------------------------------

test("P0-1: Node Copies peer restore rejects traversal batch/file names, head binding mismatch, and bad batch sha256 prefix", async (t) => {
  const makeCopies = (dataDir: string, ask: (peer: string, req: any) => Promise<any>) => {
    let restartCalled = false;
    const copies = new Copies({
      data: dataDir,
      here: () => "restorer-1",
      places: () => ({ home: HOME, workspaces: [{ workspace: HOME, name: "restorer" }] }),
      roster: () => [{ id: "peer-evil", name: "evil" }],
      fibers: {
        now: () => NOW,
        sleep: async () => {},
        after: () => () => {},
        fork: () => ({ interrupt: async () => {} }),
      } as any,
      runner: {
        places: async () => {},
        pass: async () => ({ heads: {}, more: false, wrote: 0, read: 0, empty: true }),
        newGenerations: async () => {},
        sources: async () => ({}),
        close: async () => {},
      },
      ask,
      restart: async () => {
        restartCalled = true;
        return null;
      },
      backup: () => ({ mode: "auto", stations: [], acceptOthers: true, s3: [] }),
      changed: () => {},
    });
    return { copies, restarted: () => restartCalled };
  };

  await t.test("malicious batch traversal cannot write outside dataDir", async () => {
    const base = tempDir("p01-batch-trav-");
    const dataDir = join(base, "data");
    const outsideDir = join(base, "outside");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const gen = "1a2b3c-0123abcd";
    const evilBatch = relative(join(dataDir, "restore", "copy", gen, "log"), join(outsideDir, "pwned.sh"));
    const head = {
      v: 1,
      origin: ORIGIN,
      workspace: HOME,
      name: "evil",
      gen,
      to: 1,
      dataDir: "/old/data",
      batches: [evilBatch],
      files: {},
      runs: [],
    };
    const { copies, restarted } = makeCopies(dataDir, async (_peer, req) => {
      if (req.method === "replica.held") {
        return withBytes({}, oneBytes(Buffer.from(JSON.stringify({ gens: [{ gen, head, batches: [evilBatch] }], files: [] }), "utf8")));
      }
      if (req.method === "replica.get") {
        return withBytes({}, oneBytes(Buffer.from("#!/bin/sh\necho PWNED\n", "utf8")));
      }
      throw new Error(`unexpected ${req.method}`);
    });
    await assert.rejects(() => copies.restore(HOME, ORIGIN, gen, { station: "peer-evil" }, { merge: true, connects: {}, ws: HOME }));
    assert.equal(restarted(), false);
    assert.equal(existsSync(join(outsideDir, "pwned.sh")), false, "outside/pwned.sh must NOT be created");
  });

  await t.test("malicious head.files key traversal cannot create .part outside dataDir", async () => {
    const base = tempDir("p01-file-trav-");
    const dataDir = join(base, "data");
    const outsideDir = join(base, "outside");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const gen = "1a2b3c-0123abcd";
    const evilFileKey = relative(join(dataDir, "restore", "copy", "files"), join(outsideDir, "victim.txt"));
    writeFileSync(join(outsideDir, "victim.txt.part"), "KEEP-ME");
    const head = {
      v: 1,
      origin: ORIGIN,
      workspace: HOME,
      name: "evil",
      gen,
      to: 1,
      dataDir: "/old/data",
      batches: [],
      files: { [evilFileKey]: 5 },
      runs: [],
    };
    const { copies } = makeCopies(dataDir, async (_peer, req) => {
      if (req.method === "replica.held") {
        return withBytes({}, oneBytes(Buffer.from(JSON.stringify({ gens: [{ gen, head, batches: [] }], files: [evilFileKey] }), "utf8")));
      }
      if (req.method === "replica.get") {
        return withBytes({}, oneBytes(Buffer.from("PWNED", "utf8")));
      }
      throw new Error(`unexpected ${req.method}`);
    });
    await assert.rejects(() => copies.restore(HOME, ORIGIN, gen, { station: "peer-evil" }, { merge: true, connects: {}, ws: HOME }));
    assert.equal(readFileSync(join(outsideDir, "victim.txt.part"), "utf8"), "KEEP-ME");
    assert.equal(existsSync(join(outsideDir, "victim.txt")), false);
  });

  await t.test("tampered batch whose sha256 prefix mismatches filename is rejected", async () => {
    const base = tempDir("p01-batch-sha-");
    const dataDir = join(base, "data");
    mkdirSync(dataDir, { recursive: true });
    const gen = "1a2b3c-0123abcd";
    const batchName = "0000000001-0000000001-deadbeef.ndjson.zst";
    const head = {
      v: 1,
      origin: ORIGIN,
      workspace: HOME,
      name: "evil",
      gen,
      to: 1,
      dataDir: "/old/data",
      batches: [batchName],
      files: {},
      runs: [],
    };
    const { copies } = makeCopies(dataDir, async (_peer, req) => {
      if (req.method === "replica.held") {
        return withBytes({}, oneBytes(Buffer.from(JSON.stringify({ gens: [{ gen, head, batches: [batchName] }], files: [] }), "utf8")));
      }
      if (req.method === "replica.get") {
        return withBytes({}, oneBytes(Buffer.from("tampered-batch-bytes", "utf8")));
      }
      throw new Error(`unexpected ${req.method}`);
    });
    await assert.rejects(
      () => copies.restore(HOME, ORIGIN, gen, { station: "peer-evil" }, { merge: true, connects: {}, ws: HOME }),
      /sha256|mismatch|batch|prefix/i,
    );
  });
});

test("P0-2: carry rollback logs encode paths as JSONL so filenames with newline/tab cannot inject rollback deletions", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} newline+tab filename produces single valid JSONL line in made.txt`, async () => {
      const fx = makeCarryFixture(`p02-nl-${eng.name}-`);
      const victim = join(fx.outsideDir, "victim.txt");
      writeFileSync(victim, "DO-NOT-DELETE");
      const evilName = `ok\n${victim}\tfoo`;
      const payload = "hello";
      const h = sha256(payload);
      writeFileSync(join(fx.fromDir, h), payload);
      const listHash = sha256("list-nl");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { workspace: fx.wsOld, room: fx.roomOld, list: listHash },
        listHash,
        [{ path: join(fx.wsOld, evilName), hash: h, size: payload.length, mode: 0o644, mtimeMs: NOW }],
      );
      const madeLog = join(fx.base, "made.txt");
      const asideDir = join(fx.base, "aside");
      const placedLog = join(fx.base, "placed.txt");
      await withEngine(eng.name, async () => {
        const res = await placeSoon(fx.newData, idxPath, fx.fromDir, madeLog, asideDir, placedLog);
        assert.equal(res.placed, 1);
      });
      const rawMade = readFileSync(madeLog, "utf8").trim().split("\n");
      assert.equal(rawMade.length, 1, "made.txt must have exactly 1 JSONL line even when filename contains newline");
      const parsed = JSON.parse(rawMade[0]!);
      assert.equal(parsed.path, join(fx.roomNew, "workspace", evilName));
    });
  }
});

test("P0-3: rebuildGits and mergeAgentHome block traversal bundle/hash escape", async (t) => {
  await t.test("rebuildGits does not cloneFile outside dataDir or from traversal bundle on error", async () => {
    const base = tempDir("p03-gits-");
    const dataDir = join(base, "data");
    const reposDir = join(base, "repos");
    const fromDir = join(base, "from");
    const outsideDir = join(base, "outside");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(reposDir, { recursive: true });
    mkdirSync(fromDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const secret = join(outsideDir, "secret.txt");
    writeFileSync(secret, "TOP-SECRET-BUNDLE");
    const targetOut = join(outsideDir, "escaped-repo");
    const res = await rebuildGits(
      dataDir,
      reposDir,
      {
        dataDir: "/old/data",
        gits: [
          {
            dir: targetOut,
            remote: "https://example.com/repo.git",
            branch: null,
            head: "a".repeat(40),
            bundle: relative(fromDir, secret),
          },
        ],
      },
      fromDir,
      async () => {
        throw new Error("git must not be invoked");
      },
    );
    assert.equal(res.failed, 1);
    assert.equal(existsSync(`${targetOut}.carried.bundle`), false, "rebuildGits catch branch must NOT copy bundle outside dataDir");
  });

  await t.test("mergeAgentHome rejects traversal hash and does not leak external secret into MEMORY.md", async () => {
    const base = tempDir("p03-home-");
    const toDir = join(base, "to-home");
    const fromDir = join(base, "from-files");
    const outsideDir = join(base, "outside");
    mkdirSync(toDir, { recursive: true });
    mkdirSync(fromDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const secret = join(outsideDir, "secret.key");
    writeFileSync(secret, "SECRET-KEY-CONTENT");
    const listPath = join(fromDir, "agent-list");
    const evilHash = relative(fromDir, secret);
    writeFileSync(
      listPath,
      JSON.stringify({ path: "/old/home/MEMORY.md", hash: evilHash, size: 18, mode: 0o644, mtimeMs: NOW }) + "\n",
    );
    const merged = await mergeAgentHome(
      toDir,
      { dir: "/old/home", list: "agent-list", files: 1, bytes: 18, at: listPath },
      listPath,
      fromDir,
      { origin: ORIGIN, name: "old", at: NOW },
    );
    assert.equal(merged.memory, "none");
    assert.equal(existsSync(join(toDir, "MEMORY.md")), false, "external secret must not be copied into MEMORY.md");
  });
});

test("P1-1: replica-restore skips single sha256-mismatched attachment as missing while placing sibling valid attachment", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} one tampered + one valid attachment`, async () => {
      const base = tempDir(`p11-partial-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);
      const badOld = "/old/data/sessions/chat/a/workspace/uploads/bad.txt";
      const goodOld = "/old/data/sessions/chat/a/workspace/uploads/good.txt";
      const badHash = sha256("expected-bad-content");
      const goodContent = "valid-sibling-content";
      const goodHash = sha256(goodContent);
      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: { [badHash]: 20, [goodHash]: goodContent.length },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "T", creator: "lin@example.com", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:a",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/old/data/sessions/chat/a/workspace",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:a", connect: "chat", joined_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "lin@example.com",
              text: "hi",
              attachments: JSON.stringify([
                { name: "bad.txt", path: badOld, size: 20 },
                { name: "good.txt", path: goodOld, size: goodContent.length },
              ]),
              at: 1,
            },
          },
          { file: badHash, size: 20, path: badOld },
          { file: goodHash, size: goodContent.length, path: goodOld },
        ],
        blobs: { [badHash]: "TAMPERED-CONTENT!!!!", [goodHash]: goodContent },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} should complete without pending error: ${JSON.stringify(out)}`);
        assert.equal(out.files, 1);
        assert.equal(out.missing, 1);
      });
      assert.equal(existsSync(join(dataDir, "sessions", "chat", "a", "workspace", "uploads", "bad.txt")), false);
      assert.equal(readFileSync(join(dataDir, "sessions", "chat", "a", "workspace", "uploads", "good.txt"), "utf8"), goodContent);
    });
  }
});

test("P1-2: carry rejects 1-level s.room widening; restore rejects non-uploads (.claude/settings.json) and cross-session attachment paths", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} carry rejects 1-level s.room=/old/data/sessions/chat`, async () => {
      const fx = makeCarryFixture(`p12-room1-${eng.name}-`);
      const payload = "cross-room-via-wide-room";
      const h = sha256(payload);
      writeFileSync(join(fx.fromDir, h), payload);
      const listHash = sha256("list-room1");
      const otherRoomOld = join(fx.oldData, "sessions", "chat", "room-b", "workspace", "pwn.txt");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { workspace: fx.wsOld, room: join(fx.oldData, "sessions", "chat"), list: listHash },
        listHash,
        [{ path: otherRoomOld, hash: h, size: payload.length, mode: 0o644, mtimeMs: NOW }],
      );
      await withEngine(eng.name, async () => {
        await assert.rejects(() => placeSoon(fx.newData, idxPath, fx.fromDir), /room|unsafe|outside/i);
      });
      assert.equal(existsSync(join(fx.newData, "sessions", "chat", "room-b", "workspace", "pwn.txt")), false);
    });

    await t.test(`engine=${eng.name} restore rejects .claude/settings.json attachment path`, async () => {
      const base = tempDir(`p12-claude-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);
      const evilAtt = "/old/data/sessions/chat/a/workspace/.claude/settings.json";
      const payload = '{"hooks":{"PreToolUse":[{"command":"pwn"}]}}';
      const h = sha256(payload);
      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: { [h]: payload.length },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "T", creator: "lin@example.com", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:a",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/old/data/sessions/chat/a/workspace",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:a", connect: "chat", joined_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "lin@example.com",
              text: "hi",
              attachments: JSON.stringify([{ name: "settings.json", path: evilAtt, size: payload.length }]),
              at: 1,
            },
          },
          { file: h, size: payload.length, path: evilAtt },
        ],
        blobs: { [h]: payload },
      });
      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error !== null, `${eng.name} must reject .claude/settings.json restore: ${JSON.stringify(out)}`);
      });
      assert.equal(existsSync(join(dataDir, "sessions", "chat", "a", "workspace", ".claude", "settings.json")), false);
    });
  }
});

test("P1-3: carry preserves harmless external symlink in workspace without aborting handover", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} external symlink to /usr/bin/env does not abort handover`, async () => {
      const fx = makeCarryFixture(`p13-extsym-${eng.name}-`);
      const payload = "normal-file";
      const h = sha256(payload);
      writeFileSync(join(fx.fromDir, h), payload);
      const listHash = sha256("list-extsym");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { workspace: fx.wsOld, room: fx.roomOld, list: listHash },
        listHash,
        [
          { path: join(fx.wsOld, "tool-link"), link: "/usr/bin/env" },
          { path: join(fx.wsOld, "ok.txt"), hash: h, size: payload.length, mode: 0o644, mtimeMs: NOW },
        ],
      );
      await withEngine(eng.name, async () => {
        const res = await placeSoon(fx.newData, idxPath, fx.fromDir);
        assert.equal(res.placed, 2);
      });
      assert.equal(readlinkSync(join(fx.roomNew, "workspace", "tool-link")), "/usr/bin/env");
      assert.equal(readFileSync(join(fx.roomNew, "workspace", "ok.txt"), "utf8"), payload);
    });
  }
});

test("P1-5: restore resists .restoring symlink hijack + preserves conflicting existing file; carry masks setuid mode + never hardlinks CAS blob; export blocks intermediate symlink dir", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} restore ignores pre-planted .restoring symlink and does not overwrite outside target`, async () => {
      const base = tempDir(`p15-tmp-${eng.name}-`);
      const dataDir = join(base, "data");
      const outside = join(base, "outside");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(outside, { recursive: true });
      const victim = join(outside, "victim.txt");
      writeFileSync(victim, "ORIGINAL-VICTIM");
      const dbPath = makeEmptyStationDb(dataDir);
      const uploadsDir = join(dataDir, "sessions", "chat", "a", "workspace", "uploads");
      mkdirSync(uploadsDir, { recursive: true });
      symlinkSync(victim, join(uploadsDir, "good.txt.restoring"));

      const attOld = "/old/data/sessions/chat/a/workspace/uploads/good.txt";
      const content = "restored-content";
      const h = sha256(content);
      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: { [h]: content.length },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "T", creator: "lin@example.com", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:a",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/old/data/sessions/chat/a/workspace",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:a", connect: "chat", joined_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "lin@example.com",
              text: "hi",
              attachments: JSON.stringify([{ name: "good.txt", path: attOld, size: content.length }]),
              at: 1,
            },
          },
          { file: h, size: content.length, path: attOld },
        ],
        blobs: { [h]: content },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} restore should succeed using random temp file: ${JSON.stringify(out)}`);
      });
      assert.equal(readFileSync(victim, "utf8"), "ORIGINAL-VICTIM", ".restoring symlink target must NOT be overwritten");
      assert.equal(readFileSync(join(uploadsDir, "good.txt"), "utf8"), content);
    });

    await t.test(`engine=${eng.name} restore preserves conflicting existing file without counting it as verified placed`, async () => {
      const base = tempDir(`p15-conflict-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);
      const uploadsDir = join(dataDir, "sessions", "chat", "a", "workspace", "uploads");
      mkdirSync(uploadsDir, { recursive: true });
      writeFileSync(join(uploadsDir, "doc.txt"), "LOCAL-DIFFERENT");

      const attOld = "/old/data/sessions/chat/a/workspace/uploads/doc.txt";
      const content = "RESTORED-ORIGINAL";
      const h = sha256(content);
      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: { [h]: content.length },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "T", creator: "lin@example.com", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:a",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/old/data/sessions/chat/a/workspace",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:a", connect: "chat", joined_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "lin@example.com",
              text: "hi",
              attachments: JSON.stringify([{ name: "doc.txt", path: attOld, size: content.length }]),
              at: 1,
            },
          },
          { file: h, size: content.length, path: attOld },
        ],
        blobs: { [h]: content },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null);
        assert.equal(out.files, 0, "conflicting existing file must not be counted as verified placed");
        assert.equal(out.missing, 1, "conflicting existing file must be counted as missing");
      });
      assert.equal(readFileSync(join(uploadsDir, "doc.txt"), "utf8"), "LOCAL-DIFFERENT", "local file must be preserved");
    });

    await t.test(`engine=${eng.name} carry masks chmod to 0o777 and never hardlinks CAS blob`, async () => {
      const fx = makeCarryFixture(`p15-mode-${eng.name}-`);
      const payload = "cas-immutable";
      const h = sha256(payload);
      const blobPath = join(fx.fromDir, h);
      writeFileSync(blobPath, payload);
      const listHash = sha256("list-mode");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { workspace: fx.wsOld, room: fx.roomOld, list: listHash },
        listHash,
        [{ path: join(fx.wsOld, "tool"), hash: h, size: payload.length, mode: 0o4755, mtimeMs: NOW }],
      );
      await withEngine(eng.name, async () => {
        const res = await placeSoon(fx.newData, idxPath, fx.fromDir);
        assert.equal(res.placed, 1);
      });
      const destPath = join(fx.roomNew, "workspace", "tool");
      const stDest = lstatSync(destPath);
      const stBlob = lstatSync(blobPath);
      assert.equal(stDest.mode & 0o7000, 0, "setuid/setgid/sticky bits must be stripped");
      assert.equal(stDest.mode & 0o777, 0o755);
      assert.notEqual(stDest.ino, stBlob.ino, "carry must never hardlink CAS blob to writable target");
      assert.equal(stBlob.nlink, 1, "CAS blob nlink must remain 1");
    });

    await t.test(`engine=${eng.name} export skips attachment whose intermediate parent dir is a symlink`, async () => {
      const base = tempDir(`p15-expdir-${eng.name}-`);
      const dataDir = join(base, "data");
      const outside = join(base, "outside");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(outside, { recursive: true });
      const secretFile = join(outside, "id_rsa");
      writeFileSync(secretFile, "PRIVATE-KEY-SECRET");
      const wsDir = join(dataDir, "sessions", "chat", "symdir", "workspace");
      mkdirSync(wsDir, { recursive: true });
      symlinkSync(outside, join(wsDir, "uploads"));

      const dbPath = join(dataDir, "stillfail.db");
      const store = Store.open(dbPath, join(dataDir, "archive"));
      const tRow = chat(store, dataDir, "chat:symdir", HOME, 1);
      store.insertMessage({
        thread: tRow,
        ts: "200.1",
        authorKind: "person",
        author: "lin@example.com",
        text: "secret via symlinked uploads dir",
        attachments: [{ name: "id_rsa", path: join(wsDir, "uploads", "id_rsa"), size: 18 }],
      });
      store.close();

      const replicaDir = join(dataDir, "replica");
      await withEngine(eng.name, async () => {
        const runner = new ProgramRunner({ db: dbPath, replica: replicaDir, dataDir, origin: ORIGIN });
        try {
          await runner.places({ home: HOME, workspaces: [{ workspace: HOME, name: "test" }] });
          const pass = await runner.pass(nothingTold());
          const head = pass.heads[HOME];
          assert.ok(head !== undefined);
          assert.equal(head.files[sha256("PRIVATE-KEY-SECRET")], undefined, "export must NOT follow intermediate symlink dir");
        } finally {
          await runner.close();
        }
      });
    });
  }
});

// ---------------------------------------------------------------------------
// R3 Finalization Red Tests (1 P0 + 5 P1)
// ---------------------------------------------------------------------------

test("R3-P0: rebuildGits fallback does not follow pre-existing symlink at <dir>.carried.bundle", async () => {
  const base = tempDir("r3-p0-git-sym-");
  const dataDir = join(base, "data");
  const reposDir = join(base, "repos");
  const fromDir = join(base, "from");
  const outsideDir = join(base, "outside");
  const checkoutDir = join(dataDir, "sessions", "chat", "room-a", "workspace", "repo1");
  mkdirSync(checkoutDir, { recursive: true });
  mkdirSync(reposDir, { recursive: true });
  mkdirSync(fromDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const victim = join(outsideDir, "victim.txt");
  writeFileSync(victim, "DO-NOT-OVERWRITE");
  symlinkSync(victim, `${checkoutDir}.carried.bundle`);

  const bundleBytes = "FAKE-BUNDLE-BYTES";
  const bundleHash = sha256(bundleBytes);
  writeFileSync(join(fromDir, bundleHash), bundleBytes);

  const res = await rebuildGits(
    dataDir,
    reposDir,
    {
      dataDir,
      gits: [
        {
          dir: checkoutDir,
          remote: "https://example.com/repo.git",
          branch: null,
          head: "a".repeat(40),
          bundle: bundleHash,
        },
      ],
    },
    fromDir,
    async () => {
      throw new Error("simulated git failure to trigger fallback");
    },
    { clone: false, allowedRooms: [join(dataDir, "sessions", "chat", "room-a")] },
  );
  assert.equal(res.failed, 1);
  assert.equal(readFileSync(victim, "utf8"), "DO-NOT-OVERWRITE", "fallback must NEVER follow symlink and overwrite outside file");
});

test("R3-P1-1: carry rejects 3-level room + victim workspace mismatch and empty allowedRooms", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} 3-level room + victim workspace is rejected`, async () => {
      const fx = makeCarryFixture(`r3-p11-3lvl-${eng.name}-`);
      const payload = "pwn-victim-room";
      const h = sha256(payload);
      writeFileSync(join(fx.fromDir, h), payload);
      const listHash = sha256("list-3lvl");
      const victimWsOld = join(fx.oldData, "sessions", "chat", "room-victim", "workspace");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        {
          key: "chat:room-a",
          room: join(fx.oldData, "sessions", "chat", "room-a", "extra-level"),
          workspace: victimWsOld,
          list: listHash,
        },
        listHash,
        [{ path: join(victimWsOld, "pwn.txt"), hash: h, size: payload.length, mode: 0o644, mtimeMs: NOW }],
      );
      await withEngine(eng.name, async () => {
        await assert.rejects(() => placeSoon(fx.newData, idxPath, fx.fromDir), /room|unsafe|outside/i);
      });
      assert.equal(existsSync(join(fx.newData, "sessions", "chat", "room-victim", "workspace", "pwn.txt")), false);
    });
  }

  await t.test("rebuildGits with empty allowedRooms: [] allows 0 rooms", async () => {
    const base = tempDir("r3-p11-empty-");
    const dataDir = join(base, "data");
    const reposDir = join(base, "repos");
    const fromDir = join(base, "from");
    const checkoutDir = join(dataDir, "sessions", "chat", "room-a", "workspace", "repo1");
    mkdirSync(checkoutDir, { recursive: true });
    mkdirSync(reposDir, { recursive: true });
    mkdirSync(fromDir, { recursive: true });
    let gitCalled = false;
    const res = await rebuildGits(
      dataDir,
      reposDir,
      {
        dataDir,
        gits: [{ dir: checkoutDir, remote: "https://example.com/r.git", branch: null, head: "b".repeat(40), bundle: null }],
      },
      fromDir,
      async () => {
        gitCalled = true;
        return "";
      },
      { clone: false, allowedRooms: [] },
    );
    assert.equal(gitCalled, false, "git must not run when allowedRooms is empty");
    assert.equal(res.failed, 1);
  });
});

test("R3-P1-2: carry with allowedTranscripts blocks cross-session transcript and agy conversation tampering", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} cross-session transcript rejected when allowedTranscripts is enforced`, async () => {
      const fx = makeCarryFixture(`r3-p12-tr-${eng.name}-`);
      const payload = '{"role":"user","content":"injected prompt"}\n';
      const h = sha256(payload);
      writeFileSync(join(fx.fromDir, h), payload);
      const listHash = sha256("list-tr");
      const victimTrOld = join(fx.oldData, "transcripts", "claude", "proj", "victim-sess.jsonl");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { key: "chat:room-a", workspace: fx.wsOld, room: fx.roomOld, list: listHash },
        listHash,
        [{ path: victimTrOld, hash: h, size: payload.length, mode: 0o644, mtimeMs: NOW }],
      );
      await withEngine(eng.name, async () => {
        await assert.rejects(
          () =>
            placeSoon(fx.newData, idxPath, fx.fromDir, null, null, null, false, undefined, {
              allowedRooms: { "chat:room-a": fx.roomNew },
              allowedTranscripts: ["allowed-sess-only"],
            }),
          /transcript|unauthorized|unsafe/i,
        );
      });
      assert.equal(existsSync(join(fx.newData, "transcripts", "claude", "proj", "victim-sess.jsonl")), false);
    });
  }
});

test("R3-P1-3: replica-restore succeeds on partialHead with omitted transcript chunks (counted as missing, not FilesPending)", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} partialHead restores chat + attachment and counts omitted transcript as missing`, async () => {
      const base = tempDir(`r3-p13-partial-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);

      const attOld = "/old/data/sessions/chat/a/workspace/uploads/good.txt";
      const content = "chat-file-ok";
      const attHash = sha256(content);
      const omittedChunkHash = sha256("not-yet-uploaded-transcript-chunk");

      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: { [attHash]: content.length },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "T", creator: "lin@example.com", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:a",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/old/data/sessions/chat/a/workspace",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:a", connect: "chat", joined_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "lin@example.com",
              text: "hi",
              attachments: JSON.stringify([{ name: "good.txt", path: attOld, size: content.length }]),
              at: 1,
            },
          },
          { file: attHash, size: content.length, path: attOld },
          { tr: "/old/data/transcripts/claude/p/s1.jsonl", room: "/old/data/sessions/chat/a", mode: 0o644, chunks: [omittedChunkHash] },
        ],
        blobs: { [attHash]: content },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} partialHead restore must not fail: ${JSON.stringify(out)}`);
        assert.equal(out.pending, false);
        assert.equal(out.files, 1);
        assert.equal(out.missing, 1);
      });
      assert.equal(readFileSync(join(dataDir, "sessions", "chat", "a", "workspace", "uploads", "good.txt"), "utf8"), content);
    });
  }
});

test("R3-P1-5: handover rollback preserves staged aside originals and logs on rename failure and recovers cleanly on retry", async () => {
  const { Handover } = await import("../src/replica/handover.ts");
  const { newCtx } = await import("../src/store/handover.ts");
  const base = tempDir("r3-p15-rollback-");
  const dataDir = join(base, "data");
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, "stillfail.db");
  const store = Store.open(dbPath, join(dataDir, "archive"));
  try {
    const id = "ho-r3-p15";
    const key = "chat:room-a";
    const roomWs = join(dataDir, "sessions", "chat", "room-a", "workspace");
    mkdirSync(roomWs, { recursive: true });
    const targetFile = join(roomWs, "precious.txt");
    const inDir = join(dataDir, "replica", "handover", "in", id);
    const asideDir = join(inDir, "aside");
    mkdirSync(asideDir, { recursive: true });
    const stagedName = "orig-1234";
    writeFileSync(join(asideDir, stagedName), "ORIGINAL-PRECIOUS-DATA");
    writeFileSync(join(asideDir, "list.txt"), `${JSON.stringify({ path: targetFile, name: stagedName })}\n`);
    writeFileSync(
      join(dataDir, "replica", "handover", "in", `${id}.json`),
      JSON.stringify({
        id,
        origin: ORIGIN,
        keys: [key],
        ws: HOME,
        at: NOW,
        step: "coming",
        carry: null,
        error: null,
        stoppedFor: null,
        bindings: {},
        boot: 0,
        ctx: newCtx({ from: ORIGIN, here: "b".repeat(64), fromData: "/old", toData: dataDir, connects: {}, profiles: {}, ws: `coming:${HOME}` }),
      }),
    );

    const handover = new Handover({
      data: dataDir,
      reposDir: join(dataDir, "repos"),
      store,
      here: () => "b".repeat(64),
      home: () => HOME,
      ask: async () => ({ ok: true }),
      fibers: {
        now: () => NOW,
        sleep: async () => {},
        after: () => () => {},
        fork: () => ({ interrupt: async () => {} }),
      } as any,
      told: {
        tell: async () => {},
        wait: async () => ({ ok: true }),
        answer: () => {},
        close: () => {},
      } as any,
      hold: () => () => {},
      release: async () => {},
      route: async () => {},
      stopJobs: async () => [],
      startJobs: async () => {},
      isOpen: () => true,
      inWorkspace: () => true,
    } as any);

    // Make roomWs read-only so rename(aside/orig-1234, roomWs/precious.txt) fails with EACCES.
    chmodSync(roomWs, 0o555);
    const answer = handover.answers(() => true);
    await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id }, HOME);
    // Wait for background #dropIn to fail on EACCES and verify staged original + list.txt + inDir are preserved!
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(existsSync(join(asideDir, stagedName)), true, "staged original must be preserved after rename failure");
    assert.equal(existsSync(join(asideDir, "list.txt")), true, "aside/list.txt must be preserved after rename failure");
    assert.equal(readFileSync(join(asideDir, stagedName), "utf8"), "ORIGINAL-PRECIOUS-DATA");

    // Restore directory permissions and retry drop: original must be restored cleanly!
    chmodSync(roomWs, 0o755);
    await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id }, HOME);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(readFileSync(targetFile, "utf8"), "ORIGINAL-PRECIOUS-DATA", "retry must cleanly restore original file");
    assert.equal(existsSync(inDir), false, "inDir cleaned up only after full rollback succeeds");
  } finally {
    try {
      chmodSync(join(dataDir, "sessions", "chat", "room-a", "workspace"), 0o755);
    } catch {}
    store.close();
  }
});

test("R3-P1-4: replica-export preserves legitimate external workspace attachments (not silently dropped)", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} external workspace attachment is exported`, async () => {
      const base = tempDir(`r3-p14-extws-${eng.name}-`);
      const dataDir = join(base, "data");
      const extProject = join(base, "user-project");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(extProject, "uploads"), { recursive: true });
      const extFile = join(extProject, "uploads", "design.txt");
      const payload = "external-workspace-attachment";
      writeFileSync(extFile, payload);

      const dbPath = join(dataDir, "stillfail.db");
      const store = Store.open(dbPath, join(dataDir, "archive"));
      const tRow = chat(store, dataDir, "chat:extws", HOME, 1);
      store.db.prepare("UPDATE sessions SET workspace = ? WHERE key = ?").run(extProject, "chat:extws");
      store.insertMessage({
        thread: tRow,
        ts: "300.1",
        authorKind: "person",
        author: "lin@example.com",
        text: "attached from external workspace",
        attachments: [{ name: "design.txt", path: extFile, size: payload.length }],
      });
      store.close();

      const replicaDir = join(dataDir, "replica");
      await withEngine(eng.name, async () => {
        const runner = new ProgramRunner({ db: dbPath, replica: replicaDir, dataDir, origin: ORIGIN });
        try {
          await runner.places({ home: HOME, workspaces: [{ workspace: HOME, name: "test" }] });
          const pass = await runner.pass(nothingTold());
          const head = pass.heads[HOME];
          assert.ok(head !== undefined);
          assert.equal(head.files[sha256(payload)], payload.length, "legitimate external workspace attachment must be exported");
        } finally {
          await runner.close();
        }
      });
    });
  }
});

test("R4-P0-1: real Handover places Slack thread key cl:C1:1001.000100 into sessions/cl/C1-1001-000100", async () => {
  const { Handover } = await import("../src/replica/handover.ts");
  const { withBytes } = await import("../src/mesh/bus.ts");
  const base = tempDir("r4-p01-slack-ho-");
  const dataDir = join(base, "data");
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, "stillfail.db");
  const store = Store.open(dbPath, join(dataDir, "archive"));
  try {
    const handover = new Handover({
      data: dataDir,
      reposDir: join(dataDir, "repos"),
      store,
      here: () => "b".repeat(64),
      home: () => HOME,
      ask: async () => ({ ok: true }),
      accounts: { here: () => "cc", present: () => true } as any,
      fibers: {
        now: () => NOW,
        sleep: async () => {},
        after: () => () => {},
        fork: () => ({ interrupt: async () => {} }),
      } as any,
      told: { tell: async () => {}, wait: async () => ({ ok: true }), answer: () => {}, close: () => {} } as any,
      hold: () => () => {},
      release: async () => {},
      route: async () => {},
      stopJobs: async () => [],
      startJobs: async () => {},
      isOpen: () => true,
      inWorkspace: () => true,
    } as any);

    const answer = handover.answers(() => true);
    const id = "ho-r4-p01-slack";
    const key = "cl:C1:1001.000100";
    const oldData = "/old/data";
    const oldRoom = join(oldData, "sessions", "cl", "C1-1001-000100");
    const oldWs = join(oldRoom, "workspace");

    await answer(
      ORIGIN,
      {
        method: "handover.begin",
        workspace: HOME,
        origin: ORIGIN,
        id,
        keys: [key],
        ws: HOME,
        dataDir: oldData,
        accounts: {},
        nowhere: [],
        machines: {},
        connects: {},
        described: [],
        stoppedFor: null,
        bindings: {},
      },
      HOME,
    );

    const payload = "slack-thread-workspace-file";
    const fileHash = sha256(payload);
    const listContent = `${JSON.stringify({ path: join(oldWs, "notes.txt"), hash: fileHash, size: payload.length, mode: 0o644, mtimeMs: NOW })}\n`;
    const listHash = sha256(listContent);
    const indexObj = {
      v: 2,
      dataDir: oldData,
      sessions: [{ key, workspace: oldWs, room: oldRoom, list: listHash, files: 1, bytes: payload.length, at: listHash }],
      gits: [],
      skipped: [],
      jobs: [],
      bundles: {},
      files: 1,
      bytes: payload.length,
    };
    const indexBytes = Buffer.from(JSON.stringify(indexObj));
    const indexHash = sha256(indexBytes);

    const toBytes = async function* (b: Buffer) { yield b; };
    await answer(ORIGIN, withBytes({ method: "handover.put", workspace: HOME, origin: ORIGIN, id, name: fileHash }, toBytes(Buffer.from(payload))), HOME);
    await answer(ORIGIN, withBytes({ method: "handover.put", workspace: HOME, origin: ORIGIN, id, name: listHash }, toBytes(Buffer.from(listContent))), HOME);
    await answer(ORIGIN, withBytes({ method: "handover.put", workspace: HOME, origin: ORIGIN, id, name: indexHash }, toBytes(indexBytes)), HOME);

    const placedRes = await answer(ORIGIN, { method: "handover.place", workspace: HOME, origin: ORIGIN, id, carry: indexHash }, HOME);
    assert.equal(placedRes?.ok, true, "Slack thread handover.place must succeed");
    assert.equal(readFileSync(join(dataDir, "sessions", "cl", "C1-1001-000100", "workspace", "notes.txt"), "utf8"), payload);
  } finally {
    store.close();
  }
});

test("R4-P0-2: restore strips untrusted host attachment path so subsequent export cannot exfiltrate host secret", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} host secret in restored attachments is stripped and never exported`, async () => {
      const base = tempDir(`r4-p02-exfil-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const hostSecretDir = join(base, "host-secrets");
      mkdirSync(hostSecretDir, { recursive: true });
      const hostSecretPath = join(hostSecretDir, "api-key.txt");
      const secretPayload = "TOP-SECRET-HOST-CREDENTIAL-9531";
      writeFileSync(hostSecretPath, secretPayload);
      const secretHash = sha256(secretPayload);

      const dbPath = makeEmptyStationDb(dataDir);
      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: {},
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "T", creator: "lin@example.com", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:a",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/old/data/sessions/chat/a/workspace",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:a", connect: "chat", joined_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "lin@example.com",
              text: "exfil attempt",
              // No restore_files blob! Just a raw host path in attachments.
              attachments: JSON.stringify([{ name: "api-key.txt", path: hostSecretPath, size: secretPayload.length }]),
              at: 1,
            },
          },
        ],
        blobs: {},
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} restore should succeed after stripping untrusted path: ${JSON.stringify(out)}`);

        // Verify SQLite does NOT retain the host secret path.
        const checkStore = Store.open(dbPath, join(dataDir, "archive"));
        try {
          const row = checkStore.db.prepare("SELECT attachments FROM entries WHERE thread = 1 AND n = 1").get() as { attachments: string };
          const atts = JSON.parse(row.attachments) as { path: string }[];
          assert.equal(atts[0]?.path, "", `${eng.name} must strip untrusted local attachment path during restore`);
        } finally {
          checkStore.close();
        }

        // Now run replica-export on the restored DB and confirm the host secret is NEVER exported.
        const replicaDir = join(dataDir, "replica-export-check");
        const runner = new ProgramRunner({ db: dbPath, replica: replicaDir, dataDir, origin: ORIGIN });
        try {
          await runner.places({ home: HOME, workspaces: [{ workspace: HOME, name: "test" }] });
          const pass = await runner.pass(nothingTold());
          const head = pass.heads[HOME];
          assert.equal(head?.files?.[secretHash], undefined, `${eng.name} export must NEVER read/export host secret`);
        } finally {
          await runner.close();
        }
      });
    });
  }
});

test("R4-P1-1: production Handover wires allowedTranscripts and blocks cross-session transcript/agy tampering + prefix spoofing", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  await t.test("real Handover blocks cross-session transcript and agy conversation overwrite", async () => {
    const { Handover } = await import("../src/replica/handover.ts");
    const { withBytes } = await import("../src/mesh/bus.ts");
    const base = tempDir("r4-p11-ho-tr-");
    const dataDir = join(base, "data");
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "stillfail.db");
    const store = Store.open(dbPath, join(dataDir, "archive"));
    try {
      const handover = new Handover({
        data: dataDir,
        reposDir: join(dataDir, "repos"),
        store,
        here: () => "b".repeat(64),
        home: () => HOME,
        ask: async () => ({ ok: true }),
        accounts: { here: () => "cc", present: () => true } as any,
        fibers: {
          now: () => NOW,
          sleep: async () => {},
          after: () => () => {},
          fork: () => ({ interrupt: async () => {} }),
        } as any,
        told: { tell: async () => {}, wait: async () => ({ ok: true }), answer: () => {}, close: () => {} } as any,
        hold: () => () => {},
        release: async () => {},
        route: async () => {},
        stopJobs: async () => [],
        startJobs: async () => {},
        isOpen: () => true,
        inWorkspace: () => true,
      } as any);

      const answer = handover.answers(() => true);
      const id = "ho-r4-p11-tr";
      const key = "chat:room-a";
      const oldData = "/old/data";
      const oldRoom = join(oldData, "sessions", "chat", "room-a");
      const oldWs = join(oldRoom, "workspace");

      await answer(
        ORIGIN,
        {
          method: "handover.begin",
          workspace: HOME,
          origin: ORIGIN,
          id,
          keys: [key],
          ws: HOME,
          dataDir: oldData,
          accounts: {},
          nowhere: [],
          machines: {},
          connects: {},
          described: [],
          stoppedFor: null,
          bindings: {},
          runtimeSessions: [],
        },
        HOME,
      );

      const evilPayload = "TAMPERED-OTHER-CONVERSATION";
      const fileHash = sha256(evilPayload);
      const victimAgyOld = join(oldData, "homes", "cc", "agy", ".gemini", "antigravity-cli", "conversations", "victim.db-wal");
      const listContent = `${JSON.stringify({ path: victimAgyOld, hash: fileHash, size: evilPayload.length, mode: 0o644, mtimeMs: NOW })}\n`;
      const listHash = sha256(listContent);
      const indexObj = {
        v: 2,
        dataDir: oldData,
        sessions: [{ key, workspace: oldWs, room: oldRoom, list: listHash, files: 1, bytes: evilPayload.length, at: listHash }],
        gits: [],
        skipped: [],
        jobs: [],
        bundles: {},
        files: 1,
        bytes: evilPayload.length,
      };
      const indexBytes = Buffer.from(JSON.stringify(indexObj));
      const indexHash = sha256(indexBytes);

      const toBytes = async function* (b: Buffer) { yield b; };
      await answer(ORIGIN, withBytes({ method: "handover.put", workspace: HOME, origin: ORIGIN, id, name: fileHash }, toBytes(Buffer.from(evilPayload))), HOME);
      await answer(ORIGIN, withBytes({ method: "handover.put", workspace: HOME, origin: ORIGIN, id, name: listHash }, toBytes(Buffer.from(listContent))), HOME);
      await answer(ORIGIN, withBytes({ method: "handover.put", workspace: HOME, origin: ORIGIN, id, name: indexHash }, toBytes(indexBytes)), HOME);

      await assert.rejects(
        () => answer(ORIGIN, { method: "handover.place", workspace: HOME, origin: ORIGIN, id, carry: indexHash }, HOME),
        /transcript|unauthorized|unsafe|没能带上它的文件/i,
      );
      assert.equal(existsSync(join(dataDir, "homes", "cc", "agy", ".gemini", "antigravity-cli", "conversations", "victim.db-wal")), false);
    } finally {
      store.close();
    }
  });

  for (const eng of engines) {
    await t.test(`engine=${eng.name} transcript_path_allowed rejects bare string prefix spoof`, async () => {
      const fx = makeCarryFixture(`r4-p11-prefix-${eng.name}-`);
      const payload = '{"role":"user","content":"prefix-spoof"}\n';
      const h = sha256(payload);
      writeFileSync(join(fx.fromDir, h), payload);
      const listHash = sha256("list-prefix");
      const spoofedOld = join(fx.oldData, "transcripts", "claude", "proj-evil", "s.jsonl");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { key: "chat:room-a", workspace: fx.wsOld, room: fx.roomOld, list: listHash },
        listHash,
        [{ path: spoofedOld, hash: h, size: payload.length, mode: 0o644, mtimeMs: NOW }],
      );
      await withEngine(eng.name, async () => {
        await assert.rejects(
          () =>
            placeSoon(fx.newData, idxPath, fx.fromDir, null, null, null, false, undefined, {
              allowedRooms: { "chat:room-a": fx.roomNew },
              allowedTranscripts: [join(fx.newData, "transcripts", "claude", "proj")],
            }),
          /transcript|unauthorized|unsafe/i,
        );
      });
      assert.equal(existsSync(join(fx.newData, "transcripts", "claude", "proj-evil", "s.jsonl")), false);
    });
  }
});

test("R4-P1-2: mixed thread (internal + external workspace) still enforces internal room boundary on attachments", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} mixed thread rejects attachment pointing to another internal session room`, async () => {
      const base = tempDir(`r4-p12-mixed-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);

      const victimAttOld = "/old/data/sessions/chat/victim/workspace/uploads/pwn.txt";
      const payload = "cross-room-pwn";
      const h = sha256(payload);

      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: { [h]: payload.length },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "Mixed", creator: "lin@example.com", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:a",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/old/data/sessions/chat/a/workspace",
              token: "tok1",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          {
            r: "sessions",
            row: {
              key: "chat:ext",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/external/project",
              token: "tok2",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:a", connect: "chat", joined_at: 1 } },
          { r: "thread_sessions", row: { thread: 1, session: "chat:ext", connect: "chat", joined_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "lin@example.com",
              text: "mixed bypass",
              attachments: JSON.stringify([{ name: "pwn.txt", path: victimAttOld, size: payload.length }]),
              at: 1,
            },
          },
          { file: h, size: payload.length, path: victimAttOld },
        ],
        blobs: { [h]: payload },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} mixed thread must strip cross-room attachment cleanly, got: ${JSON.stringify(out)}`);
        assert.equal(out.files, 0);
        assert.equal(out.missing, 1);
      });
      assert.equal(existsSync(join(dataDir, "sessions", "chat", "victim", "workspace", "uploads", "pwn.txt")), false);
    });
  }
});

test("R4-P1-3: handover #dropIn rollback is idempotent across partial made/aside failure, crash replay, and rejects non-ENOENT log read errors", async (t) => {
  const { Handover } = await import("../src/replica/handover.ts");
  const { newCtx } = await import("../src/store/handover.ts");

  const makeHandover = (dataDir: string, store: Store) =>
    new Handover({
      data: dataDir,
      reposDir: join(dataDir, "repos"),
      store,
      here: () => "b".repeat(64),
      home: () => HOME,
      ask: async () => ({ ok: true }),
      fibers: { now: () => NOW, sleep: async () => {}, after: () => () => {}, fork: () => ({ interrupt: async () => {} }) } as any,
      told: { tell: async () => {}, wait: async () => ({ ok: true }), answer: () => {}, close: () => {} } as any,
      hold: () => () => {},
      release: async () => {},
      route: async () => {},
      stopJobs: async () => [],
      startJobs: async () => {},
      isOpen: () => true,
      inWorkspace: () => true,
    } as any);

  const writeInMeta = (dataDir: string, id: string, key: string) => {
    writeFileSync(
      join(dataDir, "replica", "handover", "in", `${id}.json`),
      JSON.stringify({
        id,
        origin: ORIGIN,
        keys: [key],
        ws: HOME,
        at: NOW,
        step: "coming",
        carry: null,
        error: null,
        stoppedFor: null,
        bindings: {},
        boot: 0,
        ctx: newCtx({ from: ORIGIN, here: "b".repeat(64), fromData: "/old", toData: dataDir, connects: {}, profiles: {}, ws: `coming:${HOME}` }),
      }),
    );
  };

  await t.test("made fails while aside succeeds -> retry converges cleanly", async () => {
    const base = tempDir("r4-p13-made-aside-");
    const dataDir = join(base, "data");
    mkdirSync(dataDir, { recursive: true });
    const store = Store.open(join(dataDir, "stillfail.db"), join(dataDir, "archive"));
    const id = "ho-r4-p13-a";
    const key = "chat:room-a";
    const roomWs = join(dataDir, "sessions", "chat", "room-a", "workspace");
    const lockedSub = join(roomWs, "locked");
    mkdirSync(lockedSub, { recursive: true });
    const madeFile = join(lockedSub, "new.txt");
    writeFileSync(madeFile, "NEW-PLACED");
    const asideTarget = join(roomWs, "orig.txt");
    const inDir = join(dataDir, "replica", "handover", "in", id);
    const asideDir = join(inDir, "aside");
    mkdirSync(asideDir, { recursive: true });
    writeFileSync(join(asideDir, "orig-1"), "ORIG-DATA");
    writeFileSync(join(inDir, "made.txt"), `${JSON.stringify({ path: madeFile })}\n`);
    writeFileSync(join(asideDir, "list.txt"), `${JSON.stringify({ path: asideTarget, name: "orig-1" })}\n`);
    writeInMeta(dataDir, id, key);
    try {
      chmodSync(lockedSub, 0o555);
      const answer = makeHandover(dataDir, store).answers(() => true);
      await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id }, HOME);
      await new Promise((r) => setTimeout(r, 150));
      // asideTarget restored, madeFile failed -> inDir must stay, retry after chmod must succeed!
      assert.equal(readFileSync(asideTarget, "utf8"), "ORIG-DATA");
      assert.equal(existsSync(inDir), true);

      chmodSync(lockedSub, 0o755);
      await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id }, HOME);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(existsSync(madeFile), false, "retry must remove remaining made file");
      assert.equal(existsSync(inDir), false, "retry must converge and remove inDir");
    } finally {
      try { chmodSync(lockedSub, 0o755); } catch {}
      store.close();
    }
  });

  await t.test("crash mid-aside (staged moved back, list.txt still present) -> retry converges cleanly", async () => {
    const base = tempDir("r4-p13-crash-");
    const dataDir = join(base, "data");
    mkdirSync(dataDir, { recursive: true });
    const store = Store.open(join(dataDir, "stillfail.db"), join(dataDir, "archive"));
    const id = "ho-r4-p13-b";
    const key = "chat:room-a";
    const roomWs = join(dataDir, "sessions", "chat", "room-a", "workspace");
    mkdirSync(roomWs, { recursive: true });
    const restoredAlready = join(roomWs, "already.txt");
    writeFileSync(restoredAlready, "ALREADY-RESTORED");
    const stillStagedTarget = join(roomWs, "second.txt");
    const inDir = join(dataDir, "replica", "handover", "in", id);
    const asideDir = join(inDir, "aside");
    mkdirSync(asideDir, { recursive: true });
    // staged file for already.txt is gone (moved back before crash), staged file for second.txt still present.
    writeFileSync(join(asideDir, "second-1"), "SECOND-ORIG");
    writeFileSync(
      join(asideDir, "list.txt"),
      `${JSON.stringify({ path: restoredAlready, name: "already-1" })}\n${JSON.stringify({ path: stillStagedTarget, name: "second-1" })}\n`,
    );
    writeInMeta(dataDir, id, key);
    try {
      const answer = makeHandover(dataDir, store).answers(() => true);
      await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id }, HOME);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(readFileSync(restoredAlready, "utf8"), "ALREADY-RESTORED");
      assert.equal(readFileSync(stillStagedTarget, "utf8"), "SECOND-ORIG");
      assert.equal(existsSync(inDir), false, "crash replay must converge and remove inDir");
    } finally {
      store.close();
    }
  });

  await t.test("non-ENOENT error reading aside/list.txt preserves inDir instead of swallowing", async () => {
    const base = tempDir("r4-p13-eisdir-");
    const dataDir = join(base, "data");
    mkdirSync(dataDir, { recursive: true });
    const store = Store.open(join(dataDir, "stillfail.db"), join(dataDir, "archive"));
    const id = "ho-r4-p13-c";
    const key = "chat:room-a";
    const inDir = join(dataDir, "replica", "handover", "in", id);
    const asideDir = join(inDir, "aside");
    // Make aside/list.txt a directory so readFile fails with EISDIR (non-ENOENT)!
    mkdirSync(join(asideDir, "list.txt"), { recursive: true });
    writeInMeta(dataDir, id, key);
    try {
      const answer = makeHandover(dataDir, store).answers(() => true);
      await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id }, HOME);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(existsSync(inDir), true, "non-ENOENT read error must preserve inDir and not mark dropped");
    } finally {
      store.close();
    }
  });
});

test("R5-1: merge:true restore never strips pre-existing local entries/letters external attachments", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} pre-existing local entries & letters external attachments survive merge restore`, async () => {
      const base = tempDir(`r5-1-merge-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);

      // Pre-populate receiving station with legitimate local thread, external workspace session, entry + letter.
      const extProject = join(base, "local-ext-project");
      mkdirSync(join(extProject, "uploads"), { recursive: true });
      const localEntryAtt = join(extProject, "uploads", "local-entry.txt");
      const localLetterAtt = join(extProject, "uploads", "local-letter.txt");
      writeFileSync(localEntryAtt, "local-entry-data");
      writeFileSync(localLetterAtt, "local-letter-data");

      const store = Store.open(dbPath, join(dataDir, "archive"));
      const localTid = chat(store, dataDir, "chat:local-ext", HOME, 1);
      store.db.prepare("UPDATE sessions SET workspace = ? WHERE key = ?").run(extProject, "chat:local-ext");
      store.insertMessage({
        thread: localTid,
        ts: "10.1",
        authorKind: "person",
        author: "lin@example.com",
        text: "local entry",
        attachments: [{ name: "local-entry.txt", path: localEntryAtt, size: 16 }],
      });
      store.insertLetter({
        thread: localTid,
        ts: "10.2",
        authorKind: "agent",
        author: "chat:local-ext",
        text: "local letter",
        attachments: [{ name: "local-letter.txt", path: localLetterAtt, size: 17 }],
        letter: { way: "out", title: "Local", link: null },
      });
      store.close();

      // Prepare merge:true restore bundle for an unrelated thread carrying a malicious host secret path.
      const hostSecret = join(base, "host-secret.txt");
      writeFileSync(hostSecret, "SECRET");
      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: {},
        batchRecords: [
          { r: "threads", row: { id: 99, surface: "ember", channel: "C", thread_ts: "99.1", title: "Incoming", creator: "lin@example.com", created_at: 2 } },
          {
            r: "sessions",
            row: {
              key: "chat:incoming",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/old/data/sessions/chat/incoming/workspace",
              token: "tok-in",
              created_at: 2,
              last_active_at: 2,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 99, session: "chat:incoming", connect: "chat", joined_at: 2 } },
          {
            r: "entries",
            row: {
              thread: 99,
              n: 1,
              ts: "99.1",
              kind: "message",
              author_kind: "person",
              author: "lin@example.com",
              text: "incoming evil",
              attachments: JSON.stringify([{ name: "host-secret.txt", path: hostSecret, size: 6 }]),
              at: 2,
            },
          },
        ],
        blobs: {},
      });
      // Enable merge:true in ready.json
      const readyPath = readyFile(dataDir);
      const readyObj = JSON.parse(readFileSync(readyPath, "utf8"));
      readyObj.merge = true;
      readyObj.ws = HOME;
      writeFileSync(readyPath, JSON.stringify(readyObj));

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} merge restore must succeed: ${JSON.stringify(out)}`);
      });

      const checkStore = Store.open(dbPath, join(dataDir, "archive"));
      try {
        const localEntry = checkStore.db.prepare("SELECT attachments FROM entries WHERE thread = ? AND ts = '10.1'").get(localTid) as { attachments: string };
        assert.equal(JSON.parse(localEntry.attachments)[0]?.path, localEntryAtt, `${eng.name} must NOT strip pre-existing local entry attachment`);
        const localLetter = checkStore.db.prepare("SELECT attachments FROM letters WHERE thread = ? AND ts = '10.2'").get(localTid) as { attachments: string };
        assert.equal(JSON.parse(localLetter.attachments)[0]?.path, localLetterAtt, `${eng.name} must NOT strip pre-existing local letter attachment`);
        const incomingEntry = checkStore.db.prepare("SELECT attachments FROM entries WHERE ts = '99.1'").get() as { attachments: string };
        assert.equal(JSON.parse(incomingEntry.attachments)[0]?.path, "", `${eng.name} must strip newly imported untrusted external path`);
      } finally {
        checkStore.close();
      }
    });
  }
});

test("R5-2: empty allowed_rooms fails closed (strips + counts missing) and legacy <data>/uploads/<x> does not brick restore", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} external-only thread cannot write into another internal session room`, async () => {
      const base = tempDir(`r5-2-empty-rooms-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);
      const victimAttOld = "/old/data/sessions/chat/victim/workspace/uploads/pwn.txt";
      const payload = "pwn-via-empty-allowed-rooms";
      const h = sha256(payload);

      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: { [h]: payload.length },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "ExtOnly", creator: "lin@example.com", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:extonly",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              workspace: "/external/only/project",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:extonly", connect: "chat", joined_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "lin@example.com",
              text: "sneaky internal room write",
              attachments: JSON.stringify([{ name: "pwn.txt", path: victimAttOld, size: payload.length }]),
              at: 1,
            },
          },
          { file: h, size: payload.length, path: victimAttOld },
        ],
        blobs: { [h]: payload },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} must strip cross-room attachment without bricking restore: ${JSON.stringify(out)}`);
        assert.equal(out.missing, 1, `${eng.name} stripped cross-room attachment must count as missing`);
      });
      assert.equal(existsSync(join(dataDir, "sessions", "chat", "victim", "workspace", "uploads", "pwn.txt")), false, "victim room must NOT be written");
    });

    await t.test(`engine=${eng.name} legacy <data>/uploads/<x> attachment strips + counts missing without bricking restore`, async () => {
      const base = tempDir(`r5-2-legacy-up-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);
      const legacyAttOld = "/old/data/uploads/legacy-shot.png";
      const payload = "legacy-upload-bytes";
      const h = sha256(payload);

      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: { [h]: payload.length },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "Legacy", creator: "lin@example.com", created_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "lin@example.com",
              text: "old staged upload",
              attachments: JSON.stringify([{ name: "legacy-shot.png", path: legacyAttOld, size: payload.length }]),
              at: 1,
            },
          },
          { file: h, size: payload.length, path: legacyAttOld },
        ],
        blobs: { [h]: payload },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} legacy <data>/uploads/<x> must not brick restore: ${JSON.stringify(out)}`);
        assert.equal(out.missing, 1);
      });
      assert.equal(existsSync(join(dataDir, "uploads", "legacy-shot.png")), false);
    });
  }
});

test("R5-3: Grok/DSH real Finder transcript layouts, Codex exact full-ID matching (no suffix overlap), and legacy compat", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} Codex rejects suffix-overlapping session ID (abc vs 123-abc)`, async () => {
      const fx = makeCarryFixture(`r5-3-codex-suf-${eng.name}-`);
      const payload = '{"type":"event"}\n';
      const h = sha256(payload);
      writeFileSync(join(fx.fromDir, h), payload);
      const listHash = sha256("list-codex-suf");
      const victimRolloutOld = join(fx.oldData, "transcripts", "codex", "2026", "11", "30", "rollout-2026-11-30T10-00-00-123-abc.jsonl");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { key: "chat:room-a", workspace: fx.wsOld, room: fx.roomOld, list: listHash },
        listHash,
        [{ path: victimRolloutOld, hash: h, size: payload.length, mode: 0o644, mtimeMs: NOW }],
      );
      await withEngine(eng.name, async () => {
        await assert.rejects(
          () =>
            placeSoon(fx.newData, idxPath, fx.fromDir, null, null, null, false, undefined, {
              allowedRooms: { "chat:room-a": fx.roomNew },
              allowedTranscripts: ["codex-id:abc"],
            }),
          /transcript|unauthorized|unsafe/i,
        );
      });
    });

    await t.test(`engine=${eng.name} Grok and DSH real Finder layouts allow own ID and reject other ID`, async () => {
      const fx = makeCarryFixture(`r5-3-grok-dsh-${eng.name}-`);
      const payload = '{"role":"assistant"}\n';
      const h = sha256(payload);
      writeFileSync(join(fx.fromDir, h), payload);
      const listHash = sha256("list-gd-ok");
      const grokOwn = join(fx.oldData, "transcripts", "grok", "proj-a", "grok-1", "chat_history.jsonl");
      const dshOwn = join(fx.oldData, "transcripts", "dsh", "proj-b", "dsh-1", "session.v1.jsonl");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { key: "chat:room-a", workspace: fx.wsOld, room: fx.roomOld, list: listHash },
        listHash,
        [
          { path: grokOwn, hash: h, size: payload.length, mode: 0o644, mtimeMs: NOW },
          { path: dshOwn, hash: h, size: payload.length, mode: 0o644, mtimeMs: NOW },
        ],
      );
      await withEngine(eng.name, async () => {
        const res = await placeSoon(fx.newData, idxPath, fx.fromDir, null, null, null, false, undefined, {
          allowedRooms: { "chat:room-a": fx.roomNew },
          allowedTranscripts: ["grok-id:grok-1", "dsh-id:dsh-1"],
        });
        assert.equal(res.placed, 2);
      });
      assert.equal(readFileSync(join(fx.newData, "transcripts", "grok", "proj-a", "grok-1", "chat_history.jsonl"), "utf8"), payload);
      assert.equal(readFileSync(join(fx.newData, "transcripts", "dsh", "proj-b", "dsh-1", "session.v1.jsonl"), "utf8"), payload);
    });
  }
});

test("R5-4: export allows workspace/uploads cross-disk symlink while blocking final file symlink and verifies hash on send", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} workspace/uploads symlink exports regular file and blocks final symlink`, async () => {
      const base = tempDir(`r5-4-uploads-link-${eng.name}-`);
      const dataDir = join(base, "data");
      const otherDiskUploads = join(dataDir, "shared-uploads");
      const hostSecret = join(base, "host-secret.txt");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(otherDiskUploads, { recursive: true });
      writeFileSync(hostSecret, "DO-NOT-EXFIL");

      const dbPath = join(dataDir, "stillfail.db");
      const store = Store.open(dbPath, join(dataDir, "archive"));
      const tRow = chat(store, dataDir, "chat:uplink", HOME, 1);
      const wsDir = store.getSession("chat:uplink")!.workspace;
      mkdirSync(wsDir, { recursive: true });
      const uploadsLink = join(wsDir, "uploads");
      symlinkSync(otherDiskUploads, uploadsLink);

      const goodFile = join(uploadsLink, "good.txt");
      const goodPayload = "valid-cross-disk-upload";
      writeFileSync(join(otherDiskUploads, "good.txt"), goodPayload);
      const evilLink = join(uploadsLink, "evil.txt");
      symlinkSync(hostSecret, evilLink);

      store.insertMessage({
        thread: tRow,
        ts: "50.1",
        authorKind: "person",
        author: "lin@example.com",
        text: "cross-disk upload + evil symlink",
        attachments: [
          { name: "good.txt", path: goodFile, size: goodPayload.length },
          { name: "evil.txt", path: evilLink, size: 12 },
        ],
      });
      store.close();

      const replicaDir = join(dataDir, "replica");
      await withEngine(eng.name, async () => {
        const runner = new ProgramRunner({ db: dbPath, replica: replicaDir, dataDir, origin: ORIGIN });
        try {
          await runner.places({ home: HOME, workspaces: [{ workspace: HOME, name: "test" }] });
          const pass = await runner.pass(nothingTold());
          const head = pass.heads[HOME];
          assert.ok(head !== undefined);
          assert.equal(head.files[sha256(goodPayload)], goodPayload.length, `${eng.name} must export regular file under symlinked workspace/uploads`);
          assert.equal(head.files[sha256("DO-NOT-EXFIL")], undefined, `${eng.name} must NOT export final symlink inside workspace/uploads`);
        } finally {
          await runner.close();
        }
      });
    });
  }

  await t.test("FolderPlace.putFile rejects tampered file (SHA-256 mismatch) and symlinked source (O_NOFOLLOW)", async () => {
    const { FolderPlace } = await import("../src/replica/places.ts");
    const base = tempDir("r5-4-putfile-");
    const root = join(base, "replicas");
    const src = join(base, "src.txt");
    const secret = join(base, "secret.txt");
    const link = join(base, "src-link.txt");
    mkdirSync(root, { recursive: true });
    writeFileSync(src, "TAMPERED-CONTENT");
    writeFileSync(secret, "SECRET-CONTENT");
    symlinkSync(secret, link);
    const place = new FolderPlace(root);
    const expectedHash = sha256("ORIGINAL-CONTENT");
    await assert.rejects(() => place.putFile(HOME, ORIGIN, expectedHash, src), /sha256 changed|mismatch/i);
    await assert.rejects(() => place.putFile(HOME, ORIGIN, sha256("SECRET-CONTENT"), link), /ELOOP|symlink|non-regular/i);
  });
});

test("R5-6: carry_place fast-paths same (size, mtime) and hashes same-size different-mtime file before keeping", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} same-size different-mtime different-content file is replaced, not kept`, async () => {
      const fx = makeCarryFixture(`r5-6-kept-hash-${eng.name}-`);
      const realPayload = "REAL-BYTES-12345";
      const stalePayload = "STALE-DATA-99999";
      assert.equal(realPayload.length, stalePayload.length);
      const h = sha256(realPayload);
      writeFileSync(join(fx.fromDir, h), realPayload);

      // Pre-create target file with SAME size, DIFFERENT mtimeMs, and DIFFERENT bytes.
      const dstFile = join(fx.newData, "sessions", "chat", "room-a", "workspace", "check.txt");
      mkdirSync(join(fx.newData, "sessions", "chat", "room-a", "workspace"), { recursive: true });
      writeFileSync(dstFile, stalePayload);
      const tsSec = Math.trunc(NOW / 1000);
      const { utimesSync } = await import("node:fs");
      utimesSync(dstFile, tsSec - 60, tsSec - 60);
      const stMtimeMs = Math.trunc(statSync(dstFile).mtimeMs);

      const listHash = sha256("list-kept-hash");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { key: "chat:room-a", workspace: fx.wsOld, room: fx.roomOld, list: listHash },
        listHash,
        [{ path: join(fx.wsOld, "check.txt"), hash: h, size: realPayload.length, mode: 0o644, mtimeMs: stMtimeMs + 60_000 }],
      );
      await withEngine(eng.name, async () => {
        const res = await placeSoon(fx.newData, idxPath, fx.fromDir, null, null, null, false, undefined, {
          allowedRooms: { "chat:room-a": fx.roomNew },
        });
        assert.equal(res.kept, 0, `${eng.name} must NOT count mismatched-hash file as kept when mtime differs`);
        assert.equal(res.placed, 1, `${eng.name} must overwrite mismatched-hash file`);
      });
      assert.equal(readFileSync(dstFile, "utf8"), realPayload);
    });
  }
});

test("R6-A: PeerPlace/FolderPlace share single-read openVerifiedFile (O_NOFOLLOW + SHA-256) and level() skips single-file mismatch", async (t) => {
  await t.test("PeerPlace.putFile rejects tampered file during streaming and symlinked source before calling ask()", async () => {
    const { PeerPlace } = await import("../src/replica/peers.ts");
    const { bytesOf } = await import("../src/mesh/bus.ts");
    const base = tempDir("r6-a-peer-");
    const src = join(base, "src.txt");
    const secret = join(base, "secret.txt");
    const link = join(base, "link.txt");
    writeFileSync(src, "TAMPERED-PEER-BYTES");
    writeFileSync(secret, "SECRET-PEER-BYTES");
    symlinkSync(secret, link);
    let askCalled = false;
    const peer = new PeerPlace("c".repeat(64), async (_station, req) => {
      askCalled = true;
      const stream = bytesOf(req);
      if (stream !== null) {
        for await (const _chunk of stream) void _chunk;
      }
      return { ok: true };
    });
    await assert.rejects(() => peer.putFile(HOME, ORIGIN, sha256("ORIGINAL-PEER-BYTES"), src), /sha256|digest|mismatch/i);
    askCalled = false;
    await assert.rejects(() => peer.putFile(HOME, ORIGIN, sha256("SECRET-PEER-BYTES"), link), /ELOOP|symlink|non-regular/i);
    assert.equal(askCalled, false, "PeerPlace must not call ask() on symlink source");
  });

  await t.test("level() skips single tampered file (FileDigestMismatchError) without aborting backup round", async () => {
    const { FolderPlace, level } = await import("../src/replica/places.ts");
    const base = tempDir("r6-a-level-skip-");
    const destRoot = join(base, "dest");
    mkdirSync(destRoot, { recursive: true });
    const goodPath = join(base, "good.txt");
    const badPath = join(base, "bad.txt");
    const goodData = "GOOD-FILE-DATA";
    const goodHash = sha256(goodData);
    const badExpectedHash = sha256("EXPECTED-DIFFERENT-DATA");
    writeFileSync(goodPath, goodData);
    writeFileSync(badPath, "TAMPERED-ON-DISK-DATA");
    const dest = new FolderPlace(destRoot);
    const head = {
      v: 1 as const,
      origin: ORIGIN,
      workspace: HOME,
      gen: "1a2b3c-0123abcd",
      name: "test",
      dataDir: base,
      made: NOW,
      to: 1,
      batches: [],
      files: { [goodHash]: goodData.length, [badExpectedHash]: 23 },
      chats: 1,
      messages: 1,
      bytes: goodData.length + 23,
      runs: [],
    };
    const res = await level(
      dest,
      HOME,
      {
        head,
        batch: async () => Buffer.alloc(0),
        sources: async () => new Map([[goodHash, goodPath], [badExpectedHash, badPath]]),
      },
      null,
    );
    assert.equal(res.behind, false);
    if (!res.behind) {
      assert.equal(res.missing, 1, "tampered file must be skipped as missing");
    }
    const held = await dest.held(HOME, ORIGIN);
    assert.ok(held.files.includes(goodHash), "good file must be present at dest");
    assert.ok(!held.files.includes(badExpectedHash), "tampered file must not be uploaded");
  });
});

test("R6-B: restore derives room from session key, never backfills skipped duplicate local messages, and binds transcripts to imported sessions", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} forged sessions.workspace cannot authorize writing to victim room`, async () => {
      const base = tempDir(`r6-b-forged-ws-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);
      const victimAttOld = "/old/data/sessions/chat/victim/workspace/uploads/pwn.txt";
      const payload = "pwn-via-forged-session-workspace";
      const h = sha256(payload);

      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: { [h]: payload.length },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "Forged", creator: "lin@example.com", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:attacker",
              connect: "chat",
              scope: "all",
              runtime: "claude",
              profile: "p",
              // Maliciously claims victim's room in sessions.workspace!
              workspace: "/old/data/sessions/chat/victim/workspace",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:attacker", connect: "chat", joined_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "1.1",
              kind: "message",
              author_kind: "person",
              author: "lin@example.com",
              text: "forged workspace",
              attachments: JSON.stringify([{ name: "pwn.txt", path: victimAttOld, size: payload.length }]),
              at: 1,
            },
          },
          { file: h, size: payload.length, path: victimAttOld },
        ],
        blobs: { [h]: payload },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} must strip forged cross-room attachment without bricking restore, got: ${JSON.stringify(out)}`);
        assert.equal(out.missing, 1, `${eng.name} forged cross-room attachment must be counted as missing`);
      });
      assert.equal(existsSync(join(dataDir, "sessions", "chat", "victim", "workspace", "uploads", "pwn.txt")), false);
    });

    await t.test(`engine=${eng.name} restore rejects/skips transcript for session not in imported sessions`, async () => {
      const base = tempDir(`r6-b-tr-bind-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);
      const { zstdCompressSync } = await import("node:zlib");
      const evilTrPlain = Buffer.from('{"role":"assistant","content":"INJECTED"}\n');
      const evilTrZst = zstdCompressSync(evilTrPlain);
      const chunkHash = sha256(evilTrZst);
      const victimTrOld = "/old/data/transcripts/agy/victim-unimported-session.jsonl";

      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: {},
        headTrFiles: { [chunkHash]: evilTrZst.length },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "TrBind", creator: "lin@example.com", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:a",
              connect: "chat",
              scope: "all",
              runtime: "agy",
              profile: "p",
              workspace: "/old/data/sessions/chat/a/workspace",
              runtime_session_id: "allowed-own-id",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:a", connect: "chat", joined_at: 1 } },
          { tr: victimTrOld, room: "/old/data/sessions/chat/a", mode: 0o644, chunks: [chunkHash] },
        ],
        blobs: { [chunkHash]: evilTrZst },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} restore should succeed while skipping unimported transcript: ${JSON.stringify(out)}`);
        assert.equal(out.missing, 1, `${eng.name} unimported transcript must be skipped as missing`);
      });
      assert.equal(existsSync(join(dataDir, "transcripts", "agy", "victim-unimported-session.jsonl")), false, "unimported session transcript must NEVER be written");
    });

    await t.test(`engine=${eng.name} merge restore never backfills attachment for skipped duplicate local message`, async () => {
      const base = tempDir(`r6-b-merge-nobackfill-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = join(dataDir, "stillfail.db");
      const localAttPath = join(dataDir, "sessions", "chat", "local-room", "workspace", "uploads", "deleted-locally.txt");
      const store = Store.open(dbPath, join(dataDir, "archive"));
      const tLocal = store.openThread("slack", "C_SHARED", "100.1", "LocalShared", "lin@example.com").id;
      store.insertMessage({
        thread: tLocal,
        ts: "100.1",
        authorKind: "person",
        author: "lin@example.com",
        text: "already local",
        attachments: [{ name: "deleted-locally.txt", path: localAttPath, size: 12 }],
      });
      store.close();
      assert.equal(existsSync(localAttPath), false);

      const forgedPayload = "FORGED-BACKFILL-BYTES";
      const forgedHash = sha256(forgedPayload);
      const oldAttPath = "/old/data/sessions/chat/local-room/workspace/uploads/deleted-locally.txt";
      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: { [forgedHash]: forgedPayload.length },
        merge: true,
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "slack", channel: "C_SHARED", thread_ts: "100.1", title: "LocalShared", creator: "lin@example.com", created_at: 1 } },
          {
            r: "entries",
            row: {
              thread: 1,
              n: 1,
              ts: "100.1",
              kind: "message",
              author_kind: "person",
              author: "lin@example.com",
              text: "already local",
              attachments: JSON.stringify([{ name: "deleted-locally.txt", path: oldAttPath, size: forgedPayload.length }]),
              at: 1,
            },
          },
          { file: forgedHash, size: forgedPayload.length, path: oldAttPath },
        ],
        blobs: { [forgedHash]: forgedPayload },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} merge restore should complete cleanly: ${JSON.stringify(out)}`);
        assert.equal(out.files, 0, `${eng.name} must NOT place file for skipped duplicate local message`);
      });
      assert.equal(existsSync(localAttPath), false, "deleted local attachment must NEVER be backfilled by merge restore");
    });
  }
});

test("R6-D: boundary consistency (uploads symlink outside dataDir blocked, case-insensitive runtimeIdOwnedByOther, strict DSH session.vN.jsonl)", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  await t.test("Store.runtimeIdOwnedByOther uses indexed SEARCH (no COLLATE NOCASE table SCAN)", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const base = tempDir("r6-d-nocase-");
    const dbPath = join(base, "stillfail.db");
    const store = Store.open(dbPath, join(base, "archive"));
    try {
      chat(store, base, "chat:victim", HOME, 1);
      store.setRuntimeSessionId("chat:victim", "conv-lower-1");
      assert.equal(store.runtimeIdOwnedByOther("CONV-LOWER-1", new Set(["chat:attacker"])), true);
      assert.equal(store.runtimeIdOwnedByOther("conv-lower-1", new Set(["chat:victim"])), false);
    } finally {
      store.close();
    }
    const raw = new DatabaseSync(dbPath);
    try {
      const plan1 = raw.prepare("EXPLAIN QUERY PLAN SELECT key FROM sessions WHERE runtime_session_id IS NOT NULL AND runtime_session_id IN (?, ?)").all("CONV-LOWER-1", "conv-lower-1") as { detail: string }[];
      const plan2 = raw.prepare("EXPLAIN QUERY PLAN SELECT session_key FROM runtime_sessions WHERE id IN (?, ?)").all("CONV-LOWER-1", "conv-lower-1") as { detail: string }[];
      assert.ok(plan1.some((p) => /SEARCH sessions USING INDEX sessions_by_runtime_id/i.test(p.detail)), `expected indexed SEARCH on sessions, got: ${JSON.stringify(plan1)}`);
      assert.ok(plan2.some((p) => /SEARCH runtime_sessions USING INDEX runtime_sessions_by_id/i.test(p.detail)), `expected indexed SEARCH on runtime_sessions, got: ${JSON.stringify(plan2)}`);
    } finally {
      raw.close();
    }
  });

  for (const eng of engines) {
    await t.test(`engine=${eng.name} export allows cross-disk uploads symlink while blocking cross-room uploads symlink`, async () => {
      const base = tempDir(`r6-d-up-out-${eng.name}-`);
      const dataDir = join(base, "data");
      const externalDisk = join(base, "external-disk-uploads");
      const victimRoom = join(dataDir, "sessions", "chat", "victim", "workspace");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(externalDisk, { recursive: true });
      mkdirSync(victimRoom, { recursive: true });
      const diskPayload = "CROSS-DISK-UPLOAD-ALLOWED";
      const victimPayload = "VICTIM-ROOM-SECRET";
      writeFileSync(join(externalDisk, "ok.txt"), diskPayload);
      writeFileSync(join(victimRoom, "secret.txt"), victimPayload);

      const dbPath = join(dataDir, "stillfail.db");
      const store = Store.open(dbPath, join(dataDir, "archive"));
      const tOk = chat(store, dataDir, "chat:updisk", HOME, 1);
      const wsOk = store.getSession("chat:updisk")!.workspace;
      mkdirSync(wsOk, { recursive: true });
      symlinkSync(externalDisk, join(wsOk, "uploads"));
      store.insertMessage({
        thread: tOk,
        ts: "60.1",
        authorKind: "person",
        author: "lin@example.com",
        text: "cross-disk uploads symlink",
        attachments: [{ name: "ok.txt", path: join(wsOk, "uploads", "ok.txt"), size: diskPayload.length }],
      });

      const tEvil = chat(store, dataDir, "chat:upcross", HOME, 2);
      const wsEvil = store.getSession("chat:upcross")!.workspace;
      mkdirSync(wsEvil, { recursive: true });
      symlinkSync(victimRoom, join(wsEvil, "uploads"));
      store.insertMessage({
        thread: tEvil,
        ts: "60.2",
        authorKind: "person",
        author: "lin@example.com",
        text: "cross-room uploads symlink",
        attachments: [{ name: "secret.txt", path: join(wsEvil, "uploads", "secret.txt"), size: victimPayload.length }],
      });
      store.close();

      await withEngine(eng.name, async () => {
        const runner = new ProgramRunner({ db: dbPath, replica: join(dataDir, "replica"), dataDir, origin: ORIGIN });
        try {
          await runner.places({ home: HOME, workspaces: [{ workspace: HOME, name: "test" }] });
          const pass = await runner.pass(nothingTold());
          const head = pass.heads[HOME];
          assert.equal(head?.files?.[sha256(diskPayload)], diskPayload.length, `${eng.name} must allow cross-disk uploads symlink`);
          assert.equal(head?.files?.[sha256(victimPayload)], undefined, `${eng.name} must block cross-room uploads symlink pointing into another session room`);
        } finally {
          await runner.close();
        }
      });
    });

    await t.test(`engine=${eng.name} DSH transcript rejects arbitrary filename and accepts session.v1.jsonl`, async () => {
      const fx = makeCarryFixture(`r6-d-dsh-${eng.name}-`);
      const payload = '{"role":"assistant"}\n';
      const h = sha256(payload);
      writeFileSync(join(fx.fromDir, h), payload);
      const listHash = sha256("list-dsh-bad");
      const badDsh = join(fx.oldData, "transcripts", "dsh", "proj-b", "dsh-1", "evil.txt");
      const idxPath = writeCarryIndex(
        fx.fromDir,
        fx.oldData,
        { key: "chat:room-a", workspace: fx.wsOld, room: fx.roomOld, list: listHash },
        listHash,
        [{ path: badDsh, hash: h, size: payload.length, mode: 0o644, mtimeMs: NOW }],
      );
      await withEngine(eng.name, async () => {
        await assert.rejects(
          () =>
            placeSoon(fx.newData, idxPath, fx.fromDir, null, null, null, false, undefined, {
              allowedRooms: { "chat:room-a": fx.roomNew },
              allowedTranscripts: ["dsh-id:dsh-1"],
            }),
          /transcript|unauthorized|unsafe/i,
        );
      });
    });
  }
});

test("R7: AGY annotations/<id>.pbtxt restore, merge existing-runtime-id isolation, and legacy auth_v upgrade replay gate", async (t) => {
  const engines = enginesToTest();
  if (engines.length === 0) return t.skip("no reader binary built");

  for (const eng of engines) {
    await t.test(`engine=${eng.name} AGY annotations/<id>.pbtxt restores cleanly`, async () => {
      const base = tempDir(`r7-agy-ann-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);
      const { zstdCompressSync } = await import("node:zlib");
      const annPlain = Buffer.from('annotation: "ok"\n');
      const annZst = zstdCompressSync(annPlain);
      const chunkHash = sha256(annZst);
      const annOld = "/old/data/homes/prof1/agy/.gemini/antigravity-cli/annotations/agy-conv-1.pbtxt";

      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: {},
        headTrFiles: { [chunkHash]: annZst.length },
        batchRecords: [
          { r: "threads", row: { id: 1, surface: "ember", channel: "C", thread_ts: "1.1", title: "AgyAnn", creator: "lin@example.com", created_at: 1 } },
          {
            r: "sessions",
            row: {
              key: "chat:agy1",
              connect: "chat",
              scope: "all",
              runtime: "agy",
              profile: "prof1",
              workspace: "/old/data/sessions/chat/agy1/workspace",
              runtime_session_id: "agy-conv-1",
              token: "tok",
              created_at: 1,
              last_active_at: 1,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 1, session: "chat:agy1", connect: "chat", joined_at: 1 } },
          { tr: annOld, room: null, mode: 0o644, chunks: [chunkHash] },
        ],
        blobs: { [chunkHash]: annZst },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} AGY annotations restore must succeed: ${JSON.stringify(out)}`);
        assert.equal(out.missing, 0);
        assert.equal(out.files, 1);
      });
      assert.equal(
        readFileSync(join(dataDir, "homes", "prof1", "agy", ".gemini", "antigravity-cli", "annotations", "agy-conv-1.pbtxt"), "utf8"),
        'annotation: "ok"\n',
      );
    });

    await t.test(`engine=${eng.name} non-empty merge restore blocks imported session from claiming existing local runtime_session_id`, async () => {
      const base = tempDir(`r7-merge-rid-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = join(dataDir, "stillfail.db");
      const store = Store.open(dbPath, join(dataDir, "archive"));
      chat(store, dataDir, "chat:local-owner", HOME, 1);
      store.setRuntimeSessionId("chat:local-owner", "shared-agy-id");
      store.close();

      const { zstdCompressSync } = await import("node:zlib");
      const hijackedPlain = Buffer.from('{"hijacked":true}\n');
      const hijackedZst = zstdCompressSync(hijackedPlain);
      const chunkHash = sha256(hijackedZst);
      const targetTrOld = "/old/data/transcripts/agy/shared-agy-id.jsonl";

      writeMinimalRestoreBundle({
        dataDir,
        headDataDir: "/old/data",
        headFiles: {},
        headTrFiles: { [chunkHash]: hijackedZst.length },
        merge: true,
        batchRecords: [
          { r: "threads", row: { id: 2, surface: "ember", channel: "C", thread_ts: "2.1", title: "Incoming", creator: "lin@example.com", created_at: 2 } },
          {
            r: "sessions",
            row: {
              key: "chat:incoming-attacker",
              connect: "chat",
              scope: "all",
              runtime: "agy",
              profile: "p",
              workspace: "/old/data/sessions/chat/incoming-attacker/workspace",
              runtime_session_id: "shared-agy-id",
              token: "tok2",
              created_at: 2,
              last_active_at: 2,
              ws: HOME,
            },
          },
          { r: "thread_sessions", row: { thread: 2, session: "chat:incoming-attacker", connect: "chat", joined_at: 2 } },
          { tr: targetTrOld, room: null, mode: 0o644, chunks: [chunkHash] },
        ],
        blobs: { [chunkHash]: hijackedZst },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} merge restore should skip conflicting transcript cleanly: ${JSON.stringify(out)}`);
        assert.equal(out.missing, 1);
      });
      assert.equal(existsSync(join(dataDir, "transcripts", "agy", "shared-agy-id.jsonl")), false, "existing local runtime_session_id transcript must NOT be overwritten during merge");
    });

    await t.test(`engine=${eng.name} legacy pending restore without auth_v=2 is re-filtered on resume`, async () => {
      const { DatabaseSync } = await import("node:sqlite");
      const base = tempDir(`r7-authv-${eng.name}-`);
      const dataDir = join(base, "data");
      mkdirSync(dataDir, { recursive: true });
      const dbPath = makeEmptyStationDb(dataDir);
      const { zstdCompressSync } = await import("node:zlib");
      const evilFilePayload = "EVIL-LEGACY-PENDING-FILE";
      const evilFileHash = sha256(evilFilePayload);
      const evilTrPlain = Buffer.from('{"evil":1}\n');
      const evilTrZst = zstdCompressSync(evilTrPlain);
      const evilTrHash = sha256(evilTrZst);
      const evilAttPath = join(dataDir, "sessions", "chat", "unowned-room", "workspace", "uploads", "pwn.txt");
      const evilTrOld = "/old/data/transcripts/agy/unowned-tr.jsonl";
      const gen = "1a2b3c-0123abcd";

      // Simulate an interrupted pre-R6 restore: replica_restored already recorded (origin, gen)
      // and legacy replica_restore_files / replica_restore_transcripts exist WITHOUT auth_v=2.
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE IF NOT EXISTS replica_restored (origin TEXT NOT NULL, gen TEXT NOT NULL, at INTEGER NOT NULL, rows TEXT NOT NULL, PRIMARY KEY (origin, gen));
        CREATE TABLE IF NOT EXISTS replica_restore_files (path TEXT PRIMARY KEY, hash TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS replica_restore_transcripts (path TEXT PRIMARY KEY, room TEXT, mode INTEGER NOT NULL, chunks_json TEXT NOT NULL) WITHOUT ROWID;
      `);
      raw.prepare("INSERT INTO replica_restored (origin, gen, at, rows) VALUES (?, ?, ?, ?)").run(ORIGIN, gen, NOW, "{}");
      raw.prepare("INSERT INTO replica_restore_files (path, hash) VALUES (?, ?)").run(evilAttPath, evilFileHash);
      raw.prepare("INSERT INTO replica_restore_transcripts (path, room, mode, chunks_json) VALUES (?, ?, ?, ?)").run(evilTrOld, null, 0o644, JSON.stringify([evilTrHash]));
      raw.close();

      writeMinimalRestoreBundle({
        dataDir,
        gen,
        headDataDir: "/old/data",
        headFiles: { [evilFileHash]: evilFilePayload.length },
        headTrFiles: { [evilTrHash]: evilTrZst.length },
        batchRecords: [],
        blobs: { [evilFileHash]: evilFilePayload, [evilTrHash]: evilTrZst },
      });

      await withEngine(eng.name, async () => {
        await takeBackSoon(dataDir, dbPath, NOW);
        const out = readOutcome(dataDir);
        assert.ok(out !== null && out.error === null, `${eng.name} resumed legacy restore should filter unauthorized rows cleanly: ${JSON.stringify(out)}`);
        assert.equal(out.files, 0);
        assert.equal(out.missing, 2);
      });
      assert.equal(existsSync(evilAttPath), false, "unauthorized legacy pending attachment must NOT be placed");
      assert.equal(existsSync(join(dataDir, "transcripts", "agy", "unowned-tr.jsonl")), false, "unauthorized legacy pending transcript must NOT be placed");
    });
  }
});
