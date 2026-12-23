// One native monitor owns the IOKit registration. Its stdin is the station's lifetime.
import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { Effect, SubscriptionRef } from "effect";
import { platform } from "../platform/index.ts";
import { readerBinary } from "../read/mb-reader.ts";
import { log } from "./log.ts";

type PowerState = "full" | "dark" | "sleep";

export function parsePowerLine(line: string): { state: PowerState; supported: boolean } | null {
  try {
    const { state, supported = true } = JSON.parse(line);
    if (typeof supported === "boolean" && (state === "full" || state === "dark" || state === "sleep")) return { state, supported };
  } catch {}
  return null;
}

export const isPowerPaused = (state: PowerState) => state === "dark" || state === "sleep";

export function watchDarkWake({
  paused, supported = platform.os === "macos", ignore = process.env.STILLFAIL_IGNORE_DARK_WAKE,
  launch = () => spawn(readerBinary(), ["--watch-power"], { stdio: ["pipe", "pipe", "ignore"] }),
}: {
  paused: SubscriptionRef.SubscriptionRef<boolean>;
  supported?: boolean;
  ignore?: string;
  launch?: () => EventEmitter & { stdin: Writable; stdout: Readable };
}) {
  const set = (value: boolean) => {
    if (SubscriptionRef.getUnsafe(paused) !== value) Effect.runSync(SubscriptionRef.set(paused, value));
  };
  set(false);
  const idle = { ready: Promise.resolve(), close() {} };
  if (!supported || ignore === "1") return idle;
  const warn = () => log.warn("power", "macOS power watcher closed; failing open to full wake");
  let child: ReturnType<typeof launch>;
  try {
    child = launch();
  } catch {
    warn();
    return idle;
  }
  const first = Promise.withResolvers<void>();
  const lines = createInterface({ input: child.stdout });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    set(false);
    first.resolve();
    lines.close();
    child.stdin.end();
  };
  const failed = () => {
    if (closed) return;
    close();
    warn();
  };
  child.once("error", failed);
  child.once("exit", failed);
  child.stdin.on("error", failed);
  lines.on("error", failed);
  lines.once("close", failed);
  lines.on("line", (line) => {
    if (closed) return;
    const parsed = parsePowerLine(line);
    if (!parsed) return failed();
    if (!parsed.supported) return close();
    const value = isPowerPaused(parsed.state);
    set(value);
    first.resolve();
    log.info("power", "macOS power state changed", { state: parsed.state, paused: value });
  });
  return { ready: first.promise, close };
}
