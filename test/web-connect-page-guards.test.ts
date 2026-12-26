import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

type Ts = typeof import("typescript");
const ts = createRequire(import.meta.url)("typescript") as Ts;

type VNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };

interface MountOptions {
  search: string;
  takeSignedIn?: () => Promise<void>;
  accounts?: () => Promise<unknown>;
  call?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  subscribe?: (
    topic: unknown,
    onValue: (value: unknown) => void,
    onError: (err: unknown) => void,
    onReset?: () => void,
  ) => () => void;
  coreThrows?: () => Error;
  nullBody?: boolean;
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

function walkNodes(root: unknown, visit: (node: VNode) => void): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const cur = stack.shift();
    if (!cur || typeof cur !== "object") continue;
    if (Array.isArray(cur)) {
      stack.unshift(...cur);
      continue;
    }
    const n = cur as VNode;
    visit(n);
    if (typeof n.type === "function") {
      const fn = n.type as (props: Record<string, unknown>) => unknown;
      stack.unshift(fn({ ...n.props, children: n.children }));
      continue;
    }
    if (n.props.actions !== undefined) stack.unshift(n.props.actions);
    if (Array.isArray(n.children)) stack.unshift(...n.children);
  }
}

let cachedTranspiled: string | null = null;
function transpiledConnect(): string {
  if (cachedTranspiled !== null) return cachedTranspiled;
  const source = readFileSync(new URL("../web/src/pages/connect.tsx", import.meta.url), "utf8");
  cachedTranspiled = ts.transpileModule(source, {
    fileName: "web/src/pages/connect.tsx",
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      jsxFactory: "__h",
      jsxFragmentFactory: "__Fragment",
      esModuleInterop: true,
    },
  }).outputText;
  return cachedTranspiled;
}

