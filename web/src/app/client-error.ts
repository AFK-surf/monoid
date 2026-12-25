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

  /// The summary to send if `(source, message)` is outside the suppression window at `now`, without recording it.
  peek(source: string, message: string, now: number): string | null {
    const summary = errorSummary(message);
    if (summary === "") return null;
    const key = `${source}\u0000${summary}`;
    const was = this.#at.get(key);
    if (was !== undefined && Number.isFinite(now) && now >= was && now - was < this.windowMs) return null;
    return summary;
  }

  /// Records `(source, summary)` as delivered at `now`, evicting the oldest entries past `kept`.
  record(source: string, summary: string, now: number): void {
    if (summary === "" || !Number.isFinite(now)) return;
    const key = `${source}\u0000${summary}`;
    this.#at.delete(key);
    this.#at.set(key, now);
    while (this.#at.size > this.kept) this.#at.delete(this.#at.keys().next().value as string);
  }

  /// The summary to send, or null: empty, or the same sent within the window.
  pass(source: string, message: string, now: number): string | null {
    const summary = this.peek(source, message, now);
    if (summary === null) return null;
    this.record(source, summary, now);
    return summary;
  }

  get size(): number {
    return this.#at.size;
  }
}

/// An error's text as `name: message`, or what was thrown said as it is.
export function thrownText(thrown: unknown): string {
  if (thrown === undefined || thrown === null) return "";
  try {
    if (typeof thrown === "object") {
      const message = (thrown as { message?: unknown }).message;
      if (typeof message === "string") {
        const rawName = (thrown as { name?: unknown }).name;
        const name = typeof rawName === "string" && rawName.trim() !== "" ? rawName.trim() : "Error";
        return `${name}: ${message}`;
      }
    }
    return String(thrown);
  } catch {
    try {
      return Object.prototype.toString.call(thrown);
    } catch {
      return "";
    }
  }
}

/// The source of the app's Wasm instance ending (`invar:fatal`, Invar's `web/pion_host_bridge.mjs`: a trap, a Pion
/// panic or halt, the app's `main` throwing): nothing runs in it again.
export const WEB_FATAL = "web_fatal";

/// What an `invar:fatal` event says of what ended the instance (its `detail.error`), or null for the browser's noise
/// or nothing said.
export function fatalText(event: Event): string | null {
  let error: unknown;
  try {
    error = (event as CustomEvent<{ error?: unknown } | null | undefined> | null | undefined)?.detail?.error;
  } catch {
    return null;
  }
  const text = thrownText(error);
  return text === "" || isNoise(text) ? null : text;
}

/// Where a `client.error` goes: the core's worker running now, or null for none yet.
export type ErrorPost = ((source: string, summary: string) => void) | null;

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
      if (source === WEB_FATAL && errorSummary(message) !== "") this.#fatal = message;
      return;
    }
    const now = this.#now();
    const summary = this.#gate.peek(source, message, now);
    if (summary === null) return;
    try {
      post(source, summary);
    } catch {
      if (source === WEB_FATAL) this.#fatal = message;
      return;
    }
    this.#gate.record(source, summary, now);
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
