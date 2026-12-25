import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { takeShare } from "../web/src/app/share.ts";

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

function setupShare(
  t: TestContext,
  opts: {
    search?: string;
    replaceState?: () => void;
    windowOpen?: (url: string, target: string) => unknown;
    windowClose?: () => void;
    sendMessage?: (id: string, message: unknown, answer: (reply: unknown) => void) => unknown;
  } = {},
) {
  const origin = "https://app.example";
  const replaced: string[] = [];
  const timers: Array<() => void> = [];
  const open = t.mock.fn(opts.windowOpen ?? (() => null));
  const close = t.mock.fn(opts.windowClose ?? (() => undefined));
  const sendMessage = t.mock.fn(
    opts.sendMessage ?? ((_id: string, _msg: unknown, answer: (reply: unknown) => void) => answer({ ok: false })),
  );
  patchGlobals(t, {
    location: {
      origin,
      pathname: "/share",
      search: opts.search ?? "?text=note&popup=1&ext=ext-1",
      replace: (url: string) => { replaced.push(url); },
    },
    history: {
      replaceState: opts.replaceState ?? (() => undefined),
    },
    window: { open, close },
    chrome: { runtime: { sendMessage } },
    setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; },
    __mbshare: undefined,
  });

  const hooks: { openChat?: (url: string) => boolean } = {};
  takeShare(() => undefined, (fn) => { hooks.openChat = fn; });
  const shareHook = (globalThis as { __mbshare?: { take(): string; done(openApp: boolean): void } }).__mbshare;
  assert.ok(shareHook);
  return { origin, shareHook, openChat: hooks.openChat!, open, close, replaced, timers, sendMessage };
}

test("take() still returns shared content when history.replaceState() throws", (t) => {
  const s = setupShare(t, {
    search: "?url=https%3A%2F%2Fexample.org&text=note&title=Hi",
    replaceState: () => { throw new Error("SecurityError"); },
  });

  assert.equal(
    s.shareHook.take(),
    JSON.stringify({ text: "note\nhttps://example.org", title: "Hi" }),
    "throwing history.replaceState() must not lose shared content",
  );
  assert.equal(s.shareHook.take(), "", "second take() still returns empty");
});

test("popup openUrl returns false cleanly on malformed URLs instead of throwing", (t) => {
  const s = setupShare(t);
  assert.equal(s.openChat("http://[::1"), false, "malformed URL must return false");
  assert.equal(s.sendMessage.mock.callCount(), 0);
  assert.equal(s.open.mock.callCount(), 0);
  assert.deepEqual(s.replaced, []);
});

test("throwing window.open() falls back to location.replace() and done() guards throwing window.close()", (t) => {
  const s = setupShare(t, {
    windowOpen: () => { throw new Error("popup blocked"); },
    windowClose: () => { throw new Error("cannot close"); },
  });

  assert.doesNotThrow(() => s.openChat("/o/ws/st/chat"));
  assert.deepEqual(s.replaced, ["https://app.example/o/ws/st/chat?web=1"]);

  assert.doesNotThrow(() => s.shareHook.done(true));
  assert.deepEqual(s.replaced, [
    "https://app.example/o/ws/st/chat?web=1",
    "https://app.example/share?text=note",
  ]);

  assert.doesNotThrow(() => s.shareHook.done(false));
  assert.equal(s.close.mock.callCount(), 1);
});

test("openFromPopup falls back at most once across callback+throw and handles rejected sendMessage promises", async (t) => {
  // Case 1: sendMessage invokes failure callback and also throws synchronously.
  const s1 = setupShare(t, {
    windowOpen: () => ({}),
    windowClose: () => { throw new Error("already closed"); },
    sendMessage: (_id, _msg, answer) => {
      answer({ ok: false });
      throw new Error("extension disconnected");
    },
  });
  assert.doesNotThrow(() => s1.openChat("/o/ws/st/chat"));
  assert.equal(s1.open.mock.callCount(), 1, "fallback must open only one tab");
  assert.equal(s1.timers.length, 1, "fallback must schedule only one close timer");
  assert.doesNotThrow(() => s1.timers[0]!(), "close timer must guard throwing window.close()");

  // Case 2: MV3 sendMessage returns a rejected Promise without invoking callback.
  const s2 = setupShare(t, {
    windowOpen: () => ({}),
    sendMessage: () => Promise.reject(new Error("receiving end does not exist")),
  });
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on("unhandledRejection", onRejection);
  try {
    s2.openChat("/o/ws/st/chat");
    await new Promise<void>((done) => setImmediate(done));
  } finally {
    process.off("unhandledRejection", onRejection);
  }
  assert.deepEqual(rejections, [], "rejected sendMessage promise must not become unhandledRejection");
  assert.equal(s2.open.mock.callCount(), 1, "rejected sendMessage promise must trigger fallback once");
});
