// How its person likes it on this device, as the core keeps it (its `prefs` topic, `prefs.set`; client/core-ts/src/prefs.ts):
// the lists' filter, the appearance, whose pictures lead a row, times as dates, keys changed, the workspace and the chat
// last open, each chat's history tabs, an invite code kept through signing in. The page reads them at once, before the
// core answers, from a copy of the core's last value in localStorage (`stillfail.prefs`): the first paint is as it was
// left (the sidebar filtered, the theme set; index.html reads the appearance's own copy before the page's code runs). The
// core is what they are: its value overwrites the copy whenever it comes. A core from before prefs answers the topic
// with `unknown_topic` and writes with `unknown_call`: the copy is then all there is, written here as before.
import { useSyncExternalStore } from "preact/compat";
import { core } from "./core/react.ts";
import type { DeviceView, PrefsView } from "./core/shapes.ts";

const COPY = "stillfail.prefs";
/** The appearance's own copy, read by index.html before the first paint (and by pages from before prefs). */
const APPEARANCE = "stillfail.appearance";
/** The motion's own copy, read by index.html before the first paint, as the appearance's. */
const MOTION = "stillfail.motion";

/** The prefs with what the core fills in when nothing was chosen (its shape leaves them optional). */
export type Prefs = Required<Omit<PrefsView, "productName" | "product" | "workspace" | "invite" | "device" | "windowZoom" | "terminalZoom" | "language" | "lang" | "badge" | "badgeKinds" | "rail" | "dropAs" | "archiveHint" | "accent" | "groundTint" | "commaTheme" | "commaCustomHue" | "commaCustomChroma" | "commaCustomLightness" | "commaCustomScheme" | "noticeWindow" | "noticeWindowOnTop" | "snoozeFor" | "motion" | "glass" | "haptics" | "swipeArchive" | "dht" | "meshDscp" | "otherWorkspaces" | "appUpdate" | "screenTouch" | "screenQuality" | "screenBitrate" | "screenChroma444" | "screenGamepadMouse" | "screenHoldMenu" | "screenAutoFit" | "screenBrowserDesktop" | "screenFps" | "screenCodec" | "screenMouse" | "screenKeyMap" | "screenKeepCtrl" | "faces" | "keymap" | "railView" | "listDisplay" | "folderSort" | "folderStatusOrder" | "fillOff" | "fillMax" | "snowballBest" | "shareLook" | "workspaceOrder" | "workspacePinned" | "workspaceWindows" | "loneWindows" | "profileProviderGroups" | "cpuDial" | "sendKey" | "speechMode" | "speechPlugin" | "speechStation" | "speechPorts" | "voiceProvider" | "voiceCodexProfile" | "testChannel" | "reports" | "traced" | "staleBuild" | "classic" | "classicByAccount" | "newcomer">> & Pick<PrefsView, "workspace" | "invite" | "windowZoom" | "terminalZoom" | "language" | "lang" | "badge" | "badgeKinds" | "rail" | "dropAs" | "archiveHint" | "accent" | "groundTint" | "commaTheme" | "commaCustomHue" | "commaCustomChroma" | "commaCustomLightness" | "commaCustomScheme" | "noticeWindow" | "noticeWindowOnTop" | "snoozeFor" | "motion" | "glass" | "haptics" | "swipeArchive" | "dht" | "meshDscp" | "appUpdate" | "screenTouch" | "screenQuality" | "screenBitrate" | "screenChroma444" | "screenGamepadMouse" | "screenHoldMenu" | "screenAutoFit" | "screenBrowserDesktop" | "screenFps" | "screenCodec" | "screenMouse" | "screenKeyMap" | "screenKeepCtrl" | "faces" | "keymap" | "railView" | "listDisplay" | "folderSort" | "folderStatusOrder" | "fillOff" | "fillMax" | "snowballBest" | "shareLook" | "workspaceOrder" | "workspacePinned" | "workspaceWindows" | "loneWindows" | "profileProviderGroups" | "cpuDial" | "sendKey" | "speechMode" | "speechPlugin" | "speechStation" | "speechPorts" | "voiceProvider" | "voiceCodexProfile" | "testChannel" | "reports" | "traced" | "staleBuild" | "classic" | "classicByAccount" | "newcomer"> & { device: Required<Omit<DeviceView, "locale">> & Pick<DeviceView, "locale"> };
/** What `prefs.set` takes: a field, or a map's entries (null: gone); `chatViewOptions` merges per option key. */
type PrefsPatch = { [K in keyof Omit<Prefs, "device" | "chatViewOptions">]?: NonNullable<Prefs[K]> extends Record<string, infer V> ? Record<string, V | null> : Prefs[K] | null } & {
  chatViewOptions?: Record<string, Record<string, string | null> | null> | null;
};

