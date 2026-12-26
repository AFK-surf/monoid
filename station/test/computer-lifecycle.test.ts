// Lifecycle, timer cancellation, and session-epoch isolation for Computer and AgentView:
// ended views never re-arm idle timers, failing view.close() still wakes waiters and cleans up sibling views,
// hanging freshFrame() and #sleep() abort immediately on closeSession/closeAll/source removal,
// closeAll() and source replacement prune #trees, and #byTree() honors session/global epochs across awaits.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ScreenHub } from "../src/screens/hub.ts";
import type { Frame, ScreenAccess, ScreenInput, ScreenSource, ScreenView, ViewOptions } from "../src/screens/source.ts";
import { Computer, FIRST_MS, IDLE_MS, TREE_SETTLE_MS, WAIT_MAX, type Timers } from "../src/tools/computer.ts";

class TrackingTimers implements Timers {
  now = 0;
  #due: { at: number; f: () => void; live: boolean }[] = [];

  later(ms: number, f: () => void) {
    const t = { at: this.now + ms, f, live: true };
    this.#due.push(t);
    return () => {
      t.live = false;
    };
  }

  liveCount(): number {
    return this.#due.filter((t) => t.live).length;
  }

  advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      const next = this.#due.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      this.now = next.at;
      next.live = false;
      next.f();
    }
    this.now = end;
  }
}

const flush = async () => {
  for (let i = 0; i < 12; i++) await new Promise((resolve) => setImmediate(resolve));
};

const settledWithinFlush = async <T>(p: Promise<T>): Promise<{ settled: true; ok: true; value: T } | { settled: true; ok: false; error: unknown } | { settled: false }> => {
  let state: { settled: true; ok: true; value: T } | { settled: true; ok: false; error: unknown } | { settled: false } = { settled: false };
  p.then(
    (value) => {
      state = { settled: true, ok: true, value };
    },
    (error) => {
      state = { settled: true, ok: false, error };
    },
  );
  await flush();
  return state;
};

const picture = (n: number) => new Uint8Array([0xff, 0xd8, n, 0xff, 0xd9]);

class FakeView implements ScreenView {
  inputs: ScreenInput[] = [];
  closed = false;
  throwOnClose = false;
  onInput: ((event: ScreenInput, count: number) => void | Promise<void>) | null = null;
  freshFrame?: () => Promise<Frame | null>;
  #queue: Frame[] = [];
  #waiter: ((f: Frame | null) => void) | null = null;
  #ts = 0;
  #sized = "";

  show(n: number, size = { width: 640, height: 360 }) {
    const key = `${size.width}x${size.height}`;
    const config = key !== this.#sized ? { config: { codec: "jpeg" as const, ...size } } : {};
    this.#sized = key;
    const frame: Frame = { ...config, key: true, ts: ++this.#ts, data: picture(n) };
    if (this.#waiter) {
      const w = this.#waiter;
      this.#waiter = null;
      w(frame);
    } else {
      this.#queue.push(frame);
    }
  }

  next(): Promise<Frame | null> {
    if (this.closed) return Promise.resolve(null);
    const f = this.#queue.shift();
    if (f) return Promise.resolve(f);
    return new Promise((resolve) => {
      this.#waiter = resolve;
    });
  }

  keyframe() {}

  async input(event: ScreenInput) {
    this.inputs.push(event);
    await this.onInput?.(event, this.inputs.length);
  }

  close() {
    this.closed = true;
    const w = this.#waiter;
    this.#waiter = null;
    w?.(null);
    if (this.throwOnClose) throw new Error("view close failed");
  }

  end() {
    this.closed = true;
    const w = this.#waiter;
    this.#waiter = null;
    w?.(null);
  }
}

class FakeSource implements ScreenSource {
  readonly kind: "browser" | "desktop";
  readonly id: string;
  views: FakeView[] = [];
  first: number | null = 1;
  onOpen: ((view: FakeView) => void) | null = null;
  access?(): ScreenAccess;
  ui?: (cmd: string[]) => Promise<unknown>;

  constructor(id = "browser:T1", kind: "browser" | "desktop" = "browser") {
    this.id = id;
    this.kind = kind;
  }

  title() {
    return this.kind === "desktop" ? "Desktop" : "Docs";
  }

  size() {
    return { width: 1280, height: 720 };
  }

