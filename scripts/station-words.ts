// The station speaks every language its people do (station/AGENTS.md; client/i18n/catalog): the words a person reads
// come from `tr(lang, "station.…")` and the catalog, not from a Chinese string in the code. This reads each file of
// station/src (but tests) and finds the string literals (each CJK-bearing line of a template literal, and regular
// expressions too) that contain a Chinese, Japanese or Korean character (including Unicode escapes), comments left out.
// Each must either sit on a line marked `// non-ui: <reason>` (or preceded by one, for agent instructions, tool
// schemas, input matchers, or persisted data keys that people never read) or stand in scripts/station-words.allow.
// That allowlist only falls: a literal gone from the code is taken out of it (`--update`), and none is added.
// It reads the files' text, not the program: a string put together as it runs passes. It is held against a slip.
// Prints each line that is not so, and fails then.
//   node scripts/station-words.ts [<base>..<head> | --base <ref>]   check tree and that allowlist only fell
//   node scripts/station-words.ts --update                          take out of the list what the code no longer says (never adds)
//   node scripts/station-words.ts --init                            write the list from the code (once)
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LIST = "scripts/station-words.allow";
// Han (BMP + Extensions B-I + Compatibility Ideographs), Hiragana, Katakana (incl. halfwidth),
// Hangul (syllables + Jamo), Bopomofo, CJK symbols/enclosed/compat, compatibility forms, and fullwidth forms.
const CJK =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3000-\u3003\u3008-\u3011\u3014-\u301F\u30FB-\u30FC\u3200-\u33FF\uFE10-\uFE6F\uFF01-\uFF60\uFF65-\uFF9F]/u;

const REGEX_KEYWORDS = new Set([
  "return",
  "typeof",
  "case",
  "default",
  "in",
  "instanceof",
  "void",
  "delete",
  "throw",
  "new",
  "else",
  "do",
  "yield",
  "await",
  "stmt)",
]);

const STMT_PAREN_KEYWORDS = new Set(["if", "while", "for", "for-await", "with"]);

// A `// non-ui: <reason>` marker (with a non-empty reason) exempts a non-user-facing CJK literal
// (agent instructions, tool schemas, input parsers, persisted keys) on the same line or the next line.
const NON_UI_INLINE = /\/\/[^\r\n]*\bnon-ui:\s*\S/;
const NON_UI_COMMENT_LINE = /^\s*\/\/[^\r\n]*\bnon-ui:\s*\S/;

function walk(dir: string, out: string[]): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && !e.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/// Decode JS Unicode escapes (`\uXXXX`, `\u{...}`), honoring escaped backslashes (`\\u4e2d` stays literal).
export function decodeUnicodeEscapes(raw: string): string {
  return raw.replace(/\\(\\|u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4}))/g, (m, esc, braced, hex4) => {
    if (esc === "\\") return "\\\\";
    const code = parseInt(braced ?? hex4, 16);
    if (!Number.isFinite(code) || code > 0x10ffff) return m;
    try {
      return String.fromCodePoint(code);
    } catch {
      return m;
    }
  });
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\r") {
      if (source[i + 1] === "\n") i++;
      starts.push(i + 1);
    } else if (c === "\n") {
      starts.push(i + 1);
    }
  }
  return starts;
}

