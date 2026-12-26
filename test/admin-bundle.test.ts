// The operator's console as it is built (web/vite.config.ts --mode cloud-admin): no core in it (no worker, no wasm,
// nothing of the chats' renderers), what its first screen waits on under 400 KB in every language, its words only
// its own (every one of the cloud's codes it says among them), and nothing kept for good by its _headers: what is kept
// for good is its Worker's to say (cloud/src/web.ts serveAdmin), which never keeps a page under a file's name.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "vite";

const root = new URL("..", import.meta.url).pathname;
const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];

const hasForbiddenRendererAsset = (file: string): boolean => {
  const base = file.replace(/-[\w-]{8}(?=\.[^.]+$)/, "");
  return /mermaid|cytoscape|katex|sqlite|iroh|dagre|elk/i.test(base);
};

test("the renderer check ignores Vite content hashes but checks asset names", () => {
  assert.equal(hasForbiddenRendererAsset("page-CelK7HIg.js"), false);
  assert.equal(hasForbiddenRendererAsset("elk-AbCd1234.js"), true);
  assert.equal(hasForbiddenRendererAsset("mermaid-core-12345678.js"), true);
  assert.equal(hasForbiddenRendererAsset("katex-12345678.css"), true);
  assert.equal(hasForbiddenRendererAsset("elk.js"), true);
});

