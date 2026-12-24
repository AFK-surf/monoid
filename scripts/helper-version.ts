// A change of still.fail Helper raises its version. A person's programs share one Helper (station/native/helper
// Install.swift), and the newest version of those they carry stays: a changed Helper under the version it had never
// takes the place of the one people have, while a newer version that is no newer code restarts it for nothing.
//
//   node scripts/helper-version.ts <range>    what `range` changes of the Helper against its Info.plist's CFBundleVersion
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const PLIST = "station/native/helper/Info.plist";
/// What the Helper is built of (scripts/native.ts `helper`), less what does not reach it.
const SOURCES = /^(station\/native\/helper|vendor\/PermissionFlow|vendor\/serve-sim)\//;
const BESIDE = /(^station\/native\/helper\/Tests\/|\/Tests\/|\.md$)/;

export const versionOf = (plist: string): number => Number(/<key>CFBundleVersion<\/key>\s*<string>(\d+)<\/string>/.exec(plist)?.[1] ?? 0);

/// Why the change may not go in as it is; null where it may.
export function refused(changed: string[], before: number, now: number): string | null {
  if (now < before) return `the Helper's CFBundleVersion fell from ${before} to ${now}: it only goes up`;
  const of = changed.filter((f) => SOURCES.test(f) && !BESIDE.test(f));
  if (of.length === 0 || now > before) return null;
  return `the Helper changed (${of.slice(0, 3).join(", ")}${of.length > 3 ? ", …" : ""}) and its version is still ${now}: raise CFBundleVersion in ${PLIST} to ${before + 1}, or the Helper people have is never replaced by it`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const range = process.argv[2];
  if (!range) throw new Error("usage: helper-version.ts <range>");
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 });
  const [from, to] = range.split(/\.{2,3}/);
  const base = range.includes("...") ? git("merge-base", from || "HEAD", to || "HEAD").trim() : from || "HEAD";
  const at = (rev: string) => {
    try {
      return versionOf(git("show", `${rev}:${PLIST}`));
    } catch {
      return 0;
    }
  };
  const why = refused(git("diff", "--name-only", range).split("\n").filter(Boolean), at(base), at(to || "HEAD"));
  if (why) {
    console.error(why);
    process.exit(1);
  }
}
