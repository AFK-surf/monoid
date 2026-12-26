import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { adminPlugins, catalog, said, type Lang } from "../web/admin-build.ts";

function hookOf<T extends (...args: never[]) => unknown>(hook: unknown): T {
  if (typeof hook === "function") return hook as T;
  if (hook && typeof hook === "object" && "handler" in hook && typeof hook.handler === "function") {
    return hook.handler as T;
  }
  throw new Error("expected plugin hook function");
}

function parseChunkWords(output: string | null | undefined): Record<string, unknown> {
  if (typeof output !== "string") assert.fail(`expected string chunk output, got ${typeof output}`);
  const match = /JSON\.parse\(([\s\S]*)\)/.exec(output);
  assert.ok(match, `expected JSON.parse wrapper in ${output}`);
  return JSON.parse(JSON.parse(match[1]!)) as Record<string, unknown>;
}

test("catalog rejects non-object JSON files instead of corrupting word tables", (t) => {
  for (const [label, payload] of [
    ["array", '["alpha","beta"]'],
    ["string", '"hello"'],
    ["null", "null"],
    ["number", "42"],
    ["boolean", "true"],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), `admin-catalog-${label}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "en"));
    const badFile = join(dir, "en", "bad.json");
    writeFileSync(badFile, payload);
    assert.throws(
      () => catalog("en", dir),
      (err: unknown) => err instanceof Error && err.message.includes(badFile) && /JSON object/i.test(err.message),
      `expected ${label} catalog to fail with file path`,
    );
  }

  const okDir = mkdtempSync(join(tmpdir(), "admin-catalog-ok-"));
  t.after(() => rmSync(okDir, { recursive: true, force: true }));
  mkdirSync(join(okDir, "en"));
  writeFileSync(join(okDir, "en", "a.json"), JSON.stringify({ "example.valid.key": "Valid" }));
  assert.deepEqual(catalog("en", okDir), { "example.valid.key": "Valid" });
});

test("said ignores Object.prototype keys and handles sparse language tables safely", () => {
  const full: Record<Lang, Record<string, unknown>> = {
    zh: { "k.zh": "中文", "k.empty": "", "k.zero": 0, "k.false": false },
    "zh-TW": {},
    en: { "k.en": "English" },
    ja: {},
    ko: {},
  };

  for (const key of ["toString", "constructor", "valueOf", "hasOwnProperty"]) {
    assert.equal(said(full, "en", key), undefined);
    assert.equal(said(full, "ja", key), undefined);
    assert.equal(said(full, "zh", key), undefined);
  }

  // Preserves falsy own values and fallback chain.
  assert.equal(said(full, "zh", "k.empty"), "");
  assert.equal(said(full, "zh", "k.zero"), 0);
  assert.equal(said(full, "zh", "k.false"), false);
  assert.equal(said(full, "ja", "k.en"), "English");
  assert.equal(said(full, "ko", "k.zh"), "中文");

  // Sparse tables never throw TypeError when a language entry is absent.
  const sparseEnZh = { zh: { "k.a": "中文" }, en: { "k.a": "EN" } } as unknown as Record<Lang, Record<string, unknown>>;
  assert.equal(said(sparseEnZh, "ja", "k.a"), "EN");

  const sparseZhOnly = { zh: { "k.a": "中文" } } as unknown as Record<Lang, Record<string, unknown>>;
  assert.equal(said(sparseZhOnly, "ko", "k.a"), "中文");
  assert.equal(said(sparseZhOnly, "en", "k.a"), "中文");

  const emptyAll = {} as unknown as Record<Lang, Record<string, unknown>>;
  assert.equal(said(emptyAll, "en", "k.a"), undefined);
  assert.equal(said(emptyAll, "ja", "k.a"), undefined);
});

test("stillfail-admin-prefs skips redirecting when importer is admin/prefs.ts with a query string", async () => {
  const prefs = fileURLToPath(new URL("../web/src/prefs.ts", import.meta.url));
  const adminPrefs = fileURLToPath(new URL("../web/src/admin/prefs.ts", import.meta.url));
  const uiFile = fileURLToPath(new URL("../web/src/ui.tsx", import.meta.url));
  const plugin = adminPlugins().find((p) => p.name === "stillfail-admin-prefs");
  assert.ok(plugin);
  const resolveId = hookOf<(source: string, importer: string | undefined, options: Record<string, unknown>) => Promise<string | null>>(
    plugin.resolveId,
  );

  let resolveCalls = 0;
  const ctx = {
    async resolve() {
      resolveCalls += 1;
      return { id: `${prefs}?v=123` };
    },
  };

  // Query-suffixed admin/prefs.ts must not redirect back onto itself.
  const fromAdminQuery = await resolveId.call(ctx, "../prefs.ts", `${adminPrefs}?v=123`, {});
  assert.equal(fromAdminQuery, null);
  assert.equal(resolveCalls, 0);

  // Other importers (with or without query) still redirect to admin/prefs.ts.
  const fromOther = await resolveId.call(ctx, "./prefs.ts", `${uiFile}?v=123`, {});
  assert.equal(fromOther, adminPrefs);
  assert.equal(resolveCalls, 1);
});

test("stillfail-admin-words resets stale modules and catalog cache on buildStart", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "admin-build-start-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "en"));
  const file = join(dir, "en", "overlay.json");
  writeFileSync(file, JSON.stringify({ "example.build.one": "One", "example.build.two": "Two" }));

  const plugin = adminPlugins({ extraCatalogDirs: [dir] }).find((p) => p.name === "stillfail-admin-words");
  assert.ok(plugin);
  assert.ok(plugin.buildStart, "expected buildStart hook on stillfail-admin-words");
  const buildStart = hookOf<() => void>(plugin.buildStart);
  const transform = hookOf<(code: string, id: string) => unknown>(plugin.transform);
  const renderChunk = hookOf<(this: unknown, code: string) => string | null>(plugin.renderChunk);

  // Build 1: transforms /app/removed.ts with example.build.one.
  buildStart();
  transform('t("example.build.one")', "/app/removed.ts");
  const first = parseChunkWords(renderChunk.call(undefined, 'export default "__STILLFAIL_ADMIN_WORDS__:en";'));
  assert.equal(first["example.build.one"], "One");

  // Update catalog on disk and run Build 2 without /app/removed.ts.
  writeFileSync(file, JSON.stringify({ "example.build.one": "One-Updated", "example.build.two": "Two-Updated" }));
  buildStart();
  transform('t("example.build.two")', "/app/kept.ts");
  const second = parseChunkWords(renderChunk.call(undefined, 'export default "__STILLFAIL_ADMIN_WORDS__:en";'));
  assert.equal(Object.hasOwn(second, "example.build.one"), false, "deleted module key must not linger across builds");
  assert.equal(second["example.build.two"], "Two-Updated", "updated catalog JSON must reload on next build");
});

test("stillfail-admin-words preserves cached Rollup modules in renderChunk while skipping non-source ids", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "admin-build-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "en"));
  writeFileSync(
    join(dir, "en", "overlay.json"),
    JSON.stringify({ "example.cache.one": "Cached", "example.cache.two": "Changed" }),
  );

  const plugin = adminPlugins({ extraCatalogDirs: [dir] }).find((p) => p.name === "stillfail-admin-words");
  assert.ok(plugin);
  const buildStart = hookOf<() => void>(plugin.buildStart);
  const transform = hookOf<(code: string, id: string) => unknown>(plugin.transform);
  const renderChunk = hookOf<(this: unknown, code: string) => string | null>(plugin.renderChunk);

  // Incremental watch rebuild where Rollup skips transform for unchanged cached modules.
  buildStart();
  transform('t("example.cache.two")', "/app/changed.ts");
  const rollupCtx = {
    getModuleIds: () => ["/app/cached.ts", "/app/changed.ts", "/app/data.json?raw", "\0virtual:admin-words/en"].values(),
    getModuleInfo: (id: string) => {
      if (id === "/app/cached.ts") return { code: 't("example.cache.one")' };
      if (id === "/app/data.json?raw") return { code: 't("web-pages.admin.title")' };
      return { code: null };
    },
  };
  const out = parseChunkWords(renderChunk.call(rollupCtx, 'export default "__STILLFAIL_ADMIN_WORDS__:en";'));
  assert.equal(out["example.cache.one"], "Cached", "cached Rollup module keys must be preserved");
  assert.equal(out["example.cache.two"], "Changed", "re-transformed module keys must be included");
  assert.equal(Object.hasOwn(out, "web-pages.admin.title"), false, "non-source cached module must be skipped");
});

test("stillfail-admin-words transform strips query strings and only excludes .json, .css, and .css.ts files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "admin-transform-id-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "en"));
  writeFileSync(
    join(dir, "en", "overlay.json"),
    JSON.stringify({
      "example.cssdir.keep": "Kept",
      "example.jsonraw.skip": "JsonRaw",
      "example.cssfile.skip": "CssFile",
      "example.cssts.skip": "CssTs",
    }),
  );

  const plugin = adminPlugins({ extraCatalogDirs: [dir] }).find((p) => p.name === "stillfail-admin-words");
  assert.ok(plugin);
  const transform = hookOf<(code: string, id: string) => unknown>(plugin.transform);
  const renderChunk = hookOf<(code: string) => string | null>(plugin.renderChunk);

  transform('t("example.cssdir.keep")', "/app/foo.css-utils/index.ts?v=1");
  transform('t("example.jsonraw.skip")', "/app/data.json?raw");
  transform('t("example.cssfile.skip")', "/app/theme.css?inline");
  transform('t("example.cssts.skip")', "/app/button.css.ts?used");

  const words = parseChunkWords(renderChunk('export default "__STILLFAIL_ADMIN_WORDS__:en";'));
  assert.equal(words["example.cssdir.keep"], "Kept");
  assert.equal(Object.hasOwn(words, "example.jsonraw.skip"), false);
  assert.equal(Object.hasOwn(words, "example.cssfile.skip"), false);
  assert.equal(Object.hasOwn(words, "example.cssts.skip"), false);
});

test("stillfail-admin-words load strips query strings and renderChunk ignores unknown language markers", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "admin-lang-marker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "en"));
  writeFileSync(join(dir, "en", "overlay.json"), JSON.stringify({ "example.marker.ok": "Hello" }));

  const plugin = adminPlugins({ extraCatalogDirs: [dir] }).find((p) => p.name === "stillfail-admin-words");
  assert.ok(plugin);
  const load = hookOf<(id: string) => string | null>(plugin.load);
  const transform = hookOf<(code: string, id: string) => unknown>(plugin.transform);
  const renderChunk = hookOf<(code: string) => string | null>(plugin.renderChunk);

  // Query-suffixed virtual module load resolves language cleanly; unknown languages still throw.
  assert.equal(load("\0virtual:admin-words/zh?t=123"), 'export default "__STILLFAIL_ADMIN_WORDS__:zh";');
  assert.throws(() => load("\0virtual:admin-words/fr"), /no such language: fr/);

  transform('t("example.marker.ok")', "/app/index.ts");

  // Unknown language marker alone leaves the chunk unchanged (returns null) without throwing.
  assert.equal(renderChunk('const fake = "__STILLFAIL_ADMIN_WORDS__:fr";'), null);

  // Mixed chunk preserves the unknown marker while expanding the valid language marker.
  const mixed = renderChunk('const a = "__STILLFAIL_ADMIN_WORDS__:fr"; const b = "__STILLFAIL_ADMIN_WORDS__:en";');
  if (typeof mixed !== "string") assert.fail(`expected string output, got ${typeof mixed}`);
  assert.ok(mixed.includes('"__STILLFAIL_ADMIN_WORDS__:fr"'));
  const validPart = mixed.slice(mixed.indexOf("const b ="));
  const parsed = parseChunkWords(validPart);
  assert.equal(parsed["example.marker.ok"], "Hello");
});
