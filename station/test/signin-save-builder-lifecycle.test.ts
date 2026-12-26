import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { hearLines, type Line } from "../src/ops/log.ts";
import { MbProcess } from "../src/read/mb-reader.ts";
import { SigninSaveBuilder } from "../src/vault/signin-save-builder.ts";
import { installSigninSaveIndex, queueSigninSave, stepSigninSaveIndex } from "./reference/backfill/signin-save-index.ts";

const skipWin = process.platform === "win32" && "POSIX stub worker script";

type WorkerEvent =
  | { event: "spawn"; pid: number }
  | { event: "held"; on: boolean }
  | { event: "sigterm" }
  | { event: "stdin"; session: string }
  | { event: "emitted" }
  | { event: "pong" };

class StubWorkerHandle {
  readonly #socket: Socket;
  readonly #queue: WorkerEvent[] = [];
  readonly #waiters: Array<{ pred: (ev: WorkerEvent) => boolean; resolve: (ev: WorkerEvent) => void; reject: (err: Error) => void }> = [];
  readonly #closed = Promise.withResolvers<void>();
  readonly receivedSessions: string[] = [];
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
        if (ev.event === "stdin") this.receivedSessions.push(ev.session);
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
  readonly spawnCount: number;
  nextWorker(): Promise<StubWorkerHandle>;
  close(): Promise<void>;
}> {
  const workers: StubWorkerHandle[] = [];
  const pendingWorkers: StubWorkerHandle[] = [];
  const waiters: Array<(w: StubWorkerHandle) => void> = [];
  let spawnCount = 0;

  const server: Server = createServer((socket) => {
    spawnCount += 1;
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
  send({ event: "stdin", session: JSON.parse(line) });
});
`);

  const shPath = join(dir, "stub-worker.sh");
  const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  writeFileSync(shPath, `#!/bin/sh\nexec ${q(process.execPath)} ${q(jsPath)} "$@"\n`);
  chmodSync(shPath, 0o755);

  return {
    binary: shPath,
    get spawnCount() {
      return spawnCount;
    },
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

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "signin-save-lifecycle-"));
  const db = new DatabaseSync(join(dir, "station.db"));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE signin_asks (id TEXT PRIMARY KEY, session TEXT NOT NULL, owner TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL);
    CREATE INDEX signin_asks_by_session ON signin_asks (session, status);`);
  const insert = db.prepare("INSERT INTO signin_asks VALUES (?, ?, 'p', 'done', ?)");
  const add = (id: string, session: string, save: string) => insert.run(id, session, JSON.stringify({ id, session, save }));
  return {
    dir,
    db,
    add,
    close() {
      try { db.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("worker error reply detaches dying worker so concurrent wait() does not post to it and late stdout is ignored", { skip: skipWin }, async () => {
  const f = fixture();
  const rig = await createWorkerRig(f.dir);
  let builder: SigninSaveBuilder | null = null;
  try {
    f.add("ask-1", "s1", "save-1");
    f.add("ask-2", "s2", "save-2");
    installSigninSaveIndex(f.db);
    queueSigninSave(f.db, "s1", "save-1", "granted");

    const answered = new Map<string, string | null>();
    const allDone = Promise.withResolvers<void>();
    builder = new SigninSaveBuilder(
      f.db,
      (pending, body) => {
        answered.set(pending.session, body);
        if (answered.size === 2) allDone.resolve();
      },
      { previousGone: Promise.resolve() },
      rig.binary,
    );

    const w1 = await rig.nextWorker();
    await w1.nextEvent("spawn");
    w1.cmd({ cmd: "hold-sigterm", on: true });
    await w1.nextEvent("held");
    const first = await w1.nextEvent("stdin");
    assert.equal(first.session, "s1");

    w1.cmd({ cmd: "emit", line: { done: false, error: "database is locked" } });
    await w1.nextEvent("emitted");
    await w1.nextEvent("sigterm");

    // While w1 is still terminating, enqueue new work and emit a late stdout line from w1.
    builder.wait("s2", "save-2", "granted");
    w1.cmd({ cmd: "emit", line: { done: true } });
    await w1.nextEvent("emitted");
    await w1.ping();
    await w1.ping();

    assert.deepEqual(w1.receivedSessions, ["s1"], "terminating worker must not receive further messages after error reply");
    assert.equal(rig.spawnCount, 1, "must not spawn a replacement worker before backoff/exit");

    w1.cmd({ cmd: "exit", code: 0 });
    await w1.closed;

    const w2 = await rig.nextWorker();
    await w2.nextEvent("spawn");
    for (let i = 0; i < 2; i++) {
      const req = await w2.nextEvent("stdin");
      assert.deepEqual(stepSigninSaveIndex(f.db, req.session), { done: true, visited: 1 });
      w2.cmd({ cmd: "emit", line: { done: true } });
      await w2.nextEvent("emitted");
    }

    await allDone.promise;
    assert.equal(JSON.parse(answered.get("s1")!).id, "ask-1");
    assert.equal(JSON.parse(answered.get("s2")!).id, "ask-2");
  } finally {
    await rig.close();
    await builder?.close();
    f.close();
  }
});

test("close() waits for an idle-retired worker to exit after the pending queue drains", { skip: skipWin }, async () => {
  const f = fixture();
  const rig = await createWorkerRig(f.dir);
  let builder: SigninSaveBuilder | null = null;
  try {
    f.add("ask-1", "s1", "save-1");
    installSigninSaveIndex(f.db);
    queueSigninSave(f.db, "s1", "save-1", "granted");

    const answered = Promise.withResolvers<void>();
    builder = new SigninSaveBuilder(
      f.db,
      () => answered.resolve(),
      { previousGone: Promise.resolve() },
      rig.binary,
    );

    const w1 = await rig.nextWorker();
    await w1.nextEvent("spawn");
    w1.cmd({ cmd: "hold-sigterm", on: true });
    await w1.nextEvent("held");
    assert.equal((await w1.nextEvent("stdin")).session, "s1");

    assert.deepEqual(stepSigninSaveIndex(f.db, "s1"), { done: true, visited: 1 });
    w1.cmd({ cmd: "emit", line: { done: true } });
    await w1.nextEvent("emitted");
    await answered.promise;
    await w1.nextEvent("sigterm");

    let closeDone = false;
    const closing = builder.close().then(() => { closeDone = true; });
    await w1.ping();
    await w1.ping();
    assert.equal(closeDone, false, "close() must wait until the idle-retired worker exits");

    w1.cmd({ cmd: "exit", code: 0 });
    await closing;
    assert.equal(closeDone, true);
  } finally {
    await rig.close();
    await builder?.close();
    f.close();
  }
});

test("concurrent close() calls share shutdown and wait for an error-retired worker to exit", { skip: skipWin }, async () => {
  const f = fixture();
  const rig = await createWorkerRig(f.dir);
  let builder: SigninSaveBuilder | null = null;
  try {
    f.add("ask-1", "s1", "save-1");
    installSigninSaveIndex(f.db);
    queueSigninSave(f.db, "s1", "save-1", "granted");

    builder = new SigninSaveBuilder(
      f.db,
      () => {},
      { previousGone: Promise.resolve() },
      rig.binary,
    );

    const w1 = await rig.nextWorker();
    await w1.nextEvent("spawn");
    w1.cmd({ cmd: "hold-sigterm", on: true });
    await w1.nextEvent("held");
    assert.equal((await w1.nextEvent("stdin")).session, "s1");

    w1.cmd({ cmd: "emit", line: { done: false, error: "transient" } });
    await w1.nextEvent("emitted");
    await w1.nextEvent("sigterm");

    let done1 = false;
    let done2 = false;
    const p1 = builder.close().then(() => { done1 = true; });
    const p2 = builder.close().then(() => { done2 = true; });

    await w1.ping();
    await w1.ping();
    assert.equal(done1, false, "first close() must wait for the retiring worker");
    assert.equal(done2, false, "second concurrent close() must wait for the first close() to finish");

    w1.cmd({ cmd: "exit", code: 0 });
    await Promise.all([p1, p2]);
    assert.equal(done1, true);
    assert.equal(done2, true);
  } finally {
    await rig.close();
    await builder?.close();
    f.close();
  }
});

test("new work arriving while an idle-retired worker is exiting waits for exit before spawning a replacement", { skip: skipWin }, async () => {
  const f = fixture();
  const rig = await createWorkerRig(f.dir);
  let builder: SigninSaveBuilder | null = null;
  try {
    f.add("ask-1", "s1", "save-1");
    f.add("ask-2", "s2", "save-2");
    installSigninSaveIndex(f.db);
    queueSigninSave(f.db, "s1", "save-1", "granted");

    const answered1 = Promise.withResolvers<void>();
    const answered2 = Promise.withResolvers<void>();
    builder = new SigninSaveBuilder(
      f.db,
      (pending) => {
        if (pending.session === "s1") answered1.resolve();
        if (pending.session === "s2") answered2.resolve();
      },
      { previousGone: Promise.resolve() },
      rig.binary,
    );

    const w1 = await rig.nextWorker();
    await w1.nextEvent("spawn");
    w1.cmd({ cmd: "hold-sigterm", on: true });
    await w1.nextEvent("held");
    assert.equal((await w1.nextEvent("stdin")).session, "s1");

    assert.deepEqual(stepSigninSaveIndex(f.db, "s1"), { done: true, visited: 1 });
    w1.cmd({ cmd: "emit", line: { done: true } });
    await w1.nextEvent("emitted");
    await answered1.promise;
    await w1.nextEvent("sigterm");

    builder.wait("s2", "save-2", "granted");
    await w1.ping();
    await w1.ping();
    const liveForRig = MbProcess.live().filter((p) => p.binary === rig.binary);
    assert.equal(liveForRig.length, 1, "must not spawn a second concurrent worker while the retiring worker is still running");
    assert.equal(rig.spawnCount, 1, "must not spawn a second concurrent worker while the retiring worker is still running");

    w1.cmd({ cmd: "exit", code: 0 });
    await w1.closed;

    const w2 = await rig.nextWorker();
    await w2.nextEvent("spawn");
    assert.equal((await w2.nextEvent("stdin")).session, "s2");
    assert.deepEqual(stepSigninSaveIndex(f.db, "s2"), { done: true, visited: 1 });
    w2.cmd({ cmd: "emit", line: { done: true } });
    await w2.nextEvent("emitted");
    await answered2.promise;
  } finally {
    await rig.close();
    await builder?.close();
    f.close();
  }
});

test("previousGone rejecting after close() stays silent and does not schedule retries", async () => {
  const fA = fixture();
  const warnings: Line[] = [];
  hearLines((line) => {
    if (line.at === "signin" && line.level === "WARN") warnings.push(line);
  });
  let builderA: SigninSaveBuilder | null = null;
  try {
    fA.add("ask-a", "sa", "save-a");
    installSigninSaveIndex(fA.db);
    queueSigninSave(fA.db, "sa", "save-a", "granted");
    const prevA = Promise.withResolvers<void>();
    builderA = new SigninSaveBuilder(fA.db, () => {}, { previousGone: prevA.promise });
    await builderA.close();
    prevA.reject(new Error("closed before handover"));
    prevA.promise.catch(() => {});
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(
      warnings.filter((w) => w.message === "the previous station did not finish").length,
      0,
      "must not log previousGone failure after close()",
    );
  } finally {
    hearLines(null);
    await builderA?.close();
    fA.close();
  }
});

test("rejected previousGone while open logs once without looping at 250ms", { skip: skipWin }, async () => {
  const fB = fixture();
  const fPace = fixture();
  const rig = await createWorkerRig(fPace.dir);
  const warnings: Line[] = [];
  hearLines((line) => {
    if (line.at === "signin" && line.level === "WARN") warnings.push(line);
  });
  let builderB: SigninSaveBuilder | null = null;
  let builderPace: SigninSaveBuilder | null = null;
  try {
    fB.add("ask-b", "sb", "save-b");
    installSigninSaveIndex(fB.db);
    queueSigninSave(fB.db, "sb", "save-b", "granted");
    const prevB = Promise.reject(new Error("previous failed"));
    prevB.catch(() => {});
    let thenCalls = 0;
    const origThen = prevB.then.bind(prevB);
    prevB.then = ((...args: Parameters<Promise<void>["then"]>) => {
      thenCalls += 1;
      return origThen(...args);
    }) as typeof prevB.then;
    builderB = new SigninSaveBuilder(fB.db, () => {}, { previousGone: prevB }, rig.binary);

    // Drive one real 250ms worker retry on an independent builder so a full retry interval elapses without test sleeps.
    fPace.add("ask-p", "sp", "save-p");
    installSigninSaveIndex(fPace.db);
    queueSigninSave(fPace.db, "sp", "save-p", "granted");
    const pacedDone = Promise.withResolvers<void>();
    builderPace = new SigninSaveBuilder(fPace.db, () => pacedDone.resolve(), { previousGone: Promise.resolve() }, rig.binary);
    const p1 = await rig.nextWorker();
    await p1.nextEvent("spawn");
    await p1.nextEvent("stdin");
    p1.cmd({ cmd: "exit", code: 1 });
    await p1.closed;
    const p2 = await rig.nextWorker();
    await p2.nextEvent("spawn");
    await p2.nextEvent("stdin");
    assert.deepEqual(stepSigninSaveIndex(fPace.db, "sp"), { done: true, visited: 1 });
    p2.cmd({ cmd: "emit", line: { done: true } });
    await p2.nextEvent("emitted");
    await pacedDone.promise;

    builderB.wait("sb2", "save-b2", "granted");
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(thenCalls, 1, "rejected previousGone must not be re-awaited in a retry loop");
    assert.equal(
      warnings.filter((w) => w.message === "the previous station did not finish").length,
      1,
      "rejected previousGone must log only once",
    );
  } finally {
    hearLines(null);
    await rig.close();
    await builderB?.close();
    await builderPace?.close();
    fB.close();
    fPace.close();
  }
});
