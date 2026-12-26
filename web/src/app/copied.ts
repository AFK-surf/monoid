// Copying from the pages that stand before the app is fetched (gpu-page.ts, handoff-page.ts).

/** The address onto the clipboard: the browser's way, else the old one (a page not served securely has no
 *  navigator.clipboard). */
export async function copied(address: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
      await navigator.clipboard.writeText(address);
      return true;
    }
  } catch {
    // refused: the old way
  }
  if (typeof document !== "object" || document === null || !document.body) return false;
  let t: HTMLTextAreaElement;
  try {
    t = document.createElement("textarea");
    t.value = address;
    t.setAttribute("readonly", "");
    t.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.append(t);
  } catch {
    return false;
  }
  // The person may have tabbed elsewhere while waiting for clipboard permission.
  let previous: Element | null = null;
  try {
    previous = document.activeElement;
  } catch {
    previous = null;
  }
  try {
    t.select();
    // Mobile WebKit can leave a readonly textarea selection collapsed after select() alone.
    try {
      t.setSelectionRange?.(0, address.length);
    } catch {
      // Ignore selection range failures and still attempt execCommand("copy").
    }
    return Boolean(document.execCommand("copy"));
  } catch {
    return false;
  } finally {
    let restore = false;
    try {
      restore = document.activeElement === t;
    } catch {
      restore = false;
    }
    try {
      t.remove();
    } catch {
      // Ignore removal failure so focus restoration still runs and copy status is preserved.
    }
    if (restore && previous !== null && previous !== t) {
      const candidate = previous as { isConnected?: unknown; focus?: unknown };
      if (candidate.isConnected === true && typeof candidate.focus === "function") {
        try {
          (candidate.focus as (options?: FocusOptions) => void).call(previous, { preventScroll: true });
        } catch {
          // Ignore focus errors so copied() never rejects after completing the copy attempt.
        }
      }
    }
  }
}
