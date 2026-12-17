// No polling between still.fail's own parts (the root AGENTS.md): a line a change adds to the station or the cloud
// that sets a timer going says on it which timer it is with "timer:" (a heartbeat, a sample of this machine, a retry
// after a failure, a timeout or deadline, a debounce, an outside system that tells nothing). A timer is any way to be
// woken later or again: an interval, a repeat or a schedule of Effect's, a sleep or a tick of it, a Durable Object's
// alarm, a setTimeout (one that sets itself again is a poll by another name). `.every(` with a time (a constant's name,
// a number, `this.timing`): a list's is not one. Each line is read by TypeScript's parser, so a call in a string or a
// comment is none and `setTimeout (f)` is one.
//   <added lines> | node scripts/timers.ts      (prints each untold one with its number, and fails then)
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Expression, Node } from "typescript";

type Ts = typeof import("typescript");
let tsLoaded: Ts | undefined;
const typescript = (): Ts => (tsLoaded ??= createRequire(import.meta.url)("typescript") as Ts);

/// A line that could set one (the parser reads only those).
const MAYBE = /setInterval|setTimeout|setAlarm|every|Schedule|Effect|Stream/;
const EFFECT = new Set(["repeat", "forever", "sleep", "schedule"]);
const STREAM = /^(tick|repeat|schedule|fromSchedule|repeatEffect\w*)$/;
const SCHEDULE = new Set(["spaced", "fixed", "exponential", "windowed", "duration", "cron", "recurs", "forever"]);

/// Whether the code sets a timer going.
export function setsTimer(code: string): boolean {
  if (!MAYBE.test(code)) return false;
  const ts = typescript();
  const sf = ts.createSourceFile("x.ts", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const named = (e: Expression, name: string) => ts.isIdentifier(e) && e.text === name;
  let found = false;
  const visit = (n: Node): void => {
    if (found) return;
    if (ts.isPropertyAccessExpression(n) && named(n.expression, "Schedule") && SCHEDULE.has(n.name.text)) found = true;
    if (ts.isCallExpression(n)) {
      const e = n.expression;
      if (ts.isIdentifier(e) && (e.text === "setInterval" || e.text === "setTimeout")) found = true;
      if (ts.isPropertyAccessExpression(e)) {
        const name = e.name.text;
        if (name === "setInterval" || name === "setTimeout" || name === "setAlarm") found = true;
        if (named(e.expression, "Effect") && EFFECT.has(name)) found = true;
        if (named(e.expression, "Stream") && STREAM.test(name)) found = true;
        const first = n.arguments[0];
        if (name === "every" && first && (/^[A-Z0-9]/.test(first.getText(sf)) || /^this\.timing\b/.test(first.getText(sf)))) found = true;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/// The lines (numbered from 1) that set a timer going without saying which it is.
export function untold(lines: readonly string[]): string[] {
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (!line.includes("timer:") && setsTimer(line)) out.push(`${i + 1}:${line}`);
  });
  return out;
}

if (import.meta.main) {
  const found = untold(readFileSync(0, "utf8").split("\n"));
  for (const l of found) console.log(l);
  process.exit(found.length > 0 ? 1 : 0);
}
