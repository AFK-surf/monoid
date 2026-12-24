#!/usr/bin/env node
// Fetches the exact npm packages imported by `cold-start-web.mjs` (through `web/src/core/pion-worker.ts`)
// using versions and SHA-512 integrities from `pnpm-lock.yaml`, avoiding a full `pnpm` store restore in CI.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const defaultRepo = resolve(here, "../../..");

const WORKER_PACKAGES = [
  "@noble/ciphers",
  "@noble/curves",
  "@noble/hashes",
  "@noble/post-quantum",
  "@sqlite.org/sqlite-wasm",
  "fzstd",
];
const ALLOWED = new Set(WORKER_PACKAGES);

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseLockedPackages(lockText, pkgJson) {
  const snapshotsIdx = lockText.indexOf("\nsnapshots:\n");
  if (snapshotsIdx < 0) {
    throw new Error("Missing snapshots: section in pnpm-lock.yaml");
  }
  const snapshotsText = lockText.slice(snapshotsIdx + 1);
  const specs = [];
  const devDeps = pkgJson.devDependencies ?? {};
  for (const name of WORKER_PACKAGES) {
    const pkgRe = new RegExp(
      `^  '?${escapeRe(name)}@([^':]+)'?:\\s*\\n\\s+resolution:\\s*\\{integrity:\\s*(sha512-[A-Za-z0-9+/=]+)\\}`,
      "gm",
    );
    const matches = [...lockText.matchAll(pkgRe)];
    if (matches.length !== 1) {
      throw new Error(`Expected exactly 1 lockfile entry for ${name}, found ${matches.length}`);
    }
    const [, version, integrity] = matches[0];
    if (typeof devDeps[name] === "string" && devDeps[name] !== version) {
      throw new Error(`package.json ${name}=${devDeps[name]} differs from pnpm-lock.yaml ${version}`);
    }
    const snapHeader = `  '${name}@${version}':`;
    const snapHeaderBare = `  ${name}@${version}:`;
    const snapIdx = snapshotsText.indexOf(`\n${snapHeader}`);
    const altIdx = snapshotsText.indexOf(`\n${snapHeaderBare}`);
    const start = snapIdx >= 0 ? snapIdx + 1 : altIdx >= 0 ? altIdx + 1 : -1;
    if (start < 0) {
      throw new Error(`Missing snapshots entry for ${name}@${version} in pnpm-lock.yaml`);
    }
    const rest = snapshotsText.slice(start).split("\n");
    if (rest[0].trimEnd().endsWith(": {}")) {
      // No transitive dependencies.
    } else {
      let inDeps = false;
      for (let i = 1; i < rest.length; i++) {
        const line = rest[i];
        if (!line || line.startsWith("  ") && !line.startsWith("    ")) break;
        if (line === "    dependencies:") {
          inDeps = true;
          continue;
        }
        if (inDeps) {
          if (!line.startsWith("      ")) {
            inDeps = false;
            continue;
          }
          const depMatch = line.match(/^      '?([^':]+)'?:/);
          if (!depMatch || !ALLOWED.has(depMatch[1])) {
            throw new Error(`Unexpected transitive dependency under ${name}@${version}: ${line.trim()}`);
          }
        }
      }
    }
    specs.push({ name, version, integrity });
  }
  return specs;
}

async function fetchWithRetry(url, attempts = 3) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastErr = err;
      if (i < attempts) await new Promise((r) => setTimeout(r, 300 * i));
    }
  }
  throw lastErr;
}

function parseArgs(argv) {
  let repo = defaultRepo;
  let outDir = null;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--repo" && i + 1 < argv.length) repo = resolve(argv[++i]);
    else if (arg === "--out" && i + 1 < argv.length) outDir = resolve(argv[++i]);
    else if (arg === "--dry-run") dryRun = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { repo, outDir: outDir ?? join(repo, "node_modules"), dryRun };
}

async function main() {
  const t0 = performance.now();
  const { repo, outDir, dryRun } = parseArgs(process.argv.slice(2));
  const lockText = readFileSync(join(repo, "pnpm-lock.yaml"), "utf8");
  const pkgJson = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  const specs = parseLockedPackages(lockText, pkgJson);
  if (dryRun) {
    console.log(JSON.stringify(specs, null, 2));
    return;
  }
  mkdirSync(outDir, { recursive: true });
  const pending = specs.filter(({ name, version }) => {
    const pj = join(outDir, name, "package.json");
    if (!existsSync(pj)) return true;
    try {
      return JSON.parse(readFileSync(pj, "utf8")).version !== version;
    } catch {
      return true;
    }
  });
  if (pending.length === 0) {
    console.log(`fetch-web-worker-deps: all ${specs.length} packages already present in ${Math.round(performance.now() - t0)} ms`);
    return;
  }
  const stage = mkdtempSync(join(tmpdir(), "web-worker-deps-"));
  let totalBytes = 0;
  try {
    await Promise.all(pending.map(async ({ name, version, integrity }) => {
      const base = name.includes("/") ? name.split("/")[1] : name;
      const url = `https://registry.npmjs.org/${name}/-/${base}-${version}.tgz`;
      const buf = await fetchWithRetry(url);
      const got = "sha512-" + createHash("sha512").update(buf).digest("base64");
      if (got !== integrity) {
        throw new Error(`Integrity mismatch for ${name}@${version}: expected ${integrity}, got ${got}`);
      }
      totalBytes += buf.length;
      const tgz = join(stage, `${base}-${version}.tgz`);
      const dst = join(outDir, name);
      writeFileSync(tgz, buf);
      rmSync(dst, { recursive: true, force: true });
      mkdirSync(dst, { recursive: true });
      execFileSync("tar", ["-xzf", tgz, "--strip-components=1", "-C", dst]);
    }));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  console.log(`fetch-web-worker-deps: installed ${pending.length}/${specs.length} packages (${(totalBytes / 1024).toFixed(1)} KiB) in ${Math.round(performance.now() - t0)} ms`);
}

main().catch((err) => {
  console.error(`fetch-web-worker-deps: ${err?.stack ?? err}`);
  process.exit(1);
});
