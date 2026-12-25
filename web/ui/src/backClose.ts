// Back closes what lies over the page, on a touch screen as a phone's apps do: each open layer (a sheet, a menu, a file
// over everything, a dialog) holds an entry of the browser's history of its own, the page's address with `stillfailLayer`
// (how many layers deep) added to the router's state, so the router sees the same page. Back leaves that entry and the
// layers over where it lands close; a layer closed another way (its ×, the scrim) goes back off its entry itself.
import { useEffect, useRef } from "preact/compat";

interface Layer { depth: number; close: () => void; gone: boolean }

const layers: Layer[] = [];
/** The entry in view as last seen: back or forward is told by where it came from. */
let last = { idx: 0, layer: 0 };
/** A `history.back()` we started and have not seen land in `popstate` yet. */
let backing = false;
/** Deferred back off a closed layer's entry: cancelled if another layer reuses the entry or navigation moves first. */
let releaseTimer: ReturnType<typeof setTimeout> | null = null;
/** Fallback back after `history.forward()` onto a dead-end stale entry: cancelled if navigation moves first. */
let forwardTimer: ReturnType<typeof setTimeout> | null = null;
/** Monotonic count of history writes and `popstate` arrivals, so delayed timers never act across newer navigations. */
let navSeq = 0;

// `emberLayer`: an entry made before the rename (a reload keeps the history).
const layerOf = (state: unknown): number => {
  const s = state as { stillfailLayer?: unknown; emberLayer?: unknown } | null;
  const raw = s?.stillfailLayer ?? s?.emberLayer;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
};
const idxOf = (state: unknown): number => {
  const raw = (state as { idx?: unknown } | null)?.idx;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
};
const touch = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(hover: none) and (pointer: coarse)").matches;

function cancelTimers() {
  if (releaseTimer !== null) {
    clearTimeout(releaseTimer);
    releaseTimer = null;
  }
  if (forwardTimer !== null) {
    clearTimeout(forwardTimer);
    forwardTimer = null;
  }
}

function stepBack() {
  backing = true;
  history.back();
}

let listening = false;
function listen() {
  if (listening) return;
  listening = true;
  const seen = () => { last = { idx: idxOf(history.state), layer: layerOf(history.state) }; };
  seen();
  // Where back or forward went is told by where it came from, so the entries the router writes are noted too.
  for (const name of ["pushState", "replaceState"] as const) {
    const write = history[name];
    history[name] = function (this: History, ...args: Parameters<History["pushState"]>) {
      write.apply(this, args);
      navSeq++;
      backing = false;
      cancelTimers();
      seen();
    };
  }
  window.addEventListener("popstate", () => {
    const seq = ++navSeq;
    backing = false;
    cancelTimers();
    const layer = layerOf(history.state), idx = idxOf(history.state);
    const backward = idx < last.idx || (idx === last.idx && layer < last.layer);
    last = { idx, layer };
    const closing: Layer[] = [];
    while (layers.length && layers.at(-1)!.depth > layer) {
      const gone = layers.pop()!;
      gone.gone = true;
      closing.push(gone);
    }
    let firstErr: unknown;
    let hasErr = false;
    for (const gone of closing) {
      try {
        gone.close();
      } catch (err) {
        if (!hasErr) {
          firstErr = err;
          hasErr = true;
        }
      }
    }
    // Landed on the entry of a layer no longer open (left by a page opened from it): pass it the way we were going;
    // forward with nothing past it, back to where that came from, as if forward had nothing to go to.
    if (navSeq === seq && layer > 0 && !layers.some((l) => l.depth === layer)) {
      if (backward) stepBack();
      else {
        history.forward();
        forwardTimer = setTimeout(() => {
          forwardTimer = null;
          if (navSeq === seq && !backing) stepBack();
        }, 200);
      }
    }
    if (hasErr) throw firstErr;
  });
}

function hold(close: () => void): Layer {
  listen();
  cancelTimers();
  const depth = (layers.at(-1)?.depth ?? 0) + 1;
  const current = history.state;
  const base = current !== null && typeof current === "object" && !Array.isArray(current)
    ? (current as Record<string, unknown>)
    : null;
  const state = { ...base, stillfailLayer: depth };
  // The entry of a layer just closed by hand, not yet gone back off (a menu giving way to the sheet it opened): reused.
  if (layerOf(current) >= depth) history.replaceState(state, "");
  else history.pushState(state, "");
  const layer: Layer = { depth, close, gone: false };
  layers.push(layer);
  return layer;
}

function release(layer: Layer) {
  if (layer.gone) return;
  layer.gone = true;
  const at = layers.indexOf(layer);
  if (at >= 0) layers.splice(at, 1);
  // After what closed it has run: a page it opened has taken the entry's place (then it stays, passed by back later),
  // or another layer has taken it over.
  if (releaseTimer !== null) clearTimeout(releaseTimer);
  const seq = navSeq;
  releaseTimer = setTimeout(() => {
    releaseTimer = null;
    if (navSeq !== seq || backing) return;
    const desired = layers.at(-1)?.depth ?? 0;
    if (layerOf(history.state) <= desired) return;
    stepBack();
  });
}

/** While `open` (on a touch screen), back calls `close` instead of leaving the page. */
export function useBackClose(open: boolean, close: () => void) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open || !touch()) return;
    const layer = hold(() => latest.current());
    return () => release(layer);
  }, [open]);
}