  async open(_options: ViewOptions): Promise<ScreenView> {
    const view = new FakeView();
    this.onOpen?.(view);
    if (this.first !== null) view.show(this.first);
    this.views.push(view);
    return view;
  }
}

const snapshotOk = (snapshotId: string, app = "Calculator") => ({
  ok: true,
  data: {
    snapshot_id: snapshotId,
    app,
    window: { id: "w-1", title: app },
    tree: { role: "window", ref: "e1", title: app, children: [] },
  },
});

function setup(source = new FakeSource()) {
  const hub = new ScreenHub();
  const remove = hub.add(source);
  const timers = new TrackingTimers();
  const computer = new Computer({ hub, base: () => "https://still.fail/w/W/s/S", name: (s) => `agent: Chat ${s}`, timers });
  return { hub, remove, timers, computer, source };
}

test("AgentView.touch on ended view leaks no idle timer, and throwing view.close still wakes waiters and cleans sibling views", async () => {
  // Subcase A: view ends right as the last input event finishes, before act() calls view.touch() with screenshot: false.
  {
    const { computer, source, timers } = setup();
    await computer.act("s1", { screen: "browser:T1" });
    const view = source.views[0]!;
    view.onInput = async (_event, count) => {
      if (count === 3) {
        view.end();
        await flush();
      }
    };
    await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
    assert.deepEqual(computer.open(), [], "ended view must be removed from open()");
    assert.equal(timers.liveCount(), 0, "touch() on an already-ended AgentView must not arm a leaked IDLE_MS timer");
    timers.advance(IDLE_MS);
  }

  // Subcase B: view.close() throws on s1 while s1 awaits first frame and s2 has an open view on T2.
  {
    const s1Source = new FakeSource("browser:T1");
    s1Source.first = null;
    s1Source.onOpen = (v) => {
      v.throwOnClose = true;
    };
    const s2Source = new FakeSource("browser:T2");
    const { hub, computer, timers } = setup(s1Source);
    hub.add(s2Source);

    await computer.act("s2", { screen: "browser:T2" });
    assert.deepEqual(computer.open(), ["s2 browser:T2"]);

    const pendingShot = computer.act("s1", { screen: "browser:T1" });
    await flush();
    assert.equal(computer.open().length, 2);

    assert.doesNotThrow(() => computer.closeAll(), "closeAll() must survive a throwing underlying view.close()");
    const outcome = await settledWithinFlush(pendingShot);
    assert.equal(outcome.settled, true, "pending frame waiter must wake immediately even when view.close() throws");
    assert.equal(outcome.ok, false);
    assert.match(String((outcome.error as Error).message), /went away/);
    assert.deepEqual(computer.open(), [], "both s1 and sibling s2 views must be removed from open()");
    assert.equal(s2Source.views[0]!.closed, true, "sibling view on T2 must still be closed");
    assert.equal(timers.liveCount(), 0, "all idle and frame timers must be cancelled");
  }
});

test("AgentView.frame with hanging freshFrame aborts immediately and cancels FIRST_MS timer on closeSession, closeAll, and source removal", async () => {
  for (const mode of ["closeSession", "closeAll", "remove"] as const) {
    const source = new FakeSource("browser:T1");
    let freshCalls = 0;
    source.onOpen = (v) => {
      v.freshFrame = () => {
        freshCalls++;
        return new Promise<Frame | null>(() => {});
      };
    };
    const { remove, computer, timers } = setup(source);
    await computer.act("s1", { screen: "browser:T1" });
    assert.equal(freshCalls, 0);

    const clickCall = computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, wait: 0 });
    await flush();
    assert.equal(freshCalls, 1, `${mode}: follow-up screenshot must request freshFrame`);

    // Regular #pump() frames must NOT prematurely abort freshFrame waiting.
    source.views[0]!.show(2);
    const stillPending = await settledWithinFlush(clickCall);
    assert.equal(stillPending.settled, false, `${mode}: background frame must not cancel freshFrame wait`);

    if (mode === "closeSession") computer.closeSession("s1");
    else if (mode === "closeAll") computer.closeAll();
    else remove();

    const outcome = await settledWithinFlush(clickCall);
    assert.equal(outcome.settled, true, `${mode}: freshFrame wait must settle immediately without waiting FIRST_MS (${FIRST_MS} ms)`);
    assert.equal(outcome.ok, false);
    assert.match(String((outcome.error as Error).message), /went away/);
    assert.equal(timers.liveCount(), 0, `${mode}: FIRST_MS and idle timers must both be cancelled`);
  }
});

