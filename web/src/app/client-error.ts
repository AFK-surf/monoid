// What the web host sends of an error to its core's `client.error` span (core.ts reportClientError): the text people's
// pages could carry (an address's query or fragment, a stack's files) left out, and an error repeating in a loop sent
// once a minute.

/// What of an error's text leaves the page: its first line, no address's query or fragment, no mail, a source file
/// under a person's folders said from its package (`<pkg>/src/<file>`, or `src/<file>` where that folder is a home's),
/// and any other path from a home or a drive (`/Users/…`, `/home/…`, `~/…`, `C:\…`, `C:/…`, `file://…`) said as `<path>` up to a
/// quote, a bracket or the line's end, names with spaces and the files after them too; at most 300 characters.
export function errorSummary(message: string): string {
  const firstLine = message.split("\n")[0] ?? "";
  const bare = firstLine
    .replace(/\b(https?:\/\/[^\s?#"'`<>]*)[?#][^\s"'`<>]*/g, "$1")
    .replace(/[^\s@"'`<>()]+@[^\s@"'`<>()]+/g, "<email>")
    .replace(SOURCE_IN_PATH, sourceFromPackage)
    .replace(PERSON_PATH, "<path>");
  return [...bare.trim()].slice(0, 300).join("");
}

/// A path from a root (not an address's: no `:` or `/` before it) that ends in a source file under `src`, its folders
/// without spaces but a Windows home's (`C:\Users\<name with spaces>\`).
const SOURCE_IN_PATH =
  /(?:\b[A-Za-z]:[\\/](?:Users[\\/][^\\/\r\n"'`()\[\]<>]+[\\/])?|~[\\/]|(?<![\w.:\/\\])[\\/])(?:[^\s"'`()\[\]<>\\/]+[\\/])*?src[\\/][^\s"'`()\[\]<>:\\/]+\.(?:pion|c|h|m|mm)\b/g;

/// A path from a home or a drive, or a `file:` address, to a quote, a bracket or the line's end.
const PERSON_PATH =
  /(?:\bfile:\/\/|\b[A-Za-z]:[\\/]|~[\\/]|(?<![\w.:\/\\])[\\/](?:Users|home)(?=[\\/]))[^"'`()\[\]<>]*/gi;

/// A source file's path said from its package (a name of `[A-Za-z0-9._-]` alone, not a home's).
function sourceFromPackage(path: string): string {
  const parts = path.split(/[\\/]/);
  const src = parts.lastIndexOf("src");
  const pkg = parts[src - 1] ?? "";
  const above = parts[src - 2] ?? "";
  const named = /^[A-Za-z0-9._-]+$/.test(pkg) && pkg !== "." && pkg !== ".." && !/^(?:users|home)$/i.test(above);
  return (named ? [pkg, ...parts.slice(src)] : parts.slice(src)).join("/");
}

/// The browser's own noise, not an error of the page's.
const NOISE = [/^ResizeObserver loop/i, /^Script error\.?$/i];

export function isNoise(text: string): boolean {
  return NOISE.some((n) => n.test(text));
}

/// When each error was last let through (by source and summary), at most `kept` of them: the oldest let go of.
export class ErrorGate {
  readonly #at = new Map<string, number>();
  readonly windowMs: number;
  readonly kept: number;
  constructor(windowMs = 60_000, kept = 64) {
    this.windowMs = windowMs;
    this.kept = kept;
  }

  /// The summary to send, or null: empty, or the same sent within the window.
  pass(source: string, message: string, now: number): string | null {
    const summary = errorSummary(message);
    if (summary === "") return null;
    const key = `${source}\u0000${summary}`;
    const was = this.#at.get(key);
    if (was !== undefined && now - was < this.windowMs) return null;
    this.#at.delete(key);
    this.#at.set(key, now);
    while (this.#at.size > this.kept) this.#at.delete(this.#at.keys().next().value as string);
    return summary;
  }

  get size(): number {
    return this.#at.size;
  }
}

/// An error's text as `name: message`, or what was thrown said as it is.
export function thrownText(thrown: unknown): string {
  if (thrown && typeof thrown === "object" && typeof (thrown as { message?: unknown }).message === "string") {
    const name = (thrown as { name?: unknown }).name;
    return `${typeof name === "string" ? name : "Error"}: ${(thrown as { message: string }).message}`;
  }
  return thrown === undefined || thrown === null ? "" : String(thrown);
}

/// The source of the app's Wasm instance ending (`invar:fatal`, Invar's `web/pion_host_bridge.mjs`: a trap, a Pion
/// panic or halt, the app's `main` throwing): nothing runs in it again.
export const WEB_FATAL = "web_fatal";

/// What an `invar:fatal` event says of what ended the instance (its `detail.error`), or null for the browser's noise
/// or nothing said.
export function fatalText(event: Event): string | null {
  const text = thrownText((event as CustomEvent<{ error?: unknown } | null | undefined>).detail?.error);
  return text === "" || isNoise(text) ? null : text;
}

/// Where a `client.error` goes: the core's worker running now, or null for none yet.
export type ErrorPost = ((source: string, summary: string) => void) | null;

// Check both the worker message and storage. Neither can supply free text to client.error.
const splitKey = "stillfail:wasm-split";
const splitCode = /^(app|core)\.(hot\.demand|cold\.(idle|demand))\.(network|http|digest|compile|link|slot)$/;

/// The page's errors on their way to its core's `client.error`: each through the gate while a worker runs. An app
/// ending before a worker runs (the first frame not drawn, or between two workers) is kept, the latest alone, and sent
/// as soon as one runs (`flush`); any other error with no worker to hear it is let go of.
export class ClientErrors {
  readonly #gate: ErrorGate;
  readonly #now: () => number;
  #fatal: string | null = null;
  constructor(gate = new ErrorGate(), now: () => number = Date.now) {
    this.#gate = gate;
    this.#now = now;
  }

  report(post: ErrorPost, source: string, message: string): void {
    if (post === null) {
      if (source === WEB_FATAL && message !== "") this.#fatal = message;
      return;
    }
    const summary = this.#gate.pass(source, message, this.#now());
    if (summary !== null) post(source, summary);
  }

  split(post: ErrorPost, code: string): void {
    if (typeof code !== "string" || !splitCode.test(code)) return;
    try {
      if (code.includes(".idle.")) {
        this.report(post, "wasm_split", code);
      } else {
        // The current worker is about to stop. Keep only the last category in this tab.
        sessionStorage.setItem(splitKey, code);
      }
    } catch { console.warn("still.fail Wasm:", code); }
  }

  flushSplit(post: ErrorPost): void {
    if (!post) return;
    try {
      const code = sessionStorage.getItem(splitKey);
      if (code === null) return;
      sessionStorage.removeItem(splitKey);
      if (splitCode.test(code) && code.includes(".demand.")) this.report(post, "wasm_split", code);
    } catch { /* Storage can be disabled. Never delay a healthy start. */ }
  }

  /// The fatal kept while no worker ran, sent now there is one.
  flush(post: ErrorPost): void {
    if (post === null || this.#fatal === null) return;
    const message = this.#fatal;
    this.#fatal = null;
    this.report(post, WEB_FATAL, message);
  }

  get pending(): boolean {
    return this.#fatal !== null;
  }
}
