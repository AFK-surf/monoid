import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { copied } from "../web/src/app/copied.ts";

function patchGlobals(t: TestContext, values: Record<string, unknown>) {
  for (const [key, value] of Object.entries(values)) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
}

test("copied resolves false instead of rejecting when document or document.body is unavailable or append throws", async (t) => {
  patchGlobals(t, { navigator: {}, document: undefined });
  assert.equal(await copied("https://still.fail"), false);

  patchGlobals(t, {
    navigator: {},
    document: {
      activeElement: null,
      body: null,
      createElement: () => ({}),
      execCommand: () => true,
    },
  });
  assert.equal(await copied("https://still.fail"), false);

  patchGlobals(t, {
    navigator: {},
    document: {
      activeElement: null,
      body: {
        append() {
          throw new Error("DOM unavailable");
        },
      },
      createElement: () => ({ value: "", style: {}, setAttribute() {} }),
      execCommand: () => true,
    },
  });
  assert.equal(await copied("https://still.fail"), false);
});

test("copied sets the full selection range on the readonly textarea and survives setSelectionRange throws", async (t) => {
  let rangeArgs: [number, number] | null = null;
  let active: unknown = null;
  const textarea = {
    value: "",
    style: {},
    setAttribute() {},
    select() { active = this; },
    setSelectionRange(start: number, end: number) { rangeArgs = [start, end]; },
    remove() { if (active === this) active = null; },
  };
  patchGlobals(t, {
    navigator: {},
    HTMLElement: class {},
    document: {
      get activeElement() { return active; },
      body: { append() {} },
      createElement: () => textarea,
      execCommand: () => true,
    },
  });
  assert.equal(await copied("chrome://gpu"), true);
  assert.deepEqual(rangeArgs, [0, "chrome://gpu".length]);

  textarea.setSelectionRange = () => { throw new Error("unsupported"); };
  assert.equal(await copied("chrome://gpu"), true);
});

test("copied restores focus without HTMLElement global and does not reject if remove or focus throws", async (t) => {
  let active: unknown = null;
  let focusAttempts = 0;
  const svgControl = {
    isConnected: true,
    focus() {
      focusAttempts++;
      active = this;
    },
  };
  active = svgControl;
  const textarea = {
    value: "",
    style: {},
    setAttribute() {},
    select() { active = this; },
    remove() { throw new Error("remove failed"); },
  };
  patchGlobals(t, {
    navigator: {},
    HTMLElement: undefined,
    document: {
      get activeElement() { return active; },
      body: { append() {} },
      createElement: () => textarea,
      execCommand: () => true,
    },
  });

  assert.equal(await copied("demo"), true);
  assert.equal(focusAttempts, 1, "focus restoration must run even if remove() throws and HTMLElement is undefined");
  assert.equal(active, svgControl);

  svgControl.focus = () => {
    focusAttempts++;
    throw new Error("focus blocked");
  };
  active = svgControl;
  assert.equal(await copied("demo"), true, "throwing focus() must not reject a successful copy");
  assert.equal(focusAttempts, 2);
});

test("copied normalizes non-boolean execCommand return values to strict booleans", async (t) => {
  let active: unknown = null;
  const textarea = {
    value: "",
    style: {},
    setAttribute() {},
    select() { active = this; },
    remove() { if (active === this) active = null; },
  };
  patchGlobals(t, {
    navigator: {},
    HTMLElement: class {},
    document: {
      get activeElement() { return active; },
      body: { append() {} },
      createElement: () => textarea,
      execCommand: () => undefined as unknown as boolean,
    },
  });
  assert.strictEqual(await copied("demo"), false);
});

test("copied does not restore focus to a disconnected previous control", async (t) => {
  let active: unknown = null;
  let focused = 0;
  const detached = {
    isConnected: false,
    focus() {
      focused++;
      active = this;
    },
  };
  active = detached;
  const textarea = {
    value: "",
    style: {},
    setAttribute() {},
    select() { active = this; },
    remove() { if (active === this) active = null; },
  };
  patchGlobals(t, {
    navigator: {},
    HTMLElement: undefined,
    document: {
      get activeElement() { return active; },
      body: { append() {} },
      createElement: () => textarea,
      execCommand: () => true,
    },
  });
  assert.equal(await copied("demo"), true);
  assert.equal(focused, 0);
  assert.equal(active, null);
});