const DEFAULTS: Prefs = {
  onlyMine: false, onlyWatching: false, listFilter: {}, listScope: {}, groupCollapsed: {}, appearance: "system", rowPicture: "auto", absoluteTime: false, monoidHintDismissed: false, gardenAsksClosed: {}, christmasRecapSeen: false, keys: {}, lastChat: {}, openChat: {}, chatTabs: {}, dropFiles: {}, driveViews: {}, filesTabs: {}, driveFavorites: {}, driveFavoritesHidden: {}, hiddenWorkspaces: {}, resume: {}, stationUpdatesDismissed: {}, rails: {}, barsBy: {}, fonts: {}, previewSizes: {}, sidebars: {}, trouble: {}, jobsSeen: {}, failsGone: {}, speechConfig: {}, voiceConfig: {}, moveTo: {}, saveTo: {}, webPartitions: {}, qcc: {}, teamOnboarding: {}, boardViews: {}, boardGroups: {}, boardShowEmpty: {}, boardDrafts: {}, chatViewOptions: {},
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

function cloneDefault<T>(v: T): T {
  if (Array.isArray(v)) return v.map((x) => cloneDefault(x)) as unknown as T;
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = cloneDefault(val);
    return out as T;
  }
  return v;
}

function storage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

function normalizePrefs(value: Partial<Prefs>): Prefs {
  const next = { ...cloneDefault(DEFAULTS), ...value, device: { ...DEFAULTS.device, ...value.device } } as Prefs;
  if (next.appearance !== "system" && next.appearance !== "light" && next.appearance !== "dark") {
    next.appearance = "system";
  }
  if (!next.chatViewOptions || typeof next.chatViewOptions !== "object" || Array.isArray(next.chatViewOptions)) {
    next.chatViewOptions = {};
  }
  return next;
}

/** The prefs as the core says them, with what it fills in where they say nothing. */
const fromCore = (value: PrefsView): Prefs => normalizePrefs(value as Partial<Prefs>);

function copied(): Prefs {
  try {
    const raw = storage()?.getItem(COPY);
    if (raw) return normalizePrefs(JSON.parse(raw) as Partial<Prefs>);
  } catch { /* unreadable: the defaults */ }
  return cloneDefault(DEFAULTS);
}

type PatchEntry = { seq: number; conn: unknown; connGen: number; patch: PrefsPatch; state: "pending" | "acked" };
type CapProbe = "unknown" | "missing" | "supported";

let current: Prefs | null = null;
let confirmed: Prefs | null = null;
let listening = false;
let activeSubGen = 0;
let unsubActive: (() => void) | null = null;
let probedCore: unknown = null;
let connGen = 0;
let topicProbe: CapProbe = "unknown";
let callProbe: CapProbe = "unknown";
let heldWrites: PatchEntry[] = [];
let lastConfirmedVersion: number | null = null;
let awaitingFreshTopic = false;
let needResubAfterDrain = false;
/** Ordered patch log: a refusal drops only its own entry; contiguous acked prefix folds into `confirmed`. */
let nextSeq = 0;
let entries: PatchEntry[] = [];
const watchers = new Set<() => void>();

function hasSupportEvidence(): boolean {
  return topicProbe === "supported" || callProbe === "supported";
}

function canConfirmLegacyOffline(): boolean {
  if (hasSupportEvidence()) return false;
  if (topicProbe !== "missing" || callProbe !== "missing") return false;
  const heldSeqs = new Set(heldWrites.map((h) => h.seq));
  return entries.every((e) => e.state === "acked" || heldSeqs.has(e.seq));
}

function ensureConn(): ReturnType<typeof core> {
  const conn = core();
  if (probedCore !== null && probedCore !== conn) {
    if (unsubActive) {
      try { unsubActive(); } catch { /* ignore */ }
      unsubActive = null;
    }
    connGen += 1;
    activeSubGen += 1;
    listening = false;
    awaitingFreshTopic = false;
    needResubAfterDrain = false;
    lastConfirmedVersion = null;
    topicProbe = "unknown";
    callProbe = "unknown";
    heldWrites = [];
    entries = [];
    probedCore = conn;
    if (current !== null) recompute();
    return conn;
  }
  probedCore = conn;
  return conn;
}

