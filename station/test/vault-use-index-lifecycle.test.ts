import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { hearLines, type Line } from "../src/ops/log.ts";
import { UseIndex } from "../src/vault/use-index.ts";
import { MbUseReader } from "../src/vault/use-reader-mb.ts";

const skipWin = process.platform === "win32" && "POSIX stub worker script";

type WorkerEvent =
  | { event: "spawn"; pid: number }
  | { event: "held"; on: boolean }
  | { event: "sigterm" }
  | { event: "stdin"; msg: { op: string; q?: { id: number; ws: string } } }
  | { event: "emitted" }
  | { event: "pong" };

class StubWorkerHandle {
  readonly #socket: Socket;
  readonly #queue: WorkerEvent[] = [];
  readonly #waiters: Array<{ pred: (ev: WorkerEvent) => boolean; resolve: (ev: WorkerEvent) => void; reject: (err: Error) => void }> = [];
  readonly #closed = Promise.withResolvers<void>();
  sigtermCount = 0;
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
        if (ev.event === "sigterm") this.sigtermCount += 1;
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

  const jsPath = join(dir, "stub-vault-uses.mjs");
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
  } else if (msg.cmd === "emit-many") {
    process.stdout.write(msg.lines.map((l) => JSON.stringify(l)).join("\\n") + "\\n");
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

  const shPath = join(dir, "stub-vault-uses.sh");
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

function openVaultDb(dir: string): { path: string; db: DatabaseSync; close(): void } {
  const path = join(dir, "station.db");
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE vault_requests (
      ws TEXT NOT NULL, id TEXT NOT NULL, session TEXT NOT NULL,
      status TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY (ws, id)
    );`);
  return {
    path,
    db,
    close() {
      try { db.close(); } catch {}
    },
  };
}

test("MbUseReader exit during background rebox or uses step does not poison settled or log backfill error", { skip: skipWin }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-use-lifecycle-"));
  const f = openVaultDb(dir);
  const rig = await createWorkerRig(dir);
  const errors: Line[] = [];
  hearLines((line) => {
    if (line.at === "vault" && line.level === "ERROR") errors.push(line);
  });
  let r1: MbUseReader | null = null;
  let r2: MbUseReader | null = null;
  try {
    // Subcase 1: unexpected exit during rebox step must not mark rebox complete.
    r1 = new MbUseReader(rig.binary, f.path, undefined, { uses: false, rebox: false });
    const exited1 = new Promise<void>((resolve) => r1!.once("exit", () => resolve()));
    const w1 = await rig.nextWorker();
    await w1.nextEvent("spawn");
    const req1 = await w1.nextEvent("stdin");
    assert.equal(req1.msg.op, "rebox");
    w1.cmd({ cmd: "exit", code: 1 });
    await exited1;
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(r1.settled, { uses: false, rebox: false }, "crash during rebox must not poison settled.rebox");
    assert.equal(
      errors.filter((e) => e.message === "the recovery index backfill stopped").length,
      0,
      "process exit must not log a recovery backfill corruption error",
    );

    // Subcase 2: intentional terminate() during uses step must not mark uses complete.
    r2 = new MbUseReader(rig.binary, f.path, undefined, { uses: false, rebox: true });
    const w2 = await rig.nextWorker();
    await w2.nextEvent("spawn");
    const req2 = await w2.nextEvent("stdin");
    assert.equal(req2.msg.op, "uses");
    await r2.terminate();
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(r2.settled, { uses: false, rebox: true }, "terminate() during uses must not poison settled.uses");
    assert.equal(
      errors.filter((e) => e.message === "the use history backfill stopped").length,
      0,
      "terminate() must not log a use history backfill error",
    );
  } finally {
    hearLines(null);
    await rig.close();
    await r1?.terminate();
    await r2?.terminate();
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MbUseReader.idle() stays false during the postMessage ready-probe microtask window", { skip: skipWin }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-use-lifecycle-"));
  const f = openVaultDb(dir);
  const rig = await createWorkerRig(dir);
  let reader: MbUseReader | null = null;
  try {
    reader = new MbUseReader(rig.binary, f.path, undefined, { uses: true, rebox: true });
    const idleReady = new Promise<void>((resolve) => reader!.once("idle", () => resolve()));
    const w1 = await rig.nextWorker();
    await w1.nextEvent("spawn");
    await idleReady;
    assert.equal(reader.idle(), true);

    let idleDuringQ2Message: boolean | null = null;
    const q1Answered = Promise.withResolvers<void>();
    reader.on("message", (msg: { id?: number }) => {
      if (msg.id === 2) idleDuringQ2Message = reader!.idle();
      if (msg.id === 1) q1Answered.resolve();
    });

    reader.postMessage({ id: 1, ws: "w1", vault: "v", owner: null, limit: 10 });
    reader.postMessage({ id: 2, ws: "w2", vault: "v", owner: null, limit: 10 });
    assert.equal((await w1.nextEvent("stdin")).msg.op, "ready");
    assert.equal((await w1.nextEvent("stdin")).msg.op, "ready");

    // Emit both ready replies in one stdout batch: q1 is unready while q2 is immediately answered.
    w1.cmd({
      cmd: "emit-many",
      lines: [
        { unready: true },
        { answered: { id: 2, bodies: [] } },
      ],
    });
    await w1.nextEvent("emitted");

    const prep = await w1.nextEvent("stdin");
    assert.equal(prep.msg.op, "ready");
    w1.cmd({ cmd: "emit", line: { unready: true } });
    await w1.nextEvent("emitted");
    const prepStep = await w1.nextEvent("stdin");
    assert.equal(prepStep.msg.op, "prepare");
    w1.cmd({ cmd: "emit", line: { complete: true, bodies: [] } });
    await w1.nextEvent("emitted");
    await q1Answered.promise;

    assert.equal(idleDuringQ2Message, false, "idle() must stay false while q1's unready probe is still routing to #waiting");
  } finally {
    await rig.close();
    await reader?.terminate();
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MbUseReader.terminate() cancels a pending backoff pause timer", { skip: skipWin }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-use-lifecycle-"));
  const f = openVaultDb(dir);
  const rig = await createWorkerRig(dir);
  const origAfter = wall.after;
  let armed = 0;
  let cancelled = 0;
  wall.after = ((ms: number, fn: () => void) => {
    armed += 1;
    const stop = origAfter(ms, fn);
    return () => {
      cancelled += 1;
      stop();
    };
  }) as typeof wall.after;
  let reader: MbUseReader | null = null;
  try {
    reader = new MbUseReader(rig.binary, f.path, undefined, { uses: false, rebox: false });
    const w1 = await rig.nextWorker();
    await w1.nextEvent("spawn");
    assert.equal((await w1.nextEvent("stdin")).msg.op, "rebox");

    // Reply busy so MbUseReader arms its pause timer via wall.after.
    w1.cmd({ cmd: "emit", line: { busy: true } });
    await w1.nextEvent("emitted");
    await w1.ping();
    assert.equal(armed, 1, "busy reply should arm one pause timer");

    await reader.terminate();
    assert.equal(cancelled, 1, "terminate() must cancel the armed pause timer");
  } finally {
    wall.after = origAfter;
    await rig.close();
    await reader?.terminate();
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("UseIndex.close() waits for an idle-evicted worker to exit before resolving", { skip: skipWin }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-use-lifecycle-"));
  const f = openVaultDb(dir);
  const rig = await createWorkerRig(dir);
  const armedIdle = Promise.withResolvers<void>();
  let index: UseIndex | null = null;
  try {
    index = new UseIndex(f.db, {
      binary: rig.binary,
      after: () => {
        armedIdle.resolve();
        return () => {};
      },
    });
    const w1 = await rig.nextWorker();
    await w1.nextEvent("spawn");
    w1.cmd({ cmd: "hold-sigterm", on: true });
    await w1.nextEvent("held");

    // Finish background rebox and uses so the reader becomes idle.
    assert.equal((await w1.nextEvent("stdin")).msg.op, "rebox");
    w1.cmd({ cmd: "emit", line: { done: true } });
    await w1.nextEvent("emitted");
    assert.equal((await w1.nextEvent("stdin")).msg.op, "uses");
    w1.cmd({ cmd: "emit", line: { done: true } });
    await w1.nextEvent("emitted");
    await armedIdle.promise;

    assert.equal(index.trimIdle(), 1);
    assert.equal(index.running, false);
    await w1.nextEvent("sigterm");

    let closeDone = false;
    const closing = index.close().then(() => { closeDone = true; });
    await w1.ping();
    await w1.ping();
    assert.equal(closeDone, false, "close() must wait until the idle-evicted worker exits");

    w1.cmd({ cmd: "exit", code: 0 });
    await closing;
    assert.equal(closeDone, true);
  } finally {
    await rig.close();
    await index?.close();
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("UseIndex concurrent close() calls share one shutdown without duplicate SIGTERM", { skip: skipWin }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-use-lifecycle-"));
  const f = openVaultDb(dir);
  const rig = await createWorkerRig(dir);
  let index: UseIndex | null = null;
  try {
    index = new UseIndex(f.db, { binary: rig.binary });
    const w1 = await rig.nextWorker();
    await w1.nextEvent("spawn");
    w1.cmd({ cmd: "hold-sigterm", on: true });
    await w1.nextEvent("held");
    await w1.nextEvent("stdin");

    const pendingRead = index.read("w", "v", null, 5);
    const readStopped = assert.rejects(pendingRead, /station stopping/);
    readStopped.catch(() => {});

    let done1 = false;
    let done2 = false;
    const p1 = index.close().then(() => { done1 = true; });
    const p2 = index.close().then(() => { done2 = true; });
    await w1.nextEvent("sigterm");
    await w1.ping();
    await w1.ping();

    assert.equal(done1, false, "first close() must wait for worker exit");
    assert.equal(done2, false, "second concurrent close() must wait for worker exit");
    assert.equal(w1.sigtermCount, 1, "concurrent close() must not send duplicate SIGTERMs");

    w1.cmd({ cmd: "exit", code: 0 });
    await Promise.all([p1, p2, readStopped]);
    assert.equal(done1, true);
    assert.equal(done2, true);
  } finally {
    await rig.close();
    await index?.close();
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("UseIndex previousGone rejecting after close() stays silent without logging an error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-use-lifecycle-"));
  const f = openVaultDb(dir);
  const errors: Line[] = [];
  hearLines((line) => {
    if (line.at === "vault" && line.level === "ERROR") errors.push(line);
  });
  let index: UseIndex | null = null;
  try {
    const previousGone = Promise.withResolvers<void>();
    index = new UseIndex(f.db, { previousGone: previousGone.promise });
    await index.close();
    previousGone.reject(new Error("handover aborted on shutdown"));
    previousGone.promise.catch(() => {});
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(
      errors.filter((e) => e.message === "the use reader could not start").length,
      0,
      "must not log previousGone failure after close()",
    );
  } finally {
    hearLines(null);
    await index?.close();
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("UseIndex reads after previousGone resolved do not re-enter Promise.race on #whenStopped", { skip: skipWin }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-use-lifecycle-"));
  const f = openVaultDb(dir);
  const rig = await createWorkerRig(dir);
  const origRace = Promise.race;
  let index: UseIndex | null = null;
  try {
    const previousGone = Promise.resolve();
    index = new UseIndex(f.db, { previousGone, binary: rig.binary });
    const w1 = await rig.nextWorker();
    await w1.nextEvent("spawn");
    assert.equal((await w1.nextEvent("stdin")).msg.op, "rebox");
    w1.cmd({ cmd: "emit", line: { done: true } });
    await w1.nextEvent("emitted");
    assert.equal((await w1.nextEvent("stdin")).msg.op, "uses");
    w1.cmd({ cmd: "emit", line: { done: true } });
    await w1.nextEvent("emitted");

    let raceCalls = 0;
    Promise.race = ((values: Iterable<unknown>) => {
      raceCalls += 1;
      return origRace.call(Promise, values as readonly unknown[]);
    }) as typeof Promise.race;

    for (let i = 1; i <= 3; i++) {
      const readP: Promise<string[]> = index.read("w", "v", null, 5);
      const req = await w1.nextEvent("stdin");
      assert.equal(req.msg.op, "ready");
      w1.cmd({ cmd: "emit", line: { answered: { id: req.msg.q!.id, bodies: [] } } });
      await w1.nextEvent("emitted");
      assert.deepEqual(await readP, []);
    }

    assert.equal(raceCalls, 0, "reads after previousGone already resolved must not attach new Promise.race handlers to #whenStopped");
  } finally {
    Promise.race = origRace;
    await rig.close();
    await index?.close();
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
