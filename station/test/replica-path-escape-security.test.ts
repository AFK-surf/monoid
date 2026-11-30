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
import { Copies } from "../src/replica/copies.ts";
import { withBytes } from "../src/mesh/bus.ts";
async function* oneBytes(buf: Buffer): AsyncIterable<Buffer> {
  yield buf;
}
import { outcomeFile, takeBackSoon } from "../src/replica/restore.ts";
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

  const head = {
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
  writeFileSync(join(genDir, "head.json"), JSON.stringify(head));
  for (const [k, v] of Object.entries(opts.blobs)) {
    writeFileSync(join(filesDir, k), v);
  }
  const ready = {
    origin,
    workspace: HOME,
    gen,
    name: "test-origin",
    from: { station: "peer-1" },
  };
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
        assert.ok(out !== null && out.error !== null, `${eng.name} must reject tampered blob sha256, got: ${JSON.stringify(out)}`);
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
  await assert.rejects(
    () => copies.restore(HOME, ORIGIN, head.gen, { station: "peer-evil" }, { merge: true, connects: {}, ws: HOME }),
    /sha256|mismatch|corrupt|hash/i,
    "Node Copies peer restore must reject tampered blob whose sha256 mismatches",
  );
  assert.equal(restartCalled, false, "must never trigger restart on tampered peer file");
  assert.equal(existsSync(join(dataDir, "restore", "copy", "files", expectedHash)), false);
});
