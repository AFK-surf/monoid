// Run with node --test web/test/connect.test.mjs and CHROMIUM_PATH set to a local Chromium.
// Bundle the page with the web's styles. Only the core and sign-in boundary are replaced.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join, resolve } from "node:path";
import preact from "@preact/preset-vite";
import { vanillaExtractPlugin } from "@vanilla-extract/vite-plugin";
import { chromium } from "playwright-core";
import { build } from "vite";
import { uiAlias } from "../ui/alias.ts";

const root = resolve(import.meta.dirname, "..");
const account = { sub: "a", email: "lin@example.com" };
const second = { sub: "b", email: "kai@example.com" };
const home = { id: "home", name: "Studio", role: "owner" };
const org = { id: "acme", name: "Acme Ops", allow_byod_station: false };
const team = { id: "team", name: "Design", role: "admin", org };
const agent = { org: org.id, org_name: org.name, mode: "agent", workspace: team.id, workspace_name: team.name, pool: null, pool_name: null };
const inventory = { ...agent, workspace: null, workspace_name: null };
const compute = { ...inventory, mode: "compute", pool: "gpu", pool_name: "GPU East" };
const targets = [agent, inventory, compute];
const back = "https://console.example.com/connect/station";

async function bundle() {
  const result = await build({
    configFile: false, root, publicDir: false, logLevel: "warn",
    resolve: { alias: [uiAlias], dedupe: ["preact"] },
    plugins: [preact({ prefreshEnabled: false }), vanillaExtractPlugin(), {
      name: "connect-fixture", enforce: "pre",
      load(id) {
        if (id === join(root, "src/core/react.ts")) return "export const core = () => window.client";
        if (id === join(root, "src/pages/core.ts")) return `
          export const takeSignedIn = async () => {};
          export const accounts = async () => window.accounts;
          export const signInHere = () => "/login";`;
        if (id === join(root, "src/main.tsx")) return `
          import "./styles/global.css.ts";
          import { show } from "./pages/connect.tsx";
          show(document.getElementById("app"));`;
      },
    }],
    build: { write: false, cssCodeSplit: false, rollupOptions: { input: join(root, "src/main.tsx") } },
  });
  const { output } = result;
  return {
    script: output.find((file) => file.isEntry).code,
    css: output.find((file) => file.fileName.endsWith(".css")).source,
  };
}

