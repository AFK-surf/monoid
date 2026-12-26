// Lifecycle and error-handling edge cases for `stillfail cpu-profile` (src/ops/cpu-profile.ts):
// preserving existing .cpuprofile files on failed captures, non-Error throws, malformed answer files,
// monotonic/bounded CLI wait loops, timeout request ownership, and throwing watcher.close().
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
import type { Profiler } from "node:inspector/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type CpuProfileAnswer,
  type CpuProfileSession,
  answerCpuProfileRequests,
  cpuProfileCommand,
} from "../src/ops/cpu-profile.ts";

const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

const profiles = (dir: string) => readdirSync(dir).filter((n) => n.endsWith(".cpuprofile"));

const stubProfile = (): Profiler.Profile => ({
  nodes: [{ id: 1, callFrame: { functionName: "(root)", scriptId: "0", url: "", lineNumber: -1, columnNumber: -1 } }],
  startTime: 1000,
  endTime: 2000,
  samples: [1, 1],
  timeDeltas: [500, 500],
});

const answeredRaw = (run: string, id: string) =>
  new Promise<string>((resolve) => {
    const path = join(run, `cpu-profile.answer.${id}`);
    const check = () => {
      if (!existsSync(path)) return;
      w.close();
      resolve(readFileSync(path, "utf8"));
    };
    const w = watch(run, check);
    check();
  });

test("failed capture at the same millisecond never deletes an existing valid .cpuprofile", async () => {
  const data = mkdtempSync(join(tmpdir(), "cpu-profile-preserve-"));
  const run = join(data, "run");
  mkdirSync(run, { recursive: true });
  const fixedNow = 1_796_200_000_000;
  let attempt = 0;
  const stop = answerCpuProfileRequests(data, {
    now: () => fixedNow,
    wait: async () => true,
    createSession: () => {
      attempt++;
      return {
        connect() {},
        async post(method: string) {
          if (attempt === 2 && method === "Profiler.start") throw new Error("second capture failed");
          if (method === "Profiler.stop") return { profile: stubProfile() };
          return undefined as never;
        },
        disconnect() {},
      } as CpuProfileSession;
    },
  });
  try {
    const firstAns = answeredRaw(run, "ok1");
    writeFileSync(join(run, "cpu-profile.request"), JSON.stringify({ pid: process.pid, seconds: 5, id: "ok1" }));
    const ok = JSON.parse(await firstAns) as CpuProfileAnswer;
    assert.ok("path" in ok);
    assert.equal(existsSync(ok.path), true);
    const saved = readFileSync(ok.path, "utf8");

    // Second capture at identical timestamp fails: existing valid profile must survive intact.
    const secondAns = answeredRaw(run, "fail2");
    writeFileSync(join(run, "cpu-profile.request"), JSON.stringify({ pid: process.pid, seconds: 5, id: "fail2" }));
    const failed = JSON.parse(await secondAns) as CpuProfileAnswer;
    assert.deepEqual(failed, { error: "second capture failed" });
    assert.equal(existsSync(ok.path), true, "failed capture must not unlink prior valid profile");
    assert.equal(readFileSync(ok.path, "utf8"), saved);
    assert.equal(profiles(run).length, 1);
  } finally {
    stop();
    rmSync(data, { recursive: true, force: true });
  }
});

test("non-Error throw during capture writes an explicit error string instead of empty JSON", async () => {
  const data = mkdtempSync(join(tmpdir(), "cpu-profile-nonerror-"));
  const run = join(data, "run");
  mkdirSync(run, { recursive: true });
  const stop = answerCpuProfileRequests(data, {
    now: () => 1_796_200_000_000,
    wait: async () => {
      throw "string failure reason";
    },
    createSession: () => ({
      connect() {},
      async post(method: string) {
        if (method === "Profiler.stop") return { profile: stubProfile() };
        return undefined as never;
      },
      disconnect() {},
    }) as CpuProfileSession,
  });
  try {
    const ans = answeredRaw(run, "strerr");
    writeFileSync(join(run, "cpu-profile.request"), JSON.stringify({ pid: process.pid, seconds: 5, id: "strerr" }));
    const parsed = JSON.parse(await ans) as Record<string, unknown>;
    assert.deepEqual(parsed, { error: "string failure reason" });
  } finally {
    stop();
    rmSync(data, { recursive: true, force: true });
  }
});

