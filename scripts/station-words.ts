// The station speaks every language its people do (station/AGENTS.md; client/i18n/catalog): the words a person reads
// come from `tr(lang, "station.…")` and the catalog, not from a Chinese string in the code. This reads each file of
// station/src (but tests) and finds the string literals (each CJK-bearing line of a template literal, and regular
// expressions too) that contain a Chinese, Japanese or Korean character (including Unicode escapes), comments left out.
// Each must stand in scripts/station-words.allow, the ones that are not a person's words: what an agent is told or
// reads (instructions, tool schemas), what is matched on input (parsers, compat matchers), data written to disk (a
// default name), marks other parts read, the setup page, migrations. That list only falls: a literal gone from the code
// is taken out of it (`--update`), and none is added.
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
// Han (BMP + Extensions B–I + Compatibility Ideographs), Hiragana, Katakana (incl. halfwidth),
// Hangul (syllables + Jamo), Bopomofo, and CJK brackets/fullwidth punctuation.
const CJK =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3001-\u3003\u3008-\u3011\u3014-\u301F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF60\uFF65-\uFF9F]/u;

const REGEX_KEYWORDS = new Set([
  "return",
  "typeof",
  "case",
  "in",
  "of",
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

const STMT_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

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

function pushMatchingLines(raw: string, found: string[]): void {
  for (const line of raw.split(/\r?\n/)) {
    if (CJK.test(decodeUnicodeEscapes(line))) found.push(line);
  }
}

/// The string/regex literal lines of `source` containing a CJK character (or Unicode escape for one).
/// Multiline template literals are split by line so unrelated English edits in the same template do not
/// churn scripts/station-words.allow. A template's `${…}` expressions are scanned as code of their own.
export function literalsOf(source: string): string[] {
  const found: string[] = [];
  const n = source.length;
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
        const nl = source.indexOf("\n", at);
        at = nl < 0 ? n : nl + 1;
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
        pushMatchingLines(source.slice(at + 1, end), found);
        at = end < n ? end + 1 : n;
        lastToken = "lit";
      } else if (c === "`") {
        at = template(at + 1);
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
          if (CJK.test(decodeUnicodeEscapes(raw.slice(1, -1)))) found.push(raw);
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
        lastToken = lastToken === "." ? ".prop" : word;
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

  /// Past the template whose text starts at `at`, its CJK lines collected and its `${…}` read as code.
  const template = (from: number): number => {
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
    pushMatchingLines(text, found);
    return at < n ? at + 1 : n;
  };
  code(0, false);
  return found;
}

/// Each line of the list: `<file>: <JSON of the literal line>`, sorted, a literal said twice listed twice.
function listOf(text: string): string[] {
  return text.split("\n").filter((l) => l !== "" && !l.startsWith("#"));
}

function tree(): string[] {
  const out: string[] = [];
  for (const file of walk(join(root, "station/src"), []).sort()) {
    const path = relative(root, file).split(sep).join("/");
    for (const lit of literalsOf(readFileSync(file, "utf8"))) out.push(`${path}: ${JSON.stringify(lit)}`);
  }
  return out.sort();
}

const header = `# Chinese (or Japanese, Korean) string literal lines of station/src that are not a person's words (scripts/station-words.ts):
# what an agent is told or reads, what is matched on input, data kept on disk, marks other parts read. This list only
# falls: \`node scripts/station-words.ts --update\` takes out what the code no longer says. A person's words go through
# tr(lang, "station.…") and client/i18n/catalog/<lang>/station.json, never in here.
`;

const counts = (lines: string[]) => lines.reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map<string, number>());

/// Resolve the baseline commit for checking that scripts/station-words.allow only falls.
/// Accepts `--base <ref>` or a git range (`<left>..<right>` / `<left>...<right>`), computing merge-base
/// for ranges so un-rebased PR branches do not falsely fail when main shrinks the allowlist.
export function resolveBase(args: string[], cwd: string = root): string | null {
  const baseIdx = args.indexOf("--base");
  if (baseIdx >= 0) {
    const ref = args[baseIdx + 1];
    return ref && ref.trim() !== "" ? ref.trim() : null;
  }
  const range = args.find((a) => a.includes(".."));
  if (range === undefined) return null;
  const three = range.indexOf("...");
  const [left, right] =
    three >= 0 ? [range.slice(0, three) || "HEAD", range.slice(three + 3) || "HEAD"] : [range.slice(0, range.indexOf("..")) || "HEAD", range.slice(range.indexOf("..") + 2) || "HEAD"];
  const gitEnv =
    cwd === root
      ? process.env
      : Object.fromEntries(Object.entries(process.env).filter(([k]) => !["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"].includes(k)));
  try {
    const mb = execFileSync("git", ["merge-base", left, right], { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (mb !== "") return mb;
  } catch {
    // Fall back to `left` when merge-base is unavailable (e.g. shallow clone).
  }
  return left;
}

function main(): number {
  const args = process.argv.slice(2);
  const now = tree();
  const path = join(root, LIST);
  if (args.includes("--init")) {
    if (existsSync(path)) {
      console.error(`${LIST} is there: it only falls (--update)`);
      return 1;
    }
    writeFileSync(path, header + now.join("\n") + "\n");
    console.log(`${LIST}: ${now.length} literals`);
    return 0;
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
        `${line}\n    a person's words go through tr(stationLang(), "station.…") and the catalog (client/i18n/catalog/{zh,zh-TW,en,ja,ko}/station.json, same keys in all five), never as a literal. (Words that are not a person's, such as what an agent reads or an input matched, are not added here: ${LIST} only falls.)`,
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
    console.log(`${LIST}: ${allowed.length} -> ${kept.length} literals`);
    return bad.length > 0 ? (console.log(bad.join("\n")), 1) : 0;
  }
  for (const line of gone) bad.push(`${line}\n    is in ${LIST} and not in the code any more: take it out (node scripts/station-words.ts --update)`);
  // The list against the baseline commit: nothing listed anew.
  const base = resolveBase(args, root);
  if (base !== null) {
    let was: string[] | null = null;
    try {
      was = listOf(execFileSync("git", ["show", `${base}:${LIST}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
    } catch {
      // (a start without the list holds nothing)
    }
    if (was !== null) {
      const before = counts(was);
      for (const [line, k] of counts(allowed)) {
        if (k > (before.get(line) ?? 0)) bad.push(`${line}\n    is listed anew in ${LIST}: it only falls`);
      }
    }
  }
  if (bad.length > 0) {
    console.error(`station words: ${bad.length} problem(s)\n${bad.join("\n")}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
