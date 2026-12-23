// macOS LaunchServices guard for the station's headless Chrome: when macOS delivers an external link (for example
// clicked in Slack, mail, or another app) to the station's hidden Chrome because it shares a bundle with the person's
// browser, the station closes that tab and forwards the URL to the person's visible browser with `open -n -a`.
import { execFile } from "node:child_process";
import { log } from "../ops/log.ts";

/// The `.app` bundle path owning `binary` (for example `/Applications/Google Chrome.app`), or null when `binary` is
/// not inside a macOS `.app/Contents/MacOS/` bundle.
export function macosAppBundleOf(binary: string): string | null {
  const marker = ".app/Contents/MacOS/";
  const at = binary.indexOf(marker);
  return at > 0 ? binary.slice(0, at + 4) : null;
}

/// A validated external `http://` or `https://` URL suitable for forwarding to the person's browser, or null for
/// internal pages (`about:blank`, `chrome://…`), non-web schemes (`file:`, `mailto:`, `javascript:`), or flag-like text.
export function externalWebUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.startsWith("-") || trimmed.length > 8192 || /[\r\n\0]/.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.hostname === "") return null;
    return u.toString();
  } catch {
    return null;
  }
}

/// Whether `browserContextId` belongs to Chrome's default browser context (never an isolated chat or login context).
export function isDefaultBrowserContext(browserContextId: string | undefined, defaultContextId: string | null): boolean {
  if (browserContextId === undefined || browserContextId === "") return true;
  return defaultContextId !== null && defaultContextId !== "" && browserContextId === defaultContextId;
}

/// Starts a transient copy of `appBundlePath` with `url` as its argument (`open -n -a`), which Chromium hands over its
/// default profile's SingletonSocket to the person's visible browser (or opens one if none runs) instead of looping back
/// into the station's headless instance.
export function forwardMacosExternalUrl(appBundlePath: string, url: string): void {
  let host = "";
  try {
    host = new URL(url).host;
  } catch {}
  log.info("browser", "forwarding an external link to the person's browser", { app: appBundlePath, host });
  execFile("/usr/bin/open", ["-n", "-a", appBundlePath, "--args", url], { timeout: 5000 }, (err) => {
    if (err) {
      log.warn("browser", "could not forward an external link to the person's browser", { app: appBundlePath, host, error: err.message });
    }
  });
}
