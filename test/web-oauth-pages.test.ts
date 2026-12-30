import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import * as oauthCallbacks from "../web/src/pages/oauth-callbacks.ts";

type Ts = typeof import("typescript");
const ts = createRequire(import.meta.url)("typescript") as Ts;

type VNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };

interface RenderedStandPage {
  title: string;
  lead: string;
  actionHref: string | null;
  actionLabel: string | null;
  actionLinks: { href: string; label: string }[];
}

interface MountOptions {
  search: string;
  takeSignedIn?: () => Promise<void>;
  accounts?: () => Promise<{ sub: string; email: string }[]>;
  call?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  coreThrows?: () => Error;
}

interface MountedPage {
  current(): RenderedStandPage;
  replaced: string[];
  calls: { method: string; params: Record<string, unknown> }[];
  unhandled: unknown[];
  flush(): Promise<void>;
  unmount(): void;
}

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flatten(input: unknown): unknown[] {
  if (Array.isArray(input)) return input.flatMap(flatten);
  return input === null || input === undefined || typeof input === "boolean" ? [] : [input];
}

function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object" && "children" in node) return textOf((node as VNode).children);
  return "";
}

function extractStandPage(vnode: unknown): RenderedStandPage {
  const stack: unknown[] = [vnode];
  while (stack.length > 0) {
    const cur = stack.shift();
    if (!cur || typeof cur !== "object") continue;
    if (Array.isArray(cur)) {
      stack.unshift(...cur);
      continue;
    }
    const n = cur as VNode;
    if (n.type === "StandPage") {
      const actions = flatten(n.props.actions);
      const links = actions.filter((a): a is VNode => Boolean(a && typeof a === "object" && (a as VNode).type === "ButtonLink"));
      const link = links[0];
      return {
        title: String(n.props.title ?? ""),
        lead: String(n.props.lead ?? ""),
        actionHref: link ? String(link.props.href ?? "") : null,
        actionLabel: link ? textOf(link.children) : null,
        actionLinks: links.map((item) => ({ href: String(item.props.href ?? ""), label: textOf(item.children) })),
      };
    }
    if (typeof n.type === "function") {
      const fn = n.type as (props: Record<string, unknown>) => unknown;
      stack.unshift(fn({ ...n.props, children: n.children }));
      continue;
    }
    if (Array.isArray(n.children)) stack.unshift(...n.children);
  }
  throw new Error("StandPage was not rendered");
}

const transpiledCache = new Map<string, string>();
function loadTranspiled(relPath: string): string {
  let code = transpiledCache.get(relPath);
  if (code !== undefined) return code;
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  code = ts.transpileModule(source, {
    fileName: relPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      jsxFactory: "__h",
      jsxFragmentFactory: "__Fragment",
      esModuleInterop: true,
    },
  }).outputText;
  transpiledCache.set(relPath, code);
  return code;
}

