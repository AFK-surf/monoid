import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { productOf } from "../client/i18n/brand.ts";
import { browserOf, guideFor, jspiGuideFor, langFor } from "../web/src/app/gpu.ts";

interface FakeNode {
  tag: string;
  id: string;
  className: string;
  textContent: string;
  innerHTML: string;
  type: string;
  attrs: Map<string, string>;
  children: (FakeNode | string)[];
  onclick: (() => void) | null;
  setAttribute(k: string, v: string): void;
  append(...items: (FakeNode | string)[]): void;
  replaceChildren(...items: (FakeNode | string)[]): void;
}

function makeNode(tag: string): FakeNode {
  return {
    tag,
    id: "",
    className: "",
    textContent: "",
    innerHTML: "",
    type: "",
    attrs: new Map(),
    children: [],
    onclick: null,
    setAttribute(k: string, v: string) { this.attrs.set(k, v); },
    append(...items: (FakeNode | string)[]) { this.children.push(...items); },
    replaceChildren(...items: (FakeNode | string)[]) { this.children = [...items]; },
  };
}

function findAll(root: FakeNode, pred: (n: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = [];
  const walk = (node: FakeNode) => {
    if (pred(node)) out.push(node);
    for (const child of node.children) {
      if (typeof child !== "string") walk(child);
    }
  };
  walk(root);
  return out;
}

const GPU_PAGE_TS = readFileSync(new URL("../web/src/app/gpu-page.ts", import.meta.url), "utf8");

function loadGpuPage(opts: {
  initialPrefs?: string | null;
  copied?: (address: string) => Promise<boolean>;
  throwCreateRange?: boolean;
} = {}) {
  const head = makeNode("head");
  const body = makeNode("body");
  const documentElement = { lang: "" };
  const prefs = new Map<string, string>();
  if (opts.initialPrefs != null) prefs.set("stillfail.prefs", opts.initialPrefs);

  const scheduled = new Map<number, () => void>();
  const cleared: number[] = [];
  let nextTimerId = 1;
  const setTimer = (fn: () => void, _ms: number) => {
    const id = nextTimerId++;
    scheduled.set(id, fn);
    return id;
  };
  const clearTimer = (id: number) => {
    if (scheduled.delete(id)) cleared.push(id);
  };

  const document = {
    documentElement,
    head,
    body,
    createElement: (tag: string) => makeNode(tag),
    createTextNode: (text: string) => text,
    getElementById: (id: string) => {
      const inHead = findAll(head, (n) => n.id === id)[0];
      if (inHead) return inHead;
      return findAll(body, (n) => n.id === id)[0] ?? null;
    },
    createRange: () => {
      if (opts.throwCreateRange) throw new Error("range blocked");
      return { selectNodeContents() {} };
    },
  };

  const src = stripTypeScriptTypes(GPU_PAGE_TS)
    .replace(/^import .*$/gm, "")
    .replace(/^export /gm, "");

  const api = vm.runInNewContext(`${src}\n({ showGpuGuide, showJspiGuide });`, {
    interLatin: "/inter.woff2",
    productOf,
    browserOf,
    guideFor,
    jspiGuideFor,
    langFor,
    copied: opts.copied ?? (async () => true),
    localStorage: {
      getItem: (k: string) => prefs.get(k) ?? null,
    },
    navigator: {
      language: "en-US",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36",
    },
    location: {
      hostname: "app.still.fail",
      reload() {},
    },
    document,
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    window: { setTimeout: setTimer, clearTimeout: clearTimer },
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    Set,
  }) as { showGpuGuide(): void; showJspiGuide(): void };

  return {
    ...api,
    head,
    body,
    documentElement,
    prefs,
    scheduled,
    cleared,
    findCopyButtons: () => findAll(body, (n) => n.tag === "button" && n.className === "copy"),
  };
}

test("showGpuGuide and showJspiGuide read localStorage language preferences fresh on each render", () => {
  const env = loadGpuPage({ initialPrefs: JSON.stringify({ language: "en" }) });
  env.prefs.set("stillfail.prefs", JSON.stringify({ language: "ja" }));
  env.showGpuGuide();
  assert.equal(env.documentElement.lang, "ja");
  const title = findAll(env.body, (n) => n.tag === "h1")[0]!;
  assert.equal(title.textContent, "ハードウェアアクセラレーションをオンにする");

  env.prefs.set("stillfail.prefs", JSON.stringify({ language: "ko" }));
  env.showJspiGuide();
  assert.equal(env.documentElement.lang, "ko");
});

test("repeat guide renders reuse #gpu-style and #gpu instead of appending duplicates", () => {
  const env = loadGpuPage({ initialPrefs: JSON.stringify({ language: "en" }) });
  env.showGpuGuide();
  env.showGpuGuide();
  env.showJspiGuide();

  assert.equal(findAll(env.head, (n) => n.tag === "style").length, 1, "head must contain only one guide <style>");
  assert.equal(findAll(env.body, (n) => n.id === "gpu").length, 1, "body must contain only one <main id='gpu'>");
  assert.equal(findAll(env.body, (n) => n.className === "card").length, 1, "re-render must replace prior card");
});

test("overlapping copy clicks ignore stale completions and re-rendering clears pending reset timers", async () => {
  const resolvers: ((ok: boolean) => void)[] = [];
  const env = loadGpuPage({
    initialPrefs: JSON.stringify({ language: "en" }),
    copied: () => new Promise<boolean>((resolve) => { resolvers.push(resolve); }),
  });

  env.showGpuGuide();
  const copy1 = env.findCopyButtons()[0]!;
  copy1.onclick!();
  copy1.onclick!();
  assert.equal(resolvers.length, 2);

  // Newer click resolves first with true; older click resolves later with false.
  resolvers[1]!(true);
  for (let i = 0; i < 4; i++) await Promise.resolve();
  assert.equal(copy1.textContent, "Copied");
  assert.equal(env.scheduled.size, 1);

  resolvers[0]!(false);
  for (let i = 0; i < 4; i++) await Promise.resolve();
  assert.equal(copy1.textContent, "Copied", "stale copy completion must not overwrite newer click result");

  // Re-rendering clears the pending 1600ms reset timer from the previous render.
  env.showGpuGuide();
  assert.equal(env.scheduled.size, 0, "re-render must clear pending copy reset timers");
  assert.ok(env.cleared.length >= 1);
});

test("copy button handles copied() rejections and createRange() throws without unhandled rejections", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => { unhandled.push(err); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const env = loadGpuPage({
      initialPrefs: JSON.stringify({ language: "en" }),
      copied: async () => { throw new Error("clipboard crashed"); },
      throwCreateRange: true,
    });
    env.showGpuGuide();
    const copy = env.findCopyButtons()[0]!;
    copy.onclick!();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual(unhandled, [], "copy failure must not raise unhandledRejection");
    assert.equal(copy.textContent, "Select the address to copy it");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
