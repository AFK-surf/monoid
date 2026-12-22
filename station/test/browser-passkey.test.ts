// A tab's real injected hook and TabView together, with a deterministic page and CDP. New screen streams open
// before old ones close on resize: the old viewer must neither turn off its replacement nor cancel its request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { TabView } from "../src/browser/view.ts";
import type { Cdp, CdpEvent } from "../src/browser/cdp.ts";
import type { PasskeyAsk } from "../src/screens/source.ts";

function page() {
  const context = createContext({ DOMException, AbortController, btoa, atob, setTimeout, clearTimeout });
  const run = (s: string): any => runInContext(s, context);
  run(`globalThis.window = globalThis; window.top = window;
    window.location = { origin: "https://example.org", hostname: "example.org" };
    window.addEventListener = () => {};
    window.PublicKeyCredential = class {};
    window.AuthenticatorAssertionResponse = class {};
    window.nativeCalls = 0;
    window.navigator = { credentials: { get: async () => { nativeCalls++; return "native"; } } };
    window.ask = () => { window.result = "pending"; window.abort = new AbortController();
      navigator.credentials.get({ signal: abort.signal, publicKey: { rpId: "example.org", challenge: new Uint8Array([1, 2, 3]) } })
        .then(v => window.result = v, e => window.result = e.name); };
  `);
  const pending = new Set<Promise<unknown>>();
  const bindings = new Map<string, Set<(payload: string) => void>>();
  const scripts = new Map<string, string>();
  let next = 0;
  function viewer(opts: { passkeys?: boolean; ownPasskey?: (rpId: string) => boolean } = {}) {
    const session = `session-${++next}`;
    const listeners = new Set<(e: CdpEvent) => void>();
    const ownBindings = new Map<string, (payload: string) => void>();
    const cdp: Cdp = {
      send(method, params: any = {}, sid) {
        const promise = Promise.resolve().then(() => {
          assert.equal(sid, method === "Target.getTargetInfo" ? undefined : session);
          if (method === "Runtime.enable" || method === "Page.enable" || method === "Page.startScreencast") {
            return {};
          } else if (method === "Runtime.addBinding") {
            const heard = (payload: string) => { for (const f of listeners) f({ sessionId: session, method: "Runtime.bindingCalled", params: { name: params.name, payload } }); };
            const all = bindings.get(params.name) ?? new Set();
            bindings.set(params.name, all);
            all.add(heard);
            ownBindings.set(params.name, heard);
            context[params.name] = (payload: string) => { for (const f of [...all]) f(payload); };
          } else if (method === "Runtime.removeBinding") {
            const heard = ownBindings.get(params.name);
            if (heard) bindings.get(params.name)?.delete(heard);
          } else if (method === "Runtime.evaluate") {
            return { result: { value: run(params.expression) } };
          } else if (method === "Page.addScriptToEvaluateOnNewDocument") {
            const identifier = String(++next);
            scripts.set(identifier, params.source);
            return { identifier };
          } else if (method === "Page.removeScriptToEvaluateOnNewDocument") {
            scripts.delete(params.identifier);
          } else if (method === "Target.getTargetInfo") {
            return { targetInfo: { url: "https://example.org/login" } };
          } else assert.fail(method);
          return {};
        });
        pending.add(promise);
        void promise.finally(() => pending.delete(promise));
        return promise;
      },
      on(f) { listeners.add(f); return () => listeners.delete(f); },
      closed: new Promise(() => {}),
      close() {},
    };
    const view = new TabView({ cdp, session, targetId: "tab", now: () => 0, ownPasskey: opts.ownPasskey });
    if (opts.passkeys !== undefined) void view.start({ maxWidth: 1280, maxHeight: 720, codecs: ["jpeg"], passkeys: opts.passkeys }, { width: 1280, height: 720 });
    const heard: (PasskeyAsk | null)[] = [];
    const stop = view.watchPasskey(a => heard.push(a));
    return { view, heard, stop };
  }
  const settle = async () => {
    while (pending.size) await Promise.all([...pending]);
    // Drain the continuations of #url too: they can notify a viewer after its last CDP command resolved.
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(pending.size, 0);
  };
  return { run, viewer, settle, scripts };
}

test("an overlapping viewer takes pending passkeys; old cleanup and replies cannot cancel it or turn forwarding off", async () => {
  const p = page();
  const old = p.viewer();
  await p.settle();
  p.run("ask()");
  await p.settle();
  const ask = old.heard.at(-1)!;
  assert.equal(ask.rpId, "example.org");
  const current = p.viewer();
  await p.settle();
  assert.equal(old.heard.at(-1), null);
  assert.equal(current.heard.at(-1)?.id, ask.id, "the request follows the new viewer without asking the site to retry");
  await old.view.passkey({ id: ask.id, error: "NotAllowedError" });
  old.stop();
  await p.settle();
  assert.equal(p.run("result"), "pending");
  assert.equal(p.scripts.size, 1, "old navigation hook removed, new one's retained");
  await current.view.passkey({ id: ask.id, error: "NotAllowedError" });
  await p.settle();
  assert.equal(p.run("result"), "NotAllowedError");
  p.run("ask()");
  await p.settle();
  assert.ok(current.heard.at(-1));
  assert.equal(p.run("nativeCalls"), 0, "old cleanup did not switch off forwarding");
  current.stop();
  await p.settle();
  assert.equal(p.run("result"), "NotAllowedError", "last viewer leaving settles the pending request");
  p.run("ask()");
  await p.settle();
  assert.equal(p.run("nativeCalls"), 1, "with no viewers it is the browser's request again");
  assert.equal(p.scripts.size, 0);
});