test("the console's build carries no core, and its first screen is small in every language", { timeout: 180_000 }, async (t) => {
  const out = mkdtempSync(join(tmpdir(), "cloud-admin-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  // Inspect every resolved module, including lazy pages and imports later removed by tree shaking.
  const modules = new Set<string>();
  await build({
    configFile: join(root, "web/vite.config.ts"), mode: "cloud-admin", logLevel: "error",
    build: { outDir: out, emptyOutDir: true },
    plugins: [{
      name: "console-inputs",
      generateBundle() {
        for (const id of this.getModuleIds()) modules.add(id.replaceAll("\\", "/"));
      },
    }],
  });
  assert.ok([...modules].some((id) => id.endsWith("/web/src/admin/store.ts")), "the console's actual graph");
  // The shared sign-in page imports just its own table for each language.
  const catalogs = [...modules].filter((id) => id.includes("/client/i18n/catalog/")).map((id) => id.slice(id.indexOf("client/i18n/catalog/")));
  assert.deepEqual(catalogs.sort(), LANGS.map((lang) => `client/i18n/catalog/${lang}/web-login.json`).sort());
  const forbidden = /\/(?:client\/(?:core-ts|iroh-wasm)|web\/src\/core|@sqlite\.org|sqlite-wasm|iroh-pkg|mermaid|cytoscape|katex|dagre|elkjs)\/|\.wasm(?:\?|$)/i;
  assert.deepEqual([...modules].filter((id) => forbidden.test(id)).sort(), [], "no core, worker, SQLite, or iroh in the console's build graph");
  const assets = readdirSync(join(out, "assets"));

  assert.deepEqual(assets.filter((f) => /^worker-/.test(f)), [], "no core worker");
  assert.deepEqual(assets.filter((f) => f.endsWith(".wasm")), [], "no wasm (SQLite's, iroh's)");
  assert.deepEqual(assets.filter(hasForbiddenRendererAsset), [], "none of the chats' renderers, SQLite or iroh");

  // What the first screen waits on: the page's script, what it imports at once, and one language's words.
  const html = readFileSync(join(out, "index.html"), "utf8");
  assert.match(html, /<meta name="referrer" content="no-referrer"\s*\/?>/);
  const entry = /<script type="module"[^>]*src="\/assets\/([^"]+\.js)"/.exec(html)?.[1];
  assert.ok(entry, "the page's script");
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const code = readFileSync(join(out, "assets", file), "utf8");
    // (static imports only: `import … from"./x.js"` and bare `import"./x.js"`)
    for (const m of code.matchAll(/\bimport\s*(?:[\w${},*\s]+from\s*)?["']\.\/([\w.-]+\.js)["']/g)) walk(m[1]!);
  };
  walk(entry);
  for (const m of html.matchAll(/<link rel="modulepreload"[^>]*href="\/assets\/([^"]+\.js)"/g)) walk(m[1]!);
  const size = (f: string) => readFileSync(join(out, "assets", f)).length;
  const first = [...seen].reduce((n, f) => n + size(f), 0);
  for (const lang of LANGS) {
    const words = assets.filter((f) => new RegExp(`^${lang}-[\\w-]{8}\\.js$`).test(f));
    assert.equal(words.length, 1, `${lang}'s words, a file of their own`);
    const code = readFileSync(join(out, "assets", words[0]!), "utf8");
    assert.match(code, /"web-pages\.admin\.title":/, `${lang} says the console's words`);
    for (const key of ["core-misc.cloud.invalid_email", "core-misc.cloud.too_many_members", "core-logic.accounts.session_expired", "web-pages.settings.l4es.prefix"]) assert.ok(code.includes(`"${key}":`), `${lang}: ${key}`);
    assert.doesNotMatch(code, /"android-settings\.|"station\.refused\.|"web-main\.chat\./, `${lang} says only the console's`);
    const total = first + size(words[0]!);
    assert.ok(total < 400 * 1024, `${lang}: ${(total / 1024).toFixed(1)} KB on the first screen's way`);
  }
  // (no language's words in the page's own script)
  for (const f of seen) assert.doesNotMatch(readFileSync(join(out, "assets", f), "utf8"), /"web-pages\.admin\.title":/, f);

  const headers = readFileSync(join(out, "_headers"), "utf8");
  assert.doesNotMatch(headers, /immutable/, "a missing file answered with the page would be kept for good");
  assert.match(headers, /^\/build\.json\n {2}Cache-Control: no-store$/m);

  await t.test("withdrawing a pending email and editing its permissions block each other and recover on failure", { skip: !process.env.CHROMIUM_PATH }, async (t) => {
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH! });
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: "zh-CN", offline: true, serviceWorkers: "block" });
    const origin = "https://admin.example.invalid";
    const email = "pending@example.invalid", detail = "/users/" + encodeURIComponent("email:" + email);
    const now = 1_750_000_000;
    const row = { email, added_at: now - 100, may_create: true, beta: false };
    await page.clock.setFixedTime(now * 1000);
    await page.addInitScript((now) => {
      localStorage.setItem("stillfail.signedIn", JSON.stringify([{
        sub: "op", email: "op@example.invalid", name: "Op", picture: "", access: "a", refresh: "r", accessExpires: now + 3600,
      }]));
    }, now);
    await page.routeWebSocket("**/*", () => {});
    await page.route("**/*", (route, request) => {
      const { origin: host, pathname: path } = new URL(request.url());
      if (host !== origin || request.method() !== "GET") return route.abort();
      if (path === "/users") return route.fulfill({ contentType: "text/html", body: html });
      if (path.startsWith("/assets/") && assets.includes(path.slice(8))) return route.fulfill({ path: join(out, path) });
      if (["/wordmark.svg", "/wordmark-dark.svg", "/favicon.svg", "/favicon-32.png"].includes(path)) return route.fulfill({ path: join(out, path) });
      if (path === "/v1/admin/me") return route.fulfill({ json: { pages: true } });
      if (path === "/v1/admin/users") return route.fulfill({ json: {
        now, users: [], pending: [row], total: 1, all: 1, counts: { all: 1, pending: 1, creators: 1 },
        filter: "all", sort: "seen", has_more: false, next_cursor: null,
      } });
      if (path === "/v1/admin" + detail) return route.fulfill({ json: { pending: row } });
      return route.abort();
    });
    const writes: unknown[] = [];
    page.on("request", (r) => { if (r.method() === "POST") writes.push([r.url(), r.postDataJSON()]); });
    await page.goto(origin + "/users");
    await page.locator('main a[href="' + detail + '"]').click();
    const pane = page.locator("main aside").filter({ hasText: email });
    const words = (await import("../web/admin-build.ts")).catalog("zh");
    const label = (key: string) => ({ name: String(words["web-pages.admin." + key]), exact: true });
    const remove = pane.getByRole("button", label("pending.remove"));
    const standard = pane.getByRole("switch", label("user.mayCreate"));
    const beta = pane.getByRole("switch", label("user.beta"));
    const controls = [remove, standard, beta];
    const state = async () => ({
      busy: await remove.getAttribute("aria-busy") === "true",
      disabled: await Promise.all(controls.map((c) => c.evaluate((el) => el.matches(":disabled")))),
      checked: await Promise.all([standard, beta].map((c) => c.getAttribute("aria-checked"))),
    });
    const idle = { busy: false, disabled: [false, false, false], checked: ["true", "false"] };
    assert.deepEqual(await state(), idle);
    const pending = origin + "/v1/admin/pending";
    // With a fresh token, a click starts fetch in the same turn. Check it in the page, independent of route delivery.
    const submitted = await page.evaluateHandle(() => {
      const posts: string[] = [];
      const send = window.fetch.bind(window);
      window.fetch = (input, init) => {
        if (init?.method === "POST") posts.push(String(input));
        return send(input, init);
      };
      return posts;
    });
    const expected: string[] = [];
    const held = [];
    for (const source of controls) {
      const url = source === remove ? pending + "/remove" : pending;
      const release = Promise.withResolvers<void>();
      await page.route(url, async (route, request) => {
        if (request.method() !== "POST") return route.abort();
        await release.promise;
        await route.fulfill({ status: 503, json: { error: "fixture_failed" } });
      }, { times: 1 });
      try {
        await source.click();
        expected.push(url);
        assert.deepEqual(await submitted.jsonValue(), expected, "each click starts its own POST");
        // Synchronize on the initiating control only. Sample its peers before releasing the write.
        const active = source.and(page.locator(":disabled"));
        assert.equal(await active.getAttribute(source === remove ? "aria-busy" : "aria-checked"), source === standard ? "false" : "true");
        held.push(await state());
      } finally {
        release.resolve();
      }
      await source.click({ trial: true });
      assert.deepEqual(await state(), idle);
      for (const peer of controls) if (peer !== source) await peer.click({ trial: true });
    }
    assert.deepEqual(writes, [[pending + "/remove", { email }], [pending, { email, may_create: false }], [pending, { email, beta: true }]]);
    assert.deepEqual(held, [
      { ...idle, busy: true, disabled: [true, true, true] },
      { ...idle, disabled: [true, true, false], checked: ["false", "false"] },
      { ...idle, disabled: [true, false, true], checked: ["true", "true"] },
    ]);
  });

  // Guard the detail pane against flex shrinking and broken single-line ellipsis truncation.
  const css = assets.filter((f) => f.endsWith(".css")).map((f) => readFileSync(join(out, "assets", f), "utf8")).join("\n");
  const rulesFor = (pattern: RegExp) => [...css.matchAll(pattern)].map((m) => m[1]!).join(";");
  const detailChild = rulesFor(/\.console_detail__[\w-]+\s*>\s*\*\{([^}]*)\}/g);
  const switchRow = rulesFor(/\.parts_switchRow__[\w-]+\{([^}]*)\}/g);
  const switchRowText = rulesFor(/\.parts_switchRowText__[\w-]+\{([^}]*)\}/g);
  const grow = rulesFor(/\.console_grow__[\w-]+\{([^}]*)\}/g);
  const growStack = rulesFor(/\.console_growStack__[\w-]+\{([^}]*)\}/g);
  assert.match(detailChild, /\bflex-shrink:\s*0\b/, "detail pane children keep their own height while scrolling");
  assert.match(switchRow, /\bflex-shrink:\s*0\b/, "switch rows never shrink below their wrapped text height");
  assert.match(switchRowText, /\bmin-width:\s*0\b/, "switch row text may shrink horizontally to wrap cleanly");
  assert.match(grow, /\btext-overflow:\s*ellipsis\b/, "single-line grow spans truncate with an ellipsis");
  assert.doesNotMatch(grow, /\bdisplay:\s*grid\b/, "single-line grow spans stay non-grid so ellipsis applies");
  assert.match(growStack, /\bdisplay:\s*grid\b/, "stacked title/hint rows keep grid layout");
});
