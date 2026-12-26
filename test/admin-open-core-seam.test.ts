import "./admin-words.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { build } from "vite";
import { catalog, keysIn, said } from "../web/admin-build.ts";
import { getAdminEnterprise, NO_ADMIN_ENTERPRISE, setAdminEnterprise } from "../web/src/admin/enterprise.ts";
import { cloudError } from "../web/src/admin/api.ts";
import { adminListsForWrite } from "../web/src/admin/store.ts";

test("only the enterprise runtime handles organization writes and refusals", () => {
  const previous = getAdminEnterprise();
  const path = "/v1/admin/orgs/o/adopt";
  const code = "org_byod_required";
  try {
    assert.equal(previous, NO_ADMIN_ENTERPRISE);
    setAdminEnterprise(NO_ADMIN_ENTERPRISE);
    assert.notDeepEqual(adminListsForWrite(path), ["orgs", "workspaces", "users"]);
    assert.equal(cloudError(code, 409).message, code);
    setAdminEnterprise({
      extraErrorWords: { [code]: "web-pages.admin.ws.adopt" },
      listsForWrite: (p) => (p === path ? ["orgs", "workspaces", "users"] : null),
    });
    assert.deepEqual(adminListsForWrite(path), ["orgs", "workspaces", "users"]);
    assert.equal(cloudError(code, 409).message, catalog("zh")["web-pages.admin.ws.adopt"]);
    setAdminEnterprise({ extraErrorWords: { forbidden: "ignored" }, listsForWrite: () => [] });
    assert.equal(cloudError("forbidden", 403).message, catalog("zh")["core-misc.cloud.forbidden"]);
    assert.deepEqual(adminListsForWrite("/v1/admin/users/lin"), []);
  } finally {
    setAdminEnterprise(previous);
  }
});

test("catalog overlays keep core keys, supply fallback words and reject malformed JSON", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "admin-words-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "en"));
  const key = "example.enterprise.title";
  const file = join(dir, "en", "example.json");
  writeFileSync(file, JSON.stringify({ [key]: "Enterprise" }));
  const en = catalog("en", undefined, [dir]);
  assert.ok(en["web-pages.admin.title"]);
  assert.ok(keysIn(['t("example.enterprise.title")'], Object.keys(en)).has(key));
  assert.equal(said({ en, zh: {}, "zh-TW": {}, ja: catalog("ja", undefined, [dir]), ko: {} }, "ja", key), "Enterprise");
  writeFileSync(file, "{");
  assert.throws(() => catalog("en", undefined, [dir]), SyntaxError);
});