test("closing the newer viewer hands a request back; abort and reconnect leave no stale request", async () => {
  const p = page();
  const old = p.viewer();
  await p.settle();
  const current = p.viewer();
  await p.settle();
  p.run("ask()");
  await p.settle();
  assert.equal(old.heard.length, 0, "a binding broadcast is handled only by its owner");
  const ask = current.heard.at(-1)!;
  current.stop();
  await p.settle();
  assert.equal(old.heard.at(-1)?.id, ask.id, JSON.stringify({ old: old.heard, current: current.heard, result: p.run("result") }));
  assert.equal(p.run("result"), "pending");
  p.run("abort.abort()");
  await p.settle();
  assert.equal(old.heard.at(-1), null);
  assert.equal(p.run("result"), "AbortError");
  old.stop();
  await p.settle();
  const again = p.viewer();
  await p.settle();
  assert.equal(again.heard.length, 0);
  p.run("ask()");
  await p.settle();
  assert.ok(again.heard.at(-1));
  assert.equal(p.run("nativeCalls"), 0);
  again.stop();
  await p.settle();
});

test("a request aborted while its origin is being checked is not resurrected on the viewer", async () => {
  const p = page();
  const v = p.viewer();
  await p.settle();
  p.run("ask(); abort.abort()");
  await p.settle();
  assert.equal(p.run("result"), "AbortError");
  assert.equal(v.heard.length, 0);
  v.stop();
  await p.settle();
});

test("a page kept across an update replaces the legacy unowned hook without invoking it", async () => {
  const p = page();
  p.run(`window.legacyCalls = 0; window.legacyOff = false;
    window.__stillfailPasskeyOff = off => window.legacyOff = off;
    const original = navigator.credentials.get;
    navigator.credentials.get = options => {
      if (legacyOff) return original(options);
      legacyCalls++; return Promise.reject(new DOMException("old hook", "NotAllowedError"));
    };
  `);
  const v = p.viewer();
  await p.settle();
  p.run("ask()");
  await p.settle();
  assert.ok(v.heard.at(-1));
  assert.equal(p.run("legacyCalls"), 0);
  assert.equal(p.run("nativeCalls"), 0);
  v.stop();
  await p.settle();
  p.run("ask()");
  await p.settle();
  assert.equal(p.run("nativeCalls"), 1);
  assert.equal(p.run("legacyCalls"), 0);
});

test("silent conditional mediation is not intercepted, while large Google-sized challenges reach the viewer", async () => {
  const p = page();
  const v = p.viewer();
  await p.settle();
  assert.equal(await p.run("PublicKeyCredential.isConditionalMediationAvailable()"), false);
  p.run(`navigator.credentials.get({ mediation: "conditional", publicKey: { rpId: "example.org", challenge: new Uint8Array([1, 2, 3]) } })`);
  await p.settle();
  assert.equal(v.heard.length, 0, "silent conditional autofill calls fall through without popping a card");
  assert.equal(p.run("nativeCalls"), 1);
  // Google's /v3/signin/challenge/pk sends a ~10 KB (~13,664 base64url chars) challenge.
  p.run(`window.bigResult = "pending";
    navigator.credentials.get({ publicKey: { rpId: "example.org", challenge: new Uint8Array(10248).fill(7) } })
      .then(x => window.bigResult = x.id, e => window.bigResult = e.name);`);
  await p.settle();
  const ask = v.heard.at(-1)!;
  assert.ok(ask && ask.clientData.length > 13_600);
  await v.view.passkey({ id: ask.id, credential: "Y3JlZA", authenticatorData: "YQ", signature: "c2ln" });
  await p.settle();
  assert.equal(p.run("bigResult"), "Y3JlZA");
  v.stop();
  await p.settle();
});

