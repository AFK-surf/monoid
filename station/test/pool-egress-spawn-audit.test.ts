// Static invariant guard: every outbound HTTP request and profile-scoped CLI subprocess under `station/src/accounts/`
// (plus AGY renewal entry points) must route through `profileFetch` / `childEgressEnv` / `withProfileEgress` so pool
// egress bindings and `egress_strict` fail-closed rules cannot be bypassed accidentally by future additions.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ACCOUNTS_DIR = fileURLToPath(new URL("../src/accounts/", import.meta.url));
const AGY_AGENT_FILE = fileURLToPath(new URL("../src/agents/agy.ts", import.meta.url));
const ACCOUNT_LEASE_FILE = fileURLToPath(new URL("../src/api/account-lease.ts", import.meta.url));

// Files allowed to call `execFile`/`spawn` without `childEgressEnv`:
// - `oauth.ts`: macOS `security` keychain CLI and local keychain reads only (no provider network calls)
// - `machine.ts`: probes the host machine's own non-pool login status only (never a pool profile)
// - `login.ts`: dedicated interactive/pool login CLI runner that injects proxy env via `applyLoginEgressProxyEnv`
const SPAWN_ALLOWLIST = new Set(["oauth.ts", "machine.ts", "login.ts"]);

// Exact expected `(spawnCalls, childEgressEnvCalls)` per non-allowlisted file in `station/src/accounts/` that spawns
// CLI subprocesses. Every call site must pair with `childEgressEnv`; adding a new spawn site requires updating both
// the egress routing and this audit table.
const EXPECTED_ACCOUNT_SPAWN_SITES: Record<string, { spawns: number; egressCalls: number }> = {
  "agy-quota.ts": { spawns: 1, egressCalls: 1 },
  "claude-probe.ts": { spawns: 1, egressCalls: 1 },
  "kiro-quota.ts": { spawns: 1, egressCalls: 1 },
  "profiles.ts": { spawns: 1, egressCalls: 1 },
  "quota.ts": { spawns: 1, egressCalls: 1 },
};

