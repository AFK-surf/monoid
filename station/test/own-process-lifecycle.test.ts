// Own-process agent session and Waiting request lifecycle (agents/own-process.ts, acp.ts, dsh.ts):
// duplicate request ids, throwing refusal checks, detach/handOver pending failure, unattached cleanup,
// driver-clock deadlines, and synchronous write failures without unhandled rejections.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AcpSession } from "../src/agents/acp.ts";
import { DshSession } from "../src/agents/dsh.ts";
import { ANSWER_MS, OwnProcessSession, Waiting, type TurnState } from "../src/agents/own-process.ts";
import { Fibers, wall } from "../src/ops/fibers.ts";
import { settle, testClock } from "./hub-fakes.ts";

function manualTimers() {
  const active = new Set<{ ms: number; fire: () => void }>();
  const after = (ms: number, f: () => void) => {
    const entry = { ms, fire: f };
    active.add(entry);
    return () => {
      active.delete(entry);
    };
  };
  const fire = (ms: number) => {
    let n = 0;
    for (const entry of [...active]) {
      if (entry.ms === ms) {
        active.delete(entry);
        entry.fire();
        n++;
      }
    }
    return n;
  };
  const clear = () => active.clear();
  return { after, fire, clear, size: () => active.size };
}

class TestSession extends OwnProcessSession<TurnState> {
  constructor(driver: any) {
    super(driver, "s1", { busy: false, aborting: false, closed: false }, () => {});
  }
  waitReq(id: string, ms = ANSWER_MS) {
    return this.waiting.wait(id, () => null, undefined, ms);
  }
  doHandOver() {
    return this.handOver();
  }
  protected heard() {}
  async prompt() {}
  async steer() {
    return false;
  }
  protected cancel() {}
  snapshot() {
    return {};
  }
}

class TestAcpSession extends AcpSession {
  async steer() {
    return false;
  }
}

function fakeDriver(kind: "claude" | "acp" | "dsh", fibers?: Fibers) {
  let forgotten = 0;
  return {
    runtime: () => kind,
    fibers,
    forget: () => {
      forgotten++;
    },
    forgotten: () => forgotten,
  };
}

function fakeProc(opts: { write?: (line: string) => void } = {}) {
  let detached = 0;
  let killed = 0;
  let frozen = 0;
  return {
    info: { id: "runner-1" },
    pgid: 123,
    write: opts.write ?? (() => {}),
    tell: () => {},
    say: () => {},
    freeze: () => {
      frozen++;
    },
    frozenState: () => ({ turn: { busy: false }, live: null }),
    detach: () => {
      detached++;
    },
    kill: async () => {
      killed++;
    },
    hasExited: () => false,
    handed: () => false,
    counts: () => ({ detached, killed, frozen }),
  };
}

test("Waiting.wait replaces a duplicate id by failing the prior waiter and cancelling its timer", async (t) => {
  const timers = manualTimers();
  t.mock.method(wall, "after", timers.after);
  t.after(() => timers.clear());

  const w = new Waiting();
  const firstBox: { err: Error | null } = { err: null };
  const first = w.wait("dup", () => null, "first late", 10_000).catch((e) => {
    firstBox.err = e as Error;
  });

  const secondBox: { err: Error | null; val: unknown } = { err: null, val: undefined };
  const second = w.wait("dup", () => null, "second late", 20_000).then(
    (v) => {
      secondBox.val = v;
    },
    (e) => {
      secondBox.err = e as Error;
    },
  );

  await settle();
  assert.ok(firstBox.err !== null, "replacing a duplicate request id must reject the prior waiter");
  assert.match(firstBox.err.message, /replaced/);

  // Even if an old timer were still armed, firing 10_000 ms must not kill the newer waiter.
  timers.fire(10_000);
  await settle();
  assert.equal(secondBox.err, null, "old waiter timeout must not fail the replacement waiter");
  assert.equal(w.answer("dup", { ok: true }), true);
  await Promise.all([first, second]);
  assert.deepEqual(secondBox.val, { ok: true });
  assert.equal(timers.size(), 0);
});

test("Waiting.answer catches synchronous throws in refused() and rejects the waiter cleanly", async (t) => {
  const timers = manualTimers();
  t.mock.method(wall, "after", timers.after);
  t.after(() => timers.clear());

  const w = new Waiting();
  const pending = w.wait("r-throw", () => {
    throw new Error("refused check exploded");
  });

  let threw = false;
  let matched = false;
  try {
    matched = w.answer("r-throw", { broken: true });
  } catch {
    threw = true;
  }
  assert.equal(threw, false, "answer() must not throw out of line dispatch when refused() throws");
  assert.equal(matched, true);
  await assert.rejects(() => pending, /refused check exploded/);
  assert.equal(timers.size(), 0);
});

