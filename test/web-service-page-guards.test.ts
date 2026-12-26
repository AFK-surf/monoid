import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

type Ts = typeof import("typescript");
const ts = createRequire(import.meta.url)("typescript") as Ts;

type VNode = { type: unknown; key?: unknown; props: Record<string, unknown>; children: unknown[] };

interface TopicState {
  value: unknown;
  error: unknown;
  loading: boolean;
}

interface MountOptions {
  takeSignedIn?: () => Promise<void>;
  accounts?: () => Promise<unknown>;
  topic?: () => TopicState;
  cryptoObj?: { randomUUID?: () => string; getRandomValues?: (arr: Uint8Array) => Uint8Array };
  initialTitle?: string;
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

let cachedTranspiled: string | null = null;
function transpiledService(): string {
  if (cachedTranspiled !== null) return cachedTranspiled;
  const source = readFileSync(new URL("../web/src/pages/service.tsx", import.meta.url), "utf8");
  cachedTranspiled = ts.transpileModule(source, {
    fileName: "web/src/pages/service.tsx",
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

function createHarness(opts: MountOptions = {}) {
  const replaced: string[] = [];
  const attached: { origin: string; nonce: string; station: string; service: number }[] = [];
  const topicsAsked: unknown[] = [];
  let rootCleared = 0;

  interface Instance {
    fn: (props: Record<string, unknown>) => unknown;
    key: unknown;
    states: unknown[];
    refs: { current: unknown }[];
    effects: { deps: unknown[] | undefined; cleanup: (() => void) | undefined }[];
  }

  let rootVNode: VNode | null = null;
  let lastRendered: unknown = null;
  const instances = new Map<string, Instance>();
  let activeInst: Instance | null = null;
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;
  let pendingEffects: { inst: Instance; idx: number; fn: () => void | (() => void); deps: unknown[] | undefined }[] = [];

  function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    return next.some((v, i) => !Object.is(v, prev[i]));
  }

  const h = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => {
    const p = props ? { ...props } : {};
    const key = "key" in p ? p.key : undefined;
    delete p.key;
    return { type, key, props: p, children: flatten(children) };
  };
  const Fragment = ({ children }: { children?: unknown }) => children;

  function renderTree(node: unknown, path: string): unknown {
    if (node == null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((item, i) => renderTree(item, `${path}.${i}`));
    const vn = node as VNode;
    if (typeof vn.type === "function") {
      const fn = vn.type as (props: Record<string, unknown>) => unknown;
      const slot = `${path}:${fn.name || "anon"}`;
      let inst = instances.get(slot);
      if (!inst || inst.fn !== fn || !Object.is(inst.key, vn.key)) {
        if (inst) {
          for (const eff of inst.effects) eff?.cleanup?.();
        }
        inst = { fn, key: vn.key, states: [], refs: [], effects: [] };
        instances.set(slot, inst);
      }
      const prevInst = activeInst;
      const prevStateIdx = stateIdx;
      const prevRefIdx = refIdx;
      const prevEffectIdx = effectIdx;
      activeInst = inst;
      stateIdx = 0;
      refIdx = 0;
      effectIdx = 0;
      const out = fn({ ...vn.props, children: vn.children });
      activeInst = prevInst;
      stateIdx = prevStateIdx;
      refIdx = prevRefIdx;
      effectIdx = prevEffectIdx;
      return renderTree(out, `${slot}#${String(vn.key ?? "")}`);
    }
    return { ...vn, children: vn.children.map((c, i) => renderTree(c, `${path}.${i}`)) };
  }

  function flushRender(): void {
    if (!rootVNode) return;
    pendingEffects = [];
    lastRendered = renderTree(rootVNode, "root");
    const toRun = pendingEffects;
    pendingEffects = [];
    for (const eff of toRun) {
      const prev = eff.inst.effects[eff.idx];
      if (!prev || depsChanged(prev.deps, eff.deps)) {
        prev?.cleanup?.();
        const cleanup = eff.fn();
        eff.inst.effects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
      }
    }
  }

  const hooks = {
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const inst = activeInst!;
      const idx = stateIdx++;
      if (idx >= inst.states.length) {
        inst.states.push(typeof initial === "function" ? (initial as () => T)() : initial);
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = inst.states[idx] as T;
        const val = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        if (!Object.is(prev, val)) {
          inst.states[idx] = val;
          flushRender();
        }
      };
      return [inst.states[idx] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const inst = activeInst!;
      const idx = refIdx++;
      if (idx >= inst.refs.length) inst.refs.push({ current: initial });
      return inst.refs[idx] as { current: T };
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]): void {
      const inst = activeInst!;
      const idx = effectIdx++;
      pendingEffects.push({ inst, idx, fn, deps });
    },
  };

  const render = (vnode: VNode, _root: unknown) => {
    rootVNode = vnode;
    flushRender();
  };

  const doc = { title: opts.initialTitle ?? "still.fail" };
  let uuidCounter = 0;
  const cryptoObj = opts.cryptoObj ?? {
    randomUUID: () => `uuid-${++uuidCounter}`,
  };

  const mockRequire = (spec: string): unknown => {
    if (spec === "preact") return { render };
    if (spec === "preact/hooks") return hooks;
    if (spec === "@stillfail/ui/i18n.ts") {
      return {
        I18nRoot: ({ children }: { children?: unknown }) => children,
        t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
      };
    }
    if (spec === "../core/react.ts") {
      return {
        core: () => ({ callBytes: async () => new Uint8Array() }),
        useTopic: (topic: unknown) => {
          topicsAsked.push(topic);
          return opts.topic ? opts.topic() : { value: undefined, error: null, loading: true };
        },
      };
    }
    if (spec === "../previewBridge.ts") {
      return {
        attachPreviewFrame: (
          _win: unknown,
          origin: string,
          nonce: string,
          target: { station: string; service: number },
        ) => {
          attached.push({ origin, nonce, station: target.station, service: target.service });
          return () => {};
        },
      };
    }
    if (spec === "./core.ts") {
      return {
        takeSignedIn: opts.takeSignedIn ?? (async () => {}),
        accounts: opts.accounts ?? (async () => [{ sub: "sub-1", email: "a@example.com" }]),
        signInHere: () => "/login?return_to=here",
      };
    }
    if (spec === "./service.css.ts") return { frame: "frame-cls", missing: "missing-cls" };
    if (spec === "../previewOrigin.ts") return { PREVIEW_ORIGIN: "https://preview.example.com" };
    throw new Error(`Unexpected require(${spec})`);
  };

  const exportsObj: Record<string, unknown> = {};
  const runModule = new Function(
    "exports",
    "require",
    "__h",
    "__Fragment",
    "location",
    "document",
    "crypto",
    transpiledService(),
  );
  runModule(
    exportsObj,
    mockRequire,
    h,
    Fragment,
    { replace: (url: string) => replaced.push(url) },
    doc,
    cryptoObj,
  );

  function findAll(type: string): VNode[] {
    const out: VNode[] = [];
    const stack: unknown[] = [lastRendered];
    while (stack.length > 0) {
      const cur = stack.shift();
      if (!cur || typeof cur !== "object") continue;
      if (Array.isArray(cur)) {
        stack.unshift(...cur);
        continue;
      }
      const n = cur as VNode;
      if (n.type === type) out.push(n);
      if (Array.isArray(n.children)) stack.unshift(...n.children);
    }
    return out;
  }

  return {
    show: exportsObj.show as (root: { replaceChildren(): void }, station: string, service: string) => Promise<void>,
    root: { replaceChildren() { rootCleared++; } },
    rerender: flushRender,
    doc,
    replaced,
    attached,
    topicsAsked,
    rootCleared: () => rootCleared,
    paragraphs: () => findAll("p").map((n) => textOf(n.children)),
    iframes: () => findAll("iframe"),
  };
}

test("show catches takeSignedIn and accounts failures and treats non-array accounts as signedOut", async () => {
  const h1 = createHarness({
    takeSignedIn: async () => { throw new Error("migrate failed"); },
  });
  await assert.doesNotReject(() => h1.show(h1.root, "ws1/st1", "svc1"));
  assert.equal(h1.rootCleared(), 1);
  assert.equal(h1.paragraphs().length, 1);
  assert.match(h1.paragraphs()[0]!, /web-main\.preview\.noService/);
  assert.match(h1.paragraphs()[0]!, /migrate failed/);

  const nullProto = Object.create(null) as Record<string, unknown>;
  const h2 = createHarness({
    accounts: async () => { throw nullProto; },
  });
  await assert.doesNotReject(() => h2.show(h2.root, "ws1/st1", "svc1"));
  assert.equal(h2.paragraphs().length, 1);
  assert.match(h2.paragraphs()[0]!, /web-main\.preview\.noService/);

  const h3 = createHarness({
    accounts: async () => null,
  });
  await assert.doesNotReject(() => h3.show(h3.root, "ws1/st1", "svc1"));
  assert.deepEqual(h3.replaced, ["/login?return_to=here"]);
});

test("ServicePage treats invalid, non-integer, or out-of-range ports as stopped", async () => {
  for (const port of [0, -1, 65536, 3000.5, Number.NaN]) {
    const h = createHarness({
      topic: () => ({ value: { open: true, port, name: "Dev" }, error: null, loading: false }),
    });
    await h.show(h.root, "ws1/st1", "svc1");
    assert.equal(h.iframes().length, 0, `port=${String(port)} must not mount iframe`);
    assert.equal(h.attached.length, 0, `port=${String(port)} must not attach preview bridge`);
    assert.equal(h.paragraphs().length, 1);
    assert.match(h.paragraphs()[0]!, /web-main\.preview\.stopped/);
  }
});

test("ServicePage remounts Frame with a fresh nonce and iframe src when job port changes", async () => {
  let port = 3000;
  const h = createHarness({
    topic: () => ({ value: { open: true, port, name: "Dev" }, error: null, loading: false }),
  });
  await h.show(h.root, "ws1/st1", "svc1");
  const firstSrc = String(h.iframes()[0]?.props.src ?? "");
  const firstNonce = h.attached[0]?.nonce;
  assert.ok(firstNonce);

  port = 4000;
  h.rerender();
  const secondSrc = String(h.iframes()[0]?.props.src ?? "");
  const secondNonce = h.attached[1]?.nonce;

  assert.equal(h.attached.length, 2);
  assert.notEqual(secondNonce, firstNonce, "new port must allocate a fresh nonce");
  assert.notEqual(secondSrc, firstSrc, "new port must update iframe src to reload");
});

test("Frame falls back when crypto.randomUUID is unavailable", async () => {
  const h = createHarness({
    topic: () => ({ value: { open: true, port: 8080, name: "API" }, error: null, loading: false }),
    cryptoObj: {
      getRandomValues(arr: Uint8Array) {
        for (let i = 0; i < arr.length; i++) arr[i] = i + 1;
        return arr;
      },
    },
  });
  await assert.doesNotReject(() => h.show(h.root, "ws1/st1", "svc1"));
  assert.equal(h.attached.length, 1);
  assert.ok(h.attached[0]!.nonce.length >= 16);
  assert.match(String(h.iframes()[0]?.props.src ?? ""), new RegExp(`n=${h.attached[0]!.nonce}`));
});

test("ServicePage extracts code-only or null-prototype errors and keeps document.title on blank job name", async () => {
  const h1 = createHarness({
    topic: () => ({ value: undefined, error: { code: "station_offline" }, loading: false }),
  });
  await h1.show(h1.root, "ws1/st1", "svc1");
  assert.match(h1.paragraphs()[0]!, /station_offline/);

  const nullProto = Object.create(null) as Record<string, unknown>;
  const h2 = createHarness({
    topic: () => ({ value: undefined, error: nullProto, loading: false }),
  });
  await assert.doesNotReject(() => h2.show(h2.root, "ws1/st1", "svc1"));
  assert.match(h2.paragraphs()[0]!, /web-main\.preview\.noService/);

  const h3 = createHarness({
    initialTitle: "still.fail",
    topic: () => ({ value: { open: true, port: 8080, name: "   " }, error: null, loading: false }),
  });
  await h3.show(h3.root, "ws1/st1", "svc-fallback");
  assert.equal(h3.doc.title, "still.fail");
  assert.equal(h3.iframes()[0]?.props.title, "svc-fallback");
});

test("show rejects blank station or service identifiers without subscribing to a malformed topic", async () => {
  for (const [station, service] of [["   ", "svc1"], ["ws1/st1", "   "]] as const) {
    let takeCalled = false;
    const h = createHarness({
      takeSignedIn: async () => { takeCalled = true; },
    });
    await h.show(h.root, station, service);
    assert.equal(takeCalled, false);
    assert.deepEqual(h.topicsAsked, []);
    assert.equal(h.paragraphs().length, 1);
    assert.match(h.paragraphs()[0]!, /web-main\.preview\.noService/);
  }
});
