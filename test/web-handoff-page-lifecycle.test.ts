import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { handoffWords, joinWords, langFor } from "../web/src/app/gpu.ts";
import { planJoin } from "../web/src/app/link-handoff.ts";

interface FakeNode {
  tag: string;
  id: string;
  className: string;
  textContent: string;
  innerHTML: string;
  type: string;
  attrs: Map<string, string>;
  children: (FakeNode | string)[];
  parent: FakeNode | null;
  onclick: (() => void) | null;
  setAttribute(k: string, v: string): void;
  append(...items: (FakeNode | string)[]): void;
  replaceChildren(...items: (FakeNode | string)[]): void;
  remove(): void;
}

function makeNode(tag: string): FakeNode {
  const node: FakeNode = {
    tag,
    id: "",
    className: "",
    textContent: "",
    innerHTML: "",
    type: "",
    attrs: new Map(),
    children: [],
    parent: null,
    onclick: null,
    setAttribute(k: string, v: string) { this.attrs.set(k, v); },
    append(...items: (FakeNode | string)[]) {
      for (const item of items) {
        if (typeof item !== "string") item.parent = this;
        this.children.push(item);
      }
    },
    replaceChildren(...items: (FakeNode | string)[]) {
      for (const old of this.children) {
        if (typeof old !== "string") old.parent = null;
      }
      this.children = [];
      this.append(...items);
    },
    remove() {
      if (!this.parent) return;
      const idx = this.parent.children.indexOf(this);
      if (idx >= 0) this.parent.children.splice(idx, 1);
      this.parent = null;
    },
  };
  return node;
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

const HANDOFF_PAGE_TS = readFileSync(new URL("../web/src/app/handoff-page.ts", import.meta.url), "utf8");
const PHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";

function loadHandoffPage(opts: {
  copied?: (address: string) => Promise<boolean>;
  throwLanguage?: boolean;
} = {}) {
  const head = makeNode("head");
  const body = makeNode("body");
  const documentElement = { lang: "" };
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

  const where = Object.assign(new URL("https://app.monoid.zone/join#abc123"), { assign() {} });
  const nav = opts.throwLanguage
    ? {
        get language(): never { throw new Error("language blocked"); },
        userAgent: PHONE_UA,
        maxTouchPoints: 5,
      }
    : { language: "en-US", userAgent: PHONE_UA, maxTouchPoints: 5 };

  const document = {
    documentElement,
    head,
    body,
    createElement: (tag: string) => makeNode(tag),
    getElementById: (id: string) => {
      const inHead = findAll(head, (n) => n.id === id)[0];
      if (inHead) return inHead;
      return findAll(body, (n) => n.id === id)[0] ?? null;
    },
  };

  const src = stripTypeScriptTypes(HANDOFF_PAGE_TS)
    .replace(/^import .*$/gm, "")
    .replace(/^export /gm, "");

  const api = vm.runInNewContext(`${src}\n({ showHandoff, showJoin, hideHandoff });`, {
    interLatin: "/inter.woff2",
    NAME: "still.fail",
    PRODUCT: { id: "monoid", name: "Monoid" },
    copied: opts.copied ?? (async () => true),
    planJoin,
    handoffWords,
    joinWords,
    langFor,
    localStorage: { getItem: () => JSON.stringify({ language: "en" }) },
    navigator: nav,
    location: where,
    document,
    window: { setTimeout: setTimer, clearTimeout: clearTimer, open: () => null },
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    Set,
  }) as {
    showHandoff(state: { kind: "offer" } | { kind: "opened"; signedOut: boolean }, acts: { open(): void; web(): void; stay(): void }): void;
    showJoin(plan: NonNullable<ReturnType<typeof planJoin>>): void;
    hideHandoff(): void;
  };

  return {
    ...api,
    where,
    head,
    body,
    documentElement,
    scheduled,
    cleared,
    phonePlan: () => planJoin(where, PHONE_UA, 5)!,
    findButtons: () => findAll(body, (n) => n.tag === "button"),
  };
}

test("showJoin copy button ignores stale async completions from overlapping clicks", async () => {
  const resolvers: ((ok: boolean) => void)[] = [];
  const env = loadHandoffPage({
    copied: () => new Promise<boolean>((resolve) => { resolvers.push(resolve); }),
  });

  env.showJoin(env.phonePlan());
  const copyBtn = env.findButtons()[0]!;
  copyBtn.onclick!();
  copyBtn.onclick!();
  assert.equal(resolvers.length, 2);

  resolvers[1]!(true);
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(copyBtn.textContent, "Copied");

  resolvers[0]!(false);
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(copyBtn.textContent, "Copied", "stale click resolution must not overwrite newer result");
});

test("showJoin copy button catches copied() rejections without unhandled rejections and shows notCopied", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => { unhandled.push(err); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const env = loadHandoffPage({
      copied: async () => { throw new Error("clipboard crashed"); },
    });
    env.showJoin(env.phonePlan());
    const copyBtn = env.findButtons()[0]!;
    copyBtn.onclick!();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual(unhandled, [], "copy rejection must not raise unhandledRejection");
    assert.equal(copyBtn.textContent, "Not copied. Copy it from the address bar");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("hideHandoff and re-renders clear pending timers, drop stale copy completions, and remove #handoff-style", async () => {
  const resolvers: ((ok: boolean) => void)[] = [];
  const env = loadHandoffPage({
    copied: () => new Promise<boolean>((resolve) => { resolvers.push(resolve); }),
  });

  env.showJoin(env.phonePlan());
  const copyBtn1 = env.findButtons()[0]!;
  copyBtn1.onclick!();
  resolvers[0]!(true);
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(env.scheduled.size, 1);

  env.hideHandoff();
  assert.equal(env.scheduled.size, 0, "hideHandoff must clear pending copy reset timers");
  assert.equal(findAll(env.body, (n) => n.id === "handoff").length, 0);
  assert.equal(findAll(env.head, (n) => n.id === "handoff-style").length, 0, "hideHandoff must remove #handoff-style");

  // Re-showing re-injects style cleanly, and hiding mid-copy prevents detached mutation or dangling timers.
  env.showJoin(env.phonePlan());
  assert.equal(findAll(env.head, (n) => n.id === "handoff-style").length, 1);
  const copyBtn2 = env.findButtons()[0]!;
  const initialLabel = copyBtn2.textContent;
  copyBtn2.onclick!();
  env.hideHandoff();
  resolvers[1]!(true);
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(copyBtn2.textContent, initialLabel, "hidden copy button must not be mutated by late resolution");
  assert.equal(env.scheduled.size, 0, "late resolution after hideHandoff must not arm a timer");

  // Re-rendering via showHandoff clears timers from a prior showJoin render.
  env.showJoin(env.phonePlan());
  const copyBtn3 = env.findButtons()[0]!;
  copyBtn3.onclick!();
  resolvers[2]!(true);
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(env.scheduled.size, 1);
  env.showHandoff({ kind: "offer" }, { open() {}, web() {}, stay() {} });
  assert.equal(env.scheduled.size, 0, "re-rendering must clear pending timers from prior render");
});

test("showHandoff tolerates throwing navigator.language getter", () => {
  const env = loadHandoffPage({ throwLanguage: true });
  env.showHandoff({ kind: "offer" }, { open() {}, web() {}, stay() {} });
  assert.equal(env.documentElement.lang, "en");
});
