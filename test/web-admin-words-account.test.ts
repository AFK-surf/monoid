// Unit tests for admin word chunk loading and operator account selection (words.ts, account.ts).
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { Lang } from "../web/ui/src/words.ts";

const WORDS_URL = pathToFileURL(resolve(import.meta.dirname, "..", "web", "src", "admin", "words.ts")).href;
const ACCOUNT_URL = pathToFileURL(resolve(import.meta.dirname, "..", "web", "src", "admin", "account.ts")).href;
const AUTH_URL = pathToFileURL(resolve(import.meta.dirname, "..", "web", "src", "admin", "auth.ts")).href;
const STORE_URL = pathToFileURL(resolve(import.meta.dirname, "..", "web", "src", "admin", "store.ts")).href;

type ChunkOutcome = { kind: "ok"; value: unknown } | { kind: "fail"; message: string };
const chunkPlans = new Map<string, ChunkOutcome[]>();
const chunkLoads: string[] = [];
let resolveSeq = 0;

type StubAccount = { sub: string; email: string; name: string; picture: string; session: string };
let stubAccounts: StubAccount[] | undefined = undefined;
const stubOperators = new Map<string, "yes" | "no" | undefined>();
let stubProbe: (sub: string) => Promise<void> = async () => undefined;
const stubAccountWatchers = new Set<() => void>();
const stubStoreWatchers = new Set<() => void>();
let stubStoreVersion = 0;