test("the console and workspace pane show organization controls only with an enterprise plugin", { skip: !process.env.CHROMIUM_PATH }, async (t) => {
  const out = mkdtempSync(join(tmpdir(), "admin-seam-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  await build({
    configFile: new URL("../web/vite.config.ts", import.meta.url).pathname,
    mode: "cloud-admin", logLevel: "error", build: { outDir: out, emptyOutDir: true },
    plugins: [{
      name: "admin-enterprise-fixture", enforce: "pre",
      load(id) {
        if (id.endsWith("/admin/store.ts")) return `
          export const afterWrite = async () => {};
          export const useView = ({ topic, id, list }) => topic === "adminItem" && list === "users" ? { value: {
            id, title: "Lin", email: "lin@example.com", person: { name: "Lin", email: "lin@example.com", picture: "" },
            admin: false, admission: "Code", code: null, mayCreate: false, mayCreateHint: "", mayCreateFixed: false,
            beta: false, blocked: false, workspaces: [{ id: "free", name: "Design", line: "Owner · 1 person" }],
          } } : topic === "adminItem" ? { value: {
            id, title: "Design", people: "1", members: [], invitations: [],
            org: id === "owned" ? { id: "o", name: "Studio" } : undefined,
            stations: [{ id: "s", name: "Lab", state: "offline" }]
          } } : topic === "adminList" && list === "users" ? { value: {
            total: 1, found: 1, filter: "all", filters: [], sort: "seen", sorts: [], more: false,
            rows: [{ id: "u1", title: "Lin", line: "lin@example.com", marks: [] }],
          } } : {};`;
        if (id.endsWith("/admin/main.tsx")) return `
          import "../styles/index.ts";
          import { render } from "preact";
          import { Tooltip } from "radix-ui";
          import { ToastProvider } from "@stillfail/ui/toast.tsx";
          import { loadWords } from "./words.ts";
          import { Console } from "./console.tsx";
          import { AdminEnterpriseContext, NO_ADMIN_ENTERPRISE, setAdminEnterprise } from "./enterprise.ts";
          import { cloudError } from "./api.ts";
          import { t } from "../i18n.ts";
          const fixturePlugin = {
            navItem: { to: "/orgs", icon: () => null, label: () => "Orgs" },
            route: { path: "/orgs", load: async () => ({ default: () => <div>Orgs</div> }) },
            extraErrorWords: { org_byod_required: "web-pages.admin.ws.adopt" },
            WorkspaceOrgActions: ({ workspace }) => (
              <button type="button">{t(workspace.org ? "web-pages.admin.ws.claim" : "web-pages.admin.ws.adopt")}</button>
            ),
          };
          await loadWords("zh");
          const plugin = location.search === "?local" ? fixturePlugin : NO_ADMIN_ENTERPRISE;
          setAdminEnterprise(plugin);
          document.title = cloudError("org_byod_required", 409).message;
          render(<ToastProvider><Tooltip.Provider><AdminEnterpriseContext.Provider value={plugin}>
            <Console account={{ sub: "lin", email: "lin@example.com" }} />
          </AdminEnterpriseContext.Provider></Tooltip.Provider></ToastProvider>, document.getElementById("app"));`;
      },
    }],
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH! });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN" });
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ path: join(out, path.startsWith("/workspaces/") || path.startsWith("/users/") ? "index.html" : path) });
  });
  const words = catalog("zh");
  for (const local of [false, true]) {
    for (const id of ["free", "owned"]) {
      await page.goto("https://admin.example.com/workspaces/" + id + (local ? "?local" : ""));
      const expected = local ? (id === "free" ? "adopt" : "claim") : null;
      // The pane and its optional actions finish loading independently.
      await page.evaluate((label) => new Promise<void>((resolve) => {
        const observer = new MutationObserver(check);
        function check() {
          const pane = document.querySelector("aside");
          if (!pane?.textContent?.includes("Design")) return;
          if (label && !Array.from(pane.querySelectorAll("button")).some((b) => b.textContent?.trim() === label)) return;
          observer.disconnect();
          resolve();
        }
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        check();
      }), expected ? String(words["web-pages.admin.ws." + expected]) : null);
      assert.ok(await page.getByText("Design", { exact: true }).isVisible());
      assert.equal(await page.title(), local ? words["web-pages.admin.ws.adopt"] : "org_byod_required");
      assert.equal(await page.locator('nav a[href="/orgs"]').count(), Number(local));
      if (id === "owned") assert.ok(await page.getByText("Studio", { exact: true }).isVisible());
      for (const action of ["adopt", "claim"]) {
        const button = page.getByRole("button", { name: String(words["web-pages.admin.ws." + action]), exact: true });
        if (action === expected) assert.ok(await button.isVisible());
        else assert.equal(await button.count(), 0);
      }
    }
  }
  await t.test("list searches keep literal percent escapes when typed and reloaded", async () => {
    await page.goto("https://admin.example.com/workspaces/free?filter=all&sort=created");
    const search = page.getByRole("searchbox");
    const text = "report%20%2B.txt";
    await search.fill(text);
    await page.waitForURL((url) => url.searchParams.has("q"));
    const url = new URL(page.url());
    assert.equal(url.searchParams.get("q"), text);
    assert.equal(url.searchParams.get("filter"), "all");
    assert.equal(url.searchParams.get("sort"), "created");
    assert.equal(await search.inputValue(), text);
    await page.reload();
    assert.equal(await search.inputValue(), text);
  });
  await t.test("switching lists never links a user as a workspace while the workspace list loads", async () => {
    await page.goto("https://admin.example.com/workspaces/free");
    await page.locator('nav a[href="/users"]').click();
    assert.equal(await page.locator('main a[href="/users/u1"]').count(), 1);
    await page.locator('nav a[href="/workspaces"]').click();
    assert.equal(await page.locator('nav a[href="/workspaces"][aria-current="page"]').count(), 1);
    assert.equal(await page.locator('main a[href="/workspaces/u1"]').count(), 0);
  });
  await t.test("opening a workspace from a user detail pane drops user list query parameters", async () => {
    await page.goto("https://admin.example.com/users/u1?q=lin%40example.com&filter=creators&sort=workspaces");
    const wsLink = page.locator("aside a", { hasText: "Design" });
    assert.equal(await wsLink.getAttribute("href"), "/workspaces/free");
    assert.equal(
      await page.locator(`aside a[aria-label="${String(words["common.close"])}"]`).getAttribute("href"),
      "/users?q=lin%40example.com&filter=creators&sort=workspaces",
    );
    await wsLink.click();
    await page.waitForURL("https://admin.example.com/workspaces/free");
    assert.equal(page.url(), "https://admin.example.com/workspaces/free");
    assert.equal(await page.getByRole("searchbox").inputValue(), "");
  });
});
