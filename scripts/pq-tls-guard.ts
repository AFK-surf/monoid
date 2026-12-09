// Mechanical guardrail for post-quantum TLS / iroh QUIC key exchange across production Rust sources.
// Rejects bare `rustls::crypto::ring::default_provider()` and bare `(Iroh)?Endpoint::builder(Minimal)` outside
// `libs/pq-tls/` and `#[cfg(test)]` / `tests/` unless explicitly annotated with `// pq-exempt: <reason>`.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

const SKIP_DIRS = ["libs/pq-tls/", "vendor/", "target/"];
const SKIP_TEST_FILE = /(^|\/)(tests\/|.*_tests?\.rs$|tests\.rs$)/;

const FORBIDDEN: Array<{ re: RegExp; hint: string }> = [
  {
    re: /\brustls::crypto::ring::default_provider\s*\(/,
    hint: "use pq_tls::provider() instead of bare rustls::crypto::ring::default_provider()",
  },
  {
    re: /\b(?:Iroh)?Endpoint::builder\s*\(\s*(?:iroh::endpoint::presets::)?Minimal\s*\)/,
    hint: "use mesh_transport::pq_endpoint_builder() (or Endpoint::builder(Empty).crypto_provider(pq_tls::provider()))",
  },
];

/// Strips lines inside `#[cfg(test)] mod ... { ... }` blocks and comments/strings safely enough for line checks.
export function findViolations(relPath: string, source: string): string[] {
  if (SKIP_DIRS.some((p) => relPath.startsWith(p)) || SKIP_TEST_FILE.test(relPath)) return [];
  const lines = source.split(/\r?\n/);
  const out: string[] = [];
  let inTestMod = false;
  let testModDepth = 0;
  let pendingCfgTest = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();

    if (inTestMod) {
      for (const ch of raw) {
        if (ch === "{") testModDepth++;
        else if (ch === "}") testModDepth--;
      }
      if (testModDepth <= 0) {
        inTestMod = false;
        testModDepth = 0;
      }
      continue;
    }

    if (/^#\[cfg\(test\)\]/.test(trimmed)) {
      pendingCfgTest = true;
      continue;
    }
    if (pendingCfgTest) {
      if (trimmed === "" || trimmed.startsWith("#[") || trimmed.startsWith("//")) continue;
      if (/\bmod\s+\w+\s*\{/.test(trimmed)) {
        inTestMod = true;
        testModDepth = 0;
        for (const ch of raw) {
          if (ch === "{") testModDepth++;
          else if (ch === "}") testModDepth--;
        }
        if (testModDepth <= 0) inTestMod = false;
        pendingCfgTest = false;
        continue;
      }
      pendingCfgTest = false;
    }

    if (trimmed.startsWith("//")) continue;
    const prev = i > 0 ? lines[i - 1]!.trim() : "";
    const prev2 = i > 1 ? lines[i - 2]!.trim() : "";
    if (
      raw.includes("pq-exempt:") ||
      prev.includes("pq-exempt:") ||
      (prev.startsWith("#[allow(") && prev2.includes("pq-exempt:"))
    ) {
      continue;
    }

    for (const rule of FORBIDDEN) {
      if (rule.re.test(raw)) {
        out.push(`${relPath}:${i + 1}: ${rule.hint} (${trimmed})`);
      }
    }
  }
  return out;
}

if (import.meta.main) {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "*.rs"], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .split(/\r?\n/)
    .filter(Boolean);

  const violations: string[] = [];
  for (const rel of files) {
    let text: string;
    try {
      text = readFileSync(resolve(ROOT, rel), "utf8");
    } catch {
      continue;
    }
    violations.push(...findViolations(rel, text));
  }
  if (violations.length > 0) {
    console.error("pq-tls guard failed — classical-only TLS/QUIC constructor found in production Rust:");
    for (const v of violations) console.error(`  ${v}`);
    process.exit(1);
  }
  console.log(`pq-tls guard: ok (${files.length} Rust files checked)`);
}
