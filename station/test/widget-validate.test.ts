import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isSafeHttpsOrTemplateUrl, isSafeHttpsUrl, validateWidgetAttachment, validateWidgetJson } from "../src/sessions/widget-validate.ts";
import { newSession } from "../src/sessions/lifecycle.ts";
import { Rig } from "./hub-fakes.ts";

const web = (createdBy = "local") => ({ runtime: "claude" as const, createdBy });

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

test("validateWidgetJson accepts valid generative UI primitives", () => {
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
  assert.equal(validateWidgetJson(JSON.stringify(doc)), null);
});

test("validateWidgetJson rejects invalid JSON, missing root, unknown type, bad URLs, slider bounds, svg shapes, depth/nodes/state limits", () => {
  // Invalid JSON
  assert.equal(validateWidgetJson("{broken")?.field, "root");
  // Missing root/body/type/wasm
  assert.equal(validateWidgetJson(JSON.stringify({ title: "Only title" }))?.field, "root");
  // Unknown type without fallback/minApi/requires
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "mystery_box" } }))?.field, "root.type");
  // Unknown type WITH fallback/minApi/requires is allowed
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "mystery_box", fallback: { type: "text", text: "ok" } } })), null);
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "mystery_box", minApi: "v2.0" } })), null);
  // Non-HTTPS link and button openUrl
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "link", url: "javascript:alert(1)", label: "Bad" } }))?.field, "root.url");
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "button", label: "Bad", openUrl: "http://example.com" } }))?.field, "root.openUrl");
  // Slider min >= max or step <= 0
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "slider", key: "x", min: 10, max: 5 } }))?.field, "root.min");
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "slider", key: "x", min: 0, max: 10, step: 0 } }))?.field, "root.step");
  // svg.shapes > 64
  const tooManyShapes = Array.from({ length: 65 }, () => ({ kind: "rect", x: 0, y: 0, width: 1, height: 1 }));
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "svg", shapes: tooManyShapes } }))?.field, "root.shapes");
  // Depth > 24
  let deep: Record<string, unknown> = { type: "text", text: "leaf" };
  for (let i = 0; i < 26; i++) deep = { type: "col", children: [deep] };
  assert.ok(validateWidgetJson(JSON.stringify({ root: deep }))?.reason.includes("depth"));
  // Nodes > 500
  const manyNodes = Array.from({ length: 505 }, (_, i) => ({ type: "text", text: `n${i}` }));
  assert.ok(validateWidgetJson(JSON.stringify({ root: { type: "col", children: manyNodes } }))?.reason.includes("node count"));
  // State > 128 keys
  const bigKeys: Record<string, number> = {};
  for (let i = 0; i < 129; i++) bigKeys[`k${i}`] = i;
  assert.equal(validateWidgetJson(JSON.stringify({ state: bigKeys, root: { type: "text", text: "ok" } }))?.field, "state");
  // State > 16 KiB (exact 16384 accepted, 16385 rejected)
  const exact16k = { blob: "x".repeat(16384 - '{"blob":""}'.length) };
  assert.equal(Buffer.byteLength(JSON.stringify(exact16k), "utf8"), 16384);
  assert.equal(validateWidgetJson(JSON.stringify({ state: exact16k, root: { type: "text", text: "ok" } })), null);
  const over16k = { blob: "x".repeat(16385 - '{"blob":""}'.length) };
  assert.equal(Buffer.byteLength(JSON.stringify(over16k), "utf8"), 16385);
  assert.equal(validateWidgetJson(JSON.stringify({ state: over16k, root: { type: "text", text: "ok" } }))?.field, "state");

  // Legacy compat: implicit col (children without type) & unknown container with children
  assert.equal(validateWidgetJson(JSON.stringify({ children: [{ type: "text", text: "legacy" }] })), null);
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "legacy_panel", children: [{ type: "text", text: "ok" }] } })), null);

  // URL template protocol bypass must be rejected while valid https templates pass
  assert.equal(isSafeHttpsOrTemplateUrl("javascript:alert('{x}')"), false);
  assert.equal(isSafeHttpsOrTemplateUrl("http://example.com/{x}"), false);
  assert.equal(isSafeHttpsOrTemplateUrl("https://example.com/{id}"), true);
  assert.equal(isSafeHttpsOrTemplateUrl("{target_url}"), true);
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "link", url: "javascript:alert('{x}')" } }))?.field, "root.url");
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "button", openUrl: "javascript:alert('{x}')" } }))?.field, "root.openUrl");
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "link", url: "https://example.com/{id}" } })), null);
});

