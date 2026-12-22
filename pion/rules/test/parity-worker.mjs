import assert from "node:assert/strict";
import { parentPort } from "node:worker_threads";
import { rules, runJob } from "../../../station/test/rules-fork-check.ts";
import * as wasm from "../js/rules-wasm.mjs";

// The rules' Wasm exports, each call counted (parity.test.mjs holds every one called).
const NAMES = Object.keys(wasm).filter((name) => /_of$|_js$|^lower_role$/.test(name) && typeof wasm[name] === "function");
const counts = Object.fromEntries(NAMES.map((name) => [name, 0]));
Object.assign(rules, Object.fromEntries(NAMES.map((name) => [name, (...args) => {
  counts[name]++;
  return wasm[name](...args);
}])));
parentPort.on("message", ({ id, job }) => {
  for (const name of NAMES) counts[name] = 0;
  const start = performance.now();
  const result = runJob(job);
  assert.equal(result.differ.length, 0, result.differ.slice(0, 5).join("\n"));
  parentPort.postMessage({ id, out: { result, counts, ms: performance.now() - start } });
});
