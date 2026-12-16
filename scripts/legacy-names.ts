// The retired MoonBit app's name (and its framework's) stays only where `scripts/legacy-names.allow` keeps it: a name
// an installed app, a released file, a URL or an attached widget still reads, history, or an old name read beside its
// new one for a while. Any other use fails `scripts/check.sh`, which runs this: rename it, or keep it in the list with
// its reason.
//
//   node scripts/legacy-names.ts          every tracked file's text and path
//
// The list's rules, one a line, each with its reason after `#`:
//   token <regex>          the name where the regex matches it, in any file
//   line <glob> <regex>    the name where the regex matches it, in files the glob names
//   file <glob>            the name anywhere in files the glob names
//   path <glob>            tracked paths the glob names (a directory the name is part of)
// A glob's `**` is any depth, `*` any part of one path segment. Words that only join the letters across a camelCase
// boundary (movedFromBuild, npmBuildsOf) are not the name.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export type Rules = { tokens: RegExp[]; lines: [RegExp, RegExp][]; files: RegExp[]; paths: RegExp[] };

const WORD = String.raw`[mM][bB][uU][iI]`;
const NAME = new RegExp(WORD);
// (lowercase then `mBui`: two words joined, not the name)
const JOINED = new RegExp(String.raw`[a-z]mBui`, "g");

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

export function parseRules(text: string): Rules {
  const rules: Rules = { tokens: [], lines: [], files: [], paths: [] };
  text.split("\n").forEach((raw, i) => {
    const hash = raw.search(/\s#\s|^#/);
    const rule = (hash < 0 ? raw : raw.slice(0, hash)).trim();
    if (!rule) return;
    if (hash < 0) throw new Error(`legacy-names.allow:${i + 1}: a rule without its reason (# why)`);
    const [kind, ...rest] = rule.split(/\s+/);
    if (kind === "token" && rest.length === 1) rules.tokens.push(new RegExp(rest[0]!, "g"));
    else if (kind === "line" && rest.length === 2) rules.lines.push([globRegex(rest[0]!), new RegExp(rest[1]!, "g")]);
    else if (kind === "file" && rest.length === 1) rules.files.push(globRegex(rest[0]!));
    else if (kind === "path" && rest.length === 1) rules.paths.push(globRegex(rest[0]!));
    else throw new Error(`legacy-names.allow:${i + 1}: not a rule: ${rule}`);
  });
  return rules;
}

/// Whether the name is left in `text` of file `file` once what the rules keep is taken out.
export function leftIn(rules: Rules, file: string, text: string): boolean {
  if (rules.files.some((f) => f.test(file))) return false;
  let rest = text.replace(JOINED, "");
  for (const t of rules.tokens) rest = rest.replace(t, "");
  for (const [f, t] of rules.lines) if (f.test(file)) rest = rest.replace(t, "");
  return NAME.test(rest);
}

export function pathLeft(rules: Rules, path: string): boolean {
  return NAME.test(path.replace(JOINED, "")) && !rules.paths.some((p) => p.test(path));
}

function main() {
  const rules = parseRules(readFileSync("scripts/legacy-names.allow", "utf8"));
  const found: string[] = [];
  let hits = "";
  try {
    hits = execFileSync("git", ["grep", "-n", "-I", "-i", "--full-name", "-e", "mbui"], { encoding: "utf8", maxBuffer: 1 << 28 });
  } catch (e: any) {
    if (e.status !== 1) throw e;
  }
  for (const hit of hits.split("\n")) {
    const m = /^([^:]+):(\d+):(.*)$/.exec(hit);
    if (m && leftIn(rules, m[1]!, m[3]!)) found.push(`${m[1]}:${m[2]}: ${m[3]!.trim().slice(0, 160)}`);
  }
  for (const path of execFileSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\n")) {
    if (path && pathLeft(rules, path)) found.push(`${path}: its path`);
  }
  if (found.length) {
    console.error(found.join("\n"));
    console.error(
      `${found.length} use(s) of the retired MoonBit app's name: rename it (STILLFAIL_*, INVAR_*, the app, Invar), or keep it in scripts/legacy-names.allow with why`,
    );
    process.exit(1);
  }
}

if (import.meta.main) main();
