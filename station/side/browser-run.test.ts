// Real Chromium E2E tests for the zero-dependency Code-Act browser CLI (assets/agents/browser-run.mjs).
// Real processes over real time: lives under station/side/ (skipped when /usr/bin/chromium is absent).
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocketServer, WebSocket as WsClient } from "ws";
import {
  runCodeAct,
  TakeoverError,
// @ts-expect-error -- untyped ESM asset script
} from "../assets/agents/browser-run.mjs";
import { BrowserAgentHold } from "../test/support/browser/agent-hold.ts";
import { Gate } from "../test/support/browser/gate.ts";
import { ViewHub } from "../test/support/browser/view-hub.ts";

const dirs: string[] = [];
const scratch = (prefix = "side-browser-run-") => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

const servers: Server[] = [];
const wssList: WebSocketServer[] = [];
let chromeProc: ChildProcess | null = null;

after(async () => {
  if (chromeProc && !chromeProc.killed) {
    chromeProc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 200));
    if (chromeProc.exitCode === null) chromeProc.kill("SIGKILL");
  }
  for (const w of wssList) await new Promise<void>((r) => w.close(() => r()));
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function startHttpServer(handler: (req: any, res: any) => void): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function launchLocalChromium(): Promise<string> {
  const userDataDir = scratch("chromium-profile-");
  const proc = spawn(
    "/usr/bin/chromium",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  chromeProc = proc;
  return await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Chromium startup timed out. stderr:\n${stderr}`)), 15_000);
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]!);
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited early (${code}). stderr:\n${stderr}`));
    });
  });
}

const hasChromium = existsSync("/usr/bin/chromium");