function errCodeOf(err: unknown): string {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string") return msg;
  }
  return typeof err === "string" ? err : "";
}

function isExactUnknownTopic(err: unknown): boolean {
  return errCodeOf(err) === "unknown_topic";
}

function isExactUnknownCall(err: unknown): boolean {
  return errCodeOf(err) === "unknown_call";
}

function dropHeldWrites(): void {
  if (heldWrites.length === 0) return;
  const heldSeqs = new Set(heldWrites.map((h) => h.seq));
  heldWrites = [];
  entries = entries.filter((p) => !heldSeqs.has(p.seq));
}

function confirmHeldWritesLocally(): void {
  if (heldWrites.length === 0) return;
  for (const h of heldWrites) h.state = "acked";
  heldWrites = [];
  drainAckedPrefix(true);
}

function versionOf(value: unknown): number | null {
  if (value && typeof value === "object") {
    const v = (value as { version?: unknown; rev?: unknown }).version ?? (value as { rev?: unknown }).rev;
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
  }
  return null;
}

function applyPatch(base: Prefs, patch: PrefsPatch): Prefs {
  const next = { ...base } as Record<string, unknown>;
  for (const [field, value] of Object.entries(patch)) {
    if (field === "chatViewOptions") {
      if (value === null) {
        next.chatViewOptions = {};
        continue;
      }
      if (typeof value !== "object" || Array.isArray(value)) continue;
      const before = (base.chatViewOptions && typeof base.chatViewOptions === "object" && !Array.isArray(base.chatViewOptions)) ? base.chatViewOptions : {};
      const outer: Record<string, Record<string, string>> = {};
      for (const [k, v] of Object.entries(before)) outer[k] = { ...v };
      for (const [scopeKey, optsPatch] of Object.entries(value as Record<string, Record<string, string | null> | null>)) {
        if (optsPatch === null) {
          delete outer[scopeKey];
          continue;
        }
        if (typeof optsPatch !== "object" || Array.isArray(optsPatch)) continue;
        const inner = { ...(outer[scopeKey] ?? {}) };
        for (const [optKey, optVal] of Object.entries(optsPatch)) {
          if (optVal === null) delete inner[optKey];
          else inner[optKey] = optVal;
        }
        if (Object.keys(inner).length === 0) delete outer[scopeKey];
        else outer[scopeKey] = inner;
      }
      next.chatViewOptions = outer;
      continue;
    }
    const before = (base as unknown as Record<string, unknown>)[field];
    if (value !== null && typeof value === "object" && !Array.isArray(value) && before && typeof before === "object" && !Array.isArray(before)) {
      const map = { ...(before as Record<string, unknown>) };
      for (const [k, v] of Object.entries(value)) {
        if (v === null) delete map[k];
        else map[k] = v;
      }
      next[field] = map;
    } else if (value === null) {
      if (Object.prototype.hasOwnProperty.call(DEFAULTS, field)) {
        next[field] = cloneDefault((DEFAULTS as unknown as Record<string, unknown>)[field]);
      } else {
        delete next[field];
      }
    } else {
      next[field] = value;
    }
  }
  return normalizePrefs(next as Partial<Prefs>);
}

function keep(next: Prefs): void {
  const normalized = normalizePrefs(next);
  current = normalized;
  const s = storage();
  try {
    s?.setItem(COPY, JSON.stringify(normalized));
    if (normalized.appearance === "system") s?.removeItem(APPEARANCE); else s?.setItem(APPEARANCE, normalized.appearance);
    if (normalized.motion === "reduce" || normalized.motion === "full") s?.setItem(MOTION, normalized.motion); else s?.removeItem(MOTION);
  } catch { /* private mode: not copied */ }
  for (const f of watchers) f();
}

function recompute(): void {
  let next = confirmed ?? copied();
  for (const entry of entries) {
    next = applyPatch(next, entry.patch);
  }
  keep(next);
}

function handleTopicValue(myGen: number, value: unknown): void {
  if (myGen !== activeSubGen) return;
  if (!value || typeof value !== "object") return;
  topicProbe = "supported";
  if (heldWrites.length > 0) {
    dropHeldWrites();
    drainAckedPrefix();
    recompute();
    if (myGen !== activeSubGen) return;
  }
  const ver = versionOf(value);
  if (ver !== null && lastConfirmedVersion !== null && ver < lastConfirmedVersion) return;
  if (ver === null && entries.length > 0) {
    // Dropped an unversioned snapshot on the active sub while writes are pending: re-read once queue empties.
    needResubAfterDrain = true;
    return;
  }
  if (ver !== null) lastConfirmedVersion = ver;
  awaitingFreshTopic = false;
  confirmed = fromCore(value as PrefsView);
  recompute();
}