function lineIndexAt(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/// The string/regex literal lines of `source` containing a CJK character (or Unicode escape for one),
/// excluding literals marked with `// non-ui: <reason>` on the same line or preceding comment line.
/// Multiline template literals are split by line so unrelated English edits in the same template do not
/// churn scripts/station-words.allow. A template's `${…}` expressions are scanned as code of their own.
export function literalsOf(source: string): string[] {
  const found: string[] = [];
  const n = source.length;
  const sourceLines = source.split(/\r\n|\n|\r/);
  const lineStarts = buildLineStarts(source);
  const isMarked = (lineIdx: number): boolean => {
    const cur = sourceLines[lineIdx];
    if (cur !== undefined && NON_UI_INLINE.test(cur)) return true;
    const prev = lineIdx > 0 ? sourceLines[lineIdx - 1] : undefined;
    return prev !== undefined && NON_UI_COMMENT_LINE.test(prev);
  };
  const pushMatchingLines = (raw: string, startOffset: number): void => {
    const startLine = lineIndexAt(lineStarts, startOffset);
    if (isMarked(startLine)) return;
    const parts = raw.split(/\r\n|\n|\r/);
    for (let i = 0; i < parts.length; i++) {
      if (isMarked(startLine + i)) continue;
      const line = parts[i]!;
      if (CJK.test(decodeUnicodeEscapes(line))) found.push(line);
    }
  };

  const regexAfter = (tok: string) =>
    tok === "" || REGEX_KEYWORDS.has(tok) || (tok.length === 1 && "(=,:[!&|?{};+-*%<>~^".includes(tok));

  /// Past the code that runs from `at` to the `}` that closes a `${` (or the end), its strings collected.
  const code = (at: number, stopAtBrace: boolean): number => {
    let lastToken = "";
    let depth = 0;
    const parenStack: boolean[] = [];
    while (at < n) {
      const c = source[at]!;
      const two = source.slice(at, at + 2);
      if (two === "//") {
        let end = at + 2;
        while (end < n && source[end] !== "\n" && source[end] !== "\r") end++;
        at = end;
      } else if (two === "/*") {
        const close = source.indexOf("*/", at + 2);
        at = close < 0 ? n : close + 2;
      } else if (c === '"' || c === "'") {
        let end = at + 1;
        while (end < n && source[end] !== c && source[end] !== "\n" && source[end] !== "\r") {
          if (source[end] === "\\") {
            end += source[end + 1] === "\r" && source[end + 2] === "\n" ? 3 : 2;
          } else {
            end++;
          }
        }
        pushMatchingLines(source.slice(at + 1, end), at);
        at = end < n ? end + 1 : n;
        lastToken = "lit";
      } else if (c === "`") {
        at = template(at + 1, at);
        lastToken = "lit";
      } else if (c === "/" && regexAfter(lastToken)) {
        let end = at + 1;
        let inClass = false;
        while (end < n && source[end] !== "\n" && source[end] !== "\r" && (source[end] !== "/" || inClass)) {
          if (source[end] === "\\") end++;
          else if (source[end] === "[") inClass = true;
          else if (source[end] === "]") inClass = false;
          end++;
        }
        if (source[end] === "/") {
          const raw = source.slice(at, end + 1);
          if (!isMarked(lineIndexAt(lineStarts, at)) && CJK.test(decodeUnicodeEscapes(raw.slice(1, -1)))) found.push(raw);
          at = end + 1;
          lastToken = "lit";
        } else {
          at++;
          lastToken = "/";
        }
      } else if (/[A-Za-z_$]/.test(c)) {
        let end = at + 1;
        while (end < n && /[\w$]/.test(source[end]!)) end++;
        const word = source.slice(at, end);
        if (lastToken === ".") lastToken = ".prop";
        else if (lastToken === "for" && word === "await") lastToken = "for-await";
        else lastToken = word;
        at = end;
      } else if (/[0-9]/.test(c)) {
        let end = at + 1;
        while (end < n && /[\w.]/.test(source[end]!)) end++;
        lastToken = "0";
        at = end;
      } else if (two === "++" || two === "--") {
        lastToken = two;
        at += 2;
      } else {
        if (c === "{") {
          depth++;
          lastToken = "{";
        } else if (c === "}") {
          if (stopAtBrace && depth === 0) return at + 1;
          depth--;
          lastToken = "}";
        } else if (c === "(") {
          parenStack.push(STMT_PAREN_KEYWORDS.has(lastToken));
          lastToken = "(";
        } else if (c === ")") {
          const isStmt = parenStack.pop() ?? false;
          lastToken = isStmt ? "stmt)" : ")";
        } else if (!/\s/.test(c)) {
          lastToken = c;
        }
        at++;
      }
    }
    return at;
  };

  /// Past the template whose text starts at `from`, its CJK lines collected and its `${…}` read as code.
  const template = (from: number, openAt: number): number => {
    let at = from;
    let text = "";
    while (at < n && source[at] !== "`") {
      if (source[at] === "\\") {
        const step = source[at + 1] === "\r" && source[at + 2] === "\n" ? 3 : 2;
        text += source.slice(at, at + step);
        at += step;
      } else if (source[at] === "$" && source[at + 1] === "{") {
        text += "${}";
        at = code(at + 2, true);
      } else text += source[at++];
    }
    pushMatchingLines(text, openAt);
    return at < n ? at + 1 : n;
  };
  code(0, false);
  return found;
}

/// Each line of the list: `<file>: <JSON of the literal line>`, sorted, a literal said twice listed twice.
export function listOf(text: string): string[] {
  return text.split(/\r?\n/).filter((l) => l !== "" && !l.startsWith("#"));
}

function tree(repoRoot: string): string[] {
  const out: string[] = [];
  for (const file of walk(join(repoRoot, "station/src"), []).sort()) {
    const path = relative(repoRoot, file).split(sep).join("/");
    for (const lit of literalsOf(readFileSync(file, "utf8"))) out.push(`${path}: ${JSON.stringify(lit)}`);
  }
  return out.sort();
}

const header = `# Chinese (or Japanese, Korean) string literal lines of station/src that are not a person's words (scripts/station-words.ts):
# what an agent is told or reads, what is matched on input, data kept on disk, marks other parts read. This list only
# falls: \`node scripts/station-words.ts --update\` takes out what the code no longer says. A person's words go through
# tr(lang, "station.…") and client/i18n/catalog/<lang>/station.json, never in here. For new non-user-facing literals
# (agent instructions, tool schemas, input regexes), mark the line with \`// non-ui: <reason>\` instead of adding here.
`;

const counts = (lines: string[]) => lines.reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map<string, number>());

