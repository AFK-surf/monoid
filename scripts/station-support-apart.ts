// station/test/support holds what tests outside station/ (the Pion station's, the core's, the rules') take of the
// TypeScript station. It stands without station/src, which goes with the Node station: nothing in it may import from
// there, and no file outside station/ may name one of its modules by the old place there. Nor may one reach
// station/src at all, by whatever it imports of station/test or anywhere else. scripts/check.sh runs this
// for every JavaScript or TypeScript change, on a whole checkout: a sparse one, whose missing files would pass
// unread, is refused. The station's own tests that outlive the Node station (`KEPT`) are held to the same: they reach
// station/src by nothing they import, and name none of it. An import made as the program runs, out of pieces, is refused
// in the support modules and not seen in the others.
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
  const listedFiles = new Set(listed.map(({ file }) => file));
  for (const file of kept) {
    if (!listedFiles.has(file) || !existsSync(join(root, file))) {
      wrong.push(`${file}: a kept test that is not there: take it out of KEPT, or put it back`);
      continue;
    }
    const text = readFileSync(join(root, file), "utf8");
    for (const m of text.matchAll(WRITTEN)) wrong.push(`${file}:${text.slice(0, m.index).split("\n").length}: writes ${m[0].slice(1, -1)}, which goes with the Node station`);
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
  return [...wrong, ...reached(root, [...files, ...held], told)];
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
  const from = new Map<string, string | null>(files.map((file) => [file, null]));
  const found: string[] = [];
  // (a map gives what is added while it is walked)
  for (const [file] of from) {
    const at = join(root, file);
    if (!CODE.test(file) || !existsSync(at)) continue;
    const whole = readFileSync(at, "utf8");
    // (a support module says in its comments where it came from)
    const text = file.startsWith(SUPPORT) ? stripComments(whole) : whole;
    const named = [
      ...[...text.matchAll(NAMED)].map((m) => ({ m, said: (m[2] ?? m[3])!, dir: posix.dirname(file) })),
      ...[...text.matchAll(FROM_ROOT)].map((m) => ({ m, said: m[2]!, dir: "." })),
    ];
    for (const { m, said, dir } of named) {
      const path = posix.join(dir, said.replace(/[?#].*$/, ""));
      if (`${path}/`.startsWith(SOURCE)) {
        // (where the path is written: an import of many lines is said there)
        const lineOf = (index: number) => text.slice(0, index).split("\n").length;
        const written = m.index + m[0].lastIndexOf(said);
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
