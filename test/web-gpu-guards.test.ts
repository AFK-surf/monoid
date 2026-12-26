import assert from "node:assert/strict";
import test from "node:test";
import { bootText, browserOf, hasSupportedGraphics, hasWasmJspi, type Lang } from "../web/src/app/gpu.ts";

test("hasWasmJspi returns false instead of throwing when WebAssembly properties throw", () => {
  const throwingSuspending = {
    get Suspending(): never {
      throw new Error("blocked");
    },
    promising: () => undefined,
  };
  const throwingPromising = {
    Suspending: () => undefined,
    get promising(): never {
      throw new Error("blocked");
    },
  };
  assert.equal(hasWasmJspi(throwingSuspending), false);
  assert.equal(hasWasmJspi(throwingPromising), false);
});

test("hasSupportedGraphics catches throwing WebGL 2 and WebGPU probes", () => {
  const throwing = (): boolean => {
    throw new Error("probe blocked");
  };
  assert.equal(hasSupportedGraphics("", throwing, () => true), false);
  assert.equal(hasSupportedGraphics("?INVAR_WEB_BACKEND=webgpu", throwing, () => true), true);
  assert.equal(hasSupportedGraphics("?INVAR_WEB_BACKEND=webgpu", () => false, throwing), false);
  assert.equal(hasSupportedGraphics("?INVAR_WEB_BACKEND=webgpu", throwing, throwing), false);
});

test("bootText ignores inherited Object.prototype keys and falls back when lang is unknown", () => {
  assert.equal(bootText("en", "toString"), "toString");
  assert.equal(bootText("zh", "constructor"), "constructor");
  assert.equal(bootText("en", "Missing {toString} and {constructor}", {}), "Missing {toString} and {constructor}");
  assert.equal(bootText("fr" as Lang, "web-boot.gpu.retry"), "Retry");
});

test("bootText removes CJK spaces across surrogate pairs and adjacent placeholders", () => {
  const extB = "\u{20000}";
  const extC = "\u{2A700}";
  assert.equal(bootText("zh", "用 {product} 打开", { product: extB }), `用${extB}打开`);
  assert.equal(bootText("zh", `${extB} {name} ${extC}`, { name: "甲" }), `${extB}甲${extC}`);
  assert.equal(bootText("zh", "用 {a} {b} 打开", { a: "甲", b: "乙" }), "用甲乙打开");
  assert.equal(bootText("zh", "用 {a} {b} 打开", { a: "甲", b: "Chrome" }), "用甲 Chrome 打开");
  assert.equal(bootText("zh", "用 {a} {missing} 打开", { a: "甲" }), "用甲 {missing} 打开");
});

test("browserOf does not misclassify Opera on iOS as Safari", () => {
  const iosOpera = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) OPiOS/16.0.0 Mobile/15E148 Safari/605.1.15";
  const androidOpera = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) OPR/82.0.0.0 Mobile Safari/537.36";
  assert.deepEqual(browserOf(iosOpera), { kind: "other" });
  assert.deepEqual(browserOf(androidOpera), { kind: "other" });
});