function mountOAuthPage(pageFile: "l4es.tsx" | "slack.tsx" | "vault-oauth.tsx" | "sso.tsx", opts: MountOptions): MountedPage {
  const replaced: string[] = [];
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);

  let mountedComponent: (() => unknown) | null = null;
  let lastTree: unknown = null;
  const states: unknown[] = [];
  const memos: { value: unknown; deps: unknown[] | undefined }[] = [];
  let hookIdx = 0;
  let memoIdx = 0;
  let pendingEffects: (() => void | (() => void))[] = [];
  const cleanups: (() => void)[] = [];
  let effectRan = false;
  let unmounted = false;

  const h = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
    type,
    props: props ?? {},
    children: flatten(children),
  });
  const Fragment = ({ children }: { children?: unknown }) => children;

  function renderNow(): void {
    if (!mountedComponent || unmounted) return;
    hookIdx = 0;
    memoIdx = 0;
    pendingEffects = [];
    lastTree = mountedComponent();
    if (!effectRan) {
      effectRan = true;
      for (const eff of pendingEffects) {
        const cleanup = eff();
        if (typeof cleanup === "function") cleanups.push(cleanup);
      }
    }
  }

  const hooks = {
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = hookIdx++;
      if (idx >= states.length) {
        states.push(typeof initial === "function" ? (initial as () => T)() : initial);
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = states[idx] as T;
        const value = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        if (!Object.is(prev, value)) {
          states[idx] = value;
          renderNow();
        }
      };
      return [states[idx] as T, setState];
    },
    useMemo<T>(factory: () => T, deps?: unknown[]): T {
      const idx = memoIdx++;
      const prev = memos[idx];
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]))) {
        const value = factory();
        memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useEffect(fn: () => void | (() => void), _deps?: unknown[]): void {
      pendingEffects.push(fn);
    },
  };

  const render = (vnode: VNode, _root: unknown) => {
    // Unwrap <I18nRoot><PageComponent /></I18nRoot>
    const inner = vnode.children[0] as VNode;
    assert.equal(typeof inner.type, "function", "expected page component inside I18nRoot");
    mountedComponent = inner.type as () => unknown;
    renderNow();
  };

  const coreStub = {
    call: (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (!opts.call) return Promise.reject(new Error(`unexpected core.call(${method})`));
      return opts.call(method, params);
    },
  };

  const mockRequire = (spec: string): unknown => {
    if (spec === "preact") return { render };
    if (spec === "preact/hooks") return hooks;
    if (spec === "@stillfail/ui/i18n.ts") {
      return {
        addWords() {},
        I18nRoot: ({ children }: { children?: unknown }) => children,
        t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
      };
    }
    if (spec === "@stillfail/ui/button.tsx") return { ButtonLink: "ButtonLink" };
    if (spec === "@stillfail/ui/standPage.tsx") return { StandPage: "StandPage" };
    if (spec === "../core/react.ts") {
      return {
        core: () => {
          if (opts.coreThrows) throw opts.coreThrows();
          return coreStub;
        },
      };
    }
    if (spec === "../channel.ts") return { NAME: "still.fail" };
    if (spec === "./core.ts") {
      return {
        takeSignedIn: opts.takeSignedIn ?? (async () => {}),
        accounts: opts.accounts ?? (async () => [{ sub: "sub-1", email: "lin@example.com" }]),
        signInHere: () => "/login?return_to=here",
      };
    }
    if (spec === "./oauth-callbacks.ts") return oauthCallbacks;
    if (spec.endsWith(".json")) return { default: {} };
    throw new Error(`Unexpected require(${spec}) from ${pageFile}`);
  };

  const mockLocation = {
    search: opts.search,
    replace(url: string) {
      replaced.push(url);
    },
  };

  const exportsObj: Record<string, unknown> = {};
  const code = loadTranspiled(`../web/src/pages/${pageFile}`);
  const runModule = new Function("exports", "require", "__h", "__Fragment", "location", code);
  runModule(exportsObj, mockRequire, h, Fragment, mockLocation);

  const show = exportsObj.show as (root: { replaceChildren(): void }) => void;
  show({ replaceChildren() {} });

  return {
    current: () => extractStandPage(lastTree),
    replaced,
    calls,
    unhandled,
    async flush() {
      for (let i = 0; i < 4; i++) {
        await Promise.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      for (const cleanup of cleanups) cleanup();
      process.off("unhandledRejection", onUnhandled);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. web/src/pages/l4es.tsx
// ---------------------------------------------------------------------------

test("l4es.tsx: missing code without error shows failure state instead of hanging on finishing", async () => {
  for (const search of ["", "?workspace=ws1&state=st1", "?error="]) {
    let called = false;
    const page = mountOAuthPage("l4es.tsx", {
      search,
      takeSignedIn: async () => { called = true; },
    });
    try {
      await page.flush();
      assert.equal(called, false, `takeSignedIn must not run for ${JSON.stringify(search)}`);
      const view = page.current();
      assert.equal(view.title, "web-pages.cloud.l4esConnected.failed", `search=${JSON.stringify(search)}`);
      assert.equal(view.lead, 'web-pages.cloud.l4esConnected.l4es_refused:{"name":"still.fail"}');
      assert.equal(view.actionHref, "/");
      assert.deepEqual(page.unhandled, []);
    } finally {
      page.unmount();
    }
  }
});

test("l4es.tsx: explicit error param shows matching refusal without running core", async () => {
  let called = false;
  const page = mountOAuthPage("l4es.tsx", {
    search: "?workspace=ws1&state=st1&error=l4es_denied",
    takeSignedIn: async () => { called = true; },
  });
  try {
    await page.flush();
    assert.equal(called, false);
    const view = page.current();
    assert.equal(view.title, "web-pages.cloud.l4esConnected.failed");
    assert.equal(view.lead, 'web-pages.cloud.l4esConnected.l4es_denied:{"name":"still.fail"}');
    assert.equal(view.actionHref, "/");
    assert.deepEqual(page.unhandled, []);
  } finally {
    page.unmount();
  }
});

test("l4es.tsx: async rejections from takeSignedIn, accounts, or core resolve to failed state with no unhandled rejection", async () => {
  const scenarios: { name: string; opts: Omit<MountOptions, "search"> }[] = [
    { name: "takeSignedIn rejects", opts: { takeSignedIn: async () => { throw new Error("migrate failed"); } } },
    { name: "accounts rejects", opts: { accounts: async () => { throw new Error("accounts unavailable"); } } },
    { name: "core throws synchronously", opts: { coreThrows: () => new Error("worker unavailable") } },
    { name: "core.call rejects with null", opts: { call: async () => { throw null; } } },
  ];
  for (const s of scenarios) {
    const page = mountOAuthPage("l4es.tsx", {
      search: "?workspace=ws1&state=st1&code=code1",
      ...s.opts,
    });
    try {
      await page.flush();
      const view = page.current();
      assert.equal(view.title, "web-pages.cloud.l4esConnected.failed", s.name);
      assert.equal(view.lead, 'web-pages.cloud.l4esConnected.l4es_unavailable:{"name":"still.fail"}', s.name);
      assert.equal(view.actionHref, "/", s.name);
      assert.deepEqual(page.unhandled, [], `${s.name}: no unhandled rejection`);
    } finally {
      page.unmount();
    }
  }
});

test("l4es.tsx: valid callback shows finishing while pending, supports multi-account fallback, and renders connected", async () => {
  const gate = deferred<void>();
  let attempt = 0;
  const page = mountOAuthPage("l4es.tsx", {
    search: "?workspace=ws1&state=st1&code=code1&iss=https%3A%2F%2Fl4es.example",
    takeSignedIn: () => gate.promise,
    accounts: async () => [
      { sub: "sub-other", email: "other@example.com" },
      { sub: "sub-owner", email: "owner@example.com" },
    ],
    call: async (_method, params) => {
      attempt++;
      if (params.account === "sub-other") throw Object.assign(new Error("nope"), { code: "forbidden" });
      return { ok: true };
    },
  });
  try {
    assert.equal(page.current().title, "web-pages.cloud.l4esConnected.finishing");
    gate.resolve();
    await page.flush();
    assert.equal(attempt, 2);
    assert.deepEqual(page.calls[1], {
      method: "workspace.finishL4es",
      params: { account: "sub-owner", workspace: "ws1", code: "code1", state: "st1", iss: "https://l4es.example" },
    });
    const view = page.current();
    assert.equal(view.title, "web-pages.cloud.l4esConnected.done");
    assert.equal(view.actionHref, "/");
    assert.deepEqual(page.unhandled, []);
  } finally {
    page.unmount();
  }
});

test("l4es.tsx: signed-out browser prompts sign-in", async () => {
  const page = mountOAuthPage("l4es.tsx", {
    search: "?workspace=ws1&state=st1&code=code1",
    accounts: async () => [],
  });
  try {
    await page.flush();
    const view = page.current();
    assert.equal(view.title, 'web-pages.cloud.slackInstalled.signIn:{"name":"still.fail"}');
    assert.equal(view.lead, 'web-pages.cloud.l4esConnected.signInBody:{"name":"still.fail"}');
    assert.equal(view.actionHref, "/login?return_to=here");
    assert.deepEqual(page.unhandled, []);
  } finally {
    page.unmount();
  }
});

// ---------------------------------------------------------------------------
// 2. web/src/pages/slack.tsx
// ---------------------------------------------------------------------------

test("slack.tsx: missing state, missing code, or error param all show notInstalled instead of hanging on handing", async () => {
  for (const search of ["", "?code=c1", "?code=c1&state=", "?state=ws1/st1~n1", "?error=access_denied&code=c1&state=ws1/st1~n1"]) {
    let called = false;
    const page = mountOAuthPage("slack.tsx", {
      search,
      takeSignedIn: async () => { called = true; },
    });
    try {
      await page.flush();
      assert.equal(called, false, `takeSignedIn must not run for ${JSON.stringify(search)}`);
      const view = page.current();
      assert.equal(view.title, "web-pages.cloud.slackInstalled.notInstalled", `search=${JSON.stringify(search)}`);
      assert.equal(view.lead, 'web-pages.cloud.slackInstalled.notInstalledBody:{"name":"still.fail"}');
      assert.equal(view.actionHref, "/");
      assert.deepEqual(page.unhandled, []);
    } finally {
      page.unmount();
    }
  }
});

test("slack.tsx: async rejections from takeSignedIn, accounts, core, or core.call show failed state with no unhandled rejection", async () => {
  const scenarios: { name: string; opts: Omit<MountOptions, "search">; expectedLead: string }[] = [
    { name: "takeSignedIn rejects", opts: { takeSignedIn: async () => { throw new Error("migrate boom"); } }, expectedLead: "migrate boom" },
    { name: "accounts rejects", opts: { accounts: async () => { throw new Error("accounts boom"); } }, expectedLead: "accounts boom" },
    { name: "core throws synchronously", opts: { coreThrows: () => new Error("core boot boom") }, expectedLead: "core boot boom" },
    { name: "core.call rejects with string", opts: { call: async () => { throw "slack refused"; } }, expectedLead: "slack refused" },
    { name: "core.call rejects with null", opts: { call: async () => { throw null; } }, expectedLead: "" },
  ];
  for (const s of scenarios) {
    const page = mountOAuthPage("slack.tsx", {
      search: "?code=c1&state=ws1/st1~nonce1",
      ...s.opts,
    });
    try {
      await page.flush();
      const view = page.current();
      assert.equal(view.title, "web-pages.cloud.slackInstalled.failed", s.name);
      assert.equal(view.lead, s.expectedLead, s.name);
      assert.equal(view.actionHref, "/", s.name);
      assert.deepEqual(page.unhandled, [], `${s.name}: no unhandled rejection`);
    } finally {
      page.unmount();
    }
  }
});

test("slack.tsx: valid station and hub callbacks preserve exact RPC params and states", async () => {
  const gate = deferred<void>();
  const stationPage = mountOAuthPage("slack.tsx", {
    search: "?code=c1&state=ws1/st1~nonce1",
    takeSignedIn: () => gate.promise,
    call: async () => ({ team: "Acme" }),
  });
  try {
    assert.equal(stationPage.current().title, "web-pages.cloud.slackInstalled.handing");
    gate.resolve();
    await stationPage.flush();
    assert.deepEqual(stationPage.calls, [{
      method: "slack.installed",
      params: { code: "c1", state: "ws1/st1~nonce1", station: "ws1/st1" },
    }]);
    assert.equal(stationPage.current().title, 'web-pages.cloud.slackInstalled.done:{"team":"Acme"}');
    assert.deepEqual(stationPage.unhandled, []);
  } finally {
    stationPage.unmount();
  }

  const hubPage = mountOAuthPage("slack.tsx", {
    search: "?code=c2&state=ws2/hub~nonce2",
    call: async () => ({ team: null }),
  });
  try {
    await hubPage.flush();
    assert.deepEqual(hubPage.calls, [{
      method: "slack.installed",
      params: { code: "c2", state: "ws2/hub~nonce2", workspace: "ws2" },
    }]);
    assert.equal(
      hubPage.current().title,
      'web-pages.cloud.slackInstalled.done:{"team":"web-pages.cloud.slackInstalled.workspace"}',
    );
    assert.deepEqual(hubPage.unhandled, []);
  } finally {
    hubPage.unmount();
  }

  const signedOutPage = mountOAuthPage("slack.tsx", {
    search: "?code=c3&state=ws1/st1~nonce3",
    accounts: async () => [],
  });
  try {
    await signedOutPage.flush();
    assert.equal(signedOutPage.current().actionHref, "/login?return_to=here");
    assert.deepEqual(signedOutPage.unhandled, []);
  } finally {
    signedOutPage.unmount();
  }
});

// ---------------------------------------------------------------------------
// 3. web/src/pages/vault-oauth.tsx
// ---------------------------------------------------------------------------

test("vault-oauth.tsx: invalid state or disallowed back target shows notOurs instead of hanging on adding", async () => {
  const disallowedStates = [
    "",
    "?state=not-valid-base64!!!",
    `?code=c1&state=${b64urlJson({ w: "ws1" })}`,
    `?code=c1&state=${b64urlJson({ w: "ws1", b: "https://evil.example/cb" })}`,
    `?code=c1&state=${b64urlJson({ w: "ws1", b: "javascript:alert(1)" })}`,
    `?code=c1&state=${b64urlJson({ w: "ws1", b: "unknown-scheme" })}`,
    `?code=c1&state=${b64urlJson({ w: "ws1", b: "" })}`,
  ];
  for (const search of disallowedStates) {
    let called = false;
    const page = mountOAuthPage("vault-oauth.tsx", {
      search,
      takeSignedIn: async () => { called = true; },
    });
    try {
      await page.flush();
      assert.equal(called, false, `takeSignedIn must not run for ${search}`);
      assert.deepEqual(page.replaced, [], `location.replace must not run for ${search}`);
      const view = page.current();
      assert.equal(view.title, "web-pages.cloud.vaultOauth.failed", `search=${search}`);
      assert.equal(view.lead, 'web-pages.cloud.vaultOauth.notOurs:{"name":"still.fail"}', `search=${search}`);
      assert.equal(view.actionHref, "/");
      assert.deepEqual(page.unhandled, []);
    } finally {
      page.unmount();
    }
  }
});

test("vault-oauth.tsx: async rejections from takeSignedIn, accounts, core, or core.call show failed state with no unhandled rejection", async () => {
  const search = `?code=c1&state=${b64urlJson({ n: "n1", w: "ws1", b: "web" })}`;
  const scenarios: { name: string; opts: Omit<MountOptions, "search">; expectedLead: string }[] = [
    { name: "takeSignedIn rejects", opts: { takeSignedIn: async () => { throw new Error("migrate boom"); } }, expectedLead: "migrate boom" },
    { name: "accounts rejects", opts: { accounts: async () => { throw new Error("accounts boom"); } }, expectedLead: "accounts boom" },
    { name: "core throws synchronously", opts: { coreThrows: () => new Error("core boot boom") }, expectedLead: "core boot boom" },
    { name: "core.call rejects with string", opts: { call: async () => { throw "token refused"; } }, expectedLead: "token refused" },
    { name: "core.call rejects with null", opts: { call: async () => { throw null; } }, expectedLead: "" },
  ];
  for (const s of scenarios) {
    const page = mountOAuthPage("vault-oauth.tsx", { search, ...s.opts });
    try {
      await page.flush();
      const view = page.current();
      assert.equal(view.title, "web-pages.cloud.vaultOauth.failed", s.name);
      assert.equal(view.lead, s.expectedLead, s.name);
      assert.equal(view.actionHref, "/", s.name);
      assert.deepEqual(page.unhandled, [], `${s.name}: no unhandled rejection`);
    } finally {
      page.unmount();
    }
  }
});

test("vault-oauth.tsx: valid ?done, loopback/app-scheme handoff, and b='web' flows keep exact behavior", async () => {
  // 1. ?done
  const donePage = mountOAuthPage("vault-oauth.tsx", { search: "?done" });
  try {
    await donePage.flush();
    assert.deepEqual(donePage.replaced, []);
    assert.equal(donePage.current().title, "web-pages.cloud.vaultOauth.added");
    assert.equal(donePage.current().lead, 'web-pages.cloud.vaultOauth.backInApp:{"name":"still.fail"}');
    assert.deepEqual(donePage.unhandled, []);
  } finally {
    donePage.unmount();
  }

  // 2. Valid loopback redirect
  const loopbackQuery = `code=c1&state=${b64urlJson({ n: "n1", w: "ws1", b: "http://127.0.0.1:4321/vault/back" })}`;
  const loopbackPage = mountOAuthPage("vault-oauth.tsx", { search: `?${loopbackQuery}` });
  try {
    await loopbackPage.flush();
    const expectedTo = `http://127.0.0.1:4321/vault/back?${loopbackQuery}`;
    assert.deepEqual(loopbackPage.replaced, [expectedTo]);
    assert.equal(loopbackPage.current().title, 'web-pages.cloud.vaultOauth.handing:{"name":"still.fail"}');
    assert.equal(loopbackPage.current().actionHref, expectedTo);
    assert.deepEqual(loopbackPage.unhandled, []);
  } finally {
    loopbackPage.unmount();
  }

  // 3. Valid app schemes
  for (const scheme of ["stillfail", "stillfail-beta", "monoid", "monoid-beta", "fail.still.beta", "build.monoid.dev"]) {
    const schemeQuery = `code=c2&state=${b64urlJson({ n: "n2", w: "ws1", b: scheme })}`;
    const schemePage = mountOAuthPage("vault-oauth.tsx", { search: `?${schemeQuery}` });
    try {
      await schemePage.flush();
      const expectedTo = `${scheme}://auth/vault?${schemeQuery}`;
      assert.deepEqual(schemePage.replaced, [expectedTo], scheme);
      assert.equal(schemePage.current().actionHref, expectedTo, scheme);
      assert.deepEqual(schemePage.unhandled, []);
    } finally {
      schemePage.unmount();
    }
  }

  // 4. Valid b="web" completion + pending state
  const webQuery = `code=c3&state=${b64urlJson({ n: "n3", w: "ws-web", b: "web" })}`;
  const gate = deferred<void>();
  const webPage = mountOAuthPage("vault-oauth.tsx", {
    search: `?${webQuery}`,
    takeSignedIn: () => gate.promise,
    call: async () => ({ name: "Slack (Lin)" }),
  });
  try {
    assert.equal(webPage.current().title, "web-pages.cloud.vaultOauth.adding");
    gate.resolve();
    await webPage.flush();
    assert.deepEqual(webPage.calls, [{
      method: "vault.oauthComplete",
      params: { workspace: "ws-web", query: webQuery },
    }]);
    assert.equal(webPage.current().title, "web-pages.cloud.vaultOauth.added");
    assert.equal(webPage.current().lead, 'web-pages.cloud.vaultOauth.addedBody:{"item":"Slack (Lin)","name":"still.fail"}');
    assert.equal(webPage.current().actionHref, "/");
    assert.deepEqual(webPage.unhandled, []);
  } finally {
    webPage.unmount();
  }

  // 5. Signed-out b="web"
  const signedOutPage = mountOAuthPage("vault-oauth.tsx", {
    search: `?${webQuery}`,
    accounts: async () => [],
  });
  try {
    await signedOutPage.flush();
    assert.equal(signedOutPage.current().actionHref, "/login?return_to=here");
    assert.deepEqual(signedOutPage.unhandled, []);
  } finally {
    signedOutPage.unmount();
  }
});

// ---------------------------------------------------------------------------
// 4. Pure helper edge cases & unmount safety
// ---------------------------------------------------------------------------

test("oauth-callbacks.ts: error extraction, multi-account short-circuit, and handedTo boundaries", async () => {
  assert.equal(oauthCallbacks.errorCode(Object.assign(new Error("Denied"), { code: "l4es_scope" })), "l4es_scope");
  assert.equal(oauthCallbacks.errorMessage(Object.assign(new Error(""), { code: "forbidden" })), "forbidden");
  assert.equal(oauthCallbacks.errorMessage(undefined), "");

  // Non-forbidden L4ES error stops immediately without trying remaining accounts.
  const tried: string[] = [];
  const res = await oauthCallbacks.finishL4es(
    { kind: "finish", workspace: "ws1", code: "c1", state: "s1", iss: null },
    {
      takeSignedIn: async () => {},
      accounts: async () => [
        { sub: "sub-1", email: "a@example.com" },
        { sub: "sub-2", email: "b@example.com" },
      ],
      call: async (_method, params) => {
        tried.push(String(params.account));
        throw Object.assign(new Error("missing scope"), { code: "l4es_scope" });
      },
    },
  );
  assert.deepEqual(tried, ["sub-1"]);
  assert.deepEqual(res, { error: "l4es_scope" });

  // Strict handedTo checks reject spoofed loopback URLs and malformed schemes.
  for (const bad of [
    "http://127.0.0.1:8080@evil.com/cb",
    "http://127.0.0.1:123456/cb",
    "http://127.0.0.1:8080?x=1",
    "https://127.0.0.1:8080/cb",
    "stillfail-123",
    "fail.still.",
    "web",
  ]) {
    assert.equal(oauthCallbacks.vaultOauthHandedTo(bad, "code=1"), null, bad);
  }
});

test("OAuth pages ignore late settlement after unmount without unhandled rejections", async () => {
  const l4esGate = deferred<void>();
  const l4esPage = mountOAuthPage("l4es.tsx", {
    search: "?workspace=ws1&state=s1&code=c1",
    takeSignedIn: () => l4esGate.promise,
  });
  l4esPage.unmount();
  l4esGate.reject(new Error("late failure"));
  await l4esPage.flush();
  assert.deepEqual(l4esPage.unhandled, []);

  const slackGate = deferred<void>();
  const slackPage = mountOAuthPage("slack.tsx", {
    search: "?code=c1&state=ws1/st1~n1",
    takeSignedIn: () => slackGate.promise,
  });
  slackPage.unmount();
  slackGate.reject(new Error("late failure"));
  await slackPage.flush();
  assert.deepEqual(slackPage.unhandled, []);

  const vaultGate = deferred<void>();
  const vaultPage = mountOAuthPage("vault-oauth.tsx", {
    search: `?code=c1&state=${b64urlJson({ n: "n1", w: "ws1", b: "web" })}`,
    takeSignedIn: () => vaultGate.promise,
  });
  vaultPage.unmount();
  vaultGate.reject(new Error("late failure"));
  await vaultPage.flush();
  assert.deepEqual(vaultPage.unhandled, []);

  const ssoGate = deferred<void>();
  const ssoPage = mountOAuthPage("sso.tsx", {
    search: "?org=org-acme&code=c1&state=s1",
    takeSignedIn: () => ssoGate.promise,
  });
  ssoPage.unmount();
  ssoGate.reject(new Error("late failure"));
  await ssoPage.flush();
  assert.deepEqual(ssoPage.unhandled, []);
});

// ---------------------------------------------------------------------------
// 5. Organization OIDC SSO callback page (`sso.tsx` & `oauth-callbacks.ts`)
// ---------------------------------------------------------------------------

test("planSsoCallback handles done, returned, error, missing params, and valid callback", () => {
  assert.deepEqual(oauthCallbacks.planSsoCallback("?done=1"), { kind: "done" });
  assert.deepEqual(oauthCallbacks.planSsoCallback("?returned=1"), { kind: "returned" });
  assert.deepEqual(oauthCallbacks.planSsoCallback("?error=sso_denied"), { kind: "error", error: "sso_denied" });
  assert.deepEqual(oauthCallbacks.planSsoCallback("?error=sso_refused"), { kind: "error", error: "sso_refused" });
  assert.deepEqual(oauthCallbacks.planSsoCallback(""), { kind: "error", error: "sso_unavailable" });
  assert.deepEqual(oauthCallbacks.planSsoCallback("?org=org-acme&code=c1"), { kind: "error", error: "sso_unavailable" });
  assert.deepEqual(oauthCallbacks.planSsoCallback("?org=org-acme&state=s1"), { kind: "error", error: "sso_unavailable" });
  assert.deepEqual(oauthCallbacks.planSsoCallback("?code=c1&state=s1"), { kind: "error", error: "sso_unavailable" });
  assert.deepEqual(oauthCallbacks.planSsoCallback("?org=org-acme&code=c1&state=s1"), {
    kind: "finish",
    org: "org-acme",
    code: "c1",
    state: "s1",
    iss: null,
  });
  assert.deepEqual(oauthCallbacks.planSsoCallback("?org=org-acme&code=c1&state=s1&iss=https%3A%2F%2Fidp.example"), {
    kind: "finish",
    org: "org-acme",
    code: "c1",
    state: "s1",
    iss: "https://idp.example",
  });
});

test("finishSso completes with iss, handles signedOut, retries forbidden/org_not_found, stops on terminal error, and catches throws", async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const res = await oauthCallbacks.finishSso(
    { kind: "finish", org: "org-acme", code: "c1", state: "s1", iss: "https://idp.example" },
    {
      takeSignedIn: async () => {},
      accounts: async () => [{ sub: "u-1", email: "lin@example.com" }],
      call: async (method, params) => {
        calls.push({ method, params });
        return { ok: true };
      },
    },
  );
  assert.equal(res, "done");
  assert.deepEqual(calls, [
    {
      method: "org.sso.finish",
      params: { account: "u-1", org: "org-acme", code: "c1", state: "s1", iss: "https://idp.example" },
    },
  ]);

  let called = false;
  const signedOut = await oauthCallbacks.finishSso(
    { kind: "finish", org: "org-acme", code: "c1", state: "s1", iss: null },
    {
      takeSignedIn: async () => {},
      accounts: async () => [],
      call: async () => {
        called = true;
        return {};
      },
    },
  );
  assert.equal(signedOut, "signedOut");
  assert.equal(called, false);

  const tried: string[] = [];
  const retried = await oauthCallbacks.finishSso(
    { kind: "finish", org: "org-acme", code: "c1", state: "s1", iss: null },
    {
      takeSignedIn: async () => {},
      accounts: async () => [
        { sub: "u-0", email: "stale@example.com" },
        { sub: "u-1", email: "one@example.com" },
        { sub: "u-2", email: "two@example.com" },
      ],
      call: async (_m, params) => {
        tried.push(String(params.account));
        if (params.account === "u-0") throw { code: "invalid_token", message: "expired" };
        if (params.account === "u-1") throw { code: "forbidden", message: "forbidden" };
        return { ok: true };
      },
    },
  );
  assert.equal(retried, "done");
  assert.deepEqual(tried, ["u-0", "u-1", "u-2"]);

  const triedTerminal: string[] = [];
  const terminal = await oauthCallbacks.finishSso(
    { kind: "finish", org: "org-acme", code: "c1", state: "s1", iss: null },
    {
      takeSignedIn: async () => {},
      accounts: async () => [
        { sub: "u-1", email: "one@example.com" },
        { sub: "u-2", email: "two@example.com" },
      ],
      call: async (_m, params) => {
        triedTerminal.push(String(params.account));
        throw { code: "sso_identity_mismatch", message: "mismatch" };
      },
    },
  );
  assert.deepEqual(terminal, { error: "sso_identity_mismatch" });
  assert.deepEqual(triedTerminal, ["u-1"]);

  const r1 = await oauthCallbacks.finishSso(
    { kind: "finish", org: "org-acme", code: "c1", state: "s1", iss: null },
    {
      takeSignedIn: async () => { throw { code: "offline", message: "offline" }; },
      accounts: async () => [],
      call: async () => ({}),
    },
  );
  assert.deepEqual(r1, { error: "offline" });

  const r2 = await oauthCallbacks.finishSso(
    { kind: "finish", org: "org-acme", code: "c1", state: "s1", iss: null },
    {
      takeSignedIn: async () => {},
      accounts: async () => { throw new Error("boom"); },
      call: async () => ({}),
    },
  );
  assert.deepEqual(r2, { error: "boom" });
});

test("sso.tsx distinguishes sso_refused from sso_denied, renders returned state, and sends signedOut users to /login?return_to=%2F", async () => {
  const refused = mountOAuthPage("sso.tsx", { search: "?error=sso_refused" });
  await refused.flush();
  assert.equal(refused.current().title, "web-pages.cloud.ssoComplete.failed");
  assert.equal(refused.current().lead, 'web-pages.cloud.ssoComplete.sso_unavailable:{"name":"still.fail"}');
  assert.equal(refused.current().actionHref, "/");
  refused.unmount();

  const returned = mountOAuthPage("sso.tsx", { search: "?returned=1" });
  await returned.flush();
  assert.equal(returned.current().title, "web-pages.cloud.ssoComplete.returned");
  assert.equal(returned.current().lead, 'web-pages.cloud.ssoComplete.returnedBody:{"name":"still.fail"}');
  returned.unmount();

  const signedOut = mountOAuthPage("sso.tsx", {
    search: "?org=org-acme&code=c1&state=s1",
    accounts: async () => [],
  });
  await signedOut.flush();
  assert.equal(signedOut.current().actionHref, "/login?return_to=%2F");
  signedOut.unmount();

  const expired = mountOAuthPage("sso.tsx", { search: "?error=sso_expired" });
  await expired.flush();
  assert.equal(expired.current().title, "web-pages.cloud.ssoComplete.failed");
  assert.equal(expired.current().lead, 'web-pages.cloud.ssoComplete.sso_expired:{"name":"still.fail"}');
  assert.deepEqual(expired.current().actionLinks, [
    { href: "/login", label: "web-pages.signIn.again" },
    { href: "/", label: 'web-pages.cloud.backTo:{"name":"still.fail"}' },
  ]);
  expired.unmount();
});
