// The console's stand-in for the web's prefs (../prefs.ts, which follows the core's `prefs` topic): the console runs no
// core, so its prefs are the copy the core last left in this origin's localStorage (`stillfail.prefs`, with what it
// fills in where nothing was chosen), read once; what the console changes of them (times as dates) is kept there. The
// console's build puts this in place of ../prefs.ts (web/vite.config.ts), so theme.ts, i18n.ts and ui.tsx need no core.
import { useSyncExternalStore } from "preact/compat";
import type { Prefs } from "../prefs.ts";

export type { Prefs };

const COPY = "stillfail.prefs";

/** What the console reads of them when nothing was kept (../prefs.ts DEFAULTS, as far as the console reads them). */
const DEFAULTS = { appearance: "system", absoluteTime: false, keys: {} } as unknown as Prefs;

function storage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

const isPlainObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const APPEARANCES = new Set(["system", "light", "dark"]);

let current: Prefs | null = null;
const watchers = new Set<() => void>();

/** The prefs now: the copy the core left, or what is filled in. */
export function prefs(): Prefs {
  if (current) return current;
  try {
    const raw = storage()?.getItem(COPY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    const kept = isPlainObj(parsed) ? { ...parsed } : {};
    // (the language said as the device was when the core last ran, where none was chosen: the device's now instead)
    if (!kept.language) delete kept.lang;
    const appearance = typeof kept.appearance === "string" && APPEARANCES.has(kept.appearance) ? kept.appearance : "system";
    const absoluteTime = typeof kept.absoluteTime === "boolean" ? kept.absoluteTime : false;
    const keys = isPlainObj(kept.keys) ? kept.keys : {};
    current = { ...DEFAULTS, ...kept, appearance, absoluteTime, keys } as unknown as Prefs;
  } catch {
    current = DEFAULTS;
  }
  return current;
}

/** Changes them here (a field, or null: gone), kept in the copy. */
export function setPrefs(patch: Partial<Record<keyof Prefs, unknown>>): void {
  const next = { ...prefs() } as Record<string, unknown>;
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete next[field];
    else next[field] = value;
  }
  if ((patch.language === null || patch.language === "") && patch.lang === undefined) delete next.lang;
  current = next as unknown as Prefs;
  try { storage()?.setItem(COPY, JSON.stringify(current)); } catch { /* private mode: not kept */ }
  for (const f of [...watchers]) f();
}

/** Calls `f` whenever the prefs change; returns how to stop. */
export function onPrefs(f: () => void): () => void {
  watchers.add(f);
  return () => { watchers.delete(f); };
}

/** What `pick` reads of the prefs, drawn again when that changes. */
export function usePrefs<T>(pick: (p: Prefs) => T): T {
  return useSyncExternalStore(onPrefs, () => pick(prefs()), () => pick(prefs()));
}
