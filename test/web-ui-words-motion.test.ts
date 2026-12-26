// Unit tests for @stillfail/ui words catalog lookup and reduced-motion listener lifecycle.
import assert from "node:assert/strict";
import { test } from "node:test";
import { followMotion } from "../web/ui/src/motion.ts";
import { addWords, setSaid, tr, type Lang } from "../web/ui/src/words.ts";

function fakeDocument() {
  const attrs = new Map<string, string>();
  return {
    attrs,
    documentElement: {
      toggleAttribute(name: string, force?: boolean) {
        const next = force === undefined ? !attrs.has(name) : force;
        if (next) attrs.set(name, "");
        else attrs.delete(name);
        return next;
      },
    },
  };
}

function withGlobals(patch: Record<string, unknown>, run: () => void): void {
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const [k, v] of Object.entries(patch)) {
    prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    if (v === undefined) delete (globalThis as Record<string, unknown>)[k];
    else Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  try {
    run();
  } finally {
    for (const [k, desc] of prev) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
}

test("tr returns key instead of crashing on Object.prototype keys even with setSaid and args", () => {
  setSaid((text) => text.replaceAll("still.fail", "Brand"));
  try {
    assert.equal(tr("en", "toString"), "toString");
    assert.equal(tr("zh", "constructor"), "constructor");
    assert.equal(tr("ja", "valueOf", { n: 2 }), "valueOf");
    assert.equal(tr("ko", "hasOwnProperty", { name: "Ada" }), "hasOwnProperty");
  } finally {
    setSaid((text) => text);
  }
});

test("tr falls back safely when language is invalid at runtime", () => {
  addWords({ zh: { "test.words.fallback": "中文" }, en: { "test.words.fallback": "English" } });
  assert.equal(tr("fr" as Lang, "test.words.fallback"), "中文");
  assert.equal(tr("" as Lang, "test.words.fallback"), "中文");
  assert.equal(tr("__proto__" as Lang, "test.words.fallback"), "中文");
  assert.equal(tr("toString" as Lang, "test.words.missing"), "test.words.missing");
});

test("tr interpolation ignores Object.prototype keys and explicit undefined args", () => {
  addWords({
    en: {
      "test.words.interp": "hello {name} {toString} {constructor} {missing}",
    },
  });
  const args = { name: "Ada", missing: undefined } as unknown as Record<string, string | number>;
  assert.equal(
    tr("en", "test.words.interp", args),
    "hello Ada {toString} {constructor} {missing}",
  );
});

test("tr preserves plural selection and ja/ko fallback chain", () => {
  addWords({
    zh: { "test.words.onlyZh": "仅中文" },
    en: {
      "test.words.enOnly": "English only",
      "test.words.items": { one: "1 item", other: "{n} items" },
    },
  });
  assert.equal(tr("ja", "test.words.enOnly"), "English only");
  assert.equal(tr("ko", "test.words.onlyZh"), "仅中文");
  assert.equal(tr("en", "test.words.items", { n: 1 }), "1 item");
  assert.equal(tr("en", "test.words.items", { n: 3 }), "3 items");
});

test("followMotion detaches prior system listener on repeated calls", () => {
  const doc = fakeDocument();
  const listeners = new Set<() => void>();
  let matches = false;
  const mql = {
    get matches() { return matches; },
    addEventListener(type: string, fn: () => void) { if (type === "change") listeners.add(fn); },
    removeEventListener(type: string, fn: () => void) { if (type === "change") listeners.delete(fn); },
  };
  let calls1 = 0;
  let calls2 = 0;

  withGlobals({ document: doc, matchMedia: () => mql }, () => {
    followMotion(() => { calls1++; return "reduce"; });
    assert.equal(doc.attrs.has("data-reduced-motion"), true);
    assert.equal(listeners.size, 1);

    followMotion(() => { calls2++; return "full"; });
    assert.equal(doc.attrs.has("data-reduced-motion"), false);
    assert.equal(listeners.size, 1);

    const before1 = calls1;
    const before2 = calls2;
    matches = true;
    for (const fn of [...listeners]) fn();

    assert.equal(calls1, before1, "prior choice callback must not run after re-registration");
    assert.equal(calls2, before2 + 1);
    assert.equal(doc.attrs.has("data-reduced-motion"), false, "second choice('full') must win");
  });
});

test("followMotion handles missing matchMedia, missing document, and legacy MediaQueryList", () => {
  const doc = fakeDocument();
  let mode: string | undefined = "reduce";

  withGlobals({ document: doc, matchMedia: undefined }, () => {
    const apply = followMotion(() => mode);
    assert.equal(doc.attrs.has("data-reduced-motion"), true);
    mode = undefined;
    apply();
    assert.equal(doc.attrs.has("data-reduced-motion"), false);
  });

  withGlobals({ document: undefined, matchMedia: undefined }, () => {
    const apply = followMotion(() => "reduce");
    assert.doesNotThrow(() => apply());
  });

  const legacyListeners = new Set<() => void>();
  let legacyMatches = false;
  const legacyMql = {
    get matches() { return legacyMatches; },
    addListener(fn: () => void) { legacyListeners.add(fn); },
    removeListener(fn: () => void) { legacyListeners.delete(fn); },
  };
  withGlobals({ document: doc, matchMedia: () => legacyMql }, () => {
    followMotion(() => undefined);
    assert.equal(doc.attrs.has("data-reduced-motion"), false);
    assert.equal(legacyListeners.size, 1);

    legacyMatches = true;
    for (const fn of [...legacyListeners]) fn();
    assert.equal(doc.attrs.has("data-reduced-motion"), true);

    followMotion(() => "full");
    assert.equal(legacyListeners.size, 1);
    assert.equal(doc.attrs.has("data-reduced-motion"), false);
  });
});
