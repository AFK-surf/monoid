import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { copied } from "../web/src/app/copied.ts";

function page(t: TestContext) {
  let active: Control | null = null;
  class Control {
    isConnected = true;
    focus() { active = this; }
  }
  class Textarea extends Control {
    style = {};
    setAttribute() {}
    // Selecting the temporary textarea moves focus there. Removing it loses that focus.
    select() { this.focus(); }
    remove() { if (active === this) active = null; }
  }
  const copy = new Control(), retry = new Control();
  copy.focus();
  const navigator: { clipboard?: { writeText: () => Promise<void> } } = {};
  const document = {
    get activeElement() { return active; },
    body: { append() {} },
    createElement: () => new Textarea(),
    execCommand: () => true,
  };
  for (const [key, value] of Object.entries({ document, navigator, HTMLElement: Control })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  return { copy, retry, navigator, document };
}

test("without the clipboard API the copy button keeps focus for another key press", async (t) => {
  const { copy, document } = page(t);
  assert.equal(await copied("demo"), true);
  assert.equal(document.activeElement, copy);
});

test("a failed fallback preserves the button reached while clipboard permission was pending", async (t) => {
  const { retry, navigator, document } = page(t);
  const permission = Promise.withResolvers<void>();
  navigator.clipboard = { writeText: () => permission.promise };
  document.execCommand = () => false;
  const result = copied("demo");
  retry.focus();
  permission.reject(new Error("denied"));
  assert.equal(await result, false);
  assert.equal(document.activeElement, retry);
});

test("a copy handler may move focus elsewhere", async (t) => {
  const { retry, document } = page(t);
  document.execCommand = () => { retry.focus(); return true; };
  assert.equal(await copied("demo"), true);
  assert.equal(document.activeElement, retry);
});