test("connect station choices and form_post", async (t) => {
  const { script, css } = await bundle();
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ deviceScaleFactor: 2, locale: "zh-CN", colorScheme: "light" });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => console.error(error));
  await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="app"></div>' }));
  const radios = page.locator('input[type="radio"]');
  async function open({ workspaces = [team, home], replies = [{ targets }], provision = true, deferred = false, expectError = false } = {}) {
    await page.goto("https://app.example.com/connect/station?state=demo&name=Fleet&return=" + encodeURIComponent(back) + (provision ? "&mode=provision" : ""));
    await page.evaluate(({ account, second, workspaces, replies }) => {
      window.accounts = [account, second].slice(0, replies.length);
      window.calls = [];
      window.client = {
        subscribe({ topic }, receive) {
          if (topic !== "workspaces") throw new Error(topic);
          receive(window.accounts.map((account, i) => ({ account, loaded: true, workspaces: i ? [] : workspaces })));
          return () => {};
        },
        async call(name, params) {
          window.calls.push([name, params]);
          if (name === "org.provisionTargets") {
            const reply = replies[window.accounts.findIndex((a) => a.sub === params.account)];
            if (reply === "pending") return new Promise((resolve) => { window.resolveTargets = resolve; });
            if (reply === 404) throw Object.assign(new Error("not_found"), { code: "not_found" });
            if (reply === 500) throw Object.assign(new Error("boom"), { code: "http_500" });
            return reply;
          }
          if (name === "workspace.enroll") return { command: "join-demo" };
          return { key: name === "org.createProvisionKey" ? "sfopk_demo" : "sfpk_demo", lock: "head" };
        },
      };
      HTMLFormElement.prototype.submit = function () {
        window.posted = [this.action, this.method, Object.fromEntries(new FormData(this))];
      };
    }, { account, second, workspaces, replies });
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: script, type: "module" });
    if (deferred) {
      await page.waitForFunction(() => typeof window.resolveTargets === "function");
      assert.equal(await radios.count(), 0);
      await page.evaluate(() => window.resolveTargets({ targets: [] }));
    }
    if (!expectError) await radios.first().waitFor();
  }
  async function submit(call, fields) {
    await page.locator('button[type="submit"]').click();
    await page.waitForFunction(() => window.posted);
    assert.deepEqual(await page.evaluate(() => window.posted), [back, "post", { state: "demo", ...fields }]);
    assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), call);
  }
  await t.test("managed agent, inventory, compute and independent workspace", async () => {
    await open({ workspaces: [team, { ...team, id: "hidden", name: "Research" }, home] });
    assert.equal(await radios.count(), 4);
    await radios.first().check();
    for (const [width, height] of [[390, 844], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      await page.mouse.move(0, 0);
      const bounds = await page.evaluate(() => {
        const el = document.querySelector("main");
        return [el.scrollWidth, el.scrollHeight, el.querySelector("form").getBoundingClientRect().bottom];
      });
      if (process.env.CONNECT_SHOTS) await page.screenshot({ path: join(process.env.CONNECT_SHOTS, `connect-${width}.png`) });
      assert.ok(bounds[0] <= width && bounds[1] <= height && bounds[2] <= height);
    }
    await page.locator("#connect-name").fill("  ");
    assert.ok(await page.locator('button[type="submit"]').isDisabled());
    await page.locator("#connect-name").fill(" Fleet ");
    await submit(["org.createProvisionKey", { account: "a", org: "acme", name: "Fleet", mode: "agent", workspace: "team" }],
      { provision_key: "sfopk_demo", workspace: "team", workspace_name: "Design" });
  });
  for (const target of [inventory, compute]) {
    await t.test(target.mode + " pool omits lock and workspace", async () => {
      await open({ workspaces: [], replies: [[target]] });
      assert.ok(await radios.first().isChecked());
      await submit(["org.createProvisionKey", { account: "a", name: "Fleet", org: "acme", mode: target.mode, ...(target.pool ? { pool: "gpu" } : {}) }],
        { provision_key: "sfopk_demo" });
    });
  }
  await t.test("an empty organization name leaves the mode as plain text", async () => {
    await open({ workspaces: [], replies: [[{ ...agent, org_name: "" }]] });
    assert.equal(await page.locator("fieldset label > span > span:last-child").innerHTML(), "Agent 工作区");
  });
  await t.test("provision choices show the organization, mode and account without middle dots", async () => {
    await open({ workspaces: [], replies: [{ targets: [agent, inventory] }, { targets: [compute] }] });
    const labels = await page.locator("fieldset label").allInnerTexts();
    const expected = [
      [team.name, org.name, "Agent 工作区", account.email],
      [org.name, "组织工作站池", account.email],
      [compute.pool_name, org.name, "算力池", second.email],
    ];
    assert.equal(labels.length, expected.length);
    for (const [i, label] of labels.entries()) {
      assert.doesNotMatch(label, /·/);
      for (const part of expected[i]) assert.ok(label.includes(part), label);
    }
  });
  await t.test("the second account's organization target replaces the duplicate BYOD choice", async () => {
    await open({ workspaces: [{ ...team, org: { ...org, allow_byod_station: true } }], replies: [404, { targets: [agent] }] });
    assert.equal(await radios.count(), 1);
    assert.match(await page.locator("fieldset").innerText(), /kai@example.com/);
    assert.deepEqual(await page.evaluate(() => window.calls), [["org.provisionTargets", { account: "a" }], ["org.provisionTargets", { account: "b" }]]);
    await submit(["org.createProvisionKey", { account: "b", org: "acme", name: "Fleet", mode: "agent", workspace: "team" }],
      { provision_key: "sfopk_demo", workspace: "team", workspace_name: "Design" });
  });
  await t.test("workspace choices wait for the last account", async () => {
    await open({ replies: [[], "pending"], deferred: true });
    assert.equal(await radios.count(), 1);
    assert.ok(await radios.first().isChecked());
  });
  await t.test("a server error shows the failure instead of an empty destination list", async () => {
    await open({ workspaces: [], replies: [500], expectError: true });
    await page.getByText(/无法加载接入目标：boom。请刷新重试/).waitFor();
    assert.equal(await radios.count(), 0);
    assert.equal(await page.locator('main a[href="/"]').count(), 1);
  });
  await t.test("old cloud keeps independent workspace and its lock", async () => {
    await open({ replies: [404] });
    assert.equal(await radios.count(), 1);
    await submit(["workspace.createProvisionKey", { account: "a", workspace: "home", name: "Fleet" }],
      { provision_key: "sfpk_demo", workspace: "home", workspace_name: "Studio", lock: "head" });
  });
  await t.test("single machine still enrolls with no organization lookup", async () => {
    await open({ provision: false, workspaces: [team] });
    assert.deepEqual(await page.evaluate(() => window.calls), []);
    await submit(["workspace.enroll", { account: "a", workspace: "team", name: "Fleet" }], { command: "join-demo" });
  });
  await t.test("short landscape viewport scrolls both non-provision and provision StandPage without clipping top", async () => {
    const many = Array.from({ length: 6 }, (_, i) => ({ id: `ws-${i}`, name: `Workspace ${i}`, role: "owner" }));
    for (const provision of [false, true]) {
      await open({ provision, workspaces: many, replies: [{ targets }] });
      await page.setViewportSize({ width: 844, height: 300 });
      const topMetrics = await page.evaluate(() => {
        const main = document.querySelector("main");
        main.scrollTop = 0;
        const h1 = main.querySelector("h1").getBoundingClientRect();
        return {
          clientHeight: main.clientHeight,
          scrollHeight: main.scrollHeight,
          h1Top: h1.top,
        };
      });
      assert.ok(topMetrics.scrollHeight > topMetrics.clientHeight, `provision=${provision} should overflow vertically`);
      assert.ok(topMetrics.h1Top >= 0, `provision=${provision} h1 clipped above scrollTop=0 (${topMetrics.h1Top})`);

      const bottomMetrics = await page.evaluate(() => {
        const main = document.querySelector("main");
        main.scrollTop = main.scrollHeight;
        const btn = main.querySelector('button[type="submit"]').getBoundingClientRect();
        return { scrollTop: main.scrollTop, btnBottom: btn.bottom };
      });
      assert.ok(bottomMetrics.scrollTop > 0, `provision=${provision} should scroll`);
      assert.ok(bottomMetrics.btnBottom <= 300, `provision=${provision} submit button unreachable (${bottomMetrics.btnBottom})`);
    }
  });
});