function handleTopicErr(myGen: number, err: unknown): void {
  if (myGen !== activeSubGen) return;
  if (isExactUnknownTopic(err)) {
    if (hasSupportEvidence()) {
      // Support evidence on this connection is monotonic: ignore a contradictory unknown_topic.
      if (heldWrites.length > 0) {
        dropHeldWrites();
        drainAckedPrefix();
        recompute();
      }
      return;
    }
    topicProbe = "missing";
    if (canConfirmLegacyOffline() && heldWrites.length > 0) {
      confirmHeldWritesLocally();
      recompute();
    }
    return;
  }
  // Any deterministic non-unknown_topic error ends probing so held unknown_call writes cannot hang forever.
  topicProbe = "supported";
  if (heldWrites.length > 0) {
    dropHeldWrites();
    drainAckedPrefix();
    recompute();
  }
}

function resubscribeAuthoritative(): void {
  if (typeof window === "undefined") return;
  if (unsubActive) {
    try { unsubActive(); } catch { /* ignore */ }
    unsubActive = null;
  }
  const myGen = ++activeSubGen;
  awaitingFreshTopic = true;
  needResubAfterDrain = false;
  unsubActive = ensureConn().subscribe({ topic: "prefs" }, (value) => handleTopicValue(myGen, value), (err) => handleTopicErr(myGen, err));
}

function drainAckedPrefix(localOnly = false): void {
  let drained = 0;
  while (entries.length > 0 && entries[0]!.state === "acked") {
    const head = entries.shift()!;
    confirmed = applyPatch(confirmed ?? copied(), head.patch);
    drained += 1;
  }
  if (localOnly) {
    needResubAfterDrain = false;
    awaitingFreshTopic = false;
    return;
  }
  if (drained > 0) {
    if (entries.length === 0) {
      resubscribeAuthoritative();
    } else {
      awaitingFreshTopic = true;
      needResubAfterDrain = true;
    }
  } else if (entries.length === 0 && needResubAfterDrain) {
    resubscribeAuthoritative();
  }
}

function listen(): void {
  if (typeof window === "undefined") return;
  const conn = ensureConn();
  if (listening) return;
  listening = true;
  const myGen = ++activeSubGen;
  unsubActive = conn.subscribe({ topic: "prefs" }, (value) => handleTopicValue(myGen, value), (err) => handleTopicErr(myGen, err));
}

function settleEntry(entry: PatchEntry, ok: boolean, err?: unknown): void {
  ensureConn();
  if (entry.connGen !== connGen || entry.conn !== probedCore) return;
  if (ok) {
    callProbe = "supported";
    if (heldWrites.length > 0) dropHeldWrites();
    entry.state = "acked";
    drainAckedPrefix();
    recompute();
    return;
  }
  if (isExactUnknownCall(err)) {
    if (hasSupportEvidence()) {
      // Support evidence on this connection is monotonic: roll back instead of reverting to missing.
      if (heldWrites.length > 0) dropHeldWrites();
      entries = entries.filter((p) => p.seq !== entry.seq);
      drainAckedPrefix();
      recompute();
      return;
    }
    callProbe = "missing";
    heldWrites.push(entry);
    if (canConfirmLegacyOffline()) {
      confirmHeldWritesLocally();
      recompute();
    }
    return;
  }
  // Any non-unknown_call rejection proves the core handles prefs.set; roll back this write and any held writes.
  callProbe = "supported";
  if (heldWrites.length > 0) dropHeldWrites();
  entries = entries.filter((p) => p.seq !== entry.seq);
  drainAckedPrefix();
  recompute();
}

/** The prefs now: the core's, or its last value copied here until it answers. */
export function prefs(): Prefs {
  if (current === null) {
    confirmed = copied();
    current = confirmed;
  }
  listen();
  return current;
}

/** Changes them optimistically; a refusal drops only that patch and replays the remaining ordered queue from `confirmed`. */
export function setPrefs(patch: PrefsPatch): void {
  const base = prefs();
  confirmed ??= base;
  const conn = ensureConn();
  const seq = ++nextSeq;
  const entry: PatchEntry = { seq, conn, connGen, patch, state: "pending" };
  entries.push(entry);
  recompute();
  conn.call("prefs.set", patch).then(
    () => settleEntry(entry, true),
    (err: unknown) => settleEntry(entry, false, err),
  );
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
