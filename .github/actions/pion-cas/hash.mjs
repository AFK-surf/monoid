// Match the runner's hashFiles for these fixed roots. Each root contributes in declaration
// order, with a depth-first walk in readdir order. Only files present in this checkout count
// for toolchain and sources, and source hashing skips inputs.excludeExtensions (case-insensitive,
// never applied to toolchain or locks). For locks inside a git worktree, read tracked entries from the
// git index per pattern so sparse checkouts produce the same cache key as full checkouts. The last
// digest keys pionc's git checkouts: the toolchain, then the locks, as a new pionc can make again what
// an older one checked out.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const defaultInputsPath = new URL("./inputs.json", import.meta.url);
const defaultInputs = JSON.parse(readFileSync(defaultInputsPath, "utf8"));
const excludeSetOf = (data) => new Set(
  (Array.isArray(data.excludeExtensions) ? data.excludeExtensions : []).map((ext) => String(ext).toLowerCase()),
);
const defaultExcludeExtensions = excludeSetOf(defaultInputs);

function isGitWorktree(cwd, env) {
  const res = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return res.status === 0 && res.stdout.trim() === "true";
}

function readGitBlobs(paths, cwd, env) {
  if (paths.length === 0) return new Map();
  for (const rel of paths) {
    if (rel.includes("\n")) throw new Error(`Unsupported newline in lockfile path: ${JSON.stringify(rel)}`);
  }
  const input = paths.map((rel) => `:./${rel}\n`).join("");
  const res = spawnSync("git", ["cat-file", "--batch"], {
    cwd,
    env,
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`git cat-file --batch failed (${res.status}): ${res.stderr.toString("utf8").trim()}`);
  }
  const buf = res.stdout;
  const blobs = new Map();
  let offset = 0;
  for (const rel of paths) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl < 0) throw new Error(`Truncated git cat-file header for ${rel}`);
    const header = buf.subarray(offset, nl).toString("utf8");
    const parts = header.split(" ");
    if (parts.length !== 3 || parts[1] !== "blob") {
      throw new Error(`Missing or non-blob lockfile in git index for ${rel}: ${header}`);
    }
    const size = Number(parts[2]);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error(`Invalid git blob size for ${rel}: ${header}`);
    }
    const start = nl + 1;
    const end = start + size;
    if (end >= buf.length || buf[end] !== 0x0a) {
      throw new Error(`Truncated git cat-file body for ${rel}`);
    }
    blobs.set(rel, buf.subarray(start, end));
    offset = end + 1;
  }
  return blobs;
}

function digestGitLocks(patterns, cwd, env) {
  const entries = [];
  const missing = [];
  const missingSeen = new Set();
  for (const pattern of new Set(patterns)) {
    const res = spawnSync("git", ["ls-files", "-z", "--", `:(glob)${pattern}`], {
      cwd,
      env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(`git ls-files failed (${res.status}) for ${pattern}: ${res.stderr.trim()}`);
    }
    for (const rel of new Set(res.stdout.split("\0").filter(Boolean))) {
      const abs = join(cwd, rel);
      const stat = lstatSync(abs, { throwIfNoEntry: false });
      if (stat) {
        if (stat.isDirectory()) continue;
        if (stat.isSymbolicLink() && statSync(abs).isDirectory()) continue;
        entries.push({ rel, disk: abs });
      } else {
        entries.push({ rel, disk: null });
        if (!missingSeen.has(rel)) {
          missingSeen.add(rel);
          missing.push(rel);
        }
      }
    }
  }
  if (entries.length === 0) return "";
  const blobs = readGitBlobs(missing, cwd, env);
  const result = createHash("sha256");
  for (const entry of entries) {
    const bytes = entry.disk !== null ? readFileSync(entry.disk) : blobs.get(entry.rel);
    result.update(createHash("sha256").update(bytes).digest());
  }
  return result.digest("hex");
}

function digest(patterns, cwd, env, fromGitIndex = false, skipExtensions = null) {
  if (fromGitIndex && isGitWorktree(cwd, env)) return digestGitLocks(patterns, cwd, env);
  const result = createHash("sha256");
  let matched = false;
  function visit(path, locks) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) {
      for (const child of readdirSync(path)) visit(join(path, child), locks);
    } else if (!locks || basename(path) === "pion.lock") {
      if (skipExtensions && skipExtensions.has(extname(basename(path)).toLowerCase())) return;
      // The runner reads file links but does not descend into linked directories.
      if (stat.isSymbolicLink() && statSync(path).isDirectory()) return;
      result.update(createHash("sha256").update(readFileSync(path)).digest());
      matched = true;
    }
  }
  // A recursive lock pattern includes its root's pion.lock exactly once.
  for (const pattern of new Set(patterns)) {
    visit(join(cwd, pattern.replace(/\/\*\*(\/pion\.lock)?$/, "")), pattern.endsWith("/**/pion.lock"));
  }
  return matched ? result.digest("hex") : "";
}

export function hashScope(scope, cwd = process.cwd(), inputsPath = defaultInputsPath, env = process.env) {
  const isDefault = inputsPath === defaultInputsPath;
  const inputs = isDefault ? defaultInputs : JSON.parse(readFileSync(inputsPath, "utf8"));
  const excludeExtensions = isDefault ? defaultExcludeExtensions : excludeSetOf(inputs);
  const cfg = Object.hasOwn(inputs, scope) ? inputs[scope] : null;
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg) || !Array.isArray(cfg.sources)) {
    throw new Error("Unknown Pion CAS scope");
  }
  const { toolchain, sources, locks } = cfg;
  return [digest([toolchain], cwd, env), digest(sources, cwd, env, false, excludeExtensions), digest([toolchain, ...locks], cwd, env, true)].join(":");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(hashScope(process.argv[2]));
}
