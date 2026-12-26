// Unit tests for admin preferences normalization and route detailId parsing (web/src/admin/prefs.ts, route.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { detailId } from "../web/src/admin/route.ts";

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  };
}

async function withLocalStorage(
  initial: Record<string, string>,
  run: (storage: ReturnType<typeof fakeStorage>) => Promise<void>,
): Promise<void> {
  const storage = fakeStorage(initial);
  const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  try {
    await run(storage);
  } finally {
    if (prev) Object.defineProperty(globalThis, "localStorage", prev);
    else delete (globalThis as Record<string, unknown>).localStorage;
  }
}

async function loadPrefs(tag: string) {
  return await import(`../web/src/admin/prefs.ts?case=${tag}`) as typeof import("../web/src/admin/prefs.ts");
}

test("prefs ignores non-plain JSON array values stored in localStorage", async () => {
  await withLocalStorage({ "stillfail.prefs": JSON.stringify(["bad-entry"]) }, async () => {
    const mod = await loadPrefs("array-storage");
    const p = mod.prefs() as unknown as Record<string, unknown>;
    assert.equal(Object.hasOwn(p, "0"), false, `unexpected array index leaked into prefs: ${JSON.stringify(p)}`);
    assert.equal(p.appearance, "system");
    assert.equal(p.absoluteTime, false);
    assert.deepEqual(p.keys, {});
  });
});

test("prefs normalizes corrupt appearance, absoluteTime, and keys values to defaults", async () => {
  await withLocalStorage(
    { "stillfail.prefs": JSON.stringify({ appearance: 123, absoluteTime: "yes", keys: null }) },
    async () => {
      const mod = await loadPrefs("corrupt-fields");
      const p = mod.prefs();
      assert.equal(p.appearance, "system");
      assert.equal(p.absoluteTime, false);
      assert.deepEqual(p.keys, {});
    },
  );
});

test("setPrefs skips undefined patch entries instead of wiping existing preferences", async () => {
  await withLocalStorage(
    { "stillfail.prefs": JSON.stringify({ appearance: "dark", absoluteTime: false }) },
    async () => {
      const mod = await loadPrefs("skip-undefined");
      assert.equal(mod.prefs().appearance, "dark");
      mod.setPrefs({ absoluteTime: true, appearance: undefined });
      assert.equal(mod.prefs().absoluteTime, true);
      assert.equal(mod.prefs().appearance, "dark");
    },
  );
});

test("setPrefs clears stale lang when language is cleared back to device default", async () => {
  await withLocalStorage(
    { "stillfail.prefs": JSON.stringify({ language: "en", lang: "en" }) },
    async (storage) => {
      const mod = await loadPrefs("clear-language");
      assert.equal(mod.prefs().language, "en");
      assert.equal(mod.prefs().lang, "en");

      mod.setPrefs({ language: null });
      assert.equal(mod.prefs().language, undefined);
      assert.equal(mod.prefs().lang, undefined);
      const saved = JSON.parse(storage.getItem("stillfail.prefs") ?? "{}") as Record<string, unknown>;
      assert.equal(Object.hasOwn(saved, "language"), false);
      assert.equal(Object.hasOwn(saved, "lang"), false);
    },
  );
});

test("detailId strips query and hash suffixes while preserving encoded ? and # in IDs", () => {
  assert.equal(detailId("/users/u1?tab=workspaces", "/users"), "u1");
  assert.equal(detailId("/users/u1#logs", "/users"), "u1");
  assert.equal(detailId("/users/email%3Alin%2B1%40example.test?from=list#top", "/users"), "email:lin+1@example.test");
  assert.equal(detailId("/users/a%3Fb%23c?from=list#top", "/users"), "a?b#c");
  assert.equal(detailId("/users/?tab=1", "/users"), undefined);
  assert.equal(detailId("/users/#frag", "/users"), undefined);
});

test("detailId handles trailing slashes in base path", () => {
  assert.equal(detailId("/users/u1", "/users/"), "u1");
  assert.equal(detailId("/users/u1/extra?q=1", "/users/"), "u1");
  assert.equal(detailId("/u1", "/"), "u1");
  assert.equal(detailId("/", "/"), undefined);
  assert.equal(detailId("/users/", "/users/"), undefined);
});
