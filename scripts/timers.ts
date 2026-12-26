// No polling between still.fail's own parts (the root AGENTS.md): a line a change adds to the station or the cloud
// that sets a timer going says on it which timer it is with "timer:" (a heartbeat, a sample of this machine, a retry
// after a failure, a timeout or deadline, a debounce, an outside system that tells nothing). A timer is any way to be
// woken later or again: an interval, a repeat or a schedule of Effect's, a sleep or a tick of it, a Durable Object's
// alarm, a setTimeout (one that sets itself again is a poll by another name). `.every(` with a time (a constant's name,
// a number, `this.timing`): a list's is not one. Each file a change touched is read whole by TypeScript's parser, and
// each timer any of whose lines the change added is told (`timer:` on one of its lines): a call in a string or a
// comment is none, `setTimeout (f)` is one, and so is one written over lines (`await Effect` / `.sleep(12)`).
//   git diff -U0 <range> -- <paths> | node scripts/timers.ts [--at <rev>]   (prints each untold one, and fails then)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { CommentRange, Expression, Node, SourceFile } from "typescript";

type Ts = typeof import("typescript");
let tsLoaded: Ts | undefined;
const typescript = (): Ts => (tsLoaded ??= createRequire(import.meta.url)("typescript") as Ts);

/// A line that could set one (the parser reads only those).
const MAYBE = /setInterval|setTimeout|setAlarm|every|Schedule|Effect|Stream/;
const EFFECT = new Set(["repeat", "forever", "sleep", "schedule"]);
const STREAM = /^(tick|repeat|schedule|fromSchedule|repeatEffect\w*)$/;
const SCHEDULE = new Set(["spaced", "fixed", "exponential", "windowed", "duration", "cron", "recurs", "forever"]);

type TimerSpan = { from: number; to: number; start: number; end: number; schedule: boolean };

function unwrap(ts: Ts, expr: Expression): Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function memberAccess(ts: Ts, expr: Expression): { target: Expression; name: string } | null {
  if (ts.isPropertyAccessExpression(expr)) return { target: expr.expression, name: expr.name.text };
  if (ts.isElementAccessExpression(expr) && expr.argumentExpression && ts.isStringLiteralLike(expr.argumentExpression)) {
    return { target: expr.expression, name: expr.argumentExpression.text };
  }
  return null;
}

function timerCommentLines(ts: Ts, sf: SourceFile, code: string): Set<number> {
  const lines = new Set<number>();
  const seen = new Set<number>();
  const record = (ranges: readonly CommentRange[] | undefined) => {
    if (!ranges) return;
    for (const r of ranges) {
      if (seen.has(r.pos)) continue;
      seen.add(r.pos);
      if (!code.slice(r.pos, r.end).includes("timer:")) continue;
      const from = sf.getLineAndCharacterOfPosition(r.pos).line + 1;
      const to = sf.getLineAndCharacterOfPosition(r.end).line + 1;
      for (let l = from; l <= to; l++) lines.add(l);
    }
  };
  const walk = (node: Node): void => {
    const children = node.getChildren(sf);
    if (children.length === 0) {
      record(ts.getLeadingCommentRanges(code, node.pos));
      record(ts.getTrailingCommentRanges(code, node.end));
      return;
    }
    for (const child of children) walk(child);
  };
  walk(sf);
  return lines;
}

