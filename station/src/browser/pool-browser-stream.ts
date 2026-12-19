// A status socket view of the current pool login. Two unacknowledged pictures at most.
import type { Duplex } from "node:stream";
import { wall } from "../ops/fibers.ts";
import type { PoolBrowserLike, PoolBrowserView } from "./pool-browser.ts";
import type { ScreenInput } from "../screens/source.ts";
import { PoolBrowserKind as Kind, type PoolBrowserEnd, type PoolBrowserFit, type PoolBrowserNav, POOL_BROWSER_CLIPBOARD_MOST, POOL_BROWSER_FRAME_MOST, poolBrowserAction, poolBrowserFrame, poolBrowserRead } from "./pool-browser-wire.ts";

const HELD = 2;
const BUFFER_MOST = 2 * POOL_BROWSER_FRAME_MOST + 8192;
const PENDING_ACTIONS_MOST = 256;

type CursorWatchView = PoolBrowserView & { watchCursor?: (cb: (shape: string) => void) => () => void };
type PendingStreamAction =
  | { t: "input"; input: ScreenInput }
  | { t: "paste"; text: string }
  | { t: "resize"; fit: PoolBrowserFit }
  | { t: "nav"; action: PoolBrowserNav }
  | { t: "open"; url: string }
  | { t: "switch"; tabId: string }
  | { t: "close"; tabId: string };

function isCoalescableMove(item: PendingStreamAction | undefined): item is { t: "input"; input: Extract<ScreenInput, { t: "pointer" }> } {
  return item?.t === "input" && item.input.t === "pointer" && item.input.kind === "move" && !item.input.relative;
}

function isHoverMove(item: PendingStreamAction | undefined): boolean {
  return isCoalescableMove(item) && item.input.buttons === 0;
}