test("cpuProfileCommand handles corrupt, null, and incomplete answer files cleanly without leaking them", async () => {
  const cases = ["{not-json", "null", "123", "{}", JSON.stringify({ path: "/tmp/x.cpuprofile" })];
  for (let i = 0; i < cases.length; i++) {
    const data = mkdtempSync(join(tmpdir(), `cpu-profile-badans-${i}-`));
    const run = join(data, "run");
    mkdirSync(run, { recursive: true });
    const id = `bad-${i}`;
    const answerPath = join(run, `cpu-profile.answer.${id}`);
    try {
      const code = await cpuProfileCommand(data, 5, {
        requestId: id,
        waitMs: 500,
        now: () => 10_000,
        sleep: async () => {
          writeFileSync(answerPath, cases[i]!);
          await yieldTurn();
        },
      });
      assert.equal(code, 1, `malformed answer case ${i} (${cases[i]}) must exit 1`);
      assert.equal(existsSync(answerPath), false, `malformed answer file must be removed for case ${i}`);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  }
});

test("cpuProfileCommand bounds waits on backward clock steps and reads answers written on the final tick", async () => {
  // 1) Backward clock step must not loop beyond waitMs.
  {
    const data = mkdtempSync(join(tmpdir(), "cpu-profile-clockback-"));
    try {
      let clock = 1_000_000;
      let sleeps = 0;
      const code = await cpuProfileCommand(data, 5, {
        requestId: "back-1",
        waitMs: 500,
        now: () => clock,
        sleep: async () => {
          sleeps++;
          if (sleeps === 1) clock -= 3_600_000;
          assert.ok(sleeps <= 10, `wait loop must not spin on backward clock step (sleeps=${sleeps})`);
          await yieldTurn();
        },
      });
      assert.equal(code, 1);
      assert.equal(sleeps, 2, "500ms wait with 250ms polls takes 2 sleeps even when clock jumps backward");
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  }

  // 2) Answer written during the final sleep (as clock reaches deadline) is still read.
  {
    const data = mkdtempSync(join(tmpdir(), "cpu-profile-lasttick-"));
    const run = join(data, "run");
    mkdirSync(run, { recursive: true });
    const id = "last-1";
    const answerPath = join(run, `cpu-profile.answer.${id}`);
    const profilePath = join(run, "cpu-last.cpuprofile");
    try {
      let clock = 10_000;
      const code = await cpuProfileCommand(data, 5, {
        requestId: id,
        waitMs: 250,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          writeFileSync(
            answerPath,
            JSON.stringify({ path: profilePath, bytes: 1024, ms: 250, seconds: 5, samples: 12 }),
          );
          await yieldTurn();
        },
      });
      assert.equal(code, 0, "answer written on final poll tick must be accepted");
      assert.equal(existsSync(answerPath), false);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  }
});

test("timed-out cpuProfileCommand does not delete a newer concurrent CLI request", async () => {
  const data = mkdtempSync(join(tmpdir(), "cpu-profile-reqowner-"));
  const run = join(data, "run");
  mkdirSync(run, { recursive: true });
  const requestPath = join(run, "cpu-profile.request");
  const otherPayload = JSON.stringify({ pid: process.pid + 1, seconds: 10, id: "cli-2" });
  try {
    let clock = 10_000;
    const code = await cpuProfileCommand(data, 5, {
      requestId: "cli-1",
      waitMs: 250,
      now: () => clock,
      sleep: async (ms) => {
        // Another CLI overwrote the shared request file before cli-1 timed out.
        writeFileSync(requestPath, otherPayload);
        clock += ms;
        await yieldTurn();
      },
    });
    assert.equal(code, 1);
    assert.equal(existsSync(requestPath), true, "timed-out CLI must not unlink another CLI's request");
    assert.equal(readFileSync(requestPath, "utf8"), otherPayload);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("throwing watcher.close() on watcher error or stop does not throw uncaught", async () => {
  const data = mkdtempSync(join(tmpdir(), "cpu-profile-closeerr-"));
  class ThrowingCloseWatcher extends EventEmitter {
    closes = 0;
    close() {
      this.closes++;
      throw new Error("close boom");
    }
  }
  const w1 = new ThrowingCloseWatcher();
  let opened1!: () => void;
  const ready1 = new Promise<void>((resolve) => (opened1 = resolve));
  const stop1 = answerCpuProfileRequests(data, {
    openWatch: () => {
      opened1();
      return w1 as unknown as FSWatcher;
    },
  });
  try {
    await ready1;
    assert.doesNotThrow(() => w1.emit("error", new Error("watch boom")));
    assert.equal(w1.closes, 1);
    assert.doesNotThrow(() => stop1());
    assert.equal(w1.closes, 1);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }

  const data2 = mkdtempSync(join(tmpdir(), "cpu-profile-closeerr2-"));
  const w2 = new ThrowingCloseWatcher();
  let opened2!: () => void;
  const ready2 = new Promise<void>((resolve) => (opened2 = resolve));
  const stop2 = answerCpuProfileRequests(data2, {
    openWatch: () => {
      opened2();
      return w2 as unknown as FSWatcher;
    },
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
