import assert from "node:assert/strict";
import test from "node:test";
import {
  type BootPorts,
  decideBootAction,
  forgetStaleTabWorkspace,
  isPageRevisit,
  TAB_WORKSPACE_KEY,
  TAB_WORKSPACE_LINK_KEY,
  webStep,
  type Where,
} from "../web/src/app/boot-gate.ts";
import { LINK_OPENS_APP, LINK_OPENS_KEY } from "../web/src/app/link-handoff.ts";

const DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";

function whereOf(href: string): Where {
  const u = new URL(href);
  return { href: u.href, hostname: u.hostname, pathname: u.pathname, search: u.search, hash: u.hash };
}

function makePorts(href: string, overrides: Partial<BootPorts> = {}): BootPorts {
  return {
    where: whereOf(href),
    replace() {},
    local: null,
    session: null,
    beta: false,
    webdriver: false,
    userAgent: DESKTOP_UA,
    historyState: null,
    navType: "navigate",
    now: 1_700_000_000_000,
    probeAuth: async () => "signed-in",
    hasWasmJspi: () => true,
    hasWebgl2: () => true,
    ...overrides,
  };
}

test("webStep and decideBootAction fail open when probeAuth rejects", async () => {
  const ports = makePorts("https://app.still.fail/?MBUI_WEB_BACKEND=webgpu", {
    probeAuth: async () => { throw new Error("idb failed"); },
    hasWebgl2: () => false,
    hasWebgpu: () => true,
  });
  assert.deepEqual(await decideBootAction(ports), { kind: "boot-app" });

  const noGpuPorts = makePorts("https://app.still.fail/", {
    probeAuth: async () => { throw new Error("idb failed"); },
    hasWebgl2: () => false,
  });
  assert.deepEqual(await webStep(noGpuPorts, noGpuPorts.where, null), { kind: "gpu-guide" });
});

test("webStep catches throwing JSPI, WebGL 2, strict WebGL 2, and WebGPU probes", async () => {
  const throwingJspi = makePorts("https://app.still.fail/", {
    hasWasmJspi: () => { throw new Error("wasm blocked"); },
  });
  assert.deepEqual(await webStep(throwingJspi, throwingJspi.where, null), { kind: "jspi-guide" });

  const throwingGlWithWebgpu = makePorts("https://app.still.fail/?INVAR_WEB_BACKEND=webgpu", {
    hasWebgl2: () => { throw new Error("gl blocked"); },
    hasWebgpu: () => true,
  });
  assert.deepEqual(await webStep(throwingGlWithWebgpu, throwingGlWithWebgpu.where, null), { kind: "boot-app" });

  const throwingStrictGl = makePorts("https://app.still.fail/", {
    probeAuth: async () => "signed-out",
    hasWebgl2: () => true,
    hasWebgl2Strict: () => { throw new Error("canvas blocked"); },
  });
  assert.deepEqual(await webStep(throwingStrictGl, throwingStrictGl.where, null), { kind: "gpu-guide" });

  const throwingWebgpu = makePorts("https://app.still.fail/?INVAR_WEB_BACKEND=webgpu", {
    hasWebgl2: () => false,
    hasWebgpu: () => { throw new Error("gpu blocked"); },
  });
  assert.deepEqual(await webStep(throwingWebgpu, throwingWebgpu.where, null), { kind: "gpu-guide" });
});

test("isPageRevisit treats empty string and prerender as initial loads rather than revisits", async () => {
  assert.equal(isPageRevisit(null, ""), false);
  assert.equal(isPageRevisit(null, "prerender"), false);
  assert.equal(isPageRevisit(null, "reload"), true);
  assert.equal(isPageRevisit(null, "back_forward"), true);

  const localMap = new Map<string, string>([[LINK_OPENS_KEY, LINK_OPENS_APP]]);
  const local = {
    getItem: (k: string) => localMap.get(k) ?? null,
    setItem: (k: string, v: string) => { localMap.set(k, v); },
    removeItem: (k: string) => { localMap.delete(k); },
  };
  const ports = makePorts("https://app.still.fail/o/ws1/st1/s-c1", { local, navType: "" });
  const action = await decideBootAction(ports);
  assert.equal(action.kind, "handoff");
});

test("forgetStaleTabWorkspace clears both keys independently and drops empty markers", () => {
  const removed: string[] = [];
  const partialFail = {
    getItem: (k: string) => (k === TAB_WORKSPACE_KEY ? "ws-old" : "ws-link"),
    setItem: () => undefined,
    removeItem: (k: string) => {
      removed.push(k);
      if (k === TAB_WORKSPACE_KEY) throw new Error("first remove failed");
    },
  };
  forgetStaleTabWorkspace(partialFail);
  assert.deepEqual(removed, [TAB_WORKSPACE_KEY, TAB_WORKSPACE_LINK_KEY]);

  const emptyStore = new Map<string, string>([
    [TAB_WORKSPACE_KEY, ""],
    [TAB_WORKSPACE_LINK_KEY, ""],
  ]);
  forgetStaleTabWorkspace({
    getItem: (k: string) => emptyStore.get(k) ?? null,
    setItem: (k: string, v: string) => { emptyStore.set(k, v); },
    removeItem: (k: string) => { emptyStore.delete(k); },
  });
  assert.equal(emptyStore.has(TAB_WORKSPACE_KEY), false);
  assert.equal(emptyStore.has(TAB_WORKSPACE_LINK_KEY), false);
});
