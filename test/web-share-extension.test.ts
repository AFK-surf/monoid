import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { acceptExtensionNavigation } from "../web/src/mbui/navigate.ts";

const source = readFileSync(new URL("../apps/extension/background.js", import.meta.url), "utf8");
const origin = "https://app.still.fail";
const path = "/o/ws/st/chat?entry=12";
type Tab = { id: number; windowId: number; lastAccessed: number; ready: boolean; discarded?: boolean; stalled?: boolean };
type Reply = (result: { ok: boolean }) => void;

function extension(tabs: Tab[]) {
  const navigated: Array<[number, unknown]> = [];
  const opened: Array<{ url: string; windowId?: number; active: boolean }> = [];
  const activated: number[] = [];
  const stalled = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  const noListener = { addListener: () => {} };
  let receive!: (message: unknown, sender: unknown, reply: Reply) => void;
  const chrome = {
    action: { onClicked: noListener },
    contextMenus: { onClicked: noListener },
    runtime: { onInstalled: noListener, onMessageExternal: { addListener: (listener: typeof receive) => { receive = listener; } } },
    storage: { sync: { get: async () => ({ origin }) } },
    tabs: {
      query: async () => tabs,
      update: async (id: number, update: { active: boolean; url?: string }) => {
        if (update.active) activated.push(id);
        if (update.url) navigated.push([id, update.url]);
        return tabs.find((tab) => tab.id === id);
      },
      create: async (tab: typeof opened[number]) => { opened.push(tab); },
    },
    windows: { onRemoved: noListener, update: async () => {}, getLastFocused: async () => ({ id: 9 }) },
    scripting: { executeScript: async ({ target, func, args }: { target: { tabId: number }; func: () => unknown; args: unknown[] }) => {
      const tab = tabs.find((tab) => tab.id === target.tabId)!;
      if (tab.stalled) {
        stalled.resolve();
        await resume.promise;
      }
      const window = new EventTarget();
      window.addEventListener("stillfail.share.open", (event) => {
        acceptExtensionNavigation(event, tab.ready, (target) => {
          navigated.push([tab.id, target]);
          return true;
        });
      });
      const result = runInNewContext(`(${func})(...args)`, { window, location: { origin }, CustomEvent, args, Date });
      if (tab.stalled) resumed.resolve();
      return [{ result }];
    } },
  };
  runInNewContext(source, { chrome, URL, Date, setTimeout, clearTimeout });
  return {
    navigated, opened, activated,
    stalled: stalled.promise,
    resume: () => { resume.resolve(); return resumed.promise; },
    share: () => new Promise<boolean>((resolve) => receive({ open: origin + path }, { url: origin + "/share" }, (reply) => resolve(reply.ok))),
  };
}

test("sharing opens a new tab when the existing Monoid tab cannot receive the chat", async () => {
  const app = extension([{ id: 1, windowId: 8, lastAccessed: 4, ready: false }]);
  assert.equal(await app.share(), true);
  assert.deepEqual(app.activated, []);
  assert.deepEqual(app.navigated, []);
  assert.deepEqual(app.opened.map(({ url, windowId, active }) => [url, windowId, active]), [[origin + path, 9, true]]);
});

test("sharing prefers an older ready tab over a more recent unready page", async () => {
  const app = extension([
    { id: 1, windowId: 8, lastAccessed: 4, ready: false },
    { id: 2, windowId: 9, lastAccessed: 1, ready: true },
    { id: 3, windowId: 9, lastAccessed: 3, ready: false, discarded: true },
  ]);
  assert.equal(await app.share(), true);
  assert.deepEqual(app.activated, [2]);
  assert.deepEqual(app.navigated, [[2, path]]);
  assert.deepEqual(app.opened, []);
});

test("sharing reloads the most recent discarded tab when no live tab accepts the chat", async () => {
  const app = extension([
    { id: 1, windowId: 8, lastAccessed: 2, ready: false, discarded: true },
    { id: 2, windowId: 9, lastAccessed: 4, ready: false },
    { id: 3, windowId: 9, lastAccessed: 3, ready: false, discarded: true },
  ]);
  assert.equal(await app.share(), true);
  assert.deepEqual(app.activated, [3]);
  assert.deepEqual(app.navigated, [[3, origin + path]]);
  assert.deepEqual(app.opened, []);
});

test("sharing skips a stuck tab and a late script does not open the chat again", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const app = extension([{ id: 1, windowId: 8, lastAccessed: 4, ready: true, stalled: true }, { id: 2, windowId: 9, lastAccessed: 1, ready: true }]);
  const sent = app.share();
  await app.stalled;
  t.mock.timers.tick(1000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(app.activated, [2]);
  assert.equal(await sent, true);
  await app.resume();
  assert.deepEqual(app.navigated, [[2, path]]);
});

test("a ready web app only acknowledges a share it can open", () => {
  const accepted = new CustomEvent("stillfail.share.open", { detail: path, cancelable: true });
  let opened: unknown;
  acceptExtensionNavigation(accepted, true, (target) => { opened = target; return true; });
  assert.equal(opened, path);
  assert.equal(accepted.defaultPrevented, true);

  const refused = new CustomEvent("stillfail.share.open", { detail: path, cancelable: true });
  acceptExtensionNavigation(refused, true, () => false);
  assert.equal(refused.defaultPrevented, false);
});