test("OwnProcessSession.detach and handOver fail pending waiting requests immediately", async (t) => {
  const time = testClock();
  const fibers = new Fibers("agents-test", time.clock);
  t.after(() => fibers.close());

  const driver1 = fakeDriver("claude", fibers);
  const proc1 = fakeProc();
  const s1 = new TestSession(driver1);
  s1.attach(proc1 as any);
  const detachedBox: { err: Error | null } = { err: null };
  const p1 = s1.waitReq("init-1").catch((e) => {
    detachedBox.err = e as Error;
  });
  s1.detach();
  await settle();
  assert.ok(detachedBox.err !== null, "detach() must fail pending waiting requests immediately");
  assert.match(detachedBox.err.message, /detached/);
  await p1;
  assert.equal(proc1.counts().detached, 1);

  const driver2 = fakeDriver("claude", fibers);
  const proc2 = fakeProc();
  const s2 = new TestSession(driver2);
  s2.attach(proc2 as any);
  const handedBox: { err: Error | null } = { err: null };
  const p2 = s2.waitReq("init-2").catch((e) => {
    handedBox.err = e as Error;
  });
  s2.doHandOver();
  await settle();
  assert.ok(handedBox.err !== null, "handOver() must fail pending waiting requests immediately");
  assert.match(handedBox.err.message, /handed over/);
  await p2;
  assert.equal(proc2.counts().frozen, 1);
});

test("OwnProcessSession dispose, detach, and handOver succeed cleanly before attach(proc)", async (t) => {
  const time = testClock();
  const fibers = new Fibers("agents-test", time.clock);
  t.after(() => fibers.close());

  const s1 = new TestSession(fakeDriver("claude", fibers));
  const p1 = s1.waitReq("pre-1");
  p1.catch(() => {});
  await s1.dispose();
  await assert.rejects(() => p1, /closed/);

  const s2 = new TestSession(fakeDriver("claude", fibers));
  const p2 = s2.waitReq("pre-2");
  p2.catch(() => {});
  s2.detach();
  await assert.rejects(() => p2, /detached/);

  const s3 = new TestSession(fakeDriver("claude", fibers));
  const p3 = s3.waitReq("pre-3");
  p3.catch(() => {});
  assert.equal(s3.doHandOver(), null);
  await assert.rejects(() => p3, /handed over/);
});

test("OwnProcessSession routes waiting deadlines through driver.fibers clock", async (t) => {
  const time = testClock();
  const fibers = new Fibers("agents-test", time.clock);
  t.after(() => fibers.close());

  const s = new TestSession(fakeDriver("claude", fibers));
  s.attach(fakeProc() as any);

  const timedOutBox: { err: Error | null } = { err: null };
  const pending = s.waitReq("slow-init", ANSWER_MS).catch((e) => {
    timedOutBox.err = e as Error;
  });
  await settle();
  await time.adjust(ANSWER_MS - 1);
  await settle();
  assert.equal(timedOutBox.err, null, "waiter must not time out before ANSWER_MS");

  await time.adjust(1);
  await settle();
  const got = timedOutBox.err as Error | null;
  assert.ok(got !== null, "waiter must time out on driver.fibers TestClock at ANSWER_MS");
  assert.match(got.message, /no answer to slow-init/);
  await pending;
});

test("AcpSession.request and DshSession.request clean up waiting without unhandled rejections when proc.write throws", async (t) => {
  const timers = manualTimers();
  t.mock.method(wall, "after", timers.after);
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    timers.clear();
  });

  const brokenProc = fakeProc({
    write: () => {
      throw new Error("runner socket closed");
    },
  });

  const acp = new TestAcpSession(fakeDriver("acp") as any, () => {});
  acp.attach(brokenProc as any);
  assert.throws(() => acp.request("init", "initialize", {}), /runner socket closed/);
  assert.equal(timers.size(), 0, "AcpSession.request must cancel its waiting timer when write throws");
  await acp.dispose();

  const dsh = new DshSession(
    fakeDriver("dsh") as any,
    "",
    { busy: false, prompted: false, aborting: false, closed: false },
    null,
    () => {},
  );
  dsh.attach(brokenProc as any);
  assert.throws(() => dsh.request("open", "open", {}), /runner socket closed/);
  assert.equal(timers.size(), 0, "DshSession.request must cancel its waiting timer when write throws");
  await dsh.dispose();

  await settle();
  assert.deepEqual(unhandled, [], "synchronous proc.write throw must not emit unhandledRejection");
});
