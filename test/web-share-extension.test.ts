import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../apps/extension/background.js", import.meta.url), "utf8");
const origin = "https://app.still.fail";
const path = "/o/ws/st/chat?entry=12";
type Tab = { id: number; windowId: number; lastAccessed: number; ready: boolean };
type Reply = (result: { ok: boolean }) => void;

function extension(tabs: Tab[]) {
  const navigated: Array<[number, unknown]> = [];
  const opened: Array<{ url: string; windowId?: number; active: boolean }> = [];
  const activated: number[] = [];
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
      },
      create: async (tab: typeof opened[number]) => { opened.push(tab); },
    },
    windows: { onRemoved: noListener, update: async () => {}, getLastFocused: async () => ({ id: 9 }) },
    scripting: { executeScript: async ({ target, func, args }: { target: { tabId: number }; func: Function; args: unknown[] }) => {
      const tab = tabs.find((tab) => tab.id === target.tabId)!;
      const window = Object.assign(new EventTarget(), {
        postMessage: (message: { stillfailNavigate: string }) => {
          if (tab.ready) navigated.push([tab.id, message.stillfailNavigate]);
        },
      });
      if (tab.ready) window.addEventListener("stillfail.share.open", (event) => {
        navigated.push([tab.id, (event as CustomEvent).detail]);
        event.preventDefault();
      });
      const result = runInNewContext(`(${func})(...args)`, { window, location: { origin }, CustomEvent, args });
      return [{ result }];
    } },
  };
  runInNewContext(source, { chrome, URL });
  return {
    navigated, opened, activated,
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
  const app = extension([{ id: 1, windowId: 8, lastAccessed: 4, ready: false }, { id: 2, windowId: 9, lastAccessed: 1, ready: true }]);
  assert.equal(await app.share(), true);
  assert.deepEqual(app.activated, [2]);
  assert.deepEqual(app.navigated, [[2, path]]);
  assert.deepEqual(app.opened, []);
});