(globalThis as Record<string, unknown>).__testAdminAccountStub = {
  getAccounts: () => stubAccounts,
  onAccounts: (f: () => void) => { stubAccountWatchers.add(f); return () => { stubAccountWatchers.delete(f); }; },
  operator: (sub: string) => stubOperators.get(sub),
  probe: (sub: string) => stubProbe(sub),
  getStoreVersion: () => stubStoreVersion,
  onStore: (f: () => void) => { stubStoreWatchers.add(f); return () => { stubStoreWatchers.delete(f); }; },
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("virtual:admin-words/")) {
      const lang = specifier.slice("virtual:admin-words/".length);
      return { url: `virtual-admin-words:///${encodeURIComponent(lang)}?n=${++resolveSeq}`, shortCircuit: true };
    }
    if (context.parentURL?.startsWith(ACCOUNT_URL) && specifier === "./auth.ts") {
      return { url: `${AUTH_URL}?account-stub=1`, shortCircuit: true };
    }
    if (context.parentURL?.startsWith(ACCOUNT_URL) && specifier === "./store.ts") {
      return { url: `${STORE_URL}?account-stub=1`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-admin-words:///")) {
      const parsed = new URL(url);
      const lang = decodeURIComponent(parsed.pathname.slice(1));
      chunkLoads.push(lang);
      const queue = chunkPlans.get(lang);
      const next = queue && queue.length > 0 ? queue.shift()! : { kind: "ok" as const, value: { [`k.${lang}`]: `ok-${lang}` } };
      if (next.kind === "fail") throw new Error(next.message);
      return { format: "module", source: `export default ${JSON.stringify(next.value)};\n`, shortCircuit: true };
    }
    if (url === `${AUTH_URL}?account-stub=1`) {
      return {
        format: "module",
        source: [
          'import { useSyncExternalStore } from "preact/compat";',
          "const s = globalThis.__testAdminAccountStub;",
          "export const useAccounts = () => useSyncExternalStore(s.onAccounts, s.getAccounts, s.getAccounts);",
        ].join("\n"),
        shortCircuit: true,
      };
    }
    if (url === `${STORE_URL}?account-stub=1`) {
      return {
        format: "module",
        source: [
          'import { useSyncExternalStore } from "preact/compat";',
          "const s = globalThis.__testAdminAccountStub;",
          "export const operator = (sub) => s.operator(sub);",
          "export const probe = (sub) => s.probe(sub);",
          "export const useStoreVersion = () => useSyncExternalStore(s.onStore, s.getStoreVersion, s.getStoreVersion);",
        ].join("\n"),
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { tr } = await import("@stillfail/ui/i18n.ts");
const { chosen, useAdminAccount } = await import(`${ACCOUNT_URL}?stubbed=1`) as typeof import("../web/src/admin/account.ts");

async function freshWords(tag: string) {
  return await import(`${WORDS_URL}?case=${tag}`) as { hasWords(lang: Lang): boolean; loadWords(lang: Lang): Promise<void> };
}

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

test("loadWords and hasWords fall back safely to zh for invalid runtime languages and prototype keys", async () => {
  chunkLoads.length = 0;
  chunkPlans.set("zh", [{ kind: "ok", value: { "test.admin.words.zh": "中文词条" } }]);
  const mod = await freshWords("invalid-lang");

  await mod.loadWords("fr" as Lang);
  await mod.loadWords("toString" as Lang);
  await mod.loadWords("constructor" as Lang);

  assert.equal(mod.hasWords("zh"), true);
  assert.equal(mod.hasWords("fr" as Lang), true);
  assert.equal(mod.hasWords("toString" as Lang), true);
  assert.deepEqual(chunkLoads, ["zh"]);
  assert.equal(tr("zh", "test.admin.words.zh"), "中文词条");
});

test("loadWords rejects missing or non-object chunk defaults and allows a subsequent retry", async () => {
  chunkLoads.length = 0;
  chunkPlans.set("en", [
    { kind: "ok", value: null },
    { kind: "ok", value: ["not-a-map"] },
    { kind: "ok", value: { "test.admin.words.en": "Recovered" } },
  ]);
  const mod = await freshWords("bad-default");

  await assert.rejects(() => mod.loadWords("en"), /invalid_words/);
  assert.equal(mod.hasWords("en"), false);

  await assert.rejects(() => mod.loadWords("en"), /invalid_words/);
  assert.equal(mod.hasWords("en"), false);

  await mod.loadWords("en");
  assert.equal(mod.hasWords("en"), true);
  assert.equal(tr("en", "test.admin.words.en"), "Recovered");
  assert.deepEqual(chunkLoads, ["en", "en", "en"]);
});

test("loadWords clears failed cache entry before rejecting so immediate retry inside catch fetches anew", async () => {
  chunkLoads.length = 0;
  chunkPlans.set("ja", [
    { kind: "fail", message: "chunk-network-fail" },
    { kind: "ok", value: { "test.admin.words.ja": "日本語" } },
  ]);
  const mod = await freshWords("immediate-retry");

  let retryPromise: Promise<void> | undefined;
  await mod.loadWords("ja").catch(() => {
    retryPromise = mod.loadWords("ja");
    return retryPromise;
  });

  assert.ok(retryPromise);
  assert.equal(mod.hasWords("ja"), true);
  assert.deepEqual(chunkLoads, ["ja", "ja"]);
  assert.equal(tr("ja", "test.admin.words.ja"), "日本語");
});

test("chosen clears stale error when signed-in account list is empty", () => {
  const err = new Error("500");
  assert.deepEqual(chosen([], () => undefined, err), { account: undefined, error: null });
});

test("useAdminAccount drops stale error immediately on the render where account list switches", async () => {
  const accA: StubAccount = { sub: "a", email: "a@x.test", name: "A", picture: "", session: "s1" };
  const accB: StubAccount = { sub: "b", email: "b@x.test", name: "B", picture: "", session: "s2" };
  stubAccounts = [accA];
  stubOperators.clear();
  stubProbe = async (sub) => {
    if (sub === "a") throw new Error("probe-a-failed");
  };

  const seen: { sub: string | null | undefined; err: string | null }[] = [];
  const dom = await drawing();
  try {
    function View() {
      const { account, error } = useAdminAccount();
      seen.push({ sub: account ? account.sub : account, err: error ? error.message : null });
      return dom.h("p", null, error ? `err:${error.message}` : `acc:${account?.sub ?? "none"}`);
    }

    dom.draw(dom.h(View, null));
    dom.flush();
    // Wait a microtask for probe("a") rejection to settle.
    await Promise.resolve();
    dom.flush();
    assert.equal(dom.text(), "err:probe-a-failed");

    // Switch signed-in account from failed A to fresh B: the very first render with B must NOT flash A's error.
    seen.length = 0;
    stubAccounts = [accB];
    for (const f of [...stubAccountWatchers]) f();
    dom.flush();

    assert.ok(seen.length > 0);
    assert.equal(seen[0]!.err, null, `first render after switching to B flashed stale error: ${JSON.stringify(seen)}`);
    assert.equal(seen[0]!.sub, "b", `first render after switching to B must optimistically show B: ${JSON.stringify(seen)}`);
  } finally {
    dom.done();
    stubAccounts = undefined;
    stubOperators.clear();
  }
});