/// Strips line/block comments and string/template contents while preserving code structure.
function stripCommentsAndStrings(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      out += q;
      i++;
      while (i < src.length && src[i] !== q) {
        if (src[i] === "\\") i += 2;
        else i++;
      }
      out += q;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const BARE_FETCH_RE = /(?:^|[^.\w$])(?:globalThis\s*\.\s*)?fetch\s*\(/g;
const CLI_SPAWN_RE = /(?:^|[^.\w$])(?:(?:cp|child_process)\s*\.\s*)?(?:execFile|execFileSync|spawn|spawnSync|startCommand)\s*\(/g;
const CHILD_EGRESS_ENV_RE = /\bchildEgressEnv\s*\(/g;

test("station/src/accounts has no bare fetch() calls bypassing profileFetch", async () => {
  const files = (await readdir(ACCOUNTS_DIR)).filter((f) => f.endsWith(".ts")).sort();
  const violations: string[] = [];
  for (const file of files) {
    const code = stripCommentsAndStrings(await readFile(join(ACCOUNTS_DIR, file), "utf8"));
    const matches = [...code.matchAll(BARE_FETCH_RE)];
    if (matches.length > 0) {
      violations.push(`${file}: ${matches.length} bare fetch() call(s) instead of profileFetch()`);
    }
  }
  assert.deepEqual(violations, []);
});

test("station/src/accounts CLI subprocess spawn sites each route through childEgressEnv", async () => {
  const files = (await readdir(ACCOUNTS_DIR)).filter((f) => f.endsWith(".ts")).sort();
  const violations: string[] = [];
  for (const file of files) {
    if (SPAWN_ALLOWLIST.has(file)) continue;
    const code = stripCommentsAndStrings(await readFile(join(ACCOUNTS_DIR, file), "utf8"));
    const spawnCount = [...code.matchAll(CLI_SPAWN_RE)].length;
    const egressCount = [...code.matchAll(CHILD_EGRESS_ENV_RE)].length;
    const expected = EXPECTED_ACCOUNT_SPAWN_SITES[file];
    if (spawnCount === 0) {
      if (expected !== undefined) {
        violations.push(`${file}: expected ${expected.spawns} spawn site(s) in audit table, found 0`);
      }
      continue;
    }
    if (expected === undefined) {
      violations.push(`${file}: has ${spawnCount} CLI spawn site(s) not registered in EXPECTED_ACCOUNT_SPAWN_SITES`);
      continue;
    }
    if (spawnCount !== expected.spawns || egressCount < expected.egressCalls || egressCount < spawnCount) {
      violations.push(
        `${file}: spawn count=${spawnCount} (expected ${expected.spawns}), childEgressEnv count=${egressCount} (expected >= ${expected.egressCalls})`,
      );
    }
  }
  assert.deepEqual(violations, []);
});

test("AGY renew and account-lease single-flight route through childEgressEnv and withProfileEgress", async () => {
  const agyCode = stripCommentsAndStrings(await readFile(AGY_AGENT_FILE, "utf8"));
  const renewIdx = agyCode.indexOf("export async function agyRenew");
  assert.ok(renewIdx >= 0, "agyRenew not found in station/src/agents/agy.ts");
  const agyRenewBody = agyCode.slice(renewIdx, renewIdx + 1500);
  assert.ok(CHILD_EGRESS_ENV_RE.test(agyRenewBody), "agyRenew must route CLI env through childEgressEnv()");

  const leaseCode = stripCommentsAndStrings(await readFile(ACCOUNT_LEASE_FILE, "utf8"));
  const sfIdx = leaseCode.indexOf("async #renewAgySingleFlight");
  assert.ok(sfIdx >= 0, "async #renewAgySingleFlight not found in station/src/api/account-lease.ts");
  const sfBody = leaseCode.slice(sfIdx, sfIdx + 600);
  assert.ok(/\bwithProfileEgress\s*\(/.test(sfBody), "#renewAgySingleFlight must wrap renewFn in withProfileEgress()");
});

const AGENTS_DIR = fileURLToPath(new URL("../src/agents/", import.meta.url));
const SESSIONS_DIR = fileURLToPath(new URL("../src/sessions/", import.meta.url));
const EGRESS_ENV_CONSUMER_RE = /\b(?:childEgressEnv|profileEnv|withPoolEgressProfile)\s*\(/g;
const WRAP_CGROUP_SPAWN_RE = /\bwrapCgroupSpawn\s*\(/g;

// Files in accounts/agents/sessions that consume pool egress env and spawn child processes MUST pair with wrapCgroupSpawn.
// Explicit allowlist of non-egress spawns inside files that also consume profile egress env:
// - `agents/agy.ts`: 4 spawns total -> 2 egress spawns (agyRenew, probeAgyNoCatalog) both wrapped; 2 local-only (`agy --version`, macOS `security`).
const EXPECTED_CGROUP_SPAWN_SITES: Record<string, { minWrapCalls: number }> = {
  "accounts/agy-quota.ts": { minWrapCalls: 1 },
  "accounts/claude-probe.ts": { minWrapCalls: 1 },
  "accounts/kiro-quota.ts": { minWrapCalls: 1 },
  "accounts/profiles.ts": { minWrapCalls: 1 },
  "accounts/quota.ts": { minWrapCalls: 1 },
  "agents/agy.ts": { minWrapCalls: 2 },
  "agents/copilot.ts": { minWrapCalls: 1 },
};

test("accounts/agents/sessions files consuming pool egress env and spawning children pair with wrapCgroupSpawn", async () => {
  const dirs: Array<[string, string]> = [
    ["accounts", ACCOUNTS_DIR],
    ["agents", AGENTS_DIR],
    ["sessions", SESSIONS_DIR],
  ];
  const violations: string[] = [];
  for (const [prefix, dir] of dirs) {
    const files = (await readdir(dir)).filter((f) => f.endsWith(".ts")).sort();
    for (const file of files) {
      if (prefix === "accounts" && SPAWN_ALLOWLIST.has(file)) continue;
      const rel = `${prefix}/${file}`;
      const code = stripCommentsAndStrings(await readFile(join(dir, file), "utf8"));
      const egressConsumers = [...code.matchAll(EGRESS_ENV_CONSUMER_RE)].length;
      const spawns = [...code.matchAll(CLI_SPAWN_RE)].length;
      const wraps = [...code.matchAll(WRAP_CGROUP_SPAWN_RE)].length;
      if (egressConsumers === 0 || spawns === 0) continue;
      const expected = EXPECTED_CGROUP_SPAWN_SITES[rel];
      if (expected === undefined) {
        violations.push(`${rel}: consumes pool egress env and spawns (${spawns}) but is not registered in EXPECTED_CGROUP_SPAWN_SITES`);
        continue;
      }
      if (wraps < expected.minWrapCalls) {
        violations.push(`${rel}: wrapCgroupSpawn count=${wraps} (expected >= ${expected.minWrapCalls})`);
      }
    }
  }
  assert.deepEqual(violations, []);
});
