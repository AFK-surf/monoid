// How its person likes it on this device, as the core keeps it (its `prefs` topic, `prefs.set`; client/core-ts/src/prefs.ts):
// the lists' filter, the appearance, whose pictures lead a row, times as dates, keys changed, the workspace and the chat
// last open, each chat's history tabs, an invite code kept through signing in. The page reads them at once, before the
// core answers, from a copy of the core's last value in localStorage (`stillfail.prefs`): the first paint is as it was
// left (the sidebar filtered, the theme set; index.html reads the appearance's own copy before the page's code runs). The
// core is what they are: its value overwrites the copy whenever it comes. A core from before prefs answers the topic
// with an error: the copy is then all there is, written here as before.
import { useSyncExternalStore } from "preact/compat";
import { core } from "./core/react.ts";
import type { DeviceView, PrefsView } from "./core/shapes.ts";

const COPY = "stillfail.prefs";
/** The appearance's own copy, read by index.html before the first paint (and by pages from before prefs). */
const APPEARANCE = "stillfail.appearance";
/** The motion's own copy, read by index.html before the first paint, as the appearance's. */
const MOTION = "stillfail.motion";

/** The prefs with what the core fills in when nothing was chosen (its shape leaves them optional). */
export type Prefs = Required<Omit<PrefsView, "productName" | "product" | "workspace" | "invite" | "device" | "windowZoom" | "terminalZoom" | "language" | "lang" | "badge" | "badgeKinds" | "rail" | "dropAs" | "archiveHint" | "accent" | "groundTint" | "commaTheme" | "commaCustomHue" | "commaCustomChroma" | "commaCustomLightness" | "commaCustomScheme" | "noticeWindow" | "noticeWindowOnTop" | "snoozeFor" | "motion" | "glass" | "haptics" | "swipeArchive" | "dht" | "meshDscp" | "otherWorkspaces" | "appUpdate" | "screenTouch" | "screenQuality" | "screenBitrate" | "screenChroma444" | "screenGamepadMouse" | "screenHoldMenu" | "screenAutoFit" | "screenBrowserDesktop" | "screenFps" | "screenCodec" | "screenMouse" | "screenKeyMap" | "screenKeepCtrl" | "faces" | "keymap" | "railView" | "listDisplay" | "folderSort" | "folderStatusOrder" | "fillOff" | "fillMax" | "snowballBest" | "shareLook" | "workspaceOrder" | "workspacePinned" | "workspaceWindows" | "loneWindows" | "profileProviderGroups" | "cpuDial" | "sendKey" | "speechMode" | "speechPlugin" | "speechStation" | "speechPorts" | "testChannel" | "reports" | "traced" | "staleBuild" | "classic" | "classicByAccount" | "newcomer">> & Pick<PrefsView, "workspace" | "invite" | "windowZoom" | "terminalZoom" | "language" | "lang" | "badge" | "badgeKinds" | "rail" | "dropAs" | "archiveHint" | "accent" | "groundTint" | "commaTheme" | "commaCustomHue" | "commaCustomChroma" | "commaCustomLightness" | "commaCustomScheme" | "noticeWindow" | "noticeWindowOnTop" | "snoozeFor" | "motion" | "glass" | "haptics" | "swipeArchive" | "dht" | "meshDscp" | "appUpdate" | "screenTouch" | "screenQuality" | "screenBitrate" | "screenChroma444" | "screenGamepadMouse" | "screenHoldMenu" | "screenAutoFit" | "screenBrowserDesktop" | "screenFps" | "screenCodec" | "screenMouse" | "screenKeyMap" | "screenKeepCtrl" | "faces" | "keymap" | "railView" | "listDisplay" | "folderSort" | "folderStatusOrder" | "fillOff" | "fillMax" | "snowballBest" | "shareLook" | "workspaceOrder" | "workspacePinned" | "workspaceWindows" | "loneWindows" | "profileProviderGroups" | "cpuDial" | "sendKey" | "speechMode" | "speechPlugin" | "speechStation" | "speechPorts" | "testChannel" | "reports" | "traced" | "staleBuild" | "classic" | "classicByAccount" | "newcomer"> & { device: Required<Omit<DeviceView, "locale">> & Pick<DeviceView, "locale"> };
/** What `prefs.set` takes: a field, or a map's entries (null: gone). */
type PrefsPatch = { [K in keyof Omit<Prefs, "device">]?: NonNullable<Prefs[K]> extends Record<string, infer V> ? Record<string, V | null> : Prefs[K] | null };

const DEFAULTS: Prefs = {
  onlyMine: false, onlyWatching: false, listFilter: {}, listScope: {}, groupCollapsed: {}, appearance: "system", rowPicture: "auto", absoluteTime: false, monoidHintDismissed: false, christmasRecapSeen: false, keys: {}, lastChat: {}, openChat: {}, chatTabs: {}, remoteTabs: {}, dropFiles: {}, driveViews: {}, filesTabs: {}, driveFavorites: {}, driveFavoritesHidden: {}, hiddenWorkspaces: {}, resume: {}, stationUpdatesDismissed: {}, rails: {}, barsBy: {}, fonts: {}, previewSizes: {}, sidebars: {}, trouble: {}, jobsSeen: {}, failsGone: {}, speechConfig: {}, moveTo: {}, saveTo: {}, webPartitions: {}, qcc: {}, boardViews: {}, boardGroups: {}, boardShowEmpty: {}, boardDrafts: {},
  // 实验性功能, as the core fills them in (features.ts), before it has answered: none on.
  experimental: {}, features: {}, experimentalItems: [],
  // As the core fills it in (prefs.ts readerOf), before it has answered.
  reader: { size: 16, line: 1.7, margin: 22, face: "sans", indent: true, paper: "follow", width: "standard" },
  // As the core fills it in (prefs.ts typographyOf), before it has answered.
  typography: { textSize: 100, codeScale: 100, lineHeight: "normal", uiCjkScale: 100, textCjkScale: 100, textCjkScaleOwn: false, codeCjkScale: 100, uiCjkWeight: 0, textCjkWeight: 0, textCjkWeightOwn: false, codeCjkWeight: 0, cjkAutoSpace: true, codeLigatures: true },
  // As the core fills it in (prefs.ts barsOf).
  bars: { sets: [["chats", "profiles", "stations", "files"], ["remote", "archive", "usage", "connects"]], current: 0 },
  device: { app: "", phone: false, handoff: false },
};