test("Computer.#sleep cancels timers and aborts immediately on closeSession, closeAll, and source removal", async () => {
  // Subcase A: action=wait interrupted by closeSession / closeAll / source removal.
  for (const mode of ["closeSession", "closeAll", "remove"] as const) {
    const { remove, computer, timers } = setup();
    const waitCall = computer.act("s1", { screen: "browser:T1", action: "wait", ms: WAIT_MAX });
    await flush();
    assert.ok(timers.liveCount() >= 1, `${mode}: wait timer should be armed`);

    if (mode === "closeSession") computer.closeSession("s1");
    else if (mode === "closeAll") computer.closeAll();
    else remove();

    const outcome = await settledWithinFlush(waitCall);
    assert.equal(outcome.settled, true, `${mode}: action=wait must abort immediately instead of hanging for WAIT_MAX`);
    assert.equal(outcome.ok, false);
    assert.match(String((outcome.error as Error).message), /went away/);
    assert.equal(timers.liveCount(), 0, `${mode}: sleep and idle timers must be cancelled`);
  }

  // Subcase B: post-action settle sleep interrupted by closeSession.
  {
    const { computer, timers } = setup();
    await computer.act("s1", { screen: "browser:T1" });
    const clickCall = computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, wait: 5000 });
    await flush();
    assert.ok(timers.liveCount() >= 2, "idle + post-action settle timers should be live");

    computer.closeSession("s1");
    const outcome = await settledWithinFlush(clickCall);
    assert.equal(outcome.settled, true, "post-action settle sleep must abort immediately on closeSession");
    assert.equal(outcome.ok, false);
    assert.match(String((outcome.error as Error).message), /went away/);
    assert.equal(timers.liveCount(), 0, "post-action settle and idle timers must be cancelled");
  }

  // Subcase C: closeSession during view.input() before post-action settle sleep starts.
  {
    const { computer, source, timers } = setup();
    await computer.act("s1", { screen: "browser:T1" });
    source.views[0]!.onInput = (_event, count) => {
      if (count === 3) computer.closeSession("s1");
    };
    const clickCall = computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, wait: 5000 });
    const outcome = await settledWithinFlush(clickCall);
    assert.equal(outcome.settled, true, "closeSession during last input event must not arm a post-action settle sleep");
    assert.equal(outcome.ok, false);
    assert.match(String((outcome.error as Error).message), /went away/);
    assert.equal(timers.liveCount(), 0, "no sleep or idle timers should remain live");
  }
});

test("closeAll and screen removal/replacement prune #trees so bare refs cannot reuse stale snapshots", async () => {
  // Subcase A: closeAll clears cached trees.
  {
    const source = new FakeSource("desktop", "desktop");
    const cmds: string[][] = [];
    source.ui = async (cmd) => {
      cmds.push(cmd);
      if (cmd[0] === "snapshot") return snapshotOk("s111");
      return { ok: true, data: {} };
    };
    const { computer } = setup(source);
    await computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator" });
    computer.closeAll();

    cmds.length = 0;
    await assert.rejects(
      computer.act("s1", { screen: "desktop", action: "click", ref: "e1", tree: false }),
      /no tree read yet/,
      "closeAll() must clear #trees so bare refs are refused",
    );
    assert.equal(cmds.length, 0, "no ui command may run for a stale ref after closeAll()");
  }

  // Subcase B: hub source removal and replacement prunes #trees for that source.
  {
    const source1 = new FakeSource("desktop", "desktop");
    source1.ui = async (cmd) => (cmd[0] === "snapshot" ? snapshotOk("s222") : { ok: true, data: {} });
    const { hub, remove, computer } = setup(source1);
    await computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator" });

    remove();
    const source2 = new FakeSource("desktop", "desktop");
    const cmds2: string[][] = [];
    source2.ui = async (cmd) => {
      cmds2.push(cmd);
      return { ok: true, data: {} };
    };
    hub.add(source2);

    await assert.rejects(
      computer.act("s1", { screen: "desktop", action: "click", ref: "e1", tree: false }),
      /no tree read yet/,
      "replacing the desktop source must prune stale #trees entries",
    );
    assert.equal(cmds2.length, 0, "replacement source must not receive commands with old source's snapshot id");
  }
});