test(
  "real Chromium E2E: snapshot, form batch, cross-turn persistence+popup, OOPIF iframe, 800ms idle fast-fail, dialogs, Promise.all, Gate+BrowserAgentHold OOPIF takeover",
  { skip: !hasChromium && "/usr/bin/chromium not installed" },
  async () => {
    const wsUrl = await launchLocalChromium();
    const stateDir = scratch("state-");

    // Origin B: cross-origin OOPIF iframe server
    const originB = await startHttpServer((req, res) => {
      if (req.url === "/oopif") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Payment Frame</title></head><body>
          <button id="pay-btn" onclick="document.getElementById('status').textContent='PAID'; window.parent.postMessage('oopif-paid','*')">Pay Now</button>
          <div id="status">UNPAID</div>
        </body></html>`);
        return;
      }
      res.writeHead(404).end();
    });

    // Origin A: main test fixture server
    const originA = await startHttpServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (req.url === "/snapshot") {
        res.end(`<!doctype html><html><head><title>Snapshot Fixture</title></head><body>
          <div><div><span>   </span><span><h1>Welcome</h1></span></div></div>
          <button id="unique-btn">Save Profile</button>
          <button class="dup">Delete</button>
          <button class="dup">Delete</button>
          <a href="/docs">Documentation</a>
          <div style="display:none"><button>Hidden Btn</button></div>
        </body></html>`);
        return;
      }
      if (req.url === "/form") {
        res.end(`<!doctype html><html><head><title>Form Page</title></head><body>
          <form id="f" onsubmit="event.preventDefault(); document.getElementById('out').innerHTML = '<div id=done>' + [f1.value,f2.value,f3.value,f4.value,sel.value].join('|') + '</div>';">
            <label for="f1">First</label><input id="f1" name="first" />
            <label for="f2">Last</label><input id="f2" name="last" />
            <label for="f3">Email</label><input id="f3" name="email" />
            <label for="f4">Role</label><input id="f4" name="role" />
            <select id="sel"><option value="eng">Engineering</option><option value="ops">Operations</option></select>
            <button type="submit">Submit Form</button>
          </form>
          <div id="out"></div>
          <button id="open-pop" onclick="window.open('/popup', '_blank')">Open Popup</button>
        </body></html>`);
        return;
      }
      if (req.url === "/popup") {
        res.end(`<!doctype html><html><head><title>Popup Child</title></head><body><h1>Popup Ready</h1></body></html>`);
        return;
      }
      if (req.url === "/oopif-host") {
        const oopifUrl = originB.url.replace("127.0.0.1", "localhost") + "/oopif";
        res.end(`<!doctype html><html><head><title>OOPIF Host</title></head><body>
          <h1>Checkout</h1>
          <div id="parent-msg">waiting</div>
          <iframe title="Payment" src="${oopifUrl}" width="400" height="200"></iframe>
          <script>window.addEventListener("message", e => { document.getElementById("parent-msg").textContent = String(e.data); });</script>
        </body></html>`);
        return;
      }
      if (req.url === "/dialog") {
        res.end(`<!doctype html><html><head><title>Dialog Page</title></head><body>
          <button id="btn-prompt" onclick="document.getElementById('res').textContent = 'P:' + prompt('Name?')">Prompt</button>
          <button id="btn-confirm" onclick="document.getElementById('res').textContent = 'C:' + confirm('Sure?')">Confirm</button>
          <div id="res">none</div>
        </body></html>`);
        return;
      }
      res.end(`<!doctype html><html><head><title>Tab ${req.url}</title></head><body><h1 id="h">${req.url}</h1></body></html>`);
    });

    const silentConsole = { log: () => {} };

    // 1. Compact snapshot
    const snapRes = await runCodeAct({
      ws: wsUrl,
      stateDir,
      consoleObj: silentConsole,
      code: `
        await page.goto(${JSON.stringify(`${originA.url}/snapshot`)});
        return await page.snapshot();
      `,
    });
    const snap = String(snapRes.result);
    assert.match(snap, /page "Snapshot Fixture"/);
    assert.match(snap, /- heading "Welcome"/);
    assert.match(snap, /button "Save Profile" \[e\d+\] loc=role:button\[name="Save Profile"\]/);
    assert.match(snap, /link "Documentation" \[e\d+\] loc=role:link\[name="Documentation"\]/);
    assert.doesNotMatch(snap, /Hidden Btn/);
    assert.doesNotMatch(snap, /loc=role:button\[name="Delete"\]/);

    // 2. Single-turn form batching
    const formRes = await runCodeAct({
      ws: wsUrl,
      stateDir,
      consoleObj: silentConsole,
      code: `
        await page.goto(${JSON.stringify(`${originA.url}/form`)});
        await page.fill("#f1", "Lin");
        await page.fill("#f2", "Chen");
        await page.fill("#f3", "lin@example.com");
        await page.fill("#f4", "staff");
        await page.selectOption("#sel", "ops");
        await page.click('role=button[name="Submit Form"]');
        await page.waitForSelector("#done");
        return await page.evaluate(() => document.getElementById("done").textContent);
      `,
    });
    assert.equal(formRes.result, "Lin|Chen|lin@example.com|staff|ops");

    // 3. Cross-turn persistence of p1 + refs, plus popup discovery
    const turn1Snap = await runCodeAct({
      ws: wsUrl,
      stateDir,
      consoleObj: silentConsole,
      code: `return await page.snapshot();`,
    });
    const popRefMatch = /button "Open Popup" \[(e\d+)\]/.exec(String(turn1Snap.result));
    assert.ok(popRefMatch, `expected Open Popup ref in snapshot:\n${turn1Snap.result}`);

    const turn2Logs: string[] = [];
    await runCodeAct({
      ws: wsUrl,
      stateDir,
      consoleObj: { log: (...a: unknown[]) => turn2Logs.push(a.join(" ")) },
      code: `
        await page.click(${JSON.stringify(popRefMatch[1]!)});
        await sleep(250);
      `,
    });
    const footerLine = turn2Logs.find((l) => l.startsWith("[ready:"));
    assert.ok(footerLine, `expected [ready: ...] footer, got: ${turn2Logs.join("\n")}`);
    assert.match(footerLine!, /p1 "Form Page"/);
    assert.match(footerLine!, /p2 "Popup Child" \(new from p1\)/);

    await runCodeAct({
      ws: wsUrl,
      stateDir,
      consoleObj: silentConsole,
      code: `await browser.page("p2").close();`,
    });

    // 4. Cross-origin OOPIF iframe snapshot & click
    const oopifRes = await runCodeAct({
      ws: wsUrl,
      stateDir,
      consoleObj: silentConsole,
      code: `
        await page.goto(${JSON.stringify(`${originA.url}/oopif-host`)}, { waitUntil: "load" });
        await sleep(200);
        const snap = await page.snapshot();
        const m = /button "Pay Now" \\[(e\\d+)\\]/.exec(snap);
        if (!m) throw new Error("OOPIF button not found in snapshot:\\n" + snap);
        await page.click(m[1]);
        await page.waitForFunction(() => document.getElementById("parent-msg").textContent === "oopif-paid");
        return { ref: m[1], msg: await page.evaluate(() => document.getElementById("parent-msg").textContent) };
      `,
    });
    assert.equal((oopifRes.result as any).msg, "oopif-paid");

    // 5. 800ms DOM-idle fast-fail
    const idleStart = performance.now();
    await assert.rejects(
      () =>
        runCodeAct({
          ws: wsUrl,
          stateDir,
          consoleObj: silentConsole,
          code: `await page.click("#definitely-missing-element", { timeout: 5000 });`,
        }),
      /800ms DOM idle/,
    );
    const idleElapsed = Math.round(performance.now() - idleStart);
    assert.ok(idleElapsed < 3000, `expected 800ms DOM-idle fast-fail, took ${idleElapsed}ms`);

    // 6. Dialog acceptDialog and dismissDialog
    const dialogRes = await runCodeAct({
      ws: wsUrl,
      stateDir,
      consoleObj: silentConsole,
      code: `
        await page.goto(${JSON.stringify(`${originA.url}/dialog`)});
        const p1 = page.acceptDialog("Alice");
        await page.click("#btn-prompt");
        await p1;
        const r1 = await page.evaluate(() => document.getElementById("res").textContent);
        const p2 = page.dismissDialog();
        await page.click("#btn-confirm");
        await p2;
        const r2 = await page.evaluate(() => document.getElementById("res").textContent);
        return { r1, r2 };
      `,
    });
    assert.deepEqual(dialogRes.result, { r1: "P:Alice", r2: "C:false" });

    // 7. Multi-tab Promise.all concurrency
    const multiRes = await runCodeAct({
      ws: wsUrl,
      stateDir,
      consoleObj: silentConsole,
      code: `
        const [a, b] = await Promise.all([
          browser.newPage(${JSON.stringify(`${originA.url}/alpha`)}),
          browser.newPage(${JSON.stringify(`${originA.url}/beta`)}),
        ]);
        const titles = await Promise.all([
          a.evaluate(() => document.getElementById("h").textContent),
          b.evaluate(() => document.getElementById("h").textContent),
        ]);
        await Promise.all([a.close(), b.close()]);
        return titles;
      `,
    });
    assert.deepEqual(multiRes.result, ["/alpha", "/beta"]);

    // 8. A person's takeover refused to the agent by the gate and its hold, on real Chromium OOPIF iframe
    const ctxId = await new Promise<string>((resolve, reject) => {
      const ws = new WsClient(wsUrl);
      ws.on("open", () => ws.send(JSON.stringify({ id: 1, method: "Target.createBrowserContext", params: {} })));
      ws.on("message", (buf) => {
        const m = JSON.parse(buf.toString("utf8"));
        if (m.id === 1) {
          ws.close();
          resolve(m.result.browserContextId);
        }
      });
      ws.on("error", reject);
    });
    const hub = new ViewHub();
    const hold = new BrowserAgentHold({ hub, name: () => "agent: side-test", later: () => () => {} });
    let openedPageId = "";
    let humanTaken = false;
    let leaveHuman: (() => void) | null = null;

    const gateWss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    wssList.push(gateWss);
    await new Promise<void>((r) => gateWss.once("listening", () => r()));
    const gatePort = (gateWss.address() as { port: number }).port;
    gateWss.on("connection", (client) => {
      const upstream = new WsClient(wsUrl);
      const gate = new Gate({
        context: ctxId,
        contextOf: () => undefined,
        opened: (tid) => {
          if (!openedPageId) openedPageId = tid;
        },
        act: (targetId, method) => hold.act("chat:side", targetId, method),
      });
      const sendUp = (list: string[]) => { for (const m of list) if (upstream.readyState === WsClient.OPEN) upstream.send(m); };
      const sendDown = (list: string[]) => { for (const m of list) if (client.readyState === WsClient.OPEN) client.send(m); };
      const queued: string[] = [];
      upstream.on("open", () => { for (const m of queued.splice(0)) sendUp([m]); });
      client.on("message", (buf) => {
        const res = gate.fromClient(buf.toString("utf8"));
        if (upstream.readyState === WsClient.OPEN) sendUp(res.up);
        else queued.push(...res.up);
        sendDown(res.down);
      });
      upstream.on("message", (buf) => {
        const txt = buf.toString("utf8");
        if (gate.wants(txt)) {
          const res = gate.fromChrome(txt);
          sendUp(res.up);
          sendDown(res.down);
        } else {
          sendDown([txt]);
        }
      });
      client.on("close", () => upstream.close());
      upstream.on("close", () => client.close());
    });

    const gateStateDir = scratch("gate-state-");
    // Turn 1: open OOPIF host page and snapshot the cross-origin button
    const gateSnap = await runCodeAct({
      ws: `ws://127.0.0.1:${gatePort}/browser/side-session`,
      stateDir: gateStateDir,
      consoleObj: silentConsole,
      code: `
        await page.goto(${JSON.stringify(`${originA.url}/oopif-host`)}, { waitUntil: "load" });
        await sleep(200);
        return await page.snapshot();
      `,
    });
    const gateBtn = /button "Pay Now" \[(e\d+)\]/.exec(String(gateSnap.result));
    assert.ok(gateBtn && openedPageId, `expected OOPIF button & pageId, got:\n${gateSnap.result}`);

    // Human takes control of the top-level page browser:<openedPageId>
    leaveHuman = hub.join(`browser:${openedPageId}`, { name: "alice", control: true, taken: true, tell: () => {} });
    humanTaken = true;
    assert.equal(humanTaken, true);

    // Turn 2: trying to click inside the OOPIF iframe must be refused immediately as TakeoverError!
    await assert.rejects(
      () =>
        runCodeAct({
          ws: `ws://127.0.0.1:${gatePort}/browser/side-session`,
          stateDir: gateStateDir,
          consoleObj: silentConsole,
          code: `await page.click(${JSON.stringify(gateBtn[1]!)});`,
        }),
      (err: any) => err instanceof TakeoverError && err.isTakeover === true && /alice is controlling browser:/.test(err.message),
    );

    leaveHuman?.();
    hold.close();
  },
);
