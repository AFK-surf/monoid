// station/test/support holds what tests outside station/ (the Pion station's, the core's, the rules') take of the
// TypeScript station. It stands without station/src, which goes with the Node station: nothing in it may import from
// there, and no file outside station/ may name one of its modules by the old place there. scripts/check.sh runs this
// for every JavaScript or TypeScript change, on a whole checkout: a sparse one, whose missing files would pass
// unread, is refused. An import made as the program runs, out of pieces, is refused in the support modules and not
// seen in the others.
// Prints each line that is not so, and fails then.
//   node scripts/station-support-apart.ts
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { stripComments } from "./check-listeners.ts";

const SUPPORT = "station/test/support/";
/// The trees whose tests take these modules: with none of one's files listed, this looked at the wrong place.
export const OUTSIDE = ["pion/station-host/tests/", "pion/client-core/test/", "pion/rules/test/", "test/", "e2e/"];
/// What names files of station/src to hold them to the mesh's own rule, and imports none.
const NAMES_THEM = new Set(["scripts/mesh-base.ts"]);

/// What is wrong in the tracked files under `root`, a line each.
export function wrongs(root: string): string[] {
  const listed = execFileSync("git", ["ls-files", "-v", "-z", "--", "*.ts", "*.mts", "*.cts", "*.mjs", "*.cjs", "*.js"],
    { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter((line) => line !== "")
    .map((line) => ({ absent: /^s$/i.test(line[0]!), file: line.slice(2) }))
    .filter(({ file }) => !file.startsWith("station/") || file.startsWith(SUPPORT));
  const sparse = listed.filter(({ absent }) => absent);
  if (sparse.length > 0) return [`${sparse[0]!.file}: not checked out (${sparse.length} such files): run this on a whole checkout`];
  const files = listed.map(({ file }) => file);
  const none = [SUPPORT, ...OUTSIDE].filter((dir) => !files.some((file) => file.startsWith(dir)));
  if (none.length > 0) return none.map((dir) => `${dir}: no file there, so nothing of it was looked at`);

  const wrong: string[] = [];
  const old = files.filter((file) => file.startsWith(SUPPORT)).map((file) => file.slice(SUPPORT.length).replace(/[.]/g, "\\."));
  const oldPlace = new RegExp(`station/src/(?:${old.join("|")})["']`, "g");
  for (const file of files) {
    // (one removed and not yet staged)
    if (!existsSync(join(root, file))) continue;
    const text = readFileSync(join(root, file), "utf8");
    const say = (source: string, at: number, what: string) => wrong.push(`${file}:${source.slice(0, at).split("\n").length}: ${what}`);
    if (!file.startsWith(SUPPORT)) {
      if (NAMES_THEM.has(file)) continue;
      for (const m of text.matchAll(oldPlace)) say(text, m.index, `names ${m[0].slice(0, -1)}: take it from ${SUPPORT}`);
      continue;
    }
    const code = stripComments(text);
    for (const m of code.matchAll(/\bfrom\s*["']([^"'\n]+)["']|\bimport\s*["']([^"'\n]+)["']|\b(?:import|require)\s*\(\s*["']([^"'\n]+)["']/g)) {
      const path = (m[1] ?? m[2] ?? m[3])!;
      if (!path.startsWith(".")) continue;
      const to = posix.join(posix.dirname(file), path);
      if (!to.startsWith(SUPPORT) && !to.startsWith("shared/")) say(code, m.index, `imports ${to}`);
    }
    for (const m of code.matchAll(/\b(?:import|require)\s*\(\s*[^"'\s)]/g)) say(code, m.index, "imports a path it does not write out");
  }
  return wrong;
}

if (import.meta.main) {
  const wrong = wrongs(resolve(import.meta.dirname, ".."));
  for (const line of wrong) console.log(line);
  if (wrong.length > 0) process.exit(1);
}
