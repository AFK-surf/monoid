// Lifecycle, atomic retention, and CLI wait/parse edge cases for `stillfail heap` (src/ops/heap.ts):
// preserving prior snapshots on failed writes, clamping/monotonic snapshot duration, malformed answer files,
// bounded monotonic CLI wait loops, timeout request ownership, and throwing watcher.close().
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  type FSWatcher,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { answerHeapRequests, heapCommand } from "../src/ops/heap.ts";

const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

const answered = (run: string) =>
  new Promise<Record<string, unknown>>((resolve) => {
    const path = join(run, "heap.answer");
    const check = () => {
      if (!existsSync(path)) return;
      w.close();
      resolve(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>);
    };
    const w = watch(run, check);
    check();
  });

test("failed heap snapshot write preserves prior valid snapshots and leaves no temp files", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "heap-preserve-"));
  const run = join(data, "run");
  mkdirSync(run, { recursive: true });
  const fixedNow = 1_796_200_000_000;
  t.mock.method(wall, "now", () => fixedNow);

  const priorFirst = join(run, "heap-0000-valid.heapsnapshot");
  const priorLast = join(run, "heap-zzzz-valid.heapsnapshot");
  writeFileSync(priorFirst, '{"snapshot":{"meta":{}}}');
  writeFileSync(priorLast, '{"snapshot":{"meta":{}}}');
  // Place a directory at the target snapshot path so atomic rename fails with EISDIR.
  const targetName = `heap-${new Date(fixedNow).toISOString().replace(/[:.]/g, "-")}.heapsnapshot`;
  mkdirSync(join(run, targetName));

  const ans = answered(run);
  writeFileSync(join(run, "heap.request"), String(process.pid));
  const stop = answerHeapRequests(data);
  try {
    const got = await ans;
    assert.equal(typeof got.error, "string");
    assert.ok((got.error as string).length > 0);
    assert.equal(existsSync(priorFirst), true, "prior valid snapshot must not be deleted before new snapshot succeeds");
    assert.equal(existsSync(priorLast), true, "prior valid snapshot must not be deleted before new snapshot succeeds");
    const temps = readdirSync(run).filter((n) => n.endsWith(".tmp"));
    assert.deepEqual(temps, [], "failed snapshot write must clean up its temp file");
  } finally {
    stop();
    rmSync(data, { recursive: true, force: true });
  }
});

test("wall-clock step-back during heap snapshot write never reports negative duration", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "heap-clockback-"));
  const run = join(data, "run");
  mkdirSync(run, { recursive: true });
  let calls = 0;
  t.mock.method(wall, "now", () => {
    calls++;
    return calls <= 2 ? 1_796_200_050_000 : 1_796_200_010_000;
  });

  const ans = answered(run);
  writeFileSync(join(run, "heap.request"), String(process.pid));
  const stop = answerHeapRequests(data);
  try {
    const got = await ans;
    assert.equal(typeof got.path, "string");
    assert.equal(typeof got.ms, "number");
    assert.ok((got.ms as number) >= 0, `snapshot duration ms must be non-negative (got ${String(got.ms)})`);
  } finally {
    stop();
    rmSync(data, { recursive: true, force: true });
  }
});

test("heapCommand handles corrupt, null, and incomplete answer files cleanly without leaking them", async (t) => {
  const cases = [
    "{not-json",
    "null",
    "123",
    "{}",
    JSON.stringify({ bytes: 10, ms: 5 }),
    JSON.stringify({ path: "/tmp/x.heapsnapshot", bytes: "bad", ms: 5 }),
  ];
  for (let i = 0; i < cases.length; i++) {
    const data = mkdtempSync(join(tmpdir(), `heap-badans-${i}-`));
    const run = join(data, "run");
    mkdirSync(run, { recursive: true });
    const answerPath = join(run, "heap.answer");
    const sleepMock = t.mock.method(wall, "sleep", async () => {
      writeFileSync(answerPath, cases[i]!);
      await yieldTurn();
    });
    try {
      const code = await heapCommand(data, 500);
      assert.equal(code, 1, `malformed answer case ${i} (${cases[i]}) must exit 1`);
      assert.equal(existsSync(answerPath), false, `malformed answer file must be removed for case ${i}`);
    } finally {
      sleepMock.mock.restore();
      rmSync(data, { recursive: true, force: true });
    }
  }
});

