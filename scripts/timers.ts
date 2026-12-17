// No polling between still.fail's own parts (the root AGENTS.md): a line a change adds to the station or the cloud
// that sets a timer going says on it which timer it is with "timer:" (a heartbeat, a sample of this machine, a retry
// after a failure, a timeout or deadline, a debounce, an outside system that tells nothing). A timer is any way to be
// woken later or again: an interval, a repeat or a schedule of Effect's, a sleep or a tick of it, a Durable Object's
// alarm, a setTimeout (one that sets itself again is a poll by another name). `.every(` with a time: a list's is not one.
//   <added lines> | node scripts/timers.ts      (prints each untold one with its number, and fails then)
import { readFileSync } from "node:fs";

export const TIMER =
  /\.every\(([A-Z0-9]|this\.timing)|setInterval\(|setTimeout\(|\.setAlarm\(|Schedule\.(spaced|fixed|exponential|windowed|duration|cron|recurs|forever)\b|Effect\.(repeat|forever|sleep|schedule)\(|Stream\.(tick|repeat|schedule|fromSchedule|repeatEffect)\w*\(/;

/// The lines (numbered from 1) that set a timer going without saying which it is.
export function untold(lines: readonly string[]): string[] {
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (TIMER.test(line) && !line.includes("timer:")) out.push(`${i + 1}:${line}`);
  });
  return out;
}

if (import.meta.main) {
  const found = untold(readFileSync(0, "utf8").split("\n"));
  for (const l of found) console.log(l);
  process.exit(found.length > 0 ? 1 : 0);
}
