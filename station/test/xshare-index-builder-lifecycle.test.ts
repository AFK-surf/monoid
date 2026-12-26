import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { hearLines, type Line } from "../src/ops/log.ts";
import type { Store } from "../src/store/store.ts";
import { ChatShareIndexBuilder } from "../src/xshare/index-builder.ts";
import { chatShareIndexReady, chatShareIndexStep, installChatShareIndex } from "./reference/backfill/chat-share-index.ts";

const skipWin = process.platform === "win32" && "POSIX stub worker script";
const ADD_SHARE = "INSERT INTO chat_shares(session,shared,write,by,at) VALUES (?,?,0,'a',?)";

function openShareDb(path: string, count = 40): { db: DatabaseSync; store: Store; close(): void } {
  const db = new DatabaseSync(path);
  if (path !== ":memory:") db.exec("PRAGMA journal_mode=WAL;");
  db.exec(`CREATE TABLE IF NOT EXISTS chat_shares (
    session TEXT PRIMARY KEY,
    shared TEXT NOT NULL,
    write INTEGER NOT NULL DEFAULT 0,
    by TEXT NOT NULL,
    at INTEGER NOT NULL
  )`);
  const put = db.prepare(ADD_SHARE);
  const now = 1_700_000_000_000;
  const payload = JSON.stringify([{ workspace: "one", used: now }]);
  for (let i = 0; i < count; i++) put.run(`share-${i}`, payload, now);
  const store = { db, backfillPriority: undefined } as unknown as Store;
  return {
    db,
    store,
    close() {
      try { db.close(); } catch {}
    },
  };
}

type WorkerEvent =
  | { event: "spawn"; pid: number }
  | { event: "held"; on: boolean }
  | { event: "sigterm" }
  | { event: "stdin"; msg: unknown }
  | { event: "emitted" }
  | { event: "pong" };

class StubWorkerHandle {
  readonly #socket: Socket;
  readonly #queue: WorkerEvent[] = [];
  readonly #waiters: Array<{ pred: (ev: WorkerEvent) => boolean; resolve: (ev: WorkerEvent) => void; reject: (err: Error) => void }> = [];
  readonly #closed = Promise.withResolvers<void>();
  readonly receivedMessages: unknown[] = [];
  pid: number | null = null;
  #isClosed = false;

  constructor(socket: Socket) {
    this.#socket = socket;
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buf += chunk;
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx < 0) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const ev = JSON.parse(line) as WorkerEvent;
        if (ev.event === "spawn") this.pid = ev.pid;
        if (ev.event === "stdin") this.receivedMessages.push(ev.msg);
        const wi = this.#waiters.findIndex((w) => w.pred(ev));
        if (wi >= 0) {
          const [w] = this.#waiters.splice(wi, 1);
          w!.resolve(ev);
        } else {
          this.#queue.push(ev);
        }
      }
    });
    socket.on("close", () => {
      this.#isClosed = true;
      for (const w of this.#waiters.splice(0)) w.reject(new Error("stub worker disconnected"));
      this.#closed.resolve();
    });
    socket.on("error", () => {});
  }

  get closed(): Promise<void> {
    return this.#closed.promise;
  }

  cmd(msg: Record<string, unknown>): void {
    if (!this.#isClosed) this.#socket.write(`${JSON.stringify(msg)}\n`);
  }

  nextEvent<T extends WorkerEvent["event"]>(type: T): Promise<Extract<WorkerEvent, { event: T }>> {
    const idx = this.#queue.findIndex((ev) => ev.event === type);
    if (idx >= 0) {
      const [ev] = this.#queue.splice(idx, 1);
      return Promise.resolve(ev as Extract<WorkerEvent, { event: T }>);
    }
    if (this.#isClosed) return Promise.reject(new Error(`stub worker closed before ${type}`));
    return new Promise((resolve, reject) => {
      this.#waiters.push({
        pred: (ev) => ev.event === type,
        resolve: (ev) => resolve(ev as Extract<WorkerEvent, { event: T }>),
        reject,
      });
    });
  }

  async ping(): Promise<void> {
    this.cmd({ cmd: "ping" });
    await this.nextEvent("pong");
  }

  forceExit(): void {
    this.cmd({ cmd: "exit", code: 0 });
    this.#socket.destroy();
    if (this.pid !== null) {
      try { process.kill(this.pid, "SIGKILL"); } catch {}
    }
  }
}

