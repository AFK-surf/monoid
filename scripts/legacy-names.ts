// The retired MoonBit app's name (and its framework's) stays only where `scripts/legacy-names.allow` keeps it: a name
// an installed app, a released file, a URL or an attached widget still reads, history, a recording, or an old name read
// beside its new one for a while. Any other use fails `scripts/check.sh`, which runs this: rename it, or keep it in the
// list with its reason.
//
//   node scripts/legacy-names.ts          every tracked file's text and path
//
// The list's rules, one a line, each with its reason after `#`:
//   line <globs> <regex>   the name where the regex matches it, in files the globs name (comma-separated): each file
//                          a glob names whole (no `*`) must need the rule, so a group of files never hides one that
//                          does not
//   file <globs>           the name anywhere in files the globs name: generated data alone
//   path <dir>/**          tracked paths under a directory the name is part of: the name only in <dir>, never past it
// A glob's `**` is any depth, `*` any part of one path segment. Words that only join the letters across a camelCase
// boundary (movedFromBuild, npmBuildsOf) are not the name. The list itself is not read for the name. A rule that keeps
// nothing any more fails too, so the list only falls as the name goes.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/// Each rule with the list's line it is on, and whether it kept anything (`used`): a rule that keeps nothing is refused,
/// so the list falls as the name goes.
export type Rule = { at: number; used: boolean };
/// A glob of a line rule's, and whether it kept anything in a file it names (`whole`: the glob names one file).
export type Glob = { re: RegExp; whole: string | null; used: boolean };
export type Rules = {
  lines: (Rule & { files: Glob[]; re: RegExp })[];
  files: (Rule & { re: RegExp })[];
  paths: (Rule & { re: RegExp; dir: string })[];
};

export const LIST = "scripts/legacy-names.allow";
// Keep the name out of this file's own matches. Git can search for a literal instead of four character classes.
const word = ["m", "b", "u", "i"].join("");
const NAME = new RegExp(word, "i");
// (a lowercase letter, then m and a capital B: two words joined, not the name)
const JOINED = /[a-z]m[B]ui/g;

export function globRegex(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      out += ".*";
      i++;
      if (glob[i + 1] === "/") i++;
    } else if (c === "*") out += "[^/]*";
    else out += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

const globs = (list: string) => list.split(",").map(globRegex);
const lineGlobs = (list: string): Glob[] =>
  list.split(",").map((g) => ({ re: globRegex(g), whole: g.includes("*") ? null : g, used: false }));

export function parseRules(text: string): Rules {
  const rules: Rules = { lines: [], files: [], paths: [] };
  text.split("\n").forEach((raw, i) => {
    const hash = raw.search(/\s#\s|^#/);
    const rule = (hash < 0 ? raw : raw.slice(0, hash)).trim();
    if (!rule) return;
    if (hash < 0) throw new Error(`legacy-names.allow:${i + 1}: a rule without its reason (# why)`);
    const [kind, ...rest] = rule.split(/\s+/);
    const at = i + 1;
    if (kind === "line" && rest.length === 2) rules.lines.push({ at, used: false, files: lineGlobs(rest[0]!), re: new RegExp(rest[1]!, "g") });
    else if (kind === "file" && rest.length === 1) rules.files.push(...globs(rest[0]!).map((re) => ({ at, used: false, re })));
    else if (kind === "path" && rest.length === 1 && /^[^*]+\/\*\*$/.test(rest[0]!))
      rules.paths.push({ at, used: false, re: globRegex(rest[0]!), dir: rest[0]!.slice(0, -2) });
    else throw new Error(`legacy-names.allow:${i + 1}: not a rule: ${rule}`);
  });
  return rules;
}

/// Whether the name is left in `text` of file `file` once what the rules keep is taken out.
export function leftIn(rules: Rules, file: string, text: string): boolean {
  if (file === LIST) return false;
  const whole = rules.files.find((f) => f.re.test(file));
  if (whole) return !(whole.used = true);
  let rest = text.replace(JOINED, "");
  for (const r of rules.lines) {
    const g = r.files.find((f) => f.re.test(file));
    if (!g) continue;
    const less = rest.replace(r.re, "");
    if (less !== rest && NAME.test(rest.match(r.re)!.join(""))) r.used = g.used = true;
    rest = less;
  }
  return NAME.test(rest);
}

export function pathLeft(rules: Rules, path: string): boolean {
  if (!NAME.test(path.replace(JOINED, ""))) return false;
  const kept = rules.paths.find((p) => p.re.test(path));
  if (!kept) return true;
  kept.used = true;
  // (the name in the directory the rule names, not again past it: a file or directory named after it there is new)
  return NAME.test(path.slice(kept.dir.length).replace(JOINED, ""));
}

/// The list's lines whose rules kept nothing.
export function unused(rules: Rules): number[] {
  return [...new Set([...rules.lines, ...rules.files, ...rules.paths].filter((r) => !r.used).map((r) => r.at))].sort((a, b) => a - b);
}

/// The files a line rule that kept something names whole but kept nothing in, with the rule's line.
export function unusedFiles(rules: Rules): [number, string][] {
  return rules.lines.filter((r) => r.used).flatMap((r) => r.files.filter((g) => g.whole && !g.used).map((g): [number, string] => [r.at, g.whole!]));
}

/// `git grep -z -n` output read as (file, line, text): the file and the line number each end in NUL, the text in a
/// newline, so a file name holding `:` (or anything but NUL) is read whole.
export function grepHits(out: string): [string, number, string][] {
  const hits: [string, number, string][] = [];
  let at = 0;
  while (at < out.length) {
    const a = out.indexOf("\0", at);
    const b = a < 0 ? -1 : out.indexOf("\0", a + 1);
    if (b < 0) throw new Error(`legacy-names: unreadable git grep output at ${at}`);
    let c = out.indexOf("\n", b + 1);
    if (c < 0) c = out.length;
    hits.push([out.slice(at, a), Number(out.slice(a + 1, b)), out.slice(b + 1, c)]);
    at = c + 1;
  }
  return hits;
}

function main() {
  const rules = parseRules(readFileSync(LIST, "utf8"));
  const found: string[] = [];
  let out = "";
  try {
    out = execFileSync("git", ["grep", "-z", "-n", "-I", "-F", "-i", "--full-name", "-e", word], {
      env: { ...process.env, LC_ALL: "C" }, encoding: "utf8", maxBuffer: 1 << 28,
    });
  } catch (e: any) {
    if (e.status !== 1) throw e;
  }
  for (const [file, line, text] of grepHits(out)) {
    if (leftIn(rules, file, text)) found.push(`${file}:${line}: ${text.trim().slice(0, 160)}`);
  }
  for (const path of execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\0")) {
    if (path && pathLeft(rules, path)) found.push(`${path}: its path`);
  }
  for (const at of unused(rules)) found.push(`${LIST}:${at}: keeps nothing now: drop it`);
  for (const [at, file] of unusedFiles(rules)) found.push(`${LIST}:${at}: keeps nothing in ${file}: take it out of the rule`);
  if (found.length) {
    console.error(found.join("\n"));
    console.error(
      `${found.length} use(s) of the retired MoonBit app's name: rename it (STILLFAIL_*, INVAR_*, the app, Invar), or keep it in ${LIST} with why`,
    );
    process.exit(1);
  }
}

if (import.meta.main) main();
