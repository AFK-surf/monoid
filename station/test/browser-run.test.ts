// Deterministic unit and protocol tests for the zero-dependency Code-Act browser CLI
// (assets/agents/browser-run.mjs): target parsing, tab reconciliation, packaging/quoting,
// Farview mode, and real Gate + real BrowserAgentHold + real ScreenHub human takeover
// enforcement on both top-level pages and OOPIF cross-origin iframes (no real Chrome).
// Real Chromium E2E lives in station/side/browser-run.test.ts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { WebSocketServer } from "ws";
import {
  formatReadyFooter,
  isTakeoverMessage,
  parseTarget,
  reconcileTabs,
  runCodeAct,
  TakeoverError,
// @ts-expect-error -- untyped ESM asset script
} from "../assets/agents/browser-run.mjs";
import { BrowserAgentHold } from "../src/browser/agent-hold.ts";
import { farviewHowTo } from "../src/browser/farview.ts";
import { Gate } from "../src/browser/gate.ts";
import { BROWSER, BROWSER_RUN, howTo } from "../src/browser/tool.ts";
import { ScreenHub } from "../src/screens/hub.ts";

const dirs: string[] = [];
const scratch = (prefix = "browser-run-unit-") => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const wssList: WebSocketServer[] = [];

after(async () => {
  for (const w of wssList) await new Promise<void>((r) => w.close(() => r()));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("parseTarget handles refs, roles, loc=, css, href, text, and bare CSS", () => {
  assert.deepEqual(parseTarget("e12"), { kind: "ref", ref: "e12" });
  assert.deepEqual(parseTarget("@7"), { kind: "ref", ref: "e7" });
  assert.deepEqual(parseTarget('role=button[name="Sign in"]'), { kind: "role", role: "button", name: "Sign in" });
  assert.deepEqual(parseTarget('loc=role:link[name="Docs"]'), { kind: "role", role: "link", name: "Docs" });
  assert.deepEqual(parseTarget("loc=css:#email"), { kind: "css", selector: "#email" });
  assert.deepEqual(parseTarget("css=.submit"), { kind: "css", selector: ".submit" });
  assert.deepEqual(parseTarget("loc=href:/login"), { kind: "href", href: "/login" });
  assert.deepEqual(parseTarget('text="Exact Match"'), { kind: "text", text: "Exact Match", exact: true });
  assert.deepEqual(parseTarget("text=Partial"), { kind: "text", text: "Partial", exact: false });
  assert.deepEqual(parseTarget("input[name=q]"), { kind: "css", selector: "input[name=q]" });
});

test("reconcileTabs preserves labels, drops closed tabs, and tags popups with opener label", () => {
  const saved = { labels: { p1: "T1", p2: "T_CLOSED" }, nextSeq: 3 };
  const live = [
    { targetId: "T1", title: "Home", url: "https://example.com" },
    { targetId: "T3", title: "OAuth", url: "https://auth.example.com", openerId: "T1" },
  ];
  const rec = reconcileTabs(saved, live);
  assert.deepEqual(rec.labels, { p1: "T1", p3: "T3" });
  assert.equal(rec.nextSeq, 4);
  assert.equal(
    formatReadyFooter(rec.entries),
    '[ready: p1 "Home", p3 "OAuth" (new from p1)]',
  );
});

test("packaging, shell quoting in howTo/farviewHowTo, and BROWSER schema size", () => {
  assert.equal(basename(BROWSER_RUN), "browser-run.mjs");
  assert.ok(existsSync(BROWSER_RUN), "browser-run.mjs exists");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(String(pkg.scripts.build).includes("assets/agents/browser-run.mjs"), "build copies browser-run.mjs");

  const chromeText = howTo(
    { running: true, binary: "Chrome", headless: true, http: "http://127.0.0.1:9222", ws: "ws://127.0.0.1:9222/x", tabs: 1, viewing: 0 },
    "ws://127.0.0.1:4000/browser/s1",
  );
  const idxFast = chromeText.indexOf("browser-run.mjs");
  const idxMcp = chromeText.indexOf("chrome-devtools-mcp");
  assert.ok(idxFast > 0 && idxFast < idxMcp, "browser-run.mjs is recommended before chrome-devtools-mcp");
  assert.match(chromeText, /['"][^'"]*browser-run\.mjs['"]/);

  const fvText = farviewHowTo(
    { dir: "/opt/fv dir", host: "/opt/fv dir/bin/host.exe", agent: "/opt/fv dir/bin/agent.exe", engine: "farview", sessions: [] },
    [{ id: "fv_1", title: "", url: "about:blank", attached: false, session: "chat:a", agent: 4123 }],
  );
  assert.match(fvText, /browser-run\.mjs['"] --farview ['"]\/opt\/fv dir\/bin\/agent\.exe['"] --port 4123/);
  assert.equal(isTakeoverMessage("alice is controlling browser:T1 right now, so Input.dispatchMouseEvent was not sent"), true);
  assert.equal(isTakeoverMessage("the person took the tab back"), true);
  assert.ok(JSON.stringify(BROWSER).length < 1000);
});

test("Farview mode batches steps, ignores page body text mentioning takeover, and aborts on real taken refusal", async () => {
  const dir = scratch("fv-fake-");
  const fakeAgent = join(dir, "fake-agent.mjs");
  writeFileSync(
    fakeAgent,
    `#!/usr/bin/env node
const step = process.argv[4] || "";
if (step === "go:https://example.test/app") {
  console.log("url: https://example.test/app\\ntitle: Demo App");
} else if (step === "click:#taken") {
  console.log("the person took the tab back");
} else if (step.startsWith("fill:") || step.startsWith("click:")) {
  console.log("ok");
} else if (step.startsWith("eval:")) {
  console.log(JSON.stringify({ ok: true, note: "article about how a person took control of a boat" }));
} else if (step === "look") {
  console.log("url: https://example.test/app\\ntitle: Demo App\\n- text This article says a person took control of the ship");
}
`,
    "utf8",
  );
  chmodSync(fakeAgent, 0o755);

  const logs: string[] = [];
  const consoleObj = { log: (...a: unknown[]) => logs.push(a.join(" ")) };
  const out = await runCodeAct({
    farview: fakeAgent,
    port: "4199",
    consoleObj,
    code: `
      await page.goto("https://example.test/app");
      await page.fill("#u", "lin@example.com");
      await page.click("#go");
      const val = await page.evaluate(() => document.title);
      const snap = await page.snapshot();
      return { val, hasSnap: snap.includes("Demo App") };
    `,
  });
  assert.equal((out.result as any).val.ok, true);
  assert.equal((out.result as any).hasSnap, true);
  assert.ok(logs.some((l) => l.includes('[ready: fv1 "Demo App"]')));

  await assert.rejects(
    () => runCodeAct({ farview: fakeAgent, port: "4199", consoleObj, code: `await page.click("#taken");` }),
    (err: any) => err instanceof TakeoverError && err.isTakeover === true,
  );
});

test("real Gate + real BrowserAgentHold + real ScreenHub: refuses top-level and OOPIF iframe takeover with data=taken (exit 2) and sends no Runtime.enable/DOM.enable", async () => {
  const hub = new ScreenHub();
  const hold = new BrowserAgentHold({ hub, name: () => "agent: test", later: () => () => {} });
  const observedMethods: string[] = [];

  // Set up a deterministic fake Chrome behind a real Gate + real BrowserAgentHold.
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  wssList.push(wss);
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const port = (wss.address() as { port: number }).port;

  wss.on("connection", (ws) => {
    const gate = new Gate({
      context: "ctx-chat-1",
      contextOf: (tid) => (tid === "PAGE1" || tid === "IF1" ? "ctx-chat-1" : undefined),
      act: (targetId, method) => hold.act("chat:1", targetId, method),
    });

    const emitFromChrome = (msg: object) => {
      const txt = JSON.stringify(msg);
      if (gate.wants(txt)) {
        const res = gate.fromChrome(txt);
        for (const d of res.down) ws.send(d);
      } else {
        ws.send(txt);
      }
    };

    ws.on("message", (buf) => {
      const passed = gate.fromClient(buf.toString("utf8"));
      for (const d of passed.down) ws.send(d);
      for (const u of passed.up) {
        const m = JSON.parse(u);
        observedMethods.push(m.method);
        if (m.method === "Target.getTargets") {
          emitFromChrome({
            id: m.id,
            result: { targetInfos: [{ targetId: "PAGE1", type: "page", title: "Checkout", url: "https://shop.test", browserContextId: "ctx-chat-1" }] },
          });
        } else if (m.method === "Target.attachToTarget") {
          emitFromChrome({ id: m.id, result: { sessionId: "S_PAGE" } });
        } else if (m.method === "Target.setAutoAttach" && m.sessionId === "S_PAGE") {
          emitFromChrome({ id: m.id, sessionId: "S_PAGE", result: {} });
          // Auto-attach cross-origin OOPIF iframe IF1 under S_PAGE
          emitFromChrome({
            sessionId: "S_PAGE",
            method: "Target.attachedToTarget",
            params: {
              sessionId: "S_IF1",
              targetInfo: { targetId: "IF1", type: "iframe", title: "Pay", url: "https://pay.other.test/frame", browserContextId: "ctx-chat-1" },
            },
          });
        } else if (m.method === "Page.enable") {
          emitFromChrome({ id: m.id, sessionId: m.sessionId, result: {} });
        } else if (m.method === "Page.getFrameTree") {
          emitFromChrome({
            id: m.id,
            sessionId: m.sessionId,
            result: { frameTree: { frame: { id: m.sessionId === "S_IF1" ? "IF1" : "F_MAIN", url: m.sessionId === "S_IF1" ? "https://pay.other.test/frame" : "https://shop.test" } } },
          });
        } else if (m.method === "Page.createIsolatedWorld") {
          emitFromChrome({ id: m.id, sessionId: m.sessionId, result: { executionContextId: m.sessionId === "S_IF1" ? 202 : 101 } });
        } else if (m.method === "Runtime.evaluate") {
          // If the script asks for snapshot or resolve on S_PAGE vs S_IF1:
          if (m.sessionId === "S_PAGE") {
            emitFromChrome({
              id: m.id,
              sessionId: "S_PAGE",
              result: { value: { found: false, visible: false, idleMs: 0, readyState: "complete" } },
            });
          } else {
            emitFromChrome({
              id: m.id,
              sessionId: m.sessionId,
              result: { value: { found: true, visible: true, disabled: false, tag: "button", x: 10, y: 10, width: 80, height: 30, idleMs: 0, readyState: "complete" } },
            });
          }
        } else {
          emitFromChrome({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), result: {} });
        }
      }
    });
  });

  // 1. Before human takeover: top-level evaluate succeeds and neither Runtime.enable nor DOM.enable is sent.
  const stateDir = scratch("gate-hold-state-");
  await runCodeAct({
    ws: `ws://127.0.0.1:${port}/browser/chat-1`,
    stateDir,
    consoleObj: { log: () => {} },
    code: `await page.evaluate(() => 42);`,
  });
  assert.ok(!observedMethods.includes("Runtime.enable"), "must never call Runtime.enable");
  assert.ok(!observedMethods.includes("DOM.enable"), "must never call DOM.enable");

  // 2. Human takes control of browser:PAGE1 via real ScreenHub.
  const leaveHuman = hub.join("browser:PAGE1", { name: "alice", control: true, taken: true, tell: () => {} });

  // 3. Direct Gate check: OOPIF child session S_IF1 Runtime.evaluate is refused with data === "taken" and real BrowserAgentHold message.
  const directGate = new Gate({
    context: "ctx-chat-1",
    contextOf: (tid) => (tid === "PAGE1" || tid === "IF1" ? "ctx-chat-1" : undefined),
    act: (targetId, method) => hold.act("chat:1", targetId, method),
  });
  directGate.fromClient(JSON.stringify({ id: 1, method: "Target.attachToTarget", params: { targetId: "PAGE1", flatten: true } }));
  directGate.fromChrome(JSON.stringify({ id: 1, result: { sessionId: "S_PAGE" } }));
  directGate.fromChrome(JSON.stringify({
    sessionId: "S_PAGE",
    method: "Target.attachedToTarget",
    params: { sessionId: "S_IF1", targetInfo: { targetId: "IF1", type: "iframe", browserContextId: "ctx-chat-1" } },
  }));
  const oopifRefused = directGate.fromClient(JSON.stringify({
    id: 2,
    sessionId: "S_IF1",
    method: "Input.dispatchMouseEvent",
    params: { type: "mousePressed", x: 10, y: 10, button: "left" },
  }));
  assert.equal(oopifRefused.up.length, 0, "OOPIF mouse event must NOT pass upstream while human controls PAGE1");
  const parsedErr = JSON.parse(oopifRefused.down[0]!);
  assert.equal(parsedErr.error.data, "taken");
  assert.match(parsedErr.error.message, /alice is controlling browser:PAGE1 right now/);

  // 4. End-to-end CLI subprocess against the real Gate + BrowserAgentHold server:
  //    must abort immediately with exit code 2 (TakeoverError) and zero retries!
  const beforeCount = observedMethods.length;
  const cli = await new Promise<{ status: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [BROWSER_RUN, "--ws", `ws://127.0.0.1:${port}/browser/chat-1`, "--state", stateDir, "-e", `await page.click("#pay");`],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.once("error", reject);
    child.once("exit", (status) => resolve({ status, stderr }));
  });
  assert.equal(cli.status, 2, `expected exit code 2 on human takeover, got ${cli.status}; stderr=${cli.stderr}`);
  assert.match(cli.stderr, /alice is controlling browser:PAGE1 right now/);
  // Verify Runtime.evaluate was blocked by Gate and never forwarded upstream.
  const newMethods = observedMethods.slice(beforeCount);
  assert.ok(!newMethods.includes("Runtime.evaluate"), `Runtime.evaluate must not reach Chrome during takeover: ${newMethods.join(",")}`);

  leaveHuman();
  hold.close();
});