function analyzeTimers(code: string): { timers: TimerSpan[]; commentLines: Set<number> } {
  if (!MAYBE.test(code)) return { timers: [], commentLines: new Set() };
  const ts = typescript();
  const sf = ts.createSourceFile("x.ts", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const named = (e: Expression, name: string) => {
    const inner = unwrap(ts, e);
    return ts.isIdentifier(inner) && inner.text === name;
  };
  const timers: TimerSpan[] = [];
  const at = (n: Node, schedule: boolean) => {
    const start = n.getStart(sf);
    const end = n.getEnd();
    timers.push({
      from: sf.getLineAndCharacterOfPosition(start).line + 1,
      to: sf.getLineAndCharacterOfPosition(end).line + 1,
      start,
      end,
      schedule,
    });
  };
  const visit = (n: Node): void => {
    const access = ts.isExpression(n) ? memberAccess(ts, n) : null;
    if (access && named(access.target, "Schedule") && SCHEDULE.has(access.name)) {
      at(n, true);
    } else if (ts.isCallExpression(n)) {
      const e = unwrap(ts, n.expression);
      let timer = false;
      if (ts.isIdentifier(e) && (e.text === "setInterval" || e.text === "setTimeout")) timer = true;
      const callAccess = memberAccess(ts, e);
      if (callAccess) {
        const name = callAccess.name;
        if (name === "setInterval" || name === "setTimeout" || name === "setAlarm") timer = true;
        if (named(callAccess.target, "Effect") && EFFECT.has(name)) timer = true;
        if (named(callAccess.target, "Stream") && STREAM.test(name)) timer = true;
        const first = n.arguments[0];
        if (name === "every" && first && (/^[A-Z0-9]/.test(first.getText(sf)) || /^this\.timing\b/.test(first.getText(sf)))) timer = true;
      }
      if (timer) at(n, false);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { timers, commentLines: timers.length > 0 ? timerCommentLines(ts, sf, code) : new Set() };
}

/// The timers set going in a source: each one's first and last line (from 1).
export function timersIn(code: string): { from: number; to: number }[] {
  return analyzeTimers(code).timers.map(({ from, to }) => ({ from, to }));
}

/// The timers a change touched (`added`: its lines, from 1) that say on none of their lines which they are, each as
/// `<first line>:<its text>`.
export function untoldIn(code: string, added: ReadonlySet<number>): string[] {
  const lines = code.replace(/\r/g, "").split("\n");
  const { timers, commentLines } = analyzeTimers(code);
  const out = new Set<string>();
  for (const t of timers) {
    let touched = false;
    for (let l = t.from; l <= t.to; l++) {
      if (added.has(l)) { touched = true; break; }
    }
    if (!touched) continue;
    const nestedLines = new Set<number>();
    for (const inner of timers) {
      if (inner === t || inner.schedule) continue;
      if (inner.start > t.start && inner.end < t.end && inner.from > t.from && inner.to < t.to) {
        for (let l = inner.from; l <= inner.to; l++) nestedLines.add(l);
      }
    }
    let documented = false;
    for (let l = t.from; l <= t.to; l++) {
      if (!nestedLines.has(l) && commentLines.has(l)) { documented = true; break; }
    }
    if (!documented) out.add(`${t.from}:${lines[t.from - 1] ?? ""}`);
  }
  return [...out];
}

/// The lines (numbered from 1) that set a timer going without saying which it is, each line read alone.
export function untold(lines: readonly string[]): string[] {
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (untoldIn(line, new Set([1])).length > 0) out.push(`${i + 1}:${line}`);
  });
  return out;
}

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (c !== "\\") {
      for (const b of Buffer.from(c, "utf8")) bytes.push(b);
      continue;
    }
    const next = inner[++i];
    if (next === undefined) break;
    if (next >= "0" && next <= "7") {
      const oct = inner.slice(i, i + 3);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(Number.parseInt(oct, 8));
        i += 2;
        continue;
      }
    }
    const esc: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, '"': 34 };
    if (Object.hasOwn(esc, next)) bytes.push(esc[next]!);
    else for (const b of Buffer.from(next, "utf8")) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8");
}

/// The lines a unified diff (`git diff -U0`) adds, by the file it adds them to (none for a file it deletes).
export function addedLines(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let file: string | undefined;
  let oldRem = 0;
  let newRem = 0;
  let newLine = 0;
  for (const line of diff.replace(/\r/g, "").split("\n")) {
    if (oldRem > 0 || newRem > 0) {
      if (line.startsWith("+")) {
        if (file) {
          let set = out.get(file);
          if (!set) { set = new Set<number>(); out.set(file, set); }
          set.add(newLine);
        }
        newLine++;
        if (newRem > 0) newRem--;
        continue;
      }
      if (line.startsWith("-")) {
        if (oldRem > 0) oldRem--;
        continue;
      }
      if (line.startsWith(" ")) {
        newLine++;
        if (oldRem > 0) oldRem--;
        if (newRem > 0) newRem--;
        continue;
      }
      if (line.startsWith("\\")) continue;
      oldRem = 0;
      newRem = 0;
    }
    if (line.startsWith("diff --git ")) {
      file = undefined;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const raw = line.slice(4).split("\t", 1)[0]!;
      const target = unquoteGitPath(raw);
      file = target === "/dev/null" ? undefined : target.replace(/^b\//, "");
      continue;
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      oldRem = m[2] === undefined ? 1 : Number(m[2]);
      newLine = Number(m[3]);
      newRem = m[4] === undefined ? 1 : Number(m[4]);
    }
  }
  return out;
}

/// The git-show object spec for `file` at `rev` (`:` reads the index as `:<file>`, not `::<file>`).
export function gitShowSpec(rev: string, file: string): string {
  return rev === ":" ? `:${file}` : `${rev}:${file}`;
}

function parseCliRev(argv: readonly string[]): string | undefined {
  if (argv.length === 0) return undefined;
  if (argv.length === 2 && argv[0] === "--at" && argv[1] !== "" && !argv[1]!.startsWith("-")) {
    return argv[1]!;
  }
  console.error("usage: git diff -U0 <range> -- <paths> | node scripts/timers.ts [--at <rev>]");
  process.exit(2);
}

if (import.meta.main) {
  // A diff on stdin; each file read whole as the change left it (`--at <rev>`, `:` for the index; the work tree without).
  const rev = parseCliRev(process.argv.slice(2));
  const found: string[] = [];
  for (const [file, added] of addedLines(readFileSync(0, "utf8"))) {
    const code = rev === undefined ? readFileSync(file, "utf8") : execFileSync("git", ["show", gitShowSpec(rev, file)], { encoding: "utf8", maxBuffer: 1 << 28 });
    for (const l of untoldIn(code, added)) found.push(`${file}:${l}`);
  }
  for (const l of found) console.log(l);
  process.exit(found.length > 0 ? 1 : 0);
}