export async function servePoolBrowser(socket: Duplex, head: Buffer, browser: PoolBrowserLike, allowed: () => boolean, options: { clipboard?: boolean } = {}): Promise<void> {
  const iter = socket[Symbol.asyncIterator]();
  const incoming = poolBrowserRead(async () => {
    const next = await iter.next();
    return next.done ? null : Buffer.from(next.value);
  }, head);

  const pendingKeys = new Map<string, Extract<ScreenInput, { t: "key" }>>();
  let pointer: Extract<ScreenInput, { t: "pointer" }> | null = null;
  let done = false;
  const current: {
    view: PoolBrowserView | null;
    wake: (() => void) | null;
    clipOff: (() => void) | null;
    cursorOff: (() => void) | null;
  } = { view: null, wake: null, clipOff: null, cursorOff: null };
  let releaseDone = Promise.resolve();
  let active = "";
  let fit: PoolBrowserFit = { width: 1280, height: 900, scale: 1 };
  let pendingFrames = 0;
  let previousTabs = "";
  let previousState = "";
  let previousConfig = "";
  let lastCursorShape = "default";
  let pendingRefresh = false;
  let refreshing: Promise<void> | null = null;
  const pendingActions: PendingStreamAction[] = [];
  let drainingActions = false;

  function write(kind: number, payload: Buffer): void {
    if (done || socket.destroyed || !allowed()) return;
    if (socket.writableLength + payload.length > BUFFER_MOST) { end("error"); return; }
    socket.write(poolBrowserFrame(kind, payload));
  }

  function json(kind: number, value: unknown): void {
    write(kind, Buffer.from(JSON.stringify(value)));
  }

  function end(reason?: PoolBrowserEnd): void {
    if (done) return;
    done = true;
    current.wake?.();
    if (reason && !socket.destroyed) {
      const stop = wall.after(2000, () => socket.destroy()); // timer: cap the terminal frame's drain on a stalled client
      socket.once("close", stop);
      socket.end(poolBrowserFrame(Kind.ended, Buffer.from(JSON.stringify({ reason }))), () => socket.destroy());
    } else socket.destroy();
  }

  function live() { return !done && allowed(); }

  function release(): void {
    const old = current.view;
    current.view = null;
    current.clipOff?.();
    current.clipOff = null;
    current.cursorOff?.();
    current.cursorOff = null;
    current.wake?.();
    if (!old) return;
    // Cancel any in-flight/queued paste immediately so disconnect never sends Ctrl+V while releasing held keys.
    (old as { cancelPaste?: () => void }).cancelPaste?.();
    const held: ScreenInput[] = [...pendingKeys.values()].map((key) => ({ ...key, kind: "up" }));
    if (pointer && pointer.buttons !== 0) held.push({ ...pointer, kind: "up", buttons: 0 });
    pendingKeys.clear();
    pointer = null;
    releaseDone = releaseDone.then(async () => {
      try {
        await Promise.allSettled(held.map((input) => old.input(input)));
      } finally { old.close(); }
    });
  }

  async function capture(selected: PoolBrowserView): Promise<void> {
    while (live() && current.view === selected) {
      if (pendingFrames >= HELD) {
        await new Promise<void>((resolve) => { current.wake = resolve; });
        current.wake = null;
        continue;
      }
      const picture = await selected.next();
      if (!live() || current.view !== selected) return;
      if (picture === null) {
        if (browser.tabs().active === active) {
          // Let the browser connection handle a pending target removal before we end the stream.
          await browser.state(active);
          if (!live() || current.view !== selected) return;
        }
        if (browser.tabs().active === active) end("error");
        else refresh();
        return;
      }
      if (picture.data.byteLength > POOL_BROWSER_FRAME_MOST) {
        selected.reduceFrameSize();
        continue;
      }
      if (picture.config !== undefined) {
        const config = JSON.stringify({ width: picture.config.width, height: picture.config.height, dpr: fit.scale });
        if (config !== previousConfig) { previousConfig = config; write(Kind.config, Buffer.from(config)); }
      }
      pendingFrames++;
      write(Kind.frame, Buffer.from(picture.data.buffer, picture.data.byteOffset, picture.data.byteLength));
    }
  }

  async function refreshNow(): Promise<void> {
    while (pendingRefresh && live()) {
      pendingRefresh = false;
      const tabs = browser.tabs();
      const nextTabs = JSON.stringify(tabs);
      if (previousTabs !== nextTabs) { previousTabs = nextTabs; write(Kind.tabs, Buffer.from(nextTabs)); }
      if (active !== tabs.active || current.view === null) {
        release();
        await releaseDone;
        if (!live()) return;
        active = tabs.active;
        const selected = await browser.view(active, fit);
        if (!live() || browser.tabs().active !== active) {
          selected.close();
          continue;
        }
        current.view = selected;
        if (options.clipboard) {
          current.clipOff = selected.watchClipboard((clip) => {
            if (clip.type !== "text" || current.view !== selected) return;
            const bytes = Buffer.from(clip.text, "utf8");
            if (bytes.length > 0 && bytes.length <= POOL_BROWSER_CLIPBOARD_MOST) write(Kind.clipboard, bytes);
          });
        }
        previousConfig = "";
        previousState = "";
        lastCursorShape = "default";
        json(Kind.config, { width: Math.round(fit.width * fit.scale), height: Math.round(fit.height * fit.scale), dpr: fit.scale });
        json(Kind.cursor, { shape: "default" });
        const watchable = selected as CursorWatchView;
        if (typeof watchable.watchCursor === "function") {
          current.cursorOff = watchable.watchCursor((shape) => {
            if (current.view !== selected || !shape || shape === lastCursorShape) return;
            lastCursorShape = shape;
            json(Kind.cursor, { shape });
          });
        }
        void capture(selected).catch(() => end("error"));
      }
      const state = await browser.state(active);
      if (!state) continue;
      const nextState = JSON.stringify(state);
      if (nextState !== previousState) { previousState = nextState; write(Kind.state, Buffer.from(nextState)); }
    }
  }

  function refresh(): void {
    if (done) return;
    pendingRefresh = true;
    if (refreshing !== null) return;
    refreshing = refreshNow().catch(() => end("error")).finally(() => {
      refreshing = null;
      if (pendingRefresh) refresh();
    });
  }

  function enqueueAction(item: PendingStreamAction): void {
    const tail = pendingActions.at(-1);
    if (isCoalescableMove(item) && isCoalescableMove(tail) && item.input.buttons === tail.input.buttons) {
      pendingActions[pendingActions.length - 1] = item;
      kickActions();
      return;
    }
    if (pendingActions.length >= PENDING_ACTIONS_MOST) {
      const dropHoverIdx = pendingActions.findIndex((entry) => isHoverMove(entry));
      if (dropHoverIdx >= 0) {
        pendingActions.splice(dropHoverIdx, 1);
      } else if (isHoverMove(item)) {
        kickActions();
        return;
      } else {
        // Never silently drop key-ups, clicks, drags, text, or control actions on queue overflow: fail closed.
        end("error");
        return;
      }
    }
    pendingActions.push(item);
    kickActions();
  }

  function kickActions(): void {
    if (drainingActions || !live()) return;
    drainingActions = true;
    void (async () => {
      try {
        while (pendingActions.length > 0 && live()) {
          if (refreshing !== null) await refreshing;
          if (!live()) break;
          const item = pendingActions.shift()!;
          switch (item.t) {
            case "input": {
              const view = current.view;
              if (view === null || browser.tabs().active !== active) break;
              if (item.input.t === "key") {
                if (item.input.kind === "down") pendingKeys.set(item.input.code || item.input.key, item.input);
                else pendingKeys.delete(item.input.code || item.input.key);
              }
              if (item.input.t === "pointer") pointer = item.input;
              await view.input(item.input);
              if (
                item.input.t === "pointer" &&
                item.input.kind === "move" &&
                typeof (view as CursorWatchView).watchCursor !== "function"
              ) {
                void view.cursorShape().then((shape) => {
                  if (shape && current.view === view) {
                    lastCursorShape = shape;
                    json(Kind.cursor, { shape });
                  }
                }).catch(() => {});
              }
              break;
            }
            case "paste": {
              const view = current.view;
              if (view === null || browser.tabs().active !== active || item.text === "") break;
              if (view.paste) await view.paste(item.text);
              else await view.input({ t: "text", text: item.text });
              break;
            }
            case "resize":
              if (fit.width !== item.fit.width || fit.height !== item.fit.height || fit.scale !== item.fit.scale) {
                fit = item.fit;
                release();
                refresh();
              }
              break;
            case "nav":
              await browser.navigate(active, item.action, live);
              break;
            case "open":
              await browser.openTab(item.url, live);
              break;
            case "switch":
              browser.switchTab(item.tabId);
              break;
            case "close":
              if (item.tabId === active && browser.tabs().tabs.some((tab) => tab.id === active && !tab.primary)) {
                release();
                await releaseDone;
              }
              await browser.closeTab(item.tabId);
              break;
          }
        }
      } catch {
        end("error");
      } finally {
        drainingActions = false;
        if (pendingActions.length > 0 && live()) kickActions();
      }
    })();
  }

  socket.on("error", () => end());
  const off = browser.watch({ changed: refresh, ended: end });
  refresh();
  try {
    for (let frame = await incoming.next(); frame !== null && live(); frame = await incoming.next()) {
      const action = poolBrowserAction(frame.kind, frame.payload);
      if (!action) { end("error"); break; }
      if (action.t === "ack") {
        if (pendingFrames > 0) pendingFrames--;
        current.wake?.();
        continue;
      }
      if (action.t === "paste" && action.text === "") continue;
      enqueueAction(action);
    }
  } catch { end("error"); }
  finally {
    off();
    release();
    end();
  }
}