async function createWorkerRig(dir: string): Promise<{
  binary: string;
  nextWorker(): Promise<StubWorkerHandle>;
  close(): Promise<void>;
}> {
  const workers: StubWorkerHandle[] = [];
  const pendingWorkers: StubWorkerHandle[] = [];
  const waiters: Array<(w: StubWorkerHandle) => void> = [];

  const server: Server = createServer((socket) => {
    const handle = new StubWorkerHandle(socket);
    workers.push(handle);
    const waiter = waiters.shift();
    if (waiter) waiter(handle);
    else pendingWorkers.push(handle);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  assert.ok(addr !== null && typeof addr !== "string");

  const jsPath = join(dir, "stub-worker.mjs");
  writeFileSync(jsPath, `
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

let holdSigterm = false;
const sock = createConnection({ host: "127.0.0.1", port: ${addr.port} });
const send = (obj) => sock.write(JSON.stringify(obj) + "\\n");

sock.on("connect", () => {
  send({ event: "spawn", pid: process.pid });
});

process.on("SIGTERM", () => {
  send({ event: "sigterm" });
  if (!holdSigterm) process.exit(0);
});

const ctrl = createInterface({ input: sock });
ctrl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.cmd === "hold-sigterm") {
    holdSigterm = Boolean(msg.on);
    send({ event: "held", on: holdSigterm });
  } else if (msg.cmd === "emit") {
    process.stdout.write(JSON.stringify(msg.line) + "\\n");
    send({ event: "emitted" });
  } else if (msg.cmd === "ping") {
    send({ event: "pong" });
  } else if (msg.cmd === "exit") {
    process.exit(typeof msg.code === "number" ? msg.code : 0);
  }
});

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  if (!line.trim()) return;
  send({ event: "stdin", msg: JSON.parse(line) });
});
`);

  const shPath = join(dir, "stub-worker.sh");
  const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  writeFileSync(shPath, `#!/bin/sh\nexec ${q(process.execPath)} ${q(jsPath)} "$@"\n`);
  chmodSync(shPath, 0o755);

  return {
    binary: shPath,
    nextWorker(): Promise<StubWorkerHandle> {
      const existing = pendingWorkers.shift();
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => waiters.push(resolve));
    },
    async close(): Promise<void> {
      for (const w of workers) w.forceExit();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("worker error reply ignores subsequent done=true message from the terminating worker", { skip: skipWin }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "xshare-lifecycle-"));
  const f = openShareDb(join(dir, "store.db"));
  const rig = await createWorkerRig(dir);
  const warnings: Line[] = [];
  hearLines((line) => {
    if (line.at === "xshare" && line.level === "WARN") warnings.push(line);
  });
  let builder: ChatShareIndexBuilder | null = null;
  try {
    builder = new ChatShareIndexBuilder(f.store, Promise.resolve(), rig.binary);
    builder.request();

    const w1 = await rig.nextWorker();
    await w1.nextEvent("spawn");
    w1.cmd({ cmd: "hold-sigterm", on: true });
    await w1.nextEvent("held");
    await w1.nextEvent("stdin");

    // Complete the index out-of-band so a spurious done=true refresh would silently succeed.
    installChatShareIndex(f.db);
    while (!chatShareIndexReady(f.db)) chatShareIndexStep(f.db, 50);

    w1.cmd({ cmd: "emit", line: { done: false, error: "database is locked" } });
    await w1.nextEvent("emitted");
    await w1.nextEvent("sigterm");

    // Emit a late done=true line before the terminating worker exits.
    w1.cmd({ cmd: "emit", line: { done: true } });
    await w1.nextEvent("emitted");
    await w1.ping();

    w1.cmd({ cmd: "exit", code: 0 });
    await builder.settled();

    assert.equal(
      warnings.some((w) => w.message === "the share worker stopped before finishing"),
      true,
      "late done=true after an error reply must not override failure state",
    );
  } finally {
    hearLines(null);
    await rig.close();
    await builder?.close();
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worker done reply ignores subsequent error stdout from the terminating worker", { skip: skipWin }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "xshare-lifecycle-"));
  const f = openShareDb(join(dir, "store.db"));
  const rig = await createWorkerRig(dir);
  const warnings: Line[] = [];
  hearLines((line) => {
    if (line.at === "xshare" && line.level === "WARN") warnings.push(line);
  });
  let builder: ChatShareIndexBuilder | null = null;
  try {
    builder = new ChatShareIndexBuilder(f.store, Promise.resolve(), rig.binary);
    builder.request();

    const w1 = await rig.nextWorker();
    await w1.nextEvent("spawn");
    w1.cmd({ cmd: "hold-sigterm", on: true });
    await w1.nextEvent("held");
    await w1.nextEvent("stdin");

    installChatShareIndex(f.db);
    while (!chatShareIndexReady(f.db)) chatShareIndexStep(f.db, 50);

    w1.cmd({ cmd: "emit", line: { done: true } });
    await w1.nextEvent("emitted");
    await w1.nextEvent("sigterm");

    // Late error line after done=true must be ignored instead of logging a spurious batch error.
    w1.cmd({ cmd: "emit", line: { done: false, error: "late teardown noise" } });
    await w1.nextEvent("emitted");
    await w1.ping();

    w1.cmd({ cmd: "exit", code: 0 });
    await builder.settled();

    assert.equal(
      warnings.filter((w) => w.message === "a share batch stopped").length,
      0,
      "late error after done=true must be ignored while worker terminates",
    );
  } finally {
    hearLines(null);
    await rig.close();
    await builder?.close();
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent close() calls share shutdown and wait for the worker to exit", { skip: skipWin }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "xshare-lifecycle-"));
  const f = openShareDb(join(dir, "store.db"));
  const rig = await createWorkerRig(dir);
  let builder: ChatShareIndexBuilder | null = null;
  try {
    builder = new ChatShareIndexBuilder(f.store, Promise.resolve(), rig.binary);
    builder.request();

    const w1 = await rig.nextWorker();
    await w1.nextEvent("spawn");
    w1.cmd({ cmd: "hold-sigterm", on: true });
    await w1.nextEvent("held");
    await w1.nextEvent("stdin");

    let done1 = false;
    let done2 = false;
    const p1 = builder.close().then(() => { done1 = true; });
    const p2 = builder.close().then(() => { done2 = true; });
    await w1.nextEvent("sigterm");
    await w1.ping();
    await w1.ping();

    assert.equal(done1, false, "first close() must wait for the worker to exit");
    assert.equal(done2, false, "second concurrent close() must wait for the first close() to finish");

    w1.cmd({ cmd: "exit", code: 0 });
    await Promise.all([p1, p2]);
    assert.equal(done1, true);
    assert.equal(done2, true);
  } finally {
    await rig.close();
    await builder?.close();
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("previous rejecting after close() stays silent without logging a warning", async () => {
  const f = openShareDb(":memory:");
  const warnings: Line[] = [];
  hearLines((line) => {
    if (line.at === "xshare" && line.level === "WARN") warnings.push(line);
  });
  let builder: ChatShareIndexBuilder | null = null;
  try {
    const previous = Promise.withResolvers<void>();
    builder = new ChatShareIndexBuilder(f.store, previous.promise);
    await builder.close();
    previous.reject(new Error("handover aborted during shutdown"));
    previous.promise.catch(() => {});
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(
      warnings.filter((w) => w.message === "could not wait for the previous station before preparing shares").length,
      0,
      "must not log previous handover failure after close()",
    );
  } finally {
    hearLines(null);
    await builder?.close();
    f.close();
  }
});

test("rejected previous stops subsequent request() calls from re-querying SQLite", async () => {
  const f = openShareDb(":memory:");
  let builder: ChatShareIndexBuilder | null = null;
  try {
    const previous = Promise.reject(new Error("previous failed"));
    previous.catch(() => {});
    builder = new ChatShareIndexBuilder(f.store, previous);
    await Promise.resolve();
    await Promise.resolve();

    let prepareCalls = 0;
    const origPrepare = f.db.prepare.bind(f.db);
    f.db.prepare = ((...args: Parameters<typeof f.db.prepare>) => {
      prepareCalls += 1;
      return origPrepare(...args);
    }) as typeof f.db.prepare;

    builder.request();
    await builder.settled();
    builder.request();
    await builder.settled();

    assert.equal(prepareCalls, 0, "request() must return early once previous has failed");
  } finally {
    await builder?.close();
    f.close();
  }
});

test("repeated request() retries after previous resolved do not re-enter Promise.race on the cancel promise", async () => {
  const f = openShareDb(":memory:");
  const origRace = Promise.race;
  let builder: ChatShareIndexBuilder | null = null;
  try {
    builder = new ChatShareIndexBuilder(f.store, Promise.resolve());
    await Promise.resolve();
    await Promise.resolve();

    let raceCalls = 0;
    Promise.race = ((values: Iterable<unknown>) => {
      raceCalls += 1;
      return origRace.call(Promise, values as readonly unknown[]);
    }) as typeof Promise.race;

    for (let i = 0; i < 3; i++) {
      builder.request();
      await builder.settled();
    }

    assert.equal(raceCalls, 0, "retries after previous already resolved must not attach new Promise.race handlers to cancelled.promise");
  } finally {
    Promise.race = origRace;
    await builder?.close();
    f.close();
  }
});