test("heapCommand bounds waits on backward clock steps and reads answers written on the final tick", async (t) => {
  // 1) Backward wall-clock step must not loop past waitMs.
  {
    const data = mkdtempSync(join(tmpdir(), "heap-waitback-"));
    let wallClock = 1_000_000;
    let monoClock = 1_000_000;
    let sleeps = 0;
    const nowMock = t.mock.method(wall, "now", () => wallClock);
    const monoMock = t.mock.method(wall, "mono", () => monoClock);
    const sleepMock = t.mock.method(wall, "sleep", async () => {
      sleeps++;
      if (sleeps === 1) {
        wallClock -= 3_600_000;
        monoClock -= 3_600_000;
      }
      assert.ok(sleeps <= 10, `wait loop must not spin on backward clock step (sleeps=${sleeps})`);
      await yieldTurn();
    });
    try {
      const code = await heapCommand(data, 500);
      assert.equal(code, 1);
      assert.equal(sleeps, 2, "500ms wait with 250ms polls takes 2 sleeps even when clock jumps backward");
    } finally {
      nowMock.mock.restore();
      monoMock.mock.restore();
      sleepMock.mock.restore();
      rmSync(data, { recursive: true, force: true });
    }
  }

  // 2) Answer written during the final sleep (as deadline expires) is still read.
  {
    const data = mkdtempSync(join(tmpdir(), "heap-lasttick-"));
    const run = join(data, "run");
    mkdirSync(run, { recursive: true });
    const answerPath = join(run, "heap.answer");
    let wallClock = 10_000;
    let monoClock = 10_000;
    const nowMock = t.mock.method(wall, "now", () => wallClock);
    const monoMock = t.mock.method(wall, "mono", () => monoClock);
    const sleepMock = t.mock.method(wall, "sleep", async (ms: number) => {
      wallClock += ms;
      monoClock += ms;
      writeFileSync(answerPath, JSON.stringify({ path: join(run, "heap-last.heapsnapshot"), bytes: 2_097_152, ms: 50 }));
      await yieldTurn();
    });
    try {
      const code = await heapCommand(data, 250);
      assert.equal(code, 0, "answer written on final poll tick must be accepted");
      assert.equal(existsSync(answerPath), false);
    } finally {
      nowMock.mock.restore();
      monoMock.mock.restore();
      sleepMock.mock.restore();
      rmSync(data, { recursive: true, force: true });
    }
  }
});

test("timed-out heapCommand does not delete a newer concurrent CLI request", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "heap-reqowner-"));
  const run = join(data, "run");
  mkdirSync(run, { recursive: true });
  const requestPath = join(run, "heap.request");
  const otherPid = String(process.pid + 1);
  let wallClock = 10_000;
  let monoClock = 10_000;
  const nowMock = t.mock.method(wall, "now", () => wallClock);
  const monoMock = t.mock.method(wall, "mono", () => monoClock);
  const sleepMock = t.mock.method(wall, "sleep", async (ms: number) => {
    writeFileSync(requestPath, otherPid);
    wallClock += ms;
    monoClock += ms;
    await yieldTurn();
  });
  try {
    const code = await heapCommand(data, 250);
    assert.equal(code, 1);
    assert.equal(existsSync(requestPath), true, "timed-out CLI must not unlink another CLI's request");
    assert.equal(readFileSync(requestPath, "utf8"), otherPid);
  } finally {
    nowMock.mock.restore();
    monoMock.mock.restore();
    sleepMock.mock.restore();
    rmSync(data, { recursive: true, force: true });
  }
});

test("throwing watcher.close() on watcher error or stop does not throw uncaught", async () => {
  class ThrowingCloseWatcher extends EventEmitter {
    closes = 0;
    close() {
      this.closes++;
      throw new Error("close boom");
    }
  }
  const data1 = mkdtempSync(join(tmpdir(), "heap-closeerr1-"));
  const w1 = new ThrowingCloseWatcher();
  let opened1!: () => void;
  const ready1 = new Promise<void>((resolve) => (opened1 = resolve));
  const stop1 = answerHeapRequests(data1, () => {
    opened1();
    return w1 as unknown as FSWatcher;
  });
  try {
    await ready1;
    assert.doesNotThrow(() => w1.emit("error", new Error("watch boom")));
    assert.equal(w1.closes, 1);
    assert.doesNotThrow(() => stop1());
    assert.equal(w1.closes, 1);
  } finally {
    rmSync(data1, { recursive: true, force: true });
  }

  const data2 = mkdtempSync(join(tmpdir(), "heap-closeerr2-"));
  const w2 = new ThrowingCloseWatcher();
  let opened2!: () => void;
  const ready2 = new Promise<void>((resolve) => (opened2 = resolve));
  const stop2 = answerHeapRequests(data2, () => {
    opened2();
    return w2 as unknown as FSWatcher;
  });
  try {
    await ready2;
    assert.doesNotThrow(() => stop2());
    assert.doesNotThrow(() => stop2());
    assert.equal(w2.closes, 1, "throwing close on first stop() must not retry on second stop()");
  } finally {
    rmSync(data2, { recursive: true, force: true });
  }
});
