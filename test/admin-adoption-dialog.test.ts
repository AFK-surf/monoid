// Run with CHROMIUM_PATH as for web/test/connect.test.mjs. The organization list and preview are fixtures.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { build } from "vite";
import { catalog } from "../web/admin-build.ts";

test("organization navigation, quotas and adoption follow the selected organization and policy", { skip: !process.env.CHROMIUM_PATH }, async (t) => {
  const out = mkdtempSync(join(tmpdir(), "adoption-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  await build({
    configFile: new URL("../web/vite.config.ts", import.meta.url).pathname,
    mode: "cloud-admin", logLevel: "error", build: { outDir: out, emptyOutDir: true },
    plugins: [{
      name: "adoption-dialog", enforce: "pre",
      load(id) {
        if (id.endsWith("/admin/store.ts")) return `
          import { decorateTimes } from "./time.ts";
          export const useView = () => ({ value: decorateTimes({ orgs: [{
            id: "acme", name: "Acme Ops", status: "active", platform_access_until: 4102444800,
            max: { seats: 50, workspaces: 20, stations: 20, rigs: 20 },
            used: { seats: 18, workspaces: 4, stations: 12, rigs: 5 },
            allow_byod_station: location.search === "?byod"
          }] }, Date.now(), 0) });`;
        if (id.endsWith("/admin/api.ts")) return `
          export const admin = { previewAdoptWorkspace: async () => ({
            guests: [], shared_stations: location.search === "?shared" ? [{ id: "lab", name: "Lab" }] : [], unclaimed_stations: [{ id: "studio", name: "Studio Mac" }]
          }) };`;
        if (id.endsWith("/admin/main.tsx")) return `
          import "../styles/index.ts";
          import { render } from "preact";
          import { Tooltip } from "radix-ui";
          import { ToastProvider } from "@stillfail/ui/toast.tsx";
          import { loadWords } from "./words.ts";
          import { AdminEnterpriseContext } from "./enterprise.ts";
          import { LOCAL_ADMIN_ENTERPRISE } from "./local-enterprise.tsx";
          import { Console } from "./console.tsx";
          import { AdoptWorkspaceDialog } from "./org-migration-dialogs.tsx";
          await loadWords("zh");
          const account = { sub: "lin", email: "lin@example.com" };
          render(<ToastProvider><Tooltip.Provider><AdminEnterpriseContext.Provider value={LOCAL_ADMIN_ENTERPRISE}><Console account={account} /></AdminEnterpriseContext.Provider>
            {location.search && <AdoptWorkspaceDialog account={account}
            fixedWorkspace={{id: "design", name: "Design"}} onClose={() => {}} />}</Tooltip.Provider></ToastProvider>, document.getElementById("app"));`;
      },
    }],
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH! });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", colorScheme: "light", timezoneId: "UTC" });
  page.on("pageerror", (error) => console.error(error));
  page.setDefaultTimeout(5000);
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ path: join(out, path === "/orgs" ? "index.html" : path) });
  });
  const words = catalog("zh");
  const hint = page.getByText(String(words["web-pages.admin.orgs.claimByodHint"]), { exact: true });
  const claim = page.getByRole("switch", { name: String(words["web-pages.admin.orgs.claim"]) });
  for (const byod of [false, true]) {
    await page.goto("https://admin.example.com/orgs" + (byod ? "?byod" : "?adopt"));
    const label = String(words["web-pages.admin.orgs.unclaimed"]).replace("{n}", "1");
    const stations = page.getByText(label, { exact: true }).locator("..");
    assert.equal(await stations.textContent(), label + "Studio Mac");
    assert.ok(await stations.isVisible());
    assert.ok(await stations.getByText("Studio Mac", { exact: true }).isVisible());
    assert.equal(await hint.isVisible(), !byod);
    if (!byod) {
      assert.ok(await stations.locator("..").getByText(String(words["web-pages.admin.orgs.claimByodHint"])).isVisible());
      assert.ok(await stations.evaluate((el) => el.getBoundingClientRect().left > el.parentElement!.getBoundingClientRect().left));
    }
    assert.ok(await page.getByRole("button", { name: String(words["web-pages.admin.orgs.confirmAdopt"]) }).isEnabled());
    await claim.click();
    assert.equal(await claim.getAttribute("aria-checked"), "true");
    assert.equal(await hint.isVisible(), false);
  }
  const word = (key: string) => String(words["web-pages.admin." + key]);
  const button = (key: string) => page.getByRole("button", { name: word(key), exact: true });
  await page.goto("https://admin.example.com/orgs?shared");
  await button("orgs.previewAgain").click();
  await page.goto("https://admin.example.com/orgs");
  assert.ok(await button("orgs.enter").isEnabled());
  const columns = () => page.locator("section dl").first().evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
  assert.equal(await columns(), 4);
  const nav = page.getByRole("navigation");
  assert.deepEqual(await nav.getByRole("heading").allTextContents(), ["nav.tenants", "nav.infrastructure", "nav.security"].map(word));
  assert.equal(await nav.locator('[href="/workspaces"]').innerText(), word("workspaces"));
  assert.equal(await nav.locator('[href="/orgs"] svg rect').count(), 1);
  assert.ok(await page.getByText("2100-01-01 00:00", { exact: false }).isVisible());
  assert.notEqual(await button("orgs.enter").getAttribute("class"), await button("orgs.edit").getAttribute("class"));
  assert.equal(await button("orgs.adopt").count(), 0);
  await page.locator('section button[aria-haspopup="menu"]').click();
  assert.deepEqual(await page.getByRole("menuitem").allTextContents(), ["orgs.import", "orgs.adopt"].map(word));
  await page.keyboard.press("Escape");
  for (const action of ["orgs.create", "orgs.edit"]) {
    await button(action).click();
    const dialog = page.getByRole("dialog");
    const inputs = dialog.locator('input[inputmode="numeric"]');
    assert.equal(await inputs.count(), 0);
    await dialog.getByRole("radio", { name: word("orgs.size.custom"), exact: true }).click();
    assert.equal(await inputs.count(), 4);
    assert.equal(await inputs.first().inputValue(), "50");
    await dialog.getByRole("radio", { name: word("orgs.size.medium"), exact: true }).click();
    assert.equal(await inputs.count(), 0);
    await button("orgs.customize").click();
    assert.equal(await inputs.first().inputValue(), "200");
    await page.keyboard.press("Escape");
  }
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.goto("https://admin.example.com/orgs");
    await button("orgs.edit").click();
    const toggle = page.getByRole("dialog").getByRole("switch", { checked: true });
    const [track, thumb] = await toggle.evaluate((el) => [
      getComputedStyle(el).backgroundColor, getComputedStyle(el.querySelector("span")!).backgroundColor,
    ]);
    assert.notEqual(track, thumb, colorScheme);
    await page.keyboard.press("Escape");
  }
  await page.setViewportSize({ width: 390, height: 900 });
  assert.equal(await columns(), 2);
});

test("the five admin catalogs keep the same keys, placeholders and preview action", () => {
  const admin = (words: Record<string, unknown>) => Object.entries(words)
    .filter(([key]) => key.startsWith("web-pages.admin."))
    .map(([key, value]) => [key, [...new Set(JSON.stringify(value).match(/\{\w+\}/g))].sort()]);
  const reference = admin(catalog("zh"));
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"] as const) {
    const words = catalog(lang);
    assert.deepEqual(admin(words), reference, lang);
    const previewAgain = words["web-pages.admin.orgs.previewAgain"];
    assert.equal(typeof previewAgain, "string", lang);
    assert.ok((previewAgain as string).trim().length > 0, lang);
    for (const [key, value] of Object.entries(words)) {
      if (key.startsWith("web-pages.admin.")) assert.doesNotMatch(JSON.stringify(value), /sfopk_|sfpk_|代签发|平台运维|平台运营|入组(?!织)| · /, lang + ": " + key);
    }
  }
});
