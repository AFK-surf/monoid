// Shared Antigravity CLI fake driver harness for agy*.test.ts.
import { createReadStream, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { after } from "node:test";
import { AgyDriver } from "../src/agents/agy.ts";
import type { OpenOptions, RuntimeEvent } from "../src/agents/runtime.ts";

// On Linux, use tmpdir() so run-files.mjs's /dev/shm tmpfs avoids ext4 fsync stalls;
// keep /tmp on macOS where $TMPDIR (/var/folders/...) can exceed Unix socket path limits.
export const data = mkdtempSync(process.platform === "darwin" ? "/tmp/agy-" : join(tmpdir(), "agy-"));
export const drivers: AgyDriver[] = [];
after(async () => {
  await Promise.all(drivers.map((d) => d.shutdown()));
  rmSync(data, { recursive: true, force: true });
});
export const fake = `${fileURLToPath(new URL("./fake", import.meta.url))}${delimiter}${process.env.PATH}`;
let n = 0;
export function nextId() { return ++n; }
// (`homes`: the profile's home in the station's own `<data>/homes`, where a conversation brought in goes from the home
// it came from, agy.ts `agyBringIn`)
export function setup(env: Record<string, string> = {}, extra: { agyFastReset?: boolean; homes?: boolean } = {}) {
  const id = nextId();
  const dump = join(data, `dump-${id}`);
  const options: OpenOptions = {
    key: `agy-test-${id}`,
    profile: {
      id: "ag",
      runtime: "agy",
      home: extra.homes ? join(data, "homes", `home-${id}`) : join(data, `home-${id}`),
      access: { kind: "api-provider", provider: "google", key: "gemini-key" },
      ...(extra.agyFastReset !== undefined ? { agyFastReset: extra.agyFastReset } : {}),
      env: { PATH: fake, FAKE_DUMP: dump, ...env },
    },
    cwd: data, instructions: "Use chat_post to answer.", mcpToken: "test-token", mcpUrl: "http://127.0.0.1:12345/mcp", route: "test",
  };
  const events: RuntimeEvent[] = [];
  const driver = new AgyDriver({ data });
  drivers.push(driver);
  return { options, events, driver, dump };
}
export async function until(f: () => boolean | Promise<boolean>) {
  const end = Date.now() + 10_000;
  let delay = 2;
  while (!(await f())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, delay));
    if (delay < 20) delay = Math.min(20, delay * 2);
  }
}
/// Settles once every process that opened `fifo` for writing has ended (its reader sees the end).
export const fifoClosed = (fifo: string) =>
  new Promise<void>((resolve, reject) => {
    const r = createReadStream(fifo);
    r.on("data", () => {});
    r.once("end", () => resolve());
    r.once("error", reject);
  });
// How many processes went deaf for a marker file (fake/agy.mjs `wentDeaf`): a stall test moves its clock only after the
// process it ends has taken its marker. The fake writes the prompt to `.rpc` and says its first chunks before it takes
// the marker, so a process ended in between left the marker to the next process, which then went deaf in its place.
export const wentDeaf = (dump: string) => {
  try {
    return readFileSync(dump + ".went-deaf", "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
};
// The sessions a test's driver opened, and `allClosed()` once each has said `closed`: its real process's exit, which
// comes when the machine gets to it (a deadline on it only failed loaded runs).
export function openings() {
  let opened = 0;
  let closed = 0;
  let wake: (() => void) | null = null;
  return {
    opened: () => void opened++,
    closed: () => {
      closed++;
      if (closed >= opened) wake?.();
    },
    allClosed: () => (closed >= opened ? Promise.resolve() : new Promise<void>((r) => (wake = r))),
  };
}
export const ended = (events: RuntimeEvent[]) => events.filter((e) => e.type === "turnEnded");
// (only complete newline-terminated lines: until() reads .rpc while fake/agy.mjs appends to it)
export const rpc = (dump: string) => {
  const raw = readFileSync(dump + ".rpc", "utf8");
  const nl = raw.lastIndexOf("\n");
  if (nl < 0) return [];
  return raw.slice(0, nl).split("\n").filter(Boolean).map((s) => JSON.parse(s));
};


export const heardDelta = (events: RuntimeEvent[], text: string) => events.some((e) => e.type === "live" && e.event.kind === "delta" && e.event.text === text);
export const closed = (events: RuntimeEvent[]) => events.some((e) => e.type === "closed");