function gitEnvFor(cwd: string, defaultRoot: string): NodeJS.ProcessEnv {
  return cwd === defaultRoot
    ? process.env
    : Object.fromEntries(Object.entries(process.env).filter(([k]) => !["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"].includes(k)));
}

/// Resolve the baseline commit for checking that scripts/station-words.allow only falls.
/// Accepts `--base <ref>` or a git range (`<left>..<right>` / `<left>...<right>`), computing merge-base
/// for ranges so un-rebased PR branches do not falsely fail when main shrinks the allowlist.
export function resolveBase(args: string[], cwd: string = root): string | null {
  const baseIdx = args.indexOf("--base");
  if (baseIdx >= 0) {
    const ref = args[baseIdx + 1]?.trim();
    if (!ref || ref.startsWith("-")) throw new Error("--base requires a git ref");
    return ref;
  }
  const range = args.find((a) => a.includes(".."));
  if (range === undefined) return null;
  const three = range.indexOf("...");
  const [left, right] =
    three >= 0 ? [range.slice(0, three) || "HEAD", range.slice(three + 3) || "HEAD"] : [range.slice(0, range.indexOf("..")) || "HEAD", range.slice(range.indexOf("..") + 2) || "HEAD"];
  const env = gitEnvFor(cwd, root);
  try {
    const mb = execFileSync("git", ["merge-base", left, right], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (mb !== "") return mb;
  } catch {
    // Fall back to `left` when merge-base is unavailable (e.g. shallow clone).
  }
  return left;
}

export function run(args: string[], repoRoot: string = root): { code: number; stdout: string; stderr: string } {
  const out: string[] = [];
  const err: string[] = [];
  let base: string | null = null;
  try {
    base = resolveBase(args, repoRoot);
  } catch (e) {
    err.push(`station words: ${(e as Error).message}`);
    return { code: 1, stdout: "", stderr: err.join("\n") };
  }
  const now = tree(repoRoot);
  const path = join(repoRoot, LIST);
  if (args.includes("--init")) {
    if (existsSync(path)) {
      err.push(`${LIST} is there: it only falls (--update)`);
      return { code: 1, stdout: "", stderr: err.join("\n") };
    }
    writeFileSync(path, header + now.join("\n") + "\n");
    out.push(`${LIST}: ${now.length} literals`);
    return { code: 0, stdout: out.join("\n"), stderr: "" };
  }
  if (!existsSync(path)) {
    err.push(`station words: ${LIST} is missing`);
    return { code: 1, stdout: "", stderr: err.join("\n") };
  }
  const allowed = listOf(readFileSync(path, "utf8"));
  const have = counts(now);
  const bad: string[] = [];
  // Taken one by one: a literal said more often than listed is a new one.
  const room = counts(allowed);
  for (const line of now) {
    const left = room.get(line) ?? 0;
    if (left > 0) room.set(line, left - 1);
    else
      bad.push(
        `${line}\n    a person's words go through tr(stationLang(), "station.…") and the catalog (client/i18n/catalog/{zh,zh-TW,en,ja,ko}/station.json, same keys in all five), never as a literal. If these words are never shown to a person (agent instructions, tool schema, input regex), mark the line with "// non-ui: <reason>" instead of adding to ${LIST}.`,
      );
  }
  const gone = [...room.entries()].filter(([, left]) => left > 0).map(([line]) => line);
  if (args.includes("--update")) {
    const kept: string[] = [];
    const seen = new Map<string, number>();
    for (const line of allowed) {
      const k = (seen.get(line) ?? 0) + 1;
      seen.set(line, k);
      if (k <= (have.get(line) ?? 0)) kept.push(line);
    }
    writeFileSync(path, header + kept.join("\n") + "\n");
    out.push(`${LIST}: ${allowed.length} -> ${kept.length} literals`);
    if (bad.length > 0) {
      out.push(bad.join("\n"));
      return { code: 1, stdout: out.join("\n"), stderr: "" };
    }
    return { code: 0, stdout: out.join("\n"), stderr: "" };
  }
  for (const line of gone) bad.push(`${line}\n    is in ${LIST} and not in the code any more: take it out (node scripts/station-words.ts --update)`);
  // The list against the baseline commit: nothing listed anew.
  if (base !== null) {
    const env = gitEnvFor(repoRoot, root);
    try {
      execFileSync("git", ["rev-parse", "--verify", `${base}^{commit}`], { cwd: repoRoot, env, stdio: ["ignore", "ignore", "ignore"] });
    } catch {
      err.push(`station words: baseline commit "${base}" is not readable`);
      return { code: 1, stdout: "", stderr: err.join("\n") };
    }
    let hasBaseList = false;
    try {
      execFileSync("git", ["cat-file", "-e", `${base}:${LIST}`], { cwd: repoRoot, env, stdio: ["ignore", "ignore", "ignore"] });
      hasBaseList = true;
    } catch {
      // Base commit predates scripts/station-words.allow.
    }
    if (hasBaseList) {
      const was = listOf(execFileSync("git", ["show", `${base}:${LIST}`], { cwd: repoRoot, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
      const before = counts(was);
      for (const [line, k] of counts(allowed)) {
        if (k > (before.get(line) ?? 0)) bad.push(`${line}\n    is listed anew in ${LIST}: it only falls`);
      }
    }
  }
  if (bad.length > 0) {
    err.push(`station words: ${bad.length} problem(s)\n${bad.join("\n")}`);
    return { code: 1, stdout: "", stderr: err.join("\n") };
  }
  return { code: 0, stdout: out.join("\n"), stderr: "" };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = run(process.argv.slice(2), root);
  if (res.stdout !== "") console.log(res.stdout);
  if (res.stderr !== "") console.error(res.stderr);
  process.exit(res.code);
}