test("validateWidgetJson walks what the client draws: container items/options, tab bodies, never data arrays; caps texts and lanes", () => {
  const texts = (n: number) => Array.from({ length: n }, (_, i) => ({ type: "text", text: `t${i}` }));
  // A container's `items`/`options` are its nodes, counted and checked
  assert.ok(validateWidgetJson(JSON.stringify({ root: { type: "col", items: texts(501) } }))?.reason.includes("node count"));
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "card", options: [{ type: "slider", key: "x", min: 10, max: 5 }] } }))?.field, "root.options[0].min");
  assert.ok(validateWidgetJson(JSON.stringify({ root: { type: "tabs", items: [{ id: "a", label: "A", items: texts(501) }] } }))?.reason.includes("node count"));
  // A segmented's, a table's and a chart's arrays are data, never walked as nodes
  const opts = Array.from({ length: 600 }, (_, i) => `o${i}`);
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "segmented", key: "m", options: opts } })), null);
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "table", rows: opts.map((o) => [o]) } })), null);
  // svg.texts and range lanes capped at 64
  const t65 = Array.from({ length: 65 }, () => ({ x: 0, y: 0, text: "a" }));
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "svg", texts: t65 } }))?.field, "root.texts");
  const l65 = Array.from({ length: 65 }, () => ({ label: "L", start: 1, end: 2 }));
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "range_bar", lanes: l65 } }))?.field, "root.lanes");
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "timeline", items: l65 } }))?.field, "root.items");
});

test("validateWidgetJson matches the client's reading: a node root, a slider's default bounds, a stepper's own, legacy items and wasm:base64", () => {
  assert.equal(validateWidgetJson(JSON.stringify({ root: null }))?.field, "root");
  assert.equal(validateWidgetJson(JSON.stringify({ root: 20 }))?.field, "root");
  assert.equal(validateWidgetJson(JSON.stringify({ root: [{ type: "text", text: "ok" }] })), null);
  // A slider given one bound is checked against the client's other (0 and 100)
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "slider", key: "x", min: 150 } }))?.field, "root.min");
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "slider", key: "x", max: -5 } }))?.field, "root.max");
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "slider", key: "x", min: 20 } })), null);
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "stepper", key: "x", min: 9, max: 3 } }))?.field, "root.min");
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "stepper", key: "x", min: 500 } })), null);
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "stepper", key: "x", step: 0 } }))?.field, "root.step");
  // Legacy top-level items (an implicit column) and a wasm:base64: module
  assert.equal(validateWidgetJson(JSON.stringify({ items: [{ type: "text", text: "legacy" }] })), null);
  assert.equal(validateWidgetJson("wasm:base64:AGFzbQEAAAA="), null);
  assert.equal(validateWidgetJson("wasm:base64:")?.field, "root");
});

test("validateWidgetJson counts only the list the client draws: a callout's words no node, the first filled list of a node", () => {
  const callouts = Array.from({ length: 499 }, (_, i) => ({ type: "callout", body: `w${i}` }));
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "col", children: callouts } })), null);
  assert.equal(
    validateWidgetJson(JSON.stringify({ root: { type: "tabs", items: [], options: [{ id: "a", children: [{ type: "slider", key: "x", min: 10, max: 5 }] }] } }))?.field,
    "root.options[0].children[0].min",
  );
  const l65 = Array.from({ length: 65 }, () => ({ label: "L", start: 1, end: 2 }));
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "timeline", lanes: [], items: l65 } }))?.field, "root.items");
  // (a container's empty first list: its next one drawn and checked)
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "col", children: [], items: [{ type: "slider", key: "x", min: 9, max: 1 }] } }))?.field, "root.items[0].min");
  // (an `items` that is no list holds no nodes: the options after it drawn; a tabs' `tabs` none of its lists)
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "col", items: {}, options: [{ type: "slider", key: "x", min: 9, max: 1 }] } }))?.field, "root.options[0].min");
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "tabs", tabs: [{ id: "t", children: [{ type: "slider", key: "x", min: 9, max: 1 }] }], items: [{ id: "a", children: [{ type: "text", text: "ok" }] }] } })), null);
});