test("a viewer without host passkeys never hangs credentials.get, settles pending device asks, and reports platform availability from vault passkeys alone", async () => {
  const p = page();
  p.run(`window.location = { origin: "https://example.org", hostname: "login.example.org" };
    window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = () => Promise.resolve(true);`);
  // 1. Start with a passkey-capable viewer that leaves an assertion pending, then switch to a viewer without host passkeys.
  const desktop = p.viewer({ passkeys: true });
  await p.settle();
  assert.equal(await p.run("PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()"), true);
  p.run("ask()");
  await p.settle();
  assert.equal(desktop.heard.length, 1);
  assert.equal(p.run("result"), "pending");

  const phoneNoPasskey = p.viewer({ passkeys: false });
  await p.settle();
  assert.equal(desktop.heard.at(-1), null);
  assert.equal(phoneNoPasskey.heard.length, 0, "viewer without host passkeys is never asked");
  assert.equal(p.run("result"), "NotAllowedError", "pending request from earlier viewer settles instead of hanging");

  // 2. Without a vault passkey for the site, platform availability is false (even if Chrome's empty virtual authenticator says true)
  // and credentials.get rejects with NotAllowedError without invoking headful Chrome's OS WebAuthn dialog (nativeCalls === 0).
  p.run(`PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().then(v => window.uvpa = v)`);
  await p.settle();
  assert.equal(p.run("uvpa"), false);
  p.run("ask()");
  await p.settle();
  assert.equal(p.run("result"), "NotAllowedError");
  assert.equal(p.run("nativeCalls"), 0, "must never trigger headful Chrome's hidden OS WebAuthn dialog");
  assert.equal(phoneNoPasskey.heard.length, 0);

  phoneNoPasskey.stop();
  desktop.stop();
  await p.settle();

  // 3. With a vault passkey on the parent domain (example.org for login.example.org), platform availability is true
  // and credentials.get delegates to Chrome's virtual authenticator (`{ browser: true }`).
  const withVault = p.viewer({ passkeys: false, ownPasskey: (rp) => rp === "example.org" });
  await p.settle();
  p.run(`window.uvpa = "pending"; PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().then(v => window.uvpa = v)`);
  await p.settle();
  assert.equal(p.run("uvpa"), true);
  p.run("ask()");
  await p.settle();
  assert.equal(p.run("result"), "native");
  assert.equal(p.run("nativeCalls"), 1);
  withVault.stop();
  await p.settle();
});

function childFrame(topContext: any, opts: { origin: string; hostname?: string; parent?: any; crossOrigin?: boolean; runNewDoc?: (src: string) => void } = { origin: "https://example.org" }) {
  const ctx: any = createContext({ DOMException, AbortController, btoa, atob, setTimeout, clearTimeout });
  const run = (s: string): any => runInContext(s, ctx);
  ctx.top = opts.crossOrigin
    ? new Proxy({}, { get() { throw new DOMException("Blocked a frame from accessing a cross-origin frame.", "SecurityError"); } })
    : topContext;
  ctx.parent = opts.parent ?? ctx.top;
  run(`globalThis.window = globalThis;
    window.location = { origin: ${JSON.stringify(opts.origin)}, hostname: ${JSON.stringify(opts.hostname ?? (opts.origin === "null" ? "" : new URL(opts.origin).hostname))} };
    window.frames = [];
    window._listeners = new Map();
    window.addEventListener = (t, f) => { const a = window._listeners.get(t) || []; a.push(f); window._listeners.set(t, a); };
    window.fire = (t) => { for (const f of window._listeners.get(t) || []) f(); };
    window.PublicKeyCredential = class ChildPublicKeyCredential {};
    window.AuthenticatorAssertionResponse = class ChildAuthenticatorAssertionResponse {};
    window.nativeCalls = 0;
    window.navigator = { credentials: { get: async () => { nativeCalls++; return "child-native"; } } };
    window.ask = (useArrayBuffer = false) => {
      window.result = "pending";
      const ch = useArrayBuffer ? new Uint8Array([9, 8, 7]).buffer : new Uint8Array([9, 8, 7]);
      navigator.credentials.get({ publicKey: { rpId: "example.org", challenge: ch } })
        .then(v => window.result = v, e => window.result = e);
    };
  `);
  const win = run("window");
  // Expose the child window object (or a cross-origin restricted proxy when simulating cross-origin access from parent).
  const exposed = opts.crossOrigin
    ? new Proxy({}, { get(_, prop) { if (prop === "parent") return ctx.parent; throw new DOMException("Blocked a frame from accessing a cross-origin frame.", "SecurityError"); } })
    : win;
  return { ctx: win, run, exposed };
}

