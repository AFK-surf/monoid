// station/test/support holds what tests outside station/ (the Pion station's, the core's, the rules') take of the
// TypeScript station. It stands without station/src, which goes with the Node station: nothing in it may import from
// there, and no file outside station/ may name one of its modules by the old place there. Nor may one reach
// station/src at all, by whatever it imports of station/test or anywhere else. scripts/check.sh runs this
// for every JavaScript or TypeScript change, on a whole checkout: a sparse one, whose missing files would pass
// unread, is refused. The station's own tests that outlive the Node station (`KEPT`) are held to the same: they reach
// station/src by nothing they import, and name none of it; nor do they, or whatever they import, read a file of it or
// put a path into it together (`readInto`). An import made as the program runs, out of pieces, is refused in the
// support modules, and in the others it is found where the file itself says the pieces (`placesIn`).
// Prints each line that is not so, and fails then.
//   node scripts/station-support-apart.ts
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { stripComments } from "./check-listeners.ts";

const SUPPORT = "station/test/support/";
const SOURCE = "station/src/";
/// The files looked at, by their name's end.
const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/// The tests under station/ that do not go with the Node station: what goes with it is what is not here. One that is
/// taken away, or moved, is taken out or renamed here.
export const KEPT = [
  "station/side/browser-run.test.ts",
  "station/side/pion-scale-gate.test.ts",
  "station/side/pion-station-cli-e2e.test.ts",
  "station/side/pion-station-cutover-e2e.test.ts",
  "station/side/pion-station-hooks-tui-e2e.test.ts",
  "station/side/pion-station-rig-e2e.test.ts",
  "station/side/pion-station-sessions-host-e2e.test.ts",
  "station/side/pion-station-whole-e2e.test.ts",
  "station/side/sandbox-bridge.test.ts",
  "station/test/agent-bridges.test.ts",
  "station/test/agy-stop-hook.test.ts",
  "station/test/airplay-worker.test.ts",
  "station/test/browser-run.test.ts",
  "station/test/built-in-skills.test.ts",
  "station/test/child-processes.test.ts",
  "station/test/colab-sandbox.test.ts",
  "station/test/cursor-bridge.test.ts",
  "station/test/dsh-bridge.test.ts",
  "station/test/features-registry.test.ts",
  "station/test/free-port.test.ts",
  "station/test/front-wire-ops.test.ts",
  "station/test/golden-corpus-gates.test.ts",
  "station/test/handoff-chat-tables.test.ts",
  "station/test/job-cli.test.ts",
  "station/test/left-running.test.ts",
  "station/test/lock-bind-rules.test.ts",
  "station/test/lock-fork-choice.test.ts",
  "station/test/lock-roster.test.ts",
  "station/test/lock-roster4.test.ts",
  "station/test/lock-rules.test.ts",
  "station/test/mb-admin-cli.test.ts",
  "station/test/mb-fault-lock-and-mesh.test.ts",
  "station/test/mb-fault-net-and-backpressure.test.ts",
  "station/test/mb-station-e2e.test.ts",
  "station/test/person-lock-rules.test.ts",
  "station/test/pion-cmft-sqlite.test.ts",
  "station/test/pion-refusal-calls.test.ts",
  "station/test/pion-static-guards.test.ts",
  "station/test/pion-station-hygiene.test.ts",
  "station/test/refusal-catalog.test.ts",
  "station/test/release-signing.test.ts",
  "station/test/repo-rules-hook.test.ts",
  "station/test/rig-form.test.ts",
  "station/test/rules-fold.test.ts",
  "station/test/rules-fork-person-a.test.ts",
  "station/test/rules-fork-person-b.test.ts",
  "station/test/rules-fork-person-c.test.ts",
  "station/test/rules-fork.test.ts",
  "station/test/rules-lock.test.ts",
  "station/test/rules-runtime.test.ts",
  "station/test/runner-windows.test.ts",
  "station/test/scale-reads.test.ts",
  "station/test/setup-env-host.test.ts",
  "station/test/station-bundle-builders.test.ts",
  "station/test/station-bundle.test.ts",
  "station/test/temp-dir.test.ts",
  "station/test/vibe-bridge.test.ts",
  "station/test/w10-0-station-pion-guards.test.ts",
  "station/test/wave-a4-install-cli.test.ts",
];
/// The paths into station/src a kept test's helper puts together and reads nothing of, by file. Each goes with what it
/// is for.
export const UNREAD: Record<string, string[]> = {
  // (compared with each module Node loads, to wrap the Node station's store in its own tests: with none loaded, idle)
  "station/test/setup-env.mjs": ["station/src/store/store.ts"],
};
/// A path into station/src written out in a kept test, from wherever.
const WRITTEN = /(["'`])(?:[^"'`\n]*\/)?station\/src(?:\/[^"'`\n]*)?\1/g;
/// What may stand between a word of an import and its path: space, and comments (`import(/* … */ "./a.ts")`).
const GAP = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\n]*\n)*`;
/// A module or a file named beside the one that names it: an import of either kind, `require`, what either resolves,
/// and `new URL`. Read of the text as it is, comments too: one written out in a comment is one a reader goes by.
/// (a `$` is a letter like any other but in a template, whose path is then not written out)
const PATH = String.raw`(?:(["'])(\.{1,2}(?:/[^"'\x60\n]*)?)\1|\x60(\.{1,2}(?:/[^"'\x60\n$]*)?)\x60)`;
const NAMED = new RegExp(String.raw`(?:\bfrom|\bimport|\b(?:import(?:\.meta\.resolve)?|require(?:\.resolve)?|new(?=[\s/])${GAP}URL)${GAP}\()${GAP}${PATH}`, "g");
/// A module named from the root and made a URL, as a program written out for `node -e` imports one.
const FROM_ROOT = new RegExp(String.raw`\bpathToFileURL${GAP}\(${GAP}join${GAP}\(${GAP}\w+${GAP},${GAP}(["'\x60])(station/[^"'\x60\n$]*)\1`, "g");
/// The trees whose tests take these modules: with none of one's files listed, this looked at the wrong place.
export const OUTSIDE = ["pion/station-host/tests/", "pion/client-core/test/", "pion/rules/test/", "test/", "e2e/"];

/// What is wrong in the tracked files under `root`, a line each; `kept`, the station's own tests held to it.
export function wrongs(root: string, kept: string[] = KEPT): string[] {
  const listed = execFileSync("git", ["ls-files", "-v", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0")
    .map((line) => ({ absent: /^s$/i.test(line[0] ?? ""), file: line.slice(2) })).filter(({ file }) => CODE.test(file));
  // (the station's own files too: a way to station/src may go through any of its tests)
  const sparse = listed.filter(({ absent }) => absent);
  if (sparse.length > 0) return [`${sparse[0]!.file}: not checked out (${sparse.length} such files): run this on a whole checkout`];
  const files = listed.map(({ file }) => file).filter((file) => !file.startsWith("station/") || file.startsWith(SUPPORT));
  const none = [SUPPORT, ...OUTSIDE].filter((dir) => !files.some((file) => file.startsWith(dir)));
  if (none.length > 0) return none.map((dir) => `${dir}: no file there, so nothing of it was looked at`);

  const wrong: string[] = [];
  /// The lines a kept test writes such a path on, said already.
  const written = new Set<string>();
  const listedFiles = new Set(listed.map(({ file }) => file));
  for (const file of kept) {
    if (!listedFiles.has(file) || !existsSync(join(root, file))) {
      wrong.push(`${file}: a kept test that is not there: take it out of KEPT, or put it back`);
      continue;
    }
    const text = readFileSync(join(root, file), "utf8");
    for (const m of text.matchAll(WRITTEN)) {
      const place = `${file}:${text.slice(0, m.index).split("\n").length}`;
      wrong.push(`${place}: writes ${m[0].slice(1, -1)}, which goes with the Node station`);
      written.add(place);
    }
  }
  const held = kept.filter((file) => listedFiles.has(file));
  /// The places of station/src already said here, each with its file and line.
  const told = new Set<string>();
  const old = files.filter((file) => file.startsWith(SUPPORT)).map((file) => file.slice(SUPPORT.length).replace(/[.]/g, "\\."));
  const oldPlace = new RegExp(`station/src/(?:${old.join("|")})["']`, "g");
  for (const file of files) {
    // (one removed and not yet staged)
    if (!existsSync(join(root, file))) continue;
    const text = readFileSync(join(root, file), "utf8");
    const say = (source: string, at: number, what: string, path?: string) => {
      const place = `${file}:${source.slice(0, at).split("\n").length}`;
      wrong.push(`${place}: ${what}`);
      if (path !== undefined) told.add(`${place} ${path}`);
    };
    if (!file.startsWith(SUPPORT)) {
      for (const m of text.matchAll(oldPlace)) say(text, m.index, `names ${m[0].slice(0, -1)}: take it from ${SUPPORT}`, m[0].slice(0, -1));
      continue;
    }
    const code = stripComments(text);
    for (const m of code.matchAll(/\bfrom\s*["']([^"'\n]+)["']|\bimport\s*["']([^"'\n]+)["']|\b(?:import|require)\s*\(\s*["']([^"'\n]+)["']/g)) {
      const path = (m[1] ?? m[2] ?? m[3])!;
      if (!path.startsWith(".")) continue;
      const to = posix.join(posix.dirname(file), path);
      if (!to.startsWith(SUPPORT) && !to.startsWith("shared/")) say(code, m.index, `imports ${to}`, to);
    }
    for (const m of code.matchAll(/\b(?:import|require)\s*\(\s*[^"'\s)]/g)) say(code, m.index, "imports a path it does not write out");
  }
  return [...wrong, ...reached(root, [...files, ...held], told), ...read(root, held, written)];
}

/// The file `path` (from the root) names, as Node, a bundler or TypeScript finds it: itself, or, where no file is so
/// named, the one with an ending added, the source of the `.js` it says, or a directory's index. Itself where none is.
function fileOf(root: string, path: string): string {
  const is = (file: string) => statSync(join(root, file), { throwIfNoEntry: false })?.isFile() === true;
  if (is(path)) return path;
  const ends = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".tsx", ".jsx"];
  const source = /^(.*)\.([cm]?)js(x?)$/.exec(path);
  return [
    ...ends.map((end) => path + end),
    ...(source ? [`${source[1]}.${source[2]}ts${source[3]}`, `${source[1]}.tsx`] : []),
    ...ends.map((end) => posix.join(path, `index${end}`)),
  ].find(is) ?? path;
}

/// The way from `file` back to the one it was reached from first, as a line's end says it.
function wayOf(from: Map<string, string | null>, file: string): string {
  const way = [file];
  while (from.get(way.at(-1)!) != null) way.push(from.get(way.at(-1)!)!);
  return way.length > 1 ? `, reached from ${way.slice(1).join(" from ")}` : "";
}

/// What reads or lists the file its first argument names, by its name alone (`fs.` before it or not).
const READS = new Set(["readFile", "readdir", "exists", "stat", "lstat", "access", "copyFile", "cp", "open", "opendir", "realpath", "readlink"]
  .flatMap((name) => [name, `${name}Sync`]).concat("createReadStream"));

/// A path as far as the text says it: from the repository's root (`root`), from a place it does not say (`somewhere`:
/// a variable of another file, an argument), or as it is written, from where the program runs (`written`).
/// `cut`: more follows that the text does not say.
type Said = { from: "root" | "somewhere" | "written"; path: string; cut?: boolean };

/// A word, a string (its `value`), a template (what is written of it, and the tokens of each `${…}`), a number, a
/// regular expression, or a mark. `mate`: a bracket's other half, by its index.
type Token = { kind: "word" | "text" | "template" | "value" | "mark"; text: string; at: number; line: boolean; value: string; written: string[]; inner: Token[][]; mate: number };

/// Words an expression may follow, where a `/` begins a regular expression.
const BEFORE = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "do", "else", "await", "yield", "instanceof"]);
/// Words that begin no value of their own.
const NO_VALUE = new Set([...[...BEFORE].filter((word) => word !== "of"), "function", "class", "const", "let", "var", "if", "while", "for", "switch", "export", "default", "extends"]);

/// What `text` says from `from` on, up to its end or the `}` that closes the template's `${` it is read for. (Written
/// here and not taken from TypeScript: scripts/check.sh runs this where no package is installed.)
function tokensOf(text: string, from = 0, inTemplate = false): { tokens: Token[]; end: number } {
  const tokens: Token[] = [];
  const open: number[] = [];
  let i = from;
  let line = false;
  const add = (kind: Token["kind"], at: number, end: number, more: Partial<Token> = {}) => {
    tokens.push({ kind, text: text.slice(at, end), at, line, value: "", written: [], inner: [], mate: -1, ...more });
    line = false;
    i = end;
  };
  /// The character at `i`, a `\` before it read; and past it.
  const letter = (): string => {
    if (text[i] !== "\\") return text[i++]!;
    const code = /^(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|u\{([0-9a-fA-F]{1,6})\})/.exec(text.slice(i + 1, i + 11));
    if (code) {
      i += 1 + code[0].length;
      const point = Number.parseInt((code[1] ?? code[2] ?? code[3])!, 16);
      return point <= 0x10ffff ? String.fromCodePoint(point) : "";
    }
    const c = text[i + 1] ?? "";
    i += 2;
    return ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0", "\n": "" } as Record<string, string>)[c] ?? c;
  };
  while (i < text.length) {
    const c = text[i]!;
    const at = i;
    if (/\s/.test(c)) {
      line ||= c === "\n";
      i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      line ||= text.slice(i, end < 0 ? text.length : end).includes("\n");
      i = end < 0 ? text.length : end + 2;
    } else if (c === '"' || c === "'") {
      let value = "";
      i++;
      while (i < text.length && text[i] !== c && text[i] !== "\n") value += letter();
      add("text", at, Math.min(text.length, i + (text[i] === c ? 1 : 0)), { value });
    } else if (c === "`") {
      const written = [""];
      const inner: Token[][] = [];
      i++;
      while (i < text.length && text[i] !== "`") {
        if (text[i] === "$" && text[i + 1] === "{") {
          const one = tokensOf(text, i + 2, true);
          inner.push(one.tokens);
          written.push("");
          i = one.end + 1;
        } else written[written.length - 1] += letter();
      }
      add("template", at, Math.min(text.length, i + 1), { written, inner });
    } else if (/[\p{L}_$#]/u.test(c)) {
      add("word", at, at + /^[\p{L}\p{N}_$#]+/u.exec(text.slice(at, at + 256))![0].length);
    } else if (/[0-9]/.test(c)) {
      add("value", at, at + /^[\w.]+/.exec(text.slice(at, at + 256))![0].length);
    } else {
      const last = tokens.at(-1);
      if (c === "/") {
        // (after a value it divides; `</` closes a tag; `if (…) /a/` begins one)
        const ends = last !== undefined && (last.kind === "word" ? !BEFORE.has(last.text) : last.kind !== "mark" || last.text === "]" || last.text === "++" || last.text === "--"
          || (last.text === ")" && !/^(?:if|while|for|with)$/.test(tokens[last.mate - 1]?.text ?? "")));
        const written = ends || last?.text === "<" ? null : /^\/(?:[^\/\\\[\n]|\\[^\n]|\[(?:[^\]\\\n]|\\[^\n])*\])+\/\w*/.exec(text.slice(at, at + 4096));
        if (written) {
          add("value", at, at + written[0].length);
          continue;
        }
      }
      if (inTemplate && c === "}" && open.length === 0) return { tokens, end: i };
      const two = text.slice(i, i + 2);
      add("mark", at, at + (two === "=>" || two === "++" || two === "--" || (two === "?." && !/[0-9]/.test(text[i + 2] ?? "")) ? 2 : 1));
      if (c === "(" || c === "[" || c === "{") open.push(tokens.length - 1);
      if (c === ")" || c === "]" || c === "}") {
        const mate = open.pop();
        if (mate !== undefined) [tokens[mate]!.mate, tokens.at(-1)!.mate] = [tokens.length - 1, mate];
      }
    }
  }
  return { tokens, end: i };
}

/// The tokens `a` to `b` (that one not) of a list.
type Range = { list: Token[]; a: number; b: number };
/// What a value is begun by and what is asked of it, one after the other: `path.posix.join(a)[0]!`. `next`: the token
/// after it.
type Value = { at: number; next: number } & (
  | { is: "token"; token: Token }
  | { is: "inside"; range: Range }
  | { is: "listed"; range: Range }
  | { is: "member"; of: Value; name: string }
  | { is: "asserted"; of: Value }
  | { is: "indexed"; of: Value; range: Range }
  | { is: "called"; of: Value; args: Range[]; range: Range }
  | { is: "made"; of: Value; args: Range[]; range: Range }
);

/// `range` at each `mark` that stands in none of its brackets.
function split(range: Range, mark: string): Range[] {
  const parts: Range[] = [];
  let a = range.a;
  for (let i = a; i < range.b; i++) {
    const token = range.list[i]!;
    if (token.kind === "mark" && token.text === mark) {
      parts.push({ list: range.list, a, b: i });
      a = i + 1;
    } else if (token.mate > i) i = token.mate;
  }
  return a < range.b ? [...parts, { list: range.list, a, b: range.b }] : parts;
}

const isMark = (token: Token | undefined, ...texts: string[]) => token?.kind === "mark" && texts.includes(token.text);
const isWord = (token: Token | undefined, ...texts: string[]) => token?.kind === "word" && (texts.length === 0 || texts.includes(token.text));

/// The token after the types a call is given (`f<A, B>(`), `i` being their `<`; `i` itself where they are none.
function pastTypes(list: Token[], i: number, end: number): number {
  let depth = 0;
  for (let j = i; j < end; j++) {
    const token = list[j]!;
    if (isMark(token, "<")) depth++;
    else if (isMark(token, ">")) {
      if (--depth === 0) return isMark(list[j + 1], "(") ? j + 1 : i;
    } else if (isMark(token, ";", "+", ")", "]", "}")) return i;
    else if (token.mate > j) j = token.mate;
  }
  return i;
}

/// The value that begins at `i`, as far as it goes before `end`; none where none does.
function valueAt(list: Token[], i: number, end: number, plain = false): Value | undefined {
  const first = list[i];
  if (first === undefined || i >= end) return;
  const inside = (open: number): Range => ({ list, a: open + 1, b: Math.min(list[open]!.mate < 0 ? end : list[open]!.mate, end) });
  let value: Value;
  if (isWord(first, "new") && !isMark(list[i + 1], ".")) {
    const of = valueAt(list, i + 1, end, true);
    if (of === undefined) return;
    const open = isMark(list[of.next], "<") ? pastTypes(list, of.next, end) : of.next;
    const range = open < end && isMark(list[open], "(") ? inside(open) : { list, a: open, b: open };
    value = { is: "made", at: i, next: range.a > open ? range.b + 1 : open, of, args: split(range, ","), range };
  } else if (isMark(first, "(")) {
    value = { is: "inside", at: i, range: inside(i), next: inside(i).b + 1 };
  } else if (isMark(first, "[")) {
    value = { is: "listed", at: i, range: inside(i), next: inside(i).b + 1 };
  } else if (first.kind === "mark" || (isWord(first) && NO_VALUE.has(first.text)) || (isWord(first, "of") && isMark(list[i + 1], "["))) return;
  else value = { is: "token", at: i, token: first, next: i + 1 };
  for (;;) {
    const n: number = value.next;
    const token = list[n];
    if (token === undefined || n >= end) return value;
    if (isMark(token, ".", "?.") && isWord(list[n + 1])) value = { is: "member", at: i, of: value, name: list[n + 1]!.text, next: n + 2 };
    else if (isMark(token, "[") || (isMark(token, "?.") && isMark(list[n + 1], "["))) {
      const range = inside(token.text === "[" ? n : n + 1);
      value = { is: "indexed", at: i, of: value, range, next: range.b + 1 };
    } else if (isMark(token, "!") && !isMark(list[n + 1], "=")) value = { is: "asserted", at: i, of: value, next: n + 1 };
    else {
      const open = isMark(token, "<") ? pastTypes(list, n, end) : isMark(token, "?.") ? n + 1 : n;
      if (plain || !isMark(list[open], "(")) return value;
      const range = inside(open);
      value = { is: "called", at: i, of: value, args: split(range, ","), range, next: range.b + 1 };
    }
  }
}

/// The constants of `list`, by name, each with what it is; null where a name is declared more than once, or is what a
/// function is given or a variable. Those in a template's `${…}` too. `heads`: the `(` of what each function is given.
function constantsOf(list: Token[], heads: Set<Token>, constants = new Map<string, Range | null>()): Map<string, Range | null> {
  const put = (name: string, range: Range | null) => constants.set(name, constants.has(name) ? null : range);
  /// Where what begins at `i` ends: at a `,`, a `;`, a bracket's end, or a line's that nothing goes on from.
  const endOf = (i: number): number => {
    for (let j = i; j < list.length; j++) {
      const token = list[j]!;
      if (isMark(token, ",", ";", ")", "]", "}")) return j;
      const before = list[j - 1]!;
      const over = before.kind !== "mark" ? !(before.kind === "word" && BEFORE.has(before.text)) : isMark(before, ")", "]", "}", "!");
      if (j > i && token.line && over && (token.kind === "word" ? !isWord(token, "as", "satisfies", "in", "instanceof") : token.kind !== "mark" && token.kind !== "template" || isMark(token, "{"))) return j;
      if (token.mate > j) j = token.mate;
    }
    return list.length;
  };
  const given = (open: number) => {
    heads.add(list[open]!);
    for (const { a, b } of split({ list, a: open + 1, b: list[open]!.mate }, ",")) {
      let i = a;
      while (isMark(list[i], ".") || (isWord(list[i], "public", "private", "protected", "readonly", "override") && isWord(list[i + 1]))) i++;
      if (isWord(list[i]) && (i + 1 >= b || isMark(list[i + 1], ":", "=", "?"))) put(list[i]!.text, null);
    }
  };
  for (const [i, token] of list.entries()) {
    for (const inner of token.inner) constantsOf(inner, heads, constants);
    if (isWord(token, "const", "let", "var") && !isMark(list[i - 1], ".", "?.")) {
      for (let n = i + 1; n < list.length;) {
        const name = list[n]!;
        let equals = n + 1;
        // (`{ a, b }` gives none of these; a type before the `=`)
        if (name.mate > n) equals = name.mate + 1;
        else if (name.kind !== "word") break;
        if (isMark(list[equals], "!")) equals++;
        if (isMark(list[equals], ":")) while (equals < list.length && !isMark(list[equals], "=", ";", ")") && !isWord(list[equals], "of")) equals = Math.max(list[equals]!.mate, equals) + 1;
        const has = isMark(list[equals], "=");
        const end = has ? endOf(equals + 1) : equals;
        if (name.kind === "word") put(name.text, has && token.text === "const" ? { list, a: equals + 1, b: end } : null);
        if (!isMark(list[end], ",")) break;
        n = end + 1;
      }
    } else if (token.kind === "word" && isMark(list[i + 1], "=>")) put(token.text, null);
    else if (isMark(token, "(") && token.mate > i) {
      const before = list[i - 1];
      const after = list[token.mate + 1];
      const called = isWord(before) && !isWord(before, "if", "while", "for", "switch", "with");
      if (isMark(after, "=>") || (called && isMark(after, "{")) || isWord(before, "function") || isWord(list[i - 2], "function")) given(i);
      else if (isMark(after, ":")) {
        // What a function answers is said before its `=>` or its body: `(a): string => …`, `one(a): string {`.
        const method = called && (list[i - 2] === undefined || isMark(list[i - 2], "{", "}", ";", ",", "*") || isWord(list[i - 2], "async", "private", "public", "protected", "static", "override", "get", "set"));
        let j = token.mate + 2;
        for (let angles = 0; j < list.length && !isMark(list[j], "=>", ";", "=", ")", "]", "}"); j = Math.max(list[j]!.mate, j) + 1) {
          if (isMark(list[j], "<")) angles++;
          else if (isMark(list[j], ">")) angles--;
          else if (angles === 0 && (isMark(list[j], ",", "?") || (method && isMark(list[j], "{") && j > token.mate + 2))) break;
        }
        if (isMark(list[j], "=>") || (method && isMark(list[j], "{"))) given(i);
      }
    }
  }
  return constants;
}

/// A place of a file, by its index, and the path from the root it says. `cut`: more of it follows that the file does
/// not say.
type Place = { at: number; path: string; cut?: boolean };

/// Each place of `text` that reads a file of station/src, or joins a path into it.
export const readInto = (file: string, text: string): Place[] => (/\bsrc\b/.test(text) ? placesIn(file, text).read : []);

/// An import, or what else `NAMED` finds, whose path may be put together: not one string alone, from beside the file.
const ONE = String.raw`${GAP}(?:"[^"\n]*"|'[^'\n]*')${GAP}`;
const MADE = new RegExp(String.raw`\b(?:(?:import(?:\.meta\.resolve)?|require(?:\.resolve)?)${GAP}\((?!${ONE}[,)])|URL${GAP}\((?!${ONE}(?:\)|,${GAP}import\.meta\.url\b)))`);

/// `import`, `require`, and the `resolve` of either.
const isLoad = (of: Value): boolean => (of.is === "token" ? isWord(of.token, "import", "require")
  : of.is === "member" && of.name === "resolve" && (of.of.is === "token" ? isWord(of.of.token, "require")
    : of.of.is === "member" && of.of.name === "meta" && of.of.of.is === "token" && isWord(of.of.of.token, "import")));

/// What `text` puts together of paths, as far as it says them. `read`: each file of station/src it reads, or path it
/// joins into it. `loaded`: each module it imports, or file beside itself it makes a URL of, by more than one string:
/// `"../a/" + "b.ts"`, a constant, a template with something in it. A path from a place the text does not say is taken
/// from the root and from beside the file; a read's as it is written, from station/ too, where its tests run.
function placesIn(file: string, text: string): { read: Place[]; loaded: Place[] } {
  const { tokens } = tokensOf(text);
  const here = posix.dirname(file);
  const heads = new Set<Token>();
  const constants = constantsOf(tokens, heads);
  /// The name something is called by: `join`, or that of `path.join`.
  const called = (value: Value): string => (value.is === "token" && value.token.kind === "word" ? value.token.text : value.is === "member" ? value.name : "");
  const somewhere: Said = { from: "somewhere", path: "" };
  /// `parts` one after the other, `between` them: up to the first whose words the text does not say.
  const together = (parts: Said[], between: string): Said => {
    const [first, ...rest] = parts;
    if (first === undefined || first.cut) return somewhere;
    let path = first.path;
    for (const part of rest) {
      if (part.from !== "written") return { from: first.from, path, cut: true };
      path += between + part.path;
      if (part.cut) return { from: first.from, path, cut: true };
    }
    return { from: first.from, path };
  };
  /// What an expression says: values, `+` between them, and maybe the type it is taken `as`.
  const said = ({ list, a, b }: Range, seen: string[] = []): Said => {
    const parts: Said[] = [];
    for (let i = a; i < b;) {
      const value = valueAt(list, i, b);
      if (value === undefined) return parts.length === 0 ? somewhere : together([...parts, somewhere], "");
      parts.push(saidOf(value, seen));
      const next = list[value.next];
      if (value.next >= b || isWord(next, "as", "satisfies")) break;
      if (isMark(next, "*", "/", "%", "++", "--")) return together([...parts.slice(0, -1), somewhere], "");
      if (!isMark(next, "+")) return somewhere;
      i = value.next + 1;
    }
    return parts.length === 1 ? parts[0]! : together(parts, "");
  };
  const saidOf = (value: Value, seen: string[]): Said => {
    const of = (range: Range | undefined) => (range === undefined ? somewhere : said(range, seen));
    if (value.is === "asserted") return saidOf(value.of, seen);
    if (value.is === "inside") return of(value.range);
    if (value.is === "token") {
      const { kind, text: name, value: written } = value.token;
      if (kind === "text") return { from: "written", path: written };
      if (kind === "template") {
        const [head, ...rest] = value.token.written.map((path): Said => ({ from: "written", path }));
        const parts = value.token.inner.flatMap((list, n) => [said({ list, a: 0, b: list.length }, seen), rest[n]!]);
        return parts.length === 0 ? head! : together(head!.path === "" ? parts : [head!, ...parts], "");
      }
      if (name === "__dirname") return { from: "root", path: here };
      const constant = kind === "word" && !seen.includes(name) ? constants.get(name) : undefined;
      return constant ? said(constant, [...seen, name]) : somewhere;
    }
    if (value.is === "member") {
      if (value.of.is === "member" && value.of.name === "meta" && called(value.of.of) === "import") {
        if (value.name === "dirname") return { from: "root", path: here };
        if (value.name === "url" || value.name === "filename") return { from: "root", path: file };
      }
      return value.name === "href" || value.name === "pathname" ? saidOf(value.of, seen) : somewhere;
    }
    if (value.is === "indexed" || value.is === "listed") return somewhere;
    const name = called(value.of);
    if (value.is === "made") {
      if (name !== "URL" || value.args.length !== 2) return somewhere;
      const [path, base] = [of(value.args[0]), of(value.args[1])];
      if (path.from !== "written" || base.from !== "root" || base.cut) return somewhere;
      // (from the directory a URL's last `/` ends, which one that ends in `..` has too)
      return { ...path, from: "root", path: posix.join(base.path.endsWith("/") ? base.path : posix.dirname(base.path), path.path.replace(/(?<=^|\/)\.\.?$/, "$&/")) };
    }
    if (name === "join" || name === "resolve") {
      // (`words.join("/")` is no path's)
      if (value.of.is === "member" && !/^(?:path|posix|win32)$/.test(called(value.of.of))) return somewhere;
      return together(value.args.map(of), "/");
    }
    if (name === "fileURLToPath" || name === "pathToFileURL" || name === "realpathSync" || name === "normalize") return of(value.args[0]);
    if (name === "dirname") {
      const inner = of(value.args[0]);
      return inner.from === "root" && !inner.cut ? { from: "root", path: posix.dirname(posix.normalize(inner.path)) } : somewhere;
    }
    return somewhere;
  };

  const read: Place[] = [];
  const loaded: Place[] = [];
  const looked = (at: number, whole: Said): boolean => {
    const bases = whole.from === "root" ? ["."] : whole.from === "somewhere" ? [".", here] : [".", here, "station"];
    if (whole.from === "written" && whole.path.startsWith("/")) return false;
    const path = bases.map((base) => posix.join(base, whole.path)).find((one) => `${one}/`.startsWith(SOURCE));
    if (path !== undefined) read.push({ at, path });
    return path !== undefined;
  };
  /// A module put together, or a file beside this one: whether it is one of station/src.
  const loads = (at: number, whole: Said): boolean => {
    // (a query is no part of the file: `./a.ts?fresh=${n}` says the whole of it)
    const asked = whole.path.search(/[?#]/);
    const said = asked < 0 ? whole : { ...whole, path: whole.path.slice(0, asked), cut: false };
    const cut = said.cut === true;
    // (a module's name that begins with `.` is from beside the file, any other as it is written a package's)
    const bases = said.from === "root" ? ["."] : said.from === "somewhere" ? [".", here] : /^\.{1,2}(?:\/|$)/.test(said.path) ? [here] : [];
    if (said.path === "" || bases.length === 0) return false;
    const paths = bases.map((base) => posix.join(base, said.path));
    const path = paths.find((one) => `${one}/`.startsWith(SOURCE));
    if (path !== undefined || said.from !== "somewhere") loaded.push({ at, path: path ?? paths[0]!, cut });
    return path !== undefined;
  };
  /// Whether an argument is one string alone, which `NAMED` finds as it is written.
  const alone = ({ list, a, b }: Range) => b - a === 1 && (list[a]!.kind === "text" || (list[a]!.kind === "template" && list[a]!.inner.length === 0));
  const visit = ({ list, a, b }: Range): void => {
    for (let i = a; i < b;) {
      const value = valueAt(list, i, b);
      if (value) visitValue(list, value);
      i = value?.next ?? i + 1;
    }
  };
  const visitValue = (list: Token[], value: Value): void => {
    if (value.is === "token") return value.token.inner.forEach((inner) => visit({ list: inner, a: 0, b: inner.length }));
    // (`open(name) {` and `open(name: string)` say what is called so, and call nothing)
    if (value.is === "called" && !heads.has(list[value.range.a - 1]!) && !value.args.some(({ a }) => isWord(list[a]) && (isMark(list[a + 1], ":") || (isMark(list[a + 1], "?") && isMark(list[a + 2], ":"))))) {
      const name = called(value.of);
      if (isLoad(value.of) && value.args[0] && !alone(value.args[0]) && loads(list[value.at]!.at, said(value.args[0]))) return;
      // (the whole of it said once: not the join a read is given as well)
      if ((name === "join" || name === "resolve") && looked(list[value.at]!.at, saidOf(value, []))) return;
      if (READS.has(name) && value.args[0] && looked(list[value.at]!.at, said(value.args[0]))) return;
    }
    if (value.is === "made" && called(value.of) === "URL" && value.args.length === 2 && !(alone(value.args[0]!) && said(value.args[1]!).path === file) && loads(list[value.at]!.at, saidOf(value, []))) return;
    if ("of" in value) visitValue(list, value.of);
    if ("range" in value) visit(value.range);
  };
  visit({ list: tokens, a: 0, b: tokens.length });
  return { read, loaded };
}

/// Each place where a kept test, or what it imports, however far, reads a file of station/src or joins a path into it,
/// but the lines in `written` and what `UNREAD` lists.
function read(root: string, kept: string[], written: Set<string>): string[] {
  const from = new Map<string, string | null>(kept.map((file) => [file, null]));
  reached(root, kept, new Set(), from);
  return [...from.keys()].filter((file) => CODE.test(file) && existsSync(join(root, file))).flatMap((file) => {
    const text = readFileSync(join(root, file), "utf8");
    return readInto(file, text).filter(({ path }) => !UNREAD[file]?.includes(path))
      .map(({ at, path }) => ({ place: `${file}:${text.slice(0, at).split("\n").length}`, path }))
      .filter(({ place }) => !written.has(place))
      .map(({ place, path }) => `${place}: reads ${path}, which goes with the Node station${wayOf(from, file)}`);
  });
}

/// Each place where what `files` import, however far, comes to name a file of station/src: a line, with the way there.
/// One in `told` was said already. `from`: every file come to, each with the one it was reached from first.
function reached(root: string, files: string[], told: Set<string>, from = new Map<string, string | null>(files.map((file) => [file, null]))): string[] {
  const found: string[] = [];
  // (a map gives what is added while it is walked)
  for (const [file] of from) {
    if (!CODE.test(file) || !existsSync(join(root, file))) continue;
    const all = readFileSync(join(root, file), "utf8");
    // (a support module says in its comments where it came from)
    const text = file.startsWith(SUPPORT) ? stripComments(all) : all;
    const named: (Place & { written: number })[] = [
      ...[...text.matchAll(NAMED)].map((m) => ({ m, said: (m[2] ?? m[3])!, dir: posix.dirname(file) })),
      ...[...text.matchAll(FROM_ROOT)].map((m) => ({ m, said: m[2]!, dir: "." })),
      // (where the path is written: an import of many lines is said there)
    ].map(({ m, said, dir }) => ({ at: m.index, path: posix.join(dir, said.replace(/[?#].*$/, "")), written: m.index + m[0].lastIndexOf(said) }));
    const loaded = MADE.test(text) ? placesIn(file, text).loaded : [];
    const lineOf = (index: number) => text.slice(0, index).split("\n").length;
    const into = ({ path }: Place) => `${path}/`.startsWith(SOURCE);
    // (one put together is said by the whole of it, not by its first string as well)
    const whole = new Set(loaded.filter(into).map(({ at }) => at));
    for (const one of [...named.filter((n) => !into(n) || !whole.has(n.at)), ...loaded.map((l) => ({ ...l, written: l.at }))]) {
      const { at, path, cut, written } = one;
      if (into(one)) {
        if ([lineOf(at), lineOf(written)].some((line) => told.has(`${file}:${line} ${path}`))) continue;
        found.push(`${file}:${lineOf(at)}: names ${path}${wayOf(from, file)}`);
      } else if (!cut && !path.startsWith("..")) {
        const to = fileOf(root, path);
        if (!from.has(to)) from.set(to, file);
      }
    }
  }
  return found;
}

if (import.meta.main) {
  const wrong = wrongs(resolve(import.meta.dirname, ".."));
  for (const line of wrong) console.log(line);
  if (wrong.length > 0) process.exit(1);
}
