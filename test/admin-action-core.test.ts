// Action lifecycle guarantees (web/src/admin/action-core.ts): a synchronous throw never wedges `busy` or blocks later
// retries, and `onDone` / `say` callbacks can start a follow-up run without losing single-flight protection.
import assert from "node:assert/strict";
import test from "node:test";

import { h, options, render } from "preact";
import { useLayoutEffect, useMemo } from "preact/hooks";
import { ConsoleActive, useActionSaid, type Action } from "../web/src/admin/action-core.ts";

/** Minimal DOM + deterministic Preact render flush (same pattern as test/admin-runtime.test.ts). */
function drawing() {
  class Node {
    childNodes: Node[] = [];
    parentNode: Node | null = null;
    nodeType = 1;
    data = "";
    localName = "div";
    style = {};
    get firstChild(): Node | null { return this.childNodes[0] ?? null; }
    get nextSibling(): Node | null {
      const s = this.parentNode?.childNodes ?? [];
      return s[s.indexOf(this) + 1] ?? null;
    }
    appendChild(n: Node) { return this.insertBefore(n, null); }
    insertBefore(n: Node, ref: Node | null) {
      n.parentNode?.removeChild(n);
      const i = ref ? this.childNodes.indexOf(ref) : -1;
      if (i < 0) this.childNodes.push(n);
      else this.childNodes.splice(i, 0, n);
      n.parentNode = this;
      return n;
    }
    removeChild(n: Node) {
      this.childNodes.splice(this.childNodes.indexOf(n), 1);
      n.parentNode = null;
      return n;
    }
    remove() { this.parentNode?.removeChild(this); }
    setAttribute() {}
    removeAttribute() {}
    addEventListener() {}
    removeEventListener() {}
    get textContent(): string { return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join(""); }
  }
  const doc = {
    createElement: () => new Node(),
    createElementNS: () => new Node(),
    createTextNode: (data: string) => Object.assign(new Node(), { nodeType: 3, data }),
    createComment: () => Object.assign(new Node(), { nodeType: 8 }),
  };
  const prevDoc = (globalThis as { document?: unknown }).document;
  Object.assign(globalThis, { document: doc });
  const opts = options as Record<string, unknown>;
  const was = { raf: opts.requestAnimationFrame, debounce: opts.debounceRendering };
  const queued: (() => void)[] = [];
  opts.requestAnimationFrame = (f: () => void) => queued.push(f);
  opts.debounceRendering = (f: () => void) => queued.push(f);
  const parent = new Node();
  return {
    draw: (vnode: unknown) => render(vnode as never, parent as never),
    flush() { while (queued.length) queued.shift()!(); },
    done() {
      render(null, parent as never);
      opts.requestAnimationFrame = was.raf;
      opts.debounceRendering = was.debounce;
      if (prevDoc === undefined) Reflect.deleteProperty(globalThis, "document");
      else Object.assign(globalThis, { document: prevDoc });
    },
  };
}

const settle = () => new Promise<void>((r) => setImmediate(r));

test("a synchronous throw from fn clears busy, reports the error, and allows subsequent runs", async () => {
  const dom = drawing();
  try {
    const said: unknown[] = [];
    const seen: string[] = [];
    let latest!: Action<string, string>;
    let mode: "throw-error" | "throw-string" | "ok" = "throw-error";

    function View() {
      const action = useActionSaid<string, string>(
        (e) => said.push(e),
        (arg) => {
          seen.push(arg);
          if (mode === "throw-error") throw new Error("bad input");
          if (mode === "throw-string") throw "plain failure";
          return Promise.resolve(`ok:${arg}`);
        },
      );
      latest = action;
      return h("p", null, action.busy ? "busy" : action.error?.message ?? action.result ?? "idle");
    }

    dom.draw(h(View, null));
    dom.flush();
    assert.equal(latest.busy, false);

    // Synchronous Error throw must not escape, wedge busy, or lock future runs.
    assert.doesNotThrow(() => latest.run("first"));
    await settle();
    dom.flush();
    assert.equal(latest.busy, false, "busy cleared after synchronous Error throw");
    assert.equal(latest.error?.message, "bad input");
    assert.equal(latest.arg, "first");
    assert.equal(said.length, 1);
    assert.ok(said[0] instanceof Error && said[0].message === "bad input");

    // Non-Error synchronous throw is normalized into state.error and forwarded raw to say().
    mode = "throw-string";
    assert.doesNotThrow(() => latest.run("second"));
    await settle();
    dom.flush();
    assert.equal(latest.busy, false, "busy cleared after synchronous string throw");
    assert.equal(latest.error?.message, "plain failure");
    assert.equal(latest.arg, "second");
    assert.equal(said[1], "plain failure");

    // Subsequent valid run executes normally.
    mode = "ok";
    latest.run("third");
    await settle();
    dom.flush();
    assert.equal(latest.busy, false);
    assert.equal(latest.error, null);
    assert.equal(latest.result, "ok:third");
    assert.deepEqual(seen, ["first", "second", "third"]);
  } finally {
    dom.done();
  }
});

