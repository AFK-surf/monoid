// Run with: CHROMIUM_PATH=/usr/bin/google-chrome node --test web/test/connect-comma.test.mjs
// Optional screenshot capture: CONNECT_COMMA_SHOTS=/path/to/dir CHROMIUM_PATH=/usr/bin/google-chrome node --test web/test/connect-comma.test.mjs
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { test } from "node:test";
import { join, resolve } from "node:path";
import preact from "@preact/preset-vite";
import { vanillaExtractPlugin } from "@vanilla-extract/vite-plugin";
import { chromium } from "playwright-core";
import { build } from "vite";
import { uiAlias } from "../ui/alias.ts";

const root = resolve(import.meta.dirname, "..");
const cftOrigin = "https://teams.example.com";
const shotsDir = process.env.CONNECT_COMMA_SHOTS || "";
if (shotsDir) mkdirSync(shotsDir, { recursive: true });

async function bundlePage(entryImport) {
  const result = await build({
    configFile: false,
    root,
    publicDir: false,
    logLevel: "warn",
    resolve: { alias: [uiAlias], dedupe: ["preact"] },
    plugins: [
      preact({ prefreshEnabled: false }),
      vanillaExtractPlugin(),
      {
        name: "connect-comma-fixture",
        enforce: "pre",
        load(id) {
          if (id === join(root, "src/core/react.ts")) return "export const core = () => window.client;";
          if (id === join(root, "src/pages/core.ts")) return `
            export const takeSignedIn = async () => { window.takeSignedInCalls = (window.takeSignedInCalls || 0) + 1; };
            export const accounts = async () => window.accounts || [];
            export const signInHere = () => "/login";
          `;
          if (id === join(root, "src/main.tsx")) return `
            import "./styles/global.css.ts";
            import { show } from "${entryImport}";
            show(document.getElementById("app"));
          `;
        },
      },
    ],
    build: { write: false, cssCodeSplit: false, rollupOptions: { input: join(root, "src/main.tsx") } },
  });
  const { output } = result;
  return {
    script: output.find((file) => file.isEntry).code,
    css: output.find((file) => file.fileName.endsWith(".css")).source,
  };
}

const singleFixtures = {
  accounts: [{ sub: "u1", email: "ops@example.com" }],
  workspaces: [{ id: "ws1", name: "Acme", role: "owner", org: { id: "o1", name: "Acme Inc." } }],
  stations: {
    ws1: [
      { station: "ws1/st1", id: "st1", name: "studio-1", online: true, reconnecting: false, stateText: "在线", summary: "", host: { identity: "Apple M4 Max · 64 GB · macOS 26" } },
    ],
  },
  overviews: {
    "ws1/st1": {
      comma: true,
      profiles: [
        { id: "p1", name: "Team Gemini", email: "ops@example.com", runtimes: ["agy"], enabled: true, serves: true, withheld: [], check: { state: "ok" }, checkText: "OK", planText: "Ultra", model: "gemini-4", access: { kind: "subscription" } },
      ],
      connects: [],
    },
  },
};

