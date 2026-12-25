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
  t.select();
  let done = false;
  try {
    done = document.execCommand("copy");
  } catch {
    done = false;
  }
  t.remove();
  return done;
}
