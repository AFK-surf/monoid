import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { installWebReports, webReports } from "../web/src/app/reports.ts";

function patchGlobals(t: TestContext, globals: Record<string, unknown>) {
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
}

function memoryStorage(opts: { failSet?: boolean } = {}) {
  const kept = new Map<string, string>();
  return {
    kept,
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (opts.failSet) throw new Error("QuotaExceededError");
      kept.set(k, v);
    },
    removeItem: (k: string) => { kept.delete(k); },
  };
}

test("set_comma_look holds its choice in memory when storage is absent or setItem throws", () => {
  const withoutStorage = webReports(null);
  assert.equal(withoutStorage.tell("comma_look", "", "", 0), 1);
  withoutStorage.tell("set_comma_look", "", "", 0);
  assert.equal(withoutStorage.tell("comma_look", "", "", 0), 0, "null storage must keep comma_look opt-out in memory");
  withoutStorage.tell("set_comma_look", "", "", 1);
  assert.equal(withoutStorage.tell("comma_look", "", "", 0), 1);

  const fullStorage = memoryStorage({ failSet: true });
  const r = webReports(fullStorage);
  r.tell("set_comma_look", "", "", 0);
  assert.equal(r.tell("comma_look", "", "", 0), 0, "QuotaExceededError must hold comma_look opt-out in memory");
  r.tell("set_comma_look", "", "", 1);
  assert.equal(r.tell("comma_look", "", "", 0), 1);
});

test("cross-tab storage events clear stale in-memory fallbacks before notifying the app", (t) => {
  const target = new EventTarget();
  const storage = memoryStorage({ failSet: true });
  patchGlobals(t, {
    localStorage: storage,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    __mbreports: undefined,
  });

  const observed: number[] = [];
  const dispose = installWebReports(() => {
    const r = (globalThis as { __mbreports?: ReturnType<typeof webReports> }).__mbreports!;
    observed.push(r.tell("reporting", "", "", 0));
  });
  t.after(dispose);

  const reports = (globalThis as { __mbreports?: ReturnType<typeof webReports> }).__mbreports!;
  reports.tell("set_reporting", "", "", 0);
  reports.tell("set_comma_look", "", "", 0);
  assert.equal(reports.tell("reporting", "", "", 0), 0);
  assert.equal(reports.tell("comma_look", "", "", 0), 0);

  // Another tab updates reporting (storage has no "0", so reporting is on = 1).
  target.dispatchEvent(Object.assign(new Event("storage"), { key: "stillfail:reporting" }));
  assert.deepEqual(observed, [1], "storage event must clear stale held reporting before calling moved()");
  assert.equal(reports.tell("reporting", "", "", 0), 1);

  // Another tab updates comma_look: clears stale heldCommaLook without firing reporting moved().
  target.dispatchEvent(Object.assign(new Event("storage"), { key: "stillfail:comma_look" }));
  assert.equal(observed.length, 1);
  assert.equal(reports.tell("comma_look", "", "", 0), 1);

  // Storage clear (key === null) clears both fallbacks and notifies moved().
  reports.tell("set_reporting", "", "", 0);
  reports.tell("set_comma_look", "", "", 0);
  target.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
  assert.deepEqual(observed, [1, 1]);
  assert.equal(reports.tell("reporting", "", "", 0), 1);
  assert.equal(reports.tell("comma_look", "", "", 0), 1);
});

test("installWebReports replaces its prior storage listener and supports clean disposal", (t) => {
  const target = new EventTarget();
  patchGlobals(t, {
    localStorage: memoryStorage(),
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    __mbreports: undefined,
  });

  let firstCalls = 0;
  let secondCalls = 0;
  const firstDispose = installWebReports(() => { firstCalls++; });
  const dispose = installWebReports(() => { secondCalls++; });
  t.after(dispose);

  firstDispose();
  target.dispatchEvent(Object.assign(new Event("storage"), { key: "stillfail:reporting" }));
  assert.equal(firstCalls, 0, "re-installing must detach prior storage listener");
  assert.equal(secondCalls, 1);

  assert.equal(typeof dispose, "function", "installWebReports must return a cleanup function");
  dispose();
  dispose();
  target.dispatchEvent(Object.assign(new Event("storage"), { key: "stillfail:reporting" }));
  assert.equal(secondCalls, 1, "disposed listener must not fire again");
});

test("installWebReports catches throws from moved() inside the storage listener", (t) => {
  const listeners: ((e: Event) => void)[] = [];
  patchGlobals(t, {
    localStorage: memoryStorage(),
    addEventListener: (_type: string, fn: (e: Event) => void) => { listeners.push(fn); },
    removeEventListener: (_type: string, fn: (e: Event) => void) => {
      const idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    },
    __mbreports: undefined,
  });

  const dispose = installWebReports(() => {
    throw new Error("host not ready");
  });
  t.after(dispose);

  assert.equal(listeners.length, 1);
  let uncaught: unknown = null;
  try {
    listeners[0]!(Object.assign(new Event("storage"), { key: "stillfail:reporting" }));
  } catch (err) {
    uncaught = err;
  }
  assert.equal(uncaught, null, "storage listener must not throw when moved() fails");
});

test("installWebReports ignores storage events from another storageArea such as sessionStorage", (t) => {
  const target = new EventTarget();
  const local = memoryStorage({ failSet: true });
  const session = memoryStorage();
  patchGlobals(t, {
    localStorage: local,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    __mbreports: undefined,
  });

  let calls = 0;
  const dispose = installWebReports(() => { calls++; });
  t.after(dispose);

  const reports = (globalThis as { __mbreports?: ReturnType<typeof webReports> }).__mbreports!;
  reports.tell("set_reporting", "", "", 0);
  reports.tell("set_comma_look", "", "", 0);

  target.dispatchEvent(Object.assign(new Event("storage"), { key: null, storageArea: session }));
  assert.equal(calls, 0, "sessionStorage clear must not notify reporting listeners");
  assert.equal(reports.tell("reporting", "", "", 0), 0, "sessionStorage clear must not drop local reporting fallback");
  assert.equal(reports.tell("comma_look", "", "", 0), 0, "sessionStorage clear must not drop local comma_look fallback");
});