const multiFixtures = {
  accounts: [{ sub: "u1", email: "ops@example.com" }, { sub: "u2", email: "lin@example.com" }],
  workspaces: [
    { id: "ws1", name: "Acme", role: "owner", org: { id: "o1", name: "Acme Inc." } },
    { id: "ws2", name: "Acme Labs", role: "admin" },
    { id: "ws3", name: "Acme Corp", role: "admin", org: { id: "o2", name: "Acme Corp" }, ui_config: { hidden: ["connects"] } },
  ],
  stations: {
    ws1: [
      { station: "ws1/st1", id: "st1", name: "studio-1", online: true, reconnecting: false, stateText: "在线", summary: "", host: { identity: "Apple M4 Max · 64 GB · macOS 26" } },
      { station: "ws1/st2", id: "st2", name: "linux-box-2", online: true, reconnecting: false, stateText: "在线", summary: "", host: { identity: "AMD EPYC · 32 GB · Linux" } },
      { station: "ws1/st3", id: "st3", name: "desk-mini", online: false, reconnecting: false, stateText: "离线", summary: "3 小时前离线" },
      { station: "ws1/st4", id: "st4", name: "old-box", online: true, reconnecting: false, stateText: "在线", summary: "" },
    ],
  },
  overviews: {
    "ws1/st1": {
      comma: true,
      profiles: [
        { id: "p1", name: "Team Gemini", email: "ops@example.com", runtimes: ["agy"], enabled: true, serves: true, withheld: [], check: { state: "ok" }, checkText: "OK", planText: "Ultra", model: "gemini-4", access: { kind: "subscription" } },
        { id: "p2", name: "Claude Max", email: "ops@example.com", runtimes: ["claude"], enabled: true, serves: true, withheld: [], check: { state: "ok" }, checkText: "OK", planText: "Max 20x", access: { kind: "subscription" } },
        { id: "p3", name: "Codex Team", email: "lin@example.com", runtimes: ["codex"], enabled: true, serves: true, withheld: [], check: { state: "ok" }, checkText: "OK", planText: "Pro", access: { kind: "subscription" } },
      ],
      connects: [],
    },
    "ws1/st2": { comma: true, profiles: [], connects: [] },
    "ws1/st4": { comma: false, profiles: [], connects: [] },
  },
};