function storage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePrefs(raw: unknown): Prefs {
  if (!isPlainObject(raw)) return DEFAULTS;
  const defaults = DEFAULTS as unknown as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...defaults };
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const def = defaults[key];
    if (def !== undefined) {
      if (Array.isArray(def)) {
        if (Array.isArray(value)) merged[key] = value;
      } else if (isPlainObject(def)) {
        if (isPlainObject(value)) {
          const out: Record<string, unknown> = { ...def };
          for (const [k, v] of Object.entries(value)) {
            if (v !== undefined) out[k] = v;
          }
          merged[key] = out;
        }
      } else if (value !== null) {
        merged[key] = value;
      }
    } else if (value !== null) {
      merged[key] = value;
    }
  }
  if (merged.appearance !== "system" && merged.appearance !== "light" && merged.appearance !== "dark") {
    merged.appearance = DEFAULTS.appearance;
  }
  return merged as unknown as Prefs;
}

/** The prefs as the core says them, with what it fills in where they say nothing. */
const fromCore = (value: PrefsView): Prefs => normalizePrefs(value);

function copied(): Prefs {
  try {
    const raw = storage()?.getItem(COPY);
    if (raw) return normalizePrefs(JSON.parse(raw));
  } catch { /* unreadable: the defaults */ }
  return DEFAULTS;
}

let current: Prefs | null = null;
let listening = false;
/** Changes sent and not answered yet; the core's values meanwhile wait, the latest shown once all are. */
let sending = 0;
let waiting: Prefs | null = null;
const watchers = new Set<() => void>();

function keep(next: Prefs): void {
  current = next;
  const s = storage();
  if (s) {
    try { s.setItem(COPY, JSON.stringify(next)); } catch { /* private mode or quota: not copied */ }
    try {
      if (next.appearance === "system") s.removeItem(APPEARANCE);
      else s.setItem(APPEARANCE, next.appearance);
    } catch { /* private mode: not copied */ }
    try {
      if (next.motion === "reduce" || next.motion === "full") s.setItem(MOTION, next.motion);
      else s.removeItem(MOTION);
    } catch { /* private mode: not copied */ }
  }
  for (const f of [...watchers]) {
    if (!watchers.has(f)) continue;
    try { f(); } catch { /* isolate watcher failure */ }
  }
}

function listen(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  try {
    core().subscribe({ topic: "prefs" }, (value) => {
      if (!isPlainObject(value)) return;
      const next = fromCore(value as PrefsView);
      if (sending) waiting = next;
      else keep(next);
    }, () => undefined);
  } catch {
    listening = false;
  }
}

/** The prefs now: the core's, or its last value copied here until it answers. */
export function prefs(): Prefs {
  current ??= copied();
  listen();
  return current;
}

/** Changes them: shown at once, then as the core has them. */
export function setPrefs(patch: PrefsPatch): void {
  const now = prefs();
  const next = { ...now } as Record<string, unknown>;
  const defaults = DEFAULTS as unknown as Record<string, unknown>;
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const before = (now as unknown as Record<string, unknown>)[field];
    if (isPlainObject(value)) {
      const map = isPlainObject(before) ? { ...before } : {};
      for (const [k, v] of Object.entries(value)) {
        if (v === undefined) continue;
        if (v === null) delete map[k];
        else map[k] = v;
      }
      next[field] = map;
    } else if (value === null) {
      if (field in defaults) next[field] = defaults[field];
      else delete next[field];
    } else {
      next[field] = value;
    }
  }
  keep(normalizePrefs(next));
  let pending: Promise<unknown>;
  try {
    pending = core().call("prefs.set", patch);
  } catch {
    return;
  }
  sending++;
  // A core from before prefs refuses it: the copy here is what is kept.
  Promise.resolve(pending).catch(() => undefined).finally(() => {
    if (--sending || !waiting) return;
    const latest = waiting;
    waiting = null;
    keep(latest);
  });
}

const watch = (f: () => void) => { watchers.add(f); listen(); return () => { watchers.delete(f); }; };

/** Calls `f` whenever the prefs change; returns how to stop. */
export const onPrefs = watch;

/**
 * What `pick` reads of the prefs, redrawn only when that changes: any change of them (a chat's tabs kept as its panel
 * opens, the chat last open, the core's echo of each) would otherwise redraw everything that reads one of them, the app
 * whole from its root. `pick` returns a value or one of the prefs' own fields, not a new object or array.
 */
export function usePrefs<T>(pick: (p: Prefs) => T): T {
  return useSyncExternalStore(watch, () => pick(prefs()), () => pick(prefs()));
}
