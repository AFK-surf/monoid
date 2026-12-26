// The core owns trace delivery and the reports preference. Keep an earlier browser opt-out
// effective until the person turns reporting back on. The host never needs an account ID.
const key = "stillfail:reporting";
// Comma's look as the prefs last said it, kept so the next load's first frame is made in it.
const commaLookKey = "stillfail:comma_look";

export function webReports(storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null) {
  // The browser's tabs share one choice, so it is read each time. Here only while it could not be written down.
  let held: number | null = storage ? null : 1;
  let heldCommaLook: number | null = storage ? null : 1;
  try { storage?.removeItem("stillfail:reports_account"); } catch { /* Storage can be unavailable in private browsing. */ }
  const preference = (): number => {
    if (held !== null) return held;
    try { return storage?.getItem(key) === "0" ? 0 : 1; } catch { return 1; }
  };

  return {
    sync(changedKey: string | null): void {
      if (!storage) return;
      if (changedKey === key || changedKey === null) held = null;
      if (changedKey === commaLookKey || changedKey === null) heldCommaLook = null;
    },
    tell(what: string, _a: string, _b: string, n: number): number {
      switch (what) {
        case "hello":
        case "bar_switch_ready":
          return 1;
        case "reporting":
          // A nonnegative answer registers the host setter even before the first opt-out.
          return preference();
        case "set_reporting":
          held = n === 0 ? 0 : 1;
          try {
            if (storage && n === 0) storage.setItem(key, "0");
            else storage?.removeItem(key);
            if (storage) held = null;
          } catch { /* The core also saves the preference. */ }
          return 0;
        case "comma_look":
          if (heldCommaLook !== null) return heldCommaLook;
          try {
            // (on by default: only a kept "0" says off)
            return storage?.getItem(commaLookKey) === "0" ? 0 : 1;
          } catch {
            return 1;
          }
        case "set_comma_look":
          heldCommaLook = n === 0 ? 0 : 1;
          try {
            if (storage && n === 0) storage.setItem(commaLookKey, "0");
            else storage?.removeItem(commaLookKey);
            if (storage) heldCommaLook = null;
          } catch { /* The prefs still say it once the core answers. */ }
          return 1;
        default:
          return 0;
      }
    },
  };
}

/// `moved` is told when another tab of this browser may have changed the choice (`null`: its storage was cleared).
export function reportsMoved(event: Pick<StorageEvent, "key">, moved: () => void): void {
  if (event.key === key || event.key === null) moved();
}

let unlistenStorage: (() => void) | null = null;

export function installWebReports(moved: () => void): () => void {
  unlistenStorage?.();
  let storage: Storage | null = null;
  try { storage = globalThis.localStorage; } catch { /* Browser policy. */ }
  const reports = webReports(storage);
  (globalThis as { __mbreports?: ReturnType<typeof webReports> }).__mbreports = reports;
  const onStorage = (event: Event) => {
    const se = event as StorageEvent;
    if (se.storageArea != null && se.storageArea !== storage) return;
    reports.sync(se.key);
    try {
      reportsMoved(se, moved);
    } catch { /* Keep the storage listener from surfacing uncaught errors. */ }
  };
  globalThis.addEventListener?.("storage", onStorage);
  let active = true;
  const dispose = () => {
    if (!active) return;
    active = false;
    globalThis.removeEventListener?.("storage", onStorage);
    if (unlistenStorage === dispose) unlistenStorage = null;
  };
  unlistenStorage = dispose;
  return dispose;
}
