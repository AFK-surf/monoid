// Unit tests for admin search debounce, row pagination, and early socket lifecycle (settled.ts, early.ts).
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const STORE_URL = pathToFileURL(resolve(import.meta.dirname, "..", "web", "src", "admin", "store.ts")).href;
const EARLY_URL = pathToFileURL(resolve(import.meta.dirname, "..", "web", "src", "admin", "early.ts")).href;

const followCalls: string[] = [];
const stopCalls: string[] = [];
let nextStopThrows = false;

(globalThis as Record<string, unknown>).__testAdminEarlyFollow = (sub: string) => {
  followCalls.push(sub);
  return () => {
    stopCalls.push(sub);
    if (nextStopThrows) {
      nextStopThrows = false;
      throw new Error("stop-boom");
    }
  };
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(EARLY_URL) && specifier === "./store.ts") {
      return { url: `${STORE_URL}?early-stub=1`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === `${STORE_URL}?early-stub=1`) {
      return {
        format: "module",
        source: "export const follow = (sub) => globalThis.__testAdminEarlyFollow(sub);\n",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { followEarly, letEarlyGo } = await import(`${EARLY_URL}?stubbed=1`) as typeof import("../web/src/admin/early.ts");
const { useRows, useSettled } = await import("../web/src/admin/settled.ts");

async function drawing() {
  class FakeNode {
    childNodes: FakeNode[] = [];
    parentNode: FakeNode | null = null;
    nodeType = 1;
    data = "";
    localName = "div";
    style = {};
    get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
    get nextSibling(): FakeNode | null {
      const siblings = this.parentNode?.childNodes ?? [];
      return siblings[siblings.indexOf(this) + 1] ?? null;
    }
    appendChild(n: FakeNode) { return this.insertBefore(n, null); }
    insertBefore(n: FakeNode, ref: FakeNode | null) {
      n.parentNode?.removeChild(n);
      const i = ref ? this.childNodes.indexOf(ref) : -1;
      if (i < 0) this.childNodes.push(n);
      else this.childNodes.splice(i, 0, n);
      n.parentNode = this;
      return n;
    }
    removeChild(n: FakeNode) {
      const i = this.childNodes.indexOf(n);
      if (i >= 0) this.childNodes.splice(i, 1);
      n.parentNode = null;
      return n;
    }
    remove() { this.parentNode?.removeChild(this); }
    setAttribute() {}
    removeAttribute() {}
    addEventListener() {}
    removeEventListener() {}
    get textContent(): string {
      return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join("");
    }
  }

  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const doc = {
    createElement: () => new FakeNode(),
    createElementNS: () => new FakeNode(),
    createTextNode: (data: string) => Object.assign(new FakeNode(), { nodeType: 3, data }),
    createComment: () => Object.assign(new FakeNode(), { nodeType: 8 }),
  };
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });

  const preact = await import("preact");
  const options = preact.options as Record<string, unknown>;
  const was = { raf: options.requestAnimationFrame, debounce: options.debounceRendering };
  const queued: (() => void)[] = [];
  options.requestAnimationFrame = (f: () => void) => queued.push(f);
  options.debounceRendering = (f: () => void) => queued.push(f);
  const parent = new FakeNode();
  return {
    h: preact.h as unknown as (type: unknown, props: unknown, ...children: unknown[]) => unknown,
    draw: (vnode: unknown) => preact.render(vnode as never, parent as never),
    text: () => parent.textContent,
    flush() { while (queued.length) queued.shift()!(); },
    done() {
      preact.render(null, parent as never);
      options.requestAnimationFrame = was.raf;
      options.debounceRendering = was.debounce;
      if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc);
      else delete (globalThis as Record<string, unknown>).document;
    },
  };
}

test("useRows accumulates rapid batched more() calls instead of losing increments", async () => {
  const dom = await drawing();
  try {
    let ask: () => void = () => undefined;
    function Rows({ of }: { of: string }) {
      const [n, more] = useRows(of, 50);
      ask = more;
      return dom.h("p", null, String(n));
    }
    dom.draw(dom.h(Rows, { of: "users" }));
    dom.flush();
    assert.equal(dom.text(), "50");

    // Two clicks before the next flush must increment by 100, not 50.
    ask();
    ask();
    dom.flush();
    assert.equal(dom.text(), "150");
  } finally {
    dom.done();
  }
});

test("useRows clamps invalid non-positive or non-finite step to at least 1", async () => {
  const dom = await drawing();
  try {
    for (const badStep of [0, -10, Number.NaN]) {
      let ask: () => void = () => undefined;
      function Rows({ of }: { of: string }) {
        const [n, more] = useRows(of, badStep);
        ask = more;
        return dom.h("p", null, String(n));
      }
      dom.draw(dom.h(Rows, { of: `list-${String(badStep)}` }));
      dom.flush();
      assert.equal(dom.text(), "1", `initial n for step=${String(badStep)}`);
      ask();
      dom.flush();
      assert.equal(dom.text(), "2", `incremented n for step=${String(badStep)}`);
      dom.draw(null);
      dom.flush();
    }
  } finally {
    dom.done();
  }
});

test("useSettled settles immediately for ms <= 0 and defaults non-finite ms to 200ms", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dom = await drawing();
  try {
    function Search({ q, ms }: { q: string; ms: number }) {
      return dom.h("p", null, useSettled(q, "users", ms));
    }
    dom.draw(dom.h(Search, { q: "a", ms: 0 }));
    dom.flush();
    dom.draw(dom.h(Search, { q: "ab", ms: 0 }));
    // Without ticking any timers, ms=0 must settle immediately.
    assert.equal(dom.text(), "ab");

    dom.draw(dom.h(Search, { q: "abc", ms: Number.NaN }));
    dom.flush();
    t.mock.timers.tick(199);
    dom.flush();
    assert.equal(dom.text(), "ab", "NaN delay must fall back to 200ms debounce, not 0ms");
    t.mock.timers.tick(1);
    dom.flush();
    assert.equal(dom.text(), "abc");
  } finally {
    dom.done();
  }
});

test("followEarly switches cleanly on new sub and ignores empty sub", () => {
  followCalls.length = 0;
  stopCalls.length = 0;
  nextStopThrows = false;
  letEarlyGo();

  followEarly("op1");
  followEarly("op1");
  assert.deepEqual(followCalls, ["op1"]);
  assert.deepEqual(stopCalls, []);

  followEarly("op2");
  assert.deepEqual(stopCalls, ["op1"]);
  assert.deepEqual(followCalls, ["op1", "op2"]);

  followEarly("");
  assert.deepEqual(stopCalls, ["op1", "op2"]);
  assert.deepEqual(followCalls, ["op1", "op2"]);
});

test("letEarlyGo clears its handle before invoking a throwing disposer", () => {
  followCalls.length = 0;
  stopCalls.length = 0;
  nextStopThrows = false;
  letEarlyGo();

  followEarly("op1");
  nextStopThrows = true;
  assert.throws(() => letEarlyGo(), /stop-boom/);
  assert.deepEqual(stopCalls, ["op1"]);

  // Handle was cleared before throwing: second letEarlyGo is a no-op and followEarly works again.
  assert.doesNotThrow(() => letEarlyGo());
  assert.deepEqual(stopCalls, ["op1"]);

  followEarly("op2");
  assert.deepEqual(followCalls, ["op1", "op2"]);
  letEarlyGo();
  assert.deepEqual(stopCalls, ["op1", "op2"]);
});
