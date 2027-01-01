// Only the four split modules cross from the job running the browser to the job that deploys.
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkWebRawBudget, formatWebBudget, ORIGINALS, SPLIT_PARTS, type WebBudgetReport } from "./build-assets.ts";

function hashes(bundle: string, parts: string, profile?: Record<string, { bytes: number; sha256: string }>): string {
  const result: Record<string, string> = {};
  for (const name of [...ORIGINALS, ...SPLIT_PARTS]) {
    const path = join(ORIGINALS.includes(name) ? bundle : parts, name);
    const file = lstatSync(path);
    if (!file.isFile() || !file.size) throw new Error(`Expected a nonempty file at ${path}`);
    result[name] = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (profile && (profile[name]?.bytes !== file.size || profile[name]?.sha256 !== result[name])) {
      throw new Error(`${name} differs from the browser replay`);
    }
  }
  return JSON.stringify(result);
}

function copyParts(from: string, to: string) {
  for (const name of SPLIT_PARTS) copyFileSync(join(from, name), join(to, name), constants.COPYFILE_EXCL);
}

export function packSplit(bundle: string, profile: string, out: string, onBudget?: (report: WebBudgetReport) => void): string {
  const report = JSON.parse(readFileSync(join(profile, "profile.json"), "utf8"));
  if (!report.files || !["login", "migrate", "list", "list-slow", "chat"].every(name => report.replay?.[name]?.held === true)) {
    throw new Error("Incomplete Web split replay");
  }
  const result = hashes(bundle, profile, report.files);
  const raw = Object.fromEntries([...ORIGINALS, ...SPLIT_PARTS].map(name => [name, report.files[name].bytes]));
  onBudget?.(formatWebBudget(raw));
  checkWebRawBudget(raw);
  mkdirSync(out);
  copyParts(profile, out);
  return result;
}

export function installSplit(bundle: string, parts: string, expected: string | undefined): void {
  if (readdirSync(parts).length !== SPLIT_PARTS.length || hashes(bundle, parts) !== expected) {
    throw new Error("The Web originals or split files differ from the tested package");
  }
  if (SPLIT_PARTS.some(name => existsSync(join(bundle, name)) || existsSync(join(bundle, name + ".br")))) {
    throw new Error("The original Web package already contains split files");
  }
  copyParts(parts, bundle);
}

if (import.meta.main) {
  const [command, bundle, parts, out] = process.argv.slice(2);
  // stdout is appended to GITHUB_OUTPUT in web-split, so budget lines go to stderr.
  const logBudget = (budget: WebBudgetReport) => {
    for (const line of budget.lines) console.error(line);
    for (const warning of budget.warnings) console.error(`::warning::${warning}`);
  };
  if (command === "pack" && bundle && parts && out) console.log("hashes=" + packSplit(bundle, parts, out, logBudget));
  else if (command === "install" && bundle && parts && !out) installSplit(bundle, parts, process.env.SPLIT_HASHES);
  else throw new Error("Expected pack BUNDLE PROFILE OUT or install BUNDLE PARTS");
}