test("same-origin iframes (already loaded, about:blank reused, and after reconnect) forward passkeys using the iframe realm", async () => {
  const p = page();
  p.run(`window.location = { origin: "https://example.org", hostname: "example.org" }; window.frames = [];`);
  const top = p.run("window");

  // 1. An iframe already loaded before any viewer attaches (e.g. Apple Developer sign-in widget).
  const preloaded = childFrame(top, { origin: "https://example.org", hostname: "example.org" });
  top.frames.push(preloaded.exposed);

  const v1 = p.viewer();
  await p.settle();
  assert.equal(await preloaded.run("PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()"), true);
  assert.equal(await preloaded.run("PublicKeyCredential.isConditionalMediationAvailable()"), false);
  // Cross-realm ArrayBuffer challenge from child iframe.
  preloaded.run("ask(true)");
  await p.settle();
  const ask1 = v1.heard.at(-1)!;
  assert.equal(ask1.rpId, "example.org");
  assert.equal(ask1.host, "example.org");
  await v1.view.passkey({ id: ask1.id, credential: "Y3JlZA", authenticatorData: "YQ", signature: "c2ln" });
  await p.settle();
  assert.equal(preloaded.run("result.id"), "Y3JlZA");
  assert.equal(preloaded.run("result instanceof PublicKeyCredential"), true);
  assert.equal(preloaded.run("result.response instanceof AuthenticatorAssertionResponse"), true);
  assert.equal(preloaded.run("result.rawId instanceof ArrayBuffer"), true);
  assert.equal(preloaded.run("nativeCalls"), 0);

  // 2. An iframe created while watched starts as about:blank (origin "null"), runs the new-document hook, and reuses the window for same-origin navigation.
  const blank = childFrame(top, { origin: "null", hostname: "" });
  top.frames.push(blank.exposed);
  for (const src of p.scripts.values()) blank.run(src);
  blank.run(`window.location = { origin: "https://example.org", hostname: "example.org" };`);
  blank.run("ask()");
  await p.settle();
  const ask2 = v1.heard.at(-1)!;
  assert.ok(ask2 && ask2.id !== ask1.id);
  // Child pagehide cancels only that child's pending ask, not top's.
  p.run("ask()");
  await p.settle();
  const topAsk = v1.heard.at(-1)!;
  blank.run("fire('pagehide')");
  await p.settle();
  assert.equal(p.run("result"), "pending", "child pagehide must not drop top frame's request");
  await v1.view.passkey({ id: topAsk.id, error: "NotAllowedError" });
  await p.settle();
  assert.equal(p.run("result"), "NotAllowedError");

  // 3. Iframe created while no viewer is connected is picked up when the next viewer attaches.
  v1.stop();
  await p.settle();
  const late = childFrame(top, { origin: "https://example.org", hostname: "example.org" });
  top.frames.push(late.exposed);
  const v2 = p.viewer();
  await p.settle();
  late.run("ask()");
  await p.settle();
  assert.ok(v2.heard.at(-1), "reconnecting viewer scans and attaches iframes added while detached");
  await v2.view.passkey({ id: v2.heard.at(-1)!.id, error: "NotAllowedError" });
  await p.settle();
  assert.equal(late.run("result instanceof DOMException"), true);
  assert.equal(late.run("result.name"), "NotAllowedError");
  v2.stop();
  await p.settle();
});

test("cross-origin and sandwiched iframes are ignored, while vault passkeys in same-origin iframes use the iframe's own authenticator", async () => {
  const p = page();
  p.run(`window.location = { origin: "https://example.org", hostname: "example.org" }; window.frames = [];`);
  const top = p.run("window");

  // Direct cross-origin child and A -> B -> A sandwiched grandchild.
  const cross = childFrame(top, { origin: "https://other.test", crossOrigin: true });
  const sandwiched = childFrame(top, { origin: "https://example.org", parent: cross.exposed });
  top.frames.push(cross.exposed);
  const same = childFrame(top, { origin: "https://example.org" });
  top.frames.push(same.exposed);

  const v = p.viewer({ passkeys: false, ownPasskey: (rp) => rp === "example.org" });
  await p.settle();
  // Running the new-document hook inside cross-origin and sandwiched frames must not attach them.
  for (const src of p.scripts.values()) {
    cross.run(src);
    sandwiched.run(src);
  }
  cross.run("ask()");
  sandwiched.run("ask()");
  await p.settle();
  assert.equal(cross.run("result"), "child-native");
  assert.equal(sandwiched.run("result"), "child-native");
  assert.equal(v.heard.length, 0);

  // Same-origin iframe with a vault passkey delegates to the iframe's own native credentials.get (not top's).
  same.run(`window.uvpa = "pending"; PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().then(v => window.uvpa = v)`);
  await p.settle();
  assert.equal(same.run("uvpa"), true);
  same.run("ask()");
  await p.settle();
  assert.equal(same.run("result"), "child-native");
  assert.equal(same.run("nativeCalls"), 1);
  assert.equal(p.run("nativeCalls"), 0, "top frame's authenticator was not called for child iframe's vault passkey");
  v.stop();
  await p.settle();
});

