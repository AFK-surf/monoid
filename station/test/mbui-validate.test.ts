import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isSafeHttpsUrl, validateMbuiAttachment, validateMbuiJson } from "../src/sessions/mbui-validate.ts";

test("isSafeHttpsUrl strictly allows valid https:// URLs only", () => {
  assert.equal(isSafeHttpsUrl("https://example.com/docs?q=1#top"), true);
  assert.equal(isSafeHttpsUrl("  HTTPS://EXAMPLE.COM/path  "), true);
  assert.equal(isSafeHttpsUrl("http://example.com"), false);
  assert.equal(isSafeHttpsUrl("javascript:alert(1)"), false);
  assert.equal(isSafeHttpsUrl("file:///etc/passwd"), false);
  assert.equal(isSafeHttpsUrl("https:///no-host"), false);
  assert.equal(isSafeHttpsUrl("https://user@example.com"), false);
  assert.equal(isSafeHttpsUrl("https://example.com/has space"), false);
  assert.equal(isSafeHttpsUrl("https://example.com/\nfoo"), false);
});

test("validateMbuiJson accepts valid generative UI primitives", () => {
  const doc = {
    title: "Calculator",
    source: "Benchmarks",
    observedAt: "2026-12-21T08:00:00Z",
    state: { rate: 10, qty: 2, mode: "a" },
    root: {
      type: "col",
      children: [
        { type: "slider", key: "rate", label: "Rate", min: 0, max: 100, step: 0.5, value: 10 },
        { type: "stepper", key: "qty", label: "Qty", min: 1, max: 10, step: 1, value: 2 },
        { type: "segmented", key: "mode", options: ["a", "b"], value: "a" },
        { type: "diff", before: "old line", after: "new line" },
        { type: "range_bar", title: "Schedule", min: 0, max: 24, lanes: [{ label: "A", start: 8, end: 16 }] },
        { type: "link", url: "https://still.fail/docs", label: "Docs" },
        { type: "button", label: "Open", openUrl: "https://still.fail" },
        { type: "svg", viewBox: "0 0 100 50", shapes: [{ kind: "rect", x: 0, y: 0, width: 10, height: 10, fill: "accent" }] },
      ],
    },
  };
  assert.equal(validateMbuiJson(JSON.stringify(doc)), null);
});

test("validateMbuiJson rejects invalid JSON, missing root, unknown type, bad URLs, slider bounds, svg shapes, depth/nodes/state limits", () => {
  // Invalid JSON
  assert.equal(validateMbuiJson("{broken")?.field, "root");
  // Missing root/body/type/wasm
  assert.equal(validateMbuiJson(JSON.stringify({ title: "Only title" }))?.field, "root");
  // Unknown type without fallback/minApi/requires
  assert.equal(validateMbuiJson(JSON.stringify({ root: { type: "mystery_box" } }))?.field, "root.type");
  // Unknown type WITH fallback/minApi/requires is allowed
  assert.equal(validateMbuiJson(JSON.stringify({ root: { type: "mystery_box", fallback: { type: "text", text: "ok" } } })), null);
  assert.equal(validateMbuiJson(JSON.stringify({ root: { type: "mystery_box", minApi: "v2.0" } })), null);
  // Non-HTTPS link and button openUrl
  assert.equal(validateMbuiJson(JSON.stringify({ root: { type: "link", url: "javascript:alert(1)", label: "Bad" } }))?.field, "root.url");
  assert.equal(validateMbuiJson(JSON.stringify({ root: { type: "button", label: "Bad", openUrl: "http://example.com" } }))?.field, "root.openUrl");
  // Slider min >= max or step <= 0
  assert.equal(validateMbuiJson(JSON.stringify({ root: { type: "slider", key: "x", min: 10, max: 5 } }))?.field, "root.min");
  assert.equal(validateMbuiJson(JSON.stringify({ root: { type: "slider", key: "x", min: 0, max: 10, step: 0 } }))?.field, "root.step");
  // svg.shapes > 64
  const tooManyShapes = Array.from({ length: 65 }, () => ({ kind: "rect", x: 0, y: 0, width: 1, height: 1 }));
  assert.equal(validateMbuiJson(JSON.stringify({ root: { type: "svg", shapes: tooManyShapes } }))?.field, "root.shapes");
  // Depth > 24
  let deep: Record<string, unknown> = { type: "text", text: "leaf" };
  for (let i = 0; i < 26; i++) deep = { type: "col", children: [deep] };
  assert.ok(validateMbuiJson(JSON.stringify({ root: deep }))?.reason.includes("depth"));
  // Nodes > 500
  const manyNodes = Array.from({ length: 505 }, (_, i) => ({ type: "text", text: `n${i}` }));
  assert.ok(validateMbuiJson(JSON.stringify({ root: { type: "col", children: manyNodes } }))?.reason.includes("node count"));
  // State > 128 keys
  const bigKeys: Record<string, number> = {};
  for (let i = 0; i < 129; i++) bigKeys[`k${i}`] = i;
  assert.equal(validateMbuiJson(JSON.stringify({ state: bigKeys, root: { type: "text", text: "ok" } }))?.field, "state");
  // State > 32 KiB
  const bigState = { blob: "x".repeat(33 * 1024) };
  assert.equal(validateMbuiJson(JSON.stringify({ state: bigState, root: { type: "text", text: "ok" } }))?.field, "state");
});

test("validateMbuiAttachment skips non-.mbui files and rejects invalid .mbui files with actionable message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mbui-val-"));
  try {
    const txtPath = join(dir, "notes.txt");
    await writeFile(txtPath, "not json at all", "utf8");
    await validateMbuiAttachment(txtPath, "notes.txt");

    const badPath = join(dir, "bad.mbui");
    await writeFile(badPath, JSON.stringify({ root: { type: "link", url: "http://insecure.test" } }), "utf8");
    await assert.rejects(
      () => validateMbuiAttachment(badPath, "bad.mbui"),
      /\[field: root\.url\].*Suggestion:/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