test("onDone can chain a follow-up run without being dropped or breaking single-flight locking", async () => {
  const dom = drawing();
  try {
    const started: string[] = [];
    const done: string[] = [];
    const pending: { arg: string; resolve(v: string): void }[] = [];
    let latest!: Action<string, string>;

    function View() {
      const action = useActionSaid<string, string>(
        () => {},
        (arg) => new Promise<string>((resolve) => {
          started.push(arg);
          pending.push({ arg, resolve });
        }),
        (result, arg) => {
          done.push(`${arg}:${result}`);
          if (arg === "step-1") action.run("step-2");
        },
      );
      latest = action;
      return h("p", null, action.busy ? "busy" : action.result ?? "idle");
    }

    dom.draw(h(View, null));
    dom.flush();

    latest.run("step-1");
    dom.flush();
    assert.equal(latest.busy, true);
    assert.deepEqual(started, ["step-1"]);

    // Resolving step-1 immediately chains step-2 inside onDone.
    pending.shift()!.resolve("r1");
    await settle();
    dom.flush();
    assert.deepEqual(done, ["step-1:r1"]);
    assert.deepEqual(started, ["step-1", "step-2"], "chained run inside onDone must not be dropped");
    assert.equal(latest.busy, true, "busy stays true while chained run is in flight");
    assert.equal(latest.arg, "step-2");

    // Single-flight must still hold while step-2 is running (step-1 completion must not clear the lock).
    latest.run("duplicate-while-step-2");
    assert.deepEqual(started, ["step-1", "step-2"], "duplicate run while chained run is active must be ignored");

    pending.shift()!.resolve("r2");
    await settle();
    dom.flush();
    assert.equal(latest.busy, false);
    assert.equal(latest.result, "r2");
    assert.deepEqual(done, ["step-1:r1", "step-2:r2"]);
  } finally {
    dom.done();
  }
});

test("say on error can trigger a retry run while keeping single-flight protection active", async () => {
  const dom = drawing();
  try {
    const started: string[] = [];
    const pending: { arg: string; resolve(v: string): void; reject(e: Error): void }[] = [];
    let latest!: Action<string, string>;

    function View() {
      const action = useActionSaid<string, string>(
        () => {
          if (started.length === 1) action.run("retry");
        },
        (arg) => new Promise<string>((resolve, reject) => {
          started.push(arg);
          pending.push({ arg, resolve, reject });
        }),
      );
      latest = action;
      return h("p", null, action.busy ? "busy" : action.error?.message ?? action.result ?? "idle");
    }

    dom.draw(h(View, null));
    dom.flush();

    latest.run("initial");
    dom.flush();
    pending.shift()!.reject(new Error("transient"));
    await settle();
    dom.flush();

    assert.deepEqual(started, ["initial", "retry"], "retry triggered inside say() must start");
    assert.equal(latest.busy, true);
    assert.equal(latest.error, null);
    assert.equal(latest.arg, "retry");

    latest.run("duplicate-while-retrying");
    assert.deepEqual(started, ["initial", "retry"], "single-flight holds during retry");

    pending.shift()!.resolve("recovered");
    await settle();
    dom.flush();
    assert.equal(latest.busy, false);
    assert.equal(latest.result, "recovered");
  } finally {
    dom.done();
  }
});

test("synchronous throw respects unmount and ConsoleActive outlive rules", async () => {
  const dom = drawing();
  try {
    const said: string[] = [];
    const runs: Record<string, () => void> = {};

    function Trigger({ name, outlive }: { name: string; outlive?: boolean }) {
      const action = useActionSaid<void, void>(
        (e) => said.push(`${name}:${(e as Error).message}`),
        () => { throw new Error("sync-fail"); },
        undefined,
        { outlive: outlive === true },
      );
      runs[name] = () => action.run();
      return h("b", null, name);
    }

    function Console({ children }: { children?: unknown }) {
      const active = useMemo(() => ({ current: true }), []);
      useLayoutEffect(() => () => { active.current = false; }, []);
      return h(ConsoleActive.Provider, { value: active }, children as never);
    }

    // Dialog unmounted before microtask: say() is suppressed when outlive is false.
    dom.draw(h(Console, { key: "A" }, h(Trigger, { name: "dialog" })));
    dom.flush();
    runs.dialog!();
    dom.draw(h(Console, { key: "A" }));
    dom.flush();
    await settle();
    assert.deepEqual(said, []);

    // Outliving action: reported while same console stays active, suppressed if console switches.
    dom.draw(h(Console, { key: "A" }, h(Trigger, { name: "stay", outlive: true })));
    dom.flush();
    runs.stay!();
    dom.draw(h(Console, { key: "A" }));
    dom.flush();
    await settle();
    assert.deepEqual(said, ["stay:sync-fail"]);

    dom.draw(h(Console, { key: "A" }, h(Trigger, { name: "gone", outlive: true })));
    dom.flush();
    runs.gone!();
    dom.draw(h(Console, { key: "B" }));
    dom.flush();
    await settle();
    assert.deepEqual(said, ["stay:sync-fail"]);
  } finally {
    dom.done();
  }
});
