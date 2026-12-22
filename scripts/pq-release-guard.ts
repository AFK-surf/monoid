// Mechanical guard for release signing key byte parity:
// Every language mirror of `RELEASE_KEYS` (`shared/release-keys.ts`, `pion/client-core`,
// `pion/station-main`, `pion/updater`, `station/native/rescue`) stays 100% identical to the SSOT
// and contains only well-formed 32-byte Ed25519 or 2592-byte FIPS 204 ML-DSA-87 public keys.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expectedReleaseKeyBytes, parseReleaseKeySpec } from "../shared/release-keys.ts";

export interface GuardViolation {
  file: string;
  line: number;
  message: string;
}

const KEY_MIRROR_FILES = [
  "shared/release-keys.ts",
  "pion/client-core/packages/vault/src/app_release.pion",
  "pion/station-main/packages/station_cli/src/update_signed.pion",
  "pion/updater/packages/updater_cli/src/release_policy.pion",
  "station/native/rescue/src/lifecycle.rs",
] as const;

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function decodeBase64Strict(value: string): Buffer | null {
  if (!value || value.length % 4 !== 0 || !BASE64_RE.test(value)) return null;
  const buf = Buffer.from(value, "base64");
  return buf.toString("base64") === value ? buf : null;
}

export function extractReleaseKeys(source: string): { keys: string[]; line: number } | null {
  const m = /\bRELEASE_KEYS\b[^=\n]*=\s*&?\[([\s\S]*?)\]/.exec(source);
  if (!m) return null;
  const line = source.slice(0, m.index).split("\n").length;
  const body = m[1]!;
  // Strip single-line comments before extracting double-quoted string literals.
  const stripped = body.replace(/\/\/[^\n]*/g, "");
  const keys: string[] = [];
  const strRe = /"([^"\\]*(?:\\.[^"\\]*)*)"/g;
  let sm: RegExpExecArray | null;
  while ((sm = strRe.exec(stripped)) !== null) {
    keys.push(sm[1]!);
  }
  return { keys, line };
}

export function checkRepo(root: string): { checked: number; violations: GuardViolation[] } {
  const violations: GuardViolation[] = [];
  let checked = 0;

  const ssotPath = join(root, KEY_MIRROR_FILES[0]);
  const ssotExtracted = extractReleaseKeys(readFileSync(ssotPath, "utf8"));
  checked++;
  if (!ssotExtracted || ssotExtracted.keys.length === 0) {
    violations.push({ file: KEY_MIRROR_FILES[0], line: 1, message: "missing or empty RELEASE_KEYS definition" });
  } else {
    for (const entry of ssotExtracted.keys) {
      if (entry.startsWith("__")) continue;
      const spec = parseReleaseKeySpec(entry);
      if (!spec) {
        violations.push({ file: KEY_MIRROR_FILES[0], line: ssotExtracted.line, message: `malformed RELEASE_KEYS entry: ${entry}` });
        continue;
      }
      const raw = decodeBase64Strict(spec.b64);
      const want = expectedReleaseKeyBytes(spec.alg);
      if (!raw || raw.length !== want) {
        violations.push({
          file: KEY_MIRROR_FILES[0],
          line: ssotExtracted.line,
          message: `RELEASE_KEYS entry (${spec.alg}) must decode to ${want} raw bytes`,
        });
      }
    }
  }

  for (const rel of KEY_MIRROR_FILES.slice(1)) {
    checked++;
    const extracted = extractReleaseKeys(readFileSync(join(root, rel), "utf8"));
    if (!extracted) {
      violations.push({ file: rel, line: 1, message: "missing RELEASE_KEYS mirror definition" });
      continue;
    }
    if (ssotExtracted && JSON.stringify(extracted.keys) !== JSON.stringify(ssotExtracted.keys)) {
      violations.push({
        file: rel,
        line: extracted.line,
        message: `RELEASE_KEYS mirror drifted from ${KEY_MIRROR_FILES[0]}`,
      });
    }
  }

  return { checked, violations };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { checked, violations } = checkRepo(root);
  if (violations.length > 0) {
    for (const v of violations) console.error(`${v.file}:${v.line}: ${v.message}`);
    console.error(`pq-release guard: ${violations.length} violation(s)`);
    process.exit(1);
  }
  console.log(`pq-release guard: ok (${checked} files checked)`);
}
