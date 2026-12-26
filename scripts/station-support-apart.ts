// station/test/support holds what tests outside station/ (the Pion station's, the core's, the rules') take of the
// TypeScript station. It stands without station/src, which goes with the Node station: nothing in it may import from
// there, and no file outside station/ may name one of its modules by the old place there. Nor may one reach
// station/src at all, by whatever it imports of station/test or anywhere else. scripts/check.sh runs this
// for every JavaScript or TypeScript change, on a whole checkout: a sparse one, whose missing files would pass
// unread, is refused. An import made as the program runs, out of pieces, is refused in the support modules and not
// seen in the others.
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
/// What may stand between a word of an import and its path: space, and comments (`import(/* … */ "./a.ts")`).
const GAP = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\n]*\n)*`;
/// A module or a file named beside the one that names it: an import of either kind, `require`, what either resolves,
/// and `new URL`. Read of the text as it is, comments too: one written out in a comment is one a reader goes by.
const NAMED = new RegExp(String.raw`(?:\bfrom|\bimport|\b(?:import(?:\.meta\.resolve)?|require(?:\.resolve)?|new\s+URL)${GAP}\()${GAP}(["'\x60])(\.{1,2}(?:/[^"'\x60\n$]*)?)\1`, "g");
/// The trees whose tests take these modules: with none of one's files listed, this looked at the wrong place.
export const OUTSIDE = ["pion/station-host/tests/", "pion/client-core/test/", "pion/rules/test/", "test/", "e2e/"];
/// What names files of station/src to hold them to the mesh's own rule, and imports none.
const NAMES_THEM = new Set(["scripts/mesh-base.ts"]);

/// What is wrong in the tracked files under `root`, a line each.
export function wrongs(root: string): string[] {
  const listed = execFileSync("git", ["ls-files", "-v", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0")
    .map((line) => ({ absent: /^s$/i.test(line[0] ?? ""), file: line.slice(2) })).filter(({ file }) => CODE.test(file));
  // (the station's own files too: a way to station/src may go through any of its tests)
  const sparse = listed.filter(({ absent }) => absent);
  if (sparse.length > 0) return [`${sparse[0]!.file}: not checked out (${sparse.length} such files): run this on a whole checkout`];
  const files = listed.map(({ file }) => file).filter((file) => !file.startsWith("station/") || file.startsWith(SUPPORT));
  const none = [SUPPORT, ...OUTSIDE].filter((dir) => !files.some((file) => file.startsWith(dir)));
  if (none.length > 0) return none.map((dir) => `${dir}: no file there, so nothing of it was looked at`);

  const wrong: string[] = [];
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
      if (NAMES_THEM.has(file)) continue;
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
  return [...wrong, ...reached(root, files, told)];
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

/// Each place where what `files` import, however far, comes to name a file of station/src: a line, with the way there.
/// One in `told` was said already.
function reached(root: string, files: string[], told: Set<string>): string[] {
  const from = new Map<string, string | null>(files.filter((file) => !NAMES_THEM.has(file)).map((file) => [file, null]));
  const found: string[] = [];
  // (a map gives what is added while it is walked)
  for (const [file] of from) {
    const at = join(root, file);
    if (!CODE.test(file) || !existsSync(at)) continue;
    const whole = readFileSync(at, "utf8");
    // (a support module says in its comments where it came from)
    const text = file.startsWith(SUPPORT) ? stripComments(whole) : whole;
    for (const m of text.matchAll(NAMED)) {
      const path = posix.join(posix.dirname(file), m[2]!.replace(/[?#].*$/, ""));
      if (`${path}/`.startsWith(SOURCE)) {
        // (where the path is written: an import of many lines is said there)
        const lineOf = (index: number) => text.slice(0, index).split("\n").length;
        const written = m.index + m[0].lastIndexOf(m[2]!);
        if ([lineOf(m.index), lineOf(written)].some((line) => told.has(`${file}:${line} ${path}`))) continue;
        const way = [file];
        while (from.get(way.at(-1)!) != null) way.push(from.get(way.at(-1)!)!);
        found.push(`${file}:${lineOf(m.index)}: names ${path}${way.length > 1 ? `, reached from ${way.slice(1).join(" from ")}` : ""}`);
      } else if (!path.startsWith("..")) {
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