test("connect/comma full state machine, handshake, zero-plaintext, and screenshots", async (t) => {
  const commaBundle = await bundlePage("./pages/connect-comma.tsx");
  const stationBundle = shotsDir ? await bundlePage("./pages/connect.tsx") : null;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());

  async function createPage({ locale = "zh-CN", colorScheme = "light", width = 520, height = 760 } = {}) {
    const context = await browser.newContext({ deviceScaleFactor: 2, locale, colorScheme, viewport: { width, height } });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="app"></div>' }));
    return { context, page };
  }

  async function mountComma(page, {
    url = `https://app.example.com/connect/comma?return=${encodeURIComponent(cftOrigin)}&name=Acme`,
    hasOpener = true,
    autoReady = true,
    offerReply = { type: "registered", server: "wss://teams.example.com/ws", device_id: "dev_1" },
    createConnectResult = { id: "comma" },
    createConnectError = null,
    fixtures = singleFixtures,
  } = {}) {
    await page.goto(url);
    await page.evaluate(({ hasOpener, autoReady, offerReply, createConnectResult, createConnectError, fixtures, cftOrigin }) => {
      window.postedToOpener = [];
      window.coreCalls = [];
      window.closedCalled = false;
      window.openedTabs = [];
      window.listeners = {};
      window.close = () => { window.closedCalled = true; };
      window.open = (u, target) => { window.openedTabs.push([u, target]); return null; };
      if (hasOpener) {
        const frame = document.createElement("iframe");
        frame.style.display = "none";
        document.body.appendChild(frame);
        const fakeOpener = frame.contentWindow;
        fakeOpener.postMessage = (msg, targetOrigin) => {
          window.postedToOpener.push({ msg, targetOrigin });
          if (msg?.type === "hello" && autoReady) {
            queueMicrotask(() => {
              window.dispatchEvent(new MessageEvent("message", {
                origin: cftOrigin,
                source: fakeOpener,
                data: { channel: "monoid.connectComma.v1", type: "ready", team: "Acme" },
              }));
            });
          }
          if (msg?.type === "offer" && offerReply) {
            queueMicrotask(() => {
              window.dispatchEvent(new MessageEvent("message", {
                origin: cftOrigin,
                source: fakeOpener,
                data: { channel: "monoid.connectComma.v1", request_id: msg.request_id, ...offerReply },
              }));
            });
          }
        };
        window.fakeOpener = fakeOpener;
        Object.defineProperty(window, "opener", { value: fakeOpener, configurable: true });
      } else {
        Object.defineProperty(window, "opener", { value: null, configurable: true });
      }
      window.client = {
        subscribe(topic, receive, onError, onWaiting) {
          const key = topic.topic === "stations" ? `stations:${topic.scope}` : topic.topic === "overview" ? `overview:${topic.station}` : topic.topic;
          const entry = { receive, onError, onWaiting };
          (window.listeners[key] ||= []).push(entry);
          if (topic.topic === "accounts") receive(fixtures.accounts);
          else if (topic.topic === "workspaces") {
            receive(fixtures.accounts.map((account, i) => ({
              account,
              loaded: true,
              workspaces: i === 0 ? fixtures.workspaces : [],
            })));
          } else if (topic.topic === "stations") {
            receive(fixtures.stations[topic.scope] || []);
          } else if (topic.topic === "overview") {
            window.overviewSubCount = window.overviewSubCount || {};
            window.overviewSubCount[topic.station] = (window.overviewSubCount[topic.station] || 0) + 1;
            const ov = window.dynamicOverviews?.[topic.station] ?? fixtures.overviews[topic.station];
            if (ov === "__ERROR__") onError?.(new Error("overview read failed"));
            else if (ov) receive(ov);
          }
          return () => {
            window.listeners[key] = (window.listeners[key] || []).filter((e) => e !== entry);
          };
        },
        async call(name, params) {
          window.coreCalls.push([name, params]);
          if (name === "comma.createConnect") {
            if (createConnectError) throw new Error(createConnectError);
            return createConnectResult;
          }
          if (name === "connect.delete" && window.onConnectDelete) {
            return await window.onConnectDelete(params);
          }
          return { ok: true };
        },
      };
      window.pushTopic = (key, value) => {
        for (const e of window.listeners[key] || []) e.receive(value);
      };
      window.failTopic = (key, msg) => {
        for (const e of window.listeners[key] || []) e.onError?.(new Error(msg));
      };
      window.invalidateTopic = (key) => {
        for (const e of window.listeners[key] || []) e.onWaiting?.();
      };
      window.setAccounts = (acc) => {
        fixtures.accounts = acc;
        window.pushTopic("accounts", acc);
      };
    }, { hasOpener, autoReady, offerReply, createConnectResult, createConnectError, fixtures, cftOrigin });
    await page.addStyleTag({ content: commaBundle.css });
    await page.addScriptTag({ content: commaBundle.script, type: "module" });
  }

  async function shoot(page, name) {
    if (!shotsDir) return;
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(shotsDir, name) });
  }

  await t.test("M0 signed landing page calls takeSignedIn and attempts window.close", async () => {
    const { context, page } = await createPage();
    try {
      await mountComma(page, { url: "https://app.example.com/connect/comma?signed=1", hasOpener: false });
      await page.getByRole("heading", { name: "已登录" }).waitFor();
      assert.equal(await page.evaluate(() => window.takeSignedInCalls >= 1 && window.closedCalled), true);
    } finally {
      await context.close();
    }
  });

  await t.test("M1 refused and M2 lost opener", async () => {
    const { context, page } = await createPage();
    try {
      await mountComma(page, { url: "https://app.example.com/connect/comma?refused=1", hasOpener: false });
      await page.getByText(/认可的 Comma for Teams/).waitFor();

      await mountComma(page, { hasOpener: false });
      await page.getByRole("heading", { name: "请从 Comma for Teams 发起" }).waitFor();
      assert.equal(await page.locator(`a[href="${cftOrigin}/"]`).count(), 1);
    } finally {
      await context.close();
    }
  });

  await t.test("M3/M3b sign-in opens new tab and advances via accounts subscription", async () => {
    const { context, page } = await createPage();
    try {
      await mountComma(page, { fixtures: { ...singleFixtures, accounts: [] } });
      await page.getByRole("button", { name: "登录" }).waitFor();
      await shoot(page, "after-M-c-signin-520-light.png");
      await page.getByRole("button", { name: "登录" }).click();
      await page.getByText("等你在另一个标签页登录").waitFor();
      const tabs = await page.evaluate(() => window.openedTabs);
      assert.deepEqual(tabs, [["/login?return_to=%2Fconnect%2Fcomma%3Fsigned%3D1", "_blank"]]);
      await page.evaluate((acc) => window.setAccounts(acc), singleFixtures.accounts);
      await page.getByRole("button", { name: "连接" }).waitFor();
    } finally {
      await context.close();
    }
  });

  await t.test("M6 single-of-each happy path: Chosen cards, zero plaintext leak, connected -> M11", async () => {
    for (const colorScheme of ["light", "dark"]) {
      for (const [width, height] of [[1440, 900], [520, 760]]) {
        const { context, page } = await createPage({ colorScheme, width, height });
        try {
          await mountComma(page, { fixtures: singleFixtures });
          await page.getByText("Team Gemini").waitFor();
          assert.equal(await page.locator('input[type="radio"]').count(), 0);
          assert.equal(await page.getByRole("button", { name: "连接" }).isDisabled(), false);
          const overflow = await page.evaluate(() => document.querySelector("main").scrollWidth > window.innerWidth);
          assert.equal(overflow, false);
          await shoot(page, `after-M-a-single-${width}-${colorScheme}.png`);

          if (colorScheme === "light" && width === 520) {
            await page.getByRole("button", { name: "连接" }).click();
            await page.waitForFunction(() => window.coreCalls.some(([n]) => n === "comma.createConnect"));
            const posted = await page.evaluate(() => window.postedToOpener);
            const offer = posted.find((p) => p.msg.type === "offer");
            assert.ok(offer);
            assert.equal(offer.targetOrigin, cftOrigin);
            assert.match(offer.msg.token_hash, /^[0-9a-f]{64}$/);
            assert.doesNotMatch(JSON.stringify(offer.msg), /salix_conn_/);
            const bodyText = await page.evaluate(() => document.body.innerText);
            assert.doesNotMatch(bodyText, /salix_conn_/);
            const call = await page.evaluate(() => window.coreCalls.find(([n]) => n === "comma.createConnect"));
            assert.equal(call[1].station, "ws1/st1");
            assert.match(call[1].line, /^comma wss:\/\/teams\.example\.com\/ws salix_conn_[A-Za-z0-9_-]{43}$/);
            assert.deepEqual(call[1].bind, { runtime: "agy", profile: "p1", profiles: ["p1"], model: "gemini-4" });

            // Push connected state via overview subscription
            await page.evaluate((ov) => {
              window.pushTopic("overview:ws1/st1", { ...ov, connects: [{ id: "comma", connection: { state: "connected" } }] });
            }, singleFixtures.overviews["ws1/st1"]);
            await page.getByRole("heading", { name: "已连接" }).waitFor();
            await shoot(page, "after-M-p-done-520-light.png");
            const connectedMsg = await page.evaluate(() => window.postedToOpener.find((p) => p.msg.type === "connected"));
            assert.deepEqual(connectedMsg?.msg, { channel: "monoid.connectComma.v1", type: "connected", device_id: "dev_1" });
          }
        } finally {
          await context.close();
        }
      }
    }
  });

  await t.test("M6 multi-workspace/station/account: never pre-selects >=2 accounts, runtime name first, no middle dots", async () => {
    for (const [colorScheme, width, height, shotName] of [
      ["light", 520, 760, "after-M-b-multi-520-light.png"],
      ["dark", 520, 760, "after-M-b-multi-520-dark.png"],
      ["light", 390, 844, "after-M-b-multi-390-light.png"],
    ]) {
      const { context, page } = await createPage({ colorScheme, width, height });
      try {
        await mountComma(page, { fixtures: multiFixtures });
        await page.locator('input[name="workspace"][value="ws1"]').check();
        await page.locator('input[name="station"][value="ws1/st1"]').check();
        await page.locator('input[name="account"]').first().waitFor();
        // Expand unavailable stations details for visual check
        await page.locator("details summary").first().click();
        assert.equal(await page.locator('input[name="account"]:checked').count(), 0);
        assert.equal(await page.getByRole("button", { name: "连接" }).isDisabled(), true);
        // Check {name} brand interpolation in machineOutdated (no hardcoded Monoid on still.fail host)
        const outdatedBody = await page.locator("details").first().innerText();
        assert.match(outdatedBody, /这台机器的 still\.fail 版本太旧/);
        assert.doesNotMatch(outdatedBody, /这台机器的 Monoid 版本太旧/);
        // Check runtime display name is present and no middle dots in account meta
        const accountText = await page.locator('fieldset[aria-label="用哪个账号运行"]').innerText();
        assert.match(accountText, /Antigravity CLI/);
        assert.match(accountText, /Claude Code/);
        assert.doesNotMatch(accountText, /·/);
        const overflow = await page.evaluate(() => document.querySelector("main").scrollWidth > window.innerWidth);
        assert.equal(overflow, false);
        await shoot(page, shotName);
      } finally {
        await context.close();
      }
    }
  });

  await t.test("M6d offline, M6i no account, M8 CFT refused, M9 station error, M12 cancel", async () => {
    const { context, page } = await createPage();
    try {
      // M6d all offline
      await mountComma(page, {
        fixtures: {
          ...singleFixtures,
          stations: {
            ws1: [
              { station: "ws1/st1", id: "st1", name: "studio-1", online: false, reconnecting: false, stateText: "离线", summary: "2 小时前离线" },
              { station: "ws1/st2", id: "st2", name: "desk-mini", online: false, reconnecting: false, stateText: "离线", summary: "1 天前离线" },
            ],
          },
        },
      });
      await page.getByText(/没有在线的机器/).waitFor();
      await shoot(page, "after-M-i-offline-520-light.png");

      // M6i no eligible account
      await mountComma(page, {
        fixtures: {
          ...singleFixtures,
          overviews: {
            "ws1/st1": {
              comma: true,
              profiles: [
                { id: "p1", name: "Claude Max", runtimes: ["claude"], enabled: true, serves: true, withheld: [], check: { state: "login" }, checkText: "需要重新登录", access: { kind: "subscription" } },
              ],
              connects: [],
            },
          },
        },
      });
      await page.getByText(/没有能运行 agent 的账号/).waitFor();
      await shoot(page, "after-M-k-noaccount-520-light.png");

      // M8 CFT refused (already_connected & forbidden) — verify {name} brand interpolation
      await mountComma(page, { offerReply: { type: "refused", code: "already_connected" } });
      await page.getByRole("button", { name: "连接" }).click();
      await page.getByRole("alert").waitFor();
      const alreadyErr = await page.getByRole("alert").innerText();
      assert.match(alreadyErr, /已经连着一个 still\.fail 工作区/);
      assert.doesNotMatch(alreadyErr, /Monoid/);
      await shoot(page, "after-M-n-error-520-light.png");

      await mountComma(page, { offerReply: { type: "refused", code: "forbidden" } });
      await page.getByRole("button", { name: "连接" }).click();
      await page.getByRole("alert").waitFor();
      const forbiddenErr = await page.getByRole("alert").innerText();
      assert.match(forbiddenErr, /不能为这个团队连接 still\.fail/);
      assert.doesNotMatch(forbiddenErr, /Monoid/);

      // M9 station error sends failed to opener
      await mountComma(page, { createConnectError: "station busy" });
      await page.getByRole("button", { name: "连接" }).click();
      await page.getByRole("alert").waitFor();
      assert.match(await page.getByRole("alert").innerText(), /station busy/);
      const failedMsg = await page.evaluate(() => window.postedToOpener.find((p) => p.msg.type === "failed"));
      assert.deepEqual(failedMsg?.msg, { channel: "monoid.connectComma.v1", type: "failed", device_id: "dev_1", reason: "station busy" });

      // M12 cancel sends cancelled and shows fallback when close does not terminate page
      await page.getByRole("button", { name: "取消" }).click();
      await page.getByRole("heading", { name: "没有连接任何东西" }).waitFor();
      const cancelMsg = await page.evaluate(() => window.postedToOpener.find((p) => p.msg.type === "cancelled"));
      assert.deepEqual(cancelMsg?.msg, { channel: "monoid.connectComma.v1", type: "cancelled" });
    } finally {
      await context.close();
    }
  });

  await t.test("P1-1 invalidation does not silently switch station and cross-station account selection resets", async () => {
    const { context, page } = await createPage();
    try {
      const twoStations = {
        accounts: singleFixtures.accounts,
        workspaces: singleFixtures.workspaces,
        stations: {
          ws1: [
            { station: "ws1/st1", id: "st1", name: "studio-1", online: true, reconnecting: false, stateText: "在线", summary: "" },
            { station: "ws1/st2", id: "st2", name: "studio-2", online: true, reconnecting: false, stateText: "在线", summary: "" },
          ],
        },
        overviews: {
          "ws1/st1": {
            comma: true,
            profiles: [
              { id: "p1", name: "Shared A", runtimes: ["claude"], enabled: true, serves: true, withheld: [], check: { state: "ok" }, checkText: "OK", access: { kind: "subscription" } },
              { id: "p2", name: "Shared B", runtimes: ["agy"], enabled: true, serves: true, withheld: [], check: { state: "ok" }, checkText: "OK", access: { kind: "subscription" } },
            ],
            connects: [],
          },
          "ws1/st2": {
            comma: true,
            profiles: [
              { id: "p1", name: "Shared A", runtimes: ["claude"], enabled: true, serves: true, withheld: [], check: { state: "ok" }, checkText: "OK", access: { kind: "subscription" } },
              { id: "p2", name: "Shared B", runtimes: ["agy"], enabled: true, serves: true, withheld: [], check: { state: "ok" }, checkText: "OK", access: { kind: "subscription" } },
            ],
            connects: [],
          },
        },
      };
      await mountComma(page, { fixtures: twoStations });
      await page.locator('input[name="station"][value="ws1/st1"]').check();
      await page.locator('input[name="account"]').first().check();
      assert.equal(await page.getByRole("button", { name: "连接" }).isDisabled(), false);

      // Switch to st2: account selection must reset even though p1+claude exists on both stations
      await page.locator('input[name="station"][value="ws1/st2"]').check();
      assert.equal(await page.locator('input[name="account"]:checked').count(), 0);
      assert.equal(await page.getByRole("button", { name: "连接" }).isDisabled(), true);

      // Now st2 goes offline leaving only st1: must NOT silently auto-select st1!
      await page.evaluate(() => {
        window.pushTopic("stations:ws1", [
          { station: "ws1/st1", id: "st1", name: "studio-1", online: true, reconnecting: false, stateText: "在线", summary: "" },
          { station: "ws1/st2", id: "st2", name: "studio-2", online: false, reconnecting: false, stateText: "离线", summary: "已离线" },
        ]);
      });
      await page.locator('input[name="station"][value="ws1/st1"]').waitFor();
      assert.equal(await page.locator('input[name="station"]:checked').count(), 0);
      assert.equal(await page.getByRole("button", { name: "连接" }).isDisabled(), true);
    } finally {
      await context.close();
    }
  });

  await t.test("P1-2 late registered with stale request_id triggers failed(stale_offer) and never calls createConnect", async () => {
    const { context, page } = await createPage();
    try {
      await mountComma(page, { offerReply: null });
      await page.getByRole("button", { name: "连接" }).click();
      await page.waitForFunction(() => window.postedToOpener.some((p) => p.msg.type === "offer"));
      const offer = await page.evaluate(() => window.postedToOpener.find((p) => p.msg.type === "offer"));
      assert.ok(typeof offer.msg.request_id === "string" && offer.msg.request_id.length > 0);

      // Send a registered message with a mismatched request_id
      await page.evaluate((origin) => {
        window.dispatchEvent(new MessageEvent("message", {
          origin,
          source: window.fakeOpener,
          data: { channel: "monoid.connectComma.v1", type: "registered", request_id: "stale-req-0", server: "wss://teams.example.com/ws", device_id: "dev_orphan" },
        }));
      }, cftOrigin);

      await page.waitForFunction(() => window.postedToOpener.some((p) => p.msg.type === "failed" && p.msg.reason === "stale_offer"));
      const staleCleanup = await page.evaluate(() => window.postedToOpener.find((p) => p.msg.type === "failed"));
      assert.deepEqual(staleCleanup.msg, { channel: "monoid.connectComma.v1", type: "failed", device_id: "dev_orphan", reason: "stale_offer" });
      assert.equal(await page.evaluate(() => window.coreCalls.length), 0);
    } finally {
      await context.close();
    }
  });

  await t.test("P1-4 & P1-B 9th+ station subscribes, clears stale overview on error, and recovers via Retry button click", async () => {
    const { context, page } = await createPage();
    try {
      const tenStations = Array.from({ length: 10 }, (_, i) => ({
        station: `ws1/st${i + 1}`, id: `st${i + 1}`, name: `box-${i + 1}`, online: true, reconnecting: false, stateText: "Online", summary: "",
      }));
      const tenOverviews = Object.fromEntries(tenStations.map((s) => [s.station, { comma: true, profiles: [], connects: [] }]));
      tenOverviews["ws1/st9"] = { comma: true, profiles: singleFixtures.overviews["ws1/st1"].profiles, connects: [] };
      await mountComma(page, {
        fixtures: {
          accounts: singleFixtures.accounts,
          workspaces: singleFixtures.workspaces,
          stations: { ws1: tenStations },
          overviews: tenOverviews,
        },
      });
      await page.locator('input[name="station"][value="ws1/st9"]').check();
      await page.getByText("Team Gemini").waitFor();
      assert.equal(await page.getByRole("button", { name: "连接" }).isDisabled(), false);

      // Overview errors after having loaded: must clear cached overview, disable submit, and show ErrorLine + Retry button
      await page.evaluate(() => window.failTopic("overview:ws1/st9", "overview lost"));
      await page.getByRole("alert").waitFor();
      assert.match(await page.getByRole("alert").innerText(), /overview lost/);
      assert.equal(await page.getByRole("button", { name: "连接" }).isDisabled(), true);

      // Click the Retry button to trigger a real re-subscription (overviewRetryGen + 1) and recover
      const subsBefore = await page.evaluate(() => window.overviewSubCount["ws1/st9"] || 0);
      await page.getByRole("button", { name: "再试一次" }).click();
      await page.getByText("Team Gemini").waitFor();
      const subsAfter = await page.evaluate(() => window.overviewSubCount["ws1/st9"] || 0);
      assert.ok(subsAfter > subsBefore, `expected re-subscription (${subsBefore} -> ${subsAfter})`);
      assert.equal(await page.getByRole("button", { name: "连接" }).isDisabled(), false);
    } finally {
      await context.close();
    }
  });

  await t.test("P1-3 M10 cleaning state ignores late connected race and keeps pendingConnect on delete failure", async () => {
    const { context, page } = await createPage();
    try {
      await page.clock.install();
      await mountComma(page, { fixtures: singleFixtures });
      await page.getByText("Team Gemini").waitFor();
      await page.getByRole("button", { name: "连接" }).click();
      await page.waitForFunction(() => window.coreCalls.some(([n]) => n === "comma.createConnect"));
      // Let setPendingConnect commit and install the 45s stuck timer, then fast-forward 46s
      await page.clock.runFor(100);
      await page.clock.fastForward(46_000);
      await page.getByRole("button", { name: "再试一次" }).waitFor();

      // First connect.delete fails (non-404): must stay in M10 with ErrorLine and keep pendingConnect.
      // Second connect.delete hangs in "cleaning" while overview pushes connected (must be ignored!) then succeeds.
      await page.evaluate(() => {
        let attempt = 0;
        window.onConnectDelete = () => {
          attempt++;
          if (attempt === 1) return Promise.reject(new Error("station busy deleting"));
          return new Promise((resolve) => {
            window.resolveSecondDelete = () => resolve({ ok: true });
          });
        };
      });
      await page.getByRole("button", { name: "再试一次" }).click();
      await page.getByRole("alert").waitFor();
      assert.match(await page.getByRole("alert").innerText(), /station busy deleting/);
      assert.equal(await page.evaluate(() => window.postedToOpener.some((p) => p.msg.type === "failed")), false);

      // Second retry enters "cleaning": late connected push must be ignored (no connected+failed race!)
      await page.getByRole("button", { name: "再试一次" }).click();
      await page.waitForFunction(() => typeof window.resolveSecondDelete === "function");
      await page.evaluate((ov) => {
        window.pushTopic("overview:ws1/st1", { ...ov, connects: [{ id: "comma", connection: { state: "connected" } }] });
      }, singleFixtures.overviews["ws1/st1"]);
      assert.equal(await page.evaluate(() => window.postedToOpener.some((p) => p.msg.type === "connected")), false);

      // Complete second delete: sends failed(timeout) and returns to M6 form
      await page.evaluate(() => window.resolveSecondDelete());
      await page.getByRole("button", { name: "连接" }).waitFor();
      const failedMsg = await page.evaluate(() => window.postedToOpener.find((p) => p.msg.type === "failed"));
      assert.deepEqual(failedMsg?.msg, { channel: "monoid.connectComma.v1", type: "failed", device_id: "dev_1", reason: "timeout" });
      assert.equal(await page.evaluate(() => window.postedToOpener.some((p) => p.msg.type === "connected")), false);
    } finally {
      await context.close();
    }
  });

  await t.test("P1-A M10 retry treats station 400 unknown connect <id> as already deleted", async () => {
    const { context, page } = await createPage();
    try {
      await page.clock.install();
      await mountComma(page, { fixtures: singleFixtures });
      await page.getByText("Team Gemini").waitFor();
      await page.getByRole("button", { name: "连接" }).click();
      await page.waitForFunction(() => window.coreCalls.some(([n]) => n === "comma.createConnect"));
      await page.clock.runFor(100);
      await page.clock.fastForward(46_000);
      await page.getByRole("button", { name: "再试一次" }).waitFor();

      // First delete drops reply (network error), second retry gets station's 400 `unknown connect comma`
      await page.evaluate(() => {
        let attempt = 0;
        window.onConnectDelete = () => {
          attempt++;
          if (attempt === 1) return Promise.reject(new Error("connection dropped"));
          return Promise.reject(Object.assign(new Error("unknown connect comma"), { code: "http_400" }));
        };
      });
      await page.getByRole("button", { name: "再试一次" }).click();
      await page.getByRole("alert").waitFor();
      assert.match(await page.getByRole("alert").innerText(), /connection dropped/);

      // Second retry sees `unknown connect comma` -> emits failed(timeout) and returns to M6 form
      await page.getByRole("button", { name: "再试一次" }).click();
      await page.getByRole("button", { name: "连接" }).waitFor();
      const failedMsg = await page.evaluate(() => window.postedToOpener.find((p) => p.msg.type === "failed"));
      assert.deepEqual(failedMsg?.msg, { channel: "monoid.connectComma.v1", type: "failed", device_id: "dev_1", reason: "timeout" });
    } finally {
      await context.close();
    }
  });

  if (shotsDir && stationBundle) {
    await t.test("capture before-connect-station comparison shots", async () => {
      for (const [width, height] of [[1440, 900], [520, 760]]) {
        const { context, page } = await createPage({ width, height });
        try {
          await page.goto("https://app.example.com/connect/station?state=demo&name=studio-1&return=" + encodeURIComponent("https://console.example.com/connect/station"));
          await page.evaluate((fixtures) => {
            window.accounts = fixtures.accounts;
            window.client = {
              subscribe({ topic }, receive) {
                if (topic === "workspaces") receive([{ account: fixtures.accounts[0], loaded: true, workspaces: fixtures.workspaces }]);
                return () => {};
              },
              async call() { return { command: "join-demo" }; },
            };
          }, singleFixtures);
          await page.addStyleTag({ content: stationBundle.css });
          await page.addScriptTag({ content: stationBundle.script, type: "module" });
          await page.locator('input[type="radio"]').first().waitFor();
          await shoot(page, `before-connect-station-${width}-light.png`);
        } finally {
          await context.close();
        }
      }
    });
  }
});
