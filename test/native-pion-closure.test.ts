// A Pion part's key (scripts/native.ts `inputs`) must change whenever what its binary is built from changes: main
// publishes each part by key and every release takes the prebuilt one whose key matches, so a package left out of the
// key ships the binary built before a change to it. The station's key once lacked pion/sched's sched_plugin and
// pion/base's wire, both linked into stillfail-station-pion.
//
// What a binary is built from is read here from the manifests alone, never from native.ts's own lists: from the package
// its build script builds, every `[dependencies]` entry with a `path` (directly or through `workspace = true`),
// transitively. A package reached only through `[dev-dependencies]` is built into tests alone and stays out of the key,
// so a change to a test helper never builds a release's binaries again.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tomlSection } from "../scripts/front-generation.ts";
import { inputsOf, partNames, pathspec } from "../scripts/native.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (p: string) => readFileSync(join(root, p), "utf8");

// Each Pion part: the build script native.ts runs for it and the package that script builds.
const PRODUCTS: { part: string; script: string; pkg: string }[] = [
  { part: "pion-reader", script: "pion/station/scripts/build.sh", pkg: "pion/station/packages/smoke" },
  { part: "station-pion", script: "pion/station-host/scripts/build.sh", pkg: "pion/station-host/host_main" },
  { part: "pion-harness", script: "pion/station-test-harness/build.sh", pkg: "pion/station-test-harness/packages/station_core_harness" },
  { part: "cli", script: "pion/cli/scripts/build.sh", pkg: "pion/cli/packages/stillfail_cli" },
];

// The workspace whose `[workspace.dependencies]` a package's `workspace = true` entries name: the nearest directory
// above it whose pion.toml has a `[workspace…]` table.
function workspaceOf(dir: string): string {
  for (let d = posix.dirname(dir); d !== "." && d !== "/"; d = posix.dirname(d)) {
    const toml = `${d}/pion.toml`;
    if (existsSync(join(root, toml)) && /^\[workspace(\.|\])/m.test(read(toml))) return d;
  }
  throw new Error(`${dir}: no workspace above it`);
}

type Closure = { built: string[]; manifests: string[]; testOnly: string[] };

function closure(pkg: string): Closure {
  const built = new Set<string>(), manifests = new Set<string>(), dev: [string, string, string][] = [];
  // A dependency's directory, or null for a git one (pinned by the workspace's pion.lock).
  const dirOf = (dir: string, name: string, spec: string): string | null => {
    const path = /path\s*=\s*"([^"]+)"/.exec(spec);
    if (path) return posix.normalize(posix.join(dir, path[1]!));
    if (!/workspace\s*=\s*true/.test(spec)) return null;
    const ws = workspaceOf(dir);
    manifests.add(`${ws}/pion.toml`);
    const entry = tomlSection(read(`${ws}/pion.toml`), "workspace.dependencies").get(name);
    assert.ok(entry, `${ws}/pion.toml: no workspace dependency \`${name}\` (${dir})`);
    const wpath = /path\s*=\s*"([^"]+)"/.exec(entry);
    return wpath ? posix.normalize(posix.join(ws, wpath[1]!)) : null;
  };
  const queue = [pkg];
  while (queue.length > 0) {
    const dir = queue.shift()!;
    if (built.has(dir)) continue;
    built.add(dir);
    const toml = read(`${dir}/pion.toml`);
    for (const [name, spec] of tomlSection(toml, "dependencies")) {
      const next = dirOf(dir, name, spec);
      if (next) queue.push(next);
    }
    for (const [name, spec] of tomlSection(toml, "dev-dependencies")) dev.push([dir, name, spec]);
  }
  const testOnly = new Set<string>();
  for (const [dir, name, spec] of dev) {
    const next = dirOf(dir, name, spec);
    if (next && !built.has(next)) testOnly.add(next);
  }
  return { built: [...built].sort(), manifests: [...manifests].sort(), testOnly: [...testOnly].sort() };
}

// What a package's build reads: its pion.toml and its sources (src/, native/), tests and docs left out.
function buildFiles(dir: string): string[] {
  return execFileSync("git", ["ls-files", "--", `${dir}/pion.toml`, `${dir}/src`, `${dir}/native`], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter((f) => f !== "" && !/(_test\.(pion|c)|\/(AGENTS|CLAUDE|README)\.md)$/.test(f));
}

for (const { part, script, pkg } of PRODUCTS) {
  test(`${part}: every package its binary builds from, and every workspace manifest resolved on the way, is in its key`, () => {
    assert.match(read(script), new RegExp(`\\b${posix.basename(pkg)}\\b`), `${script} builds ${pkg}`);
    const inKey = pathspec(inputsOf(part));
    assert.ok(inKey, `${part}'s inputs are pathspecs this test reads`);
    const c = closure(pkg);
    const missing = [...c.built.flatMap(buildFiles), ...c.manifests].filter((f) => !inKey(f));
    assert.deepEqual(missing, [], `add these to ${part}'s inputs in scripts/native.ts`);
  });

  test(`${part}: no package only its tests use is in its key`, () => {
    const inKey = pathspec(inputsOf(part))!;
    const c = closure(pkg);
    const keyed = c.testOnly.flatMap(buildFiles).filter((f) => inKey(f));
    assert.deepEqual(keyed, [], `${part}: these are built into tests alone; take them out of its inputs`);
  });
}

test("the walk sees what the station's key once lacked, and what only tests use", () => {
  const station = closure("pion/station-host/host_main");
  for (const d of ["pion/sched/packages/sched_plugin", "pion/base/packages/wire"]) assert.ok(station.built.includes(d), `${d} is built into the station`);
  assert.ok(station.testOnly.includes("pion/base/packages/prop"), "prop is a test dependency alone");
  assert.ok(!station.built.includes("pion/base/packages/prop"), "prop is never built into the station");
});

test("every part whose inputs name Pion packages is walked here", () => {
  const walked = new Set(PRODUCTS.map((p) => p.part));
  const pion = partNames().filter((p) => inputsOf(p).some((i) => /^pion\/.+\/(packages|pion\.toml$)|^pion\/(station-host|station-main|cli)(\/|$)/.test(i)));
  assert.deepEqual(pion.filter((p) => !walked.has(p)), [], "add these parts to PRODUCTS");
});
