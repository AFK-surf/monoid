// Run with CHROMIUM_PATH as for web/test/connect.test.mjs. Only the organization list and preview are fixtures.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { build } from "vite";
import { catalog } from "../web/admin-build.ts";

test("the adoption hint follows the station switch and the organization's BYOD policy", { skip: !process.env.CHROMIUM_PATH }, async (t) => {
  const out = mkdtempSync(join(tmpdir(), "adoption-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  await build({
    configFile: new URL("../web/vite.config.ts", import.meta.url).pathname,
    mode: "cloud-admin", logLevel: "error", build: { outDir: out, emptyOutDir: true },
    plugins: [{
      name: "adoption-dialog", enforce: "pre",
      load(id) {
        if (id.endsWith("/admin/shared.tsx")) return `
          export const PATH = {};
          export const useKept = () => ({ value: { orgs: [{
            id: "acme", name: "Acme Ops", status: "active", platform_access_until: 4102444800,
            allow_byod_station: location.search === "?byod"
          }] } });`;
        if (id.endsWith("/admin/api.ts")) return `
          export const admin = { previewAdoptWorkspace: async () => ({
            guests: [], unclaimed_stations: [{ id: "studio", name: "Studio Mac" }]
          }) };`;
        if (id.endsWith("/admin/main.tsx")) return `
          import "../styles/index.ts";
          import { render } from "preact";
          import { Tooltip } from "radix-ui";
          import { ToastProvider } from "@stillfail/ui/toast.tsx";
          import { loadWords } from "./words.ts";
          import { AdoptWorkspaceDialog } from "./org-migration-dialogs.tsx";
          await loadWords("zh");
          render(<ToastProvider><Tooltip.Provider><AdoptWorkspaceDialog account={{sub: "lin", email: "lin@example.com"}}
            fixedWorkspace={{id: "design", name: "Design"}} onClose={() => {}} /></Tooltip.Provider></ToastProvider>, document.getElementById("app"));`;
      },
    }],
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH! });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", colorScheme: "light" });
  page.on("pageerror", (error) => console.error(error));
  page.setDefaultTimeout(5000);
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ path: join(out, path === "/" ? "index.html" : path) });
  });
  const words = catalog("zh");
  const hint = page.getByText(String(words["web-pages.admin.orgs.claimByodHint"]), { exact: true });
  const claim = page.getByRole("switch", { name: String(words["web-pages.admin.orgs.claim"]) });
  for (const byod of [false, true]) {
    await page.goto("https://admin.example.com/" + (byod ? "?byod" : ""));
    const stations = page.getByText("未纳管工作站（1）：");
    assert.equal(await stations.textContent(), "未纳管工作站（1）： Studio Mac");
    assert.ok(await stations.isVisible());
    assert.ok(await stations.getByText("Studio Mac", { exact: true }).isVisible());
    assert.equal(await hint.isVisible(), !byod);
    assert.ok(await page.getByRole("button", { name: String(words["web-pages.admin.orgs.confirmAdopt"]) }).isEnabled());
    await claim.click();
    assert.equal(await claim.getAttribute("aria-checked"), "true");
    assert.equal(await hint.isVisible(), false);
  }
});
