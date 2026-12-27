// Copying from the pages that stand before the app is fetched (gpu-page.ts, handoff-page.ts).

/** The address onto the clipboard: the browser's way, else the old one (a page not served securely has no
 *  navigator.clipboard). */
export async function copied(address: string): Promise<boolean> {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(address);
      return true;
    }
  } catch {
    // refused: the old way
  }
  const t = document.createElement("textarea");
  t.value = address;
  t.setAttribute("readonly", "");
  t.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
  document.body.append(t);
  // The person may have tabbed elsewhere while waiting for clipboard permission.
  const previous = document.activeElement;
  try {
    t.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    const restore = document.activeElement === t;
    t.remove();
    if (restore && previous instanceof HTMLElement && previous.isConnected) {
      previous.focus({ preventScroll: true });
    }
  }
}