test("#byTree enforces session/global epochs across hub.refresh, ui(cmd), TREE_SETTLE_MS sleep, and snapshot reads", async () => {
  // Subcase A: closeSession and closeAll during hub.refresh() prevent hub.join() and ui(cmd).
  for (const mode of ["closeSession", "closeAll"] as const) {
    const source = new FakeSource("desktop", "desktop");
    source.access = () => ({ capture: true, control: true });
    const cmds: string[][] = [];
    source.ui = async (cmd) => {
      cmds.push(cmd);
      if (cmd[0] === "snapshot") return snapshotOk("s300");
      return { ok: true, data: {} };
    };
    const { hub, computer } = setup(source);
    let releaseRefresh = () => {};
    let waitingRefresh = false;
    let holdNextRefresh = false;
    hub.refresher(() => {
      if (!holdNextRefresh) return Promise.resolve();
      holdNextRefresh = false;
      waitingRefresh = true;
      return new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
    });

    await computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator" });
    cmds.length = 0;

    holdNextRefresh = true;
    const clickCall = computer.act("s1", { screen: "desktop", action: "click", ref: "@s300:e1", tree: false });
    await flush();
    assert.equal(waitingRefresh, true, `${mode}: click must block in hub.refresh()`);

    if (mode === "closeSession") computer.closeSession("s1");
    else computer.closeAll();
    releaseRefresh();

    await assert.rejects(clickCall, /went away/, `${mode}: #byTree must refuse once session/computer closed during refresh`);
    assert.equal(cmds.length, 0, `${mode}: ui(cmd) must not execute after close during refresh`);
    assert.deepEqual(hub.people("desktop").views, [], `${mode}: hub.join() must not leave a viewer after close during refresh`);
  }

  // Subcase B: closeSession and closeAll during ui(["snapshot", ...]) must not resurrect #trees.
  for (const mode of ["closeSession", "closeAll"] as const) {
    const source = new FakeSource("desktop", "desktop");
    let finishSnapshot = () => {};
    let waitingSnapshot = false;
    source.ui = async (cmd) => {
      if (cmd[0] === "snapshot") {
        waitingSnapshot = true;
        return await new Promise((resolve) => {
          finishSnapshot = () => resolve(snapshotOk("s400"));
        });
      }
      return { ok: true, data: {} };
    };
    const { computer } = setup(source);

    const treeCall = computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator" });
    await flush();
    assert.equal(waitingSnapshot, true, `${mode}: snapshot must be in flight`);

    if (mode === "closeSession") computer.closeSession("s1");
    else computer.closeAll();
    finishSnapshot();

    await assert.rejects(treeCall, /went away/, `${mode}: in-flight #read must reject after close`);
    await assert.rejects(
      computer.act("s1", { screen: "desktop", action: "click", ref: "e1", tree: false }),
      /no tree read yet/,
      `${mode}: late snapshot must not resurrect #trees after close`,
    );
  }

  // Subcase C: closeSession during TREE_SETTLE_MS sleep aborts immediately and skips follow-up snapshot.
  {
    const source = new FakeSource("desktop", "desktop");
    const cmds: string[][] = [];
    source.ui = async (cmd) => {
      cmds.push(cmd);
      if (cmd[0] === "snapshot") return snapshotOk("s500");
      return { ok: true, data: {} };
    };
    const { computer, timers } = setup(source);
    await computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator" });
    cmds.length = 0;

    const clickCall = computer.act("s1", { screen: "desktop", action: "click", ref: "e1", wait: 5000 });
    await flush();
    assert.equal(cmds.length, 1, "click command should have run");
    assert.equal(timers.liveCount(), 1, `TREE_SETTLE_MS (${TREE_SETTLE_MS} ms overridden to 5000 ms) timer should be armed`);

    computer.closeSession("s1");
    const outcome = await settledWithinFlush(clickCall);
    assert.equal(outcome.settled, true, "#byTree settle sleep must abort immediately on closeSession");
    assert.equal(outcome.ok, false);
    assert.match(String((outcome.error as Error).message), /went away/);
    assert.equal(timers.liveCount(), 0, "settle timer must be cancelled");
    assert.equal(cmds.length, 1, "follow-up snapshot must not run after closeSession");
  }

  // Subcase D: closeSession while ui(["click", ...]) is pending skips settle sleep and follow-up snapshot.
  {
    const source = new FakeSource("desktop", "desktop");
    const cmds: string[][] = [];
    let finishClick = () => {};
    let waitingClick = false;
    source.ui = async (cmd) => {
      cmds.push(cmd);
      if (cmd[0] === "snapshot") return snapshotOk("s600");
      waitingClick = true;
      return await new Promise((resolve) => {
        finishClick = () => resolve({ ok: true, data: {} });
      });
    };
    const { computer, timers } = setup(source);
    await computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator" });
    cmds.length = 0;

    const clickCall = computer.act("s1", { screen: "desktop", action: "click", ref: "e1", wait: 5000 });
    await flush();
    assert.equal(waitingClick, true, "click ui(cmd) must be in flight");

    computer.closeSession("s1");
    finishClick();

    const outcome = await settledWithinFlush(clickCall);
    assert.equal(outcome.settled, true, "closeSession during ui(cmd) must skip settle sleep and settle immediately");
    assert.equal(outcome.ok, false);
    assert.match(String((outcome.error as Error).message), /went away/);
    assert.equal(timers.liveCount(), 0, "no settle timer may be armed after closeSession");
    assert.equal(cmds.length, 1, "no follow-up snapshot may run after closeSession");
  }
});