test("watchPasskey avoids Runtime.enable and re-adds its binding on top-frame navigation", async () => {
  const sent: { method: string; params?: any }[] = [];
  const listeners = new Set<(e: CdpEvent) => void>();
  const cdp: Cdp = {
    send(method, params) {
      sent.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") return Promise.resolve({ identifier: "pk-1" });
      return Promise.resolve({});
    },
    on(f) {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    closed: new Promise(() => {}),
    close() {},
  };
  const view = new TabView({ cdp, session: "S", targetId: "T", now: () => 0 });
  const stop = view.watchPasskey(() => {});
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(sent.some((s) => s.method === "Page.enable"), true, "watchPasskey idempotently enables Page for Page.frameNavigated");
  assert.equal(sent.some((s) => s.method === "Runtime.enable"), false, "watchPasskey must not call Runtime.enable");
  assert.equal(sent.filter((s) => s.method === "Runtime.addBinding").length, 1);

  for (const f of listeners) f({ sessionId: "S", method: "Page.frameNavigated", params: { frame: { id: "main", url: "https://example.org/next" } } });
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(sent.filter((s) => s.method === "Runtime.addBinding").length, 2, "top-frame navigation re-installs binding without Runtime.enable");
  assert.equal(sent.some((s) => s.method === "Runtime.enable"), false);
  const evals = sent.filter((s) => s.method === "Runtime.evaluate");
  assert.ok(evals.some((s) => String(s.params?.expression ?? "").includes("__stillfailPasskeyFlush")), "rebind flushes staged early passkey requests");

  stop();
  view.close();
});

test("passkeyHook stages early credentials.get before navigation rebind, flushes on bind, and honors abort and grace timeout", async () => {
  // 1. Early credentials.get before Runtime.addBinding -> rebind + __stillfailPasskeyFlush delivers to viewer (nativeCalls === 0) and resolves.
  const timers: { id: number; ms: number; fn: () => void; cleared: boolean }[] = [];
  let nextTimer = 1;
  const ctx = createContext({
    DOMException,
    AbortController,
    btoa,
    atob,
    setTimeout: (fn: () => void, ms: number) => {
      const entry = { id: nextTimer++, ms, fn, cleared: false };
      timers.push(entry);
      return entry.id;
    },
    clearTimeout: (id: number) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
  });
  const run = (s: string): any => runInContext(s, ctx);
  run(`globalThis.window = globalThis; window.top = window;
    window.location = { origin: "https://example.org", hostname: "example.org" };
    window.addEventListener = () => {};
    window.PublicKeyCredential = class {};
    window.AuthenticatorAssertionResponse = class {};
    window.nativeCalls = 0;
    window.navigator = { credentials: { get: async () => { nativeCalls++; return "native"; } } };
  `);

  const listeners = new Set<(e: CdpEvent) => void>();
  const scripts = new Map<string, string>();
  let holdBinding = true;
  let seq = 0;
  const pending = new Set<Promise<unknown>>();
  const cdp: Cdp = {
    send(method, params: any = {}) {
      const p = Promise.resolve().then(() => {
        if (method === "Page.enable") return {};
        if (method === "Page.addScriptToEvaluateOnNewDocument") {
          const id = String(++seq);
          scripts.set(id, params.source);
          return { identifier: id };
        }
        if (method === "Page.removeScriptToEvaluateOnNewDocument") {
          scripts.delete(params.identifier);
          return {};
        }
        if (method === "Runtime.addBinding") {
          if (!holdBinding) {
            ctx[params.name] = (payload: string) => {
              for (const f of listeners) f({ sessionId: "S", method: "Runtime.bindingCalled", params: { name: params.name, payload } });
            };
          }
          return {};
        }
        if (method === "Runtime.removeBinding") return {};
        if (method === "Runtime.evaluate") return { result: { value: run(params.expression) } };
        if (method === "Target.getTargetInfo") return { targetInfo: { url: "https://example.org/login" } };
        return {};
      });
      pending.add(p);
      void p.finally(() => pending.delete(p));
      return p;
    },
    on(f) { listeners.add(f); return () => listeners.delete(f); },
    closed: new Promise(() => {}),
    close() {},
  };
  const settle = async () => {
    while (pending.size) await Promise.all([...pending]);
    await new Promise<void>((r) => setImmediate(r));
  };
  const view = new TabView({ cdp, session: "S", targetId: "T", now: () => 0 });
  const heard: (PasskeyAsk | null)[] = [];
  const stop = view.watchPasskey((a) => heard.push(a));
  await settle();

  // Simulate navigation: hook runs on new document before Runtime.addBinding attaches window[binding].
  run(`window.res1 = "pending";
    navigator.credentials.get({ publicKey: { rpId: "example.org", challenge: new Uint8Array([1, 2, 3]) } })
      .then(v => window.res1 = v.id, e => window.res1 = e.name);`);
  await settle();
  assert.equal(heard.length, 0, "staged while binding is not yet attached");
  assert.equal(run("nativeCalls"), 0, "must not fall through to native while waiting for rebind");
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.ms, 1500);

  // Also stage a second request that gets aborted before rebind arrives.
  run(`window.ab2 = new AbortController(); window.res2 = "pending";
    navigator.credentials.get({ signal: ab2.signal, publicKey: { rpId: "example.org", challenge: new Uint8Array([4, 5, 6]) } })
      .then(v => window.res2 = v.id, e => window.res2 = e.name);
    ab2.abort();`);
  await settle();
  assert.equal(run("res2"), "AbortError");
  assert.equal(timers[1]!.cleared, true, "abort clears grace fallback timer");

  // Top-frame navigation now attaches Runtime.addBinding and calls __stillfailPasskeyFlush.
  holdBinding = false;
  for (const f of listeners) f({ sessionId: "S", method: "Page.frameNavigated", params: { frame: { id: "main", url: "https://example.org/login" } } });
  await settle();
  assert.equal(timers[0]!.cleared, true, "flush clears grace fallback timer");
  assert.equal(heard.length, 1, "only non-aborted staged request delivered on flush");
  const ask = heard[0]!;
  await view.passkey({ id: ask.id, credential: "Y3JlZA", authenticatorData: "YQ", signature: "c2ln" });
  await settle();
  assert.equal(run("res1"), "Y3JlZA");
  assert.equal(run("nativeCalls"), 0);

  // 2. Fresh navigation where binding never arrives: grace timer fires and falls back cleanly.
  const freshCtx = createContext({
    DOMException,
    AbortController,
    btoa,
    atob,
    setTimeout: (fn: () => void, ms: number) => {
      const entry = { id: nextTimer++, ms, fn, cleared: false };
      timers.push(entry);
      return entry.id;
    },
    clearTimeout: (id: number) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
  });
  const runFresh = (s: string): any => runInContext(s, freshCtx);
  runFresh(`globalThis.window = globalThis; window.top = window;
    window.location = { origin: "https://example.org", hostname: "example.org" };
    window.addEventListener = () => {};
    window.PublicKeyCredential = class {};
    window.AuthenticatorAssertionResponse = class {};
    window.nativeCalls = 0;
    window.navigator = { credentials: { get: async () => { nativeCalls++; return "native"; } } };
  `);
  for (const src of scripts.values()) runFresh(src);
  const beforeTimers = timers.length;
  runFresh(`window.resTimeout = "pending";
    navigator.credentials.get({ publicKey: { rpId: "example.org", challenge: new Uint8Array([7, 8, 9]) } })
      .then(v => window.resTimeout = v, e => window.resTimeout = e.name);`);
  await settle();
  assert.equal(runFresh("resTimeout"), "pending");
  assert.equal(timers.length, beforeTimers + 1);
  timers.at(-1)!.fn();
  await settle();
  assert.equal(runFresh("resTimeout"), "native", "grace timeout falls back to native when binding never arrives");
  assert.equal(runFresh("nativeCalls"), 1);

  stop();
  view.close();
});