test("validateWidgetJson takes what the client takes as a root and reads numbers written as words", () => {
  assert.equal(validateWidgetJson(JSON.stringify({ root: "just words" })), null);
  assert.equal(validateWidgetJson(JSON.stringify({ options: [{ type: "text", text: "legacy" }] })), null);
  assert.equal(validateWidgetJson(JSON.stringify({ body: null }))?.field, "body");
  assert.equal(validateWidgetJson(JSON.stringify({ body: 20 }))?.field, "body");
  assert.equal(validateWidgetJson(JSON.stringify({ body: "words" })), null);
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "slider", key: "x", min: "120" } }))?.field, "root.min");
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "slider", key: "x", min: "20", max: "40", step: "0.5" } })), null);
  // (JSON's own number syntax alone, as the client parses words)
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "slider", key: "x", step: ".5" } }))?.field, "root.step");
  assert.equal(validateWidgetJson(JSON.stringify({ root: { type: "slider", key: "x", step: "5e-1" } })), null);
});

test("validateWidgetJson errors never repeat what was written: no URL, no JSON, no type name", () => {
  const secret = "https://user@evil.test/cb?token=SECRET123";
  const err = validateWidgetJson(JSON.stringify({ root: { type: "link", url: secret } }));
  assert.equal(err?.field, "root.url");
  assert.ok(!JSON.stringify(err).includes("SECRET123") && !JSON.stringify(err).includes("evil.test"));
  const openErr = validateWidgetJson(JSON.stringify({ root: { type: "button", openUrl: "http://evil.test/?k=SECRET123" } }));
  assert.ok(!JSON.stringify(openErr).includes("SECRET123"));
  const parseErr = validateWidgetJson('{"root": {"type": "text", "text": "SECRET123"');
  assert.ok(parseErr !== null && !JSON.stringify(parseErr).includes("SECRET123"));
  const typeErr = validateWidgetJson(JSON.stringify({ root: { type: "SECRET123_type" } }));
  assert.ok(typeErr !== null && !JSON.stringify(typeErr).includes("SECRET123"));
});

test("validateWidgetAttachment allows >512 KiB embedded wasm .mbui (under 8 MiB) and atomic chat_post leaves no orphan copy on 2nd failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "widget-val-"));
  try {
    const txtPath = join(dir, "notes.txt");
    await writeFile(txtPath, "not json at all", "utf8");
    await validateWidgetAttachment(txtPath, "notes.txt");

    const bigWasmPath = join(dir, "wasm.mbui");
    await writeFile(bigWasmPath, JSON.stringify({ wasm: "A".repeat(600 * 1024), root: { type: "text", text: "ok" } }), "utf8");
    await validateWidgetAttachment(bigWasmPath, "wasm.mbui");

    const badPath = join(dir, "bad.mbui");
    await writeFile(badPath, JSON.stringify({ root: { type: "link", url: "http://insecure.test" } }), "utf8");
    await assert.rejects(
      () => validateWidgetAttachment(badPath, "bad.mbui"),
      /\[field: root\.url\].*Suggestion:/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // Multi-attachment atomicity: 1st file valid, 2nd .mbui invalid -> uploads dir stays empty
  const r = new Rig();
  try {
    const [key, thread] = await newSession(r.hub, web("local"));
    const ws = r.session(key).workspace;
    await writeFile(join(ws, "first.txt"), "hello", "utf8");
    await writeFile(join(ws, "second.mbui"), JSON.stringify({ root: { type: "link", url: "javascript:alert('{x}')" } }), "utf8");
    await assert.rejects(
      () => r.call(key, "chat_post", { to: `CHAT/${thread.threadTs}`, text: "test", files: ["first.txt", "second.mbui"] }),
      /\[field: root\.url\]/,
    );
    const uploadsDir = join(ws, "uploads");
    const entries = await readdir(uploadsDir).catch(() => []);
    assert.equal(entries.length, 0, "no orphan copy of first.txt when second.mbui fails validation");
  } finally {
    await r.close();
  }
});