function mountConnect(opts: MountOptions) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const unhandled: unknown[] = [];
  const submittedForms: { action: string; fields: Record<string, string> }[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);

  let mountedComponent: (() => unknown) | null = null;
  let lastTree: unknown = null;
  const states: unknown[] = [];
  const memos: { value: unknown; deps: unknown[] | undefined }[] = [];
  const refs: { current: unknown }[] = [];
  const effects: { deps: unknown[] | undefined; cleanup: (() => void) | undefined }[] = [];
  let hookIdx = 0;
  let memoIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;
  let pendingEffects: { idx: number; fn: () => void | (() => void); deps: unknown[] | undefined }[] = [];
  let unmounted = false;
  let subOnValue: ((value: unknown) => void) | null = null;

  const h = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
    type,
    props: props ?? {},
    children: flatten(children),
  });
  const Fragment = ({ children }: { children?: unknown }) => children;

  function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    return next.some((v, i) => !Object.is(v, prev[i]));
  }

  function renderNow(): void {
    if (!mountedComponent || unmounted) return;
    hookIdx = 0;
    memoIdx = 0;
    refIdx = 0;
    effectIdx = 0;
    pendingEffects = [];
    lastTree = mountedComponent();
    const toRun = pendingEffects;
    pendingEffects = [];
    for (const eff of toRun) {
      const prev = effects[eff.idx];
      if (!prev || depsChanged(prev.deps, eff.deps)) {
        prev?.cleanup?.();
        const cleanup = eff.fn();
        effects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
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
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refIdx++;
      if (idx >= refs.length) refs.push({ current: initial });
      return refs[idx] as { current: T };
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]): void {
      const idx = effectIdx++;
      pendingEffects.push({ idx, fn, deps });
    },
  };

  const render = (vnode: VNode, _root: unknown) => {
    const inner = vnode.children[0] as VNode;
    mountedComponent = inner.type as () => unknown;
    renderNow();
  };

  const coreStub = {
    subscribe(
      topic: unknown,
      onValue: (value: unknown) => void,
      onError: (err: unknown) => void,
      onReset?: () => void,
    ) {
      subOnValue = onValue;
      if (opts.subscribe) return opts.subscribe(topic, onValue, onError, onReset);
      return () => {};
    },
    call(method: string, params: Record<string, unknown>) {
      calls.push({ method, params });
      if (!opts.call) return Promise.reject(new Error(`unexpected call(${method})`));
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
    if (spec === "@stillfail/ui/button.tsx") return { Button: "Button", ButtonLink: "ButtonLink" };
    if (spec === "@stillfail/ui/fields.tsx") return { ErrorLine: "ErrorLine", RadioChoices: "RadioChoices", TextInput: "TextInput" };
    if (spec === "@stillfail/ui/parts.tsx") return { Field: "Field" };
    if (spec === "@stillfail/ui/standPage.tsx") return { StandActions: "StandActions", StandPage: "StandPage" };
    if (spec === "./connect.css.ts") return { form: "form", note: "note", metaParts: "metaParts" };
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
    if (spec.endsWith(".json")) return { default: {} };
    throw new Error(`Unexpected require(${spec})`);
  };

  const createdForms: { action: string; fields: Record<string, string>; submit(): void }[] = [];
  const body = {
    append(node: unknown) {
      void node;
    },
  };
  const doc = {
    body: opts.nullBody ? null : body,
    documentElement: opts.nullBody ? null : body,
    createElement(tag: string) {
      if (tag === "form") {
        const inputs: { name: string; value: string }[] = [];
        const form = {
          method: "",
          action: "",
          append(el: { name: string; value: string }) {
            inputs.push(el);
          },
          submit() {
            const fields: Record<string, string> = {};
            for (const inp of inputs) fields[inp.name] = inp.value;
            submittedForms.push({ action: form.action, fields });
          },
        };
        createdForms.push({ action: "", fields: {}, submit: form.submit });
        return form;
      }
      return { type: "", name: "", value: "" };
    },
  };

  const exportsObj: Record<string, unknown> = {};
  const runModule = new Function("exports", "require", "__h", "__Fragment", "location", "document", transpiledConnect());
  runModule(exportsObj, mockRequire, h, Fragment, { search: opts.search }, doc);

  const show = exportsObj.show as (root: { replaceChildren(): void }) => void;
  show({ replaceChildren() {} });

  function findAll(type: string): VNode[] {
    const out: VNode[] = [];
    walkNodes(lastTree, (n) => {
      if (n.type === type) out.push(n);
    });
    return out;
  }

  return {
    calls,
    unhandled,
    submittedForms,
    standPage(): { title: string; lead: string; actionHref: string | null } {
      const sp = findAll("StandPage")[0];
      assert.ok(sp, "StandPage was not rendered");
      const link = findAll("ButtonLink")[0];
      return {
        title: String(sp.props.title ?? ""),
        lead: String(sp.props.lead ?? ""),
        actionHref: link ? String(link.props.href ?? "") : null,
      };
    },
    errorLines(): string[] {
      return findAll("ErrorLine").map((n) => textOf(n.children));
    },
    radioChoices(): VNode | undefined {
      return findAll("RadioChoices")[0];
    },
    submitButton(): VNode | undefined {
      return findAll("Button").find((b) => b.props.type === "submit");
    },
    cancelButton(): VNode | undefined {
      return findAll("Button").find((b) => b.props.type !== "submit");
    },
    form(): VNode | undefined {
      return findAll("form")[0];
    },
    emitWorkspaces(value: unknown) {
      assert.ok(subOnValue, "workspaces subscriber not registered");
      subOnValue(value);
    },
    async flush() {
      for (let i = 0; i < 4; i++) {
        await Promise.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      for (const eff of effects) eff?.cleanup?.();
      process.off("unhandledRejection", onUnhandled);
    },
  };
}

const VALID_SEARCH = "?return=https%3A%2F%2Fconsole.example.com%2Fconnect&state=st1&name=Box";
const VALID_PROVISION = `${VALID_SEARCH}&mode=provision`;

test("load failures from takeSignedIn, accounts, non-array accounts, and subscribe do not hang or reject unhandled", async () => {
  // 1. takeSignedIn rejects in non-provision mode -> error page, no unhandled rejection.
  const p1 = mountConnect({
    search: VALID_SEARCH,
    takeSignedIn: async () => { throw new Error("migrate boom"); },
  });
  try {
    await p1.flush();
    assert.deepEqual(p1.unhandled, []);
    const view = p1.standPage();
    assert.notEqual(view.title, "web-pages.cloud.connect.reading");
    assert.match(view.lead, /migrate boom/);
    assert.equal(view.actionHref, "/");
  } finally {
    p1.unmount();
  }

  // 2. accounts rejects with null-prototype object in provision mode -> no unhandled rejection, shows error page.
  const nullProto = Object.create(null) as Record<string, unknown>;
  const p2 = mountConnect({
    search: VALID_PROVISION,
    accounts: async () => { throw nullProto; },
  });
  try {
    await p2.flush();
    assert.deepEqual(p2.unhandled, []);
    const view = p2.standPage();
    assert.notEqual(view.title, "web-pages.cloud.connect.reading");
    assert.equal(view.actionHref, "/");
  } finally {
    p2.unmount();
  }

  // 3. accounts returns non-array -> cleanly prompts sign-in.
  const p3 = mountConnect({
    search: VALID_SEARCH,
    accounts: async () => null,
  });
  try {
    await p3.flush();
    assert.deepEqual(p3.unhandled, []);
    assert.equal(p3.standPage().actionHref, "/login?return_to=here");
  } finally {
    p3.unmount();
  }

  // 4. core().subscribe throws synchronously -> shows error page cleanly instead of crashing.
  const p4 = mountConnect({
    search: VALID_SEARCH,
    coreThrows: () => new Error("worker unavailable"),
  });
  try {
    await p4.flush();
    assert.deepEqual(p4.unhandled, []);
    const view = p4.standPage();
    assert.notEqual(view.title, "web-pages.cloud.connect.reading");
    assert.match(view.lead, /worker unavailable/);
  } finally {
    p4.unmount();
  }
});

test("join and orgChoices format string, code-only, null, and null-prototype rejections without unhandled errors", async () => {
  const nullProto = Object.create(null) as Record<string, unknown>;
  const rejections: { label: string; err: unknown; match: RegExp }[] = [
    { label: "string", err: "workspace locked", match: /workspace locked/ },
    { label: "code-only", err: { code: "forbidden" }, match: /forbidden/ },
    { label: "null", err: null, match: /web-pages\.cloud\.connect\.failed/ },
    { label: "null-proto", err: nullProto, match: /web-pages\.cloud\.connect\.failed/ },
  ];

  for (const r of rejections) {
    const p = mountConnect({
      search: VALID_SEARCH,
      call: async () => { throw r.err; },
    });
    try {
      await p.flush();
      p.emitWorkspaces([{ account: { sub: "sub-1", email: "lin@example.com" }, loaded: true, workspaces: [{ id: "ws1", name: "Studio", role: "owner" }] }]);
      const form = p.form();
      assert.ok(form, "expected form");
      const onSubmit = form.props.onSubmit as (e: { preventDefault(): void }) => Promise<void>;
      await onSubmit({ preventDefault() {} });
      await p.flush();
      assert.deepEqual(p.unhandled, [], "no unhandled rejection on join failure");
      const errs = p.errorLines();
      assert.equal(errs.length, 1, `expected ErrorLine for ${r.label}`);
      assert.match(errs[0]!, r.match);
    } finally {
      p.unmount();
    }
  }

  // orgChoices rejecting with null-prototype must not throw inside catch.
  const pOrg = mountConnect({
    search: VALID_PROVISION,
    call: async () => { throw nullProto; },
  });
  try {
    await pOrg.flush();
    assert.deepEqual(pOrg.unhandled, []);
    assert.notEqual(pOrg.standPage().title, "web-pages.cloud.connect.reading");
  } finally {
    pOrg.unmount();
  }
});

test("managedOf and orgChoices ignore null or malformed entries without throwing", async () => {
  const p = mountConnect({
    search: VALID_PROVISION,
    call: async () => ({
      targets: [
        null,
        { org: "", org_name: "Blank", mode: "agent", workspace: null, workspace_name: null, pool: null, pool_name: null },
        { org: "acme", org_name: "Acme", mode: "agent", workspace: "ws2", workspace_name: "Ops", pool: null, pool_name: null },
      ],
    }),
  });
  try {
    await p.flush();
    assert.doesNotThrow(() => {
      p.emitWorkspaces([
        null,
        {
          account: { sub: "sub-1", email: "lin@example.com" },
          loaded: true,
          workspaces: [
            null,
            { id: "", name: "Blank", role: "owner" },
            { id: "ws1", name: "Studio", role: "owner", org: "not-an-object" },
          ],
        },
      ]);
    });
    const radios = p.radioChoices();
    assert.ok(radios, "expected RadioChoices rendered");
    const options = radios.props.options as { value: string; label: string }[];
    assert.equal(options.length, 2);
    assert.deepEqual(p.unhandled, []);
  } finally {
    p.unmount();
  }
});

test("stale selection after workspace removal disables submit button in non-provision mode", async () => {
  const p = mountConnect({ search: VALID_SEARCH });
  try {
    await p.flush();
    p.emitWorkspaces([{
      account: { sub: "sub-1", email: "lin@example.com" },
      loaded: true,
      workspaces: [
        { id: "ws1", name: "One", role: "owner" },
        { id: "ws2", name: "Two", role: "owner" },
      ],
    }]);
    const onChange = p.radioChoices()!.props.onChange as (v: string) => void;
    onChange("ws1");
    assert.equal(p.submitButton()!.props.disabled, false);

    // Workspace ws1 is removed; ws2 and ws3 remain.
    p.emitWorkspaces([{
      account: { sub: "sub-1", email: "lin@example.com" },
      loaded: true,
      workspaces: [
        { id: "ws2", name: "Two", role: "owner" },
        { id: "ws3", name: "Three", role: "owner" },
      ],
    }]);
    assert.equal(p.submitButton()!.props.disabled, true, "submit must be disabled when selected workspace disappeared");
  } finally {
    p.unmount();
  }
});

test("blank or malformed return URL or blank state renders refused without calling takeSignedIn", async () => {
  for (const search of [
    "?return=%20%20&state=st1",
    "?return=not-a-url&state=st1",
    "?return=https%3A%2F%2Fconsole.example.com%2Fconnect&state=%20%20",
    "?return=ftp%3A%2F%2Fconsole.example.com%2Fconnect&state=st1",
  ]) {
    let called = false;
    const p = mountConnect({
      search,
      takeSignedIn: async () => { called = true; },
    });
    try {
      await p.flush();
      assert.equal(called, false, `takeSignedIn must not run for ${search}`);
      assert.equal(p.standPage().title, "web-pages.cloud.connect.refused", search);
    } finally {
      p.unmount();
    }
  }
});

test("late join settlement after unmount does not postBack and cancel tolerates null document.body", async () => {
  const gate = deferred<{ command: string }>();
  const p = mountConnect({
    search: VALID_SEARCH,
    call: () => gate.promise,
  });
  try {
    await p.flush();
    p.emitWorkspaces([{
      account: { sub: "sub-1", email: "lin@example.com" },
      loaded: true,
      workspaces: [{ id: "ws1", name: "Studio", role: "owner" }],
    }]);
    const onSubmit = p.form()!.props.onSubmit as (e: { preventDefault(): void }) => Promise<void>;
    const pending = onSubmit({ preventDefault() {} });
    p.unmount();
    gate.resolve({ command: "join-1" });
    await pending;
    assert.deepEqual(p.submittedForms, [], "unmounted page must not submit form_post");
    assert.deepEqual(p.unhandled, []);
  } finally {
    p.unmount();
  }

  const pNullBody = mountConnect({
    search: VALID_SEARCH,
    nullBody: true,
  });
  try {
    await pNullBody.flush();
    pNullBody.emitWorkspaces([{
      account: { sub: "sub-1", email: "lin@example.com" },
      loaded: true,
      workspaces: [{ id: "ws1", name: "Studio", role: "owner" }],
    }]);
    const onCancel = pNullBody.cancelButton()!.props.onClick as () => void;
    assert.doesNotThrow(() => onCancel());
  } finally {
    pNullBody.unmount();
  }
});