test("passkeyHook handover falls back to native get() when everBound is true and new owner binding fails", async () => {
  const p = page();
  const v1 = p.viewer();
  await p.settle();
  const v2 = p.viewer();
  await p.settle();
  // v2 is active; start a pending passkey request on v2.
  p.run("ask()");
  await p.settle();
  assert.ok(v2.heard.at(-1));
  assert.equal(p.run("result"), "pending");
  // Break v1's binding function so everBound becomes true (typeof === "function") yet calling it throws.
  const v1Binding = Object.keys(p.run("window")).find((k) => k.startsWith("__stillfailPasskey_") && k !== Object.keys(p.run("window")).filter((x) => x.startsWith("__stillfailPasskey_")).at(-1))!;
  assert.ok(v1Binding);
  p.run(`window[${JSON.stringify(v1Binding)}] = () => { throw new Error("binding broken"); }`);
  // Closing v2 hands the pending request back to v1; since everBound is true and said() fails, it must fall back to native get() instead of hanging.
  v2.stop();
  await p.settle();
  assert.equal(p.run("result"), "native", "handover failure with everBound=true falls back to native credentials.get");
  assert.equal(p.run("nativeCalls"), 1);
  v1.stop();
  await p.settle();
});

test("watchClipboard idempotently enables Page, avoids Runtime.enable, and re-adds binding on top-frame navigation", async () => {
  const sent: { method: string; params?: any }[] = [];
  const listeners = new Set<(e: CdpEvent) => void>();
  const cdp: Cdp = {
    send(method, params) {
      sent.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") return Promise.resolve({ identifier: "cp-1" });
      return Promise.resolve({});
    },
    on(f) {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    closed: new Promise(() => {}),
    close() {},
  };
  const view = new TabView({ cdp, session: "S", targetId: "T", now: () => 0 });
  const stop = view.watchClipboard(() => {});
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(sent.some((s) => s.method === "Page.enable"), true, "watchClipboard idempotently enables Page for Page.frameNavigated");
  assert.equal(sent.some((s) => s.method === "Runtime.enable"), false, "watchClipboard must not call Runtime.enable");
  assert.equal(sent.filter((s) => s.method === "Runtime.addBinding").length, 1);

  for (const f of listeners) f({ sessionId: "S", method: "Page.frameNavigated", params: { frame: { id: "main", url: "https://example.org/next" } } });
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(sent.filter((s) => s.method === "Runtime.addBinding").length, 2, "top-frame navigation re-installs clipboard binding without Runtime.enable");
  assert.equal(sent.some((s) => s.method === "Runtime.enable"), false);

  stop();
  view.close();
});

test("watchPasskey and watchClipboard clean up partial registrations if stopped mid-setup", async () => {
  for (const mode of ["passkey", "clipboard"] as const) {
    const sent: { method: string; params?: any }[] = [];
    let releaseScript!: (v: any) => void;
    const cdp: Cdp = {
      send(method, params) {
        sent.push({ method, params });
        if (method === "Page.addScriptToEvaluateOnNewDocument") {
          return new Promise((resolve) => (releaseScript = resolve));
        }
        return Promise.resolve({});
      },
      on() {
        return () => {};
      },
      closed: new Promise(() => {}),
      close() {},
    };
    const view = new TabView({ cdp, session: "S", targetId: "T", now: () => 0 });
    const stop = mode === "passkey" ? view.watchPasskey(() => {}) : view.watchClipboard(() => {});
    // Advance until Page.addScriptToEvaluateOnNewDocument is in flight.
    await new Promise<void>((r) => setImmediate(r));
    assert.ok(sent.some((s) => s.method === "Page.addScriptToEvaluateOnNewDocument"));

    // Stop BEFORE addScriptToEvaluateOnNewDocument resolves.
    stop();
    releaseScript({ identifier: `${mode}-script-99` });
    await new Promise<void>((r) => setImmediate(r));

    const removedScripts = sent.filter((s) => s.method === "Page.removeScriptToEvaluateOnNewDocument");
    assert.equal(removedScripts.length, 1, `${mode}: orphan script must be removed after late resolve`);
    assert.equal(removedScripts[0]!.params.identifier, `${mode}-script-99`);
    assert.ok(sent.some((s) => s.method === "Runtime.removeBinding"), `${mode}: binding must be removed`);
    assert.equal(sent.filter((s) => s.method === "Runtime.evaluate" && !String(s.params?.expression ?? "").includes("false")).length, 0, `${mode}: must not evaluate hook after stop`);
    view.close();
  }
});

test("watchPasskey and watchClipboard stay active when Runtime.evaluate is interrupted by navigation", async () => {
  for (const mode of ["passkey", "clipboard"] as const) {
    const sent: { method: string; params?: any }[] = [];
    const listeners = new Set<(e: CdpEvent) => void>();
    const cdp: Cdp = {
      send(method, params) {
        sent.push({ method, params });
        if (method === "Page.addScriptToEvaluateOnNewDocument") return Promise.resolve({ identifier: `${mode}-nav-1` });
        if (method === "Runtime.evaluate") return Promise.reject(new Error("Execution context was destroyed"));
        return Promise.resolve({});
      },
      on(f) {
        listeners.add(f);
        return () => listeners.delete(f);
      },
      closed: new Promise(() => {}),
      close() {},
    };
    const view = new TabView({ cdp, session: "S", targetId: "T", now: () => 0 });
    const stop = mode === "passkey" ? view.watchPasskey(() => {}) : view.watchClipboard(() => {});
    await new Promise<void>((r) => setImmediate(r));

    assert.equal(sent.some((s) => s.method === "Runtime.removeBinding"), false, `${mode}: navigation error in evaluate must not remove binding`);
    assert.equal(sent.some((s) => s.method === "Page.removeScriptToEvaluateOnNewDocument"), false, `${mode}: navigation error in evaluate must keep new-document script`);

    for (const f of listeners) f({ sessionId: "S", method: "Page.frameNavigated", params: { frame: { id: "main", url: "https://example.org/next" } } });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(sent.filter((s) => s.method === "Runtime.addBinding").length, 2, `${mode}: watcher remains active and re-adds binding on navigation`);

    stop();
    await new Promise<void>((r) => setImmediate(r));
    if (mode === "passkey") {
      assert.ok(
        sent.some((s) => s.method === "Runtime.evaluate" && String(s.params?.expression ?? "").includes("__stillfailPasskeyWatch") && String(s.params?.expression ?? "").includes("false")),
        "watchPasskey stop() still unregisters page owner when addScriptToEvaluateOnNewDocument succeeded despite failed initial Runtime.evaluate",
      );
    }
    view.close();
  }
});

test("watchPasskey and watchClipboard fully stop and clean up when addScriptToEvaluateOnNewDocument fails", async () => {
  for (const mode of ["passkey", "clipboard"] as const) {
    const sent: { method: string; params?: any }[] = [];
    const listeners = new Set<(e: CdpEvent) => void>();
    const cdp: Cdp = {
      send(method, params) {
        sent.push({ method, params });
        if (method === "Page.addScriptToEvaluateOnNewDocument") return Promise.reject(new Error("CDP target error"));
        return Promise.resolve({});
      },
      on(f) {
        listeners.add(f);
        return () => listeners.delete(f);
      },
      closed: new Promise(() => {}),
      close() {},
    };
    const view = new TabView({ cdp, session: "S", targetId: "T", now: () => 0 });
    const stop = mode === "passkey" ? view.watchPasskey(() => {}) : view.watchClipboard(() => {});
    await new Promise<void>((r) => setImmediate(r));

    assert.equal(sent.filter((s) => s.method === "Runtime.removeBinding").length, 1, `${mode}: binding installed before failure must be removed`);
    const countBeforeNav = sent.length;
    for (const f of listeners) f({ sessionId: "S", method: "Page.frameNavigated", params: { frame: { id: "main", url: "https://example.org/next" } } });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(sent.length, countBeforeNav, `${mode}: unsubscribed listener must emit zero commands on later navigation`);

    stop();
    view.close();
  }
});

test("stopped watchClipboard A never removes newer watchClipboard B's binding when A's Page.enable resolves late", async () => {
  const sent: { method: string; params?: any }[] = [];
  let enableCalls = 0;
  let releaseEnableA!: () => void;
  const cdp: Cdp = {
    send(method, params) {
      sent.push({ method, params });
      if (method === "Page.enable") {
        enableCalls++;
        if (enableCalls === 1) return new Promise<Record<string, never>>((resolve) => (releaseEnableA = () => resolve({})));
      }
      if (method === "Page.addScriptToEvaluateOnNewDocument") return Promise.resolve({ identifier: "clip-b-1" });
      return Promise.resolve({});
    },
    on() {
      return () => {};
    },
    closed: new Promise(() => {}),
    close() {},
  };
  const view = new TabView({ cdp, session: "S", targetId: "T", now: () => 0 });
  const stopA = view.watchClipboard(() => {});
  // A is still waiting on Page.enable when stopped.
  stopA();
  // B starts and completes setup.
  const stopB = view.watchClipboard(() => {});
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(sent.filter((s) => s.method === "Runtime.addBinding").length, 1, "B installed COPY_BINDING");

  // A's Page.enable now resolves late: A must NOT emit Runtime.removeBinding or touch B's binding.
  releaseEnableA();
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(sent.filter((s) => s.method === "Runtime.removeBinding").length, 0, "stale A must not remove B's binding");

  stopB();
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(sent.filter((s) => s.method === "Runtime.removeBinding").length, 1, "stopping B removes B's own binding once");
  view.close();
});

test("watchClipboard stopped while Runtime.addBinding is in flight removes orphan binding once it resolves with no replacement", async () => {
  const sent: { method: string; params?: any }[] = [];
  let releaseAddBinding!: () => void;
  const cdp: Cdp = {
    send(method, params) {
      sent.push({ method, params });
      if (method === "Runtime.addBinding") return new Promise<Record<string, never>>((resolve) => (releaseAddBinding = () => resolve({})));
      return Promise.resolve({});
    },
    on() {
      return () => {};
    },
    closed: new Promise(() => {}),
    close() {},
  };
  const view = new TabView({ cdp, session: "S", targetId: "T", now: () => 0 });
  const stop = view.watchClipboard(() => {});
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(sent.filter((s) => s.method === "Runtime.addBinding").length, 1);

  // Stop while addBinding is still in flight and no replacement watcher attaches.
  stop();
  assert.equal(sent.filter((s) => s.method === "Runtime.removeBinding").length, 0);

  releaseAddBinding();
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(sent.filter((s) => s.method === "Runtime.removeBinding").length, 1, "orphan COPY_BINDING must be removed when addBinding resolves late");
  view.close();
});

test("watchClipboard and watchPasskey remove binding installed via early Page.frameNavigated while Page.enable was pending", async () => {
  for (const mode of ["passkey", "clipboard"] as const) {
    const sent: { method: string; params?: any }[] = [];
    const listeners = new Set<(e: CdpEvent) => void>();
    let releaseEnable!: () => void;
    const cdp: Cdp = {
      send(method, params) {
        sent.push({ method, params });
        if (method === "Page.enable") return new Promise<Record<string, never>>((resolve) => (releaseEnable = () => resolve({})));
        return Promise.resolve({});
      },
      on(f) {
        listeners.add(f);
        return () => listeners.delete(f);
      },
      closed: new Promise(() => {}),
      close() {},
    };
    const view = new TabView({ cdp, session: "S", targetId: "T", now: () => 0 });
    const stop = mode === "passkey" ? view.watchPasskey(() => {}) : view.watchClipboard(() => {});
    // Trigger top-frame navigation while Page.enable is still pending -> addBinding succeeds early.
    for (const f of listeners) f({ sessionId: "S", method: "Page.frameNavigated", params: { frame: { id: "main", url: "https://example.org/early" } } });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(sent.filter((s) => s.method === "Runtime.addBinding").length, 1, `${mode}: early navigation installed binding`);

    stop();
    releaseEnable();
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(sent.filter((s) => s.method === "Runtime.removeBinding").length, 1, `${mode}: stop() must remove early-installed binding`);
    view.close();
  }
});
