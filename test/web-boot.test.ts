// Web boot handoff (`pion/app/web/app.js`, `pion/app/web/stillfail_web.mjs`, `web/src/mbui/core.ts`):
// async Wasm module load/boot errors must reject to the host page's `bootFailed()` reload UI and must never
// let `core.ts` continue to register the Service Worker `stillfailShowing` handler on a dead page.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

const APP_JS = readFileSync(new URL("../pion/app/web/app.js", import.meta.url), "utf8");
const CORE_TS = readFileSync(new URL("../web/src/mbui/core.ts", import.meta.url), "utf8");

test("pion/app/web/app.js hands async bootStillfail promise and beforeRun hook to __mbappBoot and propagates rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-web-boot-"));
  try {
    writeFileSync(
      join(dir, "stillfail_web.mjs"),
      `export async function bootStillfail(opts) {
        globalThis.__capturedBootOpts = opts;
        if (typeof opts.beforeRun === "function") await opts.beforeRun();
        throw new Error("wasm fetch 503");
      }\n`,
    );
    const scriptUrl = pathToFileURL(join(dir, "app.js")).href + "?b=test123";
    let received: Promise<unknown> | null = null;
    let beforeRan = false;
    const prevBoot = (globalThis as Record<string, unknown>).__mbappBoot;
    const prevBefore = (globalThis as Record<string, unknown>).__mbBeforeRun;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const prevCaptured = (globalThis as Record<string, unknown>).__capturedBootOpts;
    try {
      (globalThis as Record<string, unknown>).__mbappBoot = (p: Promise<unknown>) => { received = p; };
      (globalThis as Record<string, unknown>).__mbBeforeRun = async () => { beforeRan = true; };
      (globalThis as Record<string, unknown>).document = { currentScript: { src: scriptUrl } };
      vm.runInThisContext(APP_JS, {
        filename: "pion/app/web/app.js",
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      });
      assert.ok(received !== null, "__mbappBoot must receive the async boot promise synchronously");
      await assert.rejects(received!, /wasm fetch 503/);
      assert.equal(beforeRan, true, "beforeRun hook must be forwarded into bootStillfail");
      const opts = (globalThis as Record<string, unknown>).__capturedBootOpts as { wasmUrl: URL };
      assert.ok(opts.wasmUrl.href.endsWith("/stillfail_web.wasm?b=test123"), `unexpected wasmUrl: ${opts.wasmUrl.href}`);
    } finally {
      if (prevBoot === undefined) delete (globalThis as Record<string, unknown>).__mbappBoot;
      else (globalThis as Record<string, unknown>).__mbappBoot = prevBoot;
      if (prevBefore === undefined) delete (globalThis as Record<string, unknown>).__mbBeforeRun;
      else (globalThis as Record<string, unknown>).__mbBeforeRun = prevBefore;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
      if (prevCaptured === undefined) delete (globalThis as Record<string, unknown>).__capturedBootOpts;
      else (globalThis as Record<string, unknown>).__capturedBootOpts = prevCaptured;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pion/app/web/app.js standalone mode catches boot failure without unhandled rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-web-boot-standalone-"));
  try {
    writeFileSync(
      join(dir, "stillfail_web.mjs"),
      `export async function bootStillfail() { throw new Error("standalone fail"); }\n`,
    );
    const scriptUrl = pathToFileURL(join(dir, "app.js")).href;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const prevErr = console.error;
    let resolveLogged: ((s: string) => void) | null = null;
    const sawLogged = new Promise<string>((r) => { resolveLogged = r; });
    try {
      (globalThis as Record<string, unknown>).document = { currentScript: { src: scriptUrl } };
      console.error = (...args: unknown[]) => {
        const line = args.map(String).join(" ");
        if (line.includes("still.fail (Pion):")) resolveLogged?.(line);
      };
      vm.runInThisContext(APP_JS, {
        filename: "pion/app/web/app.js",
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      });
      const logged = await sawLogged;
      assert.match(logged, /still\.fail \(Pion\):.*standalone fail/);
    } finally {
      console.error = prevErr;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("web/src/mbui/core.ts awaits appBoot before registering Service Worker stillfailShowing listener", () => {
  const bootAwaitIdx = CORE_TS.indexOf("await appBoot;");
  const swListenIdx = CORE_TS.indexOf("if (data?.stillfailShowing)");
  assert.ok(bootAwaitIdx > 0, "core.ts must await appBoot");
  assert.ok(swListenIdx > bootAwaitIdx, "SW stillfailShowing listener must be registered only after await appBoot");
});
